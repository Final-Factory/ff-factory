/** w11632: a worker's local test run is kept by the Final Factory cell, whichever portal its daemon sent it to. */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TestHistorySpool } from '../machine/testHistorySpool.ts';
import { Auth, HUB_PROJECT } from './auth.ts';
import { CellIdentity, cellInternal, type CellInternalDeps } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import { MachineManager } from './machines.ts';
import { Projects, cellSecret } from './projects.ts';
import { GAME_REPO, TestHistory, localRunKey, type RunTagSource } from './testHistory.ts';
import {
  LOCAL_RUN_BODY_MAX, LOCAL_RUN_CALL, MOVED_META, MOVE_BACKUP_META, cellLocalRunAnswer, dropOldMoveBackup, moveBackupFile, moveLocalRuns, sendLocalRun,
  type LocalRunAnswer, type LocalRunAsk, type LocalRunsDeps,
} from './testHistoryLocal.ts';
import { tmpDir } from './testTmp.ts';

const FILE = '20261226T101500123Z-0a1b2c3d.json';
const SPLIT = Date.parse('2026-12-25T22:30:00Z');
const record = (o: object = {}) => JSON.stringify({ version: 1, finished: '2026-12-26T10:16:00Z', session: 'ff-worker', tests: [{ name: 'A.B', outcome: 'pass', ms: 3 }], ...o });
/** The cell knows Final Factory's workers; the hub does not. */
const cellTags: RunTagSource = {
  sessionWork: (s) => (s === 'ff-worker' ? ['w77'] : undefined),
  workInSandbox: (_m, sb) => (sb === 'slot1' ? { sessions: ['in-slot1'], requests: ['w78'] } : { sessions: [], requests: [] }),
};
const runs = (h: TestHistory) => h.all('SELECT key, repo, machine, sandbox, sessions, requests, tagged, tests, failed FROM runs ORDER BY id');

describe('w11632: local test runs reach the Final Factory cell', () => {
  let dir: string;
  let hub: TestHistory;
  let cell: TestHistory;
  let server: http.Server;
  let ask: LocalRunAsk;
  let mode: 'up' | 'older' | 'broken';

  beforeEach(async () => {
    dir = tmpDir('w11632-');
    mode = 'up';
    const at = (n: string) => {
      fs.mkdirSync(path.join(dir, n), { recursive: true });
      return path.join(dir, n);
    };
    const [hubData, secrets, cellData] = [at('hub'), at('secrets'), at('cell')];
    hub = new TestHistory({ dataDir: hubData });
    cell = new TestHistory({ dataDir: cellData });
    const secretFile = path.join(cellData, 'hub-secret');
    fs.writeFileSync(secretFile, `${cellSecret(secrets, HUB_PROJECT)}\n`, { mode: 0o600 });
    const identity = new CellIdentity({ project: HUB_PROJECT, hubPeer: 'loopback', secretFile }, () => true);
    const send = (res: http.ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const readJson = async (req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<unknown> => {
      const all: Buffer[] = [];
      for await (const c of req) all.push(c as Buffer);
      const b = Buffer.concat(all);
      if (b.length > maxBytes) throw new Error('body too large');
      return JSON.parse(b.toString('utf8'));
    };
    const local: LocalRunsDeps = { history: cell, tags: cellTags, repo: () => GAME_REPO };
    server = http.createServer(async (req, res) => {
      const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1');
      const v = identity.verify(req, pathname);
      if (!v.ok) return send(res, v.status, { error: v.why });
      const answer = mode === 'broken' ? async () => ({ status: 500, body: { error: 'database is locked' } }) : (b: unknown) => cellLocalRunAnswer(local, b);
      const deps = { readJson, send, ...(mode === 'older' ? {} : { testHistoryRun: { maxBytes: LOCAL_RUN_BODY_MAX, answer } }) };
      await cellInternal(deps as unknown as CellInternalDeps, req, res, pathname).catch((e: Error) => send(res, 413, { error: e.message }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    const projects = new Projects(hubData, () => 'Final Factory', { finalFactoryCell: true });
    fs.writeFileSync(path.join(hubData, 'projects.json'), JSON.stringify({ projects: [{ id: HUB_PROJECT, name: 'Final Factory', cell: { port } }] }));
    const proxy = new CellProxy({
      auth: new Auth(hubData, { trustProxy: false, portalOnly: true, onTailnet: () => true }),
      projects, secretsDir: secrets, send, machineLinkMode: () => 'off', publicUrl: () => 'http://127.0.0.1',
    });
    ask = (body) => {
      const c = projects.cellOf(HUB_PROJECT);
      return c && proxy.call(c, 'POST', '/internal/test-history-run', body, true, LOCAL_RUN_CALL);
    };
  });
  const stop = async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  };
  afterEach(async () => {
    if (server.listening) await stop();
    hub.close();
    cell.close();
  });
  const send = (o: object = {}, sandbox = 'slot1') => sendLocalRun(ask, { kind: 'record', machine: 'm5', sandbox, file: FILE, record: record(o) });

  it("stores a run the hub got in the cell, with the cell's worker and request, once", async () => {
    assert.deepEqual(await send(), { ok: true });
    assert.deepEqual(await send(), { ok: true });
    assert.deepEqual(runs(cell).map((r) => ({ ...r })), [
      { key: localRunKey('m5', 'slot1', FILE), repo: GAME_REPO, machine: 'm5', sandbox: 'slot1', sessions: 'ff-worker', requests: 'w77', tagged: 'session', tests: 1, failed: 0 },
    ]);
    assert.deepEqual(runs(hub), []);
  });

  it('tags an editor run by who was in its sandbox as it started', async () => {
    assert.equal((await sendLocalRun(ask, { kind: 'started', machine: 'm5', sandbox: 'slot1', file: FILE })).ok, true);
    assert.deepEqual(cell.startTags(localRunKey('m5', 'slot1', FILE)), { sessions: ['in-slot1'], requests: ['w78'], tagged: 'sandbox' });
  });

  it('carries a whole suite, far over what other internal calls may hold', async () => {
    const tests = Array.from({ length: 22_000 }, (_, i) => ({ name: `Suite.Class${i % 300}.A_rather_long_case_name_with_arguments("x",${i})_${'y'.repeat(60)}`, outcome: 'pass', ms: 1 }));
    assert.ok(record({ tests }).length > 2 * 1024 * 1024);
    assert.deepEqual(await send({ tests }), { ok: true });
    assert.equal(runs(cell)[0]?.tests, 22_000);
  });

  it('asks for the run again while the cell is down, older, broken or not registered; only an unreadable record is refused', async () => {
    assert.deepEqual(await sendLocalRun(ask, { kind: 'record', machine: 'm5', sandbox: '', file: FILE, record: '{' }), { ok: false, error: 'not a test history record (version 1)' });
    mode = 'older';
    assert.match(JSON.stringify(await send()), /"retry":true.*before w11632/);
    mode = 'broken';
    assert.match(JSON.stringify(await send()), /"retry":true.*500: database is locked/);
    await stop();
    assert.match(JSON.stringify(await send()), /"retry":true.*no connection/);
    assert.equal((await sendLocalRun(() => undefined, { kind: 'record', machine: 'm5', sandbox: '', file: FILE, record: record() })).retry, true);
    assert.deepEqual(runs(cell), []);
  });

  it('a daemon keeps its file until the cell stored it, then sends it again and deletes it', async () => {
    const root = path.join(dir, 'root');
    const file = path.join(root, 'test-history', 'slot1', FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, record());
    let now = Date.now();
    let settled: Promise<unknown> = Promise.resolve();
    const answers: LocalRunAnswer[] = [];
    // The manager's own handler, with this hub's forwarding and a link back to the spool.
    const manager = {
      store: { machines: new Map([['m5', {}]]) },
      testHistory: (machine: string, sandbox: string, f: string, rec: string) => {
        const p = sendLocalRun(ask, { kind: 'record', machine, sandbox, file: f, record: rec });
        settled = p.then(() => new Promise((r) => setImmediate(r)));
        return p;
      },
      post: (_id: string, m: { sandbox: string; file: string } & LocalRunAnswer) => {
        answers.push(m);
        acked = spool.ack(m.sandbox, m.file, m.ok, m.error);
      },
    };
    let acked: Promise<void> | undefined;
    const onMessage = (MachineManager.prototype as unknown as { onMessage(id: string, m: unknown): void }).onMessage;
    const spool = new TestHistorySpool({ places: () => [], root, now: () => now, send: (m) => (onMessage.call(manager, 'm5', m), true) });

    mode = 'broken';
    assert.equal(await spool.tick(), 1);
    await settled;
    assert.deepEqual(answers, []);
    assert.ok(fs.existsSync(file), 'kept while the cell cannot store it');
    mode = 'up';
    assert.equal(await spool.tick(), 0, 'not sent again at once');
    now += 31 * 60_000;
    assert.equal(await spool.tick(), 1);
    await settled;
    await acked;
    assert.equal(answers.length, 1);
    assert.equal(fs.existsSync(file), false);
    assert.equal(runs(cell).length, 1);
  });

  describe("the hub's runs since the split", () => {
    const add = (h: TestHistory, name: string, o: object = {}) =>
      h.addRun({ source: 'local', key: `local:m5/slot1/${name}`, repo: GAME_REPO, machine: 'm5', sandbox: 'slot1', sessions: ['ff-worker'], tagged: 'none', finished: '2026-12-26T01:00:00.000Z', changes: { 'a.cs': 'ff' }, ...o }, [
        { name: 'A.Ok', outcome: 'pass', ms: 5, categories: ['Fast', 'Sim'] },
        { name: 'A.Bad', outcome: 'fail', ms: 7, message: 'expected 1, got 2' },
        { name: 'A.Skipped', outcome: 'skip', ms: 0 },
      ]);
    const recordedAt = (h: TestHistory, name: string, at: string) => {
      const db = new DatabaseSync(h.file);
      db.prepare('UPDATE runs SET recorded = ? WHERE key = ?').run(at, `local:m5/slot1/${name}`);
      db.close();
    };

    it('come to the cell once, whole and tagged, after one backup of its database', async () => {
      add(hub, 'old');
      recordedAt(hub, 'old', '2026-12-20T00:00:00.000Z');
      add(hub, 'both');
      add(cell, 'both');
      add(hub, 'one');
      add(hub, 'editor', { sessions: undefined });
      hub.addRun({ source: 'pr-gate', key: 'gh:1:a', finished: '2026-12-26T01:00:00.000Z' }, []);
      cell.noteStart('local:m5/slot1/editor', { sessions: ['e1'], requests: ['w79'], tagged: 'sandbox' });

      assert.deepEqual(await moveLocalRuns(hub, SPLIT, ask), { added: 2, had: 1 });
      const got = new Map(runs(cell).map((r) => [String(r.key).split('/').pop(), r]));
      assert.deepEqual([...got.keys()], ['both', 'one', 'editor']);
      assert.deepEqual([got.get('one')?.sessions, got.get('one')?.requests, got.get('one')?.tagged], ['ff-worker', 'w77', 'session']);
      // Never by who is in slot1 today.
      assert.deepEqual([got.get('editor')?.sessions, got.get('editor')?.requests, got.get('editor')?.tagged], ['e1', 'w79', 'sandbox']);
      const cases = (h: TestHistory) =>
        h.all(`SELECT t.name, t.categories, x.outcome, x.ms, f.message, r.changes, r.finished FROM runs r JOIN results x ON x.run_id = r.id JOIN tests t ON t.id = x.test_id
          LEFT JOIN failures f ON f.run_id = r.id AND f.test_id = t.id WHERE r.key = 'local:m5/slot1/one' ORDER BY t.name`).map((r) => ({ ...r }));
      assert.equal(cases(cell).length, 3);
      assert.deepEqual(cases(cell), cases(hub));
      assert.equal(cell.all("SELECT sum(runs) AS n FROM test_days d JOIN tests t ON t.id = d.test_id WHERE t.name = 'A.Ok'")[0]?.n, 3);

      const backup = new DatabaseSync(moveBackupFile(cell), { readOnly: true });
      assert.deepEqual(backup.prepare('SELECT key FROM runs').all().map((r) => r.key), ['local:m5/slot1/both']);
      backup.close();

      // Done: the hub asks no more, and a hub that forgot adds nothing.
      assert.equal(await moveLocalRuns(hub, SPLIT, () => assert.fail('asked again')), undefined);
      hub.setMeta(MOVED_META, '');
      assert.deepEqual(await moveLocalRuns(hub, SPLIT, ask), { added: 0, had: 3 });
      assert.equal(runs(cell).length, 3);
    });

    it('stop at a cell that does not take them, and the next try finishes', async () => {
      add(hub, 'one');
      add(hub, 'two');
      let calls = 0;
      await assert.rejects(moveLocalRuns(hub, SPLIT, (b) => (++calls === 2 ? undefined : ask(b))), /two: this hub has no Final Factory cell/);
      assert.equal(hub.meta(MOVED_META), undefined);
      const at = cell.meta(MOVE_BACKUP_META);
      assert.deepEqual(await moveLocalRuns(hub, SPLIT, ask), { added: 1, had: 1 });
      assert.equal(cell.meta(MOVE_BACKUP_META), at, 'one backup, from before the first run came');
    });

    it('are not written without a backup, and the backup goes after two weeks', async () => {
      add(hub, 'one');
      fs.mkdirSync(moveBackupFile(cell));
      fs.writeFileSync(path.join(moveBackupFile(cell), 'x'), '');
      await assert.rejects(moveLocalRuns(hub, SPLIT, ask), /one: the Final Factory cell did not store it \(500/);
      assert.deepEqual(runs(cell), []);
      fs.rmSync(moveBackupFile(cell), { recursive: true });
      assert.deepEqual(await moveLocalRuns(hub, SPLIT, ask), { added: 1, had: 0 });
      assert.equal(dropOldMoveBackup(cell), false);
      assert.equal(dropOldMoveBackup(cell, Date.now() + 15 * 86_400_000), true);
      assert.equal(fs.existsSync(moveBackupFile(cell)), false);
    });
  });
});

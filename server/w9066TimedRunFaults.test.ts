import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { AttachmentStore, machineAttachment, machineUploadHttp } from './attachments.ts';
import { TimedRuns, UPLOAD_STALL_MS } from './timedRuns.ts';
import { TIMED_DEFAULTS, type TimedRunOrder, type TimedRunReport } from '../shared/timedRun.ts';
import { benchWaitOf } from '../shared/workState.ts';
import { TimedRunner } from '../machine/timedRunner.ts';
import { abortRun, timedRunFromMachine } from '../machine/timedRunPack.ts';
import type { Config } from './config.ts';
import type { AttachmentRef, Machine, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

/**
 * w9066 (lothsahn, 2026-12-12): five faults of timed runs seen that day. tr_71f0a0562c's results were lost to a portal
 * restart; tr_8f9cfc171f sat "uploading" for hours after beast's piece uploads failed with HTTP 502; the failed retries
 * tr_666612e059 and tr_54dd8cea95 took back the check-in w8831's worker had set for its live run tr_bb9d7d3ff0; and w8831's
 * worker was told "beast's bench lock is free now" five times while it waited on lothdesktop's run.
 */

const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const OLD = new Date(Date.now() - 3 * 3600_000).toISOString();
const SHA = (c: string) => c.repeat(64);

const tmp = (t: { after(fn: () => void): void }, tag: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), tag));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }));
  return d;
};

async function portal(t: { after: (fn: () => void | Promise<void>) => void }, runs: { id: string; state: string }[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w9066-'));
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const people: UserInfo[] = [{ ...LOTH, role: 'owner' }];
  const store = new Store(dir);
  const s: SessionInfo = { id: '9c7e21aa', kind: 'worker', title: 'w8831: raid clips', status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'beast', machineSandbox: 'slot2' };
  store.putSession(s);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => people));
  agents.boot();
  // a worker between turns on beast (no process: what reaches it is recorded below)
  sessions.adopt({ info: s, stop: () => {}, close: () => {} } as unknown as Parameters<SessionManager['adopt']>[0]);
  t.after(async () => {
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const sent: { to: string; text: string }[] = [];
  (agents as unknown as { sendWithAttachments: Agents['sendWithAttachments'] }).sendWithAttachments = async (id, text) => {
    sent.push({ to: id, text });
    return `uuid-${sent.length}`;
  };
  const w: WorkItem = { id: 'w8831', title: 'Raid clips', brief: 'Do it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: OLD, updatedAt: OLD, sessionIds: [s.id], overlaps: [], asks: 0, log: [] };
  store.putWork(w);
  store.workSeq = Math.max(store.workSeq, 8831);
  const order = (id: string): TimedRunOrder => ({ id, what: 'w8831 clips', requests: ['w8831'], session: s.id, variants: [], save: { id: 'att_save', name: 'bench.zip', size: 1, sha256: SHA('5') }, pieceIds: {}, settings: { ...TIMED_DEFAULTS } }) as unknown as TimedRunOrder;
  fs.mkdirSync(path.join(dir, 'portal'));
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(dir, 'portal', 'timed-runs.json'), JSON.stringify({ runs: runs.map((r) => ({ id: r.id, session: s.id, requests: ['w8831'], what: 'w8831 clips', from: 'beast', machine: 'lothdesktop', state: r.state, createdAt: now, updatedAt: now, order: order(r.id) })), pieces: {} }));
  const tr = new TimedRuns({
    dataDir: path.join(dir, 'portal'),
    store: { get: () => undefined, grant: () => {}, forget: () => {}, begin: () => ({ uploadId: 'u', chunkBytes: 1 }) } as unknown as AttachmentStore,
    machines: () => [{ id: 'lothdesktop', platform: 'win32', playOnly: 'test' } as unknown as Machine],
    isOnline: () => true,
    offers: () => true,
    post: () => true,
    deliver: (session, text, f, run) => agents.timedRunDelivered(session, text, f, run),
    note: () => {},
  });
  agents.timedRuns = tr;
  const fail = (id: string) => tr.onReport('lothdesktop', { type: 'timed_run_done', id, ok: false, error: 'the player crashed', legs: [] });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  return { agents, tr, sent, fail, settle, session: s.id };
}

test('w9066 (3): a stale run FAILED at once, and its result leaves the check-in set for the live run', async (t) => {
  const x = await portal(t, [
    { id: 'tr_bb9d7d3ff0', state: 'running' },
    { id: 'tr_666612e059', state: 'sent' },
    { id: 'tr_54dd8cea95', state: 'sent' },
  ]);
  x.agents.waker.schedule(x.session, 30, 'look at timed run tr_bb9d7d3ff0 on lothdesktop');
  x.fail('tr_666612e059');
  await x.settle();
  assert.equal(x.tr.get('tr_666612e059')?.state, 'failed');
  assert.match(x.sent.at(-1)!.text, /tr_666612e059.*FAILED/);
  assert.doesNotMatch(x.sent.at(-1)!.text, /check-in .* was cancelled/);
  assert.match(String(x.agents.waker.pending(x.session)?.note), /tr_bb9d7d3ff0/, 'a check-in naming another run stays');

  // A check-in that names no run stays too while the request has a live run.
  x.agents.cancelWake(x.session);
  x.agents.waker.schedule(x.session, 30, 'look at the clip run');
  x.fail('tr_54dd8cea95');
  await x.settle();
  assert.ok(x.agents.waker.pending(x.session), 'tr_bb9d7d3ff0 still runs: the check-in stays');

  // The live run's own end takes it back, as before.
  x.fail('tr_bb9d7d3ff0');
  await x.settle();
  assert.equal(x.agents.waker.pending(x.session), undefined);
  assert.match(x.sent.at(-1)!.text, /Your check-in \(.*\) was cancelled with this message/);
});

test('w9066 (3): a check-in naming the failed run is taken back; a notice takes back none', async (t) => {
  const x = await portal(t, [
    { id: 'tr_bb9d7d3ff0', state: 'running' },
    { id: 'tr_666612e059', state: 'sent' },
  ]);
  x.agents.waker.schedule(x.session, 30, 'see tr_666612e059');
  await x.agents.timedRunDelivered(x.session, '[timed run tr_666612e059] queued behind a ticket', [], { id: 'tr_666612e059', requests: ['w8831'] });
  assert.ok(x.agents.waker.pending(x.session), 'a notice is no end');
  x.fail('tr_666612e059');
  await x.settle();
  assert.equal(x.agents.waker.pending(x.session), undefined);
});

test('w9066 (5): a wait on another computer\'s timed run is no wait on this computer\'s bench lock', () => {
  assert.equal(benchWaitOf('w8831: still open: waiting on timed run tr_bb9d7d3ff0 on lothdesktop (raid clips, queued behind the nightly)'), undefined);
  assert.equal(benchWaitOf('w8831: still open: waiting on the bench lock on beast'), 'beast');
  assert.equal(benchWaitOf("w1475: still open: waiting on BEAST's bench lock (w1739's timed runs)"), 'beast');
  assert.equal(benchWaitOf('w1: still open: waiting for the bench queue on lothdesktop'), 'lothdesktop');
});

test('w9066 (2): a failed sending tells the portal again until it answers; a refusal ends the tries', async () => {
  const calls: Record<string, unknown>[] = [];
  let down = 2;
  const logs: string[] = [];
  await abortRun(
    {
      rpc: async (a: Record<string, unknown>) => {
        calls.push(a);
        if (down-- > 0) throw new Error('HTTP 502 Bad Gateway');
        return 'timed run tr_8f9cfc171f failed';
      },
      abortRetryMs: [1, 1, 1],
      log: (l: string) => logs.push(l),
    } as unknown as Parameters<typeof abortRun>[0],
    { runId: 'tr_8f9cfc171f', error: 'HTTP 502', tell: true },
  );
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.phase === 'abort' && c.tell === true));
  assert.match(logs.join('\n'), /told of the failed sending on try 3/);

  calls.length = 0;
  await abortRun({ rpc: async (a: Record<string, unknown>) => (calls.push(a), Promise.reject(new Error('no such timed run of yours'))), abortRetryMs: [1, 1] } as unknown as Parameters<typeof abortRun>[0], { runId: 'tr_x' });
  assert.equal(calls.length, 1, 'the portal answered: no more tries');

  calls.length = 0;
  await abortRun({ rpc: async (a: Record<string, unknown>) => (calls.push(a), Promise.reject(new Error('HTTP 502'))), abortRetryMs: [1, 1] } as unknown as Parameters<typeof abortRun>[0], { runId: 'tr_x' });
  assert.equal(calls.length, 3, 'the waits run out');
});

test('w9066 (2): an uploading run whose pieces stop arriving fails after UPLOAD_STALL_MS, its worker told', async (t) => {
  const d = tmp(t, 'w9066stall-');
  let now = Date.parse('2026-12-12T10:00:00Z');
  let received = 100;
  const told: string[] = [];
  const tr = new TimedRuns({
    dataDir: d,
    store: { get: () => undefined, grant: () => {}, forget: () => {}, status: () => ({ uploadId: 'u1', name: 'p', size: 1000, received }) } as unknown as AttachmentStore,
    machines: () => [{ id: 'lothdesktop', platform: 'win32', playOnly: 'test' } as unknown as Machine],
    isOnline: () => true,
    offers: () => true,
    post: () => true,
    deliver: async (_s, text) => void told.push(text),
    now: () => now,
  });
  const iso = new Date(now).toISOString();
  const rec = { id: 'tr_8f9cfc171f', session: 's1', requests: ['w8831'], what: 'clips', from: 'beast', machine: 'lothdesktop', state: 'uploading', createdAt: iso, updatedAt: iso, uploads: { u1: SHA('a') } };
  (tr as unknown as { runs: Map<string, unknown> }).runs.set(rec.id, rec);
  tr.tick();
  now += UPLOAD_STALL_MS - 60_000;
  received = 200;
  tr.tick();
  now += UPLOAD_STALL_MS - 60_000;
  tr.tick();
  assert.equal(tr.get(rec.id)?.state, 'uploading', 'its bytes grew within the bound');
  now += 2 * 60_000;
  tr.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tr.get(rec.id)?.state, 'failed');
  assert.match(String(tr.get(rec.id)?.error), /its pieces stopped arriving from beast/);
  assert.match(told.join('\n'), /tr_8f9cfc171f.*FAILED/);
});

/** A fake player: writes a PerfSummary into its -logFile. */
const FAKE_PLAYER = `
const fs = require('fs');
const a = process.argv.slice(2);
fs.writeFileSync(a[a.indexOf('-logFile') + 1], '[Audit] PerfSummary hb=320 frames=1200 fps=60 ups=16 frameAvgMs=16.5 frameP95Ms=18 frameMaxMs=30\\n');
`;

test('w9066 (1): a run whose result upload the portal never opened (it restarted) sends its end again, and its logs come back', async (t) => {
  const d = tmp(t, 'w9066logs-');
  const store = new AttachmentStore(path.join(d, 'portal'));
  const tokens: Record<string, string> = { 'tok-beast': 'beast', 'tok-desk': 'desk' };
  const server = http.createServer((req, res) => {
    const machine = tokens[String(req.headers.authorization ?? '').replace(/^Bearer /, '')];
    const url = new URL(req.url ?? '/', 'http://x');
    const up = /^\/machine\/attachments\/uploads\/([0-9a-f]+)$/.exec(url.pathname);
    if (up) return void machineUploadHttp(store, machine, req, res, up[1], Number(url.searchParams.get('offset') ?? 0));
    const get = /^\/machine\/attachments\/(att_[a-z0-9]{12})$/.exec(url.pathname);
    if (get) {
      const r = machineAttachment(store, machine, get[1]);
      if ('error' in r) return void res.writeHead(r.status).end();
      res.writeHead(200, { 'content-length': r.record.size });
      return void fs.createReadStream(r.file).pipe(res);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const portalUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const fake = path.join(d, 'fake-player.cjs');
  fs.writeFileSync(fake, FAKE_PLAYER);
  const runs = { runner: undefined as unknown as TimedRunner };
  const delivered: { text: string; files: AttachmentRef[] }[] = [];
  let dropUploads = 1;
  const tr = new TimedRuns({
    dataDir: path.join(d, 'portal'),
    store,
    machines: () => [{ id: 'desk', playOnly: 'test', platform: 'win32' } as unknown as Machine, { id: 'beast', platform: 'win32' } as unknown as Machine],
    isOnline: () => true,
    offers: (id) => id === 'desk',
    post: (_id, msg) => {
      const m = msg as { type: string; order: TimedRunOrder; id: string; uploadId: string; chunkBytes?: number };
      if (m.type === 'timed_run') runs.runner.enqueue(m.order);
      // the portal restarts as the run ends: its first "upload your logs" never reaches the daemon
      if (m.type === 'timed_run_upload' && dropUploads-- <= 0) runs.runner.uploadReady(m.id, m.uploadId, m.chunkBytes);
      return true;
    },
    deliver: async (_session, text, files) => void delivered.push({ text, files }),
  });
  const kept: TimedRunReport[] = [];
  const deskRoot = path.join(d, 'desk');
  runs.runner = new TimedRunner({
    root: deskRoot,
    portalUrl,
    token: 'tok-desk',
    send: (m) => {
      assert.ok(m.type !== 'timed_run_done' && m.type !== 'timed_run_result', `${m.type} goes through sendKept`);
      setImmediate(() => tr.onReport('desk', m));
    },
    sendKept: (m) => {
      kept.push(m);
      setImmediate(() => tr.onReport('desk', m));
    },
    resultsWaitMs: 300,
    log: () => {},
    personBusy: () => undefined,
    savesDir: path.join(d, 'saves'),
    pollMs: 5,
    spawnPlayer: (_exe, args, cwd) => spawn(process.execPath, [fake, ...args], { cwd, stdio: 'ignore' }),
  });
  const sandbox = path.join(d, 'beast', 'slot1');
  const p = path.join(sandbox, 'builds', 'base');
  fs.mkdirSync(path.join(p, 'finalfactory_Data'), { recursive: true });
  fs.writeFileSync(path.join(p, 'finalfactory.exe'), 'player');
  fs.writeFileSync(path.join(sandbox, 'bench.zip'), 'PK save');
  const worker = { session: 'sess-1', requests: ['w9066'], what: 'w9066 (worker sess-1)' };
  const rpc = async (a: Record<string, unknown>) => (a.phase === 'plan' ? tr.plan('beast', worker, a) : tr.go('sess-1', a));
  const answer = await timedRunFromMachine({ portalUrl, token: 'tok-beast', roots: [sandbox], cwd: sandbox, tempDir: path.join(d, 'beast', 'tmp'), args: { builds: [{ name: 'base', path: 'builds/base' }], save: 'bench.zip', rounds: 1, sample_s: 5, settle_s: 5 }, rpc });
  const id = /tr_[0-9a-f]{10}/.exec(answer)![0];
  const until = Date.now() + 120_000;
  while (!delivered.length && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.equal(delivered.length, 1, 'its result reached the worker');
  assert.equal(tr.get(id)?.state, 'done');
  assert.equal(delivered[0].files.length, 1, 'with its logs');
  assert.equal(kept.filter((m) => m.type === 'timed_run_done').length, 2, 'its end was sent again after the first wait');
  assert.ok(kept.some((m) => m.type === 'timed_run_result' && m.attachmentId));
});

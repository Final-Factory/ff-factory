import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Auth, HUB_PROJECT } from './auth.ts';
import { CellIdentity, NO_SUCH_CALL, cellInternal, type CellInternalDeps } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import { isPortalOnlyHub, projectFeaturesOn } from './config.ts';
import { Projects, cellSecret } from './projects.ts';
import { FFU_REPO, TestHistory, queryTestHistory, type QueryArgs } from './testHistory.ts';
import { HUB_LOCAL_NOTE, HUB_LOCAL_TITLE, TEST_HISTORY_CALL, cellTestHistoryAnswer, hubTestHistoryQuery, type TestHistoryQuery } from './testHistoryCell.ts';

const send = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const readJson = async (req: http.IncomingMessage): Promise<unknown> => {
  let s = '';
  for await (const c of req) s += c;
  return JSON.parse(s);
};
const answers = (h: TestHistory): TestHistoryQuery => (a, by) => queryTestHistory(h, a as unknown as QueryArgs, Date.now(), by);

describe('w11630: a hub without project features answers test_history from the cell', () => {
  let dir: string;
  let hub: TestHistory;
  let cell: TestHistory;
  let server: http.Server;
  let ask: TestHistoryQuery;
  let older = false;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11630-'));
    const at = (n: string) => {
      const p = path.join(dir, n);
      fs.mkdirSync(p, { recursive: true });
      return p;
    };
    const [hubData, secrets, cellData] = [at('hub'), at('secrets'), at('cell')];
    hub = new TestHistory({ dataDir: hubData });
    cell = new TestHistory({ dataDir: cellData });
    const mark = (h: TestHistory, label: string) => h.addCiMarker({ repo: FFU_REPO, at: new Date().toISOString(), pr: null, request: null, label, by: 'test' });
    mark(hub, 'the old copy');
    mark(cell, 'collected today');
    const run = (h: TestHistory, sandbox: string) =>
      h.addRunApart(
        { source: 'local', key: sandbox, repo: FFU_REPO, machine: 'm5', sandbox, tagged: 'none', finished: new Date().toISOString() },
        [{ name: 'a::b', outcome: 'pass', ms: 1 }],
      );
    await run(hub, 'hub-only-run');
    await run(cell, 'cell-run');

    const secretFile = path.join(cellData, 'hub-secret');
    fs.writeFileSync(secretFile, `${cellSecret(secrets, HUB_PROJECT)}\n`, { mode: 0o600 });
    const identity = new CellIdentity({ project: HUB_PROJECT, hubPeer: 'loopback', secretFile }, () => true);
    server = http.createServer(async (req, res) => {
      const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1');
      const v = identity.verify(req, pathname);
      if (!v.ok) return send(res, v.status, { error: v.why });
      const deps = { readJson, send, ...(older ? {} : { testHistory: (b: unknown) => cellTestHistoryAnswer(answers(cell), b) }) };
      return void (await cellInternal(deps as unknown as CellInternalDeps, req, res, pathname));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };

    const projects = new Projects(hubData, () => 'Final Factory', { finalFactoryCell: true });
    fs.writeFileSync(path.join(hubData, 'projects.json'), JSON.stringify({ projects: [{ id: HUB_PROJECT, name: 'Final Factory', cell: { port } }] }));
    const proxy = new CellProxy({
      auth: new Auth(hubData, { trustProxy: false, portalOnly: true, onTailnet: () => true }),
      projects,
      secretsDir: secrets,
      send,
      machineLinkMode: () => 'off',
      publicUrl: () => 'http://127.0.0.1',
    });
    ask = hubTestHistoryQuery({
      call: (body) => {
        const c = projects.cellOf(HUB_PROJECT);
        return c && proxy.call(c, 'POST', '/internal/test-history', body, true, TEST_HISTORY_CALL);
      },
      own: answers(hub),
    });
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    hub.close();
    cell.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is the case of a portal-only hub, whose collector does not run', () => {
    const cfg = { hub: { finalFactoryCell: true } } as Parameters<typeof projectFeaturesOn>[0];
    assert.equal(isPortalOnlyHub(cfg), true);
    assert.equal(projectFeaturesOn(cfg), false);
  });

  it('reads CI data from the database the cell fills, never the hub copy', async () => {
    const text = await ask({ query: 'ci_markers', repo: 'ffu' }, 'worker:w1');
    assert.match(text, /collected today/);
    assert.doesNotMatch(text, /the old copy/);
  });

  it('writes a mark where the rows are, under the name of who asked', async () => {
    await ask({ query: 'ci_mark', repo: 'ffu', reason: 'a merged change' }, 'worker:w42');
    const by = (h: TestHistory) => h.all("SELECT by FROM ci_markers WHERE label = 'a merged change'").map((r) => r.by);
    assert.deepEqual(by(cell), ['worker:w42']);
    assert.deepEqual(by(hub), []);
  });

  it('keeps the local runs only the hub has, in a list of their own', async () => {
    const text = await ask({ query: 'local_runs' }, 'worker:w1');
    const [fromCell, fromHub] = text.split(HUB_LOCAL_TITLE);
    assert.match(fromCell, /cell-run/);
    assert.match(fromHub, /hub-only-run/);
    assert.ok((await ask({ query: 'summary' }, 'worker:w1')).endsWith(HUB_LOCAL_NOTE));
  });

  it('carries an answer over the 64 KB an internal call holds by default', async () => {
    const wide = Array.from({ length: 8 }, (_, i) => `printf('%0118d', n) AS c${i}`).join(', ');
    const text = await ask({ query: 'sql', sql: `WITH RECURSIVE k(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM k WHERE n < 190) SELECT ${wide} FROM k` }, 'worker:w1');
    assert.ok(text.length > 64 * 1024, `${text.length}`);
  });

  it("gives the query's own refusal as it is", async () => {
    await assert.rejects(ask({ query: 'ci_mark', repo: 'ffu' }, 'worker:w1'), /^Error: ci_mark needs reason/);
  });

  it('says so when the cell is older, absent or down, and shows no old rows', async () => {
    older = true;
    try {
      await assert.rejects(ask({ query: 'ci_markers' }, 'worker:w1'), /code from before w11630/);
    } finally {
      older = false;
    }
    const own = answers(hub);
    await assert.rejects(hubTestHistoryQuery({ call: () => undefined, own })({ query: 'ci_markers' }, 'x'), /none registered/);
    const down = hubTestHistoryQuery({ call: async () => ({ status: 0, body: 'connect ECONNREFUSED' }), own });
    await assert.rejects(down({ query: 'local_runs' }, 'x'), /no connection: connect ECONNREFUSED/);
    assert.equal(NO_SUCH_CALL, 'no such internal call');
  });

  it('refuses a call without args or without who asks', async () => {
    assert.equal((await cellTestHistoryAnswer(answers(cell), { args: { query: 'summary' } })).status, 400);
    assert.equal((await cellTestHistoryAnswer(answers(cell), null)).status, 400);
  });
});

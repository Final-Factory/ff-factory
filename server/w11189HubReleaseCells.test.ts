// w11189: two kinds of project cell. One placed by a port runs the hub's own release (fff-update restarts it after a
// verified deploy): it gets no update call, and the hub reads that it came to the new commit. One placed by a url has its
// own updater: it is still called, and a real failure there is still logged. Told apart by the record, never by the name.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CellProxy } from './cellProxy.ts';
import { Projects } from './projects.ts';
import { tmpDir } from './testTmp.ts';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);

/** A cell's portal: what it was asked, answered by `answer`. */
async function portal(t: TestContext, answer: (call: string) => [number, unknown]) {
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    const call = `${req.method} ${req.url}`;
    calls.push(call);
    const [status, body] = answer(call);
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { calls, port: (server.address() as { port: number }).port };
}

/** A hub with `onHub` placed by a port and `elsewhere` by a url. Both on loopback, so only the kind of record differs. */
function hub(t: TestContext, onHub: { id: string; port: number }, elsewhere: { id: string; port: number }) {
  const dir = tmpDir('w11189-', t);
  const cells = path.join(dir, 'secrets', 'cells');
  fs.mkdirSync(cells, { recursive: true });
  for (const { id } of [onHub, elsewhere]) fs.writeFileSync(path.join(cells, id), '0'.repeat(64) + '\n', { mode: 0o600 });
  const list = [
    { id: onHub.id, name: onHub.id, cell: { port: onHub.port } },
    { id: elsewhere.id, name: elsewhere.id, cell: { url: `http://127.0.0.1:${elsewhere.port}`, machine: 'beast' } },
  ];
  // The registry's own reading of the two records, over a list the test holds.
  const projects = Object.assign(Object.create(Projects.prototype) as Projects, { list: () => list });
  const logs: string[] = [];
  const proxy = new CellProxy({
    auth: { accounts: () => [] } as never,
    projects,
    secretsDir: path.join(dir, 'secrets'),
    machineLinkMode: () => 'enforce',
    publicUrl: () => undefined,
    send: () => undefined,
    log: (l: string) => logs.push(l),
  });
  return { proxy, logs };
}

// The names are swapped in the second round: a cell called "legal" on another computer is called like any other there.
for (const [onHub, elsewhere] of [['legal', 'wingman'], ['wingman', 'legal']]) {
  test(`w11189: only the cell with its own updater is called (${onHub} on the hub's release, ${elsewhere} elsewhere)`, async (t) => {
    const a = await portal(t, () => [503, { error: 'updater not found' }]);
    const b = await portal(t, () => [200, { ok: true, triggered: true }]);
    const { proxy, logs } = hub(t, { id: onHub, port: a.port }, { id: elsewhere, port: b.port });
    const r = await proxy.triggerAllCellUpdates({ sha: NEW, immediate: true });
    assert.deepEqual(r.map((x) => [x.id, x.ok]), [[elsewhere, true]]);
    assert.deepEqual(a.calls, []);
    assert.deepEqual(b.calls, ['POST /internal/cell-update']);
    assert.deepEqual(logs, [`cell ${elsewhere}: triggered on-demand cell update for ${NEW.slice(0, 9)}`]);
    const asked = await proxy.triggerCellUpdate(onHub, { sha: NEW });
    assert.deepEqual([asked.ok, asked.status, a.calls.length], [false, 409, 0], 'asked by an admin it says why, and sends nothing');
  });
}

test('w11189: a real failure of a cell with its own updater is still logged', async (t) => {
  const a = await portal(t, () => [200, {}]);
  const b = await portal(t, () => [503, { error: 'updater not found: the scheduled task lookup timed out after 10 s' }]);
  const { proxy, logs } = hub(t, { id: 'legal', port: a.port }, { id: 'wingman', port: b.port });
  const r = await proxy.triggerAllCellUpdates({ sha: NEW });
  assert.deepEqual(r.map((x) => [x.id, x.ok, x.status]), [['wingman', false, 503]]);
  assert.deepEqual(logs, ['cell wingman: POST /internal/cell-update failed (503): updater not found: the scheduled task lookup timed out after 10 s']);
});

test('w11189: the hub reads a hub-release cell until it runs the new commit, and logs it once', async (t) => {
  // The old release answers, then the restart (nothing useful), then the new one.
  const answers: Array<[number, unknown]> = [[200, { ok: true, commit: OLD }], [502, {}], [200, { ok: true, commit: NEW }]];
  let n = 0;
  const a = await portal(t, () => answers[n++]);
  const b = await portal(t, () => [200, { ok: true, commit: OLD }]);
  const { proxy, logs } = hub(t, { id: 'legal', port: a.port }, { id: 'wingman', port: b.port });
  assert.deepEqual(await proxy.confirmHubReleaseCells(NEW, { everyMs: 1, waitMs: 30_000 }), [{ id: 'legal', ok: true }]);
  assert.deepEqual(a.calls, Array(3).fill('GET /api/health'), 'reads only');
  assert.deepEqual(b.calls, [], "a cell with its own updater follows at its own pace: its log is the updater's");
  assert.deepEqual(logs, [`cell legal: runs the hub's release, now on ${NEW.slice(0, 9)} like the hub`]);
});

test('w11189: a hub-release cell left on the old commit, or down, is logged when the wait ends', async (t) => {
  let status = 200;
  const a = await portal(t, () => [status, { ok: true, commit: OLD }]);
  const { proxy, logs } = hub(t, { id: 'legal', port: a.port }, { id: 'wingman', port: 1 });
  assert.deepEqual(await proxy.confirmHubReleaseCells(NEW, { everyMs: 1, waitMs: 0 }), [{ id: 'legal', ok: false }]);
  status = 503;
  await proxy.confirmHubReleaseCells(NEW, { everyMs: 1, waitMs: 0 });
  assert.match(logs[0], /^cell legal: .*did not come to bbbbbbbbb after the deploy: it is on aaaaaaaaa /);
  assert.match(logs[1], /it does not answer \(503\)/);
});

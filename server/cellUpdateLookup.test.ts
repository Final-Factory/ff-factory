// w10938: how a cell finds its computer's updater. BEAST's cell audiology-demo (F:/ffw/demos/audiology-demo) sits one
// folder deeper than the others: with the scheduled task lookup timed out it answered 404, and the lead logged "older code".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CellUpdater, discoverUpdater, findListAbove, type TaskLookup } from './cellUpdate.ts';
import { NO_SUCH_CALL } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import { tmpDir } from './testTmp.ts';

const timedOut: TaskLookup = async () => ({ why: 'the scheduled task lookup timed out after 10 s' });
const neverAsked: TaskLookup = async () => assert.fail('the scheduled task was asked though a list was found');

/** A computer's folder: instances/app (the updater), ben-factory and demos/audiology-demo, both listed unless told otherwise. */
function computer(t: TestContext, listed = ['light-tree', 'audiology-demo']) {
  const root = tmpDir('w10938-', t);
  const dirs: Record<string, string> = { 'light-tree': path.join(root, 'ben-factory'), 'audiology-demo': path.join(root, 'demos', 'audiology-demo') };
  for (const d of Object.values(dirs)) fs.mkdirSync(path.join(d, 'app'), { recursive: true });
  const script = path.join(root, 'instances', 'app', 'scripts', 'instance', 'update-all.ts');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '');
  const listFile = path.join(root, 'instances', 'instances.json');
  writeList(listFile, listed.map((name) => ({ name, dir: dirs[name] })));
  return { root, script, listFile, app: (name: string) => path.join(dirs[name], 'app') };
}

function writeList(file: string, instances: Array<{ name: string; dir: string }>) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, instances }));
}

test('w10938: a cell at either depth finds the list above it, without asking the scheduled task', async (t) => {
  const c = computer(t);
  for (const name of ['light-tree', 'audiology-demo']) {
    const r = await discoverUpdater({ project: name, appDir: c.app(name), platform: 'win32' }, neverAsked);
    assert.deepEqual(r, { node: process.execPath, script: c.script, listFile: c.listFile, instance: name });
  }
});

test('w11167: the lookup makes no file call on the event loop, whichever way it finds the updater', async (t) => {
  const c = computer(t);
  const far = tmpDir('w11167-task-', t);
  const args = `"${process.execPath}" "${c.script}" --list "${c.listFile}"`;
  const calls: string[] = [];
  for (const call of ['readFileSync', 'existsSync', 'statSync', 'openSync', 'realpathSync'] as const) {
    const real = fs[call] as (...a: unknown[]) => unknown;
    t.mock.method(fs, call, (...a: unknown[]) => {
      calls.push(`${call} ${String(a[0])}`);
      return real(...a);
    });
  }
  // the mock above has no .native, so a call of it would fail the lookup
  const above = await discoverUpdater({ project: 'audiology-demo', appDir: c.app('audiology-demo'), platform: 'win32' }, neverAsked);
  const byTask = await discoverUpdater({ project: 'light-tree', appDir: path.join(far, 'app'), platform: 'win32' }, async () => ({ args }));
  t.mock.restoreAll();
  assert.ok('listFile' in above && 'listFile' in byTask);
  assert.deepEqual(calls, []);
});

test('w10938: a nearer list that does not name the cell is passed over, even when a name in it matches', async (t) => {
  const c = computer(t);
  writeList(path.join(c.root, 'demos', 'instances', 'instances.json'), [{ name: 'audiology-demo', dir: path.join(c.root, 'elsewhere') }]);
  fs.writeFileSync(path.join(c.root, 'demos', 'instances.json'), 'not json');
  const r = await discoverUpdater({ project: 'audiology-demo', appDir: c.app('audiology-demo'), platform: 'win32' }, neverAsked);
  assert.ok('listFile' in r);
  assert.equal(r.listFile, c.listFile);
});

test('w10938: no list names the cell and the task lookup times out: 503 with both reasons, logged in the cell, nothing started', async (t) => {
  const c = computer(t, ['light-tree']);
  const hint = { project: 'audiology-demo', appDir: c.app('audiology-demo'), platform: 'win32' as const };
  const above = await findListAbove(hint);
  assert.ok('passed' in above && above.passed.some((p) => p.startsWith(c.listFile)));
  const logs: string[] = [];
  const u = new CellUpdater({ ...hint, log: (l) => logs.push(l), discover: () => discoverUpdater(hint, timedOut), spawnDetached: () => assert.fail('started an updater') });
  const r = await u.trigger({});
  assert.equal(r.status, 503);
  assert.match(String(r.body.error), /does not list this cell.*lookup timed out after 10 s/);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^cell audiology-demo: on-demand update not started: updater not found: .*timed out/);
});

test('w10938: with no list above, the scheduled task still gives it; its failures are 503', async (t) => {
  const c = computer(t);
  const other = tmpDir('w10938-task-', t);
  const appDir = path.join(other, 'cell', 'app');
  fs.mkdirSync(appDir, { recursive: true });
  writeList(c.listFile, [{ name: 'far', dir: path.dirname(appDir) }]);
  const hint = { project: 'far', appDir, platform: 'win32' as const };
  const args = `"${process.execPath}" "${c.script}" --list "${c.listFile}"`;
  const r = await discoverUpdater(hint, async () => ({ args }));
  assert.ok('listFile' in r);
  assert.deepEqual([r.script, r.listFile, r.instance], [c.script, c.listFile, 'far']);
  writeList(c.listFile, []);
  for (const task of [timedOut, async () => ({ args }), async () => ({ args: '--list "/no/such/list.json"' })] as TaskLookup[]) {
    const bad = await discoverUpdater(hint, task);
    assert.equal('status' in bad && bad.status, 503);
  }
});

test('w10938: a second call during a slow lookup waits for the first and starts no second updater', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let spawned = 0;
  const u = new CellUpdater({
    project: 'a',
    appDir: '/a/app',
    log: () => undefined,
    discover: async () => {
      await gate;
      return { node: 'node', script: '/i/app/scripts/instance/update-all.ts', listFile: '/i/instances.json', instance: 'a' };
    },
    spawnDetached: () => ({ pid: ++spawned }),
  });
  const calls = [u.trigger({}), u.trigger({})];
  release();
  const [a, b] = await Promise.all(calls);
  assert.equal(spawned, 1);
  assert.equal(a.body.triggered, true);
  assert.deepEqual([b.status, b.body.triggered, b.body.alreadyRunning], [200, false, true]);
});

test("w10938: the lead says 'older than w10801' only when the cell has no such call; otherwise the status and the cell's reason", async (t) => {
  const answers: Array<[number, string]> = [
    [404, JSON.stringify({ error: NO_SUCH_CALL })],
    [404, JSON.stringify({ error: 'no ff-instances-update task or instances.json found on this host' })],
    [503, JSON.stringify({ error: 'updater not found: the scheduled task lookup timed out after 10 s' })],
  ];
  let n = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    const [status, body] = answers[n++];
    res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const secretsDir = tmpDir('w10938-secrets-', t);
  fs.mkdirSync(path.join(secretsDir, 'cells'));
  fs.writeFileSync(path.join(secretsDir, 'cells', 'demo'), '0'.repeat(64) + '\n', { mode: 0o600 });
  const cell = { id: 'demo', protocol: 'http:' as const, host: '127.0.0.1', port: (server.address() as { port: number }).port };
  const logs: string[] = [];
  const proxy = new CellProxy({
    auth: { accounts: () => [] } as never,
    projects: { cellOf: () => cell, cells: () => [cell], list: () => [] } as never,
    secretsDir,
    machineLinkMode: () => 'enforce',
    publicUrl: () => undefined,
    send: () => undefined,
    log: (l: string) => logs.push(l),
  });
  const old = [];
  for (const _ of answers) old.push((await proxy.triggerCellUpdate('demo')).oldCell);
  assert.deepEqual(old, [true, undefined, undefined]);
  assert.deepEqual(logs, [
    'cell demo: POST /internal/cell-update answered 404 (cell runs code older than w10801; scheduled updater will roll it)',
    'cell demo: POST /internal/cell-update failed (404): no ff-instances-update task or instances.json found on this host',
    'cell demo: POST /internal/cell-update failed (503): updater not found: the scheduled task lookup timed out after 10 s',
  ]);
});

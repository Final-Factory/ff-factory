// w11783: server/unitySlots.test.ts, run with plain `node --test` in a worker's shell on m3, filed a real Unity slot request with
// the computer's daemon, and the stopped run left the waiting unity-slot process behind. Here a stand-in daemon is planted in
// the environment of such a run, as a worker's own is.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { RPC_ENV, TOKEN_ENV, bareTestRun, rpcAvailable, rpcCall, rpcCallLong } from '../machine/daemonRpc.ts';
import { rpcMailbox } from '../machine/unitySlots.ts';
import { testChildEnv } from './testChildEnv.ts';
import { tmpDir } from './testTmp.ts';

const ROOT = path.join(import.meta.dirname, '..');
const SLOTS_CLI = path.join(ROOT, 'machine', 'unitySlots.ts');

/** A server that answers as the daemon would and keeps what it was asked, and the environment that names it. */
async function plantedDaemon(t: TestContext) {
  const dir = tmpDir('ff-w11783-', t);
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url ?? '');
    req.resume();
    const arbiter = { pid: process.pid, at: new Date().toISOString(), limit: 1, granted: [], waiting: [], refused: [] };
    res.end(JSON.stringify({ ok: true, arbiter, look: { state: 'granted' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const info = path.join(dir, 'rpc.json');
  fs.writeFileSync(info, JSON.stringify({ v: 1, port: (server.address() as AddressInfo).port, pid: process.pid }));
  return { dir, asked, env: { [RPC_ENV]: info, [TOKEN_ENV]: 'planted' } };
}

/** This process's environment as a worker's shell has it: no guard has run and no test runner is above. */
function shell(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: '', FF_SESSION_ID: 'w11783aa', ...extra };
  delete env.NODE_TEST_CONTEXT;
  delete env.FF_TEST_ENV_CLEAN;
  delete env.FF_TEST_OWNER;
  return env;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

async function until(what: string, cond: () => boolean, ms = 30_000, more = () => ''): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}\n${more()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('w11783: unitySlots.test.ts run without the guard, a daemon in its environment, files nothing at that daemon', { timeout: 120_000 }, async (t) => {
  const d = await plantedDaemon(t);
  // Control: this environment does reach the planted daemon when nothing stands between.
  await rpcCall('slots/status', {}, d.env);
  assert.deepEqual(d.asked.splice(0), ['/v1/slots/status']);
  const run = spawn(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=the CLI: run waits', path.join(ROOT, 'server', 'unitySlots.test.ts')], { cwd: ROOT, env: shell(d.env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  run.stdout.on('data', (c) => (out += c));
  run.stderr.on('data', (c) => (out += c));
  const [code] = await once(run, 'close');
  assert.equal(code, 0, out.slice(-4000));
  assert.match(out, /^# pass [1-9]/m, 'the slot test did run');
  assert.deepEqual(d.asked, [], 'the test asked the planted daemon');
});

test('w11783: unity-slot started by a test that hands it the daemon asks nothing and says how to run the tests, unless the guard ran', { timeout: 60_000 }, async (t) => {
  const d = await plantedDaemon(t);
  const ran = path.join(d.dir, 'ran');
  const args = [SLOTS_CLI, 'run', '--label', 'x', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(ran)}, '')`];
  // spawn, not spawnSync: the planted daemon answers from this process.
  const c = spawn(process.execPath, args, { env: { ...shell(d.env), NODE_TEST_CONTEXT: 'child-v8', FF_UNITY_SLOTS: d.dir, FF_BENCH_TICKETS: 'off' }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let err = '';
  c.stderr.on('data', (x) => (err += x));
  const [code] = await once(c, 'close');
  assert.equal(code, 2, err);
  assert.match(err, /npm test/);
  assert.equal(fs.existsSync(ran), false, 'it ran its command with no slot');
  assert.deepEqual(d.asked, []);
});

test('w11783: every call to the daemon is refused in a bare test run, and none elsewhere', async (t) => {
  const d = await plantedDaemon(t);
  const was = process.env.FF_TEST_ENV_CLEAN;
  t.after(() => {
    if (was === undefined) delete process.env.FF_TEST_ENV_CLEAN;
    else process.env.FF_TEST_ENV_CLEAN = was;
  });
  const bare = { ...d.env, NODE_TEST_CONTEXT: 'child-v8' };
  delete process.env.FF_TEST_ENV_CLEAN;
  assert.equal(bareTestRun(bare), true);
  assert.throws(() => rpcAvailable(bare), /npm test/);
  assert.equal(rpcAvailable({ NODE_TEST_CONTEXT: 'child-v8' }), false, 'no daemon named: nothing to refuse');
  await assert.rejects(rpcCall('slots/status', {}, bare), /npm test/);
  await assert.rejects(rpcCallLong('eval/run', {}, bare, 1000), /npm test/);
  await assert.rejects(rpcMailbox(bare).arbiter(Date.now()), /npm test/, 'not read as "no daemon", which runs the command with no slot');
  assert.deepEqual(d.asked, []);
  process.env.FF_TEST_ENV_CLEAN = '1';
  assert.equal(rpcAvailable(bare), true, 'a daemon a guarded test made itself');
  await rpcCall('slots/status', {}, bare);
  assert.equal(d.asked.length, 1);
});

test('w11783: testChildEnv names no daemon, says whose run it is, and lets a test name its own', () => {
  const env = testChildEnv({ FF_SESSION_ID: 'made-up' }, { FF_SESSION_ID: 'w1', FF_MACHINE_ID: 'm', [RPC_ENV]: '/real', [TOKEN_ENV]: 't', NODE_OPTIONS: '--no-warnings' });
  assert.deepEqual([RPC_ENV in env, TOKEN_ENV in env, env.FF_SESSION_ID, env.FF_TEST_OWNER], [false, false, 'made-up', 'w1,m,,,,']);
  assert.match(env.NODE_OPTIONS!, /^--no-warnings --require "[^"\\]+\/testLifeline\.cjs"$/);
  assert.equal(env.TEST_RUN_PID, String(process.pid));
  assert.equal(testChildEnv({ [RPC_ENV]: '/mine' })[RPC_ENV], '/mine');
});

// Ended the hard way (SIGKILL, TerminateProcess): no handler of the run gets to tidy up. The runner alone, then the test file alone.
for (const victim of ['the runner', 'the test file'] as const)
  test(`w11783: ${victim} ended by force leaves no waiting unity-slot process, nor a detached one`, { timeout: 120_000 }, async (t) => {
    const dir = tmpDir('ff-w11783-', t);
    const slots = path.join(dir, 'slots');
    fs.mkdirSync(slots);
    // A daemon that looks alive and grants nothing: the request waits for good.
    const beat = () => fs.writeFileSync(path.join(slots, 'arbiter.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), limit: 1, granted: [], waiting: [], refused: [] }));
    beat();
    const timer = setInterval(beat, 1000);
    t.after(() => clearInterval(timer));
    const pids = path.join(dir, 'pids.json');
    const probe = path.join(dir, 'probe.test.ts');
    const helper = new URL('./testChildEnv.ts', import.meta.url).href;
    fs.writeFileSync(
      probe,
      `import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { testChildEnv } from ${JSON.stringify(helper)};
test('waits', async () => {
  const env = testChildEnv({ FF_UNITY_SLOTS: ${JSON.stringify(slots)}, FF_BENCH_TICKETS: 'off', FF_WORKER_ROOT: '', FF_SESSION_ID: 'sess-first', NODE_V8_COVERAGE: '' });
  const slot = spawn(process.execPath, [${JSON.stringify(SLOTS_CLI)}, 'run', '--label', 'w11783', '--', process.execPath, '-e', ''], { env, stdio: 'ignore', windowsHide: true });
  const host = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env, stdio: 'ignore', detached: true, windowsHide: true });
  fs.writeFileSync(${JSON.stringify(`${pids}.tmp`)}, JSON.stringify({ file: process.pid, slot: slot.pid, host: host.pid }));
  fs.renameSync(${JSON.stringify(`${pids}.tmp`)}, ${JSON.stringify(pids)});
  await new Promise((r) => setTimeout(r, 100000));
});
`,
    );
    const run: ChildProcess = spawn(process.execPath, ['--test', probe], { cwd: ROOT, env: shell({}), stdio: 'ignore', windowsHide: true });
    let p: { file: number; slot: number; host: number } | undefined;
    const end = (pid?: number) => {
      try {
        if (pid) process.kill(pid, 'SIGKILL');
      } catch {
        // gone already, as it should be
      }
    };
    t.after(() => [run.pid, p?.file, p?.slot, p?.host].forEach(end));
    await until('the probe to start its programs', () => fs.existsSync(pids));
    p = JSON.parse(fs.readFileSync(pids, 'utf8')) as NonNullable<typeof p>;
    await until('unity-slot to wait', () => fs.readdirSync(slots).some((f) => f.startsWith('req-')), 30_000, () => fs.readdirSync(slots).join(' '));
    assert.deepEqual([alive(p.slot), alive(p.host)], [true, true]);
    end(victim === 'the runner' ? run.pid : p.file);
    await until('everything the run started to end', () => ![p!.file, p!.slot, p!.host].some(alive), 20_000, () => JSON.stringify([p!.file, p!.slot, p!.host].map(alive)));
  });

test('w11783: a program whose test is gone before it starts ends at once', () => {
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  const env = testChildEnv({ TEST_RUN_PID: String(gone) });
  const r = spawnSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env, timeout: 20_000 });
  assert.equal(r.status, 1);
});

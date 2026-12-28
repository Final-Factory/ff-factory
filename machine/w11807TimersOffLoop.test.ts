/**
 * w11807: the daemon's repeating timers ask the disk nothing on the event loop, plain looks included. On BEAST the fence's realpath
 * before a Low copy's mkdir held Wingman's daemon for 82 s (resendBaseline), and the login watcher's one existsSync for 8.4 s.
 */
import { syncLooks } from './syncLooksTestKit.ts'; // first: it counts what the fence takes hold of as it loads
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { guardFiles } from '../server/fenceGuard.ts';
import { setGitLauncher } from '../server/safeGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { runPlaces } from './childGit.ts';
import { Daemon } from './daemon.ts';
import { rollDue } from './logRetention.ts';
import { LowCopies, type ExecSync } from './lowIntegrity.ts';
import { writeReadFenceMode } from './readFence.ts';
import { SandboxWorkers, writeWorkers } from './sandboxWorkers.ts';
import { readSteamClient, realSteamDeps } from './steamClient.ts';
import { startCheck } from '../server/startChecks.ts';
import { MacUnityWatch } from './unity.ts';

/** Windows' places on every OS: there `tools/low` is the daemon's own, as on BEAST. */
function fenceOn(root: string) {
  const places = runPlaces({ root, appDir: path.join(root, 'daemon'), work: [path.join(root, 'tmp'), path.join(root, 'sandboxes')], platform: 'win32' });
  setGitLauncher(() => ({ ...places, refuse: 'no fence here' }) as never);
}

/** A worker root with the runs' folders, and this process fenced out of them as a project's daemon is. */
function fencedRoot(t: TestContext) {
  const root = path.join(fs.realpathSync.native(tmpDir('w11807-', t)), 'root');
  for (const d of ['daemon', 'secrets', 'tools', 'sandboxes/a', 'tmp/run']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fenceOn(root);
  const undo = guardFiles();
  t.after(() => {
    setGitLauncher(undefined);
    undo();
  });
  return root;
}

const OTHERS = ['readFileSync', 'writeFileSync', 'copyFileSync', 'mkdirSync', 'rmSync', 'renameSync', 'openSync', 'unlinkSync', 'utimesSync'];

/** Every synchronous call here from now on; with `ms`, each takes that long, as on BEAST's disk. */
function calls(t: TestContext, ms = 0): string[] {
  const seen = syncLooks(t);
  const add = seen.push.bind(seen);
  seen.push = (...c) => {
    if (ms) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return add(...c);
  };
  const it = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const name of OTHERS) {
    const was = it[name]!;
    it[name] = (...a) => (seen.push(`${name} ${String(a[0])}`), was(...a));
    t.after(() => void (it[name] = was));
  }
  return seen;
}

/** The longest the event loop stood still while `f` ran. */
async function longestStop(f: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let most = 0;
  const look = () => {
    const now = performance.now();
    most = Math.max(most, now - last);
    last = now;
  };
  const timer = setInterval(look, 5);
  try {
    await f();
    look();
  } finally {
    clearInterval(timer);
  }
  return most;
}

const labelled: ExecSync = (cmd, args) =>
  cmd === 'powershell.exe'
    ? { code: 0, stdout: 'ok\r\n', stderr: '' }
    : { code: 0, stdout: args.length === 1 ? `${args[0]} OWNER RIGHTS:(RX)\r\nNT AUTHORITY\\SYSTEM:(F)\r\nBUILTIN\\Administrators:(F)\r\nMandatory Label\\Low Mandatory Level:(NW)\r\n` : '', stderr: '' };

function lowCopies(root: string, during: (script: string) => void = () => {}) {
  const exe = path.join(root, 'git.exe');
  fs.writeFileSync(exe, 'git');
  const said: string[] = [];
  const make = new LowCopies(root, (l) => void said.push(l), labelled, 'BEAST\\rydin', undefined, undefined, async (c, a) => {
    during(c === 'powershell.exe' ? Buffer.from(a.at(-1)!, 'base64').toString('utf16le') : a.join(' '));
    return labelled(c, a);
  });
  return { exe, make, said };
}

test('a Low copy is made, checked and made again with no synchronous call here, fenced', async (t) => {
  const root = fencedRoot(t);
  const { exe, make, said } = lowCopies(root);
  fs.mkdirSync(path.join(root, 'tools', 'low'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tools', 'low', 'planted.dll'), 'x');
  await startCheck('fence', 'exists', root); // the thread's own start
  const seen = calls(t);
  const copy = await make.makeAsync(exe);
  const checked = copy && (await make.checkAsync(copy));
  const again = await make.makeAsync(exe);
  assert.deepEqual(seen.splice(0), []);
  assert.ok(copy && checked && again, said.join('\n'));
  assert.equal(fs.readFileSync(again, 'utf8'), 'git');
  assert.ok(!fs.existsSync(path.join(root, 'tools', 'low', 'planted.dll')), 'the sweep still runs');
});

test('a realpath or existsSync that takes 400 ms here holds neither the Low copy nor the login watcher', async (t) => {
  const root = fencedRoot(t);
  const { exe, make } = lowCopies(root);
  const { tick, runs } = loginWatcher(root);
  await startCheck('fence', 'exists', root);
  const seen = calls(t, 400);
  const low = await longestStop(() => make.makeAsync(exe));
  const login = await longestStop(tick);
  assert.deepEqual(seen.splice(0), []);
  assert.ok(low < 400 && login < 400, `stood still ${low} ms and ${login} ms`);
  assert.equal(runs.length, 1);
});

test('tools/low turned into a link into a run\'s folder between two steps: nothing is written, renamed or removed there', async (t) => {
  for (const when of [/FfLock/, /\.exe$/, /low$/]) {
    const root = fencedRoot(t);
    const low = path.join(root, 'tools', 'low');
    const run = path.join(root, 'tmp', 'run');
    const plain = path.join(root, 'kept');
    let swapped: string[] | undefined;
    const { exe, make } = lowCopies(root, (script) => {
      if (swapped || !when.test(script) || !fs.existsSync(low)) return;
      setGitLauncher(undefined); // the swap is a run's, not this fenced process's
      fs.renameSync(low, plain);
      for (const n of ['theirs.exe', ...fs.readdirSync(plain)]) fs.writeFileSync(path.join(run, n), 'theirs');
      fs.symlinkSync(run, low, 'junction');
      swapped = fs.readdirSync(run).sort();
      fenceOn(root);
    });
    await make.makeAsync(exe).catch(() => undefined);
    assert.ok(swapped, `${when}: the control`);
    assert.deepEqual(fs.readdirSync(run).sort(), swapped, `${when}`);
    for (const n of swapped) assert.equal(fs.readFileSync(path.join(run, n), 'utf8'), 'theirs', `${when} ${n}`);
  }
});

function loginWatcher(root: string) {
  const appDir = path.join(root, 'daemon');
  const login = path.join(root, '.credentials.json');
  fs.writeFileSync(login, '{}');
  writeReadFenceMode(appDir, 'on');
  const runs: string[] = [];
  const said: string[] = [];
  const d = Object.create(Daemon.prototype) as { relabelLoginsInTurn(exec: unknown, say: (l: string) => void): Promise<void> };
  Object.defineProperty(d, 'cfg', { value: { root, id: 'pc', appDir } });
  Object.defineProperty(d, 'readLabelPass', { value: Promise.resolve(), writable: true });
  for (const k of ['loginLook', 'loginFiles', 'labelSystemDrive'])
    Object.defineProperty(d, k, { value: { loginLook: { files: [login], platform: 'linux' }, loginFiles: { closed: [login], left: [] }, labelSystemDrive: () => false }[k] });
  const exec = async (cmd: string) => (cmd === 'powershell.exe' && runs.push(cmd), { code: 0, stdout: '', stderr: '' });
  return { appDir, login, runs, said, tick: () => d.relabelLoginsInTurn(exec, (l) => void said.push(l)) };
}

test('the login watcher looks at the login files with no synchronous call here, and runs nothing when none is there or the mode is off', async (t) => {
  const { appDir, login, runs, said, tick } = loginWatcher(fencedRoot(t));
  const seen = calls(t);
  await tick();
  assert.deepEqual(seen.splice(0), []);
  assert.equal(runs.length, 1, said.join('\n'));
  writeReadFenceMode(appDir, 'warn');
  await tick();
  writeReadFenceMode(appDir, 'on');
  fs.rmSync(login);
  await tick();
  assert.equal(runs.length, 1);
});

test('the sandboxes\' notes, the Steam client and the log\'s size are read with no synchronous call here', async (t) => {
  const root = tmpDir('w11807-looks-', t);
  const dir = path.join(root, 'sandboxes', 's1');
  fs.mkdirSync(dir, { recursive: true });
  const checked: string[] = [];
  const w = new SandboxWorkers({ places: () => [{ id: 's1', path: dir }], stranger: (id) => (id === 'other' ? 'unknown' : undefined), remembered: () => new Map(), running: () => undefined, processIn: async () => undefined, hostDir: () => undefined, alive: () => false, changed: () => {}, log: () => {} });
  w.check = async (id) => void checked.push(id) as never;
  writeWorkers(dir, ['mine'], { at: 1 });
  fs.writeFileSync(path.join(root, 'supervisor.log'), 'x'.repeat(20));
  const seen = calls(t);
  await w.look();
  assert.deepEqual(checked, []);
  await readSteamClient({ ...realSteamDeps(), platform: 'linux', home: root });
  assert.equal(await rollDue(root, { rollBytes: 10 }), true);
  assert.equal(await rollDue(root, { rollBytes: 100 }), false);
  assert.deepEqual(seen.splice(0), []);
  writeWorkers(dir, ['other'], { at: 1 });
  assert.match(w.unknown('s1')!, /worker other/);
  await w.look();
  assert.deepEqual(checked, ['s1'], 'an unknown worker\'s sandbox is still looked at');
});

test('w11807: an editor stopped while the watch reads its log is not started again; one that crashed is', async () => {
  for (const stopped of [true, false]) {
    let procs = [{ pid: 7, ppid: 1, cmd: 'Unity' }];
    let restarts = 0;
    const u = { platform: 'linux', repo: '/nowhere', logFile: '/nowhere/log', procsNow: async () => procs, editors: (p: unknown[]) => p, reporters: () => [], restart: async () => (restarts++, 'started'), stop: async () => 'stopped', gitPackagesNow: () => undefined };
    const watch: MacUnityWatch = new MacUnityWatch(u as never, () => {}, {
      logStat: () => ({ size: 1, mtimeMs: Date.now() }),
      bridge: () => ({}),
      ping: async () => false,
      listDialogs: async () => ({ dialogs: [] }),
      logTail: async () => {
        if (stopped) watch.expectExit();
        return 'Received signal SIGSEGV';
      },
    } as never);
    await watch.tick();
    procs = [];
    await watch.tick();
    assert.equal(restarts, stopped ? 0 : 1);
  }
});

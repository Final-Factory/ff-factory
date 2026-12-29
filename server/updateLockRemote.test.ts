// w7143: the ssh deploy's remote update lock (server/updateLockRemote.ts, scripts/worker/updateLockHold.ts), run for real in
// scratch folders on this computer: the Windows holder through the same PowerShell bootstrap the deploy uses (win.LOCAL),
// the Mac holder through `bash -s`, and two deploys that overlap.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import * as win from './machineDeployWin.ts';
import * as lockRemote from './updateLockRemote.ts';
import { hold } from '../scripts/worker/updateLockHold.ts';
import { updateLockFile } from '../scripts/worker/updateLock.ts';
import { ROOT } from './config.ts';

const made: string[] = [];
const scratch = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w7143-'));
  made.push(d);
  return d;
};
// The tests' temp folder must be empty after them (w6835); a holder just ended may still hold a file for a moment on Windows.
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
/** The code as the deploy ships it, read from this working tree (lockCode reads HEAD, which a test of uncommitted code lacks). */
const code = () => {
  const files: Record<string, string> = { 'package.json': '{ "type": "module" }\n' };
  for (const f of lockRemote.LOCK_CODE_FILES) files[f] = fs.readFileSync(path.join(ROOT, f), 'utf8');
  return lockRemote.packCode(files);
};
const flag = Number(process.versions.node.split('.')[0]) < 23 || (Number(process.versions.node.split('.')[0]) === 22 && Number(process.versions.node.split('.')[1]) < 18);
const holderPid = (dir: string) => JSON.parse(fs.readFileSync(updateLockFile(dir), 'utf8')).pid as number;
const until = async (ok: () => boolean, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
};

function winSession(dir: string, what: string): lockRemote.HoldSession {
  const [cmd, args] = win.scriptCommand(win.LOCAL);
  return {
    cmd,
    args,
    stdin: win.stdinOf(lockRemote.winHoldScript({ appDir: dir, node: process.execPath, flag, what }), code()),
    keepOpen: false,
    release: async () => {
      const r = await win.psScript(win.LOCAL, lockRemote.winReleaseScript(dir), { timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(win.failureDetail(r));
    },
  };
}

const bash = process.platform === 'win32' ? spawnSync('bash', ['-c', 'exit 0']).status === 0 : true;
function macSession(dir: string, what: string): lockRemote.HoldSession {
  const d = `'${dir.replace(/\\/g, '/')}'`;
  return {
    cmd: 'bash',
    args: ['-s'],
    stdin: lockRemote.macHoldScript({ dir: d, node: process.execPath.replace(/\\/g, '/'), flag, what, code: code() }),
    keepOpen: true,
    release: async () => {
      const r = spawnSync('bash', ['-s'], { input: lockRemote.macReleaseScript(d) });
      if (r.status !== 0) throw new Error(String(r.stderr));
    },
  };
}

test('Windows: the deploy holds the lock through the PowerShell bootstrap and lets go on release', { skip: process.platform !== 'win32' && 'PowerShell 5.1 runs on Windows only' }, async () => {
  const dir = scratch();
  const said: string[] = [];
  const lock = await lockRemote.holdLock(winSession(dir, 'deploy A'), (l) => said.push(l));
  assert.deepEqual([lock.held, lock.how], [true, 'took'], said.join('\n'));
  const pid = holderPid(dir);
  assert.notEqual(pid, process.pid, 'the lock is the holder process\'s, not the portal\'s');
  assert.ok(fs.existsSync(path.join(dir, lockRemote.LOCK_CODE_DIR, 'scripts', 'worker', 'updateLock.ts')), 'the code was unpacked');
  await lock.release();
  assert.equal(fs.existsSync(updateLockFile(dir)), false, 'released');
  assert.equal(fs.existsSync(path.join(dir, lockRemote.RELEASE_FILE)), false, 'the release file is cleaned up');
});

test('Windows: a second deploy waits for the first, then takes the lock', { skip: process.platform !== 'win32' && 'PowerShell 5.1 runs on Windows only' }, async () => {
  const dir = scratch();
  const a = await lockRemote.holdLock(winSession(dir, 'deploy A'), () => undefined);
  assert.equal(a.held, true);
  const said: string[] = [];
  const bP = lockRemote.holdLock(winSession(dir, 'deploy B'), (l) => said.push(l));
  await until(() => said.some((l) => /deploy A/.test(l)));
  assert.match(said.join('\n'), /deploy A.*is updating this daemon; waiting for it/, 'B says whom it waits for');
  await a.release();
  const b = await bP;
  assert.deepEqual([b.held, b.how], [true, 'waited'], said.join('\n'));
  await b.release();
  assert.equal(fs.existsSync(updateLockFile(dir)), false);
});

test('Mac script: the holder takes the lock under bash -s and lets go on release', { skip: !bash && 'no bash' }, async () => {
  const dir = scratch();
  const said: string[] = [];
  const s = macSession(dir, 'deploy M');
  const lock = await lockRemote.holdLock(s, (l) => said.push(l));
  assert.deepEqual([lock.held, lock.how], [true, 'took'], said.join('\n'));
  assert.ok(fs.existsSync(updateLockFile(dir)));
  await lock.release();
  assert.equal(fs.existsSync(updateLockFile(dir)), false, 'released by the release file');
});

test('Mac script: a portal that dies mid-deploy leaves no live lock (the session\'s stdin closes)', { skip: !bash && 'no bash' }, async () => {
  const dir = scratch();
  const child = spawn('bash', ['-s'], { windowsHide: true });
  const closed = new Promise((r) => child.on('close', r));
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stdin.write(macSession(dir, 'deploy P').stdin);
  await until(() => /FFLOCK took held=true/.test(out));
  assert.ok(fs.existsSync(updateLockFile(dir)));
  child.stdin.end(); // ssh's channel closing, as when the portal's ssh client dies
  await until(() => !fs.existsSync(updateLockFile(dir)), 15_000);
  await closed;
});

test('a holder that cannot run: the deploy goes on without the lock and says why', async () => {
  const said: string[] = [];
  const lock = await lockRemote.holdLock({ cmd: process.execPath, args: ['-e', 'console.error("no node here"); process.exit(3)'], stdin: '', keepOpen: false, release: async () => undefined }, (l) => said.push(l));
  assert.deepEqual([lock.held, lock.how], [false, 'none']);
  assert.match(said.join('\n'), /WARNING: update lock \(w7143, warn\).*exit code 3: no node here.*goes on without the lock/);
  await lock.release();
});

test('a holder that never answers: the deploy goes on after its answer time and ends the session', async () => {
  const said: string[] = [];
  const lock = await lockRemote.holdLock({ cmd: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], stdin: '', keepOpen: true, release: async () => undefined }, (l) => said.push(l), { answerMs: 300, exitWaitMs: 200 });
  assert.equal(lock.held, false);
  assert.match(said.join('\n'), /no answer and no line from the lock's holder/);
  await lock.release();
});

test('hold: lets go at its deadline, so a deploy that never released leaves no lock (nobody at the machine)', async () => {
  const dir = scratch();
  const said: string[] = [];
  const why = await hold(dir, 'deploy D', path.join(dir, lockRemote.RELEASE_FILE), 300, { say: (l) => said.push(l), pollMs: 50 });
  assert.equal(why, 'deadline');
  assert.equal(fs.existsSync(updateLockFile(dir)), false);
  assert.match(said.join('\n'), /FFLOCK took held=true[\s\S]*released by the deadline/);
});

test('hold: a session that ends lets go at once', async () => {
  const dir = scratch();
  let end!: (why: string) => void;
  const p = hold(dir, 'deploy E', path.join(dir, lockRemote.RELEASE_FILE), 60_000, { say: () => undefined, pollMs: 20, ended: new Promise((r) => (end = r)) });
  await until(() => fs.existsSync(updateLockFile(dir)));
  end('SIGHUP');
  assert.equal(await p, 'SIGHUP');
  assert.equal(fs.existsSync(updateLockFile(dir)), false);
});

test('hold: warn goes on past another updater after its wait, and says held=false', async () => {
  const dir = scratch();
  // Another updater on the machine: a live pid (this one) under a lock this process never took, so it is not reentrant.
  fs.writeFileSync(updateLockFile(dir), JSON.stringify({ pid: process.pid, what: 'the installer', at: new Date().toISOString(), host: os.hostname(), nonce: 'someone-else' }));
  const said: string[] = [];
  const why = await hold(dir, 'deploy W', path.join(dir, lockRemote.RELEASE_FILE), 100, { say: (l) => said.push(l), pollMs: 20, waitMs: 300 });
  assert.equal(why, 'deadline');
  assert.match(said.join('\n'), /would be refused under enforce[\s\S]*FFLOCK warned held=false/);
  assert.equal(JSON.parse(fs.readFileSync(updateLockFile(dir), 'utf8')).nonce, 'someone-else', 'the other updater\'s lock is left alone');
});

test('the shipped code imports nothing outside itself and node builtins', () => {
  for (const f of lockRemote.LOCK_CODE_FILES) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const m of src.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)) {
      const spec = m[1];
      if (spec.startsWith('node:')) continue;
      const target = path.relative(ROOT, path.resolve(path.dirname(path.join(ROOT, f)), spec)).replace(/\\/g, '/');
      assert.ok(lockRemote.LOCK_CODE_FILES.includes(target), `${f} imports ${spec}, which the deploy does not ship`);
    }
  }
});

test('w7143 review: a second deploy\'s holder starting cannot remove the release the first deploy just wrote', async () => {
  const dir = scratch();
  const a = lockRemote.releaseFileFor('deploy-a');
  const b = lockRemote.releaseFileFor('deploy-b');
  assert.notEqual(a, b);
  const aP = hold(dir, 'deploy A', path.join(dir, a), 60_000, { say: () => undefined, pollMs: 200 });
  await until(() => fs.existsSync(updateLockFile(dir)));
  fs.writeFileSync(path.join(dir, a), ''); // deploy A lets go...
  const bP = hold(dir, 'deploy B', path.join(dir, b), 100, { say: () => undefined, pollMs: 20, waitMs: 60_000 }); // ...as B's holder starts
  assert.equal(await aP, 'released', 'A saw its own release');
  assert.equal(await bP, 'deadline');
  assert.equal(fs.existsSync(updateLockFile(dir)), false);
});

test('w7143 review: lock code that cannot be read is gone past with a warning, like a holder that cannot run', async () => {
  const said: string[] = [];
  const code = await lockRemote.packedLockCode('/nowhere', (l) => said.push(l), async () => { throw new Error('not in HEAD'); });
  assert.equal(code, undefined);
  assert.match(said.join('\n'), /WARNING: update lock \(w7143, warn\): could not read the lock's code \(not in HEAD\); the deploy goes on without the lock/);
  assert.deepEqual([lockRemote.NO_LOCK.held, lockRemote.NO_LOCK.how], [false, 'none']);
  assert.ok((await lockRemote.packedLockCode(ROOT, () => undefined))?.length, 'this checkout\'s HEAD has the code');
});

test('w7143 review: the release file names stay plain file names', () => {
  assert.equal(lockRemote.releaseFileFor('1a2b-3c'), 'update-lock.1a2b-3c.release');
  assert.equal(lockRemote.releaseFileFor("x/../'y"), 'update-lock.xy.release');
  assert.match(lockRemote.macReleaseScript("'/d'", 'update-lock.q.release'), /\$F\/update-lock\.q\.release/);
  assert.match(lockRemote.winReleaseScript('C:\d', 'update-lock.q.release'), /'update-lock\.q\.release'/);
});

// w7189: the renew file, the liveness signal that works whatever the ssh server does with a session that drops.
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('w7189 Windows: a portal that dies mid-deploy (its session killed) leaves the holder running, and the stale renew file ends it', { skip: process.platform !== 'win32' && 'PowerShell 5.1 runs on Windows only' }, async () => {
  const dir = scratch();
  const renewFile = lockRemote.renewFileFor('deploy-k');
  const [cmd, args] = win.scriptCommand(win.LOCAL);
  const child = spawn(cmd, args, { windowsHide: true });
  try {
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.stdin.end(win.stdinOf(lockRemote.winHoldScript({ appDir: dir, node: process.execPath, flag, what: 'deploy K', renewFile, staleMs: 3_000 }), code()));
    await until(() => /FFLOCK took held=true/.test(out));
    const pid = holderPid(dir);
    assert.ok(fs.existsSync(path.join(dir, renewFile)), 'the holder made its renew file at the take');
    // 'exit', not 'close': the holder inherits the session's stdout, so 'close' comes only once the holder itself has gone.
    const exited = new Promise((r) => child.on('exit', r));
    child.kill(); // the session's PowerShell ends, as when sshd drops a dead portal's session
    await exited;
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(alive(pid), 'measured: on Windows the holder outlives its session (the reason for w7189)');
    const t0 = Date.now();
    await until(() => !fs.existsSync(updateLockFile(dir)), 15_000);
    assert.ok(Date.now() - t0 < 10_000, 'released by the stale renew file, not the 40 min deadline');
    await until(() => !alive(pid), 10_000);
    assert.equal(fs.existsSync(path.join(dir, renewFile)), false, 'the renew file is cleaned up');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    // Destroy stdio handles so an inherited pipe on Windows cannot keep the test process alive (w11828).
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
});

test('w7189 Windows: a deploy that renews keeps the lock past the stale time, then lets go on release', { skip: process.platform !== 'win32' && 'PowerShell 5.1 runs on Windows only' }, async () => {
  const dir = scratch();
  const renewFile = lockRemote.renewFileFor('deploy-r');
  // Each renewal starts a PowerShell 5.1. On a busy CI runner one start took over 3 s, so a fixed 3 s stale time saw 1
  // renewal in 6 s and the lock went stale between two renewals (w8987, #2175's Windows tests, 2026-12-10). The stale
  // time is set from a renewal timed here: four of them, and never under 3 s.
  const t = Date.now();
  const warm = await win.psScript(win.LOCAL, lockRemote.winRenewScript(dir, renewFile), { timeoutMs: 60_000 });
  assert.equal(warm.code, 0, win.failureDetail(warm));
  const staleMs = Math.max(3_000, 4 * (Date.now() - t));
  const s = winSession(dir, 'deploy R');
  s.stdin = win.stdinOf(lockRemote.winHoldScript({ appDir: dir, node: process.execPath, flag, what: 'deploy R', renewFile, staleMs }), code());
  let renewals = 0;
  s.renew = async () => {
    const r = await win.psScript(win.LOCAL, lockRemote.winRenewScript(dir, renewFile), { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(win.failureDetail(r));
    renewals++;
  };
  const lock = await lockRemote.holdLock(s, () => undefined, { renewMs: 700 });
  assert.equal(lock.held, true);
  await new Promise((r) => setTimeout(r, 2 * staleMs));
  assert.ok(fs.existsSync(updateLockFile(dir)), `still held after twice the stale time, ${staleMs} ms (${renewals} renewals)`);
  assert.ok(renewals >= 2);
  await lock.release();
  assert.equal(fs.existsSync(updateLockFile(dir)), false);
  const r = await win.psScript(win.LOCAL, lockRemote.winRenewScript(dir, renewFile), { timeoutMs: 60_000 });
  assert.equal(r.code, 0, 'a late renewal after the release is harmless');
  assert.equal(fs.existsSync(path.join(dir, renewFile)), false, 'and makes no file');
});

test('w7189 Mac script: with its stdin still open, a deploy that stops renewing loses the lock at the stale time', { skip: !bash && 'no bash' }, async () => {
  const dir = scratch();
  const d = `'${dir.replace(/\\/g, '/')}'`;
  const renewFile = lockRemote.renewFileFor('deploy-m');
  const child = spawn('bash', ['-s'], { windowsHide: true });
  const closed = new Promise((r) => child.on('close', r));
  let out = '';
  child.stdout.on('data', (x) => (out += x));
  child.stdin.write(lockRemote.macHoldScript({ dir: d, node: process.execPath.replace(/\\/g, '/'), flag, what: 'deploy M', code: code(), renewFile, staleMs: 2_000 }));
  await until(() => /FFLOCK took held=true/.test(out));
  const r1 = spawnSync('bash', ['-s'], { input: lockRemote.macRenewScript(d, renewFile) });
  assert.equal(r1.status, 0, String(r1.stderr));
  await until(() => !fs.existsSync(updateLockFile(dir)), 15_000);
  // The holder deletes the lock file and only then prints its release line (scripts/worker/updateLockHold.ts), so wait for
  // the line too: on a busy CI runner it came after the file was gone (#1382's Windows tests, 2026-11-30).
  await until(() => /FFLOCK released/.test(out), 15_000);
  assert.match(out, /FFLOCK released renew stale/);
  const r2 = spawnSync('bash', ['-s'], { input: lockRemote.macRenewScript(d, renewFile) });
  assert.equal(r2.status, 0, 'a renewal after the holder let go exits 0');
  assert.equal(fs.existsSync(path.join(dir, renewFile)), false, 'and makes no file');
  child.stdin.end();
  await closed;
});

test('w7189 hold: lets go when the renew file goes stale, keeps holding while it is touched', async () => {
  const dir = scratch();
  const renew = path.join(dir, lockRemote.renewFileFor('h'));
  const said: string[] = [];
  const t = setInterval(() => fs.existsSync(renew) && fs.utimesSync(renew, new Date(), new Date()), 100);
  const p = hold(dir, 'deploy H', path.join(dir, lockRemote.releaseFileFor('h')), 60_000, { say: (l) => said.push(l), pollMs: 20, renewFile: renew, staleMs: 500 });
  await until(() => fs.existsSync(updateLockFile(dir)));
  await new Promise((r) => setTimeout(r, 1_500));
  assert.ok(fs.existsSync(updateLockFile(dir)), 'renewed: still held after three stale times');
  clearInterval(t);
  assert.equal(await p, 'renew stale');
  assert.equal(fs.existsSync(updateLockFile(dir)), false);
  assert.equal(fs.existsSync(renew), false);
  assert.match(said.join('\n'), /stopped renewing.*released/);
});

test('w7189 holdLock: renews only while held and stops at release; a failed renewal is said and retried', async () => {
  let n = 0;
  const said: string[] = [];
  const lock = await lockRemote.holdLock(
    {
      cmd: process.execPath,
      args: ['-e', 'console.log("FFLOCK took held=true"); setTimeout(() => {}, 60_000)'],
      stdin: '',
      keepOpen: false,
      release: async () => undefined,
      renew: async () => {
        if (++n === 1) throw new Error('ssh flapped');
      },
    },
    (l) => said.push(l),
    { renewMs: 50, exitWaitMs: 100 },
  );
  await until(() => n >= 3);
  await lock.release();
  const at = n;
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(n <= at + 1, 'no renewals after the release');
  assert.match(said.join('\n'), /could not renew the lock \(ssh flapped\)/);

  let m = 0;
  const none = await lockRemote.holdLock({ cmd: process.execPath, args: ['-e', 'console.log("FFLOCK warned held=false"); setTimeout(() => {}, 60_000)'], stdin: '', keepOpen: false, release: async () => undefined, renew: async () => void m++ }, () => undefined, { renewMs: 50, exitWaitMs: 100 });
  await new Promise((r) => setTimeout(r, 300));
  await none.release();
  assert.equal(m, 0, 'nothing to renew without the lock');
});

test('w7121 enforce: the holder refuses past a live updater, leaves its lock, and the deploy stops', async () => {
  const dir = scratch();
  fs.writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({ updateLock: 'enforce' }));
  fs.writeFileSync(updateLockFile(dir), JSON.stringify({ pid: process.pid, what: 'the installer', at: new Date().toISOString(), host: os.hostname(), nonce: 'someone-else' }));
  const said: string[] = [];
  const why = await hold(dir, 'deploy R', path.join(dir, lockRemote.RELEASE_FILE), 60_000, { say: (l) => said.push(l), pollMs: 20, waitMs: 200 });
  assert.equal(why, 'refused');
  assert.match(said.join('\n'), /Not updating:[\s\S]*FFLOCK refused held=false/);
  assert.equal(JSON.parse(fs.readFileSync(updateLockFile(dir), 'utf8')).nonce, 'someone-else', 'the other updater\'s lock is left alone');

  const lock = await lockRemote.holdLock({ cmd: process.execPath, args: ['-e', 'console.log("Not updating: the installer is updating this daemon"); console.log("FFLOCK refused held=false")'], stdin: '', keepOpen: false, release: async () => undefined }, () => undefined);
  assert.deepEqual([lock.held, lock.how], [false, 'refused']);
  assert.throws(() => lockRemote.stopIfRefused(lock), /Not deploying: another update holds this machine's update lock/);
  assert.doesNotThrow(() => lockRemote.stopIfRefused({ held: false, how: 'warned', release: async () => undefined }), 'warn goes on');
  await lock.release();
});

test('w7192 holdLock: each renewal is timed from the start of the one before, so a slow renewal does not push the next', async () => {
  const starts: number[] = [];
  const lock = await lockRemote.holdLock(
    {
      cmd: process.execPath,
      args: ['-e', 'console.log("FFLOCK took held=true"); setTimeout(() => {}, 60_000)'],
      stdin: '',
      keepOpen: false,
      release: async () => undefined,
      // A renewal that takes most of the period (an ssh that hangs to its timeout, scaled down).
      renew: async () => {
        starts.push(Date.now());
        await new Promise((r) => setTimeout(r, 150));
      },
    },
    () => undefined,
    { renewMs: 200, exitWaitMs: 100 },
  );
  await until(() => starts.length >= 5);
  await lock.release();
  const gaps = starts.slice(1).map((t, i) => t - starts[i]!).sort((a, b) => a - b);
  // From the start: about 200 ms apart. From the end (before w7192): about 350 ms.
  assert.ok(gaps[Math.floor(gaps.length / 2)]! < 290, `median gap between renewal starts ${gaps.join(', ')} ms`);
});

test('w7192 holdLock: renewing stops once the holder session closes (it let go by itself), before the deploy releases', async () => {
  let n = 0;
  const lock = await lockRemote.holdLock(
    { cmd: process.execPath, args: ['-e', 'console.log("FFLOCK took held=true"); setTimeout(() => {}, 150)'], stdin: '', keepOpen: false, release: async () => undefined, renew: async () => void n++ },
    () => undefined,
    { renewMs: 30, exitWaitMs: 100 },
  );
  await new Promise((r) => setTimeout(r, 600));
  const at = n;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(n, at, 'no renewals after the holder session closed');
  await lock.release();
});

function fakeChild() {
  const proc = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const stdin = Object.assign(new EventEmitter(), { write: () => true, end: () => undefined });
  let closed = false;
  const close = (code: number | null = 0) => {
    if (closed) return;
    closed = true;
    proc.emit('close', code);
  };
  let killed = false;
  const child: lockRemote.HoldChild & { stdout: EventEmitter; stderr: EventEmitter; close: (code?: number | null) => void; readonly killed: boolean } = {
    stdout,
    stderr,
    stdin,
    on: (ev: 'close' | 'error', cb: (...args: any[]) => void) => proc.on(ev, cb),
    kill: () => {
      killed = true;
      close(null);
    },
    close,
    get killed() {
      return killed;
    },
  };
  return child;
}

const fakeSession = (): lockRemote.HoldSession => ({ cmd: 'fake', args: [], stdin: '', keepOpen: true, release: async () => undefined });

test('w7192 holdLock: a holder that keeps saying it waits is answered for past answerMs (a silent one is gone past: the test above)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const c = fakeChild();
  const said: string[] = [];
  let settled = false;
  const p = lockRemote.holdLock(fakeSession(), (l) => said.push(l), { answerMs: 400, exitWaitMs: 100, spawn: () => c });
  void p.then(() => (settled = true));
  for (let i = 1; i < 8; i++) {
    t.mock.timers.tick(100);
    await Promise.resolve();
    assert.equal(settled, false, `still waiting after ${i * 100} ms`);
    c.stdout.emit('data', `Update lock (w7121): waiting ${i}\n`);
  }
  t.mock.timers.tick(100);
  c.stdout.emit('data', 'FFLOCK waited held=true\n');
  const chatty = await p;
  assert.deepEqual([chatty.held, chatty.how], [true, 'waited'], 'answered after 800 ms of lines with a 400 ms answer wait');
  assert.match(said.join('\n'), /waiting 7/);
  c.close(0);
  await chatty.release();
});

test('w7198 holdLock: lines restart the answer wait only up to its cap, and empty lines restart nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const c1 = fakeChild();
  const said: string[] = [];
  let settled1 = false;
  const p1 = lockRemote.holdLock(fakeSession(), (l) => said.push(l), { answerMs: 200, answerCapMs: 700, exitWaitMs: 100, spawn: () => c1 });
  void p1.then(() => (settled1 = true));
  for (let elapsed = 0; elapsed < 600; elapsed += 100) {
    t.mock.timers.tick(100);
    await Promise.resolve();
    assert.equal(settled1, false, `a holder that prints forever is still answered for at ${elapsed + 100} ms`);
    c1.stdout.emit('data', 'Update lock (w7121): waiting\n');
  }
  t.mock.timers.tick(99);
  await Promise.resolve();
  assert.equal(settled1, false, 'a holder that prints forever is still answered for just before the cap (699 ms)');
  t.mock.timers.tick(1);
  const chatty = await p1;
  assert.deepEqual([chatty.held, chatty.how], [false, 'none']);
  assert.match(said.join('\n'), /no answer from the lock's holder in \d+ min, the most the deploy waits/);
  const rel1 = chatty.release();
  await Promise.resolve();
  t.mock.timers.tick(100);
  await rel1;
  assert.equal(c1.killed, true, 'the stuck holder session is ended after exitWaitMs');

  const c2 = fakeChild();
  const said2: string[] = [];
  let settled2 = false;
  const p2 = lockRemote.holdLock(fakeSession(), (l) => said2.push(l), { answerMs: 200, answerCapMs: 5_000, exitWaitMs: 100, spawn: () => c2 });
  void p2.then(() => (settled2 = true));
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(50);
    c2.stdout.emit('data', '\n');
    c2.stdout.emit('data', '   \r\n');
    await Promise.resolve();
    assert.equal(settled2, false, `still waiting before answerMs at ${(i + 1) * 50} ms`);
  }
  t.mock.timers.tick(50);
  const blank = await p2;
  assert.deepEqual([blank.held, blank.how], [false, 'none']);
  assert.match(said2.join('\n'), /no answer and no line from the lock's holder/);
  const rel2 = blank.release();
  await Promise.resolve();
  t.mock.timers.tick(100);
  await rel2;
  assert.equal(c2.killed, true, 'the silent holder session is ended after exitWaitMs');
});

test('w11828 holdLock: release destroys stdio and unrefs a killed child that does not close, awaits in-flight renewal, and shares release on timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const proc = new EventEmitter();
  const destroyed = { stdin: false, stdout: false, stderr: false };
  let unrefed = false;
  let killed = false;
  const stdout = Object.assign(new EventEmitter(), { destroy: () => (destroyed.stdout = true) });
  const stderr = Object.assign(new EventEmitter(), { destroy: () => (destroyed.stderr = true) });
  const stdin = Object.assign(new EventEmitter(), { write: () => true, end: () => undefined, destroy: () => (destroyed.stdin = true) });
  const stuckChild: lockRemote.HoldChild = {
    stdout,
    stderr,
    stdin,
    on: (ev: 'close' | 'error', cb: (...args: any[]) => void) => proc.on(ev, cb),
    kill: () => {
      killed = true;
      // Intentionally do NOT emit 'close', simulating a Windows grandchild holding inherited stdio pipes.
    },
    unref: () => {
      unrefed = true;
    },
  };
  let finishRenew!: () => void;
  let renewDone = false;
  const session: lockRemote.HoldSession = {
    ...fakeSession(),
    renew: () =>
      new Promise<void>((r) => {
        finishRenew = () => {
          renewDone = true;
          r();
        };
      }),
  };
  const lockP = lockRemote.holdLock(session, () => undefined, { renewMs: 100, exitWaitMs: 50, spawn: () => stuckChild });
  stdout.emit('data', 'FFLOCK took held=true\n');
  const lock = await lockP;
  // Trigger a renewal that stays in-flight when release() is called.
  t.mock.timers.tick(100);
  await Promise.resolve();
  assert.equal(typeof finishRenew, 'function', 'renewal started');

  const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };
  let released = false;
  const relP = lock.release().then(() => (released = true));
  await flush();
  t.mock.timers.tick(50); // exitWaitMs -> child.kill()
  await flush();
  assert.equal(killed, true);
  t.mock.timers.tick(2_000); // post-kill close wait -> destroy stdio + unref
  await flush();
  assert.deepEqual(destroyed, { stdin: true, stdout: true, stderr: true }, 'stdio pipes destroyed when close never arrives');
  assert.equal(unrefed, true, 'child unrefed when close never arrives');
  assert.equal(released, false, 'release waits for in-flight renewal');
  finishRenew();
  await relP;
  assert.equal(renewDone, true);
  assert.equal(released, true);

  // Calling lock.release() after goOn() shares the single release() without invoking s.release() twice.
  const c2 = fakeChild();
  let releaseCalls = 0;
  const p2 = lockRemote.holdLock({ ...fakeSession(), release: async () => void releaseCalls++ }, () => undefined, { answerMs: 100, exitWaitMs: 50, spawn: () => c2 });
  t.mock.timers.tick(100);
  const lock2 = await p2;
  const r2 = lock2.release();
  await flush();
  t.mock.timers.tick(50);
  await r2;
  assert.equal(releaseCalls, 1, 'goOn() and lock.release() share one s.release() call');
  assert.equal(c2.killed, true);
});

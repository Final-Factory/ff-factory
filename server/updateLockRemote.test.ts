// w7143: the ssh deploy's remote update lock (server/updateLockRemote.ts, scripts/worker/updateLockHold.ts), run for real in
// scratch folders on this computer: the Windows holder through the same PowerShell bootstrap the deploy uses (win.LOCAL),
// the Mac holder through `bash -s`, and two deploys that overlap.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  assert.match(said.join('\n'), /no answer from the lock's holder/);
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
});

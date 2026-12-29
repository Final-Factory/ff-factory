// w11505: the kernel's verdict on "a sandbox worker writes temp files in its own temp folder only" (docs/worker-fence.md
// "Own temp folder only"): the worker itself, a process it starts, a link in its own folder that leads out, another worker's
// folder, the temp root and, on macOS, the user's Darwin temp folder, which macOS programs use whatever TMPDIR says.
// Windows, where the temp root's label decides: tempRootLockWin.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SANDBOX_EXEC, fencedArgv, slotFenceFor, type WorkerFence } from '../server/workerFence.ts';
import { slotScope } from './slotFence.ts';
import { FF_LANDLOCK, writeLockArgs } from './writeLock.ts';
import { MAC_DOTNET_DIR, makeDotnetShm } from './dotnetShm.ts';

/** Writes each path itself and through a shell it starts; prints {path: [direct, child]}. */
const PROBE = `import json, os, subprocess, sys
out = {}
for p in sys.argv[1:]:
    try:
        with open(p, 'w') as f:
            f.write('x')
        a = 'ok'
    except OSError as e:
        a = 'refused' if e.errno in (1, 13) else 'error %d' % e.errno
    c = subprocess.run(['/bin/sh', '-c', 'echo x > "$0"', p + '.child'], stderr=subprocess.DEVNULL).returncode
    out[p] = [a, 'ok' if c == 0 else 'refused']
print(json.dumps(out))
`;
const OK = ['ok', 'ok'];
const NO = ['refused', 'refused'];

function layout() {
  let base: string;
  try {
    base = fs.mkdtempSync('/tmp/w11505-');
  } catch {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'w11505-'));
  }
  base = fs.realpathSync(base);
  const root = path.join(base, 'root');
  const own = path.join(root, 'tmp', 'ffa-aaaaaaaa');
  const sibling = path.join(root, 'tmp', 'ffa-bbbbbbbb');
  const darwinTemp = path.join(base, 'T');
  const darwinCache = path.join(base, 'C');
  for (const d of [own, sibling, darwinTemp, darwinCache, path.join(root, 'sandboxes', 'slot1'), path.join(root, 'claude', 'ff-slots', 'slot1'), path.join(root, 'claude', 'projects')]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(sibling, path.join(own, 'to-sibling'));
  fs.symlinkSync(darwinTemp, path.join(own, 'to-darwin'));
  const probe = path.join(root, 'probe.py');
  fs.writeFileSync(probe, PROBE);
  const scope = slotScope({ root, sandbox: 'slot1', sessions: ['aaaaaaaa'] })!;
  return { base, root, own, sibling, darwinTemp, darwinCache, probe, scope, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

function verdicts(argv: string[], paths: string[]): Record<string, string[]> {
  const r = spawnSync(argv[0]!, [...argv.slice(1), ...paths], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `${r.error ?? ''} ${r.stderr}`);
  return JSON.parse(r.stdout) as Record<string, string[]>;
}

const nested = process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC) && spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status !== 0;
test('live macOS: a worker and its child write temp files in its own temp folder only (w11505)', { skip: (process.platform !== 'darwin' && 'macOS only') || (nested && 'sandbox-exec cannot nest here'), timeout: 180_000 }, () => {
  const l = layout();
  try {
    const base: WorkerFence = { kind: 'seatbelt', root: l.root, home: path.join(l.base, 'home'), darwinTemp: l.darwinTemp, darwinCache: l.darwinCache };
    const f = {
      own: path.join(l.own, 'a'),
      sibling: path.join(l.sibling, 'a'),
      viaLink: path.join(l.own, 'to-sibling', 'b'),
      root: path.join(l.root, 'tmp', 'stray'),
      darwin: path.join(l.darwinTemp, 'tmp.abc'),
      darwinViaLink: path.join(l.own, 'to-darwin', 'c'),
      apple: path.join(l.darwinTemp, 'xcrun_db-x'),
    };
    const run = (fence: WorkerFence) => verdicts(fencedArgv(fence, '/usr/bin/python3', ['-I', l.probe]), Object.values(f));
    const on = run({ ...slotFenceFor(base, l.scope), darwinTempClosed: true });
    assert.deepEqual(on[f.own], OK, 'its own temp folder');
    assert.deepEqual(on[f.sibling], NO, "another worker's temp folder");
    assert.deepEqual(on[f.viaLink], NO, "another worker's, through a link in its own");
    assert.deepEqual(on[f.root], NO, 'the temp root itself');
    assert.deepEqual(on[f.darwin], NO, 'the Darwin temp folder');
    assert.deepEqual(on[f.darwinViaLink], NO, 'the Darwin temp folder, through a link in its own');
    assert.deepEqual(on[f.apple], OK, 'what Apple code writes there whatever TMPDIR says');
    assert.deepEqual(fs.readdirSync(l.sibling), [], 'nothing arrived');
    assert.deepEqual(run(slotFenceFor(base, l.scope))[f.darwin], OK, 'ownTemp off or warn: the Darwin temp folder stays open');
  } finally {
    l.done();
  }
});

test('live macOS: makeDotnetShm pre-creates /private/tmp/.dotnet/shm safely and a fenced worker can use .dotnet/shm and LicenseClient sockets without opening /tmp (w11505)', { skip: (process.platform !== 'darwin' && 'macOS only') || (nested && 'sandbox-exec cannot nest here'), timeout: 180_000 }, () => {
  // 1. Symlink safety and fast-path of makeDotnetShm on macOS (dir_fd, no /proc/self/fd)
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11505-dotnet-')));
  try {
    const own = path.join(tmp, 'own');
    fs.mkdirSync(own, { mode: 0o700 });
    const dotnet = path.join(tmp, '.dotnet');
    makeDotnetShm(dotnet);
    assert.equal(fs.statSync(dotnet).mode & 0o7777, 0o1777);
    assert.equal(fs.statSync(path.join(dotnet, 'shm')).mode & 0o7777, 0o1777);
    // Fast-path: both exist as real dirs, so python is not spawned
    makeDotnetShm(dotnet, { python: '/nonexistent-python-w11505' });
    // Existing .dotnet without shm: makes shm 1777 and leaves .dotnet's mode alone
    const partial = path.join(tmp, 'partial');
    fs.mkdirSync(partial, { mode: 0o755 });
    makeDotnetShm(partial);
    assert.equal(fs.statSync(partial).mode & 0o7777, 0o755);
    assert.equal(fs.statSync(path.join(partial, 'shm')).mode & 0o7777, 0o1777);
    // Symlink at shm: left alone, target untouched
    fs.rmSync(path.join(dotnet, 'shm'), { recursive: true });
    fs.symlinkSync(own, path.join(dotnet, 'shm'));
    makeDotnetShm(dotnet);
    assert.equal(fs.statSync(own).mode & 0o7777, 0o700);
    // Symlink at .dotnet: left alone, nothing made in target
    const linked = path.join(tmp, 'linked');
    fs.symlinkSync(own, linked);
    makeDotnetShm(linked);
    assert.equal(fs.statSync(own).mode & 0o7777, 0o700);
    assert.ok(!fs.existsSync(path.join(own, 'shm')));
    // Regular file at .dotnet: left alone without throwing
    const reg = path.join(tmp, 'reg');
    fs.writeFileSync(reg, 'x');
    makeDotnetShm(reg);
    assert.ok(fs.statSync(reg).isFile());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 2. Live Seatbelt verdict: pre-created /private/tmp/.dotnet/shm + LicenseClient socket work, mkdtemp in /private/tmp stays refused
  makeDotnetShm(MAC_DOTNET_DIR);
  const l = layout();
  try {
    const base: WorkerFence = { kind: 'seatbelt', root: l.root, home: path.join(l.base, 'home'), darwinTemp: l.darwinTemp, darwinCache: l.darwinCache };
    const fence = { ...slotFenceFor(base, l.scope), darwinTempClosed: true };
    const sock = `/private/tmp/Unity-LicenseClient-w11505-${process.pid}.sock`;
    const mutexDir = `/private/tmp/.dotnet/shm/w11505-${process.pid}`;
    const check = `import json, os, socket, sys, tempfile
sock_path, mutex_dir = sys.argv[1], sys.argv[2]
res = {}
try:
    os.mkdir(mutex_dir)
    p = os.path.join(mutex_dir, 'm')
    with open(p, 'w') as f:
        f.write('ok')
    os.unlink(p)
    os.rmdir(mutex_dir)
    res['dotnet_shm'] = 'ok'
except OSError as e:
    res['dotnet_shm'] = 'err %d' % e.errno
try:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(sock_path)
    s.close()
    os.unlink(sock_path)
    res['license_sock'] = 'ok'
except OSError as e:
    res['license_sock'] = 'err %d' % e.errno
try:
    d = tempfile.mkdtemp(prefix='.coreclr.', dir='/private/tmp')
    os.rmdir(d)
    res['coreclr_mkdtemp'] = 'ok'
except OSError as e:
    res['coreclr_mkdtemp'] = 'refused' if e.errno in (1, 13) else 'err %d' % e.errno
print(json.dumps(res))
`;
    const argv = fencedArgv(fence, '/usr/bin/python3', ['-I', '-c', check, sock, mutexDir]);
    const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, `${r.error ?? ''} ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { dotnet_shm: 'ok', license_sock: 'ok', coreclr_mkdtemp: 'refused' });
  } finally {
    l.done();
  }
});

const abi = process.platform === 'linux' ? Number(spawnSync('python3', [FF_LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout?.trim()) || 0 : 0;
test('live Linux: a worker and its child write temp files in its own temp folder only (w11505)', { skip: (process.platform !== 'linux' && 'Linux only') || (abi < 1 && 'no Landlock here'), timeout: 180_000 }, () => {
  const l = layout();
  try {
    const f = { own: path.join(l.own, 'a'), sibling: path.join(l.sibling, 'a'), viaLink: path.join(l.own, 'to-sibling', 'b'), root: path.join(l.root, 'tmp', 'stray') };
    const on = verdicts(['python3', FF_LANDLOCK, ...writeLockArgs({ root: l.root, slot: l.scope }), '--', 'python3', '-I', l.probe], Object.values(f));
    assert.deepEqual(on[f.own], OK, 'its own temp folder');
    assert.deepEqual(on[f.sibling], NO, "another worker's temp folder");
    assert.deepEqual(on[f.viaLink], NO, "another worker's, through a link in its own");
    assert.deepEqual(on[f.root], NO, 'the temp root itself');
    assert.deepEqual(fs.readdirSync(l.sibling), [], 'nothing arrived');
  } finally {
    l.done();
  }
});

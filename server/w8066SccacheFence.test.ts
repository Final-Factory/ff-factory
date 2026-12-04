// w8066: a fenced worker cannot reach an sccache server outside its fence: a CI runner's (TCP on a pool port) or another
// agent's slot server (a UNIX socket). sccache 0.20.1 runs whatever compiler path a client names with the server's rights.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SANDBOX_EXEC, fencedArgv, sccacheRules, seatbeltProfile, type WorkerFence } from './workerFence.ts';
import { fencedDenyTcpPorts, fencedDenyTcpText, slotServerTag } from '../machine/compileCachePorts.ts';
import { compileCacheReach, fencesWorkers, runnerCacheSafe, slotServerAddr } from '../machine/compileCache.ts';
import { AGENT_SCOPE_ARGS, pathDisplay, writeLockArgs } from '../machine/writeLock.ts';
import { tmpDir } from './testTmp.ts';

const F: WorkerFence = { kind: 'seatbelt', root: '/Users/p/ffw', home: '/Users/p', darwinTemp: '/private/var/folders/xx/T', darwinCache: '/private/var/folders/xx/C' };
const LANDLOCK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'machine', 'ff-landlock.py');

test('the denied ports: sccache\'s default and the compile pool, but epmd\'s 4369 stays open', () => {
  assert.equal(fencedDenyTcpText(), '4226,4300-4368,4370-4999');
  const ports = fencedDenyTcpPorts();
  assert.ok(ports.includes(4226) && ports.includes(4300) && ports.includes(4555) && ports.includes(4999));
  assert.ok(!ports.includes(4369) && !ports.includes(4210) && !ports.includes(5000));
});

test('slotServerAddr: a port on Windows, an abstract socket on Linux, a path socket in the slot\'s temp folder on macOS', () => {
  const tag = slotServerTag('sess-A');
  assert.match(tag, /^[0-9a-f]{12}$/);
  assert.notEqual(tag, slotServerTag('sess-B'), 'each holder its own');
  assert.deepEqual(slotServerAddr({ platform: 'win32', port: 4703, tmp: 'C:/w/t', holder: 'sess-A' }), { port: 4703 });
  assert.equal(slotServerAddr({ platform: 'win32', tmp: 'C:/w/t', holder: 'sess-A' }), undefined, 'no port, no server');
  const lin = slotServerAddr({ platform: 'linux', port: 4703, tmp: '/w/ffu-sandboxes/slot3/sccache-tmp', holder: 'sess-A' });
  assert.ok(lin && 'uds' in lin);
  assert.match(lin.uds, new RegExp(`^\\\\x00ffw-sccache-[0-9a-f]{12}-${tag}$`), 'sccache\'s own spelling of an abstract name');
  const other = slotServerAddr({ platform: 'linux', tmp: '/w/ffu-sandboxes/slot4/sccache-tmp', holder: 'sess-A' });
  assert.ok(other && 'uds' in other && other.uds !== lin.uds, 'each slot its own name');
  assert.deepEqual(slotServerAddr({ platform: 'darwin', port: 4703, tmp: '/Users/p/ffw/ffu-sandboxes/slot3/sccache-tmp', holder: 'sess-A' }), { uds: `/Users/p/ffw/ffu-sandboxes/slot3/sccache-tmp/srv-${tag}.sock` });
  assert.equal(slotServerAddr({ platform: 'darwin', tmp: `/${'x'.repeat(90)}/sccache-tmp`, holder: 'sess-A' }), undefined, 'longer than a sockaddr_un holds');
  assert.equal(slotServerAddr({ platform: 'linux', tmp: '/w/t' }), undefined, 'no holder, no server');
});

test('sccacheRules: every denied port, every slot socket, and the holder\'s own sockets given back', () => {
  const rules = sccacheRules('sess-A').join('\n');
  for (const p of [4226, 4300, 4555, 4999]) assert.ok(rules.includes(`(remote tcp "*:${p}")`), String(p));
  assert.ok(!rules.includes('"*:4369"'));
  assert.ok(rules.includes('(deny network-outbound (remote unix-socket (regex #"/sccache-tmp/srv-[0-9a-f]+\\.sock$")))'));
  assert.ok(rules.includes(`(allow network-outbound (remote unix-socket (regex #"/sccache-tmp/srv-${slotServerTag('sess-A')}\\.sock$")))`));
  assert.ok(!sccacheRules().join('\n').includes('(allow '), 'no holder, nothing given back');
  assert.ok(seatbeltProfile({ ...F, sccacheHolder: 'sess-A' }).includes(rules), 'in the profile');
});

test('who gets the compile cache: on a machine that fences its workers, only fenced agents', () => {
  assert.equal(fencesWorkers('darwin', { workerFence: 'seatbelt' }), true);
  assert.equal(fencesWorkers('darwin', {}), false);
  assert.equal(fencesWorkers('linux', { writeLock: true }), true);
  assert.equal(fencesWorkers('linux', { workerFence: 'seatbelt' }), false);
  assert.equal(fencesWorkers('win32', { workerIntegrity: 'low' }), true);
  assert.equal(fencesWorkers('win32', { writeLock: true }), false);
  assert.equal(compileCacheReach({ fences: true, sandbox: false }), false, 'a standing agent outside the fence gets none');
  assert.equal(compileCacheReach({ fences: true, sandbox: true }), true);
  assert.equal(compileCacheReach({ fences: false, sandbox: false }), true, 'no fence on the machine, nothing to cross');
});

test('the runners\' cache file: kept where a fence denies their ports, dropped where it cannot', () => {
  const abi = (n: number) => () => n;
  assert.equal(runnerCacheSafe({ platform: 'darwin', cfg: { workerFence: 'seatbelt' }, landlockAbi: abi(0) }), true, 'Seatbelt denies the ports');
  assert.equal(runnerCacheSafe({ platform: 'win32', cfg: { workerIntegrity: 'low' }, landlockAbi: abi(0) }), false, 'Low integrity has no port rule');
  assert.equal(runnerCacheSafe({ platform: 'win32', cfg: {}, landlockAbi: abi(0) }), true, 'no fenced workers');
  assert.equal(runnerCacheSafe({ platform: 'linux', cfg: { writeLock: true }, landlockAbi: abi(3) }), false, 'Landlock\'s port rules start at ABI 4');
  assert.equal(runnerCacheSafe({ platform: 'linux', cfg: { writeLock: true }, landlockAbi: abi(4) }), true);
  assert.equal(runnerCacheSafe({ platform: 'linux', cfg: {}, landlockAbi: () => assert.fail('not asked without a lock') }), true);
});

test('Linux: the write lock denies the ports to every locked process; agents get the abstract-socket scope and a path DISPLAY', () => {
  const args = writeLockArgs({ root: '/w' });
  const i = args.indexOf('--deny-tcp');
  assert.ok(i >= 0 && args[i + 1] === fencedDenyTcpText());
  assert.deepEqual(AGENT_SCOPE_ARGS, ['--scope-abstract-unix']);
  assert.equal(pathDisplay(':99'), 'unix:/tmp/.X11-unix/X99', 'Xvfb\'s abstract socket would be out of scope');
  assert.equal(pathDisplay(':0.0'), 'unix:/tmp/.X11-unix/X0');
  assert.equal(pathDisplay('host:0'), 'host:0');
  assert.equal(pathDisplay(':1.1'), ':1.1');
  assert.equal(pathDisplay(undefined), undefined);
});

// macOS: libsandbox compiles a profile without applying it, so this runs inside a fenced worker too (m3, w8066).
const mac = process.platform === 'darwin';
const COMPILE = `import ctypes, sys
lib = ctypes.CDLL('/usr/lib/libsandbox.1.dylib')
f = lib.sandbox_compile_string
f.restype = ctypes.c_void_p
f.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_char_p)]
err = ctypes.c_char_p()
ok = f(sys.stdin.read().encode(), None, ctypes.byref(err))
print('compiled' if ok else 'ERROR ' + (err.value or b'').decode())
`;
test('macOS: the whole worker profile with the sccache rules compiles', { skip: !mac && 'needs macOS' }, () => {
  const run = (p: string) => spawnSync('python3', ['-I', '-c', COMPILE], { input: p, encoding: 'utf8' }).stdout.trim();
  assert.equal(run('(version 1)(allow default)(deny network-outbound (remote tcp "nohost:1"))').slice(0, 5), 'ERROR', 'the compiler does refuse a bad rule');
  assert.equal(run(seatbeltProfile({ ...F, sccacheHolder: 'sess-A' })), 'compiled');
  assert.equal(run(seatbeltProfile(F)), 'compiled');
});

// The kernel's verdict needs a sandbox it can apply: not inside a fenced worker (sandbox-exec cannot nest). CI's macOS runner.
const nested = process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC) && spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status !== 0;
const PROBE = `import socket, sys
kind, where = sys.argv[1], sys.argv[2]
try:
    if kind == 'tcp':
        s = socket.create_connection(('127.0.0.1', int(where)), timeout=3)
    else:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(3); s.connect(where)
    s.close(); print('ok')
except OSError as e:
    print('refused' if e.errno in (1, 13) else 'error %d' % e.errno)
`;
const listenTcp = () =>
  new Promise<net.Server>((res, rej) => {
    const s = net.createServer((c) => c.end()).on('error', rej);
    s.listen(0, '127.0.0.1', () => res(s));
  });
const listenUnix = (p: string) =>
  new Promise<net.Server>((res, rej) => {
    const s = net.createServer((c) => c.end()).on('error', rej);
    s.listen({ path: p }, () => res(s));
  });
const freePoolPort = async () => {
  for (let p = 4990; p > 4300; p--) {
    const s = net.createServer();
    const ok = await new Promise<boolean>((res) => s.once('error', () => res(false)).listen(p, '127.0.0.1', () => res(true)));
    if (ok) {
      s.on('connection', (c) => c.end());
      return s;
    }
  }
  throw new Error('no free pool port');
};
test('live macOS: a fenced process reaches neither a pool port nor another holder\'s slot socket (nor a link to it); its own socket and other ports stay open', { skip: (process.platform !== 'darwin' && 'needs macOS') || (nested && 'already inside a sandbox (a fenced worker): sandbox-exec cannot nest; the profile is compiled above') }, async () => {
  // a short root: a UNIX socket path holds 104 bytes, and the runner's temp folder is deep
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/w8066-'));
  const slot = path.join(root, 'ffu-sandboxes', 'slot1', 'sccache-tmp');
  fs.mkdirSync(slot, { recursive: true });
  const probe = path.join(root, 'probe.py');
  fs.writeFileSync(probe, PROBE);
  const own = path.join(slot, `srv-${slotServerTag('sess-A')}.sock`);
  const other = path.join(slot, `srv-${slotServerTag('sess-B')}.sock`);
  const link = path.join(root, 'tmp-link.sock');
  fs.symlinkSync(other, link);
  const servers: net.Server[] = [];
  try {
    servers.push(await freePoolPort(), await listenTcp(), await listenUnix(own), await listenUnix(other));
    const [pool, free] = servers.map((s) => (s.address() as net.AddressInfo).port);
    const f: WorkerFence = { kind: 'seatbelt', root, home: fs.realpathSync(os.homedir()), darwinTemp: path.join(root, 'no-t'), darwinCache: path.join(root, 'no-c'), sccacheHolder: 'sess-A' };
    const run = (kind: string, where: string) =>
      new Promise<string>((res) => {
        const [c, ...a] = fencedArgv(f, '/usr/bin/python3', ['-I', probe, kind, where]);
        let out = '';
        const p = spawn(c!, a, { stdio: ['ignore', 'pipe', 'inherit'], timeout: 20_000 });
        p.stdout.on('data', (d) => (out += d));
        p.on('close', () => res(out.trim()));
      });
    assert.equal(await run('tcp', String(pool)), 'refused', `pool port ${pool}`);
    assert.equal(await run('tcp', String(free)), 'ok', `an ephemeral port ${free} stays open`);
    assert.equal(await run('unix', own), 'ok', 'its own slot socket');
    assert.equal(await run('unix', other), 'refused', 'another holder\'s');
    assert.equal(await run('unix', link), 'refused', 'a link to another holder\'s');
  } finally {
    for (const s of servers) s.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Linux: Landlock's TCP connect rules (ABI 4+). A fresh lock (ff-landlock.py, not nested in the agent's) denies the pool.
const landlockAbi = process.platform === 'linux' ? Number(spawnSync('python3', [LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout?.trim()) || 0 : 0;
test('live Linux: ff-landlock --deny-tcp refuses a pool port and leaves another open (ABI 4+)', { skip: (process.platform !== 'linux' && 'needs Linux') || (landlockAbi < 4 && `Landlock ABI ${landlockAbi} has no TCP rules`) }, async () => {
  const dir = tmpDir('w8066-ll-');
  const probe = path.join(dir, 'probe.py');
  fs.writeFileSync(probe, PROBE);
  const servers: net.Server[] = [];
  try {
    servers.push(await freePoolPort(), await listenTcp());
    const [pool, free] = servers.map((s) => (s.address() as net.AddressInfo).port);
    const run = (port: number) =>
      new Promise<string>((res) => {
        let out = '';
        const p = spawn('python3', [LANDLOCK, '--rw', '/dev', '--deny-tcp', fencedDenyTcpText(), '--', 'python3', '-I', probe, 'tcp', String(port)], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 20_000 });
        p.stdout.on('data', (d) => (out += d));
        p.on('close', () => res(out.trim()));
      });
    assert.equal(await run(pool!), 'refused', `pool port ${pool}`);
    assert.equal(await run(free!), 'ok', `port ${free}`);
  } finally {
    for (const s of servers) s.close();
  }
});

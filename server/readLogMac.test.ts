/**
 * The read log on macOS (w7024): the daemon's client of the root helper's socket, the allowlist, and machine/macReadLog.c's
 * own rules (--selftest) and protocol (--local, the protocol on stdin and stdout with eslogger's lines from a file).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { MAC_READ_LOG_SOCKET, READ_LOG_PROTOCOL, ReadLog, folderOf, macSocketTrust, readAllowMac } from '../machine/readLog.ts';
import { tmpDir } from './testTmp.ts';

const flush = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; !f() && Date.now() < end; ) await flush(20);
};

test('w7024: every macOS allowlist entry has its reason; homes, temp folders and all of /System are not on it', () => {
  const a = readAllowMac('/Users/me/ffw');
  assert.ok(a.every((e) => e.why.length > 10), 'each entry says why');
  assert.equal(a[0]!.path, '/Users/me/ffw');
  for (const p of ['/Users', '/Users/me', '/', '/System', '/System/Volumes/Data']) assert.ok(a.some((e) => e.path === p && e.exact), `${p} is exact`);
  for (const p of ['/Users', '/Users/me', '/Users/Shared', '/private/tmp', '/private/var/folders', '/System', '/System/Volumes', '/System/Volumes/Data', '/private', '/private/var']) {
    assert.ok(!a.some((e) => e.path === p && !e.exact), `${p} is not allowed as a folder`);
  }
  assert.equal(folderOf('/Users/me/.ssh/id_ed25519'), '/Users/me/.ssh');
  assert.equal(folderOf('/Users'), '/Users');
});

test('w7024: the socket is used only when it and every folder above it are root\'s alone', () => {
  const dir = tmpDir('rlmac-');
  assert.match(macSocketTrust(path.join(dir, 'none.sock'))!, /no socket/);
  fs.writeFileSync(path.join(dir, 'f.sock'), '');
  assert.match(macSocketTrust(path.join(dir, 'f.sock'))!, /not root's socket/);
  if (process.platform === 'darwin') assert.match(macSocketTrust('/private/var/run/syslog')!, /\/private\/var\/run is not root's alone|not root's socket|no socket/);
  assert.ok(MAC_READ_LOG_SOCKET.startsWith('/Library/Application Support/FFFactoryReadLog/run/'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w7024: without the root helper the daemon says so and tries again in an hour; off connects to nothing', async () => {
  const appDir = tmpDir('rlmac-');
  const lines: string[] = [];
  const r = new ReadLog({ appDir, root: '/Users/me/ffw', mode: 'warn', platform: 'darwin', hosts: () => [], log: (l) => lines.push(l), macSocket: path.join(appDir, 'none.sock') });
  assert.equal(r.enabled, true);
  r.start();
  r.stop();
  assert.ok(lines.some((l) => /^read log: off for now, the root helper is not installed \(no socket at .*\); tried again in an hour/.test(l)), lines.join('\n'));
  let tried = 0;
  const off = new ReadLog({ appDir, root: '/Users/me/ffw', mode: 'off', platform: 'darwin', hosts: () => [], log: () => undefined, macTrust: () => (tried++, undefined) });
  assert.equal(off.enabled, false);
  off.start();
  assert.equal(tried, 0);
  fs.rmSync(appDir, { recursive: true, force: true });
});

/**
 * A stand-in for the root helper on a socket in a test folder (the trust check is the test's). On Windows (the whole-suite
 * run, w8971) Node listens only on a named pipe, never on a file path (listen EACCES on <temp>/s.sock, run 48520748743),
 * so there the stand-in is a pipe of the folder's own name: the daemon's client connects to either with net.createConnection.
 */
async function fakeServer(dir: string, onConn: (c: net.Socket, sent: string[]) => void) {
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}-s` : path.join(dir, 's.sock');
  const sent: string[] = [];
  const conns: net.Socket[] = [];
  const server = net.createServer((c) => {
    conns.push(c);
    let buf = '';
    c.on('data', (b) => {
      buf += b.toString();
      const parts = buf.split('\n');
      buf = parts.pop()!;
      sent.push(...parts);
    });
    c.on('error', () => undefined);
    onConn(c, sent);
  });
  await new Promise<void>((res) => server.listen({ path: sock }, res));
  return { sock, sent, conns, close: () => new Promise<void>((res) => (conns.forEach((c) => c.destroy()), server.close(() => res()))) };
}

test('w7024: the daemon speaks to the root helper over its socket: allowlist, work folder, roots; reads go to the day\'s file and daemon.log', async () => {
  const appDir = tmpDir('rlmac-');
  const say = (c: net.Socket, o: object) => c.write(`${JSON.stringify(o)}\n`);
  const srv = await fakeServer(appDir, (c) => {
    say(c, { event: 'hello', protocol: READ_LOG_PROTOCOL });
    say(c, { event: 'ready' });
  });
  const lines: string[] = [];
  const now = new Date('2026-11-29T12:00:00Z');
  const r = new ReadLog({
    appDir, root: '/Users/me/ffw', mode: 'warn', platform: 'darwin', hosts: () => [{ session: 'sess-1', pid: 100, startedAt: 5, sandbox: 'agent5' }], log: (l) => lines.push(l),
    now: () => now, macSocket: srv.sock, macTrust: () => undefined,
  });
  r.start();
  await until(() => srv.sent.some((l) => l.startsWith('roots')));
  assert.ok(srv.sent.includes('allow /Users/me/ffw'), srv.sent.join('\n'));
  assert.ok(srv.sent.includes('exact /Users/me'));
  assert.ok(srv.sent.includes('work /Users/me/ffw'));
  assert.ok(srv.sent.includes('roots 100:5'));
  assert.ok(lines.some((l) => /read log: running \(the root helper, com\.finalfactory\.readlog\)/.test(l)), lines.join('\n'));
  const c = srv.conns[0]!;
  say(c, { event: 'read', root: 100, rootAt: 5, pid: 101, image: '/usr/bin/git', path: '/Users/me/.ssh/id_ed25519' });
  say(c, { event: 'read', root: 0, rootAt: 0, pid: 102, image: '/bin/cat', path: '/Users/me/Documents/a' });
  say(c, { event: 'stat', fileEvents: 9, procEvents: 3, tracked: 2, reported: 2, dropped: 0, overflow: 0, lost: 4 });
  await until(() => lines.some((l) => /Endpoint Security lost/.test(l)));
  await r.flushed();
  const file = fs.readFileSync(path.join(appDir, 'logs', 'read-log-2026-11-29.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(file[0], { t: now.toISOString(), session: 'sess-1', sandbox: 'agent5', pid: 101, image: '/usr/bin/git', path: '/Users/me/.ssh/id_ed25519' });
  assert.ok(lines.includes('read log: sess-1 (agent5): git read /Users/me/.ssh/id_ed25519, outside the work folder and not on the allowlist (warn only: nothing was refused)'), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('read log: an orphaned worker process: cat read /Users/me/Documents/a')), lines.join('\n'));
  assert.ok(lines.some((l) => /its first minute saw 9 file opens/.test(l)));
  // the helper drops the connection (restarted): tried again in a minute
  c.destroy();
  await until(() => lines.some((l) => /closed its pipe; tried again in a minute/.test(l)));
  assert.ok(lines.some((l) => /tried again in a minute/.test(l)), lines.join('\n'));
  r.stop();
  await srv.close();
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w7024: a socket that closes before its hello, refuses this daemon, or says another protocol, is not used', async () => {
  const appDir = tmpDir('rlmac-');
  const refuse = (c: net.Socket) => c.end('{"event":"refused","why":"not the daemon job"}\n');
  for (const [act, want, again] of [
    [(c: net.Socket) => c.destroy(), /^WARNING: .*closed the socket before its hello/, /tried again in a minute/],
    [refuse, /^WARNING: .*the root helper \S+ refused this daemon: not the daemon job/, /tried again in a minute/],
    [(c: net.Socket) => c.write('{"event":"hello","protocol":99}\n'), /speaks protocol 99/, /tried again in an hour/],
  ] as const) {
    const srv = await fakeServer(appDir, (c) => act(c));
    const lines: string[] = [];
    const r = new ReadLog({ appDir, root: '/Users/me/ffw', mode: 'warn', platform: 'darwin', hosts: () => [], log: (l) => lines.push(l), macSocket: srv.sock, macTrust: () => undefined });
    r.start();
    await until(() => lines.some((l) => want.test(l)));
    assert.ok(lines.some((l) => want.test(l) && again.test(l)), lines.join('\n'));
    r.stop();
    await srv.close();
    if (process.platform !== 'win32') fs.rmSync(srv.sock, { force: true });
  }
  fs.rmSync(appDir, { recursive: true, force: true });
});

const cc = process.platform === 'darwin' && spawnSync('/usr/bin/xcrun', ['--find', 'cc'], { stdio: 'ignore' }).status === 0;

function build(dir: string): string {
  const exe = path.join(dir, 'ffreadlog');
  const r = spawnSync('/usr/bin/cc', ['-Wall', '-Wextra', '-Werror', '-O2', '-o', exe, path.join(import.meta.dirname, '..', 'machine', 'macReadLog.c'), '-lbsm'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return exe;
}

test('w7024: macReadLog.c builds without a warning and passes its selftest (macOS)', { skip: !cc }, () => {
  const dir = tmpDir('rlmac-');
  const r = spawnSync(build(dir), ['--selftest'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"selftest","ok":true/);
  // --serve refuses to run as anyone but root, and never for root's uid
  const s = spawnSync(path.join(dir, 'ffreadlog'), ['--serve', path.join(dir, 'x.sock'), String(process.getuid!()), 'com.fffactory.daemon'], { encoding: 'utf8' });
  assert.equal(s.status, 1);
  assert.match(s.stderr, /runs as root/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w7024: the helper speaks the protocol the daemon expects, takes a live host by its start time and refuses a dead one (macOS, --local)', { skip: !cc }, async () => {
  const dir = tmpDir('rlmac-');
  const exe = build(dir);
  const events = path.join(dir, 'events.jsonl');
  fs.writeFileSync(events, `{"process":{"audit_token":{"pid":1}},"event":{"open":{"file":{"path":"/x"}}},"global_seq_num":1}\n{"process":{"audit_token":{"pid":1}},"event":{"exit":{}},"global_seq_num":4}\nnot json\n`);
  const host = spawn('/bin/sleep', ['30']);
  const hostAt = Date.now();
  // the daemon's socket is the helper's stdin and stdout here
  const srv = net.createServer((c) => {
    const h = spawn(exe, ['--local', String(process.getuid!())], { env: { FFREADLOG_EVENTS: events }, stdio: ['pipe', 'pipe', 'inherit'] });
    c.pipe(h.stdin);
    h.stdout.pipe(c);
    c.on('error', () => undefined);
    c.on('close', () => h.kill());
  });
  const sock = path.join(dir, 's.sock');
  await new Promise<void>((res) => srv.listen({ path: sock }, res));
  const lines: string[] = [];
  const r = new ReadLog({ appDir: dir, root: dir, mode: 'warn', platform: 'darwin', hosts: () => [{ session: 'live', pid: host.pid!, startedAt: hostAt }, { session: 'dead', pid: 99998, startedAt: hostAt }], log: (l) => lines.push(l), macSocket: sock, macTrust: () => undefined });
  r.start();
  await until(() => lines.some((l) => /not followed/.test(l)) && lines.some((l) => /Endpoint Security lost/.test(l)));
  r.stop();
  host.kill();
  srv.close();
  assert.ok(lines.some((l) => /read log: running/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /0 reads over the helper's cap \(past its folders a minute\), 0 events over a process's waiting cap and 2 events Endpoint Security lost/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => l === 'read log: agent host 99998 not followed: no such process'), lines.join('\n'));
  assert.ok(!lines.some((l) => new RegExp(`agent host ${host.pid} not followed`).test(l)), lines.join('\n'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w7367: on macOS a second daemon uses its own helper instance\'s socket and names its label', async () => {
  const root = tmpDir('rlmac-');
  try {
    const seen: string[] = [];
    const run = (service?: string) => {
      if (service) fs.writeFileSync(path.join(root, 'root.json'), JSON.stringify({ service }));
      const lines: string[] = [];
      const r = new ReadLog({ appDir: root, root, mode: 'warn', platform: 'darwin', hosts: () => [], log: (l) => lines.push(l), macTrust: (s) => (seen.push(s), 'not here') });
      r.start();
      r.stop();
      return lines;
    };
    assert.ok(run().length && seen.pop() === MAC_READ_LOG_SOCKET, 'no root.json: the main instance');
    run('com.fffactory.daemon.light-tree');
    assert.equal(seen.pop(), '/Library/Application Support/FFFactoryReadLog/run/ffw-readlog-light-tree.sock');
    run('com.fffactory.daemon');
    assert.equal(seen.pop(), MAC_READ_LOG_SOCKET);

    // a refusal and a closed socket name the instance's label
    const refuse = await fakeServer(root, (c) => c.write('{"event":"refused","why":"not the daemon job"}\n'));
    try {
      fs.writeFileSync(path.join(root, 'root.json'), JSON.stringify({ service: 'com.fffactory.daemon.lens-scout' }));
      const lines: string[] = [];
      const r = new ReadLog({ appDir: root, root, mode: 'warn', platform: 'darwin', hosts: () => [], log: (l) => lines.push(l), macSocket: refuse.sock, macTrust: () => undefined });
      r.start();
      await until(() => lines.some((l) => l.includes('refused')));
      r.stop();
      assert.ok(lines.some((l) => l.includes('the root helper com.finalfactory.readlog.lens-scout refused this daemon: not the daemon job')), lines.join('\n'));
    } finally {
      await refuse.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// w6599: the worker read log (machine/readLog.ts, machine/winReadLog.cs). The fake-helper tests run everywhere; the last one runs
// the real ETW helper on Windows (.github/windows-tests.txt): a GitHub runner is an administrator, as the daemon's account is a
// member of Administrators or Performance Log Users.
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface as readlineOf } from 'node:readline';
import { READ_LOG_LINES_A_DAY, READ_LOG_PROTOCOL, READ_LOG_SESSION, READ_LOG_TASK, LINUX_READ_LOG_SOCKET, LINUX_READ_LOG_UNIT, MAC_READ_LOG_DIR, MAC_READ_LOG_LABEL, MAC_READ_LOG_PLIST, MAC_READ_LOG_SOCKET, READ_LOG_MAX_BYTES, ReadLog, folderOf, helperEnv, readAllowFor, readAllowLinux, readAllowRules, readAllowWin, readAllowedFor, readLogInstance, readLogModeOf, serviceOfRoot, socketDirProblem } from '../machine/readLog.ts';
import { csHelper } from '../machine/workerCaps.ts';

const ENV = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramData: 'C:\\ProgramData' };

test('w6599: readLog is warn unless daemon.json says off', () => {
  assert.equal(readLogModeOf(undefined), 'warn');
  assert.equal(readLogModeOf('warn'), 'warn');
  assert.equal(readLogModeOf('on'), 'warn');
  assert.equal(readLogModeOf('off'), 'off');
});

test('w6599: every allowlist entry has its reason; drive roots and the folders above the root are exact; nothing of a profile without its variables', () => {
  const a = readAllowWin(ENV, 'F:\\ffw\\work');
  for (const e of a) assert.ok(e.why.length > 20, `${e.path} has a reason`);
  assert.deepEqual(a.filter((e) => !e.exact).map((e) => e.path), ['F:\\ffw\\work', 'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData']);
  const exact = a.filter((e) => e.exact).map((e) => e.path);
  assert.ok(['C:\\', 'F:\\', 'F:\\ffw'].every((p) => exact.includes(p)));
  assert.equal(exact.filter((p) => /^[A-Z]:\\$/.test(p)).length, 26, 'every drive root, the folder alone (r411 (a))');
  assert.ok(!a.some((e) => /users/i.test(e.path)));
});

// LothDesktop's layout (r411): the work folder on the V: dev drive, the daemon's folder on D:
const LOTH = {
  ...ENV, USERPROFILE: 'C:\\Users\\Lothsahn', LOCALAPPDATA: 'C:\\Users\\Lothsahn\\AppData\\Local', PUBLIC: 'C:\\Users\\Public', PATHEXT: '.COM;.EXE;.BAT;.CMD',
  Path: 'D:\\work\\ffw\\daemon\\gh-app\\bin;C:\\Windows\\system32;C:\\Users\\Lothsahn\\bin\\;"C:\\SteamCMD";C:\\Python313\\Scripts;relative\\dir',
};
const DAEMON = { dir: 'D:\\work\\ffw\\daemon', names: ['app', 'daemon.json', 'gh-app', 'hosts', 'logs', 'node-v22.11.0', 'python-3.13.17', 'secrets', 'src'] };

test('w6599: r411\'s (a) list and nothing more (lothsahn: "Allow r411\'s (a) list in w6599\'s fence, nothing more")', () => {
  const a = readAllowWin(LOTH, 'V:\\ffw', DAEMON);
  for (const e of a) assert.ok(e.why.length > 20, `${e.path} has a reason`);
  const folders = a.filter((e) => !e.exact).map((e) => e.path);
  const exact = a.filter((e) => e.exact).map((e) => e.path);
  assert.deepEqual(folders, [
    'V:\\ffw', 'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData',
    'C:\\Users\\Lothsahn\\AppData\\Local\\Unity', 'C:\\Users\\Lothsahn\\AppData\\LocalLow\\Unity', 'C:\\Users\\Lothsahn\\.mono', 'C:\\Users\\Lothsahn\\.terminfo',
    'C:\\Users\\Default', 'C:\\Users\\Public',
    'D:\\work\\ffw\\daemon\\gh-app\\bin', 'D:\\work\\ffw\\daemon\\src', 'D:\\work\\ffw\\daemon\\app', 'D:\\work\\ffw\\daemon\\logs',
    'D:\\work\\ffw\\daemon\\node-v22.11.0', 'D:\\work\\ffw\\daemon\\python-3.13.17',
  ]);
  for (const p of ['C:\\Users', 'C:\\Users\\Lothsahn\\AppData\\Local\\Microsoft\\Windows\\INetCache', 'C:\\Users\\Lothsahn\\AppData\\Local\\Microsoft\\Windows\\INetCookies', 'C:\\Users\\Lothsahn\\bin', 'C:\\SteamCMD', 'C:\\Python313\\Scripts', 'E:\\', 'H:\\']) {
    assert.ok(exact.includes(p), `${p}: the folder alone`);
  }
  assert.ok(!exact.some((p) => /relative/.test(p)), 'a relative PATH entry is not a folder');
  // kept flagged: the profile itself, its keys and logins, the daemon's closed parts, git's walk up (w7343: a harness fix)
  for (const p of ['C:\\Users\\Lothsahn', 'D:\\work\\ffw\\daemon', 'D:\\work\\ffw', 'D:\\work']) assert.ok(!a.some((e) => e.path === p), `${p} is not on the list`);
  for (const bad of [/\\\.ssh/i, /gh-app$/i, /\\hosts/i, /secrets/i, /daemon\.json/i, /\.claude/i, /\.gitconfig/i, /Roaming/i]) assert.ok(!a.some((e) => bad.test(e.path)), `${bad} is not on the list`);
});

test('w6599: the daemon\'s folder adds nothing when it is inside the work folder (macOS and Linux today)', () => {
  const a = readAllowWin(LOTH, 'D:\\work\\ffw', DAEMON);
  assert.ok(!a.some((e) => e.path.startsWith('D:\\work\\ffw\\daemon\\')));
  assert.deepEqual(readAllowRules('win32', LOTH, 'D:\\work\\ffw', DAEMON).ghSessions, undefined);
  const mac = readAllowFor('darwin', {}, '/Users/x/ffw', { dir: '/Users/x/ffw/daemon', names: ['src', 'node-v22'] });
  assert.ok(!mac.some((e) => e.path.startsWith('/Users/x/ffw/daemon')));
  const linux = readAllowFor('linux', {}, '/home/x/ffw', { dir: '/srv/ffw-daemon', names: ['src', 'hosts', 'node-v22'] });
  assert.deepEqual(linux.filter((e) => e.path.startsWith('/srv')).map((e) => e.path), ['/srv/ffw-daemon/gh-app/bin', '/srv/ffw-daemon/src', '/srv/ffw-daemon/app', '/srv/ffw-daemon/logs', '/srv/ffw-daemon/node-v22']);
  assert.equal(readAllowRules('linux', {}, '/home/x/ffw', { dir: '/srv/ffw-daemon', names: [] }).ghSessions, '/srv/ffw-daemon/gh-app/sessions');
});

test('w6599: a PATH folder\'s program lookups and a run\'s own gh-app session are allowed in the daemon; other files there stay flagged', () => {
  const r = readAllowRules('win32', LOTH, 'V:\\ffw', DAEMON);
  const ok = (p: string, s?: string) => readAllowedFor(r, p, s);
  assert.ok(ok('C:\\SteamCMD\\rg.exe') && ok('C:\\SteamCMD\\rg.lnk') && ok('c:/steamcmd/RG.CMD'), 'a lookup of rg on PATH');
  assert.ok(ok('C:\\Users\\Lothsahn\\bin.lnk') && ok('C:\\Users\\Lothsahn\\bin.exe'), 'msys probes the PATH entry\'s own name');
  assert.ok(!ok('C:\\SteamCMD\\rg'), 'no extension: a lookup cannot be told from a read');
  assert.ok(!ok('C:\\Users\\Lothsahn\\bin\\notes.txt') && !ok('C:\\SteamCMD\\sub\\x.exe') && !ok('C:\\Users\\Lothsahn\\.ssh\\id_rsa'));
  assert.ok(!ok('C:\\Users\\Lothsahn\\.ssh.exe'), 'only a PATH entry\'s own name');
  const own = 'D:\\work\\ffw\\daemon\\gh-app\\sessions\\sess-1';
  assert.ok(ok(`${own}\\tokens.json`, 'sess-1') && ok(own, 'sess-1'), 'its own session folder');
  assert.ok(!ok(`${own}\\tokens.json`, 'sess-2') && !ok(`${own}\\tokens.json`, undefined), 'another session\'s, or an unnamed process\'s, stays flagged');
  assert.ok(!ok(`${own}-x\\tokens.json`, 'sess-1') && !ok('D:\\work\\ffw\\daemon\\gh-app\\apps.json', 'sess-1'));
  assert.ok(!ok('D:\\work\\ffw\\daemon\\gh-app\\sessions\\..\\x', '..'), 'a session id that is not a plain name');
  const none = readAllowRules('darwin', LOTH, '/Users/x/ffw');
  assert.ok(!readAllowedFor(none, 'C:\\SteamCMD\\rg.exe', 'sess-1'), 'PATH lookups are r411\'s, measured on Windows only');
});

test('w6599 (w7410): a PATH folder that is a link counts by its real folder too; a bare <dir>\\.exe is a lookup', () => {
  const env = { ...LOTH, Path: 'C:\\nvm4w\\nodejs;C:\\SteamCMD' };
  const real = (d: string) => (d.toLowerCase() === 'c:\\nvm4w\\nodejs' ? '\\\\?\\C:\\Users\\rydin\\AppData\\Local\\nvm\\v23.7.0' : undefined);
  const r = readAllowRules('win32', env, 'F:\\ffw', undefined, real);
  const ok = (p: string) => readAllowedFor(r, p, undefined);
  assert.ok(ok('C:\\Users\\rydin\\AppData\\Local\\nvm\\v23.7.0\\rg.exe') && ok('C:\\Users\\rydin\\AppData\\Local\\nvm\\v23.7.0\\pwsh.lnk'), 'lookups in the junction\'s target');
  assert.ok(ok('C:\\nvm4w\\nodejs\\rg.exe'), 'and still by the PATH entry itself');
  assert.ok(!ok('C:\\Users\\rydin\\AppData\\Local\\nvm\\v23.7.0\\node_modules\\x.exe') && !ok('C:\\Users\\rydin\\AppData\\Local\\nvm\\settings.txt'), 'nothing deeper, nothing beside it');
  const a = readAllowWin(env, 'F:\\ffw', undefined, real);
  assert.ok(a.some((e) => e.exact && e.path === 'C:\\Users\\rydin\\AppData\\Local\\nvm\\v23.7.0'), 'the real folder itself, as a path only');
  assert.ok(ok('C:\\SteamCMD\\.exe') && ok('c:/steamcmd/.CMD'), 'git probes <dir>\\.exe');
  assert.ok(!ok('C:\\SteamCMD\\.txt') && !ok('C:\\Users\\rydin\\.exe'), 'only a program extension, only in a PATH folder');
});

test('w6599: the daemon writes no line for a read readAllowedFor allows, and flags the rest', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  const f = fakeHelper();
  const lines: string[] = [];
  const r = new ReadLog({
    appDir, root: 'V:\\ffw', mode: 'warn', platform: 'win32', env: LOTH, hosts: () => [{ session: 'sess-1', pid: 100, startedAt: 1000 }], log: (l) => lines.push(l),
    now: () => new Date('2026-12-01T12:00:00Z'), helper: () => 'ffreadlog.exe', start: () => f.child,
  });
  r.start();
  await flush();
  assert.ok(f.sent.includes('allow C:\\Users\\Lothsahn\\.mono') && f.sent.includes('exact C:\\SteamCMD') && f.sent.includes('exact E:\\'));
  f.say({ event: 'ready' });
  f.say({ event: 'read', root: 100, rootAt: 1000, pid: 101, image: 'C:\\x\\bash.exe', path: 'C:\\SteamCMD\\rg.exe' });
  f.say({ event: 'read', root: 100, rootAt: 1000, pid: 101, image: 'C:\\x\\bash.exe', path: 'C:\\SteamCMD\\token' });
  await flush();
  await r.flushed();
  const file = fs.readFileSync(path.join(appDir, 'logs', 'read-log-2026-12-01.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(file.map((e) => e.path), ['C:\\SteamCMD\\token']);
  assert.ok(lines.some((l) => l.includes('read C:\\SteamCMD\\token')) && !lines.some((l) => l.includes('rg.exe')));
  r.stop();
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w6750: the helper is started without FFREADLOG_TRACE from the daemon\'s environment; only a test\'s trace passes it', () => {
  const env = { PATH: 'p', FFREADLOG_TRACE: 'Users', ffreadlog_trace: 'x' };
  assert.deepEqual(helperEnv(env), { PATH: 'p' });
  assert.deepEqual(helperEnv(env, 'outside-secret'), { PATH: 'p', FFREADLOG_TRACE: 'outside-secret' });
});

test('w6599: a log line groups by a path\'s first three parts', () => {
  assert.equal(folderOf('C:\\Users\\rydin\\.ssh\\id_ed25519'), 'C:\\Users\\rydin');
  assert.equal(folderOf('C:\\Users'), 'C:\\Users');
  assert.equal(folderOf('\\\\server\\share\\a\\b'), '\\\\server\\share\\a');
});

function fakeHelper() {
  const child = new EventEmitter() as ChildProcess & EventEmitter;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  Object.assign(child, { stdin, stdout });
  const sent: string[] = [];
  stdin.on('data', (b: Buffer) => sent.push(...b.toString().split('\n').filter(Boolean)));
  const say = (o: object) => stdout.write(`${JSON.stringify(o)}\n`);
  return { child, sent, say };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

test('w6599: the daemon sends the allowlist and the live hosts, writes each read to the day\'s file and flags it once a day per worker and folder', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  const f = fakeHelper();
  const lines: string[] = [];
  let hosts: { session: string; pid: number; startedAt?: number; sandbox: string }[] = [{ session: 'sess-1', pid: 100, startedAt: 1000, sandbox: 'agent5' }, { session: 'no-record', pid: 70, sandbox: 'x' }];
  const started: string[][] = [];
  const r = new ReadLog({
    appDir, root: 'F:\\ffw', mode: 'warn', platform: 'win32', env: ENV, hosts: () => hosts, log: (l) => lines.push(l),
    now: () => new Date('2026-11-27T12:00:00Z'), helper: () => 'ffreadlog.exe',
    start: (exe, args) => (started.push([exe, ...args]), f.child),
  });
  assert.equal(r.enabled, true);
  r.start();
  await flush();
  assert.deepEqual(started, [['ffreadlog.exe', r.ownSession()]]);
  assert.match(r.ownSession(), new RegExp(`^${READ_LOG_SESSION}-own-[0-9a-f]{8}$`));
  assert.ok(f.sent.includes('work F:\\ffw'), 'the work folder, for telling a worker\'s orphaned Low process from a person\'s app (w6715)');
  assert.ok(f.sent.includes('allow F:\\ffw') &&f.sent.includes('exact C:\\') && f.sent.includes('allow C:\\ProgramData'));
  assert.equal(f.sent.at(-1), 'roots 100:1000', 'each host with the start time its record gives; one with no start time is not sent (w6728)');
  r.tick();
  await flush();
  assert.equal(f.sent.filter((l) => l.startsWith('roots')).length, 1, 'unchanged hosts are not sent again');
  hosts = [...hosts, { session: 'sess-2', pid: 50, startedAt: 2000, sandbox: 'slot1' }];
  r.tick();
  await flush();
  assert.equal(f.sent.at(-1), 'roots 100:1000 50:2000');

  f.say({ event: 'ready' });
  f.say({ event: 'read', root: 100, rootAt: 1000, pid: 101, image: 'F:\\ffw\\tools\\git\\usr\\bin\\cat.exe', path: 'C:\\Users\\rydin\\.ssh\\config' });
  f.say({ event: 'read', root: 100, rootAt: 1000, pid: 101, image: 'F:\\ffw\\tools\\git\\usr\\bin\\cat.exe', path: 'C:\\Users\\rydin\\.ssh\\known_hosts' });
  f.say({ event: 'read', root: 50, rootAt: 2000, pid: 51, image: 'C:\\x\\node.exe', path: 'C:\\Users\\Public\\a.txt' });
  // a read whose host pid came back with another start time names no session (a reused pid, w6728)
  f.say({ event: 'read', root: 100, rootAt: 9999, pid: 102, image: 'C:\\x\\a.exe', path: 'D:\\other\\x.txt' });
  f.say({ event: 'root-refused', root: '70', why: 'its process started at another time than its host' });
  f.say({ event: 'stat', fileEvents: 900, procEvents: 4, tracked: 3, reported: 3, dropped: 0, lost: 0 });
  await flush();
  assert.ok(lines.some((l) => l.startsWith('read log: running')));
  const flagged = lines.filter((l) => l.includes(' read C:\\'));
  assert.ok(lines.some((l) => l.startsWith('read log: agent host 100: a.exe read D:\\other\\x.txt')), 'a reused host pid is not named as the old session');
  assert.ok(lines.includes('read log: agent host 70 not followed: its process started at another time than its host'));
  assert.equal(flagged.length, 2, 'the second read in C:\\Users\\rydin by sess-1 is in the file, not flagged again');
  assert.match(flagged[0]!, /^read log: sess-1 \(agent5\): cat\.exe read C:\\Users\\rydin\\\.ssh\\config, outside the work folder and not on the allowlist \(warn only: nothing was refused\)$/);
  assert.match(flagged[1]!, /^read log: sess-2 \(slot1\): node\.exe read C:\\Users\\Public\\a\.txt/);
  assert.ok(lines.some((l) => l.startsWith('read log: its first minute saw 900 file opens')));
  // review w6750: events over a process's waiting cap are counted, not silent
  f.say({ event: 'stat', fileEvents: 10, procEvents: 1, tracked: 3, reported: 0, dropped: 0, overflow: 2, lost: 0 });
  await flush();
  assert.ok(lines.includes("read log: 0 reads over the helper's cap, 2 events over a process's waiting cap and 0 events ETW lost in the last minute (not in the file)"));
  await r.flushed();
  const file = fs.readFileSync(path.join(appDir, 'logs', 'read-log-2026-11-27.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(file.length, 4);
  assert.deepEqual(Object.keys(file[0]).sort(), ['image', 'path', 'pid', 'sandbox', 'session', 't'], 'paths and the reading process only');
  r.stop();
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w6599: a helper that cannot start is logged and tried again later; off and other platforms start nothing', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  const lines: string[] = [];
  const f = fakeHelper();
  const r = new ReadLog({ appDir, root: 'F:\\ffw', mode: 'warn', platform: 'win32', env: ENV, hosts: () => [], log: (l) => lines.push(l), helper: () => 'x.exe', start: () => f.child });
  r.start();
  f.say({ event: 'error', why: 'StartTrace failed: access denied (5)' });
  await flush();
  f.child.emit('exit', 1);
  assert.ok(lines.some((l) => l === 'read log: off for now, StartTrace failed: access denied (5); tried again in an hour (warn only: nothing is refused either way)'), lines.join('\n'));
  r.stop();

  let spawned = 0;
  for (const o of [{ mode: 'off' as const, platform: 'win32' as const }, { mode: 'off' as const, platform: 'linux' as const }, { mode: 'off' as const, platform: 'darwin' as const }, { mode: 'warn' as const, platform: 'freebsd' as const }]) {
    const q = new ReadLog({ appDir, root: 'F:\\ffw', ...o, env: ENV, hosts: () => [], log: () => undefined, helper: () => undefined, start: () => (spawned++, f.child) });
    assert.equal(q.enabled, false);
    q.start();
  }
  assert.equal(spawned, 0);
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w6599: read-log files older than 14 days go at start', () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  const logs = path.join(appDir, 'logs');
  fs.mkdirSync(logs);
  for (const n of ['read-log-2026-11-01.jsonl', 'read-log-2026-11-20.jsonl', 'daemon.log']) fs.writeFileSync(path.join(logs, n), '');
  new ReadLog({ appDir, root: 'F:\\ffw', mode: 'off', platform: 'win32', hosts: () => [], log: () => undefined, now: () => new Date('2026-11-27T00:00:00Z'), helper: () => undefined }).start();
  assert.deepEqual(fs.readdirSync(logs).sort(), ['daemon.log', 'read-log-2026-11-20.jsonl']);
  fs.rmSync(appDir, { recursive: true, force: true });
});

// The real helper: a root process (standing in for an agent host) starts a child that reads a file outside the allowed folders;
// the log names that file and the child's program. A file the root itself opens, and one in an allowed folder, are not reported.
test('w6728 N3: past the day\'s lines only the count grows, not the set of flagged folders', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  const f = fakeHelper();
  const lines: string[] = [];
  let now = new Date('2026-11-27T12:00:00Z');
  const r = new ReadLog({ appDir, root: 'F:\\ffw', mode: 'warn', platform: 'win32', env: ENV, hosts: () => [{ session: 's', pid: 100, startedAt: 1 }], log: (l) => lines.push(l), now: () => now, helper: () => 'x.exe', start: () => f.child });
  r.start();
  for (let i = 0; i < READ_LOG_LINES_A_DAY + 50; i++) f.say({ event: 'read', root: 100, rootAt: 1, pid: 101, image: 'C:\\x\\a.exe', path: `C:\\Users\\u${i}\\f.txt` });
  await flush();
  assert.equal(lines.filter((l) => l.includes(' read C:\\')).length, READ_LOG_LINES_A_DAY);
  assert.equal((r as unknown as { flagged: Set<string> }).flagged.size, READ_LOG_LINES_A_DAY, 'the set stops at the cap');
  now = new Date('2026-11-28T00:00:01Z');
  f.say({ event: 'read', root: 100, rootAt: 1, pid: 101, image: 'C:\\x\\a.exe', path: 'C:\\Users\\next\\f.txt' });
  await flush();
  assert.ok(lines.some((l) => l.startsWith('read log: 50 more reads outside the work folder on 2026-11-27')), lines.slice(-3).join('\\n'));
  r.stop();
  await r.flushed(); // a line still being written would hold the folder (EPERM on Windows)
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w6728: the helper\'s pid rules, against a made-up process table (Windows: --selftest, no ETW session, any account)', { skip: process.platform !== 'win32' }, (t) => {
  // a lost stop event and the pid given to a person's process, a reused parent pid, an orphan older than its named parent, a
  // root whose process is not its host's, a dead host's reused pid, the Low-process cache keyed by creation time
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-st-'));
  try {
    const exe = csHelper(appDir, path.join(import.meta.dirname, '..', 'machine', 'winReadLog.cs'), 'ffreadlog', 'read log selftest', (l) => t.diagnostic(l));
    assert.ok(exe, 'the helper builds with Add-Type');
    const r = spawnSync(exe, ['--selftest'], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /selftest: \d+ passed, 0 failed/);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('w6599: the real ETW helper reports a file a host\'s child opens outside the allowlist (Windows)', { skip: process.platform !== 'win32' }, async (t) => {
  // the long name: a runner's TEMP is an 8.3 one (RUNNER~1), and ETW gives the path as it is on disk
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-real-')));
  const appDir = path.join(tmp, 'app');
  const root = path.join(tmp, 'root');
  fs.mkdirSync(root, { recursive: true });
  const outside = path.join(tmp, 'outside-secret.txt');
  const inside = path.join(root, 'inside.txt');
  fs.writeFileSync(outside, 'x');
  fs.writeFileSync(inside, 'x');
  const exe = csHelper(appDir, path.join(import.meta.dirname, '..', 'machine', 'winReadLog.cs'), 'ffreadlog', 'read log test', (l) => t.diagnostic(l));
  assert.ok(exe, 'the helper builds with Add-Type');
  // the root waits for "go", then has cmd read both files
  const hostAt = Date.now();
  const host = spawn(process.execPath, ['-e', `process.stdin.once('data', () => { const r = require('child_process').spawnSync('cmd.exe', ['/d', '/c', 'type', ${JSON.stringify(outside)}, '&', 'type', ${JSON.stringify(inside)}], { stdio: 'ignore' }); process.exit(r.status ?? 1); });`], { stdio: ['pipe', 'ignore', 'ignore'] });
  // the helper's decisions about followed pids, shown if the read is not seen
  const lines: string[] = [];
  const r = new ReadLog({ appDir, root, mode: 'warn', platform: 'win32', hosts: () => [{ session: 'test-session', pid: host.pid!, startedAt: hostAt }], log: (l) => (lines.push(l), t.diagnostic(l)), helper: () => exe, trace: 'outside-secret', session: 'ffw-readlog-test' });
  try {
    r.start();
    const until = async (ok: () => boolean, ms: number) => {
      for (const end = Date.now() + ms; Date.now() < end && !ok(); ) await new Promise((res) => setTimeout(res, 250));
      return ok();
    };
    await until(() => lines.some((l) => l.startsWith('read log: running') || l.startsWith('read log: off')), 30_000);
    const denied = lines.find((l) => l.includes('access denied'));
    if (denied && !process.env.CI) return t.skip('this account may not start an ETW session (not an administrator here)');
    assert.ok(lines.some((l) => l.startsWith('read log: running')), lines.join('\n'));
    // ETW delivers a real-time session's events within its flush timer (1 s); the roots were sent at launch
    await new Promise((res) => setTimeout(res, 2000));
    host.stdin!.write('go\n');
    const seen = await until(() => lines.some((l) => l.includes(outside)), 20_000);
    assert.ok(seen, `the outside read is flagged:\n${lines.join('\n')}`);
    const line = lines.find((l) => l.includes(outside))!;
    assert.match(line, /^read log: test-session: cmd\.exe read /i);
    // the line is logged before its row is written: the file is there only once the writes are flushed
    await r.flushed();
    const file = fs.readdirSync(path.join(appDir, 'logs')).find((n) => n.startsWith('read-log-'))!;
    const rows = fs.readFileSync(path.join(appDir, 'logs', file), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { path: string });
    assert.ok(!rows.some((x) => x.path.toLowerCase() === inside.toLowerCase()), 'a file under the root is not reported');
  } finally {
    r.stop();
    host.kill();
    await new Promise((res) => setTimeout(res, 1500));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w6599: the daemon uses the elevated helper through its client when it says hello, and is back on it a minute after it drops, an hour after three drops', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  const lines: string[] = [];
  const calls: string[][] = [];
  const clients: ReturnType<typeof fakeHelper>[] = [];
  const r = new ReadLog({
    appDir, root: 'F:\\ffw', mode: 'warn', platform: 'win32', env: ENV, hosts: () => [{ session: 's', pid: 100, startedAt: 1 }], log: (l) => lines.push(l), helper: () => 'x.exe', elevated: true,
    start: (_e, a) => {
      calls.push(a);
      const f = fakeHelper();
      clients.push(f);
      return f.child;
    },
  });
  r.start();
  clients[0]!.say({ event: 'hello', protocol: READ_LOG_PROTOCOL });
  await flush();
  assert.deepEqual(calls, [['--client', READ_LOG_SESSION]], 'its client only: no child of its own while the elevated helper serves');
  const p = clients[0]!;
  assert.ok(p.sent.includes('work F:\\ffw') && p.sent.includes('allow C:\\ProgramData') && p.sent.at(-1) === 'roots 100:1', p.sent.join('\n'));
  p.say({ event: 'ready' });
  await flush();
  assert.ok(lines.some((l) => l.startsWith(`read log: running (the elevated helper, ${READ_LOG_TASK})`)), lines.join('\n'));
  p.child.emit('exit', 0);
  await flush();
  assert.ok(lines.some((l) => /closed its pipe; tried again in a minute/.test(l)), lines.join('\n'));
  // L4: drops with no ready between them back off to an hour
  for (let i = 0; i < 2; i++) {
    (r as unknown as { start(): void }).start();
    const c = clients.at(-1)!;
    c.say({ event: 'hello', protocol: READ_LOG_PROTOCOL });
    await flush();
    c.child.emit('exit', 0);
    await flush();
  }
  assert.match(lines.at(-1)!, /closed its pipe 3 times in a row within ten minutes of starting; tried again in an hour/, lines.join('\n'));
  r.stop();
  await r.flushed(); // a line still being written would hold the folder (EPERM on Windows)
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w7351: a worker\'s orphan names its own session; reads past the cap are counted by folder in the file, and the stat line says so', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  const f = fakeHelper();
  const lines: string[] = [];
  const r = new ReadLog({
    appDir, root: 'F:\\ffw', mode: 'warn', platform: 'win32', env: ENV, log: (l) => lines.push(l), now: () => new Date('2026-11-30T18:00:00Z'), helper: () => 'x.exe',
    hosts: () => [{ session: 'sess-7', pid: 100, startedAt: 1000, sandbox: 'agent3' }],
    start: () => f.child,
  });
  r.start();
  await flush();
  f.say({ event: 'ready' });
  // an orphan (root 0) whose environment carried FF_SESSION_ID: its host's session and sandbox
  f.say({ event: 'read', root: 0, rootAt: 0, session: 'sess-7', pid: 300, image: 'C:\\x\\git.exe', path: 'C:\\Users\\rydin\\.gitconfig' });
  // one whose host the daemon never knew: the session alone
  f.say({ event: 'read', root: 0, rootAt: 0, session: 'sess-gone', pid: 301, image: 'C:\\x\\git.exe', path: 'D:\\a\\b.txt' });
  // a session that is no session id names nobody; a host's read never takes the helper's word over the host's
  f.say({ event: 'read', root: 0, rootAt: 0, session: 'a b/../c', pid: 302, image: 'C:\\x\\a.exe', path: 'E:\\x\\y.txt' });
  f.say({ event: 'read', root: 100, rootAt: 1000, session: 'sess-other', pid: 101, image: 'C:\\x\\b.exe', path: 'G:\\x\\y.txt' });
  f.say({ event: 'over', root: 0, rootAt: 0, session: 'sess-7', image: 'C:\\x\\rg.exe', dir: 'C:\\Windows\\WinSxS', n: 5000, sample: 'C:\\Windows\\WinSxS\\a.dll' });
  f.say({ event: 'stat', fileEvents: 9000, procEvents: 4, tracked: 3, reported: 600, counted: 5000, dropped: 0, lost: 0 });
  await flush();
  assert.ok(lines.some((l) => l.startsWith('read log: sess-7 (agent3): git.exe read C:\\Users\\rydin\\.gitconfig')), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('read log: sess-gone: git.exe read D:\\a\\b.txt')), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('read log: a Low worker process: a.exe read E:\\x\\y.txt')), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('read log: sess-7 (agent3): b.exe read G:\\x\\y.txt')), lines.join('\n'));
  assert.ok(lines.some((l) => /^read log: 5000 reads past the helper's minute cap, counted by folder in .*read-log-2026-11-30\.jsonl \("over" lines\)$/.test(l)), lines.join('\n'));
  await r.flushed();
  const file = fs.readFileSync(path.join(appDir, 'logs', 'read-log-2026-11-30.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(file.map((e) => e.session), ['sess-7', 'sess-gone', null, 'sess-7', 'sess-7']);
  assert.deepEqual(file[4], { t: '2026-11-30T18:00:00.000Z', session: 'sess-7', sandbox: 'agent3', image: 'C:\\x\\rg.exe', over: { dir: 'C:\\Windows\\WinSxS', n: 5000, sample: 'C:\\Windows\\WinSxS\\a.dll' } });
  r.stop();
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w7351: a stuck pipe (busy, silent, its client ended before a hello) leads the message and is tried again in ten minutes, not an hour', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  for (const why of ['its pipe stayed busy', 'the elevated helper did not answer in 10 s', 'the elevated helper serves 8 clients already (one per daemon of this account)', "the elevated helper's client ended before its hello (exit 3)"]) {
    const lines: string[] = [];
    const client = fakeHelper();
    const own = fakeHelper();
    Object.assign(client.child, { kill: () => true });
    const r = new ReadLog({ appDir, root: 'F:\\ffw', mode: 'warn', platform: 'win32', env: ENV, hosts: () => [], log: (l) => lines.push(l), helper: () => 'x.exe', elevated: true, start: (_e, a) => (a[0] === '--client' ? client.child : own.child) });
    r.start();
    // a third refused client at once (w7362), or a server that closed it: no line, only its end
    if (why.includes('ended before its hello')) client.child.emit('close', 3);
    else client.say({ event: 'no-pipe', why });
    await flush();
    own.say({ event: 'error', why: 'EnableTraceEx2 failed for Microsoft-Windows-Kernel-Process: access denied (5)' });
    await flush();
    own.child.emit('exit', 1);
    const off = lines.find((l) => l.includes('read log: off for now')) ?? '';
    assert.ok(off.startsWith(`WARNING: read log: off for now, the elevated helper (${READ_LOG_TASK}) is installed but ${why}, and the daemon's own helper then failed: EnableTraceEx2`), off);
    assert.match(off, /another daemon on this machine may hold it; the next install or elevated update replaces it\); tried again in ten minutes/);
    r.stop();
  }
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w7351: an elevated helper that says hello but never ready is let go and tried again in a minute', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  const lines: string[] = [];
  const clients: ReturnType<typeof fakeHelper>[] = [];
  const r = new ReadLog({
    appDir, root: 'F:\\ffw', mode: 'warn', platform: 'win32', env: ENV, hosts: () => [], log: (l) => lines.push(l), helper: () => 'x.exe', elevated: true, readyMs: 100,
    start: () => {
      const f = fakeHelper();
      Object.assign(f.child, { kill: () => (f.child.emit('exit', null), true) });
      clients.push(f);
      return f.child;
    },
  });
  r.start();
  clients[0]!.say({ event: 'hello', protocol: READ_LOG_PROTOCOL });
  await new Promise((res) => setTimeout(res, 250));
  assert.ok(lines.some((l) => /off for now, the elevated helper said hello but not ready in 0\.1 s; tried again in a minute/.test(l)), lines.join('\n'));
  // one that says ready in time is kept
  lines.length = 0;
  (r as unknown as { start(): void }).start();
  clients[1]!.say({ event: 'hello', protocol: READ_LOG_PROTOCOL });
  await flush();
  clients[1]!.say({ event: 'ready' });
  await new Promise((res) => setTimeout(res, 250));
  assert.ok(!lines.some((l) => l.includes('off for now')), lines.join('\n'));
  r.stop();
  await r.flushed(); // a line still being written would hold the folder (EPERM on Windows)
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w7029: a helper that drops after a steady run starts the drop count again; one that drops soon after each ready does not', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  const lines: string[] = [];
  let at = Date.parse('2026-11-29T12:00:00Z');
  const clients: ReturnType<typeof fakeHelper>[] = [];
  const r = new ReadLog({ appDir, root: 'F:\\ffw', mode: 'warn', platform: 'win32', env: ENV, hosts: () => [], log: (l) => lines.push(l), helper: () => 'x.exe', elevated: true, now: () => new Date(at), start: () => { const f = fakeHelper(); clients.push(f); return f.child; } });
  const leg = async (ranMs: number) => {
    (r as unknown as { start(): void }).start();
    const c = clients.at(-1)!;
    c.say({ event: 'hello', protocol: READ_LOG_PROTOCOL });
    await flush();
    c.say({ event: 'ready' });
    await flush();
    at += ranMs;
    c.child.emit('exit', 0);
    await flush();
    return lines.at(-1)!;
  };
  await leg(1000);
  await leg(1000);
  assert.match(await leg(11 * 60_000), /closed its pipe; tried again in a minute/, 'a steady run is not a failing one');
  await leg(1000);
  assert.match(await leg(1000), /3 times in a row within ten minutes of starting; tried again in an hour/);
  r.stop();
  await r.flushed(); // a line still being written would hold the folder (EPERM on Windows)
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w6599: no elevated helper (no pipe, a squatter\'s pipe, one of another protocol, a client that ends) falls back to the daemon\'s own child and says why', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  for (const kind of ['absent', 'squatter', 'protocol', 'ended'] as const) {
    const lines: string[] = [];
    const client = fakeHelper();
    const own = fakeHelper();
    let killed = 0;
    Object.assign(client.child, { kill: () => (killed++, true) });
    const calls: string[][] = [];
    const r = new ReadLog({ appDir, root: 'F:\\ffw', mode: 'warn', platform: 'win32', env: ENV, hosts: () => [], log: (l) => lines.push(l), helper: () => 'x.exe', elevated: true, start: (_e, a) => (calls.push(a), a[0] === '--client' ? client.child : own.child) });
    r.start();
    if (kind === 'absent') client.say({ event: 'no-pipe', why: 'the elevated helper task (FFFactoryReadLog) is not installed or not running' });
    else if (kind === 'squatter') client.say({ event: 'no-pipe', why: 'its pipe is served by S-1-5-21-9-9-9-1001, not SYSTEM or Administrators: refused' });
    else if (kind === 'protocol') client.say({ event: 'hello', protocol: READ_LOG_PROTOCOL + 1 });
    else client.child.emit('close', 3);
    await flush();
    // w7362: the daemon's own child names its session for this daemon's folder, so another daemon's or the server's stop never ends it
    assert.deepEqual(calls, [['--client', READ_LOG_SESSION], [`${READ_LOG_SESSION}-own-${createHash('sha256').update(path.resolve(appDir).toLowerCase()).digest('hex').slice(0, 8)}`]], kind);
    assert.ok(kind === 'ended' || killed === 1, `${kind}: its client is ended`);
    if (kind === 'absent') {
      // w7029: a fallback that runs says why it is not the elevated helper
      own.say({ event: 'ready' });
      await flush();
      assert.ok(lines.some((l) => l.startsWith('read log: running (its own helper: the elevated helper task (FFFactoryReadLog) is not installed or not running)')), lines.join('\n'));
    }
    own.say({ event: 'error', why: 'EnableTraceEx2 failed for Microsoft-Windows-Kernel-File: access denied (5)' });
    await flush();
    own.child.emit('exit', 1);
    const off = lines.find((l) => l.includes('read log: off for now')) ?? '';
    const want = { absent: /the elevated helper task \(FFFactoryReadLog\) is not installed or not running: an install or update adds it in its administrator prompt\); tried again in an hour/, squatter: /served by S-1-5-21-9-9-9-1001, not SYSTEM or Administrators: refused: an install/, protocol: /speaks protocol 2, this daemon 1/, ended: /^WARNING: read log: off for now, the elevated helper \(FFFactoryReadLog\) is installed but the elevated helper's client ended before its hello \(exit 3\).*tried again in ten minutes/ }[kind];
    assert.match(off, want, off);
    r.stop();
  }
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('w6599: winReadLog.cs speaks the protocol the daemon expects, its pipe admits SYSTEM and the daemon\'s account only, and its client trusts only a SYSTEM or Administrators pipe', () => {
  const cs = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'winReadLog.cs'), 'utf8');
  assert.equal(Number(/public const int PROTOCOL = (\d+);/.exec(cs)?.[1]), READ_LOG_PROTOCOL);
  // F3/F4: the daemon's SID may read and write but never make an instance of the name; no Low process gets in at all
  // owned by Administrators, which no squatter can name (w7029: so the client's owner check holds on CI as under SYSTEM)
  assert.match(cs, /"O:BAD:P\(A;;GA;;;SY\)\(A;;GA;;;BA\)\(A;;0x12008b;;;" \+ sid \+ "\)S:\(ML;;NWNRNX;;;ME\)"/);
  assert.match(cs, /public const uint CLIENT_ACCESS = 0x12008B;/);
  assert.equal(0x12008b & 0x4, 0, 'no FILE_CREATE_PIPE_INSTANCE');
  assert.match(cs, /TrustedOwner\(string sid\) \{ return sid == "S-1-5-18" \|\| sid == "S-1-5-32-544"; \}/);
  assert.match(cs, /SECURITY_SQOS_PRESENT \| SECURITY_IDENTIFICATION/);
  assert.match(cs, /PIPE_REJECT_REMOTE_CLIENTS/);
  assert.match(cs, /FILE_FLAG_FIRST_PIPE_INSTANCE/);
});

/**
 * The task's command line for real (w6599), with another client of the account that holds its relay and stopped reading
 * (w7351: BEAST, one of its five daemons): the daemon's own client must still be served. `system`: the server runs as
 * SYSTEM, as the FFFactoryReadLog task runs it, through a temporary SYSTEM task (w7362: CI's runner account alone hid that a
 * server could make no second instance); else as this account (an elevated administrator on CI).
 */
async function serveLeg(t: TestContext, system: boolean) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-serve-')));
  const appDir = path.join(tmp, 'app');
  const root = path.join(tmp, 'root');
  fs.mkdirSync(root, { recursive: true });
  const outside = path.join(tmp, 'outside-served.txt');
  fs.writeFileSync(outside, 'x');
  const exe = csHelper(appDir, path.join(import.meta.dirname, '..', 'machine', 'winReadLog.cs'), 'ffreadlog', 'read log test', (l) => t.diagnostic(l));
  assert.ok(exe, 'the helper builds with Add-Type');
  const ps = (script: string) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 60_000 });
  const sid = /S-1-\d+(-\d+)+/.exec(ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value').stdout)?.[0];
  assert.ok(sid, 'whoami gives this account\'s SID');
  const session = system ? 'ffw-readlog-test3' : 'ffw-readlog-test2';
  const task = `ffw-readlog-test-${process.pid}`;
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  let server: ChildProcess | undefined;
  if (system) {
    const reg = ps(`$a = New-ScheduledTaskAction -Execute ${q(exe)} -Argument ${q(`--serve ${session} ${sid}`)}; $p = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest; $s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries; Register-ScheduledTask -TaskName ${q(task)} -Action $a -Principal $p -Settings $s -Force | Out-Null; Start-ScheduledTask -TaskName ${q(task)}`);
    if (reg.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      if (!process.env.CI) return t.skip(`this account may not register a SYSTEM task (not an elevated administrator here): ${reg.stderr.trim().slice(0, 200)}`);
      assert.fail(`a SYSTEM task for the server: ${reg.stderr}`);
    }
  } else {
    server = spawn(exe, ['--serve', session, sid], { stdio: ['ignore', 'ignore', 'pipe'] });
    server.stderr!.on('data', (b: Buffer) => t.diagnostic(`serve: ${b.toString().trim()}`));
  }
  const hostAt = Date.now();
  const host = spawn(process.execPath, ['-e', `process.stdin.once('data', () => { const r = require('child_process').spawnSync('cmd.exe', ['/d', '/c', 'type', ${JSON.stringify(outside)}], { stdio: 'ignore' }); process.exit(r.status ?? 1); });`], { stdio: ['pipe', 'ignore', 'ignore'] });
  const lines: string[] = [];
  const until = async (ok: () => boolean, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end && !ok(); ) await new Promise((res) => setTimeout(res, 250));
    return ok();
  };
  let stale: ChildProcess | undefined;
  let r: ReadLog | undefined;
  try {
    await new Promise((res) => setTimeout(res, 3000));
    if (system) {
      // the server is SYSTEM's, as the installed task's is
      const owner = ps(`$p = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq ${q(exe)} -and $_.CommandLine -like '*--serve*' }; ($p | ForEach-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User }) -join ','`).stdout.trim();
      assert.equal(owner, 'SYSTEM', `the server's account: ${owner}`);
    } else {
      // a name nobody serves: the client says so and exits 3, so the daemon runs its own child
      const none = spawnSync(exe, ['--client', 'ffw-readlog-nobody'], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(none.status, 3, none.stdout);
      assert.match(none.stdout, /"event":"no-pipe".*not installed or not running/);
    }
    // w7351: another client first, which then stops reading: before, the server relayed one client at a time and the
    // daemon's own was never answered; now every client is served at once, each on its own instance of the name
    stale = spawn(exe, ['--client', session], { stdio: ['pipe', 'pipe', 'ignore'] });
    const staleHello = await new Promise<string>((res) => readlineOf({ input: stale!.stdout! }).once('line', res));
    assert.match(staleHello, /"event":"hello"/);
    stale.stdout!.pause();
    // no `start`: the daemon's way, its client of the pipe first
    r = new ReadLog({ appDir, root, mode: 'warn', platform: 'win32', hosts: () => [{ session: 'serve-session', pid: host.pid!, startedAt: hostAt }], log: (l) => (lines.push(l), t.diagnostic(l)), helper: () => exe, session });
    r.start();
    await until(() => lines.some((l) => l.startsWith('read log: running') || l.includes('read log: off')), 30_000);
    const denied = lines.find((l) => l.includes('access denied'));
    if (denied && !process.env.CI) return t.skip('this account may not start an ETW session (not an administrator here)');
    assert.ok(lines.some((l) => l.startsWith('read log: running (the elevated helper, FFFactoryReadLog)')), lines.join('\n'));
    await new Promise((res) => setTimeout(res, 2000));
    host.stdin!.write('go\n');
    assert.ok(await until(() => lines.some((l) => l.includes(outside)), 20_000), `the outside read is flagged through the pipe:\n${lines.join('\n')}`);
  } finally {
    r?.stop();
    host.kill();
    stale?.kill();
    await new Promise((res) => setTimeout(res, 1500));
    if (system) ps(`Stop-ScheduledTask -TaskName ${q(task)} -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName ${q(task)} -Confirm:$false -ErrorAction SilentlyContinue; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq ${q(exe)} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);
    else server?.kill();
    for (const s of [session, ...Array.from({ length: 8 }, (_, i) => `${session}-${i + 1}`)]) spawnSync(exe, [s, 'stop'], { windowsHide: true, timeout: 30_000, stdio: 'ignore' });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('w6599: the elevated helper\'s --serve relays the real helper over its pipe to two clients at once, and the daemon logs through it (Windows, this account)', { skip: process.platform !== 'win32' }, (t) => serveLeg(t, false));

test('w7362: the same, with the server run as SYSTEM, as the FFFactoryReadLog task runs it (Windows)', { skip: process.platform !== 'win32' }, (t) => serveLeg(t, true));

// ---- Linux (w7025): machine/linuxReadLog.py, the root unit's socket ----------------------------------------------------

test('w7025: the Linux allowlist gives each entry its reason; the home folder, /tmp, /run/user and /dev/shm are not on it; / and the folders above the root are exact', () => {
  const a = readAllowLinux('/home/ben/ffw');
  for (const e of a) assert.ok(e.why.length > 20, `${e.path} has a reason`);
  const folders = a.filter((e) => !e.exact).map((e) => e.path);
  assert.ok(folders.includes('/home/ben/ffw') && folders.includes('/usr') && folders.includes('/etc'));
  for (const p of ['/home', '/home/ben', '/tmp', '/run', '/run/user', '/dev/shm', '/var', '/root']) assert.ok(!folders.includes(p), `${p} is not an allowed folder`);
  assert.deepEqual(a.filter((e) => e.exact).map((e) => e.path).sort(), ['/', '/home', '/home/ben']);
  assert.equal(folderOf('/home/ben/.ssh/id_ed25519'), '/home/ben/.ssh');
  assert.equal(folderOf('/tmp/x'), '/tmp/x');
});

test('w7025: the socket is trusted only in folders root owns and nobody else writes, all the way up, none a link', () => {
  const st = (uid: number, mode: number, dir = true) => ({ uid, mode, isDirectory: () => dir }) as fs.Stats;
  const fsOf = (m: Record<string, fs.Stats>) => (p: string) => {
    const v = m[p];
    if (!v) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return v;
  };
  const ok = { '/': st(0, 0o40755), '/run': st(0, 0o40755), '/run/ffw-readlog': st(0, 0o40755) };
  assert.equal(socketDirProblem('/run/ffw-readlog/readlog.sock', fsOf(ok)), undefined);
  assert.match(socketDirProblem('/run/ffw-readlog/readlog.sock', fsOf({ ...ok, '/run/ffw-readlog': st(1000, 0o40755) }))!, /not root's/);
  assert.match(socketDirProblem('/run/ffw-readlog/readlog.sock', fsOf({ ...ok, '/run/ffw-readlog': st(0, 0o40777) }))!, /writable by others/);
  assert.match(socketDirProblem('/run/ffw-readlog/readlog.sock', fsOf({ ...ok, '/run': st(0, 0o41777) }))!, /\/run is writable/);
  assert.match(socketDirProblem('/run/ffw-readlog/readlog.sock', fsOf({ ...ok, '/run/ffw-readlog': st(0, 0o120777, false) }))!, /not a folder/);
  assert.match(socketDirProblem('/run/ffw-readlog/readlog.sock', fsOf({ '/': ok['/'], '/run': ok['/run'] }))!, /not there \(ENOENT\)/);
});

/** A fake root helper on a unix socket in a temp folder: says hello (or refused), records what the daemon sends. */
async function fakeUnit(t: { after: (f: () => void) => void }, first: object = { event: 'hello', protocol: READ_LOG_PROTOCOL }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlsock-'));
  const sock = path.join(dir, 's');
  const sent: string[] = [];
  const conns: net.Socket[] = [];
  const server = net.createServer((c) => {
    conns.push(c);
    c.on('data', (b) => sent.push(...b.toString().split('\n').filter(Boolean)));
    c.on('error', () => undefined);
    c.write(`${JSON.stringify(first)}\n`);
  });
  await new Promise<void>((r) => server.listen({ path: sock }, r));
  t.after(() => {
    for (const c of conns) c.destroy();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const say = (o: object) => conns.at(-1)!.write(`${JSON.stringify(o)}\n`);
  return { sock, sent, conns, say };
}

test('w7025: on Linux the daemon speaks to the root unit over its socket: the allowlist, the hosts, each read to the day\'s file and daemon.log', { skip: process.platform === 'win32' }, async (t) => {
  const u = await fakeUnit(t);
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  const lines: string[] = [];
  const r = new ReadLog({
    appDir, root: '/home/ben/ffw', mode: 'warn', platform: 'linux', hosts: () => [{ session: 'sess-1', pid: 100, startedAt: 1000, sandbox: 'agent1' }],
    log: (l) => lines.push(l), now: () => new Date('2026-11-29T12:00:00Z'), socket: u.sock, socketProblem: () => undefined,
  });
  t.after(() => r.stop());
  assert.equal(r.enabled, true);
  r.start();
  // a real socket: a busy machine can take longer than flush's 20 ms
  for (const end = Date.now() + 5000; Date.now() < end && u.sent.at(-1) !== 'roots 100:1000'; ) await flush();
  assert.ok(u.sent.includes('allow /usr') && u.sent.includes('exact /') && u.sent.includes('work /home/ben/ffw'), u.sent.join('\n'));
  assert.equal(u.sent.at(-1), 'roots 100:1000');
  u.say({ event: 'ready' });
  u.say({ event: 'read', root: 100, rootAt: 1000, pid: 101, image: '/usr/bin/cat', path: '/home/ben/.ssh/id_ed25519' });
  await flush();
  assert.ok(lines.some((l) => l.includes(`running (the root helper, ${LINUX_READ_LOG_UNIT})`)), lines.join('\n'));
  assert.ok(lines.includes('read log: sess-1 (agent1): cat read /home/ben/.ssh/id_ed25519, outside the work folder and not on the allowlist (warn only: nothing was refused)'), lines.join('\n'));
  await r.flushed();
  const file = JSON.parse(fs.readFileSync(path.join(appDir, 'logs', 'read-log-2026-11-29.jsonl'), 'utf8').trim());
  assert.deepEqual(file, { t: '2026-11-29T12:00:00.000Z', session: 'sess-1', sandbox: 'agent1', pid: 101, image: '/usr/bin/cat', path: '/home/ben/.ssh/id_ed25519' });
  // the unit restarted (an update): tried again in a minute
  u.conns.at(-1)!.destroy();
  await flush();
  assert.ok(lines.includes(`read log: off for now, ${LINUX_READ_LOG_UNIT} closed its socket; tried again in a minute (warn only: nothing is refused either way)`), lines.join('\n'));
  // w7106 L1: and loudly, since the helper never hands its socket to another client
  assert.ok(lines.includes(`read log: WARNING: ${LINUX_READ_LOG_UNIT} closed its socket while it ran (the unit stopped or restarted; journalctl -u ${LINUX_READ_LOG_UNIT} says why)`), lines.join('\n'));
});

test('w7025: no unit, an untrusted socket folder, a refusal or another protocol: the read log is off for an hour and says why; there is no own child', { skip: process.platform === 'win32' }, async (t) => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  const run = async (o: { socket: string; socketProblem?: () => string | undefined }) => {
    const lines: string[] = [];
    const r = new ReadLog({ appDir, root: '/home/ben/ffw', mode: 'warn', platform: 'linux', hosts: () => [], log: (l) => lines.push(l), socketProblem: () => undefined, ...o });
    r.start();
    await flush();
    await flush();
    r.stop();
    return lines.join('\n');
  };
  assert.match(await run({ socket: path.join(appDir, 'none.sock') }), /ffw-readlog\.service is not serving \(ENOENT\).*tried again in an hour/);
  assert.match(await run({ socket: '/x', socketProblem: () => '/run/ffw-readlog is not root\'s (uid 1000)' }), /not serving \(\/run\/ffw-readlog is not root's \(uid 1000\)\)/);
  const refused = await fakeUnit(t, { event: 'refused' });
  assert.match(await run({ socket: refused.sock }), /refused this daemon.*tried again in an hour/);
  // w7106 L1: another client of the daemon's unit holds it: asked again in a minute, with a warning
  const busy = await fakeUnit(t, { event: 'refused', why: 'busy' });
  assert.match(await run({ socket: busy.sock }), /is serving another client of this account \(WARNING: .*tried again in a minute/);
  const other = await fakeUnit(t, { event: 'hello', protocol: 99 });
  assert.match(await run({ socket: other.sock }), /speaks protocol 99, this daemon 1/);
});

test('w7025: linuxReadLog.py\'s pid rules, peer check and record parser, against made-up tables (no root needed)', { skip: process.platform === 'win32' }, () => {
  const r = spawnSync('python3', ['-I', '-S', '-B', path.join(import.meta.dirname, '..', 'machine', 'linuxReadLog.py'), '--selftest'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.deepEqual(JSON.parse(r.stdout.trim()), { event: 'selftest', failed: [] });
});

// The real helper as root (fanotify needs CAP_SYS_ADMIN): CI's Linux job sets FF_READLOG_ROOT_TEST=1, where sudo needs no
// password; anywhere else it is skipped (a worker elevates nothing).
// The real Linux helper as root (CI's root job): a host's short `cat` of a file outside the allowlist and of one in the work
// folder. lateMs makes the helper handle each batch's fork and exec events that long after its opens (w8178): the cat has
// exited and been reaped by then, as on a loaded runner, so its program is known only from the fanotify events themselves.
async function realLinuxHelper(t: TestContext, lateMs: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlroot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outside = path.join(dir, 'outside');
  const work = path.join(dir, 'work');
  fs.mkdirSync(outside);
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'not read by the helper');
  fs.writeFileSync(path.join(work, 'mine.txt'), 'x');
  const helper = spawn('sudo', ['-n', '/usr/bin/python3', '-I', '-S', '-B', path.join(import.meta.dirname, '..', 'machine', 'linuxReadLog.py'), '--stdio', '--uid', String(process.getuid!()), '--late-ms', String(lateMs)], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => helper.stdin.end());
  const got: Record<string, unknown>[] = [];
  readlineOf(helper.stdout).on('line', (l) => got.push(JSON.parse(l)));
  const until = async (f: () => boolean, what: string) => {
    for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(f(), `${what}: ${JSON.stringify(got)}`);
  };
  await until(() => got.some((m) => m.event === 'ready'), 'ready');
  for (const a of readAllowLinux(work)) helper.stdin.write(`${a.exact ? 'exact' : 'allow'} ${a.path}\n`);
  helper.stdin.write(`work ${work}\n`);
  // the host: a shell that waits for its go, then runs a short cat of each file
  const host = spawn('sh', ['-c', `read go; cat "${outside}/secret.txt" "${work}/mine.txt" >/dev/null; sleep 1`], { stdio: ['pipe', 'ignore', 'inherit'] });
  t.after(() => host.kill());
  const stat = fs.readFileSync(`/proc/${host.pid}/stat`, 'utf8');
  const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
  const btime = Number(/^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'))![1]);
  const clk = Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout.trim() || 100);
  const startedAt = btime * 1000 + Math.floor((ticks * 1000) / clk);
  helper.stdin.write(`roots ${host.pid}:${startedAt}\n`);
  await new Promise((r) => setTimeout(r, 300));
  host.stdin!.write('go\n');
  const sawRead = () => got.some((m) => m.event === 'read' && m.path === `${outside}/secret.txt`);
  for (let i = 0; i < 100 && !sawRead(); i++) await new Promise((r) => setTimeout(r, 50));
  if (!sawRead()) {
    // where it stopped: the helper's counts so far (file opens seen, the followed ones, those with no path, roots, marks)
    helper.stdin.write('stat\n');
    await until(() => got.some((m) => m.event === 'stat'), 'the stat line');
  }
  assert.ok(sawRead(), `the outside read: ${JSON.stringify(got)}`);
  const read = got.find((m) => m.event === 'read' && m.path === `${outside}/secret.txt`)!;
  assert.equal(read.root, host.pid);
  assert.equal(read.rootAt, startedAt);
  assert.match(String(read.image), /\/cat$/);
  assert.ok(!got.some((m) => m.event === 'read' && String(m.path).startsWith(work)), 'the work folder is not reported');
  assert.ok(!got.some((m) => m.event === 'root-refused'), JSON.stringify(got));
}

const rootSkip = { skip: process.platform !== 'linux' || process.env.FF_READLOG_ROOT_TEST !== '1' };

test('w7025: the real Linux helper, as root, reports a file a host\'s child opens outside the allowlist, and nothing on it', rootSkip, (t) => realLinuxHelper(t, 0));

test('w8178: the real Linux helper, as root, names a short program by its exec even when its fork and exec are handled after it exited', rootSkip, (t) => realLinuxHelper(t, 300));

test('w7367: the main daemon\'s instance is today\'s names; another daemon\'s are suffixed; a bad name throws', () => {
  assert.deepEqual(readLogInstance('com.fffactory.daemon'), {
    suffix: '', macLabel: MAC_READ_LOG_LABEL, macPlist: MAC_READ_LOG_PLIST, macSocket: MAC_READ_LOG_SOCKET,
    linuxUnit: LINUX_READ_LOG_UNIT, linuxRuntimeDir: 'ffw-readlog', linuxSocket: LINUX_READ_LOG_SOCKET,
  });
  assert.deepEqual(readLogInstance('com.fffactory.daemon.service'), readLogInstance('com.fffactory.daemon'), 'the main unit');
  assert.equal(MAC_READ_LOG_LABEL, 'com.finalfactory.readlog');
  assert.equal(MAC_READ_LOG_SOCKET, '/Library/Application Support/FFFactoryReadLog/run/ffw-readlog.sock');
  assert.equal(LINUX_READ_LOG_SOCKET, '/run/ffw-readlog/readlog.sock');
  const lt = {
    suffix: 'light-tree', macLabel: 'com.finalfactory.readlog.light-tree', macPlist: '/Library/LaunchDaemons/com.finalfactory.readlog.light-tree.plist',
    macSocket: `${MAC_READ_LOG_DIR}/run/ffw-readlog-light-tree.sock`, linuxUnit: 'ffw-readlog-light-tree.service', linuxRuntimeDir: 'ffw-readlog-light-tree',
    linuxSocket: '/run/ffw-readlog-light-tree/readlog.sock',
  };
  assert.deepEqual(readLogInstance('com.fffactory.daemon.light-tree'), lt);
  assert.deepEqual(readLogInstance('com.fffactory.daemon.light-tree.service'), lt, 'the unit of the same daemon');
  assert.equal(readLogInstance('com.fffactory.daemon.lens-scout').macSocket, `${MAC_READ_LOG_DIR}/run/ffw-readlog-lens-scout.sock`);
  assert.equal(readLogInstance('com.fffactory.daemon.0').suffix, '0');
  const longest = readLogInstance(`com.fffactory.daemon.${'a'.repeat(32)}`);
  assert.equal(longest.suffix.length, 32);
  // w7380: a Mac socket path fits sun_path's 104 bytes with its NUL
  assert.ok(Buffer.byteLength(longest.macSocket) <= 103, longest.macSocket);
  for (const bad of ['', 'x', 'com.fffactory.agent', 'com.fffactory.daemon.', 'com.fffactory.daemon.-x', 'com.fffactory.daemon.X', 'com.fffactory.daemon.a_b', 'com.fffactory.daemon.a.b', 'com.fffactory.daemon.a/b',
    'com.fffactory.daemon.a b', 'com.fffactory.daemon..x', `com.fffactory.daemon.${'a'.repeat(33)}`, 'com.fffactory.daemonx', 'com.fffactory.daemon.x\n']) {
    assert.throws(() => readLogInstance(bad), /has no read log instance/, JSON.stringify(bad));
  }
});

test('w7367: the daemon takes its service from root.json, and its helper instance from that; with none it is the main one', { skip: process.platform === 'win32' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-svc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(serviceOfRoot(root), undefined, 'no root.json');
  assert.equal(serviceOfRoot(undefined), undefined);
  fs.writeFileSync(path.join(root, 'root.json'), JSON.stringify({ service: 'com.fffactory.daemon.light-tree' }));
  assert.equal(serviceOfRoot(root), 'com.fffactory.daemon.light-tree');
  fs.writeFileSync(path.join(root, 'root.json'), '{not json');
  assert.equal(serviceOfRoot(root), undefined);

  const seen: string[] = [];
  const say = (o: { service?: string; rootJson?: unknown }): string[] => {
    if (o.rootJson !== undefined) fs.writeFileSync(path.join(root, 'root.json'), JSON.stringify(o.rootJson));
    const lines: string[] = [];
    const r = new ReadLog({ appDir: root, root, mode: 'warn', platform: 'linux', hosts: () => [], log: (l) => lines.push(l), ...(o.service ? { service: o.service } : {}), socketProblem: (sock) => (seen.push(sock), 'checked') });
    r.start();
    r.stop();
    return lines;
  };
  // the second daemon's unit and socket, from its root.json
  let lines = say({ rootJson: { service: 'com.fffactory.daemon.lens-scout' } });
  assert.deepEqual(seen.splice(0), ['/run/ffw-readlog-lens-scout/readlog.sock']);
  assert.ok(lines.some((l) => l.includes('ffw-readlog-lens-scout.service is not serving (checked)')), lines.join('\n'));
  // an explicit service wins
  say({ service: 'com.fffactory.daemon.light-tree.service' });
  assert.deepEqual(seen.splice(0), ['/run/ffw-readlog-light-tree/readlog.sock']);
  // the main daemon: today's socket and unit
  lines = say({ rootJson: { service: 'com.fffactory.daemon' } });
  assert.deepEqual(seen.splice(0), [LINUX_READ_LOG_SOCKET]);
  assert.ok(lines.some((l) => l.includes(`${LINUX_READ_LOG_UNIT} is not serving (checked)`)), lines.join('\n'));
  // no root.json, or a service with no instance: the main one's (which refuses a daemon that is not its own), and the second says why
  fs.rmSync(path.join(root, 'root.json'));
  say({});
  assert.deepEqual(seen.splice(0), [LINUX_READ_LOG_SOCKET]);
  lines = say({ rootJson: { service: 'com.fffactory.agent' } });
  assert.deepEqual(seen.splice(0), [LINUX_READ_LOG_SOCKET]);
  assert.ok(lines.some((l) => l.includes('"com.fffactory.agent" has no read log instance')), lines.join('\n'));
});

test('w9764: the read log writes its lines off the event loop, in order, and stops at the day file\'s cap', async (t) => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  const day = new Date('2026-12-18T08:00:00Z');
  const r = new ReadLog({ appDir, root: '/w', mode: 'warn', platform: 'linux', hosts: () => [], log: () => {}, now: () => day });
  const w = r as unknown as { rollDay(t: Date): void; append(t: Date, entry: string): void };
  const file = path.join(appDir, 'logs', 'read-log-2026-12-18.jsonl');
  w.rollDay(day);
  for (let i = 0; i < 50; i++) w.append(day, JSON.stringify({ i }));
  assert.equal(fs.existsSync(file), false, 'nothing is written on the caller\'s turn');
  await r.flushed();
  assert.deepEqual(fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).i), Array.from({ length: 50 }, (_, i) => i));
  // a day file already at the cap (a daemon restarted that day): its size is read on the chain, and no line is added
  const day2 = new Date('2026-12-19T08:00:00Z');
  const file2 = path.join(appDir, 'logs', 'read-log-2026-12-19.jsonl');
  fs.writeFileSync(file2, Buffer.alloc(READ_LOG_MAX_BYTES, 0x20));
  w.rollDay(day2);
  w.append(day2, '{"late":1}');
  await r.flushed();
  assert.equal(fs.statSync(file2).size, READ_LOG_MAX_BYTES);
});

test('w9764: a line still being written after the app folder is removed does not make the folder again', async () => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlog-'));
  const day = new Date('2026-12-18T08:00:00Z');
  const r = new ReadLog({ appDir, root: '/w', mode: 'warn', platform: 'linux', hosts: () => [], log: () => {}, now: () => day });
  const w = r as unknown as { rollDay(t: Date): void; append(t: Date, entry: string): void };
  w.rollDay(day);
  w.append(day, '{"i":0}');
  fs.rmSync(appDir, { recursive: true, force: true });
  await r.flushed();
  assert.equal(fs.existsSync(appDir), false);
});

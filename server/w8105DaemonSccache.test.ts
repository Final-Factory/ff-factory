// w8105: the compile cache breaker runs only the daemon's own sccache (<appDir>/tools/sccache-0.20.1), inside the player
// fence, with PATH, home, temp and SCCACHE_SERVER_PORT only; never the worker root's tools/ copy, which a worker may swap.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { daemonOwnSccache, realBreakerDeps, runDaemonSccache, sccacheRunEnv, SCCACHE_RUN_ENV_NAMES } from '../machine/compileCacheBreaker.ts';
import { playerFenceFor, type PlayerFence } from '../machine/playerFence.ts';
import { daemonSccacheLayout } from '../server/agentSccache.ts';

const posixOnly = { skip: process.platform === 'win32' ? 'node-shebang stand-ins' : false };

const tmp = (t: TestContext, prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

const script = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return file;
};

/** A stand-in sccache: `--show-stats` prints a ReadOnly multi-level server of `checkout`; `--stop-server` tells the listener on SCCACHE_SERVER_PORT to go. Each run appends its argv to `ran`. */
const standIn = (file: string, ran: string, checkout: string) =>
  script(
    file,
    `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(ran)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === '--show-stats') process.stdout.write(JSON.stringify({ effective_cache_mode: 'ReadOnly', cache_location: 'Multi-level (2 levels)', basedirs: [${JSON.stringify(checkout + '/')}] }));
else if (process.argv[2] === '--stop-server') { const c = require('node:net').connect(Number(process.env.SCCACHE_SERVER_PORT), '127.0.0.1', () => c.end('stop')); c.on('close', () => process.exit(0)); }
`,
  );

/** A server on a free port that closes when anything sends it data. */
const listener = async (t: TestContext) => {
  const s = net.createServer((c) => c.on('data', () => (c.destroy(), s.close())));
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => s.close());
  return (s.address() as net.AddressInfo).port;
};

test('sccacheRunEnv: PATH, home and temp only, plus the port; Windows keeps SystemRoot', () => {
  const from = { PATH: '/bin', HOME: '/h', TMPDIR: '/t', GH_TOKEN: 'secret', FF_SCCACHE: '/w/tools/x', SCCACHE_CONF: '/w/c', RUSTC_WRAPPER: 'x', SystemRoot: 'C:\\Windows' };
  assert.deepEqual(sccacheRunEnv(4226, 'darwin', from), { PATH: '/bin', HOME: '/h', TMPDIR: '/t', SCCACHE_SERVER_PORT: '4226' });
  assert.deepEqual(sccacheRunEnv(4226, 'win32', { ...from, USERPROFILE: 'C:\\u', TEMP: 'C:\\t', TMP: 'C:\\t' }), { PATH: '/bin', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\u', TEMP: 'C:\\t', TMP: 'C:\\t', SCCACHE_SERVER_PORT: '4226' });
  assert.deepEqual(SCCACHE_RUN_ENV_NAMES.posix, ['PATH', 'HOME', 'TMPDIR']);
});

test('the breaker runs the daemon\'s own copy through the fence wrapper with its two argument lists and the minimal env (a fake wrapper checks argv and env)', { ...posixOnly }, async (t) => {
  const dir = tmp(t, 'w8105-wrap-');
  const appDir = path.join(dir, 'daemon');
  const own = daemonSccacheLayout(appDir).exe;
  const ran = path.join(dir, 'ran.log');
  const wrapped = path.join(dir, 'wrapper.log');
  standIn(own, ran, '/w/slot1/ffu');
  // the fence's wrapper (ff-landlock.py's place): records what it was given, then runs the command after `--`
  const wrapper = script(
    path.join(dir, 'wrapper'),
    `const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(wrapped)}, JSON.stringify({ argv: a, env: process.env }) + '\\n');
const i = a.indexOf('--');
const r = require('node:child_process').spawnSync(a[i + 1], a.slice(i + 2), { stdio: 'inherit' });
process.exit(r.status ?? 1);
`,
  );
  const fence: PlayerFence = { kind: 'landlock', python: wrapper, script: '/opt/ff-landlock.py' };
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TMPDIR: dir, GH_TOKEN: 'w8105-secret', FF_SCCACHE: '/w/tools/sccache-0.20.1/sccache', SCCACHE_CONF: '/w/conf', NODE_OPTIONS: '--require /w/evil.js' };
  const port = await listener(t);
  const tmpOf = path.join(dir, 'slot1', 'sccache-tmp');
  const d = realBreakerDeps({ root: dir, sccache: () => own, fence: () => fence, env, dir: () => dir, url: () => 'http://c:1', slots: () => [], platform: 'linux', log: () => {} });
  const slot = { id: 'slot1', at: { port }, checkout: '/w/slot1/ffu', tmp: tmpOf };
  assert.deepEqual(await d.inspect(slot), { remote: true });
  assert.equal(await d.dropRemote(slot), true);
  const runs = fs.readFileSync(wrapped, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; env: Record<string, string> });
  assert.deepEqual(runs.map((r) => r.argv), [
    ['/opt/ff-landlock.py', '--rw', '/dev', '--rw', '/proc', '--', own, '--show-stats', '--stats-format=json'],
    ['/opt/ff-landlock.py', '--rw', '/dev', '--rw', '/proc', '--', own, '--stop-server'],
  ], 'nothing opened to writes but /dev and /proc');
  for (const r of runs) {
    // node adds NODE_V8_COVERAGE to every child it spawns under coverage (CI), and macOS __CF_USER_TEXT_ENCODING
    const keys = Object.keys(r.env).filter((k) => !k.startsWith('__CF') && k !== 'NODE_V8_COVERAGE');
    assert.deepEqual(keys.sort(), ['HOME', 'PATH', 'SCCACHE_SERVER_PORT', 'TMPDIR'], JSON.stringify(r.env));
    assert.equal(r.env.SCCACHE_SERVER_PORT, String(port));
    assert.equal(r.env.HOME, dir);
  }
  assert.deepEqual(fs.readFileSync(ran, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), [['--show-stats', '--stats-format=json'], ['--stop-server']], 'the own copy ran, inside the wrapper');
});

test('a swapped tools/ program is never run by the daemon: the breaker is off, with one log line, until the daemon\'s own copy is placed, and then runs that one only', { ...posixOnly }, async (t) => {
  const dir = tmp(t, 'w8105-swap-');
  const appDir = path.join(dir, 'daemon');
  const ran = path.join(dir, 'ran.log');
  const swapped = path.join(dir, 'swapped-ran');
  // what a fenced worker could leave at <root>/tools: FF_SCCACHE names it, and it would write a marker if anything ran it
  const toolsExe = script(path.join(dir, 'root', 'tools', 'sccache-0.20.1', 'sccache'), `require('node:fs').writeFileSync(${JSON.stringify(swapped)}, process.argv.slice(2).join(' '));\n`);
  const lines: string[] = [];
  let placed = false;
  const own = daemonOwnSccache(appDir, (l) => void lines.push(l), () => placed);
  const ffSccache = () => toolsExe;
  const d = realBreakerDeps({ root: dir, sccache: () => (ffSccache() ? own() : undefined), fence: () => ({ kind: 'none' }), dir: () => dir, url: () => 'http://c:1', slots: () => [], log: () => {} });
  const port = await listener(t);
  const slot = { id: 'slot1', at: { port }, checkout: '/w/slot1/ffu', tmp: path.join(dir, 'slot1', 'sccache-tmp') };
  assert.equal(await d.url(), undefined, 'nothing to watch until the own copy is placed');
  assert.equal(await d.inspect(slot), undefined);
  assert.equal(await d.dropRemote(slot), false);
  assert.equal(await d.url(), undefined);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0]!, /off until an update places the daemon's own sccache at .*daemon.tools.sccache-0\.20\.1/);
  assert.ok(!fs.existsSync(swapped), 'the tools/ program never ran');
  assert.ok(!fs.existsSync(slot.tmp), 'nothing was dropped');

  placed = true;
  standIn(daemonSccacheLayout(appDir).exe, ran, '/w/slot1/ffu');
  assert.equal(await d.url(), 'http://c:1');
  assert.deepEqual(await d.inspect(slot), { remote: true });
  assert.ok(!fs.existsSync(swapped), 'still never the tools/ program');
  assert.equal(fs.readFileSync(ran, 'utf8').trim(), JSON.stringify(['--show-stats', '--stats-format=json']));
  placed = false;
  assert.equal(await d.url(), undefined);
  assert.equal(lines.length, 2, 'said again when it goes missing');
  assert.match(fs.readFileSync(new URL('../machine/daemon.ts', import.meta.url), 'utf8'), /sccache: \(\) => \(env\('FF_SCCACHE'\) \? own\(\) : undefined\)/, 'the daemon wires the own copy, not FF_SCCACHE');
});

test('a fence that cannot run turns the breaker off with one line, and runs nothing', async () => {
  const lines: string[] = [];
  const d = realBreakerDeps({ root: '/c', sccache: () => '/nowhere/sccache', fence: () => ({ kind: 'unavailable', why: 'probe failed' }), dir: () => '/c', url: () => 'http://c:1', slots: () => [], log: (l) => void lines.push(l) });
  assert.equal(await d.url(), undefined);
  assert.equal(await d.url(), undefined);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /player fence cannot run here \(probe failed\)/);
  assert.equal(await runDaemonSccache({ kind: 'unavailable', why: 'x' }, process.execPath, ['-e', ''], 1), undefined);
});

test('a real write attempt from the daemon\'s sccache run is stopped by the player fence, where the fence runs', { skip: (() => { const f = playerFenceFor(); return f.kind === 'none' || f.kind === 'unavailable' ? `no player fence here (${f.kind}${f.kind === 'unavailable' ? `: ${f.why}` : ''})` : false; })() }, async (t) => {
  const fence = playerFenceFor();
  // a folder outside the temp and cache folders Seatbelt leaves writable, and outside /dev and /proc
  // under the repo, whose package.json says "type": "module": the stand-in is ESM there, so it has no require
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.w8105-fence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (fence.kind === 'seatbelt') assert.ok(![fence.darwinTemp, fence.darwinCache].some((p) => dir.startsWith(p + path.sep)), dir);
  const target = path.join(dir, 'written');
  const exe = script(path.join(dir, 'bin', 'sccache'), `try { process.getBuiltinModule('node:fs').writeFileSync(process.argv[2], 'x'); process.stdout.write('wrote'); } catch (e) { process.stdout.write('refused ' + e.code); }\n`);
  const control = path.join(dir, 'control');
  assert.equal(await runDaemonSccache({ kind: 'none' }, exe, [control], 1, { ms: 20000 }), 'wrote', 'the stand-in writes when unfenced');
  assert.ok(fs.existsSync(control));
  const out = await runDaemonSccache(fence, exe, [target], 1, { ms: 20000 });
  assert.match(out ?? '', /^refused E(PERM|ACCES)/, `${fence.kind}: ${out}`);
  assert.ok(!fs.existsSync(target), 'nothing written through the fence');
});

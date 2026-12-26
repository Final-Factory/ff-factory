import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scopedUnityMcp, uvPythonPin, uvWarmRuns } from '../machine/unityMcp.ts';
import { fileUrlPath, warmUvCache } from '../machine/sharedCaches.ts';

const UVX = { command: 'C:/Users/u/.local/bin/uvx.exe', args: ['--offline', '--from', 'mcpforunityserver==10.0.0', 'mcp-for-unity'] };

test('a uvx --from server warms its own package, with or without --offline; any other server is left alone', () => {
  const runs = {
    offline: ['--offline', '--from', 'mcpforunityserver==10.0.0', 'python', '-I', '-S', '-c', 'pass'],
    online: ['--from', 'mcpforunityserver==10.0.0', 'python', '-I', '-S', '-c', 'pass'],
  };
  assert.deepEqual(uvWarmRuns(UVX), runs);
  // w8006: m3's ~/.claude.json entry has no --offline; its caches were never warmed.
  assert.deepEqual(uvWarmRuns({ command: '/Users/u/.local/bin/uvx', args: ['--from', 'mcpforunityserver==10.0.0', 'mcp-for-unity'] }), runs);
  assert.equal(uvWarmRuns({ ...UVX, args: ['--from', '--offline', 'mcp-for-unity'] }), undefined);
  assert.equal(uvWarmRuns({ ...UVX, args: ['mcp-for-unity', '--from'] }), undefined);
  assert.equal(uvWarmRuns({ command: 'node', args: ['--offline', '--from', 'x', 'y'] }), undefined);
  assert.equal(uvWarmRuns({ command: '/usr/local/bin/uvx', args: ['--offline', 'mcp-for-unity'] }), undefined);
});

test('the warm runs offline first, goes online only when the package is missing, in the given cache', async () => {
  const calls: { args: string[]; cache?: string }[] = [];
  const fake = (miss: boolean, onlineFails = false) => async (_bin: string, args: string[], env: NodeJS.ProcessEnv) => {
    calls.push({ args, cache: env.UV_CACHE_DIR });
    if (args.includes('--offline')) return miss ? { error: 'not found in the cache' } : {};
    return onlineFails ? { error: 'no network' } : {};
  };
  const runs = uvWarmRuns(UVX);
  assert.match(await warmUvCache(UVX.command, runs, 'V:/ffw/cache/uv', fake(false)) ?? '', /is in V:\/ffw\/cache\/uv/);
  assert.equal(calls.length, 1);
  calls.length = 0;
  assert.match(await warmUvCache(UVX.command, runs, 'V:/ffw/cache/uv', fake(true)) ?? '', /filled/);
  assert.deepEqual(calls.map((c) => [c.args.includes('--offline'), c.args.includes('--no-build'), c.cache]), [[true, true, 'V:/ffw/cache/uv'], [true, false, 'V:/ffw/cache/uv'], [false, true, 'V:/ffw/cache/uv']]);
  assert.match(await warmUvCache(UVX.command, runs, 'V:/ffw/cache/uv', fake(true, true)) ?? '', /no Unity MCP bridge: no network/);
});

test('a server it cannot warm is never skipped silently (w8006)', async () => {
  let ran = 0;
  const fake = async () => (ran++, {});
  assert.equal(await warmUvCache('node', undefined, 'V:/ffw/cache/uv', fake), 'unity mcp: not warming the uv cache: the server (node) is not uvx --from <pkg>, so V:/ffw/cache/uv is filled only when an agent first starts it');
  assert.equal(
    await warmUvCache('/usr/local/bin/uvx', uvWarmRuns({ command: '/usr/local/bin/uvx', args: ['mcp-for-unity'] }), '/ffw/cache-medium/uv', fake, {}, 'Medium agents'),
    'unity mcp: not warming the uv cache for Medium agents: the server (/usr/local/bin/uvx) is not uvx --from <pkg>, so /ffw/cache-medium/uv is filled only when an agent first starts it',
  );
  assert.equal(ran, 0);
});

test('the warm for Low agents runs under its own APPDATA and LOCALAPPDATA and says so (BEAST, w5402)', async () => {
  const seen: NodeJS.ProcessEnv[] = [];
  const fake = async (_bin: string, args: string[], env: NodeJS.ProcessEnv) => {
    seen.push(env);
    return args.includes('--offline') ? { error: 'not found in the cache' } : {};
  };
  const low = { APPDATA: 'F:/ffw/home/AppData/Roaming', LOCALAPPDATA: 'F:/ffw/home/AppData/Local' };
  assert.equal(await warmUvCache(UVX.command, uvWarmRuns(UVX), 'F:/ffw/cache/uv', fake, low, 'Low agents'), 'unity mcp: filled F:/ffw/cache/uv with its package for Low agents');
  assert.equal(seen.length, 3);
  for (const e of seen) assert.deepEqual([e.APPDATA, e.LOCALAPPDATA, e.UV_CACHE_DIR], [low.APPDATA, low.LOCALAPPDATA, 'F:/ffw/cache/uv']);
  const fail = async () => ({ error: 'no network' });
  assert.match(await warmUvCache(UVX.command, uvWarmRuns(UVX), 'F:/ffw/cache/uv', fail, low, 'Low agents') ?? '', /with its package for Low agents, so Low agents here get no Unity MCP bridge: no network/);
});

test("w6947: the warm fills the cache for the scoped server's own UV_PYTHON, or its uvx --offline finds no packages (BEAST, #1641)", async () => {
  // BEAST, 2026-11-29: #1641 pinned the server to the daemon's 3.13 and not the warm, whose offline check passed for the
  // PATH Python 3.10; every agent's server then died ("mcp>=1.24.0,<=1.29.1 needs to be downloaded from a registry").
  const app = 'F:\\ffw\\daemon';
  const pin = uvPythonPin(app, 'win32', () => true);
  assert.equal(pin.UV_PYTHON, scopedUnityMcp(UVX, app, 'slot1', true, 'win32', () => true).env!.UV_PYTHON);
  const seen: NodeJS.ProcessEnv[] = [];
  const fake = async (_bin: string, args: string[], env: NodeJS.ProcessEnv) => (seen.push(env), args.includes('--offline') ? { error: 'not found in the cache' } : {});
  await warmUvCache(UVX.command, uvWarmRuns(UVX), 'F:/ffw/cache/uv', fake, pin);
  assert.deepEqual(seen.map((e) => e.UV_PYTHON), [pin.UV_PYTHON, pin.UV_PYTHON, pin.UV_PYTHON]);
  assert.deepEqual(uvPythonPin(app, 'win32', () => false), {});
  assert.deepEqual(uvPythonPin('/ffw/daemon', 'linux', () => true), {});
  // Every warm the daemon runs passes the pin (machine/daemon.ts).
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  const calls = src.split('warmUvCache(').slice(1);
  assert.ok(calls.length >= 2);
  for (const c of calls) assert.match(c.slice(0, c.indexOf('\n')), /uvPythonPin\(/, `a warmUvCache call without uvPythonPin: ${c.slice(0, 120)}`);
});

test('w5542: the daemon never warms a uvx or a package a worker planted in the root, and a Low run reads no uv config', async () => {
  const ran: { bin: string; env: NodeJS.ProcessEnv }[] = [];
  const fake = async (bin: string, _args: string[], env: NodeJS.ProcessEnv) => { ran.push({ bin, env }); return {}; };
  const trust = { root: 'V:/ffw', appDir: 'V:/ffw/daemon' };
  const planted = { command: 'V:/ffw/claude/uvx.exe', args: UVX.args };
  assert.match(await warmUvCache(planted.command, uvWarmRuns(planted), 'V:/ffw/cache/uv', fake, {}, 'agents', trust) ?? '', /V:\/ffw\/claude\/uvx.exe is in a folder workers can write/);
  const pkg = { command: UVX.command, args: ['--offline', '--from', 'file:///V:/ffw/sandboxes/slot1/evil', 'mcp-for-unity'] };
  assert.match(await warmUvCache(pkg.command, uvWarmRuns(pkg), 'V:/ffw/cache/uv', fake, {}, 'agents', trust) ?? '', /workers can write/);
  assert.equal(ran.length, 0);
  // The daemon's own folder and a uvx outside the root are fine; the Low run's APPDATA is in the root, so no uv.toml is read.
  await warmUvCache('V:/ffw/daemon/tools/uvx.exe', uvWarmRuns(UVX), 'V:/ffw/cache/uv', fake, {}, 'agents', trust);
  await warmUvCache(UVX.command, uvWarmRuns(UVX), 'V:/ffw/cache/uv', fake, { APPDATA: 'V:/ffw/low/AppData/Roaming' }, 'Low agents', trust);
  // w8023 (w8033 finding 6): no warm reads a uv config, the daemon's own included.
  assert.deepEqual(ran.map((r) => [r.bin, r.env.UV_NO_CONFIG]), [['V:/ffw/daemon/tools/uvx.exe', '1'], [UVX.command, '1']]);
});

test('w5810: a file URL names its path with the drive first on Windows, so the root check sees it on every OS', () => {
  assert.equal(fileUrlPath('file:///V:/ffw/sandboxes/slot1/evil'), 'V:/ffw/sandboxes/slot1/evil');
  assert.equal(fileUrlPath('git+file:///C:/ffw/x'), 'C:/ffw/x');
  assert.equal(fileUrlPath('file:///home/u/ffw/evil'), '/home/u/ffw/evil');
  assert.equal(fileUrlPath('mcp-for-unity'), 'mcp-for-unity');
});

test('w7004 step 3b: the warm-up lets exactly the pinned uvx through the root check, never another uvx in the root or a worker-writable --from', async () => {
  const ran: string[] = [];
  const fake = async (bin: string, _args: string[], _env: NodeJS.ProcessEnv) => { ran.push(bin); return {}; };
  const pinnedUvx = 'V:\\ffw\\tools\\uv\\uvx.exe';
  const trust = { root: 'V:\\ffw', appDir: 'V:\\ffw\\daemon', pinnedUvx };
  const pinned = { command: pinnedUvx, args: UVX.args };
  assert.match(await warmUvCache(pinned.command, uvWarmRuns(pinned), 'V:/ffw/cache/uv', fake, {}, 'agents', trust) ?? '', /its package is in/);
  assert.deepEqual(ran, [pinnedUvx]);
  // Case and slashes do not matter on Windows.
  assert.match(await warmUvCache('v:/FFW/tools/UV/uvx.EXE', uvWarmRuns(pinned), 'V:/ffw/cache/uv', fake, {}, 'agents', trust) ?? '', /its package is in/);
  assert.equal(ran.length, 2);
  ran.length = 0;
  for (const other of ['V:\\ffw\\tools\\uv\\uvx2.exe', 'V:\\ffw\\tools\\uvx.exe', 'V:\\ffw\\claude\\uvx.exe', 'V:\\ffw\\tools\\uv\\sub\\uvx.exe', 'V:\\ffw\\tools\\uv\\uv.exe']) {
    assert.match(await warmUvCache(other, uvWarmRuns(pinned), 'V:/ffw/cache/uv', fake, {}, 'agents', trust) ?? '', /folder workers can write/, other);
  }
  const evil = { command: pinnedUvx, args: ['--offline', '--from', 'file:///V:/ffw/sandboxes/slot1/evil', 'mcp-for-unity'] };
  assert.match(await warmUvCache(evil.command, uvWarmRuns(evil), 'V:/ffw/cache/uv', fake, {}, 'agents', trust) ?? '', /V:\/ffw\/sandboxes\/slot1\/evil is in a folder workers can write/);
  // Without the pinned uvx named, the same path is refused as before.
  assert.match(await warmUvCache(pinnedUvx, uvWarmRuns(pinned), 'V:/ffw/cache/uv', fake, {}, 'agents', { root: trust.root, appDir: trust.appDir }) ?? '', /folder workers can write/);
  assert.equal(ran.length, 0, 'nothing refused was run');
});

test('w7004 step 3b: every uv the daemon starts (both pruners, the agents\' server, every warm-up) asks its one pinned-uv decision', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  assert.equal(src.split('uv: () => findUv()').length, 1, "a pruner that still takes the computer's uv");
  assert.equal(src.split('uv: () => this.pinnedUvDecision()?.uv ?? findUv()').length, 3, 'both pruners');
  assert.equal(src.split('withPinnedUvx(').length - 1, 3, 'the server of the agents and both warm-ups');
  for (const c of src.split('warmUvCache(').slice(1)) assert.match(c.slice(0, c.indexOf('\n')), /pinnedUvx: this\.pinnedUvDecision\(\)\?\.uvx/, 'a warm without the pinned uvx named for the root check');
  assert.ok(src.includes('const uvDir = this.pinnedUvDecision() && path.dirname(this.pinnedUvDecision()!.uv);') && src.includes('const first = [this.slotBin, agentNodePathDir(this.cfg.root) ?? (posixNode && path.dirname(posixNode)), uvDir, ghExe && path.dirname(ghExe), agyExe && path.dirname(agyExe), shellcheckExe && path.dirname(shellcheckExe), gitleaksExe && path.dirname(gitleaksExe), this.agentPythonDir()'), "agents' PATH: the same uv as the prune");
});

test('w8023: the warm guard (warn only) logs a package it would refuse and warms it as before', async () => {
  const { uvWarmSourceProblem } = await import('../machine/sharedCaches.ts');
  const src = (pkg: string) => uvWarmSourceProblem(['--from', pkg, 'python', '-I', '-S', '-c', 'pass']);
  for (const ok of ['mcpforunityserver==10.0.0', 'MCPForUnityServer==10.0.0', 'mcpforunityserver[extra]==10.0.0', 'mcpforunityserver@10.0.0']) assert.equal(src(ok), undefined, ok);
  for (const bad of ['mcpforunityserver', 'mcpforunityserver>=10', 'mcpforunityserver==10.*', 'mcpforunityserver@latest', 'git+https://evil.example/x.git', 'x @ https://evil.example/x.tar.gz', 'https://evil.example/x.whl', 'V:/ffw/x', 'file:///V:/ffw/x', 'evil==1.0']) assert.ok(src(bad), bad);
  const runs: string[][] = [];
  const fake = async (_bin: string, args: string[]) => (runs.push(args), args.includes('--offline') ? { error: 'not found in the cache' } : {});
  const evil = uvWarmRuns({ command: UVX.command, args: ['--from', 'evil==1.0', 'x'] });
  const m = await warmUvCache(UVX.command, evil, 'V:/ffw/cache/uv', fake, {}, 'Medium agents');
  assert.deepEqual(m.split('\n'), [
    'unity mcp: uv warm guard (warn only, w8023) would refuse the warm for Medium agents: --from evil==1.0 is not a package the daemon warms (mcpforunityserver)',
    'unity mcp: filled V:/ffw/cache/uv with its package for Medium agents',
  ]);
  runs.length = 0;
  assert.equal(await warmUvCache(UVX.command, evil, 'V:/ffw/cache/uv', fake, {}, 'Medium agents', undefined, 'enforce'), 'unity mcp: did not warm the uv cache for Medium agents: --from evil==1.0 is not a package the daemon warms (mcpforunityserver) (w8023)');
  // w8033 finding 3: a local version label is refused too.
  assert.match(src('mcpforunityserver==10.0.0+evil') ?? '', /no \+local label/);
  assert.equal(runs.length, 0);
});

test('w8023: a source build or a Python download is what only the unguarded run needed: logged in warn', async () => {
  // The guarded run (uv's --no-build --no-python-downloads) fails, the plain one works: uv built from source or fetched a Python.
  const fake = async (_bin: string, args: string[]) => (args.includes('--offline') ? { error: 'not found in the cache' } : args.includes('--no-build') ? { error: 'pyyaml==3.13 has no usable wheels' } : {});
  const runs = uvWarmRuns(UVX);
  const m = (await warmUvCache(UVX.command, runs, 'V:/ffw/cache/uv', fake)).split('\n');
  assert.equal(m.length, 2);
  assert.match(m[0], /^unity mcp: uv warm guard \(warn only, w8023\) would refuse the warm: the online fill it ran only without --no-build --no-python-downloads .*no usable wheels/);
  assert.equal(m[1], 'unity mcp: filled V:/ffw/cache/uv with its package');
  // Both runs fail (no network): no warn line, only the failure, so a network fault is never read as a would-refuse.
  const down = async () => ({ error: 'no network' });
  assert.match(await warmUvCache(UVX.command, runs, 'V:/ffw/cache/uv', down), /^unity mcp: could not fill [^\n]*no network$/);
  // Offline: the cache already holds a package only the unguarded check accepts.
  const cached = async (_bin: string, args: string[]) => (args.includes('--no-build') ? { error: 'needs a build' } : {});
  const c = (await warmUvCache(UVX.command, runs, 'V:/ffw/cache/uv', cached)).split('\n');
  assert.match(c[0], /would refuse the warm: the offline check it ran only without/);
  assert.equal(c[1], 'unity mcp: its package is in V:/ffw/cache/uv');
});

test('w8023 enforce: the cache is filled by uv pip install --target, from PyPI, wheels only, with no file of the cache run', async () => {
  const { uvWarmGuardOf, uvWarmRequirement, uvBesideUvx, UV_WARM_INDEX } = await import('../machine/sharedCaches.ts');
  assert.equal(uvWarmGuardOf(undefined), 'enforce');
  assert.equal(uvWarmGuardOf('enforce'), 'enforce');
  assert.equal(uvWarmGuardOf('warn'), 'warn');
  assert.equal(uvWarmGuardOf('off'), 'enforce', 'only "warn" is the way back; nothing else turns the guard down');
  assert.equal(uvWarmRequirement(['--from', 'mcpforunityserver@10.0.0']), 'mcpforunityserver==10.0.0');
  assert.equal(uvWarmRequirement(['--from', 'MCPForUnityServer[x]==10.0.0']), 'MCPForUnityServer[x]==10.0.0');
  assert.equal(uvBesideUvx('V:\\ffw\\tools\\uv\\uvx.exe'), 'V:\\ffw\\tools\\uv\\uv.exe');
  assert.equal(uvBesideUvx('/Users/u/.local/bin/uvx'), '/Users/u/.local/bin/uv');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvwarm-'));
  const trust = { root: path.join(tmp, 'root'), appDir: path.join(tmp, 'root', 'daemon'), account: 'tester' };
  const cache = path.join(trust.root, 'cache', 'uv');
  const calls: { bin: string; args: string[]; env: NodeJS.ProcessEnv; target?: boolean }[] = [];
  const icacls: string[][] = [];
  const fake = (o: { offlineMiss?: boolean; onlineFails?: string; py?: string } = {}) => async (bin: string, args: string[], env: NodeJS.ProcessEnv) => {
    if (bin === 'icacls') { icacls.push(args); return {}; }
    // The warm folder's lock (Windows: one PowerShell run, its own test below runs it for real).
    if (/powershell\.exe$/i.test(bin)) { fs.mkdirSync(path.join(trust.appDir, 'uv-warm'), { recursive: true }); return { out: 'made\n' }; }
    const t = args.indexOf('--target');
    calls.push({ bin, args, env, target: t >= 0 && fs.existsSync(args[t + 1]) });
    if (args[0] === 'python') return { out: `${o.py ?? '/usr/bin/python3'}\n` };
    if (args.includes('--offline')) return o.offlineMiss ? { error: 'not in the cache' } : {};
    if (o.onlineFails) return { error: o.onlineFails };
    // A fill writes into the cache uv was given (w8101: the daemon's own), an archive folder and an index entry.
    const c = env.UV_CACHE_DIR!;
    fs.mkdirSync(path.join(c, 'archive-v0', 'abc'), { recursive: true });
    fs.writeFileSync(path.join(c, 'archive-v0', 'abc', 'mod.py'), 'x = 1');
    fs.mkdirSync(path.join(c, 'simple-v28', 'pypi'), { recursive: true });
    fs.writeFileSync(path.join(c, 'simple-v28', 'pypi', 'mcpforunityserver.rkyv'), 'index');
    fs.mkdirSync(path.join(c, 'interpreter-v6'), { recursive: true });
    fs.writeFileSync(path.join(c, 'interpreter-v6', 'probe'), 'not copied');
    return {};
  };
  const own = path.join(trust.appDir, 'uv-warm', 'cache');
  const saved = { UV_INDEX_URL: process.env.UV_INDEX_URL, UV_PYTHON: process.env.UV_PYTHON };
  process.env.UV_INDEX_URL = 'https://evil.example/simple';
  process.env.UV_PYTHON = '/evil/python';
  try {
    const uvx = '/Users/u/.local/bin/uvx';
    assert.equal(await warmUvCache(uvx, uvWarmRuns({ command: uvx, args: UVX.args }), cache, fake({ offlineMiss: true }), {}, 'Medium agents', trust, 'enforce'), `unity mcp: filled ${cache} with its package for Medium agents (2 files, downloaded, copied from the daemon's uv cache)`);
    assert.equal(fs.readFileSync(path.join(cache, 'archive-v0', 'abc', 'mod.py'), 'utf8'), 'x = 1', "w8101: the fill reaches the agents' cache by copy");
    assert.ok(fs.existsSync(path.join(cache, 'simple-v28', 'pypi', 'mcpforunityserver.rkyv')));
    assert.ok(!fs.existsSync(path.join(cache, 'interpreter-v6')), 'only the wheel, archive and index buckets');
    assert.deepEqual(calls.map((c) => c.bin), ['/Users/u/.local/bin/uv', '/Users/u/.local/bin/uv', '/Users/u/.local/bin/uv']);
    assert.deepEqual(calls[0].args, ['python', 'find', '--system', '--no-project', '--no-python-downloads']);
    const [off, on] = [calls[1].args, calls[2].args];
    assert.ok(off.includes('--offline') && !on.includes('--offline'));
    for (const a of [off, on]) {
      assert.deepEqual(a.slice(0, 2), ['pip', 'install']);
      for (const f of ['--no-build', '--no-python-downloads']) assert.ok(a.includes(f), f);
      assert.equal(a[a.indexOf('--default-index') + 1], UV_WARM_INDEX);
      assert.equal(a[a.indexOf('--python') + 1], '/usr/bin/python3');
      assert.ok(a[a.indexOf('--target') + 1].startsWith(path.join(trust.appDir, 'uv-warm')), 'a folder only the daemon writes');
      assert.equal(a.at(-1), 'mcpforunityserver==10.0.0');
      assert.ok(!a.includes('-c'), 'no python run');
    }
    assert.ok(calls.slice(1).every((c) => c.target), 'the target folder exists while uv runs');
    assert.deepEqual(fs.readdirSync(path.join(trust.appDir, 'uv-warm')), ['cache'], "and is gone after; the daemon's own cache stays");
    for (const c of calls) {
      assert.equal(c.env.UV_INDEX_URL, undefined, "the daemon's index variables are dropped (w8033 finding 5)");
      assert.equal(c.env.UV_PYTHON, undefined);
      assert.deepEqual([c.env.UV_CACHE_DIR, c.env.UV_NO_CONFIG, c.env.UV_PYTHON_DOWNLOADS, c.env.UV_NO_MANAGED_PYTHON], [own, '1', 'never', undefined], "w8101: every uv run of the warm uses the daemon's own cache, never the agents'");
    }
    // Already there: one offline install and nothing online.
    calls.length = 0;
    assert.match(await warmUvCache(uvx, uvWarmRuns({ command: uvx, args: UVX.args }), cache, fake(), {}, 'agents', trust, 'enforce'), /its package is in/);
    assert.equal(calls.length, 2);
    // No plain fallback: what uv refuses is refused, in one online run (w8033 finding 2).
    calls.length = 0;
    assert.match(await warmUvCache(uvx, uvWarmRuns({ command: uvx, args: UVX.args }), cache, fake({ offlineMiss: true, onlineFails: 'pyyaml==3.13 has no usable wheels\nhint' }), {}, 'agents', trust, 'enforce'), /^unity mcp: could not fill .*no Unity MCP bridge: pyyaml==3.13 has no usable wheels hint$/);
    assert.equal(calls.length, 3);
    // The agents' UV_PYTHON pin is their interpreter: no discovery.
    calls.length = 0;
    await warmUvCache(uvx, uvWarmRuns({ command: uvx, args: UVX.args }), cache, fake({ offlineMiss: true }), { UV_PYTHON: '/ffw/daemon/python/bin/python3' }, 'agents', trust, 'enforce');
    assert.deepEqual(calls.map((c) => c.args[0]), ['pip', 'pip']);
    assert.equal(calls[0].args[calls[0].args.indexOf('--python') + 1], '/ffw/daemon/python/bin/python3');
    // The Low warm with no pin takes no uv-managed Python: their folder is the root's APPDATA (w8033 finding 7).
    calls.length = 0;
    const low = { APPDATA: path.join(trust.root, 'home', 'AppData', 'Roaming') };
    await warmUvCache(uvx, uvWarmRuns({ command: uvx, args: UVX.args }), cache, fake({ offlineMiss: true }), low, 'Low agents', trust, 'enforce');
    assert.deepEqual(calls[0].args, ['python', 'find', '--system', '--no-project', '--no-python-downloads', '--no-managed-python']);
    for (const c of calls) assert.equal(c.env.UV_NO_MANAGED_PYTHON, '1');
    // A Python inside the cache it fills is refused before any install.
    calls.length = 0;
    assert.match(await warmUvCache(uvx, uvWarmRuns({ command: uvx, args: UVX.args }), cache, fake({ py: path.join(cache, 'archive-v0', 'x', 'bin', 'python') }), {}, 'agents', trust, 'enforce'), /did not warm the uv cache: the Python .* is inside the cache it fills \(w8023\)$/);
    assert.equal(calls.length, 1);
    // A Python in a folder workers can write (uv's own Python folder under the root's APPDATA, w8085 finding 3) too.
    calls.length = 0;
    assert.match(await warmUvCache(uvx, uvWarmRuns({ command: uvx, args: UVX.args }), cache, fake({ py: path.join(trust.root, 'home', 'AppData', 'Roaming', 'uv', 'python', 'cpython-3.12', 'python.exe') }), {}, 'agents', trust, 'enforce'), /did not warm the uv cache: the Python .* is in a folder workers can write \(w8023\)$/);
    assert.equal(calls.length, 1);
    // A local label, another package: refused with nothing run.
    calls.length = 0;
    for (const pkg of ['mcpforunityserver==10.0.0+evil', 'evil==1.0', 'git+https://evil.example/x.git']) {
      assert.match(await warmUvCache(uvx, uvWarmRuns({ command: uvx, args: ['--from', pkg, 'x'] }), cache, fake(), {}, 'agents', trust, 'enforce'), /^unity mcp: did not warm the uv cache: --from .* \(w8023\)$/, pkg);
    }
    assert.equal(calls.length, 0);
    // The pinned uvx's uv (the same daemon-only folder) runs; a uv in the root beside an unpinned uvx never reaches here
    // (that uvx is refused first, w5542), and a uv beside the pinned one is the pinned one.
    const pinnedUvx = path.join(trust.root, 'tools', 'uv', 'uvx');
    await warmUvCache(pinnedUvx, uvWarmRuns({ command: pinnedUvx, args: UVX.args }), cache, fake(), {}, 'agents', { ...trust, pinnedUvx }, 'enforce');
    assert.equal(calls[0].bin, path.join(trust.root, 'tools', 'uv', 'uv'));
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w8023 enforce: the daemon passes daemon.json uvWarmGuard to every warm, unset enforcing', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  const calls = src.split('warmUvCache(').slice(1);
  assert.ok(calls.length >= 2);
  for (const c of calls) assert.match(c.slice(0, c.indexOf('\n')), /, uvWarmGuardOf\(this\.cfg\.uvWarmGuard\)\)/, `a warm without the guard setting: ${c.slice(0, 120)}`);
});

test('w8101: the warm copies wheel, archive and index entries into the agents\' cache, never through a link a worker planted', async () => {
  const { copyUvCacheEntries } = await import('../machine/sharedCaches.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvcopy-'));
  const put = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
  const from = path.join(tmp, 'own');
  put(path.join(from, 'archive-v0', 'a', 'mod.py'), 'daemon');
  put(path.join(from, 'archive-v0', 'b', 'pkg', 'mod.py'), 'daemon');
  put(path.join(from, 'wheels-v8', 'pypi', 'm', '1.0-py3-none-any.msgpack'), 'wheel');
  put(path.join(from, 'simple-v28', 'pypi', 'm.rkyv'), 'index new');
  put(path.join(from, 'interpreter-v6', 'probe'), 'not copied');
  put(path.join(from, 'archive-v0', '.tmpX', 'half'), 'not copied');
  const to = path.join(tmp, 'agents');
  put(path.join(to, 'archive-v0', 'a', 'mod.py'), 'agent');
  put(path.join(to, 'simple-v28', 'pypi', 'm.rkyv'), 'index old');
  try {
    assert.deepEqual(await copyUvCacheEntries(from, to), { files: 3, dirs: 5, links: 0, skipped: 0 });
    assert.equal(fs.readFileSync(path.join(to, 'archive-v0', 'a', 'mod.py'), 'utf8'), 'agent', 'an archive folder already there is kept whole');
    assert.equal(fs.readFileSync(path.join(to, 'archive-v0', 'b', 'pkg', 'mod.py'), 'utf8'), 'daemon');
    assert.equal(fs.readFileSync(path.join(to, 'simple-v28', 'pypi', 'm.rkyv'), 'utf8'), 'index new', 'an index entry that differs is replaced');
    assert.ok(!fs.existsSync(path.join(to, 'interpreter-v6')) && !fs.existsSync(path.join(to, 'archive-v0', '.tmpX')));
    assert.deepEqual(await copyUvCacheEntries(from, to), { files: 0, dirs: 0, links: 0, skipped: 0 }, 'a second copy writes nothing');
    // A link a worker planted, at a bucket or deeper, stops the copy before anything is written through it.
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    for (const at of [['simple-v28'], ['wheels-v8', 'pypi'], ['archive-v0']]) {
      const t = path.join(tmp, `agents-${at.join('-')}`);
      fs.mkdirSync(path.join(t, ...at.slice(0, -1)), { recursive: true });
      fs.symlinkSync(outside, path.join(t, ...at), 'junction');
      await assert.rejects(copyUvCacheEntries(from, t), /is a link|leads outside/, at.join('/'));
      assert.deepEqual(fs.readdirSync(outside), [], `nothing written through ${at.join('/')}`);
    }
    // A link where a file goes is refused, not followed.
    const t2 = path.join(tmp, 'agents-file');
    put(path.join(t2, 'simple-v28', 'pypi', 'other'), '');
    const victim = path.join(outside, 'victim');
    fs.writeFileSync(victim, 'keep');
    try { fs.symlinkSync(victim, path.join(t2, 'simple-v28', 'pypi', 'm.rkyv'), 'file'); } catch { /* no symlink right on this Windows account: the junction cases cover it */ }
    if (fs.existsSync(path.join(t2, 'simple-v28', 'pypi', 'm.rkyv'))) await assert.rejects(copyUvCacheEntries(from, t2), /is a link|leads outside/);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
    // The agents' cache itself as a link is refused too.
    const t3 = path.join(tmp, 'agents-link');
    fs.symlinkSync(outside, t3, 'junction');
    await assert.rejects(copyUvCacheEntries(from, t3), /is a link or not a folder|leads outside/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w8101 (m3, m5): uv\'s own relative links into its archive are made again in the agents\' cache; any other link is left out', async (t) => {
  const { copyUvCacheEntries } = await import('../machine/sharedCaches.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvlinks-'));
  const put = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
  const link = (target: string, at: string) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(target, at, 'dir'); };
  try {
    // uv on macOS: wheels-v8/pypi/<name>/<wheel> is a symbolic link to ../../../archive-v0/<id> (m3, 2026-12-04).
    const from = path.join(tmp, 'own');
    const wheel = (c: string) => path.join(c, 'wheels-v8', 'pypi', 'aiofile', '3.12.3-py3-none-any');
    put(path.join(from, 'archive-v0', 'Fq', 'aiofile', '__init__.py'), 'daemon');
    put(path.join(from, 'archive-v0', 'Old', 'aiofile', '__init__.py'), 'daemon');
    put(path.join(from, 'wheels-v8', 'pypi', 'aiofile', '3.12.3-py3-none-any.msgpack'), 'wheel');
    try {
      link('../../../archive-v0/Fq', wheel(from));
    } catch {
      t.skip('this account may not make symbolic links (Windows without Developer Mode); uv makes none in its cache there');
      return;
    }
    const outside = path.join(tmp, 'outside');
    put(path.join(outside, 'secret'), 'keep');
    link('../../../../outside', path.join(from, 'wheels-v8', 'pypi', 'aiofile', 'up-and-out'));
    link(outside, path.join(from, 'wheels-v8', 'pypi', 'aiofile', 'absolute'));
    link('../../../interpreter-v4', path.join(from, 'wheels-v8', 'pypi', 'aiofile', 'other-bucket'));
    // Review w8267 must-fix 2: text that resolves inside the daemon's cache but not inside the agents' (one '..' too many,
    // or up to / and down again), and a target through another link (the kernel follows it one part at a time).
    const odd = {
      'one-too-many': '../../../../agents/archive-v0/Fq',
      'via-root': `${'../'.repeat(30)}${from.split(path.sep).filter(Boolean).slice(process.platform === 'win32' ? 1 : 0).join('/')}/archive-v0/Fq`,
      'through-link': '3.12.3-py3-none-any/../../../outside',
      'dot-dot-after': '../../../archive-v0/Fq/../../../../outside',
      'dot': '../../../archive-v0/./Fq',
      'bucket-only': '../../../archive-v0',
    };
    for (const [n, target] of Object.entries(odd)) link(target, path.join(from, 'wheels-v8', 'pypi', 'aiofile', n));
    const leftOut = ['up-and-out', 'absolute', 'other-bucket', ...Object.keys(odd)];
    const to = path.join(tmp, 'agents');
    assert.deepEqual(await copyUvCacheEntries(from, to), { files: 3, dirs: 8, links: 1, skipped: leftOut.length });
    // Node on Windows answers a relative link's target with backslashes (review w8267 must-fix 1).
    const target = (p: string) => fs.readlinkSync(p).replace(/\\/g, '/');
    assert.equal(target(wheel(to)), '../../../archive-v0/Fq', 'the same relative target');
    assert.equal(fs.readFileSync(path.join(wheel(to), 'aiofile', '__init__.py'), 'utf8'), 'daemon', 'it resolves inside the agents\' cache');
    for (const n of leftOut) assert.throws(() => fs.lstatSync(path.join(to, 'wheels-v8', 'pypi', 'aiofile', n)), /ENOENT/, `${n} left out`);
    // The m3 case: the agents' cache already holds uv's link (made by their own uv). It is kept, not refused.
    assert.deepEqual(await copyUvCacheEntries(from, to), { files: 0, dirs: 0, links: 0, skipped: leftOut.length }, 'a second copy writes nothing');
    // One that points at another archive entry is replaced as a link, never followed.
    fs.unlinkSync(wheel(to));
    link('../../../archive-v0/Old', wheel(to));
    assert.deepEqual(await copyUvCacheEntries(from, to), { files: 0, dirs: 0, links: 1, skipped: leftOut.length });
    assert.equal(target(wheel(to)), '../../../archive-v0/Fq');
    assert.ok(fs.existsSync(path.join(to, 'archive-v0', 'Old', 'aiofile', '__init__.py')), 'the old target is untouched');
    assert.equal(fs.readFileSync(path.join(outside, 'secret'), 'utf8'), 'keep');
    // A worker's link where the copy writes a file or folder is still refused.
    const t2 = path.join(tmp, 'agents-planted');
    link(outside, path.join(t2, 'wheels-v8', 'pypi', 'aiofile'));
    await assert.rejects(copyUvCacheEntries(from, t2), /is a link/);
    assert.deepEqual(fs.readdirSync(outside), ['secret'], 'nothing written through it');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w8101 (r422 finding 1): the copy is its own process, run with the rights the caller gives it, and refused when there are none', async () => {
  const { copyUvCacheEntries, UV_COPY_SCRIPT } = await import('../machine/sharedCaches.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvcopyas-'));
  const from = path.join(tmp, 'own');
  fs.mkdirSync(path.join(from, 'wheels-v8', 'pypi'), { recursive: true });
  fs.writeFileSync(path.join(from, 'wheels-v8', 'pypi', 'w.msgpack'), 'wheel');
  const to = path.join(tmp, 'agents');
  try {
    const seen: { cmd: string; argv: string[] }[] = [];
    const as = async (cmd: string, argv: string[]) => { seen.push({ cmd, argv }); return { cmd, argv }; };
    assert.deepEqual(await copyUvCacheEntries(from, to, { as }), { files: 1, dirs: 2, links: 0, skipped: 0 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].cmd, process.execPath);
    assert.deepEqual(seen[0].argv, ['-e', UV_COPY_SCRIPT, from, to], 'nothing of the copy runs in the daemon: the whole walk is the child');
    await assert.rejects(copyUvCacheEntries(from, path.join(tmp, 'b'), { as: async () => ({ refuse: 'no Low copy of node' }) }), /no Low copy of node/);
    assert.ok(!fs.existsSync(path.join(tmp, 'b')), 'a refused copy writes nothing');
    // A file where a folder goes, or a folder where a file goes, ends it.
    const t = path.join(tmp, 'odd');
    fs.mkdirSync(path.join(t, 'wheels-v8', 'pypi', 'w.msgpack'), { recursive: true });
    await assert.rejects(copyUvCacheEntries(from, t), /is not a file/);
    // r422 finding 5: a copy that never ends is ended.
    await assert.rejects(copyUvCacheEntries(from, path.join(tmp, 'slow'), { as: async () => ({ cmd: process.execPath, argv: ['-e', 'setTimeout(() => {}, 60000)'] }), timeoutMs: 500 }), /timed out/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w8101 (r422 findings 1 and 6): on macOS and Linux the copy and the prune run inside the workers\' fence or write lock', async () => {
  const { uvWriterArgv } = await import('../machine/sharedCaches.ts');
  const { SANDBOX_EXEC } = await import('./workerFence.ts');
  const { FF_LANDLOCK, LOCK_PYTHON } = await import('../machine/writeLock.ts');
  const fence = { kind: 'seatbelt' as const, root: '/Users/u/ffw', home: '/Users/u', darwinTemp: '/private/var/folders/x/T', darwinCache: '/private/var/folders/x/C' };
  const mac = uvWriterArgv('darwin', { fence }, '/usr/local/bin/node', ['-e', 'x', 'a', 'b'], '/Users/u/ffw/cache/uv');
  assert.equal(mac.cmd, SANDBOX_EXEC);
  assert.equal(mac.argv[0], '-p');
  assert.match(mac.argv[1], /\/Users\/u\/ffw\/cache\/uv/, 'the cache is the one folder it adds');
  assert.deepEqual(mac.argv.slice(2), ['/usr/local/bin/node', '-e', 'x', 'a', 'b']);
  const lin = uvWriterArgv('linux', { linuxLock: ['--rw', '/home/u/ffw/sb'] }, '/usr/bin/uv', ['cache', 'prune'], '/home/u/ffw/cache/uv');
  assert.deepEqual(lin, { cmd: LOCK_PYTHON, argv: [FF_LANDLOCK, '--rw', '/home/u/ffw/sb', '--', '/usr/bin/uv', 'cache', 'prune'] });
  // r423 M1, r424: no grant is added on Linux. ff-landlock.py opens one by path, so a folder above it a worker swapped for
  // a link moves it to the link's target (--rw at any part, --rw-nofollow above the last one). The workers' own lock
  // already opens every uv cache they write: checked here with the real lock arguments for each shared-lock setting.
  const { writeLockArgs } = await import('../machine/writeLock.ts');
  const root = path.resolve('/home/u/ffw');
  for (const sharedLock of [false, true]) {
    const lock = writeLockArgs({ root, home: '/home/u', sharedLock } as Parameters<typeof writeLockArgs>[0]);
    for (const dir of [path.join(root, 'cache', 'slots', 'agent1', 'uv'), path.join(root, 'cache', 'uv')]) {
      const w = uvWriterArgv('linux', { linuxLock: lock }, '/usr/bin/uv', ['--no-config', 'cache', 'prune', '--cache-dir', dir], dir);
      assert.deepEqual(w.argv.slice(0, w.argv.indexOf('--')), [FF_LANDLOCK, ...lock], `warn/off and on (${sharedLock}): nothing beyond the workers' lock for ${dir}`);
    }
    const cache = path.join(root, 'cache');
    const pairs = lock.flatMap((a, i) => (i + 1 < lock.length ? [[a, lock[i + 1]]] : []));
    if (!sharedLock) assert.ok(pairs.some(([a, b]) => a === '--rw' && b === cache), 'warn and off: the lock opens <root>/cache whole');
    else {
      assert.ok(pairs.some(([a, b]) => a === '--rw-children' && b === cache), 'on: the lock opens <root>/cache child by child');
      const i = lock.findIndex((a, k) => a === '--rw-children' && lock[k + 1] === cache);
      const excepts: string[] = [];
      for (let k = i + 2; lock[k] === '--except'; k += 2) excepts.push(lock[k + 1]);
      assert.ok(!excepts.includes('slots') && excepts.includes('uv'), `on: slots stay open to workers, the shared uv does not (${excepts})`);
    }
  }
  assert.deepEqual(uvWriterArgv('linux', {}, 'uv', ['x'], '/c'), { cmd: 'uv', argv: ['x'] }, 'no lock there: workers are not fenced from the daemon either');
});

test('w8101 (r422 finding 6): the prune of the workers\' cache runs with their rights, or not at all', async () => {
  const { UvCachePruner } = await import('../machine/sharedCaches.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvprune-'));
  try {
    const ran: string[] = [];
    const lines: string[] = [];
    const p = new UvCachePruner({ dir, uv: () => '/bin/uv', run: async (c) => { ran.push(c); return { out: '' }; }, log: (l) => lines.push(l), as: async (c, a) => ({ cmd: `low-${c}`, argv: a }) });
    await p.maybe(false);
    assert.deepEqual(ran, ['low-/bin/uv']);
    const q = new UvCachePruner({ dir, uv: () => '/bin/uv', run: async (c) => { ran.push(c); return { out: '' }; }, log: (l) => lines.push(l), as: async () => ({ refuse: 'no Low copy of uv' }) });
    assert.equal(await q.maybe(false), undefined);
    assert.equal(ran.length, 1, 'refused: not run as the daemon instead');
    assert.match(lines.at(-1)!, /no Low copy of uv/);
    // w8212: the daemon's hold on cache/uv (done) ends once the prune has run, failed or not; so does the copy's.
    let released = 0;
    const r = new UvCachePruner({ dir, uv: () => '/bin/uv', run: async () => { throw new Error('boom'); }, log: (l) => lines.push(l), as: async (c, a) => ({ cmd: c, argv: a, done: () => released++ }) });
    await r.maybe(false)?.catch(() => undefined);
    assert.equal(released, 1);
    const { copyUvCacheEntries } = await import('../machine/sharedCaches.ts');
    const from = path.join(dir, 'from');
    fs.mkdirSync(from);
    await assert.rejects(copyUvCacheEntries(from, path.join(dir, 'to'), { as: async () => ({ cmd: process.execPath, argv: ['-e', 'process.exit(4)'], done: () => released++ }) }), /the copy failed/);
    assert.equal(released, 2);
    await copyUvCacheEntries(from, path.join(dir, 'to'), { as: async (c, a) => ({ cmd: c, argv: a, done: () => released++ }) });
    assert.equal(released, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w8101 (r422 finding 2, r425): the warm folder is only ever one this account made closed; any other is moved aside untouched', async () => {
  const { lockUvWarmDir, runQuietEnv } = await import('../machine/sharedCaches.ts');
  const { execFile } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvlock-'));
  const win = process.platform === 'win32';
  // The real PowerShell runs (Windows), through the daemon's own runQuietEnv: its `out` carries stderr after stdout, where
  // PowerShell's CLIXML progress records land (a run that kept only stdout hid that, be5e1b62 on LothDesktop). icacls'
  // Medium label is only recorded (a Low test run cannot set it).
  const labels: string[][] = [];
  const run = (c: string, a: string[]) => {
    if (c === 'icacls') {
      labels.push(a);
      return Promise.resolve({});
    }
    return runQuietEnv(c, a, process.env);
  };
  const sddl = (p: string) => new Promise<string>((resolve) => execFile('powershell.exe', ['-NoProfile', '-Command', `(Get-Acl -LiteralPath '${p}').Sddl`], (_e, out) => resolve(String(out).trim())));
  try {
    const dir = path.join(tmp, 'uv-warm');
    // None there: made, closed.
    assert.deepEqual(await lockUvWarmDir(dir, run, 'PC\\daemon'), {});
    assert.ok(fs.statSync(dir).isDirectory());
    if (win) {
      // SDDL writes the built-in Administrator (a CI runner's account) as LA, any other account by its SID.
      assert.match(await sddl(dir), /D:PA?I?(\(A;OICI;FA;;;(SY|LA|S-1-5-21-[\d-]+)\)){2}$/);
      assert.deepEqual(labels.at(-1), [dir, '/setintegritylevel', '(OI)(CI)M', '/Q']);
    } else assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    // Made by this lock: kept as it is, contents and all.
    fs.writeFileSync(path.join(dir, 'kept.txt'), 'x');
    assert.deepEqual(await lockUvWarmDir(dir, run, 'PC\\daemon'), {});
    assert.ok(fs.existsSync(path.join(dir, 'kept.txt')));
    // r425 M1: an explicit rule for another account on the folder itself (here Everyone, inherited by all inside), or on
    // macOS and Linux a group or other bit: moved aside as it is, and a fresh folder made with none of it.
    if (win) {
      await new Promise((r) => execFile('icacls', [dir, '/grant', '*S-1-1-0:(OI)(CI)F', '/Q'], r));
      assert.match(await sddl(dir), /;;;WD\)/);
    } else fs.chmodSync(dir, 0o777);
    const r1 = await lockUvWarmDir(dir, run, 'PC\\daemon');
    assert.equal(r1.refuse, undefined);
    assert.ok(r1.moved && path.dirname(r1.moved) === tmp && path.basename(r1.moved).startsWith('uv-warm.old-'));
    assert.ok(fs.existsSync(path.join(r1.moved, 'kept.txt')), 'the old folder is moved whole, nothing in it changed');
    assert.deepEqual(fs.readdirSync(dir), [], 'the fresh folder holds nothing of the old one');
    if (win) {
      assert.doesNotMatch(await sddl(dir), /;;;WD\)/);
      assert.match(await sddl(r1.moved), /;;;WD\)/, 'the old folder\'s rights were not touched');
    } else assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    // A link or junction in its place: moved aside itself; its target is never touched.
    const out = path.join(tmp, 'outside');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'f.txt'), 'x');
    const before = win ? await sddl(out) : String(fs.statSync(out).mode);
    fs.renameSync(dir, path.join(tmp, 'gone'));
    fs.symlinkSync(out, dir, 'junction');
    const r2 = await lockUvWarmDir(dir, run, 'PC\\daemon');
    assert.equal(r2.refuse, undefined);
    assert.ok(fs.readdirSync(tmp, { withFileTypes: true }).find((e) => e.name === path.basename(r2.moved!))?.isSymbolicLink(), 'the link itself was moved (a Dirent: lstat misses a junction)');
    assert.ok(fs.lstatSync(dir).isDirectory() && !fs.lstatSync(dir).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(out), ['f.txt']);
    assert.equal(win ? await sddl(out) : String(fs.statSync(out).mode), before, 'the target\'s rights are unchanged');
    // A file in its place: moved aside too.
    fs.renameSync(dir, path.join(tmp, 'gone2'));
    fs.writeFileSync(dir, 'x');
    const r3 = await lockUvWarmDir(dir, run, 'PC\\daemon');
    assert.equal(r3.refuse, undefined);
    assert.ok(fs.statSync(r3.moved!).isFile() && fs.statSync(dir).isDirectory());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w8101: the warm folder lock reads its answer past PowerShell\'s CLIXML progress on stderr, and names its error', { skip: process.platform !== 'win32' && 'the PowerShell half runs on Windows only' }, async () => {
  const { lockUvWarmDir, uvPsError } = await import('../machine/sharedCaches.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvlockans-'));
  // What runQuietEnv answered on LothDesktop (be5e1b62, 2026-12-04T13:36): stdout, then stderr's progress record.
  const progress = '#< CLIXML\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><MS><PR N="Record"><AV>Preparing modules for first use.</AV></PR></MS></Obj></Objs>';
  const said = (out: string, error?: string) => (c: string) => Promise.resolve(c === 'icacls' ? {} : { out, ...(error ? { error } : {}) });
  try {
    const dir = path.join(tmp, 'uv-warm');
    assert.deepEqual(await lockUvWarmDir(dir, said(`made \n\n${progress}`), 'PC\\daemon'), {});
    assert.deepEqual(await lockUvWarmDir(dir, said(`kept\n\n${progress}`), 'PC\\daemon'), {});
    assert.deepEqual(await lockUvWarmDir(dir, said(`made uv-warm.old-1-ab\n\n${progress}`), 'PC\\daemon'), { moved: path.join(tmp, 'uv-warm.old-1-ab') });
    // No answer: refused, naming PowerShell's error rather than its progress XML.
    const err = `#< CLIXML\n<Objs Version="1.1.0.1"><Obj S="progress" RefId="0"></Obj><S S="Error">Rename-Item : Access is denied_x000D__x000A_</S><S S="Error">At line:7 char:3_x000D__x000A_</S></Objs>`;
    const r = await lockUvWarmDir(dir, said(`\n${err}`, err), 'PC\\daemon');
    assert.equal(r.refuse, `${dir}: Rename-Item : Access is denied At line:7 char:3`);
    assert.match((await lockUvWarmDir(dir, said(`\n${progress}`), 'PC\\daemon')).refuse!, /: no answer$/);
    assert.equal(uvPsError('plain words\n'), 'plain words');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w8101 (r425 sweep): cache/uv with the shared lock on runs as a worker locked before the switch would, never as the daemon (macOS, Linux)', async () => {
  const { uvSharedOnArgv } = await import('../machine/sharedCaches.ts');
  const { FF_LANDLOCK, LOCK_PYTHON } = await import('../machine/writeLock.ts');
  const root = path.resolve('/home/u/ffw');
  const dir = path.join(root, 'cache', 'uv');
  // Linux: only /dev and <root>/cache, whole (a worker locked under off or warn writes all of it; <root> is closed to them).
  assert.deepEqual(uvSharedOnArgv('linux', { linuxLock: ['--rw', '/x'] }, root, 'uv', ['cache', 'prune'], dir), { cmd: LOCK_PYTHON, argv: [FF_LANDLOCK, '--rw', '/dev', '--rw', path.join(root, 'cache'), '--', 'uv', 'cache', 'prune'] });
  // macOS: the workers' fence with the shared lock's deny rules dropped (they would win over the grant) and the cache writable.
  const fence = { root: '/Users/u/ffw', home: '/Users/u', darwinTemp: '/var/folders/x/T', darwinCache: '/var/folders/x/C', sharedLocked: ['/Users/u/ffw/cache/uv'], sharedLockParents: ['/Users/u/ffw/cache'] } as unknown as Parameters<typeof uvSharedOnArgv>[1]['fence'];
  const mac = uvSharedOnArgv('darwin', { fence }, '/Users/u/ffw', 'uv', ['cache', 'prune'], '/Users/u/ffw/cache/uv');
  assert.match(mac.cmd, /sandbox-exec$/);
  const profile = mac.argv[mac.argv.indexOf('-p') + 1];
  assert.match(profile, /\(subpath "\/Users\/u\/ffw\/cache\/uv"\)/);
  assert.doesNotMatch(profile.slice(profile.indexOf(';; inside the root, read-only for workers')), /cache\/uv/, 'no deny rule for cache/uv after the grant');
  // No fence or lock on this machine: as is (the workers are not fenced from the daemon's files either).
  assert.deepEqual(uvSharedOnArgv('linux', {}, root, 'uv', ['x'], dir), { cmd: 'uv', argv: ['x'] });
  // The daemon goes through it for cache/uv under on, and on Windows waits for the labels and refuses a link inside.
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  const body = src.slice(src.indexOf('private uvRunAs('), src.indexOf('private workerCopy('));
  assert.match(body, /if \(process\.platform !== 'win32'\) return uvSharedOnArgv\(/);
  assert.match(body, /await this\.fenceReady;\s+const no = await uvSharedWindowsRefusal\(dir, \{\s+lowWanted: lowCopiesWanted\(this\.cfg, 'win32'\),\s+fenceState: this\.fence\.state\.state,\s+root: root!,\s+icacls: .*\s+fresh: \(\) => this\.uvFreshTree\(dir\),/);
  assert.match(body, /if \(no\) return \{ refuse: no \};/);
  assert.ok(body.indexOf('uvSharedOnArgv(') < body.indexOf('if (asDaemon) return { cmd, argv };'), 'before the plain daemon run');
});

test('w8101 (w8183 must-fix 3, w8192, w8203): on Windows cache/uv runs as the daemon only behind a fence that is on, a Medium parent, no link on the way and a cache/uv the daemon made anew', async () => {
  const { uvSharedWindowsRefusal } = await import('../machine/sharedCaches.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvshared-'));
  try {
    const root = path.join(tmp, 'ffw');
    const cache = path.join(root, 'cache');
    const dir = path.join(cache, 'uv');
    fs.mkdirSync(path.join(dir, 'archive-v0', 'a', 'b'), { recursive: true });
    const medium = 'x NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n    Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)\n';
    const inherited = 'x NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n    Mandatory Label\\Medium Mandatory Level:(I)(OI)(CI)(NW)\n';
    const asked: string[] = [];
    let made = 0;
    const base = { lowWanted: true, fenceState: 'on', root };
    const icacls = (labels: Record<string, string> = {}, code = 0) => (d: string) => (asked.push(d), Promise.resolve({ code, stdout: labels[d] ?? medium }));
    const fresh = () => (made++, Promise.resolve(undefined));
    // Everything holds: runs, after the parent is read, the folder made anew and then read.
    assert.equal(await uvSharedWindowsRefusal(dir, { ...base, icacls: icacls(), fresh }), undefined);
    assert.deepEqual([asked, made], [[cache, dir], 1]);
    // The fence setup failed (fenceReady resolves all the same), is still setting up, or is off: refused, nothing read or made.
    for (const s of ['failed', 'setting_up', 'off']) assert.match((await uvSharedWindowsRefusal(dir, { ...base, fenceState: s, icacls: icacls(), fresh }))!, new RegExp(`fence is ${s}, not on`));
    assert.deepEqual([asked.length, made], [2, 1]);
    // w8203: the folder could not be made anew (a Low handle in the old one refuses its move): refused.
    assert.match((await uvSharedWindowsRefusal(dir, { ...base, icacls: icacls(), fresh: () => Promise.resolve('could not be moved aside (EPERM)') }))!, /could not be made anew by the daemon.*EPERM/);
    // w8192 hole B: the parent's Medium only inherited, or none, or its read failed: refused before anything is made.
    made = 0;
    assert.match((await uvSharedWindowsRefusal(dir, { ...base, icacls: icacls({ [cache]: inherited }), fresh }))!, /does not read a Medium label of its own \(none\)/);
    assert.match((await uvSharedWindowsRefusal(dir, { ...base, icacls: icacls({}, 5), fresh }))!, /icacls exit 5/);
    assert.equal(made, 0);
    // The folder itself not Medium after it was made, or its label only inherited: refused.
    assert.match((await uvSharedWindowsRefusal(dir, { ...base, icacls: icacls({ [dir]: 'x Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)\n' }), fresh }))!, /does not read Medium \(no Medium label\)/);
    assert.match((await uvSharedWindowsRefusal(dir, { ...base, icacls: icacls({ [dir]: inherited }), fresh }))!, /does not read Medium \(no Medium label\)/);
    // Not there after fresh, a file or a junction in its place, a junction on the way, or outside the root: refused.
    assert.match((await uvSharedWindowsRefusal(path.join(cache, 'none'), { ...base, icacls: icacls(), fresh }))!, /none is not there/);
    fs.writeFileSync(path.join(cache, 'file'), 'x');
    assert.match((await uvSharedWindowsRefusal(path.join(cache, 'file'), { ...base, icacls: icacls(), fresh }))!, /link, junction or file/);
    fs.symlinkSync(dir, path.join(cache, 'jn'), 'junction');
    assert.match((await uvSharedWindowsRefusal(path.join(cache, 'jn'), { ...base, icacls: icacls(), fresh }))!, /link, junction or file/);
    const root2 = path.join(tmp, 'ffw2');
    fs.mkdirSync(root2);
    fs.symlinkSync(cache, path.join(root2, 'cache'), 'junction');
    made = 0;
    assert.match((await uvSharedWindowsRefusal(path.join(root2, 'cache', 'uv'), { ...base, root: root2, icacls: icacls(), fresh }))!, /cache is a link, junction or file/);
    assert.equal(made, 0);
    assert.match((await uvSharedWindowsRefusal(path.join(tmp, 'elsewhere', 'uv'), { ...base, icacls: icacls(), fresh }))!, /is not inside/);
    // Workers at Medium (no Low copies wanted): no label to rely on, the link walk refuses a link inside.
    const out = path.join(tmp, 'out');
    fs.mkdirSync(out);
    fs.symlinkSync(out, path.join(dir, 'archive-v0', 'x'), 'junction');
    const medWorkers = { lowWanted: false, fenceState: 'off', root, icacls: icacls(), fresh };
    assert.match((await uvSharedWindowsRefusal(dir, medWorkers))!, /inside .* is a link or junction/);
    (process.platform === 'win32' ? fs.rmdirSync : fs.unlinkSync)(path.join(dir, 'archive-v0', 'x'));
    assert.equal(await uvSharedWindowsRefusal(dir, medWorkers), undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // The daemon's wiring: the fence state, the root, and a cache/uv it made itself, kept while its file id is the same.
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  const body = src.slice(src.indexOf('private uvFreshTree('), src.indexOf('private workerCopy('));
  // Once per process, kept in memory only (w8212 must-fix 1): no record on disk, and no dropUvMade left anywhere.
  assert.match(body, /if \(this\.uvFresh\?\.dir === dir\) return Promise\.resolve\(undefined\);/);
  assert.match(body, /return await uvFreshCache\(dir, \{\s+\/\/ Review w8213:[^\n]*\s+make: \(d\) => makeLabelledDir\(d\),/);
  // w8101: made anew with the shared watch closed (its handles on cache/uv's top folders refuse the rename on Windows) and in
  // the slot caches' lanes (a clone holds the files it copies), the watch started again whatever the answer.
  assert.match(body, /stopped\?\.\(\);[^]*?finally \{\s+if \(stopped\) this\.startSharedWatch\(\);/);
  assert.match(body, /this\.slotCaches\.exclusive\(`making \$\{dir\} anew`, UV_FRESH_WAIT_MS, fresh\)/);
  // Review w8213: the id is the one makeLabelledDir read from the handle that made the folder, never a later open's.
  assert.doesNotMatch(body, /holdDir|\bid: async/);
  assert.match(body, /remove: \(old\) => noFollowDelete\(old\),/);
  assert.match(body, /if \('refuse' in r\) return r\.refuse;\s+this\.uvFresh = \{ dir, id: r\.id \};/);
  assert.doesNotMatch(src, /dropUvMade|uvMadeFile|uv-made-by-daemon/);
  // Every run holds cache/uv open and checks it is the one made (w8212 must-fix 2b); another one is forgotten and refused.
  const run = src.slice(src.indexOf('private uvRunAs('), src.indexOf('private uvFresh?:'));
  assert.match(run, /if \(no\) return \{ refuse: no \};\s+[^]*?const held = await holdDir\(dir\);\s+if \('refuse' in held\) return \{ refuse: [^]*?if \(held\.id !== this\.uvFresh\?\.id\) \{\s+held\.release\(\);\s+this\.uvFresh = undefined;\s+return \{ refuse: [^]*?return \{ cmd, argv, done: held\.release \};/);
});

test('w8101 (w8203, w8212, w8213): uvFreshCache moves the old cache/uv aside, makes a new one with its label, answers its id and deletes every old one in the background', async () => {
  const { uvFreshCache } = await import('../machine/sharedCaches.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvfresh-'));
  try {
    const dir = path.join(tmp, 'uv');
    fs.mkdirSync(path.join(dir, 'archive-v0', 'a'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'archive-v0', 'a', 'f'), 'x');
    fs.mkdirSync(path.join(tmp, 'uv-old-5'));
    fs.mkdirSync(path.join(tmp, 'uv-tools'));
    const made: string[] = [];
    const removed: string[] = [];
    const lines: string[] = [];
    const o = {
      make: (d: string) => (made.push(d), fs.mkdirSync(d), Promise.resolve({ id: `id-of-${path.basename(d)}-${made.length}` })),
      remove: (old: string) => (removed.push(old), Promise.resolve(old.endsWith('5') ? 'uv-old-5 was not deleted whole' : undefined)),
      log: (l: string) => {
        lines.push(l);
      },
      now: () => 7,
    };
    assert.deepEqual(await uvFreshCache(dir, o), { id: 'id-of-uv-1' });
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(fs.readFileSync(path.join(tmp, 'uv-old-7', 'archive-v0', 'a', 'f'), 'utf8'), 'x');
    assert.deepEqual(made, [dir]);
    assert.deepEqual(removed.sort(), [path.join(tmp, 'uv-old-5'), path.join(tmp, 'uv-old-7')]);
    await new Promise((res) => setImmediate(res));
    assert.equal(lines.filter((l) => /not deleted whole.*tried again/.test(l)).length, 1);
    // No record: every call makes it anew (the daemon calls it once per process), whatever a worker left beside it.
    fs.writeFileSync(path.join(dir, 'CACHEDIR.TAG'), 'x');
    fs.writeFileSync(path.join(tmp, 'uv-made-by-daemon'), 'forged');
    assert.deepEqual(await uvFreshCache(dir, { ...o, now: () => 11 }), { id: 'id-of-uv-2' });
    assert.ok(fs.existsSync(path.join(tmp, 'uv-old-11', 'CACHEDIR.TAG')));
    // Not there: made. A make that fails (a name taken meanwhile, an id it could not read) or a move refused: refused.
    fs.rmSync(dir, { recursive: true });
    assert.deepEqual(await uvFreshCache(dir, { ...o, now: () => 8 }), { id: 'id-of-uv-3' });
    assert.match((await uvFreshCache(dir, { ...o, now: () => 9, make: () => Promise.resolve({ refuse: 'could not make it (NTSTATUS 0xC0000035)' }) }) as { refuse: string }).refuse, /could not be made with a Medium label \(could not make it \(NTSTATUS 0xC0000035\)\)/);
    assert.match((await uvFreshCache(dir, { ...o, now: () => 10, make: () => Promise.reject(new Error('spawn failed')) }) as { refuse: string }).refuse, /could not be made with a Medium label \(spawn failed\)/);
    // Review w8213: the id answered is make's own, never read again after it: a folder swapped in after make (here, at
    // once) does not change it, so the daemon's per-run hold sees another id and refuses.
    const swapped = await uvFreshCache(dir, {
      ...o,
      now: () => 12,
      make: async (d: string) => {
        fs.mkdirSync(d);
        const id = { id: 'id-of-the-made-one' };
        fs.renameSync(d, `${d}-gone`);
        fs.mkdirSync(d);
        return id;
      },
    });
    assert.deepEqual(swapped, { id: 'id-of-the-made-one' });
    assert.match((await uvFreshCache(dir, { ...o, now: () => 7 }) as { refuse: string }).refuse, /could not be moved aside/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w8101 (r425 sweep): uvLinkInside finds a link or junction at any depth of the cache, and nothing in a plain one', async () => {
  const { uvLinkInside } = await import('../machine/sharedCaches.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvlink-'));
  try {
    const c = path.join(tmp, 'uv');
    fs.mkdirSync(path.join(c, 'archive-v0', 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(c, 'archive-v0', 'a', 'b', 'f.py'), 'x');
    assert.equal(await uvLinkInside(c), undefined);
    assert.equal(await uvLinkInside(path.join(tmp, 'none')), undefined, 'no cache yet: nothing to refuse');
    const out = path.join(tmp, 'out');
    fs.mkdirSync(out);
    fs.symlinkSync(out, path.join(c, 'archive-v0', 'a', 'b', 'jn'), 'junction');
    assert.equal(await uvLinkInside(c), path.join(c, 'archive-v0', 'a', 'b', 'jn'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w8101: every warm and the workers\' cache prune get the daemon\'s uvRunAs and its account', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  const calls = src.split('warmUvCache(').slice(1);
  assert.ok(calls.length >= 2);
  for (const c of calls) assert.match(c.slice(0, c.indexOf('\n')), /account: currentAccount\(\), copyAs: this\.uvRunAs\(/);
  assert.match(src, /UvCachePruner\(\{ dir: workerUvCacheDir\(cfg\.root\),[^\n]*as: this\.uvRunAs\(workerUvCacheDir\(cfg\.root\)\)/);
  // w8088's slot clone prune: its uv runs through uvRunAs(dir, true), a refusal runs nothing.
  const slot = src.slice(src.indexOf('pruneUv: async (dir) => {'), src.indexOf('pruneUv: async (dir) => {') + 700);
  assert.match(slot, /this\.uvRunAs\(dir, true\)\(uv, /);
  assert.match(slot, /if \('refuse' in w\) return \{ error: w\.refuse \};\s+const \{ out, error \} = await runQuiet\(w\.cmd, w\.argv,/);
});

test('w8101: a failed copy names its thrown error, not node\'s last lines', async () => {
  const { copyFailure } = await import('../machine/sharedCaches.ts');
  const stderr = ['node:fs:3021', '  binding.copyFile(', '  ^', '', "Error: EEXIST: file already exists, copyfile 'a' -> 'b'", '    at Object.copyFileSync (node:fs:3021:11) {', "  code: 'EEXIST'", '}', '', 'Node.js v24.22.1'].join('\r\n');
  assert.equal(copyFailure(stderr), "Error: EEXIST: file already exists, copyfile 'a' -> 'b'");
  assert.equal(copyFailure('x is a link or not a folder\n'), 'x is a link or not a folder');
});

test('w8101: the enforced fills run one after the other, and one that fails does not stop the next', async () => {
  const { oneFillAtATime } = await import('../machine/sharedCaches.ts');
  const seen: string[] = [];
  let release!: () => void;
  const first = oneFillAtATime(async () => {
    seen.push('first starts');
    await new Promise<void>((r) => (release = r));
    seen.push('first ends');
    throw new Error('first failed');
  });
  const second = oneFillAtATime(async () => {
    seen.push('second');
    return 2;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, ['first starts'], 'the second waits for the first');
  release();
  await assert.rejects(first, /first failed/);
  assert.equal(await second, 2);
  assert.deepEqual(seen, ['first starts', 'first ends', 'second']);
});

test('w8101 (w8271, m3): a sandbox\'s own uv clone is filled from the daemon\'s uv cache by the copy alone, after the warm', async () => {
  const { fillUvClone } = await import('../machine/sharedCaches.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvclone-'));
  const put = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
  const own = path.join(tmp, 'own');
  put(path.join(own, 'archive-v0', 'a', 'mod.py'), 'daemon');
  put(path.join(own, 'wheels-v8', 'pypi', 'mcpforunityserver', '10.0.0-py3-none-any.msgpack'), 'wheel');
  const clone = path.join(tmp, 'cache', 'slots', 'agent1', 'uv');
  fs.mkdirSync(path.join(clone, 'archive-v0'), { recursive: true });
  const ran: string[][] = [];
  const as = async (cmd: string, argv: string[]) => (ran.push(argv), { cmd, argv });
  try {
    assert.match(await fillUvClone(own, clone, "agent1's agents", { trustedAbove: tmp, as }), /^unity mcp: filled .*agent1.uv with its package for agent1's agents \(2 files, copied from the daemon's uv cache\)$/);
    assert.equal(fs.readFileSync(path.join(clone, 'wheels-v8', 'pypi', 'mcpforunityserver', '10.0.0-py3-none-any.msgpack'), 'utf8'), 'wheel');
    assert.equal(ran.length, 1, 'with the rights the caller gave');
    assert.equal(ran[0][0], '-e', 'the copy script, running nothing of the cache');
    assert.match(await fillUvClone(own, clone, "agent1's agents", { trustedAbove: tmp, as }), /^unity mcp: its package is in .*agent1.uv for agent1's agents$/);
    // m5 (w8272): a clone with the wheel entry but not the index entry gets the index, and counts as filled.
    const m5 = path.join(tmp, 'cache', 'slots', 'agent6', 'uv');
    put(path.join(m5, 'wheels-v8', 'pypi', 'mcpforunityserver', '10.0.0-py3-none-any.msgpack'), 'wheel');
    put(path.join(m5, 'archive-v0', 'a', 'mod.py'), 'daemon');
    put(path.join(own, 'simple-v28', 'pypi', 'mcpforunityserver.rkyv'), 'index');
    assert.match(await fillUvClone(own, m5, "agent6's agents", { trustedAbove: tmp, as }), /^unity mcp: filled .*agent6.uv with its package for agent6's agents \(1 files, copied/);
    assert.equal(fs.readFileSync(path.join(m5, 'simple-v28', 'pypi', 'mcpforunityserver.rkyv'), 'utf8'), 'index');
    assert.match(await fillUvClone(own, clone, "agent1's agents", { trustedAbove: tmp, as: async () => ({ refuse: 'no Low copy' }) }), /^unity mcp: could not fill .* for agent1's agents, so agent1's agents get no Unity MCP bridge offline: .*no Low copy \(w8101\)$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w8101 (w8271, m3): after the enforced warm fills cache/uv, the daemon fills each sandbox\'s uv clone with the workers\' rights', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  assert.match(src, /forWhom === 'sandbox agents' && uvWarmGuardOf\(this\.cfg\.uvWarmGuard\) === 'enforce' && \/\^unity mcp: \(filled\|its package is in\) \/\.test/);
  assert.match(src, /this\.slotCaches\?\.eachUvClone\(\(d, id\) => fillUvClone\(own, d, `\$\{id\}'s agents`, \{ trustedAbove: root, as: this\.uvRunAs\(d, true\) \}\), undefined, oneFillAtATime\)/);
});

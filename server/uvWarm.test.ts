import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
  assert.deepEqual(ran.map((r) => [r.bin, r.env.UV_NO_CONFIG]), [['V:/ffw/daemon/tools/uvx.exe', undefined], [UVX.command, '1']]);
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
  assert.ok(src.includes('const uvDir = this.pinnedUvDecision() && path.dirname(this.pinnedUvDecision()!.uv);') && src.includes('const first = [this.slotBin, agentNodePathDir(this.cfg.root) ?? (posixNode && path.dirname(posixNode)), uvDir, ghExe && path.dirname(ghExe), agyExe && path.dirname(agyExe), this.agentPythonDir()'), "agents' PATH: the same uv as the prune");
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
  assert.equal(runs.length, 0);
});

test('w8023: a source build or a Python download is what only the unguarded run needed: logged in warn, refused in enforce', async () => {
  // The guarded run (uv's --no-build --no-python-downloads) fails, the plain one works: uv built from source or fetched a Python.
  const fake = async (_bin: string, args: string[]) => (args.includes('--offline') ? { error: 'not found in the cache' } : args.includes('--no-build') ? { error: 'pyyaml==3.13 has no usable wheels' } : {});
  const runs = uvWarmRuns(UVX);
  const m = (await warmUvCache(UVX.command, runs, 'V:/ffw/cache/uv', fake)).split('\n');
  assert.equal(m.length, 2);
  assert.match(m[0], /^unity mcp: uv warm guard \(warn only, w8023\) would refuse the warm: the online fill it ran only without --no-build --no-python-downloads .*no usable wheels/);
  assert.equal(m[1], 'unity mcp: filled V:/ffw/cache/uv with its package');
  assert.match(await warmUvCache(UVX.command, runs, 'V:/ffw/cache/uv', fake, {}, 'agents', undefined, 'enforce'), /^unity mcp: could not fill .*no usable wheels$/);
  // Both runs fail (no network): no warn line, only the failure, so a network fault is never read as a would-refuse.
  const down = async () => ({ error: 'no network' });
  assert.match(await warmUvCache(UVX.command, runs, 'V:/ffw/cache/uv', down), /^unity mcp: could not fill [^\n]*no network$/);
  // Offline: the cache already holds a package only the unguarded check accepts.
  const cached = async (_bin: string, args: string[]) => (args.includes('--no-build') ? { error: 'needs a build' } : {});
  const c = (await warmUvCache(UVX.command, runs, 'V:/ffw/cache/uv', cached)).split('\n');
  assert.match(c[0], /would refuse the warm: the offline check it ran only without/);
  assert.equal(c[1], 'unity mcp: its package is in V:/ffw/cache/uv');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judgePath } from './cleanupFolders.ts';
import { DAEMON_GITLEAKS_FOLDER, DAEMON_SHELLCHECK_FOLDER, DAEMON_AGY_FOLDER } from './uvGhPin.ts';
import { UvCachePruner, applyMediumUvToolDir, findUv, pinnedAgy, pinnedGh, pinnedGitleaks, pinnedShellcheck, pinnedUv, mediumUvCacheDir, mediumUvCacheFor, mediumUvToolDir, mediumUvToolFor, workerUvToolBinDir, workerUvToolDir, prunedBytes, sandboxUvEnv, uvCandidates, workerDeterminismAuditDir, workerUvCacheDir } from '../machine/sharedCaches.ts';
import { rootEnv } from '../machine/daemon.ts';
import { MEDIUM_CHILDREN } from '../machine/lowIntegrity.ts';
import { LOCKED_CHILDREN } from '../machine/writeLock.ts';
import { READ_ONLY_IN_ROOT, fenceEnv } from './workerFence.ts';
import { sandboxEditorEnv } from '../machine/sandboxes.ts';
import { GAME_DATA_VARIABLE } from '../machine/gameData.ts';

// w5281: m5 had 36.9 GB in ~/.cache/uv and 5.2 GB of DeterminismAudit in the game's data folder, both outside the worker
// install folder. The daemon now points both inside it and prunes them there.

test('shared caches: the uv cache and the audit folder are inside the root', () => {
  assert.equal(workerUvCacheDir('/r'), path.join('/r', 'cache', 'uv'));
  assert.equal(workerDeterminismAuditDir('/r'), path.join('/r', 'cache', 'determinism-audit'));
});

test('shared caches: uv prune output gives the bytes freed', () => {
  // uv 0.11.27 on m5, measured: a scratch cache with two `uv run --with` environments.
  assert.equal(prunedBytes('Pruning cache at: uvtest/cache\nRemoved 67 files (527.2KiB)\n'), Math.round(527.2 * 1024));
  assert.equal(prunedBytes('Removed 1,204 files (17.2GiB)'), Math.round(17.2 * 1024 ** 3));
  assert.equal(prunedBytes('Removed 1 file (12B)'), 12);
  assert.equal(prunedBytes('No unused entries found'), 0);
});

test('shared caches: uv is found on PATH first, then where the installers put it', () => {
  const mac = uvCandidates({ PATH: '/usr/bin:/bin' }, '/Users/b', 'darwin');
  assert.deepEqual(mac.slice(0, 2), ['/usr/bin/uv', '/bin/uv']);
  assert.ok(mac.includes('/Users/b/.local/bin/uv') && mac.includes('/opt/homebrew/bin/uv'), 'a launchd PATH lacks Homebrew');
  const win = uvCandidates({ Path: 'C:\\tools', LOCALAPPDATA: 'C:\\Users\\b\\AppData\\Local' }, 'C:\\Users\\b', 'win32');
  assert.equal(win[0], 'C:\\tools\\uv.exe');
  assert.ok(win.includes('C:\\Users\\b\\.local\\bin\\uv.exe'));
  assert.equal(findUv({ PATH: '/nope' }, '/Users/b', 'darwin', (p) => p === '/opt/homebrew/bin/uv'), '/opt/homebrew/bin/uv');
  assert.equal(findUv({ PATH: '' }, '/Users/b', 'darwin', () => false), undefined);
});

test('shared caches: one prune a day, hourly while space is low, one at a time, never forced', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvprune-'));
  try {
    let now = 1_000_000_000_000;
    const calls: string[][] = [];
    const lines: string[] = [];
    let release: (v: { out: string }) => void = () => {};
    const p = new UvCachePruner({
      dir,
      uv: () => '/bin/uv',
      run: (_uv, args) => {
        calls.push(args);
        return new Promise((r) => (release = r));
      },
      log: (l) => lines.push(l),
      now: () => now,
    });
    const first = p.maybe(false);
    assert.ok(first);
    assert.deepEqual(calls[0], ['--no-config', 'cache', 'prune', '--cache-dir', dir], 'no --force: uv waits for running uv processes; --no-config (r423 m4)');
    assert.equal(p.maybe(true), undefined, 'not while one runs');
    release({ out: 'Removed 3 files (2.0GiB)' });
    assert.equal(await first, 2 * 1024 ** 3);
    assert.match(lines.at(-1)!, /freed 2\.00 GB/);
    now += 30 * 60_000;
    assert.equal(p.maybe(false), undefined, 'a day apart normally');
    assert.equal(p.maybe(true), undefined, 'an hour apart while low');
    now += 31 * 60_000;
    assert.ok(p.maybe(true), 'low: after an hour');
    release({ out: '' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shared caches: no uv or no cache folder yet is no prune', () => {
  const lines: string[] = [];
  const none = new UvCachePruner({ dir: '/no/such/cache', uv: () => '/bin/uv', run: async () => ({ out: '' }), log: (l) => lines.push(l) });
  assert.equal(none.maybe(false), undefined);
  assert.ok(none.due(false), 'a missing folder does not use up the day: the next pass looks again');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvprune-'));
  try {
    const noUv = new UvCachePruner({ dir, uv: () => undefined, run: async () => ({ out: '' }), log: (l) => lines.push(l) });
    assert.equal(noUv.maybe(false), undefined);
    assert.match(lines.at(-1)!, /no uv found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shared caches: ff-leftovers keeps the cache folder and says why', () => {
  const now = Date.now();
  const facts = { at: new Date(now).toISOString(), connected: true, owners: {}, root: '/r', sandboxes: [] } as unknown as Parameters<typeof judgePath>[1];
  const row = judgePath('/r/cache/uv', facts, now);
  assert.equal(row.verdict, 'keep');
  assert.match(row.why, /shared caches/);
});

test("w5565: the daemon and Medium agents use their own uv cache, in a root child every fence keeps from workers; sandbox agents keep the workers' one", () => {
  const r = path.resolve('/r');
  assert.equal(mediumUvCacheDir(r), path.join(r, 'cache-medium', 'uv'));
  for (const list of [MEDIUM_CHILDREN, [...LOCKED_CHILDREN], READ_ONLY_IN_ROOT.subpaths]) assert.ok(list.includes('cache-medium'), String(list));
  for (const platform of ['win32', 'darwin', 'linux'] as const) assert.equal(rootEnv(r, platform).UV_CACHE_DIR, mediumUvCacheDir(r), platform);
  // the daemon's start: unset or the workers' cache (an older daemon's) moves; one daemon.json names stays
  assert.equal(mediumUvCacheFor({}, r), mediumUvCacheDir(r));
  assert.equal(mediumUvCacheFor({ UV_CACHE_DIR: workerUvCacheDir(r) }, r), mediumUvCacheDir(r));
  assert.equal(mediumUvCacheFor({ UV_CACHE_DIR: mediumUvCacheDir(r) }, r), undefined);
  assert.equal(mediumUvCacheFor({ UV_CACHE_DIR: path.resolve('/elsewhere') }, r), undefined);
  // a sandbox agent: the workers' cache in place of the Medium one, nothing else touched
  const t = { UV_TOOL_DIR: mediumUvToolDir(r) };
  const tb = { UV_TOOL_DIR: workerUvToolDir(r), UV_TOOL_BIN_DIR: workerUvToolBinDir(r) };
  assert.deepEqual(sandboxUvEnv({ ...t, UV_CACHE_DIR: mediumUvCacheDir(r) }, r), { UV_CACHE_DIR: workerUvCacheDir(r), ...tb });
  assert.deepEqual(sandboxUvEnv({ ...t, UV_CACHE_DIR: path.resolve('/elsewhere') }, r), tb);
  assert.deepEqual(sandboxUvEnv({ UV_CACHE_DIR: mediumUvCacheDir(r) }, undefined), {});
});

test("w5693: uvx's tool folder: sandbox agents get one inside the workers' cache, the daemon and Medium agents their own, which every fence keeps from workers", () => {
  const r = path.resolve('/r');
  assert.equal(workerUvToolDir(r), path.join(r, 'cache', 'uv-tools'));
  assert.equal(mediumUvToolDir(r), path.join(r, 'cache-medium', 'uv-tools'));
  // the workers' one is inside the cache child every fence opens; the Medium one inside cache-medium, which none does
  assert.ok(workerUvToolDir(r).startsWith(workerUvCacheDir(r).replace(/uv$/, '')));
  for (const list of [[...LOCKED_CHILDREN], READ_ONLY_IN_ROOT.subpaths]) assert.ok(list.includes(path.relative(r, mediumUvToolDir(r)).split(path.sep)[0]), String(list));
  // a fenced (sandbox) agent: unset (uv's default in the person's home, which the fence refuses) or the Medium one -> the workers'
  for (const env of [{}, { UV_TOOL_DIR: mediumUvToolDir(r) }, { UV_TOOL_DIR: '' }]) assert.equal(sandboxUvEnv(env, r).UV_TOOL_DIR, workerUvToolDir(r), JSON.stringify(env));
  // w5745 (a): one daemon.json names stays only inside the workers' cache; anywhere else workers cannot write, by one rule
  assert.equal(sandboxUvEnv({ UV_TOOL_DIR: path.resolve('/elsewhere') }, r).UV_TOOL_DIR, workerUvToolDir(r));
  assert.equal(sandboxUvEnv({ UV_TOOL_DIR: path.join(r, 'cache', 'mine') }, r).UV_TOOL_DIR, undefined);
  // the daemon's start: unset or the workers' one moves to the Medium one; one daemon.json names stays
  assert.equal(mediumUvToolFor({}, r), mediumUvToolDir(r));
  assert.equal(mediumUvToolFor({ UV_TOOL_DIR: workerUvToolDir(r) }, r), mediumUvToolDir(r));
  assert.equal(mediumUvToolFor({ UV_TOOL_DIR: path.resolve('/elsewhere') }, r), undefined);
});

test('w5693: the Medium tool folder is set only once made; a folder that cannot be made keeps the old one and warns (no lockout)', () => {
  const r = path.resolve('/r');
  const made: string[] = [];
  const env: Record<string, string | undefined> = {};
  assert.match(applyMediumUvToolDir(env, r, (d) => made.push(d)) ?? '', /for the daemon and Medium agents/);
  assert.deepEqual(made, [mediumUvToolDir(r)]);
  assert.equal(env.UV_TOOL_DIR, mediumUvToolDir(r));
  assert.equal(applyMediumUvToolDir(env, r, () => assert.fail('already set')), undefined);
  const failing: Record<string, string | undefined> = {};
  const line = applyMediumUvToolDir(failing, r, () => {
    throw new Error('EACCES: permission denied');
  });
  assert.match(line ?? '', /could not make .*EACCES.*keep uv's own default/);
  assert.equal(failing.UV_TOOL_DIR, undefined, "uv's default stays");
  // the sandbox agents still get the workers' folder on such a machine
  assert.equal(sandboxUvEnv(failing, r).UV_TOOL_DIR, workerUvToolDir(r));
});

test("w5745: one rule gives a sandbox agent and its editor the workers' uv folders: tool, tool bin and cache, never the Medium ones or the person's home", () => {
  const r = path.resolve('/r');
  assert.equal(workerUvToolBinDir(r), path.join(r, 'cache', 'uv-bin'));
  // the daemon's own env after its start (w5565, w5693): Medium cache and tool folder, uv's default bin (~/.local/bin)
  const daemon = { UV_CACHE_DIR: mediumUvCacheDir(r), UV_TOOL_DIR: mediumUvToolDir(r) };
  const want = { UV_CACHE_DIR: workerUvCacheDir(r), UV_TOOL_DIR: workerUvToolDir(r), UV_TOOL_BIN_DIR: workerUvToolBinDir(r) };
  assert.deepEqual(sandboxUvEnv(daemon, r), want);
  for (const v of Object.values(want)) assert.ok(v.startsWith(path.join(r, 'cache') + path.sep) && !v.includes('cache-medium'), v);
  // (b) the editor of a sandbox gets the same, with its game data folder kept
  const ed = sandboxEditorEnv({ ...daemon, [GAME_DATA_VARIABLE]: path.resolve('/data') }, 'slot1', r);
  assert.deepEqual({ ...ed, [GAME_DATA_VARIABLE]: undefined, FF_TEST_HISTORY_DIR: undefined }, { ...want, FF_MUTE: '1', [GAME_DATA_VARIABLE]: undefined, FF_TEST_HISTORY_DIR: undefined }, 'w9328: and it starts muted');
  assert.ok(ed.FF_TEST_HISTORY_DIR?.endsWith(path.join('test-history', 'slot1')), 'w5616: and its own test-history spool folder');
  assert.ok(ed[GAME_DATA_VARIABLE]?.includes('slot1'));
  assert.deepEqual(sandboxEditorEnv(daemon, 'slot1', undefined), { FF_MUTE: '1' }, 'no root: nothing moves, and it is still muted (w9328)');
  // (a) the Seatbelt fence's env sets no uv folder of its own, so it cannot disagree with sandboxUvEnv
  const fe = fenceEnv({ root: r, home: path.resolve('/h'), darwinTemp: '/t', darwinCache: '/c' } as Parameters<typeof fenceEnv>[0]);
  assert.deepEqual(Object.keys(fe).filter((k) => k.startsWith('UV_')), []);
  // (c) uv's managed Pythons are not moved: workers read the person's ones (docs/worker-root.md 2.8)
  assert.equal('UV_PYTHON_INSTALL_DIR' in sandboxUvEnv(daemon, r), false);
});

test('w7004 step 3b: pinnedUv is the Windows copy only when its stamp is ok, and the daemon-folder copy on Mac and Linux only when both programs are files', () => {
  const ok = () => ({ ok: true, why: 'stamped' });
  const whys: string[] = [];
  const why = (w: string) => void whys.push(w);
  assert.deepEqual(pinnedUv('V:\\ffw', 'V:\\ffw\\daemon', 'win32', { ready: ok }), { uv: 'V:\\ffw\\tools\\uv\\uv.exe', uvx: 'V:\\ffw\\tools\\uv\\uvx.exe' });
  assert.equal(pinnedUv('V:\\ffw', 'V:\\ffw\\daemon', 'win32', { ready: () => ({ ok: false, why: 'none there' }), why }), undefined, 'a missing or bad stamp');
  assert.equal(pinnedUv(undefined, 'V:\\ffw\\daemon', 'win32', { ready: ok, why }), undefined, 'no worker root');
  assert.deepEqual(whys, ['none there', 'no worker root']);
  const uvFile = path.join('/ffw/daemon', 'uv-0.13.10', 'uv');
  const uvxFile = path.join('/ffw/daemon', 'uv-0.13.10', 'uvx');
  for (const plat of ['darwin', 'linux'] as const) {
    assert.deepEqual(pinnedUv('/ffw', '/ffw/daemon', plat, { isFile: (p) => p === uvFile || p === uvxFile }), { uv: uvFile, uvx: uvxFile }, plat);
    assert.equal(pinnedUv('/ffw', '/ffw/daemon', plat, { isFile: (p) => p === uvFile, why }), undefined, `${plat}: no uvx`);
  }
  assert.match(whys.at(-1)!, /no file at .*uvx/);
  assert.equal(pinnedUv('/ffw', '/ffw/daemon', 'freebsd', { isFile: () => true }), undefined);
  // The real file system: a folder named uv is not the program.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-uv-'));
  try {
    fs.mkdirSync(path.join(dir, 'uv-0.13.10', 'uv'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'uv-0.13.10', 'uvx'), 'x');
    assert.equal(pinnedUv('/ffw', dir, 'linux'), undefined);
    fs.rmSync(path.join(dir, 'uv-0.13.10', 'uv'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'uv-0.13.10', 'uv'), 'x');
    assert.deepEqual(pinnedUv('/ffw', dir, 'linux'), { uv: path.join(dir, 'uv-0.13.10', 'uv'), uvx: path.join(dir, 'uv-0.13.10', 'uvx') });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7004 step 4: pinnedGh is the Windows copy only when its stamp is ok, and the daemon-folder gh on Mac and Linux only when it is a file', () => {
  const ok = () => ({ ok: true, why: 'stamped' });
  const whys: string[] = [];
  const why = (w: string) => void whys.push(w);
  assert.equal(pinnedGh('V:\\ffw', 'V:\\ffw\\daemon', 'win32', { ready: ok }), 'V:\\ffw\\tools\\gh\\bin\\gh.exe');
  assert.equal(pinnedGh('V:\\ffw', 'V:\\ffw\\daemon', 'win32', { ready: () => ({ ok: false, why: 'none there' }), why }), undefined);
  assert.equal(pinnedGh(undefined, 'V:\\ffw\\daemon', 'win32', { ready: ok, why }), undefined);
  assert.deepEqual(whys, ['none there', 'no worker root']);
  const gh = path.join('/ffw/daemon', 'gh-2.106.0', 'bin', 'gh');
  for (const platform of ['darwin', 'linux'] as const) {
    assert.equal(pinnedGh('/ffw', '/ffw/daemon', platform, { isFile: (p) => p === gh }), gh, platform);
    assert.equal(pinnedGh('/ffw', '/ffw/daemon', platform, { isFile: () => false }), undefined, `${platform}: not placed`);
  }
  assert.equal(pinnedGh('/ffw', '/ffw/daemon', 'freebsd', { isFile: () => true }), undefined);
});

test('w7004 step 4: every gh the daemon picks (agents\' PATH, its login watch, the Low self-test, trustedGh) comes from its one pinned-gh decision', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  assert.ok(src.includes('useDaemonGh(found);'), 'trustedGh gets the decision');
  assert.ok(src.includes("probe(cmd === 'gh' && pinnedGhExe ? pinnedGhExe : cmd, args, o)"), 'the gh login watch');
  assert.ok(src.includes("const where = pinned ? undefined : await exec('where.exe', ['gh']"), 'the Low self-test');
  assert.ok(src.includes('uvDir, ghExe && path.dirname(ghExe), agyExe && path.dirname(agyExe), shellcheckExe && path.dirname(shellcheckExe), gitleaksExe && path.dirname(gitleaksExe), this.agentPythonDir(), rustBin, this.mainLfsDir(), this.pinnedClaudeDir()]'), "agents' PATH");
  // w7183: the pinned Rust's bin is on it from the same decision the baseline probes, and named for ffu-slot.
  assert.ok(src.includes('const rust = this.pinnedRustDecision();') && src.includes('if (rustBin) env.FF_PINNED_RUST_BIN = rustBin;'), 'FF_PINNED_RUST_BIN');
});

test('w8014: pinnedAgy is the Windows copy only when its stamp is ok, and the daemon-folder agy on Mac and Linux only when it is a file', () => {
  const ok = () => ({ ok: true, why: 'stamped' });
  let said = '';
  const why = (w: string) => (said = w);
  assert.equal(pinnedAgy('V:\\ffw', 'V:\\ffw\\daemon', 'win32', { ready: ok }), 'V:\\ffw\\tools\\agy\\bin\\agy.exe');
  assert.equal(pinnedAgy('V:\\ffw', 'V:\\ffw\\daemon', 'win32', { ready: () => ({ ok: false, why: 'none there' }), why }), undefined);
  assert.equal(said, 'none there');
  for (const platform of ['darwin', 'linux'] as const) {
    const agy = path.join('/ffw/daemon', DAEMON_AGY_FOLDER, 'bin', 'agy');
    assert.equal(pinnedAgy('/ffw', '/ffw/daemon', platform, { isFile: (p) => p === agy }), agy, platform);
    assert.equal(pinnedAgy('/ffw', '/ffw/daemon', platform, { isFile: () => false }), undefined, `${platform}: not placed`);
  }
  assert.equal(pinnedAgy('/ffw', '/ffw/daemon', 'freebsd', { isFile: () => true }), undefined);
  const src = fs.readFileSync(new URL('../machine/daemon.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('ghExe && path.dirname(ghExe), agyExe && path.dirname(agyExe)'), "its folder is on agents' PATH after gh's");
});

for (const t of [
  { name: 'shellcheck', pinned: pinnedShellcheck, folder: DAEMON_SHELLCHECK_FOLDER },
  { name: 'gitleaks', pinned: pinnedGitleaks, folder: DAEMON_GITLEAKS_FOLDER },
]) {
  test(`w8987: ${t.name} is the Windows copy only when its stamp is ok, and the daemon-folder one on Mac and Linux only when it is a file; its folder is on agents' PATH`, () => {
    const ok = () => ({ ok: true, why: 'stamped' });
    let said = '';
    const why = (w: string) => (said = w);
    assert.equal(t.pinned('V:\\ffw', 'V:\\ffw\\daemon', 'win32', { ready: ok }), `V:\\ffw\\tools\\${t.name}\\bin\\${t.name}.exe`);
    assert.equal(t.pinned('V:\\ffw', 'V:\\ffw\\daemon', 'win32', { ready: () => ({ ok: false, why: 'none there' }), why }), undefined);
    assert.equal(said, 'none there');
    for (const platform of ['darwin', 'linux'] as const) {
      const exe = path.join('/ffw/daemon', t.folder, 'bin', t.name);
      assert.equal(t.pinned('/ffw', '/ffw/daemon', platform, { isFile: (p) => p === exe }), exe, platform);
      assert.equal(t.pinned('/ffw', '/ffw/daemon', platform, { isFile: () => false }), undefined, `${platform}: not placed`);
    }
    assert.equal(t.pinned('/ffw', '/ffw/daemon', 'freebsd', { isFile: () => true }), undefined);
    const src = fs.readFileSync(new URL('../machine/daemon.ts', import.meta.url), 'utf8');
    assert.ok(src.includes(`${t.name}Exe && path.dirname(${t.name}Exe)`), "its folder is on agents' PATH");
  });
}

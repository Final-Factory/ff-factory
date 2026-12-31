import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ROOT, SENDER_RULE, VOICE_DEFAULTS, VOICE_RULE, appOriginUrl, checkConnectorConfig, claudeAiConnectorsFor, loadConfig, ownerLine, pruneRetiredConfig, resetAppOriginUrlForTest, retiredBaseLine, retiredConfigKeys, retiredKeysLine, trunkBase, warmAppOriginUrl, windowsPathsOffWindows, withoutRetiredKeys } from './config.ts';
import { gitRemotes } from './guard.ts';
import { appVersion, formatVersion, readSha, readVersion } from './version.ts';

/** config.json loading, the app version, and the guard's two real git lookups. */

function withConfig(t: { after: (fn: () => void) => void }, raw: unknown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-config-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, typeof raw === 'string' ? raw : JSON.stringify(raw));
  const before = process.env.FFSB_CONFIG;
  process.env.FFSB_CONFIG = file;
  t.after(() => {
    if (before === undefined) delete process.env.FFSB_CONFIG;
    else process.env.FFSB_CONFIG = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const minimal = (dir: string) => ({
  sandboxRoot: path.join(dir, 'sb'),
  repo: { url: 'https://example.test/game.git', basePath: path.join(dir, 'base') },
});

test('loadConfig: defaults fill what the file leaves out, nested objects merge', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withConfig(t, { ...minimal(dir), dataDir: path.join(dir, 'data'), limits: { minFreeRamGB: 4 }, unity: { idleStopMinutes: 60 }, voice: { model: 'small.en' } });
  const cfg = loadConfig();
  assert.equal(cfg.port, 8790);
  assert.deepEqual(cfg.limits, { minFreeRamGB: 4 });
  assert.deepEqual(cfg.unity, { idleStopMinutes: 60 });
  assert.deepEqual(cfg.retiredKeys, []);
  assert.equal(cfg.hostGuard.warnFreeGB, 20, 'the portal is low below 20 GB (w1101)');
  assert.equal(cfg.hostGuard.criticalFreeGB, 10, 'and critical below 10 GB (w1101)');
  assert.ok(cfg.hostGuard.cleanup.tempPatterns.includes('edge-shot-*'));
  assert.equal(cfg.voice.model, 'small.en');
  assert.equal(cfg.voice.tts, VOICE_DEFAULTS.tts);
  assert.equal(cfg.voice.toolsDir, path.join(dir, 'data', 'tools', 'whisper'));
  assert.equal(cfg.standingRoot, path.join(path.resolve(dir, 'sb'), '_agents'));
  assert.equal(cfg.orchestrator.notifyOnWorkerEvents, true);
});

test('loadConfig (w1517): a defaultBase naming the retired develop is read as master, and named once at startup', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withConfig(t, { ...minimal(dir), defaultBase: 'origin/develop' });
  const cfg = loadConfig();
  assert.equal(cfg.defaultBase, 'origin/master', 'the base clone, the release lookup and mergedIn read the trunk');
  assert.match(cfg.retiredBase ?? '', /"defaultBase": "origin\/develop", a retired branch .*read as "origin\/master"/);
  assert.deepEqual([trunkBase('develop'), trunkBase('origin/master'), trunkBase('upstream/develop'), trunkBase('origin/release/x')], ['master', 'origin/master', 'upstream/master', 'origin/release/x']);
  assert.equal(retiredBaseLine({ defaultBase: 'origin/master' }), undefined);
  assert.equal(retiredBaseLine({}), undefined);
  withConfig(t, minimal(dir));
  const plain = loadConfig();
  assert.deepEqual([plain.defaultBase, plain.retiredBase], ['origin/master', undefined]);
});

test('loadConfig (w510): only the base clone is required; sandboxRoot defaults under the data folder', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withConfig(t, { dataDir: path.join(dir, 'data'), repo: minimal(dir).repo, standingRoot: path.join(dir, 'agents') });
  const cfg = loadConfig();
  assert.equal(cfg.sandboxRoot, path.join(dir, 'data', 'sandboxes'), 'a default no sandbox is ever made in');
  withConfig(t, { dataDir: path.join(dir, 'data'), standingRoot: path.join(dir, 'agents') });
  assert.throws(() => loadConfig(), /missing "repo"/, 'the orchestrators still read the base clone');
});

test('loadConfig (w510): keys only the portal\'s own sandbox pool read still load, are named once, and are ignored', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = {
    ...minimal(dir),
    hostSandboxes: true,
    librarySeed: 'F:/ffsb/_seed/Library',
    librarySeedCopy: 'clone',
    limits: { maxUnity: 4, maxSessions: 6, maxSandboxes: 5, minFreeGB: 100, minFreeRamGB: 12 },
    unity: { editorPath: 'C:/Unity.exe', extraArgs: [], watchdog: { stallMinutes: 5 }, idleStopMinutes: 90, mcpServer: { command: 'uvx', args: ['x'] } },
    // w755: the account of the workers of this host's own daemon; a value the key no longer takes loads all the same.
    claudeAccounts: { orchestrator: 'login', standing: 'login', workers: 'tokenfile' },
    hostGuard: { warnFreeGB: 90, compactWhenReclaimGB: 60 },
  };
  withConfig(t, old);
  const cfg = loadConfig();
  assert.deepEqual(cfg.retiredKeys, ['hostSandboxes', 'librarySeed', 'librarySeedCopy', 'limits.maxUnity', 'limits.maxSessions', 'limits.maxSandboxes', 'limits.minFreeGB', 'unity.editorPath', 'unity.extraArgs', 'unity.watchdog', 'claudeAccounts.standing', 'claudeAccounts.workers', 'hostGuard.compactWhenReclaimGB']);
  assert.deepEqual(cfg.limits, { minFreeRamGB: 12 }, 'what is still read stays');
  assert.deepEqual(cfg.unity, { idleStopMinutes: 90, mcpServer: { command: 'uvx', args: ['x'] } });
  assert.deepEqual(cfg.claudeAccounts, {}, 'no unknown role refused at load; workers ignored; the retired "login" account (w1078) is dropped, so the orchestrator is on its vault default');
  assert.equal(cfg.hostGuard.warnFreeGB, 90, 'what is still read in hostGuard stays');
  assert.equal('compactWhenReclaimGB' in cfg.hostGuard, false);
  assert.equal((cfg as unknown as Record<string, unknown>).librarySeed, undefined);
  assert.match(retiredKeysLine(cfg.retiredKeys) ?? '', /^config\.json sets hostSandboxes, librarySeed, .*claudeAccounts\.standing, claudeAccounts\.workers, hostGuard\.compactWhenReclaimGB, which nothing reads any more \(w510: the portal runs no sandboxes, editors, workers or standing agents of its own; w1078: every Claude process runs on a vault token\)/);
  assert.equal(retiredKeysLine([]), undefined);
  assert.deepEqual(retiredConfigKeys(withoutRetiredKeys(old)), [], 'withoutRetiredKeys leaves none');
});

test('pruneRetiredConfig (w852): the live config\'s two dead keys come out of the file, config.json.prev keeps it as it was, nothing else moves', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // What system_status named on the live portal: "config.json sets claudeAccounts.workers, hostGuard.compactWhenReclaimGB".
  const live = {
    ...minimal(dir),
    claudeAccounts: { orchestrator: 'login', workers: 'tokenfile' },
    hostGuard: { warnFreeGB: 90, compactWhenReclaimGB: 60 },
    ownerName: 'Ben',
  };
  const file = path.join(dir, 'config.json');
  const text = JSON.stringify(live, null, 2) + '\n';
  fs.writeFileSync(file, text);
  assert.deepEqual(pruneRetiredConfig(file), { keys: ['claudeAccounts.workers', 'hostGuard.compactWhenReclaimGB'] });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { workers: _w, ...accounts } = live.claudeAccounts;
  const { compactWhenReclaimGB: _c, ...guard } = live.hostGuard;
  assert.deepEqual(after, { ...live, claudeAccounts: accounts, hostGuard: guard }, 'only the two keys went');
  assert.deepEqual(Object.keys(after), Object.keys(live), 'the keys keep their order');
  assert.equal(fs.readFileSync(`${file}.prev`, 'utf8'), text, 'config.json.prev is the file as it was');
  // Loaded now, nothing is named any more: the system_status line is gone.
  withConfig(t, after);
  assert.deepEqual(loadConfig().retiredKeys, []);
  // Nothing left to take out: nothing written.
  fs.writeFileSync(`${file}.prev`, 'untouched');
  assert.deepEqual(pruneRetiredConfig(file), { keys: [] });
  assert.equal(fs.readFileSync(`${file}.prev`, 'utf8'), 'untouched');
});

test('w11336: an old config.json with ciGroupedRecheck and ciPairMergeBlock loads without error and prunes both keys', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = {
    ...minimal(dir),
    ciGroupedRecheck: 'on',
    ciPairMergeBlock: 'off',
    ciOnceGreenFirst: 'on',
    ciFreshRecheckMax: 2,
  };
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(old, null, 2) + '\n');
  withConfig(t, old);
  const cfg = loadConfig();
  assert.deepEqual(cfg.retiredKeys, ['ciGroupedRecheck', 'ciPairMergeBlock']);
  assert.equal((cfg as unknown as Record<string, unknown>).ciGroupedRecheck, undefined);
  assert.equal((cfg as unknown as Record<string, unknown>).ciPairMergeBlock, undefined);
  assert.equal(cfg.ciOnceGreenFirst, 'on');
  assert.equal(cfg.ciFreshRecheckMax, 2);
  assert.deepEqual(pruneRetiredConfig(file), { keys: ['ciGroupedRecheck', 'ciPairMergeBlock'] });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal('ciGroupedRecheck' in after, false);
  assert.equal('ciPairMergeBlock' in after, false);
  assert.equal(after.ciOnceGreenFirst, 'on');
  assert.equal(after.ciFreshRecheckMax, 2);
});

test('pruneRetiredConfig (w1518): the live config\'s origin/develop base becomes origin/master in the file, config.json.prev keeps it as it was, nothing else moves', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // What /srv/fff/config/config.json said on 2026-10-18 (line 10): "defaultBase": "origin/develop", beside other keys.
  const live = { ...minimal(dir), ownerName: 'Ben', defaultBase: 'origin/develop', limits: { minFreeRamGB: 4 } };
  const file = path.join(dir, 'config.json');
  const text = JSON.stringify(live, null, 2) + '\n';
  fs.writeFileSync(file, text);
  assert.deepEqual(pruneRetiredConfig(file), { keys: [], base: { from: 'origin/develop', to: 'origin/master' } });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after, { ...live, defaultBase: 'origin/master' }, 'only defaultBase changed');
  assert.deepEqual(Object.keys(after), Object.keys(live), 'the keys keep their order');
  assert.equal(fs.readFileSync(`${file}.prev`, 'utf8'), text, 'config.json.prev is the file as it was');
  // Loaded now, the startup line is gone and the base is the trunk.
  withConfig(t, after);
  const cfg = loadConfig();
  assert.deepEqual([cfg.defaultBase, cfg.retiredBase], ['origin/master', undefined]);
  // Nothing left to change: nothing written, the .prev stays.
  fs.writeFileSync(`${file}.prev`, 'untouched');
  assert.deepEqual(pruneRetiredConfig(file), { keys: [] });
  assert.equal(fs.readFileSync(`${file}.prev`, 'utf8'), 'untouched');
  // A retired key and a retired base at once: one write, so config.json.prev is the file as it was, not a half-changed one.
  const both = { ...live, hostGuard: { warnFreeGB: 90, compactWhenReclaimGB: 60 } };
  const bothText = JSON.stringify(both, null, 2) + '\n';
  fs.writeFileSync(file, bothText);
  assert.deepEqual(pruneRetiredConfig(file), { keys: ['hostGuard.compactWhenReclaimGB'], base: { from: 'origin/develop', to: 'origin/master' } });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...live, defaultBase: 'origin/master', hostGuard: { warnFreeGB: 90 } });
  assert.equal(fs.readFileSync(`${file}.prev`, 'utf8'), bothText);
  // Any other base is the person's choice and stays.
  fs.writeFileSync(file, JSON.stringify({ ...live, defaultBase: 'origin/release/x' }));
  assert.deepEqual(pruneRetiredConfig(file), { keys: [] });
});

test('loadConfig: a standingRoot inside the app folder is refused', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withConfig(t, { ...minimal(dir), dataDir: path.join(dir, 'data'), standingRoot: path.join(ROOT, 'agents') });
  assert.throws(() => loadConfig(), /must not be inside/);
});

test('loadConfig: no file says how to make one', (t) => {
  const before = process.env.FFSB_CONFIG;
  process.env.FFSB_CONFIG = path.join(os.tmpdir(), 'ffsb-no-such-config.json');
  t.after(() => (before === undefined ? delete process.env.FFSB_CONFIG : (process.env.FFSB_CONFIG = before)));
  assert.throws(() => loadConfig(), /Copy config.example.json/);
});

test('ownerLine: names who runs the portal, never as the sender; whose a message is comes from its own first line (w389)', () => {
  assert.equal(ownerLine({}), `\n${SENDER_RULE} ${VOICE_RULE}\n`);
  assert.equal(ownerLine({ ownerName: '  ' }), `\n${SENDER_RULE} ${VOICE_RULE}\n`);
  const l = ownerLine({ ownerName: ' Ben\n Ryding ' });
  assert.match(l, /^\nThe person who runs this portal is Ben Ryding; others use it too, so that does not make Ben Ryding the sender of a message\./);
  assert.match(l, /write "unconfirmed" and ask; never write a name/);
  assert.doesNotMatch(l, /The user \(the person who runs this portal\)/);
});

test('version: package.json and the checkout, with an override for builds without .git', (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(readVersion(), pkg.version);
  assert.equal(appVersion().version, pkg.version);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-version-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readVersion(dir), '0.0.0'); // no package.json
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}');
  assert.equal(readVersion(dir), '0.0.0'); // no version in it

  const before = process.env.FFSB_GIT_SHA;
  t.after(() => (before === undefined ? delete process.env.FFSB_GIT_SHA : (process.env.FFSB_GIT_SHA = before)));
  delete process.env.FFSB_GIT_SHA;
  assert.equal(readSha(dir), undefined); // not a git checkout
  assert.match(readSha() ?? '', /^[0-9a-f]{7,}$/); // this one is
  process.env.FFSB_GIT_SHA = '0123456789abcdef0123';
  assert.equal(readSha(dir), '0123456789ab');

  assert.equal(formatVersion({ version: '0.1.0', sha: 'abc1234' }), 'v0.1.0 (abc1234)');
  assert.equal(formatVersion({ version: '0.1.0' }), 'v0.1.0');
  assert.equal(formatVersion(undefined), 'unknown version');
});

test('guard git lookups: push remotes, none outside a repo', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal((await gitRemotes(dir)), undefined);
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://example.test/game.git');
  git('remote', 'set-url', '--push', 'origin', 'git@example.test:game.git');
  git('remote', 'add', 'fork', 'https://example.test/fork.git');
  assert.deepEqual(
    [...(await gitRemotes(dir))!.entries()].sort(),
    [
      ['fork', 'https://example.test/fork.git'],
      ['origin', 'git@example.test:game.git'],
    ],
  );
});

test('w467: Windows paths in config are refused off Windows (path.resolve("C:/ffsb") on Linux is <cwd>/C:/ffsb)', () => {
  const vm = { sandboxRoot: '/srv/fff/sandboxes', dataDir: '/srv/fff/data', standingRoot: '/srv/fff/agents', repo: { url: 'x', basePath: '/srv/fff/base' }, review: { root: '/srv/fff/review' }, protectedPaths: [], hostDiskPaths: ['/srv/fff'] };
  assert.deepEqual(windowsPathsOffWindows(vm, 'linux'), []);
  const beast = { ...vm, sandboxRoot: 'F:/ffsb', repo: { url: 'x', basePath: 'C:\\ffsb\\_base' }, review: { root: 'F:/ffsb/_review' }, protectedPaths: ['/srv/x', 'C:/Users/rydin/nevergames'], hostDiskPaths: ['F:'] };
  assert.deepEqual(windowsPathsOffWindows(beast, 'linux'), ['sandboxRoot "F:/ffsb"', 'repo.basePath "C:\\ffsb\\_base"', 'review.root "F:/ffsb/_review"', 'protectedPaths[1] "C:/Users/rydin/nevergames"', 'hostDiskPaths[0] "F:"']);
  assert.deepEqual(windowsPathsOffWindows(beast, 'win32'), [], 'on Windows they are right');
});

test('w516: claude.ai connectors are off for the orchestrators and the dispatcher by default, on for workers and standing agents, set per role', () => {
  assert.deepEqual(['orchestrator', 'dispatcher', 'workers', 'standing'].map((r) => claudeAiConnectorsFor({}, r as 'workers')), [false, false, true, true]);
  const cfg = { claudeAiConnectors: { dispatcher: true, workers: false } };
  assert.deepEqual(['orchestrator', 'dispatcher', 'workers', 'standing'].map((r) => claudeAiConnectorsFor(cfg, r as 'workers')), [false, true, false, true]);
  assert.doesNotThrow(() => checkConnectorConfig(cfg));
  assert.throws(() => checkConnectorConfig({ claudeAiConnectors: { worker: false } as never }), /claudeAiConnectors\.worker: no such role/);
  assert.throws(() => checkConnectorConfig({ claudeAiConnectors: { dispatcher: 'off' } as never }), /claudeAiConnectors\.dispatcher is true or false/);
  assert.throws(() => checkConnectorConfig({ claudeAiConnectors: false as never }), /is an object/);
});

test('loadConfig (w5538): with no host set the portal listens on loopback only; an explicit host is honoured', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withConfig(t, minimal(dir));
  const cfg = loadConfig();
  assert.ok(cfg.hostWarning?.includes('has no "host"') && cfg.hostWarning.includes('127.0.0.1'), 'a config with no host carries the startup warning index.ts logs');
  assert.equal(cfg.host, '127.0.0.1', 'the default is loopback: a portal run on a PC does not serve its LAN');
  // The address index.ts passes to server.listen is cfg.host: bind with it and see where the socket really is.
  const bound = await new Promise<string>((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, cfg.host, () => {
      const a = s.address() as net.AddressInfo;
      s.close(() => resolve(a.address));
    });
  });
  assert.equal(bound, '127.0.0.1');
  withConfig(t, { ...minimal(dir), host: '0.0.0.0' });
  const explicit = loadConfig();
  assert.equal(explicit.host, '0.0.0.0', 'an explicit host wins (the portal VM sets it)');
  assert.equal(explicit.hostWarning, undefined, 'an explicit host is not warned about');
  withConfig(t, { ...minimal(dir), host: '10.1.2.3' });
  assert.equal(loadConfig().host, '10.1.2.3');
});

test('the shipped config templates name their host (w5538): the PC example is loopback, the VM template is explicit', () => {
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')) as { host?: string };
  assert.equal(read('config.example.json').host, '127.0.0.1');
  assert.equal(read('deploy/vm/guest/config.vm.example.json').host, '0.0.0.0', 'the VM host\'s health check calls the VM\'s own address (docs/portal-bind-address.md)');
});

test('w11874: warmAppOriginUrl resolves remote.origin.url off the main thread and caches it for appOriginUrl', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11874-origin-'));
  const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'w11874-nongit-'));
  t.after(() => {
    resetAppOriginUrlForTest();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(nonGit, { recursive: true, force: true });
  });
  execFileSync('git', ['-C', dir, 'init', '-q'], { windowsHide: true });
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://example.test/ff-factory-warm.git'], { windowsHide: true });

  resetAppOriginUrlForTest();
  const realExecFileSync = cp.execFileSync;
  let syncCalls = 0;
  (cp as unknown as { execFileSync: typeof cp.execFileSync }).execFileSync = ((...args: Parameters<typeof cp.execFileSync>) => {
    syncCalls++;
    return realExecFileSync(...args);
  }) as typeof cp.execFileSync;
  syncBuiltinESMExports();
  try {
    const warmed = await warmAppOriginUrl(dir);
    assert.equal(warmed, 'https://example.test/ff-factory-warm.git');
    assert.equal(appOriginUrl(), 'https://example.test/ff-factory-warm.git');
    assert.equal(syncCalls, 0, 'neither warmAppOriginUrl nor cached appOriginUrl should call execFileSync on the event loop');

    resetAppOriginUrlForTest();
    assert.equal(await warmAppOriginUrl(nonGit), undefined);
    assert.equal(appOriginUrl(), undefined);
    assert.equal(syncCalls, 0, 'non-git warmAppOriginUrl should also stay off the event loop');
  } finally {
    (cp as unknown as { execFileSync: typeof cp.execFileSync }).execFileSync = realExecFileSync;
    syncBuiltinESMExports();
  }
});

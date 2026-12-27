// w11595: a project's daemon beside a main daemon runs the main install's pinned tools, read only, and says when one is missing.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compileCacheEnvSource, Daemon, withRootDefaults, type CompileCacheEnvSource, type DaemonConfig, type Probes } from './daemon.ts';
import { childConfig, fullChildConfig } from './childDaemons.ts';
import { childFenceFile } from './childFence.ts';
import { RUNNER_RIG } from './ciRunnerOwner.ts';
import { toolCommands, toolSource } from './baseline.ts';
import { trustedPython } from './evidenceGate.ts';
import { projectToolsFlag, projectToolsLogLine } from './projectTools.ts';
import { readFenceProbeTargets } from './readFence.ts';
import { pinnedRust } from './sharedCaches.ts';
import { readLockArgs } from './writeLock.ts';
import { agentGitDir, gitBashPath, gitExePath } from '../server/agentGit.ts';
import { agentNodePathDir, pinnedPosixNode } from '../server/agentNode.ts';
import { AGENT_NODE, DAEMON_NODE_FOLDER } from '../server/agentNodePin.ts';
import { pinnedAgentPython } from '../server/agentPython.ts';
import { AGENT_PYTHON_FOLDER, daemonOwnPythonPath } from '../server/daemonPythonPin.ts';
import { FENCE_READ_ALLOW, PINNED_TOOL_FOLDERS, codeReadBack } from '../server/daemonReads.ts';
import { DAEMON_GIT_LFS_FOLDER } from '../server/gitLfsPin.ts';
import { DAEMON_RUST_FOLDER } from '../server/rustPin.ts';
import { DAEMON_GH_FOLDER } from '../server/uvGhPin.ts';
import { seatbeltProfile } from '../server/workerFence.ts';
import { tmpDir } from '../server/testTmp.ts';
import { PROJECT_TOOLS_FLAG, PROJECT_TOOLS_READY, baselineDrift, projectToolsLine, type MachineBaseline } from '../shared/machineBaseline.ts';
import { standardGaps } from '../shared/machineStandard.ts';

const POSIX = [
  { platform: 'linux', main: '/home/u/ffw/daemon', full: '/home/u/ff-game/daemon' },
  { platform: 'darwin', main: '/Users/u/ffw/daemon', full: '/Users/u/ff-game/daemon' },
] as const;

for (const { platform, main, full } of POSIX) {
  test(`${platform}: Rust, Python and node resolve to the main install's folder, and to nothing without it`, () => {
    const isFile = (p: string) => p.replaceAll('\\', '/').startsWith(`${main}/`);
    const root = path.posix.dirname(main);
    const rust = pinnedRust(root, full, platform, { isFile, parentAppDir: main, arch: 'arm64' });
    assert.ok(rust?.rustc.replaceAll('\\', '/').startsWith(`${main}/${DAEMON_RUST_FOLDER}/`), String(rust?.rustc));
    assert.ok(rust?.cargo.replaceAll('\\', '/').startsWith(`${main}/${DAEMON_RUST_FOLDER}/`));
    assert.equal(pinnedAgentPython(root, full, platform, { isFile, parentAppDir: main })?.replaceAll('\\', '/'), `${main}/${AGENT_PYTHON_FOLDER}/bin`);
    const node = { platform, appDir: full, exists: isFile, version: () => AGENT_NODE.version };
    assert.equal(pinnedPosixNode(root, { ...node, parentAppDir: main }), `${main}/${DAEMON_NODE_FOLDER}/bin/node`);

    assert.equal(pinnedRust(root, full, platform, { isFile, arch: 'arm64' }), undefined);
    assert.equal(pinnedAgentPython(root, full, platform, { isFile }), undefined);
    assert.equal(pinnedPosixNode(root, node), undefined, 'a main daemon with a folder of its own is still refused (w7193)');
    assert.equal(pinnedPosixNode(root, { ...node, parentAppDir: main, version: () => 'v24.21.0' }), undefined, 'another version is not the pinned one');
  });

  test(`${platform}: a daemon's own copy comes before the main install's`, () => {
    const isFile = () => true;
    assert.ok(pinnedRust('/r', full, platform, { isFile, parentAppDir: main, arch: 'arm64' })?.rustc.replaceAll('\\', '/').startsWith(`${full}/`));
    assert.ok(pinnedAgentPython('/r', full, platform, { isFile, parentAppDir: main })?.replaceAll('\\', '/').startsWith(`${full}/`));
  });
}

test('win32: a full project finds the tools under the shared root; a light one under the main root, never its own', () => {
  const main = 'V:\\ffw';
  const light = 'V:\\ff-wingman';
  const ready = (r: string) => (r === main ? { ok: true, why: '' } : { ok: false, why: `no stamp in ${r}` });
  const appDir = `${light}\\daemon`;
  assert.ok(pinnedRust(main, 'V:\\ff-game\\daemon', 'win32', { ready, arch: 'x64' })?.rustc.startsWith(main), 'full: root is the main root');
  assert.ok(pinnedRust(light, appDir, 'win32', { ready, parentRoot: main, arch: 'x64' })?.rustc.startsWith(main));
  assert.ok(pinnedAgentPython(light, appDir, 'win32', { ready, parentRoot: main })?.startsWith(main));
  const nodeThere = (p: string) => p.startsWith(main);
  assert.ok(agentNodePathDir(light, 'win32', nodeThere, main)?.startsWith(main));

  let why = '';
  assert.equal(pinnedRust(light, appDir, 'win32', { ready, arch: 'x64', why: (w) => (why = w) }), undefined);
  assert.match(why, /no stamp in V:\\ff-wingman/);
  assert.equal(pinnedAgentPython(light, appDir, 'win32', { ready }), undefined);
  assert.equal(agentNodePathDir(light, 'win32', nodeThere), undefined);
});

test('the baseline of a project daemon reads the main install\'s tools and counts them as FF Factory\'s own', () => {
  const { main, full } = POSIX[0];
  const cmds = toolCommands({ root: '/home/u/ffw', appDir: full, parentAppDir: main, platform: 'linux', env: { PATH: '/usr/bin' }, exists: (p) => p.replaceAll('\\', '/').startsWith(`${main}/`) });
  for (const k of ['rustc', 'cargo', 'gh', 'uv', 'agentPython']) assert.ok(cmds[k][0].replaceAll('\\', '/').startsWith(`${main}/`), `${k}: ${cmds[k][0]}`);
  const gh = `${main}/${DAEMON_GH_FOLDER}/bin/gh`;
  assert.equal(toolSource(gh, { root: '/home/u/ff-wingman', appDir: '/home/u/ff-wingman/daemon', parentAppDir: main, home: '/home/u', platform: 'linux' }), 'ffw');
  assert.equal(toolSource(gh, { root: '/home/u/ff-wingman', appDir: '/home/u/ff-wingman/daemon', home: '/home/u', platform: 'linux' }), 'profile');
});

test('the guard\'s trusted python of a project daemon is the main install\'s, which its fence.json names, on every OS', (t) => {
  const dir = fs.realpathSync(tmpDir('w11595-py-', t));
  const main = path.join(dir, 'ffw', 'daemon');
  const child = path.join(dir, 'ff-game', 'daemon');
  fs.mkdirSync(child, { recursive: true });
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const own = daemonOwnPythonPath(main, platform, path.join);
    const ask = () => trustedPython({ workerEnv: {}, host: { PATH: '' }, root: path.join(dir, 'ffw'), appDir: child, platform, P: path, exists: (p) => p === own });
    fs.rmSync(childFenceFile(child), { force: true });
    assert.ok('error' in ask(), platform);
    fs.writeFileSync(childFenceFile(child), JSON.stringify({ secrets: [], codeAppDir: main }));
    const got = ask();
    assert.equal('python' in got && got.python, own, platform);
  }
});

test('the fences give back exactly the main install\'s code and pinned tool folders, read only; its secrets stay closed', () => {
  const root = path.resolve('/home/u/ffw');
  const main = path.join(root, 'daemon');
  const child = path.resolve('/home/u/ff-game/daemon');
  const args = readLockArgs({ root, appDir: child, codeAppDir: main });
  const after = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
  const inMain = (l: string[]) => l.filter((p) => p.startsWith(main + path.sep)).sort();
  const shared = readLockArgs({ root, appDir: child }).flatMap((a, i, l) => (a === '--read' ? [l[i + 1]] : []));
  assert.ok(after('--no-read').includes(main), "the main install's folder itself stays closed");
  assert.deepEqual(inMain(after('--read').filter((p) => !shared.includes(p))), [...new Set(codeReadBack(main).filter((p) => !shared.includes(p)))].sort());
  assert.deepEqual(codeReadBack(main), ['app', 'code', ...PINNED_TOOL_FOLDERS].map((f) => path.join(main, f)));
  for (const f of PINNED_TOOL_FOLDERS) assert.ok(FENCE_READ_ALLOW.includes(f), `${f}: a main daemon's workers keep it`);
  for (const closed of ['daemon.json', 'gh-app', 'hosts', 'secrets']) assert.ok(!codeReadBack(main).some((p) => path.basename(p) === closed), closed);

  const macRoot = '/Users/u/ffw';
  const profile = (codeAppDir?: string) => seatbeltProfile({ kind: 'seatbelt', root: macRoot, appDir: '/Users/u/ff-game/daemon', codeAppDir, home: '/Users/u', darwinTemp: '/var/folders/x/T', darwinCache: '/var/folders/x/C' });
  const lines = (s: string) => new Set(s.split('\n'));
  const without = lines(profile());
  const added = [...lines(profile(`${macRoot}/daemon`))].filter((l) => !without.has(l));
  assert.ok(added.length > 0);
  for (const l of added) assert.ok(codeReadBack(`${macRoot}/daemon`, path.posix.join).some((p) => l.includes(`(subpath "${p}")`)), l);
  for (const f of PINNED_TOOL_FOLDERS) assert.ok(profile(`${macRoot}/daemon`).includes(`(subpath "${macRoot}/daemon/${f}")`), f);

  const probe = readFenceProbeTargets({ root, appDir: child, codeAppDir: main, secrets: [], allowBack: FENCE_READ_ALLOW, exists: () => true, linux: false });
  for (const f of PINNED_TOOL_FOLDERS) assert.ok(probe.open.includes(path.join(main, f)), `the probe opens ${f}`);
});

test('the status names a missing tool, and only then; it is no drift and no gap to the standard', () => {
  const ready = { rust: { found: '/m/rustc' }, node: { found: '/m/node' } };
  const missing = { rust: { why: 'no file at /m/rustc' }, node: { found: '/m/node' }, uv: {} };
  assert.equal(projectToolsFlag(ready), PROJECT_TOOLS_READY);
  assert.equal(projectToolsFlag(missing), 'missing: rust, uv');
  assert.match(projectToolsLogLine(ready), /^project tools \(w11595\): ready: rust \/m\/rustc; node \/m\/node$/);
  assert.match(projectToolsLogLine(missing), /NOT READY: .*rust \(no file at \/m\/rustc\), uv \(not found\)/);
  assert.equal(projectToolsLine(undefined), undefined);
  assert.equal(projectToolsLine({ [PROJECT_TOOLS_FLAG]: PROJECT_TOOLS_READY }), undefined);
  assert.match(projectToolsLine({ [PROJECT_TOOLS_FLAG]: 'missing: rust, uv' })!, /^NOT READY for this project's work: .*missing: rust, uv/);
  const of = (id: string, v: string) => ({ id, platform: 'linux' as const, baseline: { tools: {}, flags: { [PROJECT_TOOLS_FLAG]: v } } });
  assert.equal(baselineDrift([of('a', 'ok'), of('b', 'missing: rust')]).size, 0);
  assert.deepEqual(standardGaps('linux', { [PROJECT_TOOLS_FLAG]: 'missing: rust' }), []);
});

interface Side {
  slotEnv(spec: { cwd: string }): Record<string, string>;
  cfg: DaemonConfig;
  compileEnv: CompileCacheEnvSource;
  addProjectTools(b: MachineBaseline): Promise<MachineBaseline>;
  loadGate: { stop(): void };
}

/** A main daemon and a full project's daemon beside it, as childDaemons.ts sets them up. */
function computer(t: TestContext) {
  const dir = fs.realpathSync(tmpDir('w11595-', t));
  const root = path.join(dir, 'ffw');
  const appDir = path.join(root, 'daemon');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'root.json'), '{}');
  RUNNER_RIG.runners = async () => [];
  t.after(() => delete RUNNER_RIG.runners);
  const base = { claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, leftovers: false };
  const mainCfg = withRootDefaults({ portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 't', root, appDir, repoPath: path.join(root, 'repo'), ...base } as unknown as DaemonConfig);
  const childCfg = withRootDefaults({ ...fullChildConfig(mainCfg, 'game', 2, path.join(dir, 'ff-game')), token: 't', ...base, compileCache: { off: true } } as unknown as DaemonConfig);
  fs.mkdirSync(childCfg.appDir!, { recursive: true });
  fs.writeFileSync(childFenceFile(childCfg.appDir!), JSON.stringify({ secrets: [], codeAppDir: appDir }));
  const start = (cfg: DaemonConfig): Side => {
    const d = new Daemon(cfg, () => assert.fail('no agent starts here'), { stats: async () => ({}), usage: async () => undefined } as unknown as Probes) as unknown as Side;
    t.after(() => d.loadGate.stop());
    return d;
  };
  const light = (): Side => {
    const cfg = withRootDefaults({ ...childConfig(mainCfg, 'light', 2, path.join(dir, 'ff-light')), token: 't', ...base } as unknown as DaemonConfig);
    fs.mkdirSync(cfg.appDir!, { recursive: true });
    fs.writeFileSync(childFenceFile(cfg.appDir!), JSON.stringify({ secrets: [], codeAppDir: appDir }));
    return start(cfg);
  };
  return { root, appDir, childAppDir: childCfg.appDir!, main: () => start(mainCfg), project: () => start(childCfg), light };
}

const place = (file: string, text = '') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
};

test('a real project daemon puts the main install\'s tools on its workers\' PATH and copies none; without Rust it says so', { skip: process.platform === 'win32' ? 'the Windows copies are stamped whole trees; the win32 test above covers their paths' : false }, async (t) => {
  const pc = computer(t);
  place(path.join(pc.appDir, DAEMON_NODE_FOLDER, 'bin', 'node'), `#!/bin/sh\necho ${AGENT_NODE.version}\n`);
  place(path.join(pc.appDir, AGENT_PYTHON_FOLDER, 'bin', 'python3'));
  place(path.join(pc.appDir, DAEMON_GIT_LFS_FOLDER, 'git-lfs'));
  place(path.join(pc.appDir, DAEMON_GIT_LFS_FOLDER, '.ff-pinned'));
  const flagOf = async (d: Side) => (await d.addProjectTools({ tools: {}, flags: {} })).flags[PROJECT_TOOLS_FLAG];

  assert.match(await flagOf(pc.project()), /^missing: rust, uv, gh/, 'found tools are not named');

  let rustc = '';
  pinnedRust(pc.root, pc.appDir, process.platform, { isFile: (p) => (p.endsWith('rustc') && (rustc = p), true) });
  place(rustc);
  place(path.join(path.dirname(rustc), 'cargo'));
  const project = pc.project();
  const env = project.slotEnv({ cwd: pc.root });
  const dirs = env.PATH.split(':');
  for (const d of [path.dirname(rustc), path.join(pc.appDir, DAEMON_NODE_FOLDER, 'bin'), path.join(pc.appDir, AGENT_PYTHON_FOLDER, 'bin'), path.join(pc.appDir, DAEMON_GIT_LFS_FOLDER)]) assert.ok(dirs.includes(d), d);
  assert.equal(env.FF_PINNED_RUST_BIN, path.dirname(rustc));
  assert.doesNotMatch(await flagOf(project), /rust|node|python|git-lfs/);
  assert.deepEqual(fs.readdirSync(pc.childAppDir).filter((f) => PINNED_TOOL_FOLDERS.includes(f)), []);

  const main = pc.main();
  assert.equal(main.slotEnv({ cwd: pc.root }).FF_PINNED_RUST_BIN, path.dirname(rustc), 'the main daemon keeps its own');
  assert.equal(await flagOf(main), undefined, 'a main daemon reports no project state');
});

test('the first look waits for the sccache check, so a placed sccache is not called missing at a daemon start', async (t) => {
  const pc = computer(t);
  const look = async (answer: { ok: boolean; why: string }) => {
    const d = pc.project();
    delete d.cfg.compileCache;
    d.cfg.configFile = undefined;
    d.compileEnv = compileCacheEnvSource(d.cfg, true, () => {}, Date.now, () => new Promise((done) => setTimeout(done, 20, answer)));
    return (await d.addProjectTools({ tools: {}, flags: {} })).flags[PROJECT_TOOLS_FLAG];
  };
  assert.doesNotMatch(await look({ ok: true, why: '' }), /sccache/);
  assert.match(await look({ ok: false, why: 'not placed' }), /sccache/);
});

test("w11612: on Windows a light project daemon gives its workers the main install's Git, and says NOT READY without it", { skip: process.platform !== 'win32' && 'the agents have a Git of their own on Windows only' }, async (t) => {
  const pc = computer(t);
  const light = pc.light() as Side & { agentGitDir(): string | undefined };
  const flag = async () => (await light.addProjectTools({ tools: {}, flags: {} })).flags[PROJECT_TOOLS_FLAG];
  assert.match(await flag(), /^missing: .*\bgit\b/);
  const git = agentGitDir(pc.root);
  place(gitExePath(git));
  place(gitBashPath(git));
  assert.equal(light.agentGitDir(), git);
  assert.doesNotMatch(await flag(), /\bgit\b/);
});

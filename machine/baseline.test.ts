import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_GIT_NO_NODE, AGENT_GIT_REFUSED, agentClaude, pinnedClaude, probeBaseline, resolveTool, toolCommands, toolSource } from './baseline.ts';
import { lowStart } from '../server/lowStart.ts';
import { installHelpersOf } from './installSsh.ts';
import { AGENT_NODE } from '../server/agentNode.ts';
import { AGENT_GIT } from '../server/agentGit.ts';
import { agentPythonDir, agentPythonStamp, pinnedAgentPythonReady } from '../server/agentPython.ts';
import { PINNED_AGY, PINNED_GH, PINNED_GITLEAKS, PINNED_SHELLCHECK, PINNED_UV } from '../server/uvGhPin.ts';
import { DAEMON_RUST_FOLDER, PINNED_RUST, rustToolchainFolder } from '../server/rustPin.ts';
import { pinnedRust } from './sharedCaches.ts';
import { DAEMON_PYTHON } from '../server/daemonPythonPin.ts';
import { BASELINE_TOOLS, FEATURE_KEYS, MIN_TOOLS, NON_FEATURE_KEYS, PINNED_DAEMON_NODE, belowMin, PINNED_TOOLS, ROOT_TOOLS, baselineDrift, daemonNodePinLine, driftLine, pinnedToolsLine, TOOL_UNREAD, featureFlags, flagValue, portalSettings, sanitizeBaseline, versionOf } from '../shared/machineBaseline.ts';
import { tmpDir } from '../server/testTmp.ts';

test('w6603: versionOf reads the version from each tool line, past node warnings', () => {
  assert.equal(versionOf('git version 2.56.1.windows.1\n'), '2.56.1.windows.1');
  assert.equal(versionOf('(node:1) ExperimentalWarning: x\nv24.22.1'), '24.22.1');
  assert.equal(versionOf('2.1.312 (Claude Code)'), '2.1.312');
  assert.equal(versionOf('Python 3.10.11'), '3.10.11');
  assert.equal(versionOf('gh version 2.80.0 (2026-01-01)\nhttps://x'), '2.80.0');
  assert.equal(versionOf(''), 'unknown');
});

test('w6603: flagValue sorts keys and writes the root and home as <root> and <home>', () => {
  assert.equal(flagValue(undefined), 'unset');
  const win = (s: string) => s.replace(/\//g, String.fromCharCode(92));
  assert.equal(flagValue({ b: 1, a: win('F:/ffw/x') }, { root: win('F:/ffw') }), JSON.stringify({ a: win('<root>/x'), b: 1 }));
  assert.equal(flagValue(['/Users/me/ffw/a'], { root: '/Users/me/ffw', home: '/Users/me' }), '["<root>/a"]');
  assert.equal(flagValue('x'.repeat(400)).length, 160);
});

test('w6603: agentClaude prefers the configured one, then the SDK binary, then claude', () => {
  assert.equal(agentClaude('C:/c/claude.exe'), 'C:/c/claude.exe');
  assert.equal(agentClaude(undefined, 'win32', 'x64', () => 'X/sdk/package.json'), path.join('X/sdk', 'claude.exe'));
  assert.equal(agentClaude(undefined, 'darwin', 'arm64', () => 'X/sdk/package.json'), path.join('X/sdk', 'claude'));
  assert.equal(agentClaude(undefined, 'linux', 'x64', () => { throw new Error('nope'); }), 'claude');
});

test('w6603: on Windows the agents\' own node and git are probed when installed', () => {
  const c = toolCommands({ root: 'F:/ffw', claude: 'claude', platform: 'win32', env: {}, exists: () => true });
  assert.match(c.git[0], /tools.git.cmd.git\.exe$/);
  assert.match(c.bash[0], /tools.git.bin.bash\.exe$/);
  assert.equal(c.python[0], 'python');
  const none = toolCommands({ root: 'F:/ffw', claude: 'claude', platform: 'win32', env: { FF_PYTHON: 'P:/py.exe' }, exists: () => false });
  assert.deepEqual([none.agentNode[0], none.git[0], none.python[0]], ['node', 'git', 'P:/py.exe']);
});

test('w6603: probeBaseline reports versions, a missing tool and a failed one', async () => {
  const run = async (cmd: string) => {
    if (cmd === 'uv') throw new Error('spawn uv ENOENT');
    if (cmd === 'gh') return { code: 2, stdout: '', stderr: 'boom' };
    if (cmd === 'agy') return { code: -1, stdout: '', stderr: 'Command failed: agy --version', timedOut: true };
    return { code: 0, stdout: cmd === 'python' ? 'Python 3.12.10' : 'tool 1.2.3', stderr: '' };
  };
  const b = await probeBaseline({ run, cfg: { storeLock: true }, root: 'R', claude: 'claude', platform: 'win32', env: {}, exists: () => false });
  assert.equal(b.tools.python, '3.12.10');
  assert.equal(b.tools.uv, 'missing');
  assert.equal(b.tools.gh, 'failed (exit 2)');
  assert.equal(b.tools.agy, TOOL_UNREAD, 'no answer in time says nothing of the tool');
  assert.equal(b.flags.storeLock, 'true');
  assert.equal(b.flags.workerFence, 'unset');
});

test('w6603: drift compares machines of one OS only, and a lone report is no drift', () => {
  const tools = (python: string) => ({ tools: { python }, flags: { storeLock: 'true' } });
  const d = baselineDrift([
    { id: 'a', platform: 'win32', baseline: tools('3.10.11') },
    { id: 'b', platform: 'win32', baseline: tools('3.12.10') },
    { id: 'c', platform: 'win32', baseline: tools('3.12.10') },
    { id: 'm', platform: 'darwin', baseline: tools('3.9.6') },
  ]);
  assert.equal(d.get('darwin'), undefined);
  assert.deepEqual(d.get('win32'), [{ key: 'tool.python', values: [{ value: '3.12.10', machines: ['b', 'c'] }, { value: '3.10.11', machines: ['a'] }] }]);
  assert.equal(driftLine('a', d.get('win32')), 'tool.python 3.10.11 (3.12.10 on b, c)');
  assert.equal(driftLine('z', d.get('win32')), undefined);
  const p = baselineDrift([
    { id: 'a', platform: 'win32', portal: portalSettings({ belowNormal: true }) },
    { id: 'b', platform: 'win32', portal: portalSettings({}) },
  ]);
  assert.equal(driftLine('b', p.get('win32')), 'portal.belowNormal off (on on a)');
});

test('w6603: sanitizeBaseline keeps short strings only', () => {
  assert.equal(sanitizeBaseline(undefined), undefined);
  assert.deepEqual(sanitizeBaseline({ tools: { git: '2', 'bad key!': 'x', n: 3 }, flags: 'no' }), { tools: { git: '2' }, flags: {} });
  assert.equal(sanitizeBaseline({ tools: { a: 'y'.repeat(999) } })!.tools.a.length, 160);
});

test('w6603 (w6613 review): every DaemonConfig key is in exactly one of FEATURE_KEYS and NON_FEATURE_KEYS', () => {
  const src = fs.readFileSync(new URL('./daemon.ts', import.meta.url), 'utf8');
  const start = src.indexOf('interface DaemonConfig {');
  const body = src.slice(start, src.indexOf('\n}', start));
  const keys = [...body.matchAll(/^ {2}(?:readonly )?([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1]);
  assert.ok(keys.length > 40, `read ${keys.length} keys`);
  const lists = [...FEATURE_KEYS, ...NON_FEATURE_KEYS] as string[];
  for (const k of keys) assert.equal(lists.filter((x) => x === k).length, 1, `DaemonConfig.${k}: add it to FEATURE_KEYS or NON_FEATURE_KEYS`);
  for (const k of lists) assert.ok(keys.includes(k), `${k} is no DaemonConfig key`);
});

test('w6603 (w6613 review): sandboxCacheTrim compares on/off only; sessionSweep is sizing', () => {
  const f = featureFlags({ sandboxCacheTrim: { buildCacheGB: 9 }, sessionSweep: { graceMin: 5 } });
  assert.equal(f.sandboxCacheTrim, 'on');
  assert.equal(featureFlags({ sandboxCacheTrim: false }).sandboxCacheTrim, 'off');
  assert.equal(featureFlags({}).sandboxCacheTrim, 'unset');
  assert.equal(f.sessionSweep, undefined);
  assert.equal(featureFlags({ freezeWatch: false }).freezeWatch, 'false');
});

test('w6603 (w6613 review): the sanitiser caps keys, and a key with three values lists them all', () => {
  const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, 'v']));
  assert.equal(Object.keys(sanitizeBaseline({ tools: many })!.tools).length, 96, "w8275: 96 (a Windows daemon sends 65 flags with install.promptRules and healDeclined)");
  assert.deepEqual(sanitizeBaseline({ tools: { ['x'.repeat(41)]: 'v', 'a.b-c_1': 'v' } })!.tools, { 'a.b-c_1': 'v' });
  const d = baselineDrift(['1', '2', '2', '3'].map((v, i) => ({ id: `m${i}`, platform: 'linux' as const, baseline: { tools: { git: v }, flags: {} } })));
  assert.equal(driftLine('m0', d.get('linux')), 'tool.git 1 (2 on m1, m2; 3 on m3)');
});

test('w6913: a heal\'s declined date is a machine\'s own history, never drift across machines', () => {
  const d = baselineDrift(['2026-11-01', '2026-11-20'].map((v, i) => ({ id: `m${i}`, platform: 'win32' as const, baseline: { tools: {}, flags: { 'install.healDeclined': v, 'install.slotFile': i ? 'stale' : 'ok' } } })));
  assert.equal(driftLine('m0', d.get('win32')), 'flag.install.slotFile ok (stale on m1)');
});

test('w6603: a daemon off its OS pinned node is named, warn only; on every OS since w7004; an unreported node is not', () => {
  assert.equal(daemonNodePinLine('win32', { tools: { daemonNode: '22.17.0' }, flags: {} }), 'daemon node 22.17.0, not the pinned 24.22.1');
  assert.equal(daemonNodePinLine('win32', { tools: { daemonNode: '24.22.1' }, flags: {} }), undefined);
  assert.equal(daemonNodePinLine('win32', { tools: {}, flags: {} }), undefined);
  assert.equal(daemonNodePinLine('win32', undefined), undefined);
  assert.equal(daemonNodePinLine('darwin', { tools: { daemonNode: '26.5.0' }, flags: {} }), 'daemon node 26.5.0, not the pinned 24.22.1');
  assert.equal(daemonNodePinLine(undefined, { tools: { daemonNode: '26.5.0' }, flags: {} }), undefined);
});

test("w6603: the Windows daemon's pin is the agents' pinned node", () => {
  assert.equal(`v${PINNED_DAEMON_NODE.win32}`, AGENT_NODE.version);
});

test("w6603: the installer's helpers outside the root are reported from root.json, and nothing without one", () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'w6603-helpers-'));
  assert.deepEqual(installHelpersOf(root), {});
  assert.deepEqual(installHelpersOf(undefined), {});
  const outside = [
    { kind: 'task', name: 'FFMachineDaemon' },
    { kind: 'firewall-group', name: 'Final Factory player slots' },
    { kind: 'firewall-group', name: 'Final Factory agent node' },
    { kind: 'firewall-group', name: 'Final Factory agent node' },
    { kind: 'authorized-key', name: 'portal' },
  ];
  fs.writeFileSync(path.join(root, 'root.json'), JSON.stringify({ outside }));
  assert.deepEqual(installHelpersOf(root), { 'install.firewallGroups': '2', 'install.portalSsh': 'yes' });
  fs.writeFileSync(path.join(root, 'root.json'), JSON.stringify({ outside: [{ kind: 'task', name: 'FFMachineDaemon' }] }));
  assert.deepEqual(installHelpersOf(root), { 'install.firewallGroups': '0', 'install.portalSsh': 'no' }, 'a join with -NoSsh and no firewall step (w1596)');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6899: with the daemon\'s folder, the baseline probes the python the daemon trusts, and a Store alias alone is missing', async () => {
  const store = 'C:\\Users\\Lothsahn\\AppData\\Local\\Microsoft\\WindowsApps';
  const own = 'F:\\ffw\\daemon\\python-3.13.17\\python.exe';
  const ran: string[] = [];
  const run = async (cmd: string) => {
    ran.push(cmd);
    return { code: 0, stdout: cmd === own ? 'Python 3.13.17' : cmd === 'C:\\Python310\\python.exe' ? 'Python 3.10.11' : 'tool 1.2.3', stderr: '' };
  };
  const o = { run, cfg: {}, root: 'F:\\ffw', appDir: 'F:\\ffw\\daemon', claude: 'claude', platform: 'win32' as NodeJS.Platform };
  // LothLaptop before w6899: only the alias on the PATH. Nothing is run for python, and the value says why.
  const alias = await probeBaseline({ ...o, env: { PATH: store }, exists: (p) => p === `${store}\\python.exe` });
  assert.equal(alias.tools.python, 'missing (only the Microsoft Store alias)');
  assert.ok(!ran.some((c) => /python/i.test(c)), 'the alias is never run');
  assert.equal((await probeBaseline({ ...o, env: { PATH: '' }, exists: () => false })).tools.python, 'missing');
  // BEAST before the update: its PATH python, run by its absolute path; after it, the daemon's own.
  assert.equal((await probeBaseline({ ...o, env: { PATH: 'C:\\Python310' }, exists: (p) => p === 'C:\\Python310\\python.exe' })).tools.python, '3.10.11');
  assert.equal((await probeBaseline({ ...o, env: { PATH: 'C:\\Python310' }, exists: (p) => p === own || p === 'C:\\Python310\\python.exe' })).tools.python, '3.13.17');
  assert.deepEqual(toolCommands({ ...o, env: {}, exists: (p) => p === own }).python, [own, ['--version']]);
});

test("w11610: the baseline asks for the agents' python only where `exists` finds it, though the root really holds a stamped one", async () => {
  // BEAST's worker root is F:\ffw, the made-up root of the w6899 test above: its real, stamped python was run there.
  const root = tmpDir('baseline-w11610-');
  try {
    const python = path.join(agentPythonDir(root), 'python.exe');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, 'python');
    fs.writeFileSync(agentPythonStamp(root), JSON.stringify({ version: DAEMON_PYTHON.version, tree: true, files: { 'python.exe': crypto.createHash('sha256').update('python').digest('hex') } }));
    assert.deepEqual(pinnedAgentPythonReady(root), { ok: true, why: 'stamped' });
    const ran: string[] = [];
    const run = async (cmd: string) => {
      ran.push(cmd);
      return { code: 0, stdout: 'Python 3.13.17', stderr: '' };
    };
    const o = { run, cfg: {}, root, appDir: path.join(root, 'daemon'), claude: 'claude', platform: 'win32' as NodeJS.Platform, env: { PATH: '' } };
    await probeBaseline({ ...o, exists: () => false });
    assert.deepEqual(ran.filter((c) => /python/i.test(c)), []);
    await probeBaseline({ ...o, exists: (p) => p === python });
    assert.deepEqual(ran.filter((c) => /python/i.test(c)), [path.win32.join(agentPythonDir(root), 'python.exe')]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("w7004/w10137: every pinned tool matches the repo's source, and claude is unpinned (tracks the Agent SDK) while staying in ROOT_TOOLS", () => {
  const sh = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'tools.sh'), 'utf8');
  const shVar = (k: string) => new RegExp(`^${k}=(\\S+)$`, 'm').exec(sh)?.[1];
  const sdk = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'), 'utf8')) as { claudeCodeVersion?: string };
  assert.ok(sdk.claudeCodeVersion, 'Agent SDK declares claudeCodeVersion');
  for (const os of ['win32', 'darwin', 'linux'] as const) {
    const pins = PINNED_TOOLS[os];
    assert.equal(`v${pins.daemonNode}`, AGENT_NODE.version, os);
    assert.equal(`v${pins.agentNode}`, AGENT_NODE.version, os);
    assert.equal(pins.python, DAEMON_PYTHON.version, os);
    assert.equal(pins.claude, undefined, `${os}: claude is not hardcoded in PINNED_TOOLS (w10137)`);
    assert.ok(ROOT_TOOLS[os].includes('claude'), `${os}: claude stays in ROOT_TOOLS so agents run it from ffw`);
    assert.ok(ROOT_TOOLS[os].includes('uv') && ROOT_TOOLS[os].includes('gh'), os);
    assert.equal(pins.gh, PINNED_GH.version, os);
    assert.equal(pins.agy, PINNED_AGY.version, os);
    assert.equal(pins.shellcheck, PINNED_SHELLCHECK.version, os);
    assert.equal(pins.gitleaks, PINNED_GITLEAKS.version, os);
    assert.ok(ROOT_TOOLS[os].includes('shellcheck') && ROOT_TOOLS[os].includes('gitleaks') && BASELINE_TOOLS.includes('shellcheck') && BASELINE_TOOLS.includes('gitleaks'), os);
    assert.equal(pins.uv, PINNED_UV.version, os);
    assert.equal(pins.rustc, PINNED_RUST.toolchain, os);
    assert.equal(pins.cargo, PINNED_RUST.toolchain, os);
  }
  assert.equal(`v${PINNED_TOOLS.linux.daemonNode}`, shVar('FF_NODE_VERSION'));
  assert.equal(PINNED_TOOLS.linux.python, shVar('FF_PYTHON_VERSION'));
  assert.equal(`v${PINNED_TOOLS.win32.git}`, AGENT_GIT.tag);
  assert.equal(PINNED_TOOLS.linux.git, undefined);
});

test('w7004: belowMin compares the first three numbers', () => {
  assert.equal(belowMin('2.34.1', '2.39.0'), true);
  assert.equal(belowMin('2.39.5', '2.39.0'), false);
  assert.equal(belowMin('2.40', '2.39.0'), false);
  assert.equal(belowMin('2.9.0', '2.39.0'), true, 'numbers, not text');
  assert.equal(belowMin('3.0.0', '2.39.0'), false);
  assert.equal(belowMin('failed: x', '2.39.0'), undefined);
  assert.deepEqual(Object.keys(MIN_TOOLS.win32), [], 'Windows pins its git');
});

test('w7004: pinnedToolsLine names each tool off its pin or not run from the root, warn only', () => {
  const b = (tools: Record<string, string>) => ({ tools, flags: {} });
  assert.equal(
    pinnedToolsLine('win32', b({ claude: '2.1.312', 'claude.from': 'profile', uv: '0.11.26', 'uv.from': 'profile', gh: '2.102.0', 'gh.from': 'system', python: '3.13.17', 'python.from': 'ffw' })),
    'off the pins: gh 2.102.0, not the pinned 2.106.0, from system; uv 0.11.26, not the pinned 0.13.10, from profile; claude from profile',
  );
  assert.equal(pinnedToolsLine('win32', b({ claude: '2.1.355', 'claude.from': 'ffw', git: '2.56.1.windows.1', 'git.from': 'ffw' })), undefined);
  // git and bash from the system are expected on a Mac or Linux, and their version has no pin there.
  assert.equal(pinnedToolsLine('linux', b({ git: '2.43.0', 'git.from': 'system', bash: '5.2', 'bash.from': 'system' })), undefined);
  assert.equal(pinnedToolsLine('darwin', b({ daemonNode: '26.5.0' })), 'off the pins: daemonNode 26.5.0, not the pinned 24.22.1');
  // A daemon before w7004 reports no .from: versions only.
  assert.equal(pinnedToolsLine('win32', b({ uv: '0.12.3', python: '3.10.11' })), 'off the pins: python 3.10.11, not the pinned 3.13.17; uv 0.12.3, not the pinned 0.13.10');
  assert.equal(pinnedToolsLine('linux', b({ gh: '2.106.0', 'gh.from': 'ffw', uv: '0.13.10', 'uv.from': 'ffw' })), undefined, 'gh and uv on their pins, from the root');
  // w11567: no answer in time says nothing of the tool, here or beside another computer.
  assert.equal(pinnedToolsLine('win32', b({ python: TOOL_UNREAD })), undefined);
  assert.equal(baselineDrift([{ id: 'a', platform: 'win32', baseline: b({ uv: '1' }) }, { id: 'b', platform: 'win32', baseline: b({ uv: TOOL_UNREAD }) }]).size, 0);
  assert.equal(pinnedToolsLine('win32', b({ python: 'missing' })), 'off the pins: python missing, not the pinned 3.13.17');
  assert.equal(pinnedToolsLine(undefined, b({ python: '1' })), undefined);
  // lothsahn's pick: the system git on a Mac or Linux, named below its minimum.
  assert.equal(pinnedToolsLine('linux', b({ git: '2.34.1', 'git.from': 'system' })), 'off the pins: git 2.34.1, below the minimum 2.39.0');
  assert.equal(pinnedToolsLine('darwin', b({ git: '2.39.5', 'git.from': 'system' })), undefined, "Apple's git 2.39.5 is fine");
  assert.equal(pinnedToolsLine('darwin', b({ git: '2.39.0' })), undefined, 'the minimum itself is fine');
  assert.equal(pinnedToolsLine('darwin', b({ git: 'missing' })), undefined, 'no version: not named for the minimum');
  assert.equal(pinnedToolsLine('win32', b({ git: '2.30.0.windows.1', 'git.from': 'ffw' })), 'off the pins: git 2.30.0.windows.1, not the pinned 2.56.1.windows.1', 'Windows: the pin, no minimum');
  assert.equal(pinnedToolsLine('win32', undefined), undefined);
});

test('w7004: toolSource puts the root and the daemon folder before the home, on each OS', () => {
  const w = (s: string) => s.replace(/\//g, '\\');
  assert.equal(toolSource(w('F:/ffw/tools/node/node.exe'), { root: w('F:/ffw'), home: w('C:/Users/me'), platform: 'win32' }), 'ffw');
  assert.equal(toolSource(w('f:/FFW/daemon/x.exe'), { root: w('F:/ffw'), platform: 'win32' }), 'ffw');
  assert.equal(toolSource(w('C:/Users/me/.local/bin/claude.exe'), { root: w('F:/ffw'), home: w('C:/Users/me'), platform: 'win32' }), 'profile');
  assert.equal(toolSource(w('C:/Program Files/GitHub CLI/gh.exe'), { root: w('F:/ffw'), home: w('C:/Users/me'), platform: 'win32' }), 'system');
  assert.equal(toolSource(w('F:/ffwx/gh.exe'), { root: w('F:/ffw'), platform: 'win32' }), 'system');
  assert.equal(toolSource('/Users/me/ffw/tools/uv/uv', { root: '/Users/me/ffw', home: '/Users/me', platform: 'darwin' }), 'ffw');
  assert.equal(toolSource('/Users/me/.local/bin/uv', { root: '/Users/me/ffw', home: '/Users/me', platform: 'darwin' }), 'profile');
  assert.equal(toolSource('/opt/homebrew/bin/gh', { root: '/Users/me/ffw', home: '/Users/me', platform: 'darwin' }), 'system');
  assert.equal(toolSource('/usr/bin/git', { appDir: '/home/me/ffw/daemon', home: '/home/me', platform: 'linux' }), 'system');
});

test('w7004: resolveTool takes a path as it is, else the first PATH match (with PATHEXT on Windows)', () => {
  const w = (s: string) => s.replace(/\//g, '\\');
  const have = (...f: string[]) => (p: string) => f.includes(p);
  assert.equal(resolveTool(w('C:/a/claude.exe'), {}, 'win32', have()), w('C:/a/claude.exe'));
  assert.equal(resolveTool('uv', { Path: `${w('C:/x')};${w('C:/y')}` }, 'win32', have(w('C:/y/uv.exe'), w('C:/x/uv'))), w('C:/y/uv.exe'));
  assert.equal(resolveTool('gh', { PATH: '/a:/b' }, 'linux', have('/b/gh')), '/b/gh');
  assert.equal(resolveTool('gh', { PATH: '/a' }, 'linux', have()), undefined);
  assert.equal(resolveTool('', { PATH: '/a' }, 'linux', have('/a/')), undefined);
});

test('w7004: probeBaseline reports where each tool that ran is', async () => {
  const run = async () => ({ code: 0, stdout: 'tool 1.2.3', stderr: '' });
  const exists = (p: string) => ['/r/tools/uv/uv', '/home/me/.local/bin/gh'].includes(p);
  const b = await probeBaseline({ run, cfg: {}, root: '/r', home: '/home/me', claude: '/home/me/.local/bin/claude', platform: 'linux', env: { PATH: '/r/tools/uv:/home/me/.local/bin' }, exists, daemonExe: '/r/node/bin/node', helperWaitMs: 1 });
  assert.equal(b.tools['uv.from'], 'ffw');
  assert.equal(b.tools['gh.from'], 'profile');
  assert.equal(b.tools['claude.from'], 'profile');
  assert.equal(b.tools['daemonNode.from'], 'ffw');
  assert.equal(b.tools['git.from'], undefined);
});

test('w7004 step 3b: the uv probe is the pinned uv once it is placed, else the one on PATH', () => {
  const app = '/w/daemon';
  const pin = (f: string) => path.join(app, 'uv-0.13.10', f);
  const both = (p: string) => p === pin('uv') || p === pin('uvx');
  for (const platform of ['darwin', 'linux'] as const) {
    assert.equal(toolCommands({ root: '/w', appDir: app, platform, exists: both }).uv[0], pin('uv'), platform);
    assert.equal(toolCommands({ root: '/w', appDir: app, platform, exists: (p) => p === pin('uv') }).uv[0], 'uv', `${platform}: no uvx beside it`);
  }
  assert.equal(toolCommands({ platform: 'linux', exists: both }).uv[0], 'uv', 'no root or daemon folder: PATH');
  // Windows: only a copy whose whole-tree stamp checks (none here).
  assert.equal(toolCommands({ root: tmpDir('uvprobe-'), appDir: app, platform: 'win32', exists: () => true }).uv[0], 'uv');
});

test('w7004 step 4: the gh probe is the pinned gh once it is placed, else the one on PATH', () => {
  const app = '/w/daemon';
  const gh = path.join(app, 'gh-2.106.0', 'bin', 'gh');
  for (const platform of ['darwin', 'linux'] as const) {
    assert.equal(toolCommands({ root: '/w', appDir: app, platform, exists: (p) => p === gh }).gh[0], gh, platform);
    assert.equal(toolCommands({ root: '/w', appDir: app, platform, exists: () => false }).gh[0], 'gh', `${platform}: not placed`);
  }
  assert.equal(toolCommands({ platform: 'linux', exists: () => true }).gh[0], 'gh', 'no root or daemon folder: PATH');
  assert.equal(toolCommands({ root: tmpDir('ghprobe-'), appDir: app, platform: 'win32', exists: () => true }).gh[0], 'gh', 'Windows: no stamped copy');
});

test('w7004 step 5: pinnedClaude is the Agent SDK\'s own binary for this OS when it is a file, else undefined and why', () => {
  const whys: string[] = [];
  const why = (w: string) => void whys.push(w);
  const ids: string[] = [];
  const resolve = (id: string) => (ids.push(id), 'X/sdk/package.json');
  assert.equal(pinnedClaude('win32', 'x64', { resolve, isFile: () => true }), path.join('X/sdk', 'claude.exe'));
  assert.equal(pinnedClaude('darwin', 'arm64', { resolve, isFile: () => true }), path.join('X/sdk', 'claude'));
  assert.deepEqual(ids, ['@anthropic-ai/claude-agent-sdk-win32-x64/package.json', '@anthropic-ai/claude-agent-sdk-darwin-arm64/package.json']);
  assert.equal(pinnedClaude('linux', 'x64', { resolve, isFile: () => false, why }), undefined);
  assert.equal(pinnedClaude('linux', 'riscv', { resolve: () => { throw new Error('nope'); }, why }), undefined);
  assert.deepEqual(whys, [`no file at ${path.join('X/sdk', 'claude')}`, 'no @anthropic-ai/claude-agent-sdk-linux-riscv installed']);
  const own = pinnedClaude();
  if (own) assert.equal(own, agentClaude(undefined), 'here: the binary the SDK starts by itself');
});

test('w7004 step 5: every claude the daemon picks for its agents (Medium, the Low copy, the usage probe, the baseline) is its one decision, and agents never update it', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'daemon.ts'), 'utf8');
  const uses = src.split('\n').filter((l) => /this\.cfg\.claude\b/.test(l));
  assert.equal(uses.length, 2, `only agentClaude() reads daemon.json claude: ${uses.join(' | ')}`);
  assert.ok(src.includes('(spec.claudeExecutable ?? this.agentClaude())'), 'Medium agents');
  assert.ok(src.includes('return this.agentClaude() ?? '), 'the Low copy');
  assert.ok(src.includes('this.probes.usage(this.agentClaude())'), 'the usage probe');
  assert.ok(src.includes("run(agentClaude(this.agentClaude()), ['--version']") && src.includes('claude: this.agentClaude(), agentPython: this.agentPythonDir() ?? null, rust: this.pinnedRustDecision() ?? null, node: this.pinnedNodeDecision() ?? null })'), 'the hello and baseline probes');
  assert.ok(src.includes("const off = this.cfg.pinnedClaude === 'off';"), 'the emergency switch');
  assert.ok(src.includes('...NO_CLAUDE_UPDATES, ...(claudeExecutable ? { [AGENT_CLAUDE_ENV]: claudeExecutable } : {}), ...lowVars'), "every agent's env: no claude updates, and the claude it runs for ff-pr (w7004 step 7)");
});

test("w7004 step 6 (w7110 review): the baseline's agentPython line uses the daemon's decision, never checking the stamp again", () => {
  const seen: string[] = [];
  const exists = (p: string) => (seen.push(p), true);
  const placed = toolCommands({ root: 'X:/w', appDir: 'X:/w/app', platform: 'win32', env: {}, exists, agentPython: 'X:\\w\\tools\\python' });
  assert.deepEqual(placed.agentPython, ['X:\\w\\tools\\python\\python.exe', ['--version']]);
  const none = toolCommands({ root: 'X:/w', appDir: 'X:/w/app', platform: 'win32', env: { PATH: 'C:\\Py' }, exists: () => true, agentPython: null });
  assert.notEqual(none.agentPython[0], 'X:\\w\\tools\\python\\python.exe', 'none placed: the python on PATH');
  assert.ok(!seen.some((p) => /python\.json$/.test(p)), 'no stamp read');
  const src = fs.readFileSync(path.join(import.meta.dirname, 'daemon.ts'), 'utf8');
  assert.equal(src.split('agentPython: this.agentPythonDir() ?? null').length - 1, 2, 'both daemon probes pass it');
});

test('w8987: versionOf reads shellcheck\'s `version:` line (its first line is its name) and gitleaks\' bare number', () => {
  assert.equal(versionOf('ShellCheck - shell script analysis tool\nversion: 0.11.0\nlicense: GNU General Public License, version 3\nwebsite: https://www.shellcheck.net\n'), '0.11.0');
  assert.equal(versionOf('gitleaks version 8.30.1\n'), '8.30.1');
  assert.equal(versionOf('8.30.1\n'), '8.30.1');
});

test('w7004: versionOf reads the version from rustc and cargo, past the commit and date', () => {
  assert.equal(versionOf('rustc 1.94.0 (4a4ef493e 2026-03-02)\n'), '1.94.0');
  assert.equal(versionOf('cargo 1.94.0 (85eff7c80 2026-01-15)\n'), '1.94.0');
  assert.equal(versionOf('rustc 1.95.0-nightly (abc123def 2026-04-01)'), '1.95.0-nightly');
});

test('w7004: rustc and cargo are reported and checked against the pinned toolchain on every OS, from the root', () => {
  assert.deepEqual(BASELINE_TOOLS.slice(-2), ['rustc', 'cargo']);
  for (const os of ['win32', 'darwin', 'linux'] as const) {
    assert.ok(ROOT_TOOLS[os].includes('rustc') && ROOT_TOOLS[os].includes('cargo'), os);
    assert.equal(PINNED_TOOLS[os].rustc, PINNED_RUST.toolchain, os);
    assert.equal(PINNED_TOOLS[os].cargo, PINNED_RUST.toolchain, os);
  }
  const sh = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'tools.sh'), 'utf8');
  assert.equal(PINNED_TOOLS.linux.rustc, /^FF_RUST_TOOLCHAIN=(\S+)$/m.exec(sh)?.[1]);
  const b = (tools: Record<string, string>) => ({ tools, flags: {} });
  assert.equal(pinnedToolsLine('linux', b({ rustc: '1.94.0', 'rustc.from': 'ffw', cargo: '1.94.0', 'cargo.from': 'ffw' })), undefined, 'on the pin, from the root');
  assert.equal(
    pinnedToolsLine('linux', b({ rustc: '1.85.0', 'rustc.from': 'profile', cargo: 'missing' })),
    'off the pins: rustc 1.85.0, not the pinned 1.94.0, from profile; cargo missing, not the pinned 1.94.0',
  );
});

test('w7004: the rustc and cargo probes are the pinned toolchain once it is placed, else the ones on PATH', () => {
  const app = '/w/daemon';
  const arch = 'x64';
  const bin = path.join(app, DAEMON_RUST_FOLDER, 'rustup', 'toolchains', rustToolchainFolder(`linux-${arch}`), 'bin');
  const both = (p: string) => p === path.join(bin, 'rustc') || p === path.join(bin, 'cargo');
  assert.deepEqual(pinnedRust('/w', app, 'linux', { isFile: both, arch }), { rustc: path.join(bin, 'rustc'), cargo: path.join(bin, 'cargo') });
  const whys: string[] = [];
  assert.equal(pinnedRust('/w', app, 'linux', { isFile: (p) => p === path.join(bin, 'rustc'), arch, why: (w) => whys.push(w) }), undefined, 'no cargo beside rustc');
  assert.match(whys[0]!, /no file at .*cargo$/);
  assert.equal(pinnedRust('/w', app, 'linux', { isFile: both, arch: 'riscv64', why: (w) => whys.push(w) }), undefined);
  assert.match(whys[1]!, /no pinned rustup 1\.29\.3 build for linux-riscv64/);
  assert.equal(pinnedRust('/w', app, 'freebsd' as NodeJS.Platform, { isFile: both, arch }), undefined);
  if (process.arch === 'x64') {
    const c = toolCommands({ root: '/w', appDir: app, platform: 'linux', exists: both });
    assert.deepEqual([c.rustc, c.cargo], [[path.join(bin, 'rustc'), ['--version']], [path.join(bin, 'cargo'), ['--version']]]);
    assert.deepEqual([toolCommands({ root: '/w', appDir: app, platform: 'linux', exists: () => false }).rustc[0], toolCommands({ platform: 'linux', exists: both }).cargo[0]], ['rustc', 'cargo'], 'not placed, or no root or daemon folder: PATH');
  }
  // Windows: the toolchain's bin only when its whole-tree stamp checks (agentRust.ts pinnedRustReady), here told.
  const BS = String.fromCharCode(92);
  const win = (f: string) => ['X:', 'w', 'tools', 'rust', 'rustup', 'toolchains', '1.94.0-x86_64-pc-windows-msvc', 'bin', f].join(BS);
  assert.deepEqual(pinnedRust('X:/w', 'X:/w/app', 'win32', { ready: () => ({ ok: true, why: 'stamped' }), arch }), { rustc: win('rustc.exe'), cargo: win('cargo.exe') });
  const not: string[] = [];
  assert.equal(pinnedRust('X:/w', 'X:/w/app', 'win32', { ready: () => ({ ok: false, why: 'none there' }), arch, why: (w) => not.push(w) }), undefined);
  assert.deepEqual(not, ['none there']);
  assert.equal(pinnedRust(undefined, 'X:/w/app', 'win32', { arch }), undefined, 'no root');
  assert.equal(toolCommands({ root: tmpDir('rustprobe-'), appDir: app, platform: 'win32', exists: () => true }).rustc[0], 'rustc', 'Windows: no stamped copy');
});

test("w7004: the baseline's rustc and cargo lines use the daemon's decision, never checking the Windows tree's stamp again", async () => {
  const seen: string[] = [];
  const exists = (p: string) => (seen.push(p), true);
  const rust = { rustc: 'X:/w/rustc.exe', cargo: 'X:/w/cargo.exe' };
  const placed = toolCommands({ root: 'X:/w', appDir: 'X:/w/app', platform: 'win32', env: {}, exists, rust });
  assert.deepEqual([placed.rustc, placed.cargo], [['X:/w/rustc.exe', ['--version']], ['X:/w/cargo.exe', ['--version']]]);
  const none = toolCommands({ root: 'X:/w', appDir: 'X:/w/app', platform: 'win32', env: {}, exists: () => true, rust: null });
  assert.deepEqual([none.rustc[0], none.cargo[0]], ['rustc', 'cargo'], 'none placed: PATH');
  assert.ok(!seen.some((p) => /rust\.json$/.test(p)), 'no stamp read');
  const ran: string[] = [];
  const run = async (cmd: string) => {
    ran.push(cmd);
    return { code: 0, stdout: cmd.includes('rustc') ? 'rustc 1.94.0 (4a4ef493e 2026-03-02)' : cmd.includes('cargo') ? 'cargo 1.94.0 (85eff7c80 2026-01-15)' : 'tool 1.2.3', stderr: '' };
  };
  const b = await probeBaseline({ run, cfg: {}, root: 'X:/w', platform: 'win32', env: {}, exists: () => false, rust });
  assert.deepEqual([b.tools.rustc, b.tools.cargo], ['1.94.0', '1.94.0']);
  assert.ok(ran.includes('X:/w/rustc.exe') && ran.includes('X:/w/cargo.exe'));
  const src = fs.readFileSync(path.join(import.meta.dirname, 'daemon.ts'), 'utf8');
  assert.equal(src.split('rust: this.pinnedRustDecision() ?? null').length - 1, 2, 'both daemon probes pass it');
});

test("w11555, w11612: the agents' own git and bash are asked for their versions without this daemon's tokens", async () => {
  const kept = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'secret';
  try {
    const seen: { cmd: string; env?: NodeJS.ProcessEnv }[] = [];
    await probeBaseline({
      run: async (cmd: string, _a: string[], o: { env?: NodeJS.ProcessEnv }) => (seen.push({ cmd, env: o.env }), { code: 0, stdout: '1.2.3', stderr: '' }),
      cfg: {}, root: 'F:/ffw', claude: 'claude', platform: 'win32', env: {}, exists: () => true,
    } as never);
    for (const exe of [/git\.exe$/, /bash\.exe$/]) {
      const at = seen.find((s) => exe.test(s.cmd));
      assert.ok(at?.env, `${exe}: ${seen.map((s) => s.cmd).join()}`);
      assert.equal(at.env.GH_TOKEN, undefined, at.cmd);
    }
  } finally {
    if (kept === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = kept;
  }
});

test("w11616: the agents' git and bash start as agentGitStart says, or not at all; no other tool does", async () => {
  const probe = async (agentGitStart: (argv: string[]) => string[] | undefined) => {
    const ran: string[][] = [];
    const run = async (cmd: string, args: string[]) => (ran.push([cmd, ...args]), { code: 0, stdout: '1.2.3', stderr: '' });
    const { tools } = await probeBaseline({ run, agentGitStart, cfg: {}, root: 'F:/ffw', claude: 'claude', platform: 'win32', env: {}, exists: () => true } as never);
    return { ran, tools };
  };
  const low = await probe((argv) => lowStart('LOW', argv));
  const through = low.ran.filter((a) => a[0] === 'LOW').map((a) => a.slice(4));
  assert.deepEqual(through.map((a) => [path.basename(a[0].replaceAll('\\', '/')), ...a.slice(1)]).sort(), [['bash.exe', '--version'], ['git.exe', '--version']]);
  assert.deepEqual([low.tools.git, low.tools.bash], ['1.2.3', '1.2.3']);
  assert.ok(!low.ran.some((a) => a[0] !== 'LOW' && /(git|bash)\.exe$/.test(a[0])));
  const none = await probe(() => undefined);
  assert.deepEqual([none.tools.git, none.tools.bash], [AGENT_GIT_NO_NODE, AGENT_GIT_NO_NODE]);
  assert.ok(!none.ran.some((a) => /(git|bash)\.exe$/.test(a[0])));
});

test("w11612: the agents' Git with a problem is not run, only named; a light project daemon probes the main install's", () => {
  const at = (o: Parameters<typeof toolCommands>[0]) => toolCommands({ platform: 'win32', env: {}, ...o });
  const refused = at({ root: 'F:/ffw', exists: () => true, gitProblem: () => 'a link' });
  for (const n of ['git', 'bash']) assert.deepEqual(refused[n], ['', [AGENT_GIT_REFUSED]]);
  const light = at({ root: 'F:/ff-x', parentRoot: 'F:/ffw', exists: (p) => path.resolve(p).startsWith(path.resolve('F:/ffw') + path.sep) });
  assert.match(light.git[0], /ffw[\\/]tools[\\/]git[\\/]cmd[\\/]git\.exe$/);
  assert.match(light.bash[0], /ffw[\\/]tools[\\/]git[\\/]bin[\\/]bash\.exe$/);
});

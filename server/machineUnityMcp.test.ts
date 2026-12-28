import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { McpScopes, mcpHomeStatusDir, mcpStatusDir, resolveUnityMcpServer, scopedUnityMcp, withPinnedUvx } from '../machine/unityMcp.ts';
import { Daemon, type Probes } from '../machine/daemon.ts';
import { DAEMON_PYTHON_FOLDER } from './daemonPythonPin.ts';
import { realPoolDeps } from '../machine/sandboxes.ts';
import { buildOptions, type LaunchSpec } from './launch.ts';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents, WORKER_HIDDEN_SKILLS } from './agents.ts';
import { Identity } from './identity.ts';
import type { Config } from './config.ts';
import type { MachineSandbox, SessionInfo } from '../shared/types.ts';
import { useFakeVault } from './testVault.ts';
import { tmpDir } from './testTmp.ts';

// Every Claude process runs on a vault token (w1078): these tests start orchestrators, workers or standing agents.
useFakeVault();

// Daemons started here keep their Unity slots mailbox in a folder of their own, not the real one in the home folder.
process.env.FF_UNITY_SLOTS = tmpDir('ff-slots-');

/**
 * The Unity MCP bridge for machine agents (docs/machines.md, "Unity MCP"): which server the daemon runs, each place's
 * own status folder, and the portal asking for it for main-clone and sandbox agents alike.
 */

const tmpdir = (t: { after: (fn: () => void) => void }, name: string) => {
  return tmpDir(`ffsb-${name}-`, t);
};

const UVX = { command: 'C:\\Users\\u\\.local\\bin\\uvx.exe', args: ['--offline', '--from', 'mcpforunityserver==10.0.0', 'mcp-for-unity'] };
const PRE = { command: 'C:/Users/u/.local/bin/uvx.exe', args: ['--prerelease', 'explicit', '--from', 'mcpforunityserver>=0.0.0a0', 'mcp-for-unity'] };

test("machine unity mcp: the server is daemon.json's, else the machine's own Claude Code entry (the clone's, user-wide, most used)", (t) => {
  const dir = tmpdir(t, 'mcpresolve');
  const file = path.join(dir, '.claude.json');
  const write = (j: unknown) => fs.writeFileSync(file, '\uFEFF' + JSON.stringify(j));
  const stdio = (s: typeof UVX) => ({ UnityMCP: { type: 'stdio', ...s, env: {} } });

  // LothDesktop as found (2026-09-29): three other clones registered, the main clone (D:\work\mainrepo) not.
  write({ mcpServers: {}, projects: { 'D:/work/FinalFactory': { mcpServers: stdio(UVX) }, 'D:/work/FinalFactoryMaster': { mcpServers: stdio(UVX) }, 'D:/work/FinalFactory2': { mcpServers: stdio(PRE) }, 'D:/work/other': {} } });
  const most = resolveUnityMcpServer(undefined, 'D:\\work\\mainrepo', file);
  assert.deepEqual(most.server, UVX, 'the one most projects use');
  assert.match(most.source, /used by 2 project/);

  // The main clone's own entry wins, whatever the slashes and case.
  write({ mcpServers: { UnityMCP: { ...UVX } }, projects: { 'd:/work/mainrepo': { mcpServers: stdio(PRE) } } });
  assert.deepEqual(resolveUnityMcpServer(undefined, 'D:\\work\\mainrepo\\', file).server, PRE);
  // Then a user-wide one.
  write({ mcpServers: { UnityMCP: { ...PRE, env: { A: '1' } } }, projects: { 'D:/work/FinalFactory': { mcpServers: stdio(UVX) } } });
  assert.deepEqual(resolveUnityMcpServer(undefined, 'D:\\work\\mainrepo', file).server, { ...PRE, env: { A: '1' } });
  // daemon.json's before any of them.
  assert.deepEqual(resolveUnityMcpServer({ command: 'uvx', args: ['x'] }, 'D:\\work\\mainrepo', file).server, { command: 'uvx', args: ['x'] });

  // An http entry, none, or no file: no server (and it says why).
  write({ projects: { 'D:/work/FinalFactory': { mcpServers: { UnityMCP: { type: 'http', url: 'http://localhost:8080/mcp' } } } } });
  assert.equal(resolveUnityMcpServer(undefined, 'D:\\work\\mainrepo', file).server, undefined);
  assert.match(resolveUnityMcpServer(undefined, 'D:\\work\\mainrepo', path.join(dir, 'missing.json')).source, /no .*missing\.json/);

  // Scoped: the place's own status folder, the entry's env kept.
  const d = path.join('D:\\ff', 'unity-mcp', 'sb1');
  assert.deepEqual(scopedUnityMcp({ ...UVX, env: { A: '1' } }, 'D:\\ff', 'sb1', false).env, { A: '1', UNITY_MCP_STATUS_DIR: d, FF_UNITY_MCP: '1' }, 'w5650 off: the env before it');
  assert.deepEqual(scopedUnityMcp({ ...UVX, env: { A: '1' } }, 'D:\\ff', 'sb1', true, 'win32').env, { A: '1', UNITY_MCP_STATUS_DIR: d, FF_UNITY_MCP: '1', USERPROFILE: d, HOME: d }, "w5650: Path.home()/.unity-mcp is its own editor's copy");
  for (const plat of ['darwin', 'linux'] as const) {
    assert.deepEqual(scopedUnityMcp({ ...UVX, env: { A: '1' } }, 'D:\\ff', 'sb1', true, plat).env, { A: '1', UNITY_MCP_STATUS_DIR: d, FF_UNITY_MCP: '1' }, `w5677: ${plat} keeps its home (uv finds its Pythons and config under $HOME)`);
  }
  assert.equal(mcpHomeStatusDir('D:\\ff', 'sb1'), path.join(d, '.unity-mcp'));
});

test("w6947: on Windows the scoped server's uv runs the daemon's own Python, never the Microsoft Store alias on PATH", () => {
  // LothLaptop, 2026-11-29: the only python on PATH was the Store alias, whose base interpreter is under the person's
  // AppData; from the moved home uv found no managed Python, took the alias, and the server died ("Broken Python
  // trampoline", exit 2; "Python was not found", exit 49) at every Low agent's start.
  const alias = 'C:\\Users\\Lothsahn\\AppData\\Local\\Microsoft\\WindowsApps';
  const server = { ...UVX, env: { PATH: `${alias};C:\\Windows\\System32` } };
  const own = path.win32.join('D:\\work\\ffw\\daemon', DAEMON_PYTHON_FOLDER, 'python.exe');
  const env = scopedUnityMcp(server, 'D:\\work\\ffw\\daemon', 'slot1', true, 'win32', (p) => p === own || p.startsWith(alias)).env!;
  assert.equal(env.UV_PYTHON, own, "UV_PYTHON is the daemon's own Python, so uv never looks on PATH");
  assert.ok(!/AppData/i.test(env.UV_PYTHON!), 'nothing under a person\'s AppData');
  assert.equal(env.PATH, server.env.PATH, 'the PATH is left as it was');
  // With the home kept (unityMcpScopedHome: false) too: one interpreter whatever the home.
  assert.equal(scopedUnityMcp(server, 'D:\\work\\ffw\\daemon', 'slot1', false, 'win32', (p) => p === own).env!.UV_PYTHON, own);
  // Not installed yet (a machine before its update): uv's own choice, as before; never a guessed path.
  assert.equal(scopedUnityMcp(server, 'D:\\work\\ffw\\daemon', 'slot1', true, 'win32', () => false).env!.UV_PYTHON, undefined);
  // Mac and Linux keep $HOME, where uv finds its own Pythons (w5677): no pin there.
  for (const plat of ['darwin', 'linux'] as const) assert.equal(scopedUnityMcp(server, '/ffw/daemon', 'slot1', true, plat, () => true).env!.UV_PYTHON, undefined, plat);
});

test("machine unity mcp: each place's folder holds only its own editor's status file, and only one written since that editor started", (t) => {
  const dir = tmpdir(t, 'mcpscopes');
  const home = path.join(dir, 'home', '.unity-mcp');
  const app = path.join(dir, 'app');
  fs.mkdirSync(home, { recursive: true });
  const T = Date.now();
  const status = (hash: string, project: string, port: number, mtime: number) => {
    const f = path.join(home, `unity-mcp-status-${hash}.json`);
    fs.writeFileSync(f, JSON.stringify({ unity_port: port, project_path: `${project}/Assets` }));
    fs.utimesSync(f, mtime / 1000, mtime / 1000);
  };
  const files = (place: string) => fs.readdirSync(mcpStatusDir(app, place)).filter((n) => n !== '.unity-mcp').sort();
  const port = (place: string) => JSON.parse(fs.readFileSync(path.join(mcpStatusDir(app, place), 'unity-mcp-port.json'), 'utf8')).unity_port;
  const scopes = new McpScopes(home);

  // Both editors were already running when the daemon started: their status files count whatever their age.
  status('aaaa', 'D:/work/mainrepo', 6400, T - 3_600_000);
  status('bbbb', 'D:/work/ffsb/sb1', 6401, T - 3_600_000);
  status('cccc', 'D:/work/ffsb/sb2', 6402, T - 3_600_000);
  scopes.sync(app, [
    { place: 'sb0', project: 'D:\\work\\mainrepo', pid: 10 },
    { place: 'sb1', project: 'D:\\work\\ffsb\\sb1', pid: 11 },
    { place: 'sb2', project: 'D:\\work\\ffsb\\sb2' },
  ], T);
  assert.deepEqual(files('sb0'), ['unity-mcp-port.json', 'unity-mcp-status-aaaa.json']);
  assert.deepEqual(files('sb1'), ['unity-mcp-port.json', 'unity-mcp-status-bbbb.json']);
  assert.equal(port('sb1'), 6401);
  assert.deepEqual(files('sb2'), ['unity-mcp-port.json'], 'a stopped editor: nothing to find');
  for (const pl of ['sb0', 'sb1', 'sb2']) {
    const home = fs.readdirSync(mcpHomeStatusDir(app, pl)).sort();
    assert.deepEqual(home, files(pl).filter((n) => n !== '.unity-mcp'), `w5650: ${pl}'s home copy holds the same files`);
  }
  assert.equal(port('sb2'), 0, "and the fallback never reaches another editor's port");

  // sb1's editor crashed and a new one started (pid 12) after the last look: its crashed predecessor's file is not
  // mirrored until the new editor writes its own.
  scopes.sync(app, [{ place: 'sb0', project: 'D:\\work\\mainrepo', pid: 10 }, { place: 'sb1', project: 'D:\\work\\ffsb\\sb1', pid: 12 }, { place: 'sb2', project: 'D:\\work\\ffsb\\sb2' }], T + 30_000);
  assert.deepEqual(files('sb1'), ['unity-mcp-port.json']);
  assert.equal(port('sb1'), 0);
  status('bbbb', 'D:/work/ffsb/sb1', 6403, T + 40_000);
  scopes.sync(app, [{ place: 'sb0', project: 'D:\\work\\mainrepo', pid: 10 }, { place: 'sb1', project: 'D:\\work\\ffsb\\sb1', pid: 12 }, { place: 'sb2', project: 'D:\\work\\ffsb\\sb2' }], T + 45_000);
  assert.deepEqual(files('sb1'), ['unity-mcp-port.json', 'unity-mcp-status-bbbb.json']);
  assert.equal(port('sb1'), 6403);
  assert.deepEqual(files('sb0'), ['unity-mcp-port.json', 'unity-mcp-status-aaaa.json'], 'sb0 kept its own');

  // A deleted sandbox: its folder goes too.
  scopes.sync(app, [{ place: 'sb0', project: 'D:\\work\\mainrepo', pid: 10 }, { place: 'sb1', project: 'D:\\work\\ffsb\\sb1', pid: 12 }], T + 60_000);
  assert.equal(fs.existsSync(mcpStatusDir(app, 'sb2')), false);
});

const PROBES: Probes = {
  stats: async () => ({ hostname: 'pc', platform: 'win32', cpuModel: 'x', cpuCount: 1, loadPct: 0, memTotalBytes: 1, memFreeBytes: 1 }),
  usage: async () => ({ account: {}, reply: { rate_limits_available: false } }),
};

test('machine unity mcp: the daemon gives an agent that asks for it the bridge of its own place, and buildOptions starts it', (t) => {
  const dir = tmpdir(t, 'mcpdaemon');
  const app = path.join(dir, 'app');
  const daemon = new Daemon(
    { portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 't', repoPath: path.join(dir, 'main'), appDir: app, maxEventsFile: null, unityMcpServer: UVX },
    () => {
      throw new Error('no sessions here');
    },
    PROBES,
    realPoolDeps(process.platform === 'win32' ? 'win32' : 'darwin', path.join(dir, 'main')),
  );
  t.after(() => daemon.shutdown());
  assert.equal(daemon.stdioMcpFor({ unityMcp: false, sandbox: 'sb1' }), undefined, 'not asked (an older portal): none');
  const sb = daemon.stdioMcpFor({ unityMcp: true, sandbox: 'sb1' })!;
  const scoped = { UNITY_MCP_STATUS_DIR: mcpStatusDir(app, 'sb1'), FF_UNITY_MCP: '1', ...(process.platform === 'win32' ? { USERPROFILE: mcpStatusDir(app, 'sb1'), HOME: mcpStatusDir(app, 'sb1') } : {}) };
  assert.deepEqual(sb.UnityMCP, { ...UVX, env: scoped }, 'w5650: its home is its status folder');
  assert.equal(fs.existsSync(mcpHomeStatusDir(app, 'sb1')), true, 'its folders exist before the server starts');
  assert.equal(daemon.slotEnv({ sandbox: 'sb1', cwd: dir }).UNITY_MCP_STATUS_DIR, mcpStatusDir(app, 'sb1'), "w5650: the agent's shell bridge reads the same folder");
  assert.equal(daemon.slotEnv({ cwd: dir }).UNITY_MCP_STATUS_DIR, undefined, 'none outside a sandbox');
  assert.equal(daemon.stdioMcpFor({ unityMcp: true }), undefined, 'outside a sandbox (a standing agent): none (w536)');

  const spec: LaunchSpec = { cwd: dir, settingSources: [], append: '', strictMcp: false, guard: { id: 'sb1', ownPath: dir, protectedPaths: [], gameRepos: [] }, stdioMcp: sb, mcp: { server: 'machine', tools: [{ name: 'set_label', description: 'd' }] } };
  const o = buildOptions(spec, {});
  assert.deepEqual(o.mcpServers?.UnityMCP, { type: 'stdio', ...UVX, env: scoped });
  assert.ok(o.mcpServers?.machine, 'beside the in-process tools');
});

test('machine unity mcp: the portal asks for it for sandbox agents on a machine; no worker runs in its main clone (w536)', (t) => {
  const dir = tmpDir('ffsb-mcpportal-');
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/develop',
    models: ['opus'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => []));
  t.after(async () => {
    agents.orchestrators.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const sb: MachineSandbox = { id: 'sb1', branch: 'sandbox/sb1', base: 'origin/develop', path: 'D:\\work\\ffsb\\sb1', createdAt: '2026-09-29T00:00:00Z', status: 'ready', purpose: 'unused', sessionIds: [], unity: { state: 'stopped' } };
  const { machine } = machines.register({ id: 'pc', host: 'pc', purpose: 'unused', status: 'ready', repoPath: 'D:\\work\\mainrepo', home: 'C:\\Users\\u', portalUrl: 'http://x', platform: 'win32', sandboxes: [sb] } as never);
  const info = (over: Partial<SessionInfo>) => ({ id: 's1', kind: 'worker', title: 't', status: 'idle', permissionMode: 'default', createdAt: '', lastActivityAt: '', turns: 0, costUsd: 0, pendingPermissions: [], machineId: 'pc', ...over }) as SessionInfo;
  assert.throws(() => machines.hooks!.specFor(info({}), machine), /workers run in sandboxes only/);
  const inSb = machines.hooks!.specFor(info({ machineSandbox: 'sb1' }), machine);
  assert.equal(inSb.unityMcp, true);
  assert.equal(inSb.stdioMcp, undefined, "the portal never sends commands: they are the machine's");
  assert.equal(inSb.sandbox, 'sb1');
  assert.equal(inSb.guard.id, 'sb1');
  // w1469: tools a worker never uses are not in its definitions (every call reads them)
  assert.deepEqual(inSb.disallowedTools, ['mcp__ffsb', 'Workflow', 'ScheduleWakeup', 'AskUserQuestion', 'ReportFindings', 'Agent(Explore)', 'Agent(Plan)', 'Agent(claude)', 'Agent(statusline-setup)']);
  // w1482: the built-in roles go by deny rules; general-purpose (spawned) and every plugin role stay.
  assert.ok(!inSb.disallowedTools!.some((t) => /general-purpose|ff-agents:/.test(t)));
  // w1480: the C# language server's diagnostics are noise in a sandbox; a worker starts with it off, and the SDK gets it as --settings
  // w2002: and the marketing plugin, unless its work is marketing, and the skills workers never invoke stay out of the listing
  const hidden = Object.fromEntries(WORKER_HIDDEN_SKILLS.map((k) => [k, 'user-invocable-only']));
  // w2008: and Claude Code's auto memory off (CLAUDE.md forbids its files); w2002: every worker compacts within a turn from 150,000
  // w11647: and it never deletes its own transcripts by age.
  // w11747: and the Discord and Spec Kit plugins, unless its work names them.
  const plain = { cleanupPeriodDays: 3650, autoMemoryEnabled: false, enabledPlugins: { 'csharp-lsp@claude-plugins-official': false, 'ff-marketing@ff-marketing': false, 'ff-discord@final-factory-agents': false, 'ff-speckit@final-factory-agents': false }, skillOverrides: hidden, bashOutputMaxChars: 10_000, autoCompactWindow: 183_000 };
  assert.deepEqual(inSb.settings, plain);
  // w11747: and the MCP servers it may load, the bridge the daemon fills in among them.
  assert.deepEqual(buildOptions(inSb, {}).settings, { ...plain, allowedMcpServers: [{ serverName: 'machine' }] });
  const bridged = buildOptions({ ...inSb, stdioMcp: { UnityMCP: { command: 'uvx', args: [] } } }, {}).settings as { allowedMcpServers: { serverName: string }[] };
  assert.deepEqual(bridged.allowedMcpServers.map((s) => s.serverName).sort(), ['UnityMCP', 'machine']);
  assert.ok(['dataviz', 'claude-api', 'therapy'].every((k) => hidden[k] === 'user-invocable-only'), 'hidden from the model, a person\'s /name still works');
  assert.ok(!WORKER_HIDDEN_SKILLS.some((k) => k.includes(':')), 'skillOverrides never reach a plugin skill: ff-agents, ff-speckit and ff-discord stay listed');
  const ads = machines.hooks!.specFor(info({ machineSandbox: 'sb1', title: 'w9: cut a 30 s trailer for the Steam page' }), machine);
  assert.deepEqual((ads.settings as { enabledPlugins: object }).enabledPlugins, { 'csharp-lsp@claude-plugins-official': false, 'ff-discord@final-factory-agents': false, 'ff-speckit@final-factory-agents': false }, 'marketing work keeps the marketing plugin');
  // w2002: no <total_tokens> countdown after every tool result; the process gets the switch
  assert.equal(inSb.env?.CLAUDE_CODE_TOTAL_TOKENS_REMINDER, 'off');
  assert.equal(buildOptions(inSb, {}).env?.CLAUDE_CODE_TOTAL_TOKENS_REMINDER, 'off');
  // w9328: every game a worker starts is silent (FFU's FFU_MUTE, FF1's FF_MUTE)
  assert.equal(inSb.env?.FFU_MUTE, '1');
  assert.equal(inSb.env?.FF_MUTE, '1');
  assert.equal(inSb.env?.SDL_AUDIO_DRIVER, 'dummy');
  assert.equal(buildOptions(inSb, {}).env?.FFU_MUTE, '1');
});

test('w7004 step 3b: withPinnedUvx swaps the command of a uvx server only, keeps its args and env, and asks for the pinned copy only then', () => {
  const pinned = { uvx: 'V:\\ffw\\tools\\uv\\uvx.exe' };
  const server = { ...UVX, env: { A: '1' } };
  assert.deepEqual(withPinnedUvx(server, () => pinned), { command: pinned.uvx, args: UVX.args, env: { A: '1' } });
  assert.equal(server.command, UVX.command, 'the server given is not changed');
  for (const command of ['uvx', '/usr/local/bin/uvx', 'C:\\Users\\u\\.local\\bin\\UVX.EXE', 'uvx.exe']) assert.equal(withPinnedUvx({ ...UVX, command }, () => pinned).command, pinned.uvx, command);
  let asked = 0;
  for (const command of ['uv', 'uv.exe', 'node', 'C:\\x\\uvx-wrapper.exe', 'C:\\uvx\\python.exe', 'python']) {
    const s = { command, args: ['a'] };
    assert.equal(withPinnedUvx(s, () => (asked++, pinned)), s, command);
  }
  assert.equal(asked, 0);
  assert.equal(withPinnedUvx(UVX, () => undefined), UVX, "no pinned uv yet: the computer's uvx stays");
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents, workerSettings } from './agents.ts';
import { Identity } from './identity.ts';
import { buildOptions, type LaunchSpec } from './launch.ts';
import { writePluginBridge } from './agyQuery.ts';
import { DISCORD_PLUGIN, MARKETING_PLUGIN, SPECKIT_PLUGIN, allowedServers, mcpAllowlist, mcpListSettings, needsUnityBridge, pluginsOff, pluginsOffByMarketplace, wantsConnectors } from './sessionTools.ts';
import { StandingAgents } from './standing.ts';
import type { Config } from './config.ts';
import type { SessionHandle } from './sessions.ts';
import type { SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { useFakeVault } from './testVault.ts';

// w11747 (lothsahn: "make sure our Claude and Gemini sessions are not using unnecessary mcp servers or plugins").
useFakeVault();
setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const ALL = [MARKETING_PLUGIN, DISCORD_PLUGIN, SPECKIT_PLUGIN];
const GAME = 'https://github.com/Final-Factory/FinalFactory.git';

test('w11747: each task plugin loads only for work that names it, and "all" is what held before', () => {
  assert.deepEqual(pluginsOff(['w1: speed up the conveyor job', 'Raise max 10 lines to 20.']), ALL);
  const on = (text: string) => ALL.filter((p) => !pluginsOff([text]).includes(p));
  for (const t of ['Fix the bug in this Discord thread', 'answer as Max', 'cut a release', 'push a new dev build', 'post the patch notes', 'a build for the testers', 'read #bug-reports'])
    assert.ok(on(t).includes(DISCORD_PLUGIN), t);
  for (const t of ['write the spec for 081', 'implement specs/081-belts', 'run speckit-plan']) assert.deepEqual(on(t), [SPECKIT_PLUGIN], t);
  assert.deepEqual(on('cut the new trailer'), [MARKETING_PLUGIN]);
  assert.ok(!pluginsOff([]).some((p) => p.startsWith('ff-agents')), 'ff-agents is never turned off');
  assert.deepEqual(pluginsOff(['fix the belts'], 'all'), [MARKETING_PLUGIN]);
  assert.deepEqual(pluginsOff(['cut the trailer'], 'all'), []);
});

test('w11747: connectors only for work that names them, never by the config alone; the Unity bridge goes only when all work is elsewhere', () => {
  assert.equal(wantsConnectors({}, 'workers', ['fix the belts, see Inbox/a1-save.zip']), false);
  assert.equal(wantsConnectors({}, 'workers', ['creator outreach']), true);
  for (const role of ['workers', 'standing'] as const)
    for (const on of [undefined, true, false]) {
      const c = on === undefined ? {} : { claudeAiConnectors: { [role]: on } };
      assert.equal(wantsConnectors(c, role, ['fix the belts']), false, `${role} ${on}, other work`);
      assert.equal(wantsConnectors(c, role, ['creator outreach by Gmail']), on !== false, `${role} ${on}, outreach`);
      assert.equal(wantsConnectors({ ...c, sessionTools: 'all' }, role, ['fix the belts']), on !== false, `${role} ${on}, all`);
    }
  assert.equal(wantsConnectors({ sessionTools: 'all' }, 'standing', ['fix']), true);
  const ffu = { repo: 'Final-Factory/ffu', title: 'belts', brief: 'fix them' };
  assert.equal(needsUnityBridge([], GAME), true, 'nothing known: it gets it');
  assert.equal(needsUnityBridge([{ title: 'no repo' }], GAME), true);
  assert.equal(needsUnityBridge([ffu], GAME), false);
  assert.equal(needsUnityBridge([ffu, { repo: 'Final-Factory/FinalFactory', title: 'x' }], GAME), true);
  assert.equal(needsUnityBridge([{ ...ffu, brief: 'compare with the Unity one' }], GAME), true);
  assert.equal(needsUnityBridge([ffu], GAME, 'all'), true);
});

function world(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-tools-'));
  const cfg = {
    dataDir: dir, sandboxRoot: dir, standingRoot: path.join(dir, '_agents'),
    repo: { url: GAME, basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master', models: ['opus'], defaultModel: 'opus', protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {}, machines: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const people: UserInfo[] = [{ userId: 'ben', displayName: 'Ben', role: 'owner' }];
  const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => people));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const mac = { id: 'm5', repoPath: '/Users/dev/FinalFactory', platform: 'darwin', sandboxRoot: '/Users/dev/ffsb' };
  const sb = { id: 'slot2', path: path.join(dir, 'slot2'), branch: 'x', purpose: 'x', unity: { state: 'stopped' } };
  const a = agents as unknown as { machineSandboxSpec(i: unknown, m: unknown, s: unknown): LaunchSpec; codeMove(s: SessionHandle): string | undefined };
  const work = (id: string, repo: string, title: string) => store.work.set(id, { id, title, repo, brief: '', sessionIds: [`sess-${id}`] } as unknown as WorkItem);
  const info = (id: string) => ({ id: `sess-${id}`, kind: 'worker', machineId: 'm5', title: `${id}: a fix`, requestedBy: { userId: 'ben', displayName: 'Ben' }, model: 'opus' }) as unknown as SessionInfo;
  return { dir, cfg, store, a, work, info, spec: (id: string) => a.machineSandboxSpec(info(id), mac, sb) };
}

const offIn = (s: LaunchSpec) => Object.entries((s.settings as { enabledPlugins: Record<string, boolean> }).enabledPlugins).filter(([, on]) => !on).map(([p]) => p);

test("w11747: a worker's launch by repo and task, and the way back", (t) => {
  const { cfg, work, spec } = world(t);
  work('w901', 'Final-Factory/FinalFactory', 'faster belts');
  work('w902', 'Final-Factory/ffu', 'faster belts');
  work('w903', 'Final-Factory/FinalFactory', 'answer the Discord thread');
  work('w904', 'Final-Factory/ff-factory', 'creator outreach by Gmail');
  const game = spec('w901');
  assert.deepEqual(offIn(game), ['csharp-lsp@claude-plugins-official', ...ALL]);
  assert.deepEqual([game.mcpAllow, game.unityMcp, game.env?.ENABLE_CLAUDEAI_MCP_SERVERS], [true, true, 'false']);
  assert.ok(!game.disallowedTools!.includes('Agent(ff-agents:build-verifier)'));
  const ffu = spec('w902');
  assert.deepEqual([ffu.mcpAllow, ffu.unityMcp], [true, false]);
  assert.ok(ffu.disallowedTools!.includes('Agent(ff-agents:build-verifier)'));
  assert.ok(!offIn(spec('w903')).includes(DISCORD_PLUGIN));
  const mail = spec('w904');
  assert.deepEqual([mail.mcpAllow, mail.env?.ENABLE_CLAUDEAI_MCP_SERVERS], ['connectors', undefined]);
  // Whatever config claudeAiConnectors says, every worker has the list, and only outreach work has the connectors.
  for (const on of [true, false]) {
    cfg.claudeAiConnectors = { workers: on };
    assert.deepEqual([spec('w901').mcpAllow, spec('w901').env?.ENABLE_CLAUDEAI_MCP_SERVERS], [true, 'false'], `${on}, a normal worker`);
    const m = spec('w904');
    assert.deepEqual([m.mcpAllow, m.env?.ENABLE_CLAUDEAI_MCP_SERVERS], on ? ['connectors', undefined] : [true, 'false'], `${on}, outreach`);
  }
  delete cfg.claudeAiConnectors;
  cfg.sessionTools = 'all';
  const back = spec('w902');
  assert.deepEqual(offIn(back), ['csharp-lsp@claude-plugins-official', MARKETING_PLUGIN]);
  assert.deepEqual([back.mcpAllow, back.unityMcp, back.env?.ENABLE_CLAUDEAI_MCP_SERVERS], [undefined, true, undefined]);
  assert.ok(!back.disallowedTools!.includes('Agent(ff-agents:build-verifier)'));
});

test('w11747: a worker handed work that needs a plugin it started without restarts before that turn; less work never restarts it', (t) => {
  const { store, a, work, info, spec } = world(t);
  work('w901', 'Final-Factory/FinalFactory', 'faster belts');
  spec('w901');
  const s = { info: info('w901'), live: true } as unknown as SessionHandle;
  assert.equal(a.codeMove(s), undefined);
  store.work.get('w901')!.brief = 'and post it in Discord';
  assert.match(a.codeMove(s) ?? '', /now needs ff-discord@final-factory-agents, which its process started without/);
  spec('w901');
  store.work.get('w901')!.brief = '';
  assert.equal(a.codeMove(s), undefined);
  store.work.get('w901')!.brief = 'draft the e-mail in Gmail';
  assert.match(a.codeMove(s) ?? '', /now needs the claude\.ai connectors, which its process started without/);
});

test('w11747: a standing agent has the list whatever the setting says, and the connectors only when its charter names their work', (t) => {
  const { cfg, dir } = world(t);
  const place = { protectedPaths: [], gameRepos: [], offLimits: [], secrets: [], env: {} };
  const spec = (charter: string): LaunchSpec =>
    StandingAgents.prototype.spec.call({ cfg, active: new Map([['a1', { capUsd: 1 }]]), now: () => new Date(), place: () => place, brief: () => '', notesSeed: () => '' } as never, { id: 'a1', name: 'Helper', charter, folder: dir, tools: [], sessionId: 's', model: 'opus' } as never);
  const got = (charter: string) => { const s = spec(charter); return [s.strictMcp, s.mcpAllow, s.env?.ENABLE_CLAUDEAI_MCP_SERVERS]; };
  for (const on of [undefined, true, false]) {
    cfg.claudeAiConnectors = on === undefined ? undefined : { standing: on };
    assert.deepEqual(got('Review open pull requests'), [true, true, 'false'], `${on}, other work`);
    assert.deepEqual(got('Creator outreach by Gmail'), on === false ? [true, true, 'false'] : [true, 'connectors', undefined], `${on}, outreach`);
  }
  cfg.claudeAiConnectors = undefined;
  cfg.sessionTools = 'all';
  assert.deepEqual(got('Creator outreach'), [true, undefined, undefined]);
});

test('w11747: with the connectors the list still holds: the home\'s own servers are denied by name, https addresses pass', (t) => {
  const { cwd, claude } = home(t);
  fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { projsrv: { command: 'x' }, projhttp: { type: 'http', url: 'http://127.0.0.1:8/mcp' } } }));
  const list = mcpAllowlist(['machine'], cwd, { CLAUDE_CONFIG_DIR: claude });
  assert.deepEqual(mcpListSettings(list, cwd, true), {
    allowedMcpServers: [{ serverName: 'machine' }, { serverName: 'projsrv' }, { serverName: 'projhttp' }, { serverUrl: 'http://127.0.0.1:8/mcp' }, { serverUrl: 'https://*' }],
    deniedMcpServers: [{ serverName: 'usersrv' }, { serverName: 'localsrv' }],
  });
  assert.deepEqual(mcpListSettings(list, cwd, false), { allowedMcpServers: list.allow.map((serverName) => ({ serverName })) });
});

/** A home whose user added a server, and a repository that ships one. */
function home(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = path.join(dir, 'repo');
  const claude = path.join(dir, 'claude');
  fs.mkdirSync(cwd);
  fs.mkdirSync(claude);
  fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { projsrv: { command: 'x' } } }));
  fs.writeFileSync(path.join(claude, '.claude.json'), JSON.stringify({ mcpServers: { usersrv: { command: 'x' } }, projects: { [cwd]: { mcpServers: { localsrv: { command: 'x' } } }, '/other': { mcpServers: { elsewhere: {} } } } }));
  return { cwd, claude };
}

test('w11747: an MCP server nobody named is left out, with one warning; the guards stay; the way back names no list', (t) => {
  const { cwd, claude } = home(t);
  assert.deepEqual(mcpAllowlist(['machine'], cwd, { CLAUDE_CONFIG_DIR: claude }), { allow: ['machine', 'projsrv'], leftOut: ['usersrv', 'localsrv'] });
  assert.deepEqual(mcpAllowlist(['machine'], path.join(cwd, 'none'), {}), { allow: ['machine'], leftOut: [] });
  const spec: LaunchSpec = {
    cwd, settingSources: ['user', 'project', 'local'], append: '', strictMcp: false, mcpAllow: true, env: { CLAUDE_CONFIG_DIR: claude },
    settings: workerSettings('s1', {}), stdioMcp: { UnityMCP: { command: 'x', args: [] } }, mcp: { server: 'machine', tools: [] },
    guard: { id: 'sb', ownPath: cwd, protectedPaths: [], gameRepos: [] },
  } as unknown as LaunchSpec;
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (m: string) => void said.push(m);
  t.after(() => void (console.warn = warn));
  const o = buildOptions(spec, {}, {});
  assert.deepEqual((o.settings as { allowedMcpServers: unknown }).allowedMcpServers, ['UnityMCP', 'machine', 'projsrv'].map((serverName) => ({ serverName })));
  assert.equal(said.length, 1);
  assert.match(said[0], /usersrv, localsrv/);
  const back = buildOptions({ ...spec, mcpAllow: undefined }, {}, {});
  assert.ok(!('allowedMcpServers' in (back.settings as object)));
  assert.equal(said.length, 1);
  // The guards are the launch's own hooks, whatever plugins and servers load (agy runs the same ones from these options).
  assert.equal(o.hooks!.PreToolUse![0].hooks.length, back.hooks!.PreToolUse![0].hooks.length);
  assert.ok(o.hooks!.PreToolUse![0].hooks.length > 0);
  assert.deepEqual(allowedServers({ machine: 1, other: 2 }, o.settings), { servers: { machine: 1 }, leftOut: ['other'] });
  assert.deepEqual(allowedServers({ other: 2 }, back.settings), { servers: { other: 2 }, leftOut: [] });
});

test("w11747: agy's plugin list leaves out the plugins the session's settings turn off, and a kept home follows the next session", async (t) => {
  const { claude } = home(t);
  const off = pluginsOffByMarketplace(workerSettings('s1', {}));
  assert.deepEqual(off['final-factory-agents'], ['ff-discord', 'ff-speckit']);
  assert.deepEqual(pluginsOffByMarketplace(undefined), {});
  const ours = `${claude}/plugins/marketplaces/final-factory-agents/.agents/plugins.json`;
  const other = `${claude}/plugins/marketplaces/wingman/.agents/plugins.json`;
  const gem = path.join(claude, '.gemini');
  const read = (f: string | undefined) => (JSON.parse(fs.readFileSync(f!, 'utf8')) as { inherits: { path: string; exclude?: string[] }[] }).inherits;
  const slash = (p: string) => p.replace(/\\/g, '/');
  assert.deepEqual(read(await writePluginBridge(gem, [ours, other], off)), [{ path: slash(ours), exclude: ['ff-discord', 'ff-speckit'] }, { path: slash(other) }]);
  assert.deepEqual(read(await writePluginBridge(gem, [ours, other], {})), [{ path: slash(ours) }, { path: slash(other) }], 'the way back');
});

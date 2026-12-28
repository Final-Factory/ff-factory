import './orchestratorsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setAgyQueryForTesting, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { PoolHeldError, Vault, newKeyText, setVaultContext, type VaultContext } from './vault.ts';
import { AGY_TOKEN_FILE } from './opsAgyProxy.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import type { Config } from './config.ts';
import type { LaunchSpec } from './launch.ts';
import { PROTOCOL_VERSION } from './machineProtocol.ts';
import type { Machine, Requester, SessionInfo, UserInfo } from '../shared/types.ts';

/** w11751: which runtime and model a standing agent's run gets, from the account pool of the person it is for. */

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);
setAgyQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' }];
const CLAUDE = 'sk-ant-oat01-loth-1-' + 'a'.repeat(50);
const BUNDLE = JSON.stringify({ v: 1, files: { [AGY_TOKEN_FILE]: Buffer.from(JSON.stringify({ token: { access_token: 'a', refresh_token: 'r' } })).toString('base64') } });
const GEMINI = 'gemini-4-neon';

type Sent = { type: string; fresh?: boolean; info: SessionInfo; spec: LaunchSpec };

function world(t: { after: (fn: () => void | Promise<void>) => void }, o: { pool: ('claude' | 'agy')[]; config?: Record<string, unknown>; gemini?: string; claudeUsedUp?: boolean; oldDaemon?: boolean; tools?: string[] }) {
  const dir = tmpDir('ffsb-standingrun-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  if (o.pool.includes('claude')) vault.add({ name: 'vault-loth-1', kind: 'claude', owner: 'lothsahn', value: CLAUDE, share: 'owner' });
  if (o.pool.includes('agy')) vault.add({ name: 'agy-loth', kind: 'antigravity', owner: 'lothsahn', value: BUNDLE, share: 'owner' });
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const full = { claude: !!o.claudeUsedUp };
  const ctx: VaultContext = {
    vault,
    payer: () => 'lothsahn',
    usageOf: () => ({ available: true, asOf: new Date().toISOString(), models: [], session: { label: '5-hour', percent: full.claude ? 100 : 5, resetsAt: soon }, weekly: { label: 'Weekly', percent: 5, resetsAt: soon } }),
  };
  setVaultContext(ctx);
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'develop',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, ...(o.gemini ? { gemini: o.gemini } : {}) },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    ...o.config,
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  store.putMachine({ id: 'm1', name: 'm1', home: '/home/u', repoPath: '/home/u/FinalFactory', platform: 'linux', maxUnity: 1, maxAgents: 4, status: 'ready', purpose: '', sessionIds: [], sandboxes: [] } as unknown as Machine);
  // Its daemon is connected and says what it can do; what the portal sends it is kept here.
  const inner = machines as unknown as { links: Map<string, unknown>; hellos: Map<string, unknown>; post(id: string, msg: Sent): void };
  inner.links.set('m1', {});
  inner.hellos.set('m1', { protocol: PROTOCOL_VERSION, standingAgy: !o.oldDaemon });
  const sent: Sent[] = [];
  inner.post = (_id, msg) => void (msg.type === 'send' && sent.push(structuredClone(msg)));
  t.after(async () => {
    inner.links.clear();
    setVaultContext(undefined);
    agents.orchestrators.close();
    sessions.stopAll();
    store.flush();
    await store.saved();
    removeTmp(dir);
  });
  const a = agents.standing.create({ name: 'PR Watcher', charter: 'Watch.', machineId: 'm1', model: 'sonnet', trigger: { kind: 'manual' }, ...(o.tools ? { tools: o.tools } : {}), budget: { perRunUsd: 1, perDayUsd: 5, maxMinutes: 20 } } as never);
  const spec = () => agents.standing.spec(agents.standing.require(a.id));
  return { agents, store, sessions, machines, a, spec, sent, full };
}
const runtime = (s: { model?: string; env?: Record<string, string | undefined> }) => [s.env!.FF_AGY_BUNDLE ? 'agy' : s.env!.CLAUDE_CODE_OAUTH_TOKEN ? 'claude' : 'none', s.model];

test('w11751: a Claude-only pool runs a standing agent on Claude, on its own model, whatever agentProvider says', (t) => {
  assert.deepEqual(runtime(world(t, { pool: ['claude'] }).spec()), ['claude', 'sonnet']);
  assert.deepEqual(runtime(world(t, { pool: ['claude'], config: { agentProvider: { standing: 'agy' } } }).spec()), ['claude', 'sonnet']);
});

test('w11751: a Gemini-only pool runs it on agy, on a Gemini model', (t) => {
  assert.deepEqual(runtime(world(t, { pool: ['agy'] }).spec()), ['agy', GEMINI]);
  assert.deepEqual(runtime(world(t, { pool: ['agy'], config: { agentProvider: { standing: 'agy' } } }).spec()), ['agy', GEMINI]);
});

test('w11751: a pool with both keeps its Claude model while Claude has room, then goes to Gemini; agentProvider.standing puts Gemini first', (t) => {
  assert.deepEqual(runtime(world(t, { pool: ['claude', 'agy'] }).spec()), ['claude', 'sonnet']);
  assert.deepEqual(runtime(world(t, { pool: ['claude', 'agy'], claudeUsedUp: true }).spec()), ['agy', GEMINI]);
  assert.deepEqual(runtime(world(t, { pool: ['claude', 'agy'], config: { agentProvider: { standing: 'agy' } } }).spec()), ['agy', GEMINI]);
});

test('w11751: with nothing to run on the run is held, and orchestrator.gemini off keeps it off Gemini', (t) => {
  assert.throws(() => world(t, { pool: [] }).spec(), PoolHeldError);
  assert.throws(() => world(t, { pool: ['agy'], gemini: 'off' }).spec(), PoolHeldError);
});

test('w11751: a daemon older than standing agents on agy gets Claude, or the run waits and says why', (t) => {
  assert.deepEqual(runtime(world(t, { pool: ['claude', 'agy'], oldDaemon: true, config: { agentProvider: { standing: 'agy' } } }).spec()), ['claude', 'sonnet']);
  assert.throws(() => world(t, { pool: ['agy'], oldDaemon: true }).spec(), (e: Error) => e instanceof PoolHeldError && /m1's daemon is older/.test(e.message));
});

test('w11751: an agy that failed is tried again only when Claude cannot run', (t) => {
  const w = world(t, { pool: ['claude', 'agy'], config: { agentProvider: { standing: 'agy' } } });
  assert.deepEqual(runtime(w.spec()), ['agy', GEMINI]);
  (w.agents.standing as unknown as { deps: { agyFailed(id: string, why: string): void } }).deps.agyFailed(w.a.sessionId, 'broke');
  assert.deepEqual(runtime(w.spec()), ['claude', 'sonnet']);
  w.full.claude = true;
  assert.deepEqual(runtime(w.spec()), ['agy', GEMINI]);
});

test('w11751: tools, folder and off-limits folders are the same on both; the brief names the tools of the one it runs on', (t) => {
  const tools = ['shell_read'];
  const on = world(t, { pool: ['claude'], tools }).spec();
  const agy = world(t, { pool: ['agy'], tools }).spec();
  const limits = (s: LaunchSpec) => {
    const { model: _m, env: _e, secretEnv: _s, append: _a, login: _l, ...rest } = s as LaunchSpec & Record<string, unknown>;
    return JSON.stringify(rest).replaceAll(/ffsb-standingrun-\w+/g, 'DIR');
  };
  assert.equal(limits(agy), limits(on));
  assert.ok(agy.env!.FF_STANDING_AGENT, 'what server/agyQuery.ts holds it to its rules by');
  assert.match(agy.append!, /run_command/);
  assert.match(agy.append!, /remembers nothing of the last/);
  assert.doesNotMatch(on.append!, /run_command|remembers nothing of the last/);
  assert.match(on.append!, /Glob and Grep anywhere/);
  assert.doesNotMatch(world(t, { pool: ['agy'], tools: [] }).spec().append!, /run_command/, 'no shell group, no shell');
});

test('w11751: a run on agy starts a new conversation and leaves the Claude one, which the next run on Claude goes on with', (t) => {
  const w = world(t, { pool: ['claude', 'agy'] });
  const info = () => w.store.sessions.get(w.a.sessionId)!;
  /** One run, whose process reports `sdk` as its conversation. */
  const run = (sdk: string) => {
    w.agents.standing.runNow(w.a.id);
    const m = w.sent.at(-1)!;
    info().sdkSessionId = sdk;
    (w.machines as unknown as { starting: Map<string, unknown> }).starting.delete(w.a.sessionId);
    info().status = 'idle';
    w.sessions.events.emit('turnEnd', w.sessions.sessions.get(w.a.sessionId)!, 'done');
    return [m.spec.env!.FF_AGY_BUNDLE ? 'agy' : 'claude', m.info.runtime, m.info.model, m.info.sdkSessionId, !!m.fresh];
  };
  assert.deepEqual(run('claude-1'), ['claude', undefined, 'sonnet', undefined, false]);
  assert.deepEqual(run('claude-1'), ['claude', undefined, 'sonnet', 'claude-1', false]);
  w.full.claude = true;
  assert.deepEqual(run('agy-1'), ['agy', 'agy', GEMINI, undefined, true]);
  assert.deepEqual(run('agy-2'), ['agy', 'agy', GEMINI, undefined, true]);
  w.full.claude = false;
  assert.deepEqual(run('claude-1'), ['claude', undefined, 'sonnet', 'claude-1', true]);
  assert.deepEqual(run('claude-1'), ['claude', undefined, 'sonnet', 'claude-1', false]);
  assert.equal(w.sent.length, 6);
});

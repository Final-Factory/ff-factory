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
import { isOpsSpawner } from './agyQuery.ts';
import { OPS_ID, OPS_LIMITS } from './opsWorker.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo } from '../shared/types.ts';

/** w11734: which runtime and model an operations job gets, from the Account pool and Workers list of the person it is for. */

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);
setAgyQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' }];
const CLAUDE = 'sk-ant-oat01-loth-1-' + 'a'.repeat(50);
const BUNDLE = JSON.stringify({ v: 1, files: { [AGY_TOKEN_FILE]: Buffer.from(JSON.stringify({ token: { access_token: 'a', refresh_token: 'r' } })).toString('base64') } });
const GEMINI = 'gemini-4-neon';

function world(t: { after: (fn: () => void | Promise<void>) => void }, o: { pool: ('claude' | 'agy')[]; list?: string[]; config?: Record<string, unknown>; gemini?: string; moveContext?: string; installed?: boolean; claudeUsedUp?: boolean }) {
  const dir = tmpDir('ffsb-opsrun-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  if (o.pool.includes('claude')) vault.add({ name: 'vault-loth-1', kind: 'claude', owner: 'lothsahn', value: CLAUDE, share: 'owner' });
  if (o.pool.includes('agy')) vault.add({ name: 'agy-loth', kind: 'antigravity', owner: 'lothsahn', value: BUNDLE, share: 'owner' });
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const ctx: VaultContext = {
    vault,
    payer: () => 'lothsahn',
    usageOf: () => ({ available: true, asOf: new Date().toISOString(), models: [], session: { label: '5-hour', percent: o.claudeUsedUp ? 100 : 5, resetsAt: soon }, weekly: { label: 'Weekly', percent: 5, resetsAt: soon } }),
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
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, ...(o.gemini ? { gemini: o.gemini } : {}), ...(o.moveContext ? { moveContext: o.moveContext } : {}) },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    ...o.config,
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => PEOPLE));
  agents.boot();
  agents.opsAgyReady = () => o.installed !== false;
  if (o.list) store.putSettings({ modelLists: { lothsahn: { worker: { primary: o.list.slice(0, 1), fallback: o.list.slice(1) } } } } as never);
  t.after(async () => {
    setVaultContext(undefined);
    agents.orchestrators.close();
    sessions.stopAll();
    store.flush();
    await store.saved();
    removeTmp(dir);
  });
  const run = (info: Partial<SessionInfo> = {}) => agents.opsRun({ id: OPS_ID, requestedBy: LOTH, ...info });
  const failed = (until: number) => (agents as unknown as { agyFallback: Map<string, { until: number; why: string }> }).agyFallback.set(OPS_ID, { until, why: 'agy failed' });
  return { agents, store, run, failed };
}
const engines = (r: { engine: string; model: string }) => [r.engine, r.model];

test('w11734: a Claude-only pool runs the ops worker on Claude, whatever the list picks', (t) => {
  const w = world(t, { pool: ['claude'], list: [GEMINI] });
  assert.deepEqual(engines(w.run()), ['claude', OPS_LIMITS.model]);
});

test('w11734: a Gemini-only pool runs it on agy, whatever the list picks', (t) => {
  for (const list of [undefined, ['opus'], [GEMINI]]) {
    const w = world(t, { pool: ['agy'], list });
    assert.equal(w.run().engine, 'agy', String(list));
    assert.match(w.run().model, /^gemini/);
  }
});

test("w11734: a pool with both follows the person's list, its other entries next", (t) => {
  assert.deepEqual(engines(world(t, { pool: ['claude', 'agy'], list: ['opus', GEMINI] }).run()), ['claude', 'opus']);
  assert.deepEqual(engines(world(t, { pool: ['claude', 'agy'], list: [GEMINI, 'opus'] }).run()), ['agy', GEMINI]);
  assert.deepEqual(engines(world(t, { pool: ['claude', 'agy'], list: ['opus', GEMINI], claudeUsedUp: true }).run()), ['agy', GEMINI], 'Claude used up');
});

test('w11734: on Auto, config agentProvider.ops picks between the two', (t) => {
  assert.equal(world(t, { pool: ['claude', 'agy'], config: { agentProvider: { ops: 'agy' } } }).run().engine, 'agy');
  assert.deepEqual(engines(world(t, { pool: ['claude', 'agy'], config: { agentProvider: { ops: 'claude' } } }).run()), ['claude', OPS_LIMITS.model]);
  assert.equal(world(t, { pool: ['claude'], config: { agentProvider: { ops: 'agy' } } }).run().engine, 'claude', 'only where the pool can');
});

test('w11734: a VM without the sandbox agy, or orchestrator.gemini off with no Gemini picked, stays on Claude', (t) => {
  assert.equal(world(t, { pool: ['claude', 'agy'], list: [GEMINI], installed: false }).run().engine, 'claude');
  const off = world(t, { pool: ['claude', 'agy'], list: ['opus'], gemini: 'off', claudeUsedUp: true });
  assert.equal(off.run().engine, 'claude');
  assert.equal(world(t, { pool: ['claude', 'agy'] }).agents.opsRun({}).engine, 'claude', 'no person, no pool');
});

test('w11734: an open job stays on its runtime while that can run; an agy that failed lately is left for Claude', (t) => {
  const w = world(t, { pool: ['claude', 'agy'], list: [GEMINI, 'opus'] });
  assert.equal(w.run({ sdkSessionId: 'c1' }).engine, 'claude', 'begun on Claude');
  assert.equal(w.run({ sdkSessionId: 'a1', runtime: 'agy' }).engine, 'agy');
  w.failed(Date.now() + 60_000);
  assert.equal(w.run().engine, 'claude');
  w.failed(Date.now() - 1);
  assert.equal(w.run().engine, 'agy', 'the pause is over');
  const only = world(t, { pool: ['agy'] });
  only.failed(Date.now() + 60_000);
  assert.equal(only.run().engine, 'agy', 'nothing else can run: it is tried again');
});

test('w11734: the process options are the same on both: the sandbox spawner, guard, tools and MCP tools; only the sign-in and brief differ', (t) => {
  const options = (pool: 'claude' | 'agy') => {
    const w = world(t, { pool: [pool] });
    const info = { id: OPS_ID, kind: 'ops', requestedBy: LOTH } as SessionInfo;
    return w.agents.opsOptions(info)!;
  };
  const c = options('claude');
  const a = options('agy');
  assert.equal(c.env!.CLAUDE_CODE_OAUTH_TOKEN, CLAUDE);
  assert.equal(c.env!.FF_AGY_BUNDLE, undefined);
  assert.equal(a.env!.FF_AGY_BUNDLE, BUNDLE);
  assert.equal(a.env!.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(a.env!.FF_AGY_PATH, undefined, "no agy of the portal's");
  for (const o of [c, a]) {
    assert.equal(isOpsSpawner(o.spawnClaudeCodeProcess), true);
    assert.equal(o.hooks!.PreToolUse!.length, 1);
    assert.deepEqual(Object.keys(o.mcpServers!), ['portal']);
  }
  assert.deepEqual([a.tools, a.allowedTools, a.disallowedTools, a.cwd], [c.tools, c.allowedTools, c.disallowedTools, c.cwd]);
  assert.match(JSON.stringify(a.systemPrompt), /run_command/);
});

test('an open job that must change runtime takes its hand-off along; with moveContext "resume" it is told its earlier conversation is gone (w11734, w11755)', (t) => {
  const info = () => ({ id: OPS_ID, kind: 'ops', requestedBy: LOTH, sdkSessionId: 'c1', lastResult: 'deployed abc1234' }) as SessionInfo;
  const lines = (w: ReturnType<typeof world>) => w.store.readTranscript(OPS_ID, 5).flatMap((e) => (e.kind === 'system' && /goes on with/.test(e.text) ? [e.text] : []));
  const w = world(t, { pool: ['agy'] });
  const job = info();
  assert.doesNotMatch(JSON.stringify(w.agents.opsOptions(job)!.systemPrompt), /deployed abc1234/);
  assert.equal(job.handOff?.from, 'claude');
  assert.equal(lines(w).length, 1);
  assert.match(lines(w)[0], /goes on with Gemini/);
  const old = world(t, { pool: ['agy'], moveContext: 'resume' });
  const was = info();
  assert.match(JSON.stringify(old.agents.opsOptions(was)!.systemPrompt), /deployed abc1234/);
  assert.equal(was.handOff, undefined);
  assert.match(lines(old).join(), /goes on with Gemini/);
});

test('w11734: with neither, the start fails with both reasons', (t) => {
  const w = world(t, { pool: ['claude'], claudeUsedUp: true });
  assert.throws(() => w.agents.opsOptions({ id: OPS_ID, kind: 'ops', requestedBy: LOTH } as SessionInfo), (e: unknown) => e instanceof PoolHeldError && /Gemini cannot take it either: /.test(e.message));
});


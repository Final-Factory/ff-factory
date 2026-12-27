import { page } from './orchestratorsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { Store } from './store.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { SessionManager, setAgyQueryForTesting, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { Vault, newKeyText, setVaultContext, type VaultContext } from './vault.ts';
import { agyCapState } from './agyCap.ts';
import type { Config } from './config.ts';
import type { PlanUsage, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { startTestMachine } from './testMachine.ts';

/**
 * w11685: a pool setting that names one account of the other kind (a Google pin for a Claude worker, a Claude pin for a
 * Google worker) never strands a worker: at its next message it goes on, on the kind of account the setting allows, in a
 * new conversation opened with its hand-over. The setup is w9590ProviderFallback.test.ts's.
 */

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);
setAgyQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner' },
  { ...LOTH, role: 'member' },
];

const B1 = 'sk-ant-oat01-ben-1-' + 'a'.repeat(50);
const B3 = 'sk-ant-oat01-ben-3-' + 'c'.repeat(50);
const AGY_BUNDLE = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{}').toString('base64') } });

async function until(what: string, cond: () => boolean, ms = 12_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const meter = (sessionPct: number, weeklyPct: number, refused?: string): PlanUsage => ({
  available: true,
  asOf: new Date().toISOString(),
  models: [],
  ...(refused ? { refused: { at: new Date().toISOString(), why: refused } } : {}),
  session: { label: '5-hour', percent: sessionPct, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString() },
  weekly: { label: 'Weekly', percent: weeklyPct, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() },
});

async function setup(
  t: { after: (fn: () => void | Promise<void>) => void },
  opts: { withMachine?: boolean; withAgy?: boolean; dispatcherPin?: string; geminiOff?: boolean } = {},
) {
  const dir = tmpDir('ffsb-w11685-kind-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  const e1 = vault.add({ name: 'vault-ben-1', kind: 'claude', owner: 'ben', value: B1, share: 'anyone' });
  const e3 = vault.add({ name: 'vault-ben-3', kind: 'claude', owner: 'ben', value: B3, share: 'anyone' });
  if (opts.withAgy !== false) {
    vault.add({ name: 'agy-ben', kind: 'antigravity', owner: 'ben', value: AGY_BUNDLE, share: 'anyone' });
  }

  let ben1Usage: PlanUsage = meter(10, 20);
  let ben3Usage: PlanUsage = meter(10, 20);
  let agyWeeklyPct = 48;
  let agyCapPct = 80;
  let agyHardOut: string | undefined;

  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'sonnet', 'fable'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: {
      maxSessions: 30,
      maxUnity: 2,
      maxSandboxes: 4,
      minFreeGB: 0,
      minFreeRamGB: 0,
    },
    ...(opts.dispatcherPin ? { claudeAccounts: { dispatcher: opts.dispatcherPin } } : {}),
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, ...(opts.geminiOff ? { gemini: 'off' } : { gemini: 'neon', agySignIn: 'agy-ben' }) },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;

  const store = new Store(dir);
  // lothsahn bills to ben's pool (exact w9590 scenario)
  store.putSettings({ pool: { lothsahn: 'ben' } });
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));

  const capCheck = (name: string) => {
    const st = agyCapState(name, { weeklyPct: agyWeeklyPct, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), atMs: Date.now() - 60_000 }, { weeklyPercent: agyCapPct }, Date.now());
    return st.held ? { why: st.line, until: st.until } : undefined;
  };

  const ctx: VaultContext = {
    vault,
    payer: () => 'ben',
    poolOf: (u) => agents.poolOf(u),
    usageOf: (fp) => (fp === e1.fingerprint ? ben1Usage : fp === e3.fingerprint ? ben3Usage : undefined),
    agyPath: () => '/opt/agy',
    agyHeld: (name) => capCheck(name),
  };
  setVaultContext(ctx);

  agents.agyQuota = (name) => {
    const held = capCheck(name);
    if (held) return { out: held.why, ...(held.until ? { resetsAt: held.until } : {}) };
    if (agyHardOut) return { out: agyHardOut };
    return { resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), score: 15, hasSessionLimit: true };
  };
  agents.agyCapHeldFor = (person) => {
    const got = vault.agyFor(person ? agents.poolOf(person) : undefined);
    return got ? capCheck(got.entry.name)?.why : undefined;
  };

  agents.boot();
  (agents.orchestrators as unknown as { d: { gatherMs: number } }).d.gatherMs = 50;
  agents.orchestrators.statusAskDelayMs = 3_600_000;

  const pc = opts.withMachine ? await startTestMachine(machines, { sandboxes: ['alpha', 'beta', 'gamma'] }) : undefined;

  t.after(async () => {
    if (pc) await pc.stop();
    agents.orchestrators.close();
    agents.close();
    sessions.stopAll();
    setVaultContext(undefined);
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    removeTmp(dir);
  });

  const call = async (info: SessionInfo, name: string, args: Record<string, unknown>) => {
    const tool = agents.orchestratorBelt(info).find((x) => x.name === name);
    if (!tool) throw new Error(`${info.title} has no ${name}`);
    const r = await tool.handler(args);
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
  };

  return {
    store,
    agents,
    sessions,
    machines,
    vault,
    call,
    pc,
    dispatcher: () => sessions.get(agents.dispatcherId).info,
    setClaude: (u1: PlanUsage, u3: PlanUsage) => {
      ben1Usage = u1;
      ben3Usage = u3;
    },
    setAgy: (o: { weeklyPct?: number; capPct?: number; hardOut?: string }) => {
      if (o.weeklyPct !== undefined) agyWeeklyPct = o.weeklyPct;
      if (o.capPct !== undefined) agyCapPct = o.capPct;
      if ('hardOut' in o) agyHardOut = o.hardOut;
    },
  };
}

const item = (id: string, by: Requester = LOTH): WorkItem => {
  const now = new Date().toISOString();
  return { id, title: `${id} work`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'queued', createdAt: now, updatedAt: now, sessionIds: [], overlaps: [], asks: 0, log: [] };
};
const idOf = (text: string) => text.match(/agent (\S+)/)?.[1] ?? '';
const replies = (store: Store, id: string) => store.readTranscript(id).filter((e) => e.kind === 'result').length;


type Env = Awaited<ReturnType<typeof setup>>;
const pin = (env: Env, name: string) => env.store.putSettings({ pool: { lothsahn: `vault:${name}` } });

async function started(env: Env, wid: string, models: string[], model: string) {
  const { store, agents, sessions, call, dispatcher } = env;
  agents.setModelList('lothsahn', 'worker', { primary: models, fallback: [] }, page('Lothsahn'));
  store.putWork(item(wid));
  store.workSeq = Number(wid.slice(1));
  const r = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: `Start on ${wid}.`, title: `${wid} work`, work_id: wid });
  assert.equal(r.isError, false, r.text);
  const id = idOf(r.text);
  const s = sessions.get(id);
  await until('the first turn', () => s.info.status === 'idle' && replies(store, id) === 1);
  assert.equal(s.info.model, model);
  return { id, s, sdk: s.info.sdkSessionId };
}
const said = (store: Store, id: string) => store.readTranscript(id).filter((e) => e.kind === 'result').map((e) => e.text).join('\n');

for (const live of [true, false]) {
  const how = live ? 'live, idle' : 'stopped';
  test(`w11685: a ${how} Claude worker goes on, on Gemini, once its person's setting names one Google sign-in`, async (t) => {
    const env = await setup(t, { withMachine: true });
    const { id, s, sdk } = await started(env, 'w100', ['opus'], 'opus');
    if (!live) {
      s.stop();
      await until('stopped', () => !s.live && s.info.status === 'stopped');
    }
    pin(env, 'agy-ben');
    env.sessions.send(id, 'Carry on.', 'orchestrator');
    await until('its next turn on Gemini', () => s.info.model === 'gemini-4-neon' && s.info.status === 'idle' && replies(env.store, id) === 2);
    assert.notEqual(s.info.sdkSessionId, sdk, 'a new conversation');
    assert.match(said(env.store, id), /Handover \(w9590\)/);
    assert.match(said(env.store, id), /Carry on\./, 'the message itself is delivered');
  });

  test(`w11685: a ${how} Google worker goes on, on Claude, once its person's setting names one Claude account`, async (t) => {
    const env = await setup(t, { withMachine: true });
    const { id, s, sdk } = await started(env, 'w101', ['gemini-4-neon'], 'gemini-4-neon');
    if (!live) {
      s.stop();
      await until('stopped', () => !s.live && s.info.status === 'stopped');
    }
    pin(env, 'vault-ben-1');
    env.sessions.send(id, 'Carry on.', 'orchestrator');
    await until('its next turn on Claude', () => s.info.model === 'opus' && s.info.status === 'idle' && replies(env.store, id) === 2);
    assert.notEqual(s.info.sdkSessionId, sdk, 'a new conversation');
    assert.match(said(env.store, id), /Handover \(w9590\)/);
    assert.match(said(env.store, id), /Carry on\./, 'the message itself is delivered');
  });
}

test("w11685: a Google worker goes on, on Claude, under own accounts first when no Google sign-in is its person's or shared", async (t) => {
  const env = await setup(t, { withMachine: true });
  const { id, s } = await started(env, 'w104', ['gemini-4-neon'], 'gemini-4-neon');
  env.vault.update('agy-ben', { share: 'owner' });
  env.store.putSettings({ pool: { lothsahn: 'own-first' } });
  env.sessions.send(id, 'Carry on.', 'orchestrator');
  await until('its next turn on Claude', () => s.info.model === 'opus' && s.info.status === 'idle' && replies(env.store, id) === 2);
  assert.match(said(env.store, id), /Carry on\./, 'the message itself is delivered');
});

test('w11685: with the named Google sign-in at its cap too, the message waits and goes on by itself once there is room', async (t) => {
  const env = await setup(t, { withMachine: true });
  const { id, s } = await started(env, 'w102', ['opus'], 'opus');
  s.stop();
  await until('stopped', () => !s.live && s.info.status === 'stopped');
  pin(env, 'agy-ben');
  env.setAgy({ weeklyPct: 85, capPct: 80 });
  env.sessions.send(id, 'Carry on.', 'orchestrator');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(replies(env.store, id), 1);
  env.setAgy({ weeklyPct: 10, capPct: 80 });
  await until('its next turn on Gemini', () => s.info.model === 'gemini-4-neon' && s.info.status === 'idle' && replies(env.store, id) === 2);
  assert.match(said(env.store, id), /Carry on\./, 'the message itself is delivered');
});

for (const [what, name, hold, free, model] of [
  ['one Claude account, which is used up', 'vault-ben-1', (e: Env) => e.setClaude(meter(100, 100), meter(5, 5)), (e: Env) => e.setClaude(meter(5, 5), meter(5, 5)), 'opus'],
  ['its own Google sign-in, which is at its cap', 'agy-ben', (e: Env) => e.setAgy({ weeklyPct: 85, capPct: 80 }), (e: Env) => e.setAgy({ weeklyPct: 10, capPct: 80 }), 'gemini-4-neon'],
] as const) {
  test(`w11685: a Google worker whose person's setting names ${what}: the message waits and goes on by itself once there is room`, async (t) => {
    const env = await setup(t, { withMachine: true });
    const { id, s } = await started(env, 'w103', ['gemini-4-neon'], 'gemini-4-neon');
    s.stop();
    await until('stopped', () => !s.live && s.info.status === 'stopped');
    pin(env, name);
    hold(env);
    env.sessions.send(id, 'Carry on.', 'orchestrator');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(replies(env.store, id), 1, 'nothing runs on an account the setting leaves out');
    assert.notEqual(s.info.status, 'error', s.info.statusDetail ?? '');
    free(env);
    await until('its next turn', () => s.info.model === model && s.info.status === 'idle' && replies(env.store, id) === 2);
    assert.match(said(env.store, id), /Carry on\./, 'the message itself is delivered');
  });
}

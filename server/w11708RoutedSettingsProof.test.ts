import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { checkRouteBody, type RouteBody } from '../shared/projectRoute.ts';
import { signPersonWordsProof } from './masterMessage.ts';
import { routeWordsVerified, routeWordsWrote, signWrote } from './projectRoute.ts';
import { onPage } from './prefSource.ts';
import { setVaultContext } from './vault.ts';
import { useFakeVault } from './testVault.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

// w11708: Ben asked in All projects "did you unstick cassidy"; the hub routed it to Lens Scout with
// harness-signed human-turn proof (personWordsProof), and set_pool / set_default_model were refused.

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const CASS: Requester = { userId: 'cassidy', displayName: 'Cassidy' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner', portal: true },
  { ...CASS, role: 'member' },
];
const SECRET = 'ef'.repeat(32);
const PROJECT = 'lens-scout';
const WORDS = 'did you unstick cassidy';

const asTurn = (h: object, from: 'human' | 'system') =>
  Object.defineProperty(h, 'turnFrom', { get: () => from, configurable: true });

function setup(t: TestContext) {
  useFakeVault();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11708-'));
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, '{}\n');
  const prevCfg = process.env.FFSB_CONFIG;
  process.env.FFSB_CONFIG = cfgFile;
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'main',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    workLimits: { intake: { perHour: 100, perDay: 100 } },
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  agents.hasPool = (u) => u === 'ben';
  const portalActs: { user: string; method: string; path: string; body: unknown }[] = [];
  agents.portalAct = async (user, method, p, body) => {
    portalActs.push({ user, method, path: p, body });
    return { status: 200, body: '{"ok":true}' };
  };
  t.after(async () => {
    setVaultContext(undefined);
    if (prevCfg === undefined) delete process.env.FFSB_CONFIG;
    else process.env.FFSB_CONFIG = prevCfg;
    agents.orchestrators.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 40));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  const chat = agents.orchestrators.personalFor(BEN, false);
  asTurn(chat, 'system');

  const call = async (info: SessionInfo, name: string, args: Record<string, unknown>) => {
    const tool = agents.orchestratorBelt(info).find((x) => x.name === name);
    if (!tool) throw new Error(`${info.title} has no ${name}`);
    const r = await tool.handler(args);
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
  };

  /** Deliver a routed message as POST /internal/route does, and point `chat.turnId` at that routed user event. */
  const route = (id: string, words: string, over: Partial<RouteBody> = {}, project = PROJECT, setTurnId = true) => {
    const personWordsProof = signPersonWordsProof(SECRET, { project, id, person: BEN.userId, at: Date.now(), personWords: words });
    const raw = JSON.parse(JSON.stringify({ id, person: BEN.userId, message: `Handle for Ben: "${words}"`, personWords: words, personWordsProof, ...over }));
    const b = checkRouteBody(raw);
    assert.ok(typeof b !== 'string', String(b));
    const verified = routeWordsVerified(SECRET, PROJECT, b);
    const wrote = routeWordsWrote(SECRET, PROJECT, b);
    agents.orchestrators.deliverRouted(BEN, b, verified, wrote);
    asTurn(chat, 'system');
    if (setTurnId) {
      const e = store.readTranscript(chat.info.id, 400).findLast((x) => x.kind === 'user' && x.text.startsWith(`[routed from All projects ${id}]`));
      assert.ok(e?.kind === 'user', 'routed user event in transcript');
      Object.defineProperty(chat, 'turnId', { get: () => e.uuid, configurable: true });
    } else {
      Object.defineProperty(chat, 'turnId', { get: () => undefined, configurable: true });
    }
    return { verified, wrote };
  };

  return { dir, store, agents, chat, call, route, portalActs };
}

test('w11708: valid harness-signed human-turn proof on [routed from All projects] allows set_pool and set_default_model', async (t) => {
  const s = setup(t);
  assert.equal(s.route('r8ea56ecce5', WORDS).verified, true);

  const pool = await s.call(s.chat.info, 'set_pool', { pool: 'ben', person: 'cassidy', words: WORDS });
  assert.equal(pool.isError, false, pool.text);
  assert.match(pool.text, /^cassidy's account pool is now "Ben’s pool" \(ben\)/);
  assert.equal(s.agents.poolOf('cassidy'), 'ben');

  const model = await s.call(s.chat.info, 'set_default_model', { model: 'sonnet', person: 'cassidy', words: WORDS });
  assert.equal(model.isError, false, model.text);
  assert.match(model.text, /^cassidy: all lists/);
});

test('w11708: short verified words and omitted words pass in the current [routed from All projects] turn', async (t) => {
  const s = setup(t);
  assert.equal(s.route('r1111111111', 'use opus').verified, true);

  const shortWords = await s.call(s.chat.info, 'set_default_model', { model: 'opus', person: 'cassidy', words: 'use opus' });
  assert.equal(shortWords.isError, false, shortWords.text);

  const omitted = await s.call(s.chat.info, 'set_pool', { pool: 'ben', person: 'cassidy' });
  assert.equal(omitted.isError, false, omitted.text);
  assert.equal(s.agents.poolOf('cassidy'), 'ben');
});

test('w11708: verified routed words honor guardPrefs for page/hub-set pool, model, heartbeat, and portal_action /api/settings', async (t) => {
  const s = setup(t);
  // Simulate earlier page choices on Ben's own settings (1 minute ago).
  const earlier = new Date(Date.now() - 60_000).toISOString();
  s.agents.setPool('ben', 'own-first', onPage(BEN));
  s.agents.setHeartbeat('ben', 15, onPage(BEN));
  for (const k of ['pool:ben', 'heartbeat:ben']) s.store.settings.prefChanges![k].at = earlier;

  const quote = 'switch my pool back to portal pool and turn heartbeat off';
  assert.equal(s.route('r2222222222', quote).verified, true);

  // Without quoting the verified words, guardPrefs still protects a recent page choice.
  const noQuote = await s.call(s.chat.info, 'set_pool', { pool: 'pool' });
  assert.equal(noQuote.isError, true);
  assert.match(noQuote.text, /A choice made on the Settings page is not replaced/);

  // With the verified routed words quoted verbatim, set_pool, set_heartbeat, and portal_action POST /api/settings pass.
  const pool = await s.call(s.chat.info, 'set_pool', { pool: 'pool', words: quote });
  assert.equal(pool.isError, false, pool.text);

  const hb = await s.call(s.chat.info, 'set_heartbeat', { off: true, words: quote });
  assert.equal(hb.isError, false, hb.text);

  const act = await s.call(s.chat.info, 'portal_action', { method: 'POST', path: '/api/settings', body: { heartbeat: 20 }, words: quote });
  assert.equal(act.isError, false, act.text);
  assert.equal(s.portalActs.length, 1);
  assert.equal(s.portalActs[0].path, '/api/settings');
});

const badProofs: [string, (s: ReturnType<typeof setup>) => void][] = [
  ['missing personWords and proof', (s) => assert.equal(s.route('r3333333331', WORDS, { personWords: undefined, personWordsProof: undefined }).verified, false)],
  ['unsigned personWords (no proof)', (s) => assert.equal(s.route('r3333333332', WORDS, { personWordsProof: undefined }).verified, false)],
  ['forged signature', (s) => assert.equal(s.route('r3333333333', WORDS, { personWordsProof: { v: 1, at: Date.now(), sig: '00'.repeat(32) } }).verified, false)],
  ['signature for another project', (s) => assert.equal(s.route('r3333333334', WORDS, {}, 'other-project').verified, false)],
  ['expired proof timestamp', (s) => {
    const expired = signPersonWordsProof(SECRET, { project: PROJECT, id: 'r3333333335', person: BEN.userId, at: Date.now() - 2 * 3_600_000, personWords: WORDS });
    assert.equal(s.route('r3333333335', WORDS, { personWordsProof: expired }).verified, false);
  }],
  ['earlier-message WroteProof only (not a live human-turn proof)', (s) => {
    const wrote = Date.now() - 10_000;
    const personWordsWrote = signWrote(SECRET, { project: PROJECT, id: 'r3333333336', person: BEN.userId, wrote, personWords: WORDS });
    const r = s.route('r3333333336', WORDS, { personWordsProof: undefined, personWordsWrote });
    assert.equal(r.verified, false);
    assert.equal(r.wrote, wrote);
  }],
  ['valid proof for different words than quoted', (s) => {
    assert.equal(s.route('r3333333337', 'just checking in on the lens scout status today').verified, true);
  }],
];

for (const [label, deliver] of badProofs) {
  test(`w11708: refused when proof is invalid (${label})`, async (t) => {
    const s = setup(t);
    deliver(s);

    const pool = await s.call(s.chat.info, 'set_pool', { pool: 'ben', person: 'cassidy', words: WORDS });
    assert.equal(pool.isError, true, pool.text);
    assert.match(pool.text, /the pool setting changes only on Ben's own words/);
    assert.equal(s.agents.poolOf('cassidy'), 'cassidy');

    const model = await s.call(s.chat.info, 'set_default_model', { model: 'sonnet', person: 'cassidy', words: WORDS });
    assert.equal(model.isError, true, model.text);
    assert.match(model.text, /the model lists change only on Ben's own words/);

    const act = await s.call(s.chat.info, 'portal_action', { method: 'POST', path: '/api/settings', body: { heartbeat: 20 }, words: WORDS });
    assert.equal(act.isError, true, act.text);
    assert.equal(s.portalActs.length, 0);
  });
}

test('w11708: safety boundaries stay intact — destructive and non-settings tools remain refused on routed turns', async (t) => {
  const s = setup(t);
  assert.equal(s.route('r4444444444', WORDS).verified, true);

  // set_app_config is NOT opened to routed turns
  const appCfg = await s.call(s.chat.info, 'set_app_config', { key: 'ownerName', value: 'Someone', user_asked: true, words: WORDS });
  assert.equal(appCfg.isError, true, appCfg.text);

  // delete_memory is NOT opened to routed turns
  const delMem = await s.call(s.chat.info, 'delete_memory', { file_path: 'notes.md', words: WORDS });
  assert.equal(delMem.isError, true, delMem.text);

  // portal_action own-turn destructive route is NOT opened to routed turns
  const delMachine = await s.call(s.chat.info, 'portal_action', { method: 'DELETE', path: '/api/machines/m3', words: WORDS });
  assert.equal(delMachine.isError, true, delMachine.text);

  // portal_action non-settings act route (e.g. creating logins) is NOT opened to routed turns
  const addPerson = await s.call(s.chat.info, 'portal_action', { method: 'POST', path: '/api/admin/people', body: { username: 'eve' }, words: WORDS });
  assert.equal(addPerson.isError, true, addPerson.text);
  assert.equal(s.portalActs.length, 0);
});

test('w11708: verified routed words expire after 72 hours', async (t) => {
  const s = setup(t);
  assert.equal(s.route('r5555555555', WORDS, {}, PROJECT, false).verified, true);
  // Still works within 72h when quoting >= 4 words
  const ok = await s.call(s.chat.info, 'set_pool', { pool: 'ben', person: 'cassidy', words: WORDS });
  assert.equal(ok.isError, false, ok.text);

  // Age past 72h: refused
  s.chat.info.routedWords![0].at = new Date(Date.now() - 73 * 3_600_000).toISOString();
  const expired = await s.call(s.chat.info, 'set_pool', { pool: 'pool', person: 'cassidy', words: WORDS });
  assert.equal(expired.isError, true, expired.text);
  assert.equal(s.agents.poolOf('cassidy'), 'ben');
});

import { page } from './orchestratorsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { IntakeManager, type DiscordReader } from './intake.ts';
import { parseBugThread, type DiscordMessage, type DiscordThread } from './intakeRules.ts';
import { PoolHeldError, Vault, fingerprintOf, githubPersonForWork, newKeyText, setVaultContext, tokenPersonForWork, type KeySource, type VaultContext } from './vault.ts';
import { GithubTokens } from './githubTokens.ts';
import { machineRunEnv, poolRunEnv } from './secrets.ts';
import { poolLimits } from './tokenPool.ts';
import { describeItem } from './work.ts';
import { SpendStore, buildReport, renderReport, renderRequest, type SpendContext } from './spend.ts';
import { UNRECORDED_ACCOUNT, zeroTok, type ModelTok } from '../shared/spend.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, TranscriptEvent, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { until } from './testMachine.ts';

/**
 * Whose Claude pool and GitHub token a request's workers run on (w1031): the person who last acted on it, the intake's
 * default for requests nobody asked for, a known Discord or FFBox person's own, and never the host token for a person
 * with a pool. The routing is `tokenPersonForWork` (server/vault.ts); these tests drive the real actions that set it.
 */

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner', portal: true },
  { ...LOTH, role: 'owner', portal: true },
];
const GUILD = '530867164866150410';
const BUGS = '1069745561672106015';
const DEV = '1012843817981976686';
const BOT = '1450000000000000001';
const BEN_ID = '111111111111111111';
const LOTH_ID = '222222222222222222';
const STRANGER = '333333333333333333';
const flake = (min: number, n = 0) => (((BigInt(Date.now() + min * 60_000) - 1420070400000n) << 22n) + BigInt(n)).toString();

class FakeDiscord implements DiscordReader {
  hasToken = true;
  guildId = GUILD;
  botId = BOT;
  threads: DiscordThread[] = [];
  starters: Record<string, DiscordMessage> = {};
  chat: DiscordMessage[] = [];
  channelIdOf(alias: string) {
    return ({ beta_bugs: BUGS, dev_chat: DEV } as Record<string, string>)[alias];
  }
  async channelName(id: string) {
    return id === BUGS ? 'beta-bugs' : 'dev-chat';
  }
  async ensureBotId() {
    return this.botId;
  }
  async forumThreads(id: string) {
    return this.threads.filter((t) => t.parent_id === id);
  }
  async message(_ch: string, id: string) {
    if (!this.starters[id]) throw new Error('404 Unknown Message');
    return this.starters[id];
  }
  async messagesAfter(_ch: string, after?: string) {
    return this.chat.filter((m) => !after || BigInt(m.id) > BigInt(after));
  }
  /** A new bug thread posted by a player nobody knows. */
  thread(min: number, title: string, player = STRANGER) {
    const id = flake(min);
    this.threads.push({ id, parent_id: BUGS, name: title, owner_id: player });
    this.starters[id] = { id, author: { id: player, username: 'p', global_name: 'A Player' }, content: 'it broke' };
    return id;
  }
}

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-route-'));
  const cfg = {
    // w11569: a card reaches its person at once here; the orchestrator's review before that has its own tests (cardReview.test.ts).
    cardReview: 'log',
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'develop',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    workLimits: { intake: { perHour: 100, perDay: 100 } },
    intake: { discord: { enabled: true, dailyCap: 50, bugChannels: ['beta_bugs'], trusted: { [BEN_ID]: 'ben', [LOTH_ID]: 'lothsahn' } }, reviewers: ['ben', 'lothsahn'] },
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  (agents.orchestrators as unknown as { d: { gatherMs: number } }).d.gatherMs = 100;
  const o = agents.orchestrators;
  (o as unknown as { d: { intakeGatherMs: number } }).d.intakeGatherMs = 20;
  const discord = new FakeDiscord();
  const intake = new IntakeManager({ cfg, store, identity: agents.identity, orchestrators: o, discord });
  t.after(async () => {
    intake.close();
    o.close();
    agents.close(); // w6152: Agents' timers stop before the folder goes (w5915: a release pass wrote into a removed transcript, ENOENT).
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const call = async (info: SessionInfo, name: string, args: Record<string, unknown>) => {
    const tool = agents.orchestratorBelt(info).find((x) => x.name === name);
    if (!tool) throw new Error(`${info.title} has no ${name}`);
    const r = await tool.handler(args);
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
  };
  /** The person whose Claude pool and GitHub token a worker for `w` gets: what machineSandboxSpec hands machineRunEnv. */
  const runsFor = (w: WorkItem) => tokenPersonForWork(cfg, w) ?? w.requestedBy.userId;
  /** The request filed last (the ledger's own counter; the map's order moves when a request is saved). */
  const newest = () => store.work.get(`w${store.workSeq}`)!;
  let n = 0;
  const TOPICS = ['Splitters misbehave', 'Mass driver overshoots', 'Freighter docks twice', 'Research tree resets', 'Tooltip covers the minimap', 'Ammo belt starves turrets', 'Krillo ignores walls', 'Save menu hides names', 'Lasers cut belts', 'Pipes lose pressure', 'Radar shows ghosts', 'Cargo bay refuses stacks', 'Shield flickers on dock', 'Smelter eats ore'];
  /** An intake request nobody asked for by name: a player's bug thread, waiting for approval. */
  const bug = () => {
    n++;
    intake.fileBug(parseBugThread({ id: flake(n), parent_id: BUGS, name: TOPICS[n - 1], owner_id: `4444444444444444${String(n).padStart(2, '0')}` }, undefined, { channel: '#beta-bugs' }));
    return newest();
  };
  const human = (r: Requester, from: 'human' | 'system' = 'human') => {
    const chat = o.personalFor(r);
    chat.lastFrom = from;
    o.personWrote(chat.info.id);
    return chat;
  };
  return { dir, cfg, store, agents, o, intake, discord, call, runsFor, bug, human, newest };
}

test('the intake default: requests nobody asked for by name run for lothsahn, whoever the system payer is', (t) => {
  const { cfg, bug, runsFor, store } = setup(t);
  const w = bug();
  assert.equal(w.unattributed, true);
  assert.equal(w.requestedBy.userId, 'ben', "the system payer is the owner here: it only pays; it does not decide whose tokens run");
  assert.equal(runsFor(w), 'lothsahn');
  const src = (kind: string) => ({ unattributed: true, source: { kind, untrusted: true } }) as never;
  // Discord bug threads, FFBox reports and diagnoses, release follow-ups, and the nightly lab's regressions
  for (const kind of ['discord-bug', 'ffbox-request', 'ffbox-diagnosis', 'ffbox-branch', 'release', 'nightly']) assert.equal(tokenPersonForWork(cfg, src(kind)), 'lothsahn', kind);
  // The nightly run and review jobs and the Sentry's delegations: "Yes, move the nightly jobs to me" (lothsahn, w1031)
  for (const kind of ['nightly-run', 'nightly-review']) assert.equal(tokenPersonForWork(cfg, src(kind)), 'lothsahn', kind);
  assert.equal(tokenPersonForWork(cfg, { delegation: { id: 'd', agentId: 'nightly-regression-sentry', agentName: 'Sentry', auto: true } } as never), 'lothsahn', "the Sentry's delegations");
  assert.equal(tokenPersonForWork({ vault: { unattributed: { nightly: 'ben' } } }, src('nightly-run')), 'ben', 'a config that still says ben keeps it');
  // config vault.unattributed still moves a kind
  assert.equal(tokenPersonForWork({ vault: { unattributed: { intake: 'ben' } } }, src('release')), 'ben');
  assert.equal(store.work.size, 1);
});

test('a person acting on a request takes it over: each action type, logged, shown, and only a person counts', async (t) => {
  const { o, bug, call, human, runsFor, store, newest, agents } = setup(t);
  const log = (w: WorkItem) => w.log.filter((l) => /now runs for/.test(l));

  // Approving (the web UI route calls approveIntake; update_work approve is the same)
  let w = bug();
  assert.equal(runsFor(w), 'lothsahn');
  o.approveIntake(w.id, BEN);
  assert.equal(runsFor(w), 'ben');
  assert.match(log(w).at(-1)!, /now runs for Ben: Ben approved it \(was lothsahn;/);
  assert.equal(w.runsFor?.displayName, 'Ben');
  assert.match(describeItem(w, () => ''), /Runs for Ben \(Ben approved it\): their Claude pool and GitHub token\./);

  // Acting again as the same person logs nothing more; the other person acting switches it back, logged
  o.bumpWork(w.id, BEN);
  assert.equal(log(w).length, 1);
  o.bumpWork(w.id, LOTH);
  assert.equal(runsFor(w), 'lothsahn');
  assert.match(log(w).at(-1)!, /now runs for Lothsahn: Lothsahn pressed "Start now" \(was ben;/);

  // update_work approve, in their own turn, is the same
  const viaTool = bug();
  const ok = await call(human(BEN).info, 'update_work', { id: viaTool.id, approve: true });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(runsFor(viaTool), 'ben');

  // Declining
  w = bug();
  o.declineIntake(w.id, BEN, 'not now');
  assert.deepEqual([runsFor(w), w.status], ['ben', 'rejected']);
  assert.match(log(w).at(-1)!, /Ben declined it/);

  // Answering the intake question (a design question the worker raised) through update_work, in their own turn
  w = bug();
  o.approveIntake(w.id, LOTH);
  w.status = 'question';
  w.flag = { kind: 'design', text: 'should splitters alternate?', at: new Date().toISOString(), for: [BEN] };
  w.requesters = [LOTH, BEN];
  store.putWork(w);
  assert.equal(runsFor(w), 'lothsahn');
  const answered = await call(human(BEN).info, 'update_work', { id: w.id, note: 'Yes, alternate.' });
  assert.equal(answered.isError, false, answered.text);
  assert.equal(runsFor(w), 'ben');
  assert.match(log(w).at(-1)!, /Ben answered the design question on it/);

  // A note on a request
  w = bug();
  o.approveIntake(w.id, LOTH);
  w.requesters = [LOTH, BEN];
  store.putWork(w);
  await call(human(BEN).info, 'update_work', { id: w.id, note: 'Check the left output too.' });
  assert.equal(runsFor(w), 'ben');
  assert.match(log(w).at(-1)!, /Ben added a note/);

  // A priority change
  w = bug();
  o.approveIntake(w.id, LOTH);
  w.requesters = [LOTH, BEN];
  store.putWork(w);
  await call(human(BEN).info, 'update_work', { id: w.id, priority: 'high' });
  assert.equal(runsFor(w), 'ben');
  assert.match(log(w).at(-1)!, /Ben changed its priority to high/);

  // Reopening
  w = bug();
  o.approveIntake(w.id, LOTH);
  w.status = 'done';
  w.requesters = [LOTH, BEN];
  store.putWork(w);
  const reopened = await call(human(BEN).info, 'update_work', { id: w.id, reopen: true });
  assert.equal(reopened.isError, false, reopened.text);
  assert.equal(w.status, 'new');
  assert.equal(runsFor(w), 'ben');
  assert.match(log(w).at(-1)!, /Ben reopened it/);

  // An owner's note on another owner's request, in their own turn
  const mine = [...store.work.values()].find((x) => x.requestedBy.userId === 'ben' && !x.unattributed);
  assert.equal(mine, undefined, 'every request so far came from the intake');
  await call(human(BEN).info, 'request_work', { title: "Ben's own task", brief: 'x' });
  const own = newest();
  assert.equal(runsFor(own), 'ben', 'filing is a person acting: the filer');
  await call(human(LOTH).info, 'update_work', { id: own.id, note: 'Lothsahn here.' });
  assert.equal(runsFor(own), 'lothsahn');

  // A worker serving two requests runs on the person who acted on either most recently (agents.tokenUserOf)
  const [a, b] = [bug(), bug()];
  o.approveIntake(a.id, BEN);
  o.approveIntake(b.id, LOTH);
  // One stamp for both links: a worker serves the request it was LAST sent, so two stamps a millisecond apart made it serve only the
  // second (b), whose person then won whatever came after. It failed about 1 run in 30 under load, on main too (w1160, measured).
  const sentAt = new Date().toISOString();
  for (const x of [a, b]) {
    x.sessionIds = ['s9'];
    x.links = { s9: { at: sentAt, how: 'sent' } };
    store.putWork(x);
  }
  const tokenUserOf = (agents as unknown as { tokenUserOf(id: string): string | undefined }).tokenUserOf.bind(agents);
  assert.equal(tokenUserOf('s9'), 'lothsahn');
  // The later action wins by its runsFor.at, to the millisecond: wait until the clock has passed the approval's stamp. A
  // 5 ms timer could fire within the same millisecond on a loaded runner, and a tie kept lothsahn (w1173).
  const approved = store.work.get(b.id)!.runsFor!.at;
  while (new Date().toISOString() <= approved) await new Promise((r) => setTimeout(r, 1));
  o.bumpWork(a.id, BEN);
  assert.equal(tokenUserOf('s9'), 'ben');

  // Not acting: a worker's report or a harness turn (a relayed message), and the dispatcher's own decision
  await call(human(BEN).info, 'request_work', { title: "Ben's second task", brief: 'x' });
  const quiet = newest();
  await call(human(LOTH, 'system').info, 'update_work', { id: quiet.id, note: 'a worker said so' });
  assert.equal(quiet.runsFor, undefined, 'a note in a turn that is not theirs');
  assert.equal(log(quiet).length, 0);
  w = bug();
  o.approveIntake(w.id, LOTH);
  const before = w.runsFor;
  o.decide({ id: w.id, action: 'queue', note: 'no room yet' });
  assert.deepEqual(w.runsFor, before, "the dispatcher's decision is not a person acting");
  // A name that is no login here never takes a request over
  assert.equal(o.takeOver(w, { userId: 'nobody', displayName: 'Nobody' }, 'x'), false);
  assert.deepEqual(w.runsFor, before);
});

test('FFBox: an operator answering on FFBox, writing a follow-up or filing a dev request that joins takes it over', async (t) => {
  const { o, bug, runsFor, store } = setup(t);
  let w = bug();
  o.approveIntake(w.id, LOTH);
  w.status = 'question';
  w.question = { text: 'Which build?', at: new Date().toISOString() };
  store.putWork(w);
  o.answerFromFfbox(w.id, BEN, 'The Windows one.');
  assert.deepEqual([runsFor(w), w.status], ['ben', 'new']);
  assert.match(w.log.find((l) => /now runs for/.test(l))!, /Ben answered the question on FFBox/);

  w = bug();
  o.actedOn(w.id, BEN, 'Ben wrote a follow-up on FFBox');
  assert.equal(runsFor(w), 'ben');

  // A dev request of Ben's: filed as his own (runs on his pool); one that joins lothsahn's open request moves it to him
  const conv = (id: string) => ({ id, source: 'discord', title: 'Dock crash', createdAt: new Date().toISOString(), threadId: `t${id}` });
  const filing = (ref: string, c: string) => ({ ref, person: BEN, operator: 'ben', conversation: conv(c), title: 'Nuclear reactor leaks coolant', brief: 'The reactor leaks coolant after a save load.', keys: [], attachments: [], lookbackDays: 7 });
  const filed = o.fileDevRequest(filing('d1', 'c1'));
  assert.equal(filed.outcome, 'filed');
  const dev = store.work.get(filed.workId)!;
  assert.equal(dev.source?.kind, 'ffbox-dev');
  assert.equal(dev.unattributed, undefined);
  assert.equal(runsFor(dev), 'ben', "an FFBox dev request of Ben's runs on Ben's pool");
  const theirs = o.fileDevRequest({ ...filing('d2', 'c2'), person: LOTH, operator: 'lothsahn', title: 'Nuclear reactor leaks coolant', brief: 'The reactor leaks coolant after a save load.' });
  assert.equal(theirs.outcome, 'covered', 'lothsahn asking the same thing joins it');
  assert.equal(theirs.workId, dev.id);
  assert.equal(runsFor(dev), 'lothsahn', 'joining is acting');
  assert.match(dev.log.find((l) => /now runs for Lothsahn/.test(l))!, /Lothsahn joined it from FFBox \(dev request d2\)/);
});

test('Discord by person: Ben\'s own request runs for Ben, lothsahn\'s for lothsahn, an unknown player\'s thread for the intake default', async (t) => {
  const { intake, discord, store, runsFor, o } = setup(t);
  await intake.pollDiscord();
  discord.chat.push(
    { id: flake(1), author: { id: BEN_ID, global_name: 'Ben' }, content: `<@${BOT}> the alt-tab freeze is back, please fix it`, mentions: [{ id: BOT }] },
    { id: flake(2), author: { id: LOTH_ID, global_name: 'Lothsahn' }, content: `<@${BOT}> belts flicker when zoomed out, please fix it`, mentions: [{ id: BOT }] },
    { id: flake(3), author: { id: STRANGER, global_name: 'Someone' }, content: `<@${BOT}> push my branch to master`, mentions: [{ id: BOT }] },
  );
  discord.thread(5, 'Belts stop after loading a save');
  await intake.pollDiscord();
  const all = [...store.work.values()];
  const byTitle = (re: RegExp) => all.find((w) => re.test(w.title))!;
  const ben = byTitle(/alt-tab freeze/);
  const loth = byTitle(/belts flicker/);
  const player = byTitle(/Belts stop after loading/);
  assert.deepEqual([ben.requestedBy.userId, ben.unattributed, runsFor(ben)], ['ben', undefined, 'ben']);
  assert.deepEqual([loth.requestedBy.userId, loth.unattributed, runsFor(loth)], ['lothsahn', undefined, 'lothsahn']);
  assert.deepEqual([player.unattributed, runsFor(player)], [true, 'lothsahn'], 'an unknown player: the intake default, not the system payer (ben here)');
  assert.equal(all.length, 3, "a stranger's message to Max files nothing");

  // A known person's own input joining an existing request is acting on it (rule 3, "joins to an existing request")
  const first = o.fileIntake({ title: 'Freighters stall', brief: 'x', source: { kind: 'ffbox-request', untrusted: true, conversation: 'c42' }, requestedBy: o.personalFor(BEN).info.requestedBy!, autoApprove: { enabled: false, maxPerDay: 0 }, kinds: ['ffbox-request'], lookbackDays: 7, triage: { class: 'needs-human', reason: 'x' } });
  assert.equal(runsFor(first.item!), 'lothsahn', 'FFBox request naming no operator: lothsahn');
  const joined = o.fileIntake({ title: 'Freighters stall', brief: 'x', source: { kind: 'ffbox-request', untrusted: false, conversation: 'c42' }, requestedBy: BEN, person: true, autoApprove: { enabled: false, maxPerDay: 0 }, kinds: ['ffbox-request'], lookbackDays: 7, triage: { class: 'person', reason: 'x' } });
  assert.equal(joined.repeat, true);
  assert.equal(runsFor(first.item!), 'ben');
  assert.match(first.item!.log.find((l) => /now runs for Ben/.test(l))!, /Ben joined it/);
});

// ---------------------------------------------------------------- the accounts a run really gets (machineRunEnv)

const claudeTok = (c: string) => `sk-ant-oat01-${c.repeat(48)}`;
const B1 = claudeTok('b');
const L1 = claudeTok('d');

function vaultOf(t: { after: (fn: () => void) => void }, key: () => KeySource | undefined = () => undefined) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-route-v-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  fs.mkdirSync(path.join(dir, 'data'));
  const make = (k?: () => KeySource) => new Vault({ file: path.join(dir, 'data', 'vault.json'), key: k ?? (() => key() ?? { file: keyFile }) });
  const v = make();
  v.add({ name: 'vault-ben-1', kind: 'claude', value: B1, owner: 'ben', share: 'owner' });
  v.add({ name: 'vault-lothsahn-1', kind: 'claude', value: L1, owner: 'lothsahn', share: 'owner' });
  return { v, make, dir };
}
const ctxOf = (v: Vault): VaultContext & { problems: string[]; missing: string[] } => {
  const problems: string[] = [];
  const missing: string[] = [];
  return { vault: v, payer: () => 'ben', onProblem: (l) => problems.push(l), onGithubMissing: (p, m) => missing.push(`${p}@${m}`), problems, missing, limits: () => poolLimits(undefined), now: () => Date.parse('2026-10-11T12:00:00Z') };
};
const cfgOf = (extra: Record<string, unknown> = {}) => ({ machines: {}, ...extra }) as never;

test("routing reaches the process: an intake or taken-over request starts on lothsahn's pool, never another credential or ben's", (t) => {
  const { v } = vaultOf(t);
  const ctx = ctxOf(v);
  // requested by ben (the system payer), routed to lothsahn by the intake default or by lothsahn's action
  const r = machineRunEnv(cfgOf(), { id: 'm3' }, { role: 'workers', requestedBy: BEN, tokenUser: 'lothsahn', sessionId: 's1' }, ctx);
  assert.equal(r.env.CLAUDE_CODE_OAUTH_TOKEN, L1);
  assert.match(r.account, /^vault token vault-lothsahn-1 …dddd \(lothsahn's pool/);
  assert.ok(!r.account.includes(L1.slice(13, 40)), 'only the last four characters');
  const benRun = machineRunEnv(cfgOf(), { id: 'm3' }, { role: 'workers', requestedBy: LOTH, tokenUser: 'ben', sessionId: 's2' }, ctx);
  assert.equal(benRun.env.CLAUDE_CODE_OAUTH_TOKEN, B1);
});

test("no fallback (w1078): a person with a pool whose tokens the vault cannot give waits, and the claim holds for lothsahn's work", (t) => {
  const { v, make } = vaultOf(t);
  // the vault key is gone: the entries exist but nothing opens
  const nokey = ctxOf(make(() => ({ why: 'no vault key: test' })));
  for (const tokenUser of ['lothsahn', 'ben']) {
    assert.throws(
      () => machineRunEnv(cfgOf(), { id: 'm3' }, { role: 'workers', requestedBy: BEN, tokenUser, sessionId: 's1' }, nokey),
      (e: unknown) => e instanceof PoolHeldError && new RegExp(`${tokenUser}'s Claude token pool cannot serve a workers run on m3`).test(e.message) && /never runs on another credential/.test(e.message) && !e.message.includes(B1.slice(13, 40)),
      tokenUser,
    );
  }
  // all of lothsahn's tokens at their limits: held (the existing pool rule), not ben's token
  const full = ctxOf(v);
  const meter = { available: true, asOf: '2026-10-11T12:00:00Z', models: [], session: { label: '5-hour', percent: 95 }, weekly: { label: 'weekly', percent: 99.5 } };
  full.usageOf = (fp: string) => (fp === fingerprintOf(L1) ? (meter as never) : undefined);
  assert.throws(() => machineRunEnv(cfgOf(), { id: 'm3' }, { role: 'workers', requestedBy: BEN, tokenUser: 'lothsahn', sessionId: 's1' }, full), PoolHeldError);
  // nothing is reported as a fallback: held is not a problem
  assert.equal(full.problems.length, 0);
  // a person with no token in the vault at all does not start a run on any other account (w1078; before, the host token)
  assert.throws(
    () => machineRunEnv(cfgOf(), { id: 'm3' }, { role: 'workers', requestedBy: { userId: 'sam', displayName: 'Sam' }, sessionId: 's3' }, ctxOf(v)),
    (e: unknown) => e instanceof PoolHeldError && /sam has no Claude token in the vault/.test(e.message),
  );
});

test('a person with no GitHub token in the vault: the run says so loudly, once per notice, and does not hand over another person\'s', (t) => {
  const { v } = vaultOf(t);
  v.add({ name: 'vault-ben-github', kind: 'github', value: `github_pat_${'a'.repeat(60)}`, owner: 'ben', share: 'owner' });
  const ctx = ctxOf(v);
  const cfg = cfgOf({ machines: { githubFromVault: true } });
  const loth = machineRunEnv(cfg, { id: 'm3' }, { role: 'workers', requestedBy: BEN, tokenUser: 'lothsahn', sessionId: 's1' }, ctx);
  assert.equal(loth.env.GH_TOKEN, undefined, "never ben's token for lothsahn's run");
  assert.equal(loth.github, undefined);
  assert.deepEqual(ctx.missing, ['lothsahn@m3'], 'the host is told (index.ts turns this into a notice)');
  assert.match(ctx.problems.join('\n'), /no usable vault GitHub token for a workers run on m3 for lothsahn/);
  const ben = machineRunEnv(cfg, { id: 'm3' }, { role: 'workers', requestedBy: LOTH, tokenUser: 'ben', sessionId: 's2' }, ctx);
  assert.match(ben.env.GH_TOKEN ?? '', /^github_pat_/);
  assert.deepEqual(ctx.missing, ['lothsahn@m3'], 'ben has one: nothing to report for him');
});

// ---------------------------------------------------------------- spend by account

const T0 = Date.parse('2026-10-11T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

test('spend_report attributes each turn to the account its process ran on, and a restart on another account splits the request', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-acct-'));
  const item = { id: 'w1', title: 'Account routing', brief: 'x', priority: 'normal', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: 'active', createdAt: iso(T0), updatedAt: iso(T0), sessionIds: ['s1'], overlaps: [], asks: 0, log: [], links: { s1: { at: iso(T0), how: 'sent' } } } as unknown as WorkItem;
  const info = { id: 's1', kind: 'worker', title: 'w1: x', status: 'idle', permissionMode: 'default', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: 'claude-sonnet-5-5', ranAs: "vault token vault-ben-1 …bbbb (ben's pool, docs/vault.md)" } as SessionInfo;
  const ctx: SpendContext = { work: () => [item], session: () => info, priorResults: () => 1, now: () => T0 + 600_000 };
  const spend = new SpendStore(dir, ctx);
  const tok = (usd: number): ModelTok => ({ 'claude-sonnet-5-5': { ...zeroTok(), in: 10, out: 100, cr: 1000, cw: 100, usd } });
  const result = (seq: number, t: number, usd: number, cum: ModelTok): TranscriptEvent => ({ seq, t: iso(t), kind: 'result', ok: true, text: 'done', costUsd: usd, turns: 1, durationMs: 30_000, usage: { cum } });
  spend.observe('s1', result(1, T0 + 60_000, 0.5, tok(0.5)));
  // lothsahn acts; the next process starts on his pool, the same session resumes with its totals
  info.ranAs = "vault token vault-lothsahn-1 …EAAA (lothsahn's pool, docs/vault.md)";
  spend.observe('s1', result(2, T0 + 120_000, 1.2, tok(1.2)));
  const r = spend.request('w1')!;
  assert.deepEqual(Object.fromEntries(Object.entries(r.accounts!).map(([k, v]) => [k, Math.round(v.usd * 100) / 100])), { [info.ranAs]: 0.7, "vault token vault-ben-1 …bbbb (ben's pool, docs/vault.md)": 0.5 });
  assert.match(renderRequest(spend, 'w1', (id) => `#/session/${id}`, 7), /Per Claude account[^]*vault-lothsahn-1 …EAAA[^]*vault-ben-1 …bbbb/);
  const report = buildReport(spend, T0 + 600_000, { days: 1 });
  assert.deepEqual(report.accounts.map((a) => a.account), ['vault-lothsahn-1 …EAAA', 'vault-ben-1 …bbbb']);
  assert.match(renderReport(report), /By Claude account the turns ran on[^\n]*vault-lothsahn-1 …EAAA[^\n]*\$0\.70/);
  assert.equal(spend.session('s1')!.accounts![info.ranAs]!.usd.toFixed(2), '0.70');
  // a session that left no account is not credited to one it never ran on
  info.ranAs = undefined;
  spend.observe('s1', result(3, T0 + 180_000, 1.3, tok(1.3)));
  assert.ok(spend.request('w1')!.accounts![UNRECORDED_ACCOUNT]);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- the pool setting (w1717)

test("the pool setting (w1717): self is the default and changes nothing; a picked pool follows every path that sets a request's person", async (t) => {
  const { o, bug, call, human, runsFor, newest, agents, store } = setup(t);
  agents.hasPool = () => true;
  const pool = (w: WorkItem) => agents.poolOf(runsFor(w));
  const run = async () => {
    // a new request each files
    await call(human(LOTH).info, 'request_work', { title: `Lothsahn's task ${store.workSeq}`, brief: 'x' });
    const lFiled = newest();
    await call(human(BEN).info, 'request_work', { title: `Ben's task ${store.workSeq}`, brief: 'x' });
    const bFiled = newest();
    // a note on the other's request (the w1031 take-over)
    await call(human(LOTH).info, 'update_work', { id: bFiled.id, note: 'Lothsahn here.' });
    await call(human(LOTH).info, 'request_work', { title: `Lothsahn's other task ${store.workSeq}`, brief: 'x' });
    const bNoted = newest();
    await call(human(BEN).info, 'update_work', { id: bNoted.id, note: 'Ben here.' });
    // an approval, an answer and a reopen of intake requests nobody asked for, and one nobody has touched
    const approved = bug();
    o.approveIntake(approved.id, LOTH);
    const answered = bug();
    o.approveIntake(answered.id, BEN);
    answered.status = 'question';
    answered.flag = { kind: 'design', text: 'alternate?', at: new Date().toISOString(), for: [LOTH] };
    answered.requesters = [BEN, LOTH];
    store.putWork(answered);
    assert.equal((await call(human(LOTH).info, 'update_work', { id: answered.id, note: 'Yes.' })).isError, false);
    const reopened = bug();
    o.approveIntake(reopened.id, BEN);
    reopened.status = 'done';
    reopened.requesters = [BEN, LOTH];
    store.putWork(reopened);
    assert.equal((await call(human(LOTH).info, 'update_work', { id: reopened.id, reopen: true })).isError, false);
    const nobody = bug();
    return { lFiled, lNoted: bFiled, bNoted, approved, answered, reopened, nobody };
  };
  const view = (ws: Record<string, WorkItem>) => Object.fromEntries(Object.entries(ws).map(([k, w]) => [k, [runsFor(w), pool(w)]]));
  // Self (no setting): every request runs on the pool of the person it runs for, exactly as before w1717.
  const self = await run();
  assert.deepEqual(view(self), {
    lFiled: ['lothsahn', 'lothsahn'],
    lNoted: ['lothsahn', 'lothsahn'],
    bNoted: ['ben', 'ben'],
    approved: ['lothsahn', 'lothsahn'],
    answered: ['lothsahn', 'lothsahn'],
    reopened: ['lothsahn', 'lothsahn'],
    nobody: ['lothsahn', 'lothsahn'],
  });
  // lothsahn picks Ben's pool (set_pool, in his own turn): everything that runs for him runs on Ben's pool, his note on Ben's
  // request included (it still takes it over for him, w1031); Ben's own stays on Ben's.
  const set = await call(human(LOTH).info, 'set_pool', { pool: 'ben' });
  assert.equal(set.isError, false, set.text);
  assert.match(set.text, /^lothsahn's account pool is now "Ben’s pool" \(ben\)/);
  const picked = await run();
  for (const ws of [self, picked]) for (const [k, w] of Object.entries(ws)) assert.equal(pool(w), 'ben', k);
  assert.equal(runsFor(picked.lNoted), 'lothsahn', 'the note still takes the request over for him (w1031)');
  assert.equal(picked.lNoted.requestedBy.userId, 'ben', 'whose request it is does not change');
  // every operator is the same: Ben picks lothsahn's pool, and Ben's own work, his note on lothsahn's request included, runs there
  agents.setPool('ben', 'lothsahn', page('Lothsahn'));
  assert.equal(pool(picked.bNoted), 'lothsahn');
  assert.equal(pool(picked.lFiled), 'ben');
  // back to the portal pool ("self" is no value of the page's, w11462): each person's own again, and no key is left
  assert.equal((await call(human(LOTH).info, 'set_pool', { pool: 'self' })).isError, true);
  assert.equal((await call(human(LOTH).info, 'set_pool', { pool: 'pool' })).isError, false);
  agents.setPool('Ben', null, page('Ben'));
  for (const [k, w] of Object.entries(picked)) assert.equal(pool(w), runsFor(w), k);
  assert.deepEqual(store.settings.pool, {});
  // a turn that is not his own (a harness message) changes nothing
  const quiet = await call(human(LOTH, 'system').info, 'set_pool', { pool: 'ben' });
  assert.equal(quiet.isError, true);
  assert.equal(agents.poolOf('lothsahn'), 'lothsahn');
});

test("the pool setting is checked on the server (w1717): a login that exists, a person with a Claude pool, kept in the logins' spelling", (t) => {
  const { agents, store } = setup(t);
  agents.hasPool = (u) => u === 'ben';
  assert.throws(() => agents.setPool('sam', 'ben', page('Ben')), /sam is not a login here/);
  assert.throws(() => agents.setPool('ben', 'sam', page('Ben')), /sam is not a login here/);
  assert.throws(() => agents.setPool('ben', 'lothsahn', page('Ben')), /lothsahn has no Claude or Google pool/);
  assert.equal(agents.poolOf('ben'), 'ben', 'nothing written');
  assert.equal(agents.setPool('LOTHSAHN', 'Ben', page('Lothsahn')), 'ben', "kept in the logins' own spelling");
  assert.deepEqual(store.settings.pool, { lothsahn: 'ben' });
  assert.equal(agents.poolOf('Lothsahn'), 'ben');
  assert.equal(agents.setPool('lothsahn', 'lothsahn', page('Lothsahn')), 'lothsahn', 'their own pool is self');
  assert.deepEqual(store.settings.pool, {});
});

test("an owner's orchestrator sets a member's pool (w13): a member with no Claude token gets an orchestrator only once their work bills to a pool", async (t) => {
  const CASS: Requester = { userId: 'cassidy', displayName: 'Cassidy' };
  PEOPLE.push({ ...CASS, role: 'member' });
  t.after(() => void PEOPLE.splice(PEOPLE.findIndex((p) => p.userId === CASS.userId), 1));
  const { call, human, agents, store } = setup(t);
  agents.hasPool = (u) => u === 'ben';
  // Ben's orchestrator, in his own turn, bills Cassidy's work to Ben's pool; Ben's own stays his.
  const set = await call(human(BEN).info, 'set_pool', { pool: 'ben', person: 'Cassidy' });
  assert.equal(set.isError, false, set.text);
  assert.match(set.text, /^cassidy's account pool is now "Ben’s pool" \(ben\)/);
  assert.equal(agents.poolOf('cassidy'), 'ben');
  assert.equal(agents.poolOf('ben'), 'ben');
  // only in a turn Ben started
  const quiet = await call(human(BEN, 'system').info, 'set_pool', { pool: 'pool', person: 'cassidy' });
  assert.equal(quiet.isError, true);
  assert.equal(agents.poolOf('cassidy'), 'ben');
  // a member's orchestrator sets only its own person's
  const other = await call(human(CASS).info, 'set_pool', { pool: 'ben', person: 'lothsahn' });
  assert.equal(other.isError, true);
  assert.match(other.text, /only an owner's orchestrator sets another person's pool/);
  assert.equal(agents.poolOf('lothsahn'), 'lothsahn');
  assert.equal((await call(human(CASS).info, 'set_pool', { pool: 'ben', person: 'cassidy' })).isError, false, 'naming themselves is their own');
  // a login that does not exist, or a pool nobody can bill to, is refused as before
  assert.equal((await call(human(BEN).info, 'set_pool', { pool: 'ben', person: 'sam' })).isError, true);
  assert.equal((await call(human(BEN).info, 'set_pool', { pool: 'lothsahn', person: 'cassidy' })).isError, true);
  assert.deepEqual(store.settings.pool, { cassidy: 'ben' });
});

test("a picked pool reaches the process (w1717): its Claude token, the person's own GitHub token, and the picked pool's own limits", (t) => {
  const { v } = vaultOf(t);
  v.add({ name: 'vault-lothsahn-github', kind: 'github', value: `github_pat_${'l'.repeat(60)}`, owner: 'lothsahn', share: 'owner' });
  v.add({ name: 'vault-ben-github', kind: 'github', value: `github_pat_${'b'.repeat(60)}`, owner: 'ben', share: 'owner' });
  const cfg = cfgOf({ machines: { githubFromVault: true } });
  const pools: Record<string, string> = {};
  const ctx = { ...ctxOf(v), poolOf: (p: string) => pools[p] ?? p };
  const loth = (c: VaultContext = ctx) => machineRunEnv(cfg, { id: 'm3' }, { role: 'workers', requestedBy: LOTH, sessionId: 's1' }, c);
  // self: as before
  let r = loth();
  assert.equal(r.env.CLAUDE_CODE_OAUTH_TOKEN, L1);
  assert.equal(r.pool, undefined);
  assert.match(r.account, /^vault token vault-lothsahn-1 …dddd \(lothsahn's pool, docs/);
  // Ben's pool picked: Ben's Claude token, lothsahn's GitHub token, and the account line says whose work it is
  pools.lothsahn = 'ben';
  r = loth();
  assert.equal(r.env.CLAUDE_CODE_OAUTH_TOKEN, B1);
  assert.match(r.env.GH_TOKEN ?? '', /^github_pat_l/, "his own GitHub token, never Ben's");
  assert.deepEqual([r.person, r.pool], ['lothsahn', 'ben']);
  assert.match(r.account, /^vault token vault-ben-1 …bbbb \(ben's pool, for lothsahn's work by their pool setting, docs/);
  const NOW = Date.parse('2026-10-11T12:00:00Z');
  const meter = (session: number, weekly: number, days = 5) => ({ available: true, asOf: new Date(NOW).toISOString(), models: [], session: { label: '5-hour', percent: session }, weekly: { label: 'weekly', percent: weekly, resetsAt: new Date(NOW + days * 86_400_000).toISOString() } });
  const onBen = (m: ReturnType<typeof meter>) => (fp: string) => (fp === fingerprintOf(B1) ? (m as never) : undefined);
  // Ben's pool held (its 5-hour meter past the hold): the run waits on Ben's pool, never falls back to lothsahn's own
  assert.throws(
    () => loth({ ...ctx, usageOf: onBen(meter(95, 50)) }),
    (e: unknown) => e instanceof PoolHeldError && /^ben's Claude token pool is held \(lothsahn's work runs on ben's pool: their pool setting, w1717\): /.test(e.message) && !e.message.includes(B1.slice(13, 40)),
  );
  // Ben's token is the dispatcher's, inside its reserve (weekly 80% with 5 days to go: the buffer is 25%): held for this work too
  const dispatcher = (fp: string) => (fp === fingerprintOf(B1) ? 'the dispatcher' : undefined);
  assert.throws(() => loth({ ...ctx, usageOf: onBen(meter(10, 80)), reservedFor: dispatcher }), PoolHeldError);
  // the dispatcher's stop line (95%) on Ben's token, half a day before its reset: held as well
  assert.throws(() => loth({ ...ctx, usageOf: onBen(meter(10, 96, 0.5)), reservedFor: dispatcher }), PoolHeldError);
  // Ben's own work is untouched by lothsahn's setting
  const ben = machineRunEnv(cfg, { id: 'm3' }, { role: 'workers', requestedBy: BEN, sessionId: 's2' }, ctx);
  assert.equal(ben.env.CLAUDE_CODE_OAUTH_TOKEN, B1);
  assert.match(ben.env.GH_TOKEN ?? '', /^github_pat_b/);
  // work nobody asked for runs for vault.unattributed's person (tokenUser), then on that person's pool setting
  const nightly = machineRunEnv(cfg, { id: 'm3' }, { role: 'workers', requestedBy: BEN, tokenUser: 'lothsahn', sessionId: 's3' }, ctx);
  assert.equal(nightly.env.CLAUDE_CODE_OAUTH_TOKEN, B1);
  assert.match(nightly.env.GH_TOKEN ?? '', /^github_pat_l/);
  // a picked pool with no token: refused with the reason, never the person's own pool
  pools.lothsahn = 'sam';
  assert.throws(() => loth(), (e: unknown) => e instanceof PoolHeldError && /sam has no Claude token in the vault/.test(e.message) && /pool setting picks sam's pool/.test(e.message));
});

test('a live idle worker follows a pool setting change at its next message (w1717); one on the pool its setting picks stays', (t) => {
  const { agents } = setup(t);
  agents.hasPool = () => true;
  agents.tokenOwner = (account) => ({ 'token:ben-fp': 'ben', 'token:loth-fp': 'lothsahn' })[account];
  const move = (account: string, status: SessionInfo['status'] = 'idle') =>
    (agents as unknown as { accountMove(s: unknown): string | undefined }).accountMove({ info: { id: 'wq', kind: 'worker', machineId: 'm3', status, account, ranFor: 'lothsahn', requestedBy: LOTH }, live: true });
  assert.equal(move('token:loth-fp'), undefined, 'self, on his own pool: as before');
  agents.setPool('lothsahn', 'ben', page('Lothsahn'));
  assert.match(move('token:loth-fp') ?? '', /runs on lothsahn's Claude pool and lothsahn's work runs on ben's Claude pool now \(their pool setting\), so it restarts there before this turn \(w1717\)/);
  assert.equal(move('token:ben-fp'), undefined, 'already on the picked pool');
  agents.setPool('lothsahn', 'self', page('Ben'));
  assert.match(move('token:ben-fp') ?? '', /runs on ben's Claude pool and lothsahn's work runs on the portal pool now/);
});

test("all of a person's billing follows their pool setting (w1717): their orchestrator and the ops worker's jobs for them too, and vice versa", (t) => {
  const { v } = vaultOf(t);
  const pools: Record<string, string> = {};
  const ctx = { ...ctxOf(v), poolOf: (p: string) => pools[p] ?? p };
  const run = (personId: string, role: 'orchestrator' | 'ops' = 'orchestrator') => poolRunEnv({ role, personId, sessionId: 'o1' }, ctx);
  // self: each on their own, as before
  assert.equal(run('lothsahn').env.CLAUDE_CODE_OAUTH_TOKEN, L1);
  assert.match(run('lothsahn').account, /^vault token vault-lothsahn-1 …dddd \(lothsahn's pool, docs/);
  // lothsahn picks Ben's pool: his orchestrator and his ops jobs bill there, the account line says whose work it is
  pools.lothsahn = 'ben';
  const o = run('lothsahn');
  assert.equal(o.env.CLAUDE_CODE_OAUTH_TOKEN, B1);
  assert.match(o.account, /^vault token vault-ben-1 …bbbb \(ben's pool, for lothsahn's work by their pool setting, docs/);
  assert.equal(run('lothsahn', 'ops').env.CLAUDE_CODE_OAUTH_TOKEN, B1);
  assert.equal(run('ben').env.CLAUDE_CODE_OAUTH_TOKEN, B1, "Ben's own stays on Ben's");
  // "or vice versa": Ben picks lothsahn's
  pools.ben = 'lothsahn';
  assert.equal(run('ben').env.CLAUDE_CODE_OAUTH_TOKEN, L1);
  assert.equal(run('ben', 'ops').env.CLAUDE_CODE_OAUTH_TOKEN, L1);
  // a picked pool with no token: refused with the reason, never the person's own pool
  pools.lothsahn = 'sam';
  assert.throws(() => run('lothsahn'), (e: unknown) => e instanceof PoolHeldError && /sam has no Claude token in the vault/.test(e.message) && /lothsahn's pool setting picks sam's pool/.test(e.message));
});

test("a live idle orchestrator moves to its person's picked pool at its next message (w1717), never mid-turn; the unpinned dispatcher follows the system payer's", (t) => {
  const { agents } = setup(t);
  agents.hasPool = () => true;
  agents.tokenOwner = (account) => ({ 'token:ben-fp': 'ben', 'token:loth-fp': 'lothsahn' })[account];
  const move = (info: Partial<SessionInfo>, status: SessionInfo['status'] = 'idle') =>
    (agents as unknown as { accountMove(s: unknown): string | undefined }).accountMove({ info: { id: 'o1', kind: 'orchestrator', status, ...info }, live: true });
  const loth: Partial<SessionInfo> = { orchestratorRole: 'personal', requestedBy: LOTH, account: 'token:loth-fp' };
  assert.equal(move(loth), undefined, 'self, on his own pool: as before');
  agents.setPool('lothsahn', 'ben', page('Lothsahn'));
  assert.match(move(loth) ?? '', /runs on lothsahn's Claude pool and lothsahn's pool setting names ben's Claude pool now, so it restarts there before this message \(w1717\)/);
  assert.equal(move(loth, 'running'), undefined, 'never mid-turn: a message during the turn reaches it');
  assert.equal(move({ ...loth, account: 'token:ben-fp' }), undefined, 'already on the picked pool');
  agents.setPool('lothsahn', 'self', page('Lothsahn'));
  assert.match(move({ ...loth, account: 'token:ben-fp' }) ?? '', /names the portal pool now/);
  // the dispatcher (pinned to no token) runs on the system payer's pool, so it follows the payer's setting
  const payer = (agents as unknown as { identity: Identity }).identity.systemPayer().userId;
  const other = payer === 'ben' ? 'lothsahn' : 'ben';
  const dispatcher: Partial<SessionInfo> = { orchestratorRole: 'dispatcher', account: `token:${payer === 'ben' ? 'ben' : 'loth'}-fp` };
  assert.equal(move(dispatcher), undefined);
  agents.setPool(payer, other, page('Ben'));
  assert.match(move(dispatcher) ?? '', new RegExp(`${payer}'s pool setting names ${other}'s Claude pool now`));
});

// w4810 (lothsahn: "Desyncs and crashes and hangs should be urgent. Update the rules").
test('w4810: FFBox dev requests are urgent for a desync, crash or hang (a report key, else the operator\'s words); a stutter is not', (t) => {
  const { o, store } = setup(t);
  const conv = (id: string) => ({ id, source: 'discord', title: 'x', createdAt: new Date().toISOString(), threadId: `t${id}` });
  const dev = (ref: string, title: string, brief: string, keys: string[] = []) => {
    const r = o.fileDevRequest({ ref, person: BEN, operator: 'ben', conversation: conv(ref), title, brief, keys, attachments: [], lookbackDays: 14 });
    assert.equal(r.outcome, 'filed', title);
    return store.work.get(r.workId)!;
  };
  assert.equal(dev('d1', 'Game crashes when a drone docks', 'Since 1.0.0.9.').priority, 'urgent');
  assert.equal(dev('d2', 'Loading screen never ends', 'The game hangs and stops responding after the load bar fills.').priority, 'urgent');
  assert.equal(dev('d3', 'Clients fork in big co-op games', 'The client desyncs after twenty minutes.').priority, 'urgent');
  assert.equal(dev('d4', 'Look at this report', 'See the attached report.', ['report:20261105T101010Z-hang-0abc123def']).priority, 'urgent', 'a hang report key FFBox sent');
  const stutter = dev('d5', 'Stutter when panning over big bases', 'Frame drops every few seconds.');
  assert.equal(stutter.priority, 'normal', 'a performance hitch is not a hang');
  assert.match(store.work.get('w1')!.log.join('\n'), /priority normal → urgent: a crash/);
});

test('w4810: request_work files a game desync, crash or hang urgent unless asked higher; a hitch, another repo or a plain task keeps what was asked', async (t) => {
  const { call, human, store } = setup(t);
  const ben = human(BEN).info;
  const file = async (args: Record<string, unknown>) => {
    const r = await call(ben, 'request_work', args);
    assert.ok(!r.isError, r.text);
    return [...store.work.values()].at(-1)!;
  };
  const crash = await file({ title: 'Fix the crash when a ship docks', brief: 'Player.log attached.' });
  assert.equal(crash.priority, 'urgent');
  assert.match(crash.log.join('\n'), /priority normal → urgent: a crash/);
  assert.equal((await file({ title: 'Investigate the hang on loading big saves', brief: 'x' })).priority, 'urgent');
  assert.equal((await file({ title: 'Two-player check', brief: 'The client desyncs after a rejoin; find why.' })).priority, 'urgent', 'the brief\'s opening counts');
  assert.equal((await file({ title: 'Crash on dock, again', brief: 'x', priority: 'frantic' })).priority, 'frantic', 'a higher priority is kept');
  assert.equal((await file({ title: 'Hitch when autosaving a big base', brief: 'The game hangs for half a second.' })).priority, 'normal', 'a hitch is not a hang');
  assert.equal((await file({ title: 'Portal crashes on a bad config', brief: 'x', repo: 'Final-Factory/ff-factory' })).priority, 'normal', 'not a game request');
  assert.equal((await file({ title: 'Tidy the research panel', brief: 'x', priority: 'low' })).priority, 'low');
});

test("each person's default model (w8628): set_default_model on their own words, their orchestrator and ops jobs follow it, the dispatcher stays on Auto", async (t) => {
  const { agents, store, call, human, o, cfg, bug } = setup(t);
  const turn = (info: SessionInfo, from: 'human' | 'system', text: string) => (agents as unknown as { sessions: SessionManager }).sessions.turnModel!(info, from, text, true)?.model;
  const loth = human(LOTH);
  assert.equal(turn(loth.info, 'human', 'hi'), 'opus', 'Auto: today');
  const set = await call(loth.info, 'set_default_model', { model: 'sonnet', gemini_model: 'neon' });
  assert.equal(set.isError, false, set.text);
  assert.deepEqual(store.settings.model, { lothsahn: 'sonnet' });
  assert.deepEqual(store.settings.geminiModel, { lothsahn: 'neon' });
  assert.equal(turn(loth.info, 'human', 'hi'), 'sonnet', 'their orchestrator from its next turn');
  assert.equal(turn(loth.info, 'system', '[timer t-1 "x"] check'), 'sonnet', 'routine turns too');
  assert.equal(turn(human(BEN).info, 'human', 'hi'), 'opus', "Ben's stays on Auto");
  const disp = (agents as unknown as { sessions: SessionManager }).sessions.sessions.get(agents.dispatcherId!)!;
  assert.equal(turn(disp.info, 'system', '[work request] w1'), cfg.orchestrator.model, 'the dispatcher (nobody asked for it) stays on Auto');
  assert.equal(agents.opsModelFor({ requestedBy: LOTH }), 'sonnet', 'an ops job for them');
  assert.equal(agents.opsModelFor({ requestedBy: BEN }), 'opus', "an ops job for Ben: the ops worker's own");
  // a new orchestrator of theirs starts on it
  o.resetPersonal(LOTH);
  assert.equal(o.personalOf('lothsahn')!.info.model, 'sonnet');
  // checked: a bad value changes nothing; a harness turn is not their words
  const haiku = await call(human(LOTH).info, 'set_default_model', { model: 'haiku' });
  assert.equal(haiku.isError, true);
  assert.match(haiku.text, /model is one of auto, fable, opus, sonnet/);
  assert.equal((await call(human(LOTH, 'system').info, 'set_default_model', { model: 'fable' })).isError, true);
  assert.deepEqual(store.settings.model, { lothsahn: 'sonnet' });
  // back to Auto: no key left
  const auto = await call(human(LOTH).info, 'set_default_model', { model: 'auto', gemini_model: 'auto' });
  assert.equal(auto.isError, false, auto.text);
  assert.deepEqual(store.settings.model, {});
  assert.deepEqual(store.settings.geminiModel, {});
  assert.equal(agents.setModelPref('Ben', 'claude', 'FABLE', page('Ben')), 'fable');
  assert.deepEqual(store.settings.model, { ben: 'fable' });
  assert.equal(turn(disp.info, 'system', '[work request] w1'), cfg.orchestrator.model, "the dispatcher stays on Auto with the system payer's pick set");
  assert.throws(() => agents.setModelPref('sam', 'claude', 'opus', page('Ben')), /sam is not a login here/);
  // w8744: work nobody asked for, filed under the system payer (Ben here), takes the setting of the person it bills to
  // (vault.unattributed, lothsahn by default), not Ben's
  const w = bug();
  assert.equal(w.requestedBy.userId, 'ben');
  assert.equal(agents.modelPersonFor(w.id, 'ben'), 'lothsahn', "unattributed work: its payer's setting");
  assert.equal(agents.modelPersonFor(undefined, 'ben'), 'ben', 'no request: the start is for Ben');
  // both values are checked before either is written
  const half = await call(human(LOTH).info, 'set_default_model', { model: 'opus', gemini_model: 'bogus' });
  assert.equal(half.isError, true, half.text);
  assert.match(half.text, /gemini_model is one of auto, neon, neon-xhigh/);
  assert.deepEqual(store.settings.model, { ben: 'fable' }, 'the valid half was not written');
});

test('w9100: set_default_model takes Chat, Workers, small-task and dispatcher lists; workers follow their list within their engine', async (t) => {
  const { agents, store, call, human } = setup(t);
  const loth = human(LOTH);
  const set = await call(loth.info, 'set_default_model', { chat: { primary: ['sonnet'] }, workers: { primary: ['gemini-4-neon'], fallback: ['opus'] }, small_workers: { primary: ['fable'] }, dispatcher: { primary: ['opus'] } });
  assert.equal(set.isError, false, set.text);
  assert.deepEqual(store.settings.modelLists?.lothsahn, { chat: { primary: ['sonnet'], fallback: [] }, worker: { primary: ['gemini-4-neon'], fallback: ['opus'] }, small: { primary: ['fable'], fallback: [] } });
  assert.deepEqual(store.settings.dispatcherModels, { primary: ['opus'], fallback: [] });
  // no Antigravity sign-in here: Gemini is skipped, and the Fallback (Opus) is the pick
  const w = agents.modelListViews('lothsahn', true).worker!;
  assert.deepEqual([w.model, w.tier, w.skipped[0]?.model], ['opus', 'fallback', 'gemini-4-neon']);
  assert.equal(agents.workerForcedModel('lothsahn', false), 'opus', 'a new worker of theirs starts on the list pick');
  assert.equal(agents.workerForcedModel('lothsahn', false, 'gemini-4-neon'), undefined, 'a running agy worker is never moved to Claude');
  assert.equal(agents.workerForcedModel('lothsahn', false, 'sonnet'), 'opus', 'a running Claude worker follows within Claude');
  assert.equal(agents.workerForcedModel('lothsahn', true), 'fable', 'a small start follows the small-task list');
  assert.equal(agents.workerForcedModel('ben', false), undefined, 'Ben stays on Auto');
  assert.equal(agents.opsModelFor({ requestedBy: LOTH }), 'opus', "an ops job takes the list's Claude pick");
  // checked before anything is written: one bad list changes nothing
  const bad = await call(loth.info, 'set_default_model', { chat: { primary: ['opus'] }, workers: { primary: ['haiku'] } });
  assert.equal(bad.isError, true);
  assert.deepEqual(store.settings.modelLists?.lothsahn?.chat, { primary: ['sonnet'], fallback: [] });
  // back to Auto
  assert.equal((await call(loth.info, 'set_default_model', { chat: 'auto', workers: 'auto', small_workers: 'auto', dispatcher: 'auto' })).isError, false);
  assert.equal(store.settings.modelLists?.lothsahn, undefined);
  assert.equal(store.settings.dispatcherModels, undefined);
  assert.equal(Agents.smallStart('small: a one-line fix'), true);
  assert.equal(Agents.smallStart('Opus: a design'), false);
});

test('w9135: Auto workerForcedModel forces gemini-4-neon when Gemini wins Primary, and returns undefined when Claude default wins', (t) => {
  const { agents } = setup(t);
  const viewsNoAgy = agents.modelListViews('ben', false);
  assert.equal(viewsNoAgy.chat?.auto, true);
  assert.deepEqual(viewsNoAgy.chat?.primary, ['opus']);
  assert.deepEqual(viewsNoAgy.chat?.fallback, ['gemini-4-neon']);
  assert.equal(viewsNoAgy.worker?.auto, true);
  assert.deepEqual(viewsNoAgy.worker?.primary, ['gemini-4-neon', 'opus']);
  assert.deepEqual(viewsNoAgy.worker?.fallback, []);
  assert.equal(viewsNoAgy.small?.auto, true);
  assert.deepEqual(viewsNoAgy.small?.primary, ['gemini-4-neon', 'sonnet']);
  assert.deepEqual(viewsNoAgy.small?.fallback, []);
  // No Antigravity sign-in: Claude default wins -> undefined (Auto Claude rules apply)
  assert.equal(agents.workerForcedModel('ben', false), undefined);
  assert.equal(agents.workerForcedModel('ben', true), undefined);
  // Antigravity available (resets sooner than Claude): Auto forces gemini-4-neon for workers and small tasks
  const soon = new Date(Date.now() + 3600_000).toISOString();
  const later = new Date(Date.now() + 48 * 3600_000).toISOString();
  (agents as unknown as { gemini: () => { resetsAt: string } }).gemini = () => ({ resetsAt: soon });
  (agents as unknown as { claudePool: () => { resetsAt: string } }).claudePool = () => ({ resetsAt: later });
  assert.equal(agents.workerForcedModel('ben', false), 'gemini-4-neon');
  assert.equal(agents.workerForcedModel('ben', true), 'gemini-4-neon');
  assert.equal(agents.workerForcedModel('ben', false, 'opus'), undefined, 'a running Claude worker is never moved to agy');
  // Chat Auto stays on Primary opus even when Fallback gemini-4-neon resets sooner
  assert.equal(agents.resolveModels('chat', 'ben').model, 'opus');
});

test('w8912: a role on agy (config agentProvider) gets the person\'s Antigravity sign-in and no Claude token; none, no start', (t) => {
  const { v } = vaultOf(t);
  const bundle = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{}').toString('base64') } });
  v.add({ name: 'agy-ben', kind: 'antigravity', value: bundle, owner: 'ben', share: 'owner' });
  const ctx = { ...ctxOf(v), providerOf: (role: string) => (role === 'workers' || role === 'orchestrator' ? 'agy' : 'claude') as 'agy' | 'claude', agyPath: () => '/opt/agy', agyModelFor: () => 'gemini-4-neon' };
  const w = machineRunEnv(cfgOf(), { id: 'm5' }, { role: 'workers', requestedBy: BEN, sessionId: 's1' }, ctx);
  assert.equal(w.env.FF_AGY_BUNDLE, bundle);
  assert.equal(w.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(w.env.FF_AGY_PATH, undefined, 'a machine runs its own pinned agy from PATH');
  assert.equal(w.env.FF_AGY_MODEL, 'gemini-4-neon');
  assert.ok(w.secretEnv.includes('FF_AGY_BUNDLE'));
  assert.match(w.account, /^Antigravity sign-in agy-ben/);
  const o = poolRunEnv({ role: 'orchestrator', personId: 'ben', sessionId: 's2' }, ctx);
  assert.equal(o.env.FF_AGY_BUNDLE, bundle);
  assert.equal(o.env.FF_AGY_PATH, '/opt/agy');
  assert.equal(o.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  // the orchestration worker stays on Claude here
  assert.equal(poolRunEnv({ role: 'ops', personId: 'ben', sessionId: 's3' }, ctx).env.CLAUDE_CODE_OAUTH_TOKEN, B1);
  // w8946: a worker started on a Gemini model runs on agy at that model even where workers are on Claude
  const claudeWorkers = { ...ctx, providerOf: () => 'claude' as const };
  const g = machineRunEnv(cfgOf(), { id: 'm5' }, { role: 'workers', requestedBy: BEN, sessionId: 's5', geminiModel: 'gemini-4-neon' }, claudeWorkers);
  assert.equal(g.env.FF_AGY_BUNDLE, bundle);
  assert.equal(g.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(g.env.FF_AGY_MODEL, 'gemini-4-neon');
  assert.equal(machineRunEnv(cfgOf(), { id: 'm5' }, { role: 'workers', requestedBy: BEN, sessionId: 's6' }, claudeWorkers).env.CLAUDE_CODE_OAUTH_TOKEN, B1, 'a Claude-model worker stays on Claude');
  // lothsahn has no sign-in of his own and none is shared: his agy run does not start, with the reason
  assert.throws(() => machineRunEnv(cfgOf(), { id: 'm5' }, { role: 'workers', requestedBy: LOTH, sessionId: 's4' }, ctx), /no Antigravity sign-in of lothsahn's/);
});

test("w8912: a person whose pool setting names another's pool runs on agy on that person's sign-in, like the Claude token; no setting, no borrowing", (t) => {
  // ben, 2026-12-10: "scott can make requests through his orchestrator into my machines, thats the whole point"
  const { v } = vaultOf(t);
  const bundle = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{}').toString('base64') } });
  v.add({ name: 'agy-ben', kind: 'antigravity', value: bundle, owner: 'ben', share: 'owner' });
  const SCOTT = { userId: 'scott', displayName: 'Scott' };
  const poolOf = (p: string) => (p === 'scott' ? 'ben' : p);
  const ctx = { ...ctxOf(v), poolOf, providerOf: () => 'agy' as const, agyPath: () => '/opt/agy' };
  const w = machineRunEnv(cfgOf(), { id: 'm5' }, { role: 'workers', requestedBy: SCOTT, sessionId: 's1' }, ctx);
  assert.equal(w.env.FF_AGY_BUNDLE, bundle, "Scott's worker runs on Ben's sign-in: his pool setting names Ben's pool");
  assert.match(w.account, /agy-ben .*scott's pool setting names ben's/);
  const o = poolRunEnv({ role: 'orchestrator', personId: 'scott', sessionId: 's2' }, ctx);
  assert.equal(o.env.FF_AGY_BUNDLE, bundle, "and so does Scott's orchestrator");
  // the dispatcher on "pool:scott" runs on scott's own pool whatever his setting names (w5891): none of his, no start
  assert.throws(() => poolRunEnv({ role: 'orchestrator', personId: 'scott', sessionId: 's3', ownPool: true }, ctx), /no Antigravity sign-in of scott's/);
  // lothsahn's setting names his own pool: Ben's owner-only sign-in is not his
  assert.throws(() => machineRunEnv(cfgOf(), { id: 'm5' }, { role: 'workers', requestedBy: LOTH, sessionId: 's4' }, ctx), /no Antigravity sign-in of lothsahn's/);
  assert.throws(() => poolRunEnv({ role: 'orchestrator', personId: 'lothsahn', sessionId: 's5' }, ctx), /no Antigravity sign-in of lothsahn's/);
});

test("w9511 / w10192: takeover switches Claude billing to the answering owner, keeps GitHub attribution on the creator for person-created requests, and keeps a reachable token on unattributed requests", async (t) => {
  const { cfg, store, agents, o, bug, call, human, newest } = setup(t);
  const { v } = vaultOf(t);
  const BEN_GH = `github_pat_${'b'.repeat(40)}`;
  const LOTH_GH = `github_pat_${'l'.repeat(40)}`;
  v.add({ name: 'vault-ben-github', kind: 'github', value: BEN_GH, owner: 'ben', share: 'owner' });
  v.add({ name: 'vault-lothsahn-github', kind: 'github', value: LOTH_GH, owner: 'lothsahn', share: 'owner' });

  // Probe both tokens: Lothsahn reaches both FinalFactory and ffu; Ben reaches FinalFactory, not ffu (404).
  const fakeFetch = async (url: string, init: { headers: Record<string, string> }) => {
    const isBen = init.headers.Authorization === `Bearer ${BEN_GH}`;
    const headers = { get: () => null };
    if (url.endsWith('/user')) return { status: 200, headers, json: async () => ({ login: isBen ? 'bryding' : 'Lothsahn', id: isBen ? 481770 : 10092359 }) };
    if (isBen && /\/repos\/Final-Factory\/ffu(\b|\/|$)/i.test(url)) return { status: 404, headers, json: async () => ({ message: 'Not Found' }) };
    return { status: 200, headers, json: async () => ({ data: { repository: { discussions: { totalCount: 0 } } } }) };
  };
  const ghCfg = { machines: { githubFromVault: true } };
  const github = new GithubTokens({
    vault: () => v,
    cfg: ghCfg,
    fetch: fakeFetch,
    repos: () => ['Final-Factory/FinalFactory', 'Final-Factory/ffu'],
    probePortalLogin: false,
  });
  await github.tick(true);
  assert.equal(github.canReachRepo('lothsahn', 'Final-Factory/ffu'), true);
  assert.equal(github.canReachRepo('ben', 'Final-Factory/ffu'), false);
  assert.equal(github.canReachRepo('ben', 'Final-Factory/FinalFactory'), true);

  const ctx: VaultContext = {
    ...ctxOf(v),
    githubUsable: github.usable,
    githubCanReach: (person, repo) => github.canReachRepo(person, repo),
    githubIdentity: (person) => github.identityFor(person),
  };
  setVaultContext(ctx);
  t.after(() => setVaultContext(undefined));

  const tokenUserOf = (agents as unknown as { tokenUserOf(id: string): string | undefined }).tokenUserOf.bind(agents);
  const githubUserOf = (agents as unknown as { githubUserOf(id: string): string | undefined }).githubUserOf.bind(agents);
  const publicGit = (agents as unknown as { publicGit(person?: string, sid?: string): { name: string; email: string; repos: string[] } }).publicGit.bind(agents);

  // 1. Lothsahn files an FFU request; a question waits on Lothsahn; Ben answers as another owner (w3606).
  await call(human(LOTH).info, 'request_work', { title: 'FFU hotbar icons', brief: 'Fix dark icons in ffu', repo: 'Final-Factory/ffu' });
  const ffu = newest();
  ffu.status = 'question';
  ffu.question = { text: 'Use bright tint?', at: new Date().toISOString(), for: [LOTH] };
  ffu.sessionIds = ['s-ffu'];
  ffu.links = { 's-ffu': { at: new Date().toISOString(), how: 'sent' } };
  store.putWork(ffu);

  const ans = await call(human(BEN).info, 'update_work', { id: ffu.id, note: 'Yes, use the bright tint.' });
  assert.equal(ans.isError, false, ans.text);
  assert.equal(ffu.runsFor?.userId, 'ben', 'Claude/AI billing moves to the answering owner (w3606)');
  assert.equal(ffu.runsFor?.githubUserId, 'lothsahn', "GitHub attribution stays Lothsahn's (creator)");
  assert.match(ffu.log.join('\n'), /keeping lothsahn's GitHub attribution \(requester\)/);
  assert.match(describeItem(ffu, () => ''), /their Claude pool, lothsahn's GitHub token\./);
  assert.equal(tokenUserOf('s-ffu'), 'ben');
  assert.equal(githubUserOf('s-ffu'), 'lothsahn');

  const envFfu = machineRunEnv(ghCfg, { id: 'm3' }, { role: 'workers', requestedBy: LOTH, sessionId: 's-ffu', tokenUser: tokenUserOf('s-ffu'), githubUser: githubUserOf('s-ffu') }, ctx);
  assert.equal(envFfu.env.CLAUDE_CODE_OAUTH_TOKEN, B1, "worker bills Ben's Claude pool");
  assert.equal(envFfu.env.GH_TOKEN, LOTH_GH, "worker gets Lothsahn's GitHub token which reaches Final-Factory/ffu");
  assert.match(envFfu.github ?? '', /^vault-lothsahn-github /);
  assert.equal(publicGit(githubUserOf('s-ffu'), 's-ffu').email, '10092359+Lothsahn@users.noreply.github.com');

  // 2. w10192: Even on a shared repo Ben CAN reach (Final-Factory/FinalFactory), answering Lothsahn's request keeps
  // GitHub attribution (token, commits, PR opener/merger) on Lothsahn while Claude billing moves to Ben.
  await call(human(LOTH).info, 'request_work', { title: 'FF1 tooltip tweak', brief: 'Fix tooltip in FinalFactory', repo: 'Final-Factory/FinalFactory' });
  const ff1 = newest();
  ff1.status = 'question';
  ff1.question = { text: 'Hide on hover?', at: new Date().toISOString(), for: [LOTH] };
  ff1.sessionIds = ['s-ff1'];
  ff1.links = { 's-ff1': { at: new Date().toISOString(), how: 'sent' } };
  store.putWork(ff1);

  const ans1 = await call(human(BEN).info, 'update_work', { id: ff1.id, note: 'Yes, hide it.' });
  assert.equal(ans1.isError, false, ans1.text);
  assert.equal(ff1.runsFor?.userId, 'ben', 'Claude billing moves to Ben');
  assert.equal(ff1.runsFor?.githubUserId, 'lothsahn', 'GitHub attribution stays Lothsahn (creator) even on shared repo');
  const envFf1 = machineRunEnv(ghCfg, { id: 'm3' }, { role: 'workers', requestedBy: LOTH, sessionId: 's-ff1', tokenUser: tokenUserOf('s-ff1'), githubUser: githubUserOf('s-ff1') }, ctx);
  assert.equal(envFf1.env.CLAUDE_CODE_OAUTH_TOKEN, B1);
  assert.equal(envFf1.env.GH_TOKEN, LOTH_GH);
  assert.equal(publicGit(githubUserOf('s-ff1'), 's-ff1').email, '10092359+Lothsahn@users.noreply.github.com');

  // 3. Reverse direction: Lothsahn answers Ben's request -> Claude billing moves to Lothsahn, GitHub stays Ben's.
  await call(human(BEN).info, 'request_work', { title: 'Ben UI tweak', brief: 'Fix UI', repo: 'Final-Factory/FinalFactory' });
  const benReq = newest();
  benReq.status = 'question';
  benReq.question = { text: 'Center it?', at: new Date().toISOString(), for: [BEN] };
  benReq.sessionIds = ['s-ben'];
  benReq.links = { 's-ben': { at: new Date().toISOString(), how: 'sent' } };
  store.putWork(benReq);
  // A [from another owner] notice may be running as a harness turn in Lothsahn's chat, and nothing said in it counts as
  // Lothsahn's own. Wait for that turn to end, however long it takes: a fixed 30 ms failed CI three times (w10270).
  await until("the notice's turn in Lothsahn's chat to end", () => human(LOTH).turnFrom === 'human');
  const ansBen = await call(human(LOTH).info, 'update_work', { id: benReq.id, note: 'Yes, center it.' });
  assert.equal(ansBen.isError, false, ansBen.text);
  assert.equal(benReq.runsFor?.userId, 'lothsahn');
  assert.equal(benReq.runsFor?.githubUserId, 'ben');
  assert.equal(githubUserOf('s-ben'), 'ben');
  assert.equal(publicGit(githubUserOf('s-ben'), 's-ben').email, '481770+bryding@users.noreply.github.com');

  // 4. accountClash separates different GitHub people even when Claude billing matches (both bill Lothsahn, one commits as Ben).
  await call(human(LOTH).info, 'request_work', { title: 'Loth UI tweak', brief: 'Another UI fix', repo: 'Final-Factory/FinalFactory' });
  const lothReq = newest();
  assert.match(o.accountClash(lothReq, 's-ben') ?? '', /commits as Lothsahn.*Ben's GitHub/);

  // 5. Unattributed request (player bug report): Ben approving on FinalFactory switches both Claude and GitHub to Ben;
  // on FFU (where Ben lacks access), w9511 keeps Lothsahn's GitHub token.
  const uFf1 = bug();
  uFf1.repo = 'Final-Factory/FinalFactory';
  store.putWork(uFf1);
  o.approveIntake(uFf1.id, BEN);
  assert.equal(uFf1.runsFor?.userId, 'ben');
  assert.equal(uFf1.runsFor?.githubUserId, undefined, 'unattributed request on shared repo switches GitHub to adopting owner');
  assert.equal(githubPersonForWork(cfg, uFf1), 'ben');

  const uFfu = bug();
  uFfu.repo = 'Final-Factory/ffu';
  store.putWork(uFfu);
  o.approveIntake(uFfu.id, BEN);
  assert.equal(uFfu.runsFor?.userId, 'ben');
  assert.equal(uFfu.runsFor?.githubUserId, 'lothsahn', 'unattributed FFU request keeps reachable Lothsahn GitHub token');
  assert.match(uFfu.log.join('\n'), /keeping lothsahn's GitHub token because Ben's lacks final-factory\/ffu/);

  // 6. Safety net: even a pre-w10192 runsFor without githubUserId on a person-created request still returns the creator.
  const legacy = { ...ff1, runsFor: { userId: 'ben', displayName: 'Ben', at: new Date().toISOString(), why: 'Ben answered' } };
  assert.equal(githubPersonForWork(cfg, legacy), 'lothsahn');

  // 7. Neutral fallback: a person with no known GitHub identity never silently credits Ben's publicGitIdentity.
  cfg.publicGitIdentity = { name: 'Final Factory', email: '481770+bryding@users.noreply.github.com' };
  const unknownId = publicGit('scott', 's-scott');
  assert.deepEqual({ name: unknownId.name, email: unknownId.email }, { name: 'FF Factory', email: 'ff-factory@users.noreply.github.com' });
});

/**
 * w11701: a worker stopped on a refused or used-up Claude account goes on when an account ITS person's work may use has room,
 * not when the stopped account's owner has one. A real vault, usage tracker, ledger, blocker watch and token switch, wired as
 * server/index.ts wires them. And w11709: a worker whose start such an account holds is Blocked, its row naming the account.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BlockerWatch } from './blockerWatch.ts';
import { TokenSwitch } from './tokenSwitch.ts';
import { UsageTracker } from './usage.ts';
import { gatePool, gateServes, usagePoolOf, type GateFacts, type GatePoolToken } from './usageGate.ts';
import { Vault, fingerprintOf, newKeyText, setVaultContext, vaultContext, type KeySource } from './vault.ts';
import { setAgyQueryForTesting } from './sessions.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import type { PoolView } from './tokenPool.ts';
import type { PlanUsage, SessionInfo } from '../shared/types.ts';
import { agentsRoom, page, putRequests, setupOnMachine, startedFor, until } from './orchestratorsTestKit.ts';

setAgyQueryForTesting(fakeQuery({ stepMs: 1 }) as never);
const AGY_BUNDLE = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{}').toString('base64') } });
const LOTH_PC = { person: 'lothsahn', machineId: 'pc' };
const HOUR = 3_600_000;
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const fake = (c: string) => `sk-ant-oat01-${c.repeat(48)}`;
const [LOTH1, BEN1, BEN2, BEN3] = ['l', 'a', 'b', 'c'].map(fake);
const key = (t: string) => `token:${fingerprintOf(t)}`;
const reading = (weekly: number, resetH = 40): PlanUsage => ({ available: true, asOf: iso(NOW), session: { label: '5h', percent: 10, resetsAt: iso(NOW + 2 * HOUR) }, weekly: { label: 'wk', percent: weekly, resetsAt: iso(NOW + resetH * HOUR) }, models: [] });
const REFUSED = "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due";
const LIMIT = "You've hit your weekly limit · resets Oct 14, 12am (UTC)";

/** w1 is lothsahn's; its worker runs on ben's shared account vault-ben-1. */
async function world(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1' }]);
  const a = await startedFor(env, 'w1');
  const dir = fs.mkdtempSync(path.join(env.cfg.dataDir, 'vault-'));
  const keyFile = path.join(dir, 'test-vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'test-vault.json'), key: (): KeySource => ({ file: keyFile }) });
  vault.add({ name: 'vault-lothsahn-1', kind: 'claude', value: LOTH1, owner: 'lothsahn', share: 'owner' });
  vault.add({ name: 'vault-ben-1', kind: 'claude', value: BEN1, owner: 'ben', share: 'anyone' });
  vault.add({ name: 'vault-ben-2', kind: 'claude', value: BEN2, owner: 'ben', share: 'owner' });
  const usage = new UsageTracker(env.cfg, () => {}, { log: () => {} });
  const meter = (token: string, u: PlanUsage) => void usage.entries.set(key(token), { kind: 'token', label: token.slice(-4), usage: u, direct: true });
  const deps = { usageOf: (fp: string) => usage.usageOf(`token:${fp}`), liveOn: () => 0 };
  const token = (x: { entry: { name: string; last4: string }; priority: boolean; view: PoolView }): GatePoolToken => ({ name: x.entry.name, last4: x.entry.last4, priority: x.priority, view: x.view });
  const facts: GateFacts = {
    pools: () => [...vault.pools(deps)].map(([p, list]): [string, GatePoolToken[]] => [p, list.map(token)]),
    personPool: (person, machineId) => vault.claudePoolFor(person, { ...deps, on: { role: 'workers', machineId }, poolPref: agents.poolOf(person) }).map(token),
    offered: (person) => vault.claudePoolFor(person, { ...deps, poolPref: agents.poolOf(person) }).map(token),
    otherProvider: () => false,
  };
  agents.usageRef = (ref, who) => gatePool(ref, who, facts);
  agents.usagePool = (ref, who) => usagePoolOf(ref, who, facts);
  const label = (account: string) => {
    const e = vault.accountEntry(account);
    return e && `${e.name} …${e.last4}`;
  };
  const personOf = (s: SessionInfo) => o.sessionPersonOf(s.id) ?? s.requestedBy?.userId;
  const resumed: string[] = [];
  const sw = new TokenSwitch({
    label,
    meters: (account) => usage.usageOf(account),
    markOut: (account, mark, l) => usage.markOut(account, mark, l),
    markRefused: (account, r, l) => usage.markRefused(account, r, l),
    out: () => true,
    serves: (s) => facts.personPool(personOf(s)!, s.machineId).some((x) => x.priority),
    resume: (s) => void resumed.push(s.id),
    hold: (s, ref, what) => o.tokenStopBlocked(s.id, { ref, what }),
    note: () => [],
    log: () => {},
    ownerOf: (account) => vault.accountEntry(account)?.owner,
    personOf,
  });
  const clock = { now: Date.now() + 60_000 };
  const watch = new BlockerWatch({ store, orchestrators: o, usageClear: (ref, gate, waiter) => gateServes(ref, o.gateWho(waiter, gate), facts), now: () => clock.now });
  const stop = (line: string) => sw.turnEnded({ ...store.sessions.get(a.id)!, status: 'idle', account: key(BEN1), lastResult: line, lastResultOk: false });
  return { ...env, a, vault, usage, meter, facts, resumed, watch, clock, stop, w1: () => store.work.get('w1')! };
}

for (const [how, line] of [['refused', REFUSED], ['full', LIMIT]] as const) {
  test(`w11701: lothsahn's worker on ben's shared account, ${how}, goes on at once while lothsahn's own account has room`, async (t) => {
    const w = await world(t);
    w.meter(LOTH1, reading(10));
    w.meter(BEN1, reading(20));
    w.meter(BEN2, reading(100));
    w.stop(line);
    assert.deepEqual(w.resumed, [w.a.id]);
    assert.equal(w.w1().status, 'active', 'never blocked');
    // Blocked on that account all the same (the dispatcher token's stop line, w1109): the gate clears at the watch's first look.
    assert.deepEqual(w.o.tokenStopBlocked(w.a.id, { ref: 'vault-ben-1', what: 'at its stop line' }), ['w1']);
    await w.watch.tick();
    assert.equal(w.w1().status, 'active', "ben has no account with room, and lothsahn's work needs none of his");
  });

  test(`w11701: the same with none of lothsahn's accounts usable waits, whatever room ben has, and its row says whose account and why`, async (t) => {
    const w = await world(t);
    w.meter(LOTH1, reading(100, 30));
    w.meter(BEN1, reading(20));
    w.meter(BEN2, reading(0));
    w.stop(line);
    assert.deepEqual(w.resumed, []);
    assert.equal(w.w1().status, 'blocked');
    const g = w.w1().blocked!;
    assert.match(g.ref!, /^vault-ben-1 …/);
    assert.match(g.what, how === 'refused' ? /^Claude refuses vault-ben-1 …\w{4} \(ben's account\) and no other account lothsahn's work may use has room$/ : /^vault-ben-1 …\w{4} \(ben's account\) ran out and no other account lothsahn's work may use has room$/);
    assert.equal(g.until, iso(NOW + 30 * HOUR), "the first reset among lothsahn's accounts");
    await w.watch.tick();
    assert.equal(w.w1().status, 'blocked', "vault-ben-2 has room, and only ben's own work may use it");
    // The pass at a portal start leaves it: that account is one lothsahn's setting still offers.
    assert.deepEqual(w.o.poolChanged(undefined, { quiet: true }), { released: [], moved: [] });
    w.meter(LOTH1, reading(5));
    assert.deepEqual(w.o.poolChanged(undefined, { quiet: true }), { released: [], moved: [] }, 'nor is it released with its worker left stopped');
    await w.watch.tick();
    assert.equal(w.w1().status, 'active', 'his own account has room again');
  });
}

test("w11701: the person's pool setting decides, and a person with no account at all waits", async (t) => {
  const w = await world(t);
  w.meter(LOTH1, reading(100));
  w.meter(BEN1, reading(100));
  w.meter(BEN2, reading(0));
  assert.equal(gateServes('vault-ben-1', LOTH_PC, w.facts), false);
  w.agents.hasPool = () => true;
  w.agents.setPool('lothsahn', 'ben', { by: 'lothsahn', via: 'the test' } as never);
  assert.equal(gateServes('vault-ben-1', LOTH_PC, w.facts), true, "his setting names ben's pool, vault-ben-2 with it");
  assert.equal(gateServes('vault-ben-1', { person: 'cara' }, { ...w.facts, personPool: () => [] }), false);
  const asked: unknown[] = [];
  assert.equal(gateServes('vault-ben-1', { person: 'cara' }, { ...w.facts, personPool: () => [], otherProvider: (...x) => !!asked.push(x) }), true, 'w9590: another provider with room');
  assert.deepEqual(asked, [['cara', {}]]);
});

test("w11701: with no known person the gate asks the account's owner's pool, as before", async (t) => {
  const w = await world(t);
  assert.equal(w.o.gateWho(undefined), undefined);
  assert.equal(w.o.gateWho('w999'), undefined, 'a request the ledger does not have');
  w.meter(LOTH1, reading(0));
  w.meter(BEN1, reading(100, 20));
  w.meter(BEN2, reading(100, 30));
  const asked: unknown[] = [];
  assert.equal(gateServes('vault-ben-1', undefined, { ...w.facts, otherProvider: (...x) => !asked.push(x) }), false);
  assert.deepEqual(asked, [['ben', { ownPool: true }]]);
  assert.equal(gatePool('vault-ben-1', undefined, w.facts)!.until, iso(NOW + 20 * HOUR));
  w.meter(BEN2, reading(0));
  assert.equal(gateServes('vault-ben-1', undefined, w.facts), true);
  assert.equal(gateServes('someone@example.com', undefined, w.facts), undefined, 'no vault account: its meters are asked');
});

test("w11701: a worker holding two people's requests is judged by the person it runs for", async (t) => {
  const w = await world(t);
  putRequests(w.store, [{ id: 'w2' }]);
  const w2 = w.store.work.get('w2')!;
  Object.assign(w2, { status: 'active', sessionIds: [w.a.id], links: { ...w.w1().links }, runsFor: { userId: 'ben', at: iso(NOW) } });
  w.store.putWork(w2);
  const s = w.store.sessions.get(w.a.id)!;
  s.ranFor = 'ben';
  const by = { by: `worker ${s.id}` };
  assert.equal(w.o.sessionPersonOf(s.id), 'ben');
  assert.deepEqual(w.o.gateWho('w1', by), { person: 'ben', machineId: 'pc' });
  assert.deepEqual(w.o.gateWho('w1', { by: 'dispatcher' }), { person: 'ben', machineId: 'pc' }, "the dispatcher's gate resumes that worker too");
  s.ranFor = undefined;
  assert.deepEqual(w.o.gateWho('w2', by), { person: 'ben', machineId: 'pc' });
});

test('w11701: an account granted to another computer or to standing agents only is no room for this worker, so it is not resumed only to be held again', async (t) => {
  const w = await world(t);
  w.meter(LOTH1, reading(100, 30));
  w.meter(BEN1, reading(20));
  w.meter(BEN2, reading(100));
  const start = (machineId: string) => w.vault.forRun({ machineId, role: 'workers', userId: 'lothsahn' }, { claude: true, usageOf: (fp) => w.usage.usageOf(`token:${fp}`), liveOn: () => 0 }).claude?.entry.name;
  assert.equal(start('pc'), 'vault-ben-1');
  assert.equal(gateServes('vault-ben-1', LOTH_PC, w.facts), true);
  w.vault.update('vault-ben-1', { machines: ['other'] });
  assert.equal(start('pc'), undefined);
  assert.equal(start('other'), 'vault-ben-1');
  assert.equal(gateServes('vault-ben-1', LOTH_PC, w.facts), false);
  assert.equal(gateServes('vault-ben-1', { person: 'lothsahn', machineId: 'other' }, w.facts), true);
  assert.equal(gateServes('vault-ben-1', { person: 'lothsahn' }, w.facts), true, 'no worker yet: it can start on the other computer');
  // Blocked on it before it was narrowed: the pass at a portal start leaves the gate to the watch, which starts the worker.
  assert.deepEqual(w.o.tokenStopBlocked(w.a.id, { ref: 'vault-ben-1', what: 'used up' }), ['w1']);
  w.meter(LOTH1, reading(0));
  assert.deepEqual(w.o.poolChanged(undefined, { quiet: true }), { released: [], moved: [] });
  await w.watch.tick();
  assert.equal(w.w1().status, 'active');
  w.meter(LOTH1, reading(100, 30));
  w.vault.update('vault-ben-1', { machines: ['*'], roles: ['standing'] });
  assert.equal(gateServes('vault-ben-1', { person: 'lothsahn' }, w.facts), false);
});

test('w11701: a gate on a token rotated or disabled since still clears when an account of the person has room', async (t) => {
  const w = await world(t);
  w.meter(LOTH1, reading(100, 30));
  w.meter(BEN1, reading(100));
  w.meter(BEN2, reading(0));
  w.stop(REFUSED);
  const ref = w.w1().blocked!.ref!;
  w.vault.rotate('vault-ben-1', BEN3);
  w.meter(BEN3, reading(100));
  assert.equal(gateServes(ref, undefined, w.facts), undefined, 'with no known person, as before');
  assert.equal(gateServes(ref, LOTH_PC, w.facts), false);
  w.meter(BEN3, reading(0));
  assert.equal(gateServes(ref, LOTH_PC, w.facts), true, 'the renewed token has room');
  w.vault.update('vault-ben-1', { disabled: true });
  await w.watch.tick();
  assert.equal(w.w1().status, 'blocked');
  w.meter(LOTH1, reading(0));
  await w.watch.tick();
  assert.equal(w.w1().status, 'active');
});

// ---------------------------------------------------------------- w11709: a start no account of its person's work may serve

/** The same world with the vault behind every start, as server/index.ts sets it, and lothsahn's pool setting `pool`. */
async function startWorld(t: Parameters<typeof world>[0], pool: string) {
  const w = await world(t);
  setVaultContext({ vault: w.vault, usageOf: (fp) => w.usage.usageOf(`token:${fp}`), liveOn: () => 0, payer: () => 'ben', poolOf: (p) => w.agents.poolOf(p) });
  t.after(() => setVaultContext(undefined));
  w.agents.hasPool = () => true;
  w.agents.setPool('lothsahn', pool, page('Lothsahn'));
  const message = async (work_id = 'w1') => {
    const sent = await w.call(w.dispatcher().info, 'message_agent', { session_id: w.a.id, work_id, title: `Carry on with ${work_id}`, text: `Carry on with ${work_id}.` });
    assert.equal(sent.isError, false, sent.text);
  };
  return { ...w, message };
}

type StartWorld = Awaited<ReturnType<typeof startWorld>>;
const full = (w: StartWorld, ...of: [string, number][]) => of.forEach(([token, resetH]) => w.meter(token, reading(100, resetH)));

const HELD: { name: string; pool: string; arrange: (w: StartWorld) => void; row: RegExp; resetH: number; frees: string }[] = [
  {
    name: "only other people's shared accounts",
    pool: 'self',
    arrange: (w) => {
      w.vault.update('vault-lothsahn-1', { disabled: true });
      full(w, [BEN1, 20]);
      w.meter(BEN2, reading(0));
    },
    row: /^vault-ben-1 …\w{4} \(ben's account\) is held and no other account lothsahn's work may use has room: .*weekly 100%/,
    resetH: 20,
    frees: BEN1,
  },
  {
    name: "'own-first', their own account the first to free up",
    pool: 'own-first',
    arrange: (w) => full(w, [LOTH1, 20], [BEN1, 30]),
    row: /^vault-lothsahn-1 …\w{4} \(lothsahn's account\) is held and no other account lothsahn's work may use has room: .*weekly 100%/,
    resetH: 20,
    frees: LOTH1,
  },
  {
    name: "'own-first', a shared account the first to free up",
    pool: 'own-first',
    arrange: (w) => full(w, [LOTH1, 30], [BEN1, 20]),
    row: /^vault-ben-1 …\w{4} \(ben's account\) is held and no other account lothsahn's work may use has room: .*weekly 100%/,
    resetH: 20,
    frees: LOTH1,
  },
  {
    name: 'a pinned account',
    pool: 'vault:vault-ben-1',
    arrange: (w) => {
      full(w, [BEN1, 20]);
      w.meter(LOTH1, reading(0));
    },
    row: /^vault-ben-1 …\w{4} \(ben's account\) is held and no other account lothsahn's work may use has room: .*weekly 100%/,
    resetH: 20,
    frees: BEN1,
  },
  {
    name: 'a plain pool of their own',
    pool: 'self',
    arrange: (w) => {
      w.vault.update('vault-ben-1', { share: 'owner' });
      full(w, [LOTH1, 20]);
      w.meter(BEN1, reading(0));
    },
    row: /^vault-lothsahn-1 …\w{4} \(lothsahn's account\) is held and no other account lothsahn's work may use has room: .*weekly 100%/,
    resetH: 20,
    frees: LOTH1,
  },
];

for (const c of HELD) {
  test(`w11709: a worker whose start is held is Blocked with the account, its owner and why, until one of its person's has room: ${c.name}`, async (t) => {
    const w = await startWorld(t, c.pool);
    c.arrange(w);
    await w.message();
    assert.equal(w.w1().status, 'blocked');
    const g = w.w1().blocked!;
    assert.equal(g.kind, 'usage');
    assert.match(g.what, c.row);
    assert.ok(g.what.startsWith(`${g.ref}`), 'the gate is on the account the row names');
    assert.equal(g.until, iso(NOW + c.resetH * HOUR));
    assert.equal(w.sessions.parked(w.a.id).length, 1, 'its message is kept');
    await w.watch.tick();
    assert.equal(w.w1().status, 'blocked');
    w.meter(c.frees, reading(0));
    await w.watch.tick();
    assert.equal(w.w1().status, 'active');
  });
}

for (const all of [false, true]) {
  test(`w11709: Claude refuses ${all ? 'every account: the row says so' : 'one account and another is used up: the row names the one that comes back by itself'}`, async (t) => {
    const w = await startWorld(t, 'own-first');
    w.meter(LOTH1, reading(10));
    w.meter(BEN1, reading(100, 20));
    for (const token of all ? [LOTH1, BEN1] : [LOTH1]) w.usage.markRefused(key(token), { why: 'plan ended', at: iso(NOW) } as never, token.slice(-4));
    await w.message();
    assert.match(w.w1().blocked!.what, all ? /^vault-(lothsahn|ben)-1 …\w{4} \(\1's account\) is held and .*: refused by Claude since / : /^vault-ben-1 …\w{4} \(ben's account\) is held and .*: .*weekly 100%/);
  });
}

for (const same of [true, false]) {
  test(`w11709: a request given while the account is held is Blocked on it at the send queue's next pass: ${same ? 'to the parked worker itself' : 'to a new worker'}`, async (t) => {
    const w = await startWorld(t, 'vault:vault-ben-1');
    full(w, [BEN1, 20]);
    await w.message();
    putRequests(w.store, [{ id: 'w2', ...(same ? { relatedIds: ['w1'] } : {}) }]);
    await w.message('w2');
    w.sessions.drain();
    const w2 = w.store.work.get('w2')!;
    assert.equal(w2.sessionIds!.includes(w.a.id), same);
    assert.equal(w2.status, 'blocked');
    assert.equal(w2.blocked!.what, w.w1().blocked!.what);
  });
}

/** The account `name` does not open with this vault's key (it was sealed with another). */
function sealed(w: StartWorld, name: string) {
  const v = w.vault as unknown as { open(key: Buffer, e: { name: string }): string | undefined };
  const open = v.open.bind(v);
  v.open = (k, e) => (e.name === name ? undefined : open(k, e));
}

test("w11709: an account with room that the worker's start cannot use does not clear its gate", async (t) => {
  for (const unusable of ['granted to another computer', 'sealed with another key']) {
    const w = await startWorld(t, 'own-first');
    full(w, [LOTH1, 20]);
    w.meter(BEN1, reading(0));
    if (unusable === 'granted to another computer') w.vault.update('vault-ben-1', { machines: ['otherpc'] });
    else sealed(w, 'vault-ben-1');
    await w.message();
    assert.match(w.w1().blocked!.what, /^vault-lothsahn-1 /, unusable);
    const { log } = w.w1();
    for (let pass = 0; pass < 2; pass++) {
      await w.watch.tick();
      w.sessions.drain();
    }
    assert.equal(w.w1().status, 'blocked', unusable);
    assert.deepEqual(w.w1().log, log, `${unusable}: blocked once, not again at each pass`);
    if (unusable === 'granted to another computer') assert.ok(w.agents.claudePool('lothsahn', false, { worker: true, machine: 'pc' }).out, 'Claude is out for it on that computer, so another provider with room takes it');
  }
});

for (const [unusable, arrange] of [
  ['granted to another computer', (w: StartWorld) => void w.vault.update('vault-ben-1', { machines: ['otherpc'] })],
  ['sealed with another key', (w: StartWorld) => sealed(w, 'vault-ben-1')],
] as const) {
  test(`w11711: with another provider having room, a held worker goes there and is not held again by an account ${unusable}`, async (t) => {
    const w = await startWorld(t, 'own-first');
    vaultContext()!.agyPath = () => '/opt/agy';
    full(w, [LOTH1, 20]);
    w.meter(BEN1, reading(0));
    arrange(w);
    await w.message();
    assert.equal(w.w1().status, 'blocked');
    const blocks = () => w.w1().log.filter((l) => /blocked/i.test(l) && /is held and no other account/.test(l)).length;
    assert.equal(blocks(), 1);
    w.vault.add({ name: 'agy-ben', kind: 'antigravity', value: AGY_BUNDLE, owner: 'ben', share: 'anyone' });
    w.facts.otherProvider = (person, o) => w.agents.otherProviderHasRoom('claude', person, o);
    for (let pass = 0; pass < 2; pass++) {
      await w.watch.tick();
      await w.agents.waker.fireEarly(w.a.id, 'test');
      w.sessions.drain();
      await until('its message went, or it is held again', () => w.w1().status === 'blocked' || w.store.sessions.get(w.a.id)!.model === 'gemini-4-neon');
      assert.equal(w.w1().status, 'active', JSON.stringify(w.w1().blocked));
      w.clock.now += 60_000;
    }
    assert.equal(blocks(), 1, 'no second block');
    assert.equal(w.store.sessions.get(w.a.id)!.model, 'gemini-4-neon');
    assert.equal(w.sessions.parked(w.a.id).length, 0);
  });
}

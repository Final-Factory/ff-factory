/** w11793: the game review end to end on a real ledger: who files what, who may end a hold, and the merge check (docs/game-review.md). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch } from './blockerWatch.ts';
import { HAND_UP, readGameReview } from './gameReview.ts';
import type { GamePr } from './gameReviewMerge.ts';
import type { GameReviewMode, Requester, WorkItem, WorkSourceKind } from '../shared/types.ts';
import { answerMessage } from '../shared/questionCard.ts';
import { ASK_TOOL } from '../shared/ask.ts';
import { replyText } from '../shared/replies.ts';
import { GAME_BRIEF, GAME_CHANGE_RULE, heldForGame } from '../shared/gameHold.ts';
import { MERGE_RULES } from './agents.ts';
import { CRASH_FIX_POLICY, DESYNC_PR_POLICY } from './intakeRules.ts';
import { BEN, LOTH, mergeOnGreenArm, OWNERS, putRequests, setup, T0 } from './orchestratorsTestKit.ts';

const GAME = 'Final-Factory/FinalFactory';
const REF = `${GAME}#7`;
const OTHER = `${GAME}#8`;
const HEAD = '1'.repeat(40);
const SHIP = 'Add a new mining ship';

function game(t: Parameters<typeof setup>[0], mode: GameReviewMode = 'on') {
  const env = setup(t, { people: OWNERS });
  Object.assign(env.cfg, { repo: { ...env.cfg.repo, url: `https://github.com/${GAME}.git` }, gameReview: readGameReview({ [GAME]: { mode } }), intake: { reviewers: ['lothsahn'] }, workLimits: { intake: { perHour: 100, perDay: 100 } } });
  /** A turn of `who`'s own that says `text`, or one the harness started. */
  const turn = (who: Requester, text: string) => {
    const c = env.chat(who);
    env.sessions.send(c.info.id, `${text} #slow`, 'human', undefined, { requestedBy: who });
    return c;
  };
  const harness = (who: Requester) => {
    const c = env.chat(who);
    c.lastFrom = 'system';
    return c;
  };
  const all = () => [...env.store.work.values()];
  const last = () => all().at(-1)!;
  const intake = (kind: WorkSourceKind, title: string, o: Record<string, unknown> = {}) =>
    env.o.fileIntake({
      title, brief: 'As reported.', source: { kind, ref: `${kind}-${title}` } as never, requestedBy: LOTH, triage: { class: 'obvious-bug', reason: 'x' },
      autoApprove: { enabled: true, maxPerDay: 100, allowed: true }, kinds: [kind], lookbackDays: 1, ...o,
    } as never).item!;
  const pr: GamePr = { head: HEAD, title: 'w1: x', body: 'Request: w1', files: ['Assets/Scripts/Ship.cs'] };
  let reads = 0;
  env.o.readGamePr = async () => (reads++, { ...pr });
  const check = (...ids: string[]) => env.o.gameMergeCheck(REF, { works: ids.map((id) => env.store.work.get(id)!) });
  return { ...env, turn, harness, all, last, intake, pr, check, reads: () => reads };
}
/** A request as mode on recorded it. */
const row = (id: string, title: string, kind = 'tests', o: Partial<WorkItem> = {}) => ({ id, title, gameReview: { kind, why: 'its title', mode: 'on', held: false, at: T0 } as WorkItem['gameReview'], ...o });

test("w11793: an orchestrator's request that changes the game waits for a reviewer; the dispatcher hears it once approved, in a reviewer's own turn", async (t) => {
  const e = game(t);
  const ben = e.harness(BEN);
  const said = await e.call(ben.info, 'request_work', { title: SHIP, brief: 'A bigger ship.' });
  assert.match(said.text, /HELD for a reviewer/);
  const w = e.last();
  assert.ok(heldForGame(w));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(e.heard(e.dispatcher().info.id, '[work request]').length, 0, 'it uses no agent place');
  // Not by its own person, nor by a harness turn of the reviewer's.
  assert.match((await e.call(e.turn(BEN, 'approve it').info, 'update_work', { id: w.id, approve: true })).text, /only Lothsahn/);
  const loth = e.harness(LOTH);
  assert.match((await e.call(loth.info, 'update_work', { id: w.id, approve: true })).text, /own words/);
  assert.ok(heldForGame(w));
  e.o.approveIntake(w.id, LOTH);
  assert.deepEqual([w.approval?.state, w.requestedBy.userId], ['approved', 'ben'], 'it stays its own person’s');
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(e.heard(e.dispatcher().info.id, '[work request]').length > 0);
});

test("w11793: a person's own words that ask for the change let it start; a made-up quote and an orchestrator's label do not", async (t) => {
  const e = game(t);
  const loth = e.turn(LOTH, 'Please add a new mining ship that carries more. Also how is the build?');
  await e.call(loth.info, 'request_work', { title: SHIP, brief: 'x' });
  assert.equal(e.last().approval, undefined);
  assert.equal(e.last().gameReview?.asked?.words, 'Please add a new mining ship that carries more.');
  const two = await e.call(loth.info, 'request_work', { title: 'Rebalance the solar panels', brief: 'x', words: 'rebalance the solar panels to give more power', change_kind: 'tests' });
  assert.ok(heldForGame(e.last()), two.text);
});

test('w11793: a held request is released when its person asks for it in their own words, not by a harness turn', async (t) => {
  const e = game(t);
  await e.call(e.harness(BEN).info, 'request_work', { title: SHIP, brief: 'x' });
  const w = e.last();
  await e.call(e.chat(BEN).info, 'update_work', { id: w.id, note: 'Ben wants the new mining ship built' });
  assert.ok(heldForGame(w), 'a relayed note');
  const said = await e.call(e.turn(BEN, 'yes please add the new mining ship').info, 'update_work', { id: w.id, note: 'go', words: 'please add the new mining ship' });
  assert.equal(w.approval, undefined, said.text);
  assert.equal(w.gameReview?.held, false);
});

test('w11793: every automated source: a game change is held whatever its auto-approve rule says; a crash, hang, stall or desync starts', (t) => {
  const e = game(t);
  const what = ['belts', 'miners', 'turrets', 'drones', 'reactors'];
  for (const k of ['discord-bug', 'discord-request', 'ffbox-branch', 'ffbox-request', 'ffbox-diagnosis'] as WorkSourceKind[]) {
    assert.ok(heldForGame(e.intake(k, `Make ${what[0]} faster`)), k);
    const it = what.shift()!;
    for (const f of [`The game crashes when ${it} explode`, `The game hangs while loading ${it}`, `Fix the desync of ${it} after a rejoin`]) assert.equal(e.intake(k, f).approval?.why ?? 'approved', 'approved', `${k}: ${f}`);
  }
  assert.equal(e.all().filter((w) => (w as { cards?: unknown[] }).cards?.length).length, 0, 'held items are rows in one list, no card each');
});

test('w11793: nightly intake and merge review start by themselves to diagnose, and are told to hand a game fix up', (t) => {
  const e = game(t);
  for (const [k, title] of [['nightly', 'Nightly e2e: S4-rejoin-dwell fails'], ['nightly-review', 'Ammo requester count is wrong since #4900']] as const) {
    const w = e.intake(k, title);
    assert.equal(w.approval?.state, 'approved', k);
    assert.match(w.constraints!, /do not build it; hand/);
  }
});

test("w11793: a name FFBox relayed is no approval; an owner's own reply that asks for the change is", (t) => {
  const e = game(t);
  const as = { person: true, approved: true, approvedBy: LOTH, relayed: true };
  assert.ok(heldForGame(e.intake('ffbox-request', 'Make belts faster', as)));
  assert.ok(heldForGame(e.intake('discord-bug', 'Miners should carry more ore', { ...as, words: 'will fix' })));
  assert.equal(e.intake('discord-bug', 'Turrets should turn faster', { ...as, words: 'Agreed, make the turrets turn faster' }).approval?.state, 'approved');
  assert.equal(e.intake('discord-bug', 'Drones should repair walls', { ...as, relayed: undefined }).approval?.state, 'approved', "a reviewer's own click");
});

test('w11793: warn holds nothing and changes no approval; off records nothing', async (t) => {
  const warn = game(t, 'warn');
  await warn.call(warn.harness(BEN).info, 'request_work', { title: SHIP, brief: 'x' });
  assert.deepEqual([warn.last().approval, warn.last().gameReview?.held], [undefined, true]);
  assert.equal(warn.intake('nightly', 'Nightly e2e: S4 fails').constraints, undefined);
  assert.equal(warn.o.directStartHeld(SHIP, 'x'), undefined);
  const off = game(t, 'off');
  await off.call(off.harness(BEN).info, 'request_work', { title: SHIP, brief: 'x' });
  assert.deepEqual([off.last().approval, off.last().gameReview], [undefined, undefined]);
});

test('w11793: a request for another repository is not held at filing; its pull request that changes FF1 is', async (t) => {
  const e = game(t);
  await e.call(e.harness(BEN).info, 'request_work', { title: 'FFU: add a new mining ship', brief: 'In Final-Factory/ffu.', repo: 'Final-Factory/ffu' });
  const w = e.last();
  assert.deepEqual([w.approval, w.gameReview?.kind, w.gameReview?.held], [undefined, 'other', false]);
  Object.assign(e.pr, { title: 'Fix the belts', body: `Request: ${w.id}` });
  assert.equal((await e.check(w.id)).hold, true);
  assert.match(e.last().approval!.why!, /changes the game .* it started as other: it was filed for Final-Factory\/ffu/);
});

test('w11793: a start with no request does not skip the hold; a check or a test does start', (t) => {
  const e = game(t);
  assert.match(e.o.directStartHeld(SHIP, 'Build it.')!, /File it as a request/);
  assert.equal(e.o.directStartHeld('Investigate the slow load', 'x'), undefined);
  assert.equal(e.o.directStartHeld('Fix the crash on docking', 'x'), undefined);
});

test('w11793: decline ends a held request, and its person hears it', async (t) => {
  const e = game(t);
  await e.call(e.harness(BEN).info, 'request_work', { title: SHIP, brief: 'x' });
  const w = e.last();
  e.o.declineIntake(w.id, LOTH, 'not this year');
  assert.deepEqual([w.status, w.approval?.state, w.outcome], ['rejected', 'declined', 'not this year']);
  assert.ok(e.heard(e.chat(BEN).info.id, '[game review]').length > 0);
});

test('w11793: the merge: a test request that changed the game waits for a reviewer, shows it, and passes once approved, later pushes too', async (t) => {
  const e = game(t);
  putRequests(e.store, [row('w1', 'Make a test steady', 'tests', { status: 'active' })]);
  const w = () => e.store.work.get('w1')!;
  const no = await e.check('w1');
  assert.deepEqual([no.hold, no.wait], [true, true]);
  assert.match(no.why, /Assets\/Scripts\/Ship\.cs.*w1 has no reviewer's approval.*Lothsahn approves or declines w1/);
  assert.deepEqual([w().approval?.state, w().gameReview?.merge?.ref], ['pending', REF]);
  // Its own person's words do not end a hold made at the merge.
  await e.call(e.turn(LOTH, 'please make a test steady today').info, 'update_work', { id: 'w1', note: 'go', words: 'please make a test steady today' });
  assert.equal(w().approval?.state, 'pending');
  e.o.approveIntake('w1', LOTH);
  assert.equal((await e.check('w1')).hold, false);
  e.pr.head = '2'.repeat(40);
  assert.equal((await e.check('w1')).hold, false);
});

test('w11793: the merge: a push that takes the game change out ends the hold; a declined one is refused for good', async (t) => {
  const e = game(t);
  putRequests(e.store, [row('w1', 'Make a test steady', 'tests', { status: 'active' }), row('w2', 'Make a second test steady', 'tests', { status: 'active' })]);
  await e.check('w1');
  Object.assign(e.pr, { head: '2'.repeat(40), files: ['Assets/Tests/A.cs'] });
  assert.equal((await e.check('w1')).hold, false);
  assert.equal(e.store.work.get('w1')!.approval, undefined);
  Object.assign(e.pr, { title: 'w2: x', body: 'Request: w2', files: ['Assets/Scripts/Ship.cs'] });
  await e.check('w2');
  e.o.declineIntake('w2', LOTH, 'no');
  const no = await e.check('w2');
  assert.deepEqual([no.hold, no.wait], [true, undefined]);
  assert.match(no.why, /declined w2/);
});

test("w11793: the merge: naming somebody else's approved request passes nothing; a request merged into it does", async (t) => {
  const e = game(t);
  const ok = { state: 'approved', by: LOTH, at: T0 } as WorkItem['approval'];
  putRequests(e.store, [
    row('w1', 'Make a test steady', 'tests', { status: 'active' }),
    row('w2', SHIP, 'game', { status: 'active', approval: ok }),
    row('w3', 'Make another test steady', 'tests', { status: 'active' }),
    row('w4', SHIP, 'game', { status: 'merged', approval: ok, mergedInto: 'w3' }),
  ]);
  Object.assign(e.pr, { title: 'w2: ship', body: 'Request: w2' });
  assert.equal((await e.check('w1')).hold, true);
  assert.equal((await e.check('w2')).hold, false);
  Object.assign(e.pr, { title: 'w3: ship', body: 'Request: w3' });
  assert.equal((await e.check('w3')).hold, false);
});

test('w11793: the merge: requests from before go-live are never stopped; warn refuses nothing; unreadable GitHub holds in on, passes in warn', async (t) => {
  const e = game(t);
  putRequests(e.store, [{ id: 'w1', title: SHIP, status: 'active' }]);
  // The kit files it as new; one from before go-live has no record.
  for (const k of ['gameReview', 'approval'] as const) delete e.store.work.get('w1')![k];
  assert.equal((await e.check('w1')).hold, false);
  assert.equal(e.store.work.get('w1')!.approval, undefined);
  e.o.readGamePr = async () => Promise.reject(new Error('HTTP 502'));
  await assert.rejects(e.check('w1'), /could not read .*502.*try again/);
  Object.assign(e.cfg, { gameReview: undefined });
  assert.equal((await e.check('w1')).hold, false);
  assert.equal((await e.o.gameMergeCheck('Final-Factory/ffu#7', { works: [] })).hold, false);
});

for (const pair of [false, true]) test(`w11793: merge on green waits for the reviewer with its gate kept, then merges by itself${pair ? ', beside a gate another worker still waits on' : ''}`, async (t) => {
  const e = game(t);
  mergeOnGreenArm(e.o, () => true);
  let clock = Date.now();
  putRequests(e.store, [row('w1', 'Make a test steady', 'tests', { status: 'blocked', blocked: { kind: 'ci', ref: REF, head: HEAD, what: 'CI', by: 'worker s1', at: new Date(clock).toISOString(), mergeOnGreen: { head: HEAD, headRef: 'x', session: 's1', report: 'DONE: w1\nLearned: nothing new' } } as WorkItem['blocked'], ...(pair ? { alsoBlocked: [{ kind: 'ci', ref: OTHER, head: '2'.repeat(40), what: 'CI', by: 'worker s2', at: new Date(clock).toISOString() } as NonNullable<WorkItem['alsoBlocked']>[number]] } : {}) })]);
  const merges: string[] = [];
  const watch = new BlockerWatch({
    store: e.store, orchestrators: e.o, now: () => clock,
    prHealth: async () => ({ state: 'open', head: HEAD, headRef: 'x', headRepo: GAME }),
    ci: async (r, _p, h) => (r === OTHER ? { done: false, head: h, text: 'running' } : { done: true, green: true, head: h, text: 'all green' }),
    merge: async (_r, h) => void merges.push(h),
  });
  const look = async () => { clock += 5 * 60_000; await watch.tick(); };
  await look();
  await look();
  const w = () => e.store.work.get('w1')!;
  assert.deepEqual([merges, w().approval?.state, !!w().blocked?.mergeOnGreen], [[], 'pending', true]);
  assert.equal(e.reads(), 1, 'asked once while it waits');
  e.o.approveIntake('w1', LOTH);
  await look();
  assert.deepEqual(merges, [HEAD]);
});

test("w11793: a worker's follow-ups: a game change is held, the File click of the person it was handed to included; a test is filed", async (t) => {
  const e = game(t);
  putRequests(e.store, [row('w1', 'Investigate the slow load', 'question', { status: 'active', requestedBy: LOTH, requesters: [LOTH], sessionIds: ['s1'] })]);
  e.o.handUp('s1', { items: [{ title: SHIP, brief: 'Seen on the way.' }, { title: 'Add tests for the belt merger', brief: 'None exist.' }] });
  await e.o.fileHandUps('w1', LOTH);
  const got = Object.fromEntries(e.all().slice(1).map((w) => [w.title, heldForGame(w)]));
  assert.deepEqual(got, { [SHIP]: true, 'Add tests for the belt merger': false });
});

test('w11793: words the main portal signed end a hold, a quote of something else does not', async (t) => {
  const e = game(t);
  await e.call(e.harness(BEN).info, 'request_work', { title: SHIP, brief: 'x' });
  const id = e.last().id;
  const after = async (said: string) => {
    const c = e.harness(BEN);
    Object.assign(c.info, { routedWords: [{ userId: 'ben', words: said, wrote: new Date(Date.now() - 60_000).toISOString() }] });
    await e.call(c.info, 'update_work', { id, note: 'Routed from All projects.', words: said });
    return heldForGame(e.store.work.get(id)!);
  };
  assert.deepEqual([await after('Please look at the slow tests on m3'), await after('Please add a new mining ship to the game')], [true, false]);
});

test('w11793: a fix FF Factory files for a red trunk starts', (t) => {
  const e = game(t);
  const w = (e.o as unknown as { fileTrunkFix(c: object, f: object): WorkItem }).fileTrunkFix({ repo: GAME }, { title: 'Fix the ship hull test on master', brief: 'Red.', priority: 'high', keys: [], stamp: 'filed', told: () => 'x' });
  assert.deepEqual([w.approval?.state, w.gameReview?.kind, w.gameReview?.held], ['approved', 'trunk', false]);
});

test("w11793: a worker started by hand: a prompt typed on the dashboard is its person's own words, one sent over /mcp is not", (t) => {
  const e = game(t);
  for (const [id, typed] of [['s1', true], ['s2', false]] as const) e.o.recordStart({ id, title: SHIP }, 'Add a new mining ship, bigger than the last.', BEN, 'started', true, typed);
  assert.deepEqual(e.all().map((w) => !!w.gameReview?.asked), [true, false]);
});

test("w11793: an FFBox dev request starts on its operator's own words, not on text relayed beside them", (t) => {
  const e = game(t);
  const file = (ref: string, title: string, theirs: boolean) => {
    const r = e.o.fileDevRequest({ ref, person: BEN, operator: 'ben', conversation: { id: ref, source: 'discord', title, createdAt: T0 }, title, brief: title, keys: [], attachments: [], lookbackDays: 14, ...(theirs ? { theirs } : {}) } as never);
    return heldForGame(e.store.work.get((r as { workId: string }).workId)!);
  };
  assert.deepEqual([file('d1', 'Add a cargo drone to the shop', true), file('d2', 'Make lasers cost more energy', false)], [false, true]);
});

test("w100240: a nightly request the lab itself calls a crash or a desync may fix the game; any other, or a kind switched to held, waits at the merge", async (t) => {
  const e = game(t);
  const crash = e.intake('nightly', 'Nightly: belts-01 fails', { change: { kind: 'crash', why: "the lab's oracle line" } });
  const plain = e.intake('nightly', 'Nightly: solar power reads zero');
  assert.equal(plain.approval?.why, undefined);
  assert.deepEqual([crash, plain].map((w) => [w.approval?.state, w.gameReview?.kind]), [['approved', 'crash'], ['approved', 'diagnosis']]);
  assert.deepEqual([(await e.check(crash.id)).hold, (await e.check(plain.id)).hold], [false, true]);
  Object.assign(e.cfg, { gameReview: readGameReview({ [GAME]: { mode: 'on', exempt: { desync: false } } }) });
  const off = e.intake('nightly', 'Nightly: rocket launch pads differ', { change: { kind: 'desync', why: 'x' } });
  assert.deepEqual([off.approval?.state, off.gameReview?.kind], ['approved', 'diagnosis'], 'it still starts, to find the cause');
});

test('w100240: a worker asks for the yes with "DESIGN-QUESTION: game change: ..."; approving starts the fix and clears its merge, a plain question stays one', async (t) => {
  const e = game(t);
  const w = e.intake('nightly', 'Nightly: belts-04 fails');
  const plain = e.intake('nightly', 'Nightly: turret range is short');
  const ends = (x: WorkItem, text: string) => {
    x.status = 'active';
    x.sessionIds = [`s-${x.id}`];
    e.o.workerTurnEnded({ ...e.dispatcher().info, id: `s-${x.id}`, kind: 'worker' } as never, text);
  };
  ends(w, 'Reproduced.\n\nDESIGN-QUESTION: game change: belts drop the last item; keep it');
  assert.deepEqual([w.status, w.approval?.state, heldForGame(w)], ['new', 'pending', true]);
  assert.match(w.approval!.why!, /its worker proposes a change to the game: belts drop the last item; keep it/);
  assert.equal((await e.check(w.id)).hold, true);
  assert.throws(() => e.o.approveIntake(w.id, BEN));
  e.o.approveIntake(w.id, LOTH);
  assert.equal(w.approval?.state, 'approved');
  assert.equal((await e.check(w.id)).hold, false);
  // Once approved, the same line asks nothing new of the reviewers' approval.
  ends(w, 'DESIGN-QUESTION: game change: belts drop the last item; keep it');
  assert.equal(w.approval?.state, 'approved');
  ends(plain, 'DESIGN-QUESTION: should belts drop the last item?');
  assert.deepEqual([plain.status, plain.approval?.state], ['question', 'approved']);
  assert.equal((await e.check(plain.id)).hold, true, 'an answer in words is not the yes');
});

test('w100240: the prompts and briefs tell a worker the same rule the merge checks', () => {
  assert.match(GAME_CHANGE_RULE, /needs a person's yes before work starts.*crashes, hangs, stalls and desyncs do not/);
  assert.match(MERGE_RULES, /an FF1 PR that touches game files carries a `Game change:` line first/);
  assert.ok(HAND_UP.includes(GAME_BRIEF));
  assert.match(DESYNC_PR_POLICY, /`Game change: fixes a desync: <what stopped>`/);
  assert.match(CRASH_FIX_POLICY, /`Game change: fixes a crash: <what stopped>`/);
});

test("w11794: a click on a card in a relayed turn does not end the hold, although its option names the change; the person's own typed words do", async (t) => {
  const e = game(t);
  const option = 'Add a new mining ship with a bigger hold';
  await e.call(e.harness(BEN).info, 'request_work', { title: SHIP, brief: 'A bigger ship.' });
  const w = e.last();
  const at = new Date(Date.now() - 60_000).toISOString();
  w.needsYou = { at, question: 'Which ship should come first?', who: ['Ben'], worker: 'k1', key: 'k', standing: true, shown: at, about: 'Two ships are possible', asks: [{ question: 'Which ship should come first?', about: '', options: [{ label: option, description: '' }, { label: 'None at all', description: '' }] }] } as unknown as WorkItem['needsYou'];
  const c = e.harness(BEN);
  e.store.append(c.info.id, { kind: 'user', text: answerMessage(w, option), from: 'human', requestedBy: BEN } as Parameters<typeof e.store.append>[1]);
  e.harness(BEN);
  await e.call(c.info, 'update_work', { id: w.id, note: option });
  assert.ok(w.needsYou?.answered, 'the click is recorded');
  assert.ok(heldForGame(w), 'and the hold stays');
  await e.call(e.turn(BEN, 'yes please add the new mining ship').info, 'update_work', { id: w.id, note: 'go', words: 'please add the new mining ship' });
  assert.ok(!heldForGame(w));
});

test('w11794: a yes to an older card or message approves nothing its worker proposed since; a yes to a newer card does', async (t) => {
  for (const by of ['card', 'thumb'] as const) {
    const e = game(t);
    const w = e.intake('nightly', 'Nightly: belts-04 fails');
    const c = e.harness(LOTH);
    const yes = () => {
      const label = `Yes, approve ${w.id}`;
      if (by === 'thumb') {
        const { seq } = e.store.append(c.info.id, { kind: 'assistant', text: `May I approve ${w.id}?` } as Parameters<typeof e.store.append>[1]);
        return void e.o.react(c.info.id, seq, '👍', true, LOTH);
      }
      const input = { question: `May I approve ${w.id}?`, about: 'The nightly test fails', options: [{ label, description: '', allows: `approve ${w.id}` }, { label: 'No', description: '' }] };
      const { seq } = e.store.append(c.info.id, { kind: 'tool_use', toolUseId: `tu-${Math.random()}`, name: `mcp__sandboxes__${ASK_TOOL}`, input } as Parameters<typeof e.store.append>[1]);
      e.store.append(c.info.id, { kind: 'user', text: replyText(label, (e.o as unknown as { quoteOf(id: string, seq: number, card: boolean): Parameters<typeof replyText>[1] }).quoteOf(c.info.id, seq, true)), from: 'human', requestedBy: LOTH } as Parameters<typeof e.store.append>[1]);
    };
    const approve = async () => (e.harness(LOTH), (await e.call(c.info, 'update_work', { id: w.id, approve: true })).text);
    yes();
    await new Promise((r) => setTimeout(r, 5));
    w.status = 'active';
    w.sessionIds = ['s-1'];
    e.o.workerTurnEnded({ ...e.dispatcher().info, id: 's-1', kind: 'worker' } as never, 'DESIGN-QUESTION: game change: belts drop the last item; keep it');
    assert.ok(heldForGame(w));
    await approve();
    assert.ok(heldForGame(w), `${by}: the old yes`);
    await new Promise((r) => setTimeout(r, 5));
    yes();
    const said = await approve();
    assert.ok(!heldForGame(w), `${by}: the new yes: ${said}`);
  }
});

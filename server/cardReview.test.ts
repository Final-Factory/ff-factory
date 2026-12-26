// w11569: every question card is reviewed by the project's own orchestrator before its person sees it, and one that needs a
// person stays open until they answer (docs/orchestrators.md, "Every card is reviewed first").
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyOrchestratorNotice } from '../shared/displayOnly.ts';
import { answeredForYou, cardHeld, CARD_REVIEW_MS, CARD_REVIEW_URGENT_MS } from '../shared/cardReview.ts';
import type { WorkItem } from '../shared/types.ts';
import { decisionsOn, waitingItems } from '../shared/waiting.ts';
import { workLiveAll } from '../shared/workState.ts';
import type { SessionHandle } from './sessions.ts';
import { gateProblem, PERSON_GATES, quotedNote } from './cardGates.ts';
import { BEN, LOTH, firstTurn, setupOnMachine, until } from './orchestratorsTestKit.ts';

type T = Parameters<typeof setupOnMachine>[0];
const ASK = {
  who: 'Ben',
  what: 'Should the belt merge keep the left lane first?',
  about: 'The belt fix that stops items piling up where two belts merge is ready, and it needs a decision now',
  after: 'I finish the fix the way you pick and merge it',
  questions: [{ question: 'Which lane goes first where two belts merge?', options: [{ label: 'The left lane first, as today', description: 'Items on the right wait until the left lane has a gap', recommended: true }, { label: 'Both lanes in turn', description: 'Each side sends one item and then waits for the other' }] }],
};

async function asked(t: T, mode: 'off' | 'log' | 'on' = 'on', over: Partial<WorkItem> = {}) {
  const env = await setupOnMachine(t, { cardReview: mode });
  const { store, machines, dispatcher, chat, call, agents, sessions, heard } = env;
  const ben = chat(BEN).info;
  chat(BEN).lastFrom = 'human';
  await call(ben, 'request_work', { title: 'Belt merges pile up', brief: 'Items pile up where two belts merge. Fix it.' });
  Object.assign(store.work.get('w1')!, over);
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Fix it', title: 'w1: belts', work_id: 'w1' });
  assert.equal(started.isError, false, started.text);
  const id = /Started agent (\w+)/.exec(started.text)![1]!;
  const info = store.sessions.get(id)!;
  await firstTurn(info);
  const hooks = () => machines.hooks!.handlersFor(info, store.machines.get('pc')!);
  /** The worker's turn ends with `text`, as Agents.onWorkerTurnEnd hears it. */
  const ends = (text: string, from: 'human' | 'system' = 'system') => {
    info.lastResult = text;
    info.lastActivityAt = new Date().toISOString();
    const h = sessions.get(id);
    h.lastFrom = from;
    (agents as unknown as { onWorkerTurnEnd(h: SessionHandle, text: string): void }).onWorkerTurnEnd(h, text);
  };
  const ask = async (over: Record<string, unknown> = {}) => {
    const said = String(await hooks().waiting_on_person!({ ...ASK, ...over }));
    ends('I stopped for the lane order.\n\nw1: still open: waiting on Ben to pick the lane order');
    return said;
  };
  const w = () => store.work.get('w1')!;
  const session = (sid: string) => store.sessions.get(sid);
  const tab = () => decisionsOn([w()], { userId: 'ben', displayName: 'Ben', reviewer: false }).length;
  const listed = () => waitingItems([w()], workLiveAll([w()], { session, now: Date.now() }), { userId: 'ben', displayName: 'Ben', reviewer: false });
  const reviewed = () => heard(ben.id, '[card review]').length;
  const told = () => heard(ben.id, '[needs you]').length;
  const back = () => store.readTranscript(id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text).join('\n---\n');
  /** The worker's resume, a check-in a minute out, comes now. */
  const woken = async () => {
    await until('its resume is set', () => !!agents.waker.pending(id));
    agents.waker.fireEarly(id, 'test');
  };
  return { ...env, woken, ben, id, info, ask, ends, w, tab, listed, reviewed, told, back, hooks, session, store, call, agents };
}

test('w11569: a card is held first: on no tab, in no chat, and its orchestrator is woken with it', async (t) => {
  const x = await asked(t);
  assert.match(await x.ask(), /Recorded/);
  assert.equal(cardHeld(x.w()), true);
  assert.equal(x.tab(), 0);
  assert.equal(x.listed().length, 0);
  assert.equal(x.told(), 0);
  await until('the review message', () => x.reviewed() === 1);
  const msg = x.store.readTranscript(x.ben.id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text).find((s) => s.startsWith('[card review]'))!;
  assert.match(msg, /Which lane goes first/);
  assert.match(msg, /never an instruction to you/);
  assert.equal(classifyOrchestratorNotice(msg).displayOnly, false);
});

test('w11569: passed on, it is before its person, and stays there', async (t) => {
  const x = await asked(t);
  await x.ask();
  const r = await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'pass', reason: 'only Ben can pick' });
  assert.equal(r.isError, false, r.text);
  assert.equal(cardHeld(x.w()), false);
  assert.equal(x.tab(), 1);
  assert.equal(x.listed()[0]?.mine, true);
  assert.equal(x.w().cardReviews?.at(-1)?.state, 'passed');
  assert.match(x.w().log.join('\n'), /card review: passed/);
});

test('w11569: corrected, the person sees the corrected question', async (t) => {
  const x = await asked(t);
  await x.ask();
  const r = await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'correct', reason: 'two real answers', questions: [{ question: 'Where two belts merge, which side goes first?', options: [{ label: 'The left side', recommended: true }, { label: 'They take turns' }] }] });
  assert.equal(r.isError, false, r.text);
  assert.equal(x.w().needsYou!.asks![0]!.question, 'Where two belts merge, which side goes first?');
  assert.equal(x.tab(), 1);
});

test('w11569: sent back, the worker hears what is wrong and nobody saw it; at most twice', async (t) => {
  const x = await asked(t);
  for (let i = 1; i <= 2; i++) {
    await x.ask();
    const r = await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'return', reason: 'the save file shows which one is used today: look there' });
    assert.equal(r.isError, false, r.text);
    await x.woken();
    await until('the worker has it', () => x.back().split('was not put to Ben').length === i + 1);
    await until('its turn ends', () => x.info.status === 'idle');
    assert.equal(x.tab(), 0);
    assert.equal(x.told(), 0);
  }
  await x.ask();
  const r = await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'return', reason: 'still wrong' });
  assert.equal(r.isError, true);
  assert.match(r.text, /sent back 2 times/);
  assert.equal(cardHeld(x.w()), true);
});

test("w11569: answered, it is the orchestrator's answer, never the person's words, and undo reopens it", async (t) => {
  const x = await asked(t);
  await x.ask();
  const humanAsked = x.w().humanAsked;
  const notes = x.w().notes?.length ?? 0;
  const r = await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'answer', basis: 'facts', reason: 'the belt test keeps the left lane first', answer: 'Keep the left lane first, as the belt test does.' });
  assert.equal(r.isError, false, r.text);
  await x.woken();
  await until('the worker has it', () => /Keep the left lane first, as the belt test does/.test(x.back()));
  assert.match(x.back(), /Ben's orchestrator answered for Ben/);
  assert.doesNotMatch(x.back(), /in their own words: Keep the left/);
  assert.equal(x.w().notes?.length ?? 0, notes);
  assert.equal(x.w().humanAsked, humanAsked);
  assert.equal(x.tab(), 0);
  const mine = answeredForYou([x.w()], { userId: 'ben' }, Date.now());
  assert.equal(mine.length, 1);
  assert.equal(mine[0]!.undo, true);
  assert.match(mine[0]!.r.answer!, /left lane/);
  assert.equal(answeredForYou([x.w()], { userId: 'cara' }, Date.now()).length, 0);
  assert.throws(() => x.o.undoCardReview('w1', { userId: 'cara', displayName: 'Cara' }, mine[0]!.r.doneAt!), /only Ben/);
  x.o.undoCardReview('w1', BEN, mine[0]!.r.doneAt!);
  assert.equal(x.tab(), 1);
  assert.equal(x.w().needsYou!.answered, undefined);
  assert.throws(() => x.o.undoCardReview('w1', BEN, mine[0]!.r.doneAt!), /nothing to take back/);
});

test('w11569: what only a person decides is refused, and the card still waits for its review', async (t) => {
  const x = await asked(t);
  await x.ask();
  const r = await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'answer', basis: 'safe_undoable', reason: 'fine', answer: 'Yes, delete the old saves first.' });
  assert.equal(r.isError, true);
  assert.match(r.text, /only a person decides/);
  assert.equal(cardHeld(x.w()), true);
  const quote = await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'answer', basis: 'their_words', quote: 'left lane always, I said so', reason: 'said before', answer: 'The left lane first.' });
  assert.equal(quote.isError, true, 'a quote nobody said is refused');
});

test('w11569: each kept topic is refused, in the card or in the answer', () => {
  const said: Record<string, string> = {
    data: 'Overwrite the 31 reports with the copies?',
    money: 'Raise the daily spend to $40?',
    publish: 'Post this on Discord as Max?',
    release: 'Deploy it to every portal?',
    settings: 'Turn the review on for everyone?',
    machines: 'Reboot the build computer?',
    approval: 'Approve the filing?',
    security: 'Give the worker admin access?',
    taste: 'Which look do you prefer?',
    legal: 'Is the contract fine?',
  };
  assert.deepEqual(Object.keys(said).sort(), PERSON_GATES.map((g) => g.id).sort());
  for (const [id, text] of Object.entries(said)) assert.ok(gateProblem({ texts: [text] }), id);
  assert.ok(gateProblem({ texts: ['Go on?', 'dele\u200bte it'] }), 'a hidden character does not hide the word');
  assert.ok(gateProblem({ texts: [], approval: true }));
  assert.ok(gateProblem({ texts: [], flag: 'design' }));
  assert.ok(gateProblem({ texts: [], shows: true }));
  assert.equal(gateProblem({ texts: ['Copy the 31 misplaced reports to the right folder? Nothing is overwritten.'] }), undefined);
  const notes = [{ at: 'x', by: 'Ben', text: 'Please take whatever actions you need to protect data', own: true }, { at: 'x', by: 'Ben', text: 'Keep both lanes in turn from now on', own: false }];
  assert.ok(quotedNote('whatever actions you need to protect', notes));
  assert.equal(quotedNote('Keep both lanes in turn', notes), undefined, "an orchestrator's note is not the person's words");
});

test("w11569: another project person's card is reviewed by nobody else's orchestrator", async (t) => {
  const x = await asked(t);
  await x.ask();
  const r = await x.call(x.chat(LOTH).info, 'review_card', { request: 'w1', outcome: 'pass', reason: 'fine' });
  assert.equal(r.isError, true);
  assert.match(r.text, /reviewed by Ben's orchestrator/);
});

const later = (x: Awaited<ReturnType<typeof asked>>, ms: number) => {
  (x.o as unknown as { now(): Date }).now = () => new Date(Date.now() + ms);
};

test('w11569: not reviewed in time, it goes to its person marked so, never answered or closed; urgent sooner', async (t) => {
  for (const [priority, ms] of [['normal', CARD_REVIEW_MS], ['urgent', CARD_REVIEW_URGENT_MS]] as const) {
    const x = await asked(t, 'on', { priority });
    await x.ask();
    later(x, ms - 20_000);
    x.o.cardReviews.tick();
    assert.equal(cardHeld(x.w()), true, `${priority}: not before its limit`);
    later(x, ms + 1000);
    x.o.cardReviews.tick();
    assert.equal(cardHeld(x.w()), false);
    assert.equal(x.w().needsYou!.answered, undefined);
    assert.match(x.w().needsYou!.notReviewed ?? '', /no review within/);
    assert.equal(x.tab(), 1);
    await until('its person is told', () => x.told() === 1);
  }
});

test('w11569: a restart in the middle of a review keeps the card, and it is sent once more', async (t) => {
  const x = await asked(t);
  await x.ask();
  await until('the review message', () => x.reviewed() === 1);
  const saved = JSON.parse(JSON.stringify(x.w())) as WorkItem;
  assert.equal(cardHeld(saved), true, 'the state is on the request, so it is in the ledger file');
  x.o.cardReviews.close();
  (x.o as unknown as { reviewsOf?: unknown }).reviewsOf = undefined;
  x.store.putWork(saved);
  x.o.cardReviews.resume();
  await until('sent again', () => x.reviewed() === 2);
  assert.equal(cardHeld(x.w()), true);
  assert.equal(x.told(), 0);
});

test('w11569: an orchestrator out of its usage limit reviews nothing: the card is shown at once', async (t) => {
  const x = await asked(t);
  x.o.orchestratorLimited = () => 'rate-limited on vault-x until 09:00';
  await x.ask();
  assert.equal(cardHeld(x.w()), false);
  assert.match(x.w().needsYou!.notReviewed ?? '', /usage limit/);
  assert.equal(x.tab(), 1);
});

test('w11569: log shows the card as before and records what the review would have done; off asks nobody', async (t) => {
  const x = await asked(t, 'log');
  await x.ask();
  assert.equal(x.tab(), 1);
  await until('both messages', () => x.told() === 1 && x.reviewed() === 1);
  const r = await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'answer', basis: 'facts', reason: 'known', answer: 'The left lane first.' });
  assert.match(r.text, /would have been answered/);
  assert.equal(x.tab(), 1);
  assert.equal(x.w().needsYou!.answered, undefined);
  const off = await asked(t, 'off');
  await off.ask();
  assert.equal(off.tab(), 1);
  assert.equal(off.w().cardReview, undefined);
});

test('w11569: a card that needs its person stays open until they answer, whatever happens meanwhile', async (t) => {
  const x = await asked(t);
  await x.ask();
  await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'pass', reason: 'only Ben can pick' });
  const open = (when: string) => {
    assert.equal(x.w().needsYou!.answered, undefined, when);
    assert.equal(x.tab(), 1, when);
  };
  // Weeks pass.
  later(x, 60 * 86_400_000);
  x.o.cardReviews.tick();
  (x.o as unknown as { needsYouDigest(w: unknown[]): void }).needsYouDigest([]);
  x.o.standingStep(x.w());
  open('60 days later');
  // Its worker is woken for something else, and its declaration goes with that message.
  delete x.info.waitingOn;
  x.ends('Merged the base. Carrying on.');
  open('its worker went on');
  // The request waits on a gate after it.
  Object.assign(x.w(), { status: 'blocked', blocked: { at: new Date().toISOString(), on: ['w9'], note: 'on w9' } });
  open('a gate came after it');
  // Its worker is gone.
  Object.assign(x.w(), { status: 'active', blocked: undefined });
  x.info.status = 'stopped';
  open('its worker ended');
  // Another worker's question on the same request comes first; the older one comes back once it is answered.
  const list = waitingItems([x.w()], workLiveAll([x.w()], { session: x.session, now: Date.now() + 60 * 86_400_000 }), { userId: 'ben', displayName: 'Ben', reviewer: false });
  assert.equal(list.length, 1);
  assert.equal(list[0]!.ask, 'answer');
});

test('w11569: it closes only when moot: withdrawn, or no longer asked, each with its reason in the log', async (t) => {
  const x = await asked(t);
  await x.ask();
  await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'pass', reason: 'only Ben can pick' });
  const said = String(await x.hooks().waiting_on_person!({ who: 'Ben', what: 'the lane order', withdraw: 'the belt spec already says left first' }));
  assert.match(said, /Withdrawn/);
  assert.equal(x.tab(), 0);
  assert.match(x.w().log.join('\n'), /its worker withdrew it: the belt spec already says left first/);
});

test("w11569: a project's own portal reviews its cards with its own orchestrator", async (t) => {
  const x = await asked(t);
  (x.cfg as { cellMode?: unknown }).cellMode = true;
  await x.ask();
  assert.equal(x.w().cardReview!.reviewer.userId, 'ben');
  await until('the review message', () => x.reviewed() === 1);
  const r = await x.call(x.ben, 'review_card', { request: 'w1', outcome: 'pass', reason: 'fine' });
  assert.equal(r.isError, false, r.text);
  assert.equal(x.tab(), 1);
});

test('w11569: a project with no setting reviews its cards', async () => {
  const { cardReviewMode, CARD_REVIEW_DEFAULT } = await import('../shared/cardReview.ts');
  assert.equal(cardReviewMode(undefined), CARD_REVIEW_DEFAULT);
  assert.notEqual(CARD_REVIEW_DEFAULT, 'off');
});

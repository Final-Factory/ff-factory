// w9022 (lothsahn, 2026-12-12: "There are 18 cards on the dispatcher pane but I don't understand enough context to answer
// ... relevant sections are cut off"): what a Waiting card says, from the cases rebuilt in fixtures/w9022Cards.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handUpLive } from '../shared/workState.ts';
import { briefSentence, followUpsOf, handUpAsk, questionParts, repeatsQuestion, summaryBrief, summaryText, waitSummary } from '../shared/waitSummary.ts';
import { COUNT_TAB_ASK, GAP8_FOLLOW_UPS, LONG_QUESTION, w9022Cases } from './fixtures/w9022Cards.ts';
import type { WorkItem } from '../shared/types.ts';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const P = { userId: 'lothsahn', displayName: 'lothsahn' };
const cases = w9022Cases(NOW, P);
const byId = (id: string) => cases.find((w) => w.id === id)! as WorkItem;

/** The card's summary for a case, as the Waiting tab builds it. */
function sum(id: string, handUp = false) {
  const w = byId(id);
  const item = {
    w,
    ask: 'answer',
    mine: true,
    on: ['lothsahn'],
    since: w.handedUp?.card ?? w.needsYou?.at ?? w.updatedAt,
    text: w.needsYou?.question ?? '',
    live: handUp ? { state: 'waiting', why: 'its follow-ups are still not filed', handUpCard: true } : { state: 'waiting', why: `waiting on lothsahn` },
  } as unknown as Parameters<typeof waitSummary>[0];
  return waitSummary(item, {});
}

test('w9022: "what it is" skips a provenance line for the brief\'s first real sentence', () => {
  assert.equal(briefSentence('For lothsahn.\n\nMove each machine\'s caps from warn to enforce after a week.'), "Move each machine's caps from warn to enforce after a week.");
  assert.equal(briefSentence('Follow-up to w8789. Draw the dragon\'s body with its own shader pass.'), "Draw the dragon's body with its own shader pass.");
  assert.match(briefSentence(byId('w8571').brief)!, /^The FFU station's motion differs from FF1's in three ways/);
  assert.match(briefSentence(byId('w8954').brief)!, /^Polish the Hold window's slots/);
  assert.match(briefSentence(byId('w8710').brief)!, /^Play a New Game in FFU/);
  // A brief that opens on its work is kept as it is.
  assert.match(briefSentence('From the menu, start a New Game and fly the station to the first gate.')!, /^From the menu, start a New Game/);
});

test('w9022: a hand-up card asks in words and lists every follow-up whole: no 70-character titles, no "and more", no step', () => {
  const s = sum('w8571', true);
  assert.equal(s.asks[0]!.question, 'File these 3 follow-ups as new requests?');
  assert.deepEqual(s.followUps!.map((f) => f.title), GAP8_FOLLOW_UPS.map((f) => f.title));
  for (const [i, f] of s.followUps!.entries()) {
    assert.ok(f.title.length > 70, 'the titles are longer than the old card kept');
    assert.ok(GAP8_FOLLOW_UPS[i]!.brief.startsWith(f.gist || f.brief), `follow-up ${i + 1}: its first sentence, or its brief`);
  }
  // The first brief has more than its first sentence: kept whole for the card's "Its whole brief".
  assert.equal(s.followUps![0]!.brief, GAP8_FOLLOW_UPS[0]!.brief);
  assert.equal(s.followUps![1]!.brief, '', 'a one-sentence brief is not shown twice');
  // The third's one sentence only says its title again: no line for it, its brief one click away.
  assert.equal(s.followUps![2]!.gist, '');
  assert.equal(s.followUps![2]!.brief, GAP8_FOLLOW_UPS[2]!.brief);
  assert.equal(s.step, undefined);
  assert.equal(s.stale, undefined, 'a hand-up\'s worker has finished: no "the worker that asked is gone"');
  assert.equal(s.after, undefined);
  assert.doesNotMatch(JSON.stringify(s.asks), /…|and more|w5577|worker 0a9d33f1/);
  assert.match(s.what, /three ways/);
  // The text list_work and [needs you] carry names each.
  const text = summaryText(s, NOW);
  for (const f of GAP8_FOLLOW_UPS) assert.ok(text.includes(f.title), f.title);
  assert.ok(summaryBrief(s, NOW).includes(GAP8_FOLLOW_UPS[2]!.title));
  // One: "this follow-up", and its request said in words, not "For lothsahn."
  const one = sum('w5768', true);
  assert.equal(one.asks[0]!.question, 'File this follow-up as a new request?');
  assert.equal(one.followUps!.length, 1);
  assert.doesNotMatch(one.what, /^For /);
});

test('w9022: follow-ups dropped one by one leave the card', () => {
  const w = { ...byId('w8571'), handedUp: { ...byId('w8571').handedUp!, droppedItems: [{ n: 2, at: 'x', by: 'lothsahn', why: 'not needed' }] } };
  assert.deepEqual(followUpsOf(w).map((f) => f.title), [GAP8_FOLLOW_UPS[0]!.title, GAP8_FOLLOW_UPS[2]!.title]);
  assert.equal(handUpAsk(w).question, 'File these 2 follow-ups as new requests?');
});

test('w9022: the hand-up\'s ledger line carries no rule tag', () => {
  const w = { ...byId('w8571'), handedUp: { ...byId('w8571').handedUp!, at: new Date(NOW - 13 * 3600_000).toISOString() } };
  const live = handUpLive(w, NOW);
  assert.ok(live, 'a hand-up 13 h unfiled is live');
  assert.match(live.why, /still not filed/);
  assert.doesNotMatch(live.why, /w5577|never files itself/);
});

test('w9022: a question is kept whole, with no "Type your answer below" and no generic "After"', () => {
  const s = sum('w8954');
  assert.equal(s.asks[0]!.question, COUNT_TAB_ASK.question);
  assert.equal(s.after, 'I finish the picked tab, push the polish PR and merge it on green CI.');
  // Its worker's context line said the question's first clause again: the request's own sentence stands in.
  assert.ok(repeatsQuestion(byId('w8954').needsYou!.about!, LONG_QUESTION));
  assert.match(s.what, /^Polish the Hold window's slots/);
  const free = sum('w8710');
  assert.match(free.question, /close this as done\?$/);
  assert.equal(free.step, undefined);
  assert.equal(free.after, undefined, 'a worker\'s own wait with no line of what follows: nothing generic in its place');
  assert.match(free.what, /^Play a New Game in FFU/);
  assert.doesNotMatch(summaryText(free, NOW), /Type your answer below|Your answer goes to your orchestrator/);
});

test('w9022: a context line that adds to the question is kept', () => {
  assert.equal(repeatsQuestion('The station run on BEAST took 40 minutes because m5 was busy with a nightly build.', 'Should I keep waiting for m5?'), false);
});

test('w9022: a long question splits into its reasons and its ask; a short one is all ask', () => {
  const p = questionParts(LONG_QUESTION);
  assert.match(p.ask, /^Which should the count tab do on a Hold slot/);
  assert.equal(`${p.lead} ${p.ask}`, LONG_QUESTION);
  assert.deepEqual(questionParts('Ship it today?'), { lead: '', ask: 'Ship it today?' });
  const two = `${'A long reason that goes on and on about the build. '.repeat(5)}Should I ship it? Or wait a day?`;
  assert.equal(questionParts(two).ask, 'Should I ship it? Or wait a day?');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ABOUT_MIN_WORDS, aboutProblem, answersProblem, plainWords } from '../shared/cardContext.ts';
import { checkAsk } from '../shared/ask.ts';
import { whatOf } from '../shared/waitSummary.ts';
import type { WorkItem } from '../shared/types.ts';

// w7369 (lothsahn, 2026-12-01: "What is this question about?"): a decision card stands on its own.

test('w7369: ids, PR numbers, commits, paths, links and code are no words', () => {
  assert.deepEqual(plainWords('w7355 PR #1785 r411 c7b84dbe `readLog.ts` /home/x/y.png https://github.com/a/b'), []);
  assert.deepEqual(plainWords('Review of pull request 1785 at C:\\work\\x'), ['Review', 'of', 'at']);
  assert.deepEqual(plainWords('The ![a still](</srv/r/w1/a.png>) belt fix'), ['The', 'belt', 'fix']);
});

test('w7369: a card with no about, or one of ids alone, is refused, saying what to add', () => {
  const none = aboutProblem(undefined);
  assert.match(none!, /^about: missing\. about is the card's context, shown right under the question above the answers/);
  assert.match(none!, /what the request is and why you ask now, in plain words for someone who has read nothing about it, e\.g\. "/);
  // The w7355 card's ids-only shape: an id with no description beside it counts for nothing.
  const ids = aboutProblem('w7355: PR #1785 review (r411)');
  assert.match(ids!, /has 1 plain word once ids, pull request numbers, commits, paths and code are set aside; it needs at least 8/);
  assert.match(ids!, /say in words what that request or pull request does/);
  assert.ok(aboutProblem('Review of #1785, w6599 follow-up'), 'four plain words are too few');
});

test('w7369: a line that only repeats the title is refused; a plain line with a reason passes', () => {
  const title = 'Independent review of ff-factory PR #1785 (read-log allowlist)';
  assert.match(aboutProblem('Independent review of the ff-factory read-log allowlist PR #1785, independent review', { title })!, /only repeats the request's title/);
  const good = 'A second review of the change that lets workers read more folders without a warning; it passed, and the comment must be posted from one GitHub account';
  assert.equal(aboutProblem(good, { title }), undefined);
  assert.equal(aboutProblem(good), undefined);
  assert.ok(plainWords(good).length >= ABOUT_MIN_WORDS);
});

test('w7369: every answer says what happens if it is picked', () => {
  const ask = (d: string) => [{ options: [{ label: 'Post it from my account', description: 'I post the comment under your name today.' }, { label: 'Skip it', description: d }] }];
  assert.equal(answersProblem(ask('Nothing is posted; the review stays in the report.')), undefined);
  assert.match(answersProblem(ask(''))!, /^answer 2 \("Skip it"\): its description has 0 plain words; it needs at least 3, saying what happens if the person picks it/);
  assert.match(answersProblem(ask('See #1785'))!, /answer 2 .* 1 plain word;/);
  // A label checkAsk shortened rides in front of its description; that is not the description's own words.
  const long = checkAsk({ question: 'Which one?', options: [{ label: `Post it ${'from the account that posted the five earlier reviews '.repeat(2)}`, description: '' }, { label: 'Skip it', description: 'Nothing is posted at all.' }] });
  assert.ok('ask' in long);
  assert.match(answersProblem([long.ask])!, /^answer 1 .*0 plain words/);
  assert.match(answersProblem([{ options: [{ label: 'A', description: 'It goes ahead now.' }, { label: 'B', description: 'It goes ahead now.' }] }, { options: [{ label: 'C', description: 'x' }, { label: 'D', description: 'It goes ahead now.' }] }])!, /^question 2, answer 1/);
});

test('w7369: checkAsk keeps an about line, and a question asked before it still reads', () => {
  const c = checkAsk({ question: 'Post it?', about: '  The belt fix   review passed.  ', options: [{ label: 'Yes', description: 'a' }, { label: 'No', description: 'b' }] });
  assert.ok('ask' in c);
  assert.equal(c.ask.about, 'The belt fix review passed.');
  const old = checkAsk({ question: 'Post it?', options: [{ label: 'Yes', description: 'a' }, { label: 'No', description: 'b' }] });
  assert.ok('ask' in old);
  assert.equal(old.ask.about, undefined);
});

test("w7369: a card's what-it-is line skips a worker's thin about for the request's own words", () => {
  const w = { id: 'w9', title: 'Belt fix', brief: 'Belts stop moving after a save is loaded on a dedicated server.', needsYou: { about: 'w9 #12' } } as unknown as WorkItem;
  assert.equal(whatOf(w), 'Belts stop moving after a save is loaded on a dedicated server.');
  const good = { ...w, needsYou: { about: 'Belts stop after a load; the fix is ready and needs your go to merge' } } as unknown as WorkItem;
  assert.equal(whatOf(good), 'Belts stop after a load; the fix is ready and needs your go to merge');
  // With nothing better, the worker's line is still shown.
  assert.equal(whatOf({ ...w, brief: '' } as unknown as WorkItem), 'w9 #12');
});

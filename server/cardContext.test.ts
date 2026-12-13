import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ABOUT_MIN_WORDS, CARD_DESCRIPTION_MAX, CARD_QUESTION_MAX, aboutProblem, answersProblem, cardClarityProblem, clarityProblem, plainWords } from '../shared/cardContext.ts';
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

// ---------------------------------------------------------------- w9137: plain, short cards with no internals

test('w9137: cardClarityProblem rejects file names, code identifiers, internal jargon, bare ids, and overlong questions/descriptions', () => {
  const cleanOpts = [
    { label: 'File the follow-up', description: 'Opens a normal-priority task to fix the gap.' },
    { label: 'Skip it for now', description: 'Leaves things as they are with no new task.' },
  ];
  assert.match(clarityProblem('See leftovers.ts for details', 'question')!, /names file "leftovers\.ts"/);
  assert.match(clarityProblem('Look at machine/leftovers.ts now', 'question')!, /names file "machine\/leftovers\.ts"/);
  assert.match(clarityProblem('Turn on `slot_fence` now?', 'question')!, /uses inline code `slot_fence`/);
  assert.match(clarityProblem('Fix world_identity::restart timeout?', 'question')!, /uses code identifier "world_identity::restart"/);
  assert.match(clarityProblem('Enable slot_claude_home on Mac?', 'question')!, /uses code identifier "slot_claude_home"/);
  assert.match(clarityProblem('Update checkAsks validation?', 'question')!, /uses code identifier "checkAsks"/);
  assert.equal(clarityProblem('Run on macOS and GitHub?', 'question'), undefined, 'product names like macOS and GitHub are fine');
  assert.match(clarityProblem('Pass --dry-run first?', 'question')!, /uses command flag "--dry-run"/);
  assert.match(clarityProblem('Ask worker b6b0429f to continue?', 'question')!, /names internal id "worker b6b0429f"/);
  assert.match(clarityProblem('Merge commit 3ea27b11 now?', 'question')!, /names internal id "3ea27b11"/);
  assert.match(clarityProblem('Should the daemon stop trusting shell-group TSV records?', 'question')!, /internal jargon "daemon"/);
  assert.match(clarityProblem('Switch the per-slot fence from warn-only to enforcing?', 'question')!, /internal jargon "per-slot"/);
  assert.match(clarityProblem('Make ffu-lint faster on the PR gate?', 'question')!, /internal jargon "ffu-lint"/);
  assert.match(clarityProblem('Should we file the w5616 security follow-up?', 'question')!, /bare id "w5616"/);
  assert.equal(clarityProblem('Should we file the follow-up for w5616 (worker folder fences)?', 'question'), undefined, 'id with plain meaning in parens is fine');
  assert.equal(clarityProblem('Approve w5, the belt fix from FFBox?', 'question'), undefined, 'id with appositive plain meaning is fine');
  assert.equal(clarityProblem('Approve w5', 'answer 1 label', { allowBareId: true }), undefined, 'short option label may name the request id');
  assert.match(
    cardClarityProblem([{ question: `${'word '.repeat(40)}?`, options: cleanOpts }])!,
    new RegExp(`at most ${CARD_QUESTION_MAX} characters`),
  );
  assert.match(
    cardClarityProblem([{ question: 'Should we go ahead?', options: [{ label: 'Yes', description: 'word '.repeat(45) }, cleanOpts[1]] }])!,
    new RegExp(`at most ${CARD_DESCRIPTION_MAX} characters`),
  );
});

test('w9137: catches today\'s two example cards and recent complex cards, and accepts their plain-English rewrites', () => {
  // Example 1: Card #228311 (ask_person on w5616 security follow-up)
  const card228311Before = {
    about: 'Per-slot write and process fences on macOS and Linux merged, and both the author and independent reviewer confirmed a pre-existing security finding.',
    asks: [
      {
        question: "Should we file the w5616 security follow-up so the daemon stops trusting a slot's shell-group TSV records (which can let a slot get other or user processes ended by leftovers.ts on macOS/Linux)?",
        options: [
          { label: 'File the w5616 security follow-up to harden shell-group records', description: 'Files a follow-up request at normal priority.' },
          { label: 'Drop the follow-up', description: 'Leaves the shell-group records as they are.' },
        ],
      },
    ],
  };
  assert.ok(cardClarityProblem(card228311Before.asks, { about: card228311Before.about }), 'Card #228311 must be refused');

  const card228311After = {
    about: 'A review found that a worker on Mac or Linux can list apps that are not its own, so cleanup could close your apps when that worker stops.',
    asks: [
      {
        question: 'Should we file a fix so a worker cannot cause other apps to be closed?',
        options: [
          { label: 'File the fix', description: 'Opens a normal-priority task to check each process before closing it.' },
          { label: 'Skip it for now', description: 'No new task is filed; workers keep the current cleanup behavior.' },
        ],
      },
    ],
  };
  assert.equal(aboutProblem(card228311After.about), undefined);
  assert.equal(answersProblem(card228311After.asks), undefined);
  assert.equal(cardClarityProblem(card228311After.asks, { about: card228311After.about }), undefined);

  // Example 2: w5616 worker question (per-slot fence warn-only -> enforcing)
  const w5616Before = {
    about: 'The per-slot fence on macOS and Linux is merged and currently runs in warn-only mode on every machine.',
    asks: [
      {
        question: 'May the per-slot fence go from warn-only to enforcing on one Mac and on biscuit (Linux)?',
        options: [
          { label: 'Switch one Mac and biscuit to enforcing', description: 'Turns on slot_claude_home and slot_fence on one Mac and biscuit.' },
          { label: 'Keep warn-only for now', description: 'Leaves every machine logging only.' },
        ],
      },
    ],
  };
  assert.ok(cardClarityProblem(w5616Before.asks, { about: w5616Before.about }), 'w5616 enforce card must be refused');

  const w5616After = {
    about: 'Workers on Mac and Linux currently only log when one touches another worker\'s folder; we are ready to start blocking those writes on two test machines.',
    asks: [
      {
        question: 'Can we start blocking workers from touching other folders on one Mac and biscuit?',
        options: [
          { label: 'Start blocking on one Mac and biscuit', description: 'Tests turning it off remotely first, then blocks cross-worker writes on those two machines.' },
          { label: 'Keep logging only for now', description: 'Nothing changes; all machines keep logging without blocking.' },
        ],
      },
    ],
  };
  assert.equal(aboutProblem(w5616After.about), undefined);
  assert.equal(answersProblem(w5616After.asks), undefined);
  assert.equal(cardClarityProblem(w5616After.asks, { about: w5616After.about }), undefined);

  // Recent card 1: Card #227549 (ffu-lint on PR gate)
  const lintBefore = {
    about: 'The daily FFU test-suite audit found that the ffu-lint repo step on the FFU PR gate takes 27-37 s, above the 20 s fast-suite budget.',
    asks: [
      {
        question: 'The ffu-lint repo step on the FFU PR gate takes 27-37 s (measured over 195 CI runs), above the 20 s fast-suite median budget — how should we handle it?',
        options: [
          { label: 'Make ffu-lint repo faster on PRs', description: 'Lint only changed files to fit the 20 s fast-suite budget.' },
          { label: 'Leave it as is', description: 'Keep the 27-37 s lint time on pull requests.' },
        ],
      },
    ],
  };
  assert.ok(cardClarityProblem(lintBefore.asks, { about: lintBefore.about }), 'ffu-lint card must be refused');

  const lintAfter = {
    about: 'The style check on FFU pull requests takes about 30 seconds, which is over our 20-second target for quick checks.',
    asks: [
      {
        question: 'Should we speed up the pull-request style check to stay under 20 seconds?',
        options: [
          { label: 'Speed it up on pull requests', description: 'Checks only changed files on pull requests so runs stay under 20 seconds.' },
          { label: 'Keep the full check', description: 'Leaves pull-request checks at about 30 seconds with no change.' },
        ],
      },
    ],
  };
  assert.equal(aboutProblem(lintAfter.about), undefined);
  assert.equal(cardClarityProblem(lintAfter.asks, { about: lintAfter.about }), undefined);

  // Recent card 2: w9126 dispatcher [needs you] (long + multiple ids + bare w9091)
  const w9126Before = [
    {
      question: "Confirming whether w9126 (FFU mobile station turn pivot, M7.55 follow-up from w9091) should replace w9054 (FFU take-off turn)'s grid-centre pivot with FF1's buildings'-outline-centre pivot before starting work.",
      options: [
        { label: 'Replace the grid-centre pivot', description: 'Uses the buildings-outline centre instead.' },
        { label: 'Keep the grid-centre pivot', description: 'Closes the follow-up without changing how stations turn.' },
      ],
    },
  ];
  assert.ok(cardClarityProblem(w9126Before), 'w9126 long multi-id card must be refused');

  const w9126After = [
    {
      question: 'Should flying stations turn around their buildings outline instead of the grid center?',
      options: [
        { label: 'Turn around the buildings outline', description: 'Matches Final Factory 1 so off-center stations rotate smoothly.' },
        { label: 'Keep turning around the grid center', description: 'Leaves current rotation as is and closes this follow-up.' },
      ],
    },
  ];
  assert.equal(cardClarityProblem(w9126After), undefined);

  // Already-clean recent cards (w9092 crafting menu, w9072 empty sector tick) must still pass
  const w9092Clean = {
    about: "FFU's Crafting window showed only one category of about 35 recipes plus help text; three redesigns show 90 to 115 recipes at once.",
    asks: [
      {
        question: "Pick one of three layouts for FFU's Crafting menu.",
        options: [
          { label: 'Option A: flat grid with category tabs', description: 'Shows about 112 recipes at once with category filter tabs.' },
          { label: 'Option B: single sheet with icon blocks', description: 'Shows about 112 recipes grouped by side icons, no tabs.' },
        ],
      },
    ],
  };
  assert.equal(aboutProblem(w9092Clean.about), undefined);
  assert.equal(cardClarityProblem(w9092Clean.asks, { about: w9092Clean.about }), undefined);

  const w9072Clean = {
    about: 'The leaner tick for small sectors is merged and 5 to 13% faster, but an empty sector still takes 2.6 microseconds against the 1 microsecond goal.',
    asks: [
      {
        question: "How should we cut the rest of an empty sector's tick cost?",
        options: [
          { label: 'Skip quiet stations each tick', description: 'Cuts tick cost with no gameplay rule change (about 1 to 2 weeks).' },
          { label: 'Stop here for now', description: 'Keeps the current speed and closes this step.' },
        ],
      },
    ],
  };
  assert.equal(aboutProblem(w9072Clean.about), undefined);
  assert.equal(cardClarityProblem(w9072Clean.asks, { about: w9072Clean.about }), undefined);
});

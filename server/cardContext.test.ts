import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ABOUT_MIN_WORDS,
  CARD_DESCRIPTION_MAX,
  CARD_QUESTION_MAX,
  aboutProblem,
  answersProblem,
  bundledDecisionProblem,
  cardClarityProblem,
  cardQualityStats,
  cardReviewProblem,
  clarityProblem,
  optionCostProblem,
  plainWords,
  pointerQuestionProblem,
  unpublishedMediaProblem,
  visualCueProblem,
} from '../shared/cardContext.ts';
import { checkAsk } from '../shared/ask.ts';
import { cardCriticPrompt, parseCardCritic } from '../shared/cardCritic.ts';
import { CardCritic } from './cardCritic.ts';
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
    cardClarityProblem([{ question: `${'word '.repeat(45)}?`, options: cleanOpts }])!,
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

// ---------------------------------------------------------------- w9238: one decision, visual cues, option costs, structured fields, critic, ask-back stats

test('w9238: refuses today\'s two failed w9233 cards and accepts both replacement cards', () => {
  // Failed card 1 (2026-12-15 02:20Z, #231335): LothDesktop F:/ paths + bundled decisions + no visual cues + no AA cost
  const badLocalCard = {
    about: "You asked to see these before they merge. Medium gets 2x smoothing by default, and FF1's Medium shadows halve to save video memory.",
    asks: [
      {
        question: "Do 2x anti-aliasing on Medium in both games and FF1's smaller Medium shadows (4096 to 2048) look right to ship? ![FF1 4K Medium, AA off vs 2x](<F:/ffw/tmp/ff1-4k-aa.png>)",
        options: [
          { label: 'Looks good, ship it', description: 'Merges both pull requests now.' },
          { label: 'Hold both', description: 'Holds both pull requests for changes.' },
        ],
      },
    ],
  };
  assert.match(unpublishedMediaProblem(badLocalCard.asks)!, /on a worker machine, not published to the portal/);
  assert.ok(cardReviewProblem(badLocalCard.asks, { about: badLocalCard.about }), 'Card #231335 must be refused');

  // Failed card 2 (2026-12-15 02:29Z, #231359): passed w9137 wording check, but bundled 2 decisions, no look-at/side cues, missing AA cost
  const badBundledCard = {
    about: "You asked to see these before they merge. FF1's Medium shadows save 24 MB; FFU's Medium shadows cost 24 MB more.",
    asks: [
      {
        question: 'Do 2x smoothing on Medium in both games and the new Medium shadow sizes (both games now 2048) look right to ship? ![FF1 4K Medium, smoothing off vs 2x](</srv/fff/review/w9233-medium-2x-aa-and-2048-shadows/ff1-4k-med-off-vs-2x.png>) ![FF1 Medium shadows 4096 vs 2048](</srv/fff/review/w9233-medium-2x-aa-and-2048-shadows/ff1-shadow-4096-vs-2048.png>)',
        options: [
          { label: 'Looks good, ship it', description: 'Merges both changes once checks pass.' },
          { label: 'Ship smoothing, keep the old shadows', description: 'Merges smoothing and reverts shadow changes.' },
          { label: 'Hold both', description: 'Leaves both open until you say go.' },
        ],
      },
    ],
  };
  // Confirm why w9137 let it through:
  assert.equal(cardClarityProblem(badBundledCard.asks, { about: badBundledCard.about }), undefined, 'w9137 alone let #231359 pass');
  // Confirm w9238 catches all three failures:
  assert.match(bundledDecisionProblem(badBundledCard.asks)!, /splits two changes|joins two changes/);
  assert.match(visualCueProblem(badBundledCard.asks, { about: badBundledCard.about })!, /without saying what to look at/);
  assert.match(optionCostProblem(badBundledCard.asks, { about: badBundledCard.about })!, /does not state its cost, saving, or impact/);
  assert.ok(cardReviewProblem(badBundledCard.asks, { about: badBundledCard.about }), 'Card #231359 must be refused');

  // Replacement card 1 (2026-12-15 02:30Z, #231375): AA only, look-at + side cues, option costs
  const goodAaCard = {
    about: 'Compare jagged vs smooth station edges (left: smoothing off, right: 2x). Video memory rises slightly; frame time not measured yet.',
    asks: [
      {
        question: 'Should Medium quality smooth jagged edges (2x) by default in both games? ![FF1 at 1080p: left off vs right 2x, compare jagged vs smooth edges](</srv/fff/review/w9233-medium-2x-aa-and-2048-shadows/ff1-1080p-med-off-vs-2x.png>) ![FFU at 1080p: left off vs right 2x, compare jagged vs smooth edges](</srv/fff/review/w9233-medium-2x-aa-and-2048-shadows/ffu-1080p-med-off-vs-2x.png>)',
        options: [
          { label: 'Yes, 2x on Medium', description: 'Smoother edges on Medium in both games, for a little more video memory (frame time not measured).' },
          { label: 'No, keep Medium without smoothing', description: 'Nothing changes on Medium; players can still turn smoothing on themselves.' },
        ],
      },
    ],
  };
  assert.equal(aboutProblem(goodAaCard.about), undefined);
  assert.equal(answersProblem(goodAaCard.asks), undefined);
  assert.equal(cardClarityProblem(goodAaCard.asks, { about: goodAaCard.about }), undefined);
  assert.equal(cardReviewProblem(goodAaCard.asks, { about: goodAaCard.about }), undefined);

  // Replacement card 2 (2026-12-15 02:30Z, #231377): Shadows only, look-at + side cues, option costs
  const goodShadowCard = {
    about: "Compare soft vs sharp shadow edges on buildings (left: today, right: new 2048 size). FF1 saves 24 MB; FFU costs 24 MB more (measured).",
    asks: [
      {
        question: 'Do Medium shadows look fine at the new size in both games? ![FF1 Medium shadows: today vs smaller, compare sharp vs soft shadow edges](</srv/fff/review/w9233-medium-2x-aa-and-2048-shadows/ff1-shadow-4096-vs-2048.png>) ![FFU Medium shadows: today vs larger, compare soft vs sharp shadow edges](</srv/fff/review/w9233-medium-2x-aa-and-2048-shadows/ffu-shadow-1024-vs-2048.png>)',
        options: [
          { label: 'Looks fine, ship both', description: "FF1 saves 24 MB; FFU's Medium shadows get sharper for 24 MB more." },
          { label: "Keep FF1's Medium shadows as today", description: "FF1 keeps its sharper shadows and doesn't save the 24 MB." },
        ],
      },
    ],
  };
  assert.equal(aboutProblem(goodShadowCard.about), undefined);
  assert.equal(answersProblem(goodShadowCard.asks), undefined);
  assert.equal(cardClarityProblem(goodShadowCard.asks, { about: goodShadowCard.about }), undefined);
  assert.equal(cardReviewProblem(goodShadowCard.asks, { about: goodShadowCard.about }), undefined);
});

test('w9238: structured fields assemble a short uniform card and pass all checks', () => {
  const assembled = checkAsk({
    question: 'Should Medium quality smooth jagged edges (2x) by default in both games?',
    what_changed: 'Medium quality now turns on 2x edge smoothing by default; compare the station edges below before it merges.',
    stills: [
      {
        path: '/srv/fff/review/w9233-medium-2x-aa-and-2048-shadows/ff1-1080p-med-off-vs-2x.png',
        sides: 'FF1 1080p: left off, right 2x',
        look_at: 'compare jagged vs smooth station edges',
      },
    ],
    options: [
      {
        label: 'Yes, 2x on Medium',
        changes: 'Smoother edges on Medium in both games',
        cost: '+60 MB video memory at 1080p (estimated); frame time not measured',
        recommended: true,
      },
      {
        label: 'No, keep Medium without smoothing',
        changes: 'Nothing changes on Medium',
        cost: 'no memory or frame-time cost',
      },
    ],
  });
  assert.ok('ask' in assembled);
  assert.match(assembled.ask.question, /!\[FF1 1080p: left off, right 2x — compare jagged vs smooth station edges\]\(<\/srv\/fff\/review\/w9233-medium-2x-aa-and-2048-shadows\/ff1-1080p-med-off-vs-2x\.png>\)/);
  assert.equal(assembled.ask.options[0].description, 'Smoother edges on Medium in both games — +60 MB video memory at 1080p (estimated); frame time not measured.');
  assert.equal(aboutProblem(assembled.ask.about), undefined);
  assert.equal(answersProblem([assembled.ask]), undefined);
  assert.equal(cardClarityProblem([assembled.ask], { about: assembled.ask.about }), undefined);
  assert.equal(cardReviewProblem([assembled.ask], { about: assembled.ask.about }), undefined);

  // Structured still without look_at is refused at checkAsk time
  const missingLookAt = checkAsk({
    question: 'Do shadows look fine?',
    stills: [{ path: '/srv/fff/review/w9233/a.png', look_at: '' }],
    options: [
      { label: 'Ship it', changes: 'Ships it', cost: 'saves 24 MB' },
      { label: 'Hold it', changes: 'Holds it', cost: 'no change' },
    ],
  });
  assert.ok('problem' in missingLookAt);
  assert.match(missingLookAt.problem, /missing look_at/);
});

test('w9238: keeps false refusals low across recent cards from the last few days', () => {
  const recentGoodCards = [
    // 1. Card #231170 (2026-12-15 00:53): FF1 Medium 2x AA default
    {
      about: 'Medium quality currently has no edge smoothing while High uses 4x; turning on 2x smooths jagged edges for a small video memory cost.',
      asks: [
        {
          question: "Should FF1's Medium quality use 2x smoothing by default?",
          options: [
            { label: 'Yes, 2x on Medium with review stills', description: 'Adds 2x smoothing on Medium (about 60 MB at 1080p, estimated) and brings stills before merging.' },
            { label: 'Keep Medium without smoothing', description: 'No change to Medium quality or video memory.' },
          ],
        },
      ],
    },
    // 2. Card #230557 (2026-12-14 21:01): Tiered default graphics quality by VRAM
    {
      about: 'The FF1 video memory study found 2 GB cards crash on High; picking the starting quality from card memory avoids crashes on first launch.',
      asks: [
        {
          question: "Should FF1 pick its default graphics quality from how much memory the player's graphics card has?",
          options: [
            { label: 'Yes, pick quality by card memory', description: 'Starts 2 GB cards on Low and 4 GB cards on Medium; saves crashes with no cost to bigger cards.' },
            { label: 'Keep the same default for everyone', description: 'Leaves all new players on the current default with no change.' },
          ],
        },
      ],
    },
    // 3. Card #230559 (2026-12-14 21:01): Out-of-memory crash tips dialog
    {
      about: 'About half of recent graphics crashes happen when a 2 GB card runs out of video memory; a short tip tells players how to lower quality.',
      asks: [
        {
          question: 'After FF1 crashes because the graphics card ran out of memory, should it show a message with tips?',
          options: [
            { label: 'Yes, show the out-of-memory tips', description: 'Shows a one-line tip on next launch; no runtime cost.' },
            { label: 'Skip the message for now', description: 'Nothing changes after a graphics crash.' },
          ],
        },
      ],
    },
    // 4. Card #229677 (2026-12-14 08:09): Two small graphics safety steps for weak cards
    {
      about: 'Half of graphics crashes happen on 2 GB cards running out of memory; these two safety caps keep weak cards under their limit.',
      asks: [
        {
          question: 'Should we add the two small graphics safety steps for weak cards?',
          options: [
            { label: 'Yes, add both safety steps', description: 'Caps texture and shadow memory on 2 GB cards; no change on 4 GB+ cards.' },
            { label: 'Skip them for now', description: 'Leaves weak cards unchanged with no new safety cap.' },
          ],
        },
      ],
    },
    // 5. Card #229987 (2026-12-14 12:43): Fence Gemini workers like Claude workers
    {
      about: 'A check on biscuit found that Gemini workers are not kept inside their own folder the way Claude workers are.',
      asks: [
        {
          question: 'Should I file a fix so Gemini workers are kept in their own folder like Claude workers?',
          options: [
            { label: 'Yes, file the fix', description: 'Opens a high-priority task to apply the same folder fence to Gemini workers.' },
            { label: 'Skip it for now', description: 'Leaves Gemini workers unchanged with no new task.' },
          ],
        },
      ],
    },
    // 6. Paired scope & sequential action false-positive guards
    {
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
    },
    {
      about: 'The m3 finished its macOS update and needs a local sign-in before workers can run graphics tests on it again.',
      asks: [
        {
          question: 'Have you rebooted the m3 and logged in?',
          options: [
            { label: 'Done: the m3 is back', description: 'Resumes graphics tests on the m3 right away.' },
            { label: 'Not today', description: 'Keeps the m3 paused until you log in.' },
          ],
        },
      ],
    },
  ];
  for (const [idx, c] of recentGoodCards.entries()) {
    assert.equal(aboutProblem(c.about), undefined, `recent card ${idx + 1} about failed`);
    assert.equal(answersProblem(c.asks), undefined, `recent card ${idx + 1} answers failed`);
    assert.equal(cardClarityProblem(c.asks, { about: c.about }), undefined, `recent card ${idx + 1} clarity failed`);
    assert.equal(cardReviewProblem(c.asks, { about: c.about }), undefined, `recent card ${idx + 1} review check false refusal`);
  }
});

test('w9238: CardCritic prompt, JSON parser, loop cap, probe skip, and fail-open behavior', async () => {
  const prompt = cardCriticPrompt({
    question: 'Do Medium shadows look fine? ![left: today, right: 2048 — compare shadow edges](</srv/fff/review/w9233/s.png>)',
    about: 'FF1 saves 24 MB; FFU costs 24 MB more (measured).',
    options: [
      { label: 'Ship both', description: 'FF1 saves 24 MB; FFU costs 24 MB more.', recommended: true },
      { label: 'Keep today', description: 'No change to shadows or memory.' },
    ],
  });
  assert.match(prompt, /Question: Do Medium shadows look fine\?/);
  assert.match(prompt, /caption: "left: today, right: 2048 — compare shadow edges"/);
  assert.deepEqual(parseCardCritic('{"ok":true}'), { ok: true });
  assert.deepEqual(parseCardCritic('{"ok":false,"reason":"Missing frame-time cost on option 1."}'), { ok: false, reason: 'Missing frame-time cost on option 1.' });
  assert.deepEqual(parseCardCritic('not json at all'), { ok: true }, 'unparseable critic reply fails open');

  const ask = { question: 'Ship smoothing and shadows?', about: 'Some context.', options: [{ label: 'Yes', description: 'Ships it.' }, { label: 'No', description: 'Holds it.' }] };
  let calls = 0;
  const refusing = new CardCritic(async () => {
    calls++;
    return '{"ok":false,"reason":"Bundles two decisions."}';
  });
  // Probe login skips the model completely
  assert.deepEqual(await refusing.review('s1', 'probe-deadbeef', ask), { ok: true });
  assert.equal(calls, 0);
  // Real user: refuses up to 2 times, then passes so an author never loops forever
  assert.deepEqual(await refusing.review('s1', 'lothsahn', ask), { ok: false, reason: 'Bundles two decisions.' });
  assert.deepEqual(await refusing.review('s1', 'lothsahn', ask), { ok: false, reason: 'Bundles two decisions.' });
  assert.deepEqual(await refusing.review('s1', 'lothsahn', ask), { ok: true });
  assert.equal(calls, 2);

  // Model error fails open
  const broken = new CardCritic(async () => {
    throw new Error('timeout');
  }, () => {});
  assert.deepEqual(await broken.review('s2', 'lothsahn', ask), { ok: true });
});

test('w9238: cardQualityStats computes click, typed, and ask-back rates', () => {
  const stats = cardQualityStats([
    { outcome: 'answered' },
    { outcome: 'answered' },
    { outcome: 'answered', typedReply: true, askedBack: 1 },
    { outcome: 'closed', askedBack: 1 },
  ]);
  assert.deepEqual(stats, {
    total: 4,
    answered: 3,
    closed: 1,
    clicked: 2,
    typed: 1,
    askedBack: 2,
    askBackRate: 0.5,
  });
});

test('w9238 (w9675): refuses status lines and pointers to questions shown elsewhere', () => {
  const w9675StatusLine = 'w9675: still open: waiting on lothsahn to answer the three questions on the card about loosening FFU\'s PR checks';
  assert.ok(pointerQuestionProblem(w9675StatusLine), 'today\'s w9675 status line must be refused');
  assert.ok(pointerQuestionProblem('See the card for the three options on loosening checks.'), '"see the card" pointer must be refused');
  assert.ok(pointerQuestionProblem('Please answer the three questions shown above.'), 'pointer to questions above must be refused');
  assert.ok(pointerQuestionProblem('Waiting on lothsahn to answer the questions in my report.'), 'status line pointer must be refused');
  assert.equal(pointerQuestionProblem('Should FFU skip the re-run after a clean merge of main?'), undefined, 'real question passes');
  assert.equal(pointerQuestionProblem('Have you rebooted the m3 and logged in?'), undefined, 'real action question passes');

  // Also enforced via cardReviewProblem (ask_person, waiting_on_person, decide_work ask).
  const badCard = [
    {
      question: w9675StatusLine,
      options: [
        { label: 'Keep every check', description: 'No checks are loosened; nothing changes.' },
        { label: 'Loosen checks', description: 'Applies the loosening options from the report.' },
      ],
    },
  ];
  assert.match(cardReviewProblem(badCard) ?? '', /status line or points to questions shown somewhere else/i);
});

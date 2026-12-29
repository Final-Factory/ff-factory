// w2969: follow-up requests a worker wrote but could not file (w2194's five dragon stages) are read from its report,
// counted, and hold its DONE until they are filed or its person closes it (shared/workState.ts unfiledFollowUpsIn, handUpsPending;
// server/ledgerRules.ts handUpProblem).
import test from 'node:test';
import assert from 'node:assert/strict';
import { handUpLive, handUpsPending, unfiledFollowUpsIn } from '../shared/workState.ts';
import { doneProblem, handUpProblem } from './ledgerRules.ts';
import { handUpText } from './orchestrators.ts';
import type { WorkHandedUp } from '../shared/types.ts';

// c68864ef's report on w2194, 20:27 UTC 2026-10-29 (the ledger keeps it clipped; this is its sentence).
const DRAGON = "PR #2774 merged: the design and the five build briefs are in specs/w2194-ancient-dragon/build-requests.md. I couldn't file the five build requests myself, because none of my tools can create a request. Each brief is written to file as it stands.\n\nDONE: w2194";

test('w2969: the w2194 report is read as five follow-ups left to file, with its sentence', () => {
  const f = unfiledFollowUpsIn(DRAGON);
  assert.ok(f);
  assert.equal(f.count, 5);
  assert.equal(f.line, "I couldn't file the five build requests myself, because none of my tools can create a request.");
});

test('w2969: other ways of saying it, and how many', () => {
  const cases: [string, number][] = [
    ['None of my tools can create a request, so the stages are listed above.', 1],
    ['I could not create the 3 stage requests.', 3],
    ["I can't file two follow-up requests: stage 4 and stage 5.", 2],
    ['I have no tool to file new requests; the four briefs are in the spec.', 4],
    ['Stage 2 is merged. I was unable to open the request for the save fix.', 1],
  ];
  for (const [text, n] of cases) assert.equal(unfiledFollowUpsIn(text)?.count, n, text);
});

test('w2969: reports that file nothing are not read as follow-ups', () => {
  for (const text of [
    'PR #811 merged and deployed. DONE: w2959',
    "I couldn't open the pull request until CI was green, so I waited.",
    'Filed the bug as w2970 with request_pair.',
    'The requests file is at server/requests.ts.',
    "w2194: still open: blocked on CI on PR #2774",
    // w2977: a description, a third person, history and quotes are not the worker saying it.
    'Workers can\'t file requests: only a person\'s orchestrator has request_work.',
    'Someone must file the request for the save fix.',
    'The 3 stage requests still need to be filed.',
    'The worker\'s line, "I couldn\'t file the five build requests myself, because none of my tools can create a request", matched no route.',
    '> I couldn\'t file the five build requests myself.',
    'It wrote \u201cI cannot create new requests\u201d and closed.',
  ]) assert.equal(unfiledFollowUpsIn(text), undefined, text);
});

// w11803: w100257's report (2026-12-28) handed up nothing; its "open" meant read, and it was counted as three to file.
test('w11803: requests that exist and could not be opened are not follow-ups', () => {
  for (const text of [
    "I couldn't open those three requests",
    "The brief points at earlier work. I couldn't open those three requests, so I read the code instead.",
    "I couldn't open the two requests above.",
    'I was unable to open the three requests the brief names.',
    'I cannot open requests w12 and w13 from here.',
    "I can't open the transcripts of these two requests.",
  ]) assert.equal(unfiledFollowUpsIn(text), undefined, text);
});

test('w11803: near misses that are follow-ups to file are still counted', () => {
  const cases: [string, number][] = [
    ["I couldn't file those three requests.", 3],
    ["I couldn't create the two requests above.", 2],
    ["I couldn't open three requests for the remaining stages.", 3],
    ["I couldn't open two requests.", 2],
    ["I couldn't open those three follow-up requests.", 3],
    ["I couldn't open those three requests, so the briefs are below.", 3],
    ["I couldn't open those three requests, because none of my tools can create a request.", 3],
    ["I couldn't open a request w12 needs.", 1],
    ["I couldn't open the two requests above. I can't file the four build requests.", 4],
  ];
  for (const [text, n] of cases) assert.equal(unfiledFollowUpsIn(text)?.count, n, text);
});

// w11811: Final Factory's w100277 (2026-12-28) was held as "3 follow-up requests to file" for its first sentence here.
test('w11811: opening a request to read it is not a follow-up', () => {
  for (const text of [
    'I could not open those three requests themselves.',
    'I could not open the three requests themselves, so I worked from the pull requests that name them.',
    'I could not open the three existing requests.',
    "I couldn't open the other two requests to read them.",
    'I could not open the two requests to see what they decided.',
    'I could not open either request, because read_work refuses them.',
    'I could not open the two requests: read_work refused both.',
    'I could not open those three requests, so I read the file instead.',
    'I could not open those three requests themselves. They were filed last week.',
    'I could not read the open requests.',
    'I could not read the file two requests name.',
    'I could not make sense of the three requests.',
  ]) assert.equal(unfiledFollowUpsIn(text), undefined, text);
});

// w11811: the two reports the detector itself held on the main portal in December 2026, both dropped as no follow-up:
// w11637 (2026-12-27 03:58 UTC) and w11690 (16:25 UTC), where "open" describes the requests.
test('w11811: the real lines of w11637 and w11690 are not follow-ups', () => {
  for (const text of [
    "I can't open these requests or their workers' histories.",
    "I can't count other open requests.",
    "I can't list all open requests.",
    "I couldn't check every open request.",
  ]) assert.equal(unfiledFollowUpsIn(text), undefined, text);
  assert.equal(unfiledFollowUpsIn("I can't open other requests.")?.count, 1);
  assert.equal(unfiledFollowUpsIn("I couldn't open all three requests.")?.count, 3);
});

test('w11811: "open" that means create, and every other verb, is still counted', () => {
  const cases: [string, number][] = [
    ["I couldn't file the five build requests myself, because none of my tools can create a request.", 5],
    ["I couldn't open the five build requests myself.", 5],
    ["I couldn't open the three requests.", 3],
    ["I couldn't open the two requests to check the save format on Windows.", 2],
    ["I couldn't open those three requests, so your orchestrator must file them.", 3],
    ["I couldn't open those three requests, so someone else has to.", 3],
    ["I couldn't open those three requests. Please file them.", 3],
    ["I couldn't open the three requests themselves; they still need to be created.", 3],
    ["I couldn't open those two requests:\n1. Port the belt fix.\n2. Port the save fix.", 2],
    ["I couldn't file the three requests themselves.", 3],
    ["I couldn't create the two requests to read them later.", 2],
  ];
  for (const [text, n] of cases) assert.equal(unfiledFollowUpsIn(text)?.count, n, text);
});

// w2977: w2969's own DONE report (2026-11-03), which describes the feature and quotes the dragon worker; it was read as
// one follow-up to file, sent Ben's orchestrator [follow-ups to file] and refused the DONE.
const W2969_REPORT = `**TL;DR:** The fix for the dragon work never starting is merged and live. A worker that can't file a follow-up request now hands it up to the requester's orchestrator with a new \`hand_up_requests\` tool, and its DONE waits until those requests are filed.

**Why the dragon work never started (from the code):**
1. **Workers can't file requests.** Only a person's orchestrator has \`request_work\` (\`server/toolManifest.ts\`).
2. **The worker's report reached nobody who could file.** \`onWorkerTurnEnd\` sends a \`[worker update]\` only for a turn the orchestrator started, and this turn came from Ben's note. The worker's line, "I couldn't file the five build requests myself, because none of my tools can create a request", also didn't match either of the two existing routes that pass a worker's ask up.
3. **The DONE closed it.** \`doneProblem\` had no check for follow-up requests that were never filed. So when the ledger cleanup asked "is it done?", the worker's DONE closed w2194 (the dragon design request).
4. **The dispatcher promised a step workers can't take.** It wrote that the worker (session c68864ef) would file the build. Its prompt never says workers can't file.

**One thing to fix:** the tool's description still says the request closes once the follow-ups are filed "or its person drops them". It's a one-line follow-up, and I haven't filed it.

Learned: final-factory-agents PR #542 (evidence-gate, \`lessons/research-the-route-before-you-say-cant.md\`, the w2969 section)

DONE: w2969`;

test('w2977: w2969\'s own report, describing the feature and quoting the dragon worker, hands up nothing', () => {
  assert.equal(unfiledFollowUpsIn(W2969_REPORT), undefined);
});

test('w2969: a hand-up holds its DONE until each follow-up is filed', () => {
  const h: WorkHandedUp = { worker: 'c68864ef', at: '2026-10-29T20:27:00.000Z', count: 5, items: [], to: ['ben'], filed: [] };
  const w = { handedUp: h, prs: [], requesters: [] };
  assert.equal(handUpsPending(w), 5);
  assert.match(handUpProblem(w) ?? '', /^5 of the 5 follow-up requests handed up for it are not filed yet/);
  assert.match(doneProblem(w as never, 'DONE: w2194') ?? '', /follow-up requests handed up/);
  h.filed.push('w2962', 'w2963', 'w2964', 'w2965');
  assert.match(handUpProblem(w) ?? '', /^1 of the 5 follow-up requests handed up for it is not filed yet/);
  h.filed.push('w2966');
  assert.equal(handUpProblem(w), undefined);
  assert.equal(handUpsPending({}), 0);
});

test('w2969: the [follow-ups to file] message carries the line, the report and the person’s newest note, and says how to file', () => {
  const text = handUpText(
    { id: 'w2194', title: 'Ancient Dragon design', notes: [{ at: '2026-10-28T09:50:00.000Z', by: 'Ben', text: 'Build it in the five stages as designed, numbers tuned in stage 5' }] },
    'c68864ef', 'Ben', { count: 5, items: [], line: "I couldn't file the five build requests myself" }, DRAGON,
  );
  assert.match(text, /^\[follow-ups to file\] w2194 "Ancient Dragon design"\nIts worker c68864ef wrote 5 follow-up requests to file/);
  assert.match(text, /Ben's newest note on w2194 \(2026-10-28 09:50 UTC\): "Build it in the five stages as designed/);
  assert.match(text, /request_work, follow_up_of "w2194" and related_ids \["w2194"\]/);
  assert.match(text, /If Ben already decided against them, or they are outdated, drop them: file_follow_ups request "w2194" drop true, reason quoting Ben.s words/);
});

test('w5577, w6581: an unfiled hand-up is its orchestrator’s backlog, Working, until 12 h, then its person’s card to file or drop (Waiting on input), and nothing is pending once dropped', () => {
  const h: WorkHandedUp = { worker: 'c68864ef', at: '2026-11-15T00:00:00.000Z', count: 2, items: [], to: ['ben'], filed: [] };
  const ben = { userId: 'ben', displayName: 'Ben' };
  const w = { handedUp: h, requestedBy: ben, requesters: [ben] };
  const live = handUpLive(w as never, Date.parse('2026-11-15T03:00:00.000Z'))!;
  assert.equal(live.state, 'working', 'the orchestrator has it: not Waiting on input on Ben (w6581)');
  assert.match(live.why, /Ben's orchestrator has them to file or drop/);
  assert.deepEqual(live.waitsOn, ["Ben's orchestrator"]);
  assert.equal(live.backlog, true);
  assert.equal(live.orchestrator, true);
  assert.match(live.why, /left unfiled, they become a card for Ben to file or drop at 12:00 UTC/);
  assert.doesNotMatch(live.why, /files them itself/);
  h.card = '2026-11-15T12:00:00.000Z';
  const card = handUpLive(w as never, Date.parse('2026-11-15T13:00:00.000Z'))!;
  assert.equal(card.state, 'waiting');
  assert.deepEqual(card.waitsOn, ['Ben']);
  assert.equal(card.handUpCard, true);
  assert.ok(!card.backlog && !card.orchestrator);
  assert.match(card.why, /Ben files them or drops them$/);
  h.dropped = { at: '2026-11-15T14:00:00.000Z', by: 'Ben' };
  assert.equal(handUpsPending(w), 0);
  assert.equal(handUpLive(w as never, Date.parse('2026-11-15T15:00:00.000Z')), undefined);
});

test('w6581: items its orchestrator dropped one by one count as settled', () => {
  const h: WorkHandedUp = { worker: 'c68864ef', at: '2026-11-15T00:00:00.000Z', count: 3, items: [], to: ['ben'], filed: ['w9'] };
  assert.equal(handUpsPending({ handedUp: h }), 2);
  h.droppedItems = [{ n: 2, at: '2026-11-15T01:00:00.000Z', by: "Ben's orchestrator", why: 'Ben: "not needed"' }];
  assert.equal(handUpsPending({ handedUp: h }), 1);
  h.droppedItems.push({ n: 3, at: '2026-11-15T01:00:00.000Z', by: "Ben's orchestrator", why: 'Ben: "not needed"' });
  assert.equal(handUpsPending({ handedUp: h }), 0);
});

test('w4352: a hand-up FF Factory filed before w5577 (autoFiled) still reads as settled', () => {
  const ben = { userId: 'ben', displayName: 'Ben' };
  const h: WorkHandedUp = { worker: 'c68864ef', at: '2026-11-15T00:00:00.000Z', count: 2, items: [], to: ['ben'], filed: ['w9'], autoFiled: { at: '2026-11-15T12:00:00.000Z', filed: ['w9'], dropped: [{ title: 'x', by: 'w3', why: 'similar' }] } };
  assert.equal(handUpsPending({ handedUp: h }), 0);
  assert.equal(handUpLive({ handedUp: h, requestedBy: ben, requesters: [ben] } as never, Date.parse('2026-11-15T13:00:00.000Z')), undefined);
});

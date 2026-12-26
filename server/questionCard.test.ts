import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerMessage, answersText, cardMedia, cardParts, cardQuestions, checkAsks, clicked, clickedOn, legacySteps, MAX_ASKS, namesForPaths, ownerAnswerMessage, partCardId, partTestId, plainQuestion } from '../shared/questionCard.ts';
import { asksANoteAnswers, summaryBrief, summaryText, waitSummary } from '../shared/waitSummary.ts';
import type { WorkItem, WorkNeedsYou } from '../shared/types.ts';

// w1597, Ben: "just ask the question clearly, give me the option selections and thats it".

const two = [{ label: 'Put it in', description: '', recommended: true }, { label: 'Leave it out', description: '' }];

test('checkAsks: one plain question per decision with 2 to 4 answers, the recommended one first', () => {
  const ok = checkAsks([{ question: 'Should the vision speed-up go in?', options: [{ label: 'Leave it out' }, { label: 'Put it in', description: 'Already live on development.', recommended: true }] }]);
  assert.ok('asks' in ok);
  assert.deepEqual(ok.asks[0].options.map((o) => o.label), ['Put it in', 'Leave it out']);
  assert.equal(ok.asks[0].options[1].description, '', 'a missing description is empty');
  assert.match((checkAsks([]) as { problem: string }).problem, /at least one question/);
  assert.match((checkAsks(undefined) as { problem: string }).problem, /at least one question/);
  assert.match((checkAsks(Array.from({ length: MAX_ASKS + 1 }, () => ({ question: 'Go?', options: two }))) as { problem: string }).problem, /at most 6/);
  assert.match((checkAsks([{ question: 'Go?', options: [{ label: 'Yes' }] }]) as { problem: string }).problem, /options: 2 to 4/);
  assert.match((checkAsks([{ question: 'x'.repeat(301), options: two }]) as { problem: string }).problem, /at most 300 characters/);
  assert.match((checkAsks([{ question: 'Go?', options: two }, { question: 'And?', options: [{ label: 'A', recommended: true }, { label: 'B', recommended: true }] }]) as { problem: string }).problem, /^question 2: mark ONE option recommended/);
});

test('checkAsks: no file paths, pull request lists or worker ids in a question or an answer; a still goes in as media', () => {
  const problem = (question: string, options: unknown[] = two) => (checkAsks([{ question, options }]) as { problem?: string }).problem;
  assert.match(problem('Decide from /srv/fff/review/w1588/REPORT.md: go-live?')!, /no file paths/);
  assert.match(problem('Include the knn chain (#1873, #1880, #1909)?')!, /no lists of pull requests/);
  assert.match(problem('Did worker dafd0fe0 get it right?')!, /no worker or session ids/);
  assert.match(problem('Go live?', [{ label: 'Yes, with #1873 and #1909' }, { label: 'No' }])!, /question, answer 1: no lists of pull requests/);
  assert.equal(problem('Merge #1924 now?'), undefined, 'one pull request named is fine');
  assert.equal(problem('Which shield look? ![look A](</srv/fff/review/w1475/a.png>)'), undefined, 'a still as media is fine');
});

test("plainQuestion: a free-text question cleaned for the card: no paths, no PR brackets, no worker ids (w1588's real words)", () => {
  const w1588 =
    "Decide from /srv/fff/review/w1588/REPORT.md: the go-live moment for 0.50.0.111 on default (Steam event?), the knn vision speed-up chain (#1873–#1909, #1997 optional), the transform chain, #1917's upgrade step version, the Ancient Portal burst regression, and #1919 / #1969+#1996.";
  const q = plainQuestion(w1588);
  assert.doesNotMatch(q, /\/srv|REPORT\.md|#1873|#1997/);
  assert.match(q, /^Decide the go-live moment for 0\.50\.0\.111 on default \(Steam event\?\), the knn vision speed-up chain, the transform chain/);
  assert.equal(plainQuestion('Ask worker dafd0fe0 about ![a](</srv/x/a.png>) it'), 'Ask its worker about it');
});

test('namesForPaths: paths in Details are file names; a Markdown still keeps its target', () => {
  assert.equal(namesForPaths('See /srv/fff/review/w1588/REPORT.md: the list'), 'See `REPORT.md`: the list');
  assert.equal(namesForPaths('![main](</srv/fff/review/w1/main.png>) and `C:\\work\\b.png`.'), '![main](</srv/fff/review/w1/main.png>) and `b.png`.');
  // A folder is its last name, a <placeholder> in it is not one (w1588's brief: "a short report in /srv/fff/review/<request id>/").
  assert.equal(namesForPaths('a short report in /srv/fff/review/<request id>/ and in your message'), 'a short report in `review/` and in your message');
});

test('cardQuestions: the questions given, else the worker’s own words cleaned (the dispatcher’s restatement is Details)', () => {
  const asks = [{ question: 'Go live now?', options: two }];
  const r = (extra: Partial<WorkNeedsYou> = {}): WorkNeedsYou => ({ key: 'k', kind: 'declared', question: 'Decide from /srv/x/REPORT.md: A, B and C', who: ['Ben'], to: ['ben'], at: '', worker: 'abcd1234', previews: [], prs: [], ...extra });
  assert.deepEqual(cardQuestions({ needsYou: r({ asks }) }).asks, asks);
  assert.deepEqual(cardQuestions({ needsYou: r(), question: { text: 'Waiting on Ben: his 6 decisions', at: '' } }), { asks: [], index: [], text: 'Decide A, B and C', worker: 'abcd1234' });
  assert.deepEqual(cardQuestions({ question: { text: 'Keep it?', at: '', asks } }).asks, asks, "the dispatcher's own questions");
  assert.equal(cardQuestions({ flag: { kind: 'design', text: 'Per output or per splitter?', at: '', for: [] } }).text, 'Per output or per splitter?');
  assert.equal(cardQuestions({ needsYou: r({ asks, answered: { by: 'Ben', at: '' } }), question: { text: 'Next one?', at: '' } }).text, 'Next one?', 'an answered wait asks nothing');
});

test('a click and typed words send the same message to the orchestrator (the update_work note path)', () => {
  const w = { id: 'w9', title: 'Pre-1.0 picks', needsYou: undefined, question: { text: 'Keep the old order?', at: '' }, flag: undefined } as Pick<WorkItem, 'id' | 'title' | 'question' | 'flag' | 'needsYou'>;
  const asks = [{ question: 'Keep the old order?', options: [{ label: 'Keep the old order', description: '' }, { label: 'Newest save first', description: '' }] }];
  // One question: the label clicked is the answer's words, as if typed.
  assert.equal(answerMessage(w, answersText(asks, ['Keep the old order'])), answerMessage(w, 'Keep the old order'));
  assert.equal(answerMessage(w, 'Keep it'), 'Answer on w9 (Pre-1.0 picks). It asked: “Keep the old order?”\n\nKeep it\n\nPlease put this on w9 as my answer (update_work note).');
  // Several: each question with its answer, numbered, in one message.
  const six = [asks[0], { question: 'Go live now? ![s](</srv/a.png>)', options: asks[0].options }];
  assert.equal(answersText(six, ['Keep the old order', 'Not yet']), '1. Keep the old order?\n   Keep the old order\n2. Go live now?\n   Not yet');
});

test('cardMedia: the question’s own stills first, then the review files a wait names; images and clips only', () => {
  const ask = { question: 'Which? ![look A](</srv/r/a.png>)', options: [] };
  assert.deepEqual(cardMedia(ask, ['/srv/r/b.mp4', '/srv/r/REPORT.md', '/srv/r/*.png', '/srv/r/a.png']), [
    { url: '/srv/r/a.png', alt: 'look A' },
    { url: '/srv/r/b.mp4', alt: 'b.mp4' },
  ]);
});

test('legacySteps: a free-text list of decisions is asked one decision at a time, each answered in words', () => {
  const steps = legacySteps(plainQuestion("Decide from /srv/fff/review/w1588/REPORT.md: the go-live moment for 0.50.0.111 on default (Steam event?), the knn vision speed-up chain (#1873–#1909, #1997 optional), the transform chain, #1917's upgrade step version, the Ancient Portal burst regression, and #1919 / #1969+#1996."));
  assert.deepEqual(steps?.map((a) => a.question), [
    'Decide: the go-live moment for 0.50.0.111 on default (Steam event?)',
    'Decide: the knn vision speed-up chain',
    'Decide: the transform chain',
    "Decide: #1917's upgrade step version",
    'Decide: the Ancient Portal burst regression',
    'Decide: #1919 / #1969+#1996',
  ]);
  assert.ok(steps!.every((a) => a.options.length === 0));
  assert.equal(legacySteps('Should the save menu keep its old order, or show the newest first?'), undefined, 'a question that is no list stays one');
});

test('w1869: checkAsks shortens an answer over 90 characters, keeps the full text in its description and returns a warning naming the question', () => {
  const label = 'Put the vision speed-up in now, on development first, and let the nightly run twice before it goes to master';
  const one = checkAsks([{ question: 'Should it go in?', options: [{ label }, { label: 'Leave it out' }] }]);
  assert.ok('asks' in one);
  if ('asks' in one) {
    assert.ok(one.asks[0].options[0].label.length <= 90 && one.asks[0].options[0].label.endsWith('…'));
    assert.equal(one.asks[0].options[0].description, label);
    assert.deepEqual(one.warnings, [`label 1 was ${label.length} chars, shortened to ${one.asks[0].options[0].label.length}; the full text is in its description`]);
  }
  const two = checkAsks([{ question: 'One?', options: [{ label: 'A' }, { label: 'B' }] }, { question: 'Two?', options: [{ label: 'A' }, { label }] }]);
  assert.ok('asks' in two && two.warnings[0].startsWith('question 2: label 2 was '), JSON.stringify(two));
});

test('w6925: cardParts, the part card ids, and an answer from one question\'s card that names its number', () => {
  const opts = [{ label: 'Yes', description: '' }, { label: 'No', description: '' }];
  const asks = [{ question: 'Frame look?', options: opts }, { question: 'Strip on top?', options: opts }];
  const nr = (o: Partial<WorkNeedsYou> = {}): WorkNeedsYou => ({ key: 'k', kind: 'declared', question: 'Pick', who: ['Ben'], to: ['ben'], at: '', worker: 'wk', previews: [], prs: [], asks, ...o });
  const w = { id: 'w9', title: 'Frames', needsYou: nr(), question: undefined, flag: undefined } as Pick<WorkItem, 'id' | 'title' | 'question' | 'flag' | 'needsYou'>;
  assert.deepEqual(cardParts(w), [{ index: 0, of: 2 }, { index: 1, of: 2 }]);
  assert.deepEqual(cardParts({ ...w, needsYou: nr({ answeredAsks: [0] }) }), [{ index: 1, of: 2 }], 'the answered one is no card');
  assert.deepEqual(cardParts({ ...w, needsYou: nr({ asks: [asks[0]] }) }), [], 'one question: one card, as before');
  assert.deepEqual(cardParts({ ...w, needsYou: undefined, question: { text: 'Which?', at: '', asks } }), [{ index: 0, of: 2 }, { index: 1, of: 2 }], "the dispatcher's own questions too");
  assert.equal(partCardId('w9', { index: 1, of: 2 }), 'wait.w9.q2');
  assert.equal(partCardId('w9'), 'wait.w9');
  assert.equal(partTestId('w9', { index: 0, of: 2 }, true), 'wait-w9');
  assert.equal(partTestId('w9', { index: 1, of: 2 }, false), 'wait-w9-q2');
  const msg = answerMessage(w, 'Yes', { index: 1, of: 2 });
  assert.match(msg, /^Answer on w9 \(Frames\) to question 2 of 2\. It asked: “Strip on top\?”\n\nYes\n\n/);
  assert.match(msg, /update_work note, answers_question 2/);
  assert.match(ownerAnswerMessage(w, 'No', ['Lothsahn'], [], { index: 0, of: 2 }), /question 1 of 2[\s\S]*answers_question 1/);
});

test('w6925: asksANoteAnswers: the question named, never one already answered; else the answers quoted; else the whole wait', () => {
  const opts = [{ label: 'Yes' }, { label: 'No' }];
  const long = [{ label: 'Keep frames see-through' }, { label: 'Solid frames always' }];
  const r = { asks: [{ question: 'A?', options: opts }, { question: 'B?', options: long }, { question: 'C?', options: opts }] } as Parameters<typeof asksANoteAnswers>[0];
  assert.deepEqual(asksANoteAnswers(r, 'Yes', 3), { hit: [2], open: [0, 1, 2], left: [0, 1] }, 'a short Yes names its question');
  assert.deepEqual(asksANoteAnswers({ ...r, answeredAsks: [2] }, 'No', 3), { hit: [], open: [0, 1], left: [0, 1] }, 'already answered: nothing');
  assert.deepEqual(asksANoteAnswers(r, 'Keep frames see-through please').hit, [1], 'the label quoted (w1868)');
  assert.deepEqual(asksANoteAnswers(r, 'Yes').hit, [0, 1, 2], 'a short Yes with no number answers the whole wait, as before');
});

test('w9197: asksANoteAnswers("all") answers every remaining question even when a note quotes one option, and waitSummary keeps original question numbers stable', () => {
  const opts = (a: string, b: string) => [{ label: a, description: '' }, { label: b, description: '' }];
  const asks = [
    { question: 'First pick?', options: opts('Use the blue shader', 'Use the red shader') },
    { question: 'Second pick?', options: opts('Keep frames see-through', 'Solid frames always') },
    { question: 'Third pick?', options: opts('Ship on Monday', 'Wait until Friday') },
    { question: 'Fourth pick?', options: opts('Enable logs', 'Disable logs') },
  ];
  const r = {
    key: 'k',
    kind: 'declared' as const,
    question: 'Four picks',
    who: ['Lothsahn'],
    to: ['lothsahn'],
    at: '2026-12-14T10:00:00Z',
    worker: 'wk123456',
    previews: [],
    prs: [],
    asks,
    answeredAsks: [0],
  };
  // Without "all", quoting option labels of questions 2 and 4 matches only [1, 3] and leaves question 3 (index 2) open.
  assert.deepEqual(asksANoteAnswers(r, 'Keep frames see-through, ship Monday, enable logs').hit, [1, 3]);
  // With "all", every remaining open question (2, 3, 4 -> indices 1, 2, 3) is answered at once.
  assert.deepEqual(asksANoteAnswers(r, 'Keep frames see-through, ship Monday, enable logs', 'all'), { hit: [1, 2, 3], open: [1, 2, 3], left: [] });

  // waitSummary / summaryText / summaryBrief keep original 1-based numbers (2 of 4, 3 of 4, 4 of 4) instead of renumbering to 1 of 3.
  const w = { id: 'w8878', title: 'Four picks', brief: 'Pick four things.', needsYou: r, log: [] } as unknown as WorkItem;
  const s = waitSummary({ w, live: { state: 'waiting', why: 'waiting on Lothsahn', worker: 'wk123456' }, ask: 'answer', on: ['Lothsahn'], since: '2026-12-14T10:00:00Z', text: 'Four picks' });
  assert.deepEqual(s.askNumbers, [2, 3, 4]);
  assert.equal(s.asksTotal, 4);
  const full = summaryText(s, Date.parse('2026-12-14T11:00:00Z'));
  const brief = summaryBrief(s, Date.parse('2026-12-14T11:00:00Z'));
  for (const out of [full, brief]) {
    assert.match(out, /Question 2 of 4: Second pick\?/);
    assert.match(out, /Question 3 of 4: Third pick\?/);
    assert.match(out, /Question 4 of 4: Fourth pick\?/);
    assert.doesNotMatch(out, /Question 1 of 3/);
  }
  // Even when only 1 of 4 remains, it keeps "Question 4 of 4".
  const lastOne = waitSummary({ w: { ...w, needsYou: { ...r, answeredAsks: [0, 1, 2] } } as unknown as WorkItem, live: { state: 'waiting', why: 'waiting on Lothsahn', worker: 'wk123456' }, ask: 'answer', on: ['Lothsahn'], since: '2026-12-14T10:00:00Z', text: 'Four picks' });
  assert.match(summaryText(lastOne, Date.parse('2026-12-14T11:00:00Z')), /Question 4 of 4: Fourth pick\?/);
});

test('w11569: the answer in a click message is read without the question it quotes', () => {
  const w = { id: 'w7', title: 'Belts', question: { text: 'Delete the old belts?', at: '2026-12-14T10:00:00Z' } } as unknown as WorkItem;
  assert.deepEqual(clicked(answerMessage(w, 'Keep them.\n\nAll of them.')), { id: 'w7', asked: 'Delete the old belts?', answer: 'Keep them.\n\nAll of them.' });
  assert.equal(clicked(ownerAnswerMessage(w, 'Keep them.', ['Ben']))?.answer, 'Keep them.');
  assert.equal(clicked('Please put this on w7 as my answer: keep them'), undefined);
  assert.equal(clickedOn('Delete the old belts?', w), true);
  assert.equal(clickedOn('Delete the old saves?', w), false);
});

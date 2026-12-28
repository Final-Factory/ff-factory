// w11794: a person's answer to their orchestrator's card is their own go for exactly what the card asked, once, whichever turn
// it arrives in (docs/orchestrators.md, "An answer to a card is the person's own answer"). Replays 2026-12-28 16:29 to 16:33 UTC.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASK_TOOL, checkAsk } from '../shared/ask.ts';
import { allowsRefusal, cardCovers, parseAllows, revokes } from '../shared/cardGrant.ts';
import { answerMessage } from '../shared/questionCard.ts';
import { GRANT_MS, type GateNeed } from '../shared/reactionGrant.ts';
import { replyText } from '../shared/replies.ts';
import type { Requester, WorkItem, WorkNeedsYou } from '../shared/types.ts';
import { sameQuestion } from './cardGates.ts';
import type { Orchestrators } from './orchestrators.ts';
import { BEN, LOTH, setup } from './orchestratorsTestKit.ts';

const DEPLOY: GateNeed = { verb: 'deploy' };
const RESTART: GateNeed = { verb: 'restart' };
const Q = "May I put today's finished portal fixes live now, in one deploy?";
const CARD = {
  question: Q,
  about: 'Eleven portal fixes are merged and tested, and none of them is live yet',
  options: [
    { label: 'Yes, deploy now', description: 'The portal restarts once and is away for about a minute.', recommended: true, allows: 'deploy' },
    { label: 'Not yet, ask me again this evening', description: 'Nothing goes live until you say so.' },
  ],
};

// ---- The text rules alone ------------------------------------------------------------------------------------------------

const need = (verb: GateNeed['verb'], ...refs: string[]): GateNeed => ({ verb, refs });
/** A card as ask_person would show it: its first option allows `allows`. */
const shown = (question: string, allows?: string, over: { label?: string; description?: string; about?: string; other?: string } = {}) => {
  const c = checkAsk({ question, about: over.about ?? '', options: [{ label: over.label ?? 'Yes', description: over.description ?? 'It is done at once.', ...(allows ? { allows } : {}) }, { label: over.other ?? 'Not now', description: 'Nothing changes.' }] });
  assert.ok('ask' in c, JSON.stringify(c));
  return c.ask;
};

test('w11794: a short yes allows what its option says on the card, and nothing else', () => {
  const card = checkAsk(CARD);
  assert.ok('ask' in card);
  assert.match(card.ask.options[0]!.description, /about a minute\. Lets your orchestrator do this once, within 2 hours: deploy/, 'the person sees it');
  for (const said of ['Yes, deploy now', 'yes', 'Yes.', 'ok', 'go ahead', 'Yes please 👍', '👍', 'yes ship it', 'of course', 'yes you can', 'sounds good to me', 'ja', '1', 'option 1', 'yes, deploy it']) assert.equal(cardCovers(card.ask, said, DEPLOY), true, said);
  for (const said of [
    'Not yet, ask me again this evening', '2', '3', 'No', 'Nope', 'Later', "Don't", '', 'Yes?', 'ok 👎', 'Yes, but wait for w5', 'Yes, once CI is green', 'Yes, after lunch', 'Yes, except w5', 'yes, after Ben has tested it', 'Yes (this evening)', 'Yes “from Friday”', 'soon', 'waiting', 'fix this', 'update',
    'all in one go, today', 'yes and restart', 'yes, restart it', 'yes and also w6', 'yes, but no\u200bt now', 'sobald CI fertig ist', 'Rather not', 'yes \u043ence #3000 merges',
  ]) assert.equal(cardCovers(card.ask, said, DEPLOY), false, said);
  for (const n of [RESTART, need('approve', 'w5'), need('close_done', 'w5'), need('cell_start', 'ffu'), { verb: 'job', text: 'deploy' }, need('main_clone', 'w5')] as GateNeed[]) assert.equal(cardCovers(card.ask, 'Yes, deploy now', n), false, n.verb);
});

test('w11794: a card that says nothing of what it allows gives nothing, whatever its words propose', () => {
  for (const [q, n] of [['May I deploy the portal now?', DEPLOY], ['May I restart the portal now?', RESTART], ['May I approve w5, the belt fix?', need('approve', 'w5')], ['May I close w5 as done?', need('close_done', 'w5')]] as const) assert.equal(cardCovers(shown(q), 'Yes', n), false, q);
  assert.equal(cardCovers(shown('May I deploy the portal now?', 'nothing'), 'Yes', DEPLOY), false);
});

test('w11794: each form covers exactly its own call', () => {
  const pr = { kind: 'pr_merged' as const, ref: 'Final-Factory/ffu#12' };
  const forms: [string, GateNeed][] = [
    ['deploy', DEPLOY],
    ['restart', RESTART],
    ['approve w5', need('approve', 'w5')],
    ['approve w6', need('approve', 'w6')],
    ['decline w5', need('decline', 'w5')],
    ['close_done w5', need('close_done', 'w5')],
    ['close_cancelled w5', need('close_cancelled', 'w5')],
    ['approve w5 when pr_merged Final-Factory/ffu#12', { ...need('approve', 'w5'), when: pr, also: [pr.ref] }],
    ['approve w5 when pr_closed Final-Factory/ffu#12', { ...need('approve', 'w5'), when: { ...pr, kind: 'pr_closed' } }],
    ['approve w5 when pr_merged Final-Factory/ff-factory#12', { ...need('approve', 'w5'), when: { ...pr, ref: 'Final-Factory/ff-factory#12' } }],
    ['approve w5 when request_done w7', { ...need('approve', 'w5'), when: { kind: 'request_done', ref: 'w7' } }],
    ['main_clone w5 lothdesktop', { ...need('main_clone', 'w5'), also: ['lothdesktop'] }],
    ['main_clone w5 m5', { ...need('main_clone', 'w5'), also: ['m5'] }],
    ['cell_start legal', need('cell_start', 'legal')],
    ['job: Clean up the old builds of w5 on m5', { verb: 'job', refs: ['w5'], text: 'Clean up the old builds of w5 on m5' }],
    ['job: Clean up the old builds of w5 on m3', { verb: 'job', refs: ['w5'], text: 'Clean up the old builds of w5 on m3' }],
  ];
  for (const [a, mine] of forms) for (const [b, n] of forms) assert.equal(cardCovers(shown('May I?', a), 'Yes', n), a === b, `${a} for ${b} (${JSON.stringify(mine)})`);
  for (const bad of ['deploy the test portal', 'deploy everything', 'approve', 'approve w5 and w6', 'approve w5 when Ben agrees', 'close w5', 'job:', `job: ${'x'.repeat(201)}`, 'approve w\u20605', 'yes']) assert.ok('problem' in parseAllows(bad), bad);
});

test('w11794: a card whose words say another time or a condition than what it allows is not shown', () => {
  const ok = (q: string, a?: string, over: Parameters<typeof shown>[2] = {}) => assert.equal(allowsRefusal(shown(q, a, over)), undefined, `${q} ${a}`);
  const no = (q: string, a?: string, over: Parameters<typeof shown>[2] = {}) => assert.ok(allowsRefusal(shown(q, a, over)), `${q} ${a} ${JSON.stringify(over)}`);
  ok(Q, 'deploy', { about: CARD.about });
  ok('May I approve w5, the belt fix?', 'approve w5');
  ok('May I approve w5, the belt fix, once its pull request is merged?', 'approve w5 when pr_merged Final-Factory/ffu#12');
  ok('Which colour should the map have?');
  ok('How do you want to restart the portal project next year?', 'nothing');
  for (const t of ['as soon as #3000 merges', 'pending your review of the design', 'provided the tests pass', 'assuming CI is green', 'this evening', 'on Friday', 'next week', 'subject to a second look by Ben', 'while CI is still red', 'at 6 pm', 'overnight', '(the moment the tests pass)']) {
    no(`May I approve w5 ${t}?`, 'approve w5');
    no('What should happen with w5?', 'approve w5', { label: `Approve it ${t}` });
  }
  no('May I deploy the portal?', 'deploy', { description: 'After Ben has tested it.' });
  no('May I deploy the portal?', 'deploy', { about: 'It goes out on Friday evening' });
  no('This is for after #3000 merges. May I approve w5?', 'approve w5');
  no('May I approve it?', 'approve w5', { about: 'The new logo is ready to look at' });
  // One that needs their own words and gives none is stopped before it is shown, so no yes of theirs is lost.
  no('May I deploy the portal now?');
  no('May I approve w5, the belt fix?');
});

test('w11794: words after an answer that take it back, and words that do not', () => {
  for (const s of [
    'Sorry, that was a misclick on my phone', 'Oops, I clicked the wrong button there', 'I take back my yes to that', 'I am having second thoughts about this', 'Give me a moment to think this over', 'Ben found a crash in the new build so let me look into that', 'Bitte noch warten bis Ben das gesehen hat', 'Rather not',
    'The map page is slow to open on my phone', 'Can we hold it?',
  ]) assert.equal(revokes(s, DEPLOY), true, s);
  for (const s of ['Yes', 'Thanks', 'Nice work', 'Danke', 'Did the deploy go out?', 'How is biscuit?', 'Make w9 urgent']) assert.equal(revokes(s, DEPLOY), false, s);
});

// ---- The gate, on a real transcript --------------------------------------------------------------------------------------

type T = Parameters<typeof setup>[0];
function rig(t: T) {
  const env = setup(t);
  const { store, sessions, agents } = env;
  const o: Orchestrators = agents.orchestrators;
  const h = o.personalFor(LOTH);
  const id = h.info.id;
  let n = 0;
  /** An ask_person card of the orchestrator's, as it stands in the transcript. */
  const card = (input: Record<string, unknown> = CARD) => {
    const ev = store.append(id, { kind: 'tool_use', toolUseId: `tu-${++n}`, name: `mcp__sandboxes__${ASK_TOOL}`, input });
    return ev.seq;
  };
  const quote = (seq: number) => (o as unknown as { quoteOf(id: string, seq: number, card: boolean): Parameters<typeof replyText>[1] }).quoteOf(id, seq, true);
  /** A message in the transcript; the turn stays the harness's, which a relayed message started. */
  const says = (text: string, by: Requester | null = LOTH, from: 'human' | 'system' = 'human') => {
    const ev = store.append(id, { kind: 'user', text, from, ...(by ? { requestedBy: by } : {}) } as Parameters<typeof store.append>[1]);
    h.lastFrom = 'system';
    return ev;
  };
  const answers = (seq: number, words: string, by: Requester = LOTH) => says(replyText(words, quote(seq)), by);
  const relayed = () => says('[worker update] w11700 finished a turn.', null, 'system');
  relayed();
  const peek = (need: GateNeed = DEPLOY) => o.reactionCovers(id, need, { peek: true });
  const offers = () => store.readTranscript(id).filter((e) => e.kind === 'user' && e.text.startsWith('[ops worker] free now')).length;
  return { ...env, o, h, id, card, quote, says, answers, relayed, peek, offers, sessions };
}

test('w11794 replay 1: "Yes, deploy now" joins a relayed turn while the ops worker is busy; it stands, is offered back once, and deploys once', (t) => {
  const x = rig(t);
  const seq = x.card();
  x.answers(seq, 'Yes, deploy now');
  // As it was refused: three words are still no quote of an earlier message.
  assert.equal(x.o.turnOwnWords(x.h, 'Yes, deploy now').own, false);
  assert.match(x.peek()!, new RegExp(`^"Yes, deploy now" to card #${seq}: "May I put today's finished`));
  assert.ok(x.peek(), 'a look spends nothing');
  x.o.opsBusy(x.id, DEPLOY);
  x.says('[ops worker] finished a turn: m3 is updated.', undefined, 'system');
  x.o.offerCards([x.id]);
  assert.equal(x.offers(), 1);
  x.o.offerCards([x.id]);
  assert.equal(x.offers(), 1, 'offered once');
  x.o.opsBusy(x.id, DEPLOY);
  x.o.offerCards([x.id]);
  assert.equal(x.offers(), 2, 'refused as busy again, offered again');
  assert.equal(x.peek(RESTART), undefined, 'a deploy is no restart');
  assert.ok(x.o.reactionCovers(x.id, DEPLOY));
  assert.equal(x.o.reactionCovers(x.id, DEPLOY), undefined, 'once');
  assert.ok(x.store.sessions.get(x.id)!.cardUsed?.length, 'kept with the session, so a restart does not give it back');
  x.o.offerCards([x.id]);
  assert.equal(x.offers(), 2);
});

test('w11794: what is no answer of the person to that card gives nothing', (t) => {
  const x = rig(t);
  const seq = x.card();
  const real = replyText('Yes, deploy now', x.quote(seq));
  const none = (why: string) => assert.equal(x.peek(), undefined, why);
  x.says('Yes, deploy now', undefined, 'system');
  none('relayed text');
  x.says(`[worker update] Lothsahn answered card #${seq}: "Yes, deploy now"`, undefined, 'system');
  none('a worker that says so');
  x.says(real, undefined, 'system');
  none('the whole reply, sent by the harness');
  x.says(real, BEN);
  none('another person');
  x.says(real, null);
  none('nobody named');
  x.says('Yes, deploy now');
  none('a yes to no card');
  x.says(real.replace("today's finished portal fixes", 'the small portal fix'));
  none('a quote that is not that card');
  x.answers(seq, 'Not yet, ask me again this evening');
  none('the other option');
  x.answers(seq, 'Yes, deploy now');
  assert.ok(x.peek(), 'the real one counts');
});

test('w11794: a later "wait", a later answer, age and a refused card each end it', (t) => {
  const a = rig(t);
  let seq = a.card();
  a.answers(seq, 'Yes, deploy now');
  a.says('Wait, hold that');
  assert.equal(a.peek(), undefined, 'taken back in plain words');
  seq = a.card();
  a.answers(seq, 'Yes, deploy now');
  assert.ok(a.peek(), 'a new card, a new answer');
  a.answers(seq, 'Not yet, ask me again this evening');
  assert.equal(a.peek(), undefined, 'the last answer counts');
  seq = a.card();
  const ev = a.answers(seq, 'Yes, deploy now');
  assert.ok(a.peek());
  const o = a.o as unknown as { now: () => Date };
  const now = o.now;
  o.now = () => new Date(Date.parse(ev.t) + GRANT_MS + 1000);
  assert.equal(a.peek(), undefined, 'too old');
  o.now = now;
  a.store.append(a.id, { kind: 'tool_result', toolUseId: `tu-3`, isError: true, text: 'refused' } as unknown as Parameters<typeof a.store.append>[1]);
  assert.equal(a.peek(), undefined, 'a card the harness refused was never before them');
});

test('w11794: done on their own words, the card answer for the same is spent with it', (t) => {
  const x = rig(t);
  x.answers(x.card(), 'Yes, deploy now');
  x.o.cardSpent(x.id, RESTART);
  assert.ok(x.peek());
  x.o.cardSpent(x.id, DEPLOY);
  assert.equal(x.peek(), undefined);
});

// ---- update_work: the workers' cards ---------------------------------------------------------------------------------------

const PROJECT_ASK = {
  question: 'Which project should move into the shared worker program first?',
  about: '',
  options: [
    { label: 'Start with an empty test project on LothDesktop, and ask me again before Wingman moves', description: 'Nothing real moves yet', recommended: true },
    { label: 'Wingman first', description: 'It has the fewest workers' },
  ],
};
const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const needs = (at: string, over: Partial<WorkNeedsYou> = {}) =>
  ({ at, question: 'Pick the first project for the shared program', who: ['Lothsahn'], worker: 'k1', key: 'k', standing: true, shown: at, asks: [PROJECT_ASK], about: 'The shared worker program is ready for its first project', ...over }) as unknown as WorkNeedsYou;

function ledger(t: T, card: WorkNeedsYou) {
  const x = rig(t);
  const at = card.at;
  x.store.putWork({ id: 'w7', title: 'Shared worker program', brief: 'x', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: at, updatedAt: at, sessionIds: [], overlaps: [], asks: 0, log: [], needsYou: card } as unknown as WorkItem);
  const w = () => x.store.work.get('w7')!;
  const clicks = (answer: string, by: Requester | null = LOTH, from?: 'system') => x.says(answerMessage(w(), answer), by, from);
  const note = async (over: Record<string, unknown> = {}) => x.call(x.h.info, 'update_work', { id: 'w7', note: PROJECT_ASK.options[0]!.label, ...over });
  /** The worker asks again, as waiting_on_person does. */
  const again = (over: Partial<WorkNeedsYou> = {}) => (x.o as unknown as { keepNeedsYou(w: WorkItem, r: WorkNeedsYou): void }).keepNeedsYou(w(), { ...needs(new Date().toISOString(), over), standing: undefined, shown: undefined } as unknown as WorkNeedsYou);
  return { ...x, w, clicks, note, again };
}
const FIRST = PROJECT_ASK.options[0]!.label;
const REWORDED = { question: 'The first project to move is yours to pick', about: 'The shared worker program can now take its first project, and only one moves at a time', key: 'k2' };

test('w11794 replay 2: a card answer in a relayed turn is recorded as the person\'s own, with no words', async (t) => {
  const x = ledger(t, needs(ago(60 * MIN)));
  x.clicks(FIRST);
  const r = await x.note({ note: `Lothsahn's answer: ${FIRST}.` });
  assert.equal(r.isError, false, r.text);
  assert.ok(x.w().needsYou!.answered, r.text);
  assert.doesNotMatch(x.w().log.join('\n'), /not in a turn of theirs/);
  assert.equal(x.w().notes?.at(-1)?.text, FIRST, 'what they clicked, not the note around it');
});

test('w11794 replay 2: the worker asked the identical question again with other words around it; the click on the first card answers it, once', async (t) => {
  const x = ledger(t, needs(ago(60 * MIN)));
  x.clicks(FIRST);
  await new Promise((r) => setTimeout(r, 5));
  x.again(REWORDED);
  assert.ok(x.w().needsYou!.earlierSince);
  const r = await x.note();
  assert.ok(x.w().needsYou!.answered, r.text);
  // Asked anew after that answer, it is a new question.
  await new Promise((q) => setTimeout(q, 5));
  x.again({ ...REWORDED, key: 'k3' });
  assert.equal(x.w().needsYou!.earlierSince, undefined);
  await x.note();
  assert.equal(x.w().needsYou!.answered, undefined, 'one click, one answer');
});

test('w11794: a question that changed is not answered by the click on the old one', async (t) => {
  for (const [why, over] of [
    ['another question', { asks: [{ ...PROJECT_ASK, question: 'Which project should leave the shared worker program first?' }] }],
    ['another option', { asks: [{ ...PROJECT_ASK, options: [PROJECT_ASK.options[0]!, { label: 'Lens Scout first', description: 'It has the fewest workers' }] }] }],
    ['an option that means more', { asks: [{ ...PROJECT_ASK, options: [{ ...PROJECT_ASK.options[0]!, description: 'It moves tonight, with its data' }, PROJECT_ASK.options[1]!] }] }],
    ['a price', { about: 'The shared worker program can now take its first project, for $40 a month' }],
    ['another worker', { worker: 'k9' }],
  ] as [string, Partial<WorkNeedsYou>][]) {
    const x = ledger(t, needs(ago(60 * MIN)));
    x.clicks(FIRST);
    await new Promise((r) => setTimeout(r, 5));
    x.again({ ...REWORDED, ...over } as Partial<WorkNeedsYou>);
    await x.note();
    assert.equal(x.w().needsYou!.answered, undefined, why);
  }
});

test('w11794: relayed clicks, another person\'s, an old one, and a note that says something else answer nothing', async (t) => {
  const x = ledger(t, needs(ago(60 * MIN)));
  const open = async (why: string, over: Record<string, unknown> = {}) => {
    const r = await x.note(over);
    assert.equal(x.w().needsYou!.answered, undefined, `${why}: ${r.text}`);
    return r.text;
  };
  await open('nothing said');
  x.clicks(FIRST, LOTH, 'system');
  await open('a relayed click');
  x.clicks(FIRST, null);
  await open('a click of nobody named');
  x.clicks(FIRST, BEN);
  await open("another person's click");
  x.says(FIRST);
  await open('a quote too loose for a click');
  x.clicks(FIRST);
  assert.match(await open('another answer', { note: 'Wingman first' }), /clicked "Start with an empty test project/);
  const o = x.o as unknown as { now: () => Date };
  const now = o.now;
  o.now = () => new Date(Date.now() + GRANT_MS + 1000);
  await open('too old');
  o.now = now;
  assert.equal((await x.note()).isError, false);
  assert.ok(x.w().needsYou!.answered, 'the real one counts');
});

test('w11794: sameQuestion needs a question that stands by itself when the text beside it changed', () => {
  const a = needs(ago(1));
  assert.equal(sameQuestion(needs(ago(0), REWORDED), a), true);
  const vague = (about: string) => needs(ago(0), { about, asks: [{ ...PROJECT_ASK, question: 'Should I go ahead with this plan now?' }] } as Partial<WorkNeedsYou>);
  assert.equal(sameQuestion(vague('Move Wingman'), vague('Delete Wingman')), false);
  assert.equal(sameQuestion(vague('Move Wingman'), vague('Move Wingman')), true);
  assert.equal(sameQuestion({ ...a, previews: ['p1'] } as unknown as WorkNeedsYou, a), false);
});

// ---- What the independent reviews of w11794 found, each a refusal that must stay ------------------------------------------

test('w11794: whatever they write or click after it that is no plain yes takes the answer back; the free ops worker offers nothing then', (t) => {
  const after = (f: (x: ReturnType<typeof rig>) => void) => {
    const x = rig(t);
    x.answers(x.card(), 'Yes, deploy now');
    assert.ok(x.peek());
    x.o.opsBusy(x.id, DEPLOY);
    f(x);
    x.o.offerCards([x.id]);
    assert.equal(x.offers(), x.peek() ? 1 : 0);
    return !!x.peek();
  };
  for (const s of ['Nope', 'Hang on', 'Forget it', 'Scratch that', 'Leave it for now', 'Later please', 'Tomorrow instead', 'Do it this evening', '👎', "Let's skip the deploy", 'Postpone the deploy', 'Only after w5 is merged', 'w5 first, then deploy', 'Changed my mind', "Don't do anything until I am back"]) assert.equal(after((x) => x.says(s)), false, s);
  for (const s of ['Yes', 'Thanks', 'How is biscuit?']) assert.equal(after((x) => x.says(s)), true, s);
  const later = (question: string, label: string) => after((x) => x.answers(x.card({ question, about: 'Some portal fixes', options: [{ label, description: '' }, { label: 'Something else', description: '' }] }), label));
  for (const [q, a] of [['Should I hold the portal deploy until CI is green?', 'Yes'], ['Should the portal deploy wait for w5?', 'Yes, that is better'], ['When should the portal deploy go out?', 'At nine'], ['When should the portal deploy go out?', 'Tomorrow morning'], ['May I deploy the portal now, all of it?', 'No'], ['What should I do about the portal deploy?', 'Let Ben test it']] as const) assert.equal(later(q, a), false, `${q} ${a}`);
  assert.equal(later('May I close w9 as done?', 'No'), true, 'a no to something else');
  const thumb = (text: string) => after((x) => x.o.react(x.id, x.store.append(x.id, { kind: 'assistant', text }).seq, '👎', true, LOTH));
  assert.equal(thumb('I deploy the portal as soon as the ops worker is free.'), false, 'a 👎 on it');
  assert.equal(thumb('The map of w9 is blue.'), true, 'a 👎 on something else');
});

test('w11794: one answer does its job once, and only in the words on the card', (t) => {
  const x = rig(t);
  const text = 'Clean up the old builds of w5 and w6';
  x.answers(x.card({ question: 'May I have the old builds of w5 and w6 cleaned up?', options: [{ label: 'Yes', description: '', allows: `job: ${text}` }, { label: 'No', description: '' }] }), 'Yes');
  const job = (text: string, ...refs: string[]): GateNeed => ({ verb: 'job', refs, text });
  assert.equal(x.peek(job(`${text}, and update m5`, 'w5')), undefined);
  assert.equal(x.peek(job('Clean up', 'w5', 'w6')), undefined);
  assert.ok(x.o.reactionCovers(x.id, job(text, 'w5', 'w6')));
  assert.equal(x.o.reactionCovers(x.id, job(text, 'w6', 'w5')), undefined);
});

test('w11794: a free ops worker offers only what it refused as busy, with all the card said', (t) => {
  const x = rig(t);
  const seq = x.card();
  x.answers(seq, 'Yes, deploy now');
  x.o.offerCards([x.id]);
  assert.equal(x.offers(), 0, 'nobody tried');
  x.o.opsBusy(x.id, RESTART);
  x.o.offerCards([x.id]);
  assert.equal(x.offers(), 0, 'what no card covers is not offered');
  x.o.opsBusy(x.id, DEPLOY);
  x.o.reactionCovers(x.id, DEPLOY);
  x.o.offerCards([x.id]);
  assert.equal(x.offers(), 0, 'done meanwhile');
});

test('w11794: a deploy done for someone else spends every waiting yes to one', (t) => {
  const x = rig(t);
  x.answers(x.card(), 'Yes, deploy now');
  const ben = x.o.personalFor(BEN);
  x.o.cardSpent(ben.info.id, RESTART);
  assert.ok(x.peek());
  x.o.cardSpent(ben.info.id, DEPLOY);
  assert.equal(x.peek(), undefined);
});

test('w11794: text below the quoted card that is no note of FF Factory makes it no answer', (t) => {
  const x = rig(t);
  const seq = x.card();
  x.says(`${replyText('Yes, deploy now', x.quote(seq))}\n\nbut only after Ben has tested it`);
  assert.equal(x.peek(), undefined);
});

test('w11794: a decision that waits for a fact takes only that fact', (t) => {
  const x = rig(t);
  x.answers(x.card({ question: 'May I approve w5, the belt fix, once its pull request is merged?', options: [{ label: 'Yes', description: '', allows: 'approve w5 when pr_merged Final-Factory/ffu#12' }, { label: 'No', description: '' }] }), 'Yes');
  const w5 = need('approve', 'w5');
  const when = { kind: 'pr_merged' as const, ref: 'Final-Factory/ffu#12' };
  for (const n of [w5, { ...w5, when: { ...when, kind: 'pr_closed' as const } }, { ...w5, when: { ...when, ref: 'Final-Factory/ff-factory#12' } }]) assert.equal(x.peek(n), undefined, JSON.stringify(n));
  assert.ok(x.peek({ ...w5, when, also: [when.ref] }));
});

test('w11794: words typed after a click on a worker\'s card stop it from being recorded', async (t) => {
  for (const s of ["Wait, don't do that", 'No, Wingman first after all', 'Scratch my last answer on w7']) {
    const x = ledger(t, needs(ago(60 * MIN)));
    x.clicks(FIRST);
    x.says(s);
    await x.note();
    assert.equal(x.w().needsYou!.answered, undefined, s);
  }
});

test('w11794: a question on what cannot be undone, or with another number or "not" beside it, is a new one', () => {
  const card = (about: string, question = 'Which old belts should the new map show first?') => ({ question: 'Pick one', about, asks: [{ question, about: '', options: [{ label: 'The red ones', description: '' }, { label: 'The blue ones', description: '' }] }] }) as unknown as WorkNeedsYou;
  assert.equal(sameQuestion(card('The map is ready for a look'), card('The map can be looked at')), true);
  for (const [a, b] of [['It has 12 belts', 'It has 12000 belts'], ['The map is ready', 'The map is not ready'], ['It is on the test server', 'It is on the live server'], ['The files are backed up', 'The files are gone']]) assert.equal(sameQuestion(card(b!), card(a!)), false, b);
  assert.equal(sameQuestion(card('Old saves are left', 'Should we delete the old player saves here?'), card('Some are left', 'Should we delete the old player saves here?')), false);
});

test('w11794: a yes or no question with other facts beside it is a new one', () => {
  const card = (question: string, about: string) => ({ question: 'Decide this', about, asks: [{ question, about: '', options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }] }) as unknown as WorkNeedsYou;
  for (const [q, a, b] of [['Should the old map server be switched off this week?', 'Nobody uses the old server', 'Everybody still uses the old server'], ['May the workers on biscuit move over today?', 'The workers there are idle', 'The workers there are busy'], ['Is the blue map colour good enough for testers?', 'Few testers disliked it', 'Most testers disliked it']]) {
    assert.equal(sameQuestion(card(q!, b!), card(q!, a!)), false, q);
    assert.equal(sameQuestion(card(q!, a!), card(q!, a!)), true, q);
  }
});

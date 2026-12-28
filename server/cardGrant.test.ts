// w11794: a person's answer to their orchestrator's card is their own go for exactly what the card asked, once, whichever turn
// it arrives in (docs/orchestrators.md, "An answer to a card is the person's own answer"). Replays 2026-12-28 16:29 to 16:33 UTC.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASK_TOOL, checkAsk } from '../shared/ask.ts';
import { cardCovers } from '../shared/cardGrant.ts';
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
    { label: 'Yes, deploy now', description: 'The portal restarts once and is away for about a minute.', recommended: true },
    { label: 'Not yet, ask me again this evening', description: 'Nothing goes live until you say so.' },
  ],
};

// ---- The text rules alone ------------------------------------------------------------------------------------------------

const covers = (question: string, said: string, need: GateNeed, chosen = true, about = '') => cardCovers({ question, about }, said, chosen, need);

test('w11794: a short yes allows what the card asked, and nothing else', () => {
  for (const said of ['Yes, deploy now', 'Yes', 'ok', 'go ahead', 'Yes please 👍']) assert.equal(covers(Q, said, DEPLOY, false), true, said);
  for (const said of ['Not yet, ask me again this evening', 'No', 'Yes, but wait for w5', 'Yes, once CI is green', 'Yes?', 'ok 👎', 'Later', "Don't", '', 'Yes, after lunch', 'Yes, except w5']) assert.equal(covers(Q, said, DEPLOY, false), false, said);
  for (const need of [RESTART, { verb: 'approve', refs: ['w5'] }, { verb: 'close_done', refs: ['w5'] }, { verb: 'cell_start', refs: ['ffu'] }, { verb: 'job', refs: ['w5'] }, { verb: 'main_clone', refs: ['w5'] }] as GateNeed[]) assert.equal(covers(Q, 'Yes, deploy now', need), false, need.verb);
});

test('w11794: a card about another deploy, a choice or two questions gives no portal deploy', () => {
  for (const q of ['May I deploy the new map to Steam now?', 'May I deploy the portal now, or wait for w5?', 'Is the portal ready? May I deploy the portal now?', 'Did the portal deploy work?', 'May I ask Ben to deploy the portal?', 'May I deploy the portal once w5 merges?', 'Should I not deploy the portal?']) assert.equal(covers(q, 'Yes', DEPLOY), false, q);
});

test('w11794: a yes on one request is no yes on another, and an option that says less is held to it', () => {
  const need = (verb: GateNeed['verb'], ...refs: string[]): GateNeed => ({ verb, refs });
  assert.equal(covers('Approve w5, the belt fix from FFBox?', 'Yes', need('approve', 'w5')), true);
  assert.equal(covers('Approve w5, the belt fix from FFBox?', 'Yes', need('approve', 'w6')), false);
  assert.equal(covers('Approve w5, the belt fix from FFBox?', 'Yes', need('decline', 'w5')), false);
  assert.equal(covers('Approve w5, the belt fix from FFBox?', 'Decline w5', need('approve', 'w5')), false);
  assert.equal(covers('Approve w5, the belt fix from FFBox?', 'Decline w5', need('decline', 'w5')), true);
  assert.equal(covers('May I close w5 and w6 as done?', 'Close w6', need('close_done', 'w5')), false);
  assert.equal(covers('May I close w5 as done?', 'Yes', need('close_cancelled', 'w5')), false);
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

// ---- What the independent review of w11794 found, each a refusal that must stay --------------------------------------------

const need = (verb: GateNeed['verb'], ...refs: string[]): GateNeed => ({ verb, refs });

test('w11794: the wording cards really use still counts', () => {
  const real = {
    question: Q,
    about: 'About 20 merged fixes are waiting, including the security gap you asked to close',
    options: [
      { label: 'Yes, deploy now', description: 'The portal restarts once, then each online computer updates itself. Running agents carry on — A short portal restart; length not measured.' },
      { label: 'Not yet, ask me again this evening', description: 'Nothing goes live until you say so.' },
    ],
  };
  for (const [said, chosen] of [['Yes, deploy now', true], ['Yes, deploy now', false], ['yes', false], ['Yes, put them live please', false], ['👍', false]] as const) assert.equal(cardCovers(real, said, chosen, DEPLOY), true, said);
  assert.equal(cardCovers(real, real.options[1]!.label, true, DEPLOY), false);
  const yes: [string, string, GateNeed][] = [
    ['Shall I deploy the portal now?', 'Yes', DEPLOY],
    ['Deploy the portal now?', 'Yes', DEPLOY],
    ['May I deploy and restart the portal now?', 'Yes', RESTART],
    ['May I restart the portal now?', 'Yes, restart it', RESTART],
    ['May I approve w5 ("Keep the belts moving when a save loads")?', 'Yes', need('approve', 'w5')],
    ['May I approve w5: the belt fix?', 'Yes, approve w5', need('approve', 'w5')],
    ['w5 is merged. May I close it as done?', 'Yes', need('close_done', 'w5')],
    ['May I close w5 and w6 as done?', 'Yes', need('close_done', 'w5', 'w6')],
    ['May I close w5 as a duplicate?', 'Yes', need('close_cancelled', 'w5')],
    ['What should happen with w5?', 'Approve w5', need('approve', 'w5')],
    ['May I approve w5?', 'Decline it', need('decline', 'w5')],
    ['May I approve w5 once w7 is merged?', 'Yes', { ...need('approve', 'w5'), also: ['w7'] }],
    ['May I approve w5?', 'Yes, once w7 is done', { ...need('approve', 'w5'), also: ['w7'] }],
    ["May I let w5 work in LothDesktop's main clone?", 'Yes', { ...need('main_clone', 'w5'), also: ['LothDesktop'] }],
    ['May I have the ops worker clean up the machines of w5?', 'Yes', need('job', 'w5')],
    ['May I start the stopped portal of legal?', 'Yes', need('cell_start', 'legal')],
  ];
  for (const [q, said, n] of yes) assert.equal(covers(q, said, n), true, `${q} ${said}`);
});

test('w11794: a condition or a delay anywhere on the card, or a label cut before one, allows nothing', () => {
  const w5 = need('approve', 'w5');
  for (const t of ['as soon as #3000 merges', 'as soon as CI is green', 'pending your review of the design', 'provided the tests pass', 'assuming CI is green', 'this evening', 'on Friday', 'next week', 'in two hours', 'subject to a second look by Ben', 'following the release', 'while CI is still red', 'eventually', 'at 6 pm', 'sobald CI fertig ist', 'overnight', '\u043ence #3000 merges', '(as soon as CI is green)', 'but no\u200bt now']) {
    assert.equal(covers(`May I approve w5 ${t}?`, 'Yes', w5), false, t);
    assert.equal(covers('May I approve w5?', `Yes, ${t}`, w5, false), false, `typed: ${t}`);
    assert.equal(covers('What should happen with w5?', `Approve w5 ${t}`, w5), false, `option: ${t}`);
  }
  assert.equal(covers('This is for after #3000 merges. May I approve w5?', 'Yes', w5), false);
  assert.equal(covers('May I deploy the portal?', 'Yes', DEPLOY, true, 'It goes out once #3000 is merged and Ben has tested it'), false, 'in the context');
  assert.equal(cardCovers({ question: 'May I deploy the portal?', about: '', options: [{ label: 'Yes', description: 'The deploy starts once #3000 is merged' }, { label: 'No' }] }, 'Yes', true, DEPLOY), false, 'in the option');
  assert.equal(cardCovers({ question: 'May I deploy the portal?', about: '', options: [{ label: 'Yes, now' }, { label: 'Yes, after lunch' }] }, 'yes', false, DEPLOY), false, 'which yes?');
  const long = 'Approve w5, the big change to the belts and the inserters on the map of the main game, but only once Ben has read it';
  const cut = checkAsk({ question: 'What should happen with w5?', options: [{ label: long }, { label: 'Leave it' }] });
  assert.ok('ask' in cut);
  assert.equal(cardCovers(cut.ask, cut.ask.options[0]!.label, true, w5), false, 'a label cut before its condition');
  // The one fact a decision may wait for is the one the call waits for, and only its coming true.
  for (const q of ['once w7 and w8 are both done', 'once Ben has signed off the design in w7', 'if w7 fails', 'once w8 is done']) assert.equal(covers(`May I approve w5 ${q}?`, 'Yes', { ...w5, also: ['w7'] }), false, q);
});

test('w11794: an action word that acts on something else allows nothing', () => {
  const no: [string, string, GateNeed, string?][] = [
    ['May I deploy the portal now, with the fix for w5?', 'Cancel', need('close_cancelled', 'w5')],
    ['May I deploy the portal now?', 'Cancel', need('close_cancelled', 'w5'), 'w5 is merged and waits for this'],
    ['Keep the w5 pull request open?', 'Close it', need('close_done', 'w5')],
    ['The worker on w5 took a shortcut in the tests. Is that all right?', 'Accept', need('approve', 'w5')],
    ['Do you want the blue logo of w5?', 'Reject it', need('decline', 'w5')],
    ['May I approve it?', 'Yes', need('approve', 'w5'), 'The new logo is ready to look at'],
    ['May I approve the request "Follow-up to w6, belts"?', 'Yes', need('approve', 'w6')],
    ['May I drop w5 to low priority?', 'Yes', need('close_cancelled', 'w5')],
    ['May I withdraw w5 from the merge queue?', 'Yes', need('close_cancelled', 'w5')],
    ['May I close w5 pull request #3000 and open a fresh one?', 'Yes', need('close_done', 'w5')],
    ['May I approve w5 spending of 40 dollars?', 'Yes', need('approve', 'w5')],
    ['May I mark w5 tests as done?', 'Yes', need('close_done', 'w5')],
    ['May I update the docs on how to deploy and restart the portal?', 'Yes', RESTART],
    ['May I tell Ben to deploy and restart the portal?', 'Yes', RESTART],
    ['May I file a request to check and close w5 as done?', 'Yes', need('close_done', 'w5')],
    ['May I update the guide, deploy the portal part?', 'Yes', DEPLOY],
    ['Deploy of the portal finished?', 'Yes', DEPLOY],
    ['Restart the portal build?', 'Yes', RESTART],
    ["May I give you a summary of what w5 changed in LothDesktop's main clone?", 'Yes', { ...need('main_clone', 'w5'), also: ['LothDesktop'] }],
    ["May I let Ben know that w5 needs LothDesktop's main clone?", 'Yes', { ...need('main_clone', 'w5'), also: ['LothDesktop'] }],
    ["May I let w5 work in m5's main clone?", 'Yes', { ...need('main_clone', 'w5'), also: ['LothDesktop'] }],
  ];
  for (const [q, said, n, about] of no) assert.equal(covers(q, said, n, true, about), false, `${q} ${said}`);
  for (const said of ['soon', 'waiting', 'fix this', 'ok, waiting for the pull request', 'update', 'all in one go, today', 'Yes (this evening)', 'Yes “from Friday”']) assert.equal(covers('May I deploy the portal?', said, DEPLOY, false), false, said);
});

test('w11794: whatever they write or click after it that is no plain yes takes the answer back; the free ops worker offers nothing then', (t) => {
  const after = (f: (x: ReturnType<typeof rig>) => void) => {
    const x = rig(t);
    x.answers(x.card(), 'Yes, deploy now');
    assert.ok(x.peek());
    f(x);
    x.o.opsBusy(x.id, DEPLOY);
    x.o.offerCards([x.id]);
    assert.equal(x.offers(), x.peek() ? 1 : 0);
    return !!x.peek();
  };
  for (const s of ['Nope', 'Hang on', 'Forget it', 'Scratch that', 'Leave it for now', 'Later please', 'Tomorrow instead', 'Do it this evening', '👎', "Let's skip the deploy", 'Postpone the deploy', 'Only after w5 is merged', 'w5 first, then deploy', 'Changed my mind', "Don't do anything until I am back"]) assert.equal(after((x) => x.says(s)), false, s);
  for (const s of ['Yes', 'Thanks', 'How is biscuit?', 'The map page is slow to open on my phone']) assert.equal(after((x) => x.says(s)), true, s);
  const later = (question: string, label: string) => after((x) => x.answers(x.card({ question, about: 'Some portal fixes', options: [{ label, description: '' }, { label: 'Something else', description: '' }] }), label));
  for (const [q, a] of [['Should I hold the portal deploy until CI is green?', 'Yes'], ['Should the portal deploy wait for w5?', 'Yes, that is better'], ['When should the portal deploy go out?', 'At nine'], ['When should the portal deploy go out?', 'Tomorrow morning'], ['May I deploy the portal now, all of it?', 'No']] as const) assert.equal(later(q, a), false, `${q} ${a}`);
  assert.equal(later('May I close w9 as done?', 'No'), true, 'a no to something else');
  const thumb = (text: string) => after((x) => x.o.react(x.id, x.store.append(x.id, { kind: 'assistant', text }).seq, '👎', true, LOTH));
  assert.equal(thumb('I deploy the portal as soon as the ops worker is free.'), false, 'a 👎 on it');
  assert.equal(thumb('The map of w9 is blue.'), true, 'a 👎 on something else');
});

test('w11794: one answer does one job once, however the call orders its requests', (t) => {
  const x = rig(t);
  x.answers(x.card({ question: 'May I have the ops worker clean up the machines of w5 and w6?', options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }), 'Yes');
  assert.ok(x.o.reactionCovers(x.id, need('job', 'w5', 'w6')));
  assert.equal(x.o.reactionCovers(x.id, need('job', 'w6', 'w5')), undefined);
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

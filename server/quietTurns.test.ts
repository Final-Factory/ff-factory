import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTrivialReply, quietChatOn, quietSeqs } from '../shared/quietTurns.ts';
import type { TranscriptEvent } from '../shared/types.ts';

// w7859: which turns a person's quiet chat hides. Harness texts follow the server's templates (shared/notices.ts).
const T = '2026-12-03T03:00:00.000Z';
let n = 0;
const user = (text: string, from: 'human' | 'orchestrator' | 'system' = 'system', uuid?: string): TranscriptEvent => ({ seq: ++n, t: T, kind: 'user', text, from, ...(uuid ? { uuid } : {}) });
const say = (text: string): TranscriptEvent => ({ seq: ++n, t: T, kind: 'assistant', text });
const tool = (name: string, input: unknown = {}): TranscriptEvent => ({ seq: ++n, t: T, kind: 'tool_use', toolUseId: `t${n}`, name, input });
const done = (ok = true, answers?: string[]): TranscriptEvent => ({ seq: ++n, t: T, kind: 'result', ok, text: '', costUsd: 0, turns: 1, durationMs: 1, ...(answers ? { answers } : {}) });
const seqs = (evs: TranscriptEvent[]) => evs.map((e) => e.seq);

// server/work.ts dispatchNotice: `[dispatch] ${id} "${title}": ${what}.`
const DISPATCH = '[dispatch] w7001 "Fix the belt": started worker ab12cd34 in m5/agent3.';
const UPDATE = '[worker update] agent "Skip button" (session ab12cd34) in sandbox alpha finished a turn. Its final message:\n\nDone.';

test('a routine [dispatch] turn with a bare dash reply is hidden, whole', () => {
  const turn = [user(DISPATCH), tool('mcp__machine__read_work'), say('-'), done()];
  assert.deepEqual([...quietSeqs(turn)], seqs(turn));
});

test('empty replies, a worker update and a timer: hidden', () => {
  const a = [user(UPDATE), done()];
  const b = [user('[timer] check CI on w7001'), say(''), say('—'), done()];
  const c = [user('[ledger cleanup] 3 requests still waiting', 'orchestrator'), say('Noted.'), done()];
  assert.deepEqual([...quietSeqs([...a, ...b, ...c])], seqs([...a, ...b, ...c]));
});

test('an ask_person turn shows, whole', () => {
  const turn = [user(DISPATCH), say('-'), tool('mcp__machine__ask_person', { question: 'Merge it?' }), done()];
  assert.equal(quietSeqs(turn).size, 0);
});

test('a [for you] message shows its turn', () => {
  assert.equal(quietSeqs([user(UPDATE), say('[for you] The belt fix merged.'), done()]).size, 0);
});

test('any words from the orchestrator show the turn', () => {
  assert.equal(quietSeqs([user(UPDATE), say('w7001 merged; the belt fix ships tonight.'), done()]).size, 0);
});

test('a turn a person started shows, even with a dash reply', () => {
  assert.equal(quietSeqs([user('status?', 'human'), say('-'), done()]).size, 0);
});

test('[needs you], a person message and a permission wait always show', () => {
  assert.equal(quietSeqs([user('[needs you] w7001 "Fix the belt"\nWhich colour?'), say('-'), done()]).size, 0);
  const perm: TranscriptEvent = { seq: ++n, t: T, kind: 'permission', requestId: 'r1', toolName: 'Bash', input: {} };
  assert.equal(quietSeqs([user(DISPATCH), perm, done()]).size, 0);
  assert.equal(quietSeqs([user(DISPATCH), say('-'), done(false)]).size, 0, 'a failed turn shows');
});

test('only the routine turn goes; the turns around it stay', () => {
  const mine = [user('hi', 'human'), say('Hello.'), done()];
  const routine = [user(DISPATCH), say('-'), done()];
  const ask = [user(UPDATE), tool('ask_person'), done()];
  assert.deepEqual([...quietSeqs([...mine, ...routine, ...ask])], seqs(routine));
});

test('a running turn is hidden until it says something', () => {
  const start = [user(DISPATCH), tool('mcp__machine__read_work')];
  assert.equal(quietSeqs(start).size, 2);
  assert.equal(quietSeqs([...start, say('A question came up on w7001.')]).size, 0);
});

test('a person message that arrives mid-turn shows that turn', () => {
  assert.equal(quietSeqs([user(DISPATCH), say('-'), user('and the other one?', 'human'), done()]).size, 0);
});

test('trivial replies, and what is not', () => {
  for (const t of ['', ' ', '-', '—', '–', '.', '…', 'ok', 'OK.', 'Noted', 'ack', 'Nothing for you here.', 'no action needed']) assert.ok(isTrivialReply(t), t);
  for (const t of ['[for you] -', 'Done.', 'done', 'Done: w7001 merged.', 'No.', 'Yes', 'ok, merged #12', '1']) assert.ok(!isTrivialReply(t), t);
});

test('the setting is per person and off unless true', () => {
  assert.equal(quietChatOn({ lothsahn: true }, 'lothsahn'), true);
  assert.equal(quietChatOn({ lothsahn: true }, 'ben'), false);
  assert.equal(quietChatOn({ lothsahn: 'yes' }, 'lothsahn'), false);
  assert.equal(quietChatOn(undefined, 'lothsahn'), false);
  assert.equal(quietChatOn({ lothsahn: true }, undefined), false);
});

test('the dispatcher\'s question, a stalled request, one that may wait forever or is handed over, a heartbeat and another owner\'s note always show', () => {
  for (const text of [
    '[dispatch] w7001 "Fix the belt": a question.\nWhich colour?',
    '[dispatch] w7001 "Fix the belt": stalled: nothing moved in 3 days. Close it, or reopen it.',
    '[dispatch] w7001 "Fix the belt": may wait forever: its gate PR #12 was closed.',
    '[dispatch] w7001 "Fix the belt": handed to you by Ben; it is yours now, Ben is off it.',
    '[heartbeat] 2 worker(s) busy:\n- a\n- b\nPost the user a one-line status.',
    '[from another owner] Ben answered the question on it: yes, on your w7001 "Fix the belt".',
    "[app restarted] FF Factory restarted (a deploy) while you were working on Lothsahn's message, so that turn was cut off. Pick it up again where it stopped.",
  ]) assert.equal(quietSeqs([user(text), say('-'), done()]).size, 0, text);
});

test('queued messages: each is a turn of its own, closed by the result that answers it (w2007)', () => {
  // Two routine messages, the second queued while the first ran; each answered "-" by a result of its own: all hidden.
  const a = [user(DISPATCH, 'system', 'ua'), say('-')];
  const b = [user(UPDATE, 'system', 'ub')];
  const all = [...a, ...b, done(true, ['ua']), say('-'), done(true, ['ub'])];
  assert.deepEqual([...quietSeqs(all)].sort((x, y) => x - y), seqs(all));
  // A routine message, then one queued behind it whose answer says something: the first goes, the queued one shows.
  const first = [user(DISPATCH, 'system', 'uc'), say('-')];
  const queued = user(UPDATE, 'system', 'ud');
  const firstDone = done(true, ['uc']);
  const words = say('w7001 merged; the belt fix ships tonight.');
  const hidden = quietSeqs([...first, queued, firstDone, words, done(true, ['ud'])]);
  assert.deepEqual([...hidden].sort((x, y) => x - y), seqs([...first, firstDone]));
  assert.ok(!hidden.has(queued.seq) && !hidden.has(words.seq), 'the queued notice and its answer show');
  // One result answering both: one turn, shown when either says something.
  assert.equal(quietSeqs([user(DISPATCH, 'system', 'ue'), user(UPDATE, 'system', 'uf'), say('Both merged.'), done(true, ['ue', 'uf'])]).size, 0);
});

test('a person message queued behind a routine turn shows, the routine turn still goes', () => {
  const routine = [user(DISPATCH, 'system', 'ug'), say('-')];
  const mine = user('and the other one?', 'human', 'uh');
  const routineDone = done(true, ['ug']);
  const hidden = quietSeqs([...routine, mine, routineDone, say('Still running.'), done(true, ['uh'])]);
  assert.deepEqual([...hidden].sort((x, y) => x - y), seqs([...routine, routineDone]));
});

test('a turn cut off with no result (a restart, a stop) never hides the reply to a person after it (w7859 review 2)', () => {
  const orphan = [user(DISPATCH, 'system', 'o1'), tool('mcp__machine__read_work')];
  const restarted = [user('[app restarted] FF Factory restarted.', 'system', 'o2'), say('-'), done(true, ['o2'])];
  const ask = user('please merge w7001', 'human', 'o3');
  const reply = [tool('mcp__machine__update_work'), say('Done.'), done(true, ['o3'])];
  const hidden = quietSeqs([...orphan, ...restarted, ask, ...reply]);
  for (const e of [ask, ...reply]) assert.ok(!hidden.has(e.seq), `kind ${e.kind} shows`);
  // An orphaned person turn, then routine turns: a routine turn goes whole or shows whole, never half.
  const mine = [user('status?', 'human', 'p1'), say('Looking.')];
  const r1 = [user(DISPATCH, 'system', 'p2'), say('-'), done(true, ['p2'])];
  const r2 = [user(UPDATE, 'system', 'p3'), say('-'), done(true, ['p3'])];
  const h2 = quietSeqs([...mine, ...r1, ...r2]);
  for (const t of [r1, r2]) assert.ok(t.every((e) => h2.has(e.seq)) || t.every((e) => !h2.has(e.seq)), 'whole');
  assert.ok(!h2.has(mine[1].seq), 'the person\'s turn shows');
});

test('a result naming no open turn (delivered out of order) hides nothing of its stretch', () => {
  const evs = [user(DISPATCH, 'system', 'q1'), say('-'), done(true, ['elsewhere'])];
  assert.ok(!quietSeqs(evs).has(evs[1].seq));
});

test('[from another person] always shows', () => {
  assert.equal(quietSeqs([user('[from another person] Ann sent a message for your worker ab12 "Skip".'), say('-'), done()]).size, 0);
});

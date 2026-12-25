// w8938: the All projects view's poll (GET /api/for-me) answers what it always answered, without the transcript read and the
// ledger sort while nothing is new (server/forMePoll.ts). "As before" below is the route's old line:
// chatLines(store.readTranscript(id, CHAT_TAIL), Number.isFinite(after) ? after : 0).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Store } from './store.ts';
import { ChatRead, PermissionAnswers, WAITING_KEEP_MS, WaitingRead, decidedDelegations, forMe, onYouFrom, type WaitingInputs } from './forMePoll.ts';
import { CHAT_TAIL, cardsOf, chatLines, recentTitles } from '../shared/forMe.ts';
import { onYou } from '../shared/waiting.ts';
import type { TranscriptEvent, WorkItem } from '../shared/types.ts';
import type { WorkLive } from '../shared/workState.ts';

const O = 'orch';
const T = '2026-12-09T22:00:00.000Z';

function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-forme-'));
  const store = new Store(tmp);
  // The poll's own reads: the last CHAT_TAIL lines. (lastSeq reads a transcript's last few lines once, amend all of it.)
  const spy = mock.method(store, 'readTranscript');
  const reads = () => spy.mock.calls.filter((c) => c.arguments[0] === O && c.arguments[1] === CHAT_TAIL).length;
  const real = Store.prototype.readTranscript.bind(store);
  const asBefore = (after: number) => chatLines(real(O, CHAT_TAIL), Number.isFinite(after) ? after : 0);
  return { tmp, store, reads, asBefore, done: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

/** One turn as an orchestrator writes it: the person's message, a tool call and its result, the reply, the turn's result line. */
function turn(store: Store, said: string, reply: string, id = O) {
  store.append(id, { kind: 'user', from: 'human', text: said });
  store.append(id, { kind: 'tool_use', toolUseId: 't', name: 'Bash', input: {} });
  store.append(id, { kind: 'tool_result', toolUseId: 't', isError: false, text: 'ok' });
  store.append(id, { kind: 'assistant', text: reply });
  store.append(id, { kind: 'result', ok: true, text: '', costUsd: 0, turns: 1, durationMs: 1 });
}

/** A transcript this process did not write (the portal started since): its last seq is not remembered. */
function onFile(tmp: string, events: TranscriptEvent[], gz = false) {
  const file = path.join(tmp, 'transcripts', `${O}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  if (gz) fs.writeFileSync(`${file}.gz`, zlib.gzipSync(text));
  else fs.writeFileSync(file, text);
}
const written = (): TranscriptEvent[] => [
  { seq: 1, t: T, kind: 'user', from: 'human', text: 'build it' },
  { seq: 2, t: T, kind: 'tool_use', toolUseId: 't', name: 'Bash', input: {} },
  { seq: 3, t: T, kind: 'tool_result', toolUseId: 't', isError: false, text: 'ok' },
  { seq: 4, t: T, kind: 'assistant', text: 'Filed w12 for it.' },
  { seq: 5, t: T, kind: 'result', ok: true, text: '', costUsd: 0, turns: 1, durationMs: 1 },
];

test('nothing new: after the read that answered the page, no poll reads the transcript', (t) => {
  const f = fixture();
  t.after(f.done);
  turn(f.store, 'build it', 'Filed w12 for it.');
  const chat = new ChatRead(f.store);
  const first = chat.lines(O, 0);
  assert.deepEqual(first, f.asBefore(0));
  assert.deepEqual(first.map((l) => [l.seq, l.from]), [[1, 'person'], [4, 'orchestrator']]);
  assert.equal(f.reads(), 1);
  // The page asks from the last chat line it holds. The transcript ends later, with the turn's result line.
  const cursor = first.at(-1)!.seq;
  assert.ok(f.store.lastSeq(O) > cursor);
  for (let i = 0; i < 5; i++) assert.deepEqual(chat.lines(O, cursor), []);
  assert.deepEqual(f.asBefore(cursor), []);
  assert.equal(f.reads(), 1, 'no read while nothing is new');
  // Another transcript growing is not this one's news.
  turn(f.store, 'hello', 'Hi.', 'another');
  assert.deepEqual(chat.lines(O, cursor), []);
  assert.equal(f.reads(), 1);
});

test('nothing new: a page that holds the transcript\'s last line is answered without any read, and a first poll after a start reads once', (t) => {
  const f = fixture();
  t.after(f.done);
  onFile(f.tmp, written());
  const chat = new ChatRead(f.store);
  assert.deepEqual(chat.lines(O, 5), []);
  assert.deepEqual(chat.lines(O, 9), []);
  assert.equal(f.reads(), 0, 'no line on file is above the last seq');
  assert.deepEqual(chat.lines(O, 4), []);
  assert.equal(f.reads(), 1, 'the result line after the page\'s last chat line: one read finds it is no chat line');
  assert.deepEqual(chat.lines(O, 4), []);
  assert.equal(f.reads(), 1);
});

test('a new line is answered: the next poll reads, and the one after it does not', (t) => {
  const f = fixture();
  t.after(f.done);
  turn(f.store, 'build it', 'Filed w12 for it.');
  const chat = new ChatRead(f.store);
  let cursor = chat.lines(O, 0).at(-1)!.seq;
  assert.deepEqual(chat.lines(O, cursor), []);
  turn(f.store, 'and the tests?', 'They pass.');
  const next = chat.lines(O, cursor);
  assert.deepEqual(next, f.asBefore(cursor));
  assert.deepEqual(next.map((l) => l.text), ['and the tests?', 'They pass.']);
  assert.equal(f.reads(), 2);
  cursor = next.at(-1)!.seq;
  assert.deepEqual(chat.lines(O, cursor), []);
  assert.equal(f.reads(), 2);
  // Lines the chat leaves out (a tool call) move the transcript on: one read finds nothing for the page, then none.
  f.store.append(O, { kind: 'tool_use', toolUseId: 'u', name: 'Read', input: {} });
  assert.deepEqual(chat.lines(O, cursor), f.asBefore(cursor));
  assert.equal(f.reads(), 3);
  assert.deepEqual(chat.lines(O, cursor), []);
  assert.equal(f.reads(), 3);
  // The reply those lines lead to.
  f.store.append(O, { kind: 'assistant', text: 'Read it: all good.' });
  assert.deepEqual(chat.lines(O, cursor).map((l) => l.text), ['Read it: all good.']);
});

test('pages at different places: each is answered as before, whatever the other asked last', (t) => {
  const f = fixture();
  t.after(f.done);
  turn(f.store, 'one', 'First.');
  turn(f.store, 'two', 'Second.');
  const chat = new ChatRead(f.store);
  const all = chat.lines(O, 0);
  const cursor = all.at(-1)!.seq;
  assert.deepEqual(chat.lines(O, cursor), []);
  // A second page that holds only the first turn, and one that opens now.
  assert.deepEqual(chat.lines(O, 4), f.asBefore(4));
  assert.deepEqual(chat.lines(O, 4).map((l) => l.text), ['two', 'Second.']);
  assert.deepEqual(chat.lines(O, 0), all);
  const reads = f.reads();
  assert.deepEqual(chat.lines(O, cursor), []);
  assert.equal(f.reads(), reads, 'the first page still costs no read');
});

test('`after` 0, not a number or below zero reads as before', (t) => {
  const f = fixture();
  t.after(f.done);
  turn(f.store, 'build it', 'Filed w12 for it.');
  const chat = new ChatRead(f.store);
  for (const after of [0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3, 0]) {
    const before = f.reads();
    assert.deepEqual(chat.lines(O, after), f.asBefore(after), `after ${after}`);
    assert.equal(chat.lines(O, after).length, 2, `after ${after}`);
    assert.equal(f.reads(), before + 2, `after ${after}: a page that holds nothing is read for`);
  }
  // No transcript yet: nothing to answer, before and now.
  assert.deepEqual(new ChatRead(f.store).lines('nobody', 0), []);
});

test('a transcript whose last seq is not known is read on every poll, as before', (t) => {
  const f = fixture();
  t.after(f.done);
  turn(f.store, 'build it', 'Filed w12 for it.');
  let reads = 0;
  const chat = new ChatRead({
    lastSeqNow: () => undefined,
    readTranscript: (id, limit) => {
      reads += 1;
      return f.store.readTranscript(id, limit);
    },
    transcriptRewrites: 0,
  });
  assert.deepEqual(chat.lines(O, 0), f.asBefore(0));
  for (let i = 0; i < 3; i++) assert.deepEqual(chat.lines(O, 4), []);
  assert.equal(reads, 4);
  turn(f.store, 'and the tests?', 'They pass.');
  assert.deepEqual(chat.lines(O, 4), f.asBefore(4));
  assert.equal(chat.lines(O, 4).length, 2);
});

test('a compressed transcript with no tail file: read while its last seq is unknown, kept once it is known', (t) => {
  const f = fixture();
  t.after(f.done);
  onFile(f.tmp, written(), true);
  assert.equal(f.store.lastSeqNow(O), undefined);
  const chat = new ChatRead(f.store);
  assert.deepEqual(chat.lines(O, 0), chatLines(written(), 0));
  assert.equal(f.reads(), 1);
  // That read left the tail file, so the last seq is known from here on.
  assert.deepEqual(chat.lines(O, 4), []);
  assert.deepEqual(chat.lines(O, 4), []);
  assert.deepEqual(chat.lines(O, 4), []);
  assert.equal(f.reads(), 2);
  assert.deepEqual(chat.lines(O, 0), chatLines(written(), 0));
});

test('a line rewritten (amend) is read again', (t) => {
  const f = fixture();
  t.after(f.done);
  turn(f.store, 'build it', 'Filed w12 for it.');
  const chat = new ChatRead(f.store);
  const cursor = chat.lines(O, 0).at(-1)!.seq;
  assert.deepEqual(chat.lines(O, cursor), []);
  const rewrites = f.store.transcriptRewrites;
  f.store.append(O, { kind: 'system', text: 'a note' });
  assert.equal(f.store.transcriptRewrites, rewrites, 'an append is no rewrite: it raises the last seq');
  assert.deepEqual(chat.lines(O, cursor), []);
  const reads = f.reads();
  assert.deepEqual(chat.lines(O, cursor), []);
  assert.equal(f.reads(), reads);
  f.store.amend(O, 4, { text: 'Filed w13 for it.' });
  assert.equal(f.store.transcriptRewrites, rewrites + 1);
  assert.deepEqual(chat.lines(O, cursor), f.asBefore(cursor));
  assert.equal(f.reads(), reads + 1, 'the file is not as the last read found it');
  assert.deepEqual(chat.lines(O, 0).map((l) => l.text), ['build it', 'Filed w13 for it.']);
});

test('a transcript deleted and written again up to the same last seq is read again', (t) => {
  const f = fixture();
  t.after(f.done);
  turn(f.store, 'build it', 'Filed w12 for it.');
  const chat = new ChatRead(f.store);
  assert.deepEqual(chat.lines(O, 0).map((l) => l.seq), [1, 4]);
  assert.deepEqual(chat.lines(O, 4), []);
  f.store.deleteTranscript(O);
  assert.deepEqual(chat.lines(O, 4), f.asBefore(4));
  // Five lines again, and this time the fifth is the person's.
  f.store.append(O, { kind: 'user', from: 'human', text: 'hello' });
  f.store.append(O, { kind: 'assistant', text: 'Hi.' });
  f.store.append(O, { kind: 'result', ok: true, text: '', costUsd: 0, turns: 1, durationMs: 1 });
  f.store.append(O, { kind: 'system', text: 'a note' });
  f.store.append(O, { kind: 'user', from: 'human', text: 'one more thing' });
  assert.equal(f.store.lastSeq(O), 5);
  assert.deepEqual(chat.lines(O, 4), f.asBefore(4));
  assert.deepEqual(chat.lines(O, 4).map((l) => l.text), ['one more thing']);
});

// ---- what waits on a person: the inputs kept for everyone, the list worked out per ask.
const TESTER = { userId: 'tester', displayName: 'Tester' };
const OTHER = { userId: 'other', displayName: 'Other' };
const ME = { ...TESTER, role: 'owner' as const };
const T0 = Date.parse(T);
const ago = (h: number) => new Date(T0 - h * 3_600_000).toISOString();

function item(id: string, o: Partial<WorkItem> = {}): WorkItem {
  return { id, title: `The title of ${id}`, brief: 'b', priority: 'normal', keys: [], requestedBy: TESTER, requesters: [TESTER], humanAsked: true, status: 'active', createdAt: ago(10), updatedAt: ago(1), sessionIds: [], overlaps: [], asks: 0, log: [], ...o };
}
type S = WaitingInputs['sessions'][number];
const perm = (requestId: string, h: number) => ({ requestId, toolName: 'Bash', input: { command: 'ls' }, createdAt: ago(h) }) as never;

/** A project with the tester's orchestrator (a permission prompt open), their question, an approval for a reviewer, and a clock. */
function project() {
  const mine = { id: O, kind: 'orchestrator', status: 'idle', orchestratorRole: 'personal', requestedBy: TESTER, pendingPermissions: [perm('p1', 1)] } as unknown as S;
  const work = [
    item('w1', { status: 'question', question: { text: 'Which one?', at: ago(9) }, updatedAt: ago(3) }),
    item('w2', { requestedBy: OTHER, requesters: [OTHER], approval: { state: 'pending', why: 'auto-approve is off' }, triage: { class: 'needs-human', reason: 'no clear defect' } } as Partial<WorkItem>),
    item('w3', { updatedAt: ago(2) }),
  ];
  const state = { work, reads: 0, now: T0 };
  // Waiting on input: the question and the approval. w3 is being worked on.
  const live = () => new Map<string, WorkLive>(state.work.filter((w) => w.id !== 'w3').map((w) => [w.id, { state: 'waiting', why: 'x' }]));
  const lists = () => ({ sessions: [mine], delegations: [], work: state.work, allWork: [...state.work, item('w0', { status: 'done' })], live: live() });
  const read = (): WaitingInputs => {
    state.reads += 1;
    return { ...lists(), reviewers: ['tester'] };
  };
  const fresh = (me: { userId: string; displayName: string; role: string }, reviewer: boolean, orchestratorId?: string) => onYou({ ...lists(), me: { ...me, reviewer }, ...(orchestratorId ? { orchestratorId } : {}) });
  return { mine, state, fresh, waiting: new WaitingRead(read, () => state.now) };
}

test('what waits on a person is onYou over the kept inputs: the same list as a fresh onYou', () => {
  const p = project();
  const mine = p.waiting.onYou(ME, O);
  assert.deepEqual(mine, p.fresh(ME, true, O));
  assert.deepEqual(mine.items.map((i) => i.key), ['p:p1', 'w:w2', 'w:w1']);
  // Someone else: no reviewer, no orchestrator here, a member.
  const other = { ...OTHER, role: 'member' as const };
  assert.deepEqual(p.waiting.onYou(other, undefined), p.fresh(other, false));
  assert.notDeepEqual(p.waiting.onYou(other, undefined).items, mine.items);
  // A reviewer is found whatever the case of their login.
  const shouted = { userId: 'TESTER', displayName: 'Tester', role: 'owner' as const };
  assert.deepEqual(onYouFrom(p.waiting.inputs(), shouted, O), p.fresh(shouted, true, O));
  assert.equal(p.state.reads, 1, 'one read of the inputs for everyone');
});

test('the inputs are read once per WAITING_KEEP_MS, and dropped after it', () => {
  const p = project();
  assert.equal(p.waiting.onYou(ME, O).items.length, 3);
  p.state.now += WAITING_KEEP_MS;
  // The ledger moved on: the question was answered and its request closed. The kept list still has it.
  p.state.work = p.state.work.filter((w) => w.id !== 'w1');
  assert.equal(p.waiting.onYou(ME, O).items.length, 3);
  assert.equal(p.state.reads, 1);
  p.state.now += 1;
  assert.deepEqual(p.waiting.onYou(ME, O), p.fresh(ME, true, O));
  assert.deepEqual(p.waiting.onYou(ME, O).items.map((i) => i.key), ['p:p1', 'w:w2']);
  assert.equal(p.state.reads, 2);
});

test('no list is kept per person: a prompt answered since the inputs were read is gone from the next answer', () => {
  const p = project();
  assert.deepEqual(p.waiting.onYou(ME, O).items.map((i) => i.key), ['p:p1', 'w:w2', 'w:w1']);
  // Sessions and requests are the store's own objects, changed in place.
  (p.mine as { pendingPermissions: unknown[] }).pendingPermissions = [];
  assert.deepEqual(p.waiting.onYou(ME, O).items.map((i) => i.key), ['w:w2', 'w:w1']);
  assert.equal(p.state.reads, 1);
});

test('forMe: the route\'s answer, as it was put together before', (t) => {
  const f = fixture();
  t.after(f.done);
  turn(f.store, 'build it', 'Filed w12 for it.');
  const p = project();
  const sources = {
    project: 'a-project',
    chat: new ChatRead(f.store),
    waiting: p.waiting,
    // The route hands the whole session: only its id and status go out.
    orchestratorOf: (userId: string) => (userId === 'tester' ? { id: O, status: 'idle', title: 'not for the page' } : undefined),
  };
  const first = forMe(sources, ME, 0);
  assert.deepEqual(first, {
    project: 'a-project',
    orchestrator: { id: O, status: 'idle' },
    chat: f.asBefore(0),
    cards: cardsOf(p.fresh(ME, true, O).items),
    recent: recentTitles(p.state.work.filter((w) => w.status !== 'done'), 'tester'),
  });
  assert.equal(first.cards.length, 3);
  assert.deepEqual(first.recent, ['The title of w3', 'The title of w1']);
  assert.equal(p.state.reads, 1, 'the cards and the titles come from one read of the inputs');
  // The poll after it: nothing new, no transcript read, the same cards and titles.
  const cursor = first.chat.at(-1)!.seq;
  const again = forMe(sources, ME, cursor);
  assert.deepEqual(again, { ...first, chat: [] });
  assert.equal(f.reads(), 1);
  assert.equal(p.state.reads, 1);
  // Someone with no orchestrator here: no chat, no transcript read for them, and only their own request's title.
  const other = forMe(sources, { ...OTHER, role: 'member' }, 0);
  assert.deepEqual(other.orchestrator, null);
  assert.deepEqual(other.chat, []);
  assert.deepEqual(other.recent, ['The title of w2']);
  assert.equal(f.reads(), 1);
});

test("w8945: the portal's entry answers its own ledger's requests, the project's the rest", (t) => {
  const f = fixture();
  t.after(f.done);
  const p = project();
  p.state.work.find((w) => w.id === 'w3')!.ledger = 'portal';
  const sources = { project: 'a-project', chat: new ChatRead(f.store), waiting: p.waiting, orchestratorOf: () => undefined };
  assert.deepEqual(forMe({ ...sources, portal: true }, ME, 0).recent, ['The title of w3']);
  assert.deepEqual(forMe(sources, ME, 0).recent, ['The title of w1']);
});

test('PermissionAnswers (w9012): each person reads only their own workers\' answers and their own, and old ones go', () => {
  let now = Date.parse('2026-12-10T04:00:00Z');
  const a = new PermissionAnswers(() => now);
  a.record({ sessionId: 's1', requestId: 'r1', at: '2026-12-10T03:59:00Z', allow: true, by: { userId: 'Sam', displayName: 'Sam' }, audience: ['ben'] });
  a.record({ sessionId: 's2', requestId: 'r2', at: '2026-12-10T03:59:30Z', allow: false, by: { userId: 'ben', displayName: 'Ben' }, audience: ['ben'] });
  // Ben's worker answered by Sam names Sam; Ben's own answer names nobody.
  assert.deepEqual(a.of('Ben'), [
    { sessionId: 's1', requestId: 'r1', at: '2026-12-10T03:59:00Z', allow: true, by: 'Sam' },
    { sessionId: 's2', requestId: 'r2', at: '2026-12-10T03:59:30Z', allow: false },
  ]);
  // Sam answered the first, so sees it; another person sees neither.
  assert.deepEqual(a.of('sam').map((x) => x.requestId), ['r1']);
  assert.deepEqual(a.of('juggler'), []);
  now += 4 * 24 * 60 * 60_000;
  assert.deepEqual(a.of('ben'), []);
});

test('forMe (w9012): answers only when there are some', () => {
  const sources = { project: 'p', chat: { lines: () => [] } as never, waiting: { inputs: () => ({ sessions: [], work: [], delegations: [], reviewers: [] }) } as never, orchestratorOf: () => undefined };
  const me = { userId: 'ben', displayName: 'Ben', role: 'owner' } as never;
  assert.equal('answered' in forMe(sources, me, 0), false);
  const answered = [{ sessionId: 's', requestId: 'r', at: '2026-12-10T04:00:00Z', allow: true }];
  assert.deepEqual(forMe({ ...sources, answered: () => answered }, me, 0).answered, answered);
});

test('decidedDelegations (w9012): the delegations decided lately, how, and by whom unless the reader', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const base = { agentId: 'a', agentName: 'PR reviewer', title: 't', task: 't', createdAt: '2026-12-10T10:00:00Z' };
  const ben = { userId: 'Ben', displayName: 'Ben' };
  const sam = { userId: 'sam', displayName: 'Sam' };
  const all = [
    { ...base, id: 'd1', status: 'approved' as const, decidedAt: '2026-12-10T11:00:00Z', approvedBy: ben },
    { ...base, id: 'd2', status: 'approved' as const, decidedAt: '2026-12-10T10:30:00Z', approvedBy: sam },
    { ...base, id: 'd3', status: 'approved' as const, decidedAt: '2026-12-10T10:40:00Z', autoApproved: true },
    { ...base, id: 'd4', status: 'rejected' as const, decidedAt: '2026-12-10T10:50:00Z' },
    { ...base, id: 'd5', status: 'pending' as const },
    // Older than the keep: left out.
    { ...base, id: 'd6', status: 'approved' as const, decidedAt: '2026-12-01T10:00:00Z', approvedBy: sam },
  ];
  assert.deepEqual(decidedDelegations(all, 'ben', now), [
    { delegationId: 'd2', approved: true, by: 'Sam' },
    { delegationId: 'd3', approved: true, auto: true },
    { delegationId: 'd4', approved: false },
    { delegationId: 'd1', approved: true },
  ]);
});

test('w11141: inputs read in steps: one read for all who wait, kept from when it began, and a failed one is asked again', async () => {
  const p = project();
  let slow = 0;
  let open: () => void = () => {};
  let fail = false;
  const inputs = p.waiting.inputs();
  const w = new WaitingRead(
    () => ((p.state.reads += 1), inputs),
    () => p.state.now,
    async () => {
      slow += 1;
      await new Promise<void>((r) => (open = r));
      if (fail) throw new Error('the read failed');
      return inputs;
    },
  );
  p.state.reads = 0;
  const two = Promise.all([w.ready(), w.ready()]);
  assert.equal(slow, 1);
  p.state.now += 1000;
  open();
  await two;
  assert.deepEqual(w.onYou(ME, O), p.fresh(ME, true, O));
  await w.ready();
  assert.deepEqual([slow, p.state.reads], [1, 0], 'answered from the read in steps');

  // Kept from when the read began, not from when it ended.
  p.state.now = T0 + WAITING_KEEP_MS + 1;
  const again = w.ready();
  assert.equal(slow, 2);
  // Someone who cannot wait reads at once; the older read in steps does not replace theirs.
  p.state.now += 10;
  w.inputs();
  assert.equal(p.state.reads, 1);
  open();
  await again;
  p.state.now += WAITING_KEEP_MS;
  w.inputs();
  assert.equal(p.state.reads, 1, 'the newer read is the one kept');

  p.state.now += 1;
  fail = true;
  const failed = w.ready();
  open();
  await assert.rejects(failed, /the read failed/);
  fail = false;
  const last = w.ready();
  assert.equal(slow, 4);
  open();
  await last;
});

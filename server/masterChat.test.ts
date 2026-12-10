import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atWork, failedRead, hotWait, legFor, mergeRead, opensAtLoad, readPace, settle, type HeldProject, type PendingSend } from '../shared/masterChat.ts';
import type { ForMe, ForMeCard, ForMeLine } from '../shared/forMe.ts';

// w8938: how a project's read joins what the All projects view holds. A read that changes nothing must answer the object
// it was given (the page then draws nothing), and a part that did not change must keep its own array.
const T = '2026-12-09T22:00:00.000Z';
const line = (seq: number, text = `line ${seq}`, from: ForMeLine['from'] = 'orchestrator'): ForMeLine => ({ seq, at: T, from, text });
const card = (key: string): ForMeCard => ({ kind: 'delegation', key, at: T, holds: true, delegationId: key });
const read = (over: Partial<ForMe> = {}): ForMe => ({ project: 'final-factory', orchestrator: { id: 'o1', status: 'idle' }, chat: [], cards: [], recent: [], ...over });
const held = (over: Partial<HeldProject> = {}): HeldProject => ({ orchestrator: { id: 'o1', status: 'idle' }, chat: [line(1), line(2)], cards: [card('d1')], recent: ['A request'], loaded: true, ...over });

test('mergeRead: a read that brings nothing new answers the same object', () => {
  const q = held();
  // The server sends equal cards and titles as new arrays on every read.
  const next = mergeRead(q, read({ cards: [card('d1')], recent: ['A request'], orchestrator: { id: 'o1', status: 'idle' } }), 200);
  assert.equal(next, q);
});

test('mergeRead: new lines join after the held ones, and the held line objects are kept', () => {
  const q = held();
  const next = mergeRead(q, read({ chat: [line(2, 'again'), line(3)], cards: [card('d1')], recent: ['A request'] }), 200);
  assert.notEqual(next, q);
  assert.deepEqual(
    next.chat.map((l) => l.seq),
    [1, 2, 3],
  );
  assert.equal(next.chat[0], q.chat[0]);
  assert.equal(next.chat[1], q.chat[1], 'a line held already is not replaced by its repeat');
  assert.equal(next.cards, q.cards, 'equal cards keep their array');
  assert.equal(next.recent, q.recent);
  assert.equal(next.orchestrator, q.orchestrator);
});

test('mergeRead: a change of status, cards or titles alone makes a new object and keeps the chat array', () => {
  const q = held();
  const busy = mergeRead(q, read({ orchestrator: { id: 'o1', status: 'running' }, cards: [card('d1')], recent: ['A request'] }), 200);
  assert.notEqual(busy, q);
  assert.equal(busy.orchestrator?.status, 'running');
  assert.equal(busy.chat, q.chat);
  const cards = mergeRead(q, read({ cards: [card('d1'), card('d2')], recent: ['A request'] }), 200);
  assert.deepEqual(
    cards.cards.map((c) => c.key),
    ['d1', 'd2'],
  );
  assert.equal(cards.chat, q.chat);
  const titles = mergeRead(q, read({ cards: [card('d1')], recent: ['Another'] }), 200);
  assert.deepEqual(titles.recent, ['Another']);
});

test('mergeRead: a new orchestrator replaces the chat; the first read of a project with nothing loads it once', () => {
  const q = held();
  const next = mergeRead(q, read({ orchestrator: { id: 'o2', status: 'idle' }, chat: [line(1, 'fresh')], cards: [card('d1')], recent: ['A request'] }), 200);
  assert.deepEqual(
    next.chat.map((l) => l.text),
    ['fresh'],
  );
  const empty = held({ orchestrator: null, chat: [], cards: [], recent: [], loaded: false });
  const first = mergeRead(empty, read({ orchestrator: null }), 200);
  assert.notEqual(first, empty);
  assert.equal(first.loaded, true);
  assert.equal(mergeRead(first, read({ orchestrator: null }), 200), first, 'the next read of the same nothing changes nothing');
});

test('mergeRead: keeps the newest lines only, and a read after a failure clears the error', () => {
  const q = held({ chat: [line(1), line(2), line(3)] });
  const next = mergeRead(q, read({ chat: [line(4), line(5)], cards: [card('d1')], recent: ['A request'] }), 4);
  assert.deepEqual(
    next.chat.map((l) => l.seq),
    [2, 3, 4, 5],
  );
  const down = failedRead(q, 'not running');
  assert.equal(down.error, 'not running');
  assert.equal(failedRead(down, 'not running'), down, 'the same failure again changes nothing');
  assert.notEqual(failedRead(down, 'no answer'), down);
  const back = mergeRead(down, read({ cards: [card('d1')], recent: ['A request'] }), 200);
  assert.equal(back.error, undefined);
  assert.equal(back.chat, q.chat);
});

// ---- a message on its way: shown at once, until its project's chat shows it.
const sending = (id: string, legs: PendingSend['legs']): PendingSend => ({ id, at: T, text: `message ${id}`, images: 0, voice: false, legs });
const lookup = (projects: Record<string, HeldProject>) => (id: string) => projects[id];

test('legFor: the floor is the last line held, and a project not read yet starts at nothing', () => {
  assert.deepEqual(legFor('ff', held()), { project: 'ff', orchestrator: 'o1', floor: 2, posted: false });
  assert.deepEqual(legFor('ff', held({ orchestrator: null, chat: [] })), { project: 'ff', orchestrator: null, floor: 0, posted: false });
  assert.deepEqual(legFor('gone', undefined), { project: 'gone', orchestrator: null, floor: 0, posted: false });
});

test('settle: a message stays until a new line of the person shows in its project, and nothing to drop answers the same list', () => {
  const q = held();
  const pending = [sending('a', [legFor('ff', q)])];
  assert.equal(settle(pending, lookup({ ff: q })), pending, 'no new line: the same list');
  // The orchestrator speaking is not the person's line.
  const spoke = held({ chat: [...q.chat, line(3)] });
  assert.equal(settle(pending, lookup({ ff: spoke })), pending);
  const shown = held({ chat: [...q.chat, line(3), line(4, 'message a', 'person')] });
  assert.deepEqual(settle(pending, lookup({ ff: shown })), []);
  // While its project is worked out it has no leg, and waits.
  const routing = [sending('r', [])];
  assert.equal(settle(routing, lookup({ ff: shown })), routing);
});

test('settle: each new line shows one message, oldest first; a line held before the send shows none', () => {
  const q = held({ chat: [line(1, 'earlier', 'person'), line(2)] });
  const pending = [sending('a', [legFor('ff', q)]), sending('b', [legFor('ff', q)])];
  assert.equal(settle(pending, lookup({ ff: q })), pending, "the person's earlier line is under the floor");
  const one = held({ chat: [...q.chat, line(3, 'message a', 'person')] });
  assert.deepEqual(
    settle(pending, lookup({ ff: one })).map((m) => m.id),
    ['b'],
  );
  const both = held({ chat: [...one.chat, line(4, 'message b', 'person')] });
  assert.deepEqual(settle(pending, lookup({ ff: both })), []);
});

test('settle: a message to two projects waits for each, and a new orchestrator counts every line as new', () => {
  const ff = held();
  const wm = held({ orchestrator: { id: 'w1', status: 'idle' }, chat: [line(7)] });
  const pending = [sending('a', [legFor('ff', ff), legFor('wm', wm)])];
  const ffShown = held({ chat: [...ff.chat, line(3, 'message a', 'person')] });
  const half = settle(pending, lookup({ ff: ffShown, wm }));
  assert.deepEqual(
    half.map((m) => m.legs.map((l) => l.project)),
    [['wm']],
  );
  // Wingman's orchestrator was made again: its numbers start at 1, under the floor of 7.
  const again = held({ orchestrator: { id: 'w2', status: 'running' }, chat: [line(1, 'message a', 'person')] });
  assert.deepEqual(settle(half, lookup({ ff: ffShown, wm: again })), []);
  // A project that left the tab bar keeps its message in the list (the send's own failure drops it).
  assert.equal(settle(pending, lookup({})), pending);
});

test('atWork: running and starting, not a held permission, a stopped one or a project that does not answer', () => {
  assert.equal(atWork(held({ orchestrator: { id: 'o1', status: 'running' } })), 'working');
  assert.equal(atWork(held({ orchestrator: { id: 'o1', status: 'starting' } })), 'starting');
  assert.equal(atWork(held({ orchestrator: { id: 'o1', status: 'waiting_permission' } })), undefined);
  assert.equal(atWork(held()), undefined);
  assert.equal(atWork(held({ orchestrator: null })), undefined);
  assert.equal(atWork(held({ orchestrator: { id: 'o1', status: 'running' }, error: 'not running' })), undefined);
});

test('hotWait: a second, four times a slow read, and never slower than the calm pace', () => {
  assert.equal(hotWait(0, 4000), 1000);
  assert.equal(hotWait(40, 4000), 1000);
  assert.equal(hotWait(600, 4000), 2400);
  assert.equal(hotWait(5000, 4000), 4000);
});

test('readPace: quick only for a person who is there and a project that is busy; a minute while the page is not seen', () => {
  const q = { seen: true, there: true, busy: true, lastReadMs: 40 };
  assert.equal(readPace(q, 4000, 60_000), 1000);
  assert.equal(readPace({ ...q, lastReadMs: 600 }, 4000, 60_000), 2400);
  assert.equal(readPace({ ...q, busy: false }, 4000, 60_000), 4000);
  // A view left open with nobody at it: the calm pace, however long its orchestrators work.
  assert.equal(readPace({ ...q, there: false }, 4000, 60_000), 4000);
  assert.equal(readPace({ ...q, seen: false }, 4000, 60_000), 60_000);
});

test('opensAtLoad: a reload and Back or Forward come back to the view; a link, a typed address or a bookmark shows its target', () => {
  assert.equal(opensAtLoad(true, 'reload'), true);
  assert.equal(opensAtLoad(true, 'back_forward'), true);
  assert.equal(opensAtLoad(true, 'navigate'), false);
  // A page the browser loaded ahead of a typed address is a load that goes somewhere too.
  assert.equal(opensAtLoad(true, 'prerender'), false);
  // A browser that does not say how the page was loaded keeps the view, as every load did before.
  assert.equal(opensAtLoad(true, undefined), true);
  // The view was not open: no load opens it.
  for (const kind of ['reload', 'back_forward', 'navigate', undefined]) assert.equal(opensAtLoad(false, kind), false);
});

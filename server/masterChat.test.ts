import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failedRead, mergeRead, type HeldProject } from '../shared/masterChat.ts';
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

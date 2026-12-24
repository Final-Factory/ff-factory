import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactionSummaries, describeSummary, SUMMARY_PAGE_CHARS, summarySections } from './compactionSummary.ts';

const line = (uuid: string, text: string, extra: object = {}) =>
  JSON.stringify({ type: 'user', uuid, timestamp: `2026-12-24T0${uuid.length}:00:00Z`, isCompactSummary: true, message: { role: 'user', content: text }, ...extra });

const SUMMARY = ['This session is being continued.', '1. Primary Request and Intent:', 'Sam asked for blue lamps.', '1. first, order lamps. Then paint', '2. Holds:', '- Sam holds the lamp release.'].join('\n');

test('w10887: summaries are read oldest first, once each, never a subagent\'s, past a cut first line', () => {
  const jsonl = ['{"isCompactSummary":true,"mess', line('a', 'one'), line('a', 'one'), JSON.stringify({ type: 'user', message: { content: 'the word "isCompactSummary" in a chat' } }), line('bbb', 'side', { isSidechain: true }), line('bb', 'x', { message: { content: [{ type: 'text', text: 'two' }] } })].join('\n');
  assert.deepEqual(compactionSummaries(jsonl).map((s) => s.text), ['one', 'two']);
});

test('w10887: sections add up to the whole text, and a numbered line of prose is no heading', () => {
  const s = summarySections(SUMMARY);
  assert.deepEqual(s.map((x) => x.name), ['(opening)', 'Primary Request and Intent', 'Holds']);
  assert.equal(s.reduce((n, x) => n + x.chars, 0), SUMMARY.length);
});

test('w10887: a long summary comes in pages that join to the whole; a number past the oldest says how many there are', () => {
  const long = `${SUMMARY}\n${'lamp '.repeat(SUMMARY_PAGE_CHARS / 4)}`;
  const all = [{ at: '2026-12-24T01:00:00Z', text: 'old' }, { at: '2026-12-24T02:00:00Z', text: long }];
  const body = (t: string) => t.slice(t.indexOf(':\n', t.indexOf('\nText, characters')) + 2);
  const one = describeSummary(all, 1);
  assert.match(one, /next page: offset 40000/);
  assert.equal(body(one) + body(describeSummary(all, 1, SUMMARY_PAGE_CHARS)), long);
  assert.match(describeSummary(all, 2), /\nold$/);
  assert.match(describeSummary(all, 3), /Only 2 /);
  assert.match(describeSummary([], 1), /No compaction summary/);
});

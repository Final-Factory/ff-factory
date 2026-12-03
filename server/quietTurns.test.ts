import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTrivialReply, quietChatOn, quietSeqs } from '../shared/quietTurns.ts';
import type { TranscriptEvent } from '../shared/types.ts';

// w7859: which turns a person's quiet chat hides. Harness texts follow the server's templates (shared/notices.ts).
const T = '2026-12-03T03:00:00.000Z';
let n = 0;
const user = (text: string, from: 'human' | 'orchestrator' | 'system' = 'system'): TranscriptEvent => ({ seq: ++n, t: T, kind: 'user', text, from });
const say = (text: string): TranscriptEvent => ({ seq: ++n, t: T, kind: 'assistant', text });
const tool = (name: string, input: unknown = {}): TranscriptEvent => ({ seq: ++n, t: T, kind: 'tool_use', toolUseId: `t${n}`, name, input });
const done = (ok = true): TranscriptEvent => ({ seq: ++n, t: T, kind: 'result', ok, text: '', costUsd: 0, turns: 1, durationMs: 1 });
const seqs = (evs: TranscriptEvent[]) => evs.map((e) => e.seq);

const DISPATCH = '[dispatch] w7001 "Fix the belt" (for Lothsahn): started worker ab12cd34 in m5/agent3.';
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
  for (const t of ['[for you] -', 'Done: w7001 merged.', 'No.', 'Yes', 'ok, merged #12', '1']) assert.ok(!isTrivialReply(t), t);
});

test('the setting is per person and off unless true', () => {
  assert.equal(quietChatOn({ lothsahn: true }, 'lothsahn'), true);
  assert.equal(quietChatOn({ lothsahn: true }, 'ben'), false);
  assert.equal(quietChatOn({ lothsahn: 'yes' }, 'lothsahn'), false);
  assert.equal(quietChatOn(undefined, 'lothsahn'), false);
  assert.equal(quietChatOn({ lothsahn: true }, undefined), false);
});

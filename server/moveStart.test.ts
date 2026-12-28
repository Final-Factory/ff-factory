import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handOffNow, keepSummary, keptSummary, settleMove, type MoveDeps } from './moveStart.ts';
import { tmpDir } from './testTmp.ts';
import type { SessionInfo, TranscriptEvent } from '../shared/types.ts';

// w11755: the mark a move leaves on the session, and when the old conversation is good to go on with.

const T0 = Date.parse('2026-12-20T10:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
let seq = 0;
const ev = (min: number, e: Record<string, unknown>) => ({ seq: ++seq, t: at(min), ...e }) as unknown as TranscriptEvent;
const chat = (more: Partial<SessionInfo> = {}) => ({ id: 'c', sdkSessionId: 'claude-1', ...more }) as SessionInfo;
const deps = (t: { after: (fn: () => void) => void }, events: TranscriptEvent[], more: Partial<MoveDeps> = {}): MoveDeps => ({
  dataDir: tmpDir('ffsb-w11755-start-', t),
  store: { readTranscript: (_id, limit = Infinity) => events.slice(-limit), imagePath: () => undefined },
  claudeFile: () => undefined,
  ...more,
});
const asked = ev(0, { kind: 'user', from: 'human', uuid: 'u1', text: 'heron' });
const answer = ev(1, { kind: 'assistant', text: 'noted' });

test('back before the other side was asked anything new: the old conversation goes on, with no hand-off', (t) => {
  const info = chat();
  settleMove(info, true, true, T0 + 10 * 60_000);
  assert.equal(info.sdkSessionId, undefined);
  settleMove(info, false, true, T0 + 40 * 60_000);
  const again = ev(11, { kind: 'user', from: 'human', uuid: 'u2', text: 'coming again' });
  const gone = structuredClone(info);
  assert.equal(handOffNow(info, new Set(['u2']), deps(t, [asked, answer, again], { claudeFile: () => '/none/claude-1.jsonl' })), undefined);
  assert.equal(info.sdkSessionId, 'claude-1');
  assert.equal(info.handOff, undefined);
  assert.match(handOffNow(gone, new Set(['u2']), deps(t, [asked, answer, again]))!.text, /heron/, 'a conversation its runtime lost is never resumed');
});

test('back after the other side said something or took a message: a new hand-off, never the stale conversation', (t) => {
  for (const missed of [ev(12, { kind: 'assistant', text: 'half an answer' }), ev(12, { kind: 'user', from: 'human', uuid: 'u3', text: 'left behind' })]) {
    const info = chat();
    settleMove(info, true, true, T0 + 10 * 60_000);
    settleMove(info, false, true, T0 + 40 * 60_000);
    const h = handOffNow(info, new Set(), deps(t, [asked, answer, missed]));
    assert.match(h!.text, /half an answer|left behind/);
    assert.equal(info.sdkSessionId, undefined);
    assert.ok(info.handOff, 'owed until this side answers');
  }
});

test('what the left conversation measured does not start a compaction of the new one', () => {
  const info = chat({ contextTokens: 190_000, compactOwed: { at: at(0) } as never });
  settleMove(info, true, true);
  assert.equal(info.contextTokens, undefined);
  assert.equal(info.compactOwed, undefined);
});

test('a chat nothing was said in moves with no hand-off', (t) => {
  const info = chat({ sdkSessionId: undefined });
  settleMove(info, true, true);
  assert.equal(handOffNow(info, new Set(), deps(t, [])), undefined);
});

test("the ops worker's hand-off holds its open job only", (t) => {
  const info = chat({ kind: 'ops' });
  settleMove(info, true, true, T0 + 100 * 60_000);
  const d = deps(t, [asked, answer, ev(90, { kind: 'user', from: 'orchestrator', uuid: 'j', text: 'Restart the runner' }), ev(91, { kind: 'assistant', text: 'restarted' })], { opsSince: at(90) });
  const { text } = handOffNow(info, new Set(), d)!;
  assert.doesNotMatch(text, /heron|agent_transcript/);
  assert.match(text, /Restart the runner[\s\S]*restarted/);
});

test('a hand-off that cannot be written still starts the chat, and says where to read', (t) => {
  const info = chat();
  settleMove(info, true, true);
  const d = deps(t, []);
  d.store.readTranscript = () => {
    throw new Error('disk');
  };
  assert.match(handOffNow(info, new Set(), d)!.text, /could not write down the conversation so far .*disk[\s\S]*agent_transcript/);
});

test('the kept summary survives a restart', async (t) => {
  const { dataDir } = deps(t, []);
  keepSummary(dataDir, 'c', { at: at(0), text: 'S', runtime: 'agy' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(keptSummary(dataDir, 'c')?.text, 'S');
});

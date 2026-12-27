// w11647: lines a computer sends once more, or under a number the portal used itself (Store.appendRemote): each is kept once, and a
// change to one finds it, also after the portal started again.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { TranscriptEvent } from '../shared/types.ts';
import { Store } from './store.ts';
import { tmpDir } from './testTmp.ts';

const at = (s: number) => `2025-01-01T00:00:0${s}.000Z`;
const result = (seq: number, id: string, t = at(0)) => ({ seq, t, kind: 'tool_result', toolUseId: id, isError: false, text: `output of ${id}` }) as TranscriptEvent;
const permission = { seq: 2, t: at(1), kind: 'permission', requestId: 'p1', toolName: 'Bash', input: {} } as unknown as TranscriptEvent;
const shown = (s: Store) =>
  s.readTranscript('a').map((e) => {
    const x = e as unknown as Record<string, unknown>;
    return `${x.seq} ${x.toolUseId ?? x.requestId ?? 'own'}${x.decision ? ` ${x.decision}` : ''}`;
  });
/** A transcript that has the computer's line 1, and a line of the portal's own under 2. */
function moved(t: TestContext) {
  const dir = tmpDir('ff-remote-lines-', t);
  const s = new Store(dir);
  s.appendRemote('a', result(1, 'first', at(3)));
  s.append('a', { kind: 'system', text: 'moved' } as never);
  return { s, dir };
}

test('w11647: a line after a renumbered one of the same millisecond is another line, not the same again', async (t) => {
  const { s } = moved(t);
  s.appendRemote('a', result(2, 'A'));
  assert.equal(await s.transcriptSaved('a'), true);
  s.appendRemote('a', result(3, 'B'));
  assert.equal(await s.transcriptSaved('a'), true);
  assert.deepEqual(shown(s), ['1 first', '2 own', '3 A', '4 B']);
  for (const again of [result(2, 'A'), result(3, 'B')]) s.appendRemote('a', again);
  await s.transcriptSaved('a');
  assert.deepEqual(shown(s), ['1 first', '2 own', '3 A', '4 B'], 'both once more, after a link that died');
});

test('w11647: a renumbered line that was changed since is still known when it comes again', async (t) => {
  const { s } = moved(t);
  for (let i = 0; i < 3; i++) {
    s.appendRemote('a', permission);
    s.amendRemote('a', 2, { decision: 'allow' } as never);
    await s.transcriptSaved('a');
  }
  assert.deepEqual(shown(s), ['1 first', '2 own', '3 p1 allow']);
});

test('w11647: a change to a renumbered line finds it after the portal started again', async (t) => {
  const { s, dir } = moved(t);
  s.appendRemote('a', permission);
  await s.transcriptSaved('a');
  s.flush();
  await s.saved();
  const next = new Store(dir);
  next.amendRemote('a', 2, { decision: 'allow' } as never);
  await next.transcriptSaved('a');
  assert.deepEqual(shown(next), ['1 first', '2 own', '3 p1 allow']);
});

test('w11647: the same lines twice in one batch are kept once', async (t) => {
  const s = new Store(tmpDir('ff-remote-lines-', t));
  s.appendRemote('a', result(1, 'first', at(3)));
  for (let i = 0; i < 2; i++) for (const e of [result(1, 'first', at(3)), result(2, 'A', at(4)), result(3, 'B', at(5))]) s.appendRemote('a', e);
  await s.transcriptSaved('a');
  assert.deepEqual(shown(s), ['1 first', '2 A', '3 B']);
});

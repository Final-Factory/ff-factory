import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { checkLane } from './checkLane.ts';
import { scrubAtStart } from './scrubSecrets.ts';
import { bus, Store } from './store.ts';
import { fileWrites } from './writeLane.ts';

// w11167: the transcript's readers while its lines are on their way to the disk. This file's process writes on the thread.
fileWrites.offLoop();

function store(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-store-writes-'));
  t.after(async () => {
    await fileWrites.idle();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const s = new Store(dir);
  const f = path.join(dir, 'transcripts', 's1.jsonl');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  return { s, f };
}
const line = (seq: number, kind = 'system') => `${JSON.stringify({ seq, t: 'x', kind, text: `line ${seq}` })}\n`;
const lines = (n: number, kind?: string) => Array.from({ length: n }, (_, i) => line(i + 1, kind)).join('');

test('w11167: a change of a line that meets the thread bringing a compressed transcript back keeps the lines before it', async (t) => {
  const { s, f } = store(t);
  fs.writeFileSync(`${f}.gz`, zlib.gzipSync(lines(50)));
  const read = fs.readFileSync;
  t.after(() => (fs.readFileSync = read));
  // The thread is done between this reader's look at the plain file and its look at the .gz.
  let raced = false;
  fs.readFileSync = ((p: string, ...o: []) => {
    if (p === `${f}.gz` && !raced) {
      raced = true;
      fs.writeFileSync(f, lines(50));
      fs.rmSync(p);
    }
    return read(p, ...o);
  }) as typeof fs.readFileSync;
  void fileWrites.appendLines(f, line(51));
  s.amend('s1', 50, { text: 'changed-50' });
  s.amend('s1', 51, { text: 'changed-51' });
  fs.readFileSync = read;
  await fileWrites.idle();
  const all = s.readTranscript('s1');
  assert.ok(raced);
  assert.equal(all.length, 51);
  assert.equal((all[49] as { text?: string }).text, 'changed-50');
  assert.equal((all[50] as { text?: string }).text, 'changed-51');
});

test('w11167: a change is not written over a transcript that could not be read; it waits for the line and is made then', async (t) => {
  const { s, f } = store(t);
  fs.writeFileSync(f, lines(3));
  const read = fs.readFileSync;
  t.after(() => (fs.readFileSync = read));
  fs.readFileSync = ((p: string, ...o: []) => {
    if (p === f) throw Object.assign(new Error('gone just now'), { code: 'ENOENT' });
    return read(p, ...o);
  }) as typeof fs.readFileSync;
  void fileWrites.appendLines(f, line(4));
  s.amend('s1', 4, { text: 'changed' });
  fs.readFileSync = read;
  await fileWrites.idle();
  await new Promise((r) => setImmediate(r));
  await fileWrites.idle();
  assert.deepEqual(s.readTranscript('s1').map((e) => (e as { text?: string }).text), ['line 1', 'line 2', 'line 3', 'changed']);
});

test('w11167: results are counted with those on their way, each once, and a removed transcript stays removed', async (t) => {
  const { s, f } = store(t);
  fs.writeFileSync(f, lines(5, 'result'));
  void fileWrites.appendLines(f, line(6, 'result'));
  void fileWrites.appendLines(f, line(7, 'result'));
  assert.equal(s.countResults('s1'), 7);
  assert.equal(s.countResults('s1', 2), 2);
  // the thread has written the first of them, and its answer has not arrived
  fs.appendFileSync(f, '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  assert.equal(s.countResults('s1'), 7);
  s.deleteTranscript('s1');
  assert.ok(!s.hasTranscript('s1'));
  assert.deepEqual(s.readTranscript('s1'), []);
  await fileWrites.idle();
  assert.ok(!fs.existsSync(f));
});

test('w11167: the scrub of a transcript is not undone by a change of it that waits for a disk that hangs', { timeout: 120_000 }, async (t) => {
  const { s, f } = store(t);
  const data = path.dirname(path.dirname(f));
  const stall = path.join(data, 'stall');
  const thread = path.join(data, 'thread.mjs');
  const here = (n: string) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, n)).href);
  fs.writeFileSync(thread, `
import fs from 'node:fs';
const { FILE_WRITES } = await import(${here('fileWriteOps.ts')});
const { serveChecks } = await import(${here('checkLane.ts')});
const cell = new Int32Array(new SharedArrayBuffer(4));
serveChecks(Object.fromEntries(Object.entries(FILE_WRITES).map(([op, run]) => [op, (...a) => {
  while (fs.existsSync(${JSON.stringify(stall)})) Atomics.wait(cell, 0, 0, 5);
  return run(...a);
}])));
`);
  await fileWrites.idle();
  const held = fileWrites as unknown as { lane: ReturnType<typeof checkLane> };
  const real = held.lane;
  const slow = (held.lane = checkLane(pathToFileURL(thread), 'the test write thread', 'w11167') as never) as typeof real;
  t.after(async () => {
    fs.rmSync(stall, { force: true });
    await fileWrites.idle();
    held.lane = real;
    await slow.stopForTests();
  });
  const secret = `ghp_${'Ab3dE6gH9jK2mN5pQ8rS1tU4vW7xY0zA1bC2'}`;
  fs.writeFileSync(f, `${JSON.stringify({ seq: 1, t: 'x', kind: 'user', text: secret })}\n${line(2)}`);
  fs.writeFileSync(stall, '');
  void fileWrites.write(path.join(data, 'other.json'), '{}');
  s.amend('s1', 2, { text: 'changed' });
  assert.ok(!fileWrites.writing(f) && fileWrites.pending(f)?.amends?.length === 1, 'the change waits in the write lane');
  const scrub = scrubAtStart(data, () => {}, { force: true });
  setTimeout(() => fs.rmSync(stall, { force: true }), 6000); // the scrub's thread has had time to ask for its swap
  await scrub;
  await fileWrites.idle();
  const now = fs.readFileSync(f, 'utf8');
  assert.ok(now.includes('changed') && !now.includes(secret));
});

test('w11850: amend on a multi-megabyte transcript streams the replacement without reading the whole file into a string', async (t) => {
  const { s, f } = store(t);
  // Build a >2.5 MB transcript (spanning multiple 1 MB streaming chunks).
  const pad = 'x'.repeat(20_000);
  const rows: string[] = [];
  for (let i = 1; i <= 140; i++) {
    rows.push(`${JSON.stringify({ seq: i, t: '2026-12-29T00:00:00Z', kind: 'system', text: `row-${i}-${pad}` })}\n`);
  }
  rows.push(`${JSON.stringify({ seq: 141, t: '2026-12-29T00:00:01Z', kind: 'permission', requestId: 'req-1', toolName: 'Edit', input: {} })}\n`);
  fs.writeFileSync(f, rows.join(''));
  assert.ok(fs.statSync(f).size > 2.5 * 1024 * 1024);

  // Guard against any full-file readFileSync on the main thread during amend.
  const origRead = fs.readFileSync;
  let fullRead = false;
  fs.readFileSync = ((p: string, ...o: []) => {
    if (p === f) fullRead = true;
    return origRead(p, ...o);
  }) as typeof fs.readFileSync;
  t.after(() => (fs.readFileSync = origRead));

  // Two back-to-back amends on the same tail event (like decision + decidedBy) merge cleanly.
  s.amend('s1', 141, { decision: 'allow' } as never);
  s.amend('s1', 141, { decidedBy: { userId: 'lothsahn', displayName: 'Lothsahn' } } as never);
  // Also amend an early line across chunk boundaries.
  s.amend('s1', 2, { text: 'row-2-amended' });
  fs.readFileSync = origRead;

  assert.equal(fullRead, false, 'amend must not call readFileSync on a plain transcript');
  // Visible immediately via tailText before waiting for the write thread.
  const tailNow = s.readTranscript('s1', 2);
  assert.equal((tailNow.at(-1) as { decision?: string }).decision, 'allow');
  assert.equal((tailNow.at(-1) as { decidedBy?: { userId: string } }).decidedBy?.userId, 'lothsahn');

  await fileWrites.idle();
  const all = s.readTranscript('s1');
  assert.equal(all.length, 141);
  assert.equal((all[1] as { text?: string }).text, 'row-2-amended');
  assert.equal((all[0] as { text?: string }).text, `row-1-${pad}`);
  assert.equal((all[140] as { decision?: string }).decision, 'allow');
  assert.equal((all[140] as { decidedBy?: { userId: string } }).decidedBy?.userId, 'lothsahn');
});

test('w11850: back-to-back amends with mixed sent flags (portal decidedBy + remote mirror decision) preserve both fields', async (t) => {
  const { s, f } = store(t);
  fs.writeFileSync(
    f,
    `${JSON.stringify({ seq: 1, t: '2026-12-30T00:00:00Z', kind: 'permission', requestId: 'req-1', toolName: 'Bash', input: {} })}\n` +
      `${JSON.stringify({ seq: 5, sentAs: 2, t: '2026-12-30T00:00:01Z', kind: 'permission', requestId: 'req-2', toolName: 'Bash', input: {} })}\n`,
  );

  // Same seq (no sentAs): portal amends decidedBy (sent: false), then remote mirror amends decision (sent: true).
  s.amend('s1', 1, { decidedBy: { userId: 'lothsahn', displayName: 'Lothsahn' } } as never);
  s.amend('s1', 1, { decision: 'allow' } as never, { sent: true });
  // Shifted seq (sentAs: 2, portal seq: 5): portal amends decidedBy (sent: false), then remote mirror amends decision (sent: true).
  s.amend('s1', 5, { decidedBy: { userId: 'ben', displayName: 'Ben' } } as never);
  s.amend('s1', 2, { decision: 'deny' } as never, { sent: true });

  const now = s.readTranscript('s1');
  assert.equal((now[0] as { decision?: string }).decision, 'allow');
  assert.equal((now[0] as { decidedBy?: { userId: string } }).decidedBy?.userId, 'lothsahn');
  assert.equal((now[1] as { decision?: string }).decision, 'deny');
  assert.equal((now[1] as { decidedBy?: { userId: string } }).decidedBy?.userId, 'ben');

  await fileWrites.idle();
  const landed = s.readTranscript('s1');
  assert.equal((landed[0] as { decision?: string }).decision, 'allow');
  assert.equal((landed[0] as { decidedBy?: { userId: string } }).decidedBy?.userId, 'lothsahn');
  assert.equal((landed[1] as { decision?: string }).decision, 'deny');
  assert.equal((landed[1] as { decidedBy?: { userId: string } }).decidedBy?.userId, 'ben');
});

test('w11861: pending sent:false and sent:true amends on the same permission event merge without dropping decidedBy (with and without sentAs)', async (t) => {
  const { s, f } = store(t);
  const evPlain = { seq: 5, t: '2026-12-30T00:00:00Z', kind: 'permission', requestId: 'req-plain', toolName: 'Bash', input: {} };
  const evSentAs = { seq: 10, sentAs: 42, t: '2026-12-30T00:00:01Z', kind: 'permission', requestId: 'req-sentas', toolName: 'Bash', input: {} };
  const evReverse = { seq: 12, sentAs: 77, t: '2026-12-30T00:00:02Z', kind: 'permission', requestId: 'req-rev', toolName: 'Bash', input: {} };
  fs.writeFileSync(f, `${JSON.stringify(evPlain)}\n${JSON.stringify(evSentAs)}\n${JSON.stringify(evReverse)}\n`);

  const emitted: Record<string, unknown>[] = [];
  const onEvent = (e: { type: string; sessionId?: string; event?: unknown }) => {
    if (e.type === 'transcript' && e.sessionId === 's1') emitted.push(e.event as Record<string, unknown>);
  };
  bus.on('event', onEvent);
  t.after(() => bus.off('event', onEvent));

  const by = { userId: 'lothsahn', displayName: 'Lothsahn' };

  // Case 1: no sentAs — sent:false (decidedBy) followed immediately by sent:true (decision: allow) while still pending.
  s.amend('s1', 5, { decidedBy: by } as never);
  s.amend('s1', 5, { decision: 'allow' } as never, { sent: true });

  // Case 2: sentAs !== seq — sent:false by portal seq (10), then sent:true by daemon seq (42) while still pending.
  s.amend('s1', 10, { decidedBy: by } as never);
  s.amend('s1', 42, { decision: 'allow' } as never, { sent: true });

  // Case 3: reverse order with sentAs !== seq — sent:true by daemon seq (77), then sent:false by portal seq (12).
  s.amend('s1', 77, { decision: 'deny' } as never, { sent: true });
  s.amend('s1', 12, { decidedBy: by } as never);

  // Verify the emitted events (second amend of each pair) carry BOTH decidedBy and decision.
  assert.equal(emitted.length, 6);
  assert.equal(emitted[1].decision, 'allow');
  assert.deepEqual(emitted[1].decidedBy, by);
  assert.equal(emitted[3].decision, 'allow');
  assert.deepEqual(emitted[3].decidedBy, by);
  assert.equal(emitted[5].decision, 'deny');
  assert.deepEqual(emitted[5].decidedBy, by);

  // Verify immediate pending read and final on-disk transcript both keep both fields.
  await fileWrites.idle();
  const all = s.readTranscript('s1') as unknown as Record<string, unknown>[];
  assert.equal(all.length, 3);
  assert.equal(all[0].decision, 'allow');
  assert.deepEqual(all[0].decidedBy, by);
  assert.equal(all[1].decision, 'allow');
  assert.deepEqual(all[1].decidedBy, by);
  assert.equal(all[2].decision, 'deny');
  assert.deepEqual(all[2].decidedBy, by);
});

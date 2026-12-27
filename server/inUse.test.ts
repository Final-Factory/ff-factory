import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { collectUses, IN_USE, pointers, TranscriptScans, type UseSources } from './inUse.ts';

const NOW = Date.parse('2027-01-27T12:00:00Z');
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const ID = '0f3e1a2b-1111-4222-8333-444455556666';

function sources(t: { after(fn: () => void): void }, over: Record<string, unknown> = {}): UseSources & { root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inuse-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, sessions: () => [], work: () => [], standing: () => [], reports: () => [], keptAttachments: () => [], jsonFiles: [], memoryRoots: [], transcript: (id: string) => path.join(root, `${id}.jsonl`), now: () => NOW, ...over } as never;
}

test('w11647: pointers: attachment, picture, report, folder and file names, in every way a text writes them', () => {
  const p = (s: string) => [...pointers(s)].sort();
  assert.deepEqual(p('see att_k2m9x0q7p3a1.'), ['a:att_k2m9x0q7p3a1']);
  assert.ok(p(`![x](/api/uploads/s1/${ID})`).includes(`x:${ID}`));
  assert.ok(p('report r41, not bar41').includes('r:r41'));
  assert.ok(!p('bar41').length);
  assert.ok(p('/api/image?path=%2Fsrv%2Freview%2Fmisc%2Fcard.png').includes('f:misc/card.png'), 'percent-encoded');
  assert.ok(p('C:\\srv\\review\\misc\\card.png').includes('f:misc/card.png'), 'a Windows path');
  assert.ok(p(JSON.stringify('C:\\srv\\review\\new\\card.png')).includes('f:new/card.png'), 'a Windows path in JSON: "\\\\n" is no line end');
  assert.ok(p(JSON.stringify('look:\nreview/misc/My Shot (2).png')).includes('f:misc/my shot (2).png'), 'spaces and brackets');
  assert.ok(p('review/w12-topic/').includes('t:w12-topic'));
  assert.ok(p('copied att_k2m9x0q7p3a1_save.zip').includes('a:att_k2m9x0q7p3a1'), 'an id with its file name after it');
  for (const text of ['review/art-refs.', 'review/art-refs, and', '/srv/review/art-refs)', 'review/art-refs:', JSON.stringify('review/art-refs\nnext'), 'review/art-refs]', 'review/art-refs;x'])
    assert.ok(p(text).includes('t:art-refs'), `a folder's name before punctuation: ${text}`);
  for (const text of ['[art-refs/a.png]', 'pics:art-refs/a.png', 'b.png,art-refs/a.png', '![x](art-refs/a.png)']) assert.ok(p(text).includes('f:art-refs/a.png'), text);
  assert.ok(p('art-refs/My%20shot.png').includes('f:art-refs/my shot.png'), 'percent-encoded without a slash in it');
  assert.ok(p('art-refs/caf%C3%A9.png').includes('f:art-refs/café.png'), 'and beyond ASCII');
  assert.ok(p('art-refs/a&amp;b.png').includes('f:art-refs/a&b.png'), 'as HTML');
  assert.ok(p('look at before.png').includes('n:before.png'), 'a name alone');
  assert.ok(p('look at My shot.png').includes('n:my shot.png'), 'a name alone with a space');
});

test('w11647: each kind of use: open, blocked and stalled requests, cards, unfinished workers, jobs, standing agents, memory, reports, an unknown status', async (t) => {
  const att = (c: string) => `att_${c.repeat(12)}`;
  const src = sources(t, {
    sessions: () => [
      { id: 'run', kind: 'worker', status: 'running', lastActivityAt: ago(90) },
      { id: 'idle', kind: 'worker', status: 'idle', lastActivityAt: ago(40) },
      { id: 'ask', kind: 'worker', status: 'idle', lastActivityAt: ago(90), openAsks: [{ id: 'q', question: `this? ${att('b')}` }] },
      { id: 'wait', kind: 'orchestrator', status: 'idle', lastActivityAt: ago(1), waitingOn: { who: 'Ben', what: `look at ${att('c')}`, at: '' } },
      { id: 'ofopen', kind: 'worker', status: 'idle', lastActivityAt: ago(90) },
      { id: 'timed', kind: 'worker', status: 'idle', lastActivityAt: ago(90) },
      { id: 'nodate', kind: 'worker', status: 'idle', lastActivityAt: '' },
    ],
    work: () => [
      { id: 'w1', status: 'active', sessionIds: ['ofopen'], updatedAt: ago(90), note: att('d') },
      { id: 'w2', status: 'blocked', sessionIds: [], updatedAt: ago(90), note: att('e') },
      { id: 'w3', status: 'stalled', sessionIds: [], updatedAt: ago(90), note: att('f') },
      { id: 'w4', status: 'done', sessionIds: ['idle'], updatedAt: ago(35), note: att('g') },
      { id: 'w5', status: 'a-status-of-next-year', sessionIds: [], updatedAt: ago(90) },
    ],
    standing: () => [{ id: 'st', brief: `use ${att('h')}` }],
    reports: () => [{ id: 'r7', workId: 'w1', updatedAt: ago(90), attachments: [{ id: att('i') }] }, { id: 'r8', workId: 'w4', updatedAt: ago(80), attachments: [{ id: att('j') }] }],
    keptAttachments: () => [att('k')],
  });
  src.jsonFiles = [path.join(src.root, 'timers.json'), path.join(src.root, 'none.json')];
  fs.writeFileSync(src.jsonFiles[0], JSON.stringify([{ session: 'nope', text: att('l'), workId: 'w4000' }]));
  src.memoryRoots = [path.join(src.root, 'memory'), path.join(src.root, 'no-such')];
  fs.mkdirSync(path.join(src.root, 'memory', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(src.root, 'memory', 'deep', 'a.md'), `keep ${att('m')}`);
  fs.writeFileSync(path.join(src.root, 'run.jsonl'), `{"t":"${att('n')}"}\n`);
  fs.writeFileSync(path.join(src.root, 'ofopen.jsonl.gz'), zlib.gzipSync(`{"t":"${att('o')}"}\n`));
  fs.writeFileSync(path.join(src.root, 'idle.jsonl'), `{"t":"${att('p')}"}\n`);

  const { uses, unread } = await collectUses(src, new TranscriptScans());
  assert.deepEqual(unread, []);
  const kept = ['s:run', 's:ask', 's:ofopen', 's:nodate', 'w:w1', 'w:w2', 'w:w3', 'w:w5', 'w:w4000', ...'bcdefhiklmno'.split('').map((c) => `a:${att(c)}`)];
  assert.deepEqual(kept.filter((k) => uses.get(k) !== IN_USE), []);
  assert.equal(uses.get('s:idle'), Date.parse(ago(35)), 'its request closed after its last word');
  assert.equal(uses.get(`a:${att('g')}`), Date.parse(ago(35)));
  assert.equal(uses.get(`a:${att('j')}`), Date.parse(ago(35)), 'a report of a closed request, from when that closed');
  assert.equal(uses.get('s:wait'), 0, 'a chat that never ends holds what its card names, not all its old pictures');
  assert.equal(uses.has(`a:${att('p')}`), false, 'a finished worker’s transcript is not read');
});

test('w11647: a request merged into another is in use until that one ends, down a chain, and a ring of them ends', async (t) => {
  const w = (id: string, status: string, days: number, mergedInto?: string) => ({ id, status, sessionIds: [`of-${id}`], updatedAt: ago(days), mergedInto, note: `att_${id.slice(1).repeat(12)}` });
  const src = sources(t, {
    work: () => [w('w1', 'merged', 200, 'w2'), w('w2', 'merged', 150, 'w3'), w('w3', 'active', 100), w('w4', 'merged', 200, 'w5'), w('w5', 'done', 40), w('w6', 'merged', 90, 'w7'), w('w7', 'merged', 80, 'w6')],
  });
  const { uses } = await collectUses(src, new TranscriptScans());
  const end = (n: number) => [`w:w${n}`, `s:of-w${n}`, `a:att_${String(n).repeat(12)}`].map((k) => uses.get(k));
  for (const n of [1, 2, 3]) assert.deepEqual(end(n), [IN_USE, IN_USE, IN_USE], `w${n}`);
  assert.deepEqual(end(4), Array(3).fill(Date.parse(ago(40))), 'from the end of the one it went into');
  assert.deepEqual(end(6), Array(3).fill(Date.parse(ago(80))));
});

test('w11647: a source that cannot be read is named, and the others are still read', async (t) => {
  const src = sources(t, { sessions: () => [{ id: 'run', kind: 'worker', status: 'running', lastActivityAt: ago(1) }], standing: () => { throw new Error('no'); } });
  src.jsonFiles = [path.join(src.root, 'timers.json')];
  fs.writeFileSync(src.jsonFiles[0], '{half');
  src.memoryRoots = [path.join(src.root, 'a-file')];
  fs.writeFileSync(src.memoryRoots[0], '');
  fs.mkdirSync(path.join(src.root, 'run.jsonl'));
  const { uses, unread } = await collectUses(src, new TranscriptScans());
  assert.equal(unread.length, 4, unread.join('\n'));
  for (const w of [/standing agents: no/, /timers\.json/, /saved memory/, /transcript of run/]) assert.ok(unread.some((u) => w.test(u)), String(w));
  assert.equal(uses.get('s:run'), IN_USE);
});

test('w11647: a transcript is read where it grew, with a pointer across the old end; a rewritten one whole', async (t) => {
  const src = sources(t);
  const f = path.join(src.root, 'a.jsonl');
  const scans = new TranscriptScans();
  fs.writeFileSync(f, 'x att_aaaaaaaaaaaa att_bbbb');
  assert.deepEqual(await scans.tokens('a', f), ['a:att_aaaaaaaaaaaa']);
  fs.appendFileSync(f, 'bbbbbbbb end');
  assert.deepEqual([...(await scans.tokens('a', f))].sort(), ['a:att_aaaaaaaaaaaa', 'a:att_bbbbbbbbbbbb']);
  fs.writeFileSync(f, 'att_cccccccccccc');
  assert.deepEqual(await scans.tokens('a', f), ['a:att_cccccccccccc']);
  // A pointer across two slices of a long one.
  fs.writeFileSync(f, `${'y'.repeat(256 * 1024 - 8)} att_dddddddddddd`);
  assert.deepEqual(await scans.tokens('b', f), ['a:att_dddddddddddd']);
});

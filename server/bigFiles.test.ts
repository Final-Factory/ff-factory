import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { dataSizes } from './dataSizes.ts';
import { filePieces, lineBlocks } from './filePieces.ts';
import { SCRUB_MARKER, SCRUB_PROGRESS, SCRUB_VERSION, scrubAtStart } from './scrubSecrets.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w11540: what reads a transcript at start reads it a piece at a time. A project's portal under a 3 GB limit was killed at
 * every start: one 500 MB transcript, unzipped, decoded and split whole, took over 1 GB. Each job runs here in a process of
 * its own over one transcript of BIG bytes of text, and the bytes it holds outside the heap (file and unzipped content) are
 * sampled: whole, they are BIG or more. Counted by Node, not by the system, so a loaded machine changes nothing.
 */
const BIG = 128 << 20;
// Room for pieces the garbage collector has not taken back yet; one whole transcript is over it.
const HELD = 80 << 20;
const GHP = `ghp_${'FAKE'.repeat(8)}yVC9`;

/** One transcript of BIG bytes, compressed or not; with `secret`, its last line carries a token. */
function big(file: string, o: { gz?: boolean; secret?: boolean; bytes?: number } = {}) {
  const lines = Array.from({ length: 64 }, (_, i) => JSON.stringify({ seq: i, t: '2026-12-25T00:00:00.000Z', kind: 'tool_result', toolUseId: 'x', text: `belt ${i} ` + 'lorem ipsum '.repeat(1365) }) + '\n').join('');
  const block = Buffer.from(lines);
  const last = Buffer.from(JSON.stringify({ seq: 65, t: '2026-12-25T00:00:01.000Z', kind: 'assistant', text: `the reactor ${o.secret ? GHP : ''}` }) + '\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const n = Math.ceil((o.bytes ?? BIG) / block.length);
  // gzip members one after another are one gzip file
  const b = o.gz ? zlib.gzipSync(block, { level: 1 }) : block;
  const fd = fs.openSync(file, 'w');
  for (let i = 0; i < n; i++) fs.writeSync(fd, b);
  fs.writeSync(fd, o.gz ? zlib.gzipSync(last) : last);
  fs.closeSync(fd);
}

/** Run `job` (an async body, with `dir` and imports from server/) in a child process; the most bytes it held outside the heap. */
function heldBy(dir: string, job: string): number {
  const file = path.join(dir, 'job.mts');
  const at = (m: string) => JSON.stringify(new URL(m, import.meta.url).href);
  fs.writeFileSync(
    file,
    `const load = (m) => import(new URL(m, ${at('./')}).href);
const dir = ${JSON.stringify(dir)};
let most = 0;
const look = () => { most = Math.max(most, process.memoryUsage().arrayBuffers); };
// every allocation of a file-sized buffer is seen, however short it lives
for (const k of ['alloc', 'allocUnsafe', 'allocUnsafeSlow', 'concat']) { const f = Buffer[k]; Buffer[k] = (...a) => { const b = f.apply(Buffer, a); look(); return b; }; }
const timer = setInterval(look, 5);
${job}
look();
clearInterval(timer);
console.log('held ' + most);
process.exit(0);
`,
  );
  const r = spawnSync(process.execPath, ['--max-old-space-size=96', file], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return Number(/held (\d+)/.exec(r.stdout)![1]);
}

/** The start-up scan's own thread, run as the job's main one: its two messages are answered here. Leaves its outcome in `r`. */
const SCAN = `const wt = await import('node:worker_threads');
const { registerHooks } = await import('node:module');
const { EventEmitter } = await import('node:events');
const { commitScrubbed } = await load('./scrubSecrets.ts');
const port = new EventEmitter();
const finished = new Promise((r) => { port.postMessage = (m) => { if (m.commit) setImmediate(() => port.emit('message', commitScrubbed(m.commit))); if (m.done) r(m.done); }; });
globalThis.scrubPort = { parentPort: port, workerData: { dataDir: dir + '/data', values: [], fresh: false } };
registerHooks({ resolve: (s, c, next) => (s === 'node:worker_threads' && c.parentURL?.endsWith('scrubThread.ts') ? { url: 'data:text/javascript,export const { parentPort, workerData } = globalThis.scrubPort', shortCircuit: true } : next(s, c)) });
await load('./scrubThread.ts');
const r = await finished;`;

test('w11540: pieces of a file joined at line ends are the file again, plain, zipped and from an offset', async (t) => {
  const dir = tmpDir('pieces-', t);
  const text = Array.from({ length: 3000 }, (_, i) => `${i} ${'é'.repeat((i * 37) % 900)}`).join('\n');
  const f = path.join(dir, 'a.jsonl');
  fs.writeFileSync(f, text);
  fs.writeFileSync(`${f}.gz`, zlib.gzipSync(text));
  for (const min of [1, 100, 5000, 1 << 20, 1 << 23])
    for (const gz of [false, true]) {
      const got: string[] = [];
      for await (const b of lineBlocks(filePieces(gz ? `${f}.gz` : f, { gz }), min)) got.push(b.toString('utf8'));
      assert.equal(got.join(''), text);
      for (const b of got.slice(0, -1)) assert.ok(b.endsWith('\n') && Buffer.byteLength(b) >= min && b.lastIndexOf('\n', b.length - 2) < Buffer.byteLength(b) - 1);
    }
  const from: Buffer[] = [];
  for await (const p of filePieces(f, { start: 10, end: 50 })) from.push(p);
  assert.deepEqual(Buffer.concat(from), Buffer.from(text).subarray(10, 50));
  await assert.rejects(async () => {
    for await (const _ of filePieces(path.join(dir, 'none.gz'), { gz: true }));
  }, /ENOENT/);
});

test('w11540: the search index and a search hold a few MB of a transcript, whatever its size', (t) => {
  const dir = tmpDir('big-index-', t);
  big(path.join(dir, 't', 'a.jsonl'));
  big(path.join(dir, 't', 'b.jsonl.gz'), { gz: true });
  const held = heldBy(
    dir,
    `const { TranscriptIndex } = await load('./searchIndex.ts');
const x = new TranscriptIndex(dir + '/t');
await x.refresh();
if (x.stats().bytes < 2 * ${BIG}) throw new Error('not all indexed');
const r = await x.search({ words: ['reactor'], since: -Infinity, until: Infinity, limit: 5 });
if (r.hits.length !== 2) throw new Error('hits ' + r.hits.length);`,
  );
  t.diagnostic(`held ${(held / 1048576).toFixed(0)} MB`);
  assert.ok(held < HELD, `held ${(held / 1048576).toFixed(0)} MB`);
});

test('w11540: the start-up secret scan holds a few MB of a transcript, whatever its size, and masks it', (t) => {
  const dir = tmpDir('big-scrub-', t);
  big(path.join(dir, 'data/transcripts/a.jsonl'), { secret: true });
  big(path.join(dir, 'data/transcripts/b.jsonl.gz'), { gz: true, secret: true });
  const held = heldBy(
    dir,
    `${SCAN}
if (r.errors.length || r.total !== 2) throw new Error(JSON.stringify(r));`,
  );
  t.diagnostic(`held ${(held / 1048576).toFixed(0)} MB`);
  assert.ok(held < HELD, `held ${(held / 1048576).toFixed(0)} MB`);
  assert.ok(!fs.readFileSync(path.join(dir, 'data/transcripts/a.jsonl')).includes(GHP), 'masked');
  assert.ok(!zlib.gunzipSync(fs.readFileSync(path.join(dir, 'data/transcripts/b.jsonl.gz'))).includes(GHP), 'the zipped one too');
});

test('w11540: compressing an idle transcript and the spend jobs hold a few MB of it, whatever its size', (t) => {
  const dir = tmpDir('big-guard-', t);
  big(path.join(dir, 'data/transcripts/a.jsonl'));
  big(path.join(dir, 'data/transcripts/b.jsonl.gz'), { gz: true });
  const held = heldBy(
    dir,
    `const { gzipFile } = await load('./dataGuard.ts');
const { Store } = await load('./store.ts');
const store = new Store(dir + '/data');
const kinds = [];
for (const id of ['a', 'b']) {
  const e = await store.readSpendEvents(id, 2 * ${BIG});
  if (!e || e.length < 8000 || e.some((x) => x.text) || e[0].chars < 16000) throw new Error('events ' + e?.length);
}
if (await store.readSpendEvents('a', ${BIG} / 2) || await store.readSpendEvents('b', ${BIG} / 2)) throw new Error('over the limit, yet read');
const r = await gzipFile(dir + '/data/transcripts/a.jsonl');
if (!r || r.from < ${BIG}) throw new Error(JSON.stringify(r));
const last = await store.tailText('a', 1);
if (!String(last?.text ?? last).includes('the reactor')) throw new Error('tail');`,
  );
  t.diagnostic(`held ${(held / 1048576).toFixed(0)} MB`);
  assert.ok(held < HELD, `held ${(held / 1048576).toFixed(0)} MB`);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'data/transcripts')).sort(), ['a.jsonl.gz', 'a.jsonl.gz.tail', 'b.jsonl.gz']);
  const tail = fs.readFileSync(path.join(dir, 'data/transcripts/a.jsonl.gz.tail'), 'utf8');
  assert.equal(JSON.parse(tail.slice(0, tail.indexOf('\n'))).whole, false, 'the tail file says it is only the end');
});

test('w11540: a scan killed midway goes on where it stopped, and reads again only what changed', async (t) => {
  const dir = tmpDir('scrub-resume-', t);
  const tr = path.join(dir, 'transcripts');
  fs.mkdirSync(tr);
  const l = (text: string) => JSON.stringify({ seq: 1, text }) + '\n';
  for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(tr, `${n}.jsonl`), l(`fine ${n}`));
  const stamp = (n: string) => {
    const st = fs.statSync(path.join(tr, n));
    return `${st.ino} ${st.size} ${st.mtimeMs}`;
  };
  // What a kill leaves: a and b finished (b had two), the line of c cut short, and a masked copy half written by a process now gone.
  fs.writeFileSync(
    path.join(dir, SCRUB_PROGRESS),
    [JSON.stringify({ version: SCRUB_VERSION }), JSON.stringify([path.join('transcripts', 'a.jsonl'), stamp('a.jsonl'), 0]), JSON.stringify([path.join('transcripts', 'b.jsonl'), stamp('b.jsonl'), 2]), '["transcripts/c.js'].join('\n'),
  );
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(path.join(tr, `c.jsonl.scrub-${gone}.tmp`), 'half');
  // b was written to since: it is read again, and its old count goes.
  fs.appendFileSync(path.join(tr, 'b.jsonl'), l(`then ${GHP}`));
  const log: string[] = [];
  const r = await scrubAtStart(dir, (x) => log.push(x));
  assert.deepEqual([r!.resumed, r!.scanned, r!.total], [1, 2, 1]);
  assert.match(log[0], /^scanning 3 file\(s\), 0\.0 MB on disk, the largest 0\.0 MB; 1 done by an earlier start$/);
  assert.deepEqual(fs.readdirSync(tr).sort(), ['a.jsonl', 'b.jsonl', 'c.jsonl'], 'the half-written copy is gone');
  assert.ok(!fs.readFileSync(path.join(tr, 'b.jsonl'), 'utf8').includes(GHP));
  assert.equal(fs.existsSync(path.join(dir, SCRUB_PROGRESS)), false, 'the progress goes when the scan is done');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, SCRUB_MARKER), 'utf8')).redacted, 1);
});

test('w11540: the sizes a start logs are counts and sizes, never a name', async (t) => {
  const dir = tmpDir('data-sizes-', t);
  fs.mkdirSync(path.join(dir, 'transcripts'));
  fs.writeFileSync(path.join(dir, 'state.json'), 'x'.repeat(1048576));
  for (const [n, size] of [['a.jsonl', 1], ['b.jsonl', 3], ['c.jsonl.gz', 2], ['c.jsonl.gz.tail', 9]] as const) fs.writeFileSync(path.join(dir, 'transcripts', n), 'x'.repeat(size * 1048576));
  assert.equal(await dataSizes(dir), 'state.json 1.0 MB, work.json none, spend.json none; 2 plain transcript(s) (4.0 MB, the largest 3.0 MB), 1 compressed (2.0 MB, the largest 2.0 MB)');
});

test('w11540: what a start holds does not grow with how much history there is', (t) => {
  const dir = tmpDir('big-history-', t);
  const first = path.join(dir, 'data/transcripts/t0.jsonl');
  big(first, { bytes: 8 << 20 });
  // 384 MB in 48 transcripts: links to one file, so the test writes 8 MB
  for (let i = 1; i < 48; i++) fs.linkSync(first, path.join(dir, `data/transcripts/t${i}.jsonl`));
  const held = heldBy(
    dir,
    `const { Store } = await load('./store.ts');
const { TranscriptIndex } = await load('./searchIndex.ts');
const store = new Store(dir + '/data');
const x = new TranscriptIndex(dir + '/data/transcripts');
await x.refresh();
if (x.stats().bytes < 384 * 1048576) throw new Error('not all indexed: ' + x.stats().bytes);
${SCAN}
if (r.errors.length || r.scanned !== 48) throw new Error(JSON.stringify(r));`,
  );
  t.diagnostic(`held ${(held / 1048576).toFixed(0)} MB`);
  assert.ok(held < HELD, `held ${(held / 1048576).toFixed(0)} MB of 384 MB of history`);
});

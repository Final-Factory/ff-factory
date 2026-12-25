import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { FILE_WRITES, overlap } from './fileWriteOps.ts';
import { WriteLane, withPending } from './writeLane.ts';

const here = (f: string) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, f)).href);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function folder(t: TestContext) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-writes-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return d;
}

/**
 * The write thread on a disk of the test's: while `<dir>/stall` exists every step waits; the step that finds `<dir>/die` ends the
 * thread, `half` of its lines written; one that finds `<dir>/refuse` fails. `<dir>/ran` lists the steps that ran.
 */
function laneOn(t: TestContext, d: string) {
  const thread = path.join(d, 'thread.mjs');
  fs.writeFileSync(thread, `
import fs from 'node:fs';
import path from 'node:path';
const d = ${JSON.stringify(d)};
const { FILE_WRITES } = await import(${here('fileWriteOps.ts')});
const { serveChecks } = await import(${here('checkLane.ts')});
const cell = new Int32Array(new SharedArrayBuffer(4));
const has = (f) => fs.existsSync(path.join(d, f));
const steps = Object.fromEntries(Object.entries(FILE_WRITES).map(([op, run]) => [op, (...a) => {
  while (has('stall')) Atomics.wait(cell, 0, 0, 5);
  if (has('die')) {
    const half = fs.readFileSync(path.join(d, 'die'), 'utf8');
    fs.rmSync(path.join(d, 'die'));
    if (half) fs.appendFileSync(a[0], a[1].slice(0, Number(half)));
    process.exit(3);
  }
  if (op === 'image' && has('refuse-image')) {
    fs.rmSync(path.join(d, 'refuse-image'));
    throw Object.assign(new Error('in use'), { code: 'EPERM' });
  }
  if (op === 'appendLines' && has('refuse-all')) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
  if (op === 'appendLines' && has('refuse')) {
    fs.rmSync(path.join(d, 'refuse'));
    // as a full disk does: refused inside the step
    const real = fs.appendFileSync;
    fs.appendFileSync = () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
    try { return run(...a); } finally { fs.appendFileSync = real; }
  }
  fs.appendFileSync(path.join(d, 'ran'), op + ' ' + path.basename(String(a[0])) + '\\n');
  return run(...a);
}]));
serveChecks(steps);
`);
  const lane = new WriteLane(pathToFileURL(thread));
  lane.offLoop();
  t.after(() => lane.stopForTests());
  return lane;
}
const text = (f: string) => fs.readFileSync(f, 'utf8');
const flag = (d: string, name: string, what = '') => fs.writeFileSync(path.join(d, name), what);
const clear = (d: string, name: string) => fs.rmSync(path.join(d, name), { force: true });

test('w11167: while the disk hangs nothing here waits; a waiting save takes the newer content, waiting lines go as one, and all lands in order', async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  const a = path.join(d, 'a.json');
  const log = path.join(d, 'log.jsonl');
  const b = path.join(d, 'b.json');
  flag(d, 'stall');
  const t0 = performance.now();
  const saves = [lane.write(a, 'a1'), lane.write(a, 'a2'), lane.write(a, 'a3'), lane.appendLines(log, '1\n'), lane.appendLines(log, '2\n'), lane.write(b, 'b1'), lane.appendLines(log, '3\n'), lane.write(a, 'a4')];
  assert.ok(performance.now() - t0 < 500);
  await sleep(100);
  assert.ok(!fs.existsSync(a));
  assert.deepEqual(lane.pending(a), { whole: 'a4', landing: '', waiting: '' });
  assert.equal(withPending(undefined, lane.pending(log)), '1\n2\n3\n');
  assert.ok(lane.busy(log) && lane.busyBelow(d) && !lane.busyBelow(path.join(d, 'other')));
  const t1 = performance.now();
  await lane.landedWithin(a, 50);
  assert.ok(performance.now() - t1 < 2000 && lane.busy(a), 'a bounded wait ends though nothing landed');
  clear(d, 'stall');
  await Promise.all(saves);
  assert.equal(text(a), 'a4');
  assert.equal(text(`${a}.1`), 'a1', 'the versions between were never due');
  assert.equal(text(log), '1\n2\n3\n');
  assert.equal(text(path.join(d, 'ran')), 'write a.json\nwrite a.json\nappendLines log.jsonl\nwrite b.json\n');
  assert.equal(lane.pending(a), undefined);
});

test('w11167: settleSync puts everything on disk before it returns, and tells when it could not', async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  const a = path.join(d, 'a.json');
  const log = path.join(d, 'log.jsonl');
  void lane.write(a, 'a1');
  void lane.appendLines(log, '1\n');
  void lane.write(a, 'a2');
  void lane.appendLines(log, '2\n');
  assert.ok(lane.settleSync());
  assert.equal(text(a), 'a2');
  assert.equal(text(log), '1\n2\n');
  assert.ok(!lane.busy(a));
  flag(d, 'stall');
  const err = console.error;
  const told: string[] = [];
  console.error = (l: string) => told.push(l);
  try {
    const w = lane.write(a, 'a3');
    assert.equal(lane.settleSync(100), false);
    clear(d, 'stall');
    await w;
  } finally {
    console.error = err;
  }
  assert.match(told.join(), /1 \(a\.json\) did not reach the disk in 0 s/);
  assert.equal(text(a), 'a3');
});

test('w11167: lines the disk refused are tried again before the lines after them; a failed save is told', async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  const log = path.join(d, 'log.jsonl');
  flag(d, 'refuse');
  const one = lane.appendLines(log, '1\n');
  const two = lane.appendLines(log, '2\n');
  assert.ok(lane.settleSync());
  await Promise.all([one, two]);
  assert.equal(text(log), '1\n2\n');
  await assert.rejects(lane.write(path.join(d, 'none', 'x.json'), 'x'), { code: 'ENOENT' });
  await assert.rejects(lane.appendLines(path.join(d, 'none', 'deep', 'x.jsonl'), 'x\n'), { code: 'ENOENT' });
  assert.ok(!fs.existsSync(path.join(d, 'none')), 'a folder that is gone does not come back for a late line');
  await lane.idle();
});

test('w11167: a folder gone for a while costs the lines of that while, not every line after them', async (t) => {
  const d = folder(t);
  const cli = new WriteLane();
  for (const [lane, sub] of [[laneOn(t, d), 'one'], [cli, 'two']] as const) {
    const log = path.join(d, sub, 'in', 'log.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    await lane.appendLines(log, '1\n');
    fs.renameSync(path.join(d, sub), path.join(d, 'away'));
    await assert.rejects(lane.appendLines(log, '2\n'), { code: 'ENOENT' });
    fs.renameSync(path.join(d, 'away'), path.join(d, sub));
    await lane.appendLines(log, '3\n');
    assert.equal(text(log), '1\n3\n');
  }
});

test('w11167: while the disk refuses a file: its readers go on, a stop names it, a rewrite takes its place, a removal ends it', async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  const log = path.join(d, 'log.jsonl');
  const gone = path.join(d, 'gone.jsonl');
  const b = path.join(d, 'b.json');
  await lane.appendLines(log, '1\n');
  await lane.appendLines(gone, '1\n');
  flag(d, 'refuse-all');
  const two = lane.appendLines(log, '2\n');
  const lost = lane.appendLines(gone, '2\n');
  await lane.landed(log); // refused, not on disk: a reader that waited until it is might wait forever
  assert.equal(text(log), '1\n');
  const err = console.error;
  const told: string[] = [];
  console.error = (l: string) => told.push(l);
  const other = lane.write(b, 'b1');
  try {
    assert.equal(lane.settleSync(300), false);
  } finally {
    console.error = err;
  }
  assert.match(told.join(), /2 \(log\.jsonl, gone\.jsonl\) did not reach the disk/);
  assert.equal(text(b), 'b1', 'the other files are not held up');
  await other;
  const three = lane.appendLines(log, '3\n');
  void lane.rewrite(log, '1\ntwo\n3\n');
  const whole = lane.rewrite(log, '1\nTWO\n3\n');
  const four = lane.appendLines(log, '4\n');
  assert.equal(withPending('1\n', lane.pending(log)), '1\nTWO\n3\n4\n');
  const removed = lane.remove(gone);
  assert.equal(withPending('1\n', lane.pending(gone)), undefined);
  clear(d, 'refuse-all');
  await Promise.all([two, three, whole, four, lost, removed]);
  assert.equal(text(log), '1\nTWO\n3\n4\n');
  await lane.idle();
  assert.ok(!fs.existsSync(gone), 'a line refused before the removal does not bring the file back');
  assert.equal(text(path.join(d, 'ran')).match(/rewrite/g)?.length, 1, 'rewrites that wait go as one');
});

test('w11167: a reader of lines that wait behind refused ones goes on, and a stop gives them up as soon as the refused ones', { timeout: 60_000 }, async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  const log = path.join(d, 'log.jsonl');
  flag(d, 'refuse-all');
  void lane.appendLines(log, '1\n');
  await lane.landed(log); // refused once
  void lane.appendLines(log, '2\n'); // waits behind it
  await lane.landed(log);
  const t0 = performance.now();
  assert.equal(lane.settleSync(50_000), false);
  assert.ok(performance.now() - t0 < 40_000, 'not the whole limit');
  clear(d, 'refuse-all');
  await lane.idle();
  assert.equal(text(log), '1\n2\n');
});

test('w11167: files that stay refused, each try slow, keep no other write from the disk at a stop', { timeout: 60_000 }, async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  for (const name of ['1.png', '2.png']) {
    const f = path.join(d, name);
    fs.mkdirSync(path.join(f, 'x'), { recursive: true }); // a folder where the image should go
    lane.run(f, 'image', d, f, new Uint8Array([1])).catch(() => {});
  }
  const good = path.join(d, 'state.json');
  void lane.write(good, '{}');
  const t0 = performance.now();
  assert.equal(lane.settleSync(50_000), false);
  assert.ok(performance.now() - t0 < 40_000, 'not the whole limit');
  assert.equal(text(good), '{}');
  // The lane still takes work. Not a path below 1.png: its image is tried again and lands as a file once the folder is gone (ENOTDIR).
  await lane.remove(good);
  assert.ok(!fs.existsSync(good));
  for (const name of ['1.png', '2.png']) fs.rmSync(path.join(d, name), { recursive: true });
  await lane.idle();
});

test('w11315: a file to remove whose folder is a file by now is gone already, and the files beside it still go', async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  const image = path.join(d, '1.png');
  const beside = path.join(d, 'beside.json');
  fs.writeFileSync(image, 'image');
  fs.writeFileSync(beside, '{}');
  await lane.remove(path.join(image, 'x', 'none'), beside); // POSIX: ENOTDIR; Windows: ENOENT
  assert.ok(!fs.existsSync(beside));
  assert.equal(text(image), 'image');
});

test('w11167: a line refused, then held for long and refused again still lands at a stop: held is not refused', { timeout: 60_000 }, async (t) => {
  const d = folder(t);
  const thread = path.join(d, 'thread.mjs');
  fs.writeFileSync(thread, `
const { FILE_WRITES } = await import(${here('fileWriteOps.ts')});
const { serveChecks } = await import(${here('checkLane.ts')});
let tries = 0;
serveChecks({ appendLines: (...a) => {
  if (++tries <= 2) {
    if (tries === 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 11_000);
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  }
  return FILE_WRITES.appendLines(...a);
} });
`);
  const lane = new WriteLane(pathToFileURL(thread));
  lane.offLoop();
  t.after(() => lane.stopForTests());
  const log = path.join(d, 'log.jsonl');
  void lane.appendLines(log, '1\n');
  assert.equal(lane.settleSync(50_000), true);
  assert.equal(text(log), '1\n');
});

test('w11167: a refused image is tried again until it is on disk', async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  const f = path.join(d, 'uploads', 's1', 'i.png');
  flag(d, 'refuse-image');
  await lane.run(f, 'image', d, f, new Uint8Array([1, 2, 3]));
  assert.ok(!fs.existsSync(path.join(d, 'refuse-image')), 'it was refused once');
  assert.deepEqual([...fs.readFileSync(f)], [1, 2, 3]);
});

test('w11167: a stop notices a thread that ended before this process was told', { timeout: 60_000 }, async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  const log = path.join(d, 'log.jsonl');
  await lane.appendLines(log, '1\n');
  void lane.stopForTests(); // terminated: its exit is told only when the event loop turns
  void lane.appendLines(log, '2\n');
  assert.equal(lane.settleSync(40_000), true);
  assert.equal(text(log), '1\n2\n');
});

test('w11167: writes are kept where no thread can be made at all', async (t) => {
  const d = folder(t);
  const lane = new WriteLane(new URL('http://localhost/none.ts')); // the Worker constructor throws
  lane.offLoop();
  const a = path.join(d, 'a.json');
  const log = path.join(d, 'log.jsonl');
  await Promise.all([lane.write(a, '{}'), lane.appendLines(log, '1\n')]);
  assert.equal(text(a), '{}');
  assert.equal(text(log), '1\n');
});

test('w11167: a stop waits once for a thread that never starts, not once a file', { timeout: 90_000 }, (t) => {
  const d = folder(t);
  const never = path.join(d, 'never.mjs');
  fs.writeFileSync(never, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n');
  const lane = new WriteLane(pathToFileURL(never));
  lane.offLoop();
  t.after(() => lane.stopForTests());
  const files = [1, 2, 3, 4, 5].map((i) => path.join(d, `${i}.json`));
  // a long queue before them: each write done here must not nest in the one before
  for (let i = 0; i < 3000; i++) void lane.remove(path.join(d, `none${i}`));
  for (const f of files) void lane.write(f, '{}');
  assert.equal(lane.settleSync(60_000), true);
  for (const f of files) assert.equal(text(f), '{}');
});

test('w11167: a synchronous write waits for its own file only, whatever another hangs on', async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  const a = path.join(d, 'a.json');
  const b = path.join(d, 'b.json');
  flag(d, 'stall');
  const saves = [lane.write(a, 'a1'), lane.write(b, 'b1')];
  await sleep(50);
  assert.ok(lane.settleFileSync(b, 2000));
  assert.equal(text(b), 'b1');
  assert.ok(!fs.existsSync(a) && lane.writing(a));
  clear(d, 'stall');
  await Promise.all(saves);
});

test('w11167: a stop writes what it must itself when the thread does not start, or dies each time', { timeout: 60_000 }, async (t) => {
  const d = folder(t);
  const dies = path.join(d, 'dies.mjs');
  fs.writeFileSync(dies, `
import { workerData } from 'node:worker_threads';
await import(${here('checkLane.ts')}).then((m) => m.serveChecks({ appendLines: () => process.exit(1) }));
`);
  const err = console.error;
  console.error = () => {};
  t.after(() => (console.error = err));
  for (const thread of [dies, path.join(d, 'missing.mjs')]) {
    const lane = new WriteLane(pathToFileURL(thread));
    lane.offLoop();
    const log = path.join(d, `${path.basename(thread)}.jsonl`);
    const lines = lane.appendLines(log, '1\n');
    assert.ok(lane.settleSync(40_000), thread);
    assert.equal(text(log), '1\n');
    await lines;
  }
});

test('w11167: a lost thread\'s writes go to the next one, none twice, none torn', async (t) => {
  const d = folder(t);
  const lane = laneOn(t, d);
  const log = path.join(d, 'log.jsonl');
  const a = path.join(d, 'a.json');
  await lane.appendLines(log, '0\n');
  const first = '{"n":"one"}\n{"n":"two"}\n';
  flag(d, 'die', '15'); // the first line and the start of the second
  const all = [lane.appendLines(log, first), lane.appendLines(log, '{"n":"three"}\n'), lane.write(a, 'a1')];
  await Promise.all(all);
  assert.equal(text(log), `0\n${first}{"n":"three"}\n`);
  assert.equal(text(a), 'a1');
});

test('w11167: a process that exits, or is told to, first writes what it was asked to save; a killed one leaves whole files', { timeout: 120_000 }, async (t) => {
  const d = folder(t);
  const run = (name: string, end: string) => {
    const dir = path.join(d, name);
    fs.mkdirSync(dir);
    const script = path.join(dir, 'run.mjs');
    fs.writeFileSync(script, `
const { fileWrites } = await import(${here('writeLane.ts')});
fileWrites.offLoop();
const d = ${JSON.stringify(dir)} + '/';
for (let i = 1; i <= 200; i++) {
  void fileWrites.appendLines(d + 'log.jsonl', JSON.stringify({ i }) + '\\n');
  void fileWrites.write(d + 'state.json', JSON.stringify({ i, pad: 'x'.repeat(5000) }));
  ${end}
}
`);
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = new Promise<number | null>((r) => child.once('exit', r));
    return { dir, child, exited };
  };
  const lines = (dir: string) => text(path.join(dir, 'log.jsonl')).split('\n');
  const state = (dir: string) => (JSON.parse(text(path.join(dir, 'state.json'))) as { i: number }).i;
  // exits in the very turn of its first asks, before the thread has even started; and simply ends
  await Promise.all([['exit', 'if (i === 200) process.exit(0);'], ['end', '']].map(async ([name, end]) => {
    const r = run(name, end);
    assert.equal(await r.exited, 0);
    assert.deepEqual(lines(r.dir), [...Array.from({ length: 200 }, (_, k) => JSON.stringify({ i: k + 1 })), ''], name);
    assert.equal(state(r.dir), 200, name);
  }));
  const k = run('kill', "if (i > 20) await new Promise((r) => setTimeout(r, 5)); if (i === 60) console.log('now'); if (i === 200) i = 100;");
  await new Promise((r) => k.child.stdout!.once('data', r));
  k.child.kill('SIGKILL');
  await k.exited;
  const got = lines(k.dir);
  got.pop(); // the end of the last whole line, or a torn one
  assert.ok(got.length > 0);
  got.forEach((l, i) => assert.equal(l, JSON.stringify({ i: i + 1 }), 'a prefix of what was asked, in order'));
  assert.ok(state(k.dir) > 0, 'the state file is whole');
});

test('w11167: not turned on (a CLI), a write is on disk when its call returns', (t) => {
  const d = folder(t);
  const was = process.env.FF_WRITE_THREAD;
  delete process.env.FF_WRITE_THREAD;
  t.after(() => void (was !== undefined && (process.env.FF_WRITE_THREAD = was)));
  const lane = new WriteLane();
  void lane.appendLines(path.join(d, 'l'), 'x\n');
  void lane.writeJson(path.join(d, 'j'), { a: 1 }, { indent: 1 });
  void lane.put(d, path.join(d, 'sub', 'p'), 'p');
  assert.equal(text(path.join(d, 'l')), 'x\n');
  assert.equal(text(path.join(d, 'j')), '{\n "a": 1\n}\n');
  assert.equal(text(path.join(d, 'sub', 'p')), 'p');
});

test('w11167: appended lines: a compressed transcript comes back first, a torn last line is ended, a redo adds only the rest', (t) => {
  const d = folder(t);
  const f = path.join(d, 'x.jsonl');
  fs.writeFileSync(`${f}.gz`, zlib.gzipSync('one\n'));
  FILE_WRITES.appendLines(f, 'two\n', false);
  assert.equal(text(f), 'one\ntwo\n');
  assert.ok(!fs.existsSync(`${f}.gz`));
  fs.appendFileSync(f, 'thr');
  FILE_WRITES.appendLines(f, 'four\n', false);
  assert.equal(text(f), 'one\ntwo\nthr\nfour\n');
  FILE_WRITES.appendLines(f, 'four\nfive\n', true);
  assert.equal(text(f), 'one\ntwo\nthr\nfour\nfive\n');
  assert.equal(overlap(Buffer.from('abab'), Buffer.from('abc')), 2);
});

test('w11167: a read adds what is on its way, however much of it the file already has', () => {
  const p = { landing: 'b\nc\n', waiting: 'd\n' };
  for (const disk of [undefined, '', 'a\n', 'a\nb', 'a\nb\n', 'a\nb\nc\n', 'c\n']) {
    const got = withPending(disk, p)!;
    assert.ok(got.endsWith('c\nd\n') && got.split('c\n').length === 2, `${JSON.stringify(disk)}: ${JSON.stringify(got)}`);
  }
  assert.equal(withPending('old\n', { whole: 'new\n', landing: '', waiting: 'x\n' }), 'new\nx\n');
  assert.equal(withPending('a\n', undefined), 'a\n');
});

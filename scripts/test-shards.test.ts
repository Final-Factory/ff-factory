// w11543: the shards of one commit hold every test file exactly once, evenly by recorded time, new files included.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { deal, endsAt, ran, record, TIMES_FILE, type Recorded } from './test-shards.ts';
import type { RunTimes } from './test-file-times.ts';

const root = path.join(import.meta.dirname, '..');
const all = ['server', 'scripts', 'scripts/worker', 'machine'].flatMap((d) =>
  fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.test.ts')).map((f) => `${d}/${f}`),
);
const times = JSON.parse(fs.readFileSync(TIMES_FILE, 'utf8')) as Recorded;
const run = (rows: Record<string, number>): RunTimes => ({
  files: Object.entries(rows).map(([file, s]) => ({ file, wallMs: s * 1000, testsMs: s * 1000, lastTestAt: s * 1000, endMs: s * 1000 })),
  endMs: 9000,
});

test('every test file is in exactly one shard, whatever the number of shards', () => {
  for (const n of [1, 4, 6, 7]) assert.deepEqual(deal(all, n, times).flat().sort(), [...all].sort());
});

test('the shards come out even, and the same for every order the files are named in', () => {
  const shards = deal(all, 6, times);
  const ends = shards.map((s) => endsAt(s, (f) => times.files[f] ?? times.other));
  assert.ok(Math.max(...ends) < 1.1 * Math.min(...ends), `the shards end at ${ends.map(Math.round).join(', ')} s`);
  assert.deepEqual(deal([...all].reverse(), 6, times), shards);
});

test('a file with no recorded time still runs, and a recorded file that is gone does not', () => {
  const shards = deal(['a', 'new', 'b'], 2, { other: 1, files: { a: 9, b: 8, gone: 50 } });
  assert.deepEqual(shards.flat().sort(), ['a', 'b', 'new']);
});

test('after the run: a file no shard ran is named; a shard that did not finish hides that, and is said', () => {
  const both = new Map([[1, run({ a: 10 })], [2, run({ b: 9 })]]);
  assert.deepEqual(ran(both, 2, ['a', 'b']).missed, []);
  assert.deepEqual(ran(both, 2, ['a', 'b', 'c']).missed, ['c']);
  assert.equal(ran(both, 2, ['a', 'b']).uneven, false);
  assert.equal(ran(new Map([[1, run({ a: 100 })], [2, run({ b: 9 })]]), 2, ['a', 'b']).uneven, true);
  const one = ran(new Map([[1, run({ a: 10 })]]), 2, ['a', 'b']);
  assert.deepEqual(one.missed, []);
  assert.match(one.text, /shard 2: no file times/);
});

test('a file whose tests only ran inside another test file has not run', () => {
  const r = run({ a: 10 });
  r.files.push({ file: 'b', wallMs: 0, testsMs: 5, lastTestAt: 9 });
  assert.deepEqual(ran(new Map([[1, r]]), 1, ['a', 'b']).missed, ['b']);
});

test('recording takes the median over the runs, by name only for the slow files that still exist', () => {
  const rows: Record<string, number>[] = [{ a: 10, b: 1, gone: 60 }, { a: 90, b: 2 }, { a: 12, b: 3 }];
  const runs = rows.map((r) => new Map([[1, run(r)]]));
  assert.deepEqual(record(runs, ['a', 'b', 'c']), { other: 2, files: { a: 12 } });
});

test('the command prints one shard, and refuses a shard that is not there', () => {
  const cli = (...a: string[]) => spawnSync(process.execPath, [path.join(root, 'scripts/test-shards.ts'), ...a], { encoding: 'utf8' });
  const [one, two] = ['1/2', '2/2'].map((s) => cli('--shard', s, 'x', 'y').stdout.trim());
  assert.deepEqual([one, two].sort(), ['x', 'y']);
  assert.equal(cli('--shard', '3/2', 'x').status, 2);
  assert.equal(cli('--shard', '2/2', 'x').status, 1);
});

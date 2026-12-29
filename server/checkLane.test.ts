import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { checkLane, laneFence, onSlowCheck, SLOW_ASK_MS } from './checkLane.ts';

type Fixture = { slow: (dir: string, ms: number) => string; env: (name: string) => string | undefined };

test('w11127: a slow ask is told with its longest file call; a quick one is not; the thread sees this process\'s environment', async (t) => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-lane-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const file = path.join(d, 'thread.mjs');
  // `native` slowed before serveChecks wraps it: the thread's own realpath takes `ms`.
  fs.writeFileSync(file, `
import fs from 'node:fs';
let hold = 0;
const real = fs.realpathSync.native;
fs.realpathSync.native = (p) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hold); return real(p); };
const { serveChecks } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'checkLane.ts')).href)});
serveChecks({ slow: (dir, ms) => { hold = ms; fs.lstatSync(dir); return fs.realpathSync.native(dir); }, env: (n) => process.env[n] });
`);
  const told: string[] = [];
  onSlowCheck((l) => told.push(l));
  t.after(() => onSlowCheck(() => {}));
  const lane = checkLane<Fixture>(pathToFileURL(file), 'the test thread', 'wtest');
  t.after(() => lane.stopForTests());
  process.env.FF_LANE_TEST = 'later';
  assert.equal(await lane.ask('env', 'FF_LANE_TEST'), 'later');
  assert.equal(await lane.ask('slow', d, 1), d);
  assert.deepEqual(told, []);
  assert.equal(await lane.ask('slow', d, SLOW_ASK_MS + 50), d);
  assert.equal(told.length, 1);
  assert.match(told[0], /^file checks: slow took 2\.\d s on the test thread, off the main loop: 2 file calls, the longest realpath 2\.\d s on /);
  assert.ok(told.join().includes(d));
});

test('w11555: a thread that cannot go into the worker fence refuses an ask that came with one', async (t) => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-lane-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const file = path.join(d, 'thread.mjs');
  fs.writeFileSync(file, `
const { serveChecks } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'checkLane.ts')).href)});
serveChecks({ env: (n) => process.env[n] ?? 'none' });
`);
  const lane = checkLane<Fixture>(pathToFileURL(file), 'the test thread', 'wtest');
  t.after(() => (laneFence(undefined), lane.stopForTests()));
  laneFence(() => ({ refuse: 'x' }));
  await assert.rejects(lane.ask('env', 'FF_NONE'), { code: 'EPERM' });
  laneFence(undefined);
  assert.equal(await lane.ask('env', 'FF_NONE'), 'none');
});

test('w11820: an ask with no answer is told once, by the next asks that wait behind it', async (t) => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-lane-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const file = path.join(d, 'thread.mjs');
  fs.writeFileSync(file, `
const { serveChecks } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'checkLane.ts')).href)});
serveChecks({ slow: (dir, ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); return dir; }, env: () => 'x' });
`);
  const told: string[] = [];
  onSlowCheck((l) => told.push(l));
  t.after(() => onSlowCheck(() => {}));
  const lane = checkLane<Fixture>(pathToFileURL(file), 'the test thread', 'wtest', undefined, 100);
  t.after(() => lane.stopForTests());
  const slow = lane.ask('slow', d, 600);
  await new Promise((r) => setTimeout(r, 150));
  const behind = [lane.ask('env', 'a'), lane.ask('env', 'b')];
  assert.equal(told.length, 1);
  assert.match(told[0]!, /^file checks: slow has given no answer for \d+ s on the test thread; 0 more wait behind it$/);
  await Promise.all([slow, ...behind]);
});

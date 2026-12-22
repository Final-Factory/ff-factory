import { test } from 'node:test';
import assert from 'node:assert/strict';
import type fs from 'node:fs';
import path from 'node:path';
import { HOME_WALK_MAX_STUCK, guardedMediaFolder, homeWalkEntries, stuckHomeFolders, useHomeWalkLog } from './homeWalk.ts';

const home = path.resolve('/Users/someone');
const dirent = (name: string) => ({ name, isDirectory: () => true }) as fs.Dirent;

test('w8616: the macOS privacy-guarded media libraries under a home folder are never opened, elsewhere and on other systems they are', () => {
  for (const g of [['Music', 'Music'], ['Music', 'iTunes'], ['Movies', 'TV'], ['Pictures', 'Photos Library.photoslibrary']]) {
    assert.equal(guardedMediaFolder(path.join(home, ...g), [home], 'darwin'), true, g.join('/'));
    assert.equal(guardedMediaFolder(path.join(home, ...g), [home], 'linux'), false, `${g.join('/')} on Linux`);
    assert.equal(guardedMediaFolder(path.join(home, ...g), [home], 'win32'), false, `${g.join('/')} on Windows`);
  }
  for (const d of [home, path.join(home, 'Music'), path.join(home, 'Movies'), path.join(home, 'Pictures'), path.join(home, 'Music', 'Projects'), path.join(home, 'projects', 'Music', 'Music')])
    assert.equal(guardedMediaFolder(d, [home], 'darwin'), false, d);
});

test('w8616: a guarded library is answered empty without reading it', async () => {
  let reads = 0;
  const read = async () => (reads++, [dirent('x')]);
  assert.deepEqual(await homeWalkEntries(path.join(home, 'Music', 'Music'), { roots: [home], platform: 'darwin', read }), []);
  assert.equal(reads, 0);
  assert.deepEqual((await homeWalkEntries(path.join(home, 'Music'), { roots: [home], platform: 'darwin', read })).map((e) => e.name), ['x']);
  assert.equal(reads, 1);
});

test('w8616: a folder read past its deadline is unreadable, said once, and passed over until it answers', async () => {
  const lines: string[] = [];
  useHomeWalkLog((l) => lines.push(l));
  const dir = path.join(home, 'Stuck-w8616');
  let answer: (v: fs.Dirent[]) => void = () => undefined;
  let reads = 0;
  const read = () => (reads++, new Promise<fs.Dirent[]>((res) => (answer = res)));
  const t0 = Date.now();
  assert.deepEqual(await homeWalkEntries(dir, { roots: [home], platform: 'linux', ms: 30, read }), []);
  assert.ok(Date.now() - t0 < 5_000, 'the walk goes on after the deadline');
  assert.deepEqual(stuckHomeFolders(), [dir]);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /passed over .*Stuck-w8616.*did not answer/);
  // The next pass does not start a second read of it (one more of libuv's four threads stuck).
  assert.deepEqual(await homeWalkEntries(dir, { roots: [home], platform: 'linux', ms: 30, read }), []);
  assert.equal(reads, 1);
  assert.equal(lines.length, 1);
  answer([dirent('late')]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stuckHomeFolders(), []);
  const again = () => Promise.resolve([dirent('Proj')]);
  assert.deepEqual((await homeWalkEntries(dir, { roots: [home], platform: 'linux', ms: 30, read: again })).map((e) => e.name), ['Proj']);
  useHomeWalkLog((l) => console.warn(l));
});

test('w8616: a refused folder is unreadable at once, as before', async () => {
  const read = () => Promise.reject(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
  assert.deepEqual(await homeWalkEntries(path.join(home, 'Refused'), { roots: [home], platform: 'darwin', ms: 30, read }), []);
  assert.deepEqual(stuckHomeFolders(), []);
});

test('w8616: never more than HOME_WALK_MAX_STUCK folders stuck: past it nothing more is read, and the caller is told', async (t) => {
  useHomeWalkLog(() => undefined);
  t.after(() => useHomeWalkLog((l) => console.warn(l)));
  const answers: ((v: fs.Dirent[]) => void)[] = [];
  const never = () => new Promise<fs.Dirent[]>((res) => answers.push(res));
  let late = 0;
  const onLate = () => late++;
  for (let n = 0; n < HOME_WALK_MAX_STUCK; n++) await homeWalkEntries(path.join(home, `Cap${n}`), { roots: [home], platform: 'linux', ms: 5, onLate, read: never });
  assert.equal(stuckHomeFolders().length, HOME_WALK_MAX_STUCK);
  assert.equal(late, HOME_WALK_MAX_STUCK);
  let reads = 0;
  assert.deepEqual(await homeWalkEntries(path.join(home, 'Fine'), { roots: [home], platform: 'linux', ms: 5, onLate, read: async () => (reads++, [dirent('x')]) }), []);
  assert.equal(reads, 0, 'a third thread is not risked');
  assert.equal(late, HOME_WALK_MAX_STUCK + 1);
  for (const a of answers) a([]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stuckHomeFolders(), []);
  assert.equal((await homeWalkEntries(path.join(home, 'Fine'), { roots: [home], platform: 'linux', ms: 5, onLate, read: async () => [dirent('x')] })).length, 1);
});

test('w8623: listed sizes are measured in order; a walk past its deadline is listed unmeasured, told to stop, and a later path still measured', async () => {
  const { boundedSizes, stuckListedSizes } = await import('./homeWalk.ts');
  const lines: string[] = [];
  useHomeWalkLog((l) => lines.push(l));
  let release!: () => void;
  const answered = new Promise<void>((r) => (release = r));
  let stopAsked: (() => boolean) | undefined;
  const size = (p: string, stop: () => boolean) => {
    if (p === '/stuck') {
      stopAsked = stop;
      return answered.then(() => 99);
    }
    return Promise.resolve(p.length);
  };
  const got = await boundedSizes([{ path: '/a', why: 'x' }, { path: '/stuck', why: 'y' }, { path: '/bcd', why: 'z' }], size, { ms: 20 });
  assert.deepEqual(got.map((g) => [g.path, g.bytes]), [['/a', 2], ['/stuck', 0], ['/bcd', 4]]);
  assert.match(got[1].why, /^y \(size not measured: its walk did not finish in/);
  assert.equal(stopAsked?.(), true);
  assert.deepEqual(stuckListedSizes(), ['/stuck']);
  assert.equal(lines.filter((l) => l.includes('left 1 path(s) unmeasured (w8623): /stuck')).length, 1);
  const again = await boundedSizes([{ path: '/stuck', why: 'y' }], size, { ms: 20 });
  assert.match(again[0].why, /an earlier walk of it is still stuck/);
  release();
  await answered;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stuckListedSizes(), []);
  useHomeWalkLog((l) => console.warn(l));
});

test('w8623: once the listed step is out of time, the paths left are listed unmeasured without a walk', async () => {
  const { boundedSizes } = await import('./homeWalk.ts');
  useHomeWalkLog(() => undefined);
  const walked: string[] = [];
  const size = async (p: string) => {
    walked.push(p);
    await new Promise((r) => setTimeout(r, 30));
    return 1;
  };
  const got = await boundedSizes([{ path: '/1', why: '' }, { path: '/2', why: '' }, { path: '/3', why: '' }], size, { ms: 1000, stepMs: 40 });
  assert.deepEqual(got.map((g) => g.bytes), [1, 0, 0]);
  assert.ok(walked.length <= 2, walked.join());
  assert.match(got[2].why, /the listed step's 0 s were up/);
  useHomeWalkLog((l) => console.warn(l));
});

test('w8623: sizeOf never opens a skipped folder and ends when told to stop', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { sizeOf } = await import('./cleanup.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8623-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'skip'));
  fs.writeFileSync(path.join(dir, 'skip', 'f'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(dir, 'g'), 'x'.repeat(10));
  assert.equal(await sizeOf(dir), 1010);
  assert.equal(await sizeOf(dir, undefined, undefined, { skip: (d) => d.endsWith('skip') }), 10);
  assert.equal(await sizeOf(dir, undefined, undefined, { stop: () => true }), 0);
});

test('w8623 review: listed walks and home-walk folders count together toward HOME_WALK_MAX_STUCK', async () => {
  const { boundedSizes, stuckListedSizes } = await import('./homeWalk.ts');
  useHomeWalkLog(() => undefined);
  let freeHome!: () => void;
  const homeRead = new Promise<fs.Dirent[]>((r) => (freeHome = () => r([])));
  await homeWalkEntries(path.join(home, 'stuckhome'), { roots: [home], platform: 'linux', ms: 10, read: () => homeRead });
  assert.equal(stuckHomeFolders().length, 1);
  let freeWalk!: () => void;
  const walkDone = new Promise<number>((r) => (freeWalk = () => r(1)));
  const got = await boundedSizes([{ path: '/w1', why: '' }, { path: '/w2', why: '' }], (p) => (p === '/w1' ? walkDone : Promise.resolve(5)), { ms: 10 });
  assert.equal(HOME_WALK_MAX_STUCK, 2);
  assert.match(got[0].why, /its walk did not finish/);
  assert.match(got[1].why, /earlier folder reads are still stuck/, 'one home folder plus one listed walk is the cap');
  freeHome();
  freeWalk();
  await homeRead;
  await walkDone;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([stuckHomeFolders(), stuckListedSizes()], [[], []]);
  useHomeWalkLog((l) => console.warn(l));
});

test('w8623 review: stuck listed walks also hold back the home walk', async () => {
  const { boundedSizes, stuckListedSizes } = await import('./homeWalk.ts');
  useHomeWalkLog(() => undefined);
  let free!: () => void;
  const never = new Promise<number>((r) => (free = () => r(1)));
  await boundedSizes([{ path: '/l1', why: '' }, { path: '/l2', why: '' }], () => never, { ms: 10 });
  assert.equal(stuckListedSizes().length, 2);
  let late = 0;
  let reads = 0;
  const got = await homeWalkEntries(path.join(home, 'h1'), { roots: [home], platform: 'linux', ms: 10, onLate: () => late++, read: async () => (reads++, []) });
  assert.deepEqual([got, late, reads, stuckHomeFolders()], [[], 1, 0, []], 'two stuck listed walks are the cap: the home read is not started');
  free();
  await never;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stuckListedSizes(), []);
  useHomeWalkLog((l) => console.warn(l));
});

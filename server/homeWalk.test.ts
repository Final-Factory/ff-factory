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

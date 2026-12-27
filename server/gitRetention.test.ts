import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { leftFiles, removeLeft } from '../machine/gitLeftFiles.ts';
import { gitDays, madeAt, mayPrune, MIN_GIT_DAYS, pruneFloor, tooNew } from './gitRetention.ts';
import { run } from './proc.ts';

const DAY = 86_400_000;
const NAME = 'tmp_pack_8goBLI';
const HALF = Buffer.from('PACK\0\0\0\x02\0\0\x01\0\x90', 'latin1');

function tmp(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'w11739-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A clone with one half pack made now, and a removal of what is left there `age` days from now. */
function half(t: TestContext) {
  const root = tmp(t);
  const clone = path.join(root, 'agent1', 'r');
  const file = path.join(clone, '.git', 'objects', 'pack', NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, HALF);
  const remove = async (age: number, days?: number, change = (f: { made?: number }) => f) => {
    const o = { now: Date.now() + age * DAY, host: os.hostname(), alive: () => false };
    const found = await leftFiles(clone, o);
    assert.equal(found.length, 1);
    found.forEach(change);
    return (await removeLeft(clone, found, { ...o, root, days, hold: async () => undefined })).get(file);
  };
  return { file, remove };
}

test('w11739: an unfinished git download stays until it is 7 days old, and no setting makes that shorter', async (t) => {
  const { file, remove } = half(t);
  assert.equal(await remove(6), 'kept: made less than 7 days ago');
  for (const days of [0, 1, -5]) assert.match((await remove(6, days))!, /less than 7 days/);
  assert.match((await remove(8, 30))!, /less than 30 days/, 'a computer may keep them longer');
  const before = process.env.FF_ABANDONED_GIT_DAYS;
  t.after(() => (before === undefined ? delete process.env.FF_ABANDONED_GIT_DAYS : (process.env.FF_ABANDONED_GIT_DAYS = before)));
  process.env.FF_ABANDONED_GIT_DAYS = '1';
  assert.match((await remove(6))!, /less than 7 days/);
  assert.ok(fs.existsSync(file));
  assert.equal(await remove(7.01), 'deleted');
  assert.ok(!fs.existsSync(file));
});

test('w11739: a download whose creation time is not known stays, and so does one whose creation time changed since the look', async (t) => {
  const { file, remove } = half(t);
  assert.equal(await remove(400, undefined, (f) => ((f.made = undefined), f)), 'kept: when it was made is not known');
  assert.match((await remove(400, undefined, (f) => ((f.made = f.made! - DAY), f)))!, /^kept/);
  assert.ok(fs.existsSync(file));
});

test('w11739: a file with its dates set back counts from when it came here', async (t) => {
  const { file, remove } = half(t);
  const old = new Date(Date.now() - 30 * DAY);
  fs.utimesSync(file, old, old);
  assert.match((await remove(6))!, /less than 7 days/);
  assert.ok(fs.existsSync(file));
});

test('w11739: when a file was made', () => {
  const now = Date.UTC(2026, 11, 27);
  const s = (birthtimeMs: number, mtimeMs: number, ctimeMs: number) => ({ birthtimeMs, mtimeMs, ctimeMs });
  assert.equal(madeAt(s(now - 9 * DAY, now - 8 * DAY, now - 8 * DAY)), now - 9 * DAY);
  // No creation time: 1970 is not known, ctime counts.
  assert.equal(madeAt(s(0, now, now)), undefined);
  assert.equal(madeAt(s(NaN, now, now)), undefined);
  assert.equal(madeAt(s(now - 8 * DAY, now - 8 * DAY, now - 8 * DAY)), now - 8 * DAY);
  // Copied here yesterday with its old dates.
  assert.equal(madeAt(s(now - 90 * DAY, now - 90 * DAY, now - DAY)), now - DAY);
  // Made in the future: a wrong clock.
  assert.ok(tooNew(now + DAY, now));
  assert.equal(tooNew(now - 7 * DAY, now, 0), undefined);
});

test('w11739: the days setting can only be longer', () => {
  for (const v of [undefined, '', '0', '-1', '1', '6.9', 'NaN', 'Infinity', 'soon']) assert.equal(gitDays(v), MIN_GIT_DAYS, String(v));
  assert.equal(gitDays('14'), 14);
});

test('w11739: a git command of ours that may prune keeps downloads 7 days whatever the config says', () => {
  const now = Date.UTC(2026, 11, 27);
  const floor = (code: number, stdout: string) => pruneFloor({ code, stdout }, now);
  assert.deepEqual(floor(1, ''), [], 'unset: two weeks');
  assert.deepEqual(floor(0, '0\n'), [], 'never');
  assert.deepEqual(floor(0, `${(now - 8 * DAY) / 1000}\n`), []);
  assert.deepEqual(floor(0, `${(now - DAY) / 1000}\n`), ['-c', 'gc.pruneExpire=7.days.ago']);
  assert.deepEqual(floor(0, '18446744073709551615\n'), ['-c', 'gc.pruneExpire=7.days.ago'], 'now');
  assert.deepEqual(floor(128, ''), ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false']);
  assert.ok(mayPrune('fetch', ['fetch']) && mayPrune('gc', ['-c', 'gc.auto=0', 'gc']));
  assert.ok(!mayPrune('fetch', ['-c', 'gc.auto=0', 'fetch']) && !mayPrune('status', ['status']) && !mayPrune(undefined, []));
});

test('w11739: git gc through run() keeps a 3-day-old download with gc.pruneExpire=now, and still takes a 20-day-old one', async (t) => {
  const repo = tmp(t);
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  git('init', '-q');
  git('config', 'gc.pruneExpire', 'now');
  const pack = path.join(repo, '.git', 'objects', 'pack');
  const put = (name: string, days: number) => {
    const at = new Date(Date.now() - days * DAY);
    fs.mkdirSync(pack, { recursive: true });
    fs.writeFileSync(path.join(pack, name), HALF);
    fs.utimesSync(path.join(pack, name), at, at);
  };
  put('tmp_pack_aaaaa3', 3);
  put('tmp_pack_aaaa20', 20);
  const r = await run('git', ['-C', repo, 'gc', '-q']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(pack).filter((n) => n.startsWith('tmp_')), ['tmp_pack_aaaaa3']);
  // Git by itself would have taken it: the config is what the floor holds back.
  git('gc', '-q');
  assert.deepEqual(fs.readdirSync(pack).filter((n) => n.startsWith('tmp_')), []);
});

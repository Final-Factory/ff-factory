import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { tmpDir } from '../server/testTmp.ts';
import { ensureOwnDir } from './ownDir.ts';

const tmp = (t: TestContext) => tmpDir('ownDir-', t);
// A junction on Windows (a symlink needs a privilege there), a symlink elsewhere.
const link = (target: string, at: string) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');

test('ensureOwnDir makes the folder, with its parents', (t) => {
  const d = path.join(tmp(t), 'a', 'b', 'slot1');
  ensureOwnDir(d);
  assert.ok(fs.lstatSync(d).isDirectory());
});

test('ensureOwnDir leaves a real folder and its files alone', (t) => {
  const d = path.join(tmp(t), 'slot1');
  fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, 'keep.json'), 'x');
  fs.writeFileSync(path.join(d, 'sub', 'deep.json'), 'y');
  ensureOwnDir(d);
  ensureOwnDir(d);
  assert.equal(fs.readFileSync(path.join(d, 'keep.json'), 'utf8'), 'x');
  assert.equal(fs.readFileSync(path.join(d, 'sub', 'deep.json'), 'utf8'), 'y');
});

test("ensureOwnDir replaces a link to another folder with a real folder, and never touches the link's target", (t) => {
  const root = tmp(t);
  const victim = path.join(root, 'victim');
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, 'theirs.json'), 'mine');
  const d = path.join(root, 'shell-groups-slot1');
  link(victim, d);
  assert.ok(fs.lstatSync(d).isSymbolicLink() || process.platform === 'win32');
  ensureOwnDir(d);
  assert.ok(fs.lstatSync(d).isDirectory() && !fs.lstatSync(d).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(d), [], 'a new, empty folder');
  assert.equal(fs.readFileSync(path.join(victim, 'theirs.json'), 'utf8'), 'mine', 'the target is as it was');
  fs.writeFileSync(path.join(d, 'new.json'), 'z');
  assert.deepEqual(fs.readdirSync(victim), ['theirs.json'], 'a write in the new folder does not reach the target');
});

test('ensureOwnDir replaces a link whose target is gone', (t) => {
  const root = tmp(t);
  const gone = path.join(root, 'gone');
  fs.mkdirSync(gone);
  const d = path.join(root, 'slot1');
  link(gone, d);
  fs.rmdirSync(gone);
  ensureOwnDir(d);
  assert.ok(fs.lstatSync(d).isDirectory() && !fs.lstatSync(d).isSymbolicLink());
});

test('ensureOwnDir replaces a file with a real folder', (t) => {
  const d = path.join(tmp(t), 'slot1');
  fs.writeFileSync(d, 'not a folder');
  ensureOwnDir(d);
  assert.ok(fs.lstatSync(d).isDirectory());
});

test('ensureOwnDir throws when a link is planted again between its remove and its mkdir (review P3-1 on #1813)', (t) => {
  const d = tmp(t);
  const target = path.join(d, 'other');
  fs.mkdirSync(target);
  const p = path.join(d, 'spool', 'slot2');
  const mkdir = fs.mkdirSync.bind(fs);
  // The race, made certain: the folder's parent is made, then a link takes the folder's place before the check.
  t.mock.method(fs, 'mkdirSync', (q: fs.PathLike) => {
    const r = mkdir(path.dirname(String(q)), { recursive: true });
    link(target, String(q));
    return r;
  });
  assert.throws(() => ensureOwnDir(p), /not a real folder/);
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(target), [], "the link's target is untouched");
});

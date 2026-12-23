import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tmpDir } from '../server/testTmp.ts';
import { FENCED_EDITOR_ENV_ALLOW } from './editorEnv.ts';
import { editorLaunchEnv, sandboxEditorEnv } from './sandboxes.ts';
import { TEST_HISTORY_DIR_VARIABLE, testHistoryEnv, testHistorySlotDir } from './testHistorySpool.ts';

// w5616: each sandbox's own test-history spool folder, and the variable that points its agent and editor at it.

test('testHistorySlotDir: <root>/test-history/<sandbox> for a valid sandbox id, nothing for any other name', () => {
  const root = path.resolve('/w');
  assert.equal(testHistorySlotDir(root, 'slot2'), path.join(root, 'test-history', 'slot2'));
  assert.equal(testHistorySlotDir(root, 'a.b-c_d'), path.join(root, 'test-history', 'a.b-c_d'));
  assert.equal(testHistorySlotDir(root, 'x'.repeat(64)), path.join(root, 'test-history', 'x'.repeat(64)));
  for (const bad of [undefined, '', '..', '../x', 'a..b', 'a/b', 'a\\b', '.hidden', '-x', ' x', 'x'.repeat(65)]) assert.equal(testHistorySlotDir(root, bad), undefined, String(bad));
});

test('testHistoryEnv: FF_TEST_HISTORY_DIR for a sandbox with a worker root, {} without one or for a bad name', () => {
  const root = path.resolve('/w');
  assert.deepEqual(testHistoryEnv(root, 'slot2'), { [TEST_HISTORY_DIR_VARIABLE]: path.join(root, 'test-history', 'slot2') });
  assert.equal(TEST_HISTORY_DIR_VARIABLE, 'FF_TEST_HISTORY_DIR');
  assert.deepEqual(testHistoryEnv(undefined, 'slot2'), {});
  assert.deepEqual(testHistoryEnv(root, undefined), {});
  assert.deepEqual(testHistoryEnv(root, '../x'), {});
});

test("the sandbox editor's env carries FF_TEST_HISTORY_DIR, and a fenced Windows editor may keep it", () => {
  const root = path.resolve('/w');
  const env = sandboxEditorEnv({}, 'slot2', root, false, 'linux');
  assert.equal(env.FF_TEST_HISTORY_DIR, path.join(root, 'test-history', 'slot2'));
  assert.equal('FF_TEST_HISTORY_DIR' in sandboxEditorEnv({}, 'slot2', undefined, false, 'linux'), false, 'no root: none');
  assert.ok(FENCED_EDITOR_ENV_ALLOW.has('FF_TEST_HISTORY_DIR'));
  // w9328: a sandbox editor plays no sound, fenced or not
  assert.equal(env.FF_MUTE, '1');
  assert.ok(FENCED_EDITOR_ENV_ALLOW.has('FF_MUTE'));
});

test('editorLaunchEnv makes the sandbox spool folder at each start, replaces a planted link, and drops the variable when it cannot', (t) => {
  const root = tmpDir('testHistorySlot-', t);
  const lines: string[] = [];
  const dir = path.join(root, 'test-history', 'slot2');
  const env = { A: '1', FF_TEST_HISTORY_DIR: dir };
  assert.deepEqual(editorLaunchEnv(env, fs, (l) => lines.push(l)), env);
  assert.ok(fs.lstatSync(dir).isDirectory());
  // Another sandbox's folder, planted as this one's by a worker that writes the top folder.
  const other = path.join(root, 'test-history', 'slot3');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'x.json'), '{}');
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync(other, dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(editorLaunchEnv(env, fs, (l) => lines.push(l)), env);
  assert.ok(!fs.lstatSync(dir).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(other), ['x.json']);
  // A file at the folder's parent: it cannot be made, and the editor starts without the variable.
  const blocked = path.join(root, 'blocked');
  fs.writeFileSync(blocked, 'a file');
  assert.deepEqual(editorLaunchEnv({ A: '1', FF_TEST_HISTORY_DIR: path.join(blocked, 'slot2') }, fs, (l) => lines.push(l)), { A: '1' });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /FF_TEST_HISTORY_DIR/);
});

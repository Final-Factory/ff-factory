import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { appendCleanupLogOffLoop } from './cleanup.ts';
import { tmpDir } from './testTmp.ts';

test("w11167: a new machine's first clean-up pass makes its log folder in the portal; a daemon's folder that is gone stays gone", async () => {
  const dir = tmpDir('cleanlog-');
  const made = path.join(dir, 'cleanup', 'new-machine');
  const gone = path.join(dir, 'gone');
  const warned: string[] = [];
  appendCleanupLogOffLoop(gone, { n: 0 }, (m) => void warned.push(m));
  appendCleanupLogOffLoop(made, { n: 1 }, (m) => void warned.push(m), true);
  appendCleanupLogOffLoop(made, { n: 2 }, (m) => void warned.push(m), true);
  const file = path.join(made, 'cleanup-log.jsonl');
  const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []);
  for (let i = 0; i < 500 && lines().length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(lines().map((l) => JSON.parse(l).n), [1, 2]);
  assert.equal(fs.existsSync(gone), false);
  assert.deepEqual(warned, []);
});

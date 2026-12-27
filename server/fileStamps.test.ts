import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { FileStamps, statKey } from './fileStamps.ts';

test('w11167: a watched file is asked of the disk once, then answered from the last look, and shows each change', async (t) => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-looks-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const f = path.join(d, 'users.json');
  const thread = path.join(d, 'thread.mjs');
  fs.writeFileSync(thread, `
import fs from 'node:fs';
const { FILE_LOOKS } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'fileStamps.ts')).href)});
const { serveChecks } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'checkLane.ts')).href)});
const stall = ${JSON.stringify(path.join(d, 'stall'))};
// the look is taken, and then hangs: what it answers is as old as the stall is long
serveChecks({ ...FILE_LOOKS, keys: (files) => { const k = FILE_LOOKS.keys(files); while (fs.existsSync(stall)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); return k; } });
`);
  const s = new FileStamps(pathToFileURL(thread));
  t.after(() => s.stopForTests());
  fs.writeFileSync(f, '1');
  assert.equal(s.key(f), statKey(f));
  fs.writeFileSync(f, '12');
  assert.equal(s.key(f), statKey(f), 'not watching: always the disk');
  s.watch(3_600_000); // the looks are the test's own
  const one = s.key(f);
  assert.equal(one, statKey(f));
  fs.writeFileSync(f, '123');
  assert.equal(s.key(f), one, 'from the last look');
  await s.look();
  assert.equal(s.key(f), statKey(f), 'another process\'s change shows with the next look');
  fs.rmSync(f);
  await s.look();
  assert.equal(s.key(f), 'missing');
  // this process writes it while a look hangs: the look's older answer does not win
  fs.writeFileSync(path.join(d, 'stall'), '');
  const hung = s.look();
  fs.writeFileSync(f, 'mine');
  s.forget(f);
  const mine = s.key(f);
  assert.equal(mine, statKey(f));
  await s.look(); // one at a time: this one does nothing
  fs.rmSync(path.join(d, 'stall'));
  await hung;
  assert.equal(s.key(f), mine);
  // fresh() waits for a look begun after it, not for the one under way
  fs.writeFileSync(path.join(d, 'stall'), '');
  const old = s.look();
  await new Promise((r) => setTimeout(r, 200)); // the thread took its look, and hangs
  fs.writeFileSync(f, 'by another process');
  const asked = [s.fresh(), s.fresh()];
  fs.rmSync(path.join(d, 'stall'));
  await old;
  await Promise.all(asked);
  assert.equal(s.key(f), statKey(f));
  assert.deepEqual((await s.names(d)).sort(), ['thread.mjs', 'users.json']);
  assert.deepEqual(await s.names(path.join(d, 'none')), []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gitTriedAgain, testRepos } from './testMachine.ts';
import { run } from './proc.ts';

const fetch = (main: string) => run('git', ['-C', main, 'fetch', '--prune', 'origin'], { timeoutMs: 120_000 });

test('w6885: the test machine fetches again when its fresh origin is held unshared for a moment, and gives back any other failure at once', { skip: process.platform !== 'win32' }, async (t) => {
  const r = testRepos('ff-w6885-');
  t.after(() => r.cleanup());
  // Another process holds the origin's HEAD with no sharing (as w6869's run7 met it) until the test lets it go.
  const head = path.join(r.origin, 'HEAD');
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$f=[System.IO.File]::Open($env:W6885_FILE,'Open','Read','None'); 'held'; [void][Console]::In.ReadLine(); $f.Close(); 'free'`], { env: { ...process.env, W6885_FILE: head }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => holder.kill());
  const said = (word: string) => new Promise<void>((res) => holder.stdout.on('data', (b: Buffer) => b.toString().includes(word) && res()));
  await said('held');
  const refused = await fetch(r.main);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /does not appear to be a git repository/, 'what git says while the origin is held');

  let calls = 0;
  const freed = said('free');
  const got = await gitTriedAgain(async () => {
    if (++calls === 2) {
      holder.stdin.write('\n');
      await freed;
    }
    return fetch(r.main);
  });
  assert.equal(got.code, 0, got.stderr);
  assert.equal(calls, 2);

  // An origin that is not there is git's answer, not tried again.
  fs.rmSync(r.origin, { recursive: true, force: true });
  let gone = 0;
  const missing = await gitTriedAgain(() => (gone++, fetch(r.main)));
  assert.notEqual(missing.code, 0);
  assert.equal(gone, 1);
});

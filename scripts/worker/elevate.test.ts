import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ELEVATE_PS, ELEVATE_STRICT_PS } from './elevate.ts';
import { exec } from './worker.ts';

test('w6665: the strict RunAs launch of an install_helpers update never exits 0 when Start-Process fails (the old one did)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  // A missing exe fails Start-Process the way a declined prompt does (a terminating error at the -ErrorAction Stop launch),
  // and needs nobody to click: the old form's `exit $p.ExitCode` with $p null exited 0 and the update called it done.
  const env = { ...process.env, FFW_NODE: path.join(os.tmpdir(), 'ffw-w6665-no-such.exe'), FFW_ARGS: 'x' };
  const strict = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ELEVATE_STRICT_PS], { env, timeoutMs: 60_000 });
  assert.equal(strict.code, 1223, `${strict.stdout}${strict.stderr}`);
  const old = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ELEVATE_PS], { env, timeoutMs: 60_000 });
  assert.equal(old.code, 0, 'the default form is unchanged (and is why strict exists)');
});

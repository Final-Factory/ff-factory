import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameOver } from './worker.ts';

/** w10337: root.json is read by the daemon while an update writes it; on Windows that refuses the rename for a moment. */
function run(platform: NodeJS.Platform, code: string, failures: number) {
  const calls = { rename: 0, slept: 0 };
  let error: string | undefined;
  try {
    renameOver('root.json.tmp', 'root.json', {
      platform,
      rename: () => {
        if (++calls.rename <= failures) throw Object.assign(new Error(code), { code });
      },
      sleep: (ms) => void (calls.slept += ms),
    });
  } catch (e) {
    error = (e as NodeJS.ErrnoException).code;
  }
  return { ...calls, error };
}

test('w10337: a rename over a file another process holds open for a moment is tried again on Windows', () => {
  assert.deepEqual(run('win32', 'EPERM', 2), { rename: 3, slept: 300, error: undefined });
  assert.deepEqual(run('win32', 'EBUSY', 1), { rename: 2, slept: 100, error: undefined });
});

test('w10337: it gives up with the last error, and tries nothing again for another error or platform', () => {
  assert.deepEqual(run('win32', 'EPERM', 99), { rename: 11, slept: 5500, error: 'EPERM' });
  assert.deepEqual(run('win32', 'ENOENT', 99), { rename: 1, slept: 0, error: 'ENOENT' });
  assert.deepEqual(run('darwin', 'EPERM', 99), { rename: 1, slept: 0, error: 'EPERM' });
});

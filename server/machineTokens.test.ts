import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFileLock } from './machineTokens.ts';

/** openSync refuses the lock's create `times` times with `code`, then creates it. */
function refuseLock(t: { after: (fn: () => void) => void }, code: string, times: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'machine-tokens.json');
  const open = fs.openSync;
  let refused = 0;
  const m = mock.method(fs, 'openSync', (p: fs.PathLike, ...rest: unknown[]) => {
    if (String(p) === `${file}.lock` && refused < times) {
      refused++;
      throw Object.assign(new Error(`${code}: operation not permitted, open '${p}'`), { code });
    }
    return (open as (...a: unknown[]) => number)(p, ...rest);
  });
  t.after(() => m.mock.restore());
  return { file, refused: () => refused };
}

test('w6885: on Windows the lock tries a refused create again, as it does a held one, and throws the refusal once its tries run out', { skip: process.platform !== 'win32' }, (t) => {
  // w6869's run7 on a loaded BEAST: EPERM on the first create of machine-tokens.json.lock in a fresh folder failed w2371.
  const once = refuseLock(t, 'EPERM', 2);
  assert.equal(withFileLock(once.file, () => 'held'), 'held');
  assert.equal(once.refused(), 2);
  assert.equal(fs.existsSync(`${once.file}.lock`), false, 'released');

  const always = refuseLock(t, 'EACCES', Infinity);
  assert.throws(() => withFileLock(always.file, () => 'held'), { code: 'EACCES' });
  assert.equal(always.refused(), 50);
});

test('w6885: off Windows a refused create is thrown at once', { skip: process.platform === 'win32' }, (t) => {
  const r = refuseLock(t, 'EPERM', 1);
  assert.throws(() => withFileLock(r.file, () => 'held'), { code: 'EPERM' });
  assert.equal(r.refused(), 1);
});

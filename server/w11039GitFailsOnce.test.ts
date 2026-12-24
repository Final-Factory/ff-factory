/** w11039: git failing any one call, once, never frees a repository with unpushed work. Beside w11039GitNotRun.test.ts, so that neither sets its shard's time (w7031). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { both, eachCall, ONCE, place, shapes } from './testGitFaults.ts';

test('w11039: whichever git call fails once, a repository with unpushed work stays', async (t) => {
  await Promise.all(shapes(place(t)).map(async ([name, dir]) => {
    for (const [fn, why] of both(name)) {
      const plain = await why(dir);
      assert.ok(plain, `${name} ${fn}: has work`);
      const calls = await eachCall(path.basename(dir), () => why(dir), ONCE, false, (got, call) => assert.ok(got, `${name} ${fn} ${call}`));
      assert.ok(calls > 1, `${name} ${fn}: ${calls} calls`);
    }
  }));
});

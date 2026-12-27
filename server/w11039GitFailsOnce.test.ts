/** w11039: git failing any one call, once, never frees a repository with unpushed work. Beside w11039GitNotRun.test.ts, so that neither sets its shard's time (w7031).
 * Every second of the shapes; the others are in w11039GitFailsOnceMore.test.ts (w11727). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { both, eachCall, ONCE, place, repositories } from './testGitFaults.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const id = { GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com' };
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const { shapes } = repositories(git);

test('w11039: whichever git call fails once, a repository with unpushed work stays', async (t) => {
  await Promise.all(shapes(place(t)).filter((_, i) => i % 2 === 0).map(async ([name, dir]) => {
    for (const [fn, why] of both(name)) {
      const plain = await why(dir);
      assert.ok(plain, `${name} ${fn}: has work`);
      const calls = await eachCall(path.basename(dir), () => why(dir), ONCE, false, (got, call) => assert.ok(got, `${name} ${fn} ${call}`));
      assert.ok(calls > 1, `${name} ${fn}: ${calls} calls`);
    }
  }));
});

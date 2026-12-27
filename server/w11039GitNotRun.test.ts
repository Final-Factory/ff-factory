/** w11039: git that could not run, or failed once, is no answer: the repository stays for that pass and is judged again.
 * Here every call fails in turn; a whole pass without git is w11039GitNotRunPass.test.ts (w11306). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { both, eachCall, FAULTS, place, repositories } from './testGitFaults.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const id = { GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com' };
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const { shapes } = repositories(git);

test('w11039: whichever git call cannot run, a repository with unpushed work stays', async (t) => {
  await Promise.all(shapes(place(t)).map(async ([name, dir], i) => {
    const [kind, fault] = FAULTS[i % FAULTS.length]!;
    for (const [fn, why] of both(name)) {
      await eachCall(path.basename(dir), () => why(dir), fault, true, (got, call) => assert.ok(got, `${name} ${fn} ${kind} ${call}`));
    }
  }));
});

import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxGuard } from './guard.ts';

// w11786: a shell redirect is no branch name. The remote is a scratch bare repository, read by the guard's own git ls-remote.

const SESSION = '40ffdeed';
const RESCUE = 'rescue/ffu-slot/slot2-40ffdeed-12345678';

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A clone whose bare remote has main, two feature branches, a release branch, a tag, and a rescue branch with a commit found nowhere else. */
function scratch(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'w11786-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const bare = path.join(root, 'remote.git').replace(/\\/g, '/');
  const clone = path.join(root, 'clone').replace(/\\/g, '/');
  git(root, 'init', '-q', '--bare', bare);
  git(root, 'init', '-q', '-b', 'main', clone);
  git(clone, 'remote', 'add', 'origin', bare);
  git(clone, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(clone, 'tag', 'a-tag');
  git(clone, 'push', '-q', 'origin', 'main', 'main:refs/heads/w1-own', 'main:refs/heads/w1-two', 'main:refs/heads/release/1.0', 'a-tag');
  git(clone, 'commit', '-q', '--allow-empty', '-m', 'only on the rescue branch');
  git(clone, 'push', '-q', 'origin', `HEAD:refs/heads/${RESCUE}`);
  git(clone, 'fetch', '-q', 'origin');
  const lines: string[] = [];
  const guard = sandboxGuard({ sandboxId: 'sb1', sandboxPath: clone, protectedPaths: [], session: SESSION, log: (l) => lines.push(l), junctionRmWarn: false });
  const run = async (command: string, tool = 'Bash') => {
    lines.length = 0;
    const input = { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command }, tool_use_id: 'x', session_id: SESSION, transcript_path: '', cwd: clone };
    const r = (await guard(input as never, 'x', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    const deleted = lines.map((l) => /remote branch delete allowed: .* branch=(\S+)/.exec(l)?.[1]).filter(Boolean);
    return { refused: r.hookSpecificOutput?.permissionDecision === 'deny' ? r.hookSpecificOutput.permissionDecisionReason ?? '' : undefined, deleted };
  };
  return { run };
}

const REDIRECTS = ['', ' 2>&1', ' 2>&1 | tail -2', ' >/dev/null', ' 2>/dev/null', ' > /dev/null 2>&1', ' &>/dev/null', ' >> out.log', ' 2> err.txt; echo done', ' >&2'];

test('w11786: a feature branch delete passes with any redirect, and the log names only the branch', async (t) => {
  const { run } = scratch(t);
  for (const r of REDIRECTS) assert.deepEqual(await run(`git push -q origin --delete w1-own${r}`), { refused: undefined, deleted: ['w1-own'] }, r);
  for (const [c, deleted] of [
    ['git push origin :w1-own 2>&1', ['w1-own']],
    ['git push -d origin w1-own w1-two 2>/dev/null', ['w1-own', 'w1-two']],
    ['git push 2>&1 origin --delete w1-own', ['w1-own']],
    ['git push origin --delete 2>/dev/null w1-own', ['w1-own']],
    ['git push origin --delete refs/heads/w1-own 2>&1 | tail -2', ['w1-own']],
  ] as const) assert.deepEqual(await run(c), { refused: undefined, deleted: [...deleted] }, c);
  for (const r of [' 2>&1', ' 2>$null', ' *>&1', ' > out.txt', ' 2>&1 | Select-Object -Last 2']) assert.deepEqual(await run(`git push origin --delete w1-own${r}`, 'PowerShell'), { refused: undefined, deleted: ['w1-own'] }, `PowerShell${r}`);
});

test('w11786: a protected branch, a tag, a missing branch and an unproven rescue branch stay refused with any redirect', async (t) => {
  const { run } = scratch(t);
  for (const r of REDIRECTS) {
    for (const [name, why] of [['main', /default or published/], ['release/1.0', /a release branch/], [RESCUE, /safety copy/], ['a-tag', /has a tag of that name/], ['w1-gone', /no branch of that name/]] as const) {
      const a = await run(`git push -q origin --delete ${name}${r}`);
      assert.match(a.refused ?? '', why, `${name}${r}`);
      assert.deepEqual(a.deleted, []);
    }
  }
  // The rescue refusal without a redirect is the proof's own: its commit is on no other branch.
  assert.match((await run(`git push origin --delete ${RESCUE}`)).refused ?? '', /no other pushed branch/);
  for (const c of [
    'git push 2>&1 origin --delete main',
    'git push origin 2>&1 :main',
    'git push origin --delete w1-own 2>/dev/null main',
    'git push origin --delete w1-own > out.txt main',
    'git push origin --delete w1-own 2>&1 && git push origin --delete main 2>&1',
    `git push origin --delete w1-own >/dev/null ${RESCUE}`,
    'git push --force 2>&1 origin w1-own',
    'git push origin 2>&1 +w1-own',
    // Quoted, it is a name and no redirect.
    'git push origin --delete w1-own "2>&1"',
    `git push origin --delete w1-own '>' main`,
    `git push origin --delete w1-own \\> main`,
    'git push origin --delete w1-own >(cat)',
  ]) assert.ok((await run(c)).refused, c);
  for (const r of [' 2>&1', ' 2>$null', ' *>&1', ' > out.txt']) assert.match((await run(`git push origin --delete main${r}`, 'PowerShell')).refused ?? '', /default or published/, `PowerShell${r}`);
});

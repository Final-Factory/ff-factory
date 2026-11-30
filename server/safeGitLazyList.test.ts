import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitFence, gitFenceSync, gitOffThread, gitlinkListArgs, gitlinkListEnv } from './safeGit.ts';

// w7291 (found by w7280's review): the fence lists the index (gitlinkListArgs, `ls-files -s -z -- :/`) before a call that
// covers it. In a partial clone with a sparse index that listing expands the index, reads the trees of the folders outside
// the sparse cone and, when one is missing, lazy-fetches it from the promisor remote: a child git that runs the transport
// the repository configured. The listing runs with the scan's environment, not the call's scanned overrides, so it gets
// GIT_NO_LAZY_FETCH=1 (gitlinkListEnv). The scan itself (`git config --get-regexp`) reads no object (measured, git 2.56.1).

const hasGit = spawnSync('git', ['--version']).status === 0;

test('w7291: the gitlink listing never lazy-fetches a tree a sparse partial clone lacks', { skip: !hasGit }, async (t) => {
  t.mock.method(console, 'warn', () => {});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safegitlazylist-'));
  try {
    const git = (cwd: string, ...a: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', '-c', 'core.autocrlf=false', '-c', 'advice.sparseIndexExpanded=false', ...a], { cwd, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const work = path.join(root, 'work');
    const marker = path.join(root, 'ran').replace(/\\/g, '/');
    git(root, 'init', '-q', '-b', 'main', work);
    for (const [f, s] of [['out/a.txt', 'a'], ['in/b.txt', 'b'], ['f.txt', 'f']]) {
      fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
      fs.writeFileSync(path.join(work, f), `${s}\n`);
    }
    git(work, 'add', '.');
    git(work, 'commit', '-qm', 'init');
    // A sparse index whose `out` folder is one tree entry, and that tree gone from the object store.
    git(work, 'sparse-checkout', 'set', '--cone', '--sparse-index', 'in');
    const tree = git(work, 'rev-parse', 'HEAD:out');
    fs.rmSync(path.join(work, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
    // A promisor remote over ssh whose repository-set transport command leaves a mark.
    git(work, 'config', 'core.repositoryformatversion', '1');
    git(work, 'config', 'extensions.partialclone', 'origin');
    git(work, 'config', 'remote.origin.url', 'ssh://example.invalid/x.git');
    git(work, 'config', 'remote.origin.promisor', 'true');
    git(work, 'config', 'core.sshCommand', `echo ran >> '${marker}'; false`);
    const plain = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: undefined };
    const list = gitlinkListArgs(['commit', '-m', 'x'], plain);
    assert.deepEqual(list, ['ls-files', '-s', '-z', '--', ':/'], 'a commit lists the whole index');
    // The control: the same listing without the guard lazy-fetches the tree and runs the command.
    spawnSync('git', list!, { cwd: work, env: { ...plain, GIT_LITERAL_PATHSPECS: '0' }, encoding: 'utf8' });
    assert.ok(fs.existsSync(marker), 'the control: the unguarded listing runs the repository-set command');
    fs.rmSync(marker);
    const listed = spawnSync('git', list!, { cwd: work, env: gitlinkListEnv(plain), encoding: 'utf8' });
    assert.equal(fs.existsSync(marker), false, 'the guarded listing fetches nothing');
    // What it does instead depends on the git: 2.56.1 on Windows crashes reading the missing tree (an access violation),
    // which the fence refuses (gitlinkCovered), as it did when the fetch itself failed.
    assert.notEqual(listed.status, null, 'the listing ends by itself');
    // All three fence paths, for the calls that list the whole index.
    // (gitFenceSync and gitFence only build the call; gitOffThread runs it too, so it gets the dry run.)
    for (const args of [['commit', '-m', 'x'], ['add', '-A'], ['stash', 'create']]) {
      gitFenceSync(args, { cwd: work, env: plain });
      await gitFence(args, { cwd: work, env: plain });
    }
    await gitOffThread(['commit', '--dry-run'], { cwd: work, env: plain });
    assert.equal(fs.existsSync(marker), false, 'no fence path ran the repository-set command');
    assert.equal(gitlinkListEnv(plain).GIT_NO_LAZY_FETCH, '1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

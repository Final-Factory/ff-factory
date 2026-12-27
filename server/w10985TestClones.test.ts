/** w10985: a throwaway clone our tests left in a closed worker's temp folder is no work; any clone that could be real still is. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { unpushedWorkWhy } from '../server/cleanup.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const REAL = ['A Person', '1234+person@users.noreply.github.com'] as const;
const TEST = ['t', 't@t'] as const;
const git = (cwd: string, who: readonly [string, string], ...a: string[]) =>
  execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: who[0], GIT_AUTHOR_EMAIL: who[1], GIT_COMMITTER_NAME: who[0], GIT_COMMITTER_EMAIL: who[1], GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' } }).trim();

/** The m3 case: tmp/ffa-c6860ae7/ffsb-pin-ZsgYiy/work, two commits, its origin a bare repository beside it. */
function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10985-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const session = path.join(root, 'tmp', 'ffa-c6860ae7');
  const at = path.join(session, 'ffsb-pin-ZsgYiy');
  fs.mkdirSync(at, { recursive: true });
  const origin = path.join(at, 'origin.git');
  const work = path.join(at, 'work');
  git(at, TEST, 'init', '-q', '--bare', origin);
  git(at, TEST, 'clone', '-q', origin, work);
  const commit = (who: readonly [string, string], msg: string, dir = work) => git(dir, who, 'commit', '-q', '--allow-empty', '-m', msg);
  commit(TEST, 'base');
  commit(TEST, 'm');
  return { root, session, at, origin, work, commit };
}

test('w10985: a test\'s own clone is no work, whatever its folder is called', async (t) => {
  const w = world(t);
  assert.equal(await unpushedWorkWhy(w.work), undefined);
  git(w.work, TEST, 'remote', 'set-url', 'origin', pathToFileURL(w.origin).href);
  assert.equal(await unpushedWorkWhy(w.work), undefined, 'a file: URL');
  git(w.work, TEST, 'remote', 'set-url', 'origin', '../origin.git');
  assert.equal(await unpushedWorkWhy(w.work), undefined, 'a relative path');
  fs.writeFileSync(path.join(w.work, 'a'), 'a');
  git(w.work, TEST, 'add', '.');
  git(w.work, TEST, 'stash');
  assert.equal(await unpushedWorkWhy(w.work), undefined, 'a stash of the test');
});

test('w10985: a remote anywhere else makes it a real clone', async (t) => {
  const w = world(t);
  const outside = path.join(w.root, 'outside.git');
  const other = path.join(w.root, 'tmp', 'ffa-c6860ae70', 'o.git');
  const urls = ['https://github.com/Final-Factory/ffu.git', 'git@github.com:Final-Factory/ffu.git', 'work:ffu.git', 'ext::ssh host ffu', 'ssh://host/x', outside, other, '../../../../outside.git', pathToFileURL(outside).href, 'file://server/share/x.git'];
  for (const url of urls) {
    git(w.work, TEST, 'remote', 'set-url', 'origin', url);
    assert.match((await unpushedWorkWhy(w.work)) ?? '', /2 commits on no remote/, url);
  }
  // A mix of both, as a second remote and as a push address only.
  git(w.work, TEST, 'remote', 'set-url', 'origin', w.origin);
  git(w.work, TEST, 'remote', 'add', 'hub', urls[0]!);
  assert.match((await unpushedWorkWhy(w.work)) ?? '', /2 commits/, 'a second remote');
  git(w.work, TEST, 'remote', 'remove', 'hub');
  git(w.work, TEST, 'remote', 'set-url', '--push', 'origin', urls[0]!);
  assert.match((await unpushedWorkWhy(w.work)) ?? '', /2 commits/, 'a push address');
  git(w.work, TEST, 'config', '--unset', 'remote.origin.pushurl');
  assert.equal(await unpushedWorkWhy(w.work), undefined);
  git(w.work, TEST, 'remote', 'remove', 'origin');
  assert.match((await unpushedWorkWhy(w.work)) ?? '', /2 commits/, 'no remote at all');
});

test('w10985: a local remote reached through a link out of the folder is outside', { skip: process.platform === 'win32' }, async (t) => {
  const w = world(t);
  const outside = path.join(w.root, 'outside');
  fs.mkdirSync(outside);
  fs.renameSync(w.origin, path.join(outside, 'origin.git'));
  fs.symlinkSync(outside, path.join(w.at, 'link'));
  git(w.work, TEST, 'remote', 'set-url', 'origin', path.join(w.at, 'link', 'origin.git'));
  assert.match((await unpushedWorkWhy(w.work)) ?? '', /2 commits/);
});

test('w10985: one commit of a person or a worker keeps it, wherever it is held', async (t) => {
  const kept = async (say: string, make: (w: ReturnType<typeof world>) => void) => {
    const w = world(t);
    make(w);
    assert.ok(await unpushedWorkWhy(w.work), say);
  };
  await kept('on the branch', (w) => w.commit(REAL, 'real'));
  await kept('on another branch', (w) => {
    git(w.work, REAL, 'checkout', '-q', '-b', 'side');
    w.commit(REAL, 'real');
    git(w.work, REAL, 'checkout', '-q', '-');
  });
  await kept('in a stash', (w) => {
    fs.writeFileSync(path.join(w.work, 'a'), 'a');
    git(w.work, REAL, 'add', '.');
    git(w.work, REAL, 'stash');
  });
  await kept('only its committer', (w) => git(w.work, REAL, 'commit', '-q', '--allow-empty', '--author=t <t@t>', '-m', 'real'));
  await kept('in the reflog only', (w) => {
    w.commit(REAL, 'real');
    git(w.work, TEST, 'reset', '-q', '--hard', 'HEAD~1');
  });
  await kept('a real clone inside it', (w) => {
    const inner = path.join(w.work, 'inner');
    git(w.at, REAL, 'init', '-q', inner);
    w.commit(REAL, 'real', inner);
  });
});

test('w10985: outside a worker\'s temp folder nothing is a test\'s own', async (t) => {
  const w = world(t);
  const plain = path.join(w.root, 'plain');
  fs.renameSync(w.at, plain);
  const work = path.join(plain, 'work');
  git(work, TEST, 'remote', 'set-url', 'origin', path.join(plain, 'origin.git'));
  // A worker runs this test in its own ffa folder: then every path here is inside one.
  if (/\/ffa-/.test(w.root.replace(/\\/g, '/'))) return;
  assert.match((await unpushedWorkWhy(work)) ?? '', /2 commits/);
});

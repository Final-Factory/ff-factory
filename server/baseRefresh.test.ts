import './testLocalRemotes.ts'; // w7790: the origin here is a bare repository in a temp folder
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { refreshBaseClone, SAVED_REFS, startBaseRefresh } from './baseRefresh.ts';

/** w467, change 11: the orchestrators' base clone follows origin/develop, with real git. */

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { stdio: 'pipe' }).toString().trim();

test('w467: the base clone is fetched and moved to origin/develop; with modified files its HEAD stays', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-baserefresh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const base = path.join(root, 'base');
  const data = path.join(root, 'data');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' });
  git(work, 'switch', '-q', '-c', 'develop');
  fs.writeFileSync(path.join(work, 'README.md'), 'one\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'one');
  git(work, 'push', '-q', '-u', 'origin', 'develop');
  execFileSync('git', ['clone', '-q', origin, base], { stdio: 'pipe' });
  assert.match(await refreshBaseClone(base, 'origin/develop', data), /^already at origin\/develop/, 'the same commit, now detached');
  assert.equal(git(base, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'detached');
  assert.match(await refreshBaseClone(base, 'origin/develop', data), /^already at origin\/develop/);
  // New code on origin: the next refresh brings the working tree there.
  fs.writeFileSync(path.join(work, 'README.md'), 'two\n');
  git(work, 'commit', '-q', '-am', 'two');
  git(work, 'push', '-q');
  assert.match(await refreshBaseClone(base, 'origin/develop', data), /^moved to origin\/develop \(\w{9} → \w{9}\)$/);
  assert.equal(fs.readFileSync(path.join(base, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'two\n');
  assert.equal(git(base, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'HEAD'));
  // Someone's modified file: left alone.
  fs.writeFileSync(path.join(work, 'README.md'), 'three\n');
  git(work, 'commit', '-q', '-am', 'three');
  git(work, 'push', '-q');
  fs.writeFileSync(path.join(base, 'README.md'), 'mine\n');
  assert.equal(await refreshBaseClone(base, 'origin/develop', data), 'the base clone has modified files: HEAD left where it is');
  assert.equal(fs.readFileSync(path.join(base, 'README.md'), 'utf8'), 'mine\n');
  // No clone there: nothing to do.
  assert.match(await refreshBaseClone(path.join(root, 'none'), 'origin/develop', data), /^no base clone at /);
});

test('w467: repo.refreshMinutes 0 starts no timer', () => {
  const stop = startBaseRefresh({ repo: { basePath: '/nowhere', refreshMinutes: 0 }, defaultBase: 'origin/develop', dataDir: '/nowhere-data' }, () => assert.fail('no log'));
  stop();
});

/** An origin with a first commit, a clone of it, and a second commit the clone does not have yet. */
function behind(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-baserefresh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const [origin, work, base, data] = ['origin.git', 'work', 'base', 'data'].map((d) => path.join(root, d)) as [string, string, string, string];
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' });
  git(work, 'switch', '-q', '-c', 'develop');
  git(work, 'config', 'core.autocrlf', 'false');
  for (const f of ['one.txt', 'two.txt', 'CLAUDE.md']) fs.writeFileSync(path.join(work, f), `${f}\n`);
  if (process.platform !== 'win32') fs.symlinkSync('CLAUDE.md', path.join(work, 'AGENTS.md'));
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'one');
  git(work, 'push', '-q', '-u', 'origin', 'develop');
  execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, base], { stdio: 'pipe' });
  fs.writeFileSync(path.join(work, 'one.txt'), 'newer\n');
  fs.writeFileSync(path.join(work, 'new.txt'), 'origin\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'two');
  git(work, 'push', '-q');
  const own = (dir = base) => refreshBaseClone(dir, 'origin/develop', data, undefined, true);
  return { root, work, base, own };
}
const savedRefs = (dir: string) => git(dir, 'for-each-ref', '--format=%(refname)', SAVED_REFS).split('\n').filter(Boolean);

test("w11565: a cell's own clone keeps modified files aside, staged and not, and HEAD moves", async (t) => {
  const { work, base, own } = behind(t);
  fs.writeFileSync(path.join(base, 'one.txt'), 'staged\n');
  git(base, 'add', 'one.txt');
  fs.writeFileSync(path.join(base, 'one.txt'), 'unstaged\n');
  fs.rmSync(path.join(base, 'two.txt'));
  fs.writeFileSync(path.join(base, 'untracked.txt'), 'untracked\n');
  assert.match(await own(), /^moved to origin\/develop \(.*\); modified files \(.*one\.txt.*\) kept as refs\/ff-saved\//);
  assert.equal(git(base, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'HEAD'));
  assert.equal(git(base, 'status', '--porcelain'), '?? untracked.txt');
  const [ref, ...more] = savedRefs(base);
  assert.equal(more.length, 0);
  assert.equal(git(base, 'show', `${ref}:one.txt`), 'unstaged');
  assert.equal(git(base, 'show', `${ref}^2:one.txt`), 'staged');
  assert.throws(() => git(base, 'cat-file', '-e', `${ref}:two.txt`), 'its deletion is in the commit too');
  assert.match(await own(), /^already at /);
  assert.deepEqual(savedRefs(base), [ref], 'nothing more to keep, and a fetch with --prune leaves it');
});

test('w11565: what cannot be kept is not touched, and an untracked file is never written over', async (t) => {
  const { base, own } = behind(t);
  const head = git(base, 'rev-parse', 'HEAD');
  fs.rmSync(path.join(base, 'two.txt'));
  fs.mkdirSync(path.join(base, 'two.txt'));
  fs.writeFileSync(path.join(base, 'two.txt', 'mine'), 'mine\n');
  assert.match(await own(), /^modified files could not be saved aside, HEAD left where it is: two\.txt is a folder now/);
  assert.equal(fs.readFileSync(path.join(base, 'two.txt', 'mine'), 'utf8'), 'mine\n');
  fs.rmSync(path.join(base, 'two.txt'), { recursive: true });
  // The new commit brings new.txt; an untracked one is in its way.
  fs.writeFileSync(path.join(base, 'new.txt'), 'mine\n');
  assert.match(await own(), /^checkout of origin\/develop failed: .*kept as refs\/ff-saved\//s);
  assert.equal(fs.readFileSync(path.join(base, 'new.txt'), 'utf8'), 'mine\n');
  assert.equal(git(base, 'rev-parse', 'HEAD'), head);
});

test('w11565: a clone copied with its links made absolute, as the move of Final Factory did, recovers', { skip: process.platform === 'win32' && 'links need a right there' }, async (t) => {
  const { root, work, base, own } = behind(t);
  const cell = path.join(root, 'cell');
  fs.cpSync(base, cell, { recursive: true, force: true });
  assert.equal(git(cell, 'status', '--porcelain'), 'M AGENTS.md');
  assert.match(await own(cell), /^moved to .*AGENTS\.md/);
  assert.equal(fs.readlinkSync(path.join(cell, 'AGENTS.md')), 'CLAUDE.md');
  assert.equal(git(cell, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'HEAD'));
});

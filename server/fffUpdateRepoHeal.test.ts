/**
 * w7240: fff-update clones root's bare clone again when a fetch fails on a corrupt one. The portal's unclean restarts
 * left empty loose objects in /srv/fff/app/repo.git and every fetch after failed ("object file ... is empty", "failed to
 * read delta-pack base object", "unpack-objects failed"), so no update could land. Against a fixture: a local origin, a
 * bare clone at the commit before, one release worktree, and the delta base of the next fetch emptied, it checks that
 * fetch_repo (deploy/vm/guest/lib.sh) heals it (the new commit is there, the release is still a clean worktree at its
 * commit, the dispatcher is told), that a healthy clone is left alone, and that a failed re-clone keeps the old clone.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB = path.join(REPO_ROOT, 'deploy/vm/guest');
// fff-update is the Linux VM's; on Windows only Git Bash runs it, which a worker opts into (FFF_VM_TESTS_ON_WINDOWS=1).
const skip = process.platform === 'win32' && !process.env.FFF_VM_TESTS_ON_WINDOWS ? "fff-update is the Linux VM's" : false;

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_TERMINAL_PROMPT: '0',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, HOME: cwd } }).trim();
}

// A file big enough that git sends the next version of it as a delta against this one.
const body = (n: number) => Array.from({ length: 400 }, (_, i) => `line ${i} of the file, version ${i === 200 ? n : 1}`).join('\n') + '\n';

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fff-repo-heal-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'src');
  const origin = path.join(dir, 'src.git');
  const app = path.join(dir, 'srv/fff/app');
  const repo = path.join(app, 'repo.git');
  const releases = path.join(app, 'releases');
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(releases, { recursive: true });
  git(src, 'init', '-q');
  const commit = (n: number) => {
    fs.writeFileSync(path.join(src, 'a.txt'), body(n));
    git(src, 'add', 'a.txt');
    git(src, 'commit', '-q', '-m', `v${n}`);
    git(src, 'push', '-q', origin, 'main');
    return git(src, 'rev-parse', 'HEAD');
  };
  git(dir, 'init', '-q', '--bare', origin);
  commit(1);
  // root's clone as ensure_repo makes it, then one small fetch: its objects arrive loose (under transfer.unpackLimit).
  git(dir, 'clone', '-q', '--bare', origin, repo);
  git(repo, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  git(repo, 'fetch', '-q', 'origin');
  const v2 = commit(2);
  git(repo, 'fetch', '-q', 'origin');
  const rel = path.join(releases, v2.slice(0, 12));
  git(repo, 'worktree', 'add', '--detach', '-q', rel, v2);
  const v3 = commit(3);
  const blob2 = git(repo, 'rev-parse', `${v2}:a.txt`);
  const loose = path.join(repo, 'objects', blob2.slice(0, 2), blob2.slice(2));
  return { dir, origin, app, repo, rel, v2, v3, blob2, loose };
}

// Runs fetch_repo from lib.sh as fff-update's prepare does, with tell_dispatcher writing to a file.
function fetchRepo(f: ReturnType<typeof fixture>, url: string) {
  const gitDir = execFileSync('bash', ['-c', 'dirname "$(command -v git)"'], { encoding: 'utf8' }).trim();
  const script = `. "$FFF_LIB/lib.sh"; tell_dispatcher() { printf '%s\\n' "$1" >>"$TOLD"; }; fetch_repo`;
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV, HOME: f.dir, FFF_TEST_NOROOT: '1', FFF_LIB: LIB, FFF_PATH_PREFIX: gitDir, REPO: f.repo, APP: f.app, FFF_REPO_URL: url, TOLD: path.join(f.dir, 'told') },
  });
  return { code: r.status, err: r.stderr };
}

test('w7240: a fetch that fails on an emptied object clones root\'s clone again, and the release stays a clean worktree at its commit', { skip }, (t) => {
  const f = fixture(t);
  assert.ok(fs.statSync(f.loose).size > 0, 'the fixture keeps v2\'s file as a loose object');
  fs.chmodSync(f.loose, 0o644);
  fs.writeFileSync(f.loose, '');
  // The failure the portal hit: the plain fetch fails on the empty delta base.
  const plain = spawnSync('git', ['-C', f.repo, 'fetch', '-q', 'origin'], { encoding: 'utf8', env: { ...process.env, ...GIT_ENV, HOME: f.dir } });
  assert.notEqual(plain.status, 0, 'the plain fetch fails on the corrupt clone');
  assert.match(plain.stderr, /is empty/);

  const r = fetchRepo(f, f.origin);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /is corrupt \(the object file objects\/[0-9a-f]{2}\/[0-9a-f]{38} is empty\)/);
  assert.equal(git(f.repo, 'rev-parse', 'refs/remotes/origin/main'), f.v3, 'the new clone has the new commit');
  assert.ok(fs.statSync(f.loose, { throwIfNoEntry: false })?.size !== 0, 'the empty object file is gone');
  assert.equal(git(f.rel, 'rev-parse', 'HEAD'), f.v2, 'the release is still at its commit');
  assert.equal(git(f.rel, 'status', '--porcelain'), '', 'the release is still a clean worktree of the clone');
  assert.equal(git(f.repo, 'fsck', '--connectivity-only', '--no-progress'), '');
  assert.deepEqual(fs.readdirSync(f.app).sort(), ['releases', 'repo.git'], 'no new clone or old copy is left beside it');
  assert.match(fs.readFileSync(path.join(f.dir, 'told'), 'utf8'), /was corrupt \(the object file .* is empty\), so fff-update cloned it again/);
});

test('w7240: a healthy clone is fetched as before, and a fetch that fails on a healthy clone dies without cloning', { skip }, (t) => {
  const f = fixture(t);
  const ok = fetchRepo(f, f.origin);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(git(f.repo, 'rev-parse', 'refs/remotes/origin/main'), f.v3);
  assert.doesNotMatch(ok.err, /corrupt/);

  git(f.repo, 'remote', 'set-url', 'origin', path.join(f.dir, 'missing.git'));
  const bad = fetchRepo(f, path.join(f.dir, 'missing.git'));
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /ERROR: git fetch of .*missing\.git failed/);
  assert.doesNotMatch(bad.err, /corrupt/);
  assert.equal(fs.existsSync(path.join(f.dir, 'told')), false);
});

test('w7240: when the new clone cannot be made, the corrupt clone is left as it was', { skip }, (t) => {
  const f = fixture(t);
  fs.chmodSync(f.loose, 0o644);
  fs.writeFileSync(f.loose, '');
  git(f.repo, 'remote', 'set-url', 'origin', f.origin);
  // origin answers the fetch (it fails on the empty object), but the URL the new clone is made from does not exist.
  const r = fetchRepo(f, path.join(f.dir, 'missing.git'));
  assert.notEqual(r.code, 0);
  assert.match(r.err, /ERROR: git clone of .*missing\.git failed; the corrupt clone .* is left as it was/);
  assert.equal(fs.statSync(f.loose).size, 0, 'the old clone is untouched');
  assert.equal(git(f.repo, 'rev-parse', 'refs/remotes/origin/main'), f.v2);
  assert.deepEqual(fs.readdirSync(f.app).sort(), ['releases', 'repo.git']);
});

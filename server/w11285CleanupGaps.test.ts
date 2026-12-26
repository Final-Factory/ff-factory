import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { leftFiles, lightClones, removeLeft, STALE_MS } from '../machine/gitLeftFiles.ts';
import { canFetchFrom, LIGHT_DIR, LightFolders, onlyHere, reposIn, type GitRun } from '../machine/lightFolders.ts';
import { copyLoose, dropCopy, looseState } from '../machine/looseCopy.ts';
import { pinnedOps } from './fsLink.ts';
import { run } from './proc.ts';

type T = { after: (f: () => void) => void };
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tmp = (t: T): string => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11285-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
const commit = (dir: string, file: string): string => {
  fs.writeFileSync(path.join(dir, file), file);
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-q', '-m', file);
  return sh(dir, 'rev-parse', 'HEAD');
};

/** Light folder `agent1` with a pushed clone `r`, whose remotes answer under a network address. */
function cloned(t: T) {
  const root = tmp(t);
  const bare = path.join(root, 'r.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  for (const k of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) sh(bare, 'config', k, 'true');
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  const repo = path.join(dir, 'r');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['clone', '-q', bare, repo], { stdio: 'ignore' });
  sh(repo, 'checkout', '-q', '-B', 'main');
  commit(repo, 'one');
  sh(repo, 'push', '-q', '-u', 'origin', 'main');
  let down = false;
  const git: GitRun = async (cwd, a, env) => {
    if (a[0] === 'remote' && a[1] === 'get-url') return { code: 0, stdout: 'https://example.com/o/r.git\n', stderr: '' };
    if (a[0] === 'ls-remote' && down) return { code: 128, stdout: '', stderr: 'fatal: could not read from remote repository' };
    return run('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } });
  };
  const remove = (o: { over?: true; retire?: boolean } = {}) => new LightFolders({ root: () => root, git, places: async () => [] }).remove('agent1', o);
  return { root, bare, dir, repo, git, remove, offline: (v: boolean) => (down = v) };
}

test('w11285: a plain delete keeps work on a branch the remote dropped unmerged, whatever the clone\'s own copy says', async (t) => {
  const c = cloned(t);
  sh(c.repo, 'checkout', '-q', '-b', 'w2');
  const sha = commit(c.repo, 'mine');
  sh(c.repo, 'push', '-q', '-u', 'origin', 'w2');
  sh(c.bare, 'update-ref', '-d', 'refs/heads/w2');
  assert.equal(sh(c.repo, 'rev-parse', 'refs/remotes/origin/w2'), sha, 'the clone still has its copy');
  await assert.rejects(c.remove(), /holds work its remotes lack \(r: 1 commit\(s\) its remotes do not have now\)/);
  assert.equal(sh(c.repo, 'rev-parse', 'HEAD'), sha);
  // Listed again, by a pull request: saved.
  sh(c.repo, 'push', '-q', 'origin', 'w2:refs/pull/3/head');
  c.offline(true);
  await assert.rejects(c.remove(), /its remote origin did not answer/, 'in doubt it stays');
  c.offline(false);
  assert.match(await c.remove(), /^Deleted/);
});

test('w11285: a plain delete still takes a clean clone that is behind its remote', async (t) => {
  const c = cloned(t);
  const other = path.join(c.root, 'other');
  execFileSync('git', ['clone', '-q', c.bare, other], { stdio: 'ignore' });
  commit(other, 'two');
  sh(other, 'push', '-q', 'origin', 'main');
  assert.match(await c.remove(), /^Deleted/);
});

const REFS: [string, string, (repo: string) => void][] = [
  ['an annotated tag\'s text', 'refs/tags/v1', (r) => void sh(r, 'tag', '-a', 'v1', '-m', 'what I measured')],
  ['a tag of a tag', 'refs/tags/v2', (r) => (sh(r, 'tag', '-a', 'v1', '-m', 'one'), sh(r, 'push', '-q', 'origin', 'v1'), void sh(r, 'tag', '-a', 'v2', '-m', 'two', 'v1'))],
  ['a file only a ref holds', 'refs/keep/x', (r) => {
    fs.writeFileSync(path.join(r, '.git', 'x'), 'notes');
    sh(r, 'update-ref', 'refs/keep/x', sh(r, 'hash-object', '-w', path.join(r, '.git', 'x')));
  }],
  ['a tagged file', 'refs/tags/f', (r) => void sh(r, 'tag', '-a', 'f', '-m', 'the file', sh(r, 'rev-parse', 'HEAD:one'))],
];
for (const [what, ref, make] of REFS)
  test(`w11285: ${what} keeps the folder in every mode though all commits are saved, and goes once a remote has it`, async (t) => {
    const c = cloned(t);
    make(c.repo);
    for (const o of [{}, { retire: true }, { over: true as const }]) await assert.rejects(c.remove(o), (e: Error) => e.message.includes(`r: 1 tag(s) with a text of their own, or refs to a file, its remotes do not have now: ${ref}`) && !/commit\(s\)/.test(e.message), JSON.stringify(o));
    sh(c.repo, 'push', '-q', 'origin', `${ref}:${ref}`);
    assert.deepEqual(await onlyHere(c.dir, c.git), []);
    assert.match(await c.remove(), /^Deleted/);
  });

test('w11285: a commit only an annotated tag holds is counted beside the tag, and a saved commit under a plain tag is not', async (t) => {
  const c = cloned(t);
  sh(c.repo, 'tag', 'plain');
  assert.deepEqual(await onlyHere(c.dir, c.git), []);
  sh(c.repo, 'checkout', '-q', '--detach');
  commit(c.repo, 'mine');
  sh(c.repo, 'tag', '-a', 'v1', '-m', 'x');
  sh(c.repo, 'checkout', '-q', 'main');
  assert.deepEqual(await onlyHere(c.dir, c.git), ['r: 1 commit(s) its remotes do not have now', 'r: 1 tag(s) with a text of their own, or refs to a file, its remotes do not have now: refs/tags/v1']);
});

test('w11285: a ref whose file a crash spoilt keeps the folder in every mode, and a spoilt copy of the remote\'s does not', async (t) => {
  const c = cloned(t);
  sh(c.repo, 'checkout', '-q', '-b', 'w2');
  const sha = commit(c.repo, 'mine');
  sh(c.repo, 'checkout', '-q', 'main');
  const heads = path.join(c.repo, '.git', 'refs', 'heads');
  const spoilt: [string, string][] = [['w2', ''], ['w2', '\0'.repeat(41)], ['w2', `${'0'.repeat(40)}\n`], ['w2 2', `${sha}\n`]];
  for (const [name, text] of spoilt) {
    fs.rmSync(path.join(heads, 'w2'), { force: true });
    fs.writeFileSync(path.join(heads, name), text);
    for (const o of [{}, { retire: true }, { over: true as const }]) await assert.rejects(c.remove(o), /its commits could not be compared with its remotes/, JSON.stringify([name, text, o]));
    fs.rmSync(path.join(heads, name));
  }
  fs.writeFileSync(path.join(c.repo, '.git', 'refs', 'remotes', 'origin', 'w9'), '');
  assert.match(await c.remove(), /^Deleted/);
});

test('w11285: a plain delete keeps a commit only a linked worktree\'s HEAD names, its folder there or not', async (t) => {
  const c = cloned(t);
  const wt = path.join(c.root, 'wt');
  sh(c.repo, 'worktree', 'add', '-q', '--detach', wt);
  commit(wt, 'mine');
  await assert.rejects(c.remove(), /r: 1 commit\(s\) its remotes do not have now/);
  fs.rmSync(wt, { recursive: true });
  await assert.rejects(c.remove(), /r: 1 commit\(s\) its remotes do not have now/);
});

test('w11285: a folder above a clone that became a link since leads the look nowhere else', async (t) => {
  const root = tmp(t);
  const work = path.join(root, 'agent-work');
  const pack = (d: string) => path.join(d, 'c', '.git', 'objects', 'pack');
  const mid = path.join(work, 'agent1', 'mid');
  const away = path.join(root, 'away');
  for (const d of [mid, away]) {
    fs.mkdirSync(pack(d), { recursive: true });
    fs.writeFileSync(path.join(pack(d), 'tmp_pack_abcdef'), Buffer.from('PACK\0\0\0\x02\0\0\x01\0\x90', 'latin1'));
  }
  const o = { now: Date.now() + 2 * STALE_MS, host: 'h', alive: () => false };
  const [clone] = await lightClones(work);
  const left = await leftFiles(clone!, o);
  assert.equal(left.length, 1);
  fs.renameSync(mid, `${mid}-x`);
  fs.symlinkSync(away, mid, 'junction');
  assert.deepEqual(await leftFiles(clone!, o), []);
  assert.deepEqual([...(await removeLeft(clone!, left, { ...o, root, hold: async () => undefined })).values()], ['kept: it changed']);
  assert.ok(fs.existsSync(path.join(pack(away), 'tmp_pack_abcdef')));
});

test('w11285: the look for what cut-off fetches left reaches every clone the delete check fetches into', async (t) => {
  const root = tmp(t);
  const at = (...p: string[]) => path.join(root, 'agent1', ...p);
  const found = [['r'], ['a', 'r'], ['a', 'b', 'c', 'd'], ['build'], ['target', 'ffr'], ['a', 'target', 'x']];
  for (const p of [...found, ['r', 'inner'], ['a', 'b', 'c', 'e', 'f'], ['target', 'debug', 'x'], ['node_modules', 'dist', 'y']]) fs.mkdirSync(at(...p, '.git'), { recursive: true });
  fs.mkdirSync(at('a', 'wt'));
  fs.writeFileSync(at('a', 'wt', '.git'), 'gitdir: elsewhere');
  const away = path.join(tmp(t), 'away');
  fs.mkdirSync(path.join(away, '.git'), { recursive: true });
  fs.symlinkSync(away, at('a', 'link'), 'junction');
  const clones = (await lightClones(root)).sort();
  assert.deepEqual(clones, found.map((p) => at(...p)).sort());
  assert.deepEqual(clones, reposIn(path.join(root, 'agent1')).filter((r) => r !== at('a', 'wt')).sort(), 'as the check sees them, a worktree aside');
});

test('w11285: a squash merge is told in the trunk of a remote with an unusual name', async (t) => {
  const c = cloned(t);
  const fork = path.join(c.root, 'fork.git');
  execFileSync('git', ['clone', '-q', '--bare', c.bare, fork], { stdio: 'ignore' });
  for (const k of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) sh(fork, 'config', k, 'true');
  const other = path.join(c.root, 'other');
  execFileSync('git', ['clone', '-q', fork, other], { stdio: 'ignore' });
  sh(c.repo, 'remote', 'add', 'my+fork', fork);
  sh(c.repo, 'checkout', '-q', '-b', 'w2');
  commit(c.repo, 'mine');
  await assert.rejects(c.remove({ over: true }), /1 commit\(s\) its remotes do not have now/);
  fs.writeFileSync(path.join(other, 'mine'), 'mine');
  commit(other, 'more');
  sh(other, 'push', '-q', 'origin', 'main');
  assert.match(await c.remove({ over: true }), /^Deleted/);
});

test('w11285: a remote\'s name is given to a fetch only where git reads it as nothing else', () => {
  for (const n of ['origin', 'my+fork', 'a/b', 'o.r', '@me', 'fork#2', 'größe']) assert.ok(canFetchFrom(n), n);
  for (const n of ['', '-x', '--upload-pack=x', 'a=b', 'a b', 'a\nb', 'a:b', '~a', 'a\\b']) assert.ok(!canFetchFrom(n), n);
});

/** A copy whose program is ended at its time limit half-way in `cut`: what it wrote stays under the temp name, as SIGKILL leaves it. */
const endedIn = (cut: string, also: (folder: string, tmp: string) => void = () => undefined): typeof pinnedOps => async (root, folder, opts, ops) => {
  const i = ops.findIndex((o) => o.name === cut);
  if (i < 0) return pinnedOps(root, folder, opts, ops);
  await pinnedOps(root, folder, opts, ops.slice(0, i));
  const op = ops[i]!;
  assert.ok(op.op === 'copy' && op.tmp);
  fs.writeFileSync(path.join(folder, op.tmp), fs.readFileSync(op.from).subarray(0, 3));
  also(folder, op.tmp);
  throw new Error('ended at its time limit');
};
function loose(t: T) {
  const root = tmp(t);
  const dir = path.join(root, 'agent1');
  const files = ['a.md', path.join('look', 'b', 'c.md'), path.join('look', 'b', 'd.md')];
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), 'findings');
  }
  const state = looseState(dir, files);
  assert.ok(typeof state !== 'string');
  const temp = path.join(root, 'ffa-a');
  return { dir, files, state, temp, to: path.join(temp, 'from-agent1') };
}

test('w11285: a copy that is cut off half-way through a file leaves nothing', async (t) => {
  const c = loose(t);
  await assert.rejects(copyLoose(c.dir, c.state, c.temp, 'from-agent1', endedIn('d.md')), /time limit/);
  assert.deepEqual(fs.readdirSync(c.temp), []);
  assert.ok(c.files.every((f) => fs.readFileSync(path.join(c.dir, f), 'utf8') === 'findings'));
  const copy = await copyLoose(c.dir, c.state, c.temp, 'from-agent1');
  assert.ok(c.files.every((f) => fs.readFileSync(path.join(copy.dir, f), 'utf8') === 'findings'));
  await dropCopy(copy);
  assert.deepEqual(fs.readdirSync(c.temp), []);
});

test('w11285: a file a program put beside a cut-off copy stays, one named like a temp file too, and so does one at the name itself', async (t) => {
  const c = loose(t);
  const like = `.${'ab'.repeat(12)}.tmp`;
  await assert.rejects(copyLoose(c.dir, c.state, c.temp, 'from-agent1', endedIn('d.md', (folder) => fs.writeFileSync(path.join(folder, like), 'x'))), /time limit/);
  const at = path.join(c.to, 'look', 'b');
  assert.deepEqual(fs.readdirSync(at), [like], 'the copy\'s own went, the other file stays');
  fs.rmSync(c.to, { recursive: true });

  const keep = path.join(c.dir, 'a.md');
  let name = '';
  await assert.rejects(copyLoose(c.dir, c.state, c.temp, 'from-agent1', endedIn('d.md', (folder, own) => {
    name = own;
    fs.writeFileSync(path.join(folder, own), 'longer than what was copied');
  })), /time limit/);
  assert.deepEqual(fs.readdirSync(at), [name], 'more than the copied file: not the copy\'s');
  fs.rmSync(c.to, { recursive: true });

  await assert.rejects(copyLoose(c.dir, c.state, c.temp, 'from-agent1', endedIn('d.md', (folder, own) => {
    fs.rmSync(path.join(folder, own));
    fs.symlinkSync(c.dir, path.join(folder, own), 'junction');
  })), /time limit/);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'findings', 'never through a link');
  assert.equal(fs.readdirSync(at).length, 1);
});

test('w10897: every pull request fetched to refs of the clone\'s own counts as saved, however many there are', async (t) => {
  const c = cloned(t);
  const main = sh(c.repo, 'rev-parse', 'HEAD');
  // 700 pull requests of two commits each, as `git fetch origin +refs/pull/*/head:refs/pr/*` leaves them.
  const one = (n: number, i: number, from: string) => `commit refs/pull/${n}/head\nmark :${n * 2 + i}\ncommitter t <t@users.noreply.github.com> ${1700000000 + n * 10 + i} +0000\ndata 1\nx\nfrom ${from}\nM 100644 inline p${n}-${i}\ndata 1\nx\n`;
  const all = Array.from({ length: 700 }, (_, k) => k + 1);
  execFileSync('git', ['-C', c.bare, 'fast-import', '--quiet'], { input: all.map((n) => one(n, 0, main) + one(n, 1, `:${n * 2}`)).join('') });
  sh(c.repo, 'fetch', '-q', 'origin', '+refs/pull/*/head:refs/pr/*');
  for (const n of [1, 350, 700]) {
    // On a commit below a pull request's newest: no ref on the remote is this one.
    sh(c.repo, 'checkout', '-q', '-B', `on-${n}`, `refs/pr/${n}~1`);
    assert.deepEqual(await onlyHere(c.dir, c.git), [], `pull request ${n}`);
  }
  // A commit of its own on top of one is counted alone, not with those of the pull request below it.
  sh(c.repo, 'checkout', '-q', '-B', 'mine', 'refs/pr/1');
  commit(c.repo, 'mine');
  await assert.rejects(c.remove(), /r: 1 commit\(s\) its remotes do not have now/);
  sh(c.repo, 'reset', '-q', '--hard', 'refs/pr/1');
  // One dropped from the remote is work again, beside all those it lists.
  sh(c.bare, 'update-ref', '-d', 'refs/pull/350/head');
  await assert.rejects(c.remove(), /r: 2 commit\(s\) its remotes do not have now/);
  sh(c.repo, 'push', '-q', 'origin', 'refs/pr/350:refs/pull/350/head');
  assert.match(await c.remove(), /^Deleted/);
});

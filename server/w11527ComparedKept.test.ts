/** What a light folder's check keeps of its comparisons with the default branch (machine/comparedWithTrunk.ts). */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { comparedBefore, comparedEver, comparedKept, forgetCompared, keepComparedIn, rememberCompared, UNSAVED_MS } from '../machine/comparedWithTrunk.ts';
import { LIGHT_DIR, onlyHere, type GitRun } from '../machine/lightFolders.ts';
import { forgetAncestors, type AskGithub } from '../machine/onGithub.ts';
import { GITHUB_LATER } from '../shared/folderState.ts';
import { run } from './proc.ts';

beforeEach(() => {
  forgetCompared();
  forgetAncestors();
});

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A light folder with a clone, and `full`, where others push to the same remote. */
function folder(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-compared-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'r.git');
  const full = path.join(root, 'full');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  for (const k of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) sh(bare, 'config', k, 'true');
  execFileSync('git', ['clone', '-q', bare, full], { stdio: 'ignore' });
  const write = (dir: string, files: Record<string, string | null>, message = 'change'): string => {
    for (const [f, text] of Object.entries(files)) {
      const p = path.join(dir, f);
      if (text === null) fs.rmSync(p);
      else {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, text);
      }
    }
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', message);
    return sh(dir, 'rev-parse', 'HEAD');
  };
  const trunk = (files: Record<string, string | null>, message?: string): string => {
    const sha = write(full, files, message);
    sh(full, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/main');
    return sha;
  };
  sh(full, 'checkout', '-q', '-B', 'main');
  trunk({ base: 'base\n' });
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  const repo = path.join(dir, 'r');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['clone', '-q', bare, repo], { stdio: 'ignore' });
  const branch = (name: string, files: Record<string, string | null>): string => {
    sh(repo, 'checkout', '-q', '-b', name, 'origin/main');
    return write(repo, files);
  };
  const compared: string[] = [];
  const ran: string[][] = [];
  let failing = '';
  let onSecond = (): void => {};
  const git: GitRun = async (cwd, a, env) => {
    ran.push(a);
    if (a[0] === 'remote' && a[1] === 'get-url') return { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' };
    if (a.includes('merge-tree') && compared.push(a.at(-1)!) === 2) onSecond();
    if (failing && a.includes(failing)) return { code: 128, stdout: '', stderr: 'fatal: the remote end hung up' };
    return run('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } });
  };
  /** One check: what it found, and the commits it compared. */
  const check = async (until?: number, github?: AskGithub) => {
    compared.length = 0;
    ran.length = 0;
    const g: GitRun = Object.assign((...x: Parameters<GitRun>) => git(...x), { ...(until === undefined ? {} : { until }), ...(github ? { github } : {}) });
    const found = await onlyHere(dir, g, { files: [], commits: [], commitCount: 0, made: [] });
    return { found: found.join('; '), compared: [...new Set(compared)] };
  };
  return { root, bare, full, repo, trunk, branch, check, ran, fail: (arg: string) => (failing = arg), atSecond: (f: () => void) => (onSecond = f) };
}
const left = (n: number) => new RegExp(`(^|\\D)${n} commit\\(s\\) its remotes do not have now`);

test('w11527: what was compared is not compared again, after a restart and though the default branch moved on', async (t) => {
  const c = folder(t);
  c.branch('saved', { a: 'a\n' });
  c.branch('unsaved', { b: 'b\n' });
  c.trunk({ a: 'a\n' }, 'squash of saved');
  const file = path.join(c.root, 'compared.txt');
  keepComparedIn(file);
  const first = await c.check();
  assert.match(first.found, left(1));
  assert.equal(first.compared.length, 2);
  await comparedKept();
  forgetCompared();
  keepComparedIn(file);
  c.trunk({ other: 'x\n' });
  const second = await c.check();
  assert.match(second.found, left(1));
  assert.deepEqual(second.compared, []);
});

test('w11527: checks that run out of time go on where the one before stopped, until every commit is seen to', async (t) => {
  const c = folder(t);
  for (let i = 0; i < 6; i++) c.branch(`saved${i}`, { [`f${i}`]: `${i}\n` });
  c.trunk(Object.fromEntries([0, 1, 2, 3, 4, 5].map((i) => [`f${i}`, `${i}\n`])), 'squash of all');
  const now = performance.now.bind(performance);
  let ahead = 0;
  t.mock.method(performance, 'now', () => now() + ahead);
  c.atSecond(() => (ahead += 60 * 60_000));
  const seen: string[] = [];
  let last = '';
  for (let i = 0; i < 3; i++) {
    c.trunk({ moving: `${i}\n` });
    const r = await c.check(performance.now() + 30 * 60_000);
    seen.push(...r.compared);
    last = r.found;
    if (i === 0) assert.match(last, new RegExp(`ran out of time before it had seen to every commit; ${GITHUB_LATER}`));
  }
  assert.equal(seen.length, 6);
  assert.equal(new Set(seen).size, 6, 'none was compared twice');
  assert.equal(last, '');
});

test('w11527: a change the default branch took back, or that was forced away, counts again', async (t) => {
  const c = folder(t);
  const sha = c.branch('saved', { a: 'a\n' });
  const before = sh(c.full, 'rev-parse', 'HEAD');
  c.trunk({ a: 'a\n' }, 'squash of saved');
  assert.equal((await c.check()).found, '');
  c.trunk({ a: null }, 'taken back');
  let r = await c.check();
  assert.match(r.found, left(1));
  assert.deepEqual(r.compared, [sha]);
  c.trunk({ a: 'a\n' }, 'in again');
  assert.equal((await c.check()).found, '');
  sh(c.full, 'reset', '-q', '--hard', before);
  c.trunk({ z: 'z\n' }, 'forced');
  r = await c.check();
  assert.match(r.found, left(1), 'the tip that had it is no longer listed');
});

test('w11527: a change the default branch has under another name is compared each time', async (t) => {
  const c = folder(t);
  const text = Array.from({ length: 40 }, (_, i) => `line ${i}\n`);
  c.trunk({ old: text.join('') });
  sh(c.repo, 'fetch', '-q');
  const changed = text.with(20, 'changed\n').join('');
  const sha = c.branch('saved', { old: changed });
  c.trunk({ old: null, renamed: changed }, 'squash of saved, renamed');
  assert.equal((await c.check()).found, '');
  assert.deepEqual((await c.check()).compared, [sha]);
  c.trunk({ renamed: text.join('') }, 'taken back under the new name');
  assert.match((await c.check()).found, left(1));
});

test('w11527: an unsaved commit whose work reaches the default branch later is found saved', async (t) => {
  const c = folder(t);
  c.branch('later', { a: 'a\n' });
  c.trunk({ z: 'z\n' });
  assert.match((await c.check()).found, left(1));
  c.trunk({ a: 'a\n' }, 'squash of later');
  assert.equal((await c.check()).found, '');
});

test('w11527: a comparison git could not finish is not kept', async (t) => {
  const c = folder(t);
  const sha = c.branch('saved', { a: 'a\n' });
  c.trunk({ a: 'a\n' }, 'squash of saved');
  for (const step of ['merge-tree', '--name-only']) {
    c.fail(step);
    assert.match((await c.check()).found, /could not be compared with its default branch/, step);
  }
  c.fail('');
  const r = await c.check();
  assert.deepEqual([r.found, r.compared], ['', [sha]]);
});

for (const step of ['diff-tree', 'ls-tree'])
  test(`w11527: when git cannot say what an answer rests on (${step}), it is not kept`, async (t) => {
    const c = folder(t);
    const sha = c.branch('saved', { a: 'a\n' });
    const other = c.branch('unsaved', { b: 'b\n' });
    c.trunk({ a: 'a\n' }, 'squash of saved');
    c.fail(step);
    assert.match((await c.check()).found, left(1));
    assert.deepEqual((await c.check()).compared.sort(), [sha, other].sort());
  });

test('w11527: the answer for one commit is none for another that changed the same file', async (t) => {
  const c = folder(t);
  c.branch('one', { f: '1\n' });
  c.branch('two', { f: '2\n' });
  c.trunk({ f: '1\n' }, 'squash of one');
  assert.match((await c.check()).found, left(1));
  assert.match((await c.check()).found, left(1));
  c.trunk({ f: '2\n' }, 'the other one');
  assert.match((await c.check()).found, left(1));
});

test('w11527: a file mode or a submodule that the default branch took back counts again', async (t) => {
  const c = folder(t);
  const module = (dir: string, sha: string) => {
    sh(dir, 'update-index', '--add', '--cacheinfo', `160000,${sha},mod`);
    sh(dir, 'commit', '-q', '-m', `module in ${dir}`);
  };
  const push = () => sh(c.full, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const mode = (dir: string, x: string) => {
    sh(dir, 'update-index', `--chmod=${x}x`, 'base');
    sh(dir, 'commit', '-q', '-m', `mode in ${dir}`);
  };
  fs.writeFileSync(path.join(c.full, '.gitmodules'), '[submodule "mod"]\n\tpath = mod\n\turl = ./mod\n\tignore = all\n');
  sh(c.full, 'add', '.gitmodules');
  module(c.full, '1'.repeat(40));
  push();
  sh(c.repo, 'fetch', '-q');
  sh(c.repo, 'checkout', '-q', '-b', 'mode', 'origin/main');
  mode(c.repo, '+');
  sh(c.repo, 'checkout', '-q', '-f', '-b', 'module', 'origin/main');
  module(c.repo, '2'.repeat(40));
  // Where .gitmodules is, so that its `ignore = all` applies.
  sh(c.repo, 'checkout', '-q', '-f', '--detach', 'origin/main');
  mode(c.full, '+');
  module(c.full, '2'.repeat(40));
  push();
  assert.equal((await c.check()).found, '');
  mode(c.full, '-');
  push();
  assert.match((await c.check()).found, left(1));
  module(c.full, '1'.repeat(40));
  push();
  assert.match((await c.check()).found, left(2));
});

test('w11527: a commit with several merge bases is compared each time', async (t) => {
  const c = folder(t);
  const one = c.trunk({ one: '1\n' });
  const two = c.branch('side', { two: '2\n' });
  sh(c.repo, 'push', '-q', 'origin', 'side');
  sh(c.repo, 'fetch', '-q');
  sh(c.repo, 'merge', '-q', '--no-edit', one);
  fs.writeFileSync(path.join(c.repo, 'mine'), 'mine\n');
  sh(c.repo, 'add', '-A');
  sh(c.repo, 'commit', '-q', '-m', 'mine');
  const sha = sh(c.repo, 'rev-parse', 'HEAD');
  sh(c.full, 'fetch', '-q');
  sh(c.full, 'merge', '-q', '--no-edit', two);
  c.trunk({ mine: 'mine\n' }, 'squash of side');
  assert.equal(sh(c.full, 'merge-base', '--all', 'HEAD', two).split('\n').length, 1);
  for (let i = 0; i < 2; i++) {
    const r = await c.check();
    assert.deepEqual([r.found, r.compared], ['', [sha]]);
  }
});

test('w11527: a check that only compared again what moved does not say it is asked again later', async (t) => {
  const c = folder(t);
  for (const n of [1, 2, 3, 4]) c.branch(`b${n}`, { f: `${n}\n` });
  const now = performance.now.bind(performance);
  let ahead = 0;
  t.mock.method(performance, 'now', () => now() + ahead);
  c.atSecond(() => (ahead += 60 * 60_000));
  const said: boolean[] = [];
  for (let i = 0; i < 2; i++) {
    c.trunk({ f: `trunk ${i}\n` });
    const { found } = await c.check(performance.now() + 30 * 60_000);
    assert.match(found, /ran out of time before it had seen to every commit/);
    said.push(found.includes(GITHUB_LATER));
  }
  assert.deepEqual(said, [true, false]);
});

test('w11527: a damaged ref does not keep the others from being read', async (t) => {
  const c = folder(t);
  const sha = c.branch('w900-b', { f: '1\n' });
  fs.writeFileSync(path.join(c.repo, '.git/refs/remotes/origin/w1'), '');
  await c.check(undefined, async () => ({ status: 200, body: [] }));
  const list = c.ran.find((a) => a.includes('rev-list') && a.includes('--parents') && a.includes('--branches') && a.includes('--remotes'));
  assert.ok(list);
  assert.ok(sh(c.repo, ...list.slice(list.indexOf('rev-list'))).includes(sha));
});

test('w11527: which branches hold a commit GitHub is asked about is read once for all of them', async (t) => {
  const c = folder(t);
  for (let i = 0; i < 4; i++) c.branch(`w9${i}00-b`, { [`f${i}`]: `${i}\n` });
  const asked: string[] = [];
  await c.check(undefined, async (p) => {
    asked.push(p);
    return { status: 200, body: [] };
  });
  assert.equal(asked.filter((p) => p.includes('/pulls')).length, 4);
  assert.ok(asked.some((p) => p.includes('/compare/')), 'the default branch is compared with');
  assert.equal(c.ran.filter((a) => a.includes('--contains')).length, 0);
  assert.equal(c.ran.filter((a) => a.includes('rev-list') && a.includes('--parents') && a.includes('--branches') && a.includes('--remotes')).length, 1);
});

test('w11527: "not in the default branch" is worked out again after a week, and a broken or older line is no answer', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-compared-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(64)) as [string, string, string, string];
  const s = 'e'.repeat(40);
  const file = path.join(root, 'compared.txt');
  fs.writeFileSync(file, `c0 ${s} ${c} in 5\nc1 ${s} ${d.slice(1)} in 5\nc1 ${s} ${d} i`);
  keepComparedIn(file);
  rememberCompared(s, a, true, 1000);
  rememberCompared(s, b, false, 1000);
  await comparedKept();
  forgetCompared();
  keepComparedIn(file);
  assert.deepEqual([comparedEver(s), comparedEver('f'.repeat(40))], [true, false]);
  assert.equal(comparedBefore(s, a, 1000 + 2 * UNSAVED_MS), true);
  assert.equal(comparedBefore(s, b, 1000 + UNSAVED_MS), false);
  assert.equal(comparedBefore(s, b, 1001 + UNSAVED_MS), undefined);
  assert.equal(comparedBefore(s, c), undefined);
  assert.equal(comparedBefore(s, d), undefined);
});

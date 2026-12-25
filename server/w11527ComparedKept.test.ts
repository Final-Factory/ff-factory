/** What a light folder's check keeps of its comparisons with the default branch (machine/comparedWithTrunk.ts). */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { comparedBefore, comparedKept, forgetCompared, keepComparedIn, rememberCompared, UNSAVED_MS } from '../machine/comparedWithTrunk.ts';
import { LIGHT_DIR, onlyHere, type GitRun } from '../machine/lightFolders.ts';
import { forgetAncestors } from '../machine/onGithub.ts';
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
  let failing = '';
  let onSecond = (): void => {};
  const git: GitRun = async (cwd, a, env) => {
    if (a[0] === 'remote' && a[1] === 'get-url') return { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' };
    if (a.includes('merge-tree') && compared.push(a.at(-1)!) === 2) onSecond();
    if (failing && a.includes(failing)) return { code: 128, stdout: '', stderr: 'fatal: the remote end hung up' };
    return run('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } });
  };
  /** One check: what it found, and the commits it compared. */
  const check = async (until?: number) => {
    compared.length = 0;
    const g: GitRun = until === undefined ? git : Object.assign((...x: Parameters<GitRun>) => git(...x), { until });
    const found = await onlyHere(dir, g, { files: [], commits: [], commitCount: 0, made: [] });
    return { found: found.join('; '), compared: [...new Set(compared)] };
  };
  return { root, bare, full, repo, trunk, branch, check, compared, fail: (arg: string) => (failing = arg), atSecond: (f: () => void) => (onSecond = f) };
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
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  c.atSecond(() => t.mock.timers.setTime(Date.now() + 2 * 60_000));
  const seen: string[] = [];
  let last = '';
  for (let i = 0; i < 3; i++) {
    c.trunk({ moving: `${i}\n` });
    const r = await c.check(Date.now() + 60_000);
    seen.push(...r.compared);
    last = r.found;
    if (i === 0) assert.match(last, /ran out of time before it had seen to every commit/);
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

test('w11527: what cannot be told without a download, or rests on several bases, is compared as before', async (t) => {
  const c = folder(t);
  const sha = c.branch('saved', { a: 'a\n' });
  c.trunk({ a: 'a\n' }, 'squash of saved');
  c.fail('diff-tree');
  assert.equal((await c.check()).found, '');
  assert.deepEqual((await c.check()).compared, [sha]);
});

test('w11527: "not in the default branch" is worked out again after a week, and a broken or older line is no answer', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-compared-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(64)) as [string, string, string, string];
  const file = path.join(root, 'compared.txt');
  fs.writeFileSync(file, `c0 ${c} in 5\nc1 ${d.slice(1)} in 5\nc1 ${d} i`);
  keepComparedIn(file);
  rememberCompared(a, true, 1000);
  rememberCompared(b, false, 1000);
  await comparedKept();
  forgetCompared();
  keepComparedIn(file);
  assert.equal(comparedBefore(a, 1000 + 2 * UNSAVED_MS), true);
  assert.equal(comparedBefore(b, 1000 + UNSAVED_MS), false);
  assert.equal(comparedBefore(b, 1001 + UNSAVED_MS), undefined);
  assert.equal(comparedBefore(c), undefined);
  assert.equal(comparedBefore(d), undefined);
});

/** What a light folder's check keeps of its comparisons with the default branch (machine/inTrunk.ts), and that it never makes unsaved work look saved. */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { comparedKept, forgetCompared, keepComparedIn } from '../machine/inTrunk.ts';
import { LIGHT_DIR, LightFolders, type GitRun } from '../machine/lightFolders.ts';
import { ancestorsKept, forgetAncestors, keepAncestorsIn, type AskGithub } from '../machine/onGithub.ts';
import { GITHUB_LATER, UNCHECKED } from '../shared/folderState.ts';
import { run } from './proc.ts';

beforeEach(() => {
  forgetAncestors();
  forgetCompared();
});

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const LINES = Array.from({ length: 12 }, (_, i) => `line ${i}`);

/** A light folder whose clone has `n` branches no remote lists, each changing `f<i>`, and `full`, where the default branch is moved on. */
function clone(t: { after: (f: () => void) => void }, n: number) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-compared-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const bare = path.join(root, 'r.git');
  const full = path.join(root, 'full');
  const url = pathToFileURL(bare).href;
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  for (const k of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) sh(bare, 'config', k, 'true');
  execFileSync('git', ['clone', '-q', url, full], { stdio: 'ignore' });
  const write = (dir: string, files: Record<string, string>, message = 'change'): string => {
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), text);
    }
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '--allow-empty', '-m', message);
    return sh(dir, 'rev-parse', 'HEAD');
  };
  const text = (last = '') => [...LINES, last].join('\n') + '\n';
  sh(full, 'checkout', '-q', '-B', 'main');
  const first = write(full, { other: 'x\n', ...Object.fromEntries([...Array(n).keys()].map((i) => [`f${i}`, text()])) }, 'first');
  const push = (...more: string[]) => sh(full, 'push', '-q', ...more, 'origin', 'main');
  push();
  const repo = path.join(root, LIGHT_DIR, 'agent1', 'r');
  fs.mkdirSync(path.dirname(repo), { recursive: true });
  execFileSync('git', ['clone', '-q', url, repo], { stdio: 'ignore' });
  const shas = [...Array(n).keys()].map((i) => {
    sh(repo, 'checkout', '-q', '-B', `b${i}`, 'origin/main');
    return write(repo, { [`f${i}`]: text(`work ${i}`) }, `work ${i}`);
  });
  /** The default branch takes branch `i`'s change in as a commit of its own, as a squash merge does. */
  const squash = (...which: number[]) => {
    const at = write(full, Object.fromEntries(which.map((i) => [`f${i}`, text(`work ${i}`)])), 'squashed');
    push();
    return at;
  };
  /** Which commits were compared by content since `ran` was emptied. */
  const ran: string[][] = [];
  const compared = () => ran.filter((a) => a.includes('merge-tree')).map((a) => a.at(-1)!);
  const hooks: { before?: (a: string[]) => { code: number; stdout: string; stderr: string } | undefined } = {};
  // Every commit is one GitHub never got, so only the comparison can tell.
  const github: AskGithub = async () => ({ status: 422 });
  const git: GitRun = Object.assign(
    async (cwd: string, a: string[], env?: Record<string, string>) => {
      ran.push(a);
      const instead = hooks.before?.(a);
      if (instead) return instead;
      if (a[0] === 'remote' && a[1] === 'get-url') return { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' };
      return run('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } });
    },
    { github },
  );
  const remove = (checkMs?: number) => {
    ran.length = 0;
    return new LightFolders({ root: () => root, git, places: async () => [], ...(checkMs === undefined ? {} : { checkMs }) }).remove('agent1', { over: true });
  };
  /** The daemon starts again, with what it kept in its files. */
  const restart = async () => {
    await Promise.all([comparedKept(), ancestorsKept()]);
    forgetCompared();
    forgetAncestors();
    keepComparedIn(path.join(root, 'compared.txt'));
    keepAncestorsIn(path.join(root, 'saved.txt'));
  };
  return { root, bare, full, repo, shas, first, text, write, push, squash, ran, compared, hooks, remove, restart };
}
const unsaved = (n: number) => (e: Error) => e.message.includes(`${n} commit(s) its remotes do not have now`);

test('w11527: a check that ran out of time goes on where it stopped, after a restart and though the default branch moved on', async (t) => {
  const c = clone(t, 5);
  c.squash(0, 1, 2, 3, 4);
  await c.restart();
  let late = 0;
  const now = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => now() + late);
  let trees = 0;
  // Out of time once two are compared.
  c.hooks.before = (a) => {
    if (a.includes('merge-tree') && ++trees === 2) late = 60 * 60_000;
    return undefined;
  };
  await assert.rejects(c.remove(), (e: Error) => unsaved(3)(e) && /ran out of time/.test(e.message) && e.message.includes(GITHUB_LATER) && e.message.endsWith(UNCHECKED));
  const before = c.compared();
  assert.equal(before.length, 2);
  c.hooks.before = undefined;
  late = 0;
  await c.restart();
  c.write(c.full, { other: 'moved on\n' });
  c.push();
  assert.match(await c.remove(), /^Deleted/);
  assert.equal(c.compared().length, 3, 'only the rest is compared');
  assert.ok(c.compared().every((sha) => !before.includes(sha)));
});

test('w11527: a change the default branch took back since is unsaved again, though it was found saved', async (t) => {
  const c = clone(t, 2);
  // Branch 1 is saved nowhere, so the folder stays and is checked again.
  c.squash(0);
  await assert.rejects(c.remove(), unsaved(1));
  c.write(c.full, { f0: c.text() }, 'taken back');
  c.push();
  await assert.rejects(c.remove(), unsaved(2));
  assert.deepEqual(c.compared(), [c.shas[0]], 'the one whose file moved is compared again');
});

test('w11527: what was found counts for nothing once the remote\'s branch was forced back or is another', async (t) => {
  const c = clone(t, 2);
  c.squash(0);
  await assert.rejects(c.remove(), unsaved(1));
  sh(c.full, 'reset', '-q', '--hard', c.first);
  c.push('--force');
  await assert.rejects(c.remove(), unsaved(2), 'forced back');
  // The same files again, on a line of commits that does not hold the one it was found in.
  c.squash(0);
  await assert.rejects(c.remove(), unsaved(1));
  sh(c.full, 'reset', '-q', '--hard', c.first);
  c.write(c.full, { f0: c.text('work 0'), other: 'elsewhere\n' }, 'another line');
  c.push('--force');
  await assert.rejects(c.remove(), unsaved(1));
  assert.deepEqual(c.compared().sort(), [...c.shas].sort(), 'both are compared anew');
});

test('w11527: work the default branch has under another name is compared each time, so a change to that name is seen', async (t) => {
  const c = clone(t, 2);
  c.squash(0);
  sh(c.full, 'mv', 'f0', 'renamed');
  c.write(c.full, {}, 'renamed');
  c.push();
  await assert.rejects(c.remove(), unsaved(1), 'git follows the rename');
  c.write(c.full, { renamed: c.text() }, 'taken back under its new name');
  c.push();
  await assert.rejects(c.remove(), unsaved(2));
});

test('w11527: an unsaved commit stays unsaved without a new comparison, and is compared again once its file moves', async (t) => {
  const c = clone(t, 2);
  await assert.rejects(c.remove(), unsaved(2));
  assert.equal(c.compared().length, 2);
  c.write(c.full, { other: 'moved on\n' });
  c.push();
  await assert.rejects(c.remove(), (e: Error) => unsaved(2)(e) && !e.message.includes(UNCHECKED));
  assert.deepEqual(c.compared(), []);
  c.squash(0, 1);
  assert.match(await c.remove(), /^Deleted/);
});

test('w11527: a branch that merged the default branch in since is compared anew', async (t) => {
  const c = clone(t, 2);
  c.squash(0);
  await assert.rejects(c.remove(), unsaved(1));
  // Branch 0 takes the default branch in and goes on: another commit, with nothing remembered.
  sh(c.repo, 'fetch', '-q', 'origin');
  sh(c.repo, 'checkout', '-q', 'b0');
  sh(c.repo, 'merge', '-q', '-m', 'merge', 'origin/main');
  c.write(c.repo, { f0: c.text('more work') });
  await assert.rejects(c.remove(), (e: Error) => /[1-9]\d* commit\(s\) its remotes do not have now/.test(e.message) && !unsaved(1)(e));
});

test('w11527: a commit with two merge bases is remembered, and a change taken back is still seen', async (t) => {
  const c = clone(t, 2);
  // The branch and the default branch each merged the other's earlier commit: neither of those two holds the other.
  const early = c.shas[0]!;
  const other = c.write(c.full, { other: 'on main\n' });
  sh(c.repo, 'push', '-q', pathToFileURL(c.bare).href, `${early}:refs/heads/tmp`);
  sh(c.full, 'fetch', '-q', 'origin', 'tmp');
  sh(c.full, 'merge', '-q', '-m', 'main takes the early one', early);
  c.push();
  sh(c.bare, 'update-ref', '-d', 'refs/heads/tmp');
  sh(c.repo, 'fetch', '-q', 'origin');
  sh(c.repo, 'checkout', '-q', 'b0');
  sh(c.repo, 'merge', '-q', '-m', 'the branch takes main as it was', other);
  const tip = c.write(c.repo, { f0: c.text('more work') });
  c.write(c.full, { f0: c.text('more work') }, 'squashed');
  c.push();
  sh(c.repo, 'fetch', '-q', 'origin');
  assert.equal(sh(c.repo, 'merge-base', '--all', 'origin/main', tip).split('\n').length, 2);
  await assert.rejects(c.remove(), unsaved(1));
  assert.ok(c.compared().includes(tip));
  c.write(c.full, { elsewhere: 'moved on\n' });
  c.push();
  await assert.rejects(c.remove(), unsaved(1));
  assert.deepEqual(c.compared(), [], 'nothing any of them changed has moved');
  c.write(c.full, { f0: c.text() }, 'taken back');
  c.push();
  await assert.rejects(c.remove(), (e: Error) => !unsaved(1)(e));
  assert.ok(c.compared().includes(tip));
});

test('w11527: a comparison git could not finish is not remembered', async (t) => {
  const c = clone(t, 1);
  c.squash(0);
  c.hooks.before = (a) => (a.includes('merge-tree') ? { code: 128, stdout: '', stderr: 'fatal: could not fetch' } : undefined);
  await assert.rejects(c.remove(), (e: Error) => unsaved(1)(e) && e.message.endsWith(UNCHECKED));
  c.hooks.before = undefined;
  assert.match(await c.remove(), /^Deleted/);
});

test('w11527: when git cannot say what moved, the commit is compared anew', async (t) => {
  const c = clone(t, 2);
  c.squash(0);
  await assert.rejects(c.remove(), unsaved(1));
  c.write(c.full, { f0: c.text() }, 'taken back');
  c.push();
  for (const cut of ['--is-ancestor', '--all', '--name-only']) {
    c.hooks.before = (a) => (a.includes(cut) && (a.includes('merge-base') || a.includes('diff')) ? { code: 128, stdout: '', stderr: 'fatal' } : undefined);
    await assert.rejects(c.remove(), unsaved(2), cut);
  }
});

test('w11527: the file of what was found: a line cut off or made up proves nothing, and it does not grow for ever', async (t) => {
  const c = clone(t, 1);
  const file = path.join(c.root, 'compared.txt');
  const trunk = sh(c.full, 'rev-parse', 'HEAD');
  fs.writeFileSync(file, `${c.shas[0]} ${trunk} save\n${c.shas[0]} ${trunk.slice(0, 20)} saved\n${c.shas[0]} saved\n`);
  await c.restart();
  await assert.rejects(c.remove(), unsaved(1));
  assert.equal(c.compared().length, 1);
  const id = (n: number) => n.toString(16).padStart(40, '0');
  await comparedKept();
  fs.writeFileSync(file, Array.from({ length: 2005 }, (_, i) => `${id(i)} ${id(9999)} unsaved\n`).join(''));
  await c.restart();
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2000);
  // A file that cannot be written only costs the comparisons again.
  forgetCompared();
  keepComparedIn(c.root);
  await assert.rejects(c.remove(), unsaved(1));
  await comparedKept();
});

test('w11527: which branches hold a commit is read once, and not at all for commits GitHub is known to have', async (t) => {
  const c = clone(t, 6);
  await assert.rejects(c.remove(), unsaved(6));
  assert.ok(!c.ran.some((a) => a.includes('--contains')), 'one call for each commit took a check\'s whole time');
  assert.ok(c.ran.filter((a) => a.includes('--branches') && a.includes('--parents')).length <= 1);
});

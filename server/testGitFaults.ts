/** For the w11039 tests: repositories with unpushed work in every place it can lie, and git failing one call at a time. */
import type { TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { failGitForTests, localWorkWhy, unpushedWorkWhy } from './cleanup.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const id = { GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com' };
export const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** What a git call that did not run looks like: not startable (no memory, no handles), ended by a signal, no room for its output. */
export const FAULTS: [string, () => Error][] = [
  ['not startable', () => Object.assign(new Error('spawn git EAGAIN'), { code: 'EAGAIN', syscall: 'spawn git' })],
  ['ended from outside', () => Object.assign(new Error('Command failed: git'), { code: null, signal: 'SIGKILL', killed: false })],
  ['a Windows start failure', () => Object.assign(new Error('Command failed: git'), { code: 3221225794 })],
];
/** A failure that git reports itself but would not repeat. */
export const ONCE = () => Object.assign(new Error('Command failed: git'), { code: 128, stderr: 'fatal: unable to read a file' });

export function place(t: TestContext): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11039-')));
  t.after(() => {
    failGitForTests();
    faults.clear();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return root;
}
export const commit = (dir: string, m: string) => git(dir, 'commit', '-q', '--allow-empty', '-m', m);
/** A finished clone of a kept `<at>/<name>-up.git`. */
export function clone(up: string, dir: string): string {
  fs.mkdirSync(up, { recursive: true });
  git(up, 'init', '-q', '--bare', '-b', 'main', 'r.git');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, 'one');
  git(dir, 'remote', 'add', 'origin', path.join(up, 'r.git'));
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}
/** Every place unpushed work can lie, one repository each. */
export function shapes(root: string): [string, string][] {
  const make = (n: string) => clone(path.join(root, 'up', n), path.join(root, 'r', n));
  const head = make('head');
  commit(head, 'work');
  const branch = make('branch');
  git(branch, 'checkout', '-q', '-b', 'side');
  commit(branch, 'work');
  git(branch, 'checkout', '-q', 'main');
  const tag = make('tag');
  git(tag, 'checkout', '-q', '--detach');
  commit(tag, 'work');
  git(tag, 'tag', 'kept');
  git(tag, 'checkout', '-q', 'main');
  const stash = make('stash');
  fs.writeFileSync(path.join(stash, 'f'), 'x');
  git(stash, 'add', 'f');
  git(stash, 'stash', '-q');
  const tree = make('worktree');
  git(tree, 'worktree', 'add', '-q', '--detach', path.join(root, 'wt'));
  commit(path.join(root, 'wt'), 'work');
  const sub = make('sub');
  git(sub, 'submodule', 'add', '-q', path.join(root, 'up', 'head', 'r.git'), 'inner');
  git(sub, 'commit', '-qm', 'sub');
  git(sub, 'push', '-q', 'origin', 'main');
  commit(path.join(sub, 'inner'), 'work');
  const bare = path.join(root, 'r', 'bare.git');
  git(root, 'clone', '-q', '--bare', head, bare);
  git(bare, 'remote', 'remove', 'origin');
  return [['head', head], ['branch', branch], ['tag', tag], ['stash', stash], ['worktree', tree], ['submodule', sub], ['bare', bare]];
}
type Fault = (args: string[]) => Error | undefined;
/** Faults by the repository they are for, so that several are judged at once. */
const faults = new Map<string, Fault>();
/** Runs `check` of the repository `name` once for each git call it makes, with `fault` given to that call (and to its retry when `stays`). */
export async function eachCall(name: string, check: () => Promise<string | undefined>, fault: () => Error, stays: boolean, seen: (why: string | undefined, call: string) => void): Promise<number> {
  failGitForTests((args) => {
    for (const [n, f] of faults) if (args.some((a) => a.split(/[\\/]/).includes(n))) return f(args);
    return undefined;
  });
  // Starting git takes ten times as long on Windows, where every third call stands for the rest.
  for (let n = 1; ; n += process.platform === 'win32' ? 3 : 1) {
    let at = 0;
    let hit = '';
    faults.set(name, (args) => {
      at++;
      if (at === n) hit = args.join(' ');
      return at === n || (stays && hit && args.join(' ') === hit) ? fault() : undefined;
    });
    const why = await check().finally(() => faults.delete(name));
    if (!hit) return n - 1;
    seen(why, `call ${n}: git ${hit}`);
  }
}
export const checks = { unpushedWorkWhy, localWorkWhy };
/** localWorkWhy asks the same questions through the same code, so two shapes are enough for it. */
export const both = (name: string) => Object.entries(checks).filter(([fn]) => fn === 'unpushedWorkWhy' || name === 'head' || name === 'worktree');

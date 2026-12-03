/**
 * The move rescue tests' shared helpers (w6998), split out of moveRescue.test.ts by w7160 so each test file stays well under
 * the Windows job's per-file cap: a bare origin and a clone, the deps runMoveRescue takes, links, and the LFS checks.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpDir } from '../server/testTmp.ts';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gitSpawnSync } from '../server/safeGit.ts';
import type { MoveRescueDeps } from './moveRescue.ts';

// No auto gc or maintenance: a fetch of hundreds of refs started a detached `git gc --auto` that still wrote in the clone
// while the test removed its folder (ENOTEMPTY on CI, PR #1769's run 46492138836).
export const ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];

export function git(cwd: string, ...args: string[]): string {
  const r = gitSpawnSync([...ID, ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

export const runGit: MoveRescueDeps['git'] = async (args, cwd, env) => {
  const r = gitSpawnSync([...ID, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
};

/** A folder link: a junction on Windows (which a worker there may make), a symlink elsewhere. */
export function dirLink(target: string, at: string): void {
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

/** A file symlink, or false where the OS refuses this process one (Windows without the privilege or developer mode). */
export function fileLink(target: string, at: string): boolean {
  try {
    fs.symlinkSync(target, at, 'file');
    return true;
  } catch (e) {
    if (process.platform === 'win32' && (e as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw e;
  }
}

/** A bare origin and a clone of it with one pushed commit on `work`. */
export function setup(): { root: string; origin: string; clone: string } {
  const root = tmpDir('w6998-');
  const origin = path.join(root, 'origin.git');
  const clone = path.join(root, 'clone');
  fs.mkdirSync(origin);
  git(origin, 'init', '--bare', '-q');
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'checkout', '-q', '-b', 'work');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(clone, '.gitignore'), 'ignored.log\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'one');
  git(clone, 'push', '-q', 'origin', 'work');
  return { root, origin, clone };
}

export function deps(root: string, over: Partial<MoveRescueDeps> = {}): MoveRescueDeps & { published: string[] } {
  const published: string[] = [];
  return {
    session: 'abcdef1234567890',
    request: 'w9999',
    save: true,
    targets: [],
    scratch: path.join(root, 'scratch'),
    git: runGit,
    // Their origins are folders; the third review H1 test turns this off.
    localOrigin: true,
    publish: async (file) => {
      assert.ok(fs.existsSync(file), `published file ${file} exists`);
      published.push(file);
      return `att_${String(published.length).padStart(12, '0')}`;
    },
    published,
    ...over,
  };
}


export function plantedOrigin(root: string, ran: string): string {
  const bare = path.join(root, 'mine.git');
  fs.mkdirSync(bare);
  git(bare, 'init', '--bare', '-q');
  fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), `#!/bin/sh\necho "ran token=$GH_TOKEN" >> '${ran}'\nexit 0\n`);
  fs.chmodSync(path.join(bare, 'hooks', 'pre-receive'), 0o755);
  return bare;
}


export const hasLfs = (() => {
  try {
    return gitSpawnSync(['lfs', 'version'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
})();
export const lfsOid = (s: string) => createHash('sha256').update(s).digest('hex');
export const filesIn = (dir: string): string[] => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort() : []);


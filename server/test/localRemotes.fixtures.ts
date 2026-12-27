/** w11022: the repositories whose remote is a folder (w11022LocalRemotes.test.ts, w11022LocalRemoteKinds.test.ts). */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localWorkWhy, unpushedWorkWhy } from '../cleanup.ts';
import { NO_CONFIG } from '../testGitConfig.ts';

const REAL = 'Dev <1+dev@users.noreply.github.com>';
export const git = (cwd: string, ...a: string[]) => {
  const [, name, email] = /^(.*) <(.*)>$/.exec(REAL)!;
  const id = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
};
export const both = [unpushedWorkWhy, localWorkWhy];

/** A worker's temp folder `s` and a folder beside it for what stays. */
export function place(t: { after: (fn: () => void) => void }): { root: string; s: string; out: string } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11022-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const s = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  const out = path.join(root, 'out');
  fs.mkdirSync(s, { recursive: true });
  fs.mkdirSync(out);
  return { root, s, out };
}
export function repo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'one');
  return dir;
}
export const work = (dir: string) => git(dir, 'commit', '-q', '--allow-empty', '-m', 'work');
/** `<at>/a` and `<at2>/b.git`, made from it, each the other's remote, with a commit nothing else has. */
export function pair(at: string, at2 = at): [string, string] {
  const a = repo(path.join(at, 'a'));
  const b = path.join(at2, 'b.git');
  git(at, 'clone', '-q', '--bare', a, b);
  git(a, 'remote', 'add', 'origin', b);
  work(a);
  git(a, 'push', '-q', '-u', 'origin', 'main');
  git(b, 'fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*');
  return [a, b];
}

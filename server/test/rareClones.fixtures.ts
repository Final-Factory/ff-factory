/** w11008: the repositories the rare clone tests build (w11008RareClones.test.ts, w11008DamagedClones.test.ts). */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localWorkWhy, unpushedWorkWhy } from '../cleanup.ts';
import { NO_CONFIG } from '../testGitConfig.ts';

export const REAL = 'Dev <1+dev@users.noreply.github.com>';
export const TEST = 'test <test@example.com>';
export const git = (cwd: string, who: string, ...a: string[]) => {
  const [, name, email] = /^(.*) <(.*)>$/.exec(who)!;
  const id = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
};
export const both = [unpushedWorkWhy, localWorkWhy];

export function session(t: { after: (fn: () => void) => void }): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11008-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const s = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  fs.mkdirSync(s, { recursive: true });
  return s;
}
export function repo(dir: string, who = REAL): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, who, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'target/\n');
  git(dir, who, 'add', '.');
  git(dir, who, 'commit', '-qm', 'one');
  return dir;
}
/** A clone at `dir` whose commits are all on its remote, `<name>.git` in `s`. */
export function pushed(s: string, dir: string, name: string): string {
  repo(dir);
  git(s, REAL, 'init', '-q', '--bare', '-b', 'main', `${name}.git`);
  git(dir, REAL, 'remote', 'add', 'origin', path.join(s, `${name}.git`));
  git(dir, REAL, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}

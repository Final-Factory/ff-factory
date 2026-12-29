/** What the w11491 and w11526 tests share: a light folder with a bare clone and its linked worktrees. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIGHT_DIR, LightFolders, type GitRun } from '../machine/lightFolders.ts';
import { Borrowers } from './borrowers.ts';
import { splitFolderState } from '../shared/folderState.ts';
import { run } from './proc.ts';
import { gitExecFileSync } from './safeGit.ts';

type T = { after: (f: () => void) => void };
type Mode = { over?: true; retire?: boolean };
export const sh = (cwd: string, ...args: string[]) =>
  gitExecFileSync(['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const put = (...p: string[]) => fs.writeFileSync(path.join(...p), 'mine');
export const edit = (dir: string) => fs.writeFileSync(path.join(dir, 'one'), 'an edit of mine');
export const commit = (dir: string, file: string) => {
  put(dir, file);
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-q', '-m', file);
};
export const WOULD = /nothing was deleted\. Warn-only \(w11491\): would delete it: /;
export const MODES: Mode[] = [{ over: true }, { retire: true }];

/** Well over the check's own 5 min: on a busy computer git alone takes a second to start, and the tests are not about that limit. */
const BUSY_MS = 60 * 60_000;

/**
 * How each file's `describe` runs its tests: two at a time, as each has a folder of its own and mostly waits for git. The
 * file itself calls `describe`: node names a suite's file by where that call is, so one made here left the test file with
 * no test of its own, and scripts/test-file-times.ts read its whole 45 s as a handle left open (w10337).
 */
export const SIDE_BY_SIDE = { concurrency: 2 };

/** Light folder `agent1`: a bare clone `r.git` with linked worktrees `w1` (on a pushed branch) and `w2` (detached), as lothdesktop/agent9. */
export function bareAndTrees(t: T) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11491-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const far = path.join(root, 'far.git');
  gitExecFileSync(['init', '-q', '--bare', '-b', 'main', far]);
  const seed = path.join(root, 'seed');
  gitExecFileSync(['clone', '-q', far, seed], { stdio: 'ignore' });
  sh(seed, 'checkout', '-q', '-B', 'main');
  put(seed, '.gitignore');
  fs.writeFileSync(path.join(seed, '.gitignore'), '.env\nbuild/\n');
  commit(seed, 'one');
  sh(seed, 'push', '-q', '-u', 'origin', 'main');
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  fs.mkdirSync(dir, { recursive: true });
  const bare = path.join(dir, 'r.git');
  gitExecFileSync(['clone', '-q', '--bare', far, bare], { stdio: 'ignore' });
  const [w1, w2] = [path.join(dir, 'w1'), path.join(dir, 'w2')];
  // As git-lfs's pre-push hook leaves it, on a computer without git-lfs too.
  fs.mkdirSync(path.join(bare, 'lfs', 'tmp'), { recursive: true });
  sh(bare, 'worktree', 'add', '-q', '-b', 'w1', w1, 'main');
  sh(w1, 'push', '-q', 'origin', 'w1');
  sh(bare, 'worktree', 'add', '-q', '--detach', w2, 'main');
  // Settled: else the first git status in a worktree writes its index, which is a file in the bare repository, so in the folder's mark.
  const old = new Date(Date.now() - 3_600_000);
  for (const w of [w1, w2]) {
    for (const n of fs.readdirSync(w)) fs.utimesSync(path.join(w, n), old, old);
    sh(w, 'status');
  }
  const s = { down: false, url: 'https://example.com/o/r.git' };
  const git: GitRun = async (cwd, a, env) => {
    if (a[0] === 'remote' && a[1] === 'get-url') return { code: 0, stdout: `${s.url}\n`, stderr: '' };
    if (a[0] === 'ls-remote' && s.down) return { code: 128, stdout: '', stderr: 'fatal: could not read from remote repository' };
    return run('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } });
  };
  /** The refusal's words. The folder must be whole afterwards. */
  const refused = async (o: Mode, more: Partial<ConstructorParameters<typeof LightFolders>[0]> = {}, busy?: () => number): Promise<string> => {
    const had = fs.readdirSync(dir, { recursive: true }).length;
    const e = await new LightFolders({ root: () => root, git, places: async () => [], checkMs: BUSY_MS, ...more }).remove('agent1', { ...o, ...(busy ? { busy } : {}) }).then(
      (text) => assert.fail(`deleted: ${text}`),
      (x: Error) => x,
    );
    assert.equal(fs.readdirSync(dir, { recursive: true }).length, had);
    return splitFolderState(e.message).why;
  };
  return { root, far, seed, dir, bare, w1, w2, s, git, refused };
}
export type C = ReturnType<typeof bareAndTrees>;

// ---------------------------------------------------------------- w11526: `placed` "on"

type Opts = ConstructorParameters<typeof LightFolders>[0];
type Ask = NonNullable<Parameters<LightFolders['remove']>[1]>;
export const folders = (c: C, more: Partial<Opts> = {}) => new LightFolders({ root: () => c.root, git: c.git, places: async () => [], checkMs: BUSY_MS, borrowers: new Borrowers({ roots: () => [c.root] }), ...more });

/** Asks with `placed` "on" and expects the folder kept whole; the refusal's words. */
export async function kept(c: C, o: Ask = { over: true }, more: Partial<Opts> = {}): Promise<string> {
  const had = fs.readdirSync(c.dir, { recursive: true }).length;
  const why = await folders(c, more).remove('agent1', { placed: 'on', ...o }).then((text) => assert.fail(`deleted: ${text}`), (e: Error) => splitFolderState(e.message).why);
  assert.equal(fs.readdirSync(c.dir, { recursive: true }).length, had, 'nothing in it went');
  return why;
}
export const goes = async (c: C, o: Ask = { over: true }, more: Partial<Opts> = {}) => {
  const said = await folders(c, more).remove('agent1', { placed: 'on', ...o });
  assert.match(said, /^Deleted light folder agent1 /);
  assert.ok(!fs.existsSync(c.dir));
  return said;
};

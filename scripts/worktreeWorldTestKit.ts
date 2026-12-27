import type { TestContext } from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLOSED_CLONE_MS, sweepClosedClones, type ClosedClonesDeps } from '../machine/closedCloneRescue.ts';
import { rescueCheckout } from '../machine/moveRescue.ts';
import { SAVED_MARK, gitDirOf } from '../server/renameAway.ts';
import { NO_CONFIG } from '../server/testGitConfig.ts';

/** For the w11194 worktree tests: a closed worker's folder with a clone and a linked worktree of it. Here, not in server/: plain git in the daemon's code is refused (server/safeGit.test.ts). */
export const env = { ...process.env, GIT_AUTHOR_NAME: 'w', GIT_AUTHOR_EMAIL: 'w@users.noreply.github.com', GIT_COMMITTER_NAME: 'w', GIT_COMMITTER_EMAIL: 'w@users.noreply.github.com', GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' };
export const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const put = (p: string, s = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));

/** biscuit's shape: a clone with one unpushed commit, and its worktree on the same commit, detached, with an edit and an untracked file. */
export function world(t: TestContext, dirty = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11194w-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const session = path.join(root, 'tmp', 'ffa-c1d2cc02');
  const [main, tree] = [path.join(session, 'ffu'), path.join(session, 'dt-ffu')];
  fs.mkdirSync(session, { recursive: true });
  git(root, 'clone', '-q', remote, main);
  git(main, 'checkout', '-q', '-b', 'main');
  put(path.join(main, 'a.txt'), 'one\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'one');
  git(main, 'push', '-q', '-u', 'origin', 'main');
  put(path.join(main, 'b.txt'), 'two\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'two');
  git(main, 'worktree', 'add', '-q', '--detach', tree);
  if (dirty) {
    put(path.join(tree, 'a.txt'), 'debug\n');
    put(path.join(tree, 'note.txt'), 'note\n');
  }
  const log: string[] = [];
  const s = { closed: true, later: 2 * CLOSED_CLONE_MS, rescues: 0, during: () => {}, fails: (_a: string[]) => false };
  const d: ClosedClonesDeps = {
    root,
    tempRoots: [path.join(root, 'tmp')],
    closed: [session],
    low: false,
    still: () => s.closed,
    user: async () => undefined,
    guard: () => undefined,
    size: async () => 1e9,
    isPrivate: async () => true,
    rescue: async (dir, _session, commonDir) => {
      const scratch = path.join(root, 'daemon', `scratch${++s.rescues}`);
      fs.mkdirSync(scratch, { recursive: true });
      const r = await rescueCheckout(
        {
          session: 'c1d2cc02',
          request: 'closed',
          save: true,
          targets: [],
          scratch,
          localOrigin: true,
          rescueBranches: true,
          publish: async () => Promise.reject(new Error('none')),
          git: (args, cwd, e) => (s.fails(args) ? Promise.resolve({ code: 1, out: '', err: 'refused' }) : new Promise((res) => execFile('git', args, { cwd, env: { ...env, ...e }, maxBuffer: 1e8 }, (err, out, er) => res({ code: err ? 1 : 0, out, err: er })))),
        },
        { dir, label: 'clone', ...(commonDir ? { commonDir } : {}) },
      );
      s.during();
      fs.rmSync(scratch, { recursive: true, force: true }); // as the daemon does: it lives off the clone
      return r;
    },
    log: (l) => log.push(l),
    act: true,
    now: () => Date.now() + s.later,
  };
  const saved = (file: string) =>
    git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/rescue').split('\n').filter(Boolean).flatMap((b) => {
      try {
        return [git(remote, 'show', `${b}:${file}`)];
      } catch {
        return [];
      }
    });
  return { root, remote, session, main, tree, log, s, d, saved };
}

/** Each case: what is done to the worktree, and the reason the log then gives; nothing of it may go. */
export async function staysWhole(t: TestContext, cases: [string, (w: ReturnType<typeof world>) => void, RegExp][]) {
  for (const [name, make, said] of cases)
    await t.test(name, async (t2) => {
      const w = world(t2);
      make(w);
      const files = fs.readdirSync(w.tree);
      assert.deepEqual(await sweepClosedClones(w.d), []);
      t.mock.restoreAll();
      assert.match(w.log.join('\n'), said);
      assert.deepEqual(fs.readdirSync(w.tree), files);
      assert.ok(fs.existsSync(gitDirOf(w.tree)) && fs.existsSync(w.main));
      assert.equal(fs.existsSync(path.join(gitDirOf(w.tree), SAVED_MARK)), false);
    });
}

/** dt-b stands on the commit dt-ffu's rescue pushes, and its own edits are on no remote: the closed workers' rule must keep it. */
export const second = (w: ReturnType<typeof world>) => {
  const b = path.join(w.session, 'dt-b');
  git(w.main, 'worktree', 'add', '-q', '--detach', b);
  put(path.join(b, 'only-b.txt'));
  return b;
};

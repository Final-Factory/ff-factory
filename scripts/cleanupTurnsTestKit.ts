/** For the w11194 clone tests: a closed worker's folder with clones, and folders that cannot be listed. Not in server/, as scripts/worktreeWorldTestKit.ts says. */
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLOSED_CLONE_MS, sweepClosedClones, type ClosedClonesDeps, type ClosedClonesPass } from '../machine/closedCloneRescue.ts';
import { CloneLedger } from '../machine/cloneLedger.ts';
import { NO_CONFIG } from '../server/testGitConfig.ts';

const env = { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com', GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' };
export const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
type T = { after: (fn: () => void) => void };
export const LATER = 2 * CLOSED_CLONE_MS;

/** An install folder with a closed worker's clones, each with one commit pushed to a remote beside them; `unpushed`: and one that is not. */
export function world(t: T, names: string[], unpushed = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11194-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const install = path.join(root, 'install');
  const session = path.join(install, 'tmp', 'ffa-0a1b2c3d');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(session, { recursive: true });
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const clones = names.map((n) => path.join(session, n));
  git(root, 'clone', '-q', remote, clones[0]!);
  git(clones[0]!, 'checkout', '-q', '-b', 'main');
  git(clones[0]!, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(clones[0]!, 'push', '-q', 'origin', 'main');
  if (unpushed) git(clones[0]!, 'commit', '-q', '--allow-empty', '-m', 'two');
  for (const c of clones.slice(1)) fs.cpSync(clones[0]!, c, { recursive: true });
  const file = path.join(root, 'daemon', 'judged.json');
  const log: string[] = [];
  const passes: ClosedClonesPass[] = [];
  const s = { later: LATER };
  const d: ClosedClonesDeps = {
    root: install,
    tempRoots: [path.join(install, 'tmp')],
    closed: [session],
    low: false,
    still: () => true,
    user: async () => undefined,
    guard: () => undefined,
    size: async () => 4e9,
    isPrivate: async () => false,
    rescue: async () => Promise.reject(new Error('no rescue here')),
    log: (l) => log.push(l),
    passed: (p) => passes.push(p),
    act: true,
    now: () => Date.now() + s.later,
  };
  /** One pass of a daemon that has just started. */
  const pass = async (o: Partial<ClosedClonesDeps> = {}) => {
    await sweepClosedClones({ ...d, ledger: new CloneLedger(file, (l) => log.push(l)), ...o });
    return passes.at(-1)!;
  };
  return { root, install, session, remote, clones, file, log, d, s, pass };
}

/** Makes a folder this user may not list, as Python's private temp folders are on Windows; false when this user lists it all the same. */
export function plantShut(dir: string, held?: string): boolean {
  if (process.platform === 'win32') {
    // Made with its rights, none changed later. With something in it, all but the right to list, so that the test can take it away again.
    const sddl = held ? 'D:P(A;;0x1f01fe;;;WD)' : 'D:P(A;;FA;;;SY)';
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$s=New-Object System.Security.AccessControl.DirectorySecurity; $s.SetSecurityDescriptorSddlForm('${sddl}'); [void][System.IO.Directory]::CreateDirectory('${dir}',$s)`], { windowsHide: true });
    if (held) fs.mkdirSync(path.join(dir, held));
  } else {
    fs.mkdirSync(held ? path.join(dir, held) : dir, { recursive: true });
    fs.chmodSync(dir, held ? 0o300 : 0); // with something in it, all but the right to list
  }
  try {
    fs.readdirSync(dir);
    return false;
  } catch {
    return true;
  }
}
export const unplant = (dir: string, held: string) => {
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o755);
  fs.rmdirSync(path.join(dir, held));
  fs.rmdirSync(dir);
};

/** What a push of the clone's work answers. */
export const pushed = (dir: string) => ({ label: dir, dirty: 0, unpushed: 1, head: git(dir, 'rev-parse', 'HEAD'), others: [], rescue: { ref: 'rescue/move/x', sha: git(dir, 'rev-parse', 'HEAD'), pushed: true } });

/** The worker fence of the OS a test runs on, over a root of the test's own (childGit.test.ts, fenceGuard.test.ts; w11555). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type GitLaunch, gitExecFileSync } from '../server/safeGit.ts';
import { mirror, realSessionGitFs, removeSessionGit } from '../server/sessionGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { SANDBOX_EXEC, type WorkerFence } from '../server/workerFence.ts';
import { childGitLaunch, type ChildGitFence } from './childGit.ts';
import { windowsIntegrity } from './procView.ts';
import { LowCopies, NO_READ_UP, labelScript } from './lowIntegrity.ts';
import { FF_LANDLOCK, LOCK_PYTHON, readLockArgs, writeLockArgs } from './writeLock.ts';

export const base = (over: Partial<ChildGitFence>): ChildGitFence => ({ platform: 'linux', root: path.resolve('/r'), env: { PATH: '/bin' }, ...over });
export const launchOf = (f: ChildGitFence): GitLaunch => {
  const l = childGitLaunch(f);
  assert.ok(!('refuse' in l), JSON.stringify(l));
  return l;
};
export const F: WorkerFence = { kind: 'seatbelt', root: '/r', home: '/h', darwinTemp: '/t', darwinCache: '/c' };

export const ELEVATED = 'this elevated token passes integrity labels';
export const win = process.platform === 'win32';
/**
 * Why this process cannot stand in for a daemon, or undefined: a worker's session on Windows runs at Low, and Windows lets
 * no process give a child a higher label than its own, so the Medium run of testsAsDaemon cannot start (w11579, on BEAST).
 */
export function fencedSession(level = win ? windowsIntegrity() : undefined): string | undefined {
  return level === 'low' || level === 'untrusted' ? `already inside the worker fence (${level} integrity): no daemon's Medium run can start from here; CI runs it` : undefined;
}
const CLOSED = ['secrets', 'tmp-daemon'];
/**
 * Windows: a Git whose shell starts at Low, as a computer's `<root>\tools\git` is: msys tells its installs apart by where they are, and
 * the machine's own is in use at Medium. Its programs are copied, for the person of the test may not link to the machine's.
 */
function lowGit(t: { after(fn: () => void): void }, dir: string): string {
  const own = path.resolve(gitExecFileSync(['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim(), '..', '..', '..');
  const copy = path.join(dir, 'git');
  t.after(() => assert.deepEqual(removeSessionGit(copy), []));
  mirror(own, copy, '', { ...realSessionGitFs, link: (from, to) => fs.copyFileSync(from, to) });
  return copy;
}
/**
 * A root with a `sandboxes` its fenced processes write, `outside` beside it, and this OS's launcher; or why there is none here.
 * `closed`: with the read rules too, so that no fenced process reads the root's `secrets` and `tmp-daemon`.
 * `shell`: for a git that starts one (an LFS filter).
 */
export function fenced(t: { after(fn: () => void): void }, closed = false, shell = false): { skip: string } | { inside: string; outside: string; launch: GitLaunch } {
  const dir = fs.realpathSync.native(win ? tmpDir('w11555-') : tmpDir('w11555-', t));
  const root = path.join(dir, 'root');
  const inside = path.join(root, 'sandboxes');
  const outside = path.join(dir, 'outside');
  for (const d of [inside, outside, path.join(root, 'tmp'), path.join(root, 'daemon'), ...(closed ? CLOSED.map((c) => path.join(root, c)) : [])]) fs.mkdirSync(d, { recursive: true });
  const f = base({ platform: process.platform, root, env: process.env });
  if (process.platform === 'linux') {
    if (!(Number(spawnSync(LOCK_PYTHON, [FF_LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout) > 0)) return { skip: 'this kernel has no Landlock' };
    f.linux = [...writeLockArgs({ root }), ...(closed ? readLockArgs({ root }) : [])];
  } else if (process.platform === 'darwin') {
    if (spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status !== 0) return { skip: 'already inside a sandbox: sandbox-exec cannot nest' };
    f.mac = { ...F, root, home: os.homedir(), darwinTemp: path.join(root, 'no-t'), darwinCache: path.join(root, 'no-c') };
  } else if (win) {
    const said: string[] = [];
    if (shell) f.lowGitDir = lowGit(t, dir);
    f.lowNode = new LowCopies(root, (l) => void said.push(l)).make(process.execPath);
    if (!f.lowNode) return { skip: `no Low node could be made: ${said.join(' ')}` };
    for (const d of [inside, path.join(root, 'tmp')]) {
      const r = spawnSync('icacls', [d, '/setintegritylevel', '(OI)(CI)L'], { encoding: 'utf8' });
      if (r.status !== 0) return { skip: `icacls: ${r.stderr}` };
    }
    if (closed) {
      const script = labelScript(CLOSED.map((c) => ({ path: path.join(root, c), sddl: NO_READ_UP.dir })));
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
      if (r.status !== 0 || /^err /m.test(r.stdout)) return { skip: `labels: ${r.stdout}${r.stderr}` };
    }
  } else return { skip: `${process.platform} has no fence` };
  const launch = launchOf(f);
  if (win) {
    // A GitHub runner's elevated token holds SeRestorePrivilege, with which node's file calls pass every label
    // (server/lowRunTest.ts). childFenceWin.test.ts runs these tests there again as a signed-in person's daemon runs.
    const probe = path.join(outside, 'probe');
    spawnSync(launch.cmd, [...launch.pre, process.execPath, '-e', 'fs.writeFileSync(process.argv[1], "x")', probe], { env: { ...process.env, ...launch.env }, windowsHide: true });
    if (fs.existsSync(probe)) return { skip: ELEVATED };
  }
  return { inside, outside, launch };
}

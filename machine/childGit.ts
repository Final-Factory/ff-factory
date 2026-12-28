/**
 * How a project's light child daemon starts git: inside the fence its workers run in (w11555; docs/multi-project.md 3.2).
 *
 * The daemon asks git about clones its workers write (what is unpushed, what a folder holds). server/safeGit.ts reads such a
 * clone's config first and shuts off every program it names, but a worker can write a new one between that read and git's own.
 * Inside the fence the race is worth nothing: git, and whatever it starts, can write only what the worker itself could.
 *
 * macOS: sandbox-exec with the workers' profile. Linux: ff-landlock.py with the workers' lock. Windows: a Low node (a copy in
 * `<root>\tools\low`, which workers cannot write) starts git, because a process takes its level from the file it is started from
 * and `<root>\tools\git`, though Low, is the workers' to write: a link put there could name a git at the daemon's own level.
 */
import path from 'node:path';
import { gitExePath } from '../server/agentGit.ts';
import { LOW_START_SCRIPT } from '../server/lowStart.ts';
import type { GitLaunch, GitRefusal } from '../server/safeGit.ts';
import { fencedArgv, type WorkerFence } from '../server/workerFence.ts';
import { type DiskLook, LOOK_NOW } from './diskLook.ts';
import { FF_LANDLOCK, LOCK_PYTHON, LOCKED_CHILDREN } from './writeLock.ts';
import { lowEnv, MEDIUM_TOOLS, OLD_TOOLS_SHIMS, openChildren } from './lowIntegrity.ts';

/** Where the child daemon's git finds its home (childRuns.ts childGitHome): a folder its workers can read and not write, and Low too. */
export const childGitHomeDir = (root: string): string => path.join(root, 'tools-medium', 'git-home');

/** What the Low node runs (server/lowStart.ts, which the daemon's own checks use too). */
export const LOW_GIT_SCRIPT = LOW_START_SCRIPT;

export interface ChildGitFence {
  platform: NodeJS.Platform;
  root: string;
  /** The daemon's own folder, when it is not `<root>/daemon`. */
  appDir?: string;
  /** What the config opens to runs besides the root's own folders: temp, sandboxes, extra roots, the slots mailbox. */
  work?: (string | undefined)[];
  /** Why no run is started here at all (the fence gate's reason): git is not either. */
  held?: string;
  mac?: WorkerFence;
  /** The workers' ff-landlock.py arguments, the read rules with them where they are enforced. */
  linux?: string[];
  /** The Low node, checked. */
  lowNode?: string;
  /** `<root>\tools\git` when it is there: the machine's own Git has a shell that does not start at Low. */
  lowGitDir?: string;
  env: NodeJS.ProcessEnv;
  /** Where git keeps its temporary files, when not in `<root>/tmp`: a run's own temp folder. */
  tmp?: string;
  /** Where the runs write, when the caller knows it already (the daemon's memory of runPlaces); absent: looked at here. */
  places?: RunPlaces;
}
export type RunPlaces = Required<Pick<GitLaunch, 'open' | 'shut'>>;
export type PlacesInput = Pick<ChildGitFence, 'root' | 'appDir' | 'work'> & { platform?: NodeJS.Platform };

/**
 * Where a light child's runs can write and where never, for this process's own work there (safeGit.ts workersReach). It asks the disk
 * about each place, so the daemon remembers it (diskLook.ts Remembered). No run can make a remembered answer wrong: each place is in
 * it as written too, and the folders these stand in are no run's to write. Only Seatbelt lets a run put a link at an open one, and
 * where that leads the run still writes only what is open by its own name.
 */
export function runPlaces(f: PlacesInput, look: DiskLook = LOOK_NOW): RunPlaces {
  const root = path.resolve(f.root);
  const work = (f.work ?? []).filter((w): w is string => !!w).map((w) => path.resolve(w));
  // Windows labels what the daemon keeps in `tools` Medium (lowTargets): a Low helper could not write there, and its own node is
  // made in one of them. On the others the runs may write there while the shared lock is off. A link at such a name (left from
  // before the label) keeps nothing: where it leads may be a run's own folder.
  const kept = (f.platform ?? process.platform) === 'win32' ? [...MEDIUM_TOOLS, OLD_TOOLS_SHIMS].map((c) => path.join(root, 'tools', c)).filter((d) => !look.link(path.dirname(d)) && !look.link(d)) : [];
  const both = (dirs: string[]) => [...new Set(dirs.flatMap((d) => [d, real(d, look), whole(d, look)]))];
  return {
    // A folder that holds the root (a sandboxes folder above it) opens nothing of it but these.
    open: both([...openChildren(root, work).map((c) => path.join(root, c)), ...work.filter((w) => !root.startsWith(w + path.sep) && w !== root)]),
    shut: [...both([...LOCKED_CHILDREN.map((c) => path.join(root, c)), ...(f.appDir ? [path.resolve(f.appDir)] : [])]), ...kept.flatMap((d) => [...new Set([d, real(d, look)])])],
  };
}
/** The same place by its real name (/var and /private/var on a Mac); the root is there, a folder in it maybe not yet. */
function real(p: string, look: DiskLook): string {
  const dir = look.real(path.dirname(p));
  return dir === undefined ? p : path.join(dir, path.basename(p));
}

/** Where it leads when it is itself a link (a person may keep `cache` on another disk): the runs write there. */
const whole = (p: string, look: DiskLook): string => look.real(p) ?? p;

/** The launcher for one git call, or why none may start: with no fence there is no git, never one outside it. */
export function childGitLaunch(f: ChildGitFence): GitLaunch | GitRefusal {
  const { open, shut } = f.places ?? runPlaces(f);
  const refuse = (why: string): GitRefusal => ({ open, shut, refuse: `this project's daemon starts git only inside the worker fence, and ${why} (w11555)` });
  if (f.held) return refuse(f.held);
  // The daemon's own temp folder is shut to its workers, so to this git.
  const tmp = f.tmp ?? path.join(f.root, 'tmp');
  const temp = { TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  if (f.platform === 'darwin') {
    if (!f.mac) return refuse('seatbelt is not on here');
    const [cmd, ...pre] = fencedArgv(f.mac, 'git', []);
    return { cmd, pre: pre.slice(0, -1), env: temp, open, shut };
  }
  if (f.platform === 'linux') {
    if (!f.linux) return refuse('landlock is not on here');
    return { cmd: LOCK_PYTHON, pre: [FF_LANDLOCK, ...f.linux, '--'], env: temp, open, shut };
  }
  if (f.platform === 'win32') {
    if (!f.lowNode) return refuse('there is no Low node to start it with yet');
    const key = Object.keys(f.env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path';
    // NODE_OPTIONS is for the daemon's node; the launcher takes nothing from it.
    return { cmd: f.lowNode, pre: ['-e', LOW_GIT_SCRIPT, '--'], ...(f.lowGitDir ? { bin: gitExePath(f.lowGitDir) } : {}), env: { ...lowEnv(f.root, f.lowGitDir, key, f.env[key]), ...temp, NODE_OPTIONS: '' }, open, shut };
  }
  return refuse(`${f.platform} has none`);
}

/** The Landlock ABI from which a run can be kept off the user's own sockets: Linux 7.1. */
export const SOCKET_FENCE_ABI = 9;

/**
 * Why a Linux computer starts no light project's run, or undefined. Before ABI 9 the lock cannot refuse the user's systemd socket,
 * and `systemd-run --user` there starts a program outside every rule (measured, w5463): the project's agents would have the whole
 * account. `allowed` is `projectsWithoutSocketFence` in this computer's own daemon.json; no portal and no project can set it.
 */
export function socketFenceProblem(o: { platform: NodeJS.Platform; abi: () => number; allowed?: boolean }): string | undefined {
  if (o.platform !== 'linux' || o.allowed === true) return undefined;
  const abi = o.abi();
  if (abi >= SOCKET_FENCE_ABI) return undefined;
  return `this Linux kernel (Landlock ABI ${abi}, before Linux 7.1) cannot keep a run off the user's systemd socket, through which it starts programs outside the fence. Update the kernel, or accept that for every project here with "projectsWithoutSocketFence": true in this computer's own daemon.json (w11555)`;
}

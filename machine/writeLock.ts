// w5333: OS-enforced write lock for workers on Linux (docs/worker-root.md, "Write lock (Linux, trial)"). Off unless a
// machine's daemon.json says `"writeLock": true`. Each agent's claude, and so every tool, build, player and git it starts,
// runs under machine/ff-landlock.py: Landlock refuses every create, write, truncate, rename or delete outside the folders
// below, needs no root and no namespace, and cannot be lifted by the process. The agent host itself stays outside it.
//
// systemd-run --user with ProtectSystem=strict (w5297's first pick) was tried first on biscuit and does nothing there:
// Ubuntu's kernel.apparmor_restrict_unprivileged_userns=1 sends systemd-executor to the unprivileged_userns profile, the
// mount namespace fails on CAP_SYS_ADMIN, and the user manager starts the unit anyway with every path still writable.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DAEMON_ONLY_CHILDREN, MEDIUM_ONLY_CHILDREN, SLOT_HOMES_CHILD, slotProjectsLinked } from '../server/claudeHome.ts';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { FENCE_READ_ALLOW, fenceRootReadBack } from '../server/daemonReads.ts';
import { openChildren } from './lowIntegrity.ts';
import { sharedLockParents } from './sharedLockPaths.ts';
import { STORE_CHILD } from './storeLock.ts';
import { fencedDenyTcpText } from './compileCachePorts.ts';
import { sessionIdOf } from '../server/workerFence.ts';
import { TRANSCRIPTS, finishNewTranscripts, linkTranscripts, ownTranscriptArgs } from './transcriptLock.ts';
import type { SlotScope } from './slotFence.ts';
import { markFencedSpawner } from '../server/agyQuery.ts';

/** The launcher beside this file. */
export const FF_LANDLOCK = path.join(import.meta.dirname, 'ff-landlock.py');

/**
 * The Python that puts the lock on: the system's by its full path, not the first `python3` on a PATH a worker's folder may be
 * on (w11548), which would run before the lock does. A computer without that one keeps the PATH's.
 */
export const LOCK_PYTHON = fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';

/** The .NET runtime's IPC folder in /tmp (`.dotnet/shm`): made before a worker starts, since /tmp is create-only. */
export const DOTNET_DIR = '.dotnet';

/**
 * Folders of the install root a worker never writes: the daemon's own (its code, config, hosts), the secrets, and the Medium
 * agents' Claude Code folder (w5543: its settings, plugins and hooks run in agents outside the lock), and steamcmd's (w5551).
 */
export const LOCKED_CHILDREN = ['daemon', 'secrets', ...MEDIUM_ONLY_CHILDREN, ...DAEMON_ONLY_CHILDREN] as const;

export interface WriteLockPaths {
  /** The worker root (`~/ffw`). Only the folders workers write are writable (lowIntegrity.ts openChildren, w5569). */
  root: string;
  /** The daemon's folder, when it is not `<root>/daemon`. */
  appDir?: string;
  /** Folders of the install outside its root (DaemonConfig.extraRoots). */
  extraRoots?: string[];
  /** The Unity slots mailbox (FF_UNITY_SLOTS, `~/.ff-factory/unity-slots`): unity-slot requests and job logs. */
  unitySlots?: string;
  /** $XDG_RUNTIME_DIR: Claude Code binds its socket in `cc-socks` there (measured, w5333). */
  runtimeDir?: string;
  /**
   * The person's home: Unity writes its own config there and nowhere else will do (measured on biscuit, w5333):
   * `~/.config/unity3d` (Editor and player prefs, upm.log, CoreBusinessMetrics.db) and `~/.local/share/unity3d` (prefs).
   * XDG_CONFIG_HOME would move them, and with them the Unity licence Unity looks for there.
   */
  home?: string;
  /** The system temp folder Unity writes whatever TMPDIR says (default /tmp): create-only, its .dotnet writable. */
  tmp?: string;
  /**
   * More writable folders, each with its reason in daemon.json (`writeLockExtra`). One that holds a folder kept read-only
   * (the root, one of the locked children such as tools-medium, or a folder in one, the shims among them) is left out, told through `dropped`:
   * Landlock grants add up and cannot be denied back (w5899, w5872's review).
   */
  extra?: string[];
  /** Told of each `extra` or `extraRoots` folder left out, and why. */
  dropped?: (folder: string, why: string) => void;
  /** The configured temp and sandboxes folders: one in the root opens its root child too (w5569). */
  workFolders?: (string | undefined)[];
  /**
   * w5702: daemon.json `transcriptLock` is on: `<root>/transcripts` stays shut and each claude gets its own conversation's
   * rules (machine/transcriptLock.ts). Off, the transcripts folder is opened whole, as `claude` is.
   */
  transcriptLock?: boolean;
  /** w5614: the store lock holds (machine/storeLock.ts): the main clone (`repo`) stays read-only. */
  lockStore?: boolean;
  /**
   * w5615: the shared lock is on (machine/sharedLockPaths.ts): players and seed stay closed, and cache and tools are opened
   * child by child (ff-landlock.py --rw-children), less the locked seeds and tools children, so a worker can neither write
   * them nor rename them out of their folder. Their children are listed when each locked worker starts; one made later is
   * not writable (the daemon makes the workers' own beforehand, makeSharedLockDirs).
   */
  sharedLock?: boolean;
  /**
   * w5616: slot fence "on", one sandbox agent's per-slot grants (machine/slotFence.ts slotScope). Its closed children are not
   * opened, its partly-open ones are opened child by child less each slot's folder (`--rw-children`, merged with the shared
   * lock's), and the slot's own folders and Claude home are opened. A launch in another Claude home gets `claude` whole
   * (writeLockSpawner `slotClaude`).
   */
  slot?: SlotScope;
}

/**
 * w5546: the read half. The daemon's folder, `secrets`, `root.json` and the daemon-only children (`steam`, w5639) are
 * closed to reads; what workers read in the daemon's folder (FENCE_READ_ALLOW: logs, code, the gh shim, Unity MCP status) is given back. Per run, `noRead` closes
 * more (w5548's gh login) and `read` gives back one path inside a closed folder (the run's own GitHub App tokens, w5547).
 */
export function readLockArgs(p: { root: string; appDir?: string; codeAppDir?: string; noRead?: string[]; read?: string[] }): string[] {
  const root = path.resolve(p.root);
  const app = p.appDir ? path.resolve(p.appDir) : path.join(root, 'daemon');
  const codeApp = p.codeAppDir ? path.resolve(p.codeAppDir) : undefined;
  const closed = [...new Set([app, path.join(root, 'daemon'), path.join(root, 'secrets'), path.join(root, 'root.json'), ...DAEMON_ONLY_CHILDREN.map((c) => path.join(root, c)), ...(p.noRead ?? [])])];
  const codeBack = codeApp && codeApp !== app ? [path.join(codeApp, 'app'), path.join(codeApp, 'code')] : [];
  const back = [...FENCE_READ_ALLOW.map((a) => path.join(app, a)), ...codeBack, ...fenceRootReadBack(root), ...(p.read ?? [])];
  return [...closed.flatMap((c) => ['--no-read', c]), ...back.flatMap((b) => ['--read', b])];
}

/** ff-landlock.py's arguments for a worker (everything before `--`). */
export function writeLockArgs(p: WriteLockPaths): string[] {
  const root = path.resolve(p.root);
  const app = p.appDir ? path.resolve(p.appDir) : path.join(root, 'daemon');
  const except = new Set<string>(LOCKED_CHILDREN);
  if (path.dirname(app) === root) except.add(path.basename(app));
  if (p.lockStore) except.add(STORE_CHILD);
  const parents = new Map([...(p.sharedLock ? sharedLockParents() : new Map<string, Set<string>>())].map(([k, v]) => [k, new Set(v)]));
  if (p.sharedLock) for (const c of ['players', 'seed', ...[...parents.keys()].filter((k) => !k.includes('/'))]) except.add(c);
  // w5616: slot fence "on": the closed children stay shut, and the partly-open ones open child by child less each slot's
  // folder (the same --rw-children rule as the shared lock's parents, their except lists merged).
  if (p.slot) {
    for (const c of p.slot.closed) except.add(c);
    for (const [c, names] of Object.entries(p.slot.partly)) {
      if (!openChildren(root, p.workFolders ?? [], LOCKED_CHILDREN).includes(c)) continue;
      except.add(c);
      parents.set(c, new Set([...(parents.get(c) ?? []), ...names]));
    }
  }
  // /dev: null, tty, shm, the GPU. /proc: a process's own oom_score_adj (Unity sets it); file modes still decide the rest.
  const args = ['--rw', '/dev', '--rw', '/proc'];
  // Only the root's folders workers write (w5569, as Windows since w5539): a portal, an instances folder or any new root
  // folder stays read-only until listed. A listed folder missing at start is skipped by ff-landlock.py (read-only), so
  // the daemon makes the missing ones before each locked worker starts (makeOpenRootChildren, w5676).
  for (const c of openChildren(root, p.workFolders ?? [], except)) args.push('--rw', path.join(root, c));
  // w5615: a folder on the way to a locked one opens its other children only; one on the way below it (cache/nuget) the same.
  for (const [dir, locked] of parents) {
    if (!dir.includes('/') && !openChildren(root, p.workFolders ?? [], LOCKED_CHILDREN).includes(dir)) continue;
    args.push('--rw-children', path.join(root, ...dir.split('/')));
    for (const n of [...locked].sort()) args.push('--except', n);
  }
  // w5702: off, the transcripts folder is open whole, and made ahead (makeOpenRootChildren) even before any `on`, so a
  // claude locked before the switch keeps its own transcript once the switch moves them there (w5718's review).
  if (!p.transcriptLock) args.push('--rw', path.join(root, TRANSCRIPTS));
  // w5616: the slot's own folders and Claude home; with no transcript lock, its transcripts in the shared home's `projects`
  // (under the lock, its own conversation's rules: writeLockSpawner). Each at its anchored real path when the daemon gave
  // them (review w9113 B2: --rw-at grants only an open that lands there, so a link planted at the folder or on the way to it
  // leads the grant nowhere); a folder with no anchor is not granted.
  if (p.slot) {
    const slot = p.slot;
    const grant = (d: string) => (!slot.at ? ['--rw', d] : slot.at[d] ? ['--rw-at', d, slot.at[d]] : []);
    for (const d of [...slot.own, slot.claudeHome]) args.push(...grant(d));
    if (!p.transcriptLock) args.push(...grant(slot.projects));
  }
  // w5899: a grant over a locked folder would open it (tools-medium/shims is first on every agent's PATH).
  const locked = [...except].map((c) => path.join(root, c));
  const opens = (e: string) => locked.find((l) => l === path.resolve(e) || l.startsWith(path.resolve(e) + path.sep) || path.resolve(e).startsWith(l + path.sep));
  const keep = (e: string) => {
    const l = opens(e);
    if (l) p.dropped?.(e, `it holds or is inside ${l}, which workers must not write`);
    return !l;
  };
  for (const r of (p.extraRoots ?? []).filter(keep)) args.push('--rw', r);
  // w5616 (review w9113 B1): whole under "on" too. Landlock cannot refuse its procs, shell-groups and zsh below it, which
  // only macOS uses (slotFence.ts slotShut); a slot's own folders in it are granted --rw-at above all the same.
  if (p.unitySlots) args.push('--rw', p.unitySlots);
  if (p.runtimeDir) args.push('--sock', path.join(p.runtimeDir, 'cc-socks'));
  // w5562: the user bus and the systemd user manager's own sockets, through which `systemd-run --user` starts a job
  // outside the lock (measured escaping on biscuit, w5463). Needs Landlock ABI 9 (Linux 7.1); a no-op before it.
  if (p.runtimeDir) args.push('--deny-unix', path.join(p.runtimeDir, 'bus'), '--deny-unix', path.join(p.runtimeDir, 'systemd'));
  // w7025: the read log's root helper's socket folder. Its peer check (no no_new_privs) refuses a worker already; this keeps
  // workers from even connecting once Landlock can (ABI 9).
  if (p.runtimeDir) args.push('--deny-unix', '/run/ffw-readlog');
  // w8066: no TCP connect to sccache's default port or the compile cache's pool, where the CI runners' sccache servers listen
  // (outside the lock, running whatever compiler a client names). ABI 4+ (Linux 6.7); a no-op before it, and the daemon then
  // writes no runner its cache file (machine/daemon.ts runnerCacheSafe).
  args.push('--deny-tcp', fencedDenyTcpText());
  if (p.home) args.push('--rw', path.join(p.home, '.config', 'unity3d'), '--rw', path.join(p.home, '.local', 'share', 'unity3d'));
  // Unity ignores TMPDIR for its sockets (/tmp/Unity-Upm-<pid>.sock, Unity-ShaderCompilerIPC-*.sock, ilpp.sock-<hash>)
  // and its shader compiler's lock (/tmp/Unity-ShaderCompilerIPC-*.lock, opened O_RDONLY|O_CREAT and flock'd), and its
  // .NET runtime keeps IPC files in /tmp/.dotnet/shm (measured on biscuit, w5333 and w5561). A private /tmp needs a mount
  // namespace, which this machine refuses an unprivileged user. So /tmp is create-only (w5561): new files and sockets and
  // removing them, never a write, truncate, folder or link, so the person's own files there cannot be changed. Only
  // .dotnet, the runtime's own folder, stays writable. /dev/shm stays writable through /dev (w5561): POSIX semaphores
  // and shared memory live only there (glibc's sem_open and shm_open), and Python's multiprocessing and Chromium fail
  // without it.
  if (p.home) {
    const tmp = p.tmp ?? '/tmp';
    // w6437: never through a link. /tmp is everyone's: a process outside the fence (another account, a worker under off or
    // warn) may make /tmp/.dotnet a symlink first, and a plain --rw would follow it and grant the write where it leads.
    args.push('--create', tmp, '--rw-nofollow', path.join(tmp, DOTNET_DIR));
  }
  for (const e of (p.extra ?? []).filter(keep)) args.push('--rw', e);
  return args;
}

/**
 * Options.spawnClaudeCodeProcess that starts claude under ff-landlock.py with these arguments. The folders a rule names
 * must exist when it starts (a missing one is skipped, so it stays unwritable): cc-socks and the .NET runtime's
 * /tmp/.dotnet/shm (mode 1777, as the runtime makes it) are made here first. The Max
 * events file is no longer granted (w5552): it is the daemon's, read-only for workers like the rest of its folder.
 */
/**
 * w8066: a fenced agent's DISPLAY in the path form (`:0` is `unix:/tmp/.X11-unix/X0`). Under --scope-abstract-unix the X
 * server's abstract socket is refused, and libxcb does not fall back to its path socket by itself (w5601, measured on biscuit).
 * Any other form (a host, a screen other than 0, a path already) is left as it is.
 */
export const pathDisplay = (d: string | undefined) => (d && /^:\d+(?:\.0)?$/.test(d) ? `unix:/tmp/.X11-unix/X${/^:(\d+)/.exec(d)![1]}` : d);

/**
 * w8066: the abstract-socket scope (ABI 6+) on every fenced agent: its slot's sccache server listens on an abstract socket
 * (compileCache.ts slotServerAddr), which only processes of the agent's own Landlock domain may then reach, never another
 * worker's or one started outside the lock.
 */
export const AGENT_SCOPE_ARGS = ['--scope-abstract-unix'];

/**
 * w5616: slot fence "on", a launch's Claude home. Its slot's own home: nothing more (writeLockArgs opened it). Any other (the
 * shared home, a slot home not ready, server/claudeHome.ts agentClaudeEnv): nothing more either, logged: `claude` stays
 * closed to it but the transcripts (review w9115 R1: the shared home's settings.json, hooks and plugins run in every peer
 * that starts there; review w9113 B3: a peer's slot home in that peer). The daemon enforces only with slot_claude_home on.
 */
export function slotClaudeArgs(c: { sandbox: string; claudeHome: string; claudeDir: string }, home: string | undefined, log: (line: string) => void): string[] {
  if (home && path.isAbsolute(home) && path.resolve(home) === path.resolve(c.claudeHome)) return [];
  log(`slot fence: slot ${c.sandbox}'s agent runs in the Claude home ${home ?? '(none)'}, not its slot's own (${c.claudeHome}): ${c.claudeDir} stays closed to it but its transcripts, so its writes to that home are refused`);
  return [];
}

export function writeLockSpawner(args: string[], o: { python?: string; script?: string; transcripts?: string; log?: (line: string) => void; slotClaude?: { sandbox: string; claudeHome: string; claudeDir: string } } = {}) {
  const log = o.log ?? ((l: string) => console.warn(l));
  return markFencedSpawner((s: SpawnOptions): SpawnedProcess => {
    const display = pathDisplay(s.env.DISPLAY);
    const own = o.transcripts ? transcriptRules(o.transcripts, s, log) : undefined;
    const lockArgs = o.slotClaude ? [...args, ...slotClaudeArgs(o.slotClaude, s.env.CLAUDE_CONFIG_DIR, log)] : args;
    for (let i = 0; i < lockArgs.length - 1; i++) {
      try {
        if (lockArgs[i] === '--sock') fs.mkdirSync(lockArgs[i + 1], { recursive: true, mode: 0o700 });
        else if ((lockArgs[i] === '--rw' || lockArgs[i] === '--rw-nofollow') && path.basename(lockArgs[i + 1]) === DOTNET_DIR) makeDotnetShm(lockArgs[i + 1]);
      } catch {
        /* the rule is skipped and the write refused: the agent says so */
      }
    }
    const child = spawn(o.python ?? LOCK_PYTHON, [o.script ?? FF_LANDLOCK, ...lockArgs, ...AGENT_SCOPE_ARGS, ...(own?.args ?? []), '--', s.command, ...s.args], {
      cwd: s.cwd,
      env: display === s.env.DISPLAY ? s.env : { ...s.env, DISPLAY: display },
      signal: s.signal,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    if (own?.sid) {
      const { sid } = own;
      child.on('exit', () => {
        try {
          finishNewTranscripts(o.transcripts!, sid);
        } catch (e) {
          log(`transcript lock: could not move ${sid}'s new transcript into place (${(e as Error).message}); its next start does`);
        }
      });
    }
    return child as unknown as SpawnedProcess;
  });
}

/**
 * w5702 (machine/transcriptLock.ts): the rules for the one conversation this claude may write, after making sure the
 * Claude home's `projects` is still the link to `transcripts` (a worker may have replaced it; that is logged). A claude
 * whose argv names no session id, or whose Claude home is not given, gets no transcript rule: it can write none.
 */
function transcriptRules(t: string, s: SpawnOptions, log: (line: string) => void): { args: string[]; sid?: string } {
  const sid = sessionIdOf(s.args);
  const home = s.env.CLAUDE_CONFIG_DIR;
  // Only the root's own Claude home (w5718's review): another home's `projects` would be hidden from its resumes. w5616: or a
  // slot's own home in it (claudeHome.ts ensureSlotHome), whose `projects` leads through the root's own home's.
  const shared = path.join(path.dirname(t), 'claude');
  const slotHome = !!home && path.dirname(path.resolve(home)) === path.join(shared, SLOT_HOMES_CHILD);
  if (!sid || !home || (path.resolve(home) !== shared && !slotHome)) return { args: [] };
  if (slotHome && !slotProjectsLinked(home, shared)) {
    log(`transcript lock: ${home}'s projects does not lead to ${path.join(shared, 'projects')}; ${sid} starts with no transcript rule and its transcript writes are refused`);
    return { args: [], sid };
  }
  try {
    const did = linkTranscripts(path.dirname(t), shared);
    if (did) log(`transcript lock: ${did}`);
    return { args: ownTranscriptArgs(t, sid, s.cwd), sid };
  } catch (e) {
    log(`transcript lock: could not set up ${sid}'s transcript rules (${(e as Error).message}); it starts with none and its transcript writes are refused`);
    return { args: [], sid };
  }
}

/**
 * Makes each root folder the lock opens (a `--rw` rule directly in the root) that does not exist yet, and answers the
 * ones it made (w5676). ff-landlock.py skips a rule whose folder is missing, and a locked worker cannot make it, since
 * the root itself is read-only: on a fresh root a worker folder never made (voice, agents, gamedata-home, ...) stayed
 * unwritable. Never LOCKED_CHILDREN or the daemon's folder, nothing outside the root, and never a folder in `absent`: the
 * sandboxes folder, whose absence is how the host guard sees a sandbox drive gone (hostHealth.ts blockReason), and an
 * empty folder made there would hide a drive that failed to mount. Run by the daemon, unlocked, before each locked worker
 * starts. A folder it cannot make stays read-only, as before.
 */
export function makeOpenRootChildren(root: string, args: string[], appDir?: string, absent: (string | undefined)[] = []): string[] {
  const r = path.resolve(root);
  const shut = new Set<string>(LOCKED_CHILDREN);
  if (appDir && path.dirname(path.resolve(appDir)) === r) shut.add(path.basename(path.resolve(appDir)));
  for (const a of absent) if (a && path.dirname(path.resolve(a)) === r) shut.add(path.basename(path.resolve(a)));
  const made: string[] = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] !== '--rw') continue;
    const p = path.resolve(args[i + 1]);
    if (path.dirname(p) !== r || shut.has(path.basename(p)) || fs.existsSync(p)) continue;
    try {
      fs.mkdirSync(p);
      made.push(p);
    } catch {
      /* a dangling link or no room: the rule is skipped and the worker's write refused, as before */
    }
  }
  return made;
}

/**
 * /tmp/.dotnet and its shm, world-writable and sticky like the .NET runtime makes them (pal/src/sharedmemory). Workers
 * write both, and the daemon makes them unfenced, as the person, so nothing here follows a link (w6358's review of
 * w5631: a worker that swapped the new folder for a link to ~/.ssh between the mkdir and a path chmod got that folder
 * chmod 1777, 1 in 70,000 starts on m5). Each folder is opened O_NOFOLLOW|O_DIRECTORY and chmodded through that handle;
 * shm is made through the handle of the folder above it (/proc/self/fd), so a swap of /tmp/.dotnet cannot move it.
 */
export function makeDotnetShm(dir: string): void {
  const top = stickyDir(dir);
  if (top === undefined) return;
  try {
    const shm = stickyDir(`/proc/self/fd/${top}/shm`);
    if (shm !== undefined) fs.closeSync(shm);
  } finally {
    fs.closeSync(top);
  }
}

/** Makes `p` (one level), opens it without following a link, and makes it 1777 through the handle if this call made it; undefined when `p` is a link or not a folder. */
function stickyDir(p: string): number | undefined {
  let made = false;
  try {
    fs.mkdirSync(p);
    made = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch {
    return undefined; // a link (ELOOP) or a file (ENOTDIR) a worker put there: left alone
  }
  if (made) fs.fchmodSync(fd, 0o1777);
  return fd;
}

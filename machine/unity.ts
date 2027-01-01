import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../server/proc.ts';
import { startCheck } from '../server/startChecks.ts';
import { DEFAULT_HANG, bridgeInfo, bridgePing, bridgeUpSince, mcpStatusDirs, editorVerdict, restartAllowed, type HangThresholds } from '../server/unityHang.ts';
import { closeWindow, decide, decideClose, describeDialog, findClosable, findDialogs, listWindows, mainWindow, parsePsJson, pressButton, sceneFilesUnchanged, type Dialog } from '../server/watchdog.ts';
import { ensureBurstPrefOn, realBurstPrefDeps } from './burstPref.ts';
import { editorStatusDir } from './editorHome.ts';
import { startHostLoadSampler } from './hostLoad.ts';
import { scoped } from './linuxScope.ts';
import { DOTNET_DIR, FF_LANDLOCK, LOCK_PYTHON, makeDotnetShm } from './writeLock.ts';
import { MAC_DOTNET_DIR } from './dotnetShm.ts';
import { fencedEditorEnv, fencedEditorEnvLine, fencedEditorFallbackWarning, fencedEditorFullEnvLine, fullEnvFallback, type FencedEditorEnv } from './editorEnv.ts';
import { editorTempEnv } from './sharedCaches.ts';
import type { GitPackages } from './gitPackages.ts';
import { noteListing } from './procListings.ts';
import { winProcs } from './winProcs.ts';
import { SANDBOX_EXEC, seatbeltProfile, type WorkerFence } from '../server/workerFence.ts';
import { accessibilityStep, axPrompt, axTrusted, closeMacWindow, listMacDialogs, macPermissionProblem, nodeBinary, pressMacButton, sessionAway, sessionState, tccAccessibility, type SessionState } from './macDialogs.ts';
import { withSteamOff } from './steamOff.ts';

/**
 * The Unity editor of a machine's clone (docs/unity-lifecycle.md), managed by the daemon on the machine: status,
 * start, stop (graceful, then forced) and restart, for the orchestrator and machine workers (the "unity" tool),
 * and an automatic restart of a hung or crashed editor (MacUnityWatch). It only ever touches the editor that
 * has this clone open (and the processes that editor started), never git and never another project's editor.
 * Written for the Macs first (hence the names); a Windows PC (`platform` win32) gets the same, minus App Nap (its
 * dialog watch reads windows through scripts/unity-windows.ps1, as the host's does). A Linux PC (`linux`) gets the
 * Mac's process handling with Linux paths (the editor is <version>/Editor/Unity, the Hub's settings in ~/.config),
 * and no dialog watch.
 */

export type UnityPlatform = 'darwin' | 'win32' | 'linux';

export interface Proc {
  pid: number;
  ppid: number;
  cmd: string;
  /** Windows: the image name (Unity.exe), which says what the program is whatever its command line holds. */
  name?: string;
  /** macOS: the process group (w5401, machine/shellGroups.ts: the worker shell an orphan was started from). */
  pgid?: number;
}

export interface UnityDeps {
  /** Every process: pid, parent, full command line. */
  procs(): Promise<Proc[]>;
  /** Why the signal could not be sent, when the platform says; nothing when sent or already gone (w1983). */
  /** w5973: may answer later (Windows' taskkill runs as a child the daemon's loop does not wait on); callers await it. */
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): string | void | Promise<string | void>;
  /** Start the editor detached; its pid (the Windows launch goes through PowerShell, so it may be a promise). */
  launch(bin: string, args: string[], cwd: string, env?: Record<string, string>): number | Promise<number>;
  /**
   * w5540: start the editor detached through `fence.launcher`, a Low-labelled program that starts it at Low integrity
   * (Windows; machine/lowIntegrity.ts), or under `sandbox-exec -p <fence.profile>` (macOS, w5630). Absent: fenced launches
   * are not possible here and the editor starts unfenced.
   */
  launchFenced?(fence: EditorFence, bin: string, args: string[], cwd: string, env?: Record<string, string>, opts?: FencedLaunchOpts): Promise<number>;
  /**
   * w5901: whether the project's own MCP bridge wrote its status at or after `since` (server/unityHang.ts bridgeUpSince,
   * every status folder). Absent: a fenced Windows start is not checked for coming up (no full-env fallback).
   */
  bridgeUpSince?(project: string, since: number): boolean;
  /** w5901: a file's mtime in ms (the editor's log, whether its boot still makes progress); undefined when it is not there. */
  mtime?(file: string): number | undefined;
  /** w6991: the last `bytes` of a file as text (the editor's log, how it ended); undefined when it is not there. */
  tail?(file: string, bytes: number): string | undefined;
  /** w5901: a line for the daemon log. */
  log?(line: string): void;
  exists(p: string): boolean;
  remove(p: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Turn App Nap off for the editor app at `bin` (optional: the real Mac writes NSAppSleepDisabled). */
  noAppNap?(bin: string): Promise<void>;
  /** No *.unity file in the clone at `dir` has uncommitted changes (git status); false when git cannot tell (w2255). */
  sceneFilesClean?(dir: string): Promise<boolean>;
  /** Move a folder (w2255: Unity's scene backups, set aside before a launch). */
  move?(from: string, to: string): void;
  /** w5270: turn Unity's user-wide Burst EditorPref back on when it is off; a note when it was (machine/burstPref.ts). */
  burstPrefOn?(): Promise<string | undefined>;
  /**
   * w5630: start Unity's licensing client for the editor at `bin` outside the fence, with the daemon's own (real) home,
   * when none runs; a note when it could not. A fenced editor whose home is moved and that has to start the client itself
   * starts it under that home, where no entitlement is, and quits "No valid Unity Editor license found" (measured on m5);
   * with a client already up it joins its channel and licenses.
   */
  licensingClient?(bin: string): Promise<string | undefined>;
  /**
   * w8716: start the game repo's host-load sampler beside the editor `pid` of `project`, `editorT` seconds after its
   * launch (machine/hostLoad.ts); a line for the log when it started. Absent: nothing is sampled. `viaFence` starts a
   * program inside the fence the editor itself started in: the sampler is the project's own script, which workers
   * write, so beside a fenced editor it runs only there, never as the daemon.
   */
  sampleLoad?(project: string, pid: number, editorT: number, viaFence?: (bin: string, args: string[]) => Promise<number>): string | undefined | Promise<string | undefined>;
}

/** w5630: Unity's licensing client inside the macOS editor app at `bin` (…/Unity.app/Contents/MacOS/Unity). */
export const macLicensingClientBin = (bin: string) =>
  path.posix.join(path.posix.dirname(path.posix.dirname(bin)), 'Helpers', 'UnityLicensingClient.app', 'Contents', 'MacOS', 'Unity.Licensing.Client');

const norm = (p: string) => p.replace(/[\\/]+$/, '');

/**
 * w5901: how a fenced Windows editor gets its environment. Default: the minimal one (machine/editorEnv.ts fencedEditorEnv).
 * `fullEnv`: the daemon's whole process.env, the fallback for a sandbox whose editor did not come up with the minimal one.
 * `onEnv`: told what the minimal environment leaves out (names only), for the fallback's WARNING.
 */
export interface FencedLaunchOpts {
  fullEnv?: boolean;
  onEnv?: (r: FencedEditorEnv) => void;
}

/**
 * w5901: a fenced editor started with the minimal environment "comes up" when its own MCP bridge writes its status. It did
 * not when it exits first, or when no bridge status comes within the start timeout: STALL_MS with its log silent (an editor
 * stuck on a dialog or a licence), or CAP_MS whatever its log does (a first import of a fresh Library logs all along and may
 * take most of an hour). Looked at every POLL_MS.
 */
export const BOOT = { POLL_MS: 5_000, STALL_MS: 10 * 60_000, CAP_MS: 90 * 60_000 };

/** w5901/w6991: how a boot check ended: the bridge came up, the fallback ran, a stop or start ended it, or a clean quit. */
export type BootCheck = 'up' | 'fell-back' | 'ended' | 'closed';

/**
 * w6991: whether an editor's log ends with Unity's own clean shutdown: a quit from its window or menu (a person's close),
 * or the editor quitting by itself. Unity writes "Cleanup mono" once its shutdown has begun (in the last 64 KB of every
 * gracefully stopped sandbox-editor log on BEAST, 2026-11-29; "Checking for leaked weakptr" after it is missing where the
 * stop's grace ran out); a kill from outside or a crash ends before it.
 * A crash's "Crash!!!" or a refused license still counts as a failed start.
 */
export function closedCleanly(logEnd: string): boolean {
  return /Cleanup mono/.test(logEnd) && !/Crash!!!|No valid Unity Editor license/.test(logEnd);
}

/**
 * w5901: the environment a fenced Windows launch runs with (the Low launcher and the editor it starts) and its log line:
 * the minimal one, or with `opts.fullEnv` the daemon's whole `base` and the launch's variables on top. `opts.onEnv` is
 * told what the minimal one leaves out either way.
 */
export function fencedLaunchEnv(base: NodeJS.ProcessEnv, project: string, opts: FencedLaunchOpts, ...extra: (Record<string, string> | undefined)[]): { env: Record<string, string | undefined>; line: string } {
  const minimal = fencedEditorEnv(base, ...extra);
  opts.onEnv?.(minimal);
  if (!opts.fullEnv) return { env: minimal.env, line: fencedEditorEnvLine(project, minimal) };
  return { env: Object.assign({}, base, ...extra), line: fencedEditorFullEnvLine(project, minimal) };
}

/**
 * w5540: how a sandbox editor starts inside the Windows worker fence (Low integrity), from the daemon's lowSetup:
 * - `launcher`: a Low-labelled copy of node in `<root>\tools\low`. Windows starts a Low-labelled exe at Low from any parent,
 *   and what it starts inherits Low, so the editor (and its compiler, Burst and licensing children) is Low.
 * - `unityDir`: `<root>\tools\unity-low`, one junction per version to the install's Editor folder. Unity's Roslyn server
 *   names its pipe from the compiler's path, so a Low editor through the junction gets its own Low server and never hands
 *   one to the machine's Medium compiles (w5347).
 * - `licensingIpc`: the Low licensing channel (`LicenseClient-<user>-low`); the Medium client's pipe and mutex refuse a
 *   Low Unity (w5427).
 * - `env`: APPDATA and LOCALAPPDATA in the root (Unity's Roaming preferences on C: are refused at Low and it stops on a
 *   modal "Moving file failed"), and UNITY_MCP_STATUS_DIR in the root: a Low editor cannot write `~/.unity-mcp`, so its
 *   bridge status goes there and the daemon reads both (server/unityHang.ts mcpStatusDirs). w5616: per sandbox, under
 *   `<root>\home\editors\<sandbox>` (editorHome.ts, lowEditorFenceIn); `<root>\home` is a Low-labelled root child
 *   (lowIntegrity.ts WORKER_CHILDREN, labelled (OI)(CI)), so a folder the daemon makes inside it is Low too.
 */
export interface LowEditorFence {
  kind?: 'low';
  launcher: string;
  unityDir: string;
  licensingIpc: string;
  env: Record<string, string>;
  /** w6412: the workers' Git (`<root>\tools\git`, server/agentGit.ts), whose msys runs at Low; absent until worker.ts tools puts it there. */
  gitDir?: string;
}

/**
 * w5630 (w5540 stage 2): how a sandbox editor starts inside the macOS worker fence, from the daemon (machine/daemon.ts
 * macEditorFence): `sandbox-exec -p <profile> <Unity> ...`, the workers' own Seatbelt profile (server/workerFence.ts
 * seatbeltProfile) with `<root>/home` writable too. sandbox-exec execs the editor, so the pid is Unity's own and every
 * child (the compiler server, Burst, the shader compiler, a licensing client it starts) inherits the profile.
 * - `profile`: the SBPL text, passed inline, so no file a worker could edit decides it.
 * - `warn`: true while the fence refuses nothing (every deny of the profile turned into an allow `(with report)`). On
 *   macOS 26.4 that report reaches no log: no "Sandbox:" line for an allow with report, nor for a deny, and `(trace ...)`
 *   writes no file (measured on m5, w5659), so warn mode proves the launch path only, not which writes it would refuse.
 *   daemon.json `editorFence: true` enforces it.
 * - `env`: HOME and CFFIXED_USER_HOME at `<root>/home` (w5616: `<root>/home/editors/<sandbox>`, editorHome.ts, one per
 *   sandbox; the shared one only for an id that has none): Unity saves its window layouts in
 *   ~/Library/Preferences/Unity/Editor-5.x, and a fenced editor refused there stops on a modal "Moving file failed" with
 *   its bridge never up (measured on m5, w5630); Foundation's home follows CFFIXED_USER_HOME, Mono's HOME. Its EditorPrefs
 *   still go through cfprefsd to the real ~/Library/Preferences plist, so the daemon's App Nap and Burst prefs still apply.
 *   UNITY_MCP_STATUS_DIR is `<root>/home/.unity-mcp`, beside the port file the bridge writes under the moved home
 *   (unity-mcp-port-<hash>.json follows HOME, measured on m5): with the status file in the real ~/.unity-mcp, a port file
 *   an unfenced start left there would beat it in bridgeInfo. The daemon reads the folder (addMcpStatusDir) and copies
 *   the status into each sandbox's own folder for its agents (server/unityMcp.ts syncStatusDir), as on Windows.
 */
export interface SeatbeltEditorFence {
  kind: 'seatbelt';
  profile: string;
  warn: boolean;
  env: Record<string, string>;
}

/**
 * w5631 (w5540 stage 3): how a sandbox editor starts inside the Linux worker lock, from the daemon (machine/daemon.ts
 * linuxEditorFence): `python3 ff-landlock.py <args> -- <Unity> ...` inside the editor's own systemd scope. ff-landlock execs
 * the editor, so the pid is Unity's own and every child (the compiler server, Burst, the shader compiler, UPM) inherits the
 * rules.
 * - `args`: the workers' write rules (machine/writeLock.ts writeLockArgs) with `<root>/home` as the home, so the editor's
 *   Unity prefs folders are granted there, not in the person's home.
 * - `warn`: true while the rules refuse nothing: Landlock has no report-only mode, so warn adds `--rw /` and drops
 *   `--deny-unix`. It proves the launch path, the moved home and the bridge only; what enforce would refuse was measured
 *   with strace on biscuit (w5631: an EditMode and a PlayMode batch run under the enforced rules, both green, refused only
 *   `access("/etc/localtime", W_OK)` and the readlink of the Hub's licensing client's /proc/<pid>/exe). Signals stay
 *   scoped to the editor's own Landlock domain in both modes (ABI 6+, ff-landlock.py). daemon.json `editorFence: true`
 *   enforces.
 * - `env`: HOME at `<root>/home`: Unity's EditorPrefs (`~/.local/share/unity3d/prefs`, the bridge's tool switches among
 *   them), its global prefs and window layouts (`~/.config/unity3d`) and the bridge's port file (`~/.unity-mcp`) follow
 *   HOME. The prefs files are seeded once from the real home before the start (seedLinuxEditorHome).
 *   UNITY_MCP_STATUS_DIR is `<home>/.unity-mcp`, read by the daemon as on macOS (addMcpStatusDir).
 *   w5616: `<home>` is the sandbox's own `<root>/home/editors/<sandbox>` (editorHome.ts), not the shared `<root>/home`.
 */
export interface LandlockEditorFence {
  kind: 'landlock';
  args: string[];
  warn: boolean;
  env: Record<string, string>;
  /** w5616: with a per-sandbox home, the shared `<root>/home`, whose prefs seed a home with none before the real home's do. */
  seedFrom?: string;
}

export type EditorFence = LowEditorFence | SeatbeltEditorFence | LandlockEditorFence;

/**
 * w5630: this install's licensing client runs: a `ps -axo command=` line whose program is exactly `lc` (w5712's review: a
 * substring of any line was fooled by another Unity version's client or by any process naming the path in its arguments,
 * and the fenced editor then started its own client under the moved home and quit unlicensed). The path has no spaces
 * in a Hub install; a line equal to it or starting with it and a space is the client.
 */
export const licensingClientRunning = (psCommands: string, lc: string) =>
  psCommands.split('\n').some((l) => { const t = l.trim(); return t === lc || t.startsWith(lc + ' '); });

export const isSeatbeltFence = (f: EditorFence | undefined): f is SeatbeltEditorFence => f?.kind === 'seatbelt';
export const isLandlockFence = (f: EditorFence | undefined): f is LandlockEditorFence => f?.kind === 'landlock';
export const isLowFence = (f: EditorFence | undefined): f is LowEditorFence => !!f && (f.kind === undefined || f.kind === 'low');

/**
 * w5631: the Linux editor fence from the workers' write rules for the editor's home (writeLockArgs), or undefined when the
 * workers' lock is off. Warn-only unless `mode` is enforce (LandlockEditorFence). w5616: `home` is the sandbox's own
 * (editorHome.ts ensureEditorHome, which the `write` rules were made for); unset, the shared `<root>/home`.
 */
export function linuxEditorFenceFor(write: string[] | undefined, root: string, mode: 'warn' | 'enforce', home?: string): LandlockEditorFence | undefined {
  if (!write) return undefined;
  const args = mode === 'enforce' ? write : [...write.filter((a, i) => a !== '--deny-unix' && write[i - 1] !== '--deny-unix'), '--rw', '/'];
  const shared = path.posix.join(root, 'home');
  return { kind: 'landlock', args, warn: mode === 'warn', env: { HOME: home ?? shared, UNITY_MCP_STATUS_DIR: path.posix.join(home ?? shared, '.unity-mcp') }, ...(home ? { seedFrom: shared } : {}) };
}

/** w5631: the folders, under a home, of Unity's EditorPrefs and of its global prefs (each holds a `prefs` file). */
const LINUX_PREFS_DIRS = [['.local', 'share', 'unity3d'], ['.config', 'unity3d']];

/**
 * w5631: makes the moved home's Unity folders before a fenced Linux editor starts and seeds each `prefs` file it lacks from
 * the real home. Unity makes a prefs folder without its parents, so with no `.local/share` it logged "Editor preferences
 * folder ... does not exist and could not be created. Preferences won't be saved" (measured on biscuit, w5631); with fresh
 * prefs the bridge's tool switches and the Burst pref would be the defaults, not the person's. A file already there is the
 * editors' own and is kept.
 *
 * The daemon runs this unfenced, as the person, in a folder workers write: it never follows a link (w6354's review of
 * w5631: a planted `.config` link made it write outside the root, and a dangling `prefs` link was filled with the person's
 * prefs). Each folder from the home down is lstat'ed and made one level at a time; a link or a non-folder anywhere stops
 * that chain (answered in `refused`), and the copy is exclusive (COPYFILE_EXCL refuses an existing name, a link included).
 * `safe` lists the prefs files whose whole chain is plain folders, the only ones the daemon may write later (the Burst pref).
 */
export interface SeedResult { seeded: string[]; refused: string[]; safe: string[] }
type SeedFs = Pick<typeof fs, 'mkdirSync' | 'lstatSync' | 'existsSync' | 'copyFileSync'>;

/** w5631: makes `rel` under `home` one folder at a time, never through a link; answers why not, or undefined when done. */
function plainDirs(home: string, rel: string[], f: SeedFs): string | undefined {
  let at = home;
  for (const part of ['', ...rel]) {
    at = part ? path.posix.join(at, part) : at;
    let st: fs.Stats | undefined;
    try { st = f.lstatSync(at); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (!st) f.mkdirSync(at, { recursive: !part }); // the home's own parents are the root's, which workers do not write
    else if (st.isSymbolicLink()) return `${at} is a link`;
    else if (!st.isDirectory()) return `${at} is not a folder`;
  }
  return undefined;
}

/**
 * w5616: the contents of `p` when it is a plain file of a sane size, read without following a link (a worker writes the
 * shared home, so it could plant a link there to a file only the person reads); undefined otherwise.
 */
function plainFileContents(p: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    return st.isFile() && st.size <= 16 * 1024 * 1024 ? fs.readFileSync(fd) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * `preferHome` (w5616): a home whose prefs seed this one before the real home's do, the shared `<root>/home` the editors
 * used before each had its own; its file is copied only when it is a plain file (plainFileContents), never through a link.
 */
export function seedLinuxEditorHome(home: string, realHome: string, f: SeedFs = fs, preferHome?: string): SeedResult {
  const r: SeedResult = { seeded: [], refused: [], safe: [] };
  for (const rel of LINUX_PREFS_DIRS) {
    const why = plainDirs(home, rel, f);
    if (why) {
      r.refused.push(why);
      continue;
    }
    const to = path.posix.join(home, ...rel, 'prefs');
    const from = path.posix.join(realHome, ...rel, 'prefs');
    let st: fs.Stats | undefined;
    try { st = f.lstatSync(to); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (st?.isSymbolicLink() || (st && !st.isFile())) {
      r.refused.push(`${to} is ${st.isSymbolicLink() ? 'a link' : 'not a file'}`);
      continue;
    }
    const kept = !st && preferHome ? plainFileContents(path.posix.join(preferHome, ...rel, 'prefs')) : undefined;
    if (kept) {
      fs.writeFileSync(to, kept, { flag: 'wx' });
      r.seeded.push(to);
    } else if (!st && f.existsSync(from)) {
      f.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      r.seeded.push(to);
    }
    r.safe.push(to);
  }
  const mcp = plainDirs(home, ['.unity-mcp'], f);
  if (mcp) r.refused.push(mcp);
  return r;
}

/** w5631: the child that seeds the moved home (machine/editorHomeSeed.ts). */
export const EDITOR_HOME_SEED = path.join(import.meta.dirname, 'editorHomeSeed.ts');

/**
 * w5631: seeds the moved home and checks its Burst pref in a child under ff-landlock.py that may write only that home
 * (w6356's review: in the daemon, as the person, a folder swapped for a link between the lstat and the write sent the
 * write outside; Landlock resolves every write in the kernel). The daemon makes only the home itself, whose parent is
 * the root, which workers do not write. Throws with the child's error when it fails.
 */
export async function seedEditorHomeFenced(home: string, realHome: string, runner: typeof run = run, preferHome?: string): Promise<SeedResult & { burst?: string }> {
  fs.mkdirSync(home, { recursive: true });
  // w6358: a worker can chmod the shared home (it writes it) to fail every fenced start; the owner's rights come back first.
  fs.chmodSync(home, (fs.statSync(home).mode & 0o7777) | 0o700);
  const node = process.execArgv.filter((a) => /^--(experimental-strip-types|experimental-transform-types|disable-warning|no-warnings)/.test(a));
  const r = await runner(LOCK_PYTHON, [FF_LANDLOCK, '--rw', home, '--', process.execPath, ...node, EDITOR_HOME_SEED, home, realHome, ...(preferHome ? [preferHome] : [])], { timeoutMs: 60_000 });
  const line = r.stdout.trim().split('\n').pop() ?? '';
  if (r.code !== 0 || !line.startsWith('{')) throw new Error(`seeding the editor's home failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return JSON.parse(line) as SeedResult & { burst?: string };
}

/** w5631: a Unity licensing client (the Hub's or an editor's) is among `ps -o command=` lines (this user's). */
export const linuxLicensingClientRunning = (psCommands: string) =>
  psCommands.split('\n').some((l) => path.posix.basename(l.trim().split(/\s+/)[0] ?? '') === 'Unity.Licensing.Client');

/**
 * w5630: the macOS editor fence from the workers' (server/workerFence.ts fenceFor), or undefined when theirs is off: their
 * profile with `<root>/home` writable as the editor's home, warn-only unless `mode` is enforce. Its
 * home's `.unity-mcp` is the bridge's status folder.
 */
/**
 * w5630: the bridge status folder of a fenced macOS editor, `<root>/home/.unity-mcp`. The daemon reads it from its own start
 * (daemon.ts fenceSetup), not only from the first fenced editor start: an editor that keeps running through a daemon
 * restart or self-update writes its status only there, and without it the new daemon took its bridge for gone (it
 * wrote the agents' port as 0) or pinged a stale port from ~/.unity-mcp (w5712's review of PR #1217).
 */
export const macEditorStatusDir = (root: string) => path.posix.join(root, 'home', '.unity-mcp');

/** w5616: `ownHome` is the sandbox's own editor home (editorHome.ts ensureEditorHome), named in its profile; unset, the shared `<root>/home`. */
export function macEditorFenceFor(worker: WorkerFence | undefined, mode: 'warn' | 'enforce', ownHome?: string): SeatbeltEditorFence | undefined {
  if (!worker) return undefined;
  const home = ownHome ?? path.posix.join(worker.root, 'home');
  const enforced = seatbeltProfile({ ...worker, extraWritable: [...(worker.extraWritable ?? []), home] });
  return {
    kind: 'seatbelt',
    profile: mode === 'warn' ? warnOnlyProfile(enforced) : enforced,
    warn: mode === 'warn',
    env: { HOME: home, CFFIXED_USER_HOME: home, UNITY_MCP_STATUS_DIR: path.posix.join(home, '.unity-mcp') },
  };
}

/**
 * w5616: a Windows Low fence with the editor's APPDATA, LOCALAPPDATA, USERPROFILE and UNITY_MCP_STATUS_DIR in `home`
 * (lowEnv's spelling: `<home>\AppData\Roaming` and `\Local`). `home` is the sandbox's own editor home, a folder of the
 * Low-labelled `<root>\home`.
 */
export function lowEditorFenceIn(fence: LowEditorFence, home: string): LowEditorFence {
  return { ...fence, env: { ...fence.env, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), USERPROFILE: home, UNITY_MCP_STATUS_DIR: editorStatusDir(home) } };
}

/** A Seatbelt profile that refuses nothing and reports what `profile` would refuse: each `(deny <op>` becomes `(allow <op> (with report)` (w5630, warn-only). */
export const warnOnlyProfile = (profile: string) => profile.replace(/\(deny ([a-z*-]+(?: [a-z*-]+)*)/g, '(allow $1 (with report)');

/** Whether an editor of this fence getter is a Low one; one that is held (the getter throws, w11732) will be, once it starts. */
export function lowFenceWanted(fence?: () => EditorFence | undefined): boolean {
  try {
    return isLowFence(fence?.());
  } catch {
    return true;
  }
}

/** The fenced editor binary: `<unityDir>\<version>\Unity.exe` for an install's `<base>\<version>\Editor\Unity.exe`; undefined when `bin` is not shaped so or the junction lacks it. */
export function fencedEditorBin(bin: string, unityDir: string, exists: (p: string) => boolean): string | undefined {
  const w = path.win32;
  if (w.basename(bin).toLowerCase() !== 'unity.exe' || w.basename(w.dirname(bin)).toLowerCase() !== 'editor') return undefined;
  const version = w.basename(w.dirname(w.dirname(bin)));
  if (!/^[0-9][0-9A-Za-z.]*$/.test(version)) return undefined;
  const fenced = w.join(unityDir, version, 'Unity.exe');
  return exists(fenced) ? fenced : undefined;
}

/** The script a Low launcher (a node copy) runs: start argv[1] with the JSON args in argv[3], in argv[2], detached; print its pid. */
export const FENCED_LAUNCH_SCRIPT =
  "const{spawn}=require('node:child_process');const[,b,c,a]=process.argv;const p=spawn(b,JSON.parse(a),{cwd:c,detached:true,stdio:'ignore',windowsHide:false});p.on('error',(e)=>{console.error(e.message);process.exit(1)});if(p.pid){console.log(p.pid);p.unref();process.exit(0)}";

/** A path as compared on `platform`: Windows paths are case-insensitive and take either slash. */
export const pathKey = (p: string, platform: UnityPlatform = 'darwin') => (platform === 'win32' ? p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : norm(p));

/** The -projectPath of a Unity command line (Hub writes -projectpath), or undefined. */
export function projectPathOf(cmd: string): string | undefined {
  const m = /-projectpath\s+("([^"]+)"|(\S+))/i.exec(cmd);
  return m ? norm(m[2] ?? m[3]) : undefined;
}

/** The Unity editor binary in a command line: Unity.app's on a Mac, Unity.exe on Windows (not "Unity Hub.exe"), <version>/Editor/Unity on Linux. */
const isEditorCmd = (cmd: string, platform: UnityPlatform) =>
  platform === 'win32' ? /[\\/]Unity\.exe"?(\s|$)/i.test(cmd) : platform === 'linux' ? LINUX_EDITOR.test(cmd) : /\/Unity\.app\/Contents\/MacOS\/Unity(\s|$)/.test(cmd);

/** The Linux editor's binary at the start of a command line: an absolute path ending in /Editor/Unity. */
const LINUX_EDITOR = /^\s*\/\S*\/Editor\/Unity(\s|$)/;

/**
 * The Unity editor with `repo` open: the Unity binary with that project path, not a -batchMode one (its
 * AssetImportWorkers, a command-line build), which has no windows and no bridge and is not the editor.
 */
export function editorsFor(procs: Proc[], repo: string, platform: UnityPlatform = 'darwin'): Proc[] {
  const want = pathKey(repo, platform);
  return procs.filter((p) => {
    if (!isEditorCmd(p.cmd, platform) || /\s-batchmode(\s|$)/i.test(p.cmd)) return false;
    const proj = projectPathOf(p.cmd);
    return proj !== undefined && pathKey(proj, platform) === want;
  });
}

/** A process and everything it started (shader compilers, bee, Unity Helper, a crash reporter it spawned). */
export function treeOf(procs: Proc[], root: number): number[] {
  const out = [root];
  for (let i = 0; i < out.length; i++) for (const p of procs) if (p.ppid === out[i] && !out.includes(p.pid)) out.push(p.pid);
  return out;
}

/**
 * What an editor started that must survive its restart, with everything below it: a game player (any .app
 * other than Unity.app, e.g. the 074 host player launched from the editor), another project's editor (a
 * ParrelSync clone), Unity Hub, and node or claude (the daemon, an agent).
 */
export function spareOnRestart(p: Proc, repo: string, platform: UnityPlatform = 'darwin'): string | undefined {
  if (platform === 'win32') return spareOnRestartWin(p, repo);
  if (platform === 'linux') return spareOnRestartLinux(p, repo);
  const app = /\/([^/]+)\.app\/Contents\//.exec(p.cmd)?.[1];
  if (app && app !== 'Unity') return app === 'Unity Hub' ? 'Unity Hub' : `the ${app} app`;
  if (/\/Unity\.app\/Contents\/MacOS\/Unity(\s|$)/.test(p.cmd)) {
    const proj = projectPathOf(p.cmd);
    if (proj && proj !== norm(repo)) return `another project's editor (${proj})`;
  }
  if (!/\/Unity\.app\//.test(p.cmd) && /(^|\/)(node|claude)(\s|$)/.test(p.cmd)) return 'node/claude';
  return undefined;
}

/**
 * spareOnRestart on Linux: Unity Hub, a game player (a Unity Linux build is <name>.x86_64), another project's editor,
 * and node or claude. Everything else the editor started goes with it, as on a Mac.
 */
function spareOnRestartLinux(p: Proc, repo: string): string | undefined {
  if (/(^|\/)unityhub(-bin)?(\s|$)/i.test(p.cmd)) return 'Unity Hub';
  const player = /(?:^|\/)([^/\s]+)\.x86_64(\s|$)/.exec(p.cmd)?.[1];
  if (player) return `the ${player} player`;
  if (LINUX_EDITOR.test(p.cmd)) {
    const proj = projectPathOf(p.cmd);
    if (proj && proj !== norm(repo)) return `another project's editor (${proj})`;
    return undefined;
  }
  if (/(^|\/)(node|claude)(\s|$)/.test(p.cmd)) return 'node/claude';
  return undefined;
}

/** The program a Windows command line starts: its full path (quoted or not). */
const exeOf = (cmd: string) => (/^\s*"([^"]+)"/.exec(cmd)?.[1] ?? /^\s*(\S+)/.exec(cmd)?.[1] ?? '');

/**
 * spareOnRestart on Windows. Part of the editor: Unity's own helpers (anything in the editor's install, the
 * shader compiler, bee, the ILPP runner, the package manager, the crash handler), what the build writes under
 * the project's Library, and console hosts and shells. Spared: Unity Hub, another project's editor, node or
 * claude, and any other program (a game player such as a build of the game launched from the editor).
 */
function spareOnRestartWin(p: Proc, repo: string): string | undefined {
  const exe = exeOf(p.cmd);
  const name = path.win32.basename(exe);
  if (/^Unity Hub\.exe$/i.test(name)) return 'Unity Hub';
  if (isEditorCmd(p.cmd, 'win32')) {
    const proj = projectPathOf(p.cmd);
    if (proj && pathKey(proj, 'win32') !== pathKey(repo, 'win32')) return `another project's editor (${proj})`;
    return undefined;
  }
  if (/^(node|claude)(\.exe)?$/i.test(name)) return 'node/claude';
  const key = pathKey(exe, 'win32');
  if (/\/unity\/hub\/editor\/|\/editor\/data\//.test(key)) return undefined;
  if (key.startsWith(`${pathKey(repo, 'win32')}/library/`)) return undefined;
  if (/^(conhost|cmd|dotnet|mono|UnityShaderCompiler|UnityCrashHandler(32|64)?|bee_backend|Unity\.ILPP\.Runner|Unity\.Licensing\.Client|UnityPackageManager|UnityAutoQuitter)(\.exe)?$/i.test(name)) return undefined;
  return name ? `${name.replace(/\.exe$/i, '')} (a program it started)` : undefined;
}

/** The editor and the processes it started that go with it (treeOf minus spareOnRestart and what those started), and what is spared. */
export function editorTree(procs: Proc[], root: number, repo: string, platform: UnityPlatform = 'darwin'): { kill: number[]; spared: string[] } {
  const kill = [root];
  const spared: string[] = [];
  for (let i = 0; i < kill.length; i++) {
    for (const p of procs) {
      if (p.ppid !== kill[i] || kill.includes(p.pid)) continue;
      const why = spareOnRestart(p, repo, platform);
      if (why) spared.push(`${why} (pid ${p.pid})`);
      else kill.push(p.pid);
    }
  }
  return { kill, spared };
}

/**
 * Crash reporters left for this project (their parent editor may be gone already). On Windows only Unity's bug
 * reporter counts: UnityCrashHandler64 runs beside every editor there (docs/unity-lifecycle.md).
 */
export function reportersFor(procs: Proc[], repo: string, platform: UnityPlatform = 'darwin'): Proc[] {
  if (platform === 'win32') return procs.filter((p) => /Unity ?Bug ?Reporter/i.test(p.cmd) && pathKey(p.cmd, 'win32').includes(pathKey(repo, 'win32')));
  return procs.filter((p) => /Unity ?Bug ?Reporter|UnityCrashHandler/i.test(p.cmd) && p.cmd.includes(norm(repo)));
}

/** Unity Hub's settings folder: %APPDATA%\UnityHub on Windows, ~/Library/Application Support/UnityHub on a Mac, ~/.config/unityhub on Linux. */
export function hubConfigDir(platform: UnityPlatform, env: NodeJS.ProcessEnv, home: string): string | undefined {
  if (platform === 'win32') return env.APPDATA ? path.win32.join(env.APPDATA, 'UnityHub') : undefined;
  // Linux: lower case (Hub 3.22 on biscuit, 2026-10-07); it keeps its editor list in hub.db there, and the lookup falls
  // back to its default folder, ~/Unity/Hub/Editor.
  if (platform === 'linux') return path.posix.join(env.XDG_CONFIG_HOME || path.posix.join(home, '.config'), 'unityhub');
  return path.posix.join(home, 'Library', 'Application Support', 'UnityHub');
}

/**
 * Unity Hub's editor folders, each holding <version>/...: the install location chosen in the Hub
 * (secondaryInstallPath.json, a JSON string; e.g. C:\Program Files\Unity\Editor), then the defaults (Program Files
 * on Windows, /Applications and ~/Applications on a Mac, ~/Unity/Hub/Editor on Linux).
 */
export function hubEditorDirs(platform: UnityPlatform, env: NodeJS.ProcessEnv, home: string, read: (p: string) => string): string[] {
  const dirs =
    platform === 'win32'
      ? [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files'].filter((d): d is string => !!d).map((d) => path.win32.join(d, 'Unity', 'Hub', 'Editor'))
      : platform === 'linux'
        ? [path.posix.join(home, 'Unity/Hub/Editor')]
        : ['/Applications/Unity/Hub/Editor', path.posix.join(home, 'Applications/Unity/Hub/Editor')];
  const hub = hubConfigDir(platform, env, home);
  if (hub) {
    try {
      const custom = JSON.parse(read((platform === 'win32' ? path.win32 : path.posix).join(hub, 'secondaryInstallPath.json')));
      if (typeof custom === 'string' && custom.trim()) dirs.unshift(custom.trim());
    } catch {
      // no custom location
    }
  }
  return [...new Set(dirs)];
}

/**
 * The editors Unity Hub lists in its settings folder (editors-v2.json, the older editors.json: installs it was
 * pointed at, wherever they are), as version and executable. Read leniently: any entry with a `version` and a
 * `location` (a path or a list of paths; on a Mac the .app or the binary in it).
 */
export function hubListedEditors(platform: UnityPlatform, env: NodeJS.ProcessEnv, home: string, read: (p: string) => string): { version: string; bin: string }[] {
  const hub = hubConfigDir(platform, env, home);
  if (!hub) return [];
  const P = platform === 'win32' ? path.win32 : path.posix;
  const out: { version: string; bin: string }[] = [];
  const visit = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    const locs = typeof o.location === 'string' ? [o.location] : Array.isArray(o.location) ? o.location.filter((l): l is string => typeof l === 'string') : [];
    if (typeof o.version === 'string' && locs.length) {
      for (const l of locs) {
        const bin = platform === 'darwin' && /\.app\/?$/.test(l) ? P.join(l, 'Contents/MacOS/Unity') : platform === 'linux' && !/\/Unity$/.test(l) ? P.join(l, 'Editor/Unity') : l;
        out.push({ version: o.version, bin });
      }
    } else Object.values(o).forEach(visit);
  };
  for (const f of ['editors-v2.json', 'editors.json']) {
    try {
      visit(JSON.parse(read(P.join(hub, f))));
    } catch {
      // not there, or not JSON
    }
  }
  return out;
}

/** Where a machine keeps Unity when not (only) where Unity Hub says (add_machine unity_editor_root / unity_path). */
export interface UnityLocation {
  /** A folder of editor versions, <root>/<version>/..., searched first. */
  editorRoot?: string;
  /** The editor executable itself: used as is, whatever the project's version. */
  unityPath?: string;
}

/**
 * The editor binary: the machine's unity_path, else the project's Unity version (ProjectSettings/ProjectVersion.txt)
 * in its unity_editor_root, then the editors Unity Hub lists, then the Hub's install folders (its chosen one first).
 * A folder of versions holds <version>\Editor\Unity.exe on Windows, <version>/Unity.app on a Mac, <version>/Editor/Unity on Linux.
 */
export function editorBinary(repo: string, exists: (p: string) => boolean, read: (p: string) => string, home = os.homedir(), platform: UnityPlatform = 'darwin', env: NodeJS.ProcessEnv = process.env, where: UnityLocation = {}): string {
  if (where.unityPath) {
    if (exists(where.unityPath)) return where.unityPath;
    throw new Error(`the machine's unity_path ${where.unityPath} does not exist`);
  }
  let version = '';
  try {
    version = /m_EditorVersion:\s*(\S+)/.exec(read(path.posix.join(repo, 'ProjectSettings', 'ProjectVersion.txt')))?.[1] ?? '';
  } catch {
    // no version file
  }
  if (!version) throw new Error(`no Unity version in ${repo}/ProjectSettings/ProjectVersion.txt`);
  const inBase = (base: string) =>
    platform === 'win32' ? path.win32.join(base, version, 'Editor', 'Unity.exe') : platform === 'linux' ? path.posix.join(base, version, 'Editor', 'Unity') : path.posix.join(base, version, 'Unity.app/Contents/MacOS/Unity');
  const bases = [...(where.editorRoot ? [where.editorRoot] : []), ...hubEditorDirs(platform, env, home, read)];
  const listed = hubListedEditors(platform, env, home, read).filter((e) => e.version === version).map((e) => e.bin);
  for (const bin of [...(where.editorRoot ? [inBase(where.editorRoot)] : []), ...listed, ...bases.map(inBase)]) if (exists(bin)) return bin;
  throw new Error(`Unity ${version} is not installed in ${bases.join(' or ')}${listed.length ? ` (Unity Hub lists it at ${listed.join(', ')})` : ''} (install it with Unity Hub, or give the machine's unity_editor_root or unity_path)`);
}

export class MacUnity {
  readonly repo: string;
  readonly platform: UnityPlatform;
  /** The editor's own log (-logFile), for a sandbox editor (machine/sandboxes.ts); unset: Unity's default Editor.log. */
  readonly logFile?: string;
  /** w5557: variables the editor starts with on top of the daemon's (a sandbox editor's own FF_GAME_DATA_DIR). */
  /** The editor's own environment, read at each start (w5833: a sandbox editor's TMPDIR folder is made then). */
  private readonly envOf: () => Record<string, string>;
  private readonly d: UnityDeps;
  private readonly bin: () => string;
  /** w5270: what the last start() found of the Burst EditorPref when it was off (undefined: it was on). */
  burstNote?: string;
  /** w5540: the worker fence editors start in, while the daemon has one (Windows Low integrity); undefined: unfenced. */
  private readonly fence?: () => EditorFence | undefined;
  /** w5540: whether the last start() was fenced, and why not when it was not. */
  fenced?: { on: boolean; why?: string; warn?: boolean; fullEnv?: boolean };
  /** w6412: git packages the manifest names that Library/PackageCache lacks (machine/gitPackages.ts); unset: not looked at. */
  readonly gitPackages?: GitPackages;
  /** w6412: what the last start() said about them, if anything. */
  gitPackagesNote?: string;

  /** w5901: bumped by every start and stop, so a boot check of an editor stopped or started again since then ends. */
  private launchGen = 0;
  /** w5901: the running boot check of the last minimal-environment start, if any (tests await it). */
  bootChecking?: Promise<BootCheck>;

  /**
   * w6991: the sandbox pool drops this editor object (a release, a delete) and leaves the editor itself as it is: a boot
   * check still running ends, so it never restarts an editor in a sandbox the pool no longer has.
   */
  release(): void {
    this.released = true;
    this.launchGen++;
  }
  /** w6991: set by release(); a fallback whose stop (up to ~17 s) a release lands in starts nothing after it. */
  private released = false;

  constructor(repo: string, deps?: UnityDeps, bin?: () => string, platform: UnityPlatform = 'darwin', where: UnityLocation = {}, opts: { logFile?: string; fence?: () => EditorFence | undefined; env?: Record<string, string> | (() => Record<string, string>); gitPackages?: GitPackages } = {}) {
    this.repo = norm(repo);
    this.platform = platform;
    this.logFile = opts.logFile;
    this.fence = opts.fence;
    this.gitPackages = opts.gitPackages;
    const env = opts.env ?? {};
    this.envOf = typeof env === 'function' ? env : () => env;
    this.d = deps ?? realDeps(platform);
    this.bin = bin ?? (() => editorBinary(this.repo, fs.existsSync, (p) => fs.readFileSync(p, 'utf8'), os.homedir(), platform, process.env, where));
  }

  /** This platform's view of the processes (editorsFor, reportersFor, editorTree with it). */
  editors(procs: Proc[]) {
    return editorsFor(procs, this.repo, this.platform);
  }

  reporters(procs: Proc[]) {
    return reportersFor(procs, this.repo, this.platform);
  }

  private get lock() {
    return (this.platform === 'win32' ? path.win32 : path.posix).join(this.repo, 'Temp', 'UnityLockfile');
  }

  /** Every process now (for the watch). */
  procsNow(): Promise<Proc[]> {
    return this.d.procs();
  }

  async status(): Promise<string> {
    const procs = await this.d.procs();
    const eds = this.editors(procs);
    const reporters = this.reporters(procs);
    const lock = this.lock;
    const parts = [eds.length ? `running: pid ${eds.map((e) => e.pid).join(', ')}` : 'not running', `project ${this.repo}`];
    if (reporters.length) parts.push(`crash reporter open (pid ${reporters.map((r) => r.pid).join(', ')}): the editor crashed`);
    if (!eds.length && this.d.exists(lock)) parts.push('a stale Temp/UnityLockfile is left (start removes it)');
    const gp = this.gitPackagesNow();
    if (gp) parts.push(gp);
    return parts.join('; ');
  }

  /** w6412: whether this editor starts at Low integrity (a Windows Low fence the daemon has now). */
  private lowFenced(): boolean {
    return this.platform === 'win32' && lowFenceWanted(this.fence);
  }

  /**
   * w6412: the git packages the manifest names that Library/PackageCache lacks, the cause and the route, read from disk now
   * (`unity status`, the Package Manager dialog notice). Undefined when none is missing or the setting is off.
   */
  gitPackagesNow(): string | undefined {
    try {
      return this.gitPackages?.note(this.repo, this.lowFenced());
    } catch {
      return undefined;
    }
  }

  /**
   * Stop the editor of this clone. Graceful first (SIGTERM, up to `graceMs`), then SIGKILL of the editor and
   * everything it started; `force` skips the graceful step (a frozen editor ignores it anyway). Crash reporters
   * for this project go too, and the lock file an editor killed this way leaves behind is removed.
   */
  async stop(opts: { force?: boolean; graceMs?: number } = {}): Promise<string> {
    this.launchGen++;
    let procs = await this.d.procs();
    const eds = this.editors(procs);
    const notes: string[] = [];
    if (!eds.length) notes.push('no editor was running');
    if (eds.length && !opts.force) {
      for (const e of eds) await this.d.kill(e.pid, 'SIGTERM');
      const until = this.d.now() + (opts.graceMs ?? 30_000);
      while (this.d.now() < until) {
        await this.d.sleep(1000);
        procs = await this.d.procs();
        if (!this.editors(procs).length) break;
      }
      if (!this.editors(procs).length) notes.push(`quit gracefully (pid ${eds.map((e) => e.pid).join(', ')})`);
    }
    const left = this.editors(procs);
    if (left.length) {
      const trees = left.map((e) => editorTree(procs, e.pid, this.repo, this.platform));
      const pids = [...new Set(trees.flatMap((t) => t.kill))];
      const spared = trees.flatMap((t) => t.spared);
      for (const pid of pids) await this.d.kill(pid, 'SIGKILL');
      notes.push(`${opts.force ? 'force-killed' : 'did not quit in time; force-killed'} pid ${left.map((e) => e.pid).join(', ')} and ${pids.length - left.length} process(es) it started`);
      if (spared.length) notes.push(`left running what it started that is not part of it: ${spared.join(', ')}`);
      for (let i = 0; i < 15; i++) {
        await this.d.sleep(1000);
        procs = await this.d.procs();
        if (!this.editors(procs).length) break;
      }
    }
    const reporters = this.reporters(procs);
    for (const r of reporters) await this.d.kill(r.pid, 'SIGKILL');
    if (reporters.length) notes.push(`closed ${reporters.length} crash reporter(s)`);
    procs = await this.d.procs();
    if (this.editors(procs).length) throw new Error(`the editor is still running after SIGKILL (${notes.join('; ')})`);
    const lock = this.lock;
    if (this.d.exists(lock)) {
      this.d.remove(lock);
      notes.push('removed the stale Temp/UnityLockfile');
    }
    return `Stopped: ${notes.join('; ')}.`;
  }

  /** Start the editor for this clone (nothing if one already has it open). */
  async start(): Promise<string> {
    const procs = await this.d.procs();
    const eds = this.editors(procs);
    if (eds.length) return `Already running (pid ${eds.map((e) => e.pid).join(', ')}).`;
    const gen = ++this.launchGen;
    const lock = this.lock;
    if (this.d.exists(lock)) this.d.remove(lock); // no editor has the project open, so the lock is stale
    const aside = await this.setSceneBackupsAside();
    // w5270: an editor reads Burst's on/off from a user-wide EditorPref when it loads; one left at 0 by another editor
    // would start this one with every job managed.
    this.burstNote = await this.d.burstPrefOn?.().catch((e: Error) => `could not check Unity's Burst EditorPref: ${e.message}`);
    let bin = this.bin();
    await this.noAppNap(bin);
    const env = this.envOf();
    const args = withSteamOff(['-projectPath', this.repo, ...(this.logFile ? ['-logFile', this.logFile] : [])]); // w11878: off Steam, every launch below
    const startedAt = this.d.now();
    const wanted = this.fence?.();
    const seatbelt = this.platform === 'darwin' && isSeatbeltFence(wanted) ? wanted : undefined;
    const landlock = this.platform === 'linux' && isLandlockFence(wanted) ? wanted : undefined;
    const fence = this.platform === 'win32' && isLowFence(wanted) ? wanted : undefined;
    const fencedBin = fence ? fencedEditorBin(bin, fence.unityDir, (p) => this.d.exists(p)) : undefined;
    let pid: number;
    let usedFence: EditorFence | undefined; // w8716: the fence this editor did start in
    if (seatbelt) {
      // w5630: the macOS editor under the workers' Seatbelt profile; a Mac without a fenced launcher starts it as before.
      if (this.d.launchFenced) {
        const lc = await this.d.licensingClient?.(bin).catch((e: Error) => `could not start Unity's licensing client: ${e.message}`);
        if (lc) this.burstNote = this.burstNote ? `${this.burstNote}. ${lc}` : lc;
        pid = await this.d.launchFenced(seatbelt, bin, args, this.repo, env);
        usedFence = seatbelt;
        this.fenced = { on: true, ...(seatbelt.warn ? { warn: true } : {}) };
      } else {
        this.fenced = { on: false, why: 'no fenced launcher here' };
        pid = await this.d.launch(bin, args, this.repo, env);
      }
    } else if (landlock) {
      // w5631: the Linux editor under the workers' Landlock write rules. Its home is moved, so with no licensing client
      // running it would start its own under that home, where no entitlement is: it starts unfenced then, and says why.
      const lc = this.d.launchFenced ? await this.d.licensingClient?.(bin).catch((e: Error) => `could not look for Unity's licensing client: ${e.message}`) : 'no fenced launcher here';
      // A fenced launch that throws (the home's folders, the Burst check, the launcher) falls back to an unfenced start in
      // warn mode, which refuses nothing anyway (w6354's review); enforced, the start fails with the reason instead, so
      // a worker cannot plant a file in the editor's home to get an unfenced editor.
      let failed: string | undefined;
      let lpid: number | undefined;
      if (this.d.launchFenced && !lc) {
        try {
          lpid = await this.d.launchFenced(landlock, bin, args, this.repo, env);
          usedFence = landlock;
          this.fenced = { on: true, ...(landlock.warn ? { warn: true } : {}) };
        } catch (e) {
          if (!landlock.warn) throw e;
          failed = `the fenced launch failed: ${(e as Error).message}`;
        }
      }
      if (lpid === undefined) {
        this.fenced = { on: false, why: failed ?? lc ?? 'no fenced launcher here' };
        lpid = await this.d.launch(bin, args, this.repo, env);
      }
      pid = lpid;
    } else if (fence && fencedBin && this.d.launchFenced) {
      bin = fencedBin;
      // w6412: a git package the cache lacks would stop a Low editor on the Package Manager dialog; with editorGitPackages
      // on, the daemon mirrors it first and the editor fetches from the mirror with the workers' Git.
      const gp = await this.prepareGitPackages(fence.gitDir, { ...process.env, ...fence.env, ...env }, true);
      // w5901: the minimal environment (machine/editorEnv.ts), unless this sandbox's editor already failed to come up with
      // it since the daemon started; then the daemon's whole one, as before w5901.
      let fullEnv = fullEnvFallback.has(this.repo);
      let minimal: FencedEditorEnv | undefined;
      const launchedAt = this.d.now();
      const launch = () => this.d.launchFenced!(fence, bin, [...args, '-licensingIpc', fence.licensingIpc], this.repo, { ...env, ...gp }, { fullEnv, onEnv: (r) => void (minimal = r) });
      try {
        pid = await launch();
      } catch (e) {
        if (fullEnv) throw e;
        // The launcher itself failed with the minimal environment: the same fallback as an editor that exits early.
        fullEnvFallback.add(this.repo);
        (this.d.log ?? console.log)(fencedEditorFallbackWarning(this.repo, `its launch failed: ${(e as Error).message.slice(0, 200)}`, minimal));
        fullEnv = true;
        pid = await launch();
      }
      this.fenced = { on: true, ...(fullEnv ? { fullEnv: true } : {}) };
      usedFence = fence;
      if (!fullEnv && this.d.bridgeUpSince) this.bootChecking = this.bootCheck(gen, launchedAt, minimal);
    } else if (fence) {
      // A fence the editor cannot use (no junction for its version, a unity_path not shaped <version>\Editor\Unity.exe). w11732:
      // held, as agents are: the version is the project's own ProjectVersion.txt, which a worker writes.
      const why = !fencedBin ? `no junction under ${fence.unityDir} for ${bin} (the daemon makes them when it starts)` : 'no fenced launcher here';
      throw new Error(`${why}; sandbox editors are held, never started outside the worker fence (w11732); machine_update editor_fence false starts them outside it`);
    } else {
      this.fenced = undefined;
      pid = await this.d.launch(bin, args, this.repo, env);
    }
    if (!(fence && fencedBin && this.d.launchFenced)) await this.prepareGitPackages(undefined, env, false);
    let up: Proc[] = [];
    for (let i = 0; i < 10; i++) {
      await this.d.sleep(1000);
      up = this.editors(await this.d.procs());
      if (up.length) break;
    }
    // w8716: the host's load from the editor's first seconds, for its start record. Named by the editor's own pid (a
    // fenced launch answers its launcher's), which is the name the game's editor hook looks for. The sampler is the
    // project's own script: beside a fenced editor it starts inside that same fence; beside an unfenced one (which runs
    // the project's code as the daemon's user already) it starts as the editor did.
    if (up.length && this.d.sampleLoad) {
      try {
        const inFence = usedFence;
        const viaFence = inFence && this.d.launchFenced ? (b: string, a: string[]) => this.d.launchFenced!(inFence, b, a, this.repo, env) : undefined;
        const note = await this.d.sampleLoad(this.repo, up[0]!.pid, (this.d.now() - startedAt) / 1000, viaFence);
        if (note) (this.d.log ?? console.log)(`${this.repo}: ${note}`);
      } catch {
        // the editor is up; its start is only not sampled
      }
    }
    const onNote = seatbelt
      ? this.fenced?.warn
        ? " under the workers' Seatbelt profile, warn-only (it refuses nothing)"
        : " inside the workers' Seatbelt profile (the worker fence)"
      : landlock
        ? this.fenced?.warn
          ? " under the workers' Landlock write rules, warn-only (it refuses no write; the signal scope, no_new_privs and the /proc block still apply)"
          : " inside the workers' Landlock write rules (the worker fence)"
        : this.fenced?.fullEnv
          ? " at Low integrity (the worker fence), with the daemon's whole environment (w5901: this sandbox's editor did not come up with the minimal one; kept until the daemon restarts)"
          : ' at Low integrity (the worker fence), with the minimal environment (w5864)';
    const fenceNote = this.fenced ? (this.fenced.on ? onNote : ` unfenced (${this.fenced.why})`) : '';
    return `${aside ? `${aside}. ` : ''}${this.burstNote ? `${this.burstNote}. ` : ''}${this.gitPackagesNote ? `${this.gitPackagesNote}. ` : ''}Started ${bin}${fenceNote} (pid ${pid}). The Unity MCP bridge comes up once the project has loaded (a minute or more); wait for it before Unity MCP calls.`;
  }

  /**
   * Unity's scene backups of a killed editor (`Temp/__Backupscenes`) make the next launch stop at a modal "Recovering Scene
   * Backups" alert before the project loads. On a Mac whose screen is locked the dialog watch sees no window to press "No"
   * on, so the editor sat there, the bridge never came up and a Live view's restage hung (w2255: m5/slot1, 2026-10-27
   * 00:36Z to 01:05Z, after the idle close's kill at 2026-10-26 20:00Z; `Application::HandleDanglingSceneBackups` ->
   * `NSAlert runModal` in a sample of the editor). With no scene file changed (the watch's own condition for "No"), the
   * folder is moved into `Logs/scene-backups-<time>` instead: kept, as "No" does not, and the alert never shows.
   */
  private async setSceneBackupsAside(): Promise<string | undefined> {
    const p = this.platform === 'win32' ? path.win32 : path.posix;
    const dir = p.join(this.repo, 'Temp', '__Backupscenes');
    if (!this.d.move || !this.d.sceneFilesClean || !this.d.exists(dir)) return undefined;
    try {
      if (!(await this.d.sceneFilesClean(this.repo))) return undefined;
      const rel = `Logs/scene-backups-${new Date(this.d.now()).toISOString().replace(/[:.]/g, '-')}`;
      this.d.move(dir, p.join(this.repo, ...rel.split('/')));
      return `set Unity's scene backups of a killed editor aside in ${rel}, so the launch does not stop at "Recovering Scene Backups"`;
    } catch {
      return undefined; // the watch's rule still answers the dialog where it can see it
    }
  }

  /**
   * macOS App Nap throttles an editor in the background (or with the display asleep): its main thread, and so
   * the bridge ping, may then answer only after long delays, which read as a hang. Turned off for Unity's
   * app (by its own bundle id) before every launch, and by the daemon at start for the next one. Best effort.
   */
  async noAppNap(bin?: string): Promise<void> {
    try {
      await this.d.noAppNap?.(bin ?? this.bin());
    } catch {
      // not fatal: the watch also tolerates a throttled editor
    }
  }

  /**
   * w6412: what start() does about missing git packages: the note (kept in gitPackagesNote) and, for a Low editor with
   * editorGitPackages on, the variables it starts with on top of `env`. Never throws: a failure is a note.
   */
  private async prepareGitPackages(gitDir: string | undefined, prior: Record<string, string | undefined>, lowFenced: boolean): Promise<Record<string, string>> {
    this.gitPackagesNote = undefined;
    if (!this.gitPackages) return {};
    try {
      const r = await this.gitPackages.prepare(this.repo, gitDir, prior, lowFenced);
      this.gitPackagesNote = r.note;
      return r.env;
    } catch (e) {
      this.gitPackagesNote = `could not look at the git packages: ${(e as Error).message}`;
      return {};
    }
  }

  /**
   * w5901: watches a fenced editor started with the minimal environment until it comes up (its own bridge writes its status).
   * When it does not (it exits first, or no status within the start timeout, BOOT), this sandbox keeps the daemon's whole
   * environment until the daemon restarts, a WARNING names what the minimal one left out (names only, never a value), and
   * the editor starts again once with the whole one, which is not checked again. A stop or another start meanwhile (a
   * person's, a tool's, the watch's restart) ends the check: that is not a failed start. w6991: neither is an editor a person
   * closed with its own quit while it loaded (its log ends with Unity's clean shutdown, closedCleanly): it is logged and
   * not started again. A kill from outside (Task Manager) leaves no such sign and still counts, as the WARNING says.
   * Never throws.
   */
  private async bootCheck(gen: number, launchedAt: number, minimal: FencedEditorEnv | undefined): Promise<BootCheck> {
    const log = (line: string) => (this.d.log ? this.d.log(line) : console.log(new Date().toISOString(), line));
    const min = (ms: number) => `${Math.round(ms / 60_000)} min`;
    try {
      let seen = false;
      for (;;) {
        await this.d.sleep(BOOT.POLL_MS);
        if (gen !== this.launchGen) return 'ended';
        if (this.d.bridgeUpSince!(this.repo, launchedAt)) return 'up';
        const alive = this.editors(await this.d.procs()).length > 0;
        if (gen !== this.launchGen) return 'ended';
        if (alive) seen = true;
        const now = this.d.now();
        const logAt = this.logFile ? this.d.mtime?.(this.logFile) : undefined;
        const quiet = now - Math.max(launchedAt, logAt ?? launchedAt);
        let why: string | undefined;
        if (!alive && seen) {
          const end = this.logFile ? this.d.tail?.(this.logFile, 64 * 1024) : undefined;
          if (end !== undefined && closedCleanly(end)) {
            log(`editor env (w6991): ${this.repo} quit cleanly before its MCP bridge came up (its log ends with Unity's own shutdown: closed by a person or by itself, not a failed start); not started again, and it keeps the minimal environment`);
            return 'closed';
          }
          why = 'it exited before its MCP bridge came up, without a clean shutdown in its log (a crash, or a kill from outside such as Task Manager, which cannot be told apart)';
        }
        else if (!alive && now - launchedAt >= 60_000) why = 'its process never showed';
        else if (now - launchedAt >= BOOT.CAP_MS) why = `no MCP bridge status within ${min(BOOT.CAP_MS)} of its start`;
        else if (quiet >= BOOT.STALL_MS) why = `no MCP bridge status, and its log silent for ${min(quiet)}`;
        if (!why) continue;
        fullEnvFallback.add(this.repo);
        log(fencedEditorFallbackWarning(this.repo, why, minimal));
        if (alive) await this.stop({ force: true });
        if (this.released) return 'ended'; // w6991: released during the stop (stop() bumps launchGen itself)
        log(`editor env (w5901): ${this.repo}: ${await this.start()}`);
        return 'fell-back';
      }
    } catch (e) {
      log(`editor env (w5901): WARNING: the boot check of ${this.repo} failed: ${(e as Error).message}`);
      return 'ended';
    }
  }

  async restart(opts: { force?: boolean } = {}): Promise<string> {
    const stopped = await this.stop(opts);
    return `${stopped} ${await this.start()}`;
  }
}

/**
 * A Windows process listing (Win32_Process as JSON: pid, parent, full command line). The CIM query costs a
 * second or two, which the watch's 30 s look can afford. Exported for tests (the parser).
 */
export function parseWinProcs(json: string, log?: (line: string) => void): Proc[] {
  // Tolerant of raw control characters and of an unreadable entry (server/watchdog.ts parsePsJson).
  return procsOf(parsePsJson<WinProcRow>(json, 'the Windows process list', log));
}

interface WinProcRow {
  pid: number;
  ppid: number;
  cmd?: string | null;
  name?: string | null;
}

/** machine/winProcs.cs's list; undefined unless it is whole and names this process, so a bad answer never reads as "no processes". */
export function parseHelperProcs(out: string, self = process.pid): Proc[] | undefined {
  const procs = procsOf((JSON.parse(out) as { procs: WinProcRow[] }).procs);
  return procs.some((p) => p.pid === self) ? procs : undefined;
}

function procsOf(rows: WinProcRow[]): Proc[] {
  return rows.map((r) => ({ pid: Number(r.pid), ppid: Number(r.ppid), cmd: r.cmd || r.name || '', ...(r.name ? { name: r.name } : {}) }));
}

// Control characters other than tab and line breaks are dropped from names and command lines before ConvertTo-Json,
// which in Windows PowerShell 5.1 lets them through raw (parsePsJson copes if one still does).
export const WIN_PROCS =
  "$bad = '[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f]'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; name = ([string]$_.Name) -replace $bad, ''; cmd = ([string]$_.CommandLine) -replace $bad, '' } } | ConvertTo-Json -Compress";

/** The PowerShell that starts the editor so that it is nobody's child (it outlives a daemon restart) and prints its pid. */
export function winLaunchScript(bin: string, args: string[], cwd: string): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  // Start-Process joins -ArgumentList with spaces and quotes nothing: each argument is quoted here.
  const argLine = args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
  return `(Start-Process -FilePath ${q(bin)} -ArgumentList ${q(argLine)} -WorkingDirectory ${q(cwd)} -PassThru).Id`;
}

/** The real machine: ps, signals and a detached launch on a Mac (and Linux, without App Nap); CIM, taskkill and Start-Process on Windows. */
export function realDeps(platform: UnityPlatform = 'darwin', log: (line: string) => void = () => undefined): UnityDeps {
  const base: UnityDeps = {
    ...realDepsMac(),
    burstPrefOn: () => ensureBurstPrefOn(realBurstPrefDeps(platform)),
    sampleLoad: (project, pid, editorT, viaFence) => startHostLoadSampler(project, pid, editorT, platform, viaFence),
  };
  if (platform === 'linux') {
    const { noAppNap: _n, launchFenced: _f, licensingClient: _l, ...linux } = base;
    // Each editor in a systemd scope of its own, out of the daemon's cgroup (machine/linuxScope.ts, w2474).
    const launch = (bin: string, args: string[], cwd: string, env?: Record<string, string>) => {
      const cmd = scoped('unity', path.basename(cwd), bin, args, { platform: 'linux' });
      return base.launch(cmd.bin, cmd.args, cwd, env);
    };
    return {
      ...linux,
      launch,
      // w5631: the editor under `python3 ff-landlock.py <rules> --`, which execs it in the scope (the pid is Unity's own).
      // Its moved home is made and seeded here, outside the fence, and the Burst pref is checked there too: that home's
      // prefs are the ones the editor reads (machine/burstPref.ts).
      launchFenced: async (fence, bin, args, cwd, env) => {
        if (!isLandlockFence(fence)) throw new Error('only a Landlock fence applies on Linux');
        const home = fence.env.HOME;
        if (home) {
          const seed = await seedEditorHomeFenced(home, os.homedir(), undefined, fence.seedFrom);
          if (seed.seeded.length) log(`editor fence: seeded ${seed.seeded.join(', ')} from the person's home before the first fenced start (w5631)`);
          if (seed.refused.length) log(`editor fence: WARNING: left the editor's home as it is where it holds a link or a non-folder: ${seed.refused.join('; ')} (w5631)`);
          if (seed.burst) log(seed.burst);
        }
        // The .NET runtime's IPC folder the rules grant; the agents' spawner makes it too (writeLock.ts).
        const dotnet = fence.args.find((a, i) => (fence.args[i - 1] === '--rw' || fence.args[i - 1] === '--rw-nofollow') && path.posix.basename(a) === DOTNET_DIR);
        if (dotnet) makeDotnetShm(dotnet);
        return launch(LOCK_PYTHON, [FF_LANDLOCK, ...fence.args, '--', bin, ...args], cwd, { ...fence.env, ...env });
      },
      // w5631: a client of this user already up (the Hub's or an editor's) serves a fenced editor; none, and the fenced
      // editor would start one under its moved home, unlicensed (as on macOS, w5630), so it starts unfenced.
      licensingClient: async () => {
        const r = await run('ps', ['-o', 'command=', '-u', String(process.getuid?.() ?? '')], { timeoutMs: 15_000 });
        return linuxLicensingClientRunning(r.stdout) ? undefined : "no Unity licensing client runs for this user (a fenced editor's moved home holds no licence)";
      },
    };
  }
  if (platform !== 'win32') return base;
  const ps = (script: string, timeoutMs: number) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs });
  return {
    ...base,
    procs: async () => {
      noteListing();
      const own = await winProcs()?.ask('procs', parseHelperProcs);
      if (own) return own;
      const r = await ps(WIN_PROCS, 60_000);
      if (r.code !== 0) throw new Error(`listing processes failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
      const procs = parseWinProcs(r.stdout, (line) => (console.warn(line), log(line)));
      // w10912: this PowerShell is always in its own listing, so an empty one is a failure, never "no processes".
      if (!procs.length) throw new Error(`listing processes failed: it named no process: ${r.stderr.trim().slice(0, 200)}`);
      return procs;
    },
    // taskkill without /F asks the program to close (the editor may save and quit); /F ends it at once.
    kill: async (pid, signal) => {
      // w1983: taskkill's own words when it fails (not "not found": already gone), for the leftover watch to say.
      // w5973: run() (execFile), not spawnSync: each call held the daemon's loop for up to 15 s in the reapers.
      const r = await run('taskkill.exe', ['/PID', String(pid), ...(signal === 'SIGKILL' ? ['/F'] : [])], { timeoutMs: 15_000 });
      if (r.code === 0) return;
      const why = `${r.stderr ?? ''} ${r.stdout ?? ''}`.replace(/\s+/g, ' ').trim() || `taskkill exit ${r.code}`;
      return /not found/i.test(why) ? undefined : `taskkill: ${why}`;
    },
    launch: async (bin, args, cwd, env) => {
      // w5297: the editor's temp files in the install folder, not the person's %LOCALAPPDATA%\Temp (Start-Process passes PowerShell's environment on).
      const temp = editorTempEnv(process.env, 'win32');
      if (temp.TEMP) fs.mkdirSync(temp.TEMP, { recursive: true });
      const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', winLaunchScript(bin, args, cwd)], { timeoutMs: 60_000, env: { ...process.env, ...temp, ...env } });
      const pid = Number(r.stdout.trim().split(/\s+/).pop());
      if (r.code !== 0 || !Number.isFinite(pid) || pid <= 0) throw new Error(`could not start ${bin}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
      return pid;
    },
    launchFenced: async (fence, bin, args, cwd, env, opts = {}) => {
      if (!isLowFence(fence)) throw new Error('only a Low fence applies on Windows');
      const temp = editorTempEnv(process.env, 'win32');
      if (temp.TEMP) fs.mkdirSync(temp.TEMP, { recursive: true });
      for (const k of ['APPDATA', 'LOCALAPPDATA', 'UNITY_MCP_STATUS_DIR']) if (fence.env[k]) fs.mkdirSync(fence.env[k], { recursive: true });
      // w5901 (enforce; w5864 logged it warn-only): the launcher and the editor get the minimal environment, unless this
      // sandbox fell back to the daemon's whole one (MacUnity.bootCheck). The log names what is left out, never a value.
      const l = fencedLaunchEnv(process.env, cwd, opts, temp, fence.env, env);
      log(l.line);
      const r = await run(fence.launcher, ['-e', FENCED_LAUNCH_SCRIPT, bin, cwd, JSON.stringify(args)], { timeoutMs: 60_000, env: l.env });
      const pid = Number(r.stdout.trim().split(/\s+/).pop());
      if (r.code !== 0 || !Number.isFinite(pid) || pid <= 0) throw new Error(`could not start ${bin} at Low integrity: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
      return pid;
    },
    bridgeUpSince: (project, since) => bridgeUpSince(project, since),
    mtime: (file) => {
      try {
        return fs.statSync(file).mtimeMs;
      } catch {
        return undefined;
      }
    },
    tail: (file, bytes) => {
      try {
        const fd = fs.openSync(file, 'r');
        try {
          const size = fs.fstatSync(fd).size;
          const buf = Buffer.alloc(Math.min(bytes, size));
          fs.readSync(fd, buf, 0, buf.length, size - buf.length);
          return buf.toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return undefined;
      }
    },
    log,
    noAppNap: undefined,
  };
}

/** `ps -axo pid=,ppid=,pgid=,command=` (w5401: the process group too). */
export function macProcs(stdout: string): Proc[] {
  return stdout
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), cmd: m[4] }));
}

function realDepsMac(): UnityDeps {
  return {
    procs: async () => {
      const r = await run('ps', ['-axwwo', 'pid=,ppid=,pgid=,command='], { timeoutMs: 15_000 });
      // A ps cut off by its time limit still returns the lines it had: part of a list is no list (w10378), as on Windows below.
      if (r.code !== 0) throw new Error(`listing processes failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
      return macProcs(r.stdout);
    },
    kill: (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch (e) {
        // Gone already (ESRCH) says nothing; EPERM is why it still runs (w1983).
        const code = (e as NodeJS.ErrnoException).code;
        if (code && code !== 'ESRCH') return `kill: ${code}`;
      }
    },
    launch: (bin, args, cwd, env) => {
      const child = spawn(bin, args, { cwd, detached: true, stdio: 'ignore', env: { ...process.env, ...env } });
      child.unref();
      if (!child.pid) throw new Error(`could not start ${bin}`);
      return child.pid;
    },
    // w5630: the editor under `sandbox-exec -p <profile>`, which execs it (the pid is Unity's own). Its home is made here,
    // outside the fence, before it starts.
    launchFenced: async (fence, bin, args, cwd, env) => {
      if (!isSeatbeltFence(fence)) throw new Error('only a Seatbelt fence applies on macOS');
      for (const k of ['HOME', 'UNITY_MCP_STATUS_DIR']) if (fence.env[k]) fs.mkdirSync(fence.env[k], { recursive: true });
      try {
        makeDotnetShm(MAC_DOTNET_DIR);
      } catch {
        /* the licensing client's mutex fails if missing and no client is up */
      }
      const child = spawn(SANDBOX_EXEC, ['-p', fence.profile, bin, ...args], { cwd, detached: true, stdio: 'ignore', env: { ...process.env, ...fence.env, ...env } });
      child.unref();
      if (!child.pid) throw new Error(`could not start ${bin} under sandbox-exec`);
      return child.pid;
    },
    licensingClient: async (bin) => {
      const lc = macLicensingClientBin(bin);
      if (!fs.existsSync(lc)) return `no licensing client at ${lc}; the fenced editor starts its own`;
      const r = await run('ps', ['-axo', 'command='], { timeoutMs: 15_000 });
      if (licensingClientRunning(r.stdout, lc)) return undefined;
      const child = spawn(lc, [], { detached: true, stdio: 'ignore', env: process.env });
      child.unref();
      await new Promise((res) => setTimeout(res, 3000)); // its channel is up within a few seconds (measured: up at 5 s)
      return undefined;
    },
    exists: (p) => fs.existsSync(p),
    remove: (p) => fs.rmSync(p, { force: true }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    sceneFilesClean: (dir) => sceneFilesUnchanged(dir),
    move: (from, to) => {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
    },
    noAppNap: async (bin) => {
      // .../Unity.app/Contents/MacOS/Unity -> the app's bundle id (Unity has used com.unity3d.UnityEditor5.x for years).
      const app = bin.replace(/\/Contents\/MacOS\/[^/]+$/, '');
      const id = (await run('defaults', ['read', `${app}/Contents/Info`, 'CFBundleIdentifier'], { timeoutMs: 10_000 })).stdout.trim() || 'com.unity3d.UnityEditor5.x';
      await run('defaults', ['write', id, 'NSAppSleepDisabled', '-bool', 'YES'], { timeoutMs: 10_000 });
    },
  };
}

// ---------------------------------------------------------------- the watch: hangs and crashes, restarted

/** Read off the event loop (w11807: the watch looks every few seconds), or at once, as a test gives it. */
type Maybe<T> = T | Promise<T>;

export interface WatchDeps {
  /** Size and last-write time of the editor log, or undefined when there is none. */
  logStat(): Maybe<{ size: number; mtimeMs: number } | undefined>;
  /** The last few KB of the editor log (crash evidence after the editor is gone). */
  logTail(): Maybe<string>;
  bridge(): Maybe<{ port?: number; reloading?: boolean }>;
  ping(port: number, timeoutMs?: number): Promise<boolean>;
  now(): number;
  /** The main display is asleep (pmset displaysleepnow, the lid, the screensaver's sleep): App Nap then throttles everything. */
  displayAsleep(): Promise<boolean>;
  /**
   * The editor's dialogs, the windows to close (server/watchdog.ts CLOSABLE_WINDOWS) and its main window title
   * (machine/macDialogs.ts on a Mac, scripts/unity-windows.ps1 on Windows); throws the probe's error.
   */
  listDialogs(pid: number): Promise<{ dialogs: Dialog[]; closable?: Dialog[]; mainTitle?: string; windows?: number }>;
  pressButton(pid: number, d: Dialog, button: string): Promise<boolean>;
  /** Close a window listDialogs found closable, as its close button does. Returns whether it closed. */
  closeWindow?(pid: number, d: Dialog): Promise<boolean>;
  /** No *.unity file in the clone has uncommitted changes (git status, read-only). */
  sceneFilesClean(): Promise<boolean>;
  /** The node binary the privacy settings must name. */
  nodePath(): string;
  /** The console session: locked, someone else's, display asleep (macDialogs.sessionState). */
  sessionState(): Promise<SessionState>;
  /** Accessibility really granted (AXIsProcessTrusted); undefined when it cannot be told. */
  axTrusted(): Promise<boolean | undefined>;
  /** The daemon log (each failed look, with the session state and AXIsProcessTrusted, for diagnosis). */
  log?(line: string): void;
  /** The TCC Accessibility entry of the node binary ('on'/'off'/'missing'; undefined: unreadable). */
  tccEntry?(): Promise<'on' | 'off' | 'missing' | undefined>;
  /** Show macOS's own Accessibility prompt on the Mac's screen. */
  axPrompt?(): Promise<void>;
  /** The end of the editor log, at most maxBytes (the Safe Mode prompt check reads back to the start of the boot's refresh). */
  logRead?(maxBytes: number): Maybe<string>;
}

/** What Unity writes to its log when it crashes (macOS: signals and the native crash reporter; Windows: its stack trace dump). */
export const CRASH_MARKERS = /Crash!!!|Received signal SIG(SEGV|BUS|ABRT|ILL|FPE)|Native Crash Reporting|Obtained \d+ stack frames|=+ OUTPUTTING STACK TRACE =+/;

/**
 * How long an editor may sit, log silent, at Unity's "Enter Safe Mode?" prompt before the watch closes it (w1495).
 * The dialog watch presses "Ignore" on its first look (every 30 s), so this is three looks it could not answer.
 */
export const SAFE_MODE_STALL_MS = 90_000;

/**
 * The compile errors of an editor waiting at Unity's "Enter Safe Mode?" prompt, read from its log, or undefined
 * when the log does not show that state (w1495, docs/unity-dialogs.md). At launch Unity runs the boot's refresh
 * ("Application.AssetDatabase Initial Refresh Start"), compiles, and on a compile error ("## Script Compilation
 * Error for:") shows the prompt right after "AssetDatabase: script compilation time:", with nothing after it but
 * the cache summary until someone answers. "Ignore" goes on to load the domain ("Begin MonoManager ReloadAssembly"),
 * "Enter Safe Mode" to "Loading Safe Mode Domain". Measured on 6000.3.19f1, Windows (lothdesktop/slot1, 2026-10-18),
 * and the same ending on macOS (m5/slot2, 2026-10-19, w1501).
 */
export function safeModePromptErrors(log: string): string[] | undefined {
  const start = log.lastIndexOf('Application.AssetDatabase Initial Refresh Start');
  if (start < 0) return undefined;
  const boot = log.slice(start);
  if (/Begin MonoManager ReloadAssembly|Loading Safe Mode Domain/.test(boot)) return undefined;
  const compiled = boot.lastIndexOf('AssetDatabase: script compilation time:');
  if (compiled < 0 || !boot.includes('## Script Compilation Error for:')) return undefined;
  const after = boot.slice(compiled).split(/\r?\n/).slice(1).filter((l) => l.trim());
  if (after.length > 6) return undefined; // it went on: not waiting at the prompt
  return [...new Set(boot.match(/^.*\(\d+,\d+\): error [A-Z]+\d+: .*$/gm) ?? [])].map((l) => l.trim());
}

/** The compile errors for a report: the first few, and how many more the editor log holds. */
export function safeModeErrorList(errors: string[], max = 10): string {
  if (!errors.length) return 'the compile errors in the editor log (## Script Compilation Error)';
  const more = errors.length > max ? `; and ${errors.length - max} more in the editor log` : '';
  return `these compile errors (${errors.length}): ${errors.slice(0, max).join('; ')}${more}`;
}

export const MAC_EDITOR_LOG = path.join(os.homedir(), 'Library', 'Logs', 'Unity', 'Editor.log');

/**
 * An editor's dialogs and windows to close on Windows (scripts/unity-windows.ps1, as the host's watchdog reads them),
 * and its main window title: Unity's own window (UnityContainerWndClass) whose title names Unity.
 */
export async function listWinDialogs(pid: number): Promise<{ dialogs: Dialog[]; closable: Dialog[]; mainTitle?: string; windows: number }> {
  const wins = await listWindows([pid]);
  const main = mainWindow(wins, pid);
  return { dialogs: findDialogs(wins), closable: findClosable(wins), mainTitle: main?.title, windows: wins.length };
}

/** The editor log Unity writes by default: ~/Library/Logs/Unity on a Mac, %LOCALAPPDATA%\Unity\Editor on Windows, ~/.config/unity3d on Linux. */
export function editorLogPath(platform: UnityPlatform, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), 'Unity', 'Editor', 'Editor.log');
  if (platform === 'linux') return path.posix.join(env.XDG_CONFIG_HOME || path.posix.join(home, '.config'), 'unity3d', 'Editor.log');
  return MAC_EDITOR_LOG;
}

/**
 * Watches the editor of a machine's clone every `everyMs` (the daemon starts it): an editor judged hung by
 * editorVerdict (server/unityHang.ts: the bridge silent and the log silent for long, a crash reporter) is
 * restarted; one that vanished is started again only when there is crash evidence (a crash reporter, crash
 * lines at the end of its log), never when someone simply quit it. At most `max` automatic restarts per
 * `windowMinutes`; then it reports once and leaves the editor alone until the window has passed.
 */
export class MacUnityWatch {
  private readonly u: MacUnity;
  private readonly d: WatchDeps;
  private readonly report: (text: string, restarted: boolean) => void;
  private readonly opts: { max: number; windowMinutes: number; hang: HangThresholds };
  private pid = 0;
  private bridgeUp = false;
  private bridgeFailingSince?: number;
  private logSize = -1;
  private logGrewAt = 0;
  private expectedUntil = 0;
  /** The editor told to quit (expectExit): it is never judged hung or restarted while it quits (w1829). */
  private expectedPid = 0;
  private restarts: { at: string }[] = [];
  private gaveUpAt = 0;
  private busy = false;
  /** The watch launched the current editor itself (a restart): only then does a startup stall count. */
  private launchedByUs = false;
  /** Dialogs open at the last look, and what the watch did about each. */
  private open: { d: Dialog; state: 'pressed' | 'blocked' | 'new'; since: number; why?: string }[] = [];
  /** Buttons pressed recently (the rate limits of decide), newest last. */
  private dismissed: { at: string; title: string; button: string }[] = [];
  /** Dialogs already reported, by title and text: once per appearance. */
  private reported = new Set<string>();
  /** The macOS permission the dialog watch lacks (the one-time step), if any. */
  private permission?: string;
  /** Why the dialog watch is paused (the screen is locked, the display asleep), if it is. */
  private paused?: string;
  /** When each kind of notice was last sent: none more than once a day. */
  private readonly noticed = new Map<string, number>();
  /** Failed looks in a row with the screen awake and unlocked: a permission notice needs 3 across 15 minutes. */
  private failStreak?: { first: number; count: number };
  /** A dialog rule asked for a fresh editor (decide's `restart`, e.g. the licensing "Connection Lost" coming back). */
  private dialogRestart?: string;
  /** The watch closed the editor at an unanswered Safe Mode prompt (w1495): when, why, and the compile errors. */
  private safeModeClosed?: { at: number; why: string; errors: string[] };

  constructor(u: MacUnity, report: (text: string, restarted: boolean) => void, deps: Partial<WatchDeps> = {}, opts: Partial<{ max: number; windowMinutes: number; hang: HangThresholds }> = {}) {
    this.u = u;
    this.report = report;
    this.opts = { max: 3, windowMinutes: 30, hang: DEFAULT_HANG, ...opts };
    const log = u.logFile ?? editorLogPath(u.platform);
    // Linux takes the Mac's calls, which find no dialogs off a Mac: there is no dialog watch on Linux yet.
    const mac = u.platform !== 'win32';
    this.d = {
      logStat: () => fs.promises.stat(log).then((s) => ({ size: s.size, mtimeMs: s.mtimeMs }), () => undefined),
      logTail: () => this.d.logRead!(16 * 1024),
      logRead: async (maxBytes) => {
        let fd: fs.promises.FileHandle | undefined;
        try {
          fd = await fs.promises.open(log, 'r');
          const { size } = await fd.stat();
          const n = Math.min(size, maxBytes);
          const buf = Buffer.alloc(n);
          await fd.read(buf, 0, n, size - n);
          return buf.toString('utf8');
        } catch {
          return '';
        } finally {
          await fd?.close().catch(() => {});
        }
      },
      bridge: () => startCheck('notes', 'bridgeInfo', u.repo, mcpStatusDirs()),
      ping: (port, timeoutMs) => bridgePing(port, timeoutMs),
      now: () => Date.now(),
      displayAsleep: async () => {
        if (process.platform !== 'darwin') return false;
        const r = await run('osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("CoreGraphics"); $.CGDisplayIsAsleep($.CGMainDisplayID())'], { timeoutMs: 15_000 });
        return r.code === 0 && /^(true|1)$/.test(r.stdout.trim());
      },
      // The dialog watch reads windows through macOS's System Events on a Mac, scripts/unity-windows.ps1 on Windows.
      listDialogs: (pid) => (mac ? listMacDialogs(pid) : listWinDialogs(pid)),
      pressButton: (pid, d, button) => (mac ? pressMacButton(pid, d, button) : pressButton(pid, d.hwnd, button)),
      closeWindow: (pid, d) => (mac ? closeMacWindow(pid, d) : closeWindow(pid, d.hwnd, d.title)),
      sceneFilesClean: () => sceneFilesUnchanged(u.repo),
      nodePath: () => nodeBinary(),
      sessionState: () => sessionState(),
      axTrusted: () => axTrusted(),
      log: (line) => console.log(new Date().toISOString(), line),
      tccEntry: mac ? () => tccAccessibility(nodeBinary()) : undefined,
      axPrompt: mac ? () => axPrompt() : undefined,
      ...deps,
    };
  }

  /** The editor's pid at the last look (undefined: none running). */
  get editorPid(): number | undefined {
    return this.pid || undefined;
  }

  /** A stop or restart asked for through the tool: the editor going away is not a crash. */
  expectExit(ms = 5 * 60_000) {
    this.expectedUntil = this.d.now() + ms;
    this.expectedPid = this.pid;
  }

  /** Whether this editor was told to quit, asked again after a look's waits (w11807). */
  private toldToQuit(): boolean {
    return this.pid === this.expectedPid && this.d.now() < this.expectedUntil;
  }

  /** One look. Returns what it did (for tests); never throws. */
  async tick(): Promise<'ok' | 'restarted' | 'gave-up' | 'closed' | 'skipped'> {
    if (this.busy) return 'skipped';
    this.busy = true;
    try {
      return await this.look();
    } catch (e) {
      this.report(`Unity watch on this machine failed: ${(e as Error).message}`, false);
      return 'ok';
    } finally {
      this.busy = false;
    }
  }

  private async look(): Promise<'ok' | 'restarted' | 'gave-up' | 'closed'> {
    const now = this.d.now();
    const procs = await this.u.procsNow();
    const eds = this.u.editors(procs);
    const st = await this.d.logStat();
    if (st && st.size !== this.logSize) {
      if (this.logSize >= 0 || !this.logGrewAt) this.logGrewAt = st.mtimeMs;
      this.logSize = st.size;
    }
    if (!eds.length) {
      const had = this.pid;
      this.pid = 0;
      this.bridgeUp = false;
      this.bridgeFailingSince = undefined;
      if (!had || now < this.expectedUntil) return 'ok';
      const evidence = this.u.reporters(procs).length ? 'its crash reporter is open' : CRASH_MARKERS.test(await this.d.logTail()) ? 'its log ends in a crash' : '';
      if (!evidence) return 'ok'; // quit by someone: leave it closed
      if (this.d.now() < this.expectedUntil) return 'ok'; // stopped while its log was read (w11807)
      return this.restart(`the editor crashed (${evidence})`, now);
    }
    const pid = eds[0].pid;
    if (pid !== this.pid) {
      this.pid = pid;
      this.bridgeUp = false;
      this.bridgeFailingSince = undefined;
      this.logGrewAt = Math.max(this.logGrewAt, now);
      this.safeModeClosed = undefined;
    }
    const dialogOpen = await this.dialogs(pid, now);
    // w1829: an editor told to quit (a bench turn's or an idle close's save and quit, a stop) goes quiet as it exits; a
    // restart then would stop it by force and start another, so it is left to quit.
    if (pid === this.expectedPid && now < this.expectedUntil) {
      this.dialogRestart = undefined;
      return 'ok';
    }
    if (this.dialogRestart) {
      const why = this.dialogRestart;
      this.dialogRestart = undefined;
      return this.restart(`the editor keeps showing a dialog: ${why}`, now);
    }
    if (!this.bridgeUp && now - this.logGrewAt >= SAFE_MODE_STALL_MS && (await this.d.logTail()).includes('AssetDatabase: script compilation time:')) {
      const errors = safeModePromptErrors(await (this.d.logRead ? this.d.logRead(16 * 1024 * 1024) : this.d.logTail()));
      if (this.toldToQuit()) return 'ok';
      if (errors) return this.closeAtSafeMode(errors, now);
    }
    const b = await this.d.bridge();
    // A quick ping first; when it fails, one long one (60 s): a throttled or idle editor gets to it, a frozen
    // one does not. With the display asleep a silent bridge proves nothing (App Nap), so its clock restarts.
    let ok = b.port ? await this.d.ping(b.port) : false;
    if (!ok && b.port && this.bridgeUp) ok = await this.d.ping(b.port, 60_000);
    const asleep = !ok && this.bridgeUp ? await this.d.displayAsleep().catch(() => false) : false;
    if (ok) {
      this.bridgeUp = true;
      this.launchedByUs = false;
      this.bridgeFailingSince = undefined;
    } else if (asleep) this.bridgeFailingSince = undefined;
    else if (this.bridgeUp && this.bridgeFailingSince === undefined) this.bridgeFailingSince = now;
    // A silent bridge counts only once it has answered for this editor (an editor running without the bridge,
    // or before it is up, is never judged by it); a startup stall only for an editor the watch launched.
    const v = editorVerdict(
      {
        alive: true,
        crashReporter: this.u.reporters(procs).length > 0,
        phase: this.launchedByUs && !this.bridgeUp ? 'starting' : 'running',
        dialog: dialogOpen,
        bridgeFailingSince: this.bridgeFailingSince,
        reloading: b.reloading,
        logGrewAt: this.logGrewAt,
      },
      now,
      this.opts.hang,
    );
    if (v.kind === 'ok' || this.toldToQuit()) return 'ok';
    return this.restart(`the editor ${v.kind === 'crashed' ? 'crashed' : 'hung'}: ${v.why}`, now);
  }

  /**
   * The dialog watchdog on this Mac (docs/unity-dialogs.md): the same rule table as on the host. A known
   * dialog with a safe answer is pressed; one that needs a person, or an unknown one still there on the next
   * look, is reported once. Returns whether a dialog is open (a dialog is never a hang).
   */
  private async dialogs(pid: number, now: number): Promise<boolean> {
    let seen: { dialogs: Dialog[]; closable?: Dialog[]; mainTitle?: string; windows?: number };
    try {
      seen = await this.d.listDialogs(pid);
      // Only a look that saw the editor's windows proves anything (none: System Events did not know the process).
      if (seen.windows !== 0) {
        if (this.permission) this.notice('restored', now, "Unity dialog watch on this machine can see the editor's windows again.");
        this.permission = this.paused = this.failStreak = undefined;
      }
    } catch (e) {
      await this.cannotSee((e as Error).message, now, "read Unity's dialogs");
      return this.open.length > 0;
    }
    const key = (d: Dialog) => `${d.title}\n${d.text}`;
    const before = new Map(this.open.map((o) => [key(o.d), o]));
    const open: typeof this.open = [];
    // Windows to close (the FMOD Setup Wizard): closed like their title bar's X, unless they keep coming back.
    const closable = seen.closable ?? [];
    for (const d of closable) {
      const k = key(d);
      const prev = before.get(k);
      const v = decideClose(d, this.dismissed, now);
      if ('close' in v && this.d.closeWindow) {
        let closed = false;
        try {
          closed = await this.d.closeWindow(pid, d);
        } catch (e) {
          await this.cannotSee((e as Error).message, now, "close Unity's windows");
        }
        if (closed) {
          this.answered(d, 'Close', now);
          this.reported.delete(k);
          continue;
        }
      }
      const why = 'why' in v ? v.why : 'closing it did not work';
      open.push({ d, state: 'blocked', since: prev?.since ?? now, why });
      if (!this.reported.has(k)) {
        this.reported.add(k);
        const advice = (d as Dialog & { closable?: { advice: string } }).closable?.advice;
        this.report(`Unity on this machine shows "${d.title}" and it was left open: ${why}.${advice ? ` ${advice}` : ''}`, false);
      }
    }
    let sceneFilesClean: boolean | undefined;
    for (const d of seen.dialogs) {
      if (closable.some((c) => c.hwnd === d.hwnd)) continue;
      const k = key(d);
      const prev = before.get(k);
      const a = d.known?.action;
      if (a?.kind === 'dismiss' && a.onlyIf && sceneFilesClean === undefined) sceneFilesClean = await this.d.sceneFilesClean().catch(() => false);
      const v = decide(d, {
        autoDismiss: true,
        recent: this.dismissed,
        nowMs: now,
        // No bridge check of open scenes here: the scene files on disk are the measure (as on the host without one).
        scenesClean: sceneFilesClean,
        sceneFilesClean,
        editorTitle: seen.mainTitle,
      });
      if ('restart' in v) {
        this.dialogRestart = v.why;
        open.push({ d, state: 'blocked', since: prev?.since ?? now, why: v.why });
        continue;
      }
      if ('click' in v) {
        let pressed = false;
        try {
          pressed = await this.d.pressButton(pid, d, v.click);
        } catch (e) {
          await this.cannotSee((e as Error).message, now, "press Unity's buttons");
        }
        if (pressed) {
          this.answered(d, v.click, now);
          this.reported.delete(k);
          open.push({ d, state: 'pressed', since: prev?.since ?? now });
          continue;
        }
      }
      // Unknown dialogs are reported only if still there on the next look (many close by themselves).
      const block = d.known || prev;
      const advice = d.known?.advice ?? ('why' in v ? v.why : undefined);
      // w6412: a Package Manager error with a git package the cache lacks names the package, the cause and the route.
      const gp = d.known?.id === 'package-manager' ? this.u.gitPackagesNow() : undefined;
      const why = gp ? (advice ? `${gp}. ${advice}` : gp) : advice;
      open.push({ d, state: block ? 'blocked' : 'new', since: prev?.since ?? now, why });
      if (block && !this.reported.has(k)) {
        this.reported.add(k);
        this.report(`Unity on this machine is waiting on a dialog: ${describeDialog(d)} [${d.buttons.join(' / ')}]${why ? `. ${why}` : ''}`, false);
      }
    }
    // A dialog that closed may come back later and deserves a new report then.
    for (const k of [...this.reported]) if (!open.some((o) => key(o.d) === k)) this.reported.delete(k);
    this.open = open.filter((o) => o.state !== 'pressed');
    return this.open.length > 0;
  }

  /** A dialog answered, or a window closed, automatically: kept for the rate limits and the status, and logged. */
  private answered(d: Dialog, button: string, now: number) {
    this.dismissed = [...this.dismissed, { at: new Date(now).toISOString(), title: d.title, button }].slice(-40);
    const what = d.buttons.length ? `dismissed "${d.title}" with "${button}"` : `closed "${d.title}"`;
    this.d.log?.(`unity ${(this.u.platform === 'win32' ? path.win32 : path.posix).basename(this.u.repo)}: ${what}`);
  }

  /**
   * System Events failed. A locked screen, another user at the console or a sleeping display make it fail in
   * ways that look like a missing permission, so those pause the watch (one notice); a missing Accessibility
   * permission is reported only when AXIsProcessTrusted agrees. Each notice at most once an hour.
   */
  private async cannotSee(msg: string, now: number, what: string) {
    const session = await this.d.sessionState().catch(() => ({}));
    const away = sessionAway(session);
    const step = away ? undefined : macPermissionProblem(msg, this.d.nodePath());
    const trusted = step ? await this.d.axTrusted().catch(() => undefined) : undefined;
    this.d.log?.(`dialog watch: could not ${what} (${msg.replace(/\s+/g, ' ').slice(0, 160)}); session ${JSON.stringify(session)}; AXIsProcessTrusted ${trusted ?? 'not asked'}`);
    if (away) {
      this.paused = away;
      this.notice('paused', now, `Unity dialog watch on this machine is paused: ${away}. It resumes by itself when someone is back at the screen.`);
      return;
    }
    if (!step || trusted === true) return; // not a permission error, or granted: a passing failure
    // A real, lasting loss only: 3 failed looks in a row across at least 15 minutes, screen awake and unlocked.
    const f = (this.failStreak ??= { first: now, count: 0 });
    f.count++;
    if (f.count < 3 || now - f.first < 15 * 60_000) return;
    // As exact as the TCC entry lets us be, and macOS's own prompt on the screen (both at most once a day).
    const accessibility = /Accessibility access/.test(step);
    const entry = accessibility ? await this.d.tccEntry?.().catch(() => undefined) : undefined;
    const exact = accessibility ? accessibilityStep(this.d.nodePath(), entry) : step;
    this.permission = exact;
    if (this.notice('permission', now, `Unity dialog watch on this machine cannot ${what}: ${exact}${accessibility && this.d.axPrompt ? ' macOS also shows its own Accessibility prompt on the Mac\'s screen now.' : ''}`)) {
      if (accessibility) await this.d.axPrompt?.().catch(() => undefined);
    }
  }

  /** Send a notice, unless the same kind went out within the day. Returns whether it was sent. */
  private notice(kind: string, now: number, text: string): boolean {
    if (now - (this.noticed.get(kind) ?? -Infinity) < 24 * 3_600_000) return false;
    this.noticed.set(kind, now);
    this.report(text, false);
    return true;
  }

  /** Lines for the unity status: dialogs waiting, the permission step, recent automatic answers. */
  describe(): string {
    const now = this.d.now();
    const lines: string[] = [];
    for (const o of this.open) lines.push(`${o.state === 'blocked' ? 'blocked on a dialog' : 'dialog (checking)'}: ${describeDialog(o.d)} [${o.d.buttons.join(' / ')}], for ${Math.round((now - o.since) / 60_000)} min${o.why ? `; ${o.why}` : ''}`);
    const c = this.safeModeClosed;
    if (c) lines.push(`closed at Unity's "Enter Safe Mode?" prompt ${Math.round((now - c.at) / 60_000)} min ago (${c.why}): fix ${safeModeErrorList(c.errors, 5)}, then start it again`);
    if (this.paused) lines.push(`dialog watch paused: ${this.paused}`);
    else if (this.permission) lines.push(`dialog watch off: ${this.permission}`);
    const recent = this.dismissed.filter((x) => now - Date.parse(x.at) < 3_600_000).slice(-5);
    if (recent.length) lines.push(`auto-answered in the last hour: ${recent.map((x) => `"${x.title.slice(0, 60)}" -> ${x.button} (${Math.round((now - Date.parse(x.at)) / 60_000)} min ago)`).join('; ')}`);
    return lines.join('\n');
  }

  /**
   * The editor sits at Unity's "Enter Safe Mode?" prompt and nothing answered it (w1495): the dialog watch is
   * paused (a Mac's locked screen or sleeping display), cannot see windows (no Accessibility permission), does not
   * exist (Linux), or its "Ignore" did not take. Its MCP bridge cannot come up there, so it is closed and its
   * workers get the compile errors instead of an editor that never answers. Not restarted: it would only stop
   * at the same prompt until the code compiles.
   */
  private async closeAtSafeMode(errors: string[], now: number): Promise<'closed'> {
    const shown = this.open.some((o) => /Enter Safe Mode/i.test(o.d.title));
    const why = this.paused
      ? `the dialog watch is paused (${this.paused})`
      : this.permission
        ? `the dialog watch cannot see the editor's windows (${this.permission})`
        : this.u.platform === 'linux'
          ? 'there is no dialog watch on Linux'
          : shown
            ? 'pressing "Ignore" did not close it'
            : 'the dialog watch did not see it';
    this.expectExit();
    let stopped: string;
    try {
      stopped = await this.u.stop({ force: true });
    } catch (e) {
      stopped = `closing it failed: ${(e as Error).message}`;
    }
    this.pid = 0;
    this.bridgeUp = false;
    this.launchedByUs = false;
    this.bridgeFailingSince = undefined;
    this.open = [];
    this.safeModeClosed = { at: now, why, errors };
    this.report(
      `Unity stopped at its "Enter Safe Mode?" prompt: the project does not compile, and nothing answered the prompt within ${SAFE_MODE_STALL_MS / 1000} s (${why}). ` +
        `The watch closed the editor so it does not sit there (${stopped}). Fix ${safeModeErrorList(errors)}, then start the editor again.`,
      false,
    );
    return 'closed';
  }

  private async restart(why: string, now: number): Promise<'restarted' | 'gave-up'> {
    this.restarts = this.restarts.filter((r) => now - Date.parse(r.at) < this.opts.windowMinutes * 60_000);
    if (!restartAllowed(this.restarts, now, this.opts.max, this.opts.windowMinutes)) {
      if (now - this.gaveUpAt > this.opts.windowMinutes * 60_000) {
        this.gaveUpAt = now;
        this.report(`Unity on this machine ${why}, but it was already restarted ${this.opts.max} times in ${this.opts.windowMinutes} min; leaving it for a person (the unity tool still restarts it).`, false);
      }
      return 'gave-up';
    }
    this.restarts.push({ at: new Date(now).toISOString() });
    this.expectExit();
    let text: string;
    try {
      text = await this.u.restart({ force: true });
    } catch (e) {
      this.report(`Unity on this machine ${why}; restarting it failed: ${(e as Error).message}`, false);
      return 'restarted';
    }
    this.pid = 0;
    this.bridgeUp = false;
    this.launchedByUs = true;
    this.bridgeFailingSince = undefined;
    this.logGrewAt = now;
    this.report(`Unity on this machine ${why}; restarted it automatically (${this.restarts.length} in the last ${this.opts.windowMinutes} min). ${text}`, true);
    return 'restarted';
  }
}

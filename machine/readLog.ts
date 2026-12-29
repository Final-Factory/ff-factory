/**
 * The worker read log (w6599; docs/worker-fence.md "The read log"). lothsahn's answer, 2026-11-27: "Keep today's fence and add read
 * logging only": no change to the fences and none to any system drive; the daemon records what workers read outside the work
 * folder and flags it, but blocks nothing; it logs only paths and the reading process, never file contents or credentials.
 *
 * Windows, macOS and Linux. machine/winReadLog.cs runs on Windows' own Kernel-Process and Kernel-File providers;
 * machine/linuxReadLog.py on fanotify and the proc connector (w7025). The helper follows every process below the
 * live agent hosts and reports each file one of them opens (Kernel-File's Create, which a stat or a directory listing also
 * makes, so "read" here means "opened") outside READ_ALLOW_WIN. The daemon writes each to `<appDir>/logs/read-log-<UTC
 * date>.jsonl` and flags it once a day per worker and folder in daemon.log, `read log: ...`.
 *
 * daemon.json `readLog`: "warn" (unset: the default) logs; "off" starts no session and stops one an earlier daemon left behind:
 * the way back with nobody at the machine (`ops_worker machine_update read_log off`, or the installer's --read-log / -ReadLog).
 * A helper that cannot start (no rights, no compiler) logs why, retries hourly and stops nothing else.
 *
 * Enabling the kernel providers takes an elevated token, which the daemon's (its logon task runs at LeastPrivilege) is not:
 * refused on LothDesktop and BEAST for a day (w6989, w6990). lothsahn, 2026-11-29: "Run only the read-log helper elevated, as
 * its own task, from a folder only admins can write". So the installer's admin step (scripts/worker/readLogTask.ts) puts the
 * helper in an admin-only folder and registers the FFFactoryReadLog task, which runs it as SYSTEM with `--serve`: it serves
 * \\.\pipe\ffw-readlog, which only this account may open, and the daemon speaks to it there the lines it would speak to its
 * own child. Without that task (not installed yet) the daemon starts its own child, as before, which an elevated daemon can run.
 *
 * macOS (w7024): machine/macReadLog.c, run as root by the LaunchDaemon com.finalfactory.readlog that the installer's one admin
 * step registers (scripts/worker/readLogDaemon.ts), from /Library/Application Support/FFFactoryReadLog, which only root can
 * write. It serves a Unix socket there to the daemon's uid only (never a sandboxed process, never one below an agent host), and
 * runs /usr/bin/eslogger (Endpoint Security) on fork, exec, exit and open only while the daemon is connected: `readLog: off`
 * (the daemon never connects) leaves no Endpoint Security client running. The lines it speaks are the Windows helper's.
 *
 * Linux (w7025): fanotify's file-system marks take root, so the installer's one sudo step (scripts/worker/readLogUnit.sh)
 * puts the helper in a root-owned folder and enables ffw-readlog.service, which serves LINUX_READ_LOG_SOCKET to the daemon alone
 * (its uid, no no_new_privs, its own unit's cgroup). The daemon speaks the same lines there. There is no own child: an
 * unprivileged daemon cannot mark a file system, so without the unit the read log is off and says so, hourly.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { startPiped, type PipedChild } from '../server/pipedChild.ts';
import { execFileOffThread } from '../server/spawnThread.ts';
import { csHelper } from './csHelper.ts';
import { sessionTokensDir } from './ghApp.ts';
import { LINUX_READ_LOG_SOCKET, LINUX_READ_LOG_UNIT, MAC_READ_LOG_DIR, MAC_READ_LOG_LABEL, MAC_READ_LOG_PLIST, MAC_READ_LOG_SOCKET, MAIN_DAEMON_SERVICE, READ_LOG_PROTOCOL, READ_LOG_SESSION, READ_LOG_TASK, readLogInstance, type ReadLogInstance } from './readLogNames.ts';

export { LINUX_READ_LOG_SOCKET, LINUX_READ_LOG_UNIT, MAC_READ_LOG_DIR, MAC_READ_LOG_LABEL, MAC_READ_LOG_PLIST, MAC_READ_LOG_SOCKET, READ_LOG_PROTOCOL, READ_LOG_SESSION, READ_LOG_TASK, readLogInstance };
export type { ReadLogInstance };

export type ReadLogMode = 'off' | 'warn';

/** daemon.json `readLog`: off, or warn (unset or anything else: warn, the default, which only logs). */
export function readLogModeOf(v: unknown): ReadLogMode {
  return v === 'off' ? 'off' : 'warn';
}

export interface AllowEntry {
  /** The folder (everything at or under it is allowed) or, with `exact`, the one path. */
  path: string;
  exact?: true;
  /** Why workers may read it: every entry carries its reason (lothsahn: "Workers should have to justify allowlists"). */
  why: string;
}

/** lothsahn's verdict on the LothDesktop tally (report r411), 2026-12-01: "Allow r411's (a) list in w6599's fence, nothing more". */
const R411 = 'lothsahn, w6599: "Allow r411\'s (a) list in w6599\'s fence, nothing more"';

/** An environment variable by its name in any case: a copy of Windows' environment keeps whatever case it was given. */
function envOf(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name]) return env[name];
  const k = Object.keys(env).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? env[k] : undefined;
}

/** The daemon's folder (appDir) and the names in it, for its entries (w6599, r411 (a)); absent in tests that need none. */
export interface DaemonFolder {
  dir: string;
  /** The names in it (fs.readdirSync), for its python-* and node* runtimes. */
  names: string[];
}

/**
 * The daemon's own folder, when it is outside the work folder (on LothDesktop D:\work\ffw\daemon beside the V:\ffw dev drive):
 * the runtimes and code its gh shim and the workers' sanctioned daemon reads open, by r411's (a). gh-app (but its bin), hosts,
 * secrets and daemon.json are not here: a read there stays flagged. A run's own gh-app\sessions\<id> is readAllowedFor's.
 */
function daemonEntries(daemon: DaemonFolder | undefined, root: string, p: typeof path.win32): AllowEntry[] {
  if (!daemon) return [];
  const rel = p.relative(root.toLowerCase(), daemon.dir.toLowerCase());
  if (!rel.startsWith('..') && !p.isAbsolute(rel)) return [];
  const out: AllowEntry[] = [{ path: p.join(daemon.dir, 'gh-app', 'bin'), why: `the gh shim's folder, first on every worker's PATH: every command lookup probes it (${R411})` }];
  for (const n of ['src', 'app', 'logs']) out.push({ path: p.join(daemon.dir, n), why: `the daemon's ${n === 'logs' ? 'logs, which workers read by the daemon-read rules' : n === 'src' ? 'code, which workers read by the daemon-read rules and which its runtimes load' : 'app'}, read-only (${R411})` });
  for (const n of [...daemon.names].sort()) {
    if (/^(python-|node)/i.test(n) && !/[\\/]/.test(n)) out.push({ path: p.join(daemon.dir, n), why: `the daemon's own ${n.toLowerCase().startsWith('node') ? 'node' : 'python'} runtime, which its helpers and the gh shim run (${R411})` });
  }
  return out;
}

/**
 * What workers may read outside the work folder without a log line, each with its reason. A new entry is added by a harness PR
 * with its reason, never granted ad hoc. The person's own profile is not here but for r411's (a) list (lothsahn, 2026-12-01:
 * "Allow r411's (a) list in w6599's fence, nothing more"): a read anywhere else in it is what the log is for. Two of that list
 * the helper's folder and exact entries cannot say, PATH folders' program lookups and a run's own gh-app session folder: they
 * are readAllowedFor's, decided in the daemon, so the elevated helper (and its admin-only task) stays as it is.
 */
export function readAllowWin(env: NodeJS.ProcessEnv, root: string, daemon?: DaemonFolder, real: RealDir = realDir): AllowEntry[] {
  const out: AllowEntry[] = [{ path: root, why: 'the work folder: sandboxes, temp folders, tools, the workers\' own home' }];
  const add = (p: string | undefined, why: string, exact?: true) => {
    if (p) out.push({ path: p, why, ...(exact ? { exact } : {}) });
  };
  const w = path.win32;
  add(env.SystemRoot, 'Windows itself: every program loads its DLLs, fonts, locale and certificate stores from here');
  add(env.ProgramFiles, 'installed programs and runtimes workers\' tools load: PowerShell, .NET, the Visual C++ runtime, GPU drivers\' user parts');
  add(env['ProgramFiles(x86)'], 'the 32-bit side of Program Files, for the same reason');
  add(env.ProgramData, 'machine-wide settings programs need: the Unity licence, the keys and certificates TLS uses (lothsahn, w6599 card: "ProgramData stays readable")');
  // r411 (a): the person's profile, only these folders (measured on LothDesktop, 2026-11-29 to 12-01)
  const profile = envOf(env, 'USERPROFILE');
  const local = envOf(env, 'LOCALAPPDATA') ?? (profile ? w.join(profile, 'AppData', 'Local') : undefined);
  if (local) add(w.join(local, 'Unity'), `the Unity editor's per-user caches and licence files (Unity, its Bee cache tool, crash handler and licensing client: about 42,500 opens in r411) (${R411})`);
  if (profile) {
    add(w.join(profile, 'AppData', 'LocalLow', 'Unity'), `the Unity editor's per-user LocalLow cache, for the same reason (${R411})`);
    add(w.join(profile, '.mono'), `the Mono settings the Unity editor reads at start (${R411})`);
    add(w.join(profile, '.terminfo'), `the terminal database bash and sh look up at every start: no secret (${R411})`);
  }
  if (local) {
    for (const n of ['INetCache', 'INetCookies']) add(w.join(local, 'Microsoft', 'Windows', n), `WinINet's ${n} folder, which every WinINet web call opens (PowerShell, MSVC telemetry): the folder, not a file in it (${R411})`, true);
  }
  const users = profile ? w.dirname(profile) : undefined;
  if (users && users.length > 3) {
    add(users, `the folder of the profiles, opened by path resolution of every profile path (the folder, not what is in it) (${R411})`, true);
    add(w.join(users, 'Default'), `Windows' template profile, which PowerShell, .NET and MSBuild read at start: it holds no person's data (${R411})`);
  }
  add(envOf(env, 'PUBLIC') ?? (users && users.length > 3 ? w.join(users, 'Public') : undefined), `the shared Public profile, which PowerShell's module path opens at start (${R411})`);
  // every drive's root, as a path only: PowerShell's file provider opens each drive's root at its start (r411 (a)), and
  // resolving a path opens its drive's root; the folders above the work folder likewise
  for (let c = 65; c <= 90; c++) add(`${String.fromCharCode(c)}:\\`, `a drive's root, opened by path resolution and by PowerShell's start (the folder, not what is in it) (${R411})`, true);
  for (let p = w.dirname(root); p.length > 3 && p !== w.dirname(p); p = w.dirname(p)) {
    add(p, 'a folder above the work folder, opened by path resolution (the folder, not what is in it)', true);
  }
  // r411 (a): the folders on PATH, as paths only (their program lookups are readAllowedFor's)
  // (one inside a folder already on the list, such as the work folder's tools, needs no line of its own)
  const daemonOwn = daemonEntries(daemon, root, w);
  const covered = (d: string) => [...out, ...daemonOwn].some((e) => {
    const a = e.path.toLowerCase().replace(/\\$/, '');
    const x = d.toLowerCase();
    return x === a || (!e.exact && x.startsWith(`${a}\\`));
  });
  for (const d of pathDirsOf(env, w, real)) if (!covered(d)) add(d, `a folder on the workers' PATH, opened by every command lookup (the folder, not what is in it) (${R411})`, true);
  out.push(...daemonOwn);
  return out;
}

/** A folder's real path (links and junctions followed), or undefined when it cannot be read. */
export type RealDir = (dir: string) => string | undefined;

function realDir(dir: string): string | undefined {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return undefined;
  }
}

/**
 * The folders on PATH (Windows: Path, any case), absolute ones only, trailing separators dropped, each followed by its real
 * path when it is a link or junction (w6599, w7410: BEAST's C:\nvm4w\nodejs is nvm's junction to AppData\Local\nvm\v23.7.0,
 * and the helper saw the lookups under the real folder): the same folder, so the same r411 (a) entry.
 */
function pathDirsOf(env: NodeJS.ProcessEnv, p: typeof path.win32, real: RealDir): string[] {
  const out: string[] = [];
  const push = (n: string) => {
    if (!out.some((x) => x.toLowerCase() === n.toLowerCase())) out.push(n);
  };
  for (const d of (envOf(env, 'PATH') ?? '').split(p.delimiter)) {
    const t = d.trim().replace(/^"(.*)"$/, '$1');
    if (!t || !p.isAbsolute(t)) continue;
    const n = t.length > 3 ? t.replace(/[\\/]+$/, '') : t;
    push(n);
    const r = real(n);
    if (r && p.isAbsolute(r)) push(r.length > 3 ? r.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '') : r);
  }
  return out;
}

/** What readAllowedFor needs: the PATH folders, their program extensions, and the gh shim's sessions folder. */
export interface ReadAllowRules {
  /** Windows paths: compared without case, either slash. */
  win: boolean;
  pathDirs: string[];
  /** Lower case, with the dot: Windows' PATHEXT and .lnk (msys probes a symlink's .lnk). */
  execExts: string[];
  /** `<daemon>\gh-app\sessions`, when the daemon's folder is outside the work folder. */
  ghSessions?: string;
}

/** readAllowedFor's rules (w6599, r411 (a)): the PATH lookups on Windows only, where r411 measured them; the gh shim's session
 *  folder on every OS whose daemon folder is outside the work folder. */
export function readAllowRules(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, root: string, daemon?: DaemonFolder, real: RealDir = realDir): ReadAllowRules {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const ghSessions = daemonEntries(daemon, root, p).length ? p.join(daemon!.dir, 'gh-app', 'sessions') : undefined;
  const g = ghSessions ? { ghSessions } : {};
  if (!win) return { win, pathDirs: [], execExts: [], ...g };
  const exts = (envOf(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map((x) => x.trim().toLowerCase()).filter((x) => /^\.[a-z0-9]+$/.test(x));
  return { win, pathDirs: pathDirsOf(env, p, real), execExts: [...new Set([...exts, '.lnk'])], ...g };
}

/**
 * The two r411 (a) entries the helper's folder and exact lines cannot say (lothsahn: "Allow r411's (a) list in w6599's fence,
 * nothing more"), decided in the daemon for a read the helper reported:
 * - "PATH directories (metadata/exec only)": a program lookup in a folder on PATH, `<dir>\<name><ext>` with a PATHEXT extension
 *   or .lnk, and `<dir><ext>` (msys probes the PATH entry's own name). Any other file there (no extension, a deeper path) stays
 *   flagged: a lookup cannot be told from a read by the path alone.
 * - "the gh shim's own gh-app\sessions\<own session id> only": the session's own folder; another session's stays flagged.
 */
export function readAllowedFor(rules: ReadAllowRules, file: string, session: string | undefined): boolean {
  const norm = (x: string) => (rules.win ? x.replace(/\//g, '\\').toLowerCase() : x);
  const sep = rules.win ? '\\' : '/';
  const f = norm(file);
  if (rules.ghSessions && session) {
    const own = sessionTokensDir(rules.ghSessions, session);
    if (own) {
      const o = norm(rules.win ? path.win32.join(rules.ghSessions, session) : path.posix.join(rules.ghSessions, session));
      if (f === o || f.startsWith(`${o}${sep}`)) return true;
    }
  }
  if (rules.win && rules.pathDirs.length) {
    // a bare `<dir>\.exe` (git probes it, w7410) has no extension by extname: its whole name is the extension
    const base = path.win32.basename(f);
    const ext = base.startsWith('.') && rules.execExts.includes(base) ? base : path.win32.extname(f);
    if (!rules.execExts.includes(ext)) return false;
    const parent = path.win32.dirname(f);
    const self = f.slice(0, f.length - ext.length);
    for (const d of rules.pathDirs) {
      const dl = norm(d);
      if (parent === dl || self === dl) return true;
    }
  }
  return false;
}

/**
 * macOS's allowlist (w7024), by the real paths Endpoint Security reports (/etc is /private/etc). Every user's home but the work
 * folder, /Users/Shared, /private/tmp and /private/var/folders (every account's temp folders) are not on it: a read there is
 * what the log is for. /System is listed by its parts, never whole: /System/Volumes/Data is every user's files.
 */
export function readAllowMac(root: string): AllowEntry[] {
  const out: AllowEntry[] = [{ path: root, why: 'the work folder: sandboxes, temp folders, tools, the workers\' own Claude and Codex homes' }];
  const add = (p: string, why: string, exact?: true) => out.push({ path: p, why, ...(exact ? { exact } : {}) });
  add('/System/Library', 'macOS itself: frameworks, fonts, locales, the dyld shared cache');
  add('/System/Applications', 'the apps macOS ships (Terminal, Utilities) and their resources');
  add('/System/Cryptexes', 'the shared cache and Safari\'s parts on the cryptex volumes, which every program maps');
  add('/System/iOSSupport', 'Mac Catalyst frameworks some system tools load');
  add('/System/DriverKit', 'driver frameworks the system loads');
  add('/usr', 'the system\'s programs, libraries, headers and man pages (git, clang, python3, ssh)');
  add('/bin', 'the shells and core programs');
  add('/sbin', 'system programs workers run (ping, ifconfig, mount listings)');
  add('/Library', 'machine-wide settings, fonts, frameworks and the developer tools: the Unity licence, the system keychain\'s certificates TLS uses, Command Line Tools');
  add('/Applications', 'installed apps workers run: Unity, Xcode, Steam\'s tools');
  add('/opt/homebrew', 'Homebrew\'s programs and libraries (node, gh, ffmpeg)');
  add('/usr/local', 'programs installed outside Homebrew\'s prefix');
  add('/dev', 'devices every program opens: /dev/null, /dev/tty, /dev/urandom');
  add('/private/etc', 'system settings every program reads: hosts, resolv.conf, ssl certificates, the zsh and ssh defaults');
  add('/private/var/db/timezone', 'the time zone data');
  add('/private/var/select', 'which shell /bin/sh runs');
  add('/private/var/run', 'resolv.conf and the system daemons\' sockets');
  add('/Volumes', 'mounted volumes by their names, opened by path resolution of mounted disk images (Unity\'s, Xcode\'s)', true);
  // the root, /private and the folders above the work folder, as paths only: resolving a path or listing its parent opens them
  for (const p of ['/', '/private', '/private/var', '/System', '/System/Volumes', '/System/Volumes/Data', '/Users']) add(p, 'a folder opened by path resolution (the folder, not what is in it)', true);
  for (let p = path.posix.dirname(root); p !== '/' && p !== path.posix.dirname(p); p = path.posix.dirname(p)) {
    if (!out.some((e) => e.path === p)) add(p, 'a folder above the work folder, opened by path resolution (the folder, not what is in it)', true);
  }
  return out;
}

/**
 * Linux's allowlist (w7025), each entry with its reason as on Windows. The person's home (but the work folder), /tmp, /run/user
 * (the session bus, the keyring's socket folder) and /dev/shm (other programs' shared memory) are not here: a read there is
 * what the log is for. /proc, /sys and /dev are not watched at all (linuxReadLog.py's SKIP_FS: the kernel's own state).
 */
export function readAllowLinux(root: string): AllowEntry[] {
  const out: AllowEntry[] = [{ path: root, why: 'the work folder: sandboxes, temp folders, tools, the workers\' own home' }];
  const add = (p: string, why: string, exact?: true) => out.push({ path: p, why, ...(exact ? { exact } : {}) });
  add('/usr', 'installed programs, their libraries and shared data: every program loads its libraries, locale, fonts and the CA certificates from here');
  for (const p of ['/bin', '/sbin', '/lib', '/lib64', '/lib32', '/libx32']) add(p, 'the system\'s programs and libraries (on a merged-/usr system links into /usr)');
  add('/etc', 'machine-wide settings every program reads: the loader\'s cache, name service and DNS settings, TLS certificates, account names (no secret: /etc/shadow is root\'s alone)');
  add('/opt', 'installed programs workers\' tools run (Unity Hub, editors, vendor SDKs)');
  add('/snap', 'snap packages\' read-only program images');
  add('/var/lib/snapd/snap', 'the same snap images under their real path');
  add('/run/systemd/resolve', 'the DNS stub\'s resolv.conf, which /etc/resolv.conf links to');
  add('/var/cache/fontconfig', 'the font cache every program that draws text reads');
  add('/', 'the root folder, opened by path resolution (the folder, not what is in it)', true);
  for (let p = path.posix.dirname(root); p !== '/' && p !== path.posix.dirname(p); p = path.posix.dirname(p)) {
    add(p, 'a folder above the work folder, opened by path resolution (the folder, not what is in it)', true);
  }
  return out;
}

/** The allowlist the helper gets on this platform. */
export function readAllowFor(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, root: string, daemon?: DaemonFolder): AllowEntry[] {
  if (platform === 'win32') return readAllowWin(env, root, daemon);
  // the daemon's runtimes, gh shim and code are r411 (a) on every OS (the same harness layout); on macOS and Linux the daemon's
  // folder is inside the work folder on every machine today, so these add nothing there
  return [...(platform === 'darwin' ? readAllowMac(root) : readAllowLinux(root)), ...daemonEntries(daemon, root, path.posix)];
}

/**
 * Why the Linux helper's socket is not to be trusted, or undefined (w7025): node cannot read a unix socket's peer
 * credentials, so the folder stands in. Its folder and every one above it must be root's, written by nobody else, and no
 * link: then only root made the socket in it, and a worker cannot put one of its own there (w7008 F4, the squatter).
 */
export function socketDirProblem(sock: string, lstat: (p: string) => fs.Stats = fs.lstatSync): string | undefined {
  for (let d = path.posix.dirname(sock); ; d = path.posix.dirname(d)) {
    let st: fs.Stats;
    try {
      st = lstat(d);
    } catch (e) {
      return `${d} is not there (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
    }
    if (!st.isDirectory()) return `${d} is not a folder`;
    if (st.uid !== 0) return `${d} is not root's (uid ${st.uid})`;
    if (st.mode & 0o022) return `${d} is writable by others than root`;
    if (d === '/') return undefined;
  }
}

export interface ReadLine {
  root: number;
  /** The host record's start time (Unix ms) the daemon sent with the root, so a reused root pid names no other session. */
  rootAt?: number;
  pid: number;
  image: string;
  path: string;
  /** A worker's orphan's FF_SESSION_ID, read from its environment by the Windows helper (w7351); absent from older helpers. */
  session?: string;
}

/**
 * The reads past the helper's minute cap, one line per root, program and folder (w7351): counted, with one sample path, so a
 * flood (BEAST, 2026-11-30: 57,976 reads in ten minutes) is in the file rather than lost. Windows' helper only, so far.
 */
export interface ReadOver {
  root: number;
  rootAt?: number;
  session?: string;
  image: string;
  dir: string;
  n: number;
  sample: string;
}

/** A session id as FF Factory makes them; anything else a helper passes on names nobody. */
const SESSION_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The helper's environment: the daemon's, without FFREADLOG_TRACE unless a test asks for it (review w6750). */
export function helperEnv(env: NodeJS.ProcessEnv, trace?: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (k.toUpperCase() !== 'FFREADLOG_TRACE') out[k] = v;
  if (trace) out.FFREADLOG_TRACE = trace;
  return out;
}

export interface ReadStat {
  fileEvents: number;
  procEvents: number;
  tracked: number;
  reported: number;
  /** Reads past the minute cap, counted in the minute's over lines (w7351; absent from older helpers). */
  counted?: number;
  dropped: number;
  /** Events dropped because one gone or pending process already held its cap of waiting events (absent from older helpers). */
  overflow?: number;
  lost: number;
}

type HostSeen = { session: string; pid: number; startedAt?: number; sandbox?: string };

export interface ReadLogDeps {
  appDir: string;
  /** The worker root; unset (a daemon without one) logs nothing. */
  root?: string;
  mode: ReadLogMode;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The live agent hosts: their processes' descendants are the workers whose reads are logged. */
  hosts: () => HostSeen[] | Promise<HostSeen[]>;
  log: (line: string) => void;
  now?: () => Date;
  /** Tests: how long the elevated helper has after its hello to say ready (READY_MS). */
  readyMs?: number;
  /** The helper's exe; csHelper by default. */
  helper?: () => string | undefined;
  /** Starts the helper; node's spawn by default. */
  start?: (exe: string, args: string[]) => PipedChild;
  /** Tests only: FFREADLOG_TRACE for the helper (its decisions, and opens by unfollowed pids of paths containing this). The
   *  daemon never sets it, and the helper is started without the variable whatever the daemon's own environment holds. */
  trace?: string;
  /** The ETW session's name, for tests only: a test on the live name would stop a running daemon's session by name (its start
   * stops a session it finds), which may be BEAST's one 4201 (w6990). Default READ_LOG_SESSION. */
  session?: string;
  /** Tries the elevated helper first (`exe --client`, through `start`): the daemon's way; off by default when a test gives
   *  `start`, so its fake child is the helper's own. */
  elevated?: boolean;
  /** w7367: this daemon's service (its LaunchAgent label or systemd unit), which names its helper instance. Default: root.json's
   *  `service` under `root` (what the install named its instance from), else the main daemon's. */
  service?: string;
  /** macOS, tests only: the root helper's socket (default the instance's) and the check that it is root's alone. */
  macSocket?: string;
  macTrust?: (sock: string) => string | undefined;
  /** Linux: the root helper's socket; the instance's by default. */
  socket?: string;
  /** Linux: connects to it; node's net by default. */
  connect?: (sock: string) => net.Socket;
  /** Linux: why the socket's folder is not to be trusted (socketDirProblem by default). */
  socketProblem?: (sock: string) => string | undefined;
}


/** The helper as the daemon speaks to it: its own child, or the `--client` relay to the elevated helper's pipe. */
interface Helper {
  stdin: NodeJS.WritableStream | null;
  on(ev: 'exit', f: (code: number | null) => void): unknown;
  on(ev: 'error', f: (e: Error) => void): unknown;
  /** Ends it (w7351: a helper that never says ready); 'exit' follows. */
  kill(): unknown;
}

/** A day's read-log file over this is not written further that day (the count still goes into the daily line). */
export const READ_LOG_MAX_BYTES = 50 * 1024 * 1024;
/** Days a read-log file is kept. */
export const READ_LOG_KEEP_DAYS = 14;
/** daemon.log lines a day (one per worker and folder); past it, only the count. */
export const READ_LOG_LINES_A_DAY = 300;
/** A host's name is kept this long after it was last live, for the reads of its orphaned tools (they stay followed). */
const NAME_KEEP_MS = 24 * 60 * 60_000;
const RETRY_MS = 60 * 60_000;
const PIPE_RETRY_MS = 60_000;
/** Elevated pipe drops in a row, none of them after a steady run, before the retry backs off to an hour (w7008 L4, w7029). */
const PIPE_DROPS = 3;
/** An elevated helper that ran this long after its `ready` dropped for a reason of its own, and starts the count again. */
const PIPE_STEADY_MS = 10 * 60_000;
/**
 * w7351: a pipe that is there but taken (busy, silent, its client ended before a hello, or all its places served) is tried
 * again this often, not hourly: BEAST's was busy for eleven hours (2026-11-30 17:44Z on: another of its five daemons held
 * it) and an hourly retry hid it behind the fallback's "access denied".
 */
const STUCK_RETRY_MS = 10 * 60_000;
/** w7351: after its hello, the elevated helper says ready within this, or its client is let go and tried again. */
const READY_MS = 60_000;
const STUCK = /stayed busy|did not answer|ended before its hello|serves \d+ clients already/;

/** The folder a path's log line is grouped by: the path's first three parts (`C:\Users\rydin`), the file for a shorter one. */
export function folderOf(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  if (p.startsWith('/')) return `/${parts.slice(0, 3).join('/')}`;
  if (p.startsWith('\\\\')) return `\\\\${parts.slice(0, 3).join('\\')}`;
  return parts.slice(0, 3).join('\\');
}

export class ReadLog {
  private child?: Helper;
  /** The elevated helper's pipe is being tried (so start does not try twice). */
  private trying = false;
  private stopped = false;
  private retry?: NodeJS.Timeout;
  private rootsSent = '';
  private looking = false;
  /** The helper now is the elevated one's pipe. */
  private elevated = false;
  /** Why the elevated helper was not used, the last time. */
  private noPipe?: string;
  /** Elevated pipe drops in a row, each within PIPE_STEADY_MS of its `ready` (or before one). */
  private drops = 0;
  private readyAt = 0;
  /** w11752: when each line a failing socket repeats was last written; emptied by a steady run. */
  private readonly said = new Map<string, number>();
  private firstStat = true;
  private day = '';
  private rules: ReadAllowRules = { win: false, pathDirs: [], execExts: [] };
  private flagged = new Set<string>();
  private lines = 0;
  private unflagged = 0;
  private bytes = 0;
  /** Whether `bytes` is the day file's size yet: it is read on the write chain, after a new day (w9764). */
  private bytesKnown = false;
  /**
   * w9764: the lines are written in order on this chain with fs.promises, never on the event loop: on BEAST's F: Dev Drive one
   * synchronous append held the daemon's event loop 108.6 s (daemon.log stall profile, 2026-12-18).
   */
  private writes: Promise<void> = Promise.resolve();
  /** By `<pid>:<startedAt>`, as the helper names a read's host. */
  private readonly sessions = new Map<string, { session: string; sandbox?: string; seen: number }>();
  private readonly now: () => Date;
  private readonly platform: NodeJS.Platform;

  private readonly d: ReadLogDeps;

  constructor(d: ReadLogDeps) {
    this.d = d;
    this.now = d.now ?? (() => new Date());
    this.platform = d.platform ?? process.platform;
  }

  private inst?: ReadLogInstance;

  /** w7367: the helper instance that serves this daemon (readLogNames.ts); the main one when its service is unknown or has no instance. */
  private get instance(): ReadLogInstance {
    if (!this.inst) {
      const service = this.d.service ?? serviceOfRoot(this.d.root);
      try {
        this.inst = readLogInstance(service ?? MAIN_DAEMON_SERVICE);
      } catch (e) {
        this.d.log(`read log: ${(e as Error).message}; using the main daemon's helper instance, which refuses this daemon`);
        this.inst = readLogInstance(MAIN_DAEMON_SERVICE);
      }
    }
    return this.inst;
  }

  get enabled(): boolean {
    return (this.platform === 'win32' || this.platform === 'darwin' || this.platform === 'linux') && this.d.mode !== 'off' && !!this.d.root;
  }

  /** Starts the helper (warn), or stops a session an earlier daemon left behind (off). Never throws. */
  start(): void {
    if (this.platform === 'darwin') return this.startMac();
    if (this.platform === 'linux') return this.startLinux();
    if (this.platform !== 'win32') return;
    try {
      this.prune();
      const exe = (this.d.helper ?? (() => csHelper(this.d.appDir, path.join(import.meta.dirname, 'winReadLog.cs'), 'ffreadlog', 'read log: the helper', this.d.log)))();
      if (this.d.mode === 'off' || !this.d.root) {
        if (exe) execFileOffThread(exe, [this.ownSession(), 'stop'], { windowsHide: true, timeout: 30_000 }, () => {});
        return;
      }
      // the elevated helper first (w6599): only it may enable the kernel providers for an unelevated daemon
      if (!exe) return this.later('the helper could not be built');
      if (this.d.elevated ?? !this.d.start) return this.tryPipe(exe);
      this.launch(exe);
    } catch (e) {
      this.later(`it failed to start: ${(e as Error).message}`);
    }
  }

  /**
   * macOS: the root helper's socket, used only when it and every folder above it are root's alone (a socket any other account
   * could have made would let that account feed the log or hear it). Off: nothing to stop, the helper runs eslogger only while
   * a daemon is connected.
   */
  private startMac(): void {
    if (this.trying || this.child) return;
    try {
      this.prune();
      if (this.d.mode === 'off' || !this.d.root) return;
      const sock = this.d.macSocket ?? this.instance.macSocket;
      const untrusted = (this.d.macTrust ?? macSocketTrust)(sock);
      if (untrusted) return this.pipeLater(`the root helper is not installed (${untrusted}; an install or update adds it in its administrator prompt)`);
      this.trying = true;
      const conn = net.createConnection(sock);
      let done = false;
      const rl = readline.createInterface({ input: conn });
      rl.on('error', () => undefined);
      const give = (why: string) => {
        if (done) return;
        done = true;
        this.trying = false;
        clearTimeout(timer);
        rl.close();
        conn.destroy();
        this.pipeLater(why);
      };
      const timer = setTimeout(() => give('the root helper did not answer in 10 s'), 10_000);
      timer.unref?.();
      conn.on('error', (e) => give(`the root helper's socket: ${e.message}`));
      conn.on('close', () => give(`the root helper ${this.instance.macLabel} closed the socket before its hello (${MAC_READ_LOG_DIR}/helper.log says why)`));
      rl.once('line', (line) => {
        let m: { event?: string; protocol?: number; why?: string } = {};
        try {
          m = JSON.parse(line);
        } catch {
          // not a hello
        }
        if (m.event === 'refused') return give(`the root helper ${this.instance.macLabel} refused this daemon: ${String(m.why ?? '?').slice(0, 300)}`);
        if (m.event !== 'hello' || m.protocol !== READ_LOG_PROTOCOL) return give(`the root helper ${this.instance.macLabel} speaks protocol ${m.protocol ?? '?'}, this daemon ${READ_LOG_PROTOCOL} (the next install or update refreshes it)`);
        if (done) return;
        done = true;
        this.trying = false;
        clearTimeout(timer);
        conn.removeAllListeners('close');
        conn.removeAllListeners('error');
        if (this.stopped) return void conn.destroy();
        this.elevated = true;
        const helper: Helper = {
          stdin: conn,
          kill: () => conn.destroy(),
          on: (ev: 'exit' | 'error', f: (x: never) => void) => (ev === 'exit' ? conn.on('close', () => (f as (c: number | null) => void)(null)) : conn.on('error', f as (e: Error) => void)),
        };
        this.attach(helper, rl);
      });
    } catch (e) {
      this.trying = false;
      this.pipeLater(`it failed to start: ${(e as Error).message}`);
    }
  }

  /** Linux (w7025): the root helper's socket or nothing; `off` connects to nothing, and the helper then watches nothing. */
  private startLinux(): void {
    if (this.trying || this.child) return;
    try {
      this.prune();
      if (this.d.mode === 'off' || !this.d.root) return;
      const sock = this.d.socket ?? this.instance.linuxSocket;
      const bad = (this.d.socketProblem ?? socketDirProblem)(sock);
      if (bad) return this.pipeLater(`${this.instance.linuxUnit} is not serving (${bad}): an install or update run at a terminal adds it in its sudo step`);
      this.trying = true;
      const conn = (this.d.connect ?? ((p) => net.createConnection(p)))(sock);
      let done = false;
      const fail = (why: string) => {
        if (done) return;
        done = true;
        this.trying = false;
        clearTimeout(timer);
        conn.destroy();
        this.pipeLater(why);
      };
      const timer = setTimeout(() => fail(`${this.instance.linuxUnit} did not answer in 10 s`), 10_000);
      timer.unref?.();
      conn.on('error', (e: NodeJS.ErrnoException) => fail(`${this.instance.linuxUnit} is not serving (${e.code ?? e.message}): an install or update run at a terminal adds it in its sudo step`));
      conn.on('close', () => fail(`${this.instance.linuxUnit} closed before its hello`));
      const rl = readline.createInterface({ input: conn });
      rl.on('error', () => undefined);
      rl.once('line', (line) => {
        let m: { event?: string; protocol?: number; why?: string } = {};
        try {
          m = JSON.parse(line);
        } catch {
          // not a hello
        }
        // w7106 L1: the helper serves one client and refuses the next while it runs; this daemon's own last connection may
        // not have closed yet, or another process of this account may hold it
        if (m.event === 'refused' && m.why === 'busy') return fail(`${this.instance.linuxUnit} is serving another client of this account (if this repeats, a process in this daemon's unit holds the read log; journalctl -u ${this.instance.linuxUnit} names its pid)`);
        if (m.event === 'refused') return fail(`${this.instance.linuxUnit} refused this daemon (its uid, no_new_privs or unit did not match the installed one)`);
        if (m.event !== 'hello' || m.protocol !== READ_LOG_PROTOCOL) return fail(`${this.instance.linuxUnit} speaks protocol ${m.protocol ?? '?'}, this daemon ${READ_LOG_PROTOCOL} (the next install or update at a terminal refreshes it)`);
        if (done) return;
        done = true;
        this.trying = false;
        clearTimeout(timer);
        conn.removeAllListeners('error');
        conn.removeAllListeners('close');
        if (this.stopped) return void conn.destroy();
        this.elevated = true;
        this.attach(socketHelper(conn), rl);
      });
    } catch (e) {
      this.trying = false;
      this.pipeLater(`it failed to start: ${(e as Error).message}`);
    }
  }


  /**
   * w11752 (review w7103): a lost or unopened root helper socket (macOS, Linux) is tried again in a minute with a WARNING,
   * never left off for an hour. The same reason is written once an hour, so a socket that stays broken does not fill the log.
   */
  private pipeLater(why: string): void {
    this.later(why, PIPE_RETRY_MS, true);
  }

  /** Whether `line` was already written this hour; if not, it counts as written now. */
  private saidThisHour(line: string): boolean {
    const now = this.now().getTime();
    const at = this.said.get(line);
    if (at !== undefined && now - at < RETRY_MS) return true;
    this.said.set(line, now);
    return false;
  }

  private later(why: string, ms = RETRY_MS, warn = false): void {
    // w6599: an unelevated daemon's own child is refused the kernel providers; say what would make it run
    const stuck = !this.elevated && !!this.noPipe && STUCK.test(this.noPipe) && ms === RETRY_MS;
    if (stuck) {
      // w7351: the pipe's trouble first: the fallback's own refusal is only what follows from it
      ms = STUCK_RETRY_MS;
      why = `the elevated helper (${READ_LOG_TASK}) is installed but ${this.noPipe}, and the daemon's own helper then failed: ${why}`;
      warn = true;
    }
    const hint = stuck ? ' (a helper from before w7351 serves one daemon of this account at a time, and another daemon on this machine may hold it; the next install or elevated update replaces it)' : !this.elevated && this.noPipe && /access denied/.test(why) ? ` (${this.noPipe}: an install or update adds it in its administrator prompt)` : '';
    const repeat = warn && ms === PIPE_RETRY_MS && this.saidThisHour(why);
    if (!repeat) this.d.log(`${warn ? 'WARNING: ' : ''}read log: off for now, ${why}${hint}; tried again in ${ms === RETRY_MS ? 'an hour' : ms === STUCK_RETRY_MS ? 'ten minutes' : 'a minute'} (warn only: nothing is refused either way)`);
    if (this.stopped) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.start(), ms);
    this.retry.unref?.();
  }

  /**
   * The elevated helper, through `exe --client`, which opens its pipe and relays it only when SYSTEM or Administrators serve
   * it (a squatter of the name is refused, w7008 F4); when there is none (the task not installed or not running), the
   * daemon's own child.
   */
  private tryPipe(exe: string): void {
    if (this.trying) return;
    this.trying = true;
    const name = this.d.session ?? READ_LOG_SESSION;
    let child: PipedChild;
    try {
      child = this.spawnHelper(exe, ['--client', name]);
    } catch (e) {
      this.trying = false;
      return this.ownChild(exe, (e as Error).message);
    }
    let done = false;
    const rl = readline.createInterface({ input: child.stdout! });
    rl.on('error', () => undefined);
    child.stdin?.on('error', () => undefined);
    const give = (why: string) => {
      if (done) return;
      done = true;
      this.trying = false;
      clearTimeout(timer);
      rl.close();
      unhook();
      child.on('error', () => undefined);
      child.kill();
      this.ownChild(exe, why);
    };
    // a server that never says hello (a stuck helper) is let go
    const timer = setTimeout(() => give('the elevated helper did not answer in 10 s'), 10_000);
    timer.unref?.();
    const onError = (e: Error) => give(`its client: ${e.message}`);
    // 'close', not 'exit': its no-pipe line is read before its end is heard
    const onClose = (code: number | null) => give(`the elevated helper's client ended before its hello (exit ${code})`);
    const unhook = () => {
      child.off('error', onError);
      child.off('close', onClose);
    };
    child.on('error', onError);
    child.on('close', onClose);
    rl.once('line', (line) => {
      let m: { event?: string; protocol?: number; why?: string } = {};
      try {
        m = JSON.parse(line);
      } catch {
        // not a hello
      }
      if (m.event === 'no-pipe') return give(String(m.why));
      if (m.event !== 'hello' || m.protocol !== READ_LOG_PROTOCOL) return give(`the elevated helper speaks protocol ${m.protocol ?? '?'}, this daemon ${READ_LOG_PROTOCOL} (the next install or elevated update refreshes it)`);
      if (done) return;
      done = true;
      this.trying = false;
      clearTimeout(timer);
      unhook();
      if (this.stopped) return void child.kill();
      this.elevated = true;
      this.attach(child, rl);
    });
  }

  private spawnHelper(exe: string, args: string[]): PipedChild {
    return (this.d.start ?? ((e, a) => startPiped(e, a, helperEnv(process.env, this.d.trace))))(exe, args);
  }

  /** The daemon's own child: what an elevated daemon (UAC off) can run, and an unelevated one is refused (w6989). */
  private ownChild(exe: string, noPipe: string): void {
    if (this.stopped) return;
    this.noPipe = noPipe;
    this.launch(exe);
  }

  /**
   * The ETW session of the daemon's own child (w7351, review w7362): its own name per daemon (`<name>-own-<its folder's hash>`),
   * so several daemons of one machine (BEAST runs five) never stop each other's by name, and the elevated helper's start, which
   * stops `<name>` and `<name>-<slot>`, never stops it either.
   */
  ownSession(): string {
    return `${this.d.session ?? READ_LOG_SESSION}-own-${createHash('sha256').update(path.resolve(this.d.appDir).toLowerCase()).digest('hex').slice(0, 8)}`;
  }

  private launch(exe: string): void {
    const child = this.spawnHelper(exe, [this.ownSession()]);
    this.elevated = false;
    this.attach(child, readline.createInterface({ input: child.stdout! }));
  }

  private attach(child: Helper, rl: readline.Interface): void {
    this.child = child;
    rl.on('error', () => undefined);
    this.rootsSent = '';
    this.firstStat = true;
    let error: string | undefined;
    child.stdin?.on('error', () => undefined);
    child.on('error', (e) => (error = e.message));
    // r411 (a): the daemon's own folder, with its runtimes' names as they are now (an update restarts the daemon and this)
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.d.appDir);
    } catch {
      // no folder yet: no runtimes to allow
    }
    const daemon = { dir: this.d.appDir, names };
    const env = this.d.env ?? process.env;
    const allow = readAllowFor(this.platform, env, this.d.root!, daemon);
    this.rules = readAllowRules(this.platform, env, this.d.root!, daemon);
    for (const a of allow) child.stdin?.write(`${a.exact ? 'exact' : 'allow'} ${a.path}\n`);
    // w6715: an orphaned Low process counts as a worker's only when it runs a program from here or carries FF_SESSION_ID
    child.stdin?.write(`work ${this.d.root}\n`);
    // w7351: a helper that said hello but never ready (its child stuck starting its trace) is let go and tried again
    const ready = this.elevated
      ? setTimeout(() => {
          if (this.child !== child || this.readyAt || this.stopped) return;
          error = `${this.platform === 'darwin' || this.platform === 'linux' ? 'the root helper' : 'the elevated helper'} said hello but not ready in ${(this.d.readyMs ?? READY_MS) / 1000} s`;
          child.kill();
        }, this.d.readyMs ?? READY_MS)
      : undefined;
    ready?.unref?.();
    void this.tick().catch(() => undefined); // the next look says it again
    rl.on('line', (line) => {
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.event === 'ready') this.readyAt = this.now().getTime();
      // w7029: a fallback says why, or a test (and a person) cannot tell what kept the elevated helper out
      if (m.event === 'ready' && !(this.drops >= PIPE_DROPS && this.saidThisHour('running'))) this.d.log(`read log: running${this.elevated ? (this.platform === 'darwin' ? ` (the root helper, ${this.instance.macLabel})` : this.platform === 'linux' ? ` (the root helper, ${this.instance.linuxUnit})` : ` (the elevated helper, ${READ_LOG_TASK})`) : this.noPipe ? ` (its own helper: ${this.noPipe})` : ''} (warn only: it records what workers open outside ${this.d.root} and refuses nothing)`);
      else if (m.event === 'error') error = String(m.why);
      else if (m.event === 'read') this.onRead(m as unknown as ReadLine);
      else if (m.event === 'over') this.onOver(m as unknown as ReadOver);
      else if (m.event === 'stat') this.onStat(m as unknown as ReadStat);
      else if (m.event === 'trace') this.d.log(`read log trace: ${String(m.msg)}`);
      else if (m.event === 'root-refused') this.d.log(`read log: agent host ${String(m.root)} not followed: ${String(m.why)}`);
    });
    child.on('exit', (code) => {
      clearTimeout(ready);
      if (this.child === child) this.child = undefined;
      if (this.stopped) return;
      // the elevated helper's pipe dropped (its task restarted, a new helper installed): tried again in a minute, not an hour,
      // unless it keeps dropping before it is ready (w7008 L4: a helper that fails at once is not retried every minute)
      if (this.readyAt && this.now().getTime() - this.readyAt >= PIPE_STEADY_MS) {
        this.drops = 0;
        this.said.clear();
      }
      const ran = this.readyAt > 0;
      this.readyAt = 0;
      const soon = this.elevated && ++this.drops < PIPE_DROPS;
      if (this.elevated && this.platform !== 'win32') {
        // w7106 L1: on Linux the helper ends a client only when it stops or restarts (it never hands the socket to another)
        const closed = this.platform === 'linux' ? `${this.instance.linuxUnit} closed its socket${ran ? ` while it ran (the unit stopped or restarted; journalctl -u ${this.instance.linuxUnit} says why)` : ''}` : 'the elevated helper closed its pipe';
        return this.pipeLater(error ?? closed);
      }
      this.later(error ?? (this.elevated ? `the elevated helper closed its pipe${soon ? '' : ` ${this.drops} times in a row within ten minutes of starting`}` : `its helper ended (exit ${code})`), soon ? PIPE_RETRY_MS : RETRY_MS);
    });
  }

  /** Sends the live hosts to the helper when they changed; the daemon calls it every few seconds. */
  async tick(): Promise<void> {
    // w11816: the hosts' records are read off the event loop, one look at a time however long the disk takes
    if (this.looking || !this.child?.stdin || this.stopped) return;
    this.looking = true;
    let seen: HostSeen[];
    try {
      seen = await this.d.hosts();
    } finally {
      this.looking = false;
    }
    const child = this.child; // the helper as it is now: one started during the look is sent this list
    if (!child?.stdin || this.stopped) return;
    // w6728: a host without a start time is not sent: the helper takes a pid only for the process that started with its host
    const hosts = seen.filter((h) => h.pid > 0 && h.startedAt);
    const now = this.now().getTime();
    for (const h of hosts) this.sessions.set(`${h.pid}:${h.startedAt}`, { session: h.session, ...(h.sandbox ? { sandbox: h.sandbox } : {}), seen: now });
    // a host gone keeps its name a day: its orphaned tools stay followed, each by its own creation time
    for (const [k, s] of this.sessions) if (now - s.seen > NAME_KEEP_MS) this.sessions.delete(k);
    const roots = hosts.map((h) => `${h.pid}:${h.startedAt}`).sort().join(' ');
    if (roots === this.rootsSent) return;
    this.rootsSent = roots;
    child.stdin.write(`roots ${roots}\n`);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    // its stdin closed, the helper stops its session and exits
    this.child?.stdin?.end();
  }

  private file(t: Date): string {
    return path.join(this.d.appDir, 'logs', `read-log-${t.toISOString().slice(0, 10)}.jsonl`);
  }

  private onRead(r: ReadLine): void {
    const t = this.now();
    this.rollDay(t);
    const who = this.whose(r);
    // r411 (a) entries the helper cannot say: a PATH folder's program lookup, a run's own gh-app session folder
    if (readAllowedFor(this.rules, r.path, who?.session)) return;
    this.append(t, JSON.stringify({ t: t.toISOString(), session: who?.session ?? null, ...(who?.sandbox ? { sandbox: who.sandbox } : {}), pid: r.pid, image: r.image, path: r.path }));
    this.flag(r, who);
  }

  private rollDay(t: Date): void {
    const day = t.toISOString().slice(0, 10);
    if (day !== this.day) {
      if (this.day && this.unflagged) this.d.log(`read log: ${this.unflagged} more reads outside the work folder on ${this.day}, past ${READ_LOG_LINES_A_DAY} lines (in ${this.file(new Date(`${this.day}T00:00:00Z`))})`);
      this.day = day;
      this.flagged.clear();
      this.lines = 0;
      this.unflagged = 0;
      this.bytes = 0;
      this.bytesKnown = false;
    }
  }

  private flag(r: ReadLine, who: { session: string; sandbox?: string } | undefined): void {
    const folder = folderOf(r.path);
    const key = `${who?.session ?? r.root}|${folder.toLowerCase()}`;
    if (this.flagged.has(key)) return;
    // past the day's lines only the count goes on, and the set stops growing (w6728 N3): a read counted twice is fine
    if (this.lines >= READ_LOG_LINES_A_DAY) {
      this.unflagged++;
      return;
    }
    this.flagged.add(key);
    this.lines++;
    // root 0: a Low process found at the helper's start with no living parent (a tool whose shell exited)
    // (on Linux: one of the daemon's account in an agent's scope, ffw-agent-*.scope)
    const orphan = this.platform === 'darwin' ? 'an orphaned worker process' : this.platform === 'linux' ? 'a worker process in an agent scope' : 'a Low worker process';
    const name = who ? `${who.session}${who.sandbox ? ` (${who.sandbox})` : ''}` : r.root === 0 ? orphan : `agent host ${r.root}`;
    this.d.log(`read log: ${name}: ${(this.platform === 'win32' ? path.win32 : path.posix).basename(r.image) || `pid ${r.pid}`} read ${r.path}, outside the work folder and not on the allowlist (warn only: nothing was refused)`);
  }

  /**
   * Whose a read is: its host's session, or (w7351) a worker's orphan's own FF_SESSION_ID, with the sandbox of the host that
   * session had, when the daemon still knows it.
   */
  private whose(r: { root: number; rootAt?: number; session?: string }): { session: string; sandbox?: string } | undefined {
    const who = this.sessions.get(`${r.root}:${r.rootAt}`);
    if (who) return who;
    if (r.root !== 0 || typeof r.session !== 'string' || !SESSION_ID.test(r.session)) return undefined;
    for (const s of this.sessions.values()) if (s.session === r.session) return { session: s.session, ...(s.sandbox ? { sandbox: s.sandbox } : {}) };
    return { session: r.session };
  }

  private append(t: Date, entry: string): void {
    const file = this.file(t);
    this.writes = this.writes.then(async () => {
      if (!this.bytesKnown) {
        this.bytesKnown = true;
        try {
          this.bytes = (await fs.promises.stat(file)).size;
        } catch {
          this.bytes = 0;
        }
      }
      if (this.bytes >= READ_LOG_MAX_BYTES) return;
      try {
        // the logs folder only, never the app folder above it: a line still on the chain after the folder was removed
        // (a test's clean-up) must not make it again
        await fs.promises.mkdir(path.dirname(file)).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== 'EEXIST') throw e;
        });
        await fs.promises.appendFile(file, `${entry}\n`);
        this.bytes += entry.length + 1;
      } catch {
        // a full disk or a locked file: the line is lost, the daemon goes on
      }
    });
  }

  /** The lines appended so far, written (tests; w9764). */
  flushed(): Promise<void> {
    return this.writes;
  }

  /** w7351: the reads past the helper's minute cap, counted by folder, go to the file (not to daemon.log: the stat line says how many). */
  private onOver(o: ReadOver): void {
    const t = this.now();
    this.rollDay(t);
    const who = this.whose(o);
    this.append(t, JSON.stringify({ t: t.toISOString(), session: who?.session ?? null, ...(who?.sandbox ? { sandbox: who.sandbox } : {}), image: o.image, over: { dir: o.dir, n: o.n, sample: o.sample } }));
  }

  private onStat(s: ReadStat): void {
    if (this.firstStat) {
      this.firstStat = false;
      const source = this.platform === 'darwin' ? 'eslogger' : this.platform === 'linux' ? 'fanotify' : 'Kernel-File';
      if (!(this.drops >= PIPE_DROPS && this.saidThisHour('first minute'))) this.d.log(`read log: its first minute saw ${s.fileEvents} file opens on the machine and ${s.procEvents} process events, followed ${s.tracked} worker processes, reported ${s.reported}${s.fileEvents === 0 ? `. WARNING: no file opens at all: the session runs but ${source} gives it nothing` : ''}`);
    }
    const overflow = s.overflow ?? 0;
    const lostBy = this.platform === 'darwin' ? 'Endpoint Security' : this.platform === 'linux' ? 'the kernel (fanotify or proc connector overflows)' : 'ETW';
    if (s.counted) this.d.log(`read log: ${s.counted} reads past the helper's minute cap, counted by folder in ${this.file(this.now())} ("over" lines)`);
    if (s.dropped || s.lost || overflow) this.d.log(`read log: ${s.dropped} reads over the helper's cap${s.counted === undefined ? '' : ' (past its folders a minute)'}, ${overflow} events over a process's waiting cap and ${s.lost} events ${lostBy} lost in the last minute (not in the file)`);
  }

  /** Read-log files older than READ_LOG_KEEP_DAYS go. */
  private prune(): void {
    const dir = path.join(this.d.appDir, 'logs');
    const cutoff = new Date(this.now().getTime() - READ_LOG_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const m = /^read-log-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n);
      if (m && m[1]! < cutoff) fs.rmSync(path.join(dir, n), { force: true });
    }
  }
}

/** Why the root helper's socket is not to be trusted, or undefined: it and every folder above it must be root's, no link, and
 *  writable by nobody else, so no other account can have put it there. */
export function macSocketTrust(sock: string): string | undefined {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(sock);
  } catch {
    return `no socket at ${sock}`;
  }
  if (!st.isSocket() || st.uid !== 0) return `${sock} is not root's socket`;
  for (let p = path.posix.dirname(sock); ; p = path.posix.dirname(p)) {
    let d: fs.Stats;
    try {
      d = fs.lstatSync(p);
    } catch {
      return `${p} is missing`;
    }
    if (!d.isDirectory() || d.isSymbolicLink() || d.uid !== 0 || d.mode & 0o022) return `${p} is not root's alone`;
    if (p === '/') return undefined;
  }
}

/** The root helper's socket as the daemon's Helper: its writes go to the socket, its end is the socket's close. */
function socketHelper(conn: net.Socket): Helper {
  return {
    stdin: conn,
    kill: () => conn.destroy(),
    on(ev: 'exit' | 'error', f: (x: never) => void) {
      if (ev === 'exit') conn.on('close', () => (f as (c: number | null) => void)(null));
      else conn.on('error', f as (e: Error) => void);
      return this;
    },
  } as Helper;
}

/**
 * w7367: the service (LaunchAgent label or systemd unit) this daemon runs as, from the worker install's root.json `service`:
 * the value the installer named this daemon's helper instance from, so the two agree. Undefined when there is no root.json.
 */
export function serviceOfRoot(root: string | undefined, read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): string | undefined {
  if (!root) return undefined;
  try {
    const v = (JSON.parse(read(path.join(root, 'root.json'))) as { service?: unknown }).service;
    return typeof v === 'string' && v ? v : undefined;
  } catch {
    return undefined;
  }
}

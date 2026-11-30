// w7115: every ffu CI runner starts at logon through one standard start file. It lives in the machine's host folder, where
// the daemon's own folder really is, off any drive that attaches after boot (hostFolderOf): LothDesktop D:\work\ffw (root
// V:\ffw is a Dev Drive a startup task attaches about 30 s after boot), BEAST C:\ffw-anchor (F:\ffw\daemon is a junction
// there: F: is a Dev Drive the same task remounts, docs/worker-root.md 2.2), a macOS or Linux root itself. A start file on
// the late drive would be missing when the logon entry runs. The file waits for the runner's own start script to appear (up to 10 minutes) and then starts it.
//
// This is the warn-only stage. The daemon writes the standard file (same bytes on every machine of an OS, no machine path
// inside; an edit is put back) and says once, per runner, what its logon start entry runs. It never writes a runner's start
// entry: no Startup .cmd, plist or unit. The enforce stage is a later pull request.
import path from 'node:path';
import { namesRoot } from './runnerMove.ts';
import type { PlacePlatform, PlacedRunner } from './runnerPlace.ts';

export type StartMode = 'warn' | 'off';

/** daemon.json runnerStart: "off" as written, anything else (unset, unknown, unreadable) "warn". */
export function runnerStartMode(v: unknown): StartMode {
  return v === 'off' ? 'off' : 'warn';
}

/**
 * The host folder: where the daemon's folder is kept off a drive that attaches after boot.
 * - a root on its own Dev Drive: the install record's devDrive.host (<root>/root.json, scripts/worker/worker.ts anchorOf, w1070);
 * - a root whose daemon folder is a junction out of it (BEAST: F:\ffw\daemon into C:\ffw-anchor, docs/worker-root.md 2.2): the
 *   parent of the junction's target, the anchor root.json lists as outside the root;
 * - any other root: the root itself.
 * Undefined when root.json cannot be read (a drive not yet attached): nothing is written then. `daemonReal` is the real path of
 * <root>/daemon (fs.realpathSync), undefined when it cannot be resolved.
 */
export function hostFolderOf(root: string, manifest: unknown, daemonReal: string | undefined, platform: PlacePlatform): string | undefined {
  if (!manifest || typeof manifest !== 'object') return undefined;
  const d = (manifest as { devDrive?: { rootOnDrive?: unknown; host?: unknown } }).devDrive;
  if (d?.rootOnDrive && typeof d.host === 'string' && d.host) return d.host;
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (daemonReal) {
    const parent = p.dirname(p.resolve(daemonReal));
    const same = platform === 'win32' ? parent.toLowerCase() === p.resolve(root).toLowerCase() : parent === p.resolve(root);
    if (!same) return parent;
  }
  return root;
}

/** The standard start file in the host folder (scripts/worker/driveRoot.ts HOST_FILES lists runner-start). */
export function startFileOf(host: string, platform: PlacePlatform): string {
  if (platform === 'win32') return path.win32.join(host, 'runner-start', 'start-runner.cmd');
  return path.posix.join(host, 'runner-start', 'start-runner.sh');
}

/** 120 tries of 5 s: the wait for the runner's start script. */
const TRIES = 120;

// The pause is a ping: the console-less start at logon has no stdin for the system's wait command, which fails there.
const WIN_TEXT = [
  '@echo off',
  // the wait's counter stays out of the runner's environment and its jobs' (a review saw tries in run.cmd): setlocal, and
  // cleared before start, which hands the runner this batch's environment as it is then (measured: tries=[0] without it)
  'setlocal',
  'rem FF Factory (w7115): the one start file for every ffu CI runner on this machine. The daemon writes it; an edit is put back.',
  'rem %1 is the runner folder. Waits up to 10 minutes for its run.cmd (a Dev Drive can attach after logon), then starts it.',
  'if "%~1"=="" exit /b 2',
  'set /a tries=0',
  ':wait',
  'if exist "%~1\\run.cmd" goto go',
  `if %tries% geq ${TRIES} exit /b 3`,
  'set /a tries+=1',
  'ping -n 6 127.0.0.1 >nul',
  'goto wait',
  ':go',
  'set "tries="',
  'start "" /d "%~1" conhost.exe --headless cmd.exe /c "%~1\\run.cmd"',
  // start leaves the error level a failed ping set (a review measured 1 after a wait)
  'exit /b 0',
  '',
].join('\r\n');

const POSIX_TEXT = [
  '#!/bin/sh',
  '# FF Factory (w7115): the one start file for every ffu CI runner on this machine. The daemon writes it; an edit is put back.',
  '# $1 is the runner folder, $2 its script (macOS runsvc.sh, which svc.sh\'s plist runs; Linux run.sh, the default).',
  '# Waits up to 10 minutes for the script (a drive can attach after logon), then replaces itself with it.',
  '[ -n "$1" ] || exit 2',
  'script=${2:-run.sh}',
  'tries=0',
  'while [ ! -x "$1/$script" ]; do',
  `  [ "$tries" -ge ${TRIES} ] && exit 3`,
  '  tries=$((tries + 1))',
  '  sleep 5',
  'done',
  'cd "$1" && exec "./$script"',
  '',
].join('\n');

/** The standard file's content: the same bytes on every machine of that OS. */
export function startFileText(platform: PlacePlatform): string {
  return platform === 'win32' ? WIN_TEXT : POSIX_TEXT;
}

/** What a runner's logon start entry should run (said in the log now, written by the enforce stage later). */
export function pointerText(platform: PlacePlatform, startFile: string, runnerRoot: string): string {
  // `call`: conhost re-splits the line it is given, so cmd /c ""a" "b"" lost a path with a space (measured in review)
  if (platform === 'win32') return `@start "" /min conhost.exe --headless cmd.exe /c call "${startFile}" "${runnerRoot}"\r\n`;
  return `${startFile} ${runnerRoot} ${platform === 'darwin' ? 'runsvc.sh' : 'run.sh'}`;
}

export interface StartIo {
  read(p: string): string | undefined;
  write(p: string, text: string): void;
  mkdir(p: string): void;
  rename(from: string, to: string): void;
  /** Removes a leftover <file>.tmp after a failed write or rename; an error of its own is ignored. */
  remove?(p: string): void;
  /** POSIX only: makes the file 0755. */
  chmod?(p: string): void;
  /** POSIX only: whether the file has its execute bit; a file with the right bytes but no bit gets chmod again. */
  executable?(p: string): boolean;
}

export type EnsureResult = 'same' | 'written' | `failed: ${string}`;

/** Writes the standard file when it is missing or differs (converging an edit), through <file>.tmp and a rename. Never throws. */
export function ensureStartFile(host: string, platform: PlacePlatform, io: StartIo): EnsureResult {
  try {
    const file = startFileOf(host, platform);
    const want = startFileText(platform);
    if (io.read(file) === want) {
      if (platform === 'win32' || !io.executable || io.executable(file)) return 'same';
      io.chmod?.(file);
      return 'written';
    }
    const p = platform === 'win32' ? path.win32 : path.posix;
    io.mkdir(p.dirname(file));
    const tmp = `${file}.tmp`;
    try {
      io.write(tmp, want);
      if (platform !== 'win32') io.chmod?.(tmp);
      io.rename(tmp, file);
    } catch (e) {
      try {
        io.remove?.(tmp);
      } catch {
        // the write's own error is the one said
      }
      throw e;
    }
    return 'written';
  } catch (e) {
    return `failed: ${(e as Error).message}`;
  }
}

export type StartClass = 'standard' | 'direct' | 'none' | 'many';

/** More than one Windows Startup .cmd names the runner folder. */
export interface ManyEntries {
  many: number;
}
export type StartEntry = string | undefined | ManyEntries;

/** Whether a logon start entry runs through the standard file (names it), runs a runner directly, there is none, or several. */
export function classifyStart(platform: PlacePlatform, entry: StartEntry, startFile: string): StartClass {
  if (entry === undefined) return 'none';
  if (typeof entry !== 'string') return 'many';
  return namesRoot(entry, startFile, platform) ? 'standard' : 'direct';
}

export interface StartupIo {
  list(dir: string): string[];
  read(p: string): string | undefined;
}

/**
 * Windows: the text of the one *.cmd in the user's Startup folder that names the runner folder as a whole path; undefined when
 * none does, { many } when more than one does (runnerMove.ts's swap asks for exactly one too). Reads only.
 */
export function startupEntryText(root: string, startupDir: string, io: StartupIo): StartEntry {
  const hits: string[] = [];
  for (const name of io.list(startupDir).filter((n) => /\.cmd$/i.test(n)).sort()) {
    const text = io.read(path.win32.join(startupDir, name));
    if (text !== undefined && namesRoot(text, root, 'win32')) hits.push(text);
  }
  if (hits.length > 1) return { many: hits.length };
  return hits[0];
}

export interface RunnerStartDeps {
  platform: PlacePlatform;
  /** The host folder, read at every look (hostFolderOf); undefined: nothing is done this look. */
  host(): Promise<string | undefined> | string | undefined;
  /** Whether this install owns the runner and it is an ffu runner (runnerOwner.ts, runnerPlace.ts isFfuRunner); others are left alone. */
  owned(r: PlacedRunner): boolean;
  /** The runners on this machine, as RunnerPlace gets them. */
  runners(): Promise<PlacedRunner[]>;
  /** The text of the runner's logon start entry (Windows: its Startup .cmd; else its unit or plist), undefined when none. */
  entry(r: PlacedRunner): StartEntry;
  io: StartIo;
  log(text: string): void;
  /** daemon.json runnerStart, read at every look. */
  mode(): StartMode;
}

/** Writes the standard start file and says once per change what each runner's logon start runs. Changes no runner's start. */
export class RunnerStart {
  private readonly d: RunnerStartDeps;
  private ticking = false;
  private outcome: string | undefined;
  private classes = new Map<string, StartClass>();
  private errorSaid: string | undefined;

  constructor(d: RunnerStartDeps) {
    this.d = d;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.step();
    } catch (e) {
      const msg = (e as Error).message;
      if (this.errorSaid !== msg) {
        this.errorSaid = msg;
        this.d.log(`runner start: could not look: ${msg} (w7115)`);
      }
    } finally {
      this.ticking = false;
    }
  }

  private async step() {
    const { platform } = this.d;
    if (this.d.mode() === 'off') return;
    const host = await this.d.host();
    if (!host) return;
    const runners = (await this.d.runners()).filter((r) => this.d.owned(r));
    // a machine with no ffu runner of this install gets no file
    if (!runners.length) return;
    const file = startFileOf(host, platform);
    const out = ensureStartFile(host, platform, this.d.io);
    // every write is said (a write happens only when the file was missing or differed); a failure once per message
    if (out === 'written') this.d.log(`runner start: wrote the standard start file ${file} (w7115)`);
    if (out !== this.outcome) {
      this.outcome = out;
      if (out !== 'written' && out !== 'same') this.d.log(`runner start: could not write the standard start file ${file}: ${out.slice('failed: '.length)} (w7115)`);
    }
    for (const r of runners) {
      const entry = this.d.entry(r);
      const cls = classifyStart(platform, entry, file);
      const key = platform === 'win32' ? r.root.toLowerCase() : r.root;
      if (this.classes.get(key) === cls) continue;
      this.classes.set(key, cls);
      const who = `${r.name} (${r.root})`;
      if (cls === 'direct') this.d.log(`runner start: ${who}: its logon start runs it directly, not through ${file}; the standard entry would be: ${pointerText(platform, file, r.root).trimEnd()} (w7115, warn: nothing changed)`);
      else if (cls === 'none') this.d.log(`runner start: ${who}: no logon start entry found (w7115, warn: nothing changed)`);
      else if (cls === 'many') this.d.log(`runner start: ${who}: ${(entry as ManyEntries).many} Startup files start it, not one (w7115, warn: nothing changed)`);
      else this.d.log(`runner start: ${who}: starts through the standard file (w7115)`);
    }
  }
}

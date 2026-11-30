// w7115: every ffu CI runner starts at logon through one standard start file. It lives in the machine's host folder, the
// parent of the daemon's own folder (path.dirname(appDir): LothDesktop D:\work\ffw, BEAST F:\ffw), never inside the worker
// root: on LothDesktop the root V:\ffw is a Dev Drive a startup task attaches about 30 s after boot, so it can be missing
// when the logon entry runs. The file waits for the runner's own start script to appear (up to 10 minutes) and then starts it.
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

/** The standard start file, in the host folder beside the daemon's own folder. */
export function startFileOf(appDir: string, platform: PlacePlatform): string {
  if (platform === 'win32') return path.win32.join(path.win32.dirname(appDir), 'runner-start', 'start-runner.cmd');
  return path.posix.join(path.posix.dirname(appDir), 'runner-start', 'start-runner.sh');
}

/** 120 tries of 5 s: the wait for the runner's start script. */
const TRIES = 120;

// The pause is a ping: the console-less start at logon has no stdin for the system's wait command, which fails there.
const WIN_TEXT = [
  '@echo off',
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
  'start "" /d "%~1" conhost.exe --headless cmd.exe /c "%~1\\run.cmd"',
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
  if (platform === 'win32') return `@start "" /min conhost.exe --headless cmd.exe /c ""${startFile}" "${runnerRoot}""\r\n`;
  return `${startFile} ${runnerRoot} ${platform === 'darwin' ? 'runsvc.sh' : 'run.sh'}`;
}

export interface StartIo {
  read(p: string): string | undefined;
  write(p: string, text: string): void;
  mkdir(p: string): void;
  rename(from: string, to: string): void;
  /** POSIX only: makes the file 0755. */
  chmod?(p: string): void;
}

export type EnsureResult = 'same' | 'written' | `failed: ${string}`;

/** Writes the standard file when it is missing or differs (converging an edit), through <file>.tmp and a rename. Never throws. */
export function ensureStartFile(appDir: string, platform: PlacePlatform, io: StartIo): EnsureResult {
  try {
    const file = startFileOf(appDir, platform);
    const want = startFileText(platform);
    if (io.read(file) === want) return 'same';
    const p = platform === 'win32' ? path.win32 : path.posix;
    io.mkdir(p.dirname(file));
    const tmp = `${file}.tmp`;
    io.write(tmp, want);
    if (platform !== 'win32') io.chmod?.(tmp);
    io.rename(tmp, file);
    return 'written';
  } catch (e) {
    return `failed: ${(e as Error).message}`;
  }
}

export type StartClass = 'standard' | 'direct' | 'none';

/** Whether a logon start entry runs through the standard file (names it), runs a runner directly, or there is none. */
export function classifyStart(platform: PlacePlatform, entryText: string | undefined, startFile: string): StartClass {
  if (entryText === undefined) return 'none';
  return namesRoot(entryText, startFile, platform) ? 'standard' : 'direct';
}

export interface StartupIo {
  list(dir: string): string[];
  read(p: string): string | undefined;
}

/** Windows: the text of the one *.cmd in the user's Startup folder that names the runner folder as a whole path. Reads only. */
export function startupEntryText(root: string, startupDir: string, io: StartupIo): string | undefined {
  for (const name of io.list(startupDir).filter((n) => /\.cmd$/i.test(n)).sort()) {
    const text = io.read(path.win32.join(startupDir, name));
    if (text !== undefined && namesRoot(text, root, 'win32')) return text;
  }
  return undefined;
}

export interface RunnerStartDeps {
  platform: PlacePlatform;
  /** The daemon's own folder; without one nothing is done. */
  appDir: string | undefined;
  /** The runners on this machine, as RunnerPlace gets them. */
  runners(): Promise<PlacedRunner[]>;
  /** The text of the runner's logon start entry (Windows: its Startup .cmd; else its unit or plist), undefined when none. */
  entry(r: PlacedRunner): string | undefined;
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
    const { appDir, platform } = this.d;
    if (!appDir || this.d.mode() === 'off') return;
    const file = startFileOf(appDir, platform);
    const out = ensureStartFile(appDir, platform, this.d.io);
    if (out !== this.outcome) {
      this.outcome = out;
      if (out === 'written') this.d.log(`runner start: wrote the standard start file ${file} (w7115)`);
      else if (out !== 'same') this.d.log(`runner start: could not write the standard start file ${file}: ${out.slice('failed: '.length)} (w7115)`);
    }
    for (const r of await this.d.runners()) {
      const cls = classifyStart(platform, this.d.entry(r), file);
      const key = platform === 'win32' ? r.root.toLowerCase() : r.root;
      if (this.classes.get(key) === cls) continue;
      this.classes.set(key, cls);
      const who = `${r.name} (${r.root})`;
      if (cls === 'direct') this.d.log(`runner start: ${who}: its logon start runs it directly, not through ${file}; the standard entry would be: ${pointerText(platform, file, r.root).trimEnd()} (w7115, warn: nothing changed)`);
      else if (cls === 'none') this.d.log(`runner start: ${who}: no logon start entry found (w7115, warn: nothing changed)`);
      else this.d.log(`runner start: ${who}: starts through the standard file (w7115)`);
    }
  }
}

// w7115: every ffu CI runner starts at logon through one standard start file. It lives in the machine's host folder
// (hostFolderOf): the Dev Drive install's host folder when the root is on its own Dev Drive (LothDesktop D:\work\ffw: its root
// V:\ffw is a Dev Drive a startup task attaches about 30 s after boot), else the root itself (BEAST F:\ffw, macOS and Linux).
// BEAST's F: is a Dev Drive too (C:\ffsb-devdrive.vhdx, mounted by the same kind of task, scripts/install-privileged-
// helpers.ps1), but its root.json has no devDrive record and F:\ffw\daemon is a real folder, so its start file is on F:
// (measured 2026-11-30, w7178). The start file waits for the runner's own start script to appear (up to 10 minutes).
//
// w7181 (enforce): each runner's logon entry is rewritten to run the start file (pointerEntry): Windows the runner's own
// Startup .cmd, made a pointer that waits up to 10 minutes for the start file itself (lothsahn, 2026-11-30, on w7019: "Make
// each runner's own Startup file on C: wait for the start file itself, up to 10…"), so a start file on a drive that attaches
// after logon (BEAST's F:) still starts it; Linux the systemd user unit's ExecStart (then a daemon-reload); macOS the
// LaunchAgent plist's ProgramArguments. Only while the runner is quiet (runnerPlace.ts quietRunner: its listener idle, or
// on Windows none of it running), and on Windows only a Startup file that does nothing but start this runner
// (winStartsOnly); a pointer already standard is never written (cmd reads a batch file by offset), the original kept once in <root>/tmp/runner-start/, the new text written
// beside and renamed over it. Nothing is restarted: the new entry runs at the next logon. daemon.json runnerStart "warn"
// only says what it would change, "off" does nothing.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ownFolderUnder, pinnedOps, readRegularFile } from '../server/fsLink.ts';
import { checkFolder, namesRoot } from './runnerMove.ts';
import { execItems, pointedRoot } from './runnerPointer.ts';
import type { PlacePlatform, PlacedRunner } from './runnerPlace.ts';

export type StartMode = 'enforce' | 'warn' | 'off';

/** The path flavour of `platform`. */
const p0 = (platform: PlacePlatform) => (platform === 'win32' ? path.win32 : path.posix);

/**
 * daemon.json runnerStart: unset is "enforce"; "off", "warn" and "enforce" as written; any other value "warn", so a typo never
 * turns writing on (review of #1743, as the other modes). The daemon passes "warn" itself for an unreadable daemon.json.
 */
export function runnerStartMode(v: unknown): StartMode {
  if (v === undefined) return 'enforce';
  return v === 'off' || v === 'warn' || v === 'enforce' ? v : 'warn';
}

/**
 * The host folder: where the daemon's folder is kept off a drive that attaches after boot.
 * - a root on its own Dev Drive: the install record's devDrive.host (<root>/root.json, scripts/worker/worker.ts anchorOf, w1070);
 * - a root whose daemon folder is a junction out of it: the parent of the junction's target (no machine has one now: BEAST's
 *   F:\ffw\daemon is a real folder, measured 2026-11-30, w7178);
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

/**
 * w11484: PowerShell that is true when the scheduled task in `$t` starts its program with no window (`conhost --headless`, as
 * ffu's installer registers it now). LothDesktop's two older tasks run cmd itself, so every start of one by the daemon left a
 * visible Windows Terminal window for as long as the runner ran (measured 2026-12-25: 23:24Z and 23:49Z). Such a task is left
 * as it is and the runner's run.cmd is started hidden instead.
 */
export const TASK_IS_HEADLESS = `((($t.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join ' ') -match '(?i)^\\s*"?([^"]*\\\\)?conhost(\\.exe)?"?\\s+--headless\\s')`;

/** 120 tries of 5 s: the wait for the runner's start script, and the pointer's wait for the start file. */
const TRIES = 120;

/**
 * w7269: the Windows start file's listener check, one PowerShell line inside cmd's double quotes (so no double quote and no
 * percent sign in it): a Runner.Listener or Runner.Worker whose program is inside the runner folder (FFW_ROOT) means the
 * runner already runs, so it is not started again (exit 7, a code powershell.exe never gives by itself). Each decision is a line in start-runner.log beside the start
 * file (FFW_LOG). A process whose path cannot be read (another user's, an elevated one) is not seen: the bias is to start.
 */
export const WIN_CHECK = [
  'try {',
  "$r = $env:FFW_ROOT.TrimEnd('\\') + '\\';",
  '$p = @(Get-Process -Name Runner.Listener,Runner.Worker -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($r, [StringComparison]::OrdinalIgnoreCase) });',
  "$t = [DateTime]::UtcNow.ToString('o');",
  "if ($p.Count) { $l = $t + ' skip ' + $env:FFW_ROOT + ': its runner already runs (pid ' + (($p | ForEach-Object { $_.Id }) -join ', ') + '), not started again (w7269)'; $c = 7 }",
  "else { $l = $t + ' start ' + $env:FFW_ROOT + ': no listener of it runs (w7269)'; $c = 0 };",
  'try { Add-Content -LiteralPath $env:FFW_LOG -Value $l } catch { };',
  'exit $c',
  '} catch { exit 2 }',
].join(' ');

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
  // w7269: never a second listener beside one that runs (it may be running a job). The check answers 7 only when one runs;
  // any other answer (no PowerShell, an error) starts the runner, so the check can never keep a runner off.
  'set "FFW_ROOT=%~1"',
  'set "FFW_LOG=%~dp0start-runner.log"',
  `powershell.exe -NoProfile -NonInteractive -Command "${WIN_CHECK}"`,
  'set "ffw_check=%errorlevel%"',
  'set "FFW_ROOT="',
  'set "FFW_LOG="',
  'if "%ffw_check%"=="7" exit /b 0',
  'if not "%ffw_check%"=="0" >>"%~dp0start-runner.log" echo %date% %time% start %~1: the listener check answered %ffw_check%, so it starts anyway (w7269)',
  'set "ffw_check="',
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
  // w7269: never a second listener beside one that runs (it may be running a job); each decision a line in start-runner.log
  'log="$(dirname "$0")/start-runner.log"',
  'if pgrep -f "$1/bin/Runner[.](Listener|Worker)" >/dev/null 2>&1; then',
  '  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) skip $1: its runner already runs, not started again (w7269)" 2>/dev/null >>"$log"',
  '  exit 0',
  'fi',
  'echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) start $1: no listener of it runs (w7269)" 2>/dev/null >>"$log"',
  'cd "$1" && exec "./$script"',
  '',
].join('\n');

/** The standard file's content: the same bytes on every machine of that OS. */
export function startFileText(platform: PlacePlatform): string {
  return platform === 'win32' ? WIN_TEXT : POSIX_TEXT;
}

/** The runner's own script the start file runs: Windows run.cmd, macOS runsvc.sh (svc.sh's plist), Linux run.sh. */
const scriptOf = (platform: PlacePlatform) => (platform === 'win32' ? 'run.cmd' : platform === 'darwin' ? 'runsvc.sh' : 'run.sh');

/**
 * What a runner's logon entry runs. Windows: the whole Startup .cmd. It starts itself again with no window (conhost
 * --headless; the logon's own console closes at once), that copy waits up to 10 minutes for the start file (BEAST's F:
 * attaches after logon) and calls it. Linux: the ExecStart value (systemd's double quotes wrap each item); macOS: the
 * ProgramArguments, one per line. `call` because conhost re-splits the line it is given (cmd /c ""a" "b"" lost a path with
 * a space, measured in review). Both paths must pass checkFolder: a folder with & ( ) % ! or quotes is never written here.
 */
export function pointerText(platform: PlacePlatform, startFile: string, runnerRoot: string): string {
  if (platform === 'win32') {
    return [
      '@echo off',
      `rem FF Factory (w7181): starts the ffu CI runner in ${runnerRoot} at logon through this machine's standard start file.`,
      'rem The daemon writes it; the original is kept in the worker root\'s tmp\\runner-start.',
      'if not "%~1"=="ffw-wait" (',
      '  start "" /min conhost.exe --headless cmd.exe /c call "%~f0" ffw-wait',
      '  exit /b 0',
      ')',
      'setlocal',
      'set /a tries=0',
      ':wait',
      `if exist "${startFile}" goto go`,
      `if %tries% geq ${TRIES} exit /b 3`,
      'set /a tries+=1',
      'ping -n 6 127.0.0.1 >nul',
      'goto wait',
      ':go',
      'set "tries="',
      `call "${startFile}" "${runnerRoot}"`,
      '',
    ].join('\r\n');
  }
  if (platform === 'linux') return `"${startFile}" "${runnerRoot}" ${scriptOf(platform)}`;
  return [startFile, runnerRoot, scriptOf(platform)].join('\n');
}

export type Pointed = { next: string } | { cannot: string };

const reEsc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Windows: whether a Startup .cmd only starts the runner in root: one command line (blank, @echo off and rem lines aside)
 * that is the installer's direct start (`@start "" [/min] [/d "<root>"] [conhost.exe --headless] cmd.exe /c "<root>\run.cmd"`,
 * or `... /c cd /d "<root>" && run.cmd`), or a pointer of ours for this root, whatever start file it names. Case-insensitive.
 */
export function winStartsOnly(text: string, root: string): boolean {
  const r = reEsc(root);
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^@?echo off$/i.test(l) && !/^(@?rem(\s|$)|::)/i.test(l));
  // the title may be any quoted name: the ffu installer writes the runner's own (`@start "ffu-lothdesktop-1" /min /d ...`,
  // measured on LothDesktop after #1743 deployed, which refused it)
  const title = `"[^"%^&|<>]*"`;
  const cmd = `(?:conhost(?:\\.exe)? --headless )?cmd(?:\\.exe)? /c `;
  const head = `^@?start ${title}(?: /min)?(?: /d "${r}")? ${cmd}`;
  const direct = [
    new RegExp(`${head}(?:call )?"${r}\\\\run\\.cmd"$`, 'i'),
    new RegExp(`${head}"?cd /d "${r}" && run\\.cmd"?$`, 'i'),
    // a bare run.cmd only with /d "<root>", which makes it this runner's
    new RegExp(`^@?start ${title}(?: /min)? /d "${r}" ${cmd}(?:call )?run\\.cmd$`, 'i'),
  ];
  if (lines.length === 1 && direct.some((re) => re.test(lines[0]))) return true;
  // a pointer: its last line calls some <host>\runner-start\start-runner.cmd with this root, and the text is exactly ours for it
  const m = /^call "([^"]+\\runner-start\\start-runner\.cmd)" "([^"]+)"$/i.exec(lines[lines.length - 1] ?? '');
  if (!m || m[2].toLowerCase() !== root.toLowerCase()) return false;
  return text === pointerText('win32', m[1], m[2]);
}

/**
 * The entry's whole text pointed at the start file: the same text when it already is (the class is then "standard"), else
 * the text to write, or why it cannot be pointed (left as it is, said once). Windows replaces the whole .cmd; Linux only the
 * ExecStart line (its systemd prefixes kept), when it runs <root>/run.sh with no arguments; macOS only ProgramArguments,
 * when it is <root>/runsvc.sh alone (an XML plist, as svc.sh writes it).
 */
export function pointEntry(platform: PlacePlatform, text: string, startFile: string, runnerRoot: string): Pointed {
  let file: string;
  let root: string;
  try {
    file = checkFolder(startFile, platform);
    root = checkFolder(runnerRoot, platform);
  } catch {
    return { cannot: `a path has characters a logon entry cannot quote (${runnerRoot}, ${startFile})` };
  }
  const want = pointerText(platform, file, root);
  if (platform === 'win32') {
    if (text === want) return { next: text };
    // the whole .cmd is replaced, so only one that starts this runner and nothing else: the installer's direct start, or a
    // pointer of ours for this runner (another start file); a file that starts two runners, or does more, is left as it is
    // (review of #1743: a shared Startup file lost its second runner)
    if (!winStartsOnly(text, root)) return { cannot: 'its Startup file does more than start this runner (several runners, or other commands); it is left for a person' };
    return { next: want };
  }
  if (platform === 'linux') {
    const lines = text.split('\n');
    const at = lines.flatMap((l, i) => (/^\s*ExecStart\s*=/.test(l) ? [i] : []));
    if (at.length !== 1) return { cannot: `its unit has ${at.length} ExecStart lines, not one` };
    const m = /^(\s*ExecStart\s*=\s*)([-@+!:]*)(.*?)\s*$/.exec(lines[at[0]].replace(/\r$/, ''))!;
    const cr = lines[at[0]].endsWith('\r') ? '\r' : '';
    const value = `${m[1]}${m[2]}${want}${cr}`;
    if (lines[at[0]] === value) return { next: text };
    const items = execItems(m[3]);
    const pointed = pointedRoot(items, 'run.sh') === root;
    if (!pointed && !(items.length === 1 && items[0] === `${root}/run.sh`)) return { cannot: `its ExecStart runs ${m[3]}, not ${root}/run.sh alone` };
    lines[at[0]] = value;
    return { next: lines.join('\n') };
  }
  const re = /(<key>ProgramArguments<\/key>\s*<array>)([\s\S]*?)(\s*<\/array>)/;
  const m = re.exec(text);
  if (!m) return { cannot: 'its plist has no ProgramArguments array in XML' };
  const args = [...m[2].matchAll(/<string>([^<]*)<\/string>/g)].map((x) => x[1]);
  const strings = want.split('\n');
  if (args.length === strings.length && args.every((a, i) => a === strings[i])) return { next: text };
  if (!(args.length === 1 && args[0] === `${root}/runsvc.sh`) && pointedRoot(args, 'runsvc.sh') !== root) return { cannot: `its ProgramArguments are ${args.join(' ')}, not ${root}/runsvc.sh alone` };
  // each item indented as the plist's own (svc.sh: two spaces a level), else a tab below the key
  const indent = /\n([ \t]*)<string>/.exec(m[2])?.[1] ?? `${/\n([ \t]*)<key>ProgramArguments/.exec(text)?.[1] ?? ''}\t`;
  const inner = strings.map((s) => `\n${indent}<string>${s}</string>`).join('');
  return { next: text.replace(re, (_a, open: string, _b, close: string) => `${open}${inner}${close}`) };
}

export interface StartIo {
  read(p: string): string | undefined;
  /**
   * Makes p, a new file, with text, never over an existing name (open 'wx'). On Windows 'wx' still follows a junction or a
   * dangling file symlink at p and makes its target, so callers pass a name nobody can guess (writeOver's random temp),
   * never a fixed one. A file it made and could not finish it tries to remove before it throws (w8349).
   */
  write(p: string, text: string): void;
  mkdir(p: string): void;
  rename(from: string, to: string): void;
  /** Removes a temp writeOver made, after a failed chmod or rename; an error of its own is ignored. */
  remove?(p: string): void;
  /** POSIX only: makes the file 0755. */
  chmod?(p: string): void;
  /** POSIX only: whether the file has its execute bit; a file with the right bytes but no bit gets chmod again. */
  executable?(p: string): boolean;
  /**
   * w8373: reads `name` in `folder` once the folder is checked to be under `root` through real folders only (fsLink.ts
   * ownFolderUnder), then by path, and only a regular file (never through a link at the name). Not pinned like writeIn: a link
   * swapped in after the check can make it read another file, which only decides whether a write is made, never where.
   * undefined when the folder or the file is missing, or when something other than a regular file is at the name (then the
   * write replaces it by its rename, as before w8373); throws when the folder is a link, a junction or not a folder.
   */
  readIn?(root: string, folder: string, name: string): string | undefined | Promise<string | undefined>;
  /**
   * w8373: writes `text` to `name` in `folder` (under `root`, made when missing), pinned: fsLink.ts pinnedOps checks each level
   * from the root down in a child whose working folder holds it, then writes a random temp 'wx' and renames it in, so a link
   * or a junction at the folder or above it (up to the root) is refused, never written through. `exec`: made 0755 by fchmod
   * on the temp's own fd (POSIX), never chmod by path.
   */
  writeIn?(root: string, folder: string, name: string, text: string, exec: boolean): Promise<void>;
}

/** fsStartIo's readIn, which the daemon runs on a thread (server/startChecksThread.ts, w10397). */
export function readStartIn(root: string, folder: string, name: string): string | undefined {
  let real: string;
  try {
    ({ real } = ownFolderUnder(root, folder));
  } catch (e) {
    // a level missing: so is the file (writeIn makes the folder)
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  const r = readRegularFile(path.join(real, name));
  // a link or anything not a regular file at the name: never read through, and written over (its rename replaces it)
  return 'text' in r ? r.text : undefined;
}

/** The daemon's StartIo on the real file system (machine/daemon.ts). */
export const fsStartIo: StartIo = {
  read: (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined),
  write: (p, text) => {
    const fd = fs.openSync(p, 'wx');
    try {
      try {
        fs.writeFileSync(fd, text);
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      try {
        fs.unlinkSync(p);
      } catch {
        // gone already; the write's own error is the one said
      }
      throw e;
    }
  },
  mkdir: (p) => void fs.mkdirSync(p, { recursive: true }),
  rename: (a, b) => fs.renameSync(a, b),
  remove: (p) => fs.unlinkSync(p),
  chmod: (p) => fs.chmodSync(p, 0o755),
  executable: (p) => (fs.statSync(p).mode & 0o111) !== 0,
  readIn: readStartIn,
  writeIn: (root, folder, name, text, exec) => pinnedOps(root, folder, { make: true }, [{ op: 'write', name, text, rename: true, ...(exec ? { mode: 0o755 } : {}) }]),
};

export type EnsureResult = 'same' | 'written' | `failed: ${string}`;

/**
 * Writes `text` to `file` through a new temp beside it and a rename (a power cut leaves the old file or the new one); throws.
 * The temp's name is random (<file>.<24 hex>.tmp) and made exclusively (io.write): the folders it writes in (the host
 * folder's runner-start, <root>/tmp/runner-start, the Startup folder or the unit's) a CI job of the same user can write,
 * and on Windows an exclusive create at a planted junction or dangling file symlink makes the link's target (w8299, w8312),
 * so a fixed <file>.tmp was a name to plant one at (w8349). Only a temp this call made is removed.
 */
export function writeOver(io: StartIo, file: string, text: string, exec: boolean) {
  const tmp = `${file}.${crypto.randomBytes(12).toString('hex')}.tmp`;
  let made = false;
  try {
    io.write(tmp, text);
    made = true;
    if (exec) io.chmod?.(tmp);
    io.rename(tmp, file);
  } catch (e) {
    if (made) {
      try {
        io.remove?.(tmp);
      } catch {
        // the write's own error is the one said
      }
    }
    throw e;
  }
}

/**
 * Writes the standard file when it is missing or differs (converging an edit), through a random temp and a rename. Never throws.
 * With io.readIn and io.writeIn (the daemon's), it is written pinned under the host folder, after a read in a checked folder (w8373): a link or a
 * junction planted at <host>/runner-start (a CI job of the same user can write it) fails the look, and a file whose execute
 * bit is gone is written again rather than chmod by path.
 */
export async function ensureStartFile(host: string, platform: PlacePlatform, io: StartIo): Promise<EnsureResult> {
  try {
    const file = startFileOf(host, platform);
    const want = startFileText(platform);
    if (io.readIn && io.writeIn) {
      const p = platform === 'win32' ? path.win32 : path.posix;
      const exec = platform !== 'win32';
      if ((await io.readIn(host, p.dirname(file), p.basename(file))) === want && (!exec || !io.executable || io.executable(file))) return 'same';
      await io.writeIn(host, p.dirname(file), p.basename(file), want, exec);
      return 'written';
    }
    if (io.read(file) === want) {
      if (platform === 'win32' || !io.executable || io.executable(file)) return 'same';
      io.chmod?.(file);
      return 'written';
    }
    const p = platform === 'win32' ? path.win32 : path.posix;
    io.mkdir(p.dirname(file));
    writeOver(io, file, want, platform !== 'win32');
    return 'written';
  } catch (e) {
    return `failed: ${(e as Error).message}`;
  }
}

/** standard: the entry is the pointer; stale: it names the start file, worded otherwise; direct: it runs the runner itself. */
export type StartClass = 'standard' | 'stale' | 'direct' | 'none' | 'many';

/** More than one Windows Startup .cmd names the runner folder. */
export interface ManyEntries {
  many: number;
}
/** A logon entry: its file (Windows: the Startup .cmd; Linux: the unit; macOS: the plist) and text. */
export interface Entry {
  file: string;
  text: string;
}
export type StartEntry = Entry | undefined | ManyEntries;

/** What a logon start entry runs: the pointer, an older pointer, the runner directly, none, or several. */
export function classifyStart(platform: PlacePlatform, entry: StartEntry, startFile: string, runnerRoot: string): StartClass {
  if (entry === undefined) return 'none';
  if (!('text' in entry)) return 'many';
  const p = pointEntry(platform, entry.text, startFile, runnerRoot);
  if ('next' in p && p.next === entry.text) return 'standard';
  return namesRoot(entry.text, startFile, platform) ? 'stale' : 'direct';
}

export interface StartupIo {
  list(dir: string): string[];
  read(p: string): string | undefined;
}

/**
 * Windows: the one *.cmd in the user's Startup folder that names the runner folder as a whole path; undefined when none
 * does, { many } when more than one does (runnerMove.ts's swap asks for exactly one too). Reads only.
 */
export function startupEntryText(root: string, startupDir: string, io: StartupIo): StartEntry {
  const hits: Entry[] = [];
  for (const name of io.list(startupDir).filter((n) => /\.cmd$/i.test(n)).sort()) {
    const file = path.win32.join(startupDir, name);
    const text = io.read(file);
    if (text !== undefined && namesRoot(text, root, 'win32')) hits.push({ file, text });
  }
  if (hits.length > 1) return { many: hits.length };
  return hits[0];
}

/** startupEntryText on the real file system, for the thread (server/startChecksThread.ts). */
export const startupEntryOf = (root: string, startupDir: string): StartEntry =>
  startupEntryText(root, startupDir, {
    list: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
    read: (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : undefined),
  });

export interface RunnerStartDeps {
  platform: PlacePlatform;
  /** The host folder, read at every look (hostFolderOf); undefined: nothing is done this look. */
  host(): Promise<string | undefined> | string | undefined;
  /** Whether this install owns the runner and it is an ffu runner (runnerOwner.ts, runnerPlace.ts isFfuRunner); others are left alone. */
  owned(r: PlacedRunner): boolean | Promise<boolean>;
  /** The runners on this machine, as RunnerPlace gets them. */
  runners(): Promise<PlacedRunner[]>;
  /** The runner's logon start entry (Windows: its Startup .cmd; else its unit or plist), undefined when none. */
  entry(r: PlacedRunner): Promise<StartEntry> | StartEntry;
  /** Whether the runner is quiet (runnerPlace.ts quietRunner): an entry is rewritten only then. */
  idle?(r: PlacedRunner): Promise<boolean>;
  /** Where an entry's original is kept (<root>/tmp/runner-start); undefined: no entry is rewritten. */
  keepDir?: string;
  /** The worker root keepDir is under: with io.writeIn the keep is written pinned under it, after a read in a checked folder (w8373). */
  keepRoot?: string;
  /** Linux: systemctl --user daemon-reload after a unit is rewritten. */
  reload?(): Promise<void>;
  io: StartIo;
  log(text: string): void;
  /** daemon.json runnerStart, read at every look. */
  mode(): StartMode | Promise<StartMode>;
}

/** Writes the standard start file, says once per change what each runner's logon start runs, and (enforce) points it there. */
export class RunnerStart {
  private readonly d: RunnerStartDeps;
  private ticking = false;
  private outcome: string | undefined;
  private said = new Map<string, string>();
  private errorSaid: string | undefined;
  private reloadOwed = false;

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

  /** Says `text` for the runner once, again when it changes. */
  private sayOnce(key: string, text: string) {
    if (this.said.get(key) === text) return;
    this.said.set(key, text);
    this.d.log(text);
  }

  private async step() {
    const { platform } = this.d;
    const mode = await this.d.mode();
    if (mode === 'off') return;
    const host = await this.d.host();
    if (!host) return;
    const runners: PlacedRunner[] = [];
    for (const r of await this.d.runners()) if (await this.d.owned(r)) runners.push(r);
    // a machine with no ffu runner of this install gets no file
    if (!runners.length) return;
    const file = startFileOf(host, platform);
    const out = await ensureStartFile(host, platform, this.d.io);
    // every write is said (a write happens only when the file was missing or differed); a failure once per message
    if (out === 'written') this.d.log(`runner start: wrote the standard start file ${file} (w7115)`);
    if (out !== this.outcome) {
      this.outcome = out;
      if (out !== 'written' && out !== 'same') this.d.log(`runner start: could not write the standard start file ${file}: ${out.slice('failed: '.length)} (w7115)`);
    }
    // no entry is pointed at a start file that is not there
    const fileOk = out === 'same' || out === 'written';
    for (const r of runners) {
      const entry = await this.d.entry(r);
      const cls = classifyStart(platform, entry, file, r.root);
      const key = platform === 'win32' ? r.root.toLowerCase() : r.root;
      const who = `${r.name} (${r.root})`;
      if (cls === 'standard') {
        this.sayOnce(key, `runner start: ${who}: starts through the standard file (w7115)`);
        continue;
      }
      if (cls === 'none') {
        this.sayOnce(key, `runner start: ${who}: no logon start entry found (w7115, nothing changed)`);
        continue;
      }
      if (cls === 'many') {
        this.sayOnce(key, `runner start: ${who}: ${(entry as ManyEntries).many} Startup files start it, not one (w7115, nothing changed)`);
        continue;
      }
      const e = entry as Entry;
      const runs = cls === 'stale' ? `its logon entry ${e.file} names ${file} in an older wording` : `its logon entry ${e.file} runs it directly, not through ${file}`;
      let p = pointEntry(platform, e.text, file, r.root);
      // Windows: the pointer calls itself by its own path (%~f0), which cmd cannot take with ^ or % in it
      if (platform === 'win32' && !('cannot' in p) && !/^[a-z]:\\[A-Za-z0-9 _.\\-]+$/i.test(e.file)) p = { cannot: `its own path ${e.file} has characters the pointer cannot call itself by` };
      if ('cannot' in p) {
        this.sayOnce(key, `runner start: ${who}: ${runs}, and is left as it is: ${p.cannot} (w7181)`);
        continue;
      }
      if (mode === 'warn' || !this.d.keepDir) {
        this.sayOnce(key, `runner start: ${who}: ${runs}; the standard entry would be: ${pointerText(platform, file, r.root).trimEnd().replace(/\r?\n/g, ' | ')} (w7181, ${mode === 'warn' ? 'runnerStart "warn"' : 'no worker root'}: nothing changed)`);
        continue;
      }
      if (!fileOk) {
        this.sayOnce(key, `runner start: ${who}: ${runs}; pointed at the standard file once it is written (w7181)`);
        continue;
      }
      if (!this.d.idle || !(await this.d.idle(r))) {
        this.sayOnce(key, `runner start: ${who}: ${runs}; pointed at the standard file once its listener runs idle, never mid-job (w7181)`);
        continue;
      }
      try {
        // read again after the awaits above: another look (a runner move's repoint, RunnerEnv's plist edit) may have
        // written it meanwhile, and its change is not undone; this look is skipped (review of #1743)
        if (this.d.io.read(e.file) !== e.text) {
          this.sayOnce(key, `runner start: ${who}: its logon entry ${e.file} changed while this look ran; looked at again next time (w7181)`);
          continue;
        }
        const keep = this.keep(e.file);
        const { io, keepRoot } = this.d;
        if (io.readIn && io.writeIn && keepRoot) {
          // w8373: written pinned under the worker root (read after a check of the folder), never through a link planted at <root>/tmp/runner-start
          // (a fenced worker can write <root>/tmp on Windows, a same-user CI job on every OS)
          const name = p0(this.d.platform).basename(keep);
          if ((await io.readIn(keepRoot, this.d.keepDir!, name)) === undefined) await io.writeIn(keepRoot, this.d.keepDir!, name, e.text, false);
        } else {
          io.mkdir(this.dirOf(keep));
          // the keep through a .tmp and a rename too, so a half-written one never stands for the original
          if (io.read(keep) === undefined) writeOver(io, keep, e.text, false);
        }
        // read again after the awaits above, as before the keep: a change meanwhile is not undone
        if (io.writeIn && io.read(e.file) !== e.text) {
          this.sayOnce(key, `runner start: ${who}: its logon entry ${e.file} changed while this look ran; looked at again next time (w7181)`);
          continue;
        }
        writeOver(this.d.io, e.file, p.next, false);
      } catch (err) {
        this.sayOnce(key, `runner start: ${who}: ${runs}; pointing it at the standard file failed: ${(err as Error).message}; tried again at the next look (w7181)`);
        continue;
      }
      this.d.log(`runner start: ${who}: pointed its logon entry ${e.file} at ${file}, the original kept in ${this.keep(e.file)}; it takes effect at the next logon, nothing was restarted (w7181)`);
      this.sayOnce(key, `runner start: ${who}: starts through the standard file (w7115)`);
      if (platform === 'linux') this.reloadOwed = true;
    }
    // Linux: one daemon-reload after the units this look rewrote (systemd reads a unit file again only then); a failed one
    // is owed and tried again at each look until it is done
    if (this.reloadOwed && this.d.reload) {
      try {
        await this.d.reload();
        this.reloadOwed = false;
        this.said.delete('reload');
      } catch (err) {
        this.sayOnce('reload', `runner start: a unit was pointed at the standard file, but its daemon-reload failed: ${(err as Error).message}; tried again at the next look (w7181)`);
      }
    }
  }

  private dirOf(p: string) {
    return p0(this.d.platform).dirname(p);
  }

  /** <keepDir>/<entry file name>.orig */
  private keep(file: string) {
    const p = this.d.platform === 'win32' ? path.win32 : path.posix;
    return p.join(this.d.keepDir!, `${p.basename(file)}.orig`);
  }
}

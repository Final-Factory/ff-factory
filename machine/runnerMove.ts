// w7019 stage 2 (lothsahn, 2026-11-29, on BEAST's ffu runner in C:\Users\rydin\ffu-runner: "1. Yes move it. 2. Yes can
// delete one file 3. Go on BEAST"): the real operations that re-make an ffu runner found outside <root>/ffu-runners inside
// it, under its own registration, while it is idle (machine/runnerPlace.ts decides when). The runner's folder is copied, not
// moved: the old one stays as it was (nothing is written there), so pointing back is always possible, and its delete is a
// person's (BEAST's went to the ops worker with lothsahn's words). The registration (.runner, .credentials and, on Windows,
// .credentials_rsaparams, which DPAPI protects per user, not per folder) goes with the copy, so no registration token is
// needed and GitHub keeps one runner of that name: nothing shows offline.
//
// Per OS, what starts the runner is pointed at the new folder (the old folder's path replaced by the new one's):
// - Windows: its scheduled task's action (Set-ScheduledTask; the task found by its folder, as runnerRestartScript finds it;
//   its time limit set to none, where schtasks' default of 72 hours would end a listener). The old listener is ended with
//   exit code 0 (run-helper.cmd then stops for good, where 2 relaunches it) unless a Runner.Worker runs under it, the task
//   started again, and, once the new listener has stayed up, the one Startup file named after the task is pointed at the
//   new folder, the original kept: the installers' task is a one-shot with no logon trigger, so that file is what starts the
//   runner at logon, and left on the old folder a logon would start it there.
// - Linux: its systemd user unit file (the original kept in <root>/tmp-daemon/runner-place/, w7241), daemon-reload; the old listener
//   ends with `systemctl --user stop` (run.sh stops it cleanly) unless a job runs under it, the unit is started again.
// - macOS: its LaunchAgent plist (XML; the original kept), the job booted out (SIGTERM) unless a job runs under it, and
//   bootstrapped again from the plist.
import fs from 'node:fs';
import path from 'node:path';
import { readRegularFile, readRegularText, writeFresh } from '../server/fsLink.ts';
import { copyRunnerFolder } from './runnerCopy.ts';
import { winRelaunchScript } from './runnerEnv.ts';
import type { PlacePlatform } from './runnerPlace.ts';

/** What a runner is started by: Windows its folder alone (the task is found by it), Linux its unit file, macOS its plist. */
export interface MoveRunner {
  name: string;
  root: string;
  /** Linux: the unit file; macOS: the plist. */
  unitFile?: string;
}

/** A stop refused because a job is running under the listener (checked by the stop itself, just before it ends it). */
export class JobRunning extends Error {}

export interface MoveOps {
  /**
   * Before anything is copied: rejects when the start of `from` could not be pointed at `to` and back (Windows: the task
   * list unreadable, not exactly one task starting `from`, or one starting `to` already; Linux and macOS: the unit file or
   * plist unreadable, not naming `from`, or not XML), so a move never begins that its own put-back could not undo.
   */
  check(r: MoveRunner, from: string, to: string): Promise<void>;
  /** Copies the runner's folder to `to` (not its job, log or temp folders), with its paths in .env pointed at `to`. */
  copy(r: MoveRunner, to: string): Promise<void>;
  /** Removes a copy that was never started (and its half-made copy beside ffu-runners). */
  discard(to: string): Promise<void>;
  /** Moves a put-back copy out of ffu-runners, its registration files removed; answers where it went. */
  keepFailed(to: string): Promise<string>;
  /**
   * Points what starts the runner at `to` instead of `from`; answers what it changed ("scheduled task ffu-runner"). Done
   * already (it starts `to`) is no error.
   */
  repoint(r: MoveRunner, from: string, to: string): Promise<string>;
  /** Ends the listener of `r.root` for good: it does not relaunch itself. Rejects with JobRunning when a job runs under it. */
  stop(r: MoveRunner, pid: number | undefined): Promise<void>;
  /** Starts the runner from what starts it (now pointing at the new or, in recovery, the old folder). */
  start(r: MoveRunner, root: string): Promise<string>;
  /**
   * Windows: points the one Startup file that starts `from` (the one named after the task, else the one Startup file
   * naming `from`: what starts the runner at logon, the task itself has no logon trigger) at `to`, the original kept;
   * answers its path, or undefined when none starts `from`.
   */
  swapOldStart?(r: MoveRunner, from: string, to: string): Promise<string | undefined>;
}

/** The top-level folders of a runner that are not copied: its job folder, its logs and its temp folder. */
export const NOT_COPIED = new Set(['_work', '_diag', '_tmp']);
/** A runner's registration files: removed from a put-back copy kept for a look, so nothing can run a second listener from it. */
export const REGISTRATION_FILES = ['.runner', '.credentials', '.credentials_rsaparams', '.runner_migrated', '.credentials_migrated'];

const winPath = /^[a-z]:\\[A-Za-z0-9 _.\\-]+$/i;
const posixPath = /^\/[A-Za-z0-9 _.\/-]+$/;

function checkWin(p: string): string {
  const w = p.replace(/\//g, '\\').replace(/\\+$/, '');
  if (!winPath.test(w)) throw new Error(`${p} is not a runner folder to move`);
  return w;
}

/** A runner folder plain enough to be written into a script, a unit file or a plist unescaped. */
export function checkFolder(p: string, platform: PlacePlatform): string {
  if (platform === 'win32') return checkWin(p);
  if (!posixPath.test(p) || p.includes('//')) throw new Error(`${p} is not a runner folder to move`);
  return p.replace(/\/+$/, '');
}

/** Text with every whole-path use of `from` replaced by `to` (Windows: not case sensitive). */
export function swapRoot(text: string, from: string, to: string, platform: PlacePlatform): string {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`(?<![\\w.-])${esc}(?![\\w.-])`, platform === 'win32' ? 'gi' : 'g'), () => to);
}

/** Whether `text` names the folder `root` as a whole path. */
export function namesRoot(text: string, root: string, platform: PlacePlatform): boolean {
  return swapRoot(text, root, '\u0000', platform) !== text;
}

const psFind = [
  // one task this account cannot read does not fail the list; an empty list does
  `$tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue -ErrorVariable fe)`,
  `if (-not $tasks.Count) { [Console]::Error.Write("no scheduled tasks could be read: $fe"); exit 3 }`,
  `$starts = { param($dir) $re = '(?<![\\w.-])' + [regex]::Escape($dir) + '(?![\\w.-])'; @($tasks | Where-Object { (($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments) $($_.WorkingDirectory)" }) -join ' ') -match $re }) }`,
];

/** The prefix of a check that refused because this daemon's user cannot change the task (w7203). */
export const TASK_READONLY = 'FFW-TASK-READONLY';

/**
 * PowerShell lines that exit 4 (TASK_READONLY) unless this process's user may change the task `$t[0]`: an allow ACE with
 * write (FILE_WRITE_DATA, GENERIC_WRITE or GENERIC_ALL) for its user or one of its enabled groups, and no such deny ACE.
 * w7203: BEAST's \ffu-runner was registered from an elevated ssh session, so Administrators own it and rydin only reads it
 * (O:BA, (A;;FR;;;rydin)); the non-elevated daemon's Set-ScheduledTask was denied after the copy was made. Read only: the
 * task's DACL (security information 4: an owner or group such as DU may not parse elsewhere) through the Task Scheduler's COM API; Get-FfwTaskSddl may be given by a test.
 */
const psWritable = [
  `if (-not (Get-Command Get-FfwTaskSddl -ErrorAction SilentlyContinue)) { function Get-FfwTaskSddl($task) { $svc = New-Object -ComObject Schedule.Service; $svc.Connect(); $p = $task.TaskPath.TrimEnd([char]92); if (-not $p) { $p = [string][char]92 }; $svc.GetFolder($p).GetTask($task.TaskName).GetSecurityDescriptor(4) } }`,
  `$id = [Security.Principal.WindowsIdentity]::GetCurrent()`,
  `$ok = $false; $no = $false; $sddl = '?'`,
  // fails closed: a descriptor it cannot read or parse counts as one it may not change
  `try {`,
  `$sddl = Get-FfwTaskSddl $t[0]`,
  `$sd = New-Object Security.AccessControl.RawSecurityDescriptor $sddl`,
  // Groups holds the enabled groups only, which an allow counts for; a deny counts for the deny-only ones too (a filtered
  // token's Administrators and S-1-5-114), which only its DenyOnlySid claims name
  `$mine = @($id.User.Value) + @($id.Groups | ForEach-Object { $_.Value })`,
  `$denied = $mine + @($id.Claims | Where-Object { $_.Type -like '*/denyonlysid' } | ForEach-Object { $_.Value })`,
  // [int]: Windows PowerShell 5.1 cannot -band an AceFlags enum (InvalidCastException); 8 is InheritOnly
  // an allow counts with GENERIC_ALL, GENERIC_WRITE or all of FILE_GENERIC_WRITE (0x120116, which FA holds); a deny of any
  // write bit refuses
  `foreach ($a in @($sd.DiscretionaryAcl)) { if (([int]$a.AceFlags) -band 8) { continue }; $m = [int64]$a.AccessMask; $who = $a.SecurityIdentifier.Value; if ("$($a.AceType)" -eq 'AccessAllowed' -and $mine -contains $who -and (($m -band 0x50000000) -or (($m -band 0x120116) -eq 0x120116))) { $ok = $true } elseif ("$($a.AceType)" -eq 'AccessDenied' -and $denied -contains $who -and ($m -band 0x50000116)) { $no = $true } }`,
  `} catch { $no = $true; $sddl = "$sddl, unreadable: $($_.Exception.Message)" }`,
  `if (-not $ok -or $no) { [Console]::Error.Write("${TASK_READONLY}: scheduled task $($t[0].TaskPath)$($t[0].TaskName) does not let $($id.Name) change it ($($sddl): no allow with write for it, or a deny; a task registered from an elevated session gives its user read only); it needs an elevated step that gives $($id.Name) full access to that task (ffu tools/ci-runners/grant-runner-task.ps1 -Task $($t[0].TaskName), run as an administrator), and it is moved once it can"); exit 4 }`,
];

/**
 * A PowerShell script that fails (exit 3) unless exactly one scheduled task starts `from` and none starts `to`, and (exit
 * 4, TASK_READONLY) when this process's user may not change that task (w7203).
 */
export function winCheckScript(from: string, to: string): string {
  const f = checkWin(from);
  const t = checkWin(to);
  return [
    `$from = '${f}'; $to = '${t}'`,
    ...psFind,
    `$t = @(& $starts $from)`,
    `if ($t.Count -ne 1) { [Console]::Error.Write("$($t.Count) scheduled tasks start $from"); exit 3 }`,
    `if (@(& $starts $to).Count) { [Console]::Error.Write("a scheduled task starts $to already"); exit 3 }`,
    ...psWritable,
  ].join('\n');
}

/**
 * A PowerShell script that points the scheduled task starting `from` at `to` (none starts `from` and one starts `to`:
 * done already); it prints the task's name. The task as it was is exported to `keepDir` first (once). Its time limit is
 * set to none (schtasks' 72 hours would end a listener) and its priority to 4 (Normal, as the installer registers it
 * now; schtasks' 7 runs the listener BelowNormal, w6163).
 */
export function winRepointScript(from: string, to: string, keepDir: string): string {
  const f = checkWin(from);
  const t = checkWin(to);
  const k = checkWin(keepDir);
  return [
    `$from = '${f}'; $to = '${t}'`,
    ...psFind,
    `$t = @(& $starts $from)`,
    `if ($t.Count -eq 0) { $d = @(& $starts $to); if ($d.Count -eq 1) { [Console]::Out.Write($d[0].TaskName); exit 0 } }`,
    `if ($t.Count -ne 1) { [Console]::Error.Write("$($t.Count) scheduled tasks start $from"); exit 3 }`,
    `$t = $t[0]`,
    `$x = Join-Path '${k}' ($t.TaskName + '.task.xml')`,
    `if (-not (Test-Path -LiteralPath $x)) { Export-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath -ErrorAction Stop | Set-Content -LiteralPath $x -Encoding Unicode -ErrorAction Stop }`,
    `$re = '(?<![\\w.-])' + [regex]::Escape($from) + '(?![\\w.-])'`,
    // the task's own action objects changed in place (keeps the action's every other property)
    `foreach ($a in $t.Actions) {`,
    `  if ($a.Execute) { $a.Execute = [regex]::Replace($a.Execute, $re, $to, 'IgnoreCase') }`,
    `  if ($a.Arguments) { $a.Arguments = [regex]::Replace($a.Arguments, $re, $to, 'IgnoreCase') }`,
    `  if ($a.WorkingDirectory) { $a.WorkingDirectory = [regex]::Replace($a.WorkingDirectory, $re, $to, 'IgnoreCase') }`,
    `}`,
    `$t.Settings.ExecutionTimeLimit = 'PT0S'`,
    `$t.Settings.Priority = 4`,
    `Set-ScheduledTask -InputObject $t -ErrorAction Stop | Out-Null`,
    `[Console]::Out.Write($t.TaskName)`,
  ].join('\n');
}

/**
 * A PowerShell script that starts the scheduled task starting `root`. A task still running (its instance that ran the old
 * listener) ignores a start, so it waits up to 30 s for it to end, and never stops it: exit 5 if it still runs.
 */
export function winStartScript(root: string): string {
  const r = checkWin(root);
  return [
    `$root = '${r}'`,
    ...psFind,
    `$t = @(& $starts $root)`,
    `if ($t.Count -ne 1) { [Console]::Error.Write("$($t.Count) scheduled tasks start $root"); exit 3 }`,
    `$t = $t[0]`,
    `$state = { (Get-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath -ErrorAction Stop).State }`,
    `for ($i = 0; $i -lt 30 -and (& $state) -eq 'Running'; $i++) { Start-Sleep -Seconds 1 }`,
    `if ((& $state) -eq 'Running') { [Console]::Error.Write("scheduled task $($t.TaskName) is still running"); exit 5 }`,
    `Start-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath -ErrorAction Stop`,
    `[Console]::Out.Write("scheduled task $($t.TaskName)")`,
  ].join('\n');
}

/**
 * A PowerShell script that points the user's Startup file that starts `from` at `to` (Startup\<task>.cmd, the task found
 * as the one starting `to`; else the one .cmd there naming `from`), the original kept in `keepDir`, the new text written
 * beside and moved over it (a power cut leaves the old file or the new one, never half of one). It prints the file's path,
 * or '-' when no Startup file starts `from`.
 */
export function winSwapStartupScript(from: string, to: string, keepDir: string, startupDir?: string): string {
  const f = checkWin(from);
  const t = checkWin(to);
  const k = checkWin(keepDir);
  // the user's Startup folder; another only in a test
  const dir = startupDir === undefined ? `[Environment]::GetFolderPath('Startup')` : `'${checkWin(startupDir)}'`;
  return [
    `$from = '${f}'; $to = '${t}'`,
    ...psFind,
    `$re = '(?<![\\w.-])' + [regex]::Escape($from) + '(?![\\w.-])'`,
    `$t = @(& $starts $to)`,
    `$f = $null`,
    `if ($t.Count -eq 1 -and $t[0].TaskName -match '^[A-Za-z0-9][A-Za-z0-9._-]*$') { $f = Join-Path (${dir}) ($t[0].TaskName + '.cmd') }`,
    `if (-not $f -or -not (Test-Path -LiteralPath $f -PathType Leaf) -or [IO.File]::ReadAllText($f) -notmatch $re) {`,
    `  $c = @(Get-ChildItem -LiteralPath (${dir}) -Filter *.cmd -File -ErrorAction SilentlyContinue | Where-Object { [IO.File]::ReadAllText($_.FullName) -match $re })`,
    `  if ($c.Count -ne 1) { [Console]::Out.Write('-'); exit 0 }`,
    `  $f = $c[0].FullName`,
    `}`,
    `$s = [IO.File]::ReadAllText($f)`,
    `$k = Join-Path '${k}' ((Split-Path -Leaf $f) + '.orig')`,
    `if (-not (Test-Path -LiteralPath $k)) { [IO.File]::WriteAllText($k, $s, [Text.Encoding]::ASCII) }`,
    `[IO.File]::WriteAllText($f + '.ff-tmp', [regex]::Replace($s, $re, $to, 'IgnoreCase'), [Text.Encoding]::ASCII)`,
    `Move-Item -LiteralPath ($f + '.ff-tmp') -Destination $f -Force -ErrorAction Stop`,
    `[Console]::Out.Write($f)`,
  ].join('\n');
}

/** The listener log's job words (runnerUnits.ts IDLE and BUSY, after the line's [time level source] head). */
const PS_IDLE = `'\\] (WRITE LINE: .*: Job .* completed with result: |WRITE LINE: .*: Listening for Jobs|Skipping message Job\\.|finish job request for job )'`;
const PS_BUSY = `'\\] (Acknowledging runner request ''|Job request .* received\\.|WRITE LINE: .*: Running job: |Worker finished for job )'`;

/**
 * The Windows stop: TerminateProcess with exit code 0 (run-helper.cmd then stops), refused (exit 6, FFW-JOB-RUNNING) while
 * a Runner.Worker runs under the listener, its newest log's latest job word is not idle, or either cannot be read. The
 * helper is compiled first, so the checks run just before the end, a few milliseconds from it, not seconds.
 */
export function winStopScript(pid: number, root: string): string {
  const r = checkWin(root);
  const lines = winRelaunchScript(pid, 0).split('\n');
  const compiled = lines.indexOf(`'@`) + 1;
  if (compiled <= 0) throw new Error('the relaunch helper has changed shape');
  const refuse = (why: string) => `{ [Console]::Error.Write('FFW-JOB-RUNNING: ${why}'); exit 6 }`;
  return [
    ...lines.slice(0, compiled),
    `try { $w = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" -ErrorAction Stop | Where-Object { $_.Name -eq 'Runner.Worker.exe' }) } catch ${refuse('its worker processes could not be read')}`,
    `if ($w.Count) ${refuse('a Runner.Worker runs under it')}`,
    `$log = Get-ChildItem -LiteralPath '${r}\\_diag' -Filter 'Runner_*.log' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTimeUtc | Select-Object -Last 1`,
    `if (-not $log) ${refuse('its log could not be read')}`,
    `$word = $null`,
    `try { $a = [string[]](Get-Content -LiteralPath $log.FullName -Tail 400 -ErrorAction Stop); [Array]::Reverse($a); foreach ($l in $a) { if ($l -match ${PS_IDLE}) { $word = 'idle'; break }; if ($l -match ${PS_BUSY}) { $word = 'busy'; break } } } catch ${refuse('its log could not be read')}`,
    `if ($word -eq 'busy') ${refuse('its log says it took a job')}`,
    ...lines.slice(compiled),
  ].join('\n');
}

export interface MoveOpsInput {
  platform: PlacePlatform;
  workerRoot: string;
  uid: number;
  /** Runs a program; rejects with its stderr on a non-zero exit. */
  exec(cmd: string, args: string[]): Promise<string>;
  /** The .env (Windows) or nothing: the temp settings a runner in `to` gets (runnerEnv.ts wantedEnv), applied to the copy. */
  envFor?(to: string, text: string | undefined): string | undefined;
  /** Folders the copy needs once it is in place (its temp folder), made after it is renamed in. */
  dirsFor?(to: string): string[];
  /**
   * w7229 (Windows): run on the staging folder before the copy is made there; throws when a worker could write it (it reads
   * Low), so no copy is staged where a Low worker could plant a file in its bin.
   */
  stageCheck?(dir: string): Promise<void>;
  /**
   * w7229 (Windows): the backstop, run once the copy is renamed in, before anything starts it there: labels it Medium if it
   * came in Low anyway (lowIntegrity.ts keepRunnerMedium). A throw fails the copy, which then removes itself.
   */
  mediumFor?(to: string): Promise<void>;
}

/**
 * w7229: where a copy is made before it is renamed into ffu-runners: `<root>/tmp-daemon/runner-place`, the daemon's own
 * temp folder (w6000), on the root's volume and outside every worker fence (not in lowIntegrity.ts WORKER_CHILDREN, so
 * Medium on Windows). Before, it was `<root>/tmp/runner-place`, which workers write: a rename keeps the folder's Low label
 * (BEAST's ffu-beast, 2026-11-30, every job at Low), and a Low worker could plant a file in the staged bin before the
 * rename, which the move would then start at Medium (review w7230). w7241: the kept originals (unit files, plists, the
 * Startup file, the exported task) are kept here too, so no worker can edit the copy a person restores by hand. Put-back
 * copies (keepFailed) stay in `<root>/tmp/runner-place`: their registration files are deleted, nothing starts them, and
 * the worker-root clean-up sees them there. Exported for tests.
 */
export const stageDirOf = (workerRoot: string) => path.join(workerRoot, 'tmp-daemon', 'runner-place');

/** w7241: the move's state file (runnerPlace.ts), in the daemon's own temp folder, which no worker writes. */
export const placeStateFileOf = (workerRoot: string) => path.join(workerRoot, 'tmp-daemon', 'runner-place.json');

/**
 * w7241: reads and writes the move's state file. It was `<root>/tmp/runner-place.json` until w7241, which workers write:
 * a resumed move could read a step a worker changed. When only that old file is there, it is read once, written to the
 * new place and removed, so a move under way while the daemon updates carries on; one that does not parse is left where it
 * is and read as no move (as before), and the next step written goes to the new place. That look at the old place happens
 * once: a marker beside the state file (placeStateMarkerOf) closes it for good.
 */
/** w7241 review: once there, the old state file is never read. Kept out of the clean-up's temp-old rule like the state file. */
export const placeStateMarkerOf = (workerRoot: string) => path.join(workerRoot, 'tmp-daemon', 'runner-place.migrated');

export function placeStateStore<T>(workerRoot: string, log?: (line: string) => void) {
  const file = placeStateFileOf(workerRoot);
  const old = path.join(workerRoot, 'tmp', 'runner-place.json');
  const marker = placeStateMarkerOf(workerRoot);
  const parse = (f: string): T | undefined => {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8')) as T;
    } catch {
      return undefined;
    }
  };
  const parseText = (text: string | undefined): T | undefined => {
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      return undefined;
    }
  };
  const write = (s: T) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(s));
    fs.renameSync(`${file}.tmp`, file);
  };
  const mark = () => {
    try {
      if (fs.existsSync(marker)) return;
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, 'the old <root>/tmp/runner-place.json is never read again (w7241)\n');
    } catch {
      // not written: the old place is looked at again on the next read, as before
    }
  };
  return {
    file,
    marker,
    read(): T | undefined {
      if (fs.existsSync(file)) return parse(file);
      // w7241 review: the old place is looked at once per machine, then never again, not when no move ever ran
      // here and not after the clean-up ages the new file out (cleanup.ts keeps both out of temp-old, but be sure)
      if (fs.existsSync(marker)) return undefined;
      // w8259: <root>/tmp is the workers' to write: the old file is read only as a regular file (never through a link, never
      // waiting on a FIFO)
      const s = parseText(readRegularText(old));
      if (s !== undefined) {
        write(s);
        fs.rmSync(old, { force: true });
        log?.(`runner move: state file moved from ${old} to ${file} (w7241)`);
      }
      mark();
      return s;
    },
    write: (s: T) => {
      write(s);
      mark();
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** renameSync, tried again for a while when Windows (an antivirus scan of the fresh files) holds them. */
async function renameRetry(from: string, to: string) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw e;
      await sleep(2_000 * (i + 1));
    }
  }
}

/** The real operations on this machine. */
export function moveOps(o: MoveOpsInput): MoveOps {
  // w7241: originals kept where no worker writes (with the staged copy); put-back copies stay in <root>/tmp
  const failedDir = path.join(o.workerRoot, 'tmp', 'runner-place');
  const stage = stageDirOf(o.workerRoot);
  const keep = stage;
  const staged = (to: string) => path.join(stage, `${path.basename(to)}.copy`);
  const keepOrig = (file: string) => {
    fs.mkdirSync(keep, { recursive: true });
    const k = path.join(keep, `${path.basename(file)}.orig`);
    if (!fs.existsSync(k)) fs.copyFileSync(file, k);
    return k;
  };
  const ps = (script: string) => o.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  const cpOpts = { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false } as const;
  const copy = async (r: MoveRunner, to: string) => {
    checkFolder(r.root, o.platform);
    checkFolder(to, o.platform);
    if (fs.existsSync(to)) throw new Error(`${to} already exists`);
    // copied beside, then renamed in: a half copy in ffu-runners would look like a runner to the other modules
    fs.mkdirSync(stage, { recursive: true });
    await o.stageCheck?.(stage);
    const tmp = staged(to);
    await fs.promises.rm(tmp, { recursive: true, force: true });
    try {
      const top = path.resolve(r.root);
      // w8259: our own walk, not fs.promises.cp, which read through a file swapped for a link mid-copy, waited on a FIFO swapped
      // in and followed a junction (runnerCopy.ts)
      await copyRunnerFolder(top, tmp, { skipTop: NOT_COPIED });
      // w8255: the copy keeps links as links (their text), so a job could have planted one at .env: it is read only as a
      // regular file (a link or a FIFO behind one refuses the move, never read through or waited on; a junction refuses it
      // too) and written fresh (a new file, never through the name)
      const env = path.join(tmp, '.env');
      const read = readRegularFile(env);
      if ('refused' in read) throw new Error(`not moved: the runner's .env is not a regular file (${read.refused})`);
      const text = 'text' in read ? read.text : undefined;
      const swapped = text === undefined ? undefined : swapRoot(text, r.root, to, o.platform);
      const next = o.envFor ? o.envFor(to, swapped) : swapped;
      if (next !== undefined && next !== text) writeFresh(env, next);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      try {
        await renameRetry(tmp, to);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
        // another volume: copied whole beside the target, then renamed in
        const part = `${to}.part`;
        await fs.promises.rm(part, { recursive: true, force: true });
        await fs.promises.cp(tmp, part, cpOpts);
        await renameRetry(part, to);
        await fs.promises.rm(tmp, { recursive: true, force: true });
      }
    } catch (e) {
      await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      await fs.promises.rm(`${to}.part`, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
    try {
      for (const d of o.dirsFor?.(to) ?? []) fs.mkdirSync(d, { recursive: true });
      await o.mediumFor?.(to);
    } catch (e) {
      // a copy with its registration is never left in ffu-runners by a copy that failed
      await fs.promises.rm(to, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
  };
  const discard = async (to: string) => {
    await fs.promises.rm(staged(to), { recursive: true, force: true });
    await fs.promises.rm(`${to}.part`, { recursive: true, force: true });
    await fs.promises.rm(to, { recursive: true, force: true });
  };
  const keepFailed = async (to: string) => {
    const k = path.join(failedDir, `${path.basename(to)}.failed-${Date.now()}`);
    fs.mkdirSync(failedDir, { recursive: true });
    await renameRetry(to, k);
    for (const f of REGISTRATION_FILES) fs.rmSync(path.join(k, f), { force: true });
    return k;
  };
  const rewrite = (file: string, from: string, to: string) => {
    const text = fs.readFileSync(file, 'utf8');
    if (!namesRoot(text, from, o.platform) && namesRoot(text, to, o.platform)) return;
    const next = swapRoot(text, from, to, o.platform);
    if (next === text) throw new Error(`${file} does not name ${from}`);
    const t = `${file}.ff-tmp`;
    fs.writeFileSync(t, next);
    fs.renameSync(t, file);
  };
  // Linux and macOS: a stop refused while a Runner.Worker of the folder runs, or when the process list cannot be read (ps,
  // not pgrep: BSD's -a means ancestors and prints no command line, and pgrep's "none" is an exit code)
  const posixJobCheck = async (root: string) => {
    const out = await o.exec('ps', o.platform === 'darwin' ? ['-axo', 'pid=,command='] : ['-eo', 'pid=,args=']).catch((e: Error) => {
      throw new JobRunning(`the process list could not be read (${e.message})`);
    });
    if (out.split('\n').some((l) => /Runner\.Worker/.test(l) && l.includes(`${root}/`))) throw new JobRunning(`a job runs under ${root}`);
  };
  // Linux and macOS: the unit file or plist read, naming `from` (or done: naming `to`), XML on macOS
  const posixCheck = (r: MoveRunner, from: string) => {
    const f = r.unitFile;
    if (!f) throw new Error('no unit file or plist starts it');
    const text = fs.readFileSync(f, 'utf8');
    if (o.platform === 'darwin' && !/^\s*<\?xml/.test(text)) throw new Error(`${f} is not an XML plist`);
    if (!namesRoot(text, from, o.platform)) throw new Error(`${f} does not name ${from}`);
  };
  if (o.platform === 'win32') {
    return {
      copy,
      discard,
      keepFailed,
      check: async (_r, from, to) => void (await ps(winCheckScript(from, to))),
      repoint: async (_r, from, to) => {
        fs.mkdirSync(keep, { recursive: true });
        return `scheduled task ${(await ps(winRepointScript(from, to, checkWin(keep)))).trim()}`;
      },
      stop: async (r, pid) => {
        if (pid === undefined) return;
        await ps(winStopScript(pid, r.root)).catch((e: Error) => {
          const m = /FFW-JOB-RUNNING:? ?([^\r\n]*)/.exec(String(e.message));
          throw m ? new JobRunning(`listener pid ${pid}: ${m[1] || 'a job runs under it'}`) : e;
        });
      },
      start: async (_r, root) => (await ps(winStartScript(root))).trim() || 'started',
      swapOldStart: async (_r, from, to) => {
        fs.mkdirSync(keep, { recursive: true });
        const f = (await ps(winSwapStartupScript(from, to, checkWin(keep)))).trim();
        return f && f !== '-' ? f : undefined;
      },
    };
  }
  if (o.platform === 'linux') {
    const sc = (args: string[]) => o.exec('systemctl', ['--user', ...args]);
    return {
      copy,
      discard,
      keepFailed,
      check: async (r, from) => posixCheck(r, from),
      repoint: async (r, from, to) => {
        const f = r.unitFile!;
        keepOrig(f);
        rewrite(f, from, to);
        await sc(['daemon-reload']);
        return `unit ${path.basename(f)}`;
      },
      stop: async (r) => {
        await posixJobCheck(r.root);
        await sc(['stop', path.basename(r.unitFile!)]);
      },
      start: async (r) => {
        await sc(['start', path.basename(r.unitFile!)]);
        return `systemctl --user start ${path.basename(r.unitFile!)}`;
      },
    };
  }
  const job = (r: MoveRunner) => `gui/${o.uid}/${r.name}`;
  return {
    copy,
    discard,
    keepFailed,
    check: async (r, from) => posixCheck(r, from),
    repoint: async (r, from, to) => {
      const f = r.unitFile!;
      if (!/^\s*<\?xml/.test(fs.readFileSync(f, 'utf8'))) throw new Error(`${f} is not an XML plist`);
      keepOrig(f);
      rewrite(f, from, to);
      return `LaunchAgent ${path.basename(f)}`;
    },
    stop: async (r) => {
      await posixJobCheck(r.root);
      await o.exec('launchctl', ['bootout', job(r)]).catch(() => undefined);
    },
    start: async (r) => {
      // called only when neither folder listens: a job still loaded from the plist as it was is booted out first, so the
      // bootstrap loads the plist as it is now (a kickstart would restart the old definition)
      await o.exec('launchctl', ['bootout', job(r)]).catch(() => undefined);
      let last: unknown;
      for (let i = 0; i < 5; i++) {
        try {
          await o.exec('launchctl', ['bootstrap', `gui/${o.uid}`, r.unitFile!]);
          return `launchctl bootstrap ${r.unitFile}`;
        } catch (e) {
          last = e;
          // already loaded (a reboot or the old job came back): kickstart it instead
          const k = await o.exec('launchctl', ['kickstart', job(r)]).then(
            () => true,
            () => false,
          );
          if (k) return `launchctl kickstart ${job(r)}`;
          await sleep(3_000);
        }
      }
      throw last as Error;
    },
  };
}

// w7019 stage 2 (lothsahn, 2026-11-29, on BEAST's ffu runner in C:\Users\rydin\ffu-runner: "1. Yes move it. 2. Yes can
// delete one file 3. Go on BEAST"): the real operations that re-make an ffu runner found outside <root>/ffu-runners inside
// it, under its own registration, while it is idle (machine/runnerPlace.ts decides when). The runner's folder is copied, not
// moved: the old one stays as it was (nothing is written there), so pointing back is always possible, and its delete is a
// person's (BEAST's went to the ops worker with lothsahn's words). The registration (.runner, .credentials and, on Windows,
// .credentials_rsaparams, which DPAPI protects per user, not per folder) goes with the copy, so no registration token is
// needed and GitHub keeps one runner of that name: nothing shows offline.
//
// Per OS, what starts the runner is pointed at the new folder (the old folder's path replaced by the new one's):
// - Windows: its scheduled task's action (Set-ScheduledTask; the task found by its folder, as runnerRestartScript finds it).
//   The old listener is ended with exit code 0 (run-helper.cmd then stops for good, where 2 relaunches it), the task
//   started again, and, once the new listener has stayed up, the one Startup file named after the task that still starts
//   the old folder is deleted (lothsahn: "Yes can delete one file"): left, a logon would start a second listener on the
//   same registration.
// - Linux: its systemd user unit file (the original kept in <root>/tmp/runner-place/), daemon-reload; the old listener
//   ends with `systemctl --user stop` (runsvc.sh stops it cleanly), the unit is started again.
// - macOS: its LaunchAgent plist (XML; the original kept), the job booted out (SIGTERM: runsvc.sh stops cleanly) and
//   bootstrapped again from the plist.
import fs from 'node:fs';
import path from 'node:path';
import { winRelaunchScript } from './runnerEnv.ts';
import type { PlacePlatform } from './runnerPlace.ts';

/** What a runner is started by: Windows its folder alone (the task is found by it), Linux its unit file, macOS its plist. */
export interface MoveRunner {
  name: string;
  root: string;
  /** Linux: the unit file; macOS: the plist. */
  unitFile?: string;
}

export interface MoveOps {
  /** Copies the runner's folder to `to` (not its job, log or temp folders), with its paths in .env pointed at `to`. */
  copy(r: MoveRunner, to: string): Promise<void>;
  /** Points what starts the runner at `to` instead of `from`; answers what it changed ("scheduled task ffu-runner"). */
  repoint(r: MoveRunner, from: string, to: string): Promise<string>;
  /** Ends the old listener for good (it is idle): it does not relaunch itself. */
  stop(r: MoveRunner, pid: number | undefined): Promise<void>;
  /** Starts the runner from what starts it (now pointing at the new or, in recovery, the old folder). */
  start(r: MoveRunner, root: string): Promise<string>;
  /** Windows: deletes the one Startup file named after the task if it still starts `from`; answers its path, or undefined. */
  removeOldStart?(r: MoveRunner, from: string, to: string): Promise<string | undefined>;
}

/** The top-level folders of a runner that are not copied: its job folder, its logs and its temp folder. */
export const NOT_COPIED = new Set(['_work', '_diag', '_tmp']);

const winPath = /^[a-z]:\\[A-Za-z0-9 _.\\-]+$/i;

function checkWin(p: string): string {
  const w = p.replace(/\//g, '\\').replace(/\\+$/, '');
  if (!winPath.test(w)) throw new Error(`${p} is not a runner folder to move`);
  return w;
}

/** Text with every whole-path use of `from` replaced by `to` (Windows: not case sensitive). */
export function swapRoot(text: string, from: string, to: string, platform: PlacePlatform): string {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`${esc}(?![\\w.-])`, platform === 'win32' ? 'gi' : 'g'), () => to);
}

/** A PowerShell script that points the scheduled task starting `from` at `to`; it prints the task's name. */
export function winRepointScript(from: string, to: string): string {
  const f = checkWin(from);
  const t = checkWin(to);
  return [
    `$from = '${f}'; $to = '${t}'`,
    `$re = [regex]::Escape($from) + '(?![\\w.-])'`,
    `$t = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { (($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments) $($_.WorkingDirectory)" }) -join ' ') -match $re })`,
    `if ($t.Count -ne 1) { [Console]::Error.Write("$($t.Count) scheduled tasks start $from"); exit 3 }`,
    `$t = $t[0]`,
    // the task's own action objects changed in place (New-ScheduledTaskAction is a CIM call of its own; editing keeps the
    // action's every other property)
    `foreach ($a in $t.Actions) {`,
    `  if ($a.Execute) { $a.Execute = [regex]::Replace($a.Execute, $re, $to, 'IgnoreCase') }`,
    `  if ($a.Arguments) { $a.Arguments = [regex]::Replace($a.Arguments, $re, $to, 'IgnoreCase') }`,
    `  if ($a.WorkingDirectory) { $a.WorkingDirectory = [regex]::Replace($a.WorkingDirectory, $re, $to, 'IgnoreCase') }`,
    `}`,
    `Set-ScheduledTask -InputObject $t -ErrorAction Stop | Out-Null`,
    `[Console]::Out.Write($t.TaskName)`,
  ].join('\n');
}

/**
 * A PowerShell script that starts the scheduled task starting `root`, once the instance that ran the old listener has
 * ended (a task still running ignores a new start): waited for up to 30 s, then stopped (its listener is already gone).
 */
export function winStartScript(root: string): string {
  const r = checkWin(root);
  return [
    `$root = '${r}'`,
    `$re = [regex]::Escape($root) + '(?![\\w.-])'`,
    `$find = { Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { (($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments) $($_.WorkingDirectory)" }) -join ' ') -match $re } | Select-Object -First 1 }`,
    `$t = & $find`,
    `if (-not $t) { [Console]::Error.Write("no scheduled task starts $root"); exit 3 }`,
    `for ($i = 0; $i -lt 30 -and (& $find).State -eq 'Running'; $i++) { Start-Sleep -Seconds 1 }`,
    `if ((& $find).State -eq 'Running') { Stop-ScheduledTask -InputObject $t }`,
    `Start-ScheduledTask -InputObject $t`,
    `[Console]::Out.Write("scheduled task $($t.TaskName)")`,
  ].join('\n');
}

/**
 * A PowerShell script that deletes the user's Startup\<task>.cmd only when it names `from` and not `to`: that one file
 * (lothsahn: "Yes can delete one file"). It prints the deleted file's path, or nothing.
 */
export function winRemoveStartupScript(from: string, to: string, startupDir?: string): string {
  const f = checkWin(from);
  const t = checkWin(to);
  // the user's Startup folder; another only in a test (w7019's prototype ran this on LothDesktop with a folder of its own)
  const dir = startupDir === undefined ? `[Environment]::GetFolderPath('Startup')` : `'${checkWin(startupDir)}'`;
  return [
    `$from = '${f}'; $to = '${t}'`,
    `$re = [regex]::Escape($from) + '(?![\\w.-])'`,
    `$t = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { (($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments) $($_.WorkingDirectory)" }) -join ' ') -match ([regex]::Escape($to) + '(?![\\w.-])') } | Select-Object -First 1`,
    `if (-not $t -or $t.TaskName -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { exit 0 }`,
    `$f = Join-Path (${dir}) ($t.TaskName + '.cmd')`,
    `if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { exit 0 }`,
    `$s = Get-Content -LiteralPath $f -Raw`,
    `if ($s -match $re -and $s -notmatch ([regex]::Escape($to) + '(?![\\w.-])')) { Remove-Item -LiteralPath $f -Force -ErrorAction Stop; [Console]::Out.Write($f) }`,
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
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The real operations on this machine. */
export function moveOps(o: MoveOpsInput): MoveOps {
  const keep = path.join(o.workerRoot, 'tmp', 'runner-place');
  const keepOrig = (file: string) => {
    fs.mkdirSync(keep, { recursive: true });
    const k = path.join(keep, `${path.basename(file)}.orig`);
    if (!fs.existsSync(k)) fs.copyFileSync(file, k);
    return k;
  };
  const ps = (script: string) => o.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  const copy = async (r: MoveRunner, to: string) => {
    if (fs.existsSync(to)) throw new Error(`${to} already exists`);
    // copied beside, then renamed in: a half copy in ffu-runners would look like a runner to the other modules
    fs.mkdirSync(keep, { recursive: true });
    const tmp = path.join(keep, `${path.basename(to)}.copy`);
    await fs.promises.rm(tmp, { recursive: true, force: true });
    const top = path.resolve(r.root);
    await fs.promises.cp(r.root, tmp, {
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
      filter: (src) => !(path.dirname(path.resolve(src)) === top && NOT_COPIED.has(path.basename(src))),
    });
    const env = path.join(tmp, '.env');
    const text = fs.existsSync(env) ? fs.readFileSync(env, 'utf8') : undefined;
    const swapped = text === undefined ? undefined : swapRoot(text, r.root, to, o.platform);
    const next = o.envFor ? o.envFor(to, swapped) : swapped;
    if (next !== undefined && next !== text) fs.writeFileSync(env, next);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
      fs.renameSync(tmp, to);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      await fs.promises.cp(tmp, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  };
  const rewrite = (file: string, from: string, to: string) => {
    const text = fs.readFileSync(file, 'utf8');
    const next = swapRoot(text, from, to, o.platform);
    if (next === text) throw new Error(`${file} does not name ${from}`);
    const t = `${file}.ff-tmp`;
    fs.writeFileSync(t, next);
    fs.renameSync(t, file);
  };
  if (o.platform === 'win32') {
    return {
      copy,
      repoint: async (_r, from, to) => `scheduled task ${(await ps(winRepointScript(from, to))).trim()}`,
      stop: async (_r, pid) => {
        if (pid === undefined) return;
        await ps(winRelaunchScript(pid, 0));
      },
      start: async (_r, root) => (await ps(winStartScript(root))).trim() || 'started',
      removeOldStart: async (_r, from, to) => (await ps(winRemoveStartupScript(from, to))).trim() || undefined,
    };
  }
  if (o.platform === 'linux') {
    const sc = (args: string[]) => o.exec('systemctl', ['--user', ...args]);
    return {
      copy,
      repoint: async (r, from, to) => {
        const f = r.unitFile!;
        keepOrig(f);
        rewrite(f, from, to);
        await sc(['daemon-reload']);
        return `unit ${path.basename(f)}`;
      },
      stop: async (r) => {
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
    repoint: async (r, from, to) => {
      const f = r.unitFile!;
      if (!/^\s*<\?xml/.test(fs.readFileSync(f, 'utf8'))) throw new Error(`${f} is not an XML plist`);
      keepOrig(f);
      rewrite(f, from, to);
      return `LaunchAgent ${path.basename(f)}`;
    },
    stop: async (r) => {
      await o.exec('launchctl', ['bootout', job(r)]).catch(() => undefined);
    },
    start: async (r) => {
      let last: unknown;
      for (let i = 0; i < 5; i++) {
        try {
          await o.exec('launchctl', ['bootstrap', `gui/${o.uid}`, r.unitFile!]);
          return `launchctl bootstrap ${r.unitFile}`;
        } catch (e) {
          last = e;
          await sleep(3_000);
        }
      }
      throw last as Error;
    },
  };
}

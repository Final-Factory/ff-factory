// w8413: machines that run no CI runner, ffu's or the game's, ever: lothsahn's standing rule for LothLaptop ("LothLaptop takes
// no build or test work. It shuts off (overheats) when our work runs on it"). On 2026-12-05 its four ffu runners
// (ffu-lothlaptop-1..4, adopted by w7643 and w7959) ran four ffu gate builds at once, its CPU went to 93-94% (the portal's
// placement lines, 08:49-08:50Z), and it stopped answering at about 08:50:44Z; three gate jobs died with it.
//
// The rule lives here, in the daemon's own code, not in daemon.json or the portal's config: an update's machine standard heal
// raises daemon.json's runner modes again (shared/machineStandard.ts), and a portal hold lapses after 12 h without the portal
// (loadRunners.ts HOLD_LAPSE_MS) and resumes a suspended listener for 10 minutes a week (RECONNECT_AFTER_MS), when it may take
// a job. A machine named here:
//   - never starts, revives, adopts, places or re-points a runner: the daemon's RunnerEnv, LoadGate, host guard, RunnerAdopt,
//     RunnerPlace and RunnerStart are gated by noCiRunnersWhy (machine/daemon.ts), and RunnerUnits' hook restart (Linux;
//     its failed or stuck unit heal is not, so no Linux machine is in the table);
//   - stops the ones it finds under the worker root (NoCiRunners below, a first look 5 s after the daemon starts, then every
//     10 minutes): the registration files (REGISTRATION_FILES) of each runner are set aside under a .no-ci-w8413 name in the
//     same folder, so neither a task nor run.cmd can connect it; every Runner.Worker, then
//     Runner.Listener, whose path shows such a runner folder (bin\Runner.*.exe, run.cmd beside bin) is ended with its process
//     tree (a job's build tools too; the job then fails on GitHub). The scheduled tasks that start one are only reported,
//     never changed: Task Scheduler keeps them on C:, which w8413 never touches, and with the registration set aside a task
//     that starts one connects nothing. A runner outside the root is only reported. Nothing is deleted: to lift the rule, remove the table line, then rename
//     the files back (while the line is there, the next look sets them aside again). A listener the daemon cannot see the path of (one
//     run elevated or as a service) is counted and said, not ended.
// An operations runner (its folder holds benchRunners.ts OPS_RUNNER_MARK) is not a CI runner: it takes FF Factory's deploys,
// never a build or test job, and is left alone.
//
// The GitHub registrations themselves are removed by an organization admin (the vault's GitHub tokens read runners only,
// docs/vault.md "Self-hosted runners (organization)": Read-only). Until then they stay offline: GitHub gives a job only to an
// online runner, and removes a self-hosted runner that has not connected for 14 days by itself.
import { OPS_RUNNER_MARK } from './benchRunners.ts';

/** The machines that run no CI runner, by daemon id, with whose rule it is. Lifting one is a PR that removes its line. */
export const NO_CI_RUNNERS: Readonly<Record<string, string>> = {
  lothlaptop: 'lothsahn\'s standing rule: "LothLaptop takes no build or test work. It shuts off (overheats) when our work runs on it" (w8413)',
};

/**
 * w9541: the runners a machine in NO_CI_RUNNERS runs all the same, by folder name (the runner's name), and the .env caps the
 * look keeps on them. lothsahn, 2026-12-17: "Actually turn on all 4" (LothLaptop's ffu-lothlaptop-1..4). GitHub labels:
 * 3 and 4 `self-hosted, Windows, X64, ffu-windows, ffu`; 1 and 2 also `ffu-gpu` (their .env pins wgpu to the NVIDIA card,
 * WGPU_ADAPTER_NAME, never the Radeon iGPU; an organization admin removes the label in GitHub, an agent's token cannot).
 * No cap: lothsahn, 2026-12-17: "Just turn them on" and "If the laptop shuts off, it shuts off". The .env lifts the w7643
 * caps (FFU_BUILD_SLOTS 4, so all four build at once; 16 compile jobs; 32 test threads). On 2026-12-05 four builds at once
 * shut the laptop off (w8413); lothsahn took that risk.
 * Every other route (adopt, place, start entries, revive, start after a hold or a grow) stays off on the machine: the look
 * itself puts the registration back, sets those lines in the .env, and starts the runner through its own scheduled task when
 * no listener of it runs. It also logs the machine's thermal zones, CPU and free memory at each look (the laptop overheats).
 */
export interface CiRunnersAllowed {
  runners: readonly string[];
  env: readonly (readonly [string, string])[];
  why: string;
}
export const CI_RUNNERS_ALLOWED: Readonly<Record<string, CiRunnersAllowed>> = {
  lothlaptop: {
    runners: ['ffu-lothlaptop-1', 'ffu-lothlaptop-2', 'ffu-lothlaptop-3', 'ffu-lothlaptop-4'],
    env: [
      ['FFU_BUILD_SLOTS', '4'],
      ['FFU_BUILD_JOBS', '16'],
      ['CARGO_BUILD_JOBS', '16'],
      ['RUST_TEST_THREADS', '32'],
    ],
    why: 'lothsahn, 2026-12-17: "Actually turn on all 4" (w9541), then "Just turn them on" and "If the laptop shuts off, it shuts off": all 4 build at once, uncapped',
  },
};

/** The runners this machine runs despite NO_CI_RUNNERS (w9541), or undefined. */
export function ciRunnersAllowed(machine: string | undefined): CiRunnersAllowed | undefined {
  const id = machine?.toLowerCase();
  if (!id || !Object.hasOwn(NO_CI_RUNNERS, id) || !Object.hasOwn(CI_RUNNERS_ALLOWED, id)) return undefined;
  return CI_RUNNERS_ALLOWED[id];
}

/** w9541: the look comes every 2 minutes on a machine with allowed runners (a dead one starts again soon; a denser heat log). */
export const LOOK_ALLOWED_EVERY_MS = 2 * 60_000;
export function lookEveryMs(machine: string | undefined): number {
  return ciRunnersAllowed(machine) ? LOOK_ALLOWED_EVERY_MS : LOOK_EVERY_MS;
}

/** Why this machine runs no CI runner, or undefined when it may run them. */
export function noCiRunnersWhy(machine: string | undefined): string | undefined {
  const id = machine?.toLowerCase();
  return id && Object.hasOwn(NO_CI_RUNNERS, id) ? NO_CI_RUNNERS[id] : undefined;
}

/** The suffix a set-aside registration file gets (a second set-aside the same file adds the time after it). */
export const SET_ASIDE = '.no-ci-w8413';
/** The registration files a runner connects with. */
export { REGISTRATION_FILES } from './runnerMove.ts';
import { REGISTRATION_FILES } from './runnerMove.ts';
import { TASK_IS_HEADLESS } from './runnerStart.ts';
/** How deep below <root>\\sandboxes the script looks for an ffu-runners folder (runnerAdopt.ts SEARCH_DEPTH's). */
export const WALK_DEPTH = 4;
/** The first look after the daemon starts, then the period. */
export const FIRST_LOOK_MS = 5_000;
export const LOOK_EVERY_MS = 10 * 60_000;

/** A worker root the script takes: a plain path on a drive letter (a whitelist, as hostGuard.ts runnerRestartScript's). */
export function plainWinRoot(root: string): string | undefined {
  const win = root.replace(/\//g, '\\').replace(/\\+$/, '');
  return /^[a-z]:\\[A-Za-z0-9 _.\\-]+$/i.test(win) ? win : undefined;
}

/**
 * The Windows script: find this machine's runners (the folders under <root>\ffu-runners and any ffu-runners up to WALK_DEPTH
 * folders below <root>\sandboxes that hold a registration or a listener, and the folder of every Runner.Listener or
 * Runner.Worker that runs, wherever it is), set each registration under the root aside, end each listener and worker under
 * the root, and report (never change) each scheduled task that starts one. An operations runner's folder and tasks are
 * skipped. One tab-separated line per thing it did or saw: task-left, tasks-failed, stopped, stop-failed, set-aside (from, to),
 * set-aside-failed, outside, unseen; and a last `runners` line with how many runner folders it found. Prints nothing else,
 * exits 0 unless PowerShell itself fails.
 */
export function noCiScript(root: string, o: { filesOnly?: boolean; allow?: CiRunnersAllowed; spare?: readonly string[] } = {}): string {
  const win = plainWinRoot(root);
  if (!win) throw new Error(`${root} is not a plain worker root on a drive letter`);
  // w9541: the allowed runners' names and .env caps go into the script as literals, so each is checked first
  const allow = o.allow?.runners ?? [];
  const env = o.allow?.env ?? [];
  // w9551: the runners the ci_runners setting scaled down: left as they are (no set-aside, no kill, no start); the daemon's
  // load gate drains them (machine/loadRunners.ts), so a job running on one finishes
  const spare = (o.spare ?? []).filter((n) => !allow.includes(n));
  for (const n of [...allow, ...spare]) if (!/^[A-Za-z0-9._-]+$/.test(n)) throw new Error(`${n} is not a plain runner name`);
  for (const [k, v] of env) if (!/^[A-Z][A-Z0-9_]*$/.test(k) || !/^[A-Za-z0-9._-]*$/.test(v)) throw new Error(`${k}=${v} is not a plain .env line`);
  // filesOnly: the runner folders under the root and their registrations, no process and no task (the Windows test's: on
  // GitHub's runner the tasks and the listener are CI's own)
  const all = !o.filesOnly;
  return [
    `$ErrorActionPreference = 'Continue'`,
    `$root = '${win}'`,
    `$mark = '${OPS_RUNNER_MARK}'`,
    `function IsOps($d) { $d -and (Test-Path -LiteralPath (Join-Path $d $mark)) }`,
    `function Under($d) { $d.StartsWith($root + '\\', [StringComparison]::OrdinalIgnoreCase) }`,
    // w9541: a runner the machine runs all the same, by its folder's name, under the root only
    `$allow = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)`,
    ...allow.map((n) => `[void]$allow.Add('${n}')`),
    `function Allowed($d) { (Under $d) -and $allow.Contains((Split-Path $d -Leaf)) }`,
    `$spare = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)`,
    ...spare.map((n) => `[void]$spare.Add('${n}')`),
    `function Spared($d) { (Under $d) -and $spare.Contains((Split-Path $d -Leaf)) }`,
    `$dirs = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)`,
    `$ops = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)`,
    // the runner homes: <root>\ffu-runners and any ffu-runners up to ${WALK_DEPTH} folders below <root>\sandboxes (w7643's
    // were in a worker's folder), walked by hand so a junction or symlink is never followed
    `$homes = @(Join-Path $root 'ffu-runners')`,
    `$walk = New-Object 'System.Collections.Generic.Queue[object]'`,
    `$walk.Enqueue(@{ p = (Join-Path $root 'sandboxes'); n = 0 })`,
    `while ($walk.Count) {`,
    `  $w = $walk.Dequeue()`,
    `  foreach ($c in @(Get-ChildItem -LiteralPath $w.p -Directory -ErrorAction SilentlyContinue)) {`,
    `    if ($c.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }`,
    `    if ($c.Name -eq 'ffu-runners') { $homes += $c.FullName } elseif ($w.n -lt ${WALK_DEPTH - 1}) { $walk.Enqueue(@{ p = $c.FullName; n = $w.n + 1 }) }`,
    `  }`,
    `}`,
    `foreach ($h in $homes) { foreach ($c in @(Get-ChildItem -LiteralPath $h -Directory -ErrorAction SilentlyContinue)) {`,
    `  if ($c.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }`,
    `  if (IsOps $c.FullName) { [void]$ops.Add($c.FullName); continue }`,
    `  if ((Test-Path -LiteralPath (Join-Path $c.FullName '.runner')) -or (Test-Path -LiteralPath (Join-Path $c.FullName '.runner_migrated')) -or (Test-Path -LiteralPath (Join-Path $c.FullName 'bin\\Runner.Listener.exe'))) { [void]$dirs.Add($c.FullName) }`,
    `} }`,
    // the folder of every listener and worker that runs (a runner outside the root too): <folder>\bin\Runner.*.exe with a
    // run.cmd beside bin, and not an operations runner's
    all ? `$all = @(Get-Process -Name Runner.Listener,Runner.Worker -ErrorAction SilentlyContinue)` : `$all = @()`,
    `$procs = @()`,
    `$unseen = 0`,
    `foreach ($p in $all) {`,
    `  if (-not $p.Path) { $unseen++; continue }`,
    `  $bin = Split-Path $p.Path -Parent; $d = Split-Path $bin -Parent`,
    `  if ((Split-Path $bin -Leaf) -notmatch '^bin(\\.[\\d.]+)?$' -or -not (Test-Path -LiteralPath (Join-Path $d 'run.cmd'))) { $unseen++; continue }`,
    `  if (IsOps $d) { [void]$ops.Add($d); continue }`,
    `  [void]$dirs.Add($d); $procs += @{ p = $p; d = $d }`,
    `}`,
    // 1. set each registration under the root aside, never deleted (a folder outside the root is only reported)
    `foreach ($d in $dirs) {`,
    `  if (-not (Under $d)) { "outside\`t$d"; continue }`,
    // w9541: an allowed runner's set-aside registration is put back (only where the file itself is missing), and its .env
    // gets the caps: each key's lines dropped and the wanted line added, written only when that changes the file
    `  if (Spared $d) { continue }`,
    `  if (Allowed $d) {`,
    `    foreach ($n in ${REGISTRATION_FILES.map((f) => `'${f}'`).join(',')}) {`,
    `      $f = Join-Path $d $n; $from = $f + '${SET_ASIDE}'`,
    `      if ((Test-Path -LiteralPath $f) -or -not (Test-Path -LiteralPath $from -PathType Leaf)) { continue }`,
    `      try { Move-Item -LiteralPath $from -Destination $f -ErrorAction Stop; "restored\`t$from\`t$f" } catch { "restore-failed\`t$from\`t$($_.Exception.Message)" }`,
    `    }`,
    `    $e = Join-Path $d '.env'`,
    `    $old = @(); if (Test-Path -LiteralPath $e -PathType Leaf) { $old = @(Get-Content -LiteralPath $e) }`,
    `    $want = @(${env.map(([k, v]) => `'${k}=${v}'`).join(',')})`,
    `    $keys = @($want | ForEach-Object { ($_ -split '=', 2)[0] + '=' })`,
    `    $new = @($old | Where-Object { $l = $_; -not ($keys | Where-Object { $l.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }) }) + $want`,
    `    if ($want.Count -and (($old -join "\`n") -ne ($new -join "\`n"))) {`,
    `      try { [IO.File]::WriteAllLines($e, [string[]]$new, (New-Object Text.UTF8Encoding $false)); "env\`t$d\`t$($want -join ' ')" } catch { "env-failed\`t$d\`t$($_.Exception.Message)" }`,
    `    }`,
    `    continue`,
    `  }`,
    `  foreach ($n in ${REGISTRATION_FILES.map((f) => `'${f}'`).join(',')}) {`,
    `    $f = Join-Path $d $n`,
    `    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { continue }`,
    `    $to = $f + '${SET_ASIDE}'`,
    `    if (Test-Path -LiteralPath $to) { $to = $to + '-' + (Get-Date).ToUniversalTime().ToString('yyyyMMddHHmmss') }`,
    `    try { Move-Item -LiteralPath $f -Destination $to -ErrorAction Stop; "set-aside\`t$f\`t$to" } catch { "set-aside-failed\`t$f\`t$($_.Exception.Message)" }`,
    `  }`,
    `}`,
    // 2. end each listener and worker of the folders under the root (after the set-aside, so one that relaunches finds no
    // registration), each with its whole process tree (taskkill /T): a job's build tools run as children of Runner.Worker
    // and would go on heating the computer after the worker alone was ended. Workers first, then listeners, so a listener's
    // tree kill finds no worker gone already; Stop-Process only where taskkill fails. A runner outside the root is only
    // reported (the set-aside's "outside" line): nothing outside the install folder is touched.
    `foreach ($q in @($procs | Sort-Object { if ($_.p.Name -eq 'Runner.Worker') { 0 } else { 1 } })) {`,
    `  $p = $q.p`,
    `  if (-not (Under $q.d) -or (Allowed $q.d) -or (Spared $q.d)) { continue }`,
    `  if ($p.HasExited) { "stopped\`t$($p.Name)\`t$($p.Id)\`t$($q.d)"; continue }`,
    `  $out = & taskkill.exe /PID $p.Id /T /F 2>&1`,
    `  if ($LASTEXITCODE -eq 0) { "stopped\`t$($p.Name)\`t$($p.Id)\`t$($q.d)"; continue }`,
    `  try { Stop-Process -Id $p.Id -Force -ErrorAction Stop; "stopped\`t$($p.Name)\`t$($p.Id)\`t$($q.d)" } catch { "stop-failed\`t$($p.Name)\`t$($p.Id)\`t$(@($out)[0]) / $($_.Exception.Message)" }`,
    `}`,
    // 3. the scheduled tasks that start one: their action names one of the folders, or a runner's run.cmd or listener;
    // never one that names an operations runner's folder (its folder is in Arguments: conhost ... cd /d <folder> &&
    // run.cmd). Reported, never changed: Task Scheduler's store is on C:, which w8413 never touches, and once the
    // registration is set aside a task that starts one connects nothing (and the next look ends what it started). Last, so
    // a Task Scheduler that hangs never keeps the set-aside or the kill from running.
    `$tasks = @()`,
    `$started = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)`,
    all
      ? `$tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue -ErrorVariable te); if ($te) { "tasks-failed\`t$(@($te)[0].Exception.Message)" }`
      : `# no tasks in the files-only form`,
    `$esc = { param($d) [regex]::Escape($d) + '(?![\\w.-])' }`,
    `foreach ($t in $tasks) {`,
    `  $a = (($t.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments) $($_.WorkingDirectory)" }) -join ' ')`,
    `  $isOps = $false`,
    `  foreach ($d in $ops) { if ($a -match (& $esc $d)) { $isOps = $true; break } }`,
    `  if ($isOps) { continue }`,
    `  $hit = $false`,
    `  $sp = $false; foreach ($d in $dirs) { if ((Spared $d) -and ($a -match (& $esc $d))) { $sp = $true; break } }`,
    `  if ($sp) { continue }`,
    // w9541: an allowed runner's task is its start route: run (never changed) when no listener of it runs
    ...(allow.length
      ? [
          `  $mine = $null`,
          `  foreach ($d in $dirs) { if ((Allowed $d) -and ($a -match (& $esc $d))) { $mine = $d; break } }`,
          `  if ($mine) {`,
          `    $live = @($procs | Where-Object { $_.d -eq $mine -and -not $_.p.HasExited })`,
          `    if ($t.State -eq 'Disabled') { "start-failed\`t$mine\`ttask $($t.TaskPath)$($t.TaskName) is disabled" }`,
          `    elseif (-not $live.Count -and $t.State -ne 'Running' -and (Test-Path -LiteralPath (Join-Path $mine '.runner'))) { try { if (${TASK_IS_HEADLESS} -or -not (Test-Path -LiteralPath (Join-Path $mine 'run.cmd'))) { Start-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName -ErrorAction Stop } else { Start-Process -FilePath 'conhost.exe' -ArgumentList ('--headless cmd.exe /c "' + (Join-Path $mine 'run.cmd') + '"') -WorkingDirectory $mine -ErrorAction Stop }; "started\`t$mine\`t$($t.TaskPath)$($t.TaskName)" } catch { "start-failed\`t$mine\`t$($_.Exception.Message)" } }`,
          `    [void]$started.Add($mine); continue`,
          `  }`,
        ]
      : []),
    `  foreach ($d in $dirs) { if ((Under $d) -and -not (Allowed $d) -and ($a -match (& $esc $d))) { $hit = $true; break } }`,
    `  if (-not $hit) { $hit = ($a -match [regex]::Escape($root + '\\')) -and ($a -match '(?i)Runner\\.Listener\\.exe|\\\\ffu-runners\\\\') }`,
    `  if ($hit -and $t.State -ne 'Disabled') { "task-left\`t$($t.TaskPath)$($t.TaskName)" }`,
    `}`,
    // w9541: an allowed runner with no task that names it has no start route
    all && allow.length
      ? `foreach ($d in $dirs) { if ((Allowed $d) -and -not $started.Contains($d) -and -not ($procs | Where-Object { $_.d -eq $d })) { "no-task\`t$d" } }`
      : `# no allowed runners`,
    // w9541: the heat and the headroom, where runners run (the laptop overheats): thermal zones (kelvin), their passive
    // limit and throttle reasons, CPU busy and free memory
    all && allow.length
      ? `try { foreach ($c in @((Get-Counter -Counter '\\Thermal Zone Information(*)\\Temperature','\\Thermal Zone Information(*)\\% Passive Limit','\\Thermal Zone Information(*)\\Throttle Reasons','\\Processor(_Total)\\% Processor Time','\\Memory\\Available MBytes' -ErrorAction Stop).CounterSamples)) { "health\`t$($c.Path)\`t$([math]::Round($c.CookedValue, 1))" } } catch { "health-failed\`t$($_.Exception.Message)" }`
      : `# no health counters`,
    `if ($unseen) { "unseen\`t$unseen" }`,
    `"runners\`t$($dirs.Count)"`,
  ].join('\n');
}

/** w9541: the health counters in one line: each thermal zone in °C with its passive limit and throttle reasons, CPU %, free memory. */
export function healthLine(h: [string, number][]): string {
  const zones = new Map<string, { t?: number; p?: number; r?: number }>();
  const parts: string[] = [];
  for (const [p, v] of h) {
    const m = /thermal zone information\(([^)]*)\)\\(temperature|% passive limit|throttle reasons)$/i.exec(p);
    if (m) {
      const z = zones.get(m[1]) ?? {};
      if (/^temp/i.test(m[2])) z.t = v;
      else if (m[2].startsWith('%')) z.p = v;
      else z.r = v;
      zones.set(m[1], z);
    } else if (/% processor time$/i.test(p)) parts.push(`CPU ${Math.round(v)}%`);
    else if (/available mbytes$/i.test(p)) parts.push(`${(v / 1024).toFixed(1)} GB memory free`);
  }
  const z = [...zones].map(([n, x]) => `${n.replace(/^.*\\/, '')} ${x.t === undefined ? '?' : (x.t - 273.15).toFixed(1)} °C passive ${x.p ?? '?'}% throttle ${x.r ?? '?'}`);
  return [...z, ...parts].join(', ') || 'no counters';
}

/** What one look did, read from the script's lines. */
export interface NoCiLook {
  runners: number;
  did: string[];
  failed: string[];
  /** What it could not look at or act on (listeners without a path, tasks it could not list, folders outside the root). */
  blind: string[];
  /** w9541: the heat and headroom counters (path, value), where allowed runners run. */
  health: [string, number][];
}

export function parseNoCiOut(out: string): NoCiLook {
  const look: NoCiLook = { runners: 0, did: [], failed: [], blind: [], health: [] };
  for (const raw of out.split(/\r?\n/)) {
    const f = raw.trim().split('\t');
    const what = f[0];
    if (what === 'runners') look.runners = Number(f[1]) || 0;
    else if (what === 'stopped') look.did.push(`ended ${f[1]} ${f[2]} in ${f[3]}`);
    else if (what === 'set-aside') look.did.push(`set ${f[1]} aside as ${f[2] || f[1] + SET_ASIDE}`);
    else if (what === 'unseen') look.blind.push(`${f[1]} Runner.Listener or Runner.Worker process(es) whose folder this daemon cannot see (run elevated, as a service, or not in a runner's bin folder) were not ended`);
    else if (what === 'task-left') look.blind.push(`scheduled task ${f[1]} starts a runner: left enabled (Task Scheduler keeps it on C:, which this never changes); with its registration set aside it connects nothing, and the next look ends what it starts`);
    else if (what === 'tasks-failed') look.blind.push(`could not list the scheduled tasks: ${f.slice(1).join(' ')}`);
    else if (what === 'outside') look.blind.push(`runner folder ${f[1]} is outside the worker root: its listener left running and its registration left as it is (nothing outside the install folder is touched)`);
    else if (what === 'restored') look.did.push(`put ${f[1]} back as ${f[2]} (an allowed runner)`);
    else if (what === 'env') look.did.push(`set ${f[2]} in ${f[1]}\\.env`);
    else if (what === 'started') look.did.push(`started ${f[1]} through its task ${f[2]}`);
    else if (what === 'no-task') look.blind.push(`allowed runner ${f[1]} has no scheduled task that names it, so nothing starts it (a person runs its run.cmd, or re-adds its task)`);
    else if (what === 'health' && f[1]) look.health.push([f[1], Number(f[2])]);
    else if (what === 'health-failed') look.blind.push(`could not read the thermal and load counters: ${f.slice(1).join(' ')}`);
    else if (['stop-failed', 'set-aside-failed', 'restore-failed', 'start-failed', 'env-failed'].includes(what)) look.failed.push(f.slice(1).join(' '));
  }
  return look;
}

export interface NoCiRunnersDeps {
  machine: string | undefined;
  platform: NodeJS.Platform;
  root: string | undefined;
  /** Runs a PowerShell script; resolves with its exit code and output. */
  powershell(script: string): Promise<{ code: number; out: string; err: string }>;
  log(line: string): void;
  /**
   * w9551: the ci_runners setting's plan for this machine's runners, by folder name: `on` run (as CI_RUNNERS_ALLOWED's did),
   * `off` are left to the load gate's drain. Undefined until the portal's first plan: CI_RUNNERS_ALLOWED holds then.
   */
  plan?(): { on: string[]; off: string[] } | undefined;
}

/**
 * w9551: the runners the look runs and spares: the setting's plan when there is one (its on runners with the machine's .env
 * caps, CI_RUNNERS_ALLOWED's env), else CI_RUNNERS_ALLOWED as before. The rest are set aside and ended, as w8413 says.
 */
export function lookAllow(machine: string | undefined, plan: { on: string[]; off: string[] } | undefined): { allow?: CiRunnersAllowed; spare: string[] } {
  const base = ciRunnersAllowed(machine);
  if (!plan) return { allow: base, spare: [] };
  const allow = plan.on.length ? { runners: plan.on, env: base?.env ?? [], why: 'the ci_runners setting (w9551)' } : undefined;
  return { allow, spare: plan.off };
}

/** The daemon's look at a machine that runs no CI runner (w8413): sets aside and ends what it finds under the worker root, says what it did and saw. */
export class NoCiRunners {
  private readonly d: NoCiRunnersDeps;
  private saidIdle = false;
  private saidSkip = false;
  private lastFail = '';
  private said = new Set<string>();
  private running = false;
  constructor(d: NoCiRunnersDeps) {
    this.d = d;
  }

  /** Whether this machine runs no CI runner. */
  get on(): boolean {
    return !!noCiRunnersWhy(this.d.machine);
  }

  async tick(): Promise<NoCiLook | undefined> {
    const why = noCiRunnersWhy(this.d.machine);
    if (!why || this.running) return undefined;
    const say = (line: string) => this.d.log(`no ci runners: ${line}`);
    const win = this.d.platform === 'win32' && this.d.root ? plainWinRoot(this.d.root) : undefined;
    if (!win) {
      if (!this.saidSkip) say(`${this.d.machine} runs no CI runner (${why}), but this daemon cannot look for one here (${this.d.platform === 'win32' ? `worker root ${this.d.root ?? 'unset'} is not a plain path on a drive letter` : `not Windows`}); the daemon's start, adopt and placement routes start none, but a runner unit or a person may still start one here`);
      this.saidSkip = true;
      return undefined;
    }
    this.running = true;
    try {
      const { allow, spare } = lookAllow(this.d.machine, this.d.plan?.());
      const r = await this.d.powershell(noCiScript(win, { allow, spare }));
      if (r.code !== 0) {
        const text = (r.err || r.out || `exit ${r.code}`).trim().slice(0, 300);
        if (text !== this.lastFail) say(`the look failed: ${text}; tried again in ${LOOK_EVERY_MS / 60_000} min`);
        this.lastFail = text;
        return undefined;
      }
      this.lastFail = '';
      const look = parseNoCiOut(r.out);
      for (const x of look.did) say(`${x} (${why})`);
      // a failure or a blind spot is said once while it lasts, not every 10 minutes
      const now = new Set<string>();
      for (const x of look.failed) now.add(`could not: ${x.slice(0, 300)}; tried again every ${LOOK_EVERY_MS / 60_000} min`);
      for (const x of look.blind) now.add(x.slice(0, 300));
      for (const x of now) if (!this.said.has(x)) say(x);
      this.said = now;
      if (look.health.length) say(`health: ${healthLine(look.health)}`);
      const quiet = !look.did.length && !look.failed.length;
      const allowed = `${allow ? `; it runs ${allow.runners.join(' and ')} all the same (${allow.why})` : ''}${spare.length ? `; ${spare.join(' and ')} scaled down by ci_runners (drained, not ended)` : ''}`;
      if (quiet && !this.saidIdle) say(`${this.d.machine} runs no CI runner (${why})${allowed}: ${look.runners} runner folder(s) here, ${look.blind.length ? 'those under the worker root can neither start nor connect (see the lines above for what it could not see or reach)' : allow ? 'the others can neither start nor connect' : 'none can start or connect'}`);
      this.saidIdle = quiet;
      return look;
    } catch (e) {
      say(`the look failed: ${(e as Error).message.slice(0, 300)}`);
      return undefined;
    } finally {
      this.running = false;
    }
  }
}

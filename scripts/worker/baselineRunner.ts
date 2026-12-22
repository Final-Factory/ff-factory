/**
 * The baseline runner (w7248; docs/worker-install.md "The baseline runner (w7248)"). lothsahn: "Build a small root/SYSTEM
 * baseline runner on every OS, installed once, that fetches ff-factory main itself and takes no input from workers", and
 * "On main is enough" (no signature check beyond GitHub's own archive of main's commit).
 *
 * Installed once by the installer's administrator step (Windows: the elevated step, the SYSTEM task FFFactoryBaseline over
 * baselineRunner.ps1 in <ProgramData>\FFFactoryBaseline; Linux: the sudo step baselineStep.sh, ffw-baseline.timer over
 * baselineRunner.sh in /usr/local/libexec/ffw-baseline; macOS: the same step, the LaunchDaemon com.finalfactory.baseline over
 * it in /Library/Application Support/FFFactoryBaseline). It runs at boot and every hour, reads main's commit, that commit's
 * deploy/baseline-runner.conf and its code, and takes nothing from a worker: no argument, no file a worker can write.
 *
 * WARN: it records what it WOULD run as SYSTEM or root (its `status` file, world-readable), and the update says it would
 * then have skipped the administrator prompt. ENFORCE (w7327, Windows only): the runner also runs the fetched commit's own
 * baselineEnforce.ts as SYSTEM (the read log task's refresh and the runner's own, nothing else), and `status` says what it
 * made. Linux and macOS stay warn until review w7275 N1 is settled. Turning enforce on for a machine is a PR of its own.
 *
 * Elevated, this module is in ELEVATED_CODE (elevatedRoute.ts): it imports node's own modules and readLogTask.ts only.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { READ_LOG_TASK_SDDL, machineProgramData, readLogTaskPrepPs, shared, type Run } from './readLogTask.ts';

export const BASELINE_TASK = 'FFFactoryBaseline';
export const BASELINE_DIR_NAME = 'FFFactoryBaseline';
export const LINUX_BASELINE_DIR = '/usr/local/libexec/ffw-baseline';
export const LINUX_BASELINE_UNIT = '/etc/systemd/system/ffw-baseline.service';
export const LINUX_BASELINE_TIMER = '/etc/systemd/system/ffw-baseline.timer';
export const MAC_BASELINE_DIR = '/Library/Application Support/FFFactoryBaseline';
export const MAC_BASELINE_LABEL = 'com.finalfactory.baseline';
export const MAC_BASELINE_PLIST = `/Library/LaunchDaemons/${MAC_BASELINE_LABEL}.plist`;

export const RUNNER_PS1_SRC = path.join(import.meta.dirname, 'baselineRunner.ps1');
export const RUNNER_SH_SRC = path.join(import.meta.dirname, 'baselineRunner.sh');
export const BASELINE_STEP_SRC = path.join(import.meta.dirname, 'baselineStep.sh');

/**
 * w7327: the lines of server/agentNodePin.ts's AGENT_NODE the Windows runner reads (version, the zip's name and SHA-256, and
 * node.exe's SHA-256), each once, anchored to its own line. baselineRunner.ps1 holds the same expressions ($PinRe); a test
 * runs these over the real file and checks the .ps1 carries each, so the two cannot drift.
 */
export const NODE_PIN_RE = {
  version: /^\s*version:\s*'(v[0-9]+\.[0-9]+\.[0-9]+)',\s*$/m,
  zip: /^\s*zip:\s*'(node-v[0-9]+\.[0-9]+\.[0-9]+-win-x64\.zip)',\s*$/m,
  sha256: /^\s*sha256:\s*'([0-9a-f]{64})',\s*$/m,
  exeSha256: /^\s*exeSha256:\s*'([0-9a-f]{64})',\s*$/m,
} as const;

/** A machine name the runner takes (runner.conf `machine=`, deploy/baseline-runner.conf `machine <name> <mode>`). */
export const MACHINE_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export type BaselineMode = 'off' | 'warn' | 'enforce';
const MODES: BaselineMode[] = ['off', 'warn', 'enforce'];

/** The runner as this install has it: its bytes, SHA-256 and the name of its copy (runner-<first 12>.ps1 or .sh). */
export function runnerFile(platform: NodeJS.Platform = process.platform, src = platform === 'win32' ? RUNNER_PS1_SRC : RUNNER_SH_SRC): { source: Buffer; sha: string; name: string } {
  const source = fs.readFileSync(src);
  const sha = crypto.createHash('sha256').update(source).digest('hex');
  return { source, sha, name: `runner-${sha.slice(0, 12)}.${platform === 'win32' ? 'ps1' : 'sh'}` };
}

/**
 * The mode deploy/baseline-runner.conf gives a machine, as the runners read it: its `machine <name> <mode>` line (the last),
 * else `default <mode>`, else off; anything but off, warn or enforce is off. No file (undefined) is off. An `all <mode>`
 * line (the last) caps every machine whatever its name (w7327, review w7275 N2): `all off` stops every runner from this
 * one on (an older runner ignores `all`; `default off` with no `machine` line stops it).
 */
export function repoMode(text: string | undefined, machine: string): BaselineMode {
  if (text === undefined) return 'off';
  let d = '';
  let m = '';
  let a = '';
  for (const l of text.split(/\r?\n/)) {
    const dm = /^default\s+([a-z]+)\s*$/.exec(l);
    if (dm) d = dm[1]!;
    const am = /^all\s+([a-z]+)\s*$/.exec(l);
    if (am) a = am[1]!;
    const mm = /^machine\s+(\S+)\s+([a-z]+)\s*$/.exec(l);
    if (mm && mm[1] === machine) m = mm[2]!;
  }
  const ok = (v: string): BaselineMode => (MODES.includes(v as BaselineMode) ? (v as BaselineMode) : 'off');
  const v = ok(m || d || 'off');
  return a ? lowerMode(v, ok(a)) : v;
}

/** The lower of two modes: the mode a runner acts on (its machine's cap and the repo's). */
export function lowerMode(a: BaselineMode, b: BaselineMode): BaselineMode {
  return MODES.indexOf(a) <= MODES.indexOf(b) ? a : b;
}

/**
 * runner.conf's text: this machine's name and the mode set at the machine, both kept from the old file (a new one: the name
 * given and warn). The name is kept (w7327, review w7275 N2): the name given comes from root.json, which a worker can write,
 * so an elevated step never renames a machine whose runner already has a name; only the first install names it. Whatever the
 * name, `all off` in deploy/baseline-runner.conf stops the runner (see repoMode).
 */
export function runnerConf(machine: string, old?: string): string {
  if (!MACHINE_RE.test(machine)) throw new Error(`"${machine}" is not a machine name the baseline runner takes`);
  const kept = /^mode=(off|warn|enforce)\s*$/m.exec(old ?? '')?.[1] ?? 'warn';
  const had = /^machine=(\S+)\s*$/m.exec(old ?? '')?.[1];
  const name = had && MACHINE_RE.test(had) ? had : machine;
  return `# FF Factory's baseline runner (w7248): this machine's name, and the most it may do (off, warn or enforce).\n# Administrators' alone. The mode acted on is the lower of this and deploy/baseline-runner.conf on ff-factory main.\nmachine=${name}\nmode=${kept}\n`;
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The task: SYSTEM, at boot and every hour (IgnoreNew: one at a time), at most an hour a run. Its rights are the read log
 * task's (READ_LOG_TASK_SDDL): signed-in users may read it, nobody but administrators may run or change it, so no worker
 * starts it, and its action takes no argument a worker gives.
 */
export function baselineTaskXml(powershell: string, runner: string): string {
  if (!/^[A-Za-z]:\\[^"]+\\powershell\.exe$/i.test(powershell)) throw new Error(`"${powershell}" is not a full path to powershell.exe`);
  if (!/^[A-Za-z]:\\[^"]+\\runner-[0-9a-f]{12}\.ps1$/.test(runner)) throw new Error(`"${runner}" is not a runner-<hash>.ps1 path`);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <SecurityDescriptor>${READ_LOG_TASK_SDDL}</SecurityDescriptor>
    <Description>FF Factory baseline runner (w7248, warn only): fetches ff-factory main and records what it would run as SYSTEM. It takes no input from workers. Installed by the FF Factory worker installer.</Description>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger>
      <Enabled>true</Enabled>
      <Delay>PT5M</Delay>
    </BootTrigger>
    <TimeTrigger>
      <StartBoundary>2026-01-01T00:17:00</StartBoundary>
      <Enabled>true</Enabled>
      <Repetition>
        <Interval>PT1H</Interval>
      </Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-18</UserId>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(powershell)}</Command>
      <Arguments>-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${xml(runner)}"</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/** The admin-only folder under the machine's ProgramData. */
export function baselineDirWin(programData: string): string {
  return path.win32.join(programData, BASELINE_DIR_NAME);
}

/**
 * w7354 (review w7348 finding 4): what the install's step does with a runner that, under enforce, replaced itself with
 * main's. `warn` (now): it says it would keep it and places this install's as before; `enforce`: it keeps it (writes,
 * re-registers and deletes nothing). A constant in the code, never an argument or an environment variable a worker sets.
 */
export const KEEP_ENFORCE_RUNNER: 'warn' | 'enforce' = 'warn';

/** A status older than this says the runner is not running each hour, so a self-refresh is not counted on. */
export const KEEP_STATUS_MAX_AGE_MS = 3 * 3600_000;

/**
 * w7354: the runner to keep rather than overwrite, or undefined to place this install's. Kept only when all hold, each
 * read from the admin-only folder: runner.conf says `mode=enforce`; the last status (newer than KEEP_STATUS_MAX_AGE_MS)
 * says `effective=enforce` and a commit; that commit's fetched `baselineRunner.ps1` (`mainName`, from <dir>\code\<sha>)
 * names a runner that is in the folder; and it is not this install's (then it is the same runner: nothing to keep).
 * A missing runner, warn, off, a stale or unread status, or main's runner not in the folder: placed as before. Never kept
 * when this step runs from fetched code (`fromFetched`): that is the runner's own refresh to main's newer commit (E1,
 * baselineEnforce.ts), whose status still names the commit before.
 */
export function enforceKeepsRunner(i: { conf: string | undefined; status: BaselineStatus | undefined; now: Date; installName: string; mainName: string | undefined; present: string[]; fromFetched: boolean }): string | undefined {
  if (i.fromFetched || localRunnerModeOf(i.conf) !== 'enforce') return undefined;
  const st = i.status;
  if (!st || st.effective !== 'enforce' || !/^[0-9a-f]{40}$/.test(st.sha)) return undefined;
  const at = Date.parse(st.at);
  if (!Number.isFinite(at) || i.now.getTime() - at > KEEP_STATUS_MAX_AGE_MS || at - i.now.getTime() > 10 * 60_000) return undefined;
  if (!i.mainName || i.mainName === i.installName || !i.present.includes(i.mainName)) return undefined;
  return i.mainName;
}

/**
 * w7354: whether `source` (the runner this step would place, beside the running code) lies in <dir>\code: the runner's
 * own enforce run, from the commit it fetched into the admin-only folder. Elevated updates run from the daemon's checkout
 * or the protected copy, never from there, and only administrators and SYSTEM write there.
 */
export function runsFromFetched(dir: string, source: string): boolean {
  const norm = (p: string) => path.win32.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  return norm(source).startsWith(`${norm(path.win32.join(dir, 'code'))}\\`);
}

/** w7354: the runner name main's fetched code gives (<dir>\code\<sha>\scripts\worker\baselineRunner.ps1), or undefined. */
export function fetchedRunnerName(dir: string, sha: string): string | undefined {
  if (!/^[0-9a-f]{40}$/.test(sha)) return undefined;
  const p = path.win32.join(dir, 'code', sha, 'scripts', 'worker', 'baselineRunner.ps1');
  try {
    if (!fs.lstatSync(p).isFile()) return undefined;
    return runnerFile('win32', p).name;
  } catch {
    return undefined;
  }
}

/**
 * w7327 (LothDesktop, 2026-12-01): PowerShell, run elevated before the install step's folder check, that removes the links
 * in the old runner's own code cache (`code\<sha>`), and nothing else. A runner from before
 * review w7275 N5 kept the archive's links there (AGENTS.md, a
 * link to CLAUDE.md), the folder check refuses any link, and that runner made them again each hour, so no update could
 * replace it. The files stay: w7354 reads main's runner from them, and main's runner leaves no link there.
 *
 * Unlinked only when the folder and `code` pass the runner's own rule (baselineRunner.ps1 `Locked`): no link, owned by
 * Administrators or SYSTEM (never the account running this, review w7388 P1), and nobody else granted more than read and run; the folder's
 * rights its own. Anything else is left as it is (FFW-KEPT), and the folder check refuses as before. Nothing is
 * followed: each entry is looked at first, a link (a symbolic link or a junction, file or folder) is removed as itself, and
 * only a folder that is no link and passes the same rule is walked into (review w7387 P2: then nobody but an
 * administrator can swap it for a link mid-walk; one that fails stops the walk, FFW-KEPT). No file is deleted. No argument comes from a worker: the folder is the install's own.
 *
 * Review w7388 P1: only Administrators and SYSTEM are trusted, as prep trusts (readLogTaskPrepPs `$ok`). Not the account
 * running the step: elevated, that is the person's own, which on BEAST is the account workers run under, so a folder a
 * worker made would pass. `testOnlySid` is for the tests alone, which run unelevated and own their tree; the install step
 * never passes it.
 */
export function baselineClearCodePs(dir: string, testOnlySid?: string): string {
  const q = dir.replace(/'/g, "''");
  if (testOnlySid !== undefined && !/^S-1-5-21(-\d+){4}$/.test(testOnlySid)) throw new Error(`not an account SID: ${testOnlySid}`);
  const extra = testOnlySid ? `, '${testOnlySid}'` : '';
  return `$ErrorActionPreference = 'Stop'
$st = [Security.Principal.SecurityIdentifier]
$okSids = @('S-1-5-32-544', 'S-1-5-18'${extra})
function Locked([IO.FileSystemInfo]$i, [bool]$own) {
  if (-not $i.Exists) { return "$($i.FullName) is not there" }
  if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { return "$($i.FullName) is a link" }
  $acl = $i.GetAccessControl()
  if ($own -and -not $acl.AreAccessRulesProtected) { return "$($i.FullName) inherits its parent's rights" }
  $o = $acl.GetOwner($st).Value
  if ($okSids -notcontains $o) { return "$($i.FullName) is owned by $o" }
  foreach ($r in $acl.GetAccessRules($true, $true, $st)) {
    $id = $r.IdentityReference.Value
    if ($r.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $okSids -contains $id) { continue }
    if (([int64][int]$r.FileSystemRights -band (-bnot [int64]0x1200a9)) -ne 0) { return "$($i.FullName) lets $id do more than read and run" }
  }
  return ''
}
function Unlink([IO.FileSystemInfo]$i) {
  $i.Refresh()
  # review w7388 P3: gone mid-walk reads as Attributes -1, every bit set; leave it, nothing to remove
  if (-not $i.Exists -and [int]$i.Attributes -eq -1) { return }
  if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    if ($i -is [IO.DirectoryInfo]) { [IO.Directory]::Delete($i.FullName, $false) } else { [IO.File]::Delete($i.FullName) }
    $script:links++
    return
  }
  if ($i -is [IO.DirectoryInfo]) {
    # review w7387 P2: walk into a folder only once it passes the same rule, so nobody but an administrator can swap it
    $why = Locked $i $false
    if ($why) { throw "FFW-KEPT $why" }
    foreach ($c in $i.GetFileSystemInfos()) { Unlink $c }
  }
}
$d = [IO.DirectoryInfo]::new('${q}')
$c = [IO.DirectoryInfo]::new([IO.Path]::Combine($d.FullName, 'code'))
if (-not $d.Exists -or -not $c.Exists) { 'FFW-NOCODE'; exit 0 }
$why = Locked $d $true
if (-not $why) { $why = Locked $c $false }
if ($why) { "FFW-KEPT $why"; exit 0 }
$script:links = 0
try {
  foreach ($e in $c.GetFileSystemInfos()) { Unlink $e }
} catch {
  $m = "$($_.Exception.Message)"
  if ($m -like 'FFW-KEPT *') { "$m (after $script:links link(s) removed)"; exit 0 }
  throw
}
"FFW-UNLINKED $script:links"
`;
}

/**
 * Runs elevated (Windows): the folder made admin-only (the read log's prep, readLogTaskPrepPs), the runner copied in from
 * this code (in the protected copy, the checked copy, w7036) and checked by its hash after the write, runner.conf written
 * (the machine's mode kept), the task registered and started. `powershell` is System32's (elevatedTools).
 */
export async function installBaselineRunner(o: { machine: string; powershell: string; run: Run; dir?: string; source?: string }): Promise<string[]> {
  if (!MACHINE_RE.test(o.machine)) throw new Error(`"${o.machine}" is not a machine name the baseline runner takes`);
  const dir = o.dir ?? baselineDirWin(await machineProgramData(o.run));
  const r = runnerFile('win32', o.source ?? RUNNER_PS1_SRC);
  const prep = async (when: string) => {
    const p = await o.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', readLogTaskPrepPs(dir)]);
    const refused = /^FFW-REFUSED (.*)$/m.exec(p.stdout)?.[1] ?? /^FFW-NOTLOCKED (.*)$/m.exec(p.stdout)?.[1];
    if (refused) throw new Error(`the baseline runner's folder${when}: ${refused.trim()}; refused (nothing registered, nothing deleted): an administrator looks at it`);
    if (p.code !== 0 || !/^FFW-READY /m.test(p.stdout)) throw new Error(`making ${dir} admin-only${when} exited ${p.code}: ${(p.stderr || p.stdout).trim().slice(-300)}`);
  };
  // the links in the old runner's code cache first: one from before review w7275 N5 kept the archive's links there, which prep refuses
  const cleared = await o.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', baselineClearCodePs(dir)]);
  const cl = /^FFW-UNLINKED (\d+)$/m.exec(cleared.stdout);
  try {
    await prep('');
  } catch (e) {
    const kept = /^FFW-KEPT (.*)$/m.exec(cleared.stdout)?.[1] ?? (cl || /^FFW-NOCODE$/m.test(cleared.stdout) ? undefined : (cleared.stderr || cleared.stdout).trim().slice(-200));
    throw kept ? new Error(`${(e as Error).message} (the links in its code cache were not removed: ${kept})`) : e;
  }
  // w7354: a runner that replaced itself with main's under enforce is kept, not overwritten by this (maybe older) code.
  // Read only from the folder just checked admin-only: runner.conf, status and the commit the runner fetched.
  const status = readBaselineStatus(dir);
  const keep = enforceKeepsRunner({ conf: readOrUndefined(path.win32.join(dir, 'runner.conf')), status, now: new Date(), installName: r.name, mainName: status ? fetchedRunnerName(dir, status.sha) : undefined, present: fs.readdirSync(dir).filter((f) => /^runner-[0-9a-f]{12}\.ps1$/.test(f)), fromFetched: runsFromFetched(dir, o.source ?? RUNNER_PS1_SRC) });
  if (keep && KEEP_ENFORCE_RUNNER === 'enforce') return [`The baseline runner (w7354): kept ${keep}, main's, which the runner placed itself under enforce; this install's ${r.name} is not main's, so nothing was written, registered or deleted.`];
  const keepLine = keep ? `The baseline runner (w7354, warn only): under enforce it would keep ${keep} (main's, placed by the runner itself) rather than this install's ${r.name}; this install's is placed as before, and the runner puts main's back at its next hourly run.` : undefined;
  const runner = path.win32.join(dir, r.name);
  fs.writeFileSync(runner, r.source);
  const back = crypto.createHash('sha256').update(fs.readFileSync(runner)).digest('hex');
  if (back !== r.sha) throw new Error(`${runner} read back as ${back}, not ${r.sha}; nothing registered`);
  const confFile = path.win32.join(dir, 'runner.conf');
  let old: string | undefined;
  try {
    old = fs.readFileSync(confFile, 'utf8');
  } catch {
    // a new install
  }
  fs.writeFileSync(confFile, runnerConf(o.machine, old));
  const file = path.win32.join(dir, 'task.xml');
  fs.writeFileSync(file, `﻿${baselineTaskXml(o.powershell, runner)}`, 'utf16le');
  // again, after the writes: everything in it Administrators' or SYSTEM's, no link, no hard link
  await prep(' after the copy');
  shared(dir);
  const c = await o.run('schtasks.exe', ['/create', '/tn', BASELINE_TASK, '/xml', file, '/f']);
  if (c.code !== 0) throw new Error(`registering the ${BASELINE_TASK} task exited ${c.code}: ${(c.stderr || c.stdout).trim().slice(-300)}`);
  for (const f of fs.readdirSync(dir)) if (/^runner-[0-9a-f]{12}\.ps1$/.test(f) && f !== r.name) fs.rmSync(path.win32.join(dir, f), { force: true });
  const st = await o.run('schtasks.exe', ['/run', '/tn', BASELINE_TASK]);
  const out = [...(keepLine ? [keepLine] : []), `The baseline runner (w7248, warn only): the ${BASELINE_TASK} task runs ${runner} as SYSTEM at boot and every hour, from a folder only administrators can write; it fetches ff-factory main and records what it would run.`];
  if (cl && Number(cl[1]) > 0) out.push(`The old runner's code cache in ${path.win32.join(dir, 'code')} held ${cl[1]} link(s), removed as links (nothing followed, no file deleted).`);
  if (st.code !== 0) out.push(`WARNING: the ${BASELINE_TASK} task is registered but did not start now (${(st.stderr || st.stdout).trim().slice(-200)}); it runs at the next hour.`);
  return out;
}

/** Runs elevated (Windows), at an uninstall: the task ended and removed, its folder deleted. */
export async function removeBaselineRunner(o: { run: Run; dir?: string }): Promise<string[]> {
  const dir = o.dir ?? baselineDirWin(await machineProgramData(o.run));
  await o.run('schtasks.exe', ['/end', '/tn', BASELINE_TASK]);
  const r = await o.run('schtasks.exe', ['/delete', '/tn', BASELINE_TASK, '/f']);
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(dir);
  } catch {
    // gone already
  }
  if (st?.isSymbolicLink()) fs.unlinkSync(dir);
  else if (st) fs.rmSync(dir, { recursive: true, force: true });
  return [`The baseline runner: the ${BASELINE_TASK} task ${r.code === 0 ? 'removed' : 'was not there'}, and ${dir} deleted.`];
}

/**
 * sudo's arguments on Linux and macOS: the step's text on its command line (read here, from this install's own code), the
 * runner on stdin, taken only with the SHA-256 given; /bin/sh by its full path.
 */
export function baselineStepArgs(action: 'add' | 'remove', o: { machine?: string; sha?: string } = {}, script = fs.readFileSync(BASELINE_STEP_SRC, 'utf8')): string[] {
  if (action === 'add') {
    if (!o.machine || !MACHINE_RE.test(o.machine)) throw new Error(`"${o.machine}" is not a machine name the baseline runner takes`);
    if (!o.sha || !/^[0-9a-f]{64}$/.test(o.sha)) throw new Error('the runner needs its SHA-256');
  }
  return ['--', '/bin/sh', '-c', script, 'ffw-baseline-step', action, ...(action === 'add' ? [o.machine!, o.sha!] : [])];
}

/** Runs the root step through sudo (its password from the terminal, or none as root). Resolves to its exit code. */
export function runBaselineStep(action: 'add' | 'remove', o: { machine?: string; sudoFlags?: string[] } = {}): Promise<number> {
  const r = action === 'add' ? runnerFile(process.platform) : undefined;
  const args = baselineStepArgs(action, { ...(o.machine ? { machine: o.machine } : {}), ...(r ? { sha: r.sha } : {}) });
  return new Promise((resolve) => {
    const child = spawn('/usr/bin/sudo', [...(o.sudoFlags ?? []), '-p', `The baseline runner (w7248, warn only): password for %u: `, ...args], { stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('error', () => resolve(127));
    child.on('exit', (code) => resolve(code ?? 1));
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(r?.source);
  });
}

/** The runner's folder on this OS (Windows: under the ProgramData given). */
export function baselineDir(platform: NodeJS.Platform, programData?: string): string | undefined {
  if (platform === 'win32') return programData ? baselineDirWin(programData) : undefined;
  if (platform === 'darwin') return MAC_BASELINE_DIR;
  if (platform === 'linux') return LINUX_BASELINE_DIR;
  return undefined;
}

/**
 * Whether this install's runner is the one installed, read without root (the folder and its unit, timer or plist are
 * world-readable): `current`, `stale` (another runner: the next administrator step replaces it) or `missing`.
 */
export function baselineRunnerState(platform: NodeJS.Platform, dir: string | undefined, name = runnerFile(platform).name, read: (p: string) => string | undefined = readOrUndefined, exists: (p: string) => boolean = fs.existsSync): 'current' | 'stale' | 'missing' {
  if (!dir) return 'missing';
  const runner = platform === 'win32' ? path.win32.join(dir, name) : path.posix.join(dir, name);
  const unit = platform === 'linux' ? read(LINUX_BASELINE_UNIT) : platform === 'darwin' ? read(MAC_BASELINE_PLIST) : undefined;
  if (platform !== 'win32' && unit === undefined) return 'missing';
  if (platform === 'win32' && !exists(path.win32.join(dir, 'runner.conf'))) return 'missing';
  if (!exists(runner)) return 'stale';
  return platform === 'win32' || unit!.includes(runner) ? 'current' : 'stale';
}

/**
 * w7327 (review w7353): runner.conf's mode as the runner reads it (baselineRunner.ps1 `Conf`): the first line that starts
 * `mode=`, its value trimmed and taken without regard to case, and anything else (no such line, another word) off. A
 * hand-edited `mode= Enforce` is enforce to the runner, so it is here too. Undefined when there is no runner.conf.
 */
export function localRunnerModeOf(conf: string | undefined): 'off' | 'warn' | 'enforce' | undefined {
  if (conf === undefined) return undefined;
  const line = conf.replace(/^\uFEFF/, '').split(/\r?\n/).find((l) => l.startsWith('mode='));
  const v = line?.slice('mode='.length).trim().toLowerCase();
  return v === 'warn' || v === 'enforce' ? v : 'off';
}

/** w7327: the most this machine's runner may do, from its runner.conf (readable without administrator rights), or undefined. */
export function localRunnerMode(dir: string | undefined, read: (p: string) => string | undefined = readOrUndefined): 'off' | 'warn' | 'enforce' | undefined {
  if (!dir) return undefined;
  return localRunnerModeOf(read(dir.includes('\\') ? path.win32.join(dir, 'runner.conf') : path.posix.join(dir, 'runner.conf')));
}

/**
 * w7327 (review w7353): how old the runner's last status may be and still say it runs. The task runs it at boot and every
 * hour (StartWhenAvailable, so a missed hour runs on waking); 26 hours leaves a PC asleep overnight, or off for a day,
 * reading as running. Older, the task is gone, disabled or failing before its status. An unelevated read cannot see the
 * task itself (schtasks /query from an administrator's unelevated session finds neither FFFactoryBaseline nor
 * FFFactoryReadLog on LothDesktop, 2026-12-01, measured), so the status's age stands for it.
 */
export const BASELINE_STATUS_MAX_AGE_MS = 26 * 3600_000;

/** A runner's `result` from an hour whose fetch from GitHub failed (baselineRunner.ps1's Fail lines for main's commit, its conf and the archive download). */
export const BASELINE_FETCH_FAILED = /^failed: (could not read main's commit|main's commit: \S+ answered HTTP|could not read deploy\/baseline-runner\.conf|deploy\/baseline-runner\.conf at \S+ answered HTTP|could not download ff-factory )/;

/** Whether `st` was written within BASELINE_STATUS_MAX_AGE_MS of `now` (and not more than 10 minutes ahead of it). */
export function baselineStatusFresh(st: BaselineStatus | undefined, now: number): boolean {
  const at = st && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(st.at) ? Date.parse(st.at) : NaN;
  return Number.isFinite(at) && now - at <= BASELINE_STATUS_MAX_AGE_MS && at - now <= 10 * 60_000;
}

/**
 * w8941: how long an update waits, after it first finds the runner's status older than BASELINE_STATUS_MAX_AGE_MS, before
 * that counts as a runner that does not run. Its task runs at boot and every hour, a missed hour on waking
 * (StartWhenAvailable), so a PC back from days off writes a fresh status within about an hour of waking; an update
 * that comes first (LothLaptop, 2026-12-09: 28 s after it was back online) must not take the old one for drift.
 */
export const BASELINE_OLD_STATUS_WAIT_MS = 2 * 3600_000;

/** w8941: when an update first and last found the runner's status old, kept in `<root>/baseline-status-seen.json`. */
export type OldStatusSeen = { at: string; first: string; last: string };

/**
 * w8941: whether an old runner status (not baselineStatusFresh) is still waited for, and the record to keep after this read
 * (undefined: remove it). Waited for until the same status (its `at`) has been found old for BASELINE_OLD_STATUS_WAIT_MS,
 * with no gap between two reads longer than BASELINE_STATUS_MAX_AGE_MS (a gap that long, the PC may have been off again,
 * so the wait starts over). A fresh status, or none, ends the wait. A task that is really gone or disabled still counts
 * as drift, at the first update at least two hours after one found it old.
 */
export function baselineOldStatusWait(st: BaselineStatus | undefined, seen: OldStatusSeen | undefined, now: number): { wait: boolean; seen: OldStatusSeen | undefined } {
  if (!st || baselineStatusFresh(st, now)) return { wait: false, seen: undefined };
  const iso = new Date(now).toISOString();
  const first = seen && seen.at === st.at ? Date.parse(seen.first) : NaN, last = seen && seen.at === st.at ? Date.parse(seen.last) : NaN;
  // a record of another status, unreadable times, one ahead of the clock or a gap too long: the wait starts now
  if (!Number.isFinite(first) || !Number.isFinite(last) || first > now || last > now || now - last > BASELINE_STATUS_MAX_AGE_MS) return { wait: true, seen: { at: st.at, first: iso, last: iso } };
  return { wait: now - first < BASELINE_OLD_STATUS_WAIT_MS, seen: { at: st.at, first: seen!.first, last: iso } };
}

const oldStatusFile = (root: string) => path.join(root, 'baseline-status-seen.json');

/** w8941: the kept OldStatusSeen, or undefined when there is none or it does not parse. */
export function readOldStatusSeen(root: string): OldStatusSeen | undefined {
  try {
    const o = JSON.parse(fs.readFileSync(oldStatusFile(root), 'utf8'));
    return o && typeof o.at === 'string' && typeof o.first === 'string' && typeof o.last === 'string' ? { at: o.at, first: o.first, last: o.last } : undefined;
  } catch {
    return undefined;
  }
}

/** w8941: keeps `seen`, or removes the record when undefined. Never throws: an unwritable root waits again from the next read. */
export function writeOldStatusSeen(root: string, seen: OldStatusSeen | undefined): void {
  try {
    if (seen) fs.writeFileSync(oldStatusFile(root), JSON.stringify(seen, null, 2));
    else fs.rmSync(oldStatusFile(root), { force: true });
  } catch {
    /* nothing to do */
  }
}

/**
 * w7327: the helper heal's drift entry for a Windows runner that is not this install's, so an unattended update raises
 * its one administrator prompt for it (an update over the daemon's link once made nothing for a stale runner: LothDesktop,
 * 2026-12-01). It names the runner this install would place, so a prompt declined for one runner is asked again for the
 * next one only (a missing runner too).
 * - `foreign` (review w7353): why the folder is not admin-only (baselineFolderVerdict). Then nothing in it is believed,
 *   not runner.conf's off nor the status: any user may make a folder in ProgramData and own it. The entry is sure, so
 *   one prompt is raised; the elevated step refuses that folder where the person sees it, and the declined record
 *   stops a repeat.
 * - None while the local cap is off (a person stopped it). Main's kill switch (`all off`, `machine <x> off`) is not
 *   this: a stale runner still gets its prompt, so the runner is current when main turns it back on.
 * - This install's runner whose status is older than BASELINE_STATUS_MAX_AGE_MS: `not-running` (its task is gone or
 *   disabled; the step registers it again). None while it has not written one yet.
 * - `waitOld` (w8941, baselineOldStatusWait): that old status was first seen less than BASELINE_OLD_STATUS_WAIT_MS ago,
 *   so the PC may just be back from a long sleep or a day off, before its task's missed hour ran (LothLaptop,
 *   2026-12-09: back after 36 h offline, updated 28 s later, and a UAC prompt for a runner that was fine). Then the
 *   current runner, or an enforce one that may replace itself, is `unread old-status`: no prompt on its own.
 * - None while the runner replaces itself with main's (an update's own older code would undo that): local enforce and,
 *   by a status within BASELINE_STATUS_MAX_AGE_MS, effective enforce (review w7348: main capping it at warn stops the
 *   self-refresh, so then it is drift; review w7353: so does a status from a runner that stopped). A runner with local
 *   enforce and no status yet counts as replacing itself.
 */
export function baselineRunnerDrift(state: 'current' | 'stale' | 'missing', local: 'off' | 'warn' | 'enforce' | undefined, name: string, st?: BaselineStatus, now = Date.now(), foreign?: string, waitOld = false): string | undefined {
  if (foreign) return `baselineRunner foreign-folder ${name}`;
  if (local === 'off') return undefined;
  const fresh = baselineStatusFresh(st, now);
  // w8941: an old status read before the runner had its hour back (baselineOldStatusWait) says nothing yet: unread, never a prompt alone.
  if (st && !fresh && waitOld && (state === 'current' || local === 'enforce')) return `baselineRunner unread old-status ${name}`;
  if (state === 'current') return st && !fresh ? `baselineRunner not-running ${name}` : undefined;
  // review w7353 (03d3781a P3-2b): an hour whose fetch of main failed writes effective=off; it says nothing of the cap.
  // Review w7356: only a fetch (BASELINE_FETCH_FAILED): a failure that stays (an archive not ff-factory's, a code folder
  // not locked) never replaces the runner, so it is drift.
  if (local === 'enforce' && (!st || (fresh && (st.effective === 'enforce' || BASELINE_FETCH_FAILED.test(st.result))))) return undefined;
  return `baselineRunner ${state} ${name}`;
}

/**
 * w7327 (review w7353): PowerShell, run unelevated, that says whether the runner's folder is admin-only as the runner
 * itself demands (baselineRunner.ps1 `Locked`): the folder no link, its rights not inherited, owned by Administrators or
 * SYSTEM, granting nobody else more than read and run; runner.conf, status and runner.log, where present, the same but
 * for inheriting (review w7356). Anything that cannot be read is FFW-FOREIGN, as readLogTaskReadPs does. Prints FFW-NODIR, FFW-ADMIN or `FFW-FOREIGN <why>`. Owner and rights need only READ_CONTROL, which an unelevated
 * reader has (LothDesktop's folder read Administrators and protected, runner.conf Administrators, status SYSTEM,
 * 2026-12-01, measured).
 */
export function baselineFolderPs(dir: string): string {
  if (!/^[A-Za-z]:\\[^'\u2018-\u201B\r\n]*$/.test(dir)) throw new Error(`"${dir}" is not a plain Windows path`);
  return `$ErrorActionPreference = 'Stop'
$okSids = @('S-1-5-32-544', 'S-1-5-18')
$st = [Security.Principal.SecurityIdentifier]
function Foreign([IO.FileSystemInfo]$i, [bool]$own) {
  if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { return "$($i.FullName) is a link" }
  $acl = $i.GetAccessControl()
  if ($own -and -not $acl.AreAccessRulesProtected) { return "$($i.FullName) inherits its parent's rights" }
  $o = $acl.GetOwner($st).Value
  if ($okSids -notcontains $o) { return "$($i.FullName) is owned by $o" }
  foreach ($r in $acl.GetAccessRules($true, $true, $st)) {
    $id = $r.IdentityReference.Value
    if ($r.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $okSids -contains $id) { continue }
    if (([int64][int]$r.FileSystemRights -band (-bnot [int64]0x1200a9)) -ne 0) { return "$($i.FullName) lets $id do more than read and run" }
  }
  return ''
}
$d = [IO.DirectoryInfo]::new('${dir}')
try {
  if (-not $d.Exists) { if ([int]$d.Attributes -ne -1) { "FFW-FOREIGN $($d.FullName) is not a folder" } else { 'FFW-NODIR' }; exit 0 }
  $why = Foreign $d $true
  foreach ($n in 'runner.conf', 'status', 'runner.log') {
    if ($why) { break }
    $f = [IO.FileInfo]::new([IO.Path]::Combine($d.FullName, $n))
    if ([int]$f.Attributes -ne -1) { $why = Foreign $f $false }
  }
} catch { $why = "$($d.FullName) could not be read: $($_.Exception.Message)" }
if ($why) { 'FFW-FOREIGN ' + ($why -replace '\\s+', ' ') } else { 'FFW-ADMIN' }
`;
}

/**
 * What baselineFolderPs printed: `admin`, `nodir` (then nothing is read from that path: a folder made a moment later is not
 * believed, review w7356), `foreign` with why (a folder or file that could not be read counts: the installer's is readable
 * unelevated), or `unread` (no verdict line: no System32, a timeout).
 */
export function baselineFolderVerdict(out: string): { v: 'admin' } | { v: 'nodir' } | { v: 'foreign'; why: string } | { v: 'unread' } {
  const line = out.split(/\r?\n/).map((l) => l.trim()).find((l) => /^FFW-(NODIR|ADMIN|FOREIGN)\b/.test(l));
  if (!line) return { v: 'unread' };
  if (line.startsWith('FFW-FOREIGN')) return { v: 'foreign', why: line.slice('FFW-FOREIGN'.length).trim() || 'not admin-only' };
  return line.startsWith('FFW-NODIR') ? { v: 'nodir' } : { v: 'admin' };
}

/** w7327: `enforce` (ok, nothing-needed or failed: <why>), `made`, `skipped`, `failed` and `node` come from the Windows runner under enforce; empty otherwise. */
export type BaselineStatus = { at: string; os: string; machine: string; sha: string; local: string; repo: string; effective: string; result: string; would: string; enforce: string; made: string; skipped: string; failed: string; node: string };

/** The runner's last `status` (key=value lines), or undefined when there is none or it is not one. */
export function parseBaselineStatus(text: string | undefined): BaselineStatus | undefined {
  if (!text) return undefined;
  const o: Record<string, string> = {};
  for (const l of text.split(/\r?\n/)) {
    const i = l.indexOf('=');
    if (i > 0) o[l.slice(0, i)] = l.slice(i + 1);
  }
  if (!o.at || o.effective === undefined || o.result === undefined) return undefined;
  return { at: o.at, os: o.os ?? '', machine: o.machine ?? '', sha: o.sha ?? '', local: o.local ?? '', repo: o.repo ?? '', effective: o.effective, result: o.result, would: o.would ?? '', enforce: o.enforce ?? '', made: o.made ?? '', skipped: o.skipped ?? '', failed: o.failed ?? '', node: o.node ?? '' };
}

export function readBaselineStatus(dir: string | undefined, read: (p: string) => string | undefined = readOrUndefined): BaselineStatus | undefined {
  if (!dir) return undefined;
  return parseBaselineStatus(read(dir.includes('\\') ? path.win32.join(dir, 'status') : path.posix.join(dir, 'status')));
}

/**
 * The update's line (w7248): where the runner is and what it last did, and, when this run takes an administrator step
 * (`asks`, its words), that with enforce on the runner would make it itself as SYSTEM or root, with no prompt. Where the
 * runner has enforced (w7327; Windows: `enforce` in its status) it says what it last made instead, and that the steps it
 * does not make still ask.
 */
export function baselineLine(state: 'current' | 'stale' | 'missing', st: BaselineStatus | undefined, asks: string | undefined, platform: NodeJS.Platform = process.platform): string {
  const who = platform === 'win32' ? 'SYSTEM' : 'root';
  const enforced = !!st?.enforce && st.effective === 'enforce';
  const head = enforced ? 'Baseline runner (w7327, enforce)' : 'Baseline runner (w7248, warn only)';
  if (state === 'missing') return `${head}: not installed here; the next install or administrator step puts it in.${asks ? ` Until it is in, ${asks} needs the administrator step.` : ''}`;
  const last = st ? `last ran ${st.at}, ff-factory ${st.sha ? st.sha.slice(0, 12) : '(none read)'}, mode ${st.effective} (this machine ${st.local}, main ${st.repo || '?'}): ${st.result}` : 'has not run yet';
  const would = st && st.would && (st.effective === 'warn' || st.effective === 'enforce');
  const did = enforced ? ` Enforce: ${st!.enforce}${st!.made ? `, made ${st!.made}` : ''}${st!.skipped ? `, skipped ${st!.skipped}` : ''}.` : '';
  if (enforced) return `${head}: ${state === 'stale' ? 'an older runner, ' : ''}${last}.${did}${asks ? ` Enforce makes only the read log's helper and the runner itself as ${who}; every other administrator step this update takes (${asks}) still asks.` : ''}`;
  const skip = asks ? (would ? ` With enforce on, it would make ${asks} itself as ${who}, so this update would need no administrator prompt for them.` : ` It would not run ${asks} yet (mode ${st?.effective ?? 'unknown'}).`) : '';
  return `${head}: ${state === 'stale' ? 'an older runner, ' : ''}${last}.${skip}`;
}

/** w7327 (review w7364): a runner file that is there but could not be read. */
export class BaselineUnreadable extends Error {}

/**
 * w7327 (review w7364): reads one of the runner's files, undefined only when it is not there. One that is there but cannot
 * be read throws BaselineUnreadable: Users may read runner.conf and status, so any user may hold one open with no sharing,
 * and that read as "no file" would be no status (or no conf) and silence the prompt.
 */
export function baselineReadPresent(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new BaselineUnreadable(`${p} could not be read: ${(e as Error).message}`);
  }
}

function readOrUndefined(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

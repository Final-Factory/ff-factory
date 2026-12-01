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
  await prep('');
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
  const out = [`The baseline runner (w7248, warn only): the ${BASELINE_TASK} task runs ${runner} as SYSTEM at boot and every hour, from a folder only administrators can write; it fetches ff-factory main and records what it would run.`];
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

/** w7327: the most this machine's runner may do, from its runner.conf (readable without administrator rights), or undefined. */
export function localRunnerMode(dir: string | undefined, read: (p: string) => string | undefined = readOrUndefined): 'off' | 'warn' | 'enforce' | undefined {
  if (!dir) return undefined;
  const text = read(dir.includes('\\') ? path.win32.join(dir, 'runner.conf') : path.posix.join(dir, 'runner.conf'));
  return /^mode=(off|warn|enforce)\s*$/m.exec(text ?? '')?.[1] as 'off' | 'warn' | 'enforce' | undefined;
}

/**
 * w7327: the helper heal's drift entry for a Windows runner that is not this install's, so an unattended update raises
 * its one administrator prompt for it (an update over the daemon's link once made nothing for a stale runner: LothDesktop,
 * 2026-12-01). It names the runner this install would place, so a prompt declined for one runner is asked again for the
 * next one only (a missing runner too). None while the runner replaces itself with main's (an update's own older code
 * would undo that): local enforce and, by its last status, effective enforce (review w7348: main capping it at warn
 * stops the self-refresh, so then it is drift); an unread status with local enforce counts as replacing itself. None
 * either while the local cap is off (a person stopped it).
 */
export function baselineRunnerDrift(state: 'current' | 'stale' | 'missing', local: 'off' | 'warn' | 'enforce' | undefined, name: string, effective?: string): string | undefined {
  if (state === 'current' || local === 'off') return undefined;
  if (local === 'enforce' && (effective === undefined || effective === 'enforce')) return undefined;
  return `baselineRunner ${state} ${name}`;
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

function readOrUndefined(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

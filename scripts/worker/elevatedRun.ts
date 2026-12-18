/**
 * The installer's elevated half (w7032, w7036): runs the administrator steps. It imports only node's own modules,
 * elevatedCheck.ts, portalSsh.ts and the read log's readLogTask.ts and csHelper.ts (w6599), all in ELEVATED_CODE, so that the elevated launch (elevatedRoute.ts) can copy it, with node.exe and the
 * scripts the steps run, into a folder only Administrators can write, check each copy's SHA-256 against the hash the
 * caller put on the elevated command line, and run it from there (`node <copy>\scripts\worker\elevatedRun.ts --steps ...`).
 * worker.ts's `elevated` command runs the same code from the checkout (the route before w7036, and its recovery).
 *
 * The scripts it checks the steps against are the ones beside this file: in the protected copy, the copies.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkMode, checkSteps, readStepsFile, stepsFromBytes, type CheckMode, type ElevatedStep } from './elevatedCheck.ts';
import { aclArgs, authorizeIn, authorizedKeysFile, revokeIn, strictIn, strictSaid } from './portalSsh.ts';
import { csHelper } from '../../machine/csHelper.ts';
import { elevatedTools, installReadLogTask, removeReadLogTask, stepEnv, systemDirectory, systemRun } from './readLogTask.ts';
import { installBaselineRunner, removeBaselineRunner } from './baselineRunner.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** A Windows program by its full path in System32, never found on PATH (a user's PATH can name its own powershell.exe). */
export function systemExe(rel: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform !== 'win32') return path.basename(rel);
  return path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', rel);
}
const POWERSHELL = 'WindowsPowerShell\\v1.0\\powershell.exe';

type Ran = { code: number | null; stdout: string; stderr: string };
function run(cmd: string, args: string[], timeoutMs?: number, env?: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env } : {}) });
    let stdout = '';
    let stderr = '';
    const timer = timeoutMs ? setTimeout(() => child.kill(), timeoutMs) : undefined;
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}${e.message}` });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** What the elevated half checks the steps against: the scripts beside this file, the shared key file, the root it was given. */
export const elevatedCheckContext = (root?: string, here = HERE) => ({
  platform: process.platform,
  ...(root ? { root } : {}),
  firewallScript: path.join(here, 'firewall.ps1'),
  defenderScript: path.join(here, 'defender.ps1'),
  devDriveScript: path.join(here, 'devdrive.ps1'),
  adminKeysFile: authorizedKeysFile('win32', os.homedir(), true),
});

/**
 * w7218: the exit code when every step ran but the read log's helper (warn only) was not set up: not 0, so `worker.ts
 * elevated` run by hand (the ops worker's ssh) shows it failed, while the installer's own callers count the other steps
 * done and carry on (worker.ts elevatedSteps). The log holds the reason and a READ_LOG_FAILED_LINE.
 */
export const READ_LOG_FAILED_EXIT = 4;
export const READ_LOG_FAILED_LINE = 'read-log-task=failed';

/** Each step in order, its words appended to `log`. Returns an exit code: 0, READ_LOG_FAILED_EXIT, or 1 when a step failed. */
export async function runElevatedSteps(steps: ElevatedStep[], log: string, o: { root?: string; check?: CheckMode; warnings?: string[]; readLog?: typeof readLogStep; baseline?: typeof baselineStep } = {}): Promise<number> {
  const note = (line: string) => fs.appendFileSync(log, `${line}\n`);
  let readLogFailed = false;
  try {
    for (const w of o.warnings ?? []) note(w);
    // w7032: every step's fields, checked before any runs. --check enforce (the installer's default since w7035) refuses; warn notes them and runs.
    const problems = checkSteps(steps, elevatedCheckContext(o.root));
    if (problems.length && o.check === 'enforce') throw new Error(`refused the administrator steps (w7032): ${problems.join('; ')}`);
    for (const p of problems) note(`WARNING: administrator step check (w7032, warn only): ${p}`);
    for (const s of steps) {
      if (s.kind === 'firewall') {
        const r = await run(systemExe(POWERSHELL), [...s.args, '-LogFile', log]);
        if (r.code !== 0) throw new Error(`firewall.ps1 exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-400)}`);
      } else if (s.kind === 'defender') {
        // w9743: Dev Drive Defender trust, performance mode, and scoped path exclusion; prints FFW-DEFENDER {json}.
        const r = await run(systemExe(POWERSHELL), [...s.args, '-LogFile', log], 120_000);
        if (r.code !== 0) throw new Error(`defender.ps1 exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-400)}`);
      } else if (s.kind === 'authorize-key') {
        // w7957: an enforce machine's step is strict (one line, duplicates removed, from= never dropped).
        const r = s.strict ? strictIn(s.file, s.line) : authorizeIn(s.file, s.line);
        const acl = await run(systemExe('icacls.exe'), aclArgs(s.file, true));
        if (acl.code !== 0) throw new Error(`icacls ${s.file} exited ${acl.code}: ${(acl.stderr || acl.stdout).trim().slice(-300)}`);
        note(`The portal's ssh key: ${s.strict ? strictSaid(s.file, r as ReturnType<typeof strictIn>) : `${r.changed ? (r.existed ? 'updated in' : 'added to') : 'already in'} ${s.file}`} (Administrators and SYSTEM only).`);
        note(`key-existed=${r.existed}`);
      } else if (s.kind === 'dev-drive') {
        // devdrive.ps1 prints what it did and ends with FFW-DEVDRIVE {json}; its words go to the log, which the caller reads.
        const r = await run(systemExe(POWERSHELL), s.args, 30 * 60_000);
        note((r.stdout || '').trim());
        if (r.code !== 0) throw new Error(`devdrive.ps1 exited ${r.code}: ${((r.stdout.split('\n').find((x) => x.startsWith('FAILED:')) ?? r.stderr) || r.stdout).trim().slice(-500)}`);
      } else if (s.kind === 'read-log-task') {
        if (!(await (o.readLog ?? readLogStep)(s, note)).ok) readLogFailed = true;
      } else if (s.kind === 'baseline-runner') {
        if (!(await (o.baseline ?? baselineStep)(s, note)).ok) note(BASELINE_FAILED_LINE);
      } else {
        note(`The portal's ssh key: removed ${revokeIn(s.file, s.blob)} line(s) from ${s.file}.`);
      }
    }
    if (readLogFailed) note(READ_LOG_FAILED_LINE);
    return readLogFailed ? READ_LOG_FAILED_EXIT : 0;
  } catch (e) {
    note(`FAILED: ${(e as Error).message}`);
    return 1;
  }
}

/**
 * w6599: the read log's helper, run as SYSTEM from an admin-only folder (readLogTask.ts). Warn only, so never fatal: a step
 * that fails says so and the install or update carries on (the daemon then runs its own child, and the next elevated update
 * tries again). Its programs are PowerShell and schtasks by their System32 paths, found from the kernel32.dll Windows loaded
 * (w7044 N4), each with stepEnv's environment, made from that folder alone, never this process's (w7075: the account's
 * HKCU\Environment reaches an elevated process, and its COR_PROFILER_PATH loaded a DLL into PowerShell). The helper's
 * source is the one beside this file (w7008 F2): in the protected copy (w7036), the checked copy. `d` is for tests.
 * w7218: says whether it was set up, and why not, with the build's own words: runElevatedSteps exits READ_LOG_FAILED_EXIT.
 * Its helper is built by csc.exe (machine/csHelper.ts), by its path in the Windows folder System32 is in.
 */
export async function readLogStep(s: Extract<ElevatedStep, { kind: 'read-log-task' }>, note: (line: string) => void, d: { here?: string; sys?: string; spawnRun?: typeof run } = {}): Promise<{ ok: boolean; why: string }> {
  const here = d.here ?? HERE;
  const spawnRun = d.spawnRun ?? run;
  try {
    const sys = d.sys ?? systemDirectory();
    if (!sys) throw new Error('could not find the System32 folder Windows loaded kernel32.dll from');
    const tools = elevatedTools(sys);
    const env = stepEnv(sys);
    const exec = systemRun(sys, (cmd, args) => spawnRun(cmd, args, 120_000, env));
    const buildWhy: string[] = [];
    const build = (dir: string, source: string) =>
      csHelper(dir, source, 'ffreadlog', "the read log's elevated helper", (l) => {
        buildWhy.push(l.replace(/\s+/g, ' ').trim());
        note(l);
      }, tools.csc, env);
    const lines = s.action === 'add' ? await installReadLogTask({ source: path.join(here, '..', '..', 'machine', 'winReadLog.cs'), sid: s.sid!, run: exec, env, build, buildWhy }) : await removeReadLogTask({ run: exec });
    for (const x of lines) note(x);
    return { ok: true, why: '' };
  } catch (e) {
    const why = (e as Error).message;
    note(`WARNING: the read log's elevated helper (w6599) was not set up: ${why}. The read log stays warn only; the daemon tries its own helper, and the next install or elevated update tries this again.`);
    return { ok: false, why };
  }
}

/** w7248: the line the log carries when the baseline runner (warn only) was not set up; the other steps still count done. */
export const BASELINE_FAILED_LINE = 'baseline-runner=failed';

/**
 * w7248: the baseline runner's SYSTEM task (baselineRunner.ts), warn only, so never fatal: a step that fails says so and the
 * install or update carries on; the next elevated update tries again. PowerShell and schtasks by their System32 paths with
 * stepEnv's environment, as the read log's step (w7044, w7075). The runner is the one beside this file: in the protected
 * copy (w7036), the checked copy. `d` is for tests.
 */
export async function baselineStep(s: Extract<ElevatedStep, { kind: 'baseline-runner' }>, note: (line: string) => void, d: { here?: string; sys?: string; spawnRun?: typeof run; dir?: string } = {}): Promise<{ ok: boolean; why: string }> {
  const here = d.here ?? HERE;
  const spawnRun = d.spawnRun ?? run;
  try {
    const sys = d.sys ?? systemDirectory();
    if (!sys) throw new Error('could not find the System32 folder Windows loaded kernel32.dll from');
    const tools = elevatedTools(sys);
    const env = stepEnv(sys);
    const exec = systemRun(sys, (cmd, args) => spawnRun(cmd, args, 300_000, env));
    const lines = s.action === 'add' ? await installBaselineRunner({ machine: s.machine!, powershell: tools.powershell, run: exec, source: path.join(here, 'baselineRunner.ps1'), ...(d.dir ? { dir: d.dir } : {}) }) : await removeBaselineRunner({ run: exec, ...(d.dir ? { dir: d.dir } : {}) });
    for (const x of lines) note(x);
    return { ok: true, why: '' };
  } catch (e) {
    const why = (e as Error).message;
    note(`WARNING: the baseline runner (w7248, warn only) was not set up: ${why}. Nothing else changes; the next install or elevated update tries this again.`);
    return { ok: false, why };
  }
}

/**
 * The elevated command (w7032): the steps file read ONCE, its bytes checked against --sha256 from the command line and
 * parsed from those same bytes, then run. A swapped, edited or oversized file is refused before any step runs.
 * --warning lines (the protected launch's own notes, w7036) go to the log first.
 */
export async function elevatedFromFile(opts: Record<string, string>, warnings: string[] = []): Promise<number> {
  let got: { steps: ElevatedStep[]; warnings: string[] };
  try {
    for (const w of warnings) fs.appendFileSync(opts.log, `${w}\n`);
    got = stepsFromBytes(readStepsFile(opts.steps), opts.sha256, checkMode(opts.hash, 'enforce'));
  } catch (e) {
    fs.appendFileSync(opts.log, `FAILED: ${(e as Error).message}\n`);
    return 1;
  }
  // w7035: the caller names the mode (--check enforce by default, warn by FFW_ELEVATED_CHECK=warn). No --check is an
  // installer from before w7035 still loaded in memory, whose env var recovery cannot reach this: warn, and say so.
  if (!opts.check) got.warnings.push('WARNING: administrator step check (w7035): no --check on the command line: an installer from before w7035 launched this; the check only warns');
  return runElevatedSteps(got.steps, opts.log, { ...(opts.root ? { root: opts.root } : {}), check: checkMode(opts.check, 'warn'), warnings: got.warnings });
}

/** `--name value` pairs, and each `--warning` kept in order. */
export function parseElevatedArgs(argv: string[]): { opts: Record<string, string>; warnings: string[] } {
  const opts: Record<string, string> = {};
  const warnings: string[] = [];
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (!k?.startsWith('--') || v === undefined) throw new Error(`unexpected argument "${k}"`);
    if (k === '--warning') warnings.push(v);
    else opts[k.slice(2)] = v;
  }
  return { opts, warnings };
}

// Run directly (the protected copy): node elevatedRun.ts --steps <file> --sha256 <hex> --log <log> [--root <root>] ...
const real = (f: string) => {
  try {
    return fs.realpathSync(f).toLowerCase();
  } catch {
    return path.resolve(f).toLowerCase();
  }
};
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const { opts, warnings } = parseElevatedArgs(process.argv.slice(2));
  if (!opts.steps || !opts.log) {
    process.stderr.write('usage: node elevatedRun.ts --steps <file> --sha256 <hex> --log <log> [--root <root>] [--check warn|enforce] [--hash warn|enforce] [--warning <text>]...\n');
    process.exitCode = 2;
  } else process.exitCode = await elevatedFromFile(opts, warnings);
}

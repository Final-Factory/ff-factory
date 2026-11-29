/**
 * The installer's elevated half (w7032, w7036): runs the administrator steps. It imports only node's own modules,
 * elevatedCheck.ts and portalSsh.ts, so that the elevated launch (elevatedRoute.ts) can copy it, with node.exe and the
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
import { aclArgs, authorizeIn, authorizedKeysFile, revokeIn } from './portalSsh.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** A Windows program by its full path in System32, never found on PATH (a user's PATH can name its own powershell.exe). */
export function systemExe(rel: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform !== 'win32') return path.basename(rel);
  return path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', rel);
}
const POWERSHELL = 'WindowsPowerShell\\v1.0\\powershell.exe';

type Ran = { code: number | null; stdout: string; stderr: string };
function run(cmd: string, args: string[], timeoutMs?: number): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
  devDriveScript: path.join(here, 'devdrive.ps1'),
  adminKeysFile: authorizedKeysFile('win32', os.homedir(), true),
});

/** Each step in order, its words appended to `log`. Returns an exit code. */
export async function runElevatedSteps(steps: ElevatedStep[], log: string, o: { root?: string; check?: CheckMode; warnings?: string[] } = {}): Promise<number> {
  const note = (line: string) => fs.appendFileSync(log, `${line}\n`);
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
      } else if (s.kind === 'authorize-key') {
        const r = authorizeIn(s.file, s.line);
        const acl = await run(systemExe('icacls.exe'), aclArgs(s.file, true));
        if (acl.code !== 0) throw new Error(`icacls ${s.file} exited ${acl.code}: ${(acl.stderr || acl.stdout).trim().slice(-300)}`);
        note(`The portal's ssh key: ${r.changed ? (r.existed ? 'updated in' : 'added to') : 'already in'} ${s.file} (Administrators and SYSTEM only).`);
        note(`key-existed=${r.existed}`);
      } else if (s.kind === 'dev-drive') {
        // devdrive.ps1 prints what it did and ends with FFW-DEVDRIVE {json}; its words go to the log, which the caller reads.
        const r = await run(systemExe(POWERSHELL), s.args, 30 * 60_000);
        note((r.stdout || '').trim());
        if (r.code !== 0) throw new Error(`devdrive.ps1 exited ${r.code}: ${((r.stdout.split('\n').find((x) => x.startsWith('FAILED:')) ?? r.stderr) || r.stdout).trim().slice(-500)}`);
      } else {
        note(`The portal's ssh key: removed ${revokeIn(s.file, s.blob)} line(s) from ${s.file}.`);
      }
    }
    return 0;
  } catch (e) {
    note(`FAILED: ${(e as Error).message}`);
    return 1;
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

// The daemon's read of its machine config (w6949, warn stage; shared/machineConfig.ts, docs/machine-config.md): the file
// at the OS's config place against daemon.json as written (not the daemon's derived defaults). It writes only the file's
// portal section, on the portal's word, into a file it trusts (w7002, writeMachineConfigPortal).
// The enforce stage's half is the updater's (scripts/worker/worker.ts, scripts/worker/linkJob.ts): the file's read, its
// owner check, its write, and the daemon.json kept for the put-back.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { machineConfigWriters, WRITERS_UNREAD } from './machineConfigWriters.ts';
import { convergeDaemonConfig, machineConfigMode, machineConfigWritersMode, machineConfigPath, machineConfigReport, parseMachineConfig, portalSectionAfter, workerFenceOf, type MachineConfig, type MachineConfigRead, type MachineConfigReport } from '../shared/machineConfig.ts';

const execFileP = promisify(execFile);

/** daemon.json as written, else {} (a daemon always has one; a test may not). */
function rawDaemonJson(file: string | undefined): Record<string, unknown> {
  if (!file) return {};
  try {
    const text = fs.readFileSync(file, 'utf8');
    const j = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The machine config report for the daemon at `configFile` (daemon.json), or for `daemon` given as an object. Never
 * throws: a file it cannot read is reported unreadable, with the error's message (never the file's contents).
 */
export function readMachineConfigReport(o: {
  configFile?: string;
  daemon?: Record<string, unknown>;
  root?: string;
  home: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  file?: string;
  /** w7002: machineConfigTrust's answer, once the daemon has it (absent, or of another file: not checked yet). */
  trust?: { held?: string; stamp: string; writers?: string };
}): MachineConfigReport & { unchecked?: true } {
  const file = o.file ?? machineConfigPath(o.platform ?? process.platform, o.env ?? process.env, o.home);
  const daemon = o.daemon ?? rawDaemonJson(o.configFile);
  const mode = machineConfigMode(daemon.machineConfig);
  // w10826: read machine.json once on a single open fd (fstat + read) so we compute its trust stamp and report from the
  // exact same bytes with 1 read + 1 SHA-256 instead of 3 reads + 2 SHA-256, with zero TOCTOU window.
  const platform = o.platform ?? process.platform;
  const { stamp: fileStamp, text, readError } = readFileWithStamp(file);
  const currentStamp = trustStampFrom(fileStamp, daemon, platform);
  const report = machineConfigReport(file, text, daemon, { root: o.root, home: o.home, readError });
  const checked = o.trust && o.trust.stamp === currentStamp ? o.trust : undefined;
  const trust = mode === 'warn' ? {} : checked ? (checked.held ? { held: checked.held } : { trusted: true as const }) : { held: 'not checked yet' };
  // w7076, either mode: who else may write the file, as the last check found; `unchecked` (never sent) asks for a check.
  const writers = checked?.writers ? { writers: checked.writers } : {};
  const unchecked = !checked && (mode === 'enforce' || report.state !== 'missing') ? { unchecked: true as const } : {};
  const writersMode = mode === 'enforce' && machineConfigWritersMode(daemon.machineConfigWriters) === 'enforce' ? { writersMode: 'enforce' as const } : {};
  return { ...report, mode, ...trust, ...writers, ...writersMode, ...unchecked };
}

function readFileWithStamp(file: string): { stamp: string; text?: string; readError?: string } {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { stamp: 'missing' };
    return { stamp: 'missing', readError: (e as Error).message };
  }
  try {
    const s = fs.fstatSync(fd, { bigint: true });
    const buf = fs.readFileSync(fd);
    const sum = s.size < 1_000_000n ? crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16) : 'big';
    return { stamp: `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}:${sum}`, text: buf.toString('utf8') };
  } catch (e) {
    return { stamp: 'missing', readError: (e as Error).message };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // already closed
    }
  }
}

/** w7002: the file as it is now (its size, change time and inode), or "missing": a trust check holds for one stamp only. */
export function machineConfigStamp(file: string): string {
  try {
    // bigint: an NTFS file id is past a Number's exact integers (measured on BEAST's F:, w7002 review N3).
    const s = fs.statSync(file, { bigint: true });
    // w7076: and its bytes. Whoever can write the file can put its write and change times back after a same-size edit
    // (SetFileInformationByHandle FileBasicInfo; measured on BEAST's ReFS F: and on CI's NTFS, docs/machine-config.md),
    // so the times alone would keep a verdict for a file it was not made on. The file is a few hundred bytes.
    const sum = s.size < 1_000_000n ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16) : 'big';
    return `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}:${sum}`;
  } catch {
    return 'missing';
  }
}

/**
 * What a trust verdict holds for (w7002 review N7): the file as it is now, and daemon.json's worker fence as written, so
 * turning the fence off or on makes the verdict "not checked yet" again (the machine id is the daemon's own, fixed).
 */
function trustStampFrom(fileStamp: string, daemon: Record<string, unknown>, platform: NodeJS.Platform): string {
  // w7076 review (w7084): the mode too, since a warn check checks only the writers: a daemon.json switched to enforce under
  // the same daemon must check the file again before it is trusted.
  // w7076: and the writers mode, since a verdict made under writers warn never held the file for its writers.
  return `${fileStamp}|fence ${JSON.stringify(daemon[workerFenceOf(platform).key] ?? null)}|mode ${machineConfigMode(daemon.machineConfig)}|writers ${machineConfigWritersMode(daemon.machineConfigWriters)}`;
}

function trustStamp(file: string, daemon: Record<string, unknown>, platform: NodeJS.Platform): string {
  return trustStampFrom(machineConfigStamp(file), daemon, platform);
}

/**
 * w7002: how long the daemon waits before its next trust check, or undefined for none (review 2: one rule, tested):
 * `failures` checks in a row that gave no verdict to keep. An owner check that could not run waits 1, 2, 4 ... minutes,
 * a file that changed during its check 5, 10, 20 ... seconds; both at most 30 minutes.
 */
export function machineConfigRecheckDelay(failures: number, why: 'retry' | 'changed' | undefined): number | undefined {
  if (!why || failures < 1) return undefined;
  return Math.min((why === 'retry' ? 60_000 : 5_000) * 2 ** Math.min(failures - 1, 20), 30 * 60_000);
}

/**
 * w7002: whether an enforcing daemon may have the portal act on its file, as an enforcing update would act on it
 * (convergeDaemonConfig with the owner check): `held` says why not. Warn, or no file: nothing is held. The owner check
 * runs PowerShell on Windows, so the daemon runs this once after it starts, never in its hello. `retry`: the owner could
 * not be read (PowerShell slow or failing), so the verdict is not one to keep (w7002 review S5).
 */
export async function machineConfigTrust(o: {
  configFile?: string;
  daemon?: Record<string, unknown>;
  id: string;
  home: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  file?: string;
  /** Tests: the owner check (machineConfigOwnerProblem). */
  ownerCheck?: (file: string, platform: NodeJS.Platform) => Promise<string | undefined>;
  /** Tests: the writers check (machineConfigWriters). */
  writersCheck?: (file: string, platform: NodeJS.Platform) => Promise<string | undefined>;
}): Promise<{ held?: string; stamp: string; retry?: true; writers?: string }> {
  const platform = o.platform ?? process.platform;
  const file = o.file ?? machineConfigPath(platform, o.env ?? process.env, o.home);
  const daemon = o.daemon ?? rawDaemonJson(o.configFile);
  // Taken before the read, so a file changed during the check reads as another stamp and is checked again.
  const stamp = trustStamp(file, daemon, platform);
  const read = readMachineConfigFile(file);
  // w7076, either mode: who else may write it is reported; it holds the file only under machineConfigWriters enforce.
  let writers: string | undefined;
  if (read.state === 'read') {
    try {
      writers = await (o.writersCheck ?? ((f, p) => machineConfigWriters(f, { platform: p })))(file, platform);
    } catch (e) {
      writers = `${WRITERS_UNREAD} (${(e as Error).message.split(/\r?\n/)[0]})`;
    }
  }
  const unread = writers?.startsWith(WRITERS_UNREAD) ? { retry: true as const } : {};
  const w = writers ? { writers } : {};
  if (machineConfigMode(daemon.machineConfig) !== 'enforce') return { stamp, ...w, ...unread };
  const fence = workerFenceOf(platform);
  let ownerProblem: string | undefined;
  if (read.state === 'read' && daemon[fence.key] === fence.want) {
    try {
      ownerProblem = await (o.ownerCheck ?? ((f, p) => machineConfigOwnerProblem(f, { platform: p })))(file, platform);
    } catch (e) {
      ownerProblem = `${OWNER_UNREAD} (${(e as Error).message.split(/\r?\n/)[0]})`;
    }
  }
  const held = convergeDaemonConfig({ daemon, id: o.id, platform, read, ownerProblem, writersProblem: writers }).held;
  if (!held) return { stamp, ...w, ...unread };
  // The owner check's own answer says it could not run (review 2: never a match inside another reason's text).
  return ownerProblem?.startsWith(OWNER_UNREAD) ? { held, stamp, retry: true, ...w } : { held, stamp, ...w, ...unread };
}

// ---------------------------------------------------------------- enforce stage (w6949): the installer's and updater's IO

/** The file as the converge step reads it: missing, unreadable (the error's message, never the contents) or its text. */
export function readMachineConfigFile(file: string): MachineConfigRead {
  try {
    return { state: 'read', text: fs.readFileSync(file, 'utf8') };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'unreadable', reason: (e as Error).message };
  }
}

/** How an owner check that could not run begins its reason (machineConfigTrust retries it). */
export const OWNER_UNREAD = 'its owner could not be read';

/** Owners a file of the config may have on Windows besides the daemon's own account: Administrators and SYSTEM. */
export const TRUSTED_OWNER_SIDS = ['S-1-5-32-544', 'S-1-5-18'] as const;

const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Why the file and its folder cannot be trusted, else undefined (w6950 review F6): each must be owned by this account, an
 * administrator or SYSTEM (Windows, `trustedSids` adds the daemon task's user for an elevated update), or by this user or
 * root and writable by nobody else (macOS, Linux). A file another account planted is refused, never acted on.
 */
export async function machineConfigOwnerProblem(file: string, o: { platform?: NodeJS.Platform; trustedSids?: string[] } = {}): Promise<string | undefined> {
  const dir = path.dirname(file);
  if ((o.platform ?? process.platform) === 'win32') {
    // A Low-integrity worker (workerIntegrity low) makes files owned by the task's own user, so the owner alone does not
    // tell: the mandatory label does, and Get-Acl's Sddl leaves it out while icacls prints it (measured on BEAST, w6949).
    const script = `$ErrorActionPreference='Stop'; foreach ($p in @(${psQuote(dir)},${psQuote(file)})) { (Get-Acl -LiteralPath $p).GetOwner([Security.Principal.SecurityIdentifier]).Value; if ((icacls.exe $p | Out-String) -match 'Mandatory Label\\\\(Low|Untrusted) Mandatory Level') { 'low' } else { 'ok' } }; [Security.Principal.WindowsIdentity]::GetCurrent().User.Value`;
    let out: string;
    // Windows PowerShell 5.1 started from a PowerShell 7 session (install.ps1 run in pwsh, a GitHub step) inherits pwsh's
    // PSModulePath, and Get-Acl's module (Microsoft.PowerShell.Security) then fails to load (w7001, CI at 989cc7c1): with
    // the variable left out, 5.1 builds its own default.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
    try {
      out = (await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 60_000, windowsHide: true, env })).stdout;
    } catch (e) {
      // The message's first line is the command echoed back; PowerShell's own reason is in stderr.
      const why = String((e as { stderr?: unknown }).stderr ?? '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? (e as Error).message.split(/\r?\n/)[0];
      return `${OWNER_UNREAD} (${why})`;
    }
    // Fewer than its five lines (PowerShell exited 0 but printed nothing, say) is no verdict either (review 2).
    const lines = out.split(/\r?\n/).filter((l) => l.trim()).length;
    if (lines < 5) return `${OWNER_UNREAD} (PowerShell printed ${lines} of its 5 lines)`;
    return windowsOwnerProblem(out, o.trustedSids);
  }
  const uid = process.getuid?.() ?? -1;
  for (const [what, p] of [['its folder', dir], ['the file', file]] as const) {
    const s = fs.statSync(p);
    if (s.uid !== uid && s.uid !== 0) return `${what} is owned by uid ${s.uid}, not this user (${uid}) or root`;
    if (s.mode & 0o022) return `${what} is writable by its group or others (mode ${(s.mode & 0o777).toString(8)})`;
  }
  return undefined;
}

/**
 * The Windows check's verdict from its script's lines: the folder's owner and label, the file's, then this session's SID.
 * Exported for tests.
 */
export function windowsOwnerProblem(out: string, trustedSids: string[] = []): string | undefined {
  const [dirOwner, dirLabel, fileOwner, fileLabel, me] = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const trusted = new Set([...(me ? [me] : []), ...TRUSTED_OWNER_SIDS, ...trustedSids]);
  for (const [what, sid, label] of [['its folder', dirOwner, dirLabel], ['the file', fileOwner, fileLabel]] as const) {
    if (!sid || !trusted.has(sid)) return `${what} is owned by ${sid ?? 'nobody it could read'}, not this account, an administrator or SYSTEM`;
    if (label !== 'ok') return `${what} has a ${label === 'low' ? 'Low or Untrusted' : 'unreadable'} integrity label, so a fenced worker could have written it`;
  }
  return undefined;
}

/**
 * w7002, enforce: the portal's values (sanitizePortalWrite's) written into the file's portal section, the rest of the file
 * as it is. Only into a file the daemon's last trust check (`trust`) trusted, read at that check's stamp: a file changed
 * since may be another account's, and the daemon's write would make it its own. Returns why it was not written, else
 * undefined.
 */
export function writeMachineConfigPortal(o: { configFile?: string; home: string; trust?: { held?: string; stamp: string }; values: Record<string, unknown>; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; file?: string }): string | undefined {
  const platform = o.platform ?? process.platform;
  const file = o.file ?? machineConfigPath(platform, o.env ?? process.env, o.home);
  const daemon = rawDaemonJson(o.configFile);
  if (machineConfigMode(daemon.machineConfig) !== 'enforce') return 'daemon.json machineConfig is not enforce';
  if (!o.trust) return 'the file is not checked yet';
  if (o.trust.held) return o.trust.held;
  const changed = 'the file changed since its check (it is checked again first)';
  if (trustStamp(file, daemon, platform) !== o.trust.stamp) return changed;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return (e as Error).message.split(/\r?\n/)[0];
  }
  if (trustStamp(file, daemon, platform) !== o.trust.stamp) return changed;
  const p = parseMachineConfig(text);
  if ('error' in p) return p.error.slice(0, 160);
  try {
    // w7080: an update's write landing meanwhile is kept; this is refused as a changed file and written again after the
    // check it starts (the daemon's pending write).
    writeMachineConfigFile(file, { ...p.config, portal: portalSectionAfter(p.config.portal ?? {}, o.values) }, { expect: text });
  } catch (e) {
    return (e as Error).message.split(/\r?\n/)[0];
  }
  return undefined;
}

/** w7080: the file changed between the read a write was made from and its rename (writeMachineConfigFile `expect`). */
export class MachineConfigRaced extends Error {
  constructor() {
    super('the file changed since its check (another write landed while this one was made)');
  }
}

function currentText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Writes the file whole (a temp file renamed over it), its folder made first; on macOS and Linux writable by its owner only.
 * A file already holding these bytes is left alone (unless `always`: a seed, whose owner was never checked), so its
 * modified time says when its bytes last changed (w7038). Returns whether it wrote. A refused replace (w7002 re-review)
 * leaves no temp file behind.
 */
export function writeMachineConfigFile(file: string, config: MachineConfig, o: { always?: boolean; expect?: string | null } = {}): boolean {
  const text = `${JSON.stringify(config, null, 2)}\n`;
  try {
    if (!o.always && fs.readFileSync(file, 'utf8') === text) return false;
  } catch {
    // missing or unreadable: written below
  }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  // w7076: a new name of its own, made only if nobody made it first ('wx'), so a file another account planted at a name
  // it could guess is never written into and renamed over the config with that account's permissions.
  const tmp = path.join(dir, `.machine.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let made = false;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o644, flag: 'wx' });
    made = true;
    // w7080: the updater and the daemon both write the file (its daemon section and its portal section). With `expect`,
    // the text the write was made from (null: there was none), the file is read once more just before the rename, and a
    // write made meanwhile by the other is kept: this one is refused (MachineConfigRaced) and its caller merges again.
    if (o.expect !== undefined && currentText(file) !== o.expect) throw new MachineConfigRaced();
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      if (made) fs.rmSync(tmp, { force: true });
    } catch {
      // the write's own error is the one to say
    }
    throw e;
  }
  return true;
}

/**
 * The daemon.json an enforcing update replaced, kept beside it until the update is seen through (w6949's recovery): the
 * link job's put-back restores it with the old code (restoreDaemonJsonBefore), so a value from the file that keeps the
 * new daemon from coming back never needs a person at the machine.
 */
export const DAEMON_JSON_BEFORE = 'daemon.json.machine-config-before';

/** Keep daemon.json as it is before an enforcing update changes it. */
export function keepDaemonJsonBefore(configFile: string) {
  fs.copyFileSync(configFile, path.join(path.dirname(configFile), DAEMON_JSON_BEFORE));
}

/** Drop the kept copy: the update was seen through, or a new update starts (a copy is only ever the running update's). */
export function dropDaemonJsonBefore(configFile: string) {
  fs.rmSync(path.join(path.dirname(configFile), DAEMON_JSON_BEFORE), { force: true });
}

/**
 * The put-back's half (scripts/worker/linkJob.ts putBack): the kept daemon.json goes back in place with `machineConfig`
 * set to warn, so the next update does not apply the file again and only reports where daemon.json is off it. True when
 * one was put back.
 */
export function restoreDaemonJsonBefore(daemonDir: string): boolean {
  const kept = path.join(daemonDir, DAEMON_JSON_BEFORE);
  if (!fs.existsSync(kept)) return false;
  const text = fs.readFileSync(kept, 'utf8');
  const j = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as Record<string, unknown>;
  const file = path.join(daemonDir, 'daemon.json');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...j, machineConfig: 'warn' }, null, 2)}\n`);
  fs.renameSync(tmp, file);
  fs.rmSync(kept, { force: true });
  return true;
}

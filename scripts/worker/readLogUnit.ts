/**
 * The read log's root unit on Linux (w7025; machine/readLog.ts, docs/worker-fence.md "The read log"). fanotify's file-system
 * marks take root, so an install or update run at a terminal puts machine/linuxReadLog.py in a root-owned folder and enables
 * ffw-readlog.service in its one sudo step (readLogUnit.sh). An unattended update never runs sudo: it reads whether the
 * unit is there and current, and an absent one is helper drift (`readLogUnit missing`), put right by the next terminal run.
 *
 * Several daemons of one account (w7367): each daemon's unit names its own instance (readLogInstance: ffw-readlog.service for
 * com.fffactory.daemon, ffw-readlog-<x>.service for com.fffactory.daemon.<x>), with its own socket; the helper's folder is shared.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LINUX_READ_LOG_HELPER_DIR, readLogInstance } from '../../machine/readLogNames.ts';

export const READ_LOG_HELPER_SRC = path.join(import.meta.dirname, '..', '..', 'machine', 'linuxReadLog.py');
export const READ_LOG_STEP_SRC = path.join(import.meta.dirname, 'readLogUnit.sh');
/** The unit file of the read log instance that serves `unit` (the daemon's systemd unit or label). Throws when it has no instance. */
export const readLogUnitFile = (unit: string) => `/etc/systemd/system/${readLogInstance(unit).linuxUnit}`;
/** The main daemon's instance's unit file (the one before w7367). */
export const READ_LOG_UNIT_FILE = readLogUnitFile('com.fffactory.daemon');

/** The helper as this install has it: its bytes and their SHA-256 (the name of its copy in the root-owned folder). */
export function readLogHelper(src = READ_LOG_HELPER_SRC): { source: Buffer; sha: string } {
  const source = fs.readFileSync(src);
  return { source, sha: crypto.createHash('sha256').update(source).digest('hex') };
}

/**
 * sudo's arguments: the step's text on its command line (read here, from this install's own code), so root runs nothing from
 * a path the account can write after the prompt; /usr/bin/sudo and /bin/sh by their full paths.
 */
export function readLogUnitArgs(action: 'add' | 'remove', o: { uid?: number; unit?: string; sha?: string } = {}, script = fs.readFileSync(READ_LOG_STEP_SRC, 'utf8')): string[] {
  // remove with no unit takes the main daemon's instance, as before w7367
  const rest = action === 'add' ? [String(o.uid), o.unit!, o.sha!] : o.unit ? [o.unit] : [];
  return ['--', '/bin/sh', '-c', script, 'ffw-readlog-step', action, ...rest];
}

/**
 * What the unit's ExecStart says for this daemon and helper. Another instance than the main one's names its socket (readLogUnit.sh
 * writes the same line); the main one's has no --socket, so a unit installed before w7367 is still current.
 */
export function readLogExecStart(uid: number, unit: string, sha: string): string {
  const inst = readLogInstance(unit);
  return `ExecStart=/usr/bin/python3 -I -S -B ${LINUX_READ_LOG_HELPER_DIR}/ffreadlog-${sha}.py --serve --uid ${uid} --unit ${unit}${inst.suffix ? ` --socket ${inst.linuxSocket}` : ''}`;
}

/**
 * Whether the unit runs this install's helper for this daemon, read without root (the unit file and the helper's folder are
 * world-readable): `current`, `stale` (another helper or daemon: an install at a terminal refreshes it) or `missing`. Throws
 * when `unit` has no instance (readLogInstance).
 */
export function readLogUnitState(uid: number, unit: string, sha: string, read: (p: string) => string | undefined = readOrUndefined, exists: (p: string) => boolean = fs.existsSync): 'current' | 'stale' | 'missing' {
  const text = read(readLogUnitFile(unit));
  if (text === undefined) return 'missing';
  const lines = text.split('\n');
  return lines.includes(readLogExecStart(uid, unit, sha)) && exists(`${LINUX_READ_LOG_HELPER_DIR}/ffreadlog-${sha}.py`) ? 'current' : 'stale';
}

function readOrUndefined(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

/** Runs the root step through sudo (its password from the terminal); the helper on its stdin. Resolves to its exit code. */
export function runReadLogUnit(action: 'add' | 'remove', o: { uid?: number; unit?: string; helper?: { source: Buffer; sha: string }; sudoFlags?: string[] } = {}): Promise<number> {
  const h = action === 'add' ? (o.helper ?? readLogHelper()) : undefined;
  const args = readLogUnitArgs(action, { ...(o.uid !== undefined ? { uid: o.uid } : {}), ...(o.unit ? { unit: o.unit } : {}), ...(h ? { sha: h.sha } : {}) });
  return new Promise((resolve) => {
    // sudoFlags: CI's root test only (-n: no password there)
    const child = spawn('/usr/bin/sudo', [...(o.sudoFlags ?? []), ...args], { stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('error', () => resolve(127));
    child.on('exit', (code) => resolve(code ?? 1));
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(h?.source);
  });
}

/**
 * w8544, moved here by w8597: whether this process sees every process on the machine. Below Medium integrity on Windows,
 * Win32_Process lists no Medium process; in a Landlock domain on Linux, another process's working folder cannot be read.
 * machine/ffuSlotTakeSweep.ts plans only on a partial view, and machine/ffuSlots.ts frees a slot on the shorter limits only on
 * a whole one.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { integrityOf } from './agentIntegrity.ts';

/** Why this process's view of the machine's processes is partial on this OS, or undefined when it is whole. */
export function partialView(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === 'win32') {
    // integrityOf reads the English label only: a localised Windows reads as unread, and only plans (fails safe).
    const level = windowsIntegrity();
    return level === 'medium' || level === 'high' || level === 'system' ? undefined : `at ${level ?? 'an unread'} integrity the process list is partial (w8544)`;
  }
  if (platform === 'linux') return linuxPartialWhy(linuxOwnLinks());
  return undefined; // macOS: Seatbelt is (allow default) and lsof lists this user's processes
}

/**
 * w10073: whether this process's view of command lines (`ps -axww -o command=` / Win32_Process) is partial.
 * Unlike `partialView` (which also checks `/proc/<pid>/cwd` for `ffuSlotTakeSweep`), Linux `/proc/<pid>/cmdline` is
 * mode 0444 and readable for all same-user processes even when a Landlock fence or PR_SET_DUMPABLE=0 refuses `/cwd`.
 * Only an unreadable `/proc` makes Linux command-line inspection partial.
 */
export function cmdlinePartialView(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === 'win32') {
    const level = windowsIntegrity();
    return level === 'medium' || level === 'high' || level === 'system' ? undefined : `at ${level ?? 'an unread'} integrity the process list is partial (w8544)`;
  }
  if (platform === 'linux') {
    try {
      fs.readdirSync('/proc');
      return undefined;
    } catch {
      return 'no /proc to read: the process list is partial (w8544)';
    }
  }
  return undefined;
}

/** Each of this user's processes and the error code reading its working folder gave (undefined: read). */
function linuxOwnLinks(): { pid: number; code?: string }[] {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  let names: string[] = [];
  try {
    names = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  } catch {
    return [{ pid: 0, code: 'NOPROC' }];
  }
  const out: { pid: number; code?: string }[] = [];
  for (const n of names) {
    try {
      if (uid !== undefined && fs.statSync(`/proc/${n}`).uid !== uid) continue; // another user's: never readable, not ours to judge
      fs.readlinkSync(`/proc/${n}/cwd`);
      out.push({ pid: Number(n) });
    } catch (e) {
      out.push({ pid: Number(n), code: (e as NodeJS.ErrnoException).code });
    }
  }
  return out;
}

/** A Landlock domain shows as EACCES or EPERM on a same-user process's cwd; one that ended meanwhile (ENOENT) says nothing. */
export function linuxPartialWhy(links: { pid: number; code?: string }[]): string | undefined {
  if (links.some((l) => l.code === 'NOPROC')) return 'no /proc to read: the process list is partial (w8544)';
  const refused = links.filter((l) => l.code === 'EACCES' || l.code === 'EPERM');
  return refused.length ? `${refused.length} of this user's processes refuse a read of their working folder (pid ${refused[0].pid}; a Landlock fence): the process list is partial (w8544)` : undefined;
}

/** This process's integrity level from `whoami /groups` (machine/agentIntegrity.ts), or undefined when it cannot be read. */
function windowsIntegrity(): string | undefined {
  const whoami = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
  const r = spawnSync(whoami, ['/groups'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return r.status === 0 ? integrityOf(r.stdout ?? '') : undefined;
}

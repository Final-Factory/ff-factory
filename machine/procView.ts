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
import { run } from '../server/proc.ts';

/** Why this process's view of the machine's processes is partial on this OS, or undefined when it is whole. */
export function partialView(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === 'win32') {
    // integrityOf reads the English label only: a localised Windows reads as unread, and only plans (fails safe).
    return windowsPartialWhy(windowsIntegrity());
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
    return windowsPartialWhy(windowsIntegrity());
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

/** cmdlinePartialView for a caller on the daemon's event loop: Windows' answer is asked for off it. `read`: false when it could not be told now. */
export async function cmdlinePartialViewAsync(platform: NodeJS.Platform = process.platform, ask: typeof run = run): Promise<{ why?: string; read: boolean }> {
  if (platform !== 'win32') return { why: cmdlinePartialView(platform), read: true };
  const r = await ask(whoamiExe(), ['/groups'], { timeoutMs: 15_000 });
  const level = r.code === 0 ? integrityOf(r.stdout) : undefined;
  const why = windowsPartialWhy(level);
  const unread = r.timedOut ? 'whoami did not answer in 15 s' : r.code !== 0 ? `whoami ended with ${r.code}` : "no level in whoami's answer";
  return { why: why && level === undefined ? `${why}: ${unread}` : why, read: level !== undefined };
}

/** One of this user's processes: the error code reading its working folder gave (undefined: read), and for a refused one what it is. */
export interface OwnLink {
  pid: number;
  code?: string;
  ppid?: number;
  /** Its command line's words (/proc/<pid>/cmdline, which any process may read). */
  argv?: string[];
  /** The file it was started from, as the kernel names it (Name in /proc/<pid>/status, 15 characters). */
  name?: string;
}

/** Each of this user's processes and whether its working folder could be read. */
function linuxOwnLinks(): OwnLink[] {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  let names: string[] = [];
  try {
    names = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  } catch {
    return [{ pid: 0, code: 'NOPROC' }];
  }
  const out: OwnLink[] = [];
  for (const n of names) {
    try {
      if (uid !== undefined && fs.statSync(`/proc/${n}`).uid !== uid) continue; // another user's: never readable, not ours to judge
      fs.readlinkSync(`/proc/${n}/cwd`);
      out.push({ pid: Number(n) });
    } catch (e) {
      out.push({ pid: Number(n), code: (e as NodeJS.ErrnoException).code, ...whatItIs(n) });
    }
  }
  return withParents(out, (pid) => whatItIs(String(pid)));
}

/** An (sd-pam) is known by its parent, and that one's working folder can be readable (systemd before 254): say what it is too. */
export function withParents(links: OwnLink[], what: (pid: number) => Partial<OwnLink>): OwnLink[] {
  for (const l of links) {
    const up = l.code && l.argv?.[0] === '(sd-pam)' ? links.find((x) => x.pid === l.ppid) : undefined;
    if (up && !up.argv) Object.assign(up, what(up.pid));
  }
  return links;
}

function whatItIs(pid: string): Pick<OwnLink, 'ppid' | 'argv' | 'name'> {
  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    while (argv.length && !argv[argv.length - 1]) argv.pop();
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const ppid = Number(/^PPid:\s*(\d+)/m.exec(status)?.[1]);
    const name = /^Name:\t(.*)$/m.exec(status)?.[1];
    return { argv, ...(name ? { name } : {}), ...(Number.isInteger(ppid) ? { ppid } : {}) };
  } catch {
    return {}; // it stays a process nobody could identify, which keeps the slot
  }
}

/** Where a distribution installs its own programs: only root writes there. */
const SYSTEM_BIN = ['/usr/bin/', '/bin/', '/usr/lib/', '/lib/'];

/**
 * w11118: the login session's own processes, whose working folder the kernel hides from every other process, fenced or not:
 * the user's service manager holds a capability other processes lack, and its (sd-pam) helper, ssh-agent and gpg-agent switch
 * off being looked at because they hold keys. Any Linux computer with a desktop has them. On biscuit those five kept every
 * sweep from deleting: 288 takes in a row planned and removed nothing, though the daemon ran them outside the fence.
 * An agent counts by its system path, or by its bare name (`eval $(ssh-agent)`), and the kernel's name for it must agree.
 * They are read in another way, by what they are: none of them builds, or runs or reads anything in a cargo target. Only
 * these: any other process that refuses the read still means the view is partial, a shell that ssh-agent started included
 * (it is a process of its own).
 */
export function sessionOwnProcess(l: OwnLink, links: readonly OwnLink[]): boolean {
  const program = l.argv?.[0] ?? '';
  const systemd = (x: OwnLink | undefined) => x?.ppid === 1 && /^(\/usr)?\/lib\/systemd\/systemd$/.test(x.argv?.[0] ?? '') && !!x.argv?.includes('--user');
  if (systemd(l)) return true;
  if (program === '(sd-pam)') return systemd(links.find((x) => x.pid === l.ppid));
  return ['ssh-agent', 'gpg-agent'].some((n) => l.name === n && ['', ...SYSTEM_BIN].some((d) => program === d + n));
}

/** A Landlock domain shows as EACCES or EPERM on a same-user process's cwd; one that ended meanwhile (ENOENT) says nothing. */
export function linuxPartialWhy(links: OwnLink[]): string | undefined {
  if (links.some((l) => l.code === 'NOPROC')) return 'no /proc to read: the process list is partial (w8544)';
  const refused = links.filter((l) => (l.code === 'EACCES' || l.code === 'EPERM') && !sessionOwnProcess(l, links));
  if (!refused.length) return undefined;
  const named = refused.slice(0, 3).map((l) => `pid ${l.pid}${l.argv?.[0] ? ` ${path.basename(l.argv[0].split(/[\s:]/)[0]!).slice(0, 40)}` : ''}`).join(', ');
  return `${refused.length} of this user's processes refuse a read of their working folder (${named}${refused.length > 3 ? ', ...' : ''}): the process list is partial (w8544)`;
}

/** This process's integrity level from `whoami /groups` (machine/agentIntegrity.ts), or undefined when it cannot be read. */
const whoamiExe = (): string => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
const windowsPartialWhy = (level: string | undefined): string | undefined =>
  level === 'medium' || level === 'high' || level === 'system' ? undefined : `at ${level ?? 'an unread'} integrity the process list is partial (w8544)`;
export function windowsIntegrity(): string | undefined {
  const whoami = whoamiExe();
  const r = spawnSync(whoami, ['/groups'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return r.status === 0 ? integrityOf(r.stdout ?? '') : undefined;
}

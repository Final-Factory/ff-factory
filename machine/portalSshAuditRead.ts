/**
 * w7722, warn only: the daemon's reads for the portal's ssh key audit (machine/portalSshAudit.ts judges them). Every read
 * is unelevated, runs nothing as another account and changes nothing: two authorized_keys files, sshd's login record of
 * the last 65 minutes, the account's groups and, for an admin account, whether `sudo -n -l` (which lists and runs
 * nothing) answers without a password. Each read that fails, or that cannot see sshd's record, says why, and the audit
 * reports it as unread (never as fine; review w7729).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADMIN_PROBE_PS, adminFromProbe } from './adminProbe.ts';
import type { ProbeRun } from './baseline.ts';
import { auditPortalSsh, type PortalSshAudit, type PortalSshAuditInput } from './portalSshAudit.ts';

/** The window of sshd's record each audit reads: an hour and a little, so hourly audits overlap rather than miss. */
export const AUDIT_WINDOW_MINUTES = 65;

/** What the portal says at connect (ToDaemon `portal_ssh`): its key's base64, its tailnet addresses, the mode. */
export interface PortalSshConfig {
  blob?: string;
  addrs: string[];
  mode: 'warn' | 'enforce';
  unused?: boolean;
}

/** The commands that read sshd's logins on each OS (unelevated). */
export function loginReadCommand(platform: NodeJS.Platform): { cmd: string; args: string[]; source: string } | undefined {
  // --info: sshd logs "Accepted publickey" at info level, which log show leaves out without it (log(1); w7729 B5).
  if (platform === 'darwin') return { cmd: '/usr/bin/log', args: ['show', '--info', '--last', `${AUDIT_WINDOW_MINUTES}m`, '--style', 'syslog', '--predicate', 'process BEGINSWITH "sshd"'], source: 'macOS unified log' };
  // No -q: it hides journalctl's warning that a normal user sees only their own journal (journalctl(1); w7729 B4).
  // sshd-session and sshd-auth are OpenSSH 9.8+'s split processes.
  if (platform === 'linux') return { cmd: 'journalctl', args: ['--no-pager', '-o', 'cat', '--since', `-${AUDIT_WINDOW_MINUTES}min`, '_COMM=sshd', '_COMM=sshd-session', '_COMM=sshd-auth'], source: 'journal' };
  if (platform === 'win32')
    return {
      cmd: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        // -LogName with -FilterXPath, not -FilterHashtable: the hashtable form answers a log it may not read with
        // NoMatchingEventsFound, the same as an empty one (measured on LothDesktop, w7729 B3). In this form no access is
        // UnauthorizedAccessException and only a readable, empty window is NoMatchingEventsFound.
        `try { Get-WinEvent -LogName 'OpenSSH/Operational' -FilterXPath '*[System[TimeCreated[timediff(@SystemTime) <= ${AUDIT_WINDOW_MINUTES * 60_000}]]]' -ErrorAction Stop | ForEach-Object { $_.Message } } catch { if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { exit 0 }; [Console]::Error.WriteLine($_.Exception.GetType().Name + ': ' + $_.Exception.Message); exit 3 }`,
      ],
      source: 'OpenSSH/Operational event log',
    };
  return undefined;
}

/** Whether an account in these groups reads the whole system journal (journalctl(1): systemd-journal, adm, wheel). */
export const readsSystemJournal = (groups: string[], uid: number | undefined) => uid === 0 || groups.some((g) => g === 'systemd-journal' || g === 'adm' || g === 'wheel');

/** The authorized_keys files to read: the one root.json records the key in, and the account's own (deduplicated). */
export async function keyFiles(root: string | undefined, home: string, read: (f: string) => string | Promise<string>): Promise<{ files: string[]; blob?: string }> {
  const out: string[] = [];
  let blob: string | undefined;
  try {
    const m = JSON.parse(await read(path.join(root ?? '', 'root.json'))) as { outside?: { kind?: string; name?: string; note?: string }[] };
    for (const x of Array.isArray(m.outside) ? m.outside : [])
      if (x?.kind === 'authorized-key' && typeof x.name === 'string') {
        out.push(x.name);
        if (typeof x.note === 'string') blob ??= x.note;
      }
  } catch {
    /* no root.json: a test install or an older one; the account's own file is still read */
  }
  out.push(path.join(home, '.ssh', 'authorized_keys'));
  const seen = new Set<string>();
  // One file named two ways (C:/x and C:\\x, or another case on Windows and macOS) is read once.
  const key = (f: string) => f.replace(/\\/g, '/').toLowerCase();
  return { files: out.filter((f) => (seen.has(key(f)) ? false : (seen.add(key(f)), true))), ...(blob ? { blob } : {}) };
}

/** Reads everything the audit needs and judges it; undefined when no key is known (no portal key, none recorded). */
export async function readPortalSshAudit(o: { cfg: PortalSshConfig; root?: string; run: ProbeRun; platform?: NodeJS.Platform; home?: string; read?: (f: string) => string | Promise<string>; uid?: number }): Promise<{ audit: PortalSshAudit; admin?: boolean } | undefined> {
  const platform = o.platform ?? process.platform;
  const read = o.read ?? ((f: string) => fs.promises.readFile(f, 'utf8')) // off the event loop (w11816);
  const kf = await keyFiles(o.root, o.home ?? os.homedir(), read);
  const blob = o.cfg.blob ?? kf.blob;
  if (!blob) return undefined;
  const files: PortalSshAuditInput['files'] = await Promise.all(kf.files.map(async (file) => {
    try {
      return { file, text: await read(file) };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // A missing file holds no key: read as empty. No access is unread (Windows' administrators' file, unelevated).
      if (code === 'ENOENT') return { file, text: '' };
      return { file, unread: code === 'EPERM' || code === 'EACCES' ? 'no access as this account (it needs elevation)' : (code ?? (e as Error).message) };
    }
  }));
  let admin: boolean | undefined;
  let sudoNoPassword: boolean | undefined;
  let groups: string[] | undefined;
  if (platform === 'win32') {
    const r = await o.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ADMIN_PROBE_PS], { timeoutMs: 30_000 }).catch(() => undefined);
    admin = r?.code === 0 ? adminFromProbe(r.stdout) : undefined;
  } else {
    const g = await o.run('id', ['-Gn'], { timeoutMs: 10_000 }).catch(() => undefined);
    if (g?.code === 0) {
      groups = g.stdout.split(/\s+/).filter(Boolean);
      admin = groups.some((x) => (platform === 'darwin' ? x === 'admin' : x === 'sudo' || x === 'wheel' || x === 'admin'));
    }
    // Only an admin account is asked: sudo reports (and mails) a non-sudoer's every try (sudoers mail_no_user). -l lists
    // and runs nothing; -n never asks; -k ignores a cached ticket, so only a rule that needs no password answers yes.
    if (admin) {
      const s = await o.run('sudo', ['-n', '-k', '-l', 'true'], { timeoutMs: 10_000 }).catch(() => undefined);
      sudoNoPassword = s ? s.code === 0 : undefined;
    }
  }
  const lr = loginReadCommand(platform);
  let logins: PortalSshAuditInput['logins'] = { unread: 'no reader on this OS', source: platform };
  if (lr && platform === 'linux' && !readsSystemJournal(groups ?? [], o.uid ?? process.getuid?.()))
    logins = { unread: groups ? 'the account is in none of systemd-journal, adm or wheel, so it sees only its own journal' : 'the account\'s groups could not be read', source: lr.source };
  else if (lr) {
    const r = await o.run(lr.cmd, lr.args, { timeoutMs: 60_000 }).catch((e: Error) => ({ code: -1, stdout: '', stderr: e.message }));
    const insufficient = /insufficient permissions|not seeing messages from other users|no journal files were opened/i.test(r.stderr);
    logins = r.code === 0 && !insufficient ? { text: r.stdout, source: lr.source } : { unread: (r.stderr || r.stdout || `exit ${r.code}`).trim().split(/\r?\n/)[0]!.slice(0, 160), source: lr.source };
  }
  const audit = auditPortalSsh({ blob, portalAddrs: o.cfg.addrs, files, logins, ...(admin !== undefined ? { admin } : {}), ...(sudoNoPassword !== undefined ? { sudoNoPassword } : {}), ...(o.cfg.unused ? { unused: true } : {}) });
  return { audit, ...(admin !== undefined ? { admin } : {}) };
}

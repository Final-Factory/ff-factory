/**
 * w7722, warn only: the daemon's reads for the portal's ssh key audit (machine/portalSshAudit.ts judges them). Every read
 * is unelevated and changes nothing: two authorized_keys files, sshd's login record of the last 65 minutes, the account's
 * groups and whether sudo answers without a password. Each read that fails says why, and the audit reports it as unread
 * (never as fine).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADMIN_PROBE_PS, adminFromProbe } from '../scripts/worker/portalSsh.ts';
import type { ProbeRun } from './baseline.ts';
import { auditPortalSsh, type PortalSshAudit, type PortalSshAuditInput } from './portalSshAudit.ts';

/** The window of sshd's record each audit reads: an hour and a little, so hourly audits overlap rather than miss. */
export const AUDIT_WINDOW_MINUTES = 65;

/** What the portal says at connect (ToDaemon `portal_ssh`): its key's base64, its tailnet addresses, the mode. */
export interface PortalSshConfig {
  blob?: string;
  addrs: string[];
  mode: 'warn';
  unused?: boolean;
}

/** The commands that read sshd's logins on each OS (unelevated). */
export function loginReadCommand(platform: NodeJS.Platform): { cmd: string; args: string[]; source: string } | undefined {
  if (platform === 'darwin') return { cmd: '/usr/bin/log', args: ['show', '--last', `${AUDIT_WINDOW_MINUTES}m`, '--style', 'syslog', '--predicate', 'process BEGINSWITH "sshd"'], source: 'macOS unified log' };
  if (platform === 'linux') return { cmd: 'journalctl', args: ['--no-pager', '-q', '-o', 'cat', '--since', `-${AUDIT_WINDOW_MINUTES}min`, '_COMM=sshd', '_COMM=sshd-session'], source: 'journal' };
  if (platform === 'win32')
    return {
      cmd: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        // No events in the window is an empty answer, not a failure; anything else (no access, no such log) fails.
        `try { Get-WinEvent -FilterHashtable @{ LogName = 'OpenSSH/Operational'; StartTime = (Get-Date).AddMinutes(-${AUDIT_WINDOW_MINUTES}) } -ErrorAction Stop | ForEach-Object { $_.Message } } catch { if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { exit 0 }; [Console]::Error.WriteLine($_.Exception.Message); exit 3 }`,
      ],
      source: 'OpenSSH/Operational event log',
    };
  return undefined;
}

/** The authorized_keys files to read: the one root.json records the key in, and the account's own (deduplicated). */
export function keyFiles(root: string | undefined, home: string, read: (f: string) => string): { files: string[]; blob?: string } {
  const out: string[] = [];
  let blob: string | undefined;
  try {
    const m = JSON.parse(read(path.join(root ?? '', 'root.json'))) as { outside?: { kind?: string; name?: string; note?: string }[] };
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
  return { files: out.filter((f) => (seen.has(f.toLowerCase()) ? false : (seen.add(f.toLowerCase()), true))), ...(blob ? { blob } : {}) };
}

/** Reads everything the audit needs and judges it; undefined when no key is known (no portal key, none recorded). */
export async function readPortalSshAudit(o: { cfg: PortalSshConfig; root?: string; run: ProbeRun; platform?: NodeJS.Platform; home?: string; read?: (f: string) => string }): Promise<{ audit: PortalSshAudit; admin?: boolean } | undefined> {
  const platform = o.platform ?? process.platform;
  const read = o.read ?? ((f: string) => fs.readFileSync(f, 'utf8'));
  const kf = keyFiles(o.root, o.home ?? os.homedir(), read);
  const blob = o.cfg.blob ?? kf.blob;
  if (!blob) return undefined;
  const files: PortalSshAuditInput['files'] = kf.files.map((file) => {
    try {
      return { file, text: read(file) };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // A missing file holds no key: read as empty. No access is unread (Windows' administrators' file, unelevated).
      if (code === 'ENOENT') return { file, text: '' };
      return { file, unread: code === 'EPERM' || code === 'EACCES' ? 'no access as this account (it needs elevation)' : (code ?? (e as Error).message) };
    }
  });
  const lr = loginReadCommand(platform);
  let logins: PortalSshAuditInput['logins'] = { unread: 'no reader on this OS', source: platform };
  if (lr) {
    const r = await o.run(lr.cmd, lr.args, { timeoutMs: 60_000 }).catch((e: Error) => ({ code: -1, stdout: '', stderr: e.message }));
    const insufficient = /insufficient permissions|not seeing messages from other users/i.test(r.stderr);
    logins = r.code === 0 && !insufficient ? { text: r.stdout, source: lr.source } : { unread: (r.stderr || r.stdout || `exit ${r.code}`).trim().split(/\r?\n/)[0]!.slice(0, 160), source: lr.source };
  }
  let admin: boolean | undefined;
  let sudoNoPassword: boolean | undefined;
  if (platform === 'win32') {
    const r = await o.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ADMIN_PROBE_PS], { timeoutMs: 30_000 }).catch(() => undefined);
    admin = r?.code === 0 ? adminFromProbe(r.stdout) : undefined;
  } else {
    const g = await o.run('id', ['-Gn'], { timeoutMs: 10_000 }).catch(() => undefined);
    if (g?.code === 0) admin = g.stdout.split(/\s+/).some((x) => (platform === 'darwin' ? x === 'admin' : x === 'sudo' || x === 'wheel' || x === 'admin'));
    // -k: ignore a cached sudo ticket, so only a NOPASSWD rule answers yes; -n: never ask.
    const s = await o.run('sudo', ['-n', '-k', 'true'], { timeoutMs: 10_000 }).catch(() => undefined);
    sudoNoPassword = s ? s.code === 0 : undefined;
  }
  const audit = auditPortalSsh({ blob, portalAddrs: o.cfg.addrs, files, logins, ...(admin !== undefined ? { admin } : {}), ...(sudoNoPassword !== undefined ? { sudoNoPassword } : {}), ...(o.cfg.unused ? { unused: true } : {}) });
  return { audit, ...(admin !== undefined ? { admin } : {}) };
}

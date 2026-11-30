// w7076: who else may write the machine config file (docs/machine-config.md, "Who may write it"). The owner check
// (machineConfig.ts machineConfigOwnerProblem) says whose the file and its folder are; this one reads their ACLs and modes
// and names every other principal that can change the file or replace it. Its answer is reported; under daemon.json
// machineConfigWriters enforce (with machineConfig enforce) it holds the file, the updater repairing first.

import { WRITERS_UNREAD } from '../shared/machineConfig.ts';

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

/** How a writers check that could not run begins its answer (shared, so the portal's words can tell it). */
export { WRITERS_UNREAD };

/** Administrators and SYSTEM (machineConfig.ts TRUSTED_OWNER_SIDS). */
const TRUSTED_SIDS = ['S-1-5-32-544', 'S-1-5-18'];
/** OWNER RIGHTS and CREATOR OWNER: the object's owner, trusted when the owner is. */
const OWNER_SIDS = ['S-1-3-4', 'S-1-3-0'];

/**
 * Rights that let a principal change the file or replace it (Windows access masks). The file: write data, append data,
 * delete, WRITE_DAC, WRITE_OWNER and the generic write and all. Its folder: delete-child (a rename over the file needs
 * it, or delete on the file), delete (the folder renamed away and another made in its place), WRITE_DAC, WRITE_OWNER and
 * generic all. Add-file and add-subfolder on the folder are not counted: they make new names, never this one, and
 * %ProgramData%'s Users have them on every machine (measured on BEAST, w7002 re-review P1-A).
 */
const FILE_RIGHTS: [number, string][] = [
  [0x2, 'write data'],
  [0x4, 'append data'],
  [0x10000, 'delete'],
  [0x40000, 'change permissions'],
  [0x80000, 'take ownership'],
  [0x40000000, 'generic write'],
  [0x10000000, 'generic all'],
];
const DIR_RIGHTS: [number, string][] = [
  [0x40, 'delete its files'],
  [0x10000, 'delete'],
  [0x40000, 'change permissions'],
  [0x80000, 'take ownership'],
  [0x10000000, 'generic all'],
];

const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * The Windows script: for the folder and then the file, `obj <dir|file>`, `owner <sid>`, `label <low|ok>` (icacls prints
 * the mandatory label, Get-Acl's rules leave it out: measured on BEAST, w6949), one `ace` line per access rule that applies
 * to the object itself (`ace <Allow|Deny> <mask> <propagation> <inherited True|False> <sid> <name>`), then `me <sid>` and `end`.
 */
export function windowsWritersScript(file: string): string {
  const dir = path.dirname(file);
  return [
    "$ErrorActionPreference='Stop'",
    `foreach ($o in @(@('dir',${psQuote(dir)}),@('file',${psQuote(file)}))) {`,
    '  $a = Get-Acl -LiteralPath $o[1]',
    "  'obj ' + $o[0]",
    "  'owner ' + $a.GetOwner([Security.Principal.SecurityIdentifier]).Value",
    "  if ((icacls.exe $o[1] | Out-String) -match 'Mandatory Label\\\\(Low|Untrusted) Mandatory Level') { 'label low' } else { 'label ok' }",
    '  foreach ($r in $a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {',
    "    $n = try { $r.IdentityReference.Translate([Security.Principal.NTAccount]).Value } catch { '' }",
    "    'ace {0} {1} {2} {3} {4} {5}' -f $r.AccessControlType, $r.FileSystemRights.value__, $r.PropagationFlags.value__, $r.IsInherited, $r.IdentityReference.Value, $n",
    '  }',
    '}',
    "'me ' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "'end'",
  ].join('\n');
}

/**
 * The Windows verdict from windowsWritersScript's lines: every principal but this account, the task's user
 * (`trustedSids`), Administrators, SYSTEM and a trusted owner that an Allow rule gives a right of FILE_RIGHTS on the file
 * or DIR_RIGHTS on its folder, an owner that is none of those (an owner may always change the permissions), and a Low or
 * Untrusted label (a fenced worker runs as the task's own user at Low integrity, so the label is what keeps it out).
 * Deny rules are not subtracted: a check that over-reports is safer than one that misses. Undefined: nobody else.
 * Exported for tests.
 */
export function windowsWritersProblem(out: string, trustedSids: string[] = []): string | undefined {
  const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.at(-1) !== 'end') return `${WRITERS_UNREAD} (PowerShell's answer was cut short)`;
  const me = lines.find((l) => l.startsWith('me '))?.slice(3);
  const trusted = new Set([...(me ? [me] : []), ...TRUSTED_SIDS, ...trustedSids]);
  const found: string[] = [];
  let what: 'its folder' | 'the file' | undefined;
  let ownerTrusted = false;
  const objs = new Set<string>();
  for (const l of lines) {
    const [kind, ...rest] = l.split(' ');
    if (kind === 'obj') {
      what = rest[0] === 'dir' ? 'its folder' : 'the file';
      objs.add(what);
    } else if (!what) continue;
    else if (kind === 'owner') {
      ownerTrusted = !!rest[0] && trusted.has(rest[0]);
      if (!ownerTrusted) found.push(`its owner ${rest[0] || '(unread)'} can change ${what}'s permissions`);
    } else if (kind === 'label' && rest[0] !== 'ok') found.push(`Low-integrity processes (a fenced worker) can write ${what} (its Low or Untrusted label)`);
    else if (kind === 'ace') {
      // w7140: an inherited rule is named as such; icacls /reset keeps it (it comes from the folder above). The older
      // five-field line (no inherited field) still reads.
      const inh = rest[3] === 'True' || rest[3] === 'False';
      const [type, mask, propagation] = rest;
      const [sid, ...name] = rest.slice(inh ? 4 : 3);
      const inherited = rest[3] === 'True' ? ` (inherited from the folder above${what === 'its folder' ? ' it' : ''}, which icacls /reset keeps)` : '';
      // An inherit-only rule (propagation bit 2) is for what the folder holds, never the folder itself.
      if (type !== 'Allow' || Number(propagation) & 2) continue;
      if (trusted.has(sid) || (OWNER_SIDS.includes(sid) && ownerTrusted)) continue;
      const rights = (what === 'the file' ? FILE_RIGHTS : DIR_RIGHTS).filter(([bit]) => (Number(mask) & bit) !== 0).map(([, n]) => n);
      if (rights.length) found.push(`${name.join(' ') || sid} (${sid}) can ${rights.join(', ')} on ${what}${inherited}`);
    }
  }
  if (objs.size < 2) return `${WRITERS_UNREAD} (PowerShell named ${objs.size} of the folder and the file)`;
  return found.length ? [...new Set(found)].join('; ') : undefined;
}

/**
 * The repair WARNING's note for a grant inherited from above (w7140). It reads only the clause windowsWritersProblem puts
 * at the end of an item ("on the file (inherited ...)" before "; " or the end), so an account name that holds the words
 * adds nothing (w7146 P3). Exported for tests.
 */
export function inheritedNote(after: string): string {
  return /on (?:the file|its folder) \(inherited from the folder above(?: it)?, which icacls \/reset keeps\)(?=; |$)/.test(after) ? ' The inherited grants come from a folder above it: close them there.' : '';
}

/** macOS ACL rights (ls -le) that change the file or replace it, on the file or its folder. */
const MAC_RIGHTS = new Set(['write', 'append', 'delete', 'delete_child', 'add_file', 'add_subdirectory', 'writesecurity', 'chown']);

/**
 * The macOS verdict for one object: its `ls -lde` (folder) or `ls -le` (file) output, its owner and mode, this user's
 * uid and name. Group and other write bits, an owner that is not this user or root, and every Allow ACL entry for anyone
 * but this user or root that grants a right of MAC_RIGHTS (macOS ACLs are not masked by the mode bits, unlike Linux's).
 * Exported for tests.
 */
export function macWriters(what: string, ls: string, st: { uid: number; gid: number; mode: number }, me: { uid: number; name: string }): string[] {
  const found = posixModeWriters(what, st, me.uid);
  for (const l of ls.split(/\r?\n/)) {
    const m = /^\s*\d+:\s+(\S+)\s+(?:inherited\s+)?(allow|deny)\s+(\S+)/.exec(l);
    if (!m || m[2] !== 'allow') continue;
    if (m[1] === `user:${me.name}` || m[1] === 'user:root') continue;
    const rights = m[3].split(',').filter((r) => MAC_RIGHTS.has(r));
    if (rights.length) found.push(`${m[1]} can ${rights.join(', ')} on ${what} (its ACL)`);
  }
  return found;
}

/** The mode bits' writers, on macOS and Linux alike. */
function posixModeWriters(what: string, st: { uid: number; gid: number; mode: number }, uid: number, shown = st.mode): string[] {
  const found: string[] = [];
  const mode = (shown & 0o777).toString(8);
  if (st.uid !== uid && st.uid !== 0) found.push(`its owner uid ${st.uid} can write ${what}`);
  if (st.mode & 0o020) found.push(`group gid ${st.gid} can write ${what} (mode ${mode})`);
  if (st.mode & 0o002) found.push(`everyone can write ${what} (mode ${mode})`);
  return found;
}

/**
 * The Linux verdict for one object: its `getfacl --omit-header --numeric` output (undefined: getfacl is not installed),
 * its owner and mode, this user's uid. A POSIX ACL's named entries and owning group reach only as far as its mask, and the
 * mode's group bits are the mask, so with no group write bit nobody named can write; getfacl, where there is one, names
 * who can. Exported for tests.
 */
export function linuxWriters(what: string, getfacl: string | undefined, st: { uid: number; gid: number; mode: number }, uid: number): string[] {
  if (getfacl === undefined || !/^mask::/m.test(getfacl)) return posixModeWriters(what, st, uid);
  // The group bits are the mask here and are judged through the ACL below; the mode said is still the real one (w7142).
  const found = posixModeWriters(what, { ...st, mode: st.mode & ~0o020 }, uid, st.mode);
  const mask = /^mask::(\S+)/m.exec(getfacl)?.[1] ?? '---';
  for (const l of getfacl.split(/\r?\n/)) {
    const m = /^(user|group):([^:]*):(\S+)/.exec(l.trim());
    if (!m || !m[3].includes('w') || !mask.includes('w')) continue;
    if (m[1] === 'user' && (m[2] === '' || Number(m[2]) === uid || m[2] === '0')) continue;
    found.push(`${m[1]} ${m[2] || `gid ${st.gid}`} can write ${what} (its ACL)`);
  }
  return found;
}

/**
 * Who but the file's owner, an administrator or SYSTEM (Windows) or this user or root (macOS, Linux) can write the
 * machine config file or replace it: one clause each, or undefined for nobody. A check that could not run begins with
 * WRITERS_UNREAD. `trustedSids`: the daemon task's user, for an elevated update. A file that is not there is WRITERS_UNREAD
 * too (ENOENT): the callers check only a file they read, so one gone by the check fails closed (w7145 P1).
 */
export async function machineConfigWriters(file: string, o: { platform?: NodeJS.Platform; trustedSids?: string[] } = {}): Promise<string | undefined> {
  const platform = o.platform ?? process.platform;
  const dir = path.dirname(file);
  try {
    if (platform === 'win32') {
      // Windows PowerShell 5.1 started from PowerShell 7 fails to load Get-Acl's module with pwsh's PSModulePath (w7001).
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
      const r = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsWritersScript(file)], { timeout: 60_000, windowsHide: true, env });
      return windowsWritersProblem(r.stdout, o.trustedSids);
    }
    const uid = process.getuid?.() ?? -1;
    const found: string[] = [];
    for (const [what, p] of [['its folder', dir], ['the file', file]] as const) {
      const st = fs.statSync(p);
      if (platform === 'darwin') {
        const ls = (await execFileP('ls', what === 'its folder' ? ['-lde', p] : ['-le', p], { timeout: 30_000 })).stdout;
        found.push(...macWriters(what, ls, st, { uid, name: (await execFileP('id', ['-un'], { timeout: 30_000 })).stdout.trim() }));
      } else {
        let acl: string | undefined;
        try {
          acl = (await execFileP('getfacl', ['--omit-header', '--numeric', '--absolute-names', p], { timeout: 30_000 })).stdout;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        found.push(...linuxWriters(what, acl, st, uid));
      }
    }
    return found.length ? found.join('; ') : undefined;
  } catch (e) {
    const why = String((e as { stderr?: unknown }).stderr ?? '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? (e as Error).message.split(/\r?\n/)[0];
    return `${WRITERS_UNREAD} (${why.slice(0, 200)})`;
  }
}

/**
 * The installer's and updater's repair, after they write the file (worker.ts machineConfigWrite): whatever lets anyone
 * else write the file or its folder is taken away where this account may, so a real machine never flags. macOS and Linux:
 * the group and other write bits off, and the ACL removed (chmod -N, setfacl -b), on what this user owns. Windows: icacls
 * /reset (the permissions its folder hands down, its explicit rules dropped) on the one that flags; the updater gives the
 * file to the task's user after it. Returns what it did or could not do, one line each.
 */
export async function repairMachineConfigWriters(file: string, o: { platform?: NodeJS.Platform; trustedSids?: string[] } = {}): Promise<string[]> {
  const platform = o.platform ?? process.platform;
  // No file (m5 and biscuit have none yet, w7141, w7142): nothing to repair. Only ENOENT: any other stat error is said.
  try {
    fs.statSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
  }
  const before = await machineConfigWriters(file, o);
  if (!before || before.startsWith(WRITERS_UNREAD)) return before ? [`WARNING: machine config (w7076): ${file}: ${before}; its permissions were left as they are.`] : [];
  const out: string[] = [];
  const dir = path.dirname(file);
  for (const [what, p] of [['its folder', dir], ['the file', file]] as const) {
    if (!before.includes(` ${what}`)) continue;
    try {
      if (platform === 'win32') await execFileP('icacls.exe', [p, '/reset', '/C', '/Q'], { timeout: 60_000, windowsHide: true });
      else {
        const st = fs.statSync(p);
        if (st.uid !== process.getuid?.()) continue;
        if (st.mode & 0o022) fs.chmodSync(p, st.mode & 0o7755);
        if (platform === 'darwin') await execFileP('chmod', ['-N', p], { timeout: 30_000 });
        else {
          try {
            await execFileP('setfacl', ['-b', p], { timeout: 30_000 });
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
          }
        }
      }
    } catch (e) {
      out.push(`WARNING: machine config (w7076): ${what} of ${file} could not be closed to other writers (${(e as Error).message.split(/\r?\n/)[0]}).`);
    }
  }
  const after = await machineConfigWriters(file, o);
  out.unshift(after ? `WARNING: machine config (w7076): ${file} can still be written by others after its repair: ${after}.${inheritedNote(after)}` : `Machine config (w7076): ${file} was open to other writers (${before}); now only its owner, administrators and SYSTEM (root) can write it.`);
  return out;
}

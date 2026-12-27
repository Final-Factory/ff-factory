/**
 * w8156: give whole trees to the --owner account in one PowerShell process, never through a link, and only where an entry
 * is not that account's already.
 *
 * Before w8156 giveRoot ran icacls per step of givePlan (worker.ts): one `/setowner /T` per folder free of links, but one
 * icacls process per entry of every folder that holds a link (a junction, a symlink), since icacls's /T goes through them.
 * The slot homes (claude/ff-slots/<slot>) each hold a link, so LothDesktop's elevated rerun with nothing to change ran one
 * process per entry there, 2 to 3 a second, 686 s (the ops worker's measure, 2026-12-04).
 *
 * The walk here enumerates each tree in .NET (Windows PowerShell 5.1), skips every reparse point (a junction or a symlink is
 * neither given nor entered: the same rule as givePlan), reads each entry's owner (the owner section only) and writes the
 * owner only where it is another account's, with SeRestorePrivilege enabled (what icacls /setowner uses; an elevated
 * administrator holds it). It writes the owner section and nothing else: no access list, no label, no inheritance; but where the
 * list has an entry for OWNER RIGHTS, the same list goes with it, since Windows else makes that entry count no longer (w11194).
 *
 * Whatever it could not read or give it names (FAIL lines: T a folder it could not list, O an entry it could not read or
 * give), and the caller gives those through givePlan's icacls route, a whole tree only for T;
 * if the walk itself fails (no DONE line with the count of steps), the caller gives every step by that route, as before.
 */
import { spawn } from 'node:child_process';
import * as win from '../../server/machineDeployWin.ts';

/** The walk's PowerShell. $FFData: the owner's account name on its first line, then a line per step: `T<tab><path>` a whole tree, `O<tab><path>` that entry alone. */
export const OWNER_WALK_PS = String.raw`
$lines = $FFData.Replace([string][char]13, '').Split([char]10)
$sid = (New-Object System.Security.Principal.NTAccount($lines[0])).Translate([System.Security.Principal.SecurityIdentifier])
if (-not ('FfOwnerWalk' -as [type])) {
Add-Type -TypeDefinition @"
using System; using System.IO; using System.Collections.Generic; using System.Runtime.InteropServices;
using System.Security.AccessControl; using System.Security.Principal; using System.Diagnostics;
public static class FfOwnerWalk {
  [StructLayout(LayoutKind.Sequential, Pack = 4)] struct TP { public int Count; public long Luid; public int Attr; }
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr h, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LookupPrivilegeValue(string sys, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool AdjustTokenPrivileges(IntPtr token, bool all, ref TP state, int len, IntPtr prev, IntPtr ret);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  // Enables a privilege the token holds (disabled by default); "not held" when it has none (not elevated: a give then fails and is named).
  public static string Enable(string name) {
    IntPtr t; if (!OpenProcessToken(GetCurrentProcess(), 0x28, out t)) return "OpenProcessToken " + Marshal.GetLastWin32Error();
    long luid; if (!LookupPrivilegeValue(null, name, out luid)) return "LookupPrivilegeValue " + Marshal.GetLastWin32Error();
    TP tp = new TP(); tp.Count = 1; tp.Luid = luid; tp.Attr = 2;
    if (!AdjustTokenPrivileges(t, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero)) return "AdjustTokenPrivileges " + Marshal.GetLastWin32Error();
    return Marshal.GetLastWin32Error() == 1300 ? "not held" : "enabled";
  }
  static readonly SecurityIdentifier OwnerRights = new SecurityIdentifier("S-1-3-4");
  public static long Checked, Given;
  public static List<string> Failed = new List<string>();
  static Stopwatch clock = Stopwatch.StartNew(); static long nextSay = 5000;
  // tree: a folder whose listing failed (given whole, through givePlan); else that entry alone (review w8163).
  static void Fail(string p, bool tree, Exception e) { Failed.Add((tree ? "T" : "O") + "\t" + p + "\t" + e.GetType().Name + ": " + e.Message.Replace("\r", " ").Replace("\n", " ")); }
  // One entry: read its owner; write it only when it is another account's (or none).
  static void One(FileSystemInfo e, SecurityIdentifier sid, bool dryRun) {
    try {
      Checked++;
      DirectoryInfo d = e as DirectoryInfo;
      FileSystemSecurity s = d != null ? (FileSystemSecurity)d.GetAccessControl(AccessControlSections.Owner) : ((FileInfo)e).GetAccessControl(AccessControlSections.Owner);
      if (sid.Equals(s.GetOwner(typeof(SecurityIdentifier)))) return;
      Given++;
      if (dryRun) return;
      // w11194: writing an owner makes the list's entry for OWNER RIGHTS (S-1-3-4) count no longer, which may be all the owner has
      // (Python's private temp folders). Written together with the list it stays, one inherited from the folder above too.
      FileSystemSecurity all = d != null ? (FileSystemSecurity)d.GetAccessControl(AccessControlSections.Owner | AccessControlSections.Access) : ((FileInfo)e).GetAccessControl(AccessControlSections.Owner | AccessControlSections.Access);
      foreach (FileSystemAccessRule r in all.GetAccessRules(true, true, typeof(SecurityIdentifier))) if (OwnerRights.Equals(r.IdentityReference)) {
        all.SetAccessRuleProtection(all.AreAccessRulesProtected, true); // marks the list as changed; its own entries stay, inherited ones are read again from the folder above
        s = all; break;
      }
      s.SetOwner(sid);
      if (d != null) d.SetAccessControl((DirectorySecurity)s); else ((FileInfo)e).SetAccessControl((FileSecurity)s);
    } catch (Exception x) { Fail(e.FullName, false, x); }
    if (clock.ElapsedMilliseconds >= nextSay) { nextSay = clock.ElapsedMilliseconds + 5000; Console.Out.WriteLine("PROGRESS " + Checked + " " + Given + " " + Failed.Count + " " + clock.ElapsedMilliseconds); Console.Out.Flush(); }
  }
  // A tree: its root, then everything under it depth first; a reparse point (junction, symlink, a root that is one) is skipped whole.
  public static void Walk(string root, SecurityIdentifier sid, bool dryRun, bool alone) {
    DirectoryInfo top = new DirectoryInfo(root);
    if (!top.Exists) { FileInfo f = new FileInfo(root); if (f.Exists && (f.Attributes & FileAttributes.ReparsePoint) == 0) One(f, sid, dryRun); return; }
    if ((top.Attributes & FileAttributes.ReparsePoint) != 0) return;
    One(top, sid, dryRun);
    if (alone) return;
    Stack<DirectoryInfo> todo = new Stack<DirectoryInfo>(); todo.Push(top);
    while (todo.Count > 0) {
      DirectoryInfo dir = todo.Pop();
      IEnumerable<FileSystemInfo> es;
      try { es = dir.EnumerateFileSystemInfos(); } catch (Exception x) { Fail(dir.FullName, true, x); continue; }
      try {
        foreach (FileSystemInfo e in es) {
          if ((e.Attributes & FileAttributes.ReparsePoint) != 0) continue;
          One(e, sid, dryRun);
          DirectoryInfo sub = e as DirectoryInfo; if (sub != null) todo.Push(sub);
        }
      } catch (Exception x) { Fail(dir.FullName, true, x); }
    }
  }
}
"@
}
$dry = $env:FFW_OWNER_WALK_DRY -eq '1'
'PRIV ' + [FfOwnerWalk]::Enable('SeRestorePrivilege')
$n = 0
for ($i = 1; $i -lt $lines.Length; $i++) {
  $l = $lines[$i]; if (-not $l) { continue }
  # 'T<tab>path': the whole tree; 'O<tab>path': that entry alone (a link is neither).
  [FfOwnerWalk]::Walk($l.Substring(2), $sid, $dry, $l[0] -eq 'O'); $n++
}
foreach ($f in [FfOwnerWalk]::Failed) { 'FAIL ' + $f }
'DONE ' + $n + ' ' + [FfOwnerWalk]::Checked + ' ' + [FfOwnerWalk]::Given + ' ' + [FfOwnerWalk]::Failed.Count
`;

export interface OwnerWalk {
  /** false: the walk did not finish (no DONE line for every step): give every step the old way. */
  ok: boolean;
  checked: number;
  given: number;
  /** What it could not read or give: give each the old way, a whole tree (through givePlan) only where its listing failed. */
  failed: { path: string; recursive: boolean }[];
  priv: string;
  ms: number;
  detail?: string;
}

/** Parse the walk's output for `steps` steps. Exported for its test. */
export function parseOwnerWalk(out: string, steps: number): Omit<OwnerWalk, 'ms'> {
  const lines = out.split(/\r?\n/);
  const done = lines.map((x) => /^DONE (\d+) (\d+) (\d+) (\d+)\s*$/.exec(x)).find(Boolean);
  const failed = lines.filter((x) => x.startsWith('FAIL ')).map((x) => ({ path: x.slice(7).split('\t')[0], recursive: x[5] === 'T' }));
  const priv = lines.find((x) => x.startsWith('PRIV '))?.slice(5).trim() ?? '';
  if (!done || Number(done[1]) !== steps || Number(done[4]) !== failed.length) return { ok: false, checked: 0, given: 0, failed: [], priv, detail: lines.slice(-4).join(' | ') };
  return { ok: true, checked: Number(done[2]), given: Number(done[3]), failed, priv };
}

/**
 * Walk `steps` (recursive: the whole tree; see OWNER_WALK_PS), saying progress every 5 s through `progress`. `dryRun`: read the owners and count what
 * it would give, change nothing (the bench and the tests). Never throws: a failure comes back as ok: false.
 */
export function ownerWalk(owner: string, steps: { path: string; recursive: boolean }[], progress: (line: string) => void, opts: { dryRun?: boolean; timeoutMs?: number } = {}): Promise<OwnerWalk> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const [cmd, args] = win.scriptCommand(win.LOCAL);
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, env: { ...process.env, FFW_OWNER_WALK_DRY: opts.dryRun ? '1' : '0' } });
    } catch (e) {
      resolve({ ok: false, checked: 0, given: 0, failed: [], priv: '', ms: Date.now() - t0, detail: String(e) });
      return;
    }
    let out = '';
    let err = '';
    let partial = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      out += d;
      partial += d;
      const ls = partial.split(/\r?\n/);
      partial = ls.pop() ?? '';
      for (const l of ls) {
        const m = /^PROGRESS (\d+) (\d+) (\d+) (\d+)/.exec(l);
        if (m) progress(`${Number(m[1]).toLocaleString('en-US')} entries checked, ${Number(m[2]).toLocaleString('en-US')} given${Number(m[3]) ? `, ${m[3]} not readable` : ''} (${Math.round(Number(m[4]) / 1000)} s)`);
      }
    });
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? 60 * 60_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, checked: 0, given: 0, failed: [], priv: '', ms: Date.now() - t0, detail: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const r = parseOwnerWalk(out, steps.length);
      resolve({ ...r, ok: r.ok && code === 0, ms: Date.now() - t0, ...(r.ok && code === 0 ? {} : { detail: `exit ${code}; ${err.trim().split('\n').slice(-3).join(' | ')}; ${r.detail ?? ''}` }) });
    });
    child.stdin.end(win.stdinOf(OWNER_WALK_PS, [owner, ...steps.map((g) => `${g.recursive ? 'T' : 'O'}\t${g.path}`)].join('\n')));
  });
}

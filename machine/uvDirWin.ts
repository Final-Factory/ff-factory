/**
 * The Windows folder steps behind the daemon's writes to the workers' `cache/uv` with the shared lock on (w8101, reviews
 * w8203 and w8212), one PowerShell 5.1 run each:
 * - make: CreateDirectoryW with a security descriptor that carries the folder's integrity label (`S:(ML;OICI;NW;;;ME)` for
 *   the daemon), so the folder never exists without it, whatever its parent's label is at that moment: a Low worker that
 *   held a WRITE_OWNER handle on `cache` since the lock was off and relabels it Low cannot make the new folder inherit Low
 *   (w8212 must-fix 2a). Its rights (the DACL) are inherited as for any new folder. A name already taken refuses (183).
 * - hold: opens the folder itself (FILE_FLAG_OPEN_REPARSE_POINT: a junction there is refused, never followed), sharing read
 *   and write but not delete, prints `held <id>` (FileIdInfo: the volume serial and the 128-bit file id, unique on NTFS and
 *   ReFS alike) and keeps it open until its stdin closes. While it is open nothing can move or delete the folder (EBUSY,
 *   measured on LothDesktop), so a Low worker that relabels `cache` cannot swap `cache/uv` for its own in the middle of a
 *   copy or a prune (w8212 must-fix 2b). Node's own file id differs from FileIdInfo's on a ReFS Dev Drive (measured), so
 *   ids are compared only with ids this script printed.
 * The folder goes in by the environment (FF_UV_DIR), never as code.
 */
import { execFile, spawn } from 'node:child_process';

export const UV_DIR_PS = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Op = $env:FF_UV_DIR_OP
$Dir = $env:FF_UV_DIR
$Sddl = $env:FF_UV_DIR_SDDL
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class FFUvDir {
  [StructLayout(LayoutKind.Sequential)] struct SA { public int len; public IntPtr sd; public int inherit; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC { public long c, a, w, ch; public uint attr; }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint rev, out IntPtr sd, IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateDirectoryW(string p, ref SA sa);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int cls, out BASIC b, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int cls, byte[] buf, int size);
  public static string Make(string p, string sddl) {
    IntPtr sd;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) return "bad descriptor (Win32 error " + Marshal.GetLastWin32Error() + ")";
    try {
      var sa = new SA { len = Marshal.SizeOf(typeof(SA)), sd = sd, inherit = 0 };
      if (!CreateDirectoryW(p, ref sa)) return "could not make it (Win32 error " + Marshal.GetLastWin32Error() + ")";
      return null;
    } finally { LocalFree(sd); }
  }
  public static SafeFileHandle Hold(string p, out string said) {
    // FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE; FILE_SHARE_READ | FILE_SHARE_WRITE; OPEN_EXISTING;
    // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT.
    var h = CreateFileW(p, 0x1 | 0x80 | 0x100000, 3, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero);
    if (h.IsInvalid) { said = "could not open it (Win32 error " + Marshal.GetLastWin32Error() + ")"; return h; }
    BASIC b;
    if (!GetFileInformationByHandleEx(h, 0, out b, Marshal.SizeOf(typeof(BASIC)))) { said = "could not read it (Win32 error " + Marshal.GetLastWin32Error() + ")"; return h; }
    if ((b.attr & 0x400) != 0 || (b.attr & 0x10) == 0) { said = "a link, a junction or a file, not a folder"; return h; }
    var id = new byte[24];
    if (!GetFileInformationByHandleEx(h, 18, id, 24)) { said = "could not read its file id (Win32 error " + Marshal.GetLastWin32Error() + ")"; return h; }
    said = "held " + BitConverter.ToString(id).Replace("-", "");
    return h;
  }
}
"@
if ($Op -eq 'make') {
  $why = [FFUvDir]::Make($Dir, $Sddl)
  if ($why) { [Console]::Out.Write($why); exit 1 }
  [Console]::Out.Write('made'); exit 0
}
$said = ''
$h = [FFUvDir]::Hold($Dir, [ref]$said)
[Console]::Out.WriteLine($said)
if (-not $said.StartsWith('held ')) { exit 1 }
[void][Console]::In.ReadLine()
$h.Dispose()
exit 0
`;

/** The daemon's label for the folders it makes: Medium, inherited by everything made inside, No-Write-Up. */
export const MEDIUM_DIR_SDDL = 'S:(ML;OICI;NW;;;ME)';

const argv = () => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(UV_DIR_PS, 'utf16le').toString('base64')];

/** Makes `dir` (Windows) with the label `sddl` in the same call: undefined when made, else why not (a taken name refuses). */
export function makeLabelledDir(dir: string, sddl = MEDIUM_DIR_SDDL): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('powershell.exe', argv(), { env: { ...process.env, FF_UV_DIR_OP: 'make', FF_UV_DIR: dir, FF_UV_DIR_SDDL: sddl }, timeout: 120_000, windowsHide: true }, (err, stdout, stderr) => {
      resolve(err ? `${dir}: ${`${String(stdout).trim()} ${String(stderr).trim().slice(0, 300)}`.trim() || err.message}` : undefined);
    });
  });
}

/**
 * Holds `dir` (Windows) open so nothing can move or delete it until `release`, and answers its file id; or why not (a
 * link, a junction, a file, missing). The holder ends by itself when the daemon does (its stdin closes).
 */
export function holdDir(dir: string, timeoutMs = 120_000): Promise<{ id: string; release: () => void } | { refuse: string }> {
  return new Promise((resolve) => {
    const p = spawn('powershell.exe', argv(), { env: { ...process.env, FF_UV_DIR_OP: 'hold', FF_UV_DIR: dir }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let done = false;
    const finish = (r: { id: string; release: () => void } | { refuse: string }) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(r);
    };
    const t = setTimeout(() => {
      p.kill();
      finish({ refuse: `${dir} could not be held open (timed out)` });
    }, timeoutMs);
    p.stdout.on('data', (b: Buffer) => {
      out += String(b);
      const nl = out.indexOf('\n');
      if (nl < 0) return;
      const line = out.slice(0, nl).trim();
      if (line.startsWith('held ')) finish({ id: line.slice(5), release: () => p.stdin.end() });
      else {
        p.stdin.end();
        finish({ refuse: `${dir} could not be held open: ${line}` });
      }
    });
    p.stderr.on('data', (b: Buffer) => {
      err += String(b);
    });
    p.on('error', (e) => finish({ refuse: `${dir} could not be held open (${e.message})` }));
    p.on('exit', (code) => finish({ refuse: `${dir} could not be held open (exit ${code}: ${`${out} ${err}`.trim().slice(0, 300)})` }));
  });
}

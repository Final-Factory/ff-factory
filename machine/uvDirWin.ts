/**
 * The Windows folder steps behind the daemon's writes to the workers' `cache/uv` with the shared lock on (w8101, reviews
 * w8203 and w8212), one PowerShell 5.1 run each:
 * - make: NtCreateFile (FILE_CREATE, a folder) with a security descriptor that carries the folder's integrity label
 *   (`S:(ML;OICI;NW;;;ME)` for the daemon), so the folder never exists without it, whatever its parent's label is at that
 *   moment: a Low worker that held a WRITE_OWNER handle on `cache` since the lock was off and relabels it Low cannot make
 *   the new folder inherit Low (w8212 must-fix 2a). Its rights (the DACL) are inherited as for any new folder. A name
 *   already taken refuses (STATUS_OBJECT_NAME_COLLISION). The file id is read from the very handle that made the folder,
 *   opened without delete sharing, and printed `made <id>`: there is no moment between making it and reading its id in
 *   which a worker could swap it for another (review w8213; a CreateDirectoryW and a later open left that gap).
 * - hold: opens the folder itself (FILE_FLAG_OPEN_REPARSE_POINT: a junction there is refused, never followed), sharing read
 *   and write but not delete, prints `held <id>` (FileIdInfo: the volume serial and the 128-bit file id, unique on NTFS and
 *   ReFS alike) and keeps it open until its stdin closes. While it is open nothing can move or delete the folder (EBUSY,
 *   measured on LothDesktop), so a Low worker that relabels `cache` cannot swap `cache/uv` for its own in the middle of a
 *   copy or a prune (w8212 must-fix 2b). Node's own file id differs from FileIdInfo's on a ReFS Dev Drive (measured), so
 *   ids are compared only with ids this script printed.
 * The folder goes in by the environment (FF_UV_DIR), never as code.
 */
import path from 'node:path';
import { startProgram } from '../server/pipedChild.ts';
import { execFileOffThread } from '../server/spawnThread.ts';

export const UV_DIR_PS = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Op = $env:FF_UV_DIR_OP
$Dir = $env:FF_UV_DIR
$Sddl = $env:FF_UV_DIR_SDDL
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class FFUvDir {
  [StructLayout(LayoutKind.Sequential)] struct US { public ushort len, max; public IntPtr buf; }
  [StructLayout(LayoutKind.Sequential)] struct OA { public int len; public IntPtr root, name; public uint attr; public IntPtr sd, qos; }
  [StructLayout(LayoutKind.Sequential)] struct IOSB { public IntPtr status, info; }
  [DllImport("ntdll.dll")] static extern int NtCreateFile(out IntPtr h, uint a, ref OA oa, out IOSB io, IntPtr size, uint fa, uint share, uint disp, uint opts, IntPtr ea, uint eaLen);
  [StructLayout(LayoutKind.Sequential)] struct BASIC { public long c, a, w, ch; public uint attr; }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint rev, out IntPtr sd, IntPtr size);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int cls, out BASIC b, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int cls, byte[] buf, int size);
  // The folder made and opened in one call (FILE_CREATE | FILE_DIRECTORY_FILE: never an existing one, never through a
  // link), its label in its security descriptor; its id read from that same handle.
  public static string Make(string p, string sddl, out string said) {
    said = null;
    IntPtr sd;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) return "bad descriptor (Win32 error " + Marshal.GetLastWin32Error() + ")";
    string nt = @"\??\" + p;
    IntPtr str = Marshal.StringToHGlobalUni(nt), us = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(US)));
    try {
      Marshal.StructureToPtr(new US { len = (ushort)(nt.Length * 2), max = (ushort)(nt.Length * 2), buf = str }, us, false);
      // OBJ_CASE_INSENSITIVE; FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE; share read and write, not delete;
      // FILE_CREATE; FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_FOR_BACKUP_INTENT | FILE_OPEN_REPARSE_POINT.
      var oa = new OA { len = Marshal.SizeOf(typeof(OA)), name = us, attr = 0x40, sd = sd };
      IntPtr raw; IOSB io;
      int st = NtCreateFile(out raw, 0x1 | 0x80 | 0x100000, ref oa, out io, IntPtr.Zero, 0x10, 3, 2, 0x1 | 0x20 | 0x4000 | 0x00200000, IntPtr.Zero, 0);
      if (st != 0) return "could not make it (NTSTATUS 0x" + st.ToString("X8") + ")";
      using (var h = new SafeFileHandle(raw, true)) {
        var id = new byte[24];
        if (!GetFileInformationByHandleEx(h, 18, id, 24)) return "made it but could not read its file id (Win32 error " + Marshal.GetLastWin32Error() + ")";
        said = "made " + BitConverter.ToString(id).Replace("-", "");
        return null;
      }
    } finally { Marshal.FreeHGlobal(us); Marshal.FreeHGlobal(str); LocalFree(sd); }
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
  $said = ''
  $why = [FFUvDir]::Make($Dir, $Sddl, [ref]$said)
  if ($why) { [Console]::Out.Write($why); exit 1 }
  [Console]::Out.Write($said); exit 0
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

/**
 * Makes `dir` (Windows, a full path) with the label `sddl` in the same call and answers its file id, read from the handle
 * that made it (the id holdDir answers for that folder); or why not (a taken name refuses).
 */
export function makeLabelledDir(dir: string, sddl = MEDIUM_DIR_SDDL): Promise<{ id: string } | { refuse: string }> {
  return new Promise((resolve) => {
    execFileOffThread('powershell.exe', argv(), { env: { ...process.env, FF_UV_DIR_OP: 'make', FF_UV_DIR: path.resolve(dir), FF_UV_DIR_SDDL: sddl }, timeout: 120_000, windowsHide: true }, (err, stdout, stderr) => {
      const out = String(stdout).trim();
      if (!err && /^made [0-9A-F]+$/.test(out)) resolve({ id: out.slice(5) });
      else resolve({ refuse: `${dir}: ${`${out} ${String(stderr).trim().slice(0, 300)}`.trim() || err?.message || 'no id'}` });
    });
  });
}

/**
 * Holds `dir` (Windows) open so nothing can move or delete it until `release`, and answers its file id; or why not (a
 * link, a junction, a file, missing). The holder ends by itself when the daemon does (its stdin closes).
 * `release` resolves once the holder has exited, so its handle is closed: closing its stdin alone left the folder open
 * for about 140 ms more (a delete just after it refused with EPERM 10 times of 10 on LothDesktop, w8252).
 */
export function holdDir(dir: string, timeoutMs = 120_000): Promise<{ id: string; release: () => Promise<void> } | { refuse: string }> {
  return new Promise((resolve) => {
    const p = startProgram('powershell.exe', argv(), { env: { ...process.env, FF_UV_DIR_OP: 'hold', FF_UV_DIR: dir }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = new Promise<void>((r) => p.once('close', () => r()));
    const release = () => {
      p.stdin!.end();
      return exited;
    };
    let out = '';
    let err = '';
    let done = false;
    const finish = (r: { id: string; release: () => Promise<void> } | { refuse: string }) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(r);
    };
    const t = setTimeout(() => {
      p.kill();
      finish({ refuse: `${dir} could not be held open (timed out)` });
    }, timeoutMs);
    p.stdout!.on('data', (b: Buffer) => {
      out += String(b);
      const nl = out.indexOf('\n');
      if (nl < 0) return;
      const line = out.slice(0, nl).trim();
      if (line.startsWith('held ')) finish({ id: line.slice(5), release });
      else {
        p.stdin!.end();
        finish({ refuse: `${dir} could not be held open: ${line}` });
      }
    });
    p.stderr!.on('data', (b: Buffer) => {
      err += String(b);
    });
    p.on('error', (e) => finish({ refuse: `${dir} could not be held open (${e.message})` }));
    p.on('exit', (code) => finish({ refuse: `${dir} could not be held open (exit ${code}: ${`${out} ${err}`.trim().slice(0, 300)})` }));
  });
}

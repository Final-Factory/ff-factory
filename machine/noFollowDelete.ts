/**
 * Deleting a Windows folder tree that a Low process may still hold handles in, without ever following a link or
 * junction (w8101, review w8203). `rd /s`, Node's rmSync and .NET's Directory.Delete read an entry's type and then use
 * it by path, so a process that turns an emptied folder into a junction between those two steps has the deleter delete
 * through it. This one never opens a path below the top: it lists each folder through its own open handle, opens each
 * entry by its name relative to that handle (NtCreateFile with RootDirectory, the folder object it holds, whatever its
 * path leads to later) with FILE_OPEN_REPARSE_POINT, reads the type from the entry's handle, goes into it only when it
 * is a real folder, and deletes it through that same handle. A junction or link made at any moment is opened as itself
 * and deleted as itself, never what it leads to; a folder can only be made a junction once empty, and its handle still
 * lists the folder itself. An entry it cannot open or delete is counted and left; the exit code is 0 only when the
 * whole tree went. (A handle opened by file id cannot be deleted: Win32 error 87, measured on LothDesktop.)
 */
import { execFileOffThread } from '../server/spawnThread.ts';

export const NO_FOLLOW_DELETE_PS = String.raw`$Top = $env:FF_NO_FOLLOW_TOP
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class FFNoFollowDelete {
  const uint DELETE = 0x10000, SYNCHRONIZE = 0x100000, LIST = 0x1, READ_ATTR = 0x80, SHARE_ALL = 7, OPEN_EXISTING = 3;
  const uint BACKUP = 0x02000000, OPEN_REPARSE = 0x00200000;
  [StructLayout(LayoutKind.Sequential)] struct US { public ushort len, max; public IntPtr buf; }
  [StructLayout(LayoutKind.Sequential)] struct OA { public int len; public IntPtr root, name; public uint attr; public IntPtr sd, qos; }
  [StructLayout(LayoutKind.Sequential)] struct IOSB { public IntPtr status, info; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC { public long c, a, w, ch; public uint attr; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
  [DllImport("ntdll.dll")] static extern int NtCreateFile(out IntPtr h, uint a, ref OA oa, out IOSB io, IntPtr size, uint fa, uint share, uint disp, uint opts, IntPtr ea, uint eaLen);
  // name, relative to the folder object 'dir' holds: FILE_OPEN, FILE_OPEN_REPARSE_POINT | FILE_OPEN_FOR_BACKUP_INTENT | FILE_SYNCHRONOUS_IO_NONALERT.
  static SafeFileHandle OpenIn(SafeFileHandle dir, string name, out int status) {
    IntPtr str = Marshal.StringToHGlobalUni(name), us = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(US)));
    try {
      Marshal.StructureToPtr(new US { len = (ushort)(name.Length * 2), max = (ushort)(name.Length * 2), buf = str }, us, false);
      var oa = new OA { len = Marshal.SizeOf(typeof(OA)), root = dir.DangerousGetHandle(), name = us };
      IntPtr h; IOSB io;
      status = NtCreateFile(out h, DELETE | SYNCHRONIZE | LIST | READ_ATTR, ref oa, out io, IntPtr.Zero, 0, SHARE_ALL, 1, 0x00200000 | 0x4000 | 0x20, IntPtr.Zero, 0);
      return new SafeFileHandle(status == 0 ? h : IntPtr.Zero, status == 0);
    } finally { Marshal.FreeHGlobal(us); Marshal.FreeHGlobal(str); }
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int cls, IntPtr buf, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int cls, out BASIC b, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFileInformationByHandle(SafeFileHandle h, int cls, ref int info, int size);
  public static int Failed, Gone, Links;
  public static string First;
  static void Fail(string what) { Failed++; if (First == null) First = what + " (Win32 error " + Marshal.GetLastWin32Error() + ")"; }
  // The type is read from the open handle: what this handle is, not what the name points at now.
  static bool Kind(SafeFileHandle h, out bool dir, out bool link) {
    BASIC b; dir = link = false;
    if (!GetFileInformationByHandleEx(h, 0, out b, Marshal.SizeOf(typeof(BASIC)))) return false;
    link = (b.attr & 0x400) != 0; dir = (b.attr & 0x10) != 0; return true;
  }
  // Delete through the handle: POSIX semantics and past a read-only attribute (FileDispositionInfoEx), else the plain way.
  static void Drop(SafeFileHandle h, string what) {
    int flags = 0x1 | 0x2 | 0x10;
    if (SetFileInformationByHandle(h, 21, ref flags, 4)) { Gone++; return; }
    int yes = 1;
    if (SetFileInformationByHandle(h, 4, ref yes, 1)) { Gone++; return; }
    Fail("could not delete " + what);
  }
  // The folder's entries as listed through its own handle (FileIdBothDirectoryInfo): bare names, never paths.
  static List<string> Names(SafeFileHandle dir) {
    var ids = new List<string>();
    IntPtr buf = Marshal.AllocHGlobal(65536);
    try {
      int cls = 11;
      while (GetFileInformationByHandleEx(dir, cls, buf, 65536)) {
        cls = 10;
        int off = 0;
        while (true) {
          IntPtr e = new IntPtr(buf.ToInt64() + off);
          int next = Marshal.ReadInt32(e, 0), len = Marshal.ReadInt32(e, 60);
          string name = Marshal.PtrToStringUni(new IntPtr(e.ToInt64() + 104), len / 2);
          if (name != "." && name != "..") ids.Add(name);
          if (next == 0) break;
          off += next;
        }
      }
      if (Marshal.GetLastWin32Error() != 18) Fail("could not list a folder");
    } finally { Marshal.FreeHGlobal(buf); }
    return ids;
  }
  static void Tree(SafeFileHandle dir, int depth) {
    if (depth > 200) { Fail("a tree deeper than 200 folders"); return; }
    foreach (string id in Names(dir)) {
      int st;
      using (var h = OpenIn(dir, id, out st)) {
        if (h.IsInvalid) { Fail("could not open entry " + id + " (NTSTATUS 0x" + st.ToString("X8") + ")"); continue; }
        bool isDir, link;
        if (!Kind(h, out isDir, out link)) { Fail("could not read entry " + id); continue; }
        if (link) Links++;
        else if (isDir) Tree(h, depth + 1);
        Drop(h, "entry " + id);
      }
    }
  }
  public static int Run(string top) {
    using (var h = CreateFileW(top, DELETE | SYNCHRONIZE | LIST | READ_ATTR, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, BACKUP | OPEN_REPARSE, IntPtr.Zero)) {
      if (h.IsInvalid) { Fail("could not open " + top); return 1; }
      bool isDir, link;
      if (!Kind(h, out isDir, out link)) { Fail("could not read " + top); return 1; }
      if (link) Links++;
      else if (isDir) Tree(h, 0);
      Drop(h, top);
    }
    return Failed == 0 ? 0 : 1;
  }
}
"@
$code = [FFNoFollowDelete]::Run($Top)
[Console]::Out.Write("gone=$([FFNoFollowDelete]::Gone) links=$([FFNoFollowDelete]::Links) failed=$([FFNoFollowDelete]::Failed) first=$([FFNoFollowDelete]::First)")
exit $code
`;

/** The powershell.exe argv that runs NO_FOLLOW_DELETE_PS; the folder goes in as FF_NO_FOLLOW_TOP in its environment, never as code. */
export function noFollowDeleteArgv(): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(NO_FOLLOW_DELETE_PS, 'utf16le').toString('base64')];
}

/** Deletes `top` (Windows only) without following a link or junction anywhere in it: undefined when all of it went, else why not. */
export function noFollowDelete(top: string, timeoutMs = 30 * 60_000): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFileOffThread('powershell.exe', noFollowDeleteArgv(), { env: { ...process.env, FF_NO_FOLLOW_TOP: top }, timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const said = `${String(stdout).trim()} ${String(stderr).trim().slice(0, 300)}`.trim();
      resolve(err ? `${top} was not deleted whole: ${said || err.message}` : undefined);
    });
  });
}

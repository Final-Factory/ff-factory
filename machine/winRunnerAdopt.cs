// ffu_runner_adopt's two Windows steps that must act on the object they checked (w7725, machine/runnerAdopt.ts
// winDeleteFiles and winKillTree), built by machine/csHelper.ts.
//
//   ffrunneradopt.exe delete <dir> <want> <file>...
// The worker's registration files, deleted by handle (lothsahn: "for the delete race, check each file's final path just
// before deleting"). Each file is opened once, with DELETE access and without following a reparse point; on that one
// handle it must be a plain file with one link whose final path is <want>\<file>; then that same handle deletes it with
// POSIX semantics (FileDispositionInfoEx, DELETE | POSIX_SEMANTICS; w7768): the name goes at once, even while another
// program holds the file open, and no other handle can take the delete back. Where the volume has no POSIX delete
// (before Windows 10 1709, or a file system without it) the handle is marked for delete the old way (FileDispositionInfo),
// and once it is closed the file must be gone from <dir>'s listing, else it is "stopped" (another program holds it open, so
// its name stays until that one closes, and a handle with DELETE access could take the delete back). A junction or link
// swapped in for the folder or the file after the open changes nothing: the file deleted is the file checked. One swapped
// in before the open is seen by the check.
//   ffrunneradopt.exe delete-old <dir> <want> <file>...
// The same, the old way only (machine/runnerAdoptWin.test.ts tries the fallback on a volume that has the POSIX delete).
// stdout, one line per file in order: "gone <file>", or "stopped <file>: <why>" and nothing after it.
//
//   ffrunneradopt.exe kill <pid> <script> <parent pid>
// The timed-out installer's process tree, ended without a pid reused meanwhile (review of #1850): the process is opened by
// pid, and while that handle is held Windows gives the pid to no other process; read on the handle, its parent must be
// <parent pid> (the daemon, alive while it asks, and a Medium process no Low one can start a child of) and its command
// line must name <script> (the run's own staged installer); then taskkill /T /F /PID runs, by System32's path, before the
// handle is closed.
// stdout: "killed <taskkill's exit code>", or "notours <why>" when nothing was ended.
//
// Exit 0; 2 on bad usage.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

static class RunnerAdopt {
  const uint DELETE = 0x00010000;
  const uint FILE_READ_ATTRIBUTES = 0x80;
  const uint SHARE_ALL = 0x7;
  const uint OPEN_EXISTING = 3;
  const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  const uint FILE_ATTRIBUTE_DIRECTORY = 0x10;
  const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
  const int FileDispositionInfo = 4;
  const int FileDispositionInfoEx = 21;
  const uint FILE_DISPOSITION_FLAG_DELETE = 0x1;
  const uint FILE_DISPOSITION_FLAG_POSIX_SEMANTICS = 0x2;
  const int ERROR_INVALID_FUNCTION = 1;
  const int ERROR_NOT_SUPPORTED = 50;
  const int ERROR_INVALID_PARAMETER = 87;
  const int ERROR_NO_MORE_FILES = 18;
  const uint FILE_LIST_DIRECTORY = 0x1;
  const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
  const int FileFullDirectoryInfo = 14;
  const int FileFullDirectoryRestartInfo = 15;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const uint SYNCHRONIZE = 0x00100000;
  const int ProcessCommandLineInformation = 60;
  const int ProcessBasicInformation = 0;

  [StructLayout(LayoutKind.Sequential)]
  struct ByHandleFileInformation {
    public uint Attributes;
    public uint Created1, Created2, Accessed1, Accessed2, Written1, Written2;
    public uint VolumeSerial, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle h, out ByHandleFileInformation info);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder path, uint size, uint flags);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle h, int infoClass, ref byte deleteFile, uint size);

  [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "SetFileInformationByHandle")]
  static extern bool SetFileFlagsByHandle(SafeFileHandle h, int infoClass, ref uint flags, uint size);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int infoClass, byte[] buf, uint size);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr h);

  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationProcess(IntPtr h, int infoClass, IntPtr info, int length, out int returned);

  // \\?\C:\x as C:\x and \\?\UNC\h\s as \\h\s, as Node's realpathSync.native gives them
  static string Plain(string p) {
    if (p.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) return @"\" + p.Substring(7);
    if (p.StartsWith(@"\\?\")) return p.Substring(4);
    return p;
  }

  static string Error(string what) {
    return what + " (error " + Marshal.GetLastWin32Error() + ")";
  }

  static string OneLine(string s) {
    return s.Replace('\r', ' ').Replace('\n', ' ');
  }

  static bool oldWay;

  // Why the file was not deleted, or null once it was.
  static string DeleteOne(string dir, string want, string file) {
    if (file.Length == 0 || file.IndexOfAny(new[] { '\\', '/', ':' }) >= 0 || file == "." || file == "..") return "is not a file name";
    string p = Path.Combine(dir, file);
    using (SafeFileHandle h = CreateFileW(p, DELETE | FILE_READ_ATTRIBUTES, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero)) {
      if (h.IsInvalid) return Error("could not be opened");
      ByHandleFileInformation info;
      if (!GetFileInformationByHandle(h, out info)) return Error("could not be looked at");
      if ((info.Attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0 || info.Links != 1) return "is not a plain file with one link now";
      var sb = new StringBuilder(1024);
      uint n = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
      if (n == 0 || n >= sb.Capacity) return Error("its final path could not be read");
      string real = Plain(sb.ToString());
      string expect = Path.Combine(want, file);
      if (!string.Equals(real, expect, StringComparison.OrdinalIgnoreCase)) return "is " + real + " now, not " + expect;
      if (!oldWay) {
        uint flags = FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS;
        if (SetFileFlagsByHandle(h, FileDispositionInfoEx, ref flags, 4)) return null;
        int err = Marshal.GetLastWin32Error();
        if (err != ERROR_INVALID_PARAMETER && err != ERROR_NOT_SUPPORTED && err != ERROR_INVALID_FUNCTION) return "could not be deleted (error " + err + ")";
      }
      byte yes = 1;
      if (!SetFileInformationByHandle(h, FileDispositionInfo, ref yes, 1)) return Error("could not be deleted");
    }
    // the old way: the name goes when the last handle closes, so it must be gone now that ours is
    return StillListed(dir, want, file);
  }

  // After the old way's delete: null once <want> no longer lists `file`. The folder is opened itself (no reparse point
  // followed), must be a folder whose final path is <want>, and is listed on that handle (FILE_FULL_DIR_INFO), so a junction
  // put in place of the folder, or of a folder above it, cannot answer for it (review of #1874).
  static string StillListed(string dir, string want, string file) {
    using (SafeFileHandle d = CreateFileW(dir, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero)) {
      if (d.IsInvalid) return Error("was marked for delete, but its folder could not be opened to see it go");
      ByHandleFileInformation info;
      if (!GetFileInformationByHandle(d, out info)) return Error("was marked for delete, but its folder could not be looked at");
      if ((info.Attributes & FILE_ATTRIBUTE_DIRECTORY) == 0 || (info.Attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return "was marked for delete, but its folder is not a plain folder now";
      var sb = new StringBuilder(1024);
      uint n = GetFinalPathNameByHandleW(d, sb, (uint)sb.Capacity, 0);
      if (n == 0 || n >= sb.Capacity) return Error("was marked for delete, but its folder's final path could not be read");
      string real = Plain(sb.ToString());
      if (!string.Equals(real, want, StringComparison.OrdinalIgnoreCase)) return "was marked for delete, but its folder is " + real + " now, not " + want;
      byte[] buf = new byte[64 * 1024];
      int cls = FileFullDirectoryRestartInfo;
      while (true) {
        if (!GetFileInformationByHandleEx(d, cls, buf, (uint)buf.Length)) {
          if (Marshal.GetLastWin32Error() == ERROR_NO_MORE_FILES) return null;
          return Error("was marked for delete, but its folder could not be listed");
        }
        cls = FileFullDirectoryInfo;
        // FILE_FULL_DIR_INFO: NextEntryOffset at 0, FileNameLength (bytes) at 60, FileName (UTF-16) at 68
        for (int off = 0; ; ) {
          int next = BitConverter.ToInt32(buf, off);
          int len = BitConverter.ToInt32(buf, off + 60);
          if (string.Equals(Encoding.Unicode.GetString(buf, off + 68, len), file, StringComparison.OrdinalIgnoreCase)) return "is still there after its delete (another program holds it open)";
          if (next == 0) break;
          off += next;
        }
      }
    }
  }

  static int Delete(string[] args) {
    for (int i = 3; i < args.Length; i++) {
      string why;
      try {
        why = DeleteOne(args[1], args[2], args[i]);
      } catch (Exception e) {
        why = e.GetType().Name + ": " + e.Message;
      }
      if (why != null) {
        Console.Out.WriteLine("stopped " + args[i] + ": " + OneLine(why));
        Console.Out.Flush();
        return 0;
      }
      Console.Out.WriteLine("gone " + args[i]);
      Console.Out.Flush();
    }
    return 0;
  }

  // The command line of the process `h` is open on (Windows 8.1 and later), or null.
  static string CommandLineOf(IntPtr h) {
    int need;
    NtQueryInformationProcess(h, ProcessCommandLineInformation, IntPtr.Zero, 0, out need);
    if (need <= 0 || need > 1 << 20) return null;
    IntPtr buf = Marshal.AllocHGlobal(need);
    try {
      if (NtQueryInformationProcess(h, ProcessCommandLineInformation, buf, need, out need) != 0) return null;
      int length = Marshal.ReadInt16(buf) & 0xffff;
      IntPtr chars = Marshal.ReadIntPtr(buf, IntPtr.Size);
      return length == 0 || chars == IntPtr.Zero ? "" : Marshal.PtrToStringUni(chars, length / 2);
    } finally {
      Marshal.FreeHGlobal(buf);
    }
  }

  // The pid of the process that started the one `h` is open on (PROCESS_BASIC_INFORMATION's InheritedFromUniqueProcessId,
  // the sixth pointer-sized field), or -1.
  static long ParentOf(IntPtr h) {
    int size = 6 * IntPtr.Size, got;
    IntPtr buf = Marshal.AllocHGlobal(size);
    try {
      if (NtQueryInformationProcess(h, ProcessBasicInformation, buf, size, out got) != 0) return -1;
      return Marshal.ReadIntPtr(buf, 5 * IntPtr.Size).ToInt64();
    } finally {
      Marshal.FreeHGlobal(buf);
    }
  }

  static string Norm(string s) {
    return s.Replace('/', '\\').ToLowerInvariant();
  }

  static int Kill(string[] args) {
    int pid;
    if (!int.TryParse(args[1], out pid) || pid <= 4) {
      Console.Out.WriteLine("notours " + OneLine(args[1]) + " is not a process id");
      return 0;
    }
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, pid);
    if (h == IntPtr.Zero) {
      Console.Out.WriteLine("notours " + Error("pid " + pid + " could not be opened (it ended)"));
      return 0;
    }
    try {
      long parent = ParentOf(h);
      if (parent.ToString() != args[3]) {
        Console.Out.WriteLine("notours pid " + pid + " was started by pid " + parent + ", not by " + OneLine(args[3]));
        return 0;
      }
      string cmd = CommandLineOf(h);
      if (cmd == null) {
        Console.Out.WriteLine("notours pid " + pid + "'s command line could not be read");
        return 0;
      }
      if (!Norm(cmd).Contains(Norm(args[2]))) {
        Console.Out.WriteLine("notours pid " + pid + " is another program now: " + OneLine(cmd.Length > 200 ? cmd.Substring(0, 200) : cmd));
        return 0;
      }
      var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/T /F /PID " + pid);
      start.UseShellExecute = false;
      start.CreateNoWindow = true;
      start.RedirectStandardOutput = true;
      start.RedirectStandardError = true;
      using (Process p = Process.Start(start)) {
        // read asynchronously, so the wait below can time out
        p.OutputDataReceived += (o, e) => { };
        p.ErrorDataReceived += (o, e) => { };
        p.BeginOutputReadLine();
        p.BeginErrorReadLine();
        if (!p.WaitForExit(60000)) {
          Console.Out.WriteLine("killed -1");
          return 0;
        }
        Console.Out.WriteLine("killed " + p.ExitCode);
      }
      return 0;
    } finally {
      CloseHandle(h);
    }
  }

  static int Main(string[] args) {
    if (args.Length >= 4 && (args[0] == "delete" || args[0] == "delete-old")) {
      oldWay = args[0] == "delete-old";
      return Delete(args);
    }
    if (args.Length == 4 && args[0] == "kill") return Kill(args);
    Console.Error.WriteLine("usage: ffrunneradopt.exe delete <dir> <want> <file>... | kill <pid> <script> <parent pid>");
    return 2;
  }
}

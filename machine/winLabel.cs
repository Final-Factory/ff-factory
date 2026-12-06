// w8730: integrity labels set in one process, for the walks that label a slot's plugins (server/transcriptLabels.ts
// helperBatch; built by machine/csHelper.ts with the .NET Framework's csc, so C# 5 only). `icacls <target>
// /setintegritylevel <label>` is one process per call, and on a busy Windows machine a process start is seconds (LothDesktop,
// 2026-12-06: 2.5-3 s each, 390 a slot, 54 slots). This reads its commands from stdin, one a line, UTF-8, fields split by a tab:
//
//   S <label> <target>   label: low, medium, (OI)(CI)low or (OI)(CI)medium, as icacls takes them (and untrusted, the level
//                        below Low, which the tests use where they run Low themselves); target: a path, or `<folder>\*`
//                        for every entry of a folder (what icacls matches with `*`).
//   G <path>             reads the label.
//
// and answers one line each, in order: `0<tab><result>` (S: the entries it went over; G: the label's SDDL), or
// `<Win32 error><tab><what failed>`, and then stops: the lines after a failure are not run (the caller's walk depends on
// their order, and does the rest another way).
//
// What it writes is what icacls writes (measured on Windows 11 26300 against icacls over 46 trees and call orders, and
// compared again by machine/winLabel.test.ts): SetSecurityInfo with the label alone (LABEL_SECURITY_INFORMATION), no-write-up,
// with the inherit flags as given on a folder, so what inherits from the folder takes the new label as it does after icacls.
// A file given an `(OI)(CI)` label is left as it is, which is what icacls does with one (measured: a file with its own
// explicit label keeps it; a file's label then comes from its folder). Unlike icacls it never labels through a junction or
// link: each entry is opened as itself (FILE_FLAG_OPEN_REPARSE_POINT), and one that is a reparse point is a failure.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class FFLabel {
  const uint READ_CONTROL = 0x20000, WRITE_OWNER = 0x80000, SHARE_ALL = 7, OPEN_EXISTING = 3;
  const uint BACKUP = 0x02000000, OPEN_REPARSE = 0x00200000;
  const uint LABEL = 0x10;
  const uint DIRECTORY = 0x10, REPARSE_POINT = 0x400;
  const int SE_FILE_OBJECT = 1;
  const int ERROR_INVALID_PARAMETER = 87, ERROR_NO_MORE_FILES = 18, ERROR_INVALID_NAME = 123, ERROR_REPARSE_POINT = 4390;

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFileW(string n, uint access, uint share, IntPtr sa, uint create, uint flags, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle h, out INFO info);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetKernelObjectSecurity(SafeFileHandle h, uint info, IntPtr sd, uint len, out uint needed);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint rev, out IntPtr sd, out uint len);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, uint rev, uint info, out IntPtr str, out uint len);
  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr p);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr FindFirstFileW(string pattern, out FIND data);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool FindNextFileW(IntPtr find, out FIND data);
  [DllImport("kernel32.dll")]
  static extern bool FindClose(IntPtr find);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr sacl, out bool defaulted);
  [DllImport("advapi32.dll")]
  static extern uint SetSecurityInfo(SafeFileHandle h, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct FIND {
    public uint attr;
    public uint createdLow, createdHigh, accessedLow, accessedHigh, writtenLow, writtenHigh;
    public uint sizeHigh, sizeLow, reserved0, reserved1;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string shortName;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct INFO {
    public uint attr;
    public uint createdLow, createdHigh, accessedLow, accessedHigh, writtenLow, writtenHigh;
    public uint serial, sizeHigh, sizeLow, links, indexHigh, indexLow;
  }

  sealed class Failed : Exception {
    public readonly int Code;
    public Failed(int code, string what) : base(what) { Code = code == 0 ? 1 : code; }
  }

  static Failed Win32(int code, string path) {
    return new Failed(code, path + ": " + new Win32Exception(code).Message);
  }

  // `\\?\` so a long path opens. A path given without it goes through GetFullPath first, which trims a dot or a space at its
  // end: the walks never send such a name, and the entries of `<folder>\*` are joined to a path that already has it.
  static string Long(string p) {
    if (p.StartsWith(@"\\?\")) return p;
    if (p.StartsWith(@"\\")) return @"\\?\UNC\" + p.Substring(2);
    return @"\\?\" + Path.GetFullPath(p);
  }

  static SafeFileHandle Open(string path, uint access) {
    SafeFileHandle h = CreateFileW(Long(path), access, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, BACKUP | OPEN_REPARSE, IntPtr.Zero);
    if (h.IsInvalid) throw Win32(Marshal.GetLastWin32Error(), path);
    return h;
  }

  // The label as the SDDL of a SACL with that one entry; `inherit`: whether it had icacls's (OI)(CI).
  static string Sddl(string label, out bool inherit) {
    string l = label.ToLowerInvariant();
    inherit = l.StartsWith("(oi)(ci)");
    if (inherit) l = l.Substring(8);
    string sid;
    if (l == "low") sid = "LW";
    else if (l == "medium") sid = "ME";
    else if (l == "untrusted") sid = "S-1-16-0";
    else throw new Failed(ERROR_INVALID_PARAMETER, "label " + label + ": low, medium or untrusted, alone or after (OI)(CI)");
    return "S:(ML;" + (inherit ? "OICI" : "") + ";NW;;;" + sid + ")";
  }

  static void SetOne(string path, string label) {
    bool inherit;
    string sddl = Sddl(label, out inherit);
    // Opened without the right to label it first: a link is refused, and a file skipped, with read access alone.
    INFO info;
    using (SafeFileHandle look = Open(path, READ_CONTROL)) {
      if (!GetFileInformationByHandle(look, out info)) throw Win32(Marshal.GetLastWin32Error(), path);
    }
    if ((info.attr & REPARSE_POINT) != 0) throw new Failed(ERROR_REPARSE_POINT, path + ": a junction or link; not labelled");
    if (inherit && (info.attr & DIRECTORY) == 0) return;
    using (SafeFileHandle h = Open(path, WRITE_OWNER | READ_CONTROL)) {
      // The object the label goes on is the one this handle holds: read again from it, not from the name.
      if (!GetFileInformationByHandle(h, out info)) throw Win32(Marshal.GetLastWin32Error(), path);
      if ((info.attr & REPARSE_POINT) != 0) throw new Failed(ERROR_REPARSE_POINT, path + ": a junction or link; not labelled");
      if (inherit && (info.attr & DIRECTORY) == 0) return;
      IntPtr sd;
      uint len;
      if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, out len)) throw Win32(Marshal.GetLastWin32Error(), path);
      try {
        bool present, defaulted;
        IntPtr sacl;
        if (!GetSecurityDescriptorSacl(sd, out present, out sacl, out defaulted) || !present) throw Win32(Marshal.GetLastWin32Error(), path);
        uint r = SetSecurityInfo(h, SE_FILE_OBJECT, LABEL, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);
        if (r != 0) throw Win32((int)r, path);
      } finally {
        LocalFree(sd);
      }
    }
  }

  static string Get(string path) {
    using (SafeFileHandle h = Open(path, READ_CONTROL)) {
      uint needed;
      GetKernelObjectSecurity(h, LABEL, IntPtr.Zero, 0, out needed);
      IntPtr sd = Marshal.AllocHGlobal((int)needed);
      try {
        if (!GetKernelObjectSecurity(h, LABEL, sd, needed, out needed)) throw Win32(Marshal.GetLastWin32Error(), path);
        IntPtr str;
        uint len;
        if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, LABEL, out str, out len)) throw Win32(Marshal.GetLastWin32Error(), path);
        try {
          return Marshal.PtrToStringUni(str);
        } finally {
          LocalFree(str);
        }
      } finally {
        Marshal.FreeHGlobal(sd);
      }
    }
  }

  static List<string> Entries(string dir) {
    var names = new List<string>();
    FIND d;
    IntPtr find = FindFirstFileW(Long(dir) + @"\*", out d);
    if (find == new IntPtr(-1)) throw Win32(Marshal.GetLastWin32Error(), dir);
    try {
      do {
        if (d.name != "." && d.name != "..") names.Add(d.name);
      } while (FindNextFileW(find, out d));
      // A listing that stopped early is a failure, not a shorter folder: what it missed would keep its label (review w8730).
      int last = Marshal.GetLastWin32Error();
      if (last != ERROR_NO_MORE_FILES) throw Win32(last, dir);
    } finally {
      FindClose(find);
    }
    return names;
  }

  static string Run(string line) {
    string[] f = line.Split('\t');
    if (f[0] == "G" && f.Length == 2) return Get(f[1]);
    if (f[0] == "S" && f.Length == 3) {
      string target = f[2];
      if (target.EndsWith(@"\*")) {
        string dir = target.Substring(0, target.Length - 2);
        int n = 0;
        // Each entry by its exact name, joined to the folder's \\?\ path (so nothing trims it), and a name Windows would open
        // as another (a dot or a space at its end) refused: the walks never hand on a folder holding one (review w8730).
        string full = Long(dir);
        foreach (string name in Entries(dir)) {
          if (name.EndsWith(".") || name.EndsWith(" ")) throw new Failed(ERROR_INVALID_NAME, dir + @"\" + name + ": a name ending in a dot or a space; not labelled");
          SetOne(full + @"\" + name, f[1]);
          n++;
        }
        return n.ToString();
      }
      SetOne(target, f[1]);
      return "1";
    }
    throw new Failed(ERROR_INVALID_PARAMETER, "not a command: " + line);
  }

  static string OneLine(string s) {
    return s.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ');
  }

  public static int Main(string[] args) {
    Console.InputEncoding = new UTF8Encoding(false);
    Console.OutputEncoding = new UTF8Encoding(false);
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      if (line.Length == 0) continue;
      try {
        Console.Out.WriteLine("0\t" + Run(line));
      } catch (Failed e) {
        Console.Out.WriteLine(e.Code + "\t" + OneLine(e.Message));
        Console.Out.Flush();
        return 1;
      } catch (Exception e) {
        Console.Out.WriteLine("1\t" + OneLine(e.Message));
        Console.Out.Flush();
        return 1;
      }
    }
    Console.Out.Flush();
    return 0;
  }
}

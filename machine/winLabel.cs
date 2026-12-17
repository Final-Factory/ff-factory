// w8730: integrity labels set in one process, for the walks that label a slot's plugins (server/transcriptLabels.ts
// helperBatch; built by machine/csHelper.ts with the .NET Framework's csc, so C# 5 only). `icacls <target>
// /setintegritylevel <label>` is one process per call, and on a busy Windows machine a process start is seconds (LothDesktop,
// 2026-12-06: 2.5-3 s each, 390 a slot, 54 slots). This reads its commands from stdin, one a line, UTF-8, fields split by a tab:
//
//   S <label> <target>   label: low, medium, (OI)(CI)low or (OI)(CI)medium, as icacls takes them (and untrusted, the level
//                        below Low, which the tests use where they run Low themselves); target: a path, or `<folder>\*`
//                        for every entry of a folder (what icacls matches with `*`).
//   W <level> <root>     w9562: top-down safe tree walk to `<level>` (medium, low or untrusted) in ONE process instead of
//                        one per tree level: labels root `(OI)(CI)<level>`, re-checks root is not a reparse point, then
//                        walks level by level skipping reparse points (printed as `L<tab><path>`) and trick names
//                        (printed as `O<tab><path>`), re-checking each child folder before entering it.
//   G <path>             reads the label.
//
// and answers one line each, in order: `0<tab><result>` (S/W: the entries it went over; G: the label's SDDL), or
// `<Win32 error><tab><what failed>`, and then stops: the lines after a failure are not run (the caller's walk depends on
// their order, and does the rest another way).
//
// What it writes is what icacls writes (measured on Windows 11 26300 against icacls over 46 trees and call orders, and
// compared again by machine/winLabel.test.ts): SetSecurityInfo with the label alone (LABEL_SECURITY_INFORMATION), no-write-up,
// with the inherit flags as given on a folder, so what inherits from the folder takes the new label as it does after icacls.
// A file given an `(OI)(CI)` label is left as it is, which is what icacls does with one (measured: a file with its own
// explicit label keeps it; a file's label then comes from its folder). Unlike icacls it never labels through a junction or
// link: each entry is opened as itself (FILE_FLAG_OPEN_REPARSE_POINT), and one that is a reparse point is a failure.
// w9562: when CreateFileW(WRITE_OWNER) fails with ERROR_ACCESS_DENIED (5) — e.g. BEAST's F:\ffw where the account only
// has Authenticated Users:(M), w5402 — grants the current user Full via WRITE_DAC on the handle (after checking it is not
// a reparse point) and retries, matching icaclsLabel without falling back to hundreds of icacls.exe processes.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

public static class FFLabel {
  const uint READ_CONTROL = 0x20000, WRITE_DAC = 0x40000, WRITE_OWNER = 0x80000, SHARE_ALL = 7, OPEN_EXISTING = 3;
  const uint BACKUP = 0x02000000, OPEN_REPARSE = 0x00200000;
  const uint DACL_SECURITY_INFORMATION = 0x4, LABEL = 0x10;
  const uint FILE_ALL_ACCESS = 0x1F01FF;
  const int GRANT_ACCESS = 1;
  const uint NO_INHERITANCE = 0, OBJECT_INHERIT_ACE = 1, CONTAINER_INHERIT_ACE = 2;
  const int TRUSTEE_IS_SID = 0, TRUSTEE_IS_USER = 1;
  const uint DIRECTORY = 0x10, REPARSE_POINT = 0x400;
  const int SE_FILE_OBJECT = 1;
  const int ERROR_ACCESS_DENIED = 5, ERROR_NO_MORE_FILES = 18, ERROR_INVALID_PARAMETER = 87, ERROR_INVALID_NAME = 123, ERROR_REPARSE_POINT = 4390;

  static readonly Regex DeviceName = new Regex(@"^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$) *(\..*)?$", RegexOptions.IgnoreCase);
  static readonly Dictionary<string, IntPtr> SaclCache = new Dictionary<string, IntPtr>(StringComparer.OrdinalIgnoreCase);
  static readonly List<IntPtr> KeptSds = new List<IntPtr>();
  static byte[] mySid;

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
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool FindClose(IntPtr find);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr sacl, out bool defaulted);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern uint GetSecurityInfo(SafeFileHandle h, int type, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr sd);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern uint SetEntriesInAclW(uint count, ref EXPLICIT_ACCESS ea, IntPtr oldAcl, out IntPtr newAcl);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern uint SetSecurityInfo(SafeFileHandle h, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct TRUSTEE {
    public IntPtr MultipleTrustee;
    public int MultipleTrusteeOperation;
    public int TrusteeForm;
    public int TrusteeType;
    public IntPtr ptstrName;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct EXPLICIT_ACCESS {
    public uint grfAccessPermissions;
    public int grfAccessMode;
    public uint grfInheritance;
    public TRUSTEE Trustee;
  }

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

  struct Entry {
    public string Name;
    public uint Attr;
  }

  sealed class Failed : Exception {
    public readonly int Code;
    public Failed(int code, string what) : base(what) { Code = code == 0 ? 1 : code; }
  }

  static Failed Win32(int code, string path) {
    return new Failed(code, path + ": " + new Win32Exception(code).Message);
  }

  static bool IsTrickName(string name) {
    return name != "." && name != ".." && (name.EndsWith(".") || name.EndsWith(" ") || DeviceName.IsMatch(name));
  }

  static bool HasTrickName(string p) {
    string[] parts = p.Split(new char[] { '\\', '/' });
    for (int i = 0; i < parts.Length; i++) {
      if (parts[i].Length > 0 && IsTrickName(parts[i])) return true;
    }
    return false;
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

  static bool IsReparse(string path) {
    using (SafeFileHandle h = Open(path, READ_CONTROL)) {
      INFO info;
      if (!GetFileInformationByHandle(h, out info)) throw Win32(Marshal.GetLastWin32Error(), path);
      return (info.attr & REPARSE_POINT) != 0;
    }
  }

  static byte[] MySid() {
    if (mySid == null) {
      SecurityIdentifier sid = WindowsIdentity.GetCurrent().User;
      if (sid == null) throw new Failed(ERROR_ACCESS_DENIED, "no current user SID");
      byte[] buf = new byte[sid.BinaryLength];
      sid.GetBinaryForm(buf, 0);
      mySid = buf;
    }
    return mySid;
  }

  // w9562 (matching w5402 icaclsLabel): when the account lacks WRITE_OWNER (only has group Modify, e.g. BEAST F:\ffw),
  // the owner still holds WRITE_DAC implicitly; grant the current user Full on this handle (after checking it is not a
  // reparse point) so WRITE_OWNER succeeds without falling back to icacls.exe.
  static void GrantSelfFull(string path, bool isDir) {
    using (SafeFileHandle h = Open(path, READ_CONTROL | WRITE_DAC)) {
      INFO info;
      if (!GetFileInformationByHandle(h, out info)) throw Win32(Marshal.GetLastWin32Error(), path);
      if ((info.attr & REPARSE_POINT) != 0) throw new Failed(ERROR_REPARSE_POINT, path + ": a junction or link; not labelled");
      IntPtr owner, group, oldDacl, sacl, sd;
      uint r = GetSecurityInfo(h, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, out owner, out group, out oldDacl, out sacl, out sd);
      if (r != 0) throw Win32((int)r, path);
      try {
        byte[] sid = MySid();
        GCHandle pin = GCHandle.Alloc(sid, GCHandleType.Pinned);
        try {
          EXPLICIT_ACCESS ea = new EXPLICIT_ACCESS();
          ea.grfAccessPermissions = FILE_ALL_ACCESS;
          ea.grfAccessMode = GRANT_ACCESS;
          ea.grfInheritance = isDir ? (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) : NO_INHERITANCE;
          ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
          ea.Trustee.TrusteeType = TRUSTEE_IS_USER;
          ea.Trustee.ptstrName = pin.AddrOfPinnedObject();
          IntPtr newDacl;
          r = SetEntriesInAclW(1, ref ea, oldDacl, out newDacl);
          if (r != 0) throw Win32((int)r, path);
          try {
            r = SetSecurityInfo(h, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, newDacl, IntPtr.Zero);
            if (r != 0) throw Win32((int)r, path);
          } finally {
            LocalFree(newDacl);
          }
        } finally {
          pin.Free();
        }
      } finally {
        LocalFree(sd);
      }
    }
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

  // Cached SACL pointer for a validated label string (at most 6 distinct values per process).
  static IntPtr SaclFor(string label, out bool inherit) {
    string sddl = Sddl(label, out inherit);
    IntPtr sacl;
    if (SaclCache.TryGetValue(sddl, out sacl)) return sacl;
    IntPtr sd;
    uint len;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, out len)) throw Win32(Marshal.GetLastWin32Error(), label);
    bool present, defaulted;
    if (!GetSecurityDescriptorSacl(sd, out present, out sacl, out defaulted) || !present) {
      int err = Marshal.GetLastWin32Error();
      LocalFree(sd);
      throw Win32(err, label);
    }
    KeptSds.Add(sd);
    SaclCache[sddl] = sacl;
    return sacl;
  }

  static void SetOne(string path, string label) {
    bool inherit;
    IntPtr sacl = SaclFor(label, out inherit);
    string longPath = Long(path);
    SafeFileHandle h = CreateFileW(longPath, WRITE_OWNER | READ_CONTROL, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, BACKUP | OPEN_REPARSE, IntPtr.Zero);
    if (h.IsInvalid) {
      int err = Marshal.GetLastWin32Error();
      if (err != ERROR_ACCESS_DENIED) throw Win32(err, path);
      // Access denied for WRITE_OWNER: inspect with READ_CONTROL first so links are refused and plain files with (OI)(CI)
      // are skipped without touching their DACL, then grant the current user Full (w5402/w9562) and reopen.
      INFO lookInfo;
      using (SafeFileHandle look = Open(path, READ_CONTROL)) {
        if (!GetFileInformationByHandle(look, out lookInfo)) throw Win32(Marshal.GetLastWin32Error(), path);
      }
      if ((lookInfo.attr & REPARSE_POINT) != 0) throw new Failed(ERROR_REPARSE_POINT, path + ": a junction or link; not labelled");
      if (inherit && (lookInfo.attr & DIRECTORY) == 0) return;
      GrantSelfFull(path, (lookInfo.attr & DIRECTORY) != 0);
      h = Open(path, WRITE_OWNER | READ_CONTROL);
    }
    using (h) {
      // The object the label goes on is the one this handle holds: read again from it, not from the name.
      INFO info;
      if (!GetFileInformationByHandle(h, out info)) throw Win32(Marshal.GetLastWin32Error(), path);
      if ((info.attr & REPARSE_POINT) != 0) throw new Failed(ERROR_REPARSE_POINT, path + ": a junction or link; not labelled");
      if (inherit && (info.attr & DIRECTORY) == 0) return;
      uint r = SetSecurityInfo(h, SE_FILE_OBJECT, LABEL, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);
      if (r != 0) throw Win32((int)r, path);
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

  static List<Entry> Entries(string dir) {
    var list = new List<Entry>();
    FIND d;
    IntPtr find = FindFirstFileW(Long(dir) + @"\*", out d);
    if (find == new IntPtr(-1)) throw Win32(Marshal.GetLastWin32Error(), dir);
    try {
      do {
        if (d.name != "." && d.name != "..") list.Add(new Entry { Name = d.name, Attr = d.attr });
      } while (FindNextFileW(find, out d));
      // A listing that stopped early is a failure, not a shorter folder: what it missed would keep its label (review w8730).
      int last = Marshal.GetLastWin32Error();
      if (last != ERROR_NO_MORE_FILES) throw Win32(last, dir);
    } finally {
      FindClose(find);
    }
    return list;
  }

  // w9562: top-down safe tree walk (mirrors labelMediumBatched in server/transcriptLabels.ts) in one process:
  // labels root (OI)(CI)<level>, re-checks root is not a reparse point, then walks level by level, skipping reparse
  // points (L\t<path>) and trick names (O\t<path>), labelling children before entering subdirs, and re-checking each
  // subdir is not a reparse point before listing it.
  static string WalkTopDown(string levelName, string root) {
    string l = levelName.ToLowerInvariant();
    if (l != "medium" && l != "low" && l != "untrusted") throw new Failed(ERROR_INVALID_PARAMETER, "walk level " + levelName + ": medium, low or untrusted");
    if (HasTrickName(root)) throw new Failed(ERROR_INVALID_NAME, root + ": a name ending in a dot or a space, or a device name; not labelled");
    if (IsReparse(root)) throw new Failed(ERROR_REPARSE_POINT, root + ": a junction or link; not labelled");
    string dirLabel = "(OI)(CI)" + l;
    SetOne(root, dirLabel);
    if (IsReparse(root)) throw new Failed(ERROR_REPARSE_POINT, root + ": turned into a junction or link while it was labelled; not walked");
    int count = 1;
    var level = new List<string>();
    level.Add(root);
    while (level.Count > 0) {
      var next = new List<string>();
      for (int i = 0; i < level.Count; i++) {
        string dir = level[i];
        string full = Long(dir);
        List<Entry> entries = Entries(dir);
        if (entries.Count == 0) continue;
        bool skipped = false;
        var dirs = new List<string>();
        var files = new List<string>();
        for (int j = 0; j < entries.Count; j++) {
          Entry e = entries[j];
          string display = dir + @"\" + e.Name;
          string exact = full + @"\" + e.Name;
          if (IsTrickName(e.Name)) {
            skipped = true;
            Console.Out.WriteLine("O\t" + OneLine(display));
            continue;
          }
          if ((e.Attr & REPARSE_POINT) != 0) {
            skipped = true;
            Console.Out.WriteLine("L\t" + OneLine(display));
            continue;
          }
          if ((e.Attr & DIRECTORY) != 0) {
            dirs.Add(display);
          } else {
            files.Add(exact);
          }
        }
        if (skipped) {
          for (int j = 0; j < files.Count; j++) { SetOne(files[j], l); count++; }
          for (int j = 0; j < dirs.Count; j++) { SetOne(dirs[j], dirLabel); count++; }
        } else {
          // Plain files inherit (OI)(CI)<level> from their already-labelled parent folder; only subdirs need SetOne.
          for (int j = 0; j < dirs.Count; j++) { SetOne(dirs[j], dirLabel); count++; }
        }
        for (int j = 0; j < dirs.Count; j++) next.Add(dirs[j]);
      }
      level = new List<string>();
      for (int i = 0; i < next.Count; i++) {
        string d = next[i];
        if (IsReparse(d)) Console.Out.WriteLine("L\t" + OneLine(d));
        else level.Add(d);
      }
    }
    return count.ToString();
  }

  static string Run(string line) {
    string[] f = line.Split('\t');
    if (f[0] == "G" && f.Length == 2) return Get(f[1]);
    if (f[0] == "W" && f.Length == 3) return WalkTopDown(f[1], f[2]);
    if (f[0] == "S" && f.Length == 3) {
      string target = f[2];
      if (target.EndsWith(@"\*")) {
        string dir = target.Substring(0, target.Length - 2);
        bool inherit;
        SaclFor(f[1], out inherit);
        int n = 0;
        // Each entry by its exact name, joined to the folder's \\?\ path (so nothing trims it), and a name Windows would open
        // as another (a dot or a space at its end) refused: the walks never hand on a folder holding one (review w8730).
        string full = Long(dir);
        foreach (Entry e in Entries(dir)) {
          if (e.Name.EndsWith(".") || e.Name.EndsWith(" ")) throw new Failed(ERROR_INVALID_NAME, dir + @"\" + e.Name + ": a name ending in a dot or a space; not labelled");
          if ((e.Attr & REPARSE_POINT) != 0) throw new Failed(ERROR_REPARSE_POINT, dir + @"\" + e.Name + ": a junction or link; not labelled");
          // w9562: for (OI)(CI) labels, plain files are no-ops in icacls and SetOne; FindFirstFileW already gave us Attr,
          // so skipping CreateFileW on plain files avoids thousands of unnecessary opens per slot.
          if (inherit && (e.Attr & DIRECTORY) == 0) {
            n++;
            continue;
          }
          SetOne(full + @"\" + e.Name, f[1]);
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

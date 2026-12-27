// w11505: starts a sandbox worker's program so that it, and everything it starts, can write one folder of the worker temp
// root: its own. Windows only (machine/ownTempWin.ts builds and runs it; docs/worker-fence.md "Own temp folder only").
//
//   own-temp.exe <temp root> <own folder> <shared folder names, comma separated or -> <its sandbox or -> <low|keep> -- <program> <arguments>
//
// All workers are one Windows user at one Low label, so neither tells two of them apart. The token does: it is this
// process's own, write-restricted (CreateRestrictedToken, no privilege or admin needed) to a list of SIDs, one of them made
// from the folder's path. Windows then allows a write only where the access list grants it to the user as before AND to a
// SID of the list. The list holds what every other folder grants (the user, Authenticated Users, Everyone, the logon), but
// not BUILTIN\Users, the one group the temp root is granted to; so a write in the root passes only where the own SID is
// granted, which is the own folder. A program outside this launcher (the daemon, an editor) is not restricted.
//
// A file moved out of the own folder keeps its access list. So that the sandbox's next worker can still change a file this one
// moved into the sandbox, what is made in the own folder (not the folder itself) also grants a SID of the sandbox's path, which
// every worker of that sandbox holds. What is made
// there also grants Authenticated Users a delete and nothing else: Windows Server 2025 asks the list's SIDs for a delete of the
// file, Windows 11 26300 does not (both measured). So on either a worker of another sandbox reads, deletes or replaces such a
// file, and cannot change it in place.
//
// Exit code: the program's. 250: it could not be started this way, and nothing was started (the caller starts it plainly).
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

static class OwnTemp {
  const int Failed = 250;
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo { public int cb; public string r, d, t; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, hin, hout, herr; }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr hp, ht; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)] struct SidAttr { public IntPtr sid; public int attr; }
  [StructLayout(LayoutKind.Sequential)]
  struct JobLimits {
    public long perProc, perJob; public int flags; public UIntPtr min, max; public int active; public UIntPtr affinity; public int prio, sched;
    public ulong r1, r2, r3, r4, r5, r6; public UIntPtr procMem, jobMem, peakProc, peakJob;
  }
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetCommandLineW();
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
  [DllImport("kernel32.dll")] static extern int WaitForSingleObject(IntPtr h, int ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out int c);
  [DllImport("kernel32.dll")] static extern int ResumeThread(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, int c);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, int m, int f);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr sa, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref JobLimits i, int len);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr p);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, int a, out IntPtr t);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr t, int cls, IntPtr buf, int len, out int need);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr t, int cls, ref SidAttr i, int len);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr t, int flags, int nd, IntPtr dis, int np, IntPtr pr, int nr, SidAttr[] rs, out IntPtr nt);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSidToSidW(string s, out IntPtr sid);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr s);
  [DllImport("advapi32.dll")] static extern int GetLengthSid(IntPtr sid);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, int rev, out IntPtr sd, IntPtr len);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool SetFileSecurityW(string f, int what, IntPtr sd);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr t, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inh, int flags, IntPtr env, string dir, ref StartupInfo si, out ProcessInfo pi);

  static void Ok(bool b, string what) { if (!b) throw new Exception(what + " failed: " + Marshal.GetLastWin32Error()); }
  static string Text(IntPtr sid) { IntPtr s; Ok(ConvertSidToStringSidW(sid, out s), "ConvertSidToStringSid"); string r = Marshal.PtrToStringUni(s); LocalFree(s); return r; }

  // The SID of one folder: from its path, so a resumed worker gets the same one.
  static string SidOf(string dir) {
    byte[] h; using (SHA256 a = SHA256.Create()) h = a.ComputeHash(Encoding.UTF8.GetBytes("ff-own-temp|" + Path.GetFullPath(dir).TrimEnd('\\').ToLowerInvariant()));
    return "S-1-5-21-" + BitConverter.ToUInt32(h, 0) + "-" + BitConverter.ToUInt32(h, 4) + "-" + BitConverter.ToUInt32(h, 8) + "-" + (BitConverter.ToUInt32(h, 12) | 0x80000000u);
  }

  // Windows gives packaged apps a way through a folder by an entry for a capability (S-1-15-3-...), on the worker root's folders
  // too. Such an entry that only reads or passes through is kept; one that writes is not, and no worker's token holds one.
  // 16 at most, and none from a list that cannot be read: a worker may write the list of a shared folder, and an error here
  // would start the next worker without the fence.
  static string Capabilities(string dir) {
    StringBuilder kept = new StringBuilder(); int n = 0;
    AuthorizationRuleCollection rules;
    try { rules = new DirectoryInfo(dir).GetAccessControl(AccessControlSections.Access).GetAccessRules(true, false, typeof(SecurityIdentifier)); }
    catch (Exception) { return ""; }
    foreach (FileSystemAccessRule r in rules) {
      if (n == 16) break;
      string who = r.IdentityReference.Value; int may = (int)r.FileSystemRights;
      if (r.AccessControlType != AccessControlType.Allow || !who.StartsWith("S-1-15-3-", StringComparison.Ordinal) || (may & ~0x1200a9) != 0) continue;
      string flags = ((r.InheritanceFlags & InheritanceFlags.ObjectInherit) != 0 ? "OI" : "") + ((r.InheritanceFlags & InheritanceFlags.ContainerInherit) != 0 ? "CI" : "")
        + ((r.PropagationFlags & PropagationFlags.NoPropagateInherit) != 0 ? "NP" : "") + ((r.PropagationFlags & PropagationFlags.InheritOnly) != 0 ? "IO" : "");
      kept.Append("(A;" + flags + ";0x" + may.ToString("x") + ";;;" + who + ")"); n++;
    }
    return kept.ToString();
  }

  // This folder only: SetFileSecurity walks no children, so a temp root of a million files costs one call. What is made in
  // it from now on inherits. OW (owner rights) at read: the owner, which every worker is, could else rewrite the list.
  static void Guard(string dir, string more) {
    IntPtr sd;
    string s = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;BU)(A;OICI;0x1200a9;;;OW)" + more + Capabilities(dir);
    Ok(ConvertStringSecurityDescriptorToSecurityDescriptorW(s, 1, out sd, IntPtr.Zero), "the access list of " + dir);
    try { Ok(SetFileSecurityW(dir, unchecked((int)0x80000004), sd), "SetFileSecurity " + dir); } finally { LocalFree(sd); }
  }

  // The user's SID (class 1) and the logon's (class 2, attribute SE_GROUP_LOGON_ID; a service has none).
  static List<string> OwnSids(IntPtr tok) {
    List<string> r = new List<string>();
    foreach (int cls in new int[] { 1, 2 }) {
      int need; GetTokenInformation(tok, cls, IntPtr.Zero, 0, out need);
      IntPtr buf = Marshal.AllocHGlobal(need);
      try {
        Ok(GetTokenInformation(tok, cls, buf, need, out need), "GetTokenInformation");
        if (cls == 1) { r.Add(Text(Marshal.ReadIntPtr(buf))); continue; }
        int n = Marshal.ReadInt32(buf), size = Marshal.SizeOf(typeof(SidAttr));
        for (int i = 0; i < n; i++) {
          SidAttr g = (SidAttr)Marshal.PtrToStructure(new IntPtr(buf.ToInt64() + IntPtr.Size + (long)i * size), typeof(SidAttr));
          if ((g.attr & unchecked((int)0xC0000000)) == unchecked((int)0xC0000000)) r.Add(Text(g.sid));
        }
      } finally { Marshal.FreeHGlobal(buf); }
    }
    return r;
  }

  static int Main(string[] a) {
    IntPtr hp = IntPtr.Zero;
    try {
      if (a.Length < 7 || a[5] != "--") throw new Exception("usage: own-temp <temp root> <own folder> <shared|-> <sandbox|-> <low|keep> -- <program> <arguments>");
      string root = Path.GetFullPath(a[0]), own = Path.GetFullPath(a[1]);
      if (!string.Equals(Path.GetDirectoryName(own), root.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) throw new Exception(own + " is not a folder of " + root);
      if ((File.GetAttributes(own) & FileAttributes.ReparsePoint) != 0) throw new Exception(own + " is a link");
      string sid = SidOf(own), box = a[3] == "-" ? null : SidOf(a[3]);
      // A worker writes and deletes these folders but never rewrites their own lists (0x1301ff: all but WRITE_DAC and WRITE_OWNER):
      // a list this launcher may not replace would start the next worker without the fence. What is inside stays theirs.
      Guard(root, "");
      if (a[2] != "-") foreach (string n in a[2].Split(',')) {
        string d = Path.Combine(root, n);
        if (!Directory.Exists(d)) Directory.CreateDirectory(d);
        if ((File.GetAttributes(d) & FileAttributes.ReparsePoint) == 0) Guard(d, "(A;;0x1301ff;;;AU)(A;OICIIO;FA;;;AU)");
      }
      Guard(own, "(A;;0x1301ff;;;" + sid + ")(A;OICIIO;FA;;;" + sid + ")" + (box == null ? "" : "(A;OICIIO;FA;;;" + box + ")") + "(A;OICIIO;SD;;;AU)");

      IntPtr tok, rtok;
      Ok(OpenProcessToken(GetCurrentProcess(), 0x2 | 0x8 | 0x1 | 0x80, out tok), "OpenProcessToken");
      List<string> names = OwnSids(tok);
      names.AddRange(new string[] { "S-1-1-0", "S-1-5-11", "S-1-5-12", sid });
      if (box != null) names.Add(box);
      SidAttr[] rs = new SidAttr[names.Count];
      for (int i = 0; i < rs.Length; i++) Ok(ConvertStringSidToSidW(names[i], out rs[i].sid), "ConvertStringSidToSid");
      Ok(CreateRestrictedToken(tok, 0x8, 0, IntPtr.Zero, 0, IntPtr.Zero, rs.Length, rs, out rtok), "CreateRestrictedToken");
      if (a[4] == "low") {
        SidAttr low = new SidAttr(); low.attr = 0x20;
        Ok(ConvertStringSidToSidW("S-1-16-4096", out low.sid), "ConvertStringSidToSid");
        Ok(SetTokenInformation(rtok, 25, ref low, Marshal.SizeOf(typeof(SidAttr)) + GetLengthSid(low.sid)), "SetTokenInformation");
      }

      // The program ends with this launcher (a kill of the launcher is a kill of the program); what the program starts does not.
      IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
      Ok(job != IntPtr.Zero, "CreateJobObject");
      JobLimits lim = new JobLimits(); lim.flags = 0x2000 | 0x1000;
      Ok(SetInformationJobObject(job, 9, ref lim, Marshal.SizeOf(typeof(JobLimits))), "SetInformationJobObject");

      // The command line after our own " -- ", as it was given: re-quoting it here could change an argument.
      string line = Marshal.PtrToStringUni(GetCommandLineW());
      int cut = line.IndexOf(" -- ", StringComparison.Ordinal);
      StartupInfo si = new StartupInfo(); si.cb = Marshal.SizeOf(typeof(StartupInfo)); si.flags = 0x100;
      si.hin = GetStdHandle(-10); si.hout = GetStdHandle(-11); si.herr = GetStdHandle(-12);
      foreach (IntPtr h in new IntPtr[] { si.hin, si.hout, si.herr }) if (h != IntPtr.Zero && h != new IntPtr(-1)) SetHandleInformation(h, 1, 1);
      ProcessInfo pi;
      Ok(CreateProcessAsUserW(rtok, null, new StringBuilder(line.Substring(cut + 4)), IntPtr.Zero, IntPtr.Zero, true, 0x4, IntPtr.Zero, null, ref si, out pi), "CreateProcessAsUser");
      hp = pi.hp;
      Ok(AssignProcessToJobObject(job, pi.hp), "AssignProcessToJobObject");
      ResumeThread(pi.ht);
      WaitForSingleObject(pi.hp, -1);
      int code; GetExitCodeProcess(pi.hp, out code);
      return code;
    } catch (Exception e) {
      if (hp != IntPtr.Zero) TerminateProcess(hp, Failed);
      Console.Error.WriteLine("own-temp: " + e.Message);
      return Failed;
    }
  }
}

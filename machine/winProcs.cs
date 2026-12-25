// The process list and the commit charge, straight from the kernel (w10912): no PowerShell and no WMI query, whose provider
// (WmiPrvSE) burned about half a core on BEAST answering six daemons. Built by machine/csHelper.ts into <appDir>\bin.
//   ffprocs procs    {"procs":[{"pid":1,"ppid":0,"name":"a.exe","cmd":"a.exe -x"},...]}
//   ffprocs commit   <committed bytes> <commit limit bytes>
//   ffprocs ioprio <0|1|2> <pid>...   <space-separated pids set>
// Exit 0 only when the whole answer was written; anything else says why on stderr and the caller asks WMI instead.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class FfProcs {
  const int SystemProcessInformation = 5;
  const int ProcessIoPriority = 33;
  const int ProcessCommandLineInformation = 60;
  const uint PROCESS_SET_INFORMATION = 0x0200;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const int STATUS_INFO_LENGTH_MISMATCH = unchecked((int)0xC0000004);

  [DllImport("ntdll.dll")]
  static extern int NtQuerySystemInformation(int what, IntPtr buf, int size, out int need);
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationProcess(IntPtr process, int what, IntPtr buf, int size, out int need);
  [DllImport("ntdll.dll")]
  static extern int NtSetInformationProcess(IntPtr process, int what, ref int val, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr h);
  [DllImport("psapi.dll", SetLastError = true)]
  static extern bool GetPerformanceInfo(out PerformanceInformation info, int size);

  [StructLayout(LayoutKind.Sequential)]
  struct PerformanceInformation {
    public int Size;
    public UIntPtr CommitTotal, CommitLimit, CommitPeak, PhysicalTotal, PhysicalAvailable, SystemCache, KernelTotal, KernelPaged, KernelNonpaged, PageSize;
    public int Handles, Processes, Threads;
  }

  static int Main(string[] args) {
    try {
      string answer =
        args.Length == 1 && args[0] == "procs" ? Procs() :
        args.Length == 1 && args[0] == "commit" ? Commit() :
        args.Length >= 3 && args[0] == "ioprio" ? IoPrio(args) :
        null;
      if (answer == null) throw new Exception("usage: ffprocs procs|commit|ioprio <0|1|2> <pid>...");
      byte[] bytes = new UTF8Encoding(false).GetBytes(answer + "\n");
      using (Stream o = Console.OpenStandardOutput()) o.Write(bytes, 0, bytes.Length);
      return 0;
    } catch (Exception e) {
      Console.Error.WriteLine(e.Message);
      return 1;
    }
  }

  // w11403: set ProcessIoPriority (0 very low, 1 low, 2 normal) on same-user processes; prints space-separated pids set.
  static string IoPrio(string[] args) {
    int prio;
    if (!int.TryParse(args[1], out prio) || prio < 0 || prio > 2)
      throw new Exception("usage: ffprocs ioprio <0|1|2> <pid>...");
    StringBuilder o = new StringBuilder();
    for (int i = 2; i < args.Length; i++) {
      int pid;
      if (!int.TryParse(args[i], out pid) || pid <= 4) continue;
      IntPtr h = OpenProcess(PROCESS_SET_INFORMATION, false, pid);
      if (h == IntPtr.Zero) continue;
      try {
        int p = prio;
        if (NtSetInformationProcess(h, ProcessIoPriority, ref p, 4) == 0) {
          if (o.Length > 0) o.Append(' ');
          o.Append(pid);
        }
      } finally {
        CloseHandle(h);
      }
    }
    return o.ToString();
  }

  static string Commit() {
    PerformanceInformation p;
    if (!GetPerformanceInfo(out p, Marshal.SizeOf(typeof(PerformanceInformation)))) throw new Exception("GetPerformanceInfo: error " + Marshal.GetLastWin32Error());
    ulong page = p.PageSize.ToUInt64();
    return p.CommitTotal.ToUInt64() * page + " " + p.CommitLimit.ToUInt64() * page;
  }

  // SYSTEM_PROCESS_INFORMATION on 64-bit Windows: next entry 0, image name 56 (length) and 64 (chars), pid 80, parent pid 88.
  static string Procs() {
    if (IntPtr.Size != 8) throw new Exception("not a 64-bit process");
    int size = 1 << 20;
    for (int tries = 0; tries < 8; tries++) {
      IntPtr buf = Marshal.AllocHGlobal(size);
      try {
        int need;
        int status = NtQuerySystemInformation(SystemProcessInformation, buf, size, out need);
        if (status == STATUS_INFO_LENGTH_MISMATCH) {
          size = Math.Max(size * 2, need + (1 << 16));
          continue;
        }
        if (status != 0) throw new Exception("NtQuerySystemInformation: 0x" + status.ToString("X8"));
        StringBuilder o = new StringBuilder("{\"procs\":[");
        for (long at = buf.ToInt64(); ; ) {
          IntPtr p = new IntPtr(at);
          int pid = (int)Marshal.ReadInt64(p, 80);
          IntPtr chars = Marshal.ReadIntPtr(p, 64);
          string name = pid == 0 ? "System Idle Process" : chars == IntPtr.Zero ? "" : Marshal.PtrToStringUni(chars, (Marshal.ReadInt16(p, 56) & 0xffff) / 2);
          o.Append("{\"pid\":").Append(pid).Append(",\"ppid\":").Append((int)Marshal.ReadInt64(p, 88)).Append(",\"name\":");
          Quote(o, name);
          o.Append(",\"cmd\":");
          Quote(o, CommandLineOf(pid));
          o.Append('}');
          int next = Marshal.ReadInt32(p, 0);
          if (next == 0) break;
          o.Append(',');
          at += next;
        }
        return o.Append("]}").ToString();
      } finally {
        Marshal.FreeHGlobal(buf);
      }
    }
    throw new Exception("the process table did not fit its buffer");
  }

  // "" when it may not be read (a service's, another user's) or the process has ended, as WMI answers.
  static string CommandLineOf(int pid) {
    if (pid <= 4) return "";
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      int need;
      NtQueryInformationProcess(h, ProcessCommandLineInformation, IntPtr.Zero, 0, out need);
      if (need <= 0 || need > 1 << 20) return "";
      IntPtr buf = Marshal.AllocHGlobal(need);
      try {
        if (NtQueryInformationProcess(h, ProcessCommandLineInformation, buf, need, out need) != 0) return "";
        int length = Marshal.ReadInt16(buf) & 0xffff;
        IntPtr chars = Marshal.ReadIntPtr(buf, IntPtr.Size);
        return length == 0 || chars == IntPtr.Zero ? "" : Marshal.PtrToStringUni(chars, length / 2);
      } finally {
        Marshal.FreeHGlobal(buf);
      }
    } finally {
      CloseHandle(h);
    }
  }

  static void Quote(StringBuilder o, string s) {
    o.Append('"');
    foreach (char c in s) {
      if (c == '"' || c == '\\') o.Append('\\').Append(c);
      else if (c < ' ' || c == 0x7f || char.IsSurrogate(c)) o.Append("\\u").Append(((int)c).ToString("x4"));
      else o.Append(c);
    }
    o.Append('"');
  }
}

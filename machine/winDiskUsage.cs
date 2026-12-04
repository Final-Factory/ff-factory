// The du-style walker for Windows (w8091): machine/diskUsageWalk.ts's twin, built by machine/csHelper.ts with the .NET
// Framework's csc. FindFirstFileExW with FindExInfoBasic and FIND_FIRST_EX_LARGE_FETCH reads each folder's names, sizes and
// times in a few large calls, with no open or stat per file: what makes a 7M-entry cache affordable at all, where node's
// lstat opens every file. It runs at the idle CPU class in background mode (very low I/O and memory priority) before it
// reads anything, works in a duty cycle and stops at its time budget. Read only: it lists, nothing else. Junctions,
// symlinks and mount points (any reparse point) are counted and never entered.
// Usage: ffdiskusage.exe [--max-depth N] [--budget-ms N] [--work-ms N] [--rest-ms N] [--skip NAME]... [--io verylow|low|normal]
//          [--shallow] ROOT     one line of JSON, shared/diskUsage.ts WalkResult (--shallow: folders at max depth not entered)
//        ffdiskusage.exe ... --stdin   folders on stdin, one a line, each walked whole: one JSON line each until the budget
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class FfDiskUsage
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WIN32_FIND_DATAW
    {
        public uint dwFileAttributes;
        // FILETIMEs as two DWORDs each: a long here would be 8-aligned and shift every field after it.
        public uint ftCreationLow;
        public uint ftCreationHigh;
        public uint ftAccessLow;
        public uint ftAccessHigh;
        public uint ftLastWriteLow;
        public uint ftLastWriteHigh;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        public uint dwReserved0;
        public uint dwReserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string cFileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string cAlternateFileName;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr FindFirstFileExW(string lpFileName, int fInfoLevelId, out WIN32_FIND_DATAW lpFindFileData, int fSearchOp, IntPtr lpSearchFilter, int dwAdditionalFlags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool FindNextFileW(IntPtr hFindFile, out WIN32_FIND_DATAW lpFindFileData);
    [DllImport("kernel32.dll")]
    static extern bool FindClose(IntPtr hFindFile);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetPriorityClass(IntPtr hProcess, uint dwPriorityClass);
    [DllImport("ntdll.dll")]
    static extern int NtSetInformationProcess(IntPtr processHandle, int processInformationClass, ref int processInformation, int processInformationLength);
    const int ProcessIoPriority = 33;

    const uint FILE_ATTRIBUTE_DIRECTORY = 0x10;
    const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
    const int FindExInfoBasic = 1;
    const int FindExSearchNameMatch = 0;
    const int FIND_FIRST_EX_LARGE_FETCH = 2;
    const uint IDLE_PRIORITY_CLASS = 0x40;
    const uint PROCESS_MODE_BACKGROUND_BEGIN = 0x00100000;
    static readonly IntPtr INVALID = new IntPtr(-1);

    class Node { public string P; public long B; public long F; public long D; public long M; public long L; public long E; public bool I; public bool U; }
    struct Dir { public string Abs; public string Rel; public int Node; public int Depth; }

    static long workMs = 100, restMs = 100;
    static HashSet<string> skip = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    static string ioShown = "normal";

    static long Ms(uint low, uint high)
    {
        long ft = ((long)high << 32) | low;
        return ft <= 116444736000000000L ? 0 : (ft - 116444736000000000L) / 10000;
    }

    static string Long(string p)
    {
        if (p.StartsWith(@"\\?\")) return p;
        if (p.StartsWith(@"\\")) return @"\\?\UNC\" + p.Substring(2);
        return @"\\?\" + p;
    }

    static void Esc(StringBuilder sb, string s)
    {
        sb.Append('"');
        foreach (char c in s)
        {
            if (c == '"' || c == '\\') { sb.Append('\\').Append(c); }
            else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        sb.Append('"');
    }

    /** One root: its WalkResult as one line of JSON, stopping when `sw` passes `deadlineMs`. */
    static string Walk(string root, int maxDepth, bool shallow, Stopwatch sw, long deadlineMs)
    {
        long t0 = sw.ElapsedMilliseconds;
        string given = root; // echoed as given: the daemon matches each line to the folder it asked by it
        root = root.TrimEnd('\\', '/');
        if (root.EndsWith(":")) root += "\\";
        var nodes = new List<Node>();
        int secret = 0; // secret folders left out: counted, never named (lothsahn: "leave secret folders out of the output")
        string error = null;
        var rootAttrs = File.Exists(root) ? FileAttributes.Normal : (Directory.Exists(root) ? File.GetAttributes(root) : (FileAttributes)0);
        if (rootAttrs == 0 || (rootAttrs & FileAttributes.Directory) == 0) error = "not a folder";
        else if ((rootAttrs & FileAttributes.ReparsePoint) != 0 && !root.EndsWith("\\")) error = "it is a link: not followed";
        long entries = 0;
        bool stopped = false;
        var stack = new Stack<Dir>();
        if (error == null)
        {
            nodes.Add(new Node { P = "", M = 0 });
            stack.Push(new Dir { Abs = root, Rel = "", Node = 0, Depth = 0 });
        }
        long lastRest = sw.ElapsedMilliseconds;
        while (stack.Count > 0 && !stopped)
        {
            Dir dir = stack.Pop();
            Node node = nodes[dir.Node];
            WIN32_FIND_DATAW fd;
            IntPtr h = FindFirstFileExW(Long(dir.Abs.TrimEnd('\\') + "\\*"), FindExInfoBasic, out fd, FindExSearchNameMatch, IntPtr.Zero, FIND_FIRST_EX_LARGE_FETCH);
            if (h == INVALID) { node.E++; continue; }
            try
            {
                do
                {
                    string name = fd.cFileName;
                    if (name == "." || name == "..") continue;
                    if (++entries % 256 == 0)
                    {
                        long t = sw.ElapsedMilliseconds;
                        if (t > deadlineMs) { stopped = true; node.I = true; break; }
                        if (t - lastRest >= workMs) { Thread.Sleep((int)restMs); lastRest = sw.ElapsedMilliseconds; }
                    }
                    long m = Ms(fd.ftLastWriteLow, fd.ftLastWriteHigh);
                    if ((fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) { node.L++; continue; }
                    if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0)
                    {
                        string rel = dir.Rel.Length > 0 ? dir.Rel + "/" + name : name;
                        if (skip.Contains(name)) { secret++; continue; }
                        int depth = dir.Depth + 1;
                        if (shallow && depth == maxDepth) { nodes.Add(new Node { P = rel, M = m, U = true }); continue; }
                        int into = dir.Node;
                        if (depth <= maxDepth) { nodes.Add(new Node { P = rel, M = m }); into = nodes.Count - 1; }
                        else { node.D++; if (m > node.M) node.M = m; }
                        stack.Push(new Dir { Abs = dir.Abs.TrimEnd('\\') + "\\" + name, Rel = rel, Node = into, Depth = depth });
                        continue;
                    }
                    node.B += ((long)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
                    node.F++;
                    if (m > node.M) node.M = m;
                } while (FindNextFileW(h, out fd));
            }
            finally { FindClose(h); }
        }
        foreach (Dir left in stack) nodes[left.Node].I = true;

        var sb = new StringBuilder(1 << 12);
        sb.Append("{\"root\":"); Esc(sb, given);
        sb.Append(",\"sizeKind\":\"apparent\",\"maxDepth\":").Append(maxDepth);
        sb.Append(",\"complete\":").Append(error == null && !stopped && stack.Count == 0 ? "true" : "false");
        sb.Append(",\"entries\":").Append(entries).Append(",\"ms\":").Append(sw.ElapsedMilliseconds - t0);
        sb.Append(",\"io\":"); Esc(sb, ioShown);
        if (error != null) { sb.Append(",\"error\":"); Esc(sb, error); }
        if (secret > 0) sb.Append(",\"secret\":").Append(secret);
        sb.Append(",\"nodes\":[");
        for (int k = 0; k < nodes.Count; k++)
        {
            Node n = nodes[k];
            if (k > 0) sb.Append(',');
            sb.Append("{\"p\":"); Esc(sb, n.P);
            sb.Append(",\"b\":").Append(n.B).Append(",\"f\":").Append(n.F).Append(",\"d\":").Append(n.D).Append(",\"m\":").Append(n.M);
            if (n.L > 0) sb.Append(",\"l\":").Append(n.L);
            if (n.E > 0) sb.Append(",\"e\":").Append(n.E);
            if (n.I) sb.Append(",\"i\":1");
            if (n.U) sb.Append(",\"u\":1");
            sb.Append('}');
        }
        sb.Append("]}\n");
        return sb.ToString();
    }

    static int Main(string[] args)
    {
        string io = "verylow";
        int maxDepth = 3; long budgetMs = 15 * 60000;
        bool shallow = false, fromStdin = false;
        string root = null;
        for (int k = 0; k < args.Length; k++)
        {
            string a = args[k];
            if (a == "--max-depth") maxDepth = int.Parse(args[++k], CultureInfo.InvariantCulture);
            else if (a == "--budget-ms") budgetMs = long.Parse(args[++k], CultureInfo.InvariantCulture);
            else if (a == "--work-ms") workMs = long.Parse(args[++k], CultureInfo.InvariantCulture);
            else if (a == "--rest-ms") restMs = long.Parse(args[++k], CultureInfo.InvariantCulture);
            else if (a == "--skip") skip.Add(args[++k]);
            else if (a == "--io") io = args[++k];
            else if (a == "--shallow") shallow = true;
            else if (a == "--stdin") fromStdin = true;
            else root = a;
        }
        if (root == null && !fromStdin) { Console.Error.WriteLine("usage: ffdiskusage [--max-depth N] [--budget-ms N] [--work-ms N] [--rest-ms N] [--skip NAME]... [--io verylow|low|normal] [--shallow] ROOT | --stdin"); return 2; }
        // Idle CPU always. I/O: verylow (the default) is background mode (PROCESS_MODE_BACKGROUND_BEGIN: very low I/O and
        // memory priority); low lowers only the I/O priority one step (ProcessIoPriority 1); normal leaves I/O as it is.
        // Measured on LothDesktop's V: under full load (all 16 cores busy, disk queue 4-200), 2026-12-04, 30-45 s legs on
        // cache/slots alternated: verylow walked 29k-72k entries a leg, low 5k-10k, normal with below-normal CPU 20k.
        // Background mode is both the gentlest and the fastest here, so it is the default. Failing any of it is not
        // fatal: the duty cycle still holds the walk down.
        SetPriorityClass(GetCurrentProcess(), IDLE_PRIORITY_CLASS);
        bool lowered = false;
        if (io == "verylow") lowered = SetPriorityClass(GetCurrentProcess(), PROCESS_MODE_BACKGROUND_BEGIN);
        else if (io == "low") { int prio = 1; lowered = NtSetInformationProcess(GetCurrentProcess(), ProcessIoPriority, ref prio, 4) == 0; }
        ioShown = lowered ? io : "normal";

        var sw = Stopwatch.StartNew();
        var stdout = Console.OpenStandardOutput();
        var utf8 = new UTF8Encoding(false);
        Action<string> write = line => { var bytes = utf8.GetBytes(line); stdout.Write(bytes, 0, bytes.Length); stdout.Flush(); };
        if (!fromStdin) { write(Walk(root, maxDepth, shallow, sw, budgetMs)); return 0; }
        string input = new StreamReader(Console.OpenStandardInput(), utf8).ReadToEnd();
        foreach (string line in input.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
        {
            if (sw.ElapsedMilliseconds >= budgetMs) break;
            // One folder that throws (a path too long, attributes unreadable) gets an error line, and the pass goes on.
            string result;
            try { result = Walk(line, 0, false, sw, budgetMs); }
            catch (Exception e)
            {
                var sb = new StringBuilder();
                sb.Append("{\"root\":"); Esc(sb, line);
                sb.Append(",\"sizeKind\":\"apparent\",\"maxDepth\":0,\"complete\":false,\"entries\":0,\"ms\":0,\"error\":"); Esc(sb, e.GetType().Name + ": " + e.Message);
                sb.Append(",\"nodes\":[]}\n");
                result = sb.ToString();
            }
            write(result);
        }
        return 0;
    }
}

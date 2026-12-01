// The worker read log's Windows helper (w6599, machine/readLog.ts; lothsahn: "Keep today's fence and add read logging only"):
// a real-time ETW session on Windows' own Kernel-Process and Kernel-File providers. It follows the processes the daemon's agent
// hosts start, and says which files those processes open outside the allowed folders: the path and the opening program,
// nothing else (never a file's contents). It blocks nothing and changes no file, label or ACL.
//
//   ffreadlog.exe <session name>          run: stdin and stdout below
//   ffreadlog.exe <session name> stop     stop a session of that name a helper before this one left behind, then exit
//
// stdin: "allow <folder>" (one per line, before or after "roots": a path at or under it is not reported), "exact <path>" (that
// path alone, such as a drive's root), "work <folder>", "roots <pid>:<started ms>..." (the agent hosts now, each with the start
// time its host record gives: the whole set each time; their descendants are followed, the hosts' own opens are not reported).
// "--selftest" instead of a session name runs the pid rules against a made-up process table. EOF (the
// daemon is gone) stops the session and ends the helper.
// stdout, one JSON object a line: {"event":"ready"}, {"event":"error","why":"..."} (then it exits 1),
// {"event":"read","root":R,"rootAt":MS,"session":"S","pid":P,"image":"C:\\...\\x.exe","path":"C:\\..."} (each root, program and path once an
// hour, at most MAX_PER_MINUTE a minute; "session" only for a worker's orphan, root 0, whose environment names it, w7351), each minute
// {"event":"over","root":R,"rootAt":MS,"session":"S","image":"...","dir":"C:\\...","n":N,"sample":"C:\\..."} for the reads past that cap, one
// line per root, program and folder (at most OVER_KEYS a minute, w7351), {"event":"root-refused","root":"R","why":"..."} (once an hour) and
// each minute {"event":"stat","fileEvents":N,"procEvents":N,"tracked":N,"reported":N,"counted":N,"dropped":N,"overflow":N,"lost":N}
// (counted: reads in the minute's over lines; dropped: reads past OVER_KEYS folders; overflow: events dropped because one gone or
// pending process already held MAX_WAITING waiting).
//
// Starting a session needs an elevated Administrators token or Performance Log Users, never a Low worker. Enabling the kernel
// providers also passes each provider's own access list, which the daemon's unelevated token (its logon task runs at
// LeastPrivilege) failed on LothDesktop (w6989: StartTrace succeeded, EnableTraceEx2 access denied). 64-bit only.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class FfReadLog
{
    const uint WNODE_FLAG_TRACED_GUID = 0x00020000;
    const uint EVENT_TRACE_REAL_TIME_MODE = 0x00000100;
    const uint PROCESS_TRACE_MODE_REAL_TIME = 0x00000100;
    const uint PROCESS_TRACE_MODE_EVENT_RECORD = 0x10000000;
    const uint EVENT_TRACE_CONTROL_QUERY = 0;
    const uint EVENT_TRACE_CONTROL_STOP = 1;
    const uint EVENT_CONTROL_CODE_ENABLE_PROVIDER = 1;
    const uint ERROR_ALREADY_EXISTS = 183;
    const ulong INVALID_TRACE = 0xFFFFFFFFFFFFFFFF;
    const int MAX_PER_MINUTE = 600;
    const int MAX_WAITING = 64; // events one gone process may hold waiting for its stop
    const int SEEN_CAP = 200000;

    static readonly Guid KernelProcess = new Guid("22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716");
    static readonly Guid KernelFile = new Guid("edd08927-9cc4-4e65-b970-c2560fb5c289");

    [StructLayout(LayoutKind.Sequential)]
    struct Properties
    {
        public uint WnodeBufferSize; public uint WnodeProviderId; public ulong WnodeHistoricalContext; public long WnodeTimeStamp;
        public Guid WnodeGuid; public uint WnodeClientContext; public uint WnodeFlags;
        public uint BufferSize, MinimumBuffers, MaximumBuffers, MaximumFileSize, LogFileMode, FlushTimer, EnableFlags;
        public int AgeLimit;
        public uint NumberOfBuffers, FreeBuffers, EventsLost, BuffersWritten, LogBuffersLost, RealTimeBuffersLost;
        public IntPtr LoggerThreadId; public uint LogFileNameOffset, LoggerNameOffset;
    }

    delegate void RecordCallback(IntPtr record);

    // EVENT_TRACE_LOGFILEW on x64: EVENT_TRACE is 88 bytes and TRACE_LOGFILE_HEADER 280, so the callback sits at 424 (448 in all).
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Logfile
    {
        [MarshalAs(UnmanagedType.LPWStr)] public string LogFileName;
        [MarshalAs(UnmanagedType.LPWStr)] public string LoggerName;
        public long CurrentTime; public uint BuffersRead; public uint ProcessTraceMode;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 88)] public byte[] CurrentEvent;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 280)] public byte[] LogfileHeader;
        public IntPtr BufferCallback; public uint BufferSize, Filled, EventsLost;
        public RecordCallback EventRecordCallback;
        public uint IsKernelTrace; public IntPtr Context;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PropertyDescriptor { public IntPtr PropertyName; public uint ArrayIndex; public uint Reserved; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessEntry
    {
        public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID;
        public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern uint StartTraceW(out ulong handle, string name, IntPtr props);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern uint ControlTraceW(ulong handle, string name, IntPtr props, uint code);
    [DllImport("advapi32.dll")] static extern uint EnableTraceEx2(ulong handle, ref Guid provider, uint code, byte level, ulong any, ulong all, uint timeout, IntPtr parameters);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern ulong OpenTraceW(ref Logfile logfile);
    [DllImport("advapi32.dll")] static extern uint ProcessTrace(ulong[] handles, uint count, IntPtr start, IntPtr end);
    [DllImport("advapi32.dll")] static extern uint CloseTrace(ulong handle);
    [DllImport("tdh.dll")] static extern uint TdhGetPropertySize(IntPtr record, uint contexts, IntPtr context, uint count, ref PropertyDescriptor desc, out uint size);
    [DllImport("tdh.dll")] static extern uint TdhGetProperty(IntPtr record, uint contexts, IntPtr context, uint count, ref PropertyDescriptor desc, uint size, IntPtr buffer);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern uint QueryDosDeviceW(string device, StringBuilder target, int max);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snap, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snap, ref ProcessEntry entry);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr proc, uint flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token);
    [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int len, out int ret);
    [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint n);

    // A followed process, known by its pid AND its creation time (w6723, w6728): Windows hands a dead process's pid out again,
    // and a process keeps naming its dead parent's pid, so a pid alone never says whose a process is.
    sealed class Entry
    {
        public uint Root;    // its agent host's pid (a root's own entry: itself), or 0 for a worker's orphan
        public long RootAt;  // the start time (Unix ms) the daemon gave with that root, so the daemon names the right session
        public long Start;   // its creation time (FILETIME ticks), never 0: a process whose start cannot be read is not followed
        public string Image;
        // The span of the session's clock (event timestamps) in which an event with its pid is its own: From its start event (or
        // the moment it was found running), to Exit, its stop event's timestamp (0 until its own stop is seen).
        public long From, Exit;
        // events seen after its process had gone but before its stop: each runs only if stamped before that stop (w6599 CI: the
        // session delivers about a second late, so a short tool has always gone by the time its opens are handled)
        public readonly List<Waiter> Waiting = new List<Waiter>();
        // w6599 CI: a child whose start waits for its parent's own stop (the parent had gone when the start was handled) is held
        // from its start event on, pending, so its own opens, children and stop, handled before the parent's stop, wait with it;
        // its parent's verdict confirms it (they run, if its own) or drops it (and they never run)
        public bool Pending;
        public bool Swept;   // the minute check found it gone once already
        // w7351: a worker's orphan's FF_SESSION_ID (and its descendants'), so its reads name their session though no host does
        public string Session;
    }

    // an event that waits: Run once it is found to be its process's own, Drop (may be null) once it is found not to be
    sealed class Waiter
    {
        public long Ts;
        public Action Run, Drop;
    }

    static readonly object Gate = new object();
    static readonly object OutGate = new object();
    static readonly Dictionary<uint, Entry> Tracked = new Dictionary<uint, Entry>();
    static readonly HashSet<uint> Roots = new HashSet<uint>();
    static readonly List<string> Allow = new List<string>();
    static readonly HashSet<string> AllowExact = new HashSet<string>();
    static readonly HashSet<string> Seen = new HashSet<string>();
    // the work folder (`work <folder>`): an orphaned Low process running a program from it is a worker's
    static string Work = "";
    // Low processes found to be no worker's (a person's browser, chat or game launcher), by pid and creation time, so their
    // memory is not read again; a later process given the pid is looked at afresh
    static readonly Dictionary<uint, long> NotWorker = new Dictionary<uint, long>();
    static readonly HashSet<string> RefusedRoots = new HashSet<string>();
    // the account whose processes alone may be roots (--owner, the elevated server's child); null: any (the daemon's own child,
    // which as the daemon's account sees only what that account may open anyway)
    static string OwnerSid;
    static List<KeyValuePair<string, string>> devices = new List<KeyValuePair<string, string>>();
    static long fileEvents, procEvents, reported, counted, dropped, overflow;
    static int thisMinute;
    // w7351: reads past the minute's cap, counted by root, program and folder (one sample path each) and said at the minute,
    // so a flood (BEAST: 57,976 in ten minutes) is in the log as counts rather than lost; past OVER_KEYS folders, only counted
    sealed class Over { public uint Root; public long RootAt; public string Session, Image, Dir, Sample; public int N; }
    static readonly Dictionary<string, Over> Overs = new Dictionary<string, Over>();
    const int OVER_KEYS = 300;
    static bool exiting; // w7351: its stdin ended, so the session it stops next is its own end, not trouble
    static RecordCallback keep; // the delegate ProcessTrace calls, kept from the collector
    static readonly IntPtr NameFileName = Marshal.StringToHGlobalUni("FileName");
    static readonly IntPtr NameProcessId = Marshal.StringToHGlobalUni("ProcessID");
    static readonly IntPtr NameParentId = Marshal.StringToHGlobalUni("ParentProcessID");
    static readonly IntPtr NameCreateTime = Marshal.StringToHGlobalUni("CreateTime");
    static readonly IntPtr NameImage = Marshal.StringToHGlobalUni("ImageName");

    // What the helper asks Windows, as functions the self-test (--selftest) replaces with a made-up process table.
    static Func<uint, long> StartOfFn = StartOf;
    static Func<uint, bool> IsLowFn = IsLow;
    static Func<uint, string> ImageOfFn = ImageOf;
    static Func<uint, string, bool> IsWorkersFn = IsWorkers;
    static Func<uint, string> SessionOfFn = SessionOf;
    static Func<uint, string> OwnerOfFn = OwnerOf;
    static Func<List<KeyValuePair<uint, uint>>> SnapshotFn = Snapshot;
    static Func<long> LostFn = () => 0;
    // the session's clock now: ProcessTrace gives event timestamps as system time (FILETIME ticks), no RAW_TIMESTAMP asked
    static Func<long> NowFn = () => DateTime.UtcNow.ToFileTimeUtc();
    // the self-test's hook between a process's last check outside the lock and its insert (a stop event handled meanwhile)
    static Action<uint> GapFn;
    static List<string> Captured; // the self-test's stdout

    static int Main(string[] args)
    {
        if (args.Length < 1) { Say("{\"event\":\"error\",\"why\":\"usage: ffreadlog <session name> [stop | --owner <SID>] | --selftest | --serve <session name> <SID> | --client <session name>\"}"); return 1; }
        if (args[0] == "--selftest") return SelfTest();
        if (args[0] == "--serve") return Serve(args);
        if (args[0] == "--client") return Client(args);
        string name = args[0];
        if (args.Length > 1 && args[1] == "stop") { Stop(name); return 0; }
        // the elevated server's child (w6599 L2): roots only of the daemon's own account, so its client watches no one else's
        if (args.Length > 2 && args[1] == "--owner")
        {
            if (!IsSid(args[2])) { Say("{\"event\":\"error\",\"why\":\"--owner takes a SID\"}"); return 1; }
            OwnerSid = args[2];
        }
        if (IntPtr.Size != 8) { Say("{\"event\":\"error\",\"why\":\"64-bit only\"}"); return 1; }
        Devices();

        ulong session;
        IntPtr props = NewProperties(name);
        uint rc = StartTraceW(out session, name, props);
        if (rc == ERROR_ALREADY_EXISTS)
        {
            // a helper before this one died and left its session: stopped, then started again
            Stop(name);
            Marshal.FreeHGlobal(props);
            props = NewProperties(name);
            rc = StartTraceW(out session, name, props);
        }
        if (rc != 0) { Say("{\"event\":\"error\",\"why\":\"StartTrace failed: " + Why(rc) + "\"}"); return 1; }
        Guid kp = KernelProcess, kf = KernelFile;
        // Kernel-Process WINEVENT_KEYWORD_PROCESS (0x10): process start and stop. Kernel-File KERNEL_FILE_KEYWORD_CREATE (0x80):
        // event 12, Create, with the path opened. Both at level 4 (Informational), as the providers' manifests give them.
        // The session started, so the account may control sessions; a refusal here is the provider's own access list
        // (TRACELOG_GUID_ENABLE on its GUID), which an unelevated token does not pass for the kernel providers (w6989:
        // LothDesktop, daemon at LeastPrivilege). Say which provider refused, not the group message StartTrace's refusal means.
        string which = "Microsoft-Windows-Kernel-Process";
        rc = EnableTraceEx2(session, ref kp, EVENT_CONTROL_CODE_ENABLE_PROVIDER, 4, 0x10, 0, 0, IntPtr.Zero);
        if (rc == 0) { which = "Microsoft-Windows-Kernel-File"; rc = EnableTraceEx2(session, ref kf, EVENT_CONTROL_CODE_ENABLE_PROVIDER, 4, 0x80, 0, 0, IntPtr.Zero); }
        if (rc != 0) { ControlTraceW(session, null, props, EVENT_TRACE_CONTROL_STOP); Say("{\"event\":\"error\",\"why\":\"EnableTraceEx2 failed for " + which + ": " + (rc == 5 ? "access denied (5): the session started, but this provider's access list refuses the daemon's token (unelevated)" : rc == 4201 ? "4201, ERROR_WMI_INSTANCE_NOT_FOUND: the session was gone before its providers were enabled (stopped by name meanwhile, as an exiting helper's stop does)" : rc == 1450 ? "1450, ERROR_NO_SYSTEM_RESOURCES: this provider is enabled in as many sessions as Windows allows one (8), by the elevated helper's other relays (one per daemon) or other tools" : rc.ToString()) + "\"}"); return 1; }

        // the session's lost events and buffers so far, for the minute's stat line
        IntPtr query = NewProperties(name);
        object queryGate = new object();
        LostFn = () =>
        {
            lock (queryGate)
            {
                if (ControlTraceW(session, null, query, EVENT_TRACE_CONTROL_QUERY) != 0) return -1;
                Properties q = (Properties)Marshal.PtrToStructure(query, typeof(Properties));
                return (long)q.EventsLost + q.RealTimeBuffersLost;
            }
        };

        keep = OnRecord;
        Logfile lf = new Logfile { LoggerName = name, ProcessTraceMode = PROCESS_TRACE_MODE_REAL_TIME | PROCESS_TRACE_MODE_EVENT_RECORD, CurrentEvent = new byte[88], LogfileHeader = new byte[280], EventRecordCallback = keep };
        ulong trace = OpenTraceW(ref lf);
        if (trace == INVALID_TRACE) { int e = Marshal.GetLastWin32Error(); ControlTraceW(session, null, props, EVENT_TRACE_CONTROL_STOP); Say("{\"event\":\"error\",\"why\":\"OpenTrace failed: " + e + "\"}"); return 1; }
        // w7351: a session stopped under it (by name: before w7351 every child of the elevated helper had the one name, so an
        // exiting child stopped the next one's session, and BEAST's helper ran a child with no session at all) ends the helper
        // loudly, so its daemon tries again, rather than running on blind
        Thread collector = new Thread(() =>
        {
            uint end = ProcessTrace(new[] { trace }, 1, IntPtr.Zero, IntPtr.Zero);
            if (Volatile.Read(ref exiting)) return;
            Say("{\"event\":\"error\",\"why\":\"its ETW session " + Esc(name) + " ended under it (ProcessTrace returned " + end + "): stopped by name from outside\"}");
            Environment.Exit(1);
        }) { IsBackground = true };
        collector.Start();
        Say("{\"event\":\"ready\"}");

        long lostBefore = 0;
        Timer minute = new Timer(_ =>
        {
            long lost = Math.Max(0, LostFn());
            // w6728: every minute, each followed pid is checked against its process (one OpenProcess each), so an entry whose
            // stop event ETW lost is gone within a minute, before its pid can be taken for a person's process for long
            DropStale();
            int tracked;
            lock (Gate) tracked = Tracked.Count;
            NewMinute();
            Say("{\"event\":\"stat\",\"fileEvents\":" + Interlocked.Exchange(ref fileEvents, 0) + ",\"procEvents\":" + Interlocked.Exchange(ref procEvents, 0) + ",\"tracked\":" + tracked + ",\"reported\":" + Interlocked.Exchange(ref reported, 0) + ",\"counted\":" + Interlocked.Exchange(ref counted, 0) + ",\"dropped\":" + Interlocked.Exchange(ref dropped, 0) + ",\"overflow\":" + Interlocked.Exchange(ref overflow, 0) + ",\"lost\":" + (lost - lostBefore) + "}");
            lostBefore = lost;
        }, null, 60000, 60000);
        // what was reported is reported again an hour later, so a long run still shows its reads
        Timer hourly = new Timer(_ => { lock (Gate) { Seen.Clear(); NotWorker.Clear(); RefusedRoots.Clear(); } Devices(); }, null, 3600000, 3600000);

        string line;
        while ((line = Console.In.ReadLine()) != null) Command(line);
        Volatile.Write(ref exiting, true);
        minute.Dispose();
        hourly.Dispose();
        ControlTraceW(session, null, props, EVENT_TRACE_CONTROL_STOP);
        CloseTrace(trace);
        return 0;
    }

    static void Command(string line)
    {
        line = line.Trim();
        if (line.StartsWith("allow "))
        {
            string p = Norm(line.Substring(6).Trim());
            if (p.Length > 0) lock (Gate) Allow.Add(p.TrimEnd('\\'));
        }
        else if (line.StartsWith("work "))
        {
            string p = Norm(line.Substring(5).Trim()).TrimEnd('\\');
            lock (Gate) Work = p;
        }
        else if (line.StartsWith("exact "))
        {
            string p = Norm(line.Substring(6).Trim());
            if (p.Length > 0) lock (Gate) AllowExact.Add(p);
        }
        else if (line.StartsWith("roots")) SetRoots(line.Substring(5));
    }

    static IntPtr NewProperties(string name)
    {
        int size = Marshal.SizeOf(typeof(Properties));
        int total = size + (name.Length + 1) * 2 + 2;
        IntPtr p = Marshal.AllocHGlobal(total);
        for (int i = 0; i < total; i++) Marshal.WriteByte(p, i, 0);
        Properties v = new Properties
        {
            WnodeBufferSize = (uint)total, WnodeClientContext = 1, WnodeFlags = WNODE_FLAG_TRACED_GUID,
            // 64 KB buffers, 8 to 64 of them (at most 4 MB of the kernel's memory), flushed each second
            BufferSize = 64, MinimumBuffers = 8, MaximumBuffers = 64, LogFileMode = EVENT_TRACE_REAL_TIME_MODE, FlushTimer = 1,
            LoggerNameOffset = (uint)size,
        };
        Marshal.StructureToPtr(v, p, false);
        return p;
    }

    static void Stop(string name)
    {
        IntPtr p = NewProperties(name);
        ControlTraceW(0, name, p, EVENT_TRACE_CONTROL_STOP);
        Marshal.FreeHGlobal(p);
    }

    static string Why(uint rc)
    {
        return rc == 5 ? "access denied (5): the daemon's token may not control trace sessions (neither elevated Administrators nor Performance Log Users)" : rc == 1450 ? "1450, ERROR_NO_SYSTEM_RESOURCES: Windows runs as many trace sessions as it allows already" : rc.ToString();
    }

    // EVENT_RECORD: EVENT_HEADER (80 bytes: ProcessId at 12, TimeStamp at 16, ProviderId at 24, EventDescriptor.Id at 40), then
    // UserData at 96.
    // FFREADLOG_TRACE=<text>: each decision about a followed pid, and opens by other pids of paths containing <text>, as trace
    // lines (the real-ETW CI test's evidence when it sees nothing). The daemon starts the helper without it, whatever its own
    // environment holds (review w6750: it logs paths a person's processes open); only ReadLogDeps.trace, set by the test, passes it.
    static readonly string TraceFilter = Environment.GetEnvironmentVariable("FFREADLOG_TRACE");
    static void Tr(string s) { if (!string.IsNullOrEmpty(TraceFilter)) Say("{\"event\":\"trace\",\"msg\":\"" + Esc(s) + "\"}"); }

    static void OnRecord(IntPtr rec)
    {
        try
        {
            uint pid = (uint)Marshal.ReadInt32(rec, 12);
            long ts = Marshal.ReadInt64(rec, 16);
            int id = (ushort)Marshal.ReadInt16(rec, 40);
            byte[] g = new byte[16];
            Marshal.Copy(rec + 24, g, 0, 16);
            Guid provider = new Guid(g);
            if (provider == KernelFile)
            {
                if (id != 12) return;
                Interlocked.Increment(ref fileEvents);
                lock (Gate)
                {
                    Entry e;
                    if (!Tracked.TryGetValue(pid, out e) || e.Root == pid)
                    {
                        if (!string.IsNullOrEmpty(TraceFilter) && e == null) { string p = Text(rec, NameFileName); if (p != null && p.Contains(TraceFilter)) Tr("open by unfollowed pid " + pid + " ts " + ts + ": " + p); }
                        return;
                    }
                }
                string path = Dos(Text(rec, NameFileName));
                if (path != null) OnOpen(pid, path, ts);
            }
            else if (provider == KernelProcess)
            {
                Interlocked.Increment(ref procEvents);
                if (id == 1)
                {
                    uint parent = Number(rec, NameParentId);
                    lock (Gate) if (!Tracked.ContainsKey(parent)) return;
                    Tr("start of " + Number(rec, NameProcessId) + " by " + parent + " created " + Long(rec, NameCreateTime) + " ts " + ts);
                    OnStart(Number(rec, NameProcessId), parent, Long(rec, NameCreateTime), Dos(Text(rec, NameImage)) ?? Text(rec, NameImage) ?? "", ts);
                }
                else if (id == 2)
                {
                    uint gone = Number(rec, NameProcessId);
                    lock (Gate) if (!Tracked.ContainsKey(gone)) return;
                    Tr("stop of " + gone + " created " + Long(rec, NameCreateTime) + " ts " + ts);
                    OnStop(gone, Long(rec, NameCreateTime), ts);
                }
            }
        }
        catch
        {
            // one event the helper cannot read is skipped, never the session
        }
    }

    // Run act for an event of pid stamped ts only if that event is e's own (w6723, w6728, w6734: Windows hands a dead process's
    // pid out again, ETW may lose a stop event, count a loss late, or deliver its per-CPU buffers out of order). Its own means
    // stamped within e's span: after From, and before Exit once e's own stop is seen. Before that stop, a running process that
    // started when e says holds the pid now, so the event is e's. A pid with no running process (or another one) is never
    // trusted on its own: the event waits for e's stop and runs only if stamped before it; with no such stop (lost, or the pid's
    // later holder's stop came instead) it never runs.
    static void When(uint pid, Entry e, long ts, Action act, Action drop = null)
    {
        bool live = StartOfFn(pid) == e.Start;
        Tr("when pid " + pid + " ts " + ts + " from " + e.From + " exit " + e.Exit + " start " + e.Start + " live " + live + " pending " + e.Pending + " waiting " + e.Waiting.Count);
        bool run = false;
        lock (Gate)
        {
            if (ts < e.From) { }
            else if (e.Exit != 0 && ts > e.Exit) { }
            else if (e.Pending || (e.Exit == 0 && !live))
            {
                // a pending entry's events wait for its parent's verdict, a gone process's for its own stop
                Entry t;
                if (Tracked.TryGetValue(pid, out t) && t == e)
                {
                    if (e.Waiting.Count < MAX_WAITING)
                    {
                        e.Waiting.Add(new Waiter { Ts = ts, Run = act, Drop = drop });
                        return;
                    }
                    // counted in the minute's stat line (review w6750): a read lost here is not silent
                    Interlocked.Increment(ref overflow);
                }
            }
            else run = true;
        }
        if (run) act();
        else if (drop != null) drop();
    }

    // what waited on an entry found not to be its process's own: each told so (a pending child it started is dropped too)
    static void DropAll(List<Waiter> ws)
    {
        foreach (Waiter w in ws) if (w.Drop != null) w.Drop();
    }

    // A followed process started a child: followed too, if its start event is its parent's own (When) and the child started at
    // or after the parent. w6734 B4: the child's creation time comes from the event only; the live process on its pid may be a
    // later holder's, so a start event without one is not followed. The child is held pending from the start event on (w6599
    // CI): when the parent has gone before its child's start is handled, the child's own opens and stop come in before the
    // parent's stop says whether the start was the parent's, and they must wait on the child rather than be lost.
    static void OnStart(uint child, uint parent, long created, string image, long ts)
    {
        Entry p;
        lock (Gate) if (!Tracked.TryGetValue(parent, out p)) return;
        if (created == 0 || created < p.Start) return;
        if (!Owned(child, true)) return;
        Entry c = new Entry { Root = p.Root, RootAt = p.RootAt, Session = p.Session, Start = created, Image = image, From = ts, Pending = true };
        // a start handled late does not replace a later holder of the child's pid
        lock (Gate) { Entry old; if (Tracked.TryGetValue(child, out old) && old.From > ts) return; Tracked[child] = c; }
        When(parent, p, ts, () => Confirm(child, c), () => Reject(child, c));
    }

    // a pending child's start was its parent's own: it is followed, and what waited on it is judged again as its own events
    static void Confirm(uint child, Entry c)
    {
        List<Waiter> ws;
        lock (Gate)
        {
            c.Pending = false;
            ws = new List<Waiter>(c.Waiting);
            c.Waiting.Clear();
        }
        Tr("confirm " + child + " start " + c.Start + " exit " + c.Exit + " waited " + ws.Count);
        foreach (Waiter w in ws) When(child, c, w.Ts, w.Run, w.Drop);
    }

    // a pending child's start was not its parent's own (a later holder of the parent's pid): it is not followed, nor is
    // anything it started
    static void Reject(uint child, Entry c)
    {
        List<Waiter> ws;
        lock (Gate)
        {
            Entry t;
            if (Tracked.TryGetValue(child, out t) && t == c) Tracked.Remove(child);
            ws = new List<Waiter>(c.Waiting);
            c.Waiting.Clear();
        }
        Tr("reject " + child + " start " + c.Start);
        DropAll(ws);
    }

    // A followed pid's stop. Its creation time says whose: the followed process's own stop closes its span, and the events that
    // waited run if stamped before it; a stop of another process on the pid (its stop lost, the pid given out again) drops the
    // entry and what waited. A root that exits is dropped from the roots at once, and is taken back only for a process that
    // started when its host did.
    static void OnStop(uint gone, long created, long ts)
    {
        List<Waiter> run = new List<Waiter>();
        List<Waiter> drop = new List<Waiter>();
        lock (Gate)
        {
            Entry e;
            Roots.Remove(gone);
            if (!Tracked.TryGetValue(gone, out e)) return;
            Tr("stop: entry start " + e.Start + " from " + e.From + " pending " + e.Pending + " waiting " + e.Waiting.Count);
            if (created == 0 || created != e.Start || ts < e.From)
            {
                Tracked.Remove(gone);
                drop.AddRange(e.Waiting);
                e.Waiting.Clear();
            }
            else
            {
                e.Exit = ts;
                foreach (Waiter w in e.Waiting) (w.Ts <= ts ? run : drop).Add(w);
                e.Waiting.Clear();
                // a pending entry keeps its events stamped before its stop for its parent's verdict (Confirm runs them)
                if (e.Pending) { e.Waiting.AddRange(run); run.Clear(); }
            }
        }
        DropAll(drop);
        foreach (Waiter w in run) w.Run();
    }

    static void OnOpen(uint pid, string path, long ts)
    {
        string norm = Norm(path);
        Entry e;
        string key;
        lock (Gate)
        {
            if (!Tracked.TryGetValue(pid, out e) || e.Root == pid) return;
            if (AllowExact.Contains(norm) || AllowExact.Contains(norm.TrimEnd('\\'))) return;
            foreach (string a in Allow)
                if (norm == a || (norm.Length > a.Length && norm.StartsWith(a) && norm[a.Length] == '\\')) return;
            key = e.Root + "|" + e.Image + "|" + norm;
            if (Seen.Contains(key)) return;
        }
        // checked to be its process's own before anything is said (w6728): at most a few hundred opens a minute get this far
        When(pid, e, ts, () =>
        {
            lock (Gate)
            {
                if (Seen.Contains(key)) return;
                if (Seen.Count >= SEEN_CAP) Seen.Clear();
                Seen.Add(key);
                if (thisMinute >= MAX_PER_MINUTE) { CountOver(e, path); return; }
                thisMinute++;
            }
            Interlocked.Increment(ref reported);
            Say("{\"event\":\"read\",\"root\":" + e.Root + ",\"rootAt\":" + e.RootAt + SessionField(e.Session) + ",\"pid\":" + pid + ",\"image\":\"" + Esc(e.Image) + "\",\"path\":\"" + Esc(path) + "\"}");
        });
    }

    // FILETIME ticks to Unix milliseconds.
    static long UnixMs(long filetime) { return (filetime - 116444736000000000L) / 10000; }

    // `roots <pid>:<started ms> ...`: the agent hosts now, each with the time its host record says it started (w6728 N1). A pid
    // is taken as a host only when its process started within the daemon's own window of that time (machine/hostWatch.ts
    // sameHost: 90 s before to 5 s after), so a host that died, its pid since given to a person's program, is never named. A
    // root the daemon no longer names is dropped; its descendants stay followed (workers' orphans are what the log is for, and
    // each is checked by its own creation time), until they exit.
    static void SetRoots(string list)
    {
        Dictionary<uint, long> now = new Dictionary<uint, long>();
        foreach (string s in list.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries))
        {
            string[] kv = s.Split(':');
            uint pid; long at;
            if (kv.Length == 2 && uint.TryParse(kv[0], out pid) && long.TryParse(kv[1], out at)) now[pid] = at;
            else if (RefusedRoots.Add(s)) Say("{\"event\":\"root-refused\",\"root\":\"" + Esc(s) + "\",\"why\":\"no start time given\"}");
        }
        List<uint> fresh = new List<uint>();
        Dictionary<uint, long> starts = new Dictionary<uint, long>();
        Dictionary<uint, long> given = new Dictionary<uint, long>();
        foreach (KeyValuePair<uint, long> r in now)
        {
            long st = StartOfFn(r.Key);
            long ms = UnixMs(st);
            bool when = st != 0 && ms <= r.Value + 5000 && ms >= r.Value - 90000;
            if (when && OwnerSid != null && OwnerOfFn(r.Key) != OwnerSid)
            {
                if (RefusedRoots.Add(r.Key + ":" + r.Value)) Say("{\"event\":\"root-refused\",\"root\":\"" + r.Key + "\",\"why\":\"its process runs as another account than the daemon's\"}");
            }
            else if (when) { starts[r.Key] = st; given[r.Key] = r.Value; }
            else if (RefusedRoots.Add(r.Key + ":" + r.Value)) Say("{\"event\":\"root-refused\",\"root\":\"" + r.Key + "\",\"why\":\"" + (st == 0 ? "no such process" : "its process started at another time than its host") + "\"}");
        }
        if (GapFn != null) foreach (uint r in starts.Keys) GapFn(r);
        lock (Gate)
        {
            foreach (uint r in new List<uint>(Roots))
            {
                Entry e;
                if (starts.ContainsKey(r) && Tracked.TryGetValue(r, out e) && e.Start == starts[r]) continue;
                Roots.Remove(r);
                if (Tracked.TryGetValue(r, out e) && e.Root == r) Tracked.Remove(r);
            }
            foreach (KeyValuePair<uint, long> r in starts)
            {
                // checked again under the lock (w6734 B2): a host whose stop was handled since its check above is not inserted,
                // where no stop event would ever remove it
                if (Roots.Contains(r.Key) || StartOfFn(r.Key) != r.Value) continue;
                Roots.Add(r.Key);
                Tracked[r.Key] = new Entry { Root = r.Key, RootAt = given[r.Key], Start = r.Value, Image = "", From = NowFn() };
                fresh.Add(r.Key);
                Tr("root " + r.Key + " start " + r.Value + " from " + Tracked[r.Key].From);
            }
        }
        if (fresh.Count > 0) Seed(fresh);
    }

    static List<KeyValuePair<uint, uint>> Snapshot()
    {
        List<KeyValuePair<uint, uint>> l = new List<KeyValuePair<uint, uint>>();
        IntPtr snap = CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
        if (snap == new IntPtr(-1)) return l;
        ProcessEntry e = new ProcessEntry { dwSize = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
        for (bool ok = Process32FirstW(snap, ref e); ok; ok = Process32NextW(snap, ref e))
            if (e.th32ProcessID != e.th32ParentProcessID) l.Add(new KeyValuePair<uint, uint>(e.th32ProcessID, e.th32ParentProcessID));
        CloseHandle(snap);
        return l;
    }

    // A root's descendants that already run when it is named (those it starts later come from Kernel-Process). Then each other
    // Low process that is a worker's (root 0, "a Low worker process"): a worker's tool whose shell exited has no living parent to
    // be found by, as after a daemon restart, when the hosts and their agents run on. Low alone is not a worker: a person's
    // Firefox, Slack, Discord, Spotify and Steam run Low processes too (w6715's review, on BEAST). So one counts only when its
    // environment carries FF_SESSION_ID (every process a worker starts inherits it; machine/leftovers.ts reads it the same way)
    // or it runs a program from the work folder (a Git Bash tool under <root>/tools shows no environment, w1575).
    static void Seed(List<uint> roots)
    {
        Dictionary<uint, List<uint>> children = new Dictionary<uint, List<uint>>();
        HashSet<uint> all = new HashSet<uint>();
        foreach (KeyValuePair<uint, uint> pc in SnapshotFn())
        {
            List<uint> l;
            if (!children.TryGetValue(pc.Value, out l)) children[pc.Value] = l = new List<uint>();
            l.Add(pc.Key);
            all.Add(pc.Key);
        }
        foreach (uint root in roots)
        {
            Queue<uint> q = new Queue<uint>();
            q.Enqueue(root);
            int guard = 0;
            while (q.Count > 0 && guard++ < 10000)
            {
                uint p = q.Dequeue();
                List<uint> l;
                Entry pe;
                if (!children.TryGetValue(p, out l)) continue;
                lock (Gate) if (!Tracked.TryGetValue(p, out pe)) continue;
                // the parent must still be the process followed: a child that names a pid whose holder changed is no child of it
                if (StartOfFn(p) != pe.Start) continue;
                foreach (uint c in l)
                {
                    // w6723: toolhelp keeps a dead parent's pid, and Windows hands that pid out again: a process that started
                    // before its named parent is an orphan of an earlier holder of the pid (a person's Slack, Discord or
                    // Firefox whose updater exited), never this root's
                    long cs = StartOfFn(c);
                    if (cs == 0 || cs < pe.Start) continue;
                    if (!Owned(c, false)) continue;
                    string image = ImageOfFn(c);
                    if (GapFn != null) GapFn(c);
                    lock (Gate)
                    {
                        // checked again under the lock (w6734 B2), as each insert below
                        if (Tracked.ContainsKey(c) || StartOfFn(c) != cs) continue;
                        Tracked[c] = new Entry { Root = pe.Root, RootAt = pe.RootAt, Session = pe.Session, Start = cs, Image = image, From = NowFn() };
                    }
                    q.Enqueue(c);
                }
            }
        }
        foreach (uint pid in all)
        {
            long ns;
            lock (Gate) if (Tracked.ContainsKey(pid)) continue;
            // w6728 N4: the creation time first, and again after the checks, so a pid given out again between them is not taken
            long s1 = StartOfFn(pid);
            if (s1 == 0) continue;
            lock (Gate) if (NotWorker.TryGetValue(pid, out ns) && ns == s1) continue;
            if (!IsLowFn(pid)) continue;
            string image = ImageOfFn(pid);
            // w7029 N1: an orphan of another account is never the daemon's worker, whatever `work` path its client sent
            bool worker = Owned(pid, false) && IsWorkersFn(pid, image);
            if (GapFn != null) GapFn(pid);
            if (!worker)
            {
                if (StartOfFn(pid) == s1) lock (Gate) NotWorker[pid] = s1;
                continue;
            }
            // w7351: whose worker, when its environment says (a tool run from the work folder may show none)
            string sess = SessionOfFn(pid);
            lock (Gate)
            {
                if (Tracked.ContainsKey(pid) || StartOfFn(pid) != s1) continue;
                Tracked[pid] = new Entry { Root = 0, Session = sess, Start = s1, Image = image, From = NowFn() };
            }
        }
    }

    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);

    // A running process's creation time (FILETIME ticks), or 0 when it is gone, has exited (a process another program still
    // holds a handle to opens after its exit) or cannot be opened.
    static long StartOf(uint pid)
    {
        IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (h == IntPtr.Zero) return 0;
        try
        {
            long c, x, k, u;
            uint code;
            if (!GetExitCodeProcess(h, out code) || code != 259) return 0; // STILL_ACTIVE
            return GetProcessTimes(h, out c, out x, out k, out u) ? c : 0;
        }
        finally { CloseHandle(h); }
    }

    // Each minute: a followed pid whose process is gone, or whose pid now names another process (a stop event ETW lost), is
    // dropped with what waited for its stop, at the second check that finds it so (its stop and late events may still be on
    // their way at the first).
    static void DropStale()
    {
        List<KeyValuePair<uint, Entry>> all;
        List<Waiter> gone = new List<Waiter>();
        lock (Gate) all = new List<KeyValuePair<uint, Entry>>(Tracked);
        foreach (KeyValuePair<uint, Entry> t in all)
        {
            if (t.Value.Exit == 0 && StartOfFn(t.Key) == t.Value.Start) continue;
            lock (Gate)
            {
                Entry e;
                if (!Tracked.TryGetValue(t.Key, out e) || e != t.Value) continue;
                if (!e.Swept) { e.Swept = true; continue; }
                Tracked.Remove(t.Key);
                Roots.Remove(t.Key);
                gone.AddRange(e.Waiting);
                e.Waiting.Clear();
            }
        }
        DropAll(gone);
    }

    static long Long(IntPtr rec, IntPtr name)
    {
        PropertyDescriptor d = new PropertyDescriptor { PropertyName = name, ArrayIndex = 0xFFFFFFFF };
        uint size;
        if (TdhGetPropertySize(rec, 0, IntPtr.Zero, 1, ref d, out size) != 0 || size < 8) return 0;
        IntPtr buf = Marshal.AllocHGlobal((int)size);
        try { return TdhGetProperty(rec, 0, IntPtr.Zero, 1, ref d, size, buf) == 0 ? Marshal.ReadInt64(buf) : 0; }
        finally { Marshal.FreeHGlobal(buf); }
    }

    // --selftest: the pid rules above against a made-up process table, with no ETW session (any account may run it; the Windows
    // CI job does, server/readLog.test.ts). Prints "selftest: N passed" or each failure, and exits 0 or 1.
    static int SelfTest()
    {
        Dictionary<uint, long> start = new Dictionary<uint, long>();   // pid -> creation time of its process now
        Dictionary<uint, uint> parent = new Dictionary<uint, uint>();  // pid -> the parent pid it names
        HashSet<uint> low = new HashSet<uint>();
        HashSet<uint> marked = new HashSet<uint>();                     // FF_SESSION_ID in its environment
        const long T = 133000000000000000L;                             // a FILETIME in 2022
        long clock = T;                                                 // the session's clock: entries found running start at it
        StartOfFn = p => { long s; return start.TryGetValue(p, out s) ? s : 0; };
        IsLowFn = p => low.Contains(p);
        ImageOfFn = p => "C:\\apps\\p" + p + ".exe";
        IsWorkersFn = (p, image) => marked.Contains(p);
        SessionOfFn = p => marked.Contains(p) ? "sess-" + p : null;
        SnapshotFn = () => { List<KeyValuePair<uint, uint>> l = new List<KeyValuePair<uint, uint>>(); foreach (KeyValuePair<uint, uint> x in parent) if (start.ContainsKey(x.Key)) l.Add(x); return l; };
        NowFn = () => clock;
        Func<long> tick = () => clock += 10;                            // the next event's timestamp
        Captured = new List<string>();
        Action<uint, uint, long> run = (p, par, s) => { start[p] = s; parent[p] = par; };
        Action<uint> exit = p => { start.Remove(p); };
        Func<long, long> ms = ft => UnixMs(ft);
        List<string> fails = new List<string>();
        int passed = 0;
        Action<bool, string> check = (ok, what) => { if (ok) passed++; else fails.Add(what); };
        Func<string, bool> said = s => Captured.Exists(l => l.Contains(s));
        Func<uint, bool> followed = p => Tracked.ContainsKey(p) && !Tracked[p].Pending;
        Command("allow c:\\ffw");
        Command("work c:\\ffw");

        // a host (100) and its worker child (200): the child's read outside the allowlist is reported, its read inside is not
        run(100, 4, T);
        run(200, 100, T + 10);
        Command("roots 100:" + ms(T));
        check(Tracked.ContainsKey(200), "a host's running child is followed at seed");
        OnOpen(200, "C:\\Users\\me\\a.txt", tick());
        OnOpen(200, "C:\\ffw\\x\\b.txt", tick());
        check(said("C:\\\\Users\\\\me\\\\a.txt") && !said("b.txt"), "a worker's read outside is reported, inside is not");
        check(said("\"root\":100,\"rootAt\":" + ms(T) + ","), "a read names its host by pid and start time");

        // B1: 200's stop event is lost, and Windows gives pid 200 to a person's app (started later, Low, no FF_SESSION_ID)
        exit(200);
        run(200, 4, T + 500);
        low.Add(200);
        OnOpen(200, "C:\\Users\\me\\secret.txt", tick());
        check(!said("secret.txt"), "a person's process holding a lost worker's pid is not reported");
        // and the app's child is not followed through the old entry either
        OnStart(201, 200, T + 600, "C:\\apps\\child.exe", tick());
        check(!followed(201), "a person's child, started under a reused pid, is not followed");
        // the app's own stop (another creation time) drops the stale entry and what waited for a stop
        exit(200);
        OnStop(200, T + 500, tick());
        check(!said("secret.txt") && !Tracked.ContainsKey(201) && !Tracked.ContainsKey(200), "a reused pid's stop drops the stale entry and vouches for nothing");
        // and the minute check drops a stale entry nobody touched, at its second look
        run(200, 4, T + 550);
        Tracked[200] = new Entry { Root = 100, Start = T + 10, Image = "x", From = clock };
        DropStale();
        check(Tracked.ContainsKey(200), "the minute check keeps a gone entry at its first look (its stop may be on its way)");
        DropStale();
        check(!Tracked.ContainsKey(200), "the minute check drops an entry whose pid holds another process");
        exit(200);

        // w6599 CI: a worker's short tool (210) opens a file and exits before the open is handled (the session delivers about a
        // second late); its own stop, stamped after the open, lets the open through
        run(210, 100, T + 650);
        OnStart(210, 100, T + 650, "C:\\Windows\\System32\\cmd.exe", tick());
        long open210 = tick();
        exit(210);
        OnOpen(210, "C:\\Users\\me\\short.txt", open210);
        check(!said("short.txt"), "an exited tool's open waits for its stop");
        OnStop(210, T + 650, tick());
        check(said("short.txt"), "an exited tool's open is reported at its own stop, stamped after it");
        // B3: the buffers out of order, the stop handled before a late open: an open stamped before the stop is the tool's...
        OnOpen(210, "C:\\Users\\me\\late.txt", open210);
        check(said("late.txt"), "B3: an open handled after its process's stop but stamped before it is reported");
        // ...and one stamped after it is the pid's next holder's
        OnOpen(210, "C:\\Users\\me\\next.txt", tick());
        check(!said("next.txt"), "B3: an open stamped after the followed process's stop is not reported");
        // w6736 G4: a person's open, stamped before a worker's tool took its pid, is handled after the tool's start (another
        // CPU's buffer): not the tool's
        long personOpen = tick();
        run(230, 100, T + 665);
        OnStart(230, 100, T + 665, "C:\\Windows\\System32\\cmd.exe", tick());
        OnOpen(230, "C:\\Users\\me\\person.txt", personOpen);
        check(Tracked.ContainsKey(230) && !said("person.txt"), "G4: an open stamped before the followed process's start is not reported");
        exit(230);
        // a tool (220) whose stop is late: the pid's next holder opens a file before the tool's own stop is handled
        run(220, 100, T + 660);
        OnStart(220, 100, T + 660, "C:\\Windows\\System32\\cmd.exe", tick());
        long stop220 = tick();
        exit(220);
        run(220, 4, T + 670);
        OnOpen(220, "C:\\Users\\me\\holder.txt", tick());
        OnStop(220, T + 660, stop220);
        check(!said("holder.txt"), "an open that waited, stamped after the tool's own stop, is not reported");
        exit(220);

        // w6734 B1': a worker's short tool (300) starts and exits, its stop lost; a person's launcher takes pid 300, opens a file,
        // starts the person's app and exits, and the launcher's stop comes in place of the tool's
        run(300, 100, T + 700);
        OnStart(300, 100, T + 700, "C:\\ffw\\tools\\git\\usr\\bin\\git.exe", tick());
        check(Tracked.ContainsKey(300), "a host's new child is followed at its start event");
        exit(300);
        run(300, 4, T + 750);
        OnOpen(300, "C:\\Users\\me\\launcher.txt", tick());
        run(302, 300, T + 800);
        OnStart(302, 300, T + 800, "C:\\apps\\app.exe", tick());
        exit(300);
        OnOpen(300, "C:\\Users\\me\\launcher2.txt", tick());
        OnStop(300, T + 750, tick());
        check(!said("launcher"), "B1': a later holder's opens are not reported, and its stop vouches for nothing");
        check(!Tracked.ContainsKey(302), "B1': a later holder's child is not followed");

        // a short-lived parent (310) had exited when its child's start event was handled: the parent's own stop lets the child in
        run(310, 100, T + 850);
        OnStart(310, 100, T + 850, "C:\\ffw\\tools\\bash.exe", tick());
        run(311, 310, T + 860);
        long start311 = tick();
        exit(310);
        OnStart(311, 310, T + 860, "C:\\apps\\tool.exe", start311);
        check(!followed(311), "a child of an exited parent waits for the parent's stop");
        OnStop(310, T + 850, tick());
        check(followed(311), "it is followed once the parent's own stop, stamped after the start, is seen");
        exit(311);

        // w6599 CI (Windows tests on 0f25417b): the host's short child (`cmd /c type`, 320) opens a file and exits, and the host
        // (here a followed parent, 312) exits too, all before the child's start is handled; the child's open and stop come in
        // before the parent's stop. The open waits on the pending child and is reported once the parent's stop confirms it.
        run(312, 100, T + 870);
        OnStart(312, 100, T + 870, "C:\\ffw\\tools\\node.exe", tick());
        run(320, 312, T + 880);
        long start320 = tick();
        long open320 = tick();
        long stop320 = tick();
        long stop312 = tick();
        exit(320);
        exit(312);
        OnStart(320, 312, T + 880, "C:\\Windows\\System32\\cmd.exe", start320);
        OnOpen(320, "C:\\Users\\me\\pending.txt", open320);
        OnStop(320, T + 880, stop320);
        check(!said("pending.txt"), "a pending child's open waits for its parent's verdict");
        OnStop(312, T + 870, stop312);
        check(said("pending.txt"), "a pending child's open, stamped before its own stop, is reported once its parent's stop confirms it");
        // and the same order under a later holder of the parent's pid: the child and its open are dropped at that holder's stop
        run(313, 100, T + 890);
        OnStart(313, 100, T + 890, "C:\\ffw\\tools\\node.exe", tick());
        exit(313);
        run(313, 4, T + 895);
        run(321, 313, T + 896);
        long start321 = tick();
        long open321 = tick();
        exit(321);
        exit(313);
        OnStart(321, 313, T + 896, "C:\\apps\\app.exe", start321);
        OnOpen(321, "C:\\Users\\me\\holderchild.txt", open321);
        OnStop(321, T + 896, tick());
        OnStop(313, T + 895, tick());
        check(!said("holderchild.txt") && !Tracked.ContainsKey(321), "a pending child of a later holder of its parent's pid is dropped with its open");
        // review w6750 R7a: a person's LIVE child under a later holder of a gone worker's pid: its open is held while it is
        // pending (not run because it is live), and the holder's stop drops the child and the open
        run(330, 100, T + 910);
        OnStart(330, 100, T + 910, "C:\\ffw\\tools\\node.exe", tick());
        exit(330);
        run(330, 4, T + 915);
        run(331, 330, T + 916);
        OnStart(331, 330, T + 916, "C:\\apps\\app.exe", tick());
        OnOpen(331, "C:\\Users\\me\\r7a.txt", tick());
        check(!said("r7a.txt"), "R7a: a pending child's open is held even while the child is live");
        exit(330);
        OnStop(330, T + 915, tick());
        check(!said("r7a.txt") && !Tracked.ContainsKey(331), "R7a: a later holder's stop drops its live pending child and the open");
        exit(331);
        // review w6750 R7b: a worker's pending child (341) exits, its stop lost; a person's app takes pid 341 and opens a file
        // before the parent's own stop confirms the child: Confirm judges the open again, and it never runs
        run(340, 100, T + 920);
        OnStart(340, 100, T + 920, "C:\\ffw\\tools\\node.exe", tick());
        run(341, 340, T + 921);
        long start341 = tick();
        exit(341);
        exit(340);
        OnStart(341, 340, T + 921, "C:\\Windows\\System32\\cmd.exe", start341);
        run(341, 4, T + 925);
        low.Add(341);
        OnOpen(341, "C:\\Users\\me\\r7b.txt", tick());
        OnStop(340, T + 920, tick());
        check(Tracked.ContainsKey(341) && !Tracked[341].Pending && !said("r7b.txt"), "R7b: a confirmed child's held open, made by its pid's later holder, is not reported");
        exit(341);
        Tracked.Remove(341);
        // review w6750 M12: a start handled late does not replace a later holder of the child's pid already followed
        run(350, 100, T + 950);
        long early350 = tick();
        OnStart(350, 100, T + 950, "C:\\ffw\\tools\\git.exe", tick());
        OnStart(350, 100, T + 940, "C:\\ffw\\tools\\old.exe", early350);
        check(Tracked.ContainsKey(350) && Tracked[350].Start == T + 950, "M12: a late start of an older process does not replace the pid's later holder");
        exit(350);
        Tracked.Remove(350);

        // w6734 B4: a start event without a creation time is not followed, even when a process now holds the child's pid
        run(301, 100, T + 900);
        OnStart(301, 100, 0, "x", tick());
        check(!Tracked.ContainsKey(301), "B4: a child whose start event has no creation time is not followed");

        // Seed: an orphan that names the host's pid but started before the host (a person's app whose updater held the pid)
        Command("roots");
        run(110, 4, T + 1000);
        run(400, 110, T + 900);
        low.Add(400);
        run(401, 110, T + 1100);
        Command("roots 110:" + ms(T + 1000));
        check(!Tracked.ContainsKey(400), "seed: a process older than the host it names is not its child");
        check(Tracked.ContainsKey(401), "seed: a process younger than its host is");

        // N1: a root whose process started at another time than its host record says is refused
        run(120, 4, T + 999999999);
        Command("roots 110:" + ms(T + 1000) + " 120:" + ms(T));
        check(!Roots.Contains(120) && said("root-refused"), "a pid whose process is not the host's is refused");
        check(Roots.Contains(110), "a pid whose process is its host's stays a root");
        // L2: the elevated server's child takes roots of the daemon's account only
        OwnerSid = "S-1-5-21-1-2-3-1001";
        OwnerOfFn = p => p == 121 ? "S-1-5-21-1-2-3-1002" : OwnerSid;
        run(121, 4, T + 1000);
        Command("roots 110:" + ms(T + 1000) + " 121:" + ms(T + 1000));
        check(!Roots.Contains(121) && said("another account"), "--owner: a host of another account is refused");
        check(Roots.Contains(110), "--owner: a host of the daemon's account stays a root");
        OwnerSid = null;
        exit(121);
        // a host that exits is dropped at its stop, and its pid given to another process is not taken back
        OnStop(110, T + 1000, tick());
        exit(110);
        run(110, 4, T + 5000000000);
        Command("roots 110:" + ms(T + 1000));
        check(!Roots.Contains(110), "a host's reused pid is not taken back as a root");
        run(402, 110, T + 5000000100);
        OnStart(402, 110, T + 5000000100, "C:\\apps\\app.exe", tick());
        check(!Tracked.ContainsKey(402), "a child of the reused host pid is not followed (stamped after the host's stop)");
        check(Tracked.ContainsKey(401), "the dead host's worker child stays followed (an orphaned tool)");

        // orphans: a Low process with FF_SESSION_ID is a worker's; one without is a person's and is cached by its start
        Command("roots");
        run(500, 9999, T + 2000); low.Add(500); marked.Add(500);
        run(501, 9999, T + 2000); low.Add(501);
        run(130, 4, T + 3000);
        Command("roots 130:" + ms(T + 3000));
        check(Tracked.ContainsKey(500) && Tracked[500].Root == 0, "a Low orphan with FF_SESSION_ID is followed as a worker's");
        // w7351: and its reads, and its children's, name its session
        check(Tracked[500].Session == "sess-500", "a worker's orphan carries its FF_SESSION_ID");
        OnOpen(500, "C:\\Users\\me\\orphan.txt", tick());
        check(said("\"root\":0,\"rootAt\":0,\"session\":\"sess-500\"") && said("orphan.txt"), "an orphan's read names its session");
        run(504, 500, T + 2500);
        OnStart(504, 500, T + 2500, "C:\\apps\\unity.exe", tick());
        check(followed(504) && Tracked[504].Session == "sess-500", "an orphan's child carries its session");
        check(SessionIn("A=1\0FF_SESSION_ID=ab12-cd\0B=2\0") == "ab12-cd" && SessionIn("FF_SESSION_ID=x.y_z\0") == "x.y_z", "FF_SESSION_ID is read from an environment block");
        check(SessionIn("FF_SESSION_ID=a b\0") == null && SessionIn("XFF_SESSION_ID=a\0") == null && SessionIn(null) == null, "an odd or missing FF_SESSION_ID names nobody");
        check(!Tracked.ContainsKey(501), "a Low orphan without it is not");
        // 501's pid goes to a worker's tool: the cache, keyed by creation time, does not hide it
        exit(501); run(501, 9999, T + 4000); marked.Add(501);
        Command("roots"); Command("roots 130:" + ms(T + 3000));
        run(131, 4, T + 3001);
        Command("roots 130:" + ms(T + 3000) + " 131:" + ms(T + 3001));
        check(Tracked.ContainsKey(501), "a worker's process given a person's old pid is not hidden by the cache");

        // w7029 N1: with --owner, neither the orphan sweep nor a root's children take another account's processes
        Command("roots");
        OwnerSid = "S-1-5-21-1-2-3-1001";
        OwnerOfFn = p => p == 502 || p == 136 ? "S-1-5-21-1-2-3-1002" : p == 137 ? null : OwnerSid;
        run(502, 9999, T + 6000); low.Add(502); marked.Add(502);
        run(503, 9999, T + 6000); low.Add(503); marked.Add(503);
        run(135, 4, T + 6001);
        run(136, 135, T + 6002);
        run(137, 135, T + 6003);
        Command("roots 135:" + ms(T + 6001));
        check(!Tracked.ContainsKey(502), "--owner: a Low orphan of another account is not swept in");
        check(Tracked.ContainsKey(503), "--owner: one of the daemon's account is");
        check(!Tracked.ContainsKey(136), "--owner: a root's child of another account is not followed");
        check(!Tracked.ContainsKey(137), "--owner: a live root's child whose account cannot be read is not (w7033 L5)");
        run(138, 135, T + 6004);
        OwnerOfFn = p => p == 138 ? "S-1-5-21-1-2-3-1002" : OwnerSid;
        OnStart(138, 135, T + 6004, "C:\\apps\\x.exe", tick());
        check(!Tracked.ContainsKey(138), "--owner: a child started as another account is not followed from its start event");
        OwnerSid = null;
        foreach (uint x in new uint[] { 502, 503, 135, 136, 137, 138 }) exit(x);
        Command("roots");

        // w6734 B2: a process that exits, its stop handled, between Seed's check and its insert is not inserted
        Command("roots");
        run(140, 4, T + 6000);
        run(600, 140, T + 6100);
        run(601, 9999, T + 6200); low.Add(601); marked.Add(601);
        GapFn = p => { if (p == 600 || p == 601) { long s = start[p]; exit(p); OnStop(p, s, tick()); } };
        Command("roots 140:" + ms(T + 6000));
        GapFn = null;
        check(Tracked.ContainsKey(140), "B2: the host itself is a root");
        check(!Tracked.ContainsKey(600), "B2: a child that exited in Seed's gap is not inserted");
        check(!Tracked.ContainsKey(601), "B2: an orphan that exited in Seed's gap is not inserted");
        // and a root whose host exits in SetRoots' gap
        run(150, 4, T + 7000);
        GapFn = p => { if (p == 150) { long s = start[p]; exit(p); OnStop(p, s, tick()); } };
        Command("roots 140:" + ms(T + 6000) + " 150:" + ms(T + 7000));
        GapFn = null;
        check(!Roots.Contains(150) && !Tracked.ContainsKey(150), "B2: a host that exited in SetRoots' gap is not a root");

        // w7351: past the minute's cap a read is counted under its folder and said at the minute, not lost
        Captured.Clear();
        lock (Gate) thisMinute = MAX_PER_MINUTE;
        OnOpen(500, "C:\\Users\\me\\flood\\1.bin", tick());
        OnOpen(500, "C:\\Users\\me\\flood\\2.bin", tick());
        OnOpen(500, "C:\\Users\\me\\flood\\2.bin", tick());
        OnOpen(500, "C:\\Users\\me\\other\\3.bin", tick());
        check(!said("\"event\":\"read\""), "past the cap no read line is said");
        NewMinute();
        check(said("\"event\":\"over\",\"root\":0,\"rootAt\":0,\"session\":\"sess-500\",\"image\":\"C:\\\\apps\\\\p500.exe\",\"dir\":\"C:\\\\Users\\\\me\\\\flood\",\"n\":2,\"sample\":\"C:\\\\Users\\\\me\\\\flood\\\\1.bin\"}"), "the flood is one over line for its folder, counting each path once");
        check(said("\"dir\":\"C:\\\\Users\\\\me\\\\other\",\"n\":1"), "another folder is its own over line");
        lock (Gate) check(thisMinute == 0 && Overs.Count == 0, "the minute starts its cap and counts again");
        lock (Gate) { thisMinute = MAX_PER_MINUTE; for (int i = 0; i < OVER_KEYS; i++) Overs["k" + i] = new Over(); }
        long before = Interlocked.Read(ref dropped);
        OnOpen(500, "C:\\Users\\me\\more\\4.bin", tick());
        check(Interlocked.Read(ref dropped) == before + 1, "past OVER_KEYS folders a read is only counted");
        lock (Gate) { Overs.Clear(); thisMinute = 0; }

        Captured = null;
        PipeChecks(check);
        foreach (string f in fails) Console.Out.WriteLine("selftest FAIL: " + f);
        Console.Out.WriteLine("selftest: " + passed + " passed, " + fails.Count + " failed");
        return fails.Count == 0 ? 0 : 1;
    }

    /**
     * w7362: the server's two waits on a client, on a real local pipe of a name of its own (any account may make one): a write
     * to a client that never reads gives up at its deadline (the relay's STALL_MS, shortened here), and a refused client is
     * told why and let go in about 5 s whether it reads or not (before, FlushFileBuffers waited for good).
     */
    static void PipeChecks(Action<bool, string> check)
    {
        string name = "ffreadlog-selftest-" + System.Diagnostics.Process.GetCurrentProcess().Id;
        SecurityAttributes sa = new SecurityAttributes();
        sa.nLength = Marshal.SizeOf(typeof(SecurityAttributes));
        Func<IntPtr> server = () => CreateNamedPipeW("\\\\.\\pipe\\" + name, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED, PIPE_REJECT_REMOTE_CLIENTS, 4, 65536, 65536, 0, ref sa);
        Func<IntPtr> client = () => CreateFileW("\\\\.\\pipe\\" + name, 0xC0000000, 0, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);

        IntPtr s1 = server(), c1 = client();
        check(s1 != INVALID && c1 != INVALID && WaitClient(s1), "a local pipe and its client for the stall check");
        long t0 = Environment.TickCount;
        bool wrote = PipeWrite(s1, new byte[1 << 20], 1 << 20, () => unchecked(Environment.TickCount - t0) > 1500);
        long took = unchecked(Environment.TickCount - t0);
        check(!wrote && took >= 1500 && took < 10000, "a write to a client that never reads gives up at its deadline (took " + took + " ms)");
        CloseHandle(c1);
        CloseHandle(s1);

        IntPtr s2 = server(), c2 = client();
        check(s2 != INVALID && c2 != INVALID && WaitClient(s2), "a local pipe and its client for the refusal check");
        Interlocked.Increment(ref refusing);
        t0 = Environment.TickCount;
        Refuse(s2, "full");
        byte[] got = new byte[256];
        IntPtr buf = Marshal.AllocHGlobal(got.Length), n = Marshal.AllocHGlobal(4);
        bool read = ReadFile(c2, buf, (uint)got.Length, n, IntPtr.Zero);
        int len = read ? Marshal.ReadInt32(n) : 0;
        Marshal.Copy(buf, got, 0, len);
        Marshal.FreeHGlobal(buf);
        Marshal.FreeHGlobal(n);
        check(Encoding.UTF8.GetString(got, 0, len) == "{\"event\":\"no-pipe\",\"why\":\"full\"}\n", "a refused client reads why");
        CloseHandle(c2);
        while (Interlocked.CompareExchange(ref refusing, 0, 0) != 0 && unchecked(Environment.TickCount - t0) < 10000) Thread.Sleep(50);
        took = unchecked(Environment.TickCount - t0);
        check(Interlocked.CompareExchange(ref refusing, 0, 0) == 0 && took < 2000, "a refused client that read and went is let go at once (" + took + " ms)");

        IntPtr s3 = server(), c3 = client();
        check(s3 != INVALID && c3 != INVALID && WaitClient(s3), "a local pipe and its client for the deaf refusal check");
        Interlocked.Increment(ref refusing);
        t0 = Environment.TickCount;
        Refuse(s3, "full");
        while (Interlocked.CompareExchange(ref refusing, 0, 0) != 0 && unchecked(Environment.TickCount - t0) < 15000) Thread.Sleep(50);
        took = unchecked(Environment.TickCount - t0);
        check(Interlocked.CompareExchange(ref refusing, 0, 0) == 0 && took >= 4500 && took < 8000, "a refused client that never reads is let go in about 5 s (" + took + " ms)");
        CloseHandle(c3);
    }

    static bool IsWorkers(uint pid, string image)
    {
        string work;
        lock (Gate) work = Work;
        if (work.Length > 0 && image.Length > work.Length && image.StartsWith(work + "\\", StringComparison.OrdinalIgnoreCase)) return true;
        string env = EnvBlock(pid);
        return env != null && (env.StartsWith("FF_SESSION_ID=", StringComparison.Ordinal) || env.Contains("\0FF_SESSION_ID="));
    }

    // A process's environment block, read from its PEB (64-bit only): machine/leftovers.ts WIN_ENV_CS, the same offsets.
    [StructLayout(LayoutKind.Sequential)]
    struct Pbi { public IntPtr R1; public IntPtr Peb; public IntPtr R2a; public IntPtr R2b; public IntPtr Pid; public IntPtr R3; }
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, ref Pbi p, int l, out int r);
    [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr a, byte[] b, IntPtr s, out IntPtr r);
    [DllImport("kernel32.dll")] static extern bool IsWow64Process(IntPtr h, out bool w);
    static long Read8(IntPtr h, long a) { byte[] b = new byte[8]; IntPtr n; if (!ReadProcessMemory(h, new IntPtr(a), b, new IntPtr(8), out n)) return 0; return BitConverter.ToInt64(b, 0); }
    // w7351: an over-cap read, counted under its folder (Gate held)
    static void CountOver(Entry e, string path)
    {
        int cut = path.LastIndexOfAny(new[] { '\\', '/' });
        string dir = cut > 0 ? path.Substring(0, cut) : path;
        string k = e.Root + "|" + e.RootAt + "|" + e.Session + "|" + e.Image + "|" + Norm(dir);
        Over o;
        if (!Overs.TryGetValue(k, out o))
        {
            if (Overs.Count >= OVER_KEYS) { Interlocked.Increment(ref dropped); return; }
            Overs[k] = o = new Over { Root = e.Root, RootAt = e.RootAt, Session = e.Session, Image = e.Image, Dir = dir, Sample = path };
        }
        o.N++;
        Interlocked.Increment(ref counted);
    }

    // the minute's end: its over lines said, its cap counted again
    static void NewMinute()
    {
        List<Over> overs;
        lock (Gate) { thisMinute = 0; overs = new List<Over>(Overs.Values); Overs.Clear(); }
        foreach (Over o in overs) Say(OverLine(o));
    }

    static string OverLine(Over o)
    {
        return "{\"event\":\"over\",\"root\":" + o.Root + ",\"rootAt\":" + o.RootAt + SessionField(o.Session) + ",\"image\":\"" + Esc(o.Image) + "\",\"dir\":\"" + Esc(o.Dir) + "\",\"n\":" + o.N + ",\"sample\":\"" + Esc(o.Sample) + "\"}";
    }

    static string SessionField(string s) { return s == null ? "" : ",\"session\":\"" + Esc(s) + "\""; }

    // w7351: a process's FF_SESSION_ID, when its environment carries a plausible one (letters, digits, '-', '_' and '.', at most
    // 64), else null
    static string SessionOf(uint pid)
    {
        return SessionIn(EnvBlock(pid));
    }

    public static string SessionIn(string env)
    {
        if (env == null) return null;
        int i = env.StartsWith("FF_SESSION_ID=", StringComparison.Ordinal) ? 0 : env.IndexOf("\0FF_SESSION_ID=", StringComparison.Ordinal);
        if (i < 0) return null;
        if (i > 0) i++;
        i += "FF_SESSION_ID=".Length;
        int end = env.IndexOf('\0', i);
        string v = end < 0 ? env.Substring(i) : env.Substring(i, end - i);
        return System.Text.RegularExpressions.Regex.IsMatch(v, "^[A-Za-z0-9._-]{1,64}$") ? v : null;
    }

    static string EnvBlock(uint pid)
    {
        IntPtr h = OpenProcess(0x0410, false, pid); // PROCESS_QUERY_INFORMATION | PROCESS_VM_READ
        if (h == IntPtr.Zero) return null;
        try
        {
            bool wow;
            if (IsWow64Process(h, out wow) && wow) return null;
            Pbi p = new Pbi(); int r;
            if (NtQueryInformationProcess(h, 0, ref p, Marshal.SizeOf(typeof(Pbi)), out r) != 0) return null;
            long pp = Read8(h, p.Peb.ToInt64() + 0x20);
            if (pp == 0) return null;
            long env = Read8(h, pp + 0x80);
            if (env == 0) return null;
            long size = Read8(h, pp + 0x3F0);
            if (size <= 0 || size > (1 << 22)) size = 65536;
            for (; size >= 4096; size /= 2)
            {
                byte[] buf = new byte[size]; IntPtr n;
                bool ok = ReadProcessMemory(h, new IntPtr(env), buf, new IntPtr(size), out n);
                if (ok || n.ToInt64() >= 4096) return Encoding.Unicode.GetString(buf, 0, (int)(n.ToInt64() & ~1L));
            }
            return null;
        }
        finally { CloseHandle(h); }
    }

    // TokenIntegrityLevel (25): a TOKEN_MANDATORY_LABEL whose SID's last sub-authority is the level, 0x1000 for Low.
    static bool IsLow(uint pid)
    {
        IntPtr h = OpenProcess(0x1000, false, pid);
        if (h == IntPtr.Zero) return false;
        IntPtr token;
        bool low = false;
        if (OpenProcessToken(h, 0x0008, out token)) // TOKEN_QUERY
        {
            IntPtr buf = Marshal.AllocHGlobal(256);
            int ret;
            if (GetTokenInformation(token, 25, buf, 256, out ret))
            {
                IntPtr sid = Marshal.ReadIntPtr(buf);
                int n = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
                if (n > 0) low = (uint)Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(n - 1))) < 0x2000;
            }
            Marshal.FreeHGlobal(buf);
            CloseHandle(token);
        }
        CloseHandle(h);
        return low;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr str);

    static string SidString(IntPtr sid)
    {
        IntPtr str;
        if (sid == IntPtr.Zero || !ConvertSidToStringSidW(sid, out str)) return null;
        string r = Marshal.PtrToStringUni(str);
        LocalFree(str);
        return r;
    }

    // --owner (w7029 N1): a process is followed only when it runs as the daemon's account. `unknown` is what to say of one
    // whose account cannot be read: a child seen by its start event after it already exited (the shortest tools) is followed,
    // its parent being the daemon account's; a process Seed or the sweep finds alive and cannot read is not (w7033 L5).
    // Residual (w7033 I2): a process may set its own token's rights so that SYSTEM cannot query it, and is then left out
    // the same way; that only hides it from a warn-only log, never lets SYSTEM watch another account.
    static bool Owned(uint pid, bool unknown)
    {
        if (OwnerSid == null) return true;
        string o = OwnerOfFn(pid);
        return o == null ? unknown : o == OwnerSid;
    }

    static bool IsSid(string s) { return s != null && System.Text.RegularExpressions.Regex.IsMatch(s, "^S-1-[0-9]+(-[0-9]+)+$"); }

    // TokenUser (1): the account a process runs as, as a SID string; null when it cannot be read (then it is no root of --owner)
    static string OwnerOf(uint pid)
    {
        IntPtr h = OpenProcess(0x1000, false, pid);
        if (h == IntPtr.Zero) return null;
        string r = null;
        IntPtr token;
        if (OpenProcessToken(h, 0x0008, out token))
        {
            IntPtr buf = Marshal.AllocHGlobal(256);
            int ret;
            if (GetTokenInformation(token, 1, buf, 256, out ret)) r = SidString(Marshal.ReadIntPtr(buf));
            Marshal.FreeHGlobal(buf);
            CloseHandle(token);
        }
        CloseHandle(h);
        return r;
    }

    static string ImageOf(uint pid)
    {
        IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (h == IntPtr.Zero) return "";
        StringBuilder sb = new StringBuilder(1024);
        int n = sb.Capacity;
        string r = QueryFullProcessImageNameW(h, 0, sb, ref n) ? sb.ToString(0, n) : "";
        CloseHandle(h);
        return r;
    }

    static uint Number(IntPtr rec, IntPtr name)
    {
        PropertyDescriptor d = new PropertyDescriptor { PropertyName = name, ArrayIndex = 0xFFFFFFFF };
        uint size;
        if (TdhGetPropertySize(rec, 0, IntPtr.Zero, 1, ref d, out size) != 0 || size < 4) return 0;
        IntPtr buf = Marshal.AllocHGlobal((int)size);
        try { return TdhGetProperty(rec, 0, IntPtr.Zero, 1, ref d, size, buf) == 0 ? (uint)Marshal.ReadInt32(buf) : 0; }
        finally { Marshal.FreeHGlobal(buf); }
    }

    static string Text(IntPtr rec, IntPtr name)
    {
        PropertyDescriptor d = new PropertyDescriptor { PropertyName = name, ArrayIndex = 0xFFFFFFFF };
        uint size;
        if (TdhGetPropertySize(rec, 0, IntPtr.Zero, 1, ref d, out size) != 0 || size < 2) return null;
        IntPtr buf = Marshal.AllocHGlobal((int)size + 2);
        try
        {
            Marshal.WriteInt16(buf, (int)size, 0);
            return TdhGetProperty(rec, 0, IntPtr.Zero, 1, ref d, size, buf) == 0 ? Marshal.PtrToStringUni(buf) : null;
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    // \Device\HarddiskVolume3 -> C:, the drive letters the machine has now (again each hour, for a drive added since)
    static void Devices()
    {
        List<KeyValuePair<string, string>> l = new List<KeyValuePair<string, string>>();
        StringBuilder sb = new StringBuilder(1024);
        for (char c = 'A'; c <= 'Z'; c++)
        {
            string drive = c + ":";
            if (QueryDosDeviceW(drive, sb, sb.Capacity) == 0) continue;
            l.Add(new KeyValuePair<string, string>(sb.ToString() + "\\", drive + "\\"));
        }
        // longest device first: \Device\HarddiskVolume1 must not take \Device\HarddiskVolume12's paths
        l.Sort((a, b) => b.Key.Length - a.Key.Length);
        devices = l;
    }

    // A path on a drive letter or a share; null for anything else (pipes, the console, sockets, a device with no letter).
    static string Dos(string nt)
    {
        if (string.IsNullOrEmpty(nt)) return null;
        foreach (KeyValuePair<string, string> d in devices)
            if (nt.StartsWith(d.Key, StringComparison.OrdinalIgnoreCase)) return d.Value + nt.Substring(d.Key.Length);
        if (nt.StartsWith("\\Device\\Mup\\", StringComparison.OrdinalIgnoreCase)) return "\\\\" + nt.Substring(12);
        if (nt.Length >= 3 && nt[1] == ':' && nt[2] == '\\') return nt;
        return null;
    }

    static string Norm(string p)
    {
        return p.Replace('/', '\\').ToLowerInvariant();
    }

    static string Esc(string s)
    {
        StringBuilder b = new StringBuilder(s.Length + 8);
        foreach (char c in s)
        {
            if (c == '"' || c == '\\') b.Append('\\').Append(c);
            else if (c < ' ') b.Append("\\u").Append(((int)c).ToString("x4"));
            else b.Append(c);
        }
        return b.ToString();
    }

    // w6599 (lothsahn, 2026-11-29: "Run only the read-log helper elevated, as its own task, from a folder only admins can
    // write"): `--serve <session> <daemon's SID>` runs as SYSTEM from the FFFactoryReadLog task, the exe in the installer's
    // admin-only folder. It relays every client at once on \\.\pipe\<session> (w7351: BEAST runs five daemons of one account;
    // one at a time, one daemon held the pipe and the others were told it was busy), up to MAX_CLIENTS, each with its own child
    // and ETW session `<session>-<slot>`, local clients only; a client that stops reading ends its own relay. Only SYSTEM and that SID
    // may open it, the SID with CLIENT_ACCESS alone (it may read and write, never make a pipe instance of the name), and its
    // Medium label refuses a Low worker reading, writing or running it (NWNRNX). The name is never let go while the server runs:
    // an instance listens beside the relay (w7008 F4), so nobody else can serve the name meanwhile.
    // Each connection gets a fresh `ffreadlog <session>-<slot> --owner <SID>` child (SYSTEM too, so it may enable the kernel
    // providers; it takes roots only of that account, w7008 L2), and the pipe carries its stdin and stdout byte for byte after
    // one hello line, so the daemon speaks the lines it speaks to its own child. The client gone, the child's stdin closes and it
    // stops its session; the child gone, the client is let go. Nothing it reads from the client is run: the child takes only its
    // allow, exact, work and roots lines.
    //
    // `--client <session>` is the daemon's end: it opens the pipe with CLIENT_ACCESS and an identification-only token (a server
    // may not act as the daemon), and uses it only when the pipe's owner is SYSTEM or Administrators, which a squatter of the
    // name (any process may make a pipe) cannot be; else it says {"event":"no-pipe","why":...} and exits 3, and the daemon runs
    // its own child. Then it relays its stdin to the pipe and the pipe to its stdout.
    public const int PROTOCOL = 1;
    /** Instances of the name the server may hold at once: a relay per client, the clients being refused, the one that listens and the next. */
    const uint MAX_INSTANCES = MAX_CLIENTS + MAX_REFUSING + 2;
    const uint PIPE_ACCESS_DUPLEX = 3, FILE_FLAG_OVERLAPPED = 0x40000000, FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000, PIPE_REJECT_REMOTE_CLIENTS = 8;
    /** The daemon's rights on the pipe: FILE_GENERIC_READ | FILE_WRITE_DATA, never FILE_CREATE_PIPE_INSTANCE (4). */
    public const uint CLIENT_ACCESS = 0x12008B;
    const uint OPEN_EXISTING = 3, SECURITY_SQOS_PRESENT = 0x00100000, SECURITY_IDENTIFICATION = 0x00010000;
    const int ERROR_IO_PENDING = 997, ERROR_PIPE_CONNECTED = 535, ERROR_PIPE_BUSY = 231, ERROR_FILE_NOT_FOUND = 2, ERROR_ACCESS_DENIED = 5;
    static readonly IntPtr INVALID = new IntPtr(-1);
    [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateNamedPipeW(string name, uint openMode, uint pipeMode, uint maxInstances, uint outSize, uint inSize, uint timeout, ref SecurityAttributes sa);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ConnectNamedPipe(IntPtr pipe, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadFile(IntPtr h, IntPtr buf, uint len, IntPtr read, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(IntPtr h, IntPtr buf, uint len, IntPtr written, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetOverlappedResult(IntPtr h, IntPtr overlapped, out uint n, bool wait);
    [DllImport("kernel32.dll")] static extern bool CancelIoEx(IntPtr h, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool PeekNamedPipe(IntPtr h, IntPtr buf, uint size, IntPtr read, out uint avail, IntPtr left);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr mem);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr sd, IntPtr size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool WaitNamedPipeW(string name, uint timeout);
    [DllImport("kernel32.dll")] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
    [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(IntPtr handle, int type, uint info, out IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr sd);

    /**
     * The pipe's security: owned by Administrators, which SYSTEM and an elevated administrator may name as owner and nobody
     * else may (so the client's owner check holds the same as SYSTEM and on CI, w7029: an elevated runner's own default owner
     * is its user); SYSTEM all, the daemon's SID CLIENT_ACCESS, nobody else; a Medium label no Low process gets past.
     * Administrators all too (w7362 P1): Windows checks a new instance against the name's first one, and a server run by an
     * elevated administrator (CI's runner) could make no second one, so it served one client at a time. Only an elevated
     * token holds Administrators enabled (an unelevated one holds it deny-only, so the daemon's own token and a worker's never
     * match it), and an elevated administrator could stop the task and take the name anyway.
     */
    public static string PipeSddl(string sid)
    {
        return "O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x12008b;;;" + sid + ")S:(ML;;NWNRNX;;;ME)";
    }

    /** A pipe's owner the client trusts: SYSTEM, or Administrators (an elevated administrator's default owner). */
    public static bool TrustedOwner(string sid) { return sid == "S-1-5-18" || sid == "S-1-5-32-544"; }

    static bool IsName(string s) { return s != null && System.Text.RegularExpressions.Regex.IsMatch(s, "^[A-Za-z0-9._-]+$"); }

    static IntPtr NewPipe(string name, string sid, bool first)
    {
        IntPtr sd;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(PipeSddl(sid), 1, out sd, IntPtr.Zero)) { Console.Error.WriteLine("bad security descriptor: " + Marshal.GetLastWin32Error()); return INVALID; }
        try
        {
            SecurityAttributes sa = new SecurityAttributes();
            sa.nLength = Marshal.SizeOf(typeof(SecurityAttributes));
            sa.lpSecurityDescriptor = sd;
            // one a client relayed (w7351: every client at once, MAX_CLIENTS) and the next, which holds the name
            return CreateNamedPipeW("\\\\.\\pipe\\" + name, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0), PIPE_REJECT_REMOTE_CLIENTS, MAX_INSTANCES, 65536, 65536, 0, ref sa);
        }
        finally
        {
            LocalFree(sd);
        }
    }

    // w7351: one client the server relays: its pipe instance, its ETW session's slot and its child. Its relay thread closes the
    // instance (once nothing of the relay can touch it again) and stops the slot's session when it ends.
    sealed class Link
    {
        public IntPtr H;
        public int Slot;
        public volatile bool Cut;
        public readonly ManualResetEvent Done = new ManualResetEvent(false);
    }

    /**
     * Clients the server relays at once, each with its own child and ETW session (`<name>-<slot>`). BEAST runs five daemons of
     * one account (F:\ffw and four factories), all clients of the one task: before w7351 the server relayed one at a time, so
     * one daemon held the pipe and the other four were told it was busy, for hours. Windows lets a manifest provider be
     * enabled in 8 sessions at once (ERROR_NO_SYSTEM_RESOURCES past that), and another tool may hold one, so a ninth
     * relay could never trace anyway.
     */
    const int MAX_CLIENTS = 8;
    /** Clients past MAX_CLIENTS being told so at once; one more is let go without the line (it says the pipe ended before its hello). */
    const int MAX_REFUSING = 2;
    /** A write to a client that does not read for this long ends that client's relay (the others go on). */
    const int STALL_MS = 60000;
    static int refusing;

    static void Prune(List<Link> links)
    {
        links.RemoveAll(l =>
        {
            if (!l.Done.WaitOne(0)) return false;
            l.Done.Close();
            return true;
        });
    }

    static int Serve(string[] args)
    {
        if (args.Length < 3 || !IsSid(args[2]) || !IsName(args[1]))
        {
            Console.Error.WriteLine("usage: ffreadlog --serve <session name> <the daemon account's SID>");
            return 1;
        }
        string name = args[1], sid = args[2];
        string self = System.Diagnostics.Process.GetCurrentProcess().MainModule.FileName;
        // sessions a server before this one left (it died, or it was the one-at-a-time server of before w7351, which named its
        // one session `<name>`): each slot's child starts its own again. A daemon's own child names its session
        // `<name>-own-<hash>` (readLog.ts), so this never stops one.
        Stop(name);
        for (int s = 1; s <= MAX_CLIENTS; s++) Stop(name + "-" + s);
        List<Link> links = new List<Link>();
        IntPtr h = INVALID;
        for (;;)
        {
            Prune(links);
            // the first instance of the name only while none of ours is open (taken: another server, or a squatter, which the
            // client's owner check then refuses; tried again in 5 s); else one more beside our relays
            if (h == INVALID) h = NewPipe(name, sid, links.Count == 0 && Interlocked.CompareExchange(ref refusing, 0, 0) == 0);
            if (h == INVALID) { Thread.Sleep(5000); continue; }
            bool got = false;
            try { got = WaitClient(h); } catch { }
            // w7008 F4: the next instance is made before this one is handed on or closed, so the name is never let go while
            // the server runs (a squatter could take it in between); it fails only when every instance is in use
            IntPtr next = NewPipe(name, sid, false);
            if (!got) { CloseHandle(h); h = next; continue; }
            Prune(links);
            if (links.Count >= MAX_CLIENTS)
            {
                // a client past the slots is told why (the daemon logs it and tries again), never left waiting for a hello
                if (Interlocked.Increment(ref refusing) <= MAX_REFUSING) Refuse(h, "the elevated helper serves " + MAX_CLIENTS + " clients already (one per daemon of this account)");
                else { Interlocked.Decrement(ref refusing); CloseHandle(h); }
                h = next;
                continue;
            }
            int slot = 1;
            while (links.Exists(l => l.Slot == slot)) slot++;
            Link link = new Link { H = h, Slot = slot };
            links.Add(link);
            string session = name + "-" + slot;
            Thread t = new Thread(() =>
            {
                bool idle = true;
                try
                {
                    idle = Relay(link, self, session, sid);
                }
                catch
                {
                    // one client's trouble never ends the server
                }
                finally
                {
                    // its child is gone (Relay waits for it): the session is stopped by name, so the slot's next child never
                    // finds it, and a child killed before its own stop leaves none behind
                    Stop(session);
                    // a relay thread still running (it never should: its child is gone) keeps its handle, rather than a late
                    // write or cancel reaching a handle Windows gave out again
                    if (idle) CloseHandle(link.H);
                    link.Done.Set();
                }
            });
            t.IsBackground = true;
            t.Start();
            h = next;
        }
    }

    /**
     * A client past the slots: told why, given up to 5 s to read it and go, then closed. It never waits on the client for
     * longer (no FlushFileBuffers, which waits for good on a client that never reads, w7362 P3), and at most MAX_REFUSING are
     * told at once, so a client that never reads cannot hold the instances the server listens on.
     */
    static void Refuse(IntPtr h, string why)
    {
        Thread t = new Thread(() =>
        {
            try
            {
                byte[] b = new UTF8Encoding(false).GetBytes("{\"event\":\"no-pipe\",\"why\":\"" + Esc(why) + "\"}\n");
                long t0 = Environment.TickCount;
                if (PipeWrite(h, b, b.Length, () => unchecked(Environment.TickCount - t0) > 5000))
                {
                    uint avail;
                    // the client closes once it read the line (PeekNamedPipe then fails: the pipe is broken)
                    while (unchecked(Environment.TickCount - t0) < 5000 && PeekNamedPipe(h, IntPtr.Zero, 0, IntPtr.Zero, out avail, IntPtr.Zero)) Thread.Sleep(100);
                }
            }
            catch
            {
                // the client went
            }
            CloseHandle(h);
            Interlocked.Decrement(ref refusing);
        });
        t.IsBackground = true;
        t.Start();
    }

    static IntPtr NewOverlapped(ManualResetEvent ev)
    {
        IntPtr ov = Marshal.AllocHGlobal(32);
        for (int i = 0; i < 32; i += 8) Marshal.WriteInt64(ov, i, 0);
        Marshal.WriteIntPtr(ov, 24, ev.SafeWaitHandle.DangerousGetHandle());
        return ov;
    }

    static bool WaitClient(IntPtr h)
    {
        using (ManualResetEvent ev = new ManualResetEvent(false))
        {
            IntPtr ov = NewOverlapped(ev);
            try
            {
                if (ConnectNamedPipe(h, ov)) return true;
                int e = Marshal.GetLastWin32Error();
                if (e == ERROR_PIPE_CONNECTED) return true;
                if (e != ERROR_IO_PENDING) return false;
                uint n;
                return GetOverlappedResult(h, ov, out n, true);
            }
            finally
            {
                Marshal.FreeHGlobal(ov);
            }
        }
    }

    /**
     * One read or write on the overlapped pipe, each with its own OVERLAPPED, so a read and a write may wait at once. -1: gone,
     * or `stop` said so. It waits in 1 s steps and asks `stop` between them, so an end said while no read was waiting (the
     * child gone between two reads) still wakes it (w7008 L1).
     */
    static int PipeIo(IntPtr h, byte[] buf, int len, bool write, Func<bool> stop)
    {
        using (ManualResetEvent ev = new ManualResetEvent(false))
        {
            IntPtr ov = NewOverlapped(ev);
            GCHandle pin = GCHandle.Alloc(buf, GCHandleType.Pinned);
            try
            {
                bool ok = write ? WriteFile(h, pin.AddrOfPinnedObject(), (uint)len, IntPtr.Zero, ov) : ReadFile(h, pin.AddrOfPinnedObject(), (uint)len, IntPtr.Zero, ov);
                if (!ok && Marshal.GetLastWin32Error() != ERROR_IO_PENDING) return -1;
                uint n;
                while (!ev.WaitOne(1000))
                {
                    if (stop == null || !stop()) continue;
                    CancelIoEx(h, ov);
                    GetOverlappedResult(h, ov, out n, true);
                    return -1;
                }
                if (!GetOverlappedResult(h, ov, out n, true)) return -1;
                return (int)n;
            }
            finally
            {
                pin.Free();
                Marshal.FreeHGlobal(ov);
            }
        }
    }

    static bool PipeWrite(IntPtr h, byte[] buf, int len, Func<bool> stop)
    {
        byte[] rest = buf;
        while (len > 0)
        {
            int n = PipeIo(h, rest, len, true, stop);
            if (n <= 0) return false;
            len -= n;
            if (len > 0) { byte[] next = new byte[len]; Buffer.BlockCopy(rest, n, next, 0, len); rest = next; }
        }
        return true;
    }

    /** Relays one client to its own child. True once nothing of the relay can touch the client's handle again. */
    static bool Relay(Link link, string self, string session, string sid)
    {
        IntPtr h = link.H;
        byte[] hello = new UTF8Encoding(false).GetBytes("{\"event\":\"hello\",\"protocol\":" + PROTOCOL + "}\n");
        long h0 = Environment.TickCount;
        if (!PipeWrite(h, hello, hello.Length, () => unchecked(Environment.TickCount - h0) > STALL_MS)) return true;
        System.Diagnostics.ProcessStartInfo si = new System.Diagnostics.ProcessStartInfo(self, "\"" + session + "\" --owner " + sid);
        si.UseShellExecute = false;
        si.RedirectStandardInput = true;
        si.RedirectStandardOutput = true;
        si.CreateNoWindow = true;
        si.EnvironmentVariables.Remove("FFREADLOG_TRACE");
        using (ManualResetEvent childDone = new ManualResetEvent(false))
        using (System.Diagnostics.Process child = System.Diagnostics.Process.Start(si))
        {
            Func<bool> stop = () => childDone.WaitOne(0);
            System.IO.Stream childOut = child.StandardOutput.BaseStream, childIn = child.StandardInput.BaseStream;
            Thread up = new Thread(() =>
            {
                byte[] b = new byte[16384];
                try
                {
                    int n;
                    while ((n = childOut.Read(b, 0, b.Length)) > 0)
                    {
                        // w7351: a client that stops reading ends its own relay, not the server: before, this write waited for
                        // good, the relay never ended, and every later client was told the pipe was busy
                        long t0 = Environment.TickCount;
                        if (!PipeWrite(h, b, n, () => link.Cut || unchecked(Environment.TickCount - t0) > STALL_MS)) break;
                    }
                }
                catch
                {
                    // the child's stdout broke: as its end
                }
                // the child is gone (or the client): the read below ends, now or at its next second, and the client is let go
                // (a thread let go after Relay's last wait finds its event closed: never an exception that ends the server)
                try { childDone.Set(); if (!link.Cut) CancelIoEx(h, IntPtr.Zero); } catch { }
            });
            up.IsBackground = true;
            up.Start();
            byte[] buf = new byte[16384];
            try
            {
                int n;
                while ((n = PipeIo(h, buf, buf.Length, false, stop)) > 0) { childIn.Write(buf, 0, n); childIn.Flush(); }
            }
            catch
            {
                // the child's stdin broke: it is going
            }
            // a child that does not end on its stdin's end in 30 s is killed (so a write to it never holds this relay either)
            try { childIn.Close(); } catch { }
            if (!child.WaitForExit(30000)) try { child.Kill(); child.WaitForExit(10000); } catch { }
            if (up.Join(5000)) return true;
            // w7362: its write to the client is cut and its read of the child ends with the child; the handle is closed only
            // once the thread is gone
            link.Cut = true;
            CancelIoEx(h, IntPtr.Zero);
            try { childOut.Close(); } catch { }
            return up.Join(30000);
        }
    }

    static void NoPipe(string why) { Say("{\"event\":\"no-pipe\",\"why\":\"" + Esc(why) + "\"}"); }

    static int Client(string[] args)
    {
        if (args.Length < 2 || !IsName(args[1])) { Say("{\"event\":\"error\",\"why\":\"usage: ffreadlog --client <session name>\"}"); return 1; }
        string path = "\\\\.\\pipe\\" + args[1];
        IntPtr h;
        for (int i = 0; ; i++)
        {
            h = CreateFileW(path, CLIENT_ACCESS, 0, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, IntPtr.Zero);
            if (h != INVALID) break;
            int e = Marshal.GetLastWin32Error();
            if (e == ERROR_PIPE_BUSY && i < 3 && WaitNamedPipeW(path, 5000)) continue;
            NoPipe(e == ERROR_FILE_NOT_FOUND ? "the elevated helper task (FFFactoryReadLog) is not installed or not running"
                : e == ERROR_ACCESS_DENIED ? "its pipe refused this account (access denied: the task serves another account's daemon)"
                : e == ERROR_PIPE_BUSY ? "its pipe stayed busy"
                : "opening its pipe failed (" + e + ")");
            return 3;
        }
        try
        {
            IntPtr owner, sd;
            uint rc = GetSecurityInfo(h, 6, 1, out owner, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out sd); // SE_KERNEL_OBJECT, OWNER
            string o = rc == 0 ? SidString(owner) : null;
            if (rc == 0) LocalFree(sd);
            if (!TrustedOwner(o))
            {
                // w7029 N2: whoever holds the name (a Low process may make a pipe while the task is down) is named, so it is found
                uint sp;
                string who = GetNamedPipeServerProcessId(h, out sp) ? " (pid " + sp + ", " + ImageOf(sp) + ")" : "";
                NoPipe("its pipe is served by " + (o ?? "an owner it could not read (" + rc + ")") + who + ", not SYSTEM or Administrators: refused, a squatter of the name");
                return 3;
            }
            using (ManualResetEvent inDone = new ManualResetEvent(false))
            {
                Func<bool> stop = () => inDone.WaitOne(0);
                System.IO.Stream input = Console.OpenStandardInput(), output = Console.OpenStandardOutput();
                IntPtr hh = h;
                Thread down = new Thread(() =>
                {
                    byte[] b = new byte[16384];
                    try
                    {
                        int n;
                        while ((n = input.Read(b, 0, b.Length)) > 0) if (!PipeWrite(hh, b, n, stop)) break;
                    }
                    catch
                    {
                        // the daemon closed our stdin: as its end
                    }
                    inDone.Set();
                    CancelIoEx(hh, IntPtr.Zero);
                });
                down.IsBackground = true;
                down.Start();
                byte[] buf = new byte[16384];
                try
                {
                    int n;
                    while ((n = PipeIo(h, buf, buf.Length, false, stop)) > 0) { output.Write(buf, 0, n); output.Flush(); }
                }
                catch
                {
                    // the daemon closed our stdout: it is going
                }
                return 0;
            }
        }
        finally
        {
            CloseHandle(h);
        }
    }

    static void Say(string json)
    {
        lock (OutGate)
        {
            if (Captured != null) { Captured.Add(json); return; }
            try
            {
                Console.Out.WriteLine(json);
                Console.Out.Flush();
            }
            catch
            {
                // the daemon closed our stdout: nothing to say to
            }
        }
    }
}

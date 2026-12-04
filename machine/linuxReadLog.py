#!/usr/bin/python3 -I -S -B
# The worker read log's Linux helper (w7025, machine/readLog.ts; lothsahn: "Keep today's fence and add read logging only"):
# the same behaviour as the Windows helper (machine/winReadLog.cs) on the kernel's own interfaces. It follows the processes
# the daemon's agent hosts start, and says which files those processes open outside the allowed folders: the path and the
# opening program, nothing else. It never opens or reads a file it reports (fanotify in FID mode gives a file handle and a
# name, resolved to a path with an O_PATH open), blocks nothing (FAN_CLASS_NOTIF: no permission events), and changes no file.
#
#   python3 linuxReadLog.py --serve --uid <daemon uid> --unit <daemon unit> [--socket <path>]
#                                                                             the root systemd unit's way (ffw-readlog.service)
#   python3 linuxReadLog.py --stdio --uid <uid> [--late-ms <n>]               the same lines on stdin and stdout (root tests;
#                                                                             --late-ms waits n ms before each batch's proc events)
#   python3 linuxReadLog.py --selftest                                        the pid rules against a made-up process table
#
# --serve listens on /run/ffw-readlog/readlog.sock (its folder root's, 0755, made by systemd's RuntimeDirectory=; the socket
# 0600 and the daemon uid's), says {"event":"hello","protocol":1} to a client and then speaks the line protocol below. It takes
# a client only when its peer credentials (SO_PEERCRED) say the daemon's uid, its process has no no_new_privs (every fenced
# worker has it: Landlock needs it, and it cannot be cleared) and its cgroup is the daemon's own unit (agent hosts and their
# tools run in ffw-agent-*.scope). Anyone else is told {"event":"refused"} and closed, and so is
# every client while one is served (w7106 L1: none takes the socket from a running daemon). Without a client no fanotify group exists, so `readLog off` (the daemon never connects) costs nothing.
#
# The lines are winReadLog.cs's: in "allow <folder>", "exact <path>", "work <folder>", "roots <pid>:<started ms> ..." (the
# whole set each time); out {"event":"ready"}, {"event":"error","why":...}, {"event":"read","root":R,"rootAt":MS,"pid":P,
# "image":"/usr/bin/cat","path":"/home/..."} (each root, program and path once an hour, at most MAX_PER_MINUTE a minute; "session"
# after rootAt only for an orphaned worker's process, root 0, whose environment names one, and its descendants, w7351), each
# minute {"event":"over","root":R,"rootAt":MS,"session":"S","image":"...","dir":"...","n":N,"sample":"..."} for the reads past that
# cap, one line per root, program and folder (at most OVER_KEYS a minute, w7351), {"event":"root-refused","root":"R","why":...}
# (once an hour) and each minute {"event":"stat",...} (counted: reads in the minute's over lines; dropped: reads past OVER_KEYS).
#
# Processes are known by pid AND start time (/proc/<pid>/stat field 22), never by pid alone: the proc connector (netlink,
# CN_IDX_PROC) says each fork, exit and uid change, so a short tool is followed from its fork even when it exits before its
# opens are handled; an exited one stays known for its late events until GRACE_S after its exit; a pid handed out again is a
# fresh fork, followed only when its own parent is. Only processes of the daemon's uid are followed (w7008 L2).
import ctypes
import errno
import json
import os
import re
import select
import signal
import socket
import struct
import sys
import time

PROTOCOL = 1
MAX_PER_MINUTE = 600
OVER_KEYS = 300
SEEN_CAP = 200000
GRACE_S = 3.0
PATH_CACHE = 50000
SOCKET = '/run/ffw-readlog/readlog.sock'
# w7367: one instance a daemon of the account: /run/ffw-readlog-<x>/readlog.sock (<x> as machine/readLogNames.ts READ_LOG_INSTANCE_RE)
SOCKET_RE = re.compile(r'/run/ffw-readlog(-[a-z0-9][a-z0-9-]{0,31})?/readlog\.sock')

# fanotify(7)
FAN_CLASS_NOTIF = 0x0
FAN_CLOEXEC = 0x1
FAN_NONBLOCK = 0x2
FAN_REPORT_FID = 0x200
FAN_REPORT_DIR_FID = 0x400
FAN_REPORT_NAME = 0x800
FAN_MARK_ADD = 0x1
FAN_MARK_MOUNT = 0x10
FAN_MARK_FILESYSTEM = 0x100
FAN_OPEN = 0x20
FAN_OPEN_EXEC = 0x1000
FAN_Q_OVERFLOW = 0x4000
SO_PEERPIDFD = 77  # Linux 6.5+: a pidfd of the process that called connect()
FAN_ONDIR = 0x40000000
INFO_FID, INFO_DFID_NAME, INFO_DFID = 1, 2, 3
O_PATH = 0o10000000
AT_FDCWD = -100
# cn_proc.h
CN_IDX_PROC = 1
PROC_CN_MCAST_LISTEN = 1
NETLINK_CONNECTOR = 11
PROC_EVENT_FORK, PROC_EVENT_EXEC, PROC_EVENT_UID, PROC_EVENT_EXIT = 0x1, 0x2, 0x4, 0x80000000

# w8178: the ELF loader (PT_INTERP) an exec opens after its program: glibc's ld-linux*.so.N (ld-2.NN.so before 2.34, the
# file its link names), musl's, and others' ld*.so.N
ELF_LOADER_RE = re.compile(r'ld(-linux[-\w.]*|-musl-[-\w.]*|-\d[\d.]*|64)?\.so(\.[\d.]+)?')

# Pseudo file systems hold no files a worker reads (their opens are of the kernel's own state) and are not marked.
SKIP_FS = {'proc', 'sysfs', 'cgroup', 'cgroup2', 'devtmpfs', 'devpts', 'securityfs', 'debugfs', 'tracefs', 'bpf', 'pstore',
           'efivarfs', 'mqueue', 'hugetlbfs', 'configfs', 'fusectl', 'autofs', 'binfmt_misc', 'nsfs', 'rpc_pipefs', 'ramfs',
           # FUSE (and fuse.<name>, below): its server, which may be the account's own, answers root's open of its folder and
           # could stall the helper on it; reads there are not logged (docs/worker-fence.md)
           'fuse', 'fuseblk'}


def say(out, obj):
    try:
        out.write((json.dumps(obj, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8', 'replace'))
    except (OSError, ValueError):
        pass


# ---- the process table (pid AND start time) -------------------------------------------------------------------------

class Proc:
    """/proc, read for one pid; every read may find the process gone (None)."""

    def __init__(self, root='/proc'):
        self.root = root
        try:
            self.hz = os.sysconf('SC_CLK_TCK')
        except (ValueError, OSError):
            self.hz = 100
        self.btime = 0
        try:
            with open(f'{root}/stat', 'rb') as f:
                for line in f:
                    if line.startswith(b'btime '):
                        self.btime = int(line.split()[1])
        except OSError:
            pass

    def stat(self, pid):
        """(ppid, start ticks) or None."""
        try:
            with open(f'{self.root}/{pid}/stat', 'rb') as f:
                s = f.read()
        except OSError:
            return None
        r = s.rfind(b')')
        if r < 0:
            return None
        f = s[r + 2:].split()
        try:
            return int(f[1]), int(f[19])
        except (IndexError, ValueError):
            return None

    def start_ms(self, ticks):
        return self.btime * 1000 + ticks * 1000 // self.hz

    def uid(self, pid):
        """The effective uid, or None."""
        try:
            with open(f'{self.root}/{pid}/status', 'rb') as f:
                for line in f:
                    if line.startswith(b'Uid:'):
                        return int(line.split()[2])
        except (OSError, ValueError, IndexError):
            pass
        return None

    def nnp(self, pid):
        try:
            with open(f'{self.root}/{pid}/status', 'rb') as f:
                for line in f:
                    if line.startswith(b'NoNewPrivs:'):
                        return line.split()[1] != b'0'
        except (OSError, IndexError):
            pass
        return None

    def cgroup(self, pid):
        """The unified hierarchy's path, or ''."""
        try:
            with open(f'{self.root}/{pid}/cgroup', 'rb') as f:
                for line in f:
                    if line.startswith(b'0::'):
                        return line[3:].strip().decode('utf-8', 'replace')
        except OSError:
            pass
        return ''

    def environ(self, pid):
        """The environment block, or None (root reads it; the helper runs as root)."""
        try:
            with open(f'{self.root}/{pid}/environ', 'rb') as f:
                return f.read(1 << 20)
        except OSError:
            return None

    def exe(self, pid):
        """The program a living process runs (/proc/<pid>/exe), or '' (gone, a zombie, a kernel thread)."""
        try:
            return os.readlink(f'{self.root}/{pid}/exe')
        except OSError:
            return ''

    def image(self, pid):
        try:
            return os.readlink(f'{self.root}/{pid}/exe')
        except OSError:
            try:
                with open(f'{self.root}/{pid}/comm', 'rb') as f:
                    return f.read().strip().decode('utf-8', 'replace')
            except OSError:
                return ''

    def pids(self):
        try:
            return [int(n) for n in os.listdir(self.root) if n.isdigit()]
        except OSError:
            return []


def session_in(env):
    """w7351: the FF_SESSION_ID in an environment block, when it is a plausible one (letters, digits, '.', '_' and '-', 1 to 64),
    else None."""
    for kv in (env or b'').split(b'\0'):
        if kv.startswith(b'FF_SESSION_ID='):
            v = kv[14:].decode('utf-8', 'replace')
            return v if re.fullmatch(r'[A-Za-z0-9._-]{1,64}', v) else None
    return None


class Entry:
    __slots__ = ('root', 'root_at', 'start', 'image', 'gone', 'session', 'execing', 'proc_ok', 'opened')

    def __init__(self, root, root_at, start, image, session=None):
        self.root = root
        self.root_at = root_at
        self.session = session  # an orphan's FF_SESSION_ID (w7351), inherited by its descendants; None under a live host
        # start ticks, or None for a child that exited before its fork was handled (followed until its exit's grace ends)
        self.start = start
        self.image = image
        self.gone = 0.0
        # w8178: an exec's own opens (its program, a script's interpreter, the ELF loader: all FAN_OPEN_EXEC) and its proc event
        # are two queues, handled in either order (run(): each batch's proc events before its opens, or a batch later):
        # execing: in an exec's opens, until its proc event or the process's first other open;
        # proc_ok: its last exec's proc event read /proc/<pid>/exe, which names it, and no exec open came since;
        # opened: an exec's opens came before its proc event (the late order), so that event leaves proc_ok unset
        self.execing = False
        self.proc_ok = False
        self.opened = False


def agent_scope(cg):
    leaf = cg.rsplit('/', 1)[-1]
    return leaf.startswith('ffw-agent-') and leaf.endswith('.scope')


class Tracker:
    """The followed processes and what is reported (the pid rules; --selftest runs them on a made-up table)."""

    def __init__(self, uid, proc, out, now=time.monotonic):
        self.uid = uid
        self.proc = proc
        self.out = out
        self.now = now
        self.tracked = {}
        self.roots = {}  # pid -> (start ticks, the daemon's start ms)
        self.allow = []
        self.exact = set()
        self.work = None
        self.marked = 0  # the file systems fanotify watches (run() sets it after each mark_all)
        self.seen = set()
        self.refused = set()
        self.minute = 0
        self.counts = dict(fileEvents=0, procEvents=0, followedOpens=0, unresolved=0, reported=0, counted=0, dropped=0, overflow=0, lost=0)
        # w7351: reads past the minute's cap by (root, rootAt, session, image, folder): {root, rootAt, session, image, dir, sample, n}
        self.overs = {}

    # -- the daemon's lines
    def command(self, line):
        line = line.strip()
        if line.startswith('allow '):
            p = norm(line[6:])
            if p.startswith('/') and p != '/':  # "/" would allow everything; it is an exact entry
                self.allow.append(p)
        elif line.startswith('exact '):
            p = norm(line[6:])
            if p:
                self.exact.add(p)
        elif line.startswith('work '):
            self.work = norm(line[5:])
        elif line.startswith('roots'):
            self.set_roots(line[5:])
        elif line == 'stat':
            # the counts so far, without starting the minute again (the cap stays the minute's)
            self.stat_line(reset=False)

    def refuse(self, root, why):
        if root in self.refused:
            return
        self.refused.add(root)
        say(self.out, {'event': 'root-refused', 'root': root, 'why': why})

    def set_roots(self, text):
        want = {}
        for s in text.split():
            kv = s.split(':')
            if len(kv) == 2 and kv[0].isdigit() and kv[1].isdigit():
                want[int(kv[0])] = int(kv[1])
            else:
                self.refuse(s, 'no start time given')
        fresh = {}
        for pid, at in want.items():
            st = self.proc.stat(pid)
            if st is None:
                self.refuse(f'{pid}:{at}', 'no such process')
                continue
            ms = self.proc.start_ms(st[1])
            # machine/hostWatch.ts's window: 90 s before to 5 s after the host record's start time (w6728 N1)
            if not (at - 90000 <= ms <= at + 5000):
                self.refuse(f'{pid}:{at}', 'its process started at another time than its host')
            elif self.proc.uid(pid) != self.uid:
                self.refuse(f'{pid}:{at}', "its process runs as another account than the daemon's")
            else:
                fresh[pid] = (st[1], at)
        for pid in list(self.roots):
            if fresh.get(pid) != self.roots[pid]:
                del self.roots[pid]
                e = self.tracked.get(pid)
                if e is not None and e.root == pid:
                    del self.tracked[pid]
        added = [p for p in fresh if p not in self.roots]
        self.roots.update(fresh)
        for pid in added:
            st, at = fresh[pid]
            self.tracked[pid] = Entry(pid, at, st, self.proc.image(pid))
        if added:
            self.walk()

    # -- the walk: descendants of followed processes that are running now (at roots, at start, after lost proc events)
    def walk(self, orphans=False):
        table = {}
        for pid in self.proc.pids():
            st = self.proc.stat(pid)
            if st is not None:
                table[pid] = st
        kids = {}
        for pid, (ppid, _) in table.items():
            kids.setdefault(ppid, []).append(pid)
        todo = [p for p, e in self.tracked.items() if p in table and e.start == table[p][1]]
        while todo:
            parent = todo.pop()
            pe = self.tracked[parent]
            for c in kids.get(parent, []):
                cs = table[c][1]
                old = self.tracked.get(c)
                if old is not None and old.start == cs:
                    continue
                # a child starts at or after its parent; one that seems older holds a pid given out again
                if cs < (pe.start or 0) or self.proc.uid(c) != self.uid:
                    continue
                self.tracked[c] = Entry(pe.root, pe.root_at, cs, self.proc.image(c), pe.session)
                todo.append(c)
        if orphans:
            # a worker's tool whose host is gone (its shell exited, or it ran on through a daemon restart): one of the daemon's
            # uid in an agent's scope (machine/linuxScope.ts), the Linux form of winReadLog.cs's Low orphan (w6715)
            for pid, (_, st) in table.items():
                if pid in self.tracked or self.proc.uid(pid) != self.uid or not agent_scope(self.proc.cgroup(pid)):
                    continue
                if self.proc.stat(pid) != table[pid]:
                    continue
                self.tracked[pid] = Entry(0, 0, st, self.proc.image(pid), session_in(self.proc.environ(pid)))

    # -- the proc connector
    def on_fork(self, ptgid, ctgid):
        self.counts['procEvents'] += 1
        pe = self.tracked.get(ptgid)
        if pe is None or pe.gone:
            # a pid given out again to a process nobody follows: an entry left from a lost exit is its no more
            old = self.tracked.get(ctgid)
            if old is not None and old.root != ctgid:
                del self.tracked[ctgid]
            return
        st = self.proc.stat(ctgid)
        if st is not None and st[0] != ptgid:
            st = None  # a later holder's already: follow it by pid until its exit, by the fork's own word
        if st is not None and self.proc.uid(ctgid) not in (None, self.uid):
            return
        self.tracked[ctgid] = Entry(pe.root, pe.root_at, st[1] if st else None, self.proc.image(ctgid) if st else pe.image, pe.session)

    def on_exec(self, tgid):
        self.counts['procEvents'] += 1
        e = self.tracked.get(tgid)
        if e is not None and not e.gone:
            # the exec has done its opens by the time it says so: an exec open after this is the next exec's
            e.execing = False
            # the kernel's own link names a living process, whatever fanotify saw (a program on FUSE or another unwatched
            # file system, a memfd, a script's interpreter); gone (or a zombie), the name its exec's open gave stays
            exe = self.proc.exe(tgid)
            if exe:
                e.image = exe
            # its opens came first (opened): they are this exec's, and the next exec's open is not paired with this event
            e.proc_ok = bool(exe) and not e.opened
            e.opened = False

    def on_exec_open(self, pid, path):
        """w8178: an exec's open of its program (FAN_OPEN_EXEC), in fanotify's order before any open of the program's own, so a
        short program is named even when it exited before its fork and exec were handled (/proc/<pid>/exe gone with it).
        The first of an exec's opens names it (the program, or a script run by its #! line), unless the exec's proc event was
        handled first and read /proc, which names it already (a script then by its interpreter, as /proc says). The ELF
        loader's open names nothing: it is the first one an exec fanotify does not see (FUSE, a memfd) shows, and /proc names
        that program. A script run by #!/usr/bin/env is named by what env execs next (python3), a program of its own.
        Not told apart (rare, and the next exec, or a living process's proc event, names it right): an exec that fails after
        its open (a bad binary) names the process for the file it did not run; in a process with several threads, another
        thread's open between the program's and the loader's lets the loader's be taken as an exec's first (and ignored);
        after an exec fanotify did not see at all (a static program on FUSE), the next exec's open, if its proc event comes
        later and the process is gone by then, is taken as already named."""
        e = self.tracked.get(pid)
        if e is None or e.execing:
            return
        e.execing = True
        named, e.proc_ok = e.proc_ok, False
        if named:
            return  # its proc event came first and named it by /proc
        e.opened = True
        if not path or ELF_LOADER_RE.fullmatch(path.rsplit('/', 1)[-1]):
            return
        e.image = norm(path)

    def on_other_open(self, pid):
        e = self.tracked.get(pid)
        if e is not None:
            e.execing = False

    def on_uid(self, tgid, euid):
        self.counts['procEvents'] += 1
        e = self.tracked.get(tgid)
        if e is not None and euid != self.uid:
            # another account's now (a setuid program the host ran): not followed, nor anything it starts
            del self.tracked[tgid]

    def on_exit(self, tgid):
        self.counts['procEvents'] += 1
        e = self.tracked.get(tgid)
        if e is not None and not e.gone:
            # kept for its opens still on their way (fanotify and netlink are two queues), then dropped by expire()
            e.gone = self.now()
        self.roots.pop(tgid, None)

    def expire(self):
        t = self.now()
        for pid in [p for p, e in self.tracked.items() if e.gone and t - e.gone > GRACE_S]:
            del self.tracked[pid]

    def sweep(self):
        """Each minute: a followed pid whose process is gone, started at another time (its exit lost) or is no longer the
        daemon's uid (a setuid exec whose uid event was lost, w7106 I1) is dropped."""
        for pid, e in list(self.tracked.items()):
            if e.gone:
                continue
            st = self.proc.stat(pid)
            if st is None or (e.start is not None and st[1] != e.start) or self.proc.uid(pid) != self.uid:
                e.gone = self.now()

    # -- fanotify
    def follows(self, pid):
        e = self.tracked.get(pid)
        return e if e is not None and e.root != pid else None

    def allowed(self, p):
        if p in self.exact:
            return True
        for a in self.allow:
            if p == a or (p.startswith(a) and (a == '/' or p[len(a)] == '/')):
                return True
        return False

    def on_open(self, pid, path):
        e = self.follows(pid)
        if e is None or not path:
            return
        p = norm(path)
        if self.allowed(p):
            return
        key = (e.root, e.root_at, e.image, p)
        if key in self.seen:
            return
        if len(self.seen) >= SEEN_CAP:
            self.seen.clear()
        self.seen.add(key)  # before the cap, so a path past it is counted once, like a said one (w7351)
        if self.minute >= MAX_PER_MINUTE:
            self.count_over(e, p)
            return
        self.minute += 1
        self.counts['reported'] += 1
        say(self.out, {'event': 'read', 'root': e.root, 'rootAt': e.root_at, **self.session_of(e), 'pid': pid, 'image': e.image, 'path': p})

    @staticmethod
    def session_of(e):
        return {'session': e.session} if e.session else {}

    def count_over(self, e, p):
        d = os.path.dirname(p) or p
        k = (e.root, e.root_at, e.session, e.image, d)
        o = self.overs.get(k)
        if o is None:
            if len(self.overs) >= OVER_KEYS:
                self.counts['dropped'] += 1
                return
            o = self.overs[k] = {'event': 'over', 'root': e.root, 'rootAt': e.root_at, **self.session_of(e), 'image': e.image,
                                 'dir': d, 'n': 0, 'sample': p}
        o['n'] += 1
        self.counts['counted'] += 1

    def stat_line(self, reset=True):
        c = self.counts
        if reset:
            for o in self.overs.values():
                say(self.out, o)
            self.overs.clear()
        say(self.out, {'event': 'stat', **c, 'tracked': sum(1 for e in self.tracked.values() if not e.gone),
                       'roots': len(self.roots), 'marked': self.marked})
        if not reset:
            return
        for k in c:
            c[k] = 0
        self.minute = 0

    def hourly(self):
        self.seen.clear()
        self.refused.clear()


def norm(p):
    p = p.strip()
    if p.endswith(' (deleted)'):
        p = p[:-10]
    while len(p) > 1 and p.endswith('/'):
        p = p[:-1]
    return p


# ---- the kernel's interfaces ----------------------------------------------------------------------------------------

libc = ctypes.CDLL(None, use_errno=True)


def _err(what):
    e = ctypes.get_errno()
    return f'{what}: {errno.errorcode.get(e, e)} ({os.strerror(e)})'


class Fanotify:
    def __init__(self):
        libc.fanotify_init.argtypes = [ctypes.c_uint, ctypes.c_uint]
        libc.fanotify_mark.argtypes = [ctypes.c_int, ctypes.c_uint, ctypes.c_uint64, ctypes.c_int, ctypes.c_char_p]
        libc.open_by_handle_at.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
        libc.fstatfs.argtypes = [ctypes.c_int, ctypes.c_void_p]
        flags = FAN_CLASS_NOTIF | FAN_CLOEXEC | FAN_NONBLOCK | FAN_REPORT_FID | FAN_REPORT_DIR_FID | FAN_REPORT_NAME
        self.fd = libc.fanotify_init(flags, os.O_RDONLY | os.O_LARGEFILE)
        if self.fd < 0:
            raise OSError(_err('fanotify_init'))
        self.mounts = {}  # fsid bytes -> a read-only fd of that file system's folder, for open_by_handle_at
        self.marked = set()
        self.cache = {}
        self.notes = []

    def mark_all(self):
        """Marks every file system mounted now (once each); a new mount is marked at the next minute's call."""
        try:
            with open('/proc/self/mountinfo', 'rb') as f:
                lines = f.read().decode('utf-8', 'replace').splitlines()
        except OSError:
            return
        for line in lines:
            left, _, right = line.partition(' - ')
            parts, rest = left.split(), right.split()
            if len(parts) < 5 or not rest:
                continue
            target = parts[4].replace('\\040', ' ').replace('\\011', '\t').replace('\\012', '\n').replace('\\134', '\\')
            fstype = rest[0]
            if fstype in SKIP_FS or fstype.startswith('fuse.') or target in self.marked:
                continue
            self.marked.add(target)
            try:
                # a real (read-only) open of the folder, not O_PATH: open_by_handle_at refuses an O_PATH mount fd (EBADF; seen
                # in CI's root job, w7025). Opening a folder reads nothing in it.
                mfd = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
            except OSError:
                continue
            fsid = self.fsid(mfd)
            if fsid is None:
                os.close(mfd)
                continue
            if fsid in self.mounts:
                os.close(mfd)
                continue
            mask = FAN_OPEN | FAN_OPEN_EXEC | FAN_ONDIR
            t = target.encode()
            if libc.fanotify_mark(self.fd, FAN_MARK_ADD | FAN_MARK_FILESYSTEM, mask, AT_FDCWD, t) != 0 and \
                    libc.fanotify_mark(self.fd, FAN_MARK_ADD | FAN_MARK_MOUNT, mask, AT_FDCWD, t) != 0:
                self.notes.append(f'{target} ({fstype}) not marked: {_err("fanotify_mark")}')
                os.close(mfd)
                continue
            self.mounts[fsid] = mfd

    def fsid(self, fd):
        buf = ctypes.create_string_buffer(120)
        if libc.fstatfs(fd, buf) != 0:
            return None
        return buf.raw[56:64]

    def resolve(self, fsid, handle, name):
        """The path of a handle (and a name in it), by an O_PATH open: nothing is read and no device is opened."""
        key = (fsid, handle)
        d = self.cache.get(key)
        if d is None:
            mfd = self.mounts.get(fsid)
            if mfd is None:
                return None
            fd = libc.open_by_handle_at(mfd, ctypes.c_char_p(handle), O_PATH | os.O_CLOEXEC)
            if fd < 0:
                return None
            try:
                d = os.readlink(f'/proc/self/fd/{fd}')
            except OSError:
                d = None
            finally:
                os.close(fd)
            if d is None:
                return None
            if len(self.cache) >= PATH_CACHE:
                self.cache.clear()
            self.cache[key] = d
        if not name or name == '.':
            return d
        return d.rstrip('/') + '/' + name

    def events(self, buf):
        """(pid, fsid, handle, name, overflow, exec) for each event in one read (exec: an exec's open of its program)."""
        off, n = 0, len(buf)
        while off + 24 <= n:
            ev_len, _vers, _res, meta_len, mask, _fd, pid = struct.unpack_from('=IBBHQii', buf, off)
            if ev_len < 24 or off + ev_len > n:
                break
            if mask & FAN_Q_OVERFLOW:
                yield pid, None, None, None, True, False
            else:
                best = None
                i, end = off + meta_len, off + ev_len
                while i + 4 <= end:
                    itype, _pad, ilen = struct.unpack_from('=BBH', buf, i)
                    if ilen < 4 or i + ilen > end:
                        break
                    if itype in (INFO_FID, INFO_DFID_NAME, INFO_DFID):
                        fsid = bytes(buf[i + 4:i + 12])
                        hbytes = struct.unpack_from('=I', buf, i + 12)[0]
                        handle = bytes(buf[i + 12:i + 20 + hbytes])
                        name = None
                        if itype == INFO_DFID_NAME:
                            raw = bytes(buf[i + 20 + hbytes:i + ilen])
                            name = raw.split(b'\0', 1)[0].decode('utf-8', 'surrogateescape')
                        # the directory and name first: it names the path the program opened (a hard link's own name)
                        if best is None or itype == INFO_DFID_NAME:
                            best = (fsid, handle, name)
                    i += ilen
                if best is not None:
                    yield pid, best[0], best[1], best[2], False, bool(mask & FAN_OPEN_EXEC)
            off += ev_len


class ProcConnector:
    def __init__(self):
        self.s = socket.socket(socket.AF_NETLINK, socket.SOCK_DGRAM | socket.SOCK_CLOEXEC, NETLINK_CONNECTOR)
        self.s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 << 20)
        self.s.bind((0, CN_IDX_PROC))
        cn = struct.pack('=IIIIHH', CN_IDX_PROC, 1, 0, 0, 4, 0) + struct.pack('=I', PROC_CN_MCAST_LISTEN)
        self.s.send(struct.pack('=IHHII', 16 + len(cn), 3, 0, 0, 0) + cn)
        self.s.setblocking(False)

    def drain(self):
        """(events, lost): each (what, a, b) as the kernel said it; lost is True when its buffer overflowed."""
        out, lost = [], False
        while True:
            try:
                d = self.s.recv(65536)
            except BlockingIOError:
                return out, lost
            except OSError as e:
                if e.errno == errno.ENOBUFS:
                    lost = True
                    continue
                return out, lost
            off = 0
            while off + 16 <= len(d):
                nl_len = struct.unpack_from('=I', d, off)[0]
                if nl_len < 16 or off + nl_len > len(d):
                    break
                p = off + 16 + 20  # nlmsghdr, cn_msg
                if p + 16 <= off + nl_len:
                    what = struct.unpack_from('=I', d, p)[0]
                    body = p + 16
                    if what == PROC_EVENT_FORK:
                        _pp, ptgid, _cp, ctgid = struct.unpack_from('=IIII', d, body)
                        if _cp == ctgid:  # a new process, not a thread
                            out.append((what, ptgid, ctgid))
                    elif what in (PROC_EVENT_EXEC, PROC_EVENT_EXIT):
                        pid, tgid = struct.unpack_from('=II', d, body)
                        if pid == tgid:
                            out.append((what, tgid, 0))
                    elif what == PROC_EVENT_UID:
                        pid, tgid, _ruid, euid = struct.unpack_from('=IIII', d, body)
                        if pid == tgid:
                            out.append((what, tgid, euid))
                off += (nl_len + 3) & ~3


# ---- the run ---------------------------------------------------------------------------------------------------------

class Out:
    """Lines to the client (a socket or stdout); a write that fails ends the run."""

    def __init__(self, fd):
        self.fd = fd
        self.dead = False

    def write(self, b):
        if self.dead:
            return
        try:
            while b:
                n = os.write(self.fd, b)
                b = b[n:]
        except OSError:
            # a client that stopped reading for SO_SNDTIMEO (serve) ends its run: a line is never half written
            self.dead = True


def run(infd, outfd, uid, srv=None, take=None, late=0.0):
    """One client's run, until its input ends. Returns (why it ended, None). With srv (serve), each client that connects
    meanwhile is refused (take(srv, busy=True)): one that passed the peer check never replaces the live one (w7106 L1), and a
    daemon that restarts gets in once its old connection closes, which its exit does by itself."""
    out = Out(outfd)
    proc = Proc()
    tr = Tracker(uid, proc, out)
    try:
        fan = Fanotify()
    except OSError as e:
        say(out, {'event': 'error', 'why': str(e)})
        return 'fanotify', None
    try:
        pc = ProcConnector()
    except OSError as e:
        os.close(fan.fd)
        say(out, {'event': 'error', 'why': f'the proc connector: {e}'})
        return 'netlink', None
    fan.mark_all()
    tr.marked = len(fan.mounts)
    for n in fan.notes:
        say(out, {'event': 'trace', 'msg': n})
    tr.walk(orphans=True)
    say(out, {'event': 'ready'})
    pending = b''
    buf = bytearray(256 * 1024)
    next_min = time.monotonic() + 60
    next_hour = time.monotonic() + 3600
    try:
        while not out.dead:
            r, _, _ = select.select([infd, fan.fd, pc.s] + ([srv] if srv else []), [], [], 1.0)
            if srv in r:
                # each new client is answered at once, so none can fill the backlog and keep the daemon from coming back
                take(srv, True)
            if infd in r:
                try:
                    chunk = os.read(infd, 65536)
                except BlockingIOError:
                    chunk = b'?'
                except OSError:
                    chunk = b''
                if not chunk:
                    return 'its client ended', None
                if chunk != b'?':
                    pending += chunk
                    if len(pending) > 4 << 20:
                        return 'a line over 4 MB', None
                    while b'\n' in pending:
                        line, pending = pending.split(b'\n', 1)
                        tr.command(line.decode('utf-8', 'surrogateescape'))
            batch = []
            if fan.fd in r:
                try:
                    n = os.readv(fan.fd, [buf])
                except BlockingIOError:
                    n = 0
                batch = list(fan.events(memoryview(buf)[:n]))
            if late and batch:
                # --late-ms (root tests only, w8178): a loaded machine's late loop, so a short program has exited and been
                # reaped before its fork and exec are handled
                time.sleep(late)
            # after the read, so every fork that came before an open in it is known (the fork is said before the child runs)
            evs, lost = pc.drain()
            if lost:
                tr.counts['lost'] += 1
                tr.walk()
            exits = []
            for what, a, b in evs:
                if what == PROC_EVENT_FORK:
                    tr.on_fork(a, b)
                elif what == PROC_EVENT_EXEC:
                    tr.on_exec(a)
                elif what == PROC_EVENT_UID:
                    tr.on_uid(a, b)
                else:
                    exits.append(a)
            for pid, fsid, handle, name, overflow, exe in batch:
                if overflow:
                    tr.counts['lost'] += 1
                    continue
                tr.counts['fileEvents'] += 1
                if pid not in tr.tracked:
                    continue
                followed = tr.follows(pid) is not None
                # a path only for what needs one: a host's own opens are not resolved (its execs are, for its children's name)
                p = fan.resolve(fsid, handle, name) if exe or followed else None
                if exe:
                    # in order with the opens: the exec's program names the opens after it (w8178)
                    tr.on_exec_open(pid, p)
                else:
                    tr.on_other_open(pid)
                if not followed:
                    continue
                tr.counts['followedOpens'] += 1
                if p is None:
                    tr.counts['unresolved'] += 1
                tr.on_open(pid, p)
            for pid in exits:
                tr.on_exit(pid)
            tr.expire()
            t = time.monotonic()
            if t >= next_min:
                next_min = t + 60
                tr.sweep()
                fan.mark_all()
                tr.marked = len(fan.mounts)
                tr.stat_line()
            if t >= next_hour:
                next_hour = t + 3600
                tr.hourly()
    finally:
        for fd in fan.mounts.values():
            os.close(fd)
        os.close(fan.fd)
        pc.s.close()
    return 'its client stopped reading', None


def peer_ok(conn, uid, unit, proc):
    """Why a client is refused, or None: the daemon's uid, no no_new_privs (no fenced worker), the daemon's own cgroup.
    w7106 L2: /proc/<pid> is read after accept, so where the kernel gives a pidfd of the connecting process (6.5+) it is
    asked after the reads whether that process still lives: if it does, its pid was not given out again in between."""
    try:
        pid, puid, _gid = struct.unpack('=iII', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    except OSError as e:
        return f'no peer credentials: {e}'
    pidfd = None
    try:
        pidfd = conn.getsockopt(socket.SOL_SOCKET, SO_PEERPIDFD)
    except OSError:
        pass
    try:
        why = peer_why(pid, puid, uid, unit, proc)
        if why is None and pidfd is not None:
            try:
                signal.pidfd_send_signal(pidfd, 0)
            except ProcessLookupError:
                why = f'pid {pid} exited before its check ended (its pid may have been given out again)'
            except (OSError, AttributeError):
                pass
        return why
    finally:
        if pidfd is not None:
            os.close(pidfd)


def peer_why(pid, puid, uid, unit, proc):
    if puid != uid:
        return f'uid {puid}, not the daemon\'s {uid}'
    nnp = proc.nnp(pid)
    if nnp is not False:
        return f'pid {pid} has no_new_privs (a fenced worker)' if nnp else f'pid {pid} could not be read'
    cg = proc.cgroup(pid)
    if cg.rsplit('/', 1)[-1] != unit:
        return f'pid {pid} runs in {cg or "no cgroup"}, not the daemon\'s unit {unit}'
    return None


def serve(uid, unit, path=SOCKET):
    proc = Proc()
    d = os.path.dirname(path)
    st = os.lstat(d)
    if st.st_uid != 0 or st.st_mode & 0o022 or not os.path.isdir(d) or os.path.islink(d):
        print(f'{d} must be a folder only root writes (systemd RuntimeDirectory=)', file=sys.stderr)
        return 1
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    old = os.umask(0o077)
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    srv.bind(path)
    os.umask(old)
    os.chown(path, uid, -1)
    srv.listen(16)

    def take(srv, busy=False):
        """The next client, when the peer check passes and none is served; anyone else is told so and closed."""
        try:
            conn, _ = srv.accept()
        except OSError:
            return None
        why = peer_ok(conn, uid, unit, proc)
        if busy and not why:
            print('refused a client of the daemon\'s unit: another is being served', file=sys.stderr, flush=True)
            try:
                conn.settimeout(1)
                conn.sendall(b'{"event":"refused","why":"busy"}\n')
            except OSError:
                pass
            conn.close()
            return None
        if why:
            print(f'refused a client: {why}', file=sys.stderr, flush=True)
            try:
                conn.settimeout(1)
                conn.sendall(b'{"event":"refused"}\n')
            except OSError:
                pass
            conn.close()
            return None
        conn.setblocking(True)
        conn.setsockopt(socket.SOL_SOCKET, socket.SO_SNDTIMEO, struct.pack('=qq', 10, 0))
        return conn

    print(f'serving {path} for uid {uid}, unit {unit}', file=sys.stderr, flush=True)
    conn = None
    while True:
        while conn is None:
            conn = take(srv)
        say(Out(conn.fileno()), {'event': 'hello', 'protocol': PROTOCOL})
        # one client at a time: the next is taken once this one ends (a restarted daemon's old connection closes as it exits)
        try:
            ended, nxt = run(conn.fileno(), conn.fileno(), uid, srv, take)
        finally:
            conn.close()
        print(f'client ended: {ended}', file=sys.stderr, flush=True)
        conn = nxt


# ---- the selftest ----------------------------------------------------------------------------------------------------

class FakeProc(Proc):
    def __init__(self):
        self.hz = 100
        self.btime = 1_000_000
        self.t = {}  # pid -> [ppid, start ticks, uid, image]

    def stat(self, pid):
        p = self.t.get(pid)
        return (p[0], p[1]) if p else None

    def uid(self, pid):
        p = self.t.get(pid)
        return p[2] if p else None

    def image(self, pid):
        p = self.t.get(pid)
        return p[3] if p else ''

    def exe(self, pid):
        return self.image(pid)

    def environ(self, pid):
        p = self.t.get(pid)
        return p[5] if p and len(p) > 5 else None

    def cgroup(self, pid):
        p = self.t.get(pid)
        return p[4] if p and len(p) > 4 else ''

    def pids(self):
        return list(self.t)


class Lines:
    def __init__(self):
        self.lines = []

    def write(self, b):
        self.lines.extend(json.loads(x) for x in b.decode().splitlines())


def selftest():
    fails = []

    def check(ok, what):
        if not ok:
            fails.append(what)

    clock = [100.0]
    P = FakeProc()
    out = Lines()
    tr = Tracker(1000, P, out, now=lambda: clock[0])
    for line in ('allow /usr', 'allow /home/w/ffw', 'exact /', 'work /home/w/ffw'):
        tr.command(line)
    ms = lambda ticks: P.start_ms(ticks)  # noqa: E731
    P.t[10] = [1, 500, 1000, '/usr/bin/node']
    tr.command(f'roots 10:{ms(500)}')
    check(10 in tr.roots, 'a root at its own start time is taken')
    tr.on_open(10, '/home/w/.ssh/id_ed25519')
    check(not out.lines, "the host's own opens are not reported")
    # a short tool: forked, opened, exited before its opens are handled (the fork comes first; the exit's grace keeps it)
    P.t[11] = [10, 510, 1000, '/usr/bin/cat']
    tr.on_fork(10, 11)
    del P.t[11]
    tr.on_exit(11)
    tr.on_open(11, '/home/w/.ssh/id_ed25519')
    check(any(m.get('path') == '/home/w/.ssh/id_ed25519' and m.get('pid') == 11 and m.get('image') == '/usr/bin/cat' for m in out.lines), 'a short tool\'s late open is reported')
    clock[0] += GRACE_S + 1
    tr.expire()
    check(11 not in tr.tracked, 'an exited tool is dropped after its grace')
    # the pid given out again to a person's program: never followed
    P.t[11] = [2, 900, 1000, '/usr/bin/firefox']
    tr.on_fork(2, 11)
    n = len(out.lines)
    tr.on_open(11, '/home/w/.mozilla/x')
    check(len(out.lines) == n, "a reused pid is a person's process, not followed")
    # a lost exit then a reused pid: the sweep finds another start time
    P.t[12] = [10, 520, 1000, '/usr/bin/git']
    tr.on_fork(10, 12)
    P.t[12] = [3, 950, 1000, '/usr/bin/slack']
    tr.sweep()
    clock[0] += GRACE_S + 1
    tr.expire()
    check(12 not in tr.tracked, "the sweep drops a pid whose process started at another time")
    # w7106 I1: a setuid exec whose uid event was lost: the sweep drops it too
    P.t[14] = [10, 540, 1000, '/usr/bin/sh']
    tr.on_fork(10, 14)
    P.t[14] = [10, 540, 0, '/usr/bin/sudo']
    tr.sweep()
    clock[0] += GRACE_S + 1
    tr.expire()
    check(14 not in tr.tracked, "the sweep drops a pid that is no longer the daemon's uid")
    # a reused pid's fork from an unfollowed parent drops what a lost exit left
    P.t[13] = [10, 530, 1000, '/usr/bin/ls']
    tr.on_fork(10, 13)
    P.t[13] = [4, 960, 1000, '/usr/bin/discord']
    tr.on_fork(4, 13)
    check(13 not in tr.tracked, "an unfollowed parent's fork on a followed pid drops it")
    # another account: not followed (w7008 L2), at the fork and as a root
    P.t[14] = [10, 540, 0, '/usr/bin/sudo']
    tr.on_fork(10, 14)
    check(14 not in tr.tracked, "a child of another account is not followed")
    P.t[15] = [1, 600, 0, '/usr/sbin/sshd']
    tr.command(f'roots 10:{ms(500)} 15:{ms(600)}')
    check(15 not in tr.roots and any(m.get('event') == 'root-refused' and '15:' in m.get('root', '') for m in out.lines), "a root of another account is refused")
    P.t[16] = [10, 545, 1000, '/usr/bin/bash']
    tr.on_fork(10, 16)
    tr.on_uid(16, 0)
    check(16 not in tr.tracked, "a process whose uid changed away is dropped")
    # a root whose pid started at another time than its host
    P.t[20] = [1, 5000, 1000, '/usr/bin/node']
    tr.command(f'roots 10:{ms(500)} 20:{ms(500)}')
    check(20 not in tr.roots, 'a root that started at another time is refused')
    # the walk: children running when a root is named, older-looking children not taken
    P.t[30] = [1, 700, 1000, '/usr/bin/node']
    P.t[31] = [30, 710, 1000, '/usr/bin/bash']
    P.t[32] = [31, 720, 1000, '/usr/bin/python3']
    P.t[33] = [30, 690, 1000, '/usr/bin/old']
    tr.command(f'roots 10:{ms(500)} 30:{ms(700)}')
    check(31 in tr.tracked and 32 in tr.tracked and tr.tracked[32].root == 30, 'the walk follows the tree below a new root')
    check(33 not in tr.tracked, 'a child older than its parent is not taken')
    # allowlist and dedupe
    n = len(out.lines)
    tr.on_open(32, '/usr/lib/x.so')
    tr.on_open(32, '/home/w/ffw/sandboxes/a')
    tr.on_open(32, '/')
    check(len(out.lines) == n, 'allowed paths are not reported')
    tr.on_open(32, '/home/w/ffwx/secret')
    tr.on_open(32, '/home/w/ffwx/secret')
    check(len(out.lines) == n + 1, 'a sibling of an allowed folder is reported, once')
    # a root the daemon no longer names: its descendants stay followed
    tr.command(f'roots 10:{ms(500)}')
    check(30 not in tr.tracked and 31 in tr.tracked, "a dropped root's descendants stay followed")
    # orphans in an agent's scope, at start
    P.t[40] = [1, 800, 1000, '/usr/bin/sleep', '/user.slice/user-1000.slice/user@1000.service/app.slice/ffw-agent-abc-x.scope']
    P.t[41] = [1, 810, 1000, '/usr/bin/spotify', '/user.slice/user-1000.slice/user@1000.service/app.slice/spotify.scope']
    tr.walk(orphans=True)
    check(40 in tr.tracked and tr.tracked[40].root == 0 and 41 not in tr.tracked, "only an agent scope's orphan is followed")
    # the cap
    tr.minute = MAX_PER_MINUTE
    n = len(out.lines)
    tr.on_open(32, '/home/w/flood/1.bin')
    tr.on_open(32, '/home/w/flood/2.bin')
    tr.on_open(32, '/home/w/flood/2.bin')
    tr.on_open(32, '/home/w/other/3.bin')
    check(len(out.lines) == n and tr.counts['counted'] == 3 and tr.counts['dropped'] == 0, 'past the minute cap a read is counted once, not said (w7351)')
    tr.stat_line()
    overs = [m for m in out.lines[n:] if m.get('event') == 'over']
    check(len(overs) == 2 and out.lines[-1]['event'] == 'stat', 'the minute says one over line a folder, before its stat line')
    check({'dir': '/home/w/flood', 'n': 2, 'sample': '/home/w/flood/1.bin', 'root': tr.tracked[32].root, 'rootAt': tr.tracked[32].root_at, 'image': '/usr/bin/python3'}.items() <= overs[0].items()
          and 'session' not in overs[0], "two reads in one folder are n 2 with the first path as sample, and a live host's reads carry no session")
    check(overs[1]['dir'] == '/home/w/other' and overs[1]['n'] == 1, 'a read in another folder is its own over line')
    check(out.lines[-1]['counted'] == 3 and tr.minute == 0 and not tr.overs and tr.counts['counted'] == 0, "the stat counts them and the minute starts its cap again")
    n = len(out.lines)
    tr.on_open(32, '/home/w/after')
    check(len(out.lines) == n + 1 and out.lines[-1]['event'] == 'read', 'the cap is reset after the minute')
    tr.minute = MAX_PER_MINUTE
    for i in range(OVER_KEYS + 2):
        tr.on_open(32, f'/home/w/d{i}/x')
    check(len(tr.overs) == OVER_KEYS and tr.counts['counted'] == OVER_KEYS and tr.counts['dropped'] == 2, 'past OVER_KEYS folders a read is only counted as dropped')
    tr.stat_line()
    tr.minute = 0
    # w7351: an orphan's FF_SESSION_ID (its environment's, when plausible) is its descendants' too, and names the session in its lines
    P.t[50] = [1, 820, 1000, '/usr/bin/git', '/user.slice/user-1000.slice/user@1000.service/app.slice/ffw-agent-abc-x.scope', b'A=1\0FF_SESSION_ID=sess-x\0B=2\0']
    P.t[51] = [50, 830, 1000, '/bin/cat']
    P.t[52] = [1, 840, 1000, '/usr/bin/odd', '/user.slice/user-1000.slice/user@1000.service/app.slice/ffw-agent-abc-x.scope', b'FF_SESSION_ID=a b\0']
    tr.walk(orphans=True)
    tr.on_fork(50, 51)
    check(tr.tracked[50].session == 'sess-x' and tr.tracked[51].session == 'sess-x', "an orphan carries its FF_SESSION_ID and its child inherits it")
    check(tr.tracked[52].session is None and tr.tracked[40].session is None, 'an odd or missing FF_SESSION_ID names no session')
    tr.on_open(50, '/home/w/orphan.txt')
    tr.on_open(51, '/home/w/child.txt')
    check(any(m.get('path') == '/home/w/orphan.txt' and m.get('root') == 0 and m.get('session') == 'sess-x' and list(m)[:4] == ['event', 'root', 'rootAt', 'session'] for m in out.lines), "an orphan's read line carries its session after rootAt")
    check(any(m.get('path') == '/home/w/child.txt' and m.get('session') == 'sess-x' for m in out.lines), "and its child's")
    tr.minute = MAX_PER_MINUTE
    tr.on_open(51, '/home/w/flood/c.txt')
    tr.stat_line()
    check(any(m.get('event') == 'over' and m.get('session') == 'sess-x' and m.get('dir') == '/home/w/flood' for m in out.lines), "an orphan's over line carries its session")
    check(session_in(b'FF_SESSION_ID=x.y_z\0') == 'x.y_z' and session_in(b'XFF_SESSION_ID=a\0') is None and session_in(b'FF_SESSION_ID=\0') is None
          and session_in(b'FF_SESSION_ID=' + b'a' * 65) is None and session_in(None) is None, 'FF_SESSION_ID is 1 to 64 of letters, digits, ".", "_" and "-"')
    # the socket's peer check: the daemon's uid, no no_new_privs, the daemon's unit in that uid's manager
    class PeerProc:
        def __init__(self, nnp, cg):
            self.v = (nnp, cg)

        def nnp(self, pid):
            return self.v[0]

        def cgroup(self, pid):
            return self.v[1]
    unit = 'com.fffactory.daemon.service'
    good = '/user.slice/user-1000.slice/user@1000.service/app.slice/com.fffactory.daemon.service'
    check(peer_why(5, 1000, 1000, unit, PeerProc(False, good)) is None, 'the daemon passes the peer check')
    check(peer_why(5, 1001, 1000, unit, PeerProc(False, good)), 'another uid is refused')
    check(peer_why(5, 1000, 1000, unit, PeerProc(True, good)), 'a fenced worker (no_new_privs) is refused')
    check(peer_why(5, 1000, 1000, unit, PeerProc(None, good)), 'a peer whose status cannot be read is refused')
    check(peer_why(5, 1000, 1000, unit, PeerProc(False, good.replace('com.fffactory.daemon.service', 'ffw-agent-x-y.scope'))), "an agent's scope is refused")
    check(peer_why(5, 1000, 1000, unit, PeerProc(False, good + '/sub')), 'a sub-cgroup below the unit is refused')
    # the fanotify record parser: a DFID_NAME record names the folder's handle and the name
    rec_handle = struct.pack('=Ii', 8, 1) + b'\x01' * 8
    info = struct.pack('=BBH', INFO_DFID_NAME, 0, 4 + 8 + len(rec_handle) + 6) + b'F' * 8 + rec_handle + b'a.txt\0'
    meta = struct.pack('=IBBHQii', 24 + len(info), 3, 0, 24, FAN_OPEN, -1, 4242)
    evs = list(Fanotify.events(None, memoryview(meta + info)))
    check(evs == [(4242, b'F' * 8, rec_handle, 'a.txt', False, False)], f'the fanotify record parses: {evs}')
    meta = struct.pack('=IBBHQii', 24 + len(info), 3, 0, 24, FAN_OPEN | FAN_OPEN_EXEC, -1, 4242)
    evs = list(Fanotify.events(None, memoryview(meta + info)))
    check(evs == [(4242, b'F' * 8, rec_handle, 'a.txt', False, True)], f'an exec\'s open is told apart: {evs}')
    # w8178: a short cat that exited and was reaped before its fork and exec were handled (a loaded machine's late loop):
    # its exec's open, in fanotify's order before its own opens, names it, not the forking shell
    out.lines.clear()
    LD = '/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2'
    P.t[60] = [1, 3000, 1000, '/usr/bin/dash']
    tr.command(f'roots 60:{ms(3000)}')
    tr.on_fork(60, 61)  # the child is gone: no /proc of it
    tr.on_exec(61)
    tr.on_exit(61)
    check(tr.tracked[61].image == '/usr/bin/dash', 'a gone child has its parent\'s image until its exec\'s open')
    tr.on_exec_open(61, '/usr/bin/cat')
    tr.on_exec_open(61, LD)
    tr.on_other_open(61)
    tr.on_open(61, '/home/w/secret.txt')
    check([m.get('image') for m in out.lines if m.get('path') == '/home/w/secret.txt'] == ['/usr/bin/cat'], f'a gone cat (usual order) is named by its exec, not the loader: {out.lines}')
    # the late order (its opens read a batch before its proc event), gone by then: named by its open too
    tr.on_fork(60, 64)
    tr.on_exec_open(64, '/usr/bin/cat')
    tr.on_exec_open(64, LD)
    tr.on_other_open(64)
    check(tr.tracked[64].image == '/usr/bin/cat', f'a cat whose opens come first is named by them: {tr.tracked[64].image}')
    tr.on_exec(64)
    check(tr.tracked[64].image == '/usr/bin/cat', 'and its proc event, with /proc gone, keeps that name')
    # a living process in either order is named by /proc, as before w8178: a script by its interpreter
    P.t[62] = [60, 3010, 1000, '/usr/bin/bash']
    tr.on_fork(60, 62)
    tr.on_exec_open(62, '/home/w/ffw/run.sh')
    tr.on_exec_open(62, '/usr/bin/bash')
    tr.on_exec_open(62, LD)
    tr.on_other_open(62)
    check(tr.tracked[62].image == '/home/w/ffw/run.sh', 'a script whose opens come first is named by them until its proc event')
    tr.on_exec(62)
    check(tr.tracked[62].image == '/usr/bin/bash', f'its proc event names it by /proc: {tr.tracked[62].image}')
    tr.on_exec(62)
    tr.on_exec_open(62, '/home/w/ffw/run.sh')
    tr.on_exec_open(62, '/usr/bin/bash')
    tr.on_other_open(62)
    check(tr.tracked[62].image == '/usr/bin/bash', f'a script in the usual order keeps /proc\'s name: {tr.tracked[62].image}')
    # a dynamic program fanotify does not see (FUSE, a memfd): only the loader's open is an exec open; /proc names it in
    # either order, and the loader never does (w8239's review)
    P.t[63] = [60, 3020, 1000, '/usr/bin/git']
    tr.on_fork(60, 63)
    tr.on_exec(63)
    tr.on_exec_open(63, '/usr/bin/git')
    tr.on_other_open(63)
    P.t[63][3] = '/mnt/fuse/tool'
    tr.on_exec(63)
    tr.on_exec_open(63, LD)
    tr.on_other_open(63)
    check(tr.tracked[63].image == '/mnt/fuse/tool', f'usual order: a FUSE program is named by /proc, not the loader: {tr.tracked[63].image}')
    P.t[63][3] = '/memfd:x (deleted)'
    tr.on_exec_open(63, LD)
    tr.on_other_open(63)
    check(tr.tracked[63].image == '/mnt/fuse/tool', f'late order: the loader\'s open names nothing: {tr.tracked[63].image}')
    tr.on_exec(63)
    check(tr.tracked[63].image == '/memfd:x (deleted)', f'late order: its proc event names it by /proc: {tr.tracked[63].image}')
    # an unseen static program (no exec open at all), then a later exec in the usual order: /proc names both
    P.t[63][3] = '/mnt/fuse/static'
    tr.on_exec(63)
    check(tr.tracked[63].image == '/mnt/fuse/static', 'an unseen static program is named by /proc')
    P.t[63][3] = '/usr/bin/ssh'
    tr.on_exec(63)
    tr.on_exec_open(63, '/usr/bin/ssh')
    tr.on_other_open(63)
    check(tr.tracked[63].image == '/usr/bin/ssh', 'and the next exec too')
    # #!/usr/bin/env python3: two exec events in one drain, then env's opens and python3's: named python3, and no state
    # left over, so a later static program on FUSE is named by /proc (w8239's note)
    P.t[63][3] = '/usr/bin/python3'
    tr.on_exec(63)
    tr.on_exec(63)
    tr.on_exec_open(63, '/usr/bin/env')
    tr.on_exec_open(63, LD)
    tr.on_other_open(63)
    tr.on_exec_open(63, '/usr/bin/python3')
    tr.on_exec_open(63, LD)
    tr.on_other_open(63)
    check(tr.tracked[63].image == '/usr/bin/python3', f'an env script is named for what env runs: {tr.tracked[63].image}')
    P.t[63][3] = '/mnt/fuse/static'
    tr.on_exec(63)
    check(tr.tracked[63].image == '/mnt/fuse/static' and not tr.tracked[63].execing, 'after it, an unseen static program is named by /proc')
    # a program that execs again before any other open (a static wrapper), gone by its proc events: its second exec's
    # open names it (the first exec's proc event ended the first one's opens)
    tr.on_fork(60, 65)
    tr.on_exec_open(65, '/home/w/ffw/wrapper')
    tr.on_exec(65)
    tr.on_exec_open(65, '/usr/bin/ssh')
    tr.on_exec(65)
    tr.on_other_open(65)
    check(tr.tracked[65].image == '/usr/bin/ssh', f'an exec right after an exec is named by its own open: {tr.tracked[65].image}')
    # an exec open with no path (its handle not resolved): the loader after it names nothing either
    tr.on_fork(60, 66)
    tr.on_exec_open(66, None)
    tr.on_exec_open(66, LD)
    tr.on_other_open(66)
    check(tr.tracked[66].image == '/usr/bin/dash', f'an unnamed exec open leaves the name as it was: {tr.tracked[66].image}')
    # dash -c '...; cat': both execs late (each one's opens a batch before its proc event), the shell's while it lives, the
    # cat's once it is gone: the cat is named by its open, not left at the shell's (w8178's symptom; review 3)
    P.t[67] = [60, 3030, 1000, '/usr/bin/dash']
    tr.on_fork(60, 67)
    tr.on_exec_open(67, '/usr/bin/dash')
    tr.on_exec_open(67, LD)
    tr.on_other_open(67)
    tr.on_exec(67)
    check(tr.tracked[67].image == '/usr/bin/dash' and not tr.tracked[67].proc_ok, 'a late exec of a living process leaves no flag for the next')
    tr.on_exec_open(67, '/usr/bin/cat')
    tr.on_exec_open(67, LD)
    tr.on_other_open(67)
    del P.t[67]
    tr.on_exec(67)
    check(tr.tracked[67].image == '/usr/bin/cat', f'a second late exec, gone by its proc event, is named by its open: {tr.tracked[67].image}')
    # a late exec, then one in the usual order: /proc names the second, its open is paired with it
    P.t[68] = [60, 3040, 1000, '/usr/bin/bash']
    tr.on_fork(60, 68)
    tr.on_exec_open(68, '/home/w/ffw/run.sh')
    tr.on_other_open(68)
    tr.on_exec(68)
    P.t[68][3] = '/usr/bin/python3'
    tr.on_exec(68)
    tr.on_exec_open(68, '/home/w/ffw/x.py')
    tr.on_exec_open(68, '/usr/bin/python3')
    tr.on_other_open(68)
    check(tr.tracked[68].image == '/usr/bin/python3' and not tr.tracked[68].opened and not tr.tracked[68].proc_ok, f'a late exec then a usual one: /proc names it: {tr.tracked[68].image}')
    check(all(ELF_LOADER_RE.fullmatch(n) for n in ('ld-linux-x86-64.so.2', 'ld-linux-aarch64.so.1', 'ld-linux.so.2', 'ld-musl-x86_64.so.1', 'ld64.so.2', 'ld.so.1', 'ld-2.31.so'))
          and not any(ELF_LOADER_RE.fullmatch(n) for n in ('ld', 'ldd', 'ld.so.conf', 'libld.so', 'cat')), 'the ELF loaders are told apart by name')
    # w7367: the instance's socket (--socket) is one of ffw-readlog's own folders and nothing else
    check(all(SOCKET_RE.fullmatch(p) for p in (SOCKET, '/run/ffw-readlog-light-tree/readlog.sock', '/run/ffw-readlog-a/readlog.sock', '/run/ffw-readlog-' + 'a' * 32 + '/readlog.sock')), 'the main and the instances\' sockets are accepted')
    check(not any(SOCKET_RE.fullmatch(p) for p in ('/run/ffw-readlog-/readlog.sock', '/run/ffw-readlog--x/readlog.sock', '/run/ffw-readlog-X/readlog.sock', '/run/ffw-readlog-' + 'a' * 33 + '/readlog.sock',
                                               '/run/ffw-readlog-a/b/readlog.sock', '/run/ffw-readlog-a/../x/readlog.sock', '/run/ffw-readlog/other.sock', '/run/other/readlog.sock',
                                               '/tmp/ffw-readlog/readlog.sock', '/run/ffw-readlog-a.b/readlog.sock', '/run/ffw-readlog-a/readlog.sock\n', '')), 'any other path is refused')
    print(json.dumps({'event': 'selftest', 'failed': fails}))
    return 1 if fails else 0


def main(argv):
    if argv[:1] == ['--selftest']:
        return selftest()
    args = dict(zip(argv[1::2], argv[2::2])) if argv else {}
    try:
        uid = int(args.get('--uid', ''))
    except ValueError:
        uid = -1
    if argv[:1] == ['--serve'] and uid >= 0 and args.get('--unit'):
        sock = args.get('--socket', SOCKET)
        if not SOCKET_RE.fullmatch(sock):
            print(f'--socket must be /run/ffw-readlog[-name]/readlog.sock, not {sock}', file=sys.stderr)
            return 2
        return serve(uid, args['--unit'], sock)
    if argv[:1] == ['--stdio'] and uid >= 0:
        os.set_blocking(1, True)
        try:
            late = min(max(int(args.get('--late-ms', '0')), 0), 5000) / 1000
        except ValueError:
            late = 0.0
        run(0, 1, uid, late=late)
        return 0
    print('usage: linuxReadLog.py --serve --uid <uid> --unit <unit> [--socket <path>] | --stdio --uid <uid> [--late-ms <n>] | --selftest', file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))

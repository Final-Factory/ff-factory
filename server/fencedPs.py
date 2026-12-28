"""`ps` for a test behind the worker fence on a Mac, which refuses the real one (setuid root): server/testProcs.ts fencedPs.

    fencedPs.py <root pid> <marker> <ps arguments>

It reads the running processes from the kernel, as ps does (KERN_PROCARGS2, proc_pidinfo), and prints ps's columns. It shows
only <root pid>, which is the test, its descendants, and, with a <marker> that is not empty, the processes with that text in
their arguments or environment: those of the test whose parent has ended.

Like ps -E without root, it sees no environment of Apple's own programs (/bin/sh, /bin/sleep). Its `stat` says S for every
sleeping process, where ps has I after 20 s. An option or a column it does not know is an error, never a guess.
server/leftovers.test.ts holds it against the real ps where that runs.
"""
import ctypes
import struct
import sys
import time

CTL_KERN, KERN_PROCARGS2 = 1, 49
PROC_PIDTBSDINFO, BSDINFO_SIZE = 3, 136
PROC_PIDTASKINFO, TASKINFO_SIZE = 4, 96
SSTOP, SZOMB = 4, 5
VIS_TAB, VIS_NL, VIS_NOSLASH = 0x08, 0x10, 0x40
FLAG_SESSION_LEADER, FLAG_CONTROLLING_TTY = 0x20, 0x80
libc = ctypes.CDLL(None, use_errno=True)


def pid_info(pid, flavor, size, arg=0):
    buf = ctypes.create_string_buffer(size)
    return buf.raw if libc.proc_pidinfo(pid, flavor, ctypes.c_uint64(arg), buf, size) == size else None


def bsd_info(pid):
    # arg 1: a zombie too
    raw = pid_info(pid, PROC_PIDTBSDINFO, BSDINFO_SIZE, 1)
    if raw is None:
        return None
    return {
        "pid": pid,
        "flags": struct.unpack_from("=I", raw, 0)[0],
        "status": struct.unpack_from("=I", raw, 4)[0],
        "ppid": struct.unpack_from("=I", raw, 16)[0],
        "uid": struct.unpack_from("=I", raw, 20)[0],
        "ruid": struct.unpack_from("=I", raw, 28)[0],
        "pgid": struct.unpack_from("=I", raw, 100)[0],
        "tpgid": struct.unpack_from("=I", raw, 112)[0],
        "nice": struct.unpack_from("=i", raw, 116)[0],
        "start": struct.unpack_from("=Q", raw, 120)[0],
    }


def all_pids():
    buf = (ctypes.c_int * (libc.proc_listallpids(None, 0) + 256))()
    return list(buf[: libc.proc_listallpids(buf, ctypes.sizeof(buf))])


def args_and_env(pid):
    mib = (ctypes.c_int * 3)(CTL_KERN, KERN_PROCARGS2, pid)
    size = ctypes.c_size_t(0)
    if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0):
        return [], []
    buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0):
        return [], []
    raw = buf.raw[: size.value]
    argc = struct.unpack_from("=i", raw)[0]
    words = raw[raw.index(b"\0", 4) :].lstrip(b"\0").split(b"\0")
    env = words[argc:]
    # An empty string ends the environment; the kernel's own strings for dyld follow it.
    return words[:argc], env[: env.index(b"")] if b"" in env else env


def clock(seconds):
    m, s = divmod(int(seconds), 60)
    h, m = divmod(m, 60)
    d, h = divmod(h, 24)
    return (f"{d:02}-" if d else "") + (f"{h:02}:" if d or h else "") + f"{m:02}:{s:02}"


def cpu_time(pid):
    raw = pid_info(pid, PROC_PIDTASKINFO, TASKINFO_SIZE)
    ticks = sum(struct.unpack_from("=2Q", raw, 16)) if raw else 0
    base = (ctypes.c_uint32 * 2)()
    libc.mach_timebase_info(base)
    seconds = ticks * base[0] / base[1] / 1e9
    return f"{int(seconds // 60)}:{seconds % 60:05.2f}"


def rss_kib(pid):
    raw = pid_info(pid, PROC_PIDTASKINFO, TASKINFO_SIZE)
    return struct.unpack_from("=Q", raw, 8)[0] // 1024 if raw else 0


def stat(p):
    if p["status"] == SZOMB:
        state = "Z"
    elif p["status"] == SSTOP:
        state = "T"
    else:
        raw = pid_info(p["pid"], PROC_PIDTASKINFO, TASKINFO_SIZE)
        state = "R" if raw and struct.unpack_from("=i", raw, 88)[0] else "S"
    nice = "<" if p["nice"] < 0 else "N" if p["nice"] > 0 else ""
    leader = "s" if p["flags"] & FLAG_SESSION_LEADER else ""
    foreground = "+" if p["flags"] & FLAG_CONTROLLING_TTY and p["pgid"] == p["tpgid"] else ""
    return state + nice + leader + foreground


def command(p, with_env):
    if p["status"] == SZOMB:
        return "<defunct>"
    args, env = args_and_env(p["pid"])
    line = b" ".join(args + (env if with_env else []))
    # As ps does (Apple's adv_cmds, ps/print.c): a newline in an argument stays on the process's one line.
    shown = ctypes.create_string_buffer(len(line) * 4 + 1)
    libc.strvis(shown, line, VIS_TAB | VIS_NL | VIS_NOSLASH)
    return shown.value.decode("utf8", "replace")


def main(root, marker, argv):
    columns, only, with_env = [], {}, False
    rest = list(argv)
    while rest:
        word = rest.pop(0)
        if not word.startswith("-") or len(word) < 2:
            sys.exit(f"fencedPs: unknown argument {word}")
        for i, flag in enumerate(word[1:], 2):
            if flag in "opuU":
                value = word[i:] or (rest.pop(0) if rest else "")
                if flag == "o":
                    columns += [c.removesuffix("=") for c in value.split(",")]
                else:
                    # -u: the effective user, -U: the real one. Several of these add up, as in ps.
                    only.setdefault({"p": "pid", "u": "uid", "U": "ruid"}[flag], set()).update(int(x) for x in value.split(","))
                break
            if flag == "E":
                with_env = True
            elif flag not in "aAexw":
                sys.exit(f"fencedPs: unknown option -{flag}")
    show = {
        "pid": lambda p: p["pid"],
        "ppid": lambda p: p["ppid"],
        "pgid": lambda p: p["pgid"],
        "etime": lambda p: clock(max(0, time.time() - p["start"])),
        "time": lambda p: cpu_time(p["pid"]),
        "lstart": lambda p: time.strftime("%a %b %e %H:%M:%S %Y", time.localtime(p["start"])),
        "rss": lambda p: rss_kib(p["pid"]),
        "stat": stat,
        "args": lambda p: command(p, with_env),
        "command": lambda p: command(p, with_env),
    }
    unknown = [c for c in columns if c not in show]
    if unknown or not columns:
        sys.exit(f"fencedPs: unknown columns {unknown}")
    table = {p["pid"]: p for p in map(bsd_info, all_pids()) if p}

    def of_the_test(pid):
        if marker:
            args, env = args_and_env(pid)
            if any(marker.encode() in word for word in args + env):
                return True
        seen = set()
        while pid in table and pid not in seen:
            if pid == root:
                return True
            seen.add(pid)
            pid = table[pid]["ppid"]
        return False

    shown = [p for pid, p in sorted(table.items()) if (not only or any(p[k] in v for k, v in only.items())) and of_the_test(pid)]
    for p in shown:
        print(*(show[c](p) for c in columns))
    # ps exits 1 when it has nothing to print
    return 0 if shown else 1


sys.exit(main(int(sys.argv[1]), sys.argv[2], sys.argv[3:]))

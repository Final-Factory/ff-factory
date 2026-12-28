"""`ps` for a test behind the worker fence on a Mac, which refuses the real one (setuid root): server/testProcs.ts fencedPs.

    fencedPs.py <root pid> <ps arguments>

It reads the running processes from the kernel, as ps does (KERN_PROCARGS2, proc_pidinfo), and prints ps's columns. It shows
only the descendants of <root pid>, the test. Like ps -E without root, it sees no environment of Apple's own programs
(/bin/sh, /bin/sleep). An option or a column it does not know is an error, never a guess.
"""
import ctypes
import struct
import sys
import time

CTL_KERN, KERN_PROCARGS2 = 1, 49
PROC_PIDTBSDINFO, BSDINFO_SIZE = 3, 136
PROC_PIDTASKINFO, TASKINFO_SIZE = 4, 96
SZOMB = 5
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
        "status": struct.unpack_from("=I", raw, 4)[0],
        "ppid": struct.unpack_from("=I", raw, 16)[0],
        "pgid": struct.unpack_from("=I", raw, 100)[0],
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


def command(p, with_env):
    if p["status"] == SZOMB:
        return "<defunct>"
    args, env = args_and_env(p["pid"])
    return b" ".join(args + (env if with_env else [])).decode("utf8", "replace")


def main(root, argv):
    columns, only, with_env = [], None, False
    rest = list(argv)
    while rest:
        word = rest.pop(0)
        if not word.startswith("-") or len(word) < 2:
            sys.exit(f"fencedPs: unknown argument {word}")
        for i, flag in enumerate(word[1:], 2):
            if flag in "op":
                value = word[i:] or (rest.pop(0) if rest else "")
                if flag == "o":
                    columns += [c.removesuffix("=") for c in value.split(",")]
                else:
                    only = {int(x) for x in value.split(",")}
                break
            if flag == "E":
                with_env = True
            elif flag not in "axw":
                sys.exit(f"fencedPs: unknown option -{flag}")
    show = {
        "pid": lambda p: p["pid"],
        "ppid": lambda p: p["ppid"],
        "pgid": lambda p: p["pgid"],
        "etime": lambda p: clock(max(0, time.time() - p["start"])),
        "time": lambda p: cpu_time(p["pid"]),
        "command": lambda p: command(p, with_env),
    }
    unknown = [c for c in columns if c not in show]
    if unknown or not columns:
        sys.exit(f"fencedPs: unknown columns {unknown}")
    table = {p["pid"]: p for p in map(bsd_info, all_pids()) if p}

    def under_root(pid):
        seen = set()
        while pid in table and pid not in seen:
            seen.add(pid)
            pid = table[pid]["ppid"]
            if pid == root:
                return True
        return False

    shown = [p for pid, p in sorted(table.items()) if under_root(pid) and (only is None or pid in only)]
    for p in shown:
        print(*(show[c](p) for c in columns))
    # ps exits 1 when it has nothing to print
    return 0 if shown else 1


sys.exit(main(int(sys.argv[1]), sys.argv[2:]))

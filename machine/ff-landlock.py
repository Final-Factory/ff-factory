#!/usr/bin/env python3
"""ff-landlock: run a command that may write only beneath the given folders (Linux Landlock, no root, no namespaces).

Reads and execs stay free everywhere; every write-type access (create, write, truncate, remove, rename, link, mknod)
is refused outside the --rw paths. Landlock rules only add rights, so a folder to keep read-only inside a writable
tree (the daemon's folder inside ffw) is made by granting each sibling instead: --rw-children <dir> --except <name>.
The restriction is inherited by every child process and cannot be lifted.

  ff-landlock.py --rw /dev --rw-children ~/ffw --except daemon --except repo --except secrets -- cmd args...

Reads (w5546): --no-read PATH closes PATH to reads (a folder: everything below it). Landlock only grants, so once any
--no-read is given the program handles READ_FILE and READ_DIR and grants them on everything else: walking from / down
each closed path's parents, every sibling off those chains gets read, and each parent on a chain gets READ_DIR only
(names may be listed, as the guard allows; a file there is read only through a sibling grant). --read PATH gives one
path inside a closed folder back. Symbolic links are not followed (the target is granted where it lives), so a link
cannot open a closed folder. A file made directly in a chain folder after the start (a new file in $HOME) is not
readable by this run; one made below a granted sibling is.

  ff-landlock.py ... --no-read <root>/secrets --no-read <root>/root.json --read <root>/<closed>/logs -- cmd

--create PATH (w5561): beneath PATH, only make regular files and sockets and remove files. No write, truncate, folder,
link, FIFO or device: the person's own files there cannot be changed, only removed or renamed within a folder. Unity's
/tmp sockets and its shader compiler's lock (opened O_RDONLY|O_CREAT, then flock) need no more.

Signals (w5562, ABI 6+): the command and its children may signal only processes of their own Landlock domain (or one
nested in it), so a careless `pkill -f` cannot end the daemon, a Unity editor, another worker or the desktop. Signals
sent to them from outside are not affected.

--deny-unix PATH (w5562, ABI 9+): connect() to pathname UNIX sockets at or beneath PATH is refused (EACCES): the
systemd user bus and manager sockets, through which `systemd-run --user` starts a job outside this lock. Connecting
anywhere else stays free, granted per sibling as --except does, so a socket an outside server makes later directly in
one of PATH's parent folders is refused too; sockets this command's own processes make stay reachable. On an older
kernel the option is a no-op and says so on stderr.

--scope-abstract-unix (w5616, ABI 6+): the command and its children may connect to abstract UNIX sockets (the ones
named `@...`, no file) only when a process of their own Landlock domain (or one nested in it) made them, so a worker
cannot reach another worker's, an editor's or the desktop session's abstract sockets (X11's `@/tmp/.X11-unix/X0`, D-Bus
on some systems). libxcb does not fall back to the path socket when the abstract one is refused, so a run with this
option needs DISPLAY in the path form (`unix:/tmp/.X11-unix/X0`; w5601, biscuit, 2026-11-25). On an older kernel the
option is a no-op and says so on stderr.

--deny-tcp PORTS (w8066, ABI 4+): TCP connect() to the listed ports (`4226,4300-4368,4370-4999`), on any address, is
refused (EACCES), every other port stays open. Landlock's network rules only grant, port by port, so the program handles
CONNECT_TCP and grants each of the other 65536 ports. It closes the loopback route to the sccache servers of the CI runners
(their ports are in the runner's work folder, which a worker reads). On an older kernel the option is a no-op and says so on
stderr; `--abi` prints the kernel's Landlock ABI and exits, so the daemon can tell.
"""
import ctypes, os, re, stat, struct, sys

SYS_CREATE, SYS_ADD, SYS_RESTRICT = 444, 445, 446  # x86_64 and aarch64 share these numbers
PR_SET_NO_NEW_PRIVS = 38
WRITE_FILE, REMOVE_DIR, REMOVE_FILE, MAKE_CHAR, MAKE_DIR, MAKE_REG, MAKE_SOCK, MAKE_FIFO, MAKE_BLOCK, MAKE_SYM = (
    1 << 1, 1 << 4, 1 << 5, 1 << 6, 1 << 7, 1 << 8, 1 << 9, 1 << 10, 1 << 11, 1 << 12)
EXECUTE, READ_FILE, READ_DIR = 1 << 0, 1 << 2, 1 << 3
REFER, TRUNCATE, RESOLVE_UNIX = 1 << 13, 1 << 14, 1 << 16
SCOPE_ABSTRACT_UNIX, SCOPE_SIGNAL = 1 << 0, 1 << 1
NET_CONNECT_TCP = 1 << 1
RULE_NET_PORT = 2
FILE_ONLY = WRITE_FILE | TRUNCATE

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long


class RulesetAttr(ctypes.Structure):
    _fields_ = [('handled_access_fs', ctypes.c_uint64)]


class RulesetAttrV4(ctypes.Structure):  # ABI 4 added handled_access_net
    _fields_ = [('handled_access_fs', ctypes.c_uint64), ('handled_access_net', ctypes.c_uint64)]


class RulesetAttrV6(ctypes.Structure):  # ABI 6 added handled_access_net (ABI 4) and scoped to the attr the kernel reads
    _fields_ = [('handled_access_fs', ctypes.c_uint64), ('handled_access_net', ctypes.c_uint64), ('scoped', ctypes.c_uint64)]


def unix_grants(denied):
    """Every path to grant RESOLVE_UNIX on so that all but the denied paths stay connectable: each sibling of a
    denied path and of each of its parents, down from /. Landlock rules only add rights, as with --except."""
    denied = [os.path.normpath(os.path.abspath(d)) for d in denied]
    parents = set()
    for d in denied:
        p = os.path.dirname(d)
        while True:
            parents.add(p)
            if p == '/':
                break
            p = os.path.dirname(p)
    out = []
    for p in sorted(parents):
        try:
            names = sorted(os.listdir(p))
        except OSError:
            continue
        for n in names:
            c = os.path.join(p, n)
            if c not in parents and c not in denied:
                out.append(c)
    return out




def is_under(p, d):
    return p == d or p.startswith(d.rstrip('/') + '/')


def read_grants(no_read, back):
    """(path, rights) pairs that give read everywhere except below each no_read path, then each back path (w5546)."""
    closed = [os.path.realpath(p) for p in no_read]
    chains = set()
    for c in closed:
        a = os.path.dirname(c)
        while True:
            chains.add(a)
            if a == '/':
                break
            a = os.path.dirname(a)
    out = [(a, READ_DIR) for a in sorted(chains)]
    for a in sorted(chains):
        try:
            names = sorted(os.listdir(a))
        except OSError:
            continue
        for n in names:
            full = os.path.join(a, n)
            if full in chains or any(is_under(full, c) for c in closed) or os.path.islink(full):
                continue
            out.append((full, READ_FILE | READ_DIR | EXECUTE))
    for b in back:
        out.append((os.path.realpath(b), READ_FILE | READ_DIR | EXECUTE))
    return out


def add_rule(rfd, fd, allowed, p):
    rule = ctypes.create_string_buffer(struct.pack('=Qi', allowed, fd), 12)  # struct landlock_path_beneath_attr, packed
    if libc.syscall(SYS_ADD, rfd, 1, rule, 0) != 0:
        die(f'add_rule {p} failed (errno {ctypes.get_errno()})')
    os.close(fd)


def parse_ports(text):
    """`4226,4300-4368` as a set of ports; anything else dies."""
    out = set()
    for part in text.split(','):
        m = re.fullmatch(r'(\d+)(?:-(\d+))?', part.strip())
        if not m:
            die(f'--deny-tcp: not a port or range: {part!r}')
        lo, hi = int(m[1]), int(m[2] or m[1])
        if not 0 <= lo <= hi <= 65535:
            die(f'--deny-tcp: not a port or range: {part!r}')
        out.update(range(lo, hi + 1))
    return out


def die(msg):
    sys.stderr.write(f'ff-landlock: {msg}\n')
    sys.exit(125)


def main(argv):
    if argv == ['--abi']:
        print(max(libc.syscall(SYS_CREATE, None, 0, 1), 0))  # LANDLOCK_CREATE_RULESET_VERSION; 0: no Landlock
        return
    if '--' not in argv:
        die('usage: ff-landlock.py [--rw PATH]... [--rw-nofollow PATH]... [--rw-at PATH REAL]... [--rw-children DIR [--except NAME]...]... [--sock DIR]... [--create DIR]... [--scope-abstract-unix] [--deny-tcp PORTS] -- CMD [ARGS] | --abi')
    i = argv.index('--')
    opts, cmd = argv[:i], argv[i + 1:]
    if not cmd:
        die('no command')
    rw, socks, creates, children, cur, log, deny_unix, no_read, back, nofollow_rw, rw_at = [], [], [], [], None, False, [], [], [], [], []
    scope_abstract = False
    deny_tcp = set()
    it = iter(opts)
    for a in it:
        if a == '--rw':
            rw.append(next(it))
        elif a == '--rw-nofollow':
            # w6437: a --rw that is never granted where a symlink leads (/tmp/.dotnet: anyone unfenced may make it first).
            rw.append(next(it))
            nofollow_rw.append(rw[-1])
        elif a == '--rw-at':
            # w5616 (review w9113 B2): a --rw granted only where it should land: PATH opened O_NOFOLLOW, and its real path
            # must be REAL, so a symlink planted at it or at a folder on the way to it carries no write to where it leads.
            rw_at.append((next(it), next(it)))
        elif a == '--rw-children':
            cur = [next(it), set()]
            children.append(cur)
        elif a == '--create':
            creates.append(next(it))
        elif a == '--sock':
            socks.append(next(it))  # only make and remove sockets there (Claude Code's $XDG_RUNTIME_DIR/cc-socks)
        elif a == '--no-read':
            no_read.append(next(it))
        elif a == '--read':
            back.append(next(it))
        elif a == '--deny-unix':
            deny_unix.append(next(it))
        elif a == '--scope-abstract-unix':
            scope_abstract = True
        elif a == '--deny-tcp':
            deny_tcp |= parse_ports(next(it))
        elif a == '--log':
            log = True  # audit-log refused writes of every program it starts (ABI 7+): journalctl -k | grep landlock
        elif a == '--except' and cur:
            cur[1].add(next(it))
        else:
            die(f'unknown option {a}')
    # Review w6362: a symlink a worker planted under off or warn, at a --rw-children folder (cache) or among its children,
    # must not carry the write rule to where it leads. Neither is granted, and a child is opened O_NOFOLLOW.
    nofollow = set(nofollow_rw)

    tops = [d for d, _ in children]

    def expected(p):
        # Review w6377 (C): the path p should land at. The folder above the outermost --rw-children folder holding p (the
        # worker root) is resolved, since it may itself sit under a symlink (a symlinked home); below it nothing may be one.
        p = os.path.abspath(p)
        outer = [t for t in tops if is_under(p, os.path.abspath(t).rstrip('/'))]
        if not outer:
            return os.path.realpath(p)
        top = min((os.path.abspath(t).rstrip('/') for t in outer), key=len)
        base = os.path.dirname(top)
        return os.path.join(os.path.realpath(base), os.path.relpath(p, base))

    def landed_at(fd, p):
        # Where the open of p landed: /proc/self/fd/<fd> names the real path, so a symlink on the way shows as a difference.
        try:
            return os.readlink(f'/proc/self/fd/{fd}') == expected(p)
        except OSError:
            return False

    def via_link(d):
        # d, or a folder above it that is (or is under) another --rw-children folder: cache/nuget through a symlinked cache.
        q = d.rstrip('/')
        while q and any(is_under(q, t.rstrip('/')) for t in tops):
            if os.path.islink(q):
                return True
            q = os.path.dirname(q)
        return False

    for d, skip in children:
        if via_link(d):
            sys.stderr.write(f'ff-landlock: {d} is (or is under) a symlink; none of its children are writable\n')
            continue
        # Review w6374: listed through the folder itself, not its name: O_NOFOLLOW refuses d swapped for a symlink since
        # via_link, and the fd's own path shows a folder above it swapped (/proc/self/fd names where the open landed).
        try:
            dfd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            continue
        try:
            if not landed_at(dfd, d):
                sys.stderr.write(f'ff-landlock: {d} turned into (or under) a symlink; none of its children are writable\n')
                continue
            names = sorted(os.listdir(dfd))
        except OSError:
            continue
        finally:
            os.close(dfd)
        for name in names:
            full = os.path.join(d, name)
            if name not in skip and not os.path.islink(full):
                rw.append(full)
                nofollow.add(full)

    abi = libc.syscall(SYS_CREATE, None, 0, 1)  # LANDLOCK_CREATE_RULESET_VERSION
    if abi < 1:
        die(f'Landlock unavailable (errno {ctypes.get_errno()})')
    handled = WRITE_FILE | REMOVE_DIR | REMOVE_FILE | MAKE_CHAR | MAKE_DIR | MAKE_REG | MAKE_SOCK | MAKE_FIFO | MAKE_BLOCK | MAKE_SYM
    if abi >= 2:
        handled |= REFER
    if abi >= 3:
        handled |= TRUNCATE
    unix = []
    if deny_unix and abi >= 9:
        handled |= RESOLVE_UNIX
        unix = unix_grants(deny_unix)
    elif deny_unix:
        sys.stderr.write(f'ff-landlock: --deny-unix needs Landlock ABI 9 (Linux 7.1); this kernel has ABI {abi}, so UNIX sockets stay reachable\n')
    write_rights = handled
    grants = []
    if no_read:
        handled |= READ_FILE | READ_DIR | EXECUTE
        grants = read_grants(no_read, back)
    if scope_abstract and abi < 6:
        sys.stderr.write(f'ff-landlock: --scope-abstract-unix needs Landlock ABI 6 (Linux 6.12); this kernel has ABI {abi}, so abstract UNIX sockets stay reachable\n')
    scoped = SCOPE_SIGNAL | (SCOPE_ABSTRACT_UNIX if scope_abstract else 0)
    net = NET_CONNECT_TCP if deny_tcp and abi >= 4 else 0
    if deny_tcp and not net:
        sys.stderr.write(f'ff-landlock: --deny-tcp needs Landlock ABI 4 (Linux 6.7); this kernel has ABI {abi}, so every TCP port stays reachable\n')
    attr = RulesetAttrV6(handled, net, scoped) if abi >= 6 else RulesetAttrV4(handled, net) if net else RulesetAttr(handled)
    rfd = libc.syscall(SYS_CREATE, ctypes.byref(attr), ctypes.sizeof(attr), 0)
    if rfd < 0:
        die(f'create_ruleset failed (errno {ctypes.get_errno()})')
    for p, kind in [(p, 'rw') for p in rw] + [(p, 'sock') for p in socks] + [(p, 'create') for p in creates] + [(p, 'unix') for p in unix]:
        try:
            fd = os.open(p, os.O_PATH | os.O_CLOEXEC | (os.O_NOFOLLOW if p in nofollow else 0))
        except (FileNotFoundError, PermissionError):
            continue
        if p in nofollow and (stat.S_ISLNK(os.fstat(fd).st_mode) or not landed_at(fd, p)):
            # Swapped for a symlink since the listing (O_PATH|O_NOFOLLOW opened the link itself), or a folder above it was
            # (review w6374): the rule would land wherever that leads.
            os.close(fd)
            continue
        if kind == 'unix':
            allowed = RESOLVE_UNIX
        elif kind == 'sock':
            allowed = MAKE_SOCK | REMOVE_FILE
        elif kind == 'create':
            allowed = MAKE_SOCK | MAKE_REG | REMOVE_FILE
        else:
            allowed = write_rights if os.path.isdir(p) else write_rights & (FILE_ONLY | RESOLVE_UNIX)
        add_rule(rfd, fd, allowed, f'{p} ({kind})')
    for p, want in rw_at:
        try:
            fd = os.open(p, os.O_PATH | os.O_CLOEXEC | os.O_NOFOLLOW)
        except OSError:
            continue  # missing: not granted, as --rw
        try:
            here = None if stat.S_ISLNK(os.fstat(fd).st_mode) else os.readlink(f'/proc/self/fd/{fd}')
        except OSError:
            here = None
        if here != want:
            sys.stderr.write(f'ff-landlock: {p} is not at {want} (a symlink at it or on the way to it); not writable\n')
            os.close(fd)
            continue
        add_rule(rfd, fd, write_rights if os.path.isdir(p) else write_rights & (FILE_ONLY | RESOLVE_UNIX), f'{p} (at)')
    for p, rights in grants:
        try:
            fd = os.open(p, os.O_PATH | os.O_CLOEXEC | os.O_NOFOLLOW)
        except OSError:
            continue  # gone: nothing to grant
        add_rule(rfd, fd, rights if os.path.isdir(p) else rights & (READ_FILE | EXECUTE), p)
    if net:
        rule = ctypes.create_string_buffer(16)  # struct landlock_net_port_attr: allowed_access, port
        for port in range(65536):
            if port not in deny_tcp:
                struct.pack_into('=QQ', rule, 0, NET_CONNECT_TCP, port)
                if libc.syscall(SYS_ADD, rfd, RULE_NET_PORT, rule, 0) != 0:
                    die(f'add_rule tcp {port} failed (errno {ctypes.get_errno()})')
    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        die('no_new_privs failed')
    if libc.syscall(SYS_RESTRICT, rfd, 2 if log and abi >= 7 else 0) != 0:  # LANDLOCK_RESTRICT_SELF_LOG_NEW_EXEC_ON
        die(f'restrict_self failed (errno {ctypes.get_errno()})')
    os.close(rfd)
    os.environ['FF_LANDLOCK_ABI'] = str(abi)
    try:
        os.execvp(cmd[0], cmd)
    except OSError as e:
        die(f'exec {cmd[0]}: {e}')


if __name__ == '__main__':
    main(sys.argv[1:])

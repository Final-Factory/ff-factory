/**
 * w5631 / w6358 / w11505: pre-creates `/tmp/.dotnet` and `/tmp/.dotnet/shm` (mode 1777, world-writable and sticky like
 * .NET's PAL `pal/src/sharedmemory/sharedmemory.cpp` expects) before starting a fenced worker or editor on Linux or macOS.
 *
 * Why: CoreCLR's `SharedMemoryHelpers::EnsureDirectoryExists` creates `.dotnet` and `.dotnet/shm` without the global lock
 * by calling `mkdtemp("/tmp/.coreclr.XXXXXX")`, `chmod(0777)`, and `rename` into place. Both Landlock (Linux, `/tmp`
 * create-only) and Seatbelt (macOS, `/private/tmp` closed except `(subpath "/private/tmp/.dotnet")` and Unity sockets)
 * refuse `mkdtemp` in `/tmp`, so a fenced batch Unity that starts `Unity.Licensing.Client` when none is running fails in
 * `System.Threading.Mutex.CreateMutexCore` (`IOException: The system cannot open the device or file specified`, measured
 * on m3 in w11812). Once `.dotnet` and `.dotnet/shm` exist, CoreCLR skips `mkdtemp` and creates `shm/global` /
 * `shm/session<id>` with plain `mkdir` inside `.dotnet/shm`.
 *
 * Symlink safety (w6358's review of w5631): workers write `.dotnet` and the daemon/host runs unfenced as the person, so a
 * worker that swapped `.dotnet` or `shm` for a symlink to `~/.ssh` between `mkdir` and `chmod` must never get `~/.ssh`
 * chmodded 1777 or have `shm` made inside it.
 * - Linux: each folder is opened `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` and `fchmod`ded through the fd; `shm` is made
 *   through `/proc/self/fd/<top>/shm`.
 * - macOS: `/proc/self/fd` does not exist. A fast-path returns without spawning when both `.dotnet` and `.dotnet/shm`
 *   already open `O_NOFOLLOW | O_DIRECTORY`, or when either is a link or non-folder (`ELOOP`/`ENOTDIR`). When either is
 *   missing (`ENOENT`), `/usr/bin/python3 -I` creates them via `dir_fd` (`mkdirat`, `openat(..., O_NOFOLLOW | O_DIRECTORY |
 *   O_NONBLOCK)`, and `fchmod` on the opened fd).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** The .NET runtime's IPC folder in /tmp (`.dotnet/shm`): made before a fenced worker or editor starts. */
export const DOTNET_DIR = '.dotnet';

/** Resolved macOS path (Seatbelt matches `/private/tmp`, not the `/tmp` symlink). */
export const MAC_DOTNET_DIR = '/private/tmp/.dotnet';

// sync-ok: one-time module load check for SIP-protected system python3
const SYSTEM_PYTHON = fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';

const MAC_DOTNET_PY = `import os, sys

def sticky(pfd, name):
    made = False
    try:
        os.mkdir(name, dir_fd=pfd)
        made = True
    except FileExistsError:
        pass
    try:
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=pfd)
    except OSError:
        return None
    if made:
        os.fchmod(fd, 0o1777)
    return fd

d = sys.argv[1].rstrip('/')
parent, name = os.path.split(d)
if not parent or not name:
    sys.exit(0)
pfd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
try:
    top = sticky(pfd, name)
    if top is None:
        sys.exit(0)
    try:
        shm = sticky(top, 'shm')
        if shm is not None:
            os.close(shm)
    finally:
        os.close(top)
finally:
    os.close(pfd)
`;

/**
 * `/tmp/.dotnet` and its `shm`, world-writable and sticky (1777) like the .NET runtime makes them, without ever following
 * a symlink at `dir` or `dir/shm`.
 */
export function makeDotnetShm(dir: string, o: { platform?: NodeJS.Platform; python?: string } = {}): void {
  const clean = dir.replace(/\/+$/, '');
  if (!clean) return;
  const platform = o.platform ?? process.platform;
  if (platform === 'darwin') {
    makeDotnetShmMac(clean, o.python ?? SYSTEM_PYTHON);
    return;
  }
  if (platform !== 'linux') return;
  const top = stickyDir(clean);
  if (top === undefined) return;
  try {
    const shm = stickyDir(`/proc/self/fd/${top}/shm`);
    // sync-ok: closing atomic O_NOFOLLOW dir fds in pre-spawn step
    if (shm !== undefined) fs.closeSync(shm);
  } finally {
    // sync-ok: closing atomic O_NOFOLLOW dir fd in pre-spawn step
    fs.closeSync(top);
  }
}

/** Fast-path check on macOS: `'ready'` if both exist as real dirs, `'skip'` if a link/non-dir is planted, `'make'` if missing. */
function macDotnetState(dir: string): 'ready' | 'skip' | 'make' {
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0);
  for (const p of [dir, path.posix.join(dir, 'shm')]) {
    try {
      // sync-ok: fast-path O_NOFOLLOW check before spawning fenced worker/editor
      const fd = fs.openSync(p, flags);
      // sync-ok: close immediately after O_NOFOLLOW dir check
      fs.closeSync(fd);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'make' : 'skip';
    }
  }
  return 'ready';
}

function makeDotnetShmMac(dir: string, python: string): void {
  if (!dir || dir === '/') return;
  if (macDotnetState(dir) !== 'make') return;
  // sync-ok: runs only when /private/tmp/.dotnet/shm is missing, before spawning fenced worker/editor
  execFileSync(python, ['-I', '-c', MAC_DOTNET_PY, dir], { stdio: 'ignore', timeout: 5_000 });
}

/** Makes `p` (one level), opens it without following a link, and makes it 1777 through the handle if this call made it; undefined when `p` is a link or not a folder. */
function stickyDir(p: string): number | undefined {
  let made = false;
  try {
    // sync-ok: atomic mkdir + O_NOFOLLOW open + fchmod sequence before fenced spawn
    fs.mkdirSync(p);
    made = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  let fd: number;
  try {
    // sync-ok: atomic O_NOFOLLOW dir open before fchmod
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch {
    return undefined; // a link (ELOOP) or a file (ENOTDIR) a worker put there: left alone
  }
  if (made) {
    try {
      // sync-ok: fchmod through O_NOFOLLOW fd so nothing comes between
      fs.fchmodSync(fd, 0o1777);
    } catch (e) {
      // sync-ok: close fd on fchmod error
      fs.closeSync(fd);
      throw e;
    }
  }
  return fd;
}

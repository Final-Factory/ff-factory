import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isRoot as isWorkerRoot } from './runnerOwner.ts';
import { isLink, linkSame, readRegularFile, REGULAR_READ_CAP } from '../server/fsLink.ts';

/** Times a Windows refusal to make the lock is tried again with no lock name there (a lock being deleted, or a real denial). */
const REFUSED_UNNAMED_TRIES = 4;

/** w8233: reads of the registry refused while lstat still calls it a regular file, before it is judged unreadable. */
const READ_TRIES = 3;

/** Whether lstat calls `file` a regular file no bigger than readRegularFile reads (w8233). */
function isRegularUnderCap(file: string): boolean {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && st.size <= REGULAR_READ_CAP;
  } catch {
    return false;
  }
}

/**
 * w8234: removes a link at the registry whose target is gone, without following it. On a Dev Drive (ReFS) such a junction is no
 * entry to lstat while its folder lists it (measured on BEAST); on NTFS lstat sees it as a link or, made by a Low-integrity
 * worker, as a folder (fsLink.ts isLink). A rename over it is refused (EPERM), and read as a folder the registry is unreadable,
 * so no new key got a port, for good. Only by rmdir: it removes a junction without following it and refuses a regular file, so
 * a live registry that isLink and stat misjudge under contention is never removed (a test mocks that). A dangling symbolic link
 * on posix is refused by rmdir too (ENOTDIR) and left to readPorts, which moves it aside as not a registry. The lock needs no
 * such look: it is made by a hard link, which never follows one (below).
 */
function clearDangling(p: string): void {
  try {
    if (!isLink(p)) return;
    fs.statSync(p);
    return; // its target is there: judged by the paths that look at it
  } catch {
    // the target is gone (or the name is): a dangling link, or nothing
  }
  try {
    fs.rmdirSync(p);
  } catch {
    // gone meanwhile, a file, or a posix symbolic link: nothing removed
  }
}

/** O_NOFOLLOW and O_NONBLOCK where the platform has them (0 on Windows, where whose()'s lstat and fstat checks stand alone). */
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

/**
 * The sccache server ports of the compile cache (w7864, machine/compileCache.ts): one server per CI runner and one per ffu slot,
 * and a computer may run several FF Factory instances (BEAST runs three, each with its own daemon, worker root and slots), so a
 * port must be one nobody else here has, and the same each time. Neither can come from a count: a runner's place in a list
 * moves when another runner is added or goes (and each instance counts only its own), and slot N is slot N in every instance.
 *
 * So a port is allocated once, the lowest of POOL_BASE..POOL_BASE+POOL_SPAN-1 no entry holds, and written down in one JSON file
 * every instance of the machine reads (portRegistryFile: inside the worker install, never the account's home, which is C: on
 * Windows), under a lock; it is never renumbered, so a runner that is
 * stopped keeps its port for when it starts again and a runner that goes does not move the others'. Only daemons allocate: a
 * slot's port reaches `ffu-slot take` in the agent's environment (compileCache.ts FF_SCCACHE_SLOT_PORTS), since a sandboxed
 * worker may not write the file or even read it.
 *
 * A key is the thing the port is for, spelled as the machine spells it: `runner:<the runner's folder>` (a folder is one
 * runner's, whichever instance owns it) and `slot:<the instance's worker root>:slotN`.
 *
 * Never throws: whatever goes wrong (no lock within LOCK_WAIT_MS, an unwritable folder, a full pool) answers no port, and a
 * build with no port for its server runs without the cache.
 */

export const POOL_BASE = 4300;
export const POOL_SPAN = 700;
/** Ports of the pool never given: 4369 is Erlang's epmd (RabbitMQ, CouchDB and the like), which a machine here may run. */
const RESERVED_PORTS = new Set([4369]);
/** sccache's own default server port, which a server started with no SCCACHE_SERVER_PORT listens on. */
export const SCCACHE_DEFAULT_PORT = 4226;

/**
 * w8066: the TCP ports a fenced process may not connect to, on any address: sccache's default and the pool, where the CI
 * runners' sccache servers listen (a runner's port is in its work folder's .ff-compile-cache.env, which a worker reads; ci-actions'
 * own fallback, 4300 + cksum % 500, is inside the pool too). The fenced slot servers use UNIX sockets on macOS and Linux, so
 * nothing fenced needs these. epmd's 4369 stays open, as the pool never gives it.
 */
export function fencedDenyTcpPorts(): number[] {
  const out = [SCCACHE_DEFAULT_PORT];
  for (let p = POOL_BASE; p < POOL_BASE + POOL_SPAN; p++) if (!RESERVED_PORTS.has(p)) out.push(p);
  return out;
}

/** fencedDenyTcpPorts as ff-landlock.py's --deny-tcp reads it: `4226,4300-4368,4370-4999`. */
export function fencedDenyTcpText(): string {
  const runs: string[] = [];
  const ports = fencedDenyTcpPorts();
  for (let k = 0; k < ports.length; ) {
    let e = k;
    while (e + 1 < ports.length && ports[e + 1] === ports[e]! + 1) e++;
    runs.push(e === k ? String(ports[k]) : `${ports[k]}-${ports[e]}`);
    k = e + 1;
  }
  return runs.join(',');
}
const LOCK_WAIT_MS = 3000;
/**
 * The wait for the lock on the daemon's path: the registry is synchronous (a wait is an Atomics.wait that holds the daemon's event
 * loop), and a lock is held for a read and a rename, so 500 ms is long past a live holder; a key not given within it answers
 * no port this time (the last known one when there is one) and the next call asks again.
 */
export const DAEMON_LOCK_WAIT_MS = 500;
const LOCK_STALE_MS = 15_000;

/**
 * w8216: on Windows a file another process has open cannot be renamed over (the registry's lock-free first read holds `ports.json`
 * open for a moment), and a lock name being deleted cannot be made again until the last handle closes: both answer EPERM, EACCES
 * or EBUSY for a few milliseconds. Measured on BEAST: 8 processes allocating at once lost a key's port in 13 of 20 runs that way.
 * They are waited out like a held lock, within the same wait; on the other systems they are real errors and fail at once.
 */
const transientOnWindows = (e: unknown, platform: NodeJS.Platform) =>
  platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '');
/** A lock dated this far ahead of now is not a live process's (the allowance covers a coarse file time). */
const LOCK_FUTURE_MS = 5_000;

export interface PortRegistry {
  /** The port of `key`: the one it has, else a new one written down; undefined when none can be given. */
  port(key: string): number | undefined;
  /**
   * The port `key` has, never writing one (w8242: a pause asks for every slot's and runner's address, and a key never given a
   * port has had no server to stop). Undefined when it has none or the file cannot be read and this process knows none.
   */
  peek?(key: string): number | undefined;
}

/**
 * The registry file: `cache/sccache-ports/ports.json` of the outermost worker root above this instance's, so every instance of the
 * machine (BEAST: F:\ffw, F:\ffw\ben-factory\worker, F:\ffw\math-factory\worker) reads one file, and a lone root has its own. An
 * enclosing root is the parent's or, past an instance's container folder (`ben-factory`), the grandparent's; a folder is a
 * worker root by machine/runnerOwner.ts's isRoot (a root.json or a daemon folder). `FF_SCCACHE_PORTS_FILE` names another file, but only
 * one inside a worker root (this instance's or the outermost): anything else is refused (undefined: no port is given), since a
 * daemon locks and renames files there and the variable is read from an environment a worker may share.
 *
 * In a folder of its own, a locked one (machine/sharedLockPaths.ts SHARED_LOCK_CACHE_DIRS): a fenced worker may write the files of
 * `cache` itself (the Seatbelt profile denies a literal for `cache` and what is under the locked folders only) and would write a
 * port into the registry, or take its lock. Not inside `cache/sccache`, the disk level itself: sccache reads every file there as
 * a cache entry and evicts the least recently used ones when a cache over its cap makes room, which a file it never reads is.
 * Undefined with no worker root and no override: nothing to give a port from.
 */
export function portRegistryFile(workerRoot: string | undefined, d: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; isRoot?: (dir: string) => boolean } = {}): string | undefined {
  const env = d.env ?? process.env;
  if (!workerRoot) return undefined;
  const p = (d.platform ?? process.platform) === 'win32' ? path.win32 : path.posix;
  const isRoot = d.isRoot ?? isWorkerRoot;
  const own = p.resolve(workerRoot);
  let top = own;
  for (;;) {
    const up = p.dirname(top);
    const up2 = p.dirname(up);
    const outer = up !== top && isRoot(up) ? up : up2 !== up && isRoot(up2) ? up2 : undefined;
    if (!outer) break;
    top = outer;
  }
  if (env.FF_SCCACHE_PORTS_FILE) {
    const file = p.resolve(own, env.FF_SCCACHE_PORTS_FILE);
    const inside = (root: string) => {
      const rel = p.relative(root, file);
      return rel !== '' && !rel.startsWith('..') && !p.isAbsolute(rel);
    };
    return inside(own) || inside(top) ? file : undefined;
  }
  return p.join(top, 'cache', 'sccache-ports', 'ports.json');
}

const spell = (p: string, platform: NodeJS.Platform) => {
  const k = p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
  return platform === 'win32' ? k.toLowerCase() : k;
};
export const runnerPortKey = (runnerRoot: string, platform: NodeJS.Platform = process.platform) => `runner:${spell(runnerRoot, platform)}`;
export const slotPortKey = (workerRoot: string, slot: string, platform: NodeJS.Platform = process.platform) => `slot:${spell(workerRoot, platform)}:${slot}`;

export interface PortRegistryDeps {
  /** The wall clock (lock mtimes, names); Date.now by default. */
  now?: () => number;
  /**
   * A monotonic clock in ms for the lock's wait (w8223: a wall clock stepped back stretched a 500 ms wait); performance.now by
   * default, or `now` when a test gives `now` alone (its `sleep` moves that clock).
   */
  clock?: () => number;
  /** Waits (synchronously) this long; tests give a no-op or a counter. */
  sleep?: (ms: number) => void;
  lockWaitMs?: number;
  lockStaleMs?: number;
  /** The system whose file errors are judged (w8216: Windows' sharing errors are waited out); process.platform by default. */
  platform?: NodeJS.Platform;
}

const sleepSync = (ms: number) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // no wait: the caller's loop just spins until its deadline
  }
};

/**
 * What a file holds: `{ ports: { key: port } }`, only entries that are a whole port of the pool, the first holder of a port
 * keeping it. `bad`: it reads but is not a registry (put aside, a new one begun); `unreadable`: it could not be read at all
 * (a permission, a sharing violation: no word on what it holds, so nothing is changed and no port given).
 */
function readPorts(file: string): { ports: Map<string, number>; bad: boolean; unreadable: boolean } {
  const ports = new Map<string, number>();
  let text: string;
  try {
    // w8106 (review 15): a worker may plant a FIFO or a link here (the folder is worker-writable with sharedLock off): it is
    // refused without waiting for a writer, and put aside like a file that is not a registry
    let r = readRegularFile(file);
    // w8233: a refusal of a file that lstat still calls a regular file is a swap under the read (a rename landing between the look
    // and the open: "replaced while it was opened"), or on Windows a realpath that failed for a moment. It is read again, and
    // then it is unreadable, never bad: a bad registry is moved aside, which handed every port out again from the bottom of the
    // pool over servers still running (w8216's sixth review, a deterministic probe). A planted link, FIFO or device is not a
    // regular file to lstat and is still bad (w8106); a regular file over the size cap is too.
    for (let i = 0; i < READ_TRIES - 1 && 'refused' in r && isRegularUnderCap(file); i++) r = readRegularFile(file);
    if ('missing' in r) return { ports, bad: false, unreadable: false };
    if ('refused' in r) {
      // a folder there reads as before (EISDIR): no word on what it holds, nothing changed
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory() || isRegularUnderCap(file)) return { ports, bad: false, unreadable: true };
      return { ports, bad: true, unreadable: false };
    }
    text = r.text;
  } catch (e) {
    return { ports, bad: false, unreadable: (e as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
  try {
    const j = JSON.parse(text.replace(/^\uFEFF/, '')) as { ports?: unknown };
    const o = j && typeof j === 'object' && j.ports && typeof j.ports === 'object' && !Array.isArray(j.ports) ? (j.ports as Record<string, unknown>) : undefined;
    if (!o) return { ports, bad: true, unreadable: false };
    const held = new Set<number>();
    for (const [k, v] of Object.entries(o)) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < POOL_BASE || v >= POOL_BASE + POOL_SPAN || held.has(v)) continue;
      held.add(v);
      ports.set(k, v);
    }
    return { ports, bad: false, unreadable: false };
  } catch {
    return { ports, bad: true, unreadable: false };
  }
}

/**
 * The registry in `file`. A key it has is answered from the file at once; a new key takes the lock (a `<file>.lock` made
 * exclusively; one older than lockStaleMs is a dead process's and is taken over), reads again, picks the lowest port nobody has
 * and writes the file whole under another name and a rename, so a reader never sees half of it. A file that cannot be read as
 * a registry is put aside (`<file>.bad-<time>`) and a new one begun: its ports were never trusted.
 */
export function portRegistry(file: string, d: PortRegistryDeps = {}): PortRegistry {
  const now = d.now ?? Date.now;
  const clock = d.clock ?? d.now ?? (() => performance.now());
  const sleep = d.sleep ?? sleepSync;
  const lock = `${file}.lock`;
  const platform = d.platform ?? process.platform;

  /**
   * A lock older than lockStaleMs is a dead process's. It is moved aside under a name of its own before it is removed, never
   * removed by its own name: between the look and the removal another process may have taken the stale one over and made a
   * lock of its own, and that one must not be deleted. A fresh regular file is a live holder's and is not moved on purpose; one
   * moved by a waiter that judged an older lock at that name is put back (below).
   */
  const takeOverStale = () => {
    const staleMs = d.lockStaleMs ?? LOCK_STALE_MS;
    // older than staleMs is a dead process's; so is one dated ahead of the clock (a lock that is never old would hold the registry for good)
    const stale = (mtimeMs: number) => now() - mtimeMs > staleMs || mtimeMs - now() > LOCK_FUTURE_MS;
    const dead = `${lock}.stale-${process.pid}-${now()}-${randomBytes(4).toString('hex')}`;
    let st: fs.BigIntStats;
    try {
      // lstat, never stat (w8106 review 3): a worker may plant a link at the lock; anything there but a regular file is junk,
      // moved aside and removed, and never linked back (a link of a planted link made a hard link to its target); only a fresh
      // regular file moved aside by a racing waiter is linked back, below
      st = fs.lstatSync(lock, { bigint: true });
    } catch {
      // w8232: a junction whose target became a file is no entry to lstat (ENOENT on BEAST's ReFS, measured) while its folder
      // still lists it and making the lock answers EEXIST: the registry was locked for good. isLink calls such a name a link.
      // Under contention isLink can call a holder's live lock one too (w8232 review: about 6,800 times in 6 s), so only rmdir
      // may remove it: rmdir removes the junction without following it and keeps its target (measured), and refuses a regular
      // file (ENOENT on Windows, measured; ENOTDIR elsewhere). Never rmSync or unlink here.
      try {
        if (isLink(lock)) fs.rmdirSync(lock);
      } catch {
        // not removed: the next try looks again
      }
      return; // gone already: the next try makes it
    }
    try {
      // w8216: lstat alone judges a fresh lock. isLink's realpath fails while the holder deletes its lock (ENOENT, and EPERM or
      // EBADF on Windows), which took a live lock for a link and moved it: two holders at once, measured giving two keys one port
      // on BEAST (4 of 400 runs of 16 processes on main). Only a regular file is a holder's: a symbolic link is not a file to
      // lstat, and a junction is a folder to it (Node 24 on Windows), so either is still junk here.
      if (st.isFile() && !stale(Number(st.mtimeMs))) return;
      fs.renameSync(lock, dead);
    } catch {
      return; // gone already: the next try makes it
    }
    // w8216 review 3: two waiters may judge one dead lock. The first moves it and makes its own; the second, stalled between its
    // look and its rename, then moved the first one's live lock (measured: two keys one port). A fresh regular file is not the
    // one judged (that was stale or junk), so it is put back by a hard link, which never replaces a lock made meanwhile (rename
    // would), then checked to be that file. Judged by its date, not its file id: ext4 gives a just-freed inode number to the next
    // new file, so the live lock can carry the dead one's id (w8216 review 4, Linux CI).
    try {
      const moved = fs.lstatSync(dead, { bigint: true });
      if (moved.isFile() && !stale(Number(moved.mtimeMs))) {
        try {
          fs.linkSync(dead, lock);
          const back = fs.lstatSync(lock, { bigint: true });
          // a link that is not that file (a swap at the aside name, on a system whose link follows a symbolic link) goes again
          if (!back.isFile() || back.ino !== moved.ino || back.dev !== moved.dev) fs.rmSync(lock, { force: true });
        } catch {
          // a newer lock is there (EEXIST), or no hard links here: its holder finds its token gone and gives no port this time
        }
        fs.rmSync(dead, { force: true });
        return;
      }
    } catch {
      // gone from the aside name: nothing to put back
    }
    // the judged one is junk or a dead process's: not put back
    // never removed recursively (a planted folder's contents are a worker's): an empty folder goes, a full one stays as junk
    try {
      if (fs.lstatSync(dead).isDirectory() && !isLink(dead)) fs.rmdirSync(dead);
      else fs.rmSync(dead, { force: true });
    } catch {
      // left aside under its own name: the lock's name is free again either way
    }
  };

  /**
   * Runs f under the lock. f gets `ours` (whether the lock is still this call's: its token is in it, so a lock taken over after
   * lockStaleMs is not written under) and `until`, the one deadline of the whole wait, the rename's retries included.
   */
  const locked = <T>(f: (ours: () => boolean, until: number) => T): T | undefined => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // the registry's folder is a real one (w8106 review 3): a link or a junction there would put the lock and the file elsewhere
    const folder = fs.lstatSync(path.dirname(file));
    if (!folder.isDirectory() || isLink(path.dirname(file))) return undefined;
    const real = fs.realpathSync.native(path.dirname(file));
    // the same folder after the lock is made (w8106 review 4): one swapped for a link meanwhile gets no registry written there
    const same = () => {
      const st = fs.statSync(path.dirname(file));
      return st.dev === folder.dev && st.ino === folder.ino && fs.realpathSync.native(path.dirname(file)) === real;
    };
    const until = clock() + (d.lockWaitMs ?? LOCK_WAIT_MS);
    const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
    const lockNamed = () => {
      try {
        fs.lstatSync(lock);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    };
    let refusedUnnamed = 0;
    // w8234 (review 2): the lock is made under a name of this call's own and hard-linked into place. A link is never followed at
    // its new name: a junction or a symbolic link there, dangling or not, answers EEXIST like a lock (measured on BEAST's ReFS),
    // so nothing is ever made through one, with no window between a look and the create; a dangling one is then removed
    // by takeOverStale's rmdir (w8232). The own name carries the random token
    // and the attempt, so no worker can plant a link there first. The token is in it before the link, so the lock is never
    // empty. Hard links are on NTFS, ReFS, APFS and ext4; a folder whose file system refuses them gives no port (fails toward
    // no cache, like a folder that refuses new files).
    for (let attempt = 0; ; attempt++) {
      const own = `${lock}.new-${token}-${attempt}`;
      let ownId: fs.BigIntStats;
      try {
        const fd = fs.openSync(own, 'wx');
        try {
          fs.writeSync(fd, token);
          ownId = fs.fstatSync(fd, { bigint: true });
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // a full disk, an I/O error or a folder that refuses new files: no lock this call, and nothing left behind
        try {
          fs.rmSync(own, { force: true });
        } catch {
          // a leftover under this call's own name only
        }
        return undefined;
      }
      try {
        // w8365: checked to be the file made above. A worker that swapped `own` for a link (sharedLock off: it may write this
        // folder) would have macOS's link make the kept lock a second name for whatever the link leads to.
        if (!linkSame(own, lock, ownId)) return undefined;
      } catch (e) {
        const held = (e as NodeJS.ErrnoException).code === 'EEXIST';
        // A Windows refusal is waited out while a lock is there. A lock being deleted is neither lstat'd nor listed (measured on
        // BEAST), so with no name there it is tried only a few times (about 60 ms): a real denial (a folder that refuses new
        // files) costs that, never the whole wait (w8216 review 3)
        if (!held && !(transientOnWindows(e, platform) && (lockNamed() || ++refusedUnnamed <= REFUSED_UNNAMED_TRIES))) return undefined;
        if (held) takeOverStale();
        if (clock() >= until) return undefined;
        sleep(15);
        continue;
      } finally {
        try {
          fs.rmSync(own, { force: true });
        } catch {
          // a leftover under this call's own name only: the lock is the other name
        }
      }
      break;
    }
    // Whose the lock is: true or false, or undefined when it cannot be read just now (a sharing violation on Windows). Judged by
    // lstat, an open that follows no link and fstat of the same file, never by realpath: on Windows readRegularFile's isLink
    // calls a lock whose realpath fails a link, which made a holder's own lock someone else's (w8216 review).
    const whose = (): boolean | undefined => {
      let fd: number | undefined;
      try {
        const look = fs.lstatSync(lock, { bigint: true });
        if (!look.isFile()) return false; // a link or a folder is never this call's lock
        fd = fs.openSync(lock, fs.constants.O_RDONLY | NONBLOCK | NOFOLLOW);
        const st = fs.fstatSync(fd, { bigint: true }); // bigint: ReFS file ids pass 2^53
        if (!st.isFile() || st.ino !== look.ino || st.dev !== look.dev) return false; // replaced: another's
        const b = Buffer.alloc(token.length + 1);
        const n = fs.readSync(fd, b, 0, b.length, 0);
        return b.subarray(0, n).toString('utf8') === token;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ELOOP' || code === 'EMLINK' ? false : undefined;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    };
    const ours = () => whose() === true;
    try {
      if (!same()) return undefined;
      return f(ours, until);
    } finally {
      try {
        // only this call's own lock: one taken over meanwhile is another holder's now
        if (whose() !== false) fs.rmSync(lock, { force: true });
      } catch {
        // a stale lock is taken over after lockStaleMs
      }
    }
  };

  // What this process has read or written of each key: a read that fails now (a sharing violation while another process renames
  // the file in, a lock held too long) must not turn a runner's FF_SCCACHE_PORT into nothing, so the last known port answers.
  const known = new Map<string, number>();
  const remember = (key: string, port: number) => {
    known.set(key, port);
    return port;
  };

  return {
    port(key) {
      try {
        const first = readPorts(file);
        const had = first.ports.get(key);
        if (had !== undefined) return remember(key, had);
        // unreadable for a moment (a sharing violation while a holder renames the file in, w8216): the last known port, else the
        // locked path reads it again, where nobody renames it, and still writes nothing over a file it cannot read
        if (first.unreadable && known.has(key)) return known.get(key);
        const made = locked((ours, until) => {
          clearDangling(file); // w8234: a junction there whose target is gone reads as a folder on NTFS (unreadable for good)
          const cur = readPorts(file);
          const again = cur.ports.get(key);
          if (again !== undefined) return again;
          if (cur.unreadable) return undefined;
          if (cur.bad) {
            if (!ours()) return undefined; // a holder whose lock was taken over never moves a good registry aside
            try {
              fs.renameSync(file, `${file}.bad-${now()}`);
            } catch {
              // nothing to put aside
            }
          }
          const held = new Set(cur.ports.values());
          let port: number | undefined;
          for (let p = POOL_BASE; p < POOL_BASE + POOL_SPAN; p++) {
            if (!held.has(p) && !RESERVED_PORTS.has(p)) {
              port = p;
              break;
            }
          }
          if (port === undefined) return undefined;
          cur.ports.set(key, port);
          // a random part: a name a worker can guess could be a junction planted before this create (w8234 review 2)
          const tmp = `${file}.tmp-${process.pid}-${now()}-${randomBytes(6).toString('hex')}`;
          try {
            // on disk before the rename: a power cut must not leave the new name over an empty file
            const fd = fs.openSync(tmp, 'wx');
            try {
              fs.writeSync(fd, `${JSON.stringify({ ports: Object.fromEntries(cur.ports) }, null, 1)}\n`);
              fs.fsyncSync(fd);
            } finally {
              fs.closeSync(fd);
            }
            // a reader's open handle on Windows refuses the rename for a moment (w8216): tried again until the lock's wait is spent.
            // Not written under a lock found taken over at the check (a missed port this time). A takeover can still land between
            // the check and the rename; that needs this holder stalled past lockStaleMs, or two waiters racing over a dead lock.
            for (;;) {
              clearDangling(file); // w8234: a junction at ports.json whose target is gone refuses the rename (EPERM) every time
              if (!ours()) throw new Error(`${lock} was taken over`);
              try {
                fs.renameSync(tmp, file);
                break;
              } catch (e) {
                if (!transientOnWindows(e, platform) || clock() >= until) throw e;
                sleep(5);
              }
            }
          } catch (e) {
            fs.rmSync(tmp, { force: true });
            throw e;
          }
          return port;
        });
        return made !== undefined ? remember(key, made) : known.get(key);
      } catch {
        return known.get(key);
      }
    },
    peek(key) {
      try {
        const had = readPorts(file).ports.get(key);
        return had !== undefined ? remember(key, had) : known.get(key);
      } catch {
        return known.get(key);
      }
    },
  };
}

/**
 * w8066 (review w8167): on macOS every slot server's socket is in this folder of the worker root, in a folder of its holder's
 * own (`<root>/sccache-sock/<tag>/<slot hash>.sock`, compileCache.ts slotServerAddr). The daemon makes it; the Seatbelt fence
 * closes it to every fenced process but its holder's own folder (server/workerFence.ts sccacheRules), so no worker can name,
 * link or rename another holder's socket: a rule on a socket's path alone does not hold while its folders are writable.
 */
export const SLOT_SOCKET_DIR = 'sccache-sock';
export const slotSocketRoot = (root: string) => path.join(root, SLOT_SOCKET_DIR);

/** The holder's tag in its slot servers' socket names: 12 hex characters of the SHA-256 of its session id (FF_SESSION_ID). */
export const slotServerTag = (holder: string) => createHash('sha256').update(holder).digest('hex').slice(0, 12);

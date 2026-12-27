// How much of each slot cache is only shared copy-on-write clones on macOS (w11626). The daemon makes cache/slots/<sandbox>
// as APFS clones of cache/<tool> (machine/slotCaches.ts), and du counts every clone in full: on m5 on 2026-12-27, 17 slot
// caches read 58.7 GB and held 0.31 GB of their own. disk_usage read the same way made m3 look 24 GB fuller than it was.
import os from 'node:os';
import { runWalk, type WalkCommand } from './diskUsage.ts';

/** The units whose clones are measured: a root's cache/slots/<name>. */
export const isSlotCache = (rel: string): boolean => /^cache\/slots\/[^/]+$/.test(rel);

/** The longest one reading may take; the folders it finished by then are kept. */
export const SLOT_CLONES_BUDGET_MS = 20 * 60_000;

/**
 * Slot cache paths on stdin (one a line, all of them: a clone family is counted once across them), a JSON line for each:
 * {root, nodes: [], shared}. A file's own bytes are all of it when no seed (cache/<tool>) and no slot cache read before it
 * has its clone id (ATTR_CMNEXT_CLONEID), else only its private bytes (ATTR_CMNEXT_PRIVATESIZE); the rest is shared.
 * Private bytes alone would miss blocks only the slot caches share with each other, once the seed has moved on. A folder
 * with a file that could not be read gives no line. Metadata only: it opens no file.
 */
const CLONES_PY = `
import ctypes, json, os, stat, struct, sys, time
if sys.platform != 'darwin':
    sys.exit('not macOS')
libc = ctypes.CDLL('/usr/lib/libc.dylib', use_errno=True)
class A(ctypes.Structure):
    _fields_ = [('n', ctypes.c_ushort), ('r', ctypes.c_uint16), ('c', ctypes.c_uint32), ('v', ctypes.c_uint32),
                ('d', ctypes.c_uint32), ('f', ctypes.c_uint32), ('k', ctypes.c_uint32)]
al = A(5, 0, 0, 0, 0, 0, 0x8 | 0x100)  # ATTR_CMNEXT_PRIVATESIZE | ATTR_CMNEXT_CLONEID
buf = ctypes.create_string_buffer(64)
began = time.monotonic()
def rest():  # asleep half the time, as the walker's duty cycle
    global began
    if time.monotonic() - began >= 0.1:
        time.sleep(0.1)
        began = time.monotonic()
def files(root):  # (allocated, private, clone id) of each file, a hard link once; None for one that cannot be read
    inodes = set()
    for d, _, fs in os.walk(root):
        for f in fs:
            rest()
            p = os.path.join(d, f)
            try:
                s = os.lstat(p)
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(s.st_mode) or s.st_ino in inodes:
                continue
            inodes.add(s.st_ino)
            if libc.getattrlist(os.fsencode(p), ctypes.byref(al), buf, 64, 0x1 | 0x20) != 0:  # NOFOLLOW | ATTR_CMN_EXTENDED
                if os.path.lexists(p):
                    yield None
                continue
            private, clone = struct.unpack_from('=IqQ', buf.raw)[1:]
            yield s.st_blocks * 512, private, clone
units = [u for u in sys.stdin.read().split('\\n') if u]
seen = set()
for cache in sorted({os.path.dirname(os.path.dirname(u)) for u in units}):
    for tool in os.listdir(cache):
        if tool != 'slots' and any(os.path.isdir(os.path.join(u, tool)) for u in units if u.startswith(cache + '/')):
            seen.update(x[2] for x in files(os.path.join(cache, tool)) if x)
for u in sorted(units):
    shared, ok = 0, True
    for x in files(u):
        if x is None:
            ok = False
            continue
        if x[2] in seen:
            shared += max(0, x[0] - x[1])
        seen.add(x[2])
    if ok:
        print(json.dumps({'root': u, 'nodes': [], 'shared': shared}), flush=True)
`;

/**
 * The reader's command: macOS's own python3 (Node has no getattrlist) at nice 19, asleep half the time. Not under
 * taskpolicy, as the walker is: one slot cache and the seeds (108k files, under 4 s of CPU) took 1.7 s with nice alone on
 * m5, 21 s under -c utility, and over 70 s in the background band (-b) at load 35.
 */
export function slotClonesCommand(python = '/usr/bin/python3'): WalkCommand {
  return {
    cmd: python,
    args: ['-I', '-c', CLONES_PY],
    how: 'getattrlist',
    lower: (pid) => {
      try {
        os.setPriority(pid, os.constants.priority.PRIORITY_LOW);
      } catch {
        // gone already
      }
    },
  };
}

/** The bytes of each slot cache that are shared clones, by path; a path it could not tell is missing. Nothing off macOS. */
export async function slotCloneBytes(units: string[], o: { python?: string; budgetMs?: number } = {}): Promise<{ shared: Map<string, number>; error?: string }> {
  const shared = new Map<string, number>();
  if (process.platform !== 'darwin' || !units.length) return { shared };
  const r = await runWalk(slotClonesCommand(o.python), { units, depth: 0, budgetMs: o.budgetMs ?? SLOT_CLONES_BUDGET_MS, workMs: 0, restMs: 0, skip: [] });
  for (const x of r.results) if (typeof x.shared === 'number') shared.set(x.root, x.shared);
  return { shared, ...(r.error ? { error: r.error } : {}) };
}

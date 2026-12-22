/**
 * w5615 (stage 2 of w5544): what the shared lock "on" makes read-only to sandbox workers, in one place for the three fences
 * (Windows labels: machine/lowIntegrity.ts lowTargets; macOS: server/workerFence.ts seatbeltProfile; Linux:
 * machine/writeLock.ts writeLockArgs). No imports beyond node and server/fsLink.ts (node only): the fences and the slot
 * caches all read it.
 *
 * Locked: the seeds of the cloned tool caches (machine/slotCaches.ts SLOT_CACHE_TOOLS, checked equal by its test), `players`
 * (the broker installs, the daemon launches) and `seed` (the Library seed, written by `worker.ts install`). In `tools`, the
 * folders Windows already keeps Medium (lowIntegrity.ts MEDIUM_TOOLS): node, low, unity-low, uv, gh, python, rust, (w8273) agy, (w8987) shellcheck, gitleaks and (w7864)
 * sccache-<version>. uv, gh, agy, shellcheck, gitleaks, python and rust are placed in `tools` on Windows only; on Mac and Linux they are paths that do not
 * exist, which neither fence minds (Seatbelt matches paths, and Landlock only skips the names it is given); the sccache is
 * placed on every OS. Not locked since w8290 (lothsahn, 2026-12-05: "Fix the caches and just make them work"): `cache/sccache`,
 * the compile cache's disk level, which every ffu build writes (the CI runners, `worker.ts tools` and every slot's sccache,
 * under "on" too); a fenced worker may plant a link there, so the CI runners' sccache and the rust-cache stop step run fenced
 * on it (w8297, docs/ffu-sandboxes.md). Also locked (w7864): `cache/sccache-ports`, the daemons' port registry (a fenced worker could otherwise write a port into
 * it or take its lock: a file directly in `cache` is writable under Seatbelt, which denies the locked paths and no literal for `cache`). It is a locked folder of its own and no seed (nothing is cloned from it). Workers still write
 * cache/slots, cache/uv-tools, cache/uv-bin, cache/xdg, cache/sccache and the other tools children; cache/cargo is a seed (w5616), each slot's
 * CARGO_HOME its own clone.
 *
 * A folder on the way to a locked one (cache, cache/nuget, tools) is not locked, but its own entries are: a worker could
 * otherwise rename the locked folder out of it (a Low parent's FILE_DELETE_CHILD on Windows; Landlock's REMOVE right on the
 * parent's hierarchy on Linux) and write it there. So Windows keeps such a parent Medium with each other child Low on its
 * own, and Linux opens only its other children. macOS matches paths, so its denies on the locked paths are enough.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isLink } from '../server/fsLink.ts';

/** The seeds of the cloned caches, under `<root>/cache` ('/'-separated). */
export const SHARED_SEED_DIRS = ['uv', 'pip', 'npm', 'nuget/packages', 'upm', 'dotnet', 'ms-playwright', 'cargo'] as const;
/**
 * w7864: the locked folders of `cache` that are no seed: `sccache-ports`, the daemons' registry of the servers' ports
 * (compileCachePorts.ts), written by the daemons and read by nobody else. (w8290: `cache/sccache`, the disk level, was locked
 * too until lothsahn's "Fix the caches and just make them work" (2026-12-05): it is a worker child now, written by every
 * build, the slots' included, on every machine, the CI runners' sccache fenced on it (w8297).)
 */
export const SHARED_LOCK_CACHE_DIRS = ['sccache-ports'] as const;
/** The tools children the lock keeps from workers on every OS (lowIntegrity.ts MEDIUM_TOOLS, checked equal by its test). */
export const SHARED_LOCK_TOOLS = ['node', 'low', 'unity-low', 'uv', 'gh', 'python', 'rust', 'sccache-0.20.1', 'agy', 'shellcheck', 'gitleaks', 'git-session'] as const;
/**
 * The cache children workers write under the lock (machine/sharedCaches.ts workerToolCacheEnv, workerUvToolDir and the
 * rest; slotCaches.ts slotCacheDir). On Windows `cache` turns Medium, so a missing one could no longer be made by a worker:
 * the daemon makes them before it labels.
 */
export const WORKER_CACHE_CHILDREN = ['slots', 'uv-tools', 'uv-bin', 'asset-store', 'determinism-audit', 'xdg', 'sccache', 'ffu-shared'] as const;

/** The locked paths relative to the root, '/'-separated. `withTools`: and the tools children (Windows keeps those already). */
export function sharedLockRel(withTools = true): string[] {
  return [...SHARED_SEED_DIRS.map((d) => `cache/${d}`), ...SHARED_LOCK_CACHE_DIRS.map((d) => `cache/${d}`), 'players', 'seed', ...(withTools ? SHARED_LOCK_TOOLS.map((t) => `tools/${t}`) : [])];
}

/** The locked paths, absolute. */
export function sharedLockPaths(root: string, withTools = true): string[] {
  return sharedLockRel(withTools).map((r) => path.join(root, ...r.split('/')));
}

/**
 * The folders on the way to the locked paths (not the root), each with the names of its entries that are locked or on the
 * way: `cache` -> uv, pip, npm, nuget, upm, dotnet, ms-playwright; `cache/nuget` -> packages; `tools` -> node, low, unity-low, uv, gh.
 */
export function sharedLockParents(withTools = true): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const rel of sharedLockRel(withTools)) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      if (!out.has(parent)) out.set(parent, new Set());
      out.get(parent)!.add(parts[i]);
    }
  }
  return out;
}

/**
 * Makes the folders the lock's fences list before they apply: the workers' own cache children (a Medium `cache` on Windows,
 * and Landlock's children of `cache` listed at each start, would refuse a worker the first one) and the folders on the way
 * (ff-landlock.py lists each one it is given). Never throws: a folder it cannot make is left to the next start.
 *
 * Never through a link (review w6362): `cache` or `cache/nuget` a junction or symlink a worker planted under off or warn
 * would have it make folders wherever that leads. Such a path is skipped, one folder made at a time.
 */
export function makeSharedLockDirs(root: string, mkdir: (p: string) => void = (p) => fs.mkdirSync(p), link: (p: string) => boolean = isLink): void {
  for (const rel of [...WORKER_CACHE_CHILDREN.map((c) => `cache/${c}`), ...sharedLockParents().keys()]) {
    let q = root;
    const viaLink = (p: string) => {
      for (let x = p; x.length > root.length; x = path.dirname(x)) if (link(x)) return true;
      return false;
    };
    for (const part of rel.split('/')) {
      q = path.join(q, part);
      if (link(q)) break;
      if (fs.existsSync(q)) continue;
      try {
        mkdir(q);
      } catch {
        break; // the next start makes it
      }
      // Review w6374: the folder above may have been swapped for a link between its check and this mkdir, which then made
      // an empty folder wherever that leads. Nothing more is made below it; that one stays (removing it could race too).
      if (viaLink(q)) break;
    }
  }
}

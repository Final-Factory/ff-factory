/**
 * Per-slot tool caches and the shared-cache lock (w5615, stage 2 of w5544; docs/worker-root.md "Per-slot caches and the
 * players broker").
 *
 * Every sandbox worker used to write one set of tool caches (`<root>/cache/<tool>`, sharedCaches.ts workerToolCacheEnv), so
 * one worker could plant a wheel, an npm tarball or a NuGet package every other worker then ran. Now each sandbox gets its
 * own copy-on-write clone, `<root>/cache/slots/<sandbox>/<tool>`, made from the shared seed `<root>/cache/<tool>`:
 * - made when the daemon sees a sandbox without one (a new sandbox, or the first run after this ships), in the background;
 *   counted cache by cache, so a cache whose clone failed is made at a later tick (w6284);
 * - a block clone where the disk has one (APFS clonefile, a reflink on Btrfs or XFS, the Windows copy engine on a ReFS Dev
 *   Drive), a full copy elsewhere (server/proc.ts copyTree); w9062: on Linux with no block clone (ext4) and never under
 *   "on", the entries a tool names by content and never writes in place (uv's archive-v0, npm's content-v2, Playwright's
 *   browser revisions: SlotCacheTool.link) are hard-linked from the seed instead (linkedCopy), and the uv seed gets `uv
 *   cache prune` first (biscuit, 2026-12-12: 15 light folders' clones, full copies, reached 86 GB; one prune of cache/uv
 *   freed 6.10 GB each clone had copied); w11605: under "on" there, symlinks into the seed for what a tool only reads
 *   (SlotCacheTool.symlink), and what a tool unpacks again by itself is left out (SlotCacheTool.skip);
 * - w9062: none made or refreshed while the disk is short of space (lowDisk), and none for an idle light folder with no
 *   folder under "warn" (its agents use the seeds; ensure clones it when the portal makes it);
 * - refreshed once a day while the sandbox is idle: what is new in the clone goes back into the seed first (mergeBack), then
 *   the clone is made again from the seed, so every slot gets what any slot downloaded. Idle is asked again before each
 *   cache is swapped (w11580): a worker that started during the copy keeps the one it has;
 * - each sandbox agent's and editor's environment names its own clone (UV_CACHE_DIR, PIP_CACHE_DIR and the rest).
 * Measured on m5, 2026-11-26: an APFS clone of cache/uv (331 MB) took 1.62 s; `uv run --with pillow` ran in 0.042-0.044 s warm
 * from the clone as from the shared cache (first run 0.067 s against 0.145 s).
 *
 * Merge-back copies only entries the tool names by their content (a wheel's archive folder, a cacache blob, a NuGet
 * package version, a Playwright browser revision), never an environment or an index a tool rewrites in place, and only
 * entries nobody touched for a minute, each copied beside its place and renamed in, so a half-written one never lands.
 * The daemon does every write to the seed; a worker's own writes stay in its clone.
 *
 * daemon.json `sharedLock` (set by `ops_worker machine_update shared_lock`):
 * - unset or "off": nothing changes; workers share the seeds as before;
 * - "warn": clones are made and named in the environment, the players broker is on (machine/playersBroker.ts), and the
 *   daemon logs each write it did not make to the seeds, players, seed and tools: the writes "on" would refuse;
 * - "on": as "warn", and the fences make those folders read-only to workers (Windows: a Medium label, never an ACE;
 *   macOS and Linux: outside the write set), when every sandbox has its clones. Otherwise it holds off, says why, and warns.
 * Way back: `shared_lock off` and the daemon's restart the update makes; the next workers get the shared seeds again.
 */
import { isThere } from './goneSandboxes.ts';
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sharedCacheDir } from "./sharedCaches.ts";
import { isLinkAt, plainDirAt, plainDirAtAsync, writeFileSafe, type WorkerCopy } from "./workerCopy.ts";
import { sharedLockParents, sharedLockRel } from "./sharedLockPaths.ts";
import { isDeadWatchName, isLink, isLinkAsync, linkSame } from "../server/fsLink.ts";
import type { ProcPlace } from "../server/procPlaces.ts";
import { startCheck } from "../server/startChecks.ts";

export type SharedLockSetting = "off" | "warn" | "on";

/** The setting as daemon.json has it; anything unknown is "off". */
export function sharedLockSetting(v: unknown): SharedLockSetting {
  return v === "warn" || v === "on" ? v : "off";
}

/** Where the per-slot clones live, under the shared cache folder. */
export const SLOTS_CHILD = "slots";
export const slotCachesRoot = (root: string) =>
  path.join(sharedCacheDir(root), SLOTS_CHILD);
const SANDBOX_ID = /^[A-Za-z0-9][\w.-]{0,63}$/;
/** A sandbox id the per-slot folders accept: one path segment, nothing that climbs. */
export const okSandboxId = (id: string | undefined): id is string =>
  !!id &&
  SANDBOX_ID.test(id) &&
  id !== "." &&
  id !== ".." &&
  !id.includes("..");
export const slotCacheDir = (root: string, sandbox: string) =>
  path.join(slotCachesRoot(root), sandbox);
/** The clone's done marker: the clone is used only once it is there (a half-made one never is). */
export const MARKER = ".ff-slot-cache.json";

/**
 * How merge-back finds a tool's content-addressed entries, relative to the tool's folder:
 * - `dirs`: [top-level folder pattern, depth]: each folder that deep under a matching top folder is one entry, copied whole
 *   when the seed has none by that name; `done` names a file the entry must hold to count as complete;
 * - `files`: top-level folder patterns under which every file is an entry ('' for the tool folder itself).
 */
interface MergeRule {
  dirs?: { top: RegExp; depth: number; done?: string }[];
  files?: RegExp[];
  /**
   * w10379: the `dirs` entries under a top folder `entries` matches go back only when a file under a top folder `by` matches
   * names them (its whole text is `<top>/<name>`) and goes back with them. uv unpacks a wheel under a RANDOM id, so each slot
   * has its own copy of it; the seed keeps its first pointer, and every other slot's copy would lie there unnamed, copied
   * into every clone until a prune (beast 2026-12-23: 158 of agent11's 315 archives, 6.6 of 7.8 GB, had no pointer). On
   * macOS and Linux uv's pointer is a symlink, which is never merged, so no archive goes back there: `uv cache prune`
   * removed each as garbage before.
   */
  named?: { entries: RegExp; by: RegExp };
}

export interface SlotCacheTool {
  /** The folder under cache/ (and under cache/slots/<sandbox>/). */
  dir: string;
  /** The environment variable that names it. */
  env: string;
  /** How new entries go back to the seed; none: the clone is the slot's own (a tool home, not a cache). */
  merge?: MergeRule;
  /**
   * w5616 (reviews w7445, w7454): a missing clone of it does not hold "on" off (sharedLockBlockers). Only for a tool with no
   * merge rule, whose clone is the slot's own: under "on" its env names the slot's folder even before the clone is made
   * (slotCacheEnv), so its agents start it empty and nothing writes the seed. A tool with a merge rule never has it: until its
   * clone is made, a missing one holds "on" off (slotCaches.test.ts pins this).
   */
  lateClone?: true;
  /** Not on this OS. */
  platforms?: NodeJS.Platform[];
  /**
   * w8088: what bounds the seed's size. "entries": past SEED_CAP_BYTES its oldest entries (by when they reached the seed,
   * none younger than SEED_KEEP_MS) go, down to SEED_PRUNE_TO of the cap: a missing one is only downloaded again. "uv": `uv
   * cache prune` keeps it (sharedCaches.ts UvCachePruner, daily) and each slot's clone (SlotCaches.pruneUvClones). "warn":
   * an entry's loss is no plain download (a Playwright browser goes only with `playwright install`), so past the cap the
   * daily line says so and nothing goes. A tool with no merge rule never grows its seed.
   */
  bound?: "entries" | "uv" | "warn";
  /**
   * w9062: the entries a tool names by their content and never writes in place, as paths of folder-name patterns from the
   * tool's folder (`[[/^archive-v\d+$/]]`: each folder under the first match whole). On a disk with no block clone (Linux
   * ext4) and never under "on", a clone hard-links them from the seed instead of copying them (linkedCopy), so N slots
   * cost one copy of them, not N. Only for entries the tool replaces by a rename and never opens to write: an in-place
   * write through one slot's link would change the seed and every other slot's (cacache's index-v5 is appended to, so
   * npm links only content-v2; cargo trusts what sits in its home and is never linked).
   */
  link?: RegExp[][];
  /**
   * w11605: under "on", on a Linux disk with no block clone, the folders (patterns as `link`) whose files a clone names by a
   * symlink into the seed instead of copying them. Safe where a hard link is not: a write through a symlink is a write to the
   * seed's own path, which the lock refuses, and it opens nothing a worker cannot name already. The folders themselves are
   * the slot's own, so a tool adds and deletes files as in a copy. Only for files the tool never opens to write: such a
   * write would fail, where in a copy it works. A link whose seed file is gone reads as a missing file.
   */
  symlink?: RegExp[][];
  /**
   * w11605: folders (patterns as `link`) left out of a clone on a Linux disk with no block clone, because the tool makes them
   * again from the rest of its cache, offline, when it needs them. A disk with block clones copies them: that costs nothing.
   */
  skip?: RegExp[][];
}

/**
 * The cloned caches, each with the variable its tool reads (sharedCaches.ts workerToolCacheEnv for the sources). uv:
 * archive-v0 holds each unpacked wheel under a random id, and wheels-v* the pointers to them (MergeRule.named); environments-v*,
 * builds-v* and the index cache (simple-v*) are rewritten in place or name the slot's own paths, so they stay in the clone.
 * pip: its http cache and built wheels are named by a hash. npm: _cacache is content-addressed (content-v2, index-v5).
 * NuGet: `<id>/<version>` with `.nupkg.metadata`, which NuGet writes last. Playwright: one folder per browser revision with
 * INSTALLATION_COMPLETE. UPM's cache is a registry mirror, named by package and version. .NET's CLI home holds a
 * first-run sentinel and tool shims: the slot's own. cargo (w5616): CARGO_HOME, the slot's own and never merged back,
 * because cargo trusts what sits in it (`registry/src` is unpacked source it builds as is), so one slot's entry must never
 * reach another; the seed never grows, so a crate it lacks is downloaded again after each daily refresh (REFRESH_MS) of the
 * slot's clone. ffu-slot `take` keeps it (sharedCaches.ts workerCargoHome keeps a home inside the root), and offers a slot first
 * to the taker whose CARGO_HOME built it (ffuSlots.ts `cargoHome`: cargo rebuilds a dependency whose source path changed).
 */
export const SLOT_CACHE_TOOLS: readonly SlotCacheTool[] = [
  {
    dir: "uv",
    env: "UV_CACHE_DIR",
    bound: "uv",
    merge: {
      dirs: [{ top: /^archive-v\d+$/, depth: 1 }],
      files: [/^wheels-v\d+$/],
      named: { entries: /^archive-v\d+$/, by: /^wheels-v\d+$/ },
    },
    // uv unpacks each wheel into a temporary folder and renames it into archive-v0 whole; nothing writes it after
    link: [[/^archive-v\d+$/]],
  },
  {
    dir: "pip",
    env: "PIP_CACHE_DIR",
    merge: { files: [/^http(-v\d+)?$/, /^wheels$/] },
    bound: "entries",
  },
  // npm: an index entry whose content is gone, or content no index names, is a miss and fetched again (cacache checks integrity)
  { dir: "npm", env: "npm_config_cache", merge: { files: [/^_cacache$/] }, bound: "entries", link: [[/^_cacache$/, /^content-v\d+$/]], symlink: [[/^_cacache$/, /^content-v\d+$/]] },
  {
    dir: path.join("nuget", "packages"),
    env: "NUGET_PACKAGES",
    merge: { dirs: [{ top: /^[^.]/, depth: 1, done: ".nupkg.metadata" }] },
    bound: "entries",
  },
  { dir: "upm", env: "UPM_CACHE_ROOT", merge: { files: [/^(?!.*\.lock$)./] }, bound: "entries" },
  { dir: "dotnet", env: "DOTNET_CLI_HOME", lateClone: true },
  {
    dir: "ms-playwright",
    env: "PLAYWRIGHT_BROWSERS_PATH",
    merge: {
      dirs: [{ top: /^[^.]/, depth: 0, done: "INSTALLATION_COMPLETE" }],
    },
    bound: "warn",
    // a browser revision is installed into its own folder once and only run after
    link: [[/^[^.]/]],
    // not the files beside the browser's folder: Playwright writes DEPENDENCIES_VALIDATED there again every 30 days
    symlink: [[/^[^.]/, /./]],
  },
  {
    dir: "cargo",
    env: "CARGO_HOME",
    lateClone: true,
    // a .crate file is written once and then only read; cargo unpacks registry/src from it, and git/checkouts from git/db
    symlink: [[/^registry$/, /^cache$/]],
    skip: [[/^registry$/, /^src$/], [/^git$/, /^checkouts$/]],
  },
];

/** The determinism audit's own folder per slot (FF_DETERMINISM_AUDIT_DIR): made empty, never cloned or merged. */
export const slotAuditDir = (root: string, sandbox: string) =>
  path.join(slotCacheDir(root, sandbox), "determinism-audit");

export interface SlotMarker {
  v: 1;
  /** When the clone was made from the seed (ms). */
  made: number;
  /** Tools cloned, by folder. */
  tools: string[];
  /**
   * w9062: the tools whose clone hard-links content-addressed entries of the seed (SlotCacheTool.link). Under "on" such a
   * clone counts as missing (missingSlotCaches `linkedMissing`) and is made again as a copy: a seed file with a second name
   * in a folder workers write is a way in (machine/lockIn.ts).
   */
  linked?: string[];
  /** w11605: the tools whose clone holds symlinks into the seed (SlotCacheTool.symlink): a whole clone under "on". */
  symlinked?: string[];
}

/**
 * The folder checks of make() and eachUvClone(), each run whole on a thread (server/startChecks.ts, w11127): one realpath of
 * them held BEAST's daemon for up to 43 s. w6212 B2: cache/slots is worker-writable; the daemon writes and deletes only in a
 * plain folder where it should be.
 */
export function madeSlotCacheDir(root: string, sandbox: string): boolean {
  const dir = slotCacheDir(root, sandbox);
  fs.mkdirSync(dir, { recursive: true });
  if (!plainDirAt(dir, root, path.relative(root, dir))) return false;
  fs.mkdirSync(slotAuditDir(root, sandbox), { recursive: true });
  return true;
}

/** Whether `dir` is a plain folder below `root`, a link (or below one, or no folder), or not there. */
export function plainFolderLook(dir: string, root: string): "none" | "link" | "plain" {
  if (!fs.existsSync(dir) && !isLinkAt(dir)) return "none";
  return plainDirAt(dir, root, path.relative(root, dir)) ? "plain" : "link";
}

/** The names in cache/slots, sorted; undefined when it is a link or no plain folder. */
export function slotCacheNames(root: string): string[] | undefined {
  const top = slotCachesRoot(root);
  const look = plainFolderLook(top, root);
  return look === "link" ? undefined : look === "none" ? [] : fs.readdirSync(top).sort();
}

/**
 * What pruneGone and pruneDead ask of cache/slots, in one step on a thread (w10397): on LothDesktop (2026-12-25) the realpaths and
 * the two-level walks of one pass held the daemon for 62.9 s. `plain`: a folder, and no link.
 */
export function slotFoldersLook(root: string): { look: "none" | "link" | "plain"; entries: { name: string; plain: boolean }[] } {
  const top = slotCachesRoot(root);
  const look = plainFolderLook(top, root);
  if (look !== "plain") return { look, entries: [] };
  return { look, entries: fs.readdirSync(top, { withFileTypes: true }).map((e) => ({ name: e.name, plain: e.isDirectory() && !isLink(path.join(top, e.name)) })) };
}

/** The entries of a seed that a merge rule names, each with its bytes and mtime; undefined when it is missing or no plain folder. */
export function seedEntriesLook(seedRoot: string, dir: string, rule: MergeRule): { rel: string; dir: boolean; bytes: number; mtime: number }[] | undefined {
  const seed = path.join(seedRoot, dir);
  if (!fs.existsSync(seed) || !plainDirAt(seed, seedRoot, dir)) return undefined;
  return mergeEntries(seed, rule, Number.MAX_SAFE_INTEGER, 0).map((e) => ({ ...e, ...entrySize(path.join(seed, e.rel)) }));
}

export const hasSlotMarker = (dir: string): boolean => !!readMarker(dir);

export function readMarker(dir: string): SlotMarker | undefined {
  try {
    const m = JSON.parse(
      fs.readFileSync(path.join(dir, MARKER), "utf8"),
    ) as SlotMarker;
    return m && m.v === 1 && Number.isFinite(m.made) && Array.isArray(m.tools) && (m.linked === undefined || Array.isArray(m.linked))
      ? m
      : undefined;
  } catch {
    return undefined;
  }
}

/** The cloned caches on this OS. */
export const slotCacheTools = (
  platform: NodeJS.Platform = process.platform,
): SlotCacheTool[] =>
  SLOT_CACHE_TOOLS.filter((t) => !t.platforms || t.platforms.includes(platform));

/**
 * The caches a sandbox's clone still lacks, by folder: each one its marker does not list or whose folder is gone; every one
 * when there is no marker. A clone counts cache by cache, not by its folder (w6284: slot1 on LothDesktop kept 4 of its 7
 * after uv, npm, upm and dotnet failed at the daemon's start, and was never tried again).
 */
export function missingSlotCaches(
  root: string,
  sandbox: string,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = fs.existsSync,
  /** w9062: a clone the marker says is hard-linked to the seed counts as missing too (the shared lock "on"). */
  linkedMissing = false,
): string[] {
  const dir = slotCacheDir(root, sandbox);
  const m = readMarker(dir);
  return slotCacheTools(platform)
    .filter((t) => !m?.tools.includes(t.dir) || !exists(path.join(dir, t.dir)) || (linkedMissing && !!m.linked?.includes(t.dir)))
    .map((t) => t.dir);
}

/**
 * w9062: whether the disk at `dir` makes block clones (a Btrfs or XFS reflink): a one-byte file copied with
 * COPYFILE_FICLONE_FORCE, which fails where the disk has none (Linux ext4: EOPNOTSUPP or EXDEV). Meaningful on Linux only,
 * where links are made: libuv forces a clone with the FICLONE ioctl there and answers ENOSYS elsewhere (macOS too). A probe
 * file that cannot be written counts as a disk with clones, so nothing is linked on a guess.
 */
export function hasBlockClone(dir: string): boolean {
  return probeBlockClone(dir) !== false;
}

/**
 * w10379: whether clones at `dir` share their blocks with the seed, so that removing one frees next to nothing. Windows and
 * macOS: yes, never probed (libuv answers ENOSYS there whatever the disk does, and the copy tool clones on ReFS and APFS;
 * an NTFS pool is taken for one too, which only leaves its caches alone). Linux: the probe; a full disk, which cannot
 * answer, counts as one without clones.
 */
export function sharesBlocks(dir: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" || platform === "darwin" || probeBlockClone(dir) === true;
}

/** The probe itself; undefined when the disk is too full to tell. Its names are random and never followed: a worker may write in `dir`. */
function probeBlockClone(dir: string): boolean | undefined {
  const a = path.join(dir, `.ff-clone-probe-${randomUUID()}`);
  const b = `${a}.copy`;
  const full = (e: unknown) => ["ENOSPC", "EDQUOT"].includes((e as NodeJS.ErrnoException).code ?? "");
  try {
    fs.writeFileSync(a, "x", { flag: "wx" });
  } catch (e) {
    if (!full(e)) return true;
    fs.rmSync(a, { force: true });
    return undefined;
  }
  try {
    fs.copyFileSync(a, b, fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL);
    return true;
  } catch (e) {
    if (full(e)) return undefined;
    const code = (e as NodeJS.ErrnoException).code;
    return !(code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV" || code === "EINVAL" || code === "ENOSYS");
  } finally {
    fs.rmSync(a, { force: true });
    fs.rmSync(b, { force: true });
  }
}

/**
 * w9062: `seed` copied to `fresh` (which must not exist) with each entry `link` names hard-linked (`copy` with hardLink:
 * GNU `cp -al`, a worker's rights), the rest copied as before. Folders on the way to a linked entry are made here, one
 * level at a time, from what readdir says is a folder (never a link). An entry whose link fails (another disk, the fence
 * refuses it) is copied instead and named in `fellBack`. Returns the entries linked and the ones that fell back.
 * w11605: with `symLink` they are symlinks to the seed's files instead (GNU `cp -Rs`); a folder `skip` names is left out.
 */
export async function linkedCopy(
  seed: string,
  fresh: string,
  link: RegExp[][],
  copy: WorkerCopy,
  removeTree: (dir: string) => Promise<void>,
  o: { symLink?: boolean; skip?: RegExp[][] } = {},
): Promise<{ linked: number; fellBack: string[] }> {
  const how = o.symLink ? { symLink: true } : { hardLink: true };
  let linked = 0;
  const fellBack: string[] = [];
  const walk = async (rel: string, pats: RegExp[][], skips: RegExp[][]) => {
    fs.mkdirSync(path.join(fresh, rel));
    for (const e of fs.readdirSync(path.join(seed, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      const src = path.join(seed, r);
      const dst = path.join(fresh, r);
      const matching = (ps: RegExp[][]) => (e.isDirectory() && !e.isSymbolicLink() ? ps.filter((p) => p[0]!.test(e.name)) : []);
      const here = matching(pats);
      const out = matching(skips);
      if (out.some((p) => p.length === 1)) continue;
      if (here.some((p) => p.length === 1)) {
        try {
          await copy(src, dst, { links: "keep", ...how });
          linked++;
          continue;
        } catch (err) {
          fellBack.push(`${r} (${(err as Error).message.split("\n")[0]!.slice(0, 120)})`);
          if (fs.existsSync(dst)) await removeTree(dst);
        }
      } else if (here.length || out.length) {
        await walk(r, here.map((p) => p.slice(1)), out.map((p) => p.slice(1)));
        continue;
      }
      await copy(src, dst, { links: "keep" });
    }
  };
  await walk("", link, o.skip ?? []);
  return { linked, fellBack };
}

/**
 * A sandbox's environment for its own clones (every sandbox agent and editor, with sharedLock "warn" or "on"). A tool whose
 * clone is not made yet keeps the shared seed under "warn"; under "on" it gets its slot's folder all the same (empty until
 * the clone is made: a download, never a refused write). The determinism audit folder is the slot's own either way.
 */
export function slotCacheEnv(
  root: string | undefined,
  sandbox: string | undefined,
  setting: SharedLockSetting,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = fs.existsSync,
): Record<string, string> {
  if (!root || setting === "off" || !okSandboxId(sandbox)) return {};
  const dir = slotCacheDir(root, sandbox);
  const made = readMarker(dir);
  const out: Record<string, string> = {
    FF_DETERMINISM_AUDIT_DIR: slotAuditDir(root, sandbox),
  };
  for (const t of SLOT_CACHE_TOOLS) {
    if (t.platforms && !t.platforms.includes(platform)) continue;
    const own = path.join(dir, t.dir);
    if (setting === "on" || (made?.tools.includes(t.dir) && exists(own)))
      out[t.env] = own;
  }
  return out;
}

export interface SlotCachesDeps {
  root: string;
  setting: SharedLockSetting;
  /** Every sandbox the pool knows, and whether nothing runs in it now (no agent, no editor, no build). */
  sandboxes: () =>
    | { id: string; idle: boolean }[]
    | Promise<{ id: string; idle: boolean }[]>;
  /**
   * The copy with a worker's rights (machine/workerCopy.ts workerCopier; a block clone where the disk has one): the seed
   * and the clones are folders workers can change under "warn", so the daemon never reads them with its own (w6212 B1).
   */
  copy: WorkerCopy;
  removeTree: (dir: string) => Promise<void>;
  /**
   * w5615: the shared lock is on: each entry merged back into a seed is locked in place (machine/lockIn.ts), or removed
   * again. Missing under off and warn.
   */
  lockIn?: (dst: string) => Promise<boolean>;
  log: (l: string) => void;
  now?: () => number;
  /** How old a clone gets before an idle sandbox's is made again (default a day). */
  refreshMs?: number;
  /** How long tick waits for `sandboxes` before it gives up for this tick (default SANDBOXES_MS). */
  sandboxesMs?: number;
  /** w8088: how long a gone sandbox's folder must be untouched before it goes (default GONE_MS). */
  goneMs?: number;
  /** w8088: how long one tick may spend removing gone sandboxes' folders (default PRUNE_BUDGET_MS). */
  pruneBudgetMs?: number;
  /** w8088: how long a tick runs before it logs where it is (default STUCK_MS). */
  stuckMs?: number;
  /**
   * w8088: `uv cache prune` of one folder (a slot's uv clone): the bytes it freed, or the error. uv waits by itself while
   * another uv process uses that cache, and removes only what no environment or wheel pointer names. Missing: not pruned.
   */
  pruneUv?: (dir: string) => Promise<{ bytes?: number; error?: string }>;
  /** w8088: the size a seed with a bound keeps under (default SEED_CAP_BYTES). */
  seedCapBytes?: number;
  /**
   * w8088 (review w8126 1): whether a sandbox of this id is still on disk (its light folder, its pool record's path or a
   * folder of that name in the sandbox root). A gone folder whose sandbox answers true is kept whatever the list said, so a
   * list that failed in part (light.list() answers [] when it cannot read, a damaged sandboxes.json) removes nothing. A
   * throw counts as true. Missing: only the list decides (tests).
   */
  stillThere?: (id: string) => boolean;
  /**
   * w8448: this machine's processes with their executable and, where the OS shows it, working folder (server/procPlaces.ts;
   * Windows shows no working folder), or undefined when the list cannot be read. Read once per refresh: a clone one of them
   * runs from is left as it was. Missing: none known (tests).
   */
  places?: () => Promise<readonly ProcPlace[] | undefined>;
  /**
   * w8448: after the OS refused to rename a clone, the processes holding a file in it open, as lines naming them, or undefined
   * when they cannot be read (Windows: the open-handle finder of server/agentNodeHolders.ts, which sees only the processes
   * below Medium integrity, the Low workers): their names and how many of those processes it could not read, or why the read
   * failed. Missing: not looked for (macOS, Linux, tests).
   */
  openHolders?: (dir: string) => Promise<{ holders: string[]; unread: number } | { error: string }>;
  /** w8448: the OS whose rename errors are read (default process.platform). */
  platform?: NodeJS.Platform;
  /** w8448: the rename of a clone (fs.renameSync; tests stand in a refusal). */
  rename?: (from: string, to: string) => void;
  /** w8594: what the dead-cache rule (pruneDead) does: daemon.json deadSlotCacheMode (default here "off"; the daemon's "warn"). */
  deadMode?: DeadSlotCacheMode;
  /**
   * w8623 (review of the enforce): under deadMode "on", why an IDLE light folder the pool still lists keeps its cache, warn
   * only: under sharedLock "on" a worker resumed in that folder is started with no create op, so no ensure(), and is pointed at
   * the missing clones (cold caches for its whole run). Unset: removed as before. A gone folder's cache is removed either way.
   */
  keepIdleListed?: string;
  /**
   * w8594: whether a worker that runs or that a request still waits for (a stopped one, on CI or a person) belongs to this
   * sandbox: its cache is never dead. A throw counts as true. Missing: none (tests).
   */
  inUse?: (id: string) => boolean;
  /** w8594: how long a dead slot cache must be untouched before the rule takes it (default DEAD_MS). */
  deadMs?: number;
  /** w8594: a folder's bytes, for the warn line (default treeBytes, off the loop). */
  sizeOf?: (dir: string, o?: { budget?: number; stop?: () => boolean }) => Promise<number>;
  /** w9235: total time budget for sizing dead caches in one pruneDead warn pass (default DEAD_SIZE_BUDGET_MS). */
  deadSizeBudgetMs?: number;
  /**
   * w9062: a clone may hard-link the seed's content-addressed entries (SlotCacheTool.link) where the disk has no block
   * clone, never under "on". The daemon sets it on Linux (daemon.json slotCacheLinks "off" unsets it). Missing: never.
   */
  hardLinks?: boolean;
  /**
   * w11605: under "on", where the disk has no block clone, a clone may name the seed's files by symlink (SlotCacheTool.symlink)
   * and leave out what its tool makes again (skip). The daemon sets it as hardLinks. Missing: never.
   */
  symLinks?: boolean;
  /** w9062: whether the disk at a slot folder makes block clones (default hasBlockClone). */
  blockClone?: (dir: string) => boolean;
  /**
   * w9062: a `uv cache prune` of the uv seed no older than SEED_UV_FRESH_MS, waited for before the seed is cloned
   * (sharedCaches.ts UvCachePruner.fresh): the bytes freed, undefined when none was due. Missing: not pruned.
   */
  pruneSeedUv?: (maxAgeMs: number) => Promise<number | undefined>;
  /**
   * w10379: asked before the clones' lane is taken: whether pruneSeedUv can run inside it without waiting for it. On Windows
   * under "on" the daemon first makes the seed anew, once per process, in that same lane (exclusive); asked for from inside
   * it, the two waited on each other for 35 minutes and the seed was cloned unpruned (beast, 14 times in a day). False: the
   * seed is cloned without a prune. Missing: it always can.
   */
  seedReady?: () => Promise<boolean>;
  /** w10379: how long the clones' lane waits for it (default SEED_READY_MS). */
  seedReadyMs?: number;
  /**
   * w9062: why the disk is short of space now (the daemon's low-space signal), or undefined. While it says so no clone is
   * made or refreshed: a sandbox without one keeps the shared seeds under "warn" and starts its own empty under "on".
   */
  lowDisk?: () => string | undefined;
  /**
   * w10379: what trimIdle does with an idle light folder's cache under the FFU floor (daemon.json idleSlotCacheFloorMode).
   * Anything but "off" also has a starting worker's missing clones made while the disk is short (ensureStart), and "on"
   * leaves an idle light folder without a cache folder to that. Missing: "off".
   */
  idleFloorMode?: IdleSlotCacheFloorMode;
  /**
   * w10379: why the disk is too full even for a starting worker's clones, or undefined. `copies`: the disk makes no block
   * clones, so they take their full size. Missing: never too full.
   */
  tooFull?: (copies: boolean) => string | undefined;
  /** w10379: how long after a trim the free space is read again (default TRIM_SETTLE_MS; APFS frees late). */
  settleMs?: number;
}

/**
 * w10379: daemon.json `idleSlotCacheFloorMode`, every OS. Under the shared lock "on" the dead-cache rule keeps the caches of
 * idle listed light folders (keepIdleListed), full copies on a disk without block clones: biscuit kept 57 GB of them at 30 GB
 * free (2026-12-23). While the drive is under the FFU floor a clean-up pass takes them, the longest untouched first, until the
 * floor is met. "warn" (the default) logs which would go; "off" is the way back, for the clones at a worker's start too.
 * Anything else is "warn": a mistyped value never deletes.
 */
export type IdleSlotCacheFloorMode = "off" | "warn" | "on";
export function idleSlotCacheFloorMode(v: unknown): IdleSlotCacheFloorMode {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return s === "on" || s === "off" ? s : "warn";
}
/**
 * The mode this daemon runs by, and why it is less than asked. The trim needs the shared lock "on" (else pruneDead takes idle
 * caches after 2 h anyway) with the dead rule "on", and agent hosts, whose start waits for the clones to be made again; it
 * never does more than ffuFloorMode.
 */
export function idleSlotCacheFloor(o: { asked: unknown; floorMode: "off" | "warn" | "on"; deadMode: DeadSlotCacheMode; lockOn: boolean; hosted: boolean }): { mode: IdleSlotCacheFloorMode; line: string } {
  const asked = idleSlotCacheFloorMode(o.asked);
  const no =
    asked === "off" ? undefined
    : !o.lockOn ? 'the shared lock is not "on", so the dead slot cache rule judges idle caches'
    : o.deadMode !== "on" ? 'deadSlotCacheMode is not "on"'
    : !o.hosted ? "this daemon runs no agent hosts, so a start would not wait for its clones"
    : o.floorMode === "off" ? "ffuFloorMode is off"
    : undefined;
  const mode = no ? "off" : asked === "on" && o.floorMode === "warn" ? "warn" : asked;
  const from = o.asked === undefined ? "the default" : typeof o.asked === "string" && o.asked.trim().toLowerCase() === asked ? "daemon.json idleSlotCacheFloorMode" : `daemon.json idleSlotCacheFloorMode ${JSON.stringify(o.asked)} is not "on", "warn" or "off"`;
  const less = no ?? (mode !== asked ? "ffuFloorMode is warn" : undefined);
  return { mode, line: `slot caches: idle caches under the FFU floor: ${mode} (${from}${less ? `: ${asked}; ${less}` : ""}) (w10379)` };
}
/** w10379: between a trim and the next look at the free space. */
export const TRIM_SETTLE_MS = 5_000;
/** w10379: a removal that frees less than this gained next to nothing (a full copy holds 2 to 7 GB, measured on biscuit). */
export const TRIM_GAIN_BYTES = 256 * 2 ** 20;
/** w10379: how long no cache is trimmed after two such removals in a row. */
export const TRIM_NO_GAIN_MS = 24 * 3600_000;
/** w10379: how long the clones' lane waits for the uv seed before it clones it without a prune. */
export const SEED_READY_MS = 10 * 60_000;

/**
 * w8594 (lothsahn: "The recent cleanups--why did they not get cleaned up by the daemon automatically?"): daemon.json
 * `deadSlotCacheMode`, every OS. "warn" (the default) logs each dead slot cache once per daemon start (and again when it
 * changed) with its size, and lists it in the cleanup facts' deadSlotCaches, an ff-leftovers KEEP row that says it is dead;
 * "on" also removes it in the gone lane; "off" does neither (the way back). Anything else is "warn".
 */
export type DeadSlotCacheMode = "off" | "warn" | "on";
export function deadSlotCacheMode(v: unknown): DeadSlotCacheMode {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return s === "warn" || s === "off" ? s : "on";
}
/** w8594: the daemon's start line for the mode, naming where it came from. */
export function deadSlotCacheModeLine(v: unknown): string {
  const mode = deadSlotCacheMode(v);
  const said = v === undefined ? " (the default)" : typeof v === "string" && v.trim().toLowerCase() === mode ? " (daemon.json deadSlotCacheMode)" : ` (daemon.json deadSlotCacheMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `slot caches: dead slot cache rule ${mode}${said} (w8594)`;
}
/**
 * w8594: a dead slot cache, the folder of an idle light folder (no live agent, editor or build, and no worker a request
 * waits for) or of a sandbox the pool no longer lists, goes once nothing in it changed for this long. Measured on
 * LothDesktop 2026-12-06 (w8581): 18 such folders, 2.6 to 13.8 GB each, untouched 2 h or more, while the gone rule
 * (GONE_MS) waited for a day and never saw a light folder that was still on disk.
 */
export const DEAD_MS = 2 * 3600_000;
const LIGHT_SANDBOX = /^agent\d{1,3}$/;


/**
 * w8448: whether a rename's error may mean a process holds a file in the folder. Windows refuses to rename a folder with any
 * file in it open: libuv reports ERROR_ACCESS_DENIED as EPERM (BEAST, 2026-12-05, agent11's cargo clone) and a sharing or
 * lock violation as EBUSY; its EACCES (elevation required, a file it cannot reach) is never a held file. macOS and Linux
 * rename a folder in use; there only EBUSY (a mount point) is that, and EPERM or EACCES is a real permission failure.
 */
export function busyRename(code: string | undefined, platform: NodeJS.Platform): boolean {
  return code === "EBUSY" || (platform === "win32" && code === "EPERM");
}

/** w8448: "pid <n> …" lines, one per pid (the first kept: the process list's names the program's path). */
export function byPid(names: readonly string[]): string[] {
  const seen = new Set<string>();
  return names.filter((n) => {
    const pid = /^pid (\d+)/.exec(n)?.[1] ?? n;
    if (seen.has(pid)) return false;
    seen.add(pid);
    return true;
  });
}

/**
 * w8448: the open-handle finder's answer (server/agentNodeHolders.ts holdersScript, run by the daemon on Windows): its
 * holders as "pid <n> <name>" lines and how many processes it could not read, or why it failed.
 */
export function openHoldersAnswer(
  r: { code: number; stdout: string; stderr: string; timedOut?: boolean },
  parse: (out: string) => { pid: number; name: string }[] | undefined,
): { holders: string[]; unread: number } | { error: string } {
  if (r.timedOut) return { error: "it did not answer in time" };
  const got = r.code === 0 ? parse(r.stdout) : undefined;
  if (!got) return { error: `${r.code}: ${(r.stderr || r.stdout).replace(/\s+/g, " ").trim().slice(-200)}` };
  const unread = Number(/unread=(\d+)/.exec(r.stdout)?.[1] ?? 0);
  return { holders: byPid(got.map((h) => `pid ${h.pid} ${h.name}`)), unread };
}

const HOLDERS_SHOWN = 5;
/** At most HOLDERS_SHOWN names, then how many more. */
export function holderList(names: readonly string[]): string {
  const more = names.length - HOLDERS_SHOWN;
  return names.slice(0, HOLDERS_SHOWN).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/**
 * w8448: the processes of a process list whose executable or working folder lies in `dir`, as "pid <n> <exe>" lines (the
 * working folder named when it is what matched).
 */
export function placesIn(dir: string, places: readonly ProcPlace[]): string[] {
  return places.flatMap((p) => {
    if (p.exe && inFolder(dir, p.exe)) return [`pid ${p.pid} ${p.exe}`];
    if (p.cwd && inFolder(dir, p.cwd)) return [`pid ${p.pid} ${p.exe ?? "?"} (working in ${p.cwd})`];
    return [];
  });
}

export const REFRESH_MS = 24 * 3600_000;
/**
 * After a clone with a failed cache, how long before tick tries that sandbox again (w6284), so one that keeps failing neither
 * logs every 10 minutes nor holds back the other sandboxes. retryNow (the daemon, once its Low node copies exist) clears it.
 */
export const RETRY_MS = 3600_000;
/** An entry touched this recently may still be being written: merge-back leaves it for the next pass. */
export const QUIET_MS = 60_000;
/** How long tick waits for the pool's answer: one that never comes must not leave `busy` set and stop every refresh. */
export const SANDBOXES_MS = 120_000;
/** How long the idle check waits for what holds the trees (machine/unitySlots.ts holds; its Windows listing may take 60 s). */
export const HOLDS_MS = 90_000;
/**
 * w8088: the cache folder of a sandbox the pool no longer lists (a light agent folder that was deleted) goes once nothing in
 * it changed for this long. Nothing can use it meanwhile (a sandbox's environment names only its own folder), so the wait
 * only covers a folder whose sandbox is being made or listed late; a day is far past any of those.
 */
export const GONE_MS = 24 * 3600_000;
/** w8088: how long one tick spends removing gone sandboxes' folders before it leaves the rest for the next tick. */
export const PRUNE_BUDGET_MS = 5 * 60_000;
/**
 * w8088: a tick that has run this long logs where it is, hourly (on LothDesktop the tick after a restart held 70 minutes
 * and more with no write and no log line, every later tick returning at once behind it).
 */
export const STUCK_MS = 60 * 60_000;
/** w8144: the file in a slot folder that keeps when its uv clone was last pruned (ms since the epoch). */
export const UV_PRUNED = ".ff-uv-pruned";
/** w8088: a gone sandbox's folder is renamed to this prefix first, so no half-removed folder keeps its sandbox's name. */
export const GONE_PREFIX = ".ff-gone-";
/** w8088: how often each listed slot's uv clone gets `uv cache prune` (measured: 3.1 of 4.0 GB of a day-old clone went). */
export const UV_SLOT_PRUNE_MS = 24 * 3600_000;
/** w8088: how often the seeds' sizes are read and bounded. */
export const SEED_CHECK_MS = 24 * 3600_000;
/** w8088: a seed with a bound stays under this (measured 2026-12-04 on LothDesktop: the largest, uv, 2.4 GB; npm 0.8 GB). */
export const SEED_CAP_BYTES = 5 * 2 ** 30;
/** w8088: a seed over its cap is trimmed down to this share of it, so the next day does not trim again. */
export const SEED_PRUNE_TO = 0.8;
/** w8088: an entry younger than this never goes from a seed, whatever its size: the slots cloned lately rely on it. */
export const SEED_KEEP_MS = 30 * 24 * 3600_000;
/** w9062: a seed uv cache pruned longer ago than this is pruned again before a clone of it is made. */
export const SEED_UV_FRESH_MS = 6 * 3600_000;

/**
 * w8088: the newest change in a slot's cache folder, two levels down (the folder, each cache in it and their first level),
 * from lstat so a link is never followed. mtime only: a change of rights (the installer's ownership pass, w8082) is no use. A tool writes its entries there (uv's archive-v0, npm's _cacache, cargo's registry),
 * so a folder in use shows it; a gone sandbox's folder only ages. An entry that cannot be read counts as changed now (kept).
 */
export function lastTouched(dir: string, depth = 2): number {
  let newest = 0;
  // Review of w8088: Node 24.22.1 on Windows answers lstat of a junction as a plain folder (measured on LothDesktop's ReFS
  // V:); readdir's entries and isLink (realpath) see it. So a folder is gone into only when readdir called it a folder.
  const walk = (p: string, d: number) => {
    try {
      newest = Math.max(newest, fs.lstatSync(p).mtimeMs);
    } catch {
      newest = Infinity;
      return;
    }
    if (d === 0) return;
    let es: fs.Dirent[];
    try {
      es = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      newest = Infinity;
      return;
    }
    for (const e of es) {
      const q = path.join(p, e.name);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(q, d - 1);
      else walk(q, 0);
    }
  };
  if (isLink(dir)) return Infinity;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return fs.lstatSync(dir).mtimeMs;
  } catch {
    return Infinity;
  }
  walk(dir, depth);
  return newest;
}

/** `p`, or a rejection naming `what` once `ms` pass with no answer. */
export function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer in ${Math.round(ms / 1000)} s`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * Each sandbox's idleness for a refresh, from one read of what holds the trees (review w6281): a `holds` that fails or does
 * not answer within `ms` counts every sandbox busy, so a refresh can only wait for it, never start under a batch run.
 */
export async function idleForRefresh<S extends { id: string }, H>(
  list: S[],
  holds: () => Promise<H>,
  quiet: (s: S, h: H) => boolean,
  ms = HOLDS_MS,
): Promise<{ id: string; idle: boolean }[]> {
  const h = await within(holds(), ms, "the holds").then(
    (v) => ({ v }),
    () => undefined,
  );
  return list.map((s) => ({ id: s.id, idle: h !== undefined && quiet(s, h.v) }));
}

/** Every entry of `tool` in `src` (a clone) that `rule` names, as paths relative to the tool folder, with their kind. */
export function mergeEntries(
  src: string,
  rule: MergeRule,
  now: number,
  quietMs = QUIET_MS,
): { rel: string; dir: boolean }[] {
  const out: { rel: string; dir: boolean }[] = [];
  const list = (d: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const quiet = (p: string) => {
    try {
      return now - fs.lstatSync(p).mtimeMs >= quietMs;
    } catch {
      return false;
    }
  };
  for (const top of list(src)) {
    if (top.name === MARKER || top.name.startsWith(".ff-merge-")) continue;
    for (const r of rule.dirs ?? []) {
      if (!r.top.test(top.name) || !top.isDirectory()) continue;
      let level: string[] = [top.name];
      for (let i = 0; i < r.depth; i++)
        level = level.flatMap((rel) =>
          list(path.join(src, rel))
            .filter((e) => e.isDirectory() && !e.name.startsWith(".ff-merge-"))
            .map((e) => path.join(rel, e.name)),
        );
      for (const rel of level) {
        const abs = path.join(src, rel);
        if (r.done && !fs.existsSync(path.join(abs, r.done))) continue;
        if (quiet(abs)) out.push({ rel, dir: true });
      }
    }
    const fileRule = (rule.files ?? []).find((re) => re.test(top.name));
    if (!fileRule) continue;
    if (top.isFile()) {
      if (quiet(path.join(src, top.name)))
        out.push({ rel: top.name, dir: false });
      continue;
    }
    if (!top.isDirectory()) continue;
    const walk = (rel: string) => {
      for (const e of list(path.join(src, rel))) {
        const r2 = path.join(rel, e.name);
        if (e.isDirectory()) walk(r2);
        else if (
          e.isFile() &&
          !e.name.endsWith(".tmp") &&
          quiet(path.join(src, r2))
        )
          out.push({ rel: r2, dir: false });
      }
    };
    walk(top.name);
  }
  return out;
}

/** An entry's bytes (a folder's files, never through a link) and its own mtime. */
export function entrySize(p: string): { bytes: number; mtime: number } {
  let bytes = 0;
  let mtime = 0;
  try {
    const st = fs.lstatSync(p);
    mtime = st.mtimeMs;
    if (!st.isDirectory() || isLink(p)) return { bytes: st.isFile() ? st.size : 0, mtime };
  } catch {
    return { bytes, mtime: Number.MAX_SAFE_INTEGER };
  }
  const walk = (d: string) => {
    let list: fs.Dirent[];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      const q = path.join(d, e.name);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(q);
      else if (e.isFile())
        try {
          bytes += fs.lstatSync(q).size;
        } catch {
          // gone meanwhile
        }
    }
  };
  walk(p);
  return { bytes, mtime };
}

/**
 * Copy into the seed each entry of the clone the seed lacks (by relative path). The copy is made with a worker's rights
 * into `stage` (a `.ff-merge-` folder in the slot's own cache folder, on the seed's disk), then moved into the seed, so a
 * reader of the seed sees a whole entry or none and a link in the clone reaches only what a worker reads (w6212 B1).
 * Never replaces or deletes what the seed has: a folder entry is renamed in (refused where the seed has one with content),
 * a file entry hard-linked in, which fails where the seed got that file meanwhile (L3: a rename would replace it). The
 * seed's folders on the way must be plain folders (no link a worker planted under "warn"). The entry's own mtime decides
 * "quiet" (mergeEntries): that holds because uv renames an entry in whole and the NuGet and Playwright rules wait for
 * their done-files; a tool that writes into an entry in place needs a done-file rule too. Returns how many went back.
 */
/**
 * Each folder from `seed` down to `seed/rel` is a plain folder where it should be; a missing one is made, one level at a
 * time, only below a folder already checked (w6212 B2: a recursive mkdir would follow a link a worker planted).
 * Async so lstat, mkdir and realpath stay off the daemon main event loop (w11879).
 */
async function plainDirsToAsync(seed: string, rel: string): Promise<boolean> {
  let at = "";
  for (const part of rel === "." ? [] : rel.split(path.sep)) {
    at = at ? path.join(at, part) : part;
    const dir = path.join(seed, at);
    let st: fs.Stats | undefined;
    try {
      st = await fs.promises.lstat(dir);
    } catch {
      st = undefined;
    }
    if (!st) await fs.promises.mkdir(dir);
    if (!(await plainDirAtAsync(dir, seed, at))) return false;
  }
  return true;
}

/** A pointer file's text is one short relative path; anything longer is no pointer. */
const POINTER_BYTES = 256;

/** w10379: the entry the pointer file `p` names (`archive-v0/<id>`, as a path of this OS), or undefined when it is no pointer. */
function pointerTarget(p: string, entries: RegExp): string | undefined {
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.size > POINTER_BYTES) return undefined;
    const m = /^([\w-]+)\/([\w-]+)$/.exec(fs.readFileSync(p, "utf8").trim());
    return m && entries.test(m[1]!) ? path.join(m[1]!, m[2]!) : undefined;
  } catch {
    return undefined;
  }
}

export async function mergeBack(
  clone: string,
  seed: string,
  rule: MergeRule,
  copy: WorkerCopy,
  now = Date.now(),
  quietMs = QUIET_MS,
  stage = path.join(path.dirname(clone), ".ff-merge"),
  lock?: (dst: string) => Promise<boolean>,
): Promise<number> {
  let n = 0;
  const list = mergeEntries(clone, rule, now, quietMs);
  // w10379: pointer file -> the entry it names, for the pointers the seed lacks
  const names = new Map<string, string>();
  const topOf = (rel: string) => rel.split(path.sep)[0]!;
  if (rule.named)
    for (const e of list) {
      if (e.dir || !rule.named.by.test(topOf(e.rel)) || fs.existsSync(path.join(seed, e.rel))) continue;
      const to = pointerTarget(path.join(clone, e.rel), rule.named.entries);
      if (to) names.set(e.rel, to);
    }
  const named = new Set(names.values());
  // the entries go first, whatever order the disk lists them in: a pointer whose entry did not arrive stays out
  const isEntry = (e: { rel: string }) => !!rule.named?.entries.test(topOf(e.rel));
  list.sort((a, b) => Number(isEntry(b)) - Number(isEntry(a)));
  for (const e of list) {
    const dst = path.join(seed, e.rel);
    if (fs.existsSync(dst)) continue;
    if (e.dir && isEntry(e) && !named.has(e.rel)) continue;
    // uv's record of a download (`<wheel>.http`, `.rev`) names the same entry as the pointer beside it, and goes with it
    const beside = rule.named && !e.dir ? /^(.+)\.(?:http|rev)$/.exec(e.rel)?.[1] : undefined;
    const to = names.get(e.rel) ?? (beside && pointerTarget(path.join(clone, beside), rule.named!.entries));
    if (to && !fs.existsSync(path.join(seed, to))) continue;
    const tmp = path.join(stage, `${process.pid}-${now}-${n}-${path.basename(dst)}`);
    try {
      fs.mkdirSync(stage, { recursive: true });
      if (!(await plainDirsToAsync(seed, path.dirname(e.rel)))) continue;
      await copy(path.join(clone, e.rel), tmp, { links: "keep" });
      if (e.dir) fs.renameSync(tmp, dst);
      else {
        // a file a worker swapped for a link, or a hard link to a file elsewhere, while the copy ran goes no further
        const st = fs.lstatSync(tmp, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n) continue;
        // w8365: and the seed's new name is that file, not one a link swapped in after this look leads to (macOS's link follows it)
        if (!linkSame(tmp, dst, st)) continue;
        fs.rmSync(tmp, { force: true });
      }
      // w5615: under "on" the moved entry is still a worker's (its own labels, a link swapped in): lockIn, or it goes again.
      if (lock && !(await lock(dst))) continue;
      n++;
    } catch {
      // the next pass tries again
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  return n;
}

/**
 * Makes and refreshes the clones (the daemon's 10-minute timer calls tick). One sandbox per tick at most, so a slow full
 * copy on a disk without clones never holds the daemon's other work.
 */
export class SlotCaches {
  /** The clones' lane: pass (one sandbox's clone or refresh), the uv prunes, the seeds' bound, and ensure. */
  private busy = false;
  /** review w8278 1: ensure and exclusive calls waiting for a lane now, so a long sweep (eachUvClone) lets them in between clones. */
  private waiters = 0;
  /**
   * w8088: the gone sandboxes' lane (pruneGone), apart from busy, so a refresh that runs long, or whose copy or remove
   * never answers, no longer holds the removal of folders that no sandbox uses. The two lanes touch different folders:
   * pass, ensure and the uv prunes only listed sandboxes' folders, pruneGone only folders of sandboxes neither listed nor
   * on disk; both may add entries to a seed, each by a rename or a link that never replaces one. w8594: pruneDead removes
   * idle light folders' folders too, never the one the clones' lane makes or refreshes now (making), and under "on" pass
   * neither refreshes an idle light folder nor clones one with no folder.
   */
  private pruning = false;
  /** w8088: when the clones' lane took busy, and the step it is at, for the line of a tick that has run STUCK_MS. */
  private busySince = 0;
  private step = "";
  private stuckSaidAt = -Infinity;
  private d: SlotCachesDeps;
  /** Sandboxes whose last clone had a failed cache, and when tick may try them again (w6284). */
  private retryAt = new Map<string, number>();
  /** w9062: the low-disk reason last logged, so the line is said once per change. */
  private lowSaid?: string;
  /**
   * w9062: the disk's low-space reason now (lowDisk), logged once when it starts and once when it ends; a throw counts as
   * not low (the clones go on as before).
   */
  private lowNow(): string | undefined {
    let why: string | undefined;
    try {
      why = this.d.lowDisk?.();
    } catch {
      why = undefined;
    }
    if (why !== this.lowSaid) {
      this.d.log(
        why
          ? `slot caches: the disk is short of space (${why}): no clone is made or refreshed until it is not; a sandbox without one keeps the shared seeds under "warn" and starts its own empty under "on" (w9062)`
          : `slot caches: the disk is no longer short of space: clones are made again (w9062)`,
      );
      this.lowSaid = why;
    }
    return why;
  }
  constructor(d: SlotCachesDeps) {
    this.d = d;
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** The tools whose seed folder is there to clone (a tool nobody used yet has none: its slot folder starts empty). */
  private seeds(): SlotCacheTool[] {
    return slotCacheTools();
  }

  /**
   * Try every sandbox with a missing cache again at the next tick, whatever failed before: the daemon calls it once its Low
   * node copies exist (w6284: the start's first tick ran before them, so every Windows copy failed).
   */
  retryNow(): void {
    this.retryAt.clear();
    // w6292 review: asked while a tick runs, it would be lost (that tick's failure sets the wait again): that tick makes
    // one more pass once it ends.
    if (this.busy) this.retryAsked = true;
  }
  private retryAsked = false;

  async tick(): Promise<string | undefined> {
    // w8088: under off no slot folder is made or named, but those made under warn or on still go once their sandbox does.
    if (this.d.setting === "off") return this.offTick();
    // w8088: the two lanes side by side; a lane still running from an earlier tick is left to finish (the gone lane is
    // started first, so its list read goes out before the pass's).
    const [pruned, line] = await Promise.all([this.goneLane(), this.busy ? this.stuckLine() : this.clonesLane()]);
    return [line, pruned].filter(Boolean).join("; ") || undefined;
  }

  /** w10379: seedReady's last answer; a throw, or no answer within `ms`, is no. */
  private seedOk = false;
  /** One question at a time: it may wait for both lanes, and every further one would queue behind it there. */
  private seedAsked?: Promise<boolean>;
  private async askSeedReady(ms: number): Promise<void> {
    if (!this.d.seedReady) {
      this.seedOk = true;
      return;
    }
    const asked = (this.seedAsked ??= this.d.seedReady().catch(() => false).finally(() => (this.seedAsked = undefined)));
    this.seedOk = await within(asked, ms, "the uv seed").catch(() => false);
  }

  private laneAsking = false;
  private seedSaid = false;
  private async clonesLane(): Promise<string | undefined> {
    // an earlier tick still waits for the seed, and goes on by itself
    if (this.laneAsking) return undefined;
    this.laneAsking = true;
    try {
      await this.askSeedReady(this.d.seedReadyMs ?? SEED_READY_MS);
    } finally {
      this.laneAsking = false;
    }
    if (!this.seedOk && !this.seedSaid) this.d.log("slot caches: the uv seed could not be made ready; it is cloned without a prune until it is (w10379)");
    this.seedSaid = !this.seedOk;
    // an ensure, an exclusive step or a later tick took the lane while this waited
    if (this.busy) return this.stuckLine();
    this.take("the pool's sandboxes");
    try {
      let line = await this.pass();
      while (this.retryAsked) {
        this.retryAsked = false;
        this.retryAt.clear();
        line = (await this.pass()) ?? line;
      }
      // w8088: uv prunes only in idle slots, from a list read now (the pass's clones may have taken minutes).
      this.step = "the uv prunes and the seeds' bound";
      const now = await this.readSandboxes();
      if (now) this.pruneUvClones(new Set(now.filter((s) => s.idle).map((s) => s.id)));
      const seeds = await this.boundSeeds();
      return [line, seeds].filter(Boolean).join("; ") || undefined;
    } finally {
      this.busy = false;
    }
  }

  /** The clones' lane taken (tick or ensure), at `step`. */
  private take(step: string): void {
    this.busy = true;
    this.busySince = this.now();
    this.step = step;
    this.stuckSaidAt = -Infinity;
  }

  /**
   * w8088: a tick that found the clones' lane still taken STUCK_MS after it was: logged hourly with its step, since nothing
   * else shows it (the copies and removes it waits on log nothing until they end).
   */
  private stuckLine(): string | undefined {
    const t = this.now();
    const ran = t - this.busySince;
    if (ran < (this.d.stuckMs ?? STUCK_MS) || t - this.stuckSaidAt < 3600_000) return undefined;
    this.stuckSaidAt = t;
    const l = `slot caches: the clones' lane has run ${Math.round(ran / 60_000)} min (since ${new Date(this.busySince).toISOString()}), at ${this.step || "an unnamed step"}; no clone is made or refreshed until it ends, gone sandboxes' folders still go (w8088)`;
    this.d.log(l);
    return l;
  }

  /** w9564: run the gone/dead-cache lane now (called from cleanupPass before the long walks when deadMode is "on"). */
  async runGoneNow(): Promise<string | undefined> {
    if (this.d.deadMode !== "on") return undefined;
    return this.goneLane();
  }

  /** w8088: the folders of sandboxes neither listed nor on disk, from a list read now (none when that read fails). */
  private async goneLane(): Promise<string | undefined> {
    if (this.pruning) return undefined;
    this.pruning = true;
    let all: { id: string; idle: boolean }[] | undefined;
    const lines: (string | undefined)[] = [];
    try {
      all = await this.readSandboxes();
      // review w8594 8: a failed read judges nothing dead, so ff-leftovers lists nothing from an old pass
      if (!all) {
        this.deadIds = [];
        return undefined;
      }
      lines.push(await this.pruneGone(new Set(all.map((s) => s.id))));
      if (this.d.deadMode === "on") lines.push(await this.pruneDead(all));
    } finally {
      this.pruning = false;
    }
    // w8594 (review 2 of the second look): under warn, which removes nothing, the size walk runs with the lane let go, so
    // exclusive() and ensure never wait for it; one at a time.
    if (this.d.deadMode === "warn" && !this.deadWarnRunning) {
      this.deadWarnRunning = true;
      try {
        lines.push(await this.pruneDead(all));
      } finally {
        this.deadWarnRunning = false;
      }
    }
    const said = lines.filter(Boolean);
    return said.length ? said.join("; ") : undefined;
  }
  private deadWarnRunning = false;

  /** The pool's sandboxes now, or undefined when the read failed or timed out. */
  private async readSandboxes(): Promise<{ id: string; idle: boolean }[] | undefined> {
    try {
      const all = await within(Promise.resolve(this.d.sandboxes()), this.d.sandboxesMs ?? SANDBOXES_MS, "the pool's sandboxes");
      return all.filter((s) => okSandboxId(s.id));
    } catch {
      return undefined;
    }
  }

  /** Under off: only the folders of gone sandboxes, from a fresh read of the pool (none when it fails). */
  private async offTick(): Promise<string | undefined> {
    if (!(await isThere(slotCachesRoot(this.d.root)))) return undefined;
    return this.goneLane();
  }

  /** Whether the sandbox `id` is still on disk (stillThere); a throw counts as there. */
  private stillThere(id: string): boolean {
    try {
      return this.d.stillThere?.(id) ?? false;
    } catch {
      return true;
    }
  }

  /** w8144 2: `id`'s uv clone is being pruned now (names compared without case, as the pool's are). */
  private pruningUv(id: string): boolean {
    return !!this.uvPruning && this.uvPruning.toLowerCase() === id.toLowerCase();
  }
  private uvRunning?: Promise<void>;
  /** w8144 2: the sandbox whose uv clone `uvRunning` prunes; pass() and pruneGone leave it alone meanwhile. */
  private uvPruning?: string;
  private uvPrunedAt = new Map<string, number>();
  /**
   * w8144 1: when a slot's uv clone was last pruned, kept on disk (`UV_PRUNED` in its slot folder) so a daemon restart (each
   * deploy) does not prune every idle slot again and drop its cached environments. A missing, unreadable or future time is
   * no time.
   */
  private uvPrunedOnDisk(id: string): number | undefined {
    try {
      const t = Number(fs.readFileSync(path.join(slotCacheDir(this.d.root, id), UV_PRUNED), "utf8").trim());
      return Number.isFinite(t) && t > 0 && t <= this.now() ? t : undefined;
    } catch {
      return undefined;
    }
  }
  private keepUvPruned(id: string, at: number): void {
    const dir = slotCacheDir(this.d.root, id);
    try {
      if (plainDirAt(dir, this.d.root, path.relative(this.d.root, dir))) writeFileSafe(path.join(dir, UV_PRUNED), String(at));
    } catch (e) {
      this.d.log(`slot caches: ${id}: keeping its uv prune time: ${(e as Error).message} (w8144)`);
    }
  }
  /**
   * w8088: a listed slot's uv clone grows all day (each environment it builds unpacks wheels into archive-v0; measured
   * 2026-12-04 on LothDesktop: 8.5 GB in slot4's against 2.4 GB in the seed), and the refresh that replaces it waits for an
   * idle sandbox. So each idle one (no agent, no editor, no build: `ids` are the idle ones) gets `uv cache prune` once per
   * UV_SLOT_PRUNE_MS, counted from its last prune or its clone. uv removes entries no wheel pointer names and its cached
   * environments (uvx, `uv run --with`, scripts: review w8126 3), which the next run builds again from the wheels kept, with
   * no download; a project's own .venv is not in the cache and stays. uv waits while a uv process uses the cache. One at a
   * time, in the background (a prune that waits for a busy cache holds no tick); a failed one is tried again after
   * RETRY_MS. Never through a link: the clone must be a plain folder from the root down.
   */
  pruneUvClones(ids: Set<string>): Promise<void> | undefined {
    const run = this.d.pruneUv;
    if (!run || this.uvRunning) return this.uvRunning;
    const root = this.d.root;
    const now = this.now();
    for (const id of ids) {
      const dir = path.join(slotCacheDir(root, id), "uv");
      // Counted from the last prune (this run's, else the one kept on disk) or the clone, whichever is later.
      const since = Math.max(
        this.uvPrunedAt.get(id) ?? this.uvPrunedOnDisk(id) ?? 0,
        readMarker(slotCacheDir(root, id))?.made ?? 0,
      );
      if (now - since < UV_SLOT_PRUNE_MS || !fs.existsSync(dir)) continue;
      if (!plainDirAt(dir, root, path.relative(root, dir))) continue;
      this.uvPrunedAt.set(id, now);
      this.uvPruning = id;
      this.uvRunning = run(dir)
        .then(({ bytes, error }) => {
          if (error) {
            this.uvPrunedAt.set(id, now - UV_SLOT_PRUNE_MS + RETRY_MS);
            this.d.log(`slot caches: uv cache prune of ${id}'s clone: ${error.slice(0, 200)}; tried again in ${RETRY_MS / 60_000} min (w8088)`);
          } else {
            this.keepUvPruned(id, now);
            this.d.log(`slot caches: uv cache prune of ${id}'s clone: freed ${((bytes ?? 0) / 2 ** 30).toFixed(2)} GB (w8088)`);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.uvRunning = undefined;
          this.uvPruning = undefined;
        });
      return this.uvRunning;
    }
    return undefined;
  }

  private seedsCheckedAt = -Infinity;
  /**
   * w8088: once per SEED_CHECK_MS, each seed's size against its cap (SlotCacheTool.bound). An "entries" seed over the cap
   * loses its oldest entries (by mtime: when the entry reached the seed, as merge-back never rewrites one) down to
   * SEED_PRUNE_TO of the cap, never one younger than SEED_KEEP_MS; a slot that needs a removed one downloads it and gives it
   * back at its next refresh. A "warn" seed over the cap is only said. A seed below a link is left alone. Runs inside the
   * tick (the daemon's own write to the seeds, as merge-back is).
   */
  async boundSeeds(): Promise<string | undefined> {
    const now = this.now();
    if (now - this.seedsCheckedAt < SEED_CHECK_MS) return undefined;
    this.seedsCheckedAt = now;
    const cap = this.d.seedCapBytes ?? SEED_CAP_BYTES;
    const gb = (b: number) => `${(b / 2 ** 30).toFixed(2)} GB`;
    const seedRoot = sharedCacheDir(this.d.root);
    const said: string[] = [];
    for (const t of this.seeds()) {
      if (!t.merge || !t.bound || t.bound === "uv") continue;
      const seed = path.join(seedRoot, t.dir);
      const entries = await startCheck("sweep", "seedEntriesLook", seedRoot, t.dir, t.merge);
      if (!entries) continue;
      let total = entries.reduce((a, e) => a + e.bytes, 0);
      if (total <= cap) continue;
      if (t.bound === "warn") {
        said.push(`${t.dir} is ${gb(total)}, over its ${gb(cap)} cap; its entries are not removed (a lost one is no plain download)`);
        continue;
      }
      const was = total;
      let gone = 0;
      for (const e of entries.sort((a, b) => a.mtime - b.mtime)) {
        if (total <= cap * SEED_PRUNE_TO || now - e.mtime < SEED_KEEP_MS) break;
        const p = path.join(seed, e.rel);
        try {
          // review w8126: never a link, and a folder entry by removeTree (rd /s /q, rm -rf: never through a link inside)
          if (isLink(p)) continue;
          if (e.dir) await this.d.removeTree(p);
          else fs.rmSync(p, { force: true });
          if (fs.existsSync(p)) continue;
          total -= e.bytes;
          gone++;
        } catch {
          // the next day tries again
        }
      }
      said.push(`${t.dir} was ${gb(was)}, over its ${gb(cap)} cap: removed its ${gone} oldest entr${gone === 1 ? "y" : "ies"}, now ${gb(total)}${total > cap ? ` (the rest is younger than ${SEED_KEEP_MS / 86_400_000} days)` : ""}`);
    }
    if (!said.length) return undefined;
    const line = `slot caches: seeds: ${said.join("; ")} (w8088)`;
    this.d.log(line);
    return line;
  }

  /**
   * w6393: one sandbox's clones now, for a light agent folder the portal just made: its worker starts at once, and under
   * "on" its env names its slot folder from the first run, so a clone made at a later tick finds the worker's own cold
   * cache there and keeps it (make never replaces a cache that is there unless refreshing). The caller says nobody runs in
   * it yet. A slot with a missing cache or a clone older than refreshMs (the id of a deleted folder made again) gets its
   * clones made; any cache folder already there (a cold one a worker filled before this ran) is merged back and replaced,
   * as an idle refresh does. Waits up to `waitMs` for a tick in progress; undefined when there was nothing to do.
   */
  async ensure(sandbox: string, waitMs = 5 * 60_000, start = false): Promise<string | undefined> {
    if (this.d.setting === "off" || !okSandboxId(sandbox)) return undefined;
    const until = this.now() + waitMs;
    const dir = slotCacheDir(this.d.root, sandbox);
    const due = () =>
      missingSlotCaches(this.d.root, sandbox, undefined, undefined, this.d.setting === "on").length > 0 ||
      (!start && this.now() - (readMarker(dir)?.made ?? 0) > (this.d.refreshMs ?? REFRESH_MS));
    this.waiters++;
    try {
      if (due()) await this.askSeedReady(waitMs);
      while (this.busy) {
        if (this.now() > until) throw new Error(`a tick still ran after ${Math.round(waitMs / 1000)} s; ${sandbox} is cloned at a later tick`);
        await new Promise((r) => setTimeout(r, 250));
      }
    } finally {
      this.waiters--;
    }
    this.take(`ensure ${sandbox}`);
    try {
      // review w8154 (c): never while its uv clone is being pruned (pass picks it up at a later tick)
      if (!due() || this.pruningUv(sandbox)) return undefined;
      const low = this.lowNow();
      // w10379: a short disk is no reason to start a worker on cold caches, which it fills again by download; a full one is
      const full = low && start && this.trimMode() !== "off" ? this.tooFull() : low;
      if (full) return `slot caches: ${sandbox}: not cloned, the disk is short of space (${full}) (w9062)`;
      const any = !start && this.seeds().some((t) => fs.existsSync(path.join(dir, t.dir)));
      return await this.attempt(sandbox, any, until);
    } finally {
      this.busy = false;
    }
  }

  /**
   * w10379: the clones a light folder's worker lacks, made before it starts (a resumed one gets no create op, and trimIdle may
   * have taken them). Only under "on", where its environment names its own folder whether or not anything is in it. A cache
   * already there is kept as it is, never refreshed: the worker's own.
   */
  async ensureStart(sandbox: string, waitMs: number): Promise<string | undefined> {
    if (this.d.setting !== "on" || this.trimMode() === "off" || !LIGHT_SANDBOX.test(sandbox)) return undefined;
    // asked before the lane is waited for: nearly every start has them all
    if (!missingSlotCaches(this.d.root, sandbox).length) return undefined;
    return this.ensure(sandbox, waitMs, true);
  }

  /** w11605: whether clones on a disk with no block clone are made of symlinks into the seeds. */
  private symLinking(): boolean {
    return this.d.setting === "on" && !!this.d.symLinks;
  }

  private trimMode(): IdleSlotCacheFloorMode {
    return this.d.idleFloorMode ?? "off";
  }

  /** w10379: tooFull for clones made now; a throw counts as too full. The disk is asked at `cache/slots`, never in a worker's own folder. */
  private tooFull(): string | undefined {
    try {
      const slots = slotCachesRoot(this.d.root);
      fs.mkdirSync(slots, { recursive: true });
      if (!plainDirAt(slots, this.d.root, path.relative(this.d.root, slots))) return `${slots} is no plain folder`;
      return this.d.tooFull?.(!this.symLinking() && !(this.d.blockClone ?? sharesBlocks)(slots));
    } catch (e) {
      return (e as Error).message;
    }
  }

  /**
   * w8101: `f` run in the clones' lane, after the tick or ensure in progress ends (up to `waitMs`; then it throws): no clone
   * reads a seed, and no merge back (a refresh's, or a gone sandbox's in the pruning lane, also held) writes one, while it
   * runs. The daemon makes the workers' `cache/uv` anew in it: on Windows a folder cannot be renamed while a file or
   * folder under it is open (measured), and a clone holds each file it copies open.
   */
  async exclusive<T>(step: string, waitMs: number, f: () => Promise<T>): Promise<T> {
    const until = this.now() + waitMs;
    this.waiters++;
    try {
      while (this.busy || this.pruning) {
        if (this.now() > until) throw new Error(`the slot caches' ${this.busy ? `clones lane was still taken (${this.step || "an unnamed step"})` : "gone sandboxes' lane was still taken"} after ${Math.round(waitMs / 1000)} s`);
        await new Promise((r) => setTimeout(r, 250));
      }
    } finally {
      this.waiters--;
    }
    this.take(step);
    this.pruning = true;
    try {
      return await f();
    } finally {
      this.busy = false;
      this.pruning = false;
    }
  }

  /**
   * w8101 (w8271, m3 2026-12-04): `f` on each made clone's uv folder (`cache/slots/<sandbox>/uv`: a slot folder with its
   * marker, a plain folder from the root down), one at a time, each in the clones' lane (exclusive: no clone, refresh or
   * merge back runs on it meanwhile), never one whose uv prune runs. The warm fills them after `cache/uv`, so a sandbox
   * whose clone was made before gets the Unity MCP package without waiting for its refresh. Answers the lines of `f`, and
   * a line for each clone it could not reach or left alone (a link, its prune running; review w8278 3).
   * `around` wraps each clone's turn outside the lane (review w8278 2: the daemon passes oneFillAtATime, so its fill chain
   * is always taken before the lanes, as a warm fill that waits on the lanes inside that chain takes them). Between clones
   * the lane is let go for a moment when an ensure or another exclusive step waits (review w8278 1: a light folder made
   * during a long sweep got its clones only after it, cold, as m3's agent1 was in w8271).
   */
  async eachUvClone(
    f: (dir: string, id: string) => Promise<string | undefined>,
    waitMs = 5 * 60_000,
    around: <T>(g: () => Promise<T>) => Promise<T> = (g) => g(),
  ): Promise<string[]> {
    if (this.d.setting === "off") return [];
    const root = this.d.root;
    const top = slotCachesRoot(root);
    let names: string[] | undefined;
    try {
      names = await startCheck("soon", "slotCacheNames", root);
      if (!names) return [`slot caches: ${top} is a link or not a plain folder from ${root}, so no sandbox's uv clone was filled (w8101)`];
    } catch (e) {
      return [`slot caches: could not list ${top}, so no sandbox's uv clone was filled: ${(e as Error).message} (w8101)`];
    }
    const out: string[] = [];
    let first = true;
    for (const id of names) {
      if (!okSandboxId(id)) continue;
      const slot = slotCacheDir(root, id);
      const dir = path.join(slot, "uv");
      if (!(await startCheck("soon", "hasSlotMarker", slot))) continue;
      if (!first && this.waiters > 0) await new Promise((r) => setTimeout(r, 600));
      first = false;
      try {
        const line = await around(() =>
          this.exclusive(`filling ${id}'s uv clone`, waitMs, async () => {
            if (this.pruningUv(id)) return `slot caches: ${id}: its uv clone is being pruned, so it was not filled; its next clone gets the package (w8101)`;
            const look = await startCheck("soon", "plainFolderLook", dir, root);
            if (look === "none") return undefined;
            if (look === "link") return `slot caches: ${id}: its uv clone ${dir} is a link or not a plain folder from ${root}, so it was not filled (w8101)`;
            return f(dir, id);
          }),
        );
        if (line) out.push(line);
      } catch (e) {
        out.push(`slot caches: ${id}: its uv clone was not filled: ${(e as Error).message} (w8101)`);
      }
    }
    return out;
  }

  /** w8088: the sandboxes this tick's pass read from the pool; undefined when that read failed. */
  /** w8088: gone sandboxes whose prune failed, and when it may be tried again (RETRY_MS), so one stuck folder logs hourly. */
  private goneRetryAt = new Map<string, number>();

  /**
   * w8088 (lothsahn: "Shouldn't that cache clean up?"): remove the cache folder of each sandbox the pool no longer lists.
   * Light agent folders come and go (agent1 ... agent51 on LothDesktop), and nothing removed their clones: each held a whole
   * copy of the seeds and its own cargo home. A folder goes only when:
   * - the pool answered, read just before (review w8126 2), with at least one sandbox (an empty or failed answer removes
   *   nothing);
   * - its name is no sandbox the pool lists (compared without case, so a doubt keeps it);
   * - no sandbox of that id is on disk (stillThere, review w8126 1: a list that failed in part removes nothing);
   * - it is a plain folder (never a link or junction, and never through one: cache/slots itself must be plain too);
   * - nothing in it, two levels down, changed for GONE_MS.
   * Right after those checks it is renamed to .ff-gone-<id>-<time>, so a sandbox of that id made later never gets it; what
   * it downloaded that the seed lacks goes back to the seed from there (mergeBack, as a refresh does), so removing it never
   * makes the next slot download again; then it is removed (a link inside it is removed as a link: rd /s /q and rm -rf
   * never follow one). A leftover .ff-gone- folder (a daemon stopped mid-remove) is removed at the next tick. At most
   * PRUNE_BUDGET_MS a tick, in a lane of its own (goneLane: no clone, refresh or ensure waits for it, nor it for them). A
   * sandbox listed again later gets a new clone from the seed (pass, ensure).
   */
  async pruneGone(known: Set<string>): Promise<string | undefined> {
    if (known.size === 0) return undefined;
    const root = this.d.root;
    const slots = slotCachesRoot(root);
    const seen = await startCheck("sweep", "slotFoldersLook", root).catch(() => undefined);
    if (!seen || seen.look === "none") return undefined;
    if (seen.look === "link") {
      const l = `slot caches: ${slots} is a link or junction, or lies below one; gone sandboxes' folders are left alone (w8088)`;
      if ((this.goneRetryAt.get("") ?? -Infinity) <= this.now()) {
        this.goneRetryAt.set("", this.now() + RETRY_MS);
        this.d.log(l);
      }
      return l;
    }
    const lower = new Set([...known].map((s) => s.toLowerCase()));
    const t0 = this.now();
    const over = () => this.now() - t0 > (this.d.pruneBudgetMs ?? PRUNE_BUDGET_MS);
    const removed: string[] = [];
    const failed: string[] = [];
    let waiting = 0;
    for (const e of seen.entries) {
      const id = e.name;
      if (!okSandboxId(id) || id.startsWith(".") || lower.has(id.toLowerCase())) continue;
      if ((this.goneRetryAt.get(id) ?? -Infinity) > this.now()) continue;
      if (over()) break;
      const dir = path.join(slots, id);
      if (!e.plain) continue;
      if (this.stillThere(id) || this.pruningUv(id)) continue;
      // Infinity for a link, so one put there since the list was read waits too
      if (this.now() - (await startCheck("sweep", "lastTouched", dir)) < (this.d.goneMs ?? GONE_MS)) {
        waiting++;
        continue;
      }
      // w10397: asked again after that look, with no await between here and removeAway's rename
      if (this.stillThere(id) || this.pruningUv(id)) continue;
      // review w8126 2: renamed away at once after the checks above, so a sandbox of this id made later gets a folder of
      // its own (ensure, pass) and never this one; the merge-back reads the renamed folder.
      const r = await this.removeAway(id, dir);
      if ("removed" in r) removed.push(r.removed);
      else failed.push(r.failed);
    }
    // A remove the daemon did not finish (it stopped, the remove failed or ran out of time): the folder is no sandbox's any
    // more. After the gone sandboxes, and each one that fails waits RETRY_MS and is named (review w8184 1): one leftover
    // whose remove always runs out of time would otherwise spend every tick's budget first and stop the rest, unlogged.
    for (const e of seen.entries) {
      if (!e.name.startsWith(GONE_PREFIX)) continue;
      if ((this.goneRetryAt.get(e.name) ?? -Infinity) > this.now()) continue;
      if (over()) break;
      const p = path.join(slots, e.name);
      if (!e.plain || (await startCheck("sweep", "isLink", p))) continue;
      try {
        await this.d.removeTree(p);
        if (fs.existsSync(p)) throw new Error(`still there after removing it`);
        this.goneRetryAt.delete(e.name);
      } catch (err) {
        this.goneRetryAt.set(e.name, this.now() + RETRY_MS);
        failed.push(`the leftover ${e.name} (${(err as Error).message.split("\n")[0].slice(0, 200)})`);
      }
    }
    if (!removed.length && !failed.length) return undefined;
    const line = `slot caches: removed the folders of ${removed.length} sandbox${removed.length === 1 ? "" : "es"} the pool no longer lists, each untouched for ${Math.round((this.d.goneMs ?? GONE_MS) / 3600_000)} h${removed.length ? `: ${removed.join(", ")}` : ""}${failed.length ? `; failed, tried again in ${RETRY_MS / 60_000} min: ${failed.join("; ")}` : ""}${waiting ? `; ${waiting} more wait until they are that old` : ""} (w8088)`;
    this.d.log(line);
    return line;
  }

  /**
   * w8088: one judged folder away: renamed to .ff-gone-<id>-<time> at once (review w8126 2: a sandbox of this id made later
   * gets a folder of its own, never this one), what it downloaded that the seed lacks merged back from there, then removed.
   * A failure waits RETRY_MS (review w8191 A: the renamed leftover too). `keepNew` false (trimIdle, w10379): nothing is merged
   * back, which on a disk short of space would move the bytes into the seed instead of freeing them.
   */
  private async removeAway(id: string, dir: string, keepNew = true): Promise<{ removed: string } | { failed: string }> {
    const root = this.d.root;
    const away = path.join(slotCachesRoot(root), `${GONE_PREFIX}${id}-${this.now()}`);
    try {
      fs.renameSync(dir, away);
      let merged = 0;
      const seedRoot = sharedCacheDir(root);
      for (const t of keepNew ? this.seeds() : []) {
        const own = path.join(away, t.dir);
        const seed = path.join(seedRoot, t.dir);
        if (!t.merge || (await isLinkAsync(own)) || !(await fs.promises.access(own).then(() => true, () => false))) continue;
        // w8144 5: made one level at a time below the seed root, never through a link planted at cache/<tool>.
        if (await plainDirsToAsync(seedRoot, t.dir))
          merged += await mergeBack(own, seed, t.merge, this.d.copy, this.now(), QUIET_MS, path.join(away, ".ff-merge"), this.d.lockIn);
      }
      await this.d.removeTree(away);
      if (fs.existsSync(away)) throw new Error(`${away} is still there after removing it`);
      this.goneRetryAt.delete(id);
      return { removed: merged ? `${id} (${merged} new entr${merged === 1 ? "y" : "ies"} merged back first)` : id };
    } catch (err) {
      this.goneRetryAt.set(id, this.now() + RETRY_MS);
      if (fs.existsSync(away)) this.goneRetryAt.set(path.basename(away), this.now() + RETRY_MS);
      return { failed: `${id} (${(err as Error).message.split("\n")[0].slice(0, 200)})` };
    }
  }

  /** w8594: the ids the last gone-lane pass judged dead (pruneDead), for the cleanup facts' deadSlotCaches. */
  private deadIds: string[] = [];
  /** w8594: under warn, each dead folder is logged once per its last change (id lowercased, to its lastTouched). */
  private deadWarned = new Map<string, number>();
  /** w8594: the slot caches the dead-cache rule judged dead at its last pass, whose sandbox no worker uses now. */
  deadCaches(): string[] {
    return this.deadIds.filter((id) => !this.inUse(id));
  }

  /** w8594: a worker uses `id`'s sandbox (inUse), or this keeper's other lane works in its folder now. */
  private busyWith(id: string): boolean {
    return this.inUse(id) || this.pruningUv(id) || this.making === id.toLowerCase();
  }

  /** w8594: inUse; a throw counts as in use. */
  private inUse(id: string): boolean {
    try {
      return this.d.inUse?.(id) ?? false;
    } catch {
      return true;
    }
  }

  /**
   * w8594: the dead slot caches. A folder in cache/slots is dead when:
   * - its sandbox is a light folder (agentN) the pool lists as idle (no live agent, no editor, nothing holding its tree), or
   *   a light folder the pool no longer lists and that is not on disk (stillThere) whose folder is younger than GONE_MS
   *   (older ones are pruneGone's);
   * - no worker that runs, or that a request still waits for, belongs to that sandbox (inUse);
   * - it is a plain folder, not a link, and neither its uv clone is being pruned nor the clones' lane makes it (busyWith);
   * - nothing in it, two levels down, changed for DEAD_MS.
   * Game sandboxes (slotN) are never judged: their warm caches stay. "warn" logs each once with its size; "on" removes it as
   * pruneGone does (removeAway: renamed, merged back into the seeds, removed), checking inUse again just before.
   */
  async pruneDead(all: { id: string; idle: boolean }[]): Promise<string | undefined> {
    const mode = this.d.deadMode ?? "off";
    if (mode === "off" || all.length === 0) {
      this.deadIds = [];
      return undefined;
    }
    const root = this.d.root;
    const slots = slotCachesRoot(root);
    const seen = await startCheck("sweep", "slotFoldersLook", root).catch(() => undefined);
    if (seen?.look !== "plain") this.deadIds = [];
    if (seen?.look !== "plain") return undefined;
    const listed = new Map(all.map((s) => [s.id.toLowerCase(), s]));
    const deadMs = this.d.deadMs ?? DEAD_MS;
    const goneMs = this.d.goneMs ?? GONE_MS;
    const found: { id: string; dir: string; touched: number; why: string }[] = [];
    for (const e of seen.entries) {
      const id = e.name;
      if (!okSandboxId(id) || id.startsWith(".")) continue;
      const dir = path.join(slots, id);
      if (!e.plain) continue;
      // review w8594 6: light folders only, listed or not; a game sandbox's (slotN) cache is never this rule's
      if (!LIGHT_SANDBOX.test(id)) continue;
      const s = listed.get(id.toLowerCase());
      let why: string;
      if (s) {
        if (!s.idle) continue;
        why = "its light folder is idle";
      } else {
        if (this.stillThere(id)) continue;
        why = "the pool no longer lists its light folder";
      }
      if (this.busyWith(id)) continue;
      const touched = await startCheck("sweep", "lastTouched", dir);
      const age = this.now() - touched;
      if (age < deadMs || (!s && age >= goneMs)) continue;
      found.push({ id, dir, touched, why });
    }
    this.deadIds = found.map((f) => f.id);
    const hours = (t: number) => `${((this.now() - t) / 3600_000).toFixed(1)} h`;
    const keep = mode === "on" ? this.d.keepIdleListed : undefined;
    const warnOnly = mode === "warn" ? found : keep ? found.filter((f) => listed.has(f.id.toLowerCase())) : [];
    let said: string | undefined;
    const fresh = warnOnly.filter((f) => this.deadWarned.get(f.id.toLowerCase()) !== f.touched);
    if (fresh.length) {
      let total = 0;
      // review w8594 3: measured off the loop (a dead clone is 80k to 110k files; entrySize's walk blocked 8 to 13 s each)
      // w9235: bound the whole sizing pass so many dead clones never burn a core indefinitely.
      const sizes: number[] = [];
      const sizeDeadline = this.now() + (this.d.deadSizeBudgetMs ?? DEAD_SIZE_BUDGET_MS);
      const sizeStop = () => this.now() >= sizeDeadline;
      // review of #2045 N3: the kept line is said inside the gone lane, so it is not sized (warn sizes with the lane let go)
      if (!keep) {
        const sizer = this.d.sizeOf ?? treeBytes;
        for (const f of fresh) {
          if (sizeStop()) {
            sizes.push(0);
            continue;
          }
          sizes.push(await sizer(f.dir, { stop: sizeStop }).catch(() => 0));
        }
      }
      const parts = fresh.map((f, i) => {
        this.deadWarned.set(f.id.toLowerCase(), f.touched);
        if (keep) return `${f.id} (untouched ${hours(f.touched)}, ${f.why})`;
        const b = sizes[i]!;
        total += b;
        return `${f.id} ${(b / 2 ** 30).toFixed(1)} GB (untouched ${hours(f.touched)}, ${f.why})`;
      });
      said = keep
        ? `slot caches: on, kept warn-only: ${fresh.length} idle light folder cache${fresh.length === 1 ? "" : "s"}: ${parts.join(", ")}; ${keep} (w8623)`
        : `slot caches: warn: would remove ${fresh.length} dead slot cache${fresh.length === 1 ? "" : "s"}, ${(total / 2 ** 30).toFixed(1)} GB on paper (block-cloned or hard-linked files free less): ${parts.join(", ")}; no worker runs or waits in their sandboxes. daemon.json deadSlotCacheMode "on" removes them, "off" stops this (w8594)`;
      this.d.log(said);
    }
    if (mode === "warn") return said;
    // review of #2045 N1: a kept cache is not one the daemon removes, so ff-leftovers does not say it is
    if (warnOnly.length) this.deadIds = this.deadIds.filter((id) => !warnOnly.some((f) => f.id === id));
    const t0 = this.now();
    const removed: string[] = [];
    const failed: string[] = [];
    for (const f of found) {
      if (warnOnly.includes(f)) continue;
      if ((this.goneRetryAt.get(f.id) ?? -Infinity) > this.now()) continue;
      if (this.now() - t0 > (this.d.pruneBudgetMs ?? PRUNE_BUDGET_MS)) break;
      // checked again right before the rename: a worker may have started there since the list was read, or (review 1 of the
      // second look) a light folder of that id was made again meanwhile (the portal reuses the first free id)
      // w10397: the folder is looked at off the loop first; no await between the other checks and removeAway's rename
      if ((await startCheck("sweep", "lastTouched", f.dir)) !== f.touched) continue;
      if (this.busyWith(f.id) || (!listed.has(f.id.toLowerCase()) && this.stillThere(f.id))) continue;
      const r = await this.removeAway(f.id, f.dir);
      if ("removed" in r) removed.push(`${r.removed} (untouched ${hours(f.touched)}, ${f.why})`);
      else failed.push(r.failed);
    }
    this.deadIds = this.deadIds.filter((id) => fs.existsSync(path.join(slots, id)));
    if (!removed.length && !failed.length) return said;
    const l = `slot caches: removed ${removed.length} dead slot cache${removed.length === 1 ? "" : "s"}${removed.length ? `: ${removed.join(", ")}` : ""}${failed.length ? `; failed, tried again in ${RETRY_MS / 60_000} min: ${failed.join("; ")}` : ""}; no worker ran or waited in their sandboxes, and a worker that starts there later gets a fresh clone of the seeds at the clones' next pass (w8594)`;
    this.d.log(l);
    return l;
  }

  /**
   * w10379: a clean-up pass's step while the drive is under the FFU floor: the caches of idle LISTED light folders, which
   * pruneDead keeps under the shared lock "on", the longest untouched first, one at a time until the floor is met. Judged as
   * pruneDead judges them (idle, untouched DEAD_MS, no worker that runs, starts or has an open request: inUse), and again
   * right before each goes. The free space is read before and after each, so the line says what a cache really held: a block
   * clone shares its blocks with the seed, and a pool on another drive gains nothing: two removals in a row that free under
   * TRIM_GAIN_BYTES end the trimming for TRIM_NO_GAIN_MS. "warn" logs each once per change and removes nothing. A disk with block clones is
   * left alone: 42 caches of 153.6 GB freed 0.6 GB on m5 (APFS), and 27 of 174 GB hold 17 GB with their seeds on beast (ReFS).
   */
  async trimIdle(o: { floorBytes: number; free: () => Promise<number | undefined> }): Promise<string | undefined> {
    const mode = this.trimMode();
    if (mode === "off" || this.pruning || this.now() < this.trimHeldUntil) return undefined;
    this.pruning = true;
    try {
      const start = await o.free();
      if (start === undefined || start >= o.floorBytes) return undefined;
      const root = this.d.root;
      const slots = slotCachesRoot(root);
      if ((await startCheck("sweep", "plainFolderLook", slots, root)) !== "plain") return undefined;
      if ((this.d.blockClone ?? sharesBlocks)(slots)) return undefined;
      const idle = ((await this.readSandboxes()) ?? [])
        .filter((s) => s.idle && LIGHT_SANDBOX.test(s.id) && !this.busyWith(s.id))
        .map((s) => ({ id: s.id, dir: slotCacheDir(root, s.id) }));
      // Infinity for a link or no folder, which the age below leaves out
      const touches = await Promise.all(idle.map((f) => startCheck("sweep", "lastTouched", f.dir)));
      const found = idle
        .map((f, i) => ({ ...f, touched: touches[i]! }))
        .filter((f) => this.now() - f.touched >= (this.d.deadMs ?? DEAD_MS))
        .sort((a, b) => a.touched - b.touched);
      const gb = (b: number) => `${(b / 2 ** 30).toFixed(1)} GB`;
      const hours = (t: number) => `${((this.now() - t) / 3600_000).toFixed(1)} h`;
      const head = `slot caches: ${gb(start)} free, under the ${gb(o.floorBytes)} a new FFU worker needs`;
      if (mode === "warn") {
        const fresh = found.filter((f) => this.trimWarned.get(f.id) !== f.touched);
        if (!fresh.length) return undefined;
        for (const f of fresh) this.trimWarned.set(f.id, f.touched);
        const l = `${head}; warn-only, would remove idle light folders' caches in this order until it is met: ${found.map((f) => `${f.id} (untouched ${hours(f.touched)})`).join(", ")}. daemon.json idleSlotCacheFloorMode "on" removes them, "off" stops this (w10379)`;
        this.d.log(l);
        return l;
      }
      const t0 = this.now();
      const removed: string[] = [];
      const failed: string[] = [];
      let free = start;
      let small = 0;
      let held = "";
      for (const f of found) {
        if (free >= o.floorBytes || this.now() - t0 > (this.d.pruneBudgetMs ?? PRUNE_BUDGET_MS)) break;
        if ((this.goneRetryAt.get(f.id) ?? -Infinity) > this.now()) continue;
        if ((await startCheck("sweep", "lastTouched", f.dir)) !== f.touched) continue;
        // no await between this look and removeAway's rename: a worker that starts there meanwhile is seen, or finds no folder
        if (this.busyWith(f.id)) continue;
        const r = await this.removeAway(f.id, f.dir, false);
        await new Promise((res) => setTimeout(res, this.d.settleMs ?? TRIM_SETTLE_MS));
        const now = await o.free();
        if ("removed" in r) removed.push(`${f.id} (untouched ${hours(f.touched)}${now === undefined ? "" : `, free space ${now >= free ? "+" : "-"}${gb(Math.abs(now - free))}`})`);
        else failed.push(r.failed);
        if (now === undefined) break;
        if ("removed" in r) small = now - free < TRIM_GAIN_BYTES ? small + 1 : 0;
        free = now;
        if (small >= 2) {
          this.trimHeldUntil = this.now() + TRIM_NO_GAIN_MS;
          held = `. The last ${small} freed next to nothing, so no more go for ${TRIM_NO_GAIN_MS / 3600_000} h`;
          break;
        }
      }
      if (!removed.length && !failed.length) return undefined;
      const l = `${head}; removed ${removed.length} of ${found.length} idle light folders' caches${removed.length ? `: ${removed.join(", ")}` : ""}${failed.length ? `; failed, tried again in ${RETRY_MS / 60_000} min: ${failed.join("; ")}` : ""}; now ${gb(free)} free${held}. A worker that starts there gets fresh clones first (w10379)`;
      this.d.log(l);
      return l;
    } finally {
      this.pruning = false;
    }
  }
  /** w10379: under "warn", the last change of each cache already named. */
  private trimWarned = new Map<string, number>();
  /** w10379: no trim before this (two removals in a row freed next to nothing). */
  private trimHeldUntil = -Infinity;

  /** One sandbox at most: the first that lacks a cache, else the first idle one due its refresh. */
  private async pass(): Promise<string | undefined> {
    this.step = "the pool's sandboxes";
    try {
      const all = (
        await within(Promise.resolve(this.d.sandboxes()), this.d.sandboxesMs ?? SANDBOXES_MS, "the pool's sandboxes")
      ).filter((s) => okSandboxId(s.id));
      // First the sandboxes with no clone or a part of one, idle or not (a clone of a seed nobody else writes is safe while
      // a worker runs: its own folder is made beside, renamed in, and named in the environment only from its next run on).
      // Counted cache by cache (w6284); no clone at all goes first, and one that just failed waits RETRY_MS or retryNow.
      const due = (id: string) => (this.retryAt.get(id) ?? -Infinity) <= this.now();
      // w8594: under deadSlotCacheMode "on", an idle light folder with no cache folder at all gets none from here (the rule
      // removed it, or nobody ran there yet): ensure() clones it when an agent starts there, so it is not made only to be
      // removed again DEAD_MS later.
      // w9062: under "warn" too, whatever the dead rule: such a folder's agents use the shared seeds until it has clones, so
      // a clone made for every idle light folder (agent1..N, 8 GB each as full copies on biscuit's ext4) bought nothing.
      const waitsForEnsure = (s: { id: string; idle: boolean }) =>
        // w10379: nor one trimIdle took, which ensureStart makes again when a worker starts there.
        (this.d.setting === "warn" || (this.d.deadMode === "on" && !this.d.keepIdleListed) || this.trimMode() === "on") &&
        s.idle && LIGHT_SANDBOX.test(s.id) && !fs.existsSync(slotCacheDir(this.d.root, s.id));
      // w9062: no clone or refresh while the disk is short of space
      if (this.lowNow()) return undefined;
      const on = this.d.setting === "on";
      // w9062: under "on" a clone hard-linked to the seed is made again as a copy, but only while its sandbox is idle (the
      // copy replaces a folder its agents may be using)
      const lacking = all.filter((s) => {
        if (!due(s.id) || waitsForEnsure(s)) return false;
        const miss = missingSlotCaches(this.d.root, s.id, undefined, undefined, on);
        if (!miss.length) return false;
        const linked = on ? (readMarker(slotCacheDir(this.d.root, s.id))?.linked ?? []) : [];
        return s.idle || miss.some((t) => !linked.includes(t) || !fs.existsSync(path.join(slotCacheDir(this.d.root, s.id), t)));
      });
      const none =
        lacking.find((s) => !readMarker(slotCacheDir(this.d.root, s.id))) ??
        lacking[0];
      if (none) {
        this.step = `cloning ${none.id}`;
        return await this.attempt(none.id, false);
      }
      const old = all.find(
        (s) =>
          s.idle &&
          due(s.id) &&
          !waitsForEnsure(s) &&
          // review w8594 5: under on an idle light folder's cache is not refreshed: the dead rule takes it once 2 h old
          // review of #2045 N2: with keepIdleListed the dead rule keeps them, so they are refreshed as under warn
          !(this.d.deadMode === "on" && !this.d.keepIdleListed && LIGHT_SANDBOX.test(s.id)) &&
          !this.pruningUv(s.id) &&
          this.now() -
            (readMarker(slotCacheDir(this.d.root, s.id))?.made ?? 0) >
            (this.d.refreshMs ?? REFRESH_MS),
      );
      if (old) {
        this.step = `refreshing ${old.id}`;
        return await this.attempt(old.id, true);
      }
      return undefined;
    } catch (e) {
      const l = `slot caches: ${(e as Error).message}`;
      this.d.log(l);
      return l;
    }
  }

  /**
   * make, and a sandbox whose make throws before its per-cache step (a junction at its folder, a mkdir or marker write that
   * fails) waits RETRY_MS too, so it is not picked first at every tick, logging each time, while the others wait (w6292).
   */
  private async attempt(sandbox: string, refresh: boolean, until?: number): Promise<string> {
    try {
      this.making = sandbox.toLowerCase();
      return await this.make(sandbox, refresh, until);
    } catch (e) {
      this.retryAt.set(sandbox, this.now() + RETRY_MS);
      const l = `slot caches: ${sandbox}: ${(e as Error).message}; tried again in ${RETRY_MS / 60_000} min (w6284)`;
      this.d.log(l);
      return l;
    } finally {
      this.making = undefined;
    }
  }

  /** review w8594 5: the sandbox the clones' lane makes or refreshes now (lowercased): pruneDead leaves its folder alone. */
  private making?: string;

  /**
   * Make a sandbox's clones (again). `refresh`: the sandbox is idle and had clones: merge what is new back into the seed
   * first, then replace each clone. A tool whose seed is missing gets an empty folder. `until` (ensure, w6393): when the
   * light folder's create answered and its worker may run; past it a cache folder that is there is never replaced.
   * Without it (a tick's pass) the sandbox is asked for again before each cache that is there is replaced (w11580).
   */
  async make(sandbox: string, refresh: boolean, until?: number): Promise<string> {
    const dir = slotCacheDir(this.d.root, sandbox);
    if (!(await startCheck("soon", "madeSlotCacheDir", this.d.root, sandbox)))
      throw new Error(`${dir} is a link or junction, or lies below one; its clones are left alone (w6212)`);
    const seedRoot = sharedCacheDir(this.d.root);
    const t0 = this.now();
    let merged = 0;
    const before = readMarker(dir);
    const tools: string[] = [];
    /** The caches this pass cloned (w6284: a completed half-made clone says which it made, and which it kept). */
    const madeNow: string[] = [];
    /** Caches whose copy was dropped, the folder there kept (review w6394). */
    const left: string[] = [];
    const failed: string[] = [];
    /** w11580: caches kept because a worker started in the sandbox after the pass found it idle. */
    const startedIn: string[] = [];
    /** Whether nothing runs in the sandbox now either: one no longer listed, or no answer, counts as a worker there. */
    const stillIdle = () =>
      within(Promise.resolve().then(() => this.d.sandboxes()), this.d.sandboxesMs ?? SANDBOXES_MS, "the pool's sandboxes").then(
        (all) => all.some((s) => s.id === sandbox && s.idle),
        () => false,
      );
    /**
     * w8448: caches a refresh left as they were because a process holds a file in them (BEAST, 2026-12-05: agent11's cargo
     * rename failed with EPERM, logged as "tried again in 60 min"). Kept, not failed: the next daily refresh tries them again.
     */
    const busy: string[] = [];
    /** w8448: caches whose fresh copy could not be renamed in (Windows: antivirus scanning it): the old clone was put back. */
    const freshHeld: string[] = [];
    /** w8448: caches whose clone the OS refused to move aside while nothing was found holding it: kept, not called in use. */
    const refused: string[] = [];
    const rename = this.d.rename ?? fs.renameSync;
    const platform = this.d.platform ?? process.platform;
    /** w9062: the caches this pass hard-linked from the seed, and the entries whose link fell back to a copy. */
    const linkedNow: string[] = [];
    const fellBack: string[] = [];
    /** w11605: the caches this pass made with symlinks into the seed. */
    const symlinkedNow: string[] = [];
    const symLink = this.symLinking();
    let linking: boolean | undefined;
    const mayLink = () => (linking ??= (symLink || (!!this.d.hardLinks && this.d.setting !== "on")) && !(this.d.blockClone ?? hasBlockClone)(dir));
    /** The process list, read once per refresh (and again after a refused rename). */
    let places: Promise<readonly ProcPlace[] | undefined> | undefined;
    const readPlaces = (again = false) => {
      if (!places || again) places = this.d.places ? this.d.places().catch(() => undefined) : Promise.resolve(undefined);
      return places;
    };
    /**
     * Why a rename the OS refused was refused: the processes found holding it (`found`), or what was looked at, and what
     * may refuse it that was not looked at. Never a cause it did not find (review w8448).
     */
    const whatHolds = async (code: string, folder: string): Promise<{ text: string; found: boolean }> => {
      const list = await readPlaces(true);
      const open = this.d.openHolders
        ? await this.d.openHolders(folder).catch((e: Error) => ({ error: e.message }))
        : undefined;
      const names = byPid([...(list ? placesIn(folder, list) : []), ...(open && "holders" in open ? open.holders : [])]);
      const n = open && "holders" in open ? open.unread : 0;
      const unread = n ? `${n} process${n === 1 ? "" : "es"} below Medium integrity could not be read` : "";
      // Off Windows a process running from a folder never stops its rename: there it is named, and the mount point said.
      if (names.length && platform !== "win32")
        return { found: false, text: `${code} renaming it; a process runs from it (${holderList(names)}); it or a folder in it may be a mount point` };
      if (names.length) return { found: true, text: `${code} renaming it; in use by ${holderList(names)}${unread ? `; ${unread}` : ""}` };
      const looked = [
        !list
          ? "the process list could not be read"
          : platform === "win32"
            ? "no process found running its program in it"
            : "no process of this user found running its program or working in it",
        ...(!open
          ? []
          : "error" in open
            ? [`the open files could not be read (${open.error.slice(0, 200)})`]
            : [`no process below Medium integrity found holding a file in it open${unread ? ` (${unread})` : ""}`]),
      ];
      const may =
        platform === "win32"
          ? `a process not looked at (antivirus, an indexer${this.d.openHolders ? ", one at Medium integrity or above" : ""}) may hold a file in it open, or its permissions refuse the rename`
          : "it or a folder in it may be a mount point";
      return { found: false, text: `${code} renaming it; ${looked.join(", and ")}; ${may}` };
    };
    for (const t of this.seeds()) {
      const own = path.join(dir, t.dir);
      const seed = path.join(seedRoot, t.dir);
      // w9062: under "on" a clone hard-linked to the seed is replaced by a copy, as a refresh replaces it
      const replace = refresh || (this.d.setting === "on" && !!before?.linked?.includes(t.dir));
      // w11580: a worker is there since an earlier cache of this pass: nothing more is copied only to be dropped.
      if (replace && startedIn.length && fs.existsSync(own)) {
        startedIn.push(t.dir);
        tools.push(t.dir);
        continue;
      }
      if (replace && t.merge && fs.existsSync(own)) {
        // w8144 5: made one level at a time below the seed root, never through a link planted at cache/<tool>.
        this.step = `${sandbox}: merging its ${t.dir} back into the seed`;
        if (await plainDirsToAsync(seedRoot, t.dir))
          merged += await mergeBack(
            own,
            seed,
            t.merge,
            this.d.copy,
            this.now(),
            QUIET_MS,
            path.join(dir, ".ff-merge"),
            this.d.lockIn,
          );
      }
      // Not refreshed: a clone already there stays (the slot may use it). Refreshed or new: made beside, renamed in.
      if (!replace && fs.existsSync(own)) {
        tools.push(t.dir);
        continue;
      }
      const fresh = path.join(
        path.dirname(own),
        `.ff-new-${path.basename(own)}`,
      );
      const gone = path.join(
        path.dirname(own),
        `.ff-old-${path.basename(own)}`,
      );
      try {
        this.step = `${sandbox}: removing what an earlier ${t.dir} clone left`;
        for (const p of [fresh, gone])
          if (fs.existsSync(p)) await this.d.removeTree(p);
        // review w8448: the daemon's removeTree does not throw when rd or rm left a folder; one still there would make the
        // renames below fail (Windows: EPERM onto an existing folder) and look like a clone in use. A stuck .ff-old- is only
        // in the way when there is a clone to move onto it; a missing clone is still made, as before.
        for (const p of fs.existsSync(own) ? [fresh, gone] : [fresh])
          if (fs.existsSync(p)) throw new Error(`${path.basename(p)}, left by an earlier pass, could not be removed`);
        // w8448: a clone a process runs from is left as it was (merged back above: that only reads it); no copy is made.
        if (replace && fs.existsSync(own)) {
          this.step = `${sandbox}: looking for processes running from its ${t.dir} clone`;
          const list = await readPlaces();
          const held = list ? placesIn(own, list) : [];
          if (held.length) {
            busy.push(`${t.dir} (in use by ${holderList(held)})`);
            tools.push(t.dir);
            continue;
          }
        }
        fs.mkdirSync(path.dirname(own), { recursive: true });
        if (await fs.promises.access(seed).then(() => true, () => false)) {
          // Review w6374: like the merge-back above, never through a link a worker planted under off or warn.
          if (!(await plainDirAtAsync(seed, seedRoot, t.dir)))
            throw new Error(`${seed} is a link or junction, or lies below one; not cloned from (w6374)`);
          // w9062: the garbage a day of uv runs leaves in the seed is pruned first, not copied into every clone
          if (t.bound === "uv" && this.d.pruneSeedUv && this.seedOk) {
            this.step = `${sandbox}: pruning the uv seed before it is cloned`;
            await this.d.pruneSeedUv(SEED_UV_FRESH_MS).catch(() => undefined);
          }
          this.step = `${sandbox}: copying the ${t.dir} seed`;
          const link = symLink ? t.symlink : t.link;
          if ((link || t.skip) && mayLink()) {
            const r = await linkedCopy(seed, fresh, link ?? [], this.d.copy, this.d.removeTree, { symLink, skip: t.skip });
            if (r.linked) (symLink ? symlinkedNow : linkedNow).push(t.dir);
            fellBack.push(...r.fellBack.map((f) => `${t.dir}/${f}`));
          } else await this.d.copy(seed, fresh, { links: "keep" });
        }
        else fs.mkdirSync(fresh, { recursive: true });
        // Review w6394: a folder that is there now and was not to be replaced (a first clone: a worker made it while this
        // copied), or that a worker may be writing in (ensure's create answered), is kept: the copy goes, never the folder.
        if (fs.existsSync(own) && (!replace || (until !== undefined && this.now() > until))) {
          this.step = `${sandbox}: dropping its fresh ${t.dir} copy (a folder is there it must keep)`;
          await this.d.removeTree(fresh);
          left.push(t.dir);
          tools.push(t.dir);
          continue;
        }
        // w11580: the copy can take minutes, and a worker that started meanwhile would lose its cache in the middle of a
        // command. Asked last: from the answer to the renames nothing else is waited for.
        if (until === undefined && fs.existsSync(own) && !(await stillIdle())) {
          this.step = `${sandbox}: dropping its fresh ${t.dir} copy (a worker started there)`;
          await this.d.removeTree(fresh);
          startedIn.push(t.dir);
          tools.push(t.dir);
          continue;
        }
        if (fs.existsSync(own)) {
          try {
            rename(own, gone);
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (!busyRename(code, platform)) throw e;
            this.step = `${sandbox}: finding what holds its ${t.dir} clone`;
            const why = await whatHolds(code!, own);
            this.step = `${sandbox}: dropping its fresh ${t.dir} copy (its clone could not be moved)`;
            await this.d.removeTree(fresh);
            (why.found ? busy : refused).push(`${t.dir} (${why.text})`);
            tools.push(t.dir);
            continue;
          }
        }
        try {
          rename(fresh, own);
        } catch (e) {
          // Windows: antivirus scanning the fresh copy holds it. The old clone goes back; if that fails too, the catch below.
          const code = (e as NodeJS.ErrnoException).code;
          if (!busyRename(code, platform) || fs.existsSync(own) || !fs.existsSync(gone)) throw e;
          rename(gone, own);
          this.step = `${sandbox}: finding what holds its fresh ${t.dir} copy`;
          freshHeld.push(`${t.dir} (${(await whatHolds(code!, fresh)).text})`);
          this.step = `${sandbox}: dropping its fresh ${t.dir} copy (it is in use)`;
          await this.d.removeTree(fresh);
          tools.push(t.dir);
          continue;
        }
        this.step = `${sandbox}: removing its old ${t.dir} clone`;
        if (fs.existsSync(gone)) await this.d.removeTree(gone);
        tools.push(t.dir);
        madeNow.push(t.dir);
      } catch (e) {
        failed.push(
          `${t.dir} (${(e as Error).message.split("\n")[0].slice(0, 200)})`,
        );
        this.step = `${sandbox}: cleaning up after its failed ${t.dir} clone`;
        if (fs.existsSync(fresh))
          await this.d.removeTree(fresh).catch(() => undefined);
        if (!fs.existsSync(own) && fs.existsSync(gone))
          rename(gone, own);
        if (fs.existsSync(own)) tools.push(t.dir);
      }
    }
    // Completing a part-made clone keeps its first `made`: the caches it kept are as old as that, and the daily refresh
    // goes by it.
    const kept = tools.filter((x) => !madeNow.includes(x));
    const completing = !refresh && !!before;
    const nowOrBefore = (now: string[], was?: string[]) => tools.filter((x) => (madeNow.includes(x) ? now : was)?.includes(x));
    const linked = nowOrBefore(linkedNow, before?.linked);
    const symlinked = nowOrBefore(symlinkedNow, before?.symlinked);
    const marker: SlotMarker = {
      v: 1,
      made: completing ? before.made : this.now(),
      tools,
      ...(linked.length ? { linked } : {}),
      ...(symlinked.length ? { symlinked } : {}),
    };
    writeFileSafe(path.join(dir, MARKER), JSON.stringify(marker));
    if (failed.length) this.retryAt.set(sandbox, this.now() + RETRY_MS);
    else this.retryAt.delete(sandbox);
    const secs = ((this.now() - t0) / 1000).toFixed(1);
    const what = completing
      ? `completed from the shared seed in ${secs} s: made ${madeNow.join(", ") || "none"}${kept.length ? `; already there: ${kept.join(", ")}` : ""} (${tools.length} of ${this.seeds().length} caches now, w6284)`
      : refresh && !madeNow.length
        ? `nothing made again from the shared seed (${secs} s)`
        : `${refresh ? "made again" : "made"} from the shared seed in ${secs} s (${(refresh ? madeNow : tools).join(", ")})`;
    const line = `slot caches: ${sandbox}: ${what}${refresh ? `, ${merged} new entr${merged === 1 ? "y" : "ies"} merged back first` : ""}${busy.length ? `; kept as it was, in use: ${busy.join("; ")}; tried again at the next daily refresh (w8448)` : ""}${refused.length ? `; kept as it was, the OS refused to move it aside: ${refused.join("; ")}; tried again at the next daily refresh (w8448)` : ""}${freshHeld.length ? `; kept as it was, its fresh copy could not be renamed in: ${freshHeld.join("; ")}; tried again at the next daily refresh (w8448)` : ""}${left.length ? `; kept the folder a worker may be using, not replaced: ${left.join(", ")} (review w6394)` : ""}${startedIn.length ? `; kept as it was, its sandbox is no longer idle: ${startedIn.join(", ")}; tried again ${refresh ? "at the next daily refresh" : "once it is idle"} (w11580)` : ""}${failed.length ? `; failed: ${failed.join("; ")}; the missing ones are tried again in ${RETRY_MS / 60_000} min (w6284)` : ""}${linkedNow.length ? `; hard-linked the seed's content-addressed entries of ${linkedNow.join(", ")} (no block clones on this disk, w9062)` : ""}${symlinkedNow.length ? `; symlinked to the read-only seed's files of ${symlinkedNow.join(", ")} (no block clones on this disk, w11605)` : ""}${fellBack.length ? `; copied, their link failed: ${fellBack.slice(0, 5).join("; ")}${fellBack.length > 5 ? ` and ${fellBack.length - 5} more` : ""} (w9062)` : ""} (w5615)`;
    this.d.log(line);
    return line;
  }
}

/**
 * The folders "warn" watches for writes the daemon did not make, and "on" makes read-only to workers: the seeds of the cloned
 * caches, players (the broker installs and launches; machine/playersBroker.ts), the Library seed and tools. cache/slots,
 * cache/uv-tools, cache/uv-bin and cache/xdg stay worker-writable; cache/cargo is a seed since w5616 (each slot's CARGO_HOME is its own).
 */
export function sharedLockedFolders(root: string): string[] {
  const c = sharedCacheDir(root);
  return [
    ...SLOT_CACHE_TOOLS.map((t) => path.join(c, t.dir)),
    path.join(root, "players"),
    path.join(root, "seed"),
    path.join(root, "tools"),
  ];
}

/** Whether `p` is one of the shared-lock folders or inside one (w6314: the daemon's clean-up there is its own write). */
export function inSharedLocked(root: string, p: string): boolean {
  return sharedLockedFolders(root).some((f) => inFolder(f, p));
}

/**
 * Runs `f` as the daemon's write to those of `paths` in the shared-lock folders, only those (w6314, review w6316: a uv
 * prune or warm of the shared seed, a clean-up batch's locked items); with none of them locked, plainly.
 */
export function asDaemonWrite<T>(writes: DaemonWrites, root: string | undefined, paths: string[], f: () => Promise<T>): Promise<T> {
  const locked = root ? paths.filter((p) => inSharedLocked(root, p)) : [];
  return locked.length ? writes.run(locked, f) : f();
}

/** Whether `p` is `folder` or inside it. */
export function inFolder(folder: string, p: string): boolean {
  const rel = path.relative(path.resolve(folder), path.resolve(p));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** w9694: Pre-normalized path for DaemonWrites hot path (resolved once; lowercased on Windows). */
function normWatchPath(p: string): string {
  const r = path.resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/** w9694: Whether pre-normalized `p` is `folder` or inside it, without calling path.resolve/path.relative. */
function sameOrUnderNorm(folder: string, p: string): boolean {
  if (p === folder) return true;
  const prefix = folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`;
  return p.startsWith(prefix);
}

/**
 * The daemon's own writes in the shared-lock folders, per folder (w6314, review w6316 finding 3): a write marks only the
 * folders it touches, while it runs and for the grace after it ends (macOS reports its events late, w6274), so a worker's
 * write to another locked folder meanwhile is still logged.
 */
export class DaemonWrites {
  private readonly active = new Map<string, number>();
  private readonly ended = new Map<string, number>();
  /** w5616: the finished writes (folder, start, end), oldest first, kept DAEMON_WINDOW_KEEP_MS for events that arrive late. */
  private past: { f: string; from: number; to: number }[] = [];
  private readonly o: { graceMs?: number; now?: () => number };
  constructor(o: { graceMs?: number; now?: () => number } = {}) {
    this.o = o;
  }
  private now() {
    return (this.o.now ?? Date.now)();
  }
  /** Marks `folders` as being written; the answer ends the mark (once). */
  begin(folders: string[]): () => void {
    const fs0 = [...new Set(folders.map((f) => normWatchPath(f)))];
    const from = this.now();
    for (const f of fs0) this.active.set(f, (this.active.get(f) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const t = this.now();
      for (const f of fs0) {
        const n = (this.active.get(f) ?? 1) - 1;
        if (n > 0) this.active.set(f, n);
        else this.active.delete(f);
        this.ended.set(f, t);
        this.past.push({ f, from, to: t });
      }
      if (this.past.length > DAEMON_WINDOWS_MAX || this.past[0].to < t - DAEMON_WINDOW_KEEP_MS)
        this.past = this.past.filter((w) => w.to >= t - DAEMON_WINDOW_KEEP_MS).slice(-DAEMON_WINDOWS_MAX);
    };
  }
  async run<T>(folders: string[], f: () => T | Promise<T>): Promise<T> {
    const end = this.begin(folders);
    try {
      return await f();
    } finally {
      end();
    }
  }
  /**
   * Whether a change to `file` is the daemon's: it is inside a folder being written or written within the grace, or it
   * is a folder above one (a watch that names the folder it watches, or FSEvents coalescing to a parent).
   *
   * w5616, `changed`: when the entry last changed (its mtime or ctime, whichever is later), or null when it is gone; left
   * out, only the event's arrival `t` is judged, as before. An event that arrives after the grace is still the daemon's when
   * the entry changed inside one of its writes there (the change is dated, not its report), and a gone entry's when a write
   * there ended within DAEMON_GONE_GRACE_MS (a delete leaves no date to read).
   */
  owns(file: string, t = this.now(), changed?: number | null): boolean {
    if (this.active.size === 0 && this.ended.size === 0 && (changed === undefined || this.past.length === 0)) return false;
    const grace = this.o.graceMs ?? DAEMON_GRACE_MS;
    const fileNorm = normWatchPath(file);
    const hit = (f: string) => sameOrUnderNorm(f, fileNorm) || sameOrUnderNorm(fileNorm, f);
    for (const f of this.active.keys()) if (hit(f)) return true;
    for (const [f, at] of this.ended) {
      if (t - at >= grace) this.ended.delete(f);
      else if (hit(f)) return true;
    }
    if (changed === undefined) return false;
    for (let i = this.past.length - 1; i >= 0; i--) {
      const w = this.past[i]!;
      const timeOk = changed === null
        ? t - w.to < DAEMON_GONE_GRACE_MS
        : changed > w.from - DAEMON_MTIME_SLACK_MS && changed < w.to + grace;
      if (timeOk && hit(w.f)) return true;
    }
    return false;
  }
}

/** The log line for the setting at daemon start. */
export function sharedLockLine(
  setting: SharedLockSetting,
  blockers: string[] = [],
): string | undefined {
  if (setting === "off") return undefined;
  if (setting === "warn")
    return `shared lock: warn only (w5615); each sandbox gets its own clones of the tool caches and players go through the daemon, nothing is refused, and worker writes to the shared caches, players, seed and tools are logged${blockers.length ? `. With "on" it would stay off: ${blockers.join("; ")}` : ""}`;
  return blockers.length
    ? `shared lock: on asked, but held off (writes the daemon did not make are logged instead): ${blockers.join("; ")}`
    : "shared lock: on (w5615); the shared cache seeds, players, seed and tools/node, low and unity-low are read-only to sandbox workers (Windows: labelled Medium; Linux: Landlock; macOS: Seatbelt), each sandbox writes its own cache clones, merged back by the daemon daily, and players go through the daemon. Undo: shared_lock off and a daemon restart";
}

/**
 * What keeps "on" from applying: a sandbox with no clones yet (its agents would download everything again), one that lacks
 * some of its caches (its agents would be refused writes to the shared seeds they still use; counted cache by cache, w6284),
 * or no root. w5616 (review w7445): a missing clone of a `lateClone` tool (cargo, dotnet; no merge rule) does not count: under
 * "on" its env already names the slot's own folder (slotCacheEnv), so its agents download into it and nothing is refused, and a
 * tool added to SLOT_CACHE_TOOLS after a sandbox's clones were made would otherwise hold "on" off on every machine for the
 * whole daemon run after the deploy (the daemon decides "on" once, at its start).
 */
export function sharedLockBlockers(
  root: string | undefined,
  sandboxes: string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!root) return ["this install has no worker root"];
  // Review w6374: a locked folder or one on the way that is a link (a worker could plant one under off or warn) is never
  // labelled, fenced or cloned from, so "on" would leave it open: it holds "on" off until it is removed.
  const linked = [...sharedLockParents().keys(), ...sharedLockRel()].filter((rel) => {
    const p = path.join(root, ...rel.split("/"));
    return isLink(p);
  });
  const all = slotCacheTools(platform).length;
  const ids = sandboxes.filter((s) => okSandboxId(s));
  const none = ids.filter((s) => !readMarker(slotCacheDir(root, s)));
  const part = ids
    .filter((s) => !none.includes(s))
    // w9062: a clone hard-linked to the seed holds "on" off as a missing one does, until it is made again as a copy
    .map((s) => ({ s, miss: missingSlotCaches(root, s, platform, undefined, true).filter((dir) => !SLOT_CACHE_TOOLS.find((t) => t.dir === dir)?.lateClone) }))
    .filter((x) => x.miss.length > 0);
  return [
    ...linked.map(
      (rel) =>
        `${path.join(root, ...rel.split("/"))} is a junction or symlink, not a folder (planted before "on"?): remove the link (its target is not the cache) and restart the daemon`,
    ),
    ...(none.length
      ? [
          `sandbox${none.length === 1 ? "" : "es"} ${none.join(", ")} without their own cache clones yet (made within minutes of the daemon's start)`,
        ]
      : []),
    ...part.map(
      (x) =>
        `sandbox ${x.s} lacks ${x.miss.length} of its ${all} cache clones (${x.miss.join(", ")}; tried again by the daemon)`,
    ),
  ];
}

/**
 * How long after a daemon write or clone ends its events still count as its own (w6274). FSEvents on macOS delivers them
 * late: on m5 the broker's slot.json write was reported 28 ms after the install ended, a clone's reads of the seed 33 ms
 * after it. 2 s covers that with room; a worker's write inside the window goes unlogged, which warn-only can afford.
 */
export const DAEMON_GRACE_MS = 2_000;
/**
 * w5616: how long a finished daemon write is remembered, to judge an event that arrives after the grace by when its entry
 * changed. On m5 (2026-12-06 and 12-07, 15 h) 22 of the 27 `ffu-sandboxes` warn lines came 2.0 to 9.0 s after a daemon-run
 * take or release ended, and two named a lock ticket of a run 16 min and 2 h 12 min before: reports of the daemon's own
 * writes, late (docs/worker-fence.md, "Late events").
 */
export const DAEMON_WINDOW_KEEP_MS = 3600_000;
/** At most this many finished writes are remembered (a busy hour's oldest go first). */
export const DAEMON_WINDOWS_MAX = 512;
/**
 * w5616: a gone entry in a folder the daemon wrote counts as its own this long after that write ended. A lock ticket is
 * made and removed inside the run, so its late event finds nothing to date; m5's came within 9 s of the run's end, but for those two.
 * A worker's delete there inside the window goes unlogged, which warn-only can afford.
 */
export const DAEMON_GONE_GRACE_MS = 30_000;
/** An entry's time may be up to this much before the write began (a file system that keeps whole seconds). */
export const DAEMON_MTIME_SLACK_MS = 1_000;
/** An event on an entry whose mtime and ctime are both older than this is no write (a clone's read, an atime). */
export const STALE_MS = 10_000;
/**
 * Random temporary names (uv's `cache/uv/builds-v0/.tmpAbC123`, Rust's tempfile crate): a new name each run would defeat
 * the per-name hourly dedup, so they share one key per folder.
 */
export const RANDOM_TMP = /^\.tmp[A-Za-z0-9_-]{4,}$/;
/**
 * An atomic write's temp beside the file it becomes (write-file-atomic's `.claude.json.tmp.2715575.90345f9b9dec`,
 * `policy-limits.json.stamp.json.tmp.fd129fbb`): it keys and logs as that file, so its random suffix neither makes a
 * line of its own nor takes a name under topCap (w5616: 128 of biscuit's first day's 342 warn lines were these).
 */
export const ATOMIC_TMP = /\.tmp\.[0-9A-Za-z]{4,}(?:\.[0-9A-Za-z]+)?$/;

export interface SharedWatchOptions {
  /** A write now is the daemon's own (a merge-back, an install, a clone). */
  daemonBusy?: () => boolean;
  /** When the daemon's last write in these folders ended (ms); events within graceMs of it are its own. */
  lastDaemonWrite?: () => number;
  /** A change to this file is the daemon's own, per folder (DaemonWrites.owns; w6314). `changed`: when the entry last changed, null when it is gone (w5616). */
  daemonOwns?: (file: string, t: number, changed?: number | null) => boolean;
  graceMs?: number;
  now?: () => number;
  /** w5616: a first-level entry of a watched folder that is neither logged nor watched (a slot's own folder there). */
  skipTop?: (top: string, name: string) => boolean;
  /** w5616: the line for a change, in place of the shared lock's (`dir` given when random .tmp names were grouped). */
  line?: (file: string, groupedIn?: string) => string;
  /** w5616: one line an hour per folder below a watched one, not per name (session files make a new name each run). */
  perFolder?: boolean;
  /**
   * w5616 (w6851's review): at most `names` top-level names of one watched folder logged an hour, then one `line(top)`
   * until the hour is over, so a writer that makes a new name at a folder's top each time cannot flood the log.
   */
  topCap?: { names: number; line: (top: string) => string };
}

/** Past this many keys the dedup record drops those older than an hour (w6851: it grew by one per new name for ever). */
const SAID_PRUNE_AT = 2000;

/**
 * The watch's decision for one event: the entry `name` in `dir` (a watched folder below `top`) changed. Logs it unless
 * it is the daemon's (busy, or within the grace after its last write), a name the daemon owns, an entry whose mtime and
 * ctime both predate the event by STALE_MS, or a key already logged this hour. Exported for its tests.
 */
export function sharedEventHandler(
  log: (l: string) => void,
  o: SharedWatchOptions = {},
): (dir: string, top: string, name: string) => void {
  const now = o.now ?? Date.now;
  const grace = o.graceMs ?? DAEMON_GRACE_MS;
  const said = new Map<string, number>();
  const topNames = new Map<string, { since: number; names: number }>();
  return (dir, top, n) => {
    if (o.daemonBusy?.()) return;
    const t = now();
    if (o.lastDaemonWrite && t - o.lastDaemonWrite() < grace) return;
    if (
      n === SLOTS_CHILD ||
      n.startsWith(".ff-") ||
      n.endsWith(".tmp") ||
      n.endsWith(".lock") ||
      n === "pool.lock"
    )
      return;
    if (dir === top && o.skipTop?.(top, n)) return;
    // w9694: compute dedup key before lstatSync + daemonOwns so repeated events for an already-logged key take 0 syscalls.
    const grouped = RANDOM_TMP.test(n);
    const atomicOf = n.replace(ATOMIC_TMP, "");
    const cleanName = !grouped && atomicOf ? atomicOf : n;
    const file = path.join(dir, cleanName);
    // perFolder: a top entry keys as its own path, the key its contents log under, so a folder and a file in it are one
    // line (Windows reports the folder too when a file in it is written, w5616).
    const key = grouped ? `${dir}/.tmp*` : o.perFolder ? (dir === top ? file : dir) : `${top}/${cleanName}`;
    if ((said.get(key) ?? -Infinity) > t - 3600_000) return;
    const written = path.join(dir, n);
    // w9694: check active/grace daemonOwns before lstatSync so active daemon writes take 0 syscalls.
    if (o.daemonOwns?.(written, t)) return;
    // w5616: dated by when the entry changed, not only by when its event arrived (macOS reports a daemon write seconds late
    // under load): null when it is gone.
    let changed: number | null | undefined;
    if (n) {
      try {
        const st = fs.lstatSync(written);
        changed = Math.max(st.mtimeMs, st.ctimeMs);
      } catch {
        changed = null; // gone: a delete counts
      }
    }
    if (changed !== undefined && o.daemonOwns?.(written, t, changed)) return;
    if (typeof changed === "number" && changed < t - STALE_MS) return;
    if (o.topCap && dir === top && !grouped) {
      const c = topNames.get(top);
      if (!c || c.since <= t - 3600_000) topNames.set(top, { since: t, names: 1 });
      else if (++c.names > o.topCap.names) {
        if (c.names === o.topCap.names + 1) log(o.topCap.line(top));
        return;
      }
    }
    if (said.size >= SAID_PRUNE_AT) for (const [k, at] of said) if (at <= t - 3600_000) said.delete(k);
    said.set(key, t);
    if (o.line) return log(o.line(file, grouped ? dir : undefined));
    log(
      `shared lock (warn): ${file} changed and the daemon did not write it${grouped ? ` (random .tmp names in ${dir} make one line an hour)` : ""}; a worker's write there is refused once shared_lock is on (w5615)`,
    );
  };
}

/**
 * Watch the locked folders ("warn", or "on" held off) and log each write the daemon did not make, at most one line per
 * folder and top entry per hour (sharedEventHandler). Not recursive (w5764's lesson: an inotify watch per folder): each
 * folder and its first level.
 */
export function watchShared(
  folders: string[],
  log: (l: string) => void,
  o: SharedWatchOptions = {},
): () => void {
  const on = sharedEventHandler(log, o);
  const ws: fs.FSWatcher[] = [];
  const watchOne = (dir: string, top: string) => {
    try {
      const w = fs.watch(dir, { persistent: false }, (_ev, name) => {
        if (isDeadWatchName(name)) {
          w.close();
          return;
        }
        on(dir, top, typeof name === "string" ? name : "");
      });
      w.on("error", () => undefined);
      ws.push(w);
    } catch {
      // not there
    }
  };
  for (const f of folders) {
    if (!fs.existsSync(f)) continue;
    watchOne(f, f);
    try {
      for (const e of fs.readdirSync(f, { withFileTypes: true }))
        if (
          e.isDirectory() &&
          e.name !== SLOTS_CHILD &&
          !e.name.startsWith(".ff-") &&
          !o.skipTop?.(f, e.name)
        )
          watchOne(path.join(f, e.name), f);
    } catch {
      // gone
    }
  }
  return () => {
    for (const w of ws) w.close();
  };
}

/** w9235: max entries walked by one treeBytes call, and max wall time for one pruneDead warn sizing pass. */
export const TREE_BYTES_MAX_ENTRIES = 500_000;
export const DEAD_SIZE_BUDGET_MS = 60_000;

/**
 * w8594 (review 3): the bytes of the files under `dir` by their sizes, read with fs.promises so the daemon's loop keeps
 * running (a dead slot cache is 80k to 110k files). Links are counted, never followed; an unreadable entry counts 0.
 * w9235: bounded by `budget` entries (default TREE_BYTES_MAX_ENTRIES) and `stop()` so a huge tree never burns a core
 * unboundedly.
 */
export async function treeBytes(dir: string, o?: { budget?: number; stop?: () => boolean }): Promise<number> {
  const budget = o?.budget ?? TREE_BYTES_MAX_ENTRIES;
  let total = 0;
  let seen = 0;
  const stack = [dir];
  while (stack.length && seen < budget && !o?.stop?.()) {
    const d = stack.pop()!;
    let es: fs.Dirent[];
    try {
      es = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of es) {
      if (seen++ >= budget || o?.stop?.()) break;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) total += await fs.promises.lstat(p).then((st) => st.size, () => 0);
    }
  }
  return total;
}

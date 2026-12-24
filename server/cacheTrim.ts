import fs from 'node:fs';
import path from 'node:path';
import { renameAway } from './renameAway.ts';

/** The Library folders that grow without bound as code and content change (Library/BuildCache, Library/BurstCache). */
export const LIBRARY_CACHES = ['BuildCache', 'BurstCache'];

/**
 * Pruning a sandbox's Unity Library caches of what nothing current uses (w898, w2752). Library/BuildCache and
 * Library/BurstCache only ever grow: every code or content change adds entries and nothing removes the old ones (4.8-12.7 GB
 * each per sandbox, 87 GB over lothdesktop's six, measured 2026-10-10). Wiping a live cache costs a cold rebuild on a machine
 * with no CPU to spare (lothsahn, 2026-11-01: "A cold unity station is quite slow so we should make sure to not do it often.
 * LothDszktop is almost always at full CPU and doesn't have any to spare"), so routine clean-up removes only superseded
 * entries, whole, never single files of one:
 *
 * - `BurstCache/<target>` (player builds; every folder but JIT): one `<hash>.dll` + `.pdb` per Burst compile of the whole
 *   player, a new one for every code change (lothdesktop/slot2: 12 of 91 MB in a day, measured 2026-11-01). Burst checks an
 *   entry before reusing it (Burst.Compiler.IL's CheckLibraryCacheEntryReusable) and compiles again on a miss, so the older
 *   ones are dead weight: the newest `playerBuildsKept` stay, with the manifest and Hashes beside them.
 * - `BuildCache`: the Scriptable Build Pipeline's entry folders, `BuildCache/<2 hex>/<hash>/<version>`. A folder's files
 *   reference each other, so a folder goes whole, as the pipeline's own prune does it (com.unity.scriptablebuildpipeline
 *   BuildCache.PruneCacheFolders: "Need to delete sets of files as the .info might reference a specific file artifact"); one
 *   file of it removed fails the next build ("Could not find file '...\Library\BuildCache\...'", w1211). Kept: everything the
 *   newest build wrote (within an hour of the newest write), then the newest folders up to `buildCacheGB`, like that prune's
 *   least-recently-used order (V: keeps no access times: a file's access time is its write time, measured 2026-11-01).
 * - Never: BurstCache/JIT (the editor's own Burst code; an entry of an unchanged package assembly is old and still in use,
 *   and nothing on disk tells which by its write time; it goes by access time instead, idleJitEntries, w5280: in `ff-leftovers` and,
 *   since w9081, the daemon's hourly and low passes, rule `sandbox-lib-jit-idle`), PlayerDataCache, Artifacts, Bee, ScriptAssemblies, PackageCache, and what the last
 *   build references in EntitySceneBundles (its superseded archives have a rule of their own: supersededArchives, w10378).
 *
 * Never while an editor or a batchmode build has the project open (Temp/UnityLockfile).
 */
export interface TrimPolicy {
  /** Burst player-build libraries kept per target folder, newest first. */
  playerBuildsKept: number;
  /** BuildCache entry folders beyond the newest build's own are kept, newest first, up to this many GB. */
  buildCacheGB: number;
  /** The trim is given up (the sandbox is handed back as it is) after this long. */
  timeoutMs: number;
}

/**
 * Two Burst player builds: the newest, and one more for a branch switched back. 2 GB of BuildCache: a full build of one commit
 * writes 0.4 GB (measured, w898) and a day of builds about 0.3 to 0.6 GB each (lothdesktop/slot2, measured 2026-11-01).
 */
export const TRIM_DEFAULTS: TrimPolicy = { playerBuildsKept: 2, buildCacheGB: 2, timeoutMs: 10 * 60_000 };

export interface TrimResult {
  /** Set when nothing was done: why. */
  skipped?: string;
  /** Set when it stopped early (a timeout, an editor or build that started meanwhile): why. What was removed stays removed. */
  stopped?: string;
  files: number;
  removedBytes: number;
  keptBytes: number;
  /** What `git lfs dedup` did in the released sandbox (w1576, machine/sandboxes.ts lfsDedup). */
  lfs?: { bytes: number } | { skipped: string };
  /** The build and capture output of the released sandbox taken with it (w913): entries and bytes. */
  swept?: { files: number; bytes: number };
}

/** Whether an editor or a batchmode build has the project open. */
export const projectOpen = (project: string) => fs.existsSync(path.join(project, 'Temp', 'UnityLockfile'));

/** One entry nothing current uses: a file or a folder that goes whole. */
export interface StaleEntry {
  path: string;
  bytes: number;
  why: string;
}

interface Entry {
  file: string;
  size: number;
  mtimeMs: number;
}

async function listFiles(dir: string, out: Entry[], stop: () => string | undefined): Promise<void> {
  let names: fs.Dirent[];
  try {
    names = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of names) {
    if (stop()) return;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await listFiles(p, out, stop);
    else if (e.isFile()) {
      const st = await fs.promises.lstat(p).catch(() => undefined);
      if (st) out.push({ file: p, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
}

const dirs = async (dir: string) => (await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[])).filter((e) => e.isDirectory()).map((e) => e.name);

/** A Burst library's files: `<32 hex>.dll`, `.pdb` and the like (not the manifest, not Hashes). */
const BURST_LIB = /^([0-9a-f]{32})\.[a-z0-9]+$/i;

/**
 * What of `<project>/Library/{BuildCache,BurstCache}` nothing current uses (the rules in this file's header), and how many
 * bytes the two caches keep. Reads only.
 */
export async function staleCacheEntries(project: string, policy: TrimPolicy = TRIM_DEFAULTS, stop: () => string | undefined = () => undefined): Promise<{ stale: StaleEntry[]; keptBytes: number }> {
  const stale: StaleEntry[] = [];
  let total = 0;
  const burst = path.join(project, 'Library', 'BurstCache');
  for (const target of await dirs(burst)) {
    const all: Entry[] = [];
    await listFiles(path.join(burst, target), all, stop);
    total += all.reduce((n, e) => n + e.size, 0);
    if (target === 'JIT') continue;
    const libs = new Map<string, { files: Entry[]; newest: number }>();
    for (const e of all) {
      if (path.dirname(e.file) !== path.join(burst, target)) continue;
      const m = BURST_LIB.exec(path.basename(e.file));
      if (!m) continue;
      const lib = libs.get(m[1].toLowerCase()) ?? { files: [], newest: 0 };
      lib.files.push(e);
      lib.newest = Math.max(lib.newest, e.mtimeMs);
      libs.set(m[1].toLowerCase(), lib);
    }
    const older = [...libs.values()].sort((a, b) => b.newest - a.newest).slice(Math.max(0, policy.playerBuildsKept));
    for (const lib of older) for (const e of lib.files) stale.push({ path: e.file, bytes: e.size, why: `a superseded Burst player build (${target}; the newest ${policy.playerBuildsKept} stay)` });
  }
  const build = path.join(project, 'Library', 'BuildCache');
  const folders: { path: string; bytes: number; newest: number }[] = [];
  for (const a of await dirs(build)) {
    for (const b of await dirs(path.join(build, a))) {
      for (const c of await dirs(path.join(build, a, b))) {
        const p = path.join(build, a, b, c);
        const files: Entry[] = [];
        await listFiles(p, files, stop);
        folders.push({ path: p, bytes: files.reduce((n, e) => n + e.size, 0), newest: Math.max(0, ...files.map((e) => e.mtimeMs)) });
      }
    }
  }
  folders.sort((x, y) => y.newest - x.newest);
  const latest = (folders[0]?.newest ?? 0) - 3_600_000;
  const cap = policy.buildCacheGB * 1024 ** 3;
  let kept = 0;
  let full = false;
  for (const f of folders) {
    total += f.bytes;
    if (f.newest >= latest || (!full && kept + f.bytes <= cap)) kept += f.bytes;
    else (full = true), stale.push({ path: f.path, bytes: f.bytes, why: `a build-cache entry older than the newest build, past the newest ${policy.buildCacheGB} GB` });
  }
  return { stale, keptBytes: total - stale.reduce((n, e) => n + e.bytes, 0) };
}

/**
 * JIT bundles idle this long are judged unused (w5280). Every `<hash>.bundle` the editor loads has its access time moved on
 * load (APFS on m5: a bundle written 2026-10-05 read 2026-11-13; slot3's 1,660 bundles all read within 14 days, measured
 * 2026-11-23), so one nobody read for 14 days is Burst code of an assembly that changed since. Fourteen days, not the three of
 * a reseed: a sandbox in use can sit on one branch for a week, and a bundle of a branch switched back to is worth a week.
 */
export const JIT_IDLE_DAYS = 14;

/**
 * Cap for BurstCache/JIT on volumes that do not record access times (Windows ReFS Dev Drives F:/V:, noatime mounts; w9563).
 * A healthy working Unity sandbox holds ~1.4 GiB of JIT libraries (BEAST slot1, measured 2026-12-17), whereas uncapped
 * noatime sandboxes grew to 26.8–27.4 GiB each (25.8 GiB >30 days old). Above this cap, libraries older than JIT_IDLE_DAYS
 * are pruned oldest-first down to the cap; Burst recompiles any evicted bundle on demand.
 */
export const JIT_NOATIME_CAP_BYTES = 8 * 1024 ** 3;

/** An access time an hour past the write time somewhere in the folder: the volume records reads (V: does not, w4394). */
const READS_RECORDED_MS = 3_600_000;

async function newestTouch(p: string): Promise<{ bytes: number; touched: number; read: boolean } | undefined> {
  const st = await fs.promises.lstat(p).catch(() => undefined);
  if (!st) return undefined;
  if (!st.isDirectory()) return { bytes: st.size, touched: Math.max(st.atimeMs, st.mtimeMs), read: st.atimeMs > st.mtimeMs + READS_RECORDED_MS };
  let bytes = 0;
  let touched = st.mtimeMs;
  let read = false;
  for (const e of await fs.promises.readdir(p, { withFileTypes: true }).catch(() => [] as fs.Dirent[])) {
    const t = await newestTouch(path.join(p, e.name));
    if (!t) continue;
    bytes += t.bytes;
    touched = Math.max(touched, t.touched);
    read ||= t.read;
  }
  return { bytes, touched, read };
}

/**
 * A Burst JIT library's own file, by the editor's OS (w9061): `<hash>.bundle` on macOS, `<hash>.so` on Linux (biscuit's slot1:
 * 2,276 of them, 23 GB, measured 2026-12-12), `<hash>.dll` on Windows; Burst.Compiler.IL.dll names all three, with `.dSYM` and
 * `.pdb` beside them. Its sidecars are the entries named `<hash>.<more>` (`<hash>.bundle.dSYM`, `<hash>.pdb`, a debug file).
 */
const JIT_LIB = /^([^.]+)\.(?:bundle|so|dll)$/i;

/**
 * The JIT libraries of `<project>/Library/BurstCache/JIT` nobody loaded for `days` (w5280, w9061): `<hash>.bundle`, `.so` or
 * `.dll` and its sidecars (`<hash>.bundle.dSYM`, `<hash>.pdb`) go together, judged by the newest access or write time of any of
 * them. The manifest (BurstCacheManifest.cm) and Hashes stay; Burst compiles a missing library again on its next load. Nothing
 * where the volume keeps no access times (no entry read an hour after it was written: Windows' V:, a noatime mount), since there
 * an old library in daily use looks idle. Never for the Library seed: nothing loads it, so its access times say nothing, and
 * every one of m5's 1,589 seed bundles was in a sandbox read within 14 days (measured 2026-11-23). Reads only.
 */
export async function idleJitEntries(project: string, days = JIT_IDLE_DAYS, now = Date.now(), noAtimeCapBytes = JIT_NOATIME_CAP_BYTES): Promise<StaleEntry[]> {
  const jit = path.join(project, 'Library', 'BurstCache', 'JIT');
  const names = await fs.promises.readdir(jit).catch(() => [] as string[]);
  const libs = new Map<string, { lib: string; members: string[] }>();
  for (const n of names) {
    const m = JIT_LIB.exec(n);
    if (m) libs.set(m[1].toLowerCase(), { lib: n, members: [] });
  }
  for (const n of names) libs.get(n.split('.')[0].toLowerCase())?.members.push(n);
  const seen: { bundle: string; parts: { path: string; bytes: number }[]; bytes: number; touched: number }[] = [];
  let reads = false;
  for (const { lib, members } of libs.values()) {
    const parts: { path: string; bytes: number }[] = [];
    let bytes = 0;
    let touched = 0;
    for (const p of members.map((n) => path.join(jit, n))) {
      const t = await newestTouch(p);
      if (!t) continue;
      parts.push({ path: p, bytes: t.bytes });
      bytes += t.bytes;
      touched = Math.max(touched, t.touched);
      reads ||= t.read;
    }
    seen.push({ bundle: lib, parts, bytes, touched });
  }
  const cut = now - days * 86_400_000;
  const stale: StaleEntry[] = [];
  if (!reads) {
    // w9563: on noatime volumes (Windows ReFS Dev Drives F:/V:), only prune once total JIT bytes exceed noAtimeCapBytes,
    // keeping everything younger than `days` and the newest bundles up to the cap.
    const total = seen.reduce((n, s) => n + s.bytes, 0);
    if (!noAtimeCapBytes || total <= noAtimeCapBytes) return [];
    const sorted = [...seen].sort((a, b) => b.touched - a.touched || a.bundle.localeCompare(b.bundle));
    let kept = 0;
    for (const s of sorted) {
      if (s.touched >= cut || kept + s.bytes <= noAtimeCapBytes) {
        kept += s.bytes;
        continue;
      }
      const ago = Math.floor((now - s.touched) / 86_400_000);
      for (const p of s.parts) stale.push({ path: p.path, bytes: p.bytes, why: `a Burst JIT bundle written ${ago} days ago past the ${(noAtimeCapBytes / 1024 ** 3).toFixed(1)} GB noatime cap (${s.bundle} and its debug files; w9563)` });
    }
    return stale;
  }
  for (const s of seen) {
    if (s.touched >= cut) continue;
    const ago = Math.floor((now - s.touched) / 86_400_000);
    for (const p of s.parts) stale.push({ path: p.path, bytes: p.bytes, why: `a Burst JIT bundle nobody loaded for ${ago} days (the newest access or write of ${s.bundle} and its debug files; ${days} days idle go, w5280, w9061)` });
  }
  return stale;
}

/** Remove the empty folders under `dir` (not `dir` itself). */
async function pruneEmpty(dir: string): Promise<void> {
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[])) {
    if (!e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    await pruneEmpty(p);
    await fs.promises.rmdir(p).catch(() => undefined); // fails while not empty: fine
  }
}

/**
 * Prune `<project>/Library/{BuildCache,BurstCache}` of its stale entries when the sandbox is released. `signal` aborts it
 * between entries; the project being opened by an editor or build meanwhile stops it too. Resolves with what was done; never
 * throws for an entry that is gone or locked. A BuildCache folder is renamed before it is deleted, so one with a file open
 * inside stays whole.
 */
export async function trimLibraryCaches(project: string, policy: TrimPolicy = TRIM_DEFAULTS, o: { now?: number; signal?: AbortSignal } = {}): Promise<TrimResult> {
  const res: TrimResult = { files: 0, removedBytes: 0, keptBytes: 0 };
  if (projectOpen(project)) return { ...res, skipped: 'an editor or build has the project open' };
  let n = 0;
  const stop = (): string | undefined => {
    if (o.signal?.aborted) return 'timed out';
    if (++n % 200 === 0 && projectOpen(project)) return 'an editor or build opened the project';
    return undefined;
  };
  const { stale, keptBytes } = await staleCacheEntries(project, policy, stop);
  res.keptBytes = keptBytes;
  const why = stop();
  if (why) return { ...res, keptBytes: keptBytes + stale.reduce((s, e) => s + e.bytes, 0), stopped: why };
  for (const [i, e] of stale.entries()) {
    const w = o.signal?.aborted ? 'timed out' : projectOpen(project) ? 'an editor or build opened the project' : undefined;
    if (w) return { ...res, keptBytes: res.keptBytes + stale.slice(i).reduce((s, x) => s + x.bytes, 0), stopped: w };
    try {
      const st = await fs.promises.lstat(e.path);
      if (st.isDirectory()) {
        const away = await renameAway(e.path);
        await fs.promises.rm(away, { recursive: true, force: true });
      } else await fs.promises.unlink(e.path);
      res.files++;
      res.removedBytes += e.bytes;
    } catch {
      res.keptBytes += e.bytes; // locked or gone: it stays
    }
  }
  await pruneEmpty(path.join(project, 'Library', 'BuildCache'));
  return res;
}

/** Where the Entities package leaves a player build's packed scene archives, under a project's Library. */
export const SCENE_ARCHIVES = path.join('EntitySceneBundles', 'ContentArchives');
const SCENE_ARCHIVE = /^[0-9a-f]{32}$/;

const NO_ARCHIVE = '0'.repeat(32);

/**
 * The folder of a project's scene archives, or undefined when it is not there or a link or junction on the way (the project itself,
 * Library, EntitySceneBundles, ContentArchives) leads elsewhere: its files are then another folder's, not this sandbox's.
 * The system resolves the path (`native`): Node's own realpath passes over a junction a Low-integrity process made (fsLink.ts).
 */
function sceneArchivesDir(project: string): string | undefined {
  const dir = path.join(project, 'Library', SCENE_ARCHIVES);
  const key = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  try {
    const want = path.join(fs.realpathSync.native(path.dirname(project)), path.basename(project), 'Library', SCENE_ARCHIVES);
    return key(fs.realpathSync.native(dir)) === key(want) ? dir : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The archives the last player build named in its own record, or undefined when the record cannot be trusted: missing, naming no
 * archive or one that is not here, or cut short. Whole, it ends in a line break, lists the all-zero archive (Unity's built-in
 * resources) and lists every file it names as a dependency (Entities' ContentCatalogBuildUtility.Print).
 */
function referencedArchives(dir: string): Set<string> | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, 'archive_dependencies.txt'), 'utf8');
  } catch {
    return undefined;
  }
  const ids = (kind: string) => new Set([...text.matchAll(new RegExp(`^\\s*${kind}: ([0-9a-f]{32})\\s*$`, 'gm'))].map((m) => m[1]));
  const refs = ids('Archive');
  const files = ids('File');
  if (!text.endsWith('\n') || !refs.delete(NO_ARCHIVE) || !refs.size) return undefined;
  if (![...ids('Dependency')].every((d) => files.has(d))) return undefined;
  return [...refs].every((r) => fs.existsSync(path.join(dir, r))) ? refs : undefined;
}

/**
 * The packed scene archives of earlier player builds (w10378), oldest first. The folder is an output folder: every build that
 * changes the scenes writes one more archive named by its content hash (120-165 MB) and nothing removes the old ones (biscuit's
 * slot1: 19.1 GB). A build rewrites `archive_dependencies.txt` with the archives its player loads; an archive not named there
 * is not in that player, and a player of another target holds its own copy. Its write time says nothing: a build that reuses an
 * old archive leaves its time as it was. Without a record to trust (referencedArchives), or behind a link, nothing is stale; nor
 * is any file but a hash-named one. The way back: a build that needs a removed one again copies it out of BuildCache, or packs it.
 */
export async function supersededArchives(project: string): Promise<(StaleEntry & { at: number })[]> {
  const dir = sceneArchivesDir(project);
  const refs = dir && referencedArchives(dir);
  if (!refs) return [];
  const names = (await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[])).filter((e) => e.isFile() && SCENE_ARCHIVE.test(e.name)).map((e) => e.name);
  const out: (StaleEntry & { at: number })[] = [];
  for (const n of names) {
    if (refs.has(n)) continue;
    const p = path.join(dir, n);
    const st = await fs.promises.lstat(p).catch(() => undefined);
    if (st) out.push({ path: p, bytes: st.size, why: 'a packed scene archive the last player build does not name (w10378)', at: st.mtimeMs });
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * Asked right before an archive goes: why it stays after all, or undefined. An editor or a build may have opened the project, or
 * a build may have named the archive again, since the plan. `lock` judges the project's Temp/UnityLockfile by the running
 * processes (staleLock.ts lockVerdict: undefined without one); without `lock` the file alone keeps the archive.
 */
export async function archiveHeld(archive: string, lock?: (project: string) => Promise<{ stale: boolean; why: string } | undefined>): Promise<string | undefined> {
  const project = path.resolve(path.dirname(archive), '..', '..', '..');
  const v = lock ? await lock(project) : projectOpen(project) ? { stale: false, why: 'Temp/UnityLockfile' } : undefined;
  if (v && !v.stale) return `an editor or build has the project open (${v.why})`;
  const dir = sceneArchivesDir(project);
  if (!dir) return 'its folder is gone, or a link leads elsewhere';
  const refs = referencedArchives(dir);
  if (!refs) return "the last build's record of its archives is gone or not whole";
  return refs.has(path.basename(archive)) ? 'the last player build names it' : undefined;
}

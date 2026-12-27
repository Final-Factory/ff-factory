/**
 * What a fetch cut off half-way leaves in a light folder's clone (w11147): `tmp_pack_*` (what came down so far), and a `.keep`
 * beside a finished pack, which stops git from ever repacking or dropping it. On BEAST two of each held 44 GB. git's own prune
 * takes the first kind after two weeks, if it runs, and the second never. The delete check's own fetches leave neither: they
 * download into a folder of their own in the clone's objects (FETCH_DIR, machine/lightFolders.ts); one that could not be
 * deleted then, held open by a helper still running, is found here too.
 *
 * A file is a leftover only when all of it holds:
 * - it is named as git names it, and a .keep holds git's own line `fetch-pack <pid> on <host>`, with this computer's name and
 *   the pid of no process now (a .keep a person or a tool made says something else, and stays);
 * - nothing touched it for STALE_MS;
 * - no git that reads from a remote runs on this computer, whoever's (the caller asks: machine/abandonedGit.ts);
 * - it lies in the clone itself: `.git`, `objects` and `pack` are real folders, no link and no worktree's, and no folder above is a link.
 * A complete pack is never one.
 *
 * Of these only the temporary pack files are ever deleted (removeLeft), and none before it is 7 days old, counted from when it was made
 * (w11739, server/gitRetention.ts); one whose making cannot be told stays. git writes a pack under such a name and renames it when it is whole,
 * so one under that name is in no use once its git is gone. A download's is still on its remote, and a repack's in the packs it read; but
 * `git add` of a file over core.bigFileThreshold and `git fast-import` write there too, and that may be the only copy of what they were
 * given: isDownload keeps those. The rest is only logged.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isLink } from '../server/fsLink.ts';
import { madeAt, tooNew } from '../server/gitRetention.ts';

/** How long nothing touched it. For a delete it must also be old enough: tooNew. */
export const STALE_MS = 24 * 60 * 60_000;
/** `tmp_`: git's own prune clears an old one too, in a clone this does not look through. */
export const FETCH_DIR = 'tmp_ff-fetch-';
/** git's own names for a pack, index and reverse index it has not finished: the only files that are ever deleted. */
const UNFINISHED = /^tmp_(pack|idx|rev)_[A-Za-z0-9]{6}$/;
/** As mkdtemp names it. */
const OWN_DIR = /^tmp_ff-fetch-[A-Za-z0-9]{6}$/;

export interface LeftFile {
  path: string;
  bytes: number;
  /** When it was last touched. */
  at: number;
  /** When it was made; undefined: not known. Only of files. */
  made?: number;
  /** Where its folder really is, links followed. */
  real: string;
}

const { lstat, readdir, readFile, realpath } = fs.promises; // looks only: a changing call is made through fs.promises, which fenceGuard.ts wraps later
/** lstat calls a junction a folder on a Dev Drive (measured on BEAST), so isLink asks another way. */
const realDir = async (p: string): Promise<boolean> => (await lstat(p).then((s) => s.isDirectory(), () => false)) && !isLink(p);
const touched = (s: fs.Stats): number => Math.max(s.mtimeMs, s.ctimeMs, s.birthtimeMs);

/** Folders a look for clones reads one level of: build output and caches. */
export const SKIP: ReadonlySet<string> = new Set(['node_modules', 'target', 'Library', '.cargo', '.rustup', 'dist', 'build']);
/** Deeper than any folder a worker makes; 3 kept beast/agent16 for eight readable files five levels down (w10897). */
export const SCAN_DEPTH = 3;

/** The clones in each of `agentWork`'s folders, wherever the delete check looks for them (scanRepos, machine/lightFolders.ts), which fetches into each (w11285). As real paths. */
export async function lightClones(agentWork: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, left: number, cache = false): Promise<void> => {
    const names = await readdir(d, { withFileTypes: true }).catch(() => []);
    // A `.git` file is a worktree's: its objects are another clone's.
    if (names.some((n) => n.name === '.git')) {
      if (await realDir(path.join(d, '.git'))) out.push(d);
      return;
    }
    if (left < 0) return;
    // Of a build's folder only itself and what is directly in it.
    for (const n of names) {
      const skip = !cache && SKIP.has(n.name);
      if (n.isDirectory() && (await realDir(path.join(d, n.name)))) await walk(path.join(d, n.name), skip ? 0 : left - 1, skip);
    }
  };
  if (!(await realDir(agentWork))) return out;
  agentWork = await realpath(agentWork);
  for (const a of await readdir(agentWork)) {
    const dir = path.join(agentWork, a);
    if (await realDir(dir)) await walk(dir, SCAN_DEPTH);
  }
  return out;
}

/** `clone` as lightClones names it: a worker may put a link in place of a folder above it since, and what lies behind that is not looked at. */
export async function leftFiles(clone: string, o: { now: number; host: string; alive(pid: number): boolean }): Promise<LeftFile[]> {
  const objects = path.join(clone, '.git', 'objects');
  const pack = path.join(objects, 'pack');
  for (const d of [path.join(clone, '.git'), objects]) if (!(await realDir(d))) return [];
  const out: LeftFile[] = [];
  const real = await realpath(objects);
  if (real !== objects) return [];
  const stale = (f: LeftFile): void => void (o.now - f.at >= STALE_MS && out.push(f));
  if (await realDir(pack)) {
    const names = await readdir(pack);
    for (const n of names) {
      const p = path.join(pack, n);
      const keep = /^pack-[0-9a-f]{40,64}\.keep$/.test(n);
      if (!keep && !UNFINISHED.test(n)) continue;
      const s = await lstat(p).catch(() => undefined);
      if (!s?.isFile()) continue;
      if (keep) {
        const m = s.size < 400 ? /^fetch-pack (\d+) on (\S+)\s*$/.exec(await readFile(p, 'utf8').catch(() => '')) : null;
        if (!m || m[2]!.toLowerCase() !== o.host.toLowerCase() || o.alive(Number(m[1])) || !names.includes(n.replace(/keep$/, 'idx'))) continue;
      }
      stale({ path: p, bytes: s.size, at: touched(s), made: madeAt(s), real: path.join(real, 'pack') });
    }
  }
  for (const n of await readdir(objects)) {
    const dir = path.join(objects, n);
    if (!OWN_DIR.test(n) || !(await realDir(dir))) continue;
    const f: LeftFile = { path: dir, bytes: 0, at: 0, real };
    const walk = async (d: string): Promise<void> => {
      f.at = Math.max(f.at, touched(await lstat(d)));
      for (const e of await readdir(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (isLink(p)) throw new Error('a link');
        if (e.isDirectory()) await walk(p);
        else {
          const s = await lstat(p);
          f.bytes += s.size;
          f.at = Math.max(f.at, touched(s));
        }
      }
    };
    // One that cannot be read whole, or has a link in it, stays.
    if (await walk(dir).then(() => true, () => false)) stale(f);
  }
  return out;
}

/** Whether removeLeft may take it: an unfinished pack file directly in the clone's own pack folder. */
export const deletable = (clone: string, f: Pick<LeftFile, 'path'>): boolean => UNFINISHED.test(path.basename(f.path)) && path.dirname(f.path) === path.join(clone, '.git', 'objects', 'pack');

/**
 * A download or a repack writes its real object count into the header first, and nearly always a commit as its first object. A cut-off add
 * of large files says 1 there, a fast-import 0, and both the real count while git finishes the pack, but an add always begins with a file's content.
 * Two rare ones do pass: a fast-import whose first commit changes no file, stopped between the real count and the pack's final name, and a
 * cut-off "git bundle unbundle", which looks just like a download (docs/machines.md). What cannot be told is no download. An index is made
 * from its pack.
 */
export async function isDownload(file: string): Promise<boolean> {
  if (!path.basename(file).startsWith('tmp_pack_')) return true;
  const h = await fs.promises.open(file, 'r');
  try {
    const b = Buffer.alloc(13);
    const { bytesRead } = await h.read(b, 0, 13, 0);
    return bytesRead === 13 && b.toString('latin1', 0, 4) === 'PACK' && b.readUInt32BE(8) > 1 && [1, 4].includes((b[12]! >> 4) & 7); // a commit or a tag
  } finally {
    await h.close();
  }
}

export const NO_DOWNLOAD = 'kept: not shown to be a download, so it may be the only copy of something';

export interface RemoveOptions extends Omit<Parameters<typeof leftFiles>[1], 'alive'> {
  /** The worker install folder: nothing outside it is deleted. */
  root: string;
  /** Days since it was made; default: the setting's. Fewer than the minimum count as the minimum. */
  days?: number;
  /** Asked anew right before each delete: why nothing may go now (a git runs, or the clone's worker is not known), or undefined. */
  hold(): Promise<string | undefined>;
}

const within = (root: string, p: string): boolean => {
  const r = path.relative(root, p);
  return r !== '' && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r);
};

/** Deletes the unfinished pack files among `files` that are still leftovers right now; what became of each. */
export async function removeLeft(clone: string, files: LeftFile[], o: RemoveOptions): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const root = o.root ? await realpath(o.root).catch(() => '') : '';
  for (const f of files) {
    if (!deletable(clone, f)) {
      out.set(f.path, 'kept: only unfinished pack files are deleted');
      continue;
    }
    if (!root || !within(root, f.real)) {
      out.set(f.path, 'kept: not inside the worker install folder');
      continue;
    }
    const young = tooNew(f.made, o.now, o.days);
    if (young) {
      out.set(f.path, young);
      continue;
    }
    if (!(await isDownload(f.path).catch(() => false))) {
      out.set(f.path, NO_DOWNLOAD);
      continue;
    }
    const why = await o.hold().catch((e: Error) => `could not check: ${e.message.slice(0, 120)}`);
    if (why) {
      out.set(f.path, `kept: ${why}`);
      continue;
    }
    // Read again after that check, and the last thing before the delete: the same file, and no folder above it a link since.
    const s = (await leftFiles(clone, { now: o.now, host: o.host, alive: () => true }).catch(() => [])).find((x) => x.path === f.path);
    if (!s || s.at !== f.at || s.made !== f.made || s.bytes !== f.bytes || s.real !== f.real) {
      out.set(f.path, 'kept: it changed');
      continue;
    }
    if ((await realpath(path.dirname(f.path)).catch(() => '')) !== f.real) {
      out.set(f.path, 'kept: its folder moved');
      continue;
    }
    out.set(f.path, await fs.promises.unlink(f.path).then(() => 'deleted', (e: Error) => `not deleted: ${e.message.slice(0, 120)}`));
  }
  return out;
}

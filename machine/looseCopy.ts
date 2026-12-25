import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pinnedOps, type PinnedCopy, type PinnedOp } from '../server/fsLink.ts';

/**
 * Files a waiting worker left in its light agent folder outside every repository (w10897): notes, stills, small scripts. They
 * alone kept folders above a computer's limit, so a retiring delete copies them into the worker's own temp folder first,
 * which stays while its request is open. More than this stays where it is, and so does the folder.
 */
export const LOOSE_FILES_MAX = 2000;
export const LOOSE_BYTES_MAX = 200e6;

export interface LooseState {
  files: string[];
  bytes: number;
  /** Names, sizes and times: the same twice when nothing was written in between. */
  mark: string;
}

export interface LooseCopy {
  dir: string;
  /** The folder the temp folders are in. */
  root: string;
  files: string[];
  /** What each file was: only that is removed again, never a file a program put at its name. */
  was: Map<string, { size: number; mtimeMs: number }>;
  /** The name each file is written under until it is whole: random, told only to the copying program, which leaves it when it is ended half-way (w11285). */
  tmp: Map<string, string>;
}

/** Whether `p` is itself, no link to elsewhere. By its real path: on Windows lstat calls a junction a plain folder. */
function isPlain(p: string): boolean {
  const key = (s: string) => s.normalize('NFC').toLowerCase();
  return key(fs.realpathSync.native(p)) === key(path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p)));
}

/** For one folder's copy or removal: a busy computer took over 10 s to start the program for it, and a removal cut short leaves the copy. */
const STEP_MS = 120_000;

/** What `files` (paths in `dir`) are now, or why they cannot be copied. */
export function looseState(dir: string, files: string[]): LooseState | string {
  let bytes = 0;
  const marks: string[] = [];
  for (const f of [...files].sort()) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(dir, f));
      if (!st.isFile() || !isPlain(path.join(dir, f))) return `${f} is a link or no plain file`;
    } catch (e) {
      return `${f} could not be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
    }
    bytes += st.size;
    marks.push(`${f}\0${st.size}\0${st.mtimeMs}`);
  }
  if (bytes > LOOSE_BYTES_MAX) return `${Math.round(bytes / 1e6)} MB, more than ${LOOSE_BYTES_MAX / 1e6}`;
  return { files, bytes, mark: marks.join('\n') };
}

/**
 * Copy the files into a new folder `name` in the temp folder `temp` (made when it is gone). Throws, and leaves no copy, when one
 * cannot be copied whole. The worker's programs can write in `temp`, so a link swapped in there while the copy runs must not lead
 * the daemon's writes elsewhere: every folder is made and written by pinnedOps, which holds the folder it checked.
 */
export async function copyLoose(dir: string, state: LooseState, temp: string, name: string, pinned = pinnedOps): Promise<LooseCopy> {
  // A folder of this number went before: its files stay. A dangling link counts as there.
  if (fs.lstatSync(path.join(temp, name), { throwIfNoEntry: false })) name = `${name}-${Date.now()}`;
  const to = path.join(temp, name);
  const real = fs.realpathSync.native(dir);
  const at = new Map<string, PinnedCopy[]>();
  const was: LooseCopy['was'] = new Map();
  const tmp: LooseCopy['tmp'] = new Map();
  for (const f of state.files) {
    const st = fs.lstatSync(path.join(dir, f));
    const ops = at.get(path.dirname(f)) ?? [];
    tmp.set(f, `.${randomBytes(12).toString('hex')}.tmp`);
    ops.push({ op: 'copy', tmp: tmp.get(f)!, name: path.basename(f), from: path.join(real, f), size: st.size, mtimeMs: st.mtimeMs });
    at.set(path.dirname(f), ops);
    was.set(f, { size: st.size, mtimeMs: st.mtimeMs });
  }
  const copy = { dir: to, root: path.dirname(temp), files: state.files, was, tmp };
  try {
    for (const [d, ops] of at) await pinned(copy.root, path.join(to, d), { make: true, timeoutMs: STEP_MS }, ops);
    return copy;
  } catch (e) {
    await dropCopy(copy);
    throw e;
  }
}

/**
 * Remove a copy that is not needed: its files by name, what a copy cut short wrote of one, and the folders they leave empty, never
 * through a link put there. A copy whose daemon ended before this stays, as its worker's temp folder does until its request closes:
 * `from-agentN` may as well be one an earlier delete left for the worker, and nothing on disk tells the two apart.
 */
export async function dropCopy(copy: LooseCopy): Promise<void> {
  const folders = new Map<string, PinnedOp[]>();
  const opsOf = (d: string) => folders.get(d) ?? folders.set(d, []).get(d)!;
  for (const f of copy.files) {
    opsOf(path.dirname(f)).push({ op: 'remove', name: path.basename(f), only: copy.was.get(f) }, { op: 'remove', name: copy.tmp.get(f)!, atMost: copy.was.get(f)!.size });
    for (let d = path.dirname(f); d !== '.'; d = path.dirname(d)) opsOf(path.dirname(d));
  }
  const depth = (d: string) => (d === '.' ? 0 : d.split(path.sep).length);
  // The deepest first: each is empty, and removed from the one above it, once its own files went.
  for (const d of [...folders.keys()].sort((a, b) => depth(b) - depth(a))) {
    await pinnedOps(copy.root, path.join(copy.dir, d), { timeoutMs: STEP_MS }, folders.get(d)!).catch(() => undefined);
    if (d !== '.') opsOf(path.dirname(d)).push({ op: 'rmdir', name: path.basename(d) });
  }
  await pinnedOps(copy.root, path.dirname(copy.dir), { timeoutMs: STEP_MS }, [{ op: 'rmdir', name: path.basename(copy.dir) }]).catch(() => undefined);
}

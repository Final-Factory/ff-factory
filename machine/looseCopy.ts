import fs from 'node:fs';
import path from 'node:path';
import { removeTree } from '../server/proc.ts';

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
}

/** Whether `p` is itself, no link to elsewhere. By its real path: on Windows lstat calls a junction a plain folder. */
function isPlain(p: string): boolean {
  const key = (s: string) => s.normalize('NFC').toLowerCase();
  return key(fs.realpathSync.native(p)) === key(path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p)));
}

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

/** Copy the files into a new folder `name` in the temp folder `temp` (made when it is gone). Throws, and leaves no copy, when one cannot be copied whole. */
export async function copyLoose(dir: string, state: LooseState, temp: string, name: string): Promise<LooseCopy> {
  if (!fs.existsSync(temp)) fs.mkdirSync(temp);
  // Its worker could write there: a link must not lead the daemon's copy elsewhere.
  if (!fs.lstatSync(temp).isDirectory() || !isPlain(temp)) throw new Error(`${temp} is no plain folder`);
  let to = path.join(temp, name);
  // A folder of this number went before: its files stay. A dangling link counts as there.
  if (fs.lstatSync(to, { throwIfNoEntry: false })) to = `${to}-${Date.now()}`;
  fs.mkdirSync(to);
  try {
    for (const f of state.files) {
      const from = path.join(dir, f);
      const at = path.join(to, f);
      const st = await fs.promises.lstat(from);
      if (!st.isFile()) throw new Error(`${f} is a link or no plain file`);
      await fs.promises.mkdir(path.dirname(at), { recursive: true });
      await fs.promises.copyFile(from, at, fs.constants.COPYFILE_EXCL);
      await fs.promises.utimes(at, st.atime, st.mtime);
      if ((await fs.promises.lstat(at)).size !== st.size) throw new Error(`${f} was not copied whole`);
    }
    return { dir: to };
  } catch (e) {
    await removeTree(to).catch(() => undefined);
    throw e;
  }
}

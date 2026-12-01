import fs from 'node:fs';
import { isLink, removeLink } from '../server/fsLink.ts';

/**
 * w5616 (review P3 on ff-factory #1807): make slot-owned folder `p`, a real one. `mkdirSync(p, { recursive: true })` (and
 * `[[ -d ]]`) pass for a symlink or junction to a folder, and a worker can write the shared top folder that holds `p`, so
 * it could plant `<top>/<another sandbox>` as a link into that sandbox's folder (or anywhere the daemon writes) before the
 * daemon makes it. Whatever sits at `p` that is not a real folder is taken away first: a link is removed itself (never
 * followed: fsLink.ts removeLink), a file is deleted. A real folder and what is in it stay. May throw (EACCES, a folder
 * that cannot be removed): the caller decides whether that stops it.
 */
export function ensureOwnDir(p: string): void {
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  // isLink also answers for a junction lstat calls a folder or cannot read (Windows, fsLink.ts).
  if (isLink(p)) removeLink(p);
  else if (st && !st.isDirectory()) fs.rmSync(p, { force: true });
  fs.mkdirSync(p, { recursive: true });
}

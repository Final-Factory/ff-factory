import fs from 'node:fs';
import path from 'node:path';

const MAX_FILE = 1024 * 1024;
const MAX_FILES = 200;

/**
 * w11545: a standing agent of a project that moved to its own portal starts in this daemon's agents folder, and its notes are
 * still in the main daemon's. Before its first run here, its plain files are copied over: nothing linked, nothing written
 * over, and the old folder is left as it is. An agent that has run here (its folder exists) is never copied to again. The names
 * of what was copied, and of what was left (too large, or not a plain file).
 */
export function bringMovedNotes(cwd: string, appDir: string, parentAppDir: string | undefined): { copied: string[]; left: string[] } | undefined {
  if (!parentAppDir) return undefined;
  const to = path.resolve(cwd);
  if (path.dirname(to) !== path.resolve(appDir, 'agents')) return undefined;
  const from = path.join(path.resolve(parentAppDir), 'agents', path.basename(to));
  if (from === to || fs.existsSync(to)) return undefined;
  let entries: fs.Dirent[];
  try {
    if (!fs.lstatSync(from).isDirectory()) return undefined;
    entries = fs.readdirSync(from, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  // Made beside it and renamed: a copy cut short is no folder, so the next run copies again.
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const half = fs.mkdtempSync(`${to}.moving-`);
  const copied: string[] = [];
  const left: string[] = [];
  try {
    for (const d of entries) {
      const f = path.join(from, d.name);
      if (!d.isFile() || copied.length >= MAX_FILES || fs.lstatSync(f).size > MAX_FILE) {
        left.push(d.name);
        continue;
      }
      fs.copyFileSync(f, path.join(half, d.name), fs.constants.COPYFILE_EXCL);
      copied.push(d.name);
    }
    fs.renameSync(half, to);
  } catch (e) {
    fs.rmSync(half, { recursive: true, force: true });
    throw e;
  }
  return { copied, left };
}

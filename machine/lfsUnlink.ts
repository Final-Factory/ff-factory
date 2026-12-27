/**
 * w8365: a slot repo's LFS objects as files of their own, never second names of the main clone's.
 *
 * A slot repo (machine/slotRepo.ts) borrows the main clone's objects through objects/info/alternates, and git-lfs then takes
 * `<alternate>/../lfs/objects` as a reference store: an object the slot lacks is HARD-LINKED from there into the slot's
 * `.git/lfs/objects` (git-lfs lfs/util.go LinkOrCopy: os.Link, a copy only when the link fails; no setting turns it off).
 * When the daemon's own git runs the checkout (provision's reset, a switch), the link succeeds, and the main clone's
 * object gets a second name in the sandbox, a folder its worker may write. Measured on lothdesktop for w8365: 680 objects
 * of the main clone had names in slot1 and slot4, each carrying the Medium label inside the slot's Low folder. On Windows a
 * Low worker may move such a name to one a Medium process writes by name (server/w8365LinkMove.test.ts: over the compile
 * cache's CACHEDIR.TAG), and that write lands in the main clone's object; on macOS and Linux the fence cannot tell the name
 * from the file at all.
 *
 * So after the daemon's git has run in a slot, each object there with more than one name is replaced by a copy of its own
 * (a clone on ReFS, APFS, Btrfs and XFS, which takes no space). The copy is made in a folder of the daemon's own (its temp
 * folder, `<root>/tmp-daemon`, on the install's volume and closed to workers, w6000), its SHA-256 must equal the object's id
 * (its file name), and only then is it renamed over the link. So a worker that swaps the name for a symbolic link to a file
 * it may not read never sees a copy of that file: the copy is out of its reach while it is checked, and no other file hashes
 * to the id (w8387's review, point 2). Every folder on the way is checked to be a real folder, not a link or junction,
 * before it is read and again just before the rename (point 3), so a folder swapped for a junction does not lead the walk,
 * or the rename, into the main clone's store. The main clone's object keeps its name.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startCheck } from '../server/startChecks.ts';

const OID = /^[0-9a-f]{64}$/;

export type LfsUnlink = { linked: number; replaced: number; skipped: string[] };

async function sha256(file: string, signal?: AbortSignal): Promise<string> {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** Each folder from `base` down to `dir` is a real folder (not a symbolic link or a junction: lstat says link for both). */
function realFolders(base: string, dir: string): boolean {
  const rel = path.relative(base, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let p = base;
  for (const part of ['', ...rel.split(path.sep).filter(Boolean)]) {
    p = part ? path.join(p, part) : p;
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export type RealFolderEntry = { name: string; dir: boolean; file: boolean };

/**
 * What `dir` holds, read right after each folder from `base` down to it was checked: 'linked' when one is not a real folder,
 * 'unread' when it cannot be listed. unlinkLfsObjects runs it on a thread (w11127: the walk's lstats held BEAST's event loop
 * for about 10 s of its first 200).
 */
export function listRealFolder(base: string, dir: string): RealFolderEntry[] | 'linked' | 'unread' {
  if (!realFolders(base, dir)) return 'linked';
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory(), file: e.isFile() }));
  } catch {
    return 'unread';
  }
}

/** Renames `tmp` over `file` right after its folders were checked; false when one is no longer a real folder. */
export function renameInRealFolder(base: string, tmp: string, file: string): boolean {
  if (!realFolders(base, path.dirname(file))) return false;
  fs.renameSync(tmp, file);
  return true;
}

/**
 * Replace every object in `<dir>/.git/lfs/objects` that has more than one name with a copy of its own. Only a slot repo's
 * own `.git` folder is looked in (a worktree's LFS store is the main clone's own). `scratch`: a folder no worker can read
 * or write, on the same volume (default: the daemon's temp folder). Never throws; what it left is in `skipped`.
 */
export async function unlinkLfsObjects(dir: string, signal?: AbortSignal, scratch: string = os.tmpdir()): Promise<LfsUnlink> {
  const out: LfsUnlink = { linked: 0, replaced: 0, skipped: [] };
  const root = path.join(dir, '.git', 'lfs', 'objects');
  let work: string | undefined;
  try {
    const dirs = [root];
    while (dirs.length) {
      if (signal?.aborted) {
        out.skipped.push('stopped');
        return out;
      }
      const d = dirs.pop()!;
      const ents = await startCheck('lfs', 'listRealFolder', dir, d).catch((e: Error) => e);
      if (ents === 'linked' && d === root) return out;
      if (ents === 'linked' || ents instanceof Error) {
        out.skipped.push(`${path.relative(root, d)}: ${ents === 'linked' ? 'not a real folder' : ents.message.slice(0, 160)}`);
        continue;
      }
      if (ents === 'unread') continue;
      for (const e of ents) {
        const p = path.join(d, e.name);
        if (e.dir) {
          dirs.push(p);
          continue;
        }
        if (!e.file || !OID.test(e.name)) continue;
        const st = await fs.promises.lstat(p, { bigint: true }).catch(() => undefined);
        if (!st?.isFile() || st.nlink < 2n) continue;
        out.linked++;
        if (!work) {
          try {
            work = fs.mkdtempSync(path.join(scratch, 'lfs-unlink-'));
            if (fs.statSync(work, { bigint: true }).dev !== st.dev) {
              out.skipped.push(`the scratch folder ${scratch} is not on the sandbox's volume`);
              return out;
            }
          } catch (err) {
            out.skipped.push(`no scratch folder: ${(err as Error).message.slice(0, 120)}`);
            return out;
          }
        }
        const why = await ownCopy(dir, p, e.name, work, signal);
        if (why) out.skipped.push(`${e.name}: ${why}`);
        else out.replaced++;
      }
    }
    return out;
  } finally {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  }
}

/** One object: copy into `work`, check, rename over. Undefined when done, else why not (the copy is removed). */
async function ownCopy(base: string, file: string, oid: string, work: string, signal?: AbortSignal): Promise<string | undefined> {
  const tmp = path.join(work, oid);
  try {
    await fs.promises.copyFile(file, tmp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    const st = await fs.promises.lstat(tmp, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n) return 'the copy is not a file of one name';
    if ((await sha256(tmp, signal)) !== oid) return 'the content is not its id';
    if (!(await startCheck('lfs', 'renameInRealFolder', base, tmp, file))) return 'its folder is no longer a real folder';
    return undefined;
  } catch (e) {
    return (e as Error).message.slice(0, 160);
  } finally {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
  }
}

/** A line for the daemon's log. */
export function lfsUnlinkWords(r: LfsUnlink): string {
  if (!r.linked) return r.skipped.length ? `LFS link sweep: ${r.skipped.slice(0, 3).join('; ')}` : 'no LFS object shares its file with another name';
  const s = r.skipped.length ? `; ${r.skipped.length} left (${r.skipped.slice(0, 3).join('; ')})` : '';
  return `${r.replaced} of ${r.linked} LFS object(s) that shared their file with the main clone now have their own copy (w8365)${s}`;
}

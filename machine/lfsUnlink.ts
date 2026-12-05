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
 * (a clone on ReFS, APFS, Btrfs and XFS, which takes no space): the copy goes to a temporary name in the same folder, its
 * SHA-256 must equal the object's id (its file name), and it is then renamed over the link. The check on the content is
 * what makes the copy safe to put in the worker's folder: a worker that swapped the name for a symbolic link to a file it
 * may not read gets no copy of that file, since no other file hashes to the id. The main clone's object keeps its name.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const OID = /^[0-9a-f]{64}$/;

export type LfsUnlink = { linked: number; replaced: number; skipped: string[] };

async function sha256(file: string, signal?: AbortSignal): Promise<string> {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) h.update(chunk as Buffer);
  return h.digest('hex');
}

/**
 * Replace every object in `<dir>/.git/lfs/objects` that has more than one name with a copy of its own. Only a slot repo's
 * own `.git` folder is looked in (a worktree's LFS store is the main clone's own). Never throws; what it left is in
 * `skipped`, and a later run tries again.
 */
export async function unlinkLfsObjects(dir: string, signal?: AbortSignal): Promise<LfsUnlink> {
  const out: LfsUnlink = { linked: 0, replaced: 0, skipped: [] };
  const root = path.join(dir, '.git', 'lfs', 'objects');
  try {
    if (!fs.lstatSync(path.join(dir, '.git')).isDirectory() || !fs.lstatSync(root).isDirectory()) return out;
  } catch {
    return out;
  }
  const dirs = [root];
  while (dirs.length) {
    if (signal?.aborted) {
      out.skipped.push('stopped');
      return out;
    }
    const d = dirs.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        dirs.push(p);
        continue;
      }
      if (!e.isFile() || !OID.test(e.name)) continue;
      const st = await fs.promises.lstat(p, { bigint: true }).catch(() => undefined);
      if (!st?.isFile() || st.nlink < 2n) continue;
      out.linked++;
      const why = await ownCopy(p, e.name, signal);
      if (why) out.skipped.push(`${e.name}: ${why}`);
      else out.replaced++;
    }
  }
  return out;
}

/** One object: copy, check, rename over. Undefined when done, else why not (the temporary copy is removed). */
async function ownCopy(file: string, oid: string, signal?: AbortSignal): Promise<string | undefined> {
  const tmp = path.join(path.dirname(file), `.${oid.slice(0, 12)}.w8365-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fs.promises.copyFile(file, tmp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    const st = await fs.promises.lstat(tmp, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n) return 'the copy is not a file of one name';
    if ((await sha256(tmp, signal)) !== oid) return 'the content is not its id';
    await fs.promises.rename(tmp, file);
    return undefined;
  } catch (e) {
    return (e as Error).message.slice(0, 160);
  } finally {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
  }
}

/** A line for the daemon's log. */
export function lfsUnlinkWords(r: LfsUnlink): string {
  if (!r.linked) return 'no LFS object shares its file with another name';
  const s = r.skipped.length ? `; ${r.skipped.length} left (${r.skipped.slice(0, 3).join('; ')})` : '';
  return `${r.replaced} of ${r.linked} LFS object(s) that shared their file with the main clone now have their own copy (w8365)${s}`;
}

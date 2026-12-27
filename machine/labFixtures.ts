// The nightly lab's fixtures on this computer (w3939, server/labFixtures.ts): the players' saves in
// `<worker root>/nightly-history/fixtures`, which the portal copies into its attachment store so a worker on another
// computer gets them. Serving is read-only: nothing is renamed, replaced or deleted in that folder, only regular files
// directly in it are served, and a folder on drive C: is never touched (the rule: a worker install never uses C:).
// The one write (w5616, installFixture): a fixture a worker of this computer fetched with fetch_lab_fixture is added under
// the name its scenario gives, never over a file already there.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { sendChunks } from './review.ts';
import { linkSame } from '../server/fsLink.ts';

export interface LabFixtureFile {
  name: string;
  size: number;
  sha256: string;
}

export const fixturesDir = (root: string) => path.join(root, 'nightly-history', 'fixtures');

/** A path on drive C: (Windows only), which no worker install reads or writes. */
export const onDriveC = (p: string, platform: string = process.platform): boolean => platform === 'win32' && /^c:/i.test(path.win32.resolve(p));

/**
 * The fixtures folder of a worker root, when this computer offers it: the folder exists and is not on C:. Async (w6486):
 * BEAST's daemon spent 55.8 s in the synchronous realpath here on 2026-11-27, with its event loop held. Its errors are
 * the synchronous version's: a missing folder offers nothing, any other stat or realpath error rejects.
 */
export async function offeredDir(root: string | undefined): Promise<string | undefined> {
  if (!root) return undefined;
  const dir = fixturesDir(root);
  if (onDriveC(dir)) return undefined;
  // as statSync's throwIfNoEntry: false: a missing folder is no folder; any other error throws
  const st = await fs.promises.stat(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  });
  if (!st?.isDirectory()) return undefined;
  // a junction or link from the install folder into C: is C: too (fs.promises.realpath is the native realpath)
  return onDriveC(await fs.promises.realpath(dir)) ? undefined : dir;
}

/** Hashes by (name, size, mtime), so a listing only reads a file that is new or changed. */
const hashed = new Map<string, string>();

export async function sha256Of(file: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(fs.createReadStream(file), async function* (src: AsyncIterable<Buffer>) {
    for await (const c of src) h.update(c);
  });
  return h.digest('hex');
}

/** The regular files directly in `dir` (no links, folders, dotfiles or sub-folders' files), each with its SHA-256, by name. The caller got `dir` from offeredDir. */
export async function listFixtures(dir: string): Promise<LabFixtureFile[]> {
  const out: LabFixtureFile[] = [];
  for (const name of (await fs.promises.readdir(dir)).sort()) {
    if (name.startsWith('.')) continue;
    const file = path.join(dir, name);
    const st = await fs.promises.lstat(file).catch(() => undefined);
    if (!st?.isFile() || st.size <= 0) continue;
    const key = `${file}\0${st.size}\0${st.mtimeMs}`;
    let sha256 = hashed.get(key);
    if (!sha256) {
      sha256 = await sha256Of(file);
      hashed.set(key, sha256);
    }
    out.push({ name, size: st.size, sha256 });
  }
  return out;
}

/** The fixtures whose SHA-256 is `sha256` (the same content may be filed under two names). */
export async function findFixtures(dir: string, sha256: string): Promise<LabFixtureFile[]> {
  const want = sha256.toLowerCase();
  return (await listFixtures(dir)).filter((f) => f.sha256 === want);
}

/**
 * Send the fixture with this SHA-256 over the upload the portal opened. The file is hashed again first: it may have changed
 * since it was listed, and the portal checks the same hash on arrival. Refuses a hash that no file of the folder has.
 * Returns the id of the attachment the portal made.
 */
export async function sendFixture(dir: string, sha256: string, upload: { portalUrl: string; token: string; uploadId: string; chunkBytes?: number }): Promise<string> {
  const [f] = await findFixtures(dir, sha256);
  if (!f) throw new Error(`no lab fixture with sha256 ${sha256.slice(0, 12)}… here`);
  const file = path.join(dir, f.name);
  const st = await fs.promises.lstat(file);
  if (!st.isFile() || st.size !== f.size || (await sha256Of(file)) !== f.sha256) throw new Error(`${f.name} changed while it was read; ask again`);
  const url = `${upload.portalUrl.replace(/\/+$/, '')}/machine/attachments/uploads/${encodeURIComponent(upload.uploadId)}`;
  const body = await sendChunks(url, upload.token, file, f.size, upload.chunkBytes, {}, (b) => !!b.attachment);
  return String((body.attachment as { id: string }).id);
}

/** A fixture's file name the daemon adds (installFixture): a plain name, no dot first, no path, at most 128 characters. */
export const FIXTURE_NAME = /^[A-Za-z0-9][A-Za-z0-9._()+ -]{0,127}$/;

export type InstallResult = { state: 'installed' | 'present'; file: string } | { state: 'skipped'; why: string };

const samePath = (a: string, b: string, platform: string) => (platform === 'win32' || platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * w5616: add the fixture a worker fetched (`src`, in its Inbox) to this computer's fixtures folder as `name`, so
 * scripts/nightly/ffnightly.py finds `lab:<name>` with no copy by the worker: under the per-slot fence only the night's
 * own slot writes `<root>/nightly-history` (slotFence.ts slotWriteSet). Never replaces: a file of that name with the same
 * SHA-256 is `present`, any other entry there (another file, a link, a folder) is `skipped` and left alone. Skipped too,
 * with the reason, when the folder is on drive C:, is a link or sits behind one (its real path is not
 * `<real root>/nightly-history/fixtures`), or the copy's SHA-256 is not `sha256`. The copy goes to a dot-named temp file
 * in the folder (listFixtures skips dotfiles), then a hard link gives it its name, which fails rather than replace a
 * file that came meanwhile; the temp name is removed either way.
 */
export async function installFixture(root: string | undefined, src: string, name: string, sha256: string, platform: string = process.platform): Promise<InstallResult> {
  if (!root) return { state: 'skipped', why: 'this computer has no worker root' };
  if (!FIXTURE_NAME.test(name)) return { state: 'skipped', why: `${JSON.stringify(name)} is no plain fixture file name` };
  const dir = fixturesDir(root);
  if (onDriveC(dir, platform)) return { state: 'skipped', why: 'the fixtures folder would be on drive C:' };
  const want = sha256.toLowerCase();
  const file = path.join(dir, name);
  try {
    // Each of the two folders made if missing, never through a link: a link there is skipped below, before anything is made.
    for (const d of [path.dirname(dir), dir]) {
      const st = await fs.promises.lstat(d).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return undefined;
        throw e;
      });
      if (!st) await fs.promises.mkdir(d);
      else if (st.isSymbolicLink() || !st.isDirectory()) return { state: 'skipped', why: `${d} is a link or no folder` };
    }
    const real = await fs.promises.realpath(dir);
    const expected = path.join(await fs.promises.realpath(root), 'nightly-history', 'fixtures');
    if (!samePath(real, expected, platform)) return { state: 'skipped', why: `${dir} is a link or behind one (it is ${real})` };
    const there = async (): Promise<InstallResult | undefined> => {
      const st = await fs.promises.lstat(file).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return undefined;
        throw e;
      });
      if (!st) return undefined;
      if (st.isFile() && (await sha256Of(file)) === want) return { state: 'present', file };
      return { state: 'skipped', why: `${file} holds something else; it is left as it is` };
    };
    const before = await there();
    if (before) return before;
    const tmp = path.join(dir, `.install-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.promises.copyFile(src, tmp, fs.constants.COPYFILE_EXCL);
      const made = await fs.promises.lstat(tmp, { bigint: true });
      if (!made.isFile() || (await sha256Of(tmp)) !== want) return { state: 'skipped', why: `the fetched file's SHA-256 is not ${want.slice(0, 12)}…` };
      try {
        // w8365: checked to be the file just copied, not one a link swapped in at the temp name leads to (macOS's link follows it)
        if (!linkSame(tmp, file, made)) return { state: 'skipped', why: `${tmp} was swapped while it was added` };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') return (await there()) ?? { state: 'skipped', why: `${file} came and went while it was added` };
        throw e;
      }
      return { state: 'installed', file };
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
  } catch (e) {
    return { state: 'skipped', why: (e as Error).message };
  }
}

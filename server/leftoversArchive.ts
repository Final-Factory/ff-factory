// w11650: keeps files of <root>/migrate/stage in the portal's data folder, packed, before the stage is removed
// (server/migrateLeftovers.ts). Only Node's own modules: deploy/vm/test/fff-migrate-leftovers.test.sh runs it as root.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { ownerOf } from './asOwner.ts';

export interface ArchiveFile {
  /** Under the stage, with forward slashes. */
  rel: string;
  bytes: number;
  mtimeMs: number;
}

/** What must stay free beside the copies. */
export const ARCHIVE_KEEP_FREE_BYTES = 1e9;
const { O_RDONLY, O_NOFOLLOW } = fs.constants;
const READ = O_RDONLY | (O_NOFOLLOW ?? 0);
const lstat = (f: string) => fs.lstatSync(f, { throwIfNoEntry: false });
/** Always one more .gz, so that a.log and a.log.gz do not meet. */
const packed = (dir: string, rel: string) => path.join(dir, 'files', `${rel}.gz`);

/** Flushes a folder; Windows opens none. */
function sync(dir: string) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, READ);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function plain(dir: string) {
  if (!lstat(dir)?.isDirectory()) throw new Error(`${dir} is not a plain folder`);
}

async function shaOf(fd: number, unpack: boolean): Promise<string> {
  const h = createHash('sha256');
  const into = new Writable({ write: (b: Buffer, _e, done) => (h.update(b), done()) });
  const from = fs.createReadStream('', { fd, highWaterMark: 1 << 20 }); // closes fd
  if (unpack) await pipeline(from, zlib.createGunzip(), into);
  else await pipeline(from, into);
  return h.digest('hex');
}

/** What `files` of `stage` take in an archive, packed the same way; writes nothing. */
export async function packedBytes(stage: string, files: ArchiveFile[]): Promise<number> {
  let n = 0;
  for (const f of files) {
    const count = new Writable({ write: (b: Buffer, _e, done) => ((n += b.length), done()) });
    await pipeline(fs.createReadStream(path.join(stage, f.rel), { highWaterMark: 1 << 20 }), zlib.createGzip(), count);
  }
  return n;
}

/**
 * Copies `files` of `stage` to <data>/archive/<name>/files/<rel>.gz as the data folder's owner, who alone may read them, and
 * then reads every one back, unpacked, and compares it with its original. Only its return says the originals may go. The folder
 * has its name only when it is whole; one that a stopped run finished is compared the same way, not written again.
 */
export async function archiveFiles(o: { data: string; stage: string; name: string; files: ArchiveFile[]; by: string; freeBytes?: () => number }): Promise<string> {
  const to = path.join(o.data, 'archive', o.name);
  const part = `${to}.partial`;
  const asOwner = ownerOf(o.data);
  const parent = path.dirname(to);
  asOwner(() => {
    if (!lstat(parent)) fs.mkdirSync(parent, { mode: 0o700 });
    plain(parent);
  });
  if (!asOwner(() => lstat(to))) {
    const free = o.freeBytes?.() ?? (({ bavail, bsize }) => bavail * bsize)(fs.statfsSync(o.data));
    const need = o.files.reduce((a, f) => a + f.bytes, 0) + ARCHIVE_KEEP_FREE_BYTES;
    if (free < need) throw new Error(`the copies need up to ${Math.ceil(need / 1e6)} MB free, and the disk has ${Math.floor(free / 1e6)}`);
    asOwner(() => {
      if (lstat(part)) {
        plain(part);
        fs.rmSync(part, { recursive: true });
      }
      fs.mkdirSync(path.join(part, 'files'), { recursive: true, mode: 0o700 });
    });
    const dirs = new Set([part]);
    const list: object[] = [];
    for (const f of o.files) {
      const dst = packed(part, f.rel);
      for (let d = path.dirname(dst); d !== part; d = path.dirname(d)) dirs.add(d);
      const from = fs.openSync(path.join(o.stage, f.rel), READ); // as root: the stage is root's
      const h = createHash('sha256');
      const fd = asOwner(() => {
        fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
        return fs.openSync(dst, 'wx', 0o600);
      });
      try {
        await pipeline(
          fs.createReadStream('', { fd: from, highWaterMark: 1 << 20 }),
          async function* (chunks: AsyncIterable<Buffer>) {
            for await (const b of chunks) {
              h.update(b);
              yield b;
            }
          },
          zlib.createGzip(),
          async (chunks: AsyncIterable<Buffer>) => {
            for await (const b of chunks) fs.writeFileSync(fd, b);
          },
        );
        fs.futimesSync(fd, new Date(), new Date(f.mtimeMs));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      list.push({ path: f.rel, bytes: f.bytes, modified: new Date(f.mtimeMs).toISOString(), sha256: h.digest('hex') });
    }
    asOwner(() => {
      const what = 'What only BEAST\'s copy of October 2026 (migrate/stage) had, or may have had, when it was removed (w11650, RUNBOOK.md "What the cut-over leaves"). Each is files/<path>.gz.';
      const fd = fs.openSync(path.join(part, 'archive.json'), 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify({ what, by: o.by, at: new Date().toISOString(), files: list }, null, 2)}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      for (const d of dirs) sync(d);
      fs.renameSync(part, to);
      sync(parent);
      sync(o.data);
    });
  }
  await verify(to, o.stage, o.files, asOwner);
  return to;
}

/** Throws unless `to` has exactly these files, each the same as its original in the stage. */
async function verify(to: string, stage: string, files: ArchiveFile[], asOwner: <T>(fn: () => T) => T) {
  const there = asOwner(() => {
    plain(to);
    plain(path.join(to, 'files'));
    if (!lstat(path.join(to, 'archive.json'))?.isFile()) throw new Error(`${to} has no archive.json`);
    return (fs.readdirSync(path.join(to, 'files'), { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => !e.isDirectory()).length;
  });
  if (there !== files.length) throw new Error(`${to} has ${there} files, not ${files.length}`);
  for (const f of files) {
    const original = await shaOf(fs.openSync(path.join(stage, f.rel), READ), false);
    let copy: string | undefined;
    try {
      copy = await shaOf(asOwner(() => fs.openSync(packed(to, f.rel), READ)), true);
    } catch {
      // missing or damaged: not the same
    }
    if (copy !== original) throw new Error(`the copy of ${f.rel} in ${to} is not the same file`);
  }
}

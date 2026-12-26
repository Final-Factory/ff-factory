import { createHash, type Hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { RESCUE_BEGUN, norm } from '../server/cleanup.ts';
import { type Borrowers, inside } from '../server/borrowers.ts';
import { SAVED_MARK, hasCleanSuffix, removeTree, renameAway, type Unlock } from '../server/renameAway.ts';
import { startCheck } from '../server/startChecks.ts';
import { REFUSED_MARK } from './closedCloneRescue.ts';
import { reason } from './pausedClones.ts';

/**
 * w11194: what is left of a closed worker's temp folder that never said its work was done (it crashed, was cancelled, or is from
 * before workers were told that the folder is erased). The rules before this one push the work of its clones to rescue branches and
 * delete the rest. What they cannot push stayed for good: on LothDesktop 28 folders, nearly all repositories of a few KB that a
 * test made, with no GitHub remote; elsewhere submodules, sparse checkouts, ignored files, a clone whose lender is gone.
 *
 * So the whole folder is saved as one archive on the same computer, `<root>/backups/closed-temp/<folder>-<time>.tar.gz`, and goes
 * after that. The archive takes every file as it is and asks git nothing, so no kind of repository is an exception. It is read back
 * and compared with what was read from the folder, and the folder is looked at again before and after its rename. Nothing deletes an
 * archive: unsaved work has no age limit. PACK_STORE_BYTES bounds them all; past it folders stay, and the log says so.
 * The way back: `tar -xzf <archive> -C <root>/tmp`, on Windows in Git Bash (Windows' own tar.exe refuses names beyond its code page).
 * Every OS.
 */
export type ClosedTempPackMode = 'off' | 'warn' | 'on';

/** daemon.json `closedTempPackMode`: "on" (unset) packs and removes, "warn" (or a value it does not know) only logs, "off" does neither. */
export function closedTempPackMode(v: unknown): ClosedTempPackMode {
  if (v === undefined) return 'on';
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s === 'on' || s === 'off' ? s : 'warn';
}

export function closedTempPackModeLine(v: unknown): string {
  return `clean-up: closed workers' temp folders packed and removed: rule ${closedTempPackMode(v)}${v === undefined ? ' (the default)' : ` (daemon.json closedTempPackMode ${JSON.stringify(v)})`} (w11194)`;
}

/** No file in it written for this long, or for the second while the disk is low: the push to rescue branches had its turn first. */
export const PACK_IDLE_MS = 48 * 3600_000;
export const PACK_IDLE_LOW_MS = 24 * 3600_000;
/** The largest folder packed, before compression (level 1: git objects are compressed already, and a pass is to be light). */
export const PACK_MAX_BYTES = 1024 * 1024 * 1024;
const PACK_MAX_ENTRIES = 200_000;
/** All archives together. */
export const PACK_STORE_BYTES = 5 * 1024 * 1024 * 1024;
/** Left free on the disk beside the archive. */
const FREE_MARGIN = 1024 * 1024 * 1024;

export const packStore = (root: string) => path.join(root, 'backups', 'closed-temp');
const PART = '.part';

interface Entry {
  /** Below the folder, with `/`; '' is the folder itself. */
  rel: string;
  kind: 'dir' | 'file' | 'link';
  size: number;
  mode: number;
  mtimeMs: number;
  link?: string;
  /** Changes with any write to it. */
  stamp: string;
}

export interface Listing {
  entries: Entry[];
  bytes: number;
  /** The last write to a file, but for the clean-up's own marks. */
  newest: number;
}

const OWN_MARKS = new Set([RESCUE_BEGUN, REFUSED_MARK, SAVED_MARK]);

/** A reason the folder stays, for the log; `shut`: something in it could not be read. */
class Stays extends Error {
  readonly shut: boolean;
  constructor(why: string, shut = false) {
    super(why);
    this.shut = shut;
  }
}

/** Every entry of the folder at `dir`, links not followed. Throws when one cannot be read or cannot be put in the archive as it is. */
export async function listAll(dir: string, max: { bytes: number; entries: number } = { bytes: PACK_MAX_BYTES, entries: PACK_MAX_ENTRIES }): Promise<Listing> {
  const out: Listing = { entries: [], bytes: 0, newest: 0 };
  const shut = (rel: string, e: unknown) => new Stays(`${rel || 'the folder'} in it could not be read (${reason(e)})`, true);
  const walk = async (rel: string): Promise<void> => {
    const p = path.join(dir, rel);
    const st = await fs.promises.lstat(p, { bigint: true }).catch((e) => Promise.reject(shut(rel, e)));
    const e: Entry = { rel, kind: 'file', size: 0, mode: Number(st.mode) & 0o777, mtimeMs: Number(st.mtimeMs), stamp: '' };
    if (st.isSymbolicLink()) {
      e.kind = 'link';
      e.stamp = e.link = await fs.promises.readlink(p).catch((x): never => {
        throw shut(rel, x);
      });
    } else if (st.isDirectory()) {
      // Its own times change with the clean-up's marks; what is in it is all listed.
      e.kind = 'dir';
    } else if (st.isFile()) {
      e.size = Number(st.size);
      e.stamp = `${st.ino} ${st.size} ${st.mtimeNs} ${st.ctimeNs}`;
      out.bytes += e.size;
      if (!OWN_MARKS.has(path.basename(rel))) out.newest = Math.max(out.newest, e.mtimeMs, Number(st.ctimeMs));
    } else return; // a socket, a pipe: there is nothing in it to save
    out.entries.push(e);
    if (out.entries.length > max.entries) throw new Stays(`it holds over ${max.entries} files and folders`);
    if (out.bytes > max.bytes) throw new Stays(`what is left in it is over ${Math.round(max.bytes / 1e6)} MB`);
    if (e.kind === 'file' && path.basename(rel) === '.git') await gitFile(dir, p);
    if (e.kind !== 'dir') return;
    const names = await fs.promises.readdir(p).catch((x) => Promise.reject(shut(rel, x)));
    for (const n of names.sort()) {
      // A name that is no UTF-8 is not read back as it is on disk.
      if (n.includes('\uFFFD')) throw new Stays(`a file name in it cannot be written to an archive (${rel}/${n})`);
      await walk(rel ? `${rel}/${n}` : n);
    }
  };
  await walk('');
  return out;
}

/** A worktree of a clone outside the folder: its commits may hang on that clone's record of it, which no archive of this folder holds. */
async function gitFile(dir: string, p: string): Promise<void> {
  const to = /^gitdir:\s*(.+?)\s*$/m.exec((await fs.promises.readFile(p, 'utf8').catch(() => '')).slice(0, 8192))?.[1];
  if (!to) return;
  const g = path.resolve(path.dirname(p), to);
  const real = (x: string) => fs.promises.realpath(x).catch(() => x);
  if (inside(g, dir) || inside(await real(g), await real(dir))) return;
  const there = await fs.promises.lstat(g).then(() => true, (e) => (e as NodeJS.ErrnoException).code !== 'ENOENT' && (e as NodeJS.ErrnoException).code !== 'ENOTDIR');
  if (there) throw new Stays(`it holds a worktree of a clone outside it (${p})`);
}

const sameListing = (a: Listing, b: Listing): boolean => a.entries.length === b.entries.length && a.entries.every((e, i) => e.rel === b.entries[i]!.rel && e.kind === b.entries[i]!.kind && e.stamp === b.entries[i]!.stamp);

const pad = (n: number) => (512 - (n % 512)) % 512;
const TYPE = { file: '0', link: '2', dir: '5' } as const;

function header(name: string, type: string, size: number, mode: number, mtimeMs: number, link = ''): Buffer {
  const h = Buffer.alloc(512, 0);
  const oct = (n: number, off: number, len: number) => h.write(`${Math.max(0, Math.floor(n)).toString(8).padStart(len - 1, '0')}\0`, off, len, 'latin1');
  h.write(name, 0, 100, 'utf8');
  oct(mode, 100, 8);
  oct(0, 108, 8);
  oct(0, 116, 8);
  oct(size, 124, 12);
  oct(mtimeMs / 1000, 136, 12);
  h.write('        ', 148, 8, 'latin1');
  h.write(type, 156, 1, 'latin1');
  h.write(link, 157, 100, 'utf8');
  h.write('ustar\x0000', 257, 8, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return h;
}

/** One `length key=value` record of a pax header; the length counts its own digits. */
function pax(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let n = body.length + 1;
  while (n !== body.length + String(n).length) n = body.length + String(n).length;
  return Buffer.concat([Buffer.from(String(n)), body]);
}

const plain = (s: string) => s.length <= 99 && /^[\x20-\x7e]*$/.test(s);

/** The archive's bytes. `sums` gets the hash of each file as it was read, by its place in the list. */
async function* tarOf(dir: string, top: string, l: Listing, sums: Map<number, string>): AsyncGenerator<Buffer> {
  for (const [i, e] of l.entries.entries()) {
    const name = nameOf(top, e);
    const more = [...(plain(name) ? [] : [pax('path', name)]), ...(plain(e.link ?? '') ? [] : [pax('linkpath', e.link!)])];
    if (more.length) {
      const body = Buffer.concat(more);
      yield header('pax', 'x', body.length, 0o644, e.mtimeMs);
      yield body;
      yield Buffer.alloc(pad(body.length), 0);
    }
    yield header(plain(name) ? name : `long-name-${i}`, TYPE[e.kind], e.size, e.mode, e.mtimeMs, plain(e.link ?? '') ? e.link : 'long-link');
    if (e.kind !== 'file') continue;
    const hash = createHash('sha256');
    let n = 0;
    const fh = await fs.promises.open(path.join(dir, e.rel), 'r');
    try {
      for (;;) {
        const { bytesRead, buffer } = await fh.read(Buffer.allocUnsafe(Math.min(1024 * 1024, e.size - n + 1)), 0);
        if (!bytesRead) break;
        n += bytesRead;
        if (n > e.size) break;
        const got = buffer.subarray(0, bytesRead);
        hash.update(got);
        yield got;
      }
    } finally {
      await fh.close();
    }
    if (n !== e.size) throw new Stays(`${e.rel} in it changed while it was packed`);
    sums.set(i, hash.digest('hex'));
    if (pad(n)) yield Buffer.alloc(pad(n), 0);
  }
  yield Buffer.alloc(1024, 0);
}

const nameOf = (top: string, e: Entry) => `${top}${e.rel ? `/${e.rel}` : ''}${e.kind === 'dir' ? '/' : ''}`;

/** Reads an archive written by tarOf back from the disk, and answers why it is not exactly the listing with those hashes, or undefined. */
export async function badArchive(file: string, top: string, l: Listing, sums: ReadonlyMap<number, string>): Promise<string | undefined> {
  let at = 0;
  let ended = false;
  let left = 0; // of the body under way
  let skip = 0;
  let hash: Hash | undefined;
  let paxBody: Buffer[] | undefined;
  let named: Map<string, string> | undefined;
  let head: Buffer = Buffer.alloc(0);
  let bad: string | undefined;
  const text = (h: Buffer, off: number, len: number) => h.toString('utf8', off, off + len).replace(/\0.*$/s, '');
  const num = (h: Buffer, off: number, len: number) => parseInt(text(h, off, len), 8);
  const endBody = () => {
    if (paxBody) {
      named = new Map();
      for (let b = Buffer.concat(paxBody); b.length; ) {
        const sp = b.indexOf(0x20);
        const n = Number(b.toString('latin1', 0, sp));
        if (sp < 1 || !(n > sp) || n > b.length) return void (bad ??= 'a long name in it is damaged');
        const rec = b.toString('utf8', sp + 1, n - 1);
        named.set(rec.slice(0, rec.indexOf('=')), rec.slice(rec.indexOf('=') + 1));
        b = b.subarray(n);
      }
      paxBody = undefined;
    } else if (hash) {
      if (hash.digest('hex') !== sums.get(at)) bad ??= `${l.entries[at]!.rel} differs in it`;
      hash = undefined;
      at++;
    }
  };
  const begin = (h: Buffer) => {
    if (!h.some((x) => x)) return void (ended = true);
    if (ended) return void (bad ??= 'something follows its end');
    let sum = 8 * 32;
    for (let i = 0; i < 512; i++) if (i < 148 || i >= 156) sum += h[i]!;
    if (num(h, 148, 8) !== sum) return void (bad ??= 'a header in it is damaged');
    const type = h.toString('latin1', 156, 157);
    const size = num(h, 124, 12);
    left = size;
    skip = pad(size);
    if (type === 'x') return void (paxBody = []);
    const e = l.entries[at];
    const name = named?.get('path') ?? text(h, 0, 100);
    const link = named?.get('linkpath') ?? text(h, 157, 100);
    named = undefined;
    if (!e || name !== nameOf(top, e) || type !== TYPE[e.kind] || size !== e.size || link !== (e.link ?? '')) return void (bad ??= `${e?.rel ?? 'an entry'} is not in it as it should be`);
    if (e.kind !== 'file') return void at++;
    hash = createHash('sha256');
    if (!size) endBody();
  };
  try {
    await pipeline(fs.createReadStream(file), zlib.createGunzip(), async (src: AsyncIterable<Buffer>) => {
      for await (let b of src) {
        while (b.length && !bad) {
          if (left) {
            const got = b.subarray(0, left);
            if (paxBody) paxBody.push(got);
            else hash?.update(got);
            left -= got.length;
            b = b.subarray(got.length);
            if (!left) endBody();
          } else if (skip) {
            const n = Math.min(skip, b.length);
            skip -= n;
            b = b.subarray(n);
          } else {
            const got = b.subarray(0, 512 - head.length);
            head = Buffer.concat([head, got]);
            b = b.subarray(got.length);
            if (head.length === 512) {
              const h = head;
              head = Buffer.alloc(0);
              begin(h);
            }
          }
        }
        if (bad) break;
      }
    });
  } catch (e) {
    return bad ?? `it could not be read back (${reason(e)})`;
  }
  return bad ?? (at === l.entries.length && ended && !left && !skip && !head.length ? undefined : 'it is cut short');
}

/** What was last said of each folder, when it had its turn, and when it is looked at again: a folder that stays is not walked on every pass. */
export type PackMemo = Map<string, { said?: string; at: number; later?: number }>;
const AGAIN_MS = 6 * 3600_000;

export interface PackDeps {
  root: string;
  tempRoots: string[];
  /** The temp folders of workers whose requests all closed, but for those that go without a question. */
  closed: string[];
  low: boolean;
  /** Whether that folder's worker is still closed: asked again right before the delete. */
  still: (session: string) => boolean;
  /** The first running process that names a folder; throws when the processes cannot be read. */
  user: (dir: string) => Promise<string | undefined>;
  /** Why the clean-up may never delete a folder (cleanup.ts neverDelete), or undefined. */
  guard: (dir: string) => string | undefined;
  borrowers: Borrowers;
  /** Opens the locked folders in it for reading (Windows); false when it opened none. */
  open?: (dir: string) => Promise<boolean>;
  unlock?: Unlock;
  log: (line: string) => void;
  /** Pack and remove; false only says what would go. */
  act: boolean;
  /** Kept until the daemon restarts. */
  seen?: PackMemo;
  now?: () => number;
  /** No folder but the pass's first is begun past this time. */
  until?: number;
  /** Tests. */
  max?: { bytes: number; entries: number };
  storeMax?: number;
  free?: (dir: string) => Promise<number>;
  /** Tests: called between the steps of one folder. */
  during?: (step: 'packed' | 'renamed', dir: string) => void | Promise<void>;
}

const freeOn = async (dir: string) => {
  const s = await fs.promises.statfs(dir);
  return s.bavail * s.bsize;
};

/** One pass. Answers the folders removed (or, without `act`, that would be tried), with the bytes that freed. Never throws. */
export async function packClosedTemp(d: PackDeps): Promise<{ dir: string; bytes: number; archive?: string }[]> {
  const now = d.now ?? Date.now;
  const seen: PackMemo = d.seen ?? new Map();
  const done: { dir: string; bytes: number; archive?: string }[] = [];
  const store = packStore(d.root);
  // A pass cut off in the middle of an archive: the folder is still there.
  if (d.act) for (const n of await fs.promises.readdir(store).catch(() => [])) if (n.endsWith(PART)) await fs.promises.rm(path.join(store, n), { force: true }).catch(() => {});
  const dirs = await startCheck('sweep', 'workerFolders', d.closed, d.tempRoots, d.root);
  dirs.sort((a, b) => (seen.get(norm(a))?.at ?? 0) - (seen.get(norm(b))?.at ?? 0));
  let begun = 0;
  for (const dir of dirs) {
    if (begun && d.until !== undefined && now() > d.until) break;
    if (hasCleanSuffix(dir) || !d.still(dir)) continue;
    const memo = seen.get(norm(dir));
    if (!d.low && memo?.later && now() < memo.later) continue;
    begun++;
    const said = await packOne(d, dir, now, done).catch((e) => (e instanceof Stays ? e.message : reason(e)));
    seen.set(norm(dir), { said: typeof said === 'string' ? said : '', at: now(), later: typeof said === 'number' ? said : now() + AGAIN_MS });
    if (typeof said === 'string' && said && said !== memo?.said) d.log(`the closed worker's temp folder ${dir} stays: ${said}`);
  }
  return done;
}

/** Answers why the folder stays; '' when it went; when it is only not due yet, the time it is. */
async function packOne(d: PackDeps, dir: string, now: () => number, done: { dir: string; bytes: number; archive?: string }[]): Promise<string | number> {
  const no = d.guard(dir);
  if (no) return no;
  if (!(await startCheck('sweep', 'trulyWithin', dir, d.root))) return 'a link is on its way';
  let l: Listing;
  try {
    l = await listAll(dir, d.max);
  } catch (e) {
    if (!(e instanceof Stays && e.shut) || !d.act || !(await d.open?.(dir))) throw e;
    l = await listAll(dir, d.max);
  }
  const due = l.newest + (d.low ? PACK_IDLE_LOW_MS : PACK_IDLE_MS);
  if (now() < due) return due;
  const user0 = await d.user(dir);
  if (user0) return `a running process names it (${user0.slice(0, 160)})`;
  const lent0 = await d.borrowers.of(dir);
  if (lent0) return lent0.why;
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
  const what = `the closed worker's temp folder ${dir} (${l.entries.length} files and folders, ${mb(l.bytes)})`;
  if (!d.act) {
    d.log(`would pack and remove ${what}`);
    done.push({ dir, bytes: l.bytes });
    return '';
  }
  const store = packStore(d.root);
  await fs.promises.mkdir(store, { recursive: true, mode: 0o700 });
  if (!(await startCheck('sweep', 'trulyWithin', store, d.root))) return `the folder for the archives is behind a link (${store})`;
  // The most the archive can be: what does not compress, and the headers.
  const most = l.bytes + l.entries.length * 2048;
  let kept = 0;
  for (const n of await fs.promises.readdir(store)) kept += (await fs.promises.lstat(path.join(store, n))).size;
  if (kept + most > (d.storeMax ?? PACK_STORE_BYTES)) return `the archives of such folders reached their limit (${mb(kept)} in ${store})`;
  if ((await (d.free ?? freeOn)(store)) < most + FREE_MARGIN) return 'the disk has too little free space for its archive';

  const top = path.basename(dir);
  const archive = path.join(store, `${top}-${new Date(now()).toISOString().replace(/[-:]|\.\d+/g, '')}.tar.gz`);
  if (fs.existsSync(archive)) return `its archive is there already (${archive})`;
  const part = `${archive}${PART}`;
  const drop = (p: string) => fs.promises.rm(p, { force: true }).catch(() => {});
  let gone = false;
  try {
    const sums = new Map<number, string>();
    // Its owner's alone: what is packed may hold a secret.
    await pipeline(Readable.from(tarOf(dir, top, l, sums)), zlib.createGzip({ level: 1 }), fs.createWriteStream(part, { flags: 'wx', mode: 0o600, flush: true }));
    const bad = await badArchive(part, top, l, sums);
    if (bad) return `its archive is not whole: ${bad}`;
    const size = (await fs.promises.lstat(part)).size;
    await fs.promises.rename(part, archive);
    await d.during?.('packed', dir);

    const lent = await d.borrowers.of(dir);
    if (lent) return lent.why;
    if (!sameListing(l, await listAll(dir, d.max))) return 'it was written to while it was packed';
    const user = await d.user(dir);
    if (user) return `a running process names it (${user.slice(0, 160)})`;
    if (!d.still(dir)) return 'its worker was resumed';
    const doomed = await renameAway(dir, now(), d.unlock);
    if (doomed === dir) return 'it could not be renamed';
    d.borrowers.moved(dir, doomed);
    let back: string | undefined;
    try {
      await d.during?.('renamed', doomed);
      // Under this name nothing finds it any more, so what is there now is all there will be.
      back = (await d.borrowers.of(doomed, dir))?.why ?? (sameListing(l, await listAll(doomed, d.max)) ? undefined : 'it was written to while it was packed') ?? (d.still(dir) ? undefined : 'its worker was resumed');
    } catch (e) {
      back = reason(e);
    }
    if (back) {
      if (await fs.promises.lstat(dir).catch(() => undefined)) {
        gone = true; // the archive is kept with it
        return `${back}; something took its name meanwhile, so it stays as ${doomed}`;
      }
      try {
        await fs.promises.rename(doomed, dir);
        d.borrowers.moved(doomed, dir);
      } catch (e) {
        gone = true;
        return `${back}; it could not be given its own name back (${reason(e)}) and stays as ${doomed}`;
      }
      return back;
    }
    gone = true;
    d.log(`removing ${what}; all of it is in ${archive} (${mb(size)}), checked, with no age limit; "tar -xzf" there brings it back (on Windows in Git Bash)`);
    done.push({ dir, bytes: Math.max(0, l.bytes - size), archive });
    await removeTree(doomed, process.platform, d.unlock);
    return '';
  } finally {
    await drop(part);
    if (!gone) await drop(archive);
  }
}

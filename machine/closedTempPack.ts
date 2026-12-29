import { createHash, type Hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { RESCUE_BEGUN, norm, putBackInto } from '../server/cleanup.ts';
import { type Borrowers, inside, lenders } from '../server/borrowers.ts';
import { DAEMON_TMP_CHILD } from '../server/claudeHome.ts';
import { clearDeadMounts } from '../server/deadMounts.ts';
import { readPlain } from '../server/fenceGuard.ts';
import { isLinkAsync, linkTargetAsync } from '../server/fsLink.ts';
import { journaled } from '../server/cleanupJournal.ts';
import { PACK_MARK, SAVED_MARK, hasCleanSuffix, removeTree, renameAway, type Unlock, withoutCleanSuffix } from '../server/renameAway.ts';
import { startCheck } from '../server/startChecks.ts';
import type { ClosedPacks } from '../shared/types.ts';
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
 * From right before the rename until that last look PACK_MARK is in the folder: a pass cut off between them leaves a folder that no rule
 * deletes on its name; the next pass gives it its own name back (cleanup.ts runCleanup).
 * The way back: `tar -xzf <archive> -C <folder it was in>`, on Windows in Git Bash (Windows' own tar.exe refuses names beyond its code
 * page) with the archive's path as `/f/...`, since tar takes `F:` for another computer. Not in the archive: owners, hard links as such
 * (each name is a file of its own), and on Windows extra streams (such as the "from the internet" note of a download). Every OS.
 *
 * w11687: so do the folders kept when their worker was removed from the portal (machine/removedWorkers.ts says which), and on Windows
 * those at Git Bash's spelling of the temp root: no other rule ever takes them. The same waits, limits and looks hold.
 *
 * w11707: what is past a limit stays for good, so each pass tells `found` those folders, their size and how full the store is
 * (server/closedPacks.ts: the clean-up listing, and one notice to the operators).
 *
 * w11561: on a computer whose runs are fenced, a run can swap a file here for a link while it is read, and one run is not to see
 * another's work. The daemon then calls this inside readFenced() (server/fenceGuard.ts): the folder is read with a run's rights
 * and its bytes come back through a pipe, and the archives are in closedPackStore(root), which no run can read.
 */
export type ClosedTempPackMode = 'off' | 'warn' | 'on';

/**
 * daemon.json `closedTempPackMode`: "on" (unset) packs and removes, "warn" (or a value it does not know) only logs, "off" does neither.
 */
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
export const PACK_MAX_ENTRIES = 200_000;
/** All archives together. */
export const PACK_STORE_BYTES = 5 * 1024 * 1024 * 1024;
/** Left free on the disk beside the archive. */
const FREE_MARGIN = 1024 * 1024 * 1024;

export const packStore = (root: string) => path.join(root, 'backups', 'closed-temp');
/** Where a computer whose runs are fenced keeps them: no run can read this folder of the daemon's (w11561). */
export const closedPackStore = (root: string) => path.join(root, DAEMON_TMP_CHILD, 'closed-temp');
const PART = '.part';
const PART_NAME = /^ffa-[\w.-]*\.tar\.gz\.part$/i;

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

const WIN = process.platform === 'win32';
const gone = (e: unknown) => /^(?:ENOENT|ENOTDIR)$/.test((e as NodeJS.ErrnoException).code ?? '');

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
  /** w11707: it is past what one archive may hold. */
  readonly over: boolean;
  constructor(why: string, shut = false, over = false) {
    super(why);
    this.shut = shut;
    this.over = over;
  }
}

/**
 * Every entry of the folder at `dir`, links not followed. Throws when one cannot be read or cannot be put in the archive as it is.
 * A time after `now` is no write that happened: it would keep the folder for good.
 */
export async function listAll(dir: string, max: { bytes: number; entries: number } = { bytes: PACK_MAX_BYTES, entries: PACK_MAX_ENTRIES }, now = Date.now()): Promise<Listing> {
  const out: Listing = { entries: [], bytes: 0, newest: 0 };
  const shut = (rel: string, e: unknown) => new Stays(`${rel || 'the folder'} in it could not be read (${reason(e)})`, true);
  const add = (e: Entry) => {
    out.entries.push(e);
    if (out.entries.length > max.entries) throw new Stays(`it holds over ${max.entries} files and folders`, false, true);
    if (out.bytes > max.bytes) throw new Stays(`what is left in it is over ${Math.round(max.bytes / 1e6)} MB`, false, true);
  };
  const walk = async (rel: string, listedLink: boolean): Promise<void> => {
    const p = path.join(dir, rel);
    const st = await fs.promises.lstat(p, { bigint: true }).catch((e) => {
      // A junction whose target is gone is no entry to lstat on a Dev Drive, only to its folder's list (fsLink.ts).
      if (WIN && listedLink && gone(e)) return undefined;
      throw shut(rel, e);
    });
    if (!st) return add({ rel, kind: 'link', size: 0, mode: 0o777, mtimeMs: 0, link: LOST_TARGET, stamp: LOST_TARGET });
    const e: Entry = { rel, kind: 'file', size: 0, mode: Number(st.mode) & 0o777, mtimeMs: Number(st.mtimeMs), stamp: '' };
    // Windows: lstat calls some junctions a plain folder, and what they lead to is not the worker's.
    if (st.isSymbolicLink() || (WIN && rel && st.isDirectory() && (await isLinkAsync(p)))) {
      e.kind = 'link';
      try {
        e.stamp = e.link = await linkTargetAsync(p);
      } catch (x) {
        throw shut(rel, x);
      }
      if (e.link.includes('\uFFFD')) throw new Stays(`where a link in it leads cannot be written to an archive (${rel})`);
    } else if (st.isDirectory()) {
      // Its own times change with the clean-up's marks; what is in it is all listed.
      e.kind = 'dir';
      // Windows has no right to enter a folder in a mode; one unpacked elsewhere without it could not be opened.
      if (WIN) e.mode |= 0o111;
    } else if (st.isFile()) {
      e.size = Number(st.size);
      e.stamp = `${st.ino} ${st.size} ${st.mtimeNs} ${st.ctimeNs}`;
      out.bytes += e.size;
      if (!OWN_MARKS.has(path.basename(rel))) for (const at of [e.mtimeMs, Number(st.ctimeMs)]) if (at <= now) out.newest = Math.max(out.newest, at);
    } else return; // a socket, a pipe: there is nothing in it to save
    add(e);
    if (e.kind === 'file' && path.basename(rel) === '.git') await gitFile(dir, p);
    if (e.kind !== 'dir') return;
    const names = await fs.promises.readdir(p, { withFileTypes: true }).catch((x) => Promise.reject(shut(rel, x)));
    for (const n of names.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!rel && n.name === PACK_MARK) {
        if (await ourMark(path.join(p, n.name))) continue;
        throw new Stays(`a file of its own has the name of the clean-up's mark (${PACK_MARK})`);
      }
      // A name that is no UTF-8 is not read back as it is on disk.
      if (n.name.includes('\uFFFD')) throw new Stays(`a file name in it cannot be written to an archive (${rel}/${n.name})`);
      await walk(rel ? `${rel}/${n.name}` : n.name, n.isSymbolicLink());
    }
  };
  await walk('', false);
  return out;
}
const LOST_TARGET = 'target-that-is-gone';

const MARK_TEXT = 'FF Factory clean-up (w11194): ';
/** Whether the mark is one this rule wrote: a file of the worker's with that name is work like any other, and a second name of a file elsewhere is not ours to write to. */
async function ourMark(p: string): Promise<boolean> {
  const st = await fs.promises.lstat(p).catch(() => undefined);
  // An empty one was cut off as it was written; it holds nothing.
  return !!st?.isFile() && st.nlink === 1 && st.size < 4096 && (!st.size || (await fs.promises.readFile(p, 'utf8').catch(() => '')).startsWith(MARK_TEXT));
}

const outside = async (p: string, dir: string) => {
  const real = (x: string) => fs.promises.realpath(x).catch(() => x);
  return !inside(p, dir) && !inside(await real(p), await real(dir));
};
const thereAt = (p: string) => fs.promises.lstat(p).then(() => true, (e) => !gone(e));

/** A worktree of a clone outside the folder: its commits may hang on that clone's record of it, which no archive of this folder holds. */
async function gitFile(dir: string, p: string): Promise<void> {
  const to = /^gitdir:\s*(.+?)\s*$/m.exec((await fs.promises.readFile(p, 'utf8').catch(() => '')).slice(0, 8192))?.[1];
  if (!to) return;
  const g = path.resolve(path.dirname(p), to);
  if ((await outside(g, dir)) && (await thereAt(g))) throw new Stays(`it holds a worktree of a clone outside it (${p})`);
}

/**
 * A repository in it that borrows from one outside: the archive holds none of what it borrows, and once the borrower is gone nothing
 * keeps the lender. A lender that is gone already has nothing to lose.
 */
async function borrowsOutside(dir: string, l: Listing): Promise<string | undefined> {
  const names = new Set(l.entries.map((e) => e.rel));
  for (const e of l.entries) {
    // `<repo>/.git`, or a bare repository (a `.git` folder is one too, looked at twice).
    const at = path.posix.basename(e.rel) === '.git' ? path.posix.dirname(e.rel) : e.kind !== 'file' && names.has(`${e.rel}/HEAD`) && names.has(`${e.rel}/objects`) ? e.rel : e.rel === '' && names.has('HEAD') && names.has('objects') ? '' : undefined;
    if (at === undefined) continue;
    const repo = path.join(dir, at);
    for (const x of await lenders(repo).catch((err) => Promise.reject(new Stays(`what ${repo} borrows from cannot be read (${reason(err)})`)))) {
      if ((await outside(x, dir)) && (await thereAt(x))) return `${repo} borrows git objects from ${x}, outside it, which no archive of it would hold`;
    }
  }
  return undefined;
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
    const more = [...(e.mtimeMs < 0 ? [pax('mtime', (e.mtimeMs / 1000).toFixed(3))] : []), ...(plain(name) ? [] : [pax('path', name)]), ...(plain(e.link ?? '') ? [] : [pax('linkpath', e.link!)])];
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

/**
 * What was last said of each folder, when it had its turn, and when it is looked at again: a folder that stays is not walked on every
 * pass. `packed`: it stayed after its archive was written, so a short disk does not ask again sooner either.
 */
export type PackMemo = Map<string, { said: string; at: number; later: number; packed: boolean; never?: Never }>;
const AGAIN_MS = 6 * 3600_000;

/** w11707: why a folder can never be archived, and its size. Archives are never deleted, so a full store is for good too. */
interface Never {
  bytes: number;
  entries: number;
  atLeast?: boolean;
  why: string;
  /** When it was measured. */
  at: number;
}
/** The most entries that are measured of one folder past the limits. */
const MEASURE_ENTRIES = 3_000_000;
const NEVER_LISTED = 50;
const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;

/** The size of a folder that is past a limit: the listing stopped there. Links are not followed; what cannot be read is left out, and said. */
async function measure(dir: string): Promise<{ bytes: number; entries: number; atLeast?: boolean }> {
  const out = { bytes: 0, entries: 1 };
  let part = false;
  const todo = [dir];
  while (todo.length) {
    const at = todo.pop()!;
    const list = await fs.promises.readdir(at, { withFileTypes: true }).catch(() => ((part = true), []));
    if (out.entries + list.length > MEASURE_ENTRIES) return { ...out, atLeast: true };
    out.entries += list.length;
    for (const e of list) if (e.isDirectory()) todo.push(path.join(at, e.name));
    const files = list.filter((e) => e.isFile());
    for (let i = 0; i < files.length; i += 64)
      for (const n of await Promise.all(files.slice(i, i + 64).map((e) => fs.promises.lstat(path.join(at, e.name)).then((s) => s.size, () => ((part = true), 0))))) out.bytes += n;
  }
  return { ...out, ...(part ? { atLeast: true } : {}) };
}

async function overLimits(dir: string, max: { bytes: number; entries: number }, said: string, at: number): Promise<Never> {
  const m = await measure(dir);
  const why = [
    ...(m.bytes > max.bytes ? [`over the ${gb(max.bytes)} one archive may hold`] : []),
    ...(m.entries > max.entries ? [`over the ${max.entries} files and folders one archive may hold`] : []),
  ];
  return { ...m, why: why.join(', and ') || said, at };
}

/** What the archives in `store` take; 0 when there are none yet. */
async function storeBytes(store: string): Promise<number> {
  const names = await fs.promises.readdir(store).catch((e) => {
    if (gone(e)) return [];
    throw e;
  });
  let n = 0;
  for (const x of names) n += (await fs.promises.lstat(path.join(store, x))).size;
  return n;
}

export interface PackDeps {
  root: string;
  tempRoots: string[];
  /** The temp folders of workers whose requests all closed, but for those that go without a question; and of removed workers (w11687). */
  closed: string[];
  /**
   * w11687: removed workers' folders still under the name an earlier delete gave them (`ffa-<id>.ffclean-<ms>`), of this pack or of
   * the removal. No other rule touches what an unknown worker left, so each gets its own name back here and is judged whole again.
   */
  cutOff?: string[];
  /** w11687, Windows: such folders at Git Bash's spelling of the temp root, outside the install root (server/gitBashPath.ts). `top`: the first folder of that chain, which they must truly be in. */
  strays?: { dirs: string[]; root: string; top: string };
  low: boolean;
  /** Whether that folder's worker is still closed: asked again right before the delete. */
  still: (session: string) => boolean;
  /** The first running process that names a folder; throws when the processes cannot be read. */
  user: (dir: string) => Promise<string | undefined>;
  /** Why the clean-up may never delete a folder (cleanup.ts neverDelete), or undefined. */
  guard: (dir: string) => string | undefined;
  borrowers: Borrowers;
  /** Where the archives go. Unset: packStore(root), which every run on this computer can read (w11561). In tmp-daemon its name is in cleanup.ts DAEMON_TEMP_KEEP. */
  store?: string;
  /** Opens the locked folders in it for reading (Windows); false when it opened none. */
  open?: (dir: string) => Promise<boolean>;
  unlock?: Unlock;
  log: (line: string) => void;
  /** Pack and remove; false only says what would go. */
  act: boolean;
  /** Kept until the daemon restarts. */
  seen?: PackMemo;
  /** w11707: told at the end what can never be archived, and how full the store is. */
  found?: (packs: ClosedPacks) => void;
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

/** The new name outlives a power cut (Windows opens no folder for this, and NTFS and ReFS log their renames). */
const syncFolder = async (dir: string) => {
  const fh = await fs.promises.open(dir, 'r').catch(() => undefined);
  await fh?.sync().catch(() => {});
  await fh?.close().catch(() => {});
};

const freeOn = async (dir: string) => {
  const s = await fs.promises.statfs(dir);
  return s.bavail * s.bsize;
};

/** One pass. Answers the folders removed (or, without `act`, that would be tried), with the bytes that freed. Never throws. */
export async function packClosedTemp(d: PackDeps): Promise<{ dir: string; bytes: number; archive?: string }[]> {
  const now = d.now ?? Date.now;
  const seen: PackMemo = d.seen ?? new Map();
  const done: { dir: string; bytes: number; archive?: string }[] = [];
  const store = d.store ?? packStore(d.root);
  // A pass cut off in the middle of an archive: the folder is still there.
  if (d.act && (await startCheck('sweep', 'trulyWithin', store, d.root).catch(() => false)))
    for (const n of await fs.promises.readdir(store).catch(() => [])) if (PART_NAME.test(n)) await fs.promises.rm(path.join(store, n), { force: true }).catch(() => {});
  const back: string[] = [];
  if (d.act)
    for (const copy of d.cutOff ?? []) {
      const dir = withoutCleanSuffix(copy);
      if (dir === copy || !d.still(dir) || !(await startCheck('sweep', 'trulyWithin', copy, d.root).catch(() => false))) continue;
      const how = await putBackInto(dir, copy).catch(() => undefined);
      if (how) back.push(dir);
      d.log(`${copy}, left by a delete that was cut off: ${how ?? 'it could not be given its own name back yet'}`);
    }
  const dirs = await startCheck('sweep', 'workerFolders', [...new Set([...d.closed, ...back])], d.tempRoots, d.root);
  // A chain that is a link leads to folders that have a path of their own.
  const strays = new Set(d.strays && !(await isLinkAsync(d.strays.top)) ? await startCheck('sweep', 'workerFolders', d.strays.dirs, [d.strays.root], d.strays.top) : []);
  dirs.push(...strays);
  dirs.sort((a, b) => (seen.get(norm(a))?.at ?? 0) - (seen.get(norm(b))?.at ?? 0));
  let begun = 0;
  for (const dir of dirs) {
    if (begun && d.until !== undefined && now() > d.until) break;
    if (hasCleanSuffix(dir) || !d.still(dir)) continue;
    const memo = seen.get(norm(dir));
    if (memo && now() < memo.later && (!d.low || memo.packed)) continue;
    begun++;
    const turn: Turn = { packed: false };
    const said = await packOne(d, dir, strays.has(dir) ? d.strays!.top : d.root, now, done, turn).catch(async (e) => {
      if (!(e instanceof Stays)) return reason(e);
      // A low pass asks again each time: the size is measured no more often than on other passes.
      if (e.over) turn.never = memo?.never && now() - memo.never.at < AGAIN_MS ? memo.never : await overLimits(dir, d.max ?? { bytes: PACK_MAX_BYTES, entries: PACK_MAX_ENTRIES }, e.message, now());
      return e.message;
    });
    seen.set(norm(dir), { said, at: now(), later: turn.due ?? now() + AGAIN_MS, packed: turn.packed, ...(turn.never ? { never: turn.never } : {}) });
    if (said && said !== memo?.said) d.log(`the closed worker's temp folder ${dir} stays: ${said}`);
  }
  if (d.found) {
    const went = new Set(done.map((x) => x.dir));
    const left = dirs.filter((dir) => !hasCleanSuffix(dir) && !went.has(dir) && d.still(dir));
    const never = left.flatMap((dir) => {
      const n = seen.get(norm(dir))?.never;
      return n ? [{ path: dir, bytes: n.bytes, entries: n.entries, ...(n.atLeast ? { atLeast: true } : {}), why: n.why }] : [];
    });
    never.sort((a, b) => b.bytes - a.bytes);
    const bytes = await storeBytes(store).catch(() => undefined);
    const unjudged = left.filter((dir) => !seen.has(norm(dir))).length;
    d.found({
      store: { path: store, ...(bytes === undefined ? {} : { bytes }), limitBytes: d.storeMax ?? PACK_STORE_BYTES },
      never: never.slice(0, NEVER_LISTED),
      neverCount: never.length,
      neverBytes: never.reduce((n, x) => n + x.bytes, 0),
      ...(unjudged ? { unjudged } : {}),
    });
  }
  return done;
}

interface Turn {
  packed: boolean;
  /** When it is due, for one that is not yet. */
  due?: number;
  never?: Never;
}

/** Answers why the folder stays; '' when it went. */
async function packOne(d: PackDeps, dir: string, base: string, now: () => number, done: { dir: string; bytes: number; archive?: string }[], turn: Turn): Promise<string> {
  const no = d.guard(dir);
  if (no) return no;
  if (!(await startCheck('sweep', 'trulyWithin', dir, base))) return 'a link is on its way';
  // Never archived or deleted through a mount (cleanup.ts removeRenamedNow).
  const mounted = async () => {
    const live = d.act ? (await readPlain(() => clearDeadMounts(dir))).live : undefined;
    return live && `a live mount is in it (${live})`;
  };
  const mount = await mounted();
  if (mount) return mount;
  const list = (p: string) => listAll(p, d.max, now());
  let l: Listing;
  try {
    l = await list(dir);
  } catch (e) {
    if (!(e instanceof Stays && e.shut) || !d.act || !(await d.open?.(dir))) throw e;
    l = await list(dir);
  }
  const due = l.newest + (d.low ? PACK_IDLE_LOW_MS : PACK_IDLE_MS);
  if (now() < due) {
    turn.due = due;
    return `something in it was written at ${new Date(l.newest).toISOString()}; it is packed once that is ${Math.round((due - l.newest) / 3600_000)} hours ago`;
  }
  const used = async (...at: string[]) => {
    for (const p of at) {
      const user = await d.user(p);
      if (user) return `a running process names it (${user.slice(0, 160)})`;
    }
    return undefined;
  };
  const why0 = (await used(dir)) ?? (await d.borrowers.of(dir))?.why ?? (await borrowsOutside(dir, l));
  if (why0) return why0;
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
  const what = `the closed worker's temp folder ${dir} (${l.entries.length} files and folders, ${mb(l.bytes)})`;
  const store = d.store ?? packStore(d.root);
  // The most the archive can be: what does not compress, and the headers.
  const most = l.bytes + l.entries.length * 2048;
  const kept = await storeBytes(store);
  const limit = d.storeMax ?? PACK_STORE_BYTES;
  if (kept + most > limit) {
    turn.never = { bytes: l.bytes, entries: l.entries.length, why: `the archive store has no room for it (${gb(kept)} of ${gb(limit)} taken), and archives are never deleted`, at: now() };
    return `the archives of such folders reached their limit (${mb(kept)} in ${store})`;
  }
  if (!d.act) {
    d.log(`would pack and remove ${what}`);
    done.push({ dir, bytes: l.bytes });
    return '';
  }
  await fs.promises.mkdir(store, { recursive: true, mode: 0o700 });
  if (!(await startCheck('sweep', 'trulyWithin', store, d.root))) return `the folder for the archives is behind a link (${store})`;
  if ((await (d.free ?? freeOn)(store)) < most + FREE_MARGIN) return 'the disk has too little free space for its archive';

  const top = path.basename(dir);
  const archive = path.join(store, `${top}-${new Date(now()).toISOString().replace(/[-:]|\.\d+/g, '')}.tar.gz`);
  const exists = (f: string) => fs.promises.lstat(f).then(() => true, () => false);
  if ((await exists(archive)) || (await exists(`${archive}${PART}`))) return `its archive is there already (${archive})`;
  const part = `${archive}${PART}`;
  const drop = (p: string) => fs.promises.rm(p, { force: true }).catch(() => {});
  let keep = false;
  let made: string | undefined; // the archive, once it is this call's
  try {
    const sums = new Map<number, string>();
    turn.packed = true;
    // Its owner's alone: what is packed may hold a secret.
    await pipeline(Readable.from(tarOf(dir, top, l, sums)), zlib.createGzip({ level: 1 }), fs.createWriteStream(part, { flags: 'wx', mode: 0o600, flush: true }));
    const bad = await badArchive(part, top, l, sums);
    if (bad) return `its archive is not whole: ${bad}`;
    const size = (await fs.promises.lstat(part)).size;
    await fs.promises.rename(part, archive);
    made = archive;
    await syncFolder(store);
    await d.during?.('packed', dir);

    const lent = await d.borrowers.of(dir);
    if (lent) return lent.why;
    if (!sameListing(l, await list(dir))) return 'it was written to while it was packed';
    const why = (await used(dir)) ?? (await mounted()) ?? d.guard(dir) ?? (d.still(dir) ? undefined : 'its worker was resumed');
    if (why) return why;
    const mark = (p: string) => path.join(p, PACK_MARK);
    const unmark = (p: string) => fs.promises.rm(mark(p), { force: true });
    let doomed: string;
    try {
      await unmark(dir); // an old one of ours, or listAll had refused it
      await fs.promises.writeFile(mark(dir), `${MARK_TEXT}${archive}\n`, { flag: 'wx', flush: true });
      doomed = await renameAway(dir, now(), d.unlock);
    } catch (e) {
      await unmark(dir).catch(() => {});
      throw e;
    }
    if (doomed === dir) {
      await unmark(dir).catch(() => {});
      return 'it could not be renamed';
    }
    d.borrowers.moved(dir, doomed);
    let back: string | undefined;
    try {
      await d.during?.('renamed', doomed);
      // Under this name nothing finds it any more, so what is there now is all there will be.
      back = (await d.borrowers.of(doomed, dir))?.why ?? (await used(dir, doomed)) ?? (sameListing(l, await list(doomed)) ? undefined : 'it was written to while it was packed') ?? (d.still(dir) ? undefined : 'its worker was resumed');
      if (!back) await unmark(doomed);
    } catch (e) {
      back = reason(e);
    }
    if (back) {
      const how = await putBackInto(dir, doomed);
      if (!how) {
        keep = true; // the archive too; the next pass puts the folder back (PACK_MARK)
        return `${back}; it could not be given its own name back yet and is ${doomed}`;
      }
      d.borrowers.moved(doomed, dir);
      return how === 'put back after its rename' ? back : `${back}; ${how}`;
    }
    keep = true;
    const lost = l.entries.filter((e) => e.link === LOST_TARGET).map((e) => e.rel);
    if (lost.length) d.log(`${lost.length} links in ${dir} lead to folders that are gone, and Windows does not say where (${lost.slice(0, 5).join(', ')}): the archive has their names only`);
    d.log(`removing ${what}; all of it is in ${archive} (${mb(size)}), checked, with no age limit; docs/self-recovery.md says how to unpack it`);
    try {
      await journaled({ path: dir, bytes: l.bytes, rule: 'closed-temp-packed', why: `a closed worker's temp folder, packed in ${archive}` }, () => removeTree(doomed, process.platform, d.unlock));
    } catch (e) {
      return `it is saved in ${archive}, but its removal failed half way (${reason(e)}); a later pass removes the rest, ${doomed}`;
    }
    done.push({ dir, bytes: Math.max(0, l.bytes - size), archive });
    return '';
  } finally {
    await drop(part);
    if (!keep && made) await drop(made);
  }
}

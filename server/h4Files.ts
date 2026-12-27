// w11564: the chat pictures (data/uploads/<session>/) and attachments (data/attachments/) of Final Factory's chats,
// requests and reports, from the main portal to its own. The split of 2026-12-25 never copied them. The split copies them
// itself now (h4FinalFactoryCell.ts), and `fffctl migrate-h4 copy-files` (h4CopyFiles.ts) does it for the split that did not.
//
// Whose a file is: a picture is its session's. An attachment is the session's that published it, else (a person's) it is
// Final Factory's when Final Factory's data names it. The main portal's own are never copied, only counted when named.
// It only adds. Every copy is read back and must match its SHA-256; nothing the cell has is written over, and nothing is
// deleted. Attachments reach a running cell through attachments/import/ (attachments.ts takeImports): the store keeps its
// index in memory, and deletes every stored file that index does not name.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { ATTACHMENT_ID, playerAttachmentOf } from '../shared/attachments.ts';
import { IMPORT_DIR, IMPORT_LIST, SHA256, sourceSession, type AttachmentImport, type AttachmentRecord } from './attachments.ts';
import { lockMedia } from './mediaLock.ts';
import { readTombstone, TOMBSTONE } from './mediaRetention.ts';
import type { SessionInfo, WorkItem, WorkStatus } from '../shared/types.ts';

/** Files from a backup or a snapshot that the main portal no longer has, laid out as data/ is: read after the hub's own. */
export const RECOVERED_DIR = 'h4-recovered';
/** In the cell's data: what was copied, so that it can be undone. */
export const COPIED_FILE = 'h4-files-copied.json';
/** Of an import folder in the main portal's data: the attachments it is to drop, whose copies the cell has (h4FreeOriginals.ts). */
export const FREED_SUFFIX = '-freed';
const STAGE_PREFIX = '.h4-files-';
/** Disk space that must stay free after the copy. */
const KEEP_FREE_BYTES = 2 * 1024 ** 3;
/** What a message named longer ago may be gone: clean-up deletes old files in any case. */
const RECENT_DAYS = 30;

export type FileSide = 'hub' | 'ff' | 'both' | 'unknown';
export type AsOwner = <T>(fn: () => T) => T;

export interface H4FilesCounts {
  pictures: {
    /** Different pictures Final Factory's data shows. */
    referenced: number;
    /** Of referenced: the cell has it. */
    inCell: number;
    /** Of referenced: only the main portal, or the recovered files, have it. */
    toCopy: number;
    /** Of referenced: a picture of the main portal's own session. Not copied. */
    portalOwned: number;
    /** Of referenced: nowhere. */
    missing: number;
    /** Of missing: the main portal's clean-up noted that it removed it. */
    missingRemoved: number;
    /** Files to copy, named or not: every file of a Final Factory session, with the notes on what clean-up removed. */
    files: number;
    filesRecovered: number;
    filesInCell: number;
    /** The cell has another file under that name: the cell's stays. */
    nameTaken: number;
    /** Files of sessions neither side knows. Not copied. */
    unknownOwner: number;
    bytes: number;
  };
  attachments: {
    referenced: number;
    inCell: number;
    /** Copied, and waiting for the cell to take them in. */
    waiting: number;
    toCopy: number;
    portalOwned: number;
    /** Packed game players: rebuilt when needed, and gone after two days in any case. Not copied. */
    gamePlayers: number;
    missing: number;
    /** Records to copy, named or not. */
    files: number;
    filesRecovered: number;
    bytes: number;
  };
  /** Of referenced: named by an open request, a waiting card or a message of the last 30 days; and of those, nowhere. */
  recent: { pictures: number; picturesMissing: number; attachments: number; attachmentsMissing: number };
  bytes: number;
  freeBytes: number;
  copied: { pictures: number; attachments: number };
  /** Did not match its SHA-256 or could not be read: not copied. */
  damaged: number;
  /** Histories of the cell that do not unpack: what they name is not counted. */
  unreadableHistories: number;
}

export interface H4FilesMissing {
  pictures: string[];
  attachments: string[];
  /** Of both: the recent ones, each with where it is named. */
  recent: string[];
  /** Named by Final Factory's data, but the main portal's own. */
  portalOwned: string[];
}

export interface H4FilesOptions {
  /** Whose a session is. */
  ownerOf: (session: string) => FileSide;
  /** Runs a write as the account that owns the cell's data. */
  asOwner?: AsOwner;
  now?: Date;
  /** Tests: called after each step of a copy, with its number. */
  onStep?: (n: number) => void;
}

interface Todo {
  pictures: { rel: string; src: string; size: number }[];
  attachments: { rec: AttachmentRecord; src: string }[];
}

export const lstat = (f: string) => fs.lstatSync(f, { throwIfNoEntry: false });
export const plainSize = (f: string) => {
  const st = lstat(f);
  return st?.isFile() ? st.size : undefined;
};
export function entries(dir: string, want: 'dirs' | 'files'): string[] {
  if (!lstat(dir)?.isDirectory()) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => (want === 'dirs' ? e.isDirectory() : e.isFile()))
    .map((e) => e.name)
    .sort();
}

// ---------------------------------------------------------------- what Final Factory's data names

const LINE = 10;
/** Files are read as streams, a piece at a time: a check runs beside the portals and must stay small. */
const PIECE = 1024 * 1024;

/** Hands `each` the file's text, unpacked when it is a .gz: pieces of whole lines, or (`lines` false) cut inside no name. */
async function pieces(file: string, lines: boolean, each: (text: string) => void) {
  const endOf = (b: Buffer) => {
    if (lines) return b.lastIndexOf(LINE) + 1;
    let i = b.length;
    while (i > 0 && /[\w/.%-]/.test(String.fromCharCode(b[i - 1]))) i--;
    return i;
  };
  let held: Buffer[] = [];
  const take = async (source: AsyncIterable<Buffer>) => {
    for await (const b of source) {
      const end = endOf(b);
      if (end) each(Buffer.concat([...held, b.subarray(0, end)]).toString('latin1'));
      if (end) held = [];
      if (end < b.length) held.push(Buffer.from(b.subarray(end)));
    }
  };
  const raw = fs.createReadStream(file, { highWaterMark: PIECE });
  if (file.endsWith('.gz')) await pipeline(raw, zlib.createGunzip({ chunkSize: PIECE }), take);
  else await pipeline(raw, take);
  if (held.length) each(Buffer.concat(held).toString('latin1'));
}

/** A match is a view into the text it was found in, and would keep all of that text in memory. */
const ownCopy = (s: string) => Buffer.from(s, 'latin1').toString('latin1');

interface Named {
  pictures: Set<string>;
  attachments: Set<string>;
  /** Report media: what follows `review/` in a path or a link, as latin1 text of its bytes. Only when asked for. */
  review?: Set<string>;
  /** With where each was found first: a request, a waiting card or a chat. */
  recent: Map<string, string>;
}

/** A path or link into a review folder, `/` written as %2F in a link; never one into Final Factory's own folder. */
const REVIEW_REF = /(?:(?<=%2F)|(?<![a-z0-9-]))review(?:\/|%2F)([^\s"'`\\<>()|?&#*,;[\]{}]{1,400})/gi;
const CELL_REVIEW = /projects(?:\/|%2F)final-factory(?:\/|%2F)_?$/i;
/** The same as widely as it can be written: in a link inside a link, with JSON's `\\/`, with a backslash, right after an escaped line end. */
const ANY_REVIEW_REF = /review(?:%(?:25)*2F|%(?:25)*5C|[\\/])+([^\s"'`<>()|?&#*,;[\]{}]{1,400})/gi;

/** Adds to `out` every review path a text could mean, as latin1 text of its bytes with `/` between its parts. */
export function reviewRefs(text: string, out: Set<string>) {
  for (const m of text.matchAll(ANY_REVIEW_REF)) {
    let ref = m[1];
    for (let was = ''; was !== ref; ) {
      was = ref;
      ref = ref.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    }
    // What a backslash may stand for: a folder, or the end of the path.
    out.add(ownCopy(ref.replace(/[\\/]+/g, '/')));
    if (ref.includes('\\')) out.add(ownCopy(ref.slice(0, ref.indexOf('\\'))));
  }
}

/** `since`: a transcript's events from then on (`"t"`, their time) name recent files. */
function scan(text: string, sid: string | undefined, named: Named, since: string) {
  // Matches come in order, many from one line.
  let [lineAt, lineTime] = [-1, ''];
  const timeAt = (i: number) => {
    const from = text.lastIndexOf('\n', i) + 1;
    if (from === lineAt) return lineTime;
    const nl = text.indexOf('\n', i);
    const to = nl < 0 ? text.length : nl;
    // The portal writes an event's "seq" and "t" last (store.ts append).
    lineTime = /"seq":\d+,"t":"([^"\\]+)"\}\s*$/.exec(text.slice(Math.max(from, to - 100), to))?.[1] ?? '';
    if (!lineTime) {
      try {
        const { t } = JSON.parse(text.slice(from, to)) as { t?: unknown };
        if (typeof t === 'string') lineTime = t;
      } catch {
        // A line cut off while the portal writes it.
      }
    }
    lineAt = from;
    return lineTime;
  };
  const add = (to: Set<string>, found: string, i: number) => {
    const ref = ownCopy(found);
    to.add(ref);
    if (!sid || named.recent.has(ref)) return;
    if (timeAt(i) >= since) named.recent.set(ref, `chat ${sid}`);
  };
  for (const m of text.matchAll(/(?<![a-z0-9_])att_[a-z0-9]{12}(?![a-z0-9])/g)) add(named.attachments, m[0], m.index);
  for (const m of text.matchAll(/\/api\/uploads\/([\w-]+)\/([\w-]+)/g)) add(named.pictures, `${m[1]}/${m[2]}`, m.index);
  if (named.review) {
    for (const m of text.matchAll(REVIEW_REF)) {
      if (CELL_REVIEW.test(text.slice(Math.max(0, m.index - 40), m.index))) continue;
      named.review.add(ownCopy(m[1].replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))));
    }
  }
  if (!sid) return;
  // A transcript event's pictures: "images":[{ id, mediaType }]. Inside a text it would be written \"images\".
  for (let i = text.indexOf('"images":['); i >= 0; ) {
    const from = text.lastIndexOf('\n', i) + 1;
    const nl = text.indexOf('\n', i);
    const to = nl < 0 ? text.length : nl;
    try {
      const ev = JSON.parse(text.slice(from, to)) as { images?: { id?: unknown }[] };
      for (const img of Array.isArray(ev.images) ? ev.images : []) if (typeof img?.id === 'string' && /^[\w-]+$/.test(img.id)) add(named.pictures, `${sid}/${img.id}`, i);
    } catch {
      // A line cut off while the portal writes it.
    }
    i = text.indexOf('"images":[', to);
  }
}

const CLOSED: readonly WorkStatus[] = ['merged', 'done', 'rejected', 'cancelled'];

/** Folders of a portal's data, beside chats and reports, whose text may name report media. */
const MORE_TEXT = ['orchestrator-memory', 'orchestrator-inbox', 'cell-requests', 'cell-results'];

/** Every picture (`<session>/<id>`) and attachment id a portal's chats, requests and reports name; with `review`, report media too. */
export async function references(cellData: string, now: Date, o: { review?: boolean } = {}) {
  const named: Named = { pictures: new Set(), attachments: new Set(), recent: new Map(), ...(o.review ? { review: new Set<string>() } : {}) };
  const since = new Date(now.getTime() - RECENT_DAYS * 86_400_000).toISOString();
  let unreadable = 0;
  const read = async (file: string, sid?: string) => {
    if (plainSize(file) === undefined) return;
    try {
      await pieces(file, sid !== undefined, (text) => scan(text, sid, named, since));
    } catch (e) {
      // A damaged .gz; what came before the damage counts.
      if (!(e as NodeJS.ErrnoException).code?.startsWith('Z_')) throw e;
      unreadable++;
    }
  };
  const transcripts = path.join(cellData, 'transcripts');
  for (const f of entries(transcripts, 'files')) {
    const sid = /^(.+?)\.jsonl(\.gz(\.tail)?)?$/.exec(f)?.[1];
    if (sid) await read(path.join(transcripts, f), sid);
  }
  for (const f of entries(cellData, 'files')) if (f.endsWith('.json') && f !== COPIED_FILE) await read(path.join(cellData, f));
  const reports = path.join(cellData, 'reports');
  for (const r of entries(reports, 'dirs')) for (const f of entries(path.join(reports, r), 'files')) if (/\.(json|md)$/.test(f)) await read(path.join(reports, r, f));
  if (o.review) {
    const walk = async (dir: string): Promise<void> => {
      for (const f of entries(dir, 'files')) if (/\.(json|jsonl|md|txt)$/.test(f)) await read(path.join(dir, f));
      for (const d of entries(dir, 'dirs')) await walk(path.join(dir, d));
    };
    for (const d of MORE_TEXT) await walk(path.join(cellData, d));
  }
  // Open requests and waiting cards name recent files, however old the name is.
  const json = (f: string) => (lstat(path.join(cellData, f)) ? JSON.parse(fs.readFileSync(path.join(cellData, f), 'utf8')) : {}) as { items?: WorkItem[]; sessions?: SessionInfo[] };
  const live: [string, unknown][] = [
    ...(json('state.json').sessions ?? []).map((s): [string, unknown] => [`waiting card of ${s.id} (${s.status}, since ${s.waitingOn?.at})`, s.waitingOn]),
    ...(json('work.json').items ?? []).filter((w) => !CLOSED.includes(w.status)).flatMap((w) => Object.entries(w).map(([field, v]): [string, unknown] => [`request ${w.id} (${w.status}: ${w.title}), in its ${field}`, v])),
  ];
  for (const [where, v] of live) {
    const open: Named = { pictures: new Set(), attachments: new Set(), recent: new Map() };
    scan(JSON.stringify(v) ?? '', undefined, open, since);
    // A request says more than a chat.
    for (const ref of [...open.pictures, ...open.attachments]) named.recent.set(ref, where);
  }
  return { ...named, unreadable };
}

// ---------------------------------------------------------------- the plan

export const blobOf = (data: string, sha: string) => path.join(data, 'attachments', 'blobs', sha.slice(0, 2), sha);

export function records(data: string, who: string): AttachmentRecord[] {
  const file = path.join(data, 'attachments', 'index.json');
  if (!lstat(file)) return [];
  let v: { records?: AttachmentRecord[] };
  try {
    v = JSON.parse(fs.readFileSync(file, 'utf8')) as { records?: AttachmentRecord[] };
  } catch {
    throw new Error(`${who}'s attachments/index.json cannot be read as JSON`);
  }
  if (!Array.isArray(v?.records)) throw new Error(`${who}'s attachments/index.json has no records`);
  return v.records.filter((r) => ATTACHMENT_ID.test(r?.id ?? '') && SHA256.test(r.sha256 ?? '') && typeof r.name === 'string' && Number.isSafeInteger(r.size));
}

/** Whether a portal has yet to take in a list of attachments to drop: its index still names them. */
export const dropsWaiting = (data: string): boolean => {
  const dir = path.join(data, 'attachments', IMPORT_DIR);
  return entries(dir, 'dirs').some((d) => {
    if (d.startsWith('.')) return false;
    try {
      return !!(JSON.parse(fs.readFileSync(path.join(dir, d, IMPORT_LIST), 'utf8')) as AttachmentImport).forget?.length;
    } catch {
      // Being taken in, or not readable: it may be one.
      return true;
    }
  });
};

/** Attachments a copy left for the cell, which it has not taken in yet. */
function waitingIds(cellData: string): Set<string> {
  const dir = path.join(cellData, 'attachments', IMPORT_DIR);
  const ids = new Set<string>();
  for (const d of entries(dir, 'dirs')) {
    let list: AttachmentImport;
    try {
      if (d.startsWith('.')) continue;
      list = JSON.parse(fs.readFileSync(path.join(dir, d, IMPORT_LIST), 'utf8')) as AttachmentImport;
    } catch {
      // The running cell took it in just now.
      continue;
    }
    for (const id of list.forget ?? []) ids.delete(id);
    for (const r of list.records ?? []) ids.add(r.id);
  }
  return ids;
}

async function plan(hubRoot: string, cellRoot: string, o: H4FilesOptions): Promise<{ todo: Todo; counts: H4FilesCounts; missing: H4FilesMissing }> {
  const hubData = path.join(hubRoot, 'data');
  const cellData = path.join(cellRoot, 'data');
  if (!lstat(cellData)?.isDirectory()) throw new Error('the cell has no data folder');
  const recovered = path.join(hubData, RECOVERED_DIR);
  const sources = [hubData, recovered];
  const named = await references(cellData, o.now ?? new Date());
  const namedSessions = new Set([...named.pictures].map((p) => p.split('/')[0]));
  // A session no side knows any more is Final Factory's when Final Factory's data shows its pictures.
  const sideOf = (sid: string): FileSide => {
    const side = o.ownerOf(sid);
    return side === 'unknown' && namedSessions.has(sid) ? 'ff' : side;
  };
  const disk = fs.statfsSync(cellData);
  const pictures = { referenced: named.pictures.size, inCell: 0, toCopy: 0, portalOwned: 0, missing: 0, missingRemoved: 0, files: 0, filesRecovered: 0, filesInCell: 0, nameTaken: 0, unknownOwner: 0, bytes: 0 };
  const attachments = { referenced: named.attachments.size, inCell: 0, waiting: 0, toCopy: 0, portalOwned: 0, gamePlayers: 0, missing: 0, files: 0, filesRecovered: 0, bytes: 0 };
  const recent = { pictures: 0, picturesMissing: 0, attachments: 0, attachmentsMissing: 0 };
  const counts: H4FilesCounts = { pictures, attachments, recent, bytes: 0, freeBytes: disk.bavail * disk.bsize, copied: { pictures: 0, attachments: 0 }, damaged: 0, unreadableHistories: named.unreadable };
  const missing: H4FilesMissing = { pictures: [], attachments: [], recent: [], portalOwned: [] };
  const todo: Todo = { pictures: [], attachments: [] };

  // ---- pictures
  const idOf = (name: string) => name.slice(0, name.lastIndexOf('.'));
  const uploads = path.join(cellData, 'uploads');
  const cellHas = new Set<string>();
  for (const sid of entries(uploads, 'dirs')) for (const f of entries(path.join(uploads, sid), 'files')) if (f !== TOMBSTONE) cellHas.add(`${sid}/${idOf(f)}`);
  const planned = new Set<string>();
  const coming = new Set<string>();
  const removed = new Set<string>();
  for (const data of sources) {
    for (const sid of entries(path.join(data, 'uploads'), 'dirs')) {
      const dir = path.join(data, 'uploads', sid);
      const side = sideOf(sid);
      const files = entries(dir, 'files').filter((f) => f === TOMBSTONE || !f.startsWith('.'));
      if (side === 'unknown') pictures.unknownOwner += files.length;
      if (side !== 'ff' && side !== 'both') continue;
      for (const name of Object.keys(readTombstone(dir))) removed.add(`${sid}/${idOf(name)}`);
      for (const f of files) {
        const rel = `${sid}/${f}`;
        const size = plainSize(path.join(dir, f));
        if (planned.has(rel) || size === undefined) continue;
        planned.add(rel);
        const there = lstat(path.join(uploads, sid, f));
        if (there) {
          // The cell's own note on what its clean-up removed may well differ.
          if (f === TOMBSTONE || there.size === size) pictures.filesInCell++;
          else pictures.nameTaken++;
          continue;
        }
        if (f !== TOMBSTONE) coming.add(`${sid}/${idOf(f)}`);
        todo.pictures.push({ rel, src: path.join(dir, f), size });
        pictures.files++;
        pictures.bytes += size;
        if (data === recovered) pictures.filesRecovered++;
      }
    }
  }
  for (const ref of named.pictures) {
    if (cellHas.has(ref)) pictures.inCell++;
    else if (coming.has(ref)) pictures.toCopy++;
    else if (sideOf(ref.split('/')[0]) === 'hub') {
      pictures.portalOwned++;
      missing.portalOwned.push(ref);
    } else {
      pictures.missing++;
      if (removed.has(ref)) pictures.missingRemoved++;
      missing.pictures.push(ref);
    }
  }

  // ---- attachments
  const own = new Set(
    records(cellData, 'the cell')
      .filter((r) => plainSize(blobOf(cellData, r.sha256)) === r.size)
      .map((r) => r.id),
  );
  const waiting = waitingIds(cellData);
  const settled = new Set<string>();
  const shas = new Set<string>();
  for (const data of sources) {
    for (const r of records(data, data === recovered ? 'the recovered files' : 'the main portal')) {
      if (own.has(r.id) || waiting.has(r.id) || settled.has(r.id)) continue;
      const isNamed = named.attachments.has(r.id);
      const sid = sourceSession(r);
      const side = sid ? sideOf(sid) : 'unknown';
      if (side === 'hub') {
        settled.add(r.id);
        if (isNamed) {
          attachments.portalOwned++;
          missing.portalOwned.push(r.id);
        }
        continue;
      }
      if (side === 'unknown' && !isNamed) continue;
      if (playerAttachmentOf(r.name)) {
        settled.add(r.id);
        if (isNamed) attachments.gamePlayers++;
        continue;
      }
      // A record without its file may have it in the next source.
      const src = sources.map((d) => blobOf(d, r.sha256)).find((f) => plainSize(f) === r.size);
      if (!src) continue;
      settled.add(r.id);
      todo.attachments.push({ rec: r, src });
      attachments.files++;
      if (src.startsWith(recovered + path.sep)) attachments.filesRecovered++;
      if (isNamed) attachments.toCopy++;
      if (!shas.has(r.sha256)) attachments.bytes += r.size;
      shas.add(r.sha256);
    }
  }
  for (const id of named.attachments) {
    if (own.has(id)) attachments.inCell++;
    else if (waiting.has(id)) attachments.waiting++;
    else if (!settled.has(id)) {
      attachments.missing++;
      missing.attachments.push(id);
    }
  }
  const gone = { pictures: new Set(missing.pictures), attachments: new Set(missing.attachments) };
  for (const kind of ['pictures', 'attachments'] as const) {
    for (const [ref, where] of named.recent) {
      if (!named[kind].has(ref)) continue;
      recent[kind]++;
      if (!gone[kind].has(ref)) continue;
      recent[`${kind}Missing`]++;
      missing.recent.push(`${ref}: ${where}`);
    }
  }
  counts.bytes = pictures.bytes + attachments.bytes;
  for (const l of Object.values(missing) as string[][]) l.sort();
  return { todo, counts, missing };
}

/** Counts what Final Factory's data names, who has it and what a copy would do; writes nothing. */
export async function planH4Files(hubRoot: string, cellRoot: string, o: H4FilesOptions): Promise<{ counts: H4FilesCounts; missing: H4FilesMissing }> {
  const { counts, missing } = await plan(hubRoot, cellRoot, o);
  return { counts, missing };
}

// ---------------------------------------------------------------- the copy

const CHUNK = 1 << 20;

/** This one file is not to be had whole; a full disk or a refused write is not this, and stops the copy. */
class DamagedFile extends Error {}

function readAll(fd: number, each: (b: Buffer) => void): string {
  const h = createHash('sha256');
  const buf = Buffer.alloc(CHUNK);
  for (let n = fs.readSync(fd, buf); n > 0; n = fs.readSync(fd, buf)) {
    h.update(buf.subarray(0, n));
    each(buf.subarray(0, n));
  }
  return h.digest('hex');
}

/**
 * `src` to the new file `dst`, read back from there. Throws, leaving no `dst`, when it is not a plain file or a hash differs.
 * The copy's date is now, as the split's own copies': the cell's clean-up counts its days from the copy.
 */
function copyVerified(src: string, dst: string, asOwner: AsOwner, sha256?: string) {
  let from: number;
  try {
    from = fs.openSync(src, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    throw new DamagedFile((e as Error).message);
  }
  try {
    const st = fs.fstatSync(from);
    if (!st.isFile()) throw new DamagedFile('not a plain file');
    asOwner(() => {
      const to = fs.openSync(dst, 'wx', 0o600);
      let ok = false;
      try {
        const read = readAll(from, (b) => fs.writeFileSync(to, b));
        fs.fchmodSync(to, st.mode & 0o777);
        fs.fsyncSync(to);
        const back = fs.openSync(dst, 'r');
        try {
          ok = readAll(back, () => {}) === read && (sha256 === undefined || read === sha256);
        } finally {
          fs.closeSync(back);
        }
      } finally {
        fs.closeSync(to);
        if (!ok) fs.rmSync(dst, { force: true });
      }
      if (!ok) throw new DamagedFile('does not match its SHA-256');
    });
  } finally {
    fs.closeSync(from);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

interface CopiedRun {
  at: string;
  /** What the run set out to copy, with its size; written before the first takes its place. */
  pictures: Record<string, number>;
  attachments: string[];
  undone?: string;
}

export function readRuns(cellData: string): CopiedRun[] {
  const file = path.join(cellData, COPIED_FILE);
  return lstat(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { runs: CopiedRun[] }).runs : [];
}

export function writeWhole(file: string, v: unknown) {
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(v, null, 1)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

export const importName = (iso: string) => `${iso.replace(/[^0-9TZ]/g, '')}-${process.pid}`;

/** Copies what planH4Files counted. Run again, after a cut-off run too, it does what is left. */
export async function copyH4Files(hubRoot: string, cellRoot: string, o: H4FilesOptions): Promise<H4FilesCounts> {
  const { todo, counts } = await plan(hubRoot, cellRoot, o);
  const asOwner: AsOwner = o.asOwner ?? ((fn) => fn());
  const cellData = path.join(cellRoot, 'data');
  // What a run cut off half way was still working on.
  asOwner(() => {
    for (const d of entries(cellData, 'dirs')) {
      const pid = d.startsWith(STAGE_PREFIX) ? Number(d.slice(STAGE_PREFIX.length)) : 0;
      if (pid && (pid === process.pid || !alive(pid))) fs.rmSync(path.join(cellData, d), { recursive: true, force: true });
    }
  });
  if (!todo.pictures.length && !todo.attachments.length) return counts;
  if (counts.freeBytes < counts.bytes + KEEP_FREE_BYTES) throw new Error(`the files take ${counts.bytes} bytes and the disk has ${counts.freeBytes} free: ${KEEP_FREE_BYTES} must stay free`);
  let steps = 0;
  const step = () => o.onStep?.(++steps);
  const uploads = path.join(cellData, 'uploads');
  const imports = path.join(cellData, 'attachments', IMPORT_DIR);
  const now = (o.now ?? new Date()).toISOString();
  const stage = path.join(cellData, `${STAGE_PREFIX}${process.pid}`);
  asOwner(() => {
    fs.mkdirSync(path.join(stage, 'import'), { recursive: true, mode: 0o700 });
    // Written before any takes its place: a run cut off half way can be undone too.
    const run: CopiedRun = { at: now, pictures: Object.fromEntries(todo.pictures.map((p) => [p.rel, p.size])), attachments: todo.attachments.map((a) => a.rec.id) };
    writeWhole(path.join(cellData, COPIED_FILE), { runs: [...readRuns(cellData), run] });
  });
  step();
  /** False when this one file is damaged. */
  const copied = (src: string, dst: string, sha256?: string) => {
    try {
      copyVerified(src, dst, asOwner, sha256);
      return true;
    } catch (e) {
      if (e instanceof DamagedFile) return false;
      throw e;
    }
  };
  try {
    const tmp = path.join(stage, 'picture');
    for (const p of todo.pictures) {
      const dst = path.join(uploads, p.rel);
      if (!copied(p.src, tmp)) {
        counts.damaged++;
        continue;
      }
      step();
      asOwner(() => {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        try {
          // A link, unlike a rename, never takes the place of a file the cell wrote just now.
          fs.linkSync(tmp, dst);
          counts.copied.pictures++;
          step();
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
        fs.rmSync(tmp);
      });
    }
    const staged = new Map<string, boolean>();
    const taken: AttachmentRecord[] = [];
    for (const { rec, src } of todo.attachments) {
      if (!staged.has(rec.sha256)) staged.set(rec.sha256, copied(src, path.join(stage, 'import', rec.sha256), rec.sha256));
      step();
      // Used now, so that the cell's retention counts its days from the copy.
      if (staged.get(rec.sha256)) taken.push({ ...rec, lastUsedAt: now });
      else counts.damaged++;
    }
    if (taken.length) {
      asOwner(() => {
        writeWhole(path.join(stage, 'import', IMPORT_LIST), { records: taken } satisfies AttachmentImport);
        step();
        fs.mkdirSync(imports, { recursive: true });
        // The cell sees the folder whole, by this one rename.
        fs.renameSync(path.join(stage, 'import'), path.join(imports, importName(now)));
        step();
      });
      counts.copied.attachments = taken.length;
    }
  } finally {
    asOwner(() => fs.rmSync(stage, { recursive: true, force: true }));
  }
  return counts;
}

interface UndoOptions {
  /** Runs a write as the account that owns the cell's data, and the main portal's. */
  asOwner?: AsOwner;
  asHub?: AsOwner;
  now?: Date;
}
interface Undone {
  pictures: number;
  attachments: number;
  changedSince: number;
  onlyCopy: number;
}

/**
 * Takes back what copyH4Files added: a picture still as it was copied is deleted, and the cell's store is told to forget
 * the attachments. What the main portal no longer has (h4FreeOriginals.ts) stays: the copy is the only one.
 */
export function undoH4Files(hubRoot: string, cellRoot: string, o: UndoOptions = {}): Undone {
  // free-originals must not delete the main portal's file while this deletes the copy.
  const release = lockMedia([[path.join(hubRoot, 'data'), o.asHub], [path.join(cellRoot, 'data'), o.asOwner]], 'undo-copy-files');
  try {
    return undo(hubRoot, cellRoot, o);
  } finally {
    release();
  }
}

function undo(hubRoot: string, cellRoot: string, o: UndoOptions): Undone {
  const asOwner: AsOwner = o.asOwner ?? ((fn) => fn());
  const cellData = path.join(cellRoot, 'data');
  const now = (o.now ?? new Date()).toISOString();
  const n = { pictures: 0, attachments: 0, changedSince: 0, onlyCopy: 0 };
  const sources = [path.join(hubRoot, 'data'), path.join(hubRoot, 'data', RECOVERED_DIR)];
  if (entries(path.join(sources[0], 'attachments', IMPORT_DIR), 'dirs').some((d) => !d.startsWith('.') && d.endsWith(FREED_SUFFIX))) throw new Error('the main portal is just dropping its originals: run this again in a few minutes');
  const originals = new Set(sources.flatMap((d) => records(d, 'the main portal').filter((r) => plainSize(blobOf(d, r.sha256)) === r.size).map((r) => r.id)));
  return asOwner(() => {
    const runs = readRuns(cellData);
    const open = runs.filter((r) => !r.undone);
    const listed = [...new Set(open.flatMap((r) => r.attachments))].filter((id) => ATTACHMENT_ID.test(id));
    const forget = listed.filter((id) => originals.has(id));
    const own = new Set(records(cellData, 'the cell').map((r) => r.id));
    n.onlyCopy += listed.filter((id) => !originals.has(id) && own.has(id)).length;
    const pictures = new Map(open.flatMap((r) => Object.entries(r.pictures)));
    for (const [rel, size] of pictures) {
      if (!/^[\w-]+\/[\w-]+\.[\w-]+$/.test(rel) && !(/^[\w-]+\//.test(rel) && rel.split('/').slice(1).join('/') === TOMBSTONE)) continue;
      const file = path.join(cellData, 'uploads', rel);
      const is = plainSize(file);
      if (is === undefined) continue;
      if (is !== size) n.changedSince++;
      else if (!sources.some((d) => plainSize(path.join(d, 'uploads', rel)) === size)) n.onlyCopy++;
      else {
        fs.rmSync(file);
        n.pictures++;
      }
    }
    if (forget.length) {
      const imports = path.join(cellData, 'attachments', IMPORT_DIR);
      const name = `${importName(now)}-undo`;
      fs.mkdirSync(path.join(imports, `.${name}`), { recursive: true });
      writeWhole(path.join(imports, `.${name}`, IMPORT_LIST), { forget } satisfies AttachmentImport);
      fs.renameSync(path.join(imports, `.${name}`), path.join(imports, name));
      n.attachments = forget.length;
    }
    if (open.length) writeWhole(path.join(cellData, COPIED_FILE), { runs: runs.map((r) => (r.undone ? r : { ...r, undone: now })) });
    return n;
  });
}

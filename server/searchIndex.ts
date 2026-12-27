// The transcript search index (w5111). search_transcripts read and tested every line of every transcript on each call:
// 4,058 transcripts took about 61 s on the live portal (2026-11-22, a query that matched nothing), and its 20 ms slices
// held the event loop for seconds a minute (stall profiles). The index keeps no text: it cuts each transcript into
// chunks of about CHUNK_BYTES at line ends, and keeps for each chunk its byte range, the times of its first and last
// events, and a signature of the three-character runs (trigrams) its lower-cased text holds. A search reads only the
// chunks in its time window whose signature holds every trigram of its words, newest chunk first, and stops once the
// newest `limit` matches are found. Each line it reads is tested exactly as before (searchText.ts matchLine), so a
// signature can only let a chunk through that holds no match (a false positive), never drop one that does.
//
// It runs in a worker thread (server/searchWorker.ts) and is rebuilt there when the portal starts; files are only ever
// appended to, rewritten whole by a rename (Store.amend) or compressed (server/dataGuard.ts), and each is caught by its
// size, inode, modification time and the bytes before where the index stopped.
//
// Files are read a piece at a time (server/filePieces.ts, w11540), so the build holds a few MB whatever a transcript's size.
import fs from 'node:fs';
import path from 'node:path';
import type { TranscriptEvent } from '../shared/types.ts';
import { filePieces, lineBlocks } from './filePieces.ts';
import { matchLine, prefilterParts, searchableText, snippet } from './searchText.ts';

/** A chunk's size: one line longer than that is a chunk of its own. */
export const CHUNK_BYTES = 1 << 20;
/** A signature is built in this many bits, then folded to about twice the trigrams it holds (at most a third of its bits set). */
const SCRATCH_BITS = 1 << 20;
const MIN_BITS = 1 << 10;
/** The bytes before the indexed end that must still be there for the index of a grown file to be kept. */
const TAIL = 64;
/** The chunks a search takes from a compressed transcript in one pass over it: more are taken in another pass. */
const GZ_TAKE_BYTES = 64 << 20;
/** Such chunks kept while one search runs, each until it is read. */
const GZ_CACHE_BYTES = 128 << 20;
/** The early stop leaves a second for times written in other forms ("…:00Z" against "…:00.123Z"). */
const STOP_MARGIN_MS = 1000;

interface Chunk {
  start: number;
  end: number;
  /** Event times in ms; an event whose time does not parse makes them -Infinity and Infinity (it passes every window). */
  minT: number;
  maxT: number;
  bits: Uint32Array;
}

interface FileEntry {
  id: string;
  name: string;
  gz: boolean;
  ino: number;
  size: number;
  mtimeMs: number;
  /** Bytes of the (decompressed) content indexed: always at a line end. */
  indexed: number;
  tail: Buffer;
  chunks: Chunk[];
}

export interface IndexQuery {
  words: string[];
  sessionIds?: string[];
  since: number;
  until: number;
  limit: number;
}

/** A match before it is masked and named on the main thread. */
export interface RawHit {
  sessionId: string;
  seq: number;
  t: string;
  kind: TranscriptEvent['kind'];
  snippet: string;
}

export interface IndexStats {
  files: number;
  chunks: number;
  /** Text bytes indexed (decompressed). */
  bytes: number;
  /** Bytes the signatures and ranges take in memory. */
  indexBytes: number;
}

export interface IndexSearchResult {
  hits: RawHit[];
  /** Transcripts with a chunk in the time window and the session filter. */
  scanned: number;
  chunksRead: number;
  bytesRead: number;
  refreshMs: number;
  searchMs: number;
  stats: IndexStats;
}

function hash3(a: number, b: number, c: number): number {
  let h = Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca77) ^ Math.imul(c, 0xc2b2ae3d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return h >>> 0;
}

function popcount(x: number): number {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0xff;
}

/** The trigram hashes of each prefilter part of three or more characters. Exported for tests. */
export function probesOf(words: string[]): number[] {
  const out = new Set<number>();
  for (const p of prefilterParts(words)) for (let i = 0; i + 2 < p.length; i++) out.add(hash3(p.charCodeAt(i), p.charCodeAt(i + 1), p.charCodeAt(i + 2)));
  return [...out];
}

const has = (bits: Uint32Array, h: number) => {
  const i = h & (bits.length * 32 - 1);
  return (bits[i >>> 5] & (1 << (i & 31))) !== 0;
};

/** An event line's time: the one top-level "t" when it appears once (a JSON string value can't hold it unescaped), else parsed. */
function lineTime(line: string): number | undefined {
  const i = line.indexOf('"t":"');
  if (i >= 0 && line.indexOf('"t":"', i + 5) < 0) {
    const j = line.indexOf('"', i + 5);
    if (j > 0) return Date.parse(line.slice(i + 5, j));
  }
  try {
    const e = JSON.parse(line) as { t?: unknown };
    return Date.parse(e.t as string);
  } catch {
    return undefined; // a torn line: search skips it too
  }
}

/** The last TAIL bytes of `a` followed by `b`, copied, so the piece they came from is not kept. */
const tailOf = (a: Buffer, b: Buffer) =>
  b.length >= TAIL ? Buffer.from(b.subarray(b.length - TAIL)) : Buffer.concat([a.subarray(Math.max(0, a.length + b.length - TAIL)), b]);

/** One refresh or search at a time: a caller waits for the last one (server/searchWorker.ts queues them). */
export class TranscriptIndex {
  private readonly files = new Map<string, FileEntry>();
  private readonly scratch = new Uint32Array(SCRATCH_BITS / 32);

  readonly dir: string;
  /** The size a chunk is cut at; smaller in tests, so a small made-up corpus has many chunks. */
  readonly chunkBytes: number;
  constructor(dir: string, chunkBytes = CHUNK_BYTES) {
    this.dir = dir;
    this.chunkBytes = chunkBytes;
  }

  /** Bring the index up to date with the folder: new and grown transcripts are indexed, gone ones dropped. */
  async refresh(): Promise<void> {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((f) => f.endsWith('.jsonl') || f.endsWith('.jsonl.gz'));
    } catch {
      this.files.clear();
      return;
    }
    const all = new Set(names);
    const seen = new Set<string>();
    for (const name of names) {
      const id = name.replace(/\.jsonl(\.gz)?$/, '');
      const gz = name.endsWith('.gz');
      // Both files at once (a session resumed since the guard compressed it): the plain one is newer and holds the compressed one's events too.
      if (gz && all.has(`${id}.jsonl`)) continue;
      seen.add(id);
      try {
        await this.refreshFile(id, name, gz);
      } catch {
        this.files.delete(id); // gone or unreadable mid-way: as search skipped it before
      }
    }
    for (const id of this.files.keys()) if (!seen.has(id)) this.files.delete(id);
  }

  private async refreshFile(id: string, name: string, gz: boolean): Promise<void> {
    const file = path.join(this.dir, name);
    const st = fs.statSync(file);
    const old = this.files.get(id);
    if (old && old.name === name && old.ino === st.ino && old.size === st.size && old.mtimeMs === st.mtimeMs) return;
    const entry: FileEntry = { id, name, gz, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, indexed: 0, tail: Buffer.alloc(0), chunks: [] };
    // The common case, a plain transcript appended to: only its new bytes are read. And one compressed, or its compressed file
    // unpacked again (a resumed session): the same bytes, so the chunks already built stay. A plain file that changed without
    // growing was rewritten: every chunk is built again.
    const grown = old && !gz && !old.gz && old.ino === st.ino && st.size > old.size && old.indexed <= st.size;
    const next = (old && (grown || gz !== old.gz) && (await this.indexFrom(entry, file, old))) || (await this.indexFrom(entry, file));
    this.files.set(id, next!);
  }

  /**
   * Index `file` up to its last line end. With `old`, its chunks are kept and only what follows them is indexed; undefined
   * when the bytes before where it stopped are no longer the same.
   */
  private async indexFrom(entry: FileEntry, file: string, old?: FileEntry): Promise<FileEntry | undefined> {
    const last = old?.chunks.at(-1);
    // A short last chunk is indexed again with what follows it.
    const chunks = !old ? [] : last && last.end - last.start < this.chunkBytes ? old.chunks.slice(0, -1) : [...old.chunks];
    const base = chunks.at(-1)?.end ?? 0;
    const from = entry.gz ? 0 : Math.max(0, base - TAIL);
    const check = Buffer.alloc(old?.tail.length ?? 0);
    const checkAt = (old?.indexed ?? 0) - check.length;
    let pos = from;
    let same = check.length === 0;
    let tail: Buffer = Buffer.alloc(0);
    // The file's pieces from `base` on; those before it only give the tail and the check.
    const fresh = async function* () {
      for await (const p of filePieces(file, entry.gz ? { gz: true } : { start: from, end: entry.size })) {
        const at = pos;
        pos += p.length;
        if (!same) {
          if (pos > checkAt && at < checkAt + check.length) p.copy(check, Math.max(0, at - checkAt), Math.max(0, checkAt - at), checkAt + check.length - at);
          if (pos >= checkAt + check.length) {
            if (!check.equals(old!.tail)) return;
            same = true;
          }
        }
        if (at < base) tail = tailOf(tail, p.subarray(0, base - at));
        if (pos > base) yield p.subarray(Math.max(0, base - at));
      }
    };
    let s = base;
    for await (const block of lineBlocks(fresh(), this.chunkBytes)) {
      const end = block.lastIndexOf(0x0a) + 1;
      if (!end) break; // a last line still being written
      chunks.push(this.chunk(block, 0, end, s));
      tail = tailOf(tail, block.subarray(0, end));
      s += end;
    }
    return same ? { ...entry, chunks, indexed: s, tail } : undefined;
  }

  private chunk(buf: Buffer, s: number, e: number, base: number): Chunk {
    const raw = buf.toString('utf8', s, e);
    let minT = Infinity;
    let maxT = -Infinity;
    for (let i = 0; i < raw.length; ) {
      let j = raw.indexOf('\n', i);
      if (j < 0) j = raw.length;
      if (j > i) {
        const t = lineTime(raw.slice(i, j));
        if (t !== undefined) {
          if (Number.isNaN(t)) {
            minT = -Infinity;
            maxT = Infinity;
          } else {
            if (t < minT) minT = t;
            if (t > maxT) maxT = t;
          }
        }
      }
      i = j + 1;
    }
    const lower = raw.toLowerCase();
    const sc = this.scratch;
    sc.fill(0);
    const mask = SCRATCH_BITS - 1;
    let a = lower.charCodeAt(0);
    let b = lower.charCodeAt(1);
    for (let i = 2; i < lower.length; i++) {
      const c = lower.charCodeAt(i);
      const h = hash3(a, b, c) & mask;
      sc[h >>> 5] |= 1 << (h & 31);
      a = b;
      b = c;
    }
    let n = 0;
    for (let i = 0; i < sc.length; i++) if (sc[i]) n += popcount(sc[i]);
    let m = MIN_BITS;
    while (m < 2 * n && m < SCRATCH_BITS) m *= 2;
    const bits = new Uint32Array(m / 32);
    const wm = bits.length - 1;
    for (let i = 0; i < sc.length; i++) if (sc[i]) bits[i & wm] |= sc[i];
    return { start: base + s, end: base + e, minT, maxT, bits };
  }

  stats(): IndexStats {
    let chunks = 0;
    let bytes = 0;
    let indexBytes = 0;
    for (const f of this.files.values()) {
      chunks += f.chunks.length;
      bytes += f.indexed;
      indexBytes += 200 + f.tail.length;
      for (const c of f.chunks) indexBytes += 64 + c.bits.byteLength;
    }
    return { files: this.files.size, chunks, bytes, indexBytes };
  }

  /** Refresh, then search: the newest `limit` matches, newest first. */
  async search(q: IndexQuery): Promise<IndexSearchResult> {
    const t0 = performance.now();
    await this.refresh();
    const t1 = performance.now();
    const { words, since, until } = q;
    const limit = Math.min(Math.max(q.limit, 1), 500);
    const parts = prefilterParts(words);
    const probes = probesOf(words);
    const ids = q.sessionIds ? new Set(q.sessionIds) : undefined;
    const todo: { f: FileEntry; c: Chunk }[] = [];
    let scanned = 0;
    for (const f of this.files.values()) {
      if (ids && !ids.has(f.id)) continue;
      let inWindow = false;
      for (const c of f.chunks) {
        if (c.maxT < since || c.minT > until) continue;
        inWindow = true;
        if (probes.every((h) => has(c.bits, h))) todo.push({ f, c });
      }
      if (inWindow) scanned++;
    }
    todo.sort((x, y) => y.c.maxT - x.c.maxT || (x.f.id < y.f.id ? -1 : x.f.id > y.f.id ? 1 : x.c.start - y.c.start));
    let hits: RawHit[] = [];
    const byTime = (a: RawHit, b: RawHit) => b.t.localeCompare(a.t);
    const gz = { chunks: new Map<Chunk, Buffer>(), bytes: 0 };
    // Each compressed transcript's chunks to read, in the order they are read.
    const gzTodo = new Map<FileEntry, Chunk[]>();
    for (const { f, c } of todo) if (f.gz) gzTodo.set(f, [...(gzTodo.get(f) ?? []), c]);
    let chunksRead = 0;
    let bytesRead = 0;
    for (const { f, c } of todo) {
      if (hits.length >= limit) {
        hits.sort(byTime);
        hits = hits.slice(0, limit);
        if (c.maxT < Date.parse(hits[limit - 1].t) - STOP_MARGIN_MS) break;
      }
      let raw: string;
      try {
        raw = f.gz ? await this.readGz(f, c, gzTodo.get(f)!, gz) : this.read(f, c);
      } catch {
        continue;
      }
      chunksRead++;
      bytesRead += c.end - c.start;
      for (const line of raw.split('\n')) {
        const e = matchLine(line, words, parts, since, until);
        if (!e) continue;
        hits.push({ sessionId: f.id, seq: e.seq, t: e.t, kind: e.kind, snippet: snippet(searchableText(e) ?? '', words) });
      }
    }
    hits.sort(byTime);
    return { hits: hits.slice(0, limit), scanned, chunksRead, bytesRead, refreshMs: t1 - t0, searchMs: performance.now() - t1, stats: this.stats() };
  }

  private read(f: FileEntry, c: Chunk): string {
    const buf = Buffer.alloc(c.end - c.start);
    const fd = fs.openSync(path.join(this.dir, f.name), 'r');
    try {
      fs.readSync(fd, buf, 0, buf.length, c.start);
    } finally {
      fs.closeSync(fd);
    }
    return buf.toString('utf8');
  }

  /**
   * One chunk of a compressed transcript. The pass that unzips it for `c` also takes the chunks the search reads after it
   * (`todo`), up to GZ_TAKE_BYTES, and keeps those only.
   */
  private async readGz(f: FileEntry, c: Chunk, todo: Chunk[], held: { chunks: Map<Chunk, Buffer>; bytes: number }): Promise<string> {
    if (!held.chunks.has(c)) {
      const take: Chunk[] = [];
      let bytes = 0;
      for (let i = todo.indexOf(c); i < todo.length && (!take.length || bytes + todo[i].end - todo[i].start <= GZ_TAKE_BYTES); i++) {
        take.push(todo[i]);
        bytes += todo[i].end - todo[i].start;
      }
      for (const [k, v] of held.chunks) {
        if (held.bytes + bytes <= GZ_CACHE_BYTES) break;
        held.chunks.delete(k);
        held.bytes -= v.length;
      }
      take.sort((a, b) => a.start - b.start);
      const got = take.map((k) => Buffer.alloc(k.end - k.start));
      let at = 0;
      let first = 0;
      for await (const p of filePieces(path.join(this.dir, f.name), { gz: true })) {
        const end = at + p.length;
        for (let i = first; i < take.length && take[i].start < end; i++) {
          p.copy(got[i], Math.max(0, at - take[i].start), Math.max(0, take[i].start - at), Math.min(p.length, take[i].end - at));
          if (take[i].end <= end) first = i + 1;
        }
        at = end;
        if (first === take.length) break;
      }
      if (first < take.length) throw new Error('shorter than indexed'); // changed since the refresh: skipped, as a torn read was
      for (let i = 0; i < take.length; i++) {
        if (held.chunks.has(take[i])) continue;
        held.chunks.set(take[i], got[i]);
        held.bytes += got[i].length;
      }
    }
    const buf = held.chunks.get(c)!;
    held.chunks.delete(c); // each chunk is read once in a search
    held.bytes -= buf.length;
    return buf.toString('utf8');
  }
}

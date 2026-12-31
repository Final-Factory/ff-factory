// w11651: which of a list of files anything the main portal keeps still names. h4FreeOriginals.ts deletes a file only when
// nothing does, so this looks for each file's own key (a picture's id, an attachment's id, a report file's name) in every byte
// of the main portal's data and of its agents' own histories, in any case and whatever stands around it: a link, a path on the
// disk, an escaped line in JSON, a bare name. A word that only looks like the name keeps the file; that costs disk, nothing else.
// Not found: a name whose plain letters, digits, `_`, `-` or `.` are themselves encoded (`%2D`, `\u002d`, `&#45;`). Neither
// encodeURIComponent, JSON nor the portal's own HTML writes them so.
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { lstat, RECOVERED_DIR, reviewRefs } from './h4Files.ts';

/** Who names a file: the main portal itself; only a chat that moved to Final Factory; only an agent's own history, which no page shows. */
export const NAMED_BY = ['portal', 'moved', 'agent'] as const;
export type NamedBy = (typeof NAMED_BY)[number];

/** In the main portal's data, but not its text: the files themselves with their index, old backups, and what this tool writes. */
const NOT_TEXT = ['uploads', 'attachments', 'backups', RECOVERED_DIR, 'h4-duplicates'];
const PIECE = 1024 * 1024;
/** A history that only grew is read from this far before its old end. */
const AGAIN = 64 * 1024;
/** A picture's id is random: this much of it tells it from any other. */
const KEY_CHARS = 24;
/** Report files that are text and may show or link others. */
const REVIEW_TEXT = /\.(html?|md|txt|json|csv|svg|css|m?js)$/i;

// ---------------------------------------------------------------- many keys at once (Aho-Corasick)

/** 0: no character of a key. Upper case counts as lower. */
const CLASS = new Uint8Array(256);
let classes = 1;
for (const c of 'abcdefghijklmnopqrstuvwxyz') CLASS[c.charCodeAt(0)] = CLASS[c.toUpperCase().charCodeAt(0)] = classes++;
for (const c of '0123456789_-.') CLASS[c.charCodeAt(0)] = classes++;

export class KeySearch {
  private readonly next: Int32Array;
  /** The key that ends at a node, and the nearest shorter node where another does. */
  private readonly key: Int32Array;
  private readonly also: Int32Array;
  readonly keys: string[];

  constructor(keys: Iterable<string>) {
    this.keys = [...new Set([...keys].map((k) => k.toLowerCase()))].filter(Boolean);
    const nodes = 1 + this.keys.reduce((n, k) => n + k.length, 0);
    this.next = new Int32Array(nodes * classes);
    this.key = new Int32Array(nodes).fill(-1);
    this.also = new Int32Array(nodes);
    let used = 1;
    this.keys.forEach((k, i) => {
      let at = 0;
      for (const ch of k) {
        const c = CLASS[ch.charCodeAt(0)];
        if (!c) throw new Error(`no key: ${k}`);
        at = this.next[at * classes + c] ||= used++;
      }
      this.key[at] = i;
    });
    const fall = new Int32Array(nodes);
    const queue: number[] = [];
    for (let c = 1; c < classes; c++) if (this.next[c]) queue.push(this.next[c]);
    for (let q = 0; q < queue.length; q++) {
      const at = queue[q];
      const back = fall[at];
      this.also[at] = this.key[back] >= 0 ? back : this.also[back];
      for (let c = 1; c < classes; c++) {
        const to = this.next[at * classes + c];
        const other = this.next[back * classes + c];
        if (to) {
          fall[to] = other;
          queue.push(to);
        } else this.next[at * classes + c] = other;
      }
    }
  }

  /** Reads on from `at` (0 to begin) and hands over each key found; returns where to go on with the next piece. */
  feed(b: Uint8Array, at: number, found: (key: string) => void): number {
    const { next, key, also } = this;
    for (let i = 0; i < b.length; i++) {
      at = next[at * classes + CLASS[b[i]]];
      if (key[at] >= 0) found(this.keys[key[at]]);
      for (let n = also[at]; n; n = also[n]) found(this.keys[key[n]]);
    }
    return at;
  }
}

/** The longest part of a file's name that every way to write it (a link, JSON) leaves as it is. */
export function keyOf(name: string): string {
  const parts = name.match(/[A-Za-z0-9_.-]+/g) ?? [];
  return parts.reduce((a, b) => (b.length > a.length ? b : a), '');
}
export const pictureKey = (id: string) => id.slice(0, KEY_CHARS);

// ---------------------------------------------------------------- the main portal's text

interface Seen {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}

export class HubNames {
  private readonly search: KeySearch;
  private readonly seen = new Map<string, Seen>();
  private readonly found = new Map<string, Set<NamedBy>>();
  private readonly refs: Record<NamedBy, Set<string>> = { portal: new Set(), moved: new Set(), agent: new Set() };
  private readonly broken = new Set<string>();
  /** How many keys each file was the first to name. */
  readonly firstIn = new Map<string, number>();
  private readonly hubRoot: string;
  private readonly cellRoot: string;
  private readonly moved: (session: string) => boolean;
  private readonly reviewText: (rel: string) => boolean;

  constructor(hubRoot: string, cellRoot: string, keys: Iterable<string>, moved: (session: string) => boolean, reviewText: (rel: string) => boolean = () => true) {
    this.hubRoot = hubRoot;
    this.cellRoot = cellRoot;
    this.moved = moved;
    this.reviewText = reviewText;
    this.search = new KeySearch(keys);
  }

  /** Files that could not be read to their end: what they name is unknown. */
  get unreadable(): string[] {
    return [...this.broken];
  }

  by(key: string): ReadonlySet<NamedBy> {
    return this.found.get(key.toLowerCase()) ?? new Set();
  }
  reviewRefs(who: NamedBy): ReadonlySet<string> {
    return this.refs[who];
  }

  /** Reads what is new or changed since the last call. What was found once stays found. */
  async refresh(): Promise<void> {
    // A history is packed or renamed while the portal runs: a listing with a file that then was not there is made again.
    for (let i = 0; i < 10; i++) {
      let missed = false;
      for (const [file, who] of this.files()) if (!(await this.read(file, who))) missed = true;
      if (!missed) return;
    }
    throw new Error("the main portal's files change too fast to be read: run this again later");
  }

  private *files(): Generator<[string, NamedBy]> {
    const visited = new Set<string>();
    const data = path.join(this.hubRoot, 'data');
    const no = new Set([...NOT_TEXT.map((d) => path.join(data, d)), this.cellRoot].filter((d) => lstat(d)).map((d) => fs.realpathSync(d)));
    // A link is followed: what it leads to is shown by the portal too.
    const walk = function* (at: string): Generator<string> {
      let real: string;
      let st: fs.Stats;
      try {
        real = fs.realpathSync(at);
        st = fs.statSync(real);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw e;
      }
      if (visited.has(real) || no.has(real)) return;
      visited.add(real);
      if (st.isFile()) yield at;
      else if (st.isDirectory()) for (const name of fs.readdirSync(real).sort()) yield* walk(path.join(at, name));
    };
    const transcripts = path.join(data, 'transcripts') + path.sep;
    const agents = path.join(data, 'agy-home') + path.sep;
    for (const f of walk(data)) {
      const sid = f.startsWith(transcripts) ? /^([^/\\]+?)\.jsonl(\.gz(\.tail)?)?$/.exec(f.slice(transcripts.length))?.[1] : undefined;
      yield [f, sid && this.moved(sid) ? 'moved' : f.startsWith(agents) ? 'agent' : 'portal'];
    }
    const review = path.join(this.hubRoot, 'review');
    for (const f of walk(review)) if (REVIEW_TEXT.test(f) && this.reviewText(path.relative(review, f).split(path.sep).join('/'))) yield [f, 'portal'];
    for (const dir of [path.join('home', '.claude'), 'agents']) for (const f of walk(path.join(this.hubRoot, dir))) yield [f, 'agent'];
  }

  /** False when the file is gone. */
  private async read(file: string, who: NamedBy): Promise<boolean> {
    let st: fs.BigIntStats;
    try {
      st = fs.statSync(file, { bigint: true });
    } catch {
      return false;
    }
    const was = this.seen.get(file);
    if (was && was.ino === st.ino && was.size === st.size && was.mtimeNs === st.mtimeNs) return true;
    const grew = was && was.ino === st.ino && st.size > was.size && /\.(jsonl|tail)$/.test(file);
    let at = 0;
    let held = '';
    let n = 0;
    const each = (b: Buffer) => {
      at = this.search.feed(b, at, (key) => {
        const by = this.found.get(key);
        if (by) return void by.add(who);
        this.found.set(key, new Set([who]));
        n++;
      });
      const text = held + b.toString('latin1');
      // Not through the middle of a path.
      let end = text.length;
      while (end > 0 && text.length - end < 4000 && !/[\s"'`<>()|?&#*,;[\]{}]/.test(text[end - 1])) end--;
      if (text.length - end >= 4000) end = text.length;
      reviewRefs(text.slice(0, end), this.refs[who]);
      held = text.slice(end);
    };
    const take = async (source: AsyncIterable<Buffer>) => {
      for await (const b of source) each(b);
    };
    try {
      const raw = fs.createReadStream(file, { highWaterMark: PIECE, start: grew ? Math.max(0, Number(was.size) - AGAIN) : 0 });
      if (file.endsWith('.gz')) await pipeline(raw, zlib.createGunzip({ chunkSize: PIECE }), take);
      else await pipeline(raw, take);
      reviewRefs(held, this.refs[who]);
      this.broken.delete(file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return false;
      if (!code?.startsWith('Z_')) throw e;
      this.broken.add(file);
    }
    if (n) this.firstIn.set(file, (this.firstIn.get(file) ?? 0) + n);
    this.seen.set(file, { ino: st.ino, size: st.size, mtimeNs: st.mtimeNs });
    return true;
  }
}

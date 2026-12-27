// w10944: what a packed player's archive may hold, checked from its tar headers before tar unpacks anything.
//
// packPlayer (machine/playerCache.ts) packs exactly `build-manifest.json` and `player/` with the computer's own tar: GNU tar
// on Linux, bsdtar on macOS and Windows. This reads the headers both write (ustar, GNU long names, pax) itself, so the
// answer is the same on every OS whatever that tar would do with a bad member. Anything it does not know is refused.

import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Writable } from 'node:stream';
import { createGunzip } from 'node:zlib';

const BLOCK = 512;
/** The most a long name or pax header may hold: a path is far shorter. */
const MAX_META = 1024 * 1024;
/** The only top-level members; bsdtar on a Mac adds a `._` file beside one that has extended attributes. */
const TOP = new Set(['build-manifest.json', 'player', '._build-manifest.json', '._player']);

type Kind = 'file' | 'dir' | 'symlink' | 'hardlink';
export interface Member {
  name: string;
  kind: Kind;
  link: string;
}

const refuse = (why: string): never => {
  throw new Error(`the packed player was refused: ${why}`);
};
const show = (s: string) => JSON.stringify(s.length > 120 ? `${s.slice(0, 120)}…` : s);

/** The parts of a member's path or a link's target, "." left out; refused when absolute or not one plain path on every OS. */
function parts(p: string, what: string): string[] {
  if (!p || p.includes('\0')) refuse(`${what} has no usable path`);
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) refuse(`${what} ${show(p)} is an absolute path`);
  // Windows reads a backslash as a folder and a colon as a stream of the file before it.
  if (/[\\:]/.test(p)) refuse(`${what} ${show(p)} has a backslash or a colon`);
  const out = p.split('/').filter((x) => x && x !== '.');
  // Windows drops trailing dots and spaces, so ".. " is ".." there.
  for (const x of out) if (x !== '..' && /^[. ]+$/.test(x)) refuse(`${what} ${show(p)} has a part of dots and spaces only`);
  return out;
}

/** One spelling for the names a case-insensitive or Unicode-normalizing disk (Windows, macOS) takes as the same. */
const fold = (p: string[]) => p.map((x) => x.replace(/[. ]+$/, '') || x).join('/').normalize('NFKD').toLowerCase();

/** Refuses the archive unless every member, and every link's target, stays inside the entry it is unpacked to. */
export function checkMembers(members: readonly Member[]): void {
  const seen = new Map<string, Kind>();
  const all = members.map((m) => {
    const p = parts(m.name, 'member');
    if (p.includes('..')) refuse(`member ${show(m.name)} has a parent path`);
    if (!p.length || !TOP.has(p[0])) refuse(`member ${show(m.name)} is not build-manifest.json or in player/`);
    if (p.length === 1 && m.kind !== (p[0] === 'player' ? 'dir' : 'file')) refuse(`member ${show(m.name)} is a ${m.kind}`);
    const key = fold(p);
    const before = seen.get(key);
    if (before && !(before === 'dir' && m.kind === 'dir')) refuse(`member ${show(m.name)} is there twice`);
    seen.set(key, m.kind);
    return { ...m, p };
  });
  for (const m of all) {
    // Every folder above a member is a folder of the archive (tar packs each), so nothing is written through a link, wherever in the archive the link stands. So a link's folder is a real one, and a
    // target that climbs only at its start climbs real folders; each link it then passes was checked the same way.
    for (let i = 1; i < m.p.length; i++) {
      const up = seen.get(fold(m.p.slice(0, i)));
      if (up !== 'dir') refuse(`member ${show(m.name)} is under ${up ? `a ${up}` : 'a folder the archive does not hold'}`);
    }
    if (m.kind === 'symlink') {
      const to = parts(m.link, `the link ${show(m.name)} to`);
      const first = to.findIndex((x) => x !== '..');
      const ups = first < 0 ? to.length : first;
      if (to.slice(ups).includes('..')) refuse(`the link ${show(m.name)} to ${show(m.link)} has a parent path inside it`);
      // The folder of player/a/b is 2 deep: one step up is player/, two is the entry itself.
      if (ups > m.p.length - 1) refuse(`the link ${show(m.name)} to ${show(m.link)} leaves the entry`);
    }
    if (m.kind === 'hardlink') {
      const to = parts(m.link, `the link ${show(m.name)} to`);
      if (to.includes('..') || seen.get(fold(to)) !== 'file') refuse(`the link ${show(m.name)} to ${show(m.link)} is not to a file of the archive`);
    }
  }
}

function text(b: Buffer): string {
  const end = b.indexOf(0);
  return b.toString('utf8', 0, end < 0 ? b.length : end);
}

/** A header's number: octal text, or base-256 (GNU, for files of 8 GB and more). */
function num(b: Buffer): number {
  let n = 0;
  if (b[0] === 0x80) {
    for (const x of b.subarray(1)) n = n * 256 + x;
  } else {
    const s = text(b).trim();
    if (!/^[0-7]*$/.test(s)) refuse('a header of it is damaged');
    n = s ? parseInt(s, 8) : 0;
  }
  return Number.isSafeInteger(n) ? n : refuse('a header of it is damaged');
}

/** The records of a pax header: "<length> <key>=<value>\n". */
function pax(b: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (let at = 0; at < b.length; ) {
    const sp = b.indexOf(0x20, at);
    const digits = sp < 0 ? '' : b.toString('latin1', at, sp);
    const end = at + Number(digits);
    if (!/^[1-9]\d{0,6}$/.test(digits) || end > b.length || end <= sp || b[end - 1] !== 0x0a) refuse('a pax header of it is damaged');
    const rec = b.toString('utf8', sp + 1, end - 1);
    const eq = rec.indexOf('=');
    const key = rec.slice(0, eq);
    if (eq < 1 || out.has(key)) refuse('a pax header of it is damaged');
    out.set(key, rec.slice(eq + 1));
    at = end;
  }
  return out;
}

/** Reads the members out of a tar stream, chunk by chunk; file contents are skipped, never kept. */
class TarHeaders extends Writable {
  readonly members: Member[] = [];
  private head: Buffer[] = [];
  private headBytes = 0;
  /** Bytes of the current member still to pass (its content and padding). */
  private skip = 0;
  /** A long name or pax header being read. */
  private meta: { type: string; size: number; left: number; got: Buffer[] } | undefined;
  private longName: string | undefined;
  private longLink: string | undefined;
  private paxed: Map<string, string> | undefined;
  private ended = false;

  override _write(chunk: Buffer, _enc: BufferEncoding, done: (e?: Error | null) => void) {
    try {
      this.take(chunk);
      done();
    } catch (e) {
      done(e as Error);
    }
  }

  override _final(done: (e?: Error | null) => void) {
    done(this.ended && !this.headBytes ? null : new Error('the packed player was refused: the archive is cut off'));
  }

  private take(chunk: Buffer) {
    let at = 0;
    while (at < chunk.length) {
      if (this.meta) {
        const n = Math.min(this.meta.left, chunk.length - at);
        this.meta.got.push(chunk.subarray(at, at + n));
        this.meta.left -= n;
        at += n;
        if (!this.meta.left) this.endMeta();
      } else if (this.skip) {
        const n = Math.min(this.skip, chunk.length - at);
        this.skip -= n;
        at += n;
      } else {
        const n = Math.min(BLOCK - this.headBytes, chunk.length - at);
        this.head.push(chunk.subarray(at, at + n));
        this.headBytes += n;
        at += n;
        if (this.headBytes === BLOCK) {
          const h = Buffer.concat(this.head);
          this.head = [];
          this.headBytes = 0;
          this.header(h);
        }
      }
    }
  }

  private endMeta() {
    const { type, size, got } = this.meta!;
    this.meta = undefined;
    const body = Buffer.concat(got).subarray(0, size);
    if (type === 'x') {
      if (this.paxed) refuse('a member of it has two pax headers');
      this.paxed = pax(body);
    } else if (type === 'L') {
      if (this.longName !== undefined) refuse('a member of it has two long names');
      this.longName = text(body);
    } else {
      if (this.longLink !== undefined) refuse('a member of it has two long links');
      this.longLink = text(body);
    }
  }

  private header(h: Buffer) {
    if (h.every((x) => x === 0)) {
      if (this.paxed || this.longName !== undefined || this.longLink !== undefined) refuse('a header of it is damaged');
      this.ended = true;
      return;
    }
    // Some tars read on past the end mark, some stop at it: nothing may follow it.
    if (this.ended) refuse('it has members after its end');
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
    if (num(h.subarray(148, 156)) !== sum) refuse('a header of it is damaged');
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    const size = num(h.subarray(124, 136));
    if (type === 'x' || type === 'L' || type === 'K') {
      if (!size || size > MAX_META) refuse('a header of it has no usable size');
      this.meta = { type, size, left: Math.ceil(size / BLOCK) * BLOCK, got: [] };
      return;
    }
    const x = this.paxed;
    if (x && (this.longName !== undefined || this.longLink !== undefined)) refuse('a member of it has a pax header and a GNU long name');
    // The ustar name prefix; GNU tar's own format ("ustar  ") keeps other things in those bytes.
    const prefix = h.toString('latin1', 257, 263) === 'ustar\0' ? text(h.subarray(345, 500)) : '';
    const short = text(h.subarray(0, 100));
    const plain = x?.get('path') ?? this.longName ?? (prefix ? `${prefix}/${short}` : short);
    // bsdtar writes a sparse file under a stand-in path, with its own name in GNU.sparse.name.
    const sparse = x?.get('GNU.sparse.name');
    const name = sparse ?? plain;
    const link = x?.get('linkpath') ?? this.longLink ?? text(h.subarray(157, 257));
    const paxSize = x?.get('size');
    if (paxSize !== undefined && !/^\d{1,15}$/.test(paxSize)) refuse('a pax header of it is damaged');
    const bytes = paxSize === undefined ? size : Number(paxSize);
    this.longName = this.longLink = this.paxed = undefined;

    const kind: Kind | undefined = type === '0' ? (name.endsWith('/') ? 'dir' : 'file') : type === '1' ? 'hardlink' : type === '2' ? 'symlink' : type === '5' ? 'dir' : undefined;
    if (!kind) return refuse(`member ${show(name)} is of type ${show(type)}, not a file, folder or link`);
    if (kind !== 'file' && bytes) refuse(`member ${show(name)} is a ${kind} with contents`);
    // The stand-in is not where the file goes, but it must be harmless to a tar that does not know the sparse name.
    if (sparse !== undefined && (parts(plain, 'member').includes('..') || !TOP.has(parts(plain, 'member')[0]))) refuse(`member ${show(plain)} is not in player/`);
    this.members.push({ name, kind, link });
    this.skip = Math.ceil(bytes / BLOCK) * BLOCK;
  }
}

/** Refuses `tarball` (a .tar.gz) unless all of it would be unpacked inside the entry's own folder. Reads it once; writes nothing. */
export async function checkPlayerArchive(tarball: string): Promise<void> {
  const tar = new TarHeaders();
  try {
    await pipeline(fs.createReadStream(tarball), createGunzip(), tar);
  } catch (e) {
    const why = (e as Error).message;
    throw why.startsWith('the packed player was refused') ? e : new Error(`the packed player was refused: it cannot be read (${why})`);
  }
  checkMembers(tar.members);
}

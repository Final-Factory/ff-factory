/**
 * What still uses a large file (w11647, docs/retention.md). Everything that can point at one becomes a token with the time its use
 * ended, or IN_USE while it lasts; a file's days count from the latest of its own time and its tokens' times.
 *
 *   s:<session>    a worker's conversation          a:<att id>    an attachment
 *   w:<request>    a request                        x:<uuid>      a picture of a chat, by its id
 *   r:<report>     a report                         t:<topic>     a review folder
 *   n:<name>       a file by its name alone         f:<folder>/<name>  a file named with its folder
 *
 * In use: whatever an open, blocked or stalled request, an unanswered question card, a worker that is not finished (its transcript
 * included), a scheduled job (timers, check-ins), a standing agent, an orchestrator's saved memory or an open request's report points
 * to. A source that cannot be read keeps every file: `unread` says which and why.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Readable } from 'node:stream';
import { WORK_OPEN, type SessionInfo, type WorkItem } from '../shared/types.ts';

export const IN_USE = Number.POSITIVE_INFINITY;

const LIVE = new Set(['running', 'starting', 'waiting_permission']);
export const workOpen = (w: Pick<WorkItem, 'status'>) => WORK_OPEN.includes(w.status) || w.status === 'stalled';
/** Finished in words this code knows; anything else counts as open. */
const CLOSED = new Set(['merged', 'done', 'rejected', 'cancelled']);

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** An id's edges: an underscore is one ("att_..._save.zip"). */
const [BEFORE, AFTER] = ['(?<![a-z0-9])', '(?![a-z0-9])'];
const POINTERS = new RegExp(`${BEFORE}(?:att_[a-z0-9]{12}|${UUID}|r\\d{1,6})${AFTER}|uploads[/\\\\]{1,4}[\\w-]{1,80}[/\\\\]{1,4}[\\w-]{1,80}|review[/\\\\]{1,4}[^\\s/\\\\"'\`()<>]{1,200}`, 'gi');

/** What the rule calls a large file (largeFiles.ts), by its extension: pictures, videos, sound, archives, documents and captures. Never text. */
export const LARGE_EXT = 'png|jpe?g|gif|webp|svg|avif|heic|bmp|tiff?|tga|exr|hdr|psd|blend|fbx|glb|pdf|mp4|m4v|webm|mov|mkv|avi|wav|mp3|ogg|opus|flac|m4a|zip|gz|tgz|xz|7z|rar|tar|zst|dmp|bin|sav|save';
const LARGE_IN_TEXT = new RegExp(`\\.(?:${LARGE_EXT})(?![\\w-])`, 'gi');
/** How far back from an extension its folder and name are looked for. */
const NAME_BACK = 330;

/** `<folder>/<name>` of the path that ends at `end`. */
function namedFile(text: string, end: number, out: Set<string>) {
  const before = text.slice(Math.max(0, end - NAME_BACK), end);
  // "\n" in JSON text is a line's end, or a Windows path's folder that starts with n: read both ways.
  for (const t of /\\[nrt]/.test(before) ? [before, before.replace(/\\[nrt]/g, '\n')] : [before]) {
    const parts = t.slice(Math.max(...['"', "'", '`', '<', '>', '|', '*', '?', '\n', '\r'].map((c) => t.lastIndexOf(c))) + 1).split(/[/\\]+/);
    const name = parts.at(-1)!.toLowerCase();
    // The folder as written, and without what stands before it ("[art-refs/a.png]", "pics:art-refs/a.png", "a.png,art-refs/b.png").
    const last = parts.at(-2)?.toLowerCase();
    for (const folder of last ? [last.split(/[\s()=]/).at(-1), last.split(/[^a-z0-9._-]/).at(-1)] : []) if (folder) out.add(`f:${folder}/${name}`);
    // The page finds a picture by its name alone in any review folder (reviewMedia.ts nameIn). Where the name starts is not known
    // when it may hold spaces: its last words, each start of them. One written in its review folder means that one only.
    if (/(?:^|[^a-z0-9._-])review$/i.test(parts.at(-3) ?? '')) continue;
    const starts = [...name.matchAll(/(?<=^|[^a-z0-9._-])[a-z0-9._-]/g)].slice(-5);
    for (const s of starts) out.add(`n:${name.slice(s.index)}`);
  }
}

/** Every token a text points at. Percent-encoded paths (a link to /api/image?path=...) are read decoded too. */
export function pointers(text: string, out: Set<string> = new Set()): Set<string> {
  for (const [m] of text.matchAll(POINTERS)) {
    const v = m.toLowerCase();
    if (v.startsWith('att_')) out.add(`a:${v}`);
    else if (/^r\d+$/.test(v)) out.add(`r:${v}`);
    else if (/^uploads[/\\]/.test(v)) out.add(`x:${v.split(/[/\\]+/)[2]}`);
    else if (/^review[/\\]/.test(v)) {
      // As written, up to the first character no topic has, and without a sentence's end ("in review/w12-art.").
      const topic = v.split(/[/\\]+/)[1];
      const plain = /^[a-z0-9._-]*/.exec(topic)![0];
      for (const t of [topic, plain, plain.replace(/[._-]+$/, '')]) if (t) out.add(`t:${t}`);
    } else out.add(`x:${v}`);
  }
  for (const m of text.matchAll(LARGE_IN_TEXT)) namedFile(text, m.index + m[0].length, out);
  if (/%[0-9a-f]{2}|&amp;/i.test(text)) {
    const plain = text.replace(/(?:%[0-9a-f]{2})+/gi, decoded).replace(/&amp;/gi, '&');
    if (plain !== text) pointers(plain, out);
  }
  return out;
}

function decoded(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    return run;
  }
}

export type Uses = Map<string, number>;

export interface UseNow {
  at: number;
  /** token -> when its use ended (ms), IN_USE while it lasts. */
  uses: Uses;
  /** Why everything stays, one reason per source that could not be read. */
  unread: string[];
  /** Workers whose transcript was read for this: they are not finished, here or in the other portal. */
  unfinished: Set<string>;
  /** Finished workers: when their use ended, and their last activity. */
  finished: Map<string, { end: number; active: string }>;
  /**
   * The uses of this portal alone. Not in it: a worker the other portal knows too that runs not here and no request here names (the
   * split left this portal an old record of it), and what only its transcript points at.
   */
  here: Uses;
}

const later = (uses: Uses, token: string, at: number) => {
  const had = uses.get(token);
  if (had === undefined || at > had) uses.set(token, at);
};

type SessionLike = Pick<SessionInfo, 'id' | 'kind' | 'status' | 'lastActivityAt' | 'waitingOn' | 'openAsks' | 'turnOpenSince' | 'cutOffSince' | 'stoppedOnPurpose' | 'saidDone' | 'lastResultAt' | 'requestsClosedAt'> & { title?: string };

const numberOf = (id: string) => Number(id.slice(1)) || 0;

/** When a request ended; IN_USE while it has not. One merged into another goes on there: it ends no earlier than that one. */
function endOf(w: WorkItem, byId: Map<string, WorkItem>): number {
  let end = 0;
  const seen = new Set<WorkItem>();
  for (let at: WorkItem | undefined = w; at && !seen.has(at); at = at.mergedInto ? byId.get(at.mergedInto.toLowerCase()) : undefined) {
    seen.add(at);
    if (workOpen(at) || !CLOSED.has(at.status)) return IN_USE;
    end = Math.max(end, Date.parse(at.updatedAt) || IN_USE);
  }
  return end;
}

/** Stopped with its turn still open, and no later turn has ended. */
const cutOff = (s: SessionLike) =>
  !!s.turnOpenSince || (!!s.cutOffSince && !s.stoppedOnPurpose && !((Date.parse(s.lastResultAt ?? '') || 0) > (Date.parse(s.cutOffSince) || 0)));

export interface UseSources {
  sessions(): Iterable<SessionLike>;
  work(): Iterable<WorkItem>;
  /** Standing agents, as kept. */
  standing(): Iterable<unknown>;
  reports(): Iterable<{ id: string; workId?: string; updatedAt: string; attachments?: { id: string }[] }>;
  /** Attachments other parts keep in use (an open pair run's player). */
  keptAttachments(): Iterable<string>;
  /** Files whose text points at what they need: timers, check-ins, an orchestrator's inbox. A missing one is no use. */
  jsonFiles: string[];
  /** Folders of saved memory (.md), read whole. */
  memoryRoots: string[];
  /** A session's transcript, without its .gz (store.transcriptPath). */
  transcript(sessionId: string): string;
  now(): number;
}

export const breathe = () => new Promise<void>((r) => setImmediate(r));
/** Between two slices of a transcript: some 15 MB a second at most, so a first read of gigabytes leaves the disk to the portal. */
const SLICE_PAUSE_MS = 16;

/** A closed request's tokens do not change: kept by its last change. An open one's are kept by its whole text. */
const requestTokens = new WeakMap<object, { of: string; tokens: string[] }>();
/** Saved memory's tokens, by file: read again only when it changed. */
const memoryTokens = new Map<string, { of: string; tokens: string[] }>();

/**
 * Collects every use there is now. `elsewhere`: workers the other portal says are in use; what this portal's own transcript of one
 * points at is in use too (the split left workers both portals know). They get no `s:` of their own here, or each portal would hold
 * them for the other for good. `known`: every worker the other portal knows; one that did
 * nothing here since `splitAt` is that portal's alone (UseNow.here).
 */
export async function collectUses(src: UseSources, scans: TranscriptScans, elsewhere: Iterable<string> = [], known: ReadonlySet<string> = new Set(), splitAt?: number): Promise<UseNow> {
  const at = src.now();
  const uses: Uses = new Map();
  const here: Uses = new Map();
  const unread: string[] = [];
  const used = (token: string, end: number) => {
    later(uses, token, end);
    later(here, token, end);
  };
  const hold = (text: string) => {
    for (const t of pointers(text)) used(t, IN_USE);
  };
  const part = async (what: string, run: () => void | Promise<void>) => {
    try {
      await run();
    } catch (e) {
      unread.push(`${what}: ${(e as Error).message}`);
    }
  };

  const kinds = new Map<string, string>();
  /** Workers the other portal has too that did nothing here since the split: theirs, unless a request here names them. */
  const left = new Set<string>();
  const before = (at?: string) => !at || Date.parse(at) <= splitAt!;
  const active = new Map<string, string>();
  /** Stopped, and nothing says it finished, with the request its title names: in use unless the ledger has, or had, a request of it. */
  const unsure = new Map<string, string | undefined>();
  let newest = 0;
  await part('sessions', () => {
    for (const s of src.sessions()) {
      kinds.set(s.id, s.kind);
      const waits = !!s.waitingOn || !!s.openAsks?.length;
      if (known.has(s.id) && !LIVE.has(s.status) && !waits && Number.isFinite(splitAt) && !!s.lastActivityAt && [s.lastActivityAt, s.requestsClosedAt, s.turnOpenSince, s.cutOffSince].every(before)) left.add(s.id);
      if (waits) hold(JSON.stringify([s.waitingOn, s.openAsks]));
      // A chat that never ends (an orchestrator, the ops worker, a standing agent) does not hold its old pictures: they count from
      // their own time.
      if (s.kind === 'worker' && (s.status === 'stopped' || s.status === 'error') && !s.stoppedOnPurpose && !s.saidDone && !s.requestsClosedAt) unsure.set(s.id, /^\s*(w\d+)\b/i.exec(s.title ?? '')?.[1].toLowerCase());
      if (s.kind !== 'worker') used(`s:${s.id}`, 0);
      else active.set(s.id, s.lastActivityAt), (left.has(s.id) ? later.bind(null, uses) : used)(`s:${s.id}`, LIVE.has(s.status) || waits || cutOff(s) ? IN_USE : Math.max(Date.parse(s.lastActivityAt) || IN_USE, Date.parse(s.requestsClosedAt ?? '') || 0));
    }
  });

  const requestEnd = new Map<string, number>();
  await part('requests', async () => {
    let n = 0;
    const work = [...src.work()];
    const byId = new Map(work.map((w) => [w.id.toLowerCase(), w]));
    for (const w of work) {
      if (++n % 50 === 0) await breathe();
      const id = w.id.toLowerCase();
      const end = endOf(w, byId);
      requestEnd.set(id, end);
      used(`w:${id}`, end);
      newest = Math.max(newest, numberOf(id));
      // A worker it was moved off may be the one that goes on with it.
      for (const s of [...(w.sessionIds ?? []), ...Object.keys(w.movedOff ?? {})]) unsure.delete(s);
      for (const s of [...(w.sessionIds ?? []), ...Object.keys(w.movedOff ?? {})]) if ((kinds.get(s) ?? 'worker') === 'worker') used(`s:${s}`, end);
      const text = end === IN_USE ? JSON.stringify(w) : undefined;
      const of = text ?? w.updatedAt;
      let tokens = requestTokens.get(w);
      if (tokens?.of !== of) requestTokens.set(w, (tokens = { of, tokens: [...pointers(text ?? JSON.stringify(w))] }));
      for (const t of tokens!.tokens) used(t, end);
      // Review folders its workers published to under another name.
      for (const t of w.reviewTopics ?? []) used(`t:${t.toLowerCase()}`, end);
    }
  });

  // The ledger forgets closed requests only: one it does not have, older than its newest, had closed. (One the other portal has open
  // is in that portal's word.)
  for (const [s, id] of unsure) {
    const end = id && requestEnd.get(id);
    const say = left.has(s) ? later.bind(null, uses) : used;
    if (end) say(`s:${s}`, end);
    else if (!id || numberOf(id) > newest) say(`s:${s}`, IN_USE);
  }

  await part('reports', () => {
    for (const r of src.reports()) {
      const changed = Date.parse(r.updatedAt) || IN_USE;
      used(`r:${r.id.toLowerCase()}`, changed);
      const end = Math.max(changed, r.workId ? (requestEnd.get(r.workId.toLowerCase()) ?? 0) : 0);
      for (const a of r.attachments ?? []) used(`a:${a.id}`, end);
    }
  });
  await part('attachments in use', () => {
    for (const id of src.keptAttachments()) used(`a:${id}`, IN_USE);
  });
  await part('standing agents', () => {
    for (const a of src.standing()) hold(JSON.stringify(a));
  });

  for (const file of src.jsonFiles) {
    await part(path.basename(file), async () => {
      const text = await readOr(file);
      if (text === undefined) return;
      const v: unknown = JSON.parse(text);
      hold(text);
      for (const [kind, id] of ids(v)) {
        if (kind === 'w' || (kinds.get(id) ?? 'worker') === 'worker') used(`${kind}:${kind === 'w' ? id.toLowerCase() : id}`, IN_USE);
      }
    });
  }
  for (const root of src.memoryRoots) {
    await part(`saved memory (${root})`, async () => {
      for (const f of await filesUnder(root, (n) => /\.(md|txt|json)$/i.test(n))) {
        const st = await fsp.stat(f);
        const of = `${st.size}:${st.mtimeMs}`;
        let had = memoryTokens.get(f);
        if (had?.of !== of) memoryTokens.set(f, (had = { of, tokens: [...pointers(await fsp.readFile(f, 'utf8'))] }));
        for (const t of had!.tokens) used(t, IN_USE);
      }
    });
  }

  // A worker that is not finished: what its conversation shows and names.
  const unfinished = [...uses].filter(([t, end]) => end === IN_USE && t.startsWith('s:')).map(([t]) => t.slice(2));
  const reading = new Set([...unfinished, ...elsewhere]);
  for (const id of reading) {
    await part(`the transcript of ${id}`, async () => {
      // This portal's own use of the worker may have ended while the other's goes on.
      const own = here.get(`s:${id}`);
      for (const t of await scans.tokens(id, src.transcript(id))) {
        later(uses, t, IN_USE);
        if (own) later(here, t, own);
      }
    });
  }
  const finished = new Map<string, { end: number; active: string }>();
  for (const [id, last] of active) {
    const end = uses.get(`s:${id}`)!;
    if (end !== IN_USE) finished.set(id, { end, active: last });
  }
  return { at, uses, unread, unfinished: reading, finished, here };
}

/** A file's text; undefined when there is none. */
async function readOr(file: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** The files under `root` whose name passes; none when it is not there. A folder that cannot be listed throws. */
export async function filesUnder(root: string, ok: (name: string) => boolean): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, top: boolean): Promise<void> => {
    let names: fs.Dirent[];
    try {
      names = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (top && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    for (const d of names) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) await walk(p, false);
      else if (d.isFile() && ok(d.name)) out.push(p);
    }
  };
  await walk(root, true);
  return out;
}

/** The sessions and requests a kept JSON names in its own fields (a timer's owner and requests, a check-in's session). */
function ids(v: unknown): ['s' | 'w', string][] {
  const out: ['s' | 'w', string][] = [];
  const see = (x: unknown) => {
    if (typeof x === 'string') {
      if (/^w\d{1,7}$/i.test(x)) out.push(['w', x]);
      else if (new RegExp(`^${UUID}$`, 'i').test(x) || /^[0-9a-f]{8}$/i.test(x)) out.push(['s', x]);
    } else if (Array.isArray(x)) x.forEach(see);
    else if (x && typeof x === 'object') for (const [k, y] of Object.entries(x)) see(k), see(y);
  };
  see(v);
  return out;
}

const SCAN_OVERLAP = 512;

interface Scan {
  size: number;
  mtimeMs: number;
  gz: boolean;
  tokens: string[];
}

/**
 * What the transcripts of unfinished workers point at. Each is read once and then only where it grew, in slices with the event loop
 * free between them: some are gigabytes.
 */
export class TranscriptScans {
  private readonly scans = new Map<string, Scan>();

  /** Tokens of the transcript at `file` (or its .gz). None yet: no tokens. Unreadable: throws. */
  async tokens(id: string, file: string): Promise<readonly string[]> {
    for (const gz of [false, true]) {
      const f = gz ? `${file}.gz` : file;
      let st: fs.Stats;
      try {
        st = await fsp.stat(f);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw e;
      }
      const had = this.scans.get(id);
      if (had && had.gz === gz && had.size === st.size && had.mtimeMs === st.mtimeMs) return had.tokens;
      // Grown: from a little before its old end, for a pointer written across it. Anything else: the whole of it.
      const grew = had && !gz && !had.gz && st.size > had.size;
      const found = new Set(grew ? had.tokens : []);
      const raw = fs.createReadStream(f, { start: grew ? Math.max(0, had.size - SCAN_OVERLAP) : 0, end: Math.max(0, st.size - 1), highWaterMark: 256 * 1024 });
      await scan(gz ? piped(raw, zlib.createGunzip()) : raw, found);
      this.scans.set(id, { size: st.size, mtimeMs: st.mtimeMs, gz, tokens: [...found] });
      return this.scans.get(id)!.tokens;
    }
    return [];
  }

  forget(id: string): void {
    this.scans.delete(id);
  }

  /** Forget the others: their workers finished. */
  keep(ids: ReadonlySet<string>): void {
    for (const id of [...this.scans.keys()]) if (!ids.has(id)) this.scans.delete(id);
  }
}

function piped(from: fs.ReadStream, to: zlib.Gunzip): Readable {
  from.on('error', (e) => to.destroy(e));
  return from.pipe(to);
}

async function scan(stream: Readable, found: Set<string>): Promise<void> {
  const utf8 = new StringDecoder('utf8');
  let rest = '';
  for await (const chunk of stream) {
    const text = rest + utf8.write(chunk as Buffer);
    pointers(text, found);
    rest = text.slice(-SCAN_OVERLAP);
    if (text.length > 64 * 1024) await sleep(SLICE_PAUSE_MS);
  }
}

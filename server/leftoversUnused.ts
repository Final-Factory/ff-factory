// w11650: which pictures and attachments of <root>/migrate/stage the 30-day rule for large files (docs/retention.md) lets go: no
// portal has them, nothing used them for `retention.days`, and no lasting text of any portal names them. The one thing the
// removal of the stage drops for good (server/migrateLeftovers.ts --unused), so whatever is in doubt is not one of them.
import fs from 'node:fs';
import path from 'node:path';
import { ATTACHMENT_ID } from '../shared/attachments.ts';
import { DELETED_FILE } from './dataGuard.ts';
import { LARGE_EXT } from './inUse.ts';
import { retentionSettings } from './retention.ts';

const DAY = 86_400_000;
const LARGE = new RegExp(`\\.(?:${LARGE_EXT})$`, 'i');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** The page's own name of a picture: a random id nothing else has (store.ts saveImage). */
const PICTURE = new RegExp(`^beast/data/uploads/[^/]+/(${UUID})\\.\\w+$`);
const BLOB = /^beast\/data\/attachments\/blobs\/([0-9a-f]{2})\/([0-9a-f]{64})$/;
const WHOLE_UUID = new RegExp(`^${UUID}$`);
/**
 * A line this comparison itself prints, up to an id and after it: a chat that shows its list uses nothing. A path alone, as a
 * person may write it, is a use.
 */
const LISTED_BEFORE = /beast\/data\/(?:uploads\/[^/\s"\\]{1,80}|attachments\/blobs\/[0-9a-f]{2})\/$/;
const LISTED_AFTER = /^(?:\.\w{1,8})? \([\d.]{1,12} (?:GB|MB|kB), \d{4}-\d\d-\d\d\)/;
const RECORD_BEFORE = /\d records: records\/$/;
const RECORD_NEXT = ', records/';
/** Kept of the text before, so that a name cut in two is read whole, with what is around it. */
const OVERLAP = 4096;
const AROUND = 160;
/** A copy being written, or left unfinished. */
const UNFINISHED = /\.(tmp|partial)([.-]|$)/i;
/** What is packed may be a text, but for an archive of files. */
const PACKED = /(?<!\.tar)\.gz$/i;
const PACKED_NOTE = /\.(jsonl|ndjson|md|txt|log)(\.[\w-]+)?\.gz$/i;

export interface Candidate {
  rel: string;
  /** Its last use as far as the stage knows: its own date, an attachment's last sending. */
  usedMs: number;
  /** In lower case. */
  ids: string[];
  attachment: boolean;
}

/** What names it, when it is a picture or an attachment by its place and its name; else why it is none the rule can judge. */
export function candidate(rel: string, st: { mtimeMs: number }, sha: string, records: unknown): Candidate | string | undefined {
  const picture = PICTURE.exec(rel);
  if (picture && LARGE.test(rel)) return { rel, usedMs: st.mtimeMs, ids: [picture[1]], attachment: false };
  const blob = BLOB.exec(rel);
  if (!blob) return undefined;
  if (blob[2] !== sha || !sha.startsWith(blob[1])) return 'its content is not what its name says';
  const list = recordList(records);
  if (!list) return 'the list of attachments beside it cannot be read';
  const own = list.filter((r) => r.sha256 === sha);
  if (!own.length) return 'no record of the time names it';
  const times = own.flatMap((r) => [Date.parse(String(r.createdAt)), Date.parse(String(r.lastUsedAt))]);
  if (times.some((t) => !Number.isFinite(t)) || own.some((r) => !ATTACHMENT_ID.test(String(r.id)))) return 'its record is not whole';
  return { rel, usedMs: Math.max(st.mtimeMs, ...times), ids: [sha, ...own.map((r) => String(r.id))], attachment: true };
}

type Rec = Record<string, unknown>;
function recordList(v: unknown): Rec[] | undefined {
  const l = (v as { records?: unknown } | undefined)?.records;
  return Array.isArray(l) && l.every((r) => r && typeof r === 'object') ? (l as Rec[]) : undefined;
}

/** Packed by its first bytes, whatever its name says; by its name when it holds anything else, so that reading it fails. */
export function isPacked(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(2);
    const n = fs.readSync(fd, head, 0, 2, 0);
    return (n === 2 && head[0] === 0x1f && head[1] === 0x8b) || (n > 0 && /\.gz$/i.test(file));
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether a packed file that is no chat, note or log by its name is part of a repository an agent checked out: a damaged one there is a test's file. */
function inCheckout(file: string, portals: string[]): boolean {
  const agents = portals.map((p) => path.join(p, 'agents')).find((a) => file.startsWith(a + path.sep));
  if (!agents || !/\.gz$/i.test(file) || PACKED_NOTE.test(file)) return false;
  for (let d = path.dirname(file); d.startsWith(agents + path.sep); d = path.dirname(d)) if (fs.existsSync(path.join(d, '.git'))) return true;
  return false;
}

function json(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** The days without a use, the longest of the portals'; undefined when a portal's own number cannot be read. */
export function unusedDays(portals: string[]): number | undefined {
  let days = 0;
  for (const p of portals) {
    const file = path.join(p, 'config', 'config.json');
    const cfg = json(file) as { retention?: { days?: unknown } } | undefined;
    if (cfg === undefined && fs.existsSync(file)) return undefined;
    const own = cfg?.retention?.days;
    const taken = retentionSettings(cfg as never).days;
    if (own !== undefined && own !== null && own !== taken) return undefined;
    days = Math.max(days, taken);
  }
  return days || undefined;
}

/** A portal's own longer times for its pictures and attachments, for a person to know: they are about the files it has. */
export function ownTimes(root: string, portals: string[]): string[] {
  return portals.flatMap((p) => {
    const s = retentionSettings(json(path.join(p, 'config', 'config.json')) as never);
    const at = path.relative(root, p).split(path.sep).join('/') || 'the main portal';
    return [
      ...(s.mediaDays === undefined ? [] : [`${at} keeps its own pictures ${s.mediaDays ? `${s.mediaDays} days` : 'with no time limit'} (hostGuard.cleanup.mediaDays)`]),
      ...(s.attachmentDays === undefined ? [] : [`${at} keeps its own attachments ${s.attachmentDays ? `${s.attachmentDays} days` : 'with no time limit'} (attachments.retentionDays)`]),
    ];
  });
}

export interface Named {
  /** Id to where it is named: a chat, or any other text. */
  by: Map<string, 'chat' | 'text'>;
  /** Texts that could not be read to their end: what they name is not known. Under the root, sorted. */
  unread: string[];
}

/** What each text named when it was read, for the next look: only what changed since is read again. */
export class Texts {
  /** The ids looked for; a text read before one of them was asked for is read again. */
  private wanted = new Set<string>();
  private readonly read = new Map<string, { of: string; ids: Set<string>; torn: boolean }>();

  /**
   * Which of `ids` the portals' texts name: everything `list` gives that is no large file, no stored attachment and no list of what
   * was deleted. It looks until nothing is new, changed, packed or renamed since it was read, a few times at most.
   */
  async named(o: { root: string; portals: string[]; ids: ReadonlySet<string>; list: () => Iterable<string>; open: (f: string) => AsyncIterable<Buffer> }): Promise<Named> {
    const by: Named['by'] = new Map();
    const unread = new Set<string>();
    if (!o.ids.size) return { by, unread: [] };
    if ([...o.ids].some((i) => !this.wanted.has(i))) {
      this.wanted = new Set([...this.wanted, ...o.ids]);
      this.read.clear();
    }
    const datas = o.portals.map((p) => path.join(p, 'data'));
    const skipped = datas.flatMap((d) => [path.join(d, 'attachments', 'blobs'), path.join(d, 'attachments', 'index.json'), path.join(d, 'attachments', 'removed.json'), path.join(d, 'large-files')].map((f) => f + path.sep));
    const chats = datas.map((d) => path.join(d, 'transcripts') + path.sep);
    let there: string[] = [];
    for (let more = true, turn = 0; more && turn < 5; turn++) {
      more = false;
      there = [];
      for (const file of o.list()) {
        const name = path.basename(file);
        const st = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!st) continue;
        // A folder comes only when it could not be listed: whatever its name, what is in it is not known.
        const folder = st.isDirectory();
        if (!folder && (name.startsWith(DELETED_FILE) || (LARGE.test(name) && !PACKED.test(name)) || skipped.some((s) => `${file}${path.sep}`.startsWith(s)))) continue;
        there.push(file);
        const of = `${st.ino} ${st.size} ${st.mtimeMs} ${st.ctimeMs}`;
        if (this.read.get(file)?.of === of) continue;
        more = true;
        const got = { of, ids: new Set<string>(), torn: false };
        try {
          await each(o.open(file), (id) => {
            if (this.wanted.has(id)) got.ids.add(id);
          });
        } catch (e) {
          // A copy that was never finished is cut short by its nature: what it gave counts.
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
          got.torn = folder || (!UNFINISHED.test(name) && !inCheckout(file, o.portals));
        }
        this.read.set(file, got);
      }
    }
    for (const file of there) {
      const got = this.read.get(file);
      if (!got) continue;
      if (got.torn) unread.add(path.relative(o.root, file).split(path.sep).join('/'));
      const kind = chats.some((c) => file.startsWith(c)) ? 'chat' : 'text';
      for (const id of got.ids) if (by.get(id) !== 'chat') by.set(id, kind);
    }
    return { by, unread: [...unread].sort() };
  }
}

const HEX = new Uint8Array(256);
for (const c of '0123456789abcdefABCDEF') HEX[c.charCodeAt(0)] = 1;
const [DASH, UNDERSCORE] = [45, 95];

/** Every picture's, attachment's and content's id in a text, in lower case, but those in a list this comparison printed. */
export async function each(chunks: AsyncIterable<Buffer>, fn: (id: string) => void) {
  let before: Buffer = Buffer.alloc(0);
  /** The first place of `now` where an id's end was not looked at yet. */
  let from = 0;
  /** Where `now` starts in the whole text, and where the last id of a printed list of records ended in it. */
  let base = 0;
  let listed = -1;
  const look = (now: Buffer, to: number) => {
    const id = (at: number, end: number) => {
      const text = now.toString('latin1', at, end).toLowerCase();
      const pre = now.toString('latin1', Math.max(0, at - AROUND), at);
      if (LISTED_BEFORE.test(pre) && LISTED_AFTER.test(now.toString('latin1', end, end + AROUND))) return;
      if (text.startsWith('att_') && (RECORD_BEFORE.test(pre) || (base + at - listed === RECORD_NEXT.length && pre.endsWith(RECORD_NEXT)))) {
        listed = base + end;
        return;
      }
      fn(text);
    };
    // Back to where the run of hex digits that `from` is in began.
    let run = 0;
    for (let i = from - 1; i >= 0 && HEX[now[i]]; i--) run++;
    for (let i = from; i <= to; i++) {
      const c = i < now.length ? now[i] : 0;
      if (HEX[c]) {
        run++;
        continue;
      }
      if (run >= 8 && c === DASH && WHOLE_UUID.test(now.toString('latin1', i - 8, i + 28).toLowerCase())) id(i - 8, i + 28);
      // A longer run is a hash with something written against it ("%2F<sha>"): its first and its last 64.
      if (run >= 64) for (const at of new Set([i - run, i - 64])) id(at, at + 64);
      if (c === UNDERSCORE && i >= 3 && /^att_[a-z0-9]{12}$/i.test(now.toString('latin1', i - 3, i + 13))) id(i - 3, i + 13);
      run = 0;
    }
  };
  for await (const b of chunks) {
    const now = before.length ? Buffer.concat([before, b]) : b;
    // What is too near the end is looked at with what comes after it.
    const to = now.length - AROUND;
    if (to > from) {
      look(now, to - 1);
      from = to;
    }
    const keep = Math.min(from, Math.max(0, now.length - OVERLAP));
    before = Buffer.from(now.subarray(keep));
    from -= keep;
    base += keep;
  }
  look(before, before.length);
}

/** Why the rule does not let it go; undefined when it does. */
export function usedBy(c: Candidate, o: { now: number; days: number | undefined; portals: string[]; named: Named }): string | undefined {
  if (o.days === undefined) return 'a portal\'s retention.days cannot be read';
  if (c.usedMs > o.now - o.days * DAY) return `used in the last ${o.days} days`;
  if (o.named.unread.length) return 'no portal has it, and a text of a portal could not be read to its end: what it names is not known';
  const by = new Set(c.ids.map((i) => o.named.by.get(i)));
  if (by.has('chat')) return 'no portal has it, and a chat kept now names it';
  if (by.has('text')) return 'no portal has it, and a record or a note kept now names it';
  if (!c.attachment) return undefined;
  for (const p of o.portals) {
    const file = path.join(p, 'data', 'attachments', 'index.json');
    if (!fs.existsSync(file)) continue;
    const list = recordList(json(file));
    if (!list) return 'a portal\'s list of attachments cannot be read';
    if (list.some((r) => c.ids.includes(String(r.sha256)) || c.ids.includes(String(r.id)))) return 'no portal has it, and a portal\'s list of attachments names it';
  }
  return undefined;
}

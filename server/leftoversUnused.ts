// w11650: which pictures and attachments of <root>/migrate/stage the 30-day rule for large files (docs/retention.md) lets go: no
// portal has them, nothing used them for `retention.days`, and no lasting text of any portal names them. The one thing the
// removal of the stage drops for good (server/migrateLeftovers.ts --unused), so whatever is in doubt is not one of them.
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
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
/** Every id a text may name one by: the picture's, the attachment's, its content's. */
const NAMES = new RegExp(`${UUID}|att_[a-z0-9]{12}|[0-9a-f]{64}`, 'gi');
/** The path this comparison itself prints: a chat that shows its list uses nothing. */
const OWN_LIST = /beast\/data\/(?:uploads\/[^/\s"\\]{1,80}|attachments\/blobs\/[0-9a-f]{2})\/$/;
/** Kept of the text before, so that a name cut in two is read whole, with the path before it. */
const OVERLAP = 400;
const SEEN_WHOLE = 200;
/** Text a portal keeps packed. */
const PACKED_TEXT = /\.(jsonl|log|md|txt|ndjson|json)(\.\d+)?\.gz$/i;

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

/**
 * Which of `ids` the portals' lasting texts name: everything `list` gives that is no large file, no stored attachment and no list
 * of what was deleted. A text that is packed, renamed or new meanwhile is read too.
 */
export async function namedIds(o: { root: string; portals: string[]; ids: ReadonlySet<string>; list: () => Iterable<string>; open: (f: string) => AsyncIterable<Buffer> }): Promise<Named> {
  const by: Named['by'] = new Map();
  const unread = new Set<string>();
  if (!o.ids.size) return { by, unread: [] };
  const datas = o.portals.map((p) => path.join(p, 'data'));
  const skipped = datas.flatMap((d) => [path.join(d, 'attachments', 'blobs'), path.join(d, 'attachments', 'index.json'), path.join(d, 'large-files')].map((f) => f + path.sep));
  const chats = datas.map((d) => path.join(d, 'transcripts') + path.sep);
  const done = new Set<string>();
  // Again while it finds more: a chat packed during the look has another name. A portal that writes on is looked at once more before the removal.
  for (let more = true, turn = 0; more && turn < 5; turn++) {
    more = false;
    for (const file of o.list()) {
      const name = path.basename(file);
      if (done.has(file) || name.startsWith(DELETED_FILE) || (LARGE.test(name) && !PACKED_TEXT.test(name)) || skipped.some((s) => `${file}${path.sep}`.startsWith(s))) continue;
      done.add(file);
      more = true;
      const kind = chats.some((c) => file.startsWith(c)) ? 'chat' : 'text';
      try {
        await each(o.open(file), (id) => {
          if (o.ids.has(id) && by.get(id) !== 'chat') by.set(id, kind);
        });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unread.add(path.relative(o.root, file).split(path.sep).join('/'));
      }
    }
  }
  return { by, unread: [...unread].sort() };
}

/** Every id in a text, in lower case, but those in a list this comparison printed. */
async function each(chunks: AsyncIterable<Buffer>, fn: (id: string) => void) {
  const text = new StringDecoder('latin1'); // ids are ASCII, whatever is around them
  let before = '';
  let cut = false;
  for await (const b of chunks) {
    const now = before + text.write(b);
    for (const m of now.matchAll(NAMES)) {
      if (cut && m.index < SEEN_WHOLE) continue; // read whole in the part before
      if (!OWN_LIST.test(now.slice(Math.max(0, m.index - SEEN_WHOLE), m.index))) fn(m[0].toLowerCase());
    }
    cut = now.length > OVERLAP;
    before = cut ? now.slice(-OVERLAP) : now;
  }
}

/** Why the rule does not let it go; undefined when it does. */
export function usedBy(c: Candidate, o: { now: number; days: number | undefined; portals: string[]; named: Named }): string | undefined {
  if (o.days === undefined) return 'a portal\'s retention.days cannot be read';
  if (c.usedMs > o.now - o.days * DAY) return `used in the last ${o.days} days`;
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

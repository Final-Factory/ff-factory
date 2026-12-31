// w11564, w11651: files the main portal and Final Factory's portal both have since the split: chat pictures, attachments and
// report media. Each is on the disk twice; this deletes the main portal's, in two steps.
//
//   planFreeOriginals   reads both files of every pair whole, compares their SHA-256, says what could go, what stays and why,
//                       and writes the list with every SHA-256 to the main portal's data/h4-duplicates/plan-<id>.json. It
//                       deletes nothing.
//   freeOriginals       deletes what one such plan lists, a batch at a time, and nothing else. Each pair is read whole again
//                       just before; the first that is not what the plan says stops it all. Each file is written to
//                       data/h4-duplicates/removed.jsonl before it goes, and again once it is gone.
//
// A file is listed only when all of this holds, else it stays and is counted under why:
//   - Final Factory's portal has it at the same place, a plain file of its own that the portal's account can read, with the
//     same SHA-256;
//   - it is Final Factory's alone: a session's, an attachment's or a review topic's request is, or a copy (h4Files.ts) listed it;
//   - nothing the main portal has names it (h4Names.ts): no chat, request, card, report or note, in whatever form. A file named
//     only by a chat that moved to Final Factory, or only by an agent's own history, stays too, counted apart. A report's
//     page (HTML, Markdown) that stays keeps every file of its topic, for it may show any of them.
// Both portals' deletion locks (mediaLock.ts) are held for a batch: an undo of the copy, a rollback and the clean-ups wait.
// Chats are never deleted: identical ones are only listed. Nothing brings an original back but the cell's copy: a rollback's
// join copies that to the main portal again, so going back needs as much free disk as this freed.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ATTACHMENT_ID, playerAttachmentOf } from '../shared/attachments.ts';
import type { WorkItem } from '../shared/types.ts';
import { IMPORT_DIR, IMPORT_LIST, SHA256, sourceSession, type AttachmentImport, type AttachmentRecord } from './attachments.ts';
import { H4_REPORT } from './h4FinalFactoryCell.ts';
import { dropsWaiting, entries, FREED_SUFFIX, importName, lstat, plainSize, readRuns, records, references, writeWhole, type AsOwner, type FileSide } from './h4Files.ts';
import { guardDeletes, keepsFiles } from './h4KeepSettings.ts';
import { HubNames, keyOf, NAMED_BY, pictureKey, type NamedBy } from './h4Names.ts';
import { lockMedia } from './mediaLock.ts';
import { TOMBSTONE, topicRequest } from './mediaRetention.ts';
import { reviewRootOf } from './reviewMedia.ts';

/** In the main portal's data. */
export const DUPLICATES_DIR = 'h4-duplicates';
export const REMOVED_LOG = 'removed.jsonl';
export const PLAN_ID = /^\d{8}T\d{6}Z-[a-f0-9]{6}$/;
export const BATCH = { bytes: 1024 ** 3, files: 2000 };
/** A plan is of this computer and no older than this. */
const PLAN_DAYS = 7;
/** Below DUPLICATES_DIR: where a file waits, by its kind and place, while it is made sure that it is the one that was read. */
const ASIDE = 'aside';
/** A report's page: it may show any file of its topic. */
const PAGE = /\.(html?|md)$/i;
/** What a split or a rollback under way leaves in the main portal's data (deploy/vm/guest/fff-migrate-h4). */
const MIGRATING = ['migrate-h4.mutating', 'migrate-h4.request'];
const UNDOING = "Final Factory's portal has yet to drop attachments an undo-copy-files listed: run this again in a few minutes";
const EXAMPLES = 5;

const KINDS = ['pictures', 'attachments', 'review'] as const;
export type Kind = (typeof KINDS)[number];

interface Tally {
  files: number;
  bytes: number;
}

/**
 * Why a file stays. notInCell: no duplicate, the cell has none of that name; differs: another content; copyNotReadable: the
 * copy is a link, the same file on the disk, or not readable by the cell's account; sharedSession: the main portal's, or of
 * both; unknownOwner: nothing says it is Final Factory's; portalNames: the main portal's data names it; movedChatNames: only
 * a chat that moved to Final Factory does; agentNames: only an agent's own history does, which no page shows; gamePlayer: a packed game player.
 */
export type Why = 'notInCell' | 'differs' | 'copyNotReadable' | 'sharedSession' | 'unknownOwner' | 'portalNames' | 'movedChatNames' | 'agentNames' | 'gamePlayer';

export interface KindCounts {
  /** What the main portal has. An attachment's file counts once, whatever its records. */
  total: Tally;
  /** What the plan lists. */
  free: Tally;
  /** Of free: also linked from elsewhere (a snapshot on the same disk), so the disk gains them only when that goes too. */
  bytesLinkedElsewhere: number;
  kept: Partial<Record<Why, Tally>>;
}

export interface PlannedFile {
  kind: Kind;
  /** Below that kind's folder (data/uploads, data/attachments/blobs, review); the same in both portals. */
  rel: string;
  bytes: number;
  sha256: string;
  /** The attachments whose file it is. */
  ids?: string[];
}

export interface FreePlan {
  id: string;
  at: string;
  /** The computer it was made on. */
  host: string;
  hubRoot: string;
  cellRoot: string;
  files: PlannedFile[];
  /** Byte-identical chat files in both portals. Listed as proof; never deleted. */
  chats: { rel: string; bytes: number; sha256: string }[];
}

/** An old link of the main portal, and what it opens once the file is gone there. */
interface Example {
  file: string;
  mainPortalLink: string;
  afterwards: string;
  finalFactoryLink: string;
}

export interface PlanResult {
  plan: string;
  kinds: Record<Kind, KindCounts>;
  bytes: number;
  examples: { free: Example[]; keptForMovedChats: Example[] };
  chats: Tally & { deleted: 0; largest: FreePlan['chats'] };
  rollback: { possible: true; effect: string; needsFreeBytes: number; diskFreeBytes: number };
  /** Histories of the main portal that do not unpack: what they name is unknown, so nothing is deleted while there is one. */
  unreadableHistories: number;
  /** The files of the main portal that were the first to name most of what stays. */
  namedMostIn: { file: string; keys: number }[];
  freed: false;
}

export interface FreeOptions {
  ownerOf: (session: string) => FileSide;
  /** Runs a write as the account that owns the main portal's data. */
  asOwner?: AsOwner;
  /** Opens a copy as the account Final Factory's portal runs as. */
  asCell?: AsOwner;
  now?: Date;
}

export interface ApplyOptions extends FreeOptions {
  plan: string;
  by: string;
  /** How many batches to do at most (default 1). */
  batches?: number;
  batch?: typeof BATCH;
  /** How long the running main portal has to drop the attachments' records: it looks every minute. */
  waitMs?: number;
  pollMs?: number;
}

/** removing: about to go; then removed (a file), dropped (an attachment's records) or stays; unknown: the main portal did not answer. */
type LogState = 'removing' | 'removed' | 'dropped' | 'stays' | 'unknown';

export interface ApplyResult {
  plan: string;
  batches: number;
  removed: Record<Kind, Tally>;
  bytes: number;
  /** Of the plan: no longer in the main portal before this run; named by the main portal since, so it stays; still to do. */
  alreadyGone: number;
  namedSince: number;
  /** Of the plan: no longer surely Final Factory's alone, so it stays. */
  ownerSince: number;
  left: Tally;
  log: string;
  /** The first file that was not what the plan says: nothing after it was deleted. */
  stopped?: { file: string; why: string };
}

const tally = (): Tally => ({ files: 0, bytes: 0 });
const add = (t: Tally, bytes: number) => {
  t.files++;
  t.bytes += bytes;
};
const direct: AsOwner = (fn) => fn();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
};

type Bases = Record<Kind, string>;

/** Where a portal keeps the three kinds. Only the places a rollback's join (h4Join.ts) knows: else it would bring nothing back. */
function basesOf(root: string): Bases {
  const config = path.join(root, 'config', 'config.json');
  const cfg = (lstat(config) ? JSON.parse(fs.readFileSync(config, 'utf8')) : {}) as { sandboxRoot?: string; review?: { root?: string } };
  const review = reviewRootOf({ ...cfg, sandboxRoot: cfg.sandboxRoot ?? path.join(root, 'data', 'sandboxes') });
  if (review !== path.join(root, 'review')) throw new Error(`the portal at ${root} keeps its report media in ${review}, not in its review folder: a rollback would not bring it back, so nothing is listed or deleted`);
  return { pictures: path.join(root, 'data', 'uploads'), attachments: path.join(root, 'data', 'attachments', 'blobs'), review };
}

const lstatBig = (f: string) => fs.lstatSync(f, { bigint: true, throwIfNoEntry: false });

interface Read {
  sha256: string;
  st: fs.BigIntStats;
}

/** A plain file read whole; undefined when it is none, cannot be opened or changed meanwhile. */
function readWhole(file: string, open: AsOwner = direct): Read | undefined {
  let fd: number;
  try {
    fd = open(() => fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)));
  } catch {
    return undefined;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return undefined;
    const h = createHash('sha256');
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = fs.readSync(fd, buf); n > 0; n = fs.readSync(fd, buf)) h.update(buf.subarray(0, n));
    const after = lstatBig(file);
    if (!after || after.ino !== st.ino || after.dev !== st.dev || after.size !== st.size || after.mtimeNs !== st.mtimeNs || after.ctimeNs !== st.ctimeNs) return undefined;
    return { sha256: h.digest('hex'), st };
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

type Pair = { ok: true; original: Read; copy: Read } | { ok: false; why: Extract<Why, 'differs' | 'copyNotReadable' | 'notInCell'> };

/** Reads both files of a pair: the same content, and the copy a file of its own in its live place. */
function readPair(kind: Kind, rel: string, hub: Bases, cell: Bases, asCell: AsOwner): Pair {
  const [file, copy] = [path.join(hub[kind], rel), path.join(cell[kind], rel)];
  if (!lstat(copy)) return { ok: false, why: 'notInCell' };
  const [hubBase, cellBase] = [real(hub[kind]), real(cell[kind])];
  if (!cellBase || cellBase === hubBase || real(copy) !== path.join(cellBase, rel)) return { ok: false, why: 'copyNotReadable' };
  const theirs = readWhole(copy, asCell);
  if (!theirs) return { ok: false, why: 'copyNotReadable' };
  // Nor may the original be reached through a link: the file it leads to would go.
  const ours = real(file) === path.join(hubBase ?? '', rel) ? readWhole(file) : undefined;
  if (!ours || ours.sha256 !== theirs.sha256) return { ok: false, why: 'differs' };
  if (ours.st.ino === theirs.st.ino && ours.st.dev === theirs.st.dev) return { ok: false, why: 'copyNotReadable' };
  return { ok: true, original: ours, copy: theirs };
}

/** Every plain file below `dir`, never through a link. */
function* walk(dir: string, rel = ''): Generator<string> {
  for (const f of entries(path.join(dir, rel), 'files')) yield rel ? `${rel}/${f}` : f;
  for (const d of entries(path.join(dir, rel), 'dirs')) yield* walk(dir, rel ? `${rel}/${d}` : d);
}

/**
 * Whether any of the review paths `named` means this file: the file itself, whatever follows it in the text, a folder it is in,
 * or a path cut off inside its name (a space, a bracket, a `*`). In doubt it is named.
 */
export function reviewNames(named: ReadonlySet<string>): (rel: string) => boolean {
  const exact = new Set<string>();
  const cut = new Set<string>();
  for (const r of named) {
    const ref = r.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
    cut.add(ref.replace(/[/.:!]+$/, ''));
    cut.add(ref);
    for (const m of ref.matchAll(/[^\w/-]|$/g)) exact.add(ref.slice(0, m.index));
  }
  const means = (rel: string) => {
    if (exact.has(rel)) return true;
    for (let i = 1; i <= rel.length; i++) {
      const whole = i === rel.length || rel[i] === '/';
      const head = rel.slice(0, i);
      if ((whole || head.includes('/')) && cut.has(head)) return true;
    }
    return false;
  };
  return (rel) => {
    const r = Buffer.from(rel, 'utf8').toString('latin1');
    // A video's web preview (videoPreview.ts) stays with its video.
    return means(r) || (r.includes('/.preview/') && means(r.replace('/.preview/', '/').replace(/\.mp4$/, '')));
  };
}

type FileName = Pick<PlannedFile, 'kind' | 'rel' | 'ids'>;

/** The web preview of a video (videoPreview.ts) goes by its video's name. */
const videoOf = (name: string) => name.replace(/\.mp4$/, '');

/** What to look for in the main portal's text: any of these there keeps the file. */
function keysOf(f: FileName): string[] {
  const name = path.posix.basename(f.rel);
  if (f.kind === 'pictures') return [pictureKey(name.slice(0, name.lastIndexOf('.')))];
  // Its file is named by its SHA-256: an agent is given that path.
  if (f.kind === 'attachments') return [...(f.ids ?? []), name];
  return [keyOf(f.rel.includes('/.preview/') ? videoOf(name) : name)];
}

const WHY = { portal: 'portalNames', moved: 'movedChatNames', agent: 'agentNames' } as const;

/** Who names a file, by what `names` has read so far. */
function namer(names: HubNames) {
  const inReview = Object.fromEntries(NAMED_BY.map((who) => [who, reviewNames(names.reviewRefs(who))])) as Record<NamedBy, (rel: string) => boolean>;
  return (f: FileName): (typeof WHY)[NamedBy] | undefined => {
    const keys = keysOf(f);
    // A name with next to nothing to look for: it may be anywhere.
    if (keys.some((k) => !k)) return 'portalNames';
    const who = NAMED_BY.find((w) => keys.some((k) => names.by(k).has(w)) || (f.kind === 'review' && inReview[w](f.rel)));
    return who && WHY[who];
  };
}

/** Reports of the main portal are read for names; Final Factory's own are not, or each would keep itself. */
const readNames = (hubRoot: string, cellRoot: string, files: FileName[], o: FreeOptions, ownerWhy: (f: FileName) => Why | undefined) =>
  new HubNames(hubRoot, cellRoot, files.flatMap(keysOf), (sid) => o.ownerOf(sid) === 'ff', (rel) => !!ownerWhy({ kind: 'review', rel }));

/** Whether a page of a file's topic stays, `free` being all that may go. */
function pagesStay(review: string, free: FileName[]): (f: FileName) => boolean {
  const going = new Set(free.filter((f) => f.kind === 'review').map((f) => f.rel));
  const stays = new Map<string, boolean>();
  return (f) => {
    if (f.kind !== 'review') return false;
    const topic = f.rel.split('/')[0];
    if (!stays.has(topic)) stays.set(topic, [...walk(review, topic)].some((rel) => PAGE.test(rel) && !going.has(rel)));
    return stays.get(topic)!;
  };
}

const itemsOf = (data: string): WorkItem[] => {
  const f = path.join(data, 'work.json');
  return lstat(f) ? ((JSON.parse(fs.readFileSync(f, 'utf8')) as { items?: WorkItem[] }).items ?? []) : [];
};

/** Whose a review topic is: its request's, by its name or as the request records it. A request both ledgers have is the main portal's. */
function topicSides(hubData: string, cellData: string, cellNames: ReadonlySet<string>): (topic: string) => 'hub' | 'ff' | 'unknown' {
  const side = new Map<string, 'hub' | 'ff'>();
  const topics = new Map<string, 'hub' | 'ff'>();
  const take = (items: WorkItem[], who: (w: WorkItem) => 'hub' | 'ff') => {
    for (const w of items) {
      side.set(w.id.toLowerCase(), who(w));
      for (const t of w.reviewTopics ?? []) topics.set(t, who(w));
    }
  };
  take(itemsOf(cellData), (w) => (w.ledger === 'portal' ? 'hub' : 'ff'));
  take(itemsOf(hubData), () => 'hub');
  // The first folder only: a word after "review/" in a text is no topic, and names no file.
  const shown = new Set([...cellNames].filter((n) => n.includes('/')).map((n) => n.replace(/^\/+/, '').split('/')[0]));
  return (topic) => {
    const id = topicRequest(topic);
    return topics.get(topic) ?? (id ? side.get(id) : undefined) ?? (shown.has(Buffer.from(topic, 'utf8').toString('latin1')) ? 'ff' : 'unknown');
  };
}

function groupBy(all: AttachmentRecord[], key: (r: AttachmentRecord) => string): Map<string, AttachmentRecord[]> {
  const out = new Map<string, AttachmentRecord[]>();
  for (const r of all) out.set(key(r), [...(out.get(key(r)) ?? []), r]);
  return out;
}

type CellNames = Awaited<ReturnType<typeof references>>;

/** Whose a file is, by both portals' data as it is now: undefined when it is Final Factory's alone, else why it stays. */
function owners(hubData: string, cellData: string, cellNamed: CellNames, o: FreeOptions): (f: FileName) => Why | undefined {
  const runs = readRuns(cellData).filter((r) => !r.undone);
  const copiedPictures = new Set(runs.flatMap((r) => Object.keys(r.pictures)));
  const copiedIds = new Set(runs.flatMap((r) => r.attachments));
  const inCell = new Map(records(cellData, 'the cell').map((r) => [r.id, r]));
  const bySha = groupBy(records(hubData, 'the main portal'), (r) => r.sha256);
  const sideOf = topicSides(hubData, cellData, cellNamed.review ?? new Set());
  const session = (sid: string | undefined, known: boolean): Why | undefined => {
    const side = sid ? o.ownerOf(sid) : 'unknown';
    return side === 'hub' || side === 'both' ? 'sharedSession' : side === 'ff' || known ? undefined : 'unknownOwner';
  };
  return (f) => {
    const first = f.rel.split('/')[0];
    if (f.kind === 'pictures') return session(first, copiedPictures.has(f.rel));
    if (f.kind === 'review') {
      const side = f.rel.includes('/') ? sideOf(first) : 'unknown';
      return side === 'hub' ? 'sharedSession' : side === 'ff' ? undefined : 'unknownOwner';
    }
    // One record that stays keeps the file, and with it the others.
    const sha = path.posix.basename(f.rel);
    for (const r of bySha.get(sha) ?? []) {
      const why = playerAttachmentOf(r.name) ? 'gamePlayer' : inCell.get(r.id)?.sha256 !== sha ? 'notInCell' : session(sourceSession(r), copiedIds.has(r.id) || cellNamed.attachments.has(r.id));
      if (why) return why;
    }
  };
}

function example(f: FileName, hub: Bases, cell: Bases): Example {
  const link = (bases: Bases, prefix: string) =>
    f.kind === 'pictures'
      ? `${prefix}/api/uploads/${f.rel.slice(0, f.rel.lastIndexOf('.'))}`
      : f.kind === 'attachments'
        ? `${prefix}/api/attachments/${f.ids?.[0]}/download`
        : `${prefix}/api/image?path=${encodeURIComponent(path.join(bases.review, f.rel))}`;
  return { file: path.join(hub[f.kind], f.rel), mainPortalLink: link(hub, ''), afterwards: 'the main portal answers "not found" (404); Final Factory\'s link opens it', finalFactoryLink: link(cell, '/p/final-factory') };
}

const CHATS = ['home/.claude/projects', 'data/transcripts'];

function sameChats(hubRoot: string, cellRoot: string): FreePlan['chats'] {
  const out: FreePlan['chats'] = [];
  for (const base of CHATS) {
    for (const f of walk(path.join(hubRoot, base))) {
      const rel = `${base}/${f}`;
      const size = plainSize(path.join(hubRoot, rel));
      if (!size || plainSize(path.join(cellRoot, rel)) !== size) continue;
      const [a, b] = [readWhole(path.join(hubRoot, rel)), readWhole(path.join(cellRoot, rel))];
      if (a && b && a.sha256 === b.sha256) out.push({ rel, bytes: size, sha256: a.sha256 });
    }
  }
  return out;
}

/** Lists what freeOriginals may delete, and writes only that list. */
export async function planFreeOriginals(hubRoot: string, cellRoot: string, o: FreeOptions): Promise<PlanResult> {
  const asOwner = o.asOwner ?? direct;
  const asCell = o.asCell ?? direct;
  const [hubData, cellData] = [path.join(hubRoot, 'data'), path.join(cellRoot, 'data')];
  const [hub, cell] = [basesOf(hubRoot), basesOf(cellRoot)];
  if (dropsWaiting(cellData)) throw new Error(UNDOING);
  if (leftAside(hubRoot).length) {
    const release = lockMedia([[hubData, asOwner], [cellData, asCell]], 'free-originals');
    try {
      asOwner(() => putAllBack(hubRoot, hub));
    } finally {
      release();
    }
  }
  const candidates: FileName[] = [];
  for (const sid of entries(hub.pictures, 'dirs')) {
    for (const name of entries(path.join(hub.pictures, sid), 'files')) {
      const rel = `${sid}/${name}`;
      if (name !== TOMBSTONE && /^[\w-]+\/[\w-]+\.[\w-]+$/.test(rel)) candidates.push({ kind: 'pictures', rel });
    }
  }
  for (const [sha, list] of [...groupBy(records(hubData, 'the main portal'), (r) => r.sha256)].sort(([a], [b]) => (a < b ? -1 : 1))) {
    candidates.push({ kind: 'attachments', rel: `${sha.slice(0, 2)}/${sha}`, ids: list.map((r) => r.id) });
  }
  for (const rel of walk(hub.review)) if (path.posix.basename(rel) !== TOMBSTONE) candidates.push({ kind: 'review', rel });
  const both = (f: FileName) => !!lstat(path.join(cell[f.kind], f.rel));

  const ownerWhy = owners(hubData, cellData, await references(cellData, o.now ?? new Date(), { review: true }), o);
  const names = readNames(hubRoot, cellRoot, candidates.filter(both), o, ownerWhy);
  await names.refresh();
  const namedBy = namer(names);
  const kinds = Object.fromEntries(KINDS.map((k): [Kind, KindCounts] => [k, { total: tally(), free: tally(), bytesLinkedElsewhere: 0, kept: {} }])) as Record<Kind, KindCounts>;
  let files: (PlannedFile & { nlink: number })[] = [];
  const movedExamples: Example[] = [];

  for (const f of candidates) {
    const bytes = plainSize(path.join(hub[f.kind], f.rel));
    if (bytes === undefined) continue;
    const c = kinds[f.kind];
    add(c.total, bytes);
    const keep = (why: Why) => add((c.kept[why] ??= tally()), bytes);
    const why = both(f) ? (ownerWhy(f) ?? namedBy(f)) : 'notInCell';
    if (why) {
      if (why === 'movedChatNames' && movedExamples.length < EXAMPLES) movedExamples.push(example(f, hub, cell));
      keep(why);
      continue;
    }
    const pair = readPair(f.kind, f.rel, hub, cell, asCell);
    if (!pair.ok) keep(pair.why);
    else if (f.kind === 'attachments' && pair.original.sha256 !== path.posix.basename(f.rel)) keep('differs');
    else {
      files.push({ ...f, bytes, sha256: pair.original.sha256, nlink: Number(pair.original.st.nlink) });
    }
  }
  const pageStays = pagesStay(hub.review, files);
  for (const f of files) if (pageStays(f)) add((kinds.review.kept.portalNames ??= tally()), f.bytes);
  files = files.filter((f) => !pageStays(f));
  for (const f of files) {
    add(kinds[f.kind].free, f.bytes);
    if (f.nlink > 1) kinds[f.kind].bytesLinkedElsewhere += f.bytes;
  }

  const chats = sameChats(hubRoot, cellRoot);
  const at = (o.now ?? new Date()).toISOString();
  const id = `${at.replace(/\.\d+/, '').replace(/[-:]/g, '')}-${randomBytes(3).toString('hex')}`;
  const dir = path.join(hubData, DUPLICATES_DIR);
  asOwner(() => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeWhole(path.join(dir, `plan-${id}.json`), { id, at, host: os.hostname(), hubRoot, cellRoot, files: files.map(({ nlink: _, ...f }) => f), chats } satisfies FreePlan);
  });
  const bytes = files.reduce((n, f) => n + f.bytes, 0);
  const disk = fs.statfsSync(hubData);
  return {
    plan: id,
    kinds,
    bytes,
    examples: { free: KINDS.flatMap((k) => files.filter((f) => f.kind === k).slice(0, EXAMPLES)).map((f) => example(f, hub, cell)), keptForMovedChats: movedExamples },
    chats: { files: chats.length, bytes: chats.reduce((n, c) => n + c.bytes, 0), deleted: 0, largest: [...chats].sort((a, b) => b.bytes - a.bytes).slice(0, 10) },
    rollback: { possible: true, effect: 'slower, not impossible: the join copies these files back from Final Factory\'s folder, which has the only copy then, and needs that much free disk', needsFreeBytes: bytes, diskFreeBytes: disk.bavail * disk.bsize },
    namedMostIn: [...names.firstIn].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([file, keys]) => ({ file, keys })),
    unreadableHistories: names.unreadable.length,
    freed: false,
  };
}

function readPlan(hubRoot: string, cellRoot: string, id: string): FreePlan {
  if (!PLAN_ID.test(id)) throw new Error(`${id} is no plan's id`);
  const file = path.join(hubRoot, 'data', DUPLICATES_DIR, `plan-${id}.json`);
  if (!lstat(file)?.isFile()) throw new Error(`there is no plan ${id}: list first`);
  const plan = JSON.parse(fs.readFileSync(file, 'utf8')) as FreePlan;
  if (plan.id !== id || plan.hubRoot !== hubRoot || plan.cellRoot !== cellRoot || !Array.isArray(plan.files)) throw new Error(`plan ${id} is not of these two portals`);
  if (plan.host !== os.hostname()) throw new Error(`plan ${id} was made on another computer (${plan.host})`);
  const age = Date.now() - Date.parse(plan.at);
  if (!(age < PLAN_DAYS * 86_400_000)) throw new Error(`plan ${id} is older than ${PLAN_DAYS} days: list again`);
  if (age < -60_000) throw new Error(`plan ${id} is dated in the future: is this computer's clock right? List again`);
  for (const f of plan.files) {
    const parts = typeof f.rel === 'string' ? f.rel.split('/') : [];
    const fine = KINDS.includes(f.kind) && parts.length > 1 && !parts.some((p) => !p || p === '.' || p === '..') && SHA256.test(f.sha256) && Number.isSafeInteger(f.bytes);
    const blob = f.kind !== 'attachments' || (f.rel === `${f.sha256.slice(0, 2)}/${f.sha256}` && !!f.ids?.length && f.ids.every((x) => ATTACHMENT_ID.test(x)));
    if (!fine || !blob) throw new Error(`plan ${id} is damaged`);
  }
  return plan;
}

const sameFile = (a: fs.BigIntStats | undefined, b: fs.BigIntStats) => !!a?.isFile() && a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeNs === b.mtimeNs;

/** Neither it nor anything about it changed (its rename does: the time of that change is asked only before). */
const untouched = (a: fs.BigIntStats | undefined, b: fs.BigIntStats) => sameFile(a, b) && a!.ctimeNs === b.ctimeNs;

const asideRoot = (hubRoot: string) => path.join(hubRoot, 'data', DUPLICATES_DIR, ASIDE);
const asideOf = (hubRoot: string, f: FileName) => path.join(asideRoot(hubRoot), f.kind, f.rel);

/** What a run that was cut off left aside. */
const leftAside = (hubRoot: string): FileName[] => KINDS.flatMap((kind) => [...walk(path.join(asideRoot(hubRoot), kind))].map((rel) => ({ kind, rel })));

/** Deletes what waits aside, and the folders this leaves empty. */
function dropAside(hubRoot: string, f: FileName) {
  const aside = asideOf(hubRoot, f);
  fs.rmSync(aside);
  for (let dir = path.dirname(aside); dir.startsWith(asideRoot(hubRoot)); dir = path.dirname(dir)) {
    try {
      fs.rmdirSync(dir);
    } catch {
      return; // not empty
    }
  }
}

/** Back in its place; false when another file is there now. */
function putBack(hubRoot: string, f: FileName, file: string): boolean {
  const aside = asideOf(hubRoot, f);
  const was = lstatBig(aside);
  if (!was) return true;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.linkSync(aside, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const there = lstatBig(file);
    // Cut off after it was put back, or the same bytes were written again: it is there.
    const same = there?.ino === was.ino && there.dev === was.dev;
    const read = same ? undefined : readWhole(file);
    if (!same && (!read || read.sha256 !== readWhole(aside)?.sha256)) return false;
  }
  dropAside(hubRoot, f);
  return true;
}

/** Everything a cut off run left aside goes back first, whatever plan it was of. */
function putAllBack(hubRoot: string, hub: Bases) {
  for (const f of leftAside(hubRoot)) {
    const file = path.join(hub[f.kind], f.rel);
    if (!putBack(hubRoot, f, file)) throw new Error(`an earlier run left ${asideOf(hubRoot, f)}, and another file took its place at ${file}: look at both`);
  }
}

/** Deletes `file` if it is still the one `read` is of; else it stays and this says why. */
function removeRead(hubRoot: string, f: FileName, file: string, read: Read): string | undefined {
  const aside = asideOf(hubRoot, f);
  if (lstat(aside)) return `an earlier run left ${aside}`;
  if (!untouched(lstatBig(file), read.st)) return 'it changed since it was read';
  fs.mkdirSync(path.dirname(aside), { recursive: true, mode: 0o700 });
  // Another file may take its name right now: what was moved away is looked at again, and only that goes.
  fs.renameSync(file, aside);
  if (!sameFile(lstatBig(aside), read.st)) return `it changed since it was read${putBack(hubRoot, f, file) ? '' : `; the version in between is ${aside}`}`;
  dropAside(hubRoot, f);
  return undefined;
}

/** Whether this portal's files were deleted here: Final Factory's portal has the only copy of those. */
export function originalsRemoved(hubRoot: string): boolean {
  return !!plainSize(path.join(hubRoot, 'data', DUPLICATES_DIR, REMOVED_LOG));
}

/** Asked under both locks, before every batch: nothing may be under way that counts on the originals or takes the copies away. */
function refuseBeside(hubRoot: string, cellRoot: string) {
  const [hubData, cellData] = [path.join(hubRoot, 'data'), path.join(cellRoot, 'data')];
  const migrating = MIGRATING.find((f) => lstat(path.join(hubData, f)));
  if (migrating) throw new Error(`a split or a rollback is under way (data/${migrating}): nothing more was deleted`);
  if (!lstat(path.join(hubData, H4_REPORT))) throw new Error('the main portal is not split (any more): nothing more was deleted');
  if (dropsWaiting(cellData)) throw new Error(UNDOING);
  if (dropsWaiting(hubData)) throw new Error('the main portal has yet to drop attachments an earlier run listed: is it running? Run this again in a few minutes');
  if (!keepsFiles(cellRoot)) throw new Error("Final Factory's portal deletes files for their age (hostGuard.cleanup.mediaDays must be 0 and attachments.retentionDays 3650, as copy-files sets them): its copy would be the only one");
  if (guardDeletes(cellRoot)) throw new Error("Final Factory's data guard may delete old chats, and their pictures with them: set dataGuard.deleteChats to false in its settings first, and leave it so, for its copy would be the only one");
}

/** Deletes the next batches of a plan. It never deletes a file the plan does not list. */
export async function freeOriginals(hubRoot: string, cellRoot: string, o: ApplyOptions): Promise<ApplyResult> {
  const asOwner = o.asOwner ?? direct;
  const asCell = o.asCell ?? direct;
  const size = o.batch ?? BATCH;
  const plan = readPlan(hubRoot, cellRoot, o.plan);
  const [hubData, cellData] = [path.join(hubRoot, 'data'), path.join(cellRoot, 'data')];
  const [hub, cell] = [basesOf(hubRoot), basesOf(cellRoot)];
  const log = path.join(hubData, DUPLICATES_DIR, REMOVED_LOG);
  const out: ApplyResult = { plan: plan.id, batches: 0, removed: { pictures: tally(), attachments: tally(), review: tally() }, bytes: 0, alreadyGone: 0, namedSince: 0, ownerSince: 0, left: tally(), log };
  /** On the disk before this returns. */
  const note = (state: LogState, lines: object[]) =>
    asOwner(() => {
      const fd = fs.openSync(log, 'a', 0o600);
      try {
        fs.writeFileSync(fd, lines.map((l) => `${JSON.stringify({ at: new Date().toISOString(), plan: plan.id, by: o.by, state, ...l })}\n`).join(''));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    });
  const fileOf = (f: PlannedFile) => path.join(hub[f.kind], f.rel);
  const copyOf = (f: PlannedFile) => path.join(cell[f.kind], f.rel);
  const line = (f: PlannedFile) => ({ kind: f.kind, file: fileOf(f), copy: copyOf(f), bytes: f.bytes, sha256: f.sha256, ...(f.ids ? { ids: f.ids } : {}) });
  const gone = (f: PlannedFile, hubs: Map<string, AttachmentRecord>) => (f.ids ? !f.ids.some((id) => hubs.has(id)) : !lstat(fileOf(f)));
  const recordsNow = () => new Map(records(hubData, 'the main portal').map((r) => [r.id, r]));
  const removed = (f: PlannedFile) => {
    add(out.removed[f.kind], f.bytes);
    out.bytes += f.bytes;
  };

  /** Under both locks, with nothing under way beside it. */
  const locked = () => {
    const release = lockMedia([[hubData, asOwner], [cellData, asCell]], 'free-originals');
    try {
      refuseBeside(hubRoot, cellRoot);
      asOwner(() => putAllBack(hubRoot, hub));
      return release;
    } catch (e) {
      release();
      throw e;
    }
  };

  let todo: PlannedFile[];
  locked()();
  {
    const hubs = recordsNow();
    todo = plan.files.filter((f) => !gone(f, hubs));
    out.alreadyGone = plan.files.length - todo.length;
  }
  const cellNamed = await references(cellData, new Date(), { review: true });
  const names = readNames(hubRoot, cellRoot, todo, o, owners(hubData, cellData, cellNamed, o));
  /** Leaves out what the main portal's data names by now. All of the plan that is left, for the pages among it. */
  const unnamed = async (files: PlannedFile[]) => {
    await names.refresh();
    if (names.unreadable.length) throw new Error(`${names.unreadable.length} histories of the main portal do not unpack: what they name is unknown, so nothing more was deleted`);
    const namedBy = namer(names);
    const nameless = files.filter((f) => !namedBy(f));
    const pageStays = pagesStay(hub.review, nameless);
    const free = nameless.filter((f) => !pageStays(f));
    out.namedSince += files.length - free.length;
    return free;
  };

  const wanted = o.batches ?? 1;
  while (todo.length && out.batches < wanted && !out.stopped) {
    const release = locked();
    try {
      const ownerWhy = owners(hubData, cellData, cellNamed, o);
      const owned = todo.filter((f) => {
        const why = ownerWhy(f);
        // An attachment that left the cell is no question of whose it is: the check below stops at it.
        return !why || why === 'notInCell';
      });
      out.ownerSince += todo.length - owned.length;
      todo = await unnamed(owned);

      const batch: PlannedFile[] = [];
      for (let bytes = 0; batch.length < todo.length && batch.length < size.files; ) {
        const next = todo[batch.length];
        if (batch.length && bytes + next.bytes > size.bytes) break;
        batch.push(next);
        bytes += next.bytes;
      }
      if (!batch.length) break;
      out.batches++;
      const hubs = recordsNow();
      const cells = new Map(records(cellData, 'the cell').map((r) => [r.id, r]));
      const users = groupBy([...hubs.values()], (r) => r.sha256);
      const read = new Map<PlannedFile, { original: Read; copy: Read }>();
      const stop = (f: PlannedFile, why: string) => void (out.stopped = { file: fileOf(f), why });
      for (const f of batch) {
        if (gone(f, hubs)) {
          out.alreadyGone++;
          continue;
        }
        const pair = readPair(f.kind, f.rel, hub, cell, asCell);
        if (!pair.ok) stop(f, { notInCell: "Final Factory's portal has no such file any more", copyNotReadable: "Final Factory's copy cannot be read, or is no file of its own in its place", differs: 'the two files are no longer the same, or changed while they were read' }[pair.why]);
        else if (pair.original.sha256 !== f.sha256) stop(f, 'both files changed since the plan');
        else if (f.ids && users.get(f.sha256)?.some((r) => !f.ids!.includes(r.id))) stop(f, 'another attachment of the main portal has this file since the plan');
        else if (f.ids?.some((id) => cells.get(id)?.sha256 !== f.sha256)) stop(f, "Final Factory's portal does not list this attachment any more");
        else read.set(f, pair);
        if (out.stopped) break;
      }
      // Nothing of a batch goes before all of it was read.
      if (out.stopped) break;
      // Reading took a while: what was written meanwhile may name one of them.
      todo = await unnamed(todo);
      const free = new Set(todo);
      const go = [...read.keys()].filter((f) => free.has(f));
      const files = go.filter((f) => !f.ids);
      if (files.length) note('removing', files.map(line));
      const done: PlannedFile[] = [];
      try {
        for (const f of files) {
          const pair = read.get(f)!;
          const why = untouched(lstatBig(copyOf(f)), pair.copy.st) ? asOwner(() => removeRead(hubRoot, f, fileOf(f), pair.original)) : "Final Factory's copy changed since it was read";
          if (why) {
            stop(f, why);
            break;
          }
          done.push(f);
          removed(f);
        }
      } finally {
        const left = files.filter((f) => !done.includes(f));
        if (done.length) note('removed', done.map((f) => ({ kind: f.kind, file: fileOf(f), sha256: f.sha256 })));
        if (left.length) note('stays', left.map((f) => ({ kind: f.kind, file: fileOf(f), sha256: f.sha256 })));
      }
      const listed = go.filter((f) => f.ids);
      if (listed.length && !out.stopped) {
        const changed = listed.find((f) => !untouched(lstatBig(copyOf(f)), read.get(f)!.copy.st));
        if (changed) {
          stop(changed, "Final Factory's copy changed since it was read");
          break;
        }
        note('removing', listed.map((f) => ({ ...line(f), via: "the main portal's next hourly clean-up" })));
        try {
          await forget(hubData, listed.flatMap((f) => f.ids!), asOwner, o);
        } catch (e) {
          // It may have the list in hand already: what its index says later is what happened.
          note('unknown', listed.map((f) => ({ kind: f.kind, sha256: f.sha256, ids: f.ids, why: (e as Error).message })));
          throw e;
        }
        note('dropped', listed.map((f) => ({ kind: f.kind, sha256: f.sha256, ids: f.ids })));
        listed.forEach(removed);
      }
      if (!out.stopped) {
        const did = new Set(batch);
        todo = todo.filter((f) => !did.has(f));
      }
    } finally {
      release();
    }
  }
  {
    const hubs = recordsNow();
    for (const f of todo) if (!gone(f, hubs)) add(out.left, f.bytes);
  }
  return out;
}

/** The running main portal holds its index in memory: it drops the records itself, and its next clean-up the files no record names. */
async function forget(hubData: string, ids: string[], asOwner: AsOwner, o: ApplyOptions) {
  const imports = path.join(hubData, 'attachments', IMPORT_DIR);
  const name = `${importName(new Date().toISOString())}${FREED_SUFFIX}`;
  const [hidden, dir] = [path.join(imports, `.${name}`), path.join(imports, name)];
  asOwner(() => {
    fs.mkdirSync(hidden, { recursive: true });
    writeWhole(path.join(hidden, IMPORT_LIST), { forget: ids } satisfies AttachmentImport);
    fs.renameSync(hidden, dir);
  });
  const until = Date.now() + (o.waitMs ?? 180_000);
  while (lstat(dir)) {
    if (Date.now() > until) {
      // Not left there: a rollback's main portal would drop at its start what the join had just brought back.
      asOwner(() => fs.rmSync(dir, { recursive: true, force: true }));
      throw new Error("the main portal did not confirm the attachments' list in time: is it running? This batch's attachments most likely stay; its index says so for sure once it is idle. Final Factory's copies are untouched");
    }
    await sleep(o.pollMs ?? 1000);
  }
}

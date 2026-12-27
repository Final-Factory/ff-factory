// w11564, w11651: files the main portal and Final Factory's portal both have since the split: chat pictures, attachments and
// report media. Each is on the disk twice; this deletes the main portal's, in two steps.
//
//   planFreeOriginals   reads both files of every pair whole, compares their SHA-256, says what could go, what stays and why,
//                       and writes the list with every SHA-256 to the main portal's data/h4-duplicates/plan-<id>.json. It
//                       deletes nothing.
//   freeOriginals       deletes what one such plan lists, a batch at a time, and nothing else. Each pair is read whole again
//                       just before; the first that is not what the plan says stops it all. Each deleted file is written to
//                       data/h4-duplicates/removed.jsonl first.
//
// A file is listed only when all of this holds, else it stays and is counted under why:
//   - Final Factory's portal has it at the same place, a plain file of its own that the portal's account can read, with the
//     same SHA-256;
//   - it is Final Factory's alone: a session's, an attachment's or a review topic's request is, or a copy (h4Files.ts) listed it;
//   - nothing the main portal has names it: no chat, request, card, report or note. A file named only by a chat that moved to
//     Final Factory stays too, counted apart.
// Chats are never deleted: identical ones are only listed. Nothing brings an original back but the cell's copy: a rollback's
// join copies that to the main portal again, so going back needs as much free disk as this freed.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ATTACHMENT_ID, playerAttachmentOf } from '../shared/attachments.ts';
import type { WorkItem } from '../shared/types.ts';
import { IMPORT_DIR, IMPORT_LIST, SHA256, sourceSession, type AttachmentImport, type AttachmentRecord } from './attachments.ts';
import { blobOf, entries, FREED_SUFFIX, importName, lstat, plainSize, readRuns, records, references, writeWhole, type AsOwner, type FileSide } from './h4Files.ts';
import { mediaLockHolder, takeMediaLock } from './mediaLock.ts';
import { TOMBSTONE, topicRequest } from './mediaRetention.ts';

/** In the main portal's data. */
export const DUPLICATES_DIR = 'h4-duplicates';
export const REMOVED_LOG = 'removed.jsonl';
export const PLAN_ID = /^\d{8}T\d{6}Z-[a-f0-9]{6}$/;
export const BATCH = { bytes: 1024 ** 3, files: 2000 };
/** What the main portal names is read again when it is older than this. */
const NAMES_MS = 15 * 60_000;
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
 * a chat that moved to Final Factory does; gamePlayer: a packed game player.
 */
export type Why = 'notInCell' | 'differs' | 'copyNotReadable' | 'sharedSession' | 'unknownOwner' | 'portalNames' | 'movedChatNames' | 'gamePlayer';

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

export interface ApplyResult {
  plan: string;
  batches: number;
  removed: Record<Kind, Tally>;
  bytes: number;
  /** Of the plan: no longer in the main portal before this run; named by the main portal since, so it stays; still to do. */
  alreadyGone: number;
  namedSince: number;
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

function basesOf(root: string): Bases {
  let review: string | undefined;
  const config = path.join(root, 'config', 'config.json');
  if (lstat(config)) review = (JSON.parse(fs.readFileSync(config, 'utf8')) as { review?: { root?: string } }).review?.root;
  return { pictures: path.join(root, 'data', 'uploads'), attachments: path.join(root, 'data', 'attachments', 'blobs'), review: review ?? path.join(root, 'review') };
}

interface Read {
  sha256: string;
  st: fs.Stats;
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
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return undefined;
    const h = createHash('sha256');
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = fs.readSync(fd, buf); n > 0; n = fs.readSync(fd, buf)) h.update(buf.subarray(0, n));
    const after = lstat(file);
    if (!after || after.ino !== st.ino || after.dev !== st.dev || after.size !== st.size || after.mtimeMs !== st.mtimeMs) return undefined;
    return { sha256: h.digest('hex'), st };
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

type Pair = { ok: true; original: Read } | { ok: false; why: Extract<Why, 'differs' | 'copyNotReadable' | 'notInCell'> };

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
  return { ok: true, original: ours };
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

type Names = Awaited<ReturnType<typeof references>>;

/** Whether the main portal's data names a file, and whether only a chat that moved away does. */
function namer(named: Names) {
  const now = { ...named, inReview: reviewNames(named.review ?? new Set()) };
  const moved = { ...named.moved, inReview: reviewNames(named.moved.review ?? new Set()) };
  const by = (n: typeof now | typeof moved, f: Pick<PlannedFile, 'kind' | 'rel' | 'ids'>) =>
    f.kind === 'review' ? n.inReview(f.rel) : f.kind === 'attachments' ? (f.ids ?? []).some((id) => n.attachments.has(id)) : n.pictures.has(f.rel.slice(0, f.rel.lastIndexOf('.')));
  return (f: Pick<PlannedFile, 'kind' | 'rel' | 'ids'>): Extract<Why, 'portalNames' | 'movedChatNames'> | undefined => (by(now, f) ? 'portalNames' : by(moved, f) ? 'movedChatNames' : undefined);
}

const hubNames = (hubData: string, o: FreeOptions) => references(hubData, o.now ?? new Date(), { review: true, moved: (sid) => o.ownerOf(sid) === 'ff' });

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

function example(f: Pick<PlannedFile, 'kind' | 'rel' | 'ids'>, hub: Bases, cell: Bases): Example {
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
  const runs = readRuns(cellData).filter((r) => !r.undone);
  const named = await hubNames(hubData, o);
  const cellNamed = await references(cellData, o.now ?? new Date(), { review: true });
  const namedBy = namer(named);
  const kinds = Object.fromEntries(KINDS.map((k): [Kind, KindCounts] => [k, { total: tally(), free: tally(), bytesLinkedElsewhere: 0, kept: {} }])) as Record<Kind, KindCounts>;
  const files: PlannedFile[] = [];
  const movedExamples: Example[] = [];

  /** `side`: whose it is, asked only of a file the cell has too. */
  const look = (f: Omit<PlannedFile, 'bytes' | 'sha256'>, side: () => Why | undefined, sha256?: string) => {
    const bytes = plainSize(path.join(hub[f.kind], f.rel));
    if (bytes === undefined) return;
    const c = kinds[f.kind];
    add(c.total, bytes);
    const keep = (why: Why) => add((c.kept[why] ??= tally()), bytes);
    if (!lstat(path.join(cell[f.kind], f.rel))) return keep('notInCell');
    const why = side() ?? namedBy(f);
    if (why) {
      if (why === 'movedChatNames' && movedExamples.length < EXAMPLES) movedExamples.push(example(f, hub, cell));
      return keep(why);
    }
    const pair = readPair(f.kind, f.rel, hub, cell, asCell);
    if (!pair.ok) return keep(pair.why);
    if (sha256 && pair.original.sha256 !== sha256) return keep('differs');
    add(c.free, bytes);
    if (pair.original.st.nlink > 1) c.bytesLinkedElsewhere += bytes;
    files.push({ ...f, bytes, sha256: pair.original.sha256 });
  };
  const sessionSide = (sid: string | undefined, known: boolean): Why | undefined => {
    const side = sid ? o.ownerOf(sid) : 'unknown';
    return side === 'hub' || side === 'both' ? 'sharedSession' : side === 'ff' || known ? undefined : 'unknownOwner';
  };

  const copiedPictures = new Set(runs.flatMap((r) => Object.keys(r.pictures)));
  for (const sid of entries(hub.pictures, 'dirs')) {
    for (const name of entries(path.join(hub.pictures, sid), 'files')) {
      const rel = `${sid}/${name}`;
      if (name === TOMBSTONE || !/^[\w-]+\/[\w-]+\.[\w-]+$/.test(rel)) continue;
      look({ kind: 'pictures', rel }, () => sessionSide(sid, copiedPictures.has(rel)));
    }
  }

  const copiedIds = new Set(runs.flatMap((r) => r.attachments));
  const inCell = new Map(records(cellData, 'the cell').map((r) => [r.id, r]));
  const bySha = new Map<string, AttachmentRecord[]>();
  for (const r of records(hubData, 'the main portal')) bySha.set(r.sha256, [...(bySha.get(r.sha256) ?? []), r]);
  for (const [sha, list] of [...bySha].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // One record that stays keeps the file, and with it the others.
    const side = () => {
      for (const r of list) {
        const why = playerAttachmentOf(r.name) ? 'gamePlayer' : inCell.get(r.id)?.sha256 !== sha ? 'notInCell' : sessionSide(sourceSession(r), copiedIds.has(r.id) || cellNamed.attachments.has(r.id));
        if (why) return why;
      }
    };
    look({ kind: 'attachments', rel: `${sha.slice(0, 2)}/${sha}`, ids: list.map((r) => r.id) }, side, sha);
  }

  const sideOf = topicSides(hubData, cellData, cellNamed.review ?? new Set());
  for (const rel of walk(hub.review)) {
    if (path.posix.basename(rel) === TOMBSTONE) continue;
    look({ kind: 'review', rel }, () => {
      const side = rel.includes('/') ? sideOf(rel.split('/')[0]) : 'unknown';
      return side === 'hub' ? 'sharedSession' : side === 'ff' ? undefined : 'unknownOwner';
    });
  }

  const chats = sameChats(hubRoot, cellRoot);
  const at = (o.now ?? new Date()).toISOString();
  const id = `${at.replace(/\.\d+/, '').replace(/[-:]/g, '')}-${randomBytes(3).toString('hex')}`;
  const dir = path.join(hubData, DUPLICATES_DIR);
  asOwner(() => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeWhole(path.join(dir, `plan-${id}.json`), { id, at, hubRoot, cellRoot, files, chats } satisfies FreePlan);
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
    unreadableHistories: named.unreadable,
    freed: false,
  };
}

function readPlan(hubRoot: string, cellRoot: string, id: string): FreePlan {
  if (!PLAN_ID.test(id)) throw new Error(`${id} is no plan's id`);
  const file = path.join(hubRoot, 'data', DUPLICATES_DIR, `plan-${id}.json`);
  if (!lstat(file)?.isFile()) throw new Error(`there is no plan ${id}: list first`);
  const plan = JSON.parse(fs.readFileSync(file, 'utf8')) as FreePlan;
  if (plan.id !== id || plan.hubRoot !== hubRoot || plan.cellRoot !== cellRoot || !Array.isArray(plan.files)) throw new Error(`plan ${id} is not of these two portals`);
  for (const f of plan.files) {
    const parts = typeof f.rel === 'string' ? f.rel.split('/') : [];
    const fine = KINDS.includes(f.kind) && parts.length > 1 && !parts.some((p) => !p || p === '.' || p === '..') && SHA256.test(f.sha256) && Number.isSafeInteger(f.bytes);
    const blob = f.kind !== 'attachments' || (f.rel === `${f.sha256.slice(0, 2)}/${f.sha256}` && !!f.ids?.length && f.ids.every((x) => ATTACHMENT_ID.test(x)));
    if (!fine || !blob) throw new Error(`plan ${id} is damaged`);
  }
  return plan;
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
  const out: ApplyResult = { plan: plan.id, batches: 0, removed: { pictures: tally(), attachments: tally(), review: tally() }, bytes: 0, alreadyGone: 0, namedSince: 0, left: tally(), log };
  /** On the disk before the file goes, so that no deletion is ever missing from it. */
  const note = (lines: object[]) =>
    asOwner(() => {
      const fd = fs.openSync(log, 'a', 0o600);
      try {
        fs.writeFileSync(fd, lines.map((l) => `${JSON.stringify({ at: new Date().toISOString(), plan: plan.id, by: o.by, ...l })}\n`).join(''));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    });
  const line = (f: PlannedFile) => ({ kind: f.kind, file: path.join(hub[f.kind], f.rel), copy: path.join(cell[f.kind], f.rel), bytes: f.bytes, sha256: f.sha256, ...(f.ids ? { ids: f.ids } : {}) });

  let namedBy: ReturnType<typeof namer> | undefined;
  let namesAt = 0;
  let todo = plan.files;
  const gone = (f: PlannedFile, hubs: Map<string, AttachmentRecord>) => (f.ids ? !f.ids.some((id) => hubs.has(id)) : !lstat(path.join(hub[f.kind], f.rel)));
  const recordsNow = () => new Map(records(hubData, 'the main portal').map((r) => [r.id, r]));
  {
    const hubs = recordsNow();
    todo = todo.filter((f) => !gone(f, hubs));
    out.alreadyGone = plan.files.length - todo.length;
  }

  const wanted = o.batches ?? 1;
  while (todo.length && out.batches < wanted && !out.stopped) {
    const releases: (() => void)[] = [];
    try {
      for (const data of [hubData, cellData]) {
        const release = (data === hubData ? asOwner : asCell)(() => takeMediaLock(data, 'free-originals'));
        if (!release) throw new Error(`${mediaLockHolder(data)} is deleting files: run this again after it`);
        releases.push(() => (data === hubData ? asOwner : asCell)(release));
      }
      if (!namedBy || Date.now() - namesAt > NAMES_MS) {
        namesAt = Date.now();
        const named = await hubNames(hubData, o);
        if (named.unreadable) throw new Error(`${named.unreadable} histories of the main portal do not unpack: what they name is unknown, so nothing more was deleted`);
        namedBy = namer(named);
        const free = todo.filter((f) => !namedBy!(f));
        out.namedSince += todo.length - free.length;
        todo = free;
      }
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
      const users = new Map<string, string[]>();
      for (const r of hubs.values()) users.set(r.sha256, [...(users.get(r.sha256) ?? []), r.id]);
      const forgets: PlannedFile[] = [];
      for (const f of batch) {
        const file = path.join(hub[f.kind], f.rel);
        if (gone(f, hubs)) {
          out.alreadyGone++;
          continue;
        }
        const stop = (why: string) => void (out.stopped = { file, why });
        const pair = readPair(f.kind, f.rel, hub, cell, asCell);
        if (!pair.ok) stop({ notInCell: "Final Factory's portal has no such file any more", copyNotReadable: "Final Factory's copy cannot be read, or is no file of its own in its place", differs: 'the two files are no longer the same, or changed while they were read' }[pair.why]);
        else if (pair.original.sha256 !== f.sha256) stop('both files changed since the plan');
        else if (f.ids && users.get(f.sha256)?.some((id) => !f.ids!.includes(id))) stop('another attachment of the main portal has this file since the plan');
        else if (f.ids?.some((id) => cells.get(id)?.sha256 !== f.sha256)) stop("Final Factory's portal does not list this attachment any more");
        if (out.stopped) break;
        if (f.ids) {
          forgets.push(f);
          continue;
        }
        note([line(f)]);
        asOwner(() => fs.rmSync(file));
        add(out.removed[f.kind], f.bytes);
        out.bytes += f.bytes;
      }
      if (forgets.length && !out.stopped) {
        note(forgets.map((f) => ({ ...line(f), via: "the main portal's next hourly clean-up" })));
        try {
          await forget(hubData, forgets.flatMap((f) => f.ids!), asOwner, o);
        } catch (e) {
          note([{ kind: 'attachments', notRemoved: forgets.map((f) => f.sha256), why: (e as Error).message }]);
          throw e;
        }
        for (const f of forgets) {
          add(out.removed.attachments, f.bytes);
          out.bytes += f.bytes;
        }
      }
      if (!out.stopped) todo = todo.slice(batch.length);
    } finally {
      for (const release of releases.reverse()) release();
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
      throw new Error("the main portal did not take the attachments' list: is it running? This batch's attachments stay");
    }
    await sleep(o.pollMs ?? 1000);
  }
}

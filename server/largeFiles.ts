/**
 * The one retention rule for large files (w11647, docs/retention.md): lists what nothing has used for `retention.days`, and with
 * `retention.delete` on removes it, oldest first, a small batch an hour.
 *
 * - A list every day (list.json, and "large files:" lines in the log): what would go, by place and age, and what stays and why.
 * - A batch deletes only what that list names, and judges each file again right before: the setting, its use, its size and date.
 * - Only the file goes. Its folder's tombstone (mediaRetention.ts) keeps its name and date, and the page shows those in its place.
 * - Nothing goes that cannot be judged: a source of uses that cannot be read, or another portal of the same split that has not said what
 *   it uses, keeps every file.
 * - The main portal also lists which of its files could go early because the Final Factory portal has and keeps the same one (`Copies`),
 *   and with `retention.deleteCopies` on removes them: both copies are read in full right before each (`batchCopies`, `confirmCopy`).
 *   Never the other way round, so no file can go in both because the other has it.
 * - One deleter at a time: a batch holds the portal's media lock (mediaLock.ts, w11651).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { playerAttachmentOf } from '../shared/attachments.ts';
import { sourceSession, type AttachmentRecord, type AttachmentStore } from './attachments.ts';
import { breathe, collectUses, IN_USE, LARGE_EXT, TranscriptScans, type UseNow, type Uses, type UseSources } from './inUse.ts';
import { dropsWaiting } from './h4Files.ts';
import { DUPLICATES_DIR, REMOVED_LOG } from './h4FreeOriginals.ts';
import { whileCleaning } from './whileCleaning.ts';
import { topicRequest, writeTombstone } from './mediaRetention.ts';
import type { RetentionSettings } from './retention.ts';
import { fileWrites } from './writeLane.ts';

const DAY = 86_400_000;
const WEEKS = 4;
export const LARGE_FILE = new RegExp(`\\.(?:${LARGE_EXT})$`, 'i');

export const PLACES = ['uploads', 'review', 'report media', 'attachments', 'voice recordings'] as const;
export type Place = (typeof PLACES)[number];

interface Item {
  place: Place;
  /** Absolute. An attachment's is its stored file. */
  file: string;
  name: string;
  bytes: number;
  mtimeMs: number;
  /** The file's own last use: its date, an attachment's last sending. */
  ownAt: number;
  /** Its date before the move, from the other portal's copy: `mtimeMs` and `ownAt` are the move's. */
  before?: number;
  /** Its records as listed. */
  stamp?: string;
  /** The move gave it its date. */
  moved?: true;
  tokens: string[];
  /** What it belongs to, a session or a request; one that no portal knows any more counts from when that was first seen. */
  owner?: string;
  /** A video's web preview, which goes with it. */
  with?: { file: string; bytes: number };
  /** Every attachment record with this content: they go together or not at all. */
  ids?: string[];
  /** Never by this rule: a packed game player (it has its own two days), an attachment being used right now. */
  held?: string;
  nlink: number;
  inode: string;
  ctimeMs?: number;
}

/** A large file kept outside this portal's folders, judged by the same uses (server/computerFiles.ts, w11680). */
export interface OtherItem {
  name: string;
  bytes: number;
  changedMs: number;
  ownAt: number;
  tokens: string[];
  held?: string;
}
export interface OtherVerdict {
  why: 'due' | 'young' | 'in use' | 'unknown';
  /** When its last use ended. */
  at?: number;
}

/** A file on the list: what a batch may delete. */
export interface DueFile {
  place: Place;
  file: string;
  bytes: number;
  mtimeMs: number;
  /** When its last use ended. */
  usedAt: string;
  /** This portal's own setting keeps it. */
  held?: true;
}

export interface Tally {
  files: number;
  bytes: number;
}
const none = (): Tally => ({ files: 0, bytes: 0 });
const add = (t: Tally, bytes: number) => {
  t.files++;
  t.bytes += bytes;
};

export const AGES = ['30-60', '60-90', '90-180', 'over 180'] as const;
const ageOf = (days: number) => (days < 60 ? AGES[0] : days < 90 ? AGES[1] : days < 180 ? AGES[2] : AGES[3]);

export interface PlaceList {
  all: Tally;
  /** Unused for its days: what the rule removes. `bytes` is what the disk gets back: a file with another name elsewhere counts 0. */
  due: Tally;
  byAge: Record<string, Tally>;
  /** Of those, what this portal's own setting for the place keeps anyway. */
  heldBySetting: Tally;
  young: Tally;
  inUse: Tally;
  /** Old enough, but whether something uses it could not be told. */
  unknown: Tally;
  /** Of the newer ones, those of a session or request no portal knows any more: their days count from when that was first seen. */
  ownerGone: Tally;
  /** Of the due ones, those with another name on this disk that stays: deleting this name frees nothing. */
  linked: Tally;
  /** Stored, or an attachment last sent, in the last 7 days. */
  newLast7Days: Tally;
  /** With the same content in the other portal; undefined: not compared yet. */
  alsoInOther?: Tally;
  /** Of those, the ones in use here. */
  copiesInUse?: Tally;
  /** Bytes that come due in each of the next 4 weeks (the first with everything due already). */
  weeks: number[];
  /** The same without files whose content the other portal has too. */
  weeksWithoutCopies?: number[];
  /** Files the move gave a new date: those whose date before it is known, and those that count from the move. */
  dated: Tally;
  undated: Tally;
}

/** Why a file both portals have stays here (docs/retention.md, "Files both portals have"). */
export const STAYS = ['in use here', 'used here in the last days', 'whose it is not known', 'the copy goes soon or its use is not known', 'another name on this disk', 'no old link leads to the copy'] as const;
/** The places whose old link in the main portal leads to the other one once the file is gone here (h4Forward.ts, MEDIA). */
const LINKED: readonly Place[] = ['uploads', 'review', 'attachments'];
/** The other must keep its copy at least this much longer. */
const KEEPS_ON_MS = DAY;

/** The main portal's files the other portal has too, by content read in full on both sides, in the same place. */
export interface Copies {
  /** Would go: the other portal keeps its copy, and nothing of this portal uses the file. Not those the days alone remove. */
  go: Tally;
  byPlace: Partial<Record<Place, Tally>>;
  /** Of those, what is on this list as in use: only the other portal uses it. */
  inUseThere: Tally;
  /** Of those, what this portal's own setting for the place keeps anyway. */
  heldBySetting: Tally;
  stays: Partial<Record<(typeof STAYS)[number], Tally>>;
  /** Not proven: the other portal has no file there, or another content. */
  noCopy: Tally;
  files: { place: Place; file: string; bytes: number; sha256: string }[];
}

export interface LargeFileList {
  at: string;
  days: number;
  delete: boolean;
  places: Record<Place, PlaceList>;
  /** Why files are kept as unknown. */
  unread: string[];
  due: DueFile[];
  /** The main portal only, once both have read all their files. */
  copies?: Copies;
  freeBytes?: number;
}

/** What one half of a split portal tells the other. */
interface Said {
  v: 1;
  at: number;
  /** Uses that ended longer ago are left out. */
  horizonDays: number;
  /** When the word of this portal was made that it had then: it has read its own transcripts of the workers in use here. */
  heard?: number;
  unread: string[];
  uses: [string, number][];
  /** Its own memory of uses was lost then. */
  restarted?: number;
  /** `<size>:<sha256>` of its files; missing until they are all read. */
  contents?: string[];
  /** The main portal only: file (its place and path, an attachment's hash), content, own date. */
  dates?: [string, string, number][];
  /**
   * The project portal only: file and content as in `dates`, each read in full, that it keeps now, and until when by its own judgement
   * (-1: in use). Never one it could delete.
   */
  keeps?: [string, string, number][];
  /** When `keeps` was judged: the rest of the word may be newer. */
  keepsAt?: number;
}
const HORIZON_DAYS = 120;
/** How long a use that ended is remembered, and longer when the rule's days are. */
const REMEMBER_DAYS = 400;
/** What was removed within this counts toward the hour's cap, so a restart does not start a new one. */
const CAP_WINDOW_MS = 55 * 60_000;
/** What the lines of a removed copy name as their plan, in the record h4FreeOriginals.ts keeps. */
const COPIES_PLAN = 'retention.deleteCopies';
/** The other portal's word is good this long for a list, and for a deletion. */
const SAID_LIST_MS = 26 * 3_600_000;
const SAID_DELETE_MS = 3 * 3_600_000;
/** Bytes a second when it reads whole files. */
const READ_RATE = 8 * 1024 * 1024;
export const EXCHANGE_MAX_BYTES = 32 * 1024 * 1024;
/** How the main portal asks: the other's word names the content of every file, far over what a cell's answer may hold otherwise (64 KB). */
export const LARGE_FILES_CALL = { deadlineMs: 120_000, maxBytes: EXCHANGE_MAX_BYTES };

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const NOT_HEARD = (other: string) => `${other} has not yet read its own transcripts of the workers in use here`;
/** Whether the other portal made its word after hearing of each of these workers' use, of those it knows too. */
const heardAll = ({ said, uses }: { said: Said; uses: Uses }, since: [string, number][]) => !!said.heard && since.every(([t, at]) => at <= said.heard! || !uses.has(t));

interface Memory {
  /** Finished workers whose whole transcript is in `seen`: id -> their last activity then. */
  read?: Record<string, string>;
  /** token -> when it was last seen in use: for a use whose end nothing dates (a card answered, a timer fired). */
  seen: Record<string, number>;
  /** owner token -> when it was first found gone. */
  gone: Record<string, number>;
  /** Worker -> when this portal first found it in use, of this use: the other must have heard that since (Said.heard). */
  since?: Record<string, number>;
  /** As `seen`, but only this portal's own uses (UseNow.here): the main portal's, for `Copies`. */
  here?: Record<string, number>;
  /** When `here` was last written: what `seen` got later (an older version ran, or the other had said nothing yet) counts as this portal's own. */
  hereAt?: number;
  /** The memory was lost then: every use may have lasted until that day. */
  restarted?: number;
}

export interface MovedFiles {
  /** When the split was made; a file changed later has a date of its own. Undefined or Infinity: not known. */
  splitAt(): number | undefined;
  /** The later copies of attachments: each made these last used at `at`. */
  runs(): { at: string; attachments: string[]; undone?: string }[];
}

export interface LargeFilesDeps {
  dataDir: string;
  uploadsDir: string;
  reviewRoot: string;
  reportsRoot: string;
  attachments: Pick<AttachmentStore, 'all' | 'blobPath' | 'isPinned' | 'expire'>;
  uses: Omit<UseSources, 'now'>;
  settings(): RetentionSettings;
  /** The other half of a split portal: its word is needed before anything goes. */
  other?: string;
  /** In the portal the files were moved to: what the move dated (its copies did not keep the dates). */
  moved?: MovedFiles;
  /** In the portal the files were moved from: when. */
  splitAt?(): number | undefined;
  /** Free bytes of the data disk. */
  free?(): Promise<number | undefined>;
  /** Whether this portal may delete whole chats (dataGuard.deleteChats), and their pictures with them. */
  losesChats?(): boolean;
  log(line: string): void;
  now?(): number;
  /** Bytes a second when it compares contents (the disk also serves the page). */
  readRate?: number;
}

/** A copy the main portal is about to remove: is the other's still there, the same, and kept? (`confirmCopy`) */
export interface CopyQuestion {
  place: Place;
  /** Every place and path of it, as in `Said.keeps`. */
  places: string[];
  bytes: number;
  sha256: string;
  /** The days without use after which the main portal would remove it by its own rule; null: never. */
  lasts: number | null;
}
export type CopyAnswer = { ok: true; inode: string } | { ok: false; why: string; stop?: true };

export interface Batch {
  files: number;
  bytes: number;
  /** Named by the list, but not due any more when it was judged again. */
  skipped: number;
  failed: number;
  stopped?: string;
}

export class LargeFiles {
  private readonly d: LargeFilesDeps;
  private readonly now: () => number;
  private readonly dir: string;
  private readonly scans = new TranscriptScans();
  private memory?: Memory;
  private said?: { at: number; said: Said; uses: Uses; contents?: Set<string>; dates?: Map<string, number>; keeps?: Map<string, number> };
  private mine?: Said;
  private hashes?: Record<string, { bytes: number; mtimeMs: number; sha: string }>;
  private contents?: string[];
  private keeps?: Said['keeps'];
  private keepsAt?: number;
  private listedCopies = false;
  /** The project portal: file and content as in `Said.dates` -> the main portal's date of a copy it was about to remove. */
  private keptDates?: Record<string, number>;
  private confirming?: { at: number; said: LargeFiles['said']; judging: Awaited<ReturnType<LargeFiles['judging']>> };
  private busy: Promise<unknown> = Promise.resolve();

  constructor(d: LargeFilesDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.dir = path.join(d.dataDir, 'large-files');
  }

  /** One pass at a time. */
  private alone<T>(run: () => Promise<T>): Promise<T> {
    const r = this.busy.then(run, run);
    this.busy = r.catch(() => undefined);
    return r;
  }

  get listFile() {
    return path.join(this.dir, 'list.json');
  }
  private get keptDatesFile() {
    return path.join(this.dir, 'kept-dates.json');
  }
  private get memoryFile() {
    return path.join(this.dir, 'in-use.json');
  }
  get deletedFile() {
    return path.join(this.dir, 'deleted.jsonl');
  }

  // ---------------------------------------------------------------- the list

  /** Lists every place, deletes nothing. */
  list(): Promise<LargeFileList> {
    return this.alone(async () => {
      const now = this.now();
      const s = this.d.settings();
      const { judge, unread, here } = await this.judging(now, SAID_LIST_MS);
      const items = await this.items();
      const list = this.tally(items, judge, s, now, unread);
      await this.keep(items, judge, s, now);
      const copies = unread.length ? undefined : await this.copies(items, judge, here, s, now);
      if (copies) list.copies = copies;
      this.listedCopies = !!copies;
      // with the owners first found gone today
      await fileWrites.writeJson(this.memoryFile, this.memory);
      const free = await this.d.free?.().catch(() => undefined);
      if (free !== undefined) list.freeBytes = free;
      await fsp.mkdir(this.dir, { recursive: true });
      await fileWrites.writeJson(this.listFile, list);
      for (const line of describeList(list, s)) this.d.log(line);
      return list;
    });
  }

  private tally(items: Item[], judge: Judge, s: RetentionSettings, now: number, unread: string[]): LargeFileList {
    const places = {} as Record<Place, PlaceList>;
    const others = this.said?.contents;
    for (const p of PLACES) {
      places[p] = { all: none(), due: none(), byAge: {}, heldBySetting: none(), young: none(), inUse: none(), unknown: none(), ownerGone: none(), linked: none(), newLast7Days: none(), dated: none(), undated: none(), weeks: Array(WEEKS).fill(0) as number[] };
      if (others && this.contents) Object.assign(places[p], { alsoInOther: none(), copiesInUse: none(), weeksWithoutCopies: Array(WEEKS).fill(0) as number[] });
    }
    const due: DueFile[] = [];
    const verdicts = items.map((i) => ({ i, v: judge(i, daysFor(i.place, s)) }));
    // Several names of one file: the space comes back with the last of them.
    const names = new Map<string, number>();
    for (const { i, v } of verdicts) if (i.nlink > 1 && v.why === 'due') names.set(i.inode, (names.get(i.inode) ?? 0) + 1);
    const counted = new Set<string>();
    for (const { i, v } of verdicts) {
      const p = places[i.place];
      const bytes = i.bytes + (i.with?.bytes ?? 0);
      add(p.all, bytes);
      if ((i.before ?? i.mtimeMs) > now - 7 * DAY) add(p.newLast7Days, bytes);
      if (i.moved) add(i.before === undefined ? p.undated : p.dated, bytes);
      const copy = !!others && this.hasCopy(i, others);
      if (copy && p.alsoInOther) add(p.alsoInOther, bytes);
      if (copy && p.copiesInUse && v.why === 'in use') add(p.copiesInUse, bytes);
      if (v.at !== undefined) {
        const week = Math.max(0, Math.ceil((v.at + daysFor(i.place, s) * DAY - now) / (7 * DAY)) - 1);
        if (week < WEEKS && i.nlink === 1) {
          p.weeks[week] += bytes;
          if (!copy && p.weeksWithoutCopies) p.weeksWithoutCopies[week] += bytes;
        }
      }
      if (v.why !== 'due') {
        add(v.why === 'young' ? p.young : v.why === 'in use' ? p.inUse : p.unknown, bytes);
        if (v.gone) add(p.ownerGone, bytes);
        continue;
      }
      let frees = bytes;
      if (i.nlink > 1) {
        const all = names.get(i.inode) === i.nlink;
        if (!all) add(p.linked, bytes);
        frees = all && !counted.has(i.inode) ? bytes : 0;
        counted.add(i.inode);
      }
      add(p.due, frees);
      add((p.byAge[ageOf((now - v.at!) / DAY)] ??= none()), frees);
      const held = heldBySetting(i.place, v.at!, s, now);
      if (held) add(p.heldBySetting, frees);
      due.push({ place: i.place, file: i.file, bytes: i.bytes, mtimeMs: i.mtimeMs, usedAt: new Date(v.at!).toISOString(), ...(held ? { held } : {}) });
    }
    due.sort((a, b) => a.usedAt.localeCompare(b.usedAt) || a.file.localeCompare(b.file));
    return { at: new Date(now).toISOString(), days: s.days, delete: s.delete, places, unread, due };
  }

  // ---------------------------------------------------------------- files both portals have

  /** This portal lists what it could leave to the other; the other never does. */
  private get lends(): boolean {
    return !!this.d.other && !this.d.moved;
  }

  /** The content of a file as it was read in full, not as its name says; undefined when it changed since or was not read. */
  private contentOf(i: Item): string | undefined {
    const h = this.hashes?.[i.file];
    return h && h.bytes === i.bytes && h.mtimeMs === i.mtimeMs && (!i.ids || h.sha === path.basename(i.file)) ? `${h.bytes}:${h.sha}` : undefined;
  }

  /** Where the file is, the same in both portals: an attachment is in as many places as it has records. */
  private placesOf(i: Item): string[] {
    return i.ids?.map((id) => `attachments/${id}`) ?? [this.placeOf(i.file)];
  }

  /** For the main portal: each file here that stays, and until when. By this portal's own judgement, which no copy elsewhere changes. */
  private async keep(items: Item[], judge: Judge, s: RetentionSettings, now: number): Promise<void> {
    if (!this.d.moved || !this.hashes) return;
    const out: NonNullable<Said['keeps']> = [];
    for (const [n, i] of items.entries()) {
      if (n % 500 === 499) await breathe();
      const [content, days] = [this.contentOf(i), daysFor(i.place, s)];
      const v = judge(i, days);
      if (!content || (v.why !== 'in use' && v.why !== 'young') || (i.place === 'uploads' && this.d.losesChats?.())) continue;
      for (const p of this.placesOf(i)) out.push([p, content, v.why === 'in use' ? -1 : v.at! + days * DAY]);
    }
    Object.assign(this, { keeps: out, keepsAt: now });
  }

  /** Whether a list can say now what it could not at the last one: both portals have read their files since. */
  get owesCopies(): boolean {
    return !this.listedCopies && this.canList(this.now()) && !this.said!.said.unread.length && !this.mine?.unread.length;
  }

  /** Both have read their files, and the other said lately what it keeps. */
  private canList(now: number): boolean {
    const at = this.said?.said.keepsAt;
    return this.lends && !!this.hashes && !!this.said?.keeps && typeof at === 'number' && at <= now + HOUR && now - at <= SAID_LIST_MS;
  }

  private async copies(items: Item[], judge: Judge, here: Uses, s: RetentionSettings, now: number): Promise<Copies | undefined> {
    if (!this.canList(now) || !this.said?.keeps) return undefined;
    const out: Copies = { go: none(), byPlace: {}, inUseThere: none(), heldBySetting: none(), stays: {}, noCopy: none(), files: [] };
    for (const [n, i] of items.entries()) {
      if (n % 500 === 499) await breathe();
      const c = this.copyOf(i, judge, here, s, now);
      if (c.is === 'due') continue;
      if (c.is === 'no copy') {
        add(out.noCopy, i.bytes);
        continue;
      }
      if (c.is === 'stays') {
        add((out.stays[c.why] ??= none()), i.bytes);
        continue;
      }
      add(out.go, i.bytes);
      add((out.byPlace[i.place] ??= none()), i.bytes);
      if (c.inUseThere) add(out.inUseThere, i.bytes);
      if (c.held) add(out.heldBySetting, i.bytes);
      out.files.push({ place: i.place, file: i.file, bytes: i.bytes, sha256: c.sha256 });
    }
    return out;
  }

  /** What this portal may do with one file because the other has it too: the list and the deletion judge by this alone. */
  private copyOf(i: Item, judge: Judge, here: Uses, s: RetentionSettings, now: number): CopyVerdict {
    const [keeps, theirs] = [this.said?.keeps, this.said?.uses];
    const days = daysFor(i.place, s);
    const v = judge(i, days);
    if (v.why === 'due') return { is: 'due' };
    const [content, places] = [this.contentOf(i), this.placesOf(i)];
    const until = places.map((p) => (content ? keeps?.get(`${p}\n${content}`) : undefined));
    // In another place, or gone there, is no copy: a link would not find it.
    if (!content || !theirs || until.some((u) => u === undefined) || !until.length) return { is: 'no copy' };
    const split = this.d.splitAt?.();
    let used = this.memory?.restarted ?? 0;
    for (const t of i.tokens) used = Math.max(used, here.get(t) ?? 0);
    // A name alone ("n:") says nothing of whose it is.
    const ours = i.tokens.some((t) => /^[swrt]:/.test(t) && here.has(t));
    const known = ours || i.tokens.some((t) => !t.startsWith('n:') && theirs.has(t));
    // One that is this portal's own, or changed or was sent on here since the split, or that nothing says is the other's.
    const own = Math.max(i.ownAt, i.mtimeMs);
    const asOwn = ours || !(split !== undefined && Number.isFinite(split) && own <= split);
    const recent = (at: number) => !(at <= now - days * DAY);
    const why: (typeof STAYS)[number] | undefined =
      used === IN_USE || i.held ? 'in use here'
      : !known ? 'whose it is not known'
      : recent(used) || (asOwn && recent(own)) ? 'used here in the last days'
      : until.some((u) => u! <= now + KEEPS_ON_MS) ? 'the copy goes soon or its use is not known'
      : i.nlink > 1 ? 'another name on this disk'
      : !LINKED.includes(i.place) ? 'no old link leads to the copy'
      : undefined;
    if (why) return { is: 'stays', why };
    return { is: 'go', sha256: content.slice(content.indexOf(':') + 1), inUseThere: v.why === 'in use', held: !!heldBySetting(i.place, Math.max(used, own), s, now) };
  }

  /**
   * The main portal only, with `retention.deleteCopies` on: removes the files of the last list's `copies`, within the same hourly cap as
   * `batch`. For each it reads its own copy in full, has the other portal read its own and say that it keeps it (`ask`), and then judges
   * the file again. It leaves no "removed" words, since the file is not gone: its old link leads to the other copy while `leads` says so.
   */
  batchCopies(ask: (q: CopyQuestion) => Promise<CopyAnswer>, leads: () => boolean): Promise<Batch | undefined> {
    return this.alone(async () => {
      const s = this.d.settings();
      if (!s.deleteCopies || !s.batchBytes || !s.batchFiles || !this.lends || !this.hashes) return undefined;
      const list = await this.lastList();
      const from = list && list.days === s.days ? (list.copies?.files ?? []) : [];
      if (!from.length) return undefined;
      if (!leads()) {
        this.d.log('large files: no copies removed this hour: old links do not lead to the other portal');
        return undefined;
      }
      const turn = await whileCleaning(this.d.dataDir, 'large-file copies', () => this.dropCopies(from, list!, ask, leads), { onlyLocked: true });
      if ('done' in turn) return turn.done;
      this.d.log(`large files: no copies removed this hour, ${turn.held} is deleting files`);
      return undefined;
    });
  }

  private async dropCopies(from: Copies['files'], list: LargeFileList, ask: (q: CopyQuestion) => Promise<CopyAnswer>, leads: () => boolean): Promise<Batch> {
    const out: Batch = { files: 0, bytes: 0, skipped: 0, failed: 0 };
    const start = this.d.settings();
    const at = this.now();
    const { judge, unread, again, here } = await this.judging(at, SAID_DELETE_MS);
    const before = await this.removedLately().catch((e: Error) => void unread.push(`what was removed this hour cannot be read: ${e.message}`));
    if (unread.length || !before) {
      this.d.log(`large files: no copies removed this hour: ${unread.join('; ')}`);
      return { ...out, stopped: unread.join('; ') };
    }
    const goes = (i: Item, s: RetentionSettings) => {
      const c = this.copyOf(i, judge, here, s, at);
      return c.is === 'go' && !c.held;
    };
    const there = new Map((await this.items()).map((i) => [`${i.place}\n${i.file}`, i]));
    const by: Partial<Record<Place, Tally>> = {};
    const refused = new Map<string, number>();
    let taken = before.bytes;
    for (const f of from) {
      if (before.files + out.files >= start.batchFiles || taken >= start.batchBytes) break;
      if (this.d.other && (!this.said || this.now() - this.said.at > SAID_DELETE_MS)) {
        out.stopped = `${this.d.other} has not said lately what it uses`;
        break;
      }
      const i = there.get(`${f.place}\n${f.file}`);
      if (!i) continue; // gone since the list
      if (!goes(i, start)) {
        out.skipped++;
        continue;
      }
      const bytes = i.bytes + (i.with?.bytes ?? 0);
      if (taken && taken + bytes > start.batchBytes) continue; // in an hour with room for it
      try {
        if ((await hashSlowly(i.file, this.d.readRate ?? READ_RATE)) !== f.sha256) {
          out.skipped++;
          refused.set('its bytes here changed', (refused.get('its bytes here changed') ?? 0) + 1);
          continue;
        }
        const places = this.placesOf(i);
        let answer: CopyAnswer;
        try {
          answer = await ask({ place: i.place, places, bytes: i.bytes, sha256: f.sha256, lasts: lasts(i.place, start) });
        } catch (e) {
          out.stopped = `${this.d.other} did not answer: ${(e as Error).message}`;
          break;
        }
        if (!answer.ok) {
          out.skipped++;
          refused.set(answer.why, (refused.get(answer.why) ?? 0) + 1);
          if (answer.stop || answer.why.includes('has not said lately what it uses')) {
            out.stopped = answer.why;
            break;
          }
          continue;
        }
        // The disk's number may read differently in the other's process; the file's own number does not.
        const number = (inode: string) => inode.slice(inode.indexOf(':') + 1);
        if (!answer.inode || number(answer.inode) === number(i.inode)) {
          out.stopped = `${i.file} may be one and the same file in both portals`;
          break;
        }
        // What uses it here may have changed while both were read.
        const missing = await again();
        if (missing.length) {
          out.stopped = missing.join('; ');
          break;
        }
        if (this.d.other && (!this.said || this.now() - this.said.at > SAID_DELETE_MS)) {
          out.stopped = `${this.d.other} has not said lately what it uses`;
          break;
        }
        const s = this.d.settings();
        if (!s.deleteCopies || s.days !== start.days || s.batchBytes !== start.batchBytes || s.batchFiles !== start.batchFiles || lasts(i.place, s) !== lasts(i.place, start) || !leads()) {
          out.stopped = 'the setting changed';
          break;
        }
        const fresh = (await this.items(i)).find((n) => n.file === i.file);
        if (!fresh || fresh.stamp !== i.stamp || !goes(fresh, s)) {
          out.skipped++;
          continue;
        }
        const records = i.ids && this.d.attachments.all().filter((r) => i.ids!.includes(r.id));
        // On record before it goes: a rollback of the split reads there which files only the other portal has.
        const noted = { kind: i.place === 'uploads' ? 'pictures' : i.place, file: i.file, sha256: f.sha256 };
        await this.noteCopy('removing', { ...noted, bytes: i.bytes, places, ...(records ? { records } : {}) });
        let freed: number | undefined;
        try {
          freed = await this.removeCopy(i, (n) => {
            const now = this.d.settings();
            return now.deleteCopies && lasts(i.place, now) === lasts(i.place, start) && goes(n, now);
          });
        } catch (e) {
          // An error after it went is still a removal: it counts, and is on record as one.
          // sync-ok: one look at one file, after an error
          if (fs.lstatSync(i.file, { throwIfNoEntry: false }) && (!i.ids || this.d.attachments.all().some((r) => i.ids!.includes(r.id)))) throw e;
          this.d.log(`large files: ${i.file} went, with an error: ${(e as Error).message}`);
          freed = i.bytes;
        } finally {
          await this.noteCopy(freed === undefined ? 'stays' : 'removed', noted).catch((e: Error) => this.d.log(`large files: ${i.file}: ${freed === undefined ? 'stays' : 'removed'}, not on record: ${e.message}`));
        }
        if (freed === undefined) {
          out.skipped++;
          continue;
        }
        taken += bytes;
        out.files++;
        out.bytes += freed;
        add((by[i.place] ??= none()), freed);
        const line = JSON.stringify({ at: new Date(this.now()).toISOString(), place: i.place, file: path.relative(this.d.dataDir, i.file), name: i.name, bytes, freed, copy: { in: this.d.other, places, sha256: f.sha256 }, ...(records ? { records } : {}), list: list.at });
        try {
          await fsp.appendFile(this.deletedFile, `${line}\n`);
        } catch (e) {
          this.d.log(`large files: removed ${line} (${path.basename(this.deletedFile)} could not be written: ${(e as Error).message})`);
          out.stopped = 'the log of removed files could not be written';
          break;
        }
      } catch (e) {
        out.failed++;
        this.d.log(`large files: the copy ${i.file} could not be removed: ${(e as Error).message}`);
        if (out.failed >= 10) {
          out.stopped = '10 files could not be removed';
          break;
        }
      }
    }
    const parts = PLACES.filter((p) => by[p]).map((p) => `${p} ${say(by[p]!)}`);
    const why = [...refused].map(([w, n]) => `${n}: ${w}`);
    this.d.log(`large files: removed ${say(out)} that ${this.d.other} has and keeps${parts.length ? ` (${parts.join(', ')})` : ''}; ${out.skipped} on the list of ${list.at} were kept after all${why.length ? ` (${why.join('; ')})` : ''}, ${out.failed} failed${out.stopped ? `; stopped: ${out.stopped}` : ''}. Each file: ${path.relative(this.d.dataDir, this.deletedFile)}`);
    return out;
  }

  /** A line of the record h4FreeOriginals.ts keeps too, on the disk before this returns. */
  private async noteCopy(state: 'removing' | 'removed' | 'stays', line: object): Promise<void> {
    const dir = path.join(this.d.dataDir, DUPLICATES_DIR);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const f = await fsp.open(path.join(dir, REMOVED_LOG), 'a', 0o600);
    try {
      await f.appendFile(`${JSON.stringify({ at: new Date(this.now()).toISOString(), plan: COPIES_PLAN, by: 'large files', state, ...line })}\n`);
      await f.sync();
    } finally {
      await f.close();
    }
  }

  /** The bytes it gave back; undefined when it is not the file that was read and judged. */
  private async removeCopy(i: Item, may: (i: Item) => boolean): Promise<number | undefined> {
    // sync-ok: nothing may come between this look and the removal
    const st = fs.lstatSync(i.file, { throwIfNoEntry: false, bigint: true });
    if (!st?.isFile() || `${st.dev}:${st.ino}` !== i.inode || Number(st.size) !== i.bytes || Number(st.mtimeMs) !== i.mtimeMs || Number(st.ctimeMs) !== i.ctimeMs || Number(st.nlink) > 1 || fileWrites.busy(i.file)) return undefined;
    if (i.ids) return (await this.d.attachments.expire(i.ids, (records) => may(attachmentItem(records, i)))) ? i.bytes : undefined;
    if (!fs.lstatSync(path.dirname(i.file), { throwIfNoEntry: false })?.isDirectory() || !may(i)) return undefined;
    let freed = i.bytes;
    fs.unlinkSync(i.file);
    if (i.with) {
      try {
        const p = fs.lstatSync(i.with.file, { throwIfNoEntry: false });
        if (p?.isFile()) {
          fs.unlinkSync(i.with.file);
          if (p.nlink === 1) freed += p.size;
        }
      } catch (e) {
        this.d.log(`large files: the preview ${i.with.file} stays: ${(e as Error).message}`);
      }
    }
    return freed;
  }

  /**
   * The project portal's half: reads its own copy in full and says whether it is the same and stays, by its own judgement now. It
   * then keeps the date the main portal's copy gave it. What it says changes nothing in what its own rule removes: that never looks at
   * whether the main portal has a file.
   */
  confirmCopy(asked: unknown): Promise<CopyAnswer> {
    return this.alone(async () => {
      const no = (why: string, stop?: true): CopyAnswer => (stop ? { ok: false, why, stop } : { ok: false, why });
      const q = asked as CopyQuestion;
      if (!this.d.moved) return no('this portal keeps no copies for another');
      if (!q || !LINKED.includes(q.place) || !Array.isArray(q.places) || !q.places.length || !q.places.every((p) => typeof p === 'string') || !/^[0-9a-f]{64}$/.test(q.sha256) || !Number.isFinite(q.bytes) || !(q.lasts === null || Number.isFinite(q.lasts))) return no('not a question this portal can read');
      const turn = await whileCleaning(this.d.dataDir, 'large-file copies', async () => {
        // An undo of the copying lists attachments this portal has yet to drop: they are as good as gone.
        if (dropsWaiting(this.d.dataDir)) return no('attachments wait there to be dropped (an undo of the copying), or an import there cannot be read');
        if (q.place === 'uploads' && this.d.losesChats?.()) return no('that portal may delete chats, and their pictures with them (dataGuard.deleteChats)');
        const now = this.now();
        const had = this.confirming;
        // One batch asks up to 200 times: the full look once, then only what is new.
        const cached = had && had.said === this.said && now - had.at < 10 * 60_000 && now >= had.at && (!this.d.other || (!!this.said && now - this.said.at <= SAID_DELETE_MS));
        const judging = cached ? had.judging : await this.judging(now, SAID_DELETE_MS);
        // Check unread (e.g. stale `said`) before reading the file on disk.
        if (judging.unread.length) return no(`whether the copy stays is not known: ${judging.unread.join('; ')}`, true);
        const find = async () => (await this.items({ place: q.place, file: q.place === 'attachments' ? q.sha256 : q.places[0] })).find((i) => {
          const mine = new Set(this.placesOf(i));
          return q.places.every((p) => mine.has(p));
        });
        const i = await find();
        if (!i || i.bytes !== q.bytes) return no('the copy is not there');
        if ((await hashSlowly(i.file, Math.max(this.d.readRate ?? READ_RATE, i.bytes / 60))) !== q.sha256) return no('the copy has other bytes');
        const missing = [...judging.unread, ...(await judging.again())];
        if (missing.length) return no(`whether the copy stays is not known: ${missing.join('; ')}`, true);
        this.confirming = cached ? had : { at: now, said: this.said, judging };
        const n = await find();
        if (!n || n.inode !== i.inode || n.bytes !== i.bytes || n.mtimeMs !== i.mtimeMs || n.ctimeMs !== i.ctimeMs) return no('the copy changed while it was read');
        const s = this.d.settings();
        const days = daysFor(n.place, s);
        const mine = lasts(n.place, s);
        // The main portal's copy would outlast this one: then it must not go for this one's sake.
        if (mine !== null && (q.lasts === null || mine < q.lasts)) return no(`that portal removes its copy after ${mine} days without use, this one ${q.lasts === null ? 'never' : `after ${q.lasts}`}`);
        const v = judging.judge(n, days);
        if (v.why !== 'in use' && !(v.why === 'young' && v.at! + days * DAY > now + KEEPS_ON_MS)) return no('the copy goes soon or its use is not known');
        const keys = this.placesOf(n).map((p) => `${p}\n${q.bytes}:${q.sha256}`);
        if (mine !== null && v.why === 'young' && keys.some((k) => v.at! < (this.said?.dates?.get(k) ?? 0))) return no('that portal counts its copy from an earlier day than this one');
        await this.keepDates(keys);
        return { ok: true, inode: n.inode } as const;
      }, { onlyLocked: true });
      return 'done' in turn ? turn.done : no(`${turn.held} is deleting files there`);
    });
  }

  private async loadKeptDates(): Promise<Record<string, number>> {
    if (this.keptDates) return this.keptDates;
    try {
      const v = JSON.parse(await fsp.readFile(this.keptDatesFile, 'utf8')) as Record<string, number>;
      this.keptDates = Object.fromEntries(Object.entries(v).filter(([, at]) => at > 0));
    } catch (e) {
      // Without them a file counts from the move: kept longer.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.d.log(`large files: the dates of removed copies cannot be read: ${(e as Error).message}`);
      this.keptDates = {};
    }
    return this.keptDates;
  }

  private async keepDates(keys: string[]): Promise<void> {
    const kept = await this.loadKeptDates();
    let changed = false;
    for (const k of keys) {
      const at = this.said?.dates?.get(k);
      if (at && kept[k] !== at) [kept[k], changed] = [at, true];
    }
    if (changed) await fileWrites.writeJson(this.keptDatesFile, kept);
  }

  // ---------------------------------------------------------------- a batch

  /** Removes the oldest files of the last list, up to the batch's cap. Does nothing while `retention.delete` is off. */
  batch(): Promise<Batch | undefined> {
    return this.alone(async () => {
      const s = this.d.settings();
      if (!s.delete || !s.batchBytes || !s.batchFiles) return undefined;
      const list = await this.lastList();
      const from = list && list.days === s.days ? list.due.filter((f) => !heldBySetting(f.place, Date.parse(f.usedAt), s, this.now())) : [];
      if (!from.length) return undefined;
      const turn = await whileCleaning(this.d.dataDir, 'large-file retention', () => this.deleteSome(from, list!));
      if ('done' in turn) return turn.done;
      this.d.log(`large files: no batch this hour, ${turn.held} is deleting files`);
      return undefined;
    });
  }

  private async deleteSome(from: DueFile[], list: LargeFileList): Promise<Batch> {
    const out: Batch = { files: 0, bytes: 0, skipped: 0, failed: 0 };
    const start = this.d.settings();
    const { judge, unread, again } = await this.judging(this.now(), SAID_DELETE_MS);
    const before = await this.removedLately().catch((e: Error) => void unread.push(`what was removed this hour cannot be read: ${e.message}`));
    if (unread.length || !before) {
      this.d.log(`large files: no batch this hour: ${unread.join('; ')}`);
      return { ...out, stopped: unread.join('; ') };
    }
    const now = new Map((await this.items()).map((i) => [`${i.place}\n${i.file}`, i]));
    const by: Partial<Record<Place, Tally>> = {};
    let taken = before.bytes;
    for (const f of from) {
      if (before.files + out.files >= start.batchFiles) break;
      const i = now.get(`${f.place}\n${f.file}`);
      if (!i) continue; // gone since the list
      if (judge(i, daysFor(i.place, start)).why !== 'due') {
        out.skipped++;
        continue;
      }
      // What uses it may have changed since the batch began: read again before each file.
      const missing = await again();
      if (missing.length) {
        out.stopped = missing.join('; ');
        break;
      }
      const s = this.d.settings();
      if (!s.delete || s.days !== start.days || s.batchBytes !== start.batchBytes || s.batchFiles !== start.batchFiles) {
        out.stopped = 'the setting changed';
        break;
      }
      const bytes = i.bytes + (i.with?.bytes ?? 0);
      if (taken && taken + bytes > start.batchBytes) break;
      const v = judge(i, daysFor(i.place, s));
      if (v.why !== 'due' || heldBySetting(i.place, v.at!, s, this.now()) || i.mtimeMs !== f.mtimeMs || i.bytes !== f.bytes) {
        out.skipped++;
        continue;
      }
      try {
        const freed = await this.remove(i, s, judge);
        if (freed === undefined) {
          out.skipped++;
          continue;
        }
        taken += bytes;
        out.files++;
        out.bytes += freed;
        add((by[i.place] ??= none()), freed);
        const line = JSON.stringify({ at: new Date(this.now()).toISOString(), place: i.place, file: path.relative(this.d.dataDir, i.file), name: i.name, bytes, freed, lastUse: new Date(v.at!).toISOString(), ...(i.ids ? { attachments: i.ids } : {}), list: list.at });
        try {
          await fsp.appendFile(this.deletedFile, `${line}\n`);
        } catch (e) {
          // It is gone and must be on record: here then, and nothing more goes.
          this.d.log(`large files: removed ${line} (${path.basename(this.deletedFile)} could not be written: ${(e as Error).message})`);
          out.stopped = 'the log of removed files could not be written';
          break;
        }
      } catch (e) {
        out.failed++;
        this.d.log(`large files: ${i.file} could not be removed: ${(e as Error).message}`);
        if (out.failed >= 10) {
          out.stopped = '10 files could not be removed';
          break;
        }
      }
    }
    const parts = PLACES.filter((p) => by[p]).map((p) => `${p} ${say(by[p]!)}`);
    this.d.log(`large files: removed ${say(out)} unused for ${start.days} days${parts.length ? ` (${parts.join(', ')})` : ''}; ${out.skipped} on the list of ${list.at} were kept after all, ${out.failed} failed${out.stopped ? `; stopped: ${out.stopped}` : ''}. Each file: ${path.relative(this.d.dataDir, this.deletedFile)}`);
    return out;
  }

  /** The bytes it gave back; undefined when it is not the file that was judged. */
  private async remove(i: Item, s: RetentionSettings, judge: Judge): Promise<number | undefined> {
    const days = daysFor(i.place, s);
    const at = new Date(this.now()).toISOString();
    if (i.ids) {
      // Each record is judged as it is now: a send since the walk keeps them all.
      const ok = await this.d.attachments.expire(i.ids, (records) => {
        const fresh = attachmentItem(records, i);
        // The date before the move was for the records as listed: one used since counts from that use.
        if (stamp(records) !== i.stamp) delete fresh.before;
        const [v, now] = [judge(fresh, days), this.d.settings()];
        return now.delete && v.why === 'due' && !heldBySetting(i.place, v.at!, now, this.now());
      }, { at, days });
      return ok ? (i.nlink > 1 ? 0 : i.bytes) : undefined;
    }
    const dir = path.dirname(i.file);
    const [folder, st] = [fs.lstatSync(dir, { throwIfNoEntry: false }), fs.lstatSync(i.file, { throwIfNoEntry: false, bigint: true })];
    if (!folder?.isDirectory() || !st?.isFile() || Number(st.size) !== i.bytes || Number(st.mtimeMs) !== i.mtimeMs || fileWrites.busy(i.file)) return undefined;
    // The words first: a file is never gone without them. A preview left over has none, nothing shows it.
    if (path.basename(dir) !== '.preview') writeTombstone(dir, { [i.name]: { at, days, bytes: i.bytes } });
    let freed = Number(st.nlink) > 1 ? 0 : i.bytes;
    fs.unlinkSync(i.file);
    // Its preview after it: one left over is listed by itself.
    if (i.with) {
      const p = fs.lstatSync(i.with.file, { throwIfNoEntry: false });
      if (p?.isFile()) {
        fs.unlinkSync(i.with.file);
        if (p.nlink === 1) freed += p.size;
      }
    }
    return freed;
  }

  /** What the last hour's batches removed, by their own log. */
  private async removedLately(): Promise<Tally> {
    const out = none();
    const lately = (v: { at: string }) => this.now() - Date.parse(v.at) < CAP_WINDOW_MS;
    const logged = new Set<string>();
    for (const v of await tailOf<{ at: string; bytes: number; file: string }>(this.deletedFile)) {
      if (!lately(v)) continue;
      add(out, v.bytes);
      logged.add(path.resolve(this.d.dataDir, v.file));
    }
    // A copy whose line above was never written, since the process ended first.
    const begun = new Map<string, number>();
    for (const v of await tailOf<{ at: string; bytes: number; file: string; state: string; plan: string }>(path.join(this.d.dataDir, DUPLICATES_DIR, REMOVED_LOG))) {
      if (v.plan !== COPIES_PLAN || !lately(v)) continue;
      if (v.state === 'removing') begun.set(v.file, v.bytes);
      else if (v.state === 'stays') begun.delete(v.file);
    }
    for (const [file, bytes] of begun) if (!logged.has(file)) add(out, bytes);
    return out;
  }

  private async lastList(): Promise<LargeFileList | undefined> {
    try {
      const l = JSON.parse(await fsp.readFile(this.listFile, 'utf8')) as LargeFileList;
      return Array.isArray(l.due) ? l : undefined;
    } catch {
      return undefined;
    }
  }

  /** When the last list was made (ms), for the next one's hour. */
  async listedAt(): Promise<{ at: number; days: number } | undefined> {
    const l = await this.lastList();
    return l && { at: Date.parse(l.at) || 0, days: l.days };
  }

  // ---------------------------------------------------------------- what is in use

  /** Whether files kept elsewhere have been unused for `retention.days`. `deleting` asks for what a batch asks: the other portal's word of the last hours. */
  judgeOther(items: OtherItem[], deleting: boolean): Promise<{ verdicts: OtherVerdict[]; unread: string[] }> {
    return this.alone(async () => {
      const { judge, unread } = await this.judging(this.now(), deleting ? SAID_DELETE_MS : SAID_LIST_MS);
      const days = this.d.settings().days;
      return {
        verdicts: items.map((i) => judge({ place: 'attachments', file: i.name, name: i.name, bytes: i.bytes, mtimeMs: i.changedMs, ownAt: i.ownAt, tokens: i.tokens, ...(i.held ? { held: i.held } : {}), nlink: 1, inode: '' }, days)),
        unread,
      };
    });
  }

  /** `again` reads the uses once more into the same judge, and returns what could not be read. */
  private async judging(now: number, saidMs: number): Promise<{ judge: Judge; unread: string[]; again: () => Promise<string[]>; here: Uses }> {
    if (this.d.other && !this.said) await this.loadSaid();
    const heard = this.said;
    const elsewhere = [...(heard?.uses ?? [])].filter(([t, end]) => end === IN_USE && t.startsWith('s:')).map(([t]) => t.slice(2));
    const known = new Set(this.lends ? [...(heard?.uses.keys() ?? [])].filter((t) => t.startsWith('s:')).map((t) => t.slice(2)) : []);
    const own = await collectUses({ ...this.d.uses, now: () => now }, this.scans, elsewhere, known, this.d.splitAt?.());
    const unread = [...own.unread];
    const m = await this.remember(own, now, unread);
    this.scans.keep(own.unfinished);
    const uses: Uses = new Map(own.uses);
    for (const [t, at] of Object.entries(m.seen)) if ((uses.get(t) ?? 0) < at) uses.set(t, at);
    this.mine = { v: 1, at: now, ...(heard ? { heard: heard.said.at } : {}), horizonDays: HORIZON_DAYS, ...(m.restarted ? { restarted: m.restarted } : {}), unread: [...unread], uses: [...uses].filter(([t, end]) => /^[sw]:/.test(t) || end > now - HORIZON_DAYS * DAY).map(([t, end]) => [t, end === IN_USE ? -1 : end]) };
    const other = this.d.other;
    let theirs: Uses | undefined;
    if (other) {
      const days = this.d.settings().days;
      if (!this.said || now - this.said.at > saidMs) unread.push(`${other} has not said lately what it uses`);
      else if (this.said.said.unread.length) unread.push(`${other}: ${this.said.said.unread.join('; ')}`);
      else if (days > this.said.said.horizonDays) unread.push(`${other} says only what it used in the last ${this.said.said.horizonDays} days`);
      else if (!heardAll(this.said, Object.entries(m.since ?? {}))) unread.push(NOT_HEARD(other));
      else theirs = this.said.uses;
    }
    const firstGone = (owner: string) => (m.gone[owner] ??= now);
    const judge: Judge = (i, days) => {
      let gone = false;
      let at = Math.max(i.before ?? Math.max(i.ownAt, i.mtimeMs), m.restarted ?? 0, this.said?.said.restarted ?? 0);
      for (const t of i.tokens) at = Math.max(at, uses.get(t) ?? 0, theirs?.get(t) ?? 0);
      if (i.owner && !own.uses.has(i.owner) && !theirs?.has(i.owner) && !unread.length) {
        gone = true;
        at = Math.max(at, firstGone(i.owner));
      }
      if (at === IN_USE || i.held) return { why: 'in use' };
      if (!(at <= now - days * DAY)) return { why: 'young', at, ...(gone ? { gone } : {}) };
      return unread.length ? { why: 'unknown' } : { why: 'due', at };
    };
    const here: Uses = new Map(own.here);
    for (const [t, at] of Object.entries(m.here ?? {})) if ((here.get(t) ?? 0) < at) here.set(t, at);
    const again = async () => {
      const fresh = await collectUses({ ...this.d.uses, now: this.now }, this.scans, elsewhere, known, this.d.splitAt?.());
      for (const [into, from] of [[uses, fresh.uses], [here, fresh.here]]) for (const [t, end] of from) if ((into.get(t) ?? 0) < end) into.set(t, end);
      // A worker both portals know that began again since: the other has to read its own transcript of it first.
      const began = [...fresh.uses].filter(([t, end]) => end === IN_USE && t.startsWith('s:') && own.uses.get(t) !== IN_USE).map(([t]): [string, number] => [t, Infinity]);
      return other && this.said && !heardAll(this.said, began) ? [...fresh.unread, NOT_HEARD(other)] : fresh.unread;
    };
    return { judge, unread, again, here };
  }

  /** The uses seen before, with today's: written before anything is judged by them. */
  private async remember({ uses, finished, here }: UseNow, now: number, unread: string[]): Promise<Memory> {
    const file = this.memoryFile;
    if (!this.memory) {
      try {
        const v = JSON.parse(await fsp.readFile(file, 'utf8')) as Memory;
        if (!v || typeof v.seen !== 'object' || typeof v.gone !== 'object') throw new Error('not what this portal wrote');
        this.memory = v;
      } catch (e) {
        const first = (e as NodeJS.ErrnoException).code === 'ENOENT' && !fs.existsSync(this.listFile);
        this.memory = { seen: {}, gone: {}, ...(first ? {} : { restarted: now }) };
        if (!first) this.d.log(`large files: what was in use before is lost (${(e as Error).message}): every file's days count from now`);
      }
    }
    const m = this.memory;
    const seenBefore = this.lends && this.said ? Object.entries(m.seen) : [];
    for (const [t, end] of uses) if (end === IN_USE) m.seen[t] = now;
    // Not before the other's first word: which workers it knows is not known.
    if (this.lends && this.said) {
      // Its first time: the finished workers' transcripts are read once more, for which of their uses are this portal's own.
      const split = this.d.splitAt?.();
      const from = m.hereAt ?? (Number.isFinite(split) ? split! : -Infinity);
      if (!m.here) Object.assign(m, { here: {}, read: {} });
      for (const [t, at] of seenBefore) if (at > from && at > (m.here![t] ?? 0) && !(t.startsWith('s:') && uses.get(t) === IN_USE && here.get(t) !== IN_USE)) m.here![t] = at;
      m.hereAt = now;
      for (const [t, end] of here) if (end === IN_USE) m.here![t] = now;
    }
    const since = (m.since ??= {});
    for (const t of Object.keys(since)) if (uses.get(t) !== IN_USE) delete since[t];
    for (const [t, end] of uses) if (end === IN_USE && t.startsWith('s:')) since[t] ??= now;
    const days = this.d.settings().days;
    await this.readFinished(m, finished, here, now - days * DAY, unread);
    for (const kept of [m.seen, m.here ?? {}]) for (const [t, at] of Object.entries(kept)) if (now - at > Math.max(REMEMBER_DAYS, days + 30) * DAY) delete kept[t];
    for (const t of Object.keys(m.gone)) if (uses.has(t)) delete m.gone[t];
    try {
      await fsp.mkdir(this.dir, { recursive: true });
      await fileWrites.writeJson(file, m);
    } catch (e) {
      unread.push(`what was in use could not be saved: ${(e as Error).message}`);
    }
    return m;
  }

  /**
   * A worker that finished before this portal first looked, or while it was down: what its conversation points at was in use until
   * then. Each is read once, slowly, and saved as it goes: a first run reads a month of them.
   */
  private async readFinished(m: Memory, finished: UseNow['finished'], here: Uses, since: number, unread: string[]): Promise<void> {
    const read = (m.read ??= {});
    for (const id of Object.keys(read)) if (!((finished.get(id)?.end ?? 0) > since)) delete read[id];
    let unsaved = 0;
    for (const [id, { end, active }] of finished) {
      // Read as the other portal's alone, it is read again once it is this one's too.
      const as = here.has(`s:${id}`) ? active : `${active} theirs`;
      if (end <= since || read[id] === as) continue;
      try {
        const into = m.here && here.has(`s:${id}`) ? [m.seen, m.here] : [m.seen];
        for (const t of await this.scans.tokens(id, this.d.uses.transcript(id))) for (const kept of into) if ((kept[t] ?? 0) < end) kept[t] = end;
        read[id] = as;
        this.scans.forget(id);
      } catch (e) {
        unread.push(`the transcript of ${id}: ${(e as Error).message}`);
      }
      if (++unsaved % 50 === 0) await fsp.mkdir(this.dir, { recursive: true }).then(() => fileWrites.writeJson(this.memoryFile, m)).catch(() => undefined);
    }
  }

  /** Reads what is in use now, for the other portal. */
  refresh(): Promise<void> {
    return this.alone(async () => {
      const now = this.now();
      const { judge } = await this.judging(now, SAID_LIST_MS);
      if (this.d.moved && this.hashes) await this.keep(await this.items(), judge, this.d.settings(), now);
    });
  }

  // ---------------------------------------------------------------- the other portal

  /** This portal's word for the other: what it uses, and the contents of its files. Undefined before its first list. */
  async word(): Promise<{ gz: string } | undefined> {
    if (!this.mine) return undefined;
    const said: Said = { ...this.mine, ...(this.contents ? { contents: this.contents, ...(this.d.moved ? {} : { dates: this.dates() }) } : {}), ...(this.keeps ? { keeps: this.keeps, keepsAt: this.keepsAt } : {}) };
    return { gz: (await gzip(JSON.stringify(said))).toString('base64') };
  }

  /** The other's word. Returns what is wrong with it. */
  async take(body: unknown): Promise<string | undefined> {
    const gz = (body as { gz?: unknown } | undefined)?.gz;
    if (typeof gz !== 'string') return 'no word in it';
    try {
      const text = (await gunzip(Buffer.from(gz, 'base64'), { maxOutputLength: 256 * 1024 * 1024 })).toString('utf8');
      this.hear(JSON.parse(text) as Said);
      await fsp.mkdir(this.dir, { recursive: true });
      await fileWrites.writeJson(path.join(this.dir, 'other.json'), { gz });
      return undefined;
    } catch (e) {
      return (e as Error).message;
    }
  }

  private hear(said: Said) {
    if (said?.v !== 1 || !Number.isFinite(said.at) || !Number.isFinite(said.horizonDays) || !Array.isArray(said.unread) || !Array.isArray(said.uses)) throw new Error('not a word this portal can read');
    const uses: Uses = new Map();
    for (const [t, end] of said.uses) {
      if (typeof t !== 'string' || typeof end !== 'number') throw new Error('a use it cannot read');
      uses.set(t, end === -1 ? IN_USE : end);
    }
    this.said = { at: Math.min(said.at, this.now()), said, uses, ...(Array.isArray(said.contents) ? { contents: new Set(said.contents) } : {}) };
    if (this.d.moved && Array.isArray(said.dates)) this.said.dates = new Map(said.dates.filter(([f, c, at]) => typeof f === 'string' && typeof c === 'string' && at > 0 && at <= this.now()).map(([f, c, at]) => [`${f}\n${c}`, at]));
    if (this.lends && Array.isArray(said.keeps)) this.said.keeps = new Map(said.keeps.filter(([f, c, until]) => typeof f === 'string' && typeof c === 'string' && typeof until === 'number').map(([f, c, until]) => [`${f}\n${c}`, until === -1 ? IN_USE : until]));
    delete said.dates;
    delete said.keeps;
  }

  /** The date of each file here, for the portal that has a copy with the move's date. */
  private dates(): NonNullable<Said['dates']> {
    const out: NonNullable<Said['dates']> = Object.entries(this.hashes ?? {}).map(([file, h]): [string, string, number] => [this.placeOf(file), `${h.bytes}:${h.sha}`, h.mtimeMs]).filter(([place]) => place);
    const used = new Map<string, [number, number]>();
    for (const r of this.d.attachments.all()) used.set(r.sha256, [r.size, Math.max(used.get(r.sha256)?.[1] ?? 0, lastUse(r))]);
    // By record: one that is gone here may have been used later than another of the same content.
    for (const r of this.d.attachments.all()) {
      const [bytes, at] = used.get(r.sha256)!;
      if (at !== IN_USE) out.push([`attachments/${r.id}`, `${bytes}:${r.sha256}`, at]);
    }
    return out;
  }

  /** A file's place and path in it: the same in both halves of a split portal. */
  private placeOf(file: string): string {
    for (const [name, root] of [['uploads', this.d.uploadsDir], ['review', this.d.reviewRoot], ['reports', this.d.reportsRoot], ['voice', path.join(this.d.dataDir, 'voice-debug')]]) {
      const rel = path.relative(root, file);
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) return `${name}/${rel.replace(/\\/g, '/')}`;
    }
    return '';
  }

  /**
   * The move wrote its copies with the day's date. Where the other portal still has the same file, in the same place and with the same
   * content, that one's date counts instead; any other keeps the move's, the later one. So does a file changed after the move, and an
   * attachment one of whose records was sent on, or made, since, was copied more than once, or is not in the other portal.
   */
  private async dateMoved(items: Item[]): Promise<void> {
    const moved = this.d.moved;
    if (!moved) return;
    const split = moved.splitAt();
    const kept = await this.loadKeptDates();
    const runs = new Map<string, Set<string>>();
    try {
      // Copied again, or undone: what used it here in between is not known.
      const again = new Set<string>();
      for (const r of moved.runs()) for (const id of r.attachments) {
        if (r.undone || runs.has(id)) again.add(id);
        runs.set(id, new Set([r.at]));
      }
      for (const id of again) runs.delete(id);
    } catch (e) {
      runs.clear();
      this.d.log(`large files: the record of what the move copied cannot be read, its attachments count from the move: ${(e as Error).message}`);
    }
    const records = new Map(this.d.attachments.all().map((r) => [r.id, r]));
    for (const [n, i] of items.entries()) {
      if (n % 500 === 499) await breathe();
      const ofIt = i.ids?.map((id) => records.get(id));
      if (ofIt ? !ofIt.every((r) => r && Date.parse(r.lastUsedAt) && runs.get(r.id)?.has(r.lastUsedAt)) : !(split !== undefined && Number.isFinite(split) && i.mtimeMs <= split)) continue;
      i.moved = true;
      const sha = ofIt ? path.basename(i.file) : this.hashes?.[i.file]?.mtimeMs === i.mtimeMs ? this.hashes[i.file].sha : undefined;
      const places = i.ids?.map((id) => `attachments/${id}`) ?? [this.placeOf(i.file)];
      const theirs = places.map((p) => (sha && (this.said?.dates?.get(`${p}\n${i.bytes}:${sha}`) ?? kept[`${p}\n${i.bytes}:${sha}`])) || IN_USE);
      const before = Math.max(...theirs, ...(ofIt ?? []).map((r) => Date.parse(r!.createdAt) || IN_USE));
      if (before < Math.max(i.ownAt, i.mtimeMs)) i.before = before;
    }
  }

  private async loadSaid() {
    try {
      const { gz } = JSON.parse(await fsp.readFile(path.join(this.dir, 'other.json'), 'utf8')) as { gz: string };
      this.hear(JSON.parse((await gunzip(Buffer.from(gz, 'base64'))).toString('utf8')) as Said);
    } catch {
      // none yet, or not readable: as if it said nothing
    }
  }

  private hasCopy(i: Item, others: Set<string>): boolean {
    const sha = i.ids ? path.basename(i.file) : this.hashes?.[i.file]?.sha;
    return !!sha && others.has(`${i.bytes}:${sha}`);
  }

  /** Reads every file once (slowly, and later only new ones), so the two portals can tell what both have. */
  compare(): Promise<void> {
    return this.alone(async () => {
      const file = path.join(this.dir, 'contents.json');
      if (!this.hashes) {
        try {
          this.hashes = JSON.parse(await fsp.readFile(file, 'utf8')) as NonNullable<LargeFiles['hashes']>;
        } catch {
          this.hashes = {};
        }
      }
      const had = this.hashes;
      const next: NonNullable<LargeFiles['hashes']> = {};
      const out: string[] = [];
      let unsaved = 0;
      const save = async () => {
        await fsp.mkdir(this.dir, { recursive: true });
        await fileWrites.writeJson(file, { ...had, ...next });
        unsaved = 0;
      };
      for (const i of await this.items()) {
        // An attachment is named after its content, but read too: a copy counts only as it is on the disk (contentOf).
        if (i.ids) out.push(`${i.bytes}:${path.basename(i.file)}`);
        const h = had[i.file];
        try {
          if (h?.bytes === i.bytes && h.mtimeMs === i.mtimeMs) next[i.file] = h;
          else {
            next[i.file] = { bytes: i.bytes, mtimeMs: i.mtimeMs, sha: await hashSlowly(i.file, this.d.readRate ?? READ_RATE) };
            unsaved += i.bytes;
          }
          if (!i.ids) out.push(`${i.bytes}:${next[i.file].sha}`);
        } catch {
          // gone meanwhile
        }
        if (unsaved > 1024 ** 3) await save();
      }
      this.hashes = next;
      this.contents = out;
      await fileWrites.writeJson(file, next);
      if (!this.d.moved) return;
      const kept = Object.entries(await this.loadKeptDates());
      if (!kept.length) return;
      const have = new Set((await this.items()).flatMap((i) => this.placesOf(i)));
      const still = kept.filter(([k]) => have.has(k.slice(0, k.indexOf('\n'))));
      if (still.length === kept.length) return;
      this.keptDates = Object.fromEntries(still);
      await fileWrites.writeJson(this.keptDatesFile, this.keptDates);
    });
  }

  // ---------------------------------------------------------------- the places

  /**
   * Every large file of this portal. A folder that cannot be read lists nothing. With `only`, those beside one file (its path, or as
   * `placeOf` says it; an attachment's content): the same look at one place, without the walk of all.
   */
  private async items(only?: { place: Place; file: string }): Promise<Item[]> {
    const out: Item[] = [];
    const rel = only && only.place !== 'attachments' ? (path.isAbsolute(only.file) ? this.placeOf(only.file) : only.file).split('/')[1] : undefined;
    const within = async (place: Place, root: string) => (only && only.place !== place ? [] : (await folders(root)).filter((d) => !only || d === rel));
    const see = async (place: Place, dir: string, name: string, tokens: string[], owner?: string): Promise<Item | undefined> => {
      const file = path.join(dir, name);
      const st = await fsp.lstat(file, { bigint: true }).catch(() => undefined);
      if (!st?.isFile()) return undefined;
      const i: Item = { place, file, name, bytes: Number(st.size), mtimeMs: Number(st.mtimeMs), ownAt: Number(st.mtimeMs), tokens: [...tokens, `f:${path.basename(dir).toLowerCase()}/${name.toLowerCase()}`], ...(owner ? { owner } : {}), nlink: Number(st.nlink), inode: `${st.dev}:${st.ino}`, ctimeMs: Number(st.ctimeMs) };
      out.push(i);
      return i;
    };
    const stem = (name: string) => name.slice(0, name.lastIndexOf('.')).toLowerCase();

    for (const d of await within('uploads', this.d.uploadsDir)) {
      for (const name of await files(path.join(this.d.uploadsDir, d))) await see('uploads', path.join(this.d.uploadsDir, d), name, [`s:${d}`, `x:${stem(name)}`], `s:${d}`);
    }

    for (const d of await within('review', this.d.reviewRoot)) {
      if (d.startsWith('.')) continue;
      const dir = path.join(this.d.reviewRoot, d);
      const req = topicRequest(d);
      const tokens = [`t:${d.toLowerCase()}`, ...(req ? [`w:${req}`] : [])];
      const named = (name: string) => [...tokens, `n:${name.toLowerCase()}`];
      const previews = new Set(await files(path.join(dir, '.preview')));
      for (const name of await files(dir)) {
        const i = await see('review', dir, name, named(name), req && `w:${req}`);
        const p = `${name}.mp4`;
        if (!i || !previews.delete(p)) continue;
        const st = await fsp.lstat(path.join(dir, '.preview', p)).catch(() => undefined);
        if (st?.isFile()) i.with = { file: path.join(dir, '.preview', p), bytes: st.size };
      }
      // A preview whose video is gone: nothing shows it.
      for (const p of previews) if (p.endsWith('.mp4')) await see('review', path.join(dir, '.preview'), p, tokens, req && `w:${req}`);
    }

    const work = new Map([...this.d.uses.reports()].map((r) => [r.id.toLowerCase(), r.workId?.toLowerCase()]));
    for (const d of await within('report media', this.d.reportsRoot)) {
      const r = d.toLowerCase();
      if (!/^r\d+$/.test(r)) continue;
      const w = work.get(r);
      const dir = path.join(this.d.reportsRoot, d, 'media');
      for (const name of await files(dir)) await see('report media', dir, name, [`r:${r}`, ...(w ? [`w:${w}`] : [])], `r:${r}`);
    }

    const bySha = new Map<string, AttachmentRecord[]>();
    const sha = only?.place === 'attachments' ? path.basename(only.file) : undefined;
    if (!only || sha) for (const r of this.d.attachments.all()) if (!sha || r.sha256 === sha) bySha.set(r.sha256, [...(bySha.get(r.sha256) ?? []), r]);
    for (const [sha, records] of bySha) {
      const file = this.d.attachments.blobPath(sha);
      const st = await fsp.lstat(file, { bigint: true }).catch(() => undefined);
      if (!st?.isFile()) continue;
      const base: Item = { place: 'attachments', file, name: '', bytes: Number(st.size), mtimeMs: Number(st.mtimeMs), ownAt: 0, tokens: [], nlink: Number(st.nlink), inode: `${st.dev}:${st.ino}`, ctimeMs: Number(st.ctimeMs) };
      const i = attachmentItem(records, base);
      if (records.some((r) => playerAttachmentOf(r.name))) i.held = 'a packed game player';
      else if (records.some((r) => this.d.attachments.isPinned(r.id))) i.held = 'in use now';
      out.push(i);
    }

    const voice = path.join(this.d.dataDir, 'voice-debug');
    if (!only || only.place === 'voice recordings') for (const name of await files(voice)) await see('voice recordings', voice, name, []);
    await this.dateMoved(out);
    return out;
  }
}

type CopyVerdict = { is: 'due' } | { is: 'no copy' } | { is: 'stays'; why: (typeof STAYS)[number] } | { is: 'go'; sha256: string; inUseThere: boolean; held: boolean };

type Judge = (i: Item, days: number) => { why: 'due' | 'young' | 'in use' | 'unknown'; at?: number; gone?: boolean };

const lastUse = (r: AttachmentRecord) => Math.max(Date.parse(r.createdAt) || IN_USE, Date.parse(r.lastUsedAt) || IN_USE);

const stamp = (records: AttachmentRecord[]) => records.map((r) => `${r.id} ${r.createdAt} ${r.lastUsedAt}`).sort().join('\n');

/** An attachment's stored file, as every record of it says. */
function attachmentItem(records: AttachmentRecord[], base: Item): Item {
  return {
    ...base,
    name: records.map((r) => r.name).join(', '),
    ids: records.map((r) => r.id),
    ownAt: Math.max(...records.map(lastUse)),
    ...(base.stamp === undefined ? { stamp: stamp(records) } : {}),
    tokens: records.flatMap((r) => [`a:${r.id}`, ...(sourceSession(r) ? [`s:${sourceSession(r)}`] : [])]),
  };
}

const ownDays = (p: Place, s: RetentionSettings) => (p === 'attachments' ? s.attachmentDays : s.mediaDays);
/** The last lines of a log, up to 4 MB; none when there is no such file. */
async function tailOf<T>(file: string): Promise<T[]> {
  let text: string;
  try {
    const f = await fsp.open(file, 'r');
    try {
      const { size: end } = await f.stat();
      const from = Math.max(0, end - 4 * 1024 * 1024);
      const { buffer, bytesRead } = await f.read(Buffer.alloc(end - from), 0, end - from, from);
      text = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await f.close();
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line) as T];
    } catch {
      return []; // cut at the front, or by a crash
    }
  });
}

/** The days a place's files are listed after: the one default, or this portal's own shorter ones. */
const daysFor = (p: Place, s: RetentionSettings) => Math.min(ownDays(p, s) || s.days, s.days);
/** After how many days without use this portal's rule removes a file of a place, as its settings are now; null: never (0, or 3650 days). */
const lasts = (p: Place, s: RetentionSettings): number | null => {
  const days = ownDays(p, s) ?? s.days;
  return s.delete && days > 0 && days < 3650 ? days : null;
};
/** Whether this portal's own value keeps a listed file: 0 keeps every one, a longer one until that many days. */
function heldBySetting(p: Place, usedAt: number, s: RetentionSettings, now: number): true | undefined {
  const own = ownDays(p, s);
  return own === 0 || (own !== undefined && !(usedAt <= now - own * DAY)) ? true : undefined;
}

async function folders(dir: string): Promise<string[]> {
  return (await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory()).map((d) => d.name);
}
async function files(dir: string): Promise<string[]> {
  const st = await fsp.lstat(dir).catch(() => undefined);
  if (!st?.isDirectory()) return [];
  return (await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((d) => d.isFile() && LARGE_FILE.test(d.name)).map((d) => d.name);
}

async function hashSlowly(file: string, rate: number): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 512 * 1024 })) {
    h.update(chunk as Buffer);
    await sleep(((chunk as Buffer).length / rate) * 1000);
  }
  return h.digest('hex');
}

const size = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(2)} GB` : `${(b / 1024 ** 2).toFixed(1)} MB`);
const say = (t: Tally) => `${t.files} file(s) ${size(t.bytes)}`;

/** The list as log lines: what an operator reads (portal_logs grep "large files:"). */
export function describeList(l: LargeFileList, s: RetentionSettings): string[] {
  const all = Object.values(l.places);
  const sum = (pick: (p: PlaceList) => Tally | undefined): Tally => all.reduce((t, p) => ({ files: t.files + (pick(p)?.files ?? 0), bytes: t.bytes + (pick(p)?.bytes ?? 0) }), none());
  const weeks = (pick: (p: PlaceList) => number[] | undefined) => Array.from({ length: WEEKS }, (_, n) => size(all.reduce((t, p) => t + (pick(p)?.[n] ?? 0), 0))).join(', ');
  const verb = s.delete ? 'to remove, a batch an hour' : 'would remove (list only, nothing is deleted)';
  const out = [`large files: ${verb}: ${say(sum((p) => p.due))} unused for ${l.days} days, of ${say(sum((p) => p.all))}; this portal's own settings keep ${say(sum((p) => p.heldBySetting))} of those${l.freeBytes === undefined ? '' : `; ${size(l.freeBytes)} free on the disk`}`];
  for (const name of PLACES) {
    const p = l.places[name];
    if (!p.all.files) continue;
    const ages = AGES.filter((a) => p.byAge[a]).map((a) => `${a} days ${say(p.byAge[a])}`);
    out.push(
      `large files: ${name}: ${s.delete ? 'to remove' : 'would remove'} ${say(p.due)}${ages.length ? ` (${ages.join(', ')})` : ''}; of those this portal's own setting keeps ${say(p.heldBySetting)}; in use ${say(p.inUse)}, newer ${say(p.young)}${p.ownerGone.files ? ` (${say(p.ownerGone)} of a session or request that is gone, counted from when that was first seen)` : ''}, not known ${say(p.unknown)}; all ${say(p.all)}; stored or last sent in the last 7 days ${say(p.newLast7Days)}${p.linked.files ? `; ${p.linked.files} have another name on this disk and free nothing` : ''}${p.alsoInOther ? `; the other portal has the same ${say(p.alsoInOther)}` : ''}`,
    );
  }
  out.push(`large files: comes due in each of the next ${WEEKS} weeks (the first with what is due already; own settings aside): ${weeks((p) => p.weeks)}`);
  if (all.some((p) => p.weeksWithoutCopies)) out.push(`large files: the same without files the other portal has too: ${weeks((p) => p.weeksWithoutCopies)}`);
  if (all.some((p) => p.alsoInOther)) out.push(`large files: the other portal has a copy of ${say(sum((p) => p.alsoInOther))} of these; ${say(sum((p) => p.copiesInUse))} of them are in use here`);
  const c = l.copies;
  if (c) {
    const places = PLACES.filter((p) => c.byPlace[p]).map((p) => `${p} ${say(c.byPlace[p]!)}`);
    const stays = STAYS.filter((w) => c.stays[w]).map((w) => `${w} ${say(c.stays[w]!)}`);
    out.push(`large files: copies the other portal keeps too (${s.deleteCopies ? 'to remove, within the hourly batch' : 'list only, nothing deletes these'}): ${say(c.go)} could go here early${places.length ? ` (${places.join(', ')})` : ''}, ${say(c.inUseThere)} of them in use there only; this portal's own settings keep ${say(c.heldBySetting)} of those; stay although the other portal has them: ${stays.join(', ') || 'none'}; no proven copy in the same place ${say(c.noCopy)}`);
  }
  const [dated, undated] = [sum((p) => p.dated), sum((p) => p.undated)];
  if (dated.files || undated.files) out.push(`large files: the move gave new dates to ${say(sum((p) => ({ files: p.dated.files + p.undated.files, bytes: p.dated.bytes + p.undated.bytes })))}: ${say(dated)} count from the date of the other portal's copy, ${say(undated)} from the move`);
  if (l.unread.length) out.push(`large files: nothing can go until this is known: ${l.unread.join('; ')}`);
  return out;
}

/** The main portal's half of the exchange: its word to the other, and the other's back. */
export async function swapWords(files: LargeFiles, call: (body: unknown) => Promise<{ status: number; body: string }>): Promise<void> {
  const mine = await files.word();
  if (!mine) return;
  const r = await call(mine);
  if (r.status !== 200) throw new Error(`the other portal did not take what this one uses (${r.status || 'no answer'}: ${r.body.slice(0, 200)})`);
  const answer = JSON.parse(r.body) as { gz?: string };
  if (!answer.gz) return; // it has made no list yet
  const bad = await files.take(answer);
  if (bad) throw new Error(`what the other portal says it uses cannot be read: ${bad}`);
}

const HOUR = 3_600_000;

/** The main portal's question about one copy, to the other's `confirmCopy`. */
export async function askCopy(q: CopyQuestion, call: (body: unknown) => Promise<{ status: number; body: string }>): Promise<CopyAnswer> {
  const r = await call({ copy: q });
  if (r.status !== 200) throw new Error(`${r.status || 'no answer'}: ${r.body.slice(0, 200)}`);
  const a = (JSON.parse(r.body) as { copy?: { ok?: unknown; inode?: unknown; why?: unknown; stop?: unknown } }).copy;
  if (a?.ok === true && typeof a.inode === 'string') return { ok: true, inode: a.inode };
  if (a?.ok === false) return { ok: false, why: String(a.why).slice(0, 300), ...(a.stop === true ? { stop: true } : {}) };
  throw new Error('an answer it cannot read');
}

/**
 * The hours: a list a quarter of an hour after the start and then daily (at once when the days change), the two portals' words every
 * hour, a batch every hour while `retention.delete` is on, then one of copies (`copies`) while `retention.deleteCopies` is. The first list goes out before the contents are compared and is made again after.
 */
export function startLargeFiles(files: LargeFiles, o: { swap(): Promise<void>; copies?(): Promise<unknown>; settings(): RetentionSettings; log(line: string): void }): void {
  let compared = 0;
  const hour = async () => {
    try {
      const last = await files.listedAt();
      const due = !compared || !last || Date.now() - last.at > DAY - HOUR / 2 || last.days !== o.settings().days;
      await files.refresh();
      await o.swap();
      if (due || files.owesCopies) await files.list();
      if (due && Date.now() - compared > DAY - HOUR / 2) {
        await files.compare();
        compared = Date.now();
        await o.swap();
        await files.list();
      }
      await files.batch();
      await o.copies?.();
    } catch (e) {
      o.log(`large files: this hour's pass failed: ${(e as Error).message}`);
    }
  };
  let running = false;
  const once = () => {
    if (running) return;
    running = true;
    void hour().finally(() => (running = false));
  };
  setTimeout(once, HOUR / 4).unref();
  setInterval(once, HOUR).unref();
}

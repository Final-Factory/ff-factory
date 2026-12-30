import { filePieces, lineBlocks } from './filePieces.ts';
import { slimForSpend } from './spend.ts';
import { redactInPlace, redactValue } from './secrets.ts';
import { runSliced, type Steps } from './slices.ts';
import { declineStore, type DeclineStore } from './declines.ts';
import { SnapshotFile, REFRESH_EVERY, STRINGIFY_SLICE_MS, dataRecoveries, prettyLeaf, isObject, readJsonDurable, writeFileDurable, type Check } from './durable.ts';
import { findLineRangeInFd } from './fileWriteOps.ts';
import { fileWrites, withPending } from './writeLane.ts';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { numberAfter, seqInBlock, usedBelow, type NumberRule, type RequestNumbers } from './requestNumbers.ts';
import type { PeerLedger } from './peerLedger.ts';
import type { AppSettings, DelegationRequest, Machine, Sandbox, ServerEvent, SessionInfo, StandingAgent, TranscriptEvent, WorkItem } from '../shared/types.ts';
import { LEGACY_FRANTIC, WORK_OPEN } from '../shared/types.ts';
import { meterStates, type MeterStates } from './meterStates.ts';
import { sealStore, type SealStore } from './transcriptSeal.ts';
import { removedUpload } from './mediaRetention.ts';
import { pairText, repairText, transientPairAvoids } from '../shared/capacity.ts';
import { settleOutcome } from './findings.ts';
import { migrateModelSettings } from '../shared/modelPriority.ts';

/** Everything the UI hears about goes through here and out the WebSocket. */
export const bus = new EventEmitter<{ event: [ServerEvent] }>();
bus.setMaxListeners(100);
/**
 * Every event leaves with its secrets redacted (w1584): a streamed delta, a notice, a session's result or a work item's
 * log never shows a vault token or a token shape on a page. Transcript events are redacted when they are recorded.
 */
export const emit = (e: ServerEvent) => bus.emit('event', e.type === 'transcript' || e.type === 'machine_stats' ? e : redactValue(e));

interface Persisted {
  /**
   * Sandboxes the portal held itself before w510. None is made any more: the list stays in the file (an older build
   * needs it to read the file, and records are kept, not deleted) and is named once at startup if it is not empty.
   */
  sandboxes: Sandbox[];
  sessions: SessionInfo[];
  /** The dispatcher (docs/orchestrators.md); before per-person orchestrators, the one shared orchestrator. */
  orchestratorId?: string;
  standingAgents?: StandingAgent[];
  delegations?: DelegationRequest[];
  machines?: Machine[];
  settings?: AppSettings;
}

/** Why a parsed state.json is not a sane one (server/durable.ts falls back to an earlier version then). */
export const checkState: Check = (v) => {
  if (!isObject(v)) return 'not a JSON object';
  for (const k of ['sandboxes', 'sessions'] as const) if (!Array.isArray(v[k])) return `no ${k} list`;
  for (const k of ['standingAgents', 'delegations', 'machines'] as const) if (v[k] !== undefined && !Array.isArray(v[k])) return `${k} is not a list`;
  for (const k of ['sandboxes', 'sessions', 'standingAgents', 'delegations', 'machines'] as const) {
    if (((v[k] as unknown[] | undefined) ?? []).some((x) => !isObject(x) || typeof x.id !== 'string')) return `an entry of ${k} has no id`;
  }
  return undefined;
};

export const checkWork: Check = (v) => {
  if (!isObject(v)) return 'not a JSON object';
  if (v.items !== undefined && (!Array.isArray(v.items) || v.items.some((x) => !isObject(x) || typeof x.id !== 'string'))) return 'items is not a list of work items';
  if (v.seq !== undefined && typeof v.seq !== 'number') return 'seq is not a number';
  return undefined;
};

/** state.json: a write starts at most 200 ms after a change and at most once a second (4.5 MB at 7,000 sessions). */
const STATE_SAVE = { delayMs: 200, intervalMs: 1000 };
const WORK_SAVE = { delayMs: 300, intervalMs: 1000 };
/** The first read from a transcript's end (Store.tailText); each further one doubles. */
const TAIL_CHUNK = 64 * 1024;
/** Lines lastSeq looks back over, so a torn last line (a crash) does not read as an empty transcript. */
const LAST_LINES = 4;

/** A transcript's events from its text: the last `limit` lines when given; a line that does not parse (torn by a crash) is skipped. */
/** What `ff-pr push` prints for a pull request it opened itself, never for one it only pushed to (machine/prFlow.ts, w11746). */
const FF_PR_OPENED = /^ff-pr: opened https:\/\/\S+\/pull\/\d+[ \t\r]*$/gm;
/** What a call that opened a pull request printed, and when (Store.prCreateResults). */
export interface PrCreateResult {
  at: string;
  text: string;
  isError: boolean;
}
/** A compressed transcript's tail file keeps its last lines up to this size (w2026). */
export const TAIL_FILE_BYTES = 8 * 1024 * 1024;

/**
 * Beside a compressed transcript, its last lines (`<id>.jsonl.gz.tail`, w2026): a tail read of a compressed transcript (every daemon
 * connect asks each of its sessions' last seq; the blocker watch and the ledger sweep read the last lines of idle workers) unzipped
 * the whole file synchronously, seconds each for a big one on the portal VM. The first line names the size of the .gz it was made
 * from (a tail file of another one is ignored) and whether it holds the whole transcript. `text` may leave out the start of a
 * transcript longer than TAIL_FILE_BYTES, as long as it is longer than that itself.
 */
export function writeTailFile(gzPath: string, text: string | Buffer) {
  try {
    fs.writeFileSync(`${gzPath}.tail`, tailFileText(fs.statSync(gzPath).size, typeof text === 'string' ? Buffer.from(text) : text));
  } catch {
    // a tail file is only a shortcut
  }
}

/** A tail file's text: the header, then the last whole lines of `buf` (the unzipped transcript) up to TAIL_FILE_BYTES. */
function tailFileText(gzSize: number, buf: Buffer): string {
  let from = Math.max(0, buf.length - TAIL_FILE_BYTES);
  if (from > 0) from = buf.indexOf(0x0a, from) + 1 || buf.length;
  return `${JSON.stringify({ of: gzSize, whole: from === 0 })}\n${buf.toString('utf8', from)}`;
}

function readTailFile(gzPath: string, lines: number): { text: string; whole: boolean } | undefined {
  // Its header, then only as much of its end as `lines` needs, read backwards in growing chunks (w2026: the first start of 43c933439
  // read every 8 MB tail file whole, twice per session, on each daemon's connect: an 18 s stall in readFileSync).
  let fd: number | undefined;
  try {
    fd = fs.openSync(`${gzPath}.tail`, 'r');
    const size = fs.fstatSync(fd).size;
    const first = Buffer.alloc(Math.min(size, 4096));
    fs.readSync(fd, first, 0, first.length, 0);
    const nl = first.indexOf(0x0a);
    if (nl < 0) return undefined;
    const head = JSON.parse(first.toString('utf8', 0, nl)) as { of?: number; whole?: boolean };
    if (head.of !== fs.statSync(gzPath).size) return undefined;
    const bodyStart = nl + 1;
    for (let chunk = TAIL_CHUNK; ; chunk *= 2) {
      const from = Math.max(bodyStart, size - chunk);
      const buf = Buffer.alloc(size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      if (from === bodyStart) {
        // all of the body
        const body = buf.toString('utf8');
        if (head.whole) return { text: body, whole: true };
        return completeLines(Buffer.concat([Buffer.from('\n'), buf])) >= lines ? { text: body, whole: false } : undefined;
      }
      // a piece of the end: the lines after its first newline are whole
      if (completeLines(buf) >= lines) return { text: buf.toString('utf8', buf.indexOf(0x0a) + 1), whole: false };
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const RESULT_MARK = '"kind":"result"';
/** A turn of the event loop: timers, sockets and /api/health run before the caller goes on. */
export const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

function parseLines(text: string, limit?: number): TranscriptEvent[] {
  const lines = text.split('\n').filter(Boolean);
  const out: TranscriptEvent[] = [];
  for (const line of limit ? lines.slice(-limit) : lines) {
    try {
      // A crash can leave zero bytes where the last lines were; the next line then starts after them.
      out.push(JSON.parse(line.replace(/^\0+/, '')));
    } catch {
      // a torn last line after a crash; skip it
    }
  }
  return out;
}

/** w5222: an event line's time in ms, from the `"t":"…"` it ends with (Store.append writes seq and t last); undefined: none. */
export function lineTime(line: string): number | undefined {
  const m = /"t":"([^"]{10,40})"\}\s*$/.exec(line.length > 120 ? line.slice(-120) : line);
  if (!m) return undefined;
  const t = Date.parse(m[1]);
  return Number.isNaN(t) ? undefined : t;
}

/**
 * The last LAST_LINES lines of a transcript, read backwards in growing pieces off the main thread; undefined when there is no such
 * file. `gz`: `file` is that compressed transcript's tail file (readTailFile): undefined too when it is not that one's.
 */
async function endOfFile(file: string, gz?: string): Promise<string | undefined> {
  let h: fs.promises.FileHandle;
  try {
    h = await fs.promises.open(file, 'r');
  } catch (e) {
    if (gz || (e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  const read = async (from: number, to: number) => {
    const buf = Buffer.alloc(to - from);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await h.read(buf, got, buf.length - got, from + got);
      if (!bytesRead) break;
      got += bytesRead;
    }
    return buf.subarray(0, got);
  };
  try {
    const { size } = await h.stat();
    let start = 0;
    let whole = true;
    if (gz) {
      const first = await read(0, Math.min(size, 4096));
      const nl = first.indexOf(0x0a);
      if (nl < 0) return undefined;
      const head = JSON.parse(first.toString('utf8', 0, nl)) as { of?: number; whole?: boolean };
      if (head.of !== (await fs.promises.stat(gz)).size) return undefined;
      start = nl + 1;
      whole = !!head.whole;
    }
    for (let chunk = TAIL_CHUNK; ; chunk *= 2) {
      const from = Math.max(start, size - chunk);
      const buf = await read(from, size);
      if (from === start) return whole || completeLines(Buffer.concat([Buffer.from('\n'), buf])) >= LAST_LINES ? buf.toString('utf8') : undefined;
      if (completeLines(buf) >= LAST_LINES) return buf.toString('utf8', buf.indexOf(0x0a) + 1);
    }
  } catch (e) {
    if (gz) return undefined; // a damaged tail file: the transcript is unzipped
    throw e;
  } finally {
    await h.close();
  }
}

const HUMAN_MARK = '"from":"human"';
/** The longest piece humanLinesBack reads at once. */
const BACK_CHUNK = 8 * 1024 * 1024;

/**
 * The lines of a transcript that carry HUMAN_MARK, newest first, back to the first piece that starts before `since`. `read` gives
 * the bytes from..to of its `size`. Only those lines are made into strings: the tool output that fills the file is passed as bytes.
 */
function* humanLinesBack(read: (from: number, to: number) => Buffer, size: number, since: number): Generator<string> {
  let end = size;
  let rest: Buffer[] = []; // the end of a line whose start is not read yet, in file order
  for (let chunk = TAIL_CHUNK; end > 0; chunk = Math.min(chunk * 2, BACK_CHUNK)) {
    const from = Math.max(0, end - chunk);
    const piece = read(from, end);
    end = from;
    const nl = from > 0 ? piece.indexOf(0x0a) : -1;
    if (from > 0 && nl < 0) {
      rest.unshift(piece);
      continue;
    }
    const buf = Buffer.concat([piece.subarray(nl + 1), ...rest]);
    rest = [piece.subarray(0, nl + 1)];
    for (let to = buf.length; to > 0; ) {
      const hit = buf.lastIndexOf(HUMAN_MARK, to - 1);
      if (hit < 0) break;
      const start = buf.lastIndexOf(0x0a, hit) + 1;
      const stop = buf.indexOf(0x0a, hit);
      yield buf.toString('utf8', start, stop < 0 ? buf.length : stop);
      to = start;
    }
    const oldest = firstLineTime(buf);
    if (oldest !== undefined && oldest < since) return;
  }
}

/** The time of the first line in `buf`, read from that line's end alone. */
function firstLineTime(buf: Buffer): number | undefined {
  const nl = buf.indexOf(0x0a);
  const end = nl < 0 ? buf.length : nl;
  return lineTime(buf.toString('utf8', Math.max(0, end - 200), end));
}

/** Non-empty lines in `buf` after its first newline: the lines a tail read holds whole. */
function completeLines(buf: Buffer): number {
  let n = 0;
  let i = buf.indexOf(0x0a);
  while (i >= 0) {
    const next = buf.indexOf(0x0a, i + 1);
    const end = next < 0 ? buf.length : next;
    if (end > i + 1) n++;
    i = next;
  }
  return n;
}

const WORK_OPEN_SET = new Set<string>(WORK_OPEN);
const WORK_CLOSED_CACHEABLE = new Set<string>(['done', 'cancelled', 'merged']);

/**
 * w10825: a Map subclass that keeps Store's secondary indexes and serialization caches in sync even when tests or callers
 * call `.set`/`.delete`/`.clear` directly instead of `putWork`/`putSession`.
 */
class IndexedMap<K, V> extends Map<K, V> {
  private readonly onSet: (k: K, v: V, prev: V | undefined) => void;
  private readonly onDelete: (k: K, prev: V) => void;
  private readonly onClear: () => void;
  constructor(onSet: (k: K, v: V, prev: V | undefined) => void, onDelete: (k: K, prev: V) => void, onClear: () => void) {
    super();
    this.onSet = onSet;
    this.onDelete = onDelete;
    this.onClear = onClear;
  }
  override set(k: K, v: V): this {
    const prev = this.get(k);
    super.set(k, v);
    this.onSet(k, v, prev);
    return this;
  }
  override delete(k: K): boolean {
    const prev = this.get(k);
    const ok = super.delete(k);
    if (ok && prev !== undefined) this.onDelete(k, prev);
    return ok;
  }
  override clear(): void {
    super.clear();
    this.onClear();
  }
}

/**
 * w10825: whether a stopped worker session is permanently dormant for placement (cannot occupy a sandbox, is not mid-turn,
 * has already released its sandbox, has no pending permissions/check-in/hold/releaseDue/queuedSend, and is past startup).
 * Live sessions or sessions with queued messages are unioned in by callers.
 */
export function isDormantSession(s: SessionInfo): boolean {
  return (
    s.kind === 'worker' &&
    (s.status === 'stopped' || s.status === 'error') &&
    !!s.placeReleased &&
    !s.pendingPermissions?.length &&
    !s.queuedSend &&
    !s.wakeAt &&
    !s.heldSince &&
    !s.releaseDue &&
    (s.turns > 0 || !!s.sdkSessionId)
  );
}

/**
 * w11384: whether a stopped worker session holds no placement state on its own (not mid-turn/idle/error, no pending
 * permissions, no queuedSend/wakeAt/wakeNote/queuedOn, no heldSince/releaseDue/preempted, and past its first turn).
 * Unlike isDormantSession, this includes normal finished workers that never had placeReleased set (~10k+ in production);
 * callers union in liveSessionIds, queuedSessionIds, and openWork.sessionIds when needed.
 */
export function isPlaceIdleSession(s: SessionInfo): boolean {
  return (
    s.kind === 'worker' &&
    s.status === 'stopped' &&
    !s.pendingPermissions?.length &&
    !s.queuedSend &&
    !s.queuedOn &&
    !s.wakeAt &&
    !s.wakeNote &&
    !s.heldSince &&
    !s.releaseDue &&
    !s.preempted &&
    (s.turns > 0 || !!s.sdkSessionId)
  );
}

const BUF_OPEN_ARR_ITEM = Buffer.from('[\n    ', 'utf8');
const BUF_NEXT_ARR_ITEM = Buffer.from(',\n    ', 'utf8');
const BUF_CLOSE_ARR = Buffer.from('\n  ]', 'utf8');
const BUF_EMPTY_ARR = Buffer.from('[]', 'utf8');

/** A line of a computer kept under another number than it was sent with, `sentAs` (w11647, takeRemote). */
type Sent = TranscriptEvent & { sentAs?: number };

/**
 * The durable record: sandboxes and session metadata in one JSON file (rewritten whole), transcripts as one
 * append-only JSONL per session. No database, so no native modules to build on the Windows host. The JSON files are
 * crash-safe (server/durable.ts): fsynced before they replace the old file, the last versions kept beside them, and a
 * damaged one replaced by the newest good version at load.
 */
export class Store {
  /** Sandboxes the portal held itself before w510 (Persisted.sandboxes): kept as they were, never used. */
  readonly leftoverSandboxes: Sandbox[] = [];
  /** w10825: non-dormant sessions (all orchestrators/standing/ops plus workers that may occupy/resume/hold a sandbox). */
  readonly activeSessions = new Map<string, SessionInfo>();
  /** w11384: sessions currently mid-turn (running, starting, waiting_permission) for O(live) countLive and placesWork. */
  readonly midTurnSessions = new Map<string, SessionInfo>();
  /** w11384: sessions whose status is neither stopped nor error, for O(live) account live counts. */
  readonly nonStoppedSessions = new Map<string, SessionInfo>();
  /** w11384: sessions that are not isPlaceIdleSession (excludes normal finished stopped workers without placeReleased). */
  readonly placeHoldSessions = new Map<string, SessionInfo>();
  /** w10825: sessions with openAsks (for BlockerWatch.personWakes without scanning all historical sessions). */
  readonly openAskSessions = new Map<string, SessionInfo>();
  /** w11384: sessions with movedAway or followUpOn (for benchPrioritiesNow without scanning ~15k dormant sessions). */
  readonly benchMarkSessions = new Map<string, SessionInfo>();
  /** w10825: cached UTF-8 pretty JSON per stopped/error session for state.json background writes. */
  private readonly sessionBufCache = new Map<string, Buffer>();
  readonly sessions: Map<string, SessionInfo>;
  readonly standing = new Map<string, StandingAgent>();
  readonly delegations = new Map<string, DelegationRequest>();
  readonly machines = new Map<string, Machine>();
  /**
   * What a session's reply becomes before it is kept and shown (w1384): Agents sets it to put review media inline in a
   * personal orchestrator's replies (server/reviewMedia.ts inlineReviewMedia). The model's own conversation is unchanged.
   */
  assistantText?: (sessionId: string, text: string) => string;
  /** w10825: open and stalled (non-closed) work items, kept in sync with `work` so placement/blockerWatch avoid scanning closed history. */
  readonly openWork = new Map<string, WorkItem>();
  /** w11384: work items carrying one or more ciHolds, kept in sync with `work` so allCiHolds avoids scanning ~11k work items. */
  readonly ciHoldWork = new Map<string, WorkItem>();
  /** w10825: per-item revision counter bumped on every work.set, for page-connect hash caching. */
  readonly workItemRevs = new Map<string, number>();
  /** w10825: target workId -> Set of workIds merged into it, for O(1) Orchestrators.devLinksOf. */
  private readonly mergedByTarget = new Map<string, Set<string>>();
  /** w10825: cached UTF-8 pretty JSON per closed work item for work.json background writes. */
  private readonly workBufCache = new Map<string, Buffer>();
  private workSaves = 0;
  private stateSaves = 0;
  /** The work ledger (docs/orchestrators.md), kept in its own file, data/work.json. */
  readonly work: Map<string, WorkItem>;
  /** w11534: the other half of a split ledger (the hub's and the Final Factory cell's, H4); look requests up with findWork. */
  peer?: PeerLedger;
  /** w11545: whether a worker also had requests that went to the other portal at the split (server/splitWorkers.ts); unset: never split. */
  split?: (s: { id: string; createdAt?: string }) => boolean;
  /** Counts putWork and dropWork: an index of the requests built at one count holds until the next (w6336). */
  workRev = 0;
  /** The number of the last work item ("w12" is 12). */
  workSeq = 0;
  /** w11590: which numbers this portal hands out (server/requestNumbers.ts); unset: every number. */
  numberRule?: NumberRule;
  /** w11590: for an id this portal does not hand out, whose it is, as a sentence. */
  whose?: (id: string) => string | undefined;
  /** w11590: for a request in this ledger, a warning that the other portal may have used its number too. */
  usedTwice?: (id: string) => string | undefined;
  /** The dispatcher's session id (the key keeps its old name: it was the one shared orchestrator). */
  orchestratorId?: string;
  settings: AppSettings = { heartbeatMinutes: null };
  private readonly stateFile: SnapshotFile;
  private readonly workFile: SnapshotFile;
  private readonly transcriptDir: string;
  private readonly uploadDir: string;
  /** The context meter's tally per conversation, for the next process of the portal's own sessions (w1484). */
  readonly meters: MeterStates;
  /** w5563: each of the portal's own conversations' transcript seal (server/transcriptSeal.ts). */
  readonly seals: SealStore;
  /** w7316: what people decided against (server/declines.ts), data/declines.json. */
  readonly declines: DeclineStore;
  private readonly seqs = new Map<string, number>();
  /**
   * Counts amend and deleteTranscript: lines already on file changed or went. With a transcript's last seq, which every
   * append raises, it tells an answer kept about a transcript that the file is as it was (w8938, server/forMePoll.ts).
   */
  transcriptRewrites = 0;
  /** lastSeqAsync's unzips, one after another (w2026). */
  private unzipQueue: Promise<unknown> = Promise.resolve();

  /**
   * w11560: whether every request here is the portal's (isPortalOnlyHub): each is marked so as it is saved or loaded, whatever
   * filed it. Elsewhere an unmarked request is the project's.
   */
  private readonly portalOnly: boolean;

  constructor(dataDir: string, opts: { portalOnly?: boolean } = {}) {
    this.portalOnly = !!opts.portalOnly;
    this.sessions = new IndexedMap<string, SessionInfo>(
      (id, s) => {
        this.sessionBufCache.delete(id);
        if (isDormantSession(s)) this.activeSessions.delete(id);
        else this.activeSessions.set(id, s);
        if (s.status === 'running' || s.status === 'starting' || s.status === 'waiting_permission') this.midTurnSessions.set(id, s);
        else this.midTurnSessions.delete(id);
        if (s.status !== 'stopped' && s.status !== 'error') this.nonStoppedSessions.set(id, s);
        else this.nonStoppedSessions.delete(id);
        if (isPlaceIdleSession(s)) this.placeHoldSessions.delete(id);
        else this.placeHoldSessions.set(id, s);
        if (s.openAsks?.length) this.openAskSessions.set(id, s);
        else this.openAskSessions.delete(id);
        if (s.movedAway || s.followUpOn) this.benchMarkSessions.set(id, s);
        else this.benchMarkSessions.delete(id);
      },
      (id) => {
        this.sessionBufCache.delete(id);
        this.activeSessions.delete(id);
        this.midTurnSessions.delete(id);
        this.nonStoppedSessions.delete(id);
        this.placeHoldSessions.delete(id);
        this.openAskSessions.delete(id);
        this.benchMarkSessions.delete(id);
      },
      () => {
        this.sessionBufCache.clear();
        this.activeSessions.clear();
        this.midTurnSessions.clear();
        this.nonStoppedSessions.clear();
        this.placeHoldSessions.clear();
        this.openAskSessions.clear();
        this.benchMarkSessions.clear();
      },
    );
    this.work = new IndexedMap<string, WorkItem>(
      (id, w, prev) => {
        this.workBufCache.delete(id);
        this.workItemRevs.set(id, (this.workItemRevs.get(id) ?? 0) + 1);
        if (WORK_OPEN_SET.has(w.status) || w.status === 'stalled') this.openWork.set(id, w);
        else this.openWork.delete(id);
        if (w.ciHolds?.length) this.ciHoldWork.set(id, w);
        else this.ciHoldWork.delete(id);
        if (prev?.mergedInto && prev.mergedInto !== w.mergedInto) {
          const oldSet = this.mergedByTarget.get(prev.mergedInto);
          oldSet?.delete(id);
          if (oldSet?.size === 0) this.mergedByTarget.delete(prev.mergedInto);
        }
        if (w.mergedInto && w.mergedInto !== id) {
          let set = this.mergedByTarget.get(w.mergedInto);
          if (!set) this.mergedByTarget.set(w.mergedInto, (set = new Set()));
          set.add(id);
        }
      },
      (id, prev) => {
        this.workBufCache.delete(id);
        this.workItemRevs.delete(id);
        this.openWork.delete(id);
        this.ciHoldWork.delete(id);
        if (prev.mergedInto) {
          const oldSet = this.mergedByTarget.get(prev.mergedInto);
          oldSet?.delete(id);
          if (oldSet?.size === 0) this.mergedByTarget.delete(prev.mergedInto);
        }
      },
      () => {
        this.workBufCache.clear();
        this.workItemRevs.clear();
        this.openWork.clear();
        this.ciHoldWork.clear();
        this.mergedByTarget.clear();
      },
    );
    const file = path.join(dataDir, 'state.json');
    const workFile = path.join(dataDir, 'work.json');
    this.transcriptDir = path.join(dataDir, 'transcripts');
    this.uploadDir = path.join(dataDir, 'uploads');
    this.meters = meterStates(path.join(dataDir, 'meters'));
    this.seals = sealStore(path.join(dataDir, 'transcript-seals'));
    this.declines = declineStore(path.join(dataDir, 'declines.json'));
    fs.mkdirSync(this.transcriptDir, { recursive: true });
    // w6381: the background writes serialize in slices (stringifyPrettyPieces, the same text in pieces): one go held the portal 0.5-1.7 s.
    // w10825: reuse cached UTF-8 Buffers for unchanged closed work items & stopped sessions (byte-for-byte identical JSON).
    const workSnapshot = () => ({ seq: this.workSeq, items: [...this.work.values()] });
    this.stateFile = new SnapshotFile(file, () => JSON.stringify(this.persisted(), null, 2), { ...STATE_SAVE, label: 'state' }, () => this.statePieces());
    this.workFile = new SnapshotFile(workFile, () => JSON.stringify(workSnapshot(), null, 2), { ...WORK_SAVE, label: 'work ledger' }, () => this.workPieces());
    const p = readJsonDurable<Persisted>(file, { check: checkState });
    if (p) {
      this.leftoverSandboxes.push(...p.sandboxes);
      for (const s of p.sessions) this.sessions.set(s.id, s);
      this.orchestratorId = p.orchestratorId;
      for (const a of p.standingAgents ?? []) this.standing.set(a.id, a);
      for (const d of p.delegations ?? []) this.delegations.set(d.id, d);
      // A machine connected when the portal stopped was seen until then, not at its lastSeen (its connect or last git report):
      // it is offline from this start on (w3843: biscuit read "offline 61 min" right after the 2026-11-09 13:03Z restart,
      // and its worker w3825 was moved away for it at 13:03:47).
      const loadedAt = new Date().toISOString();
      for (const m of p.machines ?? []) this.machines.set(m.id, { ...m, online: false, ...(m.online ? { lastSeen: loadedAt } : {}) });
      this.settings = { ...this.settings, ...p.settings };
      // w9100: the w8628 default models become model lists once (shared/modelPriority.ts); the old keys stay, unread.
      const lists = migrateModelSettings(this.settings);
      if (lists) {
        this.settings = { ...this.settings, modelLists: lists };
        console.log(`model lists (w9100): migrated the default models of ${Object.keys(lists).join(', ') || 'nobody'} into model lists`);
      }
    }
    const w = readJsonDurable<{ seq?: number; items?: WorkItem[] }>(workFile, { check: checkWork });
    if (w) {
      for (const item of w.items ?? []) {
        // w4710 (lothsahn: "Rename the "release" priority to frantic"): a request stored at w4620's `release` is frantic now,
        // the same top place in every queue.
        if ((item.priority as string) === LEGACY_FRANTIC) item.priority = 'frantic';
        // w2282: a pair run filed before it says "on computers that are not Macs"; say the rule placement now follows. The
        // computers the dispatcher queued a request_pair one for (which names none) were its list of those not Macs: dropped.
        if (item.pair && !item.pair.started && repairText(item)) {
          const was = item.pair.for && item.queuedFor?.needs?.length ? item.queuedFor.needs : undefined;
          if (was) item.queuedFor = { at: item.queuedFor!.at };
          item.log = [...(item.log ?? []), `${new Date().toISOString().slice(11, 16)} FF Factory: its pair text now says a Mac may host (w2282)${was ? `; no longer queued only for ${was.join(' or ')}` : ''}`].slice(-40);
        }
        // w4468: a pair re-queued before it avoided a computer for good where a person played, that was paused or offline.
        const transient = ['queued', 'blocked', 'stalled', 'new'].includes(item.status) ? transientPairAvoids(item) : [];
        if (transient.length && item.pair) {
          const left = (item.pair.avoid ?? []).filter((m) => !transient.includes(m));
          const { avoid: _avoid, ...rest } = item.pair;
          item.pair = { ...rest, ...(left.length ? { avoid: left } : {}) };
          item.constraints = pairText(item.pair);
          item.log = [...(item.log ?? []), `${new Date().toISOString().slice(11, 16)} FF Factory: no longer avoids ${transient.join(' or ')}: a person's game, a pause or an offline spell keeps a computer out only while it lasts (w4468)`].slice(-40);
        }
        if (this.portalOnly) item.ledger = 'portal';
        this.work.set(item.id, item);
      }
      // An older version restored after a crash may not know the last few numbers handed out: skip past them.
      const restored = dataRecoveries.some((r) => r.file === workFile && r.from);
      this.workSeq = (w.seq ?? 0) + (restored ? 100 : 0);
    }
    this.backfillResultTimes();
    const stale = this.declines.withdrawReopened(this.work);
    if (stale) console.log(`declines: ${stale} withdrawn: the request each cancel closed was reopened since (w10341)`);
  }

  /**
   * Workers from before w1504 have a lastResult without lastResultAt: take it from their transcript's last result, for the
   * workers of open requests only (a person-wait their report names counts until a note or a merge after it,
   * shared/workState.ts personWaitSettled). Once: the field is saved with the session. How many it filled in.
   */
  backfillResultTimes(): number {
    const open = new Set<WorkItem['status']>(['new', 'question', 'queued', 'blocked', 'active', 'stalled']);
    const ids = new Set([...this.work.values()].filter((w) => open.has(w.status)).flatMap((w) => w.sessionIds));
    let n = 0;
    for (const id of ids) {
      const s = this.sessions.get(id);
      if (!s?.lastResult || s.lastResultAt) continue;
      try {
        const t = this.readTranscript(id, 2000).findLast((e) => e.kind === 'result')?.t;
        if (!t) continue;
        s.lastResultAt = t;
        this.sessionBufCache.delete(id);
        n++;
      } catch (e) {
        console.warn(`store: no result time for ${id}: ${(e as Error).message}`);
      }
    }
    if (n) this.save();
    return n;
  }

  putSession(s: SessionInfo) {
    // A permission prompt's tool arguments, a result, a status detail: never a secret in state.json or on screen (w1584).
    redactInPlace(s);
    this.sessions.set(s.id, s);
    this.save();
    emit({ type: 'session', session: s });
  }

  removeSession(id: string) {
    const s = this.sessions.get(id);
    const { wakeAt, createdAt } = s ?? {};
    const saidDone = s?.kind === 'worker' && s.eraseTold && !s.turnOpenSince ? s.saidDone : undefined;
    this.sessions.delete(id);
    this.save();
    emit({ type: 'session_removed', id, ...(createdAt ? { createdAt } : {}), ...(wakeAt ? { wakeAt } : {}), ...(saidDone ? { saidDone } : {}) });
  }

  putStanding(a: StandingAgent) {
    redactInPlace(a);
    this.standing.set(a.id, a);
    this.save();
    emit({ type: 'standing', agent: a });
  }

  removeStanding(id: string) {
    this.standing.delete(id);
    this.save();
    emit({ type: 'standing_removed', id });
  }

  putDelegation(d: DelegationRequest) {
    redactInPlace(d);
    this.delegations.set(d.id, d);
    this.save();
    emit({ type: 'delegation', request: d });
  }

  /** Save a work item (data/work.json, its own file: state.json is rewritten on every session update). */
  /** The id the next request gets, not taken yet. */
  nextWorkId(): string {
    return `w${numberAfter(this.workSeq, this.numberRule)}`;
  }

  /** The id of a new request: the only way to a new number. */
  takeWorkId(): string {
    this.workSeq = numberAfter(this.workSeq, this.numberRule);
    return `w${this.workSeq}`;
  }

  private usedBefore = 0;
  /** w11590: this portal is a project's, and `own` are its numbers. Returns the highest number it used below them. */
  useNumbers(own: RequestNumbers): number {
    // from - 1 is where the migration starts the counter: no number used
    if (this.workSeq < own.from - 1) this.usedBefore = Math.max(this.usedBefore, this.workSeq);
    this.numberRule = { own };
    this.workSeq = seqInBlock(this.workSeq, own, this.work.keys());
    return Math.max(this.usedBefore, usedBelow(own, this.work.keys()));
  }

  /** w11793: called for a request saved for the first time, before it is saved: no way of filing one passes the game review by. */
  onNewWork?: (w: WorkItem) => void;

  putWork(w: WorkItem) {
    if (this.portalOnly) w.ledger = 'portal';
    if (!this.work.has(w.id)) this.onNewWork?.(w);
    // w3706: every close, whatever made it, writes the request's final outcome before it is saved (server/findings.ts).
    settleOutcome(w);
    if (w.raised && !WORK_OPEN.includes(w.status) && w.status !== 'stalled') delete w.raised;
    // w11163: an owner's load-test yes ends with its request, so a reopen needs a new one.
    if (w.loadTestYes && !WORK_OPEN.includes(w.status) && w.status !== 'stalled') {
      delete w.loadTestYes;
      w.loadTestYesEndedAt = new Date().toISOString();
    }
    if (w.heavyWorkYes && !WORK_OPEN.includes(w.status) && w.status !== 'stalled') {
      delete w.heavyWorkYes;
      w.heavyWorkYesEndedAt = new Date().toISOString();
    }
    // w6863: a request saved as `new` carries its undecided mark from then (its updatedAt, as the blocker watch would set
    // it), so the watch's next tick (Orchestrators.undecidedBound) has nothing to write. Set by that tick, the mark changed
    // requests nobody touched up to 60 s after they were filed, unseen by any page offline over the tick, which then had
    // them resent on its reconnect (e2e/reconnectParts.spec.ts failed on it on WebKit, PR #1589).
    if (w.status !== 'new') delete w.undecided;
    else if (!w.undecided && w.approval?.state !== 'pending') {
      const now = Date.now();
      w.undecided = { since: new Date(Math.min(now, Date.parse(w.updatedAt) || now)).toISOString() };
    }
    // Its log lines, DONE reports, [needs you] text and notes: never a secret in work.json or on screen (w1584).
    redactInPlace(w);
    this.work.set(w.id, w);
    this.workRev++;
    this.saveWork();
    emit({ type: 'work', item: w });
  }

  /** Forget work items (pruning closed ones); no event: pages drop them at their next state. */
  dropWork(ids: string[]) {
    for (const id of ids) {
      const w = this.work.get(id);
      // Its workers' files count their days from this (w11647, server/inUse.ts): without it they would be on no request, unknown.
      for (const sid of w ? [...w.sessionIds, ...Object.keys(w.movedOff ?? {})] : []) {
        const s = this.sessions.get(sid);
        if (!s || (s.requestsClosedAt ?? '') >= w!.updatedAt) continue;
        s.requestsClosedAt = w!.updatedAt;
        this.putSession(s);
      }
      this.work.delete(id);
    }
    if (ids.length) this.workRev++;
    if (ids.length) this.saveWork();
  }

  private saveWork() {
    this.workFile.changed();
  }

  putSettings(patch: Partial<AppSettings>) {
    this.settings = { ...this.settings, ...patch };
    this.save();
    emit({ type: 'settings', settings: this.settings });
    return this.settings;
  }

  putMachine(m: Machine) {
    this.machines.set(m.id, m);
    this.save();
    emit({ type: 'machine', machine: m });
  }

  removeMachine(id: string) {
    this.machines.delete(id);
    this.save();
    emit({ type: 'machine_removed', id });
  }

  /** Persist an event whose seq was assigned elsewhere (a machine daemon). A seq already on file is ignored. */
  appendFull(sessionId: string, e: TranscriptEvent) {
    const last = this.seqs.get(sessionId) ?? this.lastSeq(sessionId);
    if (e.seq <= last) return;
    e = redactValue(e); // never a Claude OAuth token on disk or on screen (server/secrets.ts)
    this.appendLine(sessionId, JSON.stringify(e));
    this.seqs.set(sessionId, e.seq);
    emit({ type: 'transcript', sessionId, event: e });
    this.noteActivity(sessionId, e);
    this.observe(sessionId, e);
  }

  /**
   * w11647: an event a computer sent. One whose seq is on file is that event again (sent once more after a link died), or another one:
   * the portal wrote a line of its own while the link was down. That one is kept under the next free seq, never dropped.
   */
  appendRemote(sessionId: string, e: TranscriptEvent) {
    if (!this.again.has(sessionId) && e.seq > this.lastSeq(sessionId)) return this.appendFull(sessionId, e);
    this.laterRemote(sessionId, { e });
  }

  /** An amend a computer sent, after the events of that session that are still being looked up. */
  amendRemote(sessionId: string, seq: number, patch: Partial<TranscriptEvent>) {
    if (this.again.has(sessionId)) return this.laterRemote(sessionId, { seq, patch });
    this.amend(sessionId, seq, patch, { sent: true });
  }

  private readonly again = new Map<string, { e?: TranscriptEvent; seq?: number; patch?: Partial<TranscriptEvent> }[]>();
  private readonly againRun = new Map<string, Promise<void>>();
  /** Sessions that lost a line or a change to a disk that refused it: never confirmed to a computer. */
  private readonly lostText = new Set<string>();

  private laterRemote(sessionId: string, m: { e?: TranscriptEvent; seq?: number; patch?: Partial<TranscriptEvent> }) {
    const waiting = this.again.get(sessionId);
    if (waiting) return void waiting.push(m);
    this.again.set(sessionId, [m]);
    this.againRun.set(
      sessionId,
      // those that came with it are looked up together
      new Promise<void>((r) => setImmediate(r))
        .then(() => fileWrites.landed(this.transcriptPath(sessionId)))
        .then(() => this.takeRemote(sessionId))
        .catch((err: Error) => {
          this.lostText.add(sessionId);
          console.error(`store: lines of ${sessionId} sent again were not compared: ${err.message}`);
        })
        .finally(() => {
          this.again.delete(sessionId);
          this.againRun.delete(sessionId);
        }),
    );
  }

  /** A line kept under another number carries the computer's own (`sentAs`): that, its time and its kind say which line it is. */
  private takeRemote(sessionId: string) {
    const all = this.again.get(sessionId)!;
    const first = all.reduce((n, m) => (m.e ? Math.min(n, m.e.seq) : n), Infinity);
    const last = this.lastSeq(sessionId);
    // A line is never kept under a lower number than it was sent with, so none before `first` can be one of these.
    const have: Sent[] = first <= last ? this.readTranscript(sessionId, last - first + 1) : [];
    // Its text may have been changed since (an amend, a hidden token), its time and kind never are.
    const key = (seq: number, e: TranscriptEvent) => `${seq} ${e.t} ${e.kind}`;
    const known = new Set(have.map((h) => key(h.sentAs ?? h.seq, h)));
    for (const m of all) {
      if (!m.e) {
        this.amend(sessionId, m.seq!, m.patch!, { sent: true });
        continue;
      }
      const e = m.e;
      const k = key(e.seq, e);
      if (known.has(k)) continue;
      known.add(k);
      const end = this.lastSeq(sessionId);
      this.appendFull(sessionId, e.seq > end ? e : ({ ...e, seq: end + 1, sentAs: e.seq } as Sent));
    }
  }

  /** Told of every event written to a transcript, whether the session runs here or on a machine (the spend record, w859). */
  onEvent?: (sessionId: string, e: TranscriptEvent) => void;
  private observe(sessionId: string, e: TranscriptEvent) {
    try {
      this.onEvent?.(sessionId, e);
    } catch (err) {
      console.warn(`transcript observer failed for ${sessionId}: ${(err as Error).message}`);
    }
  }

  /** How many result lines a session's transcript holds (a turn each): 1 right after a session's first turn ended. */
  countResults(sessionId: string, atMost = Infinity): number {
    // w2026: read in pieces and stop at `atMost` (the spend store only asks "more than one?"): a coordinator's gigabyte transcript
    // read whole and split held the event loop for seconds at a time.
    const f = this.transcriptPath(sessionId);
    const p = fileWrites.pending(f);
    let fd: number;
    try {
      if (p?.whole !== undefined) throw Object.assign(new Error('its newer content is on its way'), { code: 'ENOENT' });
      fd = fs.openSync(f, 'r');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      const text = this.transcriptText(sessionId);
      return text === undefined ? 0 : Math.min(atMost, text.split(RESULT_MARK).length - 1);
    }
    const mark = Buffer.from(RESULT_MARK);
    const buf = Buffer.alloc(1024 * 1024 + mark.length);
    let n = 0;
    let keep = 0;
    try {
      // w11167: up to where the file ends now, and the lines on their way that it does not have there yet.
      let left = fs.fstatSync(fd).size;
      if (p) {
        const end = Buffer.alloc(Math.min(left, Buffer.byteLength(p.landing) + 1));
        const got = fs.readSync(fd, end, 0, end.length, left - end.length);
        const tail = end.toString('utf8', 0, got);
        n = Math.max(0, withPending(tail, p)!.split(RESULT_MARK).length - tail.split(RESULT_MARK).length);
        if (n >= atMost) return atMost;
      }
      let at = 0;
      for (;;) {
        const got = fs.readSync(fd, buf, keep, Math.min(left, buf.length - keep), at);
        at += got;
        left -= got;
        if (got <= 0) break;
        const end = keep + got;
        for (let i = buf.indexOf(mark); i >= 0 && i + mark.length <= end; i = buf.indexOf(mark, i + mark.length)) if (++n >= atMost) return n;
        // carry the last bytes over, so a mark across two reads is found once
        keep = Math.min(mark.length - 1, end);
        buf.copy(buf, 0, end - keep, end);
        buf.fill(0, keep);
      }
    } finally {
      fs.closeSync(fd);
    }
    return n;
  }

  /**
   * A transcript's events for the spend record's background jobs, each cut to what its rules read (spend.ts slimForSpend), so the
   * list of a 128 MB one is a few MB (w11540: whole, it took over 1 GB). Read, unzipped and parsed about 1 MB at a time with a turn
   * of the loop between (w2026). Undefined when it has none, or when it is larger than `maxBytes` (on disk, or unzipped), which a
   * background job then leaves alone: a 1.3 GB coordinator transcript read whole held the loop for tens of seconds on every boot.
   */
  async readSpendEvents(sessionId: string, maxBytes: number): Promise<TranscriptEvent[] | undefined> {
    const f = this.transcriptPath(sessionId);
    await fileWrites.landed(f);
    let gz = false;
    let end: number;
    try {
      end = (await fs.promises.stat(f)).size;
      if (end > maxBytes) return undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      gz = true;
      const st = await fs.promises.stat(`${f}.gz`).catch(() => undefined);
      if (!st || st.size > maxBytes / 4) return undefined;
      end = st.size;
    }
    const out: TranscriptEvent[] = [];
    let bytes = 0;
    try {
      for await (const block of lineBlocks(filePieces(gz ? `${f}.gz` : f, { gz, end }))) {
        bytes += block.length;
        if (bytes > maxBytes) return undefined;
        for (const line of block.toString('utf8').split('\n')) {
          if (!line) continue;
          try {
            out.push(slimForSpend(JSON.parse(line.replace(/^\0+/, '')) as TranscriptEvent));
          } catch {
            // a torn line after a crash; skip it
          }
        }
        await yieldLoop();
      }
    } catch (e) {
      if (gz) return undefined; // a damaged compressed file
      throw e;
    }
    return out;
  }

  private readonly pendingTools = new Map<string, { id: string; name: string; since: string }[]>();
  private readonly activitySaved = new Map<string, number>();

  /**
   * A session did something: an event (a tool call starting or ending, text, a result) or streamed output.
   * Moves lastActivityAt (saved at most every 15 s, at once when a tool call starts or ends) and keeps
   * activeTool: its oldest top-level tool call without a result yet, so a long foreground command reads
   * as "in a long command", not as silence. Works the same for sessions on a machine (their events land here).
   */
  noteActivity(sessionId: string, e?: TranscriptEvent) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const now = Date.now();
    let pending = this.pendingTools.get(sessionId) ?? [];
    const before = pending[0]?.id;
    if (e?.kind === 'tool_use' && !e.parentToolUseId) pending = [...pending, { id: e.toolUseId, name: e.name, since: e.t }];
    else if (e?.kind === 'tool_result') pending = pending.filter((p) => p.id !== e.toolUseId);
    else if (e?.kind === 'result' || e?.kind === 'error') pending = [];
    this.pendingTools.set(sessionId, pending);
    const toolChanged = pending[0]?.id !== before;
    if (!toolChanged && now - (this.activitySaved.get(sessionId) ?? 0) < 15_000) return;
    this.activitySaved.set(sessionId, now);
    s.lastActivityAt = new Date(now).toISOString();
    s.activeTool = pending[0];
    this.putSession(s);
  }

  /**
   * The seq of the transcript's last event (0: none), remembered for the rest of the process: every daemon connect asks it for
   * each session of that machine (machines.ts welcomeOf), and until w1377 each ask read the whole file, so a reconnect storm
   * read every transcript of every machine again and again (2026-10-15). A torn last line (a crash) is skipped.
   */
  lastSeq(sessionId: string): number {
    const n = this.seqs.get(sessionId);
    if (n !== undefined) return n;
    const last = this.readTranscript(sessionId, LAST_LINES).at(-1)?.seq ?? 0;
    this.seqs.set(sessionId, last);
    return last;
  }

  /**
   * lastSeq when it is cheap: remembered, a plain transcript (its end is read), or a compressed one with its tail file. Undefined
   * when it would unzip a whole compressed transcript on the main thread (lastSeqAsync does that off it). w2026: the first start
   * after the tail files came (735683ea0, 2026-10-24) answered every daemon's connect by unzipping each compressed transcript of
   * its sessions and writing its tail file synchronously, a 39 s stall (stall profile: attach > lastSeq > writeFileSync), and the
   * deploy missed /api/health for 300 s and was rolled back.
   */
  lastSeqNow(sessionId: string): number | undefined {
    const n = this.seqs.get(sessionId);
    if (n !== undefined) return n;
    const f = this.transcriptPath(sessionId);
    if (!fs.existsSync(f) && fs.existsSync(`${f}.gz`) && !readTailFile(`${f}.gz`, LAST_LINES)) return undefined;
    return this.lastSeq(sessionId);
  }

  /** lastSeq when it is remembered: no file call. */
  lastSeqKnown(sessionId: string): number | undefined {
    return this.seqs.get(sessionId);
  }

  /**
   * lastSeq, every file read off the main thread (w11167: a daemon's connect to a portal on a slow disk), a compressed transcript
   * without its tail file unzipped there too, and its tail file written for next time (w2026).
   */
  async lastSeqAsync(sessionId: string): Promise<number> {
    const known = this.seqs.get(sessionId);
    if (known !== undefined) return known;
    const f = this.transcriptPath(sessionId);
    const gone = async (p: string) => ((await fs.promises.access(p).catch((e: NodeJS.ErrnoException) => e)) as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
    let text = await endOfFile(f);
    if (text === undefined) {
      text = await endOfFile(`${f}.gz.tail`, `${f}.gz`);
      // no compressed one either: none at all, or it was unzipped in between
      if (text === undefined && (await gone(`${f}.gz`))) text = (await endOfFile(f)) ?? '';
    }
    if (text !== undefined) {
      // appended to meanwhile (a new seq given): that one stands
      if (!this.seqs.has(sessionId)) this.seqs.set(sessionId, parseLines(text, LAST_LINES).at(-1)?.seq ?? 0);
      return this.seqs.get(sessionId)!;
    }
    // One at a time across every daemon's connect: after a start each machine's connect asks at once (w2026).
    const run = this.unzipQueue.then(() => this.unzipLastSeq(sessionId));
    this.unzipQueue = run.catch(() => undefined);
    return run;
  }

  /** Unzips with a stream, keeping only the end in memory (a transcript can unzip to gigabytes), and writes its tail file. */
  private async unzipLastSeq(sessionId: string): Promise<number> {
    const now = this.seqs.get(sessionId);
    if (now !== undefined) return now;
    const gz = `${this.transcriptPath(sessionId)}.gz`;
    let last = 0;
    try {
      const size = (await fs.promises.stat(gz)).size;
      let parts: Buffer[] = [];
      let held = 0;
      await pipeline(fs.createReadStream(gz), zlib.createGunzip(), async (src: AsyncIterable<Buffer>) => {
        for await (const c of src) {
          parts.push(c);
          held += c.length;
          // past twice a tail file, keep 1.5 of one: always more than a tail file, so tailFileText marks it "not whole"
          if (held > 2 * TAIL_FILE_BYTES) {
            const all = Buffer.concat(parts);
            parts = [all.subarray(all.length - Math.floor(1.5 * TAIL_FILE_BYTES))];
            held = parts[0].length;
          }
        }
      });
      const text = tailFileText(size, Buffer.concat(parts));
      await fs.promises.writeFile(`${gz}.tail`, text);
      last = parseLines(text.slice(text.indexOf('\n') + 1), LAST_LINES).at(-1)?.seq ?? 0;
    } catch (e) {
      console.warn(`store: the last seq of ${sessionId} could not be read from its compressed transcript: ${(e as Error).message}`);
    }
    // appended to meanwhile (unzipped, a new seq given): that one stands
    if (!this.seqs.has(sessionId)) this.seqs.set(sessionId, last);
    return this.seqs.get(sessionId)!;
  }

  append(sessionId: string, e: DistributiveOmit<TranscriptEvent, 'seq' | 't'>): TranscriptEvent {
    if (e.kind === 'assistant' && this.assistantText) {
      try {
        e = { ...e, text: this.assistantText(sessionId, e.text) };
      } catch (err) {
        console.warn(`store: the reply filter failed for ${sessionId}; kept as written:`, (err as Error).message);
      }
    }
    const seq = this.nextSeq(sessionId);
    const full = redactValue({ ...e, seq, t: new Date().toISOString() } as TranscriptEvent);
    this.appendLine(sessionId, JSON.stringify(full));
    emit({ type: 'transcript', sessionId, event: full });
    this.noteActivity(sessionId, full);
    this.observe(sessionId, full);
    return full;
  }

  /** Changes that wait for lines on their way (amend). */
  private readonly amending = new Map<string, Promise<void>>();

  /**
   * Rewrite one already-persisted event (used to record a permission decision). `sent`: `seq` is the number its computer gave it.
   * w11850: locates only the matching line (in pending writes or by scanning backwards in chunks on disk) and streams the
   * replacement off the main thread via `fileWrites.amendLine`, avoiding full-file reads/parses that OOM-crashed memory-capped
   * cells on long-lived coordinator transcripts.
   */
  amend(sessionId: string, seq: number, patch: Partial<TranscriptEvent>, how: { again?: boolean; sent?: boolean } = {}) {
    const f = this.transcriptPath(sessionId);
    const sent = !!how.sent;
    const p = fileWrites.pending(f);
    const findInText = (text: string | undefined): TranscriptEvent | undefined => {
      if (!text) return undefined;
      const needle = String(seq);
      const rows = text.split('\n');
      let fallback: TranscriptEvent | undefined;
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (!r || !r.includes(needle)) continue;
        try {
          const obj = JSON.parse(r.replace(/^\0+/, '')) as Sent;
          if (sent && obj.sentAs === seq) return obj;
          if (obj.seq === seq) {
            if (!sent) return obj;
            fallback ??= obj;
          }
        } catch {
          // torn line; skip
        }
      }
      return fallback;
    };
    const findInAmends = (): TranscriptEvent | undefined => {
      if (!p?.amends?.length) return undefined;
      const needle = String(seq);
      let fallback: TranscriptEvent | undefined;
      for (let i = p.amends.length - 1; i >= 0; i--) {
        const r = p.amends[i].line;
        if (!r || !r.includes(needle)) continue;
        try {
          const obj = JSON.parse(r.replace(/^\0+/, '')) as Sent;
          if (sent && obj.sentAs === seq) return obj;
          if (obj.seq === seq) {
            if (!sent) return obj;
            fallback ??= obj;
          }
        } catch {
          // ignore
        }
      }
      return fallback;
    };
    const findOnDisk = (): { ev?: TranscriptEvent; missing?: boolean } => {
      let fd: number;
      try {
        fd = fs.openSync(f, 'r'); // sync-ok: synchronous Store.amend tail-scans one line instead of full-file textOnDisk
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        if (fs.existsSync(`${f}.gz`)) return { ev: findInText(this.textOnDisk(f)) }; // sync-ok: synchronous Store.amend fallback for compressed transcript
        return { missing: true };
      }
      try {
        const size = fs.fstatSync(fd).size; // sync-ok: synchronous Store.amend tail-scans one line instead of full-file textOnDisk
        const range = findLineRangeInFd(fd, size, seq, sent);
        if (!range) return {};
        const buf = Buffer.alloc(range.end - range.start);
        let got = 0;
        while (got < buf.length) {
          const n = fs.readSync(fd, buf, got, buf.length - got, range.start + got); // sync-ok: synchronous Store.amend reads one matched line
          if (n <= 0) break;
          got += n;
        }
        const raw = buf.subarray(0, got).toString('utf8').replace(/\n$/, '').replace(/^\0+/, '');
        return { ev: JSON.parse(raw) as TranscriptEvent };
      } catch {
        return {};
      } finally {
        fs.closeSync(fd); // sync-ok: synchronous Store.amend tail-scans one line instead of full-file textOnDisk
      }
    };
    let ev = findInAmends() ?? findInText(p?.waiting) ?? findInText(p?.landing) ?? (p?.whole !== undefined ? findInText(p.whole) : undefined);
    if (!ev && p?.whole === undefined) {
      const disk = findOnDisk();
      if (disk.missing && p) {
        if (how.again) {
          this.lostText.add(sessionId);
          console.error(`store: a change in ${sessionId} was not saved: its transcript could not be read`);
        } else {
          const later = fileWrites.landed(f).then(() => this.amend(sessionId, seq, patch, { ...how, again: true }));
          this.amending.set(sessionId, later);
          void later.finally(() => this.amending.get(sessionId) === later && this.amending.delete(sessionId));
        }
        return;
      }
      ev = disk.ev;
    }
    if (!ev) return;
    const updated = redactValue({ ...ev, ...patch } as TranscriptEvent);
    this.transcriptRewrites++;
    fileWrites.amendLine(f, seq, sent, JSON.stringify(updated)).catch((e: Error) => {
      this.lostText.add(sessionId);
      console.error(`store: a change in ${sessionId} was not saved: ${e.message}`);
    });
    emit({ type: 'transcript', sessionId, event: updated });
  }

  /** The last `limit` events (all without one). A limited read takes only the end of the file (tailText), whatever its size. */
  readTranscript(sessionId: string, limit?: number): TranscriptEvent[] {
    const text = limit && limit > 0 ? this.tailText(sessionId, limit) : this.transcriptText(sessionId);
    if (text === undefined) return [];
    return parseLines(text, limit);
  }

  /**
   * The events whose line `keep` takes, read from the start in pieces (w2007): a coordinator's transcript is past a gigabyte (Ben's
   * orchestrator's 1,306.6 MB, 2026-10-24), over the longest string Node makes (about 512 MB), so `readTranscript` throws on it. A line
   * is parsed only when `keep` takes its raw text, so a replay of the results and messages skips the tool output that fills the file.
   */
  async *scanTranscript(sessionId: string, keep: (line: string) => boolean): AsyncGenerator<TranscriptEvent> {
    const f = this.transcriptPath(sessionId);
    await fileWrites.landed(f);
    const gz = !fs.existsSync(f);
    if (gz && !fs.existsSync(`${f}.gz`)) return;
    const lineOf = (buf: Buffer, from: number, to: number) => {
      const line = buf.toString('utf8', from, to).replace(/^\0+/, '');
      if (!line || !keep(line)) return undefined;
      try {
        return JSON.parse(line) as TranscriptEvent;
      } catch {
        return undefined; // a torn line after a crash
      }
    };
    for await (const buf of lineBlocks(filePieces(gz ? `${f}.gz` : f, { gz }))) {
      for (let at = 0; at < buf.length; ) {
        const nl = buf.indexOf(10, at);
        const e = lineOf(buf, at, nl < 0 ? buf.length : nl);
        if (e) yield e;
        at = nl < 0 ? buf.length : nl + 1;
      }
    }
  }

  /**
   * The results of the `gh pr create` calls a session made, and the PRs its `ff-pr push` calls opened (w11746) (w340's "opened by its own worker"), read from its transcript in pieces and
   * remembered with where the read stopped, so the next ask reads only what was appended since (w2026). The ledger sweep asked this
   * of every open request's workers and of every auto-closed request's, every five minutes and two minutes after each start, by
   * reading the last 2,000 or 100,000 lines of each transcript whole and synchronously: tens of seconds of a held event loop on
   * 2026-10-24, while the daemons' heartbeats and /api/health waited. The whole transcript is read, not its last lines.
   */
  async prCreateResults(sessionId: string): Promise<PrCreateResult[]> {
    const f = this.transcriptPath(sessionId);
    await fileWrites.landed(f);
    let file = f;
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(f);
    } catch {
      file = `${f}.gz`;
      try {
        st = await fs.promises.stat(file);
      } catch {
        this.prScans.delete(sessionId);
        return [];
      }
    }
    const gz = file !== f;
    let c = this.prScans.get(sessionId);
    if (c && c.file === file && c.size === st.size && c.mtimeMs === st.mtimeMs) return c.results;
    // a new file, a compressed one (it never grows), one that shrank or was rewritten (amend): read from the start
    if (!c || c.file !== file || gz || st.size < c.offset) c = { file, size: 0, mtimeMs: 0, offset: 0, created: new Map(), results: [] };
    const raw = fs.createReadStream(file, { start: gz ? 0 : c.offset, highWaterMark: 1024 * 1024 });
    const stream = gz ? raw.pipe(zlib.createGunzip()) : raw;
    let offset = c.offset;
    let rest = Buffer.alloc(0);
    const line = (text: string) => {
      const create = text.includes('"kind":"tool_use"') && ((text.includes('create') && text.includes('gh')) || text.includes('ff-pr'));
      const result = !create && text.includes('"kind":"tool_result"') && text.includes('/pull/');
      if (!create && !result) return;
      let e: TranscriptEvent;
      try {
        e = JSON.parse(text.replace(/^\0+/, ''));
      } catch {
        return; // a torn line after a crash
      }
      if (e.kind === 'tool_use' && /bash|powershell/i.test(e.name)) {
        const command = String((e.input as { command?: unknown } | null)?.command ?? '');
        if (/\bgh\s+pr\s+create\b/.test(command)) c.created.set(e.toolUseId, 'gh');
        else if (/\bff-pr(?:\.cmd)?["']?\s+push\b/.test(command)) c.created.set(e.toolUseId, 'ff-pr');
      } else if (e.kind === 'tool_result') {
        const by = c.created.get(e.toolUseId);
        if (by === 'gh') c.results.push({ at: e.t, text: e.text, isError: !!e.isError });
        // Its line says it opened the PR, so a later step's failure (exit 1) does not undo that.
        const opened = by === 'ff-pr' ? e.text.match(FF_PR_OPENED) : null;
        if (opened) c.results.push({ at: e.t, text: opened.join('\n'), isError: false });
      }
    };
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
        let at = 0;
        for (let nl = buf.indexOf(10, at); nl >= 0; nl = buf.indexOf(10, at)) {
          if (nl > at) line(buf.toString('utf8', at, nl));
          at = nl + 1;
        }
        offset += at;
        rest = Buffer.from(buf.subarray(at));
      }
    } finally {
      raw.destroy();
    }
    // a line still being written stays for the next read (a plain file); a compressed one is whole
    if (gz && rest.length) line(rest.toString('utf8'));
    c.offset = gz ? 0 : offset;
    c.size = st.size;
    c.mtimeMs = st.mtimeMs;
    this.prScans.set(sessionId, c);
    return c.results;
  }

  /** The transcript's text, from its file or, once the data guard compressed it (server/dataGuard.ts), its .gz; undefined: none. */
  transcriptText(sessionId: string): string | undefined {
    const f = this.transcriptPath(sessionId);
    const p = fileWrites.pending(f);
    return p?.whole !== undefined ? withPending(undefined, p) : withPending(this.textOnDisk(f), p);
  }

  private textOnDisk(f: string): string | undefined {
    try {
      return fs.readFileSync(f, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    try {
      return zlib.gunzipSync(fs.readFileSync(`${f}.gz`)).toString('utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
    try {
      // w11167: the write thread may just have put the plain file back and removed the .gz, between the two looks above.
      return fs.readFileSync(f, 'utf8');
    } catch {
      return undefined;
    }
  }

  /**
   * The end of a transcript holding at least its last `lines` non-empty lines (fewer only when the file has fewer), read
   * backwards from the end in growing chunks: the cost follows `lines`, not the file (w1377: a 300 MB transcript cost 0.36 s
   * for its last line, measured on BEAST, and the VM's two shared vCPUs are slower). The first, partial line of the chunk is
   * left out, so the text starts at a line (a newline is one byte in UTF-8, never inside a character). A compressed transcript
   * is read whole, as before: the data guard only compresses ones idle for a day.
   */
  tailText(sessionId: string, lines: number): string | undefined {
    return this.tail(sessionId, lines)?.text;
  }

  /** tailText, and whether the text is the whole transcript. */
  private tail(sessionId: string, lines: number): { text: string; whole: boolean } | undefined {
    const f = this.transcriptPath(sessionId);
    const p = fileWrites.pending(f);
    if (!p) return this.tailOnDisk(f, lines);
    if (p.whole !== undefined) {
      const text = withPending(undefined, p);
      return text === undefined ? undefined : { text, whole: true };
    }
    const t = this.tailOnDisk(f, lines);
    return { text: withPending(t?.text, p)!, whole: t?.whole ?? true };
  }

  private tailOnDisk(f: string, lines: number): { text: string; whole: boolean } | undefined {
    let fd: number;
    try {
      fd = fs.openSync(f, 'r');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      // compressed (idle a day, dataGuard.ts): its last lines from the tail file beside it, else the whole file once, and the tail file written for next time (w2026)
      const side = readTailFile(`${f}.gz`, lines);
      if (side) return side;
      const text = this.textOnDisk(f);
      if (text !== undefined) writeTailFile(`${f}.gz`, text);
      return text === undefined ? undefined : { text, whole: true };
    }
    try {
      const size = fs.fstatSync(fd).size;
      let start = size;
      let chunk = TAIL_CHUNK;
      let buf = Buffer.alloc(0);
      while (start > 0) {
        const from = Math.max(0, start - chunk);
        const part = Buffer.alloc(start - from);
        let got = 0;
        while (got < part.length) {
          const n = fs.readSync(fd, part, got, part.length - got, from + got);
          if (n <= 0) break;
          got += n;
        }
        buf = Buffer.concat([part.subarray(0, got), buf]);
        start = from;
        if (start > 0 && completeLines(buf) >= lines) break;
        chunk *= 2;
      }
      if (start > 0) buf = buf.subarray(buf.indexOf(0x0a) + 1);
      return { text: buf.toString('utf8'), whole: start === 0 };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Whether the session has a transcript on disk, plain or compressed. */
  hasTranscript(sessionId: string): boolean {
    const f = this.transcriptPath(sessionId);
    const p = fileWrites.pending(f);
    if (p) return withPending('', p) !== undefined;
    return fs.existsSync(f) || fs.existsSync(`${f}.gz`) || fs.existsSync(f); // again: see textOnDisk
  }

  /** w11384: read the transcript folder's filenames once off the event loop (stems without .jsonl / .jsonl.gz). */
  async transcriptIdsAsync(): Promise<Set<string>> {
    const ids = new Set<string>();
    let names: string[];
    try {
      names = await fs.promises.readdir(this.transcriptDir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ids;
      throw e;
    }
    for (const n of names) {
      if (n.endsWith('.jsonl')) ids.add(n.slice(0, -6));
      else if (n.endsWith('.jsonl.gz')) ids.add(n.slice(0, -9));
    }
    return ids;
  }

  /** w11384: check whether `sessionId` has a transcript using a pre-fetched `transcriptIdsAsync()` set plus pending writes. */
  hasTranscriptIn(onDisk: ReadonlySet<string>, sessionId: string): boolean {
    const f = this.transcriptPath(sessionId);
    const p = fileWrites.pending(f);
    if (p) return withPending('', p) !== undefined;
    return onDisk.has(path.basename(f, '.jsonl'));
  }

  /** w11384: async check whether `sessionId` has a transcript on disk (plain or compressed), off the event loop. */
  async hasTranscriptAsync(sessionId: string): Promise<boolean> {
    const f = this.transcriptPath(sessionId);
    const p = fileWrites.pending(f);
    if (p) return withPending('', p) !== undefined;
    const exists = async (file: string) => {
      try {
        await fs.promises.access(file);
        return true;
      } catch {
        return false;
      }
    };
    return (await exists(f)) || (await exists(`${f}.gz`)) || (await exists(f));
  }

  /** Where each session's `gh pr create` scan stopped (prCreateResults). */
  private readonly prScans = new Map<string, { file: string; size: number; mtimeMs: number; offset: number; created: Map<string, 'gh' | 'ff-pr'>; results: PrCreateResult[] }>();

  /**
   * Append one event line, off the event loop and in order (w11167: on BEAST one file call held a portal for 90 s). The write lane
   * gives a compressed transcript its plain file back first and ends a last line a crash tore; until the line is on disk every
   * read here adds it (fileWrites.pending).
   */
  private appendLine(sessionId: string, line: string) {
    fileWrites.appendLines(this.transcriptPath(sessionId), line + '\n').catch((e: Error) => {
      this.lostText.add(sessionId);
      console.error(`store: a line of ${sessionId} was not saved: ${e.message}`);
    });
  }

  /** w11647: whether every line its transcript got so far is on disk: false while the disk refuses one, and once it lost one. */
  async transcriptSaved(sessionId: string): Promise<boolean> {
    await this.againRun.get(sessionId);
    await this.amending.get(sessionId);
    return (await fileWrites.saved(this.transcriptPath(sessionId))) && !this.lostText.has(sessionId);
  }

  deleteTranscript(sessionId: string) {
    this.seqs.delete(sessionId);
    this.transcriptRewrites++;
    this.removeTranscript(sessionId).catch((e: Error) => console.warn(`store: the transcript of ${sessionId} was not removed: ${e.message}`));
    this.deleteUploads(sessionId);
  }

  /** The transcript's files gone, off the event loop; a line still on its way does not bring them back. */
  removeTranscript(sessionId: string): Promise<void> {
    const f = this.transcriptPath(sessionId);
    return fileWrites.remove(f, `${f}.gz.tail`, `${f}.gz`);
  }

  /** The images a session's transcript shows (they go with the transcript). */
  deleteUploads(sessionId: string) {
    const dir = path.join(this.uploadDir, safeId(sessionId));
    fileWrites.removeTree(dir).catch((e: Error) => console.warn(`store: the images of ${sessionId} were not removed: ${e.message}`));
  }

  /** Keep an image with a session (sent by the user, or returned by a tool); returns its id. */
  saveImage(sessionId: string, mediaType: string, data: string, id: string = randomUUID()): string {
    const ext = IMAGE_EXT[mediaType];
    if (!ext) throw new Error(`unsupported image type ${mediaType}`);
    const f = path.join(this.uploadDir, safeId(sessionId), `${safeId(id)}.${ext}`);
    fileWrites.run(f, 'image', path.dirname(this.uploadDir), f, new Uint8Array(Buffer.from(data, 'base64'))).catch((e: Error) => console.error(`store: image ${id} of ${sessionId} was not saved: ${e.message}`));
    return id;
  }

  /** The file behind an ImageRef, or undefined. One just saved may still be on its way to the disk: await fileWrites.landed before reading it. */
  imagePath(sessionId: string, id: string): string | undefined {
    const dir = path.join(this.uploadDir, safeId(sessionId));
    for (const ext of Object.values(IMAGE_EXT)) {
      const f = path.join(dir, `${safeId(id)}.${ext}`);
      if (fileWrites.busy(f) || fs.existsSync(f)) return f;
    }
    return undefined;
  }

  /** Where the sessions' images are kept (data/uploads), for the media retention (mediaRetention.ts). */
  get uploadsDir(): string {
    return this.uploadDir;
  }

  /** An image the media retention removed (its tombstone entry), or undefined. */
  removedImage(sessionId: string, id: string) {
    return removedUpload(path.join(this.uploadDir, safeId(sessionId)), safeId(id));
  }

  /** Where the transcripts are (for search). */
  get transcriptsDir() {
    return this.transcriptDir;
  }

  /** Events from `seq` on (to show an older search hit in context). */
  readTranscriptFrom(sessionId: string, seq: number): TranscriptEvent[] {
    // From the end back to `seq` (w1377): a recent message costs a little of a long chat, not all of it.
    for (let n = 500; ; n *= 4) {
      const t = this.tail(sessionId, n);
      if (!t) return [];
      const events = parseLines(t.text);
      if (t.whole || (events[0] && events[0].seq <= seq)) return events.filter((e) => e.seq >= seq);
    }
  }

  /**
   * w11613: the messages from 'human' in a transcript since `since` (ms), newest first, however many events lie between them. Read
   * backwards from the end and only as far as the caller goes on: a recent message costs little, none at all costs the window.
   */
  *personMessagesBack(sessionId: string, since: number): Generator<Extract<TranscriptEvent, { kind: 'user' }>> {
    const seen = new Set<number>(); // a line being appended may be both on its way and on disk
    for (const line of this.humanLines(sessionId, since)) {
      const e = parseLines(line).at(0);
      if (e?.kind !== 'user' || e.from !== 'human' || !(Date.parse(e.t) >= since) || seen.has(e.seq)) continue;
      seen.add(e.seq);
      yield e;
    }
  }

  private *humanLines(sessionId: string, since: number): Generator<string> {
    const inBuffer = (buf: Buffer) => humanLinesBack((from, to) => buf.subarray(from, to), buf.length, since);
    const f = this.transcriptPath(sessionId);
    const p = fileWrites.pending(f);
    if (p) yield* inBuffer(Buffer.from((p.whole ?? '') + p.landing + p.waiting));
    if (p?.whole !== undefined) return;
    let fd: number;
    try {
      fd = fs.openSync(f, 'r');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      const buf = this.compressedSince(f, since);
      if (buf) yield* inBuffer(buf);
      return;
    }
    try {
      const read = (from: number, to: number) => {
        const buf = Buffer.alloc(to - from);
        let got = 0;
        while (got < buf.length) {
          const n = fs.readSync(fd, buf, got, buf.length - got, from + got);
          if (n <= 0) break;
          got += n;
        }
        return buf.subarray(0, got);
      };
      yield* humanLinesBack(read, fs.fstatSync(fd).size, since);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** A compressed transcript back to `since` at least: its tail file when that reaches so far, else all of it. */
  private compressedSince(f: string, since: number): Buffer | undefined {
    try {
      const tail = fs.readFileSync(`${f}.gz.tail`);
      const nl = tail.indexOf(0x0a);
      const head = JSON.parse(tail.toString('utf8', 0, nl)) as { of?: number; whole?: boolean };
      const body = tail.subarray(nl + 1);
      if (head.of === fs.statSync(`${f}.gz`).size && (head.whole || (firstLineTime(body) ?? Infinity) < since)) return body;
    } catch {
      // no tail file, or a damaged one: the transcript is unzipped
    }
    try {
      return zlib.gunzipSync(fs.readFileSync(`${f}.gz`));
    } catch {
      const text = this.textOnDisk(f); // the write thread may just have put the plain file back
      return text === undefined ? undefined : Buffer.from(text);
    }
  }

  /**
   * w5222: the events persisted between `since` and `until` (ISO; inclusive), for turn timing. A plain transcript is searched by
   * byte offset (each line ends with its `"t":"…"}`, and lines are appended in time order), so a window of an hour costs a few
   * reads of a gigabyte file, not the file; a compressed one (idle a day, dataGuard.ts) is scanned. `truncated`: the window held
   * more than `maxBytes` of lines, and the events stop there.
   */
  async readTranscriptBetween(sessionId: string, since: string, until: string, maxBytes = 48 * 1024 * 1024): Promise<{ events: TranscriptEvent[]; truncated: boolean }> {
    const from = Date.parse(since);
    const to = Date.parse(until);
    const f = this.transcriptPath(sessionId);
    await fileWrites.landed(f);
    if (!fs.existsSync(f)) {
      const events: TranscriptEvent[] = [];
      let bytes = 0;
      const keep = (line: string) => {
        const t = lineTime(line);
        if (t === undefined || t < from || t > to || bytes > maxBytes) return false;
        bytes += line.length;
        return true;
      };
      for await (const e of this.scanTranscript(sessionId, keep)) events.push(e);
      return { events, truncated: bytes > maxBytes };
    }
    const fd = fs.openSync(f, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      // the first newline at or after `at`, and the text of the last 200 bytes before it; undefined: none
      const lineEnd = (at: number): { end: number; tail: string } | undefined => {
        let pos = at;
        let tail = '';
        while (pos < size) {
          const buf = Buffer.alloc(Math.min(TAIL_CHUNK, size - pos));
          const n = fs.readSync(fd, buf, 0, buf.length, pos);
          if (n <= 0) return undefined;
          const nl = buf.subarray(0, n).indexOf(0x0a);
          if (nl >= 0) return { end: pos + nl, tail: (tail + buf.toString('utf8', 0, nl)).slice(-200) };
          tail = (tail + buf.toString('utf8', 0, n)).slice(-200);
          pos += n;
        }
        return undefined;
      };
      // narrow [lo, hi) to the first line at or after `from`. Each probe reads the first WHOLE line after `mid` (the one holding
      // `mid` may be cut inside its time): lo stays 0 or a line start, never past the window's first line, and every pass narrows.
      let lo = 0;
      let hi = size;
      while (hi - lo > TAIL_CHUNK) {
        const mid = Math.floor((lo + hi) / 2);
        const cut = lineEnd(mid);
        const whole = cut && lineEnd(cut.end + 1);
        const t = whole ? lineTime(whole.tail) : undefined;
        if (whole && t !== undefined && t < from) lo = Math.min(whole.end + 1, hi);
        else hi = mid;
      }
      // read on from lo: lines before `from` are dropped, the read stops at the first line after `until`
      const events: TranscriptEvent[] = [];
      let pos = lo;
      let rest = '';
      let read = 0;
      let truncated = false;
      outer: while (pos < size) {
        const buf = Buffer.alloc(Math.min(4 * 1024 * 1024, size - pos));
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        if (n <= 0) break;
        pos += n;
        read += n;
        const lines = (rest + buf.toString('utf8', 0, n)).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
          const t = lineTime(line);
          if (t === undefined || t < from) continue;
          if (t > to) break outer;
          try {
            events.push(JSON.parse(line.replace(/^\0+/, '')) as TranscriptEvent);
          } catch {
            // a torn line after a crash
          }
        }
        if (read > maxBytes) {
          truncated = true;
          break;
        }
      }
      return { events, truncated };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** One event by its seq (undefined: none), read from the end back to it. */
  eventAt(sessionId: string, seq: number): TranscriptEvent | undefined {
    return this.readTranscriptFrom(sessionId, seq).find((e) => e.seq === seq);
  }

  private transcriptPath(id: string) {
    return path.join(this.transcriptDir, `${id}.jsonl`);
  }

  private nextSeq(sessionId: string) {
    const n = this.lastSeq(sessionId);
    this.seqs.set(sessionId, n + 1);
    return n + 1;
  }

  /** Save state.json soon, in the background (STATE_SAVE). */
  save() {
    this.stateFile.changed();
  }

  /** Save now, on the main thread (shutdown, tests): state.json, and the work ledger when it has changes. */
  /**
   * Redact every session, standing agent, delegation and work item held (w1584): records saved before their store redacted
   * (a result or a log line with a token). Run at start, before the files are scrubbed. How many strings changed.
   * w5613: it yields to the event loop every `sliceMs` (one record is never split), so a big store does not hold the
   * portal's thread: the walk over every record took 0.6 s of a 1.1 s block at the a1701f9 start. A record added or
   * removed meanwhile is fine: the store redacts what it takes, and a removed one is masked to no harm.
   */
  async scrubSecrets(sliceMs = 20): Promise<number> {
    let n = 0;
    let w = 0;
    let since = Date.now();
    const pause = async () => {
      if (Date.now() - since < sliceMs) return;
      await new Promise<void>((r) => setImmediate(r));
      since = Date.now();
    };
    for (const m of [this.sessions, this.standing, this.delegations])
      for (const v of [...m.values()]) {
        n += redactInPlace(v);
        await pause();
      }
    for (const v of [...this.work.values()]) {
      w += redactInPlace(v);
      await pause();
    }
    if (n) {
      this.sessionBufCache.clear();
      this.save();
    }
    if (w) {
      this.workBufCache.clear();
      this.saveWork();
    }
    return n + w;
  }

  flush() {
    if (this.workFile.pending) this.workFile.flushSync();
    this.stateFile.flushSync();
  }

  /** A session's turn opened or ended (w2044): saved at once, off the main thread; flush() stays for the process's stop. */
  flushSoon() {
    if (this.workFile.pending) this.workFile.changedNow();
    this.stateFile.changedNow();
  }

  /** Saves the ledger and resolves once it is on disk; false when that write failed or took over `timeoutMs` (w11565). */
  async workSaved(timeoutMs = 10_000): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), timeoutMs)));
    try {
      return await Promise.race([this.workFile.savedNow(), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Resolves once no background save is running or due (tests). */
  async saved() {
    await Promise.all([this.stateFile.idle(), this.workFile.idle()]);
    await fileWrites.idle();
  }

  /** w10825: work items whose `mergedInto === targetId`, in O(1) via mergedByTarget. */
  mergedInto(targetId: string): WorkItem[] {
    const ids = this.mergedByTarget.get(targetId);
    if (!ids?.size) return [];
    const out: WorkItem[] = [];
    for (const id of ids) {
      const w = this.work.get(id);
      if (w && w.mergedInto === targetId) out.push(w);
    }
    return out;
  }

  /**
   * w10825: byte-for-byte identical to `stringifyPrettyPieces({ seq: this.workSeq, items: [...this.work.values()] })`,
   * reusing cached UTF-8 Buffers for unchanged closed work items (done/cancelled/merged) so background work.json saves
   * avoid re-running JSON.stringify, indent regex, string concat, and utf8Write over ~10k historical items.
   */
  async workPieces(sliceMs = STRINGIFY_SLICE_MS): Promise<(string | Buffer)[]> {
    const items = [...this.work.values()];
    const turn = this.workSaves++ % REFRESH_EVERY;
    const out: (string | Buffer)[] = [`{\n  "seq": ${JSON.stringify(this.workSeq)},\n  "items": `];
    if (!items.length) {
      out.push(BUF_EMPTY_ARR, '\n}');
      return out;
    }
    let start = performance.now();
    for (let i = 0; i < items.length; i++) {
      if (performance.now() - start >= sliceMs) {
        await new Promise((r) => setImmediate(r));
        start = performance.now();
      }
      const w = items[i]!;
      out.push(i === 0 ? BUF_OPEN_ARR_ITEM : BUF_NEXT_ARR_ITEM);
      if (WORK_CLOSED_CACHEABLE.has(w.status)) {
        // The loop yields: a record replaced or removed meanwhile is written as it was, and never cached under its id.
        const live = this.work.get(w.id) === w;
        let buf = live && i % REFRESH_EVERY !== turn ? this.workBufCache.get(w.id) : undefined;
        if (!buf) {
          buf = Buffer.from(prettyLeaf(w, '    ') ?? 'null', 'utf8');
          if (live) this.workBufCache.set(w.id, buf);
        }
        out.push(buf);
      } else {
        out.push(prettyLeaf(w, '    ') ?? 'null');
      }
    }
    out.push(BUF_CLOSE_ARR, '\n}');
    return out;
  }

  /**
   * w10825: byte-for-byte identical to `stringifyPrettyPieces(this.persisted())`, reusing cached UTF-8 Buffers for
   * unchanged stopped/error sessions so background state.json saves avoid re-serializing ~14k historical sessions.
   */
  async statePieces(sliceMs = STRINGIFY_SLICE_MS): Promise<(string | Buffer)[]> {
    const snap = this.persisted();
    const turn = this.stateSaves++ % REFRESH_EVERY;
    const out: (string | Buffer)[] = [];
    let start = performance.now();
    let n = 0;
    const keys = Object.keys(snap) as (keyof Persisted)[];
    for (const k of keys) {
      const v = snap[k];
      if (v === undefined) continue;
      if (k === 'sessions') {
        out.push(`${n++ ? ',' : '{'}\n  "sessions": `);
        const list = snap.sessions;
        if (!list.length) {
          out.push(BUF_EMPTY_ARR);
        } else {
          for (let i = 0; i < list.length; i++) {
            if (performance.now() - start >= sliceMs) {
              await new Promise((r) => setImmediate(r));
              start = performance.now();
            }
            const s = list[i]!;
            out.push(i === 0 ? BUF_OPEN_ARR_ITEM : BUF_NEXT_ARR_ITEM);
            if (s.status === 'stopped' || s.status === 'error') {
              const live = this.sessions.get(s.id) === s;
              let buf = live && i % REFRESH_EVERY !== turn ? this.sessionBufCache.get(s.id) : undefined;
              if (!buf) {
                buf = Buffer.from(prettyLeaf(s, '    ') ?? 'null', 'utf8');
                if (live) this.sessionBufCache.set(s.id, buf);
              }
              out.push(buf);
            } else {
              out.push(prettyLeaf(s, '    ') ?? 'null');
            }
          }
          out.push(BUF_CLOSE_ARR);
        }
        continue;
      }
      if (performance.now() - start >= sliceMs) {
        await new Promise((r) => setImmediate(r));
        start = performance.now();
      }
      const j = prettyLeaf(v, '  ');
      if (j === undefined) continue;
      out.push(`${n++ ? ',' : '{'}\n  ${JSON.stringify(k)}: `, j);
    }
    out.push(n ? '\n}' : '{}');
    return out;
  }

  /**
   * w11384: sliced self-check comparing kept indexes (midTurnSessions, nonStoppedSessions, placeHoldSessions,
   * benchMarkSessions, ciHoldWork) against the authoritative maps. Each entry is checked atomically within one turn so
   * yields between chunks never cause false positives; any drift logs a WARNING naming the session/work id and rebuilds
   * the affected index from a full scan.
   */
  *auditIndexesSteps(chunkSize = 200): Steps<{ index: string; id: string; kind: 'missing' | 'extra' }[]> {
    const diffs: { index: string; id: string; kind: 'missing' | 'extra' }[] = [];
    const drifted = new Set<string>();
    const check = (index: string, map: Map<string, unknown>, id: string, want: boolean) => {
      const has = map.has(id);
      if (want === has) return;
      diffs.push({ index, id, kind: want ? 'missing' : 'extra' });
      drifted.add(index);
    };
    const sids = [...this.sessions.keys()];
    for (let i = 0; i < sids.length; i += chunkSize) {
      const end = Math.min(sids.length, i + chunkSize);
      for (let j = i; j < end; j++) {
        const id = sids[j];
        const s = this.sessions.get(id);
        if (!s) {
          check('midTurnSessions', this.midTurnSessions, id, false);
          check('nonStoppedSessions', this.nonStoppedSessions, id, false);
          check('placeHoldSessions', this.placeHoldSessions, id, false);
          check('benchMarkSessions', this.benchMarkSessions, id, false);
          continue;
        }
        check('midTurnSessions', this.midTurnSessions, id, s.status === 'running' || s.status === 'starting' || s.status === 'waiting_permission');
        check('nonStoppedSessions', this.nonStoppedSessions, id, s.status !== 'stopped' && s.status !== 'error');
        check('placeHoldSessions', this.placeHoldSessions, id, !isPlaceIdleSession(s));
        check('benchMarkSessions', this.benchMarkSessions, id, !!(s.movedAway || s.followUpOn));
      }
      if (end < sids.length) yield;
    }
    for (const [name, map] of [
      ['midTurnSessions', this.midTurnSessions],
      ['nonStoppedSessions', this.nonStoppedSessions],
      ['placeHoldSessions', this.placeHoldSessions],
      ['benchMarkSessions', this.benchMarkSessions],
    ] as const) {
      for (const id of map.keys()) {
        if (!this.sessions.has(id)) {
          diffs.push({ index: name, id, kind: 'extra' });
          drifted.add(name);
        }
      }
    }
    yield;
    const wids = [...this.work.keys()];
    for (let i = 0; i < wids.length; i += chunkSize) {
      const end = Math.min(wids.length, i + chunkSize);
      for (let j = i; j < end; j++) {
        const id = wids[j];
        const w = this.work.get(id);
        check('ciHoldWork', this.ciHoldWork, id, !!(w && w.ciHolds?.length));
      }
      if (end < wids.length) yield;
    }
    for (const id of this.ciHoldWork.keys()) {
      if (!this.work.has(id)) {
        diffs.push({ index: 'ciHoldWork', id, kind: 'extra' });
        drifted.add('ciHoldWork');
      }
    }
    if (drifted.size) {
      for (const d of diffs.slice(0, 20)) console.warn(`WARNING: index drift in Store.${d.index} for ${d.id} (${d.kind}); rebuilding from full scan (w11384)`);
      if (diffs.length > 20) console.warn(`WARNING: Store index drift had ${diffs.length} total difference(s) across ${[...drifted].join(', ')} (w11384)`);
      if (drifted.has('midTurnSessions') || drifted.has('nonStoppedSessions') || drifted.has('placeHoldSessions') || drifted.has('benchMarkSessions')) {
        if (drifted.has('midTurnSessions')) this.midTurnSessions.clear();
        if (drifted.has('nonStoppedSessions')) this.nonStoppedSessions.clear();
        if (drifted.has('placeHoldSessions')) this.placeHoldSessions.clear();
        if (drifted.has('benchMarkSessions')) this.benchMarkSessions.clear();
        for (const [id, s] of this.sessions) {
          if (drifted.has('midTurnSessions') && (s.status === 'running' || s.status === 'starting' || s.status === 'waiting_permission')) this.midTurnSessions.set(id, s);
          if (drifted.has('nonStoppedSessions') && s.status !== 'stopped' && s.status !== 'error') this.nonStoppedSessions.set(id, s);
          if (drifted.has('placeHoldSessions') && !isPlaceIdleSession(s)) this.placeHoldSessions.set(id, s);
          if (drifted.has('benchMarkSessions') && (s.movedAway || s.followUpOn)) this.benchMarkSessions.set(id, s);
        }
      }
      if (drifted.has('ciHoldWork')) {
        this.ciHoldWork.clear();
        for (const [id, w] of this.work) if (w.ciHolds?.length) this.ciHoldWork.set(id, w);
      }
    }
    return diffs;
  }

  /** w11384: run auditIndexesSteps in short slices (default 20 ms budget per stretch). */
  auditIndexesSliced(ms = 20): Promise<{ index: string; id: string; kind: 'missing' | 'extra' }[]> {
    return runSliced(this.auditIndexesSteps(), ms);
  }

  private persisted(): Persisted {
    return {
      sandboxes: this.leftoverSandboxes,
      sessions: [...this.sessions.values()],
      orchestratorId: this.orchestratorId,
      standingAgents: [...this.standing.values()],
      delegations: [...this.delegations.values()],
      machines: [...this.machines.values()],
      settings: this.settings,
    };
  }
}

export const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' };

/** Ids become file names: keep them to [\w-]. */
const safeId = (id: string) => id.replace(/[^\w-]/g, '_');

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

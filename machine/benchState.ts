// A machine's bench queue as the machine view shows it (w1835; lothsahn, 2026-10-23: "Please display on FF factory's
// webpage for the machine view whether each machine is in shared or exclusive lock mode"): its mode, who holds it and
// since when, and what waits. Read only, from the queue's files (machine/benchQueue.ts queueTickets), every stats report.
// Since w1829 and w1832 also each turn's deadline and warning, the release and nightly marks, and what a turn closed.
import fs from 'node:fs';
import path from 'node:path';
import { asWorkPriority, type BenchState, type BenchTicketGlance, type UntimedTiming, type WorkPriority } from '../shared/types.ts';
import { APPROVED_MAX_MIN, benchLockDir, legacyBenchLockDir, pidAlive, readBenchLock } from './benchLock.ts';
import { benchQueueDir, queueTickets, type QueueTicket } from './benchQueue.ts';
import { closedFile } from './benchTurn.ts';

/** The holders the report lists by name; a big shared group is a count past these. */
export const BENCH_STATE_MAX_RUNNING = 6;
/** The waiters the report lists (w1949), in the queue's order; the rest are counted in `waiting`. */
export const BENCH_STATE_MAX_WAITERS = 12;

/** bench_queue.py turn_min: an exclusive ticket's turn, at most MAX_HOLD_MIN (30); one from before w1832 keeps its max_min
 * (OLD_MAX_MIN, 60). */
const TURN_MIN = 30;
const OLD_TURN_MIN = 60;

/** bench_queue.py PRIORITIES, highest first: the queue sorts by these first (w1628; the top one on top since w4620, lothsahn:
 * "The factory should be using strict priority queues"; frantic here, `release` on the wire and before w4710, read as frantic). */
const PRIORITIES: readonly WorkPriority[] = ['frantic', 'urgent', 'high', 'normal', 'low'];
/** A mark's level or priority as a WorkPriority (w4710: the wire's `release` is frantic), undefined when unknown. */
const markPriority = (s: { level?: string; priority?: string } | undefined): WorkPriority | undefined => asWorkPriority(s?.level) ?? asWorkPriority(s?.priority);

const readJson = (f: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return undefined;
  }
};

interface Marks {
  sessions: Record<string, { priority: string; level?: string; exempt?: 'release' | 'nightly' | 'approved'; approvedMin?: number }>;
  singleWorker: boolean;
  /** The file is v 2 (the marks are this daemon's). */
  v2: boolean;
}

/** priorities.json, which the daemon writes (machine/benchLock.ts writeBenchPriorities): each worker session's priority and
 * exempt mark, and whether this machine runs one worker (bench_queue.py read_priorities: the marks count from v 2). */
function marks(qdir: string): Marks {
  const f = readJson(path.join(qdir, 'priorities.json'));
  const v2 = typeof f?.v === 'number' && f.v >= 2;
  const raw = (f?.sessions ?? {}) as Record<string, { priority?: string; level?: string; exempt?: string; approved?: { turn_min?: unknown } }>;
  const sessions = Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      // w3186 (bench_queue.py approved_mark): an approved turn's minutes, capped as the queue caps them
      const am = v2 && v?.exempt === 'approved' && typeof v.approved?.turn_min === 'number' && v.approved.turn_min > 0 ? Math.min(v.approved.turn_min, APPROVED_MAX_MIN) : undefined;
      const exempt: Marks['sessions'][string]['exempt'] = v2 && (v?.exempt === 'release' || v?.exempt === 'nightly') ? v.exempt : am ? 'approved' : undefined;
      return [k, { priority: String(v?.priority ?? ''), ...(v?.level === 'release' ? { level: 'release' } : {}), ...(exempt ? { exempt } : {}), ...(am ? { approvedMin: am } : {}) }];
    }),
  );
  return { sessions, singleWorker: v2 && f?.single_worker === true, v2 };
}

const num = (ticket: string) => Number(ticket.slice(1)) || 0;

/** The queue's own order (bench_queue.py order_key): priority (`level ?? priority`; a session priorities.json does not name
 * counts as low, w4620), then its place (`pos`, a shared group's), then its number. */
function orderKey(t: QueueTicket, info: Record<string, unknown> | undefined, m: Marks): [number, number, number] {
  const s = m.sessions[t.session ?? ''];
  const mp = markPriority(s);
  const p = mp ? PRIORITIES.indexOf(mp) : -1;
  const pos = info?.pos;
  return [p < 0 ? PRIORITIES.indexOf('low') : p, typeof pos === 'number' ? pos : num(t.ticket), num(t.ticket)];
}

const cmp = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

const iso = (ms: number) => (Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);

/**
 * A holder's deadline counts while one of the waiters that set it still waits (`live`): the queue drops a deadline only
 * at a waiter's look (bench_queue.py _enforce_limits), so once they all left, limit.json lingers until the next one comes.
 */
function limitHolds(lim: Record<string, unknown>, live: Set<string>): boolean {
  const names = [...(Array.isArray(lim.waiters) ? lim.waiters : []), lim.by, lim.release].filter((x): x is string => typeof x === 'string');
  return !names.length || names.some((n) => live.has(n));
}

function glance(t: QueueTicket, m: Marks, live: Set<string>): BenchTicketGlance {
  const mark = m.sessions[t.session ?? ''];
  // w3186: an approved ticket's turn runs from its turn.json start (after the CI drain), at the approved minutes
  const approved = t.mode === 'exclusive' && t.approved && mark?.approvedMin ? mark.approvedMin : undefined;
  // w3454: any timing's turn starts at its turn.json start, after its CI wait, and has no start while it waits
  const granted = t.granted ? (t.turnStart ? t.turnStart * 1000 : approved || t.ciWait ? NaN : t.granted.ts * 1000) : NaN;
  const since = t.granted ? t.granted.ts * 1000 : t.created ? Date.parse(t.created) : NaN;
  const exempt = mark?.exempt;
  const raw = (t.limit ?? {}) as Record<string, unknown>;
  const lim = (limitHolds(raw, live) ? raw : {}) as { deadline?: unknown; warned?: unknown; why?: unknown; release?: unknown };
  const deadline = typeof lim.deadline === 'number' ? lim.deadline * 1000 : NaN;
  const warned = typeof lim.warned === 'number' ? lim.warned * 1000 : NaN;
  const turnMin = t.mode === 'exclusive' ? (t.turnMin ? Math.min(t.turnMin, approved ?? TURN_MIN) : (t.maxMin ?? OLD_TURN_MIN)) : undefined;
  // bench_queue.py never_limited: an exempt ticket or one on a single-worker machine has no turn (an approved one has: a
  // longer one, w3186)
  const limited = (!exempt || exempt === 'approved') && !m.singleWorker;
  // w1860: a holder that outranks every waiter keeps the lock (keep.json), while one of those waiters still waits; no
  // deadline and no turn's end apply then, so no countdown is shown that would not fire
  const keep = t.granted && limited && !Number.isFinite(deadline) && t.keep && Array.isArray(t.keep.waiters) && t.keep.waiters.some((n) => live.has(n)) ? t.keep : undefined;
  const until = Number.isFinite(deadline) ? deadline : t.granted && limited && turnMin && !keep ? (t.mode === 'exclusive' ? granted : since) + turnMin * 60_000 : NaN;
  const out: BenchTicketGlance = {
    ticket: t.ticket,
    mode: t.mode,
    what: t.what.slice(0, 120),
    ...(t.session ? { session: t.session } : {}),
    priority: markPriority(mark) ?? 'low',
    ...(t.requests?.length ? { requests: t.requests.slice(0, 4) } : {}),
    ...(t.host ? { host: t.host } : {}),
    ...(t.sandbox ? { sandbox: t.sandbox } : {}),
  };
  const s = iso(since);
  if (s) out.since = s;
  const u = t.granted ? iso(until) : undefined;
  if (u) out.until = u;
  if (turnMin) out.turnMin = turnMin;
  const d = t.granted ? iso(deadline) : undefined;
  if (d) {
    out.deadline = d;
    const w = iso(warned);
    if (w) out.warned = w;
    if (typeof lim.why === 'string' && lim.why) out.why = lim.why.slice(0, 160);
    if (lim.release) out.release = true;
  }
  if (exempt) out.exempt = exempt;
  if (approved) {
    out.approved = true;
    const ts = iso(granted);
    if (ts) out.turnStart = ts;
  }
  if (t.granted && t.ciWait && !approved) out.ciWait = true;
  if (!t.granted && t.parked) out.parked = String(t.parked.why ?? 'its worker is away').slice(0, 160);
  const ks = keep ? iso(typeof keep.since === 'number' ? keep.since * 1000 : since) : undefined;
  if (keep && ks) out.keeps = { since: ks, ...(keep.why ? { why: String(keep.why).slice(0, 160) } : {}), ...(keep.priority ? { priority: String(keep.priority) } : {}) };
  return out;
}

/** w1923: the untimed timing calls the state lists by name, and how far back it looks. */
export const BENCH_STATE_MAX_UNTIMED = 5;
export const UNTIMED_WINDOW_MS = 60 * 60_000;
/** Only the log's tail is read: a line is about 300 bytes, and an hour of refusals is far fewer than this holds. */
const UNTIMED_TAIL_BYTES = 256 * 1024;

/** w10826: cache parsed timing.jsonl tail per file keyed by (size, mtimeMs) so 15s stats ticks skip 256 KB sync reads + JSON.parse when unchanged. */
const untimedFileCache = new Map<string, { size: number; mtimeMs: number; entries: { ts: number; item: UntimedTiming }[] }>();

/**
 * w1923: the timing calls of the last hour made outside an exclusive ticket, newest first: lines of one queue's
 * timing.jsonl (the game repo's scripts/bench/timing_gate.py log and server/timingGuard.ts logTiming) whose outcome is
 * `refused` or `not-timing`.
 */
export function readUntimed(qdir: string, now: number = Date.now()): UntimedTiming[] {
  return readUntimedAll([qdir], now);
}

/** The same over several queues' logs, merged newest first (w5616: the daemon's, and the one an older daemon's workers wrote). */
export function readUntimedAll(qdirs: string[], now: number = Date.now()): UntimedTiming[] {
  const out: { ts: number; item: UntimedTiming }[] = [];
  for (const qdir of qdirs) {
    const f = path.join(qdir, 'timing.jsonl');
    let st: fs.Stats;
    try {
      st = fs.statSync(f);
    } catch {
      untimedFileCache.delete(f);
      continue;
    }
    const cached = untimedFileCache.get(f);
    let entries: { ts: number; item: UntimedTiming }[];
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      entries = cached.entries;
    } else {
      let text = '';
      try {
        const fd = fs.openSync(f, 'r');
        try {
          const n = Math.min(st.size, UNTIMED_TAIL_BYTES);
          const buf = Buffer.alloc(n);
          fs.readSync(fd, buf, 0, n, st.size - n);
          text = buf.toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        untimedFileCache.delete(f);
        continue;
      }
      entries = [];
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue;
        let r: Record<string, unknown>;
        try {
          r = JSON.parse(line);
        } catch {
          continue;
        }
        if (r.outcome !== 'refused' && r.outcome !== 'not-timing') continue;
        const ts = Number(r.ts) * 1000;
        if (!Number.isFinite(ts)) continue;
        entries.push({
          ts,
          item: {
            at: new Date(ts).toISOString().slice(0, 19) + 'Z',
            via: String(r.via ?? '').slice(0, 120),
            outcome: r.outcome,
            ...(r.session ? { session: String(r.session) } : {}),
            ...(r.sandbox ? { sandbox: String(r.sandbox) } : {}),
            ...(Array.isArray(r.markers) && r.markers.length ? { markers: r.markers.slice(0, 4).map(String) } : {}),
            ...(r.why ? { why: String(r.why).slice(0, 160) } : {}),
          },
        });
      }
      if (untimedFileCache.size > 32) untimedFileCache.clear();
      untimedFileCache.set(f, { size: st.size, mtimeMs: st.mtimeMs, entries });
    }
    for (const e of entries) {
      if (now - e.ts <= UNTIMED_WINDOW_MS) out.push(e);
    }
  }
  // Each file is in time order, so one file keeps its order (a stable sort on equal times, then reversed) as before.
  return out.sort((a, b) => a.ts - b.ts).reverse().map((x) => x.item);
}

/** The sandboxes an exclusive turn keeps closed (w1829: its guard's file, machine/benchTurn.ts writeClosedFile). */
function closedEditors(root: string): string[] {
  return Object.keys(readJson(closedFile(root)) ?? {}).sort();
}

/**
 * The bench queue's state under the worker root, or undefined without one. Revoked tickets count for nothing (their
 * holders are stopping); a granted exclusive one makes the mode exclusive, granted shared ones shared, and an old-style
 * lock (no ticket in its owner line, machine/benchLock.ts readBenchLock) exclusive too. `playersClosed`: the game players
 * this machine's exclusive turn asked to quit (machine/benchTurn.ts, which keeps them in memory).
 */
export function readBenchState(root: string | undefined, now: number = Date.now(), alive: (pid: number) => boolean = pidAlive, playersClosed = 0, tickets?: QueueTicket[]): BenchState | undefined {
  if (!root) return undefined;
  const lock = benchLockDir(root);
  const qdir = benchQueueDir(lock);
  const m = marks(qdir);
  const all = tickets ?? queueTickets(lock, alive);
  const live = all.filter((t) => !t.revoked);
  const infos = new Map(live.map((t) => [t.ticket, readJson(path.join(qdir, t.ticket, 'info.json'))]));
  const keys = new Map(live.map((t) => [t.ticket, orderKey(t, infos.get(t.ticket), m)]));
  const sorted = [...live].sort((a, b) => cmp(keys.get(a.ticket)!, keys.get(b.ticket)!));
  // Exclusive holders first: the one that sets the mode leads the list.
  const running = sorted.filter((t) => t.granted).sort((a, b) => (a.mode === b.mode ? 0 : a.mode === 'exclusive' ? -1 : 1));
  // w2410: a parked waiter (its worker away, w1984) waits last and is nobody's turn, as bench_queue.py orders them.
  const parked = (t: QueueTicket) => !t.granted && !!t.parked;
  const waiting = [...sorted.filter((t) => !t.granted && !parked(t)), ...sorted.filter(parked)];
  const next = waiting.findIndex((t) => !parked(t) && t.mode === 'exclusive');
  const waiters = new Set(waiting.map((t) => t.ticket));
  const old = readBenchLock(root, now, alive, all);
  const legacy = old && !/\[t\d{8}\]/.test(old.owner) ? { owner: old.owner, since: old.since } : undefined;
  const mode: BenchState['mode'] = legacy || running.some((t) => t.mode === 'exclusive') ? 'exclusive' : running.length ? 'shared' : 'free';
  const editors = mode === 'exclusive' ? closedEditors(root) : [];
  const players = mode === 'exclusive' ? playersClosed : 0;
  const g = (t: QueueTicket) => glance(t, m, waiters);
  // w5616: timing lines go to the daemon's bench/timing call and into its own queue folder; the legacy tmp/bench.queue
  // file is still read for what an older daemon's workers (the game repo's timing_gate.py, server/timingGuard.ts logTiming) append there.
  const untimed = readUntimedAll([qdir, benchQueueDir(legacyBenchLockDir(root))], now);
  // w1949: every waiter with its place, so the ledger can show a request Blocked on the lock while its worker's ticket waits.
  const inQueue = waiting.slice(0, BENCH_STATE_MAX_WAITERS).map((t, ahead) => ({ ...g(t), ahead }));
  return {
    mode,
    running: running.slice(0, BENCH_STATE_MAX_RUNNING).map(g),
    runningCount: running.length,
    waiting: waiting.length,
    ...(next >= 0 ? { nextExclusive: { ...g(waiting[next]), ahead: next } } : {}),
    ...(inQueue.length ? { waiters: inQueue } : {}),
    ...(legacy ? { legacy } : {}),
    ...(m.singleWorker ? { singleWorker: true } : {}),
    ...(editors.length || players ? { closed: { editors, players } } : {}),
    ...(untimed.length ? { untimed: untimed.slice(0, BENCH_STATE_MAX_UNTIMED), untimedCount: untimed.length } : {}),
  };
}

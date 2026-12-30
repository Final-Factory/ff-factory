// A machine's bench lock (w1600): the lock the game repo's timed runs hold for their whole length
// (scripts/bench/quiet_gate.sh bench_lock, w1438), a directory `<FF_WORKER_ROOT>/daemon/bench.lock` (w5545; before it tmp/bench.lock) with the holder's line in
// `owner`. The daemon reports it with its stats, so the portal keeps a Live view editor from starting beside a timed run
// (docs/live-view.md, "On BEAST first"): a streaming editor in play mode takes the CPU and GPU the run measures.
import fs from 'node:fs';
import path from 'node:path';
import type { BenchLock, BenchPriority, BenchQueueReport, CrashHoldMark, NoTimedRuns, TimedAskMark } from '../shared/types.ts';
import type { ShellBars } from '../shared/workSettings.ts';
import type { TimedAskState } from '../server/timedAsk.ts';
import { pidAlive } from './pids.ts';
import { benchQueueDir, queueTickets, type QueueTicket } from './benchQueue.ts';
import type { PassedMark } from './benchRaise.ts';

/**
 * The bench lock dir; its queue is beside it (benchQueueDir: <root>/daemon/bench.queue). w5545: inside the daemon's own
 * folder, which no worker writes (the write fences' LOCKED_CHILDREN), so every ticket in it is one the daemon's helper took
 * for a caller its token named (machine/benchProxy.ts). The old place, <root>/tmp/bench.lock, is ignored.
 */
export const benchLockDir = (root: string) => path.join(root, 'daemon', 'bench.lock');
/** Before w5545: workers wrote tickets here themselves. Nothing reads it now; a ticket left or forged there counts for nothing. */
export const legacyBenchLockDir = (root: string) => path.join(root, 'tmp', 'bench.lock');

/**
 * An old-style lock (a branch from before w1615, no ticket in its owner line) older than this is a killed run's
 * (quiet_gate.sh BENCH_LOCK_STALE_MIN, 40 minutes): it no longer counts. A queue holder's lock (w1615, "[t00000042]" in
 * its line) counts while its ticket's helper process lives, however old: no age rule.
 */
export const BENCH_LOCK_STALE_MS = 40 * 60_000;

/** Whether a process lives: machine/pids.ts (w7132: one copy, beside the before-boot rule every lock reader needs). */
export { pidAlive };

/** Every live ticket in the queue under `root`, for the file-check thread. */
export const benchTickets = (root: string): QueueTicket[] => queueTickets(benchLockDir(root), pidAlive);

/** The bench lock under the worker root while a run holds it, or undefined (free, stale, or no worker root). */
export function readBenchLock(root: string | undefined, now: number = Date.now(), alive: (pid: number) => boolean = pidAlive, tickets?: QueueTicket[]): BenchLock | undefined {
  if (!root) return undefined;
  const dir = benchLockDir(root);
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch {
    return undefined;
  }
  if (!st.isDirectory()) return undefined;
  let owner = '';
  try {
    owner = fs.readFileSync(path.join(dir, 'owner'), 'utf8').trim().split(/\r?\n/)[0].slice(0, 200);
  } catch {
    // mkdir and the owner line are two steps: the line follows within a moment.
  }
  const ticket = /\[(t\d{8})\]/.exec(owner)?.[1];
  if (ticket) {
    const t = (tickets ?? queueTickets(dir, alive)).find((x) => x.ticket === ticket);
    if (!t?.granted || t.revoked) return undefined; // its holder is gone or revoked: the next waiter clears the dir
    return { owner, since: new Date(t.granted.ts * 1000).toISOString() };
  }
  if (now - st.mtimeMs > BENCH_LOCK_STALE_MS) return undefined;
  return { owner: owner || 'its owner line is not written yet', since: new Date(st.mtimeMs).toISOString() };
}

/**
 * The timed legs in the machine's bench queue (w1628): exclusive tickets whose helper lives and that were not revoked,
 * running or waiting, or undefined when there are none (or no worker root). A waiting one counts as much as a running one:
 * a build started now would run before it, or beside the run it is part of.
 */
export function readBenchQueue(root: string | undefined, alive: (pid: number) => boolean = pidAlive, tickets?: QueueTicket[]): BenchQueueReport | undefined {
  if (!root) return undefined;
  const timed = (tickets ?? queueTickets(benchLockDir(root), alive)).filter((t) => t.mode === 'exclusive' && !t.revoked);
  return timed.length ? { timed: timed.length, ...(timed[0].what ? { first: timed[0].what.slice(0, 120) } : {}) } : undefined;
}

/**
 * Write each worker's request priority where the bench queue reads it (w1628): <root>/daemon/bench.queue/priorities.json (w5545),
 * {at, v, sessions: {<session id>: {priority, requests, exempt?}}, single_worker}, replaced whole (a reader never sees
 * half a file). A ticket whose FF_SESSION_ID is not in it counts as normal. v 2 (w1832) says the exempt marks and
 * single_worker are this daemon's: bench_queue.py then honours a pre-empt ticket only from the session marked release.
 * `no_timed_runs` {why, elsewhere} (w1861): this machine takes no timed runs, so bench_queue.py refuses every exclusive
 * ticket here and names the machines in `elsewhere`. Errors are logged, never thrown: the queue then goes on in its old order.
 */
export function writeBenchPriorities(root: string | undefined, sessions: Record<string, BenchPriority>, at = new Date(), singleWorker?: boolean, noTimedRuns?: NoTimedRuns, timedAsk?: TimedAskMark, passed?: Record<string, PassedMark>, placed?: Record<string, string>, workBars?: ShellBars): string | undefined {
  if (!root) return undefined;
  const dir = benchQueueDir(benchLockDir(root));
  const file = path.join(dir, 'priorities.json');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    // w1832: `v: 2` (the release and nightly marks) only from a portal that sends them, which also sends `singleWorker`:
    // under v 2 the queue honours a pre-empt ticket only from a session marked release, so an older portal's file stays v 1
    const marks = typeof singleWorker === 'boolean' ? { v: 2, single_worker: singleWorker } : {};
    // w1969: `timed_ask` {required, why}: whether workers here ask timed_place before an exclusive timing ticket
    // w1962: `passed`, the daemon's own marks (machine/benchRaise.ts), kept here so a restarted daemon goes on with them
    const kept = passed && Object.keys(passed).length ? { passed } : {};
    // w2413: `placed` {session: sandbox}, where each worker session runs now: bench_queue.py own_sandboxes lets that
    // sandbox's editor ride along with the session's exclusive ticket (a worker placed again elsewhere, a timed_run ticket)
    const where = placed && Object.keys(placed).length ? { placed } : {};
    // w9771: `work_bars` {noBuildWork?, noLoadTests?, noGpuWork?, noPlayers?}: this machine's active work settings and its no-players hold (w11617), enforced by sandboxGuard.
    const bars = workBars && Object.keys(workBars).length ? { work_bars: workBars } : {};
    fs.writeFileSync(tmp, JSON.stringify({ at: at.toISOString(), ...marks, ...(noTimedRuns ? { no_timed_runs: noTimedRuns } : {}), ...(timedAsk ? { timed_ask: timedAsk } : {}), ...kept, ...where, ...bars, sessions }));
    fs.renameSync(tmp, file);
    return file;
  } catch (e) {
    console.warn(`bench priorities: ${(e as Error).message}`);
    return undefined;
  }
}

/** w9771: this machine's active work settings (noBuildWork, noLoadTests, noGpuWork) and no-players hold (w11617) in priorities.json, or undefined. */
export function readWorkBars(root: string | undefined): ShellBars | undefined {
  if (!root) return undefined;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(benchQueueDir(benchLockDir(root)), 'priorities.json'), 'utf8')) as { work_bars?: ShellBars };
    const wb = d.work_bars;
    if (!wb || typeof wb !== 'object') return undefined;
    const out: ShellBars = {};
    if (typeof wb.noBuildWork === 'string' && wb.noBuildWork.trim()) out.noBuildWork = wb.noBuildWork;
    if (typeof wb.noLoadTests === 'string' && wb.noLoadTests.trim()) out.noLoadTests = wb.noLoadTests;
    if (typeof wb.noGpuWork === 'string' && wb.noGpuWork.trim()) out.noGpuWork = wb.noGpuWork;
    if (typeof wb.noPlayers === 'string' && wb.noPlayers.trim()) out.noPlayers = wb.noPlayers;
    return Object.keys(out).length ? out : undefined;
  } catch {
    return undefined;
  }
}

/** w9771: a refused exclusive bench-lock attempt for one worker session, kept in <root>/daemon/bench.queue/refusals.json. */
export interface BenchRefusalMark {
  at: string;
  what?: string;
  reason: string;
}

/** How long a refused exclusive bench-lock mark stays active for a session (6 h; cleared immediately on a granted exclusive ticket). */
export const BENCH_REFUSAL_TTL_MS = 6 * 60 * 60_000;

const refusalsFile = (root: string) => path.join(benchQueueDir(benchLockDir(root)), 'refusals.json');

/**
 * w11866: a `bench_queue.py` give-up because the queued caller/host PID died or was killed before its turn
 * (`gave up: its owner pid <pid> is gone or asked to stop before its turn`). This is not a policy refusal of the
 * machine's exclusive bench lock and must neither be recorded as one nor wedge a resumed session.
 */
export const isOwnerGoneBenchGiveUp = (reason: string): boolean => /^gave up:.*\bowner(?:\s+pid)?\s+\d+\s+is\s+gone\b/i.test(reason.trim());

/** w9771: record that `session`'s exclusive bench-lock request was refused on this machine. */
export function recordBenchRefusal(root: string | undefined, session: string | undefined, rec: BenchRefusalMark, now = Date.now()): void {
  if (!root || !session || isOwnerGoneBenchGiveUp(rec.reason)) return;
  const file = refusalsFile(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let data: Record<string, BenchRefusalMark> = {};
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') data = raw as Record<string, BenchRefusalMark>;
    } catch {
      // fresh file
    }
    for (const [k, v] of Object.entries(data)) {
      const ts = Date.parse(v?.at ?? '');
      if (!Number.isFinite(ts) || now - ts > BENCH_REFUSAL_TTL_MS) delete data[k];
    }
    data[session] = { at: rec.at, ...(rec.what ? { what: rec.what.slice(0, 200) } : {}), reason: rec.reason.slice(0, 400) };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } catch {
    // never crash the daemon on refusal audit write
  }
}

/** w9771: clear a session's refused exclusive bench-lock mark (e.g. once it holds a granted exclusive ticket). */
export function clearBenchRefusal(root: string | undefined, session: string | undefined): void {
  if (!root || !session) return;
  const file = refusalsFile(root);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, BenchRefusalMark>;
    if (!raw || !Object.hasOwn(raw, session)) return;
    delete raw[session];
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(raw));
    fs.renameSync(tmp, file);
  } catch {
    // absent or unreadable
  }
}

/** w9771: this worker session's recent exclusive bench-lock refusal on this machine, or undefined. */
export function readBenchRefusal(root: string | undefined, session: string | undefined, now = Date.now()): BenchRefusalMark | undefined {
  if (!root || !session) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(refusalsFile(root), 'utf8')) as Record<string, BenchRefusalMark>;
    const r = raw?.[session];
    if (!r || typeof r.reason !== 'string' || typeof r.at !== 'string') return undefined;
    if (isOwnerGoneBenchGiveUp(r.reason)) return undefined;
    const ts = Date.parse(r.at);
    if (!Number.isFinite(ts) || now - ts > BENCH_REFUSAL_TTL_MS) return undefined;
    return r;
  } catch {
    return undefined;
  }
}

/**
 * What the guard needs of the ask for one worker session (w1969, server/timedAsk.ts checkTimedAsk): this machine's
 * `timed_ask` mark and the session's verdict and exempt mark in priorities.json, or undefined with no file (it fails open).
 */
export function readTimedAsk(root: string | undefined, session: string | undefined): TimedAskState | undefined {
  if (!root) return undefined;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(benchQueueDir(benchLockDir(root)), 'priorities.json'), 'utf8')) as { timed_ask?: TimedAskMark; sessions?: Record<string, BenchPriority> };
    const s = session ? d.sessions?.[session] : undefined;
    return { ...(d.timed_ask ? { mark: d.timed_ask } : {}), ...(s?.timed ? { verdict: s.timed } : {}), ...(s?.exempt ? { exempt: s.exempt } : {}) };
  } catch {
    return undefined;
  }
}

/** w3740: this worker session's crash hold on this machine in priorities.json (server/crashHolds.ts), or undefined (it fails open). */
export function readCrashHold(root: string | undefined, session: string | undefined): CrashHoldMark | undefined {
  if (!root || !session) return undefined;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(benchQueueDir(benchLockDir(root)), 'priorities.json'), 'utf8')) as { sessions?: Record<string, BenchPriority> };
    const h = d.sessions?.[session]?.crashHold;
    return h && typeof h.at === 'string' && typeof h.why === 'string' && Array.isArray(h.requests) ? h : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The timed run that holds this machine's bench lock now (w1829): the granted, unrevoked exclusive ticket whose helper
 * lives (bench_queue.py timed_hold), with the time its turn ends at the earliest; undefined when none. A turn past its
 * limit still counts while nobody waits (w1832): the queue revokes it at the deadline a waiter sets, and what it quieted
 * comes back then.
 */
export function timedHolder(root: string | undefined, now: number = Date.now(), alive: (pid: number) => boolean = pidAlive, tickets?: QueueTicket[]): (QueueTicket & { until: number; kept?: boolean }) | undefined {
  if (!root) return undefined;
  for (const t of tickets ?? queueTickets(benchLockDir(root), alive)) {
    if (t.mode !== 'exclusive' || !t.granted || t.revoked) continue;
    // w1832 (bench_queue.py timed_hold): a turn past its limit goes on while nobody queues behind it, so it still holds
    // the machine; its end is the deadline a waiter set, else its turn's end (or the 5-minute warning from now, past it)
    // w3186: an approved turn runs from its turn.json start, once the CI jobs drained (until then: from now); w3454: so
    // does every timing whose grant waited out CI jobs
    const turnEnd = (t.turnStart ? t.turnStart * 1000 : t.approved || t.ciWait ? now : t.granted.ts * 1000) + turnMinOf(t) * 60_000;
    const deadline = typeof t.limit?.deadline === 'number' ? t.limit.deadline * 1000 : undefined;
    // w1860: with no deadline and keep.json, only lower-priority work waits: it keeps the lock until it lets go
    const kept = deadline === undefined && !!t.keep;
    return { ...t, until: deadline ?? Math.max(turnEnd, now + BENCH_WARN_LEAD_MIN * 60_000), ...(kept ? { kept } : {}) };
  }
  return undefined;
}

/** The game repo's bench_queue.py WARN_LEAD_MIN and turn_min (w1832): a turn of at most 30 minutes, and a ticket from a
 * copy older than w1832 keeps the bound it was taken under (60 by default). */
export const BENCH_WARN_LEAD_MIN = 5;
/** bench_queue.py APPROVED_MAX_MIN (w3186): the longest turn a person's approval gives. */
export const APPROVED_MAX_MIN = 240;
/** w11514: a turn within its 5-minute warning of its end, or past it (timedHolder never answers less than the warning). */
export const turnNearEnd = (until: number, now: number = Date.now()) => until - now <= (BENCH_WARN_LEAD_MIN + 0.5) * 60_000;
/** w11514: the grant still waits out this machine's CI jobs: the turn's clock has not started. */
export const turnDraining = (t: Pick<QueueTicket, 'approved' | 'turnStart' | 'ciWait'>) => !t.turnStart && !!(t.approved || t.ciWait);
const turnMinOf = (t: QueueTicket) => (t.turnMin ? Math.min(t.turnMin, t.approved ? APPROVED_MAX_MIN : 30) : (t.maxMin ?? 60));

const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16) + 'Z';

/** When a timed hold ends, for people (w1860): "by 10:00Z at the latest", or for a holder that keeps the lock because
 * only lower-priority work waits (timedHolder `kept`), "when it lets go": no time can be promised then. */
export const holdEnds = (until: number, kept?: boolean) => (kept ? 'when it lets go (only lower-priority work waits, so it keeps the lock, w1860)' : `by ${hhmm(until)} at the latest`);

/**
 * w1750 (lothsahn, 2026-10-22, after a worker shot clips with a player on BEAST beside another worker's timed profile:
 * "Why is the game player running if the worker has an exclusive lock on beast?"): while another worker's timed run
 * holds this machine's bench lock, its message for a refused player launch or clip ("bench lock held by <worker>, until
 * <time>"), else undefined. A timed run is a granted, unrevoked exclusive ticket whose helper lives (timedHolder, the
 * game repo's bench_queue.py timed_hold rules), or a live old-style lock. The worker's own
 * (the same session) never counts: its other shell calls belong to its own run.
 */
export function foreignTimedHold(root: string | undefined, session: string | undefined, now: number = Date.now(), alive: (pid: number) => boolean = pidAlive): string | undefined {
  if (!root) return undefined;
  const t = timedHolder(root, now, alive);
  if (t) {
    if (session && t.session === session) return undefined;
    const bits = [(t.requests ?? []).join(','), [t.host, t.sandbox].filter(Boolean).join('/'), t.what ? `"${t.what.slice(0, 120)}"` : ''].filter(Boolean);
    const who = t.session ? `worker ${t.session}` : `pid ${t.pid}`;
    return `bench lock held by ${who}${bits.length ? ` (${bits.join(', ')})` : ''}, ${t.kept ? 'until it lets go (only lower-priority work waits, so it keeps the lock, w1860)' : `until ${hhmm(t.until)} at the latest`} (held since ${hhmm(t.granted!.ts * 1000)})`;
  }
  const old = readBenchLock(root, now, alive);
  if (old && !/\[t\d{8}\]/.test(old.owner)) return `bench lock held by an old-style lock: ${old.owner} (seen since ${hhmm(Date.parse(old.since))}, 40 minutes at most)`;
  return undefined;
}

/**
 * w1923: the granted exclusive ticket this worker session holds on this machine (`bench_queue.py timed`, a `--timed`
 * snippet, `bench_lock --timing`, `run --mode exclusive`), else undefined: a timing measurement runs only inside one
 * (server/timingGuard.ts). A session-less worker holds none.
 */
export function ownTimedHold(root: string | undefined, session: string | undefined, now: number = Date.now(), alive: (pid: number) => boolean = pidAlive): string | undefined {
  if (!root || !session) return undefined;
  const t = timedHolder(root, now, alive);
  return t && t.session === session ? t.ticket : undefined;
}

/** The daemon's passed marks as it last wrote them (w1962, writeBenchPriorities `passed`), or {} (none, or unreadable). */
export function readPassedMarks(root: string | undefined): Record<string, PassedMark> {
  if (!root) return {};
  try {
    const f = JSON.parse(fs.readFileSync(path.join(benchQueueDir(benchLockDir(root)), 'priorities.json'), 'utf8'));
    const p = f?.passed;
    if (!p || typeof p !== 'object') return {};
    return Object.fromEntries(Object.entries(p as Record<string, PassedMark>).filter(([k, v]) => /^t\d{8}$/.test(k) && typeof v?.by === 'string'));
  } catch {
    return {};
  }
}

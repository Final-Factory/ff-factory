/**
 * The event loop's own health (w1377). On 2026-10-15 the portal stopped answering /api/health for 80 minutes: synchronous
 * work held its one thread for tens of seconds at a time, and nothing in the log said so. This watch beats once a second and
 * says when a beat came late: "event loop: blocked for 12.3 s ...", at most once every 10 s, so a stall is in the journal next
 * to what ran around it. /api/health carries the worst lag of the last minute (`loopLagMs`), so a slow portal reads as slow
 * before it reads as dead.
 */

import fs from 'node:fs';

/** How often the watch beats. */
export const LOOP_BEAT_MS = 1000;
/**
 * A beat this much later than due is a stall worth a line in the log: the portal's target is that nothing holds the loop
 * for more than about a second (w2044, CONTRIBUTING.md "Performance"), so a block at the target is seen, not only one twice it.
 */
export const LOOP_STALL_LOG_MS = 1000;
/** w11383: a block at least this long logs process CPU, major faults, context switches, Linux PSI and top disk I/O processes. */
export const LOOP_DIAG_MS = 5000;
/** w11383: how often to refresh the Linux /proc/<pid>/io baseline asynchronously (off the hot 1 s beat). */
const PROC_IO_SAMPLE_MS = 10_000;
/** How often the watch says how the loop did, stall or not: "event loop: worst block 0.2 s in the last 10 min" (w2044). */
export const LOOP_SUMMARY_MS = 10 * 60_000;
/** At most one stall line in this long; the longest one in between is in it. */
const LOG_EVERY_MS = 10_000;
/** The window /api/health's loopLagMs covers. */
const LAG_WINDOW_MS = 60_000;

/**
 * Whether a periodic timer that should have fired `everyMs` after `lastBeat` came late enough that the event loop was
 * blocked meanwhile. A late beat runs before the I/O that queued up during the block (Node runs due timers before it polls
 * sockets), so a heartbeat that judged links by their last pong then would drop every one of them at once, though their
 * pongs sit unread (w1377: all five machines and FFBox's connector "no answer for 45-59 s" in one second, 09:56:09Z).
 */
export function beatWasLate(now: number, lastBeat: number, everyMs: number, slackMs = 10_000): boolean {
  return now - lastBeat > everyMs + slackMs;
}

/**
 * One beat of a link heartbeat (the portal's in server/machines.ts, the daemon's in machine/daemon.ts): 'late' when the beat
 * itself came late (the loop was blocked, so the pong may sit unread: ping and judge on the next beat), 'dead' when nothing
 * has come from the other side for more than `deadMs`, else 'ping'. w4926: the daemon had no late check, so its own stall
 * read as the portal's silence and it dropped a live link (BEAST, 2026-11-20 05:25-07:01Z, eight drops in 96 minutes).
 */
export function linkBeat(now: number, lastBeat: number, lastHeard: number, everyMs: number, deadMs: number): 'ping' | 'late' | 'dead' {
  if (lastBeat && beatWasLate(now, lastBeat, everyMs)) return 'late';
  return now - lastHeard > deadMs ? 'dead' : 'ping';
}

/** w10772: ping rounds a page is not judged while its ping has not left the portal (a minute, at SOCKET_PING_MS). */
const UNSENT_ROUNDS = 4;

/**
 * The heartbeat of the pages' sockets (w10772): each beat drops the ones that did not answer the last ping, and pings the rest.
 * A beat that came late pings and judges nobody, as machines.ts does for its links (w1377): the pongs that came during the
 * block are still unread. On 2026-12-23 five pages were dropped in one second after a 25.9 s freeze, and seven more after them.
 * The slack is small: an answer has everyMs to arrive, and a late round only puts a dead socket's drop off by one beat.
 * A socket goes at its second silent round in a row: at 00:03:52Z on 2026-12-24 a round on time dropped all four open pages at
 * once, after blocks of 4.3 s and 2.9 s in the 15 s before it. One busy interval can lose every answer without the beat being late.
 */
export class PageBeat<C extends object> {
  private alive = new WeakSet<C>();
  /** Silent at the last round that judged. */
  private silent = new WeakSet<C>();
  /** w10772: sockets whose ping has not left the portal, with the rounds it has waited. */
  private unsent = new WeakMap<C, number>();
  private everyMs: number;
  private lastBeat: number;
  private slackMs: number;
  constructor(everyMs: number, lastBeat = Date.now(), slackMs = 1000) {
    this.everyMs = everyMs;
    this.lastBeat = lastBeat;
    this.slackMs = slackMs;
  }

  /** A new socket, or one that answered. */
  heard(c: C) {
    this.alive.add(c);
    this.silent.delete(c);
  }

  /**
   * `spared`: a silent socket not to judge yet (its first state is still on its way). `ping` calls `sent` once the ping is
   * written out: it waits behind the messages being compressed for that page, so on a busy portal every page's ping can be
   * late at once, and a page cannot answer a ping it never got (w10772). Such a page is not judged for UNSENT_ROUNDS rounds;
   * after them it is, so a dead connection whose buffer is full still goes. Answers whether the beat came late.
   */
  beat(sockets: Iterable<C>, on: { ping: (c: C, sent: () => void) => void; drop: (c: C) => void; spared: (c: C) => boolean }, now = Date.now()): boolean {
    const late = beatWasLate(now, this.lastBeat, this.everyMs, this.slackMs);
    this.lastBeat = now;
    for (const c of sockets) {
      const waited = this.unsent.get(c);
      if (waited !== undefined) this.unsent.set(c, waited + 1);
      if (!late && (waited === undefined || waited >= UNSENT_ROUNDS)) {
        if (!this.alive.has(c) && !on.spared(c)) {
          if (this.silent.has(c)) {
            on.drop(c);
            continue;
          }
          this.silent.add(c);
        }
        this.alive.delete(c);
      }
      if (waited === undefined) this.unsent.set(c, 0);
      on.ping(c, () => this.unsent.delete(c));
    }
    return late;
  }

  /** How many of `sockets` still wait for a ping of an earlier round to leave the portal. */
  waiting(sockets: Iterable<C>): number {
    let n = 0;
    for (const c of sockets) if ((this.unsent.get(c) ?? 0) > 0) n++;
    return n;
  }
}

/**
 * What ran on the loop (w5973): the known long callers (the daemon's timers, its link messages) run inside `loopRun`, which
 * times their synchronous part. A stall line then names the labelled run that held the loop longest since the beat before,
 * or the last one that ran, so the next block is traced by measurement instead of by reading the code. Time spent after an
 * `await` inside a labelled run is not counted: it ran later, under no label, and the line says "last ran" for it.
 */
let ranLast: string | undefined;
let ranLongest: { label: string; ms: number } | undefined;

/** Runs `fn` under `label`, timing its synchronous part for the stall line (w5973). Cheap: two clock reads. */
export function loopRun<T>(label: string, fn: () => T, clock: () => number = performance.now.bind(performance)): T {
  const t0 = clock();
  try {
    return fn();
  } finally {
    const ms = clock() - t0;
    ranLast = label;
    if (!ranLongest || ms > ranLongest.ms) ranLongest = { label, ms };
  }
}

/** `fn` wrapped in loopRun, for setInterval and event handlers: `setInterval(loopLabel('pool.tick', () => ...), 30_000)`. */
export function loopLabel<A extends unknown[]>(label: string, fn: (...a: A) => unknown): (...a: A) => void {
  return (...a: A) => void loopRun(label, () => fn(...a));
}

/** What the stall line says ran (and empties the record for the next beat): "; longest labelled run: X 12.1 s" or "; last ran: X". */
export function takeLoopRan(): string {
  const longest = ranLongest;
  ranLongest = undefined;
  if (longest && longest.ms >= 100) return `; longest labelled run: ${longest.label} ${(longest.ms / 1000).toFixed(1)} s`;
  return ranLast ? `; last ran: ${ranLast}` : '';
}

export type PsiMetric = { someUs: number; fullUs?: number };
export type PsiSnapshot = { cpu?: PsiMetric; memory?: PsiMetric; io?: PsiMetric };
export type BlockResourceSnapshot = {
  userCpuUs: number;
  sysCpuUs: number;
  majorFaults: number;
  voluntaryCtx: number;
  involuntaryCtx: number;
  psi?: PsiSnapshot;
};

/** Parse one Linux /proc/pressure/{cpu,memory,io} file's cumulative microsecond totals (`some` and optional `full`). */
export function parsePsi(text: string): PsiMetric | undefined {
  let someUs: number | undefined;
  let fullUs: number | undefined;
  for (const line of text.split('\n')) {
    const m = /^(some|full)\b.*\btotal=(\d+)/.exec(line);
    if (!m) continue;
    const v = Number(m[2]);
    if (!Number.isFinite(v)) continue;
    if (m[1] === 'some') someUs = v;
    else fullUs = v;
  }
  return someUs === undefined ? undefined : fullUs === undefined ? { someUs } : { someUs, fullUs };
}

let psiAvailable: boolean | undefined;

/** Read Linux host PSI cumulative totals (cheap ~100-byte procfs reads); returns undefined on non-Linux or if PSI is off. */
export function readLinuxPsi(readFile?: (p: string) => string): PsiSnapshot | undefined {
  if (!readFile) {
    if (process.platform !== 'linux' || psiAvailable === false) return undefined;
  }
  const read = readFile ?? ((p: string) => fs.readFileSync(p, 'utf8'));
  const out: PsiSnapshot = {};
  let any = false;
  for (const key of ['cpu', 'memory', 'io'] as const) {
    try {
      const m = parsePsi(read(`/proc/pressure/${key}`));
      if (m) {
        out[key] = m;
        any = true;
      }
    } catch {
      // missing or unreadable on this kernel
    }
  }
  if (!readFile && psiAvailable === undefined) psiAvailable = any;
  return any ? out : undefined;
}

/** Cheap per-beat snapshot (one getrusage syscall plus, on Linux, three tiny /proc/pressure reads). */
export function readBlockResources(): BlockResourceSnapshot {
  const u = process.resourceUsage();
  const psi = readLinuxPsi();
  return {
    userCpuUs: u.userCPUTime,
    sysCpuUs: u.systemCPUTime,
    majorFaults: u.majorPageFault,
    voluntaryCtx: u.voluntaryContextSwitches,
    involuntaryCtx: u.involuntaryContextSwitches,
    ...(psi ? { psi } : {}),
  };
}

export type ProcIoEntry = { pid: number; comm: string; readBytes: number; writeBytes: number };
export type ProcIoSnapshot = { at: number; procs: Map<number, ProcIoEntry>; unreadable: number };

/** Parse Linux /proc/<pid>/io storage-layer read_bytes and write_bytes counters. */
export function parseProcIo(text: string): { readBytes: number; writeBytes: number } | undefined {
  let readBytes: number | undefined;
  let writeBytes: number | undefined;
  for (const line of text.split('\n')) {
    const m = /^(read_bytes|write_bytes):\s*(\d+)/.exec(line);
    if (!m) continue;
    const v = Number(m[2]);
    if (!Number.isFinite(v)) continue;
    if (m[1] === 'read_bytes') readBytes = v;
    else writeBytes = v;
  }
  return readBytes === undefined && writeBytes === undefined ? undefined : { readBytes: readBytes ?? 0, writeBytes: writeBytes ?? 0 };
}

/** Synchronous /proc/<pid>/io scan (Linux procfs in RAM); called only after a >= LOOP_DIAG_MS block. */
export function readLinuxProcIoSync(now = Date.now()): ProcIoSnapshot | undefined {
  if (process.platform !== 'linux') return undefined;
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return undefined;
  }
  const procs = new Map<number, ProcIoEntry>();
  let unreadable = 0;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    let ioText: string;
    try {
      ioText = fs.readFileSync(`/proc/${name}/io`, 'utf8');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') unreadable++;
      continue;
    }
    const io = parseProcIo(ioText);
    if (!io) continue;
    let comm = '?';
    try {
      comm = fs.readFileSync(`/proc/${name}/comm`, 'utf8').trim() || '?';
    } catch {
      // process may have exited
    }
    procs.set(pid, { pid, comm, readBytes: io.readBytes, writeBytes: io.writeBytes });
  }
  return { at: now, procs, unreadable };
}

/** Asynchronous /proc/<pid>/io scan for the periodic 10 s baseline (zero sync syscalls on the event loop). */
export async function readLinuxProcIoAsync(now = Date.now()): Promise<ProcIoSnapshot | undefined> {
  if (process.platform !== 'linux') return undefined;
  let entries: string[];
  try {
    entries = await fs.promises.readdir('/proc');
  } catch {
    return undefined;
  }
  const procs = new Map<number, ProcIoEntry>();
  let unreadable = 0;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    let ioText: string;
    try {
      ioText = await fs.promises.readFile(`/proc/${name}/io`, 'utf8');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') unreadable++;
      continue;
    }
    const io = parseProcIo(ioText);
    if (!io) continue;
    let comm = '?';
    try {
      comm = (await fs.promises.readFile(`/proc/${name}/comm`, 'utf8')).trim() || '?';
    } catch {
      // process may have exited
    }
    procs.set(pid, { pid, comm, readBytes: io.readBytes, writeBytes: io.writeBytes });
  }
  return { at: now, procs, unreadable };
}

function formatBytesShort(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

/** Name the processes with the most storage-layer disk reads + writes between two /proc/<pid>/io snapshots (w11383). */
export function formatTopDiskIo(before: ProcIoSnapshot, after: ProcIoSnapshot, max = 3): string {
  const deltas: { pid: number; comm: string; readBytes: number; writeBytes: number; total: number }[] = [];
  for (const a of after.procs.values()) {
    const b = before.procs.get(a.pid);
    const same = b && b.comm === a.comm;
    const readBytes = Math.max(0, a.readBytes - (same ? b.readBytes : 0));
    const writeBytes = Math.max(0, a.writeBytes - (same ? b.writeBytes : 0));
    const total = readBytes + writeBytes;
    if (total > 0) deltas.push({ pid: a.pid, comm: a.comm, readBytes, writeBytes, total });
  }
  deltas.sort((x, y) => y.total - x.total || x.pid - y.pid);
  const dtS = Math.max(0, (after.at - before.at) / 1000).toFixed(1);
  const top = deltas.slice(0, max).map((d) => `${d.comm}(${d.pid}) R ${formatBytesShort(d.readBytes)}/W ${formatBytesShort(d.writeBytes)}`);
  const unreadable = after.unreadable > 0 ? ` (+${after.unreadable} unreadable)` : '';
  return `; disk I/O (${dtS} s): ${top.length ? top.join(', ') : 'none'}${unreadable}`;
}

/** Format the process and host pressure deltas across a long block (>= LOOP_DIAG_MS, w11383). */
export function formatBlockResources(
  lagMs: number,
  before: BlockResourceSnapshot,
  after: BlockResourceSnapshot,
  beforeIo?: ProcIoSnapshot,
  afterIo?: ProcIoSnapshot,
): string {
  const userS = Math.max(0, after.userCpuUs - before.userCpuUs) / 1e6;
  const sysS = Math.max(0, after.sysCpuUs - before.sysCpuUs) / 1e6;
  const majflt = Math.max(0, after.majorFaults - before.majorFaults);
  const vctx = Math.max(0, after.voluntaryCtx - before.voluntaryCtx);
  const ictx = Math.max(0, after.involuntaryCtx - before.involuntaryCtx);
  const psiParts: string[] = [];
  for (const key of ['cpu', 'memory', 'io'] as const) {
    const b = before.psi?.[key];
    const a = after.psi?.[key];
    if (!b || !a) continue;
    const someMs = Math.round(Math.max(0, a.someUs - b.someUs) / 1000);
    const full = b.fullUs !== undefined && a.fullUs !== undefined ? `/full ${Math.round(Math.max(0, a.fullUs - b.fullUs) / 1000)} ms` : '';
    psiParts.push(`${key} some ${someMs} ms${full}`);
  }
  const psi = psiParts.length ? `; PSI ${psiParts.join(', ')}` : '';
  const diskIo = beforeIo && afterIo ? formatTopDiskIo(beforeIo, afterIo) : '';
  return `event loop: resources over ${(lagMs / 1000).toFixed(1)} s block: user ${userS.toFixed(2)} s, sys ${sysS.toFixed(2)} s, majflt ${majflt}, ctx ${vctx} vol/${ictx} invol${psi}${diskIo}`;
}

export class LoopWatch {
  private last: number;
  private timer?: NodeJS.Timeout;
  /** [when, lag ms] of recent late beats, oldest first. */
  private lags: [number, number][] = [];
  private loggedAt = 0;
  private unlogged = 0;
  /** What ran during the longest unlogged block (takeLoopRan), for its line. */
  private unloggedRan = '';
  /** Since the last summary line: when it began, its worst lag and its beats at least LOOP_STALL_LOG_MS late. */
  private summaryFrom: number;
  private summaryWorst = 0;
  private summaryStalls = 0;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** Who stopped answering during a block, for the stall line: "the portal" (default) or "the daemon" (w4926). */
  private readonly who: string;
  /** A beat at least this late gets a stall line (default LOOP_STALL_LOG_MS). */
  private readonly stallLogMs: number;
  /** w11383: cheap per-beat OS resource snapshot, diffed when a block is at least LOOP_DIAG_MS. */
  private readonly sampleResources?: () => BlockResourceSnapshot | undefined;
  private lastResources?: BlockResourceSnapshot;
  /** w11383: per-process disk I/O baseline (async every 10 s on Linux, or injected in tests), diffed on >= LOOP_DIAG_MS blocks. */
  private readonly sampleProcIo?: (() => ProcIoSnapshot | undefined) | null;
  private procIoTimer?: NodeJS.Timeout;
  private procIoInFlight = false;
  private prevProcIo?: ProcIoSnapshot;
  private lastProcIo?: ProcIoSnapshot;

  constructor(
    o: {
      now?: () => number;
      log?: (line: string) => void;
      who?: string;
      stallLogMs?: number;
      sampleResources?: (() => BlockResourceSnapshot | undefined) | null;
      sampleProcIo?: (() => ProcIoSnapshot | undefined) | null;
    } = {},
  ) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((l) => console.warn(l));
    this.who = o.who ?? 'the portal';
    this.stallLogMs = o.stallLogMs ?? LOOP_STALL_LOG_MS;
    this.sampleResources = o.sampleResources === null ? undefined : (o.sampleResources ?? readBlockResources);
    this.sampleProcIo = o.sampleProcIo;
    this.last = this.now();
    this.summaryFrom = this.last;
    this.lastResources = this.sampleResources?.();
    if (typeof this.sampleProcIo === 'function') this.lastProcIo = this.sampleProcIo();
  }

  private refreshProcIo() {
    if (this.procIoInFlight || process.platform !== 'linux') return;
    this.procIoInFlight = true;
    void readLinuxProcIoAsync(this.now())
      .then((snap) => {
        if (!snap) return;
        this.prevProcIo = this.lastProcIo;
        this.lastProcIo = snap;
      })
      .finally(() => {
        this.procIoInFlight = false;
      });
  }

  start() {
    this.last = this.now();
    this.lastResources = this.sampleResources?.();
    this.timer = setInterval(() => this.beat(), LOOP_BEAT_MS);
    this.timer.unref();
    if (this.sampleProcIo === undefined && process.platform === 'linux') {
      this.refreshProcIo();
      this.procIoTimer = setInterval(() => this.refreshProcIo(), PROC_IO_SAMPLE_MS);
      this.procIoTimer.unref();
    }
    return this;
  }

  /**
   * The portal's startup is over (w3855): the time since start() went to loading the data folder and wiring the server, in
   * the module's one synchronous run before it listened, when no client could be connected to be kept waiting. It gets its
   * own line ("startup: ...") instead of reading as a block of a running portal, and the next beat counts from here.
   */
  started() {
    const now = this.now();
    this.log(`startup: ${((now - this.last) / 1000).toFixed(1)} s from the loop watch to listening (w3855)`);
    this.last = now;
    this.lastResources = this.sampleResources?.();
    if (typeof this.sampleProcIo === 'function') this.lastProcIo = this.sampleProcIo();
    else if (this.sampleProcIo === undefined && process.platform === 'linux') this.refreshProcIo();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.procIoTimer) clearInterval(this.procIoTimer);
    this.procIoTimer = undefined;
  }

  /** One beat (the timer's, or a test's). */
  beat() {
    const now = this.now();
    const lag = Math.max(0, now - this.last - LOOP_BEAT_MS);
    this.last = now;
    const prevResources = this.lastResources;
    const curResources = this.sampleResources?.();
    this.lastResources = curResources;
    if (lag >= LOOP_DIAG_MS && prevResources && curResources) {
      let beforeIo: ProcIoSnapshot | undefined;
      let afterIo: ProcIoSnapshot | undefined;
      if (this.sampleProcIo !== null) {
        beforeIo = this.lastProcIo && now - this.lastProcIo.at >= lag ? this.lastProcIo : (this.prevProcIo ?? this.lastProcIo);
        afterIo = typeof this.sampleProcIo === 'function' ? this.sampleProcIo() : readLinuxProcIoSync(now);
        if (afterIo) {
          this.prevProcIo = this.lastProcIo;
          this.lastProcIo = afterIo;
        }
      }
      this.log(formatBlockResources(lag, prevResources, curResources, beforeIo, afterIo));
    }
    if (lag > 0) this.lags.push([now, lag]);
    while (this.lags.length && now - this.lags[0][0] > LAG_WINDOW_MS) this.lags.shift();
    const ran = takeLoopRan();
    if (lag >= this.stallLogMs && lag > this.unlogged) {
      this.unlogged = lag;
      this.unloggedRan = ran;
    }
    this.summaryWorst = Math.max(this.summaryWorst, lag);
    if (lag >= this.stallLogMs) this.summaryStalls++;
    if (now - this.summaryFrom >= LOOP_SUMMARY_MS) {
      const min = Math.round((now - this.summaryFrom) / 60_000);
      this.log(`event loop: worst block ${(this.summaryWorst / 1000).toFixed(1)} s in the last ${min} min; ${this.summaryStalls} of ${(this.stallLogMs / 1000).toFixed(0)} s or more`);
      this.summaryFrom = now;
      this.summaryWorst = 0;
      this.summaryStalls = 0;
    }
    if (!this.unlogged || now - this.loggedAt < LOG_EVERY_MS) return;
    this.loggedAt = now;
    this.log(`event loop: blocked for ${(this.unlogged / 1000).toFixed(1)} s (the longest since the last such line): ${this.who} answered nothing meanwhile${this.unloggedRan}`);
    this.unlogged = 0;
    this.unloggedRan = '';
  }

  /** The worst lag of the last minute, in ms (0: every beat on time). */
  lagMs(): number {
    return this.worstLagSince(this.now() - LAG_WINDOW_MS);
  }

  /** The beats since `since` (within the last minute) that came late: [when, lag ms], oldest first; the stall profiler's blocks. */
  blocksSince(since: number): [number, number][] {
    return this.lags.filter(([at]) => at >= since).map(([at, lag]) => [at, Math.round(lag)]);
  }

  /** The worst lag of the beats since `since` (within the last minute), in ms: the stall profiler's window (stallProfile.ts). */
  worstLagSince(since: number): number {
    let worst = 0;
    for (const [at, lag] of this.lags) if (at >= since && lag > worst) worst = lag;
    return Math.round(worst);
  }
}

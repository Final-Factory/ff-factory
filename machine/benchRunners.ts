// No CI job beside a timed run (w3112, docs/unity-lifecycle.md "The exclusive turn"). On m3 on 2026-11-04 w3108 timed FFU
// under exclusive ticket t00001116 while the Mac's GitHub Actions runners (~/actions-runner, ~/ffu-runner,
// ~/ffw/ffu-runners/ffu-m3-2) ran jobs from 15:35 to 16:09: the 1-minute load average reached 24.1 (median 6.05, about 2
// idle) beside single-threaded timings, and debug ffu-server processes the jobs left (ffu-peers-test) ran on afterwards.
//
// A Runner.Listener is the idle baseline: it only polls GitHub for a job. A running Runner.Worker is a job. So while a timed
// run holds this machine's lock, the daemon pauses every idle runner's listener (SIGSTOP), which then takes no job, and
// continues it (SIGCONT) when the turn ends; a listener with a job is paused once its job ends. A listener running a job is
// never paused: it renews the job's lock with GitHub, and a paused one would lose the job (the game repo's bench_queue.py
// wait_for_ci_quiet makes the timing wait for that job instead). A listener that took a job in the instant it was paused
// is continued at once. A process run from a runner's _work folder that no worker of that runner started is a job's
// leftover: it is ended (SIGTERM, never forced) during the turn. What was paused and ended is kept in
// <root>/daemon/bench.queue/runners.json, so a daemon restarted mid-turn or after it continues its paused listeners, and
// bench_queue.py reports it in the ticket's history. On Windows (w3454) the listener is suspended (NtSuspendProcess, the
// daemon's signal for SIGSTOP and SIGCONT there, as machine/loadRunners.ts does): until then BEAST's five ffu runners
// took new jobs under exclusive ticket t00006095 on 2026-11-07 (jobs 5, 4, 5, 4, 3, 4, 5, 3, 2 while it waited). A
// Windows leftover is not ended: process.kill there is TerminateProcess, a forced end.
//
// No Runner.Worker is not idle (w3195). With a CI queue a listener takes its next job in the second its last one ends:
// it acknowledges the job message, acquires the job and only then starts the worker. On biscuit on 2026-11-06 under w3153's
// exclusive ticket t00003111, ffu-biscuit-3's listener logged "Acknowledging runner request '1a5b1101-…'" at 15:06:11Z,
// was paused before its acquirejob call came back, and logged nothing more until 15:25:27Z, when GitHub answered
// "already acquired": the job (127943935420) had failed at 15:16 with "lost communication with the server". So a
// listener is paused only when its own log (<runner>/_diag/Runner_*.log, written as it goes) says it is idle and has been
// for SETTLE_MS, and is continued at once when that log moved on to a job between the look and the pause.
//
// The log read is the one the running listener writes: the newest Runner_*.log by modification time, not by name. Every
// Runner.Listener run writes its own Runner_<start>.log, a `Runner.Listener --version` too: on biscuit on 2026-11-06 a
// --version run at 16:30:34Z (w3202) left Runner_20261106-163034-utc.log in ~/ffu-runner, newer by name than the live
// listener's Runner_20261106-084734-utc.log. Read by name it said idle, so under w3159's ticket t00003135 the listener was
// paused at 17:08:50Z a second after "Acknowledging runner request 'bd216421-…'", and that job (128031308823) escaped
// being lost only because a newer push cancelled its run at 17:14:16Z. A log read whole with no job or listening line
// is not a listener's (a listener says "Listening for Jobs" when it starts): it holds the listener like an unread one.
import fs from 'node:fs';
import path from 'node:path';
import { isLink, readRegularText } from '../server/fsLink.ts';
import { descendsFrom } from './benchTurn.ts';
import type { Proc } from './unity.ts';

const RUNNER_RE = /^"?(.+?)[\\/]bin[\\/]Runner\.(Listener|Worker)(?:\.exe)?"?(?:\s|$)/i;

const flat = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');

export interface RunnerCensus {
  listeners: { pid: number; root: string; busy: boolean }[];
  /**
   * Every job a runner holds. w7719: `parked` when its job-started hook waits in the game repo's `bench_queue.py ci-park`
   * (w3336): the job runs nothing until no granted exclusive ticket is left, yet its listener holds it (busy, never paused).
   */
  workers: { pid: number; root: string; parked?: boolean }[];
  leftovers: { pid: number; root: string; cmd: string }[];
}

/** w7719: a job's ci-park hook (the game repo's scripts/bench/ci_runner_hook.sh runs `bench_queue.py ci-park`; its _CI_PARK_RE). */
export const CI_PARK_RE = /bench_queue\.py["']?\s+ci-park(?:\s|$)/;

/**
 * w7719: the jobs that run now: a parked one (CI_PARK_RE) runs nothing. On LothDesktop on 2026-12-02 the daemon said
 * "2 CI jobs running" during w7664's exclusive turn (t00001293, 14:35:53-14:38:09Z) while both jobs (143403565994 on
 * ffu-lothdesktop-2, 143409272357 on ffu-lothdesktop-1) sat in their "Set up runner" step, the hook, from 14:18:06 and
 * 14:31:41 until 14:59:4x: the worker blamed CI for its frame-time swing.
 */
export function runningJobs(c: Pick<RunnerCensus, 'workers'>): RunnerCensus['workers'] {
  return c.workers.filter((w) => !w.parked);
}

/** The census with only the running jobs as workers (runningJobs): for what lowers or counts work beside a running job. */
export function runningCensus(c: RunnerCensus): RunnerCensus {
  return { ...c, workers: runningJobs(c) };
}

/**
 * The GitHub Actions runners in a process listing: each listener (busy when a worker runs under it), each worker, and the
 * leftovers: processes run from a runner's _work folder that no worker started. A worker the timed run itself runs under
 * (`own`: the holder's pid, a CI job that took a ticket) counts as no job, and nothing of its own tree is a leftover.
 */
export function runnerCensus(procs: Proc[], own?: number): RunnerCensus {
  const listeners: RunnerCensus['listeners'] = [];
  const workers: RunnerCensus['workers'] = [];
  for (const p of procs) {
    const m = RUNNER_RE.exec(p.cmd);
    if (!m) continue;
    const root = flat(m[1]);
    if (m[2].toLowerCase() === 'listener') listeners.push({ pid: p.pid, root, busy: false });
    else if (!(own && descendsFrom(own, p.pid, procs))) workers.push({ pid: p.pid, root });
  }
  // w7719: a worker with a ci-park hook below it is parked
  const parking = procs.filter((p) => CI_PARK_RE.test(p.cmd));
  for (const w of workers) if (parking.some((p) => descendsFrom(p.pid, w.pid, procs))) w.parked = true;
  for (const l of listeners) l.busy = workers.some((w) => descendsFrom(w.pid, l.pid, procs));
  const roots = [...new Set([...listeners, ...workers].map((r) => r.root))].sort((a, b) => b.length - a.length);
  const leftovers: RunnerCensus['leftovers'] = [];
  for (const p of procs) {
    if (RUNNER_RE.test(p.cmd) || (own && (descendsFrom(p.pid, own, procs) || descendsFrom(own, p.pid, procs)))) continue;
    const cmd = flat(p.cmd).toLowerCase();
    const root = roots.find((r) => cmd.includes(`${r.toLowerCase()}/_work/`));
    if (root && !workers.some((w) => descendsFrom(p.pid, w.pid, procs))) leftovers.push({ pid: p.pid, root, cmd: p.cmd.slice(0, 200) });
  }
  return { listeners, workers, leftovers };
}

/** A listener idle this long after its last job ended has not just been handed the next one (biscuit: within 1 s). */
export const SETTLE_MS = 10_000;
/** Past GitHub's 10-minute job lock a job the listener never started a worker for is gone: it no longer holds one. */
export const STALE_JOB_MS = 12 * 60_000;

const DIAG_LINE = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)Z [A-Z]+ +\w+\] (.*)$/;
const JOB_MARK = /^(Acknowledging runner request '|Job request .* received\.|WRITE LINE: .*: Running job: )/;
const IDLE_MARK = /^(WRITE LINE: .*: Job .* completed with result: |WRITE LINE: .*: Listening for Jobs|Skipping message Job\.)/;

export interface ListenerLog {
  /** The listener's last word on jobs: it has one in hand (acknowledged, received, running), or it is listening. */
  state: 'job' | 'idle' | 'unknown';
  /** When it said so (ms), and the line, to tell a later word from it. */
  at?: number;
  line?: string;
}

/** What the tail of a listener's Runner_*.log says about jobs: the newest job or idle line decides. */
export function listenerLog(tail: string | undefined): ListenerLog {
  if (tail === undefined) return { state: 'unknown' };
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = DIAG_LINE.exec(lines[i].trimEnd());
    if (!m) continue;
    const state = JOB_MARK.test(m[2]) ? 'job' : IDLE_MARK.test(m[2]) ? 'idle' : undefined;
    if (state) return { state, at: Date.parse(`${m[1].replace(' ', 'T')}Z`), line: lines[i].trimEnd() };
  }
  // a 64 KB tail with no job line: it has listened for longer than the tail holds; a whole log with none is not a listener's
  return Buffer.byteLength(tail) >= LOG_TAIL ? { state: 'idle' } : { state: 'unknown' };
}

/** Why a workerless listener may not be paused now, or nothing when it may (it is idle and settled). */
export function holdsJob(log: ListenerLog, now: number): string | void {
  if (log.state === 'unknown') return "its _diag log could not be read or is not a listening runner's, so a job it was just handed cannot be ruled out";
  if (log.at === undefined) return;
  if (log.state === 'job' && now - log.at < STALE_JOB_MS) return `its log says it was handed a job at ${new Date(log.at).toISOString()} and has no worker yet`;
  if (log.state === 'idle' && now - log.at < SETTLE_MS) return 'its last job ended moments ago, when a queued one is handed over';
}

/** How much of a listener's log is read. */
export const LOG_TAIL = 64 * 1024;

/** The last 64 KB of the last-written <root>/_diag/Runner_*.log (the running listener's), or undefined when there is none. */
export function readListenerLog(root: string): string | undefined {
  try {
    const dir = path.join(root, '_diag');
    const logs = fs.readdirSync(dir).filter((f) => /^Runner_.*\.log$/.test(f));
    const mtime = (f: string) => fs.statSync(path.join(dir, f)).mtimeMs;
    const name = logs.map((f) => ({ f, at: mtime(f) })).sort((a, b) => a.at - b.at || a.f.localeCompare(b.f)).at(-1)?.f;
    if (!name) return undefined;
    const fd = fs.openSync(path.join(dir, name), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, LOG_TAIL);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * w3424: an operations runner, one registered for jobs that time nothing (biscuit's ffu-biscuit-world takes only the
 * shared FFU world's deploy, label ffu-world), carries this file in its root. Its listener is never paused for a turn, so
 * a deploy merged during a timed run starts at once instead of after it (run 42394675613 waited 345 s in the game repo's
 * ci-park hook, which skips such a runner too). Everything else a turn does to it stays: a job it runs is a job
 * bench_queue.py waits out before a grant, and a process its jobs leave behind is a leftover.
 */
export const OPS_RUNNER_MARK = 'ff-ops-runner';

export function isOpsRunner(root: string): boolean {
  return fs.existsSync(path.join(root, OPS_RUNNER_MARK));
}

export interface RunnersState {
  /** The turn that paused them. */
  ticket?: string;
  paused: { pid: number; root: string; at: string }[];
  ended: { pid: number; root: string; args: string; at: string }[];
}

/**
 * w6837: the game repo's ci-park job-started hook (scripts/bench/install_ci_runner_hook.sh) runs a SNAPSHOT of
 * bench_queue.py copied into <runner>/bench-hook/ when it was installed, and nothing refreshes it. A copy from before
 * w5545 (game repo f64dd40a91, 2026-11-25) looks for tickets in <root>/tmp/bench.lock, while the daemon keeps them in
 * <root>/daemon/bench.queue: it finds none and parks no job. Measured on BEAST 2026-11-28 (w6841): both runners' copies
 * were from 11-08 and read F:\ffw\tmp\bench.lock, which does not exist. A copy that knows the moved queue names it.
 */
export const HOOK_COPY = path.join('bench-hook', 'bench_queue.py');
/** w8254: none from a bench-hook that is a link or a junction, and the copy only as a regular file (no link, no FIFO). */
export function readHookCopy(root: string): string | undefined {
  if (isLink(path.join(root, 'bench-hook'))) return undefined;
  return readRegularText(path.join(root, HOOK_COPY));
}
/**
 * w7315: the copy only when the runner's .env names a job-started hook. A copy with no .env line parks nothing (an install
 * cut short, or a .env rewritten since), so the bench pause warns about it as it does about no hook.
 */
export function readActiveHook(root: string): string | undefined {
  const text = readHookCopy(root);
  if (text === undefined) return undefined;
  // w8300: .env as a regular file only (no link followed, no FIFO waited on, 1 MiB cap): a job can write the runner's folder
  const env = readRegularText(path.join(root, '.env'));
  return env !== undefined && /^ACTIONS_RUNNER_HOOK_JOB_STARTED=\S/m.test(env) ? text : undefined;
}
export function staleHook(text: string | undefined): boolean {
  if (text === undefined) return false; // no hook installed: nothing to warn about here
  return !/["']daemon["']\s*,\s*["']bench\.queue["']/.test(text) && !/["']benchLock["']/.test(text);
}

export interface BenchRunnersDeps {
  /** The timed run holding this machine's lock (its ticket and owner pid), or undefined. */
  holder(): { ticket: string; ownerPid?: number } | undefined;
  procs(): Promise<Proc[]>;
  /**
   * w6837: an uncached process listing for the check right after a pause. procs() is the daemon's listing cached up to
   * 5 s (machine/sandboxes.ts), so the recheck it feeds can miss a job taken in that instant. w6846: a listener it shows
   * busy is continued like one the cached recheck finds busy.
   */
  freshProcs?(): Promise<Proc[]>;
  /** w6837: the runner's ci-park hook copy of bench_queue.py (<root>/bench-hook/bench_queue.py), undefined when absent. */
  hook?(root: string): string | undefined | Promise<string | undefined>;
  /** Send a signal (on Windows SIGSTOP and SIGCONT suspend and resume); answers why it could not be sent, nothing when sent. */
  signal(pid: number, sig: 'SIGSTOP' | 'SIGCONT' | 'SIGTERM'): string | void | Promise<string | void>;
  /** The tail of a runner's listener log (readListenerLog), undefined when it cannot be read. */
  diag(root: string): string | undefined;
  /** Whether a runner root is an operations runner (isOpsRunner, w3424): never paused. */
  opsRunner?(root: string): boolean;
  /** w6853: whether this instance owns the runner (machine/runnerOwner.ts; true for every runner under daemon.json runnerOwnership "warn"): another instance's is neither paused nor its leftovers ended. */
  owns?(root: string): boolean;
  /** Listener pids the load gate or a person's hold suspended (machine/loadRunners.ts, w5916): left to it, never continued here. */
  othersPaused?(): Set<number>;
  /** w11667: at the turn's end, whether the load gate keeps this paused listener suspended (a hold, a pause, the ci_runners setting): it is its own then. */
  takeOver?(pid: number, root: string): boolean;
  /**
   * w9960: mark the ticket a CI job started in (writeCiStarted): the game repo's `bench_queue.py timed` reads the mark and
   * warns its holder to drop the samples timed since. Answers why it could not be written, nothing when written.
   */
  flag?(ticket: string, mark: CiStartedMark): string | void;
  read(): RunnersState | undefined;
  write(s: RunnersState): void;
  log(text: string): void;
  now(): number;
  platform: NodeJS.Platform;
}

/**
 * w3698: the looks in a row that must find no holder before the paused listeners are continued. One look can miss a
 * ticket that still holds (its info.json or granted file read while bench_queue.py rewrites it, a helper pid check that
 * failed once), and continuing on that one look let a held turn's listeners take CI jobs (m3, 2026-11-08, t00001186).
 */
export const RELEASE_LOOKS = 3;
/** A step that has not come back in this long (a process listing that hung) no longer blocks the next look. */
export const STUCK_STEP_MS = 2 * 60_000;

export class BenchRunners {
  private readonly d: BenchRunnersDeps;
  private st: RunnersState;
  private ticking = false;
  private tickStarted = 0;
  /** Looks in a row that found no holder while something stays paused (RELEASE_LOOKS). */
  private freeLooks = 0;
  /** Listeners already said to be held this turn, and why (one line per reason, not one every 5 s). */
  private heldSaid = new Map<number, string>();
  /** w6837: runner roots whose stale hook copy was warned about this ticket. */
  private hookSaid = new Set<string>();
  /** w7719: the running and parked jobs last said for this ticket. */
  private jobsSaid = '';
  /**
   * w9960: the jobs running at this ticket's first look (a job running at the grant is one the grant waits out:
   * bench_queue.py wait_for_ci_quiet), and the ones already marked as started in it. A job not in the first set that runs
   * later started inside the turn: a parked one the hook let go, or a new one no hook parked.
   */
  private runningAtGrant: Set<number> | undefined;
  private startedSaid = new Set<number>();
  /** w9960: the jobs seen parked this ticket, to say a job the hook let go from one that no hook parked. */
  private parkedSeen = new Set<number>();

  constructor(d: BenchRunnersDeps) {
    this.d = d;
    const s = d.read();
    this.st = { ticket: s?.ticket, paused: Array.isArray(s?.paused) ? s.paused : [], ended: Array.isArray(s?.ended) ? s.ended : [] };
  }

  /** The listeners paused now, for the machine view and tests. */
  paused(): RunnersState['paused'] {
    return this.st.paused;
  }

  async tick(): Promise<void> {
    // w3698: one listing that never came back would otherwise stop every later look, the turn's pauses with it
    if (this.ticking && this.d.now() - this.tickStarted < STUCK_STEP_MS) return;
    this.ticking = true;
    this.tickStarted = this.d.now();
    try {
      await this.step();
    } catch (e) {
      this.d.log(`bench runners: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  private save() {
    this.d.write(this.st);
  }

  /** Say once a ticket that a runner has no ci-park hook, or one too old to park a job (warn-only). */
  private async warnHook(root: string, ticket: string): Promise<void> {
    let text: string | undefined;
    try {
      text = await this.d.hook?.(root);
    } catch {
      return;
    }
    if (text === undefined) {
      // w6840 (LothDesktop, 2026-11-29): a runner busy when the ticket opened is never paused; with no hook it took
      // the next queued job 1 s after its own ended, inside the hold. Only the hook parks a job that starts then.
      this.d.log(`bench runners: warn: runner ${root} has no ci-park hook (${HOOK_COPY} and ACTIONS_RUNNER_HOOK_JOB_STARTED in its .env): a job it takes during ${ticket} (one starting as a busy runner's job ends) is not parked: the daemon's ci hook install gives it one under daemon.json ciHookInstall enforce (w7315), else install it with the game repo's scripts/bench/install_ci_runner_hook.sh (w6837)`);
    } else if (staleHook(text)) {
      this.d.log(`bench runners: warn: runner ${root}'s ci-park hook copy (${HOOK_COPY}) predates the moved bench queue (w5545) and parks no job during ${ticket}: reinstall it with the game repo's scripts/bench/install_ci_runner_hook.sh (w6837)`);
    }
  }

  private async step() {
    const h = this.d.holder();
    if (!h) {
      if (!this.st.paused.length && !this.st.ticket) return; // no turn, nothing paused: no listing taken
      // w3698: a held ticket missed by one look is not a released one; continue only once several looks agree
      if (++this.freeLooks < RELEASE_LOOKS) return;
      const procs = await this.d.procs();
      const listening = new Set(runnerCensus(procs).listeners.map((l) => `${l.pid} ${l.root}`));
      for (const p of this.st.paused) {
        // the pid may be another program's after a reboot: only a listener of that runner is continued
        if (!listening.has(`${p.pid} ${p.root}`)) continue;
        if (this.d.takeOver?.(p.pid, p.root)) {
          this.d.log(`bench runners: ${this.st.ticket ?? 'the turn'} ended: runner ${p.root} (listener pid ${p.pid}) stays suspended: a hold, a pause or the ci_runners setting keeps it off (w11667)`);
          continue;
        }
        const err = await this.d.signal(p.pid, 'SIGCONT');
        this.d.log(`bench runners: ${this.st.ticket ?? 'the turn'} ended: runner ${p.root} (listener pid ${p.pid}) ${err ? `could not be continued: ${err}` : 'continued: it takes CI jobs again'}`);
      }
      this.st = { paused: [], ended: [] };
      this.heldSaid.clear();
      this.jobsSaid = '';
      this.runningAtGrant = undefined;
      this.startedSaid.clear();
      this.parkedSeen.clear();
      this.save();
      return;
    }
    this.freeLooks = 0;
    let changed = false;
    if (this.st.ticket !== h.ticket) {
      this.d.log(`bench runners: ${h.ticket} granted: pausing this machine's idle CI runners and ending CI leftovers until it ends (w3112)`);
      this.st = { ticket: h.ticket, paused: this.st.paused, ended: [] };
      this.hookSaid.clear();
      this.jobsSaid = '';
      this.runningAtGrant = undefined;
      this.startedSaid.clear();
      this.parkedSeen.clear();
      changed = true;
    }
    let procs = await this.d.procs();
    let c = runnerCensus(procs, h.ownerPid);
    // w7719: what CI holds here during the turn, one line each time it changes, a running job and a parked one apart (a
    // count of both read "2 CI jobs running" while both waited in the hook)
    const run = runningJobs(c);
    const park = c.workers.filter((w) => w.parked);
    const jobs = `${run.map((w) => w.pid).join(',')}|${park.map((w) => w.pid).join(',')}`;
    if (jobs !== this.jobsSaid) {
      this.jobsSaid = jobs;
      const names = (ws: RunnerCensus['workers']) => ws.map((w) => `${w.root.split('/').pop()} worker ${w.pid}`).join(', ');
      this.d.log(
        `bench runners: ${h.ticket}: CI jobs here: ${run.length} running${run.length ? ` (${names(run)})` : ''}, ${park.length} parked by the ci-park hook${park.length ? ` (${names(park)}): a parked job runs nothing until no granted exclusive ticket is left` : ''} (w7719)`,
      );
    }
    // w9960: on biscuit on 2026-12-19 a job parked during w9902's turns ran from 11:37:31Z inside t00000641 and from
    // 14:23:35Z inside t00000647: the hook's 45-minute bound (bench_queue.py CI_PARK_MAX_S) counted from its first park,
    // behind the tickets before, and let it go mid-turn ("the bound reached, going on after 2700 s"). Whatever lets a job
    // start inside a turn, the turn's ticket is marked so its timed holder can drop the samples taken since.
    if (!this.runningAtGrant) this.runningAtGrant = new Set(run.map((w) => w.pid));
    for (const w of run) {
      if (this.runningAtGrant.has(w.pid) || this.startedSaid.has(w.pid)) continue;
      this.startedSaid.add(w.pid);
      const wasParked = this.parkedSeen.has(w.pid);
      const runner = w.root.split('/').pop() ?? w.root;
      const at = new Date(this.d.now()).toISOString();
      const err = this.d.flag ? this.d.flag(h.ticket, { at, runner, pid: w.pid, parked: wasParked }) : 'nothing writes marks here';
      this.d.log(
        `bench runners: warn: ${h.ticket}: a CI job started inside the turn (${runner} worker ${w.pid}, ${wasParked ? 'parked by the ci-park hook until now' : 'not parked by any hook'}) at ${at}: timings taken since are disturbed; ${err ? `the ticket could not be marked: ${err}` : "the ticket is marked (ci-started), so its holder's bench_queue.py timed warns"} (w9960)`,
      );
    }
    for (const w of park) this.parkedSeen.add(w.pid);
    if (this.d.hook) {
      for (const l of c.listeners) {
        if (this.hookSaid.has(l.root) || this.d.opsRunner?.(l.root)) continue;
        this.hookSaid.add(l.root);
        // w10397: not waited for: the read held LothDesktop's daemon for 18.2 s, and the pauses below go by the listing read above
        void this.warnHook(l.root, h.ticket);
      }
    }
    const live = new Set(c.listeners.map((l) => l.pid));
    const kept = this.st.paused.filter((p) => live.has(p.pid));
    if (kept.length !== this.st.paused.length) changed = true;
    this.st.paused = kept;
    const pausedPids = new Set(kept.map((p) => p.pid));
    const now = new Date(this.d.now()).toISOString();
    const stopped: (RunnerCensus['listeners'][number] & { log: ListenerLog })[] = [];
    for (const l of c.listeners) {
      if (pausedPids.has(l.pid) || l.busy || this.d.othersPaused?.().has(l.pid) || !(this.d.owns?.(l.root) ?? true)) continue;
      if (this.d.opsRunner?.(l.root)) {
        const why = `an operations runner (${OPS_RUNNER_MARK}, w3424): its jobs time nothing, so it takes them during the turn`;
        if (this.heldSaid.get(l.pid) !== why) this.d.log(`bench runners: runner ${l.root} (listener pid ${l.pid}) not paused: ${why}`);
        this.heldSaid.set(l.pid, why);
        continue;
      }
      // w3195: no worker yet is not idle: a listener handed its next job starts the worker only once it has acquired it
      const log = listenerLog(this.d.diag(l.root));
      const why = holdsJob(log, this.d.now());
      if (why) {
        if (this.heldSaid.get(l.pid) !== why) this.d.log(`bench runners: runner ${l.root} (listener pid ${l.pid}) not paused yet: ${why}`);
        this.heldSaid.set(l.pid, why);
        continue;
      }
      this.heldSaid.delete(l.pid);
      const err = await this.d.signal(l.pid, 'SIGSTOP');
      if (err) {
        this.d.log(`bench runners: runner ${l.root} (listener pid ${l.pid}) could not be paused: ${err}`);
        continue;
      }
      stopped.push({ ...l, log });
    }
    if (stopped.length) {
      // A listener that took a job in the instant it was paused would hold that job's lock unrenewed: continue it.
      procs = await this.d.procs();
      c = runnerCensus(procs, h.ownerPid);
      const left: typeof stopped = [];
      for (const l of stopped) {
        // a stopped listener writes no more: a job line its log gained since the look was written before the pause. w3698:
        // only a line written since the look counts; a job line older than STALE_JOB_MS that holdsJob let through is the
        // same line read again, and continuing on it paused and continued that listener every look (it took jobs).
        const after = listenerLog(this.d.diag(l.root));
        const handed = after.line !== l.log.line || after.state !== l.log.state;
        if (c.listeners.find((x) => x.pid === l.pid)?.busy || handed) {
          await this.d.signal(l.pid, 'SIGCONT');
          this.d.log(`bench runners: runner ${l.root} (listener pid ${l.pid}) took a job as it was paused: continued; paused once the job ends`);
          continue;
        }
        this.st.paused.push({ pid: l.pid, root: l.root, at: now });
        this.d.log(`bench runners: runner ${l.root} (listener pid ${l.pid}) paused for ${h.ticket}: it takes no CI job until the turn ends`);
        changed = true;
        left.push(l);
      }
      // w6837: procs() is cached up to 5 s, so the check above can miss a job taken as the pause landed. An uncached
      // listing is read only now, after every continue above (w6845: awaiting it first kept a listener that took a job
      // suspended for the listing, up to 60 s on a slow WMI). w6846: a listener it shows busy is treated as busy above:
      // continued (a suspended listener holds its job's lock unrenewed), and paused once that job ends. Continuing is the
      // safe direction: the worst a wrong "busy" costs is one more job inside the hold; a wrong pause strands a job.
      if (left.length && this.d.freshProcs) {
        try {
          const fresh = runnerCensus(await this.d.freshProcs(), h.ownerPid);
          for (const l of left) {
            if (!fresh.listeners.find((x) => x.pid === l.pid)?.busy) continue;
            const err = await this.d.signal(l.pid, 'SIGCONT');
            if (err) {
              // kept on the paused list: the release continues it, as it would any paused listener
              this.d.log(`bench runners: runner ${l.root} (listener pid ${l.pid}) took a job as it was paused (a fresh listing shows it) but could not be continued: ${err}`);
              continue;
            }
            this.st.paused = this.st.paused.filter((p) => p.pid !== l.pid);
            changed = true;
            this.d.log(`bench runners: runner ${l.root} (listener pid ${l.pid}) took a job as it was paused (a fresh listing shows it): continued; paused once the job ends`);
          }
        } catch (e) {
          this.d.log(`bench runners: warn: the fresh listing for the check after a pause failed (w6837): ${(e as Error).message ?? e}`);
        }
      }
    }
    const busy = new Set(c.workers.map((w) => w.root));
    for (const x of this.d.platform === 'win32' ? [] : c.leftovers) {
      if (busy.has(x.root) || this.st.ended.some((e) => e.pid === x.pid) || !(this.d.owns?.(x.root) ?? true)) continue;
      const err = await this.d.signal(x.pid, 'SIGTERM');
      this.d.log(`bench runners: CI leftover pid ${x.pid} of ${x.root} (${x.cmd.slice(0, 120)}): ${err ? `could not be ended: ${err}` : 'sent SIGTERM'}`);
      if (!err) {
        this.st.ended.push({ pid: x.pid, root: x.root, args: x.cmd, at: now });
        changed = true;
      }
    }
    if (changed) this.save();
  }
}

/** w9960: one CI job that started inside an exclusive turn: a line of the ticket's ci-started file. */
export interface CiStartedMark {
  at: string;
  runner: string;
  pid: number;
  /** It waited in the ci-park hook before (the hook let it go), else no hook parked it. */
  parked: boolean;
}

/** w9960: the mark's file in a ticket's folder (bench_queue.py CI_STARTED_FILE): one JSON line per job. */
export const CI_STARTED_FILE = 'ci-started';

/**
 * w9960: appends a mark to <root>/daemon/bench.queue/<ticket>/ci-started. Only into a ticket folder that exists (a ticket
 * let go in the meantime is not made again) and is no link; answers why it was not written.
 */
export function writeCiStarted(root: string, ticket: string, mark: CiStartedMark): string | void {
  if (!/^t\d{8}$/.test(ticket)) return `not a ticket name: ${ticket}`;
  const dir = path.join(root, 'daemon', 'bench.queue', ticket);
  try {
    if (isLink(dir) || !fs.statSync(dir).isDirectory()) return `${dir} is not a ticket folder`;
    fs.appendFileSync(path.join(dir, CI_STARTED_FILE), `${JSON.stringify(mark)}\n`);
  } catch (e) {
    return (e as Error).message;
  }
}

/** <root>/daemon/bench.queue/runners.json (w5545): what the turn paused and ended (bench_queue.py RUNNERS_FILE reads it). */
export const runnersFile = (root: string) => path.join(root, 'daemon', 'bench.queue', 'runners.json');

export function readRunnersFile(root: string): RunnersState | undefined {
  try {
    return JSON.parse(fs.readFileSync(runnersFile(root), 'utf8')) as RunnersState;
  } catch {
    return undefined;
  }
}

/** Written whole (a reader never sees half a file); errors are logged, never thrown. */
export function writeRunnersFile(root: string, s: RunnersState, log: (t: string) => void = () => undefined) {
  const file = runnersFile(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s));
    fs.renameSync(tmp, file);
  } catch (e) {
    log(`bench runners: could not write ${file}: ${(e as Error).message}`);
  }
}

/** process.kill, answering why a signal could not be sent. */
export function sendSignal(pid: number, sig: NodeJS.Signals): string | void {
  try {
    process.kill(pid, sig);
  } catch (e) {
    return (e as Error).message;
  }
}

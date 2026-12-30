// w5545: bench tickets taken through the daemon's calls (machine/daemonRpc.ts), keyed to the calling session. The queue
// lives in the daemon's own folder (machine/benchLock.ts benchLockDir), which workers cannot write, so a worker's ticket
// is the daemon's `bench_queue.py hold` helper, started with the caller's session and sandbox from its token: the
// ticket's info.json, and with it its priority (priorities.json, keyed by session), say who really asked. The rules are
// the queue script's as before (the newest copy here, benchQueue.ts newestBenchQueueScript), and so is every exclusive
// turn: the helper numbers, waits, grants, revokes and releases exactly as the in-process hold did.
//
// A handle is one helper. Its record (<dir>/<handle>.json: session, sandbox, helper pid) and its status file live in the
// daemon's folder too, so a handle outlives a daemon restart (the helper is detached; the Linux unit's KillMode=process
// leaves it running) and only its own session may read, register under or release it.
//
// w10523: a helper can still die while its job runs on (LothDesktop, 2026-12-23: Stop-FFDaemon ended six of them with the
// daemon that had started them, and an exclusive ticket was granted beside a batch Unity whose ticket was one). A ticket is
// therefore taken with `hold --keep`: the queue itself keeps a granted ticket while the process it follows runs (pid and
// start), so nothing can be granted in the gap, daemon or no daemon. restore() then puts a new helper on the same ticket
// (`hold --resume`): at the daemon's start, when a helper of its own exits, and when its job asks for its state.
import { startCheck } from '../server/startChecks.ts';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { benchQueueDir, newestBenchQueueScript, pythonExe, queueTickets, refreshTrustedBenchAsync, supportsKeep, supportsPlace, trustedBenchRun, trustedBenchScript, type BenchMode, type HelperLoss, type TrustedBench } from './benchQueue.ts';
import { clearBenchRefusal, isOwnerGoneBenchGiveUp, recordBenchRefusal } from './benchLock.ts';
import { RpcRefused, type Caller, type RpcHandler } from './daemonRpc.ts';

const HANDLE = /^h[0-9a-f]{16}$/;
/** A finished handle's files go this long after its helper ended (the client has read its last line by then). */
export const DONE_KEEP_MS = 30 * 60_000;
/** w10523: the wait before another try to put a helper on a kept ticket, doubled at each one up to the second number. */
export const RESTORE_RETRY_MS = [5_000, 10 * 60_000] as const;
/**
 * w100208: a taken ticket whose caller has not asked for its state for this long has no owner that knows of it: the caller's
 * bench/take timed out before the answer came. Every client asks at once, then every second or faster.
 */
export const UNASKED_MS = 60_000;
/** w11787: before such a ticket goes, asks that waited while the daemon's loop was held get this long to be heard. */
export const UNASKED_GRACE_MS = 10_000;
/** w11787: looks (restoreAll) are a minute apart; a longer gap than this means the computer slept or the loop stood still. */
export const LOOK_GAP_MS = 90_000;
/** bench_queue.py EXIT_NO_RESUME: the queue has nothing to hold again (revoked, asked back, its owner ended). */
const EXIT_NO_RESUME = 80;
/** A helper starts within this long of its record's `pidAt`; a process that started later has a reused pid. */
const PID_START_SLACK_MS = 30_000;

export interface BenchHandleRecord {
  handle: string;
  session: string;
  sandbox?: string;
  pid?: number;
  ownerPid: number;
  ownerKind: 'script' | 'service';
  mode: BenchMode;
  what: string;
  createdAt: string;
  /** When `pid` was started (w10523). */
  pidAt?: string;
  /** w10523: taken with --keep; the `hold` arguments, for restore(). */
  keep?: { args: string[]; tries: number; triedAt?: number; /** the lost helper's status line, until a new one writes its own */ was?: string };
  loss?: HelperLoss;
}

export interface BenchProxyDeps {
  /** Where records and status files go: inside the daemon's folder. */
  dir: string;
  /** The bench lock dir (benchLockDir(root)), or undefined when this machine keeps no queue. */
  lock: () => string | undefined;
  root?: string;
  /** A sandbox's checkout, for the queue script's newest copy and the ticket's cwd. */
  sandboxPath: (id: string) => string | undefined;
  alive: (pid: number) => boolean;
  /** The FF_SESSION_ID a process runs under (machine/leftovers.ts readEnvs), or undefined when it cannot be read. */
  sessionOf: (pid: number) => Promise<string | undefined>;
  /** w10523: when processes started (machine/processStart.ts), to tell a helper from a process that got its pid. */
  startedAt?: (pids: number[]) => Promise<Map<number, number>>;
  now?: () => number;
  /** Tests: UNASKED_GRACE_MS. */
  unaskedGraceMs?: number;
  log?: (line: string) => void;
  /** w5572: run the game repo's master copy the daemon fetched, never a sandbox's (the daemon passes it; tests may not). */
  trusted?: TrustedBench;
  /** Tests: start the helper. */
  spawnHelper?: (python: string, args: string[], o: { cwd?: string; env: NodeJS.ProcessEnv }) => { pid?: number; onExit(cb: (code: number | null) => void): void };
}

export type ProxyState = { kind: 'waiting' | 'granted' | 'failed'; line: string; ticket?: string; warn?: string; exit?: number; loss?: HelperLoss };

/** w5616: timing.jsonl rotates to timing.1.jsonl above this size; a line keeps at most this many markers. */
const TIMING_LOG_MAX = 2 * 1024 * 1024;
const TIMING_MARKERS_MAX = 6;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

export class BenchProxy {
  private readonly d: BenchProxyDeps;
  /** Helpers whose pid another process has now ("<handle> <pid>", w10523). */
  private readonly reused = new Set<string>();
  private readonly restoring = new Set<string>();
  /** Handles whose caller has asked about them since this daemon started (w100208); true once the marker is gone too. */
  private readonly asked = new Map<string, boolean>();
  /** Handles let go unasked: a late ask hears so, never "granted" (w11787). */
  private readonly dropped = new Set<string>();
  /** Callers could ask without a break since then: this daemon's start, or the end of its last sleep or stall (w11787). */
  private since: number;
  private lastLook: number;
  constructor(d: BenchProxyDeps) {
    this.d = d;
    this.since = this.lastLook = this.now();
  }

  private rec = (h: string) => path.join(this.d.dir, `${h}.json`);
  private status = (h: string) => path.join(this.d.dir, h);
  /** There from bench/take until its caller's first ask (w100208). Its own file: restore() rewrites the record. */
  private unasked = (h: string) => path.join(this.d.dir, `${h}.unasked`);

  private read(h: string): BenchHandleRecord | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.rec(h), 'utf8')) as BenchHandleRecord;
    } catch {
      return undefined;
    }
  }

  /** w6595: read() off the loop, for bench/state and register (bench/state is asked every few seconds per ticket). */
  private async readAsync(h: string): Promise<BenchHandleRecord | undefined> {
    try {
      return JSON.parse(await fs.promises.readFile(this.rec(h), 'utf8')) as BenchHandleRecord;
    } catch {
      return undefined;
    }
  }

  /** The caller's own handle, or a refusal. */
  private own(c: Caller, b: Record<string, unknown>): BenchHandleRecord {
    const h = str(b.handle, 40);
    if (!HANDLE.test(h)) throw new RpcRefused(`not a bench handle: "${h}"`);
    return this.ownOf(c, h, this.read(h));
  }

  /** own() with the record read off the loop (w6595). */
  private async ownAsync(c: Caller, b: Record<string, unknown>): Promise<BenchHandleRecord> {
    const h = str(b.handle, 40);
    if (!HANDLE.test(h)) throw new RpcRefused(`not a bench handle: "${h}"`);
    return this.ownOf(c, h, await this.readAsync(h));
  }

  private ownOf(c: Caller, h: string, r: BenchHandleRecord | undefined): BenchHandleRecord {
    if (!r) throw new RpcRefused(`no bench handle ${h} here (released, or from before a cleanup)`, 404);
    if (r.session !== c.session) throw new RpcRefused(`bench handle ${h} is another session's`, 403);
    return r;
  }

  /** The queue script to run for a session's ticket, and the environment and folder it runs in. */
  private async script(c: Caller): Promise<{ script: string; python: string; pre: string[]; cwd?: string; env: NodeJS.ProcessEnv }> {
    const cwd = c.sandbox ? this.d.sandboxPath(c.sandbox) : undefined;
    // The ticket says who asked from the token alone. The daemon's own token and secrets stay out of the helper.
    const { FF_DAEMON_TOKEN: _t, FF_DAEMON_RPC: _r, FF_BENCH_TICKET: _h, ...base } = process.env;
    const askEnv: NodeJS.ProcessEnv = { ...base, FF_SESSION_ID: c.session, FF_SANDBOX_ID: c.sandbox ?? '', FF_BENCH_SESSION: '', ...(cwd ? { FF_SANDBOX_PATH: cwd } : {}) };
    // w5973: an old copy is fetched first without holding the daemon's loop; then trustedBenchRun finds it fresh.
    const fetchFailed = this.d.trusted ? await refreshTrustedBenchAsync(this.d.trusted, this.d.root) : undefined;
    // With no copy at all, what the fetch said is the refusal (not "fetching": it has just failed).
    if (fetchFailed && this.d.trusted && !fs.existsSync(trustedBenchScript(this.d.trusted.appDir))) throw new RpcRefused(`no trusted bench_queue.py in the daemon's folder (w5572): ${fetchFailed}`);
    const tr = this.d.trusted ? trustedBenchRun(this.d.trusted, this.d.root, askEnv) : undefined;
    if (tr && 'why' in tr) throw new RpcRefused(tr.why);
    const script = tr ? tr.script : newestBenchQueueScript([cwd], this.d.root);
    if (!script) throw new RpcRefused('no scripts/bench/bench_queue.py in any sandbox here');
    return tr ? { script, python: tr.python, pre: tr.pythonArgs ?? [], cwd: tr.cwd, env: tr.env } : { script, python: pythonExe(askEnv), pre: [], cwd, env: askEnv };
  }

  /** Take a ticket for the caller: the daemon's helper holds it, following `ownerPid` (the caller's process). */
  async take(c: Caller, b: Record<string, unknown>, signal?: AbortSignal): Promise<{ handle: string; ownerKind: 'script' | 'service' }> {
    const mode = b.mode === 'exclusive' ? 'exclusive' : b.mode === 'shared' ? 'shared' : undefined;
    if (!mode) throw new RpcRefused('mode: "shared" or "exclusive"');
    const ownerPid = Number(b.ownerPid);
    if (!Number.isInteger(ownerPid) || ownerPid <= 0) throw new RpcRefused('ownerPid: the process the ticket follows, a positive integer');
    // w6744: Git Bash's bench_lock (quiet_gate.sh) sends its MSYS pid as ownerPid, which no Windows process has, and its
    // Windows pid as ownerWinpid, which the helper follows (bench_queue.py: `owner = args.owner_winpid or args.owner_pid`):
    // either one running is the owner running.
    const ownerWinpid = Number(b.ownerWinpid);
    const winpidGiven = Number.isInteger(ownerWinpid) && ownerWinpid > 0;
    if (!this.d.alive(ownerPid) && !(winpidGiven && this.d.alive(ownerWinpid))) throw new RpcRefused(`ownerPid ${ownerPid}${winpidGiven ? ` (ownerWinpid ${ownerWinpid})` : ''} is not running`);
    const lock = this.d.lock();
    if (!lock) throw new RpcRefused('no worker root here to keep the bench queue under');
    const run = await this.script(c);
    // A script owner's revoked turn is stopped by the helper (SIGTERM to the owner and what it started, w1656): only for
    // an owner that runs under the caller's own session, so no worker can point a revoke at another's process.
    let ownerKind: 'script' | 'service' = b.ownerKind === 'script' ? 'script' : 'service';
    if (ownerKind === 'script') {
      const of = await this.d.sessionOf(winpidGiven ? ownerWinpid : ownerPid).catch(() => undefined);
      if (of !== c.session) ownerKind = 'service';
    }
    this.sweep();
    fs.mkdirSync(this.d.dir, { recursive: true });
    const handle = `h${randomBytes(8).toString('hex')}`;
    // Before the helper starts, so a daemon that dies before it answers leaves the marker too (w11787). A failed write must
    // not cost the caller its ticket: it is then only as safe as before w100208.
    await fs.promises.writeFile(this.unasked(handle), '').catch((e: Error) => this.d.log?.(`bench proxy: ${handle}: ${e.message}`));
    // w100208: the caller hung up (its call timed out) while the script was fetched: a ticket now would be nobody's.
    if (signal?.aborted) {
      await fs.promises.rm(this.unasked(handle), { force: true }).catch(() => undefined);
      this.d.log?.(`bench proxy: no ${mode} ticket "${str(b.what, 200)}" for ${c.session}: its caller hung up before it was taken (w100208)`);
      throw new RpcRefused('the caller hung up before the ticket was taken');
    }
    const args = ['--lock', lock, 'hold', '--mode', mode, '--what', str(b.what, 200) || `${c.session}`, '--owner-pid', String(ownerPid), '--status', this.status(handle)];
    if (winpidGiven) args.push('--owner-winpid', String(ownerWinpid));
    const start = str(b.ownerStart, 60);
    if (start && /^[\w.:-]+$/.test(start)) args.push('--owner-start', start);
    const maxMin = Number(b.maxMin);
    if (Number.isFinite(maxMin) && maxMin > 0) args.push('--max-min', String(maxMin));
    if (b.reason === 'timing' || b.reason === 'machine') args.push('--reason', b.reason);
    const place = Number(b.place);
    if (mode === 'exclusive' && Number.isFinite(place) && place > 0 && supportsPlace(run.script)) args.push('--place', String(place));
    if (b.detached === true) args.push('--detached');
    args.push('--owner-kind', ownerKind);
    const keep = supportsKeep(run.script);
    if (keep) args.push('--keep');
    const at = new Date(this.now()).toISOString();
    const rec: BenchHandleRecord = { handle, session: c.session, ...(c.sandbox ? { sandbox: c.sandbox } : {}), ownerPid, ownerKind, mode, what: str(b.what, 200), createdAt: at, ...(keep ? { keep: { args, tries: 0 } } : {}) };
    const child = this.start(rec, run, args);
    if (!child.pid) throw new RpcRefused('the bench queue helper did not start');
    child.onExit((code) => {
      try {
        fs.writeFileSync(`${this.status(handle)}.exit`, String(code ?? -1));
      } catch {
        // released and swept
      }
      // w9771: record a refused exclusive bench-lock attempt so the shell guard blocks running game/FFU/load work unticketed afterwards.
      if (rec.mode === 'exclusive' && !fs.existsSync(`${this.status(handle)}.release`)) {
        let line = '';
        try {
          line = fs.readFileSync(this.status(handle), 'utf8').trim().split(/\r?\n/)[0] ?? '';
        } catch {
          // status file may not have been written before an immediate refusal exit
        }
        if (!/^(?:released|revoked)\b/i.test(line) && !isOwnerGoneBenchGiveUp(line) && ((code !== null && code !== 0) || /^(?:gave up|refused)\b/i.test(line))) {
          recordBenchRefusal(this.d.root, rec.session, { at: new Date(this.now()).toISOString(), ...(rec.what ? { what: rec.what } : {}), reason: line || `exclusive bench ticket refused (exit ${code ?? -1})` }, this.now());
        }
      }
      void this.restore(rec.handle);
    });
    this.d.log?.(`bench proxy: ${handle} ${mode} "${rec.what}" for ${c.session}${c.sandbox ? ` (${c.sandbox})` : ''}, owner ${ownerPid} (${ownerKind}), helper ${child.pid}`);
    return { handle, ownerKind };
  }

  /** Start a helper for `rec` and write its pid down. */
  private start(rec: BenchHandleRecord, run: { script: string; python: string; pre: string[]; cwd?: string; env: NodeJS.ProcessEnv }, args: string[]) {
    const child = (this.d.spawnHelper ?? spawnDetached)(run.python, [...run.pre, run.script, ...args], { cwd: run.cwd, env: run.env });
    if (child.pid) {
      rec.pid = child.pid;
      rec.pidAt = new Date(this.now()).toISOString();
      this.reused.delete(`${rec.handle} ${rec.pid}`);
      this.write(rec);
    }
    return child;
  }

  /** The record, whole or not at all: a daemon killed mid-write must not lose the handle (w10523). */
  private write(rec: BenchHandleRecord) {
    const tmp = `${this.rec(rec.handle)}.new`;
    fs.writeFileSync(tmp, JSON.stringify(rec));
    fs.renameSync(tmp, this.rec(rec.handle));
  }

  private helperRuns(r: BenchHandleRecord): boolean {
    return r.pid !== undefined && this.d.alive(r.pid) && !this.reused.has(`${r.handle} ${r.pid}`);
  }

  private firstLine(f: string): string {
    try {
      return fs.readFileSync(f, 'utf8').trim().split(/\r?\n/)[0] ?? '';
    } catch {
      return '';
    }
  }

  /**
   * w10523: the granted ticket of a handle whose helper is gone, as the queue has it: `held` while the queue keeps it for its
   * owner, `revoked` with why. Undefined: it is no kept ticket, was asked back, or has left the queue.
   */
  private keptTicket(r: BenchHandleRecord): KeptTicket | undefined {
    return keptTicketOf(this.status(r.handle), !!r.keep, this.d.lock());
  }

  /**
   * w10523: put a new helper on a granted ticket whose helper died while its job runs on. The queue decides whether there is
   * anything to hold again (bench_queue.py resume: same owner process, not revoked, not asked back), under its own lock, so
   * two helpers can never hold one ticket and a revoked ticket is never taken again.
   */
  async restore(handle: string): Promise<boolean> {
    if (this.restoring.has(handle)) return false;
    this.restoring.add(handle);
    try {
      const first = await this.readAsync(handle);
      if (!first || this.helperRuns(first)) return false;
      // Off the event loop (w11807: every kept record, each minute). A release or a revoke since then is settled by the queue,
      // which resumes no such ticket.
      const kept = await startCheck('notes', 'keptTicketOf', this.status(handle), !!first.keep, this.d.lock());
      if (!kept?.held || this.dropped.has(handle)) return false;
      const now = this.now();
      const k = first.keep!;
      if (k.triedAt !== undefined && now - k.triedAt < Math.min(RESTORE_RETRY_MS[0] * 2 ** (k.tries - 1), RESTORE_RETRY_MS[1])) return false;
      if (!first.loss || first.loss.back) {
        first.loss = { at: new Date(now).toISOString() };
        this.d.log?.(`bench proxy: the helper (pid ${first.pid}) of ${handle}, ticket ${kept.ticket} "${first.what}", is gone while its owner ${first.ownerPid} runs: the queue keeps the ticket (w10523)`);
      }
      first.keep = { ...k, tries: k.tries + 1, triedAt: now, was: this.firstLine(this.status(handle)) };
      this.write(first);
      const run = await this.script({ session: first.session, ...(first.sandbox ? { sandbox: first.sandbox } : {}) });
      if (!supportsKeep(run.script)) return false;
      fs.rmSync(`${this.status(handle)}.exit`, { force: true });
      const child = this.start(first, run, [...k.args, '--resume', kept.ticket]);
      if (!child.pid) return false;
      this.d.log?.(`bench proxy: ${handle} ticket ${kept.ticket}: new helper ${child.pid} (try ${first.keep.tries})`);
      child.onExit((code) => {
        try {
          fs.writeFileSync(`${this.status(handle)}.exit`, String(code ?? -1));
        } catch {
          // released and swept
        }
        if (code === EXIT_NO_RESUME) this.d.log?.(`bench proxy: ${handle}: the queue has no ticket ${kept.ticket} to hold again for owner ${first.ownerPid} (it ended, or the ticket was revoked or let go)`);
        else void this.restore(handle);
      });
      return true;
    } catch (e) {
      this.d.log?.(`bench proxy: ${handle}: could not put a new helper on its ticket: ${(e as Error).message}`);
      return false;
    } finally {
      this.restoring.delete(handle);
    }
  }

  /**
   * w10523: every held ticket whose helper is gone gets a new one; the daemon runs it at its start and once a minute.
   * `checkPids` (the start): a helper from before this daemon counts as running only when its pid is still the process
   * that was started for it, since a pid is given out again.
   */
  async restoreAll(checkPids = false): Promise<number> {
    const look = this.now();
    if (look - this.lastLook > LOOK_GAP_MS || look < this.lastLook) this.since = look;
    this.lastLook = look;
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(this.d.dir);
    } catch {
      return 0;
    }
    const recs: BenchHandleRecord[] = [];
    for (const n of names) {
      const r = /^h[0-9a-f]{16}\.json$/.test(n) ? await this.readAsync(n.slice(0, -5)) : undefined;
      if (r?.keep) recs.push(r);
    }
    if (checkPids && this.d.startedAt) {
      const old = recs.filter((r) => this.helperRuns(r) && r.pidAt);
      const at = old.length ? await this.d.startedAt(old.map((r) => r.pid!)).catch(() => new Map<number, number>()) : new Map<number, number>();
      for (const r of old) if ((at.get(r.pid!) ?? 0) > Date.parse(r.pidAt!) + PID_START_SLACK_MS) this.reused.add(`${r.handle} ${r.pid}`);
    }
    let n = 0;
    for (const r of recs) if (await this.restore(r.handle)) n++;
    await this.dropUnasked(names);
    return n;
  }

  /**
   * w100208: let go of every ticket nobody has asked about since it was taken. On 2026-12-28 the nightly's bench/take timed
   * out, the daemon took the ticket all the same, and the night, not knowing of it, held it for hours: every exclusive
   * ticket waited. The hang-up alone does not show it: a busy loop can send its answer before it reads that the caller left.
   * No client works under a ticket before bench/state has told it "granted", so one never asked about is in no use. A restart,
   * a sleep or a stall starts the time anew: nobody could ask meanwhile (w11787).
   */
  private async dropUnasked(names: string[]) {
    const due: BenchHandleRecord[] = [];
    for (const n of names) {
      const h = /^(h[0-9a-f]{16})\.unasked$/.exec(n)?.[1];
      if (!h) continue;
      if (this.asked.has(h)) {
        await this.noteAsked(h); // its marker could not be removed at the ask
        continue;
      }
      const r = await this.readAsync(h);
      if (!r) {
        // Being taken right now, or left by a take that failed.
        const st = await fs.promises.stat(this.unasked(h)).catch(() => undefined);
        if (st && this.now() - st.mtimeMs > DONE_KEEP_MS) await this.unmark(h);
        continue;
      }
      if (this.now() - Math.max(Date.parse(r.createdAt), this.since) < UNASKED_MS) continue;
      if (this.helperRuns(r)) due.push(r);
      // With no helper nobody would read the release: a kept ticket waits for restore()'s new one, any other has ended.
      else if (!(await startCheck('notes', 'keptTicketOf', this.status(h), !!r.keep, this.d.lock()))?.held) await this.unmark(h);
    }
    if (!due.length) return;
    await new Promise((done) => setTimeout(done, this.d.unaskedGraceMs ?? UNASKED_GRACE_MS));
    for (const r of due) {
      const h = r.handle;
      // No await between the check and the add: an ask is either before both (the ticket stays) or hears that it is gone.
      if (this.asked.has(h) || this.dropped.has(h)) continue;
      this.dropped.add(h);
      try {
        await fs.promises.writeFile(`${this.status(h)}.release`, '');
      } catch {
        this.dropped.delete(h); // tried again in a minute
        continue;
      }
      await this.unmark(h);
      this.d.log?.(`bench proxy: ${h} ${r.mode} "${r.what}" for ${r.session} let go: its caller never asked about it, so its bench/take had timed out (w100208)`);
    }
  }

  private async unmark(h: string): Promise<boolean> {
    try {
      await fs.promises.rm(this.unasked(h), { force: true });
      return true;
    } catch (e) {
      this.d.log?.(`bench proxy: ${h}: ${(e as Error).message}`);
      return false;
    }
  }

  /** The caller knows its handle (w100208). False while its marker is still there. */
  private async noteAsked(h: string): Promise<boolean> {
    if (this.asked.get(h)) return true;
    this.asked.set(h, false);
    if (!(await this.unmark(h))) return false;
    this.asked.set(h, true);
    return true;
  }

  /** What the helper says now (the lines BenchTicket.state reads), and its warning line. */
  async state(c: Caller, b: Record<string, unknown>): Promise<ProxyState> {
    const r = await this.ownAsync(c, b);
    if (this.dropped.has(r.handle)) throw new RpcRefused(`bench handle ${r.handle} was let go: its caller had not asked about it for ${UNASKED_MS / 1000} s`, 404);
    // w11787: bench_queue.py hold() asks no more once it is granted, so "granted" is said only when no marker is left that a
    // later daemon would take for a caller that never asked. The caller asks again in a second.
    if (!(await this.noteAsked(r.handle))) return { kind: 'waiting', line: 'taking a ticket' };
    return this.stateOf(r);
  }

  /** w6595: its three small files read off the loop (on a busy disk these reads held the daemon's loop up to 8.5 s). */
  private async stateOf(r: BenchHandleRecord): Promise<ProxyState> {
    const read = async (f: string) => {
      try {
        return (await fs.promises.readFile(f, 'utf8')).trim();
      } catch {
        return undefined;
      }
    };
    const [statusText, warn, exitText] = await Promise.all([read(this.status(r.handle)), read(`${this.status(r.handle)}.warn`), read(`${this.status(r.handle)}.exit`)]);
    const line = (statusText ?? '').split(/\r?\n/)[0] ?? '';
    const exit = exitText !== undefined && /^-?\d+$/.test(exitText) ? Number(exitText) : undefined;
    const extra = { ...(warn ? { warn } : {}), ...(exit !== undefined ? { exit } : {}) };
    const g = /^granted (t\d{8})/.exec(line);
    const gone = exit !== undefined || (r.pid !== undefined && !this.helperRuns(r));
    if (g && !gone) {
      if (r.mode === 'exclusive') clearBenchRefusal(this.d.root, r.session);
      const loss = r.loss && this.resumed(r, line) ? { loss: r.loss } : {};
      return { kind: 'granted', ticket: g[1], line, ...extra, ...loss };
    }
    // w10523: its helper is gone, the ticket is not: the queue keeps it for its owner, and a new helper goes on it.
    const kept = g ? this.keptTicket(r) : undefined;
    if (kept?.revoked) return { kind: 'failed', line: kept.revoked, ...extra };
    if (kept) {
      void this.restore(r.handle);
      return { kind: 'granted', ticket: kept.ticket, line, ...(warn ? { warn } : {}), ...(r.loss ? { loss: r.loss } : {}) };
    }
    if (/^(gave up|revoked|released)/.test(line)) return { kind: 'failed', line, ...extra };
    if (gone) return { kind: 'failed', line: `the bench queue helper ended${exit !== undefined ? ` (exit ${exit})` : ''}${line ? ` after: ${line}` : ''}`, ...extra };
    return { kind: 'waiting', line: line.replace(/^waiting /, '') || 'taking a ticket', ...extra };
  }

  /** w10523: once the new helper has written its own granted line (it names its own pid, so it differs), the loss is over: noted once. */
  private resumed(r: BenchHandleRecord, line: string): boolean {
    if (r.loss && !r.loss.back && r.keep && line !== r.keep.was) {
      r.loss.back = new Date(this.now()).toISOString();
      r.keep.tries = 0;
      try {
        this.write(r);
      } catch {
        // noted at the next ask
      }
    }
    return true;
  }

  /** Let go: the helper sees `<status>.release` and frees the ticket (its own only). */
  release(c: Caller, b: Record<string, unknown>): { released: boolean } {
    const r = this.own(c, b);
    try {
      fs.writeFileSync(`${this.status(r.handle)}.release`, '');
    } catch {
      return { released: false };
    }
    return { released: true };
  }

  /** Note a process started inside the ticket (bench_queue.py register_pid: a game player), so a revoked turn stops it too. */
  async register(c: Caller, b: Record<string, unknown>): Promise<{ ticket?: string }> {
    const pid = Number(b.pid);
    if (!Number.isInteger(pid) || pid <= 0) throw new RpcRefused('pid: a positive integer');
    const lock = this.d.lock();
    if (!lock) throw new RpcRefused('no worker root here to keep the bench queue under');
    // By handle, or by ticket name: a game player launched inside the ticket knows only $FF_BENCH_TICKET. Either way the
    // ticket must be granted, live and taken for the caller's own session (its info.json says whose, as its helper wrote it).
    let ticket: string | undefined;
    if (b.handle !== undefined) {
      const s = await this.state(c, b);
      if (s.kind !== 'granted' || !s.ticket) throw new RpcRefused(`bench handle ${String(b.handle)} holds no ticket (${s.line})`);
      ticket = s.ticket;
    } else {
      ticket = String(b.ticket ?? '');
      if (!/^t\d{8}$/.test(ticket)) throw new RpcRefused(`not a ticket: "${ticket.slice(0, 40)}"`);
    }
    const t = queueTickets(lock, this.d.alive).find((q) => q.ticket === ticket);
    if (!t || !t.granted || t.revoked) throw new RpcRefused(`ticket ${ticket} is not a held ticket here`, 404);
    if (t.session !== c.session) throw new RpcRefused(`ticket ${ticket} is another session's`, 403);
    const start = str(b.start, 60);
    fs.appendFileSync(path.join(benchQueueDir(lock), ticket, 'pids'), `${pid} ${/^[\w.:-]+$/.test(start) ? start : ''}\n`);
    return { ticket };
  }

  /**
   * w5616: one line of the queue's timing.jsonl, the audit log of timing measurements (server/timingGuard.ts logTiming,
   * the game repo's timing_gate.py). It sits in the daemon's folder, which workers cannot write, so they send the line
   * here. The time is the daemon's, and the session and sandbox are the token's: a worker cannot write as another session.
   */
  timing(c: Caller, b: Record<string, unknown>): Record<string, never> {
    const lock = this.d.lock();
    if (!lock) throw new RpcRefused('no bench queue on this machine', 404);
    const outcome = b.outcome;
    if (outcome !== 'ticket' && outcome !== 'refused' && outcome !== 'not-timing') throw new RpcRefused('outcome: "ticket", "refused" or "not-timing"');
    const now = this.now();
    const markers = Array.isArray(b.markers) ? b.markers.slice(0, TIMING_MARKERS_MAX).map((m) => str(m, 80)) : [];
    const line = { at: new Date(now).toISOString().slice(0, 19) + 'Z', ts: Math.round(now / 100) / 10, via: str(b.via, 80), outcome, what: str(b.what, 200), markers, ticket: str(b.ticket, 80), why: str(b.why, 200), session: c.session, host: str(b.host, 80), sandbox: c.sandbox ?? '', by: str(b.by, 40) || 'worker' };
    const dir = benchQueueDir(lock);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'timing.jsonl');
    // As the game repo's timing_gate.py: over 2 MiB, the log becomes timing.1.jsonl (the older one goes).
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > TIMING_LOG_MAX) fs.renameSync(file, path.join(dir, 'timing.1.jsonl'));
    fs.appendFileSync(file, JSON.stringify(line) + '\n');
    return {};
  }

  /** Records of helpers that ended long ago, and their files, go. */
  sweep() {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.d.dir);
    } catch {
      return;
    }
    const now = this.now();
    for (const n of names) {
      const m = /^(h[0-9a-f]{16})\.json$/.exec(n);
      if (!m) continue;
      const r = this.read(m[1]);
      const st = fs.statSync(this.rec(m[1]), { throwIfNoEntry: false });
      const done = !r || (r.pid !== undefined && !this.helperRuns(r) && !this.keptTicket(r));
      if (!done || !st || now - st.mtimeMs < DONE_KEEP_MS) continue;
      for (const f of [this.rec(m[1]), this.status(m[1]), `${this.status(m[1])}.warn`, `${this.status(m[1])}.release`, `${this.status(m[1])}.exit`, `${this.status(m[1])}.tmp`, this.unasked(m[1])]) fs.rmSync(f, { force: true });
      this.asked.delete(m[1]);
      this.dropped.delete(m[1]);
    }
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  handlers(): Record<string, RpcHandler> {
    return {
      'bench/take': (c, b, signal) => this.take(c, b, signal),
      'bench/state': (c, b) => this.state(c, b),
      'bench/release': (c, b) => this.release(c, b),
      'bench/register': (c, b) => this.register(c, b),
      'bench/timing': (c, b) => this.timing(c, b),
    };
  }
}

function spawnDetached(python: string, args: string[], o: { cwd?: string; env: NodeJS.ProcessEnv }) {
  const child = spawn(python, args, { cwd: o.cwd, env: o.env, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => undefined);
  child.unref();
  return { pid: child.pid, onExit: (cb: (code: number | null) => void) => void child.on('exit', cb) };
}

export interface KeptTicket {
  ticket: string;
  held: boolean;
  revoked?: string;
}

/** keptTicket's look at the disk: `status` is the handle's status file, `lock` the queue's. */
export function keptTicketOf(status: string, keep: boolean, lock: string | undefined): KeptTicket | undefined {
  if (!keep || !lock) return undefined;
  let line = '';
  try {
    line = fs.readFileSync(status, 'utf8').trim().split(/\r?\n/)[0] ?? '';
  } catch {
    return undefined;
  }
  const ticket = /^granted (t\d{8})/.exec(line)?.[1];
  if (!ticket || fs.existsSync(`${status}.release`)) return undefined;
  const dir = path.join(benchQueueDir(lock), ticket);
  const read = (f: string) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  };
  if (read('info.json')?.keep === undefined) return undefined;
  if (fs.existsSync(path.join(dir, 'revoked'))) {
    const v = read('revoked');
    return { ticket, held: false, revoked: `revoked ${ticket} at ${String(v?.at ?? '?')}: ${String(v?.why ?? 'its turn was ended')}` };
  }
  return { ticket, held: true };
}

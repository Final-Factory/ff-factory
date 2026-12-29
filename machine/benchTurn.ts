// A timed run's turn on its machine (w1829, docs/unity-lifecycle.md "The exclusive turn"). lothsahn, 2026-10-23: "When the
// exclusive lock is held, only that worker should be running. Players, editors, and other work should shutdown to allow for
// proper timing", and "The locking should be a positive control that manages the worker and it's slots". The bench queue
// (machine/benchQueue.ts) already keeps builds, batch compiles, editor boots, compiles and tests out of an exclusive turn,
// and the guard refuses new players and clips (w1750); what ran already kept running: other sandboxes' editors used 3 to 6
// cores through w1785's timed legs, whose quiet gate then never opened.
//
// So while another worker's exclusive ticket holds the machine's lock, the daemon closes every other sandbox's editor the
// way w1746 closes an idle one (machine/liveIdle.ts idleCloseEditor: out of play mode, scenes and assets saved through the
// editor, then quit; one compiling, importing or with an untitled dirty scene is left and tried again), and asks every
// other worker's game player to quit (its window's close, or SIGTERM: a single-player game normally saves as it quits,
// SaveGameManager.WaitForSaveBeforeQuit; a multiplayer game and an automation run do not, QuitAutosave.Decide, so their
// workers are told the run is void). Nothing is ever killed, and the editor watch leaves an editor that is quitting alone
// (machine/unity.ts expectExit). When the ticket goes, by its release, its holder's death, the end of its hold bound or the
// next ticket's grant, the editors it closed start again (a start takes a shared ticket, so they come back in the next
// shared turn) and their workers are told. The marks live in the pool's state file, written before the quit is sent, and
// stay until the editor runs again, so a daemon restart or a start not made is asked for again.
//
// w1860 (lothsahn, 2026-10-23: "Make the shutdown of builds for the exclusive lock urgent"): another sandbox's batch Unity
// (a player build, a test run, a batch compile) is stopped too. No such run can hold a ticket beside the turn (a shared
// ticket waits for an exclusive one), so one that runs has none: it started without a ticket, or its ticket was revoked
// (the shared group's limit, an urgent release) and the run went on. A batch Unity has no window and nothing unsaved, so
// it cannot be asked: its tree is ended (UnityReaper.endBatch) and its sandbox's workers are told to run it again after
// the turn; the worktree's files are not touched. Never stopped: a build of the holder's own sandbox or one its ticket's
// owner started, an exempt worker's (the urgent release builder, the nightly), and a Unity whose project is no sandbox of
// this daemon (the main clone, a person's own).
//
// Never touched: the holder's own sandbox and what its ticket's owner started, its session's players, an editor the pool
// does not own (a person's own project) and a player no worker started (no slot, no session: a person's game). A holder
// with no session (a person's timed run) asks no player to quit: the players its script starts detached cannot be told
// from the others.
//
// w1894: a person playing Final Factory here (machine/personPlay.ts) holds a turn too, with no queue ticket: `person` names
// them and says when it ends (a grace after the game closes). It closes every sandbox's editor and asks every worker's
// player to quit, as a timed run's does, but a batch Unity run is dropped to idle priority and left to finish, not ended
// (lowerBuild): it holds its shared ticket rightfully, as no exclusive ticket is in the queue. After the turn, and at the
// daemon's first look, every sandbox batch Unity left at idle priority goes back to normal (restoreBuilds). Its marks are
// kept whichever turn made them, so a timed run ending under it does not reopen what the person's turn keeps closed.
import fs from 'node:fs';
import path from 'node:path';
import type { QueueTicket } from './benchQueue.ts';
import { holdEnds } from './benchLock.ts';
import { isPersonTicket } from './personPlay.ts';
import type { Proc } from './unity.ts';
import { run, type RunResult } from '../server/proc.ts';
import { priorityRank, WORK_PRIORITIES, type BenchPriority, type WorkPriority } from '../shared/types.ts';
import { heldSideKept } from './unitySlots.ts';

export type Holder = QueueTicket & {
  until: number;
  kept?: boolean;
  /** w1894: a person's game holds the turn (machine/personPlay.ts): who plays, and when the turn ends, in words. */
  person?: { who: string; ends: string };
  /**
   * w2412: the holder's other own sandboxes, besides the ticket's `sandbox` (its FF_SANDBOX_ID when it was taken): the
   * sandbox its checkout (`cwd`) is in, and the one its worker session runs in now (holderSandboxes). A worker placed again
   * in another sandbox (w2046), or a ticket taken with no sandbox (timed_run), still keeps its own editor and players.
   */
  own?: string[];
};

/** Whether sandbox `id` is the holder's own (w2412): its ticket's sandbox or one of `own`. */
export const holdsSandbox = (h: Pick<Holder, 'sandbox' | 'own'>, id: string | undefined): boolean => !!id && (id === h.sandbox || !!h.own?.includes(id));

/**
 * The holder's own sandboxes (w2412) besides its ticket's: the one whose folder holds the ticket's `cwd`, and the ones its
 * worker session is placed in now (`placed`: session id and sandbox). On biscuit on 2026-10-27 worker edc18110 (w2338), placed
 * again in slot2 after slot3, had its own slot2 editor closed at the grant of its exclusive tickets t00002451 and t00002458.
 */
export function holderSandboxes(t: Pick<QueueTicket, 'sandbox' | 'cwd' | 'session'>, sandboxes: { id: string; path: string }[], placed: { session: string; sandbox?: string }[]): string[] {
  const out = new Set<string>();
  // Windows folders match in any case and with either slash; a ticket's cwd is os.getcwd() of bench_queue.py.
  const norm = (p: string) => {
    const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-z]:\//i.test(s) ? s.toLowerCase() : s;
  };
  if (t.cwd) {
    const cwd = norm(t.cwd);
    for (const sb of sandboxes) {
      const root = norm(sb.path);
      if (cwd === root || cwd.startsWith(root + '/')) out.add(sb.id);
    }
  }
  if (t.session) for (const p of placed) if (p.session === t.session && p.sandbox) out.add(p.sandbox);
  if (t.sandbox) out.delete(t.sandbox);
  return [...out];
}

export interface TurnEditor {
  id: string;
  /** Up with its MCP bridge (the pool's `running`): the only state an editor can be closed cleanly from. */
  running: boolean;
  pid?: number;
}

export interface TurnPlayer {
  pid: number;
  session?: string;
  sandbox?: string;
  slot?: string;
}

/**
 * Whether a build is left beside the exclusive turn of `holder` (w1860, w4620, w6850): it is, when the nightly's worker or a
 * worker whose bench priority outranks the holder's is placed in the build's sandbox (`placed`) or started it
 * (`buildSession`, the session its unity-slot run recorded), or when the priority its run's grant recorded at its start
 * (`startPriority`, w6870) does: a build started for an urgent request keeps that rank after its worker is sent a lower one.
 * A session with no mark counts low. Equal or lower priority keeps w1860's behaviour: the build stops for the turn.
 * `ranked` is false for a person's turn (w1894) and a turn with no worker session (a person's own timed run): those are ranked
 * by nobody and get the quiet machine: only the nightly's build is left there. w6870's two additions (the start priority and
 * the held pair leg's raise) never counted there (w6884), and since w6897 w6850's own term, a worker outranking the holder,
 * does not either (its warn-only stage logged 'would lower' / 'would stop' for those builds first). `keepFrantic` (a timed run
 * with no worker session, a person's own) still spares a frantic build, one whose worker is marked frantic or that started at
 * frantic priority: urgent releases run at it (w4620). lothsahn, w6897: "Keep frantic builds running during my own timed run;
 * stop the rest." A person's turn only lowers builds, so it passes false and lowers frantic ones too.
 */
export function benchBuildExempt(
  marks: Record<string, BenchPriority | undefined>,
  placed: string[],
  holder?: string,
  buildSession?: string,
  startPriority?: WorkPriority,
  ranked = true,
  keepFrantic = false,
): boolean {
  const who = [...placed, ...(buildSession ? [buildSession] : [])];
  const frantic = priorityRank('frantic');
  return (
    who.some((s) => marks[s]?.exempt === 'nightly') ||
    (!ranked && keepFrantic && (startPriority === 'frantic' || who.some((s) => benchRankOf(marks, s) >= frantic))) ||
    (ranked && (benchOutranks(marks, who, holder) || (!!startPriority && priorityRank(startPriority) > benchRankOf(marks, holder))))
  );
}

/** A session's bench priority as a rank, higher first (`level ?? priority`; no mark counts low). */
const benchRankOf = (marks: Record<string, BenchPriority | undefined>, s: string | undefined) => priorityRank((s && (marks[s]?.level ?? marks[s]?.priority)) || 'low');

/**
 * w6850: whether any of `sessions` has a bench priority above the holder's (no mark counts low). w6870: a pair leg that holds
 * its side (`pair.half === 'held'`, w5341) counts one level up as a victim, as the Unity slot gate's preemption counts it
 * (machine/unitySlots.ts heldSideKept): against every holder but an older pair's waiting leg.
 */
export function benchOutranks(marks: Record<string, BenchPriority | undefined>, sessions: (string | undefined)[], holder?: string, raiseHeld = true): boolean {
  const mine = benchRankOf(marks, holder);
  const top = WORK_PRIORITIES.length - 1;
  const rank = (s: string) => Math.min(top, benchRankOf(marks, s) + (raiseHeld && heldSideKept(marks[s]?.pair, holder ? marks[holder]?.pair : undefined) ? 1 : 0));
  return sessions.some((s) => !!s && rank(s) > mine);
}

/** A batch Unity of one of the daemon's sandboxes (w1860): a player build, a test run, a batch compile. */
export interface TurnBuild {
  pid: number;
  sandbox: string;
  /**
   * w6850: the worker session whose `unity-slot run` started it (the run file the reaper reads, w1874), when one did: a
   * detached job, or a worker that has since moved to another sandbox, is still ranked by its own request.
   */
  session?: string;
  /** w6870: the priority that run's grant recorded at its start (GrantFile.priority, machine/unitySlots.ts). */
  startPriority?: WorkPriority;
}

export interface TurnClosed {
  id: string;
  at: number;
  ticket: string;
  reopenAt?: number;
  starting: boolean;
}

export interface BenchTurnDeps {
  /** The timed run holding the lock now (machine/benchLock.ts timedHolder), or undefined. */
  holder(): Holder | undefined;
  editors(): TurnEditor[];
  /**
   * The sandboxes whose editor a turn closed and that do not run again yet (kept across daemon restarts): when, the ticket
   * whose turn closed it, when its start was asked for, and whether that start is queued or booting now.
   */
  closed(): TurnClosed[];
  players(): TurnPlayer[];
  procs(): Promise<Proc[]>;
  /** Whether `pid` in a fresh listing is still a game player (the players' list can be a minute old: a pid is reused). */
  isPlayer?(pid: number, procs: Proc[]): boolean;
  /** Save and quit a sandbox's editor through the editor, and mark the sandbox closed for `by`'s `ticket` (never a kill). */
  closeEditor(id: string, by: string, ticket: string): Promise<{ closed: boolean; text: string }>;
  /**
   * w5324: a mark another gate keeps (a `slot:<request>` close, while that Unity slot request waits or runs): not reopened
   * yet. Absent: none is kept.
   */
  keptClosed?(ticket: string): boolean;
  /** Start a closed sandbox's editor again (it queues for its shared turn); the mark stays until it runs. Throws when it cannot. */
  reopenEditor(id: string): Promise<string>;
  /** Its editor did not run after REOPEN_TRIES starts: drop the mark and tell its worker (an editor that crashes at boot). */
  giveUp?(id: string, tries: number): void;
  /** Ask a player to quit (its window's close, SIGTERM); never forced. Answers what happened. */
  closePlayer(pid: number): Promise<string>;
  /** The note for a player's worker, given at its next message. */
  notePlayer?(session: string, text: string): void;
  /** w1860: the batch Unity runs of the daemon's sandboxes in a listing. Absent: builds are not looked at. */
  builds?(procs: Proc[]): TurnBuild[];
  /**
   * w1860: whether a sandbox's builds are left beside the exclusive turn of `holderSession`: the nightly's worker's, and
   * since w4620 those of a worker whose request outranks the holder's (lothsahn: "The factory should be using strict
   * priority queues"): a lower-priority timed turn never stops a higher-priority build. w6850: `buildSession` is the session
   * that started the build (TurnBuild.session), ranked as well as the workers placed in the sandbox now.
   */
  exemptSandbox?(id: string, holderSession?: string, buildSession?: string, startPriority?: WorkPriority, ranked?: boolean, keepFrantic?: boolean): boolean;
  /**
   * w6850: whether an editor (its sandbox) or a player (its sandbox and session) belongs to work of a higher priority than
   * the holder's: it is left running. The bench queue already keeps their life tickets from such a turn (a lower-priority
   * waiter sets no limit on them); this keeps one the turn would otherwise close.
   */
  outranksHolder?(sandbox: string | undefined, holderSession: string | undefined, session?: string): boolean;
  /** w1860: end a batch Unity and what it started (it has no window to ask), answering what happened. */
  stopBuild?(pid: number, sandbox: string, why: string): Promise<string>;
  /** w11563: why a program there may be the work of a worker this portal does not know: it is left running, and the turn goes on beside it. */
  unknownWork?(sandbox: string | undefined, session?: string): string | undefined | Promise<string | undefined>;
  /** w1860: the note for every worker in a sandbox, given at its next message. */
  noteSandbox?(sandbox: string, text: string): void;
  /** w1894: drop a batch Unity and what it started to idle priority (a person's turn), answering what happened. */
  lowerBuild?(pid: number, procs: Proc[]): string;
  /** w1894: put every sandbox batch Unity left at idle priority back to normal, answering how many processes; after a person's turn. */
  restoreBuilds?(procs: Proc[]): number;
  /** The sandboxes closed now and why, for the guard's refusal of Unity MCP calls there; {} when no turn runs. */
  writeClosed(closed: Record<string, string>): unknown;
  log(text: string): void;
  now(): number;
}

/** A close that was skipped (compiling, an untitled scene) or a start that failed is tried again after this long. */
export const TURN_RETRY_MS = 30_000;
/**
 * How often a turn looks for other sandboxes' batch Unity runs (w1860), after its first look at the grant. A guess: the
 * process listing costs seconds of CPU on Windows, which a timed run measures, and a new run can only start without a
 * ticket (unity-slot run waits for the turn when it has none), so a stray one is rare.
 */
export const BUILD_LOOK_MS = 30_000;
/**
 * The same look during a person's turn (w1894). Longer: the listing takes the very CPU the person's game wants, no new Unity
 * run starts in the turn (unity-slot run waits, the guard refuses a raw batch Unity), and what a build at idle priority
 * starts inherits the idle class. A guess; it only bounds how long a build that slipped in runs at normal priority.
 */
export const PERSON_BUILD_LOOK_MS = 2 * 60_000;
/** Starts asked for a closed editor after its turn before it is left stopped (each takes a shared ticket of the queue). */
export const REOPEN_TRIES = 3;
/** A player asked to quit is asked again after this long if it still runs (never forced: then it is left and logged). */
export const PLAYER_ASK_AGAIN_MS = 2 * 60_000;

const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16) + 'Z';

/** Who holds the turn, for people: "a timed run on lothdesktop/slot3 (w1785)", or "lothsahn playing Final Factory on this PC". */
export function holderText(h: Pick<Holder, 'host' | 'sandbox' | 'requests' | 'session' | 'pid' | 'person'>): string {
  if (h.person) return `${h.person.who} playing Final Factory on this PC`;
  const where = [h.host, h.sandbox].filter(Boolean).join('/') || (h.session ? `worker ${h.session}` : `pid ${h.pid}`);
  return `a timed run on ${where}${h.requests?.length ? ` (${h.requests.join(', ')})` : ''}`;
}

/** The sandbox line's and the panel's detail for an editor a turn closed. */
export function closedDetail(by: string, until?: number, kept?: boolean): string {
  return `closed for ${by}; reopens when it ends${until ? ` (${holdEnds(until, kept)})` : ''}`;
}

/** What a worker hears when it calls its Unity editor while a turn keeps it closed (the guard's refusal). */
export function closedRefusal(by: string, at: number, until: number, kept?: boolean, person?: Holder['person']): string {
  if (person)
    return (
      `Your sandbox's Unity editor was closed at ${hhmm(at)} for ${by} (w1894: while a person plays the game on this machine, ` +
      `the agents' editors, players and builds yield to it). Its scenes and assets were saved first; anything in play mode is ` +
      `gone. FF Factory starts it again when the turn ends, ${person.ends}, in the next shared turn. Do what needs no editor ` +
      `meanwhile (your shell runs), or wake_me in 30 minutes; mcp__machine__unity status says when it is up.`
    );
  return (
    `Your sandbox's Unity editor was closed at ${hhmm(at)} for ${by} (w1829: while another worker's exclusive bench ticket ` +
    `times a run, nothing else runs on this machine). Its scenes and assets were saved first; anything in play mode is gone. ` +
    `FF Factory starts it again when that run ends, ${holdEnds(until, kept)}, in the next shared turn. Do what needs no ` +
    `editor meanwhile, or wake_me in 10 minutes; mcp__machine__unity status says when it is up.`
  );
}

/** Whether `pid` is `root` or started under it (by the listing's parent pids). */
export function descendsFrom(pid: number, root: number | undefined, procs: Pick<Proc, 'pid' | 'ppid'>[]): boolean {
  if (!root) return false;
  const parent = new Map(procs.map((p) => [p.pid, p.ppid]));
  let cur: number | undefined = pid;
  for (let i = 0; cur && i < 64; i++) {
    if (cur === root) return true;
    cur = parent.get(cur);
  }
  return false;
}

export class BenchTurn {
  private readonly d: BenchTurnDeps;
  private ticking = false;
  /** The turn seen last (its ticket), so its start and end are logged once. */
  private current?: string;
  private readonly closing = new Set<string>();
  /** When a close was skipped or a reopen failed, per sandbox: tried again after TURN_RETRY_MS. */
  private readonly retryAt = new Map<string, number>();
  private readonly asked = new Map<number, number>();
  /** Starts asked for each closed editor since its turn ended (REOPEN_TRIES). */
  private readonly starts = new Map<string, number>();
  /** What the guard's file says now, as JSON, so it is written only when it changes. */
  private written?: string;
  /** The turn's holder has no session, and that was logged. */
  private noPlayersSaid = false;
  /** When this turn last looked for batch Unity runs (w1860). */
  private buildsAt = 0;
  /** Batch Unity runs being stopped now, by pid. */
  private readonly stopping = new Set<number>();
  /** w1894: batch Unity runs a person's turn dropped to idle priority, by pid (logged and told once each). */
  private readonly lowered = new Set<number>();
  /** w1894: idle-priority builds are put back at the next look with no person's turn (true at start: a daemon restart). */
  private restorePending = true;

  constructor(d: BenchTurnDeps) {
    this.d = d;
  }

  /** The game players this turn asked to quit (w1835: the machine view shows them). */
  playersAsked(): number {
    return this.current ? this.asked.size : 0;
  }

  /** The batch Unity runs a person's turn dropped to idle priority (w1894). */
  buildsLowered(): number {
    return this.current ? this.lowered.size : 0;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.step();
    } catch (e) {
      this.d.log(`bench turn: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  private async step() {
    const now = this.d.now();
    const h = this.d.holder();
    if (h?.ticket !== this.current) {
      if (h) this.d.log(`bench turn: ${h.ticket} ${h.person ? 'begins for' : 'granted to'} ${holderText(h)}: closing the other editors and players here until it ends (${h.person ? h.person.ends : holdEnds(h.until, h.kept)})`);
      if (this.current) this.d.log(`bench turn: ${this.current} ended: reopening the editors it closed`);
      if (isPersonTicket(this.current)) this.restorePending = true;
      this.current = h?.ticket;
      this.asked.clear();
      this.lowered.clear();
      this.noPlayersSaid = false;
      this.buildsAt = 0;
    }
    if (this.restorePending && !h?.person && this.d.restoreBuilds) {
      this.restorePending = false;
      const n = this.d.restoreBuilds(await this.d.procs().catch(() => [] as Proc[]));
      if (n) this.d.log(`bench turn: ${n} process(es) of the sandboxes' batch Unity runs are back at normal priority (w1894)`);
    }
    // Reopen every editor no turn keeps closed now: the turn that closed it ended, even when the next timed run was granted
    // before a look saw the lock free (its start then queues behind that run and comes back in the next shared turn), and
    // the holder's own sandbox (closed by an earlier turn) is never kept closed for its own run.
    const closed = this.d.closed();
    for (const id of this.starts.keys()) if (!closed.some((c) => c.id === id)) this.starts.delete(id);
    for (const c of closed) {
      // w1894: a person's turn keeps every mark, whichever turn made it.
      if (h && !holdsSandbox(h, c.id) && (c.ticket === h.ticket || h.person)) continue;
      if (this.d.keptClosed?.(c.ticket)) continue;
      if (c.starting || (c.reopenAt !== undefined && now - c.reopenAt < TURN_RETRY_MS) || (this.retryAt.get(c.id) ?? 0) > now) continue;
      const tries = this.starts.get(c.id) ?? 0;
      if (tries >= REOPEN_TRIES && this.d.giveUp) {
        this.d.giveUp(c.id, tries);
        this.starts.delete(c.id);
        this.d.log(`bench turn: sandbox ${c.id}: its editor did not run after ${tries} starts; left stopped, its worker told`);
        continue;
      }
      try {
        const text = await this.d.reopenEditor(c.id);
        this.starts.set(c.id, tries + 1);
        this.retryAt.delete(c.id);
        this.d.log(`bench turn: sandbox ${c.id}: its editor ${c.reopenAt === undefined ? 'starts again' : 'did not run yet: its start is asked for again'}: ${text}`);
      } catch (e) {
        this.retryAt.set(c.id, now + TURN_RETRY_MS);
        this.d.log(`bench turn: sandbox ${c.id}: its editor could not start again yet (tried again in ${TURN_RETRY_MS / 1000} s): ${(e as Error).message}`);
      }
    }
    if (!h) {
      await this.write({});
      return;
    }
    const by = holderText(h);
    // An editor already marked for this turn is closed or still quitting (its bridge's port file can outlive the quit):
    // it is not closed again, which would take a dead bridge for a skip and drop its mark.
    const marked = new Set(closed.filter((c) => c.ticket === h.ticket || !!h.person).map((c) => c.id));
    // w6850: a worker's turn leaves the editors and players of higher-priority work. A person's turn (w1894) and a turn with no
    // worker session (a person's own timed run) are a person's, ranked by nobody: they still get the quiet machine.
    const outranks = (sandbox: string | undefined, session?: string) => !!h.session && !h.person && !!this.d.outranksHolder?.(sandbox, h.session, session);
    const closable = this.d.editors().filter((e) => !holdsSandbox(h, e.id) && e.running && !marked.has(e.id) && !this.closing.has(e.id) && (this.retryAt.get(e.id) ?? 0) <= now && !outranks(e.id));
    const editors: typeof closable = [];
    for (const e of closable) if (!(await this.left(`the editor of sandbox ${e.id}`, e.id))) editors.push(e);
    // A holder with no worker session (a person's own timed run, from the main clone) cannot be told apart from the players
    // its script started with --detach (their parent is gone): no player is asked to quit then.
    const asks =
      h.session || h.person
        ? this.d.players().filter((p) => {
            if (!p.slot && !p.session) return false; // a person's own game
            if (holdsSandbox(h, p.sandbox) || (h.session && p.session === h.session)) return false;
            if (outranks(p.sandbox, p.session)) return false; // w6850: higher-priority work's player
            const last = this.asked.get(p.pid);
            return last === undefined || now - last >= PLAYER_ASK_AGAIN_MS;
          })
        : [];
    const players: typeof asks = [];
    for (const p of asks) if (!(await this.left(`player pid ${p.pid}`, p.sandbox, p.session))) players.push(p);
    if (!h.session && !h.person && !this.noPlayersSaid) {
      this.noPlayersSaid = true;
      this.d.log(`bench turn: ${h.ticket} has no worker session: other players are left running (its own may have none to tell them apart by)`);
    }
    // The process listing costs seconds on Windows: taken only when an editor or a player is to be handled, or for the
    // builds' look (at the grant, then every BUILD_LOOK_MS).
    const lookBuilds = !!this.d.builds && !!(h.person ? this.d.lowerBuild : this.d.stopBuild) && now - this.buildsAt >= (h.person ? PERSON_BUILD_LOOK_MS : BUILD_LOOK_MS);
    const procs = editors.length || players.length || lookBuilds ? await this.d.procs().catch(() => [] as Proc[]) : [];
    const holderOwns = (pid: number | undefined) => pid !== undefined && descendsFrom(pid, h.ownerPid, procs);
    if (lookBuilds) {
      this.buildsAt = now;
      for (const b of this.d.builds!(procs)) {
        if (holdsSandbox(h, b.sandbox) || holderOwns(b.pid) || this.stopping.has(b.pid)) continue;
        // w6897: a person's turn (w1894) and one with no worker session are ranked by nobody: only the nightly's build is left,
        // and in the session-less run a frantic one too (lothsahn: "Keep frantic builds running during my own timed run").
        if (this.d.exemptSandbox?.(b.sandbox, h.session, b.session, b.startPriority, !!h.session && !h.person, !h.session && !h.person)) continue;
        if (h.person) {
          // w1894: idle priority, again at each look for what it started since; never ended (it holds its shared ticket)
          const text = this.d.lowerBuild!(b.pid, procs);
          if (this.lowered.has(b.pid)) continue;
          this.lowered.add(b.pid);
          this.d.log(`bench turn: sandbox ${b.sandbox}: batch Unity pid ${b.pid}: ${text}`);
          this.d.noteSandbox?.(
            b.sandbox,
            `[bench turn] Your batch Unity run (pid ${b.pid}: a build, a test run or a batch compile) was dropped to idle priority at ${hhmm(now)} for ${by} (w1894: while a person plays the game on this machine, the agents' work yields to it). It goes on with the CPU the game leaves, so it is slower: allow for that in any timeout. It is back at normal priority when the turn ends, ${h.person.ends}; no new Unity run starts meanwhile (unity-slot run waits).`,
          );
          continue;
        }
        if (await this.left(`batch Unity pid ${b.pid} of sandbox ${b.sandbox}`, b.sandbox, b.session)) continue;
        this.stopping.add(b.pid);
        const why = `${by} holds this machine's exclusive bench ticket ${h.ticket} (w1860: no build or test run beside a timed run)`;
        void this.d
          .stopBuild!(b.pid, b.sandbox, why)
          .then(
            (text) => {
              this.d.log(`bench turn: sandbox ${b.sandbox}: batch Unity pid ${b.pid}: ${text}`);
              this.d.noteSandbox?.(
                b.sandbox,
                `[bench turn] Your batch Unity run (pid ${b.pid}: a build, a test run or a batch compile) was stopped at ${hhmm(now)} for ${by} (w1860: while another worker's exclusive bench ticket times a run, no build or test run runs beside it). It held no bench ticket: it started without one, or its ticket was revoked and it went on. Your files are as they were. Run it again under unity-slot run: it waits for its shared turn, after that run (${holdEnds(h.until, h.kept)}).`,
              );
            },
            (err) => this.d.log(`bench turn: sandbox ${b.sandbox}: could not stop batch Unity pid ${b.pid}: ${(err as Error).message}`),
          )
          .finally(() => this.stopping.delete(b.pid));
      }
    }
    for (const e of editors) {
      if (holderOwns(e.pid)) continue;
      this.closing.add(e.id);
      // Each close runs on its own: one leaving play mode takes up to 90 s, and the others need not wait for it.
      void this.d
        .closeEditor(e.id, by, h.ticket)
        .then(
          (r) => {
            this.d.log(`bench turn: sandbox ${e.id}: editor ${r.text}`);
            if (!r.closed) this.retryAt.set(e.id, this.d.now() + TURN_RETRY_MS);
          },
          (err) => {
            this.retryAt.set(e.id, this.d.now() + TURN_RETRY_MS);
            this.d.log(`bench turn: sandbox ${e.id}: could not close its editor: ${(err as Error).message}`);
          },
        )
        .finally(() => this.closing.delete(e.id));
    }
    const isPlayer = this.d.isPlayer ?? ((pid: number, ps: Proc[]) => ps.some((p) => p.pid === pid));
    for (const p of players) {
      if (holderOwns(p.pid) || !isPlayer(p.pid, procs)) continue; // the holder's, or gone (its pid may be another program's now)
      const last = this.asked.get(p.pid);
      this.asked.set(p.pid, now);
      const said = await this.d.closePlayer(p.pid).catch((err) => `could not be asked to quit: ${(err as Error).message}`);
      const who = [p.sandbox, p.session && `worker ${p.session}`, p.slot && `slot ${p.slot}`].filter(Boolean).join(', ');
      this.d.log(`bench turn: player pid ${p.pid} (${who}): ${last === undefined ? 'asked to quit' : 'still runs, asked to quit again'}: ${said}`);
      if (p.session && last === undefined)
        this.d.notePlayer?.(
          p.session,
          h.person
            ? `[bench turn] Your game player (pid ${p.pid}) was asked to quit at ${hhmm(now)} for ${by} (w1894: while a person plays the game on this machine, the agents' editors, players and builds yield to it). A single-player game normally saves as it quits; a multiplayer game and an automation run (-ffAutomationRole) do not, so a test or audit it was part of is void: run it again once the turn ends, ${h.person.ends}, or hand it back to your orchestrator for another machine.`
            : `[bench turn] Your game player (pid ${p.pid}) was asked to quit at ${hhmm(now)} for ${by} (w1829: while another worker's exclusive bench ticket times a run, nothing else runs on this machine). A single-player game normally saves as it quits; a multiplayer game and an automation run (-ffAutomationRole) do not, so a test or audit it was part of is void: run it again after that run (player_slots.py --bench-wait waits for it).`,
        );
    }
    const marks: Record<string, string> = {};
    for (const c of this.d.closed()) if (!holdsSandbox(h, c.id)) marks[c.id] = closedRefusal(by, c.at, h.until, h.kept, h.person);
    await this.write(marks);
  }

  private readonly leftSaid = new Set<string>();

  /** w11563: whether `what` is left running because it may be an unknown worker's; said once in the log. */
  private async left(what: string, sandbox: string | undefined, session?: string): Promise<boolean> {
    const why = await this.d.unknownWork?.(sandbox, session);
    if (why && !this.leftSaid.has(what)) this.d.log(`bench turn: ${what} is left running: ${why} (w11563)`);
    if (why) this.leftSaid.add(what);
    return !!why;
  }

  /** Waited for: the file is on disk before the turn goes on. */
  private async write(marks: Record<string, string>): Promise<void> {
    const j = JSON.stringify(marks);
    if (j === this.written) return;
    this.written = j;
    await this.d.writeClosed(marks);
  }
}

/**
 * Ask a game player to quit the way a person closes it, never by force: on Windows `taskkill /PID` without /F, which posts
 * WM_CLOSE to its windows (a window-less player cannot be asked and is left running), elsewhere SIGTERM. The game saves a
 * running single-player game before it goes (SaveGameManager.WaitForSaveBeforeQuit, w1313).
 */
export async function askPlayerToQuit(pid: number, platform: NodeJS.Platform, runner: (cmd: string, args: string[]) => Promise<RunResult> = (c, a) => run(c, a, { timeoutMs: 30_000 })): Promise<string> {
  if (platform === 'win32') {
    const r = await runner('taskkill', ['/PID', String(pid)]);
    const said = `${r.stdout} ${r.stderr}`.replace(/\s+/g, ' ').trim().slice(0, 200);
    return r.code === 0 ? `its window was asked to close (${said})` : `left running: it could not be asked to close (${said})`;
  }
  try {
    process.kill(pid, 'SIGTERM');
    return 'sent SIGTERM';
  } catch (e) {
    return `left running: ${(e as Error).message}`;
  }
}

/** The guard's file of sandboxes a turn keeps closed: <root>/daemon/bench.queue/closed.json, {sandbox: refusal} (w5545: where no worker writes). */
export const closedFile = (root: string) => path.join(root, 'daemon', 'bench.queue', 'closed.json');

/**
 * Write it whole (a reader never sees half a file); errors are logged by the caller's log, never thrown. w11584: `keep`, the
 * sandboxes of the other daemon on this root: their marks are its own to change.
 */
export function writeClosedFile(root: string, own: Record<string, string>, log: (t: string) => void = () => undefined, keep: ReadonlySet<string> = new Set()) {
  const file = closedFile(root);
  const others = keep.size ? Object.entries(readMarks(root)).filter(([id, t]) => keep.has(id) && typeof t === 'string') : [];
  const marks = { ...Object.fromEntries(others), ...own };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(marks));
    fs.renameSync(tmp, file);
  } catch (e) {
    log(`bench turn: could not write ${file}: ${(e as Error).message}`);
  }
}

/** The refusal for a Unity MCP call into this sandbox's editor while a turn keeps it closed, or undefined. */
export function closedRefusalFor(root: string | undefined, sandbox: string): string | undefined {
  if (!root) return undefined;
  const t = readMarks(root)[sandbox];
  return typeof t === 'string' && t ? t : undefined;
}

function readMarks(root: string): Record<string, unknown> {
  try {
    return (JSON.parse(fs.readFileSync(closedFile(root), 'utf8')) as Record<string, unknown> | null) ?? {};
  } catch {
    return {};
  }
}

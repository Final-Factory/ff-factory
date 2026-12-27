import type { SessionManager } from './sessions.ts';
import type { Store } from './store.ts';
import type { Sandbox, SessionInfo } from '../shared/types.ts';
import { checkObject, readJsonDurable } from './durable.ts';
import { saveJsonSoon } from './writeLane.ts';
import { dryRun, refuseInDryRun } from './dryRun.ts';

const BUSY: SessionInfo['status'][] = ['running', 'starting', 'waiting_permission'];

/** A pending wake as kept in data/wakes.json. */
interface WakeRecord {
  at: number;
  note: string;
  /** The request whose gates' clearing this wake resumes (w1128): it is not delivered once that request is blocked again. */
  resumeOf?: string;
  /** w3715: why it fires before its time (fireEarly), said in its message. */
  early?: string;
  /** w11657: set in a read-only job of the orchestration worker: the turn it starts only reads too. */
  readOnly?: boolean;
  /** w11657: it came due while another turn ran and waits for that one to end (`opening`). */
  held?: boolean;
}

/** Tries to deliver a wake whose session could not be started (the agent limit, the host guard): once a minute. */
const RETRIES = 10;

/** w10772: how long due wakes are delivered before the event loop gets a turn. */
export const WAKE_SLICE = { ms: 50 };

type Pending = { timer: NodeJS.Timeout } & WakeRecord;

/**
 * Timed wake-ups (docs: the wake_me tools). An agent that wants to check back later ends its turn;
 * after N minutes it gets a message with its own note. Plus the orchestrator's optional heartbeat:
 * while any worker is mid-turn, a short "who is busy" message every N minutes.
 * Pending wakes are kept in `file` (data/wakes.json): restore() re-arms them after a restart or a crash,
 * and one that came due while the server was down fires at once.
 */
export class Waker {
  private readonly sessions: SessionManager;
  private readonly store: Store;
  private readonly file?: string;
  private readonly timers = new Map<string, Pending>();
  /**
   * w10772: due wakes waiting for the loop's next turn, in the order they came due. Node runs every due timer in one go, and
   * each delivery starts a turn and saves two files: 3.0 s of a 5.4 s freeze on 2026-12-24. A waiting wake stays in
   * `timers` (and in the file) until it is delivered.
   */
  private due: { sessionId: string; tries: number; wake: Pending }[] = [];
  /** When the running stretch of deliveries ends; undefined: none runs. */
  private sliceEnd?: number;
  clock: () => number = () => performance.now();
  /** Per orchestrator woken by the heartbeat: when it last was, and since when its person's workers are busy. */
  private readonly lastBeat = new Map<string, number>();
  private readonly busySince = new Map<string, number>();
  now: () => number = Date.now;
  /** Called after the pending wakes change (armed, cancelled, fired): the server copies them onto the sessions (w475). */
  onChange?: () => void;
  /**
   * w6768: a due wake nothing can deliver: its session is gone ("is gone"), its computer is away past the grace (awayOf's
   * words), or its retries ran out. Said once per wake; the server records it on the worker's open requests.
   */
  onLost?: (sessionId: string, wake: { at: number; note: string }, why: string) => void;
  /** w6768: "is on beast (offline 2 h 27 min)" while `sessionId`'s computer is away past the grace, else undefined. */
  awayOf?: (sessionId: string) => string | undefined;
  /** w11657: whether `sessionId` is held to reading now (the orchestration worker's read-only job); its wake keeps that. */
  readOnlyNow?: (sessionId: string) => boolean;
  /**
   * w11657: asked before a wake is delivered: what goes in front of its message, or 'later' while it must not join the turn
   * that runs (asked again in a minute; not counted as a failed try).
   */
  opening?: (sessionId: string, readOnly: boolean) => string | 'later';
  /** w6768: the wakes onLost was told of, `${sessionId}@${at}`, so each is said once. */
  private readonly lost = new Set<string>();

  constructor(sessions: SessionManager, store: Store, file?: string) {
    this.sessions = sessions;
    this.store = store;
    this.file = file;
  }

  /**
   * Message `sessionId` with `note` after `minutes` (one pending wake per session: a new one replaces it). A worker's own
   * note keeps 2000 characters; FF Factory's resume of a gate (`max`, w2417) more, so the files a report's request
   * published, which follow the quoted report, are never cut off.
   */
  schedule(sessionId: string, minutes: number, note: string, resumeOf?: string, max = 2000): string {
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 24 * 60) throw new Error('minutes must be between 1 and 1440');
    refuseInDryRun('wake_me');
    this.sessions.get(sessionId);
    const at = this.now() + minutes * 60_000;
    this.arm(sessionId, { at, note: note.trim().slice(0, max), ...(resumeOf ? { resumeOf } : {}), ...(this.readOnlyNow?.(sessionId) ? { readOnly: true } : {}) });
    this.save();
    return `I will message you at ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} (${minutes} min) with your note. End your turn now; that message resumes you.`;
  }

  /** The process is stopping (Agents.close, w3746): every pending wake is disarmed and its file left as it is, for the next start. */
  close() {
    for (const t of this.timers.values()) clearTimeout(t.timer);
    this.timers.clear();
    this.due = [];
  }

  cancel(sessionId: string) {
    const t = this.timers.get(sessionId);
    if (!t) return false;
    clearTimeout(t.timer);
    this.timers.delete(sessionId);
    this.save();
    return true;
  }

  /**
   * w3715: fire a pending wake now, saying why (an idle bench holder whose job let its ticket go: lothsahn, "its wake is due
   * when its background job ends, not on a fixed timer"). False when none is pending.
   */
  fireEarly(sessionId: string, why: string): boolean {
    const t = this.timers.get(sessionId);
    if (!t || t.at <= this.now()) return false;
    this.arm(sessionId, { at: t.at, note: t.note, early: why, ...(t.resumeOf ? { resumeOf: t.resumeOf } : {}), ...(t.readOnly ? { readOnly: true } : {}) }, 0, 0);
    return true;
  }

  pending(sessionId: string) {
    const t = this.timers.get(sessionId);
    return t ? { at: new Date(t.at).toISOString(), note: t.note } : undefined;
  }

  /** Every pending wake, soonest first (the restart report names the idle workers that wait on one). */
  all(): { sessionId: string; at: number; note: string }[] {
    return [...this.timers].map(([sessionId, t]) => ({ sessionId, at: t.at, note: t.note })).sort((a, b) => a.at - b.at);
  }

  /**
   * After a restart: arm the wakes the last server left in the file. One whose time passed while the server
   * was down fires at once, saying how late it is; one for a session that no longer exists fires as lost (w6768).
   * Returns how many were re-armed.
   */
  restore(): number {
    // A dry run (server/dryRun.ts) arms none and leaves the copied file as it is.
    if (!this.file || dryRun()) return 0;
    let saved: Record<string, WakeRecord> = {};
    try {
      saved = readJsonDurable<Record<string, WakeRecord>>(this.file, { check: checkObject }) ?? {};
    } catch {
      return 0; // none, or unreadable
    }
    let n = 0;
    for (const [id, w] of Object.entries(saved)) {
      if (!Number.isFinite(w?.at) || this.timers.has(id)) continue;
      // w6768: a wake whose session is gone is no longer dropped here unsaid: it is armed, and fire() says it lost when due.
      this.arm(id, { at: w.at, note: String(w.note ?? ''), ...(typeof w.resumeOf === 'string' ? { resumeOf: w.resumeOf } : {}), ...(w.readOnly === true ? { readOnly: true } : {}) });
      n++;
    }
    this.save();
    return n;
  }

  private arm(sessionId: string, w: WakeRecord, tries = 0, delay = Math.max(0, w.at - this.now())) {
    const old = this.timers.get(sessionId);
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => this.comeDue(sessionId, tries, wake), delay);
    timer.unref?.();
    const wake: Pending = { timer, ...w };
    this.timers.set(sessionId, wake);
  }

  /** w10772: deliver a due wake now, or on a later turn of the loop when this one's stretch is used up or others wait. */
  private comeDue(sessionId: string, tries: number, wake: Pending) {
    if (this.sliceEnd === undefined) this.openSlice();
    if (this.due.length || this.clock() >= this.sliceEnd!) this.due.push({ sessionId, tries, wake });
    else this.fire(sessionId, tries);
  }

  private openSlice() {
    this.sliceEnd = this.clock() + WAKE_SLICE.ms;
    setImmediate(() => this.nextSlice());
  }

  private nextSlice() {
    this.sliceEnd = undefined;
    if (!this.due.length) return;
    this.openSlice();
    do {
      const { sessionId, tries, wake } = this.due.shift()!;
      // Cancelled, replaced or fired early while it waited: this one is no longer the session's wake.
      if (this.timers.get(sessionId) !== wake) continue;
      try {
        this.fire(sessionId, tries);
      } catch (e) {
        console.error(`wake_me: delivering the check-in of ${sessionId}:`, e);
      }
    } while (this.due.length && this.clock() < this.sliceEnd!);
  }

  private save() {
    this.onChange?.();
    if (!this.file) return;
    const out: Record<string, WakeRecord> = {};
    for (const [id, t] of this.timers) out[id] = { at: t.at, note: t.note, ...(t.resumeOf ? { resumeOf: t.resumeOf } : {}), ...(t.readOnly ? { readOnly: true } : {}) };
    saveJsonSoon(this.file, out, { indent: 2 }, (e) => console.warn('wake_me: could not save the pending wakes:', e.message));
  }

  private fire(sessionId: string, tries: number) {
    if (dryRun()) return;
    const t = this.timers.get(sessionId);
    // fired early (a test, a wake folded in): its own timeout must not fire again later and save into a folder maybe gone (w3746)
    if (t) clearTimeout(t.timer);
    this.timers.delete(sessionId);
    if (!t) return void this.save();
    if (!this.sessions.sessions.has(sessionId)) {
      this.tellLost(sessionId, t, 'is gone');
      return void this.save();
    }
    const late = Math.round((this.now() - t.at) / 60_000);
    const when = late >= 2 ? ` (${late} min late: ${t.held ? 'it waited for a running turn to end' : 'FF Factory was restarting'})` : '';
    const head = t.early ? `Woken early: ${t.early} (it was due at ${new Date(t.at).toISOString().slice(11, 16)}Z)` : `Time is up${when}`;
    const kept = { at: t.at, note: t.note, ...(t.early ? { early: t.early } : {}), ...(t.resumeOf ? { resumeOf: t.resumeOf } : {}), ...(t.readOnly ? { readOnly: true } : {}) };
    try {
      const front = this.opening?.(sessionId, !!t.readOnly) ?? '';
      if (front === 'later') {
        this.arm(sessionId, { ...kept, held: true }, tries, 60_000);
        return void this.save();
      }
      this.sessions.send(sessionId, `${front}[wake_me] ${head}. Your note: ${t.note || '(none)'}`, 'system', undefined, { ops: 'wake', ...(t.resumeOf ? { resumeOf: { work: t.resumeOf, note: t.note } } : {}) });
    } catch (e) {
      // At the agent limit, the host guard says wait, or its machine is offline: try again in a minute, a few times.
      if (tries < RETRIES) return this.arm(sessionId, { ...kept, ...(t.held ? { held: true } : {}) }, tries + 1, 60_000);
      this.store.append(sessionId, { kind: 'system', text: `wake_me could not wake this session: ${(e as Error).message}` });
      // w6768: said after the last retry, never while one may still deliver it (review w6771, S2): its computer away past the
      // grace named as the reason when it is.
      this.tellLost(sessionId, t, this.awayOf?.(sessionId) ?? `could not be woken (${(e as Error).message.slice(0, 160)})`);
    }
    this.save();
  }

  /** w6768: tell onLost once per wake. */
  private tellLost(sessionId: string, t: WakeRecord, why: string) {
    const key = `${sessionId}@${t.at}`;
    if (this.lost.has(key)) return;
    this.lost.add(key);
    try {
      this.onLost?.(sessionId, { at: t.at, note: t.note }, why);
    } catch (e) {
      console.warn(`wake_me: recording the lost check-in of ${sessionId}: ${(e as Error).message}`);
    }
  }

  // ---------------------------------------------------------------- the heartbeat

  /**
   * Called every minute for each orchestrator whose person turned the heartbeat on (docs/orchestrators.md): wakes it
   * with the busy list when a beat is due. `mine` picks that person's workers (default: every worker); `extra` adds a
   * line (the intake's: Discord and FFBox requests waiting for approval or for this person, docs/intake.md).
   */
  heartbeat(orchestratorId: string | undefined, minutes: number | null | undefined, describe: (s: SessionInfo) => string, mine: (s: SessionInfo) => boolean = () => true, extra: () => string = () => '') {
    if (!orchestratorId || dryRun()) return;
    const busy = [...this.store.sessions.values()].filter((s) => s.kind === 'worker' && BUSY.includes(s.status) && mine(s));
    const now = this.now();
    if (!busy.length) {
      this.busySince.delete(orchestratorId);
      return;
    }
    if (!this.busySince.has(orchestratorId)) this.busySince.set(orchestratorId, now);
    if (!minutes) return;
    const since = Math.max(this.lastBeat.get(orchestratorId) ?? 0, this.busySince.get(orchestratorId)!);
    if (now - since < minutes * 60_000) return;
    const orch = this.store.sessions.get(orchestratorId);
    if (!orch || BUSY.includes(orch.status)) return; // it is working already; next minute
    this.lastBeat.set(orchestratorId, now);
    const lines = busy.map((s) => `- ${describe(s)}`);
    const more = extra();
    if (more) lines.push(more);
    try {
      this.sessions.send(orchestratorId, `[heartbeat] ${busy.length} worker(s) busy:\n${lines.join('\n')}\nPost the user a one-line status (what each is doing, anything stuck or waiting on them). No tool calls needed unless something looks wrong.`, 'system');
    } catch {
      // the orchestrator could not be started; try at the next beat
    }
  }
}

/** One line per busy worker for the heartbeat: where, what, for how long, last word. */
export function describeBusy(s: SessionInfo, where: { sandbox?: Sandbox; machine?: string }, now = Date.now()): string {
  const place = where.sandbox ? `in ${where.sandbox.id}` : where.machine ? `on ${where.machine}` : '';
  // A person must act (w643): Waiting on input, the one wait a person answers.
  const state = s.status === 'waiting_permission' ? 'WAITING ON INPUT (a permission)' : `${s.status}${s.statusDetail ? ` (${s.statusDetail})` : ''}`;
  return `${s.id} "${s.title}" ${place}: ${state}, ${activityLine(s, now)}, ${s.turns} turns, $${s.costUsd.toFixed(2)}`;
}

/**
 * "last activity N min ago", or "in a long command: Bash (N min)" while one of its tool calls runs longer
 * than a minute (a foreground build or wait loop is work, not silence).
 */
export function activityLine(s: Pick<SessionInfo, 'lastActivityAt' | 'activeTool' | 'status'>, now = Date.now()): string {
  const mins = (t: string) => Math.max(0, Math.round((now - Date.parse(t)) / 60_000));
  const busy = s.status === 'running' || s.status === 'starting' || s.status === 'waiting_permission';
  if (busy && s.activeTool && now - Date.parse(s.activeTool.since) >= 60_000) return `in a long command: ${s.activeTool.name} (${mins(s.activeTool.since)} min)`;
  return `last activity ${mins(s.lastActivityAt)} min ago`;
}

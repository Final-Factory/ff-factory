/**
 * External priority-lowering (`ci_first`) and process-suspension (`bench_quiet`) events recorded by a machine's daemon
 * (w9269). Surfaced in two ways so a worker can tell an external pause or throttle from a real hang:
 * 1. Inline in the affected session's next tool result (`machine/agentHost.ts` `note` -> `server/workerCapNotes.ts`).
 * 2. Durably in `portal_logs` (`source: "process_throttle"`, filterable by machine, time window, and session id), so
 *    any worker (Claude Code, Antigravity, Codex, or a follow-up investigator) can inspect when its processes were
 *    lowered or suspended.
 */

export interface ProcessThrottleProc {
  pid: number;
  image: string;
}

export interface ProcessThrottleEvent {
  /** ISO-8601 UTC timestamp when the action happened. */
  at: string;
  /** Which daemon mechanism acted. */
  source: 'ci_first' | 'bench_quiet';
  /** What happened to the session's processes. */
  action: 'lowered' | 'raised' | 'suspended' | 'resumed';
  /** Affected worker session id. */
  session: string;
  /** Affected processes (pid and image name, capped at MAX_THROTTLE_PROCS; game servers and players first, throttleProcs). */
  procs: ProcessThrottleProc[];
  /** w10355: how many processes were affected, when `procs` was cut. */
  total?: number;
  /** w10355: how long the longest of them had been lowered or suspended, for `raised` and `resumed` events. */
  ms?: number;
  /** Target priority class name for `ci_first` events: "BelowNormal" when lowered; "Normal" when a live game process was raised. */
  priority?: string;
  /** Bench ticket id (e.g. "t00002321") for `bench_quiet` events. */
  ticket?: string;
  /** Short human-readable reason (e.g. "CI job(s) running", "the turn ended", "paused 15 min, the cap"). */
  why?: string;
}

export const MAX_THROTTLE_PROCS = 12;
export const THROTTLE_LOG_FILE = 'throttle-log.jsonl';

/** Game servers first, then other game processes, then build tools: a cut list still names what a playtest feels. */
function rank(image: string): number {
  if (/^ffu-server/i.test(image)) return 0;
  return /^(ffu|ffu-bots[\w-]*|finalfactory)(\.exe)?$/i.test(image) ? 1 : 2;
}

/** w10355: an event's `procs` (capped, game processes first) and, when that cut some, `total`. */
export function throttleProcs(all: readonly ProcessThrottleProc[]): Pick<ProcessThrottleEvent, 'procs' | 'total'> {
  const procs = [...all].sort((a, b) => rank(a.image) - rank(b.image)).slice(0, MAX_THROTTLE_PROCS);
  return { procs, ...(all.length > procs.length ? { total: all.length } : {}) };
}

const countOf = (e: ProcessThrottleEvent) => Math.max(e.total ?? 0, e.procs.length);

function procList(e: ProcessThrottleEvent, cap = 8): string {
  const head = e.procs.slice(0, cap).map((p) => `${p.pid} ${p.image}`).join(', ');
  const more = countOf(e) - Math.min(cap, e.procs.length);
  return more > 0 ? `${head}, ... (+${more} more)` : head;
}

function span(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** Concise one-line notice delivered to the affected session's next tool result (w9269). */
export function formatThrottleNote(e: ProcessThrottleEvent): string {
  const n = countOf(e);
  const list = e.procs.length ? `: ${procList(e)}` : '';
  const after = e.ms !== undefined ? ` after up to ${span(e.ms)}` : '';
  const why = e.why ? ` (${e.why})` : '';
  if (e.source === 'ci_first') {
    if (e.action === 'lowered') {
      const prio = e.priority ?? 'BelowNormal';
      return `[FF Factory] ${e.at}: ci first lowered ${n} of your process(es) to ${prio}${why}${list}. Your processes still run at lower priority than CI, so timings may be slower than normal.`;
    }
    return `[FF Factory] ${e.at}: ci first raised ${n} of your process(es) ${e.priority ? `to ${e.priority}` : 'back to their previous priority'}${after}${why}${list}.`;
  }
  const ticket = e.ticket ? ` (${e.ticket})` : '';
  if (e.action === 'suspended') {
    return `[FF Factory] ${e.at}: bench quiet${ticket} suspended ${n} of your process(es)${why}${list}. Delays or timeouts during this window are from this external pause, not a hang.`;
  }
  return `[FF Factory] ${e.at}: bench quiet${ticket} resumed ${n} of your process(es)${after}${why}${list}.${e.ms !== undefined ? ' They did not run in that time: leave it out of timings, tick rates and soak lengths.' : ''}`;
}

/** One grep-friendly line for `portal_logs` (`source: "process_throttle"`). */
export function formatThrottleLogLine(machine: string, e: ProcessThrottleEvent): string {
  const list = e.procs.length ? `: ${procList(e, MAX_THROTTLE_PROCS)}` : '';
  const detail = [
    e.priority ? `to=${e.priority}` : '',
    e.ticket ? `ticket=${e.ticket}` : '',
    e.ms !== undefined ? `after=${Math.round(e.ms / 1000)}s` : '',
    e.why ? `(${e.why})` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `[${e.at}] ${machine} session=${e.session} ${e.source} ${e.action} ${countOf(e)} proc(s)${detail ? ` ${detail}` : ''}${list}`;
}

/** Validate and clamp a wire/file event before storing or formatting. */
export function sanitizeThrottleEvent(raw: unknown): ProcessThrottleEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const at = typeof r.at === 'string' && !Number.isNaN(Date.parse(r.at)) ? r.at : undefined;
  const source = r.source === 'ci_first' || r.source === 'bench_quiet' ? r.source : undefined;
  const action =
    r.action === 'lowered' || r.action === 'raised' || r.action === 'suspended' || r.action === 'resumed'
      ? r.action
      : undefined;
  const session = typeof r.session === 'string' && r.session.trim() ? r.session.trim().slice(0, 64) : undefined;
  if (!at || !source || !action || !session) return undefined;
  const rawProcs = Array.isArray(r.procs) ? r.procs : [];
  const procs: ProcessThrottleProc[] = [];
  for (const p of rawProcs) {
    if (procs.length >= MAX_THROTTLE_PROCS) break;
    if (!p || typeof p !== 'object') continue;
    const pid = Number((p as Record<string, unknown>).pid);
    const image = String((p as Record<string, unknown>).image ?? '?').slice(0, 80);
    if (Number.isInteger(pid) && pid > 0) procs.push({ pid, image });
  }
  const total = Number.isInteger(r.total) && (r.total as number) > procs.length ? (r.total as number) : undefined;
  const ms = typeof r.ms === 'number' && Number.isFinite(r.ms) && r.ms >= 0 ? r.ms : undefined;
  const priority = typeof r.priority === 'string' && r.priority ? r.priority.slice(0, 32) : undefined;
  const ticket = typeof r.ticket === 'string' && r.ticket ? r.ticket.slice(0, 32) : undefined;
  const why = typeof r.why === 'string' && r.why ? r.why.slice(0, 160) : undefined;
  return {
    at,
    source,
    action,
    session,
    procs,
    ...(total !== undefined ? { total } : {}),
    ...(ms !== undefined ? { ms } : {}),
    ...(priority ? { priority } : {}),
    ...(ticket ? { ticket } : {}),
    ...(why ? { why } : {}),
  };
}

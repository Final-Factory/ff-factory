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
  /** Affected processes (pid and image name, capped at MAX_THROTTLE_PROCS). */
  procs: ProcessThrottleProc[];
  /** Target priority class name (e.g. "BelowNormal") for `ci_first` lowered events. */
  priority?: string;
  /** Bench ticket id (e.g. "t00002321") for `bench_quiet` events. */
  ticket?: string;
  /** Short human-readable reason (e.g. "CI job(s) running", "the turn ended", "paused 15 min, the cap"). */
  why?: string;
}

export const MAX_THROTTLE_PROCS = 12;
export const THROTTLE_LOG_FILE = 'throttle-log.jsonl';

function procList(procs: readonly ProcessThrottleProc[], cap = 8): string {
  const head = procs.slice(0, cap).map((p) => `${p.pid} ${p.image}`).join(', ');
  return procs.length > cap ? `${head}, ... (+${procs.length - cap} more)` : head;
}

/** Concise one-line notice delivered to the affected session's next tool result (w9269). */
export function formatThrottleNote(e: ProcessThrottleEvent): string {
  const n = e.procs.length;
  const list = n ? `: ${procList(e.procs)}` : '';
  const why = e.why ? ` (${e.why})` : '';
  if (e.source === 'ci_first') {
    if (e.action === 'lowered') {
      const prio = e.priority ?? 'BelowNormal';
      return `[FF Factory] ${e.at}: ci first lowered ${n} of your process(es) to ${prio}${why}${list}. Your processes still run at lower priority than CI, so timings may be slower than normal.`;
    }
    return `[FF Factory] ${e.at}: ci first raised ${n} of your process(es) back to their previous priority${why}${list}.`;
  }
  const ticket = e.ticket ? ` (${e.ticket})` : '';
  if (e.action === 'suspended') {
    return `[FF Factory] ${e.at}: bench quiet${ticket} suspended ${n} of your process(es)${why}${list}. Delays or timeouts during this window are from this external pause, not a hang.`;
  }
  return `[FF Factory] ${e.at}: bench quiet${ticket} resumed ${n} of your process(es)${why}${list}.`;
}

/** One grep-friendly line for `portal_logs` (`source: "process_throttle"`). */
export function formatThrottleLogLine(machine: string, e: ProcessThrottleEvent): string {
  const list = e.procs.length ? `: ${procList(e.procs, MAX_THROTTLE_PROCS)}` : '';
  const detail = [
    e.priority ? `to=${e.priority}` : '',
    e.ticket ? `ticket=${e.ticket}` : '',
    e.why ? `(${e.why})` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `[${e.at}] ${machine} session=${e.session} ${e.source} ${e.action} ${e.procs.length} proc(s)${detail ? ` ${detail}` : ''}${list}`;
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
  const priority = typeof r.priority === 'string' && r.priority ? r.priority.slice(0, 32) : undefined;
  const ticket = typeof r.ticket === 'string' && r.ticket ? r.ticket.slice(0, 32) : undefined;
  const why = typeof r.why === 'string' && r.why ? r.why.slice(0, 160) : undefined;
  return {
    at,
    source,
    action,
    session,
    procs,
    ...(priority ? { priority } : {}),
    ...(ticket ? { ticket } : {}),
    ...(why ? { why } : {}),
  };
}

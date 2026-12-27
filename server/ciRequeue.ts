/**
 * w10890: put a CI wait that merges on green back as its worker last set it, for one FF Factory cleared though the worker
 * could not run: on 2026-12-23 nine ffu pull requests held back in the CI queue lost their wait at 6 h with their workers'
 * computer on hold, and a wait gone takes its merge on green, its report and its place in the queue with it. The worker's own
 * blocked_on call is in its transcript, so the wait is set again word for word, through every check blocked_on makes; the
 * queue still remembers its cancel (CANCEL_MEMORY_MS) and gives the place back.
 */
import type { TranscriptEvent } from '../shared/types.ts';
import { prRefOf } from '../shared/blockers.ts';

export interface ArmedWait {
  ref: string;
  head: string;
  report: string;
  what: string;
  /** When the worker set it. */
  at: string;
}

const strings = (x: unknown): string[] => (Array.isArray(x) ? x.map(String) : []);

/**
 * The merge-on-green CI wait worker `sid`'s transcript ends on for request `id`, or why there is none: its last blocked_on for
 * that request must have been taken and must arm one pull request's CI, with nothing sent to it since but notices of FF
 * Factory's own that it answered with the same wait.
 */
export function lastArmedWait(events: readonly TranscriptEvent[], id: string): ArmedWait | { why: string } {
  const i = events.findLastIndex((e) => {
    if (e.kind !== 'tool_use' || !/(^|__)blocked_on$/.test(e.name)) return false;
    const req = (e.input as { request?: unknown } | undefined)?.request;
    return typeof req !== 'string' || !req.trim() || req.trim().toLowerCase() === id.toLowerCase();
  });
  const call = events[i];
  if (call?.kind !== 'tool_use') return { why: 'its worker never called blocked_on' };
  const a = (call.input ?? {}) as Record<string, unknown>;
  const prs = strings(a.prs);
  const report = typeof a.merge_on_green === 'string' ? a.merge_on_green.trim() : '';
  const head = typeof a.head === 'string' ? a.head.trim().toLowerCase() : '';
  const ref = prs.length === 1 && /^\s*ci:/i.test(prs[0]) ? prRefOf(prs[0].replace(/^\s*ci:\s*/i, '')) : undefined;
  const others = [a.requests, a.reports, a.deploys].some((x) => strings(x).length) || a.disk === true;
  if (!ref || others) return { why: "its worker's last wait was not on one pull request's CI alone" };
  if (!report || !head) return { why: `its worker's last wait on ${ref} left no merge on green: the merge is the worker's own` };
  const after = events.slice(i + 1);
  const answer = after.find((e) => e.kind === 'tool_result' && e.toolUseId === call.toolUseId);
  if (answer?.kind !== 'tool_result' || answer.isError) return { why: `its worker's last blocked_on for ${ref} was refused or never answered` };
  // FF Factory's own notice ("ffu files shared with work in flight", w5197) that the worker answered by naming this same wait
  // changed nothing: six of the ten waits lost on 2026-12-23 had one. A person's or an orchestrator's message always counts.
  const stands = `${id}: still open: blocked on CI on ${ref}`.toLowerCase();
  const kept = after.findLastIndex((e) => e.kind === 'result' && e.text.toLowerCase().split(/\r?\n/).some((l) => l.trim() === stands));
  if (after.some((e, n) => e.kind === 'user' && (e.from !== 'system' || n > kept))) return { why: `its worker was sent a message after it set the wait on ${ref} (${call.t}), so the wait may not be what it wants now` };
  return { ref, head, report, what: typeof a.what === 'string' && a.what.trim() ? a.what.trim() : `CI on ${ref}`, at: call.t };
}

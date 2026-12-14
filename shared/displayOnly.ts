// Display-only harness notices for personal orchestrators (w9224).
//
// Routine status notices that need no orchestrator action (e.g. [dispatch] started/queued/blocked/CI-unblocked,
// status-only [worker update]s, routine [ledger cleanup], [intake auto-closed]) go straight into the person's chat feed
// as plain system lines without waking their orchestrator, and are batched into a compact digest delivered at the
// orchestrator's next real turn.
//
// This rule is a single shared code path for EVERY personal orchestrator (every person, every project, hub and cells)
// with no per-person config. It fails open: anything uncertain, actionable, or that quiet chat says always shows wakes
// the orchestrator as before. No server-only imports so shared tests and bundles can load it cleanly.

import { parseNotice } from './notices.ts';
import { alwaysShowsNotice } from './quietTurns.ts';
import { parseReaction } from './replies.ts';

export interface NoticeRouting {
  /** True when the notice skips waking the personal orchestrator (shown as a plain system line + batched in digest). */
  displayOnly: boolean;
  /** Short category/reason for diagnostics and tests. */
  reason: string;
  /** Compact one-line summary for the orchestrator's next-turn digest (present when displayOnly is true). */
  digestLine?: string;
}

/** Heading of the batched digest injected into a personal orchestrator's next real turn. */
export const DISPLAY_DIGEST_MARK = '[digest of routine updates shown in chat since your last turn]';

/** Maximum digest lines kept per personal orchestrator before older ones are summarized as an omitted count. */
export const MAX_DISPLAY_DIGEST = 40;

/** Maximum character length of a single digest line. */
export const MAX_DIGEST_LINE_CHARS = 220;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Dispatch head verdicts that MUST wake the orchestrator. */
const DISPATCH_HEAD_MUST_WAKE =
  /^(?:a question\b|stalled:|may wait forever:|handed to you\b|declined\b|rejected\b|cancelled\b|closed as done\b|failed\b)/i;

/** Inline phrases anywhere in a [dispatch] notice that MUST wake the orchestrator. */
const DISPATCH_BODY_MUST_WAKE =
  /\b(?:answered its question|is a repeat, so reject it|coming back online)\b|which cannot clear while the portal's automatic deploy waits/i;

/** Dispatch head verdicts (after `[dispatch] wNNN "title": `) that are purely informational status. */
const DISPATCH_DISPLAY_ONLY =
  /^(?:started worker |sent to (?:worker |FFBox )|linked to |queued for capacity\b|blocked on |unblocked: it waited on (?:CI\b|w\d+\b|portal deploy\b|PR\b|[^,;\n]*\bPR #\d+|Final-Factory\/|disk\b|usage\b|vault-)|the deploy happened \(.+\); its worker \S+ carries on with its step after it|merged into w\d+\b)/;

/** Worker update final messages that MUST wake the orchestrator (never display-only). */
const WORKER_UPDATE_MUST_WAKE =
  /\b(?:DONE:|SUPERSEDED:|PERF-ESCALATION|failed|failure|error|crash(?:ed)?|stalled|quota|rate limit|usage limit|refused|denied|permission|waiting on (?:you|lothsahn|ben|a person|the orchestrator|orchestrator|approval|input)|needs (?:you|approval|input|a person|human|the orchestrator))\b|[⚠?]/i;

/** Published review/attachment notes appended by Agents.publishedFilesNote — always wake so the orchestrator can relay/review. */
const PUBLISHED_FILES_TRAILER = /\n(?:Published|Review|Attached|Look at)[^\n]*:|\batt_[a-z0-9]{6,}\b/i;

/** A single routine `still open:` status line from a worker waiting on a non-person gate/check-in. */
const ROUTINE_STILL_OPEN_LINE =
  /^w\d+:\s*still open:\s*(?:blocked on (?:CI|PR|w\d+|its |the |check-in|deploy|build)|waiting (?:on|for) (?:CI|PR|w\d+|check-in|deploy|build|merge|the follow-up)|check-in set|running)\b/i;

/** Ledger cleanup notices that MUST wake the orchestrator (escalated, stalled, attention, error). */
const LEDGER_CLEANUP_MUST_WAKE = /\b(?:escalated to you|stalled|for your attention|needs a person|failed|error)\b/i;

/**
 * Classify a harness notice headed for a personal orchestrator.
 * Fail-open: returns `{ displayOnly: false }` unless the notice matches an explicit, safe display-only pattern.
 */
export function classifyOrchestratorNotice(text: string): NoticeRouting {
  const trimmed = text.trim();
  if (!trimmed) return { displayOnly: false, reason: 'empty' };

  // Hard wake guards (checked first, never overridden):
  if (parseReaction(trimmed)) return { displayOnly: false, reason: 'reaction' };
  if (alwaysShowsNotice(trimmed)) return { displayOnly: false, reason: 'always-shows' };
  if (parseNotice(trimmed).attention) return { displayOnly: false, reason: 'attention' };

  // 1. Routine [dispatch] status notices
  const dm = /^\[dispatch\] (w\d+) "(.+?)": ([\s\S]*)$/.exec(trimmed);
  if (dm) {
    const [, workId, title, rest] = dm;
    const head = rest.split('\n')[0].trim();
    if (DISPATCH_HEAD_MUST_WAKE.test(head) || DISPATCH_BODY_MUST_WAKE.test(rest)) return { displayOnly: false, reason: 'dispatch-actionable' };
    if (DISPATCH_DISPLAY_ONLY.test(head)) {
      const digestLine = clip(`[dispatch] ${workId} "${clip(title, 60)}": ${oneLine(head)}`, MAX_DIGEST_LINE_CHARS);
      return { displayOnly: true, reason: 'dispatch-status', digestLine };
    }
    return { displayOnly: false, reason: 'dispatch-other' };
  }

  // 2. Status-only [worker update] notices (non-empty short routine `still open:` lines only)
  const wm = /^\[worker update\] (.+?) finished a turn\. Its final message:\s*([\s\S]*)$/.exec(trimmed);
  if (wm) {
    const [, who, rawBody] = wm;
    const body = rawBody.trim();
    if (!body) return { displayOnly: false, reason: 'worker-update-empty' };
    if (body.length > 400) return { displayOnly: false, reason: 'worker-update-long' };
    if (PUBLISHED_FILES_TRAILER.test(rawBody)) return { displayOnly: false, reason: 'worker-update-files' };
    if (WORKER_UPDATE_MUST_WAKE.test(body)) return { displayOnly: false, reason: 'worker-update-actionable' };
    const lines = body
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 0 && lines.every((l) => ROUTINE_STILL_OPEN_LINE.test(l))) {
      const digestLine = clip(`[worker update] ${oneLine(who)}: ${oneLine(lines.join('; '))}`, MAX_DIGEST_LINE_CHARS);
      return { displayOnly: true, reason: 'worker-update-status', digestLine };
    }
    return { displayOnly: false, reason: 'worker-update-substantive' };
  }

  // 3. Routine [intake auto-closed] notices
  if (/^\[intake auto-closed\] /.test(trimmed)) {
    return { displayOnly: true, reason: 'intake-auto-closed', digestLine: clip(oneLine(trimmed), MAX_DIGEST_LINE_CHARS) };
  }

  // 4. Routine [ledger cleanup] notices (no stalled / escalated / attention items)
  if (/^\[ledger cleanup\] /.test(trimmed)) {
    if (LEDGER_CLEANUP_MUST_WAKE.test(trimmed)) return { displayOnly: false, reason: 'ledger-cleanup-actionable' };
    return { displayOnly: true, reason: 'ledger-cleanup-status', digestLine: clip(oneLine(trimmed), MAX_DIGEST_LINE_CHARS) };
  }

  // Default: fail open and wake the orchestrator.
  return { displayOnly: false, reason: 'default-wake' };
}

/** Format a compact digest block for the orchestrator's next real turn. Returns empty string when there are no entries. */
export function formatDisplayDigest(entries: readonly string[], omitted = 0): string {
  if (!entries.length && omitted <= 0) return '';
  const lines = [
    `${DISPLAY_DIGEST_MARK} (data only, already shown to the user as system lines; no reply needed unless relevant):`,
    ...(omitted > 0 ? [`- (+${omitted} earlier routine update${omitted === 1 ? '' : 's'} omitted)`] : []),
    ...entries.map((e) => `- ${e}`),
  ];
  return lines.join('\n');
}

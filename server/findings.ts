import { WORK_OPEN, type WorkFinding, type WorkItem } from '../shared/types.ts';

/**
 * A request's "Findings / outcome" record (w3706, docs/orchestrators.md "Findings and outcome"). lothsahn: "every time
 * a worker finishes the ledger gets updated for a workitem about its findings or outcomes before the workitem is closed.
 * That way you can look things up quickly without the full transcript".
 *
 * The server keeps it; workers write nothing new. Every report a worker ends a turn with is kept whole (FINDING_CHARS)
 * on the requests that turn was on (Orchestrators.workerTurnEnded), so a moved request keeps the earlier worker's
 * findings, and the "Latest:" line and the log (cut at 200 and 300 characters) stop being the only record. Every close,
 * whatever made it (a DONE, a SUPERSEDED, a person's close, the ledger cleanup, a merged PR, a merge into another
 * request), writes the final outcome in Store.putWork (settleOutcome), the one place a work item is saved: the close
 * note, plus the last worker's report when the note does not already hold it. list_work with an id and read_work show
 * both in full.
 */

/**
 * One worker report as kept: its head, which carries the TL;DR the worker prompt asks for, and its tail (FINDING_TAIL).
 * w8662 (lothsahn: "it cuts reviewers' lists"): 3,000 cut a reviewer's numbered findings and a long DONE report in the
 * middle; 6,000 keeps them whole.
 */
export const FINDING_CHARS = 6_000;
/**
 * The tail a report longer than FINDING_CHARS keeps beside its head (w8662): its DONE, still-open and Learned lines come
 * last, and the hand-over flag (handedAway) reads the request's still-open line there. Cut at 3,000 from the head, a long
 * report lost exactly that line: its rescue session let the request go (the release reads the whole report) and nothing
 * was flagged (w8545 review 7).
 */
export const FINDING_TAIL = 800;
/**
 * How far back the kept tail may reach (PR #2042 review): to the first request status line (still open, paused, DONE) in the
 * report's last FINDING_TAIL_MAX characters, so a long Learned line after it, or a long still-open line, keeps it whole; else
 * to a line start in the last FINDING_TAIL. personWaitIn reads the same last 2,000 characters.
 */
export const FINDING_TAIL_MAX = 2_000;
const STATUS_LINE = /^[^\n]*\b(?:w\d+:\s*(?:still open|paused)\b|DONE:\s*w\d+)/im;
/** The whole record's worker reports (a few KB a request; work.json keeps up to 2000 closed ones). */
export const FINDINGS_CHARS = 15_000;
/** An older report shrinks to this much of its head before any report is dropped. */
export const FINDING_HEAD = 600;
/** The last worker report the outcome quotes when the close note does not hold it. */
const OUTCOME_REPORT_CHARS = 2_500;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/** A report cut to FINDING_CHARS: its head, a marker, and its last lines (FINDING_TAIL, from a line start). */
const clipReport = (s: string) => {
  if (s.length <= FINDING_CHARS) return s;
  const far = s.slice(-FINDING_TAIL_MAX);
  const start = far.slice(far.indexOf('\n') + 1); // from a line start
  const status = STATUS_LINE.exec(start);
  const end = s.slice(-FINDING_TAIL);
  let tail = status ? start.slice(status.index) : end.includes('\n') ? end.slice(end.indexOf('\n') + 1) : end;
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1); // never half a surrogate pair
  const mark = '\n…\n';
  let head = s.slice(0, FINDING_CHARS - tail.length - mark.length);
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return `${head}${mark}${tail}`;
};
const size = (fs: readonly WorkFinding[]) => fs.reduce((n, f) => n + f.text.length, 0);
const isClosed = (w: WorkItem) => !!w.status && !WORK_OPEN.includes(w.status) && w.status !== 'stalled';

/** The requests a turn's report is about: the ones it names among those it was on, else all of them. */
export function findingTargets<T extends Pick<WorkItem, 'id'>>(items: readonly T[], text: string): T[] {
  const named = new Set([...text.matchAll(/\bw\d+\b/gi)].map((m) => m[0].toLowerCase()));
  const hit = items.filter((w) => named.has(w.id.toLowerCase()));
  return hit.length ? hit : [...items];
}

/**
 * Keep a worker's report on `w` (false when there is nothing new to keep: an empty report, or the same one again). The
 * newest report stays whole; older ones shrink to their heads, then the oldest go, each worker's first one last.
 */
export function recordFinding(w: WorkItem, by: string, text: string, now = new Date()): boolean {
  const body = text.trim();
  if (!body) return false;
  const kept = clipReport(body);
  const list = (w.findings ??= []);
  const last = list.at(-1);
  if (last && last.by === by && last.text === kept) return false;
  list.push({ at: now.toISOString(), by, text: kept, ...(body.length > kept.length ? { chars: body.length } : {}) });
  fitFindings(list);
  return true;
}

/** Bring the record under FINDINGS_CHARS: shrink older reports to their heads, then drop the oldest. */
export function fitFindings(list: WorkFinding[]) {
  for (let i = 0; i < list.length - 1 && size(list) > FINDINGS_CHARS; i++) {
    const f = list[i]!;
    if (f.text.length <= FINDING_HEAD) continue;
    f.chars ??= f.text.length;
    f.text = clip(f.text, FINDING_HEAD);
  }
  while (size(list) > FINDINGS_CHARS && list.length > 1) {
    // A worker's first report holds what it found first (the cause, the measurement): it goes after its later ones.
    const later = list.findIndex((f, i) => i < list.length - 1 && list.slice(0, i).some((e) => e.by === f.by));
    list.splice(later >= 0 ? later : 0, 1);
  }
}

/**
 * The final outcome of a closed request, written on every save of it (Store.putWork), so no close goes without one: the
 * note it was closed with and, when that does not already hold it, the last worker report (a DONE keeps only its first
 * line as the note; the cleanup's and a person's close notes say why it closed, not what was found). A reopened request
 * moves its old outcome into the reports, so a second close writes a new one and the first stays readable.
 */
export function settleOutcome(w: WorkItem, now = new Date()) {
  if (isClosed(w)) {
    const text = outcomeText(w);
    const same = !!w.finalOutcome && w.finalOutcome.status === w.status;
    if (same && w.finalOutcome!.text === text) return;
    w.finalOutcome = { at: same ? w.finalOutcome!.at : now.toISOString(), status: w.status, text };
    return;
  }
  if (!w.finalOutcome || w.status === 'stalled') return;
  const o = w.finalOutcome;
  delete w.finalOutcome;
  (w.findings ??= []).push({ at: o.at, by: 'ledger', text: clip(`Closed as ${o.status}, then reopened. Its outcome then: ${o.text}`, FINDING_CHARS) });
  fitFindings(w.findings);
}

function outcomeText(w: WorkItem): string {
  const note = (w.mergedInto && !w.outcome ? `merged into ${w.mergedInto}` : (w.outcome ?? '')).trim();
  const last = [...(w.findings ?? [])].reverse().find((f) => f.by !== 'ledger');
  if (!last || note.includes(last.text)) return note || `closed as ${w.status}`;
  const quoted = clip(last.text, OUTCOME_REPORT_CHARS);
  return `${note || `closed as ${w.status}`}\n\nThe last worker report (worker ${last.by}, ${stamp(last.at)}):\n${quoted}`;
}

const stamp = (at: string) => at.slice(0, 16).replace('T', ' ');

/**
 * How much of one worker's newest reports the short record prints whole (w10887): a short "blocked on CI" turn end never
 * hides the report before it, which is printed too until this many characters of that worker's have been.
 */
export const FINDING_WHOLE = 1_200;
/** What an older report's one line quotes of its opening, and of its closing status line. */
const FINDING_LINE = 160;

/** An older report in one line: how it opens and, when it says so, how it left the request (still open on what, DONE). */
function reportGist(text: string): string {
  const rows = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const first = rows[0] ?? '';
  const status = [...rows].reverse().find((l) => STATUS_LINE.test(l));
  return `${clip(first, FINDING_LINE)}${status && status !== first ? ` … ${clip(status, FINDING_LINE)}` : ''}`;
}

/**
 * The record as printed: the outcome, then the worker reports newest first, each whole as kept. Empty when there is
 * nothing yet (a request older than w3706 shows its Latest line and log as before).
 *
 * `short` (w10887) is what list_work with an id prints a coordinator without full_log: each worker's newest report whole
 * (FINDING_WHOLE), its older ones a line each. Six progress reports of one worker were most of a 7,000 token answer, and
 * that call was the largest part of what fills a coordinator's context. What the ledger wrote (an earlier outcome) stays
 * whole. Workers' read_work prints everything.
 */
export function findingsLines(w: WorkItem, indent = '  ', short = false): string[] {
  const fs = w.findings ?? [];
  const o = w.finalOutcome;
  if (!fs.length && !o) return [];
  const block = (text: string, pad: string) => text.split('\n').map((l) => (l ? `${pad}${l}` : '')).join('\n');
  const lines = [`Findings / outcome (w3706: kept across its workers; the outcome, then ${fs.length} worker report${fs.length === 1 ? '' : 's'}, newest first):`];
  if (o) lines.push(`${indent}Outcome (${o.status}, ${stamp(o.at)}):`, block(o.text, indent + indent));
  const shown = new Map<string, number>();
  let folded = 0;
  for (const f of [...fs].reverse()) {
    const before = shown.get(f.by) ?? 0;
    shown.set(f.by, before + f.text.length);
    const gist = short && f.by !== 'ledger' && before >= FINDING_WHOLE ? reportGist(f.text) : undefined;
    if (gist !== undefined && gist.length < f.text.trim().length) {
      folded++;
      lines.push(`${indent}${stamp(f.at)} worker ${f.by}, in short: ${gist}`);
      continue;
    }
    const cut = f.chars ? ` (the first ${f.text.length} of ${f.chars} characters)` : '';
    const who = f.by === 'ledger' ? 'the ledger' : `worker ${f.by}`;
    lines.push(`${indent}${stamp(f.at)} ${who}${cut}:`, o && o.text.includes(f.text) ? `${indent}${indent}(quoted in the outcome above)` : block(f.text, indent + indent));
  }
  if (folded) lines.push(`${indent}(${folded} older report${folded === 1 ? '' : 's'} in short; full_log: true prints ${folded === 1 ? 'it' : 'them'} whole)`);
  return lines;
}

// A repo-wide CI hold (w7945; docs/orchestrators.md "A repo-wide CI hold"). On 2026-12-03 at about 15:53Z lothsahn had about
// 30 queued Final-Factory/ffu PR runs cancelled so #1605, #1606 and #1607 would go first ("then re-run them"). The portal's
// CI wait took each cancelled run for a finished one ("1 of 1 workflow runs failed (ci: cancelled)"), woke its worker, and
// the workers re-ran or re-dispatched their CI, undoing the cancel; several woke twice. A note on one request reached only
// that request's workers, so the dispatcher blocked about 15 requests one by one.
//
// A hold says "PR CI on <repo> waits for PRs X, Y, Z merging", with who set it and why. While it holds, every request Blocked
// on CI in that repo (but CI on the hold's own PRs) waits for those PRs instead: its CI gates are set aside (WorkItem.ciHeld)
// and pr gates marked `ciHold` stand in for them, which never clear by themselves. When the hold clears (every PR merged or
// closed, lifted, lapsed, or its request closed), each held request gets its CI wait back, one every CI_HOLD_STAGGER_MS, with
// `afterHold`: a reading of only cancelled runs then holds it CI_RERUN_WAIT_MS for the owner's re-run, and only after that
// wakes its worker, once, to re-run them itself (shared/blockers.ts, the ci verdict).
import type { CiHold, WorkBlocker } from '../shared/types.ts';
import type { PrState } from './blockerWatch.ts';
import { CI_RERUN_WAIT_MS } from '../shared/blockers.ts';
import { repoTrunkName, trunkHoldClears, trunkHoldLine, trunkHoldTold, trunkLiftText } from './trunkHold.ts';
import { repoCi } from './repoCi.ts';

/**
 * w9701: a hold that waits for the trunk, not for pull requests: FF Factory's own while the trunk does not build
 * ('trunk-red'), or an operator's mass merge. When it clears its held requests go back into the CI queue at their old place, which
 * merges the trunk in and starts a fresh run (w11474); their workers are not woken unless that conflicts.
 */
export function waitsForTrunk(h: Pick<CiHold, 'kind'>): boolean {
  return h.kind === 'trunk-red' || h.kind === 'mass-merge';
}

/** w9701: the trunk branch of a hold's repo ("main", "master"). */
export function trunkOf(h: Pick<CiHold, 'repo'>): string {
  return repoCi(h.repo)?.trunk ?? repoTrunkName(h);
}

/** What a held wait waits for, in a line: "PRs #1, #2 merging", "main building again", "the mass merge of …". */
export function holdWaitsFor(h: CiHold): string {
  if (h.kind === 'trunk-red') return `${trunkOf(h)} of ${h.repo} building again`;
  if (h.kind === 'mass-merge') return `the mass merge of ${h.repo} to end with ${trunkOf(h)} green`;
  return `${prList(h.prs)} merging`;
}

/** The gap between two held requests getting their CI wait back, so their fall-back re-runs do not all start at once. */
export const CI_HOLD_STAGGER_MS = 60_000;
/** A hold whose PRs have not all merged after this long lapses (a judgment: a queue-jump is meant for hours, not days). */
export const CI_HOLD_MAX_MS = 24 * 3600_000;
/** At most this many PRs in one hold. */
export const CI_HOLD_MAX_PRS = 20;

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** "owner/repo" of a pull request ref ("owner/repo#123"), lower-case, or undefined. */
export function repoOfRef(ref: string | undefined): string | undefined {
  const m = /^([^#\s]+\/[^#\s]+)#(\d+)$/.exec((ref ?? '').trim());
  return m ? m[1].toLowerCase() : undefined;
}

/** The number of a pull request ref, or undefined. */
export function numOfRef(ref: string | undefined): number | undefined {
  const m = /#(\d+)$/.exec((ref ?? '').trim());
  return m ? Number(m[1]) : undefined;
}

/** "#1605, #1606 and #1607". */
export function prList(prs: readonly number[]): string {
  const t = prs.map((n) => `#${n}`);
  return t.length > 1 ? `${t.slice(0, -1).join(', ')} and ${t[t.length - 1]}` : (t[0] ?? '');
}

/** What is wrong with a hold as asked, or undefined. */
export function ciHoldProblem(a: { repo?: string; prs?: readonly number[]; why?: string }): string | undefined {
  if (!a.repo || !REPO.test(a.repo.trim())) return 'repo: "owner/repo", e.g. "Final-Factory/ffu"';
  if (!a.prs?.length || a.prs.some((n) => !Number.isInteger(n) || n < 1)) return 'prs: the pull request numbers in that repo whose merge the held CI waits for';
  if (a.prs.length > CI_HOLD_MAX_PRS) return `prs: at most ${CI_HOLD_MAX_PRS}`;
  if (!a.why?.trim()) return 'why: why the CI is held, in the words of the person who asked';
  return undefined;
}

/** Whether a CI gate is held by `h`: CI on a pull request of its repo that is not one of the hold's own. */
export function heldBy(g: WorkBlocker, h: CiHold): boolean {
  if (g.kind !== 'ci' || !g.ref) return false;
  if (repoOfRef(g.ref) !== h.repo.toLowerCase()) return false;
  const n = numOfRef(g.ref);
  return n !== undefined && !h.prs.includes(n);
}

/** The ref of each of the hold's PRs. */
export function holdRefs(h: CiHold): string[] {
  return h.prs.map((n) => `${h.repo}#${n}`);
}

/**
 * Why `h` clears now, or undefined while it holds. Every PR merged or closed (read through `pr`; one not read yet holds it),
 * its request closed, or past CI_HOLD_MAX_MS.
 */
export function ciHoldClears(h: CiHold, f: { now: number; holderOpen: boolean; pr: (ref: string) => PrState | undefined }): string | undefined {
  // w9701: a trunk hold clears on the trunk (server/trunkWatch.ts reads it); here only by its request closing or lapsing.
  if (waitsForTrunk(h)) return trunkHoldClears(h, { now: f.now }, f.holderOpen);
  if (!f.holderOpen) return 'the request it was set on closed';
  const age = f.now - (Date.parse(h.at) || f.now);
  if (age >= CI_HOLD_MAX_MS) return `it lapsed after ${Math.round(age / 3600_000)} h with ${prList(h.prs)} not all merged`;
  const states = holdRefs(h).map((r) => f.pr(r)?.state);
  if (!states.every((s) => s === 'merged' || s === 'closed')) return undefined;
  const closed = h.prs.filter((_, i) => states[i] === 'closed');
  return closed.length ? `${prList(h.prs)} merged or closed (${prList(closed)} closed unmerged)` : `${prList(h.prs)} merged`;
}

/** One line for a hold: id, what, who and why, and whether it cleared. */
export function ciHoldLine(h: CiHold): string {
  if (waitsForTrunk(h)) return trunkHoldLine(h);
  const state = h.cleared ? `cleared ${h.cleared.at.slice(0, 16).replace('T', ' ')}Z: ${h.cleared.why}` : 'holding';
  return `${h.id}: PR CI on ${h.repo} waits for ${prList(h.prs)} merging; set by ${h.by} at ${h.at.slice(0, 16).replace('T', ' ')}Z ("${h.why}"); ${state}`;
}

/** What a worker in a turn is told once when a hold sets its CI wait aside. */
export function ciHoldTold(h: CiHold, request: string, refs: readonly string[]): string {
  if (waitsForTrunk(h)) return trunkHoldTold(h, request, refs, trunkOf(h));
  return (
    `[CI hold] ${h.by} holds PR CI on ${h.repo} until ${prList(h.prs)} merge (${h.id}: "${h.why}"). ${request}'s wait on CI on ${refs.join(', ')} now waits for that instead, and its runs may be cancelled meanwhile on purpose. ` +
    `Do not re-run, re-push or dispatch its CI. Finish what you are doing and end your turn with your still-open line: FF Factory gives the CI wait back when the hold clears and wakes you once, when its re-run finishes, or after ${CI_RERUN_WAIT_MS / 60_000} minutes with no re-run so you re-run it yourself, once.`
  );
}

/** The line the given-back wait carries (afterHold.text): what the hold was and why it ended. */
export function afterHoldText(h: CiHold): string {
  if (waitsForTrunk(h)) return trunkLiftText(h, trunkOf(h));
  return `PR CI on ${h.repo} was held for ${prList(h.prs)} by ${h.by} (${h.id}: "${h.why.length > 120 ? `${h.why.slice(0, 119)}…` : h.why}"), and the hold cleared: ${h.cleared?.why ?? 'it was lifted'}`;
}

/** The request a hold is kept on ("w7942" of "w7942.h1"). */
export function holderOf(h: Pick<CiHold, 'id'>): string {
  return h.id.replace(/\.h\d+$/, '');
}

/** The hint a worker woken for cancelled runs gets while a hold holds its repo (a request that also waited on other things). */
export function heldNote(h: CiHold): string {
  if (waitsForTrunk(h))
    return ` Its runs were cancelled, not failed, and on purpose: PR CI on ${h.repo} is held for ${holdWaitsFor(h)} (${h.id}, ${h.by}: "${h.why.length > 120 ? `${h.why.slice(0, 119)}…` : h.why}"). Do not re-run, re-push, merge ${trunkOf(h)} again or dispatch its CI now: block on its CI again (blocked_on), and FF Factory holds that wait until the hold clears, then ${repoCi(h.repo)?.queue.mode === 'on' ? `merges ${trunkOf(h)} in and starts your CI itself; a conflict or a red run wakes you` : `wakes you once to merge ${trunkOf(h)} and push (\`ff-pr push --merge-base\`)`}.`;
  return ` Its runs were cancelled, not failed, and on purpose (if its log says a job hit its time limit, it hung: that is yours to fix): ${h.by} holds PR CI on ${h.repo} until ${prList(h.prs)} merge (${h.id}: "${h.why.length > 120 ? `${h.why.slice(0, 119)}…` : h.why}"). Do not re-run, re-push or dispatch its CI now: block on its CI again (blocked_on), and FF Factory holds that wait until the hold clears and then gives it back.`;
}

/**
 * Review 13: the hint for a worker whose cancelled CI is in more than one repository. One hold's record takes a worker's
 * CI waits only when all of them are in its repo, so blocking on its CI again would wake it at the next cancel, again and
 * again: it waits for the hold's pull requests instead, then re-runs once.
 */
export function crossHoldNote(h: CiHold): string {
  if (waitsForTrunk(h))
    return ` Its runs were cancelled, not failed, and on purpose: PR CI on ${h.repo} is held for ${holdWaitsFor(h)} (${h.id}, ${h.by}). Do not re-run, re-push or dispatch its CI now. Your cancelled CI is in more than one repository, so no hold can park it: set a check-in (wake_me) of 30 minutes and end your turn; then merge ${trunkOf(h)} and push (\`ff-pr push --merge-base\`) if ${trunkOf(h)} builds again, or set another.`;
  return ` Its runs were cancelled, not failed, and on purpose (if its log says a job hit its time limit, it hung: that is yours to fix): ${h.by} holds PR CI on ${h.repo} until ${prList(h.prs)} merge (${h.id}: "${h.why.length > 120 ? `${h.why.slice(0, 119)}…` : h.why}"). Do not re-run, re-push or dispatch its CI now. Your cancelled CI is in more than one repository, so no hold can park it: block on ${holdRefs(h).join(', ')} merging instead (blocked_on prs), then re-run its cancelled runs once (if one still shows in progress, wait for it to end first: gh run watch <run>) and block on its CI again.`;
}

/** The hint the worker on one of a hold's own PRs gets when its runs were cancelled: its CI is the one going first. */
export function ownHoldNote(h: CiHold): string {
  return ` Its runs were cancelled, not failed. ${h.by} holds PR CI on ${h.repo} so that ${prList(h.prs)} go first (${h.id}), and this pull request is one of them: re-run its cancelled runs now (gh run list --commit <head>, then gh run rerun <run>; if one still shows in progress, wait for it to end first: gh run watch <run>; if its log says a job hit its time limit, it hung, and that is yours to fix) and block on its CI again.`;
}

/** The pull requests whose CI a gate-clearing reason says finished only cancelled ("CI on <ref> finished: … cancelled, not failed"). */
export function cancelledRefs(text: string): string[] {
  return [...new Set([...text.matchAll(/CI on (\S+#\d+) finished: \d+ of \d+ (?:workflow runs|checks) cancelled, not failed/g)].map((m) => m[1]))];
}

/** The hint a worker gets when its CI's runs were all cancelled, none failed, with no hold to explain it (w7945). */
export function cancelledNote(prs: string): string {
  return (
    ` Its runs were cancelled, not failed. A cancel is often on purpose (an owner clearing the queue so other pull requests go first): read your request's log and any message about ${prs || 'its CI'} first, and leave it cancelled if one asks you to wait. ` +
    `A job that hit its time limit is cancelled too: if its log says so, it hung, and that is yours to fix. Otherwise re-run the cancelled runs once (gh run list --commit <head>, then gh run rerun <run>; if one still shows in progress, wait for it to end first: gh run watch <run>) and block on its CI again.`
  );
}

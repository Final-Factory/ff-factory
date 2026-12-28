// w5549 (the rogue-worker audit w5451, item 17): merge on green merges only the calling worker's own pull request.
// lothsahn: "File it: merge_on_green only merges the worker's own PR". FF Factory merges with the person's GitHub token, so
// before this a worker could arm merge_on_green on any pull request that token reaches (another worker's, a fork's) and
// FF Factory merged it on green. The check reads the pull request's head from GitHub (PrHealth: headRef, headRepo,
// crossRepo, server/blockerWatch.ts ghPrHealth), never the worker's word, when the worker arms it (Agents.declareBlocked,
// Orchestrators.mergeOnGreenAsk) and again at the merge (BlockerWatch.ownedAtMerge).
import { branchCarriesRequest, type PrHealth } from '../shared/blockers.ts';
import { prUrlsIn } from './ledgerRules.ts';

export { branchCarriesRequest };

/** Branches no request owns: the trunks and release lines every worker merges into. */
const SHARED_BRANCH = /^(develop|master|main|release\/.*)$/i;

/** What FF Factory knows, from its own records, about whose work a pull request may be. */
export interface MergeOwner {
  /** The request the worker arms it for (`w5549`). */
  request: string;
  /** The worker's sandbox branches (Agents.branchNow, the sandbox's record): its own in the game repo. */
  sandboxBranches: readonly (string | undefined)[];
  /** The game repository (owner/name), the repo a sandbox worktree is a checkout of. Unset: no sandbox branch counts. */
  gameRepo?: string;
  /** The request's own branch (an intake request's `ffbox/...`, WorkItem.source.branch). */
  sourceBranch?: string;
  /**
   * w11343: all open requests the worker currently holds (including `request`): a grouped PR whose branch carries
   * another request the worker holds is the worker's own.
   */
  heldRequests?: readonly string[];
  /** w11343: source branches (`WorkItem.source.branch`) of other requests the worker currently holds. */
  heldSourceBranches?: readonly (string | undefined)[];
  /**
   * w11343: earlier workers' released sandbox branches (`SessionInfo.placeReleased.branch`) on held requests,
   * in the game repo: a taken-over game-repo PR keeps its prior worker's branch.
   */
  priorSandboxBranches?: readonly (string | undefined)[];
  /**
   * w11343: pull requests (`owner/repo#N`) FF Factory's own trusted records already link to a request the worker
   * currently holds (an earlier worker of that request was blocked on its CI or kept a merge-on-green report on it,
   * or the ledger linked it by `via: 'worker' | 'branch'` — never by a PR title or body the worker can edit).
   */
  ownedPrs?: readonly string[];
  /**
   * w11750: pull requests (`owner/repo#N`, lower case) this worker itself opened while on a request it still holds, by the
   * record of its own `gh pr create` and `ff-pr push` calls (openedAt).
   */
  openedPrs?: readonly string[];
  /** w11750: pull requests whose CI another live worker waits on now (its own open gate): never merged on ledger links. */
  othersPrs?: readonly string[];
}

/** A log line made from a report's own status line: "03:00 worker a4fb23aa: w10702: still open: blocked on CI on o/r#1". */
const REPORTED_CI_WAIT = /^(?:\d{2}-\d{2} )?\d{2}:\d{2} worker ([0-9a-z-]+): (w\d+): still open: blocked on CI on ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)/i;

/**
 * w11750: when one of a session's own calls opened `ref` (its latest), from Store.prCreateResults: the record the ledger's
 * `via: 'worker'` links are made from. Asked when merge on green is armed because the sweep that writes those links runs
 * minutes later, and a worker waits on CI seconds after `ff-pr push`.
 */
export function openedAt(ref: string, results: readonly { at: string; text: string; isError: boolean }[]): string | undefined {
  return results.filter((e) => !e.isError && prUrlsIn(e.text).some((u) => `${u.repo}#${u.number}`.toLowerCase() === ref.toLowerCase())).at(-1)?.at;
}

export type MergeOwnerResult = { ok: true; via: string } | { ok: false; problem: string };

/**
 * w11343: pull requests an earlier worker of a request blocked on CI for, from the ledger's own stamped log lines
 * (`HH:MM worker <other>: blocked on CI on <owner/repo#N> (...)`). Only the gate-name section before `(` is read
 * (never the worker-supplied `what`), and the calling worker's own entries are excluded so a worker cannot bootstrap
 * ownership by calling blocked_on without merge_on_green first.
 *
 * w11750: also the status line of an earlier worker's report, as the ledger stamps it on each request the worker held
 * (`HH:MM worker <other>: <request>: still open: blocked on CI on <owner/repo#N>`), for `request` alone and only the
 * reference right after "CI on". A grouped worker calls blocked_on for one request, so its siblings carry only this
 * form: w10702 (2026-12-25) had a4fb23aa's 03:00 report line and no blocked_on line, and 40112b53, which took it over,
 * was refused on Final-Factory/ffu#3546. A worker still live on the request (`live`) is no earlier worker: its pull
 * request is its own. A dispatcher's CI wait names no worker, so it proves nothing.
 */
export function priorWorkerCiPrsFromLog(log: readonly string[], sessionId: string, request?: string, live: (sid: string) => boolean = () => false): string[] {
  const out = new Set<string>();
  const self = sessionId.toLowerCase();
  for (const line of log) {
    const said = request ? REPORTED_CI_WAIT.exec(line) : null;
    if (said && said[2].toLowerCase() === request!.toLowerCase()) {
      if (said[1].toLowerCase() !== self && !live(said[1])) out.add(said[3].toLowerCase());
      continue;
    }
    const m = /^(?:\d{2}-\d{2} )?\d{2}:\d{2} worker ([0-9a-z-]+): blocked on ([^()]+)/i.exec(line);
    if (!m || m[1].toLowerCase() === self || live(m[1])) continue;
    for (const hit of m[2].matchAll(/\bCI on ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)/g)) {
      out.add(hit[1].toLowerCase());
    }
  }
  return [...out];
}

/**
 * Whether merge on green may merge `ref` for this worker, and how FF Factory proved it (`ok: true, via`), or why it
 * must not (`ok: false, problem`): its head is a branch of the pull request's own repository (no fork), non-shared,
 * and either the worker's (or a prior worker's released) sandbox branch in the game repo, a held request's own branch,
 * a branch named for a request the worker holds, or a PR FF Factory's own trusted records already link to a held
 * request (`ownedPrs`, w11343). Unreadable heads are refused: the check never takes a guess.
 */
export function mergeOwnerCheck(ref: string, h: PrHealth | undefined, o: MergeOwner): MergeOwnerResult {
  const repo = ref.split('#')[0];
  if (!h?.headRef) return { ok: false, problem: `FF Factory could not read ${ref}'s head branch from GitHub, so it cannot tell that it is yours` };
  if (h.crossRepo || !h.headRepo || h.headRepo.toLowerCase() !== repo.toLowerCase())
    return { ok: false, problem: `its head is ${h.headRepo ?? 'a repository GitHub did not name'}:${h.headRef}, a branch of another repository (a fork), not of ${repo}` };
  const head = h.headRef;
  if (SHARED_BRANCH.test(head)) return { ok: false, problem: `its head is ${head}, a shared branch no request owns` };
  const game = !!o.gameRepo && o.gameRepo.toLowerCase() === repo.toLowerCase();
  const sandbox = [...new Set(o.sandboxBranches.filter((b): b is string => !!b && !SHARED_BRANCH.test(b)))];
  if (game && sandbox.includes(head)) return { ok: true, via: 'sandbox branch' };
  const priorSandbox = [...new Set((o.priorSandboxBranches ?? []).filter((b): b is string => !!b && !SHARED_BRANCH.test(b)))];
  if (game && priorSandbox.includes(head)) return { ok: true, via: 'prior worker sandbox branch' };
  if (o.sourceBranch && !SHARED_BRANCH.test(o.sourceBranch) && o.sourceBranch === head) return { ok: true, via: 'source branch' };
  if ((o.heldSourceBranches ?? []).some((b) => !!b && !SHARED_BRANCH.test(b) && b === head)) return { ok: true, via: 'held request source branch' };
  // w11746: a number the other ledger used too does not prove whose branch it is.
  const carries = (id: string) => !h.others?.includes(id.toLowerCase()) && branchCarriesRequest(head, id);
  if (carries(o.request)) return { ok: true, via: `branch carries ${o.request}` };
  const otherHeld = (o.heldRequests ?? []).find((id) => id.toLowerCase() !== o.request.toLowerCase() && carries(id));
  if (otherHeld) return { ok: true, via: `branch carries held request ${otherHeld}` };
  const refLower = ref.toLowerCase();
  // w11750: a ledger link says an earlier worker had it; one that a live worker waits on now is that worker's to merge.
  const others = (o.othersPrs ?? []).some((p) => p.toLowerCase() === refLower);
  if (!others && (o.ownedPrs ?? []).some((p) => p.toLowerCase() === refLower)) return { ok: true, via: 'ledger-owned PR' };
  // One whose description says it is for a request the worker does not hold is not its own to merge, whoever opened it.
  const mine = new Set([o.request, ...(o.heldRequests ?? [])].map((id) => id.toLowerCase()));
  const elsewhere = !!h.requests?.length && !h.requests.some((id) => mine.has(id.toLowerCase()));
  if (!others && !elsewhere && (o.openedPrs ?? []).some((p) => p.toLowerCase() === refLower)) return { ok: true, via: 'opened by this worker' };
  if (h.others?.length && branchCarriesRequest(head, o.request))
    return { ok: false, problem: `its head branch is ${head}, but another ledger used the number ${o.request} too and work on ${repo} is that ledger's, so the name does not prove it is yours` };
  const yours = [game && sandbox.length ? `your sandbox's branch (${sandbox.join(', ')})` : undefined, `a branch named for ${o.request} (${o.request}-<what>)`].filter(Boolean).join(' or ');
  return { ok: false, problem: `its head branch is ${head}, which is not ${yours}: it is not your request's pull request` };
}

/**
 * Why merge on green must not merge `ref` for this worker, or undefined when it is the worker's own (mergeOwnerCheck).
 */
export function mergeOwnerProblem(ref: string, h: PrHealth | undefined, o: MergeOwner): string | undefined {
  const r = mergeOwnerCheck(ref, h, o);
  return r.ok ? undefined : r.problem;
}

/** The refusal blocked_on answers when merge_on_green names a pull request that is not the worker's own. */
export function mergeOwnerRefusal(ref: string, why: string): string {
  return (
    `merge_on_green refused: FF Factory merges on green only your own pull request (w5549), and ${ref} is not yours: ${why}. ` +
    `Push your work to your own branch (your sandbox's, or one named for your request in a clone) and wait on that pull request; ` +
    `a pull request of another request is that request's worker's to merge. Nothing was recorded.`
  );
}

/**
 * Why FF Factory must not merge `ref` now, at the merge (BlockerWatch): its head, read from GitHub again, is not the branch
 * of the pull request's own repository that the check passed when the worker armed it (`armed`, the gate's headRef). A
 * gate armed before this check (no headRef) is not merged either: its worker merges it by hand.
 */
export function mergeTimeProblem(ref: string, h: PrHealth | undefined, armed: string | undefined): string | undefined {
  const repo = ref.split('#')[0];
  if (!armed) return `merge on green was armed on ${ref} before FF Factory checked that it is the worker's own pull request (w5549)`;
  if (!h?.headRef) return `FF Factory could not read ${ref}'s head branch from GitHub to check that it is still the worker's own (w5549)`;
  if (h.crossRepo || !h.headRepo || h.headRepo.toLowerCase() !== repo.toLowerCase() || h.headRef !== armed)
    return `${ref}'s head is ${h.headRepo ?? 'an unnamed repository'}:${h.headRef}, not ${repo}:${armed}, the worker's own branch it was armed on (w5549)`;
  return undefined;
}

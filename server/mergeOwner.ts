// w5549 (the rogue-worker audit w5451, item 17): merge on green merges only the calling worker's own pull request.
// lothsahn: "File it: merge_on_green only merges the worker's own PR". FF Factory merges with the person's GitHub token, so
// before this a worker could arm merge_on_green on any pull request that token reaches (another worker's, a fork's) and
// FF Factory merged it on green. The check reads the pull request's head from GitHub (PrHealth: headRef, headRepo,
// crossRepo, server/blockerWatch.ts ghPrHealth), never the worker's word, when the worker arms it (Agents.declareBlocked,
// Orchestrators.mergeOnGreenAsk) and again at the merge (BlockerWatch.ownedAtMerge).
import { branchCarriesRequest, type PrHealth } from '../shared/blockers.ts';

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
}

export type MergeOwnerResult = { ok: true; via: string } | { ok: false; problem: string };

/**
 * w11343: pull requests an earlier worker of a request blocked on CI for, from the ledger's own stamped log lines
 * (`HH:MM worker <other>: blocked on CI on <owner/repo#N> (...)`). Only the gate-name section before `(` is read
 * (never the worker-supplied `what`), and the calling worker's own entries are excluded so a worker cannot bootstrap
 * ownership by calling blocked_on without merge_on_green first.
 */
export function priorWorkerCiPrsFromLog(log: readonly string[], sessionId: string): string[] {
  const out = new Set<string>();
  const self = sessionId.toLowerCase();
  for (const line of log) {
    const m = /^(?:\d{2}-\d{2} )?\d{2}:\d{2} worker ([0-9a-z-]+): blocked on ([^()]+)/i.exec(line);
    if (!m || m[1].toLowerCase() === self) continue;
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
  if ((o.ownedPrs ?? []).some((p) => p.toLowerCase() === refLower)) return { ok: true, via: 'ledger-owned PR' };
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

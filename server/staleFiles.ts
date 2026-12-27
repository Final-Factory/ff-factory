/**
 * w11697: one more gate run for an ffu pull request when the trunk moved on in the same source files since its green gate.
 *
 * Final-Factory/ffu main broke 3 times in the 24 h to 2026-12-27 12:10Z on pull requests that were each green alone: ffu#3673
 * with #3692, #3644 with #3514 (a function's arguments) and #3748 with #3732 (behaviour). server/clashCheck.ts reads neither
 * a signature nor behaviour, `ff-pr merge` never asks server/freshBeforeMerge.ts, and #3748 had used up its rechecks.
 *
 * Stale: since the green gate run was created the trunk took STALE_MIN_MERGES or more first-parent merges, and it and the
 * pull request both changed STALE_MIN_FILES or more of the same crates/<crate>/src/ .rs files, leaving out what nearly every
 * pull request edits (a path with "locale" in it, main.rs, lib.rs, mod.rs). Fitted to those 3 breaks (27 of that day's 150
 * merges, w10812), so its catch rate on new ones is a guess.
 *
 * It costs one gate run, once per pull request on each route, never a refusal for good: machine/clashGate.ts (`ff-pr merge`,
 * local git) and server/blockerWatch.ts (merge on green at its recheck cap, checkStaleAtCap). Both fail open.
 */
import { clashRpc, oneLine, rpcPr, type ClashRoute, type ClashRpcDeps } from './clashCheck.ts';
import { mergeTrunkIn, trunkSinceGreen, type FreshCheckResult } from './freshBeforeMerge.ts';
import type { Runner } from './githubTokens.ts';
import { changedFiles, prFacts, type RepoCi } from './repoCi.ts';
import { isRevertBranch } from './trunkHold.ts';

export const STALE_MIN_MERGES = 3;
export const STALE_MIN_FILES = 2;
/** GitHub lists no more files than these (the trunk's compare, gh's list of a pull request), and does not say it cut a list. */
const COMPARE_MAX_FILES = 300;
const PR_MAX_FILES = 100;

/** Live config `ciStaleFilesCheck`: on unless "off". */
export const staleFilesOn = (v: unknown) => v !== 'off';

export interface StaleFiles {
  /** The trunk's first-parent merges since the green gate run was created. */
  merges: number;
  /** The files both sides changed. */
  files: string[];
}

const counts = (f: string) => /^crates\/[^/]+\/src\/(?:.+\/)?[^/]+\.rs$/.test(f) && !f.includes('locale') && !/\/(?:main|lib|mod)\.rs$/.test(f);

/** What makes a pull request stale, or undefined when it is not. */
export function staleFilesOf(prFiles: readonly string[], trunkFiles: readonly string[], merges: number): StaleFiles | undefined {
  if (merges < STALE_MIN_MERGES) return undefined;
  const trunk = new Set(trunkFiles);
  const files = [...new Set(prFiles)].filter((f) => counts(f) && trunk.has(f)).sort();
  return files.length >= STALE_MIN_FILES ? { merges, files } : undefined;
}

/** The one journal line of a hold (w10812 counts them: grep "stale files: held"). */
export function staleHeldLine(h: { route: ClashRoute; pr: string; head: string; request?: string } & StaleFiles): string {
  return `stale files: held route=${h.route} pr=${h.pr} merges=${h.merges} files=${h.files.length} head=${h.head.slice(0, 10)} request=${h.request ?? 'none'}: ${oneLine(h.files.join(', '), 1000)}`;
}

export const staleOpenLine = (route: ClashRoute, pr: string, why: string) => `stale files: not checked route=${route} pr=${pr} (fail open): ${oneLine(why, 300)}`;

// ---------------------------------------------------------------- ff-pr merge's question to the portal

export interface MergeCheckRpcDeps extends ClashRpcDeps {
  staleOn: () => boolean;
  /** This pull request itself repairs a red trunk (Orchestrators.isOwnTrunkFix), also with no hold on. */
  redFix: (repo: string, pr: number, headRef: string) => boolean;
}

/**
 * `pr_clash` whole: clashRpc's operations, with this check's own answer in `ask`'s `stale` (an older portal sends none, and
 * ff-pr then skips this check), and `stale` (a hold) and `stale-open` (a check that failed) for its log lines.
 */
export function mergeCheckRpc(args: Record<string, unknown>, d: MergeCheckRpcDeps): string {
  const { op } = args;
  const ref = rpcPr(args);
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  if (op === 'ask') {
    const [repo, headRef] = [text(args.repo), text(args.headRef)];
    const why = !d.staleOn()
      ? 'ciStaleFilesCheck is off'
      : d.paused(repo)
        ? 'the CI queue is paused (a CI hold is on)'
        : isRevertBranch(headRef)
          ? 'it reverts a merge'
          : d.redFix(repo, Number(args.pr), headRef)
            ? 'it fixes a red trunk'
            : undefined;
    return JSON.stringify({ ...(JSON.parse(clashRpc(args, d)) as object), stale: why ? { on: false, why } : { on: true } });
  }
  if (op === 'stale') {
    const files = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === 'string').slice(0, 200) : [];
    const head = /^[0-9a-f]{40}$/.test(text(args.head)) ? text(args.head) : 'unknown';
    d.log(staleHeldLine({ route: 'ff-pr-merge', pr: ref, head, merges: Number(args.merges) || 0, files, request: d.request }));
    return '{}';
  }
  if (op === 'stale-open') {
    d.log(staleOpenLine('ff-pr-merge', ref, text(args.why)));
    return '{}';
  }
  return clashRpc(args, d);
}

// ---------------------------------------------------------------- merge on green at its recheck cap (server/blockerWatch.ts)

export type StaleCheckResult = FreshCheckResult & { stale?: StaleFiles };

/** Merge on green's look at the recheck cap: stale merges the trunk in for one more gate run; not stale, or any error, merges. */
export async function checkStaleAtCap(gh: Runner, c: RepoCi, pr: number, head: string, sleep?: (ms: number) => Promise<void>): Promise<StaleCheckResult> {
  try {
    const since = await trunkSinceGreen(gh, c, head);
    if ('unread' in since) throw new Error(since.unread);
    const { base, tip, merges } = since;
    if (merges < STALE_MIN_MERGES) return { action: 'merge' };
    if (!base || !tip) throw new Error(`where ${c.trunk} stood at the green gate was not read`);
    const trunkFiles = await changedFiles(gh, c, base, tip);
    const prFiles = (await prFacts(gh, c, pr)).files;
    const stale = staleFilesOf(prFiles, trunkFiles, merges);
    if (!stale) {
      if (trunkFiles.length >= COMPARE_MAX_FILES || prFiles.length >= PR_MAX_FILES) throw new Error('GitHub may have cut the list of changed files');
      return { action: 'merge' };
    }
    const why = `${c.trunk} took ${merges} merges since the green gate and changed ${stale.files.length} of the same source files`;
    return { ...(await mergeTrunkIn(gh, c, pr, head, { crates: [], why, moved: stale.files.slice(0, 5).join(', ') }, sleep)), stale };
  } catch (e) {
    console.warn(staleOpenLine('merge-on-green', `${c.repo}#${pr}`, (e as Error).message));
    return { action: 'merge' };
  }
}

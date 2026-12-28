/**
 * w11793: what the game review's merge check reads of a pull request, once per head, and what it answers the three ways a
 * pull request merges: merge on green (server/blockerWatch.ts), `ff-pr merge` (machine/prFlow.ts) and a worker's own
 * `gh pr merge` (server/guard.ts). The decision is server/gameReview.ts mergeVerdict; Orchestrators.gameMergeCheck joins them.
 */
import type { Runner } from './githubTokens.ts';

export interface GamePr {
  head: string;
  /** Its title and description: the requests it names. */
  title: string;
  body: string;
  /** Every changed path, the old one of a rename too. */
  files: string[];
}

/** Reads pull request `pr` of `repo` for the person `userId`'s work. Throws when GitHub cannot be read. */
export type GamePrReader = (repo: string, pr: number, userId?: string) => Promise<GamePr>;

/** Stands in the list for the files GitHub does not list (it stops at 3000): no list of ours names it, so it counts as the game. */
export const UNLISTED = '(more files than GitHub lists)';

export async function readGamePr(gh: Runner, repo: string, pr: number): Promise<GamePr> {
  const api = async (args: string[]) => {
    const r = await gh('gh', ['api', ...args]);
    if (r.code !== 0) throw new Error(`gh api ${args[0]}: ${(r.stderr || r.stdout).replace(/\s+/g, ' ').trim().slice(0, 300)}`);
    return r.stdout;
  };
  const p = JSON.parse(await api([`repos/${repo}/pulls/${pr}`, '--jq', '{head: .head.sha, title, body, changed: .changed_files}'])) as { head?: string; title?: string; body?: string | null; changed?: number };
  if (!p.head) throw new Error(`gh api repos/${repo}/pulls/${pr}: no head`);
  const lines = (await api([`repos/${repo}/pulls/${pr}/files?per_page=100`, '--paginate', '--jq', '.[] | [.filename, .previous_filename // ""] | @json']))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as [string, string]);
  const files = [...new Set(lines.flat().filter(Boolean))];
  if (lines.length < (p.changed ?? 0)) files.push(UNLISTED);
  return { head: p.head, title: p.title ?? '', body: p.body ?? '', files };
}


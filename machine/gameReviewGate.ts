/**
 * w11793: before `ff-pr merge` or a worker's own `gh pr merge` merges a game pull request, the portal is asked whether the
 * game review lets it (server/gameReviewMerge.ts), over the channel the clash check has (`pr/clash`, op game-review). Only a
 * repository with a game review (server/repoCi.ts) is asked about, and only from an agent's process: a person's own shell
 * has no daemon token. A portal that cannot be asked holds the merge for another try; one from before the check lets it through.
 */
import { gameMergeSaid, type GameMergeAnswer } from '../server/gameReviewMerge.ts';
import { repoCi } from '../server/repoCi.ts';
import { CLASH_OP } from './clashGate.ts';
import { rpcCall, TOKEN_ENV } from './daemonRpc.ts';

export const GAME_REVIEW_OP = 'game-review';

export interface GameGate {
  /** Why it is not merged now, or undefined: go on. */
  refusal?: string;
  /** Said of a merge that goes on unasked. */
  note?: string;
}

export const asksGameReview = (repo: string, env: NodeJS.ProcessEnv): boolean => !!repoCi(repo)?.gameReview && !!env[TOKEN_ENV];

/** The portal's answer, or the error of asking it, as what to do. */
export function gameGate(ref: string, got: Partial<GameMergeAnswer> | Error): GameGate {
  if (!(got instanceof Error)) return got.hold ? { refusal: `not merged: ${gameMergeSaid(ref, { why: got.why ?? '', wait: got.wait })}` } : {};
  if (/pr_clash(?:: op is| is not available)/.test(got.message)) return { note: 'game review: not checked (the portal does not know this check yet)' };
  return { refusal: `not merged: the portal could not say whether the game review lets ${ref} merge (${got.message.slice(0, 300)}). Try again in a minute; if it goes on, end your turn and say so.` };
}

/** For the guard (server/guard.ts): why this merge is refused, or undefined. */
export async function gameReviewRefusal(repo: string, pr: number, env: NodeJS.ProcessEnv, call: typeof rpcCall = rpcCall): Promise<string | undefined> {
  if (!asksGameReview(repo, env)) return undefined;
  const got = await call<Partial<GameMergeAnswer>>(CLASH_OP, { op: GAME_REVIEW_OP, repo, pr }, env, 12_000).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
  return gameGate(`${repo}#${pr}`, got).refusal;
}

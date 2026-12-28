import type { WorkItem } from './types.ts';

/** w11793: how a hold of the game review begins (WorkApproval.why); the intake's own holds say something else. */
export const HOLD_WHY = 'game review: ';

/** Whether a request waits for a reviewer because of the game review alone (server/gameReview.ts). */
export const heldForGame = (w: Pick<WorkItem, 'approval'>): boolean => w.approval?.state === 'pending' && !!w.approval.why?.startsWith(HOLD_WHY);

/** What the check answers. `hold`: do not merge; `wait`: a reviewer decides, so end the turn; no `wait`: a reviewer said no. */
export interface GameMergeAnswer {
  hold: boolean;
  why: string;
  wait?: boolean;
}

/** What a worker is told of a merge that was refused. */
export const gameMergeSaid = (ref: string, a: Pick<GameMergeAnswer, 'why' | 'wait'>) =>
  `${ref} is held by the game review (w11793): ${a.why}. ` +
  (a.wait
    ? 'Do not work around it: end your turn with your report and "still open: waiting on a reviewer to approve the game change" (a reviewer approves it in the Intake tab). You are told when it is decided; run the merge again then.'
    : 'See docs/game-review.md.');

/**
 * w100240: what FF Factory's own texts tell a worker about an FF1 game change, in one wording for every prompt and brief
 * (the full rule: the evidence-gate skill's lessons/a-fix-pr-names-its-reports.md). The portal's check is docs/game-review.md.
 */
export const GAME_CHANGE_RULE =
  "A functional change to FF1 (rules, balance, input, UI, visuals, texts, saves) needs a person's yes before work starts (lothsahn, w100240); tests, tooling, reference stills and fixes for crashes, hangs, stalls and desyncs do not. Any other FF1 bug you find: investigate, reproduce, hand up a brief; do not write the fix.";
/** What the handed-up brief says. */
export const GAME_BRIEF = 'what players see now, what would change, which players and saves are affected, evidence, whether FFU has it too';
/** The line of an FF1 pull request that touches game files; pr_evidence.py refuses the merge without it. */
export const GAME_FIX_LINE = 'Game change: fixes a <crash, hang, stall or desync>: <what stopped>';
/** How a worker's DESIGN-QUESTION asks for a yes to a game change: the intake turns it into an approval, not a question. */
export const GAME_ASK = /^game change\b[\s:,-]*/i;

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

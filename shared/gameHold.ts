import type { WorkItem } from './types.ts';

/** w11793: how a hold of the game review begins (WorkApproval.why); the intake's own holds say something else. */
export const HOLD_WHY = 'game review: ';

/** Whether a request waits for a reviewer because of the game review alone (server/gameReview.ts). */
export const heldForGame = (w: Pick<WorkItem, 'approval'>): boolean => w.approval?.state === 'pending' && !!w.approval.why?.startsWith(HOLD_WHY);

/**
 * w11545: a worker the portal does not know. When Final Factory moved to a portal of its own, the workers that moved with it were
 * gone from the old portal, which still had their computers; "not on any open request" then read as "finished", and clean-up passes
 * deleted their temp folders. So a daemon asks first whether its own portal knows the worker at all: running or finished, it is in
 * the portal's welcome or was started since. One that is not is kept and listed, by every pass, `ff-leftovers` and `ffu-slot`.
 */
import type { CleanupFacts } from './cleanupFolders.ts';

/** Why what a worker the portal does not know has here stays. */
export const unknownWorkerWhy = (id: string) => `worker ${id} is not known to this computer's portal (it may have moved to a project's own portal), so it is never judged finished: kept`;

/**
 * Whether the portal these facts come from knows worker `id`. `known` has the last word: a worker with requests in both portals, or
 * one that runs here unlisted, is in `live` or `resumable` and still not this portal's to judge. Facts with no `known` (an
 * older daemon; before the welcome it is empty) know only the workers they name.
 */
export const knowsWorker = (f: CleanupFacts, id: string): boolean => f.known ? f.known.includes(id) : f.live.includes(id) || !!f.owners?.[id] || !!f.resumable?.includes(id);

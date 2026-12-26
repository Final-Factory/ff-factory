import type { PlacedRunner } from './runnerPlace.ts';

/**
 * w11583: which daemon owns a computer's CI runners. Always the computer's own (the parent), whatever it handed to a project:
 * a runner serves the whole computer, and a full-profile child shares the parent's worker root, so both would find the same
 * runners and the same state files there. A child's settings then undo the parent's (LothDesktop, 2026-12-26: the child has no
 * sccache in its own folder, so it removed each runner's .ff-compile-cache.env a second after the parent wrote it). The parent
 * never gives the runners up, so a disconnect has nothing to hand back.
 */
export const ownsCiRunners = (cfg: { parentAdmission?: unknown }): boolean => !cfg.parentAdmission;

/** A test's runners and compile cache pairs in place of this computer's, which a test daemon never looks at. Empty but in tests. */
export const RUNNER_RIG: {
  runners?: () => Promise<PlacedRunner[]>;
  pairs?: (appDir: string) => [string, string][];
} = {};

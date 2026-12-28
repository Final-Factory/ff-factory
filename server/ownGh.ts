// What a gh this process starts for itself (never for a run's own shell) adds to its environment (w11633, docs/vault.md section
// 13.9): the daemon's vault token (machine/vaultGithub.ts), the portal's (githubTokens.ts), or in an agent host its run's. A
// module of its own, so the guard, the public-repository check and the bench fetch ask one place whichever process they run in.
// Each project's work has its own (projectRun.ts).
import { projectNow, type ProjectRun } from './projectRun.ts';

export function setOwnGhEnv(f: ProjectRun['ghEnv'], ready?: ProjectRun['ghReady']): void {
  const p = projectNow();
  p.ghEnv = f;
  p.ghReady = ready;
}

/** For a background call that can wait: settles once a starting daemon has the portal's answer about its token, or after `maxMs`. */
export const ownGhReady = (maxMs: number): Promise<void> => projectNow().ghReady?.(maxMs) ?? Promise.resolve();

/** `what` names the call for the log where there is no vault token. Nothing set (tests, a script): nothing added. */
export const ownGhEnv = (what: string): Record<string, string> => {
  const { ghEnv, token } = projectNow();
  return { ...(token !== undefined ? { GH_TOKEN: token } : {}), ...ghEnv?.(what) };
};

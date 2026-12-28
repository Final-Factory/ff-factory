import path from 'node:path';
import { RUNNER_TEMP_IDLE_AGE_MS, RUNNER_TEMP_INTERNAL, runnerTempCutoff, type InstallLeftoverSettings, type ProcLite } from '../server/installLeftovers.ts';
import { norm, type CleanupGuard } from '../server/cleanup.ts';

/**
 * w11194: the temp folder of an FFU CI runner of this install (`<install>/ffu-runners/<runner>/_work/_temp`). A CI test left empty
 * locked folders there (LothLaptop, 2026-12-28: eight), in no worker's temp folder, so none was asked whether it is empty, and every
 * closed worker's clone was held back for good.
 */

/** The runner whose `_temp` holds `dir`, by the path alone; undefined for anything else, `_temp` itself and the runner's own `_github_…` and `_runner_…` in it. */
export function ciRunnerOf(dir: string, root: string): string | undefined {
  const [runners, name, work, temp, entry] = path.relative(root, dir).split(path.sep);
  return runners === 'ffu-runners' && name && work === '_work' && temp === '_temp' && entry && !RUNNER_TEMP_INTERNAL.test(entry) ? path.join(root, runners, name) : undefined;
}

/** Why a folder in that runner's `_temp`, last changed at `newest`, stays now: the rule of its other old entries (ffu-runner-temp, w10361), or undefined. */
export function ciTempStays(runner: string, newest: number, o: { mode: InstallLeftoverSettings['runnerTempMode']; dry: boolean; procs: ProcLite[] | undefined; now: number; readLog?: (runner: string) => string | undefined }): string | undefined {
  if (o.mode !== 'on') return `runnerTempMode is ${o.mode} here`;
  if (o.dry) return 'staleOutput is on dry-run, so nothing of a CI runner is removed';
  const cut = runnerTempCutoff(runner, o.procs, o.now, RUNNER_TEMP_IDLE_AGE_MS, o.readLog);
  if ('skip' in cut) return `a CI job may be using it: ${cut.skip}`;
  return newest > cut.cutoff ? 'it changed too lately, or the CI job running now may have made it' : undefined;
}

/**
 * The guard for `dir`. Every Git Bash of an account shares one /tmp, that of whichever started first, and that can be a runner's
 * `_temp`: then the whole of it reads as in use by an agent. For what is in it that one entry is left out; the job's own check is ciTempStays.
 */
export function ciGuard(dir: string, root: string, bashTmp: string | undefined, guard: CleanupGuard): CleanupGuard {
  const runner = bashTmp && ciRunnerOf(dir, root);
  if (!runner || norm(bashTmp) !== norm(path.join(runner, '_work', '_temp'))) return guard;
  return { ...guard, inUse: guard.inUse.filter((p) => p !== bashTmp) };
}

// w6853: a daemon manages only its own instance's CI runners. BEAST runs several FF Factory instances, each with its own
// daemon and portal (Final Factory at F:\ffw, light-tree at F:\ffw\ben-factory\worker, left-to-solve at
// F:\ffw\math-factory\worker), and every daemon took every Runner.Listener in the machine's process census as its own:
// light-tree's and left-to-solve's daemons rewrote TEMP/TMP/TMPDIR in Final Factory's runners' .env every minute, each with
// its own runner-tmp folder (their daemon.log, 2026-11-28 21:41Z: "runner env: ffu-runner (C:\Users\rydin\ffu-runner): wrote
// TEMP=F:\ffw\ben-factory\worker\runner-tmp\..."), and the same census drives the bench pause and the once-per-temp-folder
// restart. So each of those asks this first. A daemon owns a runner when:
// - it is under its own <worker root>/ffu-runners (each instance's runners are installed there), or
// - its bench hook names this worker root (<runner>/bench-hook/worker-root, written by the game repo's
//   scripts/bench/install_ci_runner_hook.sh from FF_WORKER_ROOT: m3's ~/actions-runner and ~/ffu-runner and BEAST's
//   C:\Users\rydin\ffu-runner sit outside ffw and are owned this way), or
// - it is listed in its daemon.json `ownRunners`.
// Every other runner is skipped, and said once. Anything that changes a runner (its environment, a pause, a restart, a hook
// refresh such as w6847's) asks this, so several daemons on one machine never fight over one runner.
import fs from 'node:fs';
import path from 'node:path';

export interface RunnerOwnerRule {
  /** This daemon's worker root; without one it owns no runner. */
  workerRoot: string | undefined;
  /** Windows paths are compared without case. */
  platform: NodeJS.Platform;
  /** daemon.json `ownRunners`: runner folders this daemon owns whatever their place or hook. */
  listed?: string[];
  /** The worker root a runner's bench hook names (<runner>/bench-hook/worker-root), undefined with none. */
  hookRoot?(runnerRoot: string): string | undefined;
}

const flat = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
const key = (p: string, platform: NodeJS.Platform) => (platform === 'win32' ? flat(p).toLowerCase() : flat(p));

/** The worker root a runner's installed bench hook records: the first line of <runner>/bench-hook/worker-root. */
export function benchHookRoot(runnerRoot: string): string | undefined {
  try {
    const line = fs.readFileSync(path.join(runnerRoot, 'bench-hook', 'worker-root'), 'utf8').split(/\r?\n/)[0].trim();
    return line || undefined;
  } catch {
    return undefined;
  }
}

/** Whether this daemon owns the runner at `runnerRoot`, and why (or why not), by the rule above. */
export function runnerOwner(runnerRoot: string, o: RunnerOwnerRule): { mine: boolean; why: string } {
  if (!o.workerRoot) return { mine: false, why: 'this daemon has no worker root' };
  const p = o.platform;
  const r = key(runnerRoot, p);
  const own = key(o.workerRoot, p);
  if ((o.listed ?? []).some((x) => key(x, p) === r)) return { mine: true, why: 'listed in its ownRunners' };
  if (r.startsWith(`${own}/ffu-runners/`)) return { mine: true, why: `under ${o.workerRoot}/ffu-runners` };
  const hook = o.hookRoot?.(runnerRoot);
  if (hook && key(hook, p) === own) return { mine: true, why: `its bench hook names ${o.workerRoot}` };
  return { mine: false, why: hook ? `its bench hook names worker root ${hook}, not ${o.workerRoot}` : `not under ${o.workerRoot}/ffu-runners, no bench hook naming it, not in ownRunners` };
}

/** A runner's owner is looked at again after this: a hook installed or reinstalled since is seen. */
export const OWNER_LOOK_MS = 10 * 60_000;

/** The owner check for one daemon: answers cached per runner folder for OWNER_LOOK_MS; each runner skipped is said once. */
export class RunnerOwnership {
  private readonly o: RunnerOwnerRule;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private seen = new Map<string, { mine: boolean; why: string; at: number }>();
  private said = new Map<string, string>();

  constructor(o: RunnerOwnerRule, log: (line: string) => void, now: () => number = Date.now) {
    this.o = { hookRoot: benchHookRoot, ...o };
    this.log = log;
    this.now = now;
  }

  /** Whether this daemon owns the runner; `who` names the caller in the one line said when it is not. */
  mine(runnerRoot: string, who = 'runners'): boolean {
    const k = key(runnerRoot, this.o.platform);
    let s = this.seen.get(k);
    if (!s || this.now() - s.at >= OWNER_LOOK_MS) {
      s = { ...runnerOwner(runnerRoot, this.o), at: this.now() };
      this.seen.set(k, s);
    }
    const sayKey = `${who} ${k}`;
    if (!s.mine && this.said.get(sayKey) !== s.why) {
      this.said.set(sayKey, s.why);
      this.log(`${who}: runner ${runnerRoot} is not this instance's (${s.why}): left alone (w6853)`);
    } else if (s.mine) this.said.delete(sayKey);
    return s.mine;
  }
}

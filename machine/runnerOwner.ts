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
// - it is listed in its daemon.json `ownRunners`, or
// - it has no bench hook, lies in no instance's ffu-runners folder (one whose parent holds a root.json or a daemon folder), and this daemon is the
//   computer's main install (its <root>/root.json reads and names no `instance`): a runner set up by hand outside ffw stays
//   the main install's with nobody at the machine, and a second instance (worker.ts install --instance) never takes it.
//   Fails closed (w6861, w6860's review): a missing or unreadable root.json is no main install, so it takes no runner by this
//   rule; root.json is read again at each look (OWNER_LOOK_MS), so a Dev Drive attached late (LothLaptop, w4672) ends it with
//   nobody at the machine. Each reading is said once ("root.json names no instance: ..."), so the log confirms it.
// Anything that changes a runner (its environment, a pause, a restart, a hook refresh such as w6847's) asks this, so several
// daemons on one machine never fight over one runner.
// Warn-only first (lothsahn's lockout rule; w6855's review), enforced since w6861: a runner that is not this daemon's is left
// alone and said once ("left alone"). daemon.json runnerOwnership "warn" goes back to managing it as before and only saying so
// ("would leave ... alone"). A runner this daemon paused for a bench turn is continued at the turn's end whatever this answers
// (machine/benchRunners.ts walks its own paused list).
import fs from 'node:fs';
import path from 'node:path';
import { isLink, readRegularText } from '../server/fsLink.ts';

export interface RunnerOwnerRule {
  /** This daemon's worker root; without one it owns no runner. */
  workerRoot: string | undefined;
  /** Windows paths are compared without case. */
  platform: NodeJS.Platform;
  /** daemon.json `ownRunners`: runner folders this daemon owns whatever their place or hook. */
  listed?: string[];
  /** The worker root a runner's bench hook names (<runner>/bench-hook/worker-root), undefined with none. */
  hookRoot?(runnerRoot: string): string | undefined;
  /**
   * Whether this daemon is the computer's main install: it owns hookless runners in no ffu-runners folder. A function is asked
   * at each look (the daemon passes `() => readInstall(root)`); true and false are for tests.
   */
  mainInstall?: boolean | (() => Install);
  /** Whether a folder is a worker root (holds a root.json or a daemon folder): an `ffu-runners` folder is another instance's only under one. */
  isWorkerRoot?(dir: string): boolean;
}

/** What a worker root's root.json says this install is (w6861): the main install, a named second instance, or unknown. */
export type Install = { kind: 'main' } | { kind: 'instance'; name: string } | { kind: 'unknown'; why: string };

const flat = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
const key = (p: string, platform: NodeJS.Platform) => (platform === 'win32' ? flat(p).toLowerCase() : flat(p));

/**
 * The worker root a runner's installed bench hook records: the first line of <runner>/bench-hook/worker-root. A job can write
 * the runner's folder (w8254): a bench-hook that is a link or a junction records nothing, and worker-root is read only as a
 * regular file (a link there is not followed, a FIFO is not waited on).
 */
export function benchHookRoot(runnerRoot: string): string | undefined {
  const dir = path.join(runnerRoot, 'bench-hook');
  if (isLink(dir)) return undefined;
  const line = readRegularText(path.join(dir, 'worker-root'))?.split(/\r?\n/)[0].trim();
  return line || undefined;
}

/** What <root>/root.json says this install is: `instance` names a second instance (w14); none is the main install. */
export function readInstall(workerRoot: string | undefined): Install {
  if (!workerRoot) return { kind: 'unknown', why: 'no worker root' };
  let text: string;
  try {
    text = fs.readFileSync(path.join(workerRoot, 'root.json'), 'utf8');
  } catch (e) {
    return { kind: 'unknown', why: `root.json unreadable: ${(e as NodeJS.ErrnoException).code ?? String(e)}` };
  }
  let j: unknown;
  try {
    j = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { kind: 'unknown', why: 'root.json is not JSON' };
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { kind: 'unknown', why: 'root.json is not an object' };
  const instance = (j as { instance?: unknown }).instance;
  if (instance === undefined || instance === null || instance === '') return { kind: 'main' };
  return typeof instance === 'string' ? { kind: 'instance', name: instance } : { kind: 'unknown', why: 'root.json\'s instance is not a string' };
}

/** The `instance` a worker root's root.json names (a second instance's install, w14), undefined for the main install or none. */
export function installInstance(workerRoot: string | undefined): string | undefined {
  const i = readInstall(workerRoot);
  return i.kind === 'instance' ? i.name : undefined;
}

/** The line a daemon says once for each reading of its root.json (w6861). */
export function installLine(workerRoot: string | undefined, i: Install): string {
  const at = workerRoot ? path.join(workerRoot, 'root.json') : '(no worker root)';
  if (i.kind === 'main') return `runner owner: ${at} names no instance: the computer's main install, which owns hookless runners outside every ffu-runners folder (w6853)`;
  if (i.kind === 'instance') return `runner owner: ${at} names instance ${i.name}: a second instance, which owns no hookless runner outside its ffu-runners (w6853)`;
  return `runner owner: ${at}: ${i.why}: taking no runner by the main-install rule until it reads (w6861, fails closed)`;
}

/** A worker root: its root.json, or its daemon folder (w6879's review: a second instance whose root.json is missing for a
 * moment, mid-install, still has its daemon folder, so the main install never takes its ffu-runners by the main-install rule). */
export const isRoot = (dir: string) => {
  try {
    return fs.existsSync(path.join(dir, 'root.json')) || fs.existsSync(path.join(dir, 'daemon'));
  } catch {
    return false;
  }
};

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
  if (hook) return { mine: false, why: `its bench hook names worker root ${hook}, not ${o.workerRoot}` };
  // another instance's ffu-runners: only a folder of that name whose parent is a worker root (w6860's review: a hand-made
  // runner in a folder that happens to be named so, outside every root, falls to the main-install rule)
  const at = r.indexOf('/ffu-runners/');
  if (at > 0 && (o.isWorkerRoot ?? isRoot)(flat(runnerRoot).slice(0, at))) return { mine: false, why: `in another instance's ffu-runners folder, no bench hook` };
  const install: Install = typeof o.mainInstall === 'function' ? o.mainInstall() : o.mainInstall === true ? { kind: 'main' } : o.mainInstall === false ? { kind: 'instance', name: '(not the main install)' } : { kind: 'unknown', why: 'not given' };
  if (install.kind === 'main') return { mine: true, why: 'no bench hook, in no ffu-runners folder, and this is the computer\'s main install' };
  if (install.kind === 'unknown') return { mine: false, why: `no bench hook, in no ffu-runners folder, and this install is unknown (${install.why}): fails closed` };
  return { mine: false, why: `not under ${o.workerRoot}/ffu-runners, no bench hook, not in ownRunners, and this is a second instance` };
}

/** A runner's owner is looked at again after this: a hook installed or reinstalled since is seen. */
export const OWNER_LOOK_MS = 10 * 60_000;

/**
 * The owner check for one daemon: answers cached per runner folder for OWNER_LOOK_MS; each runner not its own is said once
 * per caller. Warn-only unless `enforce`: such a runner is still answered as owned (managed as before) and said as "would
 * leave ... alone"; a runner owned only by the main-install rule is said once too, so the logs show every guess.
 */
export class RunnerOwnership {
  private readonly o: RunnerOwnerRule;
  private readonly enforce: boolean;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private seen = new Map<string, { mine: boolean; why: string; at: number }>();
  private said = new Map<string, string>();

  private saidInstall: string | undefined;

  constructor(o: RunnerOwnerRule, log: (line: string) => void, opts: { now?: () => number; enforce?: boolean } = {}) {
    this.o = { hookRoot: benchHookRoot, ...o };
    // w6861: each reading of root.json is said once (at start, and again when it changes), so the log confirms the install
    const read = o.mainInstall;
    if (typeof read === 'function') {
      this.o.mainInstall = () => {
        const i = read();
        const line = installLine(o.workerRoot, i);
        if (line !== this.saidInstall) {
          this.saidInstall = line;
          log(line);
        }
        return i;
      };
      this.o.mainInstall();
    }
    this.enforce = opts.enforce ?? false;
    const now = opts.now ?? Date.now;
    this.log = log;
    this.now = now;
  }

  /** Whether `mine` answers false for another instance's runner (w6898: the hook refresh writes only then). */
  get enforcing(): boolean {
    return this.enforce;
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
    const guess = s.mine && s.why.startsWith('no bench hook');
    if ((!s.mine || guess) && this.said.get(sayKey) !== s.why) {
      this.said.set(sayKey, s.why);
      if (guess) this.log(`${who}: runner ${runnerRoot} taken as this instance's (${s.why}) (w6853)`);
      else if (this.enforce) this.log(`${who}: runner ${runnerRoot} is not this instance's (${s.why}): left alone (w6853)`);
      else this.log(`${who}: runner ${runnerRoot} is not this instance's (${s.why}): would leave it alone, still managed (w6853, warn-only)`);
    } else if (s.mine && !guess) this.said.delete(sayKey);
    return s.mine || !this.enforce;
  }

  /**
   * Whether this daemon owns the runner by the rule alone, whatever daemon.json runnerOwnership says (w7019's review: under
   * "warn" `mine` answers true for every runner, and each instance on a machine would judge the same runner's folder). Says
   * the same once-only line as `mine` under the same `who`.
   */
  owns(runnerRoot: string, who = 'runners'): boolean {
    this.mine(runnerRoot, who);
    return this.seen.get(key(runnerRoot, this.o.platform))?.mine ?? false;
  }
}

/** The runner units (machine/runnerUnits.ts) this daemon manages: those `owners` answers for (all of them under daemon.json runnerOwnership "warn"). */
export function ownedUnits<T extends { root: string }>(units: T[], owners: Pick<RunnerOwnership, 'mine'>): T[] {
  return units.filter((u) => owners.mine(u.root, 'runner units'));
}

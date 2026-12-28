// w9551: the ci_runners setting on this machine. The portal sends a plan (shared/ciRunnerCounts.ts planRunners): which of
// this machine's installed CI runners run (on) and which drain (off), by their GitHub names. This module keeps it (in
// <root>/tmp-daemon, so a restarted daemon keeps it until the portal says again), tells the load gate which runner folders
// are scaled off (machine/loadRunners.ts drains them like a hold: a job finishes first, then the listener is suspended; it
// is resumed when the plan turns it on again), starts a stopped runner the plan turns on where its kind has a count set
// (Windows: its scheduled task or run.cmd, hostGuard.ts runnerRestartScript), and reports each runner's live state.
//
// Nothing here creates, registers, unregisters or deletes a runner, or touches a registration file: a runner is scaled only
// when it is already registered on GitHub and installed here (lothsahn, w9551: "Never create, register or delete GitHub
// runners: only already-registered ones are scaled").

import fs from 'node:fs';
import path from 'node:path';
import type { RunnerCensus } from './benchRunners.ts';
import { readDaemonState, writeDaemonStateLater } from './daemonState.ts';
import type { LoadGateState } from './loadRunners.ts';
import { readRegistration } from './runnerPlace.ts';
import { ciRunnerPlanOf, type CiRunnerHealth, type CiRunnerLocal, type CiRunnerPlan, type CiRunnersReport } from '../shared/ciRunnerCounts.ts';

export const CI_RUNNER_PLAN_STATE = 'ci-runner-plan.json';
/** A stopped runner the plan turns on is started at most this often (a start that fails is tried again after it). */
export const START_EVERY_MS = 10 * 60_000;
/** The w8413 suffix a set-aside registration carries (machine/noCiRunners.ts). */
const SET_ASIDE = '.no-ci-w8413';

const flat = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
const key = (p: string) => flat(p).toLowerCase();

export interface CiRunnerScaleDeps {
  /** The worker root (<root>/ffu-runners holds the runners this install owns); absent: only the listeners running are seen. */
  root?: string;
  census(): Promise<RunnerCensus>;
  /** The load gate's state: which listeners it suspended, for the hold or for this setting. */
  gate(): Pick<LoadGateState, 'suspended'> & { hold?: { why?: string; pause?: true } };
  /** The listeners a timed run paused (machine/benchRunners.ts). */
  timedPaused(): Set<number>;
  /** The runner folders installed: each folder of <root>/ffu-runners. */
  folders(): string[] | Promise<string[]>;
  /** A folder's GitHub name: its .runner's agentName (or its set-aside one's). */
  agentName(dir: string): string | undefined | Promise<string | undefined>;
  exists(file: string): boolean | Promise<boolean>;
  /** Start a stopped runner (Windows); absent: none is started here (Linux and macOS units restart by themselves). */
  start?(root: string): Promise<string>;
  /** Why no runner is started now (a hold, a timed run, a machine that runs none and starts its own: w8413), or undefined. */
  noStart(): string | undefined;
  /** w9597: latest listener health/stall/restart status for this runner root (machine/runnerListenerHeal.ts). */
  healthOf?(root: string): CiRunnerHealth | undefined;
  read(): string | undefined;
  write(text: string): void;
  log(line: string): void;
  now(): number;
}

interface Kept {
  plan: CiRunnerPlan;
  at: string;
}

export class CiRunnerScale {
  private kept?: Kept;
  /** The folders the plan turns off, by key(root), as the last look found them. */
  private offRoots = new Set<string>();
  /** The runners this module found at its last look: root, name. */
  private known: { root: string; name: string }[] = [];
  private started = new Map<string, number>();
  private busyTick = false;
  /** w11667: the runner folders were found since this daemon started, so scaledOff() is an answer and not a guess. */
  private looked = false;

  private readonly d: CiRunnerScaleDeps;

  constructor(d: CiRunnerScaleDeps) {
    this.d = d;
    try {
      const text = d.read();
      if (text) {
        const j = JSON.parse(text) as { plan?: unknown; at?: unknown };
        const plan = ciRunnerPlanOf(j.plan);
        if (plan && typeof j.at === 'string') this.kept = { plan, at: j.at };
      }
    } catch {
      // none kept: the code defaults hold until the portal says
    }
  }

  plan(): CiRunnerPlan | undefined {
    return this.kept?.plan;
  }

  /** The portal's plan (its ci_runner_plan message). A malformed one is ignored and the kept one holds. */
  setPlan(v: unknown): void {
    const plan = ciRunnerPlanOf(v);
    if (!plan) {
      this.d.log('ci runners: the portal sent a plan this daemon cannot read: the kept one holds (w9551)');
      return;
    }
    const was = this.kept?.plan;
    // w11667: a runner the new plan does not name at all (one of GitHub's lists failed as the portal read them) stays off:
    // only a plan that says "on" turns it on again
    const named = new Set([...plan.on, ...plan.off].map((n) => n.toLowerCase()));
    plan.off.push(...(was?.off ?? []).filter((n) => !named.has(n.toLowerCase())));
    const same = was && JSON.stringify({ ...was, why: '' }) === JSON.stringify({ ...plan, why: '' });
    this.kept = { plan, at: same && this.kept ? this.kept.at : new Date(this.d.now()).toISOString() };
    if (!same) {
      this.d.log(`ci runners: the ci_runners setting's plan: on ${plan.on.join(', ') || 'none'}; off ${plan.off.join(', ') || 'none'} (${plan.why || 'no reason given'}) (w9551)`);
      const text = JSON.stringify(this.kept);
      void (async () => this.d.write(text))().catch((e) => this.d.log(`ci runners: could not keep the plan: ${(e as Error).message}`));
    }
    this.refreshOff();
  }

  /** Whether the setting scales any runner folder here down. */
  scaledAny(): boolean {
    return this.offRoots.size > 0;
  }

  /** Whether the setting scaled this runner folder down (the load gate drains it). */
  scaledOff(root: string): boolean {
    return this.offRoots.has(key(root));
  }

  /**
   * w11667: whether scaledOff() can be relied on. A restarted daemon reads the kept plan at once but knows the plan's names
   * by folder only after a look at the runners; until then scaledOff() is false for every folder, and the load gate resumed
   * each runner that was off (LothLaptop, 2026-12-27 08:14Z: it took a job). The gate asks this before it resumes anything.
   */
  async ready(): Promise<boolean> {
    if (!this.looked) await this.look();
    return this.looked;
  }

  private refreshOff() {
    const off = new Set((this.kept?.plan.off ?? []).map((n) => n.toLowerCase()));
    this.offRoots = new Set(this.known.filter((r) => off.has(r.name.toLowerCase())).map((r) => key(r.root)));
  }

  private async nameOf(root: string): Promise<string> {
    // w11667: a .runner that cannot be read just now keeps the name it had, so its runner is not turned on by it
    return (await this.d.agentName(root)) ?? this.known.find((r) => key(r.root) === key(root))?.name ?? path.basename(flat(root));
  }

  /** Find the runners here and which of them the plan turns off. */
  private async look(): Promise<RunnerCensus> {
    const census = await this.d.census();
    const roots = new Map<string, string>();
    for (const l of [...census.listeners, ...census.workers]) roots.set(key(l.root), flat(l.root));
    for (const f of await this.d.folders()) if (!roots.has(key(f))) roots.set(key(f), flat(f));
    this.known = (await Promise.all([...roots.values()].map(async (root) => ({ root, name: await this.nameOf(root) })))).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    this.refreshOff();
    this.looked = true;
    return census;
  }

  /** Find the runners, refresh what is scaled off, start what the plan turns on and finds stopped; answers the report. */
  async tick(): Promise<CiRunnersReport | undefined> {
    if (this.busyTick) return undefined;
    this.busyTick = true;
    try {
      const census = await this.look();
      const plan = this.kept?.plan;
      const on = new Set((plan?.on ?? []).map((n) => n.toLowerCase()));
      const start = new Set((plan?.start ?? []).map((n) => n.toLowerCase()));
      const gate = this.d.gate();
      const timed = this.d.timedPaused();
      const runners: CiRunnerLocal[] = [];
      for (const r of this.known) {
        const l = census.listeners.find((x) => key(x.root) === key(r.root));
        const s = l && gate.suspended.find((p) => p.pid === l.pid);
        const setAside = !(await this.d.exists(path.join(r.root, '.runner'))) && (await this.d.exists(path.join(r.root, `.runner${SET_ASIDE}`)));
        const state: CiRunnerLocal['state'] = l ? (l.busy || census.workers.some((w) => key(w.root) === key(r.root)) ? 'busy' : s || timed.has(l.pid) ? 'suspended' : 'running') : setAside ? 'set-aside' : 'stopped';
        // w11510: a hold and a pause are told apart, and a runner the setting keeps off after a hold let go of it is scaled down
        const stopper = gate.hold && (gate.hold.pause ? 'pause' : 'hold');
        const scaled = !!s?.scaled || (!stopper && this.offRoots.has(key(r.root)));
        const by: CiRunnerLocal['by'] = state !== 'suspended' ? undefined : s ? (scaled ? 'scaled' : (stopper ?? 'gate')) : 'timed';
        const lower = r.name.toLowerCase();
        const word = on.has(lower) ? 'on' : this.offRoots.has(key(r.root)) ? 'off' : undefined;
        const health = this.d.healthOf?.(r.root);
        runners.push({ name: r.name, root: r.root, state, ...(by ? { by } : {}), ...(word ? { plan: word } : {}), ...(health ? { health } : {}) });
        if (state === 'stopped' && start.has(lower) && this.d.start) await this.startOne(r);
      }
      return { runners, at: new Date(this.d.now()).toISOString(), ...(this.kept ? { planAt: this.kept.at, ...(this.kept.plan.why ? { planWhy: this.kept.plan.why } : {}) } : {}) };
    } finally {
      this.busyTick = false;
    }
  }

  private async startOne(r: { root: string; name: string }) {
    const now = this.d.now();
    const last = this.started.get(key(r.root));
    if (last !== undefined && now - last < START_EVERY_MS) return;
    if (!(await this.d.exists(path.join(r.root, '.runner')))) return; // never one whose registration is not in place
    // asked last, with no await before the start: a hold may have come on during the look above
    const no = this.d.noStart();
    if (no) return;
    this.started.set(key(r.root), now);
    try {
      const said = await this.d.start!(r.root);
      this.d.log(`ci runners: runner ${r.name} (${r.root}) was stopped and the ci_runners setting runs it: ${said.slice(0, 200)} (w9551)`);
    } catch (e) {
      this.d.log(`ci runners: runner ${r.name} (${r.root}) could not be started: ${(e as Error).message.slice(0, 300)}; tried again in ${START_EVERY_MS / 60_000} minutes (w9551)`);
    }
  }
}

/** The folders of <root>/ffu-runners holding a registration (in place or set aside), never through a link. */
export function runnerFolders(root: string | undefined): string[] {
  if (!root) return [];
  const home = path.join(root, 'ffu-runners');
  try {
    return fs
      .readdirSync(home, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink())
      .map((e) => path.join(home, e.name))
      .filter((d) => fs.existsSync(path.join(d, '.runner')) || fs.existsSync(path.join(d, `.runner${SET_ASIDE}`)));
  } catch {
    return [];
  }
}

/** A folder's GitHub name, from its .runner or its set-aside .runner (a BOM tolerated). */
export function runnerAgentName(dir: string): string | undefined {
  const read = (p: string) => fs.readFileSync(p, 'utf8');
  const name = readRegistration(dir, read)?.agentName ?? readRegistration(dir, (p) => read(`${p}${SET_ASIDE}`))?.agentName;
  return name && /^[A-Za-z0-9._-]{1,120}$/.test(name) ? name : undefined;
}

/** The kept plan's file: <root>/tmp-daemon (a file only from the old <root>/tmp, which a worker can write, is not taken). */
export function readPlanFile(root: string, log: (line: string) => void): string | undefined {
  try {
    const r = readDaemonState(root, CI_RUNNER_PLAN_STATE, log);
    return r.old ? undefined : r.text;
  } catch {
    return undefined;
  }
}

/** Off the event loop (w11748). */
export function writePlanFile(root: string, text: string): Promise<void> {
  return writeDaemonStateLater(root, CI_RUNNER_PLAN_STATE, text);
}

/**
 * w11819: a build that fills the disk (machine/slotGrowthStop.ts) is ended by the daemon whose worker started it. Only the main
 * daemon measures. It ends its own portal's workers' builds alone (w11563), so it hands any other worker's build to the project
 * daemons that share the slots folder, in its answer to their report (machine/childAdmission.ts, every 15 s). A project's daemon
 * believes nothing of that but where to look: it ends a cargo only when it finds the process itself, compiling into that slot of
 * its own install folder, with the same start time, started by a worker of its own portal, and the drive still short.
 *
 * What is handed says the mode. It is never stronger than the computer's own `slotGrowthStopMode`, and "warn" while daemon.json
 * `slotGrowthHandMode` is unset. A build nobody took is left running: no daemon stands in for another.
 *
 * All of it goes over the loopback channel, so it is the same for a project whose daemon runs in the main daemon's program (w11567).
 */
import type { SlotGrowthStopMode } from './slotGrowthStop.ts';
import { BORN_SLACK_MS, buildsNow, endBuilds, gb, type SlotGrowthStopDeps } from './slotGrowthStop.ts';

/** An order older than this is not followed: the sizes and the drive are of another moment. */
export const ORDER_FRESH_MS = 45_000;

/** What is done with another portal's worker's build: never more than the computer's own mode does with its own. */
export function slotGrowthHandMode(computer: SlotGrowthStopMode, v: unknown): SlotGrowthStopMode {
  if (computer === 'off' || v === 'off') return 'off';
  return computer === 'on' && v === 'on' ? 'on' : 'warn'; // unset, or a typo, ends nothing
}

export function slotGrowthHandLine(computer: SlotGrowthStopMode, v: unknown): string {
  return `such a build of another project's worker, handed to that project's daemon: ${slotGrowthHandMode(computer, v)}${v === undefined ? ' (the default)' : ''} (daemon.json slotGrowthHandMode, never more than slotGrowthStopMode) (w11819)`;
}

export interface GrowthOrder {
  mode: 'warn' | 'on';
  /** "slot1", in the taker's own `<install folder>/ffu-sandboxes`. */
  slot: string;
  /** The cargo processes, with their start times (ms). */
  builds: { pid: number; born: number }[];
  targetBytes: number;
  capBytes: number;
  criticalBytes: number;
  at: number;
}

/** From another process: an order of the right shape, or none. */
export function growthOrderOf(v: unknown): GrowthOrder | undefined {
  const o = v as Partial<GrowthOrder> | null | undefined;
  const num = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
  if (!o || typeof o !== 'object' || (o.mode !== 'warn' && o.mode !== 'on') || typeof o.slot !== 'string' || !/^slot\d{1,6}$/.test(o.slot)) return undefined;
  if (!num(o.targetBytes) || !num(o.capBytes) || !num(o.criticalBytes) || !num(o.at) || !Array.isArray(o.builds) || !o.builds.length || o.builds.length > 100) return undefined;
  if (!o.builds.every((b) => b && Number.isInteger(b.pid) && b.pid > 1 && num(b.born))) return undefined;
  return { mode: o.mode, slot: o.slot, builds: o.builds.map(({ pid, born }) => ({ pid, born })), targetBytes: o.targetBytes, capBytes: o.capBytes, criticalBytes: o.criticalBytes, at: o.at };
}

/** In the main daemon: each project's orders, the newest for a slot, until its daemon asks. */
export class GrowthOrders {
  private waiting: { project: string; order: GrowthOrder }[] = [];
  private readonly log: (line: string) => void;
  constructor(log: (line: string) => void) {
    this.log = log;
  }

  give(project: string, order: GrowthOrder): void {
    // A newer one keeps its place in line: every look gives them all again, and the daemon takes one a report.
    const w = this.waiting.find((x) => x.project === project && x.order.slot === order.slot);
    if (w) w.order = order;
    else this.waiting.push({ project, order });
  }

  /** The project's oldest order, once, while it is fresh. */
  take(project: string, now = Date.now()): GrowthOrder | undefined {
    this.expire(now);
    const w = this.waiting.find((x) => x.project === project);
    this.waiting = this.waiting.filter((x) => x !== w);
    return w?.order;
  }

  /** Says which orders no daemon came for. */
  expire(now = Date.now()): void {
    const old = this.waiting.filter((w) => Math.abs(now - w.order.at) > ORDER_FRESH_MS);
    this.waiting = this.waiting.filter((w) => !old.includes(w));
    for (const { project, order: o } of old) this.log(`slot growth (w11819): project ${project}'s daemon did not ask within ${ORDER_FRESH_MS / 1000} s: ffu ${o.slot}'s build (pid ${o.builds.map((b) => b.pid).join(', ')}) is left running`);
  }
}

export type TakeOrderDeps = Pick<SlotGrowthStopDeps, 'free' | 'criticalBytes' | 'slotsDir' | 'procs' | 'workers' | 'born' | 'end' | 'holdFloorBytes' | 'log' | 'record' | 'now'>;

/** In a project's daemon: follows the main daemon's order for its own workers' builds. One at a time; it measures no folder. */
export class GrowthOrderTaker {
  private taking = false;
  private said = new Set<string>();
  private readonly d: TakeOrderDeps;
  constructor(d: TakeOrderDeps) {
    this.d = d;
  }

  /** Says once why a build was left running. */
  private left(o: GrowthOrder, why: string): number[] {
    if (this.first(`left:${why}:${o.mode}:${o.slot}:${o.builds.map((b) => `${b.pid}@${b.born}`).join()}`)) this.d.log(`slot growth (w11819): the main daemon named ffu ${o.slot}'s build (pid ${o.builds.map((b) => b.pid).join(', ')}); left alone: ${why}`);
    return [];
  }

  private first(key: string): boolean {
    if (this.said.has(key)) return false;
    if (this.said.size > 200) this.said.clear();
    this.said.add(key);
    return true;
  }

  /** The builds it ended (in "warn": would end). */
  async take(o: GrowthOrder): Promise<number[]> {
    const slots = this.d.slotsDir();
    const now = () => this.d.now?.() ?? Date.now();
    const stale = () => Math.abs(now() - o.at) > ORDER_FRESH_MS;
    if (!slots) return [];
    if (this.taking) return this.left(o, 'an order before it is still being followed');
    if (stale()) return this.left(o, 'the order is too old');
    this.taking = true;
    try {
      const found = await buildsNow(this.d, slots, o.slot);
      const asked = found.filter((b) => o.builds.some((x) => x.pid === b.pid && Math.abs(x.born - b.born) <= BORN_SLACK_MS));
      if (!asked.length) return this.left(o, 'it does not compile there any more');
      const mine = await this.d.workers(asked.map((b) => b.pid));
      const builds = asked.filter((b) => mine.has(b.pid));
      if (!builds.length) return this.left(o, "no worker of this project started it");
      const free = await this.d.free();
      const hold = this.d.holdFloorBytes();
      // The lower of the two critical lines: this daemon's own counts too.
      if (free === undefined || free >= Math.min(o.criticalBytes, this.d.criticalBytes())) return this.left(o, 'the drive is not under the critical line');
      if (hold !== undefined && free >= hold) return this.left(o, 'a timed run holds it');
      if (stale()) return this.left(o, 'the order is too old');
      const pids = builds.map((b) => b.pid);
      const ended = o.mode === 'on' ? await endBuilds(this.d, slots, o.slot, builds) : [];
      const key = `${o.mode}:${o.slot}:${builds.map((b) => `${b.pid}@${b.born}`).join()}`;
      if (this.first(key) || ended.length) {
        const what = o.mode === 'on' ? `ended ${ended.length} of ${pids.length}` : `would end ${pids.length}`;
        this.d.log(`slot growth (w11819${o.mode === 'on' ? '' : ', warn-only'}): ${what} cargo build(s) of this project's workers (pid ${pids.join(', ')}), as the main daemon measured: ${gb(free)} GB free, and ffu ${o.slot}'s cargo target holds ${gb(o.targetBytes)} GB, over the ${gb(o.capBytes)} GB cap`);
        this.d.record({ at: new Date(now()).toISOString(), trigger: 'slot-growth-stop', slotGrowthStop: o.mode, slot: o.slot, targetBytes: o.targetBytes, freeBytes: free, pids, ended, removed: 0, freedBytes: 0 });
      }
      return o.mode === 'on' ? ended : pids;
    } finally {
      this.taking = false;
    }
  }
}

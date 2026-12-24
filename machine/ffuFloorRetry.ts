/**
 * w10337: the FFU floor step (server/ffuFloor.ts) between passes. A pass keeps a released slot's target while it was in use minutes
 * ago, and the next pass is 15 min away (LOW_PASS_MINUTES): m3, 2026-12-23, slots 2 and 3 released at 18:02Z and 17:56Z, passes at
 * 17:59Z and 18:07Z at 16 and 15 GB free, both targets "within the settle time" at each, 20 GB left in place until a worker took
 * them by hand. So while the sandbox drive is under the floor the same step runs every FFU_FLOOR_RETRY_MINUTES, with the same plan
 * and the same checks right before each delete: it takes nothing a pass would not take at that moment.
 */
import { FFU_FLOOR_RETRY_MINUTES, runFfuFloor, type FfuFloorStep } from '../server/ffuFloor.ts';
import type { CleanupItem, CleanupRun } from '../server/cleanup.ts';

export interface FfuFloorRetryDeps {
  /** The daemon's step; undefined with ffuFloorMode off or no install folder. */
  step: () => FfuFloorStep | undefined;
  staleMode: () => 'on' | 'dry-run' | 'off';
  /** A pass or a busy-slot re-check is running: it judges the same slots. */
  waits: () => boolean;
  /** While a timed run is in flight: the free space it is left alone above. */
  holdFloorBytes: () => number | undefined;
  /** Only what lies inside the install folder. */
  fence: (items: CleanupItem[]) => CleanupItem[];
  /** runCleanup(items, guard, busyNow). */
  remove: (items: CleanupItem[]) => Promise<CleanupRun>;
  /** One entry for cleanup-log.jsonl and the portal's copy (portal_logs cleanup). */
  record: (entry: Record<string, unknown>) => void;
  now?: () => number;
}

export class FfuFloorRetry {
  private ticking = false;
  private lastTick = 0;
  private d: FfuFloorRetryDeps;
  constructor(d: FfuFloorRetryDeps) {
    this.d = d;
  }

  /** Runs now, or is due at its next minute: another sweep of the slots leaves it the turn (machine/slotGrowthStop.ts). */
  get turn(): boolean {
    return this.ticking || (this.d.now?.() ?? Date.now()) - this.lastTick >= FFU_FLOOR_RETRY_MINUTES * 60_000;
  }

  /** Called every minute (the daemon's timers). Answers what it removed, undefined when it did not run. */
  async maybeTick(): Promise<CleanupRun | undefined> {
    const now = this.d.now?.() ?? Date.now();
    if (this.ticking || now - this.lastTick < FFU_FLOOR_RETRY_MINUTES * 60_000 || this.d.waits()) return undefined;
    this.lastTick = now;
    const step = this.d.step();
    // Warn mode is said by the passes; every 2 min would only repeat it.
    if (!step || step.mode !== 'on' || this.d.staleMode() !== 'on') return undefined;
    this.ticking = true;
    try {
      const held = async () => {
        const hold = this.d.holdFloorBytes();
        return hold !== undefined && ((await step.free()) ?? 0) >= hold;
      };
      if (await held()) return undefined;
      const said: string[] = [];
      const none: CleanupRun = { removed: [], failed: [], bytes: 0 };
      const run = await runFfuFloor(
        { ...step, plan: async () => this.d.fence(await step.plan()), report: (t) => void said.push(t) },
        // A pass that started since the plan ends with this step itself; a timed run that started since is left alone too.
        async (items) => ((await held()) || this.d.waits() ? none : this.d.remove(items)),
      );
      if (run && (run.removed.length || run.failed.length)) for (const t of said) step.report?.(`between passes, ${t}`);
      if (run?.removed.length) this.d.record({ at: new Date(now).toISOString(), trigger: 'ffu-floor-retry', removed: run.removed.length, freedBytes: run.bytes, removedAll: run.removed, failed: run.failed.length, failedAll: run.failed });
      return run;
    } finally {
      this.ticking = false;
    }
  }
}

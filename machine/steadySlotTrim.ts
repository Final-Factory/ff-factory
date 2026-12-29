/**
 * w11648: trims the old build output of RELEASED ffu slots on a computer with `steadyFfu`, also while the stale-output clean-up only
 * lists (staleOutput mode dry-run). m3, 2026-12-27: its one slot held 28.9 GB, 13.4 GB of it stale; eight passes listed that and,
 * in dry-run, left it, while a take waited for 4.2 GB.
 *
 * What it takes is what a low pass's own slot rule plans (server/installLeftovers.ts, scope 'ffu-busy-retry') and only entries INSIDE
 * `ffu-sandboxes/slotN/target`: never a whole target (but `whole` below), a checkout, a stray target or anything else that rule may name. A slot with any
 * holder, whichever portal's worker it is, a slot freed from a worker because others waited (it is not told, and may still build
 * there), a slot slots.json does not name, and a state that cannot be read are left whole. The checks are asked before the slots'
 * lock is taken and again under it while the removal goes; at the next one a waiting take ends it.
 *
 * It also runs with nobody in line, once free disk is under what the portal asks for a new FFU start there (`startShort`): a start
 * refused for that never reaches this computer, so nothing here would ask for the trim that lets it in.
 *
 * A whole target goes in one case only (`whole`): FFU work waits, memory pressure is normal, no old output can go by itself, free disk is
 * still under what a new start needs, and clearing that one released slot makes room for a build. m3, 2026-12-29: 15.8 GB free, a build
 * in its warm 13.8 GB target needed 17 and was refused, a cold one after clearing it needed 24 of 29.6; staleOutput in dry-run keeps the
 * clean-up's own last step, which takes such a target, from running. What may go is that step's own plan (server/ffuFloor.ts), under the same lock and checks as the rest.
 *
 * It runs by the minute in the root's own daemon. A take the disk refused stands in the shared slots.json as a waiter marked `disk`,
 * from every project's workers, so that mark is the whole request: nothing else can be asked for through it.
 */
import path from 'node:path';
import type { CleanupItem, CleanupRun } from '../server/cleanup.ts';
import { ffuSlotMark, linkOnPath } from '../server/installLeftovers.ts';
import { holdSlotsLock, readSlotStateStrict, slotTakeUnderWay, slotTarget, type FfuSlotState } from './ffuSlots.ts';

export type SteadySlotTrimMode = 'on' | 'off';

/** config machines.cleanup.steadySlotTrim as the daemon got it: on when unset (an older portal), off for anything but "on". */
export const steadySlotTrimMode = (v: unknown): SteadySlotTrimMode => (v === undefined || v === 'on' ? 'on' : 'off');

/** Between two trims, and after one that found nothing to take. */
export const STEADY_TRIM_EVERY_MS = 5 * 60_000;
export const STEADY_TRIM_IDLE_MS = 15 * 60_000;
/** A refused take asks for a trim this long after it was last seen; older, only while the disk still is short (`short`): its worker may be gone. */
export const STEADY_TRIM_ASK_MS = 20 * 60_000;

export interface SteadySlotTrimDeps {
  root: string;
  /** Why it may not run now (the setting, steadyFfu, the stale-output mode off, not the root's own daemon), or undefined. Asked while it removes too. */
  off: () => string | undefined;
  /** Something else judges or clears the same slots, or a timed run is in flight: the next minute tries again. */
  waits: () => Promise<boolean>;
  /** The disk is low by the clean-up's own lines. */
  low: () => boolean;
  /** Free disk is under the floor for new FFU work (cargoFloorGB). Unknown is not short. */
  short: () => Promise<boolean>;
  /** Free disk is under what the portal asks before it starts a new FFU worker here (steadyFloorGB): how much of what. Unknown is not short. */
  startShort: () => Promise<string | undefined>;
  /** The slot rule's plan of a low pass, for these slots only. */
  plan: (slots: string[]) => Promise<CleanupItem[]>;
  /**
   * `wanted`: a build waits (`asked`: the disk refused a worker's take) and could start once there is room. `plan`: the released slots'
   * whole targets by the clean-up's last step (runFfuFloor), the longest unwritten first, each marked `strict`. `makesRoom`: whether
   * clearing one of `bytes` lets a start in, and why; `released`: every slot without a holder. Absent: none is ever taken whole.
   */
  whole?: {
    wanted: (asked: boolean) => boolean;
    plan: () => Promise<CleanupItem[]>;
    size: (it: CleanupItem) => Promise<number>;
    makesRoom: (slot: string, bytes: number, released: string[]) => Promise<{ room: string } | { kept: string }>;
  };
  /** The daemon's own busy checks of one item, asked before the slots' lock is taken, so a busy slot never takes it. Under the lock they are asked again. */
  busyNow: (it: CleanupItem) => Promise<string | undefined>;
  /** runCleanup with the daemon's guard; `busy` asks this module's checks and then the daemon's own. */
  remove: (items: CleanupItem[], busy: (it: CleanupItem) => Promise<string | undefined>) => Promise<CleanupRun>;
  /** Marks the deletes as the daemon's own writes (asDaemonWrite). */
  around?: <T>(folders: string[], f: () => Promise<T>) => Promise<T>;
  record: (entry: Record<string, unknown>) => void;
  /** Told once something went: the slots' report is read again, so a take that waits for the disk is woken sooner. */
  trimmed?: () => void;
  log: (line: string) => void;
  now?: () => number;
  lockWaitMs?: number;
}

const inside = (p: string, dir: string) => {
  const r = path.relative(dir, p);
  return !!r && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r);
};

/** The plan's items this trim may take from `target`: entries inside it, never the target itself. */
export function trimItems(items: CleanupItem[], target: string): CleanupItem[] {
  return items.filter((it) => {
    if (it.rule !== 'ffu-slot-target' && it.rule !== 'ffu-slot-nested-target') return false;
    if (it.members) return it.members.length > 0 && path.relative(target, it.path) === '' && it.members.every((m) => inside(m, target));
    return inside(it.path, target);
  });
}

/** The plan's item that is `target` itself, whole, and that the delete checks again by the last step's strict rules; any other is refused. */
export const wholeItem = (items: CleanupItem[], target: string, slot: string): CleanupItem | undefined =>
  items.find((it) => it.rule === 'ffu-slot-target' && !it.members && path.relative(target, it.path) === '' && it.ffuSlot?.id === slot && !!it.ffuSlot.strict);

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;

export class SteadySlotTrim {
  private ticking = false;
  private nextAt = 0;
  /** After a trim for a start (`startShort`) found nothing: only that reason waits, never a take the disk refuses meanwhile. */
  private startNextAt = 0;
  private said = '';
  private d: SteadySlotTrimDeps;
  constructor(d: SteadySlotTrimDeps) {
    this.d = d;
  }

  get busy(): boolean {
    return this.ticking;
  }

  /** Said once while it stays the same. */
  private once(line: string) {
    if (line !== this.said) this.d.log(line);
    this.said = line;
  }

  /** Called every minute. Answers what it removed, undefined when it did not run. */
  async maybeTick(): Promise<CleanupRun | undefined> {
    const now = this.d.now ?? Date.now;
    if (this.ticking || now() < this.nextAt || this.d.off()) return undefined;
    this.ticking = true;
    try {
      let state: FfuSlotState;
      try {
        state = readSlotStateStrict(this.d.root);
      } catch (e) {
        this.once(`ffu slot trim (w11648): nothing trimmed: which slots are held could not be read (${(e as Error).message})`);
        return undefined;
      }
      const asks = state.waiters?.filter((w) => w.disk) ?? [];
      const waiter = asks.find((w) => now() - (Date.parse(w.seen) || 0) < STEADY_TRIM_ASK_MS) ?? (asks.length && (await this.d.short()) ? asks[0] : undefined);
      const asked = waiter ? `the disk refused the take of worker ${waiter.session}` : this.d.low() ? 'the disk is low' : undefined;
      const forStart = !asked && now() >= this.startNextAt && state.slots.some((s) => !s.holder);
      const why = asked ?? (forStart ? await this.d.startShort() : undefined);
      if (!why) return undefined;
      const freed = state.slots.filter((s) => !s.holder && s.freedContended);
      if (freed.length) this.once(`ffu slot trim (w11648): ${freed.map((s) => `${s.id}: kept though ${why}: freed from ${s.freedFrom ?? 'a worker'}, which may still build there`).join('; ')}`);
      const free = state.slots.filter((s) => !s.holder && !s.freedContended && /^slot\d+$/.test(s.id));
      if (!free.length || (await this.d.waits())) return undefined;
      const out: CleanupRun = { removed: [], failed: [], bytes: 0 };
      for (const s of free) {
        const run = await this.trim(s.id, ffuSlotMark(s), why).catch((e): CleanupRun => ({ removed: [], failed: [{ path: slotTarget(this.d.root, s.id), why: `the check failed: ${(e as Error).message}` }], bytes: 0 }));
        out.removed.push(...run.removed);
        out.failed.push(...run.failed);
        out.bytes += run.bytes;
        for (const r of run.removed) this.d.log(`ffu slot trim (w11648): ${s.id}: ${gb(r.bytes)} removed, because ${why}: ${r.why}`);
        if (run.failed.length) this.once(`ffu slot trim (w11648): ${s.id}: ${run.removed.length ? 'the rest is kept' : 'kept'}: ${run.failed.map((f) => f.why).join('; ')}`);
      }
      const wanted = !!this.d.whole?.wanted(!!waiter);
      const short = out.removed.length || out.failed.length || !wanted ? undefined : await this.d.startShort();
      if (short) {
        const run = await this.clearOne(free, short).catch((e): CleanupRun => ({ removed: [], failed: [{ path: this.d.root, why: `the check failed: ${(e as Error).message}` }], bytes: 0 }));
        out.removed.push(...run.removed);
        out.failed.push(...run.failed);
        out.bytes += run.bytes;
      }
      // One given back a moment ago is not settled yet, and work may be queued or the pressure pass: looked at again in 5 minutes, not 15.
      const unasked = !!this.d.whole && !wanted;
      const settling = unasked || (!!short && free.some((s) => now() - (Date.parse(s.usedAt ?? '') || 0) < STEADY_TRIM_IDLE_MS));
      const idle = !out.removed.length && !out.failed.length && !settling;
      if (idle && forStart) this.startNextAt = now() + STEADY_TRIM_IDLE_MS;
      else if (forStart && unasked && !out.removed.length && !out.failed.length) this.startNextAt = now() + STEADY_TRIM_EVERY_MS; // a take the disk refuses meanwhile is still seen within the minute
      else this.nextAt = now() + (idle ? STEADY_TRIM_IDLE_MS : STEADY_TRIM_EVERY_MS);
      if (out.removed.length) {
        this.said = '';
        this.d.record({ at: new Date(now()).toISOString(), trigger: 'steady-slot-trim', why, removed: out.removed.length, freedBytes: out.bytes, removedAll: out.removed, failed: out.failed.length, failedAll: out.failed });
        this.d.trimmed?.();
      }
      return out;
    } finally {
      this.ticking = false;
    }
  }

  /** Why the slot is not free to trim any more: turned off, taken or used since the plan, or a take under way. */
  private async taken(id: string, mark: string, ours?: string): Promise<string | undefined> {
    const off = this.d.off();
    if (off) return off;
    let s;
    try {
      s = readSlotStateStrict(this.d.root).slots.find((x) => x.id === id);
    } catch (e) {
      return `which slots are held could not be read (${(e as Error).message})`;
    }
    if (!s) return 'the slot is gone from slots.json';
    if (s.holder) return `taken by ${s.holder}: only a released slot is trimmed`;
    if (s.freedContended) return 'freed from a worker that may still build there';
    if (ffuSlotMark(s) !== mark) return 'the slot was taken and released since the plan';
    return slotTakeUnderWay(this.d.root, { ours });
  }

  /** The first released slot whose whole target, cleared, makes room for a start. At most one: the next build is cold then. */
  private async clearOne(free: FfuSlotState['slots'], short: string): Promise<CleanupRun> {
    const none: CleanupRun = { removed: [], failed: [], bytes: 0 };
    const w = this.d.whole!;
    const plan = await w.plan();
    for (const it of plan) {
      const s = free.find((x) => wholeItem([it], slotTarget(this.d.root, x.id), x.id));
      if (!s) continue;
      const target = slotTarget(this.d.root, s.id);
      const room = await w.makesRoom(s.id, await w.size(it), free.map((x) => x.id));
      if ('kept' in room) {
        this.once(`ffu slot trim (w11648): ${s.id}: its whole target is kept though ${short}: ${room.kept}`);
        continue;
      }
      const why = `${short}, no old output there can go by itself, and ${room.room}`;
      const link = await linkOnPath(this.d.root, target, false);
      const run = link ? { ...none, failed: [{ path: target, why: link }] } : await this.take([{ ...it, why: `${it.why} (w11648: released slot, ${why})` }], s.id, ffuSlotMark(s));
      for (const r of run.removed) this.d.log(`ffu slot trim (w11648): ${s.id}: its whole target, ${gb(r.bytes)}, removed, because ${why}`);
      if (run.failed.length) this.once(`ffu slot trim (w11648): ${s.id}: its whole target is kept: ${run.failed.map((f) => f.why).join('; ')}`);
      return run;
    }
    return none;
  }

  private async trim(id: string, mark: string, why: string): Promise<CleanupRun> {
    const none: CleanupRun = { removed: [], failed: [], bytes: 0 };
    const target = slotTarget(this.d.root, id);
    const kept = (w: string): CleanupRun => ({ ...none, failed: [{ path: target, why: w }] });
    const link = await linkOnPath(this.d.root, target, false);
    if (link) return kept(link);
    const plan = await this.d.plan([id]);
    const items = trimItems(plan, target).map((it) => ({ ...it, why: `${it.why} (w11648: released slot, ${why})` }));
    if (!items.length) {
      if (plan.length) this.once(`ffu slot trim (w11648): ${id}: nothing trimmed though ${why}: the clean-up's rule would take more than old build output there, which this never does (${plan.map((it) => `${path.basename(it.path)}: ${it.why}`).join('; ').slice(0, 300)})`);
      return none;
    }
    return this.take(items, id, mark);
  }

  /** Removes `items`, all of slot `id`'s target, with the slots' lock held and every check asked before it and under it. */
  private async take(items: CleanupItem[], id: string, mark: string): Promise<CleanupRun> {
    const target = slotTarget(this.d.root, id);
    const kept = (w: string): CleanupRun => ({ removed: [], failed: [{ path: target, why: w }], bytes: 0 });
    for (const it of items) {
      const busy = await this.d.busyNow(it);
      if (busy) return kept(busy);
    }
    const around = this.d.around ?? ((_folders, f) => f());
    return around([target], async () => {
      const hold = await holdSlotsLock(this.d.root, 'clean-up', { waitMs: this.d.lockWaitMs ?? 5_000 });
      if ('why' in hold) return kept(hold.why);
      try {
        return await this.d.remove(items, async () => ((await hold.holds()) ? this.taken(id, mark, hold.ours) : "the slots' lock is no longer this trim's"));
      } finally {
        await hold.release().catch((e) => this.d.log(`ffu slot trim (w11648): the slots' lock could not be given back: ${(e as Error).message}; the next take clears it once it is 15 min old`));
      }
    });
  }
}

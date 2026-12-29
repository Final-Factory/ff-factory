import { FFU_NEW_SLOT_MIN_FREE_GB, cargoFloorGB } from '../shared/capacity.ts';
import { sizePlan, type CleanupGuard, type CleanupItem, type CleanupRun } from './cleanup.ts';
import { newestTopWrite, planInstallLeftovers, runnerFirstSettings, type ProcLite } from './installLeftovers.ts';
import type { ProcPlace } from './procPlaces.ts';
import type { StalePlan } from './staleOutput.ts';

/**
 * w10337 (lothsahn: "We should not have to constantly dispatch cleanup workers. It should be automatic"): a computer with ffu
 * build slots keeps the free space a new FFU worker needs. Until then the clean-up began at 20 GB (30 on lothdesktop), at or
 * under the 30 GB below which placement refuses FFU work, so on 2026-12-23 m5, m3, biscuit and lothdesktop sat at 17 to 30 GB
 * with free agent seats, refusing it for hours while their passes kept every released slot's target warm.
 *
 * Two parts, both by daemon.json `ffuFloorMode`:
 * - the line a pass starts at (ffuRoomSoftGB), above the floor by a margin for the builds already running;
 * - the pass's last step (runFfuFloor): still under the floor once everything else went, released slots' whole targets go, the
 *   longest unwritten first, and only until the floor is met.
 */
export type FfuFloorMode = 'off' | 'warn' | 'on';

const GB = 1024 ** 3;

/** Room above the floor when a pass starts: at the 21 GB an hour m5 filled at (2026-12-23), the 15 min to the next low pass. */
export const FFU_ROOM_MARGIN_GB = 5;

/** The free space (GB) a clean-up aims to keep on a computer with ffu slots: what a new slot needs, plus the margin. */
export const ffuRoomLineGB = (warnGB?: number, buildGB?: number): number => Math.max(cargoFloorGB(warnGB, buildGB), FFU_NEW_SLOT_MIN_FREE_GB) + FFU_ROOM_MARGIN_GB;

/**
 * The line and floor the clean-up's passes go by (CleanupSettings.room) while the sandbox drive itself is under the line. Judged
 * by that drive alone: the clean-up watches the home folder's too, and a full C: on Windows is no reason to clear F:'s caches.
 */
export function ffuRoom(o: { mode: FfuFloorMode; hasSlots: boolean; warnGB?: number; buildGB?: number; sandboxFreeBytes?: number }): { lineGB: number; floorGB: number } | undefined {
  if (o.mode === 'off' || !o.hasSlots || o.sandboxFreeBytes === undefined) return undefined;
  const lineGB = ffuRoomLineGB(o.warnGB, o.buildGB);
  return o.sandboxFreeBytes < lineGB * GB ? { lineGB, floorGB: cargoFloorGB(o.warnGB, o.buildGB) } : undefined;
}

/** Whether the sandbox drive is under the floor itself, where FFU work is refused. Unknown free space: no. */
export const underFfuFloor = (freeBytes: number | undefined, warnGB?: number, buildGB?: number): boolean => freeBytes !== undefined && freeBytes < cargoFloorGB(warnGB, buildGB) * GB;

/** While under the floor, slots a build kept busy are looked at this often (w6290's re-check, 5 min otherwise): gaps between builds are short. */
export const FFU_FLOOR_RETRY_MINUTES = 2;

/** Of a plan's items, the released slots' targets (they carry their slot's mark), the longest unwritten first. */
export async function releasedTargetsOldestFirst(items: CleanupItem[], written: (target: string) => Promise<number>): Promise<CleanupItem[]> {
  const at = await Promise.all(items.filter((i) => i.ffuSlot).map(async (i) => ({ i, w: await written(i.path) })));
  return at.sort((a, b) => a.w - b.w).map((x) => x.i);
}

export interface FfuFloorStep {
  mode: 'warn' | 'on';
  floorBytes: number;
  /** The sandbox drive's free space now. */
  free(): Promise<number | undefined>;
  /** The released slots' whole targets, the longest unwritten first, each with its slot's mark (ffuSlotBusyNow). */
  plan(): Promise<CleanupItem[]>;
  size(it: CleanupItem): Promise<number>;
  report?(text: string): void;
  /** What the last plan kept of released slots because it was in use minutes ago, for the pass's log. */
  kept?(): NonNullable<StalePlan['held']>;
}

/** The daemon's step (machine/daemon.ts), by its daemon.json: none when `ffuFloorMode` is off or it has no install folder. */
export function ffuFloorStepOf(o: {
  cfg: Parameters<typeof runnerFirstSettings>[0] & { root?: string };
  floorBytes: number;
  free: FfuFloorStep['free'];
  guard(): CleanupGuard | Promise<CleanupGuard>;
  procs(): Promise<ProcLite[] | undefined>;
  /** Tests name them; read from the system otherwise. */
  places?: () => Promise<ProcPlace[] | undefined>;
  report?: FfuFloorStep['report'];
  /** False: what was kept is not measured (the re-check between passes, every 2 min). */
  sayKept?: boolean;
}): FfuFloorStep | undefined {
  const { ffuFloorMode: mode, ...settings } = runnerFirstSettings(o.cfg);
  const root = o.cfg.root;
  if (mode === 'off' || !root) return undefined;
  let kept: NonNullable<StalePlan['held']> = [];
  return {
    mode,
    floorBytes: o.floorBytes,
    free: o.free,
    plan: async () => {
      const p = await planInstallLeftovers({ root, sandboxes: [], tempRoots: [], guard: await o.guard(), procs: await o.procs(), self: [process.pid, process.ppid], ...(o.places ? { places: o.places } : {}), scope: 'ffu-slots', low: true, critical: true, floor: true, ...(o.sayKept === false ? { heldMinBytes: Infinity } : {}), settings: { ...settings, ffuFloorMode: mode, runnerFirstMode: 'off' } });
      kept = p.held ?? [];
      return releasedTargetsOldestFirst(p.items, newestTopWrite);
    },
    size: async (it) => (await sizePlan([it])).reduce((n, x) => n + x.bytes, 0),
    report: o.report,
    kept: () => kept,
  };
}

/**
 * The last step of a pass. One target at a time, the free space read again between them; what was removed counts too, since a
 * drive may show freed space late (APFS). In warn mode nothing goes: the line says which targets would have.
 */
export async function runFfuFloor(s: FfuFloorStep, remove: (items: CleanupItem[]) => Promise<CleanupRun>): Promise<CleanupRun | undefined> {
  const start = await s.free();
  if (start === undefined || start >= s.floorBytes) return undefined;
  const items = await s.plan();
  const gb = (b: number) => `${(b / GB).toFixed(1)} GB`;
  const done: CleanupRun = { removed: [], failed: [], bytes: 0 };
  const would: string[] = [];
  let gained = 0;
  for (const it of items) {
    const free = s.mode === 'on' ? await s.free() : start;
    if (Math.max(free ?? 0, start + gained) >= s.floorBytes) break;
    if (s.mode === 'warn') {
      const b = await s.size(it);
      gained += b;
      would.push(`${it.path} (${gb(b)}; ${it.why})`);
      continue;
    }
    const r = await remove([it]);
    gained += r.bytes;
    done.removed.push(...r.removed);
    done.failed.push(...r.failed);
    done.bytes += r.bytes;
  }
  const short = start + gained < s.floorBytes ? `, still ${gb(s.floorBytes - start - gained)} short: what is left is held, in use, just written or could not be judged` : '';
  const head = `ffu floor (w10337): ${gb(start)} free, under the ${gb(s.floorBytes)} a new FFU worker needs`;
  if (s.mode === 'warn') s.report?.(`${head}; warn-only, would remove ${would.length} released slot target(s), ${gb(gained)}${short}${would.length ? `: ${would.join('; ')}` : ''}`);
  else s.report?.(`${head}; removed ${done.removed.length} of ${items.length} released slot target(s), ${gb(done.bytes)}${short}${done.failed.length ? `; kept: ${done.failed.map((f) => `${f.path} (${f.why})`).join('; ')}` : ''}`);
  return s.mode === 'on' ? done : undefined;
}

/** How often a busy slot kept by a pass is judged again: sooner while the computer is refused FFU work for space. */
export const ffuFloorRetryMinutes = (under: boolean, configured: number): number => (under ? Math.min(FFU_FLOOR_RETRY_MINUTES, configured) : configured);

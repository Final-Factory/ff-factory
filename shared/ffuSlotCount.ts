// w10899: how many ffu build slots a computer may have, as a live setting on its machine record (the machine_settings tool,
// setting ffuBuildSlots), and what a slot report means under it. The same code, default and tool for every computer.
//
// lothsahn, 2026-12-24 (w10899): "Remember our rule that everything needs to be standard across all machines. If machines
// differ, it should be a setting you can change. So make sure that gets built as a setting you can adjust that will take effect."
//
// The portal sends the count to the computer's daemon (ToDaemon ffu_slot_count) when it changes and at every connect; the
// daemon keeps it in <worker root>/ffu-slot-count.json, which every ffu-slot run reads (machine/ffuSlots.ts liveFfuSlotMax).
import type { FfuSlotsReport, FfuSlotView } from './types.ts';

/** A computer's ffu build slots where nobody set a count: a guess, 4 x the 16 GB cap = 64 GB at most (docs/ffu-sandboxes.md). */
export const FFU_SLOTS_DEFAULT_MAX = 4;
/** The most a count may be: the slots the machine's guards, build gate and compile cache are laid out for. */
export const FFU_SLOTS_MOST = 4;

/** The machine_settings name of the count. */
export const FFU_SLOT_SETTING = 'ffuBuildSlots';

/** The count as a coordinator set it: who, why, when. No entry: FFU_SLOTS_DEFAULT_MAX. */
export interface FfuSlotCountEntry {
  count: number;
  why: string;
  by: string;
  at: string;
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= FFU_SLOTS_MOST;

/** A count read from a file or a message, or undefined when it is none. */
export const ffuSlotCountIn = (v: unknown): number | undefined => (isCount(v) ? v : undefined);

/** The slots a computer may have now: its entry's, else the default. */
export const ffuSlotCountOf = (m: { ffuSlotCount?: FfuSlotCountEntry } | undefined): number => ffuSlotCountIn(m?.ffuSlotCount?.count) ?? FFU_SLOTS_DEFAULT_MAX;

/** The tool's value as given: a whole number (or its text, as some MCP clients send it) in range, or "default". Throws on any other. */
export function ffuSlotCountArg(v: number | string): number | 'default' {
  const t = typeof v === 'string' ? v.trim().toLowerCase() : v;
  if (t === 'default') return t;
  const n = typeof t === 'string' && /^\d{1,3}$/.test(t) ? Number(t) : t;
  if (isCount(n)) return n;
  throw new Error(`machine_settings: ${FFU_SLOT_SETTING} takes a whole number from 1 to ${FFU_SLOTS_MOST}, or default (${FFU_SLOTS_DEFAULT_MAX}), not "${v}"${String(n) === '0' ? '. For no build work there at all, set noBuildWork on' : ''}`);
}

/** Whether slot `id` is above a count of `max`: slot3 and slot4 at 2. */
export const overSlotCount = (id: string, max: number): boolean => Number(/^slot(\d+)$/.exec(id)?.[1] ?? 0) > max;

type Slots = readonly { id: string; holder?: string }[];
const heldOf = (slots: Slots) => slots.filter((s) => s.holder).length;

/** How many slots may still be made under a count of `max`: no more than the ids it allows, and none held above it. */
export const slotsToMake = (slots: Slots, max: number): number => Math.max(0, Math.min(max - slots.filter((s) => !overSlotCount(s.id, max)).length, max - heldOf(slots)));

/** How many released slots may be handed out under a count of `max`: a held slot above it uses up one of the count. */
export const slotsToHandOut = (slots: Slots, max: number): number => Math.max(0, max - heldOf(slots));

/** Why no take gets slot `s` under a count of `max`, whatever its own state, or undefined. */
export function countBars(s: { id: string; holder?: string }, slots: Slots, max: number): string | undefined {
  const held = heldOf(slots);
  if (overSlotCount(s.id, max)) return s.holder ? `above this computer's count of ${max}: removed once its holder is done` : `released, and above this computer's count of ${max}: it is removed`;
  if (s.holder ? held > max : held >= max) return `this computer's count is ${max}, and ${held} are held`;
  return undefined;
}

/**
 * A slot report under a count of `max` (or the daemon's own, when that is lower): slots above it are marked `over` and are
 * free to nobody, and no more released ones are free than the count leaves. A stale hold stays marked stale, so the daemon's
 * sweep still frees it. The portal reads every report through this, so a lower count holds at once, also with a daemon
 * that is offline or older than the setting. The same report again gives the same answer.
 */
export function limitFfuReport(r: FfuSlotsReport, count: number): FfuSlotsReport {
  const max = Math.min(count, r.max);
  const reported = r.reportedMax ?? r.max;
  let left = slotsToHandOut(r.slots, max);
  const slots = r.slots.map((s): FfuSlotView => {
    const over = overSlotCount(s.id, max);
    const bar = countBars(s, r.slots, max) ?? (!s.holder && s.free && left-- <= 0 ? `released, but this computer's count of ${max} leaves no more to hand out` : undefined);
    const { over: _over, ...rest } = s;
    if (!bar) return rest;
    const why = s.why?.includes(bar) ? s.why : s.holder && s.why ? `${s.why}; ${bar}` : bar;
    return { ...rest, free: false, ...(over ? { over: true } : {}), why };
  });
  return { ...r, max, slots, ...(reported !== max ? { reportedMax: reported } : {}) };
}

/**
 * The setting read back live: the count set (by whom, when, why) or the default, the count the computer really uses as its
 * daemon last said, and why they differ when they do.
 */
export function ffuSlotCountLine(m: { online?: boolean; ffuSlotCount?: FfuSlotCountEntry }, r: FfuSlotsReport | undefined): string {
  const e = m.ffuSlotCount;
  const set = ffuSlotCountOf(m);
  const head = `FFU build slots (w10899, machine_settings ${FFU_SLOT_SETTING}): ${e ? `${set} set by ${e.by} at ${e.at.slice(0, 16).replace('T', ' ')}Z: ${e.why}` : `${set} (default)`}`;
  if (!r) return `${head}; in use there: not known (${m.online ? 'its daemon reported no slots: none was made there yet, or it just started' : 'its daemon is offline'})`;
  const uses = r.reportedMax ?? r.max;
  const over = r.slots.filter((s) => overSlotCount(s.id, set));
  const held = over.filter((s) => s.holder).map((s) => s.id);
  const going = over.filter((s) => !s.holder).map((s) => s.id);
  const parts = [`in use there: ${uses} (its report of ${r.at.slice(11, 16)} UTC), ${r.slots.length} on disk, ${heldOf(r.slots)} held`];
  if (uses !== set) parts.push(`DIFFERS: ${m.online ? `its daemon takes the count within about 2 minutes; still so after that, its daemon is older than this setting (new work is placed by ${Math.min(set, uses)} already)` : 'its daemon is offline and takes the count when it links again'}`);
  if (held.length) parts.push(`${held.join(', ')} above the count still held: removed when done`);
  if (going.length) parts.push(`${going.join(', ')} above the count released: removed by the daemon's next sweep`);
  return `${head}; ${parts.join('; ')}`;
}

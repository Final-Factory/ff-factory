/**
 * w11640: removes the build output (`target/`) of named, released ffu slots and nothing else, for `machine_cleanup` with
 * `ffu_slots`. A person approved it, so the clean-up's own keep rules (a warm slot, a settle time, staleOutput on dry-run) do not
 * apply; what guards a worker's build does: each slot is judged again under the slots' lock, right before its delete and once more
 * after the rename that starts it (runCleanup), and one that is held, used or being taken stays, with the reason.
 */
import fs from 'node:fs';
import path from 'node:path';
import { runCleanup, sizeOf, unpushedWorkWhy, type CleanupGuard, type CleanupItem, type CleanupRun } from '../server/cleanup.ts';
import { ffuSlotMark, linkOnPath, repoInCache, runsFromDir, type ProcLite } from '../server/installLeftovers.ts';
import type { ProcPlace } from '../server/procPlaces.ts';
import { ffuSlotsAsked, type FfuSlotClearResult, type FfuSlotClearRow } from '../shared/ffuSlotClear.ts';
import { holdSlotsLock, readSlotStateStrict, slotTakeUnderWay, slotTarget, type SlotsLockHold } from './ffuSlots.ts';

export interface FfuSlotClearDeps {
  root: string;
  guard: () => CleanupGuard;
  /** The machine's processes, read now; undefined (or none at all) when they cannot be read. */
  procs: () => Promise<ProcLite[] | undefined>;
  places: () => Promise<ProcPlace[] | undefined>;
  /** Marks the deletes as the daemon's own writes (asDaemonWrite). */
  around?: <T>(folders: string[], f: () => Promise<T>) => Promise<T>;
  /** One clean-up log entry for each delete. */
  record: (entry: Record<string, unknown>) => void;
  log: (line: string) => void;
  lockWaitMs?: number;
  platform?: NodeJS.Platform;
  /** Tests: the delete itself. */
  remove?: typeof runCleanup;
}

export async function clearFfuSlots(d: FfuSlotClearDeps, o: { slots: string[]; dryRun?: boolean; by: string }): Promise<FfuSlotClearResult> {
  const slots = ffuSlotsAsked(o.slots) ?? ffuSlotsAsked([])!;
  let known: string[];
  try {
    known = readSlotStateStrict(d.root).slots.map((s) => s.id);
  } catch (e) {
    throw new Error(`which ffu slots this computer has could not be read (${(e as Error).message}). Nothing was removed.`);
  }
  const unknown = slots.filter((s) => !known.includes(s));
  if (unknown.length) throw new Error(`${unknown.join(', ')}: no such ffu slot on this computer (it has ${known.join(', ') || 'none'}). Nothing was removed.`);
  const rows: FfuSlotClearRow[] = [];
  for (const slot of slots) {
    const row = await (o.dryRun ? look(d, slot) : clear(d, slot, o.by)).catch((e): FfuSlotClearRow => ({ slot, path: slotTarget(d.root, slot), outcome: 'kept', why: `the check failed: ${(e as Error).message}` }));
    rows.push(row);
    if (!o.dryRun) d.log(`ffu slot clear (w11640), asked by ${o.by}: ${slot}: ${row.outcome}${row.bytes !== undefined ? ` ${(row.bytes / 2 ** 30).toFixed(2)} GB` : ''}${row.why ? `: ${row.why}` : ''}`);
  }
  return { at: new Date().toISOString(), ...(o.dryRun ? { dryRun: true } : {}), by: o.by, rows };
}

/** Why the slot is not free to clear by its state and its locks, or undefined. */
async function taken(d: FfuSlotClearDeps, slot: string, hold?: SlotsLockHold): Promise<string | undefined> {
  if (hold && !(await hold.holds())) return "the slots' lock is no longer this clean-up's";
  const s = readSlotStateStrict(d.root).slots.find((x) => x.id === slot);
  if (!s) return 'the slot is gone from slots.json';
  if (s.holder) return `taken by ${s.holder}${s.takenAt ? ` since ${s.takenAt}` : ''}: only a released slot is cleared`;
  return slotTakeUnderWay(d.root, { ours: hold?.ours });
}

/** Why the slot's target stays now, or undefined. `movedTo`: the name it has while its delete can still be called off. */
async function keeps(d: FfuSlotClearDeps, slot: string, o: { hold?: SlotsLockHold; movedTo?: string; deep?: boolean } = {}): Promise<string | undefined> {
  const no = await taken(d, slot, o.hold);
  if (no) return no;
  const target = slotTarget(d.root, slot);
  const at = o.movedTo ?? target;
  const st = await fs.promises.lstat(at);
  if (st.isSymbolicLink() || !st.isDirectory()) return `${at} is not a plain folder`;
  // A delete off Windows takes a link inside away and never follows it. On Windows a junction can pass for a folder, so any leading out keeps the target.
  const link = await linkOnPath(d.root, at, (d.platform ?? process.platform) === 'win32' && (!!o.deep || !!o.movedTo));
  if (link) return link;
  const repo = o.deep ? await repoInCache(at, (dir, gone) => unpushedWorkWhy(dir, 60_000, 0, gone)) : undefined;
  if (repo) return `it ${repo}`;
  const [procs, places] = await Promise.all([d.procs().catch(() => undefined), d.places().catch(() => undefined)]);
  const list = procs?.length ? procs : undefined; // this process at least runs, so an empty list was not read
  const used = (await runsFromDir(target, path.dirname(target), list, places)) ?? (o.movedTo ? await runsFromDir(o.movedTo, o.movedTo, list, places) : undefined);
  return used ?? taken(d, slot, o.hold);
}

const there = (p: string) => fs.promises.lstat(p).then(() => true, (e: NodeJS.ErrnoException) => {
  if (e.code === 'ENOENT') return false;
  throw e;
});

async function look(d: FfuSlotClearDeps, slot: string): Promise<FfuSlotClearRow> {
  const at = slotTarget(d.root, slot);
  const base = { slot, path: at };
  const no = await taken(d, slot);
  if (no) return { ...base, outcome: 'kept', why: no };
  if (!(await there(at))) return { ...base, outcome: 'empty', why: 'it has no target folder' };
  const why = await keeps(d, slot, { deep: true });
  return why ? { ...base, outcome: 'kept', why } : { ...base, outcome: 'would-remove', bytes: await sizeOf(at) };
}

async function clear(d: FfuSlotClearDeps, slot: string, by: string): Promise<FfuSlotClearRow> {
  const at = slotTarget(d.root, slot);
  const base = { slot, path: at };
  const around = d.around ?? ((_folders, f) => f());
  return around([at], async () => {
    // Before the lock too: a held slot answers at once, and no take waits for the walk.
    const first = await look(d, slot);
    if (first.outcome !== 'would-remove') return first;
    const hold = await holdSlotsLock(d.root, 'clean-up', { waitMs: d.lockWaitMs });
    if ('why' in hold) return { ...base, outcome: 'kept', why: hold.why };
    let run: CleanupRun;
    try {
      const s = readSlotStateStrict(d.root).slots.find((x) => x.id === slot);
      const item: CleanupItem = { path: at, rule: 'ffu-slot-target', why: `build output of released ffu slot ${slot}, asked for by name by ${by} (w11640)`, ffuSlot: { id: slot, mark: ffuSlotMark(s) } };
      let asked = false;
      run = await (d.remove ?? runCleanup)([item], d.guard(), async (it) => {
        const deep = !asked;
        asked = true;
        if (!it.movedTo && !(await there(at))) return undefined; // runCleanup then finds nothing to rename
        return keeps(d, slot, { hold, movedTo: it.movedTo, deep });
      });
    } finally {
      await hold.release().catch((e) => d.log(`ffu slot clear (w11640): the slots' lock could not be given back: ${(e as Error).message}; the next take clears it once it is 15 min old`));
    }
    if (run.removed.length || run.failed.length) {
      d.record({ at: new Date().toISOString(), trigger: 'ffu-slots', by, removed: run.removed.length, freedBytes: run.bytes, removedAll: run.removed, failed: run.failed.length, failedAll: run.failed });
    }
    if (run.removed.length) return { ...base, outcome: 'removed', bytes: run.bytes };
    if (run.failed.length) return { ...base, outcome: 'kept', why: run.failed.map((f) => f.why.replace(/^kept: /, '')).join('; ') };
    return { ...base, outcome: 'empty', why: 'its target went meanwhile (another clean-up pass)' };
  });
}

/**
 * w11267: how a computer's noNewHeavyWork setting ends by itself (docs/machines.md): at a time (`until`), or when a request
 * closes (`untilRequest`), whichever comes first. Read from the record and the ledger at every use, so a portal restart
 * changes nothing and an ended entry bars nothing even before the sweep takes it off.
 */
import { WORK_SETTINGS, type WorkSettingEntry } from '../shared/workSettings.ts';
import { WORK_OPEN, type Machine, type WorkItem } from '../shared/types.ts';

type Req = Pick<WorkItem, 'id' | 'status' | 'mergedInto' | 'reopenedAt'>;
const open = (w: Req) => WORK_OPEN.includes(w.status) || w.status === 'stalled';

/**
 * Why entry `e` is over, or undefined while it holds. A request merged into another goes on as that one, so the setting ends
 * with that one. One reopened after the setting was made had closed in between: that ended it, and a reopen never puts it
 * back on by itself.
 */
export function heavyEndOf(e: Pick<WorkSettingEntry, 'at' | 'until' | 'untilRequest'>, get: (id: string) => Req | undefined, now: number, unread?: (id: string) => string | undefined): string | undefined {
  if (e.until && Date.parse(e.until) <= now) return `its time came (${e.until.slice(0, 16).replace('T', ' ')} UTC)`;
  if (!e.untilRequest) return undefined;
  let w = get(e.untilRequest);
  let last = e.untilRequest;
  for (const seen = new Set<string>(); w?.mergedInto && !open(w) && !seen.has(w.id); w = get(last)) {
    seen.add(w.id);
    last = w.mergedInto;
  }
  if (!w && unread?.(last)) return undefined; // w11534: its ledger could not be read, so nothing says it closed
  if (!w) return `${e.untilRequest} is not in the ledger any more`;
  const name = w.id === e.untilRequest ? w.id : `${w.id} (${e.untilRequest} was merged into it)`;
  if (!open(w)) return `${name} closed`;
  // a reopen of the request it was merged into may be older than the merge, and says nothing about this one
  if (w.id !== e.untilRequest) return undefined;
  return Date.parse(w.reopenedAt ?? '') > Date.parse(e.at) ? `${name} closed (it is open again since; the setting does not come back by itself)` : undefined;
}

/** The ended settings, taken off `m`'s record: what is left of it and why each ended, or undefined when none did. */
export function sweepEnded(m: Pick<Machine, 'workSettings'>, endOf: (e: WorkSettingEntry) => string | undefined): { left: Machine['workSettings']; ended: { key: string; why: string; entry: WorkSettingEntry }[] } | undefined {
  const left = { ...(m.workSettings ?? {}) };
  const ended = [];
  for (const key of WORK_SETTINGS) {
    const entry = left[key];
    const why = entry?.on ? endOf(entry) : undefined;
    if (!entry || !why) continue;
    delete left[key];
    ended.push({ key, why, entry });
  }
  return ended.length ? { left: Object.keys(left).length ? left : undefined, ended } : undefined;
}

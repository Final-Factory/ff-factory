// Which requests go at a higher priority than their own because others wait on them (w11770, docs/orchestrators.md
// "Blockers first"). On the server only: the page is sent the result (`WorkItem.raised`), read by shared/effectivePriority.ts.

import { gatesOf, gateWaitsOn } from '../shared/blockers.ts';
import { priorityRank, WORK_OPEN, type WorkBlocker, type WorkItem, type WorkRaise } from '../shared/types.ts';

const refKey = (ref: string | undefined) => ref?.trim().toLowerCase();

/**
 * The raise of each request in `items` (open and stalled ones), by id; one with none is left out.
 *
 * A request waits on: the request its gate names (done or report), the holder of a lock, the request handed a pull request
 * it waits to merge (w5845), the open request whose pull request its `pr` or `ci` gate names, and the pair runs and timed
 * legs filed for it. The gates a stall or a CI hold set aside count, as they come back.
 *
 * The highest priority goes first and each request is passed once, at the highest priority that reaches it, so a loop of
 * waits ends and no request rises above the highest priority already in its chain.
 */
export function blockerRaises(items: Iterable<WorkItem>, find: (id: string) => WorkItem | undefined): Map<string, WorkRaise> {
  const all = [...items];
  const here = new Map(all.map((w) => [w.id.toLowerCase(), w]));
  const children = new Map<string, WorkItem[]>();
  const owners = new Map<string, WorkItem[]>();
  const put = (m: Map<string, WorkItem[]>, key: string, w: WorkItem) => {
    const had = m.get(key);
    if (had) had.push(w);
    else m.set(key, [w]);
  };
  for (const w of all) {
    for (const parent of [w.pair?.for, w.timedLeg?.for]) if (parent) put(children, parent.toLowerCase(), w);
    // A step's pull request (`Part of:`) is its own request's, not the planner's it is a part of.
    for (const p of w.prs ?? []) if (!p.partOf) put(owners, `${p.repo.toLowerCase()}#${p.number}`, w);
  }
  const target = (id: string | undefined): WorkItem | undefined => {
    let w = id ? here.get(id.toLowerCase()) ?? find(id) : undefined;
    for (let hops = 0; w?.mergedInto && hops < 10; hops++) w = here.get(w.mergedInto.toLowerCase()) ?? find(w.mergedInto);
    return w && here.get(w.id.toLowerCase());
  };
  const gateTargets = (w: WorkItem, g: WorkBlocker): (WorkItem | undefined)[] => {
    if (g.kind === 'lock') return [target(g.holder)];
    const named = target(gateWaitsOn(g));
    if (named || (g.kind !== 'pr' && g.kind !== 'ci')) return [named];
    const of = owners.get(refKey(g.ref) ?? '') ?? [];
    return of.includes(w) ? [] : of;
  };
  const waitsOn = (w: WorkItem) => [
    ...[...gatesOf(w), ...(w.stalled?.gates ?? []), ...(w.ciHeld?.gates ?? [])].flatMap((g) => gateTargets(w, g)),
    ...(children.get(w.id.toLowerCase()) ?? []),
  ];

  const out = new Map<string, WorkRaise>();
  const passed = new Set<WorkItem>();
  // One nobody has approved, or set aside as stalled, lends no priority of its own; it still passes on what waits on it.
  const lends = all.filter((w) => WORK_OPEN.includes(w.status) && w.approval?.state !== 'pending');
  const lending = new Set(lends);
  lends.sort((a, b) => priorityRank(b.priority) - priorityRank(a.priority) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  for (const first of lends) {
    if (passed.has(first)) continue;
    passed.add(first);
    const line = [first];
    for (let w = line.shift(); w; w = line.shift()) {
      for (const b of waitsOn(w)) {
        if (!b || passed.has(b)) continue;
        // One of this priority or higher is a start of its own, and names itself to what it waits on.
        if (priorityRank(b.priority) >= priorityRank(first.priority) && lending.has(b)) continue;
        passed.add(b);
        if (priorityRank(b.priority) < priorityRank(first.priority)) out.set(b.id, { to: first.priority, by: first.id, ...(w !== first ? { through: w.id } : {}) });
        line.push(b);
      }
    }
  }
  return out;
}

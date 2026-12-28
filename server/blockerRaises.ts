// Which requests go at a higher priority than their own because others wait on them (w11770, docs/orchestrators.md
// "Blockers first"). On the server only: the page is sent the result (`WorkItem.raised`), read by shared/effectivePriority.ts.

import { gatesOf, gateWaitsOn } from '../shared/blockers.ts';
import { priorityRank, WORK_OPEN, type WorkBlocker, type WorkItem, type WorkPriority, type WorkRaise } from '../shared/types.ts';

/** A request in the other ledger that waits on one here, as that side said it (w11773, server/peerLedger.ts). */
export interface PeerWaiter {
  /** The request here. */
  id: string;
  priority: WorkPriority;
  /** The other ledger's request that waits on it. Its number may be another request's here: it is only ever shown. */
  by: string;
  through?: string;
  /** The other ledger's name. */
  ledger: string;
}

const ID = /^w\d{1,9}$/;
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
 *
 * `peers`: what waits on these from the other ledger, each one more waiter (w11773).
 */
export function blockerRaises(items: Iterable<WorkItem>, find: (id: string) => WorkItem | undefined, peers: readonly PeerWaiter[] = []): Map<string, WorkRaise> {
  return walk(items, find, peers).raises;
}

/**
 * The highest waiter in `items` of each request id that is not in this ledger (`find` has none), for the other ledger
 * (w11773). It takes no waiter of the other side's, so nothing that side raised comes back to it: two requests that wait on
 * each other across the ledgers would else keep each other raised after the reason is gone.
 */
export function outsideWaiters(items: Iterable<WorkItem>, find: (id: string) => WorkItem | undefined): Map<string, WorkRaise> {
  return walk(items, find, []).outside;
}

function walk(items: Iterable<WorkItem>, find: (id: string) => WorkItem | undefined, peers: readonly PeerWaiter[]): { raises: Map<string, WorkRaise>; outside: Map<string, WorkRaise> } {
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
  // The open request here that `id` names, or the id itself when this ledger has no such request.
  const target = (id: string | undefined): WorkItem | string | undefined => {
    let key = refKey(id);
    let w = key ? here.get(key) ?? find(key) : undefined;
    for (let hops = 0; w?.mergedInto && hops < 10; hops++) {
      key = refKey(w.mergedInto)!;
      w = here.get(key) ?? find(key);
    }
    return w ? here.get(w.id.toLowerCase()) : key && ID.test(key) ? key : undefined;
  };
  const gateTargets = (w: WorkItem, g: WorkBlocker): (WorkItem | string | undefined)[] => {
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

  const raises = new Map<string, WorkRaise>();
  const outside = new Map<string, WorkRaise>();
  const passed = new Set<WorkItem>();
  // One nobody has approved, or set aside as stalled, lends no priority of its own; it still passes on what waits on it.
  const lends = all.filter((w) => WORK_OPEN.includes(w.status) && w.approval?.state !== 'pending');
  const lending = new Set(lends);
  lends.sort((a, b) => priorityRank(b.priority) - priorityRank(a.priority) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  type Start = { priority: WorkPriority; own?: WorkItem; peer?: PeerWaiter };
  // This ledger's own go first at the same priority (the sort is stable).
  const starts: Start[] = [...lends.map((own) => ({ priority: own.priority ?? 'normal', own })), ...peers.map((peer) => ({ priority: peer.priority, peer }))];
  starts.sort((a, b) => priorityRank(b.priority) - priorityRank(a.priority));
  for (const { priority, own, peer } of starts) {
    const line: WorkItem[] = [];
    const reach = (b: WorkItem | string | undefined, through: string | undefined) => {
      if (!b) return;
      const raise = (): WorkRaise => ({ to: priority, by: own?.id ?? peer!.by, ...(through ? { through } : {}), ...(peer ? { ledger: peer.ledger } : {}) });
      if (typeof b === 'string') {
        if (!outside.has(b)) outside.set(b, raise());
        return;
      }
      if (passed.has(b)) return;
      // One of this priority or higher is a start of its own, and names itself to what it waits on.
      if (priorityRank(b.priority) >= priorityRank(priority) && lending.has(b)) return;
      passed.add(b);
      if (priorityRank(b.priority) < priorityRank(priority)) raises.set(b.id, raise());
      line.push(b);
    };
    if (peer) reach(target(peer.id), peer.through);
    else if (own && !passed.has(own)) {
      passed.add(own);
      line.push(own);
    }
    for (let w = line.shift(); w; w = line.shift()) for (const b of waitsOn(w)) reach(b, w !== own ? w.id : undefined);
  }
  return { raises, outside };
}

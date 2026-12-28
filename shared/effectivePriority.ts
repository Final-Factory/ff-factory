// The priority a request goes by (w11770, docs/orchestrators.md "Blockers first"): its own, or the highest priority of the
// open requests that wait on it when that is higher. `WorkItem.priority` is what a person or a rule set and never changes
// for this; `WorkItem.raised` is worked out again from the waits (Orchestrators.raiseBlockers) and goes when they do.

import { priorityRank, type WorkPriority, type WorkRaise } from './types.ts';

type Prioritised = { priority: WorkPriority; raised?: WorkRaise };

/** The priority every queue and placement orders `w` by; one filed without any (an old record) counts as normal. */
export function effectivePriority(w: Prioritised): WorkPriority;
export function effectivePriority(w: Partial<Prioritised> | undefined): WorkPriority | undefined;
export function effectivePriority(w: Partial<Prioritised> | undefined): WorkPriority | undefined {
  return isRaised(w) ? w!.raised!.to : w && (w.priority ?? 'normal');
}

/** Whether what waits on `w` lifts it above its own priority: a person may have raised it by hand since. */
export function isRaised(w: Partial<Prioritised> | undefined): boolean {
  return !!w?.raised && priorityRank(w.raised.to) > priorityRank(w.priority ?? 'normal');
}

/** Why `w` goes at a higher priority than its own, or undefined: "w12 (urgent) waits on it through w34", "w12 (urgent, in the portal's ledger) waits on it". */
export function raisedWhy(w: Partial<Prioritised>): string | undefined {
  if (!isRaised(w)) return undefined;
  const { to, by, through, ledger } = w.raised!;
  return `${by} (${to}${ledger ? `, in ${ledger}` : ''}) waits on it${through ? ` through ${through}` : ''}`;
}

/** Its priority as the ledger's lists show it: "high", or "urgent, raised from normal: w12 (urgent) waits on it". */
export function priorityText(w: Prioritised): string {
  const why = raisedWhy(w);
  return why ? `${effectivePriority(w)}, raised from ${w.priority}: ${why}` : w.priority;
}

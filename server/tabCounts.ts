// w11643: the number on each project's tab, one rule for every kind of hub. Until then the hub's own list was shown as Final
// Factory's even on a portal-only hub (H4), where Final Factory is a cell: the portal's cards stood on its tab, and its own
// cards were counted nowhere.
import { HUB_PROJECT } from './auth.ts';

export interface TabCountDeps {
  cellMode: boolean;
  /** The hub is no project itself: Final Factory is a cell like the others (isPortalOnlyHub). */
  portalOnly: boolean;
  /** What waits on `user` in this process's own list. */
  own(user: string): number;
  /** A cell's last count for `user`; undefined when it has not said lately. */
  badgeOf(id: string, user: string): number | undefined;
  hasCell(id: string): boolean;
  downOf(id: string): boolean;
}

/** `tabs` for `user`, each with its count (none when its cell has not said lately), and `down` when it is not running. */
export function withCounts<T extends { id: string }>(tabs: readonly T[], user: string, d: TabCountDeps): (T & { waiting?: number; down?: true })[] {
  return tabs.map((t) => {
    const here = !d.cellMode && !d.portalOnly && t.id === HUB_PROJECT;
    const waiting = here ? d.own(user) : d.badgeOf(t.id, user);
    // A project the hub has no way to (w8987), or whose cell has not answered lately (w8984): its tab says it is not running,
    // and the All projects view does not read it.
    const down = !d.cellMode && !here && (!d.hasCell(t.id) || d.downOf(t.id));
    return { ...t, ...(waiting === undefined ? {} : { waiting }), ...(down ? { down: true as const } : {}) };
  });
}

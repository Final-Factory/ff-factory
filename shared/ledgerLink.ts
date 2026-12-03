/**
 * A request opened from a link (w7954): "w7814" in an orchestrator's chat, or a notice, opens the dispatcher's Requests
 * tab on that request. The list there is filtered (the live-state chips kept in this browser, the stalled and closed
 * lists folded away), and the request the person asked for may be one the filters hide. It is then shown anyway, on its
 * own above the list and marked "shown from link", for this visit only: the saved filters do not change, and the next
 * normal visit to the tab draws the list as they say.
 *
 * Pure and dependency-free, so the server's node tests check it (server/ledgerLink.test.ts) and the web uses it as is
 * (web/src/components/DispatcherPanel.tsx).
 */

/** The ledger list as the person has it now. */
export interface LedgerView {
  /** Live states picked on the chips; empty shows every open request. */
  picked: ReadonlySet<string>;
  /** Each request's live state, by id (shared/workState.ts). */
  stateOf: (id: string) => string | undefined;
  /** The stalled list is unfolded. */
  showStalled: boolean;
  /** The closed list is unfolded. */
  showClosed: boolean;
}

/** Where a request sits in the ledger: the open list, the stalled list or the closed one (DispatcherPanel's split). */
export type LedgerGroup = 'open' | 'stalled' | 'closed';

/**
 * Whether the list as filtered draws this request: with states picked it draws the open and stalled requests in one
 * of them (and no closed one); with none, every open request, and the stalled and closed ones while their list is unfolded.
 */
export function ledgerShows(id: string, group: LedgerGroup, view: LedgerView): boolean {
  if (view.picked.size > 0) return group !== 'closed' && view.picked.has(view.stateOf(id) ?? '');
  if (group === 'open') return true;
  return group === 'stalled' ? view.showStalled : view.showClosed;
}

/**
 * The request a link opened that the filters hide, to draw above the list "shown from link", or undefined when there is
 * none (no link, an id the ledger does not have, or one the list already draws: it is revealed in its own place).
 */
export function linkedExtra<W extends { id: string }>(linked: string | undefined, groups: Record<LedgerGroup, readonly W[]>, view: LedgerView): W | undefined {
  if (!linked) return undefined;
  for (const group of ['open', 'stalled', 'closed'] as const) {
    const w = groups[group].find((x) => x.id === linked);
    if (w) return ledgerShows(w.id, group, view) ? undefined : w;
  }
  return undefined;
}

/** The id of a request's row on the page: what a link scrolls into view. */
export const workRowId = (id: string) => `work-${id}`;

/**
 * The window event a request link sends when the page is already on it (the same hash: the browser fires no
 * hashchange), so the Requests tab scrolls to it and highlights it again.
 */
export const REVEAL_REQUEST_EVENT = 'ff:reveal-request';

/** The request a dispatcher link names ("#/dispatcher/w7814" names w7814), or undefined. */
export function linkedRequestOf(hash: string): string | undefined {
  const m = /^#\/dispatcher\/(w\d+)$/.exec(hash);
  return m ? m[1] : undefined;
}

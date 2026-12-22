// w8997: the All projects view's own Dispatcher and Workers views. They are the hub's own Dispatcher page and Workers board
// (the Final Factory project's page, web/src/App.tsx), on routes of their own (`#/portal/dispatcher[/<tab>]`,
// `#/portal/workers`), scoped to the portal's ledger (w8945: WorkItem.ledger 'portal', FF Factory's own work). The same
// views on the Final Factory tab are scoped to the project's ledger, so a portal request and its worker show under All
// projects and not under Final Factory, and the other way round. Pure parts here, so `node --test` loads them.

/** Which ledger a view lists: the portal's own (All projects) or the project's (its tab). */
export type LedgerScope = 'portal' | 'project';

/** The hash's first part of the All projects views on the hub's page. */
export const PORTAL_ROUTE = 'portal';

/** Which of the All projects views a route's parts (`portal/dispatcher/w12` → `['portal','dispatcher','w12']`) name. */
export type PortalView =
  | { view: 'chat' }
  | { view: 'dispatcher'; tab?: string }
  | { view: 'workers' }
  | { view: 'computers' }
  | { view: 'overview' }
  | { view: 'waiting' };

/** The All projects view a hash's parts name, or undefined when they name none (a project page's own route). */
export function portalViewOf(parts: readonly string[]): PortalView | undefined {
  if (parts[0] !== PORTAL_ROUTE) return undefined;
  if (!parts[1] || parts[1] === 'chat') return { view: 'chat' };
  if (parts[1] === 'dispatcher') return { view: 'dispatcher', tab: parts[2] };
  if (parts[1] === 'workers') return { view: 'workers' };
  if (parts[1] === 'computers' || parts[1] === 'machines') return { view: 'computers' };
  if (parts[1] === 'overview') return { view: 'overview' };
  if (parts[1] === 'waiting') return { view: 'waiting' };
  // Unknown `#/portal/<other>`: the master orchestrator home.
  return { view: 'chat' };
}

/** The hash of an All projects view. */
export function portalHash(v: PortalView): string {
  if (v.view === 'chat') return `#/${PORTAL_ROUTE}`;
  if (v.view === 'workers') return `#/${PORTAL_ROUTE}/workers`;
  if (v.view === 'computers') return `#/${PORTAL_ROUTE}/computers`;
  if (v.view === 'overview') return `#/${PORTAL_ROUTE}/overview`;
  if (v.view === 'waiting') return `#/${PORTAL_ROUTE}/waiting`;
  return `#/${PORTAL_ROUTE}/dispatcher${v.tab ? '/' + encodeURIComponent(v.tab) : ''}`;
}

/** Whether a hash is one of the All projects views (the tab bar lights All projects for it, not the project's tab). */
export const isPortalHash = (hash: string): boolean => portalViewOf(hash.replace(/^#\/?/, '').split('/').filter(Boolean)) !== undefined;

/** Whether a request is in this scope's ledger. */
export const inLedger = (w: { ledger?: 'portal' }, scope: LedgerScope): boolean => (w.ledger === 'portal') === (scope === 'portal');

/** The requests of this scope's ledger, in the order given. */
export function scopeWork<W extends { ledger?: 'portal' }>(work: readonly W[] | undefined, scope: LedgerScope): W[] {
  return (work ?? []).filter((w) => inLedger(w, scope));
}

/**
 * The worker cards of this scope: a card whose request is in the portal's ledger is the portal's; every other card (a
 * project request's worker, one with no request now, a standing agent) is the project's. A request the page does not
 * hold is the project's too: the hub's page holds every request of both ledgers, so only a request gone from the page
 * reaches this, and its worker was the project's page's before this change.
 */
export function scopeCards<C extends { request?: string }>(cards: readonly C[], work: readonly { id: string; ledger?: 'portal' }[] | undefined, scope: LedgerScope): C[] {
  const portal = new Set((work ?? []).filter((w) => w.ledger === 'portal').map((w) => w.id));
  return cards.filter((c) => (!!c.request && portal.has(c.request)) === (scope === 'portal'));
}

// w8997 (shared/ledgerScope.ts): which ledger the Dispatcher and Workers views on this page list. The hub's page (Final
// Factory's) holds the requests of two ledgers: its project's, listed on its own tab, and the portal's (FF Factory's own
// work), listed by the All projects view's Dispatcher and Workers (`#/portal/...`, the same components on the same page).
import { useContext } from 'react';
import { BASE } from './base';
import { PageBaseContext, useStore } from './store';
import type { Route } from './util';
import type { LedgerScope } from '../../shared/ledgerScope';

/**
 * Whether this page offers the All projects view's Dispatcher and Workers: it is the hub's page (a cell holds no portal
 * request) and the login holds the portal (w8944's grant; the tab bar has All projects with FF Factory's entry).
 */
export function usePortalViews(): boolean {
  const base = useContext(PageBaseContext) ?? BASE;
  const portal = useStore((s) => !!s.tabsPortal);
  return base === '' && portal;
}

/** The ledger a route's view lists (portal master views vs a project tab's views). */
export const scopeOf = (route: Route): LedgerScope =>
  route.view === 'portal-home' ||
  ((route.view === 'dispatcher' || route.view === 'workers' || route.view === 'computers' || route.view === 'overview' || route.view === 'waiting') && route.portal)
    ? 'portal'
    : 'project';

/** The Dispatcher's route in this scope: a tab or a request (`tab`), on All projects' page for the portal's ledger. */
export const dispatcherIn = (scope: LedgerScope, tab?: string): Route => ({ view: 'dispatcher', ...(tab ? { tab } : {}), ...(scope === 'portal' ? { portal: true as const } : {}) });

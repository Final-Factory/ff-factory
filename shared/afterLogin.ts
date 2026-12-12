// Where a fresh login goes next (w8938). The Antigravity CLI sign-in page (server/agySignInPage.ts) sends a person who is
// not logged in to the portal's login with `?next=<its own path>`, and the login brings them back to it, so nobody hunts
// for the link a second time. Only that page's own path is honoured: a link can send a fresh login nowhere else, on this
// site or off it.

/** The path of an Antigravity CLI sign-in's page: `/agy-sign-in/<12 hex>`. */
export const AGY_PAGE_PATH = /^\/agy-sign-in\/([0-9a-f]{12})$/;

/** The page a login opened with this query string goes back to, or null for the portal itself. */
export function afterLogin(search: string): string | null {
  const next = new URLSearchParams(search).get('next');
  return next && AGY_PAGE_PATH.test(next) ? next : null;
}

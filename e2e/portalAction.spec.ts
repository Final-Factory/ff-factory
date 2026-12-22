import { appState, expect, test, uniq, useTool } from './fixtures.ts';

/**
 * w8928 (docs/orchestrators.md "Doing what the page does"): a person's own orchestrator runs one of the page's routes as
 * that person, through the real route table, with the route's own checks. tester (e2e/server.ts) is an owner, not the
 * admin: a dismiss goes through as theirs, the admin's people list is refused as it would be on their page, and what stays
 * their click (a vault secret) is refused before it runs.
 */
test("portal_action: a person's orchestrator does what their page does, as them, and no more", async ({ authed: page }) => {
  const me = await appState(page.request);
  const key = uniq('portal-action-dismiss');
  const done = await useTool(page.request, me.orchestratorId, 'portal_action', { method: 'POST', path: '/api/dismiss', body: { keys: [key] } });
  expect(done).toMatch(/^done: /);
  expect(done).toContain(key);

  const read = await useTool(page.request, me.orchestratorId, 'portal_action', { method: 'GET', path: '/api/me' });
  expect(read).toMatch(/^done: /);
  expect(read).toContain('"tester"');

  const admin = await useTool(page.request, me.orchestratorId, 'portal_action', { method: 'GET', path: '/api/admin/people' });
  expect(admin).toMatch(/^refused \(403\): .*only the admin/s);

  const secret = await useTool(page.request, me.orchestratorId, 'portal_action', { method: 'POST', path: '/api/vault', body: { id: 'x' } });
  expect(secret).toMatch(/stays the person's click/);
});

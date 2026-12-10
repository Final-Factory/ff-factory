import { expect, type Page } from '@playwright/test';

/**
 * w8997: All projects' own Dispatcher and Workers (shared/ledgerScope.ts), shared by the live run (e2e/probe/look.spec.ts,
 * `fffctl user probe --projects final-factory,... --owner --browser look`) and CI's (e2e/portalViewsProbe.spec.ts). Who
 * manages the portal (`manages`: the admin, or an --owner probe's portal grant) gets the Chat / Dispatcher / Workers switch;
 * the requests the Dispatcher lists and the requests of the workers the Workers board shows must all be in the portal's
 * ledger as /api/state holds it (`ledger: 'portal'`). A member gets no switch. Read only: it sends and changes nothing.
 * Returns what it saw, for the run's `measured:` lines.
 */
export async function portalViewsCheck(page: Page, o: { manages: boolean; still: (name: string) => Promise<void> }) {
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  await expect(page.getByTestId('master-view')).toBeVisible();
  if (!o.manages) {
    await expect.soft(page.getByTestId('all-views'), 'a member has no Dispatcher / Workers switch').toHaveCount(0);
    await o.still('member');
    return { member: true as const };
  }
  const state = (await (await page.request.get('/api/state')).json()) as { work?: { id: string; ledger?: string }[] };
  const portal = new Set((state.work ?? []).filter((w) => w.ledger === 'portal').map((w) => w.id));
  const project = (state.work ?? []).length - portal.size;

  const views = page.getByTestId('master-view').getByTestId('all-views');
  await expect(views, 'All projects has its Chat / Dispatcher / Workers switch').toBeVisible();
  await o.still('chat');

  await views.getByTestId('all-view-dispatcher').click();
  await expect(page).toHaveURL(/#\/portal\/dispatcher/);
  const pd = page.getByTestId('dispatcher-portal');
  await expect(pd).toBeVisible();
  await expect.soft(page.getByTestId('project-tab-all'), 'All projects stays the lit tab').toHaveAttribute('aria-current', 'page');
  await page.waitForTimeout(1000);
  const rows = (await pd.locator('[data-testid^="work-w"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')!.slice(5)))).filter((id) => /^w\d+$/.test(id));
  const strayRows = rows.filter((id) => !portal.has(id));
  expect.soft(strayRows, "the Dispatcher lists the portal's requests only").toEqual([]);
  await o.still('dispatcher');
  const conversation = pd.getByRole('tab', { name: /Conversation/ });
  if (await conversation.isVisible()) {
    await conversation.click();
    await page.waitForTimeout(800);
    await o.still('dispatcher-conversation');
  }

  await pd.getByTestId('all-view-workers').click();
  await expect(page).toHaveURL(/#\/portal\/workers$/);
  const pw = page.getByTestId('portal-workers');
  await expect(pw).toBeVisible();
  await page.waitForTimeout(1000);
  const cards = (await pw.locator('[data-testid="wc-card"] .wc-req').allTextContents()).map((r) => r.trim());
  const strayCards = cards.filter((r) => !portal.has(r));
  expect.soft(strayCards, "the Workers board shows the portal requests' workers only").toEqual([]);
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect.soft(wide, 'no sideways scroll').toBeLessThanOrEqual(1);
  await o.still('workers');
  return { member: false as const, portal: portal.size, project, rows, strayRows, cards, strayCards };
}

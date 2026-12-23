import { expect, type Page } from '@playwright/test';

/**
 * w8997 / w9008: All projects' unified orchestrator shell (Sidebar + OrchestratorView + WaitingPanel + Dispatcher + Overview),
 * shared by the live run (`fffctl user probe --projects final-factory,... --owner --browser look`) and CI's
 * (`e2e/portalViewsProbe.spec.ts`). Portal owners get the standard orchestrator layout (no separate `all-views` top bar,
 * no `master-view` overlay); Dispatcher and Workers list only the portal ledger (`ledger: 'portal'`). Read only.
 */
export async function portalViewsCheck(page: Page, o: { manages: boolean; still: (name: string) => Promise<void> }) {
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  if (!o.manages) {
    await expect(page.getByTestId('master-view')).toBeVisible();
    await expect.soft(page.getByTestId('all-views'), 'a member has no top views bar').toHaveCount(0);
    await o.still('member');
    return { member: true as const };
  }
  // w8988: the live portal's state is large and a busy portal answers it slowly (20 s ran out on build f5fda53).
  const state = (await (await page.request.get('/api/state', { timeout: 90_000 })).json()) as { work?: { id: string; ledger?: string }[] };
  const portal = new Set((state.work ?? []).filter((w) => w.ledger === 'portal').map((w) => w.id));
  const project = (state.work ?? []).length - portal.size;

  await expect(page.getByTestId('all-views'), 'w9008: no duplicated top-bar views switch').toHaveCount(0);
  await expect(page.getByTestId('master-view'), 'w9008: no separate MasterView overlay for portal owners').toHaveCount(0);
  await expect(page.locator('.orch')).toBeVisible();
  await expect(page.locator('.sidebar')).toBeAttached();
  await expect.soft(page.getByTestId('project-tab-all'), 'All projects is lit').toHaveAttribute('aria-current', 'page');
  await o.still('chat');

  const openSide = async () => {
    const drawerBtn = page.locator('.drawer-btn');
    if (await drawerBtn.isVisible()) await drawerBtn.click();
    return page.locator('.sidebar');
  };

  const side1 = await openSide();
  // w8988: the row whose own title is Dispatcher, in the sidebar in view (on a phone, live, a second row also read "Dispatcher").
  await side1.locator('.row:visible').filter({ has: page.locator('.row-title', { hasText: /^Dispatcher$/ }) }).first().click();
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

  await page.goto('/#/portal/workers');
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

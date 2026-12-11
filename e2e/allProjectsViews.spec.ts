import type { Page } from '@playwright/test';
import { appState, expect, expectNoHorizontalOverflow, isMobile, openSidebar, patchWork, signIn, startWorker, test, uniq, useTool } from './fixtures.ts';

// A login of e2e/server.ts without the portal (importing it would start a server). The test owner (tester) holds it.
const JUGGLER = 'juggler';
const JUGGLER_PASSWORD = 'e2e-password-357';

/** w8997 / w9008: stills of the views for review, written only when ALL_VIEWS_SHOTS names a folder. */
async function still(page: Page, name: string) {
  const dir = process.env.ALL_VIEWS_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/all-views-${name}-${isMobile(page) ? 'phone' : 'desktop'}.png`, animations: 'disabled' });
}

/**
 * w8997 / w9008 (shared/ledgerScope.ts): All projects reuses the standard orchestrator Shell (Sidebar + OrchestratorView
 * + WaitingPanel + DispatcherPanel + OverviewBoard) with no duplicated top-bar views switch. Dispatcher and Workers
 * list the portal ledger's requests and their workers only; the Final Factory tab lists the project's only. Desktop and phone.
 */
test.describe('w8997 / w9008 All projects Dispatcher and Workers', () => {
  test.use({ serviceWorkers: 'block' });

  test("a portal request and its worker show under All projects, not under Final Factory, and the other way round", async ({ page }) => {
    await signIn(page);
    const me = await appState(page.request);
    const tag = uniq('w8997');
    const filed = async (title: string) => (await useTool(page.request, me.orchestratorId, 'request_work', { title: `${title} ${tag}`, brief: `For the All projects views ${tag}.` })).match(/Filed (w\d+)/)![1]!;
    const game = await filed('Splitter keeps its items');
    const portal = await filed('Tab bar keeps its place');
    // In the portal's ledger, as the All projects chat files FF Factory's work (w8945).
    await patchWork(page.request, portal, { ledger: 'portal' });
    // One worker on each, the current worker of its request.
    const gameWorker = await startWorker(page.request, 'hold', { title: `Game worker ${tag}` });
    const portalWorker = await startWorker(page.request, 'hold', { title: `Portal worker ${tag}` });
    // A worker started from the dashboard gets a request of its own (recordStart); close those, so each worker's one open
    // request is the one it is put on here and its card goes by it (a card goes by its worker's first open request).
    const own = ((await appState(page.request)).work ?? []).filter((w) => w.sessionIds?.some((s) => s === gameWorker.id || s === portalWorker.id));
    for (const w of own) await patchWork(page.request, w.id, { status: 'done' });
    await patchWork(page.request, game, { status: 'active', sessionIds: [gameWorker.id] });
    await patchWork(page.request, portal, { status: 'active', sessionIds: [portalWorker.id] });

    await page.goto('/');
    await page.getByTestId('project-tab-all').click();
    await expect(page).toHaveURL(/\/#\/portal$/);
    await expect(page.getByTestId('all-views')).toHaveCount(0);
    await expect(page.getByTestId('master-view')).toHaveCount(0);
    await expect(page.locator('.orch')).toBeVisible();
    await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
    await still(page, 'chat');

    // All projects → Dispatcher (via the shared Sidebar): the portal's request only, and All projects stays the lit tab.
    const side1 = await openSidebar(page);
    await side1.locator('.side-row', { hasText: 'Dispatcher' }).click();
    await expect(page).toHaveURL(/\/#\/portal\/dispatcher$/);
    const pd = page.getByTestId('dispatcher-portal');
    await expect(pd).toBeVisible();
    await expect(pd.getByTestId(`work-${portal}`)).toBeVisible();
    await expect(pd.getByTestId(`work-${game}`)).toHaveCount(0);
    await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('project-tab-final-factory')).not.toHaveAttribute('aria-current', 'page');
    // Its tabs: the requests and the dispatcher's own conversation (its log).
    await expect(pd.getByRole('tab')).toHaveText([/Requests/, /Conversation/]);
    await expectNoHorizontalOverflow(page);
    await still(page, 'dispatcher');

    // All projects → Overview / Workers (via the shared Sidebar): the portal request's worker only.
    const side2 = await openSidebar(page);
    await side2.locator('.side-row', { hasText: 'Overview' }).click();
    await expect(page).toHaveURL(/\/#\/portal\/overview$/);
    await page.getByTestId('overview-mode-workers').click();
    const pw = page.getByTestId('portal-workers');
    await expect(pw.getByTestId('wc-card').filter({ hasText: `Portal worker ${tag}` })).toBeVisible();
    await expect(pw.getByTestId('wc-card').filter({ hasText: `Game worker ${tag}` })).toHaveCount(0);
    await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
    await expectNoHorizontalOverflow(page);
    await still(page, 'workers');

    // The Final Factory tab goes back to its own page, not the portal's views; its Dispatcher and Workers are the other way round.
    await page.getByTestId('project-tab-final-factory').click();
    await expect(page).not.toHaveURL(/#\/portal/);
    await expect(page.getByTestId('project-tab-final-factory')).toHaveAttribute('aria-current', 'page');
    await page.evaluate(() => (location.hash = '#/dispatcher'));
    const fd = page.getByTestId('dispatcher-project');
    await expect(fd.getByTestId(`work-${game}`)).toBeVisible();
    await expect(fd.getByTestId(`work-${portal}`)).toHaveCount(0);
    await page.evaluate(() => {
      localStorage.setItem('ffsb.overviewMode', 'workers');
      location.hash = '#/overview';
    });
    await page.getByTestId('overview-mode-workers').click();
    const board = page.getByTestId('overview');
    await expect(board.getByTestId('wc-card').filter({ hasText: `Game worker ${tag}` })).toBeVisible();
    await expect(board.getByTestId('wc-card').filter({ hasText: `Portal worker ${tag}` })).toHaveCount(0);

    // A link to a portal request on the project's Dispatcher opens it in All projects' (and the other way round).
    await page.evaluate((id) => (location.hash = `#/dispatcher/${id}`), portal);
    await expect(page).toHaveURL(new RegExp(`#/portal/dispatcher/${portal}$`));
    await expect(page.getByTestId('dispatcher-portal').getByTestId(`work-${portal}`)).toBeVisible();
    await page.evaluate((id) => (location.hash = `#/portal/dispatcher/${id}`), game);
    await expect(page).toHaveURL(new RegExp(`#/dispatcher/${game}$`));
    await expect(page.getByTestId('dispatcher-project').getByTestId(`work-${game}`)).toBeVisible();

    // A reload of an All projects view comes back to it.
    await page.evaluate(() => (location.hash = '#/portal/workers'));
    await page.reload();
    await expect(page.getByTestId('portal-workers')).toBeVisible();
    await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
  });

  test('a login without the portal has no All projects Dispatcher or Workers', async ({ page }) => {
    await signIn(page, JUGGLER, JUGGLER_PASSWORD);
    await page.goto('/');
    await page.getByTestId('project-tab-all').click();
    await expect(page.getByTestId('master-view')).toBeVisible();
    await expect(page.getByTestId('all-views')).toHaveCount(0);
    await page.goto('/#/portal/dispatcher');
    await expect(page.getByTestId('dispatcher-portal')).toHaveCount(0);
  });
});

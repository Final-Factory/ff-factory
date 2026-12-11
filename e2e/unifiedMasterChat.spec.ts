import { expect, expectNoHorizontalOverflow, isMobile, openSidebar, signIn, test, uniq } from './fixtures.ts';

/**
 * w9008: Unifying the master ("All projects") chat UI, isolating its feed, and switching to orchestrator-driven routing.
 * Verifies on both desktop and phone views:
 * 1. No pre-send auto-routing bypass: sending a message in All projects delivers directly to the master orchestrator chat
 *    without calling POST /api/master/route or showing a "To" project picker / "Which project is this for?" panel.
 * 2. Isolated master chat feed: messages in a project's orchestrator chat do NOT leak into the master chat, and vice versa.
 * 3. Shared standard orchestrator layout: reuses the exact Sidebar (Orchestrator, Dispatcher, Overview, Computers) and
 *    Waiting on you layout used by project orchestrators, with no duplicated top-bar views switch (`all-views`).
 */
test.describe('w9008 unified master (All projects) chat', () => {
  test.use({ serviceWorkers: 'block' });

  test('no pre-send auto-route bypass, isolated feed, and shared sidebar + Waiting layout (desktop and phone)', async ({ page }) => {
    let routeApiCalled = 0;
    await page.route('**/api/master/route*', async (route) => {
      routeApiCalled += 1;
      await route.continue();
    });

    await signIn(page);
    await page.goto('/');

    // 1. Send a distinct message in Final Factory's own project orchestrator chat first.
    const ffMsg = `Final Factory only message ${uniq('ff')}`;
    const composer = page.locator('.orch .composer-input').first();
    await expect(composer).toBeVisible();
    await composer.fill(ffMsg);
    await composer.press('Enter');
    await expect(page.locator('.orch .transcript').getByText(ffMsg, { exact: true })).toBeVisible();

    // 2. Switch to All projects ("master") orchestrator.
    await page.getByTestId('project-tab-all').click();
    await expect(page).toHaveURL(/\/#\/portal$/);
    await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');

    // No duplicated top-bar views switch, no separate MasterView overlay, no pre-send To dropdown.
    await expect(page.getByTestId('all-views')).toHaveCount(0);
    await expect(page.getByTestId('master-view')).toHaveCount(0);
    await expect(page.getByTestId('master-to')).toHaveCount(0);

    // 3. Master chat feed is isolated: Final Factory's message must NOT appear in the master chat.
    await expect(page.locator('.orch')).toBeVisible();
    await expect(page.locator('.orch .transcript').getByText(ffMsg)).toHaveCount(0);

    // 4. Send a message mentioning another project: must go directly to the master orchestrator with zero /api/master/route calls.
    const masterMsg = `Check Wingman build and also update FF Factory sidebar ${uniq('master')}`;
    const masterComposer = page.locator('.orch .composer-input').first();
    await masterComposer.fill(masterMsg);
    await masterComposer.press('Enter');
    await expect(page.locator('.orch .transcript').getByText(masterMsg, { exact: true })).toBeVisible();
    expect(routeApiCalled).toBe(0);

    // 5. Shared standard Sidebar (Orchestrator, Dispatcher, Overview, Computers) on desktop and phone drawer.
    const sidebar = await openSidebar(page);
    const orchRow = sidebar.locator('.row', { has: page.locator('.row-title', { hasText: /^Orchestrator$/ }) });
    await expect(orchRow).toBeVisible();
    await expect(sidebar.locator('.row', { hasText: 'Dispatcher' })).toBeVisible();
    await expect(sidebar.locator('.row', { hasText: 'Overview' })).toBeVisible();
    await expect(sidebar.getByText('Computers', { exact: true })).toBeVisible();
    if (isMobile(page)) {
      // Close drawer on phone by picking the Orchestrator row (scrim center sits under the wide drawer).
      await orchRow.click();
      await expect(page.locator('.shell.drawer-open')).toHaveCount(0);
    } else {
      // Desktop >= 1280px shows Waiting on you panel beside the master orchestrator chat, identical to project tabs.
      const wide = await page.evaluate(() => window.innerWidth >= 1280);
      if (wide) await expect(page.getByTestId('waiting-panel')).toBeVisible();
    }
    await expectNoHorizontalOverflow(page);

    // 6. Switch back to Final Factory tab: master chat's message must NOT appear in Final Factory's chat.
    await page.getByTestId('project-tab-final-factory').click();
    await expect(page.locator('.orch .transcript').getByText(ffMsg, { exact: true })).toBeVisible();
    await expect(page.locator('.orch .transcript').getByText(masterMsg)).toHaveCount(0);
  });
});

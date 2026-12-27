import type { Page } from '@playwright/test';
import { appState, expect, expectNoHorizontalOverflow, go, signIn, test } from './fixtures.ts';

/**
 * w11553: a hub whose Final Factory moved to a cell of its own still holds the chats from before the move. Such a chat
 * says the project moved and links to it; the All projects chat, and a hub that still serves the project, say nothing.
 */
const hubSays = (page: Page, current: string) =>
  page.route('**/api/projects', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...((await res.json()) as object), current } });
  });

test('w11553: the old project chat says the project moved, with a link to it; the All projects chat does not', async ({ page }) => {
  await hubSays(page, 'portal'); // before the first load, which keeps the answer it got
  await signIn(page);
  const app = await appState(page.request);
  expect(app.portalOrchestratorId).toBeTruthy();
  await page.goto(`/#/session/${app.orchestratorId}`);
  const notice = page.getByTestId('moved-notice').first();
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('Final Factory moved to its own portal.');
  await expect(page.getByTestId('moved-link').first()).toHaveAttribute('href', '/p/final-factory/');
  await expectNoHorizontalOverflow(page);

  await go(page, `#/session/${app.portalOrchestratorId}`);
  await expect(page.locator('.orch').first()).toBeVisible();
  await expect(page.getByTestId('moved-notice')).toHaveCount(0);
});

test('w11553: a hub that still serves the project shows no moved notice', async ({ authed: page }) => {
  const app = await appState(page.request);
  await page.goto(`/#/session/${app.orchestratorId}`);
  await expect(page.locator('.orch').first()).toBeVisible();
  await expect(page.getByTestId('moved-notice')).toHaveCount(0);
});

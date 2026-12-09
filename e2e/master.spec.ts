import { expect, signIn, test } from './fixtures.ts';

// Logins of e2e/server.ts (importing it would start a server).
const OUTSIDER = 'outsider';
const OUTSIDER_PASSWORD = 'e2e-password-864';
const JUGGLER = 'juggler';
const JUGGLER_PASSWORD = 'e2e-password-357';

/**
 * w8925 (docs/master-view.md): "All projects", one chat and one Waiting list across the projects a login holds. Juggler
 * holds Final Factory and Wingman (whose cell does not run in e2e): the view opens in the page, says Wingman is not
 * running, sends the person's words to their own orchestrator in the project they pick, and gives back the project's page
 * with no load.
 */
test('a login of two projects opens All projects, sends to one, and goes back without a load', async ({ page }) => {
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await expect(page.locator('.sidebar')).toBeAttached();
  await page.evaluate(() => ((window as unknown as { stayed?: number }).stayed = 1));
  const loads: string[] = [];
  page.on('load', () => loads.push(page.url()));

  await page.getByTestId('project-tab-all').click();
  const view = page.getByTestId('master-view');
  await expect(view).toBeVisible();
  await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('project-tab-final-factory')).not.toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('master-target-wingman')).toContainText('⚠');

  const words = `master view e2e ${Date.now()}`;
  await page.getByTestId('master-target-final-factory').click();
  await page.getByTestId('master-input').fill(words);
  await page.getByTestId('master-send').click();
  await expect(page.getByTestId('master-sent')).toContainText('Final Factory');
  // The words come back as the person's own line in that project's chat, labelled with it.
  const line = page.getByTestId('master-lines').locator('[data-testid^="master-line-final-factory-"]', { hasText: words });
  await expect(line).toBeVisible({ timeout: 15_000 });

  // Final Factory's tab brings back its page as it was.
  await page.getByTestId('project-tab-final-factory').click();
  await expect(view).toHaveCount(0);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.getByTestId('project-tab-final-factory')).toHaveAttribute('aria-current', 'page');
  expect(await page.evaluate(() => (window as unknown as { stayed?: number }).stayed)).toBe(1);
  expect(loads, 'no page load').toEqual([]);
});

test('a login of one project sees no All projects, and its router names only that project', async ({ page }) => {
  await signIn(page, OUTSIDER, OUTSIDER_PASSWORD);
  await page.goto('/');
  await expect(page).toHaveURL(/\/p\/wingman\/$/);
  await expect(page.getByTestId('project-tab-all')).toHaveCount(0);
  const r = await page.request.post('/api/master/route', { data: { text: 'work on Final Factory please', recent: { 'final-factory': ['secret title'] } } });
  expect(r.status()).toBe(200);
  const a = (await r.json()) as { projects: string[]; by: string };
  expect(a.projects).toEqual(['wingman']);
  expect(a.by).toBe('only');
  // Final Factory's for-me is not theirs to read.
  expect((await page.request.get('/api/for-me')).status()).toBe(403);
});

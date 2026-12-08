import type { Page } from '@playwright/test';
import { expect, isMobile, signIn, test } from './fixtures.ts';

// Logins of e2e/server.ts (importing it would start a server).
const OUTSIDER = 'outsider';
const OUTSIDER_PASSWORD = 'e2e-password-864';
const ADMIN = 'boss';
const ADMIN_PASSWORD = 'e2e-password-975';

/**
 * w8913 (docs/multi-project.md, docs/identity.md "Projects and grants"): a login of another project only (outsider,
 * Wingman, e2e/server.ts) opens Final Factory's page and sees its own projects, never the app; Final Factory's people
 * never name it.
 */
test('a login without the Final Factory grant sees its own projects, and nothing of Final Factory', async ({ page }) => {
  await signIn(page, OUTSIDER, OUTSIDER_PASSWORD);
  await page.goto('/');
  const card = page.getByTestId('no-access');
  await expect(card).toBeVisible();
  await expect(card.locator('h1')).toHaveText('Out Sider', { useInnerText: true });
  await expect(card.getByRole('link', { name: 'Wingman' })).toHaveAttribute('href', '/p/wingman/');
  await expect(page.locator('.sidebar')).toHaveCount(0);
  expect((await page.request.get('/api/state')).status()).toBe(403);
  const me = (await (await page.request.get('/api/me')).json()) as { role?: string; projects: { id: string }[] };
  expect(me.role).toBeUndefined();
  expect(me.projects.map((p) => p.id)).toEqual(['wingman']);
});

test("Final Factory's people never name a login of another project", async ({ authed: page }) => {
  const vault = (await (await page.request.get('/api/vault')).json()) as { people: { userId: string }[] };
  expect(vault.people.map((p) => p.userId)).toContain('tester');
  expect(vault.people.map((p) => p.userId)).not.toContain('outsider');
  // The owner is not the admin here: the People page is the admin's alone.
  expect((await page.request.get('/api/admin/people')).status()).toBe(403);
});

/** w8913 (S2b): stills of the tab bar for review, written only when TABS_SHOTS names a folder. */
async function still(page: Page, name: string) {
  const dir = process.env.TABS_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/tabs-${name}-${isMobile(page) ? 'phone' : 'desktop'}.png`, animations: 'disabled' });
}

/** w8913 (S2b, docs/multi-project.md §8): the admin holds every project, so its page has a tab for each, its own lit. */
test('a login with two or more projects sees the tab bar, the current project lit', async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  await page.goto('/');
  await expect(page.locator('.sidebar')).toBeAttached();
  const bar = page.getByTestId('project-tabs');
  await expect(bar).toBeVisible();
  await expect(bar.locator('.project-tab')).toHaveText(['Final Factory', 'Wingman'], { useInnerText: true });
  await expect(bar.getByTestId('project-tab-final-factory')).toHaveAttribute('aria-current', 'page');
  await expect(bar.getByTestId('project-tab-final-factory')).toHaveAttribute('href', '/');
  await expect(bar.getByTestId('project-tab-wingman')).toHaveAttribute('href', '/p/wingman/');
  await expect(bar.getByTestId('project-tab-wingman')).not.toHaveAttribute('aria-current', 'page');
  // Final Factory's page keeps its name under the bar.
  await expect(page.locator('.sidebar .brand-name')).toHaveText('FF Factory');
  await still(page, 'admin-ff');
});

test('a login with one project sees no tab bar', async ({ page }) => {
  await signIn(page, OUTSIDER, OUTSIDER_PASSWORD);
  await page.goto('/');
  await expect(page.getByTestId('no-access')).toBeVisible();
  await expect.poll(async () => (await (await page.request.get('/api/projects')).json()).projects.length).toBe(1);
  await expect(page.getByTestId('project-tabs')).toHaveCount(0);
  await still(page, 'member-one');
});

// Until the hub proxies a cell (S2, the cell stage), every project but Final Factory answers "not running" (server/index.ts).
test("a project's tab opens its own page, which says when the project is not running", async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  await page.goto('/');
  await page.getByTestId('project-tab-wingman').click();
  await expect(page).toHaveURL(/\/p\/wingman\/$/);
  const down = page.getByTestId('project-down');
  await expect(down).toBeVisible();
  await expect(down.locator('h1')).toHaveText('Wingman is not running', { useInnerText: true });
  await expect(page.getByTestId('project-tab-wingman')).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveTitle('Ryding Factory for Wingman');
  await still(page, 'admin-wingman');
  // Back to Final Factory by its tab.
  await page.getByTestId('project-tab-final-factory').click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('.sidebar')).toBeAttached();
});

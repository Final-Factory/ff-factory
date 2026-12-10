import type { Page } from '@playwright/test';
import { expect, openPortalSettings, openSidebar, signIn, test } from './fixtures.ts';

// Logins of e2e/server.ts (importing it would start a server).
const JUGGLER = 'juggler';
const JUGGLER_PASSWORD = 'e2e-password-357';
const ADMIN = 'boss';
const ADMIN_PASSWORD = 'e2e-password-975';

/** The project tab's own Settings sheet, from the sidebar. */
async function projectSettings(page: Page) {
  const sidebar = await openSidebar(page);
  await sidebar.getByRole('button', { name: 'Settings' }).click();
  const sheet = page.locator('.modal');
  await expect(sheet).toBeVisible();
  return sheet;
}

/**
 * w8937 (docs/multi-project.md §8.1): the portal's settings (the vault, people, devices) open from the project tab bar's
 * Settings, over All projects; a project tab's Settings holds only that project's own. Tester owns Final Factory only, as
 * Lothsahn does: it manages the portal (the vault with its owner and share rules, devices) but not the people of
 * projects it does not hold, which stay the admin's.
 */
test("an owner of one project opens the portal's settings, without the admin's people", async ({ authed: page }) => {
  const projects = (await (await page.request.get('/api/projects')).json()) as { portal?: boolean; admin?: boolean };
  expect(projects.portal).toBe(true);
  expect(projects.admin).toBe(false);
  await expect(page.getByTestId('project-tab-all')).toBeVisible();
  const sheet = await openPortalSettings(page);
  await expect(page.getByTestId('master-view')).toBeVisible();
  await expect(sheet.getByTestId('vault')).toBeVisible();
  await expect(sheet.getByTestId('devices')).toBeVisible();
  await expect(sheet.getByTestId('people-admin')).toHaveCount(0);
  await expect(sheet.getByTestId('projects-admin')).toHaveCount(0);
});

test("the admin's portal settings hold the vault, people and devices", async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  await page.goto('/');
  const sheet = await openPortalSettings(page);
  await expect(sheet.getByTestId('vault')).toBeVisible();
  await expect(sheet.getByTestId('people-admin')).toBeVisible();
  await expect(sheet.getByTestId('devices')).toBeVisible();
});

test("a project tab's Settings holds only its own, with the way to the portal's", async ({ authed: page }) => {
  const sheet = await projectSettings(page);
  await expect(sheet.getByTestId('portal-settings-link')).toBeVisible();
  for (const id of ['vault', 'devices', 'people-admin', 'projects-admin']) await expect(sheet.getByTestId(id)).toHaveCount(0);
  await sheet.getByTestId('portal-settings-link-open').click();
  await expect(page.getByTestId('portal-settings').getByTestId('vault')).toBeVisible();
});

test("a member sees no portal settings", async ({ page }) => {
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  const projects = (await (await page.request.get('/api/projects')).json()) as { portal?: boolean };
  expect(projects.portal).toBe(false);
  await expect(page.getByTestId('project-tab-all')).toBeVisible();
  await expect(page.getByTestId('portal-settings-open')).toHaveCount(0);
  const sheet = await projectSettings(page);
  for (const id of ['portal-settings-link', 'vault', 'devices', 'people-admin']) await expect(sheet.getByTestId(id)).toHaveCount(0);
});

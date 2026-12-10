import type { Page } from '@playwright/test';
import { expect, isMobile, openPortalSettings, openSidebar, signIn, test } from './fixtures.ts';

// Logins of e2e/server.ts (importing it would start a server).
const JUGGLER = 'juggler';
const JUGGLER_PASSWORD = 'e2e-password-357';
const ADMIN = 'boss';
const ADMIN_PASSWORD = 'e2e-password-975';
const KEEPER = 'keeper';
const KEEPER_PASSWORD = 'e2e-password-8944';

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

/**
 * w8944 (docs/multi-project.md §8.1 H2): the portal grant is its own, apart from any project. Keeper owns Wingman only: no
 * Portal settings and no vault until the admin ticks Portal on its card, then both, from All projects; untick, none again.
 */
test("the admin gives and takes the portal grant; an owner of one project without it sees no portal settings", async ({ browser }) => {
  const adminCtx = await browser.newContext();
  const admin = await adminCtx.newPage();
  await signIn(admin, ADMIN, ADMIN_PASSWORD);
  // w8987: Keeper's grant is the server's, kept across runs: a run cut off while it was given left it given, and every run
  // after failed here. Put it back through the API first and last, so this test starts from the seed whatever ran before.
  const takeGrant = async () => expect((await admin.request.put(`/api/admin/people/${KEEPER}`, { data: { portal: false } })).status()).toBe(200);
  await takeGrant();
  const keeperCtx = await browser.newContext();
  const keeper = await keeperCtx.newPage();
  await signIn(keeper, KEEPER, KEEPER_PASSWORD);
  await keeper.goto('/');
  const portalFlag = async () => ((await (await keeper.request.get('/api/projects')).json()) as { portal?: boolean }).portal;
  expect(await portalFlag()).toBe(false);
  expect((await keeper.request.get('/api/vault')).status()).toBe(403);
  // One project and no portal grant: no tab bar, so no way to Portal settings.
  await expect(keeper.getByTestId('portal-settings-open')).toHaveCount(0);

  await admin.goto('/');
  let sheet = await openPortalSettings(admin);
  const own = sheet.getByTestId('person-portal-boss');
  await expect(own).toBeChecked();
  await expect(own).toBeDisabled();
  const toggle = sheet.getByTestId(`person-portal-${KEEPER}`);
  await expect(toggle).not.toBeChecked();
  // The grant moves the login from people.json to the hub's users file; the cards stay where they were (w8944).
  const cards = () => sheet.locator('.people-list > li').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
  const before = await cards();
  try {
    await toggle.click();
    await expect(toggle).toBeChecked();
    // Only the cards that were there: peopleList.spec adds a person on this server at the same time (w8987).
    expect((await cards()).filter((c) => before.includes(c))).toEqual(before);
    expect(await portalFlag()).toBe(true);
    expect((await keeper.request.get('/api/vault')).status()).toBe(200);
    await keeper.reload();
    const keeperSheet = await openPortalSettings(keeper);
    await expect(keeperSheet.getByTestId('vault')).toBeVisible();
    await expect(keeperSheet.getByTestId('devices')).toBeVisible();
    await expect(keeperSheet.getByTestId('people-admin')).toHaveCount(0);
    // The admin takes it back on the card.
    await admin.reload();
    sheet = await openPortalSettings(admin);
    const t = sheet.getByTestId(`person-portal-${KEEPER}`);
    await expect(t).toBeChecked();
    await t.click();
    await expect(t).not.toBeChecked();
  } finally {
    await takeGrant();
  }
  expect(await portalFlag()).toBe(false);
  expect((await keeper.request.get('/api/vault')).status()).toBe(403);
  await adminCtx.close();
  await keeperCtx.close();
});

/**
 * w8986 (the w8938 walk's findings 1, 2, 4 and 7): a device's Revoke sits at its card's right edge on the first line; the
 * vault's Remove is red and set apart from Rotate; the vault's and the devices' intros are plain words, the details under
 * "How it works"; the Settings button is a gear.
 */
test("Portal settings: Revoke at the card's edge, Remove set apart, plain intros, a gear", async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  await page.goto('/');
  await expect(page.locator('[data-testid="portal-settings-open"] svg path')).toHaveAttribute('d', /^M12\.22 2h/);
  const sheet = await openPortalSettings(page);
  const vault = sheet.getByTestId('vault');
  await expect(vault).not.toContainText('docs/vault.md):');
  await expect(vault.getByTestId('vault-how')).toBeVisible();
  const row = vault.locator('[data-testid^="vault-vault-"]').first();
  await row.scrollIntoViewIfNeeded();
  await expect(row).not.toContainText('pool:ok');
  const remove = row.locator('[data-testid^="vault-remove-"]');
  await expect(remove).toHaveClass(/btn-danger-quiet/);
  const [rot, rem, card] = await Promise.all([row.getByRole('button', { name: 'Rotate' }).boundingBox(), remove.boundingBox(), row.boundingBox()]);
  // Set apart: 150 px on a desktop; a phone's card is narrower (w8987 measured 148.6 px on the iPhone viewport).
  expect(rem!.x - (rot!.x + rot!.width)).toBeGreaterThan(isMobile(page) ? 120 : 150);
  expect(card!.x + card!.width - (rem!.x + rem!.width)).toBeLessThan(20);
  const devices = sheet.getByTestId('devices');
  await expect(devices.getByTestId('owner-device-approval')).not.toContainText('set_app_config');
  const device = devices.locator('[data-device-row]').first();
  await device.scrollIntoViewIfNeeded();
  const [revoke, dev] = await Promise.all([device.getByRole('button', { name: /Revoke|Forget/ }).boundingBox(), device.boundingBox()]);
  expect(dev!.x + dev!.width - (revoke!.x + revoke!.width)).toBeLessThan(20);
  expect(revoke!.y - dev!.y).toBeLessThan(20);
});

test('Portal settings (w8986): a row of sections, a computer picker, plain vault words; an owner who is not the admin asks nothing it is refused', async ({ page, authed }) => {
  // The tester owns Final Factory and holds the portal grant, but is not the admin: Projects & People is not theirs, so the
  // sheet never asks for it (it read a 403 in the console before) and its row of sections does not list it.
  const refused: string[] = [];
  authed.on('response', (r) => {
    if (r.status() === 403) refused.push(r.url());
  });
  await authed.goto('/');
  const mine = await openPortalSettings(authed);
  await expect(mine.getByTestId('devices')).toBeVisible();
  await expect(mine.getByTestId('people-admin')).toHaveCount(0);
  await expect(mine.getByTestId('portal-settings-nav')).not.toContainText('Projects & People');
  expect(refused.filter((u) => u.includes('/api/admin/people'))).toEqual([]);

  await signIn(page, ADMIN, ADMIN_PASSWORD);
  await page.goto('/');
  const sheet = await openPortalSettings(page);
  const nav = sheet.getByTestId('portal-settings-nav');
  await expect(nav.getByRole('button')).toHaveText(['Token vault', 'Projects & People', 'Devices']);
  await nav.getByRole('button', { name: 'Devices' }).click();
  await expect(sheet.getByTestId('devices')).toBeInViewport();
  await expect(sheet.getByTestId('vault-key')).toHaveText(/^Unlocked: /);
  await expect(sheet.getByTestId('vault')).not.toContainText('counted as 50%');
  // The admin's form: a picker of the enrolled computers (the e2e server has some) with Assign a real button.
  const people = await page.request.get('/api/admin/people');
  const enrolled = ((await people.json()) as { machines?: { id: string; refusal?: string }[] }).machines ?? [];
  const form = sheet.locator('.project-machine-new').first();
  if (enrolled.length) await expect(form.locator('select option').first()).toHaveText('Pick a computer…');
  else await expect(form.locator('input[placeholder^="a computer\'s id"]')).toBeVisible();
  await expect(form.getByRole('button', { name: 'Assign' })).toHaveClass(/btn-primary/);
  // The picker stays inside the sheet, on a phone too (the first cut ran it to the sheet's edge).
  await form.scrollIntoViewIfNeeded();
  const [f, admin] = [await form.boundingBox(), await sheet.getByTestId('people-admin').boundingBox()];
  expect(f!.x + f!.width).toBeLessThanOrEqual(admin!.x + admin!.width + 1);
  // The row of sections stays at the sheet's top while it scrolls.
  await expect(nav).toBeInViewport();
});

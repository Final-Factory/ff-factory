import type { Page } from '@playwright/test';
import { GALLERY, expect, openSandbox, openPortalSettings, openSidebar, signIn, test } from './fixtures.ts';

// Visual baselines (e2e/__screenshots__/<project>/, Linux renders from CI). Element shots, so the
// sidebar (which shows what parallel tests create) stays out; the clock is frozen for relative times,
// and anything still volatile is hidden or masked.

const NOW = new Date('2026-09-24T12:00:00Z');

async function open(page: Page, hash = '') {
  await page.clock.setFixedTime(NOW);
  await signIn(page);
  await page.goto(`/${hash}`);
  await expect(page.locator('.sidebar')).toBeAttached();
}

test('visual: login', async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await expect(page).toHaveScreenshot('login.png');
});

test('visual: orchestrator home', async ({ page }) => {
  await open(page);
  const orch = page.locator('section.orch');
  await expect(orch.locator('.composer-box')).toBeVisible();
  // The orchestrator is shared with the chat tests running alongside: its conversation and state are
  // theirs, and while one of their turns runs the composer shows Stop and a follow-up placeholder; the
  // phone's needs-you bell counts their permission requests. The frame (header, composer) is compared. The context
  // size (w535) shows once a turn has run, so it is left out, not hidden: the header is as before it existed. The global
  // notice bars are left out too, as on the sandbox page below: one a parallel test raises took 35 px off this section
  // (1160x865 against 900; w1758, 20 CI failures 2026-10-19..22).
  await page.addStyleTag({
    content: `
      .gbars { display: none !important; }
      section.orch .transcript-inner, section.orch .orch-state, section.orch .hb-on, section.orch .needs-you, section.orch .drawer-dot { visibility: hidden !important; }
      section.orch [data-testid="context-size"], section.orch [data-testid="active-model"],
      section.orch .composer-hint, section.orch .jump-pill, section.orch .btn-stop-main, section.orch .btn-stop-mini,
      section.orch .composer-actions [aria-label="Voice mode"] { display: none !important; }
      section.orch .composer-input::before { color: transparent !important; }
    `,
  });
  await expect(orch).toHaveScreenshot('orchestrator.png');
});

test('visual: the seeded sandbox page', async ({ page }) => {
  await open(page);
  const panel = await openSandbox(page, GALLERY);
  await expect(panel.locator('.msg-assistant[data-turn-end="ok"]')).toBeVisible();
  // The model chip (w1358, e2e/headerModel.spec.ts) is left out, as the orchestrator's context size is: the header is as before it existed.
  // So are the global notice bars: they sit above the page in the layout, and one a parallel test raises on the shared
  // server (vault.spec.ts adds a GitHub App the server's real token check refuses: "A GitHub token needs updating") took
  // 35 px off this panel on WebKit (w1639, CI runs 39502838676 and 39507012306).
  await page.addStyleTag({ content: '[data-testid="active-model"], .gbars { display: none !important; }' });
  await expect(panel).toHaveScreenshot('sandbox-gallery.png');
});

test('visual: the settings sheet', async ({ page }) => {
  await open(page);
  const sidebar = await openSidebar(page);
  await sidebar.getByRole('button', { name: 'Settings' }).click();
  const sheet = page.locator('.modal');
  await expect(sheet.getByTestId('about-version')).toBeAttached();
  await expect(sheet.locator('.form > .field').last()).toBeAttached();
  // w8937: no vault in a project's sheet; the way to the portal's settings is (the owner manages the portal).
  await expect(sheet.getByTestId('portal-settings-link')).toBeVisible();
  await expect(sheet.getByTestId('vault')).toHaveCount(0);
  await expect(sheet).toHaveScreenshot('settings.png', { mask: [sheet.getByTestId('about-version')] });
});

test('visual: the portal settings (w8937)', async ({ page }) => {
  await open(page);
  const sheet = await openPortalSettings(page);
  // The portal's token vault section (docs/vault.md) loads after the sheet opens.
  await expect(sheet.getByTestId('vault-key')).toBeVisible();
  await expect(sheet.getByTestId('devices')).toBeVisible();
  // Each entry (and its group header) carries per-run ids/fixtures: masked, as the sheet's version is.
  await expect(page.locator('.modal')).toHaveScreenshot('portal-settings.png', { mask: [sheet.locator('.vault-groups, .vault-list')] });
});

test('visual: the new standing agent modal', async ({ page }) => {
  await open(page);
  const sidebar = await openSidebar(page);
  await sidebar.locator('.section-head', { hasText: 'Standing agents' }).getByRole('button', { name: 'New' }).click();
  const modal = page.locator('.modal');
  await expect(modal.locator('.modal-head h2')).toHaveText('New standing agent');
  await expect(modal).toHaveScreenshot('new-standing-agent.png');
});

import { expect, go, test } from './fixtures.ts';

/**
 * w8984 (the w8938 walk): the pages say what a thing is in plain words first, and fold the settings and the method under
 * Details; a model has one name on every page.
 */
test.use({ serviceWorkers: 'block' });

test("the Intake tab's sources read as states in plain words, their settings folded, and point to the orchestrator", async ({ authed: page }) => {
  await go(page, '#/dispatcher/intake');
  const settings = page.getByTestId('intake-settings');
  const states = settings.getByTestId('intake-state');
  await expect(states.first()).toBeVisible();
  // A state no click changes is not drawn as a button or a chip.
  for (const s of await states.all()) expect(await s.evaluate((el) => el.closest('button, .chip') === null)).toBe(true);
  await expect(settings).toContainText(/Files (bug reports, and requests to Max, from Discord|nothing from Discord)\./);
  // The settings are there, folded.
  const more = settings.locator('details.intake-more');
  expect(await more.count()).toBeGreaterThanOrEqual(3);
  for (const d of await more.all()) await expect(d).not.toHaveAttribute('open', '');
  await expect(settings).toContainText(/ask the orchestrator/);
  await expect(settings).not.toContainText('config.json');
});

test('the Spend tab names a model as the header does, and folds how it is counted', async ({ authed: page }) => {
  const tok = { in: 10, out: 20, cr: 30, cw: 40, usd: 1.5 };
  await page.route('**/api/spend/report*', async (route) => {
    const res = await route.fetch();
    const reply = await res.json();
    Object.assign(reply.report, { models: { 'claude-opus-5-5': tok, 'claude-sonnet-5-5': { ...tok, usd: 0.5 } } });
    await route.fulfill({ response: res, json: reply });
  });
  await go(page, '#/dispatcher/spend');
  const tab = page.getByTestId('spend-tab');
  const byModel = tab.locator('h3', { hasText: 'By model' }).locator('xpath=following-sibling::*[1]');
  await expect(byModel).toContainText('Opus 5.5');
  await expect(byModel).toContainText('Sonnet 5.5');
  await expect(byModel).not.toContainText('claude-opus-5-5');
  const how = tab.locator('details.spend-how');
  await expect(how.locator('summary')).toHaveText('How is this counted?');
  await expect(how).not.toHaveAttribute('open', '');
  await expect(tab).not.toContainText('spend_report tool');
  // Counts read as words, never "(s)".
  await expect(tab).not.toContainText(/\w\(s\)/);
});

test("no model chip says \"(configured)\": its hover does", async ({ authed: page }) => {
  await go(page, '#/dispatcher');
  const chips = page.locator('.model-chip');
  await expect(chips.first()).toBeVisible();
  for (const c of await chips.all()) await expect(c).not.toContainText('configured');
});

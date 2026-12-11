import { expect, type Page } from '@playwright/test';
import { PROBE_REPLY } from '../../server/probeChat.ts';

/** The message Ben's "Which project is this for?" panel came up for (w8939): it is about the portal's own UI. */
export const PICKER_ASK = 'make the buttons bigger';
/** A message about the portal itself: the rules send it to the hub with no panel. */
export const PICKER_HUB = 'restart the portal';

/**
 * w8939: the "Which project is this for?" panel (w8936, ben: "you have UI bugs") as an owner of the hub sees it, shared by
 * the live run (e2e/probe/picker.spec.ts, `fffctl user probe --projects final-factory,... --owner --browser picker`) and
 * CI's (e2e/pickerProbe.spec.ts). A probe login's router asks no model (server/masterRouter.ts PROBE_WHY), so a message the
 * rules cannot place gets the panel; its orchestrator never runs (server/probeChat.ts), so nothing is spent.
 *
 * `PICKER_ASK` with "Any project": the panel shows, "FF Factory (the portal)" first and recommended, no project button
 * highlighted, the whole message shown and not clipped; Cancel puts the words back in the box. `PICKER_HUB`: no panel,
 * sent to the portal's own entry at the hub (`hub` is its name, FF Factory since w8945), and the probe's reply comes back.
 */
export async function pickerCheck(page: Page, o: { hub: string; still: (name: string) => Promise<void> }) {
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  await expect(page.getByTestId('master-view')).toBeVisible();
  const chat = page.getByRole('tab', { name: 'Chat' });
  // On a phone one pane shows at a time.
  if (await chat.isVisible()) await chat.click();
  const composer = page.locator('.master-composer');
  const box = composer.locator('.composer-input');
  const send = async (words: string) => {
    await page.getByTestId('master-to').selectOption('');
    await box.fill(words);
    await composer.getByRole('button', { name: 'Send', exact: true }).click();
  };

  await send(PICKER_ASK);
  const ask = page.getByTestId('master-ask');
  await expect(ask, 'the panel asks which project').toBeVisible({ timeout: 30_000 });
  await o.still('picker');
  const choices = ask.locator('.master-ask-choices button');
  await expect(choices.first(), 'the portal is the first choice').toHaveAttribute('data-testid', 'master-ask-portal');
  const portal = page.getByTestId('master-ask-portal');
  await expect(portal, 'the portal choice is recommended').toHaveText(/Ryding Factory \(the portal\).*recommended/i);
  await expect(portal, 'the portal choice is the highlighted one (tinted, w8981)').toHaveClass(/btn-rec/);
  const projects = ask.locator('.master-ask-choices [data-testid^="master-ask-"]:not([data-testid="master-ask-portal"])');
  expect(await projects.count(), 'the projects are offered too').toBeGreaterThan(0);
  for (const b of await projects.all()) await expect(b, `${await b.textContent()} is not highlighted`).not.toHaveClass(/btn-rec|btn-primary/);
  const quote = page.getByTestId('master-ask-quote');
  await expect(quote, 'the whole message shows').toHaveText(PICKER_ASK);
  const clipped = await quote.evaluate((e) => e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1);
  expect(clipped, 'the message is not clipped').toBe(false);
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, 'no sideways scroll').toBeLessThanOrEqual(1);
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask, 'Cancel closes the panel').toHaveCount(0);
  await expect(box, 'Cancel puts the words back').toContainText(PICKER_ASK);

  await send(PICKER_HUB);
  await expect(page.getByTestId('master-sent'), 'a portal message goes straight to the hub').toContainText(o.hub, { timeout: 30_000 });
  await expect(ask, 'no panel for a portal message').toHaveCount(0);
  const lines = page.getByTestId('master-lines');
  // w8945: the portal's own entry, its ledger and the person's FF Factory chat at the hub.
  await expect(lines.locator('[data-testid^="master-line-portal-"]', { hasText: PICKER_HUB }).last(), "it comes back as the person's line").toBeVisible({ timeout: 20_000 });
  await expect(lines.locator('[data-testid^="master-line-portal-"]', { hasText: PROBE_REPLY }).last(), "the probe's reply follows").toBeVisible({ timeout: 20_000 });
  await o.still('hub');
}

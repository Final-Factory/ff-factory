import { expect, type Page } from '@playwright/test';
import { PROBE_REPLY } from '../../server/probeChat.ts';

/** The message Ben's "Which project is this for?" panel came up for (w8939): it is about the portal's own UI. */
export const PICKER_ASK = 'make the buttons bigger';
/** A message about the portal itself: the rules send it to the hub with no panel. */
export const PICKER_HUB = 'restart the portal';

/**
 * w8939 / w9008: owner probe check for All projects ("master") chat, shared by the live run
 * (e2e/probe/picker.spec.ts) and CI's (e2e/pickerProbe.spec.ts). Under w9008, portal owners use the
 * unified standard orchestrator chat directly with NO pre-send "Which project is this for?" picker
 * or auto-routing bypass: every message (whether ambiguous like PICKER_ASK or portal-specific like
 * PICKER_HUB) goes straight into the master orchestrator chat, and the probe's reply comes back there.
 */
export async function pickerCheck(page: Page, o: { hub: string; still: (name: string) => Promise<void> }) {
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  await expect(page).toHaveURL(/\/#\/portal$/);
  await expect(page.getByTestId('master-view'), 'w9008: no MasterView overlay for portal owners').toHaveCount(0);
  await expect(page.getByTestId('master-to'), 'w9008: no pre-send To project picker').toHaveCount(0);
  await expect(page.locator('.orch')).toBeVisible();

  const box = page.locator('.orch .composer-input').first();
  const send = async (words: string) => {
    await box.fill(words);
    await box.press('Enter');
  };

  await send(PICKER_ASK);
  await expect(page.getByTestId('master-ask'), 'w9008: no pre-send Which project panel').toHaveCount(0);
  await expect(page.locator('.orch .transcript').getByText(PICKER_ASK, { exact: true }).last(), 'message lands directly in master chat').toBeVisible({ timeout: 20_000 });
  await o.still('picker');

  await send(PICKER_HUB);
  await expect(page.getByTestId('master-ask'), 'no panel for a portal message').toHaveCount(0);
  await expect(page.locator('.orch .transcript').getByText(PICKER_HUB, { exact: true }).last(), 'portal message lands in master chat').toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.orch .transcript').getByText(PROBE_REPLY).last(), "the probe's reply follows").toBeVisible({ timeout: 20_000 });
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide, 'no sideways scroll').toBeLessThanOrEqual(1);
  await o.still('hub');
}

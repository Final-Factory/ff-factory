import type { Page } from '@playwright/test';
import { appState, expect, go, isMobile, settle, test, uniq, useTool } from './fixtures.ts';

/**
 * w6907: the Dispatcher pane's tab row and title. The row (Requests, Waiting on input, Intake, Reports, Spend,
 * Conversation) is wider than the pane beside the chat on a 1440 px desktop and on a phone: it scrolls, fades at the edge
 * that has more and shows an arrow there, so no tab is cut off unseen. The pane's title is drawn like the Orchestrator's
 * beside it. With DISPATCHER_STILLS=<folder> the test also saves the stills the review looks at.
 */

async function stills(page: Page, name: string) {
  const folder = process.env.DISPATCHER_STILLS;
  if (!folder) return;
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
  const project = test.info().project.name;
  await page.screenshot({ path: `${folder}/${project}-${name}.png` });
  const panel = page.locator('.dispatcher-panel');
  await panel.locator('.tabs').screenshot({ path: `${folder}/${project}-${name}-tabs.png` });
  // The header line: the whole width on a desktop (the Orchestrator's title beside the Dispatcher's), the pane's own on a phone.
  const head = await panel.locator('.sb-head-top').boundingBox();
  if (head) await page.screenshot({ path: `${folder}/${project}-${name}-header.png`, clip: { x: 0, y: Math.max(0, head.y - 8), width: page.viewportSize()!.width, height: head.height + 16 } });
}

test('the Dispatcher tab row shows that it scrolls, and its title matches the other pane titles (w6907)', async ({ authed: page }) => {
  if (process.env.DISPATCHER_STILLS) {
    // The stills show a portal in use: ten open requests put a two-digit count on the first tab, as on the live portal
    // whose row w6216's critic saw cut off at 1440 px.
    const me = await appState(page.request);
    const tag = uniq('tabs');
    for (let i = 1; i <= 10; i++) await useTool(page.request, me.orchestratorId, 'request_work', { title: `Tab row request ${i} ${tag}`, brief: `For the stills ${tag}.` });
  }
  await go(page, '#/dispatcher');
  const panel = page.locator('.dispatcher-panel');
  const tabs = panel.locator('.tabs');
  await expect(panel.getByRole('tab', { name: /Requests/ })).toBeVisible();
  if (!isMobile(page)) await expect(page.locator('.orch.orch-compact')).toBeVisible();
  await settle(page);
  await stills(page, 'start');

  // The title: the same size, weight and spacing as the Orchestrator's beside it (on a phone, as the pages' titles are).
  const style = (sel: string) =>
    page.locator(sel).first().evaluate((el) => {
      const s = getComputedStyle(el);
      return { size: s.fontSize, weight: s.fontWeight, spacing: s.letterSpacing };
    });
  const title = await style('.dispatcher-panel .sb-head-top h2');
  expect(title).toEqual({ size: '15px', weight: '650', spacing: 'normal' });
  if (!isMobile(page)) expect(title).toEqual(await style('.orch-compact .orch-name'));

  // Every tab whole in the row (its end padding may still scroll: that hides nothing).
  const fits = () => tabs.evaluate((el) => el.lastElementChild!.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1);
  const more = panel.getByRole('button', { name: 'More tabs' });
  if (await fits()) {
    // Everything fits: no arrow, no fade.
    await expect(more).toHaveCount(0);
    await expect(tabs).not.toHaveClass(/more-/);
    // The labels and counts vary (CI's Linux fonts are wider, w6216's still cut "Conversation" at 1440 px): a narrower
    // desktop makes the row overflow for the rest of the test.
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect.poll(fits).toBe(false);
  }
  // More to the right: the arrow shows and the row fades at that end.
  await expect(more).toBeVisible();
  await expect(tabs).toHaveClass(/more-end/);
  const last = panel.getByRole('tab', { name: 'Conversation' });
  const inView = async () => {
    const t = await tabs.boundingBox();
    const b = await last.boundingBox();
    return !!t && !!b && b.x + b.width <= t.x + t.width + 1;
  };
  expect(await inView()).toBe(false);
  // The arrow pages to the end (a page stops at a tab's edge, so a phone's row may take two): the last tab whole, the arrow
  // gone, the fade now at the start.
  for (let i = 0; i < 4 && (await more.count()); i++) {
    const before = await tabs.evaluate((el) => el.scrollLeft);
    await more.click();
    await expect.poll(() => tabs.evaluate((el) => el.scrollLeft)).toBeGreaterThan(before);
    await page.waitForTimeout(400);
  }
  await expect.poll(inView).toBe(true);
  await expect(more).toHaveCount(0);
  await expect(tabs).toHaveClass(/more-start/);
  await expect(panel.getByRole('button', { name: 'Earlier tabs' })).toBeVisible();
  // The selected tab (Requests) is scrolled out at the start: that arrow carries its accent mark.
  await expect(panel.getByRole('button', { name: 'Earlier tabs' })).toHaveClass(/picked/);
  await expect(more).toHaveCount(0);
  // The tab that slid under the still pointer is not lit like the selected one (w6907's critic: "Conversation" turned
  // near-white after the arrow's click while Requests was off screen).
  const colour = (name: RegExp) => panel.getByRole('tab', { name }).evaluate((el) => getComputedStyle(el).color);
  await expect.poll(async () => (await colour(/^Conversation/)) === (await colour(/^Spend/))).toBe(true);
  await settle(page);
  await stills(page, 'scrolled');
  // The arrow at the start pages back to the first tab.
  const earlier = panel.getByRole('button', { name: 'Earlier tabs' });
  for (let i = 0; i < 4 && (await earlier.count()); i++) {
    const before = await tabs.evaluate((el) => el.scrollLeft);
    await earlier.click();
    await expect.poll(() => tabs.evaluate((el) => el.scrollLeft)).toBeLessThan(before);
    await page.waitForTimeout(400);
  }
  await expect(earlier).toHaveCount(0);
  await expect(more).toBeVisible();

  // A tab chosen by its address is scrolled into view.
  await go(page, '#/dispatcher/conversation');
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect.poll(inView).toBe(true);
});

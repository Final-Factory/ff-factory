import { cellsUp, expect, signIn, test } from './fixtures.ts';

// Logins of e2e/server.ts (importing it would start a server).
const JUGGLER = 'juggler';
const JUGGLER_PASSWORD = 'e2e-password-357';

/**
 * w8980: All projects waits for every project's first /for-me only up to a cap (shared/masterChat.ts FIRST_READ_CAP_MS).
 * Here Wingman's first read is held: after the cap the view shows Final Factory's chat and "Nothing waits on you in Final
 * Factory", with a quiet "Still reading Wingman…" row; it never shows the empty first screen; and when Wingman lands, its
 * line takes the row's place and nothing already on screen moves.
 */
// The page's service worker would answer /for-me itself, past page.route (WebKit).
test.use({ serviceWorkers: 'block' });

test('a project slow to answer its first read does not hold All projects, and its late lines move nothing', async ({ page }) => {
  const at = (min: number) => new Date(Date.parse('2026-12-09T19:40:00Z') + min * 60_000).toISOString();
  const FF = [
    { seq: 1, at: at(0), from: 'orchestrator', text: 'First from Final Factory.' },
    { seq: 2, at: at(2), from: 'orchestrator', text: 'Second from Final Factory.' },
  ];
  const WG = [{ seq: 1, at: at(1), from: 'orchestrator', text: 'Wingman, read late.' }];
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await cellsUp(page); // w8987: the e2e server runs no Wingman cell, so its tab says down unless a test answers for it
  await page.route(/\/api\/for-me/, async (route) => {
    const u = new URL(route.request().url());
    const after = Number(u.searchParams.get('after') ?? 0);
    const wg = u.pathname.includes('/p/wingman/');
    if (wg) await held;
    const chat = (wg ? WG : FF).filter((l) => l.seq > after);
    return route.fulfill({ json: { project: wg ? 'wingman' : 'final-factory', orchestrator: { id: 'o', status: 'idle' }, chat, cards: [], recent: [] } });
  });
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  // The empty first screen is never drawn while a project is still being read.
  await page.evaluate(() => {
    const w = window as unknown as { __startSeen?: boolean };
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="master-empty"]')) w.__startSeen = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page.getByTestId('project-tab-all').click();

  const second = page.getByTestId('master-line-final-factory-2');
  await expect(second).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('master-chat-still')).toHaveText('Still reading Wingman…');
  // The Waiting list is beside the chat on a desktop, behind its switch on a phone.
  const phone = await page.getByTestId('master-waiting-switch').isVisible();
  if (phone) await page.getByTestId('master-waiting-switch').click();
  await expect(page.getByTestId('master-none')).toContainText('Nothing waits on you in Final Factory');
  await expect(page.getByTestId('master-still')).toHaveText('Still reading Wingman…');
  if (phone) await page.getByRole('tab', { name: 'Chat' }).click();

  // A line fades in as it is drawn: measure it once it has.
  await second.evaluate((e) => Promise.all(e.getAnimations({ subtree: true }).map((a) => a.finished)));
  const before = await second.boundingBox();
  release();
  const late = page.getByTestId('master-line-wingman-1');
  await expect(late).toBeVisible();
  await expect(page.getByTestId('master-chat-still')).toHaveCount(0);
  // Wingman's line stands where its row stood, after what was shown, though it was written between them.
  expect((await late.boundingBox())!.y).toBeGreaterThan(before!.y);
  expect((await second.boundingBox())!.y).toBe(before!.y);
  expect(await page.evaluate(() => (window as unknown as { __startSeen?: boolean }).__startSeen ?? false)).toBe(false);
});

/**
 * w8980: a reload of All projects drew the page without the project bar and then pushed it down 38 px when /api/projects
 * answered (a 0.026 layout shift, w8938 measured 0.0303). The bar's place is now kept from the first frame.
 */
test('a reload of All projects does not shift the page', async ({ page }) => {
  await cellsUp(page);
  await page.route(/\/api\/for-me/, (route) => {
    const wg = new URL(route.request().url()).pathname.includes('/p/wingman/');
    return route.fulfill({ json: { project: wg ? 'wingman' : 'final-factory', orchestrator: { id: 'o', status: 'idle' }, chat: [], cards: [], recent: [] } });
  });
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  await expect(page.getByTestId('master-view')).toBeVisible();
  await page.addInitScript(() => {
    const w = window as unknown as { __shift: number };
    w.__shift = 0;
    new PerformanceObserver((l) => {
      for (const e of l.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!e.hadRecentInput) w.__shift += e.value;
    }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.reload();
  await expect(page.getByTestId('master-view')).toBeVisible();
  await expect(page.getByTestId('master-none')).not.toHaveClass(/reading/);
  await page.waitForTimeout(1000);
  // WebKit reports no layout-shift entries: there the sum stays 0.
  expect(await page.evaluate(() => (window as unknown as { __shift: number }).__shift)).toBeLessThan(0.001);
});

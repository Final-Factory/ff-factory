import { expect, type Page } from '@playwright/test';

/** The views timed, in the order a round opens them. */
export const VIEWS = ['ledger', 'machines', 'chat', 'settings'] as const;
export type ViewName = (typeof VIEWS)[number];

/** What says each view is drawn. */
const READY: Record<ViewName, string> = {
  ledger: '.dispatcher-panel',
  machines: '[data-testid="overview-mode"]',
  settings: '.modal',
  chat: '.orch .composer-input',
};

/**
 * Everything the browser says went wrong on `page`, from now on: uncaught errors, console errors, and scripts or styles that
 * did not load (a lazy chunk the release does not serve). Call it before the first goto.
 */
export function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  page.on('console', (m) => {
    const { url } = m.location();
    // Not faults of the release: Safari's notice of a viewport key it does not know, and a chat's picture that is gone (a 404 the
    // page answers with its own "removed" note).
    if (/^Viewport argument key "interactive-widget" not recognized/.test(m.text())) return;
    if (/\b404\b/.test(m.text()) && URL.canParse(url) && new URL(url).pathname.startsWith('/api/attachments/')) return;
    if (m.type() === 'error') errors.push(`console: ${m.text()} (${url})`);
  });
  page.on('requestfailed', (r) => {
    if (['script', 'stylesheet'].includes(r.resourceType())) errors.push(`not loaded: ${r.url()} ${r.failure()?.errorText ?? ''}`);
  });
  return errors;
}

/**
 * w10824: the hub's own chat, ledger (Dispatcher), machines (Overview) and Settings, opened in turn `rounds` times. Answers the
 * ms from each click to the first frame its view is on screen, read in the page. The first round of each includes fetching its
 * lazy chunk. Read only; shared by the live run (`--browser views`) and CI's (e2e/viewsProbe.spec.ts).
 */
export async function viewsCheck(page: Page, rounds: number, still: (name: string) => Promise<void> = async () => undefined) {
  const times: Record<ViewName, number[]> = { ledger: [], machines: [], settings: [], chat: [] };
  await page.goto('/');
  // Who holds several projects has a tab bar: the hub's own project is where these views are for every login.
  const hub = page.getByTestId('project-tab-final-factory');
  const sidebarOrTab = page.locator('.sidebar').or(hub).first();
  await expect(sidebarOrTab).toBeAttached({ timeout: 60_000 });
  if (await hub.isVisible()) await hub.click();
  await expect(page.locator('.composer-input:visible').first()).toBeVisible({ timeout: 60_000 });

  const row = (name: RegExp) => page.locator('.sidebar .row:visible').filter({ has: page.locator('.row-title', { hasText: name }) }).first();
  const target = (v: ViewName) =>
    v === 'ledger' ? row(/^Dispatcher$/) : v === 'machines' ? row(/^Overview$/) : v === 'settings' ? page.locator('.sidebar button[aria-label="Settings"]:visible').first() : row(/^(Orchestrator|Your orchestrator)/);

  const phone = page.viewportSize()!.width < 700;
  for (let i = 0; i < rounds; i++) {
    for (const v of VIEWS) {
      // A phone's sidebar is behind the menu button; the Dispatcher has a back arrow in its place, to a page with the button.
      if (phone && !(await page.locator('.shell.drawer-open').count())) {
        const menu = page.locator('.drawer-btn:visible').first();
        const back = page.locator('.dispatcher-panel button:visible').first();
        await expect(menu.or(back).first()).toBeVisible();
        if (!(await menu.isVisible())) await back.click();
        await menu.click();
      }
      const at = target(v);
      await expect(at).toBeVisible();
      // The clock starts at the click itself, not at the runner's call.
      await page.evaluate(() => {
        const w = window as unknown as { __clickAt?: number };
        w.__clickAt = undefined;
        document.addEventListener('click', () => (w.__clickAt ??= performance.now()), { capture: true, once: true });
      });
      await at.click();
      const h = await page.waitForFunction(
        (sel) => {
          const from = (window as unknown as { __clickAt?: number }).__clickAt;
          const shown = [...document.querySelectorAll(sel)].some((e) => e.getClientRects().length > 0);
          return from !== undefined && shown ? { ms: performance.now() - from } : false;
        },
        READY[v],
        { polling: 'raf', timeout: 30_000 },
      );
      times[v].push(((await h.jsonValue()) as { ms: number }).ms);
      if (i === 0) await still(v);
      if (v === 'settings') {
        await page.keyboard.press('Escape');
        await expect(page.locator('.modal')).toHaveCount(0);
      }
    }
  }
  return times;
}

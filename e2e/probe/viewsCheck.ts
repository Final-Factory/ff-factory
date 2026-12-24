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
 * lazy chunk. `onBoard` runs once, with the Overview on screen. Read only; shared by the live run (`--browser views`) and CI's (e2e/viewsProbe.spec.ts).
 */
export async function viewsCheck(page: Page, rounds: number, still: (name: string) => Promise<void> = async () => undefined, onBoard: () => Promise<void> = async () => undefined) {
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
      if (i === 0 && v === 'machines') await onBoard();
      if (v === 'settings') {
        await page.keyboard.press('Escape');
        await expect(page.locator('.modal')).toHaveCount(0);
      }
    }
  }
  return times;
}

/** One computer's card on the Overview: its lines as drawn, and those cut short. */
export interface BoardCard {
  name: string;
  lines: string[];
  cut: string[];
}

/** w10894: every computer's card on the Overview, read from the page: its agents, FFU build slots, sandboxes and bench lines. */
export async function boardCards(page: Page): Promise<BoardCard[]> {
  return page.locator('.board-card:visible').evaluateAll((cards) =>
    cards.map((card) => {
      const lines = [...card.querySelectorAll<HTMLElement>('.fl-cap, .fl-bench-line')];
      const text = (e: Element) => (e.textContent ?? '').trim();
      return { name: text(card.querySelector('.fl-name') ?? card), lines: lines.map(text), cut: lines.filter((e) => e.scrollWidth > e.clientWidth + 1).map(text) };
    }),
  );
}

/** The most stills of the board at one size: both sizes' and the other views' stay under the portal's MAX_STILLS (48). */
export const BOARD_STILLS = 18;

/**
 * w10894: the whole Overview, top to bottom. The board scrolls inside the page, so a full-page screenshot shows only its top:
 * this takes a still, scrolls by what it showed less a strip of overlap, and goes on to the end, in a taller window so there
 * are fewer. Answers whether the end was reached; the window and the scroll are put back.
 */
export async function wholeBoard(page: Page, still: (n: number) => Promise<void>, max = BOARD_STILLS): Promise<{ stills: number; whole: boolean }> {
  const size = page.viewportSize()!;
  const board = page.locator('.board:visible').first();
  await page.setViewportSize({ width: size.width, height: Math.max(size.height, 1400) });
  try {
    await board.evaluate((e) => void (e.scrollTop = 0));
    for (let n = 1; ; n++) {
      await still(n);
      const more = await board.evaluate(async (e) => {
        const left = e.scrollHeight - e.clientHeight - e.scrollTop;
        if (left <= 1) return false;
        e.scrollTop += e.clientHeight - 60;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return true;
      });
      if (!more) return { stills: n, whole: true };
      if (n >= max) return { stills: n, whole: false };
    }
  } finally {
    await board.evaluate((e) => void (e.scrollTop = 0));
    await page.setViewportSize(size);
  }
}

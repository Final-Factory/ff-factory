import type { Page, WebSocketRoute } from '@playwright/test';
import { waitingCases } from '../server/fixtures/waitingCards.ts';
import type { ServerEvent } from '../shared/types.ts';
import { expect, isMobile, signIn, test } from './fixtures.ts';

/**
 * w11644 (lothsahn: '"Sent to your orchestrator: it records your answer on w... Has a toast that overlays the menu and never
 * disappears. Please make it disappear after 3 seconds"'). A toast was part of its project's state, kept while another tab was
 * up, and its timer took it off the project then shown: back on the first tab it stood for good. Set TOAST_SHOTS to a folder
 * to keep the stills.
 */

// The service worker answers /api/projects before page.route sees it on WebKit.
test.use({ serviceWorkers: 'block' });

const NOTE = 'Sent to your orchestrator: it records the answer on';
const note = (page: Page) => page.locator('.toast:visible', { hasText: NOTE });
const TESTER = { userId: 'tester', displayName: 'tester' };

const still = async (page: Page, name: string) => {
  const dir = process.env.TOAST_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}-${isMobile(page) ? 'phone' : 'desktop'}.png`, animations: 'disabled' });
};

/**
 * The test person's page with two projects, so with the tab bar, and requests that wait on them (today's real cases).
 * Wingman is not running: refused for want of a grant, the page would forget what it kept of Final Factory.
 * Answers `live`, which sends the page a change of one request, as the server does.
 */
async function open(page: Page) {
  const cases = waitingCases(Date.now()).filter(({ w }) => w.needsYou);
  const work = cases.map(({ w }) => ({ ...w, requestedBy: TESTER, requesters: [TESTER], needsYou: { ...w.needsYou, who: ['tester'], to: ['tester'] } }));
  const workers = cases.flatMap(({ w, session }) =>
    session
      ? [{ id: session.id, kind: 'worker', title: `${w.id}: worker`, status: 'idle', createdAt: w.createdAt, lastActivityAt: w.needsYou!.at, requestedBy: TESTER, pendingPermissions: [], waitingOn: { who: 'tester', what: w.needsYou!.question, at: w.needsYou!.at, ...(w.needsYou!.asks ? { asks: w.needsYou!.asks } : {}) } }]
      : [],
  );
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    if (ws.url().includes('/p/wingman/')) return void ws.close();
    socket = ws;
    const server = ws.connectToServer();
    server.onMessage((raw) => {
      const e = JSON.parse(String(raw)) as ServerEvent;
      if (e.type === 'state') return ws.send(JSON.stringify({ type: 'state', state: { ...e.state, work, sessions: [...e.state.sessions, ...workers] } }));
      if (e.type === 'session' || e.type === 'session_removed' || e.type === 'work') return;
      ws.send(raw);
    });
    ws.onMessage((m) => server.send(m));
  });
  await page.route('**/p/wingman/api/**', (route) => route.fulfill({ status: 502, json: { error: 'Wingman is not running' } }));
  await page.route('**/api/projects', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { projects: { id: string }[] };
    const projects = [...body.projects.filter((p) => p.id !== 'wingman'), { id: 'wingman', name: 'Wingman', path: '/p/wingman/', role: 'member', down: true }];
    await route.fulfill({ response: res, json: { ...body, projects } });
  });
  // The chat the phone's back arrow leads to is the owner's, which every file writes to: by this file's turn it held 350
  // messages, 50 pictures and 4 diagrams, and drawing them kept a CI runner's WebKit from answering for 3.3 s, longer than
  // the toast is given to be clear of the new page's bars (w11659). Its last few are enough here.
  await page.route('**/api/sessions/*/events?**', async (route) => {
    const res = await route.fetch();
    if (!res.ok()) return route.fulfill({ response: res });
    await route.fulfill({ response: res, json: ((await res.json()) as unknown[]).slice(-6) });
  });
  // When each toast came and went, by the page's own clock.
  await page.addInitScript(() => {
    const seen: { text: string; at: number; gone?: number }[] = [];
    (window as unknown as { seen: typeof seen }).seen = seen;
    new MutationObserver(() => {
      const up = [...document.querySelectorAll('.toast')].map((t) => t.textContent!);
      for (const s of seen) if (s.gone === undefined && !up.includes(s.text)) s.gone = performance.now();
      for (const text of up) if (!seen.some((s) => s.text === text && s.gone === undefined)) seen.push({ text, at: performance.now() });
    }).observe(document, { childList: true, subtree: true });
  });
  await signIn(page);
  await page.goto('/#/dispatcher/waiting');
  await expect(page.getByTestId('project-tab-wingman')).toBeVisible();
  const asks = cases.filter(({ w, session }) => session && w.needsYou);
  await expect(page.getByTestId(`wait-${asks[0].w.id}`)).toBeVisible();
  const other = work.find((w) => w.id === asks[1].w.id)!;
  return { id: asks[0].w.id, other: other.id, live: (title: string) => socket!.send(JSON.stringify({ type: 'work', item: { ...other, title } })) };
}

/** Answers a request's card in words: the toast is up. */
async function answer(page: Page, id: string) {
  const card = page.getByTestId(`wait-${id}`);
  // A card of several questions takes each in turn ("Next").
  await expect(async () => {
    if (await note(page).count()) return;
    await card.locator('.qc-free-text').fill('Go ahead');
    await card.getByTestId('qc-send').click();
    await expect(note(page)).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

/** The toast lies over no bar or message box, and a click goes through it to what it does lie over. */
async function clear(page: Page) {
  const met = await page.evaluate(() => {
    const box = (e: Element) => e.getBoundingClientRect();
    const t = box(document.querySelector('.toast')!);
    const bars = [...document.querySelectorAll('.project-tabs, .sidebar, .orch-head, .sb-head, .page-head, .ph, .tab-row, .composer')];
    const over = bars.filter((b) => box(b).width && t.left < box(b).right && box(b).left < t.right && t.top < box(b).bottom && box(b).top < t.bottom);
    const hit = document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2)?.closest('.toasts');
    return [...over.map((b) => b.className), ...(hit ? ['it takes the click'] : [])];
  });
  expect(met, 'what the toast is in the way of').toEqual([]);
}

const gone = (page: Page) => page.evaluate((words) => (window as unknown as { seen: { text: string; at: number; gone?: number }[] }).seen.filter((s) => s.text.startsWith(words)), NOTE);

test('w11644: a confirmation is gone after 3 seconds with live updates arriving all the while', async ({ page }) => {
  const { id, other, live } = await open(page);
  await answer(page, id);
  let n = 0;
  const feed = setInterval(() => live(`Live update ${++n}`), 100);
  try {
    await expect(note(page)).toHaveCount(0, { timeout: 6_000 });
  } finally {
    clearInterval(feed);
  }
  expect(n, 'live updates sent while it was up').toBeGreaterThan(10);
  await expect(page.getByTestId(`wait-${other}`), 'and drawn').toContainText(`Live update ${n}`);
  const [toast, ...more] = await gone(page);
  expect(more, 'shown once').toEqual([]);
  const up = toast.gone! - toast.at;
  expect(up).toBeGreaterThan(2_800);
  expect(up, 'gone after 3 s, with a loaded runner’s slack').toBeLessThan(4_500);
});

test('w11644: a confirmation is gone after another project’s tab and back', async ({ page }) => {
  const { id } = await open(page);
  await answer(page, id);
  await page.getByTestId('project-tab-wingman').click();
  await expect(page.getByTestId('project-down')).toBeVisible();
  // The page's own page, not the project's: it is still there to read, and goes on time.
  await expect(note(page)).toHaveCount(0, { timeout: 6_000 });
  await page.getByTestId('project-tab-final-factory').click();
  await expect(page.getByTestId('waiting-tab')).toBeVisible();
  await expect(page.locator('.toast')).toHaveCount(0);
});

test('w11644: the menus are clear and work while a confirmation is up', async ({ page }) => {
  // Its 3 s, which the tests above measure, is too short for all of this on a busy runner: held up for a minute here.
  await page.addInitScript(() => {
    const real = window.setTimeout;
    window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => real(fn, ms === 3_000 ? 60_000 : ms, ...args)) as typeof setTimeout;
  });
  const { id } = await open(page);
  await answer(page, id);
  await note(page).evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)));
  await still(page, 'toast-up');
  await clear(page);
  if (isMobile(page)) {
    const [t, tabs] = [(await note(page).boundingBox())!, (await page.locator('.tab-row:visible').boundingBox())!];
    expect(t.y - (tabs.y + tabs.height), 'just under the page’s last bar').toBeLessThan(24);
    // The page's own back arrow, then the menu of the page it leads to.
    await page.locator('.sb-head:visible').getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('.orch-head .drawer-btn:visible')).toBeVisible();
    await expect(() => clear(page)).toPass({ timeout: 1_000 });
    await page.locator('.orch-head .drawer-btn:visible').click();
    await expect(page.locator('.shell.drawer-open')).toBeVisible();
    await page.locator('.sidebar-wrap').evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)));
    await still(page, 'toast-up-menu-open');
  }
  await page.locator('.sidebar').getByText('Overview', { exact: true }).click();
  await expect(page).not.toHaveURL(/dispatcher\/waiting/);
  await expect(note(page), 'the menu was used while it was up').toBeVisible();
  await expect(() => clear(page)).toPass({ timeout: 1_000 });
  await still(page, 'toast-up-menu-used');
});

test('w11644: an error stays until it is dismissed, clear of the message box, and the same one is not stacked', async ({ page }) => {
  await open(page);
  await page.route(/\/api\/sessions\/[^/]+\/message/, (route) => route.fulfill({ status: 503, json: { error: 'the orchestrator is starting' } }));
  await page.goto('/#/');
  const composer = page.locator('.orch .composer:visible');
  const error = page.locator('.toast-error');
  for (let i = 0; i < 2; i++) {
    await composer.locator('.composer-input').fill('ship it');
    await composer.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(error).toContainText('the orchestrator is starting');
    await expect(composer.locator('.composer-input')).toHaveText('ship it');
  }
  await expect(error).toHaveCount(1);
  await page.waitForTimeout(3_500);
  await expect(error).toBeVisible();
  await still(page, 'error-stays');
  const e = (await error.boundingBox())!;
  const c = (await composer.boundingBox())!;
  expect(e.x < c.x + c.width && c.x < e.x + e.width && e.y < c.y + c.height && c.y < e.y + e.height, JSON.stringify({ e, c })).toBe(false);
  await error.getByRole('button', { name: 'Dismiss' }).click();
  await expect(error).toHaveCount(0);
});

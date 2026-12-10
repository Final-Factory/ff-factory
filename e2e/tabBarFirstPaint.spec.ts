import type { Page, Route } from '@playwright/test';
import { expect, openSidebar, signIn, test } from './fixtures.ts';

// Logins of e2e/server.ts (importing it would start a server).
const JUGGLER = 'juggler';
const JUGGLER_PASSWORD = 'e2e-password-357';
const TESTER = 'tester';
const TESTER_PASSWORD = 'e2e-password-123';
/** shared/tabsCopy.ts TABS_COPY_KEY. */
const KEY = 'ffsb.tabs';

// The tests hold the hub's answer back (page.route): the service worker would answer in its place.
test.use({ serviceWorkers: 'block' });

/**
 * A login of the test's own, for the test that signs out: that would end the session other tests share (fixtures
 * signIn). The server hashes two passwords at a time and answers the rest "Busy", so the others here share theirs.
 */
async function logIn(page: Page, username: string, password: string) {
  await expect(async () => {
    const r = await page.request.post('/api/login', { data: { username, password } });
    expect(r.ok(), await r.text()).toBeTruthy();
  }).toPass({ intervals: [100, 200, 400, 800], timeout: 30_000 });
}

/**
 * Hold every answer to the tab bar's question until `release()`; `asked()` counts the questions held so far, and
 * `answer(body)` lands `body` as the answer to the oldest one, as an answer that was already on its way would.
 */
async function holdTabs(page: Page) {
  const held: Route[] = [];
  let asked = 0;
  let open = false;
  await page.route('**/api/projects', async (route) => {
    if (open) return route.continue();
    asked++;
    held.push(route);
  });
  return {
    asked: () => asked,
    answer: async (body: string) => {
      const landed = page.waitForResponse((r) => r.url().endsWith('/api/projects'));
      await held.shift()!.fulfill({ status: 200, contentType: 'application/json', body });
      await landed;
      // The page has read it once two frames have passed.
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null)))));
    },
    release: async () => {
      open = true;
      for (const r of held.splice(0)) await r.continue().catch(() => {});
    },
  };
}

/** In the page: whether the bar was there the moment the project's page first was, and where that page stood then. */
async function watchFirstPaint(page: Page) {
  await page.addInitScript(() => {
    const seen: { shell: boolean; bar: boolean | null; top: number | null } = { shell: false, bar: null, top: null };
    (window as unknown as { __firstPaint: typeof seen }).__firstPaint = seen;
    new MutationObserver(() => {
      if (seen.shell) return;
      const shell = document.querySelector('.shell');
      if (!shell) return;
      seen.shell = true;
      seen.bar = !!document.querySelector('[data-testid="project-tabs"]');
      seen.top = shell.getBoundingClientRect().top;
    }).observe(document, { childList: true, subtree: true });
  });
}

const firstPaint = (page: Page) =>
  page.evaluate(() => ({
    ...(window as unknown as { __firstPaint: { shell: boolean; bar: boolean | null; top: number | null } }).__firstPaint,
    topNow: document.querySelector('.shell')?.getBoundingClientRect().top ?? null,
  }));

const storedTabs = (page: Page) => page.evaluate((k) => localStorage.getItem(k), KEY);

/**
 * w8938: the bar used to be asked for after the page was drawn, so on every load it arrived a round trip later and
 * pushed the page down by its own height. The browser now keeps the last answer and the page draws the bar with its
 * first paint; the answer that follows corrects it.
 */
test('a reload draws the project tab bar with the page, and the page does not move when the answer lands (w8938)', async ({ page }) => {
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await watchFirstPaint(page);
  await page.goto('/');
  await expect(page.getByTestId('project-tab-wingman')).toBeVisible();
  // The copy is the hub's answer, kept under the login the hub says it answered.
  expect((await (await page.request.get('/api/projects')).json()).user).toBe(JUGGLER);
  await expect.poll(() => storedTabs(page)).toContain('"wingman"');
  expect(JSON.parse((await storedTabs(page))!)).toMatchObject({ v: 1, user: JUGGLER, admin: false });

  const tabs = await holdTabs(page);
  await page.reload();
  await expect(page.locator('.shell')).toBeVisible();
  // The bar is there while the hub has not answered yet: it is the copy's.
  await expect(page.getByTestId('project-tab-final-factory')).toBeVisible();
  await expect(page.getByTestId('project-tab-wingman')).toBeVisible();
  await expect(page.getByTestId('project-tab-all')).toBeVisible();
  await expect.poll(() => tabs.asked()).toBeGreaterThan(0);
  const before = await firstPaint(page);
  expect(before.bar, 'the bar was there when the page first was').toBe(true);

  await tabs.release();
  await expect.poll(() => storedTabs(page)).toContain('"wingman"');
  const after = await firstPaint(page);
  expect(after.topNow, 'the page stays where it was first drawn').toBe(before.top);
  await expect(page.getByTestId('project-tab-wingman')).toBeVisible();
});

test('a reload on All projects comes back to All projects at once, not to a project first (w8938)', async ({ page }) => {
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  await expect(page.getByTestId('master-view')).toBeVisible();
  await expect.poll(() => storedTabs(page)).toContain('"wingman"');

  const tabs = await holdTabs(page);
  await page.reload();
  // Before the hub's answer the page knew of no other project, so it showed Final Factory's until the bar arrived.
  await expect(page.getByTestId('master-view')).toBeVisible();
  await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
  // All of that before the hub answered: its answer is held from the first question on.
  await expect.poll(() => tabs.asked()).toBeGreaterThan(0);
  await tabs.release();
  await expect(page.getByTestId('master-view')).toBeVisible();
});

test("signing out removes the saved bar, and the next person's page never draws it (w8938)", async ({ page }) => {
  await logIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await expect(page.getByTestId('project-tab-wingman')).toBeVisible();
  await expect.poll(() => storedTabs(page)).toContain('"wingman"');
  const jugglers = await (await page.request.get('/api/projects')).text();

  // The page asks again when it comes back to the front, and that answer is still on its way when juggler signs out.
  const tabs = await holdTabs(page);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => tabs.asked()).toBe(1);

  const sidebar = await openSidebar(page);
  await sidebar.getByRole('button', { name: 'Settings' }).click();
  await page.locator('.modal').getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('input[name="username"]')).toBeVisible();
  expect(await storedTabs(page)).toBeNull();
  await expect(page.getByTestId('project-tabs')).toHaveCount(0);

  // Tester holds Final Factory only. While the hub has not answered, the page has no bar at all, not the last person's.
  await page.locator('input[name="username"]').fill(TESTER);
  await page.locator('input[name="password"]').fill(TESTER_PASSWORD);
  await page.locator('input[name="password"]').press('Enter');
  await expect(page.locator('.shell')).toBeVisible();
  // Asked beside the page's state at the login, not after it.
  await expect.poll(() => tabs.asked()).toBe(2);
  await expect(page.getByTestId('project-tabs')).toHaveCount(0);
  // Juggler's late answer lands on tester's page: it is dropped, neither drawn nor kept.
  await tabs.answer(jugglers);
  await expect(page.getByTestId('project-tabs')).toHaveCount(0);
  expect(await storedTabs(page)).toBeNull();
  await tabs.release();
  await expect(page.getByTestId('project-tab-final-factory')).toBeVisible();
  await expect(page.getByTestId('project-tab-wingman')).toHaveCount(0);
  await expect.poll(async () => JSON.parse((await storedTabs(page)) ?? '{}').user).toBe(TESTER);
});

test('a session the server no longer knows takes its saved bar with it (w8938)', async ({ page }) => {
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await expect(page.getByTestId('project-tab-wingman')).toBeVisible();
  await expect.poll(() => storedTabs(page)).toContain('"wingman"');

  await page.context().clearCookies();
  await page.reload();
  await expect(page.locator('input[name="username"]')).toBeVisible();
  await expect.poll(() => storedTabs(page)).toBeNull();
  await expect(page.getByTestId('project-tabs')).toHaveCount(0);
});

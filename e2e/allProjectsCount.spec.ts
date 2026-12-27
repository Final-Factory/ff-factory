import type { Page } from '@playwright/test';
import { appState, expect, isMobile, sendToChat, test, uniq, useTool } from './fixtures.ts';
import { replyText } from '../shared/replies.ts';

// The tests answer the hub's tab bar themselves (page.route): the service worker would answer in its place.
test.use({ serviceWorkers: 'block' });

/** A portal-only hub's answers to the tab bar: Final Factory is a cell, and the portal's own cards are counted apart. */
async function portalOnly(page: Page, hub: { mark: string; ff: number; portal: number }) {
  await page.route('**/api/projects/waiting', (route) => route.fulfill({ json: { mark: hub.mark } }));
  await page.route('**/api/projects', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { projects: { id: string }[] };
    const projects = body.projects.map((t) => ({ ...t, down: undefined, waiting: t.id === 'final-factory' ? hub.ff : 0 }));
    await route.fulfill({ response: res, json: { ...body, projects, current: 'portal', portal: true, portalWaiting: hub.portal, mark: hub.mark } });
  });
}

const badge = (page: Page) => page.getByTestId('project-tab-all-badge');
/** The portal's own part of the All projects number, from its hover text. */
async function portalPart(page: Page) {
  if (!(await badge(page).count())) return 0;
  return Number(/All projects chat (\d+)/.exec((await badge(page).getAttribute('title')) ?? '')?.[1] ?? 0);
}

test('w11643: a page left open drops a card answered in another project within seconds, with no reload', async ({ authed: page }) => {
  const hub = { mark: 'm1', ff: 7, portal: 0 };
  await portalOnly(page, hub);
  await page.goto('/#/');
  await expect(page.getByTestId('project-tab-waiting-final-factory')).toHaveText('7');
  await expect(badge(page)).toHaveAttribute('title', /Final Factory 7/);
  await page.evaluate(() => ((window as unknown as { __kept: boolean }).__kept = true));

  Object.assign(hub, { mark: 'm2', ff: 0 });
  await expect(page.getByTestId('project-tab-waiting-final-factory')).toHaveCount(0, { timeout: 12_000 });
  await expect(page.locator('[data-testid="project-tab-all-badge"][title*="Final Factory"]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __kept?: boolean }).__kept), 'the same page').toBe(true);
});

test("w11643: a direct reply to the portal's own card leaves the All projects number at once, whatever the hub said last", async ({ authed: page }) => {
  test.skip(isMobile(page), 'the waiting panel stands beside the chat on a wide screen');
  // The hub's number is stale on purpose: the page's own list is what counts.
  await portalOnly(page, { mark: 'm1', ff: 0, portal: 99 });
  const me = await appState(page.request);
  const question = `May I update the portal ${uniq('up')} once its fixes passed?`;
  await page.goto('/#/');
  await useTool(page.request, me.orchestratorId!, 'ask_person', {
    question,
    about: 'Three fixes wait in testing, and the portal has to restart to run them',
    options: [
      { label: 'Yes, update it', description: 'It restarts once.', recommended: true },
      { label: 'No, wait', description: 'Nothing happens until you say.' },
    ],
    after: 'The portal restarts and runs the fixes.',
  });
  // Open or folded: the panel opens one card at a time, and another test's card on this login may be the open one.
  const card = page.getByTestId('waiting-panel').locator('.wp-open, .wp-row').filter({ hasText: question });
  await expect(card).toHaveCount(1);
  // Other tests ask this login too, so the two numbers are compared with each other, never with a fixed one.
  const agree = async () => (await portalPart(page)) - Number((await page.getByTestId('waiting-panel-count').textContent()) || 0);
  await expect.poll(agree).toBe(0);
  expect(await portalPart(page)).toBeGreaterThan(0);

  const asked = (await appState(page.request)).sessions.find((s) => s.id === me.orchestratorId)!.openAsks!.find((a) => a.ask.question === question)!;
  await sendToChat(page.request, me.orchestratorId!, replyText('Go ahead, but only after the tests pass', { seq: asked.seq, from: 'your orchestrator', at: asked.at, excerpt: question }));
  await expect(card).toHaveCount(0, { timeout: 5000 });
  await expect.poll(agree, { timeout: 2000 }).toBe(0);
});

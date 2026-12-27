import type { Locator, Page } from '@playwright/test';
import type { AppState, SessionInfo } from '../shared/types.ts';
import { appState, expect, go, isMobile, settle, signIn, test, uniq, useTool } from './fixtures.ts';

/**
 * The Dispatcher pane's tab row and title (w6907), and what its tabs show when they hold nothing (w8938). The row
 * (Requests, Waiting on input, Intake, Reports, Spend, CI, Conversation) shows all seven beside the chat on a 1440 px desktop: a
 * row that narrow sets its tabs closer and reads "Waiting on input" as "Waiting" (w8938: before, the last tab was cut
 * there). Where the row is still wider than its pane (a phone) it scrolls, fades at the edge that has more and shows an
 * arrow there, so no tab is cut off unseen, and the selected tab stands clear of the fades. The pane's title is drawn
 * like the Orchestrator's beside it. With DISPATCHER_STILLS=<folder> the first test also saves the stills the review
 * looks at.
 */

// The Spend report and the state are patched in the page below: in WebKit a page's requests go through the service worker
// (web/public/sw.js, Web Push), where page.route never sees them. No test here needs it.
test.use({ serviceWorkers: 'block' });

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

test('the Dispatcher tab row shows all seven tabs beside the chat and shows that it scrolls where it must, and its title matches the other pane titles (w6907, w8938, w10240)', async ({ authed: page }) => {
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

  // The line under the title: whole on a desktop; on a phone its short form on one line (w8938: the long one took two of
  // the few lines above the list there).
  const purpose = panel.locator('.sb-head-purpose');
  await expect(purpose).toHaveText(isMobile(page) ? 'Everyone’s requests and who is on them.' : 'Everyone’s requests for work, what was decided, and who is on them.', { useInnerText: true });
  if (isMobile(page)) {
    const lines = await purpose.evaluate((el) => {
      const all = document.createRange();
      all.selectNodeContents(el);
      return new Set(Array.from(all.getClientRects(), (r) => Math.round(r.top))).size;
    });
    expect(lines).toBe(1);
  }

  // Every tab whole in the row (its end padding may still scroll: that hides nothing).
  const fits = () => tabs.evaluate((el) => el.lastElementChild!.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1);
  const more = panel.getByRole('button', { name: 'More tabs' });
  const earlier = panel.getByRole('button', { name: 'Earlier tabs' });
  if (!isMobile(page)) {
    // w8938: beside the chat on a 1440 px desktop the row is about 556 px, and every label shows whole with nothing to
    // scroll. The labels by themselves first: the counts beside them are the shared server's and vary.
    const noCounts = await page.addStyleTag({ content: '.dispatcher-panel .tab-row .tab > :is(.dim, .tone-amber) { display: none; }' });
    const cut = () =>
      tabs.evaluate((el) => {
        const row = el.getBoundingClientRect();
        return Array.from(el.children)
          .filter((t) => t.getBoundingClientRect().left < row.left - 1 || t.getBoundingClientRect().right > row.right + 1)
          .map((t) => t.textContent);
      });
    await expect(tabs.getByRole('tab')).toHaveCount(7);
    await expect.poll(cut).toEqual([]);
    await expect(more).toHaveCount(0);
    await expect(earlier).toHaveCount(0);
    await expect(tabs).not.toHaveClass(/more-/);
    // "Waiting on input" reads "Waiting" in a row that narrow: the label's tail is out of sight, and still in the tab's
    // name (a screen reader's) and in its tooltip.
    const waiting = panel.getByTestId('tab-waiting');
    const tail = async () => (await waiting.locator('.tab-tail').boundingBox())?.width ?? 0;
    await expect.poll(tail).toBeLessThanOrEqual(1);
    await expect(waiting).toHaveAccessibleName(/^Waiting on input/);
    await expect(waiting).toHaveAttribute('title', 'Waiting on input');
    // A wide row (the pane beside the chat on a 1920 px desktop) is drawn as it was, with the whole label.
    await page.setViewportSize({ width: 1920, height: 900 });
    await expect.poll(tail).toBeGreaterThan(20);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(tail).toBeLessThanOrEqual(1);
    await noCounts.evaluate((el) => (el as Element).remove());
    if (await fits()) {
      // With this server's counts too: no arrow, no fade. (A busy portal's counts in CI's wider fonts may still run the
      // row over: then it scrolls, as below.)
      await expect(more).toHaveCount(0);
      await expect(tabs).not.toHaveClass(/more-/);
    }
    // The rest is about a row wider than its pane: the pane at a phone's width, which the layout's own columns never
    // give it on a desktop.
    await page.addStyleTag({ content: '.main-split { grid-template-columns: minmax(0, 1fr) 380px !important; }' });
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
  await expect(earlier).toBeVisible();
  // The selected tab (Requests) is scrolled out at the start: that arrow carries its accent mark.
  await expect(earlier).toHaveClass(/picked/);
  await expect(more).toHaveCount(0);
  // The tab that slid under the still pointer is not lit like the selected one (w6907's critic: "Conversation" turned
  // near-white after the arrow's click while Requests was off screen).
  const colour = (name: RegExp) => panel.getByRole('tab', { name }).evaluate((el) => getComputedStyle(el).color);
  await expect.poll(async () => (await colour(/^Conversation/)) === (await colour(/^Spend/))).toBe(true);
  await settle(page);
  await stills(page, 'scrolled');
  // The arrow at the start pages back to the first tab.
  for (let i = 0; i < 4 && (await earlier.count()); i++) {
    const before = await tabs.evaluate((el) => el.scrollLeft);
    await earlier.click();
    await expect.poll(() => tabs.evaluate((el) => el.scrollLeft)).toBeLessThan(before);
    await page.waitForTimeout(400);
  }
  await expect(earlier).toHaveCount(0);
  await expect(more).toBeVisible();

  // A tab chosen by its address stands clear of the fades (w8938: on a phone Spend's was "in view" and half under the
  // end's), or at the row's own start or end, which have none.
  const selected = () =>
    tabs.evaluate((el) => {
      const tab = el.querySelector('[aria-selected="true"]');
      if (!tab) return 'no tab is selected';
      const row = el.getBoundingClientRect();
      const b = tab.getBoundingClientRect();
      const fade = 128; // styles.css .tab-row
      if (b.left < row.left - 1 || b.right > row.right + 1) return `${tab.textContent}: cut by the row's edge`;
      if (el.classList.contains('more-start') && b.left < row.left + fade - 1) return `${tab.textContent}: under the start's fade`;
      if (el.classList.contains('more-end') && b.right > row.right - fade + 1) return `${tab.textContent}: under the end's fade`;
      return 'clear';
    });
  for (const [address, name] of [['spend', /^Spend/], ['reports', /^Reports/]] as const) {
    await go(page, `#/dispatcher/${address}`);
    await expect(panel.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
    await expect.poll(selected).toBe('clear');
  }
  await stills(page, 'selected');
  await go(page, '#/dispatcher/conversation');
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect.poll(inView).toBe(true);
  await expect.poll(selected).toBe('clear');
});

test('the Spend tab says so in one line where a section has nothing to show, and a bar keeps its width (w8938)', async ({ authed: page }) => {
  // The shared server's spend varies with the tests run before this one: the report is the server's own with these lists
  // emptied, then (for another period) with one row in each.
  let rows = false;
  let single = false;
  const tok = { in: 10, out: 20, cr: 30, cw: 40, usd: 1.5 };
  await page.route('**/api/spend/report*', async (route) => {
    const res = await route.fetch();
    const reply = await res.json();
    Object.assign(reply.report, {
      models: single ? { 'claude-opus-5-5': tok } : rows ? { 'claude-opus-5-5': tok, 'claude-sonnet-5-5': { ...tok, usd: 0.5 } } : {},
      ...(single ? { total: tok } : {}),
      top: rows ? [{ id: 'w1', title: 'A request that spent', kind: 'fix', usd: 1.5, tokens: tok, coordination: { usd: 0, tokens: tok, by: [] }, estimatedUsd: 0, sessions: 1, closed: false, cats: [] }] : [],
      kinds: rows ? [{ kind: 'fix', usd: 1.5, requests: 1, avg: 1.5, coordination: 0 }] : [],
      where: [],
      byRole: [],
      plans: [],
      byPerson: [],
      byProject: [],
      gemini: undefined,
    });
    await route.fulfill({ response: res, json: reply });
  });
  await go(page, '#/dispatcher/spend');
  const tab = page.getByTestId('spend-tab');
  // What stands right under a section's heading.
  const under = (heading: string) => tab.locator('h3', { hasText: heading }).locator('xpath=following-sibling::*[1]');
  await expect(under('By model')).toHaveText('No spend in this window yet.');
  await expect(under('Top requests')).toHaveText('No request has spent anything in this window yet.');
  await expect(under('By kind of work')).toHaveText('No requests to sort by kind in this window yet.');
  await expect(under('Where the money goes')).toContainText('No context readings in this window yet');
  // Each of them a line of the same kind, and no table that is a header with no rows.
  for (const heading of ['By model', 'Top requests', 'By kind of work', 'Where the money goes']) await expect(under(heading)).toHaveClass(/spend-none/);
  await expect(tab.locator('table')).toHaveCount(0);
  // The period is one of the app's selects (its border and its drawn arrow), not the browser's own.
  const period = tab.getByTestId('spend-days');
  await expect(period).toHaveClass(/\binput\b/);
  expect(await period.evaluate((el) => getComputedStyle(el).appearance)).toBe('none');

  // With something to show, each section shows it.
  rows = true;
  await period.selectOption('30');
  await expect(tab.locator('table.spend-table')).toContainText('A request that spent');
  await expect(under('By model')).toHaveClass(/spend-bars/);
  await expect(under('By kind of work')).toContainText('fix');
  await expect(tab.locator('.spend-none')).toHaveCount(1); // the context readings' line: still none
  // A bar keeps its width beside a long note: in the pane beside the chat it had shrunk to nothing.
  const bar = await under('By model').locator('.spend-bar').first().boundingBox();
  expect(bar!.width).toBeGreaterThanOrEqual(59);

  // w8984: one model that is all of the spend is one line that says so, not a full bar that reads like the next one.
  single = true;
  await period.selectOption('7');
  await expect(under('By model')).toHaveClass(/spend-all/);
  await expect(under('By model')).toContainText('All of it: Opus 5.5');
  await expect(under('By model').locator('.spend-bar')).toHaveCount(0);
});

test.describe('with nothing waiting on anyone', () => {
  test.afterEach(async ({ page }) => {
    // The page keeps asking for its state: take the patch down before the test ends (as the authed fixture does).
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('the Waiting on input tab shows one centred state, as the Waiting on you panel does (w8938)', async ({ page }) => {
    // The shared server holds other tests' requests, prompts and questions: this page sees its state without them, and
    // none that another test files meanwhile.
    const calm = (s: SessionInfo): SessionInfo => ({ ...s, pendingPermissions: [], openAsks: [] });
    const quiet = (s: AppState): AppState => ({ ...s, work: [], delegations: [], sessions: s.sessions.map(calm) });
    await page.route('**/api/state', async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: quiet(await res.json()) });
    });
    await page.routeWebSocket(/\/ws/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => server.send(m));
      server.onMessage((m) => {
        let out: typeof m | undefined = m;
        try {
          const ev = JSON.parse(String(m));
          if (ev.type === 'state') out = JSON.stringify({ ...ev, state: quiet(ev.state) });
          else if (ev.type === 'session') out = JSON.stringify({ ...ev, session: calm(ev.session) });
          else if (ev.type === 'work' || ev.type === 'delegation') out = undefined;
        } catch {
          // Not JSON: passed on as it came.
        }
        if (out !== undefined) ws.send(out);
      });
    });
    await signIn(page);
    await page.goto('/#/dispatcher/waiting');
    const tab = page.getByTestId('waiting-tab');
    const title = tab.getByTestId('waiting-summary');
    await expect(title).toBeVisible();
    const shots = process.env.WAITING_SHOTS; // stills for a design review (w8983)
    if (shots) await page.screenshot({ path: `${shots}/empty-tab-${isMobile(page) ? 'phone' : 'desktop'}.png` });
    await expect(title).toHaveText('Nothing waits on you');
    await expect(tab).toHaveClass(/wp-empty/);
    await expect(tab.locator('.wp-empty-icon')).toBeVisible();
    await expect(tab.locator('p')).toHaveText(['Questions, approvals and permission prompts land here the moment an agent asks.']);
    // One state: no summary line over a heading with a zero and a second "nothing" line.
    await expect(tab.locator('h3')).toHaveCount(0);
    // In the middle of the tab, across and down.
    const box = (await tab.boundingBox())!;
    const at = (await title.boundingBox())!;
    expect(Math.abs(at.x + at.width / 2 - (box.x + box.width / 2))).toBeLessThanOrEqual(2);
    const down = (at.y + at.height / 2 - box.y) / box.height;
    expect(down).toBeGreaterThan(0.3);
    expect(down).toBeLessThan(0.7);
    // w8983 item 8: the Waiting on you panel says the same words under the same green check.
    const mark = async (el: Locator) => el.locator('.wp-empty-icon').evaluate((e) => [getComputedStyle(e).backgroundColor, getComputedStyle(e).color, e.querySelector('svg') !== null]);
    const tabMark = await mark(tab);
    const tabNote = await tab.locator('p').allTextContents();
    await page.goto('/#/waiting');
    const panel = page.getByTestId('wp-empty');
    await expect(panel).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/empty-panel-${isMobile(page) ? 'phone' : 'desktop'}.png` });
    await expect(panel.locator('strong')).toHaveText('Nothing waits on you');
    await expect(panel.locator('p')).toHaveText(tabNote);
    expect(await mark(panel)).toEqual(tabMark);
  });
});

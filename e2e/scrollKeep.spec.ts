import type { APIRequestContext, Locator, Page } from '@playwright/test';
import type { ServerEvent, TranscriptEvent } from '../shared/types.ts';
import { ALPHA, appState, asLogin, expect, go, openSandbox, sendMessage, sendToChat, startWorker, test, uniq } from './fixtures.ts';

/**
 * Leaving a page and coming back keeps the reader's place (w1100): at the bottom, a chat is still at the bottom, with what
 * came meanwhile; scrolled up, it is at the same message, with "New messages" for the newer ones. Lists keep theirs too.
 *
 * The chats are full of pictures, as real ones are: an image loads lazily, so a chat drawn again grows after it is drawn,
 * and the scroll handler once took that growth for the reader leaving the bottom (Transcript.tsx onScroll).
 */

const PIC_H = 260;
const pic = (n: number) =>
  `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="500" height="${PIC_H}"><rect width="500" height="${PIC_H}" fill="#${(((n + 3) * 40013) % 0xffffff).toString(16).padStart(6, '0')}"/></svg>`).toString('base64')}`;
const rowText = (i: number, tag: string) => `row ${i} ${tag} ![pic](${pic(i)})`;

const reply = (scope: Locator, tag: string, i: number) => scope.locator('.msg-assistant', { hasText: `row ${i} ${tag}` });
const gap = (sc: Locator) => sc.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
/** How far below the top of the chat a row starts. */
const topOf = (row: Locator) => row.evaluate((el) => Math.round(el.getBoundingClientRect().top - el.closest('.transcript-scroll')!.getBoundingClientRect().top));

/** At the bottom, and staying there while the pictures finish loading. */
async function expectAtBottom(sc: Locator) {
  await expect.poll(() => gap(sc), { timeout: 10_000 }).toBeLessThanOrEqual(2);
  await sc.page().waitForTimeout(1_200);
  expect(await gap(sc), 'late pictures pushed the end away').toBeLessThanOrEqual(2);
}

/** Scroll so `row` starts `where` px below the top of the chat. */
async function scrollRowTo(row: Locator, where: number) {
  await row.evaluate((el, where) => {
    const sc = el.closest('.transcript-scroll')!;
    sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - where;
  }, where);
  await row.page().waitForTimeout(600);
}

async function expectRowAt(row: Locator, where: number) {
  await expect.poll(() => topOf(row), { timeout: 10_000 }).toBeGreaterThanOrEqual(where - 3);
  await row.page().waitForTimeout(1_200);
  expect(Math.abs((await topOf(row)) - where), 'the row is not where it was left').toBeLessThanOrEqual(3);
}

/** One chat, three ways: pinned to the bottom, scrolled up, and with a message that arrives while away. */
async function keepsPlace(opts: {
  /** The chat's box (its panel or page). */
  scope: () => Locator;
  /** Leave the chat for another page, and come back to it. */
  leave: () => Promise<void>;
  back: () => Promise<void>;
  send: (text: string) => Promise<void>;
}) {
  const { scope, leave, back } = opts;
  const tag = uniq('keep');
  for (let i = 0; i < 9; i++) await opts.send(rowText(i, tag));
  await back();
  const sc = () => scope().locator('.transcript-scroll');
  await expect(reply(scope(), tag, 8)).toHaveCount(1);
  await expectAtBottom(sc());

  // At the bottom: still there after the trip, with the message that came while away in view.
  await leave();
  await opts.send(rowText(9, tag));
  await back();
  await expect(reply(scope(), tag, 9)).toHaveCount(1);
  await expectAtBottom(sc());
  await expect(reply(scope(), tag, 9)).toBeInViewport();
  await expect(scope().locator('.jump-pill')).toHaveCount(0);

  // Scrolled up: at the same message, with the way back down offered and "New messages" for the one that came.
  const row = () => reply(scope(), tag, 3);
  await scrollRowTo(row(), 40);
  const where = await topOf(row());
  await expect(scope().locator('.jump-pill')).toBeVisible();
  await leave();
  await opts.send(rowText(10, tag));
  await back();
  await expect(reply(scope(), tag, 10)).toHaveCount(1);
  await expectRowAt(row(), where);
  await expect(scope().locator('.jump-pill.has-new')).toContainText('New messages');
  expect(await gap(sc())).toBeGreaterThan(100);

  // And one more trip with nothing new: the same place.
  await leave();
  await back();
  await expect(reply(scope(), tag, 10)).toHaveCount(1);
  await expectRowAt(row(), where);
}

// Its own login's chat (e2e/server.ts, "scroller"): the owner's orchestrator chat takes other files' messages while this
// runs, and one landing after row 9 (a question card from sideways.spec.ts) moved the view off it, and a chat that ends on
// an answer and its card when it loads opens on the answer (w1632), not at the bottom (w1745: WebKit, PR #518 and #520).
const asScroller = asLogin('scroller', 'e2e-password-135');

asScroller('the orchestrator chat keeps its place across a visit to the Dispatcher', async ({ solo: page }) => {
  const me = await appState(page.request);
  await go(page, '#/');
  await keepsPlace({
    scope: () => page.locator('.orch').first(),
    leave: async () => {
      await go(page, '#/dispatcher/conversation');
      await expect(page.locator('.dispatcher-panel')).toBeVisible();
    },
    back: async () => {
      await go(page, '#/');
      await expect(page.locator('.dispatcher-panel')).toHaveCount(0);
      await expect(page.locator('.orch .composer')).toBeVisible();
    },
    send: (text) => sendMessage(page.request, me.orchestratorId, text),
  });
});

test('a worker chat in a sandbox panel keeps its place across a visit to the Overview', async ({ authed: page }) => {
  const tag = uniq('wk');
  const s = await startWorker(page.request, `first ${tag}`, { title: `Keep ${tag}` });
  await openSandbox(page, ALPHA, s.id);
  await keepsPlace({
    scope: () => page.locator('.sb-panel'),
    leave: async () => {
      await go(page, '#/overview');
      await expect(page.getByTestId('overview')).toBeVisible();
    },
    back: async () => {
      await openSandbox(page, ALPHA, s.id);
    },
    send: (text) => sendMessage(page.request, s.id, text),
  });
});

test('a worker chat on its own full-width page keeps its place across the sandbox page', async ({ authed: page }) => {
  const tag = uniq('fw');
  const s = await startWorker(page.request, `first ${tag}`, { title: `Wide ${tag}` });
  await go(page, `#/session/${s.id}`);
  await keepsPlace({
    scope: () => page.locator('.session-view'),
    leave: async () => {
      await openSandbox(page, ALPHA, s.id);
    },
    back: async () => {
      await go(page, `#/session/${s.id}`);
      await expect(page.locator('.session-full')).toBeVisible();
    },
    send: (text) => sendMessage(page.request, s.id, text),
  });
});

test("the dispatcher's own conversation keeps its place across its other tabs", async ({ authed: page }) => {
  const me = await appState(page.request);
  await go(page, '#/dispatcher/conversation');
  const panel = page.locator('.dispatcher-panel');
  await keepsPlace({
    scope: () => panel,
    leave: async () => {
      await panel.getByRole('tab', { name: /Requests/ }).click();
      await expect(panel.locator('.transcript')).toHaveCount(0);
    },
    back: async () => {
      if (!(await panel.getByRole('tab', { name: 'Conversation', selected: true }).count())) await panel.getByRole('tab', { name: 'Conversation' }).click();
      await expect(panel.locator('.transcript')).toBeVisible();
    },
    send: (text) => sendToChat(page.request, me.dispatcherId!, text),
  });
});

/** Make a list long enough to scroll: a rule in the page's head survives the list being drawn again. */
async function tall(page: Page, selector: string) {
  await page.addStyleTag({ content: `${selector}::after { content: ''; display: block; flex: none; grid-column: 1 / -1; height: 3000px; }` });
}

async function scrolled(list: Locator, to: number) {
  await list.evaluate((el, to) => el.scrollTo({ top: to }), to);
  await expect.poll(() => list.evaluate((el) => Math.round(el.scrollTop))).toBeGreaterThan(to - 5);
  await list.page().waitForTimeout(300);
  return list.evaluate((el) => Math.round(el.scrollTop));
}

test('the Overview board keeps its scroll position across another page', async ({ authed: page }) => {
  await go(page, '#/overview');
  await tall(page, '.board');
  const board = page.locator('.board');
  const at = await scrolled(board, 600);
  await go(page, '#/');
  await expect(page.locator('.board')).toHaveCount(0);
  await go(page, '#/overview');
  await expect.poll(() => board.evaluate((el) => Math.round(el.scrollTop))).toBe(at);
});

test('the Requests list keeps its scroll position across the Dispatcher conversation tab', async ({ authed: page }) => {
  const me = await appState(page.request);
  const tag = uniq('rq');
  const events = async () => (await (await page.request.get(`/api/sessions/${me.orchestratorId}/events?limit=500`)).json()) as TranscriptEvent[];
  const before = (await events()).at(-1)?.seq ?? 0;
  await sendMessage(page.request, me.orchestratorId, `#tool request_work ${JSON.stringify({ title: `Keep the list ${tag}`, brief: `Nothing ${tag}.` })}`);
  await expect.poll(async () => (await events()).some((e) => e.seq > before && e.kind === 'assistant' && e.text.startsWith('Called request_work:')), { timeout: 15_000 }).toBe(true);
  // Other files file requests meanwhile, and each new row at the top moves the list by its 57 px (w11659): this page keeps
  // the ones it loads with.
  await page.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((raw) => {
      if ((JSON.parse(String(raw)) as ServerEvent).type !== 'work') ws.send(raw);
    });
    ws.onMessage((m) => server.send(m));
  });
  await page.reload();
  await go(page, '#/dispatcher');
  const panel = page.locator('.dispatcher-panel');
  await expect(panel.locator('.sa-scroll')).toBeVisible();
  await tall(page, '.dispatcher-panel .sa-scroll');
  const list = panel.locator('.sa-scroll');
  const at = await scrolled(list, 500);
  await panel.getByRole('tab', { name: 'Conversation' }).click();
  await expect(panel.locator('.sa-scroll')).toHaveCount(0);
  await panel.getByRole('tab', { name: /Requests/ }).click();
  await expect.poll(() => list.evaluate((el) => Math.round(el.scrollTop))).toBe(at);
});

// w11659: a request's cost comes after its row, and made the row 0.56 px taller: Chromium's scroll anchoring moved the list
// put back at 500 to 500.73, and the test above read 501 (CI, mobile-chrome, twice in a row).
test.describe('costs', () => {
  // The service worker answers /api/spend/summary before page.route sees it on WebKit.
  test.use({ serviceWorkers: 'block' });

  test('a cost that comes after its row leaves the row as tall as it was', async ({ authed: page }) => {
    const me = await appState(page.request);
    const title = `Cost comes late ${uniq('rq')}`;
    let costs!: () => void;
    const held = new Promise<void>((r) => (costs = r));
    await page.route('**/api/spend/summary', async (route) => {
      await held;
      const cost = { usd: 0.12, in: 0, out: 120, cr: 0, cw: 0, sessions: 1, estimatedUsd: 0, coordinationUsd: 0.07 };
      const { work } = await appState(page.request);
      await route.fulfill({ json: { requests: Object.fromEntries((work ?? []).map((w) => [w.id, cost])) } });
    });
    await sendMessage(page.request, me.orchestratorId, `#tool request_work ${JSON.stringify({ title, brief: `Nothing: ${title}.` })}`);
    await go(page, '#/dispatcher');
    const row = page.locator('.dispatcher-panel .work-row', { hasText: title });
    await expect(row).toBeVisible({ timeout: 15_000 });
    const height = () => row.evaluate((el) => el.getBoundingClientRect().height);
    await expect(row.locator('[data-testid^="cost-"]')).toHaveCount(0);
    const before = await height();
    costs();
    await expect(row.locator('[data-testid^="cost-"]')).toBeAttached();
    expect(await height()).toBe(before);
  });
});

// w1641: on WebKit (no scroll anchoring) a block above the view drawn smaller pulls scrollTop down to the new end, and a
// picture at the end that loads before that scroll event is handled makes the chat look scrolled up: it stopped following
// (CI, mobile-safari: 184 and 2963 px short of the end, after the seeded chat's broken mermaid diagram drew its error).
test('a block above drawn smaller while a picture at the end loads keeps the chat at the bottom', async ({ authed: page }) => {
  const me = await appState(page.request);
  const tag = uniq('shrink');
  for (let i = 0; i < 6; i++) await sendMessage(page.request, me.orchestratorId, `shrink ${i} ${tag} ` + 'words '.repeat(60));
  await go(page, '#/');
  const scope = page.locator('.orch').first();
  await expect(scope.locator('.msg-assistant', { hasText: `shrink 5 ${tag}` })).toHaveCount(1);
  const sc = scope.locator('.transcript-scroll');
  await expectAtBottom(sc);
  await sc.evaluate((el) => {
    const block = document.createElement('div');
    block.id = 'w1641-above';
    block.style.height = '80px';
    el.firstElementChild!.insertBefore(block, el.firstElementChild!.children[2]);
  });
  await expectAtBottom(sc);
  await sc.evaluate((el, h) => {
    document.getElementById('w1641-above')!.remove();
    // Reading scrollTop lays the chat out: the browser moves scrollTop to the new end now, its scroll event comes later.
    void el.scrollTop;
    const pic = document.createElement('div');
    pic.style.height = `${h}px`;
    el.firstElementChild!.appendChild(pic);
  }, PIC_H);
  await expectAtBottom(sc);
});

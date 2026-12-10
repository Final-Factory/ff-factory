import path from 'node:path';
import os from 'node:os';
import type { Page } from '@playwright/test';
import type { Locator } from '@playwright/test';
import { expect, isMobile, settle, signIn, test } from './fixtures.ts';
import type { AppState, ServerEvent, SessionInfo, WorkItem } from '../shared/types.ts';
import { waitingCases } from '../server/fixtures/waitingCards.ts';

/**
 * w8983: the cards under "Waiting on you", in the All projects view and in a project's own Waiting page, drawn alike: one
 * order of their parts, one border, one inset, a header that stays, one viewer for their pictures and one empty state.
 * Set WAITING_SHOTS to a folder to keep the stills (the ui-critic's before and after).
 */

const JUGGLER = 'juggler';
const JUGGLER_PASSWORD = 'e2e-password-357';
const TESTER = { userId: 'tester', displayName: 'tester' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function shot(page: Page, name: string, target?: { screenshot: (o: { path: string }) => Promise<unknown> }) {
  const dir = process.env.WAITING_SHOTS;
  if (!dir) return;
  await settle(page);
  const file = path.join(dir, `${name}-${isMobile(page) ? 'phone' : 'desktop'}.png`);
  await (target ?? page).screenshot({ path: file });
}

/** Four cards over two projects: a question with stills that holds a worker, an approval someone else gives, an orchestrator's own ask, and a plain question. */
function masterCards(t0: number) {
  const at = (min: number) => new Date(t0 + min * 60_000).toISOString();
  const dir = '/srv/fff/review/w112-landing-page';
  const asks = [
    {
      question: 'Which hero image should the landing page use?',
      options: [
        { label: 'The cockpit', description: 'Close and personal: the pilot’s view.', recommended: true },
        { label: 'The squadron', description: 'Five ships in formation over the planet.' },
        { label: 'The hangar', description: '' },
      ],
    },
  ];
  const wingman = [
    {
      kind: 'wait',
      key: 'w112',
      at: at(-30),
      holds: true,
      ask: 'answer',
      mine: true,
      on: ['you'],
      text: asks[0].question,
      w: {
        id: 'w112',
        title: 'The landing page for launch',
        status: 'open',
        priority: 2,
        brief: 'The launch page, with a hero image, the trailer and the Steam button.',
        requestedBy: [{ userId: JUGGLER, displayName: 'Juggler' }],
        needsYou: { key: 'k112', kind: 'declared', question: asks[0].question, asks, who: ['Juggler'], to: [JUGGLER], at: at(-30), worker: 'a41c77d2', previews: [`${dir}/hero-cockpit.png`, `${dir}/hero-squadron.png`, `${dir}/hero-hangar.png`], prs: [] },
      },
    },
    {
      kind: 'wait',
      key: 'w118',
      at: at(-60 * 26),
      holds: false,
      ask: 'approve',
      mine: false,
      on: ['Sam'],
      text: 'A dark mode for the launch page',
      w: { id: 'w118', title: 'A dark mode for the launch page', status: 'intake', priority: 3, brief: 'Players asked for a dark page.', requestedBy: [{ userId: 'sam', displayName: 'Sam' }] },
    },
  ];
  const ff = [
    {
      kind: 'ask',
      key: 'ask:ff-orch:41',
      at: at(-5),
      holds: false,
      sessionId: 'ff-orch',
      a: { seq: 41, at: at(-5), question: 'Should the nightly run on BEAST again?', ask: { question: 'Should the nightly run on BEAST again?', options: [{ label: 'Yes, from tonight', description: 'It runs at 02:00 as before.', recommended: true }, { label: 'Not yet', description: '' }] }, after: 'The orchestrator sets the nightly’s machine.' },
    },
  ];
  return { wingman, ff };
}

const top = async (l: Locator) => (await l.boundingBox())!.y;

/** w8983 item 1: the question, its pictures, the answers, your own answer, then what it is about and Details. */
async function expectOrder(card: Locator, parts: string[]) {
  // A clip comes a moment after its card (its project's state round), and one that cannot play leaves it again: read every
  // part's top in one go, until they settle.
  for (const id of parts) await expect(card.getByTestId(id).first()).toBeVisible();
  const tops = () => card.evaluate((el, ids) => ids.map((id) => el.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect().top ?? NaN), parts);
  await expect.poll(async () => { const ys = await tops(); return ys.every((y, k) => k === 0 || y > ys[k - 1]); }, { message: parts.join(' < ') }).toBe(true);
}

/** The card's corner and its answers' are one radius; its border one colour, whoever answers it. */
const look = (card: Locator) =>
  card.evaluate((el) => {
    const opt = el.querySelector('[data-testid="qc-option"]');
    const cs = getComputedStyle(el);
    return { radius: cs.borderTopRightRadius, border: cs.borderTopColor, opt: opt ? getComputedStyle(opt).borderTopRightRadius : '' };
  });

test.use({ serviceWorkers: 'block' });

test('w8983: the All projects Waiting list', async ({ page }) => {
  const t0 = Date.now();
  const cards = masterCards(t0);
  await page.route(/\/api\/for-me/, (route) => {
    const wg = new URL(route.request().url()).pathname.includes('/p/wingman/');
    return route.fulfill({ json: { project: wg ? 'wingman' : 'final-factory', orchestrator: { id: wg ? 'wg-orch' : 'ff-orch', status: 'idle' }, chat: [], cards: wg ? cards.wingman : cards.ff, recent: [] } });
  });
  await page.route(/\/api\/(image\?|uploads\/)/, (route) => route.fulfill({ contentType: 'image/png', body: PNG }));
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  const toWaiting = page.getByTestId('master-waiting-switch');
  if (await toWaiting.isVisible()) await toWaiting.click();
  const list = page.getByTestId('master-waiting');
  await expect(list.getByTestId('master-card-wingman-w112').getByTestId('qc-still')).toHaveCount(3);
  await expect(list.getByTestId('master-card-wingman-w118')).toBeVisible();
  // 1: one order of the parts.
  const w112 = list.getByTestId('master-card-wingman-w112-q');
  await expectOrder(w112, ['qc-question', 'qc-media', 'qc-option', 'qc-send', 'qc-context', 'qc-details']);
  // 2: the id says it is a request and links to it in its own project.
  const req = list.getByTestId('master-req-w112');
  await expect(req).toHaveText('w112');
  await expect(req).toHaveAttribute('href', '/p/wingman/#/dispatcher/w112');
  await expect(list.getByTestId('master-card-wingman-w112').locator('.master-req')).toHaveText('Request w112');
  // 2, 3: one corner inside and out; one border for a card of yours and one someone else answers.
  const w118 = list.getByTestId('master-card-wingman-w118-q');
  const [mine, theirs] = [await look(w112), await look(w118)];
  expect(mine.opt).toBe(mine.radius);
  expect(theirs.border).toBe(mine.border);
  // 3: the amber edge moves no text: a held card's question starts where the next card's does.
  const ff = list.getByTestId('master-card-final-factory-ask-ff-orch-41-q');
  expect(Math.round((await w112.getByTestId('qc-question').boundingBox())!.x)).toBe(Math.round((await ff.getByTestId('qc-question').boundingBox())!.x));
  // 3: the one mark a card does carry, the amber edge of one a worker waits on, says so on the card.
  await expect(w112.getByTestId('qc-holds')).toHaveText('A worker waits on this');
  await expect(w118.getByTestId('qc-holds')).toHaveCount(0);
  // 4: who answers it stands where the answer would, not under Details; the cards stand as far in as the chat's lines
  // beside them (24 px; 16 on a phone).
  await expectOrder(w118, ['qc-question', 'qc-option', 'qc-others', 'qc-context', 'qc-details']);
  const inset = (await w112.boundingBox())!.x - (await list.boundingBox())!.x;
  const chatInset = await page.locator('.master-transcript .transcript-inner').evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  expect(Math.round(inset)).toBe(chatInset);
  expect(chatInset).toBe(isMobile(page) ? 16 : 24);
  // 2: every corner on a card is the card's: its answers', its stills', its answer box's.
  const corners = await w112.evaluate((el) => ['.qc-thumb', '.qc-free'].map((q) => getComputedStyle(el.querySelector(q)!).borderTopRightRadius));
  expect(corners).toEqual([mine.radius, mine.radius]);
  // 4: a quote's last paragraph adds no gap of its own.
  expect(
    await page.evaluate(() => {
      const d = document.createElement('div');
      d.className = 'md';
      d.innerHTML = '<blockquote><p>a</p><p>b</p></blockquote>';
      document.body.append(d);
      const gap = getComputedStyle(d.querySelector('p:last-child')!).marginBottom;
      d.remove();
      return gap;
    }),
  ).toBe('0px');
  await shot(page, 'master-top');
  // 5: the title and its count stay in view while the cards scroll (a phone has them on the switch above the pane).
  if (!isMobile(page)) {
    await page.setViewportSize({ width: 1440, height: 500 });
    const head = list.locator('.master-head');
    const y0 = await top(head);
    await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
    expect(await top(head)).toBe(y0);
    await expect(head.getByTestId('master-count')).toHaveText('3');
    await shot(page, 'master-scrolled');
    await list.evaluate((el) => (el.scrollTop = 0));
  }
  if (!isMobile(page)) await page.setViewportSize({ width: 1440, height: 2000 });
  await shot(page, 'master-all', list);
});

/** waitingCases (server/fixtures/waitingCards.ts) as the tester's own, with the stills the e2e server seeds. */
function fixtureState(s: AppState, now: number): AppState {
  const port = new URL(test.info().project.use.baseURL!).port;
  const review = path.join(os.tmpdir(), `ffsb-e2e-${port}`, 'review').replace(/\\/g, '/');
  const swap = (t: string) => t.replace(/\/srv\/fff\/review\/w1797-braking\/brake-1\.5s\.mp4/g, `${review}/w000-clips/clip.webm`).replace(/\/srv\/fff\/review\/w1821-frames\/[\w.-]+\.png/g, `${review}/w000-clips/option-a-1280.png`);
  const cases = waitingCases(now);
  const work = cases.map(({ w }) => {
    const r = w.needsYou;
    return { ...w, requestedBy: TESTER, requesters: [TESTER], ...(r ? { needsYou: { ...r, who: ['tester'], to: ['tester'], question: swap(r.question), previews: r.previews.map(swap), ...(r.asks ? { asks: r.asks.map((a) => ({ question: swap(a.question), options: a.options })) } : {}) } } : {}) } as WorkItem;
  });
  const workers = cases.flatMap(({ w, session }) => {
    const r = w.needsYou;
    if (!session || !r) return [];
    return [{ id: session.id, kind: 'worker', title: `${w.id}: worker`, status: 'idle', createdAt: w.createdAt, lastActivityAt: r.at, requestedBy: TESTER, pendingPermissions: [], waitingOn: { who: 'tester', what: swap(r.question), at: r.at, ...(r.asks ? { asks: r.asks } : {}) } } as unknown as SessionInfo];
  });
  return { ...s, work, sessions: [...s.sessions, ...workers] };
}

test('w8983: a project’s own Waiting page', async ({ page }) => {
  const now = Date.now();
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((raw) => {
      const e = JSON.parse(String(raw)) as ServerEvent;
      if (e.type === 'state') return ws.send(JSON.stringify({ type: 'state', state: fixtureState(e.state, now) } satisfies ServerEvent));
      if (e.type === 'session' || e.type === 'session_removed' || e.type === 'work') return;
      ws.send(raw);
    });
    ws.onMessage((m) => server.send(m));
  });
  await signIn(page);
  await page.goto('/#/waiting');
  const panel = page.getByTestId('waiting-panel');
  await expect(panel.getByTestId('waiting-panel-count')).not.toHaveText('0');
  // Item 3 (the critic's round 2): amber down the left edge means "a worker waits", shut or open, and never only "open".
  const edges = (sel: string) =>
    panel.locator(sel).evaluateAll((els) => els.map((e) => [e.textContent!.includes('A worker waits'), getComputedStyle(e).borderLeftWidth]));
  await expect(panel.locator('[data-testid^="wp-row-"]').first()).toBeVisible();
  const rows = await edges('[data-testid^="wp-row-"]');
  expect(rows.some(([holds]) => holds)).toBe(true);
  for (const [holds, width] of rows) expect(width).toBe(holds ? '3px' : '1px');
  const row = panel.locator('[data-testid^="wp-row-"]').first();
  await row.click();
  const card = panel.locator('[data-testid^="wp-open-"] .qc');
  await expect(card).toBeVisible();
  const [[holds, width]] = await edges('[data-testid^="wp-open-"] .qc');
  expect(width).toBe(holds ? '3px' : '1px');
  await expectOrder(card, ['qc-question', 'qc-send', 'qc-context', 'qc-details']);
  const inset = (await card.boundingBox())!.x - (await panel.locator('.wp-scroll').boundingBox())!.x;
  expect(Math.round(inset)).toBe(16);
  await shot(page, 'project-waiting');
  await page.goto('/#/dispatcher/waiting');
  const first = page.getByTestId('waiting-tab').locator('.qc').first();
  await expect(first).toBeVisible();
  // The first card is w1797's (waitingCards.ts), its clip right under its question. (Playwright's WebKit on Windows plays no
  // webm, and a card drops a clip that cannot play (PreviewVideo's onBroken): the clip is checked in Chromium.)
  await expectOrder(first, ['qc-question', ...(isMobile(page) ? [] : ['qc-clip']), 'qc-send', 'qc-context']);
  await shot(page, 'dispatcher-waiting');
});

import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, settle, signIn, test } from './fixtures.ts';
import type { AppState, ServerEvent, SessionInfo } from '../shared/types.ts';
import { GAP8_FOLLOW_UPS, LONG_QUESTION, w9022Cases } from '../server/fixtures/w9022Cards.ts';

/**
 * w9022 (lothsahn, 2026-12-12: "There are 18 cards on the dispatcher pane but I don't understand enough context to answer
 * ... relevant sections are cut off"): each card leads with the request it is about and what it is, then the question
 * whole; a hand-up card lists every follow-up by its whole title with what it does; none carries the "Type your answer
 * below" step or a rule tag. Set W9022_SHOTS to a folder to keep the screenshots (desktop and a phone's width).
 */

const TESTER = { userId: 'tester', displayName: 'tester' };

function fixtureState(s: AppState, now: number): AppState {
  const work = w9022Cases(now, TESTER);
  const workers = work.flatMap((w) => {
    const r = w.needsYou;
    if (!r?.worker) return [];
    return [
      {
        id: r.worker,
        kind: 'worker',
        title: `${w.id}: worker`,
        status: 'idle',
        createdAt: w.createdAt,
        lastActivityAt: r.at,
        requestedBy: TESTER,
        pendingPermissions: [],
        waitingOn: { who: 'tester', what: r.question, at: r.at, ...(r.asks ? { asks: r.asks } : {}) },
      } as unknown as SessionInfo,
    ];
  });
  return { ...s, work, sessions: [...s.sessions, ...workers] };
}

async function shot(page: Page, name: string) {
  const dir = process.env.W9022_SHOTS;
  if (!dir) return;
  await settle(page);
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: false });
}

test('w9022: each Waiting card leads with its request and question, whole, and a hand-up lists its follow-ups', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'one browser draws both widths');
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
  await page.setViewportSize({ width: 1440, height: 3800 });
  await signIn(page);
  await page.goto('/#/dispatcher/waiting');
  const tab = page.getByTestId('waiting-tab');
  for (const id of ['w5768', 'w8571', 'w8954', 'w8710']) await expect(tab.getByTestId(`wait-${id}`), id).toBeVisible();
  await shot(page, 'waiting-desktop');
  await page.setViewportSize({ width: 390, height: 4600 });
  await shot(page, 'waiting-narrow');
  await page.setViewportSize({ width: 1440, height: 3800 });

  if (process.env.W9022_BEFORE) return;

  // The hand-up of three: every follow-up's whole title and what it does, on the card; no rule tag, no typing step.
  const gap = tab.getByTestId('wait-w8571');
  const items = gap.getByTestId('qc-followup');
  await expect(items).toHaveCount(3);
  for (const [i, f] of GAP8_FOLLOW_UPS.entries()) {
    await expect(items.nth(i)).toContainText(f.title);
    await expect(items.nth(i)).toContainText(f.brief.split('. ')[0]!);
  }
  await expect(gap).not.toContainText('w5577');
  await expect(gap).not.toContainText('Type your answer below');
  await expect(gap.getByTestId('qc-what')).toContainText('three ways');
  // The request it is about, above the question.
  const head = gap.getByTestId('qc-head');
  await expect(head).toContainText('FFU mobile station: close gap 8');
  expect((await head.boundingBox())!.y).toBeLessThan((await gap.getByTestId('qc-question').boundingBox())!.y);

  // The hand-up of one: its request said in words, not "For tester."
  const one = tab.getByTestId('wait-w5768');
  await expect(one.getByTestId('qc-followup')).toHaveCount(1);
  await expect(one.getByTestId('qc-option').first()).toContainText('File it');
  await expect(gap.getByTestId('qc-option').first()).toContainText('File them');
  await expect(one.getByTestId('qc-what')).not.toHaveText(/^For /);

  // The long question, whole, with its context above it.
  const long = tab.getByTestId('wait-w8954');
  await expect(long.getByTestId('qc-question')).toHaveText(LONG_QUESTION);
  // Its worker's context line said the question's first clause again, so the request's own sentence stands in.
  await expect(long.getByTestId('qc-what')).toContainText("Polish the Hold window's slots");
  expect((await long.getByTestId('qc-what').boundingBox())!.y).toBeLessThan((await long.getByTestId('qc-question').boundingBox())!.y);
  await expect(long.getByTestId('qc-after')).toContainText('push the polish PR');

  // The free-text wait: no "Type your answer below" step, its context from the brief's real sentence.
  const free = tab.getByTestId('wait-w8710');
  await expect(free).not.toContainText('Type your answer below');
  await expect(free.getByTestId('qc-what')).toContainText('Play a New Game in FFU');
  await expect(free.getByTestId('qc-question')).toContainText('close this as done?');
});

import { expect, type Page } from '@playwright/test';

/**
 * w8980: the live speed probes (`fffctl user probe --browser speed-load | speed-tabs | speed-chat`, server/liveBrowser.ts),
 * the baseline of how fast the portal is for a person: as the probe login (a member, or with `--owner` the hub's owner), at
 * the probe config's desktop and phone sizes, 10 runs of each measure. Times are read in the page (performance.now() at the
 * frame the condition first holds), not by the test runner, so the round trips of the runner to the browser are not in them.
 * Each measure prints one `measured:` line with its median and worst; the probe shows them with its checks.
 */

export const RUNS = 10;

/** Median and worst of a list of milliseconds, as a `measured:` line says them. */
export function spread(ms: readonly number[]): { median: number; worst: number } {
  const s = [...ms].sort((a, b) => a - b);
  const mid = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  return { median: Math.round(mid), worst: Math.round(s.at(-1) ?? 0) };
}

/** One `measured:` line (liveBrowser.ts shows its first 300 characters). */
export function report(size: string, what: string, ms: readonly number[], note = '') {
  if (!ms.length) return console.log(`measured: ${size}, ${what}: no runs${note ? ` (${note})` : ''}`);
  const { median, worst } = spread(ms);
  console.log(`measured: ${size}, ${what}: median ${median} ms, worst ${worst} ms (n=${ms.length}; ${ms.map((m) => Math.round(m)).join(' ')})${note ? ` ${note}` : ''}`);
}

/** The project a `/for-me` read is of, from its address: `/p/<id>/api/for-me` a cell's, `/api/for-me` the hub's. */
export function forMeProject(url: string): string | undefined {
  const u = new URL(url);
  if (!/\/api\/for-me$/.test(u.pathname)) return undefined;
  const cell = /^\/p\/([^/]+)\/api\/for-me$/.exec(u.pathname);
  return cell ? cell[1] : 'final-factory';
}

/** Watches the page's layout shifts from its start (buffered), as a Core Web Vitals CLS sum: shifts after input left out. */
export const watchShifts = () =>
  (() => {
    const w = window as unknown as { __shift?: number };
    w.__shift = 0;
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!e.hadRecentInput) w.__shift = (w.__shift ?? 0) + e.value;
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {
      // A browser without layout-shift entries: no number.
    }
  })();

/**
 * The All projects view is usable:
 * - Member login (MasterView): `[data-testid="master-view"]` is on screen and neither pane says "Reading your projects…"
 *   (the chat's spinner `.master-empty`, the Waiting list's `reading` tone).
 * - Portal owner (w9008, PR #2213): All projects opens the unified master orchestrator Shell (`#/portal`, `.orch`, no
 *   `master-view`): `project-tab-all` is current, no login card, a visible `.orch` (not `.orch-missing`) has no visible
 *   `.transcript-loading`.
 * Answers performance.now() at the first frame it holds.
 */
export async function usableAt(page: Page, timeout = 60_000): Promise<number> {
  const h = await page.waitForFunction(
    () => {
      const v = document.querySelector('[data-testid="master-view"]');
      if (v) {
        if (v.querySelector('.master-empty')) return false;
        const none = v.querySelector('[data-testid="master-none"]');
        if (none?.classList.contains('reading')) return false;
        return performance.now();
      }
      if (!document.querySelector('[data-testid="project-tab-all"][aria-current="page"]')) return false;
      if (document.querySelector('.login-card')) return false;
      const orch = [...document.querySelectorAll('.orch')].find((e) => (e as HTMLElement).getClientRects().length > 0);
      if (!orch || orch.classList.contains('orch-missing')) return false;
      if ([...orch.querySelectorAll('.transcript-loading')].some((e) => (e as HTMLElement).getClientRects().length > 0)) return false;
      return performance.now();
    },
    undefined,
    { polling: 'raf', timeout },
  );
  return (await h.jsonValue()) as number;
}

/** The first `/for-me` read of each project since the page loaded: when it answered (ms after the page's start) and what it took. */
export async function firstForMe(page: Page): Promise<Record<string, { took: number; at: number }>> {
  const entries = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => ({ name: e.name, start: e.startTime, end: (e as PerformanceResourceTiming).responseEnd })));
  const first: Record<string, { took: number; at: number }> = {};
  for (const e of entries) {
    const p = forMeProject(e.name);
    if (p && !first[p]) first[p] = { took: e.end - e.start, at: e.end };
  }
  return first;
}

export const nowIn = (page: Page) => page.evaluate(() => performance.now());

/** Opens All projects from the bar and waits until it is usable (MasterView for members, unified .orch for portal owners). */
export async function openAll(page: Page) {
  await page.getByTestId('project-tab-all').click();
  await expect(page.getByTestId('master-view').or(page.locator('.orch')).first()).toBeVisible();
  await usableAt(page);
}

/** True after `openAll(page)` when the login is a portal owner on the unified master orchestrator Shell (w9008). */
export async function isOwnerAll(page: Page): Promise<boolean> {
  return (await page.getByTestId('master-view').count()) === 0;
}

/** Which projects in `projects` are up, from their project tab's `down` class (works for both members and portal owners). */
export async function upProjects(page: Page, projects: readonly string[]): Promise<string[]> {
  const up: string[] = [];
  for (const p of projects) {
    if (!/\bdown\b/.test((await page.getByTestId(`project-tab-${p}`).getAttribute('class')) ?? '')) up.push(p);
  }
  return up;
}

/**
 * Sends one message in the All projects chat and times:
 * - `shown`: Send click to the message appearing in the transcript
 * - `answered`: Send click to the probe's reply appearing (`replyWords`)
 * Handles both member MasterView (`project` required) and portal owner unified `.orch` (w9008, no project picker).
 */
export async function timeAllChatTurn(page: Page, o: { owner: boolean; project?: string; words: string; replyWords: string }): Promise<{ shown: number; answered: number }> {
  if (o.owner) {
    const orch = page.locator('.orch').filter({ visible: true }).first();
    await orch.locator('.composer-input').fill(o.words);
    const replies = await page.evaluate((reply) => {
      const t = [...document.querySelectorAll('.orch .transcript')].find((e) => (e as HTMLElement).getClientRects().length > 0);
      return t ? [...t.querySelectorAll('.msg-assistant')].filter((e) => e.textContent?.includes(reply)).length : 0;
    }, o.replyWords);
    const t0 = await nowIn(page);
    await orch.getByRole('button', { name: 'Send', exact: true }).click();
    const h1 = await page.waitForFunction(
      (w) => {
        const t = [...document.querySelectorAll('.orch .transcript')].find((e) => (e as HTMLElement).getClientRects().length > 0);
        return t && [...t.querySelectorAll('*')].some((e) => e.childElementCount === 0 && e.textContent?.includes(w)) ? performance.now() : false;
      },
      o.words,
      { polling: 'raf', timeout: 30_000 },
    );
    const h2 = await page.waitForFunction(
      ({ n, reply }) => {
        const t = [...document.querySelectorAll('.orch .transcript')].find((e) => (e as HTMLElement).getClientRects().length > 0);
        return t && [...t.querySelectorAll('.msg-assistant')].filter((e) => e.textContent?.includes(reply)).length > n ? performance.now() : false;
      },
      { n: replies, reply: o.replyWords },
      { polling: 'raf', timeout: 30_000 },
    );
    return { shown: ((await h1.jsonValue()) as number) - t0, answered: ((await h2.jsonValue()) as number) - t0 };
  }
  const p = o.project!;
  const composer = page.locator('.master-composer');
  await page.getByTestId('master-to').selectOption(p);
  await composer.locator('.composer-input').fill(o.words);
  const replies = await page.evaluate(({ id, reply }) => [...document.querySelectorAll(`[data-testid^="master-line-${id}-"]`)].filter((e) => e.textContent?.includes(reply)).length, { id: p, reply: o.replyWords });
  const t0 = await nowIn(page);
  await composer.getByRole('button', { name: 'Send', exact: true }).click();
  const h1 = await page.waitForFunction(
    (w) => ([...document.querySelectorAll('[data-testid="master-lines"] *')].some((e) => e.childElementCount === 0 && e.textContent?.includes(w)) ? performance.now() : false),
    o.words,
    { polling: 'raf', timeout: 30_000 },
  );
  const h2 = await page.waitForFunction(
    ({ id, n, reply }) => ([...document.querySelectorAll(`[data-testid^="master-line-${id}-"]`)].filter((e) => e.textContent?.includes(reply)).length > n ? performance.now() : false),
    { id: p, n: replies, reply: o.replyWords },
    { polling: 'raf', timeout: 30_000 },
  );
  return { shown: ((await h1.jsonValue()) as number) - t0, answered: ((await h2.jsonValue()) as number) - t0 };
}

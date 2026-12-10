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
 * The All projects view is usable: it is on screen and neither pane says "Reading your projects…" (the chat's spinner
 * `.master-empty`, the Waiting list's `reading` tone). Answers performance.now() at the first frame it holds.
 */
export async function usableAt(page: Page, timeout = 60_000): Promise<number> {
  const h = await page.waitForFunction(
    () => {
      const v = document.querySelector('[data-testid="master-view"]');
      if (!v || v.querySelector('.master-empty')) return false;
      const none = v.querySelector('[data-testid="master-none"]');
      if (none?.classList.contains('reading')) return false;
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

/** Opens All projects from the bar and waits until it is usable. */
export async function openAll(page: Page) {
  await page.getByTestId('project-tab-all').click();
  await expect(page.getByTestId('master-view')).toBeVisible();
  await usableAt(page);
}

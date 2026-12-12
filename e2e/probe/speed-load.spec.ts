import { expect, test, type BrowserContextOptions } from '@playwright/test';
import { RUNS, firstForMe, openAll, report, usableAt, watchShifts } from './speedMeasure.ts';

// w8980: `fffctl user probe --projects IDS [--owner] --browser speed-load --by LOGIN` (server/liveBrowser.ts). The first load
// of All projects, 10 times cold (a new browser each time: nothing cached, a first sign-in of the page) and 10 times warm (a
// reload of All projects in the same browser, which comes back to it). For each: the ms from the page's start to a usable view
// (neither pane "Reading your projects…"), when each project's first /for-me answered and what it took, and the page's layout
// shift on the warm reload (w8938 measured 0.0303 on a local build).
const projects = (process.env.FFF_LIVE_PROJECTS ?? '').split(',').filter(Boolean);

test(`All projects first load, cold and warm, as the probe login of ${projects.join(', ')}`, async ({ browser }, info) => {
  test.skip(projects.length < 2, 'All projects needs two projects (--projects A,B)');
  test.setTimeout(140_000);
  const size = info.project.name;
  const u = info.project.use;
  const opts: BrowserContextOptions = { baseURL: u.baseURL, storageState: u.storageState, viewport: u.viewport, userAgent: u.userAgent, deviceScaleFactor: u.deviceScaleFactor, isMobile: u.isMobile, hasTouch: u.hasTouch };
  const forMe = { cold: new Map<string, number[]>(), warm: new Map<string, number[]>() };
  const last = { cold: new Map<string, number[]>(), warm: new Map<string, number[]>() };
  const add = (m: Map<string, number[]>, k: string, v: number) => m.set(k, [...(m.get(k) ?? []), v]);
  const coldClick: number[] = [];
  const coldPage: number[] = [];
  const warmUsable: number[] = [];
  const shifts: number[] = [];

  for (let i = 0; i < RUNS; i++) {
    const ctx = await browser.newContext(opts);
    const page = await ctx.newPage();
    try {
      // Cold: a new browser opens the portal and goes to All projects.
      await page.goto('/');
      await expect(page.getByTestId('project-tab-all')).toBeVisible({ timeout: 30_000 });
      const t0 = await page.evaluate(() => performance.now());
      await openAll(page);
      const t1 = await page.evaluate(() => performance.now());
      coldClick.push(t1 - t0);
      coldPage.push(t1);
      for (const [p, r] of Object.entries(await firstForMe(page))) {
        add(forMe.cold, p, r.took);
        add(last.cold, p, r.at - t0);
      }
      // Warm: a reload, which comes back to All projects (web/src/master.ts opensAtLoad).
      await page.reload();
      await page.evaluate(watchShifts);
      const t2 = await usableAt(page);
      warmUsable.push(t2);
      for (const [p, r] of Object.entries(await firstForMe(page))) {
        add(forMe.warm, p, r.took);
        add(last.warm, p, r.at);
      }
      // A moment after usable, so a shift the view makes as late reads land is counted.
      await page.waitForTimeout(1500);
      shifts.push(await page.evaluate(() => (window as unknown as { __shift?: number }).__shift ?? 0));
    } finally {
      await ctx.close();
    }
  }

  report(size, 'cold: All projects clicked to usable', coldClick);
  report(size, 'cold: page start to All projects usable (the click included)', coldPage);
  report(size, 'warm: reload to All projects usable', warmUsable);
  for (const p of projects) {
    report(size, `cold: ${p} first /for-me took`, forMe.cold.get(p) ?? []);
    report(size, `cold: ${p} first /for-me answered, after the All click`, last.cold.get(p) ?? []);
    report(size, `warm: ${p} first /for-me took`, forMe.warm.get(p) ?? []);
    report(size, `warm: ${p} first /for-me answered, after the page start`, last.warm.get(p) ?? []);
  }
  const s = [...shifts].sort((a, b) => a - b);
  console.log(`measured: ${size}, warm reload layout shift: median ${s[Math.floor(s.length / 2)]?.toFixed(4)}, worst ${s.at(-1)?.toFixed(4)} (n=${s.length}; ${shifts.map((x) => x.toFixed(4)).join(' ')})`);
});

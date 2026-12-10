import { expect, test } from '@playwright/test';
import { RUNS, nowIn, openAll, report, usableAt } from './speedMeasure.ts';

// w8980: `fffctl user probe --projects IDS [--owner] --browser speed-tabs --by LOGIN` (server/liveBrowser.ts). From All
// projects, 10 rounds of: a click on each project's tab until its page is up with its chat drawn, then the All projects tab
// until it is usable again; and 10 openings of Portal settings until its sheet shows (an owner's: a member has none).
const projects = (process.env.FFF_LIVE_PROJECTS ?? '').split(',').filter(Boolean);

test(`project tabs and Portal settings, as the probe login of ${projects.join(', ')}`, async ({ page }, info) => {
  test.skip(projects.length < 2, 'All projects needs two projects (--projects A,B)');
  test.setTimeout(140_000);
  const size = info.project.name;
  await page.goto('/');
  await expect(page.getByTestId('project-tab-all')).toBeVisible({ timeout: 30_000 });
  await openAll(page);

  // A project that is down has no page to come up: it is named, not timed.
  const up: string[] = [];
  for (const p of projects) if (!/\bdown\b/.test((await page.getByTestId(`master-project-${p}`).getAttribute('class')) ?? '')) up.push(p);
  for (const p of projects) if (!up.includes(p)) report(size, `tab ${p}`, [], 'down: not timed');
  const tab = new Map<string, number[]>();
  const back: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    for (const p of up) {
      const t0 = await nowIn(page);
      await page.getByTestId(`project-tab-${p}`).click();
      const h = await page.waitForFunction(
        (id) => {
          const cur = document.querySelector(`[data-testid="project-tab-${id}"][aria-current="page"]`);
          const shown = [...document.querySelectorAll('.sidebar')].some((e) => (e as HTMLElement).offsetParent !== null || (e as HTMLElement).getClientRects().length > 0);
          return cur && shown && !document.querySelector('.transcript-loading') && !document.querySelector('.login-card') ? performance.now() : false;
        },
        p,
        { polling: 'raf', timeout: 30_000 },
      );
      tab.set(p, [...(tab.get(p) ?? []), ((await h.jsonValue()) as number) - t0]);
    }
    const t0 = await nowIn(page);
    await page.getByTestId('project-tab-all').click();
    back.push((await usableAt(page)) - t0);
  }
  for (const p of up) report(size, `tab ${p} clicked to its page and chat up`, tab.get(p) ?? []);
  report(size, 'All projects tab clicked back to usable', back);

  const open = page.getByTestId('portal-settings-open');
  if (!(await open.isVisible())) return report(size, 'Portal settings opened', [], 'none for this login: not an owner');
  const opened: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = await nowIn(page);
    await open.click();
    const h = await page.waitForFunction(() => (document.querySelector('.modal [data-testid="portal-settings"]') ? performance.now() : false), undefined, { polling: 'raf', timeout: 30_000 });
    opened.push(((await h.jsonValue()) as number) - t0);
    await page.locator('.modal').getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('.modal')).toHaveCount(0);
  }
  report(size, 'Portal settings clicked to its sheet', opened);
});

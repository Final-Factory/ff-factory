import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

// w8913: `fffctl user probe --projects IDS --browser tabs --by LOGIN` (server/liveBrowser.ts). The probe login holds
// FFF_LIVE_PROJECTS. Ben, 2026-12-09: "when i click a tab the whole app seems to reload. it should be more like claude app
// and feel seamless switching between things", and "if i click a tab i should already be signed in in virtue of even seeing
// the tab". So, at a desktop and a phone size: open the first project, then click each other project's tab and back, then
// the browser's back and forward. Each tab opens signed in (no login card, not "not running"), and nothing loads the page
// again: a mark set on the window at the start is still there at the end, and no load event fired. Back on the first tab,
// its chat is drawn at once from what the page kept, with no "Loading the conversation…" (stills of 0e5c88a showed it on
// every return). Each switch prints a `measured:` line (its time), which the probe shows. Stills go to FFF_LIVE_OUT,
// named by size and step.
const projects = (process.env.FFF_LIVE_PROJECTS ?? '').split(',').filter(Boolean);
const out = process.env.FFF_LIVE_OUT;
const pathOf = (p: string) => (p === 'final-factory' ? '/' : `/p/${p}/`);
const urlOf = (p: string) => (p === 'final-factory' ? /\/(\?.*)?$/ : new RegExp(`/p/${p}/`));

test(`project tabs switch in the page, signed in, as a member of ${projects.join(', ') || 'no project'}`, async ({ page }, info) => {
  test.skip(projects.length < 2, 'a tab switch needs two projects (--projects A,B)');
  let n = 0;
  const still = async (name: string) => {
    if (out) await page.screenshot({ path: path.join(out, `${info.project.name}-${String(++n).padStart(2, '0')}-${name}.png`), animations: 'disabled' });
  };
  const signedIn = async (p: string) => {
    await expect(page.getByTestId(`project-tab-${p}`), `${p}: its tab is the current one`).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.login-card'), `${p}: no sign-in card`).toHaveCount(0);
    await expect(page.getByTestId('project-down'), `${p}: the project answers (not "not running")`).toHaveCount(0);
    // w8989: the other projects' pages stay mounted, hidden: this one's is the one shown.
    await expect(page.locator(`.project-page[data-project="${p}"] .sidebar`), `${p}: the project's own page is up`).toBeVisible({ timeout: 20_000 });
  };
  // The chat on screen has its conversation (the spinner gone); a project with no chat open passes at once.
  const chatShown = async (p: string) =>
    await expect(page.locator(`.project-page[data-project="${p}"] .transcript-loading`), `${p}: its chat shows its conversation`).toHaveCount(0, { timeout: 20_000 });
  const watchLoading = async () =>
    await page.evaluate(() => {
      const w = window as unknown as { sawLoading?: boolean; loadingWatch?: MutationObserver };
      w.sawLoading = false;
      w.loadingWatch?.disconnect();
      w.loadingWatch = new MutationObserver(() => {
        if ([...document.querySelectorAll('.transcript-loading')].some((e) => e.getClientRects().length)) w.sawLoading = true;
      });
      w.loadingWatch.observe(document.body, { childList: true, subtree: true });
    });
  // The page's own clock, apart from the probe's round trips and checks (w8913: the live probe on 080b8ae measured a tab
  // opened again up ~300 ms after its click, with its kept page drawn in the click's own task): from the click to the next
  // frame after the project's page is up (its tab lit, its sidebar, not "not running", no sign-in card).
  const watchDrawn = async (p: string) =>
    await page.evaluate((p) => {
      const w = window as unknown as { tabClicked?: number; tabDrawn?: number; drawnWatch?: MutationObserver };
      w.tabClicked = w.tabDrawn = undefined;
      w.drawnWatch?.disconnect();
      // w8989: the long frames (over 50 ms) between the click and its page on screen, for the switch's breakdown.
      const l = w as unknown as { loafs?: PerformanceEntry[]; loafWatch?: PerformanceObserver };
      l.loafWatch?.disconnect();
      l.loafs = [];
      try {
        l.loafWatch = new PerformanceObserver((list) => l.loafs!.push(...list.getEntries()));
        l.loafWatch.observe({ type: 'long-animation-frame' });
      } catch {
        // no Long Animation Frames API in this browser: the breakdown has the marks only
      }
      for (const m of ['fff:tab-switch', 'fff:tab-switched', 'fff:tab-layout', 'fff:tab-effects']) performance.clearMarks(m);
      addEventListener('click', () => (w.tabClicked = performance.now()), { capture: true, once: true });
      const up = () =>
        !!document.querySelector(`[data-testid="project-tab-${p}"][aria-current="page"]`) &&
        !!document.querySelector(`.project-page[data-project="${p}"] .sidebar`)?.getClientRects().length &&
        !document.querySelector('[data-testid="project-down"]') &&
        !document.querySelector('.login-card');
      const watch = (w.drawnWatch = new MutationObserver(() => {
        if (w.tabClicked === undefined || !up()) return;
        watch.disconnect();
        requestAnimationFrame(() => (w.tabDrawn = performance.now()));
      }));
      watch.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current', 'style'] });
    }, p);
  // w8989: where a switch's time went, by the page's own clock from its click: the store's switch (fff:tab-switch to
  // fff:tab-switched, store.ts enterProject), React's commit of the page shown (fff:tab-layout, fff:tab-effects, App.tsx
  // ProjectPage), then each long frame (over 50 ms) in the way: its length, its style and layout, and its longest scripts.
  const breakdown = async () =>
    await page.evaluate(async () => {
      const w = window as unknown as { tabClicked?: number; tabDrawn?: number; loafs?: PerformanceEntry[]; loafWatch?: PerformanceObserver };
      await new Promise((r) => setTimeout(r, 100)); // a long frame is reported after it ends
      const t0 = w.tabClicked ?? 0;
      const at = (n: number) => Math.round(n - t0);
      const marks = ['fff:tab-switch', 'fff:tab-switched', 'fff:tab-layout', 'fff:tab-effects']
        .map((m) => [m, performance.getEntriesByName(m, 'mark').at(-1)?.startTime] as const)
        .map(([m, t]) => `${m.slice(4)} ${t === undefined ? '?' : at(t)}`)
        .join(', ');
      w.loafWatch?.disconnect();
      type Script = { duration: number; sourceFunctionName?: string; sourceURL?: string; invoker?: string; forcedStyleAndLayoutDuration?: number };
      type Loaf = PerformanceEntry & { blockingDuration: number; renderStart: number; styleAndLayoutStart: number; scripts: Script[] };
      const end = w.tabDrawn ?? performance.now();
      const frames = ((w.loafs ?? []) as Loaf[])
        .filter((f) => f.startTime + f.duration >= t0 - 5 && f.startTime <= end)
        .map((f) => {
          const style = f.styleAndLayoutStart ? Math.round(f.startTime + f.duration - f.styleAndLayoutStart) : 0;
          const render = f.renderStart ? Math.round(f.styleAndLayoutStart - f.renderStart) : 0;
          const scripts = [...f.scripts]
            .sort((a, b) => b.duration - a.duration)
            .slice(0, 3)
            .map((s) => `${s.invoker ?? '?'} ${s.sourceFunctionName || '(anon)'}@${(s.sourceURL ?? '').split('/').pop()} ${Math.round(s.duration)} ms (forced layout ${Math.round(s.forcedStyleAndLayoutDuration ?? 0)})`);
          return `frame at ${at(f.startTime)} for ${Math.round(f.duration)} ms (render ${render}, style+layout ${style}): ${scripts.join('; ') || 'no script'}`;
        });
      return `${marks}; ${frames.length ? frames.join(' | ') : 'no long frame'}`;
    });
  const sawLoading = async () =>
    await page.evaluate(() => {
      const w = window as unknown as { sawLoading?: boolean; loadingWatch?: MutationObserver };
      w.loadingWatch?.disconnect();
      return !!w.sawLoading || [...document.querySelectorAll('.transcript-loading')].some((e) => e.getClientRects().length);
    });
  try {
    await page.goto(pathOf(projects[0]));
    await expect(page.getByTestId('project-tabs')).toBeVisible();
    await signedIn(projects[0]);
    await chatShown(projects[0]);
    await still(`open-${projects[0]}`);
    await page.evaluate(() => ((window as unknown as { stayed: number }).stayed = 1));
    const loads: string[] = [];
    page.on('load', () => loads.push(page.url()));

    for (const [i, p] of [...projects.slice(1), projects[0]].entries()) {
      const again = i === projects.length - 1;
      // Back on a tab it had open: its chat is drawn from what the page kept, never "Loading the conversation…" again.
      if (again) await watchLoading();
      await watchDrawn(p);
      const t0 = Date.now();
      await page.getByTestId(`project-tab-${p}`).click();
      await expect(page).toHaveURL(urlOf(p));
      await signedIn(p);
      const shown = Date.now() - t0;
      await chatShown(p);
      const chat = Date.now() - t0;
      const inPage = await page.evaluate(() => {
        const w = window as unknown as { tabClicked?: number; tabDrawn?: number };
        return w.tabClicked !== undefined && w.tabDrawn !== undefined ? Math.round(w.tabDrawn - w.tabClicked) : undefined;
      });
      console.log(`measured: ${p}${again ? ' again' : ''}: its page up ${shown} ms and its chat ${chat} ms after its tab was clicked; in the page, on screen ${inPage ?? '?'} ms after the click`);
      console.log(`measured: ${p}${again ? ' again' : ''}: breakdown (ms after the click): ${await breakdown()}`);
      if (again) expect(await sawLoading(), `${p}: its chat drawn at once, no "Loading the conversation…"`).toBe(false);
      await still(`tab-${p}`);
    }
    // The browser's back and forward switch the same way.
    await page.goBack();
    await expect(page).toHaveURL(urlOf(projects[projects.length - 1]));
    await signedIn(projects[projects.length - 1]);
    await page.goForward();
    await expect(page).toHaveURL(urlOf(projects[0]));
    await signedIn(projects[0]);
    await still('back-forward');
    // w8989: what the pages kept mounted (hidden) hold, every tab having been opened once: the page's DOM and its JS heap.
    const held = await page.evaluate(() => ({
      pages: document.querySelectorAll('.project-page').length,
      nodes: document.getElementsByTagName('*').length,
      heap: (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize,
    }));
    console.log(`measured: memory: ${held.pages} project pages mounted, ${held.nodes} DOM elements, JS heap ${held.heap === undefined ? '?' : `${Math.round(held.heap / 1e6)} MB`}`);
    // w8989: one more return to the first tab under the CPU profiler, for where its time goes by function. A diagnostic:
    // the profiler slows the page, so its time is not the switch's (the measured lines above are).
    await page.getByTestId(`project-tab-${projects[1]}`).click();
    await signedIn(projects[1]);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
    await watchDrawn(projects[0]);
    await cdp.send('Profiler.start');
    await page.getByTestId(`project-tab-${projects[0]}`).click();
    await signedIn(projects[0]);
    await page.waitForFunction(() => (window as unknown as { tabDrawn?: number }).tabDrawn !== undefined);
    const { profile } = await cdp.send('Profiler.stop');
    await cdp.detach();
    if (out) writeFileSync(path.join(out, `${info.project.name}-return.cpuprofile`), JSON.stringify(profile));
    const self = new Map<string, number>();
    const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    (profile.samples ?? []).forEach((id, i) => {
      const f = byId.get(id)!.callFrame;
      const key = `${f.functionName || '(anon)'}@${f.url.split('/').pop()}:${f.lineNumber + 1}`;
      self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas?.[i] ?? 0) / 1000);
    });
    const top = [...self].filter(([k]) => !k.startsWith('(idle)') && !k.startsWith('(program)')).sort((a, b) => b[1] - a[1]).slice(0, 12);
    const inPage = await page.evaluate(() => {
      const w = window as unknown as { tabClicked?: number; tabDrawn?: number };
      return Math.round((w.tabDrawn ?? 0) - (w.tabClicked ?? 0));
    });
    console.log(`measured: ${projects[0]} again, profiled (diagnostic, slowed by the profiler): on screen ${inPage} ms; self time by function: ${top.map(([k, ms]) => `${k} ${ms.toFixed(1)} ms`).join(', ')}`);

    expect(await page.evaluate(() => (window as unknown as { stayed?: number }).stayed), 'the page was never loaded again').toBe(1);
    expect(loads, 'no page load on a tab switch').toEqual([]);
  } catch (e) {
    await still('failed').catch(() => undefined); // what the page showed when it failed
    throw e;
  }
});

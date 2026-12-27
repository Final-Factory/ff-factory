import type { Locator, Page } from '@playwright/test';
import { cellsUp, expect, isMobile, signIn, test } from './fixtures.ts';

// w8938: what a live probe's stills of the All projects view showed on Ben's portal: on a phone a toast lay over the
// message box and the tab strip cut "Wingman" to "W" with no sign of more; and in the "Which project is this for?" panel
// the person's own message was the reason's grey and smaller than it. (Its fourth point, the first load's "Reading your
// projects…", is w8980's: e2e/masterCap.spec.ts.)
const JUGGLER = 'juggler'; // in both projects, manages nothing: a bar with no "+" and no gear
const JUGGLER_PASSWORD = 'e2e-password-357';
const ADMIN = 'boss'; // manages the portal: the "+" and the Settings gear at the bar's end
const ADMIN_PASSWORD = 'e2e-password-975';

type Rect = { x: number; y: number; width: number; height: number };
const rect = async (l: Locator): Promise<Rect> => (await l.boundingBox())!;
const right = (r: Rect) => r.x + r.width;
const bottom = (r: Rect) => r.y + r.height;
const meet = (a: Rect, b: Rect) => a.x < right(b) && b.x < right(a) && a.y < bottom(b) && b.y < bottom(a);
const style = (l: Locator, prop: string, pseudo?: string) => l.evaluate((e, [p, ps]) => getComputedStyle(e, ps ?? undefined).getPropertyValue(p), [prop, pseudo ?? null] as const);

/** Which project a read or a send is for, by its path. */
const projectOf = (url: string) => {
  const path = new URL(url).pathname;
  return path.includes('/p/wingman/') ? 'wingman' : path.includes('/p/lens-scout/') ? 'lens-scout' : 'final-factory';
};

/**
 * Every project's read answers an idle orchestrator and nothing else. The e2e server runs no Wingman cell (w8987), and
 * the view does not read a project whose tab says `down`: a test calls `cellsUp` or `tabsOf` before it opens the view.
 */
const reads = (page: Page) =>
  page.route(/\/api\/for-me/, async (route) => {
    const project = projectOf(route.request().url());
    await route.fulfill({ json: { project, orchestrator: { id: 'o', status: 'idle' }, chat: [], cards: [], recent: [] } }).catch(() => {});
  });

const MANY = [
  ['orbit-lab', 'Orbit Lab'],
  ['night-shift', 'Night Shift'],
  ['paper-kite', 'Paper Kite'],
] as const;

/**
 * The tab bar as Ben's reads: All projects, Final Factory, Lens Scout, Wingman, two of them with a count; `many` adds three
 * more. Every project's cell is up, as `cellsUp` has it (this route answers /api/projects itself, so that one would not run).
 */
const tabsOf = (page: Page, { many = false } = {}) =>
  page.route('**/api/projects', async (route) => {
    const res = await route.fetch();
    const j = (await res.json()) as { projects: { id: string; name: string; role: string; path: string; waiting?: number; down?: boolean }[] };
    const i = j.projects.findIndex((p) => p.id === 'wingman');
    j.projects.splice(i < 0 ? j.projects.length : i, 0, { id: 'lens-scout', name: 'Lens Scout', role: 'member', path: '/p/lens-scout/' });
    if (many) for (const [id, name] of MANY) j.projects.push({ id, name, role: 'member', path: `/p/${id}/` });
    for (const p of j.projects) {
      delete p.down;
      p.waiting = p.id === 'final-factory' ? 3 : p.id === 'wingman' ? 2 : 0;
    }
    await route.fulfill({ response: res, json: j });
  });

/**
 * The tabs at widths of the test's own, so the bar is the same picture in every machine's font (the page's is the
 * system's, and CI's Linux one is wider than Windows' and macOS's): what each tab measures on an iPhone in the portal's
 * font there, to the px. The arrows, the gear, the bar's padding and the gaps stay the page's own.
 */
const WIDTHS = { all: 108, 'final-factory': 116, 'lens-scout': 81, wingman: 99, 'orbit-lab': 73, 'night-shift': 82, 'paper-kite': 78, add: 36 };
const pinWidths = (page: Page) =>
  page.addStyleTag({
    content: Object.entries(WIDTHS)
      .map(([id, w]) => `[data-testid="project-tab-${id}"]{box-sizing:border-box;width:${w}px;overflow:hidden}`)
      .join(''),
  });

const openHub = async (page: Page) => {
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('[data-testid="master-view"], .orch').first()).toBeVisible();
};

const say = async (page: Page, text: string) => {
  const composer = page.locator('.master-composer');
  await composer.locator('.composer-input').fill(text);
  await composer.getByRole('button', { name: 'Send', exact: true }).click();
};

test.describe('the All projects view: what the live probe found', () => {
  // The service worker answers /api/for-me before page.route sees it on WebKit.
  test.use({ serviceWorkers: 'block' });

  test('a toast on a phone covers neither the message box nor the bars; on a desktop it stays at the foot', async ({ page }) => {
    await signIn(page, JUGGLER, JUGGLER_PASSWORD);
    await cellsUp(page);
    await reads(page);
    await page.route('**/api/master/route', (route) => route.fulfill({ json: { projects: ['final-factory', 'wingman'], sure: true, why: '', by: 'model' } }));
    await page.route(/\/api\/sessions\/o\/message/, (route) =>
      route.fulfill({ json: { note: `Sent to your orchestrator in ${projectOf(route.request().url()) === 'wingman' ? 'Wingman' : 'Final Factory'}.` } }),
    );
    await openHub(page);
    await expect(page.getByTestId('master-project-wingman')).toHaveAttribute('title', /your orchestrator idle/);
    await say(page, 'ship the fix tonight');

    const toasts = page.locator('.toast');
    await expect(toasts).toHaveCount(2);
    // Each pops in over 0.2 s: measure where it comes to rest.
    await toasts.last().evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)));
    const composer = page.locator('.master-composer');
    const view = page.viewportSize()!;
    let above: Rect | undefined;
    for (const [i, toast] of (await toasts.all()).entries()) {
      const t = await rect(toast);
      const over = above;
      above = t;
      if (!isMobile(page)) {
        // As it was: the foot's right corner, 16 px in, each toast a card of its own 8 px under the one before.
        expect(view.width - right(t)).toBeLessThan(17);
        expect(view.height - bottom(t)).toBeLessThan(120);
        expect(t.y).toBeGreaterThan(view.height / 2);
        if (over) expect(Math.abs(t.y - bottom(over) - 8)).toBeLessThan(1);
        expect(await style(toast, 'border-top-left-radius')).not.toBe('0px');
        expect(await style(toast, 'border-bottom-left-radius')).not.toBe('0px');
        continue;
      }
      // One note, not two cards with the chat between them: the second starts where the first ends, and where they meet
      // the corners are square.
      if (over) expect(Math.abs(t.y - bottom(over)), `two toasts apart: ${JSON.stringify({ over, t })}`).toBeLessThanOrEqual(1);
      expect(await style(toast, i === 0 ? 'border-bottom-left-radius' : 'border-top-left-radius')).toBe('0px');
      expect(await style(toast, i === 0 ? 'border-bottom-right-radius' : 'border-top-right-radius')).toBe('0px');
      expect(await style(toast, i === 0 ? 'border-top-left-radius' : 'border-bottom-left-radius')).not.toBe('0px');
      const bar = await rect(page.getByTestId('project-tabs'));
      const tabs = await rect(page.locator('.master-switch'));
      for (const [what, r] of [
        ['the message box', await rect(composer.locator('.composer-input'))],
        ['the send button', await rect(composer.getByRole('button', { name: 'Send', exact: true }))],
        ['the composer', await rect(composer)],
        ['the tab bar', bar],
        ['the Chat / Waiting switch', tabs],
      ] as const)
        expect(meet(t, r), `a toast lies over ${what}: ${JSON.stringify({ t, r })}`).toBe(false);
      // Under both bars, the screen's width less its margins, and a tap goes through it.
      expect(t.y).toBeGreaterThanOrEqual(bottom(tabs));
      if (i === 0) expect(t.y - bottom(tabs)).toBeLessThan(24);
      expect(t.x).toBeGreaterThanOrEqual(8);
      expect(right(t)).toBeLessThanOrEqual(view.width - 8);
      expect(await style(toast, 'pointer-events')).toBe('none');
    }

    if (!isMobile(page)) return;
    // The note is not the person's own bubble's colour (a live still's two were 1 apart in each channel), and it has a shadow.
    const bubble = await toasts.first().evaluate((e) => {
      const probe = e.appendChild(document.createElement('span'));
      probe.style.backgroundColor = 'var(--bubble)';
      const c = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return c;
    });
    const channels = (c: string) => (c.match(/\d+/g) ?? []).slice(0, 3).map(Number);
    const fill = channels(await style(toasts.first(), 'background-color'));
    expect(Math.min(...fill.map((v, i) => Math.abs(v - channels(bubble)[i]!)))).toBeGreaterThanOrEqual(10);
    expect(await style(page.locator('.toasts'), 'box-shadow')).not.toBe('none');
    // A project's own page (no switch): its toasts start under the tab bar.
    await page.getByTestId('project-tab-final-factory').click();
    await expect(page.getByTestId('master-view')).toHaveCount(0);
    const place = page.locator('.toasts');
    // One that is up lies lower, under the page's own header (w11644, e2e/toastHides.spec.ts).
    await expect(toasts).toHaveCount(0);
    const bar = await rect(page.getByTestId('project-tabs'));
    const top = await place.evaluate((e) => e.getBoundingClientRect().top);
    expect(top).toBeGreaterThanOrEqual(bottom(bar));
    expect(top - bottom(bar)).toBeLessThan(24);
  });

  test("an error on a phone keeps its red edge in the joined note", async ({ page }) => {
    test.skip(!isMobile(page), 'the joined note is the phone\'s; a desktop toast is a card of its own');
    await signIn(page, JUGGLER, JUGGLER_PASSWORD);
    await cellsUp(page);
    await reads(page);
    await page.route('**/api/master/route', (route) => route.fulfill({ json: { projects: ['final-factory', 'wingman'], sure: true, why: '', by: 'model' } }));
    await page.route(/\/api\/sessions\/o\/message/, (route) =>
      projectOf(route.request().url()) === 'wingman'
        ? route.fulfill({ status: 409, json: { error: 'Wingman’s orchestrator is restarting' } })
        : route.fulfill({ json: { note: 'Sent to your orchestrator in Final Factory.' } }),
    );
    await openHub(page);
    await expect(page.getByTestId('master-project-wingman')).toHaveAttribute('title', /your orchestrator idle/);
    await say(page, 'ship the fix tonight');

    const toasts = page.locator('.toast');
    await expect(toasts).toHaveCount(2);
    const error = toasts.nth(1);
    await expect(error).toHaveClass(/toast-error/);
    await expect(error).toContainText('restarting');
    await error.evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)));
    const [note, err] = [await rect(toasts.first()), await rect(error)];
    expect(Math.abs(err.y - bottom(note))).toBeLessThanOrEqual(1);
    // Red on all four sides, the one it shares with the note above included (it is drawn over the note's).
    for (const side of ['top', 'right', 'bottom', 'left']) {
      expect(await style(error, `border-${side}-color`)).toContain('255, 95, 95');
      expect(await style(error, `border-${side}-width`)).toBe('1px');
    }
    expect(await style(toasts.first(), 'border-top-color')).not.toContain('255, 95, 95');
  });

  test.describe('the tab strip', () => {
    /** Where the strip comes to rest (an arrow scrolls it smoothly): the same offset on three looks 100 ms apart. */
    const rest = async (strip: Locator) => {
      let last = -1;
      for (let same = 0, i = 0; i < 60 && same < 2; i++) {
        const now = await strip.evaluate((e) => e.scrollLeft);
        same = now === last ? same + 1 : 0;
        last = now;
        if (same < 2) await strip.page().waitForTimeout(100);
      }
      return last;
    };
    /** A press on an arrow, and where the strip rests after it: it has moved on. */
    const press = async (strip: Locator, arrow: Locator) => {
      const from = await strip.evaluate((e) => e.scrollLeft);
      await arrow.click();
      await expect.poll(() => strip.evaluate((e) => e.scrollLeft)).not.toBe(from);
      return rest(strip);
    };
    /** The first tab's place and the row's width as drawn, and with the arrows taken out: an arrow takes no room. */
    const arrowsTakeNoRoom = async (page: Page, strip: Locator) => {
      const read = () => strip.evaluate((e) => ({ first: e.querySelector(':scope > .project-tab')!.getBoundingClientRect().left, row: e.scrollWidth, at: e.scrollLeft }));
      const drawn = await read();
      const off = await page.addStyleTag({ content: '.project-tabs-arrow{display:none !important}' });
      const without = await read();
      await off.evaluate((e) => (e as Element).remove());
      expect(without).toEqual(drawn);
      return drawn;
    };
    /** The bar at a phone's width, its tabs at the test's widths. */
    const phoneBar = async (page: Page) => {
      if (!isMobile(page)) await page.setViewportSize({ width: 390, height: 700 });
      await pinWidths(page);
      const strip = page.getByTestId('project-tabs');
      await strip.evaluate((e) => (e.scrollLeft = 0));
      expect(await strip.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
      return strip;
    };
    const tab = (page: Page, id: string) => page.getByTestId(`project-tab-${id}`);
    const more = (page: Page) => page.getByTestId('project-tabs-more');
    const earlier = (page: Page) => page.getByTestId('project-tabs-earlier');

    test('who manages the portal: an arrow says there is more, the gear stays, and a press lands tabs whole', async ({ page }) => {
      const strip = page.getByTestId('project-tabs');
      const gear = page.getByTestId('portal-settings-open');
      await signIn(page, ADMIN, ADMIN_PASSWORD);
      await tabsOf(page);
      await reads(page);
      await openHub(page);
      await expect(tab(page, 'wingman')).toBeAttached();
      if (!isMobile(page)) {
        // A desktop's bar fits: no arrow, every tab where it was (the bar's 8 px of padding, 2 px between tabs), the gear at
        // the bar's end with its name.
        expect(await strip.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
        await expect(more(page)).toHaveCount(0);
        await expect(earlier(page)).toHaveCount(0);
        const s = await rect(strip);
        let at = s.x + 8;
        for (const id of ['all', 'final-factory', 'lens-scout', 'wingman', 'add']) {
          const t = await rect(tab(page, id));
          expect(Math.abs(t.x - at), `${id} moved: ${t.x}, not ${at}`).toBeLessThan(0.6);
          at = right(t) + 2;
        }
        expect(Math.abs(right(s) - right(await rect(gear)) - 8)).toBeLessThan(1);
        await expect(gear).toContainText('Settings');
        // No arrow, and an arrow would take no room either.
        await arrowsTakeNoRoom(page, strip);
      }

      // The same bar at a phone's width. At rest: three tabs whole, then the arrow, then the gear; the fourth out of sight.
      await phoneBar(page);
      await expect(more(page)).toBeVisible();
      await expect(earlier(page)).toHaveCount(0);
      const [b, m, g] = [await rect(strip), await rect(more(page)), await rect(gear)];
      expect(Math.abs(m.width - 28)).toBeLessThan(0.5);
      expect(Math.abs(right(b) - right(g) - 8)).toBeLessThan(1);
      expect(Math.abs(right(m) - g.x)).toBeLessThan(1);
      expect(Math.abs((await rect(tab(page, 'all'))).x - b.x - 8)).toBeLessThan(0.6);
      // No tab is cut: the third ends before the arrow, the fourth starts under it (within its soft edge) and runs on
      // under the gear.
      expect(right(await rect(tab(page, 'lens-scout')))).toBeLessThanOrEqual(m.x + 0.5);
      expect((await rect(tab(page, 'wingman'))).x).toBeGreaterThanOrEqual(m.x - 1.5);
      expect(right(await rect(tab(page, 'wingman')))).toBeGreaterThan(g.x);
      const atRest = await arrowsTakeNoRoom(page, strip);
      // A press on the arrow or on the gear takes the focus and moves nothing by itself.
      await more(page).focus();
      await gear.focus();
      await page.waitForTimeout(300);
      expect(await strip.evaluate((e) => e.scrollLeft)).toBe(0);

      // One press: the bar's end. Wingman and "+" whole between the arrow at the left and the gear, "+" a tab's gap from it.
      await press(strip, more(page));
      await expect(more(page)).toHaveCount(0);
      await expect(earlier(page)).toBeVisible();
      const e = await rect(earlier(page));
      expect(e.x).toBeLessThan(1);
      expect(await rect(gear)).toEqual(g);
      expect((await rect(tab(page, 'wingman'))).x).toBeGreaterThanOrEqual(right(e) - 0.5);
      expect(Math.abs(g.x - right(await rect(tab(page, 'add'))) - 2)).toBeLessThan(1);
      expect((await arrowsTakeNoRoom(page, strip)).row).toBe(atRest.row);

      // And back: the first tab where it was.
      await press(strip, earlier(page));
      await expect(earlier(page)).toHaveCount(0);
      await expect(more(page)).toBeVisible();
      expect(await arrowsTakeNoRoom(page, strip)).toEqual(atRest);
    });

    test('a member: the same with no gear, the arrow at the bar\'s edge', async ({ page }) => {
      await signIn(page, JUGGLER, JUGGLER_PASSWORD);
      await tabsOf(page);
      await reads(page);
      await openHub(page);
      await expect(tab(page, 'wingman')).toBeAttached();
      await expect(page.getByTestId('portal-settings-open')).toHaveCount(0);
      if (!isMobile(page)) {
        await expect(more(page)).toHaveCount(0);
        await expect(earlier(page)).toHaveCount(0);
      }

      const strip = await phoneBar(page);
      await expect(more(page)).toBeVisible();
      const [b, m] = [await rect(strip), await rect(more(page))];
      expect(Math.abs(right(m) - right(b))).toBeLessThan(1);
      // Four tabs are 36 px wider than the bar: three are whole, the fourth runs on under the arrow.
      expect(right(await rect(tab(page, 'lens-scout')))).toBeLessThanOrEqual(m.x + 0.5);
      expect(right(await rect(tab(page, 'wingman')))).toBeGreaterThan(right(b));
      const atRest = await arrowsTakeNoRoom(page, strip);

      // One press: the bar's end, the last tab whole at the bar's own padding from the edge.
      await press(strip, more(page));
      await expect(more(page)).toHaveCount(0);
      await expect(earlier(page)).toBeVisible();
      expect(Math.abs(right(b) - right(await rect(tab(page, 'wingman'))) - 8)).toBeLessThan(1);
      expect((await arrowsTakeNoRoom(page, strip)).row).toBe(atRest.row);
      await press(strip, earlier(page));
      expect(await arrowsTakeNoRoom(page, strip)).toEqual(atRest);
    });

    test("w8988: a sliver of a tab left beside the arrow at the bar's end is covered, a wider part is not", async ({ page }) => {
      await signIn(page, JUGGLER, JUGGLER_PASSWORD);
      await tabsOf(page);
      await reads(page);
      await openHub(page);
      await expect(tab(page, 'wingman')).toBeAttached();
      const strip = await phoneBar(page);
      // The live phone's case: the bar's end leaves 18 px of All projects beside the 28 px arrow (452 px of tabs in 390).
      const widths = (last: number) =>
        page.addStyleTag({
          content: `[data-testid="project-tab-all"]{width:100px !important}${['final-factory', 'lens-scout'].map((id) => `[data-testid="project-tab-${id}"]{width:110px !important}`).join('')}[data-testid="project-tab-wingman"]{width:${last}px !important}`,
        });
      await widths(110);
      await expect(strip).not.toHaveAttribute('data-cover', /.*/);
      await press(strip, more(page));
      await expect(earlier(page)).toBeVisible();
      await expect(strip).toHaveAttribute('data-cover', '');
      const e = await rect(earlier(page));
      const all = await rect(tab(page, 'all'));
      const seen = right(all) - right(e);
      expect(seen).toBeGreaterThan(10);
      expect(seen).toBeLessThan(32);
      // What stands over the sliver is the arrow's own cover, not the tab: no letter or lit edge shows there.
      const over = await page.evaluate(
        ([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid]')?.getAttribute('data-testid'),
        [right(e) + seen / 2, all.y + all.height / 2],
      );
      expect(over).toBe('project-tabs-earlier');
      expect((await rect(tab(page, 'final-factory'))).x).toBeGreaterThan(right(all));
      // Back at the start no cover is left.
      await press(strip, earlier(page));
      await expect(strip).not.toHaveAttribute('data-cover', /.*/);
      // A wider part (a shorter last tab: 68 px of All projects beside the arrow at the end) is a name, and stays in sight.
      await widths(60);
      await press(strip, more(page));
      await expect(earlier(page)).toBeVisible();
      await expect(strip).not.toHaveAttribute('data-cover', /.*/);
    });

    test('a longer bar: a press stops at a tab\'s edge, and the current tab is brought clear of the arrows', async ({ page }) => {
      const gear = page.getByTestId('portal-settings-open');
      await signIn(page, ADMIN, ADMIN_PASSWORD);
      await tabsOf(page, { many: true });
      await reads(page);
      await openHub(page);
      await expect(tab(page, 'paper-kite')).toBeAttached();
      const strip = await phoneBar(page);
      const row = (await arrowsTakeNoRoom(page, strip)).row;

      // One press: the first tab that was out of sight stands whole beside the arrow at the left, and both arrows show.
      await press(strip, more(page));
      await expect(earlier(page)).toBeVisible();
      await expect(more(page)).toBeVisible();
      expect(Math.abs((await rect(tab(page, 'wingman'))).x - right(await rect(earlier(page))))).toBeLessThan(1);
      expect((await arrowsTakeNoRoom(page, strip)).row).toBe(row);
      // Focus on an arrow or the gear moves nothing by itself (with a scroll padding on the strip it did).
      const at = await strip.evaluate((e) => e.scrollLeft);
      await more(page).focus();
      await gear.focus();
      await page.waitForTimeout(300);
      expect(await strip.evaluate((e) => e.scrollLeft)).toBe(at);

      // A second press: the bar's end.
      await press(strip, more(page));
      await expect(more(page)).toHaveCount(0);
      expect(Math.abs((await rect(gear)).x - right(await rect(tab(page, 'add'))) - 2)).toBeLessThan(1);
      // Back one: the last tab that was out of sight at the left stands whole against the arrow at the right.
      await press(strip, earlier(page));
      await expect(more(page)).toBeVisible();
      expect(Math.abs(right(await rect(tab(page, 'wingman'))) - (await rect(more(page))).x)).toBeLessThan(1);

      // The current tab: opened while it is half under the arrow, it is brought whole between the arrows' places.
      await strip.evaluate((e) => (e.scrollLeft = 0));
      await expect(earlier(page)).toHaveCount(0);
      const m = await rect(more(page));
      const cut = await rect(tab(page, 'lens-scout'));
      const wingman = await rect(tab(page, 'wingman'));
      expect(right(cut)).toBeLessThanOrEqual(m.x + 0.5);
      expect(wingman.x).toBeGreaterThanOrEqual(m.x - 1.5);
      // Swiped 20 px by hand, Wingman's start shows beside the arrow: a press on it opens Wingman's page.
      await strip.evaluate((e) => (e.scrollLeft = 20));
      await tab(page, 'wingman').click({ position: { x: 5, y: 12 } });
      await expect(tab(page, 'wingman')).toHaveAttribute('aria-current', 'page');
      await pinWidths(page);
      await expect.poll(async () => Math.abs(right(await rect(tab(page, 'wingman'))) - (await rect(more(page))).x)).toBeLessThan(1);
      expect((await rect(tab(page, 'wingman'))).x).toBeGreaterThanOrEqual(right(await rect(earlier(page))) - 0.5);
    });
  });

  test("the picker shows the person's message as text and the reason as an aside under it", async ({ page }) => {
    const why = 'It could be about the landing page or the game.';
    await signIn(page, JUGGLER, JUGGLER_PASSWORD);
    await cellsUp(page);
    await reads(page);
    await page.route('**/api/master/route', (route) => route.fulfill({ json: { projects: [], sure: false, why, by: 'model' } }));
    await openHub(page);
    await say(page, 'change the trailer to the new cut');

    const panel = page.getByTestId('master-ask');
    await expect(panel).toBeVisible();
    const question = panel.locator('.master-ask-q');
    const quote = panel.getByTestId('master-ask-quote');
    const reason = panel.locator('.master-ask-why');
    await expect(question).toHaveText('Which project is this for?');
    await expect(quote).toHaveText('change the trailer to the new cut');
    // The reason as the router gave it: its own line, no brackets around it.
    await expect(reason).toHaveText(why);

    // The message: the page's text colour at the question's size, behind a rule; the reason dimmer and smaller.
    const text = await panel.evaluate((e) => {
      const probe = e.appendChild(document.createElement('span'));
      probe.style.color = 'var(--text)';
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    });
    expect(await style(quote, 'color')).toBe(text);
    expect(await style(reason, 'color')).not.toBe(text);
    const size = async (l: Locator) => parseFloat(await style(l, 'font-size'));
    expect(await size(quote)).toBeGreaterThanOrEqual(await size(question));
    expect(await size(reason)).toBeLessThan(await size(quote));
    expect(parseFloat(await style(quote, 'border-left-width'))).toBe(2);
    // Three lines in their order, none cut.
    const [q, m, r] = [await rect(question), await rect(quote), await rect(reason)];
    expect(bottom(q)).toBeLessThanOrEqual(m.y + 0.5);
    expect(bottom(m)).toBeLessThanOrEqual(r.y + 0.5);
    expect(await quote.evaluate((e) => e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight)).toBe(true);

    // Cancel has one place: the trailing end of the row it lands on (the projects' row where there is room, a row of
    // its own on a phone), after every project's button.
    const cancel = panel.getByRole('button', { name: 'Cancel', exact: true });
    const row = cancel.locator('xpath=..');
    const [c, w] = [await rect(cancel), await rect(row)];
    const inner = right(w) - parseFloat(await style(row, 'padding-right')) - parseFloat(await style(row, 'border-right-width'));
    expect(Math.abs(right(c) - inner)).toBeLessThanOrEqual(1);
    const last = await rect(panel.getByTestId('master-ask-wingman'));
    expect(c.y > last.y + 1 || c.x >= right(last)).toBe(true);
  });
});

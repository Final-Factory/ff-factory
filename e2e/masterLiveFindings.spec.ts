import type { Locator, Page } from '@playwright/test';
import { expect, isMobile, signIn, test } from './fixtures.ts';

// w8938: what a live probe's stills of the All projects view showed on Ben's portal: on a phone a toast lay over the
// message box and the tab strip cut "Wingman" to "W" with no sign of more; in the "Which project is this for?" panel the
// person's own message was the reason's grey and smaller than it; and the first load said "Reading your projects…" in
// both panes beside a project that had already answered.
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

/** Every project's read answers an idle orchestrator and nothing else, once `held[project]` (if any) lets it. */
const reads = (page: Page, held: Record<string, Promise<void>> = {}) =>
  page.route(/\/api\/for-me/, async (route) => {
    const project = projectOf(route.request().url());
    await held[project];
    await route.fulfill({ json: { project, orchestrator: { id: 'o', status: 'idle' }, chat: [], cards: [], recent: [] } }).catch(() => {});
  });

/** The tab bar as Ben's reads: All projects, Final Factory, Lens Scout, Wingman, two of them with a count. */
const fourTabs = (page: Page) =>
  page.route('**/api/projects', async (route) => {
    const res = await route.fetch();
    const j = (await res.json()) as { projects: { id: string; name: string; role: string; path: string; waiting?: number }[] };
    const i = j.projects.findIndex((p) => p.id === 'wingman');
    j.projects.splice(i < 0 ? j.projects.length : i, 0, { id: 'lens-scout', name: 'Lens Scout', role: 'member', path: '/p/lens-scout/' });
    for (const p of j.projects) p.waiting = p.id === 'final-factory' ? 3 : p.id === 'wingman' ? 2 : 0;
    await route.fulfill({ response: res, json: j });
  });

const openHub = async (page: Page) => {
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  await expect(page.getByTestId('master-view')).toBeVisible();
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
    await reads(page);
    await page.route('**/api/master/route', (route) => route.fulfill({ json: { projects: ['final-factory', 'wingman'], sure: true, why: '', by: 'model' } }));
    await page.route(/\/api\/sessions\/o\/message/, (route) =>
      route.fulfill({ json: { note: `Sent to your orchestrator in ${projectOf(route.request().url()) === 'wingman' ? 'Wingman' : 'Final Factory'}.` } }),
    );
    await openHub(page);
    await expect(page.getByTestId('master-project-wingman')).toHaveAttribute('title', /your orchestrator idle/);
    await say(page, 'ship the fix tonight');

    const toasts = page.getByTestId('master-view').locator('.toast');
    await expect(toasts).toHaveCount(2);
    // Each pops in over 0.2 s: measure where it comes to rest.
    await toasts.last().evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)));
    const composer = page.locator('.master-composer');
    const view = page.viewportSize()!;
    for (const [i, toast] of (await toasts.all()).entries()) {
      const t = await rect(toast);
      if (!isMobile(page)) {
        // As it was: the foot's right corner, 16 px in.
        expect(view.width - right(t)).toBeLessThan(17);
        expect(view.height - bottom(t)).toBeLessThan(120);
        expect(t.y).toBeGreaterThan(view.height / 2);
        continue;
      }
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
    // A project's own page (no switch): its toasts start under the tab bar.
    await page.getByTestId('project-tab-final-factory').click();
    await expect(page.getByTestId('master-view')).toHaveCount(0);
    const place = page.locator('.toasts').first();
    const bar = await rect(page.getByTestId('project-tabs'));
    const top = await place.evaluate((e) => e.getBoundingClientRect().top);
    expect(top).toBeGreaterThanOrEqual(bottom(bar));
    expect(top - bottom(bar)).toBeLessThan(24);
  });

  test('the tab strip shows there is more, and the Settings gear stays in sight', async ({ page }) => {
    const strip = page.getByTestId('project-tabs');
    const gear = page.getByTestId('portal-settings-open');
    const last = page.getByTestId('project-tab-wingman');
    const fits = () => strip.evaluate((e) => e.scrollWidth <= e.clientWidth);
    /** What ProjectTabs does for the current tab when the bar is drawn. */
    const bring = (l: Locator) => l.evaluate((e) => e.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    const toEnd = () => strip.evaluate((e) => (e.scrollLeft = e.scrollWidth));

    // Who manages the portal: four tabs, a "+" and the gear.
    await signIn(page, ADMIN, ADMIN_PASSWORD);
    await fourTabs(page);
    await reads(page);
    await openHub(page);
    await expect(last).toBeAttached();
    if (!isMobile(page)) {
      // A desktop's bar fits: the gear at the bar's end as it was (the bar's 8 px of padding), nothing scrolls.
      expect(await fits()).toBe(true);
      const [g, s] = [await rect(gear), await rect(strip)];
      expect(Math.abs(right(s) - right(g) - 8)).toBeLessThan(1);
      await expect(gear).toContainText('Settings');
      // The same bar at a phone's width, for the rest of this test.
      await page.setViewportSize({ width: 390, height: 700 });
    }
    expect(await fits()).toBe(false);
    const width = page.viewportSize()!.width;
    const pinned = async () => {
      const g = await rect(gear);
      expect(g.x).toBeGreaterThanOrEqual(0);
      expect(right(g)).toBeLessThanOrEqual(width + 0.5);
      return g;
    };
    // At rest the gear is on the screen though the row is wider than it, and the fade is the gear's, not the strip's.
    await strip.evaluate((e) => (e.scrollLeft = 0));
    await pinned();
    expect(await style(strip, 'display', '::after')).toBe('none');
    expect(await style(gear, 'width', '::before')).toBe('24px');
    // It stops at the bar's content edge: what is left of the screen to its right is the bar's padding, painted over.
    expect(width - right(await rect(gear))).toBeLessThanOrEqual(8.5);
    expect(await style(gear, 'box-shadow')).not.toBe('none');
    // A tab brought into view stops clear of the gear and its fade.
    await bring(last);
    let g = await pinned();
    expect(right(await rect(last))).toBeLessThanOrEqual(g.x - 24 + 0.5);
    // The strip's end: the last tab and the "+" whole, the fade over empty bar.
    await toEnd();
    g = await pinned();
    const add = await rect(page.getByTestId('project-tab-add'));
    expect(right(add)).toBeLessThanOrEqual(g.x - 24 + 0.5);
    expect((await rect(last)).x).toBeGreaterThanOrEqual(0);
    await expect(gear).toBeVisible();

    // A member: no gear, so the strip's own fade says more lies to the right.
    await page.context().clearCookies();
    await signIn(page, JUGGLER, JUGGLER_PASSWORD);
    await openHub(page);
    await expect(last).toBeAttached();
    await expect(gear).toHaveCount(0);
    expect(await fits()).toBe(false);
    expect(await style(strip, 'position', '::after')).toBe('sticky');
    expect(await style(strip, 'width', '::after')).toBe('24px');
    expect(await style(strip, 'background-image', '::after')).toContain('gradient');
    expect(await style(strip, 'pointer-events', '::after')).toBe('none');
    // More to the right at rest: the last tab runs off the screen. Brought into view it is whole and clear of the fade,
    // and at the strip's end the fade lies after it, over empty bar.
    expect(right(await rect(last))).toBeGreaterThan(width);
    await bring(last);
    expect(right(await rect(last))).toBeLessThanOrEqual(width - 24 + 0.5);
    await toEnd();
    expect(right(await rect(last))).toBeLessThanOrEqual(width - 24 + 0.5);
    expect((await rect(last)).x).toBeGreaterThanOrEqual(0);
  });

  test("the picker shows the person's message as text and the reason as an aside under it", async ({ page }) => {
    const why = 'It could be about the landing page or the game.';
    await signIn(page, JUGGLER, JUGGLER_PASSWORD);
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
  });

  test('the first load names the project it still waits for, in both panes', async ({ page }) => {
    let answerFinalFactory!: () => void;
    let answerWingman!: () => void;
    const held = {
      'final-factory': new Promise<void>((r) => (answerFinalFactory = r)),
      wingman: new Promise<void>((r) => (answerWingman = r)),
    };
    await signIn(page, JUGGLER, JUGGLER_PASSWORD);
    await reads(page, held);
    await openHub(page);

    const chat = page.getByTestId('master-reading');
    const waiting = page.getByTestId('master-none');
    /** Both panes say `line`: side by side on a desktop, behind the Chat / Waiting switch on a phone. */
    const bothSay = async (line: string) => {
      await expect(chat).toHaveText(line);
      if (isMobile(page)) await page.getByTestId('master-waiting-switch').click();
      await expect(waiting).toContainText(line);
      if (isMobile(page)) await page.getByRole('tab', { name: 'Chat' }).click();
    };
    // Nobody has answered: nobody can be named.
    await bothSay('Reading your projects…');
    await expect(page.getByTestId('master-project-wingman')).toHaveAttribute('title', 'Wingman: reading…');

    // One has: the wait names the other, and its grey dot says so too.
    answerFinalFactory();
    await bothSay('Reading Wingman…');
    await expect(page.getByTestId('master-project-final-factory')).toHaveAttribute('title', 'Final Factory: your orchestrator idle');
    await expect(page.getByTestId('master-project-wingman')).toHaveAttribute('title', 'Wingman: reading…');

    // Both have: the chat's first screen, and a Waiting list that no longer reads.
    answerWingman();
    await expect(page.getByTestId('master-empty')).toBeVisible();
    await expect(chat).toHaveCount(0);
    await expect(page.getByTestId('master-project-wingman')).toHaveAttribute('title', 'Wingman: your orchestrator idle');
    if (isMobile(page)) await page.getByTestId('master-waiting-switch').click();
    await expect(waiting).not.toContainText('Reading');
  });
});

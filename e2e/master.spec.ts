import { BOX, boxText, expect, expectNoHorizontalOverflow, signIn, test } from './fixtures.ts';
import { fakeVoice } from './voice.ts';

// Logins of e2e/server.ts (importing it would start a server).
const OUTSIDER = 'outsider';
const OUTSIDER_PASSWORD = 'e2e-password-864';
const JUGGLER = 'juggler';
const JUGGLER_PASSWORD = 'e2e-password-357';

/**
 * w8925 (docs/master-view.md): "All projects", one chat and one Waiting list across the projects a login holds. Juggler
 * holds Final Factory and Wingman (whose cell does not run in e2e): the view opens in the page, says Wingman is not
 * running, sends the person's words to their own orchestrator in the project they pick, and gives back the project's page
 * with no load.
 */
test('a login of two projects opens All projects, sends to one, and goes back without a load', async ({ page }) => {
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await expect(page.locator('.sidebar')).toBeAttached();
  await page.evaluate(() => ((window as unknown as { stayed?: number }).stayed = 1));
  const loads: string[] = [];
  page.on('load', () => loads.push(page.url()));

  await page.getByTestId('project-tab-all').click();
  const view = page.getByTestId('master-view');
  await expect(view).toBeVisible();
  await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('project-tab-final-factory')).not.toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('master-project-wingman')).toHaveClass(/down/);
  // w8929: the box is the shared composer (the mic, images, replies), with a "To" chip for the project.
  const composer = page.locator('.master-composer');
  await expect(composer.getByRole('button', { name: 'Dictate' })).toBeVisible();
  await expect(page.getByTestId('master-to').locator('option[value="wingman"]')).toHaveAttribute('disabled', '');

  const words = `master view e2e ${Date.now()}`;
  await page.getByTestId('master-to').selectOption('final-factory');
  await composer.locator('.composer-input').fill(words);
  await composer.getByRole('button', { name: 'Send', exact: true }).click();
  // w8938: the words are in the chat at once (on their way, then the project's own line), so the "Sent to" note under the
  // box is kept for a message the router placed: with "To" set, the line itself says where it went.
  await expect(page.getByTestId('master-lines').locator('[data-testid="master-pending"], [data-testid^="master-line-final-factory-"]', { hasText: words }).first()).toBeVisible();
  // The words come back as the person's own line in that project's chat, labelled with it.
  const line = page.getByTestId('master-lines').locator('[data-testid^="master-line-final-factory-"]', { hasText: words });
  await expect(line).toBeVisible({ timeout: 15_000 });
  await expect(line.locator('.master-sent-to')).toContainText('Final Factory');
  await expect(page.getByTestId('master-pending')).toHaveCount(0);
  await expect(page.getByTestId('master-sent')).toHaveCount(0);

  // Final Factory's tab brings back its page as it was.
  await page.getByTestId('project-tab-final-factory').click();
  await expect(view).toHaveCount(0);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.getByTestId('project-tab-final-factory')).toHaveAttribute('aria-current', 'page');
  expect(await page.evaluate(() => (window as unknown as { stayed?: number }).stayed)).toBe(1);
  expect(loads, 'no page load').toEqual([]);
});

/**
 * w8938: the view is kept for the browser tab, so a reload comes back to it. A load that goes somewhere (a link followed
 * in this tab, a typed address, a notification that opens the page) and a notification tapped while the view is open show
 * their target: until now the view stayed on top of it, and the tap or the link showed nothing.
 */
test('All projects comes back after a reload, and gives way to a tapped notification or a link', async ({ page }) => {
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await expect(page.locator('.sidebar')).toBeAttached();
  const view = page.getByTestId('master-view');
  await page.getByTestId('project-tab-all').click();
  await expect(view).toBeVisible();

  await page.reload();
  await expect(view).toBeVisible();
  await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');

  // What the service worker posts to this project's page when its notification is tapped (web/public/sw.js). The page
  // listens once it has asked for its service worker, so the tap is tried until it is heard.
  await expect(async () => {
    await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'navigate', hash: '#/waiting' } })));
    await expect(view).toHaveCount(0, { timeout: 500 });
  }).toPass({ timeout: 7000 });
  await expect(page).toHaveURL(/#\/waiting$/);
  await expect(page.getByTestId('project-tab-final-factory')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.sidebar')).toBeVisible();

  // A link to a page of the project, followed in this tab while the view is open.
  await page.getByTestId('project-tab-all').click();
  await expect(view).toBeVisible();
  await page.goto('about:blank');
  await page.goto('/#/orchestrator');
  await expect(page.getByTestId('project-tab-final-factory')).toHaveAttribute('aria-current', 'page');
  await expect(view).toHaveCount(0);
  await expect(page.locator('.sidebar')).toBeVisible();
  // The view is closed for the tab now: a reload stays on the link's target.
  await page.reload();
  await expect(page.getByTestId('project-tab-final-factory')).toHaveAttribute('aria-current', 'page');
  await expect(view).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('ffsb.master.open'))).toBeNull();
});

test('a login of one project sees no All projects, and its router names only that project', async ({ page }) => {
  await signIn(page, OUTSIDER, OUTSIDER_PASSWORD);
  await page.goto('/');
  await expect(page).toHaveURL(/\/p\/wingman\/$/);
  await expect(page.getByTestId('project-tab-all')).toHaveCount(0);
  const r = await page.request.post('/api/master/route', { data: { text: 'work on Final Factory please', recent: { 'final-factory': ['secret title'] } } });
  expect(r.status()).toBe(200);
  const a = (await r.json()) as { projects: string[]; by: string };
  expect(a.projects).toEqual(['wingman']);
  expect(a.by).toBe('only');
  // Final Factory's for-me is not theirs to read.
  expect((await page.request.get('/api/for-me')).status()).toBe(403);
});

/**
 * w8929: the master chat's box is the shared composer, so its mic dictates like every chat's: the recording bar opens and
 * the words land in the box for review (the browser engine, scripted by e2e/voice.ts). No sideways scroll at any width.
 */
test('the All projects box dictates with the chat mic', async ({ page, browserName }) => {
  await page.addInitScript(fakeVoice, { fakeAudio: browserName === 'webkit' });
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  const composer = page.locator('.master-composer');
  const mic = composer.getByRole('button', { name: 'Dictate' });
  await mic.click();
  const bar = composer.locator('.dictation-bar');
  await expect(bar).toBeVisible();
  await expect(composer.getByRole('button', { name: 'Stop dictation' })).toHaveAttribute('aria-pressed', 'true');
  const words = `renew the domain ${Date.now()}`;
  await page.evaluate((t) => (window as unknown as { __speech: { say(t: string, f: boolean): void } }).__speech.say(t, true), words);
  await bar.getByRole('button', { name: 'Done' }).click();
  await expect(bar).toBeHidden();
  await expect.poll(() => boxText(composer.locator(BOX))).toContain(words);
  await expectNoHorizontalOverflow(page);
});

/**
 * w8929 round 2: the chat reads like the project chat. A project's name heads its run of messages, not every line; the
 * hub's For you flag (shared/forMe.ts strips the mark from the text) shows as the tag; Reply floats on the message, as
 * in the project chat, and locks the box's "To" to that project.
 */
test.describe('the All projects chat (routed for-me)', () => {
  // The service worker answers /api/for-me before page.route sees it on WebKit.
  test.use({ serviceWorkers: 'block' });
test('the All projects chat names a speaker once per run, shows For you, and replies to the project', async ({ page }) => {
  const t0 = Date.parse('2026-12-09T19:40:00Z');
  const at = (min: number) => new Date(t0 + min * 60_000).toISOString();
  const FF = [
    { seq: 1, at: at(0), from: 'orchestrator', text: 'First from Final Factory.' },
    { seq: 2, at: at(1), from: 'orchestrator', text: 'Second from Final Factory, same run.' },
    { seq: 3, at: at(3), from: 'orchestrator', forYou: true, text: 'Shall I renew the domain?' },
  ];
  await page.route(/\/api\/for-me/, (route) => {
    const u = new URL(route.request().url());
    const after = Number(u.searchParams.get('after') ?? 0);
    const wg = u.pathname.includes('/p/wingman/');
    return route.fulfill({ json: { project: wg ? 'wingman' : 'final-factory', orchestrator: { id: 'o', status: 'idle' }, chat: wg ? [] : FF.filter((l) => l.seq > after), cards: [], recent: [] } });
  });
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  const first = page.getByTestId('master-line-final-factory-1');
  const second = page.getByTestId('master-line-final-factory-2');
  const third = page.getByTestId('master-line-final-factory-3');
  await expect(third).toBeVisible();
  await expect(first.locator('.master-speaker')).toContainText('Final Factory');
  await expect(second.locator('.master-speaker')).toHaveCount(0);
  await expect(third.getByTestId('for-you-tag')).toHaveText('For you');
  await expect(first.getByTestId('for-you-tag')).toHaveCount(0);

  await third.hover();
  if (await third.getByRole('button', { name: 'Reply in Final Factory' }).isHidden()) await third.locator('.md').click();
  await third.getByRole('button', { name: 'Reply in Final Factory' }).click();
  await expect(page.getByTestId('master-to')).toBeDisabled();
  await expect(page.getByTestId('master-to')).toHaveValue('final-factory');
  await expectNoHorizontalOverflow(page);
});

/**
 * w8938 (ben: "fast, smooth"): the person's message is in the chat the moment they send it, saying what is happening to it
 * (which project is worked out, then sending, then sent), and gives way to its own line when the project's chat shows it.
 * While that orchestrator works a row says so, and the project is read about every second instead of every 4 seconds, so
 * the answer is on screen when it is written. Every step is held here until the test lets it go.
 */
test('a message shows at once, says where it goes, and its answer does not wait for the 4 second round', async ({ page }) => {
  const t0 = Date.now() - 20 * 60_000;
  const ff: { seq: number; at: string; from: string; text: string }[] = [{ seq: 1, at: new Date(t0).toISOString(), from: 'orchestrator', text: 'Earlier from Final Factory.' }];
  let status = 'idle';
  const readsAtWork: number[] = [];
  await page.route(/\/api\/for-me/, (route) => {
    const u = new URL(route.request().url());
    const after = Number(u.searchParams.get('after') ?? 0);
    const wg = u.pathname.includes('/p/wingman/');
    if (!wg && status === 'running') readsAtWork.push(Date.now());
    return route.fulfill({ json: { project: wg ? 'wingman' : 'final-factory', orchestrator: { id: 'o', status: wg ? 'idle' : status }, chat: wg ? [] : ff.filter((l) => l.seq > after), cards: [], recent: [] } });
  });
  const gate = () => {
    let open!: () => void;
    const wait = new Promise<void>((r) => (open = r));
    return { wait, open };
  };
  const routed = gate();
  const posted = gate();
  const words = `make the settings button a gear ${Date.now()}`;
  await page.route('**/api/master/route', async (route) => {
    await routed.wait;
    await route.fulfill({ json: { projects: ['final-factory'], sure: true, why: 'it names the portal’s settings', by: 'model' } });
  });
  await page.route('**/api/sessions/o/message', async (route) => {
    await posted.wait;
    ff.push({ seq: 2, at: new Date().toISOString(), from: 'person', text: words });
    status = 'running';
    await route.fulfill({ json: {} });
  });
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  await expect(page.getByTestId('master-line-final-factory-1')).toBeVisible();
  await expect(page.getByTestId('master-working')).toHaveCount(0);

  const composer = page.locator('.master-composer');
  await composer.locator('.composer-input').fill(words);
  await composer.getByRole('button', { name: 'Send', exact: true }).click();
  // At once, while the router still thinks: the words, and what is happening to them.
  const pending = page.getByTestId('master-pending');
  await expect(pending).toContainText(words);
  const state = page.getByTestId('master-pending-state');
  await expect(state).toHaveText('Working out which project…');
  await expect.poll(() => boxText(composer.locator(BOX))).toBe('');
  routed.open();
  await expect(state).toHaveText('Sending to Final Factory…');
  await expectNoHorizontalOverflow(page);
  posted.open();
  // Its own line takes its place: one copy of the words, never two.
  const line = page.getByTestId('master-line-final-factory-2');
  await expect(line).toContainText(words);
  await expect(pending).toHaveCount(0);
  await expect(page.getByTestId('master-lines').getByText(words)).toHaveCount(1);
  await expect(page.getByTestId('master-sent')).toContainText('Sent to Final Factory: it names the portal’s settings');
  await expect(page.getByTestId('master-working')).toHaveText('Final Factory is working');

  // While it works the project is read at the quick pace: three reads, none a 4 second round apart.
  await expect.poll(() => readsAtWork.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
  const gaps = readsAtWork.slice(1).map((t, i) => t - readsAtWork[i]!);
  expect(Math.max(...gaps), `the reads while it works came ${gaps.join(', ')} ms apart`).toBeLessThan(3000);
  ff.push({ seq: 3, at: new Date().toISOString(), from: 'orchestrator', text: 'On it: filed as a request.' });
  status = 'idle';
  await expect(page.getByTestId('master-line-final-factory-3')).toBeVisible();
  await expect(page.getByTestId('master-working')).toHaveCount(0);
});
});

// The portal's admin of e2e/server.ts: holds every project, the hub's as owner, so it gets the portal choice.
const ADMIN = 'boss';
const ADMIN_PASSWORD = 'e2e-password-975';
/** The message Ben got a "Which project?" panel for, live (w8936). */
const BENS = "I'd like the agents to use my Google Ultra subscription instead of the Antigravity API, so we stop paying for the API key and they sign in with my account the way the Claude ones do.";

/**
 * w8936 (ben: "you have UI bugs"): a message about setting up the portal goes to the hub with no panel; when the panel does
 * ask, the portal is a choice of its own, recommended when the router leans that way, no project is the highlighted default,
 * and the reason and the whole message show, wrapped. Nothing is sent: the panel is cancelled.
 */
test.describe('w8936 panel', () => {
// The router's answer is stubbed in the page; a service worker would answer around the stub in WebKit.
test.use({ serviceWorkers: 'block' });
test('a portal message goes to the hub; the panel offers the portal and shows the whole message', async ({ page }, testInfo) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  const r = await page.request.post('/api/master/route', { data: { text: BENS, recent: {} } });
  expect(r.status()).toBe(200);
  const a = (await r.json()) as { projects: string[]; sure: boolean; by: string; portal?: string };
  expect(a).toMatchObject({ projects: ['final-factory'], sure: true, by: 'portal', portal: 'final-factory' });
  // The read-only check an orchestrator runs as its person (portal_action GET) answers the same.
  const g = await page.request.get(`/api/master/route?text=${encodeURIComponent(BENS)}`);
  expect(((await g.json()) as { quick: { projects: string[] } }).quick.projects).toEqual(['final-factory']);

  // A message the router is not sure of, leaning to the portal: the panel.
  await page.route('**/api/master/route', (route) =>
    route.fulfill({ json: { projects: [], sure: false, why: 'Sounds like portal-wide agent setup, or it could be for Wingman.', by: 'model', portal: 'final-factory' } }),
  );
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  const composer = page.locator('.master-composer');
  await composer.locator('.composer-input').fill(BENS);
  await composer.getByRole('button', { name: 'Send', exact: true }).click();
  const ask = page.getByTestId('master-ask');
  await expect(ask).toBeVisible();
  const portal = page.getByTestId('master-ask-portal');
  await expect(portal).toHaveText(/All projects \(the portal\)/);
  await expect(portal).toHaveClass(/btn-primary/);
  const projects = ask.locator('[data-testid^="master-ask-"]:not([data-testid="master-ask-portal"]):not([data-testid="master-ask-quote"])');
  // Wingman's cell does not run in e2e, so the panel offers Final Factory only: still a plain choice, never the default.
  expect(await projects.count()).toBeGreaterThan(0);
  for (const b of await projects.all()) await expect(b).not.toHaveClass(/btn-primary/);
  // The whole message, not a glance cut with "…".
  await expect(page.getByTestId('master-ask-quote')).toHaveText(BENS);
  await expect(ask).toContainText('Sounds like portal-wide agent setup, or it could be for Wingman.');
  await expectNoHorizontalOverflow(page);
  const still = await ask.screenshot();
  await testInfo.attach('w8936-panel', { body: still, contentType: 'image/png' });
  await page.screenshot({ path: testInfo.outputPath('w8936-panel-page.png') });
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toHaveCount(0);
});

/**
 * w8938: a pick in the panel is answered at once. The panel closes and the message shows as on its way while it is sent;
 * a send that fails brings the panel back with the message kept, and says why.
 */
test('a pick closes the panel at once, and a send that fails brings it back', async ({ page }) => {
  const ff: { seq: number; at: string; from: string; text: string }[] = [];
  await page.route(/\/api\/for-me/, (route) => {
    const u = new URL(route.request().url());
    const after = Number(u.searchParams.get('after') ?? 0);
    const wg = u.pathname.includes('/p/wingman/');
    return route.fulfill({ json: { project: wg ? 'wingman' : 'final-factory', orchestrator: { id: 'o', status: 'idle' }, chat: wg ? [] : ff.filter((l) => l.seq > after), cards: [], recent: [] } });
  });
  await page.route('**/api/master/route', (route) => route.fulfill({ json: { projects: [], sure: false, why: 'It could be for either.', by: 'model' } }));
  const words = `tidy the release notes ${Date.now()}`;
  let fail = true;
  let open!: () => void;
  const posted = new Promise<void>((r) => (open = r));
  await page.route('**/api/sessions/o/message', async (route) => {
    if (fail) return route.fulfill({ status: 503, json: { error: 'the project is restarting' } });
    await posted;
    ff.push({ seq: 1, at: new Date().toISOString(), from: 'person', text: words });
    await route.fulfill({ json: {} });
  });
  await signIn(page, JUGGLER, JUGGLER_PASSWORD);
  await page.goto('/');
  await page.getByTestId('project-tab-all').click();
  const composer = page.locator('.master-composer');
  await composer.locator('.composer-input').fill(words);
  await composer.getByRole('button', { name: 'Send', exact: true }).click();
  const ask = page.getByTestId('master-ask');
  await expect(ask).toBeVisible();
  // Nothing is on its way while the panel asks.
  await expect(page.getByTestId('master-pending')).toHaveCount(0);

  // The send fails: the panel is back with the message, and a note says why.
  await page.getByTestId('master-ask-final-factory').click();
  // The view draws its own notes: the project's page, with the app's, is hidden under it.
  await expect(page.getByTestId('master-view').getByText('Not sent: the project is restarting')).toBeVisible();
  await expect(ask).toBeVisible();
  await expect(page.getByTestId('master-ask-quote')).toHaveText(words);
  await expect(page.getByTestId('master-pending')).toHaveCount(0);

  // The send is held: the panel is gone at once and the message is on its way.
  fail = false;
  await page.getByTestId('master-ask-final-factory').click();
  await expect(ask).toHaveCount(0);
  await expect(page.getByTestId('master-pending')).toContainText(words);
  await expect(page.getByTestId('master-pending-state')).toHaveText('Sending to Final Factory…');
  open();
  await expect(page.getByTestId('master-line-final-factory-1')).toContainText(words);
  await expect(page.getByTestId('master-pending')).toHaveCount(0);
  // A message the person placed themselves needs no "Sent to" note: its line says where it went.
  await expect(page.getByTestId('master-sent')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});
});

import type { Page } from '@playwright/test';
import { expect, isMobile, openPortalSettings, signIn, test, uniqDigits } from './fixtures.ts';

// Logins of e2e/server.ts (importing it would start a server).
const OUTSIDER = 'outsider';
const OUTSIDER_PASSWORD = 'e2e-password-864';
const ADMIN = 'boss';
const ADMIN_PASSWORD = 'e2e-password-975';

/**
 * w8913 (docs/multi-project.md, docs/identity.md "Projects and grants"): a login of another project only (outsider,
 * Wingman, e2e/server.ts) opens Final Factory's page and sees its own projects, never the app; Final Factory's people
 * never name it.
 */
test('a login without the Final Factory grant goes to its one project, and sees nothing of Final Factory', async ({ page }) => {
  await signIn(page, OUTSIDER, OUTSIDER_PASSWORD);
  await page.goto('/');
  // Its one project is Wingman: the hub's root sends it there at once.
  await expect(page).toHaveURL(/\/p\/wingman\/$/);
  await expect(page.locator('.sidebar')).toHaveCount(0);
  expect((await page.request.get('/api/state')).status()).toBe(403);
  const me = (await (await page.request.get('/api/me')).json()) as { role?: string; projects: { id: string }[] };
  expect(me.role).toBeUndefined();
  expect(me.projects.map((p) => p.id)).toEqual(['wingman']);
});

test("Final Factory's people never name a login of another project", async ({ authed: page }) => {
  const vault = (await (await page.request.get('/api/vault')).json()) as { people: { userId: string }[] };
  expect(vault.people.map((p) => p.userId)).toContain('tester');
  expect(vault.people.map((p) => p.userId)).not.toContain('outsider');
  // The owner is not the admin here: the People page is the admin's alone.
  expect((await page.request.get('/api/admin/people')).status()).toBe(403);
});

/** w8913 (S2b): stills of the tab bar for review, written only when TABS_SHOTS names a folder. */
async function still(page: Page, name: string) {
  const dir = process.env.TABS_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/tabs-${name}-${isMobile(page) ? 'phone' : 'desktop'}.png`, animations: 'disabled' });
}

/** w8913 (S2b, docs/multi-project.md §8): the admin holds every project, so its page has a tab for each, its own lit. */
test('a login with two or more projects sees the tab bar, the current project lit', async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  await page.goto('/');
  await expect(page.locator('.sidebar')).toBeAttached();
  const bar = page.getByTestId('project-tabs');
  await expect(bar).toBeVisible();
  // The first two: the test that adds a project may run beside this one in another browser.
  await expect(bar.locator('a.project-tab').nth(0)).toHaveText('Final Factory', { useInnerText: true });
  // w8984: Wingman has no cell in e2e, so its tab also says "not running".
  await expect(bar.locator('a.project-tab').nth(1).locator('.project-tab-name')).toHaveText('Wingman');
  await expect(bar.getByTestId('project-tab-add')).toBeVisible();
  await expect(bar.getByTestId('project-tab-final-factory')).toHaveAttribute('aria-current', 'page');
  await expect(bar.getByTestId('project-tab-final-factory')).toHaveAttribute('href', '/');
  await expect(bar.getByTestId('project-tab-wingman')).toHaveAttribute('href', '/p/wingman/');
  await expect(bar.getByTestId('project-tab-wingman')).not.toHaveAttribute('aria-current', 'page');
  // Final Factory's page keeps its name under the bar.
  await expect(page.locator('.sidebar .brand-name')).toHaveText('Ryding Factory');
  await still(page, 'admin-ff');
});

test('a login with one project sees no tab bar', async ({ page }) => {
  await signIn(page, OUTSIDER, OUTSIDER_PASSWORD);
  await page.goto('/');
  await expect(page).toHaveURL(/\/p\/wingman\/$/);
  await expect(page.getByTestId('project-down')).toBeVisible();
  await expect.poll(async () => (await (await page.request.get('/api/projects')).json()).projects.length).toBe(1);
  // w8984: its one way on is the app's own button, never the browser's; no All projects or Portal settings to go to.
  const down = page.getByTestId('project-down');
  await expect(down.getByTestId('project-down-signout')).toHaveClass(/btn-outline/);
  await expect(down.getByTestId('project-down-all')).toHaveCount(0);
  await expect(down.getByTestId('project-down-settings')).toHaveCount(0);
  await expect(down.getByTestId('project-down-why')).toHaveText("The portal's admin can start it.");
  await expect(page.getByTestId('project-tabs')).toHaveCount(0);
  await expect(down.getByTestId('project-down-start')).toHaveCount(0);
  expect((await page.request.post('/api/projects/wingman/start', { data: {} })).status()).toBe(403);
  await still(page, 'member-one');
});

// The server's answers are played here: nothing in e2e takes a start request, and one left waiting would show in other tests.
test('an owner starts a stopped project from its page, and reads why when it fails (w11544)', async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  // The real route first: Wingman has no portal on this server, so there is nothing to start.
  const real = await page.request.post('/api/projects/wingman/start', { data: {} });
  expect(real.status()).toBe(409);
  expect((await real.json()).error).toBe('its portal does not run on this server');
  let view: object = { canStart: true };
  let asked = 0;
  await page.route('**/api/projects/wingman/start', async (route) => {
    if (route.request().method() === 'POST') {
      asked++;
      view = { canStart: false, starting: true };
    }
    await route.fulfill({ json: view });
  });
  await page.goto('/p/wingman/');
  const start = page.getByTestId('project-down-start');
  await expect(start).toHaveText('Start');
  await still(page, 'admin-start');
  await start.click();
  await expect(start).toHaveText('Starting…');
  await expect(start).toBeDisabled();
  expect(asked).toBe(1);
  view = { canStart: true, failed: 'it did not answer within 2 minutes' };
  await expect(page.getByTestId('project-down-failed')).toHaveText('It did not start: it did not answer within 2 minutes', { timeout: 15_000 });
  await expect(start).toBeEnabled();
  await still(page, 'admin-start-failed');
});

// Until the hub proxies a cell (S2, the cell stage), every project but Final Factory answers "not running" (server/index.ts).
test("a project's tab opens its own page, which says when the project is not running", async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  // A hidden page's socket is closed: one socket at a time. Counted in the page as each socket is made: close() marks a socket
  // closing at once, while Playwright's own 'close' event waits for the server's answer, so on a loaded runner a tab
  // switched back within it read as two (w11144, CI run 51649002071).
  await page.addInitScript(() => {
    const w = window as unknown as { mostSockets: number };
    const made: WebSocket[] = [];
    w.mostSockets = 0;
    window.WebSocket = class extends WebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        made.push(this);
        w.mostSockets = Math.max(w.mostSockets, made.filter((s) => s.readyState <= WebSocket.OPEN).length);
      }
    };
  });
  await page.goto('/');
  await expect(page.locator('.sidebar')).toBeAttached();
  await expect(page.locator('.transcript')).toBeAttached();
  await expect(page.locator('.transcript-loading')).toHaveCount(0);
  // w8913 (ben: "when i click a tab the whole app seems to reload"): a tab switches in the page, never loads it again.
  await page.evaluate(() => ((window as unknown as { stayed: number }).stayed = 1));
  const loads: string[] = [];
  page.on('load', () => loads.push(page.url()));
  // w8989: Final Factory's page stays mounted, hidden, while another tab is up: the very same sidebar comes back.
  await page.evaluate(() => ((document.querySelector('.sidebar') as unknown as { kept: number }).kept = 1));
  await page.getByTestId('project-tab-wingman').click();
  await expect(page).toHaveURL(/\/p\/wingman\/$/);
  await expect(page.locator('.project-page[data-project="final-factory"] .sidebar'), "Final Factory's page kept, hidden").toBeHidden();
  await expect(page.locator('.project-page[data-project="final-factory"] .sidebar')).toHaveCount(1);
  const down = page.getByTestId('project-down');
  await expect(down).toBeVisible();
  await expect(down.locator('h1')).toHaveText('Wingman is not running', { useInnerText: true });
  await expect(page.getByTestId('project-tab-wingman')).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveTitle('Ryding Factory for Wingman');
  await still(page, 'admin-wingman');
  // w8984: never a dead end. The admin goes back to All projects, or to Portal settings, which says why the project is down
  // and where it runs; Sign out stays, quieter.
  await expect(down.getByTestId('project-down-signout')).toHaveClass(/btn-ghost/);
  await expect(down.getByTestId('project-down-why')).toContainText('If it stays down, Portal settings, under Projects, names the computer that runs it');
  await down.getByTestId('project-down-settings').click();
  await expect(page.getByTestId('portal-settings')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('portal-settings')).toHaveCount(0);
  // Portal settings open over All projects (web/src/master.ts); the tab leads back to the card.
  await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('project-tab-wingman').click();
  await down.getByTestId('project-down-all').click();
  await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
  // Go back to Wingman so the next step tests returning across projects (/p/wingman/ → /) from the kept page cache.
  await page.getByTestId('project-tab-wingman').click();
  await expect(down).toBeVisible();
  // Back to Final Factory by its tab: its chat is drawn at once from what the page kept, never "Loading the conversation…"
  // again (stills of the live tabs probe on 0e5c88a showed it on every return), and its newest events are fetched behind it.
  await page.evaluate(() => {
    const w = window as unknown as { sawLoading?: boolean };
    w.sawLoading = false;
    new MutationObserver(() => {
      if (document.querySelector('.transcript-loading')) w.sawLoading = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
  const refetched = page.waitForRequest((r) => /\/api\/sessions\/[^/]+\/events\?limit=/.test(r.url()));
  // And its page is drawn in the same task as the click, from what the page kept of it: the live probe on 3c0d870 showed
  // it up 330-400 ms after the click, the boot's wait for its saved copy in IndexedDB. IndexedDB is stalled here, so only
  // the kept state can draw it that soon.
  const drawnAtOnce = await page.evaluate(async () => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function () {
      return { onsuccess: null, onerror: null } as unknown as IDBRequest;
    };
    try {
      document.querySelector<HTMLElement>('[data-testid="project-tab-final-factory"]')!.click();
      await new Promise((r) => setTimeout(r, 0));
      return !!document.querySelector('.sidebar') && !document.querySelector('[data-testid="project-down"]');
    } finally {
      IDBObjectStore.prototype.get = get;
    }
  });
  expect(drawnAtOnce, "Final Factory's page drawn at once from what the page kept").toBe(true);
  expect(
    await page.evaluate(() => (document.querySelector('.project-page[data-project="final-factory"] .sidebar') as unknown as { kept?: number } | null)?.kept),
    "Final Factory's own page shown again, not drawn anew",
  ).toBe(1);
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('.sidebar')).toBeAttached();
  await expect(page.getByTestId('project-tab-final-factory')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.transcript')).toBeAttached();
  await refetched;
  expect(await page.evaluate(() => (window as unknown as { sawLoading?: boolean }).sawLoading), 'no "Loading the conversation…" on the way back').toBe(false);
  // And the browser's back and forward move between them the same way.
  await page.goBack();
  await expect(page).toHaveURL(/\/p\/wingman\/$/);
  await expect(page.getByTestId('project-down')).toBeVisible();
  await page.goForward();
  await expect(page.locator('.sidebar')).toBeAttached();
  expect(await page.evaluate(() => (window as unknown as { stayed?: number }).stayed)).toBe(1);
  expect(loads, 'no page load on a tab switch').toEqual([]);
  expect(
    await page.evaluate(() => (window as unknown as { mostSockets: number }).mostSockets),
    "one socket open at a time: a hidden project's is closed",
  ).toBe(1);
});

// w8989: the pages kept mounted are this login's: signing out leaves only the login card, none of them hidden behind it.
test('signing out forgets the project pages kept mounted', async ({ page }) => {
  // A session of its own: signIn's is shared with the other tests, and this one ends it.
  await expect(async () => {
    const r = await page.request.post('/api/login', { data: { username: ADMIN, password: ADMIN_PASSWORD } });
    expect(r.ok(), await r.text()).toBeTruthy();
  }).toPass({ intervals: [100, 200, 400, 800], timeout: 15_000 });
  await page.goto('/');
  await expect(page.locator('.sidebar')).toBeAttached();
  await page.getByTestId('project-tab-wingman').click();
  await expect(page.getByTestId('project-down')).toBeVisible();
  await expect(page.locator('.project-page')).toHaveCount(2);
  await page.getByTestId('project-down-signout').click();
  await expect(page.locator('.login-card')).toBeVisible();
  await expect(page.locator('.project-page')).toHaveCount(1);
  await expect(page.locator('.sidebar')).toHaveCount(0);
});

// w8913 S2c: the admin's "+" adds a project. Off the VM nothing makes its cell, so its page says it is not running and its
// request to root waits; archiving it takes its tab away. Only the admin sees the "+".
test('the admin adds a project from the tab bar, and archives it', async ({ page }, info) => {
  // A cell id is at most 22 characters (server/projects.ts cellIdProblem): a short name per browser.
  const name = `E2E ${info.project.name.startsWith('mobile') ? 'phone' : 'desk'} ${uniqDigits(6)}`;
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  await page.goto('/');
  await page.getByTestId('project-tab-add').click();
  const form = page.getByTestId('project-new');
  await form.getByLabel('Project name').fill(name);
  await expect(form.getByLabel('Project id')).toHaveValue(id);
  await still(page, 'admin-add');
  await form.getByRole('button', { name: 'Add project' }).click();
  // w8987: the server keeps it across runs; a run cut off before the archive below left a live project in the admin's bar.
  let archived = false;
  try {
    await expect(page).toHaveURL(new RegExp(`/p/${id}/$`));
    await expect(page.getByTestId('project-down').locator('h1')).toHaveText(`${name} is not running`, { useInnerText: true });
    await expect(page.getByTestId(`project-tab-${id}`)).toHaveAttribute('aria-current', 'page');
    const view = await (await page.request.get('/api/admin/people')).json();
    expect(view.cells[id]).toEqual({ pending: 'create' });
    expect(view.projects.find((p: { id: string }) => p.id === id).cell.port).toBeGreaterThanOrEqual(7411);
    // The same id again is refused.
    expect((await page.request.post('/api/admin/projects', { data: { id, name } })).status()).toBe(400);
    // Archived: no tab, and the request to root is now to stop it.
    expect((await page.request.put(`/api/admin/projects/${id}`, { data: { archived: true } })).status()).toBe(200);
    archived = true;
    await page.goto('/');
    await expect(page.getByTestId('project-tabs')).toBeVisible();
    await expect(page.getByTestId(`project-tab-${id}`)).toHaveCount(0);
    expect((await (await page.request.get('/api/admin/people')).json()).cells[id]).toEqual({ pending: 'archive' });
  } finally {
    if (!archived) await page.request.put(`/api/admin/projects/${id}`, { data: { archived: true } }).catch(() => undefined);
  }
});

test('only the admin adds projects', async ({ page }) => {
  await signIn(page, OUTSIDER, OUTSIDER_PASSWORD);
  expect((await page.request.post('/api/admin/projects', { data: { id: 'sneaky', name: 'Sneaky' } })).status()).toBe(403);
  expect((await page.request.put('/api/admin/projects/wingman', { data: { archived: true } })).status()).toBe(403);
});

test.describe('w11545 Final Factory\'s computers', () => {
  // WebKit's service worker fetches for the page, past page.route: the made-up answers would never arrive.
  test.use({ serviceWorkers: 'block' });

  /**
   * w11545: Final Factory in its own portal. Its computers need the full profile, so Assign asks for it there and for no other
   * project; a share that waits for its computer, or for its workers to finish, says so. The answers are made up here.
   */
  test('Assign asks for the full profile for Final Factory only, and a waiting or leaving computer says so', async ({ page }) => {
    await signIn(page, ADMIN, ADMIN_PASSWORD);
    type Share = { cap: number; reserve: number; profile?: string; pendingAssign?: boolean; leaving?: boolean };
    const machines: Record<string, Record<string, Share>> = {
      'final-factory': { later: { cap: 2, reserve: 1, profile: 'full', pendingAssign: true } },
      wingman: {},
    };
    await page.route('**/api/admin/people', async (r) => {
      if (r.request().method() !== 'GET') return r.continue();
      const res = await r.fetch();
      const view = (await res.json()) as { projects: { id: string }[] };
      const projects = [
        ...view.projects.filter((p) => !(p.id in machines)),
        ...Object.entries(machines).map(([id, m]) => ({ id, name: id === 'wingman' ? 'Wingman' : 'Final Factory', cell: { port: 7412 }, machines: m })),
      ];
      // w11573: what the leaving one waits for, from a computer whose daemon can end it.
      const leaving = machines['final-factory']!['den-pc']?.leaving ? { 'final-factory': { 'den-pc': { running: [{ id: 'abcd1234-5', sandbox: 'alpha', what: 'its turn' }], force: true } } } : {};
      await r.fulfill({ response: res, json: { ...view, projects, leaving, machines: [{ id: 'den-pc' }, { id: 'studio' }, { id: 'later' }] } });
    });
    const sent: unknown[] = [];
    const forced: string[] = [];
    await page.route(/\/api\/admin\/projects\/[^/]+\/machines\/[^/]+$/, async (r) => {
      const [, id, m] = /projects\/([^/]+)\/machines\/([^/?]+)/.exec(r.request().url())!;
      if (r.request().method() === 'PUT') {
        const body = r.request().postDataJSON() as Share;
        sent.push([id, m, body]);
        machines[id!]![m!] = body;
        return r.fulfill({ json: { project: { id, name: id, machines: machines[id!] } } });
      }
      if (new URL(r.request().url()).searchParams.get('force') === '1') forced.push(m!);
      machines[id!]![m!]!.leaving = true;
      return r.fulfill({ json: { project: { id, name: id, machines: machines[id!] }, leaving: true } });
    });
    await page.goto('/');
    await openPortalSettings(page);
    const ff = page.getByTestId('project-machines-final-factory');
    await ff.scrollIntoViewIfNeeded();
    await expect(ff).toContainText('waits for the computer to come online');
    for (const [box, m] of [[ff, 'den-pc'], [page.getByTestId('project-machines-wingman'), 'studio']] as const) {
      await box.getByRole('combobox', { name: /Computer to assign to/ }).selectOption(m);
      await box.getByRole('button', { name: 'Assign', exact: true }).click();
      await expect(box.getByRole('button', { name: 'Unassign' }).last()).toBeVisible();
      await expect(box).toContainText(m);
    }
    await expect.poll(() => sent.length).toBe(2);
    expect(sent).toEqual([
      ['final-factory', 'den-pc', { cap: 2, reserve: 1, profile: 'full' }],
      ['wingman', 'studio', { cap: 2, reserve: 1 }],
    ]);
    page.once('dialog', (d) => {
      expect(d.message()).toContain('Its workers there finish first');
      void d.accept();
    });
    await ff.locator('li', { hasText: 'den-pc' }).getByRole('button', { name: 'Unassign' }).click();
    await expect(ff).toContainText('leaving: its workers there finish first');
    await expect(ff.getByTestId('machine-leaving-final-factory-den-pc')).toHaveText('waits for worker abcd1234 in alpha (its turn)');
    expect(forced).toEqual([]);
    page.once('dialog', (d) => {
      expect(d.message()).toContain('Files they have not saved stay in their folders');
      void d.accept();
    });
    await ff.getByRole('button', { name: 'End them now' }).click();
    await expect.poll(() => forced).toEqual(['den-pc']);
  });
});

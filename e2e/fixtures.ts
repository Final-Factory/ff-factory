import { expect, test as base, type APIRequestContext, type BrowserContextOptions, type Cookie, type Locator, type Page } from '@playwright/test';
import type { AppState, MachineSandbox, SessionInfo, TranscriptEvent } from '../shared/types.ts';

export const USER = 'tester';
export const PASSWORD = 'e2e-password-123';

export const isMobile = (page: Page) => (page.viewportSize()?.width ?? 1440) <= 860;

/** This worker's session cookie per server: one login per worker and project, not one per test. */
const sessionCookies = new Map<string, Cookie[]>();

/** Sign in through the API (sets the session cookie on the page's context): the owner, or another login of e2e/server.ts. */
/**
 * The hub's tab bar with every project's cell up (w8987): the e2e server runs no Wingman cell, so its tab says `down` and the
 * All projects view never reads it. A test that answers Wingman's reads itself (page.route on /api/for-me) calls this first.
 */
export function cellsUp(page: Page) {
  return page.route('**/api/projects', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { projects?: { down?: boolean }[] };
    await route.fulfill({ response: res, json: { ...body, projects: (body.projects ?? []).map(({ down: _down, ...t }) => t) } });
  });
}

export async function signIn(page: Page, username = USER, password = PASSWORD) {
  const base = test.info().project.use.baseURL!;
  const key = `${base} ${username}`;
  const cached = sessionCookies.get(key);
  if (cached) return page.context().addCookies(cached);
  // The server hashes at most two passwords at once and answers the rest "Busy, try again in a
  // moment" (429); parallel workers log in at the same time, so do as it says.
  await expect(async () => {
    const r = await page.request.post('/api/login', { data: { username, password } });
    expect(r.ok(), await r.text()).toBeTruthy();
  }).toPass({ intervals: [100, 200, 400, 800], timeout: 15_000 });
  sessionCookies.set(key, await page.context().cookies(base));
}

export async function appState(request: APIRequestContext): Promise<AppState> {
  const r = await request.get('/api/state');
  expect(r.ok()).toBeTruthy();
  return r.json();
}

/** The seeded machine's sandboxes (e2e/server.ts): tests start their workers in ALPHA; GALLERY is never changed. */
export const MACHINE = 'pc';
export const ALPHA = `${MACHINE}/alpha`;
export const GALLERY = `${MACHINE}/gallery`;

/** A machine sandbox ("pc/alpha") as the portal reports it. */
export function machineSandbox(app: AppState, ref: string): MachineSandbox {
  const [m, id] = ref.split('/');
  const sb = app.machines?.find((x) => x.id === m)?.sandboxes?.find((x) => x.id === id);
  expect(sb, `no machine sandbox ${ref}`).toBeTruthy();
  return sb!;
}

/** The route of a sandbox's page (or one of its agents'): "pc/alpha" is a machine's, a bare id this host's. */
export function sandboxHash(ref: string, sessionId?: string) {
  const [m, id] = ref.includes('/') ? ref.split('/') : [undefined, ref];
  const tail = sessionId ? `/${sessionId}` : '';
  return m ? `#/machine/${m}/sandbox/${id}${tail}` : `#/sandbox/${id}${tail}`;
}

/** Start a worker agent in a sandbox through the API; the fake agent answers `prompt` at once. */
export async function startWorker(request: APIRequestContext, prompt: string, opts: { sandbox?: string; title?: string; permissionMode?: string } = {}): Promise<SessionInfo> {
  const r = await request.post('/api/sessions', { data: { sandboxId: opts.sandbox ?? ALPHA, prompt, title: opts.title, permissionMode: opts.permissionMode } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return r.json();
}

let uniqCount = 0;
/**
 * A unique tag per test and project, so parallel tests on one server never read each other's text: the time, this worker's
 * counter and a random part. Never the time alone (w8987): two tests that run in the same millisecond typed the same words.
 */
export function uniq(prefix = 't') {
  return `${prefix}${Date.now().toString(36)}${(uniqCount++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** `n` random digits, for a tag that must be a number or must stay short (an id of at most 22 characters); w8987. */
export function uniqDigits(n = 6) {
  let s = '';
  while (s.length < n) s += Math.floor(Math.random() * 10);
  return s;
}

/** Wait for entrances to finish (a sheet sliding up, a modal scaling in); looping animations are ignored. */
export async function settle(page: Page) {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
}

/** No element makes the page scroll sideways. */
export async function expectNoHorizontalOverflow(page: Page) {
  const o = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, vw: window.innerWidth }));
  expect(Math.max(o.doc, o.body), `page is ${Math.max(o.doc, o.body)} px wide in a ${o.vw} px viewport`).toBeLessThanOrEqual(o.vw);
}

/** The element is entirely inside the viewport (not cut off, not under the keyboard line). */
export async function expectFullyVisible(page: Page, selector: string) {
  const box = await page.locator(selector).first().boundingBox();
  expect(box, `${selector} has no box`).not.toBeNull();
  const vp = page.viewportSize()!;
  expect(box!.x).toBeGreaterThanOrEqual(-0.5);
  expect(box!.y).toBeGreaterThanOrEqual(-0.5);
  expect(box!.x + box!.width).toBeLessThanOrEqual(vp.width + 0.5);
  expect(box!.y + box!.height).toBeLessThanOrEqual(vp.height + 0.5);
}

/** Every visible, enabled control matched by `selector` is at least `min` px in both directions (touch targets). */
export async function expectTapTargets(page: Page, selector: string, min = 44) {
  const small = await page.locator(selector).evaluateAll(
    (els, min) =>
      els
        .filter((e) => {
          const r = e.getBoundingClientRect();
          const s = getComputedStyle(e);
          return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !(e as HTMLButtonElement).disabled;
        })
        .map((e) => {
          const r = e.getBoundingClientRect();
          return { what: (e.getAttribute('aria-label') ?? e.textContent ?? e.className).trim().slice(0, 40), w: Math.round(r.width), h: Math.round(r.height) };
        })
        .filter((r) => r.w < min || r.h < min),
    min,
  );
  expect(small, `touch targets under ${min} px`).toEqual([]);
}

/** Send a message to a session through the API (as the composer does). */
export async function sendMessage(request: APIRequestContext, sessionId: string, text: string) {
  const r = await request.post(`/api/sessions/${sessionId}/message`, { data: { text } });
  expect(r.ok(), await r.text()).toBeTruthy();
}

/**
 * Send a message to an orchestrator's chat as its person would. The dispatcher takes no person's message (the API
 * refuses it), so a test that needs its fake model to take a turn goes through the test server's own door (e2e/server.ts).
 */
export async function sendToChat(request: APIRequestContext, sessionId: string, text: string) {
  if ((await appState(request)).dispatcherId !== sessionId) return sendMessage(request, sessionId, text);
  const port = Number(new URL(test.info().project.use.baseURL!).port) + 200;
  const r = await request.post(`http://127.0.0.1:${port}/dispatcher-turn`, { data: { text } });
  expect(r.ok(), await r.text()).toBeTruthy();
}

/**
 * Call one of a chat's tools through the scripted fake agent ("#tool <name> <json>", e2e/fakeAgent.ts) and return what it
 * answered. The answer is this call's own: the chat's tool_use with these very arguments, then the "Called <tool>:" line
 * after it (a chat takes one turn at a time). Tests running at once share the dispatcher, and the first "Called
 * start_agent:" after sending was once another test's (w1173: orchestrators.spec.ts got replies.spec.ts's agent).
 */
export async function useTool(request: APIRequestContext, chatId: string, tool: string, args: Record<string, unknown>): Promise<string> {
  const events = async () => (await (await request.get(`/api/sessions/${chatId}/events?limit=500`)).json()) as TranscriptEvent[];
  const before = (await events()).at(-1)?.seq ?? 0;
  const input = JSON.stringify(args);
  await sendToChat(request, chatId, `#tool ${tool} ${input}`);
  let answer = '';
  await expect
    .poll(async () => {
      const all = await events();
      const call = all.find((e) => e.seq > before && e.kind === 'tool_use' && e.name.endsWith(`__${tool}`) && JSON.stringify(e.input) === input);
      const r = call && all.find((e) => e.seq > call.seq && e.kind === 'assistant' && e.text.startsWith(`Called ${tool}:`));
      answer = r && r.kind === 'assistant' ? r.text : '';
      return answer;
    }, { timeout: 15_000 })
    .not.toBe('');
  return answer.slice(`Called ${tool}: `.length);
}

/** Set fields on a request through the test server's own door (e2e/server.ts): to age it, or give it pull requests. */
export async function patchWork(request: APIRequestContext, id: string, patch: Record<string, unknown>) {
  const port = Number(new URL(test.info().project.use.baseURL!).port) + 200;
  // Retried: the harness opens this port after the portal's own (e2e/server.ts), and Playwright starts the tests once the
  // portal answers, so the first test of a slow run met ECONNREFUSED here (w7954, measured on LothDesktop).
  await expect(async () => {
    const r = await request.post(`http://127.0.0.1:${port}/patch-work`, { data: { id, patch } });
    expect(r.ok(), await r.text()).toBeTruthy();
  }).toPass({ intervals: [100, 250, 500, 1000], timeout: 15_000 });
}

/** Change the route without reloading the page (the app's routes live in the hash). */
export async function go(page: Page, hash: string) {
  await page.evaluate((h) => {
    location.hash = h;
  }, hash);
}

/** Show the sidebar: always there on desktop; on a phone it is a drawer behind the top bar's Menu button. */
export async function openSidebar(page: Page) {
  if (!isMobile(page)) return page.locator('.sidebar');
  // Conversation pages hide the top bar on a phone (they have their own back button).
  if (!(await page.getByRole('button', { name: 'Menu' }).isVisible())) {
    await go(page, /#\/portal(?:\/|$)/.test(page.url()) ? '#/portal' : '#/');
  }
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.locator('.shell.drawer-open')).toBeAttached();
  // The drawer slides in: wait until it has arrived before tapping inside it.
  await expect.poll(async () => (await page.locator('.sidebar').boundingBox())?.x ?? -1).toBeGreaterThanOrEqual(0);
  return page.locator('.sidebar');
}

/**
 * w8937: the portal's own settings (the vault, people, devices), from the Settings at the end of the project tab bar,
 * over the All projects view. Only who manages the portal sees that button (the admin and the hub project's owners).
 */
export async function openPortalSettings(page: Page) {
  await page.getByTestId('portal-settings-open').click();
  const sheet = page.getByTestId('portal-settings');
  await expect(sheet).toBeVisible();
  return sheet;
}

/** A sandbox's (or one of its agents') page ("pc/alpha" on a machine); on a wide desktop it sits beside the orchestrator. */
export async function openSandbox(page: Page, sandboxId: string, sessionId?: string) {
  await go(page, sandboxHash(sandboxId, sessionId));
  const panel = page.locator('.sb-panel');
  await expect(panel).toBeVisible();
  return panel;
}

/** A composer's message box: contenteditable, not a textarea (web/src/editable.ts). */
export const BOX = '.composer [role="textbox"]';

/**
 * What a message box says, as the app reads it: its text, less the extra line break a browser adds
 * after a final one (so that the empty last line shows). Playwright's toHaveValue is for form fields.
 */
export function boxText(box: Locator): Promise<string> {
  return box.evaluate((el) => (el.textContent ?? '').replace(/\n\n$/, '\n'));
}

/** A clipboard paste of a PNG into `selector` (a text box), as the browser fires it for a pasted screenshot. */
export async function pastePng(page: Page, selector: string, base64: string, name = 'pasted.png') {
  await page.locator(selector).evaluate(
    (el, { base64, name }) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], name, { type: 'image/png' }));
      // A plain event carrying clipboardData: WebKit's ClipboardEvent constructor ignores the init's clipboardData.
      const ev = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: dt });
      el.dispatchEvent(ev);
    },
    { base64, name },
  );
}

/**
 * What the page's Content-Security-Policy refused (server/webStatic.ts appCsp, w5518), as each browser reports it on its console.
 * The `authed` page fails its test on any: normal use breaks no rule. The one refusal that is meant, a remote image, has a login
 * of its own (e2e/csp.spec.ts).
 */
const CSP_REFUSAL = /Content[ -]Security[ -]Policy|CSP violation/i;

export const test = base.extend<{ authed: Page }>({
  authed: async ({ page }, use) => {
    const refused: string[] = [];
    page.on('console', (m) => {
      if (CSP_REFUSAL.test(m.text())) refused.push(m.text());
    });
    await signIn(page);
    await page.goto('/');
    await expect(page.locator('.sidebar')).toBeAttached();
    await use(page);
    // A test may end while a page.route handler is still inside route.fetch (banner.spec.ts patches /api/state, which the
    // page keeps polling): Playwright then fails the test with "route.fetch: Test ended" or "Response has been disposed".
    // Taking the routes down waits for the handlers in flight and ignores what they throw.
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    expect(refused, 'the page broke its Content-Security-Policy').toEqual([]);
  },
});

export { expect };

/**
 * A test whose `solo` page is signed in as another login (e2e/server.ts), in a context of its own: that login's orchestrator
 * chat is the test file's alone. The owner's chat takes every other file's messages while a test runs, and they move it.
 */
export function asLogin(username: string, password: string) {
  return test.extend<{ solo: Page }>({
    solo: async ({ browser }, use) => {
      const ctx = await browser.newContext(test.info().project.use as BrowserContextOptions);
      await expect(async () => {
        const r = await ctx.request.post('/api/login', { data: { username, password } });
        expect(r.ok(), await r.text()).toBeTruthy();
      }).toPass({ intervals: [100, 200, 400, 800], timeout: 15_000 });
      const page = await ctx.newPage();
      await page.goto('/');
      await expect(page.locator('.sidebar')).toBeAttached();
      await use(page);
      await ctx.close();
    },
  });
}

/**
 * Safari's and Chrome's on-screen keyboards, and an iPad's shortcut bar, as the page sees them: a
 * window.visualViewport the test moves (a browser here has neither). Add it with page.addInitScript
 * before the page loads, then moveViewport(page, inset, pan): the bottom `inset` px are covered and the
 * view is panned down by `pan`, as Safari does to reveal a field; `quiet` skips the events (Safari does
 * not always fire one for the last step).
 */
export function standInViewport() {
  const vv = new EventTarget();
  let inset = 0;
  let pan = 0;
  const props: Record<string, () => number> = {
    height: () => window.innerHeight - inset,
    width: () => window.innerWidth,
    offsetTop: () => pan,
    offsetLeft: () => 0,
    pageTop: () => window.scrollY + pan,
    pageLeft: () => window.scrollX,
    scale: () => 1,
  };
  for (const [k, get] of Object.entries(props)) Object.defineProperty(vv, k, { get });
  Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => vv });
  (window as unknown as { __vv: unknown }).__vv = {
    set(i: number, p: number, quiet = false) {
      inset = i;
      pan = p;
      if (quiet) return;
      vv.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('scroll'));
    },
  };
}

type StandIn = { __vv: { set(inset: number, pan: number, quiet?: boolean): void } };

export function moveViewport(page: Page, inset: number, pan = 0, quiet = false) {
  return page.evaluate(([i, p, q]) => (window as unknown as StandIn).__vv.set(i as number, p as number, q as boolean), [inset, pan, quiet] as const);
}

/** A phone's or tablet's own keyboard, over the bottom of the screen (height as on an iPhone). */
export const ON_SCREEN_KEYBOARD = 336;

/**
 * A pane's title is drawn like the Orchestrator's beside it (15 px, 650; w6907, w7259). With PANE_STILLS=<folder> it also
 * saves the page and its header line (the whole width on a desktop, so the Orchestrator's title shows beside the pane's).
 */
export async function expectPaneTitle(page: Page, name: string, title: Locator) {
  const style = (el: Locator) =>
    el.evaluate((e) => {
      const s = getComputedStyle(e);
      return { size: s.fontSize, weight: s.fontWeight, spacing: s.letterSpacing };
    });
  await expect(title).toBeVisible();
  await settle(page);
  const folder = process.env.PANE_STILLS;
  if (folder) {
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
    const project = test.info().project.name;
    await page.screenshot({ path: `${folder}/${project}-${name}.png` });
    const head = await title.boundingBox();
    if (head) await page.screenshot({ path: `${folder}/${project}-${name}-header.png`, clip: { x: 0, y: Math.max(0, head.y - 16), width: page.viewportSize()!.width, height: head.height + 32 } });
  }
  expect.soft(await style(title), `${name}'s title`).toEqual({ size: '15px', weight: '650', spacing: 'normal' });
  const orch = page.locator('.orch-compact .orch-name');
  if (!isMobile(page) && (await orch.count())) expect.soft(await style(title)).toEqual(await style(orch.first()));
}

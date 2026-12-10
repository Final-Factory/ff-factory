import type { Page } from '@playwright/test';
import { BOX, boxText, cellsUp, expect, expectNoHorizontalOverflow, isMobile, signIn, test } from './fixtures.ts';

// A login of e2e/server.ts (importing it would start a server): a member of Final Factory and of Wingman.
const JUGGLER = 'juggler';
const JUGGLER_PASSWORD = 'e2e-password-357';

/**
 * w8938 (ben: "chat still looks like garbage on the main orchestrator"): the All projects view with nothing in it. The chat
 * was one grey sentence and the Waiting list one grey line that said "Nothing waits on you in any project." while a
 * project did not answer at all. Now the chat is the project chat's own first screen, with first messages that reach the
 * projects without a question back, and the list says "Nothing waits on you" only of the projects that answered.
 */
test.describe('the All projects view with nothing in it', () => {
  // The service worker answers /api/for-me before page.route sees it on WebKit.
  test.use({ serviceWorkers: 'block' });

  type Answer = 'empty' | 'stopped' | { cards: unknown[] };
  /** Each project's read answers as told: nothing yet, its cell not running (the hub's 503), or cards. */
  const reads = async (page: Page, answers: { ff: Answer; wingman: Answer }) => {
    // Wingman's cell does not run here; its reads are answered below, as a cell that runs (or one stopped behind its route).
    await cellsUp(page);
    await page.route(/\/api\/for-me/, (route) => {
      const wg = new URL(route.request().url()).pathname.includes('/p/wingman/');
      const a = wg ? answers.wingman : answers.ff;
      if (a === 'stopped') return route.fulfill({ status: 503, json: { error: 'the project is not running' } });
      return route.fulfill({ json: { project: wg ? 'wingman' : 'final-factory', orchestrator: { id: 'o', status: 'idle' }, chat: [], cards: a === 'empty' ? [] : a.cards, recent: [] } });
    });
  };
  const open = async (page: Page) => {
    await signIn(page, JUGGLER, JUGGLER_PASSWORD);
    await page.goto('/');
    await page.getByTestId('project-tab-all').click();
    await expect(page.getByTestId('master-view')).toBeVisible();
  };
  /** On a phone the Waiting list is the view's second pane. */
  const toWaiting = async (page: Page) => {
    const tab = page.getByTestId('master-waiting-switch');
    if (await tab.isVisible()) await tab.click();
  };

  test('the empty chat offers first messages, and one goes to every project that answers with no question back', async ({ page }) => {
    await reads(page, { ff: 'empty', wingman: 'empty' });
    const posts: { to: string; text: string }[] = [];
    await page.route('**/api/sessions/o/message', async (route) => {
      posts.push({ to: new URL(route.request().url()).pathname.includes('/p/wingman/') ? 'wingman' : 'final-factory', text: (route.request().postDataJSON() as { text: string }).text });
      await route.fulfill({ json: {} });
    });
    await open(page);

    const start = page.getByTestId('master-empty');
    await expect(start.getByRole('heading', { name: 'What should your projects work on?' })).toBeVisible();
    await expect(start).toContainText('Name the project or pick it under To, and your orchestrator there takes it. Every project reports back here.');
    const chips = start.locator('.suggest');
    await expect(chips).toHaveText(["What's running, and what needs me?", 'What changed since yesterday?', 'What should I look at first?']);
    await expectNoHorizontalOverflow(page);

    // The chip puts the whole message in the box, naming each project that answers; the person sends it themselves.
    await chips.first().click();
    const composer = page.locator('.master-composer');
    await expect(composer.locator(BOX)).toHaveAttribute('data-placeholder', 'Message any of your projects');
    const words = "What's running in Final Factory and Wingman, and what needs me?";
    await expect.poll(() => boxText(composer.locator(BOX))).toBe(words);
    expect(posts).toEqual([]);
    await composer.getByRole('button', { name: 'Send', exact: true }).click();
    // The hub's own router answers (not mocked here): both are named, so nobody is asked "Which project is this for?".
    await expect.poll(() => posts.length).toBe(2);
    expect(posts).toEqual([
      { to: 'final-factory', text: words },
      { to: 'wingman', text: words },
    ]);
    await expect(page.getByTestId('master-ask')).toHaveCount(0);
    await expect(page.getByTestId('master-sent')).toContainText('Sent to Final Factory and Wingman');
    // The message is in the chat, so the first screen has made way for it.
    await expect(page.getByTestId('master-pending')).toContainText(words);
    await expect(start).toHaveCount(0);

    // Every project answered and nothing waits: the list says so, with the green check.
    await toWaiting(page);
    const none = page.getByTestId('master-none');
    await expect(none).toHaveClass(/\bclear\b/);
    await expect(none.locator('strong')).toHaveText('Nothing waits on you');
    const shots = process.env.WAITING_SHOTS; // stills for a design review (w8983)
    if (shots) await page.screenshot({ path: `${shots}/empty-master-${isMobile(page) ? 'phone' : 'desktop'}.png` });
    await expect(page.getByTestId('master-down')).toHaveCount(0);
    // On a phone the switch names the pane, so the pane's own title is not drawn a second time under it.
    const title = await page.locator('.master-waiting .master-head').boundingBox();
    expect((title?.width ?? 0) > 1).toBe(!(await page.getByTestId('master-waiting-switch').isVisible()));
    await expectNoHorizontalOverflow(page);
  });

  test('a project that is not running is named, and "nothing waits on you" is said only of the one that answered', async ({ page }) => {
    await reads(page, { ff: 'empty', wingman: 'stopped' });
    await open(page);

    // The first messages name only the project that answers.
    const start = page.getByTestId('master-empty');
    await expect(start.locator('.suggest')).toHaveCount(3);
    await start.locator('.suggest').first().click();
    await expect.poll(() => boxText(page.locator('.master-composer').locator(BOX))).toBe("What's running in Final Factory, and what needs me?");

    // The chat says which project does not answer: in its head on a desktop, in a line of its own on a phone, where
    // the head is hidden and nothing said so before.
    const head = page.getByTestId('master-project-wingman');
    const line = page.getByTestId('master-down');
    if (await head.isVisible()) {
      await expect(head).toContainText('not running');
      await expect(line).toBeHidden();
    } else {
      await expect(line).toBeVisible();
      await expect(line).toHaveText('Wingman is not running.');
    }

    await toWaiting(page);
    const none = page.getByTestId('master-none');
    await expect(none).toHaveClass(/\bpartial\b/);
    await expect(none.locator('strong')).toHaveText('Nothing waits on you in Final Factory');
    await expect(none.locator('p')).toHaveText('Wingman is not running. What waits on you there shows once it answers.');
    await expect(page.getByTestId('master-waiting')).not.toContainText('in any project');
    await expectNoHorizontalOverflow(page);
  });

  test('no project answers: nothing is claimed and no first message is offered', async ({ page }) => {
    await reads(page, { ff: 'stopped', wingman: 'stopped' });
    await open(page);

    // Nothing can take a message, so the chat does not ask for one: it says who is down, once (the phone's line over
    // the chat would say the same again), and what a message sent now does.
    const start = page.getByTestId('master-empty');
    await expect(start.getByRole('heading', { name: 'None of your projects is answering' })).toBeVisible();
    await expect(start.locator('p')).toHaveText("Final Factory and Wingman are not running. This page keeps trying. A message sent now can't be delivered: it comes back to the box, to send again once one of them answers.");
    await expect(start.locator('.suggest')).toHaveCount(0);
    await expect(page.getByTestId('master-down')).toHaveCount(0);
    // The box stays (a draft is never taken away), and its grey words no longer promise a project.
    await expect(page.locator('.master-composer').locator(BOX)).toHaveAttribute('data-placeholder', 'No project is answering yet');

    await toWaiting(page);
    const none = page.getByTestId('master-none');
    await expect(none).toHaveClass(/\bunread\b/);
    await expect(none.locator('strong')).toHaveText("Can't tell what waits on you");
    await expect(none.locator('p')).toHaveText('Final Factory and Wingman are not running. This page keeps trying, and what waits on you shows once they answer.');
    await expectNoHorizontalOverflow(page);
  });

  test('cards of one project are not the whole list while another is not running: a line under them says so', async ({ page }) => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    const question = 'Which hero image should the landing page use?';
    const card = {
      kind: 'wait',
      key: 'w112',
      at,
      holds: true,
      ask: 'answer',
      mine: true,
      on: ['you'],
      text: question,
      w: { id: 'w112', title: 'The landing page for launch', status: 'open', priority: 2, question, brief: 'The launch page.', requestedBy: [{ userId: JUGGLER, displayName: 'Juggler' }], needsYou: { key: 'k112', kind: 'declared', question, who: ['Ben'], to: [JUGGLER], at, worker: 'a41c77d2', previews: [], prs: [] } },
    };
    await reads(page, { ff: { cards: [card] }, wingman: 'stopped' });
    await open(page);
    await toWaiting(page);
    await expect(page.getByTestId('master-card-final-factory-w112')).toBeVisible();
    // The count stands on the title, and on a phone on the switch: there it is the only sign of it while the chat is shown.
    const sw = page.getByTestId('master-waiting-switch');
    await expect((await sw.isVisible()) ? sw.locator('.wp-count') : page.getByTestId('master-count')).toHaveText('1');
    await expect(page.getByTestId('master-none')).toHaveCount(0);
    await expect(page.getByTestId('master-unread')).toHaveText('Wingman is not running. What waits on you there shows once it answers.');
    await expectNoHorizontalOverflow(page);
  });

  test('a login with no project gets a way on, and no box that goes nowhere', async ({ page }) => {
    // The hub's own answer with the projects taken out (the fixture gives every login at least one).
    await page.route('**/api/projects', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...((await res.json()) as object), projects: [] } });
    });
    // The portal's admin, who may add a project.
    await signIn(page, 'boss', 'e2e-password-975');
    await page.goto('/');
    await page.getByTestId('project-tab-all').click();
    const start = page.getByTestId('master-empty');
    await expect(start.getByRole('heading', { name: 'No project yet' })).toBeVisible();
    await expect(page.locator('.master-composer').locator(BOX)).toHaveCount(0);

    // Nothing waits, and no project is said to be watched.
    await toWaiting(page);
    await expect(page.getByTestId('master-none').locator('p')).toHaveText('Questions, approvals and permission prompts land here once you have a project.');
    const chat = page.getByRole('tab', { name: 'Chat' });
    if (await chat.isVisible()) await chat.click();

    // The way on is a button in the screen itself, and the form opens where it was pressed, not under the bar's +.
    await start.getByTestId('master-add-project').click();
    const form = start.getByTestId('master-add-form');
    await expect(form.getByLabel('Project name')).toBeFocused();
    await expect(page.getByRole('dialog', { name: 'Add a project' })).toHaveCount(0);
    // The form has its own button; the screen's is back when the form is closed.
    await expect(start.getByTestId('master-add-project')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await form.getByRole('button', { name: 'Cancel' }).click();
    await expect(start.getByTestId('master-add-project')).toBeVisible();
    // The bar's + opens the same form under itself, and the screen then offers no second one.
    await page.getByTestId('project-tab-add').click();
    await expect(page.getByRole('dialog', { name: 'Add a project' })).toBeVisible();
    await expect(start.getByTestId('master-add-project')).toHaveCount(0);
    await expect(start.getByTestId('master-add-form')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await page.getByTestId('project-tab-add').click();
    await expect(start.getByTestId('master-add-project')).toBeVisible();
  });

  test('one project: the screen and the box name it, and there is no project to pick', async ({ page }) => {
    // First: the route set last answers first, and this one's tab bar is the one with one project.
    await reads(page, { ff: 'empty', wingman: 'empty' });
    await page.route('**/api/projects', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const res = await route.fetch();
      const body = (await res.json()) as { projects: { id: string }[] };
      await route.fulfill({ response: res, json: { ...body, projects: body.projects.filter((p) => p.id === 'final-factory') } });
    });
    // The portal's admin sees the bar and All projects with one project too.
    await signIn(page, 'boss', 'e2e-password-975');
    await page.goto('/');
    await page.getByTestId('project-tab-all').click();
    const start = page.getByTestId('master-empty');
    await expect(start.getByRole('heading', { name: 'What should Final Factory work on?' })).toBeVisible();
    await expect(page.locator('.master-composer').locator(BOX)).toHaveAttribute('data-placeholder', 'Message Final Factory');
    // "To Any project" beside a box that names the one project had nothing to pick.
    await expect(page.getByTestId('master-to')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
  });
});

import type { Page } from '@playwright/test';
import { FINAL_FACTORY_SUGGESTIONS, FINAL_FACTORY_TIMER_EXAMPLE, PROJECT_SUGGESTIONS, PROJECT_TIMER_EXAMPLE } from '../shared/projectHome.ts';
import type { ProjectView } from '../shared/types.ts';
import { expect, signIn, test } from './fixtures.ts';

// w8938 ("Final Factory is just one of the projects"): the chips of an empty orchestrator chat and the Timers dialog's
// example come from the project the page is in (shared/projectHome.ts). Every project's page offered the game's: "Start
// work on spec 098", "Read the Discord forums and find bugs", "check FFBox for new desync PRs every hour".

// The portal's admin (e2e/server.ts): no test writes to its orchestrator, so its chat is empty and shows the chips, and
// it has no timers. These tests only read: a chip is never pressed (it would leave a draft) and nothing is sent.
const ADMIN = 'boss';
const ADMIN_PASSWORD = 'e2e-password-975';

// The state is patched in the page; a service worker would answer around the patch in WebKit.
test.use({ serviceWorkers: 'block' });

/** The page as a project's own server answers it: `project` in place of the rig's (Final Factory's) in /api/state and in the socket's state. */
async function asProject(page: Page, project: ProjectView) {
  await page.route('**/api/state', async (route) => {
    const res = await route.fetch();
    const state = await res.json();
    state.config = { ...state.config, project };
    await route.fulfill({ response: res, json: state });
  });
  await page.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      let out = m;
      try {
        const ev = JSON.parse(String(m));
        if (ev.type === 'state') {
          ev.state.config = { ...ev.state.config, project };
          out = JSON.stringify(ev);
        }
      } catch {
        // Not JSON: passed on as it came.
      }
      ws.send(out);
    });
  });
}

/** The home page's chips and the example its Timers dialog gives, as a person reads them. */
async function home(page: Page) {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  await page.goto('/');
  const chips = page.locator('section.orch .orch-empty .suggest');
  await expect(chips.first()).toBeVisible();
  return {
    chips,
    timersHint: async () => {
      await page.locator('.orch [data-testid="timers-button"]').click();
      const hint = page.getByTestId('timers-empty');
      await expect(hint).toBeVisible();
      return hint;
    },
  };
}

test.afterEach(async ({ page }) => {
  // The page keeps asking for its state: take the patch down before the test ends (as the authed fixture does).
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test("Final Factory's page keeps its own chips and its own timer example", async ({ page }) => {
  const { chips, timersHint } = await home(page);
  await expect(chips).toHaveText([...FINAL_FACTORY_SUGGESTIONS]);
  await expect(await timersHint()).toContainText(`("${FINAL_FACTORY_TIMER_EXAMPLE}")`);
});

test("another project's page offers lines any project can answer, never the game's", async ({ page }) => {
  // What a project's server answers when its config holds its name and nothing else (deploy/vm/guest/fff-cell).
  await asProject(page, { name: 'Wingman', custom: true, product: 'Ryding Factory', community: true });
  const { chips, timersHint } = await home(page);
  await expect(chips).toHaveText([...PROJECT_SUGGESTIONS]);
  const empty = page.locator('section.orch .orch-empty');
  for (const word of ['spec 098', 'tutorial', 'Discord']) await expect(empty).not.toContainText(word);
  const hint = await timersHint();
  await expect(hint).toContainText(`("${PROJECT_TIMER_EXAMPLE}")`);
  await expect(hint).not.toContainText('FFBox');
});

test("a project's own chips and timer example, from its config, are what its page shows", async ({ page }) => {
  const suggestions = ['Triage the inbox', 'Draft the release notes'];
  await asProject(page, { name: 'Wingman', custom: true, product: 'Ryding Factory', community: false, suggestions, timerExample: 'check the inbox every hour' });
  const { chips, timersHint } = await home(page);
  await expect(chips).toHaveText(suggestions);
  await expect(await timersHint()).toContainText('("check the inbox every hour")');
});

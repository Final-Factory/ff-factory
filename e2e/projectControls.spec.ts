import { expect, isMobile, openSidebar, signIn, test } from './fixtures.ts';

// Logins of e2e/server.ts (importing it would start a server).
const ADMIN = 'boss';
const ADMIN_PASSWORD = 'e2e-password-975';

/**
 * w8984 (the w8938 walk, item 7): a project that is not running says so on its tab; a phone's tabs are a finger's size;
 * a page under the tab bar names its project in the drawer; the Default model names its models with a line on each.
 */
test('a tab says when its project is not running, and a phone tab is 44 px tall', async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  // Wingman has no cell in e2e: the hub marks it down (a cell that stops answering is marked at the next badge poll).
  await expect
    .poll(async () => {
      const r = (await (await page.request.get('/api/projects')).json()) as { projects: { id: string; down?: true }[] };
      return r.projects.map((p) => `${p.id}${p.down ? ' down' : ''}`).slice(0, 2);
    }, { timeout: 10_000 })
    .toEqual(['final-factory', 'wingman down']);
  await page.goto('/');
  const bar = page.getByTestId('project-tabs');
  await expect(bar.getByTestId('project-tab-down-wingman')).toBeVisible();
  await expect(bar.getByTestId('project-tab-down-final-factory')).toHaveCount(0);
  await expect(bar.getByTestId('project-tab-wingman')).toHaveAttribute('title', 'Wingman: not running');
  await expect(bar.getByRole('link', { name: 'Wingman not running' })).toBeVisible();
  await expect(bar.getByTestId('project-tab-down-wingman')).toHaveText('not running');
  if (isMobile(page)) {
    // Each target, the gap above it included, is 44 px or more tall; a project's tab is 44 px or more wide, and "+" and the
    // gear keep w8938's widths (its arrows are laid out against them), past WCAG's 24 px. The gear stays on screen.
    const vw = page.viewportSize()!.width;
    for (const id of ['project-tab-final-factory', 'project-tab-wingman', 'project-tab-add', 'portal-settings-open']) {
      const tab = bar.getByTestId(id);
      const box = (await tab.boundingBox())!;
      expect(box.width, id).toBeGreaterThanOrEqual(id.startsWith('project-tab-') && id !== 'project-tab-add' ? 44 : 24);
      const top = await tab.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        // A tab scrolled under w8938's arrow or end cap (Linux's wider fonts push "+" there) is not tapped where it lies.
        const own = (at: Element | null) => at === el || el.contains(at);
        if (!own(document.elementFromPoint(x, r.top + r.height / 2))) return null;
        return own(document.elementFromPoint(x, r.top - 7)) ? r.top - 8 : r.top;
      });
      if (top === null) continue;
      expect(box.y + box.height - top, id).toBeGreaterThanOrEqual(44);
    }
    const gear = (await bar.getByTestId('portal-settings-open').boundingBox())!;
    expect(gear.x + gear.width, 'the Settings gear on screen').toBeLessThanOrEqual(vw);
  }
  // A phone's drawer names the project it belongs to, the computer in its hover; a wide screen keeps the computer's name.
  const sidebar = await openSidebar(page);
  if (isMobile(page)) {
    await expect(sidebar.getByTestId('brand-project')).toHaveText('Final Factory');
    await expect(sidebar.getByTestId('brand-project')).toHaveAttribute('title', /^on /);
  } else {
    await expect(sidebar.getByTestId('brand-project')).toBeHidden();
    await expect(sidebar.locator('.brand-host-wide')).toBeVisible();
  }
});

test('the model lists: model names, and a line on what each list uses now (w9100)', async ({ authed: page }) => {
  const sidebar = await openSidebar(page);
  await sidebar.getByRole('button', { name: 'Settings' }).click();
  const lists = page.getByRole('dialog').getByTestId('model-lists');
  // w11694: a Claude model is its family alone (the alias means the latest version), a Gemini one keeps its number
  const options = await lists.getByTestId('model-add-worker-primary').locator('option').allTextContents();
  expect(options.slice(0, 3)).toEqual(['Add a model…', 'Fable', 'Sonnet']);
  expect(options).toContain('Gemini 4 Carbon');
  await expect(lists).not.toContainText(/(Fable|Opus|Sonnet) \d|claude-/);
  await expect(lists.getByTestId('model-list-worker-now')).toContainText('Opus');
  await expect(lists.getByTestId('model-list-chat-now')).not.toBeEmpty();
});

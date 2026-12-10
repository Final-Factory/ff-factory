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
    for (const id of ['project-tab-final-factory', 'project-tab-wingman', 'project-tab-add', 'portal-settings-open']) {
      const box = await bar.getByTestId(id).boundingBox();
      expect(box!.height, id).toBeGreaterThanOrEqual(44);
      expect(box!.width, id).toBeGreaterThanOrEqual(44);
    }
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

test('the Default model: model names, and a line on what each is for', async ({ authed: page }) => {
  const sidebar = await openSidebar(page);
  await sidebar.getByRole('button', { name: 'Settings' }).click();
  const pools = page.getByRole('dialog').getByTestId('pool-settings');
  const model = pools.getByRole('combobox', { name: 'Default model' });
  await expect(model.locator('option')).toHaveText(['Auto', 'Fable 5.2', 'Opus 5.5', 'Sonnet 5.5']);
  await expect(pools.getByTestId('default-model-note')).not.toBeEmpty();
  const auto = await pools.getByTestId('default-model-note').textContent();
  await model.selectOption('sonnet');
  await expect(pools.getByTestId('default-model-note')).not.toHaveText(auto!);
  await model.selectOption('auto');
  await expect(pools.getByTestId('default-model-note')).toHaveText(auto!);
});

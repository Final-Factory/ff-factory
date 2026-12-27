import { expect, openPortalSettings, signIn, test, uniqDigits } from './fixtures.ts';

// The admin's login of e2e/server.ts (importing it would start a server).
const ADMIN = 'boss';
const ADMIN_PASSWORD = 'e2e-password-975';

// A page's service worker takes the requests past page.route in WebKit.
test.use({ serviceWorkers: 'block' });

/**
 * w8938: the admin's People list is a card per person, with a named role per project, not a table with a column per
 * project. The table was wider than the sheet on a phone (and would be on a desktop from the third project), and the
 * one-time password link showed under the whole list, below the fold, so "Password link" seemed to do nothing.
 */
test("the admin's People list fits the sheet, and a password link opens in its person's card", async ({ page }, info) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  await page.goto('/');
  const sheet = await openPortalSettings(page);
  const people = sheet.getByTestId('people-admin');
  await expect(people).toBeVisible();

  // A person's role in a project is a select named for both; the admin holds every project and has none to set.
  const mate = people.getByTestId('person-teammate');
  await expect(mate.getByLabel('Team Mate in Final Factory')).toHaveValue('member');
  const boss = people.getByTestId('person-boss');
  await expect(boss).toContainText('Owner of every project');
  await expect(boss.locator('select')).toHaveCount(0);

  // Nothing in the section reaches past the section, and the section stays inside the sheet. (The sheet's own scroll width
  // is not asked: Playwright's WebKit draws a 10 px scrollbar no phone has, and at times lays the sheet out before it shows.)
  const fit = () =>
    people.evaluate((root) => {
      const body = (root.closest('.modal-body') ?? root.closest('.modal')) as HTMLElement;
      const edge = Math.min(root.getBoundingClientRect().right, body.getBoundingClientRect().left + body.clientLeft + body.clientWidth);
      const wide: string[] = [];
      for (const el of root.querySelectorAll<HTMLElement>('*')) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > edge + 0.5) wide.push(`${el.tagName.toLowerCase()}.${el.className}: ${Math.round(r.right - edge)}px past`);
      }
      return wide.slice(0, 6);
    });
  expect(await fit()).toEqual([]);

  // A new person: their card comes with the one-time link in it, in view.
  const login = `e2e-${info.project.name.startsWith('mobile') ? 'phone' : 'desk'}-${uniqDigits(6)}`;
  const form = people.getByTestId('person-new');
  const addPerson = form.getByRole('button', { name: 'Add person' });
  await expect(addPerson).toBeDisabled();
  await form.getByLabel('Login', { exact: true }).fill(login);
  await form.getByLabel('Display name', { exact: true }).fill('New Hand');
  await form.getByLabel('The new person in Final Factory').selectOption('member');
  await addPerson.click();
  const card = people.getByTestId(`person-${login}`);
  await expect(card.getByLabel('New Hand in Final Factory')).toHaveValue('member');
  const link = card.getByTestId('person-link');
  await expect(link).toBeInViewport();
  await expect(link.getByLabel("New Hand's one-time link")).toHaveValue(/\/set-password#t=/);
  expect(await fit()).toEqual([]);
  await link.getByRole('button', { name: 'Done' }).click();
  await expect(people.getByTestId('person-link')).toHaveCount(0);

  // "Password link" makes a new one, again in that person's card; a role change saves.
  await card.getByRole('button', { name: 'Password link' }).click();
  await expect(card.getByTestId('person-link')).toBeInViewport();
  await card.getByTestId('person-link').getByRole('button', { name: 'Done' }).click();

  // w10947: a link a CLI or an orchestrator made waits in the person's card, and only the admin's click shows it.
  const expires = Date.now() + 3600_000;
  await page.route('**/api/admin/people', async (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { ...(await (await r.fetch()).json()), links: { [login]: expires } } }) : r.fallback()));
  await page.route(`**/api/admin/people/${login}/link`, (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { link: 'https://portal.example/set-password#t=waiting', expires } }) : r.fallback()));
  await card.getByLabel('New Hand in Final Factory').selectOption('owner');
  const waiting = card.getByTestId(`waiting-link-${login}`);
  await expect(waiting).toContainText('waits here until');
  await expect(card).not.toContainText('#t=');
  expect(await fit()).toEqual([]);
  await card.screenshot({ path: info.outputPath('waiting-link.png') });
  await waiting.getByRole('button', { name: 'Show the waiting link' }).click();
  await expect(card.getByLabel("New Hand's one-time link")).toHaveValue('https://portal.example/set-password#t=waiting');
  await expect(card.getByTestId('person-link')).toContainText('It opens once.');
  await expect(waiting).toHaveCount(0);
  await expect(card.getByLabel('New Hand in Final Factory')).toHaveValue('owner');
  type People = { people: { userId: string; projects: Record<string, string> }[] };
  await expect.poll(async () => ((await (await page.request.get('/api/admin/people')).json()) as People).people.find((p) => p.userId === login)?.projects['final-factory']).toBe('owner');
});

/**
 * w8938: the new project form is drawn with the app's inputs and buttons. Its checkbox took the text inputs' rule (a box as
 * wide as their column, its words in the next column), and the popover under the tab bar's "+" had no way out but the "+".
 */
test("the admin's new project form: a checkbox its own size, and Cancel closes the popover", async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  await page.goto('/');
  await page.getByTestId('project-tab-add').click();
  const form = page.getByTestId('project-new');
  await expect(form.getByLabel('Project name')).toBeVisible();
  const box = await form.getByRole('checkbox').boundingBox();
  expect(box?.width).toBeLessThan(24);
  await expect(form.getByRole('button', { name: 'Add project' })).toBeDisabled();
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(form).toHaveCount(0);

  // The same form in Portal settings has no Cancel: there is nothing to close.
  const sheet = await openPortalSettings(page);
  const inSheet = sheet.getByTestId('projects-admin').getByTestId('project-new');
  await expect(inSheet.getByLabel('Project name')).toBeVisible();
  await expect(inSheet.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
  await expect(sheet.getByTestId('admin-project-final-factory')).toContainText('Final Factory');
});

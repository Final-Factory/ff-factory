import { expect, signIn, test } from './fixtures.ts';

/**
 * w8913 (docs/multi-project.md, docs/identity.md "Projects and grants"): a login of another project only (outsider,
 * Wingman, e2e/server.ts) opens Final Factory's page and sees its own projects, never the app; Final Factory's people
 * never name it.
 */
test('a login without the Final Factory grant sees its own projects, and nothing of Final Factory', async ({ page }) => {
  await signIn(page, 'outsider', 'e2e-password-864');
  await page.goto('/');
  const card = page.getByTestId('no-access');
  await expect(card).toBeVisible();
  await expect(card.locator('h1')).toHaveText('Out Sider', { useInnerText: true });
  await expect(card.getByRole('link', { name: 'Wingman' })).toHaveAttribute('href', '/p/wingman/');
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

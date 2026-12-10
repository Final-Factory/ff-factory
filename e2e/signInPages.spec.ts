import type { Page } from '@playwright/test';
import { PASSWORD, USER, expect, expectNoHorizontalOverflow, test } from './fixtures.ts';

// w8938: the two pages of the portal that are not the app. Each is reached by a link someone hands a person (a one-time
// password link, an Antigravity CLI sign-in link) and is opened on a phone as often as on a desk. Both were wider than a
// phone's screen (a content-box card as wide as the screen plus its padding), the sign-in page's "Log in to the portal"
// link was the browser's dark blue on a dark card, and after that login the person had to find the link again.

// The second test answers the sign-in's API itself; the app's service worker must not stand in between.
test.use({ serviceWorkers: 'block' });

const ID = 'abcdef012345';
const AGY = `/agy-sign-in/${ID}`;

/** The card is inside the screen with room on both sides, and nothing scrolls sideways. */
async function expectCardFits(page: Page, selector: string) {
  await expectNoHorizontalOverflow(page);
  const box = (await page.locator(selector).boundingBox())!;
  expect(box.x, 'room left of the card').toBeGreaterThanOrEqual(8);
  expect(box.x + box.width, 'room right of the card').toBeLessThanOrEqual(page.viewportSize()!.width - 8);
}

test('the Antigravity sign-in page fits the screen, and the login it asks for comes back to it', async ({ page }) => {
  await page.goto(AGY);
  const status = page.locator('#status');
  const link = status.getByRole('link', { name: 'Log in to the portal' });
  await expect(link).toBeVisible();
  await expect(status).toHaveText('Log in to the portal first. It brings you back to this page.');
  await expectCardFits(page, 'main');
  // A link on this dark card is the portal's accent, not the browser's default dark blue.
  expect(await link.evaluate((a) => getComputedStyle(a).color)).toBe('rgb(255, 181, 77)');

  // The login: the portal's own page, which goes back to the sign-in instead of opening the app.
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/\\?next=%2Fagy-sign-in%2F${ID}$`));
  await page.locator('input[name="username"]').fill(USER);
  await page.locator('input[name="password"]').fill(PASSWORD);
  const submit = page.getByRole('button', { name: 'Sign in' });
  await submit.click();
  // The server hashes at most two passwords at once and answers "Busy" to the rest (e2e/login.spec.ts): press again then.
  await expect(async () => {
    const busy = (await page.locator('.login-err').allTextContents()).some((t) => t.startsWith('Busy'));
    if (busy && (await submit.isEnabled())) await submit.click();
    await expect(page).toHaveURL(new RegExp(`${AGY}$`), { timeout: 1500 });
  }).toPass({ intervals: [200, 400, 800], timeout: 20_000 });

  // Signed in now, and no sign-in runs under this id: the page says so in its own words and offers the way on.
  await expect(status).toContainText('No sign-in waits under this link any more');
  await expect(status).toContainText('Ask your orchestrator for a new link.');
  await expect(page.getByRole('link', { name: 'Open the portal' })).toBeVisible();
  await expectCardFits(page, 'main');
});

test('the Antigravity sign-in page carries on once the person is logged in, and its two steps fit the screen', async ({ page }) => {
  let state: 'out' | 'member' | 'link' = 'out';
  await page.route(new RegExp(`/api/vault-agy/${ID}$`), (route) =>
    state === 'out'
      ? route.fulfill({ status: 401, json: { error: 'unauthorized' } })
      : state === 'member'
        ? route.fulfill({ status: 403, json: { error: 'only an owner manages the token vault' } })
        : route.fulfill({ json: { signIn: { id: ID, name: 'agy-ben', state: 'link', url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=e2e&state=e2e', startedAt: Date.now() } } }),
  );
  await page.goto(AGY);
  const status = page.locator('#status');
  await expect(status.getByRole('link', { name: 'Log in to the portal' })).toBeVisible();

  // Logged in meanwhile in another tab, as someone who is no owner: the page looks again when it shows again.
  const shown = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  state = 'member';
  await shown();
  await expect(status).toHaveText('Only an owner can finish this sign-in, and this browser is logged in as someone who is not one.');
  await expect(page.getByRole('link', { name: 'Open the portal' })).toBeVisible();

  // As the owner: the two steps, the Google link in a tab of its own.
  state = 'link';
  await page.reload();
  const google = page.getByRole('link', { name: 'Sign in with Google' });
  await expect(google).toBeVisible();
  await expect(google).toHaveAttribute('href', /^https:\/\/accounts\.google\.com\//);
  await expect(google).toHaveAttribute('target', '_blank');
  await expect(status).toHaveText('For the vault entry agy-ben. The link works for 15 minutes.');
  const finish = page.getByRole('button', { name: 'Finish sign-in' });
  await expect(finish).toBeVisible();
  // w8981: one lit button at a time: Finish waits for a pasted code.
  await expect(finish).toBeDisabled();
  await page.getByLabel(/Google then shows a code/).fill('4/0Abc');
  await expect(finish).toBeEnabled();
  await page.getByLabel(/Google then shows a code/).fill('');
  await expect(finish).toBeDisabled();
  await expect(page.getByRole('link', { name: 'Open the portal' })).toBeHidden();
  await expectCardFits(page, 'main');
});

test('the set-password page fits the screen', async ({ page }) => {
  await page.goto('/set-password#t=not-a-token');
  await expect(page.getByRole('heading', { name: 'Set your password' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Set password and log in' })).toBeVisible();
  await expectCardFits(page, 'form');
});

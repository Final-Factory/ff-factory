import { appState, expect, go, test, useTool, uniq } from './fixtures.ts';

/**
 * w8984 (the w8938 walk): an address that names something the portal does not hold says so, rather than showing a page
 * as if the link had worked or claiming the thing was removed.
 */
test("a request's address the ledger does not hold says it was not found, once the ledger is in", async ({ authed: page }) => {
  // One request, so the newest id is known and a number past it is "no such request".
  const me = await appState(page.request);
  await useTool(page.request, me.orchestratorId, 'request_work', { title: `Not found ${uniq()}`, brief: 'For the not-found notice.' });
  const panel = page.locator('.dispatcher-panel');

  await go(page, '#/dispatcher/w99999999');
  const notice = panel.getByTestId('request-not-found');
  await expect(notice).toHaveText(/There is no request w99999999 yet\./);
  // An id at or under the newest may be an older closed one the page does not hold: it never claims that one never was.
  await go(page, '#/dispatcher/w0');
  await expect(notice).toHaveText(/Request w0 was not found: it is not open, and did not close in the last 3 days\./);
  await notice.getByRole('button', { name: 'Show all requests' }).click();
  await expect(page).toHaveURL(/#\/dispatcher$/);
  await expect(notice).toHaveCount(0);

  // A request the page holds: no notice.
  const held = (await appState(page.request)).work![0].id;
  await go(page, `#/dispatcher/${held}`);
  await expect(panel.getByTestId(`work-${held}`).or(panel.getByTestId(`live-${held}`)).first()).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test("a computer's address that names no computer says the name is not known", async ({ authed: page }) => {
  await go(page, '#/machine/nope');
  const missing = page.getByTestId('not-found');
  await expect(missing).toContainText('The portal does not know a computer called “nope”.');
  await expect(missing).not.toContainText('no longer exists');
  await missing.getByRole('button', { name: 'Back to the orchestrator' }).click();
  await expect(page).not.toHaveURL(/#\/machine\//);
});

import { expect, expectPaneTitle, go, isMobile, test, uniq } from './fixtures.ts';

/**
 * w7259: the Max, standing agent and Waiting on you titles are drawn like the Orchestrator's (15 px, 650), as w6907 did for
 * the Dispatcher's. They were 17 px at 680 (Waiting on you 15 px at 680). The provider pane's is checked in
 * provider.spec.ts, whose servers switch FFBox on. With PANE_STILLS=<folder> the test also saves the review's stills.
 */
test('the Max, standing agent and Waiting on you titles match the Orchestrator title (w7259)', async ({ authed: page }) => {
  await go(page, '#/max');
  await expectPaneTitle(page, 'max', page.getByTestId('max-panel').locator('.sb-head-top h2'));

  const res = await page.request.post('/api/standing', {
    data: { name: `Triage ${uniq('sa')}`, charter: 'Check the build folder and say what you found.', trigger: { kind: 'manual' }, machineId: 'pc' },
  });
  expect(res.ok()).toBe(true);
  const agent = (await res.json()) as { id: string };
  try {
    await go(page, `#/agent/${agent.id}`);
    await expectPaneTitle(page, 'standing', page.locator('.sa-panel .sb-head-top h2'));
  } finally {
    await page.request.delete(`/api/standing/${agent.id}`);
  }

  // Waiting on you: the home page's right panel from 1280 px, its own page on a phone.
  await go(page, isMobile(page) ? '#/waiting' : '#/');
  await expectPaneTitle(page, 'waiting', page.getByTestId('waiting-panel').locator('.wp-title h2'));
});

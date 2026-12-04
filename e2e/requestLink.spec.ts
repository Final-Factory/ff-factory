import { appState, expect, go, isMobile, patchWork, sendMessage, test, uniq, useTool } from './fixtures.ts';

/**
 * w7954: a request's link in the orchestrator's chat opens the Requests tab scrolled to that request, open and
 * highlighted, and shows it ("shown from link") even when the saved filters hide it, for that visit only. The pure
 * rules (which request is the extra row, the row's id) are server/ledgerLink.test.ts. With REQLINK_STILLS=<folder> the
 * test saves the stills the review looks at.
 */
test('a request link scrolls to the request, shows it while the filters hide it, and a normal visit drops it', async ({ authed: page }) => {
  const tag = uniq('reqlink');
  const me = await appState(page.request);
  const file = async (title: string) => (await useTool(page.request, me.orchestratorId, 'request_work', { title: `${title} ${tag}`, brief: `For the request link ${tag}.` })).match(/Filed (w\d+)/)![1];
  // Enough queued requests that the list scrolls, and two the "Queued" filter hides: an open one and a closed one.
  const filler: string[] = [];
  for (let i = 0; i < 14; i++) filler.push(await file(`Queued filler ${i}`));
  for (const id of filler) await patchWork(page.request, id, { status: 'queued', queuedFor: { at: new Date().toISOString(), needs: ['nowhere'] } });
  const done = await file('Closed and linked');
  await patchWork(page.request, done, { status: 'done' });
  const fresh = await file('Open and linked');
  // Open, but not queued: merged with a step after the merge left (a follow-up, as in ledger.spec.ts).
  await patchWork(page.request, fresh, {
    status: 'active',
    prs: [{ repo: 'Final-Factory/FinalFactory', number: 7954, state: 'merged', at: new Date().toISOString() }],
    log: ['01:50 PR #7954 merged; still open: its brief asks for a step after the merge (a check, an audit, a verification)'],
  });

  const stills = process.env.REQLINK_STILLS;
  const shot = async (name: string) => {
    if (!stills) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${stills}/${test.info().project.name}-${name}.png` });
  };

  // The saved filter: queued only (kept in this browser, w418).
  await go(page, '#/dispatcher');
  const panel = page.locator('.dispatcher-panel');
  await panel.getByTestId('ledger-states').getByTestId('ledger-state-queued').click();
  await expect(panel.getByTestId('ledger-state-queued')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.getByTestId(`work-${done}`)).toHaveCount(0);
  await expect(panel.getByTestId(`live-${fresh}`)).toHaveCount(0);
  await expect(panel.getByTestId(`work-${fresh}`)).toHaveCount(0);

  await go(page, '#/');
  await sendMessage(page.request, me.orchestratorId, `Closed one is ${done}, open one is ${fresh} (${tag}).`);
  const links = page.locator('.orch .msg-assistant', { hasText: `Echo: Closed one is ${done}` }).filter({ hasText: tag }).locator('a.id-link');
  await expect(links).toHaveText([done, fresh]);

  // The closed request, hidden by the filter: shown from the link, in view, open and highlighted.
  await links.nth(0).click();
  await expect(page).toHaveURL(new RegExp(`#/dispatcher/${done}$`));
  const extra = panel.getByTestId('ledger-linked');
  const row = extra.getByTestId(`work-${done}`);
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('id', `work-${done}`);
  await expect(row.getByTestId('work-from-link')).toHaveText('shown from link');
  await expect(row).toHaveClass(/work-row-flash/);
  await expect(row).toHaveClass(/\bopen\b/);
  await expect(row).toBeInViewport();
  await shot('1-closed-from-link');
  // The highlight is brief.
  await expect(row).not.toHaveClass(/work-row-flash/, { timeout: 5000 });
  // The saved filter is untouched.
  await expect(panel.getByTestId('ledger-state-queued')).toHaveAttribute('aria-pressed', 'true');

  if (!isMobile(page)) {
    // The open one from the chat beside the panel, with the list scrolled away to its end first.
    await panel.locator('.sa-scroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await links.nth(1).click();
    await expect(page).toHaveURL(new RegExp(`#/dispatcher/${fresh}$`));
    const open = panel.getByTestId('ledger-linked').getByTestId(`work-${fresh}`);
    await expect(open).toBeInViewport();
    await expect(open).toHaveClass(/work-row-flash/);
    // Only the newest link's request is the extra row.
    await expect(panel.getByTestId(`work-${done}`)).toHaveCount(0);
    // The same link again while the tab is on it (no hashchange): scrolled to and highlighted again.
    await expect(open).not.toHaveClass(/work-row-flash/, { timeout: 5000 });
    await panel.locator('.sa-scroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(open).not.toBeInViewport();
    await links.nth(1).click();
    await expect(open).toBeInViewport();
    await expect(open).toHaveClass(/work-row-flash/);
  }

  // Away and back the normal way: the filter applies again, and the linked request is gone.
  await go(page, '#/');
  await go(page, '#/dispatcher');
  await expect(panel.getByTestId('ledger-state-queued')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.getByTestId(`work-${filler[0]}`)).toBeVisible();
  await expect(panel.getByTestId('ledger-linked')).toHaveCount(0);
  await expect(panel.getByTestId(`work-${done}`)).toHaveCount(0);
  await expect(panel.getByTestId(`work-${fresh}`)).toHaveCount(0);
  await shot('2-back-filters-apply');

  // Leave the filter as other tests expect it.
  await panel.getByTestId('ledger-state-clear').click();
});

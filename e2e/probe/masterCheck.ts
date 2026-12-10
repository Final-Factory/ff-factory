import { expect, type Page } from '@playwright/test';
import { PROBE_ANSWERED, PROBE_OPTIONS, PROBE_REPLY } from '../../server/probeChat.ts';

/**
 * w8927: the "All projects" check (w8925, docs/master-view.md) as a probe login sees it, shared by the live run
 * (e2e/probe/master-view.spec.ts, `fffctl user probe --browser master-view`) and CI's (e2e/masterProbe.spec.ts). A probe
 * login's own orchestrator never runs (server/probeChat.ts): each message gets the probe's line back and a card, so the check
 * spends nothing and makes its own cards.
 *
 * A login of one project: the page opens and there is no All projects tab. Of two or more: All projects opens; in each of
 * `send` the message goes, comes back as the person's line, and the probe's reply follows; then each project's card is
 * answered from the Waiting list, the answer is recorded, and the card goes.
 */
export async function masterCheck(page: Page, o: { login: string; projects: string[]; send: string[]; still: (name: string) => Promise<void> }) {
  await page.goto('/');
  await expect(page.getByTestId('project-tabs').or(page.locator('.sidebar')).first()).toBeVisible();
  if (o.projects.length < 2) {
    await expect(page.getByTestId('project-tab-all')).toHaveCount(0);
    await o.still('one-project');
    return;
  }
  await page.getByTestId('project-tab-all').click();
  const view = page.getByTestId('master-view');
  await expect(view).toBeVisible();
  await expect(page.getByTestId('project-tab-all')).toHaveAttribute('aria-current', 'page');
  await o.still('all-projects');

  const chat = page.getByRole('tab', { name: 'Chat' });
  const waiting = page.getByTestId('master-waiting-switch');
  // On a phone one pane shows at a time; on a desktop both, and the switch is hidden.
  const show = async (tab: typeof chat) => {
    if (await tab.isVisible()) await tab.click();
  };
  const lines = page.getByTestId('master-lines');

  for (const p of o.send) {
    await show(chat);
    // w8929 (#2108): the box is the shared composer, and a "To" list picks the project; a project that is down is
    // marked so in the header and cannot be picked.
    const to = page.getByTestId('master-to');
    await expect(to.locator(`option[value="${p}"]`), `${p} is one of the targets`).toBeAttached();
    await expect(page.getByTestId(`master-project-${p}`), `${p} is running (not marked down)`).not.toHaveClass(/down/);
    await expect(to.locator(`option[value="${p}"]`), `${p} can be picked`).not.toHaveAttribute('disabled', '');
    const words = `probe check from ${o.login} to ${p} at ${new Date().toISOString()}`;
    await to.selectOption(p);
    const composer = page.locator('.master-composer');
    await composer.locator('.composer-input').fill(words);
    await composer.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(lines.locator(`[data-testid^="master-line-${p}-"]`, { hasText: words }), `${p}: the message comes back as the person's line`).toBeVisible({ timeout: 20_000 });
    await expect(lines.locator(`[data-testid^="master-line-${p}-"]`, { hasText: PROBE_REPLY }).last(), `${p}: the probe's reply follows`).toBeVisible({ timeout: 20_000 });
  }
  await o.still('sent');

  const yes = PROBE_OPTIONS[0].label;
  for (const [i, p] of o.send.entries()) {
    await show(waiting);
    const cards = page.getByTestId('master-waiting').locator(`[data-testid^="master-card-${p}-"]:not([data-testid$="-q"])`, { has: page.getByTestId('qc-option').filter({ hasText: yes }) });
    await expect(cards.first(), `${p}: its card is on the Waiting list`).toBeVisible({ timeout: 20_000 });
    const before = await cards.count();
    if (i === 0) await o.still('waiting');
    await cards.first().getByTestId('qc-option').filter({ hasText: yes }).click();
    await expect(cards, `${p}: the answered card goes`).toHaveCount(before - 1, { timeout: 20_000 });
    await show(chat);
    await expect(lines.locator(`[data-testid^="master-line-${p}-"]`, { hasText: PROBE_ANSWERED }).last(), `${p}: the answer is recorded`).toBeVisible({ timeout: 20_000 });
  }
  await o.still('answered');
}

import { expect, signIn, test, uniqDigits } from './fixtures.ts';
import { PROBE_REPLY } from '../server/probeChat.ts';
import { isOwnerAll, openAll, timeAllChatTurn, upProjects, usableAt } from './probe/speedMeasure.ts';

// Logins of e2e/server.ts (importing it would start a server).
const MEMBER_PROBE = 'probe-0e2e0e2e';
const MEMBER_PASSWORD = 'e2e-password-929';
const OWNER_PROBE = 'probe-0e2e0e2f';
const OWNER_PASSWORD = 'e2e-password-931';
const REPLY_WORDS = PROBE_REPLY.split(':')[0];

/**
 * w9959: CI coverage for the live speed probes' shared helpers (e2e/probe/speedMeasure.ts) as both a portal owner
 * (unified #/portal Shell since w9008, PR #2213) and a multi-project member (MasterView). Catches selector or layout
 * drift in CI before `fffctl user probe --owner --browser speed-*` runs on the live portal.
 */
test.describe('speed probe helpers (w9959)', () => {
  test.use({ serviceWorkers: 'block' });

  test('owner probe: All projects load, reload, tab switch, Portal settings, and chat turn', async ({ page }) => {
    await signIn(page, OWNER_PROBE, OWNER_PASSWORD);
    await page.goto('/');
    await expect(page.getByTestId('project-tab-all')).toBeVisible({ timeout: 30_000 });
    await openAll(page);
    expect(await isOwnerAll(page)).toBe(true);

    // Warm reload stays on #/portal and becomes usable.
    await page.reload();
    expect(await usableAt(page)).toBeGreaterThan(0);

    // Up projects from tabs (wingman is down in e2e, final-factory is up).
    const up = await upProjects(page, ['final-factory', 'wingman']);
    expect(up).toContain('final-factory');

    // Switch to project tab and back to All projects.
    await page.getByTestId('project-tab-final-factory').click();
    await expect(page.getByTestId('project-tab-final-factory')).toHaveAttribute('aria-current', 'page');
    await page.getByTestId('project-tab-all').click();
    expect(await usableAt(page)).toBeGreaterThan(0);

    // Portal settings sheet opens and closes.
    const open = page.getByTestId('portal-settings-open');
    await expect(open).toBeVisible();
    await open.click();
    await expect(page.locator('.modal [data-testid="portal-settings"]')).toBeVisible();
    await page.locator('.modal').getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('.modal')).toHaveCount(0);

    // Send one chat turn in the unified master orchestrator chat and time both shown and probe reply.
    const turn = await timeAllChatTurn(page, {
      owner: true,
      words: `w9959 owner speed check ${uniqDigits()}`,
      replyWords: REPLY_WORDS,
    });
    expect(turn.shown).toBeGreaterThanOrEqual(0);
    expect(turn.answered).toBeGreaterThanOrEqual(0);
  });

  test('member probe: All projects load, reload, up projects, and chat turn', async ({ page }) => {
    await signIn(page, MEMBER_PROBE, MEMBER_PASSWORD);
    await page.goto('/');
    await expect(page.getByTestId('project-tab-all')).toBeVisible({ timeout: 30_000 });
    await openAll(page);
    expect(await isOwnerAll(page)).toBe(false);

    await page.reload();
    expect(await usableAt(page)).toBeGreaterThan(0);

    const up = await upProjects(page, ['final-factory', 'wingman']);
    expect(up).toContain('final-factory');

    const chatTab = page.getByRole('tab', { name: 'Chat' });
    if (await chatTab.isVisible()) await chatTab.click();
    const turn = await timeAllChatTurn(page, {
      owner: false,
      project: 'final-factory',
      words: `w9959 member speed check ${uniqDigits()}`,
      replyWords: REPLY_WORDS,
    });
    expect(turn.shown).toBeGreaterThanOrEqual(0);
    expect(turn.answered).toBeGreaterThanOrEqual(0);
  });
});

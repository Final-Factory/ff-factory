import { expect } from '@playwright/test';
import { signIn, test } from './fixtures.ts';
import { VIEWS, viewsCheck, watchErrors } from './probe/viewsCheck.ts';

/**
 * w10824: the live check `fffctl user probe --browser views` (e2e/probe/viewsCheck.ts), here against e2e's portal, so a change
 * that breaks it fails CI and not the live run.
 */
test.describe('w10824 views probe', () => {
  test.use({ serviceWorkers: 'block' });
  test('chat, ledger, machines and Settings open with no browser error', async ({ page }) => {
    await signIn(page);
    const errors = watchErrors(page);
    const times = await viewsCheck(page, 2);
    for (const v of VIEWS) expect(times[v], v).toHaveLength(2);
    expect(errors).toEqual([]);
  });
});

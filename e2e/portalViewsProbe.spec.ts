import { signIn, test } from './fixtures.ts';
import { portalViewsCheck } from './probe/portalViewsCheck.ts';

// Logins of e2e/server.ts (importing it would start a server).
const OWNER_PROBE = 'probe-0e2e0e2f';
const OWNER_PROBE_PASSWORD = 'e2e-password-931';
const JUGGLER = 'juggler';
const JUGGLER_PASSWORD = 'e2e-password-357';

/**
 * w8997: the live check of All projects' own Dispatcher and Workers in `fffctl user probe --owner --browser look`
 * (e2e/probe/portalViewsCheck.ts), here against e2e's portal, so a change that breaks it fails CI and not the live run.
 * The owner probe holds the portal: it gets the views, each listing the portal ledger's only. A member gets none.
 */
test.describe('w8997 portal views probe', () => {
  test.use({ serviceWorkers: 'block' });
  test("an owner probe sees All projects' Dispatcher and Workers list the portal's ledger only", async ({ page }) => {
    await signIn(page, OWNER_PROBE, OWNER_PROBE_PASSWORD);
    await portalViewsCheck(page, { manages: true, still: async () => undefined });
  });
  test('a member gets no All projects Dispatcher or Workers', async ({ page }) => {
    await signIn(page, JUGGLER, JUGGLER_PASSWORD);
    await portalViewsCheck(page, { manages: false, still: async () => undefined });
  });
});

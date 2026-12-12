import { expect, signIn, test } from './fixtures.ts';
import { pickerCheck } from './probe/pickerCheck.ts';

// A login of e2e/server.ts (importing it would start a server).
const OWNER_PROBE = 'probe-0e2e0e2f';
const OWNER_PROBE_PASSWORD = 'e2e-password-931';

/**
 * w8939: the live check of `fffctl user probe --owner --browser picker` (e2e/probe/pickerCheck.ts), here against e2e's
 * portal, so a change that breaks it fails CI and not the live run. The owner probe owns Final Factory (the hub) and is a
 * member of Wingman: a message the rules cannot place gets the "Which project is this for?" panel with the portal first and
 * recommended (its router asks no model, server/masterRouter.ts PROBE_WHY), and "restart the portal" goes to the hub.
 */
test.describe('owner probe', () => {
  // The service worker would answer around the page in WebKit; this check reads the live answers.
  test.use({ serviceWorkers: 'block' });
  test('an owner probe sees the portal first in the Which project panel, and a portal message goes to the hub', async ({ page }) => {
    await signIn(page, OWNER_PROBE, OWNER_PROBE_PASSWORD);
    await pickerCheck(page, { hub: 'Ryding Factory', still: async () => undefined });
    // Nothing was started for it: its own orchestrator stays as it was made.
    const r = await page.request.post('/api/for-me/orchestrator', { data: {} });
    expect(r.status()).toBe(200);
    expect(['starting', 'running']).not.toContain(((await r.json()) as { status: string }).status);
  });
});

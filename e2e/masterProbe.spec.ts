import { expect, signIn, test } from './fixtures.ts';
import { masterCheck } from './probe/masterCheck.ts';

// A login of e2e/server.ts (importing it would start a server).
const PROBE_LOGIN = 'probe-0e2e0e2e';
const PROBE_PASSWORD = 'e2e-password-929';

/**
 * w8927: the live check of `fffctl user probe --browser master-view` (e2e/probe/masterCheck.ts), here against e2e's portal,
 * so a change that breaks it fails CI and not the live run. The probe login holds Final Factory and Wingman (whose cell does
 * not run in e2e): it writes to Final Factory, sees the probe's reply, answers the probe's card from Waiting on you, and its
 * answer is recorded. No orchestrator starts (server/probeChat.ts).
 */
test('a probe login drives All projects: the probe answers, and its card answers and goes', async ({ page }) => {
  await signIn(page, PROBE_LOGIN, PROBE_PASSWORD);
  await masterCheck(page, { login: PROBE_LOGIN, projects: ['final-factory', 'wingman'], send: ['final-factory'], still: async () => undefined });
  // Nothing was started for it: its own orchestrator stays as it was made.
  const r = await page.request.post('/api/for-me/orchestrator', { data: {} });
  expect(r.status()).toBe(200);
  expect(['starting', 'running']).not.toContain(((await r.json()) as { status: string }).status);
});

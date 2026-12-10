import { defineConfig, devices } from '@playwright/test';

/**
 * w8927 (docs/multi-project.md §10): the live browser checks of `fffctl user probe --browser NAME` (server/liveBrowser.ts),
 * against the running portal as the probe login, never in CI's e2e run (playwright.config.ts leaves e2e/probe out). Everything
 * comes from the environment liveBrowser.ts sets: the portal (FFF_LIVE_BASE), the signed-in storage state (FFF_LIVE_STATE),
 * where scratch goes (FFF_LIVE_TMP). One worker, no retries: the portal's VM has two cores and the ops worker's unit a cap on
 * tasks, and a live check that passes on its second try has not passed. Chromium only (the headless shell fff-update fetches),
 * at a desktop size and a phone size.
 */
const base = process.env.FFF_LIVE_BASE;
const state = process.env.FFF_LIVE_STATE;
if (!base || !state) throw new Error('e2e/probe runs from fffctl user probe --browser (FFF_LIVE_BASE and FFF_LIVE_STATE unset)');

// The ops worker's unit gives /dev/shm 16 MB: Chromium writes its shared memory to /tmp instead.
const launchOptions = { args: ['--disable-dev-shm-usage'] };

export default defineConfig({
  testDir: '.',
  outputDir: process.env.FFF_LIVE_TMP ?? './results',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: 0,
  fullyParallel: false,
  use: { baseURL: base, storageState: state, trace: 'off', video: 'off', screenshot: 'off' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, launchOptions } },
    // Pixel 7: 412 px wide, Chrome on Android (Chromium; the VM has no WebKit).
    { name: 'phone', use: { ...devices['Pixel 7'], launchOptions } },
  ],
});

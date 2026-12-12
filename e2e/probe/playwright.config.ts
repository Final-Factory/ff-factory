import { defineConfig, devices } from '@playwright/test';

/**
 * w8927 (docs/multi-project.md §10): the live browser checks of `fffctl user probe --browser NAME` (server/liveBrowser.ts),
 * against the running portal as the probe login, never in CI's e2e run (playwright.config.ts leaves e2e/probe out). Everything
 * comes from the environment liveBrowser.ts sets: the portal (FFF_LIVE_BASE), the signed-in storage state (FFF_LIVE_STATE),
 * where scratch goes (FFF_LIVE_TMP). One worker, no retries: the portal's VM has two cores and the ops worker's unit a cap on
 * tasks, and a live check that passes on its second try has not passed. Chromium only (the headless shell fff-update fetches),
 * at a desktop size and an iPhone's size.
 */
const base = process.env.FFF_LIVE_BASE;
const state = process.env.FFF_LIVE_STATE;
if (!base || !state) throw new Error('e2e/probe runs from fffctl user probe --browser (FFF_LIVE_BASE and FFF_LIVE_STATE unset)');

// The ops worker's unit gives /dev/shm 16 MB: Chromium writes its shared memory to /tmp instead.
// w8993: voice.spec.ts plays a clip through an AudioContext; a headless Chromium starts one suspended without a gesture
// otherwise, and the page gives up on a context still paused 1.5 s after the mic's click (web/src/voice/recorder.ts).
const launchOptions = { args: ['--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'] };

export default defineConfig({
  testDir: '.',
  outputDir: process.env.FFF_LIVE_TMP ?? './results',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: 0,
  fullyParallel: false,
  // w8993: a click that never lands (something covers its target) fails after 20 s with what covered it, instead of waiting
  // out the whole test's time with no still and no reason.
  use: { baseURL: base, storageState: state, trace: 'off', video: 'off', screenshot: 'off', actionTimeout: 20_000 },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, launchOptions } },
    // w8988: an iPhone's shape (390 px wide, touch, Safari's user agent) in Chromium: the VM has no WebKit, so this is the
    // iPhone's layout and not its engine (CI's e2e runs the engine, mobile-safari). Was a Pixel 7, 412 px wide.
    // w8993: every check runs at both sizes; none is left out of the phone's run (a left-out check hid that phone dictation was
    // never tested), and server/liveBrowser.ts fails a skipped one.
    { name: 'phone', use: { ...devices['iPhone 13'], viewport: { width: 390, height: 664 }, defaultBrowserType: 'chromium', launchOptions } },
  ],
});

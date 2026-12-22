import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';

// w8993: `fffctl user probe --projects IDS --browser voice --by LOGIN` (server/liveBrowser.ts). PR #2184 sent every voice call
// of the page to the hub's /api/voice instead of a project cell's /p/<id>/api/voice: a cell has voice turned off, and a
// project tab's Settings said "Local Whisper: unavailable (turned off in config.json (voice.enabled))". So, at a desktop and
// a phone size: the voice line of Settings (data-testid voice-engines) on each project tab says Whisper is there, and
// at both sizes a recorded clip played through the chat box's mic on a tab that is not Final Factory comes back as words in the
// box. Nothing is sent: the box is emptied at the end, so the probe login's chat is as it was. Each place prints a
// `voice:` line; stills go to FFF_LIVE_OUT, named by size and step.
const projects = (process.env.FFF_LIVE_PROJECTS ?? '').split(',').filter(Boolean);
const out = process.env.FFF_LIVE_OUT;
const pathOf = (p: string) => (p === 'final-factory' ? '/' : `/p/${p}/`);

// What a working voice line reads (web/src/components/Settings.tsx, VoiceSettings): a worker machine's GPU Whisper ("Whisper on
// beast's GPU (...)"), or the portal's own ("Local Whisper (large-v3-turbo): loaded on the GPU." / "...: installed; ...").
const WORKING = /Whisper on |Local Whisper \([^)]*\): (loaded|installed)/;

const stillOf = (page: Page, size: string) => {
  let n = 0;
  return async (name: string) => {
    if (out) await page.screenshot({ path: path.join(out, `${size}-${String(++n).padStart(2, '0')}-${name}.png`), animations: 'disabled' });
  };
};

test(`Settings' voice line says Whisper is there, in the tabs of ${projects.join(', ') || 'no project'}`, async ({ page }, info) => {
  test.skip(projects.length < 1, 'needs a project (--projects A,B)');
  test.setTimeout(150_000);
  const size = info.project.name;
  const still = stillOf(page, size);
  const sheet = page.locator('.modal:visible');
  const close = async () => {
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal:visible')).toHaveCount(0);
    // On a phone, Settings opened from the drawer, which stays open behind it, and its scrim covers the tab bar: close it as a
    // person does, with a tap on the scrim right of the drawer (w8993: the first phone run waited on the next tab's click).
    const scrim = page.locator('.shell.drawer-open > .scrim:visible');
    if (await scrim.count()) {
      const box = page.viewportSize();
      await scrim.first().click({ position: { x: (box?.width ?? 390) - 10, y: (box?.height ?? 664) / 2 } });
      await expect(page.locator('.shell.drawer-open:visible')).toHaveCount(0);
    }
  };
  // A project tab's Settings, as a person opens it: the sidebar's Settings button; on a phone the sidebar is a drawer, opened
  // by the Menu button of the page's top bar (web/src/components/Sidebar.tsx, ShellButtons.tsx). The pages of the tabs
  // opened before stay mounted, hidden: each locator is the tab's own page's.
  const openSettings = async (p: string) => {
    const mine = page.locator(`.project-page[data-project="${p}"]`);
    const menu = mine.locator('button[aria-label="Menu"]:visible').first();
    if (await menu.count()) await menu.click();
    await mine.locator('.sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(sheet).toBeVisible();
  };
  const open = async (p: string) => {
    const tab = page.getByTestId(`project-tab-${p}`);
    if (await tab.count()) {
      await tab.click();
      await expect(tab).toHaveAttribute('aria-current', 'page');
    } else {
      await page.goto(pathOf(p));
    }
    await expect(page.locator(`.project-page[data-project="${p}"] .sidebar`), `${p}: the project's own page is up`).toBeVisible({ timeout: 20_000 });
  };
  try {
    await page.goto(pathOf(projects[0]));
    await expect(page.locator(`.project-page[data-project="${projects[0]}"] .sidebar`)).toBeVisible({ timeout: 20_000 });

    // All projects (a login of two or more). Its Settings are the portal's (web/src/components/Settings.tsx,
    // PortalSettingsModal, from the button at the end of the tab bar, only for who manages the portal): the vault, people
    // and devices, with no voice section; the voice settings are each project's own (SettingsModal, VoiceSettings), and the
    // hub's /api/voice answers them all. So here: the sheet opens (when this login has it) and has no voice line to read.
    if (projects.length >= 2) {
      await page.getByTestId('project-tab-all').click();
      await expect(page.getByTestId('master-view')).toBeVisible();
      const gear = page.getByTestId('portal-settings-open');
      if (await gear.count()) {
        await gear.click();
        await expect(page.getByTestId('portal-settings')).toBeVisible();
        await expect(page.getByTestId('voice-engines'), 'All projects: the portal settings have no voice section').toHaveCount(0);
        console.log(`voice: all projects ${size}: the portal's settings open and hold no voice section (the voice line is each project's)`);
        await still('all-projects-settings');
        await close();
      } else {
        console.log(`voice: all projects ${size}: this login has no portal settings, so no settings to read`);
        await still('all-projects');
      }
    }

    for (const p of projects) {
      await open(p);
      await openSettings(p);
      const line = sheet.getByTestId('voice-engines');
      // The line reads "status unknown" until the page's first answer from /api/voice.
      await expect.poll(async () => (await line.textContent()) ?? '', { message: `${p}: the voice line shows Whisper`, timeout: 20_000 }).toMatch(WORKING);
      const text = ((await line.textContent()) ?? '').trim();
      expect(text, `${p}: the voice line does not say unavailable`).not.toContain('unavailable');
      console.log(`voice: ${p} ${size}: ${text}`);
      await line.scrollIntoViewIfNeeded();
      await still(`settings-${p}`);
      await close();
    }
  } catch (e) {
    await still('failed').catch(() => undefined); // what the page showed when it failed
    throw e;
  }
});

/**
 * Runs in the page, before its own scripts: the mic is a clip. getUserMedia answers with the stream of an AudioContext
 * destination node, and the clip (a WAV, base64) plays into it once, when the mic is asked for; silence follows. Must not use
 * anything from the module scope.
 */
function clipAsMic(wav: string) {
  const getUserMedia = async () => {
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const bytes = Uint8Array.from(atob(wav), (c) => c.charCodeAt(0));
    const clip = await ctx.decodeAudioData(bytes.buffer);
    const src = ctx.createBufferSource();
    src.buffer = clip;
    src.loop = false;
    src.connect(dest);
    await ctx.resume();
    src.start();
    return dest.stream;
  };
  if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = getUserMedia;
  else Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
}

// At both sizes (w8993, Ben: local Whisper "wherever he speaks", desktop and phone): the phone presses the mic with a touch tap,
// which the page takes by another path than a mouse press (web/src/components/Mic.tsx: pointerdown for a mouse, click for a tap).
test(`a recorded clip dictated into the chat box of ${projects[1] ?? 'the second project'} comes back as words`, async ({ page }, info) => {
  test.skip(projects.length < 2, 'needs a project that is not Final Factory (--projects final-factory,B)');
  test.setTimeout(150_000);
  const p = projects[1];
  const still = stillOf(page, info.project.name);
  const touch = Boolean(info.project.use.hasTouch);
  const press = (l: Locator) => (touch ? l.tap() : l.click());
  // e2e/probe/voice-clip.wav: 16 kHz mono 16-bit, about 11 s of John F. Kennedy's inaugural line from openai/whisper's own
  // tests ("...ask not what your country can do for you, ask what you can do for your country").
  const wav = fs.readFileSync(path.join(import.meta.dirname, 'voice-clip.wav')).toString('base64');
  // The prefs are the page's own, in localStorage under a key every project shares (web/src/voice/dictation.ts, not
  // storeKey's): Whisper chosen, nothing sent by itself, and no stop on a pause (the clip ends and its silence must not end the
  // recording before the check below does).
  await page.addInitScript(() => localStorage.setItem('ffsb.voice.prefs', JSON.stringify({ engine: 'whisper', autoSend: false, dictationAutoStop: false })));
  await page.addInitScript(clipAsMic, wav);

  const mine = page.locator(`.project-page[data-project="${p}"]`);
  const composer = mine.locator('.composer').first();
  const box = composer.locator('[role="textbox"]');
  const text = async () => ((await box.textContent()) ?? '').trim();
  try {
    await page.goto(pathOf(p));
    await expect(mine.locator('.sidebar')).toBeVisible({ timeout: 20_000 });
    await expect(box).toBeVisible();
    expect(await text(), 'the chat box starts empty').toBe('');

    await press(composer.getByRole('button', { name: 'Dictate' }));
    const bar = composer.locator('.dictation-bar');
    await expect(bar).toBeVisible();
    await expect(bar.locator('.engine-short')).toHaveText('Whisper');
    await expect(bar.locator('.rec-dot.live')).toBeVisible();
    await still('recording');
    // Record past the clip's end (about 11 s): until the time passes 0:12.
    await expect
      .poll(async () => {
        const m = /^(\d+):(\d\d)$/.exec(((await bar.locator('.dictation-time').textContent()) ?? '').trim());
        return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
      }, { message: 'the recording time passes 0:12', timeout: 40_000, intervals: [250] })
      .toBeGreaterThanOrEqual(12);
    await press(bar.getByRole('button', { name: 'Done' }));
    await expect.poll(text, { message: `${p}: the words of the clip land in the box`, timeout: 30_000 }).toMatch(/country/i);
    await expect(bar).toBeHidden({ timeout: 30_000 });
    const heard = await text();
    console.log(`voice: clip on ${p} ${info.project.name}${touch ? ' (touch taps)' : ''}: "${heard}"`);
    await still('clip');
    expect(heard.toLowerCase(), `${p}: the box holds what the clip says`).toContain('country');
  } catch (e) {
    await still('failed').catch(() => undefined);
    throw e;
  } finally {
    // Nothing was sent; the box is left empty (its draft is kept per project, so a leftover would show on the next visit).
    await box.click({ timeout: 5_000 }).catch(() => undefined);
    await page.keyboard.press('ControlOrMeta+A').catch(() => undefined);
    await page.keyboard.press('Delete').catch(() => undefined);
    await expect.poll(text, { message: 'the chat box is left empty', timeout: 5_000 }).toBe('').catch(() => undefined);
  }
});

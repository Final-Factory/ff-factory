import type { Page } from '@playwright/test';
import { BOX, appState, boxText, expect, isMobile, test, uniq } from './fixtures.ts';
import { fakeVoice } from './voice.ts';
import { VOICE_LINE } from '../shared/replies.ts';
import type { TranscriptEvent } from '../shared/types.ts';

/**
 * A message dictated with the page's mic reaches the orchestrator with the voice line (w8923, shared/replies.ts VOICE_LINE)
 * and shows a mic tag in the chat; a typed one has neither. The fake agent's "#whoami" says the sender line and " [voice]"
 * when the voice line came after it (e2e/fakeAgent.ts). Runs on the desktop and the phone layouts alike.
 */

type SpeechWindow = { __speech: { say(t: string, final?: boolean): void } };
const speak = (page: Page, text: string) => page.evaluate((t) => (window as unknown as SpeechWindow).__speech.say(t, true), text);

/** What the orchestrator was handed for the message carrying `tag` (its text), and what the fake agent answered to it. */
async function handed(page: Page, tag: string): Promise<{ text: string; answer: string }> {
  const id = (await appState(page.request)).orchestratorId;
  let out = { text: '', answer: '' };
  await expect(async () => {
    const evs = (await (await page.request.get(`/api/sessions/${id}/events?limit=500`)).json()) as TranscriptEvent[];
    const at = evs.findIndex((e) => e.kind === 'user' && e.text.includes(tag));
    expect(at).toBeGreaterThanOrEqual(0);
    const answer = evs.slice(at + 1).find((e) => e.kind === 'assistant' && e.text.startsWith('Sender: '));
    expect(answer).toBeTruthy();
    out = { text: (evs[at] as { text: string }).text, answer: (answer as { text: string }).text };
  }).toPass({ timeout: 20_000 });
  return out;
}

async function send(page: Page) {
  if (isMobile(page)) await page.locator('.orch .composer').getByRole('button', { name: 'Send' }).click();
  else await page.locator(`.orch ${BOX}`).press('Enter');
}

test('a dictated message reaches the orchestrator marked [voice] with a mic tag; a typed one is not marked', async ({ authed: page, browserName }) => {
  await page.addInitScript(fakeVoice, { fakeAudio: browserName === 'webkit' });
  await page.reload();
  const composer = page.locator('.orch .composer');
  const box = page.locator(`.orch ${BOX}`);

  // Dictated: the words land in the box, a typed word is added, then Send.
  const spoken = uniq('spoken');
  await composer.getByRole('button', { name: 'Dictate' }).click();
  await expect(composer.locator('.dictation-bar .dictation-interim')).toHaveText('Listening…');
  await speak(page, `#whoami ${spoken}`);
  await composer.locator('.dictation-bar').getByRole('button', { name: 'Done' }).click();
  await expect.poll(() => boxText(box)).toBe(`#whoami ${spoken}`);
  await box.focus();
  await page.keyboard.press('End');
  await page.keyboard.type(' ok');
  await send(page);
  const mine = page.locator('.orch .msg-user', { hasText: spoken });
  await expect(mine.getByTestId('msg-voice')).toHaveText('voice');
  // The bubble shows only the words; the orchestrator was handed the voice line after the sender line.
  await expect(mine.locator('.bubble-text')).toHaveText(`#whoami ${spoken} ok`);
  const v = await handed(page, spoken);
  expect(v.text).toBe(`${VOICE_LINE}#whoami ${spoken} ok`);
  expect(v.answer).toMatch(/^Sender: \[from [^\]]+\] \[voice\]$/);

  // Typed: no voice line, no tag. The box was emptied by the send, so dictation's mark went with it.
  const typed = uniq('typed');
  await box.fill(`#whoami ${typed}`);
  await send(page);
  const next = page.locator('.orch .msg-user', { hasText: typed });
  await expect(next.locator('.bubble-text')).toHaveText(`#whoami ${typed}`);
  await expect(next.getByTestId('msg-voice')).toHaveCount(0);
  const t = await handed(page, typed);
  expect(t.text).toBe(`#whoami ${typed}`);
  expect(t.answer).toMatch(/^Sender: \[from [^\]]+\]$/);
});

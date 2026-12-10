import { expect, test } from '@playwright/test';
import { PROBE_REPLY } from '../../server/probeChat.ts';
import { RUNS, nowIn, openAll, report } from './speedMeasure.ts';

// w8980: `fffctl user probe --projects IDS [--owner] --browser speed-chat --by LOGIN` (server/liveBrowser.ts). In the All
// projects chat, 10 messages (to each project in turn, picked under To): the ms from Send to the message on screen, and to the
// first words of the answer. A probe login's orchestrator never runs a model (server/probeChat.ts): its answer is the probe's
// line, written the moment the message lands, so the second time is the portal's own path (the send, the project's read of
// /for-me, the draw), without a model's thinking time.
const projects = (process.env.FFF_LIVE_PROJECTS ?? '').split(',').filter(Boolean);
const login = process.env.FFF_LIVE_LOGIN ?? 'probe';
/** The probe's answer as the page's text has it (its Markdown may set the rest apart). */
const REPLY_WORDS = PROBE_REPLY.split(':')[0];

test(`All projects chat, Send to on screen and to the answer, as the probe login of ${projects.join(', ')}`, async ({ page }, info) => {
  test.skip(projects.length < 2, 'All projects needs two projects (--projects A,B)');
  test.setTimeout(140_000);
  const size = info.project.name;
  await page.goto('/');
  await expect(page.getByTestId('project-tab-all')).toBeVisible({ timeout: 30_000 });
  await openAll(page);
  const chatTab = page.getByRole('tab', { name: 'Chat' });
  if (await chatTab.isVisible()) await chatTab.click();

  const shown: number[] = [];
  const answered: number[] = [];
  const composer = page.locator('.master-composer');
  // A project that is down cannot be picked under To: the messages go to the ones that answer, and the line says which.
  const up: string[] = [];
  for (const p of projects) if (!/\bdown\b/.test((await page.getByTestId(`master-project-${p}`).getAttribute('class')) ?? '')) up.push(p);
  for (let i = 0; i < RUNS; i++) {
    const p = up[i % up.length];
    const words = `speed probe ${i + 1} from ${login} to ${p} at ${new Date().toISOString()}`;
    await page.getByTestId('master-to').selectOption(p);
    await composer.locator('.composer-input').fill(words);
    const replies = await page.evaluate(({ id, reply }) => [...document.querySelectorAll(`[data-testid^="master-line-${id}-"]`)].filter((e) => e.textContent?.includes(reply)).length, { id: p, reply: REPLY_WORDS });
    const t0 = await nowIn(page);
    await composer.getByRole('button', { name: 'Send', exact: true }).click();
    const h1 = await page.waitForFunction(
      (w) => ([...document.querySelectorAll('[data-testid="master-lines"] *')].some((e) => e.childElementCount === 0 && e.textContent?.includes(w)) ? performance.now() : false),
      words,
      { polling: 'raf', timeout: 30_000 },
    );
    shown.push(((await h1.jsonValue()) as number) - t0);
    const h2 = await page.waitForFunction(
      ({ id, n, reply }) => ([...document.querySelectorAll(`[data-testid^="master-line-${id}-"]`)].filter((e) => e.textContent?.includes(reply)).length > n ? performance.now() : false),
      { id: p, n: replies, reply: REPLY_WORDS },
      { polling: 'raf', timeout: 30_000 },
    );
    answered.push(((await h2.jsonValue()) as number) - t0);
  }
  const to = `to ${up.join(', ')}${up.length < projects.length ? ` (down: ${projects.filter((p) => !up.includes(p)).join(', ')})` : ''}`;
  report(size, 'chat: Send to the message on screen', shown, to);
  report(size, "chat: Send to the answer's first words (the probe's line, no model)", answered);
});

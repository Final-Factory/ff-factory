import { expect, test } from '@playwright/test';
import { PROBE_REPLY } from '../../server/probeChat.ts';
import { RUNS, isOwnerAll, openAll, report, timeAllChatTurn, upProjects } from './speedMeasure.ts';

// w8980: `fffctl user probe --projects IDS [--owner] --browser speed-chat --by LOGIN` (server/liveBrowser.ts). In the All
// projects chat, 10 messages (to each project in turn for a member's MasterView, or directly into the master orchestrator
// chat for a portal owner since w9008): the ms from Send to the message on screen, and to the first words of the answer.
// A probe login's orchestrator never runs a model (server/probeChat.ts): its answer is the probe's line, written the moment
// the message lands, so the second time is the portal's own path (the send, the project's read of /for-me or events, the
// draw), without a model's thinking time.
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
  const owner = await isOwnerAll(page);
  const chatTab = page.getByRole('tab', { name: 'Chat' });
  if (await chatTab.isVisible()) await chatTab.click();

  const shown: number[] = [];
  const answered: number[] = [];
  const up = owner ? [] : await upProjects(page, projects);
  for (let i = 0; i < RUNS; i++) {
    const p = owner ? undefined : up[i % up.length];
    const words = owner ? `speed probe ${i + 1} from ${login} at ${new Date().toISOString()}` : `speed probe ${i + 1} from ${login} to ${p} at ${new Date().toISOString()}`;
    const turn = await timeAllChatTurn(page, { owner, project: p, words, replyWords: REPLY_WORDS });
    shown.push(turn.shown);
    answered.push(turn.answered);
  }
  const to = owner ? 'to master orchestrator' : `to ${up.join(', ')}${up.length < projects.length ? ` (down: ${projects.filter((p) => !up.includes(p)).join(', ')})` : ''}`;
  report(size, 'chat: Send to the message on screen', shown, to);
  report(size, "chat: Send to the answer's first words (the probe's line, no model)", answered);
});

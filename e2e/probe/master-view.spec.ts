import path from 'node:path';
import { test } from '@playwright/test';
import { masterCheck } from './masterCheck.ts';

// w8927: `fffctl user probe --projects IDS --browser master-view --by LOGIN` (server/liveBrowser.ts). The probe login holds
// FFF_LIVE_PROJECTS; it writes to each of them. Stills go to FFF_LIVE_OUT, named by size and step.
const login = process.env.FFF_LIVE_LOGIN ?? 'probe';
const projects = (process.env.FFF_LIVE_PROJECTS ?? '').split(',').filter(Boolean);
const out = process.env.FFF_LIVE_OUT;

test(`All projects, as a member of ${projects.join(', ') || 'no project'}`, async ({ page }, info) => {
  let n = 0;
  const still = async (name: string) => {
    if (out) await page.screenshot({ path: path.join(out, `${info.project.name}-${String(++n).padStart(2, '0')}-${name}.png`), animations: 'disabled' });
  };
  try {
    await masterCheck(page, { login, projects, send: projects, still });
  } catch (e) {
    await still('failed').catch(() => undefined); // what the page showed when it failed
    throw e;
  }
});

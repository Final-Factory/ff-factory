import path from 'node:path';
import { test } from '@playwright/test';
import { pickerCheck } from './pickerCheck.ts';

// w8939: `fffctl user probe --projects final-factory,... --owner --browser picker --by LOGIN` (server/liveBrowser.ts): the
// "Which project is this for?" panel as the hub's owner sees it. Stills go to FFF_LIVE_OUT, named by size and step.
const out = process.env.FFF_LIVE_OUT;

test('the Which project panel, as an owner of the hub', async ({ page }, info) => {
  let n = 0;
  const still = async (name: string) => {
    if (out) await page.screenshot({ path: path.join(out, `${info.project.name}-${String(++n).padStart(2, '0')}-${name}.png`), animations: 'disabled' });
  };
  try {
    await pickerCheck(page, { hub: 'Ryding Factory', still });
  } catch (e) {
    await still('failed').catch(() => undefined); // what the page showed when it failed
    throw e;
  }
});

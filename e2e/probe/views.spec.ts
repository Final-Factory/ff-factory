import path from 'node:path';
import { expect, test } from '@playwright/test';
import { report, RUNS } from './speedMeasure.ts';
import { VIEWS, viewsCheck, watchErrors } from './viewsCheck.ts';

// w10824: `fffctl user probe --projects final-factory --browser views --by LOGIN` (server/liveBrowser.ts): the hub's chat, ledger,
// machines and Settings on the running portal, each opened 10 times, with every browser error on the way (none is the pass).
const out = process.env.FFF_LIVE_OUT;

test('chat, ledger, machines and Settings open with no browser error', async ({ page }, info) => {
  test.setTimeout(140_000);
  const size = info.project.name;
  const errors = watchErrors(page);
  const times = await viewsCheck(page, RUNS, async (name) => {
    if (out) await page.screenshot({ path: path.join(out, `${size}-${name}.png`), animations: 'disabled' });
  });
  for (const v of VIEWS) report(size, `${v} clicked to its view`, times[v]);
  console.log(`measured: ${size}, browser errors: ${errors.length}${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`);
  expect(errors, 'no uncaught error, console error or script that did not load').toEqual([]);
});

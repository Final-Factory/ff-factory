/** w11706: the cases of work git does not report by itself, run by w11706HiddenWork.test.ts and w11706HiddenRepos.test.ts. */
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCleanup } from '../cleanup.ts';
import { A, place, there, repo, age } from './closedTemp.fixtures.ts';
export const put = (f: string, s = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
export const ign = (w: string, l: string) => fs.appendFileSync(path.join(w, '.git/info/exclude'), l + '\n');
/** name, make -> file (relative to the worker's folder) that must survive */
export type HiddenCase = [string, (w: string, d: string) => string];
/** A case's test body. Each file calls test() itself: node credits a test to the file that calls it, and the time check
 *  (scripts/test-file-times.ts) takes a file with no test of its own for one that left a handle open. */
export const survives = (make: HiddenCase[1]) => async (t: TestContext) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
  const f = make(w, dir); assert.ok(there(path.join(dir, f)), 'setup ' + f); age(dir); p.pass(60);
  const pl = await p.plan();
  await runCleanup(pl.items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  if (!there(path.join(dir, f))) assert.fail(`LOST ${f}; items ${JSON.stringify(pl.items.map((i) => [path.relative(dir, i.path), i.rule]))}`);
};

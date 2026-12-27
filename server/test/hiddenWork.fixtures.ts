/** w11706: the cases of work git does not report by itself, run by w11706HiddenWork.test.ts and w11706HiddenRepos.test.ts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCleanup } from '../cleanup.ts';
import { A, place, there, repo, age } from './closedTemp.fixtures.ts';
export const put = (f: string, s = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
export const ign = (w: string, l: string) => fs.appendFileSync(path.join(w, '.git/info/exclude'), l + '\n');
/** name, make -> file (relative to the worker's folder) that must survive */
export type HiddenCase = [string, (w: string, d: string) => string];
export const survives = (cases: HiddenCase[]) => {
  for (const [name, make] of cases) test(`W: ${name}`, async (t) => {
    const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
    const f = make(w, dir); assert.ok(there(path.join(dir, f)), 'setup ' + f); age(dir); p.pass(60);
    const pl = await p.plan();
    const r = await runCleanup(pl.items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
    if (!there(path.join(dir, f))) assert.fail(`LOST ${f}; items ${JSON.stringify(pl.items.map((i) => [path.relative(dir, i.path), i.rule]))}`);
    void r;
  });
};

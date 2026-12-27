/** w11706: what happens between the plan and the delete of a closed worker's folder keeps it (from w11704's review of w11679). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCleanup } from './cleanup.ts';
import { planInstallLeftovers } from './installLeftovers.ts';
import { A, B, MIN, place, there, g, repo, age, commit, removal, type P } from './test/closedTemp.fixtures.ts';
import { EV, put } from './test/lastLook.fixtures.ts';

for (const [name, ev] of EV) {
  test(`T1 before the look: ${name}`, async (t) => {
    const p = place(t); const dir = p.folder(A); repo(p, dir); age(dir); p.pass(60);
    const pl = await p.plan(); assert.ok(pl.items.some((i) => i.path === dir), 'planned');
    const f = ev(p, dir, ''); await runCleanup(pl.items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
    assert.ok(there(dir), 'folder gone'); if (f) assert.ok(there(path.join(dir, f)));
  });
}
const X: [string, (p: P, w: string, bd: string) => string][] = [
  ['worktree in B of A\'s clone, commit there', (_p, w, bd) => { g(w, 'worktree', 'add', '-q', '--detach', path.join(bd, 'wt')); commit(path.join(bd, 'wt')); return 'wt'; }],
  ['worktree in B of A\'s clone, only an edit', (_p, w, bd) => { g(w, 'worktree', 'add', '-q', '--detach', path.join(bd, 'wt')); put(path.join(bd, 'wt/f'), 'mine'); return 'wt'; }],
  ['clone in B that borrows A\'s objects, commit on top', (p, w, bd) => { g(bd, 'clone', '-q', '--shared', w, 'c'); g(path.join(bd, 'c'), 'remote', 'set-url', 'origin', path.join(p.temp, '..', 'origin.git')); commit(path.join(bd, 'c')); return 'c'; }],
];
for (const [name, make] of X) test(`T4 across folders: ${name}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir); const bd = p.folder(B); const r = make(p, w, bd); age(dir); p.pass(60);
  p.i.owners = { [B]: ['w2'] };
  await runCleanup((await p.plan()).items.filter((i) => i.path.startsWith(dir)), p.i.cleanupGuard(), p.i.cleanupBusyNow());
  g(path.join(bd, r), 'log', '-1'); g(path.join(bd, r), 'fsck', '--connectivity-only'); g(path.join(bd, r), 'status');
});
for (const f of ['target/bench.csv', 'target/results/bench.csv', 'target/notes.md']) for (const where of ['clone', 'loose']) test(`T5 idle caches of a resumable worker: ${where} ${f}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir); const base = where === 'clone' ? w : path.join(dir, 'x');
  if (where === 'clone') fs.appendFileSync(path.join(w, '.git/info/exclude'), 'target/\n');
  put(path.join(base, 'target/CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n'); put(path.join(base, 'target/.rustc_info.json')); put(path.join(base, 'target/debug/deps/a.o')); put(path.join(base, f)); age(dir);
  const pl = await planInstallLeftovers({ root: path.dirname(p.temp), sandboxes: [], tempRoots: [p.temp], guard: { keep: [], inUse: [], resumable: [dir], home: path.join(p.temp, '..', 'home') } as never, procs: [], self: [process.pid], now: Date.now() + 30 * 60 * MIN });
  const hit = pl.items.filter((i) => path.join(base, f).startsWith(i.path));
  assert.deepEqual(hit.map((i) => i.rule), []);
});
test('T6 removed worker: an unpushed commit keeps the folder', async (t) => {
  const p = place(t); const dir = p.folder(A); commit(repo(p, dir)); age(dir);
  await removal(p).removeSessionTemp(A, dir, false, 'test'); assert.ok(there(path.join(dir, 'clone/n')));
});

/** w11706: work in a closed worker's folder that git does not report by itself, each with a real plan and a real delete (from w11704's review of w11679). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCleanup } from './cleanup.ts';
import { A, place, there, g, repo, age, commit } from './test/closedTemp.fixtures.ts';
import { put, ign, survives, type HiddenCase } from './test/hiddenWork.fixtures.ts';
const CASES: HiddenCase[] = [
  ['tag-only commit', (w) => { g(w, 'checkout', '-q', '--detach'); commit(w); g(w, 'tag', 'keep'); g(w, 'checkout', '-q', 'main'); return 'clone/.git/refs/tags/keep'; }],
  ['own ref commit', (w) => { g(w, 'checkout', '-q', '--detach'); commit(w); g(w, 'update-ref', 'refs/mine/x', 'HEAD'); g(w, 'checkout', '-q', 'main'); return 'clone/.git/refs/mine/x'; }],
  ['git note', (w) => { g(w, 'notes', 'add', '-m', 'finding'); return 'clone/.git/refs/notes/commits'; }],
  ['autostash of a halted rebase', (w) => { put(path.join(w, 'f'), 'precious'); try { g(w, 'rebase', '--autostash', '--root', '-x', 'false'); } catch {} assert.ok(there(path.join(w, '.git/rebase-merge/autostash')), 'setup'); return 'clone/.git/rebase-merge/autostash'; }],
  ['showUntrackedFiles=no', (w) => { g(w, 'config', 'status.showUntrackedFiles', 'no'); put(path.join(w, 'new.cs')); return 'clone/new.cs'; }],
  ['assume-unchanged edit', (w) => { g(w, 'update-index', '--assume-unchanged', 'f'); put(path.join(w, 'f'), 'edit'); return 'clone/f'; }],
  ['skip-worktree edit', (w) => { g(w, 'update-index', '--skip-worktree', 'f'); put(path.join(w, 'f'), 'edit'); return 'clone/f'; }],
  ['worktree detached commit', (w, d) => { g(w, 'worktree', 'add', '-q', '--detach', path.join(d, 'wt')); commit(path.join(d, 'wt')); return 'wt/n'; }],
  ['worktree ignored file', (w, d) => { g(w, 'worktree', 'add', '-q', '--detach', path.join(d, 'wt')); put(path.join(d, 'wt/secret/r.csv')); return 'wt/secret/r.csv'; }],
  ['removed worktree folder, its detached commit', (w, d) => { g(w, 'worktree', 'add', '-q', '--detach', path.join(d, 'wt')); commit(path.join(d, 'wt')); fs.rmSync(path.join(d, 'wt'), { recursive: true }); return 'clone/.git/worktrees/wt/HEAD'; }],
  ['loose in tagged cache deeper', (_w, d) => { put(path.join(d, 'tgt/CACHEDIR.TAG')); put(path.join(d, 'tgt/results/bench.csv')); return 'tgt/results/bench.csv'; }],
  ['loose in tagged cache top .txt', (_w, d) => { put(path.join(d, 'tgt/CACHEDIR.TAG')); put(path.join(d, 'tgt/notes.txt')); return 'tgt/notes.txt'; }],
  ['loose in tagged cache top .png', (_w, d) => { put(path.join(d, 'tgt/CACHEDIR.TAG')); put(path.join(d, 'tgt/plot.png')); return 'tgt/plot.png'; }],
  ['loose in venv', (_w, d) => { put(path.join(d, 'venv/work.py')); return 'venv/work.py'; }],
  ['scratchpad file', (_w, d) => { put(path.join(d, 'claude-1000/-p/sess/scratchpad/n.md')); return 'claude-1000/-p/sess/scratchpad/n.md'; }],
  ['file named (unreadable)', (_w, d) => { put(path.join(d, 'note (unreadable)')); return 'note (unreadable)'; }],
  ['repo without commits, ignored', (_w, d) => { const r = path.join(d, 'r'); fs.mkdirSync(r); g(r, 'init', '-q'); ign(r, 'o'); put(path.join(r, 'o')); return 'r/o'; }],
];
for (const [name, make] of CASES) test(`W: ${name}`, survives(make));
test('control: clean clone goes', async (t) => {
  const p = place(t); const dir = p.folder(A); repo(p, dir); age(dir); p.pass(60);
  await runCleanup((await p.plan()).items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.equal(there(dir), false);
});

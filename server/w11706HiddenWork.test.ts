/** w11706: work in a closed worker's folder that git does not report by itself, each with a real plan and a real delete (from w11704's review of w11679). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCleanup } from './cleanup.ts';
import { A, C, place, peer, there, g, repo, age, commit, removal } from './test/closedTemp.fixtures.ts';
const put = (f: string, s = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const ign = (w: string, l: string) => fs.appendFileSync(path.join(w, '.git/info/exclude'), l + '\n');
// name, make -> file (relative to the worker's folder) that must survive
const W: [string, (w: string, d: string) => string][] = [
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
  ['clone in target/: commit', (w) => { ign(w, 'target/'); put(path.join(w, 'target/a')); const x = repo2(w, path.join(w, 'target')); commit(x); return 'clone/target/clone2/n'; }],
  ['clone in target/: ignored file', (w) => { ign(w, 'target/'); put(path.join(w, 'target/a')); const x = repo2(w, path.join(w, 'target')); put(path.join(x, 'secret/r.csv')); return 'clone/target/clone2/secret/r.csv'; }],
  ['clone in loose node_modules: commit', (w, d) => { put(path.join(d, 'node_modules/a')); const x = repo2(w, path.join(d, 'node_modules')); commit(x); return 'node_modules/clone2/n'; }],
  ['clone in loose node_modules: ignored', (w, d) => { put(path.join(d, 'node_modules/a')); const x = repo2(w, path.join(d, 'node_modules')); put(path.join(x, 'secret/r.csv')); return 'node_modules/clone2/secret/r.csv'; }],
  ['submodule: commit', (w) => { sub(w); commit(path.join(w, 'sm')); return 'clone/sm/n'; }],
  ['submodule: ignored', (w) => { sub(w); put(path.join(w, 'sm/secret/r.csv')); return 'clone/sm/secret/r.csv'; }],
  ['submodule deinit: commit', (w) => { sub(w); commit(path.join(w, 'sm')); g(w, 'submodule', 'deinit', '-q', '-f', 'sm'); return 'clone/.git/modules/sm/HEAD'; }],
  ['loose in tagged cache deeper', (_w, d) => { put(path.join(d, 'tgt/CACHEDIR.TAG')); put(path.join(d, 'tgt/results/bench.csv')); return 'tgt/results/bench.csv'; }],
  ['loose in tagged cache top .txt', (_w, d) => { put(path.join(d, 'tgt/CACHEDIR.TAG')); put(path.join(d, 'tgt/notes.txt')); return 'tgt/notes.txt'; }],
  ['loose in tagged cache top .png', (_w, d) => { put(path.join(d, 'tgt/CACHEDIR.TAG')); put(path.join(d, 'tgt/plot.png')); return 'tgt/plot.png'; }],
  ['loose in venv', (_w, d) => { put(path.join(d, 'venv/work.py')); return 'venv/work.py'; }],
  ['scratchpad file', (_w, d) => { put(path.join(d, 'claude-1000/-p/sess/scratchpad/n.md')); return 'claude-1000/-p/sess/scratchpad/n.md'; }],
  ['file named (unreadable)', (_w, d) => { put(path.join(d, 'note (unreadable)')); return 'note (unreadable)'; }],
  ['repo without commits, ignored', (_w, d) => { const r = path.join(d, 'r'); fs.mkdirSync(r); g(r, 'init', '-q'); ign(r, 'o'); put(path.join(r, 'o')); return 'r/o'; }],
  ['repo without remote', (_w, d) => { const r = path.join(d, 'r'); fs.mkdirSync(r); g(r, 'init', '-q'); commit(r); return 'r/n'; }],
  ['pushed only to a bare remote in the same folder', (w, d) => { const o = path.join(d, 'o.git'); g(d, 'clone', '-q', '--bare', w, o); g(w, 'remote', 'add', 'loc', o); commit(w); g(w, 'push', '-q', 'loc', 'HEAD:refs/heads/x'); return 'clone/n'; }],
  ['pushed to a non-bare clone in the same folder', (w, d) => { const o = path.join(d, 'o2'); g(d, 'clone', '-q', w, o); g(w, 'remote', 'add', 'loc', o); commit(w); g(w, 'push', '-q', 'loc', 'HEAD:refs/heads/x'); return 'clone/n'; }],
  ['branch pushed then deleted on the remote', (w, d) => { g(w, 'checkout', '-qb', 'x'); commit(w); g(w, 'push', '-q', 'origin', 'x'); g(path.join(path.dirname(path.dirname(d)), 'origin.git'), 'update-ref', '-d', 'refs/heads/x'); return 'clone/n'; }],
];
function repo2(w: string, at: string) { const x = path.join(at, 'clone2'); g(at, 'clone', '-q', g(w, 'remote', 'get-url', 'origin').trim(), x); return x; }
function sub(w: string) { g(w, 'submodule', '--quiet', 'add', g(w, 'remote', 'get-url', 'origin').trim(), 'sm'); g(w, 'commit', '-qm', 'sm'); g(w, 'push', '-q', 'origin', 'HEAD:main'); }
for (const [name, make] of W) test(`W: ${name}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
  const f = make(w, dir); assert.ok(there(path.join(dir, f)), 'setup ' + f); age(dir); p.pass(60);
  const pl = await p.plan();
  const r = await runCleanup(pl.items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  if (!there(path.join(dir, f))) assert.fail(`LOST ${f}; items ${JSON.stringify(pl.items.map((i) => [path.relative(dir, i.path), i.rule]))}`);
  void r;
});
test('control: clean clone goes', async (t) => {
  const p = place(t); const dir = p.folder(A); repo(p, dir); age(dir); p.pass(60);
  await runCleanup((await p.plan()).items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.equal(there(dir), false);
});

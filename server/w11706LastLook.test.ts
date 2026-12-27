/** w11706: what happens between the plan and the delete of a closed worker's folder keeps it (from w11704's review of w11679). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCleanup } from './cleanup.ts';
import { planInstallLeftovers } from './installLeftovers.ts';
import { A, B, C, MIN, place, peer, there, g, repo, age, commit, go, afterRename, removal, type P } from './test/closedTemp.fixtures.ts';
const put = (f: string, s = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const old = (f: string) => { const w = new Date(Date.now() - 600 * MIN); fs.utimesSync(f, w, w); };
type Ev = (p: P, at: string, w: string) => string | void;
const EV: [string, Ev][] = [
  ['new file', (_p, at) => { put(path.join(at, 'n.txt')); return 'n.txt'; }],
  ['new file with an old mtime (cp -p)', (_p, at) => { put(path.join(at, 'n.txt')); old(path.join(at, 'n.txt')); return 'n.txt'; }],
  ['file moved in with an old mtime', (p, at) => { const s = path.join(p.temp, '..', 's.txt'); put(s); old(s); fs.renameSync(s, path.join(at, 's.txt')); return 's.txt'; }],
  ['edit of a tracked file', (_p, at) => { put(path.join(at, 'clone/f'), 'mine'); return 'clone/f'; }],
  ['new unpushed commit', (_p, at) => { commit(path.join(at, 'clone')); return 'clone/n'; }],
  ['deep file in ignored build dir', (_p, at) => { put(path.join(at, 'clone/.git/x/y/z')); return 'clone/.git/x/y/z'; }],
  ['worker starting', (p) => { (p.i as unknown as { comingUp: Map<string, number> }).comingUp.set(A, Date.now() + 60_000); }],
  ['message on its way', (p) => { p.i.sending.set(A, Promise.resolve()); }],
  ['request reopened (owners)', (p) => { p.i.owners = { [A]: ['w1'] }; }],
  ['portal link lost', (p) => { p.i.ws = { ...(p.i.ws as object), readyState: 3 }; }],
];
for (const [name, ev] of EV) {
  test(`T1 before the look: ${name}`, async (t) => {
    const p = place(t); const dir = p.folder(A); repo(p, dir); age(dir); p.pass(60);
    const pl = await p.plan(); assert.ok(pl.items.some((i) => i.path === dir), 'planned');
    const f = ev(p, dir, ''); await runCleanup(pl.items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
    assert.ok(there(dir), 'folder gone'); if (f) assert.ok(there(path.join(dir, f)));
  });
  test(`T2 after the rename: ${name}`, async (t) => {
    const p = place(t); const dir = p.folder(A); repo(p, dir); age(dir); p.pass(60);
    let hit = 0;
    await go(p, dir, afterRename(p, (m) => { if (!hit++) ev(p, m, ''); }));
    assert.equal(hit > 0, true, 'renamed'); assert.ok(there(dir), 'folder gone or not put back: ' + fs.readdirSync(p.temp));
  });
}
for (const [name, o] of [['live', { live: [C] }], ['stale 80 s', { at: new Date(Date.now() - 80_000).toISOString() }], ['disconnected', { connected: false }], ['owner', { owners: { [C]: ['w9'] } }]] as [string, object][]) test(`T3 other portal, after the rename: ${name}`, async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(C); age(dir); p.pass(60);
  let hit = 0;
  await go(p, dir, afterRename(p, () => { if (!hit++) q.write(o); }));
  assert.ok(hit, 'renamed'); assert.ok(there(dir), 'gone');
});
test('T3 control: other portal closed worker goes', async (t) => { const p = place(t); peer(p); const dir = p.folder(C); age(dir); p.pass(60); await go(p, dir); assert.equal(there(dir), false); });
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

/** w11679: what keeps a closed worker's temp folder, and the last look at it before and after its rename. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { A, place, there, type P, go, g, repo, age, afterRename, commit } from './test/closedTemp.fixtures.ts';

const LATE: [string, RegExp, (p: P, moved: string, dir: string) => void][] = [
  ['a program that names it', /a program works in it/, (p, _, dir) => { p.i.freshProcs = async () => [{ pid: 7, ppid: 1, cmd: `node ${path.join(dir, 'run.js')}` }]; }],
  ['a file just written', /written lately/, (_, moved) => fs.writeFileSync(path.join(moved, 'node-compile-cache', 'b'), 'x')],
  ['an unpushed commit', /written lately/, (_, moved) => { commit(path.join(moved, 'clone')); age(moved); }],
  ['a file in no repository', /written lately/, (_, moved) => { fs.writeFileSync(path.join(moved, 'late.md'), 'x'); age(moved); }],
  ['a file git ignores', /written lately/, (_, moved) => { fs.mkdirSync(path.join(moved, 'clone', 'secret')); fs.writeFileSync(path.join(moved, 'clone', 'secret', 'r.csv'), 'x'); age(moved); }],
];
for (const [name, why, make] of LATE) test(`w11679: seen only once the folder is renamed, it gets its name back: ${name}`, async (t) => {
  const p = place(t); const dir = p.folder(A); repo(p, dir); age(dir); p.pass(60);
  const r = await go(p, dir, afterRename(p, (moved) => make(p, moved, dir)));
  assert.match(r.failed[0]?.why ?? '', why);
  assert.ok(there(path.join(dir, 'clone', 'f')));
  assert.deepEqual(fs.readdirSync(p.temp), [path.basename(dir)]);
});
test('w11679: the same folder with nothing new goes', async (t) => {
  const p = place(t); const dir = p.folder(A); repo(p, dir); age(dir); p.pass(60);
  assert.equal((await go(p, dir)).removed.length, 1);
  assert.deepEqual(fs.readdirSync(p.temp), []);
});
const HIDDEN: [string, (w: string) => string][] = [
  ...['target/bench.csv', 'build/.env', 'dist/notes.md'].map((f): [string, (w: string) => string] => [`${f} in an ignored build folder`, (w) => {
    fs.appendFileSync(path.join(w, '.git', 'info', 'exclude'), 'target/\nbuild/\ndist/\n');
    fs.mkdirSync(path.dirname(path.join(w, f))); fs.writeFileSync(path.join(w, f), 'x');
    return f;
  }]),
  ...['--assume-unchanged', '--skip-worktree'].map((flag): [string, (w: string) => string] => [`an edit git was told not to see (${flag})`, (w) => {
    g(w, 'update-index', flag, 'f'); fs.writeFileSync(path.join(w, 'f'), 'mine');
    return 'f';
  }]),
];
for (const [name, make] of HIDDEN) test(`w11679: a closed worker's clone stays for ${name}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const file = make(repo(p, dir)); age(dir); p.pass(60);
  assert.deepEqual((await p.plan()).items, []);
  const r = await go(p, dir);
  assert.ok((r.failed[0]?.why ?? '').includes(file), JSON.stringify(r.failed));
  assert.ok(there(path.join(dir, 'clone', file)));
});

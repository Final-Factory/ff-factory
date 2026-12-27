/**
 * w11679: the cases an independent review (w11677) tried on the clean-up of closed workers' temp folders (w11194), and those its
 * gaps were closed with. Every delete here is in a folder the test made.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ClosedSince } from '../machine/closedSince.ts';
import { runCleanup } from './cleanup.ts';
import { sweepGitBashStray } from './gitBashPath.ts';
import { A, B, C, place, there, go, peer, g, repo, age, commit } from './test/closedTemp.fixtures.ts';

test('P1/P2: other portal worker: kept for every doubtful word of its daemon', async (t) => {
  const p = place(t);
  const q = peer(p);
  const dir = p.folder(C);
  p.pass(60);
  const old = (ms: number) => new Date(Date.now() - ms).toISOString();
  const cases: [string, () => void][] = [
    ['asleep: word 91 s old', () => q.write({ at: old(91_000) })],
    ['dated ahead', () => q.write({ at: old(-60_000) })],
    ['no file', () => fs.rmSync(q.file, { force: true })],
    ['half a file', () => fs.writeFileSync(q.file, '{"at":"20')],
    ['not linked', () => q.write({ connected: false })],
    ['older version: no known', () => q.write({ known: undefined })],
    ['no owners', () => q.write({ owners: undefined })],
    ['no mayReturn', () => q.write({ mayReturn: undefined })],
    ['live', () => q.write({ live: [C] })],
    ['resumable', () => q.write({ resumable: [C] })],
    ['check-in', () => q.write({ wakes: [[C, Date.now() + 1e7]] })],
    ['owned', () => q.write({ owners: { [C]: { sandbox: 'agent1' } } })],
    ['known in part', () => q.write({ known: [], partKnown: [C] })],
  ];
  for (const [name, set] of cases) {
    q.write(); q.peers.reread(); p.pass(60);
    set(); q.peers.reread();
    await go(p, dir);
    assert.ok(there(dir), name);
  }
  q.write(); q.peers.reread(); p.pass(31);
  await go(p, dir);
  assert.equal(there(dir), false, 'control: closed for the other portal too, it goes');
});
test('P1: after a doubtful word the 30 minutes start again', async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(C);
  p.pass(60); q.write({ live: [C] }); q.peers.reread(); p.pass(1); q.write(); q.peers.reread(); p.pass(1);
  await go(p, dir);
  assert.ok(there(dir));
});
test('P1: other portal resumed the worker, facts on disk say so, our kept read does not', async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(C);
  p.pass(60);
  await q.peers.refresh();
  q.write({ live: [C] });
  await new Promise((r) => setTimeout(r, 1500)); // past the 1 s memo
  await go(p, dir);
  assert.ok(there(dir), 'deleted while the other daemon had written that its worker runs');
});
test('P1: other daemon resumed it but its last word is 80 s old and still counts as fresh', async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(C);
  p.pass(60);
  q.write({ at: new Date(Date.now() - 80_000).toISOString() }); q.peers.reread();
  await go(p, dir);
  assert.ok(there(dir), 'deleted on a word 80 s old');
});
test('P2: own portal: link lost, not welcomed, other link, partial answer', async (t) => {
  const p = place(t); const dir = p.folder(A);
  const back = { ...{ ws: p.i.ws, welcomedLink: p.i.welcomedLink } };
  const cases: [string, () => void][] = [
    ['link closing', () => { p.i.ws = { ...(back.ws as object), readyState: 2 }; }],
    ['no link', () => { p.i.ws = undefined; }],
    ['new link, no welcome yet', () => { p.i.ws = { ...(back.ws as object) }; }],
    ['not welcomed', () => { p.i.welcomed = false; }],
    ['no owners', () => { p.i.owners = undefined; }],
    ['no mayReturn (older portal)', () => { p.i.mayReturn = undefined; }],
    ['worker not in its list', () => { p.i.portalSessions = new Set([B]); }],
  ];
  for (const [name, set] of cases) {
    p.i.ws = back.ws; p.i.welcomedLink = back.welcomedLink; p.i.welcomed = true; p.i.owners = {}; p.i.mayReturn = new Set(); p.i.portalSessions = new Set([A, B]);
    p.pass(60); set();
    await go(p, dir);
    assert.ok(there(dir), name);
  }
});
for (const when of ['before', 'after']) test(`P3: own worker: message on its way or resumed, seen ${when} the rename`, async (t) => {
  const p = place(t); const dir = p.folder(A); p.pass(60);
  const real = p.i.cleanupBusyNow();
  for (const set of [() => p.i.sending.set(A, Promise.resolve()), () => { p.i.mayReturn = new Set([A]); }, () => { p.i.owners = { [A]: {} }; }]) {
    p.i.sending.clear(); p.i.mayReturn = new Set(); p.i.owners = {}; p.pass(60);
    await go(p, dir, async (it) => { if (!!it.movedTo === (when === 'after')) set(); return real(it); });
    assert.ok(there(path.join(dir, 'node-compile-cache', 'a')));
  }
  p.i.sending.clear();
});
test('P3: a program with its working folder and an open file in the folder, started after the plan', async (t) => {
  const p = place(t, true); const dir = p.folder(A); p.pass(60);
  const items = (await p.plan()).items;
  assert.equal(items.length, 1);
  const c = spawn('sh', ['-c', 'exec 3>>out.log; echo begun >&3; exec sleep 30'], { cwd: dir, stdio: 'ignore' });
  t.after(() => c.kill());
  await new Promise((r) => setTimeout(r, 500));
  await runCleanup(items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(dir), 'deleted under a running program');
});
test('P3: a file written after the plan', async (t) => {
  const p = place(t); const dir = p.folder(A); p.pass(60);
  const items = (await p.plan()).items;
  fs.writeFileSync(path.join(dir, 'new-work.md'), 'written now');
  await runCleanup(items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(path.join(dir, 'new-work.md')), 'deleted though written seconds ago');
});
test('P3: an unpushed commit made after the plan', async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir); age(dir); p.pass(60);
  const items = (await p.plan()).items;
  assert.ok(items.length, 'planned');
  fs.writeFileSync(path.join(w, 'late.txt'), 'x'); g(w, 'add', '.'); g(w, 'commit', '-qm', 'late');
  await runCleanup(items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(path.join(w, 'late.txt')), 'the commit went');
});
const WORK: [string, string[], (w: string) => string][] = [
  ['unpushed commit', [], (w) => { commit(w); return 'clone/n'; }],
  ['unpushed, shallow clone', ['--depth', '1'], (w) => { commit(w); return 'clone/n'; }],
  ['unpushed, partial clone', ['--filter=blob:none'], (w) => { commit(w); return 'clone/n'; }],
  ['uncommitted, partial clone', ['--filter=blob:none'], (w) => { fs.writeFileSync(path.join(w, 'f'), 'edit'); return 'clone/f'; }],
  ['stash', [], (w) => { fs.writeFileSync(path.join(w, 'f'), 'edit'); g(w, 'stash', '-q'); return 'clone/.git/refs/stash'; }],
  ['stash, shallow clone', ['--depth', '1'], (w) => { fs.writeFileSync(path.join(w, 'f'), 'edit'); g(w, 'stash', '-q'); return 'clone/.git/refs/stash'; }],
  ['uncommitted edit', [], (w) => { fs.writeFileSync(path.join(w, 'f'), 'edit'); return 'clone/f'; }],
  ['untracked file', [], (w) => { fs.writeFileSync(path.join(w, 'new.cs'), 'x'); return 'clone/new.cs'; }],
  ['commit on a detached HEAD', [], (w) => { g(w, 'checkout', '-q', '--detach'); commit(w); return 'clone/n'; }],
  ['ignored file', [], (w) => { fs.mkdirSync(path.join(w, 'secret')); fs.writeFileSync(path.join(w, 'secret', 'result.csv'), 'x'); return 'clone/secret/result.csv'; }],
  ['loose file outside a repo', [], (w) => { fs.writeFileSync(path.join(w, '..', 'notes.txt'), 'x'); return 'notes.txt'; }],
];
for (const [name, args, make] of WORK) test(`P4: ${name}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir, ...args);
  const file = make(w); age(dir); p.pass(60);
  const pl = await p.plan();
  await runCleanup(pl.items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(path.join(dir, file)), `gone unsaved: ${name}`);
});
test('P5: a restarted daemon waits again, and does not run before its portal answers', async (t) => {
  const p = place(t); const dir = p.folder(A); p.pass(60);
  assert.equal((await p.plan()).items.length, 1);
  const items = (await p.plan()).items;
  p.i.closedSince = new ClosedSince(() => Date.now()); p.i.doneSince = new ClosedSince(() => Date.now()); // as a new process has them
  await runCleanup(items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(dir));
});
test('the stray Git Bash folder with an unpushed commit', async (t) => {
  const p = place(t); const stray = path.join(path.dirname(p.temp), 'v', 'tmp'); const dir = path.join(stray, `ffa-${A}`); fs.mkdirSync(dir, { recursive: true });
  const w = repo(p, dir); commit(w); age(dir);
  await sweepGitBashStray(stray, path.join(path.dirname(p.temp), 'v'), () => true, false, undefined, async () => undefined);
  assert.ok(there(path.join(w, 'n')), 'an unpushed commit went');
});
for (const file of ['notes.txt', 'clone/secret/result.csv', 'clone/n']) test(`P6: a removed worker's folder (removeSessionTemp), closed 0 min: ${file}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = file === 'notes.txt' ? '' : repo(p, dir);
  if (!w) fs.writeFileSync(path.join(dir, file), 'x');
  if (file.includes('secret')) { fs.mkdirSync(path.join(w, 'secret')); fs.writeFileSync(path.join(w, 'secret', 'result.csv'), 'x'); }
  if (file === 'clone/n') commit(w);
  if (file.includes('secret')) (p.i as unknown as { tempGit: unknown }).tempGit = undefined;
  await (p.i as unknown as { removeSessionTemp(id: string, t: string, e: boolean, by: string): Promise<void> }).removeSessionTemp(A, dir, false, 'test');
  assert.ok(there(path.join(dir, file)), `gone: ${file}`);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitBashStrayRoot, gitBashStrayTop, sweepGitBashStray, type StrayUser } from './gitBashPath.ts';

// LothDesktop, 2026-11-08: V:\v\ffw\tmp held ffa-48e6e232 (a 60 MB zip, closed worker), ffa-4e9bffcb (empty, closed) and
// ffa-01c194fe (w2895, open). The clean-up now takes the closed ones and the chain once it is empty (w3707).
test('w3707: the stray temp root is Git Bash\'s spelling of the temp root, from the drive root', () => {
  assert.equal(gitBashStrayRoot('V:\\ffw\\tmp'), 'V:\\v\\ffw\\tmp');
  assert.equal(gitBashStrayRoot('F:/ffw/tmp/'), 'F:\\f\\ffw\\tmp');
  assert.equal(gitBashStrayRoot('/Users/m5/ffw/tmp'), undefined);
  assert.equal(gitBashStrayTop('V:\\v\\ffw\\tmp'), 'V:\\v');
});

const free = async () => undefined;

test('w3707: a sweep removes closed workers\' folders only, then the empty chain up to its top', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w3707-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const top = path.join(base, 'v');
  const stray = path.join(top, 'ffw', 'tmp');
  fs.mkdirSync(path.join(stray, 'ffa-48e6e232'), { recursive: true });
  fs.mkdirSync(path.join(stray, 'ffa-48e6e232', 'node-compile-cache'));
  fs.writeFileSync(path.join(stray, 'ffa-48e6e232', 'node-compile-cache', 'a'), 'cache');
  fs.mkdirSync(path.join(stray, 'ffa-4e9bffcb'));
  fs.mkdirSync(path.join(stray, 'ffa-01c194fe', 'ffu-280'), { recursive: true });
  fs.writeFileSync(path.join(base, 'beside.txt'), 'not ours');
  const open = new Set(['01c194fe']);
  const closed = (sid: string) => !open.has(sid);

  const dry = await sweepGitBashStray(stray, top, closed, true, undefined, free);
  assert.deepEqual(dry.removed.map((r) => path.basename(r.path)).sort(), ['ffa-48e6e232', 'ffa-4e9bffcb']);
  assert.ok(fs.existsSync(path.join(stray, 'ffa-48e6e232')), 'a dry run removes nothing');

  const r = await sweepGitBashStray(stray, top, closed, false, undefined, free);
  assert.deepEqual(r.removed.map((x) => path.basename(x.path)).sort(), ['ffa-48e6e232', 'ffa-4e9bffcb']);
  assert.deepEqual(r.kept.map((x) => path.basename(x.path)), ['ffa-01c194fe']);
  assert.match(r.kept[0]!.why, /has not closed/);
  assert.deepEqual(r.emptied, [], 'an open worker\'s folder keeps the chain');
  assert.ok(fs.existsSync(path.join(stray, 'ffa-01c194fe', 'ffu-280')));

  open.clear(); // w2895 closes
  const after = await sweepGitBashStray(stray, top, closed, false, undefined, free);
  assert.deepEqual(after.removed.map((x) => path.basename(x.path)), ['ffa-01c194fe']);
  assert.deepEqual(after.emptied, [stray, path.dirname(stray), top]);
  assert.ok(!fs.existsSync(top));
  assert.ok(fs.existsSync(path.join(base, 'beside.txt')), 'nothing above the top is touched');
});

test('w3707: anything in the stray root that is not a worker folder stays, and so does the chain', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w3707-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const top = path.join(base, 'v');
  const stray = path.join(top, 'ffw', 'tmp');
  fs.mkdirSync(path.join(stray, 'someone'), { recursive: true });
  const r = await sweepGitBashStray(stray, top, () => true);
  assert.deepEqual(r.removed, []);
  assert.equal(r.kept[0]!.why, 'not a worker temp folder');
  assert.deepEqual(r.emptied, []);
  assert.ok(fs.existsSync(path.join(stray, 'someone')));
});

test('w11679: a stray folder stays for what it holds, for what uses it, and when nothing can tell', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w3707-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const stray = path.join(base, 'v', 'ffw', 'tmp');
  const put = (n: string, f?: string) => {
    fs.mkdirSync(path.join(stray, n), { recursive: true });
    if (f) fs.writeFileSync(path.join(stray, n, f), 'x');
  };
  const sweep = (user?: StrayUser) => sweepGitBashStray(stray, path.join(base, 'v'), () => true, false, undefined, user);
  put('ffa-48e6e232', 'clips.zip');
  put('ffa-01c194fe', '.git');
  put('ffa-4e9bffcb');
  const why = new Map((await sweep(async (p) => (p.includes('4e9bffcb') ? 'process 7' : undefined))).kept.map((k) => [path.basename(k.path), k.why]));
  assert.match(why.get('ffa-48e6e232')!, /no git repository \(clips\.zip\)/);
  assert.ok(why.get('ffa-01c194fe'), 'a clone whose git folder is gone cannot be told apart from work');
  assert.equal(why.get('ffa-4e9bffcb'), 'process 7');
  assert.match((await sweep()).kept.find((k) => k.path.endsWith('4e9bffcb'))!.why, /was not asked/);

  const late: StrayUser = async (_, gone) => (gone ? 'process 8' : undefined);
  assert.match((await sweep(late)).kept.find((k) => k.path.endsWith('4e9bffcb'))!.why, /process 8 \(put back/);
  assert.ok(fs.existsSync(path.join(stray, 'ffa-4e9bffcb')));

  fs.writeFileSync(path.join(stray, 'ffa-4e9bffcb', 'late.txt'), 'x');
  fs.renameSync(path.join(stray, 'ffa-4e9bffcb'), path.join(stray, 'ffa-4e9bffcb.ffclean-1'));
  await sweep(free);
  assert.ok(fs.existsSync(path.join(stray, 'ffa-4e9bffcb', 'late.txt')), 'one a cut-off sweep renamed is judged again under its own name');
});

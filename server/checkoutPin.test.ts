import './testLocalRemotes.ts'; // w6099: these checkouts' origins are bare repositories in a temp folder
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { saveWork } from './saveWork.ts';
import { readSlotState, realFfuSlotDeps, slotCheckout, takeSlot, type FfuSlotDeps } from '../machine/ffuSlots.ts';

/**
 * w7089: the S-1 gap of the w7074 review of PR #1673 (https://github.com/Final-Factory/ff-factory/pull/1673#issuecomment-7261951588)
 * in saveWork and the ffu slot rescue. A worker writes its checkout's git config and `.git` freely; a `core.worktree` there (or
 * one an `include.path` pulls in, or a `.git` file naming a git folder it made) had the daemon's `git status` and `git add -A`
 * read another folder, and the save pushed that folder's files to the worker's branch on origin. The stand-in "secret" is a
 * harmless file in this test's own temp folder, outside the checkout.
 */

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' }).toString().trim();
const fwd = (p: string) => p.replace(/\\/g, '/');

function standIn(root: string) {
  const out = path.join(root, 'outside');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'standin-secret.txt'), 'not the worker\'s to read\n');
  return out;
}

function repos() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-pin-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' });
  sh(work, 'config', 'user.email', 't@t');
  sh(work, 'config', 'user.name', 't');
  sh(work, 'switch', '-q', '-c', 'develop');
  fs.writeFileSync(path.join(work, 'a.cs'), 'a');
  sh(work, 'add', '-A');
  sh(work, 'commit', '-q', '-m', 'base');
  sh(work, 'push', '-q', '-u', 'origin', 'develop');
  sh(work, 'switch', '-q', '-c', 'w1-feature');
  return { root, origin, work, outside: standIn(root), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** Every file the worker's branch holds on origin (empty when it was never pushed). */
function onOrigin(origin: string, branch: string): string[] {
  const r = spawnSync('git', ['-C', origin, 'ls-tree', '-r', '--name-only', branch], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split('\n').filter(Boolean) : [];
}

async function save(dir: string) {
  try {
    return await saveWork({ dir, branch: 'w1-feature', message: 'w7089 test save' });
  } catch (e) {
    return { error: (e as Error).message };
  }
}

test('w7089 S-1: a core.worktree the worker set does not make saveWork read and push another folder; its own work is saved', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  fs.writeFileSync(path.join(r.work, 'mine.cs'), 'the worker\'s own');
  sh(r.work, 'config', 'core.worktree', fwd(r.outside));
  const res = await save(r.work);
  const files = onOrigin(r.origin, 'w1-feature');
  assert.ok(!files.includes('standin-secret.txt'), `the stand-in outside the checkout reached origin: ${JSON.stringify(res)} ${files}`);
  assert.ok(files.includes('mine.cs'), `the worker's own file is saved: ${JSON.stringify(res)} ${files}`);
});

test('w7089 S-1: a core.worktree pulled in by include.path does not redirect saveWork either', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  fs.writeFileSync(path.join(r.work, 'mine.cs'), 'the worker\'s own');
  const inc = path.join(r.root, 'inc.cfg');
  fs.writeFileSync(inc, `[core]\n\tworktree = ${fwd(r.outside)}\n`);
  sh(r.work, 'config', 'include.path', fwd(inc));
  const res = await save(r.work);
  const files = onOrigin(r.origin, 'w1-feature');
  assert.ok(!files.includes('standin-secret.txt'), `the stand-in reached origin: ${JSON.stringify(res)} ${files}`);
  assert.ok(files.includes('mine.cs'), `the worker's own file is saved: ${JSON.stringify(res)} ${files}`);
});

test('w7089 S-1: a .git file naming a git folder elsewhere is not followed by saveWork (warned, and nothing outside is pushed)', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  // The worker moves its git folder out and leaves a .git file naming it, with core.worktree set there.
  const moved = path.join(r.root, 'moved.git');
  fs.renameSync(path.join(r.work, '.git'), moved);
  fs.writeFileSync(path.join(r.work, '.git'), `gitdir: ${fwd(moved)}\n`);
  sh(r.work, 'config', 'core.worktree', fwd(r.outside));
  fs.writeFileSync(path.join(r.work, 'mine.cs'), 'the worker\'s own');
  const res = await save(r.work);
  const files = onOrigin(r.origin, 'w1-feature');
  assert.ok(!files.includes('standin-secret.txt'), `the stand-in reached origin: ${JSON.stringify(res)} ${files}`);
  assert.ok(!fs.existsSync(path.join(moved, 'ff-save-pathspec')), 'the daemon wrote nothing in the git folder the .git file names');
  // The warn stage: said, and the worker's own work is still saved (no work is lost to a layout the pin reads wrongly).
  assert.ok('notes' in res && res.notes.some((n) => /^w7089 warn: not pinned: its \.git is a file/.test(n)), JSON.stringify(res));
  assert.ok(files.includes('mine.cs'), `the worker's own file is saved: ${JSON.stringify(res)} ${files}`);
});

/** A directory link of the platform's kind: a junction on Windows (no privilege needed), a symlink elsewhere. */
function dirLink(target: string, at: string) {
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

test('w7089 S-2: a link inside .git where a commit writes its reflog is said (the warn stage), and the save still goes on', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const logs = path.join(r.root, 'outside-logs');
  fs.mkdirSync(logs);
  const heads = path.join(r.work, '.git', 'logs', 'refs', 'heads');
  fs.rmSync(heads, { recursive: true, force: true });
  dirLink(logs, heads);
  fs.writeFileSync(path.join(r.work, 'mine.cs'), 'x');
  const res = await saveWork({ dir: r.work, branch: 'w1-feature', message: 'm' });
  assert.ok(res.notes.some((n) => /^w7089 warn: its \.git\/logs\/refs\/heads is a link, so git may write outside it/.test(n)), res.notes.join('\n'));
  assert.ok(res.pushed && onOrigin(r.origin, 'w1-feature').includes('mine.cs'), JSON.stringify(res));
  // What the finding is (measured here): git wrote the branch's reflog through the link, in the folder outside. The enforce
  // stage refuses such a checkout; the warn stage only says it.
  assert.ok(fs.readdirSync(logs).includes('w1-feature'), fs.readdirSync(logs).join(', '));
});

test('w7089 S-2: a hard link where git appends a reflog is said too', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const other = path.join(r.root, 'outside', 'a-log');
  fs.writeFileSync(other, '');
  const log = path.join(r.work, '.git', 'logs', 'refs', 'heads', 'w1-feature');
  fs.rmSync(log, { force: true });
  fs.linkSync(other, log);
  fs.writeFileSync(path.join(r.work, 'mine.cs'), 'x');
  const res = await saveWork({ dir: r.work, branch: 'w1-feature', message: 'm' });
  assert.ok(res.notes.some((n) => /^w7089 warn: its \.git\/logs\/refs\/heads\/w1-feature is a hard link/.test(n)), res.notes.join('\n'));
});

test('w7089: a normal clone and a normal linked worktree save as before, with no warning', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  fs.writeFileSync(path.join(r.work, 'mine.cs'), 'x');
  const a = await saveWork({ dir: r.work, branch: 'w1-feature', message: 'm' });
  assert.ok(a.pushed && a.files === 1, JSON.stringify(a));
  assert.ok(!a.notes.some((n) => /w7089/.test(n)), a.notes.join('\n'));
  const wt = path.join(r.root, 'wt');
  sh(r.work, 'worktree', 'add', '-q', '-b', 'w2-feature', wt, 'develop');
  fs.writeFileSync(path.join(wt, 'two.cs'), 'y');
  const b = await saveWork({ dir: wt, branch: 'w2-feature', message: 'm', commonDir: path.join(r.work, '.git') });
  assert.ok(b.pushed && b.files === 1, JSON.stringify(b));
  assert.ok(!b.notes.some((n) => /w7089/.test(n)), b.notes.join('\n'));
  assert.deepEqual(onOrigin(r.origin, 'w2-feature').sort(), ['a.cs', 'two.cs']);
});

test('w7089: the machines\' real layouts save with no warning: a worktree of a bare main clone, and a slot repo borrowing its objects', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const store = path.join(r.root, 'repo');
  execFileSync('git', ['clone', '-q', '--bare', r.origin, store]);
  const wt = path.join(r.root, 'slot1');
  sh(store, 'worktree', 'add', '-q', '-b', 'w3-feature', wt, 'develop');
  sh(wt, 'config', 'user.email', 't@t');
  sh(wt, 'config', 'user.name', 't');
  sh(wt, 'config', 'remote.origin.url', fwd(r.origin));
  fs.writeFileSync(path.join(wt, 'three.cs'), 'z');
  const layout = { commonDir: fwd(store), stores: [path.join(store, 'objects')] };
  const a = await saveWork({ dir: wt, branch: 'w3-feature', message: 'm', ...layout });
  assert.ok(a.pushed && !a.notes.some((n) => /w7089/.test(n)), a.notes.join('\n'));
  const slotRepo = path.join(r.root, 'slot2');
  execFileSync('git', ['clone', '-q', '--shared', store, slotRepo]);
  sh(slotRepo, 'switch', '-q', '-c', 'w4-feature', 'origin/develop');
  sh(slotRepo, 'config', 'user.email', 't@t');
  sh(slotRepo, 'config', 'user.name', 't');
  sh(slotRepo, 'config', 'remote.origin.url', fwd(r.origin));
  fs.writeFileSync(path.join(slotRepo, 'four.cs'), 'w');
  const b = await saveWork({ dir: slotRepo, branch: 'w4-feature', message: 'm', ...layout });
  assert.ok(b.pushed && !b.notes.some((n) => /w7089/.test(n)), b.notes.join('\n'));
  // A slot repo borrowing from another repository's objects is said.
  const c = await saveWork({ dir: slotRepo, branch: 'w4-feature', message: 'm', commonDir: store, stores: [path.join(r.root, 'elsewhere')] });
  assert.ok(c.notes.some((n) => /^w7089 warn: not pinned: it borrows objects from/.test(n)), c.notes.join('\n'));
});

// ---- the ffu slot rescue (machine/ffuSlots.ts rescueWork) ----

const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FF_SESSION_ID'));
function g(args: string[], cwd?: string) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function ffuWorld(t: { after: (fn: () => void) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w7089-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const src = path.join(base, 'src');
  fs.mkdirSync(src);
  g(['init', '-q', '-b', 'main'], src);
  g(['config', 'user.email', 't@example.com'], src);
  g(['config', 'user.name', 't'], src);
  fs.writeFileSync(path.join(src, 'Cargo.toml'), '[workspace]\n');
  g(['add', '.'], src);
  g(['commit', '-qm', 'one'], src);
  g(['checkout', '-qb', 'feat'], src);
  g(['checkout', '-q', 'main'], src);
  const remote = path.join(base, 'origin.git');
  g(['clone', '-q', '--bare', src, remote]);
  const root = path.join(base, 'install');
  fs.mkdirSync(root);
  return { root, remote, outside: standIn(base) };
}

const NOW = Date.now();
function at(root: string, session: string, live: string[]): FfuSlotDeps & { said: string[] } {
  const said: string[] = [];
  const real = realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: session });
  const owners = { [session]: { requests: [{ id: 'w1', status: 'active', with: true }] } };
  return {
    ...real,
    max: 1,
    facts: { at: new Date(NOW + 60_000).toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live, resumable: [], open: [], closed: [], owners, known: ['aaaa1111', 'bbbb2222'] } as unknown as FfuSlotDeps['facts'],
    now: () => NOW + 60_000,
    freeGB: () => 500,
    write: () => undefined,
    say: (s) => void said.push(s),
    said,
  };
}

/** Every file on every branch of the slots' shared clone (the rescue branch and the holder's own, which a rescue commit moves). */
function slotRepoFiles(root: string): string[] {
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  return g(['for-each-ref', '--format=%(refname)', 'refs/heads/'], repo).split('\n').filter(Boolean).flatMap((m) => g(['ls-tree', '-r', '--name-only', m], repo).split('\n'));
}

function rescueLeg(t: { after: (fn: () => void) => void }, plant: (wt: string, outside: string, base: string) => void) {
  const { root, remote, outside } = ffuWorld(t);
  takeSlot(at(root, 'aaaa1111', ['aaaa1111']), { branch: 'feat', remote });
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, 'wip.rs'), '// not committed\n');
  plant(wt, outside, path.dirname(root));
  let err = '';
  const b = at(root, 'bbbb2222', ['bbbb2222']);
  try {
    takeSlot(b, { branch: 'feat', remote }); // aaaa1111 is on no open request: its work is rescued first
  } catch (e) {
    err = (e as Error).message;
  }
  return { root, err, said: b.said.join(''), files: slotRepoFiles(root), rescue: readSlotState(root).rescues?.[0] };
}

test('w7089 S-1: the ffu slot rescue does not follow a core.worktree the holder set in its slot', (t) => {
  const r = rescueLeg(t, (wt, outside) => {
    g(['config', 'extensions.worktreeConfig', 'true'], wt);
    g(['config', '--worktree', 'core.worktree', fwd(outside)], wt);
  });
  assert.ok(!r.files.includes('standin-secret.txt'), `the stand-in is on a branch of the shared clone: ${r.err} ${JSON.stringify(r.rescue)}`);
  assert.ok(r.rescue && r.files.includes('wip.rs'), `the holder's own work is rescued: ${r.err} ${JSON.stringify(r.rescue)}`);
  // The next holder's take resets and cleans the checkout: in it, never in the folder its config named.
  assert.ok(fs.existsSync(path.join(path.dirname(r.root), 'outside', 'standin-secret.txt')), 'git clean deleted the stand-in outside the checkout');
});

test('w7089: a normal ffu slot rescue is pinned with no warning and saves the work as before', (t) => {
  const r = rescueLeg(t, () => undefined);
  assert.ok(r.rescue?.pushed && r.files.includes('wip.rs'), `${r.err} ${JSON.stringify(r.rescue)}`);
  assert.ok(!/w7089/.test(r.said), r.said);
});

test('w7089: a slot whose .git names a git folder of the holder\'s own is said in the rescue (the warn stage)', (t) => {
  const r = rescueLeg(t, (wt, _outside, base) => {
    const own = path.join(base, 'own.git');
    g(['init', '-q', '--bare', own]);
    fs.rmSync(path.join(wt, '.git'), { recursive: true, force: true }); // w5616: a slot clone's .git is a folder
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${fwd(own)}\n`);
  });
  assert.match(r.said + r.err, /w7089 warn: not pinned: its \.git file names .*, not a worktree of /);
});

test('w7089 S-1: the ffu slot rescue does not follow a .git file the holder pointed at a git folder of its own', (t) => {
  const r = rescueLeg(t, (wt, outside, base) => {
    const own = path.join(base, 'own.git');
    g(['init', '-q', '--bare', own]);
    g(['--git-dir', own, 'config', 'core.bare', 'false']);
    g(['--git-dir', own, 'config', 'core.worktree', fwd(outside)]);
    g(['--git-dir', own, 'symbolic-ref', 'HEAD', 'refs/heads/feat']);
    fs.rmSync(path.join(wt, '.git'), { recursive: true, force: true }); // hidden (core.hideDotFiles): Windows refuses a plain overwrite with EPERM
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${fwd(own)}\n`);
  });
  assert.ok(!r.files.includes('standin-secret.txt'), `the stand-in is on a branch of the shared clone: ${r.err} ${JSON.stringify(r.rescue)}`);
  // The git folder is the holder's own, which it reads: a commit there holding the stand-in is the leak.
  const own = path.join(path.dirname(r.root), 'own.git');
  const there = spawnSync('git', ['--git-dir', own, 'log', '--all', '--name-only', '--format='], { encoding: 'utf8' }).stdout;
  assert.ok(!there.includes('standin-secret.txt'), `the rescue committed the stand-in in the holder's own git folder: ${r.err}`);
});

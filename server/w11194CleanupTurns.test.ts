/** w11194: the closed workers' clones step reaches every clone, across daemon restarts, and an unreadable folder holds it back only while it may matter. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { borrowedBySaid, Borrowers, gitWalk } from './borrowers.ts';
import { CLOSED_CLONE_MS, passLine, putBackClones, sweepClosedClones, whyInShort, type ClosedClonesDeps, type ClosedClonesPass } from '../machine/closedCloneRescue.ts';
import { SAVED_MARK, hasCleanSuffix } from './renameAway.ts';
import { CloneLedger, VERDICT_MS } from '../machine/cloneLedger.ts';
import { SHUT_MS, ShutRounds, clearShut, openShut, settleShut, shutHelper, type ShutFoldersDeps } from '../machine/shutFolders.ts';
import { mountOps } from './deadMounts.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const env = { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com', GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
type T = { after: (fn: () => void) => void };
const LATER = 2 * CLOSED_CLONE_MS;

/** An install folder with a closed worker's clones, each with one commit pushed to a remote beside them; `unpushed`: and one that is not. */
function world(t: T, names: string[], unpushed = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11194-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const install = path.join(root, 'install');
  const session = path.join(install, 'tmp', 'ffa-0a1b2c3d');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(session, { recursive: true });
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const clones = names.map((n) => path.join(session, n));
  git(root, 'clone', '-q', remote, clones[0]!);
  git(clones[0]!, 'checkout', '-q', '-b', 'main');
  git(clones[0]!, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(clones[0]!, 'push', '-q', 'origin', 'main');
  if (unpushed) git(clones[0]!, 'commit', '-q', '--allow-empty', '-m', 'two');
  for (const c of clones.slice(1)) fs.cpSync(clones[0]!, c, { recursive: true });
  const file = path.join(root, 'daemon', 'judged.json');
  const log: string[] = [];
  const passes: ClosedClonesPass[] = [];
  const s = { later: LATER };
  const d: ClosedClonesDeps = {
    root: install,
    tempRoots: [path.join(install, 'tmp')],
    closed: [session],
    low: false,
    still: () => true,
    user: async () => undefined,
    guard: () => undefined,
    size: async () => 4e9,
    isPrivate: async () => false,
    rescue: async () => Promise.reject(new Error('no rescue here')),
    log: (l) => log.push(l),
    passed: (p) => passes.push(p),
    act: true,
    now: () => Date.now() + s.later,
  };
  /** One pass of a daemon that has just started. */
  const pass = async (o: Partial<ClosedClonesDeps> = {}) => {
    await sweepClosedClones({ ...d, ledger: new CloneLedger(file, (l) => log.push(l)), ...o });
    return passes.at(-1)!;
  };
  return { root, install, session, remote, clones, file, log, d, s, pass };
}

/** Makes a folder this user may not list, as Python's private temp folders are on Windows; false when this user lists it all the same. */
function plantShut(dir: string, held?: string): boolean {
  if (process.platform === 'win32') {
    // Made with its rights, none changed later. With something in it, all but the right to list, so that the test can take it away again.
    const sddl = held ? 'D:P(A;;0x1f01fe;;;WD)' : 'D:P(A;;FA;;;SY)';
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$s=New-Object System.Security.AccessControl.DirectorySecurity; $s.SetSecurityDescriptorSddlForm('${sddl}'); [void][System.IO.Directory]::CreateDirectory('${dir}',$s)`], { windowsHide: true });
    if (held) fs.mkdirSync(path.join(dir, held));
  } else {
    fs.mkdirSync(held ? path.join(dir, held) : dir, { recursive: true });
    fs.chmodSync(dir, held ? 0o300 : 0); // with something in it, all but the right to list
  }
  try {
    fs.readdirSync(dir);
    return false;
  } catch {
    return true;
  }
}
const unplant = (dir: string, held: string) => {
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o755);
  fs.rmdirSync(path.join(dir, held));
  fs.rmdirSync(dir);
};

test('w11194: a daemon that starts again before every pass, and stops within one, still gives every clone its turn', async (t) => {
  const w = world(t, ['a', 'b', 'c']);
  const judged: string[] = [];
  // Always out of time, so a pass judges one clone. `a` changes all the while and takes nobody's turn.
  const one = () => {
    fs.writeFileSync(path.join(w.clones[0]!, 'edit.txt'), String(judged.length));
    return w.pass({
      until: 0,
      size: async (dir) => {
        judged.push(path.basename(dir));
        assert.ok(new CloneLedger(w.file).turn(dir, w.d.now!()), 'its turn is on disk before it is over');
        if (judged.length === 1) throw new Error('the daemon stops here');
        return 1;
      },
    });
  };
  assert.match(passLine(await one()), /why they stay: 3: not judged yet/, 'the first was cut off, the others wait');
  for (let i = 1; i < 3; i++) assert.equal((await one()).judged, 1);
  assert.deepEqual([...judged].sort(), ['a', 'b', 'c'], 'three clones, three passes');
  const p = await w.pass();
  assert.equal(p.judged + p.unchanged, 3);
  assert.ok(p.unchanged >= 1 && p.judged >= 1, passLine(p));
  const q = await w.pass({ user: async () => assert.fail('an unchanged clone is not judged') });
  assert.deepEqual([q.clones, q.judged, q.unchanged, q.waiting, q.removed], [3, 0, 3, 0, 0]);
  assert.deepEqual([q.why, q.unknown], [[['its origin is not known to be a private GitHub repository, so its work cannot be pushed there', 3]], undefined], 'the line counts why, for the unchanged ones too');
  w.s.later += VERDICT_MS;
  assert.equal((await w.pass()).judged, 3, 'a verdict counts for six hours');
  for (const c of w.clones) assert.ok(fs.existsSync(path.join(c, '.git')));
});

test('w11194: the reasons in the line of a pass leave out names, sizes and numbers', () => {
  const c = "a closed worker's clone F:\\tmp\\ffa-1\\x (0.10 GB, 2 commits on no remote)";
  for (const [said, short] of [
    [`${c} stays: another clone lives off it (F:\\a b)`, 'another clone lives off it'],
    [`${c} stays: 7 uncommitted changes`, 'N uncommitted changes'],
    [`${c} stays: its work could not be saved: no network; and more`, 'its work could not be saved'],
    [`${c} stays: F:\\a b\\y has work too, and could not be marked to stay`, 'another one with work could not be marked to stay'],
    [`a closed worker's clone x stays for this pass, and is asked again on the next: git did not run`, 'git could not be asked'],
    ['would save to a rescue branch and remove x', 'it would be saved and removed'],
    ['', "nothing in it is on no remote, so the closed workers' own rule decides"],
  ] as const)
    assert.equal(whyInShort(said), short);
});

test('w11194: a verdict no longer counts once the clone, or what proved its work saved, changes', async (t) => {
  const w = world(t, ['a', 'b'], false);
  const [a, b] = w.clones as [string, string];
  const now = Date.now();
  const { cloneStamp } = await import('../machine/cloneLedger.ts');
  const fresh = (at = now, how = 'on', rules?: string) => new CloneLedger(w.file, undefined, rules).fresh(a, at, how);
  const kept = async (by?: string) => {
    const l = new CloneLedger(w.file);
    l.begin(a, now);
    await l.keep(a, 'said', await cloneStamp(a), now, 'on', { by });
    l.save();
    assert.equal(await fresh(), true);
  };
  await kept();
  assert.equal(await fresh(now, 'warn'), false, 'made in another mode');
  assert.equal(await fresh(now, 'on', 'others'), false, 'made by other rules');
  assert.equal(new CloneLedger(w.file, undefined, 'others').turn(a, now), now, 'whose turn it was still counts');
  assert.equal(await fresh(now + VERDICT_MS), false);
  assert.equal(await fresh(now - 1), false, 'the clock was put back');
  const head = git(a, 'rev-parse', 'HEAD');
  const put = (p: string, s: string) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));
  const changes: [string, () => void][] = [
    ['a file', () => put(path.join(a, 'new.txt'), 'x')],
    ['a branch', () => put(path.join(a, '.git', 'refs', 'heads', 'side'), `${head}\n`)],
    ['a note deep in its refs', () => put(path.join(a, '.git', 'refs', 'x', 'y', 'z'), `${head}\n`)],
    ['its excludes', () => put(path.join(a, '.git', 'info', 'exclude'), 'secret\n')],
    ['its config', () => git(a, 'config', 'x.y', 'z')],
    ['a stash record', () => put(path.join(a, '.git', 'logs', 'refs', 'stash'), 'x\n')],
    ['a branch of the remote', () => put(path.join(w.remote, 'refs', 'heads', 'other'), `${head}\n`)],
    ['the remote drops its branch', () => fs.rmSync(path.join(w.remote, 'refs', 'heads', 'main'))],
    ['the remote is gone', () => fs.renameSync(w.remote, `${w.remote}-gone`)],
  ];
  for (const [what, change] of changes) {
    await kept();
    change();
    assert.equal(await fresh(), false, what);
  }
  await kept(b);
  fs.renameSync(b, `${b}-gone`);
  assert.equal(await fresh(), false, 'the clone that needed it went');
  const tree = path.join(w.session, 'tree');
  git(a, 'worktree', 'add', '-q', '--detach', tree);
  const seen = [await cloneStamp(tree)];
  put(path.join(a, '.git', 'refs', 'heads', 'more'), `${head}\n`);
  seen.push(await cloneStamp(tree));
  git(tree, 'commit', '-q', '--allow-empty', '-m', 'detached');
  seen.push(await cloneStamp(tree));
  assert.ok(!seen.includes(undefined) && new Set(seen).size === 3, 'a worktree: its own commits, and the branches of the repository it belongs to');
  // What changed while it was judged is not in the verdict.
  const l = new CloneLedger();
  const was = await cloneStamp(a);
  put(path.join(a, 'meanwhile.txt'), 'x');
  await l.keep(a, 'said', was, now, 'on');
  assert.equal(await l.fresh(a, now, 'on'), false);
});

test('w11194: the step asks again about a pushed clone once its remote lost the commit', async (t) => {
  const w = world(t, ['a'], false);
  assert.equal((await w.pass()).judged, 1);
  assert.deepEqual(w.log, [], 'all of it is pushed: another rule takes it');
  assert.equal((await w.pass()).unchanged, 1);
  fs.rmSync(path.join(w.remote, 'refs', 'heads', 'main'));
  assert.equal((await w.pass()).judged, 1);
  assert.match(w.log.join('\n'), /stays/);
  assert.ok(fs.existsSync(path.join(w.clones[0]!, '.git')));
});

test('w11194: a file of verdicts that is damaged, half written or of another version counts as empty', async (t) => {
  const w = world(t, ['a'], false);
  const a = w.clones[0]!;
  const now = Date.now() + LATER;
  await w.pass();
  const good = fs.readFileSync(w.file, 'utf8');
  const entry = JSON.parse(good).clones[a];
  const asks = async (text: string) => {
    fs.writeFileSync(w.file, text);
    const l = new CloneLedger(w.file);
    return [l.turn(a, now + LATER) !== undefined, await l.fresh(a, now + 60_000, 'on')];
  };
  assert.deepEqual(await asks(good), [true, true]);
  const as = (e: unknown, version = 1) => JSON.stringify({ version, clones: { [a]: e } });
  for (const bad of ['', '{', 'null', '[]', '"x"', good.slice(0, good.length / 2), good.replace('"version":1', '"version":2'), '{"version":1}', '{"version":1,"clones":null}', as(null), as('x'), as({ ...entry, turn: 'x' }), as({ ...entry, at: null }), as({ ...entry, stamp: 1 }), as({ ...entry, by: {} }), '\0'.repeat(good.length)])
    assert.deepEqual(await asks(bad), [false, false], bad.slice(0, 60));
  assert.equal((await w.pass()).judged, 1, 'and it is written anew');
  assert.deepEqual(await asks(fs.readFileSync(w.file, 'utf8')), [true, true]);
});

test('w11194: an unreadable folder that holds something keeps every clone, each is judged all the same, and the log names it', async (t) => {
  const w = world(t, ['a']);
  const shut = path.join(w.install, 'tmp', 'shut');
  if (!plantShut(shut, 'inner')) return (unplant(shut, 'inner'), t.skip('this user lists every folder'));
  try {
    const log: string[] = [];
    const deps = { root: w.install, tempRoots: [path.join(w.install, 'tmp')], guard: () => undefined, helper: shutHelper(path.join(w.root, 'daemon'), (l) => log.push(l)), log: (l: string) => log.push(l), now: w.d.now! };
    const o = { clearShut: (dirs: readonly string[]) => clearShut(dirs, deps), isPrivate: async () => true, lfs: async () => true };
    const p = await w.pass(o);
    assert.ok(fs.existsSync(path.join(shut, 'inner')), 'nothing in it was touched');
    assert.deepEqual([p.judged, p.waiting, p.removed], [1, 0, 0]);
    assert.ok(w.log.some((l) => l.includes(`stays: not every folder could be looked at for clones that need it: ${shut}`)), w.log.join('\n'));
    assert.ok(passLine(p).includes(`${shut} could not be read`), passLine(p));
    assert.match(log.join('\n'), /shut, which cannot be listed, stays: it is not empty/);
    const q = await w.pass(o);
    assert.deepEqual([q.judged, q.unchanged], [0, 1], 'it is not judged over and over while the folder is there');
  } finally {
    unplant(shut, 'inner');
  }
  assert.equal((await w.pass()).judged, 1, 'and is judged again, though it did not change, once the folder is gone');
});

/** What a push of the clone's work answers. */
const pushed = (dir: string) => ({ label: dir, dirty: 0, unpushed: 1, head: git(dir, 'rev-parse', 'HEAD'), others: [], rescue: { ref: 'rescue/move/x', sha: git(dir, 'rev-parse', 'HEAD'), pushed: true } });

test('w11194: a clone used, or whose worker is resumed, during the last look for borrowers stays', async (t) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  let looked: (() => void) | undefined;
  let resumed = false;
  let looks = 0;
  const go = (then?: () => void) => {
    let skew = 0;
    looked = undefined;
    return w.pass({
      isPrivate: async () => true,
      lfs: async () => true,
      still: () => !resumed,
      // The push takes so long that the look is made again after it.
      rescue: async (dir) => ((skew += 24 * 3600_000), (looked = then), pushed(dir)),
      borrowers: new Borrowers({ roots: () => [w.install], now: () => Date.now() + skew, walk: async (tops, o) => {
        const r = await gitWalk(tops, o);
        if (looked) looks++, looked();
        return r;
      } }),
    });
  };
  assert.equal((await go(() => fs.writeFileSync(path.join(a, 'late.txt'), 'an hour of work'))).removed, 0);
  assert.equal(fs.readFileSync(path.join(a, 'late.txt'), 'utf8'), 'an hour of work');
  assert.match(w.log.join('\n'), /it was used while its work was saved/);
  assert.equal((await go(() => (resumed = true))).removed, 0);
  assert.match(w.log.join('\n'), /its worker was resumed/);
  assert.equal(looks, 2, 'the look was made after the push each time');
  assert.ok(fs.existsSync(path.join(a, '.git')));
  resumed = false;
  assert.equal((await go()).removed, 1, `with nobody at it, it goes: ${w.log.join('\n')}`);
  assert.equal(fs.existsSync(a), false);
});

test('w11194: a clone that another was made from just before its rename comes back, and a delete cut short asks too', async (t) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  const b = path.join(w.install, 'borrower');
  const head = git(a, 'rev-parse', 'HEAD');
  let asks = 0;
  const push = { isPrivate: async () => true, lfs: async () => true, rescue: async (dir: string) => pushed(dir) };
  const p = await w.pass({ ...push, user: async () => (++asks === 2 && git(w.install, 'clone', '-q', '--shared', a, b), undefined) });
  assert.deepEqual([asks, p.removed], [2, 0], w.log.join('\n'));
  assert.equal(git(b, 'rev-parse', 'HEAD'), head);
  git(b, 'cat-file', '-e', head);
  assert.ok(!fs.existsSync(path.join(a, '.git', SAVED_MARK)));
  assert.match(w.log.join('\n'), /another clone borrows its git objects/);
  // The daemon stopped within the delete, and somebody made a clone from it under the name it had then.
  const doomed = `${a}.ffclean-1`;
  const alternates = path.join(b, '.git', 'objects', 'info', 'alternates');
  const from = (dir: string) => fs.writeFileSync(alternates, `${path.join(dir, '.git', 'objects').replace(/\\/g, '/')}\n`);
  fs.writeFileSync(path.join(a, '.git', SAVED_MARK), '');
  fs.renameSync(a, doomed);
  from(doomed);
  await w.pass(push);
  await putBackClones(w.session, new Borrowers({ roots: () => [w.install] }), (l) => w.log.push(l));
  assert.ok(fs.existsSync(doomed) && !fs.existsSync(a), w.log.join('\n'));
  git(b, 'cat-file', '-e', head);
  // One made from it before, by a link on the way to it, has it again once it has its own name.
  const link = path.join(w.root, 'link');
  fs.symlinkSync(w.session, link, 'junction');
  from(path.join(link, 'a'));
  assert.ok((await new Borrowers({ roots: () => [w.install] }).of(doomed, a))?.by.length, 'it is seen while its lender has another name');
  await w.pass(push);
  assert.ok(!fs.existsSync(doomed), w.log.join('\n'));
  git(b, 'cat-file', '-e', head);
  await w.pass(push);
  assert.ok(fs.existsSync(a), w.log.join('\n'));
  fs.rmSync(b, { recursive: true, force: true, maxRetries: 5 });
  await w.pass(push);
  assert.ok(!fs.existsSync(doomed) && !fs.existsSync(a), `with nobody borrowing it goes: ${w.log.join('\n')}`);
});

test('w11194: a clone whose daemon stopped after the rename, or edited just before it, is never deleted on its mark', async (t) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  const doomed = `${a}.ffclean-1`;
  const cut = () => (fs.writeFileSync(path.join(a, '.git', SAVED_MARK), ''), fs.renameSync(a, doomed));
  cut();
  fs.writeFileSync(path.join(doomed, 'new.txt'), 'written since');
  fs.mkdirSync(a);
  await w.pass();
  assert.ok(fs.existsSync(path.join(doomed, 'new.txt')), 'its name is taken');
  fs.rmdirSync(a);
  await w.pass();
  assert.equal(fs.readFileSync(path.join(a, 'new.txt'), 'utf8'), 'written since');
  assert.ok(!fs.existsSync(doomed) && !fs.existsSync(path.join(a, '.git', SAVED_MARK)));
  // Its worker starts before the next pass.
  cut();
  await putBackClones(w.session, new Borrowers({ roots: () => [w.install] }), () => {});
  assert.ok(fs.existsSync(path.join(a, 'new.txt')) && !fs.existsSync(doomed));
  // An edit below the top level while the processes are listed.
  const deep = path.join(a, 'src', 'deep.txt');
  fs.mkdirSync(path.dirname(deep));
  fs.writeFileSync(deep, 'old');
  let asks = 0;
  const p = await w.pass({ isPrivate: async () => true, lfs: async () => true, rescue: async (dir) => pushed(dir), user: async () => (++asks === 2 && fs.writeFileSync(deep, 'an hour of work'), undefined) });
  assert.deepEqual([asks, p.removed], [2, 0], w.log.join('\n'));
  assert.equal(fs.readFileSync(deep, 'utf8'), 'an hour of work');
});

test('w11194: a lender stays for a borrower that waits under the name of a cut-short delete, and a worker never gets half a clone', async (t) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  const b = path.join(w.session, 'b');
  const doomed = `${b}.ffclean-1`;
  const push = { isPrivate: async () => true, lfs: async () => true, rescue: async (dir: string) => pushed(dir) };
  git(w.session, 'clone', '-q', '--shared', a, b);
  fs.writeFileSync(path.join(b, '.git', SAVED_MARK), '');
  fs.renameSync(b, doomed);
  fs.mkdirSync(b); // its name is taken
  await w.pass(push);
  assert.ok(fs.existsSync(a), w.log.join('\n'));
  git(doomed, 'cat-file', '-e', 'HEAD');
  fs.rmSync(doomed, { recursive: true, force: true, maxRetries: 5 });
  // Its worker starts while the pass takes its last look: it waits for the pass, which goes on to the delete.
  const borrowers = new Borrowers({ roots: () => [w.install] });
  const of = borrowers.of.bind(borrowers);
  const order: string[] = [];
  let back: Promise<void> | undefined;
  borrowers.of = async (p, was) => {
    if (was) {
      back = putBackClones(w.session, new Borrowers({ roots: () => [w.install] }), (l) => order.push(l)).then(() => void order.push('started'));
      await new Promise((r) => setTimeout(r, 1500));
      order.push('looked');
    }
    return of(p, was);
  };
  const p = await w.pass({ ...push, borrowers });
  await back;
  assert.equal(p.removed, 1, w.log.join('\n'));
  assert.deepEqual(order, ['looked', 'started']);
  assert.ok(!fs.existsSync(a));
});

test('w11194: what ff-leftovers is told of a borrower follows it through its rename and back', async (t) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  const b = path.join(w.install, 'tmp', 'ffa-1b2c3d4e', 'b');
  git(w.install, 'clone', '-q', '--shared', a, b);
  const borrowers = new Borrowers({ roots: () => [w.install] });
  const kept = async () => assert.match((await borrowedBySaid(w.session, borrowers.said)) ?? 'DELETE', /another clone borrows/);
  await borrowers.repos();
  await kept();
  const doomed = `${b}.ffclean-1`;
  fs.writeFileSync(path.join(b, '.git', SAVED_MARK), '');
  fs.renameSync(b, doomed);
  borrowers.moved(b, doomed);
  await kept();
  await putBackClones(path.dirname(b), borrowers, () => {});
  assert.ok(fs.existsSync(b));
  await kept();
});

test('w11194: what is left of a delete that stopped halfway never gets its name back', async (t: TestContext) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  fs.writeFileSync(path.join(a, 'one.txt'), '1');
  const push = { isPrivate: async () => true, lfs: async () => true, rescue: async (dir: string) => pushed(dir) };
  const rm = fs.promises.rm;
  const m = t.mock.method(fs.promises, 'rm', (async (p: string, o: object) => {
    if (!hasCleanSuffix(p)) return rm(p, o);
    fs.rmSync(path.join(p, 'one.txt'));
    throw Object.assign(new Error('EIO: stopped'), { code: 'EIO' });
  }) as typeof fs.promises.rm);
  await w.pass(push);
  m.mock.restore();
  const left = fs.readdirSync(w.session).filter(hasCleanSuffix);
  assert.equal(left.length, 1, w.log.join('\n'));
  await putBackClones(w.session, new Borrowers({ roots: () => [w.install] }), () => {});
  await w.pass(push);
  assert.ok(!fs.existsSync(a), 'its worker is not given half a clone');
  assert.match(w.log.join('\n'), /what is left of a delete/);
});

test('w11194: a refused push is not tried again on every pass, and a lender goes once its borrower went', async (t) => {
  const w = world(t, ['a', 'o', 'x']);
  const [a, o, x] = w.clones as [string, string, string];
  let pushes = 0;
  const on = { isPrivate: async () => true, lfs: async () => true };
  const refuse = { ...on, rescue: async (dir: string) => (pushes++, { ...pushed(dir), rescue: { ...pushed(dir).rescue, pushed: false, why: 'refused' } }) };
  for (let i = 0; i < 2; i++) await w.pass(refuse);
  assert.equal(pushes, 3, 'once for each clone');
  fs.writeFileSync(path.join(x, 'new.txt'), 'x');
  await w.pass(refuse);
  assert.equal(pushes, 4, 'a changed one is tried again');
  // x first, so that what o needs is read before o goes; then o, which borrows from a; then a.
  fs.writeFileSync(path.join(o, '.git', 'objects', 'info', 'alternates'), `${path.join(a, '.git', 'objects').replace(/\\/g, '/')}\n`);
  const l = new CloneLedger(w.file);
  for (const [i, c] of [x, o, a].entries()) l.begin(c, w.d.now!() - 5000 + i * 1000);
  const p = await w.pass({ ...on, rescue: async (dir) => pushed(dir) });
  assert.equal(p.removed, 3, w.log.join('\n'));
});

test('w11194: a clone whose git files cannot be read holds the others back, and each is judged all the same', async (t: TestContext) => {
  const w = world(t, ['a']);
  const bad = path.join(w.install, 'bad');
  git(w.install, 'init', '-q', bad);
  const read = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', (async (p: string, ...o: []) => {
    if (String(p) === path.join(bad, '.git', 'objects', 'info', 'alternates')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return read(p, ...o);
  }) as typeof fs.promises.readFile);
  const p = await w.pass({ isPrivate: async () => true, lfs: async () => true, rescue: async () => assert.fail('nothing is pushed') });
  assert.deepEqual([p.judged, p.removed], [1, 0]);
  assert.match(w.log.join('\n'), /not every folder could be looked at/);
});

test('w11194: a clone used while the one before it is judged is too young', async (t) => {
  const w = world(t, ['a', 'b']);
  const other = (dir: string) => w.clones.find((c) => c !== dir)!;
  const judged: string[] = [];
  const p = await w.pass({
    size: async (dir) => {
      judged.push(dir);
      const f = path.join(other(dir), 'now.txt');
      fs.writeFileSync(f, 'typed just now');
      const at = new Date(w.d.now!());
      fs.utimesSync(f, at, at);
      return 1;
    },
  });
  assert.deepEqual([p.judged, p.young, p.waiting, judged.length], [1, 1, 0, 1]);
});

test('w11194: only the file system\'s own word that a folder was empty counts, and a refusal that may pass is asked again', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11194-s-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const install = path.join(root, 'install');
  const at = (n: string) => path.join(install, 'tmp', n);
  for (const n of ['x', 'y', 'target']) fs.mkdirSync(at(n), { recursive: true });
  const log: string[] = [];
  const real = shutHelper(path.join(root, 'app'), (l) => log.push(l));
  const deps = { root: install, tempRoots: [path.join(install, 'tmp')], guard: () => undefined, log: (l: string) => log.push(l), asked: new Map<string, string>(), now: () => Date.now() + SHUT_MS + 60_000 };
  // The install folder is reached by a link.
  const link = path.join(root, 'link');
  fs.symlinkSync(install, link, 'junction');
  const seen = path.join(link, 'tmp', 'x');
  assert.deepEqual(await clearShut([seen], { ...deps, root: link, tempRoots: [path.join(link, 'tmp')], helper: real }), [seen], log.join('\n'));
  assert.equal(fs.existsSync(at('x')), false);
  // A link to a folder is not a folder, though node may say so of a junction made in a worker's session (server/junctionRmWarn.ts).
  fs.symlinkSync(at('target'), at('l'), 'junction');
  assert.deepEqual(await clearShut([at('l')], { ...deps, helper: real }), []);
  assert.ok(fs.readdirSync(path.dirname(at('l'))).includes('l') && fs.existsSync(at('target')));
  if (process.platform !== 'win32') return;
  log.length = 0;
  let asks = 0;
  const says = (s: string, then = () => {}) => ({ ...deps, helper: async (dirs: string[]) => (asks++, then(), dirs.map(() => s)) });
  for (let i = 0; i < 2; i++) assert.deepEqual(await clearShut([at('y')], says('0xC0000043')), []);
  assert.deepEqual([asks, log.length], [2, 1], 'in use by a program: asked again, said once');
  for (let i = 0; i < 2; i++) assert.deepEqual(await clearShut([at('y')], says('0xC0000101')), []);
  assert.deepEqual([asks, log.length], [3, 2], 'not empty: asked again only once it changed');
  deps.asked.clear();
  assert.deepEqual(await clearShut([at('y')], says('0xC0000034', () => fs.renameSync(at('y'), path.join(root, 'moved')))), [], 'moved away with what it held');
  fs.mkdirSync(at('y'));
  assert.deepEqual(await clearShut([at('y')], { ...deps, helper: async () => [] }), [], 'no answer');
});

test('w11194: an empty unreadable folder is removed by a pass that acts, and holds nothing back', async (t) => {
  const w = world(t, ['a']);
  const shut = path.join(w.install, 'tmp', 'p', 'tmp_x');
  fs.mkdirSync(path.dirname(shut));
  const really = plantShut(shut);
  const log: string[] = [];
  const now = { at: Date.now() };
  const deps = { root: w.install, tempRoots: [path.join(w.install, 'tmp')], guard: () => undefined as string | undefined, helper: shutHelper(path.join(w.root, 'daemon'), (l) => log.push(l)), log: (l: string) => log.push(l), now: () => now.at };
  assert.deepEqual(await clearShut([shut], deps), [], 'written lately');
  now.at += SHUT_MS + 60_000;
  assert.deepEqual(await clearShut([shut], { ...deps, guard: () => 'kept' }), []);
  assert.deepEqual(await clearShut([shut], { ...deps, tempRoots: [path.join(w.install, 'other')] }), []);
  assert.deepEqual(await clearShut([shut], { ...deps, root: path.join(w.install, 'other') }), []);
  const clear = (dirs: readonly string[]) => clearShut(dirs, deps);
  if (really) {
    const p = await w.pass({ act: false, clearShut: clear });
    assert.ok(p.held && fs.existsSync(shut), 'a pass that only looks removes nothing');
  }
  const p = await w.pass({ clearShut: clear });
  if (!really) await clear([shut]);
  assert.equal(fs.existsSync(shut), false, log.join('\n'));
  assert.deepEqual([p.judged, p.held], [1, undefined]);
});

test('w11194: Windows removes an empty folder alone: no file, nothing with something in it, nothing through a junction', { skip: process.platform !== 'win32' }, async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11194-h-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const at = (...n: string[]) => path.join(root, ...n);
  for (const d of ['empty', 'full', 'target', path.join('up', 'under'), 'únïcode 空']) fs.mkdirSync(at(d), { recursive: true });
  fs.writeFileSync(at('full', 'x'), 'x');
  fs.writeFileSync(at('file'), 'x');
  fs.symlinkSync(at('target'), at('link'), 'junction');
  fs.symlinkSync(at('up'), at('uplink'), 'junction');
  const said = await shutHelper(at('app'), () => {})!([at('empty'), at('full'), at('file'), at('link'), at('uplink', 'under'), at('únïcode 空'), at('none')]);
  assert.deepEqual(said, ['0x00000000', '0xC0000101', '0xC0000103', '0xC000050B', '0xC000050B', '0x00000000', '0xC0000034']);
  assert.deepEqual(fs.readdirSync(root).sort(), ['app', 'file', 'full', 'link', 'target', 'up', 'uplink'].sort());
  assert.ok(fs.existsSync(at('full', 'x')) && fs.existsSync(at('up', 'under')));
});

test('w11194: every folder that cannot be read is named, and removing the empty ones clears no other reason', async (t) => {
  const w = world(t, ['a']);
  const bad: Record<string, string> = { s1: 'EPERM', s2: 'EACCES' };
  for (const n of ['s1', 's2', 'io']) fs.mkdirSync(path.join(w.install, n));
  const readdir = (d: string) => (bad[path.basename(d)] ? Promise.reject(Object.assign(new Error('x'), { code: bad[path.basename(d)] })) : fs.promises.readdir(d, { withFileTypes: true }));
  const look = () => new Borrowers({ roots: () => [w.install], walk: (tops, o) => gitWalk(tops, { ...o, readdir }) });
  const [s1, s2] = [path.join(w.install, 's1'), path.join(w.install, 's2')];
  const b = look();
  const r = await b.repos();
  assert.deepEqual(r.shut, [s1, s2]);
  assert.ok(r.cut!.includes(s1) && r.cut!.includes(s2));
  await b.cleared([s1]);
  assert.ok((await b.repos()).cut!.startsWith(s2));
  assert.ok(b.said!.cut!.startsWith(s2));
  await b.cleared([s2]);
  assert.deepEqual([(await b.repos()).cut, (await b.repos()).shut, b.said!.cut], [undefined, undefined, undefined]);
  bad['io'] = 'EIO';
  const c = look();
  await c.cleared([s1, s2]);
  await c.repos();
  await c.cleared([s1, s2]);
  assert.match((await c.repos()).cut!, /io could not be read \(EIO\)$/);
});

/** What the daemon does with folders that cannot be listed, in a world of the tests. */
function looksIn(w: ReturnType<typeof world>, o: Partial<ShutFoldersDeps> = {}) {
  const log: string[] = [];
  const deps: ShutFoldersDeps = { root: w.install, tempRoots: [path.join(w.install, 'tmp')], guard: () => undefined, helper: shutHelper(path.join(w.root, 'daemon'), (l) => log.push(l)), log: (l) => log.push(l), now: w.d.now!, asked: new Map(), ...o };
  const borrowers = new Borrowers({ roots: () => [w.install] });
  return { log, deps, borrowers, clearShut: (dirs: readonly string[]) => settleShut(dirs, deps, borrowers) };
}

test('w11194: a look made for a light folder in a new daemon has the locked folders opened, past the time of one round', async (t) => {
  const w = world(t, ['a']);
  const light = path.join(w.install, 'sandboxes', 'agent-work', 'agent1');
  fs.mkdirSync(light, { recursive: true });
  git(light, 'init', '-q', 'repo');
  const locked = ['l1', 'l2', 'l3'].map((n) => path.join(w.install, 'tmp', n));
  if (!plantShut(locked[0]!, 'x')) return t.skip('this user lists every folder');
  for (const l of locked.slice(1)) plantShut(l, 'x');
  // A clock on which one round has the time for one folder.
  let at = Date.now() + 2 * SHUT_MS;
  let on = 0;
  let most = 0;
  const l = looksIn(w, { now: () => (at += 40_000) });
  const rounds: string[][] = [];
  const opener = new ShutRounds(async (dirs, left) => {
    rounds.push([...dirs]);
    most = Math.max(most, ++on);
    return await settleShut(dirs, { ...l.deps, left }, borrowers).finally(() => on--);
  }, 1);
  const borrowers = new Borrowers({ roots: () => [w.install], onShut: (dirs) => void opener.settle(dirs) });
  assert.match((await borrowers.of(light))!.why, /could not be read/);
  for (let i = 0; i < 600 && (rounds.length < 3 || on); i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([rounds.map((r) => r.length), most], [[3, 2, 1], 1], l.log.join('\n'));
  for (const p of locked) fs.readdirSync(p);
  assert.equal(await borrowers.of(light), undefined, 'asked again, the light folder may go');
  assert.equal(rounds.length, 3, 'a look that could list all opens nothing');
});

test('w11194: a second look during a round waits for that one, and a round that fails is no end of them', async () => {
  let end = (_: string[]) => {};
  let n = 0;
  const r = new ShutRounds(() => (n++, n === 2 ? Promise.reject(new Error('x')) : new Promise((res) => (end = res))), 1);
  const [a, b] = [r.settle(['/a']), r.settle(['/b'])];
  end(['/a']);
  assert.deepEqual([await a, await b, n], [['/a'], ['/a'], 1]);
  assert.deepEqual(await r.settle(['/b']), []);
  const c = r.settle(['/b']);
  end([]);
  assert.deepEqual([await c, n], [[], 3]);
});

test('w11194: what a look met during a round has the next one, and a removal clears nothing from a look begun after it', async () => {
  const ran: string[][] = [];
  let end = (_: string[]) => {};
  const r = new ShutRounds((dirs, left) => (ran.push([...dirs]), ran.length === 1 ? (left(['/c']), new Promise((res) => (end = res))) : Promise.resolve([])), 1);
  const a = r.settle(['/a', '/c']);
  void r.settle(['/b']);
  end([]);
  await a;
  await new Promise((x) => setTimeout(x, 100));
  assert.deepEqual(ran.map((x) => x.sort()), [['/a', '/c'], ['/b', '/c']]);
  const b = new Borrowers({ roots: () => ['/r'], walk: async () => ({ dirs: [], shut: ['/r/x'], cut: 'x' }) });
  const began = Date.now() - 1000;
  assert.deepEqual((await b.repos()).shut, ['/r/x']);
  await b.cleared(['/r/x'], began);
  assert.deepEqual((await b.repos()).shut, ['/r/x'], 'made again since');
  await b.cleared(['/r/x'], Date.now());
  assert.equal((await b.repos()).shut, undefined);
});

test('w11194: the daemon has what any look could not list opened, a dry run\'s apart, and says when its own steps begin', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  assert.match(src, /new Borrowers\(\{[^;]*onShut: \(dirs\) => void \(this\.dryPass \? undefined : this\.clearShutFolders\(dirs\)\)/);
  assert.match(src, /this\.dryPass = !!opts\.dryRun;[^]*?!opts\.resume\?\.own|!opts\.resume\?\.own;[^]*?this\.dryPass = !!opts\.dryRun;/);
  assert.match(src, /if \(this\.welcomed && this\.owners\) opts\.ownBegun\?\.\(\);\s*passOpts\.step\?\.\('stray temp'/);
});

test('w11194: a locked temp folder is looked into, and a clone found in it keeps the one it borrows from, no other', async (t) => {
  const w = world(t, ['a', 'b']);
  const spare = path.join(w.root, 'spare');
  git(w.root, 'clone', '-q', '--shared', w.clones[0]!, spare);
  const shut = path.join(w.install, 'tmp', 'p5', 'tmp_x');
  const deep = path.join(shut, 'deep');
  fs.mkdirSync(path.dirname(shut));
  const really = plantShut(shut, 'plain');
  plantShut(deep, 'plain');
  fs.renameSync(spare, path.join(deep, 'borrower'));
  if (!really) return t.skip('this user lists every folder');
  const l = looksIn(w);
  assert.equal((await l.borrowers.of(w.clones[1]!))!.by.length, 0, 'it cannot be told whether one borrows from it');
  const p = await w.pass({ borrowers: l.borrowers, clearShut: l.clearShut });
  assert.deepEqual([p.held, p.judged], [undefined, 2], l.log.join('\n'));
  assert.deepEqual((await l.borrowers.of(w.clones[0]!))!.by, [path.join(deep, 'borrower')], 'the look goes into it');
  assert.equal(await l.borrowers.of(w.clones[1]!), undefined, 'and the other is held back no more');
  assert.match(l.log.join('\n'), /gave this account the right to read 2 locked folders and git files at .*tmp_x,/);
  assert.ok(fs.existsSync(path.join(shut, 'plain')) && fs.existsSync(path.join(deep, 'plain')), 'nothing in it was touched');
});

test('w11194: only a temp folder truly inside the install folder, that nothing guards or uses, is given the right to be read', async (t) => {
  const w = world(t, ['a']);
  const at = path.join(w.install, 'tmp', 'locked');
  const kept = path.join(w.install, 'work', 'locked');
  const runner = path.join(w.install, 'runners', '_work', '_temp', 'locked');
  const out = path.join(w.root, 'tmp', 'locked');
  for (const x of [at, kept, runner, out]) fs.mkdirSync(path.dirname(x), { recursive: true });
  const really = [at, kept, runner, out].map((x) => plantShut(x, 'inner'));
  if (really.includes(false)) return t.skip('this user lists every folder');
  const link = path.join(w.install, 'tmp', 'link');
  fs.symlinkSync(path.dirname(out), link, 'junction');
  const l = looksIn(w);
  const shut = (x: string) => assert.throws(() => fs.readdirSync(x), x);
  assert.deepEqual(await openShut([at], { ...l.deps, now: Date.now }), [], 'written lately');
  assert.deepEqual(await openShut([at], { ...l.deps, guard: () => 'kept' }), []);
  assert.deepEqual(await openShut([out, path.join(link, 'locked'), kept], l.deps), []);
  [at, kept, runner, out].forEach(shut);
  assert.match(l.log.join('\n'), /link.locked, which cannot be read, stays so: it is not truly inside the install folder/);
  assert.match(l.log.join('\n'), /work.locked, which cannot be read, stays so: it is no temp folder inside the install folder/);
  // Refused for good: not asked again until it changes.
  let calls = 0;
  const asked = new Map<string, string>();
  if (process.platform === 'win32') {
    const helper = async (p: string[]) => (calls++, p.map(() => 'not-owner'));
    for (let i = 0; i < 2; i++) assert.deepEqual(await openShut([at], { ...l.deps, asked, helper }), []);
    assert.equal(calls, 1);
  }
  // Nothing under a name that looks like a secret.
  const secret = path.join(w.install, 'tmp', 'secrets', 'locked');
  fs.mkdirSync(path.dirname(secret));
  plantShut(secret, 'inner');
  assert.deepEqual(await openShut([secret], l.deps), []);
  shut(secret);
  unplant(secret, 'inner');
  // A guard on something deeper holds there too, and a link in it is not followed.
  const deep = path.join(at, 'deep');
  plantShut(deep, 'inner');
  fs.symlinkSync(path.dirname(out), path.join(at, 'link'), 'junction');
  assert.deepEqual(await openShut([at, runner], { ...l.deps, guard: (d) => (d === deep ? 'kept' : undefined) }), [at, runner], l.log.join('\n'));
  assert.deepEqual([fs.readdirSync(at).sort(), fs.readdirSync(runner)], [['deep', 'inner', 'link'], ['inner']]);
  [deep, kept, out].forEach(shut);
  for (const x of [deep, kept, out]) unplant(x, 'inner');
});

test('w11194: the right that is added is to read, for this account alone, and a lock set on purpose or a file with a second name stays', async (t) => {
  const w = world(t, ['a']);
  const at = (n: string) => path.join(w.install, 'tmp', n);
  const l = looksIn(w);
  if (process.platform !== 'win32') {
    const dir = at('d');
    if (!plantShut(dir, 'x')) return t.skip('this user lists every folder');
    const dot = path.join(dir, 'x', '.git');
    fs.writeFileSync(dot, 'gitdir: /nowhere', { mode: 0o200 });
    fs.writeFileSync(path.join(dir, 'x', 'config'), '', { mode: 0 });
    fs.linkSync(dot, path.join(w.root, 'second'));
    assert.deepEqual(await openShut([dir], l.deps), [dir]);
    const mode = (p: string) => fs.statSync(p).mode & 0o7777;
    assert.deepEqual([mode(dir), mode(dot), mode(path.join(dir, 'x', 'config'))], [0o700, 0o200, 0]);
    assert.match(l.log.join('\n'), /second name/);
    fs.unlinkSync(path.join(w.root, 'second'));
    await openShut([dir], l.deps);
    assert.deepEqual([mode(dot), mode(path.join(dir, 'x', 'config'))], [0o600, 0], 'of the files only git\'s');
    // Listed but not passed through: what is in it cannot be asked about, so it is the locked one.
    const listed = at('listed');
    fs.mkdirSync(path.join(listed, 'in'), { recursive: true });
    fs.chmodSync(path.join(listed, 'in'), 0o300);
    fs.chmodSync(listed, 0o600);
    assert.deepEqual(await openShut([path.join(listed, 'in')], l.deps), [listed]);
    assert.deepEqual([mode(listed), mode(path.join(listed, 'in'))], [0o700, 0o700]);
    if (process.platform !== 'linux') return;
    // Something mounted in the install folder may be a person's own files, on this very disk too; and unknown mounts count as one.
    const real = fs.realpathSync(at('listed'));
    const line = (p: string) => `36 35 98:0 / ${p} rw - ext4 /dev/sda1 rw`;
    for (const [mounts, want] of [[line(path.dirname(real)), 0o300], [line(real), 0o300], [line(path.join(real, 'in')), 0o700], ['', 0o300], [line('/'), 0o700]] as const) {
      fs.chmodSync(listed, 0o300);
      fs.chmodSync(path.join(real, 'in'), 0o300);
      const was = mountOps.mountinfo;
      mountOps.mountinfo = async () => mounts;
      try {
        await openShut([listed], l.deps);
      } finally {
        mountOps.mountinfo = was;
      }
      assert.equal(mode(listed), want, mounts);
      if (want === 0o700) assert.equal(mode(path.join(real, 'in')), mounts === line('/') ? 0o700 : 0o300, mounts);
      fs.chmodSync(listed, 0o700);
    }
    return;
  }
  const ps = (s: string) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', s], { windowsHide: true, encoding: 'utf8' }).trim();
  const make = (n: string, sddl: string) => ps(`$s=New-Object System.Security.AccessControl.DirectorySecurity; $s.SetSecurityDescriptorSddlForm('${sddl}'); [void][System.IO.Directory]::CreateDirectory('${at(n)}',$s)`);
  const rights = (n: string) => ps(`(Get-Acl -LiteralPath '${at(n)}').GetSecurityDescriptorSddlForm('Access')`);
  // As Windows itself writes it in a list of rights: the built-in Administrator, as on GitHub's runners, is `LA` there.
  const me = ps("$s=New-Object System.Security.AccessControl.DirectorySecurity; $s.SetSecurityDescriptorSddlForm('D:(A;;FA;;;'+[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value+')'); $s.GetSecurityDescriptorSddlForm('Access')").match(/;([^;)]+)\)$/)![1];
  make('open', 'D:P(A;OICI;FA;;;SY)(A;OICI;0x1f01fe;;;WD)');
  make('deny', 'D:P(D;;0x1;;;BG)(A;;0x1f01fe;;;WD)');
  fs.mkdirSync(path.join(at('open'), 'child'));
  fs.writeFileSync(at('file'), 'x');
  fs.linkSync(at('file'), at('second'));
  fs.symlinkSync(at('open'), at('link'), 'junction');
  const [before, denied, child] = [rights('open'), rights('deny'), rights(path.join('open', 'child'))];
  const ask = ['open', 'open', 'deny', 'file', 'link', 'none'].map(at);
  assert.deepEqual(await l.deps.helper!(ask, 'read'), ['granted', 'has-it', 'locked-on-purpose', 'linked', '0xC000050B', '0xC0000034']);
  const aces = (s: string) => s.match(/\([^)]*\)/g)!;
  const after = aces(rights('open'));
  assert.deepEqual(after.filter((x) => !aces(before).includes(x)), [`(A;;0x1200a9;;;${me})`]);
  assert.equal(after.length, aces(before).length + 1, 'every other entry is as it was');
  assert.match(rights('open'), /^D:P/, 'and nothing comes in from the folder above');
  assert.deepEqual([rights('deny'), rights(path.join('open', 'child'))], [denied, child]);
  fs.rmdirSync(at('deny'));
  assert.deepEqual(fs.readdirSync(at('open')), ['child']);
  // As Python left them: this account owns it, and nothing in its rights names it.
  // GitHub's Windows runner lists every folder, whatever its rights, so whether it is shut to begin with is not asserted.
  plantShut(at('private'));
  assert.deepEqual(await l.deps.helper!([at('private')], 'read'), ['granted']);
  assert.deepEqual(fs.readdirSync(at('private')), []);
  assert.match(rights('private'), /^D:P/);
  // One whose entries came from the folder above it: its own goes first, and the others are still known to be from above.
  assert.match(child, /ID;/);
  assert.deepEqual(await l.deps.helper!([at(path.join('open', 'child'))], 'read'), ['granted']);
  assert.equal(rights(path.join('open', 'child')), child.replace('(', `(A;;0x1200a9;;;${me})(`));
});

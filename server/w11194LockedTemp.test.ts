/** w11194: a closed worker's temp folder whose rights let this account read and not delete goes, once nothing unsaved is in it; one locked on purpose stays. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SHUT_MS, openShut, shutHelper, unlockDoomed } from '../machine/shutFolders.ts';
import { hasRealCommits, planCleanup, runCleanup, touchedWhy, unpushedWorkWhy, type CleanupGuard } from './cleanup.ts';
import { installLeftoverSettings, planInstallLeftovers } from './installLeftovers.ts';
import { removeTree } from './renameAway.ts';

const win = process.platform === 'win32';
const OLD = new Date(Date.now() - 2 * 3600_000);
/** w11575: a commit's or fetch's background maintenance (git 2.56) deletes its lock in .git/objects after the command returned: after age(). */
const NO_MAINTENANCE = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];

/** What a delete that was refused left on BEAST: `.git/objects/ab` alone, under a private folder this account may read and no more. */
function world(t: TestContext) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ff-lockedtemp-'));
  const temp = path.join(root, 'tmp');
  const dir = path.join(temp, 'ffa-0011aabb');
  const priv = path.join(dir, 'pmc-x');
  const git = path.join(priv, 'repo', '.git');
  const objects = path.join(git, 'objects', 'ab');
  fs.mkdirSync(objects, { recursive: true });
  fs.writeFileSync(path.join(objects, 'c'.repeat(38)), 'x');
  const cache = path.join(dir, 'node-compile-cache');
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, 'a'), 'x');
  const all = () => [...fs.readdirSync(dir, { recursive: true }).map((n) => path.join(dir, String(n))), dir];
  const age = () => all().forEach((p) => fs.utimesSync(p, OLD, OLD));
  const read = '(A;;0x1200a9;;;ME)';
  const lock = (them: [string, string][]) => {
    if (!win) return them.forEach(([p, r]) => fs.chmodSync(p, r.includes('ME') ? 0o500 : 0));
    const lines = them.map(([p, r]) => `$i=Get-Item -LiteralPath '${p}'; $s=if($i.PSIsContainer){New-Object System.Security.AccessControl.DirectorySecurity}else{New-Object System.Security.AccessControl.FileSecurity}; $s.SetSecurityDescriptorSddlForm('D:P(A;;FA;;;SY)${r}'.Replace('ME',$me),'Access'); $i.SetAccessControl($s)`);
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; $me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ${lines.join('; ')}`], { windowsHide: true });
  };
  const log: string[] = [];
  const helper = shutHelper(path.join(root, 'daemon'), (l) => log.push(l));
  const deps = { root, tempRoots: [temp], helper, log: (l: string) => void log.push(l) };
  const unlock = win ? (p: string, top?: boolean) => unlockDoomed(p, deps, top) : undefined;
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(root, 'home'), resumable: [], unlock };
  const plan = () => planInstallLeftovers({ root, sandboxes: [], tempRoots: [temp], guard, procs: [], settings: installLeftoverSettings({}), self: [1], closed: [dir] });
  t.after(() => {
    if (win) execFileSync('icacls', [root, '/reset', '/T', '/C', '/Q'], { windowsHide: true, stdio: 'ignore' });
    return removeTree(root);
  });
  return { root, temp, dir, cache, priv, git, objects, age, lock, read, log, deps, unlock, guard, plan };
}
/** An administrator, as on GitHub's Windows runners, or root is refused nothing: what is asserted of a refusal is then skipped. */
const refused = (p: string) => {
  try {
    fs.readdirSync(p);
    return false;
  } catch {
    return true;
  }
};

test('w11545: what an earlier removal left of a closed worker, locked, stays while it holds a repository git cannot read, and is reported', async (t) => {
  const w = world(t);
  w.age();
  w.lock([[w.objects, ''], [w.git, w.read], [w.priv, w.read]]);
  if (!refused(w.objects)) return t.skip('this account is refused nothing');
  if (win) await assert.rejects(removeTree(w.priv), /EPERM|EACCES/, 'this account may not delete in it');
  const p = await w.plan();
  assert.deepEqual(p.items.map((i) => i.path), [w.cache], JSON.stringify(p.closedKept));
  assert.match(JSON.stringify(p.listed), /its git state could not be read/, 'and it is reported');
  await runCleanup(p.items, w.guard);
  assert.deepEqual([fs.readdirSync(w.temp), fs.existsSync(w.git)], [[path.basename(w.dir)], true], w.log.join('\n'));
});

test('w11194: objects that cannot be read keep a folder while its repository still names a commit', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.git, 'HEAD'), 'ref: refs/heads/main\n');
  w.age();
  w.lock([[w.objects, '']]);
  if (!refused(w.objects)) return t.skip('this user lists every folder');
  assert.equal(await touchedWhy(w.dir, Date.now() - 1000), 'unreadable');
  assert.ok(!(await w.plan()).items.some((i) => w.git.startsWith(i.path)));
});

test('w11194: a locked folder written to lately stays', async (t) => {
  const w = world(t);
  w.age();
  fs.utimesSync(w.objects, new Date(), new Date());
  w.lock([[w.objects, '']]);
  assert.deepEqual((await w.plan()).items.filter((i) => w.objects.startsWith(i.path)), []);
});

test('w11194: only a locked folder in the temp folders is opened, and never one locked on purpose', { skip: !win && 'mode bits have no such lock' }, async (t) => {
  const w = world(t);
  const [deny, plain, out] = [path.join(w.priv, 'deny'), path.join(w.priv, 'plain'), path.join(w.root, 'out')];
  for (const d of [deny, plain, out]) fs.mkdirSync(path.join(d, 'in'), { recursive: true });
  const target = path.join(w.root, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(w.priv, 'link'), 'junction');
  w.lock([[deny, '(D;;0x10000;;;BG)'.concat(w.read)], [plain, w.read], [out, w.read], [target, w.read]]);
  const rights = (p: string) => execFileSync('icacls', [p], { windowsHide: true, encoding: 'utf8' });
  const before = [deny, out, target].map(rights);
  if ((await w.unlock!(w.priv)) === 0) return t.skip('this account is refused nothing');
  assert.deepEqual([deny, out, target].map(rights), before);
  assert.match(rights(plain), /WDAC/);
  assert.match(w.log.join('\n'), /deny: its rights deny somebody something/);
  for (const [p, tempRoots] of [[out, [w.temp]], [w.temp, [w.temp]], [out, []]] as const) assert.equal(await unlockDoomed(p, { ...w.deps, tempRoots: [...tempRoots] }), 0);
  assert.equal(await unlockDoomed(path.join(w.priv, 'link'), w.deps), 0);
  assert.deepEqual([out, target].map(rights), before.slice(1));
});

test('w11194: what is locked on purpose inside a locked folder survives the removal of that folder', { skip: !win && 'mode bits have no such lock' }, async (t) => {
  const w = world(t);
  const [file, sub, plain] = [path.join(w.priv, 'kept.txt'), path.join(w.priv, 'kept'), path.join(w.priv, 'plain')];
  fs.writeFileSync(file, 'x');
  fs.mkdirSync(sub);
  fs.mkdirSync(plain);
  const deny = '(D;;0x10000;;;WD)'.concat(w.read);
  w.lock([[w.objects, ''], [file, deny], [sub, deny], [plain, w.read], [w.priv, w.read]]);
  if (!refused(w.objects)) return t.skip('this account is refused nothing');
  await assert.rejects(removeTree(w.priv, process.platform, w.unlock));
  assert.match(w.log.join('\n'), /gave this account full rights/);
  assert.deepEqual([file, sub, plain].map((p) => fs.existsSync(p)), [true, true, false], w.log.join('\n'));
});

test('w11194: a file beside the .git of a lost repository keeps its locked objects from being passed over', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.git, '..', 'notes.txt'), 'x');
  w.age();
  w.lock([[w.objects, '']]);
  if (!refused(w.objects)) return t.skip('this user lists every folder');
  assert.equal(await touchedWhy(w.dir, Date.now() - 1000), 'unreadable');
});

test('w11194: a removal that is refused deep in a tree says so within seconds', async (t) => {
  const w = world(t);
  const deep = path.join(w.dir, 'a', 'b', 'c', 'd', 'e');
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'f'), 'x');
  w.lock([[path.join(deep, 'f'), ''], [deep, w.read]]);
  const at = Date.now();
  const said = await removeTree(path.join(w.dir, 'a'), 'win32').then(() => undefined, (e: NodeJS.ErrnoException) => e.code);
  if (!said) return t.skip('this account is refused nothing');
  assert.match(said, /EPERM|EACCES/);
  assert.ok(Date.now() - at < 20_000, `${Date.now() - at} ms`);
});

test('w11194: a helper that fails half way leaves its grants said in the log', async (t) => {
  const w = world(t);
  let n = 0;
  const helper = async (paths: string[]) => {
    if (n++) throw new Error('gone');
    return paths.map(() => 'granted');
  };
  await assert.rejects(unlockDoomed(w.dir, { ...w.deps, helper }), /gone/);
  assert.match(w.log.join('\n'), /full rights on 1 locked folder at .*, so that it can be deleted/);
});

test('w11194: a folder a process stands in for a moment still goes', async (t) => {
  const w = world(t);
  const deep = path.join(w.dir, 'a', 'b', 'c');
  fs.mkdirSync(deep, { recursive: true });
  const child = spawn(process.execPath, ['-e', "process.stdout.write('up'); setTimeout(() => {}, 1200)"], { cwd: deep, stdio: ['ignore', 'pipe', 'ignore'] });
  const gone = once(child, 'exit');
  await once(child.stdout!, 'data');
  await removeTree(path.join(w.dir, 'a'));
  assert.equal(fs.existsSync(path.join(w.dir, 'a')), false);
  await gone;
});

test('w11194: a locked file with a second name goes from the folder, and its other name keeps its rights and content', { skip: !win && 'mode bits have no such lock' }, async (t) => {
  const w = world(t);
  const outside = path.join(w.root, 'other');
  fs.mkdirSync(outside);
  const names = ['plain', 'inherits', 'on-purpose'].map((n) => ({ here: path.join(w.objects, n), there: path.join(outside, n) }));
  for (const n of names) {
    fs.writeFileSync(n.here, n.here);
    fs.linkSync(n.here, n.there);
    fs.chmodSync(n.here, 0o444); // read-only, as git's objects are
  }
  const [plain, inherits, onPurpose] = names as [(typeof names)[0], (typeof names)[0], (typeof names)[0]];
  w.lock([[plain.here, w.read], [onPurpose.here, '(D;;0x10000;;;WD)'.concat(w.read)], [w.objects, '(A;OICI;0x1200a9;;;ME)']]);
  execFileSync('icacls', [inherits.here, '/reset', '/Q'], { windowsHide: true });
  // The owner, the list and its flags (P protected, AI inherited), byte for byte.
  const rights = (p: string) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Acl -LiteralPath '${p}').Sddl`], { windowsHide: true, encoding: 'utf8' });
  const before = names.map((n) => rights(n.there));
  const failed = await removeTree(w.priv, 'win32').then(() => false, () => true);
  if (!failed) return t.skip('this account is refused nothing');
  await assert.rejects(removeTree(w.priv, 'win32', w.unlock));
  assert.deepEqual(names.map((n) => fs.existsSync(n.here)), [false, false, true], w.log.join('\n'));
  assert.deepEqual(names.map((n) => rights(n.there)), before);
  for (const n of names) assert.equal(fs.readFileSync(n.there, 'utf8'), n.here);
  for (const n of names) assert.equal(fs.statSync(n.there).mode & 0o200, 0, 'still read-only');
  assert.match(w.log.join('\n'), /deleted 2 locked files at .* by name alone/);
});

test('w11194: both names of a locked file in one folder go', { skip: !win && 'mode bits have no such lock' }, async (t) => {
  const w = world(t);
  const [a, b] = [path.join(w.objects, 'a'), path.join(w.objects, 'b')];
  fs.writeFileSync(a, 'x');
  fs.linkSync(a, b);
  w.lock([[a, w.read], [w.objects, w.read]]);
  await removeTree(w.priv, 'win32', w.unlock);
  assert.equal(fs.existsSync(w.priv), false, w.log.join('\n'));
});

test('w11194: before the folder has its new name, a file with a second name is not touched', { skip: !win && 'mode bits have no such lock' }, async (t) => {
  const w = world(t);
  const [a, b] = [path.join(w.dir, 'a'), path.join(w.root, 'b')];
  fs.writeFileSync(a, 'x');
  fs.linkSync(a, b);
  w.lock([[a, w.read], [w.dir, w.read]]);
  await w.unlock!(a, true);
  assert.equal(fs.existsSync(a), true);
});

/** A repository with a commit in it, whose objects and refs are locked. */
const repoIn = (w: ReturnType<typeof world>, remote: boolean) => {
  fs.rmSync(path.dirname(w.git), { recursive: true });
  const repo = path.join(w.priv, 'made');
  const bare = path.join(w.root, 'bare.git');
  const git = (...a: string[]) => execFileSync('git', [...NO_MAINTENANCE, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { windowsHide: true, stdio: 'ignore' });
  git('init', '-q', repo);
  fs.writeFileSync(path.join(repo, 'f'), 'x');
  git('-C', repo, 'add', 'f');
  git('-C', repo, 'commit', '-qm', 'x');
  if (remote) {
    git('init', '-q', '--bare', bare);
    git('-C', repo, 'remote', 'add', 'origin', bare);
    git('-C', repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git('-C', repo, 'fetch', '-q', 'origin');
  }
  w.age();
  const objects = path.join(repo, '.git', 'objects');
  return [path.join(repo, '.git', 'refs'), ...fs.readdirSync(objects).map((n) => path.join(objects, n))];
};

test('w11194: a commit in a pack this account may not read is unsaved work, not "missing"', async (t) => {
  const w = world(t);
  repoIn(w, false);
  const repo = path.join(w.priv, 'made');
  execFileSync('git', ['-C', repo, 'repack', '-adq'], { windowsHide: true });
  w.age();
  const packs = path.join(repo, '.git', 'objects', 'pack');
  const them = fs.readdirSync(packs).map((n) => path.join(packs, n));
  assert.ok(them.length);
  w.lock(them.map((p) => [p, '']));
  try {
    fs.closeSync(fs.openSync(them[0]!, 'r'));
    return t.skip('this user reads every file');
  } catch {}
  const plan = await w.plan();
  assert.deepEqual(plan.items.filter((i) => repo.startsWith(i.path) || i.path.startsWith(repo)), [], JSON.stringify(plan.closedKept));
  assert.match(JSON.stringify(plan.closedKept), /git refused to say what it holds/);
});

for (const remote of [true, false])
  test(`w11194: a closed worker's locked repository is opened and judged: ${remote ? 'its commits are on a remote, so it goes' : 'its commit is nowhere else, so it stays, with that reason'}`, async (t) => {
    const w = world(t);
    const them = repoIn(w, remote);
    w.lock(them.map((p) => [p, '']));
    if (!refused(them[0]!)) return t.skip('this user lists every folder');
    const unread = await w.plan();
    assert.ok(!unread.items.some((i) => them[0]!.startsWith(i.path)));
    assert.match(JSON.stringify(unread.closedKept), /a folder in it could not be read/);
    let asked = 0;
    const openWhole = async (dir: string) => (asked++, (await openShut([dir], { ...w.deps, whole: true, guard: () => undefined, now: () => Date.now() + 2 * SHUT_MS })).length > 0);
    const plan = await planInstallLeftovers({ root: w.root, sandboxes: [], tempRoots: [w.temp], guard: { ...w.guard, openWhole }, procs: [], settings: installLeftoverSettings({}), self: [1], closed: [w.dir] });
    assert.ok(asked);
    assert.equal(plan.items.some((i) => them[0]!.startsWith(i.path)), remote, w.log.join('\n') + JSON.stringify(plan.closedKept));
    if (!remote) assert.match(JSON.stringify(plan.closedKept), /holds a git repo with work that may be nowhere else/);
  });

test("w11194: another program's old temp folder with a locked folder in it is opened and goes; when it cannot be opened, the log says once why it stays", async (t) => {
  const w = world(t);
  const p5 = path.join(w.temp, 'p5');
  const shut = path.join(p5, 'tmp_7kkl2nj');
  fs.mkdirSync(shut, { recursive: true });
  for (const p of [shut, p5]) fs.utimesSync(p, OLD, OLD);
  w.lock([[shut, '']]);
  if (!refused(shut)) return t.skip('this user lists every folder');
  const rules = [{ id: 'temp-old', dir: w.temp, olderThanHours: 1, match: 'p5', what: 'temp' }];
  const plan = (guard: CleanupGuard) => planCleanup({ rules, guard, log: (l) => w.log.push(l) });
  for (let i = 0; i < 2; i++) assert.deepEqual(await plan(w.guard), []);
  assert.equal(w.log.filter((l) => /kept .*p5: a folder in it could not be read/.test(l)).length, 1);
  const openWhole = async (dir: string) => (await openShut([dir], { ...w.deps, whole: true, guard: () => undefined, now: () => Date.now() + 2 * SHUT_MS })).length > 0;
  assert.deepEqual((await plan({ ...w.guard, openWhole })).map((i) => i.path), [p5], w.log.join('\n'));
});

/** Repositories by a real person, for what git says of files it may not read. `lock` answers false when this user reads every file. */
const people = (w: ReturnType<typeof world>) => {
  const git = (...a: string[]) => execFileSync('git', [...NO_MAINTENANCE, '-c', 'user.name=Ann', '-c', 'user.email=ann@users.noreply.github.com', '-c', 'protocol.file.allow=always', ...a], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const make = (dir: string) => {
    git('init', '-q', dir);
    fs.writeFileSync(path.join(dir, 'f'), dir);
    git('-C', dir, 'add', 'f');
    git('-C', dir, 'commit', '-qm', 'x');
    return dir;
  };
  const push = (dir: string) => {
    const bare = path.join(w.root, 'bare.git');
    git('init', '-q', '--bare', bare);
    git('-C', dir, 'remote', 'add', 'origin', bare);
    git('-C', dir, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git('-C', dir, 'fetch', '-q', 'origin');
  };
  const lock = (them: string[]) => {
    assert.ok(them.length);
    w.lock(them.map((p) => [p, '']));
    try {
      fs.closeSync(fs.openSync(them[0]!, 'r'));
      return false;
    } catch {
      return true;
    }
  };
  const packed = (gitDir: string) => {
    git('--git-dir', gitDir, 'repack', '-adq');
    git('--git-dir', gitDir, 'commit-graph', 'write', '--reachable');
    const at = path.join(gitDir, 'objects');
    return [...fs.readdirSync(path.join(at, 'pack')).map((n) => path.join(at, 'pack', n)), path.join(at, 'info', 'commit-graph')];
  };
  return { git, make, push, lock, packed };
};

test('w11194: a folder named like a test\'s does not hide a commit in a locked pack', async (t) => {
  const w = world(t);
  const r = people(w);
  const repo = r.make(path.join(w.dir, 'agent-tools-x', 'made'));
  assert.equal(await hasRealCommits(repo), true);
  const them = r.packed(path.join(repo, '.git'));
  w.age();
  if (!r.lock(them)) return t.skip('this user reads every file');
  assert.equal(await hasRealCommits(repo), true);
  const plan = await w.plan();
  assert.deepEqual(plan.items.filter((i) => repo.startsWith(i.path) || i.path.startsWith(repo)), [], JSON.stringify(plan.closedKept));
});

test('w11194: the commit of a lost worktree in a loose object that may not be read is not "missing"', async (t) => {
  const w = world(t);
  const r = people(w);
  const repo = r.make(path.join(w.dir, 'made'));
  r.push(repo);
  const tree = path.join(w.dir, 'tree');
  r.git('-C', repo, 'worktree', 'add', '-q', '--detach', tree);
  assert.equal(await unpushedWorkWhy(repo), undefined);
  r.git('-C', tree, 'commit', '-qm', 'y', '--allow-empty');
  const sha = r.git('-C', tree, 'rev-parse', 'HEAD');
  await removeTree(tree);
  if (!r.lock([path.join(repo, '.git', 'objects', sha.slice(0, 2), sha.slice(2))])) return t.skip('this user reads every file');
  assert.ok(await unpushedWorkWhy(repo));
});

test('w11194: a locked pack is seen in a submodule named objects, and in the clone it is borrowed from', async (t) => {
  const w = world(t);
  const r = people(w);
  const outer = r.make(path.join(w.dir, 'outer'));
  r.push(outer);
  const inner = r.make(path.join(w.root, 'inner'));
  fs.cpSync(path.join(inner, '.git'), path.join(outer, '.git', 'modules', 'objects'), { recursive: true });
  const kept = r.packed(path.join(outer, '.git', 'modules', 'objects'));
  const lender = r.make(path.join(w.root, 'lender'));
  const clone = path.join(w.dir, 'clone');
  r.git('clone', '-q', '--shared', lender, clone);
  r.git('-C', clone, 'remote', 'remove', 'origin');
  if (!r.lock([...kept, ...r.packed(path.join(lender, '.git'))])) return t.skip('this user reads every file');
  assert.ok(await unpushedWorkWhy(outer), 'the submodule');
  assert.ok(await unpushedWorkWhy(clone), 'the borrowed pack');
});

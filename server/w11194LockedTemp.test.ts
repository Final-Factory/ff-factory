/** w11194: a closed worker's temp folder whose rights let this account read and not delete goes, once nothing unsaved is in it; one locked on purpose stays. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shutHelper, unlockDoomed } from '../machine/shutFolders.ts';
import { runCleanup, touchedWhy, type CleanupGuard } from './cleanup.ts';
import { installLeftoverSettings, planInstallLeftovers } from './installLeftovers.ts';
import { removeTree } from './renameAway.ts';

const win = process.platform === 'win32';
const OLD = new Date(Date.now() - 2 * 3600_000);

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
  fs.writeFileSync(path.join(priv, 'note'), 'x');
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
  return { root, temp, dir, priv, git, objects, age, lock, read, log, deps, unlock, guard, plan };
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

test('w11194: what an earlier removal left of a closed worker, locked, goes on the next pass', async (t) => {
  const w = world(t);
  w.age();
  w.lock([[w.objects, ''], [path.join(w.priv, 'note'), ''], [w.git, w.read], [w.priv, w.read]]);
  if (!refused(w.objects)) return t.skip('this account is refused nothing');
  if (win) await assert.rejects(removeTree(w.priv), /EPERM|EACCES/, 'this account may not delete in it');
  const p = await w.plan();
  assert.deepEqual(p.items.map((i) => i.path), [w.dir], JSON.stringify(p.closedKept));
  const ran = await runCleanup(p.items, w.guard);
  assert.deepEqual([ran.failed, fs.readdirSync(w.temp)], [[], []], w.log.join('\n'));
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

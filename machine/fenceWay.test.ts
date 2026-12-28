/** w11777: the fence judges the whole way to a path, on each OS. The fence here refuses all it is asked for, so what was made was made as plain. */
import { syncLooks } from './syncLooksTestKit.ts'; // first: it counts what the others take hold of as they load
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { guardFiles, readFenced, readFencedLater } from '../server/fenceGuard.ts';
import { pinnedOps } from '../server/fsLink.ts';
import { removeTree } from '../server/proc.ts';
import { setGitLauncher } from '../server/safeGit.ts';
import { wayReached } from '../server/fenceWay.ts';
import { tmpDir } from '../server/testTmp.ts';
import { type PlacesInput, runPlaces } from './childGit.ts';

const win = process.platform === 'win32';
/** A folder link that needs no privilege on Windows. */
const dirLink = (to: string, at: string): void => fs.symlinkSync(to, at, 'junction');
/** A symbolic link; false where this account may not make one (Windows). */
function symLink(to: string, at: string, type: 'file' | 'dir'): boolean {
  try {
    fs.symlinkSync(to, at, type);
    return true;
  } catch (e) {
    if (win && (e as { code?: string }).code === 'EPERM') return false;
    throw e;
  }
}

interface Place {
  dir: string;
  root: string;
  own: string;
  run: string;
  person: string;
  input: PlacesInput;
}
function placeOf(t: TestContext): Place {
  const dir = fs.realpathSync.native(tmpDir('w11777-', t));
  const root = path.join(dir, 'root');
  const [own, run, person] = [path.join(root, 'daemon'), path.join(root, 'sandboxes', 'a'), path.join(dir, 'person')];
  for (const d of [own, run, person, path.join(root, 'secrets'), path.join(root, 'cache'), path.join(root, 'tmp'), path.join(root, 'tools', 'low')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(own, 'kept'), 'kept');
  return { dir, root, own, run, person, input: { root, appDir: own, work: [path.join(root, 'tmp'), path.join(root, 'sandboxes')] } };
}
function guard(t: TestContext, input: PlacesInput): void {
  const places = runPlaces(input);
  setGitLauncher(() => ({ ...places, refuse: 'no fence here' }));
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
}

const done = async (work: () => unknown): Promise<boolean> => {
  try {
    await work();
    return true;
  } catch {
    return false;
  }
};
const called = (fn: 'writeFile' | 'mkdir', ...args: unknown[]) => new Promise<void>((ok, no) => (fs[fn] as (...a: unknown[]) => void)(...args, (e: unknown) => (e ? no(e as Error) : ok())));

/** Every form of the calls that change something below folder `at` is refused, and the daemon's folder is as it was. */
async function shut(p: Place, at: string, what: string): Promise<void> {
  const f = path.join(at, 'kept');
  const mine = path.join(p.own, 'mine');
  fs.writeFileSync(mine, 'mine');
  const calls: [string, () => unknown][] = [
    ['writeFileSync', () => fs.writeFileSync(f, 'x')], ['writeFile', () => fs.promises.writeFile(f, 'x')], ['writeFile, called back', () => called('writeFile', f, 'x')],
    ['mkdirSync', () => fs.mkdirSync(path.join(at, 'n', 'm'), { recursive: true })], ['mkdir', () => fs.promises.mkdir(path.join(at, 'n', 'm'), { recursive: true })],
    ['rmSync', () => fs.rmSync(f)], ['rm', () => fs.promises.rm(f)], ['unlink', () => fs.promises.unlink(f)],
    ['renameSync', () => fs.renameSync(mine, f)], ['rename', () => fs.promises.rename(mine, f)], ['rename away', () => fs.promises.rename(f, mine)],
    ['copyFileSync', () => fs.copyFileSync(mine, f)], ['copyFile', () => fs.promises.copyFile(mine, f)], ['cp', () => fs.promises.cp(mine, f)],
    ['openSync', () => fs.closeSync(fs.openSync(f, 'a'))], ['open', async () => (await fs.promises.open(f, 'a')).close()],
    ['utimes', () => fs.promises.utimes(f, 1, 1)], ['readFenced', () => readFenced([at], () => 1)], ['readFencedLater', () => readFencedLater([at], async () => 1)],
  ];
  for (const [name, call] of calls) assert.equal(await done(call), false, `${what}: ${name}`);
  assert.deepEqual(fs.readdirSync(p.own).sort(), ['kept', 'mine'], what);
  assert.deepEqual([fs.readFileSync(path.join(p.own, 'kept'), 'utf8'), fs.readFileSync(mine, 'utf8')], ['kept', 'mine'], what);
}
const plain = async (at: string, what: string): Promise<void> => {
  const f = path.join(at, 'new');
  assert.ok(await done(() => fs.writeFileSync(f, '1')), `${what}: writeFileSync`);
  assert.ok(await done(() => fs.promises.writeFile(f, '2')), `${what}: writeFile`);
  assert.ok(await done(() => fs.promises.mkdir(path.join(at, 'deep', 'er'), { recursive: true })), `${what}: mkdir`);
  assert.ok(await done(() => fs.promises.rename(f, path.join(at, 'deep', 'f'))), `${what}: rename`);
  assert.ok(await done(async () => (await fs.promises.open(path.join(at, 'deep', 'f'), 'a')).close()), `${what}: open`);
  assert.ok(await done(() => fs.promises.rm(path.join(at, 'deep'), { recursive: true })), `${what}: rm`);
};

test('the whole way to a path is judged', async (t) => {
  const p = placeOf(t);
  const at = (n: string) => path.join(p.person, n);
  dirLink(p.own, path.join(p.run, 'one'));
  dirLink(path.join(p.run, 'one'), path.join(p.run, 'two'));
  dirLink(p.root, path.join(p.run, 'up'));
  const ways: [string, string][] = [];
  const way = (name: string, below = '') => ways.push([name, path.join(at(name), below)]);
  dirLink(p.run, at('folder'));
  way('folder', 'one');
  way('folder', 'two');
  way('folder', path.join('up', 'daemon'));
  dirLink(path.join(p.run, 'one'), at('link'));
  way('link');
  dirLink(at('link'), at('chain'));
  way('chain');
  fs.mkdirSync(at('d'));
  if (symLink(path.join('..', '..', 'root', 'sandboxes', 'a', 'one'), path.join(at('d'), 'relative'), 'dir')) way('d', 'relative');
  if (symLink(path.join('..', 'chain'), path.join(at('d'), 'mixed'), 'dir')) way('d', 'mixed');
  guard(t, p.input);
  for (const [name, to] of ways) await shut(p, to, `${name} ${path.relative(p.dir, to)}`);
});

test('a folder left again by `..` counts as the system takes it', { skip: win ? 'Windows takes `..` away before it looks at the disk' : false }, async (t) => {
  const p = placeOf(t);
  fs.mkdirSync(path.join(p.run, 'x'));
  fs.symlinkSync('../root/sandboxes/a/x/../../../daemon', path.join(p.person, 'back'));
  fs.symlinkSync(path.join(p.run, 'x'), path.join(p.person, 'x'));
  dirLink(p.own, path.join(p.run, 'x', 'one'));
  fs.symlinkSync('none/../x/one', path.join(p.person, 'gone'));
  guard(t, p.input);
  assert.ok(wayReached(path.join(p.person, 'gone', 'f')), 'a folder that is not there yet, left again');
  await shut(p, path.join(p.person, 'back'), 'in a link');
  assert.equal(await done(() => fs.writeFileSync(`${p.person}/x/../../../daemon/kept`, 'x')), false);
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(p.person);
  assert.equal(await done(() => fs.promises.writeFile('x/../../../daemon/kept', 'x')), false);
  assert.equal(fs.readFileSync(path.join(p.own, 'kept'), 'utf8'), 'kept');
});

test('the last name is judged as each call takes it', async (t) => {
  const p = placeOf(t);
  const kept = path.join(p.own, 'kept');
  const [inRun, link, missing, folder] = [path.join(p.run, 'f'), path.join(p.person, 'f'), path.join(p.person, 'none'), path.join(p.person, 'folder')];
  dirLink(p.run, folder);
  const files = symLink(kept, inRun, 'file') && symLink(inRun, link, 'file') && symLink(path.join(p.run, 'later'), missing, 'file');
  guard(t, p.input);
  if (files) {
    for (const f of [link, missing])
      for (const [name, call] of [
        ['writeFileSync', () => fs.writeFileSync(f, 'x')], ['appendFile', () => fs.promises.appendFile(f, 'x')], ['open', async () => (await fs.promises.open(f, 'w')).close()],
        ['openSync', () => fs.closeSync(fs.openSync(f, 'w'))], ['copyFile', () => fs.promises.copyFile(kept, f)], ['truncate', () => fs.promises.truncate(f)], ['chmod', () => fs.promises.chmod(f, 0o600)],
      ] as [string, () => unknown][]) assert.equal(await done(call), false, `${path.basename(f)}: ${name}`);
    assert.equal(fs.readFileSync(kept, 'utf8'), 'kept');
    assert.equal(fs.existsSync(path.join(p.run, 'later')), false);
    assert.ok(await done(() => fs.promises.rename(link, path.join(p.person, 'moved'))));
    assert.ok(await done(() => fs.unlinkSync(path.join(p.person, 'moved'))));
  }
  if (!win) assert.equal(await done(() => fs.rmSync(`${folder}/`, { recursive: true })), false, 'a separator at the end goes on through it');
  assert.equal(await done(() => fs.mkdtempSync(`${folder}${path.sep}`)), false, 'a new folder below it');
  assert.deepEqual(fs.readdirSync(p.run), files ? ['f'] : []);
  assert.ok(await done(() => fs.promises.rm(folder)), 'the link itself is the daemon\'s to take away');
  assert.ok(fs.existsSync(p.run));
});

test('links that lead round end the look, and nothing is written', async (t) => {
  const p = placeOf(t);
  const [a, b, own] = [path.join(p.person, 'a'), path.join(p.person, 'b'), path.join(p.run, 'own')];
  dirLink(b, a);
  dirLink(a, b);
  dirLink(own, own);
  dirLink(own, path.join(p.person, 'c'));
  guard(t, p.input);
  for (const at of [a, path.join(p.person, 'c')]) await shut(p, at, path.basename(at));
});

test('a path that changes after the look keeps its answer', async (t) => {
  const p = placeOf(t);
  const [link, spot] = [path.join(p.person, 'link'), path.join(p.run, 'spot')];
  dirLink(spot, link);
  guard(t, p.input);
  const forms: ((n: number) => void)[] = [
    () => {},
    () => fs.mkdirSync(spot),
    () => dirLink(p.own, spot),
  ];
  setGitLauncher(undefined); // the test's own changes stand for a run's
  for (const [i, make] of forms.entries()) {
    fs.rmSync(spot, { recursive: true, force: true });
    make(i);
    const places = runPlaces(p.input);
    setGitLauncher(() => ({ ...places, refuse: 'no fence here' }));
    const call = done(() => fs.promises.writeFile(path.join(link, 'kept'), 'x'));
    setGitLauncher(undefined);
    fs.rmSync(spot, { recursive: true, force: true });
    dirLink(p.own, spot);
    assert.equal(await call, false, `form ${i}`);
  }
  assert.equal(fs.readFileSync(path.join(p.own, 'kept'), 'utf8'), 'kept');
});

test('a tree is deleted and a file pinned by the whole way too', async (t) => {
  const p = placeOf(t);
  const tree = path.join(p.own, 'tree');
  fs.mkdirSync(tree);
  dirLink(p.own, path.join(p.run, 'one'));
  dirLink(p.run, path.join(p.person, 'folder'));
  guard(t, p.input);
  const at = path.join(p.person, 'folder', 'one');
  assert.notEqual((await removeTree(path.join(at, 'tree'))).code, 0);
  assert.ok(fs.existsSync(tree));
  assert.equal(await done(() => pinnedOps(at, at, {}, [{ op: 'write', name: 'pinned', text: 'x' } as never])), false);
  assert.ok(!fs.existsSync(path.join(p.own, 'pinned')));
  assert.equal((await removeTree(tree)).code, 0, 'and by its own name it goes');
});

test("the daemon's own writes stay plain in every layout an install has", async (t) => {
  const p = placeOf(t);
  const far = path.join(p.dir, 'disk2');
  for (const d of ['cache', 'pool', 'app', 'ffu', 'root2/daemon', 'root2/sandboxes', 'data/logs']) fs.mkdirSync(path.join(far, d), { recursive: true });
  const own = (root: string) => [path.join(root, 'daemon'), path.join(root, 'secrets')];
  const alias = path.join(p.dir, 'ffw');
  dirLink(p.root, alias);
  dirLink(far, path.join(p.dir, 'd'));
  dirLink(path.join(far, 'root2'), path.join(p.dir, 'moved'));
  dirLink(path.join(far, 'cache'), path.join(p.root, 'voice'));
  dirLink(path.join(far, 'data'), path.join(p.own, 'data'));
  const root2 = path.join(p.dir, 'moved');
  const layouts: [string, PlacesInput, string[]][] = [
    ['one folder', p.input, [...own(p.root), p.root, p.dir, p.person]],
    ['the root by a link', { ...p.input, root: alias, appDir: path.join(alias, 'daemon'), work: [path.join(alias, 'tmp'), path.join(alias, 'sandboxes')] }, [...own(alias), ...own(p.root)]],
    ['the root on another disk by a link', { root: root2, appDir: path.join(root2, 'daemon'), work: [path.join(root2, 'sandboxes')] }, [path.join(root2, 'daemon'), root2]],
    ['the sandboxes, slots and temp folders elsewhere', { ...p.input, work: [path.join(far, 'pool'), path.join(far, 'ffu'), path.join(p.root, 'tmp')] }, [...own(p.root), far]],
    ['a sandboxes folder that holds the root', { ...p.input, work: [p.dir] }, own(p.root)],
    ['the daemon outside the root', { ...p.input, appDir: path.join(far, 'app') }, [path.join(far, 'app'), path.join(p.dir, 'd', 'app')]],
    ["a folder of the daemon's that is a link to another disk", p.input, [path.join(p.own, 'data', 'logs'), path.join(p.own, 'data')]],
  ];
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  for (const [what, input, mine] of layouts) {
    setGitLauncher(undefined);
    const places = runPlaces(input);
    setGitLauncher(() => ({ ...places, refuse: 'no fence here' }));
    for (const at of mine) await plain(at, `${what}: ${path.relative(p.dir, at)}`);
    for (const w of [...input.work!.filter((w) => w !== p.dir), path.join(input.root, 'cache')]) {
      // A run's own temp folder, a sandbox, an ffu slot and a light agent's folder all stand in one of these.
      for (const below of [['ffa-1'], ['slot1', 'Library'], ['agent-work', 'agent30']]) assert.equal(await done(() => fs.promises.mkdir(path.join(w!, ...below), { recursive: true })), false, `${what}: ${w} is the runs'`);
    }
  }
});

test('macOS: a place counts by each name the system has for it', { skip: process.platform === 'darwin' ? false : 'macOS only' }, async (t) => {
  const p = placeOf(t);
  const data = '/System/Volumes/Data';
  assert.ok(fs.existsSync(data + p.run), 'the second name is there');
  dirLink(p.own, path.join(p.run, 'one'));
  dirLink(data + p.run, path.join(p.person, 'data'));
  fs.symlinkSync('../daemon', path.join(p.root, 'secrets', 'up'));
  dirLink(`${data}${p.run}/one`, path.join(p.person, 'one'));
  guard(t, p.input);
  for (const at of [`${data}${p.run}/one`, `${data.toLowerCase()}${p.run}/one`, path.join(p.person, 'data', 'one'), path.join(p.person, 'one'), `/.nofollow${p.run}`, `/.resolve/0${p.run}`]) await shut(p, at, at);
  assert.ok(wayReached(`${data}/Users/../var/../..${p.run}/one/kept`), 'left again below the second name');
  const { dev, ino } = fs.statSync(p.run);
  await shut(p, `/.vol/${dev}/${ino}`, 'by number');
  await plain(data + p.person, 'a folder no run writes');
  await plain(data + path.join(p.root, 'secrets', 'up'), "the daemon's own link with `..` in it");
});

test('Windows: a short name, a long form and a mounted drive stay plain, and a junction that hides its target does not', { skip: win ? false : 'Windows only' }, async (t) => {
  // Before placeOf: hooks run in the order they are added, and no drive may be mounted in the folder when it is deleted.
  const mounts: string[] = [];
  t.after(() => assert.deepEqual(mounts.filter((m) => spawnSync('mountvol', [m, '/D']).status !== 0), [], 'still mounted'));
  const p = placeOf(t);
  const long = path.join(p.person, 'a folder with a long name');
  fs.mkdirSync(long);
  const short = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${long}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true }).stdout.trim();
  const drive = path.parse(p.dir).root;
  const volume = spawnSync('mountvol', [drive, '/L'], { encoding: 'utf8' }).stdout.trim();
  // On CI alone: a test killed midway would leave a person's whole drive in the temp folder.
  const mounted = (at: string): boolean => {
    if (!process.env.CI) return false;
    fs.mkdirSync(at);
    const ok = spawnSync('mountvol', [at, volume]).status === 0;
    if (ok) mounts.push(at);
    return ok;
  };
  const mount = path.join(p.person, 'mount');
  const isMounted = mounted(mount);
  t.diagnostic(`short name: ${short !== long}; mounted: ${isMounted}`);
  const hides = path.join(p.person, 'hides');
  dirLink(p.own, path.join(p.run, 'one'));
  fs.symlinkSync(`\\\\?\\Global\\${path.join(p.run, 'one')}`, hides, 'junction');
  const runMounted = mounted(path.join(p.run, 'drive'));
  dirLink(p.run, path.join(p.person, 'folder'));
  const byVolume = symLink(path.join(volume, path.relative(drive, p.run), 'one'), path.join(p.person, 'volume'), 'dir');
  t.diagnostic(`by volume: ${byVolume}; mounted in the run's folder: ${runMounted}`);
  t.diagnostic(`hidden junction: lstat link ${fs.lstatSync(hides).isSymbolicLink()}`);
  guard(t, p.input);
  await plain(short, 'short name');
  await plain(`\\\\?\\${long}`, 'long form');
  await plain(p.person.toUpperCase(), 'another case');
  await plain(p.person.replaceAll('\\', '/'), 'slashes');
  if (isMounted) {
    const through = (d: string) => path.join(mount, path.relative(drive, d));
    await plain(through(p.person), 'mounted');
    await shut(p, through(p.run), 'mounted, a run folder');
  }
  await shut(p, hides, 'hidden');
  if (runMounted) await shut(p, path.join(p.person, 'folder', 'drive', path.relative(drive, p.own)), "a drive's root");
  if (byVolume) await shut(p, path.join(p.person, 'volume'), 'by volume');
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(p.run);
  assert.equal(await done(() => fs.promises.writeFile(`${drive.slice(0, 2)}by-drive`, 'x')), false, "a name below a drive's own folder");
  process.chdir(cwd);
});

test('a path with no link in its folder costs one look more at most', async (t) => {
  const p = placeOf(t);
  const seen = syncLooks(t);
  guard(t, p.input);
  const file = path.join(p.own, 'state');
  const cost = (work: () => void): string[] => {
    seen.length = 0;
    work();
    return seen.map((x) => x.split(' ')[0]!);
  };
  assert.deepEqual(cost(() => fs.renameSync(path.join(p.own, 'kept'), file)), ['realpathSync.native', 'realpathSync.native']);
  assert.deepEqual(cost(() => fs.unlinkSync(file)), ['realpathSync.native']);
  assert.deepEqual(cost(() => fs.writeFileSync(file, 'x')), ['realpathSync.native', 'lstatSync']);
  assert.deepEqual(cost(() => assert.throws(() => fs.writeFileSync(path.join(p.run, 'f'), 'x'))), [], 'a run folder by its own name asks nothing');
});

/**
 * w11743: the fence's path checks ask the disk nothing on the event loop once its places are known. No time is measured here: the
 * synchronous calls are counted.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { guardFiles, readFencedLater } from '../server/fenceGuard.ts';
import { setGitLauncher, workersReach } from '../server/safeGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { type PlacesInput, runPlaces } from './childGit.ts';
import { lookLater, Remembered } from './diskLook.ts';
import { Daemon } from './daemon.ts';

/** Every synchronous look at a path from here on, until the test ends. */
function syncLooks(t: TestContext): string[] {
  const seen: string[] = [];
  const count = <F extends (...a: any[]) => any>(name: string, f: F): F => Object.assign(((...a: unknown[]) => (seen.push(`${name} ${String(a[0])}`), f(...a))) as F, f);
  const was = { real: fs.realpathSync, native: fs.realpathSync.native, lstat: fs.lstatSync, stat: fs.statSync, exists: fs.existsSync };
  fs.realpathSync.native = count('realpath', was.native);
  fs.lstatSync = count('lstat', was.lstat as never) as never;
  fs.statSync = count('stat', was.stat as never) as never;
  fs.existsSync = count('exists', was.exists);
  t.after(() => {
    fs.realpathSync.native = was.native;
    Object.assign(fs, { lstatSync: was.lstat, statSync: was.stat, existsSync: was.exists });
  });
  return seen;
}

function rootOf(t: TestContext): { dir: string; root: string; input: PlacesInput } {
  const dir = fs.realpathSync.native(tmpDir('w11743-', t));
  const root = path.join(dir, 'root');
  for (const d of ['daemon', 'secrets', 'sandboxes', 'cache', 'tools/node', 'tools/low']) fs.mkdirSync(path.join(root, d), { recursive: true });
  return { dir, root, input: { root, appDir: path.join(root, 'daemon'), work: [path.join(root, 'tmp'), path.join(root, 'sandboxes')] } };
}

test('the places looked at off the loop are those looked at in place, links and what is missing too, on each OS', async (t) => {
  const { dir, root, input } = rootOf(t);
  const far = path.join(dir, 'far');
  fs.mkdirSync(far);
  fs.symlinkSync(far, path.join(root, 'players'), 'junction');
  fs.symlinkSync(far, path.join(root, 'tools', 'uv'), 'junction');
  fs.symlinkSync(root, path.join(dir, 'alias'), 'junction');
  for (const platform of ['win32', 'darwin', 'linux'] as const)
    for (const r of [root, path.join(dir, 'alias')]) {
      const f = { ...input, root: r, platform };
      const now = runPlaces(f);
      assert.deepEqual(await lookLater((look) => runPlaces(f, look)), now, `${platform} ${r}`);
      assert.ok(now.open.includes(far), 'where a link leads is open');
      if (platform === 'win32') assert.ok(!now.shut.includes(path.join(r, 'tools', 'uv')) && now.shut.includes(path.join(r, 'tools', 'node')), 'a link keeps nothing');
    }
});

test('a daemon asked a thousand times how to start in the fence looks at the disk as often as asked once', (t) => {
  const { root } = rootOf(t);
  for (let i = 0; i < 300; i++) fs.mkdirSync(path.join(root, 'sandboxes', `s${i}`));
  const cfg = { portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), project: 'demo', childFenceMode: 'on', projectsWithoutSocketFence: true,
    parentAdmission: path.join(root, 'secrets', 'channel.json'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, agentHosts: false, leftovers: false,
    sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 0, maxAgents: 4, maxUnity: 0 } };
  const d = new Daemon(cfg as never, (() => ({ stop() {} })) as never, { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as never);
  t.after(() => (d as unknown as { timers: NodeJS.Timeout[] }).timers.forEach((x) => clearInterval(x)));
  const first = d.childGit();
  assert.ok(first.open?.includes(path.join(root, 'sandboxes')));
  const seen = syncLooks(t);
  t.after(() => setGitLauncher(undefined));
  setGitLauncher(() => d.childGit());
  for (let i = 0; i < 1000; i++) assert.equal(workersReach(path.join(root, 'sandboxes', `s${i % 300}`, 'f')), true);
  assert.deepEqual(seen, []);
  assert.deepEqual(d.childGit(), first);
});

test('a link put in place later counts from the next look, which asks nothing on the loop', async (t) => {
  const { dir, root, input } = rootOf(t);
  const far = path.join(dir, 'far');
  fs.mkdirSync(far);
  const kept = new Remembered((f: PlacesInput, look) => runPlaces(f, look));
  assert.ok(!kept.of(input).open.includes(far));
  fs.symlinkSync(far, path.join(root, 'voice'), 'junction');
  const seen = syncLooks(t);
  await kept.again();
  assert.ok(kept.of(input).open.includes(far));
  assert.deepEqual(seen, []);
  // And by itself, with nobody asking.
  const own = new Remembered((f: PlacesInput, look) => runPlaces(f, look), 5);
  own.of(input);
  fs.symlinkSync(dir, path.join(root, 'scratch'), 'junction');
  while (!own.of(input).open.includes(dir)) await new Promise((r) => setTimeout(r, 5));
});

test("an fs call that answers later finds a link into a run's folder without a look on the loop, and still refuses it", async (t) => {
  const { dir, root, input } = rootOf(t);
  const inside = path.join(root, 'sandboxes', 'a');
  fs.mkdirSync(inside);
  const link = path.join(dir, 'way-in');
  fs.symlinkSync(inside, link, 'junction');
  const own = path.join(root, 'daemon');
  const seen = syncLooks(t);
  const places = runPlaces(input);
  setGitLauncher(() => ({ ...places, refuse: 'no fence here' }));
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  seen.length = 0;

  await fs.promises.writeFile(path.join(own, 'state'), 'one');
  await fs.promises.mkdir(path.join(own, 'x', 'y'), { recursive: true });
  await (await fs.promises.open(path.join(own, 'state'), 'a')).close();
  await new Promise<void>((ok, no) => fs.writeFile(path.join(own, 'cb'), 'two', (e) => (e ? no(e) : ok())));
  await new Promise<void>((ok, no) => fs.open(path.join(own, 'cb'), 'w', (e, fd) => (e ? no(e) : fs.close(fd, () => ok()))));
  assert.equal(await readFencedLater([own], async () => 'read'), 'read');

  const refused = async (p: Promise<unknown>) => assert.ok(await p.then(() => false, () => true));
  for (const at of [link, inside]) {
    const f = path.join(at, 'f');
    await refused(fs.promises.writeFile(f, 'x'));
    await refused(fs.promises.mkdir(path.join(at, 'd'), { recursive: true }));
    await refused(fs.promises.rename(path.join(own, 'state'), f));
    await refused(fs.promises.copyFile(path.join(own, 'state'), f));
    await refused(fs.promises.open(f, 'w'));
    await refused(new Promise<void>((ok, no) => fs.writeFile(f, 'x', (e) => (e ? no(e) : ok()))));
    await refused(new Promise<void>((ok, no) => fs.open(f, 'w', (e) => (e ? no(e) : ok()))));
    await refused(readFencedLater([at], async () => 'read'));
  }
  assert.deepEqual(seen, [], 'nothing was looked at on the loop');
  assert.deepEqual(fs.readdirSync(inside), []);
  assert.throws(() => fs.writeFileSync(path.join(link, 'f'), 'x'), 'and one that answers in place refuses as before');
});

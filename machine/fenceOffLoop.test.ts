/**
 * w11743: the fence's path checks ask the disk nothing on the event loop once its places are known. No time is measured here: the
 * synchronous calls are counted.
 */
import { syncLooks } from './syncLooksTestKit.ts'; // first: it counts what the others take hold of as they load
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { guardFiles, readFencedLater } from '../server/fenceGuard.ts';
import { setGitLauncher, workersReach } from '../server/safeGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { type PlacesInput, runPlaces } from './childGit.ts';
import { type DiskAsk, LOOK_NOW, lookLater, Remembered, TOO_OLD_LOOKS } from './diskLook.ts';
import { Daemon } from './daemon.ts';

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
      assert.deepEqual((await lookLater((look) => runPlaces(f, look))).value, now, `${platform} ${r}`);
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
  const own = new Remembered((f: PlacesInput, look) => runPlaces(f, look), { everyMs: 5 });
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
  assert.ok((seen as string[]).some((x) => x.startsWith('realpathSync.native ') && x.includes('way-in')), "the count sees the fence's own look");
});

test('a rename is judged whole by the folders as they were when it was made', async (t) => {
  const { dir, root, input } = rootOf(t);
  const [from, to] = [path.join(root, 'sandboxes', 'f'), path.join(dir, 'f')];
  fs.writeFileSync(from, 'x');
  const places = runPlaces(input);
  let gone = false;
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => ({ ...places, ...(gone ? { open: [] } : {}), refuse: 'no fence here' }));
  const call = fs.promises.rename(from, to);
  gone = true;
  assert.ok(await call.then(() => false, () => true));
  assert.ok(fs.existsSync(from) && !fs.existsSync(to));
});

test('a link whose target is gone does not exist, on the loop and off it', async (t) => {
  const { dir } = rootOf(t);
  const [far, link] = [path.join(dir, 'far'), path.join(dir, 'link')];
  fs.mkdirSync(far);
  fs.symlinkSync(far, link, 'junction');
  fs.rmdirSync(far);
  for (const p of [link, dir, far]) assert.equal((await lookLater((look) => look.exists(p))).value, LOOK_NOW.exists(p), p);
  assert.equal(LOOK_NOW.exists(link), false);
});

/** A disk whose answer to `real` a test sets. */
const disk = (real: DiskAsk['real']): DiskAsk => ({ real, link: async () => false, exists: async () => true });
const failing = (code: string) => async () => Promise.reject(Object.assign(new Error(code), { code }));

test('an error keeps the answer before it, and only "not there" changes it', async (t) => {
  const { dir } = rootOf(t);
  const said: string[] = [];
  let real: DiskAsk['real'] = failing('EBUSY');
  const kept = new Remembered((p: string, look) => look.real(p), { everyMs: 1e6, soonMs: 1, ask: disk((p) => real(p)), say: (l) => said.push(l) });
  assert.equal(kept.of(dir), dir);
  for (const code of ['EBUSY', 'EPERM', 'UNKNOWN']) {
    real = failing(code);
    await kept.again();
    assert.equal(kept.of(dir), dir, code);
  }
  assert.equal(said.length, 1, 'said once');
  real = async () => 'elsewhere';
  await kept.again();
  assert.equal(kept.of(dir), 'elsewhere');
  real = failing('EBUSY');
  await kept.again();
  assert.equal(kept.of(dir), 'elsewhere', 'the newest one');
  real = async () => undefined;
  await kept.again();
  assert.equal(kept.of(dir), undefined);
});

test('a look that met an error is made again soon, not after a whole period', async (t) => {
  const { dir } = rootOf(t);
  const waits: number[] = [];
  const was = globalThis.setTimeout;
  t.after(() => (globalThis.setTimeout = was));
  globalThis.setTimeout = ((f: () => void, ms: number) => (ms >= 1000 && ms <= 7000 ? (waits.push(ms), was(f, 0)) : was(f, ms))) as never; // these waits are over at once, their length kept
  let left = 3;
  const kept = new Remembered((p: string, look) => look.real(p), { everyMs: 7000, soonMs: 1000, ask: disk(async () => (left-- > 0 ? failing('EBUSY')() : 'elsewhere')) });
  kept.of(dir);
  while (kept.of(dir) !== 'elsewhere') await new Promise((r) => setImmediate(r));
  assert.deepEqual(waits.slice(0, 4), [7000, 1000, 2000, 4000]);
});

test('a question that is never answered stops no later look, holds two threads at most, and is too old in the end', async (t) => {
  const { dir } = rootOf(t);
  const said: string[] = [];
  const waiting: ((v: string) => void)[] = [];
  let real: DiskAsk['real'] = () => new Promise((r) => waiting.push(r));
  const kept = new Remembered((p: string, look) => look.real(p), { everyMs: 1e6, withinMs: 5, ask: disk((p) => real(p)), say: (l) => said.push(l) });
  kept.of(dir);
  for (let i = 1; i <= TOO_OLD_LOOKS; i++) {
    assert.equal(kept.tooOld(dir), undefined);
    await kept.again();
    assert.equal(kept.of(dir), dir);
  }
  assert.match(kept.tooOld(dir)!, /has not said/);
  assert.equal(waiting.length, 2);
  assert.equal(said.length, 2, said.join('\n'));
  waiting.forEach((r) => r('late'));
  await new Promise((r) => setImmediate(r));
  real = async () => 'elsewhere';
  await kept.again();
  assert.deepEqual([kept.of(dir), kept.tooOld(dir)], ['elsewhere', undefined]);
});

/**
 * w11778: the Unity slots look asks the disk nothing on the event loop, under the fence too. On BEAST one look's mkdirSync held
 * Wingman's daemon 37 s in the fence's realpath (2026-12-28 07:32Z). No time is measured: the synchronous calls are counted.
 */
import { syncLooks } from './syncLooksTestKit.ts'; // first: it counts what the fence takes hold of as it loads
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { guardFiles } from '../server/fenceGuard.ts';
import { setGitLauncher } from '../server/safeGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { benchLockDir } from './benchLock.ts';
import { benchQueueDir } from './benchQueue.ts';
import { runPlaces } from './childGit.ts';
import { heavyBarReader, writeHeavyBar } from './heavyBar.ts';
import { UnityMemory } from './memClaims.ts';
import { type ArbiterDeps, denyFile, grantFile, reqFile, slotRpcHandlers, UnitySlots } from './unitySlots.ts';

const NOW = Date.parse('2026-12-28T07:32:00Z');

/** A worker root with the runs' folders, and a daemon's mailbox beside them, as a project's fenced daemon has it. */
function pc(t: TestContext) {
  const root = path.join(fs.realpathSync.native(tmpDir('w11778-', t)), 'root');
  for (const d of ['daemon/slot-queue', 'secrets', 'sandboxes/a/Library', 'tmp', 'cache']) fs.mkdirSync(path.join(root, d), { recursive: true });
  return { root, dir: path.join(root, 'daemon', 'slot-queue'), sandbox: path.join(root, 'sandboxes', 'a') };
}

function fence(t: TestContext, root: string) {
  const places = runPlaces({ root, appDir: path.join(root, 'daemon'), work: [path.join(root, 'tmp'), path.join(root, 'sandboxes')] });
  setGitLauncher(() => ({ ...places, refuse: 'no fence here' }) as never);
  const undo = guardFiles();
  t.after(() => {
    setGitLauncher(undefined);
    undo();
  });
}

/** Every synchronous call that changes or reads a file, by path, on top of syncLooks. */
function syncCalls(t: TestContext): string[] {
  const seen = syncLooks(t);
  const it = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const name of ['readFileSync', 'writeFileSync', 'mkdirSync', 'rmSync', 'renameSync', 'utimesSync', 'openSync', 'unlinkSync']) {
    const was = it[name]!;
    it[name] = (...a) => (seen.push(`${name} ${String(a[0])}`), was(...a));
    t.after(() => void (it[name] = was));
  }
  return seen;
}

const slotsOf = (t: TestContext, d: Partial<ArbiterDeps> & { dir: string }) => {
  const s = new UnitySlots({ platform: 'linux', procs: async () => [], alive: () => true, now: () => NOW, limit: () => 2, places: () => [], ramPct: () => 10, settleMs: 0, ...d });
  t.after(() => s.close());
  return s;
};

function ask(dir: string, id: string, o: { pid?: number; session?: string; age?: number } = {}) {
  fs.writeFileSync(reqFile(dir, id), JSON.stringify({ id, holder: `run:${id}`, count: 1, pid: o.pid ?? 7, label: id, createdAt: new Date(NOW).toISOString(), ...(o.session ? { session: o.session } : {}) }));
  const at = new Date(NOW - (o.age ?? 0));
  fs.utimesSync(reqFile(dir, id), at, at);
}

test('a look that grants, frees gone holders and reads every file it needs makes no synchronous disk call, fenced', async (t) => {
  const { root, dir, sandbox } = pc(t);
  const queue = benchQueueDir(benchLockDir(root));
  fs.mkdirSync(queue, { recursive: true });
  fs.writeFileSync(path.join(queue, 'priorities.json'), JSON.stringify({ sessions: { s1: { priority: 'high', requests: ['w1'] } } }));
  fs.writeFileSync(path.join(sandbox, 'Library', 'EditorInstance.json'), '{"process_id": 42}');
  await writeHeavyBar(root, 'demo', { why: 'maintenance', sessions: ['s2'] }, NOW);
  ask(dir, 'good', { session: 's1' });
  ask(dir, 'barred', { session: 's2' });
  ask(dir, 'dead', { pid: 9 });
  ask(dir, 'stale', { age: 24 * 3_600_000 });
  fs.writeFileSync(grantFile(dir, 'dead'), JSON.stringify({ grantedAt: new Date(NOW).toISOString() }));
  fs.writeFileSync(denyFile(dir, 'orphan'), '{"why":"x"}');
  fence(t, root);
  const memory = new UnityMemory({ root, pid: 1, stateFile: path.join(root, 'daemon', 'seen.json'), now: () => NOW, alive: () => true, memOf: async () => new Map(),
    files: { write: async () => true, read: async () => ({ ciGB: 0, workersGB: 0 }) as never, readWithPids: async () => ({ ciGB: 0, workersGB: 0, pids: [] }) as never } });
  const slots = slotsOf(t, { dir, root, memory, alive: (pid) => pid !== 9, places: () => [{ holder: 'sandbox:a', path: sandbox, editorUp: false }] });
  const seen = syncCalls(t);
  await slots.tick();
  await slots.editorStart('sandbox:a');
  const on = [...seen];
  assert.deepEqual(on, []);
  const left = fs.readdirSync(dir).sort();
  assert.deepEqual(left, ['arbiter.json', 'deny-barred.json', 'grant-good.json', 'req-barred.json', 'req-good.json']);
  assert.equal(JSON.parse(fs.readFileSync(grantFile(dir, 'good'), 'utf8')).priority, 'high');
});

test('a mailbox that is missing is made, off the loop', async (t) => {
  const { root, dir } = pc(t);
  fs.rmdirSync(dir);
  fence(t, root);
  const slots = slotsOf(t, { dir });
  const seen = syncCalls(t);
  await slots.tick();
  assert.deepEqual([...seen], []);
  assert.ok(fs.existsSync(path.join(dir, 'arbiter.json')));
});

test("a mailbox turned into a link into the runs' folders between two looks is written no more", async (t) => {
  const { root, dir } = pc(t);
  const far = path.join(root, 'tmp', 'far');
  fs.mkdirSync(far);
  ask(far, 'gone', { pid: 9 });
  fence(t, root);
  const said: string[] = [];
  const slots = slotsOf(t, { dir, alive: (pid) => pid !== 9, log: (l) => void said.push(l) });
  await slots.tick();
  assert.ok(fs.existsSync(path.join(dir, 'arbiter.json')));
  fs.renameSync(dir, `${dir}-was`);
  fs.symlinkSync(far, dir, 'junction');
  await slots.tick().catch((e: Error) => void said.push(e.message));
  assert.deepEqual(fs.readdirSync(far), ['req-gone.json'], said.join('\n'));
});

test('a sandbox that came while the disk was read is counted with its editor', async (t) => {
  const { root, dir, sandbox } = pc(t);
  fs.writeFileSync(path.join(sandbox, 'Library', 'EditorInstance.json'), '{"process_id": 42}');
  const b = path.join(root, 'sandboxes', 'b');
  const places = [{ holder: 'sandbox:b', path: b, editorUp: true }];
  const asked: string[] = [];
  const slots = slotsOf(t, { dir, places: () => places, editorPid: (p) => {
    asked.push(p);
    if (p === b && places.length === 1) places.push({ holder: 'sandbox:a', path: sandbox, editorUp: true });
    return 42;
  } });
  await slots.tick();
  assert.deepEqual(asked, [b, sandbox]);
});

test('an arbiter closed while its look waits on the disk removes and makes nothing', async (t) => {
  const { dir } = pc(t);
  ask(dir, 'dead', { pid: 9 });
  const slots: UnitySlots = slotsOf(t, { dir, alive: () => {
    slots.close();
    return false;
  } });
  await slots.tick();
  assert.deepEqual(fs.readdirSync(dir), ['req-dead.json']);
});

test('the word of the heavy work bar is kept off the loop, and the last one given stands', async (t) => {
  const { root } = pc(t);
  const seen = syncCalls(t);
  const said = [writeHeavyBar(root, 'demo', { why: 'a', sessions: ['s1'] }, NOW), writeHeavyBar(root, 'demo', undefined, NOW), writeHeavyBar(root, 'demo', { why: 'b', sessions: ['s2'] }, NOW)];
  assert.deepEqual(await Promise.all(said), [true, true, true]);
  assert.deepEqual([...seen], []);
  assert.deepEqual(['s1', 's2'].map(heavyBarReader(root, NOW)), [undefined, 'b']);
});

for (const op of ['slots/touch', 'slots/request'])
  test(`a silent holder that comes back during the look (${op}) keeps what it is told it holds`, async (t) => {
    const { dir } = pc(t);
    ask(dir, 'back', { session: 's1', age: 3_600_000 });
    fs.writeFileSync(grantFile(dir, 'back'), JSON.stringify({ grantedAt: new Date(NOW - 3_600_000).toISOString() }));
    const call = slotRpcHandlers(dir, { now: () => NOW })[op]!;
    let came = 0;
    const real = fs.promises.readFile;
    t.after(() => void (fs.promises.readFile = real));
    // It comes while the look waits on the disk for its grant file, after its old heartbeat was read.
    fs.promises.readFile = (async (...a: Parameters<typeof real>) => {
      if (String(a[0]) === grantFile(dir, 'back') && !came++) await call({ session: 's1', sandbox: 'x' } as never, { id: 'back', pid: 7, count: 1 });
      return real(...a);
    }) as typeof real;
    await slotsOf(t, { dir }).tick();
    assert.ok(came);
    assert.ok(fs.existsSync(reqFile(dir, 'back')) && fs.existsSync(grantFile(dir, 'back')));
  });

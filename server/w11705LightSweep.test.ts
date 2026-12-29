/**
 * w11705: the sweep of finished workers' light folders asks what the clean-up of closed workers' temp folders asks (w11679): the wait from
 * the close, the staleOutput switch, files outside git or ignored by it, and a second look before and after the rename.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { A, age, C, g, MIN, peer, place, repo, there, type P } from './test/closedTemp.fixtures.ts';
import { LIGHT_DIR, LightFolders, realGit, type GitRun } from '../machine/lightFolders.ts';
import { writeWorkers } from '../machine/sandboxWorkers.ts';
import { UNCHECKED, splitFolderState, SWEEP_WAITS } from '../shared/folderState.ts';

type Ask = { workers?: string[]; left?: string[] } | null;
interface Answer { ok: boolean; text: string }
type Folder = P & { p: P; dir: string; inside: Record<string, unknown>; ask: (sweep?: Ask, more?: object) => Promise<Answer>; list: () => string[] };

/** The test's bare repository is read as one on the network: a remote on this disk counts as the only copy. */
const networked: GitRun = async (cwd, a, env) => (a[0] === 'remote' && a[1] === 'get-url' ? { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' } : realGit(cwd, a, env));

/** A light folder agent1 of worker A, quiet for hours, on a real daemon; `ask` sends it the portal's delete. */
function light(t: TestContext): Folder {
  const p = place(t);
  const root = path.dirname(p.temp);
  const inside = p.i as unknown as Record<string, unknown>;
  inside.sandboxRoot = () => path.join(root, 'sandboxes');
  const at = path.join(root, 'sandboxes', LIGHT_DIR);
  const dir = path.join(at, 'agent1');
  fs.mkdirSync(dir, { recursive: true });
  writeWorkers(dir, [A]);
  age(dir);
  (inside.light as { o: object }).o = { ...(inside.light as { o: object }).o, places: async () => [], git: networked };
  const answers = new Map<string, (a: Answer) => void>();
  inside.send = (m: { id?: string; ok?: boolean; text?: string; error?: string }) => {
    const to = m.id && answers.get(m.id);
    if (to) to({ ok: m.ok === true, text: m.error ?? m.text ?? '' });
    return true;
  };
  let n = 0;
  const ask = (sweep: Ask = {}, more: object = {}) =>
    new Promise<Answer>((done) => {
      const id = `ask${++n}`;
      answers.set(id, done);
      p.i.onMessage({ type: 'sandbox', id, op: 'delete', sandbox: 'agent1', over: true, ...(sweep ? { sweep: { workers: [A], left: [], ...sweep } } : {}), ...more });
    });
  return { ...p, p, dir, inside, ask, list: () => fs.readdirSync(at).filter((x) => !x.startsWith('.ff-')) };
}
const waits = (a: Answer, why: RegExp) => {
  assert.equal(a.ok, false, a.text);
  assert.match(a.text, why);
  assert.ok(a.text.endsWith(SWEEP_WAITS), a.text);
};
const look = (f: Folder) => f.inside.filesLook as Record<string, unknown>;
/** `then` runs in the look number `n` at the programs of the folder: 1 before the checks, 2 right before the rename, 3 after it. */
function atLook(f: Folder, n: number, then: () => void) {
  let looks = 0;
  const real = look(f).inUse as (...a: unknown[]) => Promise<string | undefined>;
  look(f).inUse = async (...a: unknown[]) => {
    if (++looks === n) then();
    return real.apply(look(f), a);
  };
}

test('w11705: a finished worker\'s light folder waits 30 minutes from its close, however old it is, then goes', async (t) => {
  const f = light(t);
  waits(await f.ask(), /its worker closed less than 30 min|less than 30 min/);
  f.pass(29);
  waits(await f.ask(), /30 min/);
  f.pass(2);
  const a = await f.ask();
  assert.ok(a.ok, a.text);
  assert.deepEqual(f.list(), []);
});

test('w11705: the wait starts again once its worker ran in between, and a folder written lately waits too', async (t) => {
  const f = light(t);
  await f.ask();
  f.pass(40);
  (f.inside.dropClosed as (id: string) => void)(A);
  waits(await f.ask(), /30 min/);
  f.pass(40);
  fs.writeFileSync(path.join(f.dir, 'late.txt'), 'x');
  waits(await f.ask(), /written lately/);
  assert.ok(there(f.dir));
});

test('w11705: list-only keeps it, and it goes at the next question once the switch is on', async (t) => {
  const f = light(t);
  await f.ask();
  f.pass(40);
  f.i.cleanupSettings = { ...f.i.cleanupSettings, staleOutput: { ...f.i.cleanupSettings.staleOutput, mode: 'dry-run' } };
  waits(await f.ask(), /machines\.cleanup\.staleOutput/);
  assert.ok(there(f.dir));
  f.i.cleanupSettings = { ...f.i.cleanupSettings, staleOutput: { ...f.i.cleanupSettings.staleOutput, mode: 'on' } };
  assert.ok((await f.ask()).ok);
  assert.ok(!there(f.dir));
});

test('w11705: a file git ignores keeps the folder of a worker that never said DONE, with a mark a worker can clear; that state then goes', async (t) => {
  const f = light(t);
  const w = repo(f.p, f.dir);
  fs.mkdirSync(path.join(w, 'secret'));
  fs.writeFileSync(path.join(w, 'secret', 'key'), 'x');
  age(f.dir);
  await f.ask();
  f.pass(40);
  const a = await f.ask();
  assert.equal(a.ok, false);
  assert.match(a.text, /secret/);
  assert.ok(!a.text.includes(SWEEP_WAITS), 'it needs somebody, not time');
  const { state } = splitFolderState(a.text);
  assert.ok(state?.mark, a.text);
  assert.ok(there(path.join(w, 'secret', 'key')));
  // Its request found it is not needed.
  const b = await f.ask({}, { saved: state.mark });
  assert.ok(b.ok, b.text);
  assert.ok(!there(f.dir));
});

test('w11705: with folderSaves off, a file saved in a build folder or a loose one keeps the folder, whether its worker said DONE or not', async (t) => {
  const f = light(t);
  const w = repo(f.p, f.dir);
  const loose = path.join(f.dir, 'notes.md');
  fs.appendFileSync(path.join(w, '.git', 'info', 'exclude'), 'target/\n');
  fs.mkdirSync(path.join(w, 'target', 'debug'), { recursive: true });
  fs.writeFileSync(path.join(w, 'target', 'debug', 'x.o'), 'x');
  fs.writeFileSync(path.join(w, 'target', 'bench.csv'), 'x');
  age(f.dir);
  const off = { over: undefined };
  await f.ask({}, off);
  f.pass(40);
  const a = await f.ask({}, off);
  assert.match(a.text, /holds what a new clone would lack .*bench\.csv/);
  assert.equal(splitFolderState(a.text).state, undefined, 'no request is filed, so no mark');
  f.inside.saidDone = new Set([A]);
  assert.match((await f.ask({}, off)).text, /bench\.csv/);
  fs.rmSync(path.join(w, 'target', 'bench.csv'));
  fs.writeFileSync(loose, 'x');
  age(f.dir);
  assert.match((await f.ask({}, off)).text, /notes\.md/);
  f.inside.saidDone = new Set();
  assert.match((await f.ask({}, off)).text, /notes\.md/);
  fs.rmSync(loose);
  age(f.dir);
  const b = await f.ask({}, off);
  assert.ok(b.ok, b.text);
});

test('w11705: a loose log keeps the folder of a worker that never said DONE, and goes with it after a DONE', async (t) => {
  const f = light(t);
  fs.writeFileSync(path.join(f.dir, 'run.log'), 'x');
  age(f.dir);
  await f.ask();
  f.pass(40);
  const a = await f.ask();
  assert.equal(a.ok, false);
  assert.match(a.text, /run\.log/);
  f.inside.saidDone = new Set([A]);
  const b = await f.ask();
  assert.ok(b.ok, b.text);
});

test('w11705: a folder whose last write cannot be read is unchecked, not "not yet": time does not help it', async (t) => {
  const f = light(t);
  await f.ask();
  f.pass(40);
  look(f).programIn = async () => Promise.reject(new Error('EACCES'));
  const a = await f.ask();
  assert.match(a.text, /cannot be told \(EACCES\)/);
  assert.ok(a.text.endsWith(UNCHECKED), a.text);
});

test('w11705: one that could not be put back keeps its number until a later pass puts it back, or its copy is gone', async (t) => {
  const f = light(t);
  await f.ask();
  f.pass(40);
  const l = f.inside.light as LightFolders;
  const inside = l as unknown as { putBack: (p: string, look: string) => Promise<string | undefined> };
  const real = inside.putBack;
  const status = () => l.list().map((x) => [x.id, x.status]);
  const fail = async () => {
    inside.putBack = async () => undefined;
    atLook(f, 3, () => void (look(f).programIn = async () => 'process 7 runs in it'));
    waits(await f.ask(), /could not be put back yet/);
    inside.putBack = real;
    delete look(f).programIn;
    delete look(f).inUse;
    assert.match(f.list().join(), /^\.trash-agent1-\d+\.look$/);
    assert.deepEqual(status(), [['agent1', 'deleting']]);
  };
  await fail();
  assert.deepEqual(await l.restoreLooked(), [f.dir]);
  assert.deepEqual(f.list(), ['agent1']);
  assert.notEqual(status()[0]?.[1], 'deleting');
  await fail();
  fs.rmSync(path.join(path.dirname(f.dir), f.list()[0]!), { recursive: true });
  await l.restoreLooked();
  assert.deepEqual(status(), []);
});

test('w11705: what cannot be read is said as unchecked, never as "not yet"', async (t) => {
  const f = light(t);
  await f.ask();
  f.pass(40);
  const real = f.inside.lightSweepChecks as (...a: unknown[]) => Promise<object>;
  f.inside.lightSweepChecks = async (...a: unknown[]) => ({ ...(await real.apply(f.i, a)), files: async () => ({ unread: 'no answer' }) });
  const a = await f.ask();
  assert.ok(a.text.endsWith(UNCHECKED), a.text);
  assert.ok(there(f.dir));
});

for (const [when, n] of [['right before its rename', 2], ['under its new name', 3]] as const) {
  const CASES: [string, RegExp, (f: Folder) => void][] = [
    ['a program that runs in it', /process|program|7/, (f) => void (look(f).programIn = async () => 'process 7 runs in it')],
    ['a file written meanwhile', /written|changed/, (f) => fs.writeFileSync(path.join(path.dirname(f.dir), f.list()[0]!, 'late'), 'x')],
    ['its worker, live again', /it runs|not done with it/, (f) => void (f.inside.sessionLive = (id: string) => id === A)],
    ['a message to its worker on its way', /started again/, (f) => void f.i.mayReturn!.add(A)],
    ['a worker starting in it', /starting in it/, (f) => (f.inside.startingIn as Map<string, number>).set('agent1', Date.now() + MIN)],
    ['the lost link to the portal', /not connected/, (f) => void (f.i.ws = undefined)],
  ];
  for (const [what, why, make] of CASES) {
    test(`w11705: ${what}, seen ${when}, keeps the folder as it was`, async (t) => {
      const f = light(t);
      const w = what.startsWith('a program') ? repo(f.p, f.dir) : undefined; // a clone is slow to make: once is enough to see it whole
      age(f.dir);
      await f.ask();
      f.pass(40);
      const moved: string[] = [];
      atLook(f, n, () => (moved.push(...f.list()), make(f)));
      waits(await f.ask(), why);
      assert.equal(moved.length, 1, 'it was asked at that moment');
      assert.match(moved[0]!, n === 2 ? /^agent1$/ : /^\.trash-agent1-\d+\.look$/);
      assert.deepEqual(f.list(), ['agent1']);
      if (w) assert.equal(fs.readFileSync(path.join(w, 'f'), 'utf8'), '3');
    });
  }
  test(`w11705: the other portal's daemon takes up its worker ${when === 'under its new name' ? 'after' : 'before'} the rename: it stays`, async (t) => {
    const f = light(t);
    const q = peer(f.p);
    // The hub cleans the shared root; the folder is this portal's, noted for A alone.
    await f.ask({ workers: [C] });
    f.pass(40);
    let seen = false;
    atLook(f, n, () => ((seen = true), q.write({ live: [C] })));
    const a = await f.ask({ workers: [C] });
    assert.equal(a.ok, false);
    assert.ok(seen, a.text);
    waits(a, /other daemon/);
    assert.deepEqual(f.list(), ['agent1']);
  });
}

test('w11705: requests that are all with other workers now do not hold it; an open one of its own, a check-in or a queued message does', async (t) => {
  const f = light(t);
  f.i.owners = { [A]: { requests: [{ with: false }] } };
  f.i.resumable = new Set([A]);
  await f.ask();
  f.pass(40);
  f.i.owners = { [A]: { requests: [{ with: false }, { with: true }] } };
  waits(await f.ask(), /request that is not closed/);
  f.i.owners = {};
  waits(await f.ask(), /still waits for it/);
  f.i.resumable = new Set();
  f.i.wakes.set(A, Date.now() + MIN);
  waits(await f.ask(), /check-in/);
  f.i.wakes.delete(A);
  f.i.owners = { [A]: { requests: [{ with: false }] } };
  f.pass(40);
  assert.ok((await f.ask()).ok);
});

test('w11705: with lightSweepLeft, a worker that left it holds it only while it runs or for 30 minutes; the same worker not named as left holds it', async (t) => {
  const f = light(t);
  f.i.owners = { [A]: { requests: [{ with: true }] } };
  f.i.wakes.set(A, Date.now() + 600 * MIN);
  await f.ask({ left: [A] });
  f.pass(40);
  waits(await f.ask(), /request that is not closed/);
  waits(await f.ask({ left: [A] }), /30 min/); // it held the folder a moment ago
  f.pass(40);
  assert.ok((await f.ask({ left: [A] })).ok);
});

test('w11705: a delete a person or the folder limit asks for does not go by the sweep\'s rules', async (t) => {
  const f = light(t);
  const a = await f.ask(null);
  assert.ok(a.ok, a.text);
  assert.ok(!there(f.dir));
});

test('w11705: a look cut short leaves the folder whole under another name: it is put back at the next start or pass, never deleted, and its number is not given away before', async (t) => {
  const f = light(t);
  const at = path.dirname(f.dir);
  const look = path.join(at, '.trash-agent1-5.look');
  fs.writeFileSync(path.join(f.dir, 'mine'), 'x');
  fs.renameSync(f.dir, look);
  const l = new LightFolders({ root: () => path.dirname(at) });
  await l.emptyTrash();
  assert.ok(there(path.join(look, 'mine')), 'the trash pass leaves it');
  assert.deepEqual(await l.restoreLooked(), [f.dir]);
  assert.ok(there(path.join(f.dir, 'mine')));
  assert.deepEqual(f.list(), ['agent1']);
});

/** A bare clone with a linked worktree in `f`'s folder, all of it on its remote. */
function bareIn(f: Folder): string {
  fs.renameSync(repo(f.p, f.dir), path.join(path.dirname(f.p.temp), 'not-in-it'));
  const bare = path.join(f.dir, 'r.git');
  g(f.dir, 'clone', '-q', '--bare', `file://${path.join(path.dirname(f.p.temp), 'origin.git')}`, bare);
  g(bare, 'worktree', 'add', '-q', '--detach', path.join(f.dir, 'w1'), 'main');
  age(f.dir);
  return path.join(f.dir, 'w1');
}
const outputMode = (f: Folder, mode: 'on' | 'dry-run') => void (f.i.cleanupSettings = { ...f.i.cleanupSettings, staleOutput: { ...f.i.cleanupSettings.staleOutput, mode } });
const WOULD = /Warn-only \(w11491\): would delete it: /;

test('w11526: list-only says once in 6 h what the look at where its repositories are comes to, and "on" deletes nothing there, not for the folder limit either', async (t) => {
  const f = light(t);
  bareIn(f);
  await f.ask();
  f.pass(40);
  outputMode(f, 'dry-run');
  const l = f.inside.light as LightFolders;
  const real = l.placedVerdict.bind(l);
  let looks = 0;
  l.placedVerdict = (...a) => (looks++, real(...a));
  for (const placed of ['on', 'warn', undefined, 'on']) {
    const a = await f.ask({}, { placed });
    waits(a, /machines\.cleanup\.staleOutput/);
    assert.match(a.text, WOULD);
  }
  assert.equal(looks, 1);
  const off = await f.ask({}, { placed: 'off' });
  waits(off, /machines\.cleanup\.staleOutput/);
  assert.doesNotMatch(off.text, /w11491/);
  assert.match((await f.ask(null, { over: undefined, retire: true, placed: 'on' })).text, WOULD, 'the folder limit');
  assert.ok(there(f.dir));
});

test('w11526: the sweep deletes such a folder with "on" alone, and a person\'s plain delete does not', async (t) => {
  const f = light(t);
  bareIn(f);
  await f.ask();
  f.pass(40);
  for (const placed of ['warn', undefined, 'nonsense']) assert.match((await f.ask({}, { placed })).text, WOULD);
  assert.equal((await f.ask(null, { over: undefined, placed: 'on' })).ok, false, 'a plain delete somebody asks for');
  assert.ok(there(f.dir));
  const a = await f.ask({}, { placed: 'on' });
  assert.ok(a.ok, a.text);
  assert.match(a.text, /w11526/);
  assert.ok(!there(f.dir));
});

test('w11526: with "on", a file git ignores in a worktree keeps the folder', async (t) => {
  const f = light(t);
  const w = bareIn(f);
  fs.mkdirSync(path.join(w, 'secret'));
  fs.writeFileSync(path.join(w, 'secret', 'key'), 'x');
  age(f.dir);
  await f.ask();
  f.pass(40);
  const a = await f.ask({}, { placed: 'on' });
  assert.equal(a.ok, false);
  assert.match(a.text, /secret/);
  assert.ok(there(path.join(w, 'secret', 'key')));
});

/** w11567 step 4: a light project's daemon in the main program (insideProject.ts), as ChildDaemons starts and ends it. */
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { tmpDir } from '../server/testTmp.ts';
import { until } from '../server/testMachine.ts';
import type { FromDaemon } from '../server/machineProtocol.ts';
import { CHILDREN, ChildDaemons, childFiles, childRootOf, type ChildDaemonsDeps, type ChildProc } from './childDaemons.ts';
import { withRootDefaults, type DaemonConfig } from './daemon.ts';
import { InsideStarts, insideProc, type StartInside } from './insideProject.ts';

interface Inside {
  config: string;
  env: NodeJS.ProcessEnv;
  end(code: number): void;
  stops: number;
}

/** A main daemon's children, with every start in this program and every process recorded. `stop`: what a daemon inside does when asked to end. */
function kids(t: TestContext, o: { program?: Partial<DaemonConfig>; stop?: () => Promise<void>; start?: () => Promise<undefined>; version?: string; root?: string } = {}) {
  const was = { ...CHILDREN };
  Object.assign(CHILDREN, { BACKOFF_MS: 20, STOP_KILL_MS: 300 });
  t.after(() => Object.assign(CHILDREN, was));
  const root = o.root ?? path.join(tmpDir('w11567-kids-', t), 'ffw');
  fs.mkdirSync(root, { recursive: true });
  const inside: Inside[] = [];
  const spawned: string[] = [];
  const restarts: string[] = [];
  const sent: FromDaemon[] = [];
  const logged: string[] = [];
  const start: StartInside = async (config, env, end) => {
    const rec = { config, env, end, stops: 0 };
    inside.push(rec);
    if (o.start) return o.start();
    return { stop: async () => (rec.stops++, o.stop?.()) };
  };
  const deps: ChildDaemonsDeps = {
    cfg: withRootDefaults({ portalUrl: 'https://hub.example', id: 'mx', token: '', root, repoPath: path.join(root, 'repo'), workerFence: 'seatbelt', childProgram: 'main', ...o.program } as DaemonConfig),
    appDir: path.join(root, 'daemon'),
    script: '/x/machine/daemon.ts',
    nodeArgs: [],
    version: o.version ?? 'v1',
    holds: () => ({ total: 4, parentUsed: 0 }),
    send: (m) => void sent.push(m),
    log: (l) => void logged.push(l),
    env: { PATH: '/bin', TMPDIR: path.join(root, 'tmp'), FF_APP_DIR: path.join(root, 'daemon') },
    lockSecrets: async (dir) => void fs.mkdirSync(dir, { recursive: true }),
    spawn: (_cmd, args) => {
      spawned.push(args.at(-1)!);
      const ev = new EventEmitter();
      return { pid: 4242, stdin: { end: () => setImmediate(() => ev.emit('exit', 0, null)) }, kill: () => ev.emit('exit', 1, null), once: ev.once.bind(ev) } as unknown as ChildProc;
    },
    inside: { start, restartMain: (why) => void restarts.push(why) },
  };
  const k = new ChildDaemons(deps);
  t.after(() => k.stopAll());
  const config = childFiles(childRootOf(root, 'wingman')).config;
  const counted = () => (JSON.parse(fs.readFileSync(path.join(root, 'daemon', 'inside-starts.json'), 'utf8')) as Record<string, { starts: number }>).wingman?.starts;
  return { k, root, config, inside, spawned, restarts, sent, logged, counted };
}

test('childProgram "main": a light project is started in this program, with its own environment; asked to end, it is shut down first', async (t) => {
  let ended = false;
  const s = kids(t, { stop: () => new Promise((r) => setTimeout(() => ((ended = true), r()), 60)) });
  await s.k.assign('wingman', 2, 1, 'tok-1');
  assert.deepEqual([s.inside.map((i) => i.config), s.spawned], [[s.config], []]);
  assert.deepEqual(s.inside[0].env, { PATH: '/bin', TMPDIR: childFiles(childRootOf(s.root, 'wingman')).tmp });
  assert.equal(s.counted(), 1);
  assert.equal(s.k.occupancy()[0].running, true);
  assert.ok(s.logged.some((l) => /started project wingman's daemon \(in this program\)/.test(l)));

  await s.k.stopAll();
  await s.k.insideEnded();
  assert.deepEqual([ended, s.inside[0].stops], [true, 1]);
  assert.equal(s.counted(), undefined, 'ended on purpose: a start that lasted');
  assert.deepEqual(s.restarts, []);
});

test('one that ended by itself never runs twice in one program: the main daemon is asked to start itself again', async (t) => {
  const s = kids(t);
  await s.k.assign('wingman', 2, 1, 'tok-1');
  s.inside[0].end(1);
  await until('the restart', () => s.restarts.length > 0);
  assert.match(s.restarts[0], /wingman's daemon ran in this program/);
  assert.deepEqual([s.inside.length, s.spawned.length, s.counted()], [1, 0, 1], 'the start that did not last stays counted');
});

test('a new credential restarts it, so the main daemon; that start counts as one that lasted', async (t) => {
  const s = kids(t);
  await s.k.assign('wingman', 2, 1, 'tok-1');
  await s.k.assign('wingman', 2, 1, 'tok-2');
  await until('the restart', () => s.restarts.length > 0);
  assert.deepEqual([s.inside[0].stops, s.inside.length, s.counted()], [1, 1, undefined]);
});

test('after two starts that did not last it gets a process of its own, told to the portal, until the next release', async (t) => {
  const first = kids(t);
  await first.k.assign('wingman', 2, 1, 'tok-1');
  // As if the whole program went down with it, twice: nothing was cleared.
  const count = new InsideStarts(path.join(first.root, 'daemon'), 'v1');
  assert.equal(count.begin('wingman'), true);
  assert.equal(count.begin('wingman'), false);

  const third = kids(t, { root: first.root });
  await third.k.start();
  await until('its own process', () => third.spawned.length > 0);
  assert.deepEqual([third.inside.length, third.spawned], [0, [third.config]]);
  assert.match((third.sent.find((m) => m.type === 'sandbox_event') as { text?: string } | undefined)?.text ?? '', /wingman's daemon gets a process of its own on mx/);

  const next = kids(t, { root: first.root, version: 'v2' });
  await next.k.start();
  await until('inside again', () => next.inside.length > 0);
  assert.deepEqual([next.spawned, next.counted()], [[], 1]);
});

test('one that cannot start says why, and one that does not end when asked restarts the main daemon', async (t) => {
  const bad = kids(t, { start: () => Promise.reject(new Error('no such file: daemon.json')) });
  await bad.k.assign('wingman', 2, 1, 'tok-1');
  await until('the restart', () => bad.restarts.length > 0);
  assert.ok(bad.logged.some((l) => /did not start in this program: Error: no such file/.test(l)));

  const stuck = kids(t, { stop: () => new Promise(() => undefined) });
  await stuck.k.assign('wingman', 2, 1, 'tok-1');
  await stuck.k.unassign('wingman');
  await until('the restart', () => stuck.restarts.length > 0);
  assert.match(stuck.restarts[0], /did not stop when asked/);
});

test('without the switch, or with "own" for the project, it has a process of its own; the project\'s own setting goes first', async (t) => {
  for (const [program, inside] of [
    [{ childProgram: undefined }, 0],
    [{ childProgram: 'own' }, 0],
    [{ childProgram: 'main', childRuleModes: { wingman: { childProgram: 'own' } } }, 0],
    [{ childProgram: undefined, childRuleModes: { wingman: { childProgram: 'main' } } }, 1],
  ] as [Partial<DaemonConfig>, number][]) {
    const s = kids(t, { program });
    await s.k.assign('wingman', 2, 1, 'tok-1');
    assert.deepEqual([s.inside.length, s.spawned.length], [inside, 1 - inside], JSON.stringify(program));
    // The project's daemon reads nothing of it.
    assert.doesNotMatch(fs.readFileSync(s.config, 'utf8'), /childProgram/);
  }
});

test('its end is told in the main daemon\'s work, not the project\'s', async () => {
  const work = new AsyncLocalStorage<string>();
  let end: (code: number) => void = () => undefined;
  const proc = work.run('main', () =>
    insideProc((_c, _e, e) => work.run('project', async () => ((end = e), { stop: async () => undefined })), 'c', {}, { failed: () => undefined, stuck: () => undefined }),
  );
  const seen = new Promise((r) => proc.once('exit', (code) => r([code, work.getStore()])));
  work.run('project', () => end(3));
  assert.deepEqual(await seen, [3, 'main']);
});

test('starts that cannot be counted are not made in this program', (t) => {
  const dir = tmpDir('w11567-count-', t);
  fs.writeFileSync(path.join(dir, 'inside-starts.json'), '{');
  assert.equal(new InsideStarts(dir, 'v1').begin('wingman'), false);
});

test('w11567 step 5: full-profile projects (own-root and shared-root) start in this program when childProgram is "main"', async (t) => {
  const ownRoot = kids(t, { program: { childProgram: 'main' } });
  await ownRoot.k.assign('lens-scout', 2, 1, 'tok-lens', 'full');
  assert.deepEqual([ownRoot.inside.map((i) => i.config), ownRoot.spawned], [[childFiles(childRootOf(ownRoot.root, 'lens-scout')).config], []]);

  const shared = kids(t, { program: { childProgram: undefined, childRuleModes: { 'final-factory': { childProgram: 'main' } } } });
  await shared.k.assign('final-factory', 2, 1, 'tok-ff', 'full');
  assert.deepEqual([shared.inside.map((i) => i.config), shared.spawned], [[childFiles(childRootOf(shared.root, 'final-factory', process.platform, { allowFinalFactory: true })).config], []]);

  const heldBack = kids(t, { program: { childProgram: 'main', childRuleModes: { 'final-factory': { childProgram: 'own' } } } });
  await heldBack.k.assign('final-factory', 2, 1, 'tok-ff', 'full');
  assert.deepEqual([heldBack.inside.length, heldBack.spawned.length], [0, 1]);
});

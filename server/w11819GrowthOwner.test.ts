/**
 * w11819: two real daemons on one install folder, the main one and a project's, and real programs of a worker of each: the main daemon
 * never ends the project's worker's build; the project's daemon ends that one alone.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tmpDir } from './testTmp.ts';
import { until } from './testMachine.ts';
import { Daemon } from '../machine/daemon.ts';
import type { GrowthOrder } from '../machine/slotGrowthHand.ts';

const HUB = '04aee803';
const THEIRS = 'e3fcc507';

interface Inner {
  cfg: { slotGrowthHandMode?: string };
  children?: unknown;
  slotGrowthStop: { tick(): Promise<string | undefined>; d: { capBytes(): number } };
  makeSlotGrowthStop(): Inner['slotGrowthStop'];
  growthTaker?: { take(o: GrowthOrder): Promise<number[]> };
  growthOrderFor(project: string): { growth?: GrowthOrder };
  sandboxFree: () => Promise<number>;
  procs(): Promise<unknown>;
  freshProcs?: unknown;
  out(m: unknown): void;
  send(m: unknown): void;
  welcomed: boolean;
  portalSessions: Set<string>;
}

function daemon(t: TestContext, root: string, name: string, session: string, more: object) {
  const app = path.join(root, name);
  fs.mkdirSync(app, { recursive: true });
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11819-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude', ...more } as never, undefined, undefined, undefined, undefined, true as never);
  t.after(() => d.shutdown());
  const i = d as unknown as Inner;
  i.sandboxFree = async () => 5 * 1024 ** 3;
  i.freshProcs = undefined;
  i.out = i.send = () => undefined;
  i.portalSessions = new Set([session]);
  i.welcomed = true;
  return i;
}

/** A program that only waits, started as a worker's. */
async function sleeper(t: TestContext, root: string, session: string) {
  const c = spawn(process.execPath, ['-e', 'console.log(1); setTimeout(() => {}, 120_000)'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, FF_SESSION_ID: session, FF_WORKER_ROOT: root } });
  t.after(() => c.kill('SIGKILL'));
  await new Promise((r) => c.stdout.once('data', r));
  return { pid: c.pid!, alive: () => c.exitCode === null && c.signalCode === null };
}

test('w11819: each daemon ends its own worker\'s runaway build and no other, in warn neither ends the other\'s', async (t) => {
  const root = fs.realpathSync.native(tmpDir('ff-growth-', t));
  const slots = path.join(root, 'ffu-sandboxes');
  const cargo: Record<string, Awaited<ReturnType<typeof sleeper>>> = {};
  const procs: { pid: number; ppid: number; cmd: string }[] = [];
  for (const [id, session, kb] of [['slot1', THEIRS, 64], ['slot2', HUB, 32]] as const) {
    const deps = path.join(slots, id, 'target', 'debug', 'deps');
    fs.mkdirSync(deps, { recursive: true });
    fs.writeFileSync(path.join(deps, 'x.rlib'), Buffer.alloc(kb * 1024));
    cargo[id] = await sleeper(t, root, session);
    const rustc = await sleeper(t, root, session);
    procs.push({ pid: cargo[id].pid, ppid: 1, cmd: 'cargo build' }, { pid: rustc.pid, ppid: cargo[id].pid, cmd: `rustc --out-dir ${deps}` });
  }
  const main = daemon(t, root, 'daemon', HUB, {});
  const theirs = daemon(t, root, 'daemon-ff', THEIRS, { sharedRoot: true, project: 'ff', parentAdmission: path.join(root, 'none.json'), slotGrowthStopMode: 'off', slotGrowthHandMode: 'off' });
  main.procs = theirs.procs = async () => procs;
  assert.equal(main.growthTaker, undefined, 'the main daemon follows no order');
  const own = main.children;
  t.after(() => void (main.children = own));
  main.children = { growthProjects: () => [{ project: 'ff', runs: true }] };

  const restart = () => {
    main.slotGrowthStop = main.makeSlotGrowthStop();
    main.slotGrowthStop.d.capBytes = () => 16 * 1024;
  };
  restart();
  assert.equal(await main.slotGrowthStop.tick(), 'slot2', 'warn (the default): theirs is named, and its own ended');
  await until(() => !cargo.slot2!.alive(), 'its own build ended');
  const warned = main.growthOrderFor('ff').growth!;
  assert.deepEqual([warned.mode, warned.slot, warned.builds.map((b) => b.pid)], ['warn', 'slot1', [cargo.slot1!.pid]]);
  assert.deepEqual(await theirs.growthTaker!.take(warned), [cargo.slot1!.pid]);
  assert.ok(cargo.slot1!.alive());

  main.cfg.slotGrowthHandMode = 'on';
  restart();
  assert.equal(await main.slotGrowthStop.tick(), 'slot1');
  assert.ok(cargo.slot1!.alive(), 'the main daemon ends nothing of theirs');
  const order = main.growthOrderFor('ff').growth!;
  const stranger = daemon(t, root, 'daemon-other', 'a04b9811', { sharedRoot: true, project: 'other', parentAdmission: path.join(root, 'none.json') });
  stranger.procs = theirs.procs;
  assert.deepEqual(await stranger.growthTaker!.take(order), [], 'nor does a third project');
  assert.ok(cargo.slot1!.alive());
  assert.deepEqual(await theirs.growthTaker!.take(order), [cargo.slot1!.pid]);
  await until(() => !cargo.slot1!.alive(), 'the project\'s build ended');
});

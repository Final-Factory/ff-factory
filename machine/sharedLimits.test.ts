// w11584: a computer whose game sandboxes were handed to a project runs two daemons on one worker root, each with its own
// queue of Unity starts. The limits that are one per computer must count both daemons' starts.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon, withRootDefaults, type DaemonConfig, type Probes } from './daemon.ts';
import { fullChildConfig } from './childDaemons.ts';
import { childFenceFile } from './childFence.ts';
import { RUNNER_RIG } from './ciRunnerOwner.ts';
import type { QuietBuild, QuietHolder } from './benchQuiet.ts';
import { readSlotPriorities, reqFile, type Assessment } from './unitySlots.ts';
import { SHARED_ROOT, sharedRootFactsFile } from './sharedRoot.ts';
import { readWorkBars } from './benchLock.ts';
import { closedRefusalFor } from './benchTurn.ts';
import { buildGateDir } from './buildGate.ts';
import { readClaims, UnityMemory } from './memClaims.ts';
import { sharedBench, type BenchWord } from './sharedBench.ts';
import { unityProcesses } from './unitySlots.ts';
import type { Proc } from './unity.ts';
import { tmpDir } from '../server/testTmp.ts';
import { ALLOWED_UNDER_NO_PLAYERS, OPENED_PLAYERS, STARTED_PLAYERS, readScript } from '../server/noPlayersTestKit.ts';
import { checkWorkBarsLaunch } from '../server/workBarsGuard.ts';
import type { ShellBars } from '../shared/workSettings.ts';
import type { ToDaemon } from '../server/machineProtocol.ts';

SHARED_ROOT.READ_MS = 0;
process.env.FF_UNITY_SLOTS = tmpDir('w11584-slots-');

const PROBES = { stats: async () => ({}), usage: async () => undefined } as unknown as Probes;
const MIN = 60_000;

/** What the tests reach of a daemon, named once. */
interface Side {
  cfg: DaemonConfig;
  slots: { dir: string; d: Record<string, unknown>; tick(): Promise<Assessment>; startRefusal(holder: string): Promise<string | undefined> };
  benchQuiet: { d: { holder(): QuietHolder | undefined } };
  loadGate: { stop(): void };
  children?: { children: Map<string, unknown> };
  slotTick(): Promise<void>;
  lastSlotTick: number;
  writeSharedRootFacts(): void;
  writePriorities(): Promise<void>;
  written(): Promise<void>;
  onMessage(m: ToDaemon): unknown;
  peerDaemons(): { pids: number[]; main?: number };
  pool: { list(): unknown[] };
  benchTurn: { d: { writeClosed(marks: Record<string, string>): void } };
}

function computer(t: TestContext) {
  const root = path.join(fs.realpathSync(tmpDir('w11584-', t)), 'ffw');
  const appDir = path.join(root, 'daemon');
  const childDir = path.join(path.dirname(root), 'ff-final-factory');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'root.json'), '{}');
  RUNNER_RIG.runners = async () => [];
  t.after(() => delete RUNNER_RIG.runners);
  const parentCfg = withRootDefaults({ portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 't', root, appDir, repoPath: path.join(root, 'repo'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, leftovers: false } as unknown as DaemonConfig);
  const childCfg = withRootDefaults({ ...fullChildConfig(parentCfg, 'final-factory', 2, childDir), token: 't', claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null } as DaemonConfig);
  fs.mkdirSync(childCfg.appDir!, { recursive: true });
  fs.writeFileSync(childFenceFile(childCfg.appDir!), JSON.stringify({ secrets: [], codeAppDir: appDir }));

  const mem = { availGB: 40, totalGB: 64 };
  const procs: Proc[] = [];
  const start = (cfg: DaemonConfig): Side => {
    const d = new Daemon(cfg, () => assert.fail('no agent starts here'), PROBES) as unknown as Side;
    t.after(async () => {
      d.loadGate.stop();
      await d.written();
    });
    Object.assign(d.slots.d, { procs: async () => procs, limit: () => 2, memSnapshot: () => mem, ciJobs: () => 0, ciParked: () => 0, ramPct: () => 30, editorMinFreeGB: () => undefined, settleMs: 0, onGrant: undefined, onNewerTwin: undefined });
    return d;
  };
  const main = start(parentCfg);
  main.children!.children.set('final-factory', { root: childDir, rec: { project: 'final-factory', cap: 2, reserve: 0, profile: 'full', assignedAt: new Date().toISOString(), handedOver: true } });
  const project = start(childCfg);
  return { root, mem, procs, main, project, mainFacts: sharedRootFactsFile(appDir), projectFacts: sharedRootFactsFile(childCfg.appDir!) };
}

function ask(d: Side, id: string, label: string, minutesAgo: number, session?: string): void {
  fs.mkdirSync(d.slots.dir, { recursive: true });
  fs.writeFileSync(reqFile(d.slots.dir, id), JSON.stringify({ id, holder: `sandbox:${label}`, count: 1, pid: process.pid, label, createdAt: new Date(Date.now() - minutesAgo * MIN).toISOString(), ...(session ? { session } : {}) }));
}

/** One look at the slots, as the daemon's timer takes it and says it. */
async function look(d: Side): Promise<void> {
  d.lastSlotTick = 0;
  await d.slotTick();
  d.writeSharedRootFacts();
}

/** A batch build of no sandbox, as this system lists it. */
function unity(): Proc {
  const exe = { win32: 'C:\\Unity\\Editor\\Unity.exe', darwin: '/Applications/Unity/Unity.app/Contents/MacOS/Unity' }[process.platform as string] ?? '/opt/unity/Editor/Unity';
  const p: Proc = { pid: 900_001, ppid: 1, name: process.platform === 'win32' ? 'Unity.exe' : 'Unity', cmd: `${exe} -batchmode -projectPath /elsewhere` } as Proc;
  assert.equal(unityProcesses([p], process.platform as 'linux').length, 1);
  return p;
}

const build = (session: string): QuietBuild => ({ session, compiling: true, heldGB: 0 }) as QuietBuild;

/** Who the main daemon makes wait of a build that began after its turn did. */
function heldNow(d: Side): string | undefined {
  d.benchQuiet.d.holder()?.hold?.([build('older')]);
  return d.benchQuiet.d.holder()?.hold?.([build('older'), build('newer')]).get('newer');
}

for (const [who, other] of [['project', 'main'], ['main', 'project']] as const)
  test(`a new build waits behind the ${who} daemon's Unity start that has waited over 10 min for memory (w11584)`, async (t) => {
    const pc = computer(t);
    pc.mem.availGB = 3;
    ask(pc[who], 'a1', 'slot1', 12);
    await look(pc[other]);
    await look(pc[who]);
    assert.match(heldNow(pc.main) ?? 'the build goes on', /slot1.* has waited 12 min for memory/);
  });

test('no build waits for a start of the project that has waited less, or that its daemon said too long ago (w11584)', async (t) => {
  const pc = computer(t);
  pc.mem.availGB = 3;
  ask(pc.project, 'a1', 'slot1', 5);
  await look(pc.project);
  assert.equal(heldNow(pc.main), undefined);
  ask(pc.project, 'a1', 'slot1', 12);
  await look(pc.project);
  const said = JSON.parse(fs.readFileSync(pc.projectFacts, 'utf8'));
  fs.writeFileSync(pc.projectFacts, JSON.stringify({ ...said, at: new Date(Date.now() - 5 * MIN).toISOString() }));
  assert.equal(heldNow(pc.main), undefined);
});

for (const [who, other] of [['project', 'main'], ['main', 'project']] as const)
  test(`the ${other} daemon counts a slot the ${who} one granted before its Unity shows (w11584)`, async (t) => {
    const pc = computer(t);
    pc.procs.push(unity());
    assert.equal(await pc[other].slots.startRefusal('sandbox:slot9'), undefined, 'one of two in use: it fits');
    ask(pc[who], 'a1', 'slot1', 0);
    await look(pc[who]);
    assert.match((await pc[other].slots.startRefusal('sandbox:slot9')) ?? 'a third Unity starts', /2 of 2/);
  });

test("the two daemons' priorities stand in the one file both write, and a computer setting of either holds (w11584)", async (t) => {
  const pc = computer(t);
  const mark = (priority: string, id: string) => ({ priority, requests: [id] });
  const portal = async (d: Side, sessions: Record<string, unknown>, workBars?: Record<string, string>) => {
    d.onMessage({ type: 'bench_priorities', sessions, singleWorker: true, ...(workBars ? { workBars } : {}) } as unknown as ToDaemon);
    await d.written();
    for (const x of [pc.main, pc.project]) await x.writePriorities();
  };
  await portal(pc.main, { m1: mark('high', 'w1') }, { noGpuWork: 'the main one says so' });
  await portal(pc.project, { p1: mark('urgent', 'w2') });
  const prio = readSlotPriorities(pc.root);
  assert.deepEqual([prio('m1'), prio('p1')], ['high', 'urgent']);
  assert.deepEqual(readWorkBars(pc.root), { noGpuWork: 'the main one says so' });
  const file = JSON.parse(fs.readFileSync(path.join(pc.root, 'daemon', 'bench.queue', 'priorities.json'), 'utf8'));
  assert.equal(file.single_worker, true);
  await portal(pc.main, { m1: mark('low', 'w1') });
  const after = readSlotPriorities(pc.root);
  assert.deepEqual([after('m1'), after('p1')], ['low', 'urgent']);
  assert.equal(readWorkBars(pc.root), undefined);
});

for (const who of ['main', 'project'] as const)
  test(`a no-players hold that only the ${who} portal sends stops a player started by hand by either daemon's worker (w11617)`, async (t) => {
    const pc = computer(t);
    const send = async (workBars?: ShellBars) => {
      for (const side of ['main', 'project'] as const) pc[side].onMessage({ type: 'bench_priorities', sessions: {}, singleWorker: true, ...(side === who && workBars ? { workBars } : {}) } as unknown as ToDaemon);
      for (const d of [pc.main, pc.project]) await d.written();
      for (const d of [pc.main, pc.project, pc.main]) await d.writePriorities();
    };
    // Each daemon hands its workers' guard its own root (server/launch.ts workerRoot).
    const roots = (['main', 'project'] as const).map((side) => pc[side].cfg.root);
    const judged = (root: string | undefined, cmd: string) => checkWorkBarsLaunch(cmd, { cwd: '/w', platform: 'darwin', readFile: readScript, workBars: () => readWorkBars(root) });
    await send({ noPlayers: 'it crashed' });
    for (const root of roots) {
      for (const cmd of [...STARTED_PLAYERS, ...OPENED_PLAYERS]) assert.match(judged(root, cmd) ?? `allowed: ${cmd}`, /noPlayers hold ON \(it crashed\)/);
      for (const cmd of ALLOWED_UNDER_NO_PLAYERS) assert.equal(judged(root, cmd), undefined, cmd);
    }
    await send();
    for (const root of roots) assert.equal(judged(root, STARTED_PLAYERS[0]!), undefined, 'lifted');
  });

test("a computer setting that only one portal sends stands, and two workers' daemons are not a single worker's (w11584)", () => {
  const word = (sent: BenchWord['sent']): BenchWord => ({ sessions: {}, placed: {}, sent });
  assert.deepEqual(sharedBench(word({ singleWorker: true }), word({ singleWorker: false })).sent, { singleWorker: false });
  assert.deepEqual(sharedBench(word({}), word({ workBars: { noGpuWork: 'project' } })).sent, { workBars: { noGpuWork: 'project' } });
  assert.deepEqual(sharedBench(word({ workBars: { noGpuWork: 'main' } }), word({ workBars: { noGpuWork: 'project' } })).sent, { workBars: { noGpuWork: 'main' } });
  assert.deepEqual(sharedBench(undefined, word({ singleWorker: true })).sent, { singleWorker: true });
});

test("the memory one Unity still grows into is claimed once by the two daemons, and a start each promises is the other's to see (w11584)", async (t) => {
  const root = tmpDir('w11584-mem-', t);
  let now = Date.now();
  const [MAIN, PROJECT] = [77, 88];
  const side = (pid: number, peers: () => { pids: number[]; main?: number }) =>
    new UnityMemory({ root, pid, stateFile: path.join(root, `seen-${pid}.json`), now: () => now, alive: () => true, memOf: async () => new Map(), peers });
  const main = side(MAIN, () => ({ pids: [PROJECT] }));
  const project = side(PROJECT, () => ({ pids: [MAIN], main: MAIN }));
  const none: Proc[] = [];
  for (const m of [main, project]) await m.look(none, []);
  now += MIN;
  const editor = [{ pid: 10, ppid: 1, name: 'Unity', cmd: '/opt/unity/Editor/Unity -projectPath /w/slot1' }] as Proc[];
  for (let i = 0; i < 2; i++)
    for (const m of [main, project]) {
      const l = await m.look(editor, unityProcesses(editor, 'linux'));
      assert.deepEqual([l.unityGB, l.buildsGB, l.ciClaimGB], [18, 0, 0]);
      await m.claim(l.unityGB);
    }
  const total = readClaims(root, { now, alive: () => true });
  assert.equal(total.ciGB + total.workersGB, 18, 'as the build gate adds the claims up');
  await project.claim(18 + 18);
  assert.equal((await main.others()).workersGB, 18, 'the start the project promises');
  await project.claim(18);
  await main.claim(18 + 18);
  assert.equal((await project.others()).workersGB, 18, 'the start the main one promises');
  assert.equal(fs.existsSync(path.join(buildGateDir(root), `claim-${MAIN}`)), true);
});

test('w11567 step 5: two daemons sharing one root and one process pid keep each other\'s Unity claims intact', async (t) => {
  const root = tmpDir('w11567-mem-same-pid-', t);
  let now = Date.now();
  const PID = 99;
  const main = new UnityMemory({ root, pid: PID, isMain: true, stateFile: path.join(root, 'seen-main.json'), now: () => now, alive: () => true, memOf: async () => new Map(), peers: () => ({ pids: [] }) });
  const project = new UnityMemory({ root, pid: PID, isMain: false, stateFile: path.join(root, 'seen-proj.json'), now: () => now, alive: () => true, memOf: async () => new Map(), peers: () => ({ pids: [] }) });
  t.after(() => {
    project.close();
    main.close();
  });
  const none: Proc[] = [];
  for (const m of [main, project]) await m.look(none, []);
  now += MIN;
  const editor = [{ pid: 10, ppid: 1, name: 'Unity', cmd: '/opt/unity/Editor/Unity -projectPath /w/slot1' }] as Proc[];
  for (let i = 0; i < 2; i++)
    for (const m of [main, project]) {
      const l = await m.look(editor, unityProcesses(editor, 'linux'));
      assert.deepEqual([l.unityGB, l.buildsGB, l.ciClaimGB], [18, 0, 0]);
      await m.claim(l.unityGB);
    }
  assert.equal(readClaims(root, { now, alive: () => true }).ciGB, 18, 'counted once in the shared claim-<pid> file');
  await project.claim(18 + 18);
  assert.equal(readClaims(root, { now, alive: () => true }).ciGB, 36);
  assert.equal((await main.others()).workersGB, 18, 'main sees project pending start');
  await main.claim(0);
  assert.equal(readClaims(root, { now, alive: () => true }).ciGB, 18, 'main writing 0 never deletes project claim');
  await project.claim(18);
  await main.claim(18 + 18);
  assert.equal((await project.others()).workersGB, 18, 'project sees main pending start');
  project.close();
  assert.equal((await main.others()).workersGB, 0, 'closed project claim is gone');
});

test("each daemon knows the other's process, and the project's which one is the main (w11584)", async (t) => {
  const pc = computer(t);
  for (const d of [pc.main, pc.project]) d.writeSharedRootFacts();
  // Both run in this process here: each file is given another live one.
  for (const f of [pc.mainFacts, pc.projectFacts]) fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), pid: process.ppid }));
  assert.deepEqual(pc.main.peerDaemons(), { pids: [process.ppid] });
  assert.deepEqual(pc.project.peerDaemons(), { pids: [process.ppid], main: process.ppid });
});

test("the main daemon's turn leaves the marks of the project's closed editors alone (w11584)", async (t) => {
  const pc = computer(t);
  pc.project.pool.list = () => [{ id: 'slot1', path: path.join(pc.root, 'sandboxes', 'slot1'), status: 'ready' }];
  await pc.project.benchTurn.d.writeClosed({ slot1: 'closed for a timed run' });
  pc.project.writeSharedRootFacts();
  await pc.main.benchTurn.d.writeClosed({});
  assert.equal(closedRefusalFor(pc.root, 'slot1'), 'closed for a timed run');
  await pc.project.benchTurn.d.writeClosed({});
  assert.equal(closedRefusalFor(pc.root, 'slot1'), undefined);
});

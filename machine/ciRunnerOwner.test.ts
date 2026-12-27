// w11583: a computer whose game sandboxes were handed to a project runs two daemons on one worker root. Both daemons' passes
// over one runner folder, as they run there: only the computer's own (the parent) may change it or the runner state files.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon, withRootDefaults, type DaemonConfig, type Probes } from './daemon.ts';
import { fullChildConfig } from './childDaemons.ts';
import { RUNNER_RIG, ownsCiRunners } from './ciRunnerOwner.ts';
import { RUNNER_CACHE_FILE } from './runnerCacheFile.ts';
import { readLoadGateFile } from './loadRunners.ts';
import { readRunnersFile, writeRunnersFile } from './benchRunners.ts';
import { takeSweepFile } from './ffuSlots.ts';
import { tmpDir } from '../server/testTmp.ts';
import { Admission, startAdmissionServer, type ChildReportReply } from './childAdmission.ts';
import { MainRunners, PASS_ON_EVERY_MS } from './mainRunners.ts';
import { CI_READING_OLD_MS } from '../shared/ciRunnerCounts.ts';
import type { FromDaemon, ToDaemon } from '../server/machineProtocol.ts';

process.env.FF_UNITY_SLOTS = tmpDir('w11583-slots-');

const PROBES = { stats: async () => ({}), usage: async () => undefined } as unknown as Probes;

/** The daemon's private passes over the CI runners, named once. */
interface Passes {
  runnerCache?: { tick(): Promise<unknown> };
  loadGate: { tick(): Promise<unknown>; stop(): void };
  benchRunners: { tick(): Promise<unknown> };
  benchQuiet: { tick(): Promise<unknown> };
  runnerPlace: { tick(): Promise<unknown> };
  runnerStart: { tick(): Promise<unknown> };
  hookRefresh: { tick(): Promise<unknown> };
  onMessage(m: ToDaemon): unknown;
}

/** What passes between the two daemons and a portal (w11634). */
interface Told {
  cfg: DaemonConfig;
  ws?: { readyState: number; send(s: string): void };
  loadGate: { hold(): unknown };
  ciRunnerScale?: { tick(): Promise<unknown> };
  children: { children: Map<string, unknown>; d: { reportReply(project: string): Omit<ChildReportReply, 'ok'> } };
  sendCiRunners(): Promise<void>;
  reportToParent(linked: boolean): void;
  onMessage(m: ToDaemon): unknown;
}

async function look(d: Passes): Promise<void> {
  // three looks: a pass may need more than one before it acts (benchRunners.ts, a holder that is gone)
  for (let i = 0; i < 3; i++) for (const p of [d.runnerCache, d.loadGate, d.benchRunners, d.benchQuiet, d.runnerPlace, d.runnerStart, d.hookRefresh]) await p?.tick();
}

/** The portal's hold on the runners, as it is sent at every connect; null is none. */
async function hold(d: Passes, why: string | null): Promise<void> {
  d.onMessage({ type: 'runner_hold', why });
  await new Promise((r) => setTimeout(r, 50));
}

function computer(t: TestContext) {
  const root = path.join(fs.realpathSync(tmpDir('w11583-', t)), 'ffw');
  const appDir = path.join(root, 'daemon');
  const runner = path.join(root, 'ffu-runners', 'ffu-pc-1');
  fs.mkdirSync(path.join(runner, '_work'), { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'root.json'), '{}');
  fs.writeFileSync(path.join(runner, '.runner'), JSON.stringify({ agentName: 'ffu-pc-1', gitHubUrl: 'https://github.com/Final-Factory/ffu', workFolder: '_work' }));

  RUNNER_RIG.runners = async () => [{ name: 'ffu-pc-1', root: runner }];
  // As on a computer: each daemon looks for sccache in its own folder, and only the parent's has it.
  RUNNER_RIG.pairs = (dir) => (dir === appDir ? [['FF_COMPILE_CACHE_GB', '20'], ['FF_SCCACHE', path.join(dir, 'sccache')]] : []);
  t.after(() => {
    delete RUNNER_RIG.runners;
    delete RUNNER_RIG.pairs;
  });

  const parentCfg = withRootDefaults({ portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 't', root, appDir, repoPath: path.join(root, 'repo'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, leftovers: false, cleanup: { everyMinutes: 0, softFreeGB: 0 } } as unknown as DaemonConfig);
  const childDir = path.join(path.dirname(root), 'ff-game');
  const childCfg = withRootDefaults({ ...fullChildConfig(parentCfg, 'game', 2, childDir), token: 't', claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null } as DaemonConfig);
  fs.mkdirSync(childCfg.appDir!, { recursive: true });
  const start = (cfg: DaemonConfig) => {
    const d = new Daemon(cfg, () => assert.fail('no agent starts here'), PROBES) as unknown as Passes;
    t.after(() => d.loadGate.stop());
    return d;
  };
  return { root, runner, cacheFile: path.join(runner, '_work', RUNNER_CACHE_FILE), parent: () => start(parentCfg), child: () => start(childCfg) };
}

/** Every file of the runner and of the runner state in the root, with what it holds and when it was written. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(root, p)] = `${fs.statSync(p).mtimeMs} ${fs.readFileSync(p, 'utf8')}`;
    }
  };
  walk(root);
  return out;
}

test("both daemons' passes over one runner folder: the project's daemon leaves the compile cache file the main one wrote (w11583)", async (t) => {
  const pc = computer(t);
  const parent = pc.parent();
  await look(parent);
  const wrote = fs.readFileSync(pc.cacheFile, 'utf8');
  assert.match(wrote, /^FF_SCCACHE=/m);

  const child = pc.child();
  await look(child);
  assert.ok(fs.existsSync(pc.cacheFile), "the project's daemon removed the runner's .ff-compile-cache.env");
  await look(parent);
  await look(child);
  assert.equal(fs.readFileSync(pc.cacheFile, 'utf8'), wrote);
});

test("the project's daemon changes no runner setting or state file in the shared root (w11583)", async (t) => {
  const pc = computer(t);
  const parent = pc.parent();
  await hold(parent, 'a person holds this computer');
  await look(parent);
  writeRunnersFile(pc.root, { ticket: 'turn-1', paused: [{ pid: 999_999, root: pc.runner, at: new Date().toISOString() }], ended: [] });
  // the parent writes these off its loop, soon after its start
  for (let i = 0; i < 400 && !['checkout-pin.json', 'ffu-rescue-refusals.json'].every((f) => fs.existsSync(path.join(pc.root, f))); i++) await new Promise((r) => setTimeout(r, 25));
  const before = snapshot(pc.root);
  assert.equal(readLoadGateFile(pc.root)?.hold?.why, 'a person holds this computer');
  assert.equal(JSON.parse(fs.readFileSync(takeSweepFile(pc.root), 'utf8')).mode, 'on');

  const child = pc.child();
  for (const why of [null, "the project's own hold", null]) {
    await hold(child, why);
    await look(child);
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(snapshot(pc.root), before);
  assert.equal(readRunnersFile(pc.root)?.paused.length, 1);
});

test('after a disconnect the main daemon still manages the runners, and mends what an older project daemon undid (w11583)', async (t) => {
  const pc = computer(t);
  const parent = pc.parent();
  await hold(parent, 'a person holds this computer');
  await look(parent);
  const wrote = fs.readFileSync(pc.cacheFile, 'utf8');
  const child = pc.child();
  await hold(child, null);
  await look(child);
  child.loadGate.stop();

  fs.rmSync(pc.cacheFile);
  await look(parent);
  assert.equal(fs.readFileSync(pc.cacheFile, 'utf8'), wrote);
  await look(pc.parent());
  assert.equal(readLoadGateFile(pc.root)?.hold?.why, 'a person holds this computer', 'a restarted main daemon still has its hold');
});

test('daemon.ts: every CI runner manager is the main daemon\'s alone (w11583)', () => {
  assert.equal(ownsCiRunners({}), true);
  assert.equal(ownsCiRunners({ parentAdmission: 'channel' }), false);
  const src = fs.readFileSync(path.join(import.meta.dirname, 'daemon.ts'), 'utf8');
  for (const wiring of [
    /const machineReal = real && runnersMine;/,
    /if \(runnersMine\) this\.pauseSccache = new PauseSccache/,
    /const winStart =\s*machineReal && /,
    /const placeOps =\s*machineReal && /,
    /workerRoot: machineReal \? cfg\.root : undefined,\s*runners: placeRunners/,
    /const startRoot = machineReal \? cfg\.root/,
    /hookRefreshMode\(machineReal, /,
    /hookInstallMode\(machineReal, /,
    /runnerPriorityMode\(cfg\.id, process\.platform, machineReal, /,
    /\(machineReal \? \{ signal: quietSignal\(\)/,
  ]) assert.match(src, wiring);
});

test("the project's portal is told the runners as the main daemon sees them, and its own plan and hold change nothing (w11634)", async (t) => {
  const pc = computer(t);
  const parent = pc.parent() as unknown as Told;
  const child = pc.child() as unknown as Told;
  let state = 'busy';
  let at = '2026-12-27T03:00:00.000Z';
  parent.ciRunnerScale = { tick: async () => ({ at, planAt: '2026-12-27T02:15:42.000Z', planWhy: 'ffu 3 of 4 (3, set)', runners: [{ name: 'ffu-pc-1', root: pc.runner, state, plan: 'on' }] }) };
  await parent.sendCiRunners();

  let profile: 'full' | 'light' = 'full';
  parent.children.children.set('game', { rec: { project: 'game', get profile() { return profile; } } });
  const srv = await startAdmissionServer({
    admission: new Admission(),
    projectOf: (token) => (token === 'tok' ? 'game' : undefined),
    holds: () => ({ total: 4, parentUsed: 0 }),
    reportReply: (project) => parent.children.d.reportReply(project),
    log: () => {},
  });
  t.after(() => srv.close());
  fs.mkdirSync(path.dirname(child.cfg.parentAdmission!), { recursive: true });
  fs.writeFileSync(child.cfg.parentAdmission!, JSON.stringify({ url: srv.url, token: 'tok' }));
  const sent: FromDaemon[] = [];
  child.ws = { readyState: 1, send: (s) => void sent.push(JSON.parse(s) as FromDaemon) };
  const reports = () => sent.flatMap((m) => (m.type === 'ci_runners' ? [m.report] : []));
  const holds = () => sent.flatMap((m) => (m.type === 'runner_hold' ? [m.report] : []));
  const told = async (n: number) => {
    child.reportToParent(false);
    for (let i = 0; i < 200 && reports().length < n; i++) await new Promise((r) => setTimeout(r, 10));
  };

  await told(1);
  assert.deepEqual(reports(), [{ at, planAt: '2026-12-27T02:15:42.000Z', planWhy: 'ffu 3 of 4 (3, set)', via: 'main', runners: [{ name: 'ffu-pc-1', root: pc.runner, state: 'busy', plan: 'on' }] }]);
  assert.deepEqual(holds(), [null]);

  // the project's own old plan (runner 1 off) and hold: nothing is acted on, and nothing of them is told back
  child.onMessage({ type: 'ci_runner_plan', plan: { on: [], off: ['ffu-pc-1'], start: [], why: 'the old plan' } });
  child.onMessage({ type: 'runner_hold', why: "the project's own hold" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(child.loadGate.hold(), undefined);
  assert.equal(readLoadGateFile(pc.root)?.hold, undefined);
  assert.deepEqual([reports().length, holds()], [1, [null]]);

  state = 'running';
  at = '2026-12-27T03:00:15.000Z';
  await parent.sendCiRunners();
  await told(2);
  assert.deepEqual([reports()[1].runners[0].state, reports()[1].at], ['running', at]);

  profile = 'light';
  const reply = parent.children.d.reportReply('game');
  assert.deepEqual(['ciRunners' in reply, 'runnerHold' in reply], [false, false], "a light project is not shown another project's runners");
});

test("a project's daemon passes a recent look on every 5 minutes, and drops the hold of a main daemon gone silent (w11634)", () => {
  const m = new MainRunners();
  const report = (s: number) => ({ at: new Date(s * 1000).toISOString(), runners: [] });
  const held = { why: 'h', since: 's', stopped: ['a'], busy: [], startOnLift: [] };
  assert.equal(m.next(0), undefined);
  m.take({ ciRunners: report(0), runnerHold: held }, 0);
  assert.equal(m.next(0)?.via, 'main');
  m.take({ ciRunners: report(60), runnerHold: held }, 60_000);
  assert.equal(m.next(60_000), undefined);
  assert.equal(m.next(PASS_ON_EVERY_MS)?.at, report(60).at);
  assert.equal(m.next(3 * PASS_ON_EVERY_MS), undefined, 'the same look is not sent as a new one');
  m.relinked();
  assert.equal(m.next(3 * PASS_ON_EVERY_MS)?.at, report(60).at);
  assert.deepEqual(m.hold(60_000 + CI_READING_OLD_MS), held);
  assert.equal(m.hold(60_001 + CI_READING_OLD_MS), null);
});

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
import type { ToDaemon } from '../server/machineProtocol.ts';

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

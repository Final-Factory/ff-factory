// w7114: ops_worker machine_update takes w7026's player_max_fps and player_refused_args (PR #1707 put them on add_machine
// only, which orchestrators do not have), writes them to the machine's record through deployMachine's own checks, and,
// named alone, runs no installer, no link update and no worker job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { OpsWorker } from './opsWorker.ts';
import { MachineManager } from './machines.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';
import type { Config } from './config.ts';
import type { SessionInfo } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';

const LOTH = { userId: 'lothsahn', displayName: 'Lothsahn' };
const loth = { id: 'o1', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH } as unknown as SessionInfo;

const rec = (mm: MachineManager) => mm.list().find((m) => m.id === 'lothlaptop');

function setup(t: { after: (f: () => void) => void }) {
  const dir = tmpDir('w7114-', t as never);
  const store = new Store(dir);
  t.after(() => store.flush());
  const cfg = { dataDir: dir, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  mm.deployMachine({ id: 'lothlaptop', portalUrl: 'https://portal.example', workerInstall: true });
  const links: unknown[] = [];
  const ops = new OpsWorker({
    sessions,
    store,
    options: () => ({}),
    tellOrchestrator: () => {},
    personTurn: () => false,
    file: path.join(dir, 'ops-worker.json'),
    workProblem: () => undefined,
    machine: (id) => (id === 'lothlaptop' ? { id, root: 'C:\\ffw', platform: 'win32', target: 'not an ssh target' } : undefined),
    ownRequestProblem: () => undefined,
    linkUpdate: (id, flags) => {
      links.push({ id, flags });
      return undefined;
    },
    // The same wiring as agents.ts: the record through deployMachine, answering what it now holds.
    setRecordLimits: (id, limits) => {
      const m = mm.deployMachine({ id, ...limits });
      return { playerMaxFps: m.playerMaxFps, playerRefusedArgs: m.playerRefusedArgs };
    },
  });
  return { mm, ops, links };
}

test('w7114: machine_update player_refused_args writes the record, checked, with no update run', (t) => {
  const { mm, ops, links } = setup(t);
  const said = ops.machineInstall(loth, { machine: 'lothlaptop', workId: 'w7096', playerRefusedArgs: [' -force-device-index ', '-force-device-index'] });
  assert.deepEqual(rec(mm)?.playerRefusedArgs, ['-force-device-index'], 'trimmed, once');
  assert.match(said, /record of lothlaptop now says playerRefusedArgs -force-device-index/);
  assert.match(said, /no installer, no update and no worker job/);
  assert.deepEqual(links, [], 'no link update for a record setting alone');

  ops.machineInstall(loth, { machine: 'lothlaptop', workId: 'w7096', playerMaxFps: 120 });
  assert.equal(rec(mm)?.playerMaxFps, 120);
  assert.deepEqual(rec(mm)?.playerRefusedArgs, ['-force-device-index'], 'omitted: kept');

  // deployMachine's own check refuses a bad flag, and the record keeps what it had.
  assert.throws(() => ops.machineInstall(loth, { machine: 'lothlaptop', workId: 'w7096', playerRefusedArgs: ['force-device-index'] }), /player_refused_args: .*is not a flag/);
  assert.deepEqual(rec(mm)?.playerRefusedArgs, ['-force-device-index']);

  const cleared = ops.machineInstall(loth, { machine: 'lothlaptop', workId: 'w7096', playerRefusedArgs: [], playerMaxFps: 0 });
  assert.equal(rec(mm)?.playerRefusedArgs, undefined, '[] clears it');
  assert.equal(rec(mm)?.playerMaxFps, undefined, '0 clears it');
  assert.match(cleared, /playerMaxFps off, playerRefusedArgs none/);
  assert.deepEqual(links, []);
});

test("w7114: the ops_worker tool's schema and handler carry both settings", () => {
  const src = fs.readFileSync(new URL('./agents.ts', import.meta.url), 'utf8');
  const start = src.indexOf("'ops_worker',");
  const block = src.slice(start, src.indexOf("'wake_me',", start));
  assert.ok(start > 0 && block.length > 0);
  assert.match(block, /player_refused_args: z\.array\(z\.string\(\)\.max\(64\)\)\.max\(16\)\.optional\(\)/);
  assert.match(block, /player_max_fps: z\.number\(\)\.int\(\)\.min\(0\)\.max\(1000\)\.optional\(\)/);
  assert.match(block, /playerMaxFps: player_max_fps, playerRefusedArgs: player_refused_args \}\)/);
});

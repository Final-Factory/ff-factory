// w7080 (w7002 review gap 4): the portal's writes to an enforcing machine's config file that its daemon is not done with yet
// (MachineManager mcSent) were kept only in memory, so a portal restarted between its send and the daemon's write took an
// older write of its own, shown in the file, as the file's change and lost the newer one a person made. They are kept on the
// machine's record now (machineConfigSent), and a fresh MachineManager on the same store reads them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import type { Config } from './config.ts';
import type { Machine } from '../shared/types.ts';

test('w7080 (4): a restarted portal still knows its writes the daemon is not done with, and keeps the newer value', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7080-sent-'));
  const cfg = {
    dataDir: dir,
    port: 0,
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const all: SessionManager[] = [];
  t.after(async () => {
    for (const s of all) s.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const portal = (store: Store) => {
    const sessions = new SessionManager(cfg, store);
    all.push(sessions);
    const machines = new MachineManager(cfg, store, sessions);
    const posted: { type: string; values?: Record<string, unknown>; seq?: number }[] = [];
    (machines as unknown as { links: Map<string, unknown> }).links.set('pc', { ws: { send: (s: string) => posted.push(JSON.parse(s)) }, lastPong: Date.now(), since: Date.now() });
    return { machines, posted };
  };
  const report = (portalValues: Record<string, unknown>, portalSeq?: number) => ({
    path: path.join(dir, 'machine.json'),
    state: 'ok',
    mode: 'enforce',
    trusted: true,
    portal: portalValues,
    daemon: [],
    unknown: [],
    ...(portalSeq !== undefined ? { portalSeq } : {}),
  });
  const store = new Store(dir);
  store.putMachine({ id: 'pc', name: 'pc', maxUnity: 3, unityPriorityChosen: true, machineConfigBase: { maxUnity: 3 }, info: { machineConfig: report({ maxUnity: 3 }) } } as unknown as Machine);
  const a = portal(store);
  const m = () => store.machines.get('pc')!;
  // A person sets 5 and the portal sends it; before the daemon wrote it, they set 3 again. The portal holds its agreement
  // once more and the file still shows 3, so nothing more is sent: only what it sent says that the 5 the file will show is
  // its own.
  m().maxUnity = 5;
  a.machines.syncMachineConfig(m());
  m().maxUnity = 3;
  a.machines.syncMachineConfig(m());
  const writes = a.posted.filter((p) => p.type === 'machine_config_portal');
  assert.deepEqual(writes.map((p) => p.values), [{ maxUnity: 5 }]);
  assert.deepEqual(m().machineConfigSent?.values, { maxUnity: [5] }, 'kept on the record');
  store.flush();

  // The portal restarts: a new store read from disk, a new manager. Then the daemon writes the 5.
  const again = new Store(dir);
  const b = portal(again);
  const pc = again.machines.get('pc')!;
  assert.deepEqual(pc.machineConfigSent?.values, { maxUnity: [5] }, 'read back from disk');
  (pc.info as unknown as { machineConfig: unknown }).machineConfig = report({ maxUnity: 5 }, writes[0].seq);
  b.machines.syncMachineConfig(pc);
  assert.equal(pc.maxUnity, 3, "the file's 5 is the portal's own older write, not a change to take");
  const back = b.posted.filter((p) => p.type === 'machine_config_portal');
  assert.deepEqual(back.map((p) => p.values), [{ maxUnity: 3 }], "the person's 3 goes into the file");

  // The daemon wrote the 3: the two agree, and nothing is pending any more, on the record either.
  (pc.info as unknown as { machineConfig: unknown }).machineConfig = report({ maxUnity: 3 }, back[0].seq);
  b.machines.syncMachineConfig(pc);
  assert.equal(pc.maxUnity, 3);
  assert.equal(pc.machineConfigSent, undefined);
  assert.deepEqual(pc.machineConfigBase, { maxUnity: 3 });
});

// w7038: an enforcing update writes the machine config file after the new daemon is up (scripts/worker/worker.ts
// machineConfigWrite), so the hello's report was from before the write and list_machines said "no config file yet" on
// LothDesktop until the next reconnect. The daemon sends the report again when it changes. A real daemon in this process
// (server/testMachine.ts) linked to a MachineManager. Its hello reads this host's real machine.json (whatever it holds);
// the read is replaced after the hello, and each wait names the test's own path, so a host's file cannot pass it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import type { Config } from './config.ts';
import { createTestMachine, until } from './testMachine.ts';
import type { MachineConfigReport } from '../shared/machineConfig.ts';

test('w7038: a changed machine config report reaches the portal without a reconnect; an unchanged or unreadable one sends nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7038-'));
  const cfg = {
    dataDir: dir,
    port: 0,
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const pc = await createTestMachine({ sandboxes: [] });
  store.putMachine(pc.record({}));
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const file = path.join(dir, 'FinalFactory', 'machine.json');
  let report: MachineConfigReport | undefined = { path: file, state: 'missing', daemon: [], unknown: [] };
  t.after(async () => {
    await pc.stop();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  // After the hello (the daemon is made in connect): its later reads are the test's.
  const patch = () => {
    const d = pc.daemon as unknown as { machineConfigLook(): Promise<MachineConfigReport | undefined>; send(m: { type: string }): void };
    d.machineConfigLook = async () => report;
    const send = d.send.bind(d);
    const sent: string[] = [];
    d.send = (m) => {
      sent.push(m.type);
      send(m);
    };
    return { d: pc.daemon as unknown as { sendMachineConfig(): Promise<void> }, sent };
  };
  await pc.connect(machines);
  const onPortal = () => store.machines.get('pc')?.info?.machineConfig;
  await until('the hello', () => !!store.machines.get('pc')?.info);
  const { d, sent } = patch();
  // The first enforcing update wrote the file: the next look sends it.
  report = { path: file, state: 'ok', daemon: [], unknown: [] };
  await d.sendMachineConfig();
  await until('the new report on the portal', () => onPortal()?.path === file && onPortal()?.state === 'ok');
  assert.equal(onPortal()?.path, file);
  assert.deepEqual(sent, ['machine_config']);
  // Unchanged: nothing goes.
  await d.sendMachineConfig();
  assert.deepEqual(sent, ['machine_config']);
  // A read that failed is not sent, and the portal keeps the last (the guard's protected path rests on it).
  report = undefined;
  await d.sendMachineConfig();
  assert.deepEqual(sent, ['machine_config']);
  assert.equal(onPortal()?.state, 'ok');
  // A malformed report from a daemon: the portal keeps the last.
  (machines as unknown as { onMessage(id: string, m: unknown): void }).onMessage('pc', { type: 'machine_config', machineConfig: { state: 'nonsense' } });
  assert.equal(onPortal()?.path, file);
  assert.equal(onPortal()?.state, 'ok');
  // A daemon.json key off the config later: sent again.
  report = { path: file, state: 'ok', daemon: ['sandboxIdleStopMinutes: config 4, daemon.json 6'], unknown: [] };
  await d.sendMachineConfig();
  await until('the drift on the portal', () => (onPortal()?.daemon.length ?? 0) === 1);
  assert.deepEqual(sent, ['machine_config', 'machine_config']);
});

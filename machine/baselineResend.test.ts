// w7093: the baseline a daemon sends again after its hello, so a late or mid-update helper read is not shown until a reconnect.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../server/config.ts';
import { MachineManager } from '../server/machines.ts';
import { SessionManager } from '../server/sessions.ts';
import { Store } from '../server/store.ts';
import type { Machine } from '../shared/types.ts';
import { helperFlagsFor, helperReadInFlight, resetHelperFlags } from './baseline.ts';

test('w7093: a helper read that outlasts the hello is in flight until it finishes, then gone', async () => {
  resetHelperFlags();
  let finish!: (r: Record<string, string>) => void;
  const slow = () => new Promise<Record<string, string>>((res) => (finish = res));
  assert.deepEqual(await helperFlagsFor(slow, 10), { 'install.helpers': 'pending' });
  const late = helperReadInFlight();
  assert.ok(late, 'the hello answered without it: the daemon can wait for it and send it');
  finish({ 'install.slotRules': 'ok' });
  assert.deepEqual(await late, { 'install.slotRules': 'ok' });
  await new Promise((r) => setImmediate(r));
  assert.equal(helperReadInFlight(), undefined, 'done: nothing in flight');
  assert.deepEqual(await helperFlagsFor(async () => ({ 'install.slotRules': 'ok' }), 1000), { 'install.slotRules': 'ok' });
  assert.equal(helperReadInFlight(), undefined, 'a read the hello waited for leaves nothing to send again');
  resetHelperFlags();
});

test("w7093: the portal keeps a baseline the daemon sends again, within the hello's bounds", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7093-portal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { dataDir: dir, port: 0, limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 }, orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false }, worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {} } as unknown as Config;
  const store = new Store(dir);
  const machines = new MachineManager(cfg, store, new SessionManager(cfg, store));
  store.putMachine({ id: 'pc', name: 'pc', platform: 'win32', maxUnity: 3, info: { baseline: { tools: { git: '2.47' }, flags: { 'install.helpers': 'pending' } } } } as unknown as Machine);
  const send = (msg: unknown) => (machines as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('pc', msg);
  send({ type: 'baseline', baseline: { tools: { git: '2.47' }, flags: { 'install.slotRules': 'ok', 'install.nodeRule': 'ok', bad: 7 } } });
  const b = store.machines.get('pc')!.info!.baseline!;
  assert.equal(b.flags['install.helpers'], undefined, 'the pending read is replaced');
  assert.equal(b.flags['install.slotRules'], 'ok');
  assert.equal((b.flags as Record<string, unknown>).bad, undefined, "kept as short strings, as the hello's");
  send({ type: 'baseline', baseline: 'bogus' });
  assert.equal(store.machines.get('pc')!.info!.baseline!.flags['install.slotRules'], 'ok', 'a baseline it cannot read changes nothing');
});

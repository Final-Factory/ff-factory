import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { ROOM_WAIT } from './resumeMove.ts';
import { tmpDir } from './testTmp.ts';
import type { Config } from './config.ts';
import type { Machine, SessionInfo } from '../shared/types.ts';

/** w11545: a computer's game sandboxes go to another project's daemon while workers of this portal were to work in them. */
test('a worker refused while the sandboxes changed hands is placed elsewhere; one with work only there, or a list that is only shorter, is left alone', async (t) => {
  const dir = tmpDir('w11545-handed-', t);
  const cfg = { dataDir: dir, sandboxRoot: dir, standingRoot: path.join(dir, '_agents'), repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') }, defaultBase: 'origin/master', models: ['opus'], defaultModel: 'opus', protectedPaths: [], limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 }, orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false }, worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {} } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => []));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
  });
  const at = new Date().toISOString();
  const box = (id: string, git: object | undefined) => ({ id, path: `/x/${id}`, branch: `b-${id}`, base: 'origin/master', status: 'ready', createdAt: at, unity: { state: 'stopped' }, ...(git ? { git: { branch: `b-${id}`, dirty: 0, untracked: 0, at, ...git } } : {}) });
  const list = [box('fresh', undefined), box('pushed', { ahead: 0 }), box('ahead', { ahead: 2 }), box('dirty', { ahead: 0, dirty: 1 }), box('unknown', {})];
  store.putMachine({ id: 'beast', name: 'beast', platform: 'win32', createdAt: at, sessionIds: [], sandboxes: [] } as unknown as Machine);
  for (const s of list) {
    store.putSession({ id: `w-${s.id}`, kind: 'worker', title: s.id, status: 'stopped', permissionMode: 'default', createdAt: at, lastActivityAt: at, turns: s.id === 'fresh' ? 0 : 3, costUsd: 0, pendingPermissions: [], machineId: 'beast', machineSandbox: s.id } as SessionInfo);
  }
  const from = (o: object) => (machines as unknown as { onMessage(id: string, m: unknown): void }).onMessage('beast', { type: 'sandboxes', ...o });
  const marked = () => [...store.sessions.values()].filter((s) => s.placeReleased).map((s) => `${s.id} ${s.placeReleased!.branch}`);

  from({ list });
  from({ list: list.slice(1) });
  assert.deepEqual(marked(), [], 'a sandbox deleted or renamed says nothing of a hand-over');
  from({ list });
  from({ list: [], handedOver: 'final-factory' });
  assert.deepEqual(marked().sort(), ['w-fresh b-fresh', 'w-pushed b-pushed']);

  // Its message then waits as for room, which is what moves it to another computer (roomMove).
  machines.isOnline = () => true;
  const placeAgain = agents.placeAgain as unknown as { d: { online(id: string): boolean }; noGame(s: SessionInfo): boolean };
  placeAgain.d.online = () => true;
  placeAgain.noGame = () => false;
  assert.match(agents.placeAgain.answer(store.sessions.get('w-fresh')!)!, ROOM_WAIT);
});

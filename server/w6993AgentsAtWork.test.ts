// w6993: the page's overview and list_sandboxes name only the agents at work in a place; a light agent folder's stopped
// workers on closed work drop out although their releaseDue never clears there (the release pass skips light folders).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from './store.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import type { Config } from './config.ts';
import type { MachineSandbox, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

const T = new Date(Date.now() - 3_600_000).toISOString();
const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const PEOPLE: UserInfo[] = [{ ...BEN, role: 'owner' } as UserInfo];
const s = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => ({ id, kind: 'worker', title: `Worker ${id}`, status: 'stopped', permissionMode: 'default', createdAt: T, lastActivityAt: T, turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', ...o }) as SessionInfo;
const work = (id: string, status: string, sessionIds: string[]) =>
  ({ id, title: id, brief: '', priority: 'normal', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status, createdAt: T, updatedAt: T, sessionIds, overlaps: [], asks: 0, log: [] }) as unknown as WorkItem;

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = tmpDir('ffsb-w6993-');
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/develop',
    models: ['opus'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  t.after(async () => {
    agents.orchestrators.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    removeTmp(dir);
  });
  return { store, agents };
}

test('w6993: a light folder lists the workers still at work there, not every stopped one it ever had', (t) => {
  const { store, agents } = setup(t);
  const due = { at: T, why: 'stopped while idle: test' };
  const list: SessionInfo[] = [
    s('run1', { status: 'running', machineSandbox: 'agent3' }),
    // Stopped with its request open, never released: its work is still in the folder.
    s('open1', { machineSandbox: 'agent3', releaseDue: due }),
    // Stopped on a closed request, releaseDue left set for good (the release pass skips light folders): finished.
    s('done1', { machineSandbox: 'agent3', releaseDue: due }),
    s('done2', { machineSandbox: 'agent3', heldSince: T }),
    // Released by the light sweep when an earlier agent3 was deleted: it left the folder.
    s('left1', { machineSandbox: 'agent3', placeReleased: { at: T, sandbox: 'agent3', branch: '', why: 'its work is over and its light agent folder was deleted (w5924)' } }),
    // A check-in ahead brings it back.
    s('wake1', { machineSandbox: 'agent3', wakeAt: new Date(Date.now() + 600_000).toISOString() }),
  ];
  for (const x of list) store.putSession(x);
  store.putWork(work('w1', 'active', ['open1']));
  store.putWork(work('w4', 'active', ['run1']));
  store.putWork(work('w5', 'active', ['wake1']));
  store.putWork(work('w2', 'done', ['done1', 'done2']));
  store.putWork(work('w3', 'active', ['left1']));
  const folder = { id: 'agent3', kind: 'light', sessionIds: list.map((x) => x.id) } as unknown as MachineSandbox;
  assert.deepEqual(agents.agentIdsAtWork(folder), ['run1', 'open1', 'wake1']);
  // The same stopped worker with releaseDue in a game sandbox still holds it (w656): it stays listed there.
  const slot = { id: 'slot1', sessionIds: ['done1', 'left1'] } as unknown as MachineSandbox;
  assert.deepEqual(agents.agentIdsAtWork(slot), ['done1']);
});

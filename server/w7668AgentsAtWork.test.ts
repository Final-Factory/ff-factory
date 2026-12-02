// w7668: the requests-by-worker index is built once per ledger rev, not once per sandbox each time a machine is viewed.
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
  const dir = tmpDir('ffsb-w7668-');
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


test('w7668: viewing a machine of many folders builds the requests-by-worker index once per ledger change', (t) => {
  const { store, agents } = setup(t);
  // A ledger like the portal's: many closed requests, a few open, each folder with a few stopped workers on them.
  const folders: MachineSandbox[] = [];
  for (let f = 0; f < 90; f++) {
    const ids: string[] = [];
    for (let k = 0; k < 5; k++) {
      const id = `s${f}x${k}`;
      ids.push(id);
      store.putSession(s(id, { machineSandbox: `agent${f}`, releaseDue: { at: T, why: 'stopped while idle: test' } }));
    }
    folders.push({ id: `agent${f}`, kind: 'light', sessionIds: ids } as unknown as MachineSandbox);
  }
  for (let n = 0; n < 2000; n++) store.putWork(work(`w${n}`, n % 10 ? 'done' : 'active', [`s${n % 90}x${n % 5}`]));
  // One folder whose only worker's request is closed: it lists nobody until that request opens again.
  store.putSession(s('solo1', { machineSandbox: 'solo', releaseDue: { at: T, why: 'stopped while idle: test' } }));
  store.putWork(work('wsolo', 'done', ['solo1']));
  folders.push({ id: 'solo', kind: 'light', sessionIds: ['solo1'] } as unknown as MachineSandbox);
  const viewAll = () => folders.map((sb) => agents.agentIdsAtWork(sb));
  const before = agents.byWorkerMade;
  const first = viewAll();
  // Every session event and machine broadcast views the machine again (index.ts agentsAtWork): no rebuild while the
  // ledger stands. Before w7668 each of these 91 asks built it afresh, 910 builds here.
  for (let i = 0; i < 9; i++) assert.deepEqual(viewAll(), first);
  assert.equal(agents.byWorkerMade - before, 1);
  // A request saved: the next view builds it once more, and sees the change.
  const w = store.work.get('wsolo')!;
  assert.deepEqual(first.at(-1), []);
  store.putWork({ ...w, status: 'active' });
  const after = viewAll();
  assert.equal(agents.byWorkerMade - before, 2);
  assert.deepEqual(after.at(-1), ['solo1']);
  // Within one placement pass, as the 5 s machine pass and a page's build run it, the same index serves every sandbox.
  agents.withPlacesOnce(() => viewAll());
  assert.equal(agents.byWorkerMade - before, 2);
});

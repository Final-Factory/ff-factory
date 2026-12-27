import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import type { Config } from './config.ts';
import type { SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { useFakeVault } from './testVault.ts';

useFakeVault();
setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

/**
 * w5616 (lease stage 3, lothsahn on r406: "Lease one ffu slot to an FFU worker when it starts"): the portal marks the launch
 * spec of a worker whose request is in the ffu repo (spec.ffuWorker, server/agents.ts machineSandboxSpec), so its daemon
 * under `ffuSlotLease` "start" takes it a slot as it starts (machine/daemon.ts ffuLeaseAtStart). A game request's worker is
 * not marked.
 */

const PEOPLE: UserInfo[] = [{ userId: 'ben', displayName: 'Ben', role: 'owner' }];

function world(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-ffuworker-'));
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
    machines: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { agents, store };
}

type Private = { machineSandboxSpec(info: unknown, m: unknown, sb: unknown): { ffuWorker?: boolean } };

test('w5616 stage 3: an ffu request\'s worker is marked ffuWorker in its launch spec; a game request\'s is not', (t) => {
  const { agents, store } = world(t);
  const a = agents as unknown as Private;
  const mac = { id: 'm5', repoPath: '/Users/dev/FinalFactory', platform: 'darwin', sandboxRoot: '/Users/dev/ffsb' };
  const sb = { id: 'slot2', path: '/Users/dev/ffsb/slot2', branch: 'x', purpose: 'x', unity: { state: 'stopped' } };
  store.work.set('w901', { id: 'w901', title: 'an ffu fix', repo: 'Final-Factory/ffu', sessionIds: ['sess-w901'] } as unknown as WorkItem);
  store.work.set('w902', { id: 'w902', title: 'a game fix', repo: 'Final-Factory/FinalFactory', sessionIds: ['sess-w902'] } as unknown as WorkItem);
  const info = (w: string) => ({ id: `sess-${w}`, title: `${w}: a fix`, requestedBy: { userId: 'ben', displayName: 'Ben' }, model: 'opus' }) as unknown as SessionInfo;
  assert.equal(a.machineSandboxSpec(info('w901'), mac, sb).ffuWorker, true);
  assert.equal('ffuWorker' in a.machineSandboxSpec(info('w902'), mac, sb), false);
  // w10337: no slot is leased for a worker started again after a turn: it asks for one itself when it builds.
  const at = (turns: number) => ({ ...info('w901'), turns }) as SessionInfo;
  assert.equal(a.machineSandboxSpec(at(0), mac, sb).ffuWorker, true, 'its first turn: it is about to build');
  assert.equal('ffuWorker' in a.machineSandboxSpec(at(1), mac, sb), false, 'resumed for its CI, a merge or a report');
});

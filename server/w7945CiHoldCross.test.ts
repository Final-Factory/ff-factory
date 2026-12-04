// w7945 (review 13): one worker whose cancelled CI is in two held repos is woken once, told to wait for the hold's
// pull requests instead of its CI (crossHoldNote), and is not woken again when it does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { BlockerWatch } from './blockerWatch.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-03T16:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const FFU = 'Final-Factory/ffu';
const PR = `${FFU}#1500`;
const LOTH = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE = [{ ...LOTH, role: 'owner' as const }];
const CANCELLED = { done: true, cancelled: true, failed: 'ci: cancelled', text: `CI on ${PR} finished: 1 of 1 workflow runs cancelled, not failed (ci)`, head: 'abc1234' };

async function setup(t: any) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-r13-'));
  const cfg: any = {
    dataDir: dir, sandboxRoot: dir, standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master', models: ['opus'], defaultModel: 'opus', protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {},
  };
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const o: any = agents.orchestrators;
  let now = T0;
  o.now = () => new Date(now);
  (sessions as any).send = () => {};
  const wakes: { sid: string; note: string; at: number }[] = [];
  o.wakeNow = (sid: string, note: string) => (wakes.push({ sid, note, at: now }), true);
  const item = (id: string, more: any = {}) => ({ id, title: `Request ${id}`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: at(-120 * MIN), updatedAt: at(-5 * MIN), sessionIds: [], overlaps: [], asks: 0, log: [], ...more });
  store.putWork(item('w7942'));
  for (const [sid, id, setAt] of [['s1', 'w100', at(-10 * MIN)], ['s2', 'w101', at(-9 * MIN)]] as const) {
    store.putSession({ id: sid, kind: 'worker', title: `worker ${sid}`, status: 'stopped', permissionMode: 'default', createdAt: at(-60 * MIN), lastActivityAt: at(-5 * MIN), turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'lothdesktop' });
    store.putWork(item(id, { status: 'blocked', sessionIds: [sid], blocked: { kind: 'ci', ref: PR, what: `CI on ${PR}`, at: setAt, by: `worker ${sid}`, head: 'abc1234' } }));
  }
  const person: any = { info: { id: 'orch', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH }, turnFrom: 'human', lastFrom: 'human', turnRelayed: false };
  const ci: Record<string, any> = {};
  const prs: Record<string, any> = {};
  const watch = new BlockerWatch({
    store, orchestrators: o, now: () => now,
    ci: async (ref: string) => ci[ref] ?? { done: false, text: `1 of 1 workflow runs on ${ref} still running (ci)`, head: 'abc1234' },
    pr: async (ref: string) => prs[ref] ?? { state: 'open', text: `PR ${ref} is open` },
    prHealth: async () => ({ state: 'open', head: 'abc1234' }),
  } as any);
  const look = async (m: number) => {
    now = T0 + m * MIN;
    await watch.tick();
  };
  const hold = () => o.ciHold(person, { repo: FFU, prs: [1605], request: 'w7942', why: 'queue-jump' });
  return { store, o, wakes, ci, prs, look, hold };
}


const FF = 'Final-Factory/FinalFactory';
const PR2 = FF + '#2000';
const CANCELLED2 = { done: true, cancelled: true, failed: 'ci: cancelled', text: 'CI on ' + PR2 + ' finished: 1 of 1 workflow runs cancelled, not failed (ci)', head: 'abc1234' };
test('w7945: one worker whose cancelled CI is in two held repos is told to wait for the hold, and is not woken again (review 13)', async (t) => {
  const s = await setup(t);
  const o = s.o;
  s.store.putWork({ ...s.store.work.get('w7942')!, id: 'w7943', title: 'Request w7943' });
  const w = s.store.work.get('w100')!;
  w.blocked = { kind: 'ci', ref: PR, what: 'CI on ' + PR, at: at(-10 * MIN), by: 'worker s1', head: 'abc1234' };
  w.alsoBlocked = [{ kind: 'ci', ref: PR2, what: 'CI on ' + PR2, at: at(-10 * MIN), by: 'worker s1', head: 'abc1234' }];
  s.store.putWork(w);
  const w1 = s.store.work.get('w101')!; w1.status = 'done'; w1.blocked = undefined; s.store.putWork(w1);
  const person = { info: { id: 'orch', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH }, turnFrom: 'human', lastFrom: 'human', turnRelayed: false };
  o.ciHold(person, { repo: FFU, prs: [1605], request: 'w7942', why: 'queue-jump ffu' });
  o.ciHold(person, { repo: FF, prs: [3000], request: 'w7943', why: 'queue-jump FF' });
  s.ci[PR] = CANCELLED; s.ci[PR2] = CANCELLED2;
  for (let m = 1; m <= 12; m++) {
    await s.look(m);
    if (s.store.work.get('w100')!.status !== 'blocked') {
      // The worker does as its note says: it waits for the holds' pull requests merging.
      const sess = s.store.sessions.get('s1')!; sess.status = 'running'; s.store.putSession(sess);
      o.workerBlocked('s1', { request: 'w100', prs: [`${FFU}#1605`, `${FF}#3000`], what: 'the CI holds', head: 'abc1234' });
      sess.status = 'stopped'; s.store.putSession(sess);
    }
  }
  assert.equal(s.wakes.length, 1, JSON.stringify(s.wakes.map((x) => x.at)));
  assert.match(s.wakes[0].note, /no hold can park it: block on Final-Factory\/(ffu#1605|FinalFactory#3000) merging instead/);
  assert.doesNotMatch(s.wakes[0].note, /block on its CI again \(blocked_on\), and FF Factory holds that wait/);
});

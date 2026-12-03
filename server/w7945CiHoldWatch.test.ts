// w7945: a repo-wide CI hold driven through the whole BlockerWatch look (server/ciHold.ts): a held wait still wakes its
// worker for anything but a plain cancel (a conflict, a failure, no run, a hung run) at the same minute as without a hold,
// and a plain cancel stays parked until the hold clears. Review 5 found a conflicting PR whose runs were cancelled parked
// and re-caught every look, and a run with no CI or a hung run woken only after the whole hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, type SessionHandle } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { BlockerWatch, type BlockerWatchDeps } from './blockerWatch.ts';
import { gatesOf } from '../shared/blockers.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-03T16:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const FFU = 'Final-Factory/ffu';
const PR = `${FFU}#1500`;
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' } as UserInfo];
type Reading = { done: boolean; text: string; head?: string; cancelled?: true; failed?: string; none?: true };
const CANCELLED: Reading = { done: true, cancelled: true, failed: 'ci: cancelled', text: `CI on ${PR} finished: 1 of 1 workflow runs cancelled, not failed (ci)`, head: 'abc1234' };
const FAILED: Reading = { done: true, failed: 'ci: failure', text: `CI on ${PR} finished: 1 of 1 workflow runs failed (ci: failure)`, head: 'abc1234' };

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, setAt = at(-10 * MIN)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w7945watch-'));
  const cfg = {
    dataDir: dir, sandboxRoot: dir, standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master', models: ['opus'], defaultModel: 'opus', protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {},
  } as unknown as Config;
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
  const o = agents.orchestrators;
  let now = T0;
  (o as unknown as { now: () => Date }).now = () => new Date(now);
  (sessions as unknown as { send: () => void }).send = () => {};
  const wakes: { sid: string; note: string; at: number }[] = [];
  (o as unknown as { wakeNow: (sid: string, note: string) => boolean }).wakeNow = (sid, note) => (wakes.push({ sid, note, at: now }), true);
  const item = (id: string, more: Partial<WorkItem> = {}) =>
    ({ id, title: `Request ${id}`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: at(-120 * MIN), updatedAt: at(-5 * MIN), sessionIds: [], overlaps: [], asks: 0, log: [], ...more }) as WorkItem;
  store.putWork(item('w7942'));
  store.putSession({ id: 's1', kind: 'worker', title: 'worker s1', status: 'stopped', permissionMode: 'default', createdAt: at(-60 * MIN), lastActivityAt: at(-5 * MIN), turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'lothdesktop' } as unknown as SessionInfo);
  store.putWork(item('w100', { status: 'blocked', sessionIds: ['s1'], blocked: { kind: 'ci', ref: PR, what: `CI on ${PR}`, at: setAt, by: 'worker s1', head: 'abc1234' } }));
  const person = { info: { id: 'orch', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH }, turnFrom: 'human', lastFrom: 'human', turnRelayed: false } as unknown as SessionHandle;
  const ci: Record<string, Reading> = {};
  const prs: Record<string, { state: string; text: string }> = {};
  const health: Record<string, { state: string; head: string; conflict?: { base: string } }> = {};
  const watch = new BlockerWatch({
    store, orchestrators: o, now: () => now,
    ci: async (ref: string) => ci[ref] ?? { done: false, text: `1 of 1 workflow runs on ${ref} still running (ci)`, head: 'abc1234' },
    pr: async (ref: string) => prs[ref] ?? { state: 'open', text: `PR ${ref} is open` },
    prHealth: async (ref: string) => health[ref] ?? { state: 'open', head: 'abc1234' },
  } as unknown as BlockerWatchDeps);
  /** Looks once a `step` minutes from `from` to `to`; the minute of the first wake, or undefined. */
  const run = async (from: number, to: number, step = 1, each?: (m: number) => void) => {
    for (let m = from; m <= to; m += step) {
      each?.(m);
      now = T0 + m * MIN;
      await watch.tick();
      if (wakes.length) return m;
    }
    return undefined;
  };
  const hold = () => o.ciHold(person, { repo: FFU, prs: [1605], request: 'w7942', why: 'queue-jump' });
  return { store, o, wakes, ci, prs, health, run, hold };
}

test('w7945 watch: a plain cancel stays parked for the whole hold, then gets its wait back with the re-run window', async (t) => {
  const s = await setup(t);
  s.ci[PR] = CANCELLED;
  assert.match(s.hold(), /Held now: w100/);
  assert.equal(await s.run(1, 60), undefined, 'not woken in an hour of hold');
  assert.equal(s.store.work.get('w100')!.ciHeld?.hold, 'w7942.h1');
  s.prs[`${FFU}#1605`] = { state: 'merged', text: `PR ${FFU}#1605 merged` };
  await s.run(61, 61);
  const g = gatesOf(s.store.work.get('w100')!);
  assert.deepEqual(g.map((x) => [x.kind, x.ref, !!x.afterHold]), [['ci', PR, true]], 'its CI wait is back, marked after the hold');
});

test('w7945 watch: a cancelled run on a PR that conflicts wakes its worker at the first look, told to merge main, as without a hold', async (t) => {
  const s = await setup(t);
  s.ci[PR] = CANCELLED;
  s.hold();
  s.health[PR] = { state: 'open', head: 'abc1234', conflict: { base: 'main' } };
  assert.equal(await s.run(1, 30), 1);
  assert.equal(s.wakes.length, 1);
  assert.match(s.wakes[0].note, /conflicts with main/);
  assert.doesNotMatch(s.wakes[0].note, /Do not re-run/);
  const w = s.store.work.get('w100')!;
  assert.equal(w.status, 'active', 'unblocked, not re-caught by the hold');
  assert.equal(w.ciHeld, undefined);
});

test('w7945 watch: a held run that fails wakes its worker at that look', async (t) => {
  const s = await setup(t);
  s.hold();
  assert.equal(await s.run(1, 2), undefined);
  s.ci[PR] = FAILED;
  assert.equal(await s.run(3, 3), 3);
  assert.match(s.wakes[0].note, /runs failed/);
});

test('w7945 watch: no CI run, or a run hung for 6 h, wakes its worker at the same minute with or without a hold', async (t) => {
  const none: Reading = { done: false, none: true, text: `no CI run on ${PR} at abc1234 yet`, head: 'abc1234' };
  const minute = async (held: boolean, setAt: string, reading: Reading | undefined, to: number, step: number) => {
    const s = await setup(t, setAt);
    if (reading) s.ci[PR] = reading;
    if (held) s.hold();
    return s.run(step, to, step);
  };
  const noRun = await minute(false, at(-1 * MIN), none, 120, 1);
  assert.ok(noRun !== undefined);
  assert.equal(await minute(true, at(-1 * MIN), none, 120, 1), noRun, 'no run: not delayed by the hold');
  const hung = await minute(false, at(-5 * 60 * MIN), undefined, 11 * 60, 5);
  assert.ok(hung !== undefined);
  assert.equal(await minute(true, at(-5 * 60 * MIN), undefined, 11 * 60, 5), hung, 'hung: not delayed by the hold');
});

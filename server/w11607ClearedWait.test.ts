import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch } from './blockerWatch.ts';
import type { PrHealth } from '../shared/blockers.ts';
import { gateSetter, gatesOf } from '../shared/blockers.ts';
import { agentsRoom, putRequests, secondWorkerOn, setupOnMachine, startedFor } from './orchestratorsTestKit.ts';

/** w11607: a cleared wait wakes the worker that registered it, whatever an older worker of the request left behind. */

type Env = Awaited<ReturnType<typeof setupOnMachine>>;
type Checks = Record<string, { done: boolean; text: string; green?: true }>;

const OWN_RED = 'Final-Factory/ffu#3330';
const OWN_GREEN = 'Final-Factory/ffu#3577';
const THEIRS = 'Final-Factory/ffu#3688';
const red = (ref: string) => ({ done: true, text: `CI on ${ref} finished: 1 of 1 workflow runs failed (ci: failure)` });
const green = (ref: string) => ({ done: true, text: `CI on ${ref} finished: all 1 workflow runs passed or skipped`, green: true as const });

/** Computers whose workers take no wake now, by worker: what Agents answers for one offline, paused or on hold. */
function holdWakes(env: Env, held: Map<string, string>) {
  (env.o as unknown as { d: { wakeHeld: (sid: string) => string | undefined } }).d.wakeHeld = (sid) => held.get(sid);
}

/** w1 is w10955 with an older worker, stopped, and the newer one; w2 is w11459, which owns ffu#3688. */
async function w10955(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1' }, { id: 'w1x' }, { id: 'w2' }]);
  const older = await startedFor(env, 'w1');
  const newer = await secondWorkerOn(env, 'w1');
  const owner = await startedFor(env, 'w2', { override_duplicate: 'another request' });
  const checks: Checks = {};
  const merged = new Set<string>();
  let clock = Date.now();
  const health = async (ref: string): Promise<PrHealth> => ({ state: merged.has(ref) ? 'merged' : 'open', head: 'dddcef41aaaa', headRef: 'some-branch', requests: ref === THEIRS ? ['w2'] : [] });
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    now: () => clock,
    ci: async (r) => checks[r] ?? { done: false, text: `CI on ${r} running` },
    pr: async (r) => (merged.has(r) ? { state: 'merged', text: `${r} merged` } : { state: 'open', text: `${r} is still open` }),
    prHealth: health,
  });
  const look = () => {
    clock += 3 * 60_000;
    return watch.tick();
  };
  t.after(() => {
    for (const x of [older, newer, owner]) agents.waker.cancel(x.id);
  });
  await owner.h.blocked_on!({ prs: [`ci:${THEIRS}`], what: `CI on ${THEIRS}` });
  const w1 = () => store.work.get('w1')!;
  const wakeOf = (sid: string) => agents.waker.pending(sid)?.note;
  const live = () => agents.workLive().get('w1')!;
  /** The older worker's resume, kept while the request was blocked again (staleResume), as w10955's log has it at 18:15Z. */
  const keepOlders = () => {
    w1().heldCheckIns = [{ session: older.id, at: new Date().toISOString(), note: 'w1: its earlier resume', resume: true }];
  };
  return { ...env, older, newer, owner, checks, merged, look, w1, wakeOf, live, keepOlders };
}

test('w11607: w10955 as it happened: its worker waits on three CIs, one fails, one passes and the third is another request’s; that worker is woken with both results, not the older one stopped on an offline computer', async (t) => {
  const r = await w10955(t);
  holdWakes(r, new Map([[r.older.id, 'm5 is offline']]));
  await r.newer.h.blocked_on!({ request: 'w1', prs: [`ci:${OWN_GREEN}`, `ci:${THEIRS}`, `ci:${OWN_RED}`], what: 'CI on three pull requests' });

  r.checks[OWN_RED] = red(OWN_RED);
  await r.look();
  assert.equal(r.w1().status, 'blocked');
  assert.equal(r.wakeOf(r.newer.id), undefined, 'a worker with more CI under way is woken once, when all of its own have ended (w754)');
  assert.equal(r.live().state, 'blocked');
  r.checks[OWN_GREEN] = green(OWN_GREEN);
  await r.look();
  assert.equal(r.w1().status, 'blocked');
  assert.equal(r.live().state, 'blocked');

  r.keepOlders();
  r.checks[THEIRS] = green(THEIRS);
  await r.look();
  assert.equal(r.w1().status, 'active');
  const note = r.wakeOf(r.newer.id);
  assert.ok(note, 'the bug: nobody woke the worker whose waits had cleared');
  assert.match(note, /CI on Final-Factory\/ffu#3330 finished: 1 of 1 workflow runs failed/);
  assert.match(note, /CI on Final-Factory\/ffu#3577 finished: all 1 workflow runs passed/);
  assert.match(note, /Final-Factory\/ffu#3688 is w2's to act on, so do not push to it or merge it/);
  assert.equal(r.wakeOf(r.older.id), undefined);
  assert.deepEqual(r.w1().heldCheckIns?.map((h) => [h.session, h.kept?.why]), [[r.older.id, 'm5 is offline']], 'kept until it can be delivered');
  assert.match(r.w1().log.at(-1)!, new RegExp(`unblocked \\(its worker ${r.newer.id} resumes within a minute\\)`));
  assert.notEqual(r.live().state, 'stalled');
});

test('w11607: the hand-over comes first: the merge wait stays its worker’s own, and its last CI result wakes it at once', async (t) => {
  const r = await w10955(t);
  await r.newer.h.blocked_on!({ request: 'w1', prs: [`ci:${THEIRS}`, `ci:${OWN_RED}`], what: 'CI on two pull requests' });
  r.checks[THEIRS] = green(THEIRS);
  await r.look();
  const handed = gatesOf(r.w1()).find((g) => g.ref === THEIRS)!;
  assert.deepEqual([handed.kind, handed.by, handed.holder, gateSetter(handed)], ['pr', 'blocker watch', 'w2', r.newer.id]);
  assert.equal(r.wakeOf(r.newer.id), undefined);
  assert.equal(r.live().state, 'blocked');
  r.checks[OWN_RED] = red(OWN_RED);
  await r.look();
  assert.equal(r.w1().status, 'active');
  assert.match(r.wakeOf(r.newer.id) ?? '', /ffu#3330 finished: 1 of 1 workflow runs failed[\s\S]*ffu#3688 is w2's to act on/);
});

test('w11607: one CI wait handed over waits for the merge, and the merge wakes the worker that registered it, though an older one has a check-in kept', async (t) => {
  const r = await w10955(t);
  const held = new Map([[r.older.id, 'm5 is on hold']]);
  holdWakes(r, held);
  await r.newer.h.blocked_on!({ request: 'w1', prs: [`ci:${THEIRS}`], what: 'its CI' });
  r.checks[THEIRS] = green(THEIRS);
  await r.look();
  assert.equal(r.w1().status, 'blocked', 'nothing else came in: it waits for the merge, as before (w5845)');
  assert.equal(r.live().state, 'blocked');
  assert.equal(r.wakeOf(r.newer.id), undefined);
  r.keepOlders();
  r.merged.add(THEIRS);
  await r.look();
  assert.equal(r.w1().status, 'active');
  assert.match(r.wakeOf(r.newer.id) ?? '', /^w1 is unblocked: .*ffu#3688 merged/);
  assert.equal(r.wakeOf(r.older.id), undefined);

  // The hold is lifted: the kept check-in goes, once.
  held.clear();
  assert.match((await r.look()).get('w1') ?? '', /handed back worker \w+'s kept check-in/);
  assert.match(r.wakeOf(r.older.id) ?? '', /w1: its earlier resume/);
  assert.equal(r.w1().heldCheckIns, undefined);
});

test('w11607: a merge wait stored before this fix, with no worker on it, resumes the newest worker', async (t) => {
  const r = await w10955(t);
  holdWakes(r, new Map([[r.older.id, 'm5 is offline']]));
  await r.newer.h.blocked_on!({ request: 'w1', prs: [`ci:${THEIRS}`], what: 'its CI' });
  r.checks[THEIRS] = green(THEIRS);
  await r.look();
  delete gatesOf(r.w1())[0].setBy;
  r.keepOlders();
  r.merged.add(THEIRS);
  await r.look();
  assert.match(r.wakeOf(r.newer.id) ?? '', /ffu#3688 merged/);
});

test('w11607: a kept check-in alone never marks a request unblocked: with nobody else to resume, the dispatcher is told; it is dropped with a log line once outdated', async (t) => {
  for (const why of ['m5 is offline', 'm5 is paused', 'm5 is on hold']) {
    const r = await w10955(t);
    holdWakes(r, new Map([[r.older.id, why]]));
    putRequests(r.store, [{ id: 'w9', status: 'active' }]);
    const w = r.w1();
    w.status = 'blocked';
    w.blocked = { kind: 'request', ref: 'w9', what: 'w9 finishing', at: new Date().toISOString(), by: 'dispatcher' };
    r.keepOlders();
    r.o.unblock('w1', 'w9 closed as done');
    assert.equal(w.status, 'new', `${why}: not active on a hand-back that reached nobody`);
    assert.equal(r.wakeOf(r.older.id), undefined);
    assert.ok(w.log.some((l) => l.includes(`worker ${r.older.id}'s check-in is kept, not handed back: ${why}`)), w.log.join('\n'));
    assert.equal(r.o.sweepKeptCheckIns().size, 0, 'kept while its computer is away');
    w.done = { ...w.done, [r.older.id]: { at: new Date().toISOString() } } as typeof w.done;
    assert.match(r.o.sweepKeptCheckIns().get('w1') ?? '', /dropped worker \w+'s kept check-in: it is done with its part/);
    assert.equal(w.heldCheckIns, undefined);
    assert.match(w.log.at(-1)!, /dropped worker/);
    assert.equal(r.wakeOf(r.older.id), undefined);
  }
});

test('w11607: Agents says which workers’ computers take no wake: offline, paused or held; none for one that runs', async (t) => {
  const r = await w10955(t);
  const wakeHeld = (r.o as unknown as { d: { wakeHeld: (sid: string) => string | undefined } }).d.wakeHeld;
  assert.equal(wakeHeld(r.older.id), undefined);
  const pc = r.store.machines.get('pc')!;
  pc.pause = { paused: true, reason: 'manual', detail: 'paused from the tray' };
  assert.match(wakeHeld(r.older.id) ?? '', /pause/i);
  pc.pause = undefined;
  const cfg = (r.agents as unknown as { cfg: { placement?: { hold?: Record<string, string> } } }).cfg;
  cfg.placement = { ...cfg.placement, hold: { pc: 'kept for a person' } };
  assert.match(wakeHeld(r.older.id) ?? '', /kept for a person/);
  cfg.placement = { ...cfg.placement, hold: {} };
  t.mock.method(r.machines, 'isOnline', () => false);
  assert.equal(wakeHeld(r.older.id), 'pc is offline');
});

// w11876: w100528, a timed leg filed for a busy lothlaptop, was started on lothdesktop, built both sides there, was refused by
// that computer's guard, and its report was read as a wait on a portal deploy. Here "pc" stands for lothdesktop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch } from './blockerWatch.ts';
import { auditExclusions, needsUnreasoned, type ExclusionFacts } from './exclusionAudit.ts';
import type { Computer } from './placement.ts';
import { decideTimedPlace, legStartProblem } from './timedAsk.ts';
import { timedRefusalIn } from '../shared/workState.ts';
import type { WorkItem } from '../shared/types.ts';
import { agentsRoomFacts, firstTurn, fixTimedFacts, putRequests, setupOnMachine, startedFor } from './orchestratorsTestKit.ts';

const box = (id: string, maxAgents: number, o: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents, sandboxes: 1, maxSandboxes: 3, freeSandboxes: 1, platform: 'win32', memUsedBytes: 16 * 1024 ** 3, memTotalBytes: 64 * 1024 ** 3, ...o }) as Computer;
/** lothlaptop has both its slots in use; the big computer has room among other work. */
const fleet = (): Computer[] => [box('pc', 20, { live: 6, midTurn: 4 }), box('lothlaptop', 2, { live: 2, midTurn: 2, freeSandboxes: 0 })];
const leg = { for: 'w1', forSession: 'aaaaaaaa', from: 'pc', small: ['lothlaptop'] };
const legRow = (o: Partial<WorkItem> = {}): Partial<WorkItem> & { id: string } => ({ id: 'w2', title: 'Timed leg for w1: belt A/B', status: 'queued', needs: 'game', queuedFor: { at: '2026-12-31T20:00:00.000Z', needs: ['lothlaptop'] }, timedLeg: { ...leg }, ...o });
const REFUSED = 'w2: still open: blocked on FF Factory guard (w1969/w2610) refusing `unity-slot --bench exclusive` on lothdesktop';

async function replay(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await setupOnMachine(t);
  fixTimedFacts(env.o);
  agentsRoomFacts(env.agents, { game: ['pc'] });
  env.agents.places = fleet;
  (env.o as unknown as { d: { deploySha: () => string } }).d.deploySha = () => 'aaa1111';
  const watch = new BlockerWatch({ store: env.store, orchestrators: env.o, portalSha: () => 'aaa1111', checkInPending: (id) => env.agents.waker.pending(id) !== undefined });
  return { ...env, watch };
}

test('w11876: the exclusion audit keeps big computers out of the needs of a timed leg that is not widened', () => {
  const facts = { crashHolds: [], prefs: {}, computers: fleet() } as ExclusionFacts;
  const w = { brief: 'Time it.', notes: [], log: [], ...legRow() } as unknown as WorkItem;
  assert.deepEqual(auditExclusions(w, facts).map((v) => [v.machine, v.keep, v.kind]), [['pc', true, 'subject']]);
  assert.deepEqual(needsUnreasoned(w, ['lothlaptop'], facts), [], 'decide_work queue takes its own computer alone');
  // Widened (w2048), or its wait dropped (w2544): any computer that takes timed runs, as before.
  assert.equal(auditExclusions({ ...w, timedLeg: { ...leg, widened: '2026-12-31T20:30:00.000Z' } }, facts)[0]!.keep, false);
  // Filed for no computer in particular, or any other request: judged as before.
  assert.equal(auditExclusions({ ...w, timedLeg: { ...leg, small: [] } }, facts)[0]!.keep, false);
  assert.equal(auditExclusions({ ...w, timedLeg: undefined }, facts)[0]!.keep, false);
});

test('w11876: a timed leg filed for lothlaptop is not started on a busy big computer, by the dispatcher or by message, and stays Queued', async (t) => {
  const { store, agents, o, dispatcher, call } = await replay(t);
  putRequests(store, [{ id: 'w1', status: 'blocked' }, legRow()]);
  assert.deepEqual(o.timedLegBound(), []);
  const r = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Time it', title: 'w2: timed leg', work_id: 'w2' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /the guard on pc would refuse its timed run \(w11876\).*Leave it Queued for lothlaptop/s);
  const w = store.work.get('w2')!;
  assert.deepEqual([w.status, w.queuedFor?.needs, w.sessionIds], ['queued', ['lothlaptop'], []]);
  agents.places = () => [fleet()[0]!, box('lothlaptop', 2)];
  assert.ok((agents as unknown as { timedOrderProblem: (on: string, w: WorkItem) => string | undefined }).timedOrderProblem('pc', w));
  assert.equal((agents as unknown as { timedOrderProblem: (on: string, w: WorkItem) => string | undefined }).timedOrderProblem('lothlaptop', w), undefined);
});

test('w11876: where a big computer is allowed (widened, or idle), the start and timed_place agree', () => {
  const own = { id: 'w2', small: ['lothlaptop'] };
  assert.match(legStartProblem(own, 'pc', fleet())!, /^w2 is a timed leg/);
  assert.equal(legStartProblem({ ...own, widened: 'widened at 20:30 UTC, w2048' }, 'pc', fleet()), undefined);
  assert.equal(legStartProblem(own, 'lothlaptop', fleet()), undefined);
  assert.equal(legStartProblem(own, 'pc', [box('pc', 20), fleet()[1]!]), undefined, 'an idle computer of any class (w2055)');
  // Started on it while idle; other work came before its worker asked.
  const ask = { here: fleet()[0]!, places: fleet(), now: Date.now() };
  assert.equal(decideTimedPlace({ ...ask, ownLeg: own }).verdict, 'elsewhere');
  assert.equal(decideTimedPlace({ ...ask, ownLeg: { ...own, placedOn: 'pc' } }).verdict, 'here');
});

test('w11876: needs that reach the big computers already are still widened at high priority', async (t) => {
  const { store, o } = await replay(t);
  putRequests(store, [{ id: 'w1', status: 'blocked' }, legRow({ priority: 'high', queuedFor: { at: '2026-12-31T20:00:00.000Z', needs: ['lothlaptop', 'pc'] } })]);
  o.timedLegBound();
  assert.ok(store.work.get('w2')!.timedLeg!.widened);
});

/** The leg as it ran on lothdesktop before this fix: an extra_agent start passes the order, and nothing says FF Factory placed it. */
async function onBig(env: Awaited<ReturnType<typeof replay>>) {
  putRequests(env.store, [{ id: 'w1', status: 'blocked' }, legRow({ status: 'active', queuedFor: undefined })]);
  const s = await startedFor(env, 'w2');
  const { placed: _p, ...rest } = env.store.work.get('w2')!.timedLeg!;
  env.store.work.get('w2')!.timedLeg = rest;
  return s;
}

test('w11876: replay of w100528: "blocked on FF Factory guard ... refusing" puts the leg back in the queue for lothlaptop, not on a deploy', async (t) => {
  const env = await replay(t);
  const { store, watch } = env;
  const { id, info } = await onBig(env);
  Object.assign(info, { lastResult: REFUSED, lastResultAt: new Date().toISOString() });
  await watch.tick();
  await watch.tick();
  const w = store.work.get('w2')!;
  assert.deepEqual([w.status, w.queuedFor?.needs, w.blocked], ['queued', ['lothlaptop'], undefined], w.log.join('\n'));
  assert.ok(!w.sessionIds.includes(id));
  assert.ok(info.placeReleased, 'its sandbox goes to other work');
  assert.equal(w.timedLeg!.misplaced, undefined);
  assert.doesNotMatch(w.log.join('\n'), /blocked on a portal deploy/);
});

test('w11876: timed_place\'s "not here" moves the leg by itself once the turn ends, never mid-turn', async (t) => {
  const env = await replay(t);
  const { store, o } = env;
  const { id, info, h } = await onBig(env);
  const said = await h.timed_place!({ what: 'belt A/B', brief: 'Time it.', request: 'w2' });
  assert.match(said, /FF Factory moves it to lothlaptop by itself once your turn ends/);
  const was = info.status;
  info.status = 'running';
  o.timedLegBound();
  assert.equal(store.work.get('w2')!.status, 'active');
  info.status = was;
  assert.deepEqual(o.timedLegBound(), ['w2']);
  const w = store.work.get('w2')!;
  assert.deepEqual([w.status, w.queuedFor?.needs, w.sessionIds.includes(id)], ['queued', ['lothlaptop'], false]);
  assert.match(w.log.join('\n'), /QUEUED for lothlaptop by FF Factory \(w11876\)/);
});

test('w11876: only a refusal is read so; a real wait on an FF Factory change stays a deploy wait, on a timed leg too', async (t) => {
  assert.equal(timedRefusalIn(REFUSED), true);
  assert.equal(timedRefusalIn('w2: still open: waiting to be moved to lothlaptop for its timed run (w2610)'), true);
  assert.equal(timedRefusalIn('w2: still open: blocked on FF Factory letting lothdesktop grant the exclusive ticket'), false);
  assert.equal(timedRefusalIn('w2: still open: blocked on a portal deploy'), false);
  const env = await replay(t);
  const { info } = await onBig(env);
  await firstTurn(info);
  Object.assign(info, { lastResult: 'w2: still open: blocked on a portal deploy', lastResultAt: new Date().toISOString() });
  await env.watch.tick();
  const w = env.store.work.get('w2')!;
  assert.deepEqual([w.status, w.blocked?.kind], ['blocked', 'deploy']);
});

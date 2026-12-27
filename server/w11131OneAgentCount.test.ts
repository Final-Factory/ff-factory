// w11131: on 2026-12-24 from 16:12:42 to 16:13:18Z seven workers were started on biscuit, whose agent limit is 5. Placement read
// "2 of 5 agents mid-turn" while the send queue said 5 and held the new workers' first messages: two counts of one limit.
// Placement, start_agent and the send check now use one (MachineManager.countLive).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import type { Computer } from './placement.ts';
import type { SessionInfo } from '../shared/types.ts';

const BOXES = ['s1', 's2', 's3', 's4', 's5'];

/** A computer with a free sandbox for every start, whose daemon reports nothing of the turns it is sent. */
async function quietComputer(t: Parameters<typeof setupOnMachine>[0], limit: number) {
  const env = await setupOnMachine(t, {}, { sandboxes: BOXES });
  const { store, machines, sessions, agents, dispatcher, call } = env;
  store.putMachine({ ...store.machines.get('pc')!, agentLimit: limit });
  const inner = machines as unknown as { post: (id: string, msg: { type: string; info?: SessionInfo }, must?: boolean) => void; starting: Map<string, { at: number }>; daemonOnly: Map<string, unknown>; noteCensus(id: string, raw: unknown): void };
  const post = inner.post.bind(machines);
  const sent: string[] = [];
  inner.post = (id, msg, must) => (msg.type === 'send' ? void sent.push(msg.info!.id) : post(id, msg, must));
  putRequests(store, BOXES.map((_, i) => ({ id: `w${i + 1}` })));
  const start = async (n: number) => {
    const r = await call(dispatcher().info, 'start_agent', { sandbox: `pc/s${n}`, prompt: 'Do it', title: `w${n}: work`, work_id: `w${n}` });
    return { ok: !r.isError, text: r.text, id: /Started agent (\w+)/.exec(r.text)?.[1] ?? '' };
  };
  const row = () => (agents as unknown as { placesNow(): Computer[] }).placesNow().find((p) => p.id === 'pc')!;
  const h = (id: string) => sessions.sessions.get(id)!;
  /** The turn the portal sent `id` is over, or was refused, for its daemon. */
  const over = (id: string) => (inner.starting.delete(id), sessions.events.emit('turnEnd', h(id), 'done'));
  return { ...env, inner, sent, start, row, h, over };
}

/** Starts `n` with its first message held in the send queue, as one its sandbox or a full computer holds. */
async function heldStart(env: Awaited<ReturnType<typeof quietComputer>>, n: number) {
  const full = env.sessions.placeFull;
  env.sessions.placeFull = () => '2 agents mid-turn in sandbox pc/s1 (max_agents_per_sandbox 2)';
  const s = await env.start(n);
  env.sessions.placeFull = full;
  assert.equal(s.ok, true, s.text);
  assert.ok(env.sessions.hasQueued(s.id), 'its first message is held');
  return s.id;
}

test('w11131: several starts in a row, before any daemon report, stop at the agent limit', async (t) => {
  const env = await quietComputer(t, 3);
  const got: boolean[] = [];
  const seen: number[] = [];
  let last = '';
  for (let n = 1; n <= 5; n++) {
    seen.push(env.row().midTurn);
    const r = await env.start(n);
    got.push(r.ok);
    last = r.text;
  }
  assert.deepEqual(seen, [0, 1, 2, 3, 3], 'placement counts each start at once');
  assert.deepEqual(got, [true, true, true, false, false]);
  assert.match(last, /w5: pc is at its agent limit \(3 of 3 agents\)\. Leave it Queued/);
  assert.equal(env.sent.length, 3);
  assert.equal(env.sessions.queued().length, 0, 'no worker was started only to wait in the send queue');
  assert.match(env.machines.capFull(env.store.machines.get('pc')!) ?? '', /^3 agents mid-turn/, 'the send check says the same');
});

test('w11131: starts asked at the same moment stop at the limit too', async (t) => {
  const env = await quietComputer(t, 2);
  const all = await Promise.all([1, 2, 3, 4].map((n) => env.start(n)));
  assert.equal(all.filter((r) => r.ok).length, 2, all.map((r) => r.text).join('\n'));
  assert.equal(env.sent.length, 2);
});

test('w11131: a new worker whose first message is held has a seat; its own seat never holds it back', async (t) => {
  const env = await quietComputer(t, 2);
  const first = await env.start(1);
  const held = await heldStart(env, 2);
  assert.equal(env.row().midTurn, 2);
  assert.equal((await env.start(3)).ok, false, 'both seats are taken');
  const m = env.store.machines.get('pc')!;
  assert.match(env.machines.capFull(m) ?? '', /1 of them new, waiting to start/, 'a message sent now goes behind it');
  assert.equal(env.machines.capFull(m, true), undefined, 'the queue itself goes on');
  env.sessions.drain();
  assert.deepEqual(env.sent, [first.id, held], 'the held one went out');
  assert.equal(env.row().midTurn, 2, 'one seat, held or sent');
});

test('w11131: a held worker whose message cannot go keeps no other waiting message back', async (t) => {
  const env = await quietComputer(t, 2);
  const first = await env.start(1);
  env.over(first.id);
  Object.assign(env.h(first.id).info, { turns: 1, status: 'idle' });
  const other = await env.start(2);
  const held = await heldStart(env, 3);
  const full = env.sessions.placeFull!;
  env.sessions.placeFull = (s, queued) => (s.info.id === held ? 'its sandbox is full' : full(s, queued));
  env.sessions.send(first.id, 'go on', 'orchestrator');
  assert.ok(env.sessions.hasQueued(first.id), 'behind the held new worker');
  env.sessions.drain();
  assert.deepEqual(env.sent, [first.id, other.id, first.id], 'it goes in the seat the held one cannot use yet');
});

test('w11131: a seat is given back when the worker stops, fails to start, or is moved', async (t) => {
  const env = await quietComputer(t, 1);
  // A turn sent: refused or ended, or never reported for over 2 minutes.
  const a = await env.start(1);
  assert.equal(env.row().midTurn, 1);
  env.inner.starting.get(a.id)!.at -= 6 * 60_000;
  assert.equal(env.row().midTurn, 0, 'its daemon never reported it');
  env.over(a.id);

  const b = await heldStart(env, 2);
  assert.equal(env.row().midTurn, 1);
  env.h(b).info.releaseDue = { at: new Date().toISOString(), why: 'it was stopped on purpose' };
  assert.equal(env.row().midTurn, 0, 'stopped');
  delete env.h(b).info.releaseDue;
  env.h(b).info.placeReleased = { at: new Date().toISOString() } as never;
  assert.equal(env.row().midTurn, 0, 'its sandbox was released');
  delete env.h(b).info.placeReleased;
  env.h(b).info.machineId = 'elsewhere';
  assert.equal(env.row().midTurn, 0, 'moved to another computer');
  env.h(b).info.machineId = 'pc';
  assert.equal(env.row().midTurn, 1);
  env.sessions.dropQueued(b, 'its request was taken off it');
  assert.equal(env.row().midTurn, 0, 'its message was dropped');
  assert.equal((await env.start(3)).ok, true, 'and the next one starts');
});

test('w11131: standing agents, and agents only the daemon counts, take a seat for placement', async (t) => {
  const env = await quietComputer(t, 3);
  const a = await env.start(1);
  const standing = { ...env.h(a.id).info, id: 'standing1', kind: 'standing', status: 'running', turns: 4, machineSandbox: undefined } as SessionInfo;
  env.sessions.sessions.set('standing1', { info: standing, live: true, stop() {} } as never);
  t.after(() => void env.sessions.sessions.delete('standing1'));
  assert.equal(env.row().midTurn, 2);
  env.inner.noteCensus('pc', { midTurn: [{ id: 'ghost', sandbox: 's4', status: 'running', live: true }, { id: a.id, sandbox: 's1', status: 'running', live: true }] });
  assert.equal(env.row().midTurn, 3, 'the one both count is counted once');
  assert.equal((await env.start(2)).ok, false);
  // The daemon counts a sent one the portal has no report of: its seat stays when the portal's own mark runs out.
  env.inner.starting.get(a.id)!.at -= 6 * 60_000;
  assert.equal(env.row().midTurn, 3);
  env.inner.noteCensus('pc', { midTurn: [] });
  assert.equal(env.row().midTurn, 1, 'gone with its daemon\'s next census');
});

test('w11131: automatic starts planned together stop at the limit; the rest stay Queued and wake no dispatcher', async (t) => {
  const env = await quietComputer(t, 3);
  const run = (n: number, trigger: string) =>
    (env.agents as unknown as { runAutoDispatchPlan(w: unknown, plan: unknown, prompt: string, trigger: string): Promise<string> })
      .runAutoDispatchPlan(env.store.work.get(`w${n}`)!, { decision: 'start', machine: 'pc', sandbox: `pc/s${n}` }, 'Do it', trigger);
  // As at 17:51:06Z on 2026-12-24: one capacity_freed pass plans them all on the one free seat, then runs them in turn.
  assert.equal((await env.start(1)).ok, true, 'one by hand');
  const got: string[] = [];
  for (const n of [2, 3, 4]) got.push(await run(n, 'capacity_freed'));
  assert.deepEqual(got, ['handled', 'handled', 'handled']);
  assert.equal(env.sent.length, 3, 'two of the three started');
  assert.equal(env.store.work.get('w4')!.sessionIds.length, 0, 'w4 has no worker, so any computer may take it');
  assert.equal(env.sessions.queued().length, 0);
  assert.equal(await run(5, 'filed'), 'wake_model', 'one nobody queued yet goes to the dispatcher');
  assert.equal((await env.start(5)).ok, false, 'nor by hand');
  env.over(env.sent[0]);
  assert.equal(await run(4, 'capacity_freed'), 'handled');
  assert.equal(env.sent.length, 4, 'it starts once a slot frees');
});

// w11698 (lothsahn: "Make all the token efficiency improvements urgent"): a notice a sleeping worker can do nothing about
// waits for its next real wake instead of starting a turn. The notice held today is the shared ffu files one (w5197).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { formatHeldNotices, HELD_NOTICES_MARK } from '../shared/heldNotices.ts';
import type { FfuClash } from './ffuOverlap.ts';
import type { WorkItem } from '../shared/types.ts';
import { Store } from './store.ts';
import { firstSaid, LOTH, putRequests, setupOnMachine, startedFor, until, wakeOf } from './orchestratorsTestKit.ts';

const FFU = 'Final-Factory/ffu';
const row = (id: string, o: Partial<WorkItem> = {}) => ({ id, repo: FFU, title: `FFU ${id}`, brief: 'Look work.', ...o });

/** w1's worker on pc/alpha, idle after its first turn; `share(n)` is ffu row w<n> starting on a file w1 edits. */
async function sleeper(t: TestContext) {
  const env = await setupOnMachine(t);
  putRequests(env.store, [row('w1'), row('w2'), row('w3'), row('w4'), row('w9')]);
  const w = await startedFor(env, 'w1');
  await until('idle', () => w.info.status === 'idle');
  type In = { tellFfuShared(w: WorkItem, c: readonly FfuClash[]): void; waker: { schedule(id: string, m: number, n: string): string; fire(id: string, tries: number): void } };
  const inside = env.agents as unknown as In;
  const said = (id = w.id) => env.store.readTranscript(id).flatMap((e) => (e.kind === 'user' ? [e.text] : []));
  const share = async (n: number) => {
    inside.tellFfuShared(env.store.work.get(`w${n}`)!, [{ id: 'w1', what: 'in flight', files: ['crates/ffu-render/src/mesh.wgsl'] } as unknown as FfuClash]);
    await until(`w1's log has w${n}'s notice`, () => env.store.work.get('w1')!.log.some((l) => l.includes(`ffu files shared with w${n} `)));
  };
  const messageWith = async (words: string, id = w.id) => {
    await until(`a message with "${words}"`, () => said(id).some((x) => x.includes(words)));
    return said(id).find((x) => x.includes(words))!;
  };
  return { ...env, ...w, inside, said, share, messageWith, held: (id = w.id) => env.store.sessions.get(id)?.heldNotices ?? [] };
}

test('w11698: asleep on wake_me, shared-file notices start no turn; they go in one block above the check-in', async (t) => {
  const s = await sleeper(t);
  await s.h.wake_me!({ minutes: 60, note: 'look at the bench' });
  await until('asleep', () => !!s.info.wakeAt && s.info.status === 'idle');
  const [before, turns] = [s.said().length, s.info.turns];
  for (const n of [2, 3, 4]) await s.share(n);
  assert.equal(s.held().length, 3);
  assert.equal(s.said().length, before, 'no message went to it');
  assert.deepEqual([s.info.status, s.info.turns, s.sessions.waitingFor(s.id).length], ['idle', turns, 0]);
  assert.ok(s.store.work.get('w1')!.log.some((l) => l.includes(`held for the next wake of ${s.id}`)));

  s.inside.waker.fire(s.id, 0);
  const got = await s.messageWith('look at the bench');
  assert.ok(got.includes(`${HELD_NOTICES_MARK} 3 notices`), got);
  const at = ['w2 just started', 'w3 just started', 'w4 just started', '[end of held notices]', '[wake_me]'].map((x) => got.indexOf(x));
  assert.ok(at.every((x, i) => x > (at[i - 1] ?? -1)), `in order, above the wake: ${at}`);
  assert.equal(s.said().length, before + 1, 'one message, so one turn');
  assert.equal(s.held().length, 0);
  await until('idle again', () => s.info.status === 'idle');
  s.sessions.send(s.id, 'Next.', 'system');
  assert.ok(!(await s.messageWith('Next.')).includes(HELD_NOTICES_MARK), 'told once');
});

test('w11698: asleep on blocked_on, a notice is held; a pull request conflict and a person\'s message wake at once', async (t) => {
  const s = await sleeper(t);
  await s.h.blocked_on!({ requests: ['w9'], what: "w9's merge" });
  assert.equal(s.store.work.get('w1')!.status, 'blocked');
  await until('idle', () => s.info.status === 'idle');
  const before = s.said().length;
  await s.share(2);
  assert.deepEqual([s.held().length, s.said().length], [1, before]);

  assert.ok(s.o.tellPrConflict('w1', { mark: 'conflict abc', text: 'Your pull request conflicts with main.' }));
  const woke = await s.messageWith('conflicts with main');
  assert.ok(woke.startsWith(HELD_NOTICES_MARK) && woke.includes('w2 just started'), woke);
  await until('idle again', () => s.info.status === 'idle');

  await s.share(3);
  s.sessions.send(s.id, 'Stop and tell me where you are.', 'human', undefined, { requestedBy: LOTH });
  const person = await s.messageWith('Stop and tell me');
  assert.ok(person.includes('w3 just started') && person.trimEnd().endsWith('Stop and tell me where you are.'), person);
  assert.match(person, /They are FF Factory's words, not a person's/);
});

test('w11698: a worker nothing will wake gets the notice at once, as before', async (t) => {
  const s = await sleeper(t);
  await s.share(2);
  assert.ok(!(await s.messageWith('w2 just started')).includes(HELD_NOTICES_MARK));
  await until('idle', () => s.info.status === 'idle');
  // Blocked, but on a wait whose end starts the dispatcher, not this worker.
  const w = s.store.work.get('w1')!;
  Object.assign(w, { status: 'blocked', blocked: { kind: 'request', ref: 'w9', what: 'w9', at: new Date().toISOString(), by: 'dispatcher' } });
  s.store.putWork(w);
  await s.share(3);
  await s.messageWith('w3 just started');
  assert.equal(s.held().length, 0);
});

test('w11698: held notices survive a portal restart', async (t) => {
  const s = await sleeper(t);
  await s.h.wake_me!({ minutes: 60, note: 'later' });
  await until('asleep', () => !!s.info.wakeAt && s.info.status === 'idle');
  await s.share(2);
  s.store.flush();
  const kept = new Store(s.dir).sessions.get(s.id)?.heldNotices;
  assert.deepEqual(kept, s.held());
  assert.equal(kept?.[0].work, 'w1');
});

test('w11698: a message its machine refused leaves the notices held, and they go with the retry', async (t) => {
  const s = await sleeper(t);
  await s.h.wake_me!({ minutes: 60, note: 'later' });
  await until('asleep', () => !!s.info.wakeAt && s.info.status === 'idle');
  await s.share(2);
  const block = formatHeldNotices(s.held());
  s.sessions.send(s.id, 'Go on.', 'system');
  assert.equal(s.held().length, 0);
  await until('idle', () => s.info.status === 'idle' && s.said().some((x) => x.includes('Go on.')));
  s.sessions.requeueRefused(s.id, { uuid: 'u1', text: `[updated] New code.\n\n${block}\n\nGo on.`, from: 'system' }, '20 agents mid-turn on pc');
  assert.equal(s.held().length, 1, 'held again');
  assert.equal(s.sessions.waitingFor(s.id)[0].text, '[updated] New code.\n\nGo on.');

  // A send that throws keeps them too.
  s.sessions.dropQueued(s.id, 'test');
  const h = s.sessions.get(s.id);
  const real = h.send;
  h.send = () => {
    throw new Error('refused');
  };
  assert.throws(() => s.sessions.send(s.id, 'Again.', 'system'), /refused/);
  assert.equal(s.held().length, 1);
  h.send = real;
});

test('w11698: the request closes: the notice stays with its worker, goes with a later message, and is in the request\'s log', async (t) => {
  const s = await sleeper(t);
  await s.h.wake_me!({ minutes: 60, note: 'later' });
  await until('asleep', () => !!s.info.wakeAt && s.info.status === 'idle');
  await s.share(2);
  const w = s.store.work.get('w1')!;
  w.status = 'done';
  s.store.putWork(w);
  assert.equal(s.held().length, 1);
  assert.ok(w.log.some((l) => l.includes('w2 just started')));
  s.sessions.send(s.id, 'One more thing.', 'orchestrator', undefined, { requestedBy: LOTH });
  assert.ok((await s.messageWith('One more thing.')).includes('w2 just started'));
});

test('w11698: a fresh session that replaces the sleeper gets its held notices above its first message', async (t) => {
  const s = await sleeper(t);
  s.cfg.worker = { ...s.cfg.worker, freshAfterMergePilotPercent: 100 } as typeof s.cfg.worker;
  await s.h.wake_me!({ minutes: 60, note: 'check the deploy' });
  await until('asleep', () => !!s.info.wakeAt && s.info.status === 'idle');
  await s.share(2);
  const w = s.store.work.get('w1')!;
  w.prs = [{ repo: FFU, number: 12, title: 'w1', state: 'merged', at: new Date().toISOString(), sha: '0123456789abcdef', via: 'line' }];
  s.store.putWork(w);
  assert.equal(s.sessions.send(s.id, 'Deploy check.', 'system'), '', 'taken for a fresh session');
  await until('a fresh session', () => s.store.work.get('w1')!.sessionIds.some((x) => x !== s.id));
  const fresh = s.store.work.get('w1')!.sessionIds.find((x) => x !== s.id)!;
  await until('its first message', () => !!firstSaid(s.store, fresh));
  const first = firstSaid(s.store, fresh);
  assert.ok(first.startsWith(HELD_NOTICES_MARK) && first.includes('w2 just started') && first.includes('Deploy check.'), first);
  assert.deepEqual([s.held(), s.held(fresh)], [[], []]);
  assert.equal(wakeOf(s.agents, fresh)?.note, 'check the deploy');
});

test('w11698: a worker linked in place of one taken off the request inherits its notices; a failed start gives them back', async (t) => {
  const s = await sleeper(t);
  await s.h.wake_me!({ minutes: 60, note: 'later' });
  await until('asleep', () => !!s.info.wakeAt && s.info.status === 'idle');
  await s.share(2);
  const other = await startedFor(s, 'w3');
  assert.equal(s.held().length, 1, "another request's start takes nothing");
  s.o.carryHeld('w1', other.id)();
  assert.equal(s.held().length, 1, 'a second worker beside it takes nothing');
  s.o.moveOff(s.store.work.get('w1')!, s.id, 'test');
  const undo = s.o.carryHeld('w1', other.id);
  assert.deepEqual([s.held().length, s.held(other.id).length], [0, 1]);
  undo();
  assert.deepEqual([s.held().length, s.held(other.id).length], [1, 0]);
  s.o.linkWorker('w1', other.info, 'took it over');
  assert.deepEqual([s.held().length, s.held(other.id).length], [0, 1]);
});

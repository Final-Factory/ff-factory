/** w11567 step 3a: what one portal said is kept apart from another's, and read across them it fails closed. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PortalFacts, Portals } from '../machine/portalFacts.ts';
import type { RpcMessage } from '../machine/portalCalls.ts';
import type { ToDaemon } from './machineProtocol.ts';
import { PASSING_REFUSAL } from './machines.ts';
import type { BenchPriority } from '../shared/types.ts';
import type { ShellBars } from '../shared/workSettings.ts';

type Welcome = Extract<ToDaemon, { type: 'welcome' }>;
const welcome = (ids: string[], more: Record<string, unknown> = {}) =>
  ({ type: 'welcome', sessions: ids.map((id) => ({ id })), maxSessions: 4, ...more }) as unknown as Welcome;
const facts = (scope: string) => {
  const sent: RpcMessage[] = [];
  const link = { up: true };
  const p = new PortalFacts(() => scope, { open: () => link.up, send: (m) => void sent.push(m), mark: () => {} });
  return { p, sent, link };
};
const two = () => {
  const a = facts('hub');
  const b = facts('demo');
  const all = new Portals(a.p);
  all.add(b.p, 'test');
  return { a, b, all };
};
const idle = { here: [], runs: () => false, mayRemove: () => true };

test("one portal's welcome replaces nothing another said", () => {
  const { a, b, all } = two();
  a.p.takeWelcome(welcome(['a1'], { agentLimit: 5, resumable: ['a1'], wakes: { a1: '2026-01-02T00:00:00Z', bad: 'soon' }, saidDone: ['a0'] }), idle);
  b.p.takeWelcome(welcome(['b1'], { agentLimit: 2, resumable: [], wakes: { a1: '2026-01-01T00:00:00Z' } }), idle);
  assert.deepEqual([...all.sessions], ['a1', 'b1']);
  assert.deepEqual([...all.resumable], ['a1']);
  assert.deepEqual([...all.saidDone], ['a0']);
  assert.deepEqual([...all.wakes], [['a1', Date.parse('2026-01-01T00:00:00Z')]]);
  assert.deepEqual([a.p.agentLimit, b.p.agentLimit], [5, 2]);
});

test('across portals, what one has not said is not known', () => {
  const { a, b, all } = two();
  const said = { owners: { a1: {} }, mayReturn: [], timedSent: [] };
  a.p.takeWelcome(welcome(['a1'], said), idle);
  assert.equal(all.welcomed, false);
  b.p.takeWelcome(welcome([]), idle);
  assert.equal(all.welcomed, true);
  for (const k of ['owners', 'ownersAt', 'mayReturn', 'timedSent'] as const) assert.equal(all[k], undefined, k);
  b.p.takeWelcome(welcome([], said), idle);
  for (const k of ['owners', 'ownersAt', 'mayReturn', 'timedSent'] as const) assert.notEqual(all[k], undefined, k);
});

test('a worker one portal lists is no stranger, not removed and not done, whatever another says', () => {
  const { a, b, all } = two();
  b.p.takeWelcome(welcome(['w']), idle);
  const { strange, dropped } = a.p.takeWelcome(welcome([], { removed: ['w', 'gone'], saidDone: ['w', 'gone'] }), { ...idle, here: ['x'], runs: () => true });
  assert.deepEqual([strange, dropped], [['x'], []]);
  assert.deepEqual([...all.removed], ['gone']);
  assert.deepEqual([...all.saidDone], ['gone']);
  assert.deepEqual([...all.strangers], ['x']);
  b.p.takeWelcome(welcome(['w', 'x']), idle);
  assert.deepEqual([...all.strangers], []);
});

test('a welcome names a stranger once, drops what does not run, and removes only what it may', () => {
  const { p } = facts('hub');
  const o = { here: ['runs', 'still', 'kept'], runs: (id: string) => id !== 'still', mayRemove: (id: string) => id !== 'kept' };
  assert.deepEqual(p.takeWelcome(welcome([], { removed: ['kept'] }), o), { strange: ['runs', 'kept'], dropped: ['still'] });
  assert.deepEqual(p.takeWelcome(welcome([]), o), { strange: [], dropped: ['still'] });
  assert.deepEqual(p.takeWelcome(welcome([], { removed: ['runs'] }), o), { strange: [], dropped: ['runs', 'still'] });
  p.takeWelcome(welcome(['runs']), o);
  assert.equal(p.removed.has('runs'), false);
});

test("a tool call waits for its own portal, and another's lost link does not fail it", async () => {
  const { a, b } = two();
  const call = (id: string): RpcMessage => ({ type: 'rpc', id, sessionId: 's', method: 'read_work', args: {} });
  const one = a.p.calls.call(call('1'), 60_000);
  const other = assert.rejects(b.p.calls.call(call('2'), 60_000));
  b.link.up = false;
  b.p.calls.linkDown();
  await other;
  a.p.calls.answer('1', true, 'yes');
  assert.equal(await one, 'yes');
  assert.deepEqual([a.sent.length, b.sent.length], [1, 1]);
});

test('a daemon takes no second portal yet, and a step that names none fails with several', () => {
  const { p } = facts('hub');
  const all = new Portals(p);
  assert.throws(() => all.add(facts('demo').p), /cannot join/);
  assert.throws(() => all.add(facts('hub').p, 'test'), /already/);
  assert.equal(all.only, p);
  assert.equal(all.sessions, p.sessions);
  assert.equal(all.strangers, p.strangers);
  assert.throws(() => two().all.only, /several portals/);
});

test('one id is one worker on a computer: the project that has it first keeps it', () => {
  const { a, b, all } = two();
  const early = all.idTaken(b.p, 'w', 'hub');
  assert.match(early!, PASSING_REFUSAL);
  a.p.takeWelcome(welcome(['w']), idle);
  const taken = all.idTaken(b.p, 'w', undefined);
  assert.match(taken!, /taken .* by a worker of hub/);
  assert.doesNotMatch(taken!, PASSING_REFUSAL);
  assert.equal(all.idTaken(a.p, 'w', 'hub'), undefined);

  assert.equal(all.idTaken(b.p, 'new', undefined), undefined);
  a.p.sentTo.add('new');
  assert.match(all.idTaken(b.p, 'new', undefined)!, /taken/);
});

test('a worker that moved to another portal, or is in both, starts there', () => {
  const { a, b, all } = two();
  a.p.takeWelcome(welcome([]), idle);
  assert.equal(all.idTaken(b.p, 'moved', 'hub'), undefined);
  a.p.takeWelcome(welcome(['both']), idle);
  b.p.takeWelcome(welcome(['both'], { partKnown: ['both'] }), idle);
  assert.equal(all.idTaken(b.p, 'both', 'hub'), undefined);
  assert.equal(all.idTaken(a.p, 'both', 'hub'), undefined);
});

test("each portal's bench words stay its own; together a bar of either holds and the main one's words win", () => {
  const { a, b, all } = two();
  const bench = () => all.bench;
  assert.equal(bench(), undefined);
  const mark = (priority: string) => ({ priority }) as unknown as BenchPriority;
  b.p.bench = { sessions: { b1: mark('high') }, sent: { singleWorker: true, workBars: { noPlayers: { why: 'demo' } } as unknown as ShellBars } };
  assert.equal(bench(), b.p.bench);
  a.p.bench = { sessions: { a1: mark('low') }, sent: { singleWorker: false } };
  assert.deepEqual(bench()?.sessions, { a1: mark('low'), b1: mark('high') });
  assert.deepEqual(bench()?.sent, { singleWorker: false, workBars: { noPlayers: { why: 'demo' } } });
  a.p.bench = { sessions: {}, sent: { workBars: { noPlayers: { why: 'hub' } } as unknown as ShellBars } };
  assert.deepEqual(bench()?.sent.workBars, { noPlayers: { why: 'hub' } });
  assert.deepEqual(Object.keys(bench()!.sessions), ['b1'], "the main portal's new list drops nothing of the other's");
});

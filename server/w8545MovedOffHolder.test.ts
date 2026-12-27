import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupOnMachine, until, BEN } from './orchestratorsTestKit.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';
import { onRequest } from '../shared/blockers.ts';
import { handedAway } from './ledgerRules.ts';

/**
 * w8545: w8487's log, 2026-12-05/06 UTC.
 * - 23:40 beast went offline; w8487 moved from worker c25439db (beast/agent8) to a new worker 1d9bd364 (m3/agent12).
 * - 00:00 a message_agent with work_id w8487 for c25439db ("Stand down: push w8487 work, moved to m3") read as unrelated and
 *   started a NEW session 454c2019 in beast/agent8, linked to w8487.
 * - The w2079 move of 1d9bd364 (m3 at its agent cap) then took w8487 off it: "its worker 454c2019 works on it".
 * - 00:02 454c2019 ended "still open: handed to worker 1d9bd364 on m3": nobody held w8487 for 3 h.
 * The fix: that message never starts a session while another worker holds the request.
 */

const OLD = '2026-12-05T22:19:00.000Z';

/** A worker of another request. */
function otherWorker(store: { putSession: (s: SessionInfo) => void }): SessionInfo {
  const s: SessionInfo = { id: 'eeee5555', kind: 'worker', title: 'w2: Other', status: 'idle', permissionMode: 'default', createdAt: OLD, lastActivityAt: new Date().toISOString(), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', machineSandbox: 'gamma' };
  store.putSession(s);
  return s;
}

/** Mark `id` as w1's rescue session, as Agents.startFreshSession does for a message to a worker w1 was moved off. */
function rescue(store: { work: Map<string, WorkItem>; putWork: (w: WorkItem) => void }, id: string) {
  const w = store.work.get('w1')!;
  w.rescueSessions = { ...w.rescueSessions, [id]: new Date().toISOString() };
  store.putWork(w);
}

async function started(t: Parameters<typeof setupOnMachine>[0]) {
  const kit = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { sessions, dispatcher, chat, call } = kit;
  await call(chat(BEN).info, 'request_work', { title: 'FFU crafting window', brief: 'Labelled tabs.' });
  const r = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Build the crafting window', title: 'Crafting window', work_id: 'w1' });
  const a = /Started agent (\w+)/.exec(r.text)![1]!;
  await until('the first worker idle', () => sessions.get(a).info.status === 'idle');
  return { ...kit, a };
}

test('w8545: message_agent with work_id for a worker the request moved off, while another worker holds it, starts no session and says where it goes', async (t) => {
  const { store, o, dispatcher, call, a } = await started(t);
  // 23:40: its computer went offline and the request moved to a new worker on another computer.
  const w1 = store.work.get('w1')!;
  o.moveOff(w1, a, 'moved to m3: beast offline (w2544)');
  store.putWork(w1);
  const b: SessionInfo = { id: 'b0b0b0b0', kind: 'worker', title: 'w1: Crafting window', status: 'idle', permissionMode: 'default', createdAt: OLD, lastActivityAt: new Date().toISOString(), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'm3', machineSandbox: 'agent12' };
  store.putSession(b);
  o.linkWorker('w1', b, 'moved from beast (w2544)');
  const before = [...store.sessions.keys()].length;

  // 00:00: the dispatcher tells the old worker to stand down, with the work_id.
  const r = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down: push your w1 work, it moved to m3.', work_id: 'w1', title: 'Stand down: push w1 work, moved to m3' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, new RegExp(`w1 was moved off worker ${a} .* its worker b0b0b0b0 in m3/agent12 holds it now \\(w8545\\)`));
  assert.match(r.text, /message_agent session_id "b0b0b0b0" with work_id "w1"/);
  assert.match(r.text, new RegExp(`stop_agent ${a}`));
  assert.equal([...store.sessions.keys()].length, before, 'no new session');
  assert.deepEqual(store.work.get('w1')!.sessionIds, ['b0b0b0b0'], 'w1 stays with its current worker');
  assert.match(store.work.get('w1')!.log.join('\n'), new RegExp(`a message_agent for its old worker ${a} with work_id w1 was not delivered \\(w8545\\).*worker b0b0b0b0 holds it`));

  // Sent without work_id, it reaches the old worker and takes nothing.
  const plain = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down: push your w1 work, it moved to m3.', for_user: BEN.userId });
  assert.notEqual(plain.isError, true, plain.text);
  assert.deepEqual(store.work.get('w1')!.sessionIds, ['b0b0b0b0'], 'w1 still with b0b0b0b0');
});

test('w8545 review: after a session "new" restart in the same sandbox, a stand-down for the old worker with work_id is refused and names the restarted worker', async (t) => {
  const { store, sessions, dispatcher, call, a } = await started(t);
  const fresh = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Start again on w1 from its PR.', work_id: 'w1', title: 'Crafting window', session: 'new', session_reason: 'its session hit a usage limit' });
  assert.notEqual(fresh.isError, true, fresh.text);
  const b = store.work.get('w1')!.sessionIds.find((id) => id !== a)!;
  assert.ok(b, `a restarted worker: ${fresh.text}`);
  await until('the restarted worker idle', () => sessions.get(b)?.info.status === 'idle');
  const before = [...store.sessions.keys()].length;

  const r = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down.', work_id: 'w1', title: 'Stand down' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, new RegExp(`its worker ${b} in pc/alpha holds it now \\(w8545\\)`));
  assert.equal([...store.sessions.keys()].length, before, 'no third session');
  assert.ok(store.work.get('w1')!.sessionIds.includes(b), 'w1 stays with the restarted worker');
});

test('w8545: with no other worker on the request, message_agent with work_id for the worker it moved off still starts it again', async (t) => {
  const { store, o, dispatcher, call, a } = await started(t);
  const w1 = store.work.get('w1')!;
  o.moveOff(w1, a, 'moved off: its computer went offline (w2544)');
  store.putWork(w1);
  const r = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Go on with w1.', work_id: 'w1', title: 'Crafting window' });
  assert.notEqual(r.isError, true, r.text);
  assert.doesNotMatch(r.text, /w8545/);
  const after = store.work.get('w1')!;
  assert.ok(after.sessionIds.some((id) => onRequest(after, id) && store.sessions.get(id)?.kind === 'worker'), `a worker on w1 again: ${r.text} | ${after.log.join('\n')}`);
  assert.ok(!store.work.get('w1')!.log.some((l) => /w8545/.test(l)), store.work.get('w1')!.log.join('\n'));
  // The session it started is w1's only worker, so it is not marked: delegation wording never takes w1 off it (w8545 review 7).
  const fresh = after.sessionIds.find((id) => id !== a && onRequest(after, id))!;
  assert.equal(after.rescueSessions, undefined, `nothing marked: ${JSON.stringify(after.rescueSessions)}`);
  const { id: other } = otherWorker(store);
  o.workerTurnEnded(store.sessions.get(fresh)!, `w1: still open: passed to worker ${other} to run the Mac build; I merge after`);
  assert.equal(onRequest(store.work.get('w1')!, fresh), true, 'the only worker keeps w1');
});

test('w8545 review: in the 00:02 state (the stand-down session handed it to the worker it moved to, both off it), message_agent with work_id for that worker is not refused for the stand-down session', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await started(t);
  // 1d9bd364 in the log: the worker w1 moved to, started in beta.
  const w1 = store.work.get('w1')!;
  o.moveOff(w1, a, 'moved off: its computer went offline (w2544)');
  store.putWork(w1);
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Go on with the crafting window', title: 'Crafting window', work_id: 'w1' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('the moved worker idle', () => sessions.get(b).info.status === 'idle');
  // 454c2019 in the log: the stand-down session in the old sandbox, linked; then w1 is taken off b, and 454c2019 reports.
  const s: SessionInfo = { id: '454c2019', kind: 'worker', title: 'w1: Stand down', status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: new Date().toISOString(), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', machineSandbox: 'alpha' };
  store.putSession(s);
  o.linkWorker('w1', s, 'started worker 454c2019');
  rescue(store, s.id);
  await new Promise((res) => setTimeout(res, 20)); // the w2079 move comes after its link (about 40 s in w8487's log)
  const w = store.work.get('w1')!;
  o.moveOff(w, b, 'not moved (w2079): its worker 454c2019 works on it');
  store.putWork(w);
  // Its report, kept as every worker's turn report is: the hand-over takes the stand-down session off w1.
  o.workerTurnEnded(store.sessions.get('454c2019')!, `Stood down.\n\nw1: still open: handed to worker ${b} on m3`);
  assert.equal(onRequest(store.work.get('w1')!, '454c2019'), false, 'the stand-down session let w1 go');
  assert.match(store.work.get('w1')!.log.join('\n'), new RegExp(`taken off worker 454c2019: its report handed it to worker ${b} \\(w8545\\)`));

  const r = await call(dispatcher().info, 'message_agent', { session_id: b, text: 'Go on with w1: it is yours.', work_id: 'w1', title: 'Crafting window' });
  assert.doesNotMatch(r.text, /w8545/, r.text);
  assert.notEqual(r.isError, true, r.text);
  const after = store.work.get('w1')!;
  assert.ok(after.sessionIds.some((id) => id !== '454c2019' && onRequest(after, id)), `a worker other than the stand-down session on w1: ${r.text}`);
});

test('w8545 review 3: once the stand-down session handed the request on, it never counts again: start_agent places it, and putting the handed-to worker back leaves nothing for the w2079 move to take it off for', async (t) => {
  const kit = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta', 'gamma'] });
  const { sessions, dispatcher, chat, call, store, o, agents } = kit;
  await call(chat(BEN).info, 'request_work', { title: 'FFU crafting window', brief: 'Labelled tabs.' });
  const r = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Build', title: 'Crafting window', work_id: 'w1' });
  const a = /Started agent (\w+)/.exec(r.text)![1]!;
  await until('a idle', () => sessions.get(a).info.status === 'idle');
  let w = store.work.get('w1')!;
  o.moveOff(w, a, 'moved off: its computer went offline (w2544)');
  store.putWork(w);
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Go on', title: 'Crafting window', work_id: 'w1' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  // a plays the stand-down session: on w1 again, live and idle in alpha; the w2079 move takes w1 off b; a reports.
  await new Promise((res) => setTimeout(res, 20));
  o.linkWorker('w1', store.sessions.get(a)!, 'started worker (stand-down)');
  rescue(store, a);
  await new Promise((res) => setTimeout(res, 20)); // the w2079 move comes after its link (about 40 s in w8487's log)
  w = store.work.get('w1')!;
  o.moveOff(w, b, 'not moved (w2079): its worker a works on it');
  store.putWork(w);
  o.workerTurnEnded(store.sessions.get(a)!, `Stood down.\n\nw1: still open: handed to worker ${b} on m3`);
  assert.equal(onRequest(store.work.get('w1')!, a), false);
  assert.equal(handedAway(store.work.get('w1')!)?.to, b, 'the ledger cleanup sees nobody holding it');
  // The notice's first remedy: start_agent with its work_id is not refused for the stand-down session.
  const fresh = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/gamma', prompt: 'Go on with w1', title: 'Crafting window', work_id: 'w1' });
  assert.doesNotMatch(fresh.text, new RegExp(`already has worker ${a}`), fresh.text);
  assert.notEqual(fresh.isError, true, fresh.text);
  const c = /Started agent (\w+)/.exec(fresh.text)![1]!;
  await until('c idle', () => sessions.get(c).info.status === 'idle');
  await call(dispatcher().info, 'stop_agent', { session_id: c });
  // The other remedy: link b back. The stand-down session (still live in alpha) is no reason to take w1 off b again.
  const l = await call(dispatcher().info, 'decide_work', { id: 'w1', action: 'link', note: 'It is yours again.', session_ids: [b], title: 'Crafting window' });
  assert.notEqual(l.isError, true, l.text);
  const w2 = store.work.get('w1')!;
  assert.equal(onRequest(w2, b), true);
  const ag = agents as unknown as { otherWorkerOn: (w: unknown, i: unknown, l?: boolean) => string | undefined };
  const other = ag.otherWorkerOn(w2, store.sessions.get(b)!, true);
  assert.ok(!other || !other.includes(a), `otherWorkerOn names the stand-down session: ${other}`);
});

test('w8545 review 4: the worker holding a moved request that tells how it reached it ("handed over to me from worker X") keeps it', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await started(t);
  const w = store.work.get('w1')!;
  o.moveOff(w, a, 'moved off: its computer went offline (w2544)');
  store.putWork(w);
  await new Promise((res) => setTimeout(res, 20));
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Go on', title: 'Crafting window', work_id: 'w1' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  o.workerTurnEnded(store.sessions.get(b)!, `Tabs labelled.\n\nw1: still open: handed over to me from worker ${a} after beast went offline; CI next`);
  const after = store.work.get('w1')!;
  assert.equal(onRequest(after, b), true, after.log.join('\n'));
  assert.equal(handedAway(after), undefined, 'the ledger cleanup sees its holder');
  o.workerTurnEnded(store.sessions.get(b)!, `w1: still open: handed to worker ${a} earlier (beast offline), now CI`);
  assert.equal(onRequest(store.work.get('w1')!, b), true, 'X moved off before b was put on it: no hand-over');
  assert.equal(handedAway(store.work.get('w1')!), undefined);
});

test('w8545 (w8500): a stand-down session that says "moved to worker X" lets the request go, so X\'s DONE closes it', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await started(t);
  // 23:40: w8500 moved from its worker (here a) to e85161c5 (here b) on m3.
  const w = store.work.get('w1')!;
  o.moveOff(w, a, 'moved to m3: beast offline (w2544)');
  store.putWork(w);
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Go on', title: 'Crafting window', work_id: 'w1' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  // 00:00: a stand-down session (1972c6ad, here a again) was put on w1 beside b, which stayed on it.
  await new Promise((res) => setTimeout(res, 20));
  o.linkWorker('w1', store.sessions.get(a)!, 'started worker (stand-down)');
  rescue(store, a);
  assert.equal(onRequest(store.work.get('w1')!, b), true);
  // 00:01: it pushed nothing and said so.
  o.workerTurnEnded(store.sessions.get(a)!, `I've stood down; nothing was unpushed.\n\nw1: still open: moved to worker ${b} on m3; this BEAST session is standing down`);
  assert.equal(onRequest(store.work.get('w1')!, a), false, 'the stand-down session let w1 go');
  assert.equal(onRequest(store.work.get('w1')!, b), true, 'b keeps w1');
  assert.equal(handedAway(store.work.get('w1')!), undefined, 'b holds it: nothing to flag');
  // 05:11: b's DONE closes w1, with no "still on it" for the stand-down session.
  o.workerTurnEnded(store.sessions.get(b)!, 'Merged on green.\n\nDONE: w1\nLearned: nothing new');
  const after = store.work.get('w1')!;
  assert.doesNotMatch(after.log.join('\n'), /still on it/, after.log.join('\n'));
  assert.equal(after.status, 'done', after.log.slice(-5).join('\n'));
});

test('w8545 review 5: a worker that hands to a worker put on the request after it keeps it; text after the id that makes it a guess or a plan is no hand-over', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await started(t);
  // b is put on w1 after a (a reviewer, say): a writing that it handed w1 to b is not a stand-down.
  await new Promise((res) => setTimeout(res, 20));
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Review', title: 'Crafting window', work_id: 'w1', another_worker: 'w8545 test: a reviewer worker' });
  const b = /Started agent (\w+)/.exec(r0.text)?.[1];
  assert.ok(b, r0.text);
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  for (const said of [`handed to worker ${b}`, `passed to worker ${b} for review; I merge after its PASS`, `handed to worker ${b} once its computer is back`, `handed to worker ${b}? not sure`, `moved to ${b}'s branch`]) {
    o.workerTurnEnded(store.sessions.get(a)!, `w1: still open: ${said}`);
    assert.equal(onRequest(store.work.get('w1')!, a), true, said);
  }
});

test('w8545 review 5: the holder\'s DONE first, then the stand-down\'s hand-over, closes the request at once', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await started(t);
  const w = store.work.get('w1')!;
  o.moveOff(w, a, 'moved to m3: beast offline (w2544)');
  store.putWork(w);
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Go on', title: 'Crafting window', work_id: 'w1' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  await new Promise((res) => setTimeout(res, 20));
  o.linkWorker('w1', store.sessions.get(a)!, 'started worker (stand-down)');
  rescue(store, a);
  o.workerTurnEnded(store.sessions.get(b)!, 'Merged on green.\n\nDONE: w1\nLearned: nothing new');
  assert.match(store.work.get('w1')!.log.join('\n'), new RegExp(`still on it: ${a}`), 'held open by the stand-down session');
  o.workerTurnEnded(store.sessions.get(a)!, `Stood down.\n\nw1: still open: moved to worker ${b} on m3; standing down`);
  assert.equal(store.work.get('w1')!.status, 'done', store.work.get('w1')!.log.slice(-4).join('\n'));
});

test('w8545 review 5: a stand-down session linked after the worker it hands to had left lets the request go, and the ledger cleanup flags it', async (t) => {
  const { store, o, a } = await started(t);
  const w = store.work.get('w1')!;
  // X (here a) was moved off and the request handed back to the queue; then a stand-down session s was put on it.
  o.moveOff(w, a, 'moved to m3: beast offline (w2544)');
  store.putWork(w);
  await new Promise((res) => setTimeout(res, 20));
  const s: SessionInfo = { id: '5d5d5d5d', kind: 'worker', title: 'w1: Stand down: push w1 work, moved to m3', status: 'idle', permissionMode: 'default', createdAt: OLD, lastActivityAt: new Date().toISOString(), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', machineSandbox: 'alpha' };
  store.putSession(s);
  o.linkWorker('w1', s, 'started worker (stand-down)');
  rescue(store, s.id);
  o.workerTurnEnded(store.sessions.get(s.id)!, `Nothing was unpushed.\n\nw1: still open: handed to worker ${a} on m3`);
  const after = store.work.get('w1')!;
  assert.equal(onRequest(after, s.id), false, after.log.slice(-3).join('\n'));
  assert.equal(handedAway(after)?.to, a, 'nobody holds it: the cleanup flags it');
});

test('w8545 review 6: a worker placed any other way keeps its request whatever its report says, after a message, beside a helper\'s DONE, or with "stand down" in its title', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await started(t);
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Help', title: 'Crafting window', work_id: 'w1', another_worker: 'w8545 test: a helper worker' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  // P2: b said DONE for its part; a is sent a message (its link time moves past b's) and reports a hand-over to b.
  o.workerTurnEnded(store.sessions.get(b)!, 'Tests rerun.\n\nDONE: w1\nLearned: nothing new');
  const m = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Merge when ready.', work_id: 'w1', title: 'Crafting window' });
  assert.notEqual(m.isError, true, m.text);
  await until('a idle', () => sessions.get(a).info.status === 'idle');
  o.workerTurnEnded(store.sessions.get(a)!, `w1: still open: passed to worker ${b} to rerun the tests on beta; I merge after`);
  assert.equal(onRequest(store.work.get('w1')!, a), true, 'P1/P2: a keeps w1 after a message');
  assert.notEqual(store.work.get('w1')!.status, 'done', 'P2: w1 is not closed on b\'s partial DONE');
  // P3: a title that says "stand down" for another reason.
  store.putSession({ ...store.sessions.get(a)!, title: 'w1: Turrets stand down at ceasefire' });
  o.workerTurnEnded(store.sessions.get(a)!, `w1: still open: handed to worker ${b} for the Mac build; I merge after`);
  assert.equal(onRequest(store.work.get('w1')!, a), true, 'P3: a keeps w1');
});

test('w8545 review 6: a rescue session still on the request, before its report, neither makes the w2079 move take it off its worker nor stands as the holder a message is refused for', async (t) => {
  const kit = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { sessions, dispatcher, chat, call, store, o, agents } = kit;
  await call(chat(BEN).info, 'request_work', { title: 'FFU crafting window', brief: 'Labelled tabs.' });
  const r = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Build', title: 'Crafting window', work_id: 'w1' });
  const a = /Started agent (\w+)/.exec(r.text)![1]!;
  await until('a idle', () => sessions.get(a).info.status === 'idle');
  let w = store.work.get('w1')!;
  o.moveOff(w, a, 'moved off: its computer went offline (w2544)');
  store.putWork(w);
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Go on', title: 'Crafting window', work_id: 'w1' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  // a plays the rescue session: on w1 again, live and idle in alpha, marked, with no report yet.
  o.linkWorker('w1', store.sessions.get(a)!, 'started worker (stand-down)');
  rescue(store, a);
  w = store.work.get('w1')!;
  const ag = agents as unknown as { otherWorkerOn: (w: unknown, i: unknown, l?: boolean) => string | undefined };
  assert.equal(ag.otherWorkerOn(w, store.sessions.get(b)!, true), undefined, 'the w2079 move does not count the rescue session');
  assert.match(ag.otherWorkerOn(w, store.sessions.get(b)!) ?? '', new RegExp(a), 'outside the move decision it is still a worker at work');
  // b taken off anyway (as the w2079 move did before the fix): a message for b is not refused for the rescue session.
  o.moveOff(w, b, 'not moved (w2079): its worker a works on it');
  store.putWork(w);
  const m = await call(dispatcher().info, 'message_agent', { session_id: b, text: 'Go on with w1: it is yours.', work_id: 'w1', title: 'Crafting window' });
  assert.doesNotMatch(m.text, /w8545/, m.text);
  assert.notEqual(m.isError, true, m.text);
});

test('w8545 review 7 (w8500 by the real route): beside a worker that said DONE for its part while its PR is open, a message for the worker w1 moved off starts a marked session; its "moved to worker X" report lets w1 go, so the merge closes it', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await started(t);
  const w = store.work.get('w1')!;
  o.moveOff(w, a, 'moved to m3: beast offline (w2544)');
  store.putWork(w);
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Go on', title: 'Crafting window', work_id: 'w1' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  // Its PR still open, so its DONE leaves w1 open (said DONE for its part).
  const held = store.work.get('w1')!;
  held.prs = [{ repo: 'Final-Factory/ff-factory', number: 9, state: 'open' }] as WorkItem['prs'];
  store.putWork(held);
  o.workerTurnEnded(store.sessions.get(b)!, 'PR #9 is green.\n\nDONE: w1\nLearned: nothing new');
  assert.notEqual(store.work.get('w1')!.status, 'done');
  const m = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down: w1 moved to m3.', work_id: 'w1', title: 'Crafting window' });
  assert.notEqual(m.isError, true, m.text);
  const after = store.work.get('w1')!;
  const s = Object.keys(after.rescueSessions ?? {})[0];
  assert.ok(s && onRequest(after, s), `a marked session on w1: ${m.text} | ${JSON.stringify(after.rescueSessions)}`);
  await until('s idle', () => sessions.get(s).info.status === 'idle');
  o.workerTurnEnded(store.sessions.get(s)!, `Stood down; nothing pushed.\n\nw1: still open: moved to worker ${b} on m3`);
  assert.equal(onRequest(store.work.get('w1')!, s), false, 'the rescue session let w1 go');
  const merged = store.work.get('w1')!;
  merged.prs = [{ repo: 'Final-Factory/ff-factory', number: 9, state: 'merged' }] as WorkItem['prs'];
  store.putWork(merged);
  o.recheckDone('w1', 'its PR merged');
  assert.equal(store.work.get('w1')!.status, 'done', store.work.get('w1')!.log.slice(-4).join('\n'));
});

test('w8545 review 7: a rescue session with a check-in pending keeps the request when it hands to a worker of another request, or its line is a guess or a plan; a link clears its mark, a message does not (w8661)', async (t) => {
  const { store, o, sessions, dispatcher, call, a, agents } = await started(t);
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Review', title: 'Crafting window', work_id: 'w1', another_worker: 'w8545 test: a reviewer worker' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  await call(dispatcher().info, 'stop_agent', { session_id: b });
  rescue(store, a);
  agents.waker.schedule(a, 30, 'look at the A/B'); // w8661: something of its own pending, so only the wording counts
  const { id: other } = otherWorker(store);
  for (const said of [`passed to worker ${other} to run the timed A/B; I merge after`, `passed to worker ${b} for review; I merge after its PASS`, `handed to worker ${b} once its computer is back`, `handed to worker ${b}? not sure`, `moved to ${b}'s branch`, `passed to worker ${b} to rerun the Mac tests on beta; I merge after`, `moved to worker ${b} on m3 but it never picked the fix up, so I keep it and push the fix next turn`, `handed to worker ${b} and back to me after its review`]) {
    o.workerTurnEnded(store.sessions.get(a)!, `w1: still open: ${said}`);
    assert.equal(onRequest(store.work.get('w1')!, a), true, said);
  }
  const l = await call(dispatcher().info, 'decide_work', { id: 'w1', action: 'link', note: 'Yours.', session_ids: [a], title: 'Crafting window' });
  assert.notEqual(l.isError, true, l.text);
  assert.equal(store.work.get('w1')!.rescueSessions?.[a], undefined, 'a link clears the mark');
  await until('a idle', () => sessions.get(a).info.status === 'idle');
  o.workerTurnEnded(store.sessions.get(a)!, `w1: still open: handed to worker ${b}`);
  assert.equal(onRequest(store.work.get('w1')!, a), true, 'unmarked: it keeps w1');
});

// ---- w8661: the mark on every stand-down route, kept until a deliberate give-back ----

/** w1 moved off a; b took it, said DONE for its part while PR 9 is open (the w8500 shape: nobody with work left holds it). */
async function doneBeside(t: Parameters<typeof setupOnMachine>[0]) {
  const kit = await started(t);
  const { store, o, sessions, dispatcher, call, a } = kit;
  const w = store.work.get('w1')!;
  o.moveOff(w, a, 'moved to m3: beast offline (w2544)');
  store.putWork(w);
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Go on', title: 'Crafting window', work_id: 'w1' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  const held = store.work.get('w1')!;
  held.prs = [{ repo: 'Final-Factory/ff-factory', number: 9, state: 'open' }] as WorkItem['prs'];
  store.putWork(held);
  o.workerTurnEnded(store.sessions.get(b)!, 'PR #9 is green.\n\nDONE: w1\nLearned: nothing new');
  assert.notEqual(store.work.get('w1')!.status, 'done');
  return { ...kit, b };
}

test('w8661 item 1 and 6: the same-sandbox route (the old session resumed in place) marks it as the rescue session and says so in the log', async (t) => {
  const { store, sessions, dispatcher, call, a, b } = await doneBeside(t);
  const m = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down: w1 moved to m3.', work_id: 'w1', title: 'Crafting window', session: 'same', session_reason: 'its own request, moved off it' });
  assert.notEqual(m.isError, true, m.text);
  assert.match(m.text, /Same session/, m.text);
  const w = store.work.get('w1')!;
  assert.equal(onRequest(w, a), true, 'a is back on w1');
  assert.ok(w.rescueSessions?.[a], `a marked: ${JSON.stringify(w.rescueSessions)}`);
  assert.equal(w.rescueSessions?.[b], undefined, 'the real worker is not marked');
  assert.match(w.log.join('\n'), new RegExp(`worker ${a} is marked as w1's rescue session \\(w8545\\): the same session`));
  await until('a idle', () => sessions.get(a).info.status === 'idle');
});

test('w8661 item 6: the new-session route logs the mark too', async (t) => {
  const { store, dispatcher, call, a } = await doneBeside(t);
  const m = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down: w1 moved to m3.', work_id: 'w1', title: 'Crafting window', session: 'new', session_reason: 'a stand-down' });
  assert.notEqual(m.isError, true, m.text);
  const w = store.work.get('w1')!;
  const s = Object.keys(w.rescueSessions ?? {})[0];
  assert.ok(s, m.text);
  assert.match(w.log.join('\n'), new RegExp(`worker ${s} is marked as w1's rescue session \\(w8545\\): a new session started by a message for worker ${a}`));
});

test('w8661 item 2: a second stand-down message with work_id to a marked session keeps its mark; decide_work link clears it', async (t) => {
  const { store, sessions, dispatcher, call, a } = await doneBeside(t);
  await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down.', work_id: 'w1', title: 'Crafting window', session: 'same', session_reason: 'its own request' });
  await until('a idle', () => sessions.get(a).info.status === 'idle');
  assert.ok(store.work.get('w1')!.rescueSessions?.[a], 'marked');
  const m = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down, again: push nothing.', work_id: 'w1', title: 'Crafting window' });
  assert.notEqual(m.isError, true, m.text);
  assert.ok(store.work.get('w1')!.rescueSessions?.[a], 'a second message is no give-back: still marked');
  await until('a idle again', () => sessions.get(a).info.status === 'idle');
  const l = await call(dispatcher().info, 'decide_work', { id: 'w1', action: 'link', note: 'Yours now.', session_ids: [a], title: 'Crafting window' });
  assert.notEqual(l.isError, true, l.text);
  assert.equal(store.work.get('w1')!.rescueSessions?.[a], undefined, 'a link gives it back');
});

test('w8661 item 3: a merge keeps the mark on the request it merges into, but never marks a worker that request placed itself', async (t) => {
  const { store, o, call, chat, a } = await started(t);
  await call(chat(BEN).info, 'request_work', { title: 'Crafting window again', brief: 'Same thing.' });
  rescue(store, a);
  const q = store.work.get('w1')!;
  q.status = 'queued'; // merge takes a request not under way
  store.putWork(q);
  o.decide({ id: 'w1', action: 'merge', into: 'w2', note: 'it repeats w2 (test)' });
  const t2 = store.work.get('w2')!;
  assert.ok(t2.sessionIds.includes(a), 'a came with w1');
  assert.ok(t2.rescueSessions?.[a], `the mark came with it: ${JSON.stringify(t2.rescueSessions)}`);
  // A worker w2 linked itself keeps holding it, whatever w1 said of it.
  const x = store.work.get('w1')!;
  x.rescueSessions = { [a]: new Date().toISOString() };
  const t3 = store.work.get('w2')!;
  t3.rescueSessions = undefined;
  t3.links = { ...t3.links, [a]: { at: new Date().toISOString(), how: 'sent' } };
  store.putWork(t3);
  x.status = 'queued';
  store.putWork(x);
  o.decide({ id: 'w1', action: 'merge', into: 'w2', note: 'again (test)' });
  assert.equal(store.work.get('w2')!.rescueSessions?.[a], undefined, 'w2 placed a itself: not marked');
});

test('w8661 item 3: a rescue session moved for room is still one in its new sandbox', async (t) => {
  const { store, agents, a } = await started(t);
  rescue(store, a);
  const ag = agents as unknown as { startMoved: (info: SessionInfo, w: WorkItem, to: string, why: string, hold: string, branch: string | undefined, lead: string | undefined, hb: { machine: string; sandbox?: string; why: string; note: string; how: string; to?: string }) => Promise<string> };
  const said = await ag.startMoved(store.sessions.get(a)!, store.work.get('w1')!, 'pc', 'no room (test)', 'its computer is full', undefined, undefined, { machine: 'pc', sandbox: 'alpha', why: 'no room (test)', note: 'moved', how: 'by FF Factory', to: 'pc' });
  const w = store.work.get('w1')!;
  const s = w.sessionIds.find((id) => id !== a && onRequest(w, id));
  assert.ok(s, `a new session on w1: ${said}`);
  assert.equal(onRequest(w, a), false, 'the old one is off w1');
  assert.ok(w.rescueSessions?.[s!], `the new session is marked: ${JSON.stringify(w.rescueSessions)}`);
});

test('w8661 item 4: a message forwarded from a worker w1 moved off goes to its real worker, never to a newer rescue session', async (t) => {
  const { store, o, sessions, dispatcher, call, a, agents } = await started(t);
  const w = store.work.get('w1')!;
  o.moveOff(w, a, 'moved to m3 (w2544)');
  store.putWork(w);
  // b is between turns and not live, so heirOf's first pick (one at work) finds nobody and the newest worker on w1
  // decides: without the rescue filter that is the rescue session (PR #2042 review: a live b hid it).
  const b = 'bbbb0004';
  const bi: SessionInfo = { id: b, kind: 'worker', title: 'w1: Crafting window', status: 'idle', permissionMode: 'default', createdAt: OLD, lastActivityAt: new Date().toISOString(), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', machineSandbox: 'beta' };
  store.putSession(bi);
  o.linkWorker('w1', bi, 'started worker bbbb0004');
  const r: SessionInfo = { id: 'resc0001', kind: 'worker', title: 'w1: Stand down', status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: new Date().toISOString(), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', machineSandbox: 'alpha' };
  store.putSession(r);
  o.linkWorker('w1', r, 'started worker resc0001 (stand-down)');
  rescue(store, r.id);
  const ag = agents as unknown as { heirOf: (w: WorkItem, info: SessionInfo) => SessionInfo | undefined };
  assert.equal(ag.heirOf(store.work.get('w1')!, store.sessions.get(a)!)?.id, b);
});

test('w8661 item 5: a rescue session that ends its turn with nothing pending lets the request go whatever its line says, so the real worker\'s DONE closes it; one with a check-in keeps it', async (t) => {
  const { store, o, sessions, dispatcher, call, a, agents } = await doneBeside(t);
  await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down.', work_id: 'w1', title: 'Crafting window', session: 'same', session_reason: 'its own request' });
  await until('a idle', () => sessions.get(a).info.status === 'idle');
  assert.ok(store.work.get('w1')!.rescueSessions?.[a], 'marked');
  // With a check-in of its own pending it keeps w1.
  agents.waker.schedule(a, 30, 'look again');
  o.workerTurnEnded(store.sessions.get(a)!, 'Standing down.\n\nw1: still open: standing down, nothing pushed');
  assert.equal(onRequest(store.work.get('w1')!, a), true, 'a check-in pending: it keeps w1');
  agents.waker.cancel(a);
  // Nothing pending: it lets w1 go, and the merge of PR 9 closes w1 on b's DONE.
  o.workerTurnEnded(store.sessions.get(a)!, 'Standing down.\n\nw1: still open: standing down, nothing pushed');
  assert.equal(onRequest(store.work.get('w1')!, a), false, 'nothing pending: it let w1 go');
  assert.match(store.work.get('w1')!.log.join('\n'), /ended its turn with nothing pending beside worker \w+ \(w8661\)/);
  const merged = store.work.get('w1')!;
  merged.prs = [{ repo: 'Final-Factory/ff-factory', number: 9, state: 'merged' }] as WorkItem['prs'];
  store.putWork(merged);
  o.recheckDone('w1', 'its PR merged');
  assert.equal(store.work.get('w1')!.status, 'done', store.work.get('w1')!.log.slice(-4).join('\n'));
});

test('w8661 item 5: an unmarked worker that ends its turn with nothing pending keeps its request', async (t) => {
  const { store, o, b } = await doneBeside(t);
  const c = 'cccc0001';
  store.putSession({ id: c, kind: 'worker', title: 'w1: Help', status: 'idle', permissionMode: 'default', createdAt: OLD, lastActivityAt: new Date().toISOString(), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', machineSandbox: 'gamma' });
  o.linkWorker('w1', store.sessions.get(c)!, 'started worker cccc0001');
  o.workerTurnEnded(store.sessions.get(c)!, 'Looked.\n\nw1: still open: standing down');
  assert.equal(onRequest(store.work.get('w1')!, c), true, 'not marked: it keeps w1');
  assert.ok(b);
});

test('w8662 (e): a stand-down with work_id for the worker w1 moved off, while w1\'s new worker is still starting, starts no second session', async (t) => {
  const { store, o, agents, dispatcher, call, a } = await started(t);
  const w = store.work.get('w1')!;
  o.moveOff(w, a, 'handed back to the queue (test)');
  store.putWork(w);
  // The dispatcher's start_agent for w1 is in its sandbox prep (Agents.agentStarting, the state startUnderWay reads), and
  // in the same turn it sends the old worker a stand-down.
  const starting = (agents as unknown as { agentStarting: Map<string, string> }).agentStarting;
  starting.set('w1', 'pc/beta');
  const before = [...store.sessions.keys()].length;
  const r = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down: w1 goes to a new worker.', work_id: 'w1', title: 'Crafting window' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, new RegExp(`w1 was moved off worker ${a} .* another start of it \\(start_agent, auto-dispatch or a move\\) is starting it in pc/beta now \\(w8662\\)`));
  assert.equal([...store.sessions.keys()].length, before, 'no second session');
  assert.equal(onRequest(store.work.get('w1')!, a), false, 'w1 not put back on its old worker');
  assert.match(store.work.get('w1')!.log.join('\n'), /was not delivered \(w8662\)/);
  // Once that start is over (linked or failed), the w8545 rules decide as before: nobody holds it, so it starts again.
  starting.delete('w1');
  const r2 = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Go on with w1.', work_id: 'w1', title: 'Crafting window' });
  assert.notEqual(r2.isError, true, r2.text);
});

test('w8662 (c, review 7 M24): a message with work_id to a worker w1 never moved off goes through beside the worker holding w1, whether it is on w1 or not', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await started(t);
  const b = 'bbbb0001';
  store.putSession({ id: b, kind: 'worker', title: 'w1: Help', status: 'idle', permissionMode: 'default', createdAt: OLD, lastActivityAt: new Date().toISOString(), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', machineSandbox: 'beta' });
  o.linkWorker('w1', store.sessions.get(b)!, 'started worker bbbb0001');
  // On w1 beside b: the message is its own work.
  const m1 = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Also label the tabs.', work_id: 'w1', title: 'Crafting window' });
  assert.notEqual(m1.isError, true, m1.text);
  await until('a idle', () => sessions.get(a).info.status === 'idle');
  // Only unlinked from w1, never moved off it (no movedOff entry): the w8545 refusal is not for it.
  const w = store.work.get('w1')!;
  w.sessionIds = w.sessionIds.filter((id) => id !== a);
  store.putWork(w);
  const m2 = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Back on w1: label the tabs.', work_id: 'w1', title: 'Crafting window' });
  assert.doesNotMatch(m2.text, /w8545|w8662/, m2.text);
  assert.notEqual(m2.isError, true, m2.text);
});

test('w8662 (f): the w8487 shape put right by re-linking the real worker: its rescue session keeps its mark, lets w1 go at its turn end, and the real worker\'s DONE closes w1', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await started(t);
  // 00:00Z: w8487 moved off c25439db (a, beast) to 1d9bd364 (b, m3).
  const w = store.work.get('w1')!;
  o.moveOff(w, a, 'moved to m3: beast offline (w2544)');
  store.putWork(w);
  const r0 = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Go on', title: 'Crafting window', work_id: 'w1' });
  const b = /Started agent (\w+)/.exec(r0.text)![1]!;
  await until('b idle', () => sessions.get(b).info.status === 'idle');
  // 00:01Z: the stand-down put a back on w1 as its rescue session (as it did before w8545: the message is refused now while
  // b has work left, so the state is set up here); 00:02Z: the w2079 move takes w1 off b for it.
  o.linkWorker('w1', store.sessions.get(a)!, 'the stand-down session (test)');
  rescue(store, a);
  assert.equal(onRequest(store.work.get('w1')!, a), true);
  o.moveOff(store.work.get('w1')!, b, `not moved (w2079): its worker ${a} works on it`);
  assert.equal(onRequest(store.work.get('w1')!, b), false);
  // The fix by hand: decide_work link puts b back.
  const l = await call(dispatcher().info, 'decide_work', { id: 'w1', action: 'link', note: 'Back to its real worker.', session_ids: [b], title: 'Crafting window' });
  assert.notEqual(l.isError, true, l.text);
  const relinked = store.work.get('w1')!;
  assert.equal(onRequest(relinked, b), true, 'b is on w1 again');
  assert.ok(relinked.rescueSessions?.[a], 'linking b is no give-back to a: a stays marked');
  // a ends its turn handing to b, which is on w1 again: it lets go, and nothing is flagged.
  o.workerTurnEnded(store.sessions.get(a)!, `Stood down.\n\nw1: still open: handed to worker ${b} on m3`);
  const after = store.work.get('w1')!;
  assert.equal(onRequest(after, a), false, 'a let w1 go');
  assert.equal(handedAway(after), undefined, 'b holds it: no hand-over flag');
  o.workerTurnEnded(store.sessions.get(b)!, 'Merged.\n\nDONE: w1\nLearned: nothing new');
  assert.equal(store.work.get('w1')!.status, 'done', store.work.get('w1')!.log.slice(-4).join('\n'));
});

test('PR #2042 review: a rescue session that asks a person something this turn keeps the request', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await doneBeside(t);
  await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down.', work_id: 'w1', title: 'Crafting window', session: 'same', session_reason: 'its own request' });
  await until('a idle', () => sessions.get(a).info.status === 'idle');
  assert.ok(store.work.get('w1')!.rescueSessions?.[a], 'marked');
  // Its still-open line waits on a person: needsYou is not filled in yet when workerTurnEnded reads it.
  o.workerTurnEnded(store.sessions.get(a)!, 'Asked Ben.\n\nw1: still open: waiting on Ben to approve the rollback');
  assert.equal(onRequest(store.work.get('w1')!, a), true, 'a question in its line: it keeps w1');
  // Its waiting_on_person (waitingOn) with a line that names no person.
  const s = store.sessions.get(a)!;
  s.waitingOn = { who: 'Ben', what: 'approve the rollback', at: new Date().toISOString(), request: 'w1' };
  store.putSession(s);
  o.workerTurnEnded(store.sessions.get(a)!, 'Standing down.\n\nw1: still open: standing down');
  assert.equal(onRequest(store.work.get('w1')!, a), true, 'waiting_on_person: it keeps w1');
  delete s.waitingOn;
  store.putSession(s);
  o.workerTurnEnded(store.sessions.get(a)!, 'Standing down.\n\nw1: still open: standing down');
  assert.equal(onRequest(store.work.get('w1')!, a), false, 'nothing pending: it lets w1 go');
});

test('PR #2042 review: a rescue session is nobody to be beside, so a message for the old worker next to it alone marks nothing', async (t) => {
  const { store, o, sessions, dispatcher, call, a } = await started(t);
  const w = store.work.get('w1')!;
  o.moveOff(w, a, 'moved to m3 (w2544)');
  store.putWork(w);
  const r: SessionInfo = { id: 'resc0002', kind: 'worker', title: 'w1: Stand down', status: 'idle', permissionMode: 'default', createdAt: OLD, lastActivityAt: new Date().toISOString(), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', machineSandbox: 'beta' };
  store.putSession(r);
  o.linkWorker('w1', r, 'started worker resc0002 (stand-down)');
  rescue(store, r.id);
  await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Go on with it.', work_id: 'w1', title: 'Crafting window', session: 'same', session_reason: 'its own request' });
  await until('a idle', () => sessions.get(a).info.status === 'idle');
  assert.equal(onRequest(store.work.get('w1')!, a), true);
  assert.equal(store.work.get('w1')!.rescueSessions?.[a], undefined, 'a is w1\'s worker again, not a second rescue session');
});

test('PR #2042 review: a rescue session replaced by a new session (session "new") passes its mark on', async (t) => {
  const { store, sessions, dispatcher, call, a } = await doneBeside(t);
  await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down.', work_id: 'w1', title: 'Crafting window', session: 'same', session_reason: 'its own request' });
  await until('a idle', () => sessions.get(a).info.status === 'idle');
  assert.ok(store.work.get('w1')!.rescueSessions?.[a], 'marked');
  const r = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down again.', work_id: 'w1', title: 'Crafting window', session: 'new', session_reason: 'a clean context' });
  const n = /Started a NEW session (\w+)/.exec(r.text)?.[1];
  assert.ok(n, r.text);
  const w = store.work.get('w1')!;
  assert.equal(onRequest(w, n), true);
  assert.ok(w.rescueSessions?.[n], `the new session is the rescue session now: ${w.log.slice(-3).join(' | ')}`);
  assert.match(w.log.join('\n'), /a new session replacing rescue session/);
});

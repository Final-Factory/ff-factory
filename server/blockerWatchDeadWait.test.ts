import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch } from './blockerWatch.ts';
import { workLiveAll } from '../shared/workState.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';

/**
 * w7861: the blocker watch's "may wait forever" flag (w2457, flagDeadWaits) on a request Blocked on another whose worker
 * stopped 32 minutes ago: never while that worker has a live background task (the ledger's Working, "f31fffee between
 * turns: Wait for an ffu slot in the background", w7838 for w7814 on 2026-12-03), still when it has nothing to wake it.
 */

const T0 = Date.parse('2026-12-03T10:00:00Z');

function setup(worker: Partial<SessionInfo>) {
  const iso = (ms: number) => new Date(ms).toISOString();
  const by = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const item = (id: string, more: Partial<WorkItem>): WorkItem =>
    ({ id, title: id, brief: '', priority: 'normal', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'active', createdAt: iso(T0), updatedAt: iso(T0), sessionIds: [], overlaps: [], asks: 0, log: [], ...more }) as WorkItem;
  const leg = item('w7838', { sessionIds: ['f31fffee'] });
  const waiter = item('w7814', { status: 'blocked', blocked: { kind: 'request', ref: 'w7838', on: 'report', what: "w7838's worker reporting", at: iso(T0), by: 'worker aaaa1111' } });
  const session = { id: 'f31fffee', kind: 'worker', status: 'idle', lastActivityAt: iso(T0), ...worker } as SessionInfo;
  const store = { work: new Map([[leg.id, leg], [waiter.id, waiter]]), sessions: new Map([[session.id, session]]) };
  const flagged: [string, string][] = [];
  const watch = new BlockerWatch({
    store,
    orchestrators: { flagDeadWait: (id: string, text: string) => flagged.push([id, text]) },
    now: () => T0 + 32 * 60_000,
    // The ledger's own derivation, as Agents.workLive hands it to list_work and to the watch.
    workLive: (of: readonly WorkItem[]) => workLiveAll([...store.work.values()], { session: (id) => store.sessions.get(id), now: T0 + 32 * 60_000 }, of),
  } as unknown as ConstructorParameters<typeof BlockerWatch>[0]);
  return { watch, flagged, session, store, item, leg };
}

test('w7861: a stopped worker with a live background task (an ffu slot wait) is not flagged as a dead wait', () => {
  const { watch, flagged } = setup({ backgroundTasks: 1, backgroundJobs: [{ type: 'local_bash', description: 'Wait for an ffu slot in the background' }] });
  assert.deepEqual(watch.flagDeadWaits(), []);
  assert.deepEqual(flagged, []);
});

test('w7861: the SDK count alone (no job description) counts as a live background task too', () => {
  const { watch } = setup({ backgroundTasks: 1 });
  assert.deepEqual(watch.flagDeadWaits(), []);
});

test('w7861: a stopped worker with no background task, no check-in and no message on its way is still flagged, once', () => {
  const { watch, flagged } = setup({});
  const out = watch.flagDeadWaits();
  assert.equal(out.length, 1);
  assert.equal(out[0][0], 'w7814');
  assert.match(out[0][1], /^flagged: w7838, which it waits on, has nothing to wake it: its worker f31fffee stopped 32 min ago with no wait of its own, no check-in and no message on its way/);
  assert.equal(flagged.length, 1);
  assert.deepEqual(watch.flagDeadWaits(), [], 'once per stop');
});

test('w10691: a stopped worker whose wait is recorded on another of its requests is no dead wait, unless that wait leads back', () => {
  const by = 'worker f31fffee';
  const at = new Date(T0).toISOString();
  const { watch, store, item } = setup({ status: 'stopped' });
  store.work.set('w8', item('w8', { sessionIds: ['f31fffee'], status: 'blocked', blocked: { kind: 'ci', ref: 'Final-Factory/ffu#3238', what: 'CI', at, by } }));
  assert.deepEqual(watch.flagDeadWaits(), []);
  store.work.set('w8', item('w8', { sessionIds: ['f31fffee'], status: 'blocked', blocked: { kind: 'request', ref: 'w7814', what: 'w7814', at, by } }));
  assert.equal(watch.flagDeadWaits().length, 1, 'w8 waits on w7814, which waits on w7838: nothing moves');
});

test('w7861: a stale background-task mark on a worker whose process has stopped does not hide a dead wait', () => {
  const { watch } = setup({ status: 'stopped', backgroundTasks: 1 });
  assert.equal(watch.flagDeadWaits().length, 1);
});

/**
 * w8226: the w8013/w8014 shape of 2026-12-04. w8014 (install the Antigravity CLI) is Blocked on w8013 (add Ben's Gemini
 * key), whose worker 6c2d4c60 ended its turn "w8013: still open: waiting on Ben to create a Gemini API key ..."; a [needs
 * you] went to Ben's orchestrator, which raised an ask_person card. The watch flagged w8014 "may wait forever" six times
 * (30 to 121 min): a person's answer resumes that worker, so none of it is a dead wait. A real dead wait is flagged once
 * per state of its blocker, across portal restarts, and again only when that state changes.
 */
const BEN = { userId: 'ben', displayName: 'Ben' };
const LINE = "w8013: still open: waiting on Ben to create a Gemini API key and add it on the portal's vault page";

function gemini(opts: { report?: string; worker?: Partial<SessionInfo>; blocker?: Partial<WorkItem>; others?: SessionInfo[]; waiter?: Partial<WorkItem> } = {}) {
  const iso = (ms: number) => new Date(ms).toISOString();
  const item = (id: string, more: Partial<WorkItem>): WorkItem =>
    ({ id, title: id, brief: '', priority: 'normal', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: 'active', createdAt: iso(T0), updatedAt: iso(T0), sessionIds: [], overlaps: [], asks: 0, log: [], ...more }) as WorkItem;
  const t = item('w8013', { sessionIds: ['6c2d4c60'], ...opts.blocker });
  const w = item('w8014', { status: 'blocked', blocked: { kind: 'request', ref: 'w8013', on: 'done', what: 'w8013 finishing', at: iso(T0), by: 'worker 5e5e5e5e' }, ...opts.waiter });
  const worker = { id: '6c2d4c60', kind: 'worker', status: 'idle', lastActivityAt: iso(T0), lastResultAt: iso(T0), lastResult: opts.report ?? 'Nothing to report.', ...opts.worker } as SessionInfo;
  const sessions = new Map<string, SessionInfo>([[worker.id, worker], ...(opts.others ?? []).map((o): [string, SessionInfo] => [o.id, o])]);
  const store = { work: new Map([[t.id, t], [w.id, w]]), sessions };
  let at = T0 + 30 * 60_000;
  const flagged: [string, string][] = [];
  const make = () => new BlockerWatch({
    store,
    orchestrators: { flagDeadWait: (id: string, text: string) => flagged.push([id, text]) },
    now: () => at,
  } as unknown as ConstructorParameters<typeof BlockerWatch>[0]);
  return { watch: make(), restart: make, flagged, worker, w, later: (min: number) => { at = T0 + min * 60_000; } };
}

const NEEDS_YOU = { key: `report:6c2d4c60:${LINE}`, kind: 'report' as const, question: LINE, who: ['Ben'], to: ['ben'], at: new Date(T0).toISOString(), worker: '6c2d4c60', previews: [], prs: [] };

test('w8226: w8014 is not flagged while w8013\'s worker stopped waiting on Ben, with its [needs you] and ask_person card open', () => {
  const orch = { id: 'orch-ben', kind: 'orchestrator', status: 'idle', lastActivityAt: new Date(T0).toISOString(), openAsks: [{ seq: 41, at: new Date(T0).toISOString(), ask: { question: 'Will you make a Gemini API key?', options: [] }, request: 'w8013' }] } as unknown as SessionInfo;
  const { watch, flagged, later } = gemini({ report: `The only step left is Ben's.\n\n${LINE}`, blocker: { needsYou: NEEDS_YOU }, others: [orch] });
  for (const min of [30, 37, 52, 60, 84, 121]) {
    later(min);
    assert.deepEqual(watch.flagDeadWaits(), [], `at ${min} min`);
  }
  assert.deepEqual(flagged, []);
});

test('w8226: each wake source alone keeps the wait from being flagged', () => {
  const at = new Date(T0).toISOString();
  const card = { id: 'orch-ben', kind: 'orchestrator', status: 'idle', lastActivityAt: at, openAsks: [{ seq: 41, at, ask: { question: 'Gemini key?', options: [] }, request: 'w8013' }] } as unknown as SessionInfo;
  const cases: [string, Parameters<typeof gemini>[0]][] = [
    ['the still-open line of its report waiting on Ben', { report: LINE }],
    ['an open [needs you]', { blocker: { needsYou: NEEDS_YOU } }],
    ['an open ask_person card about it', { others: [card] }],
    ['a waiting_on_person declaration', { worker: { waitingOn: { who: 'Ben', what: 'create a Gemini API key', at } } }],
    ['an open decide_work ask', { blocker: { question: { text: 'Is the Gemini key still wanted?', at } } }],
    ['a design question on it', { blocker: { flag: { kind: 'design', text: 'Which Google sign-in?', at, for: [BEN] } } }],
    ['an error the ledger cleanup escalated on it', { blocker: { flag: { kind: 'error', text: 'Its PR check failed', at, for: [BEN] } } }],
  ];
  for (const [what, opts] of cases) assert.deepEqual(gemini(opts).watch.flagDeadWaits(), [], what);
});

test('w8226: an answered [needs you] or a card about another request is no wake source', () => {
  const at = new Date(T0).toISOString();
  const other = { id: 'orch-ben', kind: 'orchestrator', status: 'idle', lastActivityAt: at, openAsks: [{ seq: 41, at, ask: { question: 'x', options: [] }, request: 'w9999' }] } as unknown as SessionInfo;
  assert.equal(gemini({ blocker: { needsYou: { ...NEEDS_YOU, answered: { by: 'Ben', at } } } }).watch.flagDeadWaits().length, 1);
  assert.equal(gemini({ others: [other] }).watch.flagDeadWaits().length, 1);
});

test('w8226: a really stuck blocker is flagged once, not again on later passes, after a portal restart or when its activity mark moves, and again on a new report', () => {
  const { watch, restart, flagged, worker, later } = gemini();
  assert.equal(watch.flagDeadWaits().length, 1);
  for (const min of [37, 52, 60]) {
    later(min);
    assert.deepEqual(watch.flagDeadWaits(), [], `pass at ${min} min`);
  }
  later(84);
  assert.deepEqual(restart().flagDeadWaits(), [], 'a portal restart (a new watch) does not flag the same state again');
  worker.lastActivityAt = new Date(T0 + 64 * 60_000).toISOString();
  later(121);
  assert.deepEqual(watch.flagDeadWaits(), [], 'a moved activity mark with no new turn is the same state');
  assert.equal(flagged.length, 1);
  worker.lastActivityAt = worker.lastResultAt = new Date(T0 + 130 * 60_000).toISOString();
  worker.lastResult = 'Still on it.';
  later(161);
  const again = watch.flagDeadWaits();
  assert.equal(again.length, 1, 'a new report on the blocker is a new state');
  assert.match(again[0][1], /w8013, which it waits on, has nothing to wake it: its worker 6c2d4c60 stopped 31 min ago/);
  assert.equal(flagged.length, 2);
});

test('w11288: a request with a leg queued for capacity on another computer is no dead wait; once the leg is gone with no worker started, it is', () => {
  const { watch, flagged, leg } = setup({ status: 'stopped' });
  leg.legs = [{ at: new Date(T0).toISOString(), needs: ['lothlaptop', 'lothdesktop'], what: 'a pair run of 1 leg' }];
  assert.deepEqual(watch.flagDeadWaits(), [], 'the queue starts it (w11228 for w11004, 2026-12-24)');
  assert.deepEqual(flagged, []);
  leg.legs = undefined;
  assert.equal(watch.flagDeadWaits().length, 1, 'nothing is queued and its worker is stopped');
  assert.equal(flagged.length, 1);
});

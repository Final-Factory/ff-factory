import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerAfter, asksAPerson, benchWaitOf, holdsOf, lastOpenLine, liveCounts, outsideWaitOf, ownWorkWait, personWaitIn, restartWait, personWaitSettled, questionShareKey, reportWaitKey, requestWaitOf, servedBy, workLive, workLiveAll, type WorkLiveFacts } from '../shared/workState.ts';
import type { Requester, SessionInfo, WorkItem } from '../shared/types.ts';

const NOW = Date.parse('2026-10-05T06:00:00Z');
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };

const item = (id: string, o: Partial<WorkItem> = {}): WorkItem => ({
  id,
  title: `Request ${id}`,
  brief: 'Do it.',
  priority: 'normal',
  keys: [],
  requestedBy: LOTH,
  requesters: [LOTH],
  humanAsked: true,
  status: 'active',
  createdAt: ago(48),
  updatedAt: ago(1),
  sessionIds: [],
  overlaps: [],
  asks: 0,
  log: [],
  ...o,
});
const session = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  kind: 'worker',
  title: `worker ${id}`,
  status: 'idle',
  permissionMode: 'default',
  createdAt: ago(48),
  lastActivityAt: ago(2),
  turns: 3,
  costUsd: 1,
  pendingPermissions: [],
  ...o,
});
const facts = (items: WorkItem[], sessions: SessionInfo[], queued: Record<string, string> = {}): WorkLiveFacts => ({
  items,
  session: (id) => sessions.find((s) => s.id === id),
  queuedSend: (id) => queued[id],
  now: NOW,
});
const one = (w: WorkItem, sessions: SessionInfo[] = [], others: WorkItem[] = [], queued: Record<string, string> = {}) => workLive(w, facts([w, ...others], sessions, queued));

test('workState: working while a worker it serves is mid-turn (running, starting, in a long command), or FFBox runs it', () => {
  const w = item('w1', { sessionIds: ['a'] });
  assert.equal(one(w, [session('a', { status: 'running' })])?.state, 'working');
  assert.match(one(w, [session('a', { status: 'running', activeTool: { id: 't', name: 'Bash', since: ago(0.5) } })])!.why, /in Bash since 30 min ago/);
  assert.equal(one(w, [session('a', { status: 'starting' })])?.state, 'working');
  // w61: its daemon still fetching the message's attachments says so, not Stopped or Stalled.
  const fetching = one(w, [session('a', { status: 'starting', turns: 0, statusDetail: 'fetching 2 attachments (359 MB) before its first turn' })]);
  assert.equal(fetching?.state, 'working');
  assert.match(fetching!.why, /^a starting \(fetching 2 attachments \(359 MB\) before its first turn\)/);
  assert.equal(one(item('w2', { ffbox: { requestId: 'r', state: 'accepted', class: 'fenced', sentAt: ago(1), conversation: '812' } }))?.why, 'on FFBox (conversation 812)');
  assert.equal(one(item('w3', { status: 'stalled', stalled: { at: ago(1), kind: 'idle', reason: 'quiet 24 h' }, sessionIds: ['a'] }), [session('a', { status: 'running' })])?.state, 'working', 'a stalled request a worker picked up again is working');
  assert.equal(one(item('w4', { status: 'done', sessionIds: ['a'] }), [session('a', { status: 'running' })]), undefined, 'closed: no live state');
});

test('workState: a worker on several requests works on the one it was last sent, and those linked to it since', () => {
  // Before w418 nothing recorded the sends: the newer request stands in (w342 → w414, worker 49c5dc06).
  const w342 = item('w342', { sessionIds: ['49c5dc06'], createdAt: ago(30), setAside: { '49c5dc06': { at: ago(3), kind: 'released' } }, prs: [{ repo: 'Final-Factory/FinalFactory', number: 1024, state: 'merged', at: ago(4) }] });
  const w414 = item('w414', { sessionIds: ['49c5dc06'], createdAt: ago(3) });
  const s = [session('49c5dc06', { status: 'running' })];
  assert.deepEqual([...servedBy('49c5dc06', [w342, w414])], ['w414']);
  const all = workLiveAll([w342, w414], { session: (id) => s.find((x) => x.id === id), now: NOW });
  assert.equal(all.get('w414')?.state, 'working');
  assert.notEqual(all.get('w342')?.state, 'working', 'w342 is not working any more: the worker let it go in its wrap-up (w915)');
  // Recorded sends win over creation times; a decide_work link after the last send shares the worker.
  const a = item('w10', { sessionIds: ['b'], createdAt: ago(5), links: { b: { at: ago(1), how: 'sent' } } });
  const b = item('w11', { sessionIds: ['b'], createdAt: ago(2), links: { b: { at: ago(4), how: 'sent' } } });
  const c = item('w12', { sessionIds: ['b'], createdAt: ago(0.5), links: { b: { at: ago(0.5), how: 'linked' } } });
  const old = item('w13', { sessionIds: ['b'], createdAt: ago(0.4), links: { b: { at: ago(3), how: 'linked' } } });
  assert.deepEqual([...servedBy('b', [a, b, c, old])].sort(), ['w10', 'w12']);
  // A closed request does not count.
  assert.deepEqual([...servedBy('b', [{ ...a, status: 'done' }, b])], ['w11']);
});

test('workState: waiting on input, and on whom', () => {
  const pending = one(item('w1', { status: 'new', approval: { state: 'pending' } }));
  assert.deepEqual([pending?.state, pending?.waitsOn], ['waiting', ['a reviewer']]);
  const q = one(item('w2', { status: 'question', requestedBy: BEN, requesters: [BEN, LOTH], question: { text: 'Which save?', at: ago(1) } }));
  assert.deepEqual([q?.state, q?.waitsOn, q?.why], ['waiting', ['Ben'], "the dispatcher's question: Which save?"]);
  assert.deepEqual(one(item('w3', { flag: { kind: 'design', text: 'Wider belts?', at: ago(1), for: [BEN] } }))?.waitsOn, ['Ben']);
  const perm = one(item('w4', { sessionIds: ['a'] }), [session('a', { status: 'waiting_permission', requestedBy: LOTH, pendingPermissions: [{ requestId: 'p', toolName: 'Bash', input: {}, createdAt: ago(0.1) }] })]);
  assert.deepEqual([perm?.state, perm?.why, perm?.waitsOn], ['waiting', 'a waits for permission to use Bash', ['Lothsahn']]);
  const asked = one(item('w5', { sessionIds: ['a'] }), [session('a', { lastResult: 'Two ways to do it. Needs your decision: A or B.' })]);
  assert.deepEqual([asked?.state, asked?.why], ['waiting', 'a stopped asking for a decision: "Needs your decision: A or B."']);
  assert.equal(asksAPerson('Merged as #9. Should I also bump the version?'), true);
  assert.equal(asksAPerson('Done: merged as #9, nothing left.'), false);
  // w11728: a guard's refusal quoted in agy's silent end is no question of the worker's.
  const silent = "stopped: error_during_execution: (agy ended the turn with no final text after 2 nudges; last guard refusal: this command needs a person's approval)";
  assert.equal(asksAPerson(silent), false);
  assert.equal(one(item('w6', { sessionIds: ['a'] }), [session('a', { lastResult: silent })])?.state, 'stalled');
});

test('w643: Queued is capacity only: queued for capacity, or a message held for a free slot; w9482: not dispatched yet is Queued for the dispatcher', () => {
  const fresh = one(item('w1', { status: 'new', updatedAt: ago(0.1) }));
  assert.deepEqual([fresh?.state, fresh?.why, fresh?.roomOn], ['queued', 'waiting for the dispatcher to decide it, since 6 min ago', undefined]);
  const q = one(item('w2', { status: 'queued' }));
  assert.deepEqual([q?.state, q?.why, q?.roomOn], ['queued', 'queued for capacity', undefined]);
  const held = one(item('w3', { sessionIds: ['a'] }), [session('a', { status: 'stopped' })], [], { a: 'all 4 slots busy' });
  assert.deepEqual([held?.state, held?.why], ['queued', 'a message to a waits for a free agent slot (all 4 slots busy)']);
  // The page has no send queue: the session's own copy says it (SessionInfo.queuedSend), and what holds it.
  const w4 = item('w4', { sessionIds: ['a'] });
  const own = workLive(w4, { items: [w4], session: () => session('a', { queuedSend: '4 agents mid-turn on lothdesktop' }), now: NOW });
  assert.equal(own?.state, 'queued');
});

test('w1094: w1073 as it happened: CI cleared, its worker resumed, its sandbox gone to other work: Queued for a sandbox on its machine, not Blocked', () => {
  const why = 'no sandbox on lothdesktop is free (its own, slot1, took other work after it was released: it waits on CI (w1073: CI on Final-Factory/FinalFactory#1526)); the next one to free there is its, ahead of new work';
  const w = item('w1073', { sessionIds: ['ec839c3a'] });
  const l = workLive(w, { items: [w], session: () => session('ec839c3a', { status: 'stopped', queuedSend: why, placeReleased: { sandbox: 'slot1', branch: 'sandbox/w1073-map-hint', at: ago(0.3), why: 'it waits on CI' } }), now: NOW });
  assert.deepEqual([l?.state, l?.why], ['queued', `a message to ec839c3a waits for a sandbox on its machine (${why})`]);
});

test('w2046: a resume waiting for room on its full computer is WRONG beside room elsewhere, unless it stays on purpose or no other can take it', () => {
  // w1891 at 14:05Z on 2026-10-24: 0cd35068 waited for a BEAST sandbox while LothDesktop and biscuit had room.
  const hold = 'no sandbox on beast is free (its own, slot2, took other work after it was released: it waits on w1891: w2006 reporting); the next one to free there is its, ahead of new work';
  const w = item('w1891', { sessionIds: ['0cd35068'] });
  const s = (queuedSend: string) => session('0cd35068', { status: 'stopped', machineId: 'beast', queuedSend, placeReleased: { sandbox: 'slot2', branch: 'w1891-roundrobin-belt-output', at: ago(0.3), why: 'it waits on w1891' } });
  const live = (queuedSend: string, room: string[]) => workLive(w, { items: [w], session: () => s(queuedSend), room, now: NOW });
  const wrong = live(hold, ['beast', 'lothdesktop', 'biscuit']);
  assert.equal(wrong?.state, 'queued');
  assert.deepEqual(wrong?.roomOn, ['lothdesktop', 'biscuit']);
  assert.match(wrong!.why, /lothdesktop, biscuit have room: it should move there \(w2046\)/);
  // Room only on its own computer is no other computer's: not WRONG.
  assert.equal(live(hold, ['beast'])?.roomOn, undefined);
  // It stays on purpose (unpushed commits), or no other computer can take it (the other pair leg's): right to wait.
  assert.equal(live(`${hold}; it stays on its computer (w2046): 2 commit(s) on w1891-roundrobin-belt-output are not pushed: only beast has them`, ['lothdesktop'])?.roomOn, undefined);
  assert.equal(live(`${hold}; no other computer can take it now (w2046): no other computer that could take it has room now; lothdesktop: w2013's other leg runs there`, ['lothdesktop'])?.roomOn, undefined);
  // w4738: released while it waited, it waits a while for its own computer first: right too.
  assert.equal(live(`${hold}; it waits for a sandbox on its own computer (w4738): its sandbox went to other work while it waited, and one there frees within minutes; it moves to a computer with room at 14:20Z if none has`, ['lothdesktop'])?.roomOn, undefined);
  // A placement under way is no wait on room.
  assert.equal(live('being placed again in beast/slot3', ['lothdesktop'])?.roomOn, undefined);
});

test('w643: a machine with room: nothing is wrongly Queued; a request queued anyway is flagged with the computers that have room', () => {
  const w = item('w634', { status: 'queued', queuedFor: { at: ago(1) } });
  const full = workLive(w, { items: [w], session: () => undefined, room: [], now: NOW });
  assert.deepEqual([full?.state, full?.why, full?.roomOn], ['queued', 'queued for capacity: no computer that could take it has room', undefined], 'a real shortage: Queued, quietly');
  const room = workLive(w, { items: [w], session: () => undefined, room: ['lothdesktop'], now: NOW });
  assert.equal(room?.state, 'queued', 'the stored status stays; the line says it is wrong');
  assert.deepEqual(room?.roomOn, ['lothdesktop']);
  assert.match(room!.why, /but lothdesktop has room: the dispatcher should start it, or block it/);
  // It needs a computer that is busy: the room elsewhere does not count.
  const mac = { ...w, queuedFor: { at: ago(1), needs: ['m5'] } };
  assert.deepEqual(workLive(mac, { items: [mac], session: () => undefined, room: ['lothdesktop'], now: NOW })?.roomOn, undefined);
  assert.deepEqual(workLive(mac, { items: [mac], session: () => undefined, room: ['M5'], now: NOW })?.roomOn, ['M5']);
  // Nothing else is ever Queued while there is room: every other open status reads another state, or (w9482: not decided yet)
  // Queued for the dispatcher, unflagged.
  const others = workLiveAll(
    [item('a1', { status: 'new' }), item('a2', { status: 'blocked', blocked: { kind: 'deploy', what: 'the next portal deploy', at: ago(2), by: 'dispatcher' } }), item('a3', { status: 'question', question: { text: 'Which save?', at: ago(1) } }), item('a4'), item('a5', { status: 'new', approval: { state: 'pending' } })],
    { session: () => undefined, room: ['lothdesktop'], now: NOW },
  );
  assert.deepEqual([...others.values()].map((l) => [l.state, l.roomOn]), [['queued', undefined], ['blocked', undefined], ['waiting', undefined], ['stalled', undefined], ['waiting', undefined]]);
});

test('w643: Blocked names its blocker, for every kind; a message held for its machine is Blocked on that machine', () => {
  const b = (blocked: WorkItem['blocked']) => one(item('w9', { status: 'blocked', blocked }));
  const at = ago(2);
  const cases: [WorkItem['blocked'], string][] = [
    [{ kind: 'request', ref: 'w633', what: "w633's timing table", at, by: 'dispatcher' }, 'w633 finishing'],
    [{ kind: 'request', ref: 'w633', on: 'report', what: "w633's timing table", at, by: 'dispatcher' }, 'w633 reporting'],
    [{ kind: 'deploy', what: 'the next portal deploy', at, by: 'dispatcher', sha: 'abc1234' }, 'a portal deploy'],
    [{ kind: 'deploy', ref: 'lothdesktop', what: 'the worker update', at, by: 'dispatcher' }, "lothdesktop's update"],
    [{ kind: 'machine', ref: 'm5', what: 'the M5 asleep', at, by: 'dispatcher' }, 'm5 coming back online'],
    [{ kind: 'usage', ref: 'ben@example.com', what: "Ben's weekly limit", at, by: 'dispatcher' }, "ben@example.com's usage limit"],
    [{ kind: 'lock', ref: 'lab.lock', holder: 'w633', what: 'the nightly lab', at, by: 'dispatcher' }, 'lab.lock (held by w633)'],
    [{ kind: 'ci', ref: 'Final-Factory/ff-factory#205', what: "#205's CI", at, by: 'dispatcher' }, 'CI on Final-Factory/ff-factory#205'],
  ];
  for (const [blocked, name] of cases) {
    const l = b(blocked);
    assert.deepEqual([l?.state, l?.waitsOn], ['blocked', [name]], blocked!.kind);
    assert.match(l!.why, new RegExp(`^${blocked!.what.replace(/[()]/g, '.')} \\(since 2 h ago, set by dispatcher\\)$`));
  }
  // w11865: a time-only future gate sleeps instead of showing Blocked.
  const timed = b({ kind: 'time', until: '2026-10-05T09:30:00.000Z', what: 'after the nightly run', at, by: 'dispatcher' });
  assert.equal(timed?.state, 'sleeping');
  assert.equal(timed?.waitsOn, undefined);
  assert.equal(timed?.why, 'until 09:30 UTC: after the nightly run (since 2 h ago, set by dispatcher)');
  const held = one(item('w3', { sessionIds: ['a'] }), [session('a', { status: 'stopped', machineId: 'lothdesktop', queuedSend: 'its daemon is outdated', queuedOn: 'machine' })]);
  assert.deepEqual([held?.state, held?.waitsOn], ['blocked', ['lothdesktop']]);
  // Its worker mid-turn on it wins: it is being worked.
  assert.equal(one(item('w9', { status: 'blocked', blocked: cases[0][0], sessionIds: ['a'] }), [session('a', { status: 'running' })])?.state, 'working');
});

test('w11654: a hold nothing clears by itself says who must clear it', () => {
  const l = one(item('w9', { status: 'blocked', blocked: { kind: 'lock', ref: 'lothsahn-ffu-steam-setup-go', what: "lothsahn's go", at: ago(48), by: 'dispatcher' } }));
  const who = item('w9', {}).requestedBy.displayName;
  assert.deepEqual([l?.state, l?.waitsOn], ['blocked', [`${who}'s orchestrator or the dispatcher to clear lothsahn-ffu-steam-setup-go`]]);
  assert.match(l!.why, /never clears by itself/);
});

test('workState: merged, follow-up pending, with the cleanup\'s reason', () => {
  const pr = { repo: 'Final-Factory/FinalFactory', number: 1024, state: 'merged' as const, at: ago(4) };
  const w = item('w342', { sessionIds: ['a'], prs: [pr], log: ['01:50 PR #1024 merged; still open: its brief asks for a step after the merge (a check, an audit, a verification)'] });
  const f = one(w, [session('a')]);
  assert.deepEqual([f?.state, f?.why], ['followup', 'its brief asks for a step after the merge (a check, an audit, a verification)']);
  assert.match(one({ ...w, log: [] })!.why, /has not said yet/);
  assert.match(one({ ...w, log: ['01:00 PR #1024 merged; still open: PR #1030 is open'] })!.why, /has not said yet/, 'a reason naming a PR as open is out of date once none is');
  assert.equal(one({ ...w, status: 'stalled', stalled: { at: ago(1), kind: 'unsure', reason: 'follow-up unconfirmed' } })?.why, 'unsure: follow-up unconfirmed', "the cleanup's stall wins over the follow-up");
  assert.equal(one({ ...w, prs: [pr, { ...pr, number: 1030, state: 'open' }] })?.state, 'stalled', 'an open PR is not a follow-up');
});

test('workState: stalled at once when nothing works on it and nothing waits on a person, with the reason', () => {
  const w10 = item('w10', { sessionIds: ['a'] });
  const s = one(w10, [session('a', { status: 'stopped', lastActivityAt: ago(80), lastResult: 'Pushed the fix.' })]);
  assert.deepEqual([s?.state, s?.why], ['stalled', 'a stopped 3 d ago, nothing waits on a person']);
  assert.match(one(w10, [session('a', { status: 'idle', lastActivityAt: ago(5) })])!.why, /a finished its turn 5 h ago/);
  assert.equal(one(item('w11'))?.why, 'no worker was ever started for it');
  assert.equal(one(item('w12', { sessionIds: ['gone'] }))?.why, 'its workers are gone');
  assert.equal(one(item('w13', { stalled: { at: ago(1), kind: 'cut-off', reason: 'a usage limit' }, status: 'stalled' }))?.why, 'cut-off: a usage limit');
  assert.equal(one(item('w14', { prs: [{ repo: 'r/r', number: 7, state: 'open' }] }))?.why, 'PR #7 is open and no worker is on it');
  assert.equal(one(item('w14', { sessionIds: ['a'], prs: [{ repo: 'r/r', number: 7, state: 'open' }] }), [session('a', { lastActivityAt: ago(1) })])?.why, 'a finished its turn 1 h ago; PR #7 is open, nothing waits on a person', 'its worker is on it, idle');
  const moved = workLiveAll([item('w15', { sessionIds: ['a'], createdAt: ago(10), setAside: { a: { at: ago(2), kind: 'released' } } }), item('w16', { sessionIds: ['a'], createdAt: ago(1) })], { session: () => session('a', { status: 'running' }), now: NOW });
  assert.equal(moved.get('w15')?.why, 'its worker a moved on to w16');
});

test('workState: counts per state', () => {
  const n = liveCounts([{ state: 'working', why: '' }, { state: 'stalled', why: '' }, { state: 'stalled', why: '' }]);
  assert.deepEqual(n, { working: 1, sleeping: 0, waiting: 0, queued: 0, blocked: 0, paused: 0, followup: 0, stalled: 2 });
});

// ---- w691: a worker that waits on a person is Waiting on input, never Working; a dead agent host is Blocked ----

/** w665's last report, as the ledger log holds it (worker d558ba14, 2026-10-08 01:52 UTC). */
const W665_REPORT = "Nothing more to run until the m3 is back.\n\nw665: still open: m3 reboot and login (a person), then naming the faulting pass with `cbdiag` (run 9), the fix and regression test, the arm64 float-drift fix, Ben's launch-option decision";
const BEN_ONLY = { requestedBy: BEN, requesters: [BEN] };

test('w691: w665 as it was: idle with a check-in pending and "(a person)" on its still-open line is Waiting on input, not Working', () => {
  const w = item('w665', { sessionIds: ['d'], ...BEN_ONLY });
  const d = session('d', { status: 'idle', lastResult: W665_REPORT, wakeAt: new Date(NOW + 2 * 3_600_000).toISOString(), wakeNote: 'is the m3 back?' });
  const l = one(w, [d]);
  assert.deepEqual([l?.state, l?.waitsOn], ['waiting', ['Ben']]);
  assert.match(l!.why, /^d's report says a person must act: "w665: still open: m3 reboot and login \(a person\)/);
  // Without the backstop's words, the same worker is Sleeping on its check-in (the case the declaration is for).
  assert.equal(one(w, [{ ...d, lastResult: 'w665: still open: the m3 reboot and login' }])?.state, 'sleeping');
  // Stopped until the check-in is the same.
  assert.equal(one(w, [{ ...d, status: 'stopped' }])?.state, 'waiting');
});

test('w691: a worker that declared it waits on a person is Waiting on input (on who), also with a check-in pending, with or without the words', () => {
  const w = item('w665', { sessionIds: ['d'], ...BEN_ONLY });
  const declared = session('d', { status: 'idle', lastResult: 'Done for now.', wakeAt: new Date(NOW + 6 * 3_600_000).toISOString(), waitingOn: { who: 'Ben', what: 'reboot the m3 and log in', at: ago(8) } });
  const l = one(w, [declared]);
  assert.deepEqual([l?.state, l?.waitsOn], ['waiting', ['Ben']]);
  assert.equal(l!.why, 'd waits on Ben: reboot the m3 and log in (since 8 h ago)');
  // Several people, and a running background job: the declaration still wins (the person is the next step).
  const two = one(w, [{ ...declared, waitingOn: { ...declared.waitingOn!, who: 'Ben and Lothsahn' }, backgroundJobs: [{ type: 'bash', description: 'CI on PR #5' }] }]);
  assert.deepEqual([two?.state, two?.waitsOn], ['waiting', ['Ben', 'Lothsahn']]);
  // Mid-turn: working. A message ends the declaration; even before that, a running worker works.
  assert.equal(one(w, [{ ...declared, status: 'running' }])?.state, 'working');
  // A declaration for one request does not make the worker's other requests wait.
  const a = item('w1', { sessionIds: ['d'], createdAt: ago(5) });
  const b = item('w2', { sessionIds: ['d'], createdAt: ago(5), links: { d: { at: ago(4), how: 'linked' } } });
  const scoped = { ...declared, waitingOn: { ...declared.waitingOn!, request: 'w2' } };
  assert.equal(one(a, [scoped], [b])?.state, 'sleeping', 'w1 is not the one it waits on');
  assert.equal(one(b, [scoped], [a])?.state, 'waiting');
});

test('w691: the backstop reads the still-open line only, for this request, and only person words ("waiting for CI" is a machine)', () => {
  const at = (line: string, people: string[] = []) => personWaitIn(`Did the work.\n${line}`, 'w7', people);
  const yes: [string, string | undefined][] = [
    ['w7: still open: the m3 reboot (a person)', undefined],
    ['w7: still open: needs a person to log in to the m3', undefined],
    ['w7: still open: a human must plug in the dongle', undefined],
    ['w7: still open: waiting for Ben to reboot the m3', 'Ben'],
    ['w7: still open: waiting on Lothsahn to approve the release', 'Lothsahn'],
    ["w7: still open: needs Ben's approval of the launch option", 'Ben'],
    ['**w7**: still open: blocked on Ben to reboot', 'Ben'],
    ['NOT DONE: w7: waiting for Ben to answer', 'Ben'],
  ];
  for (const [line, who] of yes) assert.equal(at(line)?.who, who, line);
  for (const line of ['w7: still open: waiting for CI to finish', 'w7: still open: waiting on Steam to process the build', 'w7: still open: the nightly run', 'w7: still open: a personal review of the diff', 'w7: still open: persons.json']) assert.equal(at(line), undefined, line);
  // Another request's line, or a mention outside a still-open line, is not this request waiting on a person.
  assert.equal(at('w8: still open: waiting for Ben to reboot'), undefined);
  assert.equal(personWaitIn('Ben is a person who might look later. w7 is going well.', 'w7'), undefined);
  assert.equal(personWaitIn(undefined, 'w7'), undefined);
  // A requester's name that is not a plain first name still counts, as the requesters are the people.
  assert.equal(at('w7: still open: waiting for ben-the-tester to log in', ['ben-the-tester'])?.who, 'ben-the-tester');
  // A job still running (CI) outranks the backstop, not the declaration.
  const w = item('w7', { sessionIds: ['a'], ...BEN_ONLY });
  const report = 'w7: still open: merge, needs a person to click merge';
  const job = session('a', { status: 'idle', lastResult: report, backgroundJobs: [{ type: 'bash', description: 'CI on PR #9' }] });
  assert.equal(one(w, [job])?.state, 'working');
  assert.equal(one(w, [{ ...job, backgroundJobs: undefined }])?.state, 'waiting');
});

test('w691: a worker whose agent host did not start is Blocked on its machine and not Working, even when a daemon reports it mid-turn; it is Working again once the failure clears', () => {
  const w = item('w665', { sessionIds: ['d'], ...BEN_ONLY });
  const err = 'could not start its agent host: the agent host did not start';
  const failed = { machineId: 'm3', hostFailure: { at: ago(0.2), error: err } };
  for (const status of ['error', 'running', 'starting', 'idle'] as const) {
    const l = one(w, [session('d', { status, ...failed })]);
    assert.deepEqual([l?.state, l?.waitsOn], ['blocked', ['m3']], status);
    assert.match(l!.why, /^d: its agent host did not start on m3 \(could not start its agent host: the agent host did not start; 12 min ago\)$/);
  }
  // Another worker of the request that really runs keeps it Working.
  const w2 = item('w5', { sessionIds: ['d', 'e'] });
  assert.equal(one(w2, [session('d', { status: 'error', ...failed }), session('e', { status: 'running' })])?.state, 'working');
  // Cleared (its host's first event): the same session is Working again.
  assert.equal(one(w, [session('d', { status: 'running', machineId: 'm3' })])?.state, 'working');
  // A declared wait on a person and a dead host: nothing can run, so Blocked on the machine says what the dispatcher must fix.
  assert.equal(one(w, [session('d', { status: 'idle', ...failed, waitingOn: { who: 'Ben', what: 'reboot', at: ago(1) } })])?.state, 'blocked');
});

test("w754: w750 as it was: a request blocked on other requests' gates is Blocked, not Working, however many check-ins its worker left; a running job or a mid-turn worker still is Working", () => {
  const gate = (ref: string, kind: 'request' | 'pr' = 'request') => ({ kind, ref, what: kind === 'pr' ? `PR ${ref} merged` : `${ref} finishing`, at: ago(1), by: 'dispatcher' });
  const w = item('w750', { status: 'blocked', sessionIds: ['0ab'], blocked: gate('w752'), alsoBlocked: [gate('Final-Factory/FinalFactory#1291', 'pr')] });
  const polling = session('0ab', { status: 'idle', wakeAt: new Date(NOW + 20 * 60_000).toISOString(), wakeNote: "w750: check PR #1291 (w727) and w752's PR" });
  const l = one(w, [polling]);
  assert.deepEqual([l?.state, l?.waitsOn], ['blocked', ['w752 finishing', 'PR Final-Factory/FinalFactory#1291 merging']]);
  assert.match(l!.why, /^w752 finishing; also PR Final-Factory\/FinalFactory#1291 merged \(since 1 h ago, set by dispatcher\)$/);
  // The same request, not blocked yet (the stored status is active): the check-in alone is Sleeping (w11865).
  assert.equal(one({ ...w, status: 'active', blocked: undefined, alsoBlocked: undefined }, [polling])?.state, 'sleeping');
  // Stopped until its check-in, the same worker: still Blocked.
  assert.equal(one(w, [{ ...polling, status: 'stopped' }])?.state, 'blocked');
  // Mid-turn it works (it is answering a message); a background job it runs is work too.
  assert.equal(one(w, [{ ...polling, status: 'running' }])?.state, 'working');
  assert.equal(one(w, [{ ...polling, backgroundJobs: [{ type: 'bash', description: 'CI on PR #5' }] }])?.state, 'working');
  // A person's hold beats it: a question to the requester is Waiting on input, with the gates kept underneath.
  assert.equal(one({ ...w, status: 'question', question: { text: 'Hold?', at: ago(1) } }, [polling])?.state, 'waiting');
});

// ---- w915: a worker holds every open request it was sent and has not let go of; w909 showed Stalled while its worker was on w911 ----

const sentAt = (id: string, at: string, o: Partial<WorkItem> = {}) => item(id, { sessionIds: ['a'], createdAt: ago(10), links: { a: { at, how: 'sent' } }, ...o });
const live915 = (items: WorkItem[], sessions: SessionInfo[]) => workLiveAll(items, { session: (id) => sessions.find((s) => s.id === id), now: NOW });

test('w915: a worker sent wA, then wB, mid-turn on both: both show Working, each shared with the other', () => {
  const wA = sentAt('w909', ago(5));
  const wB = sentAt('w911', ago(1));
  const all = live915([wA, wB], [session('a', { status: 'running' })]);
  assert.equal(all.get('w909')?.state, 'working', 'w909 was Stalled "its worker moved on to w911" while the worker was mid-turn on its PR');
  assert.equal(all.get('w911')?.state, 'working');
  assert.match(all.get('w909')!.why, /^a mid-turn, shared with w911$/);
  assert.match(all.get('w911')!.why, /^a mid-turn, shared with w909$/);
  assert.deepEqual([...holdsOf('a', [wA, wB]).held].sort(), ['w909', 'w911']);
  assert.deepEqual([...servedBy('a', [wA, wB])], ['w911'], 'the current turn still serves one (spend, the wrap-up and who a request waits on read that)');
});

test('w915: held between turns too: a background job keeps the first request Working and a check-in keeps it Sleeping', () => {
  const wA = sentAt('w909', ago(5));
  const wB = sentAt('w911', ago(1));
  const idleWithJob = session('a', { status: 'idle', backgroundTasks: 1, wakeAt: new Date(NOW + 20 * 60_000).toISOString(), wakeNote: 'CI on PR #1404' });
  const allJob = live915([wA, wB], [idleWithJob]);
  assert.equal(allJob.get('w909')?.state, 'working');
  assert.match(allJob.get('w909')!.why, /between turns: .*shared with w911/);
  const idleWithCheckIn = session('a', { status: 'idle', wakeAt: new Date(NOW + 20 * 60_000).toISOString(), wakeNote: 'CI on PR #1404' });
  const all = live915([wA, wB], [idleWithCheckIn]);
  assert.equal(all.get('w909')?.state, 'sleeping');
  assert.match(all.get('w909')!.why, /idle between turns, shared with w911/);
  const idle = live915([wA, wB], [session('a', { status: 'idle', lastActivityAt: ago(0.1) })]);
  assert.equal(idle.get('w909')?.state, 'stalled', 'nothing running and no check-in: nothing works on it');
  assert.match(idle.get('w909')!.why, /^a finished its turn 6 min ago, nothing waits on a person$/);
});

test('w915: a worker that reported wA DONE and was then sent wB: wA is not Working', () => {
  const wA = sentAt('w909', ago(5), { done: { a: { at: ago(2), report: 'Moved the jobs.\nDONE: w909' } } });
  const wB = sentAt('w911', ago(1));
  const all = live915([wA, wB], [session('a', { status: 'running' })]);
  assert.equal(all.get('w909')?.state, 'stalled');
  assert.equal(all.get('w909')?.why, 'its worker a moved on to w911');
  assert.equal(all.get('w911')?.state, 'working');
  assert.deepEqual([...holdsOf('a', [wA, wB]).held], ['w911']);
});

test('w915: a request the worker was asked to wrap up and said nothing about is released; being sent it again holds it again', () => {
  const released = sentAt('w909', ago(5), { setAside: { a: { at: ago(0.9), kind: 'released' } } });
  const wB = sentAt('w911', ago(1));
  assert.equal(live915([released, wB], [session('a', { status: 'running' })]).get('w909')?.state, 'stalled');
  const resent = { ...released, links: { a: { at: ago(0.5), how: 'sent' as const } } };
  const all = live915([resent, wB], [session('a', { status: 'running' })]);
  assert.equal(all.get('w909')?.state, 'working', 'sent w909 again, after letting it go');
});

test('w915: a request the worker set aside shows Paused: worker on wB first, not Stalled; it holds again when wB closes or is DONE', () => {
  const paused = sentAt('w909', ago(5), { setAside: { a: { at: ago(0.9), kind: 'paused', for: 'w911' } } });
  const wB = sentAt('w911', ago(1));
  const run = [session('a', { status: 'running' })];
  const all = live915([paused, wB], run);
  assert.deepEqual([all.get('w909')?.state, all.get('w909')?.why], ['paused', 'worker a on w911 first']);
  assert.equal(all.get('w911')?.state, 'working');
  assert.deepEqual([...holdsOf('a', [paused, wB]).held], ['w911']);
  // wB done by this worker: the pause is over, w909 is the worker's again (idle: nothing works on it).
  const done = { ...wB, done: { a: { at: ago(0.2), report: 'DONE: w911' } } };
  assert.equal(live915([paused, done], [session('a', { status: 'idle', lastActivityAt: ago(0.1) })]).get('w909')?.state, 'stalled');
  assert.equal(live915([paused, done], run).get('w909')?.state, 'working');
  assert.equal(live915([paused, { ...wB, status: 'done' }], run).get('w909')?.state, 'working', 'wB closed: held again');
  // A stopped worker pausing nothing: no Paused label that nobody stands behind.
  assert.equal(live915([paused, wB], [session('a', { status: 'stopped', lastActivityAt: ago(0.5) })]).get('w909')?.state, 'stalled');
  const again = { ...paused, links: { a: { at: ago(0.5), how: 'sent' as const } } };
  assert.equal(live915([again, wB], run).get('w909')?.state, 'working', 'sent w909 again: the pause is void');
});

test('w915: held does not borrow the other request\'s question for a person', () => {
  const wA = sentAt('w909', ago(5));
  const wB = sentAt('w911', ago(1));
  const ask = [session('a', { status: 'idle', lastResult: 'Merged #9. Should I also bump the version?', lastActivityAt: ago(0.1) })];
  const all = live915([wA, wB], ask);
  assert.equal(all.get('w911')?.state, 'waiting');
  assert.equal(all.get('w909')?.state, 'stalled', 'the question is about the request the turn was on');
});

test('workState: a Working request names the machines its working workers run on, each once (w1104)', () => {
  const w = item('w1', { sessionIds: ['a', 'b', 'c', 'd'] });
  const at = (machineId: string, machineSandbox: string) => ({ machineId, machineSandbox });
  assert.deepEqual(one(w, [session('a', { status: 'running', ...at('lothdesktop', 'slot1') })])?.machines, ['lothdesktop']);
  assert.deepEqual(
    one(w, [session('a', { status: 'running', ...at('lothdesktop', 'slot1') }), session('b', { status: 'running', ...at('beast', 'agent-a') }), session('c', { status: 'starting', ...at('lothdesktop', 'slot2') })])?.machines,
    ['lothdesktop', 'beast'],
    'two workers on one machine show it once; several machines each once, in the workers’ order',
  );
  assert.deepEqual(one(w, [session('a', { status: 'running', machineId: 'm3/slot2' })])?.machines, ['m3'], 'the machine part of "<machine>/<slot>"');
  assert.deepEqual(one(w, [session('a', { status: 'idle', ...at('beast', 'agent-a') }), session('b', { status: 'running', ...at('m3', 'slot1') })])?.machines, ['m3'], 'only the workers that make it Working');
  assert.equal(one(w, [session('a', { status: 'running', sandboxId: 'alpha' })])?.machines, undefined, 'a worker on no machine names none');
  assert.equal(one(item('w2', { ffbox: { requestId: 'r', state: 'accepted', class: 'fenced', sentAt: ago(1) } }))?.machines, undefined, 'FFBox runs it: no machine of ours');
  const between = one(w, [session('a', { status: 'idle', backgroundTasks: 1, wakeAt: new Date(NOW + 20 * 60_000).toISOString(), wakeNote: 'CI', ...at('beast', 'agent-a') })]);
  assert.equal(between?.state, 'working', 'a background job keeps it Working between turns');
  assert.deepEqual(between?.machines, ['beast']);
});

test('workState: only a Working request names machines; waiting, queued and blocked ones do not (w1104)', () => {
  const w = item('w1', { sessionIds: ['a'], status: 'question', question: { text: 'Which save?', at: ago(1) } });
  const l = one(w, [session('a', { status: 'idle', machineId: 'beast', machineSandbox: 'agent-a' })]);
  assert.equal(l?.state, 'waiting');
  assert.equal(l?.machines, undefined);
});

// ---- w1504: a person-wait counts until that person answers or a PR it names merges; Blocked wins over an older one ----

/** w1243 as it was (2026-10-19 01:08): worker 26d27a69's old report, 0db9f8a2's later one, Ben's notes, then the block on w1438. */
const W1243_OLD = 'Two-peer run needs Windows.\n\nw1243: still open: waiting on Ben to route the two-peer run for PR #1699 to a Windows machine; then merge';
const W1243_NEW = 'w1243: still open: the big-save radius-3-versus-4 A/B in the overnight BEAST window (from 2026-10-18 04:00 UTC), then the doc PR with the results and a recommendation';
const w1243 = (o: Partial<WorkItem> = {}) =>
  item('w1243', {
    ...BEN_ONLY,
    sessionIds: ['26d27a69', '0db9f8a2'],
    links: { '26d27a69': { at: ago(100), how: 'sent' }, '0db9f8a2': { at: ago(90), how: 'sent' } },
    ...o,
  });
const w1243Workers = () => [
  session('26d27a69', { status: 'stopped', lastResult: W1243_OLD, lastResultAt: ago(80), lastActivityAt: ago(3) }),
  session('0db9f8a2', { status: 'stopped', lastResult: W1243_NEW, lastResultAt: ago(40), lastActivityAt: ago(3) }),
];
const BENS_NOTE = { at: ago(30), by: 'Ben', text: "Ben's answer, his words: \"Run it overnight on BEAST with nothing else running\"" };
const ON_W1438 = { kind: 'request' as const, ref: 'w1438', what: "w1438's perf benches finishing", at: ago(2), by: 'dispatcher' };

test('w1504: w1243 as it was: a waiting-on-Ben report, then Ben\'s note, then blocked on w1438 is Blocked, not Waiting on input', () => {
  // The report alone: Waiting on input on Ben, its worker named (the slot's badge reads it).
  const asked = one(w1243(), w1243Workers());
  assert.deepEqual([asked?.state, asked?.waitsOn, asked?.worker], ['waiting', ['Ben'], '26d27a69']);
  // Ben's note after it answers it: nothing waits on Ben any more.
  assert.notEqual(one(w1243({ notes: [BENS_NOTE] }), w1243Workers())?.state, 'waiting');
  // And blocked on w1438: Blocked, on w1438.
  const blocked = one(w1243({ notes: [BENS_NOTE], status: 'blocked', blocked: ON_W1438 }), w1243Workers());
  assert.equal(blocked?.state, 'blocked');
  assert.match(blocked!.waitsOn!.join(' '), /w1438/);
  assert.equal(blocked?.worker, undefined);
  // A note from someone else, or one older than the report, answers nothing.
  assert.equal(one(w1243({ notes: [{ ...BENS_NOTE, by: 'Lothsahn' }] }), w1243Workers())?.state, 'waiting');
  assert.equal(one(w1243({ notes: [{ ...BENS_NOTE, at: ago(85) }] }), w1243Workers())?.state, 'waiting');
  // A [needs you] answer by Ben after the report settles it too.
  const needsYou = { key: 'report:26d27a69:x', kind: 'report' as const, question: 'route it', who: ['Ben'], to: ['ben'], at: ago(79), previews: [], prs: [], answered: { by: 'Ben', at: ago(20) } };
  assert.notEqual(one(w1243({ needsYou }), w1243Workers())?.state, 'waiting');
});

test('w1504: a person-wait ends when a pull request its line names merges after it, not before, and not while it is open', () => {
  const pr = (o: Partial<NonNullable<WorkItem['prs']>[number]>) => ({ repo: 'Final-Factory/FinalFactory', number: 1699, state: 'merged' as const, at: ago(70), ...o });
  assert.notEqual(one(w1243({ prs: [pr({})] }), w1243Workers())?.state, 'waiting', 'PR #1699 merged after the report');
  assert.equal(one(w1243({ prs: [pr({ at: ago(81) })] }), w1243Workers())?.state, 'waiting', 'merged before the report: the report still asks');
  assert.equal(one(w1243({ prs: [pr({ state: 'open', at: undefined })] }), w1243Workers())?.state, 'waiting', 'still open');
  assert.equal(one(w1243({ prs: [pr({ number: 1700 })] }), w1243Workers())?.state, 'waiting', 'another PR');
  assert.equal(personWaitSettled({ prs: [pr({})] }, Date.parse(ago(80)), ['Ben'], 'waiting on Ben to OK https://github.com/Final-Factory/FinalFactory/pull/1699'), `PR #1699, which it names, merged at ${ago(70).slice(0, 16).replace('T', ' ')}`);
  // Blocked on a request with the PR merged: Blocked.
  assert.equal(one(w1243({ prs: [pr({})], status: 'blocked', blocked: ON_W1438 }), w1243Workers())?.state, 'blocked');
});

test('w1504: on a blocked request a person-wait newer than its gates still shows Waiting on input; an older unanswered one does not', () => {
  const w = w1243({ status: 'blocked', blocked: ON_W1438 });
  // 26d27a69's report is older than the gate and unanswered: the gate set after it is what the request waits on.
  assert.equal(one(w, w1243Workers())?.state, 'blocked');
  // A report written after the gate: Waiting on input.
  const fresh = [w1243Workers()[0], session('0db9f8a2', { status: 'stopped', lastResult: 'w1243: still open: waiting on Ben to pick the save', lastResultAt: ago(1) })];
  const l = one(w, fresh);
  assert.deepEqual([l?.state, l?.worker], ['waiting', '0db9f8a2']);
  // A declaration after the gate: Waiting on input; one before it: Blocked; one Ben answered: Blocked.
  const declares = (at: string) => [w1243Workers()[0], session('0db9f8a2', { status: 'stopped', lastResult: W1243_NEW, lastResultAt: ago(40), waitingOn: { who: 'Ben', what: 'choose the save', at } })];
  assert.equal(one(w, declares(ago(1)))?.state, 'waiting');
  assert.equal(one(w, declares(ago(5)))?.state, 'blocked');
  assert.equal(one(w1243({ status: 'blocked', blocked: { ...ON_W1438, at: ago(9) }, notes: [{ ...BENS_NOTE, at: ago(0.5) }] }), declares(ago(1)))?.state, 'blocked');
});

test('w1504: a session from before lastResultAt reads its report time from its last activity', () => {
  const old = (activity: string) => [session('26d27a69', { status: 'stopped', lastResult: W1243_OLD, lastActivityAt: activity })];
  assert.notEqual(one(w1243({ sessionIds: ['26d27a69'], notes: [BENS_NOTE] }), old(ago(80)))?.state, 'waiting');
  assert.equal(one(w1243({ sessionIds: ['26d27a69'], notes: [BENS_NOTE] }), old(ago(10)))?.state, 'waiting');
});

// ---- w1812: one question from one worker on several requests is one wait; an answer on any of them settles all ----

/** Worker c28c5061 as on 2026-10-22: one waiting_on_person (no request named) while it held w1767 and w1768. */
const C28 = (o: Partial<SessionInfo['waitingOn']> = {}) =>
  session('c28c5061', { status: 'stopped', waitingOn: { who: 'Ben', what: 'Pick a direction for marking circuit structures, and one for the circuit view', at: ago(6), ...o } });
const circuits = (o: Partial<WorkItem> = {}, p: Partial<WorkItem> = {}) => [
  item('w1767', { ...BEN_ONLY, sessionIds: ['c28c5061'], links: { c28c5061: { at: ago(7), how: 'sent' } }, ...o }),
  item('w1768', { ...BEN_ONLY, sessionIds: ['c28c5061'], links: { c28c5061: { at: ago(7), how: 'linked' } }, ...p }),
];
const BEN_ANSWER = { at: ago(1), by: 'Ben', text: 'Go with B: the trace, with held-off structures powered down.' };

test('w1812: one declaration on two requests: Ben\'s note on one settles both; an older note, or another person\'s, settles neither', () => {
  const both = (o: Partial<WorkItem> = {}, p: Partial<WorkItem> = {}, s = C28()) => {
    const [a, b] = circuits(o, p);
    return [one(a, [s], [b])?.state, one(b, [s], [a])?.state];
  };
  // Before any answer: both wait on Ben (the declaration names no request, so it is on both).
  assert.deepEqual(both(), ['waiting', 'waiting']);
  // Ben answers on w1767: w1768 no longer waits on input either (what showed him the same questions again).
  const after = both({ notes: [BEN_ANSWER] });
  assert.ok(after.every((s) => s !== 'waiting'), String(after));
  // A note older than the question, or by someone else, answers nothing.
  assert.deepEqual(both({ notes: [{ ...BEN_ANSWER, at: ago(8) }] }), ['waiting', 'waiting']);
  assert.deepEqual(both({ notes: [{ ...BEN_ANSWER, by: 'Lothsahn' }] }), ['waiting', 'waiting']);
  // An answer to w1767's [needs you] of the same question settles w1768 too.
  const needsYou = { key: 'declared:c28c5061:' + ago(6), kind: 'declared' as const, question: 'Pick', who: ['Ben'], to: ['ben'], at: ago(6), previews: [], prs: [], answered: { by: 'Ben', at: ago(1) } };
  assert.ok(both({ needsYou }).every((s) => s !== 'waiting'));
});

test('w4238: an owner answering for the owner a wait names settles it at once, typed or clicked; a note by a third person or not for them does not', () => {
  // 2026-11-14: lothsahn answered Ben's questions on w4196, w4216 and w4125; each kept "Waiting on input on Ben" until its
  // worker reported again, because only a note BY the person waited on settled the wait.
  const one1 = (o: Partial<WorkItem>) => {
    const [a, b] = circuits(o);
    return one(a, [C28({ request: 'w1767' })], [b])?.state;
  };
  const LOTHS = { at: ago(1), by: 'Lothsahn', text: 'Go with B.' };
  assert.equal(one1({ notes: [LOTHS] }), 'waiting', 'a note by another person, not given for Ben, answers nothing');
  assert.notEqual(one1({ notes: [{ ...LOTHS, for: ['Ben'] }] }), 'waiting', 'given for Ben (w3606), it settles his wait');
  assert.equal(one1({ notes: [{ ...LOTHS, for: ['Ben'], at: ago(8) }] }), 'waiting', 'an answer older than the question settles nothing');
  assert.equal(one1({ notes: [{ ...LOTHS, for: ['Someone'] }] }), 'waiting', 'given for another person, it is not his');
  // The [needs you] record answered for him settles it too.
  const needsYou = { key: 'declared:c28c5061:' + ago(6), kind: 'declared' as const, question: 'Pick', who: ['Ben'], to: ['ben'], at: ago(6), previews: [], prs: [], worker: 'c28c5061', answered: { by: 'Lothsahn', at: ago(1), for: ['Ben'] } };
  assert.notEqual(one1({ needsYou }), 'waiting');
  assert.equal(personWaitSettled({ needsYou }, Date.parse(ago(6)), ['Ben'], 'x'), `Lothsahn answered it at ${ago(1).slice(0, 16).replace('T', ' ')}`);
  assert.equal(personWaitSettled({ needsYou: { ...needsYou, answered: { by: 'Lothsahn', at: ago(1) } } }, Date.parse(ago(6)), ['Ben'], 'x'), undefined);
});

test('w1812: different questions on different requests stay apart: a declaration for one request, or another "still open" line, is not answered by a note on the other', () => {
  // The declaration names w1768 only: Ben's note on w1767 is about w1767, and w1768 still waits.
  const s = C28({ request: 'w1768' });
  const [a, b] = circuits({ notes: [BEN_ANSWER] });
  assert.equal(one(b, [s], [a])?.state, 'waiting');
  // A report with two different "still open" lines: Ben's note on w1767 leaves w1768's own question standing.
  const report = 'Mocks done.\n\nw1767: still open: waiting on Ben to pick a marker direction\nw1768: still open: waiting on Ben to pick which green lines to calm';
  const r = session('c28c5061', { status: 'stopped', lastResult: report, lastResultAt: ago(6) });
  const [x, y] = circuits({ notes: [BEN_ANSWER] });
  assert.equal(one(y, [r], [x])?.state, 'waiting');
  // The same line on both (the ids left out) is one question: the note on w1767 settles w1768.
  const same = 'Mocks done.\n\nw1767: still open: waiting on Ben to pick the circuit view direction\nw1768: still open: waiting on Ben to pick the circuit view direction';
  const r2 = session('c28c5061', { status: 'stopped', lastResult: same, lastResultAt: ago(6) });
  assert.notEqual(one(y, [r2], [x])?.state, 'waiting');
});

test('w1812: questionShareKey: one declaration is one key; report lines are one key with the request ids left out; a dispatcher question is never shared', () => {
  assert.equal(questionShareKey('declared:c28c5061:2026-10-22T21:44:00Z'), 'declared:c28c5061:2026-10-22T21:44:00Z');
  assert.equal(questionShareKey(reportWaitKey('c28c5061', 'w1767: still open: waiting on Ben to pick')), questionShareKey(reportWaitKey('c28c5061', 'w1768: still open: waiting on Ben to pick')));
  assert.notEqual(questionShareKey(reportWaitKey('c28c5061', 'w1767: still open: waiting on Ben to pick')), questionShareKey(reportWaitKey('aa11bb22', 'w1768: still open: waiting on Ben to pick')));
  assert.equal(questionShareKey('question:2026-10-22T21:44:00Z'), undefined);
  // answerAfter: the newest answer of that person after the time, and where.
  const [a, b] = circuits({ notes: [BEN_ANSWER] }, { notes: [{ ...BEN_ANSWER, at: ago(0.5), text: 'and L on the keyboard' }] });
  assert.deepEqual(answerAfter([a, b], Date.parse(ago(6)), ['Ben']), { on: 'w1768', by: 'Ben', at: ago(0.5), note: 'and L on the keyboard' });
  assert.equal(answerAfter([a, b], Date.parse(ago(0.2)), ['Ben']), undefined);
  // w11569: what the orchestrator answered for them is not their answer, though its name begins with theirs.
  const [c] = circuits({ needsYou: { key: 'k', kind: 'report', at: ago(5), who: ['Ben Ryding'], to: ['ben'], question: 'Which?', previews: [], prs: [], answered: { at: ago(1), by: "Ben Ryding's orchestrator", orchestrator: true } } }, {});
  assert.equal(answerAfter([c], Date.parse(ago(6)), ['Ben Ryding']), undefined);
});

// ---------------------------------------------------------------- w1841: Stalled is only what nothing will move
// Ben, 2026-10-23, on six requests his Stalled filter showed: "why are these stalled?". Each case below is one of them, with
// the words its worker wrote.

const BENCH: WorkLiveFacts['benchLock'] = (m) => (m === 'beast' ? { owner: 'beast pid 4121 lothsahn w1739 timed run (/f/ffw/sandboxes/slot2)', since: ago(0.5) } : undefined);

test('w1841 (a): a worker an urgent release build paused is Blocked on that build, not Stalled; one paused between turns with nothing to bring it back is left as it was', () => {
  // w1475 and w1768 while w1836's 1.0.0.10 build held BEAST: told to pause mid-turn, they ended their turn with no status line.
  const w = item('w1475', { sessionIds: ['83aa4ecd'], prs: [{ repo: 'Final-Factory/FinalFactory', number: 1924, state: 'open' }] });
  const s = session('83aa4ecd', { status: 'idle', lastActivityAt: ago(0.2), lastResult: "I've paused for the urgent release build on BEAST (w1606, the dispatcher's hotfix build after 1.0.0.9 for w1836).", machineId: 'beast', machineSandbox: 'slot4' });
  const hold = { what: 'the 1.0.0.10 urgent release (Build 10, w1836)', machine: 'beast', told: true };
  assert.equal(one(w, [s])?.state, 'stalled', 'the bug: no hold known, Stalled');
  const l = workLive(w, { ...facts([w], [s]), buildHold: (id: string) => (id === '83aa4ecd' ? hold : undefined) })!;
  assert.deepEqual([l.state, l.waitsOn], ['blocked', ['the build on beast (the 1.0.0.10 urgent release (Build 10, w1836))']]);
  assert.match(l.why, /^83aa4ecd paused for the 1\.0\.0\.10 urgent release .* on beast; FF Factory tells it to carry on when the build is done$/);
  // Paused between turns (not told) with a check-in: Blocked too, as the build holds the check-in. With nothing: as before.
  const between = { ...hold, told: false };
  const withCheckIn = session('83aa4ecd', { status: 'idle', machineId: 'beast', wakeAt: new Date(NOW + 20 * 60_000).toISOString(), wakeNote: 'record the clips' });
  assert.equal(workLive(w, { ...facts([w], [withCheckIn]), buildHold: () => between })?.state, 'blocked');
  assert.equal(workLive(w, { ...facts([w], [s]), buildHold: () => between })?.state, 'stalled', 'nothing brings it back: the build is not what it waits on');
  // Mid-turn it is Working, build or not.
  assert.equal(workLive(w, { ...facts([w], [session('83aa4ecd', { status: 'running' })]), buildHold: () => hold })?.state, 'working');
});

test('w1841 (a): a report that waits on a bench lock a timed run holds is Blocked on that lock, check-in or not; a free lock is no wait', () => {
  const report = "w1475: still open: waiting on BEAST's bench lock (w1739's timed runs) for the player builds; then raid clip take 13, the UI tour and the balance runs.";
  assert.equal(benchWaitOf(report), 'beast');
  assert.equal(benchWaitOf('w1: still open: the editor waits on the bench lock'), '');
  assert.equal(benchWaitOf('w1: still open: waiting on Ben to look'), undefined);
  const w = item('w1475', { sessionIds: ['83aa4ecd'] });
  const idle = session('83aa4ecd', { status: 'idle', lastResult: report, machineId: 'beast' });
  const l = workLive(w, { ...facts([w], [idle]), benchLock: BENCH })!;
  assert.deepEqual([l.state, l.waitsOn], ['blocked', ["beast's bench lock"]]);
  assert.match(l.why, /^83aa4ecd waits on beast's bench lock \(held since 30 min ago: beast pid 4121 lothsahn w1739 timed run/);
  // Its check-in does not make it Sleeping while the lock is held (a gate, w754); a free lock leaves it to its check-in.
  const polling = session('83aa4ecd', { status: 'idle', lastResult: report, machineId: 'beast', wakeAt: new Date(NOW + 30 * 60_000).toISOString(), wakeNote: 'bench' });
  assert.equal(workLive(w, { ...facts([w], [polling]), benchLock: BENCH })?.state, 'blocked');
  assert.equal(workLive(w, { ...facts([w], [polling]), benchLock: () => undefined })?.state, 'sleeping');
  assert.equal(workLive(w, { ...facts([w], [idle]), benchLock: () => undefined })?.state, 'stalled', 'a free lock: Agents.resumeBenchWaits tells it');
  // A line naming no machine is read on the worker's own.
  const w2 = item('w2', { sessionIds: ['a'] });
  const own = session('a', { status: 'idle', lastResult: 'w2: still open: waiting for the bench lock before the timed leg', machineId: 'beast/slot2' });
  assert.equal(workLive(w2, { ...facts([w2], [own]), benchLock: BENCH })?.state, 'blocked');
});

test('w1841 (b): a wait on the reporter or a player through FFBox is Waiting on input on them, marked outside, not Stalled', () => {
  // w1778 as it was: worker d373b21a stopped 3 h ago with this line.
  const line = 'w1778: still open: waiting on the reporter Reteoteigam to answer in the Discord thread (when the asteroid vanished, whether rejoining brings it back); FFBox passes the answer on.';
  assert.equal(outsideWaitOf(line), 'the reporter Reteoteigam');
  assert.equal(outsideWaitOf('w1: still open: waiting on the player to send their save'), 'the player');
  assert.equal(outsideWaitOf('w1: still open: waiting on Ben to answer in the Discord thread', ['Ben']), undefined, 'a person of the team named first is a person');
  assert.equal(outsideWaitOf('w1: still open: waiting on Reteoteigam to answer in the Discord thread', ['Ben']), 'Reteoteigam');
  const notes = [{ at: ago(2.5), by: 'Ben', text: 'Ask the reporter through FFBox when it vanished and whether rejoining brings it back.' }];
  const w = item('w1778', { sessionIds: ['5abef826', 'd373b21a'], requestedBy: BEN, requesters: [BEN], notes });
  const first = session('5abef826', { status: 'stopped', lastActivityAt: ago(4), lastResult: 'w1778: still open: d373b21a runs the Linux (RADV) catch-up test on biscuit.' });
  const second = session('d373b21a', { status: 'stopped', lastActivityAt: ago(2), lastResultAt: ago(2), lastResult: `Asked FFBox to post the question.\n\n${line}` });
  const l = one(w, [first, second])!;
  assert.deepEqual([l.state, l.waitsOn, l.outside, l.worker], ['waiting', ['the reporter Reteoteigam'], true, 'd373b21a']);
  assert.match(l.why, /^d373b21a waits on the reporter Reteoteigam to answer through FFBox and Discord/);
  // A declaration naming the reporter is outside too; one on Ben stays a person's.
  const declared = session('d373b21a', { status: 'idle', waitingOn: { who: 'Reteoteigam (the reporter)', what: 'answer in the Discord thread when the asteroid vanished', at: ago(1) } });
  assert.deepEqual([one(w, [first, declared])?.state, one(w, [first, declared])?.outside], ['waiting', true]);
  assert.equal(one(w, [first, session('d373b21a', { status: 'idle', waitingOn: { who: 'Ben', what: 'pick a fix', at: ago(1) } })])?.outside, undefined);
});

test('w1841 (c): a wait on a person counts whichever worker of the request said it; a note another worker took up does not settle it', () => {
  // w1782 as it was: ac694f80 asked Ben to pick item 3's fix; Ben's later notes went to 8ef702f6 (item 2, the reopen), which
  // reported after them. The ledger said "Stalled (8ef702f6 stopped 2 h ago, nothing waits on a person)".
  const notes = [
    { at: ago(2.2), by: 'Ben', text: "Ben's answer on the Japanese recipe tooltip (PR #2239): merge it and make red counts easier to read." },
    { at: ago(1.1), by: 'Ben', text: "Reopened. Item 3 is still open: worker ac694f80 is waiting on Ben's pick of fix." },
  ];
  const w = item('w1782', { sessionIds: ['8ef702f6', 'ac694f80'], requestedBy: BEN, requesters: [BEN], notes });
  const asker = session('ac694f80', { status: 'stopped', lastActivityAt: ago(3.8), lastResultAt: ago(3.8), lastResult: 'w1782: still open: waiting on Ben to pick the Stay Separate fix (item 3)' });
  const otherLine = "Done on my side.\n\nw1782: still open: item 3 (the Stay Separate stations) is with worker ac694f80, waiting on Ben's pick; items 1, 2, 5 and 6 are finished on my side.";
  const other = session('8ef702f6', { status: 'stopped', lastActivityAt: ago(0.5), lastResultAt: ago(0.5), lastResult: otherLine });
  assert.deepEqual([one(w, [other, asker])?.state, one(w, [other, asker])?.waitsOn], ['waiting', ['Ben']]);
  // "Ben's pick" reads as a wait on Ben; and with 8ef702f6 silent on it, ac694f80's own wait stands.
  assert.equal(personWaitIn(otherLine, 'w1782', ['Ben'])?.who, 'Ben');
  const quiet = session('8ef702f6', { status: 'stopped', lastActivityAt: ago(0.5), lastResultAt: ago(0.5), lastResult: 'Done on my side.' });
  assert.equal(one(w, [quiet, asker])?.worker, 'ac694f80');
  // Another worker's answered [needs you] does not settle it either.
  const answered: WorkItem = { ...w, needsYou: { key: 'report:8ef702f6:x', kind: 'report', question: 'OK the tooltip', who: ['Ben'], to: ['ben'], at: ago(3), worker: '8ef702f6', previews: [], prs: [], answered: { by: 'Ben', at: ago(2.2) } } };
  assert.equal(one(answered, [quiet, asker])?.worker, 'ac694f80');
  // One worker alone: a note after its question still settles it (w1504).
  const alone = item('w9', { sessionIds: ['ac694f80'], requestedBy: BEN, requesters: [BEN], notes });
  assert.notEqual(one(alone, [session('ac694f80', { ...asker, lastResult: 'w9: still open: waiting on Ben to pick the fix' })])?.state, 'waiting');
});

test('w1841 (c): a worker that went on to other work keeps what it last said about this request, read from the log', () => {
  const log = [
    '02:13 wrap-up from worker ac694f80: w1782: still open: waiting on Ben to pick the Stay Separate fix (item 3); PR #2245 (item 4) to merge on green CI',
    '02:15 worker ac694f80: w1782: still open: waiting on Ben to pick the Stay Separate fix (item 3)',
    "02:15 [needs you] sent to ben's orchestrator: pick how to fix pasted mobile stations",
  ];
  const w = item('w1782', { sessionIds: ['ac694f80'], requestedBy: BEN, requesters: [BEN], log });
  const moved = session('ac694f80', { status: 'idle', lastResult: 'w1796: still open: CI on PR #2280' });
  assert.deepEqual(lastOpenLine(w, moved, NOW), { line: 'w1782: still open: waiting on Ben to pick the Stay Separate fix (item 3)', logged: true, at: Date.parse('2026-10-05T02:15:00Z') });
  const l = one(w, [moved])!;
  assert.deepEqual([l.state, l.waitsOn, l.worker], ['waiting', ['Ben'], 'ac694f80']);
  assert.match(l.why, /^ac694f80's last report on it says a person must act/);
  // Anything about that worker after it in the log (a message sent to it, an answer passed on) supersedes it.
  const later = item('w1782', { ...w, log: [...log, '03:50 ben: note: picked B; answers the [needs you] question: sent to its worker ac694f80, which resumes with it'] });
  assert.equal(lastOpenLine(later, moved, NOW), undefined);
  assert.notEqual(one(later, [moved])?.state, 'waiting');
});

test('w1841 (d): a worker waiting on the orchestrator for its own work stays Stalled, and the line says it is its own work', () => {
  const line = 'w1685: still open: waiting on the orchestrator to run the two-machine check `MP-W1685-black-hole-swallow-2p` (black-hole swallow, two peers) on a Windows or Linux pair, then the merge of PR #2254';
  assert.equal(ownWorkWait(line), true);
  assert.equal(ownWorkWait('w1: still open: waiting on the dispatcher to start a worker on biscuit for the RADV run'), false, "a second machine's worker is the dispatcher's");
  assert.equal(ownWorkWait('w1: still open: waiting on Ben to run the check'), false);
  const w = item('w1685', { sessionIds: ['d582a5da'], prs: [{ repo: 'Final-Factory/FinalFactory', number: 2254, state: 'open' }] });
  const l = one(w, [session('d582a5da', { status: 'idle', lastResult: line })])!;
  assert.equal(l.state, 'stalled');
  assert.match(l.why, /^d582a5da says it waits on the orchestrator: ".*"; that is its own work \(pair and two-machine checks, builds, its CI\): tell it to run it$/);
});

test('w2625: a worker waiting for someone to restart its agent host or tools is told nobody does: the ledger says any message restarts it', () => {
  // w2618's worker bcd8d4e5 on beast, 2026-10-30, which sat 2 h on it.
  const line = 'w2618: still open: waiting on the orchestrator to restart my agent host on beast so the new tool list loads';
  assert.equal(restartWait(line), true);
  assert.equal(ownWorkWait(line), false, 'not the own-work nudge too');
  for (const l of ['w1: still open: blocked until my session is restarted with the new tools', 'w1: still open: needs a reload of my MCP tools to see list_ffbox_files', 'w1: still open: waiting for my process to relaunch on the new code']) assert.equal(restartWait(l), true, l);
  for (const l of ['w1: still open: waiting for Unity to restart after the import', 'w1: still open: waiting on the editor process to restart', 'w1: still open: CI on PR #12', 'w1: still open: waiting on Ben to pick a host for the lobby', 'w1: still open: restart the game host, then the pair run']) assert.equal(restartWait(l), false, l);
  const w = item('w2618', { sessionIds: ['bcd8d4e5'] });
  const l = one(w, [session('bcd8d4e5', { status: 'idle', lastResult: line })])!;
  assert.equal(l.state, 'stalled');
  assert.match(l.why, /^bcd8d4e5 says it waits on the orchestrator: ".*"; nobody restarts a worker's agent host by hand \(w2625\): any message to it starts its next turn on its machine's code and tools$/);
});

test("w1841 (e): a worker waiting on files from another request's worker is Blocked on that request while it is open", () => {
  const line = "w1818: still open: needs the w1761 Calculations window stills with their census files, and a reference window's still and census, as attachments; then the proof run, the PR and the merge";
  assert.equal(requestWaitOf(line, 'w1818'), 'w1761');
  assert.equal(requestWaitOf('w1818: still open: the proof run, then the PR', 'w1818'), undefined);
  assert.equal(requestWaitOf('w1818: still open: needs w1818 stills', 'w1818'), undefined, 'not itself');
  // w2405: the request a report goes to, and a step after "then", are no wait.
  assert.equal(requestWaitOf('w2401: still open: four timed runs waiting for lothdesktop\'s exclusive bench ticket, then the "For w2396:" report', 'w2401'), undefined);
  assert.equal(requestWaitOf('w2401: still open: waiting for the bench ticket, then the report to w2396', 'w2401'), undefined);
  assert.equal(requestWaitOf("w2338: still open: waiting for w2335's worker to send its fix commit, then the fix-side legs", 'w2338'), 'w2335');
  assert.equal(requestWaitOf('w2338: still open: waiting for w2335\'s commit, to report "For w2335:" after', 'w2338'), 'w2335');
  // w2464: an id inside a name, a path or quotes is no wait; one standing alone still is.
  assert.equal(requestWaitOf('w2463: still open: waiting for leg 1 (BEAST) to host "w2450-same-beast", then step B, ff-leftovers and DONE', 'w2463'), undefined);
  for (const l of ['waiting for leg 1 to host w2450-same-beast', 'waiting for the w2450_proof capture', 'blocked on lobby `w2450`', 'waiting for ffbox-f/w2450 to build', 'waiting on specs/w2450/proofs', 'needs the w2450.zip save', "waiting on the lobby 'w2450-x'"]) {
    assert.equal(requestWaitOf(`w2463: still open: ${l}`, 'w2463'), undefined, l);
  }
  for (const l of ['waiting on w2450', 'blocked on w2450 finishing', "waiting for w2450's worker", 'blocked on w2450.', 'blocked on w2450, then the PR', 'blocked on (w2450)', 'waiting on w2450 - its report']) {
    assert.equal(requestWaitOf(`w2463: still open: ${l}`, 'w2463'), 'w2450', l);
  }
  const w = item('w1818', { sessionIds: ['b45c63e0'] });
  const s = session('b45c63e0', { status: 'stopped', lastResult: line });
  const l = one(w, [s], [item('w1761')])!;
  assert.deepEqual([l.state, l.waitsOn], ['blocked', ['w1761']]);
  assert.match(l.why, /^b45c63e0 waits on w1761: "w1818: still open: needs the w1761 Calculations window stills/);
  assert.equal(one(w, [s], [item('w1761', { status: 'done' })])?.state, 'stalled', 'a closed request is no blocker');
});

test('w9032 (w8486): a request blocked only on another request since its worker last said it waits on a person is Blocked on that request, not Waiting on the person', () => {
  const report = 'w8486: still open: waiting on lothsahn to pick the layout';
  const d = session('d', { status: 'idle', lastResult: report, lastResultAt: ago(3), lastActivityAt: ago(3) });
  const free = item('w8486', { sessionIds: ['d'], requestedBy: LOTH, requesters: [LOTH] });
  assert.equal(one(free, [d])?.state, 'waiting', 'without the gate it waits on lothsahn');
  const child = item('w8965', { status: 'active' });
  const gated = item('w8486', { sessionIds: ['d'], requestedBy: LOTH, requesters: [LOTH], status: 'blocked', blocked: { kind: 'request', ref: 'w8965', what: 'w8965 first', at: ago(1), by: 'w8486' } });
  const l = one(gated, [d], [child]);
  assert.equal(l?.state, 'blocked', String(l?.why));
  // A report written after the gate still counts: the worker asks a person anew.
  const later = one(gated, [{ ...d, lastResultAt: ago(0.5), lastActivityAt: ago(0.5) }], [child]);
  assert.equal(later?.state, 'waiting', String(later?.why));
});

test('w9482: a backlog larger than capacity: only requests with a live worker are Working; the undecided rest are Queued with what they wait for', () => {
  // 2026-12-16 22:44Z: ~150 FFU fix requests in the dispatcher's pile showed Working beside ~19 live workers (lothsahn: "If
  // they're queued why are they working in the dispatchers view?").
  const live = Array.from({ length: 3 }, (_, i) => item(`w${100 + i}`, { sessionIds: [`s${i}`] }));
  const pile = Array.from({ length: 12 }, (_, i) => item(`w${200 + i}`, { status: 'new', needs: 'agent', updatedAt: ago(0.2) }));
  const sessions = new Map(live.map((_, i) => [`s${i}`, session(`s${i}`, { status: 'running' })]));
  const all = [...live, ...pile];
  const states = workLiveAll(all, { session: (id) => sessions.get(id), room: [], agentRoom: [], now: NOW });
  const n = liveCounts(states.values());
  assert.equal(n.working, 3, 'only the three with a worker mid-turn');
  assert.equal(n.queued, 12);
  assert.deepEqual([states.get('w200')?.why, states.get('w200')?.roomOn], ['waiting for the dispatcher to decide it, since 12 min ago; no computer that could take it has an agent slot now', undefined]);
  // With room, it says where, and is not flagged WRONG: the dispatcher has not decided it yet (it turns Stalled past w2217's bound).
  const room = workLive(pile[0], { items: all, session: (id) => sessions.get(id), room: [], agentRoom: ['lothdesktop'], now: NOW });
  assert.deepEqual([room?.state, room?.why, room?.roomOn], ['queued', 'waiting for the dispatcher to decide it, since 12 min ago; lothdesktop has an agent slot for it', undefined]);
  // Room unknown: the dispatcher's decision alone.
  assert.equal(workLive(pile[0], { items: all, session: () => undefined, now: NOW })?.why, 'waiting for the dispatcher to decide it, since 12 min ago');
  // A queued one beside room keeps its WRONG flag (w643).
  const q = item('w300', { status: 'queued', needs: 'agent', queuedFor: { at: ago(1) } });
  assert.deepEqual(workLive(q, { items: [q], session: () => undefined, agentRoom: ['lothdesktop'], now: NOW })?.roomOn, ['lothdesktop']);
});

test('w10691: merged with a step left and its only worker stopped is Stalled, unless something brings it back', () => {
  const pr = { repo: 'Final-Factory/ffu', number: 3180, state: 'merged' as const, at: ago(4) };
  const w = item('w10476', { sessionIds: ['a'], prs: [pr], log: ['14:10 PR #3180 merged; still open: the regression check'] });
  const l = one(w, [session('a', { status: 'stopped', lastActivityAt: ago(3) })]);
  assert.equal(l?.state, 'stalled', `${l?.why}`);
  assert.match(l!.why, /nothing runs it: its worker a stopped, .*left: the regression check$/);
  assert.equal(one(w, [session('a', { status: 'error', lastActivityAt: ago(3) })])?.state, 'stalled');
  assert.equal(one(w, [])?.state, 'stalled', 'its worker is gone');
  assert.equal(one(w, [session('a', { status: 'stopped', lastActivityAt: ago(0.1) })])?.state, 'followup', 'just stopped: its next message may be on its way');
  assert.equal(one(w, [session('a')])?.state, 'followup', 'an idle worker is still there');
  assert.notEqual(one(w, [session('a', { status: 'stopped', lastActivityAt: ago(3) })], [], { a: 'waits for a slot' })?.state, 'stalled', 'a message waits to be sent to it');
  assert.equal(one(w, [session('a', { status: 'stopped', lastActivityAt: ago(3), wakeAt: ago(-0.2) })])?.state, 'sleeping', 'its check-in is pending');
  assert.equal(one({ ...w, sessionIds: ['a', 'b'] }, [session('a', { status: 'stopped', lastActivityAt: ago(3) }), session('b')])?.state, 'followup');
});

test('w10691: a CI wait (or CI hold) one request records counts for its worker\'s other requests on the same pull request', () => {
  const pr = { repo: 'Final-Factory/ffu', number: 3196, state: 'open' as const };
  const gate = { kind: 'ci' as const, ref: 'Final-Factory/ffu#3196', what: 'CI on ffu#3196', at: ago(1), by: 'a' };
  const other = item('w10547', { sessionIds: ['a'], prs: [pr], status: 'blocked', blocked: gate });
  const w = item('w10385', { sessionIds: ['a'], prs: [pr] });
  const a = session('a', { status: 'stopped' });
  const l = one(w, [a], [other]);
  assert.equal(l?.state, 'blocked', `${l?.why}`);
  assert.match(l!.why, /^CI on ffu#3196 .*recorded on w10547/);
  assert.equal(one(w, [a], [{ ...other, blocked: { ...gate, kind: 'pr', ciHold: 'w9.h1' } }])?.state, 'blocked', 'a CI hold');
  assert.equal(one({ ...w, status: 'stalled', stalled: { at: ago(1), kind: 'cut-off', reason: 'x' } }, [a], [other])?.state, 'blocked', 'the cleanup marked it before');
  assert.equal(one(w, [a, session('b')], [{ ...other, sessionIds: ['b'] }])?.state, 'stalled', "another worker's wait");
  assert.equal(one(w, [a], [{ ...other, status: 'active', blocked: undefined }])?.state, 'stalled', 'the wait is over');
});

test('w10691: a worker\'s open wait on one of its requests shows on its others, never over a person\'s answer or a wait back on itself', () => {
  const gate = { kind: 'ci' as const, ref: 'Final-Factory/ffu#3238', what: 'CI on ffu#3238', at: ago(1), by: 'worker a' };
  const w10248 = item('w10248', { sessionIds: ['a'], status: 'blocked', blocked: gate });
  const w = item('w9035', { sessionIds: ['a'] });
  const a = session('a', { status: 'stopped' });
  const l = one(w, [a], [w10248]);
  assert.equal(l?.state, 'blocked', `${l?.why}`);
  assert.match(l!.why, /^CI on ffu#3238 .*recorded on w10248/);
  assert.equal(one({ ...w, status: 'stalled', stalled: { at: ago(1), kind: 'cut-off', reason: 'x' } }, [a], [w10248])?.state, 'blocked', 'the cleanup marked it before');
  assert.equal(one(w, [a], [{ ...w10248, status: 'active', blocked: undefined }])?.state, 'stalled', 'the wait is over');
  assert.equal(one(w, [a, session('b')], [{ ...w10248, sessionIds: ['a', 'b'], blocked: { ...gate, by: 'worker b' } }])?.state, 'stalled', 'its end wakes another worker');
  const back = { kind: 'request' as const, ref: 'w9035', what: 'w9035 finishing', at: ago(1), by: 'worker a' };
  assert.equal(one(w, [a], [{ ...w10248, blocked: back }])?.state, 'stalled', 'it waits on this very request');
  const mid = item('w7', { status: 'blocked', blocked: back });
  assert.equal(one(w, [a], [{ ...w10248, blocked: { ...back, ref: 'w7' } }, mid])?.state, 'stalled', 'through a third');
  const asked = session('a', { status: 'stopped', lastResult: 'w9035: still open: waiting on Ben to pick the color' });
  assert.equal(one(w, [asked], [w10248])?.state, 'waiting', 'a person must act on it');
});

test('w11865: timer waits (live idle wake_me, stopped wake_me, time-only blocked_on) show Sleeping; active turns, jobs, and non-time blockers do not', () => {
  const future = new Date(NOW + 90 * 60_000).toISOString();
  // 1. Live idle worker on wake_me -> Sleeping
  const wIdle = item('w11865a', { sessionIds: ['s1'] });
  const idleWake = one(wIdle, [session('s1', { status: 'idle', wakeAt: future, wakeNote: 'check build' })]);
  assert.equal(idleWake?.state, 'sleeping');
  assert.match(idleWake!.why, /until 07:30 UTC at s1's check-in: “check build”; idle between turns/);

  // 2. Stopped worker on wake_me (without sandbox and with sandbox) -> Sleeping
  const wStopped = item('w11865b', { sessionIds: ['s2'] });
  assert.equal(one(wStopped, [session('s2', { status: 'stopped', wakeAt: future })])?.state, 'sleeping');
  const kept = one(wStopped, [session('s2', { status: 'stopped', wakeAt: future, machineSandbox: 'slot1' })]);
  assert.equal(kept?.state, 'sleeping');
  assert.match(kept!.why, /stopped \(keeps its sandbox\)/);

  // 3. Time-only blocked_on with future timestamp -> Sleeping
  const timeGate = { kind: 'time' as const, until: future, what: 'after the nightly run', at: ago(1), by: 'dispatcher' };
  const wTime = item('w11865c', { status: 'blocked', blocked: timeGate });
  const timed = one(wTime);
  assert.equal(timed?.state, 'sleeping');
  assert.match(timed!.why, /^until 07:30 UTC: after the nightly run/);

  // Mixed time + non-time blocker -> stays Blocked
  const reqGate = { kind: 'request' as const, ref: 'w999', what: 'w999 finishing', at: ago(1), by: 'dispatcher' };
  const wMixed = item('w11865d', { status: 'blocked', blocked: timeGate, alsoBlocked: [reqGate] });
  assert.equal(one(wMixed)?.state, 'blocked');

  // Unreadable time gate (cleared by hand) -> stays Blocked
  const wBadTime = item('w11865e', { status: 'blocked', blocked: { kind: 'time', until: 'soon', what: 'later', at: ago(1), by: 'dispatcher' } });
  assert.equal(one(wBadTime)?.state, 'blocked');

  // Past time gate -> stays Blocked until blockerWatch clears it
  const wPastTime = item('w11865f', { status: 'blocked', blocked: { kind: 'time', until: ago(1), what: 'earlier', at: ago(2), by: 'dispatcher' } });
  assert.equal(one(wPastTime)?.state, 'blocked');

  // Active mid-turn worker -> stays Working even if a check-in is set
  assert.equal(one(wIdle, [session('s1', { status: 'running', wakeAt: future })])?.state, 'working');

  // Between turns with a background job -> stays Working (even alongside a timer-sleeping sibling worker)
  const wTwo = item('w11865g', { sessionIds: ['s1', 's2'] });
  assert.equal(
    one(wTwo, [session('s1', { status: 'idle', wakeAt: future }), session('s2', { status: 'idle', backgroundTasks: 1, wakeAt: future })])?.state,
    'working',
  );
});

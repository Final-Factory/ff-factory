// w11350 (lothsahn, 2026-12-25): w11348, a 1-leg MP pair run for w11333 whose brief named no literal MP-* scenario id,
// was placed on m5/slot1 (macOS). ffnightly.py's preflight refused it ("peer a would be a multiplayer client on this Mac,
// which is refused"), nothing ran, and the request closed as done, releasing w11333 with no result.
//
// 1. A 1-leg pair run runs both host and client on one computer and fits Windows and Linux only: unfitWhy, pairRoom,
//    automatic placement and start_agent refuse a Mac and say why; multi-leg runs keep the present rule (a Mac may host
//    leg 1).
// 2. request_pair's brief and constraint text for a 1-leg run say Windows or Linux only (not a Mac).
// 3. A pair run that reports it did not run does not count as a result: it never deduplicates a re-filed request_pair,
//    disarms merge_on_green on sibling CI gates, and wakes the waiting worker with a clear notice that nothing was compared
//    and to file the run again.
// 4. If no Windows or Linux computer has room, a 1-leg pair run stays queued.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { macRefusedOneLeg, pairDidNotRun, pairReportDidNotRun, pairRoom, pairText, unfitWhy } from '../shared/capacity.ts';
import { blockerVerdict, type BlockerFacts } from '../shared/blockers.ts';
import type { Requester, WorkItem } from '../shared/types.ts';
import { pairCanFinish, pairNoPlacement, roomForWork, type RoomNow } from './placement.ts';
import { putRequests, setupOnMachine, startedFor, T0, twoComputers, until } from './orchestratorsTestKit.ts';
import { BlockerWatch } from './blockerWatch.ts';

const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };

const FIT = {
  beast: { platform: 'win32' },
  lothdesktop: { platform: 'win32' },
  biscuit: { platform: 'linux' },
  m3: { platform: 'darwin' },
  m5: { platform: 'darwin', noTimedRuns: "Ben's own Mac (w1861)" },
};

// w11348 as filed: a 1-leg MP pair run whose brief names NO literal MP-* scenario id.
const w11348 = (extra: Partial<WorkItem> = {}): WorkItem => ({
  id: 'w11348',
  title: 'Pair run for w11333: w11333 MP crafter recipe slot-rule agreement on PR #4930',
  brief:
    'Check multiplayer agreement (lockstep, 0 desyncs) for w11333 (PR #4930, commit dc5ae4af2e190dcb86cc48a80c625e4abe4a7500) on a single-machine host + client MP run.\n' +
    'Run a host + client multiplayer scenario via scripts/nightly/ffnightly.py that exercises crafter recipe setting.',
  priority: 'high',
  keys: [],
  requestedBy: LOTH,
  requesters: [LOTH],
  humanAsked: false,
  status: 'queued',
  queuedFor: { at: T0 },
  createdAt: T0,
  updatedAt: T0,
  sessionIds: [],
  needs: 'game',
  overlaps: [],
  asks: 0,
  log: [],
  pair: { legs: 1, for: 'w11333', pr: 'Final-Factory/FinalFactory#4930', commit: 'dc5ae4af2e190dcb86cc48a80c625e4abe4a7500' },
  ...extra,
});

test('w11350: 1-leg placement with only a Mac free queues (unfitWhy, pairRoom, roomForWork, auto-dispatch, start_agent)', async (t) => {
  const w = w11348();
  assert.equal(macRefusedOneLeg(w), true);
  assert.match(pairText(w.pair!), /^a pair run of 1 leg, on Windows or Linux only \(not a Mac: runs both host and client on one computer\)/);
  assert.match(unfitWhy(w, 'm5', FIT) ?? '', /m5 is a Mac, and a 1-leg pair run runs both the host and the client on one computer/);
  assert.match(unfitWhy(w, 'm3', FIT) ?? '', /m3 is a Mac, and a 1-leg pair run runs both the host and the client on one computer/);
  assert.equal(unfitWhy(w, 'beast', FIT), undefined);
  assert.equal(unfitWhy(w, 'biscuit', FIT), undefined);

  // Only Macs free: roomForWork returns no fitting computer and explains why; pairRoom refuses Mac-only room.
  const macOnly: RoomNow = { game: ['m5', 'm3'], agent: [], held: [], fit: FIT };
  const r = roomForWork(macOnly, w);
  assert.deepEqual(r.ids, []);
  assert.match(r.unfit.map((u) => u.why).join('\n'), /m5 is a Mac, and a 1-leg pair run/);
  assert.match(pairRoom(w, ['m5'], FIT).short ?? '', /needs 1 Windows or Linux computer with room/);

  // Automatic placement (autoDispatch live) and start_agent with only a Mac free.
  const env = await setupOnMachine(t, { autoDispatch: 'live' });
  const { store, agents, dispatcher, call } = env;
  store.putMachine({ ...store.machines.get('pc')!, platform: 'darwin' });
  putRequests(store, [
    { id: 'w11333', by: LOTH, status: 'active' },
    {
      id: 'w11348',
      by: LOTH,
      status: 'new',
      title: w.title,
      brief: w.brief,
      pair: w.pair,
      needs: 'game',
    },
  ]);

  // Auto-dispatch queues it instead of starting on the Mac.
  const step = agents.assessAutoDispatch(store.work.get('w11348')!, 'work_request');
  assert.equal(typeof step, 'function', 'auto-dispatch plans a queue action');
  if (typeof step === 'function') assert.equal(await step(), 'handled');
  assert.equal(store.work.get('w11348')!.status, 'queued', '1-leg pair stays queued when only a Mac is free');
  assert.deepEqual(store.work.get('w11348')!.sessionIds, []);

  // Re-checking capacity while still only a Mac is free keeps it queued (noop_stay_queued -> 'handled').
  assert.equal(agents.assessAutoDispatch(store.work.get('w11348')!, 'capacity_freed'), 'handled');
  assert.equal(store.work.get('w11348')!.status, 'queued');

  // Manual start_agent on the Mac is also refused with a clear reason.
  const refused = await call(dispatcher().info, 'start_agent', {
    work_id: 'w11348',
    prompt: 'Run the 1-leg MP check.',
    title: 'w11348 1-leg MP check',
    sandbox: 'pc/alpha',
  });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /pc is a Mac, and a 1-leg pair run runs both the host and the client on one computer, which a Mac refuses \(w665, w11350\): put it on a Windows or Linux computer.*Nothing was started\./);
  assert.deepEqual(store.work.get('w11348')!.sessionIds, []);
});

test('w11350: 1-leg placement with a Windows or Linux computer free goes there (skipping Mac) and request_pair text says so', async (t) => {
  const w = w11348();
  const rWin = roomForWork({ game: ['m5', 'beast'], agent: [], held: [], fit: FIT }, w);
  assert.deepEqual(rWin.ids, ['beast']);
  assert.deepEqual(pairRoom(w, ['m5', 'beast'], FIT), { pick: ['beast'] });

  const rLinux = roomForWork({ game: ['m5', 'biscuit'], agent: [], held: [], fit: FIT }, w);
  assert.deepEqual(rLinux.ids, ['biscuit']);
  assert.deepEqual(pairRoom(w, ['m5', 'biscuit'], FIT), { pick: ['biscuit'] });

  // End-to-end: request_pair writes Windows/Linux-only constraint and brief, and auto-dispatch picks the Linux box over the Mac.
  const env = await twoComputers(t, { autoDispatch: 'live' });
  const { store, agents } = env;
  store.putMachine({ ...store.machines.get('pc')!, platform: 'darwin' });
  store.putMachine({ ...store.machines.get('beast')!, platform: 'linux' });
  putRequests(store, [{ id: 'w11333', by: LOTH, status: 'active' }]);
  const worker = await startedFor(env, 'w11333');
  const filed = String(await worker.h.request_pair!({
    what: 'w11333 MP crafter recipe slot-rule agreement on PR #4930',
    brief: 'Run a single-machine host + client MP check via ffnightly.py; pass: 0 desyncs.',
    pr: '#4930',
    commit: 'dc5ae4af2e190dcb86cc48a80c625e4abe4a7500',
  }));
  assert.match(filed, /a pair run of 1 leg, on Windows or Linux only \(not a Mac: runs both host and client on one computer\)/);
  assert.match(filed, /new worker on Windows or Linux that runs the host and the client on its own computer, as soon as a Windows or Linux computer has room/);
  const pairId = /^Filed (w\d+)/.exec(filed)![1];
  const p = store.work.get(pairId)!;
  assert.equal(p.pair!.legs, 1);
  assert.equal(p.constraints, 'a pair run of 1 leg, on Windows or Linux only (not a Mac: runs both host and client on one computer)');
  assert.match(p.brief, /on Windows or Linux \(never a Mac: a Mac refuses a multiplayer client, w665\/w11350\)/);

  // Auto-dispatch places the 1-leg run on beast (Linux), never pc (Mac).
  p.status = 'queued';
  store.putWork(p);
  const step = agents.assessAutoDispatch(p, 'capacity_freed');
  assert.equal(typeof step, 'function');
  if (typeof step === 'function') assert.equal(await step(), 'handled');
  const started = store.work.get(pairId)!.pair!.started!;
  assert.equal(started.legs.length, 1);
  assert.ok(started.legs[0].sandbox.startsWith('beast/'), `expected Linux beast, got ${started.legs[0].sandbox}`);
});

test('w11350: 2-leg run with a Mac host is unchanged (placement, pairCanFinish, pairNoPlacement, start_agent)', async (t) => {
  const twoLeg = w11348({
    id: 'w11349',
    brief: 'Run host on leg 1 and client on leg 2 via lab.pair-m5-beast.json.',
    pair: { legs: 2, for: 'w11333', split: 'lab.pair-m5-beast.json' },
  });
  assert.equal(macRefusedOneLeg(twoLeg), false);
  assert.match(pairText(twoLeg.pair!), /^a pair run of 2 legs, on any computers, any OS \(a Mac only as the host, leg 1\)/);
  assert.equal(unfitWhy(twoLeg, 'm5', FIT), undefined);
  assert.deepEqual(roomForWork({ game: ['m5', 'beast'], agent: [], held: [], fit: FIT }, twoLeg).ids, ['m5', 'beast']);
  assert.deepEqual(pairRoom(twoLeg, ['beast', 'm5'], FIT), { pick: ['m5', 'beast'] });

  const places = [
    { id: 'm5', online: true, platform: 'darwin', sandboxes: [] },
    { id: 'beast', online: true, platform: 'win32', sandboxes: [] },
  ] as unknown as Parameters<typeof pairCanFinish>[0];
  assert.equal(pairCanFinish(places, {}, twoLeg), true);
  assert.equal(pairNoPlacement(places, {}, twoLeg), undefined);

  // start_agent starts leg 1 on Mac (host) and leg 2 on Windows (client) as before.
  const env = await twoComputers(t);
  const { store, dispatcher, call } = env;
  store.putMachine({ ...store.machines.get('pc')!, platform: 'darwin' });
  store.putMachine({ ...store.machines.get('beast')!, platform: 'win32' });
  putRequests(store, [
    { id: 'w11333', by: LOTH, status: 'blocked' },
    { id: 'w11349', by: LOTH, status: 'queued', title: twoLeg.title, brief: twoLeg.brief, pair: twoLeg.pair },
  ]);
  const ok = await call(dispatcher().info, 'start_agent', {
    work_id: 'w11349',
    prompt: 'Run the 2-leg split pair.',
    title: 'w11349 2-leg pair',
    sandbox: 'pc/alpha',
    pair_sandboxes: ['beast/slot1'],
  });
  assert.equal(ok.isError, false, ok.text);
  assert.deepEqual(store.work.get('w11349')!.pair!.started!.legs.map((l) => l.sandbox), ['pc/alpha', 'beast/slot1']);
});

test('w11350: pairReportDidNotRun detects no-run reports without false positives on real runs', () => {
  assert.equal(pairReportDidNotRun('**TL;DR:** Closing w11348 as **NOT RUN / FAILED (platform blocker)** — 0 scenarios run.'), true);
  assert.equal(pairReportDidNotRun('For w11333: NOT RUN — preflight refused launching a multiplayer client on Mac.'), true);
  assert.equal(pairReportDidNotRun('The check did not run because the sandbox was on macOS.'), true);
  assert.equal(pairReportDidNotRun('Nothing was compared; re-file request_pair on Windows.'), true);
  assert.equal(pairReportDidNotRun('At Low Mandatory Level: run nothing, this computer was the wrong one.'), true);

  // Real runs must NOT be flagged as did-not-run.
  assert.equal(pairReportDidNotRun('For w11333: PASS, 0 desyncs, 400 heartbeats compared on commit dc5ae4af. Build did not run (cached player).'), false);
  assert.equal(pairReportDidNotRun('For w11333: FAIL, 2 desyncs on MP-blueprint-recipe-client-sets at tick 120.'), false);
  assert.equal(pairReportDidNotRun(''), false);
});

test('w11350: a pair run that closes without having run does not count as a result, wakes its waiter to re-file, disarms merge_on_green, and never deduplicates request_pair', async (t) => {
  const env = await twoComputers(t);
  const { store, agents, o } = env;
  o.statusAskDelayMs = 3_600_000;
  store.putMachine({ ...store.machines.get('pc')!, platform: 'win32' });
  store.putMachine({ ...store.machines.get('beast')!, platform: 'linux' });
  putRequests(store, [
    {
      id: 'w11333',
      by: LOTH,
      status: 'active',
      prs: [{ repo: 'Final-Factory/FinalFactory', number: 4930, url: 'https://github.com/Final-Factory/FinalFactory/pull/4930', state: 'open' }],
    },
  ]);
  const w11333Worker = await startedFor(env, 'w11333');
  const filed = String(await w11333Worker.h.request_pair!({
    what: 'w11333 MP crafter recipe slot-rule agreement on PR #4930',
    brief: 'Run host + client MP check via ffnightly.py; pass: 0 desyncs.',
    pr: '#4930',
    commit: 'dc5ae4af2e190dcb86cc48a80c625e4abe4a7500',
  }));
  const pairId = /^Filed (w\d+)/.exec(filed)![1];

  // Simulate w11348 closing as done with a "NOT RUN / FAILED (platform blocker)" report (as happened on m5/slot1).
  const noRunReport =
    `**TL;DR:** Closing ${pairId} (1-leg MP pair run for w11333, PR #4930) as **NOT RUN / FAILED (platform blocker)**.\n\n` +
    `For w11333: NOT RUN / FAILED (platform blocker) — commit dc5ae4af2e190dcb86cc48a80c625e4abe4a7500 could not run; desync count: N/A (0 scenarios run).\n` +
    `Learned: problem: preflight refused.\n` +
    `DONE: ${pairId}`;

  // Start the pair leg on beast so it can close with DONE.
  const ok = await env.call(env.dispatcher().info, 'start_agent', {
    work_id: pairId,
    prompt: 'Run the pair check.',
    title: `${pairId} pair check`,
    sandbox: 'beast/slot1',
  });
  assert.equal(ok.isError, false, ok.text);
  const legSid = store.work.get(pairId)!.pair!.started!.legs[0].session;
  await until('leg finishes first turn', () => store.sessions.get(legSid)!.status === 'idle');

  // Close the pair run with the no-run report.
  const p = store.work.get(pairId)!;
  const legSession = { ...store.sessions.get(legSid)!, lastResult: noRunReport, lastActivityAt: new Date(Date.now() + 60_000).toISOString() };
  store.putSession(legSession);
  o.workerTurnEnded(legSession, noRunReport);
  assert.equal(p.status, 'done');
  assert.equal(p.pair!.didNotRun, true, 'pair marked didNotRun');
  assert.equal(pairDidNotRun(p), true);

  // blockerVerdict reports clearly that it closed without running.
  const gate = store.work.get('w11333')!.blocked!;
  const verdict = blockerVerdict(gate, { now: Date.now(), work: (id) => store.work.get(id.toLowerCase()) } as BlockerFacts, 'w11333');
  assert.equal(verdict.state, 'clear');
  assert.match(verdict.why, /closed without running the check \(nothing was compared; w11350\)/);

  // BlockerWatch clears w11333's gate and resumes w11333's worker with an unmistakable notice to re-file (not treat as a result).
  const bw = new BlockerWatch({ store, orchestrators: o });
  await bw.tick();
  assert.equal(store.work.get('w11333')!.status, 'active');
  const resumeNote = store.work.get('w11333')!.gateResumes?.find((r) => r.session === w11333Worker.id)?.note ?? '';
  assert.match(resumeNote, /closed WITHOUT running the check \(nothing was compared; it does NOT count as a pair-run result, w11350\)/);
  assert.match(resumeNote, /Do NOT treat this as a pass or fail or merge on it — call request_pair again to file a fresh pair run/);

  // Re-filing request_pair for the exact same PR and commit (even without retry: true) files a fresh pair run instead of deduplicating against the no-run pair.
  const refiled = String(await w11333Worker.h.request_pair!({
    what: 'w11333 MP crafter recipe slot-rule agreement on PR #4930 (re-file)',
    brief: 'Run host + client MP check via ffnightly.py; pass: 0 desyncs.',
    pr: '#4930',
    commit: 'dc5ae4af2e190dcb86cc48a80c625e4abe4a7500',
  }));
  assert.match(refiled, /^Filed w\d+, a pair run of 1 leg, on Windows or Linux only/, 'no-run pair did not block re-filing');
  const newPairId = /^Filed (w\d+)/.exec(refiled)![1];
  assert.notEqual(newPairId, pairId);

  // Sibling CI gate with mergeOnGreen: when a no-run pair gate clears while CI is still open, mergeOnGreen is disarmed
  // and pairDidNotRunBeside is carried onto the CI gate so the worker is warned when CI later finishes.
  const w11333 = store.work.get('w11333')!;
  w11333.status = 'blocked';
  const ciGate = {
    kind: 'ci' as const,
    ref: 'Final-Factory/FinalFactory#4930',
    what: 'CI on PR #4930',
    at: T0,
    by: `worker ${w11333Worker.id}`,
    head: 'dc5ae4af2e190dcb86cc48a80c625e4abe4a7500',
    mergeOnGreen: { head: 'dc5ae4af2e190dcb86cc48a80c625e4abe4a7500', report: 'Done', session: w11333Worker.id },
  };
  const pairGate = {
    kind: 'request' as const,
    ref: pairId,
    on: 'report' as const,
    what: `pair run ${pairId}`,
    at: T0,
    by: `worker ${w11333Worker.id}`,
  };
  w11333.blocked = ciGate;
  w11333.alsoBlocked = [pairGate];
  store.putWork(w11333);

  o.gatesCleared('w11333', [pairGate], `${pairId} closed without running the check (nothing was compared; w11350)`);
  const leftCi = store.work.get('w11333')!.blocked!;
  assert.equal(leftCi.kind, 'ci');
  assert.equal(leftCi.mergeOnGreen, undefined, 'mergeOnGreen disarmed when sibling pair run did not run');
  assert.deepEqual(leftCi.pairDidNotRunBeside, [pairId]);
});

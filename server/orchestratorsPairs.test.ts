import { z } from 'zod';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { promptText, reportClip, SessionManager, setQueryForTesting, type SessionHandle } from './sessions.ts';
import { MachineManager, STANDING_CAP_NO_POOL, agentCap, type RemoteSession } from './machines.ts';
import { Agents } from './agents.ts';
import { SpendStore } from './spend.ts';
import { Identity } from './identity.ts';
import { PERSONAL_TOOLS, beltFor } from './belts.ts';
import { OPS_ID } from './opsWorker.ts';
import { crossOwnerLine, delegationConstraints, DispatcherChatRefused, DISPATCHER_CHAT_REFUSED, FILINGS_PER_MESSAGE, loopGuards, FOLLOW_UPS_PER_MESSAGE, MESSAGES_PER_PERSON, OFFLINE_NOTICE_MS, offlineNoticeMs, OWNER_LOOP_MESSAGES_PER_HOUR, PERSON_MESSAGE_CHARS, personMessage, toldOf, unpushedText, type Orchestrators } from './orchestrators.ts';
import { configPath, type Config } from './config.ts';
import { memoryDirFor } from './orchestratorMemory.ts';
import { handoverNote, isOpen, requestAsFiled, requestNotice } from './work.ts';
import { BlockerWatch, compileErrorsIn, COMPILE_READ_MS, ghCompileVerdict, ghMerge, MERGE_TRIES, notMergeableRefusal, remergeJob, REPORTED_WAIT_MS } from './blockerWatch.ts';
import { noteBudget, resetBudgets } from './ghBudget.ts';
import { poolForRef, type GatePoolToken } from './usageGate.ts';
import { inheritedPayer, personForWork, sessionPerson, setVaultContext } from './vault.ts';
import { fakeToken, useFakeVault } from './testVault.ts';
import { parseNotice } from '../shared/notices.ts';
import { diskWaitIn, handUpLive, handUpsPending, holdsOf, portalWaitIn, requestWaitOf, siblingWaitOf } from '../shared/workState.ts';
import { latestLine } from '../shared/latestLine.ts';
import { CARDS_MARK, HELD_MARK, RELAYED_MARK, inPersonWords } from '../shared/conditional.ts';
import { personMessageView } from '../shared/personMessage.ts';
import { ANSWER_EXCERPT_CHARS, answeredText, answerExcerpt, splitReply, splitSent } from '../shared/replies.ts';
import { forYouId, splitForYou } from '../shared/forYou.ts';
import { blockerName, gatesOf, type PrHealth } from '../shared/blockers.ts';
import { answersText } from '../shared/questionCard.ts';
import { cargoShortOf, fetchPlayerNote, isCargoRepo, needsTimed, PAIR_HOLD_MS, TIMED_HOLD_MS, pairText, unfitWhy, LEGACY_READ, LEGACY_INTEGRITY_CHECK, mentionsLegacyPlayer, pairRoom } from '../shared/capacity.ts';
import { pickReclaim, type Pressure } from './priorityReclaim.ts';
import { STEAM_READ } from '../shared/steam.ts';
import { benchLockIn, type BenchState, type BusyJob, type Machine, type MachineStats, type Requester, type SessionInfo, type TranscriptEvent, type UserInfo, type WorkBlocker, type WorkItem } from '../shared/types.ts';
import { LIVE_HOLD_MS, releaseWhy } from './placeAgain.ts';
import { ReportStore } from './reports.ts';
import { reportProblem } from './ledgerRules.ts';
import { MOVE_AFTER_MS } from './resumeMove.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { PR2395_DIFF, W1958_0459, W1958_1632, W2651_0457, W2651_2051 } from './priorDecisions.fixtures.ts';
import { startTestMachine, type TestMachineOptions } from './testMachine.ts';
import { afterMergeReason } from './ledgerRules.ts';
import { doneIdsIn, legDoneIdsIn } from './ledgerRules.ts';
import { PAIR_FILED_BY, pairAskWords, type CommitVerdict, type DataDirVerdict } from './gameDataDir.ts';
import { legacyFit, roomForWork, timedLine, type Computer, type RoomNow } from './placement.ts';
import type { Occupant } from './timedLegPlace.ts';
import { decisionsOn } from '../shared/waiting.ts';
import { TOOL_MANIFEST, deferredToolsLine, toolsOf } from './toolManifest.ts';
import { checkTimedAsk } from './timedAsk.ts';
import { buildOptions } from './launch.ts';
import { AttachmentStore } from './attachments.ts';
import { readCrashHold, readTimedAsk, writeBenchPriorities } from '../machine/benchLock.ts';
import { checkCrashHoldLaunch } from './guard.ts';
import { CRASH_HOLD_WINDOW_MS, liveCrashHolds, noteBench, recentPlayers, riskyTicket, type PlayerSeen } from './crashHolds.ts';
import {
  shortSlowTurns,
  BEN,
  LOTH,
  PEOPLE,
  CARA,
  WITH_CARA,
  T0,
  turnEnded,
  firstTurn,
  until,
  setup,
  setupOnMachine,
  OWNERS,
  type UserEv,
  R1,
  R2,
  R3,
  TH,
  fireTimer,
  investigations,
  agentsRoom,
  twoRequestsOneWorker,
  CIRCUIT_QUESTIONS,
  sleep,
  FRAME_Q,
  STRIP_Q,
  wakeOf,
  firstSaid,
  setupTwoAccounts,
  putRequests,
  startedFor,
  agentsRoomFacts,
  busySandbox,
  secondWorkerOn,
  mergeOnGreenArm,
  ownPrs,
  gateRefs,
  LOTH_TOKEN,
  POOL_HELD_UNTIL,
  lothPool,
  heldVault,
  M5_NO,
  fixTimedFacts,
  askFleet,
  queuedItem,
  twoComputers,
  W4595_BRIEF,
  pingOrder,
  legWorker,
  W1936,
  PR2340,
  legsStarted,
  livePairFor,
  heldLegFor,
  putReport,
  w2371Setup,
  timedLegRow,
  crossOwnerQuestion,
  toldPeople,
  relayAsCard,
} from './orchestratorsTestKit.ts';

/**
 * The orchestrator tests (docs/orchestrators.md), end to end on a real Agents with the scripted agent: room for queued requests and pair runs: request_pair, its legs, retries.
 * One of the server/orchestrators*.test.ts files split out of orchestrators.test.ts (w5826); helpers in orchestratorsTestKit.ts.
 */


test('w1944: one free sandbox is room for the first queued request that fits it: decide_work queue takes a newer request, says who the room goes to, and only the first in line is flagged WRONG', async (t) => {
  const { store, agents, o, dispatcher, call } = setup(t);
  // biscuit at 01:16Z: slot3 free since 01:15:09, its one free sandbox; w1917 (20:21) queued ahead of w1961 (01:15).
  const f = { game: ['biscuit'], agent: [] as string[], held: [], slots: { 'game:biscuit': 1 } as Record<string, number>, since: { 'game:biscuit': Date.parse(T0) - 60_000 } };
  agents.roomNow = () => f.game;
  agents.roomFacts = () => f;
  putRequests(store, [
    { id: 'w1917', status: 'queued', queuedFor: { at: '2026-09-28T07:00:00.000Z' }, createdAt: '2026-09-28T07:00:00.000Z' },
    { id: 'w1918', status: 'queued', queuedFor: { at: '2026-09-28T07:30:00.000Z' }, createdAt: '2026-09-28T07:30:00.000Z' },
    { id: 'w1961' },
  ]);
  (o as unknown as { now: () => Date }).now = () => new Date(T0);
  const queued = await call(dispatcher().info, 'decide_work', { id: 'w1961', action: 'queue', note: "biscuit's last free one goes to an older request" });
  assert.equal(queued.isError, false, queued.text);
  assert.match(store.work.get('w1961')!.log.join('\n'), /queued for capacity; biscuit has room, but it goes first to w1917, ahead in the queue \(urgent first, then the oldest\)/);
  // After the grace, only w1917 is WRONG; w1918 and w1961 wait rightly.
  (o as unknown as { now: () => Date }).now = () => new Date(Date.parse(T0) + 11 * 60_000);
  assert.deepEqual(o.flagQueuedWithRoom(agents.roomFacts()), ['w1917']);
  const list = (await call(dispatcher().info, 'list_work', { id: 'w1918' })).text;
  assert.doesNotMatch(list, /WRONG/);
  assert.match(list, /biscuit has room, but it goes first to w1917/);
  // Two free sandboxes: room for w1917 and w1918, still none for a third; five: room for w1963, behind four queued.
  f.slots = { 'game:biscuit': 2 };
  putRequests(store, [{ id: 'w1962' }]);
  assert.equal((await call(dispatcher().info, 'decide_work', { id: 'w1962', action: 'queue', note: 'room is spoken for' })).isError, false);
  f.slots = { 'game:biscuit': 5 };
  putRequests(store, [{ id: 'w1963' }]);
  const refused = await call(dispatcher().info, 'decide_work', { id: 'w1963', action: 'queue', note: 'no room' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /queue is for capacity only, and biscuit has room for w1963 now/);
});

// ---------------------------------------------------------------- w1945: pair runs placed as one unit

// lothsahn, 2026-10-23: "Can we make the dispatcher smart enough so it queues work properly that requires running together
// across multiple machines and doesn't waste slots?" w665's worker d558ba14 held m3's only sandbox while the two-machine run
// of its PR #2340 (w1936) sat Queued; w1940's client leg on biscuit waited on w1898's host leg placed separately.

test('w1945: request_pair files one pair request and blocks the asking worker on its report, so its sandbox is released at once (w890 waitOn); asked again, it waits on the same one', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents } = env;
  agentsRoom(agents, []);
  putRequests(store, [{ id: 'w665', by: BEN }]);
  const a = await startedFor(env, 'w665');
  await assert.rejects(async () => a.h.request_pair!({ what: 'x', brief: 'y', legs: 0 }), /legs is 1 to 4: the computers it needs at once \(1: one computer runs host and client side by side, ffnightly\.py's default lab\)/);
  await assert.rejects(async () => a.h.request_pair!({ what: 'x', brief: 'y', legs: 1, cross_os: 'Burst codegen' }), /cross_os needs legs of 2 or more/);
  const out = String(await a.h.request_pair!({ what: 'MP-lowore-pin-pair on PR #2340', brief: 'Run MP-lowore-pin-pair on branch w665-lowore-pin-no-collider; pass: 400 heartbeats compared, none diverged.', legs: 2 }));
  // w3697: its legs each run MP-lowore-pin-pair alone (no pair lab named), so no leg goes on a Mac, and the answer and brief say so.
  assert.match(out, /^Filed (w\d+), a pair run of 2 legs, on any computers, any OS \(a Mac only as the host, leg 1\), no leg on a Mac \(each leg starts MP-lowore-pin-pair's host and client on its own computer; w3697\), for w665\. The dispatcher starts its legs together/);
  assert.match(out, /Recorded: w665 is Blocked on /);
  assert.match(out, /your sandbox is then released at once for other work/);
  const id = /^Filed (w\d+)/.exec(out)![1];
  const p = store.work.get(id)!;
  assert.deepEqual(p.pair, { legs: 2, legsSaid: true, for: 'w665', forSession: a.id, pr: 'Final-Factory/FinalFactory#2340' });
  assert.equal(p.needs, 'game');
  assert.equal(p.priority, 'normal');
  assert.deepEqual(p.requesters, [BEN]);
  assert.deepEqual(p.relatedIds, ['w665']);
  assert.equal(p.title, 'Pair run for w665: MP-lowore-pin-pair on PR #2340');
  assert.match(p.brief, /the host leg \(leg 1\) reports the result with a line "For w665:"/);
  assert.match(p.brief, /No leg goes on a Mac \(w3697\): each leg starts MP-lowore-pin-pair's host and its client on its own computer, and a Mac refuses a multiplayer client/);
  assert.equal(p.overlaps.some((o) => o.ref === 'w665'), false, 'the request it is for is no repeat of it');
  const w = store.work.get('w665')!;
  assert.equal(w.status, 'blocked');
  assert.equal(w.blocked?.kind, 'request');
  assert.equal(w.blocked?.ref, id);
  assert.equal(w.blocked?.on, 'report');
  // The w890 release reads this: its sandbox frees at once (server/placeAgain.test.ts, "w890: a worker that ends its turn
  // waiting on request frees its sandbox at once").
  (agents as unknown as { waitLive?: unknown }).waitLive = undefined;
  assert.match(agents.waitOn(a.info) ?? '', new RegExp(`^it waits on w665: ${id}`));
  const again = String(await a.h.request_pair!({ what: 'MP-lowore-pin-pair again', brief: 'Same.' }));
  assert.ok(again.startsWith(`w665 already has an open pair run, ${id} (new: `), again);
  assert.equal([...store.work.values()].filter((x) => x.pair).length, 1);
});

test('w2041: w1976 as it happened: a retry of a spent pair run cancels it and files a fresh one off the failed computer; only the fresh run resumes the asker, never an old leg', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, []);
  putRequests(store, [{ id: 'w1904', by: BEN, status: 'active' }]);
  const a = await startedFor(env, 'w1904');
  const ask = async (extra: Record<string, unknown> = {}) => String(await a.h.request_pair!({ what: 'MP-W1904-connector-filter-list on PR #2364', brief: 'Run MP-W1904-connector-filter-list at c7891d5; pass: 0 diverged.', ...extra }));
  const first = /^Filed (w\d+)/.exec(await ask())![1];
  // Its legs started: the host on pc, the client on lothlaptop (a computer this portal knows, not connected: offline).
  const worker = (id: string) => store.putSession({ id, kind: 'worker', title: `leg ${id}`, status: 'idle', permissionMode: 'bypassPermissions', createdAt: T0, lastActivityAt: T0, turns: 1, costUsd: 0, pendingPermissions: [], requestedBy: BEN } as unknown as SessionInfo);
  worker('f09cb847');
  worker('92fef195');
  const p = store.work.get(first)!;
  p.status = 'active';
  p.sessionIds = ['f09cb847', '92fef195'];
  p.pair = { ...p.pair!, started: { at: T0, legs: [{ session: 'f09cb847', sandbox: 'pc/slot5' }, { session: '92fef195', sandbox: 'lothlaptop/slot1' }] } };
  store.putWork(p);

  // Running with every leg healthy (lothlaptop not known yet: not offline) and nothing reported: asked again, it waits on it.
  const again = await ask();
  assert.ok(again.startsWith(`w1904 already has an open pair run, ${first} (active: `), again);
  assert.match(again, /ask again with retry: true and avoid naming that computer/);

  // lothlaptop goes offline; the host leg says DONE with the check not run (w1976, 12:46Z).
  store.putMachine({ ...store.machines.get('pc')!, id: 'lothlaptop' });
  o.workerTurnEnded(store.sessions.get('f09cb847')!, 'For w1904: NOT RUN: the client on lothlaptop never joined (Tailscale stuck).\nDONE: ' + first + '\nLearned: nothing new');
  assert.equal(store.work.get(first)!.status, 'active', 'the client leg 92fef195 is still on it');

  // "retry": the spent run is cancelled, a fresh one filed with new legs, not on lothlaptop.
  const retry = await ask({ what: 'MP-W1904-connector-filter-list on PR #2364 (retry)' });
  const fresh = /filed (w\d+), a retry/.exec(retry)?.[1];
  assert.ok(fresh && fresh !== first, retry);
  assert.match(retry, new RegExp(`^${first} \\(its legs f09cb847 already reported\\) is cancelled`));
  assert.match(retry, new RegExp(`Only ${fresh}'s report resumes you, never one from ${first}'s legs`));
  const old = store.work.get(first)!;
  assert.equal(old.status, 'cancelled');
  assert.match(old.outcome ?? '', new RegExp(`^superseded by ${fresh}, a retry`));
  const n = store.work.get(fresh!)!;
  assert.equal(n.status, 'new');
  assert.deepEqual(n.sessionIds, [], 'fresh legs: none of the old run carries over');
  assert.equal(n.pair!.retryOf, first);
  assert.deepEqual(n.pair!.avoid, ['lothlaptop'], 'the offline client computer; the host computer pc is fine');
  assert.deepEqual(n.pair!.failedOn, ['lothlaptop'], 'w6758: the server records where the leg failed, the audit\'s reason to keep it off (w6754)');
  assert.match(n.constraints ?? '', /not on lothlaptop$/);
  assert.match(n.brief, new RegExp(`This is a retry of ${first}.*no leg goes on lothlaptop`));
  assert.match(unfitWhy(n, 'lothlaptop', undefined) ?? '', /^lothlaptop is where an earlier leg of this pair run failed/);
  assert.equal(unfitWhy(n, 'pc', undefined), undefined);
  const w = store.work.get('w1904')!;
  assert.deepEqual([w.status, w.blocked?.ref, w.blocked?.on], ['blocked', fresh, 'report']);

  // The old host leg reports again (DONE: <old>, "For w1904:"): the asker stays blocked on the fresh run.
  o.workerTurnEnded({ ...store.sessions.get('f09cb847')!, lastActivityAt: new Date(Date.now() + 60_000).toISOString() }, `For w1904: nothing has changed.\nDONE: ${first}\nLearned: nothing new`);
  const watch = new BlockerWatch({ store, orchestrators: o });
  assert.equal((await watch.tick()).has('w1904'), false, 'no report of the old run clears it');
  assert.deepEqual([store.work.get('w1904')!.status, store.work.get('w1904')!.blocked?.ref], ['blocked', fresh]);
  // A worker that asks once more while the fresh run is Queued waits on it: no third run.
  const third = await ask();
  assert.ok(third.startsWith(`w1904 already has an open pair run, ${fresh} (new: `), third);
  assert.equal([...store.work.values()].filter((x) => x.pair && isOpen(x)).length, 1);
});

test('w2041: retry: true replaces a running pair run that cannot deliver; avoid keeps the named computer off its legs, and start_agent refuses a leg there', async (t) => {
  const env = await twoComputers(t);
  const { store, dispatcher, call } = env;
  putRequests(store, [{ id: 'w665', by: BEN, status: 'active' }]);
  const a = await startedFor(env, 'w665');
  const ask = async (extra: Record<string, unknown> = {}) => String(await a.h.request_pair!({ what: 'MP-lowore-pin-pair on PR #2340', brief: 'Run it.', legs: 2, ...extra }));
  const first = /^Filed (w\d+)/.exec(await ask())![1];
  const p = store.work.get(first)!;
  p.status = 'active';
  p.pair = { ...p.pair!, started: { at: T0, legs: [{ session: 'h1', sandbox: 'pc/slot9' }, { session: 'c1', sandbox: 'beast/slot2' }] } };
  store.putWork(p);
  // Both computers online, no leg reported: only the asker's retry: true replaces it; avoid names the computer it saw fail.
  const retry = await ask({ retry: true, avoid: ['Beast'] });
  const fresh = /filed (w\d+), a retry/.exec(retry)![1];
  assert.ok(retry.startsWith(`${first} (retried by its asker) is cancelled`), retry);
  assert.equal(store.work.get(first)!.status, 'cancelled');
  const n = store.work.get(fresh)!;
  assert.deepEqual(n.pair!.avoid, ['beast']);
  assert.deepEqual(roomForWork({ game: ['pc', 'beast'], agent: [], held: [] }, n).ids, [], 'one computer left is no room for two legs');
  const leg = await call(dispatcher().info, 'start_agent', { work_id: fresh, prompt: 'Run it.', title: 'pair', sandbox: 'beast/slot1', pair_sandboxes: ['pc/alpha'] });
  assert.equal(leg.isError, true);
  assert.ok(leg.text.includes(`leg 1 (the host) on beast/slot1: ${fresh} is a retry of ${first}, whose leg failed on beast: its legs go on other computers (w2041). Nothing was started.`), leg.text);
  assert.deepEqual(store.work.get(fresh)!.sessionIds, []);
});

test('w1945: a pair request starts both legs together, each on its own computer, never one leg alone; a Mac is no client; message_pair reaches the other leg', async (t) => {
  const env = await twoComputers(t);
  const { store, machines, dispatcher, call } = env;
  putRequests(store, [{ id: 'w2', by: BEN, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 2 } }]);
  const start = (extra: Record<string, unknown>) => call(dispatcher().info, 'start_agent', { work_id: 'w2', prompt: 'Run MP-lowore-pin-pair on branch w665-lowore-pin-no-collider.', title: 'MP-lowore-pin-pair', sandbox: 'pc/alpha', ...extra });
  const nothing = () => assert.deepEqual(store.work.get('w2')!.sessionIds, [], 'nothing was started');
  const one = await start({});
  assert.equal(one.isError, true);
  assert.match(one.text, /w2 is a pair run of 2 legs, on any computers, any OS \(a Mac only as the host, leg 1\): start every leg together, sandbox for leg 1 \(the host\) and pair_sandboxes for the others/);
  nothing();
  assert.match((await start({ pair_sandboxes: ['pc/alpha'] })).text, /two legs on pc: each leg of a pair run goes on its own computer/);
  store.putMachine({ ...store.machines.get('beast')!, platform: 'darwin' });
  assert.match((await start({ pair_sandboxes: ['beast/slot1'] })).text, /leg 2 on beast\/slot1: beast is a Mac, and a Mac refuses a multiplayer client \(w665\).*Nothing was started\./);
  nothing();
  store.putMachine({ ...store.machines.get('beast')!, platform: 'win32' });

  // w2282: a Mac hosts (leg 1) a pair that needs no cross-OS pair.
  store.putMachine({ ...store.machines.get('pc')!, platform: 'darwin' });
  const ok = await start({ pair_sandboxes: ['beast/slot1'] });
  assert.equal(ok.isError, false, ok.text);
  assert.match(ok.text, /^Started w2's 2 legs together, requested by Ben: leg 1 \(host\): agent \w+ in pc\/alpha.*; leg 2: agent \w+ in beast\/slot1/);
  const w = store.work.get('w2')!;
  assert.equal(w.status, 'active');
  assert.equal(w.sessionIds.length, 2);
  assert.deepEqual(w.pair!.started!.legs.map((l) => l.sandbox), ['pc/alpha', 'beast/slot1']);
  assert.match(w.log.join('\n'), /its 2 legs started together \(w1945\): leg 1 \(host\) \w+ in pc\/alpha, leg 2 \w+ in beast\/slot1/);
  const [l1, l2] = w.pair!.started!.legs.map((l) => store.sessions.get(l.session)!);
  assert.equal(l1.machineId, 'pc');
  assert.equal(l2.machineId, 'beast');
  await until('both legs end their first turn', () => l1.status === 'idle' && l2.status === 'idle');
  const said = (id: string) => JSON.stringify(store.readTranscript(id));
  assert.match(said(l1.id), /You are leg 1 of 2, the host/);
  assert.match(said(l2.id), /You are leg 2 of 2, a client/);
  const h1 = machines.hooks!.handlersFor(l1, store.machines.get('pc')!);
  assert.equal(String(await h1.message_pair!({ text: 'host listens at 100.74.97.12:7890 on 1a2b3c4' })), `Sent to leg 2 ${l2.id}.`);
  await until('leg 2 hears it', () => said(l2.id).includes('[pair w2, from leg 1 (host)'));
  // A worker that is no leg of a pair has no one to tell.
  putRequests(store, [{ id: 'w3', by: BEN }]);
  const other = await call(dispatcher().info, 'start_agent', { work_id: 'w3', prompt: 'Fix it', title: 'fix', sandbox: 'pc/alpha', extra_agent: true });
  const o = store.sessions.get(/Started agent (\w+)/.exec(other.text)![1])!;
  await assert.rejects(async () => machines.hooks!.handlersFor(o, store.machines.get('pc')!).message_pair!({ text: 'hi' }), /you are no leg of an open pair run/);
});


test('w4601: a pair leg started on a computer whose player cache holds the pair\'s commit is told the player\'s path and to skip the build; the other leg is not', async (t) => {
  const env = await twoComputers(t);
  const { store, machines, dispatcher, call } = env;
  const sha = '670a034960aa11bb22cc33dd44ee55ff66778899';
  putRequests(store, [{ id: 'w2', by: BEN, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 2, commit: sha } }]);
  const stats = (machines as unknown as { stats: Map<string, MachineStats> }).stats;
  stats.set('beast', { ...(stats.get('beast') ?? ({} as MachineStats)), playerCache: { root: 'D:\\work\\ffw\\player-cache', entries: [{ key: `${sha}-win`, at: '2026-11-17T16:00:00Z' }] }, at: new Date().toISOString() });
  const ok = await call(dispatcher().info, 'start_agent', { work_id: 'w2', prompt: 'Run the MP determinism pair.', title: 'MP pair', sandbox: 'beast/slot1', pair_sandboxes: ['pc/alpha'] });
  assert.equal(ok.isError, false, ok.text);
  const [l1, l2] = store.work.get('w2')!.pair!.started!.legs.map((l) => store.sessions.get(l.session)!);
  await until('both legs end their first turn', () => l1.status === 'idle' && l2.status === 'idle');
  const said = (id: string) => JSON.stringify(store.readTranscript(id));
  assert.ok(said(l1.id).includes(`--player D:\\\\work\\\\ffw\\\\player-cache\\\\${sha}-win\\\\player`), 'leg 1 on beast names the cached player (JSON-escaped)');
  assert.match(said(l1.id), /A player of this commit is already built here \(w4601\)/);
  assert.doesNotMatch(said(l2.id), /already built here/, 'pc holds no player of it');
});

test('w4596: request_pair legs 1 files a pair run of 1 leg that no Mac takes, and start_agent starts it with sandbox alone: one worker runs host and client', async (t) => {
  const env = await twoComputers(t);
  const { store, machines, dispatcher, call } = env;
  putRequests(store, [{ id: 'w665', by: BEN, status: 'active' }]);
  const a = await startedFor(env, 'w665');
  const out = String(await a.h.request_pair!({ what: 'MP-lowore-pin-pair on PR #2340', brief: 'Run MP-lowore-pin-pair on branch w665-lowore-pin-no-collider with ffnightly.py on the default lab; pass: 400 heartbeats compared, none diverged.', legs: 1 }));
  assert.match(out, /^Filed (w\d+), a pair run of 1 leg, on Windows or Linux only \(not a Mac: runs both host and client on one computer\), no leg on a Mac \(each leg starts MP-lowore-pin-pair's host and client on its own computer; w3697\), for w665\. The dispatcher starts its one leg, a new worker on Windows or Linux that runs the host and the client on its own computer, as soon as a Windows or Linux computer has room\./);
  const id = /^Filed (w\d+)/.exec(out)![1];
  assert.equal(store.work.get(id)!.pair!.legs, 1);
  const start = (extra: Record<string, unknown>) => call(dispatcher().info, 'start_agent', { work_id: id, prompt: 'Run MP-lowore-pin-pair.', title: 'MP-lowore-pin-pair', sandbox: 'beast/slot1', ...extra });
  assert.match((await start({ pair_sandboxes: ['pc/alpha'] })).text, new RegExp(`${id} is a pair run of 1 leg, .*: give 1 sandboxes \\(sandbox and 0 in pair_sandboxes\\), not 2`));
  store.putMachine({ ...store.machines.get('beast')!, platform: 'darwin' });
  assert.match((await start({})).text, /beast is a Mac, and each leg of w\d+ starts MP-lowore-pin-pair's host and its client on its own computer.*Nothing was started\./);
  assert.deepEqual(store.work.get(id)!.sessionIds, [], 'a Mac took no leg');
  store.putMachine({ ...store.machines.get('beast')!, platform: 'win32' });
  const ok = await start({});
  assert.equal(ok.isError, false, ok.text);
  assert.match(ok.text, /^Started w\d+'s one leg, requested by Ben: leg 1 \(host\): agent \w+ in beast\/slot1/);
  const w = store.work.get(id)!;
  assert.equal(w.sessionIds.length, 1);
  assert.deepEqual(w.pair!.started!.legs.map((l) => l.sandbox), ['beast/slot1']);
  const leg = store.sessions.get(w.pair!.started!.legs[0].session)!;
  await until('the leg ends its first turn', () => leg.status === 'idle');
  const said = JSON.stringify(store.readTranscript(leg.id));
  assert.match(said, /You are the only leg of this pair run, in beast\/slot1: run the host and the client on this computer/);
  assert.doesNotMatch(said, /the others are on|You are leg 1 of 1/);
  // w4614 (w4609's leg): the leg builds with the real script into the shared player cache and leaves it there (w4601 places
  // later legs by it), and runs ffnightly.py from its checkout, not a copy in $TMPDIR.
  // w4669: bash in front (Windows starts no .sh: spawn EFTYPE) and the project folder first; ffnightly.py run with --sha and --out.
  assert.match(said, /unity-slot run -- bash scripts\/nightly\/build_player\.sh \\"\$PWD\\" <40-hex sha> <win\|mac\|linux>/);
  assert.match(said, /ffnightly\.py run --player <the printed path> --sha <40-hex sha> --scenario <id> --out /);
  assert.match(said, /shared player cache \(<worker root>\/player-cache\/<sha>-<os>, outside the tree\).*leave the player there/);
  assert.match(said, /Run ffnightly\.py from your sandbox's checkout, never a copy in \$TMPDIR/);
  // w5965: a pre-1.0 commit's build_player.sh needs the cache root as its 4th argument (master's defaults it) and builds win|mac.
  assert.match(said, /needs it as a 4th argument and builds only win\|mac: `bash scripts\/nightly\/build_player\.sh \\"\$PWD\\" <sha> win \\"\$FF_WORKER_ROOT\/player-cache\\"`/);
  assert.doesNotMatch(said, /move the player out of the tree|[^/]scripts\/build_player\.sh/);
});

test('w4618: request_pair without legs files one leg on the default lab, and two when it names a reason to need computers at once (cross_os, steam, timed, split, a pair lab, pair_relay); a count passed outright stands', async (t) => {
  const env = await twoComputers(t);
  const { store } = env;
  // w6852: the ledger's status question, 3 s after each worker's first turn ends without its request's status, is a turn of
  // that worker's in pc/alpha: a stall on a loaded BEAST let w4571's land as w4707's worker started there, refused as the
  // sandbox was busy (as w5915 in orchestratorsGates.test.ts). This test is about request_pair, not the question.
  env.agents.orchestrators.statusAskDelayMs = 3_600_000;
  const ids = ['w4571', 'w4701', 'w4702', 'w4703', 'w4704', 'w4705', 'w4706', 'w4707', 'w4708'];
  putRequests(store, ids.map((id) => ({ id, by: BEN, status: 'active' as const })));
  const file = async (id: string, extra: Record<string, unknown>) => {
    // w6852: its first turn given a minute (5 s by default): a stall on a loaded BEAST outran 5 s; the turn is what it waits for.
    const a = await startedFor(env, id, {}, 60_000);
    const out = String(await a.h.request_pair!({ what: `MP scenarios for ${id}`, brief: 'Play MP-station-drive-join host + client with ffnightly.py run on the default lab; pass: 0 diverged.', ...extra }));
    const p = /^Filed (w\d+)/.exec(out);
    assert.ok(p, out);
    return store.work.get(p![1])!.pair!;
  };
  // w4595's shape: ffnightly MP scenarios on the default lab, no legs passed.
  const one = await file('w4571', { what: 'w4571 determinism pair: #3814 + #3823 combined at f20e095502', brief: W4595_BRIEF.split('\n\nFF Factory filed')[0] });
  assert.equal(one.legs, 1, 'one computer runs host and client side by side');
  assert.equal(one.legsSaid, undefined);
  assert.equal((await file('w4701', { cross_os: 'Burst codegen differs by platform' })).legs, 2, 'cross_os');
  assert.equal((await file('w4702', { steam: 'a Steam lobby join' })).legs, 2, 'steam');
  assert.equal((await file('w4703', { timed: true })).legs, 2, 'timed');
  assert.equal((await file('w4704', { split: 'a Mac may host leg 1' })).legs, 2, 'split');
  assert.equal((await file('w4705', { brief: 'Run MP-station-drive-join on lab.pair-m5-beast.json, leg 1 hosts; pass: 0 diverged.' })).legs, 2, 'a pair lab in the brief');
  assert.equal((await file('w4706', { brief: 'Run MP-station-drive-join through pair_relay.py, a Linux relay client; pass: 0 diverged.' })).legs, 2, 'pair_relay in the brief');
  const said = await file('w4707', { legs: 2 });
  assert.deepEqual([said.legs, said.legsSaid], [2, true], 'a count passed outright stands, and is never cut');
  const three = await file('w4708', { legs: 3, cross_os: 'the desync hash' });
  assert.deepEqual([three.legs, three.legsSaid], [3, true]);
});

test('w4618: a Queued pair run shaped like w4595 (two legs of ffnightly MP scenarios on the default lab, filed before w4618) is cut to one leg once, and its log says so; runs with a reason, a count asked for, or legs started are not', async (t) => {
  const env = await setupOnMachine(t);
  const { store, o } = env;
  const run = (id: string, pair: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id, by: LOTH, status: 'queued' as const, title: `Pair run for w4571: w4571 determinism pair (${id})`, brief: W4595_BRIEF, constraints: 'a pair run of 2 legs, on any computers, any OS (a Mac only as the host, leg 1)', pair: { legs: 2, for: 'w4571', ...pair } as WorkItem['pair'], ...extra });
  putRequests(store, [
    { id: 'w4571', by: LOTH, status: 'blocked' },
    run('w4595', {}),
    run('w4801', { legsSaid: true }),
    run('w4802', { crossOs: 'Burst codegen' }),
    run('w4803', { timed: true }),
    run('w4804', { steam: 'a Steam lobby' }),
    run('w4805', { split: 'a Mac may host leg 1' }),
    run('w4806', {}, { brief: `${W4595_BRIEF}\nRun it on lab.pair-m5-beast.json.` }),
    run('w4807', {}, { brief: `${W4595_BRIEF}\nThe client runs through pair_relay.py.` }),
    run('w4808', { started: { at: T0, legs: [{ session: 's1', sandbox: 'pc/alpha' }, { session: 's2', sandbox: 'beast/slot1' }] } }),
    run('w4809', {}, { status: 'active' }),
  ]);
  assert.deepEqual(o.cutDefaultPairs(), ['w4595']);
  const w = store.work.get('w4595')!;
  assert.equal(w.pair!.legs, 1);
  assert.equal(w.status, 'queued', 'still Queued, now for one computer');
  assert.equal(w.constraints, 'a pair run of 1 leg, on Windows or Linux only (not a Mac: runs both host and client on one computer)');
  assert.match(w.log.join('\n'), /cut to one leg \(w4618\): it was a pair run of 2 legs, on any computers, any OS \(a Mac only as the host, leg 1\), and it names no reason to need computers at once/);
  assert.match(w.brief, /FF Factory cut this to one leg \(w4618\)/);
  for (const id of ['w4801', 'w4802', 'w4803', 'w4804', 'w4805', 'w4806', 'w4807', 'w4808', 'w4809']) {
    assert.equal(store.work.get(id)!.pair!.legs, 2, `${id} keeps its two legs`);
  }
  // Once: the next pass finds nothing to cut, and the log has one line.
  assert.deepEqual(o.cutDefaultPairs(), []);
  assert.equal(w.log.filter((l) => /cut to one leg \(w4618\)/.test(l)).length, 1);
  // The blocker watch runs it on each pass.
  putRequests(store, [run('w4810', {})]);
  const did = await new BlockerWatch({ store, orchestrators: o }).tick();
  assert.equal(did.get('w4810'), 'cut to one leg: a pair run with no reason to need computers at once (w4618)');
  assert.equal(store.work.get('w4810')!.pair!.legs, 1);
});

test('w3720: w3705 as it happened: a determinism pair run whose notes quote another computer\'s timed run starts with its host on a computer that takes no timed runs; decide_work timed marks a request outright', async (t) => {
  const env = await twoComputers(t);
  const { store, dispatcher, call } = env;
  store.putMachine({ ...store.machines.get('pc')!, noTimedRuns: 'lothsahn, 2026-10-23: "The m5 should not be used for timing runs because Ben runs stuff on it personally"' });
  const notes = [
    { at: '2026-11-08T20:03:00.000Z', by: 'orchestrator', text: "Orchestrator, for the dispatcher: this pair run doesn't need exclusive use of a machine; it's a determinism check, not a timing run. But its client leg is on LothLaptop, whose bench lock is held by w3639's vSync timed run (tr_dadec6ac06, started about 19:50 UTC, about 106 min). The client launch waits out that lock with --bench-wait (up to 30 min), then fails. Don't break the timed run." },
    { at: '2026-11-08T20:30:00.000Z', by: 'orchestrator', text: 'w3705 is a determinism pair, not a timing run. It needs no bench lock and isn\'t timed work. m5 also has room (2/3 in use) and may be the host as a Mac; m5 refuses only timing runs.' },
  ];
  putRequests(store, [
    { id: 'w2', by: BEN, status: 'queued', queuedFor: { at: T0 }, title: 'Pair run for w3511: MP Sprawl determinism pair on PR #3451 (w3511)', pair: { legs: 2, for: 'w3511' }, notes },
    { id: 'w3', by: BEN, title: 'Benchmark-free playtest of the planner', brief: 'Play it and check the planner keeps its routes; a benchmark would be nice later.' },
  ]);
  assert.equal(needsTimed(store.work.get('w2')!), false, 'until w3720: timed on darwin');
  const ok = await call(dispatcher().info, 'start_agent', { work_id: 'w2', prompt: "Run the MP Sprawl determinism pair. LothLaptop's bench lock is held by a timed run.", title: 'w3705 pair', sandbox: 'pc/alpha', pair_sandboxes: ['beast/slot1'] });
  assert.equal(ok.isError, false, ok.text);
  assert.match(ok.text, /^Started w2's 2 legs together/);

  // decide_work timed false: a request whose words read as timed is not, and its log says so; true marks it back.
  assert.equal(needsTimed(store.work.get('w3')!), 'any');
  const no = await call(dispatcher().info, 'decide_work', { id: 'w3', action: 'block', blocker: { kind: 'request', ref: 'w2', what: 'the pair run first' }, note: 'a playtest: it times nothing', timed: false });
  assert.equal(no.isError, false, no.text);
  assert.match(no.text, /w3 is not timed work now \(w3720\)/);
  assert.equal(needsTimed(store.work.get('w3')!), false);
  assert.match(store.work.get('w3')!.log.join('\n'), /not timed work, said outright \(w3720; it read as timed\): a playtest: it times nothing/);
  await call(dispatcher().info, 'decide_work', { id: 'w3', action: 'block', blocker: { kind: 'request', ref: 'w2', what: 'the pair run first' }, note: 'it benchmarks the planner after all', timed: true });
  assert.equal(needsTimed(store.work.get('w3')!), 'any');
});

test('w1945: an older Queued pair run holds a computer’s last free sandbox from newer single work of no higher priority; urgent work goes first', async (t) => {
  const env = await twoComputers(t);
  const { store, agents, dispatcher, call } = env;
  putRequests(store, [{ id: 'w2', by: BEN, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 2 } }, { id: 'w3', by: BEN }]);
  const start = (extra: Record<string, unknown> = {}) => call(dispatcher().info, 'start_agent', { work_id: 'w3', prompt: 'Fix it', title: 'fix', sandbox: 'pc/alpha', ...extra });
  const held = await start();
  assert.equal(held.isError, true);
  assert.match(held.text, /pc's last free sandbox is held for w2 "Request w2" \(normal, Queued since 09:00 UTC\), a pair run of 2 legs, on any computers, any OS \(a Mac only as the host, leg 1\), which starts only when that many computers have room at once \(w1945\): it can start now, start its legs first\. Start w3 on another computer; work of higher priority than the pair/);
  assert.deepEqual(store.work.get('w3')!.sessionIds, []);
  // Urgent single work goes first; so does work on a computer the pair does not fit.
  store.work.get('w3')!.priority = 'urgent';
  assert.equal(agents.pairHoldProblem('pc', store.work.get('w3')), undefined);
  store.work.get('w3')!.priority = 'normal';
  store.putMachine({ ...store.machines.get('pc')!, platform: 'darwin' });
  assert.match(agents.pairHoldProblem('pc', store.work.get('w3')) ?? '', /held for w2/, 'w2282: a Mac may host this pair, so its last free sandbox is held for it');
  store.putMachine({ ...store.machines.get('pc')!, platform: 'win32' });
  store.work.get('w2')!.pair = { legs: 2, avoid: ['pc'] };
  assert.equal(agents.pairHoldProblem('pc', store.work.get('w3')), undefined, 'a computer the pair avoids holds nothing for it');
  store.work.get('w2')!.pair = { legs: 2 };
  // A person's "Start now" makes it urgent: it starts.
  store.work.get('w3')!.priority = 'urgent';
  const ok = await start();
  assert.equal(ok.isError, false, ok.text);
});

test('w1983: a worker its request was moved off has its work over, so the check-in it set before the move no longer pins its sandbox', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1789', title: 'Steam Input A/B' }]);
  const a = await startedFor(env, 'w1789');
  assert.equal(agents.workOver(a.info), undefined);
  // 03:49Z on 2026-10-24: stop_agent move_to took w1789 off 2e29f29e (lothdesktop/slot5) for LothLaptop; its 04:14 check-in held slot5.
  o.moveOff(store.work.get('w1789')!, a.id, 'moved: it moves to lothlaptop');
  assert.ok(store.work.get('w1789')!.movedOff?.[a.id]);
  assert.equal(agents.workOver(a.info), 'its request is with another worker now (w1789: moved off it, not placed yet)');
  const wake = { wakeAt: new Date(Date.now() + 10 * 60_000).toISOString() };
  assert.equal(releaseWhy(wake, Date.now()), undefined, 'a near check-in alone keeps a sandbox');
  assert.match(releaseWhy(wake, Date.now(), agents.workOver(a.info)) ?? '', /is for work that is over: its request is with another worker now \(w1789: moved off it/);
  // Its next worker takes it: still over for a.
  const b = await startedFor(env, 'w1789');
  assert.equal(agents.workOver(a.info), `its request is with another worker now (w1789: ${b.id})`);
});

test('w1983: a worker whose request another of its workers runs in another sandbox waits (Agents.waitOn), so its idle sandbox goes to the queue', async (t) => {
  const env = await twoComputers(t);
  const { store, agents, o } = env;
  putRequests(store, [{ id: 'w1853', title: 'Nightly regressions' }, { id: 'w2' }]);
  const a = await startedFor(env, 'w1853');
  const b = await startedFor(env, 'w2', { sandbox: 'beast/slot1' });
  // 03:58Z on 2026-10-24: w1853's timing A/B went to a worker on m3 (aa20f433); 33bc6316 sat idle in lothdesktop/slot3.
  // The stored sessions, which the checks read, with their status set: not left to when the fake agents' turns end.
  const sa = () => store.sessions.get(a.id)!;
  const sb = () => store.sessions.get(b.id)!;
  o.linkWorker('w1853', sb(), `sent to worker ${b.id}`);
  // A later link, by the clock: two in one millisecond tie on which is the latest worker (isWith).
  await new Promise((r) => setTimeout(r, 5));
  o.linkWorker('w1853', sa(), `sent to worker ${a.id}, already on it`);
  sa().status = 'idle';
  sb().status = 'idle';
  const fresh = () => ((agents as unknown as { waitLive?: unknown }).waitLive = undefined);
  fresh();
  assert.equal(agents.waitOn(sa()), undefined, 'nobody works on it elsewhere: its work is its own');
  sb().status = 'running';
  fresh();
  assert.equal(agents.waitOn(sa()), `it waits on w1853: its worker ${b.id} works on it in beast/slot1`);
});

test('w1983: message_agent never starts a request\'s new session in a sandbox that is not the old worker\'s any more', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, dispatcher, call } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1', title: 'Fix the belt splitter' }, { id: 'w2', title: 'Rewrite the tutorial text' }, { id: 'w3', title: 'Another thing' }]);
  const old = await startedFor(env, 'w1');
  const send = () => call(dispatcher().info, 'message_agent', { session_id: old.id, text: 'Now do w2.', work_id: 'w2', title: 'Tutorial text', session: 'new', session_reason: 'unrelated' });
  // A worker that released its sandbox while it waited (w640) has none to start a session in.
  old.info.placeReleased = { at: '2026-10-24T04:00:00.000Z', sandbox: 'alpha', branch: 'w1-splitter', why: 'it waits on CI' };
  const released = await send();
  assert.equal(released.isError, true);
  assert.match(released.text, new RegExp(`pc/alpha is not ${old.id}'s any more \\(it released it at 04:00 UTC while it waited\\): a new session for w2 never goes beside other work\\. start_agent with work_id "w2" in a FREE sandbox on a computer with room \\(list_sandboxes\\), switched to its branch w1-splitter\\.`));
  assert.deepEqual(store.work.get('w2')!.sessionIds, []);
  delete old.info.placeReleased;
  // 04:15Z on 2026-10-24: w1440 sent to its stopped worker 9c38a500 started feed4032 in beast/slot1, beside c7bfc9f0 (w1829).
  const other = await startedFor(env, 'w3');
  old.info.status = 'stopped';
  const beside = await send();
  assert.equal(beside.isError, true);
  assert.match(beside.text, new RegExp(`pc/alpha is not ${old.id}'s any more \\(agent ${other.id} is there\\)`));
  assert.deepEqual(store.work.get('w2')!.sessionIds, []);
});

test('w1983: a pair hold is bounded: work pinned to that computer goes, and the hold lapses PAIR_HOLD_MS after its room began while the pair still cannot start', async (t) => {
  const env = await twoComputers(t);
  const { store, agents, o } = env;
  // Only pc has room: the pair is a computer short (lothlaptop/slot1 on 2026-10-24, held for w1970 and then w1981 for an hour).
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w2', by: BEN, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 2 } }, { id: 'w3', by: BEN }]);
  const w3 = store.work.get('w3')!;
  assert.match(agents.pairHoldProblem('pc', w3) ?? '', /^pc's last free sandbox is held for w2 .*\(w1945\): .*; the hold lapses at \d\d:\d\d UTC \(w1983\)\. Start w3 on another computer/);
  // Work whose needs name pc alone (lothsahn's "Move one timed run to LothLaptop", w1789) is not sent elsewhere.
  w3.queuedFor = { at: T0, needs: ['PC'] };
  assert.equal(agents.pairHoldProblem('pc', w3), undefined);
  w3.queuedFor = { at: T0, needs: ['pc', 'beast'] };
  assert.ok(agents.pairHoldProblem('pc', w3), 'work that may also go elsewhere is still held off');
  delete w3.queuedFor;
  // PAIR_HOLD_MS after pc's room began, with the pair still short: the hold lapses and single work takes the sandbox.
  const later = Date.now() + PAIR_HOLD_MS + 60_000;
  (o as unknown as { now: () => Date }).now = () => new Date(later);
  assert.equal(agents.pairHoldProblem('pc', w3), undefined);
  // A pair that can start now is held for whatever the time: start its legs first.
  agentsRoom(agents, ['pc', 'beast']);
  assert.match(agents.pairHoldProblem('pc', w3) ?? '', /it can start now, start its legs first/);
});

test('w3530: a Queued pair run gets its legs while single work arrives as sandboxes free: one pair holds, its hold outlasts the gap to the next free computer, and a pair that can start takes what it needs', async (t) => {
  const env = await twoComputers(t);
  const { store, agents, o, dispatcher, call } = env;
  const third = await startTestMachine(env.machines, { id: 'm5', sandboxes: ['slot2'] });
  env.closers.push(() => third.stop());
  store.putMachine({ ...store.machines.get('m5')!, platform: 'win32' });
  // 2026-11-08: about ten pairs Queued (w3347 17 h, w3392 13 h), single work Queued behind them, sandboxes freeing one at a time.
  putRequests(store, [
    { id: 'w2', by: BEN, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 2, avoid: ['beast'] } },
    { id: 'w5', by: BEN, status: 'queued', queuedFor: { at: '2026-09-28T09:30:00.000Z' }, pair: { legs: 2 } },
    { id: 'w3', by: BEN, status: 'queued', queuedFor: { at: '2026-09-28T10:00:00.000Z' } },
    { id: 'w4', by: BEN, status: 'queued', queuedFor: { at: '2026-09-28T10:00:00.000Z' } },
  ]);
  const w = (id: string) => store.work.get(id)!;
  const clock = (ms: number) => ((o as unknown as { now: () => Date }).now = () => new Date(ms));
  const t0 = Date.now();
  clock(t0);
  // pc frees first: held for w2, the oldest pair, whatever single work comes for it.
  agentsRoom(agents, ['pc']);
  assert.match(agents.pairHoldProblem('pc', w('w3')) ?? '', /^pc's last free sandbox is held for w2 .*the hold lapses at/);
  const single = await call(dispatcher().info, 'start_agent', { work_id: 'w3', prompt: 'Fix it', title: 'fix', sandbox: 'pc/alpha' });
  assert.equal(single.isError, true, single.text);
  assert.deepEqual(w('w3').sessionIds, []);
  // 30 min later the next computer has not freed yet: the hold stands (before w3530 it lapsed at 20 min, and single work took pc).
  clock(t0 + 30 * 60_000);
  assert.match(agents.pairHoldProblem('pc', w('w3')) ?? '', /held for w2/);
  // m5 frees: w2 (which avoids beast) can start on pc and m5, so both are its, and w4 is held off m5 too.
  agentsRoom(agents, ['pc', 'm5']);
  assert.match(agents.pairHoldProblem('m5', w('w4')) ?? '', /^m5's last free sandbox is held for w2 .*it can start now, start its legs first/);
  // A younger pair is no way round it: w5's legs are refused on w2's computers.
  const younger = await call(dispatcher().info, 'start_agent', { work_id: 'w5', prompt: 'Run the pair.', title: 'pair', sandbox: 'pc/alpha', pair_sandboxes: ['m5/slot2'] });
  assert.equal(younger.isError, true, younger.text);
  assert.match(younger.text, /leg 1 \(the host\) on pc\/alpha: pc's last free sandbox is held for w2 .*Nothing was started\./);
  assert.deepEqual(w('w5').sessionIds, []);
  const ok = await call(dispatcher().info, 'start_agent', { work_id: 'w2', prompt: 'Run the pair.', title: 'pair', sandbox: 'pc/alpha', pair_sandboxes: ['m5/slot2'] });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(w('w2').sessionIds.length, 2);

  // One pair never holds room another could complete with: w2 back in the queue, waiting on pc alone (beast it avoids),
  // and beast frees: w5 can start on pc and beast now, so it takes both, not w2's hold on pc.
  w('w2').status = 'queued';
  delete w('w2').pair!.started;
  clock(t0 + 40 * 60_000);
  agentsRoom(agents, ['pc', 'beast']);
  assert.match(agents.pairHoldProblem('pc', w('w3')) ?? '', /held for w5 .*it can start now/);
  assert.match(agents.pairHoldProblem('beast', w('w3')) ?? '', /held for w5 .*it can start now/);
  // Only one waiting pair holds: with room on pc alone, w2 holds it and w5 holds nothing anywhere.
  agentsRoom(agents, ['pc']);
  assert.equal(agents.pairPlan(agents.roomFacts()).size, 1);
  assert.equal(agents.pairPlan(agents.roomFacts()).get('pc')?.pair.id, 'w2');
  // Bounded: PAIR_HOLD_MS after pc's room began (or the pair was Queued, if later), single work takes it.
  clock(Date.now() + PAIR_HOLD_MS + 60_000);
  assert.equal(agents.pairHoldProblem('pc', w('w3')), undefined);
  // Urgent single work beats a normal pair at once (a person's "Start now").
  clock(t0);
  w('w3').priority = 'urgent';
  assert.equal(agents.pairHoldProblem('pc', w('w3')), undefined);
  w('w3').priority = 'normal';
  // A pair the computers that are up could never complete holds nothing (live, 2026-11-08 03:17-04:09Z: biscuit held for
  // w3347, whose only other computers were m3, offline, and lothlaptop, paused): with m5 offline w2 (which avoids beast) has
  // no second computer, so w5 waits holding pc instead; with m5 paused from its tray app, the same.
  const places = agents.places.bind(agents);
  agents.places = () => places().map((p) => (p.id === 'm5' ? { ...p, online: false } : p));
  assert.equal(agents.pairPlan(agents.roomFacts()).get('pc')?.pair.id, 'w5');
  assert.match(agents.pairHoldProblem('pc', w('w3')) ?? '', /held for w5 /);
  agents.places = places;
  assert.equal(agents.pairPlan(agents.roomFacts()).get('pc')?.pair.id, 'w2');
  const placement = agents.placement.bind(agents);
  agents.placement = (b?: boolean) => ({ ...placement(b), hold: { m5: 'paused from its tray app: paused by hand (w1532)' } });
  assert.equal(agents.pairPlan(agents.roomFacts()).get('pc')?.pair.id, 'w5');
  agents.placement = placement;
});

test('w3588: pairWants names each computer where one free sandbox starts a Queued pair run, for placeAgain to yield it to the pair', async (t) => {
  const env = await twoComputers(t);
  const { store, agents } = env;
  // 2026-11-08 05:34:53Z: w3562 (high) held biscuit for one leg; beast/slot1 freed for the other, and a check-in took it back.
  putRequests(store, [{ id: 'w2', by: BEN, status: 'queued', priority: 'high', queuedFor: { at: T0 }, pair: { legs: 2 } }]);
  const places = agents.places.bind(agents);
  // beast has room and holds the pair's first leg; pc is full: a sandbox freed on pc starts the pair.
  agents.places = () => places().map((p) => (p.id === 'pc' ? { ...p, freeSandboxes: 0, sandboxes: p.maxSandboxes } : p));
  assert.deepEqual(agents.pairWants(), [{ work: 'w2', priority: 'high', machines: ['pc'] }]);
  // A pair the computers that are up could never complete wants nothing (pairCanFinish, w3530).
  agents.places = () => places().map((p) => (p.id === 'pc' ? { ...p, freeSandboxes: 0, sandboxes: p.maxSandboxes, online: false } : p));
  assert.deepEqual(agents.pairWants(), []);
  // Started, or no pair Queued: nothing.
  agents.places = () => places().map((p) => (p.id === 'pc' ? { ...p, freeSandboxes: 0, sandboxes: p.maxSandboxes } : p));
  store.work.get('w2')!.status = 'active';
  assert.deepEqual(agents.pairWants(), []);
});

test('w1995: a small computer\'s last free sandbox is held for the timed work Queued for it: other work starts elsewhere, a pair leg only when no other computers hold the pair', async (t) => {
  const env = await twoComputers(t);
  const { store, agents, o, dispatcher, call } = env;
  // pc stands for LothLaptop (1 agent slot), beast for BEAST.
  const places = agents.places.bind(agents);
  agents.places = () => places().map((p) => (p.id === 'pc' ? { ...p, maxAgents: 1 } : p));
  // 2026-10-24: w1985, w1440's timed leg, Queued for lothlaptop from 04:27Z; at 04:59Z w1981's pair leg 2 took lothlaptop/slot1.
  putRequests(store, [
    { id: 'w5', title: 'Timed leg for w1440: belt A/B', status: 'queued', queuedFor: { at: T0, needs: ['pc'] }, timedLeg: { for: 'w1440', forSession: 'abc', from: 'beast', small: ['pc'] } },
    { id: 'w3' },
    { id: 'w2', pair: { legs: 2 } },
  ]);
  const w3 = store.work.get('w3')!;
  const held = await call(dispatcher().info, 'start_agent', { work_id: 'w3', prompt: 'Fix it', title: 'fix', sandbox: 'pc/alpha' });
  assert.equal(held.isError, true);
  assert.match(held.text, /pc's last free sandbox is held for timed work: w5 "Timed leg for w1440: belt A\/B" \(the timed leg of w1440, normal, Queued since 09:00 UTC\) starts there first, as pc is a small computer \(1 agent slot\) ranked for timed and exclusive-lock work \(w1872, w1995\).*Start w5 there, and w3 on another computer with room \(beast\)/);
  assert.deepEqual(w3.sessionIds, []);
  // Timed work itself takes it; so does work that can run only there, or urgent work.
  assert.equal(agents.timedHoldProblem('pc', w3, true), undefined);
  w3.queuedFor = { at: T0, needs: ['pc'] };
  assert.equal(agents.timedHoldProblem('pc', w3, false), undefined);
  delete w3.queuedFor;
  w3.priority = 'urgent';
  assert.equal(agents.timedHoldProblem('pc', w3, false), undefined);
  w3.priority = 'normal';
  // A big computer is never held; nor a small one with two free sandboxes.
  assert.equal(agents.timedHoldProblem('beast', w3, false), undefined);
  // A pair run's leg: held off pc only while other computers hold all its legs.
  Object.assign(store.work.get('w2')!, { status: 'queued', queuedFor: { at: T0 } });
  assert.equal(agents.timedHoldProblem('pc', store.work.get('w2'), false), undefined, 'pc and beast are the only pair: the leg may go there');
  agentsRoom(agents, ['pc', 'beast', 'm3']);
  assert.match(agents.timedHoldProblem('pc', store.work.get('w2'), false) ?? '', /^pc's last free sandbox is held for timed work: w5/);
  // With no other computer with room, single work takes it.
  agentsRoom(agents, ['pc']);
  assert.equal(agents.timedHoldProblem('pc', w3, false), undefined);
  agentsRoom(agents, ['pc', 'beast']);
  assert.ok(agents.timedHoldProblem('pc', w3, false));
  // A timed request (not a leg) on its platform holds it too; on another platform it does not.
  store.work.get('w5')!.status = 'done';
  putRequests(store, [{ id: 'w6', title: 'Timed A/B of PR #2156 on macOS', status: 'queued', queuedFor: { at: T0 } }]);
  assert.equal(agents.timedHoldProblem('pc', w3, false), undefined, 'a Mac timed run does not fit pc (Windows)');
  store.work.get('w6')!.title = 'Timed A/B of PR #2156';
  assert.match(agents.timedHoldProblem('pc', w3, false) ?? '', /held for timed work: w6 .*\(timed work, normal/);
  // TIMED_HOLD_MS after pc's room began, nobody started it: the hold lapses.
  const later = Date.now() + TIMED_HOLD_MS + 60_000;
  (o as unknown as { now: () => Date }).now = () => new Date(later);
  assert.equal(agents.timedHoldProblem('pc', w3, false), undefined);
});

test('w1945: the WRONG flag and decide_work queue count a pair as room only with a computer per leg', async (t) => {
  const env = await twoComputers(t);
  const { store, agents, o, dispatcher, call } = env;
  putRequests(store, [{ id: 'w2', by: BEN, status: 'new', pair: { legs: 2 } }]);
  const fit = { pc: { platform: 'win32' }, beast: { platform: 'win32' } };
  const one: RoomNow = { game: ['pc'], agent: ['pc'], held: [], fit };
  const both: RoomNow = { ...one, game: ['pc', 'beast'] };
  const facts = (r: RoomNow) => {
    agents.roomNow = () => r.game;
    agents.roomFacts = () => r;
  };
  facts(one);
  const q = await call(dispatcher().info, 'decide_work', { id: 'w2', action: 'queue', note: 'one computer has room' });
  assert.equal(q.isError, false, q.text);
  assert.match(store.work.get('w2')!.log.join('\n'), /queued for capacity; a pair run of 2 legs needs 2 computers with room at once, at most one of them a Mac \(the host\), and only pc has room it fits/);
  store.work.get('w2')!.queuedFor = { at: '2026-01-01T00:00:00.000Z' };
  assert.deepEqual(o.flagQueuedWithRoom(one), [], 'one free computer is no room for two legs');
  assert.deepEqual(o.flagQueuedWithRoom(both), ['w2']);
  store.work.get('w2')!.status = 'new';
  facts(both);
  const refused = await call(dispatcher().info, 'decide_work', { id: 'w2', action: 'queue', note: 'two have room' });
  assert.match(refused.text, /start its 2 legs together \(start_agent with work_id "w2", sandbox for leg 1, the host, and pair_sandboxes for the others/);
});

test('w1945: a two-machine run filed by hand is marked a pair as the dispatcher queues it (decide_work pair_legs), so one free computer no longer flags it WRONG', async (t) => {
  const env = await twoComputers(t);
  const { store, agents, o, dispatcher, call } = env;
  // w1936 as filed (2026-10-23, Ben): a two-machine sync run with no pair mark, flagged WRONG for one free computer five times.
  putRequests(store, [{ id: 'w3', by: BEN, status: 'new' }]);
  const fit = { pc: { platform: 'win32' }, beast: { platform: 'win32' } };
  const one: RoomNow = { game: ['pc'], agent: ['pc'], held: [], fit };
  const both: RoomNow = { ...one, game: ['pc', 'beast'] };
  const facts = (r: RoomNow) => {
    agents.roomNow = () => r.game;
    agents.roomFacts = () => r;
  };
  facts(both);
  const refused = await call(dispatcher().info, 'decide_work', { id: 'w3', action: 'queue', note: 'two have room', pair_legs: 2 });
  assert.match(refused.text, /start its 2 legs together/);
  assert.equal(store.work.get('w3')!.pair, undefined, 'a refused queue marks nothing');
  facts(one);
  const q = await call(dispatcher().info, 'decide_work', { id: 'w3', action: 'queue', note: 'one computer has room', pair_legs: 2 });
  assert.equal(q.isError, false, q.text);
  assert.deepEqual(store.work.get('w3')!.pair, { legs: 2, legsSaid: true });
  assert.match(store.work.get('w3')!.log.join('\n'), /queued for capacity \(marked a pair run of 2 legs, on any computers, any OS \(a Mac only as the host, leg 1\)\); a pair run of 2 legs needs 2 computers with room at once, at most one of them a Mac \(the host\), and only pc has room it fits/);
  store.work.get('w3')!.queuedFor = { at: '2026-01-01T00:00:00.000Z' };
  assert.deepEqual(o.flagQueuedWithRoom(one), [], 'one free computer is no room for two legs');
  assert.deepEqual(o.flagQueuedWithRoom(both), ['w3']);
});

// ---------------------------------------------------------------- w2007: a coordinator's turn passed the per-turn budget

test("w2007: two budget hits of one orchestrator within 6 h file one request on FF Factory's repo for its person and push one notice; the second adds a log line; 6 h later it files again", async (t) => {
  const { o, store, sessions, chat, heard, dispatcher } = setup(t);
  const pushed: { session: string; users: string[]; what: string }[] = [];
  o.onTurnBudget = (s, users, what) => pushed.push({ session: s.id, users, what });
  const loth = chat(LOTH);
  const hit = { calls: 151, tokensRead: 3_400_000, cap: 'calls' as const, since: '2026-10-24T09:00:00.000Z', starter: { from: 'system' as const, text: '[timer t-1] close finished requests\nand unjam the rest' } };
  sessions.events.emit('turnBudget', loth, hit);
  const budget = () => [...store.work.values()].filter((w) => w.title.includes('per-turn budget'));
  assert.equal(budget().length, 1);
  const w = budget()[0];
  assert.equal(w.title, "Investigate: Lothsahn's orchestrator passed the per-turn budget (151 calls, 3.4M tokens)");
  assert.deepEqual([w.requestedBy.userId, w.repo, w.needs, w.humanAsked, w.status], ['lothsahn', 'Final-Factory/ff-factory', 'agent', false, 'new']);
  assert.match(w.brief, new RegExp(`session ${loth.info.id}: /#/session/${loth.info.id}\\) passed the per-turn budget of a coordinator, 150 calls / 25M tokens`));
  assert.match(w.brief, /made 151 model calls \(subagents' included\) and read 3,400,000 tokens .* over the calls cap\. The turn was open since 2026-10-24T09:00:00\.000Z/);
  assert.match(w.brief, /started by a harness message .*: "\[timer t-1\] close finished requests"\./);
  assert.match(w.brief, /Find out why \(a loop, polling, a retry\) from the transcript .* Say whether the cap should move/);
  assert.match(w.log.at(-1)!, /filed by FF Factory for Lothsahn \(w2007\).*counts against no limit/);
  assert.equal(pushed.length, 1);
  assert.deepEqual([pushed[0].session, pushed[0].users], [loth.info.id, ['lothsahn']]);
  assert.match(pushed[0].what, new RegExp(`^FF Factory stopped a turn of Lothsahn's orchestrator: it made 151 model calls and read 3\\.4M tokens, over the per-turn budget \\(150 calls / 25M tokens\\)\\. ${w.id} looks into why\\.$`));
  // The dispatcher hears of the request as of any; nothing is sent into the stopped orchestrator itself.
  await until('the dispatcher hears of the request', () => heard(dispatcher().info.id, '[work request]').some((e) => e.text.includes(`${w.id} `)));
  assert.equal(heard(loth.info.id, '[').length, 0);
  // Another hit of the same session within 6 h: a line on the open request, no second request, no second notice.
  sessions.events.emit('turnBudget', loth, { ...hit, calls: 160, tokensRead: 5_000_000 });
  assert.equal(budget().length, 1);
  assert.equal(pushed.length, 1);
  assert.match(w.log.at(-1)!, /another turn of the same session passed the budget \(w2007\): 160 calls, 5\.0M tokens, over the calls cap/);
  // Another orchestrator is its own session.
  sessions.events.emit('turnBudget', chat(BEN), { ...hit, cap: 'tokens' as const });
  assert.equal(budget().length, 2);
  assert.deepEqual(pushed.at(-1)!.users, ['ben']);
  // 6 h later the same session files again.
  (o as unknown as { now: () => Date }).now = () => new Date(Date.now() + 6 * 3_600_000 + 60_000);
  sessions.events.emit('turnBudget', loth, hit);
  assert.equal(budget().length, 3);
  assert.equal(pushed.length, 3);
});

// w5965 (w5944 on lothdesktop slot5): a 0.50 (pre-1.0) player never reads FF_GAME_DATA_DIR and writes the owner's LocalLow,
// which a Low-integrity (fenced) worker cannot write, so ffnightly waited 420 s for a host-ready that never came. A pair run
// whose player predates w5297 is marked, from its words or request_pair legacy_data, and its legs go only where the fence is off.
test('w5965: request_pair marks a pair run of a pre-w5297 player from its words or legacy_data, and "none" says it is not one', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents } = env;
  agentsRoom(agents, []);
  putRequests(store, [{ id: 'w5944', by: BEN }, { id: 'w5945', by: BEN }, { id: 'w5946', by: BEN }]);
  const read = await startedFor(env, 'w5944');
  // w6003: where every computer's agents measure Low (w6002 on lothdesktop), nothing is filed, and it says why.
  env.machines.update('pc', { platform: 'win32', fence: { state: 'on', kind: 'low', agentIntegrity: 'low' } });
  const before = store.work.size;
  await assert.rejects(
    async () => read.h.request_pair!({ what: 'MP-activity-fingerprint on pre-1.0', brief: 'Build the 0.50 line at ac80d7b0 and run MP-activity-fingerprint.' }),
    /^Error: Nothing filed: no computer fits a pair run of a pre-w5297 player .*no Windows sandbox agent has been measured at Medium integrity.*; pc: its sandbox agents were measured at Low integrity \(S-1-16-4096\)/,
  );
  assert.equal(store.work.size, before, 'nothing filed');
  env.machines.update('pc', { platform: 'win32', fence: { state: 'off', agentIntegrity: 'medium' } });
  const out = String(await read.h.request_pair!({ what: 'MP-activity-fingerprint on pre-1.0', brief: 'Build the 0.50 line at ac80d7b0 and run MP-activity-fingerprint.' }));
  const p = store.work.get(/^Filed (w\d+)/.exec(out)![1])!;
  // w6189: no commit given, so nothing could be checked for the FF_GAME_DATA_DIR backport: it stays marked, and says why.
  assert.equal(p.pair?.legacyData, `${LEGACY_READ}; no commit was given, so FF Factory could not check it for the FF_GAME_DATA_DIR backport (pass commit; w6189)`);
  assert.match(out, /only on Windows computers whose sandbox agents were measured at Medium integrity \(or a Mac whose fence is off\), never Linux \(its player predates w5297/);
  // w5988: its brief says how to check the level, with Windows' whoami.exe (Git Bash's is coreutils).
  assert.ok(p.brief.includes(LEGACY_INTEGRITY_CHECK), p.brief);
  assert.match(LEGACY_INTEGRITY_CHECK, /MSYS2_ARG_CONV_EXCL='\*' "\$SYSTEMROOT\/System32\/whoami\.exe" \/groups/);
  const said = await startedFor(env, 'w5945');
  const out2 = String(await said.h.request_pair!({ what: 'MP-activity-fingerprint at ac80d7b0', brief: 'Run it.', legacy_data: 'ac80d7b0 is 0.50.0.47' }));
  assert.match(store.work.get(/^Filed (w\d+)/.exec(out2)![1])!.pair?.legacyData ?? '', /^ac80d7b0 is 0\.50\.0\.47; no commit was given/);
  const none = await startedFor(env, 'w5946');
  const out3 = String(await none.h.request_pair!({ what: 'MP-activity-fingerprint on pre-1.0', brief: 'Run it.', legacy_data: 'none' }));
  assert.equal(store.work.get(/^Filed (w\d+)/.exec(out3)![1])!.pair?.legacyData, undefined);
});

test('w6003: a pair run of a pre-w5297 player goes on Windows only where its agents MEASURED Medium, never by the fence setting, and never on Linux', () => {
  const w = { needs: 'game' as const, title: 'Pair run for w5944: MP-activity-fingerprint', brief: 'Run it.', pair: { legs: 1, legacyData: LEGACY_READ } };
  const fit = {
    // w6002: lothdesktop's agents measured Low; whatever its fence says, it is refused.
    lothdesktop: { platform: 'win32', fence: 'on' as const, agentIntegrity: 'low' as const },
    offlow: { platform: 'win32', fence: 'off' as const, agentIntegrity: 'low' as const },
    beast: { platform: 'win32', fence: 'off' as const, agentIntegrity: 'medium' as const },
    high: { platform: 'win32', fence: 'off' as const, agentIntegrity: 'high' as const },
    lothlaptop: { platform: 'win32' },
    old: { platform: 'win32', fence: 'off' as const },
    why: { platform: 'win32', fence: 'on' as const, agentIntegrityWhy: 'bash.exe exit 1: no Mandatory Label line' },
    lin: { platform: 'linux', fence: 'off' as const, agentIntegrity: 'medium' as const },
    macOn: { platform: 'darwin', fence: 'on' as const },
  };
  assert.match(unfitWhy(w, 'lothdesktop', fit) ?? '', /^lothdesktop: its sandbox agents were measured at Low integrity \(S-1-16-4096\), and this pair run's player predates w5297 \(read from its words.*only a Medium agent can write \(w5944, w6003\)/);
  assert.match(unfitWhy(w, 'offlow', fit) ?? '', /measured at Low integrity/, 'a fence switched off is not a Medium level: the measurement decides');
  assert.equal(unfitWhy(w, 'beast', fit), undefined);
  assert.equal(unfitWhy(w, 'high', fit), undefined, 'High writes a Medium folder too');
  assert.match(unfitWhy(w, 'lothlaptop', fit) ?? '', /integrity level has not been measured \(its daemon predates w6003 or has not reported\)/);
  assert.match(unfitWhy(w, 'old', fit) ?? '', /has not been measured/, 'fence off and no measurement (a daemon before w6003): refused');
  assert.match(unfitWhy(w, 'why', fit) ?? '', /has not been measured \(bash\.exe exit 1: no Mandatory Label line\)/);
  assert.match(unfitWhy(w, 'lin', fit) ?? '', /^lin is on Linux.*pre-1\.0 has no Linux multiplayer build/);
  assert.match(unfitWhy(w, 'macOn', fit) ?? '', /worker fence is on/);
  assert.doesNotMatch(unfitWhy(w, 'mac', { ...fit, mac: { platform: 'darwin' } }) ?? '', /fence|integrity/, 'a Mac whose fence nobody reported is not refused for it');
  assert.match(unfitWhy(w, 'nobody', fit) ?? '', /^nobody has reported nothing placement reads/, 'unknown facts fit other work, never this');
  // A pair run of a current player is untouched by the level.
  assert.equal(unfitWhy({ ...w, pair: { legs: 1 } }, 'lothdesktop', fit), undefined);
  assert.match(pairText(w.pair), /, only on Windows computers whose sandbox agents were measured at Medium integrity/);
  assert.deepEqual(pairRoom(w, ['beast'], fit).pick, ['beast']);
});

// w6003 as it happened (2026-11-26 10:13 UTC): the dispatcher started w6002, a pair run of a 0.50 player, by name on
// lothdesktop/slot5, and start_agent never asked placement's rule, so its worker (243c0a9d) measured itself at Low and
// built nothing. start_agent now refuses a leg whose computer's agents measured below Medium, naming each computer.
test('w6003: start_agent refuses a leg of a pre-w5297 pair run on a computer whose agents measured Low, and starts it where Medium was measured', async (t) => {
  const env = await setupOnMachine(t);
  const { store, dispatcher, call, machines } = env;
  putRequests(store, [{ id: 'w6002', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, legacyData: 'ac80d7b0 is 0.50' } }]);
  const start = () => call(dispatcher().info, 'start_agent', { work_id: 'w6002', prompt: 'Run MP-activity-fingerprint on the 0.50 line.', title: 'pair', sandbox: 'pc/alpha' });
  machines.update('pc', { platform: 'win32', fence: { state: 'on', kind: 'low', agentIntegrity: 'low' } });
  const low = await start();
  assert.equal(low.isError, true);
  assert.match(low.text, /leg 1 \(the host\) on pc\/alpha: pc: its sandbox agents were measured at Low integrity \(S-1-16-4096\).*\. No computer fits a pair run of a pre-w5297 player \(ac80d7b0 is 0\.50\): none fits, and no Windows sandbox agent has been measured at Medium integrity.*Nothing was started\./);
  assert.deepEqual(store.work.get('w6002')!.sessionIds, [], 'nothing was started');
  // A fence switched off without a measurement (a daemon before w6003) is no Medium either.
  machines.update('pc', { platform: 'win32', fence: { state: 'off' } });
  assert.match((await start()).text, /pc: its sandbox agents' integrity level has not been measured.*Nothing was started\./);
  machines.update('pc', { platform: 'win32', fence: { state: 'off', agentIntegrity: 'medium' } });
  const ok = await start();
  assert.equal(ok.isError, false, ok.text);
  assert.equal(store.work.get('w6002')!.sessionIds.length, 1);
});

test('w6003: legacyFit says "no computer fits", naming each computer and why, and plainly when no Windows agent measures Medium', () => {
  const pc = (id: string, x: Partial<Computer>): Computer => ({ id, online: true, live: 0, cap: 4, sandboxes: 4, ...x }) as Computer;
  const fleet = [pc('lothdesktop', { platform: 'win32', fence: 'on', agentIntegrity: 'low' }), pc('beast', { platform: 'win32', fence: 'on', agentIntegrity: 'low' }), pc('lothlaptop', { platform: 'win32', online: false }), pc('ffbox', { platform: 'linux' })];
  const none = legacyFit(fleet, { pair: { legs: 1, legacyData: 'ac80d7b0 is 0.50' } });
  assert.equal(none.short, true);
  assert.deepEqual(none.fits, []);
  assert.match(none.line, /^no computer fits a pair run of a pre-w5297 player \(ac80d7b0 is 0\.50\): none fits, and no Windows sandbox agent has been measured at Medium integrity, so none can run it on Windows now; /);
  for (const id of ['lothdesktop: its sandbox agents were measured at Low', 'beast: its sandbox agents were measured at Low', 'lothlaptop is offline', 'ffbox is on Linux']) assert.ok(none.line.includes(id), id);
  const one = legacyFit([...fleet, pc('m5', { platform: 'darwin', fence: 'off' })], { pair: { legs: 2, legacyData: 'x' } });
  assert.match(one.line, /^no computer fits all 2 legs of .*only m5 fits, and no Windows sandbox agent/);
  const ok = legacyFit([...fleet, pc('lab', { platform: 'win32', fence: 'off', agentIntegrity: 'medium' })], { pair: { legs: 1, legacyData: 'x' } });
  assert.equal(ok.short, false);
  assert.deepEqual(ok.fits, ['lab']);
});

// w6189 (for lothsahn): game PR #4357 backported FF_GAME_DATA_DIR to pre-1.0, and w6122 ran 5 of 5 MP scenarios of such a
// player at Low integrity on lothdesktop, yet request_pair refused w6187's pair check of PR #4382 (head 20786882d8, which
// carries #4357) as a pre-w5297 run. The mark is now decided per commit, from GameDataPaths.cs at that commit.
const W6189_NEW = '20786882d8aa00000000000000000000000000aa';
const fakeDataDir = (commit: string): Promise<DataDirVerdict> =>
  Promise.resolve(W6189_NEW.startsWith(commit) ? { reads: true, commit: W6189_NEW }
    : commit.startsWith('ac80d7b0') ? { reads: false, checked: true, why: 'Assets/Scripts/FFCore/GameData/GameDataPaths.cs at ac80d7b0 does not read FF_GAME_DATA_DIR: it predates the backport (game PR #4357; w6189)' }
    : { reads: false, checked: false, why: `GitHub knows no commit ${commit.slice(0, 10)} in Final-Factory/FinalFactory, so FF Factory could not check it for the FF_GAME_DATA_DIR backport (w6189)` });

test('w6189: request_pair files a pre-1.0 pair run whose commit has the FF_GAME_DATA_DIR backport for a Low-integrity Windows sandbox, and still refuses an older or uncheckable commit', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents } = env;
  agentsRoom(agents, []);
  agents.gameDataDirAt = fakeDataDir;
  putRequests(store, [{ id: 'w6187', by: LOTH }, { id: 'w6190', by: LOTH }, { id: 'w6191', by: LOTH }]);
  env.machines.update('pc', { platform: 'win32', fence: { state: 'on', kind: 'low', agentIntegrity: 'low' } });
  const ask = { what: 'MP determinism check of PR #4382 on pre-1.0', brief: 'Build the 0.50 line at the PR head and run the MP scenarios.' };
  const withBackport = await startedFor(env, 'w6187');
  const out = String(await withBackport.h.request_pair!({ ...ask, commit: '20786882d8' }));
  const p = store.work.get(/^Filed (w\d+)/.exec(out)![1])!;
  assert.equal(p.pair?.legacyData, undefined, 'not a pre-w5297 run');
  // w6458: newPair's own text and pairAskWords share PAIR_FILED_BY, so the stored run gives the worker's words back.
  assert.deepEqual(pairAskWords(p), { what: ask.what, brief: ask.brief });
  assert.match(p.pair?.dataDirChecked ?? '', /^its player at 20786882d8 reads FF_GAME_DATA_DIR \(Assets\/Scripts\/FFCore\/GameData\/GameDataPaths\.cs, the backport of game PR #4357\)/);
  assert.match(out, /Not a pre-w5297 run: its player at 20786882d8 reads FF_GAME_DATA_DIR/);
  // Placement lets its leg on the Low-integrity Windows computer.
  assert.equal(unfitWhy(p, 'pc', { pc: { platform: 'win32', fence: 'on', agentIntegrity: 'low' } }), undefined);
  // Its words alone say nothing either way about a commit legacy_data names: the commit decides.
  const said = await startedFor(env, 'w6190');
  const before = store.work.size;
  await assert.rejects(
    async () => said.h.request_pair!({ ...ask, commit: 'ac80d7b0', legacy_data: 'ac80d7b0 is 0.50.0.47' }),
    /^Error: Nothing filed: no computer fits a pair run of a pre-w5297 player \(ac80d7b0 is 0\.50\.0\.47; Assets\/Scripts\/FFCore\/GameData\/GameDataPaths\.cs at ac80d7b0 does not read FF_GAME_DATA_DIR: it predates the backport/,
  );
  const unknown = await startedFor(env, 'w6191');
  await assert.rejects(
    async () => unknown.h.request_pair!({ ...ask, commit: 'deadbeef12' }),
    /^Error: Nothing filed: no computer fits a pair run of a pre-w5297 player \(read from its words.*; GitHub knows no commit deadbeef12 in Final-Factory\/FinalFactory, so FF Factory could not check it/,
  );
  // A check that throws fails closed too.
  agents.gameDataDirAt = () => Promise.reject(new Error('gh: command not found'));
  await assert.rejects(async () => unknown.h.request_pair!({ ...ask, commit: '20786882d8' }), /FF Factory could not check 20786882d8 for the FF_GAME_DATA_DIR backport \(gh: command not found/);
  assert.equal(store.work.size, before, 'nothing filed for the refused ones');
});

test('w6189: start_agent decides a marked pair run per commit too: the backport starts on a Low-integrity Windows sandbox, an older or uncheckable commit is refused', async (t) => {
  const env = await setupOnMachine(t);
  const { store, dispatcher, call, machines, agents } = env;
  agents.gameDataDirAt = fakeDataDir;
  putRequests(store, [
    { id: 'w6188', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, legacyData: LEGACY_READ, commit: '20786882d8' } },
    { id: 'w6192', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, legacyData: 'ac80d7b0 is 0.50', commit: 'ac80d7b0' } },
    { id: 'w6193', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, legacyData: LEGACY_READ, commit: 'deadbeef12' } },
  ]);
  machines.update('pc', { platform: 'win32', fence: { state: 'on', kind: 'low', agentIntegrity: 'low' } });
  const start = (id: string) => call(dispatcher().info, 'start_agent', { work_id: id, prompt: 'Run the MP scenarios on the 0.50 line.', title: 'pair', sandbox: 'pc/alpha' });
  for (const id of ['w6192', 'w6193']) {
    const r = await start(id);
    assert.equal(r.isError, true, id);
    assert.match(r.text, /leg 1 \(the host\) on pc\/alpha: pc: its sandbox agents were measured at Low integrity.*Nothing was started\./, id);
    assert.deepEqual(store.work.get(id)!.sessionIds, [], id);
  }
  const ok = await start('w6188');
  assert.equal(ok.isError, false, ok.text);
  const w = store.work.get('w6188')!;
  assert.equal(w.sessionIds.length, 1);
  assert.equal(w.pair?.legacyData, undefined);
  assert.match(w.pair?.dataDirChecked ?? '', /reads FF_GAME_DATA_DIR/);
  assert.ok(w.log.some((l) => /start_agent: its player at 20786882d8 reads FF_GAME_DATA_DIR/.test(l)), w.log.join('\n'));
});

// w6235 (w6192's review of PR #1402): nit 1, nothing failed with the sameCommit guard in filePair removed; and its
// should-fix-later point, legacy_data about another player than `commit` (a Steam 0.50 build) was cleared by that commit's file.
const W6235_OTHER = 'ac80d7b0bb00000000000000000000000000000b';
test('w6235: request_pair keeps the mark when the verdict is for another commit, or legacy_data names another player', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents } = env;
  agentsRoom(agents, []);
  putRequests(store, [{ id: 'w6236', by: LOTH }, { id: 'w6237', by: LOTH }]);
  env.machines.update('pc', { platform: 'win32', fence: { state: 'on', kind: 'low', agentIntegrity: 'low' } });
  const ask = { what: 'MP determinism check of PR #4382 on pre-1.0', brief: 'Build the 0.50 line at the PR head and run the MP scenarios.', commit: '20786882d8' };
  const before = store.work.size;
  // A positive read, but of another commit than the pair's: the pair's own commit was never checked.
  agents.gameDataDirAt = () => Promise.resolve({ reads: true, commit: W6235_OTHER });
  const wrong = await startedFor(env, 'w6236');
  await assert.rejects(
    async () => wrong.h.request_pair!(ask),
    /^Error: Nothing filed: no computer fits a pair run of a pre-w5297 player \(read from its words.*; FF Factory's check answered for ac80d7b0bb, not 20786882d8, so 20786882d8 was not checked/,
  );
  // The commit reads FF_GAME_DATA_DIR, but legacy_data says the host runs a Steam 0.50 build: that player was not checked.
  agents.gameDataDirAt = fakeDataDir;
  const steam = await startedFor(env, 'w6237');
  await assert.rejects(
    async () => steam.h.request_pair!({ ...ask, legacy_data: 'the host runs the Steam pre-1.0 0.50.0.47 build' }),
    /^Error: Nothing filed: no computer fits a pair run of a pre-w5297 player \(the host runs the Steam pre-1\.0 0\.50\.0\.47 build; its legacy_data names build 0\.50\.0\.47, but FF Factory checked only 20786882d8/,
  );
  assert.equal(store.work.size, before, 'nothing filed');
});

test('w6235: start_agent keeps the mark when the verdict is for another commit, or the mark names another player', async (t) => {
  const env = await setupOnMachine(t);
  const { store, dispatcher, call, machines, agents } = env;
  putRequests(store, [
    { id: 'w6238', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, legacyData: LEGACY_READ, commit: '20786882d8' } },
    { id: 'w6239', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, legacyData: 'the client runs ac80d7b0bb, the Steam 0.50.0.47 build', commit: '20786882d8' } },
  ]);
  machines.update('pc', { platform: 'win32', fence: { state: 'on', kind: 'low', agentIntegrity: 'low' } });
  const start = (id: string) => call(dispatcher().info, 'start_agent', { work_id: id, prompt: 'Run the MP scenarios on the 0.50 line.', title: 'pair', sandbox: 'pc/alpha' });
  for (const [id, dataDir] of [['w6238', () => Promise.resolve({ reads: true, commit: W6235_OTHER })], ['w6239', fakeDataDir]] as const) {
    agents.gameDataDirAt = dataDir as (c: string) => Promise<DataDirVerdict>;
    const r = await start(id);
    assert.equal(r.isError, true, id);
    assert.match(r.text, /leg 1 \(the host\) on pc\/alpha: pc: its sandbox agents were measured at Low integrity.*Nothing was started\./, id);
    assert.ok(store.work.get(id)!.pair?.legacyData, id);
    assert.equal(store.work.get(id)!.pair?.dataDirChecked, undefined, id);
  }
});

test('w6235: the queue re-check clears a queued marked pair run whose commit reads FF_GAME_DATA_DIR, once per 10 minutes', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents } = env;
  const asked: string[] = [];
  agents.gameDataDirAt = (c) => (asked.push(c), fakeDataDir(c));
  putRequests(store, [
    { id: 'w6240', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, legacyData: LEGACY_READ, commit: '20786882d8' } },
    { id: 'w6241', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, legacyData: 'ac80d7b0 is 0.50', commit: 'ac80d7b0' } },
    { id: 'w6242', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, legacyData: 'the host runs the Steam 0.50.0.47 build', commit: '20786882d8' } },
    { id: 'w6243', by: LOTH, status: 'done', pair: { legs: 1, legacyData: LEGACY_READ, commit: '20786882d8' } },
  ]);
  const t0 = Date.parse(T0);
  assert.deepEqual(await agents.recheckLegacyPairs(t0), ['w6240']);
  assert.equal(store.work.get('w6240')!.pair?.legacyData, undefined);
  assert.match(store.work.get('w6240')!.pair?.dataDirChecked ?? '', /^its player at 20786882d8 reads FF_GAME_DATA_DIR/);
  assert.ok(store.work.get('w6240')!.log.some((l) => /the queue re-check: its player at 20786882d8 reads FF_GAME_DATA_DIR/.test(l)));
  assert.ok(store.work.get('w6241')!.pair?.legacyData, 'an older commit stays marked');
  assert.ok(store.work.get('w6242')!.pair?.legacyData, 'words about another player stay marked, and GitHub is not asked');
  assert.ok(store.work.get('w6243')!.pair?.legacyData, 'a closed run is left alone');
  assert.deepEqual(asked, ['20786882d8', 'ac80d7b0']);
  // Within 10 minutes the still-marked one is not read again; after them it is.
  assert.deepEqual(await agents.recheckLegacyPairs(t0 + 60_000), []);
  assert.equal(asked.length, 2);
  await agents.recheckLegacyPairs(t0 + 11 * 60_000);
  assert.deepEqual(asked, ['20786882d8', 'ac80d7b0', 'ac80d7b0']);
});

// w6451 (w6442's review of PR #1477): a run marked from its what or brief (no legacy_data) whose words name another player
// was cleared by its commit's file at request_pair, start_agent and the queue re-check, which read only legacy_data.
test('w6451: what and brief that name another player keep the mark at request_pair, start_agent and the queue re-check', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, dispatcher, call, machines } = env;
  agentsRoom(agents, []);
  putRequests(store, [{ id: 'w6452', by: LOTH }]);
  machines.update('pc', { platform: 'win32', fence: { state: 'on', kind: 'low', agentIntegrity: 'low' } });
  agents.gameDataDirAt = fakeDataDir;
  const before = store.work.size;
  const s = await startedFor(env, 'w6452');
  await assert.rejects(
    async () => s.h.request_pair!({ what: 'MP determinism check of PR #4382', brief: 'The host runs the Steam pre-1.0 0.50.0.47 build; the client runs the PR head.', commit: '20786882d8' }),
    /^Error: Nothing filed: no computer fits a pair run of a pre-w5297 player \(read from its words.*its brief names build 0\.50\.0\.47, but FF Factory checked only 20786882d8/,
  );
  // When another reason leads (the read failed), the other player's reason is kept in the mark too.
  putRequests(store, [{ id: 'w6457', by: LOTH }]);
  const s2 = await startedFor(env, 'w6457');
  await assert.rejects(
    async () => s2.h.request_pair!({ what: 'MP determinism check of PR #4382', brief: 'The host runs the Steam pre-1.0 0.50.0.47 build.', commit: 'cafef00d12' }),
    /GitHub knows no commit cafef00d12.*; its brief names build 0\.50\.0\.47/,
  );
  assert.equal(store.work.size, before + 1, 'nothing filed (w6457 is the request, put above)');
  // Runs marked from their words before this fix: the mark is the plain LEGACY_READ, the other player is only in the brief
  // (newPair's shape: the worker's brief, then FF Factory's own words, whose session id is hex and must not count).
  const filed = (id: string, what: string, brief: string) => ({ id, by: LOTH, status: 'queued' as const, queuedFor: { at: T0 }, title: `Pair run for w6452: ${what}`, brief: `${brief}\n\nFF Factory filed this for worker e425e43b on w6452 (w1945, request_pair): 1 leg.`, pair: { legs: 1, legacyData: LEGACY_READ, commit: '20786882d8' } });
  putRequests(store, [
    filed('w6453', 'MP check of PR #4382 on pre-1.0', 'The client runs ac80d7b0bb, the Steam build.'),
    filed('w6454', 'MP check of PR #4382 on pre-1.0', 'Run the MP scenarios at the PR head.'),
    filed('w6455', 'MP check of 0.50.0.47 against PR #4382', 'Run the MP scenarios.'),
  ]);
  const r = await call(dispatcher().info, 'start_agent', { work_id: 'w6453', prompt: 'Run the MP scenarios on the 0.50 line.', title: 'pair', sandbox: 'pc/alpha' });
  assert.equal(r.isError, true);
  assert.ok(store.work.get('w6453')!.pair?.legacyData, 'start_agent: the brief names another commit');
  assert.deepEqual(await agents.recheckLegacyPairs(Date.parse(T0)), ['w6454'], 'only the run whose words name no other player is cleared; the session id in FF Factory\'s words does not count');
  assert.ok(store.work.get('w6455')!.pair?.legacyData, 'the re-check: the what names another build');
});

test('w6451: the queue re-check forgets runs that are no longer queued and marked', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents } = env;
  const asked: string[] = [];
  agents.gameDataDirAt = (c) => (asked.push(c), fakeDataDir(c));
  putRequests(store, [{ id: 'w6456', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, legacyData: 'ac80d7b0 is 0.50', commit: 'ac80d7b0' } }]);
  const t0 = Date.parse(T0);
  await agents.recheckLegacyPairs(t0);
  const map = (agents as unknown as { legacyRechecked: Map<string, number> }).legacyRechecked;
  assert.deepEqual([...map.keys()], ['w6456 ac80d7b0']);
  store.work.get('w6456')!.status = 'done';
  await agents.recheckLegacyPairs(t0 + 60_000);
  assert.deepEqual([...map.keys()], [], 'a closed run is dropped');
  assert.deepEqual(asked, ['ac80d7b0']);
});

// w6680 (for lothsahn): w6678, a pair run of A at the pre-1.0 tip dc4643b4c2 and B at PR #4463's head 718a14689a, kept its
// pre-w5297 mark because its legacy_data named dc4643b4c2 and only the pair's commit 718a14689a was read; both carry the
// FF_GAME_DATA_DIR backport (w6679), so the run waited for a Medium-integrity computer none had. The mark and words are w6678's.
const W6680_A = 'dc4643b4c204739e37b9cb024446053598441c7f';
const W6680_B = '718a14689a4e05d4b23f391f9bddd5e4e45db3e4';
const W6680_MARK = 'run A is a pre-1.0 player at dc4643b4c2 (0.50.0.120), which predates w5297; its legacy_data names commit dc4643b4c2, but FF Factory checked only 718a14689a for the FF_GAME_DATA_DIR backport, so the mark stays (w6235)';
const W6680_BRIEF = `For w6673: the pre-1.0 port. A) origin/pre-1.0 at ${W6680_A}, without the fix. B) the PR head ${W6680_B}, with the fix. Both runs: python scripts/nightly/ffnightly.py run --sha <that commit> --scenarios-from ${W6680_B} --no-retry.`;
const w6680Reads = (lacks: string[], asked: string[]) => (c: string): Promise<DataDirVerdict> => {
  asked.push(c);
  const full = [W6680_A, W6680_B].find((k) => k.startsWith(c));
  return Promise.resolve(!full ? { reads: false, checked: false, why: `GitHub knows no commit ${c.slice(0, 10)}` }
    : lacks.includes(full) ? { reads: false, checked: true, why: `Assets/Scripts/FFCore/GameData/GameDataPaths.cs at ${full.slice(0, 10)} does not read FF_GAME_DATA_DIR: it predates the backport (game PR #4357; w6189)` }
    : { reads: true, commit: full });
};
const w6680Run = (id: string) => ({ id, by: LOTH, status: 'queued' as const, queuedFor: { at: T0 }, title: 'Pair run for w6673: MP-W6673-guardian-midfight-join, red on pre-1.0 vs green on PR #4463', brief: `${W6680_BRIEF}\n\nFF Factory filed this for worker d2f77c4f on w6673 (w1945, request_pair): a pair run of 1 leg.`, pair: { legs: 1, legacyData: W6680_MARK, commit: W6680_B } });

test('w6680: the queue re-check and start_agent read every player commit of a two-commit pair, and clear it when both have the backport', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, dispatcher, call, machines } = env;
  const asked: string[] = [];
  agents.gameDataDirAt = w6680Reads([], asked);
  putRequests(store, [w6680Run('w6678'), w6680Run('w6681')]);
  // w6678 queued with the stale mark: the minute re-check reads dc4643b4c2 as well as the pair's own 718a14689a, and clears it.
  assert.deepEqual(await agents.recheckLegacyPairs(Date.parse(T0)), ['w6678', 'w6681']);
  const w = store.work.get('w6678')!;
  assert.equal(w.pair?.legacyData, undefined);
  assert.match(w.pair?.dataDirChecked ?? '', /^its players at 718a14689a and dc4643b4c2 all read FF_GAME_DATA_DIR/);
  assert.ok(w.log.some((l) => /the queue re-check: its players at 718a14689a and dc4643b4c2 all read FF_GAME_DATA_DIR/.test(l)), w.log.join('\n'));
  assert.ok(asked.some((c) => W6680_A.startsWith(c)), `the non-head commit was read: ${asked.join(', ')}`);
  // Placement then lets its leg on a fenced (Low-integrity) Windows sandbox; start_agent agrees on a fresh marked copy.
  assert.equal(unfitWhy(w, 'pc', { pc: { platform: 'win32', fence: 'on', agentIntegrity: 'low' } }), undefined);
  for (const id of ['w6678', 'w6681']) store.work.get(id)!.status = 'done';
  putRequests(store, [w6680Run('w6682')]);
  machines.update('pc', { platform: 'win32', fence: { state: 'on', kind: 'low', agentIntegrity: 'low' } });
  const r = await call(dispatcher().info, 'start_agent', { work_id: 'w6682', prompt: 'Run the pair.', title: 'pair', sandbox: 'pc/alpha' });
  assert.equal(r.isError, false, r.text);
  assert.equal(store.work.get('w6682')!.pair?.legacyData, undefined);
});

test('w6680: a two-commit pair where one commit lacks the backport keeps the mark at the re-check, start_agent and request_pair', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, dispatcher, call, machines } = env;
  agentsRoom(agents, []);
  const asked: string[] = [];
  agents.gameDataDirAt = w6680Reads([W6680_A], asked);
  putRequests(store, [w6680Run('w6683'), w6680Run('w6684'), { id: 'w6685', by: LOTH }]);
  assert.deepEqual(await agents.recheckLegacyPairs(Date.parse(T0)), []);
  assert.equal(store.work.get('w6683')!.pair?.legacyData, W6680_MARK, 'the head reads it, but A does not: the mark stays');
  assert.ok(asked.some((c) => W6680_A.startsWith(c)), `A was read: ${asked.join(', ')}`);
  machines.update('pc', { platform: 'win32', fence: { state: 'on', kind: 'low', agentIntegrity: 'low' } });
  const r = await call(dispatcher().info, 'start_agent', { work_id: 'w6684', prompt: 'Run the pair.', title: 'pair', sandbox: 'pc/alpha' });
  assert.equal(r.isError, true);
  assert.match(r.text, /leg 1 \(the host\) on pc\/alpha: pc: its sandbox agents were measured at Low integrity/);
  const s = await startedFor(env, 'w6685');
  const before = store.work.size;
  await assert.rejects(
    async () => s.h.request_pair!({ what: 'MP-W6673-guardian-midfight-join, red on pre-1.0 vs green on PR #4463', brief: W6680_BRIEF, commit: W6680_B, legacy_data: 'run A is a pre-1.0 player at dc4643b4c2 (0.50.0.120), which predates w5297' }),
    /^Error: Nothing filed: no computer fits a pair run of a pre-w5297 player \(run A is .*GameDataPaths\.cs at dc4643b4c2 does not read FF_GAME_DATA_DIR.*one of the 2 player commits the run names \(718a14689a, dc4643b4c2\)/,
  );
  assert.equal(store.work.size, before, 'nothing filed');
  // Both with the backport: request_pair files it unmarked, naming both commits (the queued copies dropped first, since a
  // pair run of the same PR and commit answers a new filing).
  for (const id of ['w6683', 'w6684']) store.work.delete(id);
  agents.gameDataDirAt = w6680Reads([], asked);
  const out = String(await s.h.request_pair!({ what: 'MP-W6673-guardian-midfight-join, red on pre-1.0 vs green on PR #4463', brief: W6680_BRIEF, commit: W6680_B, legacy_data: 'run A is a pre-1.0 player at dc4643b4c2 (0.50.0.120), which predates w5297' }));
  const p = store.work.get(/^Filed (w\d+)/.exec(out)?.[1] ?? '')!;
  assert.ok(p, out);
  assert.equal(p.pair?.legacyData, undefined);
  assert.match(out, /Not a pre-w5297 run: its players at 718a14689a and dc4643b4c2 all read FF_GAME_DATA_DIR/);
});

test('w6451: pairAskWords keeps the worker\'s own words of a filed pair run', () => {
  assert.deepEqual(pairAskWords({ title: 'Pair run for w12: MP check', brief: `Run it.${PAIR_FILED_BY}e425e43b on w12.` }), { what: 'MP check', brief: 'Run it.' });
});

// w6458 (w6454's review of PR #1484): words that name a build without a number ("the host runs the Steam pre-1.0 build")
// named no sha or 0.50.x.y, so the commit's file cleared the mark though that player is not the commit.
test('w6458: a build named without a number keeps the mark at request_pair, start_agent and the queue re-check', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, dispatcher, call, machines } = env;
  agentsRoom(agents, []);
  putRequests(store, [{ id: 'w6459', by: LOTH }]);
  machines.update('pc', { platform: 'win32', fence: { state: 'on', kind: 'low', agentIntegrity: 'low' } });
  agents.gameDataDirAt = fakeDataDir;
  const before = store.work.size;
  const s = await startedFor(env, 'w6459');
  await assert.rejects(
    async () => s.h.request_pair!({ what: 'MP determinism check of PR #4382', brief: 'The host runs the Steam pre-1.0 build; the client runs the PR head.', commit: '20786882d8' }),
    /^Error: Nothing filed: no computer fits a pair run of a pre-w5297 player \(read from its words.*its brief names a build no commit is \("Steam pre-1\.0 build"\), but FF Factory checked only 20786882d8/,
  );
  assert.equal(store.work.size, before, 'nothing filed');
  const filed = (id: string, what: string, brief: string) => ({ id, by: LOTH, status: 'queued' as const, queuedFor: { at: T0 }, title: `Pair run for w6459: ${what}`, brief: `${brief}${PAIR_FILED_BY}e425e43b on w6459 (w1945, request_pair): 1 leg.`, pair: { legs: 1, legacyData: LEGACY_READ, commit: '20786882d8' } });
  putRequests(store, [
    filed('w6460', 'MP check of PR #4382 on pre-1.0', 'The client runs the installed Steam copy.'),
    filed('w6461', 'MP check of PR #4382 on pre-1.0', 'Build the 0.50 line at the PR head and run the MP scenarios.'),
    filed('w6462', 'MP check of the published pre-1.0 player against PR #4382', 'Run the MP scenarios.'),
  ]);
  const r = await call(dispatcher().info, 'start_agent', { work_id: 'w6460', prompt: 'Run the MP scenarios on the 0.50 line.', title: 'pair', sandbox: 'pc/alpha' });
  assert.equal(r.isError, true);
  assert.ok(store.work.get('w6460')!.pair?.legacyData, 'start_agent: the brief names the installed Steam copy');
  assert.deepEqual(await agents.recheckLegacyPairs(Date.parse(T0)), ['w6461'], 'only the run whose words name no other player is cleared');
  assert.ok(store.work.get('w6462')!.pair?.legacyData, 'the re-check: the what names the published player');
});

test('w5965: the words that mark a pre-w5297 player', () => {
  for (const t of ['MP-activity-fingerprint on pre-1.0', 'the 0.50 line at ac80d7b0', 'build 0.50.0.47', 'its player predates w5297']) assert.equal(mentionsLegacyPlayer(t), true, t);
  for (const t of ['a 0.50 s wait', 'MP-activity-fingerprint on master', 'pre-1.05 notes', 'version 10.50.1']) assert.equal(mentionsLegacyPlayer(t), false, t);
});

// w6206 (for lothsahn): w6187's pair run was filed with a mistyped full sha (20786882d8bd6c1a…) whose first 10 characters
// matched the real head of game PR #4382 (20786882d8c3f540…); only its leg's own `gh pr view` caught it.
const W6206_HEAD = '20786882d8c3f54012a49c63c5073eb7c2b1f0dc';
const W6206_TYPO = '20786882d8bd6c1a00000000000000000000beef';
const fakeCommit = (commit: string): Promise<CommitVerdict> =>
  Promise.resolve(W6206_HEAD.startsWith(commit) ? { known: true, full: W6206_HEAD }
    : commit === 'cafef00d12' ? { known: undefined, why: 'FF Factory could not read commit cafef00d12 from GitHub to check that it exists in Final-Factory/FinalFactory (HTTP 502; w6206)' }
    : { known: false, why: `commit ${commit} is not in Final-Factory/FinalFactory: GitHub has no such commit; it looks like ${W6206_HEAD}, the head of w6129-port, which shares its first 10 characters. Pass the sha the legs must run (git rev-parse HEAD on the pushed branch; w6206)` });

test('w6206: request_pair refuses a commit the game repo does not have, naming the head it looks like; a real full or short sha is filed; a failed read files with a warning', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents } = env;
  agentsRoom(agents, []);
  agents.gameCommitAt = fakeCommit;
  putRequests(store, [{ id: 'w6187', by: LOTH }, { id: 'w6207', by: LOTH }, { id: 'w6208', by: LOTH }]);
  const ask = { what: 'MP determinism check of PR #4382', brief: 'Build the PR head and run the MP scenarios.' };
  const typo = await startedFor(env, 'w6187');
  const before = store.work.size;
  await assert.rejects(async () => typo.h.request_pair!({ ...ask, commit: W6206_TYPO }),
    new RegExp(`^Error: Nothing filed: commit ${W6206_TYPO} is not in Final-Factory/FinalFactory: GitHub has no such commit; it looks like ${W6206_HEAD}, the head of w6129-port`));
  assert.equal(store.work.size, before, 'nothing filed');
  const full = String(await typo.h.request_pair!({ ...ask, commit: W6206_HEAD }));
  assert.match(full, /^Filed w\d+/);
  assert.doesNotMatch(full, /WARNING/);
  const short = await startedFor(env, 'w6207');
  assert.match(String(await short.h.request_pair!({ ...ask, what: 'MP check of PR #4383', commit: '20786882d8' })), /^Filed w\d+/);
  const down = await startedFor(env, 'w6208');
  const warned = String(await down.h.request_pair!({ ...ask, what: 'MP check of PR #4384', commit: 'cafef00d12' }));
  assert.match(warned, /^Filed w\d+.* WARNING: FF Factory could not read commit cafef00d12 from GitHub to check that it exists .*HTTP 502.*placed unchecked/);
});

test('w6206: start_agent refuses a pair run whose commit the game repo does not have, and starts one whose short sha is real', async (t) => {
  const env = await setupOnMachine(t);
  const { store, dispatcher, call, agents } = env;
  agents.gameCommitAt = fakeCommit;
  putRequests(store, [
    { id: 'w6188', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, commit: W6206_TYPO } },
    { id: 'w6209', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, commit: '20786882d8' } },
  ]);
  const start = (id: string) => call(dispatcher().info, 'start_agent', { work_id: id, prompt: 'Run the MP scenarios.', title: 'pair', sandbox: 'pc/alpha' });
  const typo = await start('w6188');
  assert.equal(typo.isError, true);
  assert.match(typo.text, new RegExp(`w6188's commit ${W6206_TYPO} is not in Final-Factory/FinalFactory.*it looks like ${W6206_HEAD}.*Nothing was started\\.`));
  assert.deepEqual(store.work.get('w6188')!.sessionIds, []);
  // Its requester refiles it with the right sha: the refused run no longer holds the computer for itself (w3530).
  store.putWork({ ...store.work.get('w6188')!, status: 'cancelled' });
  const ok = await start('w6209');
  assert.equal(ok.isError, false, ok.text);
  assert.doesNotMatch(ok.text, /WARNING/);
});

test('w6206: start_agent starts a pair run whose commit GitHub could not be read, with a warning that says so', async (t) => {
  const env = await setupOnMachine(t);
  const { store, dispatcher, call, agents } = env;
  agents.gameCommitAt = fakeCommit;
  putRequests(store, [{ id: 'w6210', by: LOTH, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 1, commit: 'cafef00d12' } }]);
  const down = await call(dispatcher().info, 'start_agent', { work_id: 'w6210', prompt: 'Run the MP scenarios.', title: 'pair', sandbox: 'pc/alpha' });
  assert.equal(down.isError, false, down.text);
  assert.match(down.text, /WARNING: FF Factory could not read commit cafef00d12 .*placed unchecked/);
  assert.equal(store.work.get('w6210')!.sessionIds.length, 1);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COMPACT_FOCUS_CHARS, SessionManager, setAgyQueryForTesting, setQueryForTesting, type AutoCompaction, type SessionHandle, type TurnEndMeta } from './sessions.ts';
import { SUMMARY_MAX_CHARS, growthNeeded, AUTO_COMPACT_DEFAULTS, AutoCompactor, MID_TURN_QUOTE_CHARS, midTurnNote, COMPACT_HOLD, COST_TRIGGER_MIN_TOKENS, DISPATCHER_FOCUS, withToolNames, MAX_COMPACT_ATTEMPTS, MIN_TURNS_BETWEEN, PERSONAL_FOCUS, QUIET_COMPACT_DEFAULTS, RETRY_AFTER_MS, autoCompactSettings, compactBlocker, compactionDue, firedReason, quietWaitMs } from './autoCompact.ts';
import { Store } from './store.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { until } from './testWait.ts';

/**
 * w535: the orchestrators compact their conversations by themselves, between turns, once the context or a turn's cost
 * passes its threshold, against the scripted fake SDK (e2e/fakeAgent.ts: "#ctx <tokens>" sets the context its usage
 * reports, "#spend <usd>" what the turn costs, "/compact" compacts it to 18,000 tokens).
 */

// "#slow" turns take about 1 s here (40 pieces 25 ms apart), not 4 s.
setQueryForTesting(fakeQuery({ stepMs: 1, slowStepMs: 25 }) as never);

const LOTHSAHN: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };

function setup(t: { after: (fn: () => void | Promise<void>) => void }, orchestrator: Partial<Config['orchestrator']> = { compactAtTokens: 50_000 }, settleMs = 20) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-autocompact-'));
  const store = new Store(dir);
  // No quiet wait (w1538) unless a test sets one: the tests from before it compact at the turn's end.
  // dataDir: the send queue is saved there (w1749: what a restart must not lose).
  const cfg = { dataDir: dir, limits: { maxSessions: 6 }, orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false, compactIdleSeconds: 0, ...orchestrator } } as unknown as Config;
  const sessions = new SessionManager(cfg, store);
  const auto = new AutoCompactor(sessions, cfg, { settleMs, retryDelaysMs: RETRIES });
  // w6191: what a test makes beside these (a second compactor, the next portal's manager) stops before the folder goes. In
  // a hook of the test's own it ran after this one, so a compaction retry it armed restarted a session into the removed folder.
  const stopFirst: (() => void)[] = [];
  t.after(async () => {
    for (const stop of stopFirst) stop();
    auto.stop();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 50));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  // What each compaction was sent with: the focus and FF Factory's reason.
  const compactions: { focus: string; auto?: AutoCompaction }[] = [];
  const real = sessions.compact.bind(sessions);
  sessions.compact = (id, focus = '', by, a) => {
    compactions.push({ focus, ...(a ? { auto: a } : {}) });
    return real(id, focus, by, a);
  };
  const ends: { text: string; meta?: TurnEndMeta }[] = [];
  sessions.events.on('turnEnd', (_h: SessionHandle, text: string, meta?: TurnEndMeta) => ends.push({ text, meta }));
  const make = (role: 'personal' | 'dispatcher' = 'personal') =>
    sessions.create({ kind: 'orchestrator', title: role === 'personal' ? 'lothsahn' : 'Dispatcher', permissionMode: 'default', options: () => ({ model: 'opus' }), orchestratorRole: role, ...(role === 'personal' ? { requestedBy: LOTHSAHN } : {}) });
  const say = (id: string, text: string) => sessions.send(id, text, 'human', undefined, { requestedBy: LOTHSAHN });
  return { dir, store, sessions, auto, compactions, ends, make, say, cfg, stopFirst: (stop: () => void) => void stopFirst.push(stop) };
}

/** w1749: the retries' waits here, ms (the portal's are 10 s to 5 min). */
const RETRIES = [30, 30, 30, 30, 30];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const systemLines = (store: Store, id: string) => store.readTranscript(id).filter((e) => e.kind === 'system').map((e) => ('text' in e ? e.text : ''));
const compacted = (store: Store, id: string) => systemLines(store, id).filter((l) => l.startsWith('Compacted'));

const info = (over: Partial<SessionInfo>) => ({ turns: 10, ...over }) as SessionInfo;
const S = { atTokens: 200_000, atTurnUsd: 1 };

test('compactionDue: the context past compactAtTokens, or a costly turn with 100k or more; 0 turns either off', () => {
  assert.equal(compactionDue(info({ contextTokens: 199_999 }), S), undefined);
  assert.deepEqual(compactionDue(info({ contextTokens: 200_000 }), S), { trigger: 'tokens', reason: 'the context passed 200,000 tokens' });
  assert.equal(compactionDue(info({ contextTokens: 900_000 }), { ...S, atTokens: 0 }), undefined, 'the token trigger off');
  assert.equal(compactionDue(info({}), S), undefined, 'nothing measured yet');
  // The cost trigger: a turn that cost $1 or more, but only with the context at 100k or more (below, it saves too little).
  assert.deepEqual(compactionDue(info({ contextTokens: 120_000, lastTurnCostUsd: 1.25 }), S), { trigger: 'cost', reason: 'its last turn cost $1.25, $1.00 or more, with the context at 120,000 tokens' });
  assert.equal(compactionDue(info({ contextTokens: COST_TRIGGER_MIN_TOKENS - 1, lastTurnCostUsd: 3 }), S), undefined);
  assert.equal(compactionDue(info({ contextTokens: 120_000, lastTurnCostUsd: 0.99 }), S), undefined);
  assert.equal(compactionDue(info({ contextTokens: 120_000, lastTurnCostUsd: 5 }), { ...S, atTurnUsd: 0 }), undefined, 'the cost trigger off');
});

test('compactionDue: never within a few turns of the last compaction, nor again before the context grew by half the threshold', () => {
  const last = { at: '2026-10-06T15:11:07Z', trigger: 'tokens' as const, before: 260_000, after: 40_000, turns: 10 };
  assert.equal(compactionDue(info({ contextTokens: 250_000, turns: 10 + MIN_TURNS_BETWEEN - 1, lastCompaction: last }), S), undefined);
  assert.equal(compactionDue(info({ contextTokens: 250_000, turns: 10 + MIN_TURNS_BETWEEN, lastCompaction: last }), S)?.trigger, 'tokens');
  // A compaction that left 180k (a threshold set below what a summary can reach) waits until 280k, not every 3 turns.
  const big = { ...last, after: 180_000 };
  assert.equal(compactionDue(info({ contextTokens: 250_000, turns: 20, lastCompaction: big }), S), undefined);
  assert.equal(compactionDue(info({ contextTokens: 280_000, turns: 20, lastCompaction: big }), S)?.trigger, 'tokens');
});

test('w10887: under the quiet rule the context grows by the whole threshold before the next compaction; the hard limit always compacts', () => {
  const live = { atTokens: 80_000, atTurnUsd: 0, idleSeconds: 120, hardAtTokens: 150_000 };
  const last = { at: '2026-12-24T06:15:00Z', trigger: 'tokens' as const, before: 150_000, after: 45_000, turns: 10 };
  const due = (contextTokens: number, turns = 20, after = last.after, s = live) => compactionDue(info({ contextTokens, turns, lastCompaction: { ...last, after } }), s)?.trigger;
  assert.equal(due(86_000), undefined, 'half the threshold of growth was enough before');
  assert.equal(due(124_999), undefined);
  assert.equal(due(125_000), 'tokens');
  assert.equal(compactionDue(info({ contextTokens: 80_000 }), live)?.trigger, 'tokens', 'never compacted: due at the threshold');
  // The hard limit, whatever the idle rule says: before the whole growth, and within the turns after a compaction.
  assert.equal(due(149_999, 20, 75_000), undefined);
  assert.equal(due(150_000, 20, 75_000), 'tokens');
  assert.equal(due(150_000, 11), 'tokens', 'one long turn filled it again');
  assert.equal(due(149_999, 11), undefined);
  // A compaction that could not bring it under the hard limit is not repeated every turn.
  assert.equal(due(160_000, 11, 140_000), undefined);
  assert.equal(due(180_000, 11, 140_000), 'tokens');
  // A costly turn still waits its turns, at the hard limit too.
  assert.equal(compactionDue(info({ contextTokens: 160_000, turns: 11, lastTurnCostUsd: 5, lastCompaction: { ...last, after: 140_000 } }), { ...live, atTurnUsd: 1 }), undefined);
  // No quiet wait in force (the code's defaults, 0 seconds, or a worker's settings): half the threshold, as before.
  for (const s of [{ ...live, idleSeconds: 0 }, { ...live, hardAtTokens: 0 }, { ...live, hardAtTokens: 80_000 }, { atTokens: 80_000, atTurnUsd: 0 }]) assert.equal(growthNeeded({ contextTokens: 90_000 }, s), 40_000);
});

test('w10887: a coordinator\'s summary is asked for new, to a size, without what is handled or in the ledger', () => {
  // The next smaller sizes lost decisions in replays (docs/orchestrators.md, "What it keeps"): replay again before another cut.
  assert.deepEqual(SUMMARY_MAX_CHARS, { personal: 18_000, dispatcher: 23_000 });
  for (const [f, chars] of [[PERSONAL_FOCUS, SUMMARY_MAX_CHARS.personal], [DISPATCHER_FOCUS, SUMMARY_MAX_CHARS.dispatcher]] as const) {
    assert.ok(f.includes(`at most ${chars.toLocaleString('en-US')} characters in all`), 'a size');
    assert.match(f, /An earlier summary here is raw material: drop what has closed since/);
    assert.match(f, /Under "All user messages" list only those not fully handled/);
    // What no ledger holds stays, in the person's own words.
    assert.match(f, /decisions, approvals, holds and .* still in force, in the person's own words, with who and when, and what ends each/);
    assert.match(f, /promise/);
    assert.match(f, /working rules you learned that your brief and memory lack/);
    assert.match(f, /timer/);
  }
  assert.match(PERSONAL_FOCUS, /every question you asked your person that they have not answered/);
  assert.match(DISPATCHER_FOCUS, /every hold or limit on a machine/);
  assert.match(DISPATCHER_FOCUS, /questions to or from a person not answered yet/);
  assert.match(DISPATCHER_FOCUS, /each check, timer or promise still to come, with its time/);
  assert.match(DISPATCHER_FOCUS, /a request not started, the brief you prepared/);
  // w10887: a real summary kept a prepared brief and dropped its ban on posting, which its worker would never have been told.
  assert.match(DISPATCHER_FOCUS, /always its limits word for word: each "do not", "never", "ask first" and ban on posting or publishing, with the ids it covers/);
});

test('autoCompactSettings: defaults 200,000 tokens, $1, 120 s quiet and 100,000 hard, as config sets them; 0 is off', () => {
  assert.deepEqual(autoCompactSettings({ orchestrator: {} } as Config), { atTokens: AUTO_COMPACT_DEFAULTS.atTokens, atTurnUsd: AUTO_COMPACT_DEFAULTS.atTurnUsd, idleSeconds: QUIET_COMPACT_DEFAULTS.idleSeconds, hardAtTokens: QUIET_COMPACT_DEFAULTS.hardAtTokens });
  assert.deepEqual(AUTO_COMPACT_DEFAULTS, { atTokens: 200_000, atTurnUsd: 1 });
  assert.deepEqual(QUIET_COMPACT_DEFAULTS, { idleSeconds: 120, hardAtTokens: 100_000 });
  assert.deepEqual(autoCompactSettings({ orchestrator: { compactAtTokens: 0, compactAtTurnUsd: 2.5, compactIdleSeconds: 0, compactHardAtTokens: 300_000 } } as Config), { atTokens: 0, atTurnUsd: 2.5, idleSeconds: 0, hardAtTokens: 300_000 });
});

test('quietWaitMs (w1538): above the soft threshold it waits for 120 s without a turn; at the hard one, or with hard at or under soft, never', () => {
  const live = { atTokens: 80_000, atTurnUsd: 1, idleSeconds: 120, hardAtTokens: 100_000 };
  const end = Date.parse('2026-10-19T12:00:00Z');
  // Below the soft threshold nothing is due, so nothing waits either.
  assert.equal(compactionDue(info({ contextTokens: 79_999 }), live), undefined);
  // Above it: 2 minutes of quiet after the last turn's end compacts; a turn that ended 30 s ago waits 90 s more.
  assert.equal(compactionDue(info({ contextTokens: 85_000 }), live)?.trigger, 'tokens');
  assert.equal(quietWaitMs({ contextTokens: 85_000 }, live, end, end + 120_000), 0);
  assert.equal(quietWaitMs({ contextTokens: 85_000 }, live, end, end + 30_000), 90_000);
  // A message answered at +100 s starts the clock again from that turn's end.
  assert.equal(quietWaitMs({ contextTokens: 85_000 }, live, end + 100_000, end + 120_000), 100_000);
  // At the hard threshold: at once, whatever just happened.
  assert.equal(quietWaitMs({ contextTokens: 100_000 }, live, end, end + 1), 0);
  // Hard at or under soft, or 0 s: as before w1538, at once.
  assert.equal(quietWaitMs({ contextTokens: 85_000 }, { ...live, hardAtTokens: 80_000 }, end, end + 1), 0);
  assert.equal(quietWaitMs({ contextTokens: 85_000 }, { ...live, hardAtTokens: 0 }, end, end + 1), 0);
  assert.equal(quietWaitMs({ contextTokens: 85_000 }, { ...live, idleSeconds: 0 }, end, end + 1), 0);
  // No turn known to have ended (nothing says it was busy): at once. A worker's settings carry no wait.
  assert.equal(quietWaitMs({ contextTokens: 85_000 }, live, undefined, end), 0);
  assert.equal(quietWaitMs({ contextTokens: 85_000 }, { atTokens: 80_000, atTurnUsd: 0 }, end, end + 1), 0);
});

test('compactBlocker: only between turns, with nothing waiting', () => {
  const h = (over: Partial<SessionInfo>, extra: Partial<{ live: boolean; compactingNow: boolean }> = {}) =>
    ({ info: { kind: 'orchestrator', status: 'idle', sdkSessionId: 'x', pendingPermissions: [], ...over }, live: true, compact: () => '', ...extra }) as unknown as SessionHandle & { compactingNow?: boolean };
  assert.equal(compactBlocker(h({}), false), undefined);
  assert.match(compactBlocker(h({ status: 'running' }), false)!, /running/);
  assert.match(compactBlocker(h({ status: 'waiting_permission' }), false)!, /waiting permission/);
  assert.match(compactBlocker(h({ turnOpenSince: '2026-10-06T15:00:00Z' }), false)!, /not answered/);
  assert.match(compactBlocker(h({}), true)!, /send queue/);
  assert.match(compactBlocker(h({}, { live: false }), false)!, /process is not running/);
  assert.match(compactBlocker(h({}, { compactingNow: true }), false)!, /compacting already/);
  // w1469: a worker too, when its daemon can compact it (its handle has compact); a standing agent never
  assert.equal(compactBlocker(h({ kind: 'worker' }), false), undefined);
  assert.match(compactBlocker(h({ kind: 'worker' }, { compact: undefined } as never), false)!, /daemon cannot compact/);
  assert.match(compactBlocker(h({ kind: 'standing' }), false)!, /not an orchestrator/);
});

test('past the threshold, an orchestrator compacts by itself after its turn: one line "Compacted: N → M tokens", no notification, the last report stays', async (t) => {
  const { store, auto, compactions, ends, make, say } = setup(t);
  const o = make();
  say(o.info.id, 'small talk');
  await until(() => o.info.status === 'idle', 'the first turn');
  await sleep(60);
  assert.equal(compactions.length, 0, 'under 50,000 tokens: no compaction');
  assert.equal(o.info.contextTokens, 25_000, "the context measured from the reply's usage");
  say(o.info.id, 'a long one #ctx 60000');
  await until(() => compacted(store, o.info.id).length === 1 && o.info.status === 'idle' && !!o.info.lastCompaction, 'the automatic compaction');
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].focus, withToolNames(PERSONAL_FOCUS, false), "a person's orchestrator keeps its open requests, questions, decisions and ids");
  assert.deepEqual(compactions[0].auto, { trigger: 'tokens', reason: 'the context passed 50,000 tokens' });
  // One line in the chat, when it is done; nothing when it starts.
  assert.deepEqual(systemLines(store, o.info.id).filter((l) => /ompact/.test(l)), ['Compacted: 60,000 → 18,000 tokens (automatically: the context passed 50,000 tokens), in 2 s.']);
  assert.deepEqual({ ...o.info.lastCompaction, at: undefined }, { at: undefined, trigger: 'tokens', before: 60_000, after: 18_000, turns: 2 });
  assert.equal(o.info.contextTokens, 18_000);
  assert.equal(o.info.lastResult, 'Echo: a long one #ctx 60000', 'the last report is the last real reply');
  assert.equal(o.info.turns, 2);
  // Its end is marked as an automatic compaction (notify.ts sends nothing for it), and carries the last reply's text.
  assert.deepEqual(ends.at(-1), { text: 'Echo: a long one #ctx 60000', meta: { compaction: 'tokens' } });
  // No loop: the compaction's own end is not checked, and the next turns are under the threshold again.
  say(o.info.id, 'still there?');
  await until(() => o.info.lastResult === 'Echo: still there?' && o.info.status === 'idle', 'the next answer');
  await sleep(60);
  assert.equal(compactions.length, 1);
  assert.equal(auto.check(o.info.id), 'not due');
});

test('w10436: a file write that blocks the process in the turn delays the compaction, and does not lose it', async (t) => {
  const { store, compactions, make, say } = setup(t);
  const o = make();
  const append = store.append.bind(store);
  let blocked = 0;
  store.append = (id, e) => {
    // The reply's line, as on a disk that stalls: longer than the wait below allows.
    if (e.kind === 'assistant' && !blocked++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
    return append(id, e);
  };
  say(o.info.id, 'a long one #ctx 60000');
  await until(() => compacted(store, o.info.id).length === 1 && o.info.status === 'idle' && !!o.info.lastCompaction, 'the automatic compaction', 500);
  assert.equal(blocked > 0, true);
  assert.equal(compactions.length, 1);
});

test('the dispatcher gets the same, with its own focus', async (t) => {
  const { store, compactions, make, say } = setup(t);
  const d = make('dispatcher');
  say(d.info.id, '[intake] five reports #ctx 70000');
  await until(() => compacted(store, d.info.id).length === 1, 'the compaction');
  assert.equal(compactions[0].focus, withToolNames(DISPATCHER_FOCUS, false));
});

test('a costly turn compacts it once the context is 100k or more', async (t) => {
  const { store, compactions, make, say } = setup(t, { compactAtTokens: 0, compactAtTurnUsd: 0.5 });
  const o = make();
  say(o.info.id, 'a costly turn at 80k #ctx 80000 #spend 0.6');
  await until(() => o.info.status === 'idle', 'the turn');
  await sleep(60);
  assert.ok(o.info.lastTurnCostUsd! >= 0.6, `the turn's cost is measured (${o.info.lastTurnCostUsd})`);
  assert.equal(compactions.length, 0, 'at 80,000 tokens a compaction would save too little');
  say(o.info.id, 'another at 120k #ctx 120000 #spend 0.6');
  await until(() => compacted(store, o.info.id).length === 1, 'the compaction');
  assert.equal(compactions[0].auto?.trigger, 'cost');
  assert.match(compacted(store, o.info.id)[0], /^Compacted: 120,000 → 18,000 tokens \(automatically: its last turn cost \$0\.6\d, \$0\.50 or more, with the context at 120,000 tokens\)/);
});

test("never ahead of a person's message: one that arrives as the turn ends is answered first, and the compaction follows that turn", async (t) => {
  const { store, compactions, make, say } = setup(t, { compactAtTokens: 50_000 }, 150);
  const o = make();
  say(o.info.id, 'big #ctx 60000');
  await until(() => o.info.status === 'idle', 'the first turn');
  // Within the settle time after the turn: the person writes again.
  say(o.info.id, 'and one more thing #slow');
  await sleep(200);
  assert.equal(compactions.length, 0, 'mid-turn: not compacted');
  assert.equal(o.info.status, 'running');
  await until(() => compacted(store, o.info.id).length === 1, 'the compaction after that turn', 15_000);
  const all = store.readTranscript(o.info.id).map((e) => ('text' in e ? e.text : ''));
  const answered = all.indexOf('Echo: and one more thing #slow');
  assert.ok(answered >= 0 && answered < all.findIndex((l) => l.startsWith('Compacted')), 'the reply came before the compaction');
});

test('a message that arrives while it compacts waits behind it and is answered after it', async (t) => {
  const { store, sessions, make, say } = setup(t);
  const o = make();
  // The person writes the moment the compaction has been sent.
  const compact = sessions.compact.bind(sessions);
  sessions.compact = (...args) => {
    const note = compact(...args);
    assert.equal(o.info.statusDetail, 'compacting the conversation');
    say(o.info.id, 'are you there?');
    return note;
  };
  say(o.info.id, 'big #ctx 60000');
  await until(() => o.info.lastResult === 'Echo: are you there?' && o.info.status === 'idle', 'the answer');
  const all = store.readTranscript(o.info.id).map((e) => ('text' in e ? e.text : ''));
  assert.ok(all.findIndex((l) => l.startsWith('Compacted')) >= 0);
  assert.equal(o.info.turns, 2);
});

test('compact_conversation: the orchestrator asks for it; it runs after the turn, with its focus, and not again within a few turns', async (t) => {
  const { store, auto, compactions, make, say } = setup(t);
  const o = make();
  say(o.info.id, 'hello');
  await until(() => o.info.status === 'idle', 'the first turn');
  assert.match(auto.request(o.info.id, 'keep the w530 numbers'), /compacted once this turn ends \(its context is 25,000 tokens now\)/);
  say(o.info.id, 'wrap up');
  await until(() => compacted(store, o.info.id).length === 1, 'the compaction');
  assert.deepEqual(compactions[0], { focus: withToolNames('keep the w530 numbers', false), auto: { trigger: 'self', reason: 'the orchestrator asked for it' } });
  assert.match(compacted(store, o.info.id)[0], /\(automatically: the orchestrator asked for it\)/);
  await until(() => o.info.lastCompaction?.trigger === 'self', 'the record');
  assert.throws(() => auto.request(o.info.id), /compacted 0 turn\(s\) ago \(30,000 → 18,000 tokens\)/);
  assert.throws(() => auto.request(o.info.id, 'x'.repeat(2001)), /2001 characters/);
});

test('w1749: an automatic compaction that fails is retried, each attempt logged, and given up after MAX_COMPACT_ATTEMPTS; then not for half an hour', async (t) => {
  const { store, auto, make, say } = setup(t);
  const o = make();
  say(o.info.id, 'hello');
  await until(() => o.info.status === 'idle', 'the first turn');
  // Its own focus fails every time ("#fail"), and goes with every retry.
  auto.request(o.info.id, '#fail');
  const logged: string[] = [];
  const log = console.log;
  const warn = console.warn;
  console.log = (...a: unknown[]) => void logged.push(a.join(' '));
  console.warn = (...a: unknown[]) => void logged.push(a.join(' '));
  t.after(() => {
    console.log = log;
    console.warn = warn;
  });
  say(o.info.id, 'big #ctx 60000');
  const errors = () => store.readTranscript(o.info.id).filter((e) => e.kind === 'error');
  await until(() => errors().length === MAX_COMPACT_ATTEMPTS && !o.info.compactOwed, 'every attempt', 8000);
  await until(() => o.info.status === 'idle', 'idle');
  assert.equal(errors().at(-1)!.text, 'The automatic compaction failed: the summary request failed.');
  assert.equal(o.info.lastResult, 'Echo: big #ctx 60000', 'a failed compaction is no reply');
  // One log line per attempt, and one per failure, numbered.
  for (let n = 1; n <= MAX_COMPACT_ATTEMPTS; n++) {
    assert.ok(logged.some((l) => l.includes(`; attempt ${n} of ${MAX_COMPACT_ATTEMPTS}`)), `attempt ${n} logged`);
    assert.ok(logged.some((l) => l.includes(`attempt ${n} of ${MAX_COMPACT_ATTEMPTS} failed (the summary request failed)`)), `failure ${n} logged`);
  }
  assert.match(systemLines(store, o.info.id).at(-1)!, /^FF Factory gave up compacting this conversation after 6 attempts \(the last failed: the summary request failed\)/);
  // Given up: the old rule holds the next automatic one for half an hour.
  assert.match(auto.check(o.info.id), /did not finish/);
  assert.match(auto.check(o.info.id, Date.now() + RETRY_AFTER_MS + 1000), /^compacting: the context passed 50,000 tokens/);
  await until(() => compacted(store, o.info.id).length === 1, 'the next one');
});

test('a person\'s /compact (w518) still says so at once and when done, and counts as the last compaction', async (t) => {
  const { store, sessions, ends, make, say } = setup(t, { compactAtTokens: 0, compactAtTurnUsd: 0 });
  const o = make();
  say(o.info.id, 'hello');
  await until(() => o.info.status === 'idle', 'the first turn');
  sessions.compact(o.info.id, '', LOTHSAHN);
  await until(() => o.info.lastCompaction?.trigger === 'person', 'the record');
  assert.match(systemLines(store, o.info.id).find((l) => l.startsWith('Compacting'))!, /asked by Lothsahn/);
  assert.match(compacted(store, o.info.id)[0], /^Compacted: the context went from 25,000 tokens to 18,000 tokens/);
  assert.deepEqual(ends.at(-1)?.meta, { compaction: 'person' });
});

/** w1538's live cases: a short quiet wait (fractional seconds; set_app_config takes whole ones), and when each turn ended. */
function quietSetup(t: Parameters<typeof setup>[0], idleSeconds: number) {
  const env = setup(t, { compactAtTokens: 50_000, compactHardAtTokens: 100_000, compactIdleSeconds: idleSeconds });
  const turnEnds: number[] = [];
  const compactedAt: number[] = [];
  // How many turns had ended when each compaction started: the order itself, which two stamps of one millisecond lose.
  const turnsAtCompact: number[] = [];
  // w10436: ahead of AutoCompactor's own listener, so a process held up between the two never makes the quiet wait look short.
  env.sessions.events.prependListener('turnEnd', (_h: SessionHandle, _text: string, meta?: TurnEndMeta) => {
    if (!meta?.compaction) turnEnds.push(Date.now());
  });
  const real = env.sessions.compact;
  env.sessions.compact = (...args) => {
    compactedAt.push(Date.now());
    turnsAtCompact.push(turnEnds.length);
    return real(...args);
  };
  return { ...env, turnEnds, compactedAt, turnsAtCompact };
}

test('w1538: above the soft threshold, after the quiet wait with no message, it compacts by itself', async (t) => {
  const { store, auto, compactions, turnEnds, compactedAt, make, say } = quietSetup(t, 0.4);
  const o = make();
  say(o.info.id, 'big #ctx 60000');
  await until(() => o.info.status === 'idle' && turnEnds.length === 1, 'the turn');
  await sleep(100);
  assert.equal(compactions.length, 0, 'not at the turn end: under 100,000 tokens it waits for quiet');
  assert.match(auto.check(o.info.id, turnEnds[0] + 100), /^not yet: the context passed 50,000 tokens; it compacts after 0.4 s without a turn/);
  await until(() => compacted(store, o.info.id).length === 1, 'the compaction after the quiet wait');
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].auto?.trigger, 'tokens');
  assert.match(compactions[0].auto!.reason, /^the conversation was idle past .* soft limit of 50,000 tokens \(60,000 tokens now; the hard limit is 100,000\)/);
  assert.ok(compactedAt[0] - turnEnds[0] >= 390, `it waited the quiet spell (${compactedAt[0] - turnEnds[0]} ms)`);
});

test('w1538: above the soft threshold, a message inside the wait holds it off and starts the clock again from that turn', async (t) => {
  const { store, compactions, turnEnds, compactedAt, make, say } = quietSetup(t, 0.6);
  const o = make();
  say(o.info.id, 'big #ctx 60000');
  await until(() => o.info.status === 'idle' && turnEnds.length === 1, 'the first turn');
  await sleep(350);
  // The person writes inside the 0.6 s: a turn, and the wait starts over from its end.
  say(o.info.id, 'one more thing #ctx 62000');
  await until(() => o.info.status === 'idle' && turnEnds.length === 2, 'the second turn');
  await sleep(400);
  assert.equal(compactions.length, 0, `${Date.now() - turnEnds[0]} ms after the first turn, but only ${Date.now() - turnEnds[1]} ms after the second`);
  await until(() => compacted(store, o.info.id).length === 1, 'the compaction after the second quiet wait');
  assert.equal(compactions.length, 1, 'once, not once per turn');
  assert.ok(compactedAt[0] - turnEnds[1] >= 590, `measured from the second turn's end (${compactedAt[0] - turnEnds[1]} ms)`);
  assert.equal(o.info.lastResult, 'Echo: one more thing #ctx 62000');
});

test('w1538: at the hard threshold it compacts at the turn end, however busy the conversation is', async (t) => {
  const { store, compactions, turnEnds, compactedAt, make, say } = quietSetup(t, 60);
  const o = make();
  say(o.info.id, 'big #ctx 60000');
  await until(() => o.info.status === 'idle' && turnEnds.length === 1, 'the first turn');
  // A message right after: under the hard threshold this would wait a minute; past it, it does not.
  say(o.info.id, 'bigger #ctx 120000');
  await until(() => compacted(store, o.info.id).length === 1, 'the compaction at the turn end');
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].auto?.trigger, 'tokens');
  assert.match(compactions[0].auto!.reason, /^the context reached the hard limit of 100,000 tokens \(120,000 tokens now/);
  assert.ok(compactedAt[0] - turnEnds[1] < 2000, `at the turn end (${compactedAt[0] - turnEnds[1]} ms), not after a minute`);
});

/**
 * w9025: 204dd77f (lothsahn's orchestrator on agy) compacted at 284,524 tokens past a 150,000 hard limit. A burst of messages
 * (37 Sunday-hold lifts, each a dispatch notice) kept the next turn starting within milliseconds of each end: agy, like the fake
 * agent here, answers one message per turn and says idle after each, so the check SETTLE_MS later found it running every time.
 */
for (const first of ['human', 'system'] as const) {
  test(`w9025: at the hard threshold it compacts at the turn end ahead of a burst already waiting (a ${first} turn)`, async (t) => {
    const { store, sessions, compactions, ends, turnEnds, compactedAt, turnsAtCompact, make } = quietSetup(t, 60);
    const o = make();
    // A person's turn holds the harness messages for its end (w5931); a harness turn has them in its input already.
    sessions.send(o.info.id, '#slow big #ctx 120000', first, undefined, first === 'human' ? { requestedBy: LOTHSAHN } : {});
    await until(() => o.info.status === 'running', 'the slow turn');
    for (let i = 1; i <= 5; i++) sessions.send(o.info.id, `[dispatch] notice ${i}`, 'system');
    // What each turn of the burst found: the compaction done already or not.
    const doneBefore: boolean[] = [];
    sessions.events.on('turnEnd', (_h: SessionHandle, _text: string, meta?: TurnEndMeta) => {
      if (!meta?.compaction) doneBefore.push(compacted(store, o.info.id).length === 1);
    });
    await until(() => compacted(store, o.info.id).length === 1 && ends.at(-1)?.text === 'Echo: [dispatch] notice 5', 'the compaction and the burst');
    assert.equal(compactions.length, 1);
    assert.match(compactions[0].auto!.reason, /^the context reached the hard limit of 100,000 tokens \(120,000 tokens now/, 'at the first turn end, not after the burst grew it');
    assert.equal(turnsAtCompact[0], 1, 'it started before a second turn ended');
    assert.ok(Math.abs(compactedAt[0] - turnEnds[0]) < 1000, `it started at the first turn end (${compactedAt[0] - turnEnds[0]} ms after it)`);
    // (A message delivered after a /compact makes the compaction's own turn end look like a turn, w535: hence the last five.)
    assert.deepEqual(doneBefore.slice(-5), [true, true, true, true, true], 'every waiting message is answered after it');
    assert.deepEqual(
      ends.slice(-5).map((e) => e.text),
      [1, 2, 3, 4, 5].map((i) => `Echo: [dispatch] notice ${i}`),
      'in order',
    );
    // The fake leaves 18,000 and adds 5,000 a turn: the burst ran on the compacted conversation, not on top of 120,000.
    assert.equal(o.info.contextTokens, 18_000 + 5 * 5_000);
  });
}

for (const agy of [true, false]) {
  test(`w9038: ${agy ? 'on agy a long turn stops at the tool boundary past the hard limit, compacts and carries on' : 'on Claude Code the long turn runs on (its CLI compacts by itself) and compacts at its end'}`, async (t) => {
    setAgyQueryForTesting(fakeQuery({ stepMs: 1, slowStepMs: 25 }) as never);
    t.after(() => setAgyQueryForTesting(undefined));
    const { store, sessions, compactions, ends, say } = quietSetup(t, 60);
    const o = sessions.create({ kind: 'orchestrator', title: 'Dispatcher', permissionMode: 'default', options: () => ({ model: 'opus', ...(agy ? { env: { FF_AGY_BUNDLE: 'test' } } : {}) }), orchestratorRole: 'dispatcher' });
    // 25,000 tokens at its start (the fake's 20,000 and 5,000 for the message), then 10,000 more with each of 30 Read calls.
    say(o.info.id, '#steps 30');
    await until(() => ends.some((e) => e.text.startsWith(agy ? 'Echo: [FF Factory] Your last turn was stopped' : 'Did 30 steps.')) && compactions.length === 1 && !o.compactingNow, 'the turn, and the compaction', 8000);
    const lines = store.readTranscript(o.info.id);
    const results = lines.filter((e) => e.kind === 'tool_result').length;
    assert.match(compactions[0].auto!.reason, /^the context reached the hard limit of 100,000 tokens/);
    if (!agy) {
      assert.equal(results, 30, 'every call ran');
      assert.ok(!systemLines(store, o.info.id).some((l) => l.startsWith('FF Factory stopped this turn')));
      return;
    }
    // The 8th call brought it to 105,000: the turn stopped after it, not at its end (325,000 tokens).
    assert.equal(results, 8, `stopped at the first tool boundary past 100,000 (${results} calls ran)`);
    assert.ok(systemLines(store, o.info.id).includes('FF Factory stopped this turn at a tool boundary at 105,000 tokens, past the hard limit of 100,000 to compact the conversation; it goes on after the compaction (w9038).'));
    assert.match(compactions[0].auto!.reason, /\(105,000 tokens now/);
    const note = ends.at(-1)!.text;
    assert.match(note, /^Echo: \[FF Factory\] Your last turn was stopped at a tool boundary at 105,000 tokens, past the hard compaction limit of 100,000/);
    assert.match(note, /The turn was answering Lothsahn's message, which began:\n\n> #steps 30$/);
    assert.equal(o.info.contextTokens, 18_000 + 5_000, 'the note was answered after the compaction');
    const users = lines.flatMap((e) => (e.kind === 'user' ? [e] : []));
    assert.deepEqual(users.find((e) => e.text.startsWith('[FF Factory] Your last turn was stopped'))?.standsFor, [users.find((e) => e.text === '#steps 30')!.uuid], "its answer is the stopped message's");
    assert.equal(compactions.length, 1);
  });
}

test('w9038: midTurnNote quotes the stopped turn\'s message, clipped, and says whose it was', () => {
  assert.equal(midTurnNote(160_000, 150_000, { from: 'system', text: '' }), '[FF Factory] Your last turn was stopped at a tool boundary at 160,000 tokens, past the hard compaction limit of 150,000, and the conversation was compacted (w9038). Carry on with that turn\'s work from where it stopped; check what its tool calls already did before repeating any.');
  assert.match(midTurnNote(1, 1, { from: 'system', text: '[dispatch] a\nb' }), /answering an FF Factory notice, which began:\n\n> \[dispatch\] a\n> b$/);
  const long = midTurnNote(1, 1, { from: 'human', text: 'x'.repeat(MID_TURN_QUOTE_CHARS + 10), requestedBy: LOTHSAHN });
  assert.ok(long.endsWith(`> ${'x'.repeat(MID_TURN_QUOTE_CHARS)}…`) && long.includes("Lothsahn's message"));
});

test('w1538: below the soft threshold, quiet changes nothing', async (t) => {
  const { auto, compactions, make, say } = quietSetup(t, 0.2);
  const o = make();
  say(o.info.id, 'small talk');
  await until(() => o.info.status === 'idle', 'the turn');
  await sleep(500);
  assert.equal(o.info.contextTokens, 25_000);
  assert.equal(compactions.length, 0);
  assert.equal(auto.check(o.info.id), 'not due');
});

test('w1538: the quiet clock survives a portal restart: a new compactor reads the saved end of the last turn', async (t) => {
  const { sessions, cfg, compactions, make, say, stopFirst } = quietSetup(t, 60);
  const o = make();
  say(o.info.id, 'big #ctx 60000');
  await until(() => o.info.status === 'idle' && !!o.info.lastResultAt, 'the turn');
  const ended = Date.parse(o.info.lastResultAt!);
  const after = new AutoCompactor(sessions, cfg, { settleMs: 20 });
  stopFirst(() => after.stop());
  assert.match(after.check(o.info.id, ended + 30_000), /^not yet: .*\(30 s more\)/, 'it knows nothing of the turn but its saved end');
  assert.equal(compactions.length, 0);
  assert.match(after.check(o.info.id, ended + 60_000), /^compacting: the conversation was idle past .* soft limit of 50,000 tokens/);
});

test('w1538: a message that arrives while a quiet-wait compaction runs waits behind it and is answered after it', async (t) => {
  const { store, sessions, make, say } = quietSetup(t, 0.2);
  const o = make();
  const compact = sessions.compact;
  sessions.compact = (...args) => {
    const note = compact(...args);
    assert.equal(o.info.statusDetail, 'compacting the conversation');
    say(o.info.id, 'are you there?');
    return note;
  };
  say(o.info.id, 'big #ctx 60000');
  await until(() => o.info.lastResult === 'Echo: are you there?' && o.info.status === 'idle', 'the answer');
  const all = store.readTranscript(o.info.id).map((e) => ('text' in e ? e.text : ''));
  const done = all.findIndex((l) => l.startsWith('Compacted'));
  assert.ok(done >= 0 && done < all.indexOf('Echo: are you there?'), 'the compaction first, then the answer');
  assert.equal(o.info.turns, 2);
});

/**
 * w1749 (lothsahn: "Can you make sure compaction works even if I close the browser or the session is closed?"): on
 * 2026-10-22 the portal stopped lothsahn's orchestrator 35 s into an automatic compaction (a deploy's SIGTERM, 05:44) and
 * 79 s into the next (the nightly restart, 06:00); stop() failed each one ("the session was stopped") and nothing ran it
 * again until a later turn. No browser takes part in any of these tests: the compaction is the portal's alone.
 */
const queuedFor = (sessions: SessionManager, id: string) => sessions.queued().filter((q) => q.id === id);
const index = (store: Store, id: string, pred: (l: string) => boolean) => store.readTranscript(id).findIndex((e) => 'text' in e && pred(e.text));

test('w1749: due while the session is closed, the portal starts it and compacts it', async (t) => {
  const { store, compactions, make, say } = quietSetup(t, 0.3);
  const o = make();
  say(o.info.id, 'big #ctx 60000');
  await until(() => o.info.status === 'idle', 'the turn');
  // Due, waiting for quiet: owed from now on, so neither a stop nor a restart loses it.
  await until(() => o.info.compactOwed?.attempts === 0, 'owed');
  assert.equal(o.info.compactOwed!.reason, 'the context passed 50,000 tokens');
  // The person closes the session inside the quiet wait.
  o.stop();
  assert.equal(o.live, false);
  await until(() => compacted(store, o.info.id).length === 1, 'the compaction, its process started for it');
  assert.equal(compactions.length, 1);
  assert.equal(o.info.compactOwed, undefined, 'nothing owed once it is done');
  await until(() => o.info.status === 'idle', 'idle again');
  assert.equal(o.info.lastResult, 'Echo: big #ctx 60000');
});

test('w1749: closed partway through, the compaction is retried; the messages sent meanwhile wait and are answered after it', async (t) => {
  const { store, sessions, compactions, make, say } = setup(t);
  const o = make();
  const compact = sessions.compact.bind(sessions);
  let first = true;
  sessions.compact = (...args) => {
    const note = compact(...args);
    if (first) {
      first = false;
      // A worker's update arrives while it compacts, then the person closes the session, then a dispatch arrives.
      sessions.send(o.info.id, '[worker update] w1 is done', 'system');
      o.stop();
      sessions.send(o.info.id, '[dispatch] w2 is yours', 'system');
    }
    return note;
  };
  say(o.info.id, 'big #ctx 60000');
  await until(() => o.info.lastResult === 'Echo: [dispatch] w2 is yours' && o.info.status === 'idle', 'both answered', 8000);
  assert.equal(compactions.length, 2, 'the attempt the stop cut off, and the retry');
  const failed = index(store, o.info.id, (l) => l === 'The automatic compaction failed: the session was stopped.');
  const done = index(store, o.info.id, (l) => l.startsWith('Compacted: '));
  const update = index(store, o.info.id, (l) => l === 'Echo: [worker update] w1 is done');
  const dispatch = index(store, o.info.id, (l) => l === 'Echo: [dispatch] w2 is yours');
  assert.ok(failed >= 0 && failed < done, 'the stop failed the first attempt; the retry finished it');
  assert.ok(done < update && update < dispatch, 'both messages after the compaction, in the order they came');
  assert.ok(systemLines(store, o.info.id).some((l) => l.startsWith(`A message is waiting for this conversation's compaction (${COMPACT_HOLD})`)));
  assert.equal(o.info.compactOwed, undefined);
  assert.deepEqual(queuedFor(sessions, o.info.id), []);
});

test('w1749: a portal restart during the compaction: the next portal runs it again, then delivers what waited', async (t) => {
  const { dir, store, sessions, auto, cfg, make, say, stopFirst } = setup(t);
  const o = make();
  const compact = sessions.compact.bind(sessions);
  sessions.compact = (...args) => {
    const note = compact(...args);
    // A timer fires while it compacts; then the portal stops (index.ts stopServer: stopAll, flush).
    sessions.send(o.info.id, '[timer] check w3', 'system');
    sessions.stopAll();
    // This portal is gone: its pending checks (the retry the stop just timed) with it.
    auto.stop();
    store.flush();
    return note;
  };
  say(o.info.id, 'big #ctx 60000');
  await until(() => !!o.info.compactOwed?.lastError, 'the attempt cut off');
  assert.equal(o.info.compactOwed!.lastError, 'the session was stopped');
  store.flush();

  // The next portal: the session comes back stopped, its owed compaction and its waiting message with it.
  const again = new Store(dir);
  const restored = new SessionManager(cfg, again);
  const cutOff = restored.restore(() => () => ({ model: 'opus' }));
  assert.deepEqual(cutOff, [], 'a compaction is no turn of a person\'s to resume');
  assert.equal(restored.queued().length, 1, 'the timer waits in the saved send queue');
  const next = new AutoCompactor(restored, cfg, { settleMs: 20, retryDelaysMs: RETRIES });
  stopFirst(() => {
    next.stop();
    restored.stopAll();
  });
  const r = restored.get(o.info.id);
  assert.equal(r.info.compactOwed?.attempts, 1);
  assert.equal(next.boot(), 1);
  await until(() => r.info.lastResult === 'Echo: [timer] check w3' && r.info.status === 'idle', 'the timer answered', 8000);
  const done = index(again, o.info.id, (l) => l.startsWith('Compacted: '));
  assert.ok(done >= 0 && done < index(again, o.info.id, (l) => l === 'Echo: [timer] check w3'), 'compacted first');
  assert.equal(r.info.compactOwed, undefined);
  assert.deepEqual(restored.queued(), []);
  again.flush();
});

test('w1749: a portal killed mid-compaction (no clean stop): the next portal says so and compacts it', async (t) => {
  const { dir, cfg, stopFirst } = setup(t);
  const seed = new Store(dir);
  const base = { title: 'lothsahn', permissionMode: 'default' as const, createdAt: 'x', lastActivityAt: 'x', turns: 5, costUsd: 0, pendingPermissions: [], requestedBy: LOTHSAHN, orchestratorRole: 'personal' as const };
  seed.putSession({ ...base, id: 'o1', kind: 'orchestrator', sdkSessionId: 'fake-killed', contextTokens: 60_000, status: 'running', statusDetail: 'compacting the conversation', compactOwed: { trigger: 'tokens', reason: 'the context passed 50,000 tokens', since: new Date().toISOString(), attempts: 1, lastAttemptAt: new Date().toISOString() } });
  seed.flush();
  const again = new Store(dir);
  const restored = new SessionManager(cfg, again);
  assert.deepEqual(restored.restore(() => () => ({ model: 'opus' })), []);
  assert.match(again.readTranscript('o1').map((e) => ('text' in e ? e.text : '')).at(-1)!, /restarted while this conversation was being compacted; FF Factory compacts it again now/);
  const next = new AutoCompactor(restored, cfg, { settleMs: 20, retryDelaysMs: RETRIES });
  stopFirst(() => {
    next.stop();
    restored.stopAll();
  });
  // A message before the retry goes: it waits for it.
  restored.send('o1', 'are you there?', 'human', undefined, { requestedBy: LOTHSAHN });
  assert.equal(restored.queued().length, 1);
  next.boot();
  const r = restored.get('o1');
  await until(() => r.info.lastResult === 'Echo: are you there?' && r.info.status === 'idle', 'the answer', 8000);
  assert.ok(index(again, 'o1', (l) => l.startsWith('Compacted: ')) < index(again, 'o1', (l) => l === 'Echo: are you there?'));
  assert.equal(r.info.compactOwed, undefined);
  again.flush();
});

test('w6191: a stopped compactor arms no retry when the sessions stop after it, so it restarts none of them', async (t) => {
  const { sessions, auto, make, say } = setup(t);
  const o = make();
  const compact = sessions.compact.bind(sessions);
  sessions.compact = (...args) => {
    const note = compact(...args);
    // The order teardowns took: the compactor first, then the sessions, which fails the compaction it started.
    auto.stop();
    sessions.stopAll();
    return note;
  };
  say(o.info.id, 'big #ctx 60000');
  await until(() => o.info.compactOwed?.lastError === 'the session was stopped', 'the attempt cut off');
  await sleep(RETRIES[0] * 5);
  assert.equal(o.info.status, 'stopped', 'no retry started it again');
  assert.equal(o.info.compactOwed?.attempts, 1);
});

test('w7018: every automatic focus asks the summary for the full tool names, and never makes a focus too long', () => {
  for (const [f, worker] of [[PERSONAL_FOCUS, false], [DISPATCHER_FOCUS, false]] as const) {
    assert.doesNotMatch(f, /(?<!mcp__sandboxes__)\blist_work\b/, 'a focus names list_work by its callable name');
    const out = withToolNames(f, worker);
    assert.match(out, /mcp__sandboxes__list_work, never a bare list_work/);
    assert.match(out, /built-in tools \(Read, Grep, Glob, Bash, Edit, Write, ToolSearch\) take no prefix/);
    assert.ok(out.length <= COMPACT_FOCUS_CHARS, `${out.length} characters`);
  }
  assert.match(withToolNames('keep w1', true), /mcp__machine__read_work, never a bare read_work/);
  assert.equal(withToolNames(withToolNames('keep w1', false), false), withToolNames('keep w1', false), 'added once');
  const long = 'x'.repeat(COMPACT_FOCUS_CHARS - 10);
  assert.equal(withToolNames(long, false), long, 'a focus near the limit goes as it is');
});

test('firedReason: names the hard limit while active, the soft limit when idle, with the token count', () => {
  const s = { atTokens: 80_000, atTurnUsd: 1, idleSeconds: 120, hardAtTokens: 150_000 };
  const due = compactionDue(info({ contextTokens: 155_000 }), s)!;
  assert.match(due.reason, /passed 80,000/);
  const hard = firedReason(due, 155_000, s);
  assert.match(hard, /hard limit of 150,000 tokens \(155,000 tokens now/);
  assert.match(hard, /soft limit of 80,000 was passed too/);
  const soft = firedReason(due, 95_000, s);
  assert.match(soft, /idle past 120 s.*soft limit of 80,000 tokens \(95,000 tokens now.*hard limit is 150,000/);
  assert.doesNotMatch(soft, /reached the hard/);
  assert.equal(firedReason({ trigger: 'cost', reason: 'x' }, 155_000, s), 'x');
  assert.equal(firedReason(due, 155_000, { ...s, idleSeconds: 0 }), due.reason, 'no quiet wait: unchanged');
});

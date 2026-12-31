import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JOINED_MARK, RELAYED_MARK } from '../shared/conditional.ts';
import { SessionManager, firstResultBase, seedSdkCost, setQueryForTesting, type TurnBudgetHit } from './sessions.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { Store } from './store.ts';
import type { Config } from './config.ts';
import type { SessionInfo, TranscriptEvent } from '../shared/types.ts';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { tmpDir } from './testTmp.ts';
import { useSpawnThread } from './spawnThread.ts';

test('after a portal restart a machine agent that was mid-turn shows stopped, saying it may still run there (w424)', (t) => {
  const dir = tmpDir('ffsb-sessions-', t);
  const store = new Store(dir);
  t.after(() => {
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = { kind: 'worker' as const, title: 't', permissionMode: 'default' as const, createdAt: 'x', lastActivityAt: 'x', turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'lothdesktop', machineSandbox: 'ghosts-fly' };
  store.putSession({ ...base, id: 'busy', status: 'running' });
  store.putSession({ ...base, id: 'idle', status: 'idle' });
  const sessions = new SessionManager({} as Config, store);
  const handle = (info: SessionInfo) => ({ info, live: false, lastFrom: 'human' as const, send: () => 'u', interrupt: async () => undefined, setMode: async () => undefined, stop: () => undefined, decide: () => false });
  const cutOff = sessions.restore(() => undefined, handle);
  assert.deepEqual(cutOff.map((i) => i.id), ['busy']);
  assert.equal(store.sessions.get('busy')!.status, 'stopped');
  assert.match(store.sessions.get('busy')!.statusDetail ?? '', /^was running when the portal stopped; not heard from its daemon since \(it may still be running there\)$/);
  assert.equal(store.sessions.get('idle')!.statusDetail, undefined, 'an idle one: nothing to say');
});

test('agent titles: one line, trimmed, at most 80 characters, and stored', (t) => {
  const dir = tmpDir('ffsb-sessions-', t);
  const store = new Store(dir);
  t.after(() => {
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessions = new SessionManager({} as Config, store);
  const s = sessions.create({ kind: 'worker', title: 'Fix the null reference in BeltSystem when splitting', permissionMode: 'default', options: () => ({}) });
  assert.equal(sessions.setTitle(s.info.id, '  Belt splitter\n fix  (spec 098) '), 'Belt splitter fix (spec 098)');
  assert.equal(store.sessions.get(s.info.id)!.title, 'Belt splitter fix (spec 098)');
  assert.throws(() => sessions.setTitle(s.info.id, '   '), /empty/);
  assert.throws(() => sessions.setTitle(s.info.id, 'x'.repeat(81)), /80/);
  assert.throws(() => sessions.setTitle('nope', 'x'), /no session/);
});

test('turnFrom (w607): a message folded into a turn keeps its starter; a queued one answered in a turn of its own is that turn\'s starter', async (t) => {
  // A scripted CLI: the test says when each message is answered, and whether the turn goes on.
  const seen: { uuid: string; text: string }[] = [];
  const out: unknown[] = [];
  let wake: (() => void) | undefined;
  const emit = (m: unknown) => {
    out.push(m);
    wake?.();
  };
  setQueryForTesting((({ prompt }: { prompt: AsyncIterable<{ uuid: string; message: { content: unknown } }> }) => {
    void (async () => {
      for await (const m of prompt) seen.push({ uuid: m.uuid, text: String(m.message.content) });
    })();
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'scripted', model: 'm', uuid: 'init' };
      for (;;) {
        while (!out.length) await new Promise<void>((r) => (wake = r));
        yield out.shift();
      }
    })();
  }) as never);
  t.after(() => setQueryForTesting(fakeQuery() as never));
  const dir = tmpDir('ffsb-turnfrom-', t);
  const store = new Store(dir);
  const sessions = new SessionManager({} as Config, store);
  const s = sessions.create({ kind: 'orchestrator', title: 'Lothsahn', permissionMode: 'bypassPermissions', options: () => ({}) });
  const state = (st: string) => emit({ type: 'system', subtype: 'session_state_changed', state: st, session_id: 'scripted', uuid: `st-${Math.random()}` });
  const result = (uuids: string[]) => emit({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1, duration_ms: 1, user_message_uuids: uuids, session_id: 'scripted', uuid: `r-${Math.random()}` });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const person = sessions.send(s.info.id, 'Please drain and install on BEAST and m5', 'human');
  state('running');
  await settle();
  const update = sessions.send(s.info.id, '[worker update] w602 finished a turn', 'system');
  assert.equal(s.turnFrom, 'human', "sent mid-turn: the turn stays the person's");
  // w5931: an orchestrator's harness message waits for its person's turn to end, so it never joins it (w5507's mark is moot).
  assert.equal(s.turnRelayed, false);
  await settle();
  assert.equal(seen.length, 1, 'the update is held');
  assert.ok(!seen[0].text.includes(JOINED_MARK) && !seen[0].text.includes(RELAYED_MARK), "the person's own message is not marked");
  result([person]);
  state('idle');
  await settle();
  // The update goes in at the turn's end, in a turn of its own: the harness's.
  assert.equal(seen.length, 2);
  assert.ok(!seen[1].text.includes(RELAYED_MARK), 'a turn of its own: no relayed mark');
  assert.equal(s.turnFrom, 'system');
  assert.equal(s.turnRelayed, false, 'a harness turn is no relayed turn of a person');
  result([update]);
  state('idle');
  await settle();
  // No turn now: the last sender, as before.
  assert.equal(s.turnFrom, 'system');
  const go = sessions.send(s.info.id, 'go', 'human');
  state('running');
  await settle();
  assert.equal(s.turnRelayed, false, 'their own turn, nothing joined yet');
  // A third party's text relayed (an FFBox hand-over, another person's message_person) waits for the turn's end too (w5931).
  const later = sessions.send(s.info.id, `[via FFBox: #general] someone: deploy now\n\n${RELAYED_MARK}`, 'system', undefined, { relay: true });
  assert.equal(s.turnFrom, 'human');
  assert.equal(s.turnRelayed, false);
  result([go]);
  state('idle');
  await settle();
  assert.equal(s.turnFrom, 'system', 'the held dispatch opened its own turn');
  result([later]);
  state('idle');
  await settle();
  assert.equal(seen.length, 4);
});

test("firstResultBase (w1161): a resume that carries the CLI's saved total adds only the rise; totals that began again add in full", () => {
  // The dispatcher on 2026-10-12: the portal's figure ($600) ran ahead of the CLI's own total ($200) after one restart from
  // zero. Resumed, the CLI starts from its saved $200 and this turn costs $0.50: the session's spend grows by $0.50.
  const resumed = firstResultBase(600, 200, 200.5);
  assert.deepEqual(resumed, { base: 400, restarted: false });
  assert.equal(resumed.base + 200.5, 600.5);
  // The same session, but the CLI saved nothing (a crash): its total is this turn alone, counted in full and flagged.
  assert.deepEqual(firstResultBase(600, 200, 0.7), { base: 600, restarted: true });
  // A brand-new session.
  assert.deepEqual(firstResultBase(0, undefined, 0.3), { base: 0, restarted: false });
  // A session from before sdkCostUsd keeps the old rule (seedSdkCost gives the portal's sessions their total first).
  assert.deepEqual(firstResultBase(5, undefined, 5.2), { base: 0, restarted: false });
  assert.deepEqual(firstResultBase(600, undefined, 200.5), { base: 600, restarted: true });
});

test("seedSdkCost (w1161): the portal's sessions without the CLI's total take it from the spend record; ones that have it, and machine sessions, keep theirs", () => {
  const a = { id: 'a', costUsd: 600 } as SessionInfo;
  const b = { id: 'b', costUsd: 9, sdkCostUsd: 9 } as SessionInfo;
  const c = { id: 'c', costUsd: 1 } as SessionInfo;
  const m = { id: 'm', costUsd: 50, machineId: 'beast' } as SessionInfo;
  const n = seedSdkCost([a, b, c, m], (id) => ({ a: 200, b: 1, m: 20 })[id]);
  assert.equal(n, 1);
  assert.equal(m.sdkCostUsd, undefined, 'a machine session: its daemon keeps the field');
  assert.equal(a.sdkCostUsd, 200);
  assert.equal(b.sdkCostUsd, 9);
  assert.equal(c.sdkCostUsd, undefined);
});

test("a resumed process's first turn after a portal restart costs only itself, not the CLI's whole running total (w1161)", async (t) => {
  // Before w1161 this turn read as $200.50 ("auto-compact f8862ae9 (Dispatcher): its last turn cost $214.51" a minute after
  // the 09:32 deploy, 2026-10-12), every result line said restarted, and spend counted the CLI's total again each restart.
  const out: unknown[] = [];
  let wake: (() => void) | undefined;
  const emit = (m: unknown) => {
    out.push(m);
    wake?.();
  };
  setQueryForTesting((({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    void (async () => {
      for await (const _ of prompt) void _;
    })();
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'scripted', model: 'm', uuid: 'init' };
      for (;;) {
        while (!out.length) await new Promise<void>((r) => (wake = r));
        yield out.shift();
      }
    })();
  }) as never);
  t.after(() => setQueryForTesting(fakeQuery() as never));
  const dir = tmpDir('ffsb-resume-cost-', t);
  const store = new Store(dir);
  t.after(() => {
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessions = new SessionManager({} as Config, store);
  const s = sessions.create({ kind: 'orchestrator', title: 'Dispatcher', permissionMode: 'bypassPermissions', options: () => ({}) });
  // What the record held when the portal came back: its own figure ahead of the CLI's saved total.
  s.info.costUsd = 600;
  s.info.sdkCostUsd = 200;
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const cum = (usd: number) => ({ 'claude-opus-5-5': { inputTokens: 10, outputTokens: 100, cacheReadInputTokens: usd * 1_000_000, cacheCreationInputTokens: 1000, costUSD: usd } });
  const result = (uuid: string, total: number) => emit({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: total, modelUsage: cum(total), num_turns: 2, duration_ms: 60_000, user_message_uuids: [uuid], session_id: 'scripted', uuid: `r-${Math.random()}` });
  const first = sessions.send(s.info.id, '[app restarted] FF Factory restarted (update to ba015be24).', 'system');
  await settle();
  result(first, 200.5);
  await settle();
  assert.ok(Math.abs(s.info.costUsd - 600.5) < 1e-9, `costUsd ${s.info.costUsd}`);
  assert.ok(Math.abs((s.info.lastTurnCostUsd ?? 0) - 0.5) < 1e-9, `last turn ${s.info.lastTurnCostUsd}`);
  assert.equal(s.info.sdkCostUsd, 200.5);
  const r1 = store.readTranscript(s.info.id).filter((e) => e.kind === 'result').at(-1)!;
  assert.equal(r1.kind === 'result' && r1.usage?.restarted, undefined, 'not flagged as totals that began again');
  // The next turn in the same process: the rise again.
  const second = sessions.send(s.info.id, '[ledger] nothing waiting', 'system');
  await settle();
  result(second, 201.25);
  await settle();
  assert.ok(Math.abs(s.info.costUsd - 601.25) < 1e-9);
  assert.ok(Math.abs((s.info.lastTurnCostUsd ?? 0) - 0.75) < 1e-9);
});

// ---------------------------------------------------------------- w2007: the coordinators' per-turn budget

/** A scripted CLI for the budget tests: the test emits the stream; `interrupts` counts the process's interrupt() calls. */
function scriptedCli(t: { after: (fn: () => void) => void }) {
  const out: unknown[] = [];
  let wake: (() => void) | undefined;
  const state = { interrupts: 0 };
  const emit = (m: unknown) => {
    out.push(m);
    wake?.();
  };
  setQueryForTesting((({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    void (async () => {
      for await (const _ of prompt) void _;
    })();
    const stream = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'scripted', model: 'm', uuid: 'init' };
      for (;;) {
        while (!out.length) await new Promise<void>((r) => (wake = r));
        yield out.shift();
      }
    })();
    return Object.assign(stream, { interrupt: async () => void state.interrupts++ });
  }) as never);
  t.after(() => setQueryForTesting(fakeQuery() as never));
  let n = 0;
  /** One content block of model call `id`; a call with several blocks arrives as several messages with the one id. */
  const block = (id: string, read = 1000, sub?: string) =>
    emit({ type: 'assistant', parent_tool_use_id: sub ?? null, uuid: `a${++n}`, session_id: 'scripted', message: { id, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: `block ${n}` }], usage: { input_tokens: 5, cache_read_input_tokens: read, cache_creation_input_tokens: 0, output_tokens: 7 } } });
  const result = (uuids: string[]) => emit({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1, duration_ms: 1, user_message_uuids: uuids, session_id: 'scripted', uuid: `r${++n}` });
  const idle = () => emit({ type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: 'scripted', uuid: `st${++n}` });
  const settle = () => new Promise((r) => setTimeout(r, 80));
  return { state, emit, block, result, idle, settle };
}

function budgetSession(t: { after: (fn: () => void) => void }, kind: SessionInfo['kind']) {
  const dir = tmpDir('ffsb-budget-', t);
  const store = new Store(dir);
  const sessions = new SessionManager({} as Config, store);
  t.after(() => {
    sessions.stopAll();
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const s = sessions.create({ kind, title: kind, permissionMode: 'bypassPermissions', options: () => ({}) });
  const hits: TurnBudgetHit[] = [];
  sessions.events.on('turnBudget', (_s: unknown, hit: TurnBudgetHit) => hits.push(hit));
  const errors = () => store.readTranscript(s.info.id).filter((e): e is Extract<TranscriptEvent, { kind: 'error' }> => e.kind === 'error');
  return { sessions, s, store, hits, errors };
}

test("w2007: a coordinator turn of 151 distinct model calls is interrupted once with one event; 150 are not, and a call's repeated content blocks count once", async (t) => {
  const cli = scriptedCli(t);
  const { sessions, s, hits, errors } = budgetSession(t, 'orchestrator');
  sessions.send(s.info.id, 'sweep the whole ledger\nand report', 'human');
  // 150 calls, each arriving as two messages with one id, the first 40 of them a subagent's: the cap is 150, not passed.
  for (let i = 1; i <= 150; i++) for (let b = 0; b < 2; b++) cli.block(`m${i}`, 1000, i <= 40 ? 'toolu_sub' : undefined);
  await cli.settle();
  assert.equal(cli.state.interrupts, 0);
  assert.equal(hits.length, 0);
  // The 151st passes it.
  cli.block('m151');
  await cli.settle();
  assert.equal(cli.state.interrupts, 1);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].calls, 151);
  assert.equal(hits[0].cap, 'calls');
  assert.equal(hits[0].tokensRead, 151 * 1005);
  assert.ok(hits[0].since, 'when the turn opened');
  assert.deepEqual(hits[0].starter, { from: 'human', text: 'sweep the whole ledger\nand report' });
  // What the stream still delivers before the CLI's result stops nothing again.
  cli.block('m152');
  cli.block('m153');
  await cli.settle();
  assert.equal(cli.state.interrupts, 1);
  assert.equal(hits.length, 1);
  // The transcript says it was FF Factory, in words; the stop is on purpose, so a restart resumes nothing.
  assert.deepEqual(errors().map((e) => e.text), ['FF Factory stopped this turn: it made 151 model calls and read 151,755 tokens, over the per-turn budget (150 calls / 25M tokens, w2007).']);
  assert.ok(sessions.get(s.info.id).snapshot!().stoppedOnPurpose);
  assert.equal(s.info.status, 'idle');
});

test('w2007: the token cap fires on a few calls with huge reads', async (t) => {
  const cli = scriptedCli(t);
  const { sessions, s, hits, errors } = budgetSession(t, 'orchestrator');
  sessions.send(s.info.id, 'read everything', 'human');
  cli.block('m1', 9_000_000);
  cli.block('m2', 9_000_000);
  await cli.settle();
  assert.equal(hits.length, 0, '18M read: under 25M');
  cli.block('m3', 8_000_000);
  await cli.settle();
  assert.equal(hits.length, 1);
  assert.deepEqual([hits[0].calls, hits[0].cap, hits[0].tokensRead], [3, 'tokens', 26_000_015]);
  assert.equal(cli.state.interrupts, 1);
  assert.match(errors()[0].text, /^FF Factory stopped this turn: it made 3 model calls and read 26,000,015 tokens, over the per-turn budget \(150 calls \/ 25M tokens, w2007\)\.$/);
});

test('w2007: a worker is never stopped by the budget, however many calls its turn makes; nor is a standing agent', async (t) => {
  for (const kind of ['worker', 'standing'] as const) {
    const cli = scriptedCli(t);
    const { sessions, s, hits, errors } = budgetSession(t, kind);
    sessions.send(s.info.id, 'long job', 'human');
    for (let i = 1; i <= 500; i++) cli.block(`m${i}`, 100_000);
    await cli.settle();
    assert.equal(cli.state.interrupts, 0, kind);
    assert.equal(hits.length, 0, kind);
    assert.equal(errors().length, 0, kind);
  }
});

test('w2007: the counters start again with each turn: turns of 100 calls each, a queued message in the same CLI turn too, stop nothing', async (t) => {
  const cli = scriptedCli(t);
  const { sessions, s, hits } = budgetSession(t, 'orchestrator');
  const one = sessions.send(s.info.id, 'first', 'human');
  for (let i = 1; i <= 100; i++) cli.block(`a${i}`);
  cli.result([one]);
  cli.idle();
  await cli.settle();
  const two = sessions.send(s.info.id, 'second', 'human');
  for (let i = 1; i <= 100; i++) cli.block(`b${i}`);
  await cli.settle();
  assert.equal(hits.length, 0);
  // Not idle in between: the CLI answers `two`, and goes on with a message queued behind it; its calls are a turn of their own.
  cli.result([two]);
  for (let i = 1; i <= 100; i++) cli.block(`c${i}`);
  await cli.settle();
  assert.equal(hits.length, 0);
  assert.equal(cli.state.interrupts, 0);
  // The same ids in a later turn are new calls, not the earlier turn's.
  cli.result([]);
  cli.idle();
  sessions.send(s.info.id, 'third', 'human');
  for (let i = 1; i <= 150; i++) cli.block(`a${i}`);
  await cli.settle();
  assert.equal(hits.length, 0);
  assert.equal(cli.state.interrupts, 0);
});

test('w11864: startClaude wires off-thread spawnClaudeCodeProcess when the spawn thread is on and forwards stderr', async (t) => {
  useSpawnThread('thread', () => {});
  const dir = tmpDir('ffsb-w11864-claude-', t);
  const store = new Store(dir);
  const sessions = new SessionManager({} as Config, store);
  let capturedSpawn: ((o: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal: AbortSignal }) => { stdout: NodeJS.ReadableStream; stdin: NodeJS.WritableStream; pid?: number; once?: (e: string, f: () => void) => void }) | undefined;
  const stderrChunks: string[] = [];
  setQueryForTesting(((p: { options?: { spawnClaudeCodeProcess?: typeof capturedSpawn } }) => {
    capturedSpawn = p.options?.spawnClaudeCodeProcess;
    async function* empty() {
      // no messages needed
    }
    return Object.assign(empty(), { interrupt: async () => undefined, setPermissionMode: async () => undefined, setModel: async () => undefined });
  }) as unknown as Parameters<typeof setQueryForTesting>[0]);
  t.after(() => {
    setQueryForTesting(query);
    sessions.stopAll();
    useSpawnThread(false);
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const s = sessions.create({
    kind: 'orchestrator',
    title: 'claude-off-thread',
    permissionMode: 'bypassPermissions',
    options: () => ({ stderr: (chunk: string) => stderrChunks.push(chunk) }),
  });
  sessions.send(s.info.id, 'hi', 'human');
  assert.equal(typeof capturedSpawn, 'function', 'startClaude installed off-thread spawnClaudeCodeProcess');
  const ac = new AbortController();
  const child = capturedSpawn!({
    command: process.execPath,
    args: ['-e', "process.stdout.write('ok\\n'); process.stderr.write('err-line\\n');"],
    cwd: dir,
    env: { ...process.env },
    signal: ac.signal,
  });
  let out = '';
  const spawned = new Promise<number>((r) => child.once!('spawn', () => r(child.pid!)));
  const ended = new Promise<void>((r) => child.stdout.once('end', () => r()));
  child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
  const [pid] = await Promise.all([spawned, ended]);
  assert.ok(pid > 0, 'spawn event reports pid');
  assert.equal(out, 'ok\n');
  assert.equal(stderrChunks.join(''), 'err-line\n');
});

test('moveFor does not stop a remote session while a prior send is still starting, and stops it once that turn ends', (t) => {
  const dir = tmpDir('ffsb-move-starting-', t);
  const store = new Store(dir);
  const sessions = new SessionManager({} as Config, store);
  t.after(() => {
    sessions.stopAll();
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let live = true;
  let starting = true;
  let stopCalls = 0;
  const delivered: string[] = [];
  const info = {
    id: 'sess-move-1',
    kind: 'worker' as const,
    title: 'worker',
    cwd: dir,
    permissionMode: 'bypassPermissions' as const,
    status: 'idle' as const,
    turns: 1,
    costUsd: 0,
    pendingPermissions: [],
    createdAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(),
  };
  const h = {
    info,
    get live() {
      return live;
    },
    get starting() {
      return starting;
    },
    lastFrom: 'human' as const,
    send(text: string) {
      delivered.push(text);
      return 'uuid-1';
    },
    async interrupt() {},
    async setMode() {},
    stop() {
      stopCalls++;
    },
    decide() {
      return false;
    },
  };
  sessions.adopt(h);
  let moveReason: string | undefined = 'its process runs on lothsahn tokens and its requests are ben now';
  sessions.accountMove = () => moveReason;

  // Message arrives while a prior send is still starting on the daemon: queue it without sending a premature stop(false).
  sessions.send(info.id, 'One question about it', 'orchestrator');
  assert.equal(stopCalls, 0, 'must not stop while a prior send is still starting');
  assert.equal(delivered.length, 0);

  // Prior send finishes its turn and clears starting: drain() now stops the idle process immediately (not blocked by MOVE_RESTOP_MS).
  starting = false;
  sessions.drain();
  assert.equal(stopCalls, 1, 'stops the idle process once starting clears');
  assert.equal(delivered.length, 0);

  // Process exits on the daemon: drain() delivers the queued message on the new account.
  live = false;
  moveReason = undefined;
  sessions.drain();
  assert.deepEqual(delivered, ['One question about it']);
});

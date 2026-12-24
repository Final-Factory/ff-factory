// w5931 (lothsahn, 2026-11-26: "my next message to you took over a minute to respond. Why this long delay?" and "You never
// replied earlier to that question"): after the 05:35Z portal deploy his orchestrator launched behind the dispatcher's, and the
// harness messages that came in while it launched ([follow-ups to file], [dispatch], [ops worker]) went into his turn, whose only
// text answered a [dispatch]: his four questions were answered in its thinking alone. Now a launch a person's message waits on
// goes first, and beside one of the harness's; a harness message to an orchestrator waits for its person's turn to end; and a
// person's message to a process still launching goes ahead of the harness messages waiting in its input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { AgentSession, launchTurn, launchesSettled, setQueryForTesting, setUnreadWaitForTesting } from './sessions.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { Store } from './store.ts';
import type { SessionInfo } from '../shared/types.ts';

const tick = () => new Promise((r) => setTimeout(r, 30));

/** A fake Claude Code whose messages the test sends (out), and which records what it read (got). */
function scene(t: { after: (f: () => void) => void }, kind: SessionInfo['kind'] = 'orchestrator') {
  const launches: { options: Options; got: string[]; out: (m: unknown) => void }[] = [];
  setQueryForTesting((({ prompt, options }: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: Options }) => {
    const waiting: unknown[] = [];
    let wake: (() => void) | undefined;
    const l = {
      options,
      got: [] as string[],
      out: (m: unknown) => {
        waiting.push(m);
        wake?.();
      },
    };
    launches.push(l);
    void (async () => {
      for await (const m of prompt) l.got.push(typeof m.message.content === 'string' ? m.message.content : JSON.stringify(m.message.content));
    })();
    const g = (async function* () {
      const aborted = new Promise<void>((r) => options.abortController!.signal.addEventListener('abort', () => r()));
      for (;;) {
        while (waiting.length) {
          const m = waiting.shift();
          if (m instanceof Error) throw m;
          if (m === 'end') return;
          yield m as SDKMessage;
        }
        const more = new Promise<void>((r) => (wake = r));
        if ((await Promise.race([more.then(() => 'more'), aborted.then(() => 'gone')])) === 'gone') return;
      }
    })();
    return Object.assign(g, { interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, getContextUsage: async () => undefined });
  }) as never);
  t.after(() => setQueryForTesting(fakeQuery() as never));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-person-first-'));
  const store = new Store(dir);
  t.after(() => {
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const session = (id: string) => {
    const info: SessionInfo = { id, kind, title: 't', status: 'idle', permissionMode: 'bypassPermissions', createdAt: 'x', lastActivityAt: 'x', turns: 0, costUsd: 0, pendingPermissions: [], sdkSessionId: `conv-${id}` };
    store.putSession(info);
    return new AgentSession(info, store, () => ({ model: 'claude-opus-5-5', env: { ...process.env, CLAUDE_CONFIG_DIR: dir } }), new EventEmitter());
  };
  const idle = { type: 'system', subtype: 'session_state_changed', state: 'idle' };
  const words = (got: string[], of: string[]) => got.map((g) => of.find((w) => g.includes(w)) ?? '?');
  return { launches, session, store, idle, words };
}

test("w5931: harness messages sent during a person's turn reach the orchestrator only after it ends, so that turn answers the person", async (t) => {
  const { launches, session, store, idle, words } = scene(t);
  const s = session('sess-held');
  const all = ['biscuit', 'w5911', 'BEAST', 'w5919'];
  s.send('Is biscuit still open for work?', 'human');
  s.send('[follow-ups to file] w5911', 'system');
  s.send('Is BEAST open for work?', 'human');
  s.send('[dispatch] w5919', 'system');
  await launchesSettled();
  await tick();
  assert.equal(launches.length, 1);
  assert.deepEqual(words(launches[0].got, all), ['biscuit', 'BEAST'], "the person's turn holds only their messages");
  assert.equal(s.turnRelayed, false, 'no harness message joined it, so it is no relayed turn');
  assert.deepEqual(
    s.snapshot().unanswered.map((u) => u.from),
    ['human', 'human', 'system', 'system'],
    'a restart now resumes the held messages too',
  );
  assert.equal(store.readTranscript('sess-held').filter((e) => e.kind === 'user').length, 2, 'the chat shows a held message when it is delivered');
  launches[0].out(idle);
  await tick();
  assert.deepEqual(words(launches[0].got, all), ['biscuit', 'BEAST', 'w5911', 'w5919'], 'the held ones go at its end, in order');
  assert.equal(s.snapshot().turnOpen, true, 'and open a turn of their own');
  assert.equal(s.snapshot().lastFrom, 'system');
  s.stop();
});

test("w5931: what comes of the turn's person joins their turn: a relay about them (w831) and their own reaction; a notice about them or a relay about another waits", async (t) => {
  const { launches, session, store, idle, words } = scene(t);
  const s = session('sess-theirs');
  const loth = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const cara = { userId: 'cara', displayName: 'Cara' };
  const all = ['FFBox turn', 'own words', 'reacted', 'w5888', 'from Cara']; // the relayed mark names "own words"
  s.send('[via FFBox] his own words', 'human', undefined, [], loth);
  s.send('[from FFBox via Discord] the whole FFBox turn', 'system', undefined, [], loth, [], true);
  s.send('Lothsahn reacted 🎉', 'system', undefined, [], loth, [], false, true);
  // 2026-11-26 05:38Z: a [dispatch] about him joined his turn, and the turn's only text answered it, not him.
  s.send('[dispatch] w5888 started', 'system', undefined, [], loth);
  s.send('[from Cara, via message_person] close his requests', 'system', undefined, [], cara, [], true);
  await launchesSettled();
  await tick();
  assert.deepEqual(words(launches[0].got, all), ['own words', 'FFBox turn', 'reacted']);
  assert.equal(s.turnRelayed, true, 'the relay about him marks his turn relayed (w5507)');
  assert.ok(store.readTranscript('sess-theirs').some((e) => e.kind === 'user' && e.text.includes('reacted')), 'the reaction is in the chat at once, so a second click changes nothing');
  launches[0].out(idle);
  await tick();
  assert.deepEqual(words(launches[0].got, all), ['own words', 'FFBox turn', 'reacted', 'w5888', 'from Cara']);
  s.stop();
});

test("w5931: a person's message to an orchestrator still launching goes ahead of the harness messages waiting in its input", async (t) => {
  const { launches, session, store, idle, words } = scene(t);
  const s = session('sess-ahead');
  const all = ['w5911', 'w5919', 'delay'];
  s.send('[follow-ups to file] w5911', 'system');
  s.send('[dispatch] w5919', 'system');
  s.send('Why this long delay?', 'human');
  await launchesSettled();
  await tick();
  assert.deepEqual(words(launches[0].got, all), ['delay'], "the person's message opens the first turn");
  assert.equal(s.turnRelayed, false);
  launches[0].out(idle);
  await tick();
  assert.deepEqual(words(launches[0].got, all), ['delay', 'w5911', 'w5919']);
  const users = store.readTranscript('sess-ahead').filter((e) => e.kind === 'user');
  assert.equal(users.length, 3, 'each message shows once in the chat, as sent');
  s.stop();
});

test('w5931: a stop on purpose drops held messages; a worker\'s harness messages join its turn as before', async (t) => {
  const { launches, session } = scene(t);
  const s = session('sess-stop');
  s.send('question', 'human');
  s.send('[dispatch] w1', 'system');
  assert.equal(s.snapshot().unanswered.length, 2);
  s.stop();
  assert.equal(s.snapshot().unanswered.length, 0);
  await launchesSettled();

  const w = scene(t, 'worker').session('sess-worker');
  w.send('brief', 'human');
  w.send('[worker update] x', 'system');
  await launchesSettled();
  await tick();
  assert.equal(launches.length, 0, 'the first scene launched nothing once stopped');
  w.stop();
});

test("w5931: a launch a person's message waits on goes first, beside a running launch of the harness's own", async () => {
  const order: string[] = [];
  const gate = (name: string) => {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    return { open, run: async () => (order.push(`${name} start`), await p, order.push(`${name} end`)) };
  };
  const dispatcher = gate('dispatcher');
  const worker = gate('worker');
  const person = gate('person');
  let urgentLater = false;
  const later = gate('later');
  const a = launchTurn(dispatcher.run);
  const b = launchTurn(worker.run);
  const c = launchTurn(person.run, () => true);
  const d = launchTurn(later.run, () => urgentLater);
  await tick();
  assert.deepEqual(order, ['person start', 'dispatcher start'], "a person's launch does not wait behind the harness's");
  urgentLater = true;
  person.open();
  await tick();
  assert.deepEqual(order.slice(2), ['person end', 'later start'], 'a launch a person wrote to while it waited moves up');
  later.open();
  dispatcher.open();
  await tick();
  assert.ok(order.indexOf('worker start') > order.indexOf('dispatcher end'), "the harness's own launches still go one at a time");
  worker.open();
  await Promise.all([a, b, c, d]);
  await launchesSettled();
});

// w11193: lothsahn's click on Ben's w11104 card reached his orchestrator 157 ms before the turn before it ended. Its result
// did not list the click, Claude Code's idle (sent before it had read the click) made FF Factory forget it, and three held
// harness messages opened "the next turn": the click's own turn read as the harness's, and his answer counted for nothing.
const result = (uuids: string[]) => ({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1, duration_ms: 1, user_message_uuids: uuids, session_id: 'x', uuid: `r-${Math.random()}` });
const running = { type: 'system', subtype: 'session_state_changed', state: 'running' };

test("w11193: a person's message sent as the turn before it ends keeps its own turn over that turn's idle; the held harness messages wait for its end", async (t) => {
  const { launches, session, idle, words } = scene(t);
  const s = session('sess-race');
  const all = ['first', 'held', 'click', 'late'];
  const first = s.send('first question', 'human');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  s.send('[ledger] held', 'system');
  const click = s.send('click: Yes, raise them', 'human');
  launches[0].out(result([first]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.turnFrom, 'human', "the click's turn is its person's");
  assert.equal(s.turnId, click);
  assert.equal(s.turnRelayed, false);
  assert.equal(s.snapshot().turnOpen, true, 'its turn is open');
  assert.deepEqual(words(launches[0].got, all), ['first', 'click'], 'nothing of the harness goes in before it is answered');
  launches[0].out(running);
  s.send('[dispatch] late', 'system');
  await tick();
  assert.deepEqual(words(launches[0].got, all), ['first', 'click']);
  launches[0].out(result([click]));
  launches[0].out(idle);
  await tick();
  assert.deepEqual(words(launches[0].got, all), ['first', 'click', 'held', 'late']);
  assert.equal(s.turnFrom, 'system', "the held ones open a turn of the harness's: never the person's");
  s.stop();
});

test("w11193: a click queued behind a harness turn has its own turn, on an agent that says idle after each message (agy) too; the harness's turn never becomes the person's", async (t) => {
  const { launches, session, idle } = scene(t);
  const s = session('sess-queued');
  const a = s.send('[dispatch] a', 'system');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  const b = s.send('[dispatch] b', 'system');
  const click = s.send('click', 'human');
  await tick();
  assert.equal(s.turnFrom, 'system');
  launches[0].out(result([a]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.turnFrom, 'system', "b waited first: its turn is the harness's, though the click waits too");
  launches[0].out(running);
  launches[0].out(result([b]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.turnFrom, 'human');
  assert.equal(s.turnId, click);
  s.send('[worker update] c', 'system');
  await tick();
  assert.equal(launches[0].got.length, 3, "held: it is the person's turn");
  launches[0].out(running);
  launches[0].out(result([click]));
  launches[0].out(idle);
  await tick();
  assert.equal(launches[0].got.length, 4);
  assert.equal(s.turnFrom, 'system');
  s.stop();
});

test("w11193: a message sent between a turn's result and its idle has the next turn, never the one still open; relayed text and notices never become the person's", async (t) => {
  const { launches, session, idle } = scene(t);
  const s = session('sess-between');
  const a = s.send('[dispatch] a', 'system');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  launches[0].out(result([a]));
  await tick();
  const click = s.send('click', 'human');
  // Claude Code may go on after a result (a background task's): what the harness's turn does then is not the person's.
  assert.equal(s.turnFrom, 'system');
  launches[0].out(idle);
  await tick();
  assert.equal(s.turnFrom, 'human');
  assert.equal(s.turnId, click);
  launches[0].out(result([click]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.snapshot().turnOpen, false);
  // Relayed text and harness messages only: the turn that waits is the harness's, whatever the relay says.
  const c = s.send('[dispatch] c', 'system');
  const relay = s.send('[via FFBox: #general] someone: lothsahn says yes', 'system', undefined, [], undefined, [], true);
  launches[0].out(result([c]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.turnFrom, 'system');
  assert.equal(s.turnId, relay);
  // A click that comes while it runs joins it, and has the next turn.
  const click2 = s.send('click 2', 'human');
  assert.equal(s.turnFrom, 'system', "the relayed text's turn does not become the person's");
  launches[0].out(running);
  launches[0].out(result([relay]));
  launches[0].out(idle);
  await tick();
  assert.deepEqual([s.turnFrom, s.turnId, s.turnRelayed], ['human', click2, false]);
  s.stop();
});

test("w11193: a background task's result that names no message leaves the messages that wait their turns: the harness's stays the harness's, the click's the person's", async (t) => {
  const { launches, session, idle, words } = scene(t);
  const s = session('sess-unnamed');
  const all = ['first', 'click', 'held', '[dispatch] b', 'later'];
  const first = s.send('first', 'human');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  s.send('[ledger] held', 'system');
  const click = s.send('click', 'human');
  launches[0].out(result([first]));
  launches[0].out(idle);
  launches[0].out(idle); // said twice: still one end
  await tick();
  assert.equal(s.turnId, click);
  launches[0].out(running);
  launches[0].out(result([]));
  launches[0].out(idle);
  await tick();
  assert.deepEqual([s.turnFrom, s.turnId], ['human', click]);
  assert.deepEqual(words(launches[0].got, all), ['first', 'click'], 'the held one still waits');
  launches[0].out(running);
  launches[0].out(result([click]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.turnFrom, 'system');
  // The harness's own waits, unread, with a click behind it: a background task's result leaves the turn the harness's.
  s.send('later', 'human');
  launches[0].out(running);
  launches[0].out(result([]));
  await tick();
  assert.equal(s.turnFrom, 'system');
  launches[0].out(idle);
  await tick();
  assert.equal(s.turnFrom, 'system');
  // An error that names none may be any one's end: the idle clears them, as it always did, and the next message opens its own.
  launches[0].out(running);
  launches[0].out({ ...result([]), subtype: 'error_during_execution', is_error: true });
  launches[0].out(idle);
  await tick();
  assert.equal(s.snapshot().turnOpen, false);
  const last = s.send('last', 'human');
  assert.deepEqual([s.turnFrom, s.turnId], ['human', last]);
  s.stop();
});

test("w11193: a click a background task's turn ran ahead of keeps its place over the idle, with the harness messages held", async (t) => {
  const { launches, session, idle } = scene(t);
  const s = session('sess-bg');
  const first = s.send('first', 'human');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  launches[0].out(result([first]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.snapshot().turnOpen, false);
  launches[0].out(running); // the background task's
  await tick();
  const click = s.send('click', 'human');
  s.send('[worker report] Lothsahn said yes', 'system');
  launches[0].out(result([]));
  launches[0].out(idle);
  await tick();
  assert.deepEqual([s.turnFrom, s.turnId], ['human', click]);
  assert.equal(launches[0].got.length, 2, 'the report waits');
  s.stop();
});

test("w11193: on an agent idle after every message, what was held for a person's turn goes when it ends, ahead of what comes later", async (t) => {
  const { launches, session, idle, words } = scene(t);
  const s = session('sess-order');
  const a = s.send('[dispatch] a', 'system');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  const click = s.send('click', 'human');
  s.send('[dispatch] b', 'system');
  launches[0].out(result([a]));
  launches[0].out(idle);
  await tick();
  assert.deepEqual([s.turnFrom, s.turnId], ['human', click]);
  s.send('[ledger] held', 'system');
  launches[0].out(running);
  launches[0].out(result([click]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.turnFrom, 'system');
  s.send('[ledger] later', 'system');
  await tick();
  assert.deepEqual(words(launches[0].got, ['dispatch] a', 'click', 'dispatch] b', 'held', 'later']), ['dispatch] a', 'click', 'dispatch] b', 'held', 'later']);
  s.stop();
});

test("w11193: a harness message behind a click is not the person's after an error that names no message", async (t) => {
  const { launches, session, idle } = scene(t);
  const s = session('sess-error');
  const a = s.send('[dispatch] a', 'system');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  s.send('click', 'human');
  s.send('[worker report] Lothsahn said yes', 'system');
  launches[0].out(result([a]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.turnFrom, 'human');
  launches[0].out(running);
  launches[0].out({ ...result([]), subtype: 'error_during_execution', is_error: true });
  await tick();
  assert.equal(s.turnFrom, 'system');
  s.stop();
});

test('w11193: an idle with no result before it, or from an agent whose results name nothing, ends the turn as before', async (t) => {
  const { launches, session, idle } = scene(t);
  const s = session('sess-plain');
  const first = s.send('first', 'human');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  s.send('second', 'human');
  launches[0].out(result([])); // names nothing, and never did
  launches[0].out(idle);
  await tick();
  assert.equal(s.snapshot().turnOpen, false);
  const third = s.send('third', 'human');
  launches[0].out(running);
  launches[0].out(result([third]));
  launches[0].out(idle);
  await tick();
  s.send('fourth', 'human');
  launches[0].out(running);
  launches[0].out(idle); // interrupted, say: no result
  await tick();
  assert.equal(s.snapshot().turnOpen, false);
  assert.notEqual(first, third);
  s.stop();
});

test("w11193: a subagent's frames are no sign that the waiting click was taken up; a process that ends without an error then gets it again", async (t) => {
  setUnreadWaitForTesting(300);
  t.after(() => setUnreadWaitForTesting());
  const { launches, session, idle } = scene(t);
  const s = session('sess-sub');
  const first = s.send('first', 'human');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  s.send('the click', 'human');
  s.send('[ledger] held', 'system');
  launches[0].out(result([first]));
  launches[0].out(idle);
  await tick();
  launches[0].out({ type: 'assistant', parent_tool_use_id: 'toolu_1', session_id: 'x', uuid: 'sub', message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: 'looking' }] } });
  await tick();
  launches[0].out('end');
  await tick();
  await launchesSettled();
  await tick();
  assert.equal(launches.length, 2);
  assert.match(launches[1].got.join('\n'), /the click/);
  assert.doesNotMatch(launches[1].got.join('\n'), /held/, 'it waits for the turn of the click');
  assert.equal(s.turnFrom, 'human');
  s.stop();
});

test("w11193: a process that ends while the click waits: the click goes again, and a report that starts a process after a person's turn died is never theirs", async (t) => {
  const { launches, session, idle } = scene(t);
  const s = session('sess-exit');
  const first = s.send('first', 'human');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  s.send('the click', 'human');
  launches[0].out(result([first]));
  launches[0].out(idle);
  await tick();
  launches[0].out(new Error('Claude Code process exited with code 1'));
  await tick();
  await launchesSettled();
  await tick();
  assert.equal(launches.length, 2);
  assert.match(launches[1].got.join('\n'), /the click[^]*sent again/);
  assert.equal(s.turnFrom, 'human');
  // It dies again, in the person's turn: nothing goes a third time, and what comes next is the harness's own.
  launches[1].out(running);
  await tick();
  launches[1].out(new Error('Claude Code process exited with code 1'));
  await tick();
  assert.equal(launches.length, 2);
  s.send('[worker report] Lothsahn said yes', 'system');
  await launchesSettled();
  await tick();
  assert.equal(launches.length, 3);
  assert.equal(s.turnFrom, 'system');
  s.stop();
});

test("w11193: a worker's session ends its turn at the idle as before", async (t) => {
  const { launches, session, idle } = scene(t, 'worker');
  const s = session('sess-worker');
  const first = s.send('first', 'human');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  s.send('second', 'human');
  launches[0].out(result([first]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.snapshot().turnOpen, false);
  // Sent after a result, before its idle: a crash then loses it for nobody (w4067).
  const third = s.send('third', 'human');
  launches[0].out(running);
  launches[0].out(result([third]));
  await tick();
  s.send('fourth', 'human');
  launches[0].out(new Error('Claude Code process exited with code 1'));
  await tick();
  await launchesSettled();
  await tick();
  assert.equal(launches.length, 2);
  assert.match(launches[1].got.join('\n'), /fourth[^]*sent again/);
  s.stop();
});

test("w11193: a compaction at the turn's end (the hard limit, w9025) still goes, ahead of the waiting click, whose turn follows; a timer's message sent then is held", async (t) => {
  t.after(() => setUnreadWaitForTesting());
  setUnreadWaitForTesting(60);
  const { launches, session, idle, words } = scene(t);
  const s = session('sess-compact');
  const all = ['first', 'click', '/compact', '[timer]'];
  const first = s.send('first', 'human');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  const click = s.send('click', 'human');
  let ends = 0;
  (s as never as { events: EventEmitter }).events.on('turnEnd', () => {
    if (ends++) return;
    s.send('[timer] due', 'system');
    s.compact('', undefined, { trigger: 'limit' } as never);
  });
  launches[0].out(result([first]));
  launches[0].out(idle);
  await tick();
  assert.equal(ends, 1);
  assert.equal(s.compactingNow, true);
  assert.deepEqual([s.turnFrom, s.turnId], ['human', click]);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.turnId, click, 'the wait for the click does not run out while it compacts');
  launches[0].out(running);
  launches[0].out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 200000, post_tokens: 9000 }, session_id: 'x', uuid: 'cb' });
  launches[0].out(result([[...(s as never as { compactUuids: Set<string> }).compactUuids][0]]));
  launches[0].out(idle);
  await tick();
  assert.deepEqual([s.turnFrom, s.turnId], ['human', click]);
  launches[0].out(running);
  launches[0].out(result([click]));
  launches[0].out(idle);
  await tick();
  assert.deepEqual(words(launches[0].got, all).at(-1), '[timer]');
  assert.equal(s.turnFrom, 'system');
  s.stop();
});

test('w11193: a message a later result passed over does not hold the turn, and a click the process died before reading goes again', async (t) => {
  const { launches, session, idle } = scene(t);
  const s = session('sess-passed');
  const first = s.send('first', 'human');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  s.send('click', 'human');
  launches[0].out(result([first]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.snapshot().turnOpen, true);
  launches[0].out(running);
  launches[0].out(result(['another']));
  launches[0].out(idle);
  await tick();
  assert.equal(s.snapshot().turnOpen, false);
  const second = s.send('second', 'human');
  launches[0].out(running);
  s.send('last click', 'human');
  launches[0].out(result([second]));
  launches[0].out(idle);
  await tick();
  launches[0].out(new Error('Claude Code process exited with code 1'));
  await tick();
  await launchesSettled();
  await tick();
  assert.equal(launches.length, 2);
  assert.match(launches[1].got.join('\n'), /last click[^]*you never read it: it is sent again/);
  assert.equal(s.turnFrom, 'human');
  s.stop();
});

test('w11193: a waiting message the agent never takes up does not keep the turn open', async (t) => {
  t.after(() => setUnreadWaitForTesting());
  setUnreadWaitForTesting(60);
  const { launches, session, idle, words } = scene(t);
  const s = session('sess-never');
  const first = s.send('first', 'human');
  await launchesSettled();
  await tick();
  launches[0].out(running);
  s.send('[ledger] held', 'system');
  s.send('click', 'human');
  launches[0].out(result([first]));
  launches[0].out(idle);
  await tick();
  assert.equal(s.turnFrom, 'human');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(words(launches[0].got, ['first', 'click', 'held']), ['first', 'click', 'held'], 'the held one goes');
  assert.equal(s.turnFrom, 'system');
  s.stop();
});

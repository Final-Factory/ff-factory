import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { SessionManager, launchesSettled, restartMarks, resumesAnswered, resumesUnanswered, setQueryForTesting, snapshotOf, type SessionHandle } from './sessions.ts';
import { collectResume, resumeMessage } from './restart.ts';
import { Store, bus } from './store.ts';
import type { Config } from './config.ts';
import type { ServerEvent, SessionInfo, TranscriptEvent } from '../shared/types.ts';
import { RED_PNG, fakeQuery } from '../e2e/fakeAgent.ts';

/**
 * AgentSession end to end against the scripted fake SDK (e2e/fakeAgent.ts): the status a session
 * shows, what lands in its transcript, permission prompts, interrupts, stops and resumes, restore
 * after a restart, and the agent limit.
 */

const seen: { options: Options }[] = [];
const fake = fakeQuery({ stepMs: 1 });
setQueryForTesting(((args: { prompt: never; options: Options }) => {
  seen.push({ options: args.options });
  return fake(args);
}) as never);

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-agent-'));
  const store = new Store(dir);
  t.after(async () => {
    sessions.stopAll();
    // Let the stopped sessions' last status updates land before the folder goes (the Store would
    // otherwise keep retrying a save into a deleted folder).
    await new Promise((r) => setTimeout(r, 50));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const sessions = new SessionManager({} as Config, store);
  const worker = (permissionMode: SessionInfo['permissionMode'] = 'bypassPermissions', kind: SessionInfo['kind'] = 'worker') =>
    sessions.create({ kind, title: 'w', permissionMode, options: () => ({ model: 'opus' }) });
  return { dir, store, sessions, worker };
}

/** Wait until `pred` holds (polling; the fake answers within milliseconds). */
async function until(pred: () => boolean, what: string, ms = 3000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const kinds = (evs: TranscriptEvent[]) => evs.map((e) => e.kind);
const texts = (store: Store, id: string) => store.readTranscript(id).map((e) => ('text' in e ? e.text : ''));

test('a message: starting, running, idle; the transcript and events a turn leaves', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker();
  const deltas: string[] = [];
  const onEvent = (e: ServerEvent) => e.type === 'delta' && e.sessionId === s.info.id && deltas.push(e.text);
  bus.on('event', onEvent);
  t.after(() => bus.off('event', onEvent));
  const turnEnds: string[] = [];
  sessions.events.on('turnEnd', (_h: SessionHandle, text: string) => turnEnds.push(text));

  assert.equal(s.live, false);
  sessions.send(s.info.id, 'hello there');
  assert.equal(s.live, true);
  assert.equal(s.info.status, 'running');
  await until(() => s.info.status === 'idle', 'idle');

  assert.deepEqual(kinds(store.readTranscript(s.info.id)), ['user', 'assistant', 'result']);
  assert.deepEqual(texts(store, s.info.id).slice(0, 2), ['hello there', 'Echo: hello there']);
  assert.equal(deltas.join(''), 'Echo: hello there');
  assert.deepEqual(turnEnds, ['Echo: hello there']);
  assert.equal(s.info.turns, 1);
  assert.ok(s.info.costUsd > 0);
  assert.equal(s.info.sdkSessionId?.startsWith('fake-'), true);
  assert.equal(s.info.lastResult, 'Echo: hello there');
  // Everything sent has been answered.
  assert.deepEqual(snapshotOf(s).unanswered, []);
  // The SDK was asked for streaming state events and partial messages, and never to prompt git.
  const opts = seen.at(-1)!.options;
  assert.equal(opts.includePartialMessages, true);
  assert.equal(opts.env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, '1');
  assert.equal(opts.env?.GIT_TERMINAL_PROMPT, '0');
});

test('orchestrator messages are marked as such for the agent', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker();
  sessions.send(s.info.id, 'build it', 'orchestrator');
  await until(() => s.info.status === 'idle', 'idle');
  assert.equal(s.lastFrom, 'orchestrator');
  // Stored as sent (the UI shows who it came from), but the agent was told the sender.
  const [user, reply] = store.readTranscript(s.info.id);
  assert.deepEqual([user.kind, 'from' in user && user.from, 'text' in user && user.text], ['user', 'orchestrator', 'build it']);
  assert.equal('text' in reply && reply.text, 'Echo: build it');
});

test('permission: the prompt waits for the user; Allow runs the tool', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker('default');
  const asked: string[] = [];
  sessions.events.on('permission', (_h: SessionHandle, p: { toolName: string }) => asked.push(p.toolName));
  sessions.send(s.info.id, 'clean up #perm');
  await until(() => s.info.pendingPermissions.length === 1, 'the permission prompt');
  assert.equal(s.info.status, 'waiting_permission');
  assert.deepEqual(asked, ['Bash']);
  // Not answered yet: a restart now would have to resume it.
  assert.deepEqual(snapshotOf(s).unanswered, [{ text: 'clean up #perm', from: 'human' }]);

  const p = s.info.pendingPermissions[0];
  assert.equal(s.decide('no-such-request', true), false);
  assert.equal(s.decide(p.requestId, true), true);
  await until(() => s.info.status === 'idle', 'idle');
  assert.deepEqual(s.info.pendingPermissions, []);
  const perm = store.readTranscript(s.info.id).find((e) => e.kind === 'permission');
  assert.equal(perm && 'decision' in perm && perm.decision, 'allow');
  assert.ok(texts(store, s.info.id).includes('Allowed: I cleaned the build folder.'));
  // A decision is final.
  assert.equal(s.decide(p.requestId, false), false);
});

test("w913: a worker's clean-up of its own temp folder is answered by the session, anything else still asks a person", async (t) => {
  const { dir, store, sessions } = setup(t);
  const tmp = path.join(dir, 'ffa-aaaa1111');
  fs.mkdirSync(tmp);
  const make = (env: Record<string, string>) => sessions.create({ kind: 'worker', title: 'w', permissionMode: 'bypassPermissions', options: () => ({ model: 'opus', env }) });
  const s = make({ TMPDIR: tmp });
  sessions.send(s.info.id, '#permcmd rm -rf "$TMPDIR/ff-factory" $TMPDIR/*.log; du -sh $TMPDIR');
  await until(() => s.info.status === 'idle', 'idle');
  assert.equal(s.info.pendingPermissions.length, 0, 'nobody was asked');
  assert.ok(texts(store, s.info.id).includes('Allowed: ran it.'), JSON.stringify(texts(store, s.info.id)));
  // Outside it, or the folder itself: a person is asked, as before.
  sessions.send(s.info.id, '#permcmd rm -rf $TMPDIR/../other');
  await until(() => s.info.pendingPermissions.length === 1, 'the prompt for a path outside');
  s.decide(s.info.pendingPermissions[0].requestId, false);
  await until(() => s.info.status === 'idle', 'idle');
  sessions.send(s.info.id, '#permcmd rm -rf /tmp/ffb-w901');
  await until(() => s.info.pendingPermissions.length === 1, 'the prompt for /tmp');
  s.decide(s.info.pendingPermissions[0].requestId, false);
  await until(() => s.info.status === 'idle', 'idle');
  // A session whose TMPDIR is not one of ours (no ffa- name) has no such rule.
  const other = make({ TMPDIR: path.join(dir, 'tmp') });
  sessions.send(other.info.id, `#permcmd rm -rf "$TMPDIR/x"`);
  await until(() => other.info.pendingPermissions.length === 1, 'the prompt without an ffa- folder');
  other.decide(other.info.pendingPermissions[0].requestId, false);
});

test("w1097: a test leg whose delete Claude Code flags is answered by the session in bypass mode; another reason or mode asks, with Claude Code's reason on the card", async (t) => {
  const { dir, store, sessions } = setup(t);
  const tmp = path.join(dir, 'ffa-bbbb2222');
  fs.mkdirSync(tmp);
  const make = (permissionMode: SessionInfo['permissionMode']) =>
    sessions.create({ kind: 'worker', title: 'w', permissionMode, options: () => ({ model: 'opus', env: { TMPDIR: tmp } }) });
  const leg = 'D="/c/Users/rydin/AppData/LocalLow/Never Games/finalfactory"⏎rm -rf $TMPDIR/{f1920,f1280}⏎run() { S=$1; for i in 1 2 3; do cp "$TMPDIR/s.bak" "$D/UserData/settings/settings.json" && break; sleep 2; done; bash "$TMPDIR/leg.sh" $S; }⏎run 1920';
  const rmWhy = 'Dangerous rm operation on possibly-empty variable path: $TMPDIR/{f1920,f1280} in `rm -rf $TMPDIR/{f1920,f1280}` (use a literal path: $TMPDIR is normally set, so a guard would not stop this)';
  const s = make('bypassPermissions');
  sessions.send(s.info.id, `#permcmd [why: ${rmWhy}] ${leg}`);
  await until(() => s.info.status === 'idle', 'idle');
  assert.equal(s.info.pendingPermissions.length, 0, 'nobody was asked');
  assert.ok(texts(store, s.info.id).includes('Allowed: ran it.'));
  assert.equal(store.readTranscript(s.info.id).filter((e) => e.kind === 'permission').length, 0, 'no prompt event: the prompt count does not see it');
  // Another reason: a person is asked, and sees Claude Code's reason; the transcript keeps it for the prompt count.
  sessions.send(s.info.id, `#permcmd [why: This command uses shell operators that require approval for safety] ${leg}`);
  await until(() => s.info.pendingPermissions.length === 1, 'the prompt for another reason');
  // w5914: the card carries the worker's "no other route" reason beside Claude Code's own.
  assert.match(s.info.pendingPermissions[0].reason ?? '', /the fake agent needs this exact command \(Claude Code asked because: This command uses shell operators that require approval for safety\)/);
  const ev = store.readTranscript(s.info.id).find((e) => e.kind === 'permission');
  assert.equal(ev && 'reason' in ev && ev.reason, 'This command uses shell operators that require approval for safety');
  s.decide(s.info.pendingPermissions[0].requestId, false);
  await until(() => s.info.status === 'idle', 'idle');
  // A delete outside the folder in the same leg: asked.
  sessions.send(s.info.id, `#permcmd [why: ${rmWhy}] ${leg.replace('$TMPDIR/{f1920,f1280}', '$TMPDIR/f1920 /f1280')}`);
  await until(() => s.info.pendingPermissions.length === 1, 'the prompt for a delete outside');
  s.decide(s.info.pendingPermissions[0].requestId, false);
  await until(() => s.info.status === 'idle', 'idle');
  // Not in bypass mode: the rest of the command would have been asked about too, so the session does not answer.
  const d = make('default');
  sessions.send(d.info.id, `#permcmd [why: ${rmWhy}] ${leg}`);
  await until(() => d.info.pendingPermissions.length === 1, 'the prompt in default mode');
  d.decide(d.info.pendingPermissions[0].requestId, false);
});

test('permission: Deny tells the agent why', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker('default');
  sessions.send(s.info.id, '#perm');
  await until(() => s.info.pendingPermissions.length === 1, 'the permission prompt');
  s.decide(s.info.pendingPermissions[0].requestId, false, 'not today');
  await until(() => s.info.status === 'idle', 'idle');
  const result = store.readTranscript(s.info.id).filter((e) => e.kind === 'tool_result').at(-1);
  assert.equal(result && 'text' in result && result.text, 'Permission denied: not today');
  assert.ok(texts(store, s.info.id).includes('Denied: I left the build folder alone.'));
});

test('interrupt: the turn stops, pending prompts are denied, the session stays live', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker();
  let streaming = false;
  const onEvent = (e: ServerEvent) => e.type === 'delta' && e.sessionId === s.info.id && (streaming = true);
  bus.on('event', onEvent);
  t.after(() => bus.off('event', onEvent));
  sessions.send(s.info.id, 'take your time #slow');
  // Mid-answer: the reply has started streaming.
  await until(() => streaming, 'the reply to start');
  await s.interrupt();
  assert.equal(s.info.status, 'idle');
  assert.equal(s.live, true);
  assert.equal(texts(store, s.info.id).at(-1), 'Interrupted.');
  assert.deepEqual(snapshotOf(s).unanswered, []);
  // It keeps working afterwards.
  sessions.send(s.info.id, 'again');
  await until(() => texts(store, s.info.id).includes('Echo: again'), 'the next answer');
});

test('stop and resume: a stopped session restarts on the next message, resuming its SDK session', async (t) => {
  const { sessions, worker } = setup(t);
  const s = worker('default');
  sessions.send(s.info.id, '#perm');
  await until(() => s.info.pendingPermissions.length === 1, 'the permission prompt');
  const sdk = s.info.sdkSessionId;
  const ended: string[] = [];
  sessions.events.on('ended', (h: SessionHandle) => ended.push(h.info.id));
  s.stop();
  assert.equal(s.live, false);
  assert.equal(s.info.status, 'stopped');
  assert.deepEqual(s.info.pendingPermissions, []);
  assert.deepEqual(ended, [s.info.id]);

  sessions.send(s.info.id, 'are you back?');
  // w3855: a resumed process launches after the task that sent the message
  await launchesSettled();
  assert.equal(seen.at(-1)!.options.resume, sdk);
  await until(() => s.info.status === 'idle', 'idle');
});

test('w5888: a resumed process counts as unanswered until its first answer, then logs where its launch time went', async (t) => {
  const { sessions, worker } = setup(t);
  const s = worker();
  sessions.send(s.info.id, 'hello');
  await until(() => s.info.status === 'idle', 'idle');
  s.stop();
  const lines: string[] = [];
  const log = t.mock.method(console, 'log', (...a: unknown[]) => void lines.push(a.join(' ')));
  assert.equal(await resumesAnswered(1000), true, 'none waiting: at once');
  sessions.send(s.info.id, 'are you back?');
  assert.equal(resumesUnanswered(), 1, 'counted from the ask, before its launch');
  const answered = resumesAnswered(3000);
  assert.equal(await answered, true);
  await until(() => s.info.status === 'idle', 'idle again');
  assert.equal(resumesUnanswered(), 0);
  log.mock.restore();
  const line = lines.find((l) => l.startsWith(`resume ${s.info.id} `));
  assert.ok(line, 'one line for the resume');
  assert.match(line!, /answered [\d.]+ s after it was asked \(its turn to launch \+[\d.]+ s, seal checked \+[\d.]+ s, tools refreshed \+[\d.]+ s, tally read \+[\d.]+ s, Claude Code started \+[\d.]+ s, answered \+[\d.]+ s/);
});

test('w5888: a resume stopped before its launch answers nothing, so nothing waits for it', async (t) => {
  const { sessions, worker } = setup(t);
  const s = worker();
  sessions.send(s.info.id, 'hello');
  await until(() => s.info.status === 'idle', 'idle');
  s.stop();
  t.mock.method(console, 'log', () => undefined);
  sessions.send(s.info.id, 'are you back?');
  // stopped before its launch: given up, so nothing waits for it
  s.stop();
  await launchesSettled();
  await until(() => resumesUnanswered() === 0, 'the given-up resume released');
  assert.equal(await resumesAnswered(50), true);
});

test('images: kept with the message and shown to the agent; tool-result images are kept too', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker();
  sessions.send(s.info.id, 'look', 'human', [{ mediaType: 'image/png', data: RED_PNG }]);
  await until(() => s.info.status === 'idle', 'idle');
  const [user] = store.readTranscript(s.info.id);
  assert.equal(user.kind === 'user' && user.images?.length, 1);
  assert.ok(user.kind === 'user' && store.imagePath(s.info.id, user.images![0].id));
  assert.ok(texts(store, s.info.id).includes('Echo: look (1 image)'));

  sessions.send(s.info.id, '#screenshot');
  await until(() => texts(store, s.info.id).includes('Here is the screenshot.'), 'the screenshot');
  const shot = store.readTranscript(s.info.id).find((e) => e.kind === 'tool_result');
  assert.equal(shot?.kind === 'tool_result' && shot.images?.length, 1);
  assert.equal(shot?.kind === 'tool_result' && shot.text, '[image]');
});

test('a failed turn is recorded as not ok', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker();
  sessions.send(s.info.id, '#fail');
  await until(() => s.info.status === 'idle', 'idle');
  const result = store.readTranscript(s.info.id).find((e) => e.kind === 'result');
  assert.equal(result?.kind === 'result' && result.ok, false);
  assert.equal(s.info.lastResult, 'stopped: error_during_execution');
});

test("w11728: agy's failed turn keeps why on the result's one line, in the transcript and for the ledger", async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker();
  sessions.send(s.info.id, '#fail agy');
  await until(() => s.info.status === 'idle', 'idle');
  const want = 'stopped: error_during_execution: (agy ended the turn; DONE: w1)';
  assert.equal(s.info.lastResult, want);
  assert.equal(s.info.lastResultOk, false);
  assert.ok(texts(store, s.info.id).includes(want));
});

test('w384: with every running slot of its place busy a message is queued, not refused, and delivered when a turn ends; the orchestrator never waits', async (t) => {
  const { sessions, worker, store } = setup(t);
  // Workers are on a machine (w510: the portal runs none itself); its place holds 2 mid-turn agents at most.
  const a = worker();
  const b = worker();
  const c = worker();
  for (const s of [a, b, c]) s.info.machineId = 'm1';
  const midTurn = () => [a, b, c].filter((s) => ['running', 'starting', 'waiting_permission'].includes(s.info.status)).length;
  sessions.placeFull = () => (midTurn() >= 2 ? `${midTurn()} of 2 agents on m1 are mid-turn` : undefined);
  const o = worker('default', 'orchestrator');
  sessions.send(a.info.id, '#slow one');
  sessions.send(b.info.id, '#slow two');
  assert.equal(midTurn(), 2);
  const uuid = sessions.send(c.info.id, 'three');
  assert.equal(sessions.isQueued(uuid), true, 'queued');
  assert.notEqual(c.info.status, 'running');
  assert.match(sessions.queued()[0].why, /2 of 2 agents on m1 are mid-turn/);
  // A follow-up to a session already mid-turn joins its turn; the orchestrator never counts.
  assert.equal(sessions.isQueued(sessions.send(a.info.id, 'more')), false);
  assert.equal(sessions.isQueued(sessions.send(o.info.id, 'hi')), false);
  // A second message to the queued session keeps its place behind the first.
  const second = sessions.send(c.info.id, 'four');
  assert.equal(sessions.isQueued(second), true);
  await until(() => sessions.queued().length === 0, 'delivered once a slot freed', 20_000);
  await until(() => c.info.status === 'idle', 'c answered', 20_000);
  const said = store.readTranscript(c.info.id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text);
  assert.deepEqual(said, ['three', 'four'], 'in order');
});

test('restore: sessions come back stopped; one cut off mid-turn says so and is reported', (t) => {
  const { dir, store } = setup(t);
  const base = { title: 't', permissionMode: 'default' as const, createdAt: 'x', lastActivityAt: 'x', turns: 0, costUsd: 0 };
  store.putSession({ ...base, id: 'busy', kind: 'worker', sandboxId: 'sb', status: 'running', pendingPermissions: [{ requestId: 'r', toolName: 'Bash', input: {}, createdAt: 'x' }] });
  store.putSession({ ...base, id: 'calm', kind: 'worker', sandboxId: 'sb', status: 'idle', pendingPermissions: [] });
  store.putSession({ ...base, id: 'orphan', kind: 'worker', status: 'idle', pendingPermissions: [] });
  store.flush();

  const again = new Store(dir);
  const restored = new SessionManager({} as Config, again);
  const cutOff = restored.restore((info) => (info.id === 'orphan' ? undefined : () => ({})));
  assert.deepEqual(cutOff.map((i) => i.id), ['busy']);
  assert.deepEqual([...restored.sessions.keys()].sort(), ['busy', 'calm']);
  for (const id of ['busy', 'calm']) {
    assert.equal(again.sessions.get(id)!.status, 'stopped');
    assert.deepEqual(again.sessions.get(id)!.pendingPermissions, []);
  }
  assert.match(texts(again, 'busy').at(-1)!, /server restarted while this session was working/);
  assert.deepEqual(again.readTranscript('calm'), []);
  again.flush();
});

test('restart marks: a process that ends with the server leaves its turn open, and the next server resumes it', async (t) => {
  const { dir, store, sessions, worker } = setup(t);
  const s = worker();
  sessions.send(s.info.id, '#die');
  await until(() => s.info.status === 'error', 'the process to end');
  // Its process went first (a console close or a process-tree stop reaches it before the server): not busy by status...
  assert.ok(s.info.turnOpenSince, '...but its turn is still open');
  store.flush();

  // The server goes too; the next one finds it cut off and resumes it.
  const again = new Store(dir);
  const restored = new SessionManager({} as Config, again);
  const cutOff = restored.restore(() => () => ({}));
  assert.deepEqual(cutOff.map((i) => i.id), [s.info.id]);
  const snaps = cutOff.map((i) => ({ ...snapshotOf(restored.get(i.id)), status: i.status }));
  assert.deepEqual(collectResume(snaps).map((e) => [e.id, e.why]), [[s.info.id, 'mid-turn']]);
  // Settled by the restart: a later restart does not resume it again.
  restored.get(s.info.id).clearRestartMarks!();
  assert.equal(again.sessions.get(s.info.id)!.turnOpenSince, undefined);
  again.flush();
});

test('restart marks: a worker cut off mid-turn by a crash is resumed (restore used to report it as stopped)', (t) => {
  const { dir, store } = setup(t);
  const base = { title: 't', permissionMode: 'default' as const, createdAt: 'x', lastActivityAt: 'x', turns: 0, costUsd: 0, pendingPermissions: [] };
  store.putSession({ ...base, id: 'busy', kind: 'worker', sandboxId: 'sb', status: 'running' });
  store.flush();
  const again = new Store(dir);
  const restored = new SessionManager({} as Config, again);
  const cutOff = restored.restore(() => () => ({}));
  // Agents.uncleanResumeFile: the cut-off list's own status, over the restored session's snapshot.
  assert.equal(cutOff[0].status, 'running');
  const snaps = cutOff.map((i) => ({ ...snapshotOf(restored.get(i.id)), status: i.status }));
  assert.deepEqual(collectResume(snaps).map((e) => e.id), ['busy']);
  again.flush();
});

test('restart marks: a process that ends on its own, with the server still up, is not resumed later', async (t) => {
  const { sessions, worker } = setup(t);
  const grace = restartMarks.graceMs;
  restartMarks.graceMs = 30;
  t.after(() => void (restartMarks.graceMs = grace));
  const s = worker();
  sessions.send(s.info.id, '#die');
  await until(() => s.info.status === 'error', 'the process to end');
  await until(() => !s.info.turnOpenSince, 'the marks to clear after the grace');
  assert.deepEqual(collectResume([snapshotOf(s)]), []);
});

test('restart marks: stopped or interrupted on purpose is never resumed; stopped by the server stopping is', async (t) => {
  const { sessions, worker } = setup(t);
  const a = worker();
  sessions.send(a.info.id, '#slow working');
  await until(() => a.info.status === 'running', 'running');
  a.stop();
  // It had an unanswered message and a drain had asked it to pause: neither brings it back after the update.
  assert.deepEqual(collectResume([snapshotOf(a)], new Set([a.info.id])), []);
  assert.equal(a.info.turnOpenSince, undefined);

  const b = worker();
  sessions.send(b.info.id, '#slow working');
  await until(() => b.info.status === 'running', 'running');
  await b.interrupt();
  assert.deepEqual(collectResume([snapshotOf(b)]), []);

  const c = worker();
  sessions.send(c.info.id, '#slow working');
  await until(() => c.info.status === 'running', 'running');
  sessions.stopAll();
  assert.deepEqual(collectResume([snapshotOf(c)]).map((e) => [e.id, e.why]), [[c.info.id, 'mid-turn']]);
  // A message after a deliberate stop makes it resumable again.
  sessions.send(a.info.id, '#slow again');
  await until(() => a.info.status === 'running', 'running');
  assert.deepEqual(collectResume([snapshotOf(a)]).map((e) => e.why), ['mid-turn']);
});

test('restart marks: an idle worker waiting on a background task is resumed, told its task was ended', async (t) => {
  const { dir, store, sessions, worker } = setup(t);
  const s = worker();
  sessions.send(s.info.id, '#bg');
  await until(() => s.info.status === 'idle', 'idle');
  assert.equal(s.info.backgroundTasks, 1);
  assert.equal(s.info.turnOpenSince, undefined);
  const [e] = collectResume([snapshotOf(s)]);
  assert.equal(e.why, 'background');
  assert.match(resumeMessage(e, { reason: 'update', at: new Date().toISOString() }), /background tasks running .* the restart ended them/);
  // After a crash as well: the next server finds it in the store.
  store.flush();
  const again = new Store(dir);
  const cutOff = new SessionManager({} as Config, again).restore(() => () => ({}));
  assert.deepEqual(cutOff.map((i) => i.id), [s.info.id]);
  assert.match(texts(again, s.info.id).at(-1)!, /1 background task\(s\) running; they were stopped/);
  again.flush();
});

test('w859: a turn result line carries the SDK cumulative usage per model and the context reading', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker();
  sessions.send(s.info.id, 'one');
  await until(() => s.info.status === 'idle', 'the first turn');
  sessions.send(s.info.id, 'two');
  await until(() => s.info.turns === 2 && s.info.status === 'idle', 'the second turn');
  const results = store.readTranscript(s.info.id).filter((e) => e.kind === 'result');
  assert.equal(results.length, 2);
  const [a, b] = results.map((e) => (e.kind === 'result' ? e.usage : undefined));
  assert.ok(a?.cum?.['claude-opus-5-5'], 'the SDK totals per model');
  assert.ok(b!.cum!['claude-opus-5-5'].usd > a!.cum!['claude-opus-5-5'].usd, 'cumulative: the later total is larger');
  assert.equal(a?.main?.cw, 1000);
  // the meter read the model calls of the turn (the fake reply carries usage)
  assert.ok((a?.meter?.calls ?? 0) >= 1);
  assert.ok(a?.meter?.cats.base, 'what the context held is shared out (here all base: the fake sends no tool output)');
});

test('w1135: a queued message says what holds it now: "offline" goes once the machine is back and something else holds it', async (t) => {
  const { sessions, worker, store } = setup(t);
  const c = worker();
  c.info.machineId = 'm1';
  let hold: string | undefined = 'm1 is offline: it is placed again once its daemon is back';
  sessions.placeFull = () => hold;
  sessions.send(c.info.id, 'carry on');
  assert.match(sessions.queued()[0].why, /m1 is offline/);
  assert.equal(sessions.queued()[0].on, 'machine');
  // dd8193f8 on 2026-10-12: back online and being placed again, its line still said "lothdesktop is offline".
  hold = 'no agent seat is free on m1';
  sessions.drain();
  assert.equal(sessions.queued()[0].why, 'no agent seat is free on m1', 'the bug: the reason it was queued with stayed');
  assert.equal(sessions.queued()[0].on, 'capacity');
  hold = undefined;
  sessions.drain();
  await until(() => store.readTranscript(c.info.id).some((e) => e.kind === 'user' && (e as { text: string }).text === 'carry on'), 'delivered');
});

test('w2046: a message that waits only for room on its own computer goes to roomMove: dropped once its work moved, or held with the line it gives', (t) => {
  const { sessions, worker } = setup(t);
  const c = worker();
  c.info.machineId = 'm1';
  let hold = 'm1 is offline: it is placed again once its daemon is back';
  sessions.placeFull = () => hold;
  const asked: string[] = [];
  let answer: true | string | undefined;
  sessions.roomMove = (_s, q, h) => {
    asked.push(`${q.text}|${h}`);
    return answer;
  };
  sessions.send(c.info.id, 'carry on');
  assert.deepEqual(asked, [], 'an offline machine is its machine, not room: never moved');
  hold = 'no sandbox on m1 is free (its own, slot2, took other work after it was released: it waits on CI); the next one to free there is its, ahead of new work';
  sessions.drain();
  assert.equal(asked.length, 1);
  assert.equal(sessions.queued()[0].why, hold, 'undefined: it waits as it is');
  answer = `${hold}; it stays on its computer (w2046): 2 commit(s) on b are not pushed: only m1 has them`;
  sessions.drain();
  assert.equal(sessions.queued()[0].why, answer, 'it stays: its Queued line says why');
  assert.equal(sessions.queued()[0].on, 'capacity');
  answer = true;
  sessions.drain();
  assert.equal(sessions.queued().length, 0, 'moved: the message went with its work to the new session');
});

test('w5328: a gate resume goes to deployMove first, whatever holds its own computer: dropped once moved, held with its line while it waits', (t) => {
  const { sessions, worker } = setup(t);
  const c = worker();
  c.info.machineId = 'lothdesktop';
  sessions.machineHold = () => 'lothdesktop is on hold (Ben: crash hold)';
  const asked: string[] = [];
  let answer: true | string | undefined = 'it resumes on the computer whose update it waited for (w5328): it waits for m5; m5: no free sandbox made yet';
  sessions.deployMove = (_s, q) => {
    asked.push(q.text);
    return answer;
  };
  sessions.send(c.info.id, 'w5319 is unblocked', 'system', undefined, { resumeOf: { work: 'w5319', note: 'n' } });
  sessions.drain();
  assert.ok(asked.includes('w5319 is unblocked'), JSON.stringify(sessions.queued()));
  assert.equal(sessions.queued()[0]?.why, answer, 'its Queued line says it waits for m5, not the hold on lothdesktop');
  answer = true;
  sessions.drain();
  assert.equal(sessions.queued().length, 0, 'moved: the message went with its work');
  // A message without resumeOf is never asked: it is held or delivered as any.
  asked.length = 0;
  sessions.send(c.info.id, 'a person asks');
  sessions.drain();
  assert.deepEqual(asked, []);
  assert.equal(sessions.queued()[0]?.why, 'lothdesktop is on hold (Ben: crash hold)');
});

test('the model a session shows is the one its last reply came from, not the configured one (w1358)', async (t) => {
  const { dir, store, sessions, worker } = setup(t);
  const s = worker();
  assert.equal(s.info.activeModel, undefined, 'unknown before the first reply');
  const changes: (string | undefined)[] = [];
  const onEvent = (e: ServerEvent) => e.type === 'session' && e.session.id === s.info.id && changes.push(e.session.activeModel);
  bus.on('event', onEvent);
  t.after(() => bus.off('event', onEvent));

  sessions.send(s.info.id, 'hello');
  await until(() => s.info.status === 'idle', 'first reply');
  assert.equal(s.info.model, 'opus', 'the configured model is what the process started with');
  assert.equal(s.info.activeModel, 'claude-opus-5-5', "the reply's own model");
  assert.ok(changes.includes('claude-opus-5-5'), 'announced to the web as it changed');

  // A switch (a coordinator's routine model, a fallback) shows from the reply that came from the other model.
  sessions.send(s.info.id, 'again #model claude-sonnet-5-5');
  await until(() => s.info.turns === 2 && s.info.status === 'idle', 'second reply');
  assert.equal(s.info.activeModel, 'claude-sonnet-5-5');
  store.flush();
  assert.equal(new Store(dir).sessions.get(s.info.id)?.activeModel, 'claude-sonnet-5-5', 'saved with the session, so a restart keeps it');
});

test('w4067: a message sent while a turn runs, which the crash of that turn left unread, goes again in a new process and is answered', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker();
  // The turn on the earlier request runs; the dispatcher's brief for the next one arrives mid-turn, then the process crashes.
  sessions.send(s.info.id, '#crashlater 150 the w4036 work');
  await until(() => s.info.status === 'running', 'running');
  const brief = sessions.send(s.info.id, 'w4048: the brief', 'orchestrator');
  await until(() => s.info.status === 'idle', 'the brief answered in a new process');
  const evs = store.readTranscript(s.info.id);
  assert.ok(evs.some((e) => e.kind === 'error' && /3221226505/.test(e.text)), 'the crash is in the transcript');
  const again = evs.find((e) => e.kind === 'user' && /w4048: the brief/.test(e.text) && /sent again \(w4067\)/.test(e.text));
  assert.ok(again, 'the brief went again');
  assert.notEqual(again.kind === 'user' && again.uuid, brief);
  const answered = evs.filter((e) => e.kind === 'result').flatMap((e) => (e.kind === 'result' ? (e.answers ?? []) : []));
  assert.ok(again.kind === 'user' && answered.includes(again.uuid!), 'the new process answered it');
  // The turn that crashed is not run again: only its sender decides that.
  assert.equal(evs.filter((e) => e.kind === 'user' && /the w4036 work/.test(e.text)).length, 1);
});

test('w4067: a message that opened the turn that crashed is not sent again, and one sent again is not sent a second time', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker();
  sessions.send(s.info.id, '#die');
  await until(() => s.info.status === 'error', 'the process to end');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.info.status, 'error');
  assert.equal(store.readTranscript(s.info.id).filter((e) => e.kind === 'user').length, 1);

  // A message behind a crash goes again once; when it crashes the new process too, it is not sent a third time.
  const b = worker();
  sessions.send(b.info.id, '#crashlater 150 first');
  await until(() => b.info.status === 'running', 'running');
  sessions.send(b.info.id, '#crashlater 50 second');
  sessions.send(b.info.id, 'third');
  await until(() => store.readTranscript(b.info.id).filter((e) => e.kind === 'error').length >= 2 && b.info.status !== 'running' && b.info.status !== 'starting', 'both crashes', 5000);
  await new Promise((r) => setTimeout(r, 100));
  const users = store.readTranscript(b.info.id).filter((e) => e.kind === 'user').map((e) => e.text);
  assert.equal(users.filter((x) => /second/.test(x)).length, 2, 'the second message went once more');
  assert.equal(users.filter((x) => /^third/.test(x)).length, 2, 'the third too, after the first crash');
});

// w5914: a worker's shell command is first answered by FF Factory with a nudge toward another route; a person sees a card
// only when the worker asks the same command again saying why no other route does it, and the card clears by itself when
// anything but a person's click settles it.

test('w5914 nudge: a shell command is denied with a request for another route, and no card is raised', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker('default');
  let cards = 0;
  sessions.events.on('permission', (x) => x === s && cards++);
  sessions.send(s.info.id, '#perm #comply');
  await until(() => s.info.status === 'idle', 'idle');
  assert.equal(cards, 0, 'no person was asked');
  assert.equal(s.info.pendingPermissions.length, 0);
  assert.ok(texts(store, s.info.id).includes('Took another route.'));
  const nudge = store.readTranscript(s.info.id).find((e) => e.kind === 'tool_result');
  assert.match(nudge && 'text' in nudge ? nudge.text : '', /^\[FF Factory, w5914: no person was asked yet\].*No other route: /s);
  assert.ok(texts(store, s.info.id).some((x) => x.startsWith('Asked the agent for a route that needs no approval')), 'the transcript says the session answered');
  assert.equal(store.readTranscript(s.info.id).filter((e) => e.kind === 'permission').length, 0, 'no prompt event');
});

test('w5914 escalation: "no other route" with a reason raises the card, the reason beside the command', async (t) => {
  const { sessions, worker } = setup(t);
  const s = worker('default');
  sessions.send(s.info.id, '#perm');
  await until(() => s.info.pendingPermissions.length === 1, 'the card');
  const p = s.info.pendingPermissions[0];
  assert.equal(p.noRoute?.reason, 'the fake agent needs this exact command');
  assert.equal(p.noRoute?.key, 'bash:rm');
  assert.match(p.reason ?? '', /^No other route, the worker says: the fake agent needs this exact command/);
  s.decide(p.requestId, false);
  await until(() => s.info.status === 'idle', 'idle');
});

test('w5914 escalation without a reason: the card says the worker gave none', async (t) => {
  const { sessions, worker } = setup(t);
  const s = worker('default');
  sessions.send(s.info.id, '#perm #noreason');
  await until(() => s.info.pendingPermissions.length === 1, 'the card');
  const p = s.info.pendingPermissions[0];
  assert.equal(p.noRoute?.reason, undefined);
  assert.match(p.reason ?? '', /gave no reason/);
  s.decide(p.requestId, false);
  await until(() => s.info.status === 'idle', 'idle');
});

test('w5914 loop guard: one nudge per command per turn; another command is nudged; a new turn nudges again', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker('default');
  const nudges = () => texts(store, s.info.id).filter((x) => x.startsWith('Asked the agent for a route')).length;
  sessions.send(s.info.id, '#permcmd ls /x');
  await until(() => s.info.pendingPermissions.length === 1, 'the card after one nudge');
  assert.equal(nudges(), 1, 'the second ask of the same command went to a person, not to another nudge');
  s.decide(s.info.pendingPermissions[0].requestId, false);
  await until(() => s.info.status === 'idle', 'idle');
  // A new turn: the same command is nudged again first.
  sessions.send(s.info.id, '#permcmd ls /x');
  await until(() => s.info.pendingPermissions.length === 1, 'the card in the new turn');
  assert.equal(nudges(), 2);
  s.decide(s.info.pendingPermissions[0].requestId, false);
  await until(() => s.info.status === 'idle', 'idle');
  // Another command: its own nudge.
  sessions.send(s.info.id, '#permcmd ls /y');
  await until(() => s.info.pendingPermissions.length === 1, 'the card for another command');
  assert.equal(nudges(), 3);
  s.decide(s.info.pendingPermissions[0].requestId, false);
  await until(() => s.info.status === 'idle', 'idle');
});

test('w5914: an orchestrator is not nudged; its shell prompt asks a person as before', async (t) => {
  const { store, sessions, worker } = setup(t);
  const s = worker('default', 'orchestrator');
  sessions.send(s.info.id, '#perm');
  await until(() => s.info.pendingPermissions.length === 1, 'the card');
  assert.equal(s.info.pendingPermissions[0].reason, undefined);
  assert.equal(s.info.pendingPermissions[0].noRoute, undefined);
  assert.equal(texts(store, s.info.id).filter((x) => x.startsWith('Asked the agent for a route')).length, 0);
  s.decide(s.info.pendingPermissions[0].requestId, false);
  await until(() => s.info.status === 'idle', 'idle');
});

for (const from of ['human', 'orchestrator'] as const) {
  test(`w5914 card clearing: a message from ${from === 'human' ? 'a person' : 'an orchestrator'} denies the waiting shell command and its card goes`, async (t) => {
    const { store, sessions, worker } = setup(t);
    const s = worker('default');
    sessions.send(s.info.id, '#perm');
    await until(() => s.info.pendingPermissions.length === 1, 'the card');
    sessions.send(s.info.id, 'use Edit instead', from);
    await until(() => s.info.pendingPermissions.length === 0, 'the card cleared');
    await until(() => s.info.status === 'idle', 'idle');
    const denied = store.readTranscript(s.info.id).filter((e) => e.kind === 'tool_result').at(-1);
    assert.match(denied && 'text' in denied ? denied.text : '', /^Permission denied: \[FF Factory, w5914\]/);
  });
}

test('w5914 card clearing: a system notice does not answer the waiting command', async (t) => {
  const { sessions, worker } = setup(t);
  const s = worker('default');
  sessions.send(s.info.id, '#perm');
  await until(() => s.info.pendingPermissions.length === 1, 'the card');
  sessions.send(s.info.id, '[FF Factory] a notice', 'system');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.info.pendingPermissions.length, 1, 'still waiting for a person');
  s.decide(s.info.pendingPermissions[0].requestId, false);
  await until(() => s.info.status === 'idle', 'idle', 5000);
});

test('w5914 card clearing: a subagent command still waiting when the turn ends is denied and its card goes', async (t) => {
  const { sessions, worker } = setup(t);
  const s = worker('default');
  let raised = 0;
  sessions.events.on('permission', (x) => x === s && raised++);
  sessions.send(s.info.id, '#permidle');
  await until(() => raised === 1, 'the card for the subagent command');
  await until(() => s.info.status === 'idle' && s.info.pendingPermissions.length === 0, 'the turn ended and the card cleared');
});

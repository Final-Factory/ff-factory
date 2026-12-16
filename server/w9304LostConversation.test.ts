import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from './store.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { LOST_CONVERSATION, LOST_HEAL_EVERY_MS, SessionManager, lostConversationMark, setQueryForTesting } from './sessions.ts';
import { DAEMON_RUN_FIELDS, MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { handOffText, healMessages, unansweredMessages } from './conversationHeal.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, TranscriptEvent, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { startTestMachine } from './testMachine.ts';
import { useFakeVault } from './testVault.ts';

/**
 * w9304 (lothsahn, 2026-12-16): workers failed to resume with "Claude Code returned an error result: No conversation found
 * with session ID: <id>". Measured cause: the w8703 model move put workers that ran on agy (gemini-4-neon) back on opus at
 * their next start with the agy conversation id kept, and Claude Code was given it as --resume (portal journal, 2026-12-16
 * 18:11:07Z worker 38d24dd1 and 12:02:01Z worker 02272546, failing 4 s and 2 s later). The move no longer crosses engines
 * while a conversation is kept, and any lost conversation now starts again by itself in a fresh one, with a hand-off from
 * the transcript, at most once an hour per worker.
 */

useFakeVault();
// The scripted SDK, except that a resume of a conversation in `gone` fails the way Claude Code does when its store has no such id.
const gone = new Set<string>();
const fake = fakeQuery({ stepMs: 1 });
const resumed: (string | undefined)[] = [];
setQueryForTesting(((args: { prompt: never; options?: { resume?: string } }) => {
  const q = fake(args as never);
  const r = args.options?.resume;
  resumed.push(r);
  if (r && gone.has(r)) {
    const fail = async () => {
      throw new Error(`Claude Code returned an error result: No conversation found with session ID: ${r}`);
    };
    const g = q as unknown as Record<string | symbol, unknown>;
    g.next = fail;
    g[Symbol.asyncIterator] = () => g;
  }
  return q;
}) as never);

const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [
  { userId: 'ben', displayName: 'Ben', role: 'owner' },
  { ...LOTH, role: 'member' },
];

async function until(what: string, cond: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = tmpDir('ffsb-w9304-');
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'sonnet', 'fable'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  (agents.orchestrators as unknown as { d: { gatherMs: number } }).d.gatherMs = 50;
  agents.orchestrators.statusAskDelayMs = 3_600_000;
  const pc = await startTestMachine(machines, { sandboxes: ['alpha', 'beta'] });
  t.after(async () => {
    await pc.stop();
    agents.orchestrators.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    removeTmp(dir);
  });
  const call = async (info: SessionInfo, name: string, args: Record<string, unknown>) => {
    const tool = agents.orchestratorBelt(info).find((x) => x.name === name);
    if (!tool) throw new Error(`${info.title} has no ${name}`);
    const r = await tool.handler(args);
    return r.content.map((c) => c.text).join('\n');
  };
  return { store, agents, call, sessions, dispatcher: () => sessions.get(agents.dispatcherId).info };
}

const item = (id: string, by: Requester = LOTH): WorkItem => {
  const now = new Date().toISOString();
  return { id, title: `${id} work`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'queued', createdAt: now, updatedAt: now, sessionIds: [], overlaps: [], asks: 0, log: [] };
};
const idOf = (text: string) => text.match(/agent (\S+)/)?.[1] ?? '';
const replies = (store: Store, id: string) => store.readTranscript(id).filter((e) => e.kind === 'result').length;
const users = (store: Store, id: string) => store.readTranscript(id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text);

test('w9304: the message names the lost id; the loop guard heals one loss an hour, never the same id twice', () => {
  assert.equal(LOST_CONVERSATION.exec('Claude Code returned an error result: No conversation found with session ID: a8cffdba-bffd-4c79-95d5-c4aea0311dbd')?.[1], 'a8cffdba-bffd-4c79-95d5-c4aea0311dbd');
  assert.equal(LOST_CONVERSATION.test('Claude Code process exited with code 1'), false);
  const t0 = Date.parse('2026-12-16T18:11:11Z');
  const first = lostConversationMark(undefined, 'a', t0);
  assert.deepEqual(first, { id: 'a', at: '2026-12-16T18:11:11.000Z', heal: true });
  assert.equal(lostConversationMark(first, 'b', t0 + 5 * 60_000).heal, false, 'a second loss within the hour waits for a person');
  assert.equal(lostConversationMark(first, 'a', t0 + 2 * LOST_HEAL_EVERY_MS).heal, false, 'the same id is never healed twice');
  assert.equal(lostConversationMark(first, 'b', t0 + LOST_HEAL_EVERY_MS + 1).heal, true, 'an hour later it heals again');
  assert.ok((DAEMON_RUN_FIELDS as readonly string[]).includes('conversationLost'), "a machine's report carries the mark to the portal");
});

test('w9304: the hand-off quotes the end of the old conversation; the unanswered messages are the ones after its last result', () => {
  const ev = (e: Partial<TranscriptEvent> & { kind: TranscriptEvent['kind'] }, seq: number) => ({ seq, t: `2026-12-16T18:0${seq}:00Z`, ...e }) as TranscriptEvent;
  const events = [
    ev({ kind: 'user', text: 'Do w1.', from: 'orchestrator' }, 1),
    ev({ kind: 'assistant', text: 'Opened PR #12 for w1.' }, 2),
    ev({ kind: 'tool_use', toolUseId: 'x', name: 'Bash', input: { command: 'git push origin w1-fix', description: 'Push' } }, 3),
    ev({ kind: 'result', ok: true, text: '', costUsd: 0, turns: 1, durationMs: 1 }, 4),
    ev({ kind: 'user', text: '[unblocked] CI finished.', from: 'system', requestedBy: LOTH }, 5),
    ev({ kind: 'error', text: 'No conversation found with session ID: abc' }, 6),
    ev({ kind: 'user', text: 'Also check the docs.', from: 'human', requestedBy: LOTH }, 7),
  ];
  const un = unansweredMessages(events);
  assert.deepEqual(un.map((m) => m.text), ['[unblocked] CI finished.', 'Also check the docs.']);
  const h = handOffText({ machineId: 'lothdesktop', machineSandbox: 'agent8' }, 'abc', events, ['w1']);
  assert.match(h, /NEW conversation of the same agent on w1, in the same folder \(lothdesktop\/agent8/);
  assert.match(h, /Opened PR #12 for w1\./);
  assert.match(h, /Bash: git push origin w1-fix/);
  const sends = healMessages(h, un);
  assert.equal(sends.length, 2);
  assert.match(sends[0].text, /^\[FF Factory\] Handover \(w9304\)[\s\S]*--- The message you had not answered ---\n\[unblocked\] CI finished\.$/);
  assert.deepEqual(sends[0].requestedBy, LOTH, 'each goes as it was sent: its sender and person kept');
  assert.equal(sends[1].text, 'Also check the docs.');
  assert.match(healMessages(h, [])[0].text, /No message was waiting/);
});

test("w9304: a worker whose resume finds its conversation gone starts again by itself in a new one, with a hand-off and the message; a second loss within the hour waits for a person", async (t) => {
  const { store, sessions, call, dispatcher } = await setup(t);
  store.putWork(item('w1'));
  store.workSeq = Math.max(store.workSeq, 1);
  const a = idOf(await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look at it.', title: 'A look', work_id: 'w1' }));
  const s = sessions.get(a);
  await until('its first turn', () => s.info.status === 'idle' && replies(store, a) === 1);
  const lost = s.info.sdkSessionId!;
  s.stop();
  await until('stopped', () => !s.live && s.info.status === 'stopped');

  // Its runtime no longer has the conversation (as the agy id given to Claude Code by the w8703 move).
  gone.add(lost);
  sessions.send(a, '[unblocked] CI finished on your pull request.', 'system');
  await until('answered in a new conversation', () => s.info.status === 'idle' && replies(store, a) === 2);
  assert.notEqual(s.info.sdkSessionId, lost, 'a new conversation');
  assert.ok(s.info.sdkSessionId, 'which it resumes from now on');
  assert.deepEqual(s.info.conversationLost && { id: s.info.conversationLost.id, heal: s.info.conversationLost.heal }, { id: lost, heal: true });
  assert.equal(resumed.filter((r) => r === lost).length, 1, 'the lost id was asked for once, never again');
  const said = users(store, a);
  assert.match(said.at(-1)!, /^\[FF Factory\] Handover \(w9304\)[\s\S]*on w1, in the same folder \(pc\/alpha[\s\S]*--- The message you had not answered ---\n\[unblocked\] CI finished on your pull request\.$/);
  const log = JSON.stringify(store.work.get('w1')!.log);
  assert.match(log, /was lost; started again in a new conversation with a hand-off and 1 message\(s\) \(w9304\)/);
  assert.doesNotMatch(log, /failed/, 'no failure for the dispatcher to decide');

  // The loop guard: lost again within the hour (a config that loses every conversation): it is not started again by itself.
  const second = s.info.sdkSessionId!;
  s.stop();
  await until('stopped again', () => !s.live && s.info.status === 'stopped');
  gone.add(second);
  sessions.send(a, 'Anything new?', 'human', undefined, { requestedBy: LOTH });
  await until('the failure stands', () => s.info.status === 'error' && s.info.conversationLost?.id === second);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.info.status, 'error', 'not started again');
  assert.equal(s.info.conversationLost?.heal, false);
  assert.equal(s.info.sdkSessionId, undefined, 'the lost id is gone: its next message starts a new conversation');
  assert.match(JSON.stringify(store.work.get('w1')!.log), /failed: Claude Code returned an error result: No conversation found/, 'the dispatcher hears of it');
});

test('w9304 root cause: the w8703 move never takes a worker with a conversation to the other engine (gemini-4-neon on agy -> opus on Claude Code)', async (t) => {
  const { store, agents, sessions, call, dispatcher } = await setup(t);
  store.putWork(item('w1'));
  store.workSeq = Math.max(store.workSeq, 1);
  const a = idOf(await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look at it.', title: 'A look', work_id: 'w1' }));
  const s = sessions.get(a);
  await until('its first turn', () => s.info.status === 'idle' && replies(store, a) === 1);
  s.stop();
  await until('stopped', () => !s.live && s.info.status === 'stopped');
  // As 38d24dd1 was at 18:11:07Z: Auto started it on gemini-4-neon (w9135), recording opus as Auto's model, and its
  // sdkSessionId is its agy conversation's. Before the fix modelPlan moved it to opus here, with that id kept.
  Object.assign(s.info, { model: 'gemini-4-neon', modelAuto: 'opus' });
  assert.deepEqual(agents.modelMovesDue().map((d) => d.sessionId), [], 'it stays on gemini-4-neon, where its conversation is');
  // A worker with no conversation yet (its first start) may still start on either engine.
  const kept = s.info.sdkSessionId;
  delete s.info.sdkSessionId;
  (agents as unknown as { dueMemo?: unknown }).dueMemo = undefined;
  assert.deepEqual(agents.modelMovesDue().map((d) => [d.sessionId, d.from, d.to]), [[a, 'gemini-4-neon', 'opus']]);
  s.info.sdkSessionId = kept;
});

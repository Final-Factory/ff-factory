import { page } from './orchestratorsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from './store.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { startTestMachine } from './testMachine.ts';
import { useFakeVault } from './testVault.ts';

/**
 * w8703 (lothsahn, 2026-12-06: "Can we switch the workers to fable?", "When the model is switched on the UI it should affect
 * running workers too"): a person's default model reaches their running, idle and stopped workers. On a real test machine
 * (a Daemon and its AgentSessions, the scripted SDK): a live idle worker's process restarts on the model at its next
 * message, the message answered and the conversation kept; a stopped worker's next start (a CI or blocker unblock, a
 * check-in) is on the model; a model a person asked for and the dispatcher's start for nobody keep theirs; Auto moves it back.
 */

useFakeVault();
/** What Claude Code resolves each alias to (w11694): empty, the fake reports the name it was given. */
const versions: Record<string, string> = {};
const launched: (string | undefined)[] = [];
const fake = fakeQuery({ stepMs: 1, versions });
setQueryForTesting(((a: Parameters<typeof fake>[0]) => {
  launched.push(a.options?.model);
  return fake(a);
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
  const dir = tmpDir('ffsb-w8703-');
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'sonnet', 'fable'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: {
      maxSessions: 30,
      maxUnity: 2,
      maxSandboxes: 4,
      minFreeGB: 0,
      minFreeRamGB: 0,
    },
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
  const pc = await startTestMachine(machines, { sandboxes: ['alpha', 'beta', 'gamma'] });
  t.after(async () => {
    await pc.stop();
    agents.orchestrators.close();
    agents.close(); // w6152: Agents' timers stop before the folder goes (w5915: a release pass wrote into a removed transcript, ENOENT).
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    removeTmp(dir);
  });
  const call = async (info: SessionInfo, name: string, args: Record<string, unknown>) => {
    const tool = agents.orchestratorBelt(info).find((x) => x.name === name);
    if (!tool) throw new Error(`${info.title} has no ${name}`);
    const r = await tool.handler(args);
    return {
      text: r.content.map((c) => c.text).join('\n'),
      isError: !!r.isError,
    };
  };
  return { store, agents, call, sessions, pc, dispatcher: () => sessions.get(agents.dispatcherId).info };
}

const item = (id: string, by: Requester = LOTH): WorkItem => {
  const now = new Date().toISOString();
  return { id, title: `${id} work`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'queued', createdAt: now, updatedAt: now, sessionIds: [], overlaps: [], asks: 0, log: [] };
};
const idOf = (text: string) => text.match(/agent (\S+)/)?.[1] ?? '';
const replies = (store: Store, id: string) => store.readTranscript(id).filter((e) => e.kind === 'result').length;

test("w8703: a live idle worker restarts on its person's default model at its next message, between turns, the message answered and its conversation kept; Auto moves it back", async (t) => {
  const { store, agents, call, sessions, dispatcher } = await setup(t);
  store.putWork(item('w1'));
  store.workSeq = Math.max(store.workSeq, 1);
  const started = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look at it.', title: 'A look', work_id: 'w1' });
  assert.equal(started.isError, false, started.text);
  const id = idOf(started.text);
  const s = sessions.get(id);
  await until('its first turn done', () => s.info.status === 'idle' && s.live && replies(store, id) === 1);
  assert.equal(s.info.model, 'opus', 'Auto: config defaultModel');
  assert.equal(s.info.modelPinned, undefined);
  const sdk = s.info.sdkSessionId;
  assert.ok(sdk);
  assert.deepEqual(agents.modelMovesDue(), [], 'on Auto nothing moves');

  // Mid-turn it is never stopped: the message reaches the running process (the rule, asked directly).
  agents.setModelPref('lothsahn', 'claude', 'fable', page('Lothsahn'));
  const move = (over: Partial<SessionInfo>, live = true) => (agents as unknown as { modelMove(s: unknown): string | undefined }).modelMove({ info: { ...s.info, ...over }, live });
  assert.equal(move({ status: 'running' }), undefined, 'mid-turn: not moved');
  assert.equal(move({ backgroundTasks: 1 } as Partial<SessionInfo>), undefined, 'a background task: not moved');
  assert.equal(move({}, false), undefined, 'not live: nothing to stop (its next start takes the model)');
  assert.match(move({}) ?? '', /its process runs on opus and lothsahn's default model is fable \(w1\), so it restarts on fable before this turn \(w8703\)/);
  assert.deepEqual(agents.modelMovesDue().map((d) => [d.sessionId, d.from, d.to, d.person, d.requests]), [[id, 'opus', 'fable', 'lothsahn', ['w1']]]);

  sessions.send(id, 'Carry on with the second step.', 'orchestrator');
  await until('the message answered on fable', () => s.info.model === 'fable' && s.info.status === 'idle' && replies(store, id) === 2);
  assert.equal(s.info.sdkSessionId, sdk, 'the same conversation');
  assert.equal(s.info.modelAuto, 'opus', 'the model Auto gave it, for the way back');
  const said = store.readTranscript(id).filter((e) => e.kind === 'system').map((e) => e.text).join('\n');
  assert.match(said, /Its process stops and starts again on another model, its conversation kept: its process runs on opus and lothsahn's default model is fable/);
  assert.match(said, /Its process starts on fable \(was opus\), its conversation kept/);
  assert.equal(store.readTranscript(id).filter((e) => e.kind === 'result' && e.text === 'Echo: Carry on with the second step.').length, 1, 'the message was answered once');
  const sw = agents.modelSwitches.switches();
  assert.deepEqual(sw.map((r) => [r.sessionId, r.from, r.to, r.requests]), [[id, 'opus', 'fable', ['w1']]]);
  assert.ok(store.work.get('w1')!.log.some((l) => l.includes(`model switch (w8703): worker ${id} moved from opus to fable: lothsahn's default model is fable (w1); its conversation is kept`)), store.work.get('w1')!.log.join('\n'));
  assert.deepEqual(agents.modelMovesDue(), [], 'moved: nothing waits');

  // On the model already: its next message goes to the process it has.
  sessions.send(id, 'And the third.', 'orchestrator');
  await until('the third answered', () => s.info.status === 'idle' && replies(store, id) === 3);
  assert.equal(agents.modelSwitches.switches().length, 1, 'no second restart');

  // Back on Auto: the model Auto gave it.
  agents.setModelPref('lothsahn', 'claude', 'auto', page('Lothsahn'));
  assert.deepEqual(agents.modelMovesDue().map((d) => [d.from, d.to, d.person]), [['fable', 'opus', undefined]]);
  sessions.send(id, 'And the fourth.', 'orchestrator');
  await until('the fourth answered on opus', () => s.info.model === 'opus' && s.info.status === 'idle' && replies(store, id) === 4);
  assert.equal(s.info.modelAuto, undefined);
  assert.equal(s.info.sdkSessionId, sdk);
  assert.deepEqual(agents.modelSwitches.switches().map((r) => [r.from, r.to]), [['opus', 'fable'], ['fable', 'opus']]);
});

test("w8703: a stopped worker's next start is on its person's default model (an unblock, a check-in), whichever way the setting was written; Ben's worker keeps its own", async (t) => {
  const { store, agents, call, sessions, dispatcher } = await setup(t);
  store.putWork(item('w1'));
  store.putWork(item('w2', { userId: 'ben', displayName: 'Ben' }));
  store.workSeq = Math.max(store.workSeq, 2);
  const a = idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look at it.', title: 'A look', work_id: 'w1' })).text);
  const b = idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Look at it.', title: 'Another look', work_id: 'w2' })).text);
  const sa = sessions.get(a);
  const sb = sessions.get(b);
  await until('both first turns done', () => [sa, sb].every((s) => s.info.status === 'idle') && replies(store, a) === 1 && replies(store, b) === 1);
  const sdk = sa.info.sdkSessionId;
  sa.stop();
  sb.stop();
  await until('both stopped', () => !sa.live && !sb.live && sa.info.status === 'stopped' && sb.info.status === 'stopped');
  // The Settings page writes the same record set_default_model does (POST /api/settings > Agents.setModelPref); the rule
  // reads the record at each start, so the stored value alone is enough.
  store.putSettings({ model: { lothsahn: 'sonnet' } });
  assert.deepEqual(agents.modelMovesDue().map((d) => [d.sessionId, d.to]), [[a, 'sonnet']], "lothsahn's worker only");
  sessions.send(a, '[unblocked] CI finished on your pull request.', 'system');
  sessions.send(b, '[unblocked] CI finished on your pull request.', 'system');
  await until('both answered', () => [sa, sb].every((s) => s.info.status === 'idle') && replies(store, a) === 2 && replies(store, b) === 2);
  assert.equal(sa.info.model, 'sonnet', "lothsahn's worker came back on his default model");
  assert.equal(sa.info.sdkSessionId, sdk, 'its conversation kept');
  assert.equal(sb.info.model, 'opus', "Ben's worker: his own setting (Auto)");
  assert.deepEqual(agents.modelSwitches.switches().map((r) => [r.sessionId, r.from, r.to]), [[a, 'opus', 'sonnet']]);
  assert.doesNotMatch(store.readTranscript(a).filter((e) => e.kind === 'system').map((e) => e.text).join('\n'), /stops and starts again/, 'no restart of its own: the start it had anyway');
});

test('w8703: a model a person asked for, and the dispatcher\'s start for nobody under someone else\'s change, keep theirs; a worker from before the pin was recorded is read from its start line', async (t) => {
  const { store, agents, call, sessions, dispatcher } = await setup(t);
  store.putWork(item('w1'));
  store.putWork(item('w2'));
  store.workSeq = Math.max(store.workSeq, 2);
  const asked = idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look at it.', title: 'A look', work_id: 'w1', model: 'sonnet', model_reason: 'asked: "run this one on Sonnet"' })).text);
  const nobody = idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Restart the stuck editor.', title: 'Unstick the editor', for_user: 'ben' })).text);
  const old = idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/gamma', prompt: 'Look at it.', title: 'A third look', work_id: 'w2', model: 'sonnet', model_reason: 'asked: "Sonnet here too"' })).text);
  const all = [asked, nobody, old].map((id) => sessions.get(id));
  await until('first turns done', () => all.every((s) => s.info.status === 'idle' && replies(store, s.info.id) === 1));
  assert.equal(all[0].info.modelPinned, 'asked');
  // w8744: the system payer's start for nobody is no longer pinned to Auto (it took Ben's setting at the start); with no
  // request in hand it follows nobody's change.
  assert.equal(all[1].info.modelPinned, undefined);
  // As a worker from before w8703: no pin on its record, its start line on the request says "asked:".
  delete all[2].info.modelPinned;
  assert.ok(store.work.get('w2')!.log.some((l) => l.includes(`started worker ${old} `) && l.includes('(asked:')), store.work.get('w2')!.log.join('\n'));
  agents.setModelPref('lothsahn', 'claude', 'fable', page('Lothsahn'));
  // w8744: Ben's own change would move the start for nobody too (its request bills to Ben, the system payer), so only
  // lothsahn's changes here.
  assert.deepEqual(agents.modelMovesDue(), [], 'none of the three moves');
  for (const s of all) sessions.send(s.info.id, 'Carry on.', 'orchestrator');
  await until('second turns done', () => all.every((s) => s.info.status === 'idle' && replies(store, s.info.id) === 2));
  assert.deepEqual(all.map((s) => s.info.model), ['sonnet', 'opus', 'sonnet']);
  assert.equal(agents.modelSwitches.switches().length, 0);
  // A new worker for lothsahn starts on fable and remembers Auto's model for the way back.
  for (const s of all) sessions.remove(s.info.id);
  store.putWork(item('w3'));
  store.workSeq = Math.max(store.workSeq, 3);
  const fresh = sessions.get(idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look at it.', title: 'A fourth look', work_id: 'w3' })).text));
  assert.equal(fresh.info.model, 'fable');
  assert.equal(fresh.info.modelAuto, 'opus');
  assert.equal(agents.modelSwitches.switches().length, 0, 'a first start is no switch');
});

test('w8703 review: a start in flight is not renamed, a closed request moves nobody, a night holds the move without holding compaction, and one person\'s change does not retry another\'s worker', async (t) => {
  const { store, agents, call, sessions, dispatcher } = await setup(t);
  store.putWork(item('w1'));
  store.putWork(item('w2', { userId: 'ben', displayName: 'Ben' }));
  store.workSeq = Math.max(store.workSeq, 2);
  const a = idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look at it.', title: 'A look', work_id: 'w1' })).text);
  const b = idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Look at it.', title: 'Another look', work_id: 'w2' })).text);
  const sa = sessions.get(a);
  const sb = sessions.get(b);
  await until('both first turns done', () => [sa, sb].every((s) => s.info.status === 'idle') && replies(store, a) === 1 && replies(store, b) === 1);
  const inner = agents as unknown as { modelMove(s: unknown, ask?: boolean): string | undefined; modelTried: Map<string, string>; machines: { longRunOf(id: string, session: string): string | undefined } };

  // Finding 1: the default changes while a stopped worker's start is in flight. The second message reaches the process
  // the first one started (on opus): no switch is logged for it, and the worker moves at its next turn instead.
  sa.stop();
  await until('stopped', () => !sa.live && sa.info.status === 'stopped');
  sessions.send(a, 'One.', 'system');
  agents.setModelPref('lothsahn', 'claude', 'fable', page('Lothsahn'));
  sessions.send(a, 'Two.', 'system');
  await until('both answered', () => sa.info.status === 'idle' && sa.live && store.readTranscript(a).filter((e) => e.kind === 'result' && /^Echo: (One|Two)\./.test(e.text ?? '')).length === 2);
  if (sa.info.model === 'opus') {
    assert.deepEqual(agents.modelSwitches.switches(), [], 'no switch logged for a process that kept its model');
    assert.equal(inner.modelTried.has(a), false, 'and it is not marked tried');
    sessions.send(a, 'Three.', 'system');
    await until('moved at its next turn', () => sa.info.model === 'fable' && sa.info.status === 'idle' && store.readTranscript(a).some((e) => e.kind === 'result' && e.text === 'Echo: Three.'));
  }
  // (Had the second message waited for the first turn's end instead, it moved then: either way it is on fable now, once.)
  assert.equal(sa.info.model, 'fable');
  assert.deepEqual(agents.modelSwitches.switches().map((r) => [r.sessionId, r.from, r.to]), [[a, 'opus', 'fable']]);
  for (const n of ['One', 'Two']) assert.equal(store.readTranscript(a).filter((e) => e.kind === 'result' && e.text === `Echo: ${n}.`).length, 1, `${n} answered once`);

  // A model its account cannot run: its new process reports another one. It is not restarted for the same model again.
  sa.info.model = 'claude-opus-5-5';
  assert.equal(inner.modelMove(sa), undefined, 'tried already');
  assert.deepEqual(agents.modelMovesDue(), []);
  // Finding 4: Ben's change leaves that mark; lothsahn's own next change asks his worker again.
  agents.setModelPref('ben', 'claude', 'sonnet', page('Ben'));
  assert.equal(inner.modelTried.get(a), 'fable', "another person's change retries nothing of his");
  assert.deepEqual(agents.modelMovesDue().map((d) => [d.sessionId, d.to, d.owner]), [[b, 'sonnet', 'ben']], "Ben's worker only");
  agents.setModelPref('ben', 'claude', 'auto', page('Ben'));
  agents.setModelPref('lothsahn', 'claude', 'sonnet', page('Lothsahn'));
  assert.equal(inner.modelTried.has(a), false);
  assert.match(inner.modelMove(sa) ?? '', /restarts on sonnet before this turn/);

  // Finding 3: a night under it holds the move (w8417) and says so; compaction is not told a move is coming.
  const night = t.mock.method(inner.machines, 'longRunOf', () => 'night-run, 2 h');
  assert.equal(inner.modelMove(sa), undefined, 'not stopped under a night');
  assert.equal(inner.modelMove(sa, true), undefined, 'and compaction does not wait for it');
  (agents as unknown as { dueMemo: unknown }).dueMemo = undefined; // the list is kept 5 s for system_status
  assert.deepEqual(agents.modelMovesDue().map((d) => d.wait), ['a night runs under it: after it (w8417)']);
  night.mock.restore();
  (agents as unknown as { dueMemo: unknown }).dueMemo = undefined;

  // Finding 2: its request closed. A worker with no open request in hand follows nobody.
  store.putWork({ ...store.work.get('w1')!, status: 'done' });
  (agents as unknown as { dueMemo: unknown }).dueMemo = undefined;
  assert.deepEqual(agents.modelMovesDue(), [], 'a closed request moves nobody');
  assert.equal(inner.modelMove(sa), undefined);
});

test("w8742: back on Auto, a worker whose model came from a default follows it (one from before modelAuto was kept, one a dispatcher named on a stale default); an asked-for one keeps its model", async (t) => {
  const { store, agents, call, sessions, dispatcher } = await setup(t);
  for (const w of ['w1', 'w2', 'w3']) store.putWork(item(w));
  store.workSeq = Math.max(store.workSeq, 3);
  agents.setModelPref('lothsahn', 'claude', 'fable', page('Lothsahn'));
  const old = idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look at it.', title: 'A look', work_id: 'w1' })).text);
  const asked = idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Look at it.', title: 'Another look', work_id: 'w2', model: 'fable', model_reason: 'asked: "Fable for this one"' })).text);
  const all = [old, asked].map((id) => sessions.get(id));
  await until('first turns done', () => all.every((s) => s.info.status === 'idle' && replies(store, s.info.id) === 1));
  assert.deepEqual(all.map((s) => s.info.model), ['fable', 'fable']);
  // As a worker started before w8703 kept the model Auto gives: no modelAuto, its start line says the default put it there.
  delete all[0].info.modelAuto;
  assert.ok(store.work.get('w1')!.log.some((l) => l.includes(`started worker ${old} `) && l.includes("on fable (default list: fable; Lothsahn's default model)")), store.work.get('w1')!.log.join('\n'));

  agents.setModelPref('lothsahn', 'claude', 'auto', page('Lothsahn'));
  // The dispatcher names fable from a stale copy of the default: the start reads the default now, and it is Auto.
  const stale = await call(dispatcher(), 'start_agent', { sandbox: 'pc/gamma', prompt: 'Look at it.', title: 'A third look', work_id: 'w3', model: 'fable', model_reason: "lothsahn's default model" });
  assert.equal(stale.isError, false, stale.text);
  assert.match(stale.text, /on opus \(not fable: the person's default is Auto now\)/);
  const fresh = sessions.get(idOf(stale.text));
  assert.equal(fresh.info.model, 'opus');
  assert.equal(fresh.info.modelPinned, undefined);

  assert.deepEqual(agents.modelMovesDue().map((d) => [d.sessionId, d.from, d.to]), [[old, 'fable', 'opus']], 'the asked-for worker stays');
  for (const s of all) sessions.send(s.info.id, 'Carry on.', 'orchestrator');
  await until('second turns done', () => all.every((s) => s.info.status === 'idle' && replies(store, s.info.id) === 2));
  assert.deepEqual(all.map((s) => s.info.model), ['opus', 'fable']);
  assert.deepEqual(agents.modelMovesDue(), [], 'moved once; the start line does not move it again');
});

test("w9491: a worker on Gemini whose sign-in the weekly cap holds moves to Claude before its next turn, pinned or not, in a new conversation that opens with a hand-off", async (t) => {
  const { store, agents, call, sessions, pc, dispatcher } = await setup(t);
  store.putWork(item('w1'));
  store.workSeq = Math.max(store.workSeq, 1);
  const id = idOf((await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look at it.', title: 'A look', work_id: 'w1', model: 'sonnet', model_reason: 'asked: "Sonnet"' })).text);
  const s = sessions.get(id);
  await until('its first turn done', () => s.info.status === 'idle' && s.live && replies(store, id) === 1);
  const sdk = s.info.sdkSessionId;
  assert.ok(sdk);
  // As if it ran on Gemini (the fake SDK answers either way): a person asked for that model; the daemon's record says so too.
  s.info.model = 'gemini-4-neon';
  (pc.daemon as unknown as { entries: Map<string, { s: { info: SessionInfo } }> }).entries.get(id)!.s.info.model = 'gemini-4-neon';
  assert.equal(s.info.modelPinned, 'asked');
  const move = () => (agents as unknown as { modelMove(s: unknown): string | undefined }).modelMove({ info: s.info, live: true });
  assert.equal(move(), undefined, 'no cap hold: a pinned model stays');
  let held: string | undefined;
  agents.agyCapHeldFor = () => held;
  assert.equal(move(), undefined, 'the cap free: stays');
  held = "agy-ben: Gemini held for its owner's own use until 2026-12-20 00:00 UTC: Gemini weekly 81% used, at or over the portal's 80% cap (w9491)";
  assert.match(move() ?? '', /Gemini is held by the portal's weekly cap/);
  assert.equal((agents as unknown as { modelMove(s: unknown): string | undefined }).modelMove({ info: { ...s.info, status: 'running' }, live: true }), undefined, 'mid-turn: its turn ends on Gemini');

  sessions.send(id, 'Carry on.', 'orchestrator');
  await until('answered on Claude', () => s.info.model === 'opus' && s.info.status === 'idle' && replies(store, id) === 2);
  assert.notEqual(s.info.sdkSessionId, sdk, 'a new conversation: Claude cannot resume a Gemini one');
  const said = store.readTranscript(id).filter((e) => e.kind === 'system').map((e) => e.text).join('\n');
  assert.match(said, /stops and starts again on another model, in a new conversation opened with a hand-off/);
  assert.match(said, /Its process starts on opus \(was gemini-4-neon\), in a new conversation opened with a hand-off/);
  // What the new process was handed: the scripted SDK echoes its prompt.
  const opened = store.readTranscript(id).filter((e) => e.kind === 'result').map((e) => e.text).join('\n');
  assert.match(opened, /Handover \(w9491\): the Google account your Gemini runs on reached the portal's weekly Gemini cap/);
  assert.match(opened, /Carry on\./);
  assert.ok(store.work.get('w1')!.log.some((l) => /model switch \(w8703\): worker \S+ moved from gemini-4-neon to opus: Gemini is held by the portal's weekly cap/.test(l)), store.work.get('w1')!.log.join('\n'));
  // On Claude now: the cap has nothing more to move.
  assert.equal(move(), undefined);
});

test('w11694: a worker resumed after a new version came out runs on it, its conversation kept; one started on an id a person named keeps that id', async (t) => {
  Object.assign(versions, { opus: 'claude-opus-5-5' });
  t.after(() => delete versions.opus);
  const { store, call, sessions, dispatcher } = await setup(t);
  store.putWork(item('w1'));
  store.putWork(item('w2'));
  store.workSeq = Math.max(store.workSeq, 2);
  const start = async (args: Record<string, unknown>) => {
    const r = await call(dispatcher(), 'start_agent', { prompt: 'Look at it.', title: 'A look', ...args });
    assert.equal(r.isError, false, r.text);
    return idOf(r.text);
  };
  const a = await start({ sandbox: 'pc/alpha', work_id: 'w1' });
  const b = await start({ sandbox: 'pc/beta', work_id: 'w2', model: 'claude-opus-5-5', model_reason: 'asked: "keep this one on 5.5"' });
  const [sa, sb] = [sessions.get(a), sessions.get(b)];
  await until('both first turns done', () => [sa, sb].every((s) => s.info.status === 'idle') && replies(store, a) === 1 && replies(store, b) === 1);
  assert.equal(sa.info.activeModel, 'claude-opus-5-5', 'the version that answered');
  assert.equal(sa.info.model, 'opus', 'the name it was asked for, not the id its process reported');
  assert.equal(sb.info.model, 'claude-opus-5-5');
  const sdk = sa.info.sdkSessionId;
  sa.stop();
  sb.stop();
  await until('both stopped', () => !sa.live && !sb.live && sa.info.status === 'stopped' && sb.info.status === 'stopped');

  versions.opus = 'claude-opus-5-6';
  launched.length = 0;
  sessions.send(a, '[unblocked] CI finished on your pull request.', 'system');
  await until('the first answered', () => sa.info.status === 'idle' && replies(store, a) === 2);
  sessions.send(b, '[unblocked] CI finished on your pull request.', 'system');
  await until('the second answered', () => sb.info.status === 'idle' && replies(store, b) === 2);
  assert.deepEqual(launched, ['opus', 'claude-opus-5-5']);
  assert.equal(sa.info.activeModel, 'claude-opus-5-6', 'resumed on the latest version');
  assert.equal(sa.info.sdkSessionId, sdk, 'its conversation kept');
  assert.equal(sb.info.activeModel, 'claude-opus-5-5', 'the version the person named');
});

test('w11694: at boot the saved sessions go back to aliases once: a worker its process put on an id moves, the dispatcher on the config id and a second boot change nothing', async (t) => {
  const { store, agents, sessions } = await setup(t);
  assert.equal(store.settings.sessionModelsUnversioned, true, 'the first boot did it');
  const base = sessions.get(agents.dispatcherId).info;
  const w = { ...base, id: 'w-old', kind: 'worker', status: 'stopped', orchestratorRole: undefined, model: 'claude-opus-5-5' } as SessionInfo;
  store.sessions.set(w.id, w);
  const boot = agents as unknown as { unversionOnce(): void; cfg: Config };
  boot.unversionOnce();
  assert.equal(w.model, 'claude-opus-5-5', 'done already: an id set since stays');
  store.putSettings({ sessionModelsUnversioned: false });
  boot.cfg.orchestrator.model = 'claude-opus-5-5';
  base.model = 'claude-opus-5-5';
  boot.unversionOnce();
  assert.equal(w.model, 'opus');
  assert.equal(base.model, 'claude-opus-5-5', "the config's own id is someone's choice");
  assert.equal(store.settings.sessionModelsUnversioned, true);
});

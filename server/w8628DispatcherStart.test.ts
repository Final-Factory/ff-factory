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
import type { Requester, SessionInfo, UserInfo } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { startTestMachine } from './testMachine.ts';
import { useFakeVault } from './testVault.ts';

/**
 * w8628: the model a dispatcher's start_agent gives a worker. Work nobody asked for (no request, on the system payer, as
 * the dispatcher's brief says for a restart or a stuck editor) stays on Auto (config defaultModel) even when the system
 * payer picked a Default model for their own work; a start for a person takes that person's setting, over a "small:" pick.
 */

useFakeVault();
setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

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
  const dir = tmpDir('ffsb-w8628-');
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'fable', 'sonnet', 'haiku'],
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
  const pc = await startTestMachine(machines, { sandboxes: ['alpha', 'beta'] });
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
  return { store, agents, call, sessions, dispatcher: () => sessions.get(agents.dispatcherId).info };
}

test("w8628, w8744: the dispatcher's start with no request, on the system payer, takes the system payer's default; a start for a person takes theirs over a small: pick", async (t) => {
  const { store, call, sessions, dispatcher } = await setup(t);
  store.putSettings({ model: { ben: 'fable', lothsahn: 'sonnet' } });
  const payer = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Restart the stuck editor.', title: 'Unstick the editor', for_user: 'ben' });
  assert.equal(payer.isError, false, payer.text);
  const id = payer.text.match(/agent (\S+)/)?.[1];
  assert.ok(id, payer.text);
  assert.equal(sessions.get(id!).info.model, 'fable', "w8744: the system payer's start takes the system payer's own default");
  const now = new Date().toISOString();
  store.putWork({ id: 'w1', title: 'A look for lothsahn', brief: 'Look at it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [], humanAsked: true, status: 'queued', createdAt: now, updatedAt: now, sessionIds: [], overlaps: [], asks: 0, log: [] });
  store.workSeq = Math.max(store.workSeq, 1);
  const loth = await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Look at it.', title: 'A look', work_id: 'w1', model: 'haiku', model_reason: 'small: one lookup' });
  assert.equal(loth.isError, false, loth.text);
  const lid = loth.text.match(/agent (\S+)/)?.[1];
  assert.equal(sessions.get(lid!).info.model, 'sonnet', "lothsahn's default replaces the dispatcher's small: pick");
});

test("w8888: a start on the person's default reads it when the worker starts, not when start_agent began (a change in between wins)", async (t) => {
  const { store, agents, call, sessions, dispatcher } = await setup(t);
  const now = new Date().toISOString();
  for (const id of ['w1', 'w2']) store.putWork({ id, title: `Work ${id}`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [], humanAsked: true, status: 'queued', createdAt: now, updatedAt: now, sessionIds: [], overlaps: [], asks: 0, log: [] });
  store.workSeq = Math.max(store.workSeq, 2);
  // The setting changes while start_agent places the worker (on 2026-12-07 a light folder took 55 s to make).
  const inner = agents as unknown as { sharedSandboxProblem: (...x: unknown[]) => unknown };
  const real = inner.sharedSandboxProblem.bind(agents);
  let next: Record<string, string> | undefined;
  inner.sharedSandboxProblem = (...x: unknown[]) => {
    if (next) store.putSettings({ model: next });
    return real(...x);
  };

  store.putSettings({ model: { lothsahn: 'fable' } });
  next = {};
  const toAuto = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it.', title: 'One', work_id: 'w1', model: 'fable', model_reason: "lothsahn's default model" });
  assert.equal(toAuto.isError, false, toAuto.text);
  const a = toAuto.text.match(/agent (\S+)/)?.[1];
  assert.equal(sessions.get(a!).info.model, 'opus', 'set back to Auto during the start: the worker starts on Auto, not the stale fable');
  assert.match(toAuto.text, /on opus \(Lothsahn's default model is Auto now\)/);
  assert.ok(store.work.get('w1')!.log.some((l) => /on opus \(Lothsahn's default model is Auto now\)/.test(l)), 'the request log says the model it really started on');

  next = { lothsahn: 'sonnet' };
  store.putSettings({ model: {} });
  const toSonnet = await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Do it.', title: 'Two', work_id: 'w2' });
  assert.equal(toSonnet.isError, false, toSonnet.text);
  const b = toSonnet.text.match(/agent (\S+)/)?.[1];
  assert.equal(sessions.get(b!).info.model, 'sonnet', 'a default picked during the start applies to it');
  assert.equal(sessions.get(b!).info.modelAuto, 'opus', 'and a return to Auto moves it back');
  assert.match(toSonnet.text, /on sonnet \(Lothsahn's default model\)/);
});

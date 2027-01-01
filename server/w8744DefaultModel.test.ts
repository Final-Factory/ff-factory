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
import type { Requester, SessionInfo, UserInfo } from '../shared/types.ts';
import fs from 'node:fs';
import { pruneRetiredConfig, withDefaults } from './config.ts';
import { autoWorkerModel } from './workerModel.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { startTestMachine } from './testMachine.ts';
import { useFakeVault } from './testVault.ts';

/**
 * w8744 (lothsahn, 2026-12-06: "I changed the default in the portal UI. Why did that not update?"): his Settings change to
 * Auto saved and placement read it, but the dispatcher passed model "fable" with model_reason "lothsahn's default model", a
 * copy from its context, and start_agent took it. One per-person setting: the Settings page (setModelPref, as POST
 * /api/settings calls it) is what the next placement uses; under Auto an orchestrator names another model only on "small:"
 * (sonnet, haiku) or "asked:"; work billed to a person (vault.unattributed's payer, the system payer) takes their setting.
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
  const dir = tmpDir('ffsb-w8744-');
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'sonnet', 'haiku', 'fable'],
    defaultModel: 'auto',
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
  const work = (id: string, extra: Record<string, unknown> = {}) => {
    const now = new Date().toISOString();
    store.putWork({ id, title: `Work ${id}`, brief: 'Look at it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [], humanAsked: true, status: 'queued', createdAt: now, updatedAt: now, sessionIds: [], overlaps: [], asks: 0, log: [], ...extra } as never);
    store.workSeq = Math.max(store.workSeq, Number(id.slice(1)));
  };
  return { store, agents, call, work, sessions, dispatcher: () => sessions.get(agents.dispatcherId).info };
}


const started = (text: string) => text.match(/agent (\S+)/)?.[1];

test('w8744: a Settings change of a person\'s default model is what the next placement uses; a stale copy from the dispatcher is refused', async (t) => {
  const { agents, call, work, sessions, dispatcher } = await setup(t);
  agents.setModelPref('lothsahn', 'claude', 'fable', page('Lothsahn'));
  work('w1');
  const onFable = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look.', title: 'A look', work_id: 'w1' });
  assert.equal(onFable.isError, false, onFable.text);
  assert.equal(sessions.get(started(onFable.text)!).info.model, 'fable');
  assert.match(onFable.text, /on fable \(default list: fable; Lothsahn's default model\)/);

  // The Settings page's select (POST /api/settings) sets him back to Auto; the dispatcher still has "fable" in its notes.
  agents.setModelPref('lothsahn', 'claude', 'auto', page('Lothsahn'));
  work('w2');
  // w8742 starts a stale "default model" copy on Auto; any other reason without small: or asked: is refused (w8744).
  const other = await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Look.', title: 'Another look', work_id: 'w2', model: 'fable', model_reason: 'a hard bug' });
  assert.equal(other.isError, true, other.text);
  assert.match(other.text, /Lothsahn's default model is Auto now/);
  const auto = await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Look.', title: 'Another look', work_id: 'w2', model: 'fable', model_reason: "lothsahn's default model" });
  assert.equal(auto.isError, false, auto.text);
  assert.equal(sessions.get(started(auto.text)!).info.model, 'opus', 'Auto starts a worker on Opus');
});

test('w8744: under Auto an orchestrator names another model only on "small:" (sonnet, haiku) or the person\'s "asked:" words', async (t) => {
  const { call, work, sessions, dispatcher } = await setup(t);
  work('w1');
  const smallFable = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look.', title: 'A look', work_id: 'w1', model: 'fable', model_reason: 'small: one file' });
  assert.equal(smallFable.isError, true, 'small: is for sonnet and haiku');
  const small = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look.', title: 'A look', work_id: 'w1', model: 'sonnet', model_reason: 'small: one doc file' });
  assert.equal(small.isError, false, small.text);
  assert.equal(sessions.get(started(small.text)!).info.model, 'sonnet');
  work('w2');
  const asked = await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Look.', title: 'Another look', work_id: 'w2', model: 'fable', model_reason: 'asked: lothsahn: "run this one on fable"' });
  assert.equal(asked.isError, false, asked.text);
  assert.equal(sessions.get(started(asked.text)!).info.model, 'fable');
});

test("w8744: work billed to a person takes that person's own default model: FFBox work on vault.unattributed's payer, and the system payer's start for nobody", async (t) => {
  const { store, call, work, sessions, dispatcher } = await setup(t);
  store.putSettings({ model: { ben: 'sonnet', lothsahn: 'fable' } });
  work('w1', { requestedBy: { userId: 'ben', displayName: 'Ben' }, unattributed: true, source: { kind: 'ffbox-crash' } });
  const ffbox = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Look.', title: 'A crash', work_id: 'w1' });
  assert.equal(ffbox.isError, false, ffbox.text);
  assert.equal(sessions.get(started(ffbox.text)!).info.model, 'fable', "FFBox work bills to lothsahn (vault.unattributed.ffbox): his default, not the filer's");
  const payer = await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Restart the stuck editor.', title: 'Unstick the editor', for_user: 'ben' });
  assert.equal(payer.isError, false, payer.text);
  assert.equal(sessions.get(started(payer.text)!).info.model, 'sonnet', "the system payer's start: Ben's own default");
});

test('w8744: the portal-wide default is Auto: the shipped default, and config.json\'s "opus" is rewritten to "auto"; a rig\'s own model stays', () => {
  assert.equal(withDefaults({}).defaultModel, 'auto');
  assert.equal(autoWorkerModel(withDefaults({})), 'opus');
  assert.equal(autoWorkerModel({ defaultModel: 'haiku' }), 'haiku');
  const dir = tmpDir('ffsb-w8744-cfg-');
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ defaultModel: 'opus', models: ['opus'] }));
    assert.deepEqual(pruneRetiredConfig(file).model, { from: 'opus', to: 'auto' });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).defaultModel, 'auto');
    assert.equal(JSON.parse(fs.readFileSync(`${file}.prev`, 'utf8')).defaultModel, 'opus');
    fs.writeFileSync(file, JSON.stringify({ defaultModel: 'haiku' }));
    assert.equal(pruneRetiredConfig(file).model, undefined);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).defaultModel, 'haiku');
  } finally {
    removeTmp(dir);
  }
});

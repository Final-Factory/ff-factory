import { test } from 'node:test';
import assert from 'node:assert/strict';
import { twoSandboxes } from './machineSandboxesTestKit.ts';
import type { SessionManager } from './sessions.ts';
import type { WorkItem } from '../shared/types.ts';

/**
 * The model a worker starts on (w8628): its person's Default model (Settings, "Claude pool") when they picked one, else
 * config defaultModel (Auto); a model the start names (a person's choice, or a moved worker's own) is kept.
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 */
test("w8628, w8744: a worker starts on its person's default model; Auto and work for nobody on defaultModel; unattributed work on its payer's; a named model is kept", async (t) => {
  const { store, agents } = await twoSandboxes(t);
  const cfg = { defaultModel: 'opus' }; // machineSandboxesTestKit's config
  store.putSettings({ model: { lothsahn: 'sonnet' } });
  const loth = agents.startWorker({ sandbox: 'pc/sb1', prompt: 'work', from: 'orchestrator', requestedBy: { userId: 'Lothsahn', displayName: 'Lothsahn' } });
  assert.equal(loth.info.model, 'sonnet', "lothsahn's pick");
  const ben = agents.startWorker({ sandbox: 'pc/sb2', prompt: 'work', from: 'orchestrator', requestedBy: { userId: 'ben', displayName: 'Ben' } });
  assert.equal(ben.info.model, cfg.defaultModel, "Ben's Auto: today's default");
  (agents as unknown as { sessions: SessionManager }).sessions.remove(loth.info.id);
  (agents as unknown as { sessions: SessionManager }).sessions.remove(ben.info.id);
  const named = agents.startWorker({ sandbox: 'pc/sb1', prompt: 'work', model: 'haiku', from: 'human', requestedBy: { userId: 'lothsahn', displayName: 'Lothsahn' } });
  assert.equal(named.info.model, 'haiku', 'a model the start names is kept');
  assert.equal(named.info.modelPinned, 'asked', "w8703: a person's own start naming another model keeps it when their default changes");
  assert.equal(loth.info.modelAuto, 'opus', 'w8703: a start on the default model remembers the model Auto gives');
  assert.equal(ben.info.modelAuto, undefined);
  const nobody = agents.startWorker({ sandbox: 'pc/sb2', prompt: 'work', from: 'orchestrator' });
  assert.equal(nobody.info.model, cfg.defaultModel, 'work nobody asked for: Auto');
  (agents as unknown as { sessions: SessionManager }).sessions.remove(named.info.id);
  (agents as unknown as { sessions: SessionManager }).sessions.remove(nobody.info.id);
  // w8744: intake work filed under the system payer (Ben) takes the setting of the person it bills to (vault.unattributed's
  // intake, lothsahn), not Ben's fable; a request that runs for lothsahn takes theirs
  store.putSettings({ model: { lothsahn: 'sonnet', ben: 'fable' } });
  const now = new Date().toISOString();
  const BEN = { userId: 'ben', displayName: 'Ben' };
  const item = (id: string, extra: Partial<WorkItem>): WorkItem => ({ id, title: `${id} work`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: BEN, requesters: [], humanAsked: false, status: 'active', createdAt: now, updatedAt: now, sessionIds: [], overlaps: [], asks: 0, log: [], ...extra });
  store.putWork(item('w9001', { unattributed: true, source: { kind: 'intake', untrusted: true } as never }));
  store.putWork(item('w9002', { runsFor: { userId: 'lothsahn', displayName: 'Lothsahn', at: now, why: 'took it over' } }));
  const intake = agents.startWorker({ sandbox: 'pc/sb1', prompt: 'work', from: 'orchestrator', requestedBy: BEN, workId: 'w9001' });
  assert.equal(intake.info.model, 'sonnet', "intake work: its payer lothsahn's pick, not the filer's");
  const taken = agents.startWorker({ sandbox: 'pc/sb2', prompt: 'work', from: 'orchestrator', requestedBy: BEN, workId: 'w9002' });
  assert.equal(taken.info.model, 'sonnet', 'a request that runs for lothsahn: their pick');
  (agents as unknown as { sessions: SessionManager }).sessions.remove(intake.info.id);
  const benOwn = agents.startWorker({ sandbox: 'pc/sb1', prompt: 'work', from: 'orchestrator', requestedBy: BEN });
  assert.equal(benOwn.info.model, 'fable', "Ben's own work: his pick");
  (agents as unknown as { sessions: SessionManager }).sessions.remove(taken.info.id);
  (agents as unknown as { sessions: SessionManager }).sessions.remove(benOwn.info.id);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { twoSandboxes } from './machineSandboxesTestKit.ts';

/**
 * The model a worker starts on (w8628): its person's Default model (Settings, "Claude pool") when they picked one, else
 * config defaultModel (Auto); a model the start names (a person's choice, or a moved worker's own) is kept.
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 */
test("w8628: a worker starts on its person's default model; Auto and work for nobody on defaultModel; a named model is kept", async (t) => {
  const { store, agents } = await twoSandboxes(t);
  const cfg = { defaultModel: 'opus' }; // machineSandboxesTestKit's config
  store.putSettings({ model: { lothsahn: 'sonnet' } });
  const loth = agents.startWorker({ sandbox: 'pc/sb1', prompt: 'work', from: 'orchestrator', requestedBy: { userId: 'Lothsahn', displayName: 'Lothsahn' } });
  assert.equal(loth.info.model, 'sonnet', "lothsahn's pick");
  const ben = agents.startWorker({ sandbox: 'pc/sb2', prompt: 'work', from: 'orchestrator', requestedBy: { userId: 'ben', displayName: 'Ben' } });
  assert.equal(ben.info.model, cfg.defaultModel, "Ben's Auto: today's default");
  agents.sessions.remove(loth.info.id);
  agents.sessions.remove(ben.info.id);
  const named = agents.startWorker({ sandbox: 'pc/sb1', prompt: 'work', model: 'haiku', from: 'human', requestedBy: { userId: 'lothsahn', displayName: 'Lothsahn' } });
  assert.equal(named.info.model, 'haiku', 'a model the start names is kept');
  const nobody = agents.startWorker({ sandbox: 'pc/sb2', prompt: 'work', from: 'orchestrator' });
  assert.equal(nobody.info.model, cfg.defaultModel, 'work nobody asked for: Auto');
});

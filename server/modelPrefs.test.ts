// w8628: each person's Default model and Default Gemini model (server/modelPrefs.ts), the model each role starts with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAUDE_MODEL_CHOICES, GEMINI_MODEL_CHOICES, claudeModelOf, geminiChoiceOf, geminiModelIdOf, isAskedReason, withModelPref } from './modelPrefs.ts';
import { workerModelChoice } from './workerModel.ts';
import { TurnModels } from './turnModel.ts';
import { agyModelArgs } from './agyAccounts.ts';
import type { Config } from './config.ts';

const PEOPLE = ['ben', 'lothsahn'];

test('the default model setting: auto is no key, the choices are checked, logins keep their spelling (w8628)', () => {
  assert.deepEqual([...CLAUDE_MODEL_CHOICES], ['auto', 'fable', 'opus', 'sonnet']);
  assert.deepEqual([...GEMINI_MODEL_CHOICES], ['auto', 'neon', 'neon-xhigh', 'helium', 'helium-xhigh']);
  let m = withModelPref(undefined, 'LothSahn', 'Sonnet', PEOPLE, CLAUDE_MODEL_CHOICES, 'the default model');
  assert.deepEqual(m, { lothsahn: 'sonnet' });
  assert.equal(claudeModelOf(m, 'LOTHSAHN'), 'sonnet');
  assert.equal(claudeModelOf(m, 'ben'), undefined, "Ben's stays on Auto");
  assert.equal(claudeModelOf(m, undefined), undefined, 'work nobody asked for stays on Auto');
  m = withModelPref(m, 'ben', 'fable', PEOPLE, CLAUDE_MODEL_CHOICES, 'the default model');
  assert.deepEqual(m, { lothsahn: 'sonnet', ben: 'fable' });
  m = withModelPref(m, 'lothsahn', 'auto', PEOPLE, CLAUDE_MODEL_CHOICES, 'the default model');
  assert.deepEqual(m, { ben: 'fable' }, 'auto removes the key');
  assert.deepEqual(withModelPref(m, 'ben', null, PEOPLE, CLAUDE_MODEL_CHOICES, 'x'), {});
  assert.throws(() => withModelPref(m, 'ben', 'haiku', PEOPLE, CLAUDE_MODEL_CHOICES, 'the default model'), /the default model is one of auto, fable, opus, sonnet/);
  assert.throws(() => withModelPref(m, 'sam', 'opus', PEOPLE, CLAUDE_MODEL_CHOICES, 'x'), /sam is not a login here/);
  assert.equal(claudeModelOf({ ben: 'bogus' }, 'ben'), undefined, 'an unknown stored value reads as Auto');
});

test('the default Gemini model: Auto passes no --model (agy defaults to Neon), Neon passes gemini-4-neon (w8628)', () => {
  assert.equal(geminiChoiceOf(undefined, 'ben'), 'auto');
  assert.equal(geminiModelIdOf(undefined, 'ben'), undefined);
  assert.deepEqual(agyModelArgs(geminiModelIdOf(undefined, 'ben')), []);
  const g = withModelPref(undefined, 'ben', 'neon', PEOPLE, GEMINI_MODEL_CHOICES, 'the default Gemini model');
  assert.equal(geminiModelIdOf(g, 'Ben'), 'gemini-4-neon');
  assert.deepEqual(agyModelArgs(geminiModelIdOf(g, 'ben')), ['--model', 'gemini-4-neon']);
  assert.equal(geminiModelIdOf({ ben: 'neon-xhigh' }, 'ben'), 'gemini-4-neon-xhigh');
  assert.equal(geminiModelIdOf({ ben: 'helium' }, 'ben'), 'gemini-helium', 'w9877');
  assert.deepEqual(agyModelArgs(geminiModelIdOf({ ben: 'helium-xhigh' }, 'ben')), ['--model', 'gemini-helium-xhigh']);
  assert.equal(geminiModelIdOf(g, undefined), undefined, 'an account with no owner stays on Auto');
  assert.throws(() => withModelPref(undefined, 'ben', 'opus', PEOPLE, GEMINI_MODEL_CHOICES, 'the default Gemini model'), /one of auto, neon, neon-xhigh, helium, helium-xhigh/);
});

test("a worker's model (w8628): Auto keeps today's choice; a picked default replaces the dispatcher's pick, a person's named model wins", () => {
  const cfg = { models: ['opus', 'sonnet', 'fable', 'haiku'], defaultModel: 'opus' };
  // Auto: today's rules (w2010)
  assert.deepEqual(workerModelChoice(cfg, {}, 'orchestrator'), { model: undefined, note: ' on opus (default list: opus; Auto)' });
  assert.equal(workerModelChoice(cfg, { model: 'sonnet', model_reason: 'small: one doc' }, 'orchestrator').model, 'sonnet');
  assert.throws(() => workerModelChoice(cfg, { model: 'sonnet' }, 'orchestrator'), /model_reason is required/);
  // forced Fable: no model named, or the dispatcher's "small:" Sonnet, both start on the forced one (startWorker fills it in)
  assert.deepEqual(workerModelChoice(cfg, {}, 'orchestrator', 'fable'), { model: undefined, note: " on fable (default list: fable; the person's default model)" });
  assert.equal(workerModelChoice(cfg, { model: 'sonnet', model_reason: 'small: one doc' }, 'orchestrator', 'fable').model, undefined);
  assert.equal(workerModelChoice(cfg, { model: 'sonnet' }, 'orchestrator', 'fable').model, undefined, 'no reason needed: the pick is dropped');
  // a model the person named keeps it
  assert.equal(workerModelChoice(cfg, { model: 'opus', model_reason: 'asked: "use opus for this"' }, 'orchestrator', 'sonnet').model, 'opus');
  assert.equal(workerModelChoice(cfg, { model: 'haiku' }, 'human', 'sonnet').model, 'haiku');
  assert.throws(() => workerModelChoice(cfg, { model: 'gpt', model_reason: 'asked: x' }, 'orchestrator', 'sonnet'), /model must be one of/);
  assert.equal(isAskedReason('  Asked: "fable please"'), true);
  assert.equal(isAskedReason('small: one file'), false);
});

test("an orchestrator's turns (w8628): a person's forced model on every turn, routine ones included; one with no forced model stays on Auto", () => {
  const cfg = { orchestrator: { model: 'opus', routineModel: 'claude-sonnet-5-5', effort: 'low', notifyOnWorkerEvents: false } } as unknown as Pick<Config, 'orchestrator'>;
  const forced: Record<string, string> = { lothsahn: 'fable' };
  const tm = new TurnModels(() => cfg, () => 0, (i) => (i.orchestratorRole === 'personal' ? forced[i.requestedBy?.userId ?? ''] : undefined));
  const loth = { id: 'o-l', kind: 'orchestrator' as const, orchestratorRole: 'personal' as const, requestedBy: { userId: 'lothsahn', displayName: 'Lothsahn' } };
  const ben = { id: 'o-b', kind: 'orchestrator' as const, orchestratorRole: 'personal' as const, requestedBy: { userId: 'ben', displayName: 'Ben' } };
  const disp = { id: 'd', kind: 'orchestrator' as const, orchestratorRole: 'dispatcher' as const };
  assert.deepEqual(tm.pick(loth, 'human', 'hi', true), { model: 'fable', kind: 'person' });
  assert.deepEqual(tm.pick(loth, 'system', '[timer t-1] check', true), { model: 'fable', kind: 'routine' });
  assert.equal(tm.pick(loth, 'system', '[timer t-1] check', false), undefined, 'joining a turn changes nothing');
  // Auto: today's models (own for a person, routine for a harness message)
  assert.deepEqual(tm.pick(ben, 'human', 'hi', true), { model: 'opus', kind: 'person' });
  assert.deepEqual(tm.pick(disp, 'system', '[timer t-2] x', true), { model: 'claude-sonnet-5-5', kind: 'routine' });
  assert.deepEqual(tm.pick(disp, 'system', '[work request] w1', true), { model: 'opus', kind: 'own' });
  // a worker is never switched
  assert.equal(tm.pick({ id: 'w', kind: 'worker' } as never, 'human', 'hi', true), undefined);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  agyGeminiQuota,
  autoModelTiers,
  firstOfEngine,
  migrateModelSettings,
  modelListProblem,
  normalizeModelTiers,
  resolveModelTiers,
  storedModelTiers,
  withModelTiers,
  type ModelState,
} from '../shared/modelPriority.ts';

// w9100: the Primary + Fallback model lists (lothsahn, 2026-12-13).
const NOW = Date.parse('2026-12-13T12:00:00Z');
const H = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const avail = (m: Record<string, ModelState>) => (model: string) => m[model] ?? {};

test('w9100: Primary picks the usable model whose quota resets soonest, across engines', () => {
  const t = { primary: ['opus', 'gemini-4-neon'], fallback: ['sonnet'] };
  const r = resolveModelTiers(t, avail({ opus: { resetsAt: iso(NOW + 48 * H) }, 'gemini-4-neon': { resetsAt: iso(NOW + 5 * H) } }), false, NOW);
  assert.equal(r.model, 'gemini-4-neon');
  assert.equal(r.engine, 'agy');
  assert.equal(r.tier, 'primary');
  assert.deepEqual(r.passed, [{ model: 'opus', resetsAt: iso(NOW + 48 * H) }]);
  // and the other way round
  const r2 = resolveModelTiers(t, avail({ opus: { resetsAt: iso(NOW + 2 * H) }, 'gemini-4-neon': { resetsAt: iso(NOW + 5 * H) } }), false, NOW);
  assert.equal(r2.model, 'opus');
  assert.equal(r2.engine, 'claude');
});

test('w9100: ties, unknown and past resets go by list order', () => {
  const t = { primary: ['gemini-4-neon', 'opus'], fallback: [] };
  assert.equal(resolveModelTiers(t, avail({}), false, NOW).model, 'gemini-4-neon', 'both unknown: list order');
  const same = iso(NOW + H);
  assert.equal(resolveModelTiers(t, avail({ 'gemini-4-neon': { resetsAt: same }, opus: { resetsAt: same } }), false, NOW).model, 'gemini-4-neon', 'a tie: list order');
  assert.equal(resolveModelTiers(t, avail({ 'gemini-4-neon': { resetsAt: iso(NOW - H) }, opus: { resetsAt: iso(NOW + H) } }), false, NOW).model, 'opus', 'a past reset counts as last');
  assert.equal(resolveModelTiers(t, avail({ opus: { resetsAt: iso(NOW + H) } }), false, NOW).model, 'opus', 'a known reset beats an unknown one');
});

test('w9100: a used-up model is skipped; Fallback runs in strict order only when no Primary model can', () => {
  const t = { primary: ['gemini-4-neon', 'fable'], fallback: ['sonnet', 'opus'] };
  const r = resolveModelTiers(t, avail({ 'gemini-4-neon': { out: 'quota used up' }, fable: { out: 'pool empty' }, sonnet: { resetsAt: iso(NOW + 100 * H) }, opus: { resetsAt: iso(NOW + H) } }), false, NOW);
  assert.equal(r.model, 'sonnet', 'fallback is in order, not by reset');
  assert.equal(r.tier, 'fallback');
  assert.deepEqual(
    r.skipped.map((s) => s.model),
    ['gemini-4-neon', 'fable'],
  );
  const none = resolveModelTiers(t, () => ({ out: 'no' }), false, NOW);
  assert.equal(none.none, true);
  assert.equal(none.model, 'gemini-4-neon', 'nothing can run: the first primary waits');
  assert.equal(none.skipped.length, 4);
});

test('w9100: one Primary model pins it, even with a fallback that resets sooner', () => {
  const r = resolveModelTiers({ primary: ['fable'], fallback: ['gemini-4-neon'] }, avail({ fable: { resetsAt: iso(NOW + 99 * H) }, 'gemini-4-neon': { resetsAt: iso(NOW + H) } }), false, NOW);
  assert.equal(r.model, 'fable');
});

test('w9135: Auto lists: chat Opus then Neon (Claude only with gemini off), workers Neon+Opus, small Neon+Sonnet, dispatcher unchanged', () => {
  assert.deepEqual(autoModelTiers('chat', { orchestratorModel: 'opus' }), { primary: ['opus'], fallback: ['gemini-4-neon'] });
  assert.deepEqual(autoModelTiers('chat', { orchestratorModel: 'opus', gemini: 'gemini-4-carbon' }), { primary: ['opus'], fallback: ['gemini-4-carbon'] });
  assert.deepEqual(autoModelTiers('chat', { orchestratorModel: 'opus', geminiOff: true }), { primary: ['opus'], fallback: [] });
  assert.deepEqual(autoModelTiers('dispatcher', { orchestratorModel: 'opus' }), { primary: ['opus'], fallback: [] });
  assert.deepEqual(autoModelTiers('dispatcher', { orchestratorModel: 'opus', gemini: 'gemini-4-neon' }), { primary: ['gemini-4-neon'], fallback: ['opus'] });
  assert.deepEqual(autoModelTiers('worker', {}), { primary: ['gemini-4-neon', 'opus'], fallback: [] });
  assert.deepEqual(autoModelTiers('small', {}), { primary: ['gemini-4-neon', 'sonnet'], fallback: [] });
});

test('w9135: Auto tier resolution: chat pins Opus with Neon fallback; workers and small pick soonest reset between Neon and Claude', () => {
  const chatAuto = autoModelTiers('chat', { orchestratorModel: 'opus' });
  const chatPin = resolveModelTiers(chatAuto, avail({ opus: { resetsAt: iso(NOW + 48 * H) }, 'gemini-4-neon': { resetsAt: iso(NOW + 2 * H) } }), true, NOW);
  assert.equal(chatPin.model, 'opus', 'Chat Primary opus wins even when fallback Neon resets sooner');
  assert.equal(chatPin.tier, 'primary');
  const chatFb = resolveModelTiers(chatAuto, avail({ opus: { out: 'pool used up' }, 'gemini-4-neon': { resetsAt: iso(NOW + 2 * H) } }), true, NOW);
  assert.equal(chatFb.model, 'gemini-4-neon', 'Chat falls back to Neon when Opus is unavailable');
  assert.equal(chatFb.tier, 'fallback');

  const workerAuto = autoModelTiers('worker', {});
  assert.equal(
    resolveModelTiers(workerAuto, avail({ 'gemini-4-neon': { resetsAt: iso(NOW + 5 * H) }, opus: { resetsAt: iso(NOW + 48 * H) } }), true, NOW).model,
    'gemini-4-neon',
  );
  assert.equal(
    resolveModelTiers(workerAuto, avail({ 'gemini-4-neon': { resetsAt: iso(NOW + 48 * H) }, opus: { resetsAt: iso(NOW + 5 * H) } }), true, NOW).model,
    'opus',
  );
  assert.equal(resolveModelTiers(workerAuto, avail({ 'gemini-4-neon': { out: 'no sign-in' } }), true, NOW).model, 'opus');

  const smallAuto = autoModelTiers('small', {});
  assert.equal(
    resolveModelTiers(smallAuto, avail({ 'gemini-4-neon': { resetsAt: iso(NOW + 5 * H) }, sonnet: { resetsAt: iso(NOW + 48 * H) } }), true, NOW).model,
    'gemini-4-neon',
  );
  assert.equal(resolveModelTiers(smallAuto, avail({ 'gemini-4-neon': { out: 'no sign-in' } }), true, NOW).model, 'sonnet');
});

test('w9100: a list is checked and normalized', () => {
  assert.equal(modelListProblem(null), undefined, 'null is Auto');
  assert.equal(modelListProblem(['opus', 'gemini-4-neon']), undefined, 'an array is a Primary tier');
  assert.equal(modelListProblem({ primary: ['opus'], fallback: ['gemini-4-neon'] }), undefined);
  assert.ok(modelListProblem({ primary: ['haiku'] }), 'an unknown model');
  assert.ok(modelListProblem({ primary: ['opus'], fallback: ['opus'] }), 'a model twice across tiers');
  assert.ok(modelListProblem({ primary: 'opus' }), 'not a list');
  assert.deepEqual(normalizeModelTiers(['Opus']), { primary: ['opus'], fallback: [] });
  assert.deepEqual(normalizeModelTiers({ primary: [], fallback: ['sonnet'] }), { primary: ['sonnet'], fallback: [] }, 'a fallback alone moves up');
  assert.equal(normalizeModelTiers({ primary: [], fallback: [] }), undefined, 'empty is Auto');
  assert.equal(normalizeModelTiers(null), undefined);
});

test('w9100: lists are kept per person (case-insensitive), and Auto removes the key', () => {
  let s = withModelTiers(undefined, 'Ben', 'worker', { primary: ['sonnet'] });
  assert.deepEqual(storedModelTiers(s, 'ben', 'worker'), { primary: ['sonnet'], fallback: [] });
  assert.equal(storedModelTiers(s, 'ben', 'chat'), undefined);
  s = withModelTiers(s, 'ben', 'chat', ['gemini-4-neon', 'opus']);
  assert.deepEqual(Object.keys(s), ['ben'], 'one key per person');
  s = withModelTiers(s, 'ben', 'worker', null);
  s = withModelTiers(s, 'ben', 'chat', null);
  assert.deepEqual(s, {});
});

test('w9100: the w8628 Default model and Default Gemini model migrate into lists', () => {
  const m = migrateModelSettings({ model: { ben: 'fable' }, geminiModel: { ben: 'neon', loth: 'neon-xhigh' } })!;
  assert.deepEqual(m.ben, { chat: { primary: ['fable'], fallback: [] }, small: { primary: ['fable'], fallback: [] }, worker: { primary: ['fable'], fallback: ['gemini-4-neon'] } });
  assert.deepEqual(m.loth, { worker: { primary: ['opus'], fallback: ['gemini-4-neon-xhigh'] } });
  assert.equal(migrateModelSettings({ model: { ben: 'fable' }, modelLists: {} }), undefined, 'lists kept already');
  assert.equal(migrateModelSettings({}), undefined);
  assert.equal(firstOfEngine(m.loth.worker, 'agy'), 'gemini-4-neon-xhigh');
  assert.equal(firstOfEngine(m.loth.worker, 'claude'), 'opus');
});

test("w9100: an Antigravity sign-in's Gemini quota: out at 100% until it resets, else its soonest reset", () => {
  assert.deepEqual(agyGeminiQuota(undefined, NOW), {}, 'no check yet: usable, reset unknown');
  const weekly = iso(NOW + 30 * H);
  const five = iso(NOW + 2 * H);
  assert.deepEqual(agyGeminiQuota([{ group: 'Gemini Pro', weekly: { percent: 40, resetsAt: weekly }, fiveHour: { percent: 10, resetsAt: five } }], NOW), { resetsAt: weekly }, 'the weekly reset first');
  assert.deepEqual(agyGeminiQuota([{ group: 'Gemini Pro', fiveHour: { percent: 10, resetsAt: five } }], NOW), { resetsAt: five });
  assert.match(agyGeminiQuota([{ group: 'Gemini Pro', fiveHour: { percent: 100, resetsAt: five } }], NOW).out ?? '', /used up until/);
  assert.deepEqual(agyGeminiQuota([{ group: 'Gemini Pro', fiveHour: { percent: 100, resetsAt: iso(NOW - H) } }], NOW), {}, 'a used-up window that has reset is usable');
  assert.deepEqual(agyGeminiQuota([{ group: 'Claude', weekly: { percent: 100, resetsAt: weekly } }], NOW), {}, 'other groups do not count');
});

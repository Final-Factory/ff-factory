import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  agyGeminiQuota,
  autoModelTiers,
  firstOfEngine,
  migrateModelSettings,
  modelListProblem,
  normalizeModelTiers,
  quotaScorePerDay,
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

test("w9100 / w9194: an Antigravity sign-in's Gemini quota: out at 100% until it resets, else its weighted quota score and reset", () => {
  assert.deepEqual(agyGeminiQuota(undefined, NOW), {}, 'no check yet: usable, reset unknown');
  const weekly = iso(NOW + 30 * H);
  const five = iso(NOW + 2 * H);
  const both = agyGeminiQuota([{ group: 'Gemini Pro', weekly: { percent: 40, resetsAt: weekly }, fiveHour: { percent: 10, resetsAt: five } }], NOW);
  assert.equal(both.resetsAt, weekly, 'the weekly reset first');
  assert.equal(both.score, quotaScorePerDay({ weeklyPercent: 40, weeklyResetsAt: weekly, sessionPercent: 10, now: NOW }));
  // Weekly-only plan (no 5-hour meter): full 5-hour room (0% used, never halved like r36).
  const weeklyOnly = agyGeminiQuota([{ group: 'Gemini Pro', weekly: { percent: 40, resetsAt: weekly } }], NOW);
  assert.equal(weeklyOnly.resetsAt, weekly);
  assert.equal(weeklyOnly.score, quotaScorePerDay({ weeklyPercent: 40, weeklyResetsAt: weekly, sessionPercent: 0, now: NOW }));
  // Already-reset 5-hour window counts as 0% used (full 5-hour room).
  const stale5h = agyGeminiQuota([{ group: 'Gemini Pro', weekly: { percent: 40, resetsAt: weekly }, fiveHour: { percent: 80, resetsAt: iso(NOW - H) } }], NOW);
  assert.equal(stale5h.score, weeklyOnly.score);
  // 5-hour-only fallback when no weekly meter exists.
  const fiveOnly = agyGeminiQuota([{ group: 'Gemini Pro', fiveHour: { percent: 10, resetsAt: five } }], NOW);
  assert.equal(fiveOnly.resetsAt, five);
  assert.equal(fiveOnly.score, quotaScorePerDay({ weeklyPercent: 10, weeklyResetsAt: five, sessionPercent: 0, now: NOW, offsetHours: 0 }));
  assert.match(agyGeminiQuota([{ group: 'Gemini Pro', fiveHour: { percent: 100, resetsAt: five } }], NOW).out ?? '', /used up until/);
  assert.deepEqual(agyGeminiQuota([{ group: 'Gemini Pro', fiveHour: { percent: 100, resetsAt: iso(NOW - H) } }], NOW), {}, 'a used-up window that has reset is usable');
  assert.deepEqual(agyGeminiQuota([{ group: 'Claude', weekly: { percent: 100, resetsAt: weekly } }], NOW), {}, 'other groups do not count');
});

test('w9194: Neon vs Opus weighted quota score: Neon wins when it has more weekly quota left per hour, yields as 5-hour fills, and returns on 5-hour reset', () => {
  const workerAuto = autoModelTiers('worker', {});
  // Opus resets sooner (in 2 days) with 50% weekly left (weekly-only Claude Ultra: 44.1%/day, hasSessionLimit: false);
  // Neon resets in 4 days with 80% weekly left and fresh 5-hour (0% used: base 26.5%/day, 3x mixed pacing = 79.5).
  const opus2d = {
    resetsAt: iso(NOW + 48 * H),
    score: quotaScorePerDay({ weeklyPercent: 50, weeklyResetsAt: iso(NOW + 48 * H), sessionPercent: 0, now: NOW }),
    hasSessionLimit: false,
  };
  const neonFresh = agyGeminiQuota(
    [{ group: 'Gemini Models', weekly: { percent: 20, resetsAt: iso(NOW + 96 * H) }, fiveHour: { percent: 0, resetsAt: iso(NOW + 5 * H) } }],
    NOW,
  );
  assert.equal(neonFresh.hasSessionLimit, true);
  assert.ok(neonFresh.score! < opus2d.score!, 'raw base score of Neon is lower than Opus resetting in 2d');
  const pick1 = resolveModelTiers(workerAuto, avail({ 'gemini-4-neon': neonFresh, opus: opus2d }), true, NOW);
  assert.equal(pick1.model, 'gemini-4-neon', '5-hour pacing weight lets Neon consume its fresh 5-hour session instead of sitting idle for 2 days');
  assert.equal(pick1.score, neonFresh.score);
  assert.equal(pick1.passed[0]?.model, 'opus');
  assert.equal(pick1.passed[0]?.score, opus2d.score);

  // As Neon burns 50% of its 5-hour window, its paced score (26.5 * 0.5 * 3 = 39.8) drops below Opus (44.1) so Opus takes starts instead of slamming Neon into 5-hour 100%.
  const neonBusy5h = agyGeminiQuota(
    [{ group: 'Gemini Models', weekly: { percent: 20, resetsAt: iso(NOW + 96 * H) }, fiveHour: { percent: 50, resetsAt: iso(NOW + 3 * H) } }],
    NOW,
  );
  const pick2 = resolveModelTiers(workerAuto, avail({ 'gemini-4-neon': neonBusy5h, opus: opus2d }), true, NOW);
  assert.equal(pick2.model, 'opus', 'Opus takes starts while Neon 5-hour window is half full');

  // Once Neon 5-hour resets (0% used again), Neon wins again.
  const neonAfter5hReset = agyGeminiQuota(
    [{ group: 'Gemini Models', weekly: { percent: 25, resetsAt: iso(NOW + 91 * H) }, fiveHour: { percent: 0, resetsAt: iso(NOW + 5 * H) } }],
    NOW,
  );
  const pick3 = resolveModelTiers(workerAuto, avail({ 'gemini-4-neon': neonAfter5hReset, opus: opus2d }), true, NOW);
  assert.equal(pick3.model, 'gemini-4-neon', 'Neon gets work again in the next 5-hour window');

  // When weekly-only Opus has an imminent reset with substantial quota left (40% left in 24h -> 108.7%/day > 79.5), Opus wins so it does not expire unused.
  const opusImminent = {
    resetsAt: iso(NOW + 24 * H),
    score: quotaScorePerDay({ weeklyPercent: 60, weeklyResetsAt: iso(NOW + 24 * H), sessionPercent: 0, now: NOW }),
    hasSessionLimit: false,
  };
  const pick4 = resolveModelTiers(workerAuto, avail({ 'gemini-4-neon': neonFresh, opus: opusImminent }), true, NOW);
  assert.equal(pick4.model, 'opus', 'imminent weekly-only reset overrides 5-hour pacing so Opus does not expire unused');
});

test('w9194 hybrid model lists: all weekly-only orders by soonest reset; all 5-hour orders by weighted score; mixed compares best 5-hour vs soonest weekly-only', () => {
  const three = { primary: ['opus', 'sonnet', 'gemini-4-neon'], fallback: [] };
  // All weekly-only: soonest reset wins even with lower score.
  const allWeekly = resolveModelTiers(
    three,
    avail({
      opus: { resetsAt: iso(NOW + 96 * H), score: 25, hasSessionLimit: false },
      sonnet: { resetsAt: iso(NOW + 48 * H), score: 5, hasSessionLimit: false },
      'gemini-4-neon': { resetsAt: iso(NOW + 72 * H), score: 15, hasSessionLimit: false },
    }),
    false,
    NOW,
  );
  assert.equal(allWeekly.model, 'sonnet', 'soonest-expiring weekly-only model wins');
  assert.deepEqual(allWeekly.passed.map((p) => p.model), ['gemini-4-neon', 'opus']);

  // All 5-hour: highest weighted score wins even if another resets sooner.
  const all5h = resolveModelTiers(
    three,
    avail({
      opus: { resetsAt: iso(NOW + 48 * H), score: 10, hasSessionLimit: true },
      sonnet: { resetsAt: iso(NOW + 72 * H), score: 30, hasSessionLimit: true },
      'gemini-4-neon': { resetsAt: iso(NOW + 96 * H), score: 20, hasSessionLimit: true },
    }),
    false,
    NOW,
  );
  assert.equal(all5h.model, 'sonnet', 'highest weighted score wins among 5-hour plans');
  assert.deepEqual(all5h.passed.map((p) => p.model), ['gemini-4-neon', 'opus']);

  // Mixed: weekly-only models are [sonnet (48h, score 5), opus (96h, score 40)], 5-hour model is gemini-4-neon (72h, score 20).
  // Neon (20) is compared against the SOONEST-EXPIRING weekly-only model (sonnet, 5) — NOT opus (40) — so Neon wins,
  // and sonnet still precedes opus because weekly-only plans stay in soonest-reset order.
  const mixed = resolveModelTiers(
    three,
    avail({
      opus: { resetsAt: iso(NOW + 96 * H), score: 40, hasSessionLimit: false },
      sonnet: { resetsAt: iso(NOW + 48 * H), score: 5, hasSessionLimit: false },
      'gemini-4-neon': { resetsAt: iso(NOW + 72 * H), score: 20, hasSessionLimit: true },
    }),
    false,
    NOW,
  );
  assert.equal(mixed.model, 'gemini-4-neon', 'best 5-hour plan beats soonest-expiring weekly-only plan (20 > 5)');
  assert.deepEqual(mixed.passed.map((p) => p.model), ['sonnet', 'opus'], 'weekly-only plans stay in soonest-reset order');
});

test("w9203: the score counts weekly room only up to the plan's cap (Gemini's 80% w9491), so Opus wins when Neon nears its cap", () => {
  // Live shape of 2026-12-18 11:43 UTC: Neon (agy-ben) about 70% of its weekly Gemini used, resets 2026-12-21 22:04 UTC,
  // fresh 5-hour window; Opus (vault-lothsahn-1, weekly-only) about 62% used, resets 2026-12-20 11:00 UTC.
  const now = Date.parse('2026-12-18T11:43:00Z');
  const neonGroups = [{ group: 'Gemini Models', weekly: { percent: 70, resetsAt: '2026-12-21T22:04:00Z' }, fiveHour: { percent: 0, resetsAt: '2026-12-18T15:00:00Z' } }];
  const opus = {
    resetsAt: '2026-12-20T11:00:00Z',
    score: quotaScorePerDay({ weeklyPercent: 62, weeklyResetsAt: '2026-12-20T11:00:00Z', now }),
    hasSessionLimit: false,
  };
  const workerAuto = autoModelTiers('worker', {});
  // Without the cap Neon's room was read as 30% (to 100%): 3 x 12.2 = 36.5 %/day beat Opus's 34.2, and starts kept going to
  // Neon until it hit the 80% hold at 12:37 UTC (measured, the journal's model-switch lines).
  const uncapped = agyGeminiQuota(neonGroups, now);
  assert.equal(resolveModelTiers(workerAuto, avail({ 'gemini-4-neon': uncapped, opus }), true, now).model, 'gemini-4-neon');
  // With the 80% cap its room is 10%: 3 x 4.1 = 12.2 %/day, so Opus (more quota left per hour) takes the start.
  const capped = agyGeminiQuota(neonGroups, now, undefined, 80);
  assert.ok(Math.abs(capped.score! * 3 - uncapped.score!) < 1e-9, 'room 10 of 80 is a third of room 30 of 100');
  assert.equal(resolveModelTiers(workerAuto, avail({ 'gemini-4-neon': capped, opus }), true, now).model, 'opus');
  // Early in the week the cap barely matters: Neon at 33% still beats the same Opus.
  const early = agyGeminiQuota([{ ...neonGroups[0], weekly: { percent: 33, resetsAt: '2026-12-21T22:04:00Z' } }], now, undefined, 80);
  assert.equal(resolveModelTiers(workerAuto, avail({ 'gemini-4-neon': early, opus }), true, now).model, 'gemini-4-neon');
  // At or past the cap the room is 0, never negative.
  assert.equal(quotaScorePerDay({ weeklyPercent: 85, weeklyResetsAt: '2026-12-21T22:04:00Z', now, capPercent: 80 }), 0);
});

test('w9877: Gemini Helium is a list model on agy; it shares the Gemini quota with Neon, so list order breaks their tie and the cap holds both', () => {
  assert.equal(modelListProblem({ primary: ['gemini-helium', 'sonnet'], fallback: ['gemini-4-neon', 'opus'] }), undefined);
  assert.equal(modelListProblem(['gemini-helium-xhigh']), undefined);
  assert.deepEqual(normalizeModelTiers({ primary: ['Gemini-Helium', 'sonnet'] }), { primary: ['gemini-helium', 'sonnet'], fallback: [] });
  assert.equal(firstOfEngine({ primary: ['sonnet', 'gemini-helium'], fallback: [] }, 'agy'), 'gemini-helium');
  assert.deepEqual(migrateModelSettings({ geminiModel: { ben: 'helium' } }), { ben: { worker: { primary: ['opus'], fallback: ['gemini-helium'] } } });

  const now = Date.parse('2026-12-18T11:43:00Z');
  const groups = (weekly: number) => [{ group: 'Gemini Models', weekly: { percent: weekly, resetsAt: '2026-12-21T22:04:00Z' }, fiveHour: { percent: 0, resetsAt: '2026-12-18T15:00:00Z' } }];
  const sonnet = { resetsAt: '2026-12-20T11:00:00Z', score: quotaScorePerDay({ weeklyPercent: 62, weeklyResetsAt: '2026-12-20T11:00:00Z', now }), hasSessionLimit: false };
  const list = { primary: ['gemini-helium', 'gemini-4-neon', 'sonnet'], fallback: ['opus'] };
  const early = agyGeminiQuota(groups(20), now, undefined, 80);
  const picked = resolveModelTiers(list, avail({ 'gemini-helium': early, 'gemini-4-neon': early, sonnet, opus: {} }), false, now);
  assert.equal(picked.model, 'gemini-helium', 'one Gemini reading scores both, and Helium is listed first');
  const held: ModelState = { out: 'Gemini held for its owner\'s own use until 2026-12-21 22:04 UTC' };
  const capped = resolveModelTiers(list, avail({ 'gemini-helium': held, 'gemini-4-neon': held, sonnet, opus: {} }), false, now);
  assert.equal(capped.model, 'sonnet', 'the cap holds Helium and Neon alike; the Claude primary takes the start');
  assert.deepEqual(capped.skipped.map((s) => s.model), ['gemini-helium', 'gemini-4-neon']);
});

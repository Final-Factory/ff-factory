import test from 'node:test';
import assert from 'node:assert/strict';
import { AGY_CAP_RECHECK_MS, AGY_CAP_RECHECK_NEAR_MS, AgyCapWatch, agyCapNotice, agyCapRecheckMs, agyCapState, type AgyCapReading } from './agyCap.ts';
import { capReport, geminiReadings, parseArgs } from './agyCapCli.ts';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const RESET = '2026-12-20T00:00:00.000Z';
const read = (weeklyPct: number, minsAgo = 1, resetsAt = RESET): AgyCapReading => ({ weeklyPct, resetsAt, atMs: NOW - minsAgo * 60_000 });

test('the threshold: under the cap is free, at or over it is held until the weekly reset', () => {
  assert.equal(agyCapState('agy-ben', read(79.9), {}, NOW).held, false);
  const at = agyCapState('agy-ben', read(80), {}, NOW);
  assert.equal(at.held, true);
  assert.equal(at.reason, 'over');
  assert.equal(at.until, RESET);
  assert.match(at.line, /80% cap/);
  assert.equal(agyCapState('agy-ben', read(81), {}, NOW).held, true);
  assert.equal(agyCapState('agy-ben', read(50), { weeklyPercent: 40 }, NOW).held, true, 'a lower configured cap holds earlier');
  assert.equal(agyCapState('agy-ben', read(85), { weeklyPercent: 90 }, NOW).held, false);
});

test('100 or more turns the cap off, and signIns limits whom it applies to', () => {
  const off = agyCapState('agy-ben', read(99), { weeklyPercent: 100 }, NOW);
  assert.equal(off.capped, false);
  assert.equal(off.held, false);
  assert.equal(agyCapState('agy-ben', undefined, { weeklyPercent: 100 }, NOW).held, false, 'off means no fail-safe hold either');
  assert.equal(agyCapState('agy-other', read(95), { signIns: ['agy-ben'] }, NOW).held, false);
  assert.equal(agyCapState('AGY-Ben', read(95), { signIns: ['agy-ben'] }, NOW).held, true);
});

test('fail safe: no reading, or one older than staleMinutes, is held as unknown', () => {
  const none = agyCapState('agy-ben', undefined, {}, NOW);
  assert.equal(none.held, true);
  assert.equal(none.reason, 'unknown');
  assert.equal(agyCapState('agy-ben', read(10, 60), {}, NOW).held, false, 'exactly 60 min old is still fresh');
  const stale = agyCapState('agy-ben', read(10, 61), {}, NOW);
  assert.equal(stale.held, true);
  assert.equal(stale.reason, 'unknown');
  assert.equal(agyCapState('agy-ben', read(10, 61), { staleMinutes: 120 }, NOW).held, false);
  assert.equal(agyCapState('agy-ben', { weeklyPct: 10 }, {}, NOW).held, true, 'a reading with no time is unknown');
});

test('a fresh reading whose weekly window has reset since is free', () => {
  const past = '2026-12-16T11:30:00.000Z';
  const s = agyCapState('agy-ben', read(95, 40, past), {}, NOW);
  assert.equal(s.held, false);
  assert.match(s.line, /reset/);
  assert.equal(agyCapState('agy-ben', read(95, 90, past), {}, NOW).held, true, 'but a stale one is still unknown');
});

test('recheck cadence: near the cap or unknown every 5 min, elsewhere every 30', () => {
  assert.equal(agyCapRecheckMs(agyCapState('a', read(30), {}, NOW)), AGY_CAP_RECHECK_MS);
  assert.equal(agyCapRecheckMs(agyCapState('a', read(65), {}, NOW)), AGY_CAP_RECHECK_NEAR_MS);
  assert.equal(agyCapRecheckMs(agyCapState('a', undefined, {}, NOW)), AGY_CAP_RECHECK_NEAR_MS);
  assert.equal(agyCapRecheckMs(agyCapState('a', read(90), {}, NOW)), AGY_CAP_RECHECK_MS);
  assert.equal(agyCapRecheckMs(agyCapState('a', read(90), { weeklyPercent: 100 }, NOW)), Infinity);
});

test('notices only on a change: engage, lift, and nothing on a free first look', () => {
  const free = agyCapState('agy-ben', read(50), {}, NOW);
  const over = agyCapState('agy-ben', read(80), {}, NOW);
  assert.equal(agyCapNotice(undefined, free), undefined);
  assert.match(agyCapNotice(undefined, over)!, /cap engaged/);
  assert.match(agyCapNotice(free, over)!, /cap engaged.*80%/);
  assert.equal(agyCapNotice(over, over), undefined);
  assert.match(agyCapNotice(over, free)!, /cap lifted/);
  assert.match(agyCapNotice(free, agyCapState('agy-ben', undefined, {}, NOW))!, /no fresh reading/);
});

test('AgyCapWatch: held() follows the reading and the config, tick() tells people once per change and rechecks', () => {
  let now = NOW;
  let pct = 70;
  let cfg: { weeklyPercent?: number } = {};
  const said: string[] = [];
  let rechecks = 0;
  const w = new AgyCapWatch({
    cfg: () => cfg,
    signIns: () => ['agy-ben'],
    reading: () => ({ weeklyPct: pct, resetsAt: RESET, atMs: now - 60_000 }),
    now: () => now,
    recheck: () => rechecks++,
    notify: (_n, t) => said.push(t),
  });
  assert.equal(w.held('agy-ben'), undefined);
  w.tick();
  assert.deepEqual(said, []);
  assert.equal(rechecks, 0, 'a 1-minute-old reading is not due');
  cfg = { weeklyPercent: 60 };
  assert.match(w.held('agy-ben')!.why, /60% cap/);
  assert.equal(w.held('agy-ben')!.until, RESET);
  w.tick();
  w.tick();
  assert.equal(said.length, 1);
  assert.match(said[0], /engaged/);
  cfg = {};
  w.tick();
  assert.equal(said.length, 2);
  assert.match(said[1], /lifted/);
  assert.match(w.statusLines()[0], /agyCap.weeklyPercent 80%.*70% used/);
  // A reading near the cap that has aged past 5 min asks for a fresh one, at most once per 5 min.
  const aged = new AgyCapWatch({ cfg: () => ({}), signIns: () => ['agy-ben'], reading: () => ({ weeklyPct: 75, resetsAt: RESET, atMs: NOW - 6 * 60_000 }), now: () => now, recheck: () => rechecks++ });
  aged.tick();
  aged.tick();
  assert.equal(rechecks, 1);
  now += AGY_CAP_RECHECK_NEAR_MS;
  aged.tick();
  assert.equal(rechecks, 2);
  pct = 0;
});

test('the CLI reads the newest Gemini sample per sign-in and simulates a threshold', () => {
  const history = {
    samples: {
      'agy-ben': [
        { at: new Date(NOW - 3 * 3_600_000).toISOString(), account: 'agy-ben', provider: 'gemini', weeklyPct: 20, weeklyResetsAt: RESET },
        { at: new Date(NOW - 5 * 60_000).toISOString(), account: 'agy-ben', provider: 'gemini', weeklyPct: 42, weeklyResetsAt: RESET },
      ],
      'token-1': [{ at: new Date(NOW).toISOString(), account: 'token-1', provider: 'claude', weeklyPct: 99 }],
    },
  };
  assert.deepEqual([...geminiReadings(history).keys()], ['agy-ben']);
  const real = capReport(parseArgs([]), { agyCap: { weeklyPercent: 80 } }, history, NOW);
  assert.equal(real.length, 1);
  assert.equal(real[0].pct, 42);
  assert.equal(real[0].held, false);
  const sim = capReport(parseArgs(['--percent', '30']), {}, history, NOW);
  assert.equal(sim[0].held, true);
  assert.equal(capReport(parseArgs(['--sign-in', 'agy-new']), {}, history, NOW)[0].reason, 'unknown');
  assert.throws(() => parseArgs(['--percent', 'x']), /number/);
});

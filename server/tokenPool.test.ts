import { test } from 'node:test';
import assert from 'node:assert/strict';
import { POOL_DEFAULTS, MIN_HOURS_TO_RESET, byScore, bySoonestReset, effectiveHours, judgePool, pickOrder, rankPoolTokens, scoreOf, checkPoolConfig, clock, heldReason, judge, metersOf, outOfPool, poolLabel, usable, pickPool, poolBanner, poolKind, poolLimits, reserveOf, reserveReason, resetIn, warningsForUser, type PoolToken } from './tokenPool.ts';
import type { PlanUsage } from '../shared/types.ts';

const NOW = Date.parse('2026-10-09T12:00:00Z');
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A token with meters: session/weekly percent, resets in hours (session) and days (weekly) from NOW. */
const tok = (name: string, o: { session?: number; weekly?: number; sessionHours?: number; weeklyDays?: number; others?: number; none?: boolean; owner?: string } = {}): PoolToken => ({
  id: name,
  name,
  fingerprint: name,
  owner: o.owner ?? 'ben',
  others: o.others ?? 0,
  usage: o.none
    ? undefined
    : ({
        available: true,
        asOf: iso(NOW),
        models: [],
        session: { label: '5-hour', percent: o.session ?? 10, ...(o.sessionHours !== undefined ? { resetsAt: iso(NOW + o.sessionHours * 3_600_000) } : {}) },
        weekly: { label: 'weekly', percent: o.weekly ?? 20, ...(o.weeklyDays !== undefined ? { resetsAt: iso(NOW + o.weeklyDays * DAY) } : {}) },
      } satisfies PlanUsage),
});

const L = POOL_DEFAULTS;

/** pickPool at the test clock (the tokens' resets are relative to NOW). */
const pickAt = (tokens: PoolToken[], o: { orchestrator: boolean; ops?: boolean; limits: typeof L; sticky?: string }) => pickPool(tokens, { ...o, now: NOW });

test('pool limits: defaults 80 / 95 / 99 and 5% a day + 20%, config overrides, bad values refused', () => {
  assert.deepEqual(poolLimits(undefined), { sessionHold: 80, onePerWeekly: 95, retireWeekly: 99, reservePerDay: 5, reserveSession: 20, dispatcherStop: 95, nearResetHours: 12, nearResetFloor: 1, resetOffsetHours: 24 });
  assert.equal(poolLimits({ vault: { pool: { sessionHoldPercent: 70, reservePerDayPercent: 8 } } }).sessionHold, 70);
  assert.equal(poolLimits({ vault: { pool: { sessionHoldPercent: 70, reservePerDayPercent: 8 } } }).reservePerDay, 8);
  assert.equal(poolLimits({ vault: { pool: { sessionHoldPercent: 700 } } }).sessionHold, 80, 'a value out of range is the default');
  assert.equal(checkPoolConfig(undefined), undefined);
  assert.equal(checkPoolConfig({ sessionHoldPercent: 0, retireWeeklyPercent: 100 }), undefined, '0 and 100 are allowed');
  assert.match(checkPoolConfig({ sessionHoldPercent: 101 }) ?? '', /percent from 0 to 100/);
  assert.match(checkPoolConfig({ retireWeeklyPercent: -1 }) ?? '', /percent from 0 to 100/);
  assert.match(checkPoolConfig({ onePerWeeklyPercent: 'x' }) ?? '', /percent from 0 to 100/);
  assert.match(checkPoolConfig({ onePerWeeklyPercent: 99.5 }) ?? '', /above retireWeeklyPercent/, '99.5 is above the default 99');
  assert.match(checkPoolConfig({ onePerWeeklyPercent: 90, retireWeeklyPercent: 85 }) ?? '', /above retireWeeklyPercent/);
  assert.match(checkPoolConfig({ nope: 1 }) ?? '', /not a setting/);
  assert.match(checkPoolConfig([] as never) ?? '', /is an object/);
  // A hand-edited file that breaks the order is read safely.
  assert.equal(poolLimits({ vault: { pool: { onePerWeeklyPercent: 97, retireWeeklyPercent: 90 } } }).onePerWeekly, 90);
});

test('judge: ok, held at the 5-hour limit, one at a time at 95% weekly, retired at 99%, exhausted at 100, no numbers counted as 50%', () => {
  assert.equal(judge(tok('a', { session: 79.9, weekly: 94.9 }), L).state, 'ok');
  const held = judge(tok('a', { session: 80, weekly: 10, sessionHours: 2 }), L);
  assert.equal(held.state, 'held');
  assert.match(held.why, /5-hour 80% \(>= 80\): held until \w{3} \d\d:\d\dZ/);
  assert.equal(held.until, iso(NOW + 2 * 3_600_000));
  assert.equal(judge(tok('a', { weekly: 95, others: 0 }), L).state, 'one-at-a-time', 'one at a time, slot free: still that state (w979)');
  assert.equal(usable(judge(tok('a', { weekly: 95, others: 0 }), L)), true, 'but the first process is fine');
  const one = judge(tok('a', { weekly: 95, others: 1 }), L);
  assert.equal(one.state, 'one-at-a-time');
  assert.equal(usable(one), false);
  assert.equal(one.why, 'weekly 95%, one job at a time; its slot is taken (1 running)');
  assert.equal(judge(tok('a', { weekly: 99, weeklyDays: 2 }), L).state, 'retired');
  assert.equal(judge(tok('a', { weekly: 99 }), L).until, undefined);
  assert.equal(judge(tok('a', { weekly: 100, weeklyDays: 2 }), L).state, 'exhausted');
  assert.equal(judge(tok('a', { session: 100, sessionHours: 1 }), L).state, 'exhausted');
  // Retired outranks held and one-at-a-time; used up outranks retired.
  assert.equal(judge(tok('a', { session: 85, weekly: 99.5 }), L).state, 'retired');
  const none = judge(tok('a', { none: true }), L);
  assert.equal(none.state, 'ok');
  assert.equal(none.known, false);
  assert.equal(none.session, 50);
  assert.match(none.why, /no numbers yet: 5-hour and weekly unknown/);
  assert.deepEqual(metersOf({ available: false, asOf: '', models: [] }), { session: 50, weekly: 50, known: false, noSessionLimit: false });
  // The limits are the config's.
  const strict = { ...L, sessionHold: 50 };
  assert.equal(judge(tok('a', { session: 60 }), strict).state, 'held');
});

test('order: the weekly reset that comes first, then the 5-hour reset, then the name; no reset time last', () => {
  const a = tok('a', { weeklyDays: 5, sessionHours: 4 });
  const b = tok('b', { weeklyDays: 2, sessionHours: 4 });
  const c = tok('c', { weeklyDays: 2, sessionHours: 1 });
  const d = tok('d', { none: true });
  const e = tok('e');
  assert.deepEqual([a, b, c, d, e].sort(bySoonestReset).map((t) => t.name), ['c', 'b', 'a', 'd', 'e'], 'c before b on the 5-hour tie-break; the ones with no reset last, by name');
  assert.equal(bySoonestReset(tok('x', { weeklyDays: 1 }), tok('y', { weeklyDays: 1 })), -1, 'equal resets: the name');
});

test('pickPool: the soonest weekly reset is picked; a token past its cap is skipped for the next', () => {
  const tokens = [tok('late', { weeklyDays: 6 }), tok('soon', { weeklyDays: 1 }), tok('mid', { weeklyDays: 3 })];
  const p = pickAt(tokens, { orchestrator: false, limits: L });
  assert.equal(p.token?.name, 'soon');
  assert.equal(p.how, 'normal');
  // The soonest one reaches the session cap: the next soonest.
  tokens[1] = tok('soon', { weeklyDays: 1, session: 82, sessionHours: 3 });
  assert.equal(pickAt(tokens, { orchestrator: false, limits: L }).token?.name, 'mid');
  // The window resets (its meter is low again): the soonest again.
  tokens[1] = tok('soon', { weeklyDays: 1, session: 5, sessionHours: 5 });
  assert.equal(pickAt(tokens, { orchestrator: false, limits: L }).token?.name, 'soon');
});

test('pickPool: one at a time at 95% weekly; retired at 99%; a token with no numbers still serves, last', () => {
  const busy = tok('busy', { weekly: 96, weeklyDays: 1, others: 1 });
  const other = tok('other', { weekly: 30, weeklyDays: 4 });
  assert.equal(pickAt([busy, other], { orchestrator: false, limits: L }).token?.name, 'other', 'busy has a process: the next one');
  assert.equal(pickAt([tok('busy', { weekly: 96, weeklyDays: 1, others: 0 })], { orchestrator: false, limits: L }).token?.name, 'busy', 'idle at 96%: it may take one process');
  assert.equal(pickAt([tok('r', { weekly: 99, weeklyDays: 1 }), other], { orchestrator: false, limits: L }).token?.name, 'other', 'retired');
  const p = pickAt([tok('fresh', { none: true }), tok('known', { weeklyDays: 5 })], { orchestrator: false, limits: L });
  assert.equal(p.token?.name, 'known', 'the one with a reset time first');
  assert.equal(pickAt([tok('fresh', { none: true })], { orchestrator: false, limits: L }).token?.name, 'fresh', 'a token with no numbers yet is served');
});

test('pickPool: a session keeps its token while it passes, and moves off when it does not', () => {
  const a = tok('a', { weeklyDays: 5 });
  const b = tok('b', { weeklyDays: 1 });
  assert.equal(pickAt([a, b], { orchestrator: false, limits: L, sticky: 'a' }).token?.name, 'a', 'sticky: a, though b resets sooner');
  const capped = tok('a', { weeklyDays: 5, session: 85, sessionHours: 2 });
  assert.equal(pickAt([capped, b], { orchestrator: false, limits: L, sticky: 'a' }).token?.name, 'b', 'past the 5-hour cap: moved to the next');
  const retired = tok('a', { weeklyDays: 5, weekly: 99 });
  assert.equal(pickAt([retired, b], { orchestrator: false, limits: L, sticky: 'a' }).token?.name, 'b');
  // One at a time counts the other sessions only: the sticky session's own process is not "another".
  const oneSelf = tok('a', { weeklyDays: 5, weekly: 96, others: 0 });
  assert.equal(pickAt([oneSelf, b], { orchestrator: false, limits: L, sticky: 'a' }).token?.name, 'a');
  assert.equal(pickAt([tok('a', { weeklyDays: 5, weekly: 96, others: 1 }), b], { orchestrator: false, limits: L, sticky: 'a' }).token?.name, 'b');
});

test('pickPool: every token capped holds a worker with the reason and the first reset; the orchestrator uses the pool up', () => {
  const a = tok('a', { session: 90, sessionHours: 2, weekly: 40, weeklyDays: 3 });
  const b = tok('b', { session: 85, sessionHours: 4, weekly: 30, weeklyDays: 5 });
  const worker = pickAt([a, b], { orchestrator: false, limits: L });
  assert.equal(worker.token, undefined);
  assert.match(worker.held?.why ?? '', /^every token is at a limit \(a: 5-hour 90% \(>= 80\): held until Fri 14:00Z; b: .*\): the first frees up Fri 14:00Z$/);
  assert.equal(worker.held?.next, iso(NOW + 2 * 3_600_000), 'the first token to free up');
  // The orchestrator still runs: the token with the most room (b: max meter 85 vs a: 90), over its cap.
  const orch = pickAt([a, b], { orchestrator: true, limits: L });
  assert.equal(orch.token?.name, 'b');
  assert.equal(orch.how, 'over-cap');
  // Equal room: the soonest reset.
  const x = tok('x', { session: 90, weeklyDays: 4, sessionHours: 1 });
  const y = tok('y', { session: 90, weeklyDays: 2, sessionHours: 1 });
  assert.equal(pickAt([x, y], { orchestrator: true, limits: L }).token?.name, 'y');
  // One at a time does not bind the orchestrator; retired does not stop it; both are "capped".
  const one = tok('one', { weekly: 97, weeklyDays: 2, others: 3 });
  assert.equal(pickAt([one], { orchestrator: true, limits: L }).token?.name, 'one');
  assert.equal(pickAt([tok('ret', { weekly: 99.5, weeklyDays: 2 })], { orchestrator: true, limits: L }).how, 'over-cap');
  // Its own sticky token stays while capped.
  assert.equal(pickAt([a, b], { orchestrator: true, limits: L, sticky: 'a' }).token?.name, 'a');
  // w1112: no cap holds the ops worker either (held, one at a time with its slot taken, retired): the most room first.
  const ops = pickAt([a, b], { orchestrator: false, ops: true, limits: L });
  assert.equal(ops.token?.name, 'b');
  assert.equal(ops.how, 'over-cap');
  assert.equal(pickAt([one], { orchestrator: false, ops: true, limits: L }).token?.name, 'one');
  assert.equal(pickAt([tok('ret', { weekly: 99.5, weeklyDays: 2 })], { orchestrator: false, ops: true, limits: L }).how, 'over-cap');
});

test('pickPool: used up is used up for everyone; a pool with one token left serves the orchestrator', () => {
  const dead = tok('dead', { weekly: 100, weeklyDays: 2 });
  const dead2 = tok('dead2', { session: 100, sessionHours: 1 });
  for (const [orchestrator, ops] of [[false, false], [true, false], [false, true]]) {
    const p = pickAt([dead, dead2], { orchestrator, ops, limits: L });
    assert.equal(p.token, undefined, `orchestrator=${orchestrator} ops=${ops}`);
    assert.match(p.held?.why ?? '', /^every token is used up \(/);
    assert.equal(p.held?.next, iso(NOW + 1 * 3_600_000), 'the 5-hour window frees first');
  }
  const capped = tok('capped', { session: 91, sessionHours: 1 });
  assert.equal(pickAt([dead, capped], { orchestrator: true, limits: L }).token?.name, 'capped');
  assert.equal(pickAt([dead, capped], { orchestrator: false, limits: L }).token, undefined);
  assert.equal(pickAt([dead, capped], { orchestrator: false, ops: true, limits: L }).token?.name, 'capped', 'w1112: the ops worker too');
  assert.equal(pickAt([], { orchestrator: true, limits: L }).token, undefined, 'no tokens: the caller decides (the transition)');
  assert.equal(pickAt([], { orchestrator: false, ops: true, limits: L }).token, undefined);
  assert.match(heldReason([dead], new Map([[dead.id, judge(dead, L)]])).why, /^every token is used up \(dead: /);
  assert.equal(clock(undefined), 'its next reset');
  assert.equal(clock('2026-10-09T14:05:00Z'), 'Fri 14:05Z');
});

test("the dispatcher's reserve: 5% a day to the weekly reset and 20% of the 5-hour window, 0 at the reset", () => {
  const u = (weekly: number, session: number, days?: number): PlanUsage => ({ available: true, asOf: '', models: [], weekly: { label: 'w', percent: weekly, ...(days !== undefined ? { resetsAt: iso(NOW + days * DAY) } : {}) }, session: { label: 's', percent: session } });
  const r7 = reserveOf(u(41, 12, 7), L, NOW);
  assert.equal(r7.weekly, 35);
  assert.equal(r7.session, 20);
  assert.equal(r7.inReserve, false);
  assert.equal(reserveOf(u(41, 12, 5), L, NOW).weekly, 25);
  assert.equal(reserveOf(u(41, 12, 1), L, NOW).weekly, 5);
  assert.equal(reserveOf(u(41, 12, 0), L, NOW).weekly, 0);
  assert.equal(reserveOf(u(41, 12, 9), L, NOW).weekly, 35, 'never more than a week');
  assert.equal(reserveOf(u(41, 12, -1), L, NOW).weekly, 0, 'a reset in the past: nothing kept');
  assert.equal(reserveOf(u(41, 12), L, NOW).weekly, 35, 'no reset time: the whole week');
  // Inside the reserve: weekly at or past 100 - reserve, or the 5-hour window at or past 80.
  assert.equal(reserveOf(u(65, 12, 7), L, NOW).inReserve, true, '65 >= 100 - 35');
  assert.equal(reserveOf(u(64, 12, 7), L, NOW).inReserve, false);
  assert.equal(reserveOf(u(64, 12, 1), L, NOW).inReserve, false, 'near the reset the reserve is small');
  assert.equal(reserveOf(u(96, 12, 1), L, NOW).inReserve, true);
  assert.equal(reserveOf(u(10, 80, 7), L, NOW).inReserve, true, 'the 5-hour side');
  // No reading yet: counted as inside the reserve.
  const none = reserveOf(undefined, L, NOW);
  assert.equal(none.noReading, true);
  assert.equal(none.inReserve, true);
  // The per-day figure is the config's.
  assert.equal(reserveOf(u(41, 12, 5), { ...L, reservePerDay: 2 }, NOW).weekly, 10);
});

test("w828: reserveOf says WHICH limit put the token inside its buffer, and reserveReason names only that one", () => {
  const u = (weekly: number, session: number, days = 5.2): PlanUsage => ({ available: true, asOf: '', models: [], weekly: { label: 'w', percent: weekly, resetsAt: iso(NOW + days * DAY) }, session: { label: 's', percent: session, resetsAt: iso(NOW + 10 * 60_000) } });
  // Session only: the live case, weekly 51% (buffer 26%) and 5-hour 93% (buffer 20%).
  const sessionOnly = reserveOf(u(51, 93), L, NOW);
  assert.deepEqual([sessionOnly.inReserve, sessionOnly.sessionIn, sessionOnly.weeklyIn], [true, true, false]);
  assert.equal(Math.round(sessionOnly.weekly), 26);
  assert.equal(reserveReason(sessionOnly, u(51, 93), NOW), '5-hour 93% (buffer 20%), resets in 10 min');
  // Weekly only.
  const weeklyOnly = reserveOf(u(80, 12), L, NOW);
  assert.deepEqual([weeklyOnly.inReserve, weeklyOnly.sessionIn, weeklyOnly.weeklyIn], [true, false, true]);
  assert.equal(reserveReason(weeklyOnly, u(80, 12), NOW), `weekly 80% (buffer 26%), resets ${clock(iso(NOW + 5.2 * DAY))}`);
  // Both.
  const both = reserveOf(u(80, 93), L, NOW);
  assert.deepEqual([both.sessionIn, both.weeklyIn], [true, true]);
  assert.equal(reserveReason(both, u(80, 93), NOW), `5-hour 93% (buffer 20%), resets in 10 min; weekly 80% (buffer 26%), resets ${clock(iso(NOW + 5.2 * DAY))}`);
  // Neither: not in the buffer, no reason.
  const calm = reserveOf(u(51, 12), L, NOW);
  assert.deepEqual([calm.inReserve, calm.sessionIn, calm.weeklyIn], [false, false, false]);
  assert.equal(reserveReason(calm, u(51, 12), NOW), '');
  // No reading: inside for want of a reading, neither limit blamed, no figure shown.
  const none = reserveOf(undefined, L, NOW);
  assert.deepEqual([none.inReserve, none.noReading, none.sessionIn, none.weeklyIn], [true, true, false, false]);
  assert.equal(reserveReason(none, undefined, NOW), 'no reading yet (counted as inside the buffer)');
});

test('w828: resetIn reads a reset as minutes, hours, or a clock time, and owns up to an unknown one', () => {
  const at = (ms: number) => iso(NOW + ms);
  assert.equal(resetIn(at(10 * 60_000), NOW), 'in 10 min');
  assert.equal(resetIn(at(30_000), NOW), 'any moment now');
  assert.equal(resetIn(at(-5 * 60_000), NOW), 'any moment now', 'already past: the reading is old, the reset is due');
  assert.equal(resetIn(at(3 * 3_600_000 + 5 * 60_000), NOW), 'in 3 h 5 min');
  assert.equal(resetIn(at(2 * 3_600_000), NOW), 'in 2 h');
  assert.equal(resetIn(at(3 * DAY), NOW), clock(at(3 * DAY)));
  assert.equal(resetIn(undefined, NOW), 'at an unknown time');
});

test("w979: the label is pool:ok below the one-at-a-time cap, pool:one-at-a-time in the band (slot free or taken), and the rarer states keep their names", () => {
  const v = (o: Parameters<typeof tok>[1]) => judge(tok('a', o), L, NOW);
  const ok = v({ weekly: 94, others: 3, session: 10 });
  assert.equal(poolLabel(ok), 'pool:ok');
  assert.equal(ok.shown, '5-hour 10%, weekly 94%', 'the two meters stay, nothing calculated');
  // One at a time with its slot FREE: no longer called ok (lothsahn found that misleading).
  const free = v({ weekly: 95, others: 0, session: 10 });
  assert.equal(free.state, 'one-at-a-time');
  assert.equal(free.slotTaken, false);
  assert.equal(usable(free), true, 'a new job still takes the free slot');
  assert.equal(poolLabel(free), 'pool:one-at-a-time');
  assert.equal(free.shown, '5-hour 10%, weekly 95%');
  // ... and with its slot TAKEN: the same label, and not usable.
  const taken = v({ weekly: 98.2, others: 2 });
  assert.equal(poolLabel(taken), 'pool:one-at-a-time');
  assert.equal(taken.slotTaken, true);
  assert.equal(usable(taken), false);
  for (const view of [ok, free, taken]) assert.doesNotMatch(`${poolLabel(view)} ${view.shown}`, /score|%\/day|left over|before it stops|slot is|room/, 'no calculation, no slot wording');
  // The rarer states: the same pool:<state> form.
  assert.equal(poolLabel(v({ session: 85, sessionHours: 2 })), 'pool:held');
  assert.equal(poolLabel(v({ weekly: 99.5, weeklyDays: 2 })), 'pool:retired');
  assert.equal(poolLabel(v({ weekly: 100, weeklyDays: 2 })), 'pool:exhausted');
  assert.equal(poolLabel(judge(withReserve(tok('r', { weekly: 97, weeklyDays: 4 })), L, NOW)), 'pool:reserved');
  assert.equal(poolLabel(ok, true), 'pool:ok priority');
  assert.equal(poolLabel(free, true), 'pool:one-at-a-time priority');
  // Under the one-job limit nothing changes; the limits are the config's.
  assert.equal(judge(tok('a', { weekly: 90, others: 1 }), { ...L, onePerWeekly: 90, retireWeekly: 96 }, NOW).state, 'one-at-a-time');
  assert.equal(judge(tok('a', { weekly: 89, others: 1 }), { ...L, onePerWeekly: 90, retireWeekly: 96 }, NOW).state, 'ok');
});

test('w747: poolKind and poolBanner: the banner only when every token is held, retired or used up', () => {
  const v = (t: PoolToken) => judge(t, L);
  const lab = (name: string, t: PoolToken) => ({ name, last4: name.slice(-4), view: v(t) });
  // lothsahn's pool on 2026-10-09: one token, 95% weekly, one agent running: busy with its one job, not over any cap.
  const lothsahn = [lab('host-lothsahn-claude-1', tok('t1', { weekly: 95, others: 1 }))];
  assert.equal(poolKind(lothsahn.map((x) => x.view)), 'slot-taken');
  assert.equal(poolBanner(lothsahn, 'your', false), undefined, 'no top banner for it');
  // the same token with its slot free serves
  assert.equal(poolKind([v(tok('t1', { weekly: 95, others: 0 }))]), 'serving');
  assert.equal(poolBanner([lab('t1', tok('t1', { weekly: 95 }))], 'your', false), undefined);
  // one ok token among capped ones: never a banner
  const mixed = [lab('aaaa', tok('a', { session: 90, sessionHours: 2 })), lab('bbbb', tok('b', { weekly: 99.5, weeklyDays: 2 })), lab('cccc', tok('c'))];
  assert.equal(poolKind(mixed.map((x) => x.view)), 'serving');
  assert.equal(poolBanner(mixed, 'your', false), undefined);
  // a held token and one busy with its one job: new work waits for the running one, or a reset: still not "over"
  const busy = [lab('aaaa', tok('a', { session: 90, sessionHours: 2 })), lab('bbbb', tok('b', { weekly: 96, others: 1 }))];
  assert.equal(poolKind(busy.map((x) => x.view)), 'slot-taken');
  assert.equal(poolBanner(busy, 'your', false), undefined);
  // every token held or retired: the banner, in plain words, with the first reset
  const over = [lab('aaaa', tok('a', { session: 90, sessionHours: 2, weekly: 30 })), lab('bbbb', tok('b', { weekly: 99.5, weeklyDays: 2 }))];
  assert.equal(poolKind(over.map((x) => x.view)), 'over');
  const b = poolBanner(over, 'your', false)!;
  assert.equal(b.kind, 'held');
  assert.match(b.text, /^Every one of your Claude tokens is at a limit \(aaaa …aaaa: 5-hour 90% \(>= 80\): held until Fri 14:00Z; bbbb …bbbb: weekly 99\.5% \(>= 99\): retired until .*\)\. New work waits until the first one frees up \(Fri 14:00Z\)\.$/);
  assert.match(poolBanner(over, 'ben', true)!.text, /^Every one of ben's Claude tokens is at a limit .*the orchestrator keeps running on the token with the most room until it is used up\.$/);
  // every token used up: the other kind
  const dead = [lab('aaaa', tok('a', { weekly: 100, weeklyDays: 2 })), lab('bbbb', tok('b', { session: 100, sessionHours: 1 }))];
  assert.equal(poolKind(dead.map((x) => x.view)), 'used-up');
  const d = poolBanner(dead, 'your', true)!;
  assert.equal(d.kind, 'exhausted');
  assert.match(d.text, /^All your Claude tokens are used up .*New work waits until the first one frees up \(Fri 13:00Z\) and the orchestrator is stopped; there is no override\.$/);
  assert.equal(poolKind([]), 'serving', 'no tokens is the transition, never a banner');
  assert.equal(poolBanner([], 'your', false), undefined);
});

test('w747: the held reason of a busy one-job token says it is not over anything', () => {
  const t = tok('a', { weekly: 96, others: 1 });
  const r = heldReason([t], new Map([[t.id, judge(t, L)]]));
  assert.equal(r.why, 'no token is free for a new job right now (a: weekly 96%, one job at a time; its slot is taken (1 running)): a new job starts when the running one finishes');
  assert.doesNotMatch(r.why, /every token is at a limit|over its caps|used up/);
  // with a held neighbour the reset is named as the other way out
  const h = tok('h', { session: 90, sessionHours: 2 });
  assert.match(heldReason([t, h], new Map([[t.id, judge(t, L)], [h.id, judge(h, L)]])).why, /a new job starts when the running one finishes, or when the first limit lifts Fri 14:00Z$/);
  assert.equal(heldReason([h, t], new Map([[t.id, judge(t, L)], [h.id, judge(h, L)]])).token, t.id, 'the account named is the one whose job may end at any time (w11709)');
});

test('w747: a pool banner is for its own person only; the whole-system banners are for everyone', () => {
  const all = [
    { id: 'pool:lothsahn', person: 'lothsahn', text: 'x' },
    { id: 'pool:ben', person: 'ben', text: 'y' },
    { id: 'reserve:k', text: 'the dispatcher token' },
  ];
  assert.deepEqual(warningsForUser(all, 'ben')?.map((w) => w.id), ['pool:ben', 'reserve:k'], 'ben never sees lothsahn\'s');
  assert.deepEqual(warningsForUser(all, 'Lothsahn')?.map((w) => w.id), ['pool:lothsahn', 'reserve:k'], 'user ids compare without case; lothsahn never sees ben\'s');
  assert.deepEqual(warningsForUser(all, 'carol')?.map((w) => w.id), ['reserve:k'], 'someone with no pool sees none of them');
  assert.equal(warningsForUser(all.slice(0, 2), 'carol'), undefined);
  assert.equal(warningsForUser(undefined, 'ben'), undefined);
});

// ---------------------------------------------------------------- w9194: restored weighted quota score (w971 / w1659)

test('w9194: weighted quota score: weekly % left per effective hour × 5-hour room ranks highest first (73%-left in 4 days beats 3%-left in 3 days)', () => {
  const ben2 = tok('vault-ben-2', { weekly: 97, weeklyDays: 3, session: 0 });
  const ben1 = tok('vault-ben-1', { weekly: 27, weeklyDays: 4, session: 0 });
  const ben3 = tok('vault-ben-3', { weekly: 5, weeklyDays: 6, session: 0 });
  const order = pickOrder(L, NOW);
  for (const list of [[ben2, ben1, ben3], [ben3, ben1, ben2], [ben1, ben3, ben2]]) {
    for (const orchestrator of [false, true]) assert.equal(pickAt(list, { orchestrator, limits: L }).token?.name, 'vault-ben-1');
    assert.deepEqual([...list].sort(order).map((t) => t.name), ['vault-ben-1', 'vault-ben-3', 'vault-ben-2']);
  }
  assert.ok(scoreOf(ben1, NOW, L.resetOffsetHours).perDay! > scoreOf(ben3, NOW, L.resetOffsetHours).perDay!);
  assert.ok(scoreOf(ben3, NOW, L.resetOffsetHours).perDay! > scoreOf(ben2, NOW, L.resetOffsetHours).perDay!);
  assert.equal(effectiveHours(0, 24), MIN_HOURS_TO_RESET);
  assert.ok(Math.abs(effectiveHours(26, 24) - 10.12) < 0.05);
});

test('w9194: 5-hour room scales the score, and a plan with no 5-hour limit keeps full 5-hour room (never halved like r36)', () => {
  const busy5 = tok('busy5', { weekly: 20, weeklyDays: 2, session: 70, sessionHours: 1 });
  const calm5 = tok('calm5', { weekly: 20, weeklyDays: 3, session: 0 });
  assert.equal(pickAt([calm5, busy5], { orchestrator: false, limits: L }).token?.name, 'calm5', '70% 5-hour usage cuts busy5 score to 0.3x, so calm5 wins');
  const ultra = tok('ultra', { weekly: 20, weeklyDays: 2.5 });
  delete ultra.usage!.session;
  const order = pickOrder(L, NOW);
  // ultra has no 5-hour limit -> session = 0 -> full 1.0x room, so 80% in 2.5d beats calm5 (80% in 3d) and busy5 (0.3x)
  assert.deepEqual([calm5, ultra, busy5].sort(order).map((t) => t.name), ['ultra', 'calm5', 'busy5']);
  const explicitZero = tok('zero', { weekly: 20, weeklyDays: 2.5, session: 0 });
  assert.equal(scoreOf(ultra, NOW, L.resetOffsetHours).perDay, scoreOf(explicitZero, NOW, L.resetOffsetHours).perDay, 'no-5h-limit token gets full 1.0x room, never 0.5x');
  // Equal score tie-break: soonest weekly reset, then soonest 5-hour reset, then fewer live runs, then name.
  const a = tok('a', { weekly: 20, weeklyDays: 2, session: 10, sessionHours: 4 });
  const b = tok('b', { weekly: 20, weeklyDays: 2, session: 10, sessionHours: 1 });
  assert.deepEqual([a, b].sort(order).map((t) => t.name), ['b', 'a'], 'equal score breaks by 5-hour reset');
});

test('w9194 hybrid: all weekly-only tokens order by soonest weekly reset; mixed compares best 5-hour against soonest-expiring weekly-only', () => {
  const ultra = (name: string, weekly: number, weeklyDays: number) => {
    const t = tok(name, { weekly, weeklyDays });
    delete t.usage!.session;
    return t;
  };
  // Case 1: All weekly-only (no 5-hour limit): soonest weekly reset wins even with less headroom (3%-left in 2d before 80%-left in 4d).
  const uSoon = ultra('ultra-soon', 97, 2);
  const uMid = ultra('ultra-mid', 20, 4);
  const uLate = ultra('ultra-late', 5, 6);
  for (const list of [[uSoon, uMid, uLate], [uLate, uMid, uSoon], [uMid, uSoon, uLate]]) {
    assert.deepEqual(rankPoolTokens(list, L, NOW).map((t) => t.name), ['ultra-soon', 'ultra-mid', 'ultra-late']);
    assert.equal(pickAt(list, { orchestrator: false, limits: L }).token?.name, 'ultra-soon');
  }

  // Case 2: Mixed — 5-hour token vs soonest-expiring weekly-only token:
  // uSoon has 3% left in 2d (eff ~27.2h -> 2.65%/day); uMid has 80% left in 4d (eff ~72.4h -> 26.5%/day).
  // max5h has 70% left in 3d with 0% 5-hour used (eff ~49.2h -> 34.1%/day).
  // max5h beats uSoon (34.1 > 2.65), and even after max5h is picked, uSoon STILL comes before uMid because weekly-only tokens stay in soonest-reset order.
  const max5hFresh = tok('max-5h', { weekly: 30, weeklyDays: 3, session: 0 });
  assert.deepEqual(rankPoolTokens([uMid, max5hFresh, uSoon], L, NOW).map((t) => t.name), ['max-5h', 'ultra-soon', 'ultra-mid']);
  assert.equal(pickAt([uMid, max5hFresh, uSoon], { orchestrator: false, limits: L }).token?.name, 'max-5h');

  // If uSoon has an imminent reset with substantial quota left (40% left in 1d -> 108.7%/day > max5hFresh 34.1*3 = 102.4), uSoon wins over max5hFresh.
  const uSoonUrgent = ultra('ultra-soon', 60, 1);
  assert.deepEqual(rankPoolTokens([uMid, max5hFresh, uSoonUrgent], L, NOW).map((t) => t.name), ['ultra-soon', 'max-5h', 'ultra-mid']);
  assert.equal(pickAt([uMid, max5hFresh, uSoonUrgent], { orchestrator: false, limits: L }).token?.name, 'ultra-soon');

  // If uSoon resets in 2d with 50% left (44.1%/day), max5hFresh (34.1*3 = 102.4) STILL wins when its 5-hour window is fresh
  // so it consumes its 5-hour sessions as it goes, and yields to uSoon once its 5-hour window fills (e.g. 60% used -> 41.0 < 44.1).
  const uSoon2d = ultra('ultra-soon', 50, 2);
  assert.equal(pickAt([uMid, max5hFresh, uSoon2d], { orchestrator: false, limits: L }).token?.name, 'max-5h', 'fresh 5-hour plan gets steady use even when weekly-only resets sooner');
  const max5hBusy = tok('max-5h', { weekly: 30, weeklyDays: 3, session: 60 });
  assert.equal(pickAt([uMid, max5hBusy, uSoon2d], { orchestrator: false, limits: L }).token?.name, 'ultra-soon', 'once 5-hour window fills up, weekly-only plan takes over');
});

test('w9194: every cap still applies first: the highest-scoring token is skipped when held, one-at-a-time and busy, retired, used up or reserved', () => {
  const later = tok('later', { weekly: 10, weeklyDays: 5, session: 0 });
  const soon = (o: { weekly?: number; session?: number; others?: number }) => tok('soon', { weekly: o.weekly ?? 30, session: o.session ?? 0, others: o.others ?? 0, weeklyDays: 2, sessionHours: 2 });
  assert.equal(pickAt([later, soon({})], { orchestrator: false, limits: L }).token?.name, 'soon', 'it passes: it goes first');
  const skipped = (t: PoolToken, state: string, why: string) => {
    const pick = pickAt([later, t], { orchestrator: false, limits: L });
    assert.equal(pick.token?.name, 'later', why);
    assert.equal(pick.views.get('soon')!.state, state, why);
  };
  skipped(soon({ session: 80 }), 'held', 'the 5-hour hold at 80%');
  skipped(soon({ weekly: 96, others: 1 }), 'one-at-a-time', 'one at a time from 95%, its slot taken');
  skipped(soon({ weekly: 99.2 }), 'retired', 'retired at 99%');
  skipped(soon({ weekly: 100 }), 'exhausted', 'used up at 100%');
  const reserved = { ...soon({}), reserve: { weekly: 30, session: 20, daysLeft: 2, noReading: false, inReserve: true, weeklyIn: true, sessionIn: false, stopSession: false, stopWeekly: false, stopLine: 95 } };
  skipped(reserved, 'reserved', "inside the dispatcher's reserve");
  // One at a time with its slot free still serves when it outscores the other.
  const nearlyFullSoon = tok('soon', { weekly: 96, session: 0, weeklyDays: 0.25 }); // 4% left in 6h (effectiveHours(6, 24) = 1.0) -> 96%/day
  assert.equal(pickAt([later, nearlyFullSoon], { orchestrator: false, limits: L }).token?.name, 'soon');
});

test('w9194: a token with no weekly reset time goes after every scored one; ties: soonest reset, fewer live runs, then name', () => {
  const fresh = tok('fresh', { none: true });
  const noReset = tok('no-reset', { weekly: 5 });
  const known = tok('known', { weekly: 90, weeklyDays: 6 });
  const order = pickOrder(L, NOW);
  assert.equal(pickAt([fresh, noReset, known], { orchestrator: false, limits: L }).token?.name, 'known');
  assert.deepEqual([fresh, noReset, known].sort(order).map((t) => t.name), ['known', 'fresh', 'no-reset'], 'the two unscored: by name');
  // Equal score and resets: fewer live runs, then the name.
  const x = tok('x', { weekly: 50, weeklyDays: 2, others: 2 });
  const y = tok('y', { weekly: 50, weeklyDays: 2, others: 1 });
  const z = tok('z', { weekly: 50, weeklyDays: 2, others: 1 });
  assert.deepEqual([x, z, y].sort(order).map((t) => t.name), ['y', 'z', 'x']);
  assert.equal(pickAt([x, z, y], { orchestrator: false, limits: L }).token?.name, 'y');
  assert.equal(byScore(NOW, 0)(y, z) < 0, true);
});

test('w2722: stickiness is unchanged: a session keeps its token while it passes, even when another resets sooner', () => {
  const soon = tok('soon', { weekly: 30, weeklyDays: 1 });
  const late = tok('late', { weekly: 30, weeklyDays: 5, sessionHours: 2 });
  assert.equal(pickPool([soon, late], { orchestrator: false, limits: L, sticky: 'late', now: NOW }).token?.name, 'late');
  // Once it no longer passes (here the 5-hour hold), the next process goes to the soonest reset.
  const heldLate = tok('late', { weekly: 30, weeklyDays: 5, session: 85, sessionHours: 2 });
  assert.equal(pickPool([soon, heldLate], { orchestrator: false, limits: L, sticky: 'late', now: NOW }).token?.name, 'soon');
});

// ---------------------------------------------------------------- w971: the dispatcher's reserve is enforced

/** A pool token that is also the dispatcher's credential: its reserve at NOW. */
const withReserve = (t: PoolToken, role = 'the dispatcher'): PoolToken => ({ ...t, reserve: reserveOf(t.usage, L, NOW), reserveFor: role });

test("w971: a pool token inside the dispatcher's reserve goes to no worker, no ops worker and no orchestrator while another token has room", () => {
  // The 04:32Z picture: vault-ben-2 at 97% weekly with 4 days to the reset (reserve 20%), vault-ben-1 at 27%.
  const ben2 = withReserve(tok('vault-ben-2', { weekly: 97, weeklyDays: 4, session: 5 }));
  const ben1 = tok('vault-ben-1', { weekly: 27, weeklyDays: 4, session: 5 });
  const v = judge(ben2, L, NOW);
  assert.equal(v.state, 'reserved');
  // 97% is past the stop line too (w1109), which the reason names rather than the buffer.
  assert.match(v.why, /inside the buffer kept for the dispatcher \(weekly 97% \(stop line 95%\), resets /);
  for (const [orchestrator, ops] of [[false, false], [true, false], [false, true]]) {
    for (const list of [[ben2, ben1], [ben1, ben2]]) {
      const p = pickAt(list, { orchestrator, ops, limits: L });
      assert.equal(p.token?.name, 'vault-ben-1', `orchestrator=${orchestrator}`);
      assert.equal(p.how, 'normal');
    }
  }
  // A session already on it (sticky) moves at its next start.
  assert.equal(pickAt([ben2, ben1], { orchestrator: true, limits: L, sticky: 'vault-ben-2' }).token?.name, 'vault-ben-1');
  assert.equal(pickAt([ben2, ben1], { orchestrator: false, limits: L, sticky: 'vault-ben-2' }).token?.name, 'vault-ben-1');
  // Even when it would come first: a reserved token with plenty of room left in a long week is still not handed out.
  const roomy = withReserve(tok('roomy', { weekly: 70, weeklyDays: 6, session: 0 })); // reserve 30%: 70 >= 70, inside
  assert.equal(judge(roomy, L, NOW).state, 'reserved');
  assert.equal(pickAt([roomy, tok('other', { weekly: 90, weeklyDays: 6, session: 0 })], { orchestrator: false, limits: L }).token?.name, 'other');
});

test('w971: nothing else has room: a worker is held with the reason, the orchestrator uses the reserved token; the ops worker the other token first (w1112)', () => {
  const ben2 = withReserve(tok('vault-ben-2', { weekly: 97, weeklyDays: 4, session: 5 }));
  const ben1held = tok('vault-ben-1', { weekly: 30, weeklyDays: 4, session: 90, sessionHours: 2 });
  const worker = pickAt([ben2, ben1held], { orchestrator: false, limits: L });
  assert.equal(worker.token, undefined);
  assert.match(worker.held?.why ?? '', /^every token is at a limit \(vault-ben-2: .*inside the buffer kept for the dispatcher.*; vault-ben-1: 5-hour 90% \(>= 80\): held until/);
  assert.equal(worker.held?.next, iso(NOW + 2 * 3_600_000), 'the first to free up: the 5-hour window, before the buffer lifts');
  const orch = pickAt([ben2, ben1held], { orchestrator: true, limits: L });
  assert.equal(orch.token?.name, 'vault-ben-2');
  assert.equal(orch.how, 'in-reserve');
  assert.equal(pickAt([ben2], { orchestrator: true, limits: L }).token?.name, 'vault-ben-2', 'a pool of one reserved token: the orchestrator runs on it as before');
  assert.equal(pickAt([ben2], { orchestrator: false, limits: L }).token, undefined);
  // w1112: the ops worker is held by no cap, but keeps out of the dispatcher's buffer while the person has another token not
  // used up: the held vault-ben-1 first; the reserved token only when it is the last.
  const ops = pickAt([ben2, ben1held], { orchestrator: false, ops: true, limits: L });
  assert.equal(ops.token?.name, 'vault-ben-1');
  assert.equal(ops.how, 'over-cap');
  const opsLast = pickAt([ben2, tok('gone', { session: 100, sessionHours: 1 })], { orchestrator: false, ops: true, limits: L });
  assert.equal(opsLast.token?.name, 'vault-ben-2');
  assert.equal(opsLast.how, 'in-reserve');
  // The dispatcher's token held past the 5-hour cap (the 07:30Z picture, a pool of one): the ops worker runs on it.
  const held = withReserve(tok('vault-lothsahn-1', { session: 92, sessionHours: 0.3, weekly: 40, weeklyDays: 3 }));
  assert.equal(judge(held, L, NOW).state, 'held');
  assert.equal(pickAt([held], { orchestrator: false, ops: true, limits: L }).token?.name, 'vault-lothsahn-1');
  assert.equal(pickAt([held], { orchestrator: false, limits: L }).token, undefined, 'a worker waits');
  // A reserved token that is itself held or used up stays as those: used up is used up.
  const dead = withReserve(tok('dead', { weekly: 100, weeklyDays: 4 }));
  assert.equal(pickAt([dead], { orchestrator: true, limits: L }).token, undefined);
  assert.equal(pickAt([dead], { orchestrator: false, ops: true, limits: L }).token, undefined);
  // The reserved token being the only one that is ok for the orchestrator, but the other capped: it prefers the reserved one (today's behaviour: an ok token wins).
  const capped = tok('capped', { weekly: 96, weeklyDays: 2, others: 1 });
  assert.equal(pickAt([ben2, capped], { orchestrator: true, limits: L }).token?.name, 'vault-ben-2');
  assert.equal(pickAt([ben2, capped], { orchestrator: false, limits: L }).token, undefined, 'a worker waits for capped to free its slot');
});

test('w971: a token outside its buffer is an ordinary pool token; the buffer lifts as the week runs out', () => {
  // 97% weekly: the buffer (5% a day) is 20% with 4 days left (97 >= 80: inside), 10% with 2 days (97 >= 90: inside), 2.5% with 0.5 day (outside).
  const at = (days: number) => withReserve(tok('t', { weekly: 97, weeklyDays: days, session: 0 }));
  assert.equal(judge(at(4), L, NOW).state, 'reserved');
  assert.equal(judge(at(2), L, NOW).state, 'reserved');
  // w1109: outside the buffer, but 97% is past the dispatcher's stop line (95%), so still no worker; below the line it is ordinary.
  assert.equal(judge(at(0.5), L, NOW).state, 'reserved', 'past the stop line');
  assert.equal(judge(withReserve(tok('t', { weekly: 94, weeklyDays: 0.5, session: 0 })), L, NOW).state, 'ok', 'outside the buffer and below the stop line: an ordinary token');
  // It says when. 97% is past the stop line (w1109), which holds until the weekly reset; at 90% the buffer alone holds it,
  // and lifts (100 - 90) / 5 = 2 days before the reset.
  assert.equal(judge(at(4), L, NOW).until, iso(NOW + 4 * DAY));
  assert.equal(judge(withReserve(tok('t', { weekly: 90, weeklyDays: 4, session: 0 })), L, NOW).until, iso(NOW + 4 * DAY - 2 * DAY));
  // The 5-hour buffer: 85% used is inside the 20% buffer, so 'held' (at 80) comes first; at 79% it is outside; the token is ok.
  assert.equal(judge(withReserve(tok('t', { weekly: 10, weeklyDays: 4, session: 79 })), L, NOW).state, 'ok');
  // The host token's reserve is kept the same way and says for whom.
  const host = withReserve(tok('h', { weekly: 97, weeklyDays: 4 }), 'its own roles');
  assert.match(judge(host, L, NOW).why, /kept for its own roles/);
  // A reserved token with no reading yet counts as inside; with no other token it still serves the orchestrator.
  const noRead = withReserve(tok('nr', { none: true }));
  assert.equal(judge(noRead, L, NOW).state, 'reserved');
  assert.equal(pickAt([noRead], { orchestrator: true, limits: L }).token?.name, 'nr');
  // A token that is not the dispatcher's has no reserve at all.
  assert.equal(judge(tok('plain', { weekly: 97, weeklyDays: 4 }), L, NOW).state, 'one-at-a-time');
});

test('w971: poolKind and the banner read a reserved token as not free (workers cannot use it)', () => {
  const ben2 = withReserve(tok('vault-ben-2', { weekly: 97, weeklyDays: 4 }));
  const ben1 = tok('vault-ben-1', { weekly: 27, weeklyDays: 4 });
  const vs = (...t: PoolToken[]) => t.map((x) => judge(x, L, NOW));
  assert.equal(poolKind(vs(ben2, ben1)), 'serving');
  assert.equal(poolKind(vs(ben2)), 'over');
  const banner = poolBanner([{ name: 'vault-ben-2', last4: 'dAAA', view: vs(ben2)[0] }], 'your', true);
  assert.equal(banner?.kind, 'held');
  assert.match(banner?.text ?? '', /inside the buffer kept for the dispatcher/);
  assert.match(banner?.text ?? '', /the orchestrator keeps running on the token with the most room/);
});

// ---------------------------------------------------------------- w1539: the near-reset caps

/** The near-reset rule off: the caps as they were before w1539. */
const OFF = { ...L, nearResetHours: 0 };
const HOUR = 1 / 24;

test('w1539: inside the last 12 h a token past its 95% or 99% cap takes work again; held and used up still hold', () => {
  const b = tok('b', { weekly: 1, weeklyDays: 6, session: 0 });
  for (const weekly of [97, 99.5]) {
    const near = tok('a', { weekly, weeklyDays: 6 * HOUR, session: 0, others: 2 });
    assert.notEqual(judge(near, L, NOW).state, 'ok', `${weekly}%: capped on its own`);
    const v = judgePool([near, b], L, NOW).get('a')!;
    assert.equal(v.state, 'ok', `${weekly}%: lifted`);
    assert.equal(v.nearReset, true);
    assert.match(v.why, /resets in 6 h, inside the last 12 h, so its 95% and 99% caps are lifted until then/);
    assert.equal(v.shown, `5-hour 0%, weekly ${weekly}%`, 'the label line keeps only the meters (w979)');
  }
  const near = (o: { weekly?: number; session?: number }) => tok('a', { weekly: o.weekly ?? 93, weeklyDays: 6 * HOUR, session: o.session ?? 0, sessionHours: 2 });
  assert.equal(pickAt([near({}), b], { orchestrator: false, limits: L }).token?.id, 'a', 'its reset 6 h out is the soonest');
  // The 5-hour hold still applies: held at 80%.
  const held = pickAt([near({ session: 80 }), b], { orchestrator: false, limits: L });
  assert.equal(held.token?.id, 'b');
  assert.equal(held.views.get('a')!.state, 'held');
  // Used up is used up.
  assert.equal(pickAt([near({ weekly: 100 }), b], { orchestrator: false, limits: L }).token?.id, 'b');
});

test('w1539: the burst floor: the rule holds only while another token of the pool can take a new process', () => {
  const near = tok('a', { weekly: 97, weeklyDays: 6 * HOUR, session: 0, others: 1 });
  const busy = tok('b', { weekly: 20, weeklyDays: 5, session: 85, sessionHours: 2 });
  // b is at its 5-hour hold: a is the pool's only window left, so its caps stay (one job at a time, its slot taken).
  const views = judgePool([near, busy], L, NOW);
  assert.equal(views.get('a')!.state, 'one-at-a-time');
  assert.equal(views.get('a')!.nearReset, undefined);
  assert.ok(pickAt([near, busy], { orchestrator: false, limits: L }).held, 'a worker waits rather than draining the last window');
  // A pool of one token never lifts its caps with the default floor; floor 0 lifts them.
  assert.equal(judgePool([near], L, NOW).get('a')!.state, 'one-at-a-time');
  assert.equal(judgePool([near], { ...L, nearResetFloor: 0 }, NOW).get('a')!.state, 'ok');
  // Floor 2 asks for two other tokens with room.
  const c = tok('c', { weekly: 10, weeklyDays: 4, session: 0 });
  const d = tok('d', { weekly: 10, weeklyDays: 3, session: 0 });
  assert.equal(judgePool([near, c], { ...L, nearResetFloor: 2 }, NOW).get('a')!.state, 'one-at-a-time');
  assert.equal(judgePool([near, c, d], { ...L, nearResetFloor: 2 }, NOW).get('a')!.state, 'ok');
  // The dispatcher's reserve is not touched: a reserved token near its reset stays reserved.
  const reserved = { ...near, reserve: { weekly: 1, session: 20, daysLeft: 0.25, noReading: false, inReserve: true, weeklyIn: true, sessionIn: false, stopSession: false, stopWeekly: true, stopLine: 95 } };
  assert.equal(judgePool([reserved, c], L, NOW).get('a')!.state, 'reserved');
});

test('w1539: the caps change for no token far from its reset', () => {
  // Every pool of three tokens drawn from these meters, all resetting more than 12 h away: the same pick, states and order.
  const weekly = [0, 40, 80, 96, 99.5];
  const session = [0, 50, 85];
  const days = [0.6, 1, 3, 6.5];
  let seed = 7;
  const rnd = <T>(xs: T[]) => xs[(seed = (seed * 1103515245 + 12345) % 2 ** 31) % xs.length];
  for (let i = 0; i < 300; i++) {
    const pool = ['a', 'b', 'c'].map((n) => tok(n, { weekly: rnd(weekly), session: rnd(session), weeklyDays: rnd(days), sessionHours: 2, others: rnd([0, 1]) }));
    for (const o of [{ orchestrator: false }, { orchestrator: true }, { orchestrator: false, ops: true }]) {
      const now = pickPool(pool, { ...o, limits: L, now: NOW });
      const before = pickPool(pool, { ...o, limits: OFF, now: NOW });
      assert.equal(now.token?.id, before.token?.id, `pool ${i}`);
      assert.deepEqual([...now.views.values()].map((v) => v.state), [...before.views.values()].map((v) => v.state));
    }
  }
});

test('w1539 / w9194: the settings: hours 0 (off) to 168, the floor a whole number of tokens 0 to 10; resetOffsetHours restored (default 24)', () => {
  assert.equal(checkPoolConfig({ resetOffsetHours: 24 }), undefined);
  assert.equal(poolLimits({ vault: { pool: { resetOffsetHours: 18 } } }).resetOffsetHours, 18);
  assert.equal(poolLimits({ vault: { pool: { resetOffsetHours: 0 } } }).resetOffsetHours, 0);
  assert.match(checkPoolConfig({ resetOffsetHours: 169 }) ?? '', /resetOffsetHours is a number of hours from 0 \(off\) to 168/);
  assert.match(checkPoolConfig({ resetOffsetMinutes: 5 }) ?? '', /resetOffsetMinutes is not a setting/);
  assert.equal(poolLimits({ vault: { pool: { nearResetHours: 0 } } }).nearResetHours, 0);
  assert.equal(poolLimits({ vault: { pool: { nearResetHours: 24, nearResetFloorTokens: 2 } } }).nearResetFloor, 2);
  assert.equal(poolLimits({ vault: { pool: { nearResetHours: 500 } } }).nearResetHours, 12, 'out of range is the default');
  assert.equal(poolLimits({ vault: { pool: { nearResetFloorTokens: 1.5 } } }).nearResetFloor, 1);
  assert.equal(checkPoolConfig({ nearResetHours: 168, nearResetFloorTokens: 0 }), undefined);
  assert.match(checkPoolConfig({ nearResetHours: 169 }) ?? '', /nearResetHours is a number of hours from 0 \(off\) to 168/);
  assert.match(checkPoolConfig({ nearResetFloorTokens: 1.5 }) ?? '', /nearResetFloorTokens is a whole number of tokens from 0 to 10/);
  assert.match(checkPoolConfig({ nearResetFloorTokens: 11 }) ?? '', /whole number of tokens/);
  // Off: no token's caps are lifted, however near its reset.
  const near = tok('a', { weekly: 97, weeklyDays: 2 * HOUR, others: 1 });
  assert.equal(judgePool([near, tok('b')], OFF, NOW).get('a')!.state, 'one-at-a-time');
});

test('a plan with no 5-hour window (w2709): weekly only, 0% on that meter, so the 5-hour hold and buffer never trip', () => {
  const t = tok('ultra', { weekly: 79, weeklyDays: 3 });
  delete t.usage!.session;
  const v = judge(t, L);
  assert.equal(v.state, 'ok');
  assert.equal(v.shown, 'weekly 79%', 'no session text at all (lothsahn: "display the weekly limit only")');
  assert.equal(metersOf(t.usage).session, 0);
  assert.equal(metersOf(t.usage).noSessionLimit, true);
  assert.deepEqual([tok('later', { session: 0, weekly: 10, weeklyDays: 4 }), t].sort(pickOrder(L, NOW)).map((x) => x.name), ['later', 'ultra'], 'higher weekly headroom per effective hour wins, and ultra keeps full 1.0x 5-hour room');
  const r = reserveOf(t.usage, L, NOW);
  assert.equal(r.sessionIn || r.stopSession, false);
  // A reading with the 5-hour window and no weekly one keeps the weekly as unknown, labelled, never a bare 50%.
  const w = tok('odd', { session: 30 });
  delete w.usage!.weekly;
  assert.equal(judge(w, L).shown, '5-hour 30%, weekly unknown (counted as 50%)');
});

test('w2785: a token\'s own weekly cap: at or above it retired (cap shown), below it unchanged, no cap is today\'s behaviour, the reset brings it back', () => {
  const C = poolLimits({ vault: { pool: { weeklyCapPercent: { b3: 90 } } } });
  assert.deepEqual(C.weeklyCaps, { b3: 90 });
  assert.equal(poolLimits(undefined).weeklyCaps, undefined, 'no cap set: the field is off');
  const at = judge(tok('b3', { weekly: 90, weeklyDays: 2 }), C, NOW);
  assert.equal(at.state, 'retired');
  assert.equal(at.capped, true);
  assert.equal(outOfPool(at), true, 'its agents move off it at their next turn');
  assert.match(at.shown, /^weekly 90% \(cap 90%\): retired until \w{3} \d\d:\d\dZ$/);
  assert.equal(at.until, iso(NOW + 2 * DAY), 'it lifts at the weekly reset');
  const under = judge(tok('b3', { weekly: 86, weeklyDays: 2 }), C, NOW);
  assert.equal(under.state, 'ok');
  assert.match(under.shown, /weekly 86% \(cap 90%\)/, 'the line shows the cap under it too');
  assert.equal(judge(tok('b2', { weekly: 90 }), C, NOW).state, 'ok', 'a token without a cap is untouched');
  assert.equal(judge(tok('b3', { weekly: 90 }), L, NOW).state, 'ok', 'no cap config: 90% is an ordinary token');
  assert.equal(judge(tok('b3', { none: true }), poolLimits({ vault: { pool: { weeklyCapPercent: { b3: 40 } } } }), NOW).state, 'ok', 'no reading: the cap needs a real weekly figure');
  // The reset: the same token read below its cap after its window reset serves again.
  assert.equal(judge(tok('b3', { weekly: 1, weeklyDays: 7 }), C, NOW).state, 'ok');
});

test('w2785: an account at its cap gets no new work from anyone: worker, orchestrator use-it-up, ops worker; near its reset too', () => {
  const C = poolLimits({ vault: { pool: { weeklyCapPercent: { b3: 90 } } } });
  const b2 = tok('b2', { weekly: 40, weeklyDays: 4 });
  const b3 = tok('b3', { weekly: 90, weeklyDays: 2 });
  assert.equal(pickAt([b2, b3], { orchestrator: false, limits: C }).token?.name, 'b2', 'the worker gets the other token, though b3 resets first');
  assert.equal(pickAt([b2, b3], { orchestrator: false, limits: C, sticky: 'b3' }).token?.name, 'b2', 'a session on it moves off');
  // Every other token past its limits: the orchestrator and the ops worker use those up, never the capped one.
  const b2full = tok('b2', { weekly: 99.5, weeklyDays: 4 });
  assert.equal(pickAt([b2full, b3], { orchestrator: true, limits: C }).token?.name, 'b2', 'the orchestrator uses the retired b2 up, not the capped b3 with more room');
  assert.equal(pickAt([b2full, b3], { orchestrator: false, ops: true, limits: C }).token?.name, 'b2', 'the ops worker likewise');
  const b2out = tok('b2', { weekly: 100, weeklyDays: 4 });
  const none = pickAt([b2out, b3], { orchestrator: true, limits: C });
  assert.equal(none.token, undefined, 'only the capped token left: the orchestrator is held, the 10% stays its person\'s');
  assert.equal(pickAt([b2out, b3], { orchestrator: false, ops: true, limits: C }).token, undefined, 'the ops worker too');
  assert.match(none.held?.why ?? '', /b3: weekly 90% \(cap 90%\): retired until/);
  // Inside the last hours before its weekly reset the near-reset rule lifts the 95/99 caps, never the token's own.
  const near = tok('b3', { weekly: 92, weeklyDays: 0.2 });
  const views = judgePool([tok('b2', { weekly: 10, weeklyDays: 4 }), near], C, NOW);
  assert.equal(views.get('b3')?.state, 'retired');
  assert.equal(views.get('b3')?.capped, true);
});

test('w2785: the weeklyCapPercent config is a map of vault entry name to a percent', () => {
  assert.equal(checkPoolConfig({ weeklyCapPercent: { 'vault-ben-3': 90 } }), undefined);
  assert.equal(checkPoolConfig({ weeklyCapPercent: {} }), undefined);
  assert.match(checkPoolConfig({ weeklyCapPercent: { 'vault-ben-3': 101 } }) ?? '', /weeklyCapPercent\.vault-ben-3 is a percent from 0 to 100/);
  assert.match(checkPoolConfig({ weeklyCapPercent: 90 }) ?? '', /map of vault entry name/);
  assert.match(checkPoolConfig({ weeklyCapPercent: { 'a b': 90 } }) ?? '', /not a vault entry name/);
  assert.equal(poolLimits({ vault: { pool: { weeklyCapPercent: { x: 500 } } } }).weeklyCaps, undefined, 'a bad map is read as none');
});

test("w9203: a token's own weekly cap (w2785) bounds its weighted score, so the pool does not plan with its owner's share", () => {
  const a = tok('a', { weekly: 60, weeklyDays: 3, session: 0 });
  const b = tok('b', { weekly: 75, weeklyDays: 3, session: 0 });
  assert.deepEqual(rankPoolTokens([a, b], L, NOW).map((t) => t.name), ['a', 'b'], 'no cap: 40% left beats 25% left');
  const capped = { ...L, weeklyCaps: { a: 70 } };
  assert.deepEqual(rankPoolTokens([a, b], capped, NOW).map((t) => t.name), ['b', 'a'], 'a capped at 70%: 10% left, so b leads');
  assert.equal(scoreOf(a, NOW, 0, { a: 70 }).perDay! * 4, scoreOf(a, NOW, 0).perDay!, 'room 10 is a quarter of room 40');
});

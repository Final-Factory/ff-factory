// w11769: the open pull request limit that adjusts itself between a floor and a ceiling.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WorkItem } from '../shared/types.ts';
import { normalizeSetting } from './appConfig.ts';
import { CiMetricsCollector, type CiMetricsGh } from './ciMetricsCollect.ts';
import {
  ADJUST_EVERY_MS, ADJUST_STEP, adjustOpenPrLimit, DEFAULT_OPEN_PR_ADJUST, endOpenPrAdjust, openPrAdjusts, openPrDirection, openPrLimitNow, readOpenPrAdjust, READINGS_OLD_MS,
  type OpenPrAdjust, type OpenPrAdjustState, type OpenPrReadings,
} from './openPrAdjust.ts';
import { putRequests, setup } from './orchestratorsTestKit.ts';
import { TestHistory } from './testHistory.ts';

const FFU = 'Final-Factory/ffu';
const KEY = 'final-factory/ffu';
const GAME = 'Final-Factory/FinalFactory';
const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (t: number) => new Date(t).toISOString();
const ON: OpenPrAdjust = { mode: 'on', floor: 20, ceiling: 45 };
/** 48 merges in 6 hours: 8 an hour. */
const good = (over: Partial<OpenPrReadings> = {}): OpenPrReadings => ({ at: iso(NOW), merged: 48, waitMin: 5, breaks: 2, mergedDay: 150, ...over });

test('w11769: each reading moves the limit the right way, and says why', () => {
  const way = (r: Partial<OpenPrReadings>, open = 24, held = 10) => openPrDirection(good(r), open, held, 20);
  assert.equal(way({}).step, 1);
  assert.match(way({}).why, /10 wait for a place, 24 open merge in about 3 h at 8 merges an hour, checks wait 5 min/);

  assert.equal(way({}, 24, 0).step, 0, 'nothing waits');
  assert.equal(way({ merged: 24 }).step, 0, '6 h of open pull requests: neither');
  assert.match(way({ merged: 12 }).why, /merge in about 12 h.*over 10 h/);
  assert.equal(way({ merged: 12 }).step, -1);
  assert.equal(way({ merged: 0 }).step, -1, 'nothing merges');
  assert.equal(way({ merged: 0 }, 19).step, 0, 'few are open: a quiet time is no jam');
  assert.equal(way({ merged: 0 }, 0, 5).step, 1, 'nothing open and work waits');

  assert.equal(way({ waitMin: 30 }).step, 0);
  assert.equal(way({ waitMin: 60 }).step, -1);
  assert.match(way({ waitMin: 60 }).why, /checks wait 60 min for a runner/);
  assert.equal(way({ waitMin: null }).step, 0, 'no wait known: no raise');

  assert.equal(way({ breaks: 8 }).step, 0, '5.3% of merges');
  assert.equal(way({ breaks: 15 }).step, -1);
  assert.match(way({ breaks: 15 }).why, /15 of 150 merges broke main in 24 h \(10%\)/);
  assert.equal(way({ breaks: 3, mergedDay: 10 }).step, 1, 'three breaks are too few to tell');
  assert.equal(way({ waitMin: 90 }, 24, 0).step, -1, 'a brake needs no waiting work');
});

/** Looks every minute for `hours`, as the blocker watch does. */
function looks(o: { hours: number; adjust?: OpenPrAdjust; fixed?: number; r?: (now: number) => OpenPrReadings | undefined; open?: number; held?: number; state?: OpenPrAdjustState; from?: number }) {
  let state = o.state;
  const said: string[] = [];
  let now = o.from ?? NOW;
  for (const end = now + o.hours * HOUR; now <= end; now += MIN) {
    const got = adjustOpenPrLimit({ repo: FFU, fixed: o.fixed ?? 25, adjust: o.adjust ?? ON, state, readings: o.r ? o.r(now) : good({ at: iso(now) }), open: 'open' in o ? o.open : 24, held: o.held ?? 10, now });
    state = got.state;
    said.push(...got.say);
  }
  return { state: state!, said, now };
}

test('w11769: it moves one step at a time, hours apart, between the floor and the ceiling, and logs each move with its reason', () => {
  const up = looks({ hours: 24 });
  assert.equal(up.state.value, 45, 'stops at the ceiling');
  const moves = up.state.moves;
  assert.deepEqual(moves.map((m) => m.to), [25, 30, 35, 40, 45]);
  for (let i = 1; i < moves.length; i++) {
    assert.equal(Math.abs(moves[i]!.to - moves[i - 1]!.to), ADJUST_STEP);
    assert.ok(Date.parse(moves[i]!.at) - Date.parse(moves[i - 1]!.at) >= ADJUST_EVERY_MS);
    assert.equal(moves[i]!.readings!.merged, 48, 'with what it was decided on');
  }
  assert.equal(up.said.length, 5, 'only moves are logged');
  assert.match(up.said[1]!, /open pull request limit of Final-Factory\/ffu: 25 to 30: raised: 10 wait for a place/);

  const down = looks({ hours: 30, state: up.state, from: up.now, r: (now) => good({ at: iso(now), waitMin: 90 }) });
  assert.equal(down.state.value, 20, 'stops at the floor');
  assert.match(down.said[0]!, /45 to 40: lowered: checks wait 90 min/);
});

test('w11769: missing or stale readings give the fixed number, said once, and the adjusted one returns with them', () => {
  const up = looks({ hours: 12 }).state;
  assert.equal(openPrLimitNow(25, ON, up, good(), NOW).limit, up.value);
  assert.match(openPrLimitNow(25, ON, up, good(), NOW).why, /adjusts itself from 20 to 45; since 20.*: raised: /);
  assert.deepEqual(openPrLimitNow(25, ON, up, undefined, NOW), { limit: 25, why: 'the fixed number of placement.openPrLimit, since the merge readings are missing' });
  const old = good({ at: iso(NOW - READINGS_OLD_MS - MIN) });
  assert.equal(openPrLimitNow(25, ON, up, old, NOW).limit, 25);
  assert.match(openPrLimitNow(25, ON, up, old, NOW).why, /the merge readings are from 2026-12-28T10:59Z, over 60 min old/);

  const from = NOW + 13 * HOUR;
  const lost = looks({ hours: 6, state: up, from, r: () => undefined });
  assert.equal(lost.state.value, up.value, 'it does not move');
  assert.deepEqual(lost.said, ['open pull request limit of Final-Factory/ffu: it does not move, since the merge readings are missing; the fixed number 25 holds']);
  const back = looks({ hours: 0, state: lost.state, from: lost.now });
  assert.match(back.said[0]!, /its readings are back: /);

  const uncounted = looks({ hours: 6, state: up, from, open: undefined });
  assert.equal(uncounted.state.value, up.value);
  assert.match(uncounted.said[0]!, /have no recent count/);
});

test('w11769: a change by hand holds at once: the limit starts again from the new number', () => {
  const up = looks({ hours: 24 }).state;
  assert.equal(openPrLimitNow(30, ON, up, good(), NOW).limit, 30, 'before the next look too');
  const got = looks({ hours: 1, state: up, fixed: 30, from: NOW + 25 * HOUR });
  assert.equal(got.state.value, 30);
  assert.match(got.said[0]!, /45 to 30: its settings changed: starts again from the fixed number 30/);
  assert.equal(looks({ hours: 1, state: up, adjust: { ...ON, ceiling: 35 }, fixed: 60 }).state.value, 35, 'the band holds the start too');
  assert.equal(looks({ hours: 1, fixed: 10 }).state.value, 20);
});

test('w11769: in the log only, the fixed number holds and the log says what it would do', () => {
  const log = { ...ON, mode: 'log' as const };
  const got = looks({ hours: 4, adjust: log });
  assert.equal(got.state.value, 30);
  assert.ok(got.state.moves.every((m) => m.log));
  assert.match(got.said[1]!, /\(log only, not in force\): 25 to 30: raised/);
  assert.deepEqual(openPrLimitNow(25, log, got.state, good(), NOW), { limit: 25, why: 'placement.openPrLimit; adjusting itself, in the log only, would have 30' });
  assert.match(openPrLimitNow(25, log, got.state, undefined, NOW).why, /stands still: the merge readings are missing/);
  assert.equal(openPrLimitNow(25, ON, got.state, good(), NOW).limit, 25, 'switched on, it starts from the fixed number');
});

test('w11769: a change of mode logs the number that was in force and the one that is now', () => {
  const on = looks({ hours: 24 }).state;
  const log = { ...ON, mode: 'log' as const };
  assert.match(looks({ hours: 0, state: on, adjust: log }).said[0]!, /: 45 to 25: its settings changed/);
  const shadow = looks({ hours: 24, adjust: log }).state;
  assert.equal(shadow.value, 45);
  assert.match(looks({ hours: 0, state: shadow, fixed: 30 }).said[0]!, /: 25 to 30: its settings changed/, 'never 45: that was in the log only');
  assert.match(endOpenPrAdjust(FFU, on, 25)!.say[0]!, /no longer adjusts itself, at 45 until now; the fixed number 25 holds/);
  assert.match(endOpenPrAdjust(FFU, shadow, 25)!.say[0]!, /no longer adjusts itself; the fixed number 25 holds/);
  assert.equal(endOpenPrAdjust(FFU, endOpenPrAdjust(FFU, on, 25)!.state, 25), undefined, 'said once');
});

test('w11769: the setting: ffu in the log only by default, off on its own, checked, and never for the game repository', () => {
  assert.deepEqual(DEFAULT_OPEN_PR_ADJUST, { [FFU]: { mode: 'log', floor: 25, ceiling: 60 } });
  assert.deepEqual([...openPrAdjusts(undefined)], [[KEY, { mode: 'log', floor: 25, ceiling: 60 }]]);
  assert.equal(openPrAdjusts({ 'final-factory/FFU': { mode: 'off', floor: 1, ceiling: 2 } }).size, 0);
  assert.deepEqual(openPrLimitNow(25, undefined, undefined, undefined, NOW), { limit: 25, why: 'placement.openPrLimit' });
  assert.deepEqual(readOpenPrAdjust({ [FFU]: { mode: 'on' } }, GAME), { [FFU]: { mode: 'on', floor: 25, ceiling: 60 } }, 'the band may be left out');
  assert.deepEqual(normalizeSetting('placement.openPrAdjust', { 'a/b': { mode: 'on', floor: 5, ceiling: 5 } }), { 'a/b': { mode: 'on', floor: 5, ceiling: 5 } });
  assert.equal(readOpenPrAdjust({}, GAME), undefined);
  assert.throws(() => readOpenPrAdjust({ [GAME]: ON }, `https://github.com/${GAME}.git`), /the game repository/);
  assert.throws(() => readOpenPrAdjust({ [FFU]: { ...ON, floor: 50 } }, GAME), /the floor \(50\) is above the ceiling \(45\)/);
  const bads = [5, null, [], { ffu: ON }, { [FFU]: 'on' }, { [FFU]: {} }, { [FFU]: { ...ON, mode: 'auto' } }, { [FFU]: { ...ON, floor: 0 } }, { [FFU]: { ...ON, ceiling: 501 } }, { [FFU]: { ...ON, step: 9 } }, { 'a/b': { mode: 'on' } }, { [FFU]: ON, 'final-factory/FFU': ON }];
  for (const bad of bads) assert.throws(() => readOpenPrAdjust(bad, GAME), /placement\.openPrAdjust/, JSON.stringify(bad));
});

/** The orchestrators with a count, readings and a kept state the test sets. */
function live(t: TestContext, o: { open: number; adjust?: OpenPrAdjust; state?: OpenPrAdjustState }) {
  const e = setup(t, { autoDispatch: 'live' });
  const at = { now: NOW, open: o.open, readings: good() as OpenPrReadings | undefined, state: o.state, saves: 0 };
  const d = (e.o as unknown as { d: { cfg: { placement?: object }; autoAssessAndRun?: unknown } }).d;
  d.cfg.placement = { ...d.cfg.placement, openPrAdjust: { [FFU]: o.adjust ?? ON } };
  d.autoAssessAndRun = async () => 'handled';
  (e.o as unknown as { now: () => Date }).now = () => new Date(at.now);
  e.o.openPrCount = () => ({ at: iso(at.now), open: at.open, newest: 3000 });
  e.o.openPrAdjust = { readings: () => at.readings && { ...at.readings, at: iso(at.now) }, load: () => at.state, save: (_repo, s) => ((at.state = s), at.saves++) };
  const free = () => [...e.store.openWork.values()].filter((w) => w.status !== 'blocked').map((w) => w.id).sort();
  return { ...e, at, d, free };
}
const row = (n: number, over: Partial<WorkItem> = {}) => ({ id: `w${n}`, repo: FFU, status: 'queued' as const, createdAt: iso(NOW - 60 * MIN + n * MIN), queuedFor: { at: iso(NOW - MIN) }, ...over });

test('w11769: the raised limit lets more start, the gate says the number and why, and it is kept across a restart', (t) => {
  const e = live(t, { open: 25 });
  putRequests(e.store, Array.from({ length: 9 }, (_, i) => row(i + 1)));
  e.o.openPrPass();
  assert.deepEqual(e.free(), [], '25, as fixed');
  assert.match(e.store.work.get('w2')!.blocked!.what, /no new work starts there at 25 or more \(adjusts itself from 20 to 45; starts from placement.openPrLimit\)/);
  e.o.openPrPass();
  assert.equal(e.at.saves, 1, 'nothing moved: nothing kept again');
  e.at.now += ADJUST_EVERY_MS;
  e.o.openPrPass();
  assert.equal(e.at.state!.value, 30);
  e.at.now += MIN;
  e.o.openPrPass();
  assert.equal(e.free().length, 5);
  assert.match(e.store.work.get('w9')!.blocked!.what, /at 30 or more \(adjusts itself from 20 to 45; since 2026-12-28T15:00Z: raised: 9 wait for a place/);
  for (let i = 0; i < 2; i++) {
    e.at.now += ADJUST_EVERY_MS;
    e.o.openPrPass();
  }
  assert.equal(e.at.state!.value, 30, 'places are free, so more would start nothing: the computers are full');

  const again = live(t, { open: 25, state: e.at.state });
  putRequests(again.store, Array.from({ length: 9 }, (_, i) => row(i + 1)));
  again.o.openPrPass();
  assert.equal(again.free().length, 5);

  again.at.readings = undefined;
  again.o.openPrPass();
  assert.equal(again.free().length, 0, 'no readings: 25 again');
  assert.match(again.store.work.get('w9')!.blocked!.what, /at 25 or more \(the fixed number of placement.openPrLimit, since the merge readings are missing\)/);
});

test('w11769: in the log only or off, what starts is what the fixed number lets start', (t) => {
  for (const mode of ['log', 'off'] as const) {
    const e = live(t, { open: 25, adjust: { ...ON, mode } });
    putRequests(e.store, [row(1), row(2), row(3)]);
    for (let i = 0; i < 3; i++, e.at.now += ADJUST_EVERY_MS) e.o.openPrPass();
    assert.equal(e.at.state?.value, mode === 'log' ? 35 : undefined);
    assert.ok(e.store.work.get('w3')!.status === 'blocked', mode);
    assert.match(e.store.work.get('w3')!.blocked!.what, mode === 'log' ? /at 25 or more \(placement.openPrLimit; adjusting itself, in the log only, would have \d+\)/ : /at 25 or more \(placement.openPrLimit\)/);
  }
});

test('w11769: the reason is whole in the gate, with started requests beside the open ones', (t) => {
  const e = live(t, { open: 24 });
  (e.d as { workLiveOf?: unknown }).workLiveOf = undefined;
  const busy = (n: number) => row(n, { status: 'active', queuedFor: undefined, sessionIds: [`s${n}`], firstStartAt: iso(NOW - HOUR), links: { [`s${n}`]: { at: iso(NOW - HOUR) } } as unknown as WorkItem['links'] });
  putRequests(e.store, [...Array.from({ length: 7 }, (_, i) => busy(i + 20)), row(1), row(2)]);
  const what = () => e.store.work.get('w2')!.blocked!.what;
  e.o.openPrPass();
  e.at.now += ADJUST_EVERY_MS;
  e.o.openPrPass();
  e.at.now += MIN;
  e.o.openPrPass();
  assert.match(what(), /and 7 started requests whose .* at 30 or more \(.*raised: 2 wait for a place, 24 open merge in about 3 h at 8 merges an hour, checks wait 5 min for a runner\)$/);
  e.at.readings = undefined;
  e.o.openPrPass();
  assert.match(what(), /since the merge readings are missing\)$/);
  e.at.readings = good();
  e.d.cfg.placement = { openPrAdjust: { [FFU]: { ...ON, mode: 'log' } } } as object;
  e.o.openPrPass();
  assert.match(what(), /in the log only, would have \d+\)$/);
});

test('w11769: switched off and on again, or its limit taken away and given back, it starts from the fixed number', (t) => {
  const state: OpenPrAdjustState = { value: 45, at: iso(NOW), why: 'raised', under: '25/on/20-45', moves: [] };
  for (const off of [{ openPrAdjust: { [FFU]: { ...ON, mode: 'off' } } }, { openPrAdjust: { [FFU]: ON }, openPrLimit: { [FFU]: 'off' } }]) {
    const e = live(t, { open: 25, state });
    putRequests(e.store, [row(1)]);
    const on = e.d.cfg.placement;
    e.d.cfg.placement = off;
    e.o.openPrPass();
    e.o.openPrPass();
    assert.equal(e.at.saves, 1);
    e.d.cfg.placement = on;
    e.o.openPrPass();
    assert.equal(e.at.state!.value, 25);
    assert.deepEqual(e.free(), []);
  }
});

test('w11769: a state that cannot be kept stops neither the holds nor the releases', (t) => {
  const e = live(t, { open: 24 });
  putRequests(e.store, [row(1), row(2)]);
  e.o.openPrAdjust!.save = () => {
    throw new Error('database is locked');
  };
  e.o.openPrPass();
  e.at.open = 20;
  e.at.now += ADJUST_EVERY_MS;
  e.o.openPrPass();
  assert.deepEqual(e.free(), ['w1', 'w2']);
});

test('w11769: every exemption stands while the limit is at its floor', (t) => {
  const e = live(t, { open: 60, adjust: { ...ON, floor: 1 }, state: { value: 1, at: iso(NOW), why: 'lowered', under: '25/on/1-45', moves: [] } });
  putRequests(e.store, [
    row(1), row(2, { priority: 'frantic' }),
    row(3, { title: 'Player crash in a sector' }), row(4, { title: 'Player hang in a sector' }), row(5, { title: 'Player desync in a sector' }),
    row(6, { priority: 'frantic', title: '[fixes-trunk] ffu main does not build', brief: '[fixes-trunk] main is red.' }),
    row(7, { repo: GAME }), row(8),
    row(9), row(10, { openPrPass: { at: iso(NOW), by: 'Ben' } }),
  ]);
  const w9 = e.store.work.get('w9')!;
  e.store.putWork({ ...w9, status: 'blocked', queuedFor: undefined, sessionIds: ['s9'], links: { s9: { at: iso(NOW) } } as unknown as WorkItem['links'], blocked: { kind: 'request', ref: 'w8', what: 'w8', at: iso(NOW), by: 'test' } });
  e.o.openPrPass();
  assert.equal(e.at.state!.value, 1);
  assert.deepEqual(e.free(), ['w10', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8'], 'held: w1 and w2, whose priority alone does not exempt it');
});

test('w11769: the readings come from the test history alone, at most every 15 minutes, and a failed look leaves the old ones', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-adjust-'));
  let now = NOW;
  const history = new TestHistory({ dataDir: dir, now: () => now });
  try {
    const asked: string[] = [];
    let down = false;
    const say = (what: string) => {
      asked.push(what);
      if (down) throw new Error('GitHub said 502');
      return [];
    };
    const gh: CiMetricsGh = { runs: async () => say('runs'), jobs: async () => say('jobs'), prs: async () => say('prs'), openPrs: async () => say('openPrs') };
    const store = { work: new Map([['w1', { firstStartAt: iso(NOW - 9 * HOUR) }]]) };
    const make = (openPrAdjust?: object) => new CiMetricsCollector({
      cfg: { dataDir: dir, testHistory: { enabled: true, repo: GAME, ffuRepo: FFU }, placement: { openPrAdjust } } as unknown as ConstructorParameters<typeof CiMetricsCollector>[0]['cfg'],
      history, gh, store: store as unknown as ConstructorParameters<typeof CiMetricsCollector>[0]['store'], now: () => now, log: () => {},
    });
    const pr = (n: number, merged: number | null, request: string | null = null) => {
      const t = iso(merged ?? NOW - 5 * HOUR);
      return { repo: FFU, pr: n, title: '', branch: `b${n}`, base: 'main', headSha: null, mergeSha: null, request, author: 'x', state: merged ? 'merged' : 'open', createdAt: t, mergedAt: merged ? t : null, closedAt: null, updatedAt: t, blames: null } as Parameters<TestHistory['addCiPrs']>[0][number];
    };
    history.addCiPrs([pr(1, NOW - HOUR), pr(2, NOW - 5 * HOUR), pr(3, NOW - 7 * HOUR), pr(4, NOW - 25 * HOUR), pr(5, null, 'w1')]);
    const run = (runId: number, at: number, queueS: number, reason: string, conclusion = 'success') => ({
      repo: FFU, runId, attempt: 1, workflow: 'ci.yml', name: null, event: 'push', reason, branch: 'main', sha: `s${runId}`, pr: null, request: null, status: 'completed', conclusion,
      createdAt: iso(at), startedAt: iso(at), completedAt: iso(at + 10 * MIN), queueS, runS: 60, runnerS: 60, greenKey: null, url: null, jobs: [],
    }) as unknown as Parameters<TestHistory['addCiRuns']>[0][number];
    history.addCiRuns([run(1, NOW - HOUR, 600, 'pr-gate'), run(2, NOW - 2 * HOUR, 1200, 'recheck'), run(3, NOW - 4 * HOUR, 9999, 'pr-gate'), { ...run(6, NOW - 5 * HOUR, 7200, 'pr-gate'), completedAt: iso(NOW - HOUR) }, run(4, NOW - HOUR, 9999, 'main-batch'), run(5, NOW - 8 * HOUR, 0, 'main-batch', 'failure')]);
    history.noteCompileError(FFU, 5, 1, 'error[E0308]');

    const c = make();
    assert.equal(c.openPrReadings(FFU), undefined);
    await c.look();
    const without = make({ [FFU]: { mode: 'off', floor: 1, ceiling: 2 } });
    const first = asked.splice(0).length;
    assert.deepEqual(c.openPrReadings(FFU), { at: iso(NOW), merged: 2, waitMin: 20, breaks: 1, mergedDay: 3, startToPrH: 4 });
    assert.deepEqual(make().openPrReadings(FFU), c.openPrReadings(FFU), 'a restarted portal reads them back');

    now += 5 * MIN;
    await c.look();
    assert.equal(c.openPrReadings(FFU)!.at, iso(NOW), 'taken 5 minutes ago');
    now += 11 * MIN;
    await c.look();
    assert.equal(c.openPrReadings(FFU)!.at, iso(now));
    const taken = now;
    down = true;
    now += 20 * MIN;
    await c.look();
    assert.equal(c.openPrReadings(FFU)!.at, iso(taken), 'the look read nothing new');
    down = false;
    asked.length = 0;
    await without.look();
    assert.equal(c.openPrReadings(FFU)!.at, iso(taken), 'off: none are taken');
    assert.ok(asked.length <= first && first > 0, 'readings ask GitHub nothing');

    const state: OpenPrAdjustState = { value: 30, at: iso(NOW), why: 'raised', under: '25/on/20-45', moves: [] };
    await c.saveOpenPrAdjustState(FFU, state);
    assert.deepEqual(make().openPrAdjustState(FFU), state);
    history.setMeta(`open_pr_adjust:${KEY}`, '{"value":"x"}');
    assert.equal(c.openPrAdjustState(FFU), undefined);
    history.setMeta(`open_pr_readings:${KEY}`, 'nonsense');
    assert.equal(c.openPrReadings(FFU), undefined);
  } finally {
    await history.idle();
    history.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

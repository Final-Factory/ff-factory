// w11810: what one project may use of one subscription (server/projectLimits.ts; docs/vault.md section 18).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CellAccountBroker, checkCellAccountEventsAnswer, checkHubAccountState, type HubAccountStatePayload } from './accountBroker.ts';
import {
  accountRef, bothHolds, checkUseReport, countUse, HOUR_MS, laterMark, limitHolds, LIMIT_STALE_MS, MAIN_WORK, meterWindow, oldCellMark, ProjectLimits, RATE_MARGIN, unitsPerPercent, useByHour,
  type LimitEntry, type ProjectLimitsDeps,
} from './projectLimits.ts';
import type { CalibrationTurn, QuotaSample } from './quotaCalibration.ts';
import { pinnedDispatcherEntry } from './secrets.ts';
import { pickAgyPool, pickPool, POOL_DEFAULTS, type PoolToken } from './tokenPool.ts';
import type { PlanUsage } from '../shared/types.ts';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const DAY = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();
/** The week in these tests began 3 days ago and resets in 4. */
const START = NOW - 3 * DAY;
const RESET = NOW + 4 * DAY;

const CLAUDE: LimitEntry = { id: 'e-claude', name: 'claude-1', kind: 'claude', owner: 'ann' };
const SPARE: LimitEntry = { id: 'e-spare', name: 'claude-2', kind: 'claude', owner: 'ann' };
const GOOGLE: LimitEntry = { id: 'e-google', name: 'google-1', kind: 'antigravity', owner: 'ann' };

const sample = (at: number, weeklyPct: number, reset = RESET): QuotaSample => ({ at: iso(at), account: 'x', provider: 'claude', weeklyPct, weeklyResetsAt: iso(reset) });

function world(t: { after: (fn: () => void) => void }, over: Partial<ProjectLimitsDeps> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11810-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const w = {
    dir,
    now: NOW,
    entries: [CLAUDE, SPARE, GOOGLE] as LimitEntry[],
    samples: {} as Record<string, QuotaSample[]>,
    turns: [] as CalibrationTurn[],
    keys: { 'token:aaaaaaaaaaaa': 'e-claude', 'agy:bbbbbbbbbbbb': 'e-google' } as Record<string, string>,
    lent: { game: ['e-claude', 'e-google'], lens: ['e-claude', 'e-google'] } as Record<string, string[]>,
    log: [] as string[],
  };
  const deps: ProjectLimitsDeps = {
    dataDir: dir,
    entries: () => w.entries,
    projects: () => [{ id: 'game', name: 'The Game' }, { id: 'lens', name: 'Lens' }],
    mainName: () => 'The main portal',
    samples: (e) => w.samples[e.id] ?? [],
    turns: (since) => w.turns.filter((x) => x.atMs >= since),
    resolve: (ref) => (ref.key ? w.keys[ref.key] : w.entries.find((e) => e.name === ref.name)?.id),
    lent: (p) => w.lent[p] ?? [],
    now: () => w.now,
    log: (l) => w.log.push(l),
    ...over,
  };
  const limits = new ProjectLimits(deps);
  /** A project's portal says it used `units` of `key`, an hour before the clock. */
  const report = (project: string, use: Record<string, number>, at = w.now - HOUR_MS) => limits.noteReport(project, { at: w.now, since: w.now - 8 * DAY, use: Object.fromEntries(Object.entries(use).map(([k, u]) => [k, [[Math.floor(at / HOUR_MS) * HOUR_MS, u]]])) });
  const own = (account: string, provider: 'claude' | 'gemini', units: number, at = w.now - HOUR_MS) => w.turns.push({ atMs: at, account, provider, units });
  return { w, limits, report, own, again: () => new ProjectLimits(deps) };
}

const usage = (weekly: number): PlanUsage => ({ available: true, asOf: iso(NOW), models: [], session: { label: '5-hour', percent: 5, resetsAt: iso(NOW + HOUR_MS) }, weekly: { label: 'weekly', percent: weekly, resetsAt: iso(RESET) } });
const token = (name: string, weekly: number): PoolToken => ({ id: name, name, fingerprint: name, owner: 'ann', others: 0, usage: usage(weekly) });
const holdsOf = (limits: ProjectLimits, project: string, entries: LimitEntry[]) =>
  Object.fromEntries(entries.flatMap((e) => { const h = limitHolds(limits.state(project, e.id), NOW); return h ? [[e.name, h]] : []; }));

test('one project is held at its limit while the others go on, on Claude; it moves to the next account', (t) => {
  const { w, limits, report, own } = world(t);
  w.samples['e-claude'] = [sample(START + HOUR_MS, 1), sample(NOW - 60_000, 60)];
  own('account token:aaaaaaaaaaaa', 'claude', 100);
  report('game', { 'id:e-claude': 400 });
  report('lens', { 'id:e-claude': 100 });
  assert.equal(limits.refresh(), false, 'nothing is limited until someone sets a limit');
  assert.equal(limits.state('game', 'e-claude'), undefined);
  assert.equal(limits.setBy('ann', 'claude-1', 'game', 40), undefined);

  // 400 of 600 dollars of a 60% week is 40%.
  const s = limits.state('game', 'e-claude')!;
  assert.equal(s.used, 40);
  assert.equal(s.held, true);
  assert.equal(s.until, iso(RESET));
  assert.match(s.line, /The Game reached its limit on claude-1: it used 40% .* its limit is 40%, .* until 2027-01-01 12:00 UTC; other projects go on/);
  assert.equal(limits.state('lens', 'e-claude'), undefined);
  assert.equal(limits.state(MAIN_WORK, 'e-claude'), undefined);

  const tokens = [token('claude-1', 60), token('claude-2', 70)];
  for (const kind of [{ orchestrator: false }, { orchestrator: true }, { orchestrator: true, ops: true }]) {
    const pick = (project: string, list = tokens) => pickPool(list, { ...kind, limits: { ...POOL_DEFAULTS, holds: holdsOf(limits, project, [CLAUDE, SPARE]) }, sticky: 'claude-1', now: NOW });
    assert.equal(pick('game').token?.id, 'claude-2', JSON.stringify(kind));
    assert.equal(pick('lens').token?.id, 'claude-1', JSON.stringify(kind));
    const alone = pick('game', [tokens[0]]);
    assert.equal(alone.token, undefined, 'no other account: it waits, whoever it is');
    assert.match(alone.views.get('claude-1')!.why, /The Game reached its limit on claude-1/);
  }
});

test('the same on a Google sign-in, by its records of an earlier sign-in too', (t) => {
  const { w, limits, report, own } = world(t);
  w.samples['e-google'] = [sample(NOW - 60_000, 50)];
  own('account agy:bbbbbbbbbbbb', 'gemini', 1_000_000);
  own('account agy:cccccccccccc', 'gemini', 1_000_000); // a sign-in value nobody knows any more: the only Google account there is
  report('game', { 'id:e-google': 1_000_000, 'agy:dddddddddddd': 2_000_000 });
  report('lens', {});
  limits.setBy('ann', 'google-1', 'game', 30);
  limits.setBy('ann', 'google-1', MAIN_WORK, 30);
  assert.equal(limits.state('game', 'e-google')!.used, 30);
  assert.equal(limits.state('game', 'e-google')!.held, true);
  assert.equal(limits.state(MAIN_WORK, 'e-google')!.used, 20);
  assert.equal(limits.state(MAIN_WORK, 'e-google')!.held, false);
  const hold = limitHolds(limits.state('game', 'e-google'), NOW);
  const google = (name: string, held?: typeof hold) => ({ id: name, name, fingerprint: name, owner: 'ann', others: 0, ...(held ? { capHeld: held } : {}) });
  assert.equal(pickAgyPool([google('google-1', hold), google('google-2')], { now: NOW, sticky: 'google-1' }).account?.name, 'google-2');
  const alone = pickAgyPool([google('google-1', hold)], { now: NOW });
  assert.equal(alone.account, undefined);
  assert.match(alone.held!.why, /The Game reached its limit on google-1/);
  assert.equal(alone.held!.next, iso(RESET));
});

test('with two Google accounts a use that names neither is said to be left out, not put on one of them', (t) => {
  const { w, limits, report } = world(t);
  w.entries = [GOOGLE, { ...GOOGLE, id: 'e-google-2', name: 'google-2' }];
  w.lent.game = ['e-google', 'e-google-2'];
  w.samples['e-google'] = [sample(NOW - 60_000, 50)];
  report('game', { 'id:e-google': 10, 'agy:dddddddddddd': 90 });
  report('lens', {});
  const row = limits.view('ann').find((a) => a.name === 'google-1')!.projects.find((p) => p.project === 'game')!;
  assert.match(row.note ?? '', /1 account in its records could not be matched/);
});

test('a hold ends at the weekly reset by itself, on the main portal and in the project', (t) => {
  const { w, limits, report } = world(t);
  w.samples['e-claude'] = [sample(NOW - 60_000, 60)];
  report('game', { 'id:e-claude': 400 });
  report('lens', {});
  limits.setBy('ann', 'claude-1', 'game', 40);
  const held = limits.state('game', 'e-claude')!;
  assert.equal(held.held, true);
  assert.ok(limitHolds(held, RESET - 1, false), 'a project out of touch with the main portal still obeys it');
  assert.equal(limitHolds(held, RESET, true), undefined, 'and lets go at the reset with no word from the main portal');

  w.now = RESET + 60_000; // the account has not been read since
  assert.equal(limits.refresh(), true);
  assert.equal(limits.state('game', 'e-claude')!.held, false);
  assert.equal(limits.limit('e-claude', 'game'), 40, 'the limit itself stays for the new week');
  assert.match(w.log.at(-1)!, /The Game used 0% of claude-1's week/);
});

test('a reset nobody announced, with the same reset time, starts the count again; a small step down does not', (t) => {
  const { w, limits, report } = world(t);
  w.samples['e-claude'] = [sample(NOW - 5 * HOUR_MS, 60), sample(NOW - 4 * HOUR_MS, 58), sample(NOW - 60_000, 60)];
  report('game', { 'id:e-claude': 400 }, NOW - 6 * HOUR_MS);
  report('lens', {});
  limits.setBy('ann', 'claude-1', 'game', 40);
  assert.equal(limits.state('game', 'e-claude')!.used, 60, 'two points down is no reset');
  w.samples['e-claude'].push(sample(NOW - 30_000, 5));
  limits.refresh();
  assert.equal(limits.state('game', 'e-claude')!.held, false);
  assert.equal(limits.state('game', 'e-claude')!.used, 0);
});

test('where the week began is kept over a restart, once its readings are gone', (t) => {
  const { w, limits, report, again } = world(t);
  w.samples['e-claude'] = [sample(NOW - 3 * HOUR_MS, 60), sample(NOW - 2 * HOUR_MS, 5)];
  limits.setBy('ann', 'claude-1', 'game', 40);
  limits.refresh();
  const start = meterWindow(w.samples['e-claude'], undefined, NOW).start;
  assert.equal(start, NOW - 3 * HOUR_MS);
  assert.equal(meterWindow([sample(NOW - 60_000, 6)], start, NOW).start, start);
  report('game', { 'id:e-claude': 1 });
  assert.equal(again().limit('e-claude', 'game'), 40);
});

test('unset is as before: nothing is held or sent, and clearing puts it back', (t) => {
  const { w, limits, report } = world(t);
  w.samples['e-claude'] = [sample(NOW - 60_000, 90)];
  report('game', { 'id:e-claude': 400 });
  assert.equal(limits.any(), false);
  assert.deepEqual(limits.lines(), []);
  assert.deepEqual(pickPool([token('claude-1', 60)], { orchestrator: false, limits: { ...POOL_DEFAULTS, holds: {} }, now: NOW }), pickPool([token('claude-1', 60)], { orchestrator: false, limits: POOL_DEFAULTS, now: NOW }));
  report('lens', {});
  limits.setBy('ann', 'claude-1', 'game', 10);
  assert.equal(limits.state('game', 'e-claude')!.held, true);
  limits.setBy('ann', 'claude-1', 'game', null);
  assert.equal(limits.state('game', 'e-claude'), undefined);
  assert.equal(limits.any(), false);
});

test("only the account's owner sets a limit, for a project there is, as a whole percent", (t) => {
  const { limits } = world(t);
  assert.equal(limits.setBy('bob', 'claude-1', 'game', 40)?.status, 403);
  assert.equal(limits.setBy('ann', 'nothing', 'game', 40)?.status, 404);
  assert.equal(limits.setBy('ann', 'claude-1', 'nowhere', 40)?.status, 404);
  for (const n of [0, 101, 12.5, NaN]) assert.equal(limits.setBy('ann', 'claude-1', 'game', n)?.status, 400);
  assert.equal(limits.any(), false);
  assert.deepEqual(limits.view('bob'), [], "nobody sees another person's accounts");
});

test('an old or missing reading: the measured cost decides, and with neither the project is held and told so', (t) => {
  const { w, limits, report } = world(t);
  report('game', { 'id:e-claude': 400 });
  report('lens', {});
  limits.setBy('ann', 'claude-1', 'game', 40);
  const s = limits.state('game', 'e-claude')!;
  assert.equal(s.held, true);
  assert.equal(s.used, undefined);
  assert.equal(s.until, undefined);
  assert.match(s.line, /cannot be told \(no reading of the account yet\)/);
  assert.equal(limitHolds(s, NOW, false), undefined, 'a hold with no end lasts only while the main portal says so');

  const window = { start: START, pct: 50, readAt: NOW - LIMIT_STALE_MS - 1 };
  assert.match(countUse('game', { window, units: new Map([['game', 400]]), now: NOW }).unknown!, /last reading of the account is from/);
  assert.equal(countUse('game', { window, units: new Map([['game', 360]]), rate: 40, now: NOW }).used, 360 / (RATE_MARGIN * 40));
  assert.equal(countUse('game', { window, units: new Map([['game', 0]]), now: NOW }).used, 0, 'a project that used nothing is never held');
  assert.equal(w.log.length > 0, true);
});

test("the owner's own use is not put on the projects: a project counts at most its cost at the measured rate", () => {
  const window = { start: START, pct: 80, readAt: NOW };
  const units = new Map([['game', 400], [MAIN_WORK, 400]]);
  assert.equal(countUse('game', { window, units, now: NOW }).used, 40, 'by share alone');
  const used = countUse('game', { window, units, rate: 40, now: NOW }).used!;
  assert.ok(Math.abs(used - 400 / 36) < 1e-9, String(used));
});

test('the cost of a percent is measured over at least 20 points, resets between', () => {
  const s = [sample(NOW - 10 * HOUR_MS, 90), sample(NOW - 8 * HOUR_MS, 98), sample(NOW - 6 * HOUR_MS, 2, RESET + 7 * DAY), sample(NOW - 2 * HOUR_MS, 14, RESET + 7 * DAY)];
  const use: [number, number][] = [[NOW - 7 * HOUR_MS, 440]];
  assert.deepEqual(unitsPerPercent(s, [use, undefined], 0), { rate: 20, points: 22 });
  assert.equal(unitsPerPercent(s.slice(0, 2), [use], 0), undefined);
});

test('a project portal on an older release: charged what nobody else explains, and marked out where it cannot count', (t) => {
  const { w, limits, report } = world(t);
  w.samples['e-claude'] = [sample(NOW - 60_000, 60)];
  report('lens', { 'id:e-claude': 100 });
  limits.setBy('ann', 'claude-1', 'game', 40);
  assert.equal(limits.reports('game'), false);
  const s = limits.state('game', 'e-claude')!;
  assert.equal(s.used, 60, 'no measured cost yet: all of the week');
  assert.equal(s.held, true);
  assert.match(limits.view('ann').find((a) => a.name === 'claude-1')!.projects.find((p) => p.project === 'game')!.note!, /older release/);
  const mark = oldCellMark(limitHolds(s, NOW)!, NOW);
  assert.equal(mark.until, RESET);
  assert.equal(mark.field, 'weekly');
  const real = { ...mark, until: RESET + DAY };
  assert.equal(laterMark(real, mark), real, "the account's own mark is never shortened");
  assert.equal(laterMark(undefined, mark), mark);

  report('game', { 'id:e-claude': 100 });
  limits.refresh();
  assert.equal(limits.reports('game'), true, 'updated: it counts for itself');
  assert.equal(limits.state('game', 'e-claude')!.held, false);
  limits.noteReport('game', undefined);
  assert.equal(limits.reports('game'), false, 'and rolled back it does not');
});

test('a project portal keeps and obeys what it was sent; an older main portal sends nothing', (t) => {
  const { w, limits, report } = world(t);
  w.samples['e-claude'] = [sample(NOW - 60_000, 60)];
  w.samples['e-google'] = [sample(NOW - 60_000, 60)];
  report('game', { 'id:e-claude': 400, 'id:e-google': 400 });
  report('lens', {});
  limits.setBy('ann', 'claude-1', 'game', 40);
  limits.setBy('ann', 'google-1', 'game', 40);
  const payload = (withLimit: boolean): HubAccountStatePayload =>
    ({
      version: 1,
      asOf: NOW,
      leaseExpiresAt: NOW + 600_000,
      claude: [{ key: 'token:aaaaaaaaaaaa', usage: usage(60), otherLive: 0, ...(withLimit ? { limit: limits.state('game', 'e-claude') } : {}) }],
      agy: [{ name: 'google-1', fingerprint: 'bbbbbbbbbbbb', owner: 'ann', checkedAt: NOW, ok: true, cap: { held: false, capped: false, capPercent: 80, line: '' }, otherLive: 0, ...(withLimit ? { limit: limits.state('game', 'e-google') } : {}) }],
    }) as HubAccountStatePayload;
  const sent = (withLimit: boolean) => {
    const p = checkHubAccountState(JSON.parse(JSON.stringify(payload(withLimit))));
    assert.ok(typeof p !== 'string', String(p));
    return p as HubAccountStatePayload;
  };
  const cell = new CellAccountBroker(w.dir);
  cell.apply(sent(false));
  assert.equal(cell.hasLimits(), false);
  assert.equal(cell.limitHeld('token:aaaaaaaaaaaa', NOW), undefined);
  cell.apply(sent(true));
  for (const broker of [cell, new CellAccountBroker(w.dir)]) {
    assert.match(broker.limitHeld('token:aaaaaaaaaaaa', NOW)!.why, /The Game reached its limit on claude-1/);
    assert.equal(broker.limitHeld('google-1', NOW + 3 * DAY)?.until, iso(RESET), 'kept past the lease');
    assert.equal(broker.limitHeld('google-1', RESET), undefined);
    assert.equal(broker.limitLines().length, 2);
  }
  assert.equal(typeof checkHubAccountState({ ...payload(false), claude: [{ ...payload(false).claude[0], limit: { held: 'yes' } }] }), 'string', 'a malformed limit is refused, not taken for none');
});

test('the use a portal reports: summed by hour, read back whole, a malformed one dropped', () => {
  const at = Math.floor(NOW / HOUR_MS) * HOUR_MS;
  const turns: CalibrationTurn[] = [
    { atMs: at + 1, account: 'account token:aaaaaaaaaaaa', provider: 'claude', units: 1 },
    { atMs: at + 2, account: 'account token:aaaaaaaaaaaa', provider: 'claude', units: 2 },
    { atMs: at - 1, account: 'vault token claude-1 …4f2a (x)', provider: 'claude', units: 4 },
    { atMs: at, account: 'the host login', provider: 'claude', units: 8 },
  ];
  const use = useByHour(turns, (x) => { const r = accountRef(x.account); return r && (r.key ?? `name:${r.name}`); });
  assert.deepEqual(use, { 'token:aaaaaaaaaaaa': [[at, 3]], 'name:claude-1': [[at - HOUR_MS, 4]] });
  assert.deepEqual(accountRef('Antigravity sign-in google-1'), { name: 'google-1' });
  const good = { at: NOW, since: NOW - 8 * DAY, use };
  assert.deepEqual(checkUseReport(JSON.parse(JSON.stringify(good))), good);
  for (const bad of [{ ...good, use: { x: [] } }, { ...good, use: { 'id:a': [[at, -1]] } }, { ...good, use: { 'id:a': [[at]] } }, { ...good, at: 'now' }, []]) assert.equal(checkUseReport(bad), undefined);
  const answer = { boot: 'a'.repeat(16), seq: 0, events: [], liveClaude: {}, liveAgy: {} };
  assert.deepEqual((checkCellAccountEventsAnswer({ ...answer, usage: good }) as { usage?: unknown }).usage, good);
  assert.equal((checkCellAccountEventsAnswer({ ...answer, usage: 'x' }) as { usage?: unknown }).usage, undefined, 'the rest of the answer still counts');
});

test('the account-wide cap and a project limit: the stricter wins, and an account held by both waits for both', () => {
  const holds = { 'claude-1': { why: 'the project limit', until: iso(RESET) } };
  const view = (weekly: number, cap?: number, h = {}) => pickPool([token('claude-1', weekly)], { orchestrator: true, limits: { ...POOL_DEFAULTS, ...(cap ? { weeklyCaps: { 'claude-1': cap } } : {}), holds: h }, now: NOW }).views.get('claude-1')!;
  assert.match(view(85, 80).why, /cap 80%/, 'the cap holds with room under the project limit');
  assert.equal(view(60, 80, holds).why, 'the project limit', 'and the project limit with room under the cap');
  assert.equal(view(60, 80).state, 'ok');
  assert.deepEqual(bothHolds({ why: 'a', until: iso(NOW) }, { why: 'b', until: iso(RESET) }), { why: 'a; b', until: iso(RESET) });
  assert.deepEqual(bothHolds(undefined, { why: 'b' }), { why: 'b' });
  assert.equal(bothHolds({ why: 'a', until: iso(NOW) }, { why: 'b' })!.until, undefined, 'one with no known end: no time is promised');
});

test('a dispatcher pinned to an account its project may no longer use runs as if it were not pinned', () => {
  const cfg = { claudeAccounts: { dispatcher: 'vault:claude-1' } } as never;
  assert.equal(pinnedDispatcherEntry(cfg, { limitHeld: () => undefined }), 'claude-1');
  assert.equal(pinnedDispatcherEntry(cfg, { limitHeld: (n) => (n === 'claude-1' ? { why: 'x' } : undefined) }), undefined);
  assert.equal(pinnedDispatcherEntry(cfg, undefined), 'claude-1');
});

test('w11813: the admin sets a limit for the owner, before the project is lent the account; the record, an old file and the release before', (t) => {
  const { w, limits, report, again } = world(t);
  const file = path.join(w.dir, 'project-limits.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, limits: { 'e-claude': { lens: 40 } } }));
  assert.equal(limits.limit('e-claude', 'lens'), 40);
  assert.equal(limits.changed('e-claude', 'lens'), undefined, 'an old limit has no record');

  w.lent.game = []; // switched off by the owner
  w.samples['e-google'] = [sample(START + HOUR_MS, 1), sample(NOW - 60_000, 50)];
  report('game', {});
  report('lens', { 'id:e-google': 10 });
  assert.equal(limits.setBy('ann', 'google-1', 'game', 70, 'loth'), undefined);
  assert.deepEqual(limits.changed('e-google', 'game'), { by: 'loth', at: iso(NOW) });
  const first = limits.state('game', 'e-google')!;
  assert.equal(first.percent, 70);
  assert.equal(first.held, false, 'nothing used yet');
  w.lent.game = ['e-google']; // and only then lent
  limits.refresh();
  assert.equal(limits.state('game', 'e-google')!.percent, 70);
  report('game', { 'id:e-google': 1000 });
  w.samples['e-google'].push(sample(NOW - 30_000, 80));
  limits.refresh();
  assert.equal(limits.state('game', 'e-google')!.held, true, 'and it holds');
  assert.equal(limits.view('ann').find((a) => a.name === 'google-1')!.projects.find((p) => p.project === 'game')!.changed?.by, 'loth');

  assert.equal(limits.setBy('bob', 'google-1', 'game', 5, 'loth')?.status, 404, "the account is not that person's");
  assert.equal(limits.limit('e-google', 'game'), 70);

  // The release before reads version and limits only, and writes the rest back as it read it.
  const old = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; limits: Record<string, Record<string, number>> };
  assert.equal(old.version, 1);
  assert.deepEqual(old.limits, { 'e-claude': { lens: 40 }, 'e-google': { game: 70 } });
  old.limits['e-google'].game = 30;
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(again().limit('e-google', 'game'), 30);
  assert.equal(again().changed('e-google', 'game'), undefined, 'the record is about 70, not 30');

  // The owner has the last word.
  assert.equal(limits.setBy('ann', 'google-1', 'game', null), undefined);
  assert.equal(limits.limit('e-google', 'game'), undefined);
  assert.equal(limits.changed('e-google', 'game')?.by, 'ann');
});

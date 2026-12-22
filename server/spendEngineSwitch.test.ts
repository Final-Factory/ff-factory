import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sumTok, zeroTok, type ModelTok, type TurnUsage } from '../shared/spend.ts';
import { SpendStore, TURN_LOG_DIR, engineOfModel, engineReplayDue, keepOtherEngines, needsEngineReplay, type SpendContext, type TurnLine } from './spend.ts';
import type { Requester, SessionInfo, TranscriptEvent, WorkItem } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w9202: the dispatcher runs some turns on Claude and some on agy (Gemini, w8996). Each result replaced the session's running
 * totals, so an agy turn ($0) dropped Claude's and the next Claude turn was billed Claude's whole running total: its transcript on
 * 2026-12-14 shows Claude turns ending at $2,582-$2,584 between agy turns at $0.00, and spend_report billed the dispatcher
 * $38,680 in 7 days, about $2,570 on each of dozens of requests.
 */

const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const T0 = Date.parse('2026-12-14T10:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const OPUS = 'claude-opus-5-5';
const NEON = 'gemini-4-neon';
const item = (id: string): WorkItem =>
  ({ id, title: `Request ${id}`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: iso(T0), updatedAt: iso(T0), sessionIds: [], overlaps: [], asks: 0, log: [] }) as unknown as WorkItem;
const dispatcher = (id: string): SessionInfo =>
  ({ id, kind: 'orchestrator', orchestratorRole: 'dispatcher', title: 'Dispatcher', status: 'idle', permissionMode: 'default', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS, ranAs: 'token:abc' }) as unknown as SessionInfo;
const tok = (o: Partial<ModelTok[string]>) => ({ ...zeroTok(), ...o });

function world(items: WorkItem[], sessions: SessionInfo[]) {
  const dir = tmpDir('spend-engine-');
  const ctx: SpendContext = { work: () => items, session: (id) => sessions.find((s) => s.id === id), priorResults: () => 1, now: () => T0 + 3_600_000 };
  return { dir, spend: new SpendStore(dir, ctx) };
}
let seq = 0;
const result = (t: number, usage: TurnUsage, costUsd: number): TranscriptEvent => ({ seq: ++seq, t: iso(t), kind: 'result', ok: true, text: 'done', costUsd, turns: 3, durationMs: 10_000, usage });
const user = (t: number, text: string): TranscriptEvent => ({ seq: ++seq, t: iso(t), kind: 'user', text, from: 'orchestrator' });
async function* each(events: TranscriptEvent[]) {
  for (const e of events) yield e;
}
const turnLog = (dir: string) => path.join(dir, TURN_LOG_DIR, '2026-12.jsonl');
const readLog = (dir: string) =>
  fs
    .readFileSync(turnLog(dir), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as TurnLine);
/** The record and the turn log as the old rule left them: the turn at `at` billed `models` (its live line rewritten so). */
function billedAsOld(w: ReturnType<typeof world>, at: string, models: ModelTok, req: [string, number][]) {
  const s = w.spend.session('d')!;
  const lines = readLog(w.dir);
  const live = lines.find((l) => l.at === at && !l.fix)!;
  const extra: ModelTok = {};
  for (const [m, v] of Object.entries(models)) {
    const l = live.models[m] ?? zeroTok();
    extra[m] = { in: v.in - l.in, out: v.out - l.out, cr: v.cr - l.cr, cw: v.cw - l.cw, usd: v.usd - l.usd };
  }
  w.spend.add({ s, at, models: extra, total: sumTok(Object.values(extra)), estimated: false, allocs: req.map(([id, weight]) => ({ id, weight, how: 'message' })), account: 'token:abc' });
  fs.writeFileSync(turnLog(w.dir), lines.map((l) => JSON.stringify(l === live ? { ...l, models, req } : l)).join('\n') + '\n');
  s.engineV = undefined;
  s.cum = { [NEON]: tok({}) }; // as the old rule left the totals after an agy turn
}
// what the old rule billed the third turn: Claude's whole running total
const OLD3 = { [OPUS]: tok({ in: 1_000, out: 50_000, cr: 900_400_000, cw: 2_000_000, usd: 2582.5 }) };

const claude = (usd: number, cr: number) => ({ cum: { [OPUS]: tok({ in: 1_000, out: 50_000, cr, cw: 2_000_000, usd }) } });
// what agy reports today: its model with no tokens and no dollars (server/agyQuery.ts)
const agy = (): TurnUsage => ({ cum: { [NEON]: tok({}) }, main: { in: 0, out: 0, cr: 120_000, cw: 0 } });

/** The dispatcher's day: a Claude turn on w1, an agy turn on w2, a Claude turn on w3 that cost $0.50. */
function day() {
  return [
    user(T0, '[work request] w1 "First"'),
    result(T0 + 60_000, claude(2582, 900_000_000), 2582),
    user(T0 + 120_000, '[work request] w2 "Second"'),
    result(T0 + 180_000, agy(), 0),
    user(T0 + 240_000, '[work request] w3 "Third"'),
    result(T0 + 300_000, claude(2582.5, 900_400_000), 2582.5),
  ];
}

test('engineOfModel and keepOtherEngines (w9202): each engine keeps its own running totals', () => {
  assert.equal(engineOfModel(OPUS), 'claude');
  assert.equal(engineOfModel('claude-haiku-5-5'), 'claude');
  assert.equal(engineOfModel(NEON), 'gemini');
  const prev = { [OPUS]: tok({ usd: 10 }), 'claude-haiku-5-5': tok({ usd: 1 }) };
  // an agy result keeps Claude's totals beside its own
  assert.deepEqual(Object.keys(keepOtherEngines(prev, { [NEON]: tok({}) })).sort(), ['claude-haiku-5-5', OPUS, NEON].sort());
  // a Claude result replaces Claude's (a model it no longer reports goes, as before) and keeps agy's
  const next = keepOtherEngines({ ...prev, [NEON]: tok({ in: 5 }) }, { [OPUS]: tok({ usd: 11 }) });
  assert.deepEqual(Object.keys(next).sort(), [OPUS, NEON].sort());
  assert.equal(next[OPUS].usd, 11);
  assert.equal(next[NEON].in, 5);
  assert.equal(needsEngineReplay({ role: 'worker', models: { [OPUS]: tok({}) } }), false);
  assert.equal(needsEngineReplay({ role: 'worker', models: { [OPUS]: tok({}), [NEON]: tok({}) } }), true);
  assert.equal(needsEngineReplay({ role: 'worker', models: { [OPUS]: tok({}) }, runs: [{ at: iso(T0), model: NEON, src: 'recorded' }] }), true);
  // agy's turns bill $0 and leave no model: a coordinator is read whatever its record names
  assert.equal(needsEngineReplay({ role: 'dispatcher', models: { [OPUS]: tok({}) } }), true);
});

test('w9202: a Claude turn after an agy turn is billed its own rise, not Claude\'s whole running total', () => {
  const w = world([item('w1'), item('w2'), item('w3')], [dispatcher('d')]);
  for (const e of day()) w.spend.observe('d', e);
  const w3 = w.spend.request('w3')!.total;
  assert.ok(Math.abs(w3.usd - 0.5) < 1e-9, `w3 was billed $${w3.usd}`);
  assert.equal(w3.cr, 400_000);
  assert.equal(w.spend.request('w2')?.total.usd ?? 0, 0);
  const s = w.spend.session('d')!;
  assert.ok(Math.abs(s.total.usd - 2582.5) < 1e-9, `the session holds $${s.total.usd}`);
  assert.equal(s.engineV, 2, 'a session first seen by this code needs no replay');
});

test('correctEngineSwitch (w9202): the whole running total billed after an agy turn comes back out, on the logged request and day, once', async () => {
  const w = world([item('w1'), item('w2'), item('w3')], [dispatcher('d')]);
  const events = day();
  for (const e of events) w.spend.observe('d', e);
  // the record as the old rule left it: the third turn read $2,582.50 (the running total) where it cost $0.50
  billedAsOld(w, iso(T0 + 300_000), OLD3, [['w3', 1]]);
  const s = w.spend.session('d')!;
  assert.ok(w.spend.request('w3')!.total.usd > 2582);
  const turnsBefore = s.turns;
  const r = await w.spend.correctEngineSwitch('d', each(events), dispatcher('d'));
  assert.equal(r.turns, 1);
  assert.ok(Math.abs(r.removedUsd - 2582) < 1e-6, `took out $${r.removedUsd}`);
  const w3 = w.spend.request('w3')!;
  assert.ok(Math.abs(w3.total.usd - 0.5) < 1e-6, `w3 holds $${w3.total.usd}`);
  assert.ok(Math.abs(w3.days['2026-12-14'].usd - 0.5) < 1e-6);
  assert.ok(Math.abs(w3.coordDays!.d['2026-12-14'].usd - 0.5) < 1e-6, 'its coordination moves with it');
  assert.ok(Math.abs(w.spend.request('w1')!.total.usd - 2582) < 1e-6, 'the first turn is untouched');
  assert.ok(Math.abs(s.total.usd - 2582.5) < 1e-6);
  assert.ok(Math.abs(s.accounts!['token:abc'].usd - 2582.5) < 1e-6, 'off the account it was billed to');
  assert.equal(s.turns, turnsBefore, 'no turn added or lost');
  // the running totals hold Claude's again, so the next Claude turn is its rise
  assert.equal(s.cum?.[OPUS]?.usd, 2582.5);
  // the turn log gets a correction line the export adds to the turn's
  const fix = readLog(w.dir).filter((l) => l.fix === 'w9202');
  assert.equal(fix.length, 1);
  assert.deepEqual(fix[0].req, [['w3', 1]]);
  assert.ok(Math.abs(sumTok(Object.values(fix[0].models)).usd + 2582) < 1e-3);
  // once
  assert.deepEqual(await w.spend.correctEngineSwitch('d', each(events), dispatcher('d')), { removedUsd: 0, turns: 0 });
});

test('correctEngineSwitch (w9202): a worker that ran on one engine is marked without reading its transcript', async () => {
  const worker = { ...dispatcher('o'), kind: 'worker', orchestratorRole: undefined } as unknown as SessionInfo;
  const w = world([item('w1')], [worker]);
  w.spend.observe('o', user(T0, '[about w1] go'));
  w.spend.observe('o', result(T0 + 60_000, claude(10, 1_000_000), 10));
  const s = w.spend.session('o')!;
  s.engineV = undefined;
  assert.deepEqual(await w.spend.correctEngineSwitch('o', undefined, worker), { removedUsd: 0, turns: 0 });
  assert.equal(s.engineV, 2);
});

test('correctEngineSwitch (w9202, version 2): what comes out is what the turn log billed, not what the replay of the old rule reads', async () => {
  const w = world([item('w1'), item('w2'), item('w3')], [dispatcher('d')]);
  const events = day();
  for (const e of events) w.spend.observe('d', e);
  const s = w.spend.session('d')!;
  s.engineV = undefined; // the record and the log are right already: the turn was billed its $0.50, whatever the old rule reads
  const r = await w.spend.correctEngineSwitch('d', each(events), dispatcher('d'));
  assert.equal(r.turns, 0);
  assert.equal(r.skipped, undefined);
  assert.ok(Math.abs(w.spend.request('w3')!.total.usd - 0.5) < 1e-9);
});

test('correctEngineSwitch (w9202, version 2): a request that holds less than its share gives what it holds, the session the whole', async () => {
  const w = world([item('w1'), item('w2'), item('w3')], [dispatcher('d')]);
  const events = day();
  for (const e of events) w.spend.observe('d', e);
  billedAsOld(w, iso(T0 + 300_000), OLD3, [['_dispatcher', 1]]);
  const s = w.spend.session('d')!;
  // something else took $1,000 out of the bucket since (as on 2026-12-14: the replay asked $7,735 of a bucket holding $6,260)
  const less = { [OPUS]: tok({ usd: 1000 }) };
  w.spend.add({ s, at: iso(T0 + 300_000), models: less, total: sumTok(Object.values(less)), estimated: false, allocs: [{ id: '_dispatcher', weight: 1, how: 'bucket' }], account: 'token:abc', sign: -1 });
  w.spend.add({ s, at: iso(T0 + 300_000), models: less, total: sumTok(Object.values(less)), estimated: false, allocs: [], account: 'token:abc' });
  const r = await w.spend.correctEngineSwitch('d', each(events), dispatcher('d'));
  assert.equal(r.turns, 1);
  assert.ok(Math.abs(r.removedUsd - 2582) < 1e-6, `took out $${r.removedUsd}`);
  assert.match(r.capped ?? '', /_dispatcher gave \$1582\.00 of \$2582\.00/);
  assert.ok(Math.abs(w.spend.request('_dispatcher')!.total.usd) < 1e-6, 'down to zero, never below');
  assert.ok(Math.abs(s.total.usd - 2582.5) < 1e-6, 'the session gives the whole overcount');
});

test('correctEngineSwitch (w9202, version 2): a session version 1 corrected is not corrected twice, and one with no agy turn is not read again', async () => {
  const w = world([item('w1'), item('w2'), item('w3')], [dispatcher('d')]);
  const events = day();
  for (const e of events) w.spend.observe('d', e);
  billedAsOld(w, iso(T0 + 300_000), OLD3, [['w3', 1]]);
  const s = w.spend.session('d')!;
  assert.equal((await w.spend.correctEngineSwitch('d', each(events), dispatcher('d'))).turns, 1);
  // as version 1 left it: corrected, its fix line logged, marked 1; it ran agy turns, so version 2 reads it again
  s.engineV = 1;
  assert.ok(Object.keys(s.gem ?? {}).length > 0, 'its agy turn was counted');
  assert.equal(engineReplayDue(s, true), true);
  const again = await w.spend.correctEngineSwitch('d', each(events), dispatcher('d'));
  assert.deepEqual(again, { removedUsd: 0, turns: 0 }, 'the logged fix line nets the turn to its rise');
  assert.ok(Math.abs(w.spend.request('w3')!.total.usd - 0.5) < 1e-6);
  assert.equal(s.engineV, 2);
  // a coordinator version 1 read that never ran an agy turn is marked without being read
  assert.equal(engineReplayDue({ role: 'dispatcher', models: { [OPUS]: tok({}) } }, true), false);
  assert.equal(engineReplayDue({ role: 'dispatcher', models: { [OPUS]: tok({}) } }, false), true);
});

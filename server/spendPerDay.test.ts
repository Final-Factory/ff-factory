import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SpendStore, buildReport, renderReport, type SpendContext } from './spend.ts';
import { zeroTok, type ModelTok, type Tok } from '../shared/spend.ts';
import type { SessionInfo, TranscriptEvent, WorkItem } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';

/** w11792: the report's lines by model and by account come from the turns in the window, not from each request's whole life. */

const D1 = Date.parse('2026-12-27T12:00:00Z');
const D2 = Date.parse('2026-12-28T12:00:00Z');
const DAY1 = '2026-12-27';
const DAY2 = '2026-12-28';
const O5 = 'claude-opus-5-5';
const O6 = 'claude-opus-5-6';
const iso = (ms: number) => new Date(ms).toISOString();
const tok = (usd: number): Tok => ({ in: usd * 10, out: usd * 100, cr: usd * 1000, cw: usd * 50, usd });
const near = (a: number | undefined, b: number, what?: string) => assert.ok(Math.abs((a ?? 0) - b) < 1e-3, `${what ?? ''} ${a} is not ${b}`);
const usdOf = (m: ModelTok) => Object.values(m).reduce((a, t) => a + t.usd, 0);

const item = { id: 'w1', title: 'Request w1', brief: '', priority: 'normal', keys: [], requesters: [], status: 'active', createdAt: iso(D1), updatedAt: iso(D1), sessionIds: ['s1'], links: { s1: { at: iso(D1 - 3_600_000), how: 'sent' } }, overlaps: [], asks: 0, log: [] } as unknown as WorkItem;

function world(dir = tmpDir('spend-per-day-')) {
  const s1 = { id: 's1', kind: 'worker', title: 'w1: work', status: 'idle', model: O5, ranAs: 'token A' } as unknown as SessionInfo;
  const ctx: SpendContext = { work: () => [item], session: (id) => (id === 's1' ? s1 : undefined), priorResults: () => 1, now: () => D2 };
  return { dir, s1, spend: new SpendStore(dir, ctx) };
}
let seq = 0;
const result = (t: number, cum: ModelTok): TranscriptEvent => ({ seq: ++seq, t: iso(t), kind: 'result', ok: true, text: '', costUsd: usdOf(cum), turns: 1, durationMs: 60_000, usage: { cum } }) as TranscriptEvent;

/** Opus 5.5 for $6 on day 1 on one account, Opus 5.6 for $2 on day 2 on another. */
function twoDays() {
  const w = world();
  w.spend.observe('s1', result(D1, { [O5]: tok(6) }));
  w.s1.model = O6;
  w.s1.ranAs = 'token B';
  w.spend.observe('s1', result(D2, { [O5]: tok(6), [O6]: tok(2) }));
  return w;
}
/** The record as it was before w11792. */
function forget(spend: SpendStore) {
  const r = spend.request('w1')!;
  delete r.modelDays;
  delete r.accountDays;
  return r;
}
/** The turn log is appended behind the turn: wait for its lines. */
async function logLines(dir: string, n: number) {
  const f = path.join(dir, 'spend-turns', '2026-12.jsonl');
  for (let i = 0; i < 200; i++) {
    if (fs.existsSync(f) && fs.readFileSync(f, 'utf8').split('\n').length > n) return f;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('the turn log was not written');
}

test('w11792: a report for day 2 alone shows no model that ran only on day 1', async () => {
  const w = twoDays();
  const check = (spend: SpendStore) => {
    const r = buildReport(spend, D2, { days: 1 });
    assert.deepEqual(Object.keys(r.models), [O6]);
    near(r.models[O6].usd, 2);
    near(r.models[O6].cr, 2000);
    assert.deepEqual(r.accounts.map((a) => a.account), ['token B']);
    assert.equal(r.modelsEstimated, undefined);
    assert.equal(r.accountsEstimated, undefined);
    assert.doesNotMatch(renderReport(r), /split by/);
    const both = buildReport(spend, D2, { days: 2 });
    near(both.models[O5].usd, 6);
    near(both.models[O6].usd, 2);
    near(usdOf(both.models), both.total.usd);
  };
  check(w.spend);
  w.spend.flush();
  await w.spend.saved();
  check(world(w.dir).spend); // and from the saved record
});

test('w11792: days without a record by model are labelled estimated, and the line still adds up to the window', () => {
  const w = twoDays();
  forget(w.spend);
  const r = buildReport(w.spend, D2, { days: 1 });
  near(r.total.usd, 2);
  near(usdOf(r.models), 2);
  near(r.models[O5].usd, 1.5, 'the whole-life mix');
  assert.deepEqual(r.modelsEstimated?.days, [DAY2]);
  near(r.modelsEstimated?.usd, 2);
  near(r.accounts.reduce((a, x) => a + x.usd, 0), 2);
  assert.match(renderReport(r), /\$2\.00 of the split by model is estimated \(2026-12-28\)/);
  assert.match(renderReport(r), /\$2\.00 of the split by account is estimated/);
});

test('w11792: a day recorded in part: the rest is split as the request\'s unrecorded spend, and only it is an estimate', () => {
  const w = twoDays();
  forget(w.spend);
  // another $1 of Opus 5.6 on day 2, recorded per day
  w.spend.observe('s1', result(D2 + 60_000, { [O5]: tok(6), [O6]: tok(3) }));
  const r = buildReport(w.spend, D2, { days: 1 });
  near(r.total.usd, 3);
  near(usdOf(r.models), 3);
  near(r.modelsEstimated?.usd, 2);
  near(r.models[O6].usd, 1 + 0.5);
  const all = buildReport(w.spend, D2, { days: 2 });
  near(all.models[O5].usd, 6);
  near(all.models[O6].usd, 3);
  near(Object.values(all.models).reduce((a, t) => a + t.cr, 0), all.total.cr);
});

test('w11792: older days are read back from the turn log, once', async () => {
  const w = twoDays();
  await logLines(w.dir, 2);
  forget(w.spend);
  assert.equal(await w.spend.rebuildPerDay(), 2);
  const r = buildReport(w.spend, D2, { days: 1 });
  assert.deepEqual(Object.keys(r.models), [O6]);
  assert.deepEqual(r.accounts.map((a) => a.account), ['token B']);
  assert.equal(r.modelsEstimated, undefined);
  assert.equal(r.accountsEstimated, undefined);
  w.spend.flush();
  await w.spend.saved();
  const again = world(w.dir).spend;
  assert.equal(again.perDay?.days, 2);
  assert.equal(await again.rebuildPerDay(), 0);
});

test('w11792: a logged day that holds more than the record stays an estimate; a torn line and an unnamed account do too', async () => {
  const w = twoDays();
  const f = await logLines(w.dir, 2);
  const r = forget(w.spend);
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  delete lines[1].acct;
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n{"at":"2026-');
  r.days[DAY1] = { ...zeroTok(), usd: 4 }; // a correction the log does not know of
  assert.equal(await w.spend.rebuildPerDay(), 1);
  assert.deepEqual(Object.keys(r.modelDays!), [DAY2]);
  assert.deepEqual(Object.keys(r.accountDays!), []);
});

test('w11792: a turn taken back out leaves its day, and no figure below zero on a day without a record', () => {
  const w = twoDays();
  const s = w.spend.session('s1')!;
  const turn = { s, at: iso(D2), models: { [O6]: tok(2) }, total: tok(2), estimated: false, allocs: [{ id: 'w1', weight: 1, how: 'link' as const }], account: 'token B' };
  w.spend.add({ ...turn, sign: -1 });
  const r = w.spend.request('w1')!;
  assert.deepEqual(r.modelDays![DAY2], {});
  w.spend.add(turn);
  near(r.modelDays![DAY2][O6].usd, 2);
  forget(w.spend);
  w.spend.add({ ...turn, sign: -1 });
  assert.equal(r.modelDays![DAY2], undefined);
});

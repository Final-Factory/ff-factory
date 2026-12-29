import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { listUsd, zeroTok, type ModelTok, type TurnUsage } from '../shared/spend.ts';
import { SpendStore, buildReport, gemIn, isGeminiTurn, renderReport, renderRequest, renderSession, type SpendContext } from './spend.ts';
import { spendExport } from './spendExport.ts';
import { agySignInLine } from './agyAccounts.ts';
import type { Requester, SessionInfo, TranscriptEvent, WorkItem } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w9202: every agy (Gemini) turn read 0 tokens and $0, so spend_report showed no Gemini use at all while a sign-in's weekly
 * quota ran out. agy reports no token counts (ACP's usage_update carries only the context size), so its turns, their wall time
 * and the context they ended with are counted, by request, day and sign-in, and labelled as proxies.
 */

const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const T0 = Date.parse('2026-12-14T10:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const OPUS = 'claude-opus-5-5';
const NEON = 'gemini-4-neon';
const AGY = 'account agy:fp1';
const item = (id: string): WorkItem =>
  ({ id, title: `Request ${id}`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: iso(T0), updatedAt: iso(T0), sessionIds: [], overlaps: [], asks: 0, log: [] }) as unknown as WorkItem;
const dispatcher = (id: string): SessionInfo =>
  ({ id, kind: 'orchestrator', orchestratorRole: 'dispatcher', title: 'Dispatcher', status: 'idle', permissionMode: 'default', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS }) as unknown as SessionInfo;
const tok = (o: Partial<ModelTok[string]>) => ({ ...zeroTok(), ...o });

function world(items: WorkItem[], sessions: SessionInfo[]) {
  const ctx: SpendContext = { work: () => items, session: (id) => sessions.find((s) => s.id === id), priorResults: () => 1, now: () => T0 + 3_600_000 };
  return new SpendStore(tmpDir('spend-gemini-'), ctx);
}
let seq = 0;
const result = (t: number, usage: TurnUsage, costUsd: number, durationMs: number): TranscriptEvent => ({ seq: ++seq, t: iso(t), kind: 'result', ok: true, text: 'done', costUsd, turns: 3, durationMs, usage });
const user = (t: number, text: string): TranscriptEvent => ({ seq: ++seq, t: iso(t), kind: 'user', text, from: 'orchestrator' });
async function* each(events: TranscriptEvent[]) {
  for (const e of events) yield e;
}
const claude = (usd: number): TurnUsage => ({ cum: { [OPUS]: tok({ in: 1_000, out: 5_000, cr: 100_000, usd }) } });
// what agy reports (server/agyQuery.ts): its model with no tokens and no dollars, the context in use as the cache read
const agy = (ctx: number): TurnUsage => ({ cum: { [NEON]: tok({}) }, main: { in: 0, out: 0, cr: ctx, cw: 0 } });

test('isGeminiTurn (w9202): a turn whose running totals name only Gemini models', () => {
  assert.equal(isGeminiTurn(agy(1)), true);
  assert.equal(isGeminiTurn(claude(1)), false);
  assert.equal(isGeminiTurn({ cum: { [OPUS]: tok({}), [NEON]: tok({}) } }), false);
  assert.equal(isGeminiTurn(undefined), false);
});

test('w9202: an agy turn is counted on its request, day and sign-in, and spend_report shows it', () => {
  const info = dispatcher('d');
  const spend = world([item('w1'), item('w2')], [info]);
  info.ranAs = 'token:abc';
  spend.observe('d', user(T0, '[work request] w1 "First"'));
  spend.observe('d', result(T0 + 60_000, claude(2), 2, 50_000));
  info.ranAs = AGY;
  spend.observe('d', user(T0 + 120_000, '[work request] w2 "Second"'));
  spend.observe('d', result(T0 + 180_000, agy(120_000), 0, 40_000));
  const w2 = gemIn(spend.request('w2')!.gem);
  assert.deepEqual(w2.total, { turns: 1, ms: 40_000, ctx: 120_000, calls: 1, in: 0, cr: 0, out: 0, estTurns: 1 });
  assert.deepEqual(Object.keys(w2.byAccount), [AGY]);
  assert.equal(spend.request('w1')!.gem, undefined, 'a Claude turn is not Gemini use');
  assert.equal(gemIn(spend.session('d')!.gem).total.turns, 1);
  const signIn = (a: string) => (a === AGY ? 'agy-ben: Gemini weekly 100% used' : undefined);
  const r = buildReport(spend, T0 + 3_600_000, { agySignIn: signIn });
  assert.deepEqual(r.gemini?.total, { turns: 1, ms: 40_000, ctx: 120_000, calls: 1, in: 0, cr: 0, out: 0, estTurns: 1 });
  assert.equal(r.gemini?.bySignIn[0].signIn, 'agy-ben: Gemini weekly 100% used');
  assert.equal(r.gemini?.byRequest[0].id, 'w2');
  const text = renderReport(r);
  assert.match(text, /Gemini \(agy\), not in the dollars above: 1 agy turn\(s\) \(1 calls\), 1 min, 120\.?0?k end-context \[estimated\]/);
  assert.match(text, /gen_metadata/);
  assert.match(text, /- agy-ben: Gemini weekly 100% used \(account agy:fp1\): 1 agy turn/);
  assert.match(text, /- w2 "Request w2".*: 1 agy turn/);
  assert.match(renderRequest(spend, 'w2', (x) => x, 7, signIn), /- on agy-ben: Gemini weekly 100% used: 1 agy turn/);
  assert.doesNotMatch(renderRequest(spend, 'w1', (x) => x, 7, signIn), /Gemini/);
  assert.match(renderSession(spend, 'd', (x) => x, 10, signIn), /Gemini \(agy\).*on agy-ben/);
  // a window with no agy turn says nothing of Gemini
  assert.equal(buildReport(spend, T0 + 30 * 86_400_000).gemini, undefined);
});

test('backfillGemini (w9202): the agy turns before the live count are read once, on the turn log\'s requests; live ones are not counted twice', async () => {
  const info = dispatcher('d');
  const spend = world([item('w1'), item('w2'), item('w3')], [info]);
  info.ranAs = AGY;
  const before = [user(T0, '[work request] w1 "First"'), result(T0 + 60_000, agy(50_000), 0, 30_000), user(T0 + 120_000, '[work request] w2 "Second"'), result(T0 + 180_000, claude(1), 1, 20_000)];
  for (const e of before) spend.observe('d', e);
  // the record as it was before w9202: no agy turn counted, not yet looked at
  const s = spend.session('d')!;
  s.gem = undefined;
  s.gemV = undefined;
  for (const id of ['w1', 'w2']) delete spend.request(id)!.gem;
  // a live agy turn after the deploy: counted live, and marks where the backfill stops
  const after = [user(T0 + 240_000, '[work request] w3 "Third"'), result(T0 + 300_000, agy(80_000), 0, 60_000)];
  for (const e of after) spend.observe('d', e);
  assert.equal(gemIn(s.gem).total.turns, 1);
  const r = await spend.backfillGemini('d', each([...before, ...after]), info);
  assert.deepEqual(r, { turns: 1, ms: 30_000 });
  assert.deepEqual(gemIn(spend.request('w1')!.gem).total, { turns: 1, ms: 30_000, ctx: 50_000, calls: 1, in: 0, cr: 50_000, out: 0, estTurns: 1 });
  assert.deepEqual(gemIn(spend.request('w3')!.gem).total, { turns: 1, ms: 60_000, ctx: 80_000, calls: 1, in: 0, cr: 0, out: 0, estTurns: 1 }, 'the live turn once');
  assert.equal(spend.request('w2')!.gem, undefined);
  assert.equal(gemIn(s.gem).total.turns, 2);
  assert.deepEqual(Object.keys(gemIn(s.gem).byAccount), [AGY], 'the session\'s one agy account');
  assert.deepEqual(await spend.backfillGemini('d', each([...before, ...after]), info), { turns: 0, ms: 0 }, 'once');
});

test('agySignInLine (w9202): the sign-in and its last quota, no email', () => {
  const line = agySignInLine({ name: 'agy-ben', checkedAt: Date.parse('2026-12-14T18:00:00Z'), quota: [{ group: 'Gemini', weekly: { label: 'weekly', percent: 100, resetsAt: '2026-12-17T05:36:00Z' } }] });
  assert.equal(line, 'agy-ben: Gemini weekly 100% used (resets 2026-12-17 05:36 UTC), checked 2026-12-14 18:00 UTC');
  assert.equal(agySignInLine({ name: 'agy-x', checkedAt: 0 }), 'agy-x: not checked yet');
});

test('w11826: live Gemini turns compute API list-price USD, conserve totals, keep Antigravity sign-in separate from Claude accounts, and preserve quota calibration', () => {
  const dir = tmpDir('spend-gem-usd-');
  const w1 = { ...item('w1'), sessionIds: ['wkr1'], links: { wkr1: { at: iso(T0), how: 'sent' as const } } } as unknown as WorkItem;
  const w2 = { ...item('w2'), sessionIds: ['wkr2'], links: { wkr2: { at: iso(T0), how: 'sent' as const } } } as unknown as WorkItem;
  const wkr1 = { id: 'wkr1', kind: 'worker', title: 'w1: Neon work', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, requestedBy: LOTH, ranAs: 'Antigravity sign-in vault-ben-gemini-1' } as unknown as SessionInfo;
  const wkr2 = { id: 'wkr2', kind: 'worker', title: 'w2: Claude work', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS, requestedBy: LOTH, ranAs: 'vault token vault-loth-1 …1234' } as unknown as SessionInfo;
  const disp = { ...dispatcher('d'), ranAs: 'Antigravity sign-in vault-ben-gemini-1' } as unknown as SessionInfo;
  const ctx: SpendContext = { work: () => [w1, w2], session: (id) => [wkr1, wkr2, disp].find((s) => s.id === id), priorResults: () => 1, now: () => T0 + 3_600_000 };
  const spend = new SpendStore(dir, ctx);

  // Worker 1: two measured Gemini turns (simulating usd: 0 from an older daemon)
  const turn1Tok = { in: 1_000_000, out: 100_000, cr: 10_000_000, cw: 0 };
  const turn1Usd = listUsd(NEON, turn1Tok); // $3 + $1.50 + $1.50 = $6.00
  spend.observe('wkr1', user(T0 + 1000, '[about w1 "First"]'));
  spend.observe('wkr1', result(T0 + 60_000, { cum: { [NEON]: tok({ ...turn1Tok, usd: 0 }) }, main: turn1Tok, agySource: 'measured', agyCalls: 5, account: wkr1.ranAs }, 0, 59_000));

  const turn2Tok = { in: 500_000, out: 50_000, cr: 4_000_000, cw: 0 };
  const turn2Usd = listUsd(NEON, turn2Tok); // $1.50 + $0.75 + $0.60 = $2.85
  spend.observe('wkr1', user(T0 + 70_000, '[about w1 "First"]'));
  spend.observe('wkr1', result(T0 + 120_000, {
    cum: { [NEON]: tok({ in: turn1Tok.in + turn2Tok.in, out: turn1Tok.out + turn2Tok.out, cr: turn1Tok.cr + turn2Tok.cr, usd: 0 }) },
    main: turn2Tok,
    agySource: 'measured',
    agyCalls: 3,
    account: wkr1.ranAs,
  }, 0, 50_000));

  // Dispatcher: measured Gemini Helium turn on w1 (coordination) + bucket turn
  const helTok = { in: 200_000, out: 40_000, cr: 2_000_000, cw: 0 };
  const helUsd = listUsd('gemini-helium', helTok); // $0.30 + $0.30 + $0.15 = $0.75
  spend.observe('d', user(T0 + 130_000, '[work request] w1 "First"'));
  spend.observe('d', result(T0 + 150_000, { cum: { 'gemini-helium': tok({ ...helTok, usd: 0 }) }, main: helTok, agySource: 'measured', agyCalls: 2, account: disp.ranAs }, 0, 20_000));
  spend.observe('d', user(T0 + 160_000, '[heartbeat] quiet'));
  spend.observe('d', result(T0 + 170_000, { cum: { 'gemini-helium': tok({ in: helTok.in * 2, out: helTok.out * 2, cr: helTok.cr * 2, usd: 0 }) }, main: helTok, agySource: 'measured', agyCalls: 1, account: disp.ranAs }, 0, 10_000));

  // Worker 2: Claude turn ($10)
  spend.observe('wkr2', user(T0 + 1000, '[about w2 "Second"]'));
  spend.observe('wkr2', result(T0 + 60_000, { cum: { [OPUS]: tok({ in: 100_000, out: 20_000, cr: 1_000_000, usd: 10 }) }, account: wkr2.ranAs }, 10, 59_000));

  const expectedGemUsd = turn1Usd + turn2Usd + helUsd * 2; // $6.00 + $2.85 + $1.50 = $10.35
  const expectedTotalUsd = expectedGemUsd + 10; // $20.35
  const fromSessions = [...spend.sessions.values()].reduce((a, s) => a + s.total.usd, 0);
  const fromRequests = [...spend.requests.values()].reduce((a, r) => a + r.total.usd, 0);
  assert.ok(Math.abs(fromSessions - expectedTotalUsd) < 1e-6, `sessions ${fromSessions} === ${expectedTotalUsd}`);
  assert.ok(Math.abs(fromRequests - expectedTotalUsd) < 1e-6, `requests ${fromRequests} === ${expectedTotalUsd}`);

  const rep = buildReport(spend, T0 + 3_600_000, {
    planQuota: (_acct, provider) =>
      provider === 'gemini'
        ? { label: 'vault-ben-gemini-1', weeklyPct: 35, calibration: { unitsPerWeeklyPct: 1_000_000, weeklyStretches: 3, fiveHourStretches: 0, method: 'stretches' } }
        : { label: 'vault-loth-1', weeklyPct: 20, calibration: { unitsPerWeeklyPct: 5, weeklyStretches: 3, fiveHourStretches: 0, method: 'stretches' } },
  });

  // Conservation in report
  const loose = rep.buckets.reduce((a, b) => a + b.usd, 0);
  assert.ok(Math.abs(rep.workers.usd + rep.coordination.usd + loose - rep.total.usd) < 1e-6);
  assert.ok(Math.abs(rep.total.usd - expectedTotalUsd) < 1e-6);
  assert.ok(Math.abs(rep.models[NEON].usd - (turn1Usd + turn2Usd)) < 1e-6);
  assert.ok(Math.abs(rep.models['gemini-helium'].usd - helUsd * 2) < 1e-6);

  // Antigravity sign-in is NOT in Claude accounts, IS in plans with calculated USD and preserved weekly % calibration
  assert.equal(rep.accounts.some((a) => /gemini|agy|antigravity/i.test(a.account)), false, 'Gemini never attributed to Claude accounts');
  const gemPlan = rep.plans!.find((p) => p.provider === 'gemini')!;
  assert.equal(gemPlan.label, 'vault-ben-gemini-1');
  assert.ok(Math.abs(gemPlan.usd - expectedGemUsd) < 1e-6, `gemini plan usd ${gemPlan.usd} === ${expectedGemUsd}`);
  assert.ok(gemPlan.windowWeeklyPct! > 0, 'Gemini weekly % calibration intact');

  // Role breakdown keeps Claude weekly % calibrated on Claude USD only (not inflated by Gemini USD)
  const wRole = rep.byRole!.find((r) => r.role === 'worker')!;
  assert.ok(Math.abs((wRole.claudeUsd ?? 0) - 10) < 1e-6);
  assert.ok(Math.abs((wRole.geminiUsd ?? 0) - (turn1Usd + turn2Usd)) < 1e-6);
  assert.equal(wRole.claudeWeeklyPct, 2, 'Claude $10 / ($5 per 1%) = 2% weekly, unaffected by Gemini $8.85');
  assert.ok(wRole.geminiWeeklyPct! > 0, 'Gemini weekly % intact on role');

  const txt = renderReport(rep);
  assert.match(txt, /gemini-4-neon \$8\.85/);
  assert.match(txt, /gemini-helium \$1\.50/);
  assert.match(txt, /official Gemini API list rates/);
  assert.match(txt, /vault-ben-gemini-1 \(gemini\): \$10\.35/);
});

test('w11826: repriceGemini prices existing zero-USD Gemini records in spend.json idempotently and spend_export prices historical turn-log lines', () => {
  const dir = tmpDir('spend-gem-reprice-');
  const dayStr = '2026-12-14';
  const w1 = { ...item('w1'), sessionIds: ['wkr1'], links: { wkr1: { at: iso(T0), how: 'sent' as const } } } as unknown as WorkItem;
  const wkr1 = { id: 'wkr1', kind: 'worker', title: 'w1: Neon', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, requestedBy: LOTH, ranAs: 'Antigravity sign-in vault-ben-gemini-1' } as unknown as SessionInfo;
  const ctx: SpendContext = { work: () => [w1], session: (id) => (id === 'wkr1' ? wkr1 : undefined), priorResults: () => 1, now: () => T0 + 3_600_000 };

  const gemTok = { in: 1_000_000, out: 100_000, cr: 10_000_000, cw: 0, usd: 0 }; // listUsd = $6.00
  const claudeTok = { in: 50_000, out: 10_000, cr: 500_000, cw: 0, usd: 4 };
  const acctGem = 'Antigravity sign-in vault-ben-gemini-1';
  const acctClaude = 'vault token vault-loth-1 …1234';
  const preSpend = {
    version: 1,
    requests: {
      w1: {
        id: 'w1',
        title: 'Request w1',
        kind: 'other',
        firstAt: iso(T0),
        lastAt: iso(T0 + 60_000),
        turns: 2,
        total: { in: gemTok.in + claudeTok.in, out: gemTok.out + claudeTok.out, cr: gemTok.cr + claudeTok.cr, cw: 0, usd: 4 },
        models: { [NEON]: gemTok, [OPUS]: claudeTok },
        estimated: zeroTok(),
        sessions: {
          wkr1: { role: 'worker', total: { ...gemTok }, models: { [NEON]: { ...gemTok } }, turns: 1, how: { link: 1 } },
          wkr2: { role: 'worker', total: { ...claudeTok }, models: { [OPUS]: { ...claudeTok } }, turns: 1, how: { link: 1 } },
        },
        accounts: { [acctGem]: { ...gemTok }, [acctClaude]: { ...claudeTok } },
        cats: {},
        calls: 0,
        compactions: 0,
        days: { [dayStr]: { in: gemTok.in + claudeTok.in, out: gemTok.out + claudeTok.out, cr: gemTok.cr + claudeTok.cr, cw: 0, usd: 4 } },
        modelDays: { [dayStr]: { [NEON]: { ...gemTok }, [OPUS]: { ...claudeTok } } },
        accountDays: { [dayStr]: { [acctGem]: { ...gemTok }, [acctClaude]: { ...claudeTok } } },
      },
    },
    sessions: {
      wkr1: {
        id: 'wkr1',
        role: 'worker',
        title: 'w1: Neon',
        firstAt: iso(T0),
        lastAt: iso(T0 + 60_000),
        turns: 1,
        total: { ...gemTok },
        models: { [NEON]: { ...gemTok } },
        estimated: zeroTok(),
        accounts: { [acctGem]: { ...gemTok } },
        requests: { w1: 0 },
        cats: {},
        calls: 0,
        ctxMax: 0,
        compactions: 0,
      },
      wkr2: {
        id: 'wkr2',
        role: 'worker',
        title: 'w1: Claude',
        firstAt: iso(T0),
        lastAt: iso(T0 + 60_000),
        turns: 1,
        total: { ...claudeTok },
        models: { [OPUS]: { ...claudeTok } },
        estimated: zeroTok(),
        accounts: { [acctClaude]: { ...claudeTok } },
        requests: { w1: 4 },
        cats: {},
        calls: 0,
        ctxMax: 0,
        compactions: 0,
      },
    },
  };
  fs.writeFileSync(path.join(dir, 'spend.json'), JSON.stringify(preSpend));
  fs.mkdirSync(path.join(dir, 'spend-turns'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'spend-turns', '2026-12.jsonl'),
    `${JSON.stringify({ at: iso(T0 + 30_000), s: 'wkr1', role: 'worker', model: NEON, src: 'recorded', req: [['w1', 1]], models: { [NEON]: gemTok }, acct: acctGem })}\n`,
  );

  const spend = new SpendStore(dir, ctx);
  const res = spend.repriceGemini();
  assert.equal(res.sessions, 1);
  assert.equal(res.requests, 1);
  assert.ok(Math.abs(res.usd - 6) < 1e-6);

  // Conservation after repricing
  const s1 = spend.session('wkr1')!;
  const r1 = spend.request('w1')!;
  assert.ok(Math.abs(s1.total.usd - 6) < 1e-6);
  assert.ok(Math.abs(s1.requests.w1 - 6) < 1e-6);
  assert.ok(Math.abs(s1.accounts![acctGem].usd - 6) < 1e-6);
  assert.ok(Math.abs(r1.total.usd - 10) < 1e-6);
  assert.ok(Math.abs(r1.models[NEON].usd - 6) < 1e-6);
  assert.ok(Math.abs(r1.days[dayStr].usd - 10) < 1e-6);
  assert.ok(Math.abs(r1.modelDays![dayStr][NEON].usd - 6) < 1e-6);
  assert.ok(Math.abs(r1.accountDays![dayStr][acctGem].usd - 6) < 1e-6);

  // Idempotent on second call and after reload
  assert.deepEqual(spend.repriceGemini(), { sessions: 0, requests: 0, usd: 0 });
  spend.flush();
  const reloaded = new SpendStore(dir, ctx);
  assert.deepEqual(reloaded.repriceGemini(), { sessions: 0, requests: 0, usd: 0 });
  assert.ok(Math.abs(reloaded.request('w1')!.total.usd - 10) < 1e-6);

  // spend_export view=turns prices historical zero-USD Gemini turn-log lines
  const csv = spendExport(reloaded, { view: 'turns', group_by: 'model', since: '2026-12-14', until: '2026-12-15' }, T0 + 3_600_000);
  assert.match(csv, /gemini-4-neon,1,1,1000000,100000,10000000,0,6,0/);
});

test('w11826: delta does not double-count prior Gemini USD when transitioning from zero-USD cum to priced cum', () => {
  const dir = tmpDir('spend-gem-transition-');
  const w1 = { ...item('w1'), sessionIds: ['wkr1'], links: { wkr1: { at: iso(T0), how: 'sent' as const } } } as unknown as WorkItem;
  const wkr1 = { id: 'wkr1', kind: 'worker', title: 'w1: Neon', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, requestedBy: LOTH, ranAs: 'Antigravity sign-in vault-ben-gemini-1' } as unknown as SessionInfo;
  const ctx: SpendContext = { work: () => [w1], session: (id) => (id === 'wkr1' ? wkr1 : undefined), priorResults: () => 1, now: () => T0 + 3_600_000 };

  const prevTok = { in: 0, out: 2_239, cr: 32_831, cw: 0, usd: 0 };
  const prevUsd = listUsd(NEON, prevTok); // $0.03850965
  const preSpend = {
    version: 1,
    geminiPriced: true,
    requests: {
      w1: {
        id: 'w1',
        title: 'Request w1',
        kind: 'other',
        firstAt: iso(T0),
        lastAt: iso(T0),
        turns: 1,
        total: { ...prevTok, usd: prevUsd },
        models: { [NEON]: { ...prevTok, usd: prevUsd } },
        estimated: zeroTok(),
        sessions: { wkr1: { role: 'worker', total: { ...prevTok, usd: prevUsd }, models: { [NEON]: { ...prevTok, usd: prevUsd } }, turns: 1, how: { link: 1 } } },
        cats: {},
        calls: 0,
        compactions: 0,
        days: { '2026-12-14': { ...prevTok, usd: prevUsd } },
      },
    },
    sessions: {
      wkr1: {
        id: 'wkr1',
        role: 'worker',
        title: 'w1: Neon',
        firstAt: iso(T0),
        lastAt: iso(T0),
        turns: 1,
        total: { ...prevTok, usd: prevUsd },
        models: { [NEON]: { ...prevTok, usd: prevUsd } },
        estimated: zeroTok(),
        requests: { w1: prevUsd },
        cats: {},
        calls: 0,
        ctxMax: 0,
        compactions: 0,
        // Stale pre-w11826 cum with usd = 0
        cum: { [NEON]: { ...prevTok } },
      },
    },
  };
  fs.writeFileSync(path.join(dir, 'spend.json'), JSON.stringify(preSpend));

  const spend = new SpendStore(dir, ctx);
  const nextCum = { in: 0, out: 2_541, cr: 74_855, cw: 0 };
  const nextCumUsd = listUsd(NEON, nextCum); // $0.04934325
  const deltaUsd = listUsd(NEON, { in: 0, out: 302, cr: 42_024, cw: 0 }); // $0.0108336
  spend.observe('wkr1', result(T0 + 60_000, { cum: { [NEON]: { ...nextCum, usd: nextCumUsd } }, account: wkr1.ranAs }, nextCumUsd, 10_000));

  const s1 = spend.session('wkr1')!;
  assert.ok(Math.abs(s1.total.usd - (prevUsd + deltaUsd)) < 1e-6, `session total ${s1.total.usd} === ${prevUsd + deltaUsd}`);
  assert.ok(Math.abs(s1.cum![NEON].usd - nextCumUsd) < 1e-6, `session cum ${s1.cum![NEON].usd} === ${nextCumUsd}`);
});

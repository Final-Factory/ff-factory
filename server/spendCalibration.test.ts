import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeGenMetadataRow, readAgyGenMaxIdx, readAgyGenMetadata } from './agyQuery.ts';
import { AgyAccounts } from './agyAccounts.ts';
import { QuotaCalibrationStore, fitStretches, formatCalibration, type CalibrationTurn } from './quotaCalibration.ts';
import { SpendStore, buildReport, canonicalClaudeAccountLabel, gemIn, gemLine, projectOfWork, renderReport, type SpendContext } from './spend.ts';
import { gemEffectiveTokens, zeroTok, type ModelTok, type TurnUsage } from '../shared/spend.ts';
import type { Requester, SessionInfo, TranscriptEvent, WorkItem } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';

/** Encode a protobuf varint (for constructing real gen_metadata test blobs). */
function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
function fieldVarint(f: number, v: number): number[] {
  return [...varint(f * 8), ...varint(v)];
}
function fieldBytes(f: number, b: number[] | Uint8Array): number[] {
  const arr = Array.from(b);
  return [...varint(f * 8 + 2), ...varint(arr.length), ...arr];
}
function fieldStr(f: number, s: string): number[] {
  return fieldBytes(f, new TextEncoder().encode(s));
}
function genMetadataBlob(o: { inTok: number; outTok: number; crTok: number; thought?: number; resp?: number; model?: string; label?: string }): Uint8Array {
  const usage = [
    ...fieldVarint(2, o.inTok),
    ...fieldVarint(3, o.outTok),
    ...(o.crTok ? fieldVarint(5, o.crTok) : []),
    ...(o.thought ? fieldVarint(9, o.thought) : []),
    ...(o.resp ? fieldVarint(10, o.resp) : []),
  ];
  const inner = [
    ...fieldBytes(4, usage),
    ...(o.model ? fieldStr(19, o.model) : []),
    ...(o.label ? fieldStr(21, o.label) : []),
  ];
  return new Uint8Array(fieldBytes(1, inner));
}

test('w9226: decodeGenMetadataRow and readAgyGenMetadata read exact per-call Gemini tokens from SQLite', () => {
  const dir = tmpDir('agy-genmeta-');
  const dbPath = path.join(dir, 'conv.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)');
  const ins = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)');
  ins.run(0, genMetadataBlob({ inTok: 37_984, outTok: 417, crTok: 0, thought: 197, resp: 220, model: 'gemini-4-neon', label: 'Gemini 4 Neon (Medium)' }));
  ins.run(1, genMetadataBlob({ inTok: 10_337, outTok: 490, crTok: 37_985, thought: 275, resp: 215, model: 'gemini-4-neon', label: 'Gemini 4 Neon (Medium)' }));
  ins.run(2, genMetadataBlob({ inTok: 6_037, outTok: 882, crTok: 48_320, thought: 393, resp: 489, model: 'gemini-4-neon', label: 'Gemini 4 Neon (Medium)' }));
  db.close();

  assert.equal(readAgyGenMaxIdx(dbPath), 2);
  const all = readAgyGenMetadata(dbPath, -1)!;
  assert.equal(all.lastIdx, 2);
  assert.equal(all.calls.length, 3);
  assert.deepEqual(all.calls[0], {
    idx: 0,
    model: 'gemini-4-neon',
    modelLabel: 'Gemini 4 Neon (Medium)',
    inputTokens: 37_984,
    cacheReadInputTokens: 0,
    outputTokens: 417,
    thoughtTokens: 197,
    responseTokens: 220,
  });
  const after0 = readAgyGenMetadata(dbPath, 0)!;
  assert.equal(after0.calls.length, 2);
  assert.equal(after0.calls[0].idx, 1);
  assert.equal(after0.calls[1].cacheReadInputTokens, 48_320);

  // Corrupted/empty blob returns undefined safely
  assert.equal(decodeGenMetadataRow(9, new Uint8Array([0xff, 0xff])), undefined);
  assert.equal(readAgyGenMetadata(path.join(dir, 'missing.db'), -1), undefined);
});

test('w9226: AgyAccounts.signInOf resolves Antigravity sign-in labels, agy: fingerprints, and bare names', () => {
  const dir = tmpDir('agy-signin-');
  const fakeVault = {
    list: () => [{ name: 'agy-ben', kind: 'antigravity', fingerprint: 'fp-abc123', owner: 'ben', disabled: false }],
    agySignIns: () => [],
  };
  const accts = new AgyAccounts({ dataDir: dir, vault: () => fakeVault as never });
  assert.equal(accts.signInOf('Antigravity sign-in agy-ben (ben\'s Google account, docs/vault.md section 16)')?.name, 'agy-ben');
  assert.equal(accts.signInOf('account agy:fp-abc123')?.name, 'agy-ben');
  assert.equal(accts.signInOf('agy:fp-abc123')?.name, 'agy-ben');
  assert.equal(accts.signInOf('agy-ben')?.name, 'agy-ben');
  assert.equal(accts.signInOf('vault token vault-lothsahn-1'), undefined);
});

test('w9226: QuotaCalibrationStore fits stretches, computes MAE/MAPE error, and falls back to window calibration', () => {
  const dir = tmpDir('quota-cal-');
  const T0 = Date.parse('2026-12-14T10:00:00Z');
  const iso = (ms: number) => new Date(ms).toISOString();
  const reset = iso(T0 + 3 * 86_400_000);
  const store = new QuotaCalibrationStore(dir, () => T0 + 4 * 3_600_000);

  // 3 stretches on agy-ben: ~1M eff tokens per 1% weekly (with slight real-world noise)
  store.recordSample({ at: iso(T0), account: 'agy-ben', provider: 'gemini', weeklyPct: 10, weeklyResetsAt: reset, fiveHourPct: 5 });
  store.recordSample({ at: iso(T0 + 3_600_000), account: 'agy-ben', provider: 'gemini', weeklyPct: 15, weeklyResetsAt: reset, fiveHourPct: 25 });
  store.recordSample({ at: iso(T0 + 2 * 3_600_000), account: 'agy-ben', provider: 'gemini', weeklyPct: 25, weeklyResetsAt: reset, fiveHourPct: 65 });
  store.recordSample({ at: iso(T0 + 3 * 3_600_000), account: 'agy-ben', provider: 'gemini', weeklyPct: 30, weeklyResetsAt: reset, fiveHourPct: 85 });

  const turns: CalibrationTurn[] = [
    { atMs: T0 + 1_800_000, account: 'agy-ben', provider: 'gemini', units: 5_200_000 }, // actual 5%
    { atMs: T0 + 5_400_000, account: 'agy-ben', provider: 'gemini', units: 9_800_000 }, // actual 10%
    { atMs: T0 + 9_000_000, account: 'agy-ben', provider: 'gemini', units: 5_000_000 }, // actual 5%
  ];
  const cal = store.calibrate('agy-ben', 'gemini', turns);
  assert.equal(cal.method, 'stretches');
  assert.equal(cal.weeklyStretches, 3);
  assert.equal(cal.unitsPerWeeklyPct, 1_000_000);
  assert.ok(cal.weeklyMaePct !== undefined && cal.weeklyMaePct < 0.25, `expected small MAE, got ${cal.weeklyMaePct}`);
  assert.ok(cal.weeklyMape !== undefined && cal.weeklyMape < 0.05, `expected <5% MAPE, got ${cal.weeklyMape}`);
  assert.match(formatCalibration(cal, 'gemini'), /1\.0M eff\. tok\/1% weekly \(3 stretches/);

  // Window fallback when only 1 sample exists (no stretches yet)
  const store2 = new QuotaCalibrationStore(tmpDir('quota-win-'), () => T0 + 3_600_000);
  store2.recordSample({ at: iso(T0 + 3_600_000), account: 'vault-loth-1', provider: 'claude', weeklyPct: 20, weeklyResetsAt: reset });
  const cTurns: CalibrationTurn[] = [{ atMs: T0, account: 'vault-loth-1', provider: 'claude', units: 200 }];
  const wCal = store2.calibrate('vault-loth-1', 'claude', cTurns);
  assert.equal(wCal.method, 'window');
  assert.equal(wCal.unitsPerWeeklyPct, 10); // $200 / 20% = $10 per 1%
  assert.match(formatCalibration(wCal, 'claude'), /\$10\.00\/1% weekly \(window\)/);

  // fitStretches ignores reset-window jumps
  const crossReset = fitStretches(
    [
      { atMs: T0, pct: 90, resetsAt: iso(T0 + 1000) },
      { atMs: T0 + 7_200_000, pct: 95, resetsAt: iso(T0 + 7 * 86_400_000) },
    ],
    () => 50,
  );
  assert.equal(crossReset.stretches, 0);
});

test('w9226: unified spend_report breaks down by role, plan, person, project, and per-call Gemini with labels; backfill v2 counts worker calls', async () => {
  const T0 = Date.parse('2026-12-14T10:00:00Z');
  const iso = (ms: number) => new Date(ms).toISOString();
  const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
  const BEN: Requester = { userId: 'ben', displayName: 'ben' };
  const OPUS = 'claude-opus-5-5';
  const NEON = 'gemini-4-neon';
  const tok = (o: Partial<ModelTok[string]>) => ({ ...zeroTok(), ...o });

  const w1 = { id: 'w1', title: 'FFU: enemy camps', brief: 'FFU work', repo: 'Final-Factory/ffu', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: iso(T0), updatedAt: iso(T0), sessionIds: ['wkr1'], links: { wkr1: { at: iso(T0), how: 'sent' } }, overlaps: [], asks: 0, log: [] } as unknown as WorkItem;
  const w2 = { id: 'w2', title: 'FF Factory: spend meter', brief: 'portal', repo: 'Final-Factory/ff-factory', priority: 'normal', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: 'active', createdAt: iso(T0), updatedAt: iso(T0), sessionIds: ['wkr2'], links: { wkr2: { at: iso(T0), how: 'sent' } }, overlaps: [], asks: 0, log: [] } as unknown as WorkItem;
  assert.equal(projectOfWork(w1), 'FFU');
  assert.equal(projectOfWork(w2), 'FF Factory');

  const worker1 = { id: 'wkr1', kind: 'worker', title: 'w1: FFU enemy camps', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, requestedBy: LOTH, ranAs: "Antigravity sign-in agy-ben (ben's Google account)" } as unknown as SessionInfo;
  const worker2 = { id: 'wkr2', kind: 'worker', title: 'w2: spend meter', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS, requestedBy: BEN, ranAs: 'vault token vault-ben-1 …bbbb' } as unknown as SessionInfo;
  const disp = { id: 'disp', kind: 'orchestrator', orchestratorRole: 'dispatcher', title: 'Dispatcher', status: 'idle', permissionMode: 'default', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, ranAs: "Antigravity sign-in agy-ben (ben's Google account)" } as unknown as SessionInfo;

  const ctx: SpendContext = {
    work: () => [w1, w2],
    session: (id) => [worker1, worker2, disp].find((s) => s.id === id),
    priorResults: () => 1,
    defaultProject: 'Final Factory',
    now: () => T0 + 3_600_000,
  };
  const spend = new SpendStore(tmpDir('spend-unified-'), ctx);

  // Worker 1 runs a measured Gemini turn (50 calls from gen_metadata)
  const gemMeasured: TurnUsage = {
    cum: { [NEON]: tok({ in: 500_000, cr: 10_000_000, out: 40_000, usd: 0 }) },
    main: { in: 500_000, cr: 10_000_000, out: 40_000, cw: 0 },
    agySource: 'measured',
    agyCalls: 50,
    agyCtxEnd: 220_000,
    account: worker1.ranAs,
  };
  spend.observe('wkr1', { seq: 1, t: iso(T0 + 1000), kind: 'user', text: '[about w1 "FFU: enemy camps"]', from: 'orchestrator' });
  spend.observe('wkr1', { seq: 2, t: iso(T0 + 600_000), kind: 'result', ok: true, text: 'done', costUsd: 0, turns: 50, durationMs: 599_000, usage: gemMeasured });

  // Worker 2 runs a Claude turn
  spend.observe('wkr2', { seq: 3, t: iso(T0 + 1000), kind: 'user', text: '[about w2 "FF Factory: spend meter"]', from: 'orchestrator' });
  spend.observe('wkr2', { seq: 4, t: iso(T0 + 120_000), kind: 'result', ok: true, text: 'done', costUsd: 12.5, turns: 5, durationMs: 119_000, usage: { cum: { [OPUS]: tok({ in: 50_000, out: 10_000, cr: 1_000_000, usd: 12.5 }) }, account: worker2.ranAs } });

  // Dispatcher runs a short measured Gemini turn (2 calls)
  const dispGem: TurnUsage = {
    cum: { [NEON]: tok({ in: 10_000, cr: 100_000, out: 1_000, usd: 0 }) },
    main: { in: 10_000, cr: 100_000, out: 1_000, cw: 0 },
    agySource: 'measured',
    agyCalls: 2,
    agyCtxEnd: 55_000,
    account: disp.ranAs,
  };
  spend.observe('disp', { seq: 5, t: iso(T0 + 2000), kind: 'user', text: '[work request] w1 "FFU: enemy camps"', from: 'system' });
  spend.observe('disp', { seq: 6, t: iso(T0 + 12_000), kind: 'result', ok: true, text: 'dispatched', costUsd: 0, turns: 2, durationMs: 10_000, usage: dispGem });

  // Standalone system Claude call (e.g. masterRouter)
  spend.recordSystem('_standing:master-router', iso(T0 + 15_000), { 'claude-haiku-5': tok({ in: 1000, out: 100, usd: 0.02 }) }, worker2.ranAs, 'ben', 'master-router');
  spend.syncWork();

  const report = buildReport(spend, T0 + 3_600_000, {
    agySignIn: () => 'agy-ben: Gemini weekly 40% used',
    planQuota: (acct, provider) =>
      provider === 'gemini'
        ? { label: 'agy-ben', weeklyPct: 40, fiveHourPct: 15, calibration: { unitsPerWeeklyPct: 100_000, weeklyStretches: 4, fiveHourStretches: 2, weeklyMaePct: 1.2, weeklyMape: 0.08, method: 'stretches' } }
        : { label: 'vault-ben-1', weeklyPct: 25, fiveHourPct: 10, calibration: { unitsPerWeeklyPct: 5, weeklyStretches: 3, fiveHourStretches: 2, weeklyMaePct: 0.5, weeklyMape: 0.04, method: 'stretches' } },
  });

  // Gemini model is present in unified models map (not dropped despite $0)
  assert.ok(report.models[NEON], 'gemini model present in unified report.models');
  assert.equal(report.models[NEON].in, 510_000);
  assert.equal(report.models[NEON].cr, 10_100_000);
  assert.equal(report.models[NEON].out, 41_000);

  // Workers dominate Gemini role share over the short-turn dispatcher
  const wRole = report.byRole!.find((r) => r.role === 'worker')!;
  const dRole = report.byRole!.find((r) => r.role === 'dispatcher')!;
  assert.ok(gemEffectiveTokens(wRole.gemini!) > gemEffectiveTokens(dRole.gemini!) * 20, 'worker 50-call turn dwarfs 2-call dispatcher turn');
  assert.equal(wRole.gemini!.calls, 50);
  assert.equal(dRole.gemini!.calls, 2);
  assert.ok(wRole.geminiWeeklyPct! > 0, 'calibrated Gemini weekly % populated on role');
  assert.ok(wRole.claudeWeeklyPct! > 0, 'calibrated Claude weekly % populated on role');

  // Person and Project breakdowns (w1 has 50 worker calls + 2 dispatcher calls = 52)
  assert.ok(report.byPerson!.some((p) => p.person === 'lothsahn' && p.gemini?.calls === 52));
  assert.ok(report.byPerson!.some((p) => p.person === 'ben' && p.usd === 12.5));
  assert.ok(report.byProject!.some((p) => p.project === 'FFU' && p.gemini?.calls === 52));
  assert.ok(report.byProject!.some((p) => p.project === 'FF Factory' && p.usd === 12.5));

  // Standing agent recorded standalone masterRouter call
  assert.ok(report.byRole!.some((r) => r.role === 'standing' && Math.abs(r.usd - 0.02) < 1e-6));

  // Rendered text includes all unified sections and provenance labels
  const txt = renderReport(report);
  assert.match(txt, /By role across all models/);
  assert.match(txt, /By plan \/ account/);
  assert.match(txt, /By person/);
  assert.match(txt, /By project/);
  assert.match(txt, /By role \(Gemini\)/);
  assert.match(txt, /\[measured\]/);
  assert.match(txt, /\[calibrated\]/);
  assert.match(txt, /±1\.2pp/);

  // Test backfillGemini v2 multi-call counting on an older transcript (pre-w9226)
  const oldWorker = { id: 'old1', kind: 'worker', title: 'w1: old gemini', status: 'stopped', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, requestedBy: LOTH, ranAs: "Antigravity sign-in agy-ben (ben's Google account)" } as unknown as SessionInfo;
  const spend2 = new SpendStore(tmpDir('spend-bf2-'), { work: () => [w1], session: (id) => (id === 'old1' ? oldWorker : undefined), priorResults: () => 1, now: () => T0 + 3_600_000 });
  const oldEvents: TranscriptEvent[] = [
    { seq: 1, t: iso(T0), kind: 'user', text: '[about w1 "FFU: enemy camps"]', from: 'orchestrator' },
    { seq: 2, t: iso(T0 + 5_000), kind: 'assistant', text: 'Let me inspect the files.' },
    { seq: 3, t: iso(T0 + 6_000), kind: 'tool_use', toolUseId: 't1', name: 'Read', input: { file_path: 'a.rs' } },
    { seq: 4, t: iso(T0 + 7_000), kind: 'tool_result', toolUseId: 't1', text: 'contents', isError: false },
    { seq: 5, t: iso(T0 + 10_000), kind: 'assistant', text: 'Now editing.' },
    { seq: 6, t: iso(T0 + 11_000), kind: 'tool_use', toolUseId: 't2', name: 'Edit', input: { file_path: 'a.rs' } },
    { seq: 7, t: iso(T0 + 12_000), kind: 'tool_result', toolUseId: 't2', text: 'ok', isError: false },
    { seq: 8, t: iso(T0 + 15_000), kind: 'assistant', text: 'All done.' },
    { seq: 9, t: iso(T0 + 20_000), kind: 'result', ok: true, text: 'All done.', costUsd: 0, turns: 3, durationMs: 20_000, usage: { cum: { [NEON]: tok({}) }, main: { in: 0, out: 0, cr: 100_000, cw: 0 } } },
  ];
  // Seed session as pre-w9226 (gemV: undefined)
  spend2.observe('old1', oldEvents[0]);
  spend2.observe('old1', oldEvents[8]);
  const sOld = spend2.session('old1')!;
  sOld.gem = undefined;
  sOld.gemV = undefined;
  delete spend2.request('w1')!.gem;
  async function* gen() {
    for (const e of oldEvents) yield e;
  }
  const bf = await spend2.backfillGemini('old1', gen(), oldWorker);
  assert.equal(bf.turns, 1);
  const gOld = gemIn(spend2.request('w1')!.gem);
  assert.equal(gOld.total.calls, 3, 'counted 3 model calls inside the turn from transcript events');
  assert.equal(gOld.total.cr, 300_000, 'per-call context sum = 3 * 100k, not 100k');
  assert.ok((gOld.total.out ?? 0) > 0, 'output tokens estimated from assistant + tool_use chars');
  assert.equal(gOld.total.estTurns, 1, 'backfilled turn labelled estimated');
  assert.deepEqual(Object.keys(gOld.byAccount), [oldWorker.ranAs], 'resolved Antigravity sign-in label instead of sign-in not recorded');
});

test('w9226: buildReport memoizes planQuota per (provider, account) and readCalibrationTurns caches incrementally', () => {
  const T0 = Date.parse('2026-12-14T10:00:00Z');
  const iso = (ms: number) => new Date(ms).toISOString();
  const NEON = 'gemini-4-neon';
  const OPUS = 'claude-opus-5-5';
  const tok = (o: Partial<ModelTok[string]>) => ({ ...zeroTok(), ...o });
  const w1 = { id: 'w1', title: 'req 1', brief: '', priority: 'normal', keys: [], status: 'active', createdAt: iso(T0), updatedAt: iso(T0), sessionIds: ['s1', 's2'], links: {}, overlaps: [], asks: 0, log: [] } as unknown as WorkItem;
  const s1 = { id: 's1', kind: 'worker', title: 's1', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, ranAs: 'agy-ben' } as unknown as SessionInfo;
  const s2 = { id: 's2', kind: 'worker', title: 's2', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, ranAs: 'agy-ben' } as unknown as SessionInfo;
  const s3 = { id: 's3', kind: 'worker', title: 's3', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS, ranAs: 'vault-ben-1' } as unknown as SessionInfo;
  const spend = new SpendStore(tmpDir('spend-calcache-'), {
    work: () => [w1],
    session: (id) => [s1, s2, s3].find((s) => s.id === id),
    priorResults: () => 1,
    now: () => T0 + 3_600_000,
  });

  const gemTurn: TurnUsage = {
    cum: { [NEON]: tok({ in: 10_000, cr: 50_000, out: 1_000, usd: 0 }) },
    main: { in: 10_000, cr: 50_000, out: 1_000, cw: 0 },
    agySource: 'measured',
    agyCalls: 2,
    account: 'agy-ben',
  };
  spend.observe('s1', { seq: 1, t: iso(T0 + 1000), kind: 'user', text: '[about w1]', from: 'orchestrator' });
  spend.observe('s1', { seq: 2, t: iso(T0 + 2000), kind: 'result', ok: true, text: 'ok', costUsd: 0, turns: 2, durationMs: 1000, usage: gemTurn });
  spend.observe('s2', { seq: 3, t: iso(T0 + 3000), kind: 'user', text: '[about w1]', from: 'orchestrator' });
  spend.observe('s2', { seq: 4, t: iso(T0 + 4000), kind: 'result', ok: true, text: 'ok', costUsd: 0, turns: 2, durationMs: 1000, usage: gemTurn });

  // Incremental readCalibrationTurns: first read parses 2 turns
  const first = spend.readCalibrationTurns(T0);
  assert.equal(first.length, 2);
  assert.equal(first.every((t) => t.provider === 'gemini'), true);

  // Append a Claude turn; second read picks up only the new turn and returns 3 total
  spend.observe('s3', { seq: 5, t: iso(T0 + 5000), kind: 'user', text: '[about w1]', from: 'orchestrator' });
  spend.observe('s3', { seq: 6, t: iso(T0 + 6000), kind: 'result', ok: true, text: 'ok', costUsd: 2.5, turns: 1, durationMs: 1000, usage: { cum: { [OPUS]: tok({ in: 1000, out: 500, usd: 2.5 }) }, account: 'vault-ben-1' } });
  const second = spend.readCalibrationTurns(T0);
  assert.equal(second.length, 3);
  assert.equal(second.filter((t) => t.provider === 'claude').length, 1);

  // Truncating/rewriting the turn log resets the cached offset safely
  const logFile = path.join(spend.turnDir, '2026-12.jsonl');
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  fs.writeFileSync(logFile, `${lines[0]}\n`, 'utf8');
  const afterTrunc = spend.readCalibrationTurns(T0);
  assert.equal(afterTrunc.length, 1);

  // buildReport calls planQuota at most once per unique (provider, account) despite multiple sessions/requests
  const calls = new Map<string, number>();
  buildReport(spend, T0 + 3_600_000, {
    planQuota: (acct, provider) => {
      const k = `${provider}:${acct}`;
      calls.set(k, (calls.get(k) ?? 0) + 1);
      return { label: acct, weeklyPct: 10, calibration: { unitsPerWeeklyPct: 100_000, weeklyStretches: 1, fiveHourStretches: 0, method: 'stretches' } };
    },
  });
  for (const [k, n] of calls) {
    assert.equal(n, 1, `expected planQuota(${k}) called once per buildReport, got ${n}`);
  }
});

test('w10983: an account name is looked up without reading every quota sample again, and names the same account as before', () => {
  const T0 = Date.parse('2026-12-20T00:00:00Z');
  const store = new QuotaCalibrationStore(tmpDir('quota-names-'), () => T0 + 86_400_000);
  const add = (account: string, i: number, aliases?: string[]) =>
    store.recordSample({ at: new Date(T0 + i * 180_000).toISOString(), account, provider: 'claude', weeklyPct: i % 100, ...(aliases ? { aliases } : {}) });
  for (let i = 0; i < 200; i++) {
    add('vault-a-1', i, ['Label A']);
    add('vault-b-1', i, i < 100 ? ['old-b'] : ['new-b', 'shared']);
    add('Vault-C-1', i);
  }
  assert.equal(store.canonicalAccount('vault-a-1'), 'vault-a-1');
  assert.equal(store.canonicalAccount('account vault-a-1 …xxxx'), 'vault-a-1');
  assert.equal(store.canonicalAccount('LABEL A'), 'vault-a-1');
  assert.equal(store.canonicalAccount('Antigravity sign-in old-b'), 'vault-b-1', 'an alias only older samples carry');
  assert.equal(store.canonicalAccount('vault-c-1'), 'Vault-C-1');
  assert.equal(store.canonicalAccount('nobody'), undefined);

  const lower = String.prototype.toLowerCase;
  let lowered = 0;
  String.prototype.toLowerCase = function (this: string) {
    lowered++;
    return lower.call(this);
  };
  try {
    for (let i = 0; i < 1000; i++) store.canonicalAccount(`nobody ${i}`);
  } finally {
    String.prototype.toLowerCase = lower;
  }
  assert.ok(lowered <= 2000, `1000 lookups lowered ${lowered} names: they read the samples again`);

  // a sample that brings a new alias is seen at once
  add('vault-a-1', 201, ['Label A', 'fresh']);
  assert.equal(store.canonicalAccount('fresh'), 'vault-a-1');
});

test('w10983: calibrate matches each account name once and adds up each turn once per window', () => {
  const T0 = Date.parse('2026-12-20T00:00:00Z');
  const store = new QuotaCalibrationStore(tmpDir('quota-stretch-'), () => T0 + 86_400_000);
  const N = 60;
  for (let i = 0; i <= N; i++) store.recordSample({ at: new Date(T0 + i * 600_000).toISOString(), account: 'p', provider: 'claude', weeklyPct: i });
  let reads = 0;
  const turns: CalibrationTurn[] = [];
  // ten turns between two readings, one of them exactly on the later reading, half of them another account's
  for (let i = 0; i < N; i++)
    for (let j = 1; j <= 10; j++)
      turns.push({ atMs: T0 + i * 600_000 + j * 60_000, account: j % 2 ? 'other' : 'p', provider: 'claude', get units() { reads++; return 2; } });
  const asked: string[] = [];
  const cal = store.calibrate('p', 'claude', turns.reverse(), (a) => (asked.push(a), a === 'p'));
  assert.deepEqual(asked.sort(), ['other', 'p']);
  assert.equal(cal.weeklyStretches, N - 1, 'the first partial stretch is dropped');
  assert.equal(cal.unitsPerWeeklyPct, 10, 'five turns of 2 per 1%');
  assert.equal(cal.weeklyMaePct, 0);
  assert.ok(reads <= turns.length * 2, `${reads} reads of ${turns.length} turns: a stretch reads the whole log`);
});

test('w9226: fitStretches accumulates spend across flat integer-percentage polls and drops partial 1% startup stub', () => {
  const T0 = Date.parse('2026-12-15T00:00:00Z');
  const m = (mins: number) => T0 + mins * 60_000;
  const reset = new Date(T0 + 5 * 86_400_000).toISOString();
  // Simulate 15-minute polls where weeklyPct ticks by 1% every 60 min (~$40/1%), except the initial poll at t=0
  // started partway into 45% (only $5 before crossing to 46% at t=15).
  const samples = [
    { atMs: m(0), pct: 45, resetsAt: reset },
    { atMs: m(15), pct: 46, resetsAt: reset }, // partial startup stub ($5)
    { atMs: m(30), pct: 46, resetsAt: reset }, // flat ($10)
    { atMs: m(45), pct: 46, resetsAt: reset }, // flat ($10)
    { atMs: m(60), pct: 46, resetsAt: reset }, // flat ($10)
    { atMs: m(75), pct: 47, resetsAt: reset }, // +1% ($10 -> $40 total since m(15))
    { atMs: m(90), pct: 47, resetsAt: reset }, // flat ($10)
    { atMs: m(105), pct: 47, resetsAt: reset }, // flat ($10)
    { atMs: m(120), pct: 47, resetsAt: reset }, // flat ($10)
    { atMs: m(135), pct: 48, resetsAt: reset }, // +1% ($10 -> $40 total since m(75))
    { atMs: m(150), pct: 48, resetsAt: reset }, // flat ($10)
    { atMs: m(165), pct: 48, resetsAt: reset }, // flat ($10)
    { atMs: m(180), pct: 48, resetsAt: reset }, // flat ($10)
    { atMs: m(195), pct: 49, resetsAt: reset }, // +1% ($10 -> $40 total since m(135))
  ];
  const turns = [
    { atMs: m(10), units: 5 },
    ...Array.from({ length: 12 }, (_, i) => ({ atMs: m(25 + i * 15), units: 10 })),
  ];
  const unitsBetween = (a: number, b: number) => turns.filter((t) => t.atMs > a && t.atMs <= b).reduce((s, t) => s + t.units, 0);
  const fit = fitStretches(samples, unitsBetween);
  assert.equal(fit.stretches, 3, 'uses the 3 clean edge-to-edge stretches (dropping the partial startup stub)');
  assert.equal(fit.unitsPerPct, 40, 'accumulates all $40 across the 4 polls per 1%, not $10');
  assert.equal(fit.maePct, 0);
  assert.equal(fit.mape, 0);
});

test('w9226: canonicalAccount resolves rotated agy fingerprints across restarts and buildReport merges plans cleanly', () => {
  const dir = tmpDir('quota-alias-');
  const T0 = Date.parse('2026-12-15T00:00:00Z');
  const iso = (ms: number) => new Date(ms).toISOString();
  const reset = iso(T0 + 5 * 86_400_000);
  const store = new QuotaCalibrationStore(dir, () => T0 + 3_600_000);
  store.recordSample({ at: iso(T0), account: 'agy-ben', aliases: ['agy:oldfp1', 'account agy:oldfp1'], provider: 'gemini', weeklyPct: 10, weeklyResetsAt: reset });
  store.recordSample({ at: iso(T0 + 3_600_000), account: 'agy-ben', aliases: ['agy:newfp2', 'account agy:newfp2'], provider: 'gemini', weeklyPct: 20, weeklyResetsAt: reset });
  store.flush();

  // Reload from disk (simulates portal restart where AgyAccounts.prints was cleared)
  const reloaded = new QuotaCalibrationStore(dir, () => T0 + 3_600_000);
  assert.equal(reloaded.canonicalAccount('account agy:oldfp1'), 'agy-ben');
  assert.equal(reloaded.canonicalAccount('agy:oldfp1'), 'agy-ben');
  assert.equal(reloaded.canonicalAccount('account agy:newfp2'), 'agy-ben');
  assert.equal(reloaded.canonicalAccount('account agy:unknownfp'), undefined);

  // Calibrating under the canonical key matches turns from BOTH old and new fingerprints
  const turns: CalibrationTurn[] = [
    { atMs: T0 + 1_200_000, account: 'account agy:oldfp1', provider: 'gemini', units: 2_000_000 },
    { atMs: T0 + 2_400_000, account: 'Antigravity sign-in agy-ben', provider: 'gemini', units: 18_000_000 },
  ];
  const cal = reloaded.calibrate('agy-ben', 'gemini', turns, (ta) => ta.includes('agy-ben') || reloaded.canonicalAccount(ta) === 'agy-ben');
  assert.equal(cal.unitsPerWeeklyPct, 2_000_000, '20M total / 10% = 2M per 1%');

  // buildReport merges rotated agy fingerprints into one agy-ben row and merges Claude ranAs variants into one plan row
  const NEON = 'gemini-4-neon';
  const OPUS = 'claude-opus-5-5';
  const tok = (o: Partial<ModelTok[string]>) => ({ ...zeroTok(), ...o });
  const w1 = { id: 'w1', title: 'req 1', brief: '', priority: 'normal', keys: [], status: 'active', createdAt: iso(T0), updatedAt: iso(T0), sessionIds: ['s1', 's2', 's3', 's4'], links: {}, overlaps: [], asks: 0, log: [] } as unknown as WorkItem;
  const s1 = { id: 's1', kind: 'worker', title: 's1', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, ranAs: 'account agy:oldfp1' } as unknown as SessionInfo;
  const s2 = { id: 's2', kind: 'worker', title: 's2', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, ranAs: 'Antigravity sign-in agy-ben' } as unknown as SessionInfo;
  const s3 = { id: 's3', kind: 'worker', title: 's3', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS, ranAs: "vault token vault-loth-1 …EAAA (lothsahn's pool)" } as unknown as SessionInfo;
  const s4 = { id: 's4', kind: 'orchestrator', orchestratorRole: 'dispatcher', title: 'Dispatcher', status: 'idle', permissionMode: 'default', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS, ranAs: "vault token vault-loth-1 …EAAA (the dispatcher's pin)" } as unknown as SessionInfo;
  const spend = new SpendStore(tmpDir('spend-merge-'), { work: () => [w1], session: (id) => [s1, s2, s3, s4].find((s) => s.id === id), priorResults: () => 1, now: () => T0 + 3_600_000 });
  const gTurn = (acct: string): TurnUsage => ({ cum: { [NEON]: tok({ in: 100_000, cr: 1_000_000, out: 10_000, usd: 0 }) }, main: { in: 100_000, cr: 1_000_000, out: 10_000, cw: 0 }, agySource: 'measured', agyCalls: 2, account: acct });
  spend.observe('s1', { seq: 1, t: iso(T0 + 1000), kind: 'result', ok: true, text: 'ok', costUsd: 0, turns: 2, durationMs: 1000, usage: gTurn('account agy:oldfp1') });
  spend.observe('s2', { seq: 2, t: iso(T0 + 2000), kind: 'result', ok: true, text: 'ok', costUsd: 0, turns: 2, durationMs: 1000, usage: gTurn('Antigravity sign-in agy-ben') });
  spend.observe('s3', { seq: 3, t: iso(T0 + 3000), kind: 'result', ok: true, text: 'ok', costUsd: 100, turns: 1, durationMs: 1000, usage: { cum: { [OPUS]: tok({ usd: 100 }) }, account: s3.ranAs } });
  spend.observe('s4', { seq: 4, t: iso(T0 + 4000), kind: 'result', ok: true, text: 'ok', costUsd: 20, turns: 1, durationMs: 1000, usage: { cum: { [OPUS]: tok({ usd: 20 }) }, account: s4.ranAs } });

  const rep = buildReport(spend, T0 + 3_600_000, {
    planQuota: (acct, provider) =>
      provider === 'gemini'
        ? { label: 'agy-ben', weeklyPct: 20, calibration: { unitsPerWeeklyPct: 2_000_000, weeklyStretches: 2, fiveHourStretches: 0, method: 'stretches' } }
        : { label: 'vault-loth-1 …EAAA', weeklyPct: 30, calibration: { unitsPerWeeklyPct: 40, weeklyStretches: 2, fiveHourStretches: 0, method: 'stretches' } },
  });
  // w9697: renaming agy-ben -> vault-ben-4 merges prior samples & aliases so spend/usage history stays joined.
  reloaded.recordSample({ at: iso(T0 + 7_200_000), account: 'vault-ben-4', aliases: ['agy:newfp2', 'account agy:newfp2'], provider: 'gemini', weeklyPct: 25, weeklyResetsAt: reset });
  reloaded.flush();
  const afterRename = new QuotaCalibrationStore(dir, () => T0 + 7_200_000);
  assert.equal(afterRename.canonicalAccount('agy-ben'), 'vault-ben-4');
  assert.equal(afterRename.canonicalAccount('Antigravity sign-in agy-ben'), 'vault-ben-4');
  assert.equal(afterRename.canonicalAccount('account agy:oldfp1'), 'vault-ben-4');
  assert.equal(afterRename.canonicalAccount('account agy:newfp2'), 'vault-ben-4');
  assert.equal(afterRename.samplesFor('vault-ben-4').length, 3);
  assert.equal(rep.gemini!.bySignIn.length, 1, 'merged rotated agy fingerprints into one agy-ben row');
  assert.equal(rep.gemini!.bySignIn[0].turns, 2);
  const claudePlans = rep.plans!.filter((p) => p.provider === 'claude');
  assert.equal(claudePlans.length, 1, 'merged Claude ranAs variants into one plan row');
  assert.equal(claudePlans[0].usd, 120);
  assert.equal(claudePlans[0].windowWeeklyPct, 3);
});

test('w9226: backfillGemini v3 cleans up leftover v1 sign-in-not-recorded entries on long-lived sessions with live gemFrom', async () => {
  const T0 = Date.parse('2026-12-14T10:00:00Z');
  const iso = (ms: number) => new Date(ms).toISOString();
  const NEON = 'gemini-4-neon';
  const tok = (o: Partial<ModelTok[string]>) => ({ ...zeroTok(), ...o });
  const disp = { id: 'disp', kind: 'orchestrator', orchestratorRole: 'dispatcher', title: 'Dispatcher', status: 'idle', permissionMode: 'default', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON } as unknown as SessionInfo;
  const spend = new SpendStore(tmpDir('spend-bf3-'), {
    work: () => [],
    session: (id) => (id === 'disp' ? disp : undefined),
    priorResults: () => 1,
    defaultAgySignIn: () => 'Antigravity sign-in agy-ben',
    now: () => T0 + 3_600_000,
  });

  // Simulate a long-lived dispatcher that had a v1 backfilled turn ("agy (sign-in not recorded)") AND a live turn at seq=5
  const events: TranscriptEvent[] = [
    { seq: 1, t: iso(T0 + 1000), kind: 'user', text: 'dispatch check', from: 'system' },
    { seq: 2, t: iso(T0 + 2000), kind: 'assistant', text: 'No work queued.' },
    { seq: 3, t: iso(T0 + 3000), kind: 'result', ok: true, text: 'ok', costUsd: 0, turns: 1, durationMs: 2000, usage: { cum: { [NEON]: tok({}) }, main: { in: 0, out: 0, cr: 50_000, cw: 0 } } },
    { seq: 4, t: iso(T0 + 10_000), kind: 'user', text: 'dispatch check 2', from: 'system' },
    { seq: 5, t: iso(T0 + 12_000), kind: 'result', ok: true, text: 'ok', costUsd: 0, turns: 2, durationMs: 2000, usage: { cum: { [NEON]: tok({ in: 5000, cr: 60_000, out: 500, usd: 0 }) }, main: { in: 5000, cr: 60_000, out: 500, cw: 0 }, agySource: 'measured', agyCalls: 2, agyCtxEnd: 65_000, account: 'Antigravity sign-in agy-ben' } },
  ];
  // Seed live turn seq=5 (sets gemFrom=5) and inject leftover v1 entry under "agy (sign-in not recorded)"
  spend.observe('disp', events[3]);
  spend.observe('disp', events[4]);
  const s = spend.session('disp')!;
  s.gemV = 2;
  s.gemFrom = 5;
  s.gem!['2026-12-14']['agy (sign-in not recorded)'] = { turns: 1, ms: 2000, ctx: 50_000 };

  async function* gen() {
    for (const e of events) yield e;
  }
  const res = await spend.backfillGemini('disp', gen(), disp);
  assert.equal(res.turns, 2, 'rebuilt both historical and live turns cleanly');
  const g = gemIn(s.gem);
  assert.equal(g.total.turns, 2, 'no double counting');
  assert.equal(g.total.calls, 3, '1 historical call + 2 measured live calls');
  assert.deepEqual(Object.keys(g.byAccount), ['Antigravity sign-in agy-ben'], 'sign-in-not-recorded entry removed');
});

test('w9226: fitStretches coalesces contiguous 1%-tick stretches so single-turn boundary jitter does not inflate MAPE', () => {
  const T0 = Date.parse('2026-12-15T10:00:00Z');
  const reset = '2026-12-20T00:00:00Z';
  // True rate is $6/1%, but alternating long turns finish across 1% boundaries ($1 then $11, $2 then $10, ...)
  const samples = Array.from({ length: 13 }, (_, i) => ({ atMs: T0 + i * 10 * 60_000, pct: 10 + i, resetsAt: reset }));
  const turnSpends = [1, 11, 2, 10, 1.5, 10.5, 2, 10, 1, 11, 2, 10]; // average exactly $6/1%
  const turns = turnSpends.map((u, i) => ({ atMs: T0 + (i + 0.5) * 10 * 60_000, u }));
  const unitsBetween = (a: number, b: number) => turns.filter((t) => t.atMs > a && t.atMs <= b).reduce((s, t) => s + t.u, 0);

  const fit = fitStretches(samples, unitsBetween);
  assert.equal(fit.stretches, 11, '11 edge-to-edge stretches (startup 1% stub dropped)');
  assert.ok(Math.abs(fit.unitsPerPct! - 6.45) < 0.6, `fitted rate stays accurate (${fit.unitsPerPct})`);
  assert.ok((fit.mape ?? 1) < 0.35, `coalesced MAPE stays well below raw 1%-tick jitter (got ${fit.mape})`);
});

test('w9226: accounts filter agy and merge pool variants; 5h omitted on 7d; stale quota, reset note, multi-plan role, and estimated gemLine', () => {
  const T0 = Date.parse('2026-12-16T10:00:00Z');
  const iso = (ms: number) => new Date(ms).toISOString();
  const OPUS = 'claude-opus-5-5';
  const NEON = 'gemini-4-neon';
  const tok = (o: Partial<ModelTok[string]>) => ({ ...zeroTok(), ...o });

  assert.equal(canonicalClaudeAccountLabel("vault token vault-ben-2 …1234 (ben's pool, for lothsahn's work by their pool setting, docs/vault.md)"), 'vault-ben-2 …1234');
  assert.equal(canonicalClaudeAccountLabel("vault token vault-ben-2 …1234 (ben's pool, docs/vault.md)"), 'vault-ben-2 …1234');
  assert.equal(gemLine({ turns: 10, ms: 600_000, ctx: 50_000, calls: 20, in: 0, cr: 1_000_000, out: 5000, estTurns: 10 }), '10 agy turn(s) (20 calls), 10 min, cache read 1.0M, out 5.0k [estimated]');

  const s1 = { id: 's1', kind: 'worker', title: 'w1: a', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS, ranAs: "vault token vault-ben-2 …1234 (ben's pool, docs/vault.md)" } as unknown as SessionInfo;
  const s2 = { id: 's2', kind: 'worker', title: 'w1: b', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS, ranAs: "vault token vault-ben-2 …1234 (ben's pool, for lothsahn's work by their pool setting, docs/vault.md)" } as unknown as SessionInfo;
  const s3 = { id: 's3', kind: 'worker', title: 'w1: c', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS, ranAs: "vault token vault-lothsahn-1 …EAAA (lothsahn's pool, docs/vault.md)" } as unknown as SessionInfo;
  const s4 = { id: 's4', kind: 'worker', title: 'w1: d', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: OPUS, ranAs: "vault token vault-ben-3 …CAAA (ben's pool, docs/vault.md)" } as unknown as SessionInfo;
  const s5 = { id: 's5', kind: 'worker', title: 'w1: g', status: 'idle', permissionMode: 'bypassPermissions', createdAt: iso(T0), lastActivityAt: iso(T0), turns: 0, costUsd: 0, pendingPermissions: [], model: NEON, ranAs: 'account agy:deadbeef1234' } as unknown as SessionInfo;

  const spend = new SpendStore(tmpDir('spend-polish-'), {
    work: () => [],
    session: (id) => [s1, s2, s3, s4, s5].find((s) => s.id === id),
    priorResults: () => 1,
    now: () => T0 + 3_600_000,
  });
  spend.observe('s1', { seq: 1, t: iso(T0 + 1000), kind: 'result', ok: true, text: 'ok', costUsd: 600, turns: 1, durationMs: 1000, usage: { cum: { [OPUS]: tok({ usd: 600 }) }, account: s1.ranAs } });
  spend.observe('s2', { seq: 1, t: iso(T0 + 2000), kind: 'result', ok: true, text: 'ok', costUsd: 400, turns: 1, durationMs: 1000, usage: { cum: { [OPUS]: tok({ usd: 400 }) }, account: s2.ranAs } });
  spend.observe('s3', { seq: 1, t: iso(T0 + 3000), kind: 'result', ok: true, text: 'ok', costUsd: 1500, turns: 1, durationMs: 1000, usage: { cum: { [OPUS]: tok({ usd: 1500 }) }, account: s3.ranAs } });
  spend.observe('s4', { seq: 1, t: iso(T0 + 4000), kind: 'result', ok: true, text: 'ok', costUsd: 500, turns: 1, durationMs: 1000, usage: { cum: { [OPUS]: tok({ usd: 500 }) }, account: s4.ranAs } });
  spend.observe('s5', { seq: 1, t: iso(T0 + 5000), kind: 'result', ok: true, text: 'ok', costUsd: 0, turns: 1, durationMs: 1000, usage: { cum: { [NEON]: tok({ in: 1000, cr: 100_000, out: 500, usd: 0 }) }, main: { in: 1000, cr: 100_000, out: 500, cw: 0 }, agySource: 'measured', agyCalls: 2, agyCtxEnd: 50_000, account: s5.ranAs } });

  const planQuota = (acct: string, provider: 'claude' | 'gemini') => {
    if (provider === 'gemini') {
      return { label: 'agy-ben', weeklyPct: 20, fiveHourPct: 5, weeklyResetsAt: '2026-12-20T00:00:00Z', calibration: { unitsPerWeeklyPct: 100_000, unitsPerFiveHourPct: 10_000, weeklyStretches: 4, fiveHourStretches: 4, method: 'stretches' as const } };
    }
    if (acct.includes('vault-lothsahn-1')) {
      return { label: 'vault-lothsahn-1 …EAAA', weeklyPct: 47, weeklyResetsAt: '2026-12-19T00:00:00Z', calibration: { unitsPerWeeklyPct: 15, weeklyStretches: 5, fiveHourStretches: 0, method: 'stretches' as const } };
    }
    if (acct.includes('vault-ben-2')) {
      // Simulate disabled token not in usage.effectiveEntries() -> returns raw account, canonicalClaudeAccountLabel merges variants
      return { label: acct, calibration: { unitsPerWeeklyPct: 10, weeklyStretches: 5, fiveHourStretches: 0, method: 'stretches' as const } };
    }
    if (acct.includes('vault-ben-3')) {
      return { label: 'vault-ben-3 …CAAA', quotaStale: true, quotaAsOf: '2026-12-12T21:11:09Z', calibration: { weeklyStretches: 0, fiveHourStretches: 0, method: 'none' as const } };
    }
    return undefined;
  };

  const rep7 = buildReport(spend, T0 + 3_600_000, { days: 7, planQuota });
  assert.ok(!rep7.accounts.some((a) => a.account.includes('agy:')), 'agy fingerprint excluded from Claude accounts');
  assert.equal(rep7.accounts.filter((a) => a.account.includes('vault-ben-2')).length, 1, 'vault-ben-2 pool variants merged in accounts');
  assert.equal(rep7.accounts.find((a) => a.account === 'vault-ben-2 …1234')?.usd, 1000);
  const agyPlan7 = rep7.plans!.find((p) => p.provider === 'gemini')!;
  assert.equal(agyPlan7.windowFiveHourPct, undefined, '5h window % omitted on 7-day report');

  const rep1 = buildReport(spend, T0 + 3_600_000, { days: 1, planQuota });
  const agyPlan1 = rep1.plans!.find((p) => p.provider === 'gemini')!;
  assert.ok(agyPlan1.windowFiveHourPct !== undefined, '5h window % included on 1-day report');

  const txt7 = renderReport(rep7);
  assert.match(txt7, /weekly plans \(.*of 1 plan, across 2 calibrated plans\)/, 'multi-plan Claude role clarifies plan-weeks');
  assert.match(txt7, /spans weekly reset/, '7d window notes when weekly reset fell inside the window');
  assert.match(txt7, /resets 2026-12-19 00:00Z/, 'live weekly quota shows reset timestamp');
  assert.match(txt7, /vault-ben-3 …CAAA \(claude\): \$500.*live: stale \(poll failing since 2026-12-12\)/, 'stale quota shown as stale rather than 0% measured');
});

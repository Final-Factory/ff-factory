import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zeroTok, type ModelTok, type TurnUsage } from '../shared/spend.ts';
import { SpendStore, buildReport, gemIn, isGeminiTurn, renderReport, renderRequest, renderSession, type SpendContext } from './spend.ts';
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

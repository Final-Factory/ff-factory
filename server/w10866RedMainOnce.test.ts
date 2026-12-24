// w10866: the red-main fixes are worked out once for a whole pass over the waiting requests, with the same answers.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setup } from './orchestratorsTestKit.ts';
import type { Orchestrators } from './orchestrators.ts';
import type { CiHold, WorkBlocker, WorkItem } from '../shared/types.ts';

const repo = 'Final-Factory/ffu';
const ci = (n: number, headRef?: string): WorkBlocker => {
  const head = String(n).padStart(40, '0');
  return { kind: 'ci', ref: `${repo}#${n}`, head, at: '2026-12-24T04:00:00Z', by: `s${n}`, what: 'CI', ...(headRef ? { mergeOnGreen: { head, headRef, report: 'fixed', session: `s${n}` } } : {}) };
};
const work = (id: string, o: Partial<WorkItem>): WorkItem => ({
  id,
  title: `feature ${id}`,
  brief: id,
  priority: 'normal',
  keys: [],
  requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' },
  requesters: [{ userId: 'lothsahn', displayName: 'lothsahn' }],
  humanAsked: false,
  status: 'blocked',
  createdAt: '2026-12-24T03:00:00Z',
  updatedAt: '2026-12-24T04:00:00Z',
  sessionIds: [],
  overlaps: [],
  asks: 0,
  log: [],
  repo,
  ...o,
});

/** Every way a request counts as a trunk fix, beside plain ones; returns how often the fixes were worked out. */
function ledger(t: TestContext) {
  const { store, o: orch } = setup(t);
  const items = [
    work('w101', { title: 'FFU main red: get the batch green', priority: 'frantic', blocked: { kind: 'request', ref: 'w102', at: '2026-12-24T04:00:00Z', by: 'o1', what: 'fix' } }),
    work('w102', { title: 'fix the hot reload', blocked: ci(3102) }),
    work('w103', { title: 'fix a test', blocked: ci(3103, `revert-3000-${'a'.repeat(8)}`) }),
    work('w104', { blocked: ci(3104) }),
    work('w105', { title: 'mend no_battle_zones', blocked: ci(3105) }),
    ...[106, 107, 108, 109].map((n) => work(`w${n}`, { priority: n % 2 ? 'high' : 'low', blocked: ci(3000 + n), alsoBlocked: [ci(3100 + n)] })),
  ];
  for (const w of items) store.putWork(w);
  orch.pendingReverts = () => [3104];
  const hold: CiHold = {
    id: 'ffu-trunk-9',
    repo,
    prs: [],
    by: 'FF Factory',
    why: 'main has a broken test',
    at: '2026-12-24T03:50:00Z',
    kind: 'trunk-red',
    trunk: { kind: 'test', test: 'ffu-ui/no_battle_zones::x', key: 'test:x', file: 'crates/ffu-ui/src/x.rs', since: '2026-12-24T03:50:00Z', latestFailAt: '2026-12-24T03:50:00Z', error: 'fail', bases: ['1111111111'], runs: [1], branches: ['b1'], fixRequest: 'w999' },
  };
  orch.putRepoCiHold(hold);
  const inner = orch as unknown as { openRedMainFixes: (r: string) => unknown };
  const real = inner.openRedMainFixes.bind(orch);
  const count = { fixes: 0 };
  inner.openRedMainFixes = (r) => (count.fixes++, real(r));
  return { store, orch, hold, count };
}

const askedAlone = (orch: Orchestrators, get: (id: string) => WorkItem, x: { request: string; pr: number }) => {
  const w = get(x.request);
  const g = [w.blocked!, ...(w.alsoBlocked ?? [])].find((y) => y.ref === `${repo}#${x.pr}`);
  return orch.isTrunkFixWork(w, repo, x.pr, g?.mergeOnGreen?.headRef);
};

test('w10866: ciQueueWaits works the red-main fixes out once, and says of each wait what asking for it alone says', (t) => {
  const { store, orch, count } = ledger(t);
  const waits = orch.ciQueueWaits(repo);
  assert.equal(count.fixes, 1);
  assert.equal(waits.length, 12);
  assert.deepEqual(waits.filter((x) => x.trunkFix).map((x) => x.request).sort(), ['w102', 'w103', 'w104', 'w105']);
  for (const x of waits) assert.equal(!!x.trunkFix, askedAlone(orch, (id) => store.work.get(id)!, x), `${x.request} #${x.pr}`);
});

test('w10866: no answer is kept from one call to the next', (t) => {
  const { store, orch } = ledger(t);
  const fix = () => orch.ciQueueWaits(repo).find((x) => x.request === 'w102')?.trunkFix;
  assert.equal(fix(), true);
  store.putWork({ ...store.work.get('w101')!, status: 'done', blocked: undefined });
  assert.equal(fix(), undefined);
});

test('w10866: a trunk-red hold sets aside the same requests, the fixes worked out again only after each one held', (t) => {
  const { orch, hold, count } = ledger(t);
  assert.deepEqual(orch.applyCiHold(hold).held, ['w106', 'w107', 'w108', 'w109']);
  // trunkFixPrs once, the first requests together, then once after each held one but the last.
  assert.equal(count.fixes, 5);
});

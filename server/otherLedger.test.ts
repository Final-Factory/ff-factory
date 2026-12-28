import { test } from 'node:test';
import assert from 'node:assert/strict';
import { otherLedgers, ownLedgerIds, withOtherLedgers, type LedgerFacts } from './otherLedger.ts';
import { mergeOwnerCheck, type MergeOwner } from './mergeOwner.ts';
import { usedTwice } from './requestNumbers.ts';
import { ownPrMerge, ownsPr, partOfPr, type PrHealth } from '../shared/blockers.ts';
import type { WorkItem } from '../shared/types.ts';

/** w11746: a pull request that names a number both ledgers used (w11540) is acted on in its own ledger alone. */

const APP = 'Final-Factory/ff-factory';
const GAME = 'Final-Factory/FinalFactory';
const FF = { from: 100_000, to: 199_999, both: { above: 11_499, upTo: 11_548 } };
const cell: LedgerFacts = {
  cfg: { cellMode: { project: 'final-factory' } } as unknown as LedgerFacts['cfg'],
  store: { numberRule: { own: FF } as never, usedTwice: (id) => usedTwice(id, FF.both, true) },
};
const hub: LedgerFacts = {
  cfg: { hub: { finalFactoryCell: true } } as unknown as LedgerFacts['cfg'],
  store: { numberRule: { taken: () => [FF] } as never, usedTwice: (id) => usedTwice(id, FF.both, false) },
};
const item = (id: string, o: Partial<WorkItem> = {}) => ({ id, title: id, status: 'active', prs: [], ...o }) as unknown as WorkItem;
const open = (o: Partial<PrHealth>): PrHealth => ({ state: 'open', head: 'a'.repeat(40), ...o }) as PrHealth;

test("w11746: a number both used is the other ledger's by the pull request's repo; any other number is not", () => {
  assert.deepEqual([otherLedgers(cell, APP, 'w11540'), otherLedgers(cell, GAME, 'w11540')], [true, false]);
  assert.deepEqual([otherLedgers(hub, APP, 'w11540'), otherLedgers(hub, GAME, 'w11540')], [false, true]);
  assert.deepEqual([otherLedgers(cell, APP, 'w11499'), otherLedgers(hub, GAME, 'w11600')], [false, false]);
  assert.equal(otherLedgers({ cfg: {}, store: {} as never }, APP, 'w11540'), false, 'one portal, one ledger');
  assert.deepEqual(ownLedgerIds(cell, APP, ['w11540', 'w100001']), ['w100001']);
});

test("w11746: a project's portal that has not heard its numbers guesses none", () => {
  const early: LedgerFacts = { cfg: cell.cfg, store: {} as never };
  assert.equal(otherLedgers(early, APP, 'w11540'), 'unknown');
  assert.deepEqual(ownLedgerIds(early, APP, ['w11540']), []);
  assert.deepEqual(withOtherLedgers(early, `${APP}#1`, open({ requests: ['w11540'] })).others, ['w11540']);
});

test("w11746: the request with the other ledger's number does not own the pull request, by its lines or its branch", () => {
  const ref = `${APP}#2912`;
  const w = item('w11540');
  for (const h of [open({ requests: ['w11540'] }), open({ headRef: 'w11540-cell-memory' }), open({ partOf: ['w11540'] })]) {
    const theirs = withOtherLedgers(cell, ref, h);
    const ours = withOtherLedgers(hub, ref, h);
    assert.deepEqual([theirs.others, ours.others], [['w11540'], undefined]);
    assert.equal(ownsPr(w, ref, theirs), false, JSON.stringify(h));
    assert.equal(ownPrMerge(w, ref, theirs), false, JSON.stringify(h));
    assert.equal(partOfPr(w, ref, theirs), false, JSON.stringify(h));
    assert.equal(ownsPr(w, ref, ours) || partOfPr(w, ref, ours) || ownPrMerge(w, ref, ours), true, JSON.stringify(h));
  }
  // A link in the ledger (its own worker opened it) still counts.
  const linked = item('w11540', { prs: [{ repo: APP, number: 2912, state: 'open', via: 'worker' }] as never });
  assert.equal(ownsPr(linked, ref, withOtherLedgers(cell, ref, open({ headRef: 'w11540-cell-memory' }))), true);
});

test("w11746: merge on green does not merge the other ledger's pull request by its branch's number", () => {
  const owner: MergeOwner = { request: 'w11540', sandboxBranches: [], gameRepo: GAME };
  const ref = `${APP}#2912`;
  const h = open({ headRef: 'w11540-cell-memory', headRepo: APP });
  const refused = mergeOwnerCheck(ref, withOtherLedgers(cell, ref, h), owner);
  assert.equal(refused.ok, false);
  assert.match(JSON.stringify(refused), /another ledger used the number w11540 too/);
  assert.equal(mergeOwnerCheck(ref, withOtherLedgers(hub, ref, h), owner).ok, true);
});

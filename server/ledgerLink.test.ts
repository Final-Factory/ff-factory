import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ledgerShows, linkedExtra, linkedRequestOf, workRowId, type LedgerView } from '../shared/ledgerLink.ts';

// w7954: a request opened from a link is shown for this visit even when the ledger's filters hide it.
const states: Record<string, string> = { w1: 'working', w2: 'queued', w3: 'stalled', w4: 'working' };
const view = (over: Partial<LedgerView> = {}): LedgerView => ({ picked: new Set(), stateOf: (id) => states[id], showStalled: false, showClosed: false, ...over });
const groups = { open: [{ id: 'w1' }, { id: 'w2' }], stalled: [{ id: 'w3' }], closed: [{ id: 'w4' }, { id: 'w5' }] };

test('with no states picked, open requests show and the folded stalled and closed lists hide theirs', () => {
  assert.equal(ledgerShows('w1', 'open', view()), true);
  assert.equal(ledgerShows('w3', 'stalled', view()), false);
  assert.equal(ledgerShows('w3', 'stalled', view({ showStalled: true })), true);
  assert.equal(ledgerShows('w5', 'closed', view()), false);
  assert.equal(ledgerShows('w5', 'closed', view({ showClosed: true })), true);
});

test('with states picked, only open and stalled requests in one of them show, never a closed one', () => {
  const v = view({ picked: new Set(['working', 'stalled']) });
  assert.equal(ledgerShows('w1', 'open', v), true);
  assert.equal(ledgerShows('w2', 'open', v), false);
  assert.equal(ledgerShows('w3', 'stalled', v), true);
  // A closed request whose last live state was "working" is still not in the picked list.
  assert.equal(ledgerShows('w4', 'closed', view({ picked: new Set(['working']), showClosed: true })), false);
});

test('a linked request the filters hide is the extra row; one the list draws, or none, is not', () => {
  // Hidden by a picked state.
  assert.deepEqual(linkedExtra('w2', groups, view({ picked: new Set(['working']) })), { id: 'w2' });
  // Closed, with the closed list folded (done, merged, rejected, cancelled all sit there).
  assert.deepEqual(linkedExtra('w5', groups, view()), { id: 'w5' });
  // Stalled, folded.
  assert.deepEqual(linkedExtra('w3', groups, view()), { id: 'w3' });
  // Shown already: revealed in its own place, not twice.
  assert.equal(linkedExtra('w1', groups, view()), undefined);
  assert.equal(linkedExtra('w5', groups, view({ showClosed: true })), undefined);
  // No link, or an id the ledger does not have.
  assert.equal(linkedExtra(undefined, groups, view()), undefined);
  assert.equal(linkedExtra('w99', groups, view()), undefined);
});

test('the scroll target is the row the link names, and only a dispatcher request hash names one', () => {
  assert.equal(workRowId('w7814'), 'work-w7814');
  assert.equal(linkedRequestOf('#/dispatcher/w7814'), 'w7814');
  assert.equal(linkedRequestOf('#/dispatcher'), undefined);
  assert.equal(linkedRequestOf('#/dispatcher/intake'), undefined);
  assert.equal(linkedRequestOf('#/dispatcher/r12'), undefined);
});

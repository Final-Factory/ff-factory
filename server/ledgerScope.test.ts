// w8997 (shared/ledgerScope.ts): the All projects view's Dispatcher and Workers are the hub's own views on routes of their
// own, scoped to the portal's ledger; the same views on the Final Factory tab list the project's ledger only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inLedger, isPortalHash, portalHash, portalViewOf, scopeCards, scopeWork } from '../shared/ledgerScope.ts';

const parts = (hash: string) => hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);

test('the All projects routes: #/portal, #/portal/dispatcher[/<tab>], #/portal/workers, #/portal/overview, #/portal/waiting, and back to the same hash', () => {
  assert.deepEqual(portalViewOf(parts('#/portal')), { view: 'chat' });
  assert.deepEqual(portalViewOf(parts('#/portal/chat')), { view: 'chat' });
  assert.deepEqual(portalViewOf(parts('#/portal/dispatcher')), { view: 'dispatcher', tab: undefined });
  assert.deepEqual(portalViewOf(parts('#/portal/dispatcher/w8997')), { view: 'dispatcher', tab: 'w8997' });
  assert.deepEqual(portalViewOf(parts('#/portal/dispatcher/conversation')), { view: 'dispatcher', tab: 'conversation' });
  assert.deepEqual(portalViewOf(parts('#/portal/workers')), { view: 'workers' });
  assert.deepEqual(portalViewOf(parts('#/portal/computers')), { view: 'computers' });
  assert.deepEqual(portalViewOf(parts('#/portal/overview')), { view: 'overview' });
  assert.deepEqual(portalViewOf(parts('#/portal/waiting')), { view: 'waiting' });
  // Unknown `#/portal/<other>`: the master orchestrator home, not a project page.
  assert.deepEqual(portalViewOf(parts('#/portal/later')), { view: 'chat' });
  for (const h of ['#/portal', '#/portal/dispatcher', '#/portal/dispatcher/w12', '#/portal/workers', '#/portal/computers', '#/portal/overview', '#/portal/waiting']) {
    assert.equal(portalHash(portalViewOf(parts(h))!), h);
  }
});

test("a project page's own routes are no All projects view", () => {
  for (const h of ['', '#/', '#/dispatcher', '#/dispatcher/w12', '#/overview', '#/machine/portal', '#/session/portal', '#/search/portal']) {
    assert.equal(portalViewOf(parts(h)), undefined, h);
    assert.equal(isPortalHash(h), false, h);
  }
  assert.equal(isPortalHash('#/portal/workers'), true);
  assert.equal(isPortalHash('#portal/dispatcher/w1'), true);
});

const work = [
  { id: 'w1', title: 'Final Factory: a splitter fix' },
  { id: 'w2', title: 'FF Factory: the All projects views', ledger: 'portal' as const },
  { id: 'w3', title: 'Final Factory: a save bug' },
  { id: 'w4', title: 'FF Factory: the tab bar', ledger: 'portal' as const },
];

test("each scope lists only its own ledger's requests, in the order given", () => {
  assert.deepEqual(scopeWork(work, 'portal').map((w) => w.id), ['w2', 'w4']);
  assert.deepEqual(scopeWork(work, 'project').map((w) => w.id), ['w1', 'w3']);
  assert.deepEqual(scopeWork(undefined, 'portal'), []);
  assert.equal(inLedger(work[1]!, 'portal'), true);
  assert.equal(inLedger(work[1]!, 'project'), false);
  assert.equal(inLedger(work[0]!, 'project'), true);
});

test("a portal request's worker shows under All projects and not under Final Factory, and the other way round", () => {
  const cards = [
    { id: 's1', request: 'w1' },
    { id: 's2', request: 'w2' },
    // No request now (a worker between requests, a standing agent): the project's.
    { id: 's3' },
    // A request the page no longer holds: the project's, as before w8997.
    { id: 's4', request: 'w99' },
    { id: 's5', request: 'w4' },
  ];
  assert.deepEqual(scopeCards(cards, work, 'portal').map((c) => c.id), ['s2', 's5']);
  assert.deepEqual(scopeCards(cards, work, 'project').map((c) => c.id), ['s1', 's3', 's4']);
  // Every card is in exactly one of the two.
  assert.equal(scopeCards(cards, work, 'portal').length + scopeCards(cards, work, 'project').length, cards.length);
  assert.deepEqual(scopeCards(cards, undefined, 'portal'), []);
});

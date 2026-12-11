// w8946 PR 1: Web UI cleanup & portal-only hub shell support.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPortalHash, portalHash, portalViewOf } from '../shared/ledgerScope.ts';
import { FINAL_FACTORY_PRODUCT, RYDING_FACTORY_PRODUCT, resolvePageProject } from '../shared/pageBrand.ts';

test('w8946: resolvePageProject preserves Final Factory ProjectView on /p/final-factory/', () => {
  const ff = { name: 'Final Factory', custom: false, product: FINAL_FACTORY_PRODUCT, community: true };
  assert.deepEqual(resolvePageProject('final-factory', ff, 'Final Factory'), ff);

  // Non-FF cell with server-supplied custom ProjectView stays custom.
  const wingman = { name: 'Wingman', custom: true, product: RYDING_FACTORY_PRODUCT, community: false };
  assert.deepEqual(resolvePageProject('wingman', wingman, 'Wingman'), wingman);

  // Pre-load or legacy cell with undefined ProjectView synthesizes custom Ryding Factory.
  assert.deepEqual(resolvePageProject('wingman', undefined, 'Wingman'), {
    community: false,
    name: 'Wingman',
    custom: true,
    product: RYDING_FACTORY_PRODUCT,
  });

  // Hub root passes through undefined unchanged.
  assert.equal(resolvePageProject('', undefined), undefined);
});

test('w8946 / w9008: shared/ledgerScope supports #/portal/computers (machines alias) and #/portal/overview', () => {
  assert.deepEqual(portalViewOf(['portal', 'computers']), { view: 'computers' });
  assert.deepEqual(portalViewOf(['portal', 'machines']), { view: 'computers' });
  assert.deepEqual(portalViewOf(['portal', 'overview']), { view: 'overview' });
  assert.equal(portalHash({ view: 'computers' }), '#/portal/computers');
  assert.equal(portalHash({ view: 'overview' }), '#/portal/overview');
  assert.equal(isPortalHash('#/portal/computers'), true);
  assert.equal(isPortalHash('#/portal/overview'), true);
});

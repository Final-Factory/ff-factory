import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { Auth, HUB_PROJECT } from './auth.ts';
import { isPortalOnlyHub, projectFeaturesOn, projectOf } from './config.ts';
import { CellCensusStore, Occupancy, censusFor } from './machineCensus.ts';
import { ProjectAsks } from './projectAsk.ts';
import { PORTAL_ENTRY, PORTAL_ENTRY_NAME } from '../shared/masterRoute.ts';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeReq(headers: Record<string, string> = {}): http.IncomingMessage {
  return { headers, socket: { remoteAddress: '127.0.0.1' } } as unknown as http.IncomingMessage;
}

describe('w8946 PR 2: Auth hub-vs-cell separation & projectFeaturesOn', () => {
  it('Auth in cell mode with project final-factory allows writeHubPeople, refuses ownsPortal, and checks scoped-only bearer keys', async () => {
    const dir = tmpDir('ff-w8946-auth-cell-');
    try {
      const cellAuth = new Auth(dir, {
        trustProxy: false,
        project: HUB_PROJECT,
        signedUser: () => 'ben',
      });
      assert.equal(cellAuth.isCell, true);
      assert.equal(cellAuth.portalOnly, false);

      // writeHubPeople must succeed even when project === 'final-factory'
      const r = cellAuth.writeHubPeople([
        { userId: 'ben', displayName: 'Ben', role: 'owner' },
        { userId: 'loth', displayName: 'Lothsahn', role: 'member' },
      ]);
      assert.equal(r.changed, true);

      // ownsPortal is always false in a cell, even for project === 'final-factory'
      assert.equal(cellAuth.ownsPortal('ben'), false);
      assert.equal(cellAuth.managesHere('ben'), true);
      assert.equal(cellAuth.managesHere('loth'), false);
      assert.equal(cellAuth.userInfo('ben')?.portal, undefined);

      // Create user-bound, unbound, nightly, and ffbox API keys
      const userKey = cellAuth.createApiKey('ben-mcp', 'ben');
      const unboundKey = cellAuth.createApiKey('legacy-mcp');
      const nightlyKey = cellAuth.createApiKey('nightly-lab', undefined, 'nightly');
      const ffboxKey = cellAuth.createApiKey('ffbox-max', undefined, 'ffbox');

      // Default bearer() still refuses all keys in cell mode
      assert.equal(cellAuth.bearer(fakeReq({ authorization: `Bearer ${nightlyKey}` })).ok, false);
      assert.equal(cellAuth.bearer(fakeReq({ authorization: `Bearer ${userKey}` })).ok, false);

      // scopedOnly bearer() accepts nightly and ffbox keys, refuses user-bound and unbound keys
      const okNightly = cellAuth.bearer(fakeReq({ authorization: `Bearer ${nightlyKey}` }), { scopedOnly: true });
      assert.equal(okNightly.ok, true);
      if (okNightly.ok) assert.equal(okNightly.scope, 'nightly');

      const okFfbox = cellAuth.bearer(fakeReq({ authorization: `Bearer ${ffboxKey}` }), { scopedOnly: true });
      assert.equal(okFfbox.ok, true);
      if (okFfbox.ok) assert.equal(okFfbox.scope, 'ffbox');

      const badUser = cellAuth.bearer(fakeReq({ authorization: `Bearer ${userKey}` }), { scopedOnly: true });
      assert.equal(badUser.ok, false);
      if (!badUser.ok) assert.equal(badUser.status, 403);

      const badUnbound = cellAuth.bearer(fakeReq({ authorization: `Bearer ${unboundKey}` }), { scopedOnly: true });
      assert.equal(badUnbound.ok, false);
      if (!badUnbound.ok) assert.equal(badUnbound.status, 403);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Auth in portalOnly hub mode lists portal owners in userInfos() regardless of final-factory grant', async () => {
    const dir = tmpDir('ff-w8946-auth-hub-');
    try {
      const hubAuth = new Auth(dir, { trustProxy: false, portalOnly: true });
      assert.equal(hubAuth.isCell, false);
      assert.equal(hubAuth.portalOnly, true);

      await hubAuth.setUser('ben', 'password-123456', { displayName: 'Ben' }, { admin: true, portal: true, projects: { [HUB_PROJECT]: 'owner' } });
      await hubAuth.setUser('portalonly', 'password-123456', { displayName: 'Portal Owner' }, { portal: true, projects: { wingman: 'owner' } });
      await hubAuth.setUser('ffmember', 'password-123456', { displayName: 'FF Member' }, { portal: false, projects: { [HUB_PROJECT]: 'member' } });

      const infos = hubAuth.userInfos();
      const ids = infos.map((u) => u.userId).sort();
      assert.deepEqual(ids, ['ben', 'portalonly']);
      assert.equal(hubAuth.userInfo('portalonly')?.portal, true);
      assert.equal(hubAuth.userInfo('ffmember'), undefined);
      assert.equal(hubAuth.ownsPortal('portalonly'), true);
      assert.equal(hubAuth.ownsPortal('ffmember'), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('projectFeaturesOn and projectOf distinguish legacy hub, portal-only hub, final-factory cell, and non-FF cells', () => {
    const legacyHub = {};
    const portalOnlyHub = { hub: { finalFactoryCell: true } };
    const ffCell = { cellMode: { project: 'final-factory', hubPeer: 'loopback', secretFile: '/tmp/s' } };
    const wingmanCell = { cellMode: { project: 'wingman', hubPeer: 'loopback', secretFile: '/tmp/s' } };
    const wingmanExplicit = { cellMode: { project: 'wingman', hubPeer: 'loopback', secretFile: '/tmp/s' }, project: { community: true } as any };

    assert.equal(isPortalOnlyHub(legacyHub), false);
    assert.equal(isPortalOnlyHub(portalOnlyHub), true);
    assert.equal(isPortalOnlyHub(ffCell), false);

    assert.equal(projectFeaturesOn(legacyHub), true);
    assert.equal(projectFeaturesOn(portalOnlyHub), false);
    assert.equal(projectFeaturesOn(ffCell), true);
    assert.equal(projectFeaturesOn(wingmanCell), false);
    assert.equal(projectFeaturesOn(wingmanExplicit), true);

    assert.equal(projectOf(wingmanCell).community, false);
    assert.equal(projectOf(ffCell).community, true);
  });

  it('machineCensus passes hub portal workers under project "portal" so final-factory cell does not filter them out as self', () => {
    const census = censusFor(
      'final-factory',
      { id: PORTAL_ENTRY, name: PORTAL_ENTRY_NAME },
      [{ id: 'beast', name: 'BEAST', online: true, hubWorkers: 2, projects: [{ project: 'final-factory', workers: 3, cap: 6, reserve: 0, running: true }] }],
      ['ben'],
      () => ['final-factory', PORTAL_ENTRY],
      (p) => (p === 'final-factory' ? 'Final Factory' : undefined),
    );
    const occ = new Occupancy();
    const store = new CellCensusStore('final-factory', occ);
    const now = Date.now();
    store.put(census, now);
    const others = store.othersFor('beast', 'ben', now);
    assert.equal(others.length, 1);
    assert.equal(others[0].workers, 2);
    assert.equal(others[0].name, PORTAL_ENTRY_NAME);
  });

  it('ProjectAsks routes to final-factory when builtIn is false', async () => {
    const called: string[] = [];
    const asks = new ProjectAsks({
      tabs: () => [{ id: 'final-factory', name: 'Final Factory', builtIn: false }],
      call: async (project) => {
        called.push(project);
        return { status: 200, body: JSON.stringify({ ok: true }) };
      },
      send: () => {},
      later: () => {},
    });
    const out = await asks.ask({ username: 'ben', displayName: 'Ben', askerSession: 's1', project: 'final-factory', question: 'status?' });
    assert.match(out, /^sent to Ben's own orchestrator in Final Factory/);
    assert.deepEqual(called, ['final-factory']);
  });
});

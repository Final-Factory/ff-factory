import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HUB_PROJECT } from './auth.ts';
import { checkCellMode } from './config.ts';
import { CellRequests } from './cellRequests.ts';
import { Projects, cellIdProblem, cellSecret, checkProject } from './projects.ts';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('w8946 PR 3: final-factory cell enablement behind flag', () => {
  it('checkCellMode accepts final-factory as a valid cell project', () => {
    const cm = checkCellMode({ project: 'final-factory', hubPeer: 'loopback', secretFile: '/srv/fff/projects/final-factory/secrets/hub-secret' });
    assert.equal(cm?.project, 'final-factory');
  });

  it('Projects refuses final-factory by default, and accepts it when finalFactoryCell is true', () => {
    const dir = tmpDir('ff-w8946-projects-');
    try {
      const legacy = new Projects(dir, () => 'Final Factory');
      assert.equal(legacy.list()[0].id, HUB_PROJECT);
      assert.equal(legacy.list()[0].builtIn, true);
      assert.throws(() => legacy.add({ id: HUB_PROJECT, name: 'Final Factory', by: 'ben' }));
      assert.ok(cellIdProblem(HUB_PROJECT));
      assert.equal(cellIdProblem(HUB_PROJECT, { allowFinalFactory: true }), undefined);
      assert.ok(checkProject({ id: HUB_PROJECT, name: 'Final Factory' }));
      assert.equal(checkProject({ id: HUB_PROJECT, name: 'Final Factory' }, { allowFinalFactory: true }), undefined);

      const portalOnly = new Projects(dir, () => 'Final Factory', { finalFactoryCell: true });
      assert.equal(portalOnly.list().length, 0);
      const ff = portalOnly.add({ id: HUB_PROJECT, name: 'Final Factory', by: 'ben' });
      assert.equal(ff.id, HUB_PROJECT);
      assert.equal(ff.builtIn, undefined);
      assert.ok(ff.cell?.port);
      assert.equal(portalOnly.list().length, 1);
      assert.equal(portalOnly.list()[0].id, HUB_PROJECT);
      assert.equal(portalOnly.list()[0].builtIn, undefined);

      // Machine profile: at most one project per machine may hold profile: 'full'
      portalOnly.add({ id: 'wingman', name: 'Wingman', by: 'ben' });
      portalOnly.setMachine(HUB_PROJECT, 'beast', { cap: 6, reserve: 2, profile: 'full' });
      assert.throws(() => portalOnly.setMachine('wingman', 'beast', { cap: 2, reserve: 1, profile: 'full' }), /at most one full-profile/);
      portalOnly.setMachine('wingman', 'beast', { cap: 2, reserve: 1, profile: 'light' });
      const assigned = portalOnly.assignedTo('beast');
      assert.equal(assigned.find((a) => a.project === HUB_PROJECT)?.profile, 'full');
      assert.equal(assigned.find((a) => a.project === 'wingman')?.profile, 'light');

      // cellSecret allows final-factory
      const sec = cellSecret(path.join(dir, 'secrets'), HUB_PROJECT);
      assert.match(sec, /^[0-9a-f]{64}$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('CellRequests accepts final-factory with memoryMax and copyVaultKey, and validates memoryMax', () => {
    const dir = tmpDir('ff-w8946-cellreq-');
    try {
      const cr = new CellRequests(dir);
      const req = cr.request({
        action: 'create',
        id: HUB_PROJECT,
        name: 'Final Factory',
        port: 7411,
        publicUrl: 'https://hub.example/p/final-factory',
        by: 'ben',
        memoryMax: '1.5G',
        copyVaultKey: true,
      });
      assert.equal(req.id, HUB_PROJECT);
      assert.equal(req.memoryMax, '1.5G');
      assert.equal(req.copyVaultKey, true);
      assert.throws(() =>
        cr.request({
          action: 'create',
          id: 'wingman',
          name: 'Wingman',
          port: 7412,
          publicUrl: 'https://hub.example/p/wingman',
          by: 'ben',
          memoryMax: 'invalid',
        }),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

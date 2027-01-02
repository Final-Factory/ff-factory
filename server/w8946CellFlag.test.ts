import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HUB_PROJECT } from './auth.ts';
import { checkCellMode } from './config.ts';
import { CellRequests } from './cellRequests.ts';
import { Projects, cellIdProblem, cellSecret, checkProject } from './projects.ts';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import type { Config } from './config.ts';
import type { Machine, UserInfo } from '../shared/types.ts';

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

      // Machine profile: multiple projects may hold profile: 'full' on one machine (w11880)
      portalOnly.add({ id: 'wingman', name: 'Wingman', by: 'ben' });
      portalOnly.setMachine(HUB_PROJECT, 'beast', { cap: 6, reserve: 2, profile: 'full' });
      portalOnly.setMachine('wingman', 'beast', { cap: 2, reserve: 1, profile: 'full' });
      assert.deepEqual(portalOnly.fullProfileProjects('beast'), [HUB_PROJECT, 'wingman']);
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

  it("CellRequests takes root's answer to a start the ops worker asked for, and shows one still waiting (w11544)", () => {
    const dir = tmpDir('ff-w11544-cellreq-');
    try {
      const cr = new CellRequests(dir);
      fs.mkdirSync(path.join(dir, 'cell-requests'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'cell-results'), { recursive: true });
      const req = path.join(dir, 'cell-requests', 'shop.json');
      fs.writeFileSync(req, JSON.stringify({ v: 1, action: 'start', id: 'shop', by: 'lothsahn', at: new Date().toISOString() }));
      assert.equal(cr.states().shop.pending, 'start');
      fs.rmSync(req);
      fs.writeFileSync(path.join(dir, 'cell-results', 'shop.json'), JSON.stringify({ v: 1, action: 'start', id: 'shop', ok: false, error: 'it did not answer', at: '2026-12-25T20:00:00Z' }));
      assert.deepEqual(cr.collect(), [{ v: 1, action: 'start', id: 'shop', ok: false, at: '2026-12-25T20:00:00Z', error: 'it did not answer' }]);
      assert.equal(cr.states().shop.last?.action, 'start');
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

  it('list_machines exposes childDaemons and fullProfileChild hello flags for online machines', async (t) => {
    const dir = tmpDir('ff-w8946-caps-');
    const cfg = {
      dataDir: dir,
      sandboxRoot: dir,
      standingRoot: path.join(dir, '_agents'),
      repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
      defaultBase: 'origin/master',
      models: ['opus'],
      defaultModel: 'opus',
      protectedPaths: [],
      limits: { maxSessions: 10, maxUnity: 1, maxSandboxes: 2, minFreeGB: 0, minFreeRamGB: 0 },
      orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
      worker: { permissionMode: 'bypassPermissions', effort: 'low' },
      unity: {},
    } as unknown as Config;
    const people: UserInfo[] = [{ userId: 'ben', displayName: 'Ben', role: 'owner' }];
    const store = new Store(dir);
    const sessions = new SessionManager(cfg, store);
    const machines = new MachineManager(cfg, store, sessions);
    const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => people));
    agents.boot();
    t.after(async () => {
      agents.orchestrators.close();
      clearInterval(agents.placeAgainTick);
      agents.close();
      sessions.stopAll();
      await new Promise((r) => setTimeout(r, 40));
      store.flush();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });

    const online = new Set(['beast', 'biscuit', 'm3']);
    machines.isOnline = (id: string) => online.has(id);
    const hellos = (machines as unknown as { hellos: Map<string, { protocol: number; childDaemons?: boolean; fullProfileChild?: boolean }> }).hellos;
    hellos.set('beast', { protocol: 9, childDaemons: true, fullProfileChild: true });
    hellos.set('biscuit', { protocol: 9, childDaemons: true });
    hellos.set('m3', { protocol: 9 });

    const mk = (id: string) =>
      store.putMachine({ id, host: id, purpose: 'test', status: 'ready', online: online.has(id), repoPath: '/r', home: '/h', portalUrl: 'http://x', sessionIds: [], createdAt: '' } as Machine);
    mk('beast');
    mk('biscuit');
    mk('m3');
    mk('m5');

    assert.deepEqual(machines.childDaemonCapabilities('beast'), { childDaemons: true, fullProfileChild: true });
    assert.deepEqual(machines.childDaemonCapabilities('biscuit'), { childDaemons: true, fullProfileChild: false });
    assert.deepEqual(machines.childDaemonCapabilities('m3'), { childDaemons: false, fullProfileChild: false });
    assert.equal(machines.childDaemonCapabilities('m5'), undefined);

    const desc = (id: string) => (agents as unknown as { describeMachine: (m: Machine, detail: boolean) => string }).describeMachine(store.machines.get(id)!, true);
    assert.match(desc('beast'), /child daemons: childDaemons, fullProfileChild/);
    assert.match(desc('biscuit'), /child daemons: childDaemons \(no fullProfileChild\)/);
    assert.match(desc('m3'), /child daemons: none/);
    assert.doesNotMatch(desc('m5'), /child daemons:/);

    // w11545: one the main portal has not connected to this project says so, and one that is only away does not.
    const linked = (link?: Machine['projectLink']) => {
      store.putMachine({ ...store.machines.get('m5')!, projectLink: link });
      return desc('m5');
    };
    assert.match(linked('none'), /offline.*not connected to this project/);
    assert.match(linked('queued'), /offline.*waiting to be connected/);
    for (const link of [undefined, 'connected'] as const) assert.doesNotMatch(linked(link), /connected to this project|waiting to be connected/);
  });
});

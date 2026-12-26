import { describe, it } from 'node:test';
import { Projects } from '../server/projects.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHILDREN, ChildDaemons, childEnv, childFiles, fullChildConfig, readChildren, childrenFile, type ChildProc } from './childDaemons.ts';
import type { DaemonConfig } from './daemon.ts';
import { peerView, sharedRootFactsFile, writeSharedRootFacts, type SharedRootFacts } from './sharedRoot.ts';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeProc(pid = 42001): ChildProc & { finish: (code?: number) => void } {
  const ee = new EventEmitter();
  let killed = false;
  const finish = (code = 0) => ee.emit('exit', code, null);
  return {
    pid,
    stdin: {
      end: () => {
        if (!killed) {
          killed = true;
          setTimeout(() => finish(0), 5);
        }
      },
    } as any,
    kill: () => {
      if (!killed) {
        killed = true;
        setTimeout(() => finish(0), 5);
      }
      return true;
    },
    once: (ev: any, fn: any) => ee.once(ev, fn) as any,
    finish,
  };
}

describe('w8946 PR 6: Full-profile child daemon (in-place sandboxes & Unity ownership)', () => {
  it('fullChildConfig keeps private daemon/secrets in childDir while sharing parent root, repo, sandboxes, and Unity in place', () => {
    const parent: DaemonConfig = {
      portalUrl: 'https://hub.example',
      id: 'beast',
      token: 'parent-tok',
      root: '/home/u/ffw',
      repoPath: '/home/u/ffw/repo',
      tempDir: '/home/u/ffw/tmp',
      unityEditorRoot: '/opt/unity',
      sandboxes: { root: '/home/u/ffw/sandboxes', maxSandboxes: 6, maxAgentsPerSandbox: 2, maxAgents: 10, maxUnity: 3 },
      tray: true,
    } as DaemonConfig;

    const childDir = '/home/u/ff-final-factory';
    const cfg = fullChildConfig(parent, 'final-factory', 6, childDir);

    assert.equal(cfg.portalUrl, 'https://hub.example/p/final-factory');
    assert.equal(cfg.root, parent.root);
    assert.equal(cfg.sharedRoot, true);
    assert.equal(cfg.repoPath, parent.repoPath);
    assert.equal(cfg.unityEditorRoot, parent.unityEditorRoot);
    assert.equal(cfg.sandboxes?.root, '/home/u/ffw/sandboxes');
    assert.equal(cfg.sandboxes?.maxSandboxes, 6);
    assert.equal(cfg.sandboxes?.maxUnity, 3);
    assert.equal(cfg.sandboxes?.maxAgents, 6);
    assert.equal(cfg.appDir, path.join(childDir, 'daemon'));
    assert.equal(cfg.tokenFile, path.join(childDir, 'secrets', 'machine-token'));
    assert.equal(cfg.rpcKeyFile, path.join(childDir, 'secrets', 'daemon-rpc.key'));
    assert.equal(cfg.tray, false);
    assert.equal(cfg.leftovers, true);
    assert.deepEqual(cfg.cleanup, { everyMinutes: 0, softFreeGB: 0 }, "the shared disk is the parent's to clean (w11545)");

    // childEnv with sharedRoot=true keeps PATH intact while stripping per-daemon/session FF_* and TMP
    const env = childEnv(
      {
        PATH: '/home/u/ffw/tools:/usr/bin',
        FF_APP_DIR: '/home/u/ffw/daemon',
        FF_DAEMON_SCOPE: 'hub',
        FF_SESSION_ID: 's1',
        TMPDIR: '/home/u/ffw/tmp',
        CARGO_HOME: '/home/u/ffw/cache/cargo',
      },
      '/home/u/ffw',
      childDir,
      'linux',
      true,
    );
    assert.equal(env.PATH, '/home/u/ffw/tools:/usr/bin');
    assert.equal(env.CARGO_HOME, '/home/u/ffw/cache/cargo');
    assert.equal(env.FF_APP_DIR, undefined);
    assert.equal(env.FF_DAEMON_SCOPE, undefined);
    assert.equal(env.FF_SESSION_ID, undefined);
    assert.equal(env.TMPDIR, undefined);
  });

  it('assigns final-factory with profile: full, hands over sandboxes.json, toggles gameOwner, and restores on unassign', async (t) => {
    const base = tmpDir('ff-w8946-full-');
    const root = path.join(base, 'ffw');
    const appDir = path.join(root, 'daemon');
    fs.mkdirSync(appDir, { recursive: true });
    const mockSandboxes = JSON.stringify({ sandboxes: [{ id: 'slot1', path: path.join(root, 'sandboxes', 'slot1'), status: 'ready' }] });
    fs.writeFileSync(path.join(appDir, 'sandboxes.json'), mockSandboxes);

    const toggled: boolean[] = [];
    const sent: any[] = [];
    const spawned: { cmd: string; args: string[]; env: Record<string, string | undefined> }[] = [];

    const children = new ChildDaemons({
      cfg: {
        portalUrl: 'http://127.0.0.1:8787',
        id: 'biscuit',
        token: 'parent-tok',
        root,
        repoPath: path.join(root, 'repo'),
        sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 4, maxAgentsPerSandbox: 2, maxAgents: 6, maxUnity: 2 },
      } as DaemonConfig,
      appDir,
      script: '/app/machine/daemon.ts',
      nodeArgs: [],
      version: 'test-ver',
      holds: () => ({ total: 6, parentUsed: 0 }),
      onFullProfileChange: (active) => toggled.push(active),
      send: (m) => sent.push(m),
      log: () => {},
      lockSecrets: async (dir) => {
        fs.mkdirSync(dir, { recursive: true });
      },
      spawn: (cmd, args, opts) => {
        spawned.push({ cmd, args, env: (opts.env ?? {}) as Record<string, string | undefined> });
        return fakeProc();
      },
    });

    try {
      assert.equal(children.hasFullProfile(), false);
      await children.assign('final-factory', 4, 2, 'ffm_biscuit_' + 'a'.repeat(48), 'full');
      assert.equal(children.hasFullProfile(), true);
      assert.deepEqual(toggled, [true]);

      const childDir = path.join(base, 'ff-final-factory');
      const cf = childFiles(childDir);
      assert.equal(fs.readFileSync(path.join(cf.appDir, 'sandboxes.json'), 'utf8'), mockSandboxes);
      const writtenCfg = JSON.parse(fs.readFileSync(cf.config, 'utf8'));
      assert.equal(writtenCfg.sharedRoot, true);
      assert.equal(writtenCfg.root, root);
      assert.equal(readChildren(childrenFile(appDir))[0]?.profile, 'full');

      // Refuses a second full-profile project on the same machine
      await children.assign('wingman', 2, 1, 'ffm_biscuit_' + 'b'.repeat(48), 'full');
      assert.equal(sent.some((m) => m.type === 'project_rollout' && m.project === 'wingman' && m.ok === false), true);

      // Update child's sandboxes.json, then unassign: parent gets updated sandboxes.json back and resumes ownership
      const updatedSb = JSON.stringify({ sandboxes: [{ id: 'slot1', path: path.join(root, 'sandboxes', 'slot1'), status: 'ready', branch: 'h4-test' }] });
      const future = new Date(Date.now() + 5000);
      fs.writeFileSync(path.join(cf.appDir, 'sandboxes.json'), updatedSb);
      fs.utimesSync(path.join(cf.appDir, 'sandboxes.json'), future, future);

      // w11545: it goes only once its daemon says nothing of its runs here; a report without that changes nothing.
      const look = CHILDREN.HANDOVER_LOOK_MS;
      CHILDREN.HANDOVER_LOOK_MS = 20;
      t.after(() => (CHILDREN.HANDOVER_LOOK_MS = look));
      await children.unassign('final-factory');
      children.reported('final-factory', { linked: true, version: 'test-ver' } as any);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(children.hasFullProfile(), true, 'its workers still run: it keeps the sandboxes');
      assert.equal(sent.some((m) => m.type === 'project_unassigned'), false);
      children.reported('final-factory', { linked: true, version: 'test-ver', drained: true } as any);
      for (let i = 0; i < 200 && !sent.some((m) => m.type === 'project_unassigned'); i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(children.hasFullProfile(), false);
      assert.deepEqual(toggled, [true, false]);
      assert.equal(fs.readFileSync(path.join(appDir, 'sandboxes.json'), 'utf8'), updatedSb);
    } finally {
      await children.stopAll();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('Projects tracks profile: full, enforces one full-profile project per machine, and queues offline pendingAssign', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-h4-pr6-proj-'));
    try {
      const projects = new Projects(dir, () => 'Final Factory');
      projects.add({ id: 'wingman', name: 'Wingman', by: 'ben' });
      projects.add({ id: 'other', name: 'Other', by: 'ben' });

      // Queue an offline full-profile assignment
      projects.setMachine('wingman', 'beast', { cap: 4, reserve: 2, profile: 'full', pendingAssign: true });
      assert.equal(projects.fullProfileProject('beast'), 'wingman');
      assert.deepEqual(projects.assignedTo('beast'), []);
      assert.deepEqual(projects.pendingFor('beast'), [{ project: 'wingman', cap: 4, reserve: 2, profile: 'full' }]);

      // Refuses a second full-profile project on the same machine
      assert.throws(() => projects.setMachine('other', 'beast', { cap: 2, reserve: 1, profile: 'full' }), /already holds a full-profile assignment/);

      // Clearing pendingAssign moves it from pendingFor into assignedTo with profile: 'full'
      projects.setMachine('wingman', 'beast', { cap: 4, reserve: 2, profile: 'full' });
      assert.deepEqual(projects.pendingFor('beast'), []);
      assert.deepEqual(projects.assignedTo('beast'), [{ project: 'wingman', cap: 4, reserve: 2, profile: 'full' }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('w11545: a full-profile project is disconnected', () => {
  const rig = (t: { after(f: () => unknown): void }) => {
    const base = tmpDir('ff-w11545-retire-');
    const root = path.join(base, 'ffw');
    const appDir = path.join(root, 'daemon');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'sandboxes.json'), '{"sandboxes":[]}');
    const look = CHILDREN.HANDOVER_LOOK_MS;
    CHILDREN.HANDOVER_LOOK_MS = 10;
    const sent: { type: string; ok?: boolean }[] = [];
    const o = { block: undefined as string | undefined, holders: undefined as string[] | undefined, waits: 0, lock: async () => {} };
    const make = () =>
      new ChildDaemons({
        cfg: { portalUrl: 'http://127.0.0.1:8787', id: 'biscuit', token: 'p', root, repoPath: path.join(root, 'repo'), sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 4, maxAgentsPerSandbox: 2, maxAgents: 6, maxUnity: 2 } } as DaemonConfig,
        appDir,
        script: '/app/machine/daemon.ts',
        nodeArgs: [],
        version: 'v',
        holds: () => ({ total: 6, parentUsed: 0 }),
        handoverBlock: () => o.block,
        handoverHolders: () => o.holders,
        onHandoverWait: () => void o.waits++,
        send: (m) => sent.push(m as never),
        log: () => {},
        lockSecrets: async (dir) => {
          fs.mkdirSync(dir, { recursive: true });
          await o.lock();
        },
        spawn: () => fakeProc(),
      });
    const children = make();
    t.after(async () => {
      CHILDREN.HANDOVER_LOOK_MS = look;
      await children.stopAll();
      fs.rmSync(base, { recursive: true, force: true });
    });
    const childApp = childFiles(path.join(base, 'ff-final-factory')).appDir;
    const assign = () => children.assign('final-factory', 4, 2, 'ffm_biscuit_' + 'a'.repeat(48), 'full');
    const until = async (f: () => boolean) => {
      for (let i = 0; i < 300 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(f());
    };
    const gone = async () => {
      await children.unassign('final-factory');
      children.reported('final-factory', { linked: true, version: 'v', drained: true } as any);
      await until(() => !children.hasFullProfile());
    };
    return { appDir, childApp, children, make, assign, gone, until, sent, o };
  };
  const facts = (o: object) => ({ at: new Date().toISOString(), project: 'final-factory', pid: 1, connected: true, live: [], sessions: [], folders: [], resumable: [], wakes: [], ...o }) as SharedRootFacts;

  it('one that never said anything and ran no worker leaves nothing behind', async (t) => {
    const r = rig(t);
    await r.assign();
    await r.gone();
    assert.deepEqual(r.children.sharedRootPeers(), []);
  });

  it("its last word is kept in the main daemon's folder, whatever becomes of its own, until it runs here again", async (t) => {
    const r = rig(t);
    await r.assign();
    writeSharedRootFacts(sharedRootFactsFile(r.childApp), facts({ sessions: ['bbbbbbbb'] }));
    await r.gone();
    fs.rmSync(r.childApp, { recursive: true, force: true });
    for (const c of [r.children, r.make()]) {
      const v = peerView(c.sharedRootPeers());
      assert.equal(v.unknown, undefined);
      assert.ok(v.resumable.has('bbbbbbbb'));
    }
    await r.assign();
    assert.deepEqual(r.children.sharedRootPeers(), [{ file: sharedRootFactsFile(r.childApp) }]);
  });

  it("its word is gone but its workers' records are not: each keeps its folders", async (t) => {
    const r = rig(t);
    await r.assign();
    fs.mkdirSync(path.join(r.childApp, 'hosts', 'cccccccc'), { recursive: true });
    await r.gone();
    const v = peerView(r.children.sharedRootPeers());
    assert.equal(v.unknown, undefined);
    assert.ok(v.resumable.has('cccccccc'));
  });

  it('assigned again just as it goes: one daemon has the sandboxes, never two', async (t) => {
    const r = rig(t);
    await r.assign();
    await r.children.unassign('final-factory');
    r.o.block = 'a worker holds one';
    r.o.lock = async () => {
      children_gone();
      await r.until(() => !r.children.hasFullProfile());
    };
    const children_gone = () => r.children.reported('final-factory', { linked: true, version: 'v', drained: true } as any);
    await r.assign();
    assert.equal(r.children.sandboxOwner(), undefined, 'they went back: it waits for them again');
    assert.equal(r.children.waitingForSandboxes(), 'final-factory');
  });

  it('who held a sandbox when the wait began is kept across a restart and a second assign, and dropped at the end', async (t) => {
    const r = rig(t);
    r.o.block = 'a worker holds one';
    r.o.holders = ['aaaaaaaa alpha'];
    await r.assign();
    assert.equal(r.o.waits, 1);
    r.o.holders = ['aaaaaaaa alpha', 'dddddddd beta'];
    await r.assign();
    assert.deepEqual(r.children.handoverHolders(), ['aaaaaaaa alpha']);
    assert.deepEqual(readChildren(childrenFile(r.appDir))[0].holders, ['aaaaaaaa alpha']);
    r.o.block = undefined;
    await r.until(() => r.children.sandboxOwner() === 'final-factory');
    assert.equal(readChildren(childrenFile(r.appDir))[0].holders, undefined);
  });
});

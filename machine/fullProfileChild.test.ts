import { describe, it } from 'node:test';
import { Projects } from '../server/projects.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHILDREN, ChildDaemons, childConfig, childEnv, childFiles, fullChildConfig, ownRootFullChildConfig, readChildren, childrenCopy, childrenFile, type ChildProc } from './childDaemons.ts';
import { isLightChild, isOwnRootChild } from './childRuns.ts';
import { takeSweepModeOf } from './ffuSlotTakeSweep.ts';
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
    // w11648: the take does this sweep itself, so a project's takes follow the computer's setting (unset: the default, on).
    assert.equal(takeSweepModeOf(cfg), 'on');
    for (const mode of ['on', 'warn', 'off'] as const) {
      assert.equal(fullChildConfig({ ...parent, ffuTakeSweepMode: mode }, 'final-factory', 6, childDir).ffuTakeSweepMode, mode);
      assert.equal(childConfig({ ...parent, ffuTakeSweepMode: mode }, 'demo', 1, '/home/u/ff-demo').ffuTakeSweepMode, mode);
    }
    // The main daemon runs these two. Its growth stop still leaves a project worker's build running (w11563).
    assert.equal(cfg.ffuFirstSweepMode, 'off');
    assert.equal(cfg.slotGrowthStopMode, 'off');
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
    const mockSandboxes = JSON.stringify([{ id: 'slot1', path: path.join(root, 'sandboxes', 'slot1'), status: 'ready' }], null, 2);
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
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cf.appDir, 'sandboxes.json'), 'utf8')), JSON.parse(mockSandboxes));
      const writtenCfg = JSON.parse(fs.readFileSync(cf.config, 'utf8'));
      assert.equal(writtenCfg.sharedRoot, true);
      assert.equal(writtenCfg.root, root);
      assert.equal(readChildren(childrenFile(appDir))[0]?.profile, 'full');

      // w11880: allows a second full-profile project on the same machine in its own isolated sibling root
      await children.assign('lens-scout', 4, 3, 'ffm_biscuit_' + 'b'.repeat(48), 'full');
      assert.equal(sent.some((m) => m.type === 'project_rollout' && m.project === 'lens-scout' && m.ok === false), false);
      const lensDir = path.join(base, 'ff-lens-scout');
      const lensCfg = JSON.parse(fs.readFileSync(childFiles(lensDir).config, 'utf8'));
      assert.equal(lensCfg.fullProfile, true);
      assert.equal(lensCfg.sharedRoot, undefined);
      assert.equal(lensCfg.root, lensDir);
      assert.equal(lensCfg.parentRoot, root);
      assert.equal(lensCfg.repoPath, path.join(lensDir, 'repo'));
      assert.equal(lensCfg.sandboxes?.root, path.join(lensDir, 'sandboxes'));
      assert.equal(lensCfg.sandboxes?.maxSandboxes, 4);
      assert.equal(lensCfg.sandboxes?.maxUnity, 2);
      assert.equal(lensCfg.sandboxes?.maxAgents, 4);
      assert.equal(lensCfg.leftovers, true);
      assert.equal(isOwnRootChild(lensCfg), true);
      assert.equal(isLightChild(lensCfg), false);
      // final-factory remains the sole owner of the parent's shared game sandboxes
      assert.equal(children.hasFullProfile(), true);
      assert.equal(children.sandboxOwner(), 'final-factory');
      assert.equal(children.waitingForSandboxes(), undefined);
      assert.deepEqual(
        children.growthProjects().find((g) => g.project === 'lens-scout'),
        { project: 'lens-scout', root: lensDir, runs: true },
      );
      assert.deepEqual(
        children.growthProjects().find((g) => g.project === 'final-factory'),
        { project: 'final-factory', runs: true },
      );
      // Unassigning the own-root full child leaves final-factory's shared-root ownership intact
      await children.unassign('lens-scout');
      assert.equal(children.hasFullProfile(), true);
      assert.equal(children.sandboxOwner(), 'final-factory');
      assert.equal(sent.some((m) => m.type === 'project_unassigned' && m.project === 'lens-scout'), true);
      sent.length = 0;

      // Update child's sandboxes.json, then unassign: parent gets updated sandboxes.json back and resumes ownership
      const updatedSb = JSON.stringify([{ id: 'slot1', path: path.join(root, 'sandboxes', 'slot1'), status: 'ready', branch: 'h4-test' }], null, 2);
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
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(appDir, 'sandboxes.json'), 'utf8')), JSON.parse(updatedSb));
    } finally {
      await children.stopAll();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('w11880: switches an own-root project from light to full in place while final-factory holds the shared root', async () => {
    const base = tmpDir('ff-w11880-switch-');
    const root = path.join(base, 'ffw');
    const appDir = path.join(root, 'daemon');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'sandboxes.json'), '[]');

    const sent: any[] = [];
    const procs = new Map<string, ReturnType<typeof fakeProc>[]>();
    const children = new ChildDaemons({
      cfg: {
        portalUrl: 'http://127.0.0.1:8787',
        id: 'beast',
        token: 'parent-tok',
        root,
        repoPath: path.join(root, 'repo'),
        sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 6, maxAgentsPerSandbox: 2, maxAgents: 6, maxUnity: 3 },
      } as DaemonConfig,
      appDir,
      script: '/app/machine/daemon.ts',
      nodeArgs: [],
      version: 'test-ver',
      holds: () => ({ total: 6, parentUsed: 0 }),
      send: (m) => sent.push(m),
      log: () => {},
      lockSecrets: async (dir) => {
        fs.mkdirSync(dir, { recursive: true });
      },
      spawn: (_cmd, args) => {
        const cfgPath = args[1] ?? '';
        const p = fakeProc();
        const key = cfgPath.includes('ff-lens-scout') ? 'lens-scout' : 'final-factory';
        (procs.get(key) ?? (procs.set(key, []), procs.get(key)!)).push(p);
        return p;
      },
    });

    try {
      await children.assign('final-factory', 3, 1, 'ffm_beast_' + 'a'.repeat(48), 'full');
      await children.assign('lens-scout', 2, 1, 'ffm_beast_' + 'b'.repeat(48), 'light');
      const lensDir = path.join(base, 'ff-lens-scout');
      const lightCfg = JSON.parse(fs.readFileSync(childFiles(lensDir).config, 'utf8'));
      assert.equal(lightCfg.fullProfile, undefined);
      assert.equal(lightCfg.sandboxes?.maxSandboxes, 0);
      assert.equal(isLightChild(lightCfg), true);

      // Switch lens-scout from light to full in place without unassigning
      await children.assign('lens-scout', 4, 3, 'ffm_beast_' + 'c'.repeat(48), 'full');
      for (let i = 0; i < 50 && (procs.get('lens-scout')?.length ?? 0) < 2; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(procs.get('lens-scout')?.length, 2, 'lens-scout restarted with new full config');
      assert.equal(procs.get('final-factory')?.length, 1, 'final-factory was not disrupted');
      const fullCfg = JSON.parse(fs.readFileSync(childFiles(lensDir).config, 'utf8'));
      assert.equal(fullCfg.fullProfile, true);
      assert.equal(fullCfg.sharedRoot, undefined);
      assert.equal(fullCfg.sandboxes?.root, path.join(lensDir, 'sandboxes'));
      assert.equal(fullCfg.sandboxes?.maxSandboxes, 6);
      assert.equal(fullCfg.sandboxes?.maxAgents, 4);
      assert.equal(isLightChild(fullCfg), false);
      assert.equal(isOwnRootChild(fullCfg), true);
      // ownRootFullChildConfig direct check
      const direct = ownRootFullChildConfig({ portalUrl: 'https://hub.example', id: 'beast', root, sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 6, maxAgentsPerSandbox: 2, maxAgents: 6, maxUnity: 3 } } as DaemonConfig, 'lens-scout', 4, lensDir, appDir);
      assert.equal(direct.fullProfile, true);
      assert.equal(direct.sharedRoot, undefined);
      assert.equal(direct.root, lensDir);
      assert.equal(direct.parentRoot, root);
      assert.equal(direct.parentAppDir, appDir);
      assert.equal(sent.some((m) => m.type === 'project_rollout' && m.ok === false), false);
    } finally {
      await children.stopAll();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('Projects tracks profile: full, allows multiple full-profile projects per machine, and queues offline pendingAssign', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-h4-pr6-proj-'));
    try {
      const projects = new Projects(dir, () => 'Final Factory');
      projects.add({ id: 'wingman', name: 'Wingman', by: 'ben' });
      projects.add({ id: 'lens-scout', name: 'Lens Scout', by: 'ben' });

      // Queue an offline full-profile assignment
      projects.setMachine('wingman', 'beast', { cap: 4, reserve: 2, profile: 'full', pendingAssign: true });
      assert.equal(projects.fullProfileProject('beast'), 'wingman');
      assert.deepEqual(projects.fullProfileProjects('beast'), ['wingman']);
      assert.deepEqual(projects.assignedTo('beast'), []);
      assert.deepEqual(projects.pendingFor('beast'), [{ project: 'wingman', cap: 4, reserve: 2, profile: 'full' }]);

      // Allows a second full-profile project on the same machine (w11880)
      projects.setMachine('lens-scout', 'beast', { cap: 4, reserve: 3, profile: 'full' });
      assert.deepEqual(projects.fullProfileProjects('beast'), ['wingman', 'lens-scout']);

      // Clearing pendingAssign moves it from pendingFor into assignedTo with profile: 'full'
      projects.setMachine('wingman', 'beast', { cap: 4, reserve: 2, profile: 'full' });
      assert.deepEqual(projects.pendingFor('beast'), []);
      assert.deepEqual(projects.assignedTo('beast'), [
        { project: 'wingman', cap: 4, reserve: 2, profile: 'full' },
        { project: 'lens-scout', cap: 4, reserve: 3, profile: 'full' },
      ]);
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
    fs.writeFileSync(path.join(appDir, 'sandboxes.json'), '[]');
    const look = CHILDREN.HANDOVER_LOOK_MS;
    CHILDREN.HANDOVER_LOOK_MS = 10;
    const sent: { type: string; ok?: boolean }[] = [];
    const o = { block: undefined as string | undefined, holders: undefined as string[] | undefined, waits: 0, lock: async () => {}, hosts: false, seen: [] as string[], spawnFails: 0 };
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
        hostsRun: () => o.hosts,
        onFullProfileChange: (on) => void o.seen.push(on ? 'parent yields' : 'parent takes back'),
        send: (m) => sent.push(m as never),
        log: () => {},
        lockSecrets: async (dir) => {
          fs.mkdirSync(dir, { recursive: true });
          await o.lock();
        },
        spawn: () => {
          if (o.spawnFails-- > 0) throw new Error('no more processes');
          o.seen.push('child starts');
          return fakeProc();
        },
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
    // The list of children cannot be written (a full disk, a lock) until `ok`.
    const blocked = `${childrenCopy(childrenFile(appDir))}.tmp`;
    const disk = { full: () => fs.mkdirSync(blocked), ok: () => fs.rmdirSync(blocked) };
    const waits = (ms = 80) => new Promise((r) => setTimeout(r, ms));
    return { appDir, childApp, children, make, assign, gone, until, sent, o, disk, waits };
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

  it('a disk that cannot take the hand-over: the child does not start, then the parent yields before it does', async (t) => {
    const r = rig(t);
    r.o.block = 'a worker holds one';
    await r.assign();
    r.disk.full();
    r.o.block = undefined;
    await r.waits();
    assert.deepEqual(r.o.seen, []);
    assert.equal(r.children.sandboxOwner(), undefined);
    r.disk.ok();
    await r.until(() => r.children.sandboxOwner() === 'final-factory');
    assert.deepEqual(r.o.seen, ['parent yields', 'child starts']);
  });

  it('a disk that cannot take who holds them: the wait goes on', async (t) => {
    const r = rig(t);
    r.o.block = 'a worker holds one';
    await r.assign();
    r.disk.full();
    r.o.holders = ['aaaaaaaa alpha'];
    await r.waits();
    assert.equal(r.children.handoverHolders(), undefined, 'unknown: every worker counts');
    r.disk.ok();
    await r.until(() => !!r.children.handoverHolders());
    r.o.block = undefined;
    await r.until(() => r.children.sandboxOwner() === 'final-factory');
  });

  it('a disk that cannot take the give-back: still being unassigned, and the parent has them once it can', async (t) => {
    const r = rig(t);
    await r.assign();
    await r.children.unassign('final-factory');
    r.disk.full();
    r.children.reported('final-factory', { linked: true, version: 'v', drained: true } as any);
    await r.waits(150);
    assert.equal(r.children.hasFullProfile(), true);
    assert.equal(r.sent.some((m) => m.type === 'project_unassigned'), false);
    r.disk.ok();
    await r.until(() => r.sent.some((m) => m.type === 'project_unassigned'));
    assert.equal(r.o.seen.at(-1), 'parent takes back');
    assert.equal(r.o.seen.filter((x) => x === 'child starts').length, 1);
    assert.deepEqual(readChildren(childrenFile(r.appDir)), []);
  });

  it('a disk that cannot take the unassign: asked again, unless it is assigned again first', async (t) => {
    const r = rig(t);
    await r.assign();
    r.disk.full();
    await r.children.unassign('final-factory');
    assert.equal(r.children.leaving('final-factory').leaving, false);
    r.disk.ok();
    await r.until(() => r.children.leaving('final-factory').leaving);
    await r.assign();
    r.disk.full();
    await r.children.unassign('final-factory');
    r.disk.ok();
    await r.assign();
    await r.waits();
    assert.equal(r.children.leaving('final-factory').leaving, false);
  });

  it('a worker of it runs after its last word: the sandboxes stay with it until that one has ended', async (t) => {
    const r = rig(t);
    await r.assign();
    await r.children.unassign('final-factory');
    r.o.hosts = true;
    r.children.reported('final-factory', { linked: true, version: 'v', drained: true } as any);
    await r.until(() => r.o.seen.filter((x) => x === 'child starts').length === 2);
    assert.equal(r.children.hasFullProfile(), true);
    r.o.hosts = false;
    r.children.reported('final-factory', { linked: true, version: 'v', drained: true } as any);
    await r.until(() => !r.children.hasFullProfile());
  });

  it('its daemon cannot be started: the sandboxes are its, and the start is tried again', async (t) => {
    const r = rig(t);
    const ms = CHILDREN.BACKOFF_MS;
    CHILDREN.BACKOFF_MS = 10;
    t.after(() => (CHILDREN.BACKOFF_MS = ms));
    r.o.spawnFails = 3;
    await r.assign();
    await r.until(() => r.o.seen.includes('child starts'));
    assert.deepEqual(r.o.seen, ['parent yields', 'child starts']);
  });

  it('its config cannot be written when the main daemon starts again: a disconnect under way still ends', async (t) => {
    const r = rig(t);
    const was = CHILDREN.BACKOFF_MS;
    CHILDREN.BACKOFF_MS = 20;
    t.after(() => void (CHILDREN.BACKOFF_MS = was));
    const config = childFiles(path.dirname(r.childApp)).config;
    await r.assign();
    await r.children.unassign('final-factory');
    await r.children.stopAll();
    fs.rmSync(config, { force: true });
    fs.mkdirSync(config);
    r.o.hosts = true;
    r.o.seen.length = 0;
    r.sent.length = 0;
    const again = r.make();
    t.after(() => again.stopAll());
    await again.start();
    await r.waits();
    assert.deepEqual(r.o.seen, ['parent yields'], 'a worker of it runs, so it is not given back, and it cannot start');
    assert.equal(r.sent.filter((m) => m.type === 'project_rollout' && m.ok === false).length, 1, 'the hub is told once');
    fs.rmdirSync(config);
    await r.until(() => r.o.seen.includes('child starts'));
    assert.ok(fs.statSync(config).isFile());
    await again.unassign('final-factory');
    r.o.hosts = false;
    again.reported('final-factory', { linked: true, version: 'v', drained: true } as any);
    await r.until(() => !again.hasFullProfile());
    assert.ok(r.sent.some((m) => m.type === 'project_unassigned'));
  });

  it('its config cannot be written at the assign: the hub is told, and its start is tried again', async (t) => {
    const r = rig(t);
    const config = childFiles(path.dirname(r.childApp)).config;
    const was = CHILDREN.BACKOFF_MS;
    CHILDREN.BACKOFF_MS = 20;
    t.after(() => void (CHILDREN.BACKOFF_MS = was));
    fs.mkdirSync(config, { recursive: true });
    await r.assign();
    await r.waits();
    assert.ok(r.sent.some((m) => m.type === 'project_rollout' && m.ok === false));
    assert.ok(!r.o.seen.includes('child starts'));
    fs.rmdirSync(config);
    await r.until(() => r.o.seen.includes('child starts'));
  });

  it('a list of sandboxes that cannot be read for a moment is read again, never replaced by an older one', async (t) => {
    const r = rig(t);
    const main = path.join(r.appDir, 'sandboxes.json');
    const its = path.join(r.childApp, 'sandboxes.json');
    fs.writeFileSync(main, '[{"id":"now","path":"/sb/now"}]');
    fs.writeFileSync(`${main}.1`, '[{"id":"old","path":"/sb/old"}]');
    const { readFileSync } = fs;
    let locked = true;
    t.after(() => void Object.assign(fs, { readFileSync }));
    Object.assign(fs, {
      readFileSync: (f: string, ...x: []) => {
        if (locked && f === main) throw Object.assign(new Error('EBUSY: made up'), { code: 'EBUSY' });
        return (readFileSync as (...a: unknown[]) => unknown)(f, ...x);
      },
    });
    await r.assign();
    await r.waits();
    assert.ok(!r.o.seen.includes('child starts'));
    locked = false;
    await r.until(() => r.o.seen.includes('child starts'));
    assert.deepEqual(JSON.parse(fs.readFileSync(its, 'utf8')), [{ id: 'now', path: '/sb/now' }]);
  });

  it('the list of sandboxes is on disk before it changes hands, either way, and an older one of the child is never read', async (t) => {
    const r = rig(t);
    const list = (...ids: string[]) => ids.map((id) => ({ id, path: `/sb/${id}` }));
    const [main, its] = [r.appDir, r.childApp].map((d) => path.join(d, 'sandboxes.json')) as [string, string];
    fs.writeFileSync(main, JSON.stringify(list('alpha', 'beta')));
    fs.mkdirSync(r.childApp, { recursive: true });
    for (const f of [its, `${its}.1`, `${its}.2`, `${its}.3`]) fs.writeFileSync(f, JSON.stringify(list('old')));
    const synced: string[] = [];
    const names = new Map<number, string>();
    const { openSync, fsyncSync } = fs;
    t.after(() => void Object.assign(fs, { openSync, fsyncSync }));
    Object.assign(fs, {
      openSync: (f: string, ...x: [string]) => {
        const fd = openSync(f, ...x);
        names.set(fd, String(f));
        return fd;
      },
      fsyncSync: (fd: number) => {
        synced.push(names.get(fd) ?? '');
        fsyncSync(fd);
      },
    });
    await r.assign();
    assert.ok(synced.some((f) => f.startsWith(its)), 'synced for the child');
    assert.deepEqual(JSON.parse(fs.readFileSync(its, 'utf8')), list('alpha', 'beta'));
    for (const k of [1, 2, 3]) assert.ok(!fs.existsSync(`${its}.${k}`), `the older list ${k} is gone`);
    fs.writeFileSync(its, JSON.stringify(list('alpha', 'beta', 'gamma')));
    synced.length = 0;
    await r.gone();
    assert.ok(synced.some((f) => f.startsWith(main)), 'synced for the main daemon');
    assert.deepEqual(JSON.parse(fs.readFileSync(main, 'utf8')), list('alpha', 'beta', 'gamma'));
  });

  it('a damaged list of children: the copy is read; with neither, the sandboxes are left alone until it can be', async (t) => {
    const r = rig(t);
    await r.assign();
    const file = childrenFile(r.appDir);
    const good = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '');
    assert.equal(readChildren(file)[0].handedOver, true);
    fs.writeFileSync(childrenCopy(file), '');
    r.o.seen.length = 0;
    const next = r.make();
    t.after(() => next.stopAll());
    await next.start();
    assert.deepEqual(r.o.seen, ['parent yields']);
    assert.equal(next.hasFullProfile(), true);
    assert.ok(peerView(next.sharedRootPeers()).silent);
    await assert.rejects(next.unassign('final-factory'), /cannot be read/);
    fs.writeFileSync(file, good);
    await r.until(() => next.sandboxOwner() === 'final-factory');
    assert.deepEqual(r.o.seen, ['parent yields', 'parent yields', 'child starts']);
    fs.writeFileSync(file, '');
    r.o.seen.length = 0;
    const third = r.make();
    t.after(() => third.stopAll());
    await third.start();
    fs.writeFileSync(file, '[]');
    await r.until(() => !third.hasFullProfile());
    assert.deepEqual(r.o.seen, ['parent yields', 'parent takes back']);
  });
});

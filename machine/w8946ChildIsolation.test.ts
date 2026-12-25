import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Admission, startAdmissionServer, reportToParentFull } from './childAdmission.ts';
import { DAEMON_SCOPE_ENV, LeftoverReaper, envFrom, macEnvLine, winEnvScript } from './leftovers.ts';
import { READ_BACK, noReadUpTargets } from './lowIntegrity.ts';
import { childExtraReadBack, readFenceProbeTargets } from './readFence.ts';
import { SelfUpdater } from './selfUpdate.ts';
import { readLockArgs } from './writeLock.ts';
import { seatbeltProfile } from '../server/workerFence.ts';
import { FENCE_READ_ALLOW } from '../server/daemonReads.ts';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('w8946 PR 5: Machine child isolation, fences across shared root, and control channel', () => {
  it('LeftoverReaper respects FF_DAEMON_SCOPE and sparedSessions on a shared root', async () => {
    assert.equal(envFrom([`${DAEMON_SCOPE_ENV}=final-factory`, 'FF_SESSION_ID=s1']).scope, 'final-factory');
    assert.equal(macEnvLine('1234 node app.js FF_SESSION_ID=s1 FF_DAEMON_SCOPE=hub')?.env.scope, 'hub');
    assert.match(winEnvScript([1234]), /FF_DAEMON_SCOPE/);

    const root = '/home/u/ffw';
    const ended: number[] = [];
    const now = Date.now();
    let clock = now;
    const reaper = new LeftoverReaper({
      platform: 'linux',
      machineId: 'biscuit',
      root,
      scope: 'hub',
      sparedSessions: () => new Set(['ff-envless-1']),
      procs: async () => [
        { pid: 1001, ppid: 1, cmd: 'ffmpeg -f x11grab -i :99 out.mp4' },
        { pid: 1002, ppid: 1, cmd: 'ffmpeg -f x11grab -i :98 out.mp4' },
        { pid: 1003, ppid: 1, cmd: `ffmpeg -i ${root}/tmp/ffa-ff-envless-1/in.mp4 out.mp4` },
      ],
      envOf: async () =>
        new Map([
          [1001, { session: 's-ff', machine: 'biscuit', root, scope: 'final-factory' }],
          [1002, { session: 's-hub', machine: 'biscuit', root, scope: 'hub' }],
        ]),
      inspect: async (pids) => pids.map((pid) => ({ pid, startedAt: now - 600_000 })),
      sessionLive: () => false,
      sessionKnown: () => true,
      resumable: () => false,
      movedRequests: () => [],
      wakeAt: () => undefined,
      holdsTicket: () => false,
      liveSandboxes: () => new Set(),
      ready: () => true,
      slotRoots: () => [],
      tempRoot: () => `${root}/tmp`,
      leases: () => [],
      host: 'biscuit',
      protectedPaths: () => [],
      places: () => [],
      self: () => [99999],
      kill: async (pid: number) => {
        ended.push(pid);
        return undefined;
      },
      exists: () => false,
      remove: () => {},
      sleep: async () => {},
      onEvent: () => {},
      log: () => {},
      now: () => clock,
    });

    // First tick notes stopped sessions; advance clock > 2 min (DONE_GRACE_MS) and tick again
    await reaper.tick();
    clock = now + 5 * 60_000;
    await reaper.tick();

    // Only hub-scoped pid 1002 is reaped (SIGTERM + SIGKILL); final-factory pid 1001 and spared env-less pid 1003 are untouched!
    assert.deepEqual([...new Set(ended)], [1002]);
  });

  it('SelfUpdater with disabled: true never offers selfUpdate and refuses self_update / daemon_control', async () => {
    const dir = tmpDir('ff-w8946-selfup-');
    try {
      fs.writeFileSync(path.join(dir, 'root.json'), JSON.stringify({ service: 'fff-daemon', root: dir }));
      const sent: any[] = [];
      const su = new SelfUpdater({
        root: dir,
        appDir: path.join(dir, 'daemon'),
        disabled: true,
        portalUrl: () => 'http://127.0.0.1:8787',
        token: 'tok',
        send: (m) => {
          sent.push(m);
          return true;
        },
        exit: () => {},
        log: () => {},
      });
      assert.equal(su.offered(), false);
      await su.onSelfUpdate({ type: 'self_update', id: 'u1', commit: 'a'.repeat(40) } as any);
      assert.equal(sent[0].ok, false);
      assert.match(sent[0].error, /child daemons/);
      await su.onControl({ type: 'daemon_control', id: 'c1', action: 'restart' } as any);
      assert.equal(sent[1].ok, false);
      assert.match(sent[1].error, /child daemons/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Read/Write fences across shared root allow codeAppDir/app and deny child/parent secrets on all 3 OSes', () => {
    const root = '/home/u/ffw';
    const parentApp = '/home/u/ffw/daemon';
    const childApp = '/home/u/ff-final-factory/daemon';
    const childSecrets = '/home/u/ff-final-factory/secrets';

    // Linux Landlock readLockArgs. It resolves with the host's path (a drive letter and backslashes on the Windows
    // runner), so the expected paths are resolved the same way, as readFenceGaps.test.ts does.
    const r = (p: string) => path.resolve(p);
    const lockArgs = readLockArgs({ root, appDir: childApp, codeAppDir: parentApp, noRead: [r(childSecrets)] });
    assert.ok(lockArgs.includes(path.join(r(parentApp), 'app')), 'Linux readLockArgs gives back codeAppDir/app');
    assert.ok(lockArgs.includes(path.join(r(parentApp), 'code')), 'Linux readLockArgs gives back codeAppDir/code');
    assert.ok(lockArgs.includes(r(childApp)), 'Linux readLockArgs closes childApp');
    assert.ok(lockArgs.includes(r(parentApp)), 'Linux readLockArgs closes parent daemon');

    // macOS Seatbelt profile
    const sb = seatbeltProfile({
      kind: 'seatbelt',
      root,
      appDir: childApp,
      codeAppDir: parentApp,
      secretsDirs: [childSecrets],
      home: '/Users/u',
      darwinTemp: '/var/folders/x/T',
      darwinCache: '/var/folders/x/C',
    });
    assert.match(sb, new RegExp(`\\(subpath "${parentApp}/app"\\)`));
    assert.match(sb, new RegExp(`\\(subpath "${childApp}"\\)`));

    // Read fence probe targets check codeAppDir/app/machine/ghApp.ts
    const targets = readFenceProbeTargets({
      root,
      appDir: childApp,
      codeAppDir: parentApp,
      secrets: [childSecrets],
      allowBack: FENCE_READ_ALLOW,
      exists: () => true,
      linux: false,
    });
    assert.ok(targets.open.includes(path.join(parentApp, 'app', 'machine', 'ghApp.ts')));
    assert.ok(targets.closed.includes(path.join(childApp, 'daemon.json')));

    // Windows noReadUpTargets includes childAppDirs as NWNR and their FENCE_READ_ALLOW + childExtraReadBack as READ_BACK
    const winRoot = 'V:\\ffw';
    const winParent = 'V:\\ffw\\daemon';
    const winChild = 'V:\\ff-final-factory\\daemon';
    const winTargets = noReadUpTargets({
      root: winRoot,
      appDir: winParent,
      childAppDirs: [winChild],
      allowBack: ['logs', 'rpc'],
      extraBack: childExtraReadBack([winChild], path.win32),
      stat: () => 'dir',
      path: path.win32,
    });
    assert.ok(winTargets.some((t) => t.path === winChild && t.sddl.includes('NWNR')));
    assert.ok(winTargets.some((t) => t.path === 'V:\\ff-final-factory\\daemon\\logs' && t.sddl === READ_BACK.dir));
    assert.ok(winTargets.some((t) => t.path === 'V:\\ff-final-factory\\daemon\\bench.queue' && t.sddl === READ_BACK.dir));
    assert.ok(winTargets.some((t) => t.path === 'V:\\ff-final-factory\\daemon\\gh-app\\sessions' && t.sddl === READ_BACK.dir));
  });

  it('Admission server returns paused, devDriveHold, and hubSessions in /report and blocks starts on devDriveHold', async () => {
    const dir = tmpDir('ff-w8946-admit-');
    const admission = new Admission();
    admission.set('final-factory', { cap: 4, reserve: 1 });
    let lastReport: any;
    const srv = await startAdmissionServer({
      admission,
      projectOf: (t) => (t === 'secret-tok' ? 'final-factory' : undefined),
      holds: () => ({ total: 4, parentUsed: 0, devDriveHold: 'growing V:' }),
      reported: (_p, r) => {
        lastReport = r;
      },
      reportReply: () => ({
        paused: { paused: true, reason: 'person' },
        devDriveHold: true,
        hubSessions: ['hub-s1', 'hub-s2'],
      }),
      log: () => {},
    });
    try {
      const chFile = path.join(dir, 'parent-admission.json');
      fs.writeFileSync(chFile, JSON.stringify({ url: srv.url, token: 'secret-tok' }));

      const reply = await reportToParentFull(chFile, { counted: ['ff-1'], linked: true, idleForGrow: true, unityEditors: 0 });
      assert.equal(reply?.ok, true);
      assert.deepEqual(reply?.paused, { paused: true, reason: 'person' });
      assert.equal(reply?.devDriveHold, true);
      assert.deepEqual(reply?.hubSessions, ['hub-s1', 'hub-s2']);
      assert.equal(lastReport.idleForGrow, true);
      assert.equal(lastReport.unityEditors, 0);

      // Admission refuses new starts when devDriveHold is set
      const why = admission.admit('final-factory', 'ff-2', { total: 4, parentUsed: 0, devDriveHold: 'growing V:' }, Date.now());
      assert.match(why ?? '', /growing its Dev Drive/);
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

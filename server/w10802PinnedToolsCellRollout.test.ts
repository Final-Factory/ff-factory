import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { childConfig } from '../machine/childDaemons.ts';
import type { DaemonConfig } from '../machine/daemon.ts';
import { pinnedAgy, pinnedGh, pinnedGitleaks, pinnedShellcheck, pinnedToolLookup, pinnedUv } from '../machine/sharedCaches.ts';
import { DAEMON_AGY_FOLDER, DAEMON_GH_FOLDER, DAEMON_GITLEAKS_FOLDER, DAEMON_SHELLCHECK_FOLDER, DAEMON_UV_FOLDER } from './uvGhPin.ts';
import { CELL_MACHINE_UPDATES_FILE, CellMachineUpdates, DEFAULT_MAX_WAIT_MS, type CellMachineUpdateSnapshot } from './cellMachineUpdate.ts';
import { MachineRollout, ROLLOUT_LIMITS, VERIFIED_FILE } from './machineRollout.ts';
import { MachineManager } from './machines.ts';
import { Store } from './store.ts';
import type { Config } from './config.ts';
import type { LinkUpdateReport } from './machineProtocol.ts';
import { syncWindowsPinnedTools } from '../scripts/worker/worker.ts';

const SHA_OLD = '1111111111111111111111111111111111111111';
const SHA_NEW = '2222222222222222222222222222222222222222';

const mkTmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const makeLinkReport = (overrides: Partial<LinkUpdateReport> = {}): LinkUpdateReport => ({
  id: 'job-1',
  form: 'update',
  commit: SHA_NEW,
  ok: true,
  exit: 0,
  before: SHA_OLD,
  after: SHA_NEW,
  log: 'After: daemon 222222222222 (was 111111111111).\nSettings: none changed (every setting carried).',
  at: new Date().toISOString(),
  ...overrides,
});

test('w10802 (a): pinnedToolLookup picks up agy placed after daemon startup within 60 s without restart', () => {
  let clock = 1_000;
  let placed: string | undefined;
  let probes = 0;
  const hits: { found: string; wasMiss: boolean }[] = [];
  const misses: string[] = [];

  const lookup = pinnedToolLookup<string>(
    (why) => {
      probes++;
      if (!placed) {
        why('no file at /ffw/daemon/agy/bin/agy');
        return undefined;
      }
      return placed;
    },
    {
      now: () => clock,
      recheckMs: 60_000,
      onHit: (found, wasMiss) => hits.push({ found, wasMiss }),
      onFirstMiss: (why) => misses.push(why),
    },
  );

  // Initial check at startup misses and logs once.
  assert.equal(lookup(), undefined);
  assert.equal(probes, 1);
  assert.equal(misses.length, 1);
  assert.equal(hits.length, 0);

  // Within 60 s, the miss is cached (no re-probe).
  clock += 30_000;
  assert.equal(lookup(), undefined);
  assert.equal(probes, 1);

  // At 60 s, still missing: re-probes, does NOT spam onFirstMiss again.
  clock += 30_000;
  assert.equal(lookup(), undefined);
  assert.equal(probes, 2);
  assert.equal(misses.length, 1);

  // Place agy on disk; within 60 s of the last miss it waits, then at 60 s it picks it up without restart.
  placed = '/ffw/daemon/agy-1.5.30/bin/agy';
  clock += 59_999;
  assert.equal(lookup(), undefined);
  assert.equal(probes, 2);

  clock += 1;
  assert.equal(lookup(), placed);
  assert.equal(probes, 3);
  assert.deepEqual(hits, [{ found: placed, wasMiss: true }]);

  // Once found, it stays memoized without re-probing.
  clock += 300_000;
  assert.equal(lookup(), placed);
  assert.equal(probes, 3);
});

test('w10802 (b): light child daemon resolves parent pinnedAgy, pinnedGh, pinnedUv, pinnedShellcheck, pinnedGitleaks on Windows, macOS, and Linux', () => {
  // 1. childConfig records parentRoot and parentAppDir from parent daemon config.
  const parentWin = {
    portalUrl: 'https://hub.example.ts.net',
    id: 'beast',
    token: 'secret',
    root: 'F:\\ffw',
    appDir: 'F:\\ffw\\daemon',
    repoPath: 'F:\\ffw\\repo',
  } as DaemonConfig;
  const childWin = childConfig(parentWin, 'lens-scout', 2, 'F:\\ff-lens-scout', 'F:\\ffw\\daemon');
  assert.equal(childWin.root, 'F:\\ff-lens-scout');
  assert.equal(childWin.parentRoot, 'F:\\ffw');
  assert.equal(childWin.parentAppDir, 'F:\\ffw\\daemon');

  // 2. Windows: child root has no tools; falls back to parentRoot (<parentRoot>\tools\<name>).
  const winReady = (wantRoot: string) => (r: string) => (r === wantRoot ? { ok: true, why: '' } : { ok: false, why: `no tools in ${r}` });
  assert.equal(
    pinnedAgy('F:\\ff-lens-scout', 'F:\\ff-lens-scout\\daemon', 'win32', { parentRoot: 'F:\\ffw', ready: winReady('F:\\ffw') }),
    path.win32.join('F:\\ffw', 'tools', 'agy', 'bin', 'agy.exe'),
  );
  assert.equal(
    pinnedGh('F:\\ff-lens-scout', 'F:\\ff-lens-scout\\daemon', 'win32', { parentRoot: 'F:\\ffw', ready: winReady('F:\\ffw') }),
    path.win32.join('F:\\ffw', 'tools', 'gh', 'bin', 'gh.exe'),
  );
  assert.deepEqual(
    pinnedUv('F:\\ff-lens-scout', 'F:\\ff-lens-scout\\daemon', 'win32', { parentRoot: 'F:\\ffw', ready: winReady('F:\\ffw') }),
    { uv: path.win32.join('F:\\ffw', 'tools', 'uv', 'uv.exe'), uvx: path.win32.join('F:\\ffw', 'tools', 'uv', 'uvx.exe') },
  );
  assert.equal(
    pinnedShellcheck('F:\\ff-lens-scout', 'F:\\ff-lens-scout\\daemon', 'win32', { parentRoot: 'F:\\ffw', ready: winReady('F:\\ffw') }),
    path.win32.join('F:\\ffw', 'tools', 'shellcheck', 'bin', 'shellcheck.exe'),
  );
  assert.equal(
    pinnedGitleaks('F:\\ff-lens-scout', 'F:\\ff-lens-scout\\daemon', 'win32', { parentRoot: 'F:\\ffw', ready: winReady('F:\\ffw') }),
    path.win32.join('F:\\ffw', 'tools', 'gitleaks', 'bin', 'gitleaks.exe'),
  );

  // 3. macOS and Linux: child appDir has no pinned folders; falls back to parentAppDir (codeAppDir).
  for (const plat of ['darwin', 'linux'] as const) {
    const parentApp = '/home/user/ffw/daemon';
    const childApp = '/home/user/ff-lens-scout/daemon';
    const existing = new Set([
      path.join(parentApp, DAEMON_AGY_FOLDER, 'bin', 'agy'),
      path.join(parentApp, DAEMON_GH_FOLDER, 'bin', 'gh'),
      path.join(parentApp, DAEMON_UV_FOLDER, 'uv'),
      path.join(parentApp, DAEMON_UV_FOLDER, 'uvx'),
      path.join(parentApp, DAEMON_SHELLCHECK_FOLDER, 'bin', 'shellcheck'),
      path.join(parentApp, DAEMON_GITLEAKS_FOLDER, 'bin', 'gitleaks'),
    ]);
    const isFile = (p: string) => existing.has(p);
    assert.equal(pinnedAgy('/home/user/ff-lens-scout', childApp, plat, { parentAppDir: parentApp, isFile }), path.join(parentApp, DAEMON_AGY_FOLDER, 'bin', 'agy'));
    assert.equal(pinnedGh('/home/user/ff-lens-scout', childApp, plat, { parentAppDir: parentApp, isFile }), path.join(parentApp, DAEMON_GH_FOLDER, 'bin', 'gh'));
    assert.deepEqual(pinnedUv('/home/user/ff-lens-scout', childApp, plat, { parentAppDir: parentApp, isFile }), {
      uv: path.join(parentApp, DAEMON_UV_FOLDER, 'uv'),
      uvx: path.join(parentApp, DAEMON_UV_FOLDER, 'uvx'),
    });
    assert.equal(pinnedShellcheck('/home/user/ff-lens-scout', childApp, plat, { parentAppDir: parentApp, isFile }), path.join(parentApp, DAEMON_SHELLCHECK_FOLDER, 'bin', 'shellcheck'));
    assert.equal(pinnedGitleaks('/home/user/ff-lens-scout', childApp, plat, { parentAppDir: parentApp, isFile }), path.join(parentApp, DAEMON_GITLEAKS_FOLDER, 'bin', 'gitleaks'));
  }
});

test('w10802 (c): cell MachineRollout updates linked noSsh worker-root on update.verified.json and skips child-managed daemons', async (t) => {
  const dataDir = mkTmp('w10802-rollout-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dataDir, VERIFIED_FILE), JSON.stringify({ sha: SHA_NEW, previous: SHA_OLD, at: new Date().toISOString() }));

  let cassidySha = SHA_OLD;
  const linkCalls: string[] = [];
  const sshCalls: string[] = [];
  const notices: string[] = [];

  const rollout = new MachineRollout({
    dataDir,
    enabled: () => true,
    tools: () => true,
    canary: () => null,
    linkOnly: () => true,
    sleep: async () => undefined,
    host: {
      machines: () => [
        { id: 'cassidy-pc', root: 'E:\\lensffw', platform: 'win32', target: 'cassidy-pc' },
        { id: 'beast', root: 'F:\\ff-lens-scout', platform: 'win32', target: 'beast' },
      ],
      online: () => true,
      hello: () => true,
      daemon: (id) => (id === 'cassidy-pc' ? cassidySha : SHA_OLD),
      outdated: () => undefined,
      agents: () => [],
      liveAtHello: () => new Set(),
      ssh: async (target, remote) => {
        sshCalls.push(`${target}:${remote}`);
        throw new Error('ssh must never be called in cell linkOnly / noSsh mode');
      },
      link: (id) => id === 'cassidy-pc',
      noSsh: (id) => id === 'cassidy-pc',
      childManaged: (id) => id === 'beast',
      linkUpdate: async (id, form, commit) => {
        linkCalls.push(`${id}:${form}:${commit.slice(0, 7)}`);
        if (form === 'update') {
          cassidySha = commit;
          return makeLinkReport({ commit, after: commit });
        }
        return makeLinkReport({ form: 'tools', commit, log: 'Agent tools before: ff-agents 1.0.0\nAgent tools after: ff-agents 1.0.1\nWARNING: Windows Firewall rule missing' });
      },
      tell: (_person, text) => notices.push(text),
      requesterOf: () => undefined,
    },
  });

  await rollout.tick();
  await rollout.idle();
  rollout.close();

  assert.deepEqual(sshCalls, [], 'no ssh calls in cell linkOnly / noSsh mode (not even for Windows Firewall warnings)');
  assert.deepEqual(linkCalls, [`cassidy-pc:update:${SHA_NEW.slice(0, 7)}`, `cassidy-pc:tools:${SHA_NEW.slice(0, 7)}`]);
  assert.equal(rollout.state.machines['cassidy-pc']?.status, 'ok');
  assert.equal(rollout.state.machines['cassidy-pc']?.tools?.status, 'ok');
  assert.equal(rollout.state.machines['beast']?.status, 'skipped');
  assert.match(rollout.state.machines['beast']?.note ?? '', /child daemon/);
  assert.equal(fs.existsSync(path.join(dataDir, VERIFIED_FILE)), false, 'update.verified.json consumed');
  assert.ok(notices.length >= 1, 'rollout report sent');
});

test('w10802 (d): redeployMachine refuses worker-root installs with an explicit actionable error instead of silent no-op', (t) => {
  const dataDir = mkTmp('w10802-redeploy-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const cfg = { dataDir, publicUrl: 'https://hub.example.ts.net', machines: {} } as unknown as Config;
  const store = new Store(dataDir);
  const mm = new MachineManager(cfg, store, {} as never);

  store.putMachine({
    id: 'cassidy-pc',
    host: 'cassidy-pc',
    purpose: 'worker',
    status: 'ready',
    repoPath: 'E:\\lensffw\\repo',
    home: 'C:\\Users\\cassidy',
    portalUrl: 'https://hub.example.ts.net/p/lens-scout',
    root: 'E:\\lensffw',
    noSsh: true,
    online: true,
    sessionIds: [],
    createdAt: new Date().toISOString(),
  });

  assert.throws(
    () => mm.redeployMachine('cassidy-pc', false),
    /worker root install.*cannot be redeployed over ssh via \/redeploy.*daemon's link/i,
  );
  assert.throws(() => mm.redeployMachine('missing-pc', false), /no machine "missing-pc"/);

  // deployMachine still allows updating worker-root settings (add_machine / setRootSettings).
  const updated = mm.deployMachine({ id: 'cassidy-pc', purpose: 'lens-scout worker' });
  assert.equal(updated.purpose, 'lens-scout worker');
});

test('w10802 (e): CellMachineUpdates persists finished jobs across cell restart, marks in-flight jobs failed, and matches ROLLOUT_LIMITS.toolsLinkMs', async (t) => {
  assert.equal(DEFAULT_MAX_WAIT_MS, ROLLOUT_LIMITS.toolsLinkMs);

  const dataDir = mkTmp('w10802-cell-persist-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  let resolveInFlight!: (r: LinkUpdateReport) => void;
  const mkRunner = (linkUpdate: () => Promise<LinkUpdateReport>) =>
    new CellMachineUpdates({
      project: 'lens-scout',
      dataDir,
      machine: (id) => ({ id, root: 'E:\\lensffw', platform: 'win32' }),
      canLink: () => true,
      isOnline: () => true,
      linkUpdate,
      linkTools: async () => makeLinkReport({ form: 'tools' }),
      linkRestart: async () => undefined,
      log: () => undefined,
      sleep: async () => undefined,
    });

  // Start one job that finishes, and one that is still in-flight when the cell restarts.
  const r1 = mkRunner(async () => makeLinkReport());
  const doneStart = r1.start({ machine: 'cassidy-pc', tools: false });
  assert.equal(doneStart.status, 200);
  const doneId = doneStart.body.jobId as string;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((r1.status({ jobId: doneId }).body as unknown as CellMachineUpdateSnapshot).done, true);

  const r2 = mkRunner(() => new Promise<LinkUpdateReport>((res) => { resolveInFlight = res; }));
  const inflightStart = r2.start({ machine: 'other-pc', tools: false });
  assert.equal(inflightStart.status, 200);
  const inflightId = inflightStart.body.jobId as string;
  assert.ok(fs.existsSync(path.join(dataDir, CELL_MACHINE_UPDATES_FILE)));

  // Simulate cell restart: new CellMachineUpdates loads persisted jobs.
  const r3 = mkRunner(async () => makeLinkReport());
  const persistedDone = r3.status({ jobId: doneId });
  assert.equal(persistedDone.status, 200);
  assert.equal((persistedDone.body as unknown as CellMachineUpdateSnapshot).status, 'ok');

  const persistedInflight = r3.status({ jobId: inflightId });
  assert.equal(persistedInflight.status, 200);
  const snap = persistedInflight.body as unknown as CellMachineUpdateSnapshot;
  assert.equal(snap.done, true);
  assert.equal(snap.status, 'failed');
  assert.match(snap.error ?? '', /cell restarted/i);

  // Clean up dangling promise from r2.
  resolveInFlight(makeLinkReport());
});

test('w10802 (f): syncWindowsPinnedTools is a no-op on non-Windows and never throws on tool failure', async () => {
  const said: string[] = [];
  await syncWindowsPinnedTools('/tmp/fake-root', {
    platform: 'linux',
    say: (s) => said.push(s),
    exec: async () => ({ code: 1, stdout: '', stderr: 'should not run' }),
  });
  assert.deepEqual(said, []);
});

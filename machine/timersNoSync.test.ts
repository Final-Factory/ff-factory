/**
 * w11816: no repeating timer of the daemon makes a sync file call or starts a sync child process on its event loop. A slow
 * disk then holds every agent, terminal and heartbeat of the machine (r1213). The daemon runs here as on Windows, on every OS
 * CI has, so the timers that start only there are covered too; each timer runs once with every `...Sync` of node:fs and
 * node:child_process watched. What a check thread (server/startChecksThread.ts) calls is off the loop and not seen here.
 *
 * It fails on a sync call that is not in KNOWN. Make it async or a check-thread op; add to KNOWN only with a reason. A named
 * timer that does not start here must be in NOT_STARTED with why, so a new one cannot go unlooked at.
 */
import { platformIs } from './winTestKit.ts';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import type { Config } from '../server/config.ts';

/** "function file" among the call's three nearest frames → why it may stay. All of these run on every OS, none is Windows-only. */
const KNOWN: Record<string, string> = {
  'writeClosedFile machine/benchTurn.ts': 'the closed file must be on disk before the turn starts; written only when the turn changes',
  'Daemon.hasFfuSlots machine/daemon.ts': 'one existsSync of the ffu slots folder, before each clean-up is due (follow-up)',
  'playerSlotRoots server/ownLeftovers.ts': 'the player slots, read as the leftover reaper decides what to end (follow-up)',
  'installOf machine/selfUpdate.ts': 'the install record, once per update offer (follow-up)',
  'keepRootJson machine/selfUpdate.ts': 'root.json, once per update offer (follow-up)',
  'LightFolders.read machine/lightFolders.ts': 'the light folders, read right before one is handed out or judged free (follow-up)',
  'hostFolders machine/agentHost.ts': "HostFolderList's fallback when its list, kept off the loop, is over a minute old",
  'workersNoted machine/sandboxWorkers.ts': "a sandbox's worker notes, read right before it is judged free (follow-up)",
  'runningNights machine/switchHolds.ts': 'the running nightlies, read right before a branch switch is allowed (follow-up)',
  'readFfuSlotsReport machine/ffuSlots.ts': "the ffu slots' report, one small file (follow-up)",
  'dropRetiredSlots machine/ffuSlots.ts': 'the retired ffu slots, once per report (follow-up)',
};

const LATER = 'a timeout that runs once, not a repeating timer';
const OTHER_OS = 'not started on Windows, or only beside a CI runner on another OS';
const SERVICE = "needs this machine's own runners, licence, Steam or root service, which a test never touches";
const PROJECT = "only in a project's own daemon, under a parent";
const NOT_STARTED: Record<string, string> = {
  'licenseHeal.first': LATER, 'noCiRunners.first': LATER, 'playersLeaseSweep.first': LATER, 'portalSshAudit.first': LATER,
  'runnerListenerHeal.first': LATER, 'runnerPlace.first': LATER, 'runnerStart.first': LATER, readToolsAgain: LATER,
  'licenseHeal.tick': OTHER_OS, 'ciFirst.tick': OTHER_OS,
  'abandonedGit.tick': SERVICE, 'ciRunnerScale.tick': SERVICE, 'compileBreaker.tick': SERVICE, 'noCiRunners.tick': SERVICE,
  'runnerCache.tick': SERVICE, 'runnerEnv.tick': SERVICE, 'runnerListenerHeal.tick': SERVICE, 'runnerPriority.tick': SERVICE,
  'steamClient.tick': SERVICE, 'procsBroker.tick': SERVICE, 'diskUsage.tick': SERVICE, recordUsageSample: SERVICE,
  parentReport: PROJECT, recheckProjectTools: PROJECT, fillProjectPlugins: PROJECT, readBackWatch: PROJECT,
  'hostWatch.tick': 'needs agent hosts, off in a test machine', 'maxTail.poll': "reads a person's Max chat, off in tests",
  playersLeaseSweep: 'needs the players broker service (every OS)', trayState: 'needs the tray icon; it only sends a line to it',
  strayServerWatch: 'ends other processes; it reads the process list only', strayLowServers: 'ends other processes; it reads the process list only',
  loginRelabel: 'relabels real logins; machine/loginsOffLoop tests hold it off the loop (w11807)',
  'winCiFirst.held': 'reads what ticketLook keeps', 'winCiFirst.tick': 'its one disk read, the live hosts, is the test below',
  'readLog.tick': 'its one disk read, the live hosts, is the test below', portalSshAudit: 'the test below runs its read',
};

const inTimer = new AsyncLocalStorage<string>();
const found = new Map<string, string>(); // what it says → its three nearest frames
let watching = false;
/** Our own frames of a stack, "function file" each, on any OS. */
const framesOf = (stack = ''): string[] =>
  stack.split('\n').slice(1).flatMap((l) => {
    const m = /^\s*at (?:async )?(?:(.+?) \()?(?:file:\/\/)?.*[\\/](machine|server)[\\/]([\w.-]+\.ts):\d+:\d+\)?$/.exec(l);
    return m && !/TestKit|\.test\.ts|testMachine/.test(m[3]!) ? [`${(m[1] ?? '').replace(/ \[as .*/, '')} ${m[2]}/${m[3]}`.trim()] : [];
  });
for (const mod of [fs, cp] as unknown as Record<string, unknown>[])
  for (const name of Object.keys(mod)) {
    const real = mod[name];
    if (!name.endsWith('Sync') || typeof real !== 'function') continue;
    mod[name] = Object.assign(function (this: unknown, ...a: unknown[]) {
      const timer = watching ? inTimer.getStore() : undefined;
      if (timer) {
        const was = Error.stackTraceLimit;
        Error.stackTraceLimit = 30;
        const frames = framesOf(new Error().stack);
        Error.stackTraceLimit = was;
        found.set(`${timer}: ${name} in ${frames.slice(0, 6).join(' < ')}`, frames.slice(0, 3).join('\n'));
      }
      return (real as (...x: unknown[]) => unknown).apply(this, a);
    }, real);
  }
syncBuiltinESMExports();

const timers: { at: string; fn: () => void }[] = [];
const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
  const at = framesOf(new Error().stack)[0];
  if (at) timers.push({ at, fn });
  return realInterval(fn, ms, ...rest);
}) as typeof setInterval;

const unknownCalls = () => [...found].filter(([, near]) => !near.split('\n').some((f) => Object.hasOwn(KNOWN, f))).map(([say]) => say);
/** Runs `f` as a timer's body would be, and answers every sync call it made. */
async function watched(name: string, f: () => Promise<unknown>): Promise<string[]> {
  found.clear();
  watching = true;
  try {
    await inTimer.run(name, f);
  } finally {
    watching = false;
  }
  return [...found.keys()];
}

test('w11816: no repeating timer of a Windows daemon makes a sync file call on the event loop', async (t) => {
  const { Daemon } = await import('./daemon.ts');
  const { DAEMON_TIMER_POLICIES } = await import('./pauseTimers.ts');
  const { createTestMachine } = await import('../server/testMachine.ts');
  const { MachineManager } = await import('../server/machines.ts');
  const { SessionManager } = await import('../server/sessions.ts');
  const { Store } = await import('../server/store.ts');
  const { tmpDir } = await import('../server/testTmp.ts');

  const names = new Map<unknown, string>();
  const proto = Daemon.prototype as unknown as { timerFn(name: string, f: unknown): unknown };
  const timerFn = proto.timerFn;
  proto.timerFn = function (name, f) {
    const g = timerFn.call(this, name, f);
    names.set(g, name);
    return g;
  };
  t.after(() => void (proto.timerFn = timerFn));

  const dir = tmpDir('timers-', t);
  const cfg = {
    dataDir: dir, repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') }, defaultBase: 'develop', models: ['opus'], defaultModel: 'opus', protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 }, orchestrator: { model: 'opus', effort: 'low' }, worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const mm = new MachineManager(cfg, store, new SessionManager(cfg, store));
  platformIs(); // the test machine's own git and folders are this OS's
  const m = await createTestMachine({ sandboxes: ['a'], config: (root) => ({ root, workerIntegrity: 'low', ownTemp: 'on', ownTempRoot: 'on' }) });
  t.after(() => m.stop());
  platformIs('win32');
  t.after(() => platformIs());
  await m.connect(mm);
  // What only a real Windows machine starts, its probes and locks on this machine's temporary root.
  const d = m.daemon as unknown as Record<string, (...a: unknown[]) => unknown> & { realRun: boolean; tempRootLock: () => { mode: string } };
  d.tempRootLock = () => ({ mode: 'on' });
  d.realRun = true;
  for (const start of ['startOwnTemp', 'startSandboxRootAudit', 'startFfuSlotsAudit']) d[start]!();
  d.realRun = false;

  const mine = timers.map((x) => ({ ...x, name: names.get(x.fn) ?? x.at })).filter((x) => !/server\/(sessions|machines)\.ts$/.test(x.at)); // the portal's own
  found.clear();
  watching = true;
  for (const x of mine) inTimer.run(x.name, () => x.fn());
  await new Promise((r) => setTimeout(r, 6000)); // each timer's async rest too
  watching = false;

  const ran = new Set(mine.map((x) => x.name));
  for (const name of ['sandboxRootAudit', 'ffuSlotsAudit', 'ownTempRemake', 'tempAudit', 'ensureBashTmp']) assert.ok(ran.has(name), `${name}, a Windows-only timer, ran`);
  assert.deepEqual(unknownCalls(), [], 'a sync call holds the whole daemon while the disk is slow: make it async or a check-thread op (server/startChecksThread.ts), or say in KNOWN why it stays');
  assert.deepEqual(Object.keys(DAEMON_TIMER_POLICIES).filter((n) => !ran.has(n) && !Object.hasOwn(NOT_STARTED, n)), [], 'a timer this test does not start: start it here, or say in NOT_STARTED why not');
  assert.deepEqual(Object.keys(NOT_STARTED).filter((n) => !Object.hasOwn(DAEMON_TIMER_POLICIES, n)), [], 'NOT_STARTED names a timer that is gone');
});

test('w11816: the watch sees a sync call, and one after an await', async () => {
  const { hostFolders } = await import('./agentHost.ts');
  const calls = await watched('x', async () => {
    await new Promise((r) => setTimeout(r, 5));
    hostFolders(path.join(process.cwd(), 'no-such-folder'));
  });
  assert.equal(calls.length, 1, calls.join('\n'));
  assert.match(calls[0]!, /^x: readdirSync in hostFolders machine\/agentHost\.ts/);
});

test('w11816: the Windows-only looks a test machine does not start make no sync file call', async (t) => {
  const { tmpDir } = await import('../server/testTmp.ts');
  const { Daemon } = await import('./daemon.ts');
  const { HostFolderList, HostedSession, hostsWithPathDirAsync, hostFiles } = await import('./agentHost.ts');
  const { MachineGuard, realGuardEffects } = await import('./hostGuard.ts');
  const { ensureGitBashTmp, realGitBashTmpDeps } = await import('../server/gitBashTmp.ts');
  const { dropOldToolsShims, toolsShimsDir } = await import('./lowIntegrity.ts');
  const { readPortalSshAudit } = await import('./portalSshAuditRead.ts');
  const root = tmpDir('win-looks-', t);

  // winCiFirst.tick and readLog.tick: the live hosts, with the start their record gives
  const host = path.join(root, 'hosts', 's1');
  fs.mkdirSync(host, { recursive: true });
  const startedAt = '2026-12-28T10:00:00.000Z';
  fs.writeFileSync(hostFiles(host).host, JSON.stringify({ pid: process.pid, startedAt }));
  fs.writeFileSync(hostFiles(host).place, JSON.stringify({ cwd: root, sandbox: 'slot1', path: toolsShimsDir(root) }));
  const hosted = Object.assign(Object.create(HostedSession.prototype) as object, { files: { ...hostFiles(host), dir: host }, liveNow: true });
  const gone = Object.assign(Object.create(HostedSession.prototype) as object, { files: { ...hostFiles(path.join(root, 'none')), dir: root }, liveNow: true });
  const live = (Daemon.prototype as unknown as { liveHosts(): Promise<unknown[]> }).liveHosts;
  let hosts: unknown[] = [];
  assert.deepEqual(await watched('liveHosts', async () => (hosts = await live.call({ hostSessions: new Map([['s1', hosted], ['s2', gone]]) } as never))), []);
  assert.deepEqual(hosts, [{ session: 's1', dir: host, startedAt: Date.parse(startedAt), pid: process.pid }], 'one with no pid is left out');

  // the old shims folder's repeated look
  const list = new HostFolderList(() => path.join(root, 'hosts'));
  let on: string[] = [];
  assert.deepEqual(await watched('dropOldToolsShims', async () => (on = await hostsWithPathDirAsync(await list.refresh(), toolsShimsDir(root)))), []);
  assert.deepEqual(on, ['s1']);
  let asked = 0;
  let answer: ((w: string[]) => void) | undefined;
  const removed: string[] = [];
  const timer = dropOldToolsShims(root, { waits: () => ['s1'], again: () => (asked++, new Promise((r) => (answer = r))), log: () => undefined, everyMs: 2, exists: () => true, remove: (p) => void removed.push(p) });
  t.after(() => clearInterval(timer));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(asked, 1, 'a look that hangs is not started again');
  answer!(['s1']);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(removed, [], 'a host still runs it');
  answer!([]);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(removed, [toolsShimsDir(root)]);

  // Git Bash's /tmp
  const cygpath = path.win32.join('C:\\Git', 'usr', 'bin', 'cygpath.exe');
  const looked: string[] = [];
  const real = realGitBashTmpDeps();
  let made: unknown;
  assert.deepEqual(
    await watched('ensureBashTmp', async () => {
      await real.exists(root);
      await real.mkdir(path.join(root, 'tmp'));
      made = await ensureGitBashTmp({ ...real, platform: 'win32', env: { CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe' }, exists: async (p) => (looked.push(p), p === cygpath), mkdir: async () => undefined, run: async () => ({ code: 0, stdout: 'C:\\t\r\n', stderr: '' }) });
    }),
    [],
  );
  assert.deepEqual([made, looked], [{ dir: 'C:\\t', made: true }, [cygpath, 'C:\\t']]);
  assert.ok(fs.existsSync(path.join(root, 'tmp')));

  // the host guard's poll, with its real disk looks and nothing it could act on
  const vhdx = path.join(root, 'dev.vhdx');
  fs.writeFileSync(vhdx, 'x');
  fs.writeFileSync(path.join(root, 'devdrive.json'), JSON.stringify({ wantGB: 100, maxGB: 100 }));
  const none = () => undefined;
  const guard = new MachineGuard(
    { pollSeconds: 30, warnFreeGB: 0, criticalFreeGB: 0, hysteresisGB: 0, remountMinFreeGB: 0, hostDiskPaths: [root], reapBrowsersAfterHours: 0, reapEveryMinutes: 0, minFreeRamGB: 0, devDriveVhdx: vhdx, devDriveMaxGB: 100 },
    root,
    { ...(await realGuardEffects()), reap: undefined, runners: undefined, runHelper: async () => assert.fail('nothing to mount') },
    { sandboxes: () => [], sessions: () => [], startEditor: async () => none(), stopEditor: async () => none(), interrupt: async () => none(), tell: none, report: none, changed: none, log: none } as never,
  );
  assert.deepEqual(await watched('hostGuard', () => guard.tick()), []);
  assert.equal(guard.health.sandboxRoot, 'ok');
  assert.equal(typeof guard.health.disks[0]?.growthBytes, 'number', 'the VHDX was read');
  assert.equal(await guard.pendingGrow(), undefined);

  // the portal's SSH key audit
  assert.deepEqual(await watched('portalSshAudit', () => readPortalSshAudit({ cfg: { blob: 'AAAA', addrs: [] } as never, root, home: root, platform: 'win32', run: async () => ({ code: 0, stdout: '', stderr: '' }) as never })), []);
});

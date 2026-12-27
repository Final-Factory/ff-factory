import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import {
  MachineManager,
  limitOptions,
  machineForPath,
  mergeSandboxes,
  parseSandboxRef,
  poolSettingsOf,
} from './machines.ts';
import { daemonConfig } from './machineDeploy.ts';
import { describeCleanupItems } from './cleanup.ts';
import { Daemon } from '../machine/daemon.ts';
import { deletable, idleSandboxEditors, librarySource } from '../machine/sandboxes.ts';
import type { Config } from './config.ts';
import { until, repos, deps, pool, ready, FakeAgent, PROBES } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests: the idle-editor stop, deletable folders, Library sources, settings and limits, create and run agents, stale output.
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 * w7770 split Remake, SwitchBranch, UnitySlots out of this one, to keep each file well under the Windows shard's 180 s cap.
 */

test('machine sandboxes: the idle-editor stop and a restarted daemon', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let last = Date.now();
  const { p, running } = pool(r, { idle: 1, activity: () => ({ busy: false, lastActivityMs: last }) });
  await p.create({ id: 'a', branch: 'sandbox/a', base: 'origin/master', seedLibrary: false, startUnity: true });
  await ready(p, 'a');
  await until('editor started', () => running.size === 1);
  await p.tick();
  assert.equal(running.size, 1, 'recent activity');
  last = Date.now() - 5 * 60_000;
  // Started just now counts as activity too; age the start.
  (p as unknown as { unityState: Map<string, { startedAt?: number }> }).unityState.get('a')!.startedAt = last;
  await p.tick();
  assert.equal(running.size, 0, 'idle for longer than idleStopMinutes');

  // A create cut off by a daemon restart reads as an error, not as forever "creating".
  const file = path.join(r.root, 'app', 'sandboxes.json');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  rows[0].status = 'creating';
  fs.writeFileSync(file, JSON.stringify(rows));
  const after = pool(r).p;
  assert.equal(after.list()[0].status, 'error');
  assert.match(after.list()[0].statusDetail ?? '', /interrupted while creating/);
});

// ---------------------------------------------------------------- pure parts

test('machine sandboxes: only a direct child of the root named after it can be deleted, never the main clone', () => {
  assert.equal(deletable('D:\\work\\ffsb\\sb1', 'sb1', 'D:\\work\\ffsb', 'D:\\work\\mainrepo', 'win32'), true);
  assert.equal(deletable('d:/work/FFSB/sb1/', 'sb1', 'D:\\work\\ffsb', 'D:\\work\\mainrepo', 'win32'), true, 'case and slashes on Windows');
  assert.equal(deletable('D:\\work\\ffsb\\sb1\\Library', 'sb1', 'D:\\work\\ffsb', 'D:\\work\\mainrepo', 'win32'), false);
  assert.equal(deletable('D:\\work\\ffsb\\sb2', 'sb1', 'D:\\work\\ffsb', 'D:\\work\\mainrepo', 'win32'), false);
  assert.equal(deletable('D:\\work\\mainrepo', 'mainrepo', 'D:\\work', 'D:\\work\\mainrepo', 'win32'), false, 'the main clone itself');
  assert.equal(deletable('D:\\work\\mainrepo\\sb', 'sb', 'D:\\work\\mainrepo', 'D:\\work\\mainrepo', 'win32'), false, 'inside the main clone');
  assert.equal(deletable('/Users/b/ffsb/sb1', 'sb1', '/Users/b/ffsb', '/Users/b/FinalFactory', 'darwin'), true);
  assert.equal(deletable('/Users/b/FFSB/sb1', 'sb1', '/Users/b/ffsb', '/Users/b/FinalFactory', 'darwin'), false, 'a Mac compares exactly');
});

test('machine sandboxes: where a Library comes from, and which editors are idle', () => {
  const has = (d: string) => d !== '/main' && d !== '/sb/empty';
  assert.equal(librarySource('/x', [], () => true), path.join('/x', 'Library'), "the main clone's first");
  const sbs = [
    { path: '/sb/busy', status: 'ready' as const, editorUp: true },
    { path: '/sb/idle', status: 'ready' as const, editorUp: false },
    { path: '/sb/new', status: 'creating' as const, editorUp: false },
  ];
  assert.equal(librarySource('/main', sbs, has), path.join('/sb/idle', 'Library'), 'a sandbox whose editor is stopped');
  assert.equal(librarySource('/main', [sbs[0]], has), path.join('/sb/busy', 'Library'), 'else any ready one');
  assert.equal(librarySource('/main', [{ path: '/sb/empty', status: 'ready', editorUp: false }], has), undefined);

  const now = 10 * 3_600_000;
  const act = (id: string) => ({ busy: id === 'busy', lastActivityMs: id === 'recent' ? now - 60_000 : 0 });
  const eds = [
    { id: 'old', up: true, startedAt: 0 },
    { id: 'recent', up: true, startedAt: 0 },
    { id: 'busy', up: true, startedAt: 0 },
    { id: 'justStarted', up: true, startedAt: now - 60_000 },
    { id: 'down', up: false },
  ];
  assert.deepEqual(idleSandboxEditors(eds, act, now, 120), ['old']);
  assert.deepEqual(idleSandboxEditors(eds, act, now, 0), [], '0 turns it off');
});

test('machine sandboxes: settings, limits, references and snapshots on the portal', () => {
  assert.equal(poolSettingsOf({}), null, 'no sandbox_root, no sandboxes');
  assert.deepEqual(poolSettingsOf({ sandboxRoot: 'D:\\work\\ffsb' }), { root: 'D:\\work\\ffsb', maxSandboxes: 3, maxAgentsPerSandbox: 2, maxUnity: 2, diskWarnGB: 15, diskCriticalGB: 10 }, 'a new machine with nothing passed: the disk guard defaults to 15/10 GB (w1951)');
  assert.equal(poolSettingsOf({ sandboxRoot: '/x', diskWarnGB: 10 })!.diskCriticalGB, 10, 'critical never above warn');

  assert.deepEqual(limitOptions({ maxSandboxes: 3 }, { maxUnity: 2, maxSandboxes: 1 }), { maxSandboxes: 3, maxAgentsPerSandbox: undefined, maxUnity: 2, diskWarnGB: undefined, diskCriticalGB: undefined, agentLimit: undefined }, 'unset ones are kept');
  assert.throws(() => limitOptions({ maxSandboxes: 0 }, undefined), /maxSandboxes must be a whole number from 1 to 8/);
  assert.throws(() => limitOptions({ diskWarnGB: 10, diskCriticalGB: 20 }, undefined), /disk_critical_gb must not be above disk_warn_gb/);

  assert.deepEqual(parseSandboxRef('lothdesktop/sb1'), { machine: 'lothdesktop', sandbox: 'sb1' });
  assert.deepEqual(parseSandboxRef('LothDesktop/SB 1'), { machine: 'lothdesktop', sandbox: 'sb-1' });
  assert.equal(parseSandboxRef('spec-098'), undefined);

  const unity = { state: 'stopped' as const };
  const prev = [{ id: 'a', branch: 'x', base: 'b', path: '/a', purpose: 'belts', status: 'ready' as const, createdAt: '', unity, sessionIds: ['s1'] }];
  const next = mergeSandboxes(prev, [
    { id: 'a', branch: 'y', base: 'b', path: '/a', status: 'ready', createdAt: '', unity },
    { id: 'b', branch: 'z', base: 'b', path: '/b', status: 'creating', createdAt: '', unity },
  ]);
  // The label is the sandbox's name (w575): an old label gives way to it.
  assert.deepEqual(next.map((s) => [s.id, s.branch, s.purpose, s.sessionIds]), [
    ['a', 'y', 'a', ['s1']],
    ['b', 'z', 'b', []],
  ]);
  assert.deepEqual(mergeSandboxes(prev, []), [], 'gone on the machine, gone here');

  const m = { repoPath: 'D:\\work\\mainrepo', home: 'C:\\Users\\l', platform: 'win32' as const, sandboxRoot: 'D:\\work\\ffsb' };
  assert.equal(machineForPath('D:/work/ffsb/sb1/Assets/Screenshots/a.png', [m]), m, "a sandbox's screenshot belongs to its machine");

  const cfg = JSON.parse(daemonConfig({ portalUrl: 'https://p', id: 'x', token: 't', repoPath: '/r', sandboxes: poolSettingsOf({ sandboxRoot: '/s', maxSandboxes: 3 }) }));
  assert.deepEqual(cfg.sandboxes, { root: '/s', maxSandboxes: 3, maxAgentsPerSandbox: 2, maxUnity: 2, diskWarnGB: 15, diskCriticalGB: 10 }, 'daemon.json keeps them');
  assert.equal(JSON.parse(daemonConfig({ portalUrl: 'https://p', id: 'x', token: 't', repoPath: '/r' })).sandboxes, undefined);
});

test('machine sandboxes: create, run agents (per-sandbox limit), drive the editor and delete, from the portal through a daemon', async (t) => {
  const r = repos();
  const cfg = { dataDir: path.join(r.root, 'data'), limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' }, defaultBase: 'origin/master' } as unknown as Config;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const store = new Store(cfg.dataDir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  mm.hooks = {
    specFor: (info, m) => {
      const sb = info.machineSandbox ? mm.requireSandbox(m.id, info.machineSandbox) : undefined;
      return { cwd: sb?.path ?? path.join(r.root, 'app', 'agents', 'x'), sandbox: sb?.id, settingSources: [], append: '', strictMcp: true, guard: { id: sb?.id ?? 'x', ownPath: sb?.path ?? r.main, protectedPaths: [], gameRepos: [] } };
    },
    handlersFor: () => ({}),
  };
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => mm.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { token } = mm.register({ id: 'pc', host: 'pc', purpose: 'unused', status: 'ready', repoPath: r.main, home: r.root, portalUrl: url, sandboxRoot: r.sbRoot, maxSandboxes: 2, maxAgentsPerSandbox: 1, maxUnity: 1 });
  const { d: poolDeps, running } = deps(r.main);
  const daemon = new Daemon({ portalUrl: url, id: 'pc', token, repoPath: r.main, appDir: path.join(r.root, 'app'), claude: 'no-such-claude', pinnedClaude: 'off', maxSessions: 1, maxEventsFile: null, sandboxCacheTrim: false }, (i, s, o, e) => new FakeAgent(i, s, o, e), PROBES, poolDeps);
  t.after(async () => {
    daemon.shutdown();
    server.close();
    // The link's close comes after the last update the daemon sent; then the saves land before the folders go.
    await until('the daemon gone', () => !mm.isOnline('pc'), 5000).catch(() => undefined);
    store.flush();
    await store.saved();
    r.cleanup();
  });
  daemon.start();
  await until('online with hello', () => mm.isOnline('pc') && !!store.machines.get('pc')?.info);

  const text = await mm.createSandbox('pc', { name: 'sb1', seedLibrary: true });
  assert.match(text, /Creating sandbox sb1 on branch sandbox\/sb1 from origin\/master/);
  await until('ready on the portal', () => store.machines.get('pc')?.sandboxes?.find((s) => s.id === 'sb1')?.status === 'ready');
  const sb = mm.requireSandbox('pc', 'sb1');
  assert.equal(sb.purpose, 'sb1', 'its label is its name (w575)');
  assert.equal(fs.existsSync(path.join(sb.path, 'Library', 'Artifacts', 'warm.bin')), true);
  await assert.rejects(mm.createSandbox('pc', { name: 'sb1' }), /already exists on pc/);

  // Agents: the sandbox has its own limit (1), apart from the main clone's.
  const a1 = mm.createSession('pc', { kind: 'worker', title: 'a1', permissionMode: 'default', sandbox: 'sb1' });
  assert.equal(a1.info.machineSandbox, 'sb1');
  assert.deepEqual(mm.requireSandbox('pc', 'sb1').sessionIds, [a1.info.id]);
  sessions.send(a1.info.id, 'hello');
  await until('a1 live', () => a1.live);
  const a2 = mm.createSession('pc', { kind: 'worker', title: 'a2', permissionMode: 'default', sandbox: 'sb1' });
  // The limit counts mid-turn agents only (w384): an idle a1 takes no slot; a1 mid-turn makes a2's message wait.
  await until('a1 idle', () => a1.info.status === 'idle');
  assert.equal(mm.placeFull(a2), undefined);
  a1.info.status = 'running';
  assert.match(mm.placeFull(a2) ?? '', /1 agents mid-turn in sandbox pc\/sb1 \(max_agents_per_sandbox 1\)/);
  assert.equal(sessions.isQueued(sessions.send(a2.info.id, 'x')), true, 'queued, not refused');
  assert.equal(sessions.queued()[0].on, 'capacity', 'a slot: Queued, capacity (w643)');
  a1.info.status = 'idle';
  sessions.drain();
  await until('a2 delivered once a1 is idle', () => a2.live && !sessions.queued().length);
  // No worker runs in a main clone (w536).
  const main = mm.createSession('pc', { kind: 'worker', title: 'main', permissionMode: 'default' });
  assert.throws(() => sessions.send(main.info.id, 'main clone work'), /pc runs workers in sandboxes only: start this one in one of its sandboxes \(pc\/sb1\)/);

  // The sandbox's editor, not the main clone's.
  assert.match(await mm.unity('pc', 'start', false, 'sb1'), /Started \(fake\)/);
  assert.deepEqual([...running], [sb.path]);
  await until('the snapshot shows it', () => mm.requireSandbox('pc', 'sb1').unity.state !== 'stopped');
  await assert.rejects(mm.switchBranch('pc', 'feature/z', undefined, 'sb1'), /is running: stop it first/);
  await mm.unity('pc', 'stop', false, 'sb1');
  // w791: a worker's clear_batch reaches the daemon's reaper (this daemon's process list is empty: it kills nothing real);
  // a daemon of protocol 8 would start the editor on an action it does not know, so the portal never sends it one.
  assert.match(await mm.unity('pc', 'clear_batch', false, 'sb1'), /No batch-mode Unity builds are running in any sandbox/);
  const hello = (mm as unknown as { hellos: Map<string, { protocol: number }> }).hellos.get('pc')!;
  const proto = hello.protocol;
  hello.protocol = 8;
  await assert.rejects(mm.unity('pc', 'clear_batch', false, 'sb1'), /speaks protocol 8 and cannot clear stuck batch builds \(needs 9\)/);
  hello.protocol = proto;
  const sw = await mm.switchBranch('pc', 'feature/z', undefined, 'sb1');
  assert.equal(sw.to, 'feature/z');
  assert.equal(r.git(r.main, 'branch', '--show-current'), 'master', 'the main clone stays where it was');

  // Delete: refused while an agent there runs; then gone on both sides.
  await assert.rejects(mm.deleteSandbox('pc', 'sb1'), /2 agent\(s\) still run in sandbox sb1/);
  a1.stop();
  a2.stop();
  await until('a1 and a2 stopped', () => !a1.live && !a2.live);
  assert.match(await mm.deleteSandbox('pc', 'sb1'), /Deleted sandbox sb1/);
  assert.deepEqual(store.machines.get('pc')!.sandboxes, []);
  assert.equal(fs.existsSync(sb.path), false);
});

// ---------------------------------------------------------------- stale build output through the daemon (w459)

test('stale output on a machine: the portal sends the ledger facts, a dry run comes back in full and removes nothing, and the pass is logged on the portal', async (t) => {
  const r = repos();
  const cfg = { dataDir: path.join(r.root, 'data'), limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' }, defaultBase: 'origin/master' } as unknown as Config;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const store = new Store(cfg.dataDir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  mm.hooks = { specFor: () => ({ cwd: path.join(r.root, 'app', 'agents', 'x'), settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: r.main, protectedPaths: [], gameRepos: [] } }), handlersFor: () => ({}) };
  // No pass of its own during the test (everyMinutes 0, softFreeGB 0), and no nightly lab of this computer's.
  mm.cleanupFor = () => ({ everyMinutes: 0, softFreeGB: 0, staleOutput: { nightlyRoots: [] } });
  mm.cleanupContext = () => ({ at: new Date().toISOString(), open: ['w393'], closed: ['w95'] });
  const logged: { machine: string; entry: Record<string, unknown> }[] = [];
  mm.cleanupLog = (machine, entry) => logged.push({ machine, entry });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => mm.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { token } = mm.register({ id: 'pc', host: 'pc', purpose: 'unused', status: 'ready', repoPath: r.main, home: r.root, portalUrl: url, sandboxRoot: r.sbRoot, maxSandboxes: 2, maxAgentsPerSandbox: 1, maxUnity: 1 });
  const { d: poolDeps } = deps(r.main);
  const daemon = new Daemon({ portalUrl: url, id: 'pc', token, repoPath: r.main, appDir: path.join(r.root, 'app'), claude: 'no-such-claude', pinnedClaude: 'off', maxSessions: 1, maxEventsFile: null, sandboxCacheTrim: false }, (i, s, o, e) => new FakeAgent(i, s, o, e), PROBES, poolDeps);
  t.after(async () => {
    daemon.shutdown();
    server.close();
    // The link's close comes after the last update the daemon sent; then the saves land before the folders go.
    await until('the daemon gone', () => !mm.isOnline('pc'), 5000).catch(() => undefined);
    store.flush();
    await store.saved();
    r.cleanup();
  });
  daemon.start();
  await until('online with hello', () => mm.isOnline('pc') && !!store.machines.get('pc')?.info);
  await mm.createSandbox('pc', { name: 'sb1' });
  await until('sb1 ready', () => store.machines.get('pc')?.sandboxes?.find((s) => s.id === 'sb1')?.status === 'ready');
  const sb = mm.requireSandbox('pc', 'sb1').path;
  const old = (Date.now() - 5 * 86_400_000) / 1000;
  const make = (rel: string) => {
    const p = path.join(sb, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'x'.repeat(1000));
    for (let q = p; q !== sb; q = path.dirname(q)) fs.utimesSync(q, old, old);
    return path.join(sb, rel.split('/').slice(0, 2).join('/'));
  };
  const closed = make('Builds/w95/player/finalfactory.exe');
  const open = make('Builds/w393-facing/player.exe');
  const perf = make('Builds/perf/log.txt');

  const dry = await mm.cleanupNow('pc', { dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.removed, 0);
  const planned = dry.planned!.find((p) => path.resolve(p.path) === path.resolve(closed));
  assert.ok(planned, `w95's build is planned: ${JSON.stringify(dry.planned?.map((p) => p.path))}`);
  assert.match(planned.why, /closed in the ledger/);
  assert.ok(planned.bytes >= 1000);
  assert.ok(!dry.planned!.some((p) => path.resolve(p.path) === path.resolve(open)), "an open request's build is kept");
  assert.match(dry.listed!.find((l) => path.resolve(l.path) === path.resolve(perf))!.why, /not attributable/);
  assert.ok(fs.existsSync(closed), 'a dry run removes nothing');
  assert.match(describeCleanupItems(dry), /dry run.*\nWould remove \(biggest first\):\n- .*w95/s);
  assert.equal(store.machines.get('pc')!.lastCleanup, undefined, "a dry run is not the machine's last clean-up");
  await until('the pass logged on the portal', () => logged.some((l) => l.entry.dryRun === true));
  assert.equal(logged[0].machine, 'pc');
  assert.ok((logged.find((l) => l.entry.dryRun)!.entry.plannedAll as unknown[]).length >= 1);
  await assert.rejects(mm.cleanupNow('nosuch'), /no machine|unknown|not found/i);

  // w11640: named ffu slots over the same link: the result and a refusal both come back, and the delete is logged here.
  const slots = path.join(r.root, 'ffu-sandboxes');
  fs.mkdirSync(path.join(slots, 'slot1', 'target', 'debug'), { recursive: true });
  fs.writeFileSync(path.join(slots, 'slot1', 'target', 'debug', 'x'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(slots, 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1' }] }));
  const inside = daemon as unknown as { cfg: { root?: string }; freshProcs: unknown; procPlaces: unknown };
  inside.freshProcs = async () => [{ pid: process.pid, ppid: 1, cmd: 'node' }];
  inside.procPlaces = async () => [];
  await assert.rejects(mm.clearFfuSlots('pc', { slots: ['slot1'], by: 'Test' }), /install folder|root/i);
  inside.cfg.root = r.root;
  await assert.rejects(mm.clearFfuSlots('pc', { slots: ['slot2'], by: 'Test' }), /slot2: no such ffu slot/);
  const dryClear = await mm.clearFfuSlots('pc', { slots: ['slot1'], dryRun: true, by: 'Test' });
  assert.equal(dryClear.rows[0]!.outcome, 'would-remove', JSON.stringify(dryClear));
  const cleared = await mm.clearFfuSlots('pc', { slots: ['slot1'], by: 'Test' });
  assert.equal(cleared.rows[0]!.outcome, 'removed', JSON.stringify(cleared));
  assert.ok(!fs.existsSync(path.join(slots, 'slot1', 'target')));
  await until('the delete logged on the portal', () => logged.some((l) => l.entry.trigger === 'ffu-slots' && l.entry.by === 'Test' && Number(l.entry.freedBytes) >= 1000));
});

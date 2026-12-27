import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Store } from './store.ts';
import { SessionManager, midTurnRefusal, othersMidTurn, type SessionHandle } from './sessions.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { MachineManager } from './machines.ts';
import { Daemon } from '../machine/daemon.ts';
import type { Config } from './config.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';
import { until, repos, deps, FakeAgent, PROBES } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests: switch_branch, its busy check and the calling worker switching through the portal.
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 * Split out of machineSandboxesLife.test.ts (w7770), to keep each file well under the Windows shard's 180 s cap.
 */

// ---------------------------------------------------------------- switch_branch's mid-turn check (w422)

test('switch_branch busy check: never the caller; others mid-turn by title; a mid-turn status with no process is stale', () => {
  const h = (id: string, status: SessionInfo['status'], live: boolean) => ({ info: { id, title: `t-${id}`, status } as SessionInfo, live });
  const me = h('me', 'running', true);
  assert.deepEqual(othersMidTurn([me], 'me'), { busy: [], stale: [] }, 'the caller alone');
  const other = h('o', 'waiting_permission', true);
  const starting = h('st', 'starting', false);
  const gone = h('g', 'running', false);
  const r = othersMidTurn([me, other, starting, gone, h('i', 'idle', true), h('s', 'stopped', false), undefined], 'me');
  assert.deepEqual(r.busy, [other, starting], "another agent's turn, and one starting before its process is reported");
  assert.deepEqual(r.stale, [gone]);
  assert.deepEqual(othersMidTurn([me]).busy, [me], 'no caller (the orchestrator): every agent mid-turn counts');
  assert.equal(midTurnRefusal([other], 'sb1'), 'agent(s) "t-o" is mid-turn in sb1; wait for them (or stop them) first');
  assert.match(midTurnRefusal([other, starting], 'pc/sb1'), /^agent\(s\) "t-o", "t-st" are mid-turn in pc\/sb1;/);
});

test('switch_branch on a machine sandbox: the calling worker alone switches, through the portal and the daemon; others block by name; stale ones are cleared (w422)', async (t) => {
  const r = repos();
  const cfg = {
    dataDir: path.join(r.root, 'data'),
    sandboxRoot: path.join(r.root, 'host-sb'),
    standingRoot: path.join(r.root, '_agents'),
    repo: { url: 'x', basePath: path.join(r.root, 'base') },
    defaultBase: 'origin/master',
    models: ['opus'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 6, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'default', effort: 'low' },
    unity: {},
  } as unknown as Config;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const store = new Store(cfg.dataDir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, mm, new Identity(cfg, () => []));
  // Stand-in launch specs (no Claude here); the switch is the real Agents.switchBranch.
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
  const { token } = mm.register({ id: 'pc', host: 'pc', purpose: 'unused', status: 'ready', repoPath: r.main, home: r.root, portalUrl: url, sandboxRoot: r.sbRoot, maxSandboxes: 2, maxAgentsPerSandbox: 3, maxUnity: 1 });
  const { d: poolDeps } = deps(r.main);
  const daemon = new Daemon({ portalUrl: url, id: 'pc', token, repoPath: r.main, appDir: path.join(r.root, 'app'), claude: 'no-such-claude', pinnedClaude: 'off', maxSessions: 3, maxEventsFile: null, sandboxCacheTrim: false }, (i, s, o, e) => new FakeAgent(i, s, o, e), PROBES, poolDeps);
  t.after(async () => {
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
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
  // w6885: no Library copy, which this test never uses (twoSandboxes makes none either): in w6869's run7 on a loaded BEAST
  // this sandbox took 39 s to its LFS step (the next test's took 9 s), and the copy, its measure and a git call still lay
  // between that and ready when the wait ran out. A sandbox that errors fails here at once with its detail: the old wait
  // said "timed out" for an error and for slowness alike.
  await mm.createSandbox('pc', { name: 'sb1', seedLibrary: false });
  const sb1 = () => store.machines.get('pc')?.sandboxes?.find((s) => s.id === 'sb1');
  await until('sb1 ready', () => {
    assert.notEqual(sb1()?.status, 'error', `sb1 failed: ${sb1()?.statusDetail}`);
    return sb1()?.status === 'ready';
  });

  const worker = (title: string) => {
    const s = mm.createSession('pc', { kind: 'worker', title, permissionMode: 'default', sandbox: 'sb1' });
    sessions.send(s.info.id, 'go');
    return s;
  };
  const a1 = worker('pr-fix-a2');
  const a2 = worker('other worker');
  await until('both live and idle', () => a1.live && a2.live && a1.info.status === 'idle' && a2.info.status === 'idle');
  // What the daemon itself runs: its own check reads these, not the portal's copies.
  const onDaemon = (id: string) => (daemon as unknown as { entries: Map<string, { s: SessionHandle }> }).entries.get(id)!.s.info;
  const midTurn = (s: { info: SessionInfo }, status: SessionInfo['status']) => {
    s.info.status = status;
    onDaemon(s.info.id).status = status;
  };

  // The worker calls switch_branch in its own turn, alone in its sandbox (w421: refused with "1 agent(s) are mid-turn").
  midTurn(a1, 'running');
  assert.match(await agents.switchBranch({ sandbox: 'pc/sb1', branch: 'feature/z', callerSessionId: a1.info.id }), /^pc\/sb1: sandbox\/sb1 → feature\/z/);
  // Creating a branch is the same call, with create_from.
  assert.match(await agents.switchBranch({ sandbox: 'pc/sb1', branch: 'feature/new', createFrom: 'origin/master', callerSessionId: a1.info.id }), /→ feature\/new/);

  // Another agent there that only waits (w426): its turn over, a wake_me pending and a background task still running.
  // Idle is not mid-turn, on the portal or on the daemon, so it does not hold the switch up, the orchestrator's included.
  agents.waker.schedule(a2.info.id, 30, 'check the build');
  assert.ok(agents.waker.pending(a2.info.id));
  for (const info of [a2.info, onDaemon(a2.info.id)]) Object.assign(info, { status: 'idle', backgroundTasks: 1, statusDetail: '1 background task(s)' });
  assert.match(await agents.switchBranch({ sandbox: 'pc/sb1', branch: 'feature/waits', callerSessionId: a1.info.id }), /→ feature\/waits/);
  midTurn(a1, 'idle');
  assert.match(await agents.switchBranch({ sandbox: 'pc/sb1', branch: 'feature/new' }), /→ feature\/new/);
  midTurn(a1, 'running');
  agents.waker.cancel(a2.info.id);

  // Another agent mid-turn there blocks it, by its title: on the portal...
  midTurn(a2, 'running');
  await assert.rejects(agents.switchBranch({ sandbox: 'pc/sb1', branch: 'feature/w', callerSessionId: a1.info.id }), /agent\(s\) "other worker" is mid-turn in pc\/sb1/);
  // ...and on the daemon, when the portal has not heard of that turn yet.
  a2.info.status = 'idle';
  await assert.rejects(agents.switchBranch({ sandbox: 'pc/sb1', branch: 'feature/w', callerSessionId: a1.info.id }), /agent\(s\) "other worker" is mid-turn in sandbox sb1/);
  // The orchestrator (no caller) is held up by both.
  a2.info.status = 'running';
  await assert.rejects(agents.switchBranch({ sandbox: 'pc/sb1', branch: 'feature/w' }), /"pr-fix-a2", "other worker" are mid-turn/);

  // w4608: an agent there on an agent seat (its open work is all not the game's, w1098: it works in its own clone) holds no
  // switch up, on the portal or on the daemon: w4591's timed leg waited 30 min in lothdesktop/slot2 behind w4397's FFU agent.
  const seated = store.sessions.get(a2.info.id)!;
  const oldTitle = seated.title;
  seated.title = 'w9001: FFU route window design';
  const ffu = { id: 'w9001', title: 'FFU route window design', status: 'active', needs: 'agent', requesters: [], log: [], sessionIds: [], prs: [], related: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as unknown as WorkItem;
  store.putWork(ffu);
  assert.match(await agents.switchBranch({ sandbox: 'pc/sb1', branch: 'feature/seat', callerSessionId: a1.info.id }), /→ feature\/seat/);
  // Game work there still holds it up, by its title.
  store.putWork({ ...ffu, needs: 'game' });
  await assert.rejects(agents.switchBranch({ sandbox: 'pc/sb1', branch: 'feature/w', callerSessionId: a1.info.id }), /is mid-turn in pc\/sb1/);
  // Put back for what follows.
  store.putWork({ ...ffu, status: 'done' });
  seated.title = oldTitle;

  // A stopped agent left "running" on the portal (no process behind it) does not block, and is cleared.
  a2.stop();
  await until('a2 stopped', () => !a2.live && a2.info.status === 'stopped');
  a2.info.status = 'running';
  assert.match(await agents.switchBranch({ sandbox: 'pc/sb1', branch: 'feature/w', callerSessionId: a1.info.id }), /→ feature\/w/);
  assert.equal(a2.info.status, 'stopped');
  assert.equal(r.git(mm.requireSandbox('pc', 'sb1').path, 'branch', '--show-current'), 'feature/w');
  midTurn(a1, 'idle');
  a1.stop();
  await until('a1 stopped', () => !a1.live);
});

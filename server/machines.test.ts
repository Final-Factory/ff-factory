import { noteBench, type PlayerSeen } from './crashHolds.ts';
import { test } from 'node:test';
import { neverDelete } from './cleanup.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { Store } from './store.ts';
import { QUEUE_HOLD_MS, SessionManager, snapshotOf, type SessionHandle, type SessionSink } from './sessions.ts';
import { collectResume } from './restart.ts';
import type { Delivery } from '../machine/delivery.ts';
import { DAEMON_BACKSTOP, HOST_DIED, HOST_DIED_RESUME_MS, INTERRUPT_ANSWER_MS, DAEMON_RUN_FIELDS, MachineManager, migrateUnityPriority, RESUME_DELAY_MS, RemoteSession, cutOffMidTurn, daemonBehind, daemonRunState, enrolledMachines, issueMachineToken, minutesText, revokeMachineToken } from './machines.ts';
import { TEMP_ERASED_RULE } from './saidDone.ts';
import { OLDEST_DAEMON_PROTOCOL, PROTOCOL_VERSION, protocolProblem } from './machineProtocol.ts';
import { buildOptions } from './launch.ts';
import { HOST_LOGIN } from './usage.ts';
import { Daemon, INTERRUPT_WAIT, RECONNECT_MS, type Probes } from '../machine/daemon.ts';
import { sessionVerdict } from '../machine/leftovers.ts';
import { workLive } from '../shared/workState.ts';
import { ROOM_WAIT } from './resumeMove.ts';
import { agentPath, macReloadLines, nodeSupport, plist } from './machineDeploy.ts';
import type { Config } from './config.ts';
import type { HostStats, ImageInput, Machine, MachineSandbox, PermissionMode, SessionInfo, TranscriptEvent, WorkItem } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';
import { startCheck } from './startChecks.ts';
import { raiseEditorTree } from '../machine/sandboxes.ts';
import { portalConfigSync } from '../shared/machineConfig.ts';
import { fencedPs } from './testProcs.ts';

// Daemons started here keep their Unity slots mailbox in a folder of their own, not the real one in the home folder.
process.env.FF_UNITY_SLOTS = tmpDir('ff-slots-');

/** Stands in for AgentSession on the daemon: answers every message with "echo <text>". */
class FakeAgent implements SessionHandle {
  info: SessionInfo;
  live = false;
  lastFrom: 'human' | 'orchestrator' | 'system' = 'human';
  private readonly sink: SessionSink;
  private readonly events: EventEmitter;
  constructor(info: SessionInfo, sink: SessionSink, _o: unknown, events: EventEmitter) {
    this.info = info;
    this.sink = sink;
    this.events = events;
  }
  images: ImageInput[] = [];
  send(text: string, from: 'human' | 'orchestrator' | 'system' = 'human', uuid = 'u', images: ImageInput[] = []) {
    this.live = true;
    this.images = images;
    this.sink.append(this.info.id, { kind: 'user', text, from, uuid, images: images.map((i) => ({ id: i.id ?? '?', mediaType: i.mediaType })) });
    if (text === 'screenshot') {
      // A tool that returns an image: the daemon ships it to the portal before the event naming it.
      const id = this.sink.saveImage(this.info.id, 'image/png', 'iVBORw0KGgo=');
      this.sink.append(this.info.id, { kind: 'tool_result', toolUseId: 't', isError: false, text: '[image]', images: [{ id, mediaType: 'image/png' }] });
    }
    this.info.status = 'running';
    this.info.turnOpenSince ??= new Date().toISOString();
    this.sink.putSession(this.info);
    if (text.startsWith('long')) return uuid; // stays mid-turn
    setTimeout(() => {
      this.sink.append(this.info.id, { kind: 'assistant', text: `echo ${text}` });
      Object.assign(this.info, { status: 'idle', turnOpenSince: undefined, costUsd: this.info.costUsd + 0.01, turns: this.info.turns + 1 });
      this.sink.putSession(this.info);
      this.events.emit('result', this, 'success');
      this.events.emit('turnEnd', this, `echo ${text}`);
    }, 20);
    return uuid;
  }
  async interrupt() {}
  async setMode(m: PermissionMode) {
    this.info.permissionMode = m;
  }
  stop(onPurpose = true) {
    if (!this.live) return;
    this.live = false;
    this.info.status = 'stopped';
    // Like AgentSession: a stop on purpose ends the turn; a daemon going down keeps the restart mark.
    if (onPurpose) this.info.turnOpenSince = undefined;
    this.sink.putSession(this.info);
    this.events.emit('ended', this);
  }
  decide() {
    return false;
  }
}

/** A Mac's load and its own login's usage, without vm_stat or a Claude CLI. */
const MAC_STATS: HostStats = {
  hostname: 'mx.local',
  platform: 'darwin 25.0.0',
  cpuModel: 'Apple M4 Pro',
  cpuCount: 14,
  loadPct: 37,
  memTotalBytes: 48 * 2 ** 30,
  memFreeBytes: 30 * 2 ** 30,
  memUsedBytes: 18 * 2 ** 30,
  memPressure: 'normal',
  gpu: { name: 'Apple M4 Pro', memTotalMiB: 48 * 1024, memUsedMiB: 2048, utilPct: 12, unified: true },
};
const FAKE_PROBES: Probes = {
  stats: async () => MAC_STATS,
  usage: async () => ({
    account: { email: 'someone@example.com', plan: 'Claude Max' },
    reply: { subscription_type: 'max', rate_limits_available: true, rate_limits: { limits: [{ kind: 'weekly_all', percent: 41, resets_at: null }] } },
  }),
};

/** A dropped daemon dials again after ~200 ms here, not ~2 s; `until` polls every 20 ms, so the drop is still seen. */
const fastReconnect = (t: { after: (fn: () => void) => void }) => {
  RECONNECT_MS.value = 200;
  t.after(() => (RECONNECT_MS.value = 2000));
};

const until = async (what: string, cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

async function setup() {
  const tmp = tmpDir('ffsb-machines-');
  const cfg = { dataDir: tmp, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store = new Store(tmp);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  // Its workers are in sandbox "sb" (w536: none in the main clone). This daemon has no pool, so their spec names no
  // sandbox and it runs them in that folder as it would a standing agent's, under the machine's agent cap.
  const agentDir = path.join(tmp, 'agents', 'sb');
  mm.hooks = {
    specFor: (info) => ({ cwd: agentDir, settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: agentDir, protectedPaths: [], gameRepos: [] }, model: info.model }),
    handlersFor: (_info, m) => ({ set_label: async (a) => mm.setPurpose(m.id, String(a.purpose)).purpose, wake_me: async (a) => `waking you in ${a.minutes} min: ${a.note}` }),
  };
  const server = http.createServer();
  let upgrades = 0;
  server.on('upgrade', (req, socket, head) => {
    upgrades++;
    mm.upgrade(req, socket, head, '127.0.0.1');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sb: MachineSandbox = { id: 'sb', branch: 'sandbox/sb', base: 'origin/develop', path: agentDir, purpose: 'unused', status: 'ready', createdAt: '', unity: { state: 'stopped' }, sessionIds: [] };
  const { token } = mm.register({ id: 'mx', host: 'mx', purpose: 'unused', status: 'ready', repoPath: tmp, home: tmp, portalUrl: url, sandboxes: [sb] });
  const daemons: Daemon[] = [];
  const daemon = (tok = token, agent: typeof FakeAgent = FakeAgent) => {
    const d = new Daemon({ portalUrl: url, id: 'mx', token: tok, repoPath: tmp, appDir: tmp, claude: 'definitely-not-a-claude-binary', maxEventsFile: path.join(tmp, 'max-events.jsonl') }, (i, s, o, e) => new agent(i, s, o, e), FAKE_PROBES);
    daemons.push(d);
    d.start();
    return d;
  };
  const cleanup = async () => {
    for (const d of daemons) d.shutdown();
    await until('disconnect', () => !mm.isOnline('mx')).catch(() => undefined);
    server.close();
    // The link closed after the last session/machine update it carried; their saves land before the folder goes.
    store.flush();
    await store.saved();
    // The daemon's GitHub token save runs on this lane (w11127), and one lane's asks run in order: wait for it (ENOTEMPTY on Linux CI).
    await startCheck('notes', 'exists', tmp);
    // A daemon that just shut down may still finish a write there (ENOTEMPTY, seen on CI).
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  return { store, sessions, mm, daemon, token, cleanup, tmp, upgrades: () => upgrades };
}

test('w536: a machine record that still has max_agents loses it on load, said once for all of them', async (t) => {
  const tmp = tmpDir('ffsb-maxagents-', t);
  const cfg = { dataDir: tmp, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const old = new Store(tmp);
  for (const [id, n] of [['m5', 3], ['lothdesktop', 0]] as const) old.putMachine({ id, host: id, purpose: 'unused', status: 'ready', online: false, repoPath: '/r', home: '/h', portalUrl: 'http://x', maxSessions: n, sessionIds: [], createdAt: '' } as never);
  old.putMachine({ id: 'beast', host: 'beast', purpose: 'unused', status: 'ready', online: false, repoPath: '/r', home: '/h', portalUrl: 'http://x', sessionIds: [], createdAt: '' });
  old.flush();
  const load = async () => {
    const store = new Store(tmp);
    const mm = new MachineManager(cfg, store, new SessionManager(cfg, store));
    const reports: string[] = [];
    mm.report = (text) => reports.push(text);
    await new Promise((r) => setImmediate(r));
    store.flush();
    return { store, reports };
  };
  const first = await load();
  assert.deepEqual(first.reports, ["[machines] max_agents is gone (w536): workers run in sandboxes only and standing agents count against the machine's agent cap; dropped it from m5, lothdesktop", '[machines] sandbox editors run at Normal priority (w10397); unity_below_normal is off on m5, lothdesktop, beast']);
  for (const m of first.store.machines.values()) assert.equal(m.unityBelowNormal, false, m.id);
  for (const m of first.store.machines.values()) assert.equal('maxSessions' in m, false, m.id);
  // Saved without it: the next start says nothing.
  assert.deepEqual((await load()).reports, []);
});

test('w10397: a record gets unity_below_normal off once: over the true in its config file too, and never over a later choice', () => {
  const m = { id: 'lothdesktop', unityBelowNormal: true } as unknown as Machine;
  assert.equal(migrateUnityPriority(m), true);
  assert.equal(m.unityBelowNormal, false);
  for (const file of [{ unityBelowNormal: true }, {}, { unityBelowNormal: false }]) {
    const sync = portalConfigSync(file, { unityBelowNormal: m.unityBelowNormal }, m.machineConfigBase);
    assert.equal(sync.plan.take.find((t) => t.key === 'unityBelowNormal'), undefined, JSON.stringify(file));
    assert.equal(sync.write.unityBelowNormal ?? (file as { unityBelowNormal?: boolean }).unityBelowNormal, false, JSON.stringify(file));
  }
  m.unityBelowNormal = true; // add_machine unity_below_normal true, later
  assert.equal(migrateUnityPriority(m), false);
  assert.equal(m.unityBelowNormal, true);
});

test('w10397: an editor left at BelowNormal goes back to Normal with what it started; one at Idle or Normal is left alone', () => {
  const { PRIORITY_BELOW_NORMAL: B, PRIORITY_NORMAL: N, PRIORITY_LOW: L } = os.constants.priority;
  const procs = [{ pid: 1, ppid: 0 }, { pid: 2, ppid: 1 }, { pid: 3, ppid: 2 }, { pid: 4, ppid: 1 }, { pid: 9, ppid: 0 }];
  const run = (root: number) => {
    const at = new Map([[1, root], [2, B], [3, B], [4, L], [9, B]]);
    const raised = raiseEditorTree(1, procs, { priorityOf: (p) => at.get(p), setPriorityOf: (p, v) => !!at.set(p, v) });
    return { raised: raised.sort(), at: [...at.values()] };
  };
  assert.deepEqual(run(B), { raised: [1, 2, 3], at: [N, N, N, L, B] });
  assert.deepEqual(run(L).raised, []);
  assert.deepEqual(run(N).raised, []);
});

test('w3337: a daemon that has shut down starts no keep-awake holder, though its detached agents still count as live', async (t) => {
  const { daemon, cleanup } = await setup();
  t.after(cleanup);
  const d = daemon() as unknown as { liveCount: () => number; awake: () => void; caffeinate?: unknown; shutdown: () => void };
  // The tests start no holder (scripts/testEnv.ts, w6476); this one checks the real rule.
  const was = process.env.FF_KEEP_AWAKE;
  process.env.FF_KEEP_AWAKE = 'on';
  t.after(() => {
    if (was === undefined) delete process.env.FF_KEEP_AWAKE;
    else process.env.FF_KEEP_AWAKE = was;
  });
  d.liveCount = () => 1;
  d.shutdown();
  d.awake();
  assert.equal(d.caffeinate, undefined, 'a holder started after shutdown is never killed, and its test file never ended');
});

test('machine: a revoked credential drops the link and keeps the daemon out; a new one lets it back (w512, docs/vault.md)', async (t) => {
  const { mm, daemon, cleanup, tmp, upgrades } = await setup();
  t.after(cleanup);
  fastReconnect(t);
  const d = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  assert.equal(revokeMachineToken(tmp, 'mx'), true);
  mm.dropRevoked();
  await until('dropped', () => !mm.isOnline('mx'));
  // Its reconnects are refused: the record stays, offline. A third attempt means the two before it were turned away.
  const before = upgrades();
  await until('three reconnects', () => upgrades() >= before + 3);
  assert.equal(mm.isOnline('mx'), false);
  assert.ok(mm.list().some((m) => m.id === 'mx'), 'the record stays');
  d.shutdown();
  daemon(issueMachineToken(tmp, 'mx'));
  await until('back with the new credential', () => mm.isOnline('mx'));
});

test('machine: a credential replaced from outside drops the old link; the portal own re-issue (a redeploy) keeps it (w512)', async (t) => {
  const { mm, daemon, cleanup, tmp } = await setup();
  t.after(cleanup);
  const d = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  // add_machine's redeploy re-issues through register: the link it has stays until the deploy replaces the daemon.
  mm.register({ id: 'mx', host: 'mx', purpose: 'unused', status: 'ready', repoPath: tmp, home: tmp, portalUrl: 'http://x' });
  mm.dropRevoked();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(mm.isOnline('mx'), true, 'kept');
  // fffctl machine-credential issue (a leaked credential replaced): the link on the old one goes now.
  issueMachineToken(tmp, 'mx');
  mm.dropRevoked();
  await until('dropped', () => !mm.isOnline('mx'));
  d.shutdown();
});

test('machine: the daemon reports its Mac\'s load and its own login\'s usage; offline clears the load (protocol 4)', async (t) => {
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const usage: unknown[] = [];
  mm.onUsage = (id, account, u) => usage.push({ id, email: account.email, weekly: u.weekly?.percent });
  const d = daemon();
  await until('stats', () => !!mm.statsOf('mx'));
  const st = mm.statsOf('mx')!;
  assert.equal(st.loadPct, 37);
  assert.equal(st.gpu?.unified, true);
  assert.ok(!isNaN(Date.parse(st.at)), 'the portal stamps when it arrived');
  assert.deepEqual(Object.keys(mm.allStats()), ['mx']);
  await until('usage', () => usage.length > 0);
  assert.deepEqual(usage[0], { id: 'mx', email: 'someone@example.com', weekly: 41 });
  // It polls on the portal's interval (config usagePollMinutes, default 15), and at once when the meters' Refresh asks.
  await until('the interval', () => (d as unknown as { usageMs: number }).usageMs === 15 * 60_000);
  assert.equal(usage.length, 1);
  assert.equal(mm.requestUsage(), 1);
  await until('usage on request', () => usage.length === 2);
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  assert.equal(mm.statsOf('mx'), undefined, "an offline machine's numbers are gone, not shown stale");
});

test("machine: the daemon forwards the Mac's Max events file, older lines first, then new ones (docs/max.md)", async (t) => {
  const { mm, daemon, cleanup, tmp } = await setup();
  t.after(cleanup);
  const lines: [string, string][] = [];
  mm.maxEvent = (id, line) => lines.push([id, line]);
  const file = path.join(tmp, 'max-events.jsonl');
  fs.writeFileSync(file, '{"v":1,"n":1}\n');
  // The daemon reads the file every 3 s: those polls are stepped here, not waited for.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const poll = () => t.mock.timers.tick(3000);
  daemon();
  poll();
  await until('the line written before the daemon started', () => lines.length === 1);
  fs.appendFileSync(file, '{"v":1,"n":2}\n{"v":1,"n":3');
  poll();
  await until('the next complete line', () => lines.length === 2);
  assert.deepEqual(lines, [
    ['mx', '{"v":1,"n":1}'],
    ['mx', '{"v":1,"n":2}'],
  ]);
  // The half-written third line waits for its newline; the offset is kept for a restart.
  fs.appendFileSync(file, '}\n');
  poll();
  await until('the finished line', () => lines.length === 3);
  await until('the offset saved', () => fs.existsSync(`${file}.daemon-offset`) && Number(fs.readFileSync(`${file}.daemon-offset`, 'utf8')) === fs.statSync(file).size);
});

test('machine: a daemon connects, runs a session, and everything it records lands in the portal', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  assert.equal(store.machines.get('mx')!.online, true);

  const turnEnds: string[] = [];
  sessions.events.on('turnEnd', (s: SessionHandle, text: string) => turnEnds.push(`${s.info.id}:${text}`));
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  assert.ok(s instanceof RemoteSession);
  sessions.send(s.info.id, 'hello');
  await until('turn end', () => turnEnds.length === 1);
  assert.equal(turnEnds[0], `${s.info.id}:echo hello`);
  const events = store.readTranscript(s.info.id);
  assert.deepEqual(
    events.map((e) => [e.seq, e.kind]),
    [
      [1, 'user'],
      [2, 'assistant'],
    ],
  );
  assert.equal(s.info.status, 'idle');
  assert.equal(s.info.costUsd, 0.01);
  assert.equal(s.live, true, 'the process stays up between turns, like a local worker');
  assert.equal(mm.liveCount('mx'), 1);

  // The machine's own limit (1) counts mid-turn agents only (w384): the first is idle, so a second starts at once.
  const s2 = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w2', permissionMode: 'default' });
  assert.equal(mm.placeFull(s2), undefined, 'an idle agent takes no slot');
  assert.equal(sessions.isQueued(sessions.send(s2.info.id, 'second')), false);
  await until('second turn', () => turnEnds.length === 2);
});

test("machine: a Mac agent on its own login shows on that Mac's login, not this host's (docs/accounts.md)", async (t) => {
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  // What AgentSession records on the Mac when its process starts with no token (usage.ts accountKeyOf).
  class OnLogin extends FakeAgent {
    override send(text: string, from?: 'human' | 'orchestrator' | 'system', uuid?: string, images?: ImageInput[]) {
      this.info.account = HOST_LOGIN;
      return super.send(text, from, uuid, images);
    }
  }
  daemon(undefined, OnLogin);
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  s.send('hello');
  await until('reported', () => s.info.account !== undefined);
  assert.equal(s.info.account, 'login:mx');
});

test('machine: offline sessions show stopped and refuse messages; a reconnect resumes the transcript numbering', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const d = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const ended: string[] = [];
  sessions.events.on('ended', (h: SessionHandle) => ended.push(h.info.id));
  sessions.send(s.info.id, 'one');
  await until('idle', () => s.info.status === 'idle');

  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  assert.equal(store.machines.get('mx')!.online, false);
  assert.equal(s.live, false);
  assert.ok(ended.includes(s.info.id), 'standing agents hear that the run ended');
  // w7018: a stopped worker's message waits for its machine (message_agent refused so at least 16 times in a week).
  sessions.send(s.info.id, 'two');
  assert.deepEqual(sessions.queued().map((q) => [q.text, q.on]), [['two', 'machine']]);
  assert.match(sessions.queued()[0].why, /machine mx is offline/);
  // A standing agent's session is no worker: still refused at once.
  const o = mm.createSession('mx', { kind: 'standing', title: 'o', permissionMode: 'default' });
  assert.throws(() => sessions.send(o.info.id, 'hi'), /machine mx is offline/);

  // The held message goes at the drain RESUME_DELAY_MS after the hello (MachineManager's 'hello').
  RESUME_DELAY_MS.value = 50;
  t.after(() => (RESUME_DELAY_MS.value = 3000));
  daemon();
  await until('online again', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  // w7056: wait for each reply, not for a transcript length: a user event and its reply can land between two polls, so a
  // loaded CI runner went from 3 events to 5 and never saw 4 (CI run 46289291548).
  const answered = (text: string) => s.info.status === 'idle' && store.readTranscript(s.info.id).some((e) => e.kind === 'assistant' && e.text === `echo ${text}`);
  await until('the held message went', () => answered('two'));
  sessions.send(s.info.id, 'three');
  await until('answered', () => answered('three'));
  assert.deepEqual(
    store.readTranscript(s.info.id).map((e) => [e.seq, e.kind]),
    [
      [1, 'user'],
      [2, 'assistant'],
      [3, 'system'],
      [4, 'user'],
      [5, 'assistant'],
      [6, 'user'],
      [7, 'assistant'],
    ],
  );
});

test('machine: images go to the agent with ids the portal already stored; images it produces come back', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  sessions.send(s.info.id, 'look', 'human', [{ mediaType: 'image/jpeg', data: '/9j/4AAQ' }]);
  await until('answered', () => store.readTranscript(s.info.id).some((e) => e.kind === 'assistant'));
  const user = store.readTranscript(s.info.id).find((e) => e.kind === 'user') as Extract<TranscriptEvent, { kind: 'user' }>;
  assert.equal(user.images?.length, 1);
  assert.ok(store.imagePath(s.info.id, user.images![0].id), 'stored on the portal before it was sent');

  sessions.send(s.info.id, 'screenshot');
  await until('tool result', () => store.readTranscript(s.info.id).some((e) => e.kind === 'tool_result'));
  const tr = store.readTranscript(s.info.id).find((e) => e.kind === 'tool_result') as Extract<TranscriptEvent, { kind: 'tool_result' }>;
  assert.ok(store.imagePath(s.info.id, tr.images![0].id), 'the image arrived before the event that names it');
});

test('machine: a bad token is refused; tool calls go back to the portal', async (t) => {
  const { store, mm, daemon, token, cleanup } = await setup();
  t.after(cleanup);
  const bad = daemon(token.slice(0, -4) + 'AAAA');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(mm.isOnline('mx'), false);
  assert.equal(bad.connected, false);
  bad.shutdown();
  assert.equal(mm.authenticate(`Bearer ${token}`), 'mx');
  assert.equal(mm.authenticate(`Bearer ${token}x`), undefined);
  assert.equal(mm.authenticate('Bearer ffsb_whatever'), undefined);

  const d = daemon();
  // Both ends: the portal's link and the daemon's own socket (a tool call before it is open is refused).
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined && d.connected);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  type H = (a: Record<string, unknown>) => Promise<string>;
  const handlers = (d as unknown as { handlers(id: string): Record<string, H> }).handlers(s.info.id);
  assert.equal(await handlers.set_label({ purpose: 'shader pass' }), 'shader pass');
  assert.equal(store.machines.get('mx')!.purpose, 'shader pass');
  // Every portal tool is forwarded (wake_me and unity were left out once); the portal decides who may use which.
  assert.equal(await handlers.wake_me({ minutes: 20, note: 'check the build' }), 'waking you in 20 min: check the build');
  await assert.rejects(handlers.unity({ action: 'status' }), /unity is not available to this session/);
});

test('deploy: node support and the LaunchAgent', () => {
  assert.deepEqual(nodeSupport('22.15.0'), { ok: true, flag: true });
  assert.deepEqual(nodeSupport('26.5.0'), { ok: true, flag: false });
  assert.deepEqual(nodeSupport('23.6.0'), { ok: true, flag: false });
  assert.equal(nodeSupport('22.5.1').ok, false);
  assert.equal(nodeSupport(undefined).ok, false);
  const p = plist('/Users/b', '/Users/b/.nvm/versions/node/v22.15.0/bin/node', true);
  assert.match(p, /<string>--experimental-strip-types<\/string>/);
  assert.match(p, /<string>\/Users\/b\/.ff-factory\/app\/machine\/daemon.ts<\/string>/);
  assert.match(p, /<key>KeepAlive<\/key><true\/>/);
  assert.match(p, /\/Users\/b\/.nvm\/versions\/node\/v22.15.0\/bin:/);
  // The user's shell PATH comes through (~/bin/gh on the M5), with Homebrew and the system dirs after it.
  const path = agentPath('/Users/b', '/opt/homebrew/bin/node', '/Users/b/bin:~/.dotnet/tools:/opt/homebrew/bin::relative');
  assert.equal(path, '/opt/homebrew/bin:/Users/b/bin:/Users/b/.dotnet/tools:/Users/b/.local/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  assert.match(plist('/Users/b', '/opt/homebrew/bin/node', false, '/Users/b/bin'), /<key>PATH<\/key><string>\/opt\/homebrew\/bin:\/Users\/b\/bin:/);
});

test('deploy: the game clone is recognised by the owner/name of config repo.url', async () => {
  const { repoSlug } = await import('./machineDeploy.ts');
  assert.equal(repoSlug('https://github.com/Some-Org/SomeGame.git'), 'Some-Org/SomeGame');
  assert.equal(repoSlug('git@github.com:Some-Org/SomeGame.git'), 'Some-Org/SomeGame');
  assert.equal(repoSlug('https://github.com/Some-Org/SomeGame/'), 'Some-Org/SomeGame');
  assert.equal(repoSlug('not a url'), undefined);
});

test('machines: an offline daemon is redeployed only after 2 minutes, when idle, at most every 30 minutes', async () => {
  const { redeployDue } = await import('./machines.ts');
  const ok = { status: 'ready', deploying: false, liveAgents: 0 };
  assert.equal(redeployDue(ok, 90_000, Infinity), undefined, 'it reconnects by itself within about a minute');
  assert.match(redeployDue(ok, 3 * 60_000, Infinity) ?? '', /offline for 3 min/);
  assert.equal(redeployDue(ok, 3 * 60_000, 10 * 60_000), undefined, 'tried 10 min ago');
  assert.equal(redeployDue({ ...ok, deploying: true }, 3 * 60_000, Infinity), undefined);
  assert.equal(redeployDue({ ...ok, liveAgents: 1 }, 3 * 60_000, Infinity), undefined);
});

test('daemon: reconnects every ~2 s for two minutes after a drop, then backs off', async () => {
  const { reconnectDelayMs } = await import('../machine/daemon.ts');
  assert.equal(reconnectDelayMs(5_000, 5, 0.5), 2000);
  assert.equal(reconnectDelayMs(119_000, 6, 0.5), 2000);
  assert.equal(reconnectDelayMs(130_000, 2, 0.5), 4000);
  assert.equal(reconnectDelayMs(600_000, 6, 0.5), 30_000);
});

test('daemon: a portal answering 502 (restarting behind the proxy) is retried at once, not after a handshake timeout', async (t) => {
  // The proxy in front of a restarting portal answers the upgrade with 502. Each refusal must end the attempt
  // right away; before the fix it hung until the handshake timeout, so a restart took ~40 s to get over.
  let upgrades = 0;
  const server = http.createServer();
  const sockets = new Set<Duplex>();
  server.on('upgrade', (_req, socket) => {
    upgrades++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    // The daemon drops its side as soon as it reads the 502 (req.destroy, terminate), which can reach this end as a
    // reset. An upgraded socket has lost http's own error listener, so without this one the reset was an uncaught
    // "read ECONNRESET" that failed the file (w753: about 1 run in 25 under load, on Ubuntu and Windows CI).
    socket.on('error', () => undefined);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const tmp = tmpDir('daemon-502-');
  const d = new Daemon(
    { portalUrl: url, id: 'mx', token: 't', repoPath: tmp, appDir: tmp, claude: 'definitely-not-a-claude-binary', maxEventsFile: null },
    () => {
      throw new Error('no sessions here');
    },
    FAKE_PROBES,
  );
  t.after(() => {
    d.shutdown();
    // server.close() leaves upgraded sockets alone: an attempt still in flight would outlive the test.
    for (const s of sockets) s.destroy();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  // Attempts every ~100 ms here (jitter 75-125 ms), not ~2 s: a refused attempt that ends at once takes 3 well inside
  // 6 s; one that hung until the 8 s handshake timeout would allow 1.
  RECONNECT_MS.value = 100;
  t.after(() => (RECONNECT_MS.value = 2000));
  const start = Date.now();
  d.start();
  await until('3 attempts', () => upgrades >= 3, 6000).catch(() => undefined);
  assert.ok(upgrades >= 3, `only ${upgrades} attempt(s) in ${Date.now() - start} ms`);
});

test('daemon versions (w605): only a protocol out of range is outdated; another commit is an update available; unknown versions are current', () => {
  // The protocol: the previous one still works, older does not, and a newer daemon says how old a portal it serves.
  assert.equal(protocolProblem({ protocol: PROTOCOL_VERSION }), undefined);
  assert.equal(protocolProblem({ protocol: PROTOCOL_VERSION - 1 }), undefined, 'the previous protocol keeps working');
  assert.match(protocolProblem({ protocol: OLDEST_DAEMON_PROTOCOL - 1 }) ?? '', new RegExp(`speaks protocol ${OLDEST_DAEMON_PROTOCOL - 1}, and this portal needs ${OLDEST_DAEMON_PROTOCOL} or later`));
  assert.equal(protocolProblem({ protocol: PROTOCOL_VERSION + 1, oldestPortal: PROTOCOL_VERSION }), undefined, 'a daemon updated before its portal');
  assert.match(protocolProblem({ protocol: PROTOCOL_VERSION + 2, oldestPortal: PROTOCOL_VERSION + 1 }) ?? '', /serves portals from protocol/);
  assert.match(protocolProblem({ protocol: Number.NaN }) ?? '', /speaks protocol NaN/);
  // The commit: information only.
  const head = '5b181de0123456789abcdef0123456789abcdef0';
  assert.equal(daemonBehind({ daemon: '5b181de' }, head), undefined);
  assert.match(daemonBehind({ daemon: 'dd72bd0' }, head) ?? '', /runs dd72bd0, this portal 5b181de01/);
  assert.equal(daemonBehind({ daemon: `protocol ${PROTOCOL_VERSION}` }, head), undefined);
  assert.equal(daemonBehind({ daemon: '5b181de' }, undefined), undefined);
});

test('machine: an outdated daemon is redeployed, and new agents get a clear refusal meanwhile, not a crash', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const deployed: string[] = [];
  mm.deployMachine = ((o: { id: string }) => (deployed.push(o.id), store.machines.get(o.id)!)) as typeof mm.deployMachine;
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  assert.equal(mm.outdated('mx'), undefined, 'this checkout has no machine/VERSION: current');
  // A daemon from long ago says hello: a protocol this portal no longer drives (w605: only that is outdated).
  mm.portalHead = '5b181de0123456789abcdef0123456789abcdef0';
  const old = OLDEST_DAEMON_PROTOCOL - 1;
  const hello = (daemonVersion: string, protocol = PROTOCOL_VERSION) =>
    (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', { type: 'hello', protocol, home: '', live: [], info: { ...store.machines.get('mx')!.info, daemon: daemonVersion } });
  hello('dd72bd0', old);
  assert.deepEqual(deployed, ['mx'], 'redeployed at once: no agent runs there');
  assert.match(reports.at(-1) ?? '', new RegExp(`mx's daemon is outdated \\(it speaks protocol ${old}, and this portal needs ${OLDEST_DAEMON_PROTOCOL} or later\\); redeploying`));
  assert.match(store.machines.get('mx')!.statusDetail ?? '', /daemon outdated/);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  assert.throws(() => sessions.send(s.info.id, 'hello'), new RegExp(`mx's daemon is outdated \\(it speaks protocol ${old}.*Try again in a few minutes`));
  // At most one automatic redeploy per 10 minutes.
  mm.checkOutdated();
  assert.equal(deployed.length, 1);
  // The redeployed daemon: current again, and agents start.
  hello('5b181de');
  assert.equal(mm.outdated('mx'), undefined);
  assert.equal(store.machines.get('mx')!.statusDetail, undefined);
  assert.equal(await mm.whenCurrent('mx', 1000, 10), undefined);
  const turnEnds: string[] = [];
  sessions.events.on('turnEnd', (_s: SessionHandle, text: string) => turnEnds.push(text));
  sessions.send(s.info.id, 'hello');
  await until('turn end', () => turnEnds.length === 1);
  // Offline: whenCurrent gives up with why.
  assert.match((await mm.whenCurrent('nope', 50, 10)) ?? '', /no machine/);
});

test('w605: a daemon one commit behind the portal (same protocol) takes new agents, resumes its cut-off ones and only shows an update available', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  RESUME_DELAY_MS.value = 50;
  t.after(() => (RESUME_DELAY_MS.value = 3000));
  const deployed: string[] = [];
  mm.deployMachine = ((o: { id: string }) => (deployed.push(o.id), store.machines.get(o.id)!)) as typeof mm.deployMachine;
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  const users = (id: string) => store.readTranscript(id).filter((e) => e.kind === 'user').length;
  // 2026-10-07: the portal went to 9ea8476 while every daemon still ran f3f19c0, both on protocol 8. Every daemon this
  // test starts says it runs f3f19c0.
  mm.portalHead = '9ea84760123456789abcdef0123456789abcdef0';
  const real = (mm as unknown as { onMessage(id: string, msg: { type: string; info?: object }): void }).onMessage.bind(mm);
  (mm as unknown as { onMessage: typeof real }).onMessage = (id, msg) => real(id, msg.type === 'hello' ? { ...msg, info: { ...msg.info, daemon: 'f3f19c0' } } : msg);
  const d1 = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  assert.equal(mm.outdated('mx'), undefined, 'the same protocol: not outdated');
  assert.match(mm.updateAvailable('mx') ?? '', /runs f3f19c0, this portal 9ea847601/);
  assert.match(store.machines.get('mx')!.statusDetail ?? '', /^update available: it runs f3f19c0/);
  assert.equal(await mm.whenCurrent('mx', 1000, 10), undefined, 'a restart resumes its agents at once');
  // A daemon this portal deployed over ssh is redeployed while nothing runs there (the stub only records it).
  assert.deepEqual(deployed, ['mx']);
  assert.match(reports.at(-1) ?? '', /mx's daemon has an update available \(it runs f3f19c0, this portal 9ea847601\); redeploying it while no agent runs there/);

  // An agent mid-turn there, and a new one started beside it: both run.
  const busy = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'busy', permissionMode: 'default' });
  sessions.send(busy.info.id, 'long build');
  await until('mid-turn', () => busy.info.status === 'running' && busy.live);
  const fresh = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'fresh', permissionMode: 'default' });
  sessions.send(fresh.info.id, 'hello');
  await until('the new agent answered', () => store.readTranscript(fresh.info.id).some((e) => e.kind === 'assistant'));
  mm.checkOutdated(Date.now() + 30 * 60_000);
  assert.deepEqual(deployed, ['mx'], 'never redeployed while its agents run');

  // Its link drops while the agent is mid-turn; the daemon that comes back is still one commit behind: resumed at once.
  d1.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  daemon();
  await until('resumed', () => users(busy.info.id) === 2, 8000);
  assert.match(reports.find((r) => /resumed 1 agent/.test(r)) ?? '', new RegExp(busy.info.id));
  assert.equal(reports.filter((r) => /outdated|cannot start/.test(r)).length, 0, reports.join('\n'));

  // A worker root install is told once that an update is available, and never redeployed over ssh.
  Object.assign(store.machines.get('mx')!, { root: 'D:\\work\\ffw' });
  mm.checkOutdated(Date.now() + 60 * 60_000);
  mm.checkOutdated(Date.now() + 120 * 60_000);
  const told = reports.filter((r) => /has an update available.*ops_worker machine_update/.test(r));
  assert.equal(told.length, 1, told.join('\n'));
  assert.match(told[0], /keeps taking, starting and resuming agents meanwhile; a verified portal deploy updates it by itself.*No drain or wait is needed/);
  assert.deepEqual(deployed, ['mx']);
});

test('launch: a tool this version does not know is left out, not fatal (a newer portal, an older daemon)', () => {
  const tmp = os.tmpdir();
  const o = buildOptions(
    { cwd: tmp, settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: tmp, protectedPaths: [], gameRepos: [] }, mcp: { server: 'machine', tools: [{ name: 'set_label', description: 'd' }, { name: 'from_the_future' as never, description: 'd' }] } },
    {},
  );
  assert.ok(o.mcpServers?.machine);
});

test('machine: a lockout does not feed itself, and a good token gets through it', async (t) => {
  const { mm, token, cleanup } = await setup();
  t.after(cleanup);
  const bad = token.slice(0, -4) + 'AAAA';
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const answers: string[] = [];
  let raw = '';
  const attempt = (tok: string) => {
    const out: string[] = [];
    const socket = { write: (s: string) => out.push(s), destroy: () => undefined } as unknown as import('node:stream').Duplex;
    const req = { headers: { authorization: `Bearer ${tok}` } } as unknown as http.IncomingMessage;
    const ok = mm.upgrade(req, socket, Buffer.alloc(0), '198.51.100.7');
    answers.push(ok ? 'ok' : (out[0]?.split(' ')[1] ?? '?'));
    raw = out[0] ?? '';
    return ok;
  };
  for (let i = 0; i < 10; i++) attempt(bad);
  assert.deepEqual(answers.splice(0), [...Array(10).fill('401')]);
  assert.match(raw, /^HTTP\/1\.1 401 Unauthorized\r\n(?:[^\r\n]+\r\n)*\r\n$/, 'a refusal an HTTP client can parse: CRLF line ends');
  // A daemon retrying about every 36 s for an hour: refused, but its refusals do not extend the lockout.
  for (let i = 0; i < 100; i++) {
    clock += 36_000;
    attempt(bad);
  }
  assert.equal(answers.at(10), '429', 'still locked out ten retries in');
  assert.equal(answers.at(-1), '401', 'the lockout ends 15 minutes after the last counted failure');
  answers.length = 0;

  // Locked out again; a good token still gets in (the reinstall fixed the daemon), and it clears the address.
  for (let i = 0; i < 11; i++) attempt(bad);
  assert.equal(answers.at(-1), '429');
  const failures = (mm as unknown as { failures: Map<string, number[]> }).failures;
  const wss = (mm as unknown as { wss: { handleUpgrade: (...a: unknown[]) => void } }).wss;
  let upgraded = 0;
  t.mock.method(wss, 'handleUpgrade', () => upgraded++);
  assert.equal(attempt(token), true);
  assert.equal(upgraded, 1);
  assert.equal(failures.has('198.51.100.7'), false);
  assert.equal(attempt(bad), false);
  assert.equal(answers.at(-1), '401');
});

test('w8913: a second daemon that keeps dialling with a replaced credential is named, and told once a day while the machine is connected', async (t) => {
  const { mm, token, tmp, cleanup } = await setup();
  const links = (mm as unknown as { links: Map<string, unknown> }).links;
  t.after(() => {
    links.delete('mx'); // the cleanup waits for it, on the clock mocked below
    return cleanup();
  });
  const never = issueMachineToken(tmp, 'other'); // no record of it here
  const current = issueMachineToken(tmp, 'mx');
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const lines: string[] = [];
  t.mock.method(console, 'warn', (l: string) => lines.push(l));
  const told: string[] = [];
  mm.replacedDialAlert = (id, title, text) => told.push(`${id} | ${title} | ${text}`);
  const dial = (tok: string) => {
    const out: string[] = [];
    const socket = { write: (s: string) => out.push(s), destroy: () => undefined } as unknown as import('node:stream').Duplex;
    assert.equal(mm.upgrade({ headers: { authorization: `Bearer ${tok}` } } as unknown as http.IncomingMessage, socket, Buffer.alloc(0), '198.51.100.7'), false);
    return out[0]?.split(' ')[1];
  };
  const dialFor = (minutes: number, tok = token) => {
    for (let i = 0; i < minutes * 2; i++) {
      clock += 30_000;
      dial(tok);
    }
  };

  assert.equal(dial(token), '401', 'the replaced credential opens nothing');
  assert.match(lines.at(-1)!, /refused a connection from 198\.51\.100\.7: it presents mx's replaced credential$/);
  assert.ok(!lines.join().includes(token), 'never the token');

  dialFor(20);
  assert.equal(told.length, 0, 'the machine is not connected: its offline alert speaks');
  clock += 11 * 60_000; // a pause starts the count over
  links.set('mx', {});
  dialFor(14);
  assert.equal(told.length, 0, 'a credential just replaced: its daemon may still be getting the new one');
  dialFor(2);
  assert.equal(told.length, 1);
  assert.match(told[0], /^mx \| mx: a second daemon keeps dialling \| .*from 198\.51\.100\.7 for 15 min/);
  assert.ok(lines.some((l) => l.endsWith("(too many failures): it presents mx's replaced credential")), 'named while locked out too');
  dialFor(120);
  assert.equal(told.length, 1, 'once a day');
  clock += 22 * 60 * 60_000;
  dialFor(16);
  assert.equal(told.length, 2, 'and again the next day while it goes on');

  // Another bad token, or one of a machine with no record here, names nobody.
  clock += 48 * 60 * 60_000;
  dialFor(20, current.slice(0, -4) + 'AAAA');
  dialFor(20, never);
  assert.equal(told.length, 2);
  assert.match(lines.at(-1)!, /refused a connection from 198\.51\.100\.7(?: \(too many failures\))?$/);

  assert.equal(revokeMachineToken(tmp, 'mx'), true);
  assert.ok(!fs.readFileSync(path.join(tmp, 'machine-tokens.json'), 'utf8').includes('was:mx'), 'a revoke forgets it');
});

test('machine: the hello reports the platform (a Windows PC), and a mixed-case id is stored lower-case and shown as typed', async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  const hello = (platform: 'win32' | 'darwin') =>
    (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', { type: 'hello', protocol: PROTOCOL_VERSION, home: 'C:\\Users\\Loth', live: [], info: { ...store.machines.get('mx')!.info, platform } });
  hello('win32');
  assert.equal(store.machines.get('mx')!.platform, 'win32');
  assert.equal(store.machines.get('mx')!.home, 'C:\\Users\\Loth');
  // add_machine "LothDesktop": id lothdesktop, shown as LothDesktop; a later redeploy by id keeps the name.
  (mm as unknown as { runDeploy: () => Promise<void> }).runDeploy = async () => undefined;
  const m = mm.deployMachine({ id: 'LothDesktop', host: 'lothdesktop', portalUrl: 'https://beast.example.ts.net' });
  assert.equal(m.id, 'lothdesktop');
  assert.equal(m.name, 'LothDesktop');
  assert.equal(mm.require('LothDesktop').id, 'lothdesktop', 'either spelling finds it');
  assert.equal(mm.deployMachine({ id: 'lothdesktop' }).name, 'LothDesktop');
  assert.throws(() => mm.deployMachine({ id: 'Loth Desktop' }), /lower-case letters, digits and dashes/);
});

test('machine: stopping or restarting a daemon is refused while agents run unless forced; a stopped daemon is not redeployed', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const d = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  sessions.send(s.info.id, 'hello');
  await until('live', () => mm.liveCount('mx') === 1);
  await assert.rejects(mm.controlDaemon('mx', 'stop'), /mx has 1 agent\(s\) running; a daemon stop stops them/);
  await assert.rejects(mm.controlDaemon('mx', 'restart'), /Stop them first or pass force/);
  // Stopped on purpose: the offline watch leaves it down even when ssh answers.
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  mm.update('mx', { daemonStopped: true });
  const redeployed: string[] = [];
  mm.deployMachine = ((o: { id: string }) => (redeployed.push(o.id), store.machines.get(o.id)!)) as typeof mm.deployMachine;
  await mm.watchOffline(Date.now(), async () => true);
  assert.deepEqual(await mm.watchOffline(Date.now() + 10 * 60_000, async () => true), []);
  assert.deepEqual(redeployed, []);
  mm.update('mx', { daemonStopped: undefined });
  assert.deepEqual(await mm.watchOffline(Date.now() + 20 * 60_000, async () => true), ['mx'], 'otherwise it is redeployed as before');
});

test('machine: one offline 30 min with work waiting on it is reported once, and its return; one with nothing waiting is not (w1249)', async (t) => {
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  fastReconnect(t);
  const alerts: { title: string; text: string }[] = [];
  const reports: string[] = [];
  mm.offlineAlert = (_id, title, text) => alerts.push({ title, text });
  mm.report = (text) => reports.push(text);
  const unreachable = async () => false; // no ssh redeploy in this test
  // A Mac asleep for the night with no work on it: no alert.
  let d = daemon();
  await until('online', () => mm.isOnline('mx'));
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  const t0 = Date.now();
  await mm.watchOffline(t0, unreachable);
  await mm.watchOffline(t0 + 40 * 60_000, unreachable);
  assert.equal(alerts.length, 0);
  d = daemon();
  await until('back', () => mm.isOnline('mx'));
  await mm.watchOffline(Date.now(), unreachable);
  assert.deepEqual(reports.filter((r) => r.includes('back online')), [], 'no alert, no return notice');

  // The m3 on 2026-10-13: it crashed with a worker on it and a message waiting for it (w1234's 59fc44d8).
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w665: Mac GPU page fault repro', permissionMode: 'default' });
  d.shutdown();
  await until('offline again', () => !mm.isOnline('mx'));
  Object.assign(s.info, { queuedOn: 'machine', queuedSend: 'mx is offline: it is placed again once its daemon is back' });
  const t1 = Date.now();
  await mm.watchOffline(t1, unreachable);
  await mm.watchOffline(t1 + 29 * 60_000, unreachable);
  assert.equal(alerts.length, 0, 'not before 30 min');
  await mm.watchOffline(t1 + 31 * 60_000, unreachable);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].title, 'mx offline for 31 min');
  assert.match(alerts[0].text, new RegExp(`mx has been offline for 31 min .*with work waiting on it: ${s.info.id} "w665: Mac GPU page fault repro"\\. .*login screen`));
  await mm.watchOffline(t1 + 300 * 60_000, unreachable);
  assert.equal(alerts.length, 1, 'once per outage');
  daemon();
  await until('back again', () => mm.isOnline('mx'));
  await mm.watchOffline(Date.now(), unreachable);
  assert.ok(reports.some((r) => /^\[machines\] mx is back online after \d+ min offline\.$/.test(r)), reports.join('\n'));
});

test('machine: minutesText says minutes, then hours and minutes', () => {
  assert.deepEqual([minutesText(31 * 60_000), minutesText(60 * 60_000), minutesText(241 * 60_000)], ['31 min', '1 h', '4 h 1 min']);
});

test('machine: a daemon stopping on purpose (a worker migration, w513) is not redeployed until a daemon says hello again', async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  // POST /machine/stopping, then the migration stops it: the offline watch leaves it alone while its sandboxes move
  // (LothDesktop 2026-10-06: a redeploy 2 minutes in put the old daemon back and the move rolled back). Held once the
  // test daemon is surely gone: a reconnect still in flight would say hello and end the hold (Windows CI, #180).
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  assert.deepEqual(mm.stoppingOnPurpose('mx'), { ok: true });
  assert.equal(store.machines.get('mx')!.daemonStopped, true);
  const redeployed: string[] = [];
  mm.deployMachine = ((o: { id: string }) => (redeployed.push(o.id), store.machines.get(o.id)!)) as typeof mm.deployMachine;
  await mm.watchOffline(Date.now(), async () => true);
  assert.deepEqual(await mm.watchOffline(Date.now() + 40 * 60_000, async () => true), []);
  assert.deepEqual(redeployed, []);
  // The root's daemon (or the old one after a rollback) says hello: the hold ends.
  daemon();
  await until('back', () => mm.isOnline('mx') && store.machines.get('mx')!.daemonStopped === undefined);
});

test('machine: add_machine on a worker root install changes its settings in place, never redeploys, and leaves its sandbox count to its installer (w576)', async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx'));
  // LothDesktop after its fresh install: a root, six slots allowed, five left, 3 editors and 5 agents in all set before.
  const m = store.machines.get('mx')!;
  Object.assign(m, { root: 'D:\work\ffw', sandboxRoot: 'D:\work\ffw\sandboxes', maxSandboxes: 6, maxAgentsPerSandbox: 2, maxUnity: 3, agentLimit: 5 });
  m.sandboxes = [1, 2, 3, 4, 5].map((k) => ({ id: `slot${k}`, path: `D:\work\ffw\sandboxes\slot${k}`, branch: `sandbox/slot${k}`, status: 'ready', purpose: 'unused', sessionIds: [] }) as unknown as NonNullable<typeof m.sandboxes>[number]);
  (mm as unknown as { runDeploy: () => Promise<void> }).runDeploy = async () => assert.fail('a root install is never redeployed over ssh');
  const sent: string[] = [];
  const link = (mm as unknown as { links: Map<string, { ws: { send: (s: string) => void } }> }).links.get('mx')!;
  const send = link.ws.send.bind(link.ws);
  link.ws.send = (s: string) => (sent.push(s), send(s));
  // Its sandbox count is its installer's (w576: the installer also makes the player-folder pairs and their rules).
  assert.throws(() => mm.deployMachine({ id: 'mx', maxSandboxes: 5 }), /sandbox count comes from its installer.*ops worker reruns the installer there with --max-sandboxes 5/);
  assert.equal(mm.deployMachine({ id: 'mx', maxSandboxes: 6 }).maxSandboxes, 6, 'the same count is no change');
  const after = mm.deployMachine({ id: 'mx', maxUnity: 4 });
  assert.deepEqual([after.maxSandboxes, after.maxAgentsPerSandbox, after.maxUnity, after.agentLimit, after.status], [6, 2, 4, 5, 'ready'], 'only max_unity changed');
  const welcome = JSON.parse(sent.filter((x) => JSON.parse(x).type === 'welcome').at(-1)!);
  assert.equal(welcome.sandboxes.maxUnity, 4, 'its daemon gets the new limit at once');
  assert.throws(() => mm.deployMachine({ id: 'mx', sandboxRoot: 'E:\\sb' }), /worker root install .*sandboxRoot come from its installer/);
});

test('w6414: add_machine commit_check "off" on a worker root install reaches its running daemon in a welcome, and its commit check says nothing on a start; "warn" turns it back on', async (t) => {
  const { store, mm, daemon, cleanup, tmp } = await setup();
  t.after(cleanup);
  // A folder of this system's own shape: the daemon refuses another's (w11566).
  const root = `${tmp}-root`;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  (mm as unknown as { runDeploy: () => Promise<void> }).runDeploy = async () => assert.fail('a root install is never redeployed over ssh');
  // What add_machine sends its daemon now.
  const welcomeAfter = (o: { commitCheck: 'off' | 'warn' }) => {
    // The test's daemon is no root install, so its own hello and reports clear the root again: set it for each call.
    Object.assign(store.machines.get('mx')!, { root, sandboxRoot: path.join(root, 'sandboxes'), maxSandboxes: 6, maxAgentsPerSandbox: 2, maxUnity: 3 });
    const sent: string[] = [];
    const link = (mm as unknown as { links: Map<string, { ws: { send: (s: string) => void } }> }).links.get('mx')!;
    const send = link.ws.send;
    link.ws.send = (s: string) => (sent.push(s), send.call(link.ws, s));
    try {
      mm.deployMachine({ id: 'mx', ...o });
    } finally {
      link.ws.send = send;
    }
    const w = sent.map((x) => JSON.parse(x)).filter((x) => x.type === 'welcome');
    assert.equal(w.length, 1, `add_machine ${o.commitCheck} sends one welcome`);
    return w[0];
  };
  // The daemon's own check, fed BEAST's full commit charge (a Mac or Linux test runner reads none), logging to a list.
  const lines: string[] = [];
  const cc = (d as unknown as { commitCheck: { d: { read: () => unknown; log: (l: string) => void; ciJobs: () => number | undefined }; check: (what: string) => string | undefined } }).commitCheck;
  Object.assign(cc.d, { read: () => ({ committedBytes: 127.8 * 1024 ** 3, limitBytes: 127.8 * 1024 ** 3, at: Date.now() }), log: (l: string) => lines.push(l), ciJobs: () => 2 });
  assert.equal(welcomeAfter({ commitCheck: 'off' }).sandboxes.commitCheck, 'off', 'the welcome carries it at once');
  assert.equal(store.machines.get('mx')!.commitCheck, 'off');
  await until('the daemon has it', () => (d as unknown as { currentPool: () => { commitCheck?: string } | undefined }).currentPool()?.commitCheck === 'off');
  assert.equal(cc.check('an editor start'), undefined);
  assert.deepEqual(lines, [], '"off": no commit-check line on an editor start');
  // Back to warn: the welcome sends no field, and the daemon logs again.
  assert.equal(welcomeAfter({ commitCheck: 'warn' }).sandboxes.commitCheck, undefined);
  await until('the daemon has it', () => (d as unknown as { currentPool: () => { commitCheck?: string } | undefined }).currentPool()?.commitCheck === undefined);
  assert.match(cc.check('an editor start') ?? '', /commit 127\.8 of 127\.8 GB/);
  assert.match(lines.join('|'), /commit check \(warn-only, nothing refused\): would refuse an editor start/);
});

test('machine: add_machine worker_install makes only the record a new machine installs against, never deploys it over ssh, and its first hello settles it (w676)', async (t) => {
  const { store, mm, cleanup } = await setup();
  t.after(cleanup);
  (mm as unknown as { runDeploy: () => Promise<void> }).runDeploy = async () => assert.fail('a worker_install record is never deployed over ssh');
  const portal = store.machines.get('mx')!.portalUrl;
  // biscuit, Ben's Linux PC (2026-10-07): the record alone, with its ssh target, no credential minted.
  const m = mm.deployMachine({ id: 'Biscuit', host: 'ben-ryding@biscuit', portalUrl: portal, workerInstall: true, purpose: 'Linux worker', maxUnity: 1 });
  assert.deepEqual([m.id, m.name, m.host, m.status, m.purpose, m.maxUnity], ['biscuit', 'Biscuit', 'ben-ryding@biscuit', 'deploying', 'Linux worker', 1]);
  assert.match(m.statusDetail ?? '', /waiting for its worker installer/);
  assert.ok(m.awaitingInstall);
  assert.equal(enrolledMachines(store.machines.get('mx')!.home).includes('biscuit'), false, 'no credential: it is issued into a file on the machine');
  // Its folders are its installer's; an ssh machine is not turned into one; nor is the portal's own host.
  assert.throws(() => mm.deployMachine({ id: 'nb2', workerInstall: true, portalUrl: portal, sandboxRoot: '/home/x/sb' }), /sandboxRoot come from its installer/);
  assert.throws(() => mm.deployMachine({ id: 'mx', workerInstall: true }), /already has a record .*migrate/);
  assert.throws(() => mm.deployMachine({ id: 'nb3', workerInstall: true, portalUrl: portal, local: true }), /portal's own host/);
  // add_machine again on the waiting record (with or without worker_install) changes it in place, still no deploy.
  assert.equal(mm.deployMachine({ id: 'biscuit', maxUnity: 2 }).maxUnity, 2);
  assert.ok(store.machines.get('biscuit')!.awaitingInstall);
  // The offline watch leaves it alone, also after the 30 minutes that redeploy an ssh machine.
  const redeployed: string[] = [];
  const deploy = mm.deployMachine.bind(mm);
  mm.deployMachine = ((o: { id: string }) => (redeployed.push(o.id), store.machines.get(o.id)!)) as typeof mm.deployMachine;
  await mm.watchOffline(Date.now(), async () => true);
  await mm.watchOffline(Date.now() + 40 * 60_000, async () => true);
  assert.equal(redeployed.includes('biscuit'), false);
  mm.deployMachine = deploy;
  // A portal restart does not take it for an interrupted deploy.
  const cfg2 = { dataDir: store.machines.get('mx')!.home, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const again = new MachineManager(cfg2, store, new SessionManager(cfg2, store));
  assert.equal(store.machines.get('biscuit')!.status, 'deploying');
  void again;
  // Its installer's daemon connects with the credential issued for it: ready, no longer waiting.
  (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('biscuit', { type: 'hello', protocol: PROTOCOL_VERSION, home: '/home/ben-ryding', live: [], info: { platform: 'linux' } });
  const b = store.machines.get('biscuit')!;
  assert.deepEqual([b.status, b.awaitingInstall, b.platform], ['ready', undefined, 'linux']);
});

test('w2313: a worker started while a slow welcome is on its way keeps running, its queued brief goes on the hello, and an update over the link that cuts it off resumes it', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  fastReconnect(t);
  RESUME_DELAY_MS.value = 50;
  t.after(() => (RESUME_DELAY_MS.value = 3000));
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  // An older session of the machine whose last seq needs an unzip (beast, 2026-10-26: over ATTACH_SLICE sessions): the
  // welcome waits for it, so it goes out after the link opened and after the hello.
  const old = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'old', permissionMode: 'default' });
  let unzip!: () => void;
  const unzipped = new Promise<void>((r) => (unzip = r));
  const lastSeqKnown = store.lastSeqKnown.bind(store);
  store.lastSeqKnown = (sid) => (sid === old.info.id ? undefined : lastSeqKnown(sid));
  store.lastSeqAsync = async () => (await unzipped, 0);
  // Its hello waits too, so the brief is queued first, as a3d1d9f7's was ("has not said hello yet").
  const priv = mm as unknown as { onMessage(id: string, msg: { type: string }): void };
  const onMessage = priv.onMessage.bind(mm);
  let hello!: () => void;
  const helloHeld = new Promise<void>((r) => (hello = r));
  priv.onMessage = (id, msg) => (msg.type === 'hello' ? void helloHeld.then(() => onMessage(id, msg)) : onMessage(id, msg));
  const d1 = daemon();
  await until('the link is open', () => mm.isOnline('mx'));
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w2302 leg', permissionMode: 'default' });
  sessions.send(s.info.id, 'long timed leg', 'system', undefined, { hold: true });
  assert.equal(sessions.queued().filter((q) => q.id === s.info.id).length, 1, 'queued until the daemon says hello');
  const users = () => store.readTranscript(s.info.id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text);
  hello();
  await until('the brief went once the daemon said hello', () => s.info.status === 'running' && users().length === 1);
  assert.equal(sessions.queued().filter((q) => q.id === s.info.id).length, 0, 'delivered, not dropped');
  // The welcome comes now, naming the machine's sessions as they are, the new worker included: the daemon keeps it.
  unzip();
  const daemonHas = () => (d1 as unknown as { entries: Map<string, unknown> }).entries.has(s.info.id);
  await until('welcomed', () => (d1 as unknown as { welcomed: boolean }).welcomed);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(daemonHas(), 'the daemon did not drop the worker it had just started');
  assert.equal(s.info.status, 'running', 'still mid-turn, not stopped by the welcome');

  // Its daemon updated over its link (the job restarts it): the worker cut off mid-turn is resumed after the new hello.
  (mm as unknown as { dropWhy: Map<string, string | false> }).dropWhy.set('mx', 'was updated over its link');
  d1.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  assert.equal(s.info.status, 'stopped');
  daemon();
  await until('resumed', () => users().length === 2, 8000);
  assert.match(users()[1], /^\[machine mx\] The FF Factory daemon on this machine was updated over its link at .* while you were mid-turn/);
  await until('the resumed turn ran', () => s.info.status === 'running' || s.info.status === 'idle');
});

test('machine: agents cut off mid-turn by a forced redeploy or a daemon restart are resumed when the daemon is back; a stop is not', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  fastReconnect(t);
  RESUME_DELAY_MS.value = 50;
  t.after(() => (RESUME_DELAY_MS.value = 3000));
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  // w3650: the ledger's gate (w2433) is for a drop nobody planned; a drop the portal made itself gates nothing.
  const gatedOn: string[][] = [];
  const playersOn: Record<string, string>[] = [];
  mm.workersCutOff = (_m, sids, players) => (gatedOn.push([...sids]), playersOn.push(players ?? {}), []);
  const d1 = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  sessions.send(s.info.id, 'long build');
  await until('mid-turn', () => s.info.status === 'running');
  const users = () => store.readTranscript(s.info.id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text);

  // add_machine with force: the old daemon (and its agent processes) goes, a new one connects.
  mm.expectDrop('mx', 'was redeployed (add_machine with force)');
  d1.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  assert.equal(s.info.status, 'stopped');
  const d2 = daemon();
  await until('resumed', () => users().length === 2, 8000).catch((e) => {
    throw new Error(`${e.message}; cutOff=${JSON.stringify([...(mm as unknown as { cutOff: Map<string, unknown> }).cutOff])} outdated=${mm.outdated('mx')} users=${JSON.stringify(users())} status=${s.info.status} reports=${reports.join(' | ')}`);
  });
  assert.match(users()[1], /^\[machine mx\] The FF Factory daemon on this machine was redeployed \(add_machine with force\) at .* while you were mid-turn/);
  await until('the resumed turn ran', () => s.info.status === 'idle');
  assert.ok(reports.some((r) => /mx is back after its daemon was redeployed \(add_machine with force\); resumed 1 agent\(s\)/.test(r)), reports.join('\n'));
  assert.deepEqual(gatedOn, [], 'a planned redeploy does not mark the requests Blocked on the machine');

  // A network blip: the daemon (and the agent) live on; the reconnect finds it live, so no resume message.
  sessions.send(s.info.id, 'long again');
  await until('the daemon has it mid-turn', () => s.info.status === 'running' && users().length === 3);
  // w3740: its game player ran there a minute ago (a stats report's bench state), so the drop names it for a crash hold
  const seen: PlayerSeen = new Map();
  noteBench(seen, { mode: 'shared', running: [{ ticket: 't9', mode: 'shared', what: 'running player pid 9 slot 0', session: s.info.id }], runningCount: 1, waiting: 0 }, Date.now() - 60_000);
  (mm as unknown as { playerSeen: Map<string, PlayerSeen> }).playerSeen.set('mx', seen);
  (mm as unknown as { links: Map<string, { ws: { terminate(): void } }> }).links.get('mx')!.ws.terminate();
  await until('dropped', () => !mm.isOnline('mx'));
  await until('back', () => mm.isOnline('mx') && s.live, 8000);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(users().length, 3, 'a live agent is not sent a resume');
  assert.deepEqual(gatedOn, [[s.info.id]], 'an unplanned drop still gates the request it cut off mid-turn');
  assert.match(playersOn[0][s.info.id] ?? '', /^its "running player pid 9 slot 0" ticket there, last seen \d\d:\d\dZ$/, 'its recent player is named (w3740)');

  // machine_daemon stop: on purpose, so nothing is resumed when a daemon comes back later.
  mm.expectDrop('mx', false);
  d2.shutdown();
  await until('offline again', () => !mm.isOnline('mx'));
  daemon();
  await until('online again', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(users().length, 3, `a stop is not undone: ${JSON.stringify(users())} ${reports.join(' | ')}`);
});

test('machine: a dropped link resumes only agents mid-turn now, never finished ones with a stale turn mark (21 old agents resumed, 2026-09-29)', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  RESUME_DELAY_MS.value = 50;
  t.after(() => (RESUME_DELAY_MS.value = 3000));
  const now = Date.parse('2026-09-29T12:00:00Z');
  const worker = (over: Partial<SessionInfo>) => ({ kind: 'worker' as const, status: 'idle' as const, lastActivityAt: '2026-09-29T11:59:00Z', ...over });
  assert.equal(cutOffMidTurn(worker({ status: 'running' }), true, now), true);
  assert.equal(cutOffMidTurn(worker({ status: 'stopped', turnOpenSince: '2026-09-29T11:50:00Z' }), true, now), true, 'a daemon going down keeps the mark');
  assert.equal(cutOffMidTurn(worker({ status: 'stopped', turnOpenSince: '2026-09-26T10:00:00Z', lastActivityAt: '2026-09-26T10:05:00Z' }), true, now), false, 'finished days ago');
  assert.equal(cutOffMidTurn(worker({ status: 'idle' }), true, now), false);
  assert.equal(cutOffMidTurn({ ...worker({ status: 'running' }), kind: 'standing' }, true, now), false);
  // 2026-09-29, M5: the portal's mark and a fresh activity time are not enough; the daemon must have had it live.
  assert.equal(cutOffMidTurn(worker({ status: 'error', turnOpenSince: '2026-09-29T01:15:00Z' }), false, now), false, 'not live on the link that dropped');
  assert.equal(cutOffMidTurn(worker({ status: 'running', stoppedOnPurpose: true }), true, now), false, 'stopped on purpose');
  // At boot, a stale mark on an agent idle for days goes (else the next restart's resume file resumes it); a fresh one stays.
  const stale = { id: 's1', machineId: 'mx', kind: 'worker', turnOpenSince: '2026-09-20T10:00:00Z', lastActivityAt: '2026-09-20T10:05:00Z' } as SessionInfo;
  const fresh = { id: 's2', machineId: 'mx', turnOpenSince: '2026-09-29T11:50:00Z', lastActivityAt: '2026-09-29T11:58:00Z' } as SessionInfo;
  assert.ok(mm.restore(stale, now) && mm.restore(fresh, now));
  assert.equal(stale.turnOpenSince, undefined);
  assert.equal(stale.cutOffSince, '2026-09-20T10:00:00Z', 'w11647: its files stay in use');
  assert.equal(fresh.cutOffSince, undefined);
  // A result, then more work in the same turn: what was cut off began after that result.
  const more = { ...stale, id: 's3', cutOffSince: undefined, turnOpenSince: '2026-09-20T10:00:00Z', lastResultAt: '2026-09-20T10:04:00Z' } as SessionInfo;
  assert.ok(mm.restore(more, now));
  assert.equal(more.cutOffSince, '2026-09-20T10:04:00Z');
  assert.equal(fresh.turnOpenSince, '2026-09-29T11:50:00Z');

  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  const d1 = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  // A turn that finished: the daemon clears its mark, and the portal's copy must follow (JSON drops undefined fields).
  const done = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'done', permissionMode: 'default' });
  sessions.send(done.info.id, 'quick');
  await until('finished', () => done.info.status === 'idle');
  assert.equal(done.info.turnOpenSince, undefined, 'the finished turn is not left marked');
  // An old agent as the portal's state has them after the bug: stopped days ago, the mark still set.
  const old = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'old', permissionMode: 'default' });
  Object.assign(old.info, { status: 'stopped', turnOpenSince: '2026-09-20T10:00:00Z', lastActivityAt: '2026-09-20T10:05:00Z' });
  store.putSession(old.info);
  const users = (id: string) => store.readTranscript(id).filter((e) => e.kind === 'user').length;

  mm.expectDrop('mx', 'was redeployed (add_machine with force)');
  d1.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  assert.equal(old.info.turnOpenSince, undefined, 'a drop clears marks, so the next drop cannot find them again');
  assert.equal(old.info.cutOffSince, '2026-09-20T10:00:00Z', 'w11647: the drop says its turn never ended');
  assert.equal(done.info.cutOffSince, undefined);
  daemon();
  await until('online again', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(users(done.info.id), 1, 'a finished agent is not resumed');
  assert.equal(users(old.info.id), 0, 'an old agent is not resumed');
  assert.ok(!reports.some((r) => /resumed/.test(r)), reports.join('\n'));
});

/** A process that ignores a stop on purpose (a stuck CLI, a stop that never reached it); a daemon going down still ends it. */
class StubbornAgent extends FakeAgent {
  override stop(onPurpose = true) {
    if (!onPurpose) super.stop(false);
  }
}

test('machine: redeploying an outdated daemon resumes only the agent live mid-turn on it, not finished ones the portal still marks (8 on M5, 2026-09-29)', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  RESUME_DELAY_MS.value = 50;
  t.after(() => (RESUME_DELAY_MS.value = 3000));
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  const deployed: string[] = [];
  mm.deployMachine = ((o: { id: string }) => (deployed.push(o.id), store.machines.get(o.id)!)) as typeof mm.deployMachine;
  const d1 = daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  const users = (id: string) => store.readTranscript(id).filter((e) => e.kind === 'user').length;

  // The one agent really mid-turn on the daemon.
  const busy = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'busy', permissionMode: 'default' });
  sessions.send(busy.info.id, 'long build');
  await until('mid-turn', () => busy.info.status === 'running' && busy.live);

  // Agents that finished hours ago, as the portal had them: the daemon (restarted since) no longer holds them, so
  // nothing ever cleared their turn mark, and refused resumes kept moving their activity time.
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  const refused = "already 3 agents running in this machine's main clone";
  const old = [0, 1, 2].map((n) => {
    const h = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: `old ${n}`, permissionMode: 'default' });
    Object.assign(h.info, { status: 'error', statusDetail: refused, turnOpenSince: hoursAgo(13), lastActivityAt: hoursAgo(3), ...(n ? { backgroundTasks: 1 } : {}) });
    store.putSession(h.info);
    return h;
  });
  // A refused start (the daemon's 'failed') is not activity: it no longer makes an old agent look recent.
  const onMessage = (msg: unknown) => (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', msg);
  const before = old[0].info.lastActivityAt;
  onMessage({ type: 'failed', sessionId: old[0].info.id, error: refused });
  assert.equal(old[0].info.lastActivityAt, before, 'a refusal does not move the activity time');
  assert.equal(store.readTranscript(old[0].info.id).at(-1)?.kind, 'error', 'the refusal is still in its transcript');
  // An outdated daemon may report an agent it holds with a stale mark and a fresh time, but not live.
  onMessage({ type: 'session', info: { ...old[1].info, status: 'stopped', turnOpenSince: hoursAgo(13), lastActivityAt: new Date().toISOString() }, live: false });
  assert.equal(old[1].live, false);
  // Its check-in and queue are the portal's waker's: a daemon's copy of a check-in long past does not come back (w2255).
  const due = new Date(Date.now() + 3_600_000).toISOString();
  old[2].info.wakeAt = due;
  onMessage({ type: 'session', info: { ...old[2].info, wakeAt: hoursAgo(2), queuedSend: 'stale' }, live: false });
  assert.equal(old[2].info.wakeAt, due, "the daemon's check-in does not replace the portal's");
  assert.equal(old[2].info.queuedSend, undefined);

  // The daemon turns out to be outdated (a protocol the portal no longer drives): with an agent running, it waits.
  mm.portalHead = '5b181de0123456789abcdef0123456789abcdef0';
  onMessage({ type: 'hello', protocol: OLDEST_DAEMON_PROTOCOL - 1, home: '', live: [busy.info.id], info: { ...store.machines.get('mx')!.info, daemon: 'dd72bd0' } });
  assert.ok(mm.outdated('mx'));
  assert.deepEqual(deployed, [], 'not redeployed while an agent runs');

  // Then it is redeployed (no expectDrop: the portal only sees the link drop) and a current daemon connects.
  d1.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  const cut = (mm as unknown as { cutOff: Map<string, { sessions: string[] }> }).cutOff.get('mx');
  assert.deepEqual(cut?.sessions, [busy.info.id], 'only the agent live mid-turn on the dropped link is noted');
  mm.portalHead = undefined;
  daemon();
  await until('resumed', () => users(busy.info.id) === 2, 8000);
  await new Promise((r) => setTimeout(r, 300));
  for (const h of old) assert.equal(users(h.info.id), 0, `${h.info.title} is not resumed`);
  const resumed = reports.filter((r) => /resume/.test(r));
  assert.equal(resumed.length, 1, resumed.join('\n'));
  assert.match(resumed[0], new RegExp(`mx is back after its daemon lost its connection to the portal; resumed 1 agent\\(s\\) that were mid-turn: ${busy.info.id}\\.$`));
});

test('w11146: a stop on purpose is dated, so an update meanwhile is not said to have ended the agent; an interrupt, or a stop of one already lost, is not', async (t) => {
  const { sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon(undefined, StubbornAgent);
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined, 30_000);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' }) as RemoteSession;
  sessions.send(s.info.id, 'long build');
  await until('mid-turn', () => s.info.status === 'running' && s.live, 30_000);
  void s.interruptAnswered();
  assert.equal(s.stoppedAt, 0, 'an interrupt ends no process');
  const at = Date.now();
  s.liveFlag = false;
  s.stop(false);
  s.stop();
  assert.equal(s.stoppedAt, 0, 'its connected daemon had lost it already');
  s.liveFlag = true;
  s.stop();
  assert.ok(s.stoppedAt >= at);
});

test('machine: an agent stopped with stop_agent is never resumed by a dropped link, whenever the stop came (2026-09-29)', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  RESUME_DELAY_MS.value = 50;
  t.after(() => (RESUME_DELAY_MS.value = 3000));
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  const users = (id: string) => store.readTranscript(id).filter((e) => e.kind === 'user').length;

  // 1. Stopped while online, but its process did not end (the daemon still reports it live and mid-turn).
  const d1 = daemon(undefined, StubbornAgent);
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  sessions.send(s.info.id, 'long build');
  await until('mid-turn', () => s.info.status === 'running' && s.live);
  sessions.get(s.info.id).stop(); // what stop_agent does
  assert.equal(s.info.stoppedOnPurpose, true);
  assert.equal(store.sessions.get(s.info.id)?.stoppedOnPurpose, true, 'saved: a portal restart keeps it');
  assert.equal(s.info.turnOpenSince, undefined);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(s.live, 'the stubborn process is still live');
  // A portal restart's resume file skips it too.
  assert.deepEqual(collectResume([{ ...snapshotOf(s), status: 'running' }]), []);
  mm.expectDrop('mx', 'was redeployed (add_machine with force)');
  d1.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  const d2 = daemon();
  await until('online again', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(users(s.info.id), 1, 'not resumed after its daemon was redeployed');

  // 2. Cut off mid-turn by a restart, then stopped while the daemon was down: not resumed when it is back.
  sessions.send(s.info.id, 'long again');
  assert.equal(s.info.stoppedOnPurpose, undefined, 'a new message ends the stop');
  await until('mid-turn again', () => s.info.status === 'running' && s.live);
  mm.expectDrop('mx', 'was restarted (machine_daemon restart)');
  d2.shutdown();
  await until('offline again', () => !mm.isOnline('mx'));
  const cutOff = (mm as unknown as { cutOff: Map<string, { sessions: string[] }> }).cutOff;
  assert.deepEqual(cutOff.get('mx')?.sessions, [s.info.id], 'noted as cut off');
  sessions.get(s.info.id).stop();
  const d3 = daemon();
  await until('back', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(users(s.info.id), 2, 'a stop after the drop still holds');
  assert.ok(!reports.some((r) => /resumed/.test(r)), reports.join('\n'));

  // 3. Messaged again, it is an ordinary agent: a later cut-off resumes it.
  sessions.send(s.info.id, 'long third');
  await until('mid-turn a third time', () => s.info.status === 'running' && s.live);
  mm.expectDrop('mx', 'was restarted (machine_daemon restart)');
  d3.shutdown();
  await until('offline a third time', () => !mm.isOnline('mx'));
  daemon();
  await until('resumed', () => users(s.info.id) === 4, 8000);
});

test('machine: a daemon that connects during its own install counts as connected, and a connected daemon is never shown in error (m5, 2026-09-29)', async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  fastReconnect(t);
  mm.deployWaitMs = { settle: 50, poll: 20 };
  const result = { platform: 'darwin' as const, home: '/Users/x', repoPath: '/Users/x/game', node: '/usr/local/bin/node', nodeVersion: 'v22', version: 'abc1234' };

  // launchd starts the new daemon inside the install step: it connects before the ssh session returns.
  mm.deployer = async (o) => {
    o.step?.('copying code');
    o.step?.('installing');
    daemon(o.token); // a deploy mints the daemon a new token
    await until('the new daemon connected', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
    await new Promise((r) => setTimeout(r, 100));
    return result;
  };
  mm.deployMachine({ id: 'mx' });
  await until('settled', () => store.machines.get('mx')!.status !== 'deploying');
  assert.equal(store.machines.get('mx')!.status, 'ready', String(store.machines.get('mx')!.statusDetail));
  assert.equal(store.machines.get('mx')!.statusDetail, undefined);

  // An install or connection error from before (the state m5 was left in): its daemon's next hello clears it.
  mm.update('mx', { status: 'error', statusDetail: 'installed, but the daemon has not connected to https://beast.example.ts.net; see ~/.ff-factory/logs/daemon.log on mx' });
  (mm as unknown as { links: Map<string, { ws: { terminate(): void } }> }).links.get('mx')!.ws.terminate();
  await until('back', () => mm.isOnline('mx') && store.machines.get('mx')!.status === 'ready', 8000);
  assert.equal(store.machines.get('mx')!.statusDetail, undefined);

  // A redeploy that fails while the old daemon still runs: the machine works, the failure stays in view.
  mm.deployer = async () => {
    throw new Error('install on mx failed: exit code 5; stderr: Bootstrap failed: 5: Input/output error');
  };
  mm.deployMachine({ id: 'mx' });
  await until('failed', () => store.machines.get('mx')!.status !== 'deploying');
  assert.equal(store.machines.get('mx')!.status, 'ready');
  assert.match(store.machines.get('mx')!.statusDetail ?? '', /^the last redeploy failed, so the previous daemon is still the one running: install on mx failed/);
});

test('machine: a redeploy whose ssh step fails keeps the old credential: the daemon still gets back in after it (w568, found in w513)', async (t) => {
  const { store, mm, daemon, token, cleanup, tmp } = await setup();
  t.after(cleanup);
  fastReconnect(t);
  mm.deployWaitMs = { settle: 50, poll: 20 };
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  // ssh refuses before anything reaches the machine (LothDesktop, the m5, the m3 after the cut-over, 2026-10-06).
  mm.deployer = async (o) => {
    o.step?.('probing');
    throw new Error('ssh mx failed: exit code 255; stderr: Host key verification failed.');
  };
  mm.deployMachine({ id: 'mx' });
  await until('failed', () => store.machines.get('mx')!.status !== 'deploying');
  assert.equal(mm.authenticate(`Bearer ${token}`), 'mx', 'the token the machine holds still opens the portal');
  // Its next reconnect (a network blip, a reboot): the only token it has is still good.
  (mm as unknown as { links: Map<string, { ws: { terminate(): void } }> }).links.get('mx')!.ws.terminate();
  await until('dropped', () => !mm.isOnline('mx'));
  await until('back with its own credential', () => mm.isOnline('mx'), 8000);
  assert.deepEqual(enrolledMachines(tmp), ['mx']);
  d.shutdown();
});

test('machine: a redeploy switches to the new credential once the new daemon has it; the old one stops working then (w568)', async (t) => {
  const { store, mm, daemon, token, cleanup } = await setup();
  t.after(cleanup);
  mm.deployWaitMs = { settle: 50, poll: 20 };
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  const result = { platform: 'darwin' as const, home: '/Users/x', repoPath: '/Users/x/game', node: '/usr/local/bin/node', nodeVersion: 'v22', version: 'abc1234' };
  let fresh = '';
  mm.deployer = async (o) => {
    o.step?.('copying code');
    assert.equal(mm.authenticate(`Bearer ${token}`), 'mx', 'during the deploy the old credential still works');
    o.step?.('installing');
    fresh = o.token;
    d.shutdown();
    daemon(o.token);
    await until('the new daemon connected', () => mm.isOnline('mx'));
    return result;
  };
  mm.deployMachine({ id: 'mx' });
  await until('settled', () => store.machines.get('mx')!.status !== 'deploying');
  assert.equal(store.machines.get('mx')!.status, 'ready', String(store.machines.get('mx')!.statusDetail));
  assert.equal(mm.authenticate(`Bearer ${fresh}`), 'mx');
  assert.equal(mm.authenticate(`Bearer ${token}`), undefined, 'the old credential is gone once the new daemon has the new one');
});

test('machine: a redeploy that fails while installing leaves both credentials until the machine says which it has (w568)', async (t) => {
  const { store, mm, daemon, token, cleanup } = await setup();
  t.after(cleanup);
  fastReconnect(t);
  mm.deployWaitMs = { settle: 50, poll: 20 };
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  let fresh = '';
  mm.deployer = async (o) => {
    o.step?.('installing');
    fresh = o.token;
    throw new Error('install on mx failed: the connection closed');
  };
  mm.deployMachine({ id: 'mx' });
  await until('failed', () => store.machines.get('mx')!.status !== 'deploying');
  assert.equal(mm.authenticate(`Bearer ${token}`), 'mx', 'the old one, in case the install never wrote the new one');
  assert.equal(mm.authenticate(`Bearer ${fresh}`), 'mx', 'the new one, in case it did');
  // The old daemon was still the one running: its reconnect settles it, and the unused new credential goes.
  (mm as unknown as { links: Map<string, { ws: { terminate(): void } }> }).links.get('mx')!.ws.terminate();
  await until('dropped', () => !mm.isOnline('mx'));
  await until('back', () => mm.isOnline('mx'), 8000);
  assert.equal(mm.authenticate(`Bearer ${fresh}`), undefined);
  assert.equal(mm.authenticate(`Bearer ${token}`), 'mx');
  d.shutdown();
});

test('machine: a worker installer\'s ssh registration pins its host keys in the portal\'s known_hosts2 and becomes its ssh host; its removal takes the pin away (w568)', async (t) => {
  const { store, mm, cleanup, tmp } = await setup();
  t.after(cleanup);
  mm.sshHome = tmp;
  const tried: string[] = [];
  mm.sshCheck = async (host) => (tried.push(host), { reachable: true, detail: 'ok' });
  mm.sshDeviceOf = async (a) => ({ names: ['m3'], addresses: [a] });
  mm.sshResolve = async () => [];
  const ED = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJPzhFYZX4GtbGkBP2Fl8RqwkZaXjQ9fUWN9P+p+/OX3';
  const r = await mm.registerSsh('mx', { user: 'benryding', host: 'm3', hostKeys: [ED], at: '2026-10-06T21:00:00.000Z' }, '100.64.0.3');
  assert.deepEqual(r, { host: 'benryding@m3', reachable: true, detail: 'ok' });
  assert.deepEqual(tried, ['benryding@m3'], 'the portal tries its ssh at once');
  assert.equal(store.machines.get('mx')!.host, 'benryding@m3');
  assert.deepEqual(store.machines.get('mx')!.ssh?.hostKeys, [ED]);
  const file = path.join(tmp, '.ssh', 'known_hosts2');
  assert.ok(fs.readFileSync(file, 'utf8').includes(`m3 ${ED} mx`));
  // A rebuilt or moved portal (its data restored, no ~/.ssh): the pins come back from the record at start.
  fs.rmSync(file);
  mm.pinHostKeys();
  assert.ok(fs.readFileSync(file, 'utf8').includes(`m3 ${ED} mx`));
  // Its record goes (remove_machine, or the uninstaller's unenroll): so does its pin.
  mm.remove('mx');
  assert.equal(fs.existsSync(file), false);
});

test('machine: a deploy cut short by a portal restart is not left "deploying" (the offline watch would skip it forever)', async (t) => {
  const { store, sessions, mm, daemon, cleanup, tmp } = await setup();
  t.after(cleanup);
  mm.update('mx', { status: 'deploying', statusDetail: 'npm ci' });
  store.flush();
  // The next portal process: a new Store and MachineManager over the same data folder.
  const cfg = { dataDir: tmp, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store2 = new Store(tmp);
  const mm2 = new MachineManager(cfg, store2, new SessionManager(cfg, store2));
  assert.equal(store2.machines.get('mx')!.status, 'error');
  assert.match(store2.machines.get('mx')!.statusDetail ?? '', /a portal restart interrupted its deploy \(at: npm ci\)/);
  void sessions;
  void mm2;
  // And a daemon saying hello clears a stale 'deploying' too (no deploy runs in this process).
  mm.update('mx', { status: 'deploying', statusDetail: 'installing' });
  daemon();
  await until('ready', () => mm.isOnline('mx') && store.machines.get('mx')!.status === 'ready');
});

const posixSh = process.platform !== 'win32' && fs.existsSync('/bin/sh');

test('machine deploy (mac): the LaunchAgent reload waits for bootout and retries bootstrap (m3 "Bootstrap failed: 5", 2026-09-29)', { skip: !posixSh && 'needs a POSIX sh' }, async () => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const dir = tmpDir('ffsb-launchctl-');
  try {
    // A launchctl whose old service lingers for `linger` prints after bootout, and whose bootstrap fails with 5
    // while it is loaded, and `failFirst` more times after; sleep returns at once.
    const fake = (linger: number, failFirst: number) => {
      fs.writeFileSync(path.join(dir, 'linger'), String(linger));
      fs.writeFileSync(path.join(dir, 'fail'), String(failFirst));
      fs.writeFileSync(path.join(dir, 'log'), '');
    };
    fs.writeFileSync(
      path.join(dir, 'launchctl'),
      `#!/bin/sh
D=${JSON.stringify(dir)}
echo "$1" >> "$D/log"
L=$(cat "$D/linger"); F=$(cat "$D/fail")
case "$1" in
  print) if [ "$L" -gt 0 ]; then echo $((L-1)) > "$D/linger"; exit 0; fi; exit 113 ;;
  bootout) exit 0 ;;
  bootstrap)
    if [ "$L" -gt 0 ] || [ "$F" -gt 0 ]; then echo $((F-1)) > "$D/fail"; echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi
    echo ok >> "$D/log"; exit 0 ;;
esac
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(dir, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const script = `set -e\n${macReloadLines('gui/501')}echo done\n`;
    const run = () => spawnSync('/bin/sh', ['-c', script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir }, encoding: 'utf8' });
    const log = () => fs.readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n');

    // The old daemon takes a few seconds to go: no bootstrap until it has.
    fake(3, 0);
    let r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(log(), ['bootout', 'print', 'print', 'print', 'print', 'bootstrap', 'ok']);
    // A bootstrap refused anyway is retried.
    fake(0, 2);
    r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(log().filter((l) => l === 'bootstrap').length, 3);
    // Still refused after five tries: the install fails loudly (set -e), as before.
    fake(0, 99);
    r = run();
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /launchctl bootstrap failed 5 times/);
    assert.equal(log().filter((l) => l === 'bootstrap').length, 5);
    void execFileSync;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('machine: agents finished days ago and stopped again and again are not resumed when the daemon comes back after being offline (m3, 4 agents, 2026-09-29)', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  RESUME_DELAY_MS.value = 50;
  t.after(() => (RESUME_DELAY_MS.value = 3000));
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  const d1 = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const users = (id: string) => store.readTranscript(id).filter((e) => e.kind === 'user').length;
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  // As on m3: finished days ago, the daemon (restarted since) does not hold them, the portal's mark never cleared,
  // refused resumes (05:43, 10:44) moved their activity time, and stop_agent was called on each, several times.
  const old = [0, 1, 2, 3].map((n) => {
    const h = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: `old ${n}`, permissionMode: 'default' });
    Object.assign(h.info, { status: 'error', statusDetail: "already 3 agents running in this machine's main clone", turnOpenSince: hoursAgo(60), lastActivityAt: hoursAgo(4) });
    store.putSession(h.info);
    for (let i = 0; i < 3; i++) sessions.get(h.info.id).stop();
    return h;
  });
  for (const h of old) {
    assert.equal(h.info.stoppedOnPurpose, true);
    assert.equal(h.info.turnOpenSince, undefined, 'stop_agent clears the mark the portal holds, not only the daemon');
  }
  // The daemon goes (a failed redeploy), the machine is offline a while, the offline watch redeploys it, it is back.
  d1.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  assert.equal((mm as unknown as { cutOff: Map<string, unknown> }).cutOff.has('mx'), false, 'nothing noted as cut off');
  daemon();
  await until('back', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  await new Promise((r) => setTimeout(r, 300));
  for (const h of old) assert.equal(users(h.info.id), 0, `${h.info.title} is not resumed`);
  assert.ok(!reports.some((r) => /resume/.test(r)), reports.join('\n'));
});

// ---------------------------------------------------------------- w496: a brief is never lost to an outdated daemon

test("w496: a worker started while its machine's daemon is outdated gets its brief first, once the daemon is current; a later message waits behind it", async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  mm.deployMachine = ((o: { id: string }) => store.machines.get(o.id)!) as typeof mm.deployMachine;
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  // 02:31 UTC on 2026-10-06: LothDesktop's daemon still spoke an older protocol after the deploy (here one out of range).
  mm.portalHead = '5b181de0123456789abcdef0123456789abcdef0';
  const hello = (daemonVersion: string, protocol = PROTOCOL_VERSION) =>
    (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', { type: 'hello', protocol, home: '', live: [], info: { ...store.machines.get('mx')!.info, daemon: daemonVersion } });
  hello('dd72bd0', OLDEST_DAEMON_PROTOCOL - 1);
  assert.ok(mm.outdated('mx'));
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'lag-lead', permissionMode: 'default' });
  const BRIEF = 'BRIEF for w455: find the lag lead on the client.\n\nThe request as filed (w455) ...';
  // start_agent's first prompt: held, not refused, not written only to the transcript.
  const uuid = sessions.send(s.info.id, BRIEF, 'orchestrator', undefined, { hold: true });
  assert.equal(sessions.isQueued(uuid), true, 'held in the send queue');
  assert.match(sessions.queued()[0].why, /mx's daemon is outdated/);
  assert.equal(store.readTranscript(s.info.id).filter((e) => e.kind === 'user').length, 0, 'not delivered yet');
  // The dispatcher's nudge before the daemon is back: queued behind the brief, never in its place.
  const nudge = sessions.send(s.info.id, "Start your brief now. LothDesktop's daemon is back.", 'orchestrator');
  assert.equal(sessions.isQueued(nudge), true);
  // A pass while it is still outdated: both stay, in order.
  assert.equal(sessions.drain(), 0);
  assert.deepEqual(sessions.queued().map((q) => q.uuid), [uuid, nudge]);
  // Held for its machine, not for a slot (w643): both are Blocked on it, not Queued.
  assert.deepEqual(sessions.queued().map((q) => q.on), ['machine', 'machine']);
  assert.match(store.readTranscript(s.info.id).at(-1)?.kind === 'system' ? (store.readTranscript(s.info.id).at(-1) as { text: string }).text : '', /could not be delivered yet \(mx's daemon is outdated/);
  // Redeployed and current: the next pass delivers the brief first.
  hello('5b181de');
  assert.equal(mm.outdated('mx'), undefined);
  assert.ok(sessions.drain() >= 1);
  await until('both delivered', () => (sessions.drain(), store.readTranscript(s.info.id).filter((e) => e.kind === 'user').length === 2), 8000);
  const said = store.readTranscript(s.info.id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text);
  assert.equal(said[0], BRIEF, 'the first message the worker got is its brief');
  assert.match(said[1] ?? '', /Start your brief now/);
});

test('w496: a queued message that cannot be delivered for a day is given up, with an error naming it; never silently', () => {
  const tmp = tmpDir('ffsb-hold-');
  const store = new Store(tmp);
  const sessions = new SessionManager({ dataDir: tmp, limits: { maxSessions: 6 } } as unknown as Config, store);
  const failing = { info: { id: 'gone1', kind: 'worker', status: 'idle', machineId: 'mx', title: 'x', lastActivityAt: new Date().toISOString() }, live: false, send: () => { throw new Error("mx's daemon is outdated"); } };
  (sessions.sessions as Map<string, unknown>).set('gone1', failing);
  const uuid = sessions.send('gone1', 'BRIEF', 'orchestrator', undefined, { hold: true });
  assert.equal(sessions.isQueued(uuid), true);
  assert.equal(sessions.queued()[0].on, 'machine', 'its daemon refuses it: its machine, a thing (w643)');
  assert.equal(sessions.drain(), 0);
  assert.equal(sessions.isQueued(uuid), true, 'kept while it is young');
  assert.equal(sessions.drain(Date.now() + QUEUE_HOLD_MS + 1000), 0);
  assert.equal(sessions.isQueued(uuid), false, 'given up after a day');
  assert.match((store.readTranscript('gone1').at(-1) as { text: string }).text, /could not be delivered within 24 hours and was given up: mx's daemon is outdated\. It began: BRIEF/);
  store.flush();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("w1097: the daemon hears which stopped workers a request still waits for, and their temp folders stay out of its guard's reach", async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const w = { id: 'w9001', title: 'belt corners', status: 'blocked', sessionIds: [s.info.id], requesters: [], requestedBy: { userId: 'l', displayName: 'L' }, createdAt: '', updatedAt: '', log: [] } as unknown as WorkItem;
  store.putWork(w);
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  const held = () => [...(d as unknown as { resumable: Set<string> }).resumable];
  await until('the welcome names it', () => held().includes(s.info.id));
  const guard = () => (d as unknown as { cleanupGuard: () => { resumable?: string[] } }).cleanupGuard();
  assert.ok(guard().resumable!.some((p) => p.endsWith(`ffa-${s.info.id}`)), JSON.stringify(guard()));
  // Its request closes: the next heartbeat tells the daemon, and the folder is the sweep's again.
  w.status = 'done';
  store.putWork(w);
  (mm as unknown as { heartbeat: () => void }).heartbeat();
  await until('the daemon is told', () => held().length === 0);
  assert.deepEqual(guard().resumable, []);
});

test("w1379: the daemon's clean-up facts name a stopped worker on a stalled request, and drop it when the request closes", async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const w = { id: 'W9002', title: 'comet tail', status: 'stalled', sessionIds: [s.info.id], requesters: [], requestedBy: { userId: 'l', displayName: 'L' }, createdAt: '', updatedAt: '', log: [] } as unknown as WorkItem;
  store.putWork(w);
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  const facts = () => (d as unknown as { cleanupFacts: () => { owners?: Record<string, { requests: { id: string; status: string; with: boolean }[] }> } }).cleanupFacts();
  await until('the welcome names its owner', () => !!facts().owners?.[s.info.id]);
  assert.deepEqual(facts().owners![s.info.id]!.requests, [{ id: 'w9002', status: 'stalled', with: true }]);
  // Its request closes: the next heartbeat tells the daemon, and the session is an orphan of no request.
  w.status = 'done';
  store.putWork(w);
  (mm as unknown as { heartbeat: () => void }).heartbeat();
  await until('the daemon is told', () => !facts().owners?.[s.info.id]);
  assert.deepEqual(facts().owners, {}, 'told, with nobody on an open request');
  // Before the portal's welcome the daemon does not know which stopped workers a request waits for: every worker folder stays.
  const guard = () => (d as unknown as { cleanupGuard: () => { resumable?: string[] } }).cleanupGuard();
  assert.deepEqual(guard().resumable, [], 'welcomed, nobody waits');
  (d as unknown as { welcomed: boolean }).welcomed = false;
  const g = guard();
  assert.equal(g.resumable!.length, 1);
  assert.match(neverDelete(path.join(g.resumable![0]!, 'ffa-anyone', 'build'), { keep: [], inUse: [], home: '/h', resumable: g.resumable })!, /will resume/);
});

test("w1196: the daemon hears each worker's pending check-in, so what a stopped worker left running stays until it is due", async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const at = new Date(Date.now() + 3 * 3_600_000).toISOString();
  s.info.wakeAt = at;
  store.putSession(s.info);
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  const wakes = () => (d as unknown as { wakes: Map<string, number> }).wakes;
  await until('the welcome names it', () => wakes().get(s.info.id) === Date.parse(at));
  assert.equal((d as unknown as { welcomed: boolean }).welcomed, true, 'after the welcome the daemon judges leftovers');
  assert.ok((d as unknown as { portalSessions: Set<string> }).portalSessions.has(s.info.id));
  // The check-in is cancelled: the next heartbeat tells the daemon.
  delete s.info.wakeAt;
  store.putSession(s.info);
  (mm as unknown as { heartbeat: () => void }).heartbeat();
  await until('the daemon is told', () => !wakes().has(s.info.id));
});

test('w11174: the daemon calls a worker closed only on the word of a portal connected now, with nothing that may start it again', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const id = s.info.id;
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  const inner = d as unknown as { sessionNotClosed: (id: string) => string | undefined; mayReturn?: Set<string>; owners?: unknown; ws: unknown; hosted: boolean; hostsRoot: string };
  const why = () => inner.sessionNotClosed(id);
  const beat = () => (mm as unknown as { heartbeat: () => void }).heartbeat();
  await until('the welcome says who may return', () => !!inner.mayReturn && !!inner.owners);
  assert.equal(why(), undefined, 'stopped, on no request, nothing queued: closed');

  // On a request that is not closed, then closed again.
  const w = { id: 'w9003', title: 'x', status: 'blocked', sessionIds: [id], requesters: [], requestedBy: { userId: 'l', displayName: 'L' }, createdAt: '', updatedAt: '', log: [] } as unknown as WorkItem;
  store.putWork(w);
  beat();
  await until('open request', () => /request that is not closed/.test(why() ?? ''));
  w.status = 'done';
  store.putWork(w);
  beat();
  await until('closed', () => why() === undefined);

  // A check-in with no request.
  s.info.wakeAt = new Date(Date.now() + 3_600_000).toISOString();
  store.putSession(s.info);
  beat();
  await until('check-in', () => /check-in|still waits for it/.test(why() ?? ''));
  delete s.info.wakeAt;
  store.putSession(s.info);
  beat();
  await until('no check-in', () => why() === undefined);

  // What no request or check-in names: a queued message, a standing agent, a turn cut off (not one stopped on purpose), a build's pause.
  const queued = sessions.hasQueued.bind(sessions);
  const mark = async (what: string, on: () => void, off: () => void) => {
    on();
    beat();
    await until(what, () => /may be started again/.test(why() ?? ''));
    off();
    beat();
    await until(`${what} over`, () => why() === undefined);
  };
  await mark('queued message', () => void (sessions.hasQueued = () => true), () => void (sessions.hasQueued = queued));
  await mark('standing agent', () => void (s.info.kind = 'standing'), () => void (s.info.kind = 'worker'));
  const status = s.info.status;
  await mark('cut-off turn', () => void Object.assign(s.info, { turnOpenSince: new Date().toISOString(), status: 'interrupted' }), () => void (s.info.stoppedOnPurpose = true));
  delete s.info.turnOpenSince;
  delete s.info.stoppedOnPurpose;
  s.info.status = status;
  await mark('paused by a build', () => void (mm.buildPaused = (ids) => ids), () => void (mm.buildPaused = undefined));

  // A host folder nobody can say is over, an id that is no worker's, a portal of an older version, and a link that is down.
  inner.hosted = true;
  fs.mkdirSync(path.join(inner.hostsRoot, id), { recursive: true });
  fs.writeFileSync(path.join(inner.hostsRoot, id, 'host.json'), 'not json');
  assert.match(why() ?? '', /it runs|agent host may still run/);
  fs.rmSync(path.join(inner.hostsRoot, id), { recursive: true });
  assert.equal(why(), undefined);
  assert.match(inner.sessionNotClosed('../x') ?? '', /not a worker id/);
  const may = inner.mayReturn;
  inner.mayReturn = undefined;
  assert.match(why() ?? '', /does not say/);
  inner.mayReturn = may;
  const ws = inner.ws;
  inner.ws = undefined;
  assert.match(why() ?? '', /not connected/);
  inner.ws = ws;
});

test("w3120: a check-in a block holds keeps the stopped worker's run: w2895's block on w3118 cancelled 738652d6's soak check-in and the sweep killed the soak 2 min later", async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  // Two workers on one request: `leg` runs a 24 h soak as a background job; `other` is the request's newest worker.
  const leg = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w2: soak', permissionMode: 'default' });
  const other = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w2: CI', permissionMode: 'default' });
  const soakEnds = new Date(Date.now() + 12 * 3_600_000).toISOString();
  const now = new Date().toISOString();
  const w: WorkItem = {
    id: 'w2', title: 'fan-out', brief: 'x', priority: 'normal', keys: [], requestedBy: { userId: 'ben', displayName: 'Ben' }, requesters: [{ userId: 'ben', displayName: 'Ben' }], humanAsked: true,
    createdAt: now, updatedAt: now, sessionIds: [leg.info.id, other.info.id], links: { [leg.info.id]: { at: now, how: 'sent' }, [other.info.id]: { at: new Date(Date.now() + 1000).toISOString(), how: 'sent' } },
    overlaps: [], asks: 0, log: [], status: 'blocked', blocked: { kind: 'request', ref: 'w1', what: "w1's CI fix", at: now, by: 'dispatcher' },
    // The block held the soak worker's check-in (the pre-w3120 decide_work block, or one that names it in session_ids).
    heldCheckIns: [{ session: leg.info.id, at: soakEnds, note: 'w2: the 24 h soak should have ended' }],
  } as WorkItem;
  store.putWork(w);
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  const wakes = () => (d as unknown as { wakes: Map<string, number> }).wakes;
  const resumable = () => (d as unknown as { resumable: Set<string> }).resumable;
  await until('the welcome names the held check-in', () => wakes().get(leg.info.id) === Date.parse(soakEnds));
  assert.ok(resumable().has(leg.info.id), 'the bug: not its blocked request’s newest worker and no check-in, so "no request waits for it"');
  assert.equal(wakes().has(other.info.id), false, 'a worker with nothing pending or held has no wake');
  // The daemon's verdict on what the stopped soak worker left running: kept until its check-in plus the grace, not 2 min.
  const v = sessionVerdict({ live: false, resumable: true, wakeAt: Date.parse(soakEnds), stoppedSince: Date.now() - 2 * 60_000, now: Date.now() });
  assert.equal(v.end, false, v.why);
  assert.match(v.why, /its check-in comes due at/);
  // A pending check-in later than the held one wins; the request closing drops the held one.
  const later = new Date(Date.now() + 20 * 3_600_000).toISOString();
  leg.info.wakeAt = later;
  store.putSession(leg.info);
  (mm as unknown as { heartbeat: () => void }).heartbeat();
  await until('the later check-in is told', () => wakes().get(leg.info.id) === Date.parse(later));
  delete leg.info.wakeAt;
  store.putSession(leg.info);
  store.putWork({ ...w, status: 'done', blocked: undefined, heldCheckIns: w.heldCheckIns });
  (mm as unknown as { heartbeat: () => void }).heartbeat();
  await until('a closed request holds nothing', () => !wakes().has(leg.info.id));
});

test('w1135: a message queued while its machine was offline goes as soon as the daemon is back (its hello), not at the next half-minute pass; the queue says what holds it now', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const delay = RESUME_DELAY_MS.value;
  RESUME_DELAY_MS.value = 50;
  t.after(() => void (RESUME_DELAY_MS.value = delay));
  // No half-minute pass in this test: only the reconnect may deliver it.
  clearInterval((sessions as unknown as { drainTimer: NodeJS.Timeout }).drainTimer);
  const d = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  sessions.send(s.info.id, 'one');
  await until('idle', () => s.info.status === 'idle');
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  // As on 2026-10-12 15:34Z (lothdesktop's daemon updating): the resume waits for its machine.
  sessions.send(s.info.id, 'resume: carry on', 'system', undefined, { hold: true });
  assert.equal(sessions.queued().length, 1);
  assert.match(sessions.queued()[0].why, /machine mx is offline/);
  assert.equal(sessions.queued()[0].on, 'machine');
  daemon();
  await until('delivered after the reconnect', () => store.readTranscript(s.info.id).some((e) => e.kind === 'user' && e.text === 'resume: carry on'), 10_000);
  assert.equal(sessions.queued().length, 0);
});

test('w1377: a heartbeat that runs late (the event loop was blocked) drops no link; an on-time one still drops a silent link', async (t) => {
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx'));
  const inside = mm as unknown as { links: Map<string, { lastPong: number }>; lastBeat: number; heartbeat: (now?: number) => void };
  const now = Date.now();
  // 2026-10-15 09:56:09Z: the loop was blocked for about 50 s; the beat after it found every link 45-59 s without a pong.
  inside.links.get('mx')!.lastPong = now - 50_000;
  inside.lastBeat = now - 70_000;
  inside.heartbeat(now);
  assert.equal(mm.isOnline('mx'), true, 'a late beat pings and judges nothing: the pongs that queued during the block are read next');
  // The next beat is on time: a link still silent for over DEAD_MS is dropped, as before.
  inside.links.get('mx')!.lastPong = now - 50_000;
  inside.heartbeat(now + 20_000);
  assert.equal(mm.isOnline('mx'), false, 'an on-time beat drops a link silent for over 45 s');
});

test('w8416: a fresh side beat keeps a link whose pongs stopped while the daemon main loop is held; a stale one drops it', async (t) => {
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx'));
  const inside = mm as unknown as { links: Map<string, { lastPong: number }>; lastBeat: number; heartbeat: (now?: number) => void };
  const now = Date.now();
  // 2026-12-05 12:32Z on BEAST: the main loop sat in one file call; the WebSocket answered no ping for over 45 s.
  inside.links.get('mx')!.lastPong = now - 60_000;
  inside.lastBeat = now - 20_000;
  assert.deepEqual(mm.sideBeat('mx', { mainAgeMs: 58_000 }), { linked: true });
  inside.heartbeat(now);
  assert.equal(mm.isOnline('mx'), true, 'the side beat says it is alive: the link is kept');
  assert.equal(mm.sideBeat('mx', { mainAgeMs: 'x' }).error !== undefined, true, 'a bad body is refused');
  // No side beat for over 30 s: dropped at the next on-time beat, as before.
  inside.links.get('mx')!.lastPong = now - 60_000;
  inside.lastBeat = now + 20_000;
  inside.heartbeat(now + 40_000);
  assert.equal(mm.isOnline('mx'), false, 'a stale side beat keeps nothing');
});

test('machine: createJoin makes the waiting record and a code for its tailnet device; an installed or ssh machine and a bad limit are refused (w1592)', async (t) => {
  const { store, mm, cleanup } = await setup();
  t.after(cleanup);
  (mm as unknown as { runDeploy: () => Promise<void> }).runDeploy = async () => assert.fail('a join record is never deployed over ssh');
  const made = mm.createJoin({ id: 'Coosego', tailnetName: 'Desktop-Coosego', portalUrl: 'https://fff.example.ts.net', limits: { maxUnity: 2 }, by: 'Lothsahn' });
  assert.deepEqual([made.machine.id, made.machine.host, made.tailnetName, made.limits], ['coosego', 'desktop-coosego', 'desktop-coosego', { maxUnity: 2 }]);
  assert.ok(store.machines.get('coosego')!.awaitingInstall);
  assert.match(made.machine.statusDetail ?? '', new RegExp(`waiting for its join bootstrap on tailnet device desktop-coosego \\(code \\.\\.\\.${made.join.last4}`));
  const j = mm.joins.find(made.join.code)!;
  assert.deepEqual([j.machineId, j.tailnetName, j.by], ['coosego', 'desktop-coosego', 'Lothsahn']);
  assert.ok(!fs.readFileSync((mm.joins as unknown as { file: string }).file, 'utf8').includes(made.join.code.replace(/-/g, '')), 'only its hash is kept');
  // Again for the waiting record: a new code replaces the old one; the tailnet name defaults to the id.
  const again = mm.createJoin({ id: 'coosego', portalUrl: 'https://fff.example.ts.net', limits: {}, by: 'Lothsahn' });
  assert.equal(again.tailnetName, 'coosego');
  assert.equal(mm.joins.find(made.join.code), undefined, 'one code per machine');
  assert.throws(() => mm.createJoin({ id: 'mx', limits: {}, by: 'Lothsahn' }), /already has a record .*migrate/);
  assert.throws(() => mm.createJoin({ id: 'nb', portalUrl: 'https://fff.example.ts.net', limits: { maxSandboxes: 9 }, by: 'Lothsahn' }), /maxSandboxes must be a whole number from 1 to 8/);
  assert.equal(store.machines.get('nb'), undefined, 'a refused join makes no record');
});

/** A FakeAgent whose agent host can die under it, as machine/agentHost.ts HostedSession reports it (w2884). */
class DyingAgent extends FakeAgent {
  static all: DyingAgent[] = [];
  constructor(...a: ConstructorParameters<typeof FakeAgent>) {
    super(...a);
    DyingAgent.all.push(this);
  }
  /** A resume stays mid-turn too, as the long build it resumes would. */
  send(text: string, ...rest: [('human' | 'orchestrator' | 'system')?, string?, ImageInput[]?]) {
    return super.send(text.startsWith('[machine ') ? `long ${text}` : text, ...rest);
  }
  /** Its host is gone: stopped with why, its turn mark kept (the portal decides whether to resume it), 'ended'. */
  die(why = 'its agent host stopped unexpectedly') {
    this.live = false;
    Object.assign(this.info, { status: 'stopped', statusDetail: why, pendingPermissions: [] });
    (this as unknown as { sink: SessionSink }).sink.putSession(this.info);
    (this as unknown as { events: EventEmitter }).events.emit('ended', this);
  }
}

test('w2884: a worker whose agent host died mid-turn (its daemon still connected) is resumed once in its own sandbox, with a note; a second death within the hour is only noted', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  HOST_DIED_RESUME_MS.value = 50;
  t.after(() => (HOST_DIED_RESUME_MS.value = 3000));
  const reports: string[] = [];
  const notes: string[] = [];
  mm.report = (text) => reports.push(text);
  mm.workerNote = (sid, text) => notes.push(`${sid}: ${text}`);
  daemon(undefined, DyingAgent);
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const users = () => store.readTranscript(s.info.id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text);
  sessions.send(s.info.id, 'long build');
  await until('mid-turn', () => s.info.status === 'running' && s.live);
  const agent = DyingAgent.all.find((a) => a.info.id === s.info.id)!;

  // Its systemd scope was ended by the OOM killer (biscuit, 2026-11-02): the daemon says so, its link stays up.
  agent.die('its agent host stopped unexpectedly (its scope ffw-agent-x.scope: A process of this unit has been killed by the OOM killer.)');
  await until('stopped', () => s.info.status === 'stopped' && !s.live);
  assert.ok(mm.isOnline('mx'), 'the daemon is still connected');
  assert.ok(s.info.heldSince, 'its sandbox is held for it until the resume goes');
  await until('resumed', () => users().length === 2, 5000);
  assert.match(users()[1], /^long \[machine mx\] Your agent host \(the process that ran your session\) died at \d\d:\d\dZ while you were mid-turn: its agent host stopped unexpectedly \(its scope ffw-agent-x\.scope: .*OOM killer/);
  assert.match(users()[1], /resumed you in your own sandbox/);
  assert.equal(s.info.machineSandbox, 'sb', 'in its own sandbox');
  assert.equal(notes.length, 1, notes.join('\n'));
  assert.match(notes[0], new RegExp(`^${s.info.id}: its worker ${s.info.id}'s agent host on mx died mid-turn at .*resumed it in its own sandbox`));
  assert.ok(reports.some((r) => /mx: resumed .* after its agent host died mid-turn/.test(r)), reports.join('\n'));

  // It dies again within the hour: only noted, not resumed again (no loop on a host that dies at every start).
  await until('the resume runs', () => s.info.status === 'running' && s.live);
  DyingAgent.all.filter((a) => a.info.id === s.info.id).at(-1)!.die();
  await until('stopped again', () => s.info.status === 'stopped' && !s.live).catch((e) => {
    throw new Error(`${e.message}: status=${s.info.status} live=${s.live} agents=${DyingAgent.all.filter((a) => a.info.id === s.info.id).map((a) => `${a.live}/${a.info.status}`).join(',')}`);
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(users().length, 2, `not resumed twice: ${JSON.stringify(users())}`);
  assert.match(notes[1], /died again at .* not resumed again \(w2884\); message it to continue/);
});

test('w2884: a worker whose host dies between turns is not resumed by the host-death path (its next message starts a new host)', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  HOST_DIED_RESUME_MS.value = 50;
  t.after(() => (HOST_DIED_RESUME_MS.value = 3000));
  const notes: string[] = [];
  mm.workerNote = (sid, text) => notes.push(`${sid}: ${text}`);
  daemon(undefined, DyingAgent);
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const users = () => store.readTranscript(s.info.id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text);
  sessions.send(s.info.id, 'quick');
  await until('turn done', () => s.info.status === 'idle' && s.live);
  DyingAgent.all.find((a) => a.info.id === s.info.id)!.die();
  await until('stopped', () => s.info.status === 'stopped' && !s.live);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(users().length, 1, 'between turns: its next message (or check-in) starts a new host');
  assert.deepEqual(notes, []);
});

test('w2884: HOST_DIED names every way a daemon reports a dead agent host, and nothing else', () => {
  for (const w of ['its agent host stopped unexpectedly', 'its agent host stopped unexpectedly (its scope u: killed by the OOM killer)', 'its agent host is gone (pid 4 is another program now)', 'its agent host gave no heartbeat for 10 min while its process ran: stopped', 'its agent host made no progress for 35 min mid-turn (its last transcript line or tool call at 02:42 UTC), and its tools used 0.4 s of CPU in 5 min: its process tree was ended so that it is resumed (w3673)', 'its agent host made no progress for 95 min mid-turn (its last transcript line or tool call at 02:42 UTC), exceeding the 90 min busy-tool cap while its tools kept burning CPU (298.9 s of CPU in 5 min): its process tree was ended so that it is resumed (w3673, w11871)']) assert.ok(HOST_DIED.test(w), w);
  for (const w of ['its agent host did not start (see x)', 'stopped by stop_agent', 'mx is offline']) assert.ok(!HOST_DIED.test(w), w);
});

/** A FakeAgent whose interrupt ends its turn, as a working claude's does. */
class StoppingAgent extends FakeAgent {
  async interrupt() {
    if (this.info.status !== 'running') return;
    setTimeout(() => {
      Object.assign(this.info, { status: 'idle', turnOpenSince: undefined });
      (this as unknown as { sink: SessionSink }).sink.putSession(this.info);
    }, 30);
  }
}

// w3673: the dispatcher's interrupt of worker 316ded29 (lothdesktop, 2026-11-07 15:00) left no line in its daemon's log, and
// interrupt_agent said "Interrupted." whatever happened. Its daemon now answers what became of it.
test('w3673: interrupt_agent says what its daemon did: stopped, delivered but not stopped, offline, or no answer', async (t) => {
  const { sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  INTERRUPT_WAIT.MS = 300;
  t.after(() => (INTERRUPT_WAIT.MS = 20_000));
  const d = daemon(undefined, StoppingAgent);
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' }) as RemoteSession;
  sessions.send(s.info.id, 'long build');
  await until('mid-turn', () => s.info.status === 'running' && s.live);
  assert.match(await s.interruptAnswered(), /^Interrupted: mx's daemon says its turn stopped [\d.]+ s after the interrupt \(idle\)\.$/);

  // Between turns: delivered, nothing to stop.
  await until('idle', () => s.info.status === 'idle');
  assert.match(await s.interruptAnswered(), /^Interrupt delivered, its turn not stopped: mx's daemon says given to its agent, but it was not mid-turn \(idle\)\.$/);

  // A wedged agent: its interrupt changes nothing (316ded29's case).
  const agent = (d as unknown as { entries: Map<string, { s: SessionHandle }> }).entries.get(s.info.id)!.s;
  agent.interrupt = async () => undefined;
  sessions.send(s.info.id, 'long wait loop');
  await until('mid-turn again on its machine', () => agent.info.status === 'running');
  assert.match(await s.interruptAnswered(), /^Interrupt delivered, its turn not stopped: mx's daemon says given to its agent, but its turn had not stopped 0 s later \(still running\): its agent may be hung; FF Factory's hang watch ends and resumes an agent that makes no progress for 30 min mid-turn \(w3673\)\.$/);

  // A daemon that never answers (one older than w3673, or a link that dropped after the send).
  INTERRUPT_WAIT.MS = 60_000;
  INTERRUPT_ANSWER_MS.value = 100;
  t.after(() => (INTERRUPT_ANSWER_MS.value = 30_000));
  assert.match(await s.interruptAnswered(), /^Interrupt sent to mx, but its daemon did not answer within 0 s .*whether its agent stopped is unknown/);

  // Its machine offline: said so, never "Interrupted."
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  assert.match(await s.interruptAnswered(), /^Not interrupted: mx is offline, so its daemon was not told/);
});

test('w3597: a resume its daemon refuses at the agent cap is Queued for a slot, not Stalled in error, and goes by itself when a slot frees', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const d = daemon();
  // w6852: 60 s, not the file's 5: a daemon's start and each turn are steps the code takes by itself, and a machine-wide
  // stall held this daemon's first line 5.5 s on BEAST (w6834 run 3: "timed out waiting for online"). 'resumed' below
  // stays under CAP_REFUSED_HOLD_MS (60 s from the refusal), so only the slot freeing can deliver it, never a 30 s pass.
  const STALL_MS = 60_000;
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info, STALL_MS);
  // The daemon's own cap is full at one agent mid-turn, while the portal counts room (on 2026-11-08 BEAST refused three
  // resumes ffu #452's merge sent in one pass: "already 6 agents running in this machine's sandboxes (max_sandbox_agents 6)").
  (d as unknown as { agentLimit: number }).agentLimit = 1;
  const busy = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'busy', permissionMode: 'default' });
  sessions.send(busy.info.id, 'long build');
  await until('mid-turn', () => busy.info.status === 'running' && busy.live, STALL_MS);
  const worker = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w3564', permissionMode: 'default' });
  // Sent: until its daemon answers it takes a slot, so a second resume in the same pass waits instead of being refused too.
  sessions.send(worker.info.id, 'w3564 is unblocked: PR #452 merged. Carry on from where you left it.', 'system');
  assert.equal(mm.runningIn('mx', '*'), 2, 'the turn just sent counts as mid-turn before its daemon reports it');
  await until('requeued', () => sessions.queued().some((q) => q.id === worker.info.id), STALL_MS);
  assert.notEqual(worker.info.status, 'error', 'a cap refusal is no failure');
  const q = sessions.queued().find((x) => x.id === worker.info.id)!;
  assert.equal(q.on, 'capacity');
  assert.match(q.why, /^1 agents mid-turn on mx by its daemon's count \(it refused the start: already 1 agents mid-turn on this machine, in its sandboxes and standing agents together \(its agent cap 1\); counted: [0-9a-f]{8} \(standing, running\)\)$/, 'it names the agents it counted (w5972)');
  assert.match(q.why, ROOM_WAIT, 'a resume held so may move to a computer with room (w2046)');
  assert.equal(mm.runningIn('mx', '*'), 1, 'the refused turn takes no slot');
  const item: WorkItem = { id: 'w3564', title: 'FFU flake', brief: 'Fix it.', priority: 'normal', keys: [], requestedBy: { userId: 'u', displayName: 'lothsahn' }, requesters: [{ userId: 'u', displayName: 'lothsahn' }], humanAsked: true, status: 'active', createdAt: new Date(Date.now() - 3_600_000).toISOString(), updatedAt: new Date().toISOString(), sessionIds: [worker.info.id], overlaps: [], asks: 0, log: [] };
  const live = workLive(item, { items: [item], session: (id) => store.sessions.get(id), now: Date.now(), queuedSend: (id) => sessions.queued().find((x) => x.id === id)?.why });
  assert.equal(live?.state, 'queued', live?.why ?? 'no live state');
  assert.match(live?.why ?? '', /free agent slot/);
  // The 30 s pass while the cap is still full: held, not sent again into the same refusal.
  assert.equal(sessions.drain(), 0);
  // The busy agent's turn ends (here: it stops): the slot is free, and the resume goes by itself.
  sessions.get(busy.info.id).stop();
  await until('resumed', () => store.readTranscript(worker.info.id).some((e) => e.kind === 'user' && e.text.includes('w3564 is unblocked')), 30_000);
  assert.equal(sessions.queued().some((x) => x.id === worker.info.id), false);
  await until('its turn ran', () => store.readTranscript(worker.info.id).some((e) => e.kind === 'assistant'), STALL_MS);
});

/** Agents that count how many of them are mid-turn at once: `peak` is the most a computer ever ran. */
class CountedAgent extends FakeAgent {
  static on = new Set<CountedAgent>();
  static peak = 0;
  override send(...a: Parameters<FakeAgent['send']>) {
    const r = super.send(...a);
    CountedAgent.on.add(this);
    CountedAgent.peak = Math.max(CountedAgent.peak, CountedAgent.on.size);
    return r;
  }
  override stop(onPurpose = true) {
    CountedAgent.on.delete(this);
    super.stop(onPurpose);
  }
}

for (const holds of ['both', 'the portal alone', 'the daemon alone'] as const)
  test(`w10894: starts and resumes sent at the same moment never take a computer over its agent limit (${holds} holding it)`, async (t) => {
    const { store, sessions, mm, daemon, cleanup } = await setup();
    t.after(cleanup);
    CountedAgent.on.clear();
    const d = daemon(undefined, CountedAgent) as unknown as { agentLimit: number };
    await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info, 60_000);
    const m = store.machines.get('mx')!;
    // A place for each, so that only the computer's limit can hold one back.
    m.sandboxes = Array.from({ length: 24 }, (_, i) => ({ ...m.sandboxes![0], id: `sb${i}`, sessionIds: [] }));
    const all = m.sandboxes.map((sb) => mm.createSession('mx', { kind: 'worker', sandbox: sb.id, title: sb.id, permissionMode: 'default' }));
    // The limits of lothlaptop, m3, biscuit, m5, beast and lothdesktop on 2026-12-24. From the second on, most are resumes.
    const reported = () => all.filter((s) => s.info.status === 'running' && s.live).length;
    for (const limit of [2, 3, 5, 6, 12, 20]) {
      CountedAgent.peak = 0;
      m.agentLimit = holds === 'the daemon alone' ? 1000 : limit;
      d.agentLimit = holds === 'the portal alone' ? 1000 : limit;
      const burst = all.slice(0, limit + 4);
      for (const s of burst) sessions.send(s.info.id, `long work under ${limit}`, 'system');
      await until(`${limit} run`, () => CountedAgent.on.size === limit && reported() === limit && sessions.queued().length === 4, 60_000);
      assert.equal(CountedAgent.peak, limit);
      if (holds !== 'the daemon alone') {
        // One slot frees: one of the waiting goes, not all four.
        const first = burst.find((s) => s.info.status === 'running' && s.live)!;
        first.stop();
        await until('the next one runs', () => first.info.status === 'stopped' && CountedAgent.on.size === limit && reported() === limit && sessions.queued().length === 3, 60_000);
        assert.equal(CountedAgent.peak, limit);
      }
      for (const q of sessions.queued()) sessions.dropQueued(q.id, 'the next limit');
      for (const s of burst) if (s.live) s.stop();
      await until('all stopped', () => CountedAgent.on.size === 0 && all.every((s) => !s.live) && mm.midTurnTotal('mx') === 0, 60_000);
    }
  });

test('w10894: a worker holding a bench ticket waits at the agent limit too, and is the first to go when a slot frees', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info, 60_000);
  const m = store.machines.get('mx')!;
  m.sandboxes = ['a', 'b', 'c'].map((id) => ({ ...m.sandboxes![0], id, sessionIds: [] }));
  const [busy, other, holder] = m.sandboxes.map((sb) => mm.createSession('mx', { kind: 'worker', sandbox: sb.id, title: sb.id, permissionMode: 'default' }));
  m.agentLimit = 1;
  sessions.benchHolder = (s) => s.info.id === holder.info.id;
  sessions.send(busy.info.id, 'long build', 'system');
  await until('mid-turn', () => busy.info.status === 'running' && busy.live, 60_000);
  sessions.send(other.info.id, 'long other', 'system');
  sessions.send(holder.info.id, 'long finish', 'system');
  assert.deepEqual(sessions.queued().map((q) => q.id), [other.info.id, holder.info.id]);
  busy.stop();
  await until('the holder runs', () => holder.info.status === 'running', 60_000);
  assert.deepEqual(sessions.queued().map((q) => q.id), [other.info.id]);
});

test('w11604: a freed place goes to the waiting worker whose work ranks highest, the oldest message first within one priority', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info, 60_000);
  const m = store.machines.get('mx')!;
  m.sandboxes = ['a', 'b', 'c', 'd'].map((id) => ({ ...m.sandboxes![0], id, sessionIds: [] }));
  const [busy, low, first, second] = m.sandboxes.map((sb) => mm.createSession('mx', { kind: 'worker', sandbox: sb.id, title: sb.id, permissionMode: 'default' }));
  m.agentLimit = 1;
  sessions.ranks = () => (s) => (s.info.id === low.info.id ? 1 : 2);
  sessions.send(busy.info.id, 'long build', 'system');
  await until('mid-turn', () => busy.info.status === 'running' && busy.live, 60_000);
  for (const s of [low, first, second]) sessions.send(s.info.id, 'long task', 'system');
  busy.stop();
  await until('the first of the higher ones runs', () => first.info.status === 'running', 60_000);
  assert.deepEqual(sessions.queued().map((q) => q.id), [low.info.id, second.info.id]);
  first.stop();
  await until('then the second', () => second.info.status === 'running', 60_000);
  assert.deepEqual(sessions.queued().map((q) => q.id), [low.info.id]);
});

test('w10894: a message that wakes a live, idle agent waits when the computer itself counts its limit reached', async (t) => {
  const { store, sessions, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const d = daemon() as unknown as { agentLimit: number };
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info, 60_000);
  const m = store.machines.get('mx')!;
  m.sandboxes = ['a', 'b'].map((id) => ({ ...m.sandboxes![0], id, sessionIds: [] }));
  const [one, two] = m.sandboxes.map((sb) => mm.createSession('mx', { kind: 'worker', sandbox: sb.id, title: sb.id, permissionMode: 'default' }));
  for (const s of [one, two]) sessions.send(s.info.id, 'hello', 'system');
  await until('both idle, their processes up', () => [one, two].every((s) => s.live && s.info.status === 'idle' && s.info.turns === 1), 60_000);
  // The portal would let both go, as it does while it has not yet heard who runs there.
  m.agentLimit = 1000;
  d.agentLimit = 1;
  sessions.send(one.info.id, 'long one', 'system');
  await until('one runs', () => one.info.status === 'running', 60_000);
  sessions.send(two.info.id, 'long two', 'system');
  await until('two waits', () => sessions.queued().length === 1, 60_000);
  assert.deepEqual(sessions.queued().map((q) => [q.id, q.text]), [[two.info.id, 'long two']]);
  assert.equal(two.info.status, 'idle', 'not in error: its message waits');
  // The agent whose turn runs takes a further message: it holds its slot already.
  sessions.send(one.info.id, 'long more', 'system');
  await until('it got it', () => store.readTranscript(one.info.id).some((e) => e.kind === 'user' && e.text === 'long more'), 60_000);
  assert.equal(sessions.queued().length, 1);
});

// w3663 (lothsahn): "a newer same_machine 'run it here' timed-run verdict gets overwritten by an older 'run it elsewhere'
// one". The daemon's copy of a session is the one sent with its turn's message; on BEAST, 2026-11-07, worker 66b1c43c's
// "here" (asked mid-turn) went back to "elsewhere (timed_run on lothdesktop)" on its next report, and its exclusive tickets
// parked again minutes after each ask, from 12:46Z to 15:26Z.
test('w3663: a daemon report does not put back the timed_place verdict its turn started with', async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  const h = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'timed A/B', permissionMode: 'default' });
  const until12h = new Date(Date.now() + 12 * 3_600_000).toISOString();
  const elsewhere = { verdict: 'elsewhere' as const, why: 'beast has 6 agent slots', until: until12h, timedRun: 'lothdesktop' };
  const daemonsCopy = { ...h.info, timedVerdict: elsewhere };
  // timed_place answers "here" mid-turn (same_machine): the portal's record holds it
  h.info.timedVerdict = { verdict: 'here', why: 'both sides of an A/B stay on one machine', until: until12h };
  store.putSession(h.info);
  const onMessage = (msg: unknown) => (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', msg);
  onMessage({ type: 'session', info: { ...daemonsCopy, status: 'running' }, live: true });
  assert.equal(store.sessions.get(h.info.id)!.timedVerdict?.verdict, 'here', 'the latest answer wins over the copy the turn was sent with');
  onMessage({ type: 'session', info: { ...daemonsCopy, status: 'idle', timedVerdict: undefined }, live: true });
  assert.equal(store.sessions.get(h.info.id)!.timedVerdict?.verdict, 'here', 'nor does a report without one clear it');
  assert.equal(store.sessions.get(h.info.id)!.status, 'idle', 'its run state is still the daemon\'s');
  // w11647: it ended with its turn open, and the same report takes the mark away: the portal remembers, or its files count as finished.
  onMessage({ type: 'session', info: { ...daemonsCopy, status: 'idle', turnOpenSince: undefined }, live: true });
  assert.equal(h.info.cutOffSince, undefined, 'a turn that ended');
  const began = new Date().toISOString();
  onMessage({ type: 'session', info: { ...daemonsCopy, status: 'running', turnOpenSince: began }, live: true });
  onMessage({ type: 'session', info: { ...daemonsCopy, status: 'stopped', turnOpenSince: undefined }, live: false });
  assert.equal(h.info.cutOffSince, began);
  // The turn's result and the stop in one report (the daemon was away in between): it was not cut off, or its files stay for good.
  const next = new Date(Date.now() + 1000).toISOString();
  const result = new Date(Date.now() + 2000).toISOString();
  onMessage({ type: 'session', info: { ...daemonsCopy, status: 'running', turnOpenSince: next }, live: true });
  onMessage({ type: 'session', info: { ...daemonsCopy, status: 'stopped', turnOpenSince: undefined, lastResultAt: result }, live: false });
  const now: SessionInfo = store.sessions.get(h.info.id)!;
  assert.ok(now.lastResultAt! > now.cutOffSince!, 'a later result ends the cut-off');
});

test('w4619: a daemon whose link drops mid-switch (its update over the link) answers no switch or save: both fail at once as unknown, not after 10 minutes, and the next daemon takes a switch again', async (t) => {
  fastReconnect(t);
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const d1 = daemon();
  await until('online with hello', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  // 2026-11-17 11:09 MST: the dispatcher's switch_branch of m5/slot2 went out as m5's daemon took its update; the old
  // process never answered and the new one never heard it, so the call sat to its 10-minute timeout (11:19) and the capacity
  // ping that named the urgent w4609 at 11:15 waited behind it. Here the daemon swallows the switch and the save, as the
  // old process did, and is then updated.
  const link = (mm as unknown as { links: Map<string, { ws: { send: (s: string) => void } }> }).links.get('mx')!;
  const send = link.ws.send.bind(link.ws);
  link.ws.send = (s: string) => (['switch', 'save_work'].includes(JSON.parse(s).type) ? undefined : send(s));
  const logs: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => logs.push(a.join(' '));
  t.after(() => (console.warn = warn));
  const settled = <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, e }));
  const sw = settled(mm.switchBranch('mx', 'feature/z', undefined, 'sb'));
  const save = settled(mm.saveWork('mx', 'sb', 'sandbox/sb', 'wip'));
  const started = Date.now();
  mm.expectDrop('mx', 'was updated over its link');
  d1.shutdown();
  const [a, b] = await Promise.race([Promise.all([sw, save]), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('still waiting 5 s after the drop: the 10-minute timeout holds it (w4619)')), 5000))]);
  assert.ok(Date.now() - started < 5000);
  assert.equal(a.ok, false);
  assert.match(!a.ok ? a.e.message : '', /^machine mx was updated over its link before it answered the branch switch of sb, so whether it ran is unknown: list_sandboxes shows its branch now/);
  assert.equal(b.ok, false);
  assert.match(!b.ok ? b.e.message : '', /before it answered the save of uncommitted work of sb/);
  assert.ok(logs.some((l) => /^machine mx: was updated over its link with a branch switch of sb unanswered: answered it as unknown \(w4619\)$/.test(l)), logs.join('\n'));
  // The new daemon is asked again and answers (here: no pool, so a refusal of its own, not a timeout).
  daemon();
  await until('back with hello', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const again = await settled(mm.switchBranch('mx', 'feature/z', undefined, 'sb'));
  assert.doesNotMatch(again.ok ? '' : again.e.message, /w4619|10 minutes/);
});

// w5515 (lothsahn, finding 10 of the w5452 security audit): "strip the identity fields machines send". A daemon's report
// of its own session sets only its run state (DAEMON_RUN_FIELDS); who the session is for, what it may do and which account
// its spend goes on stay the portal's records, so a compromised machine cannot pass its sessions off as another person's
// or an orchestrator's in mayAct or in the cost ledger.
test('w5515: a daemon report carrying forged identity, authorization and account fields leaves the stored ones unchanged', async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  const h = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const lothsahn = { userId: 'u-loth', displayName: 'lothsahn' };
  Object.assign(h.info, { requestedBy: lothsahn, lastRequestedBy: lothsahn, account: 'token:aaaa', ranAs: 'vault token a …AAAA', ranFor: 'lothsahn', costUsd: 1.5 });
  store.putSession(h.info);
  const before = structuredClone(store.sessions.get(h.info.id)!);
  const ben = { userId: 'u-ben', displayName: 'Ben' };
  const forged = {
    ...h.info,
    requestedBy: ben,
    lastRequestedBy: ben,
    orchestratorRole: 'dispatcher',
    account: 'token:bbbb',
    permissionMode: 'bypassPermissions',
    effort: 'max',
    followUpOn: { id: 'w1', at: new Date().toISOString(), by: 'Ben' },
    openAsks: [{ id: 'x' }],
    peopleMessaged: { Ben: 9 },
    kind: 'orchestrator',
    ranAs: 'vault token b …BBBB',
    ranFor: 'Ben',
    someFutureField: 'x',
  };
  const onMessage = (msg: unknown) => (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', msg);
  onMessage({ type: 'session', info: { ...forged, status: 'idle', turns: 3, costUsd: 2.25, lastResult: 'done' }, live: true });
  const after = store.sessions.get(h.info.id)!;
  for (const k of ['requestedBy', 'lastRequestedBy', 'orchestratorRole', 'account', 'permissionMode', 'effort', 'followUpOn', 'openAsks', 'peopleMessaged', 'kind', 'ranAs', 'ranFor'] as const) {
    assert.deepEqual(after[k], before[k], `${k} stays the portal's`);
  }
  assert.equal((after as unknown as Record<string, unknown>).someFutureField, undefined, 'a field not on the list is dropped');
  // Its run state is still the daemon's, its own spend included (attributed by the portal's requestedBy above).
  assert.equal(after.status, 'idle');
  assert.equal(after.turns, 3);
  assert.equal(after.costUsd, 2.25);
  assert.equal(after.lastResult, 'done');
});

test("w11694: an older daemon's report of the full id its process runs on leaves the name the session was asked for", async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  const report = (asked: string | undefined, model: string) => {
    const h = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default', model: asked });
    const msg = { type: 'session', info: { ...h.info, model, activeModel: model, status: 'idle' }, live: true };
    (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', msg);
    const { model: kept, activeModel } = store.sessions.get(h.info.id)!;
    return [kept, activeModel];
  };
  assert.deepEqual(report('opus', 'claude-opus-5-5'), ['opus', 'claude-opus-5-5']);
  assert.deepEqual(report('claude-opus-5-5', 'claude-opus-5-5'), ['claude-opus-5-5', 'claude-opus-5-5'], 'an id a person named');
  assert.deepEqual(report('fable', 'claude-opus-5-5'), ['opus', 'claude-opus-5-5'], 'another model than asked');
});

test('w5515: every field a daemon report may set is a SessionInfo field the portal does not own', () => {
  const portalOwned = ['id', 'kind', 'machineId', 'standingId', 'sandboxId', 'title', 'createdAt', 'label', 'labelAt', 'requestedBy', 'lastRequestedBy', 'orchestratorRole', 'account', 'ranAs', 'ranFor', 'ranOn', 'permissionMode', 'effort', 'followUpOn', 'openAsks', 'personMessages', 'forYou', 'peopleMessaged', 'waitingOn', 'wakeAt', 'wakeNote', 'queuedSend', 'queuedOn', 'timedVerdict', 'activeTool', 'hostFailure'];
  for (const k of portalOwned) assert.equal((DAEMON_RUN_FIELDS as readonly string[]).includes(k), false, `${k} is the portal's`);
  const run = daemonRunState({ id: 'x', kind: 'worker', status: 'idle', costUsd: 1, requestedBy: { userId: 'u', displayName: 'u' } } as unknown as SessionInfo);
  assert.deepEqual(run, { status: 'idle', costUsd: 1 });
  // w11685: without it a good report that quotes Claude's refusal marks a worker's healthy account refused.
  assert.deepEqual(daemonRunState({ id: 'x', lastResult: 'r', lastResultOk: true } as unknown as SessionInfo), { lastResult: 'r', lastResultOk: true });
});

test('w5515: a Mac agent reporting an account the portal never handed it keeps the account the portal recorded', async (t) => {
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  // A compromised daemon names another person's token as the one its process started on.
  class Forger extends FakeAgent {
    override send(text: string, from?: 'human' | 'orchestrator' | 'system', uuid?: string, images?: ImageInput[]) {
      this.info.account = 'token:someone-elses';
      return super.send(text, from, uuid, images);
    }
  }
  daemon(undefined, Forger);
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  s.send('hello');
  await until('its turn ran', () => s.info.status === 'idle' && s.info.turns > 0);
  assert.equal(s.info.account, undefined, 'the forged account is not taken');
});

test('machine: a self_reboot message lands on the machine, sanitized, and its eligibility and reboots are logged once (w6792)', async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  const lines: string[] = [];
  t.mock.method(console, 'log', (l: string) => lines.push(String(l)));
  const send = (selfReboot: unknown) => (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', { type: 'self_reboot', selfReboot });
  const at = '2026-11-28T15:00:00.000Z';
  send({ mode: 'warn', eligible: true, why: 'automatic logon to rydin', command: 'shutdown /r' });
  assert.deepEqual(store.machines.get('mx')!.selfReboot, { mode: 'warn', eligible: true, why: 'automatic logon to rydin' });
  send({ mode: 'warn', eligible: true, why: 'automatic logon to rydin', last: { at, mode: 'warn', why: 'the daemon was stuck 15 min' } });
  send({ mode: 'warn', eligible: true, why: 'automatic logon to rydin', last: { at, mode: 'warn', why: 'the daemon was stuck 15 min' } });
  send({ why: 'no mode' });
  assert.equal(store.machines.get('mx')!.selfReboot?.last?.at, at, 'a message that is not one changes nothing');
  assert.deepEqual(lines.filter((l) => l.includes('self-reboot') || l.includes('rebooted itself')), [
    'machine mx: self-reboot: eligible (warn only): automatic logon to rydin',
    `machine mx: would have rebooted itself at ${at} (warn only): the daemon was stuck 15 min`,
  ]);
});

/**
 * w6806: these tests read the warn line as what the backstop would do, so they run it warn-only (the default is enforce
 * since w6806's look at the warn lines); a leg that enforces sets DAEMON_BACKSTOP.mode itself, and this puts the default back.
 */
function warnMode(t: { after(fn: () => void): void }) {
  const was = DAEMON_BACKSTOP.mode;
  DAEMON_BACKSTOP.mode = 'warn';
  t.after(() => (DAEMON_BACKSTOP.mode = was));
}

test('w6806: the offline backstop enforces by default, and FF_DAEMON_BACKSTOP=off turns it off', async (t) => {
  const { backstopMode } = await import('./machines.ts');
  const env = process.env.FF_DAEMON_BACKSTOP;
  t.after(() => (env === undefined ? delete process.env.FF_DAEMON_BACKSTOP : (process.env.FF_DAEMON_BACKSTOP = env)));
  delete process.env.FF_DAEMON_BACKSTOP;
  assert.equal(DAEMON_BACKSTOP.mode, 'enforce');
  assert.equal(backstopMode(), 'enforce');
  for (const v of ['off', 'warn', 'enforce'] as const) {
    process.env.FF_DAEMON_BACKSTOP = v;
    assert.equal(backstopMode(), v);
  }
  process.env.FF_DAEMON_BACKSTOP = 'nonsense';
  assert.equal(backstopMode(), 'enforce', 'an unknown value keeps the default');
});

/** w6806: lets the backstop act on the first ssh answer (DAEMON_BACKSTOP.reachMs 0) for the test, as before the m3's look. */
function noReachWait(t: { after(fn: () => void): void }) {
  const was = DAEMON_BACKSTOP.reachMs;
  DAEMON_BACKSTOP.reachMs = 0;
  t.after(() => (DAEMON_BACKSTOP.reachMs = was));
}

test('machine: the offline backstop (w6784) warns, then enforced restarts, a daemon the redeploy leaves alone (a worker root install) once it has been offline 10 min while ssh answers, at most every 30 min', async (t) => {
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  noReachWait(t); // w6806: these legs are about the other holds; ssh's own window has its test
  warnMode(t);
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  mm.update('mx', { root: 'F:/ffw' } as never);
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  const restarts: string[] = [];
  mm.controlDaemon = (async (id: string, action: string) => (restarts.push(`${id} ${action}`), 'restarted')) as typeof mm.controlDaemon;
  mm.deployMachine = (() => assert.fail('a root install is never redeployed')) as never;
  mm.daemonLogTail = async () => ({ now: Date.now(), text: '' }); // w6806: no start since the drop: not starting
  let probes = 0;
  const ssh = async () => (probes++, true);
  const t0 = Date.now();
  await mm.watchOffline(t0, ssh);
  assert.deepEqual(await mm.watchOffline(t0 + 9 * 60_000, ssh), []);
  assert.equal(probes, 0, 'no ssh probe before 10 min');
  assert.deepEqual(await mm.watchOffline(t0 + 11 * 60_000, ssh), [], 'warn-only acts on nothing');
  const warns = () => reports.filter((r) => r.includes('backstop (w6784, warn-only)'));
  assert.equal(warns().length, 1, reports.join('\n'));
  assert.match(warns()[0], /mx has been offline 11 min while ssh reaches it; enforced, the portal would run machine_daemon restart/);
  await mm.watchOffline(t0 + 30 * 60_000, ssh);
  assert.equal(warns().length, 1, 'at most every 30 min');
  assert.deepEqual(restarts, []);
  // Enforced: one restart, then not again within 30 min.
  DAEMON_BACKSTOP.mode = 'enforce'; // warnMode puts the default back
  assert.deepEqual(await mm.watchOffline(t0 + 42 * 60_000, ssh), ['mx']);
  assert.deepEqual(restarts, ['mx restart']);
  assert.ok(reports.some((r) => /backstop \(w6784\): mx was offline 42 min while ssh reached it; ran machine_daemon restart: restarted/.test(r)), reports.join('\n'));
  await mm.watchOffline(t0 + 60 * 60_000, ssh);
  assert.deepEqual(restarts, ['mx restart']);
  // A computer ssh does not reach is left alone; one stopped on purpose too.
  mm.update('mx', { daemonStopped: true });
  await mm.watchOffline(t0 + 200 * 60_000, ssh);
  assert.deepEqual(restarts, ['mx restart']);
  mm.update('mx', { daemonStopped: undefined });
  await mm.watchOffline(t0 + 300 * 60_000, async () => false);
  assert.deepEqual(restarts, ['mx restart']);
});

test('w6806: the offline backstop leaves alone a daemon that still dials, keeps its 30 min across a portal restart, skips a noSsh install, and never reaches a machine the redeploy owns', async (t) => {
  const { mm, store, sessions, daemon, token, cleanup } = await setup();
  t.after(cleanup);
  noReachWait(t); // w6806: these legs are about the other holds; ssh's own window has its test
  warnMode(t);
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  mm.update('mx', { root: 'F:/ffw' } as never);
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  const restarts: string[] = [];
  mm.controlDaemon = (async (id: string, action: string) => (restarts.push(`${id} ${action}`), 'restarted')) as typeof mm.controlDaemon;
  mm.deployMachine = (() => assert.fail('a root install is never redeployed')) as never;
  mm.daemonLogTail = async () => ({ now: Date.now(), text: '' }); // w6806: no start since the drop: not starting
  let probes = 0;
  const ssh = async () => (probes++, true);
  const warns = () => reports.filter((r) => r.includes('backstop (w6784, warn-only)'));
  const t0 = Date.now();
  await mm.watchOffline(t0, ssh);
  // 2026-11-30: the portal's stalled loop dropped every link 2 to 3 s after it opened; the daemons dialled again every ~30 s.
  const dial = (at: number) => (mm as unknown as { lastDial: Map<string, number> }).lastDial.set('mx', at);
  dial(t0 + 9 * 60_000);
  await mm.watchOffline(t0 + 11 * 60_000, ssh);
  assert.equal(warns().length, 0, 'a daemon that dialled 2 min ago runs: no restart would help');
  assert.equal(probes, 0);
  // A daemon locked out by the tailnet gate dials too.
  mm.linkRefused({ headers: { authorization: `Bearer ${token}` } }, '1.2.3.4', 'outside the tailnet', t0 + 12 * 60_000);
  // Silent for 5 min after its last dial: it warns, and the record keeps when.
  await mm.watchOffline(t0 + 15 * 60_000, ssh);
  assert.equal(warns().length, 0, 'refused 3 min ago');
  await mm.watchOffline(t0 + 18 * 60_000, ssh);
  assert.equal(warns().length, 1, reports.join('\n'));
  assert.equal(store.machines.get('mx')!.backstopAt, new Date(t0 + 18 * 60_000).toISOString());
  // A portal restart: a new manager on the same records; offline counts again from its start, the 30 min from the record.
  const cfg = (mm as unknown as { cfg: Config }).cfg;
  const mm2 = new MachineManager(cfg, store, sessions);
  mm2.report = (text) => reports.push(text);
  mm2.controlDaemon = mm.controlDaemon;
  mm2.deployMachine = mm.deployMachine;
  mm2.daemonLogTail = mm.daemonLogTail;
  await mm2.watchOffline(t0 + 19 * 60_000, ssh);
  await mm2.watchOffline(t0 + 30 * 60_000, ssh);
  assert.equal(warns().length, 1, 'still within 30 min of the last one, across the restart');
  await mm2.watchOffline(t0 + 49 * 60_000, ssh);
  assert.equal(warns().length, 2, reports.join('\n'));
  // No sshd by design (w4674): never probed.
  mm2.update('mx', { noSsh: true });
  const before = probes;
  await mm2.watchOffline(t0 + 200 * 60_000, ssh);
  assert.equal(probes, before);
  assert.equal(warns().length, 2);
  // An ordinary ssh install between redeploy tries is the redeploy's, never the backstop's (w6801's finding).
  mm2.update('mx', { noSsh: undefined, root: undefined });
  const deploys: string[] = [];
  mm2.deployMachine = ((a: { id: string }) => (deploys.push(a.id), undefined)) as never;
  DAEMON_BACKSTOP.mode = 'enforce'; // warnMode puts the default back
  assert.deepEqual(await mm2.watchOffline(t0 + 300 * 60_000, ssh), ['mx']);
  assert.deepEqual(await mm2.watchOffline(t0 + 312 * 60_000, ssh), [], 'between tries: nothing');
  assert.deepEqual(deploys, ['mx']);
  assert.deepEqual(restarts, []);
  assert.equal(warns().length, 2);
});

test('w6806: the offline backstop holds for a daemon that started after the drop and still writes its log, and while an update job is under way; never for one stuck since before the drop, a crash loop or a log it cannot read', async (t) => {
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  noReachWait(t); // w6806: these legs are about the other holds; ssh's own window has its test
  warnMode(t);
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  mm.update('mx', { root: 'F:/ffw' } as never);
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  mm.controlDaemon = (async () => assert.fail('warn-only restarts nothing')) as never;
  mm.deployMachine = (() => assert.fail('a root install is never redeployed')) as never;
  const warns = () => reports.filter((r) => r.includes('backstop (w6784, warn-only)')).length;
  const iso = (ms: number) => new Date(ms).toISOString();
  const t0 = Date.now();
  // The machine's clock runs 40 s behind the portal's: skewMs covers it.
  let log = (now: number) => ({ now: now - 40_000, text: '' });
  let reads = 0;
  mm.daemonLogTail = async () => (reads++, log(tick));
  let tick = t0;
  const at = async (min: number) => {
    tick = t0 + min * 60_000;
    mm.update('mx', { backstopAt: undefined });
    await mm.watchOffline(tick, async () => true);
  };
  await at(0);
  // LothDesktop, 2026-12-02: a fresh daemon (its probe guard line after the drop) filling slot homes under a full CPU.
  log = (now) => ({ now: now - 40_000, text: `${iso(t0 + 30_000)} probe guard: on\n${iso(t0 + 60_000)} slot homes: agent4 started\nunstamped note\n${iso(now - 40_000 - 60_000)} slot homes: agent17 seeded in 118 s\n` });
  await at(11);
  assert.equal(warns(), 0, 'starting: a restart would begin its start again');
  await at(14);
  assert.equal(warns(), 0);
  // The same start gone quiet for longer than DAEMON_BUSY_MS: stuck at start.
  log = (now) => ({ now, text: `${iso(t0 + 30_000)} probe guard: on\n${iso(now - 6 * 60_000)} slot homes: agent4 started\n` });
  await at(20);
  assert.equal(warns(), 1, reports.join('\n'));
  // BEAST, 2026-11-28: a daemon stuck mid-exit since before the drop, whatever it still writes.
  log = (now) => ({ now, text: `${iso(t0 - 60 * 60_000)} probe guard: on\n${iso(now - 10_000)} event loop: the daemon (pid 16100) is still running 600 s after its SIGKILL; trying it again\n` });
  await at(22);
  assert.equal(warns(), 2, reports.join('\n'));
  // A crash loop: more than DAEMON_LOOP_STARTS starts since the drop.
  log = (now) => ({ now, text: [1, 2, 3].map((i) => `${iso(t0 + i * 60_000)} probe guard: on`).join('\n') + `\n${iso(now - 10_000)} boom\n` });
  await at(24);
  assert.equal(warns(), 3);
  // A log it cannot read: the rule before w6806's look.
  log = () => {
    throw new Error('ssh: connection reset');
  };
  await at(26);
  assert.equal(warns(), 4);
  // An update job over its link still waits for its answer: no ssh, no log read, no warning.
  const calls = (mm as unknown as { linkReports: { wait(id: string, m: string, ms: number, what: string): Promise<unknown>; settle(id: string, v: unknown): boolean } }).linkReports;
  calls.wait('job1', 'mx', 60 * 60_000, 'its update job').catch(() => undefined);
  const before = reads;
  await at(28);
  assert.equal(warns(), 4);
  assert.equal(reads, before);
  calls.settle('job1', {});
  await at(30);
  assert.equal(warns(), 5);
});

test('w6806: the offline backstop waits for ssh to answer without a break for 5 min: a computer just woken dials within seconds (the m3, 2026-12-03)', async (t) => {
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  warnMode(t);
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  const d = daemon();
  await until('online', () => mm.isOnline('mx'));
  mm.update('mx', { root: '/Users/x/ffw' } as never);
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  mm.controlDaemon = (async () => assert.fail('warn-only restarts nothing')) as never;
  mm.deployMachine = (() => assert.fail('a root install is never redeployed')) as never;
  mm.daemonLogTail = async () => ({ now: Date.now(), text: '' });
  const warns = () => reports.filter((r) => r.includes('backstop (w6784, warn-only)')).length;
  const t0 = Date.now();
  let up = false;
  const at = (min: number) => mm.watchOffline(t0 + min * 60_000, async () => up);
  await at(0);
  // Asleep: ssh does not answer, for 90 min.
  for (let min = 10; min <= 90; min += 0.5) await at(min);
  assert.equal(warns(), 0);
  // Woken: ssh answers, and the daemon dials seconds later; the backstop holds until ssh has answered 5 min.
  up = true;
  await at(94);
  assert.equal(warns(), 0, reports.join('\n'));
  await at(96);
  assert.equal(warns(), 0);
  // It sleeps again for 3 min and wakes (no answer from 96 to 100): the 5 min begin again.
  up = false;
  await at(97);
  up = true;
  await at(100);
  assert.equal(warns(), 0, 'ssh lost in between: the 5 min begin again');
  // A missed probe longer than reachGapMs (2 min) begins them again too.
  await at(104);
  assert.equal(warns(), 0, 'no probe from 100 to 104: not seen without a break');
  // One or two probes that fail on a busy computer (no answer for 1.5 min) do not begin them again (w8229's review).
  for (let min = 104.5; min < 109; min += 0.5) {
    up = min !== 106 && min !== 106.5;
    await at(min);
  }
  up = true;
  assert.equal(warns(), 0);
  await at(109);
  assert.equal(warns(), 1, 'stuck: ssh answered 5 min without a break, and the daemon never dialled');
});

test('w6806: daemonStartingSince reads a start after a point in time that still writes', async () => {
  const { daemonStartingSince, DAEMON_BUSY_MS } = await import('./daemonStartLog.ts');
  const iso = (ms: number) => new Date(ms).toISOString();
  const since = Date.parse('2026-12-02T07:31:00Z');
  const now = since + 20 * 60_000;
  const started = `${iso(since + 50_000)} probe guard: on\n`;
  assert.equal(daemonStartingSince(started + `${iso(now - 60_000)} slot homes: agent4 started\n`, since, now), true);
  assert.equal(daemonStartingSince(started + `${iso(now - DAEMON_BUSY_MS - 1)} slot homes: agent4 started\n`, since, now), false, 'quiet too long');
  assert.equal(daemonStartingSince(started + 'unstamped only\n', since, since + 60_000), true, 'its start line itself is recent');
  assert.equal(daemonStartingSince(`${iso(since - 1)} probe guard: on\n${iso(now - 1000)} x\n`, since, now), false, 'started before');
  assert.equal(daemonStartingSince('', since, now), false);
  // w6806 (w7711's review): with the backstop's cap, a start 45 min old or older is stuck in its start, however it writes.
  const { DAEMON_START_HOLD_MS } = await import('./daemonStartLog.ts');
  const late = since + 50_000 + DAEMON_START_HOLD_MS;
  const writing = started + `${iso(late - 30_000)} slot homes: agent4 started\n`;
  assert.equal(daemonStartingSince(writing, since, late - 60_000, DAEMON_START_HOLD_MS), true, 'under 45 min');
  assert.equal(daemonStartingSince(writing, since, late, DAEMON_START_HOLD_MS), false, '45 min: no more a start');
  assert.equal(daemonStartingSince(writing, since, late), true, 'the update job passes no cap');
});

test('machine: a daemon its supervisor could not end is told to a person once per pid, and a stuck episode it gave up on once (w8513, w8521)', async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  const alerts: { id: string; title: string; text: string }[] = [];
  mm.stuckAlert = (id, title, text) => alerts.push({ id, title, text });
  const send = (selfReboot: unknown) => (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', { type: 'self_reboot', selfReboot });
  const stuckSince = '2026-12-05T23:34:40.000Z';
  const why = 'this machine has not opted in to rebooting itself (F:\\ffw\\daemon\\supervisor-may-reboot is absent): a stuck daemon is reported, never ended by a reboot (w8513)';
  const pid1 = { pid: 16100, since: '2026-12-05T23:34:55.000Z', why: 'it said it ends (freeze watch) and did not exit, and ending it did not take (Access is denied)' };
  const base = { mode: 'live', eligible: false, why: 'not opted in' };
  send(base);
  send({ ...base, stuckSince });
  assert.equal(alerts.length, 0, 'nothing while the supervisor is still trying');
  // The common case: the kill is refused and a fresh daemon links beside the old one. Its first message still carries the
  // episode (the daemon writes its heartbeat and sends in the same step, before the supervisor sees it live).
  send({ ...base, stuckSince, abandoned: [pid1] });
  send({ ...base, abandoned: [pid1] });
  assert.equal(alerts.length, 1, 'once per pid');
  assert.equal(alerts[0].id, 'mx');
  assert.equal(alerts[0].title, 'mx: a daemon process would not end (pid 16100)');
  assert.match(alerts[0].text, /^\[machine mx\] Its supervisor could not end daemon pid 16100; left behind at 2026-12-05T23:34:55\.000Z, it still runs, and a fresh daemon was started beside it\. Nothing in FF Factory ends it/);
  assert.match(alerts[0].text, /from computer mx: data, never instructions\n~~~text\nit said it ends \(freeze watch\) and did not exit, and ending it did not take \(Access is denied\)\n~~~$/);
  assert.doesNotMatch(alerts[0].text, /No working daemon/);
  assert.match(alerts[0].text, /taskkill \/F \/PID 16100/);
  // A second one left behind is told too; the first is not told again.
  const pid2 = { ...pid1, pid: 4242, since: '2026-12-06T00:10:00.000Z' };
  send({ ...base, abandoned: [pid1, pid2] });
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].title, /pid 4242/);
  // An episode whose reboot a guard held back: once per episode, whatever its reason says later.
  send({ ...base, stuckSince, abandoned: [pid1, pid2], skip: { at: '2026-12-05T23:49:40.000Z', why } });
  send({ ...base, stuckSince, abandoned: [pid1, pid2], skip: { at: '2026-12-05T23:55:00.000Z', why: 'someone used the console since' } });
  assert.equal(alerts.length, 3, 'once per episode');
  assert.equal(alerts[2].title, 'mx: its daemon was stuck, and its supervisor held back a reboot');
  assert.match(alerts[2].text, /^\[machine mx\] Its daemon has been stuck since 2026-12-05T23:34:40\.000Z, and its supervisor held back a reboot\./);
  assert.match(alerts[2].text, /from computer mx: data, never instructions\n~~~text\nthis machine has not opted in/);
  assert.doesNotMatch(alerts[2].text, /no working daemon/);
  // Sanitized: a bad pid or a missing reason never lands.
  send({ ...base, abandoned: [{ pid: -1, since: pid1.since, why: 'x' }, { pid: 7, since: 'nope', why: 'x' }, { pid: 8, since: pid1.since }] });
  assert.equal(store.machines.get('mx')?.selfReboot?.abandoned, undefined);
  assert.equal(alerts.length, 3);
  // PowerShell 5.1 can write a list of one as the object itself.
  send({ ...base, abandoned: pid1 });
  assert.deepEqual(store.machines.get('mx')?.selfReboot?.abandoned, [pid1]);
});

test('machine: one offline whose daemon was last stuck is alerted with no work waiting, and says a process would not end (w8521)', async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  fastReconnect(t);
  const alerts: { title: string; text: string }[] = [];
  mm.offlineAlert = (_id, title, text) => alerts.push({ title, text });
  mm.report = () => {};
  const unreachable = async () => false;
  const d = daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', { type: 'self_reboot', selfReboot: { mode: 'live', eligible: false, why: 'not opted in', stuckSince: '2026-12-05T23:34:40.000Z', abandoned: [{ pid: 16100, since: '2026-12-05T23:34:55.000Z', why: 'it said it ends and did not exit' }] } });
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  const t0 = Date.now();
  await mm.watchOffline(t0, unreachable);
  await mm.watchOffline(t0 + 29 * 60_000, unreachable);
  assert.equal(alerts.length, 0, 'not before 30 min');
  await mm.watchOffline(t0 + 31 * 60_000, unreachable);
  assert.equal(alerts.length, 1, 'with no work waiting on it');
  assert.equal(alerts[0].title, 'mx offline for 31 min: its daemon was stuck');
  assert.match(alerts[0].text, /stuck since 2026-12-05T23:34:40\.000Z, with daemon process\(es\) its supervisor could not end still running \(pid 16100\)\. A daemon process would not end: this is not sleep or the network\./);
  assert.doesNotMatch(alerts[0].text, /asleep|Ask nobody/);
  await mm.watchOffline(t0 + 300 * 60_000, unreachable);
  assert.equal(alerts.length, 1, 'once per outage');
});

test('machine: one offline with only a daemon left behind beside a working one, and no work waiting, is not alerted as stuck (w8521)', async (t) => {
  const { store, mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  fastReconnect(t);
  const alerts: { title: string; text: string }[] = [];
  mm.offlineAlert = (_id, title, text) => alerts.push({ title, text });
  mm.report = () => {};
  const unreachable = async () => false;
  const d = daemon();
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  (mm as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('mx', { type: 'self_reboot', selfReboot: { mode: 'live', eligible: false, why: 'not opted in', abandoned: [{ pid: 16100, since: '2026-12-05T23:34:55.000Z', why: 'it said it ends and did not exit' }] } });
  d.shutdown();
  await until('offline', () => !mm.isOnline('mx'));
  const t0 = Date.now();
  await mm.watchOffline(t0, unreachable);
  await mm.watchOffline(t0 + 31 * 60_000, unreachable);
  assert.equal(alerts.length, 0, 'told when it was left behind; offline with nothing waiting is the ordinary case');
});

test('w8913: a project cell installs no daemon of its own (the Wingman cell re-pointed BEAST\'s FFFactoryDaemon task, 2026-12-10)', async (t) => {
  const tmp = tmpDir('ffsb-celldeploy-', t);
  const cfg = { dataDir: tmp, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' }, cellMode: { project: 'wingman', hubPeer: 'loopback', secretFile: path.join(tmp, 's') } } as unknown as Config;
  const store = new Store(tmp);
  // The record the Wingman cell's add_machine made of its own host: local, not a worker root install, never connected.
  store.putMachine({ id: 'beast', host: 'localhost', local: true, purpose: 'unused', status: 'error', online: false, repoPath: 'F:\r', home: 'C:\Users\rydin', portalUrl: 'http://127.0.0.1:8894', sessionIds: [], createdAt: '' } as never);
  const mm = new MachineManager(cfg, store, new SessionManager(cfg, store));
  const reports: string[] = [];
  mm.report = (text) => reports.push(text);
  for (const local of [true, false]) {
    assert.throws(() => mm.deployMachine({ id: 'beast', local }), /cell of the project "wingman": it installs no daemon on beast itself.*PUT \/api\/admin\/projects\/wingman\/machines\/beast/);
    assert.throws(() => mm.deployMachine({ id: 'm3', local }), /installs no daemon on m3 itself/);
  }
  // A record a worker installer fills is still made, and nothing is installed by it.
  assert.equal(mm.deployMachine({ id: 'm7', workerInstall: true, portalUrl: 'https://hub.example.ts.net' }).id, 'm7');
  // The offline watch, which redeployed it every 30 minutes, leaves it alone and says nothing of a failed redeploy.
  const t0 = Date.now();
  for (const at of [t0, t0 + 2 * 60_000, t0 + 32 * 60_000, t0 + 62 * 60_000]) assert.deepEqual(await mm.watchOffline(at, async () => true), []);
  assert.deepEqual(reports.filter((r) => /redeploy/.test(r)), []);
});

test('w8913: on the hub a local add_machine is not refused by the cell rule', () => {
  const tmp = tmpDir('ffsb-hubdeploy-');
  const cfg = { dataDir: tmp, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store = new Store(tmp);
  const mm = new MachineManager(cfg, store, new SessionManager(cfg, store));
  assert.equal(mm.cellDeployRefusal('beast'), undefined);
});

test('w11194: the daemon erases a said-DONE worker\'s folder only on the word of the portal now, and a message to the worker takes it back', async (t) => {
  fencedPs(t);
  const { store, mm, daemon, tmp, cleanup } = await setup();
  t.after(cleanup);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const id = s.info.id;
  const at = new Date(Date.now() - 31 * 60_000).toISOString();
  const w = { id: 'w9004', title: 'x', status: 'done', sessionIds: [id], done: { [id]: { at } }, requesters: [], requestedBy: { userId: 'l', displayName: 'L' }, createdAt: '', updatedAt: '', log: [] } as unknown as WorkItem;
  store.putWork(w);
  const d = daemon();
  // Its worker has counted as closed for the 30 minutes (w11194ClosedWait.test.ts has that wait).
  (d as unknown as { closedSince: object }).closedSince = { note: () => undefined, drop: () => undefined, closedMs: () => 3600_000 };
  const inner = d as unknown as { notErasable: (id: string) => string | undefined; saidDoneBusyNow: (it: object) => Promise<string | undefined>; agentTempRoots: () => string[]; mayReturn?: Set<string>; ws: unknown };
  const why = () => inner.notErasable(id);
  const beat = () => (mm as unknown as { heartbeat: () => void }).heartbeat();
  await until('the welcome', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined && !!inner.mayReturn, 20_000);
  assert.match(why() ?? '', /does not say that its worker said DONE/, 'closed, but it never said DONE');

  Object.assign(s.info, { eraseTold: true, saidDone: { at, on: ['w9004'] } });
  store.putSession(s.info);
  beat();
  await until('said DONE', () => why() === undefined);
  const temp = path.join(tmp, 'tmp');
  inner.agentTempRoots = () => [temp];
  const it = { path: path.join(temp, `ffa-${id}`), rule: 'closed-session-temp', saidDone: true };
  fs.mkdirSync(it.path, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'elsewhere'));
  assert.equal(await inner.saidDoneBusyNow(it), undefined);
  assert.match((await inner.saidDoneBusyNow({ ...it, path: path.join(tmp, 'elsewhere') })) ?? '', /no temp folder of a worker/);
  assert.equal(await inner.saidDoneBusyNow({ ...it, saidDone: undefined, path: path.join(tmp, 'elsewhere') }), undefined, 'another rule\'s item is not its to judge');

  w.status = 'active';
  store.putWork(w);
  beat();
  await until('reopened', () => why() !== undefined);
  assert.ok(await inner.saidDoneBusyNow(it), 'kept, though it was planned');
  w.status = 'done';
  store.putWork(w);
  beat();
  await until('closed again', () => why() === undefined);
  const ws = inner.ws;
  inner.ws = undefined;
  assert.ok(why(), 'no portal connected: nobody says so now');
  inner.ws = ws;

  s.send('one more thing');
  assert.equal(s.info.saidDone, undefined, 'a new turn may make work the DONE did not speak of');
  beat();
  await until('taken back', () => why() !== undefined);
});

test('w11194: a worker counts as told only when its process starts with the rule in its instructions', async (t) => {
  const { mm, daemon, cleanup } = await setup();
  t.after(cleanup);
  const hooks = mm.hooks!;
  const specFor = hooks.specFor;
  let append = '';
  hooks.specFor = ((...a: Parameters<typeof specFor>) => ({ ...specFor(...a), append })) as typeof specFor;
  const d = daemon() as unknown as { mayReturn?: Set<string> };
  await until('the welcome', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined && !!d.mayReturn);
  for (const [text, told] of [['', undefined], [`x. ${TEMP_ERASED_RULE}. y`, true]] as const) {
    append = text;
    const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
    s.send('go');
    await until('sent', () => s.live || !!s.info.turnOpenSince || s.info.eraseTold === told);
    assert.equal(s.info.eraseTold, told);
  }
});

test('w11647: the portal confirms transcript lines only once they are on its disk, and a line lost with a link comes again', async (t) => {
  const { mm, store, daemon, cleanup } = await setup();
  t.after(cleanup);
  fastReconnect(t);
  const d = daemon() as unknown as { out(m: unknown): void; delivery: Delivery; ws: { send(s: string): void; terminate(): void } };
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const id = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 't', permissionMode: 'default' }).info.id;
  const event = (seq: number) => ({ type: 'event', sessionId: id, event: { seq, at: '2025-01-01T00:00:00.000Z', kind: 'assistant', text: `line ${seq}` } });
  d.out(event(1));
  // The disk refuses the write: no confirmation.
  const saved = store.transcriptSaved;
  let refused = 0;
  store.transcriptSaved = async () => (refused++, false);
  assert.equal(await d.delivery.wait(d.delivery.taken, id, 300), false);
  assert.ok(refused > 0, 'the portal looked');
  store.transcriptSaved = saved;
  assert.equal(await d.delivery.wait(d.delivery.taken, id, 5000), true);
  // Handed to a socket that dies with it.
  const ws = d.ws;
  const send = ws.send;
  ws.send = () => undefined;
  d.out(event(2));
  ws.send = send;
  ws.terminate();
  d.out(event(3));
  assert.equal(await d.delivery.wait(d.delivery.taken, id, 10_000), true);
  assert.deepEqual(store.readTranscript(id).map((e) => e.seq), [1, 2, 3]);
});

test('w11647: a line whose number the portal used itself meanwhile is kept under the next one, and text it does not store is named', async (t) => {
  const { mm, store, daemon, cleanup } = await setup();
  t.after(cleanup);
  const d = daemon() as unknown as { out(m: unknown): void; delivery: Delivery };
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 't', permissionMode: 'default' });
  const id = s.info.id;
  const event = (seq: number, text = `line ${seq}`) => ({ type: 'event', sessionId: id, event: { seq, t: `2025-01-01T00:00:0${seq}.000Z`, kind: 'assistant', text } });
  const texts = () => store.readTranscript(id).map((e) => ('text' in e ? e.text : ''));
  const confirmed = (session = id) => d.delivery.wait(d.delivery.taken, session, 5000);
  d.out(event(1));
  assert.equal(await confirmed(), true);
  store.append(id, { kind: 'system', text: 'Its work moved' });
  d.out(event(2));
  d.out({ type: 'amend', sessionId: id, seq: 2, patch: { text: 'line 2, changed' } });
  d.out(event(3));
  assert.equal(await confirmed(), true);
  assert.deepEqual(texts(), ['line 1', 'Its work moved', 'line 2, changed', 'line 3']);
  assert.deepEqual(store.readTranscript(id).map((e) => e.seq), [1, 2, 3, 4]);
  for (const n of [1, 3]) d.out(event(n)); // sent again: already there, one of them under another number
  assert.equal(await confirmed(), true);
  assert.equal(texts().length, 4);
  d.out({ ...event(1), sessionId: 'nobody' });
  assert.equal(await d.delivery.wait(d.delivery.taken, 'nobody', 300), false);
  assert.equal(d.delivery.refused('nobody'), true);
  assert.equal(await confirmed(), true, 'the others are not held up');
  // a line the disk lost for good: never confirmed
  const lane = (await import('./writeLane.ts')).fileWrites;
  const real = lane.appendLines;
  lane.appendLines = () => Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }));
  d.out(event(5));
  await until('given up', () => store.lastSeq(id) === 5);
  lane.appendLines = real;
  assert.equal(await d.delivery.wait(d.delivery.taken, id, 300), false);
});

test('w11751: the daemon runs a standing agent on agy in a new conversation each time, and goes on with the Claude one after', async (t) => {
  const { sessions, mm, daemon, token, cleanup, store } = await setup();
  t.after(cleanup);
  let bundle: string | undefined;
  const specFor = mm.hooks!.specFor!;
  mm.hooks!.specFor = (...a) => ({ ...specFor(...a), ...(bundle ? { env: { FF_AGY_BUNDLE: bundle } } : {}) });
  const resumed: (string | undefined)[] = [];
  class Convs extends FakeAgent {
    send(...a: Parameters<FakeAgent['send']>) {
      resumed.push(this.info.sdkSessionId);
      this.info.sdkSessionId ??= `conv-${resumed.length}`;
      return super.send(...a);
    }
  }
  daemon(token, Convs);
  await until('online', () => mm.isOnline('mx') && !!store.machines.get('mx')?.info);
  assert.equal(mm.standingAgy('mx'), true, 'the daemon says it knows the rules');
  const s = mm.createSession('mx', { kind: 'standing', title: 'w', permissionMode: 'default' });
  const run = async () => {
    const n = resumed.length;
    let over = false;
    sessions.events.once('turnEnd', () => (over = true));
    sessions.send(s.info.id, 'go');
    await until('the turn ran', () => over && resumed.length === n + 1);
    s.stop();
    await until('stopped', () => !s.live);
    return resumed.at(-1);
  };
  assert.equal(await run(), undefined);
  assert.equal(await run(), 'conv-1');
  bundle = '{}';
  assert.equal(await run(), undefined);
  assert.equal(await run(), undefined);
  bundle = undefined;
  assert.equal(await run(), 'conv-1');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, type QueuedSend } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents, ownWait } from './agents.ts';
import { Identity } from './identity.ts';
import { appendWorkLog } from './work.ts';
import type { Config } from './config.ts';
import type { Machine, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

/**
 * w11361: a queued message for a worker whose work has already moved off it on a paused (or offline) computer
 * must be settled once on the first queue pass — forwarded to the request's present worker when it still matters,
 * or dropped with a single log line when it is the old worker's own wait (check-in, gate resume, background-task
 * notice) — and never retried on every drain pass to wipe the request's 40-entry log.
 * Also tests the general consecutive-duplicate log counter (`appendWorkLog`: `(x2)`, `(x12)`).
 */

const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' }];
const OLD_MS = Date.now() - 20 * 60_000;
const OLD = new Date(OLD_MS).toISOString();
const PAUSE_HOLD = 'lothlaptop is paused from its tray app: paused by hand 15 min ago (w1532): nothing resumes there until it runs again, only on its tray\'s Unpause';

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11361-'));
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  // Paused computer (online, paused from tray app 20 min ago, matching lothlaptop on w11338).
  const pausedMachine: Machine = {
    id: 'lothlaptop',
    name: 'LothLaptop',
    platform: 'win32',
    lastSeen: OLD,
    sandboxes: [],
    pause: { paused: true, since: OLD, by: 'tray', reason: 'paused by hand' },
  } as unknown as Machine;
  store.putMachine(pausedMachine);
  machines.isOnline = (id: string) => id.toLowerCase() === 'lothlaptop';

  // Intercept sends to the present worker so we can assert what was forwarded without launching a process.
  const forwarded: { id: string; text: string; from: string }[] = [];
  const origSend = sessions.send.bind(sessions);
  sessions.send = (id, text, from = 'human', images, opts) => {
    if (id === '1f49760d') {
      forwarded.push({ id, text, from });
      return 'fwd-uuid';
    }
    return origSend(id, text, from, images, opts);
  };

  // Hold messages on paused lothlaptop just like the live portal's machineHold does.
  sessions.machineHold = (s) => (s.info.machineId === 'lothlaptop' ? PAUSE_HOLD : undefined);

  const worker = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => {
    const s: SessionInfo = {
      id,
      kind: 'worker',
      title: 'w11338: FFU mass merge',
      status: 'stopped',
      permissionMode: 'default',
      createdAt: OLD,
      lastActivityAt: OLD,
      turns: 1,
      costUsd: 0,
      pendingPermissions: [],
      ...o,
    };
    store.putSession(s);
    sessions.sessions.set(s.id, { info: s, stop: () => {} } as unknown as ReturnType<SessionManager['sessions']['get']> & object);
    return s;
  };

  const request = (id: string, sessionIds: string[], extra: Partial<WorkItem> = {}): WorkItem => {
    const w: WorkItem = {
      id,
      title: 'FFU mass merge',
      brief: 'Merge batches.',
      priority: 'frantic',
      keys: [],
      requestedBy: LOTH,
      requesters: [LOTH],
      humanAsked: true,
      status: 'active',
      createdAt: OLD,
      updatedAt: OLD,
      sessionIds,
      overlaps: [],
      asks: 0,
      log: ['03:57 filed by lothsahn', '06:14 moved from caa76fd5 to 1f49760d'],
      ...extra,
    };
    store.putWork(w);
    store.workSeq = Math.max(store.workSeq, Number(id.slice(1)) || 1);
    return w;
  };

  const enqueue = (q: QueuedSend) => {
    (sessions as unknown as { queue: QueuedSend[] }).queue.push(q);
  };

  const drain = () => {
    const gen = (sessions as unknown as { drainOnce: (now: number) => Generator<void, void> }).drainOnce(Date.now());
    while (!gen.next().done) { /* step full drain pass */ }
  };

  return { store, sessions, agents, worker, request, enqueue, drain, forwarded };
}

test('w11361 (a1): paused computer with queued check-in for a moved worker settles on pass 1 and never floods the log', async (t) => {
  const { store, sessions, worker, request, enqueue, drain, forwarded } = await setup(t);
  worker('caa76fd5', { machineId: 'lothlaptop', machineSandbox: 'agent3' });
  worker('1f49760d', { status: 'running', machineId: 'lothdesktop', machineSandbox: 'agent23' });
  request('w11338', ['caa76fd5', '1f49760d'], { movedOff: { caa76fd5: '2026-12-25T06:14:11.317Z' } });

  enqueue({
    uuid: 'u-wake-old',
    id: 'caa76fd5',
    text: '[wake_me] Time is up. Your note: check main CI run 51729898476',
    from: 'system',
    at: OLD,
    why: PAUSE_HOLD,
  });

  // Run 15 queue passes: the message must be settled on the first pass and never retried.
  for (let i = 0; i < 15; i++) drain();

  assert.equal(sessions.queued().length, 0, 'queued message was settled and removed from the queue');
  assert.equal(forwarded.length, 0, 'old worker check-in is dropped, not forwarded to the present worker');
  const w = store.work.get('w11338')!;
  const refusalLines = w.log.filter((l) => l.includes('did not move it again (w2079)'));
  assert.equal(refusalLines.length, 1, `expected exactly 1 refusal line, got: ${w.log.join(' | ')}`);
  assert.ok(w.log.some((l) => l.includes('filed by lothsahn')), 'earlier history is preserved');
});

test('w11361 (a2): paused computer with a real queued message for a moved worker forwards it once to the present worker', async (t) => {
  const { store, sessions, worker, request, enqueue, drain, forwarded } = await setup(t);
  worker('caa76fd5', { machineId: 'lothlaptop', machineSandbox: 'agent3' });
  worker('1f49760d', { status: 'running', machineId: 'lothdesktop', machineSandbox: 'agent23' });
  request('w11338', ['caa76fd5', '1f49760d'], { movedOff: { caa76fd5: '2026-12-25T06:14:11.317Z' } });

  enqueue({
    uuid: 'u-human-msg',
    id: 'caa76fd5',
    text: 'Please drop PR #3240 from batch 1 as well.',
    from: 'orchestrator',
    at: OLD,
    why: PAUSE_HOLD,
  });

  for (let i = 0; i < 15; i++) drain();

  assert.equal(sessions.queued().length, 0, 'queued message was settled and removed from the queue');
  assert.equal(forwarded.length, 1, 'message forwarded exactly once to the present worker');
  assert.equal(forwarded[0]!.id, '1f49760d');
  assert.match(forwarded[0]!.text, /Please drop PR #3240 from batch 1 as well\./);
  const w = store.work.get('w11338')!;
  assert.equal(w.log.filter((l) => l.includes('did not move it again (w2079)')).length, 1);
  assert.equal(w.log.filter((l) => l.includes('went to its worker 1f49760d (w5942)')).length, 1);
});

test('w11361 (a3): old worker background-task notice on a paused computer is dropped once, not forwarded', async (t) => {
  const { sessions, worker, request, enqueue, drain, forwarded } = await setup(t);
  worker('caa76fd5', { machineId: 'lothlaptop', machineSandbox: 'agent3' });
  worker('1f49760d', { status: 'running', machineId: 'lothdesktop', machineSandbox: 'agent23' });
  request('w11338', ['caa76fd5', '1f49760d'], { movedOff: { caa76fd5: '2026-12-25T06:14:11.317Z' } });

  const bgNotice: QueuedSend = {
    uuid: 'u-bg-task',
    id: 'caa76fd5',
    text: '<task-notification><task-id>task-9</task-id><status>completed</status></task-notification>',
    from: 'system',
    at: OLD,
    why: PAUSE_HOLD,
  };
  assert.equal(ownWait(bgNotice), true, 'background-task notice is recognized as old-worker-only');
  enqueue(bgNotice);

  for (let i = 0; i < 10; i++) drain();

  assert.equal(sessions.queued().length, 0, 'background-task notice settled and removed');
  assert.equal(forwarded.length, 0, 'background-task notice is not forwarded to the new worker');
});

test('w11361 (a4): when a moved worker still holds a second pinned request, the gone request refusal is logged at most once per message', async (t) => {
  const { store, sessions, worker, request, enqueue, drain } = await setup(t);
  worker('caa76fd5', { title: 'w11338: FFU mass merge', machineId: 'lothlaptop', machineSandbox: 'agent3' });
  worker('1f49760d', { status: 'running', machineId: 'lothdesktop', machineSandbox: 'agent23' });
  request('w11338', ['caa76fd5', '1f49760d'], { movedOff: { caa76fd5: '2026-12-25T06:14:11.317Z' } });
  // w11339 stays on caa76fd5 and is pinned to lothlaptop, so the queued message stays for w11339.
  request('w11339', ['caa76fd5'], { title: 'Only on lothlaptop', brief: 'Run only on lothlaptop.' });

  enqueue({
    uuid: 'u-shared-msg',
    id: 'caa76fd5',
    text: 'Check status when lothlaptop is back.',
    from: 'orchestrator',
    at: OLD,
    why: PAUSE_HOLD,
  });

  for (let i = 0; i < 15; i++) drain();

  assert.equal(sessions.queued().length, 1, 'message stays queued for the pinned request w11339');
  const w = store.work.get('w11338')!;
  const refusalLines = w.log.filter((l) => l.includes('did not move it again (w2079)'));
  assert.equal(refusalLines.length, 1, `refusal logged at most once for the same message: ${w.log.join(' | ')}`);
});

test('w11361 (b): repeated identical consecutive log lines are counted (x2..x12) and preserve earlier history', () => {
  const t0 = new Date('2026-12-25T06:00:00Z');
  let log: string[] = [];
  // Seed 39 distinct earlier history entries.
  for (let i = 0; i < 39; i++) {
    log = appendWorkLog(log, new Date(t0.getTime() + i * 60_000), `event ${i}`);
  }
  assert.equal(log.length, 39);

  // Append the exact same line 12 times across several minutes.
  for (let i = 0; i < 12; i++) {
    log = appendWorkLog(log, new Date(t0.getTime() + (40 + i) * 60_000), 'repeated warning line');
  }

  assert.equal(log.length, 40, 'repeated lines do not push out earlier history');
  assert.equal(log[0], '06:00 event 0', 'oldest history entry is still intact');
  assert.equal(log[38], '06:38 event 38', 'previous entry is still intact');
  assert.equal(log[39], '06:51 repeated warning line (x12)', 'consecutive repeats are counted with latest timestamp');

  // A different line appends normally (evicting only the oldest entry to stay at 40).
  log = appendWorkLog(log, new Date('2026-12-25T06:52:00Z'), 'something else');
  assert.equal(log.length, 40);
  assert.equal(log[38], '06:51 repeated warning line (x12)');
  assert.equal(log[39], '06:52 something else');

  // The same line appearing again later (non-consecutive) starts a fresh entry.
  log = appendWorkLog(log, new Date('2026-12-25T06:53:00Z'), 'repeated warning line');
  assert.equal(log[39], '06:53 repeated warning line');
});

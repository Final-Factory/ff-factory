// w11344: when a computer goes offline, move all open requests of a displaced worker together to one new worker
// (including requests only waiting on CI); if any queue apart, record who received rescued commits, hold/route the rest,
// let the new worker read all sibling briefs via read_work, and deliver the rescue branch/attachment to every worker
// that takes one of those requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, type QueuedSend, type SessionHandle } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { assessWork, earlyDeferReason, type AutoDispatchEarlyContext } from './autoDispatch.ts';
import { handoverNote } from './work.ts';
import { readScope } from './workRead.ts';
import type { Computer } from './placement.ts';
import type { Config } from './config.ts';
import type { Machine, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const PEOPLE: UserInfo[] = [{ ...BEN, role: 'owner' }];
// The real clock: a fixed date failed from 7 days on, when a pending rescue is given up (RESCUE_MAX_AGE_MS).
const NOW = Date.now();
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const OLD = ago(3 * 3600_000);

const pcx = (id: string, over: Partial<Computer> = {}): Computer => ({
  id,
  online: true,
  live: 0,
  midTurn: 0,
  maxAgents: 6,
  sandboxes: 3,
  maxSandboxes: 3,
  freeSandboxes: 3,
  platform: 'win32',
  ...over,
});

type Internals = {
  roomMove: (h: SessionHandle, q: QueuedSend, hold: string, now: number) => true | string | undefined;
  startMoved: (
    info: SessionInfo,
    w: WorkItem,
    to: string,
    why: string,
    hold: string,
    branch: string | undefined,
    lead: string | undefined,
    hb: Parameters<Agents['orchestrators']['movedForRoom']>[2],
    coMoved?: WorkItem[],
  ) => Promise<string>;
  places: () => Computer[];
  startWorker: (a: { prompt: string; title: string; sandbox?: string; workId?: string }) => SessionHandle;
  rescueNoticeFor: (item: WorkItem | undefined, sessionId: string) => string;
};

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, opts: { realStartMoved?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11344-'));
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
    moveRescue: { default: 'on' },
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
  const online = new Set(['beast']);
  machines.isOnline = (id: string) => online.has(id.toLowerCase());
  const x = agents as unknown as Internals;
  x.places = () => [
    pcx('m5', { online: false, sandboxes: 1, maxSandboxes: 1, freeSandboxes: 0 }),
    pcx('beast', { online: true, maxAgents: 12, sandboxes: 3, maxSandboxes: 3, freeSandboxes: 3 }),
  ];
  const putMachine = (id: string, o: Partial<Machine> = {}) =>
    store.putMachine({ id, host: id, purpose: 'unused', status: 'ready', online: online.has(id), repoPath: '/r', home: '/h', portalUrl: 'http://x', sessionIds: [], createdAt: '', ...o } as Machine);
  const git = { branch: 'w10914-cells-owner-merge', upstream: 'origin/w10914-cells-owner-merge', ahead: 7, dirty: 0, untracked: 0, at: ago(10 * MIN) };
  putMachine('m5', { lastSeen: ago(9 * MIN), sandboxes: [{ id: 'agent7', git } as never] });
  putMachine('beast', {
    online: true,
    sandboxes: [{ id: 'slot2', status: 'ready', unity: { state: 'stopped' }, sessionIds: [] } as never],
  });

  const starts: { w: string; coMoved: string[]; to: string; lead?: string; hb: Parameters<Agents['orchestrators']['movedForRoom']>[2]; prompt?: string }[] = [];
  if (opts.realStartMoved) {
    machines.offersLight = () => true;
    machines.createLightFolder = async (_to: string) => ({ id: 'agent22', status: 'ready', unity: { state: 'stopped' }, sessionIds: [] } as never);
    x.startWorker = (a) => {
      const id = `new${starts.length + 1}`;
      starts.push({ w: a.workId ?? '', coMoved: [], to: 'beast', prompt: a.prompt, hb: {} as never });
      const info: SessionInfo = { id, kind: 'worker', title: a.title, status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'beast', machineSandbox: 'agent22' };
      store.putSession(info);
      return { info, live: false, stop: () => {} } as unknown as SessionHandle;
    };
  } else {
    x.startMoved = async (info, w, to, _why, _hold, _branch, lead, hb, coMoved = []) => {
      const id = `new${starts.length + 1}`;
      starts.push({ w: w.id, coMoved: coMoved.map((r) => r.id), to, ...(lead ? { lead } : {}), hb });
      agents.orchestrators.movedForRoom(w, info, hb);
      const s: SessionInfo = { id, kind: 'worker', title: info.title, status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 1, costUsd: 0, pendingPermissions: [], machineId: to, machineSandbox: 'agent22' };
      store.putSession(s);
      agents.orchestrators.linkWorker(w.id, s, `started worker ${id} in ${to}/agent22: moved from worker ${info.id}`, { moved: true });
      return `${to}/agent22 as worker ${id}`;
    };
  }

  const sent: { id: string; text: string }[] = [];
  agents.sendWithAttachments = async (id: string, text: string) => {
    sent.push({ id, text });
    return `u-${sent.length}`;
  };

  const worker = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => {
    const s: SessionInfo = { id, kind: 'worker', title: 'w11237: Group 2 (5 fixes)', status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'm5', machineSandbox: 'agent7', ...o };
    store.putSession(s);
    return s;
  };
  const request = (id: string, o: Partial<WorkItem> = {}): WorkItem => {
    const num = Number(id.slice(1));
    const w: WorkItem = { id, title: `Fix ${id}`, brief: `Brief for ${id}.`, priority: 'normal', needs: 'agent', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: 'active', createdAt: OLD, updatedAt: OLD, sessionIds: ['21aee429'], overlaps: [], asks: 0, log: [], ...o };
    store.putWork(w);
    store.workSeq = Math.max(store.workSeq, num);
    return w;
  };
  const settled = async (sid: string) => {
    for (let n = 0; n < 200 && agents.isMoving(sid); n++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(agents.isMoving(sid), false, `${sid} move finished`);
  };
  return { cfg, store, sessions, machines, agents, x, online, starts, sent, worker, request, settled };
}

const RESCUE_REPORT = {
  session: '21aee429',
  request: 'w11237',
  saved: true,
  at: OLD,
  checkouts: [
    {
      label: 'ffu slot1',
      branch: 'w10914-cells-owner-merge',
      dirty: 0,
      unpushed: 7,
      rescue: { ref: 'rescue/ffu-slot/slot1-21aee429-b3fe4972', sha: 'b3fe49721234', pushed: false, bundle: 'att_bundle123' },
    },
  ],
  temp: { dir: '/tmp/ffa-21aee429', files: 2, bytes: 2048, skipped: 0, sample: ['t1.txt', 't2.txt'], attachment: 'att_temp456' },
};

test('w11344: multi-request worker whose computer goes offline moves ALL open requests (including CI-only) to one new worker, and pending rescue sends once', async (t) => {
  const { store, machines, agents, starts, sent, worker, request, settled } = await setup(t);
  worker('21aee429');
  request('w11237', {
    status: 'blocked',
    blocked: { kind: 'machine', ref: 'm5', what: 'm5 coming back', at: ago(9 * MIN), by: 'worker 21aee429' },
  });
  request('w10914', { status: 'active' });
  request('w10951', {
    status: 'blocked',
    blocked: { kind: 'pr', ref: 'ci:Final-Factory/ffu#3562', what: 'CI on Final-Factory/ffu#3562', at: ago(20 * MIN), by: 'worker 21aee429' },
  });

  const did = agents.moveAwayWork(NOW);
  assert.equal(did.length, 3, 'all 3 open requests reported moved');
  await settled('21aee429');

  assert.equal(starts.length, 1, 'only ONE new worker started for the whole group');
  assert.deepEqual(starts[0]!.coMoved.sort(), ['w10914', 'w10951']);
  assert.match(starts[0]!.lead ?? '', /you carry w11237, w10914, w10951 on from where it left off/);

  // Every request is linked to new1 and NONE was queued apart.
  for (const id of ['w11237', 'w10914', 'w10951']) {
    const w = store.work.get(id)!;
    assert.ok(w.sessionIds.includes('new1'), `${id} linked to new1`);
    assert.notEqual(w.status, 'queued', `${id} is not queued`);
    assert.ok(w.awayMove?.line.includes('moved from m5 (offline 9 min) to beast/agent22'), `${id} marked awayMoved`);
  }
  // Machine gate dropped on w11237, CI gate preserved and re-attributed on w10951.
  assert.equal(store.work.get('w11237')!.status, 'active');
  const ciReq = store.work.get('w10951')!;
  assert.equal(ciReq.status, 'blocked');
  assert.equal(ciReq.blocked?.ref, 'ci:Final-Factory/ffu#3562');
  assert.equal(ciReq.blocked?.by, 'worker new1');

  // new1 can read all 3 briefs via read_work.
  for (const id of ['w11237', 'w10914', 'w10951']) {
    const txt = agents.readWorkFor('new1', { id });
    assert.match(txt, new RegExp(`Brief for ${id}\\.`));
  }

  // m5 comes back online: pending rescue runs and sends ONE consolidated message to new1.
  const m = machines as unknown as { canMoveRescue: (id: string) => boolean; canMoveRescueSave: (id: string) => boolean; moveRescue: () => Promise<unknown> };
  m.canMoveRescue = () => true;
  m.canMoveRescueSave = () => true;
  m.moveRescue = async () => RESCUE_REPORT;
  agents.runPendingRescues('m5');
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(sent.length, 1, 'one consolidated rescue message to new1, not 3 duplicates');
  assert.equal(sent[0]!.id, 'new1');
  assert.match(sent[0]!.text, /w11237, w10914, w10951 moved off their worker 21aee429/);
  assert.match(sent[0]!.text, /att_bundle123/);
  assert.match(sent[0]!.text, /att_temp456/);
});

test('w11344: real startMoved puts all co-moved requests (including CI-only) into the new worker start message', async (t) => {
  const { store, agents, starts, worker, request, settled } = await setup(t, { realStartMoved: true });
  worker('21aee429');
  request('w11237', {
    status: 'blocked',
    blocked: { kind: 'machine', ref: 'm5', what: 'm5 coming back', at: ago(9 * MIN), by: 'worker 21aee429' },
  });
  request('w10914', { status: 'active' });
  request('w10951', {
    status: 'blocked',
    blocked: { kind: 'pr', ref: 'ci:Final-Factory/ffu#3562', what: 'CI on Final-Factory/ffu#3562', at: ago(20 * MIN), by: 'worker 21aee429' },
  });

  agents.moveAwayWork(NOW);
  await settled('21aee429');

  assert.equal(starts.length, 1);
  const prompt = starts[0]!.prompt ?? '';
  assert.match(prompt, /Brief for w11237\./);
  assert.match(prompt, /Brief for w10914\./);
  assert.match(prompt, /Brief for w10951\./);
  assert.match(prompt, /Status: still waiting on .*Final-Factory\/ffu#3562.*\(moved with you\)/);
  assert.match(prompt, /Grouped move \(w11344\): all 3 open requests of displaced worker 21aee429/);
  assert.deepEqual(store.work.get('w10951')!.sessionIds, ['new1']);
  assert.equal(store.work.get('w10951')!.status, 'blocked');
});

test('w11344: computer returning before queued sibling requests are placed records rescuedTo, holds auto-dispatch, allows read_work, and delivers rescue to every worker taking them', async (t) => {
  const { store, machines, agents, x, sent, worker, request } = await setup(t);
  const old = worker('21aee429', {
    rescuePending: { machine: 'm5', requests: ['w11237', 'w10914', 'w11121'], at: OLD, to: 'beast', branch: 'w10914-cells-owner-merge' },
  });
  const new1: SessionInfo = { id: '9c6dd5b7', kind: 'worker', title: 'w11237: Group 2', status: 'idle', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'beast', machineSandbox: 'agent22' };
  store.putSession(new1);

  const hbBase = { at: OLD, from: 'm5/agent7', session: '21aee429', branch: 'w10914-cells-owner-merge', why: 'm5 offline', note: 'last report', how: 'moved by FF Factory: m5 (offline 9 min) (w2544)', saved: 'm5 is offline, so the move rescue (w6998) is pending', to: 'beast', siblingIds: ['w11237', 'w10914', 'w11121'] };
  // w11237 moved to 9c6dd5b7; w10914 and w11121 queued apart.
  request('w11237', { sessionIds: ['9c6dd5b7'], movedOff: { '21aee429': OLD }, handedBack: hbBase });
  request('w10914', { status: 'queued', sessionIds: [], movedOff: { '21aee429': OLD }, handedBack: { ...hbBase } });
  request('w11121', { status: 'queued', sessionIds: [], movedOff: { '21aee429': OLD }, handedBack: { ...hbBase } });

  // Requirement 2: new worker 9c6dd5b7 can read the briefs of all requests the displaced worker held.
  const scope = readScope([...store.work.values()], '9c6dd5b7');
  assert.deepEqual(scope.own, ['w11237']);
  assert.deepEqual(scope.named, ['w10914', 'w11121']);
  assert.match(agents.readWorkFor('9c6dd5b7', { id: 'w10914' }), /Brief for w10914\./);
  assert.match(agents.readWorkFor('9c6dd5b7', { id: 'w11121' }), /Brief for w11121\./);

  // m5 comes back before w10914 and w11121 are placed: pending rescue runs.
  const m = machines as unknown as { canMoveRescue: (id: string) => boolean; canMoveRescueSave: (id: string) => boolean; moveRescue: () => Promise<unknown> };
  m.canMoveRescue = () => true;
  m.canMoveRescueSave = () => true;
  m.moveRescue = async () => RESCUE_REPORT;
  agents.runPendingRescues('m5');
  await new Promise((r) => setTimeout(r, 30));

  // 9c6dd5b7 received the rescue message.
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.id, '9c6dd5b7');
  assert.match(sent[0]!.text, /att_bundle123/);

  // old.rescueDelivered recorded who received it.
  const rd = store.sessions.get(old.id)!.rescueDelivered;
  assert.ok(rd, 'rescueDelivered recorded');
  assert.equal(rd.foundWork, true);
  assert.deepEqual(rd.heirs, ['9c6dd5b7']);

  // Queued siblings w10914 and w11121 recorded rescuedTo = 9c6dd5b7 AND updated saved with the bundle/attachment.
  const w10914 = store.work.get('w10914')!;
  assert.equal(w10914.handedBack?.rescuedTo?.worker, '9c6dd5b7');
  assert.equal(w10914.handedBack?.rescuedTo?.request, 'w11237');
  assert.match(w10914.handedBack?.saved ?? '', /att_bundle123/);
  assert.match(w10914.handedBack?.saved ?? '', /att_temp456/);

  // Auto-dispatch holds w10914 instead of starting a second worker on already-rescued work.
  const earlyCtx: AutoDispatchEarlyContext = {
    blockingOverlapsCount: 0,
    allOverlapsCount: 0,
    crashPeersCount: 0,
    liveWorkersCount: 0,
    openRelatedLiveWorker: false,
    machineIds: ['beast', 'm5'],
    pinIds: [],
    allPinnedAway: false,
    rescuedToWorker: '9c6dd5b7',
  };
  assert.equal(earlyDeferReason(w10914, 'capacity_freed', earlyCtx), 'rescued_to:9c6dd5b7');
  const plan = assessWork(w10914, 'capacity_freed', { ...earlyCtx, fittingMachines: [{ id: 'm5' }], pickBest: () => ({ id: 'm5', why: 'room' }), unfitSummary: '' });
  assert.deepEqual(plan, { decision: 'defer_to_model', reason: 'rescued_to:9c6dd5b7' });

  // Requirement 3: if a worker later takes w10914 (either fresh handover or message_agent), it gets the rescue branch/attachment.
  const ho = handoverNote(w10914, { related: [], handedBack: w10914.handedBack });
  assert.match(ho, /att_bundle123/);
  assert.match(ho, /worker 9c6dd5b7 \(on w11237\) already received the rescued work from 21aee429/);

  const notice = x.rescueNoticeFor(w10914, 'secondWorker');
  assert.match(notice, /att_bundle123/);
  assert.match(notice, /att_temp456/);
  assert.equal(x.rescueNoticeFor(w10914, 'secondWorker'), '', 'not sent twice to the same worker');
  assert.equal(x.rescueNoticeFor(w10914, '9c6dd5b7'), '', 'not sent again to original heir');
});

test('w11344: single-request worker whose computer goes offline behaves unchanged', async (t) => {
  const { store, machines, agents, starts, sent, worker, request, settled } = await setup(t);
  worker('a53c6121', { title: 'w11338: FFU mass merge' });
  request('w11338', {
    sessionIds: ['a53c6121'],
    status: 'blocked',
    blocked: { kind: 'machine', ref: 'm5', what: 'm5 coming back', at: ago(9 * MIN), by: 'worker a53c6121' },
  });

  const did = agents.moveAwayWork(NOW);
  assert.deepEqual(did, [['w11338', 'moved off m5 (offline 9 min) (w2544)']]);
  await settled('a53c6121');

  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0]!.coMoved, []);
  assert.equal(starts[0]!.hb.siblingIds, undefined);
  assert.match(starts[0]!.lead ?? '', /you carry w11338 on from where it left off/);
  assert.deepEqual(store.work.get('w11338')!.sessionIds, ['new1']);

  const m = machines as unknown as { canMoveRescue: (id: string) => boolean; canMoveRescueSave: (id: string) => boolean; moveRescue: () => Promise<unknown> };
  m.canMoveRescue = () => true;
  m.canMoveRescueSave = () => true;
  m.moveRescue = async () => ({ ...RESCUE_REPORT, session: 'a53c6121', request: 'w11338' });
  agents.runPendingRescues('m5');
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.id, 'new1');
  assert.match(sent[0]!.text, /w11338 moved off its worker a53c6121/);
});

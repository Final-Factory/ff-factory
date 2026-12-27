import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { isPortalOnlyHub, type Config } from './config.ts';
import { OPS_ID, OpsWorker } from './opsWorker.ts';
import { Timers } from './timers.ts';
import { CellMachineUpdates, HubCellMachineUpdates } from './cellMachineUpdate.ts';
import { AutoDeploy } from './autoDeploy.ts';
import type { LinkUpdateReport } from './machineProtocol.ts';
import type { Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { setVaultContext } from './vault.ts';
import { useFakeVault } from './testVault.ts';

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const CARA: Requester = { userId: 'cara', displayName: 'Cara' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner', portal: true },
  { ...CARA, role: 'member' },
];

async function until(what: string, cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeLinkReport(overrides: Partial<LinkUpdateReport> = {}): LinkUpdateReport {
  return {
    id: 'rep-1',
    form: 'update',
    commit: 'ab3b67a3c0000000000000000000000000000000',
    ok: true,
    exit: 0,
    before: '3261b5d200000000000000000000000000000000',
    after: 'ab3b67a3c0000000000000000000000000000000',
    log: '~ daemon: 3261b5d2 -> ab3b67a3c\nOK',
    at: new Date().toISOString(),
    ...overrides,
  };
}

function makePortal(t: { after: (fn: () => void | Promise<void>) => void }) {
  useFakeVault();
  t.after(() => setVaultContext(undefined));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w10800-'));
  // Pre-H4 hub: cellMode is false and hub.finalFactoryCell is not set -> isPortalOnlyHub(cfg) === false
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'develop',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  assert.equal(isPortalOnlyHub(cfg), false, 'test harness must be a pre-H4 hub (isPortalOnlyHub === false)');
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  const o = agents.orchestrators;
  t.after(async () => {
    o.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    // A background save of the store may still be writing into dir: wait for it, or the rm meets a file made mid-way
    // (ENOTEMPTY on Linux CI, w11662).
    await store.saved();
    store.flush();
    await store.saved();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, cfg, store, sessions, machines, agents, o };
}

function addWork(store: Store, id: string, ledger: 'portal' | 'project', by: Requester = BEN): WorkItem {
  const now = new Date().toISOString();
  const w: WorkItem = {
    id,
    title: `Test request ${id}`,
    brief: `Brief for ${id}`,
    requestedBy: by,
    requesters: [by],
    status: 'active',
    priority: 'normal',
    keys: [],
    humanAsked: false,
    sessionIds: [],
    overlaps: [],
    asks: 0,
    createdAt: now,
    updatedAt: now,
    log: [],
    ...(ledger === 'portal' ? { ledger: 'portal' } : {}),
  };
  store.putWork(w);
  return w;
}

test('w10800: ops_worker send from personalFor(BEN, true) on pre-H4 hub delivers back to personalFor(BEN, true) and never wakes personalFor(BEN, false)', async (t) => {
  const { dir, store, sessions, agents, o } = makePortal(t);
  const portalOrch = o.personalFor(BEN, true);
  const ffOrch = o.personalFor(BEN, false);
  assert.notEqual(portalOrch.info.id, ffOrch.info.id);

  agents.ops.send(portalOrch.info, 'check portal status', false, [], true);

  // Verify callerSessionId was persisted in ops-worker.json.
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'ops-worker.json'), 'utf8'));
  assert.equal(persisted.job.callerSessionId, portalOrch.info.id);
  assert.equal(persisted.inFlight.callerSessionId, portalOrch.info.id);

  await until('portal orchestrator receives [ops worker] reply', () =>
    store.readTranscript(portalOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('[ops worker] finished a turn')),
  );
  // Give any stray delivery a chance to land.
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(store.readTranscript(ffOrch.info.id).length, 0, 'personalFor(BEN, false) must never be woken');
  assert.equal(ffOrch.info.turns, 0);

  // Reverse direction: sending from personalFor(BEN, false) delivers back to personalFor(BEN, false) without waking portalOrch.
  const portalCountBefore = store.readTranscript(portalOrch.info.id).filter((e) => e.kind === 'user').length;
  agents.ops.send(ffOrch.info, 'check game machine', true, [], true);

  await until('project orchestrator receives [ops worker] reply', () =>
    store.readTranscript(ffOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('[ops worker] finished a turn')),
  );
  await new Promise((r) => setTimeout(r, 50));
  const portalCountAfter = store.readTranscript(portalOrch.info.id).filter((e) => e.kind === 'user').length;
  assert.equal(portalCountAfter, portalCountBefore, 'personalFor(BEN, true) must not receive a callback from a job started by personalFor(BEN, false)');
});

test('w10800: ops_worker timer fire preserves callerSessionId across timers.json and delivers back to personalFor(BEN, true)', async (t) => {
  const { dir, store, agents, o } = makePortal(t);
  const portalOrch = o.personalFor(BEN, true);
  const ffOrch = o.personalFor(BEN, false);

  agents.ops.send(portalOrch.info, 'start monitoring', false, [], true);

  await until('initial ops turn ends', () =>
    store.readTranscript(portalOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('[ops worker] finished a turn')),
  );
  const beforeCount = store.readTranscript(portalOrch.info.id).filter((e) => e.kind === 'user' && e.text.includes('[ops worker] finished a turn')).length;

  const auth = agents.ops.timerAuthority();
  assert.equal(auth.callerSessionId, portalOrch.info.id);

  // Create timer via Timers persisted to disk, then reload from disk to prove persistence.
  const timerFile = path.join(dir, 'w10800-timers.json');
  let now = Date.parse('2026-12-23T12:00:00Z');
  const host = {
    exists: (id: string) => id === OPS_ID,
    busy: () => false,
    deliver: (id: string, text: string, a?: import('./timers.ts').TimerAuthority) => {
      if (id === OPS_ID) agents.ops.timerFired(text, a);
    },
  };
  const ts1 = new Timers(host, timerFile);
  ts1.now = () => now;
  ts1.create(OPS_ID, { title: 'poll status', note: 'check again', schedule: { every_minutes: 5 } }, BEN.userId, auth);

  // Verify persisted timers.json contains callerSessionId.
  const saved = JSON.parse(fs.readFileSync(timerFile, 'utf8'));
  assert.equal(saved.timers[0].callerSessionId, portalOrch.info.id);

  // Reload in a fresh Timers instance and fire.
  const ts2 = new Timers(host, timerFile);
  ts2.now = () => now;
  ts2.start();
  t.after(() => ts2.stop());
  now += 6 * 60_000;
  ts2.tick();

  await until('timer ops turn delivers to portal orchestrator', () =>
    store.readTranscript(portalOrch.info.id).filter((e) => e.kind === 'user' && e.text.includes('[ops worker] finished a turn')).length > beforeCount,
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.readTranscript(ffOrch.info.id).length, 0, 'personalFor(BEN, false) must never be woken by ops timer');
});

test('w10800: Timers.rehome updates callerSessionId on ops-worker timers when orchestrator resets conversation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w10800-rehome-'));
  try {
    const file = path.join(dir, 'timers.json');
    const deliveries: { id: string; callerSessionId?: string }[] = [];
    let now = Date.parse('2026-12-23T12:00:00Z');
    const ts = new Timers(
      {
        exists: () => true,
        busy: () => false,
        deliver: (id, _text, authority) => deliveries.push({ id, callerSessionId: authority?.callerSessionId }),
      },
      file,
    );
    ts.now = () => now;
    ts.create(OPS_ID, { title: 'watch', note: 'check', schedule: { every_minutes: 5 } }, BEN.userId, {
      person: BEN,
      workIds: [],
      callerSessionId: 'old-portal-session',
    });
    ts.rehome('old-portal-session', 'new-portal-session');
    now += 6 * 60_000;
    ts.tick();
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].callerSessionId, 'new-portal-session');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w10800: backward-compatible with persisted ops-worker.json and timers.json lacking callerSessionId', async (t) => {
  const { dir, cfg, store, sessions, o } = makePortal(t);
  const portalOrch = o.personalFor(BEN, true);
  const ffOrch = o.personalFor(BEN, false);

  // Legacy ops-worker.json without callerSessionId on job, deploy, inFlight, or devDriveWatches.
  const opsFile = path.join(dir, 'legacy-ops.json');
  fs.writeFileSync(
    opsFile,
    JSON.stringify({
      job: { by: BEN, at: new Date().toISOString(), what: 'legacy job' },
      devDriveWatches: [{ machine: 'beast', workId: 'w9000', by: BEN, since: Date.now(), reported: true }],
      inFlight: { id: 'inf-1', by: BEN, sentAt: new Date().toISOString(), text: 'legacy task', kind: 'orchestrator', result: 'legacy result text' },
    }),
  );

  const ops = new OpsWorker({
    sessions,
    store,
    options: () => ({}),
    tellOrchestrator: (person, text, callerSessionId) => {
      const target = o.callbackTargetFor(person, callerSessionId, o.holdsPortal(person.userId) || isPortalOnlyHub(cfg));
      void sessions.send(target.info.id, text, 'system', undefined, { requestedBy: person });
    },
    personTurn: () => true,
    file: opsFile,
  });
  t.after(() => ops.close());

  // 1. Preserved inFlight result without callerSessionId falls back to personalFor(BEN, true) for portal-granted Ben.
  ops.start(10);
  await until('preserved legacy result delivered to portalOrch', () =>
    store.readTranscript(portalOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('legacy result text')),
  );

  // 2. Legacy DevDriveWatch without callerSessionId also falls back to personalFor(BEN, true).
  ops.devDriveHostReport('beast', 'Dev Drive: grown', 'Grew D: to 300 GB');
  await until('legacy devDrive follow-up delivered to portalOrch', () =>
    store.readTranscript(portalOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('w9000')),
  );

  // 3. Legacy timers.json without callerSessionId loads cleanly and fires to personalFor(BEN, true).
  const legacyTimersFile = path.join(dir, 'legacy-timers.json');
  const now = Date.parse('2026-12-23T12:00:00Z');
  fs.writeFileSync(
    legacyTimersFile,
    JSON.stringify({
      timers: [
        {
          id: 't-legacy01',
          owner: OPS_ID,
          title: 'legacy timer',
          note: 'ping',
          schedule: { kind: 'every', minutes: 5 },
          createdBy: 'ben',
          createdAt: '2026-12-23T11:00:00Z',
          updatedAt: '2026-12-23T11:00:00Z',
          fires: 0,
          nextDueAt: '2026-12-23T11:55:00Z',
          nextFireAt: '2026-12-23T11:55:00Z',
          enabled: true,
          person: BEN,
          workIds: [],
        },
      ],
      deliveries: {},
    }),
  );
  const deliveredAuth: (import('./timers.ts').TimerAuthority | undefined)[] = [];
  const ts = new Timers(
    {
      exists: () => true,
      busy: () => false,
      deliver: (_id, _text, authority) => deliveredAuth.push(authority),
    },
    legacyTimersFile,
  );
  ts.now = () => now;
  ts.start();
  t.after(() => ts.stop());
  assert.equal(deliveredAuth.length, 1);
  assert.equal(deliveredAuth[0]?.person.userId, 'ben');
  assert.equal(deliveredAuth[0]?.callerSessionId, undefined);

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.readTranscript(ffOrch.info.id).length, 0, 'personalFor(BEN, false) must never be woken');
});

test('w10800: ops_worker machine_update (hub daemon-link + cell) delivers back to personalFor(BEN, true) and never wakes personalFor(BEN, false)', async (t) => {
  const { dir, cfg, store, sessions, o } = makePortal(t);
  const portalOrch = o.personalFor(BEN, true);
  const ffOrch = o.personalFor(BEN, false);
  addWork(store, 'w10800', 'portal');

  // Wire HubCellMachineUpdates exactly as server/index.ts does.
  const cellRunner = new CellMachineUpdates({
    project: 'lens-scout',
    machine: (id) => (id === 'cassidy-pc' ? { id: 'cassidy-pc', root: 'E:\\lensffw', platform: 'win32' } : undefined),
    canLink: () => true,
    isOnline: () => true,
    linkUpdate: async () => makeLinkReport(),
    linkTools: async () => makeLinkReport({ form: 'tools' }),
    linkRestart: async () => undefined,
    log: () => undefined,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    waitOnlineMs: 50,
  });
  const hubCell = new HubCellMachineUpdates({
    hasCell: (p) => p === 'lens-scout',
    call: async (_p, endpoint, body) => {
      const res = endpoint === '/internal/machine-update' ? cellRunner.start(body) : cellRunner.status(body);
      return { status: res.status, body: JSON.stringify(res.body) };
    },
    tell: (person, text, callerSessionId) => {
      const target = o.callbackTargetFor(person, callerSessionId, o.holdsPortal(person.userId) || isPortalOnlyHub(cfg));
      void sessions.send(target.info.id, text, 'system', undefined, { requestedBy: person });
    },
    log: () => undefined,
    pollMs: 5,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });

  const ops = new OpsWorker({
    sessions,
    store,
    options: () => ({}),
    tellOrchestrator: (person, text, callerSessionId) => {
      const target = o.callbackTargetFor(person, callerSessionId, o.holdsPortal(person.userId) || isPortalOnlyHub(cfg));
      void sessions.send(target.info.id, text, 'system', undefined, { requestedBy: person });
    },
    personTurn: () => true,
    file: path.join(dir, 'ops-mu.json'),
    machine: (id) => (id === 'biscuit' ? { id: 'biscuit', root: '/home/ben/ffw', platform: 'linux', target: 'ben@biscuit' } : undefined),
    ownRequestProblem: () => undefined,
    linkUpdate: () => Promise.resolve(makeLinkReport()),
    cellMachineUpdate: (args) => hubCell.start(args),
  });
  t.after(() => ops.close());

  // 1. Hub machine_update over daemon link.
  ops.machineInstall(portalOrch.info, { machine: 'biscuit', workId: 'w10800' });
  await until('hub machine_update report reaches portalOrch', () =>
    store.readTranscript(portalOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('[machine update for w10800]') && e.text.includes('biscuit')),
  );

  // 2. Cell machine_update via HubCellMachineUpdates.
  await ops.cellMachineInstall(portalOrch.info, { project: 'lens-scout', machine: 'cassidy-pc', workId: 'w10800', installTools: true });
  await until('cell machine_update report reaches portalOrch', () =>
    store.readTranscript(portalOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('[machine update for w10800]') && e.text.includes('cassidy-pc')),
  );

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.readTranscript(ffOrch.info.id).length, 0, 'personalFor(BEN, false) must never be woken by hub or cell machine_update');
});

test('w10800: AutoDeploy and MachineRollout route portal-wide events to personalFor(BEN, true) on pre-H4 hub', async (t) => {
  const { dir, store, sessions, agents, o } = makePortal(t);
  const portalOrch = o.personalFor(BEN, true);
  const ffOrch = o.personalFor(BEN, false);
  const caraOrch = o.personalFor(CARA, false);

  // 1. AutoDeploy wired as server/index.ts does: personalFor(person, holdsPortal(person.userId)).
  let adNow = Date.parse('2026-12-23T12:00:00Z');
  let runningSha = '1111111111111111111111111111111111111111';
  const nextSha = '2222222222222222222222222222222222222222';
  const ad = new AutoDeploy({
    dataDir: dir,
    enabled: () => true,
    settings: () => ({ quietMinutes: 0 }),
    running: () => runningSha,
    github: {
      head: async () => nextSha,
      ci: async () => ({ state: 'green', workflows: 'CI', text: 'CI green' }),
      prsBetween: async () => [{ number: 999, title: 'fix', sha: nextSha }],
    },
    busy: async () => [],
    underway: () => [],
    request: () => undefined,
    peopleOf: () => [BEN, CARA],
    tell: (person, text) => void sessions.send(o.personalFor(person, o.holdsPortal(person.userId)).info.id, text, 'system', undefined, { requestedBy: person }),
    now: () => adNow,
  });
  await ad.tick();
  adNow += 20 * 60_000;
  await ad.tick();
  // Simulate verified portal deploy landing on nextSha.
  adNow += 60_000;
  runningSha = nextSha;
  fs.writeFileSync(path.join(dir, 'update.verified.json'), JSON.stringify({ sha: nextSha, at: new Date(adNow).toISOString() }));
  await ad.tick();

  await until('AutoDeploy deployed notice reaches portalOrch for Ben', () =>
    store.readTranscript(portalOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('[portal deploy]') && e.text.includes('#999')),
  );
  await until('AutoDeploy deployed notice reaches project orch for non-portal Cara', () =>
    store.readTranscript(caraOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('[portal deploy]') && e.text.includes('#999')),
  );
  assert.equal(store.readTranscript(ffOrch.info.id).length, 0, 'personalFor(BEN, false) must never be woken by AutoDeploy');

  // 2. MachineRollout (real instance inside Agents) routes to personalFor(BEN, true) on pre-H4 hub.
  const portalCountBefore = store.readTranscript(portalOrch.info.id).length;
  // Trigger MachineRollout's host.tell via its configured host.
  (agents.rollout as unknown as { d: { host: { tell: (person: Requester | undefined, text: string) => void } } }).d.host.tell(
    BEN,
    '[machine rollout] all machines updated to abc123456.',
  );
  await until('MachineRollout notice reaches portalOrch for Ben', () =>
    store.readTranscript(portalOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('[machine rollout]')),
  );
  assert.ok(store.readTranscript(portalOrch.info.id).length > portalCountBefore);
  assert.equal(store.readTranscript(ffOrch.info.id).length, 0, 'personalFor(BEN, false) must never be woken by MachineRollout');
});

test('w10800: portal-ledger [worker update] routes to personalFor(BEN, true) even without request id in first 240 chars', async (t) => {
  const { store, sessions, o } = makePortal(t);
  const portalOrch = o.personalFor(BEN, true);
  const ffOrch = o.personalFor(BEN, false);

  // Create a portal-ledger request and link a worker whose title has NO wNNN.
  const w = addWork(store, 'w10800', 'portal');
  const worker = sessions.create({
    kind: 'worker',
    title: 'Meta-audit follow-up without id in title',
    model: 'opus',
    permissionMode: 'bypassPermissions',
    options: () => ({}),
    requestedBy: BEN,
  });
  w.sessionIds = [worker.info.id];
  store.putWork(w);

  // Trigger a turn started by an orchestrator; its final message has >240 chars of prose with NO w10800 in the first 240 chars.
  const longProse = `${'Finished investigating hub callback routing. '.repeat(8)}All checks passed.`;
  assert.ok(longProse.length > 260);
  sessions.send(worker.info.id, longProse, 'orchestrator', undefined, { requestedBy: BEN });

  await until('portal orchestrator receives [worker update]', () =>
    store.readTranscript(portalOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('[worker update]')),
  );
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(store.readTranscript(ffOrch.info.id).length, 0, 'personalFor(BEN, false) must never be woken by portal-ledger [worker update]');

  // Also test explicit portal boolean override on toPeople directly.
  o.toPeople([BEN], '[worker update] plain message with no request id', false, true);
  await until('explicit portal=true delivered to portalOrch', () =>
    store.readTranscript(portalOrch.info.id).some((e) => e.kind === 'user' && e.text.includes('plain message with no request id')),
  );
  assert.equal(store.readTranscript(ffOrch.info.id).length, 0);
});

test('w10800: callbackTargetFor falls back cleanly when callerSessionId is missing, deleted, or belongs to another user/kind', async (t) => {
  const { sessions, o } = makePortal(t);
  const portalOrch = o.personalFor(BEN, true);
  const ffOrch = o.personalFor(BEN, false);
  const caraOrch = o.personalFor(CARA, false);
  const worker = sessions.create({
    kind: 'worker',
    title: 'some worker',
    model: 'opus',
    permissionMode: 'bypassPermissions',
    options: () => ({}),
    requestedBy: BEN,
  });

  // Valid callerSessionId -> exact match.
  assert.equal(o.callbackTargetFor(BEN, portalOrch.info.id, false).info.id, portalOrch.info.id);
  assert.equal(o.callbackTargetFor(BEN, ffOrch.info.id, true).info.id, ffOrch.info.id);

  // Missing / deleted / wrong-user / non-personal -> fallback.
  assert.equal(o.callbackTargetFor(BEN, undefined, true).info.id, portalOrch.info.id);
  assert.equal(o.callbackTargetFor(BEN, 'deleted-session-id', true).info.id, portalOrch.info.id);
  assert.equal(o.callbackTargetFor(BEN, caraOrch.info.id, true).info.id, portalOrch.info.id);
  assert.equal(o.callbackTargetFor(BEN, worker.info.id, true).info.id, portalOrch.info.id);
  assert.equal(o.callbackTargetFor(CARA, undefined, false).info.id, caraOrch.info.id);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CellIdentity, cellInternal, signHeaders } from './cellIdentity.ts';
import {
  CELL_UPDATE_LOG_MAX,
  CellMachineUpdates,
  HubCellMachineUpdates,
  checkCellMachineUpdateStart,
  checkCellMachineUpdateStatus,
  formatCellMachineUpdateReport,
  type CellMachineUpdateSnapshot,
} from './cellMachineUpdate.ts';
import { OpsWorker } from './opsWorker.ts';
import type { LinkUpdateReport } from './machineProtocol.ts';
import type { Requester, SessionInfo } from '../shared/types.ts';

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const OTHER: Requester = { userId: 'cassidy', displayName: 'Cassidy' };

const orch = (id: string, owner?: Requester, role: 'personal' | 'dispatcher' = 'personal'): SessionInfo =>
  ({ id, title: id, kind: 'orchestrator', orchestratorRole: role, ...(owner ? { requestedBy: owner } : {}), live: true, startedAt: new Date().toISOString() }) as unknown as SessionInfo;

const makeReport = (overrides: Partial<LinkUpdateReport> = {}): LinkUpdateReport => ({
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
});

const flush = () => new Promise<void>((r) => setTimeout(r, 20));

test('w10760: checkCellMachineUpdateStart validates machine id, tools, restartAfterTools and flags', () => {
  assert.equal(typeof checkCellMachineUpdateStart(null), 'string');
  assert.equal(typeof checkCellMachineUpdateStart({ machine: 'BAD_ID!' }), 'string');
  assert.equal(typeof checkCellMachineUpdateStart({ machine: 'cassidy-pc', tools: 'yes' }), 'string');
  assert.equal(typeof checkCellMachineUpdateStart({ machine: 'cassidy-pc', flags: { bogusFlag: 1 } }), 'string');
  assert.equal(typeof checkCellMachineUpdateStart({ machine: 'cassidy-pc', flags: { maxSandboxes: [1] } }), 'string');

  const ok = checkCellMachineUpdateStart({ machine: 'Cassidy-PC', tools: true, flags: { workerFence: 'on', maxUnity: 1 } });
  assert.ok(typeof ok !== 'string');
  assert.equal(ok.machine, 'cassidy-pc');
  assert.equal(ok.tools, true);
  assert.equal(ok.restartAfterTools, true);
  assert.deepEqual(ok.flags, { workerFence: 'on', maxUnity: 1 });

  const noTools = checkCellMachineUpdateStart({ machine: 'cassidy-pc' });
  assert.ok(typeof noTools !== 'string');
  assert.equal(noTools.tools, false);
  assert.equal(noTools.restartAfterTools, false);

  assert.equal(typeof checkCellMachineUpdateStatus({}), 'string');
  assert.deepEqual(checkCellMachineUpdateStatus({ jobId: 'job-123' }), { jobId: 'job-123' });
});

test('w10760: CellMachineUpdates runs update -> tools -> restart in order and trims huge logs', async () => {
  const calls: string[] = [];
  let online = true;
  const runner = new CellMachineUpdates({
    project: 'lens-scout',
    machine: (id) => (id === 'cassidy-pc' ? { id: 'cassidy-pc', root: 'E:\\lensffw', platform: 'win32' } : undefined),
    canLink: () => true,
    isOnline: () => online,
    linkUpdate: async (id, flags) => {
      calls.push(`update:${id}:${JSON.stringify(flags ?? {})}`);
      return makeReport({ log: 'x'.repeat(CELL_UPDATE_LOG_MAX + 5000) });
    },
    linkTools: async (id) => {
      calls.push(`tools:${id}`);
      return makeReport({ form: 'tools', log: 'agy 1.5.30 installed' });
    },
    linkRestart: async (id) => {
      calls.push(`restart:${id}`);
      online = false;
      setTimeout(() => { online = true; }, 5);
    },
    log: () => undefined,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    waitOnlineMs: 200,
  });

  const started = runner.start({ machine: 'cassidy-pc', tools: true, restartAfterTools: true });
  assert.equal(started.status, 200);
  const jobId = started.body.jobId as string;
  assert.ok(jobId);

  // Concurrent start for the same machine is refused with 409 while in flight.
  const dup = runner.start({ machine: 'cassidy-pc', tools: true });
  assert.equal(dup.status, 409);

  await new Promise((r) => setTimeout(r, 60));
  const st = runner.status({ jobId });
  assert.equal(st.status, 200);
  const snap = st.body as unknown as CellMachineUpdateSnapshot;
  assert.equal(snap.done, true);
  assert.equal(snap.status, 'ok');
  assert.deepEqual(calls, ['update:cassidy-pc:{}', 'tools:cassidy-pc', 'restart:cassidy-pc']);
  assert.equal(snap.update?.ok, true);
  assert.ok((snap.update?.log?.length ?? 0) <= CELL_UPDATE_LOG_MAX + 32);
  assert.equal(snap.toolsReport?.ok, true);
  assert.deepEqual(snap.restart, { ok: true, online: true });
});

test('w10760: CellMachineUpdates skips tools/restart when update fails or tools=false, and skips restart when tools fails', async () => {
  const calls: string[] = [];
  const failUpdate = new CellMachineUpdates({
    project: 'lens-scout',
    machine: () => ({ id: 'cassidy-pc', root: 'E:\\lensffw', platform: 'win32' }),
    canLink: () => true,
    isOnline: () => true,
    linkUpdate: async () => {
      calls.push('update');
      return makeReport({ ok: false, exit: 1, note: 'bundle failed' });
    },
    linkTools: async () => {
      calls.push('tools');
      return makeReport({ form: 'tools' });
    },
    linkRestart: async () => {
      calls.push('restart');
    },
    log: () => undefined,
    sleep: async () => undefined,
  });

  const s1 = failUpdate.start({ machine: 'cassidy-pc', tools: true });
  assert.equal(s1.status, 200);
  await flush();
  const snap1 = failUpdate.status({ jobId: s1.body.jobId }).body as unknown as CellMachineUpdateSnapshot;
  assert.equal(snap1.done, true);
  assert.equal(snap1.status, 'failed');
  assert.deepEqual(calls, ['update']);

  const calls2: string[] = [];
  const failTools = new CellMachineUpdates({
    project: 'lens-scout',
    machine: () => ({ id: 'cassidy-pc', root: 'E:\\lensffw', platform: 'win32' }),
    canLink: () => true,
    isOnline: () => true,
    linkUpdate: async () => {
      calls2.push('update');
      return makeReport({ ok: true });
    },
    linkTools: async () => {
      calls2.push('tools');
      return makeReport({ form: 'tools', ok: false, exit: 2, note: 'agy download failed' });
    },
    linkRestart: async () => {
      calls2.push('restart');
    },
    log: () => undefined,
    sleep: async () => undefined,
  });

  const s2 = failTools.start({ machine: 'cassidy-pc', tools: true });
  assert.equal(s2.status, 200);
  await flush();
  const snap2 = failTools.status({ jobId: s2.body.jobId }).body as unknown as CellMachineUpdateSnapshot;
  assert.equal(snap2.done, true);
  assert.equal(snap2.status, 'failed');
  assert.equal(snap2.toolsReport?.ok, false);
  assert.equal(snap2.restart, undefined);
  assert.deepEqual(calls2, ['update', 'tools']);
});

test('w10760: CellMachineUpdates refuses unknown, local, non-root and non-linkable machines', () => {
  const runner = new CellMachineUpdates({
    project: 'lens-scout',
    machine: (id) => {
      if (id === 'local-pc') return { id: 'local-pc', root: 'C:\\ffw', local: true };
      if (id === 'non-root') return { id: 'non-root' };
      if (id === 'offline-pc') return { id: 'offline-pc', root: 'E:\\lensffw' };
      return undefined;
    },
    canLink: () => false,
    linkProblem: (id) => `${id} is offline`,
    isOnline: () => false,
    linkUpdate: async () => makeReport(),
    linkTools: async () => makeReport({ form: 'tools' }),
    linkRestart: async () => undefined,
    log: () => undefined,
  });

  assert.equal(runner.start({ machine: 'missing' }).status, 404);
  assert.equal(runner.start({ machine: 'local-pc' }).status, 400);
  assert.equal(runner.start({ machine: 'non-root' }).status, 400);
  const off = runner.start({ machine: 'offline-pc' });
  assert.equal(off.status, 409);
  assert.match(String(off.body.error), /offline-pc is offline/);
});

test('w10760: cellInternal routes /internal/machine-update and /internal/machine-update-status only for signed hub calls', async () => {
  const secret = 'a'.repeat(64);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10760-cell-'));
  const secretFile = path.join(dir, 'lens-scout');
  fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  const identity = new CellIdentity({ project: 'lens-scout', hubPeer: 'loopback', secretFile }, () => true);
  const runner = new CellMachineUpdates({
    project: 'lens-scout',
    machine: (id) => (id === 'cassidy-pc' ? { id: 'cassidy-pc', root: 'E:\\lensffw', platform: 'win32' } : undefined),
    canLink: () => true,
    isOnline: () => true,
    linkUpdate: async () => makeReport(),
    linkTools: async () => makeReport({ form: 'tools', log: 'agy 1.5.30 installed' }),
    linkRestart: async () => undefined,
    log: () => undefined,
    sleep: async () => undefined,
    waitOnlineMs: 20,
  });

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const v = identity.verify(req, pathname);
    if (!v.ok) {
      res.writeHead(v.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: v.why }));
      return;
    }
    await cellInternal(
      {
        project: 'lens-scout',
        writePeople: () => ({ changed: false, removed: [] }),
        closeUser: () => undefined,
        applySettings: () => undefined,
        readJson: async (r) => {
          const chunks: Buffer[] = [];
          for await (const c of r) chunks.push(c as Buffer);
          return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        },
        send: (r, status, body) => {
          r.writeHead(status, { 'content-type': 'application/json' });
          r.end(JSON.stringify(body));
        },
        machineUpdate: (body) => runner.start(body),
        machineUpdateStatus: (body) => runner.status(body),
      },
      req,
      res,
      pathname,
    );
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    // Unsigned call is refused (401).
    const unsigned = await fetch(`http://127.0.0.1:${port}/internal/machine-update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ machine: 'cassidy-pc', tools: true }),
    });
    assert.equal(unsigned.status, 401);

    // Signed hub call starts the update and status returns the finished snapshot.
    const startRes = await fetch(`http://127.0.0.1:${port}/internal/machine-update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signHeaders(secret, 'lens-scout', 'hub', 'tailnet', 'POST', '/internal/machine-update') },
      body: JSON.stringify({ machine: 'cassidy-pc', tools: true }),
    });
    assert.equal(startRes.status, 200);
    const startJson = (await startRes.json()) as { ok: boolean; jobId: string };
    assert.equal(startJson.ok, true);
    await flush();

    const statusRes = await fetch(`http://127.0.0.1:${port}/internal/machine-update-status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signHeaders(secret, 'lens-scout', 'hub', 'tailnet', 'POST', '/internal/machine-update-status') },
      body: JSON.stringify({ jobId: startJson.jobId }),
    });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as CellMachineUpdateSnapshot;
    assert.equal(statusJson.done, true);
    assert.equal(statusJson.status, 'ok');
    assert.equal(statusJson.toolsReport?.ok, true);
    assert.equal(statusJson.restart?.ok, true);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w10760: OpsWorker.cellMachineInstall enforces approval gates and HubCellMachineUpdates polls to completion', async () => {
  const told: { person: Requester; text: string }[] = [];
  const runner = new CellMachineUpdates({
    project: 'lens-scout',
    machine: (id) => (id === 'cassidy-pc' ? { id: 'cassidy-pc', root: 'E:\\lensffw', platform: 'win32' } : undefined),
    canLink: () => true,
    isOnline: () => true,
    linkUpdate: async () => makeReport(),
    linkTools: async () => makeReport({ form: 'tools', log: 'agy 1.5.30 installed' }),
    linkRestart: async () => undefined,
    log: () => undefined,
    sleep: async () => undefined,
    waitOnlineMs: 20,
  });

  const hub = new HubCellMachineUpdates({
    hasCell: (p) => p === 'lens-scout',
    call: async (_project, p, body) => {
      const r = p === '/internal/machine-update' ? runner.start(body) : runner.status(body);
      return { status: r.status, body: JSON.stringify(r.body) };
    },
    tell: (person, text) => told.push({ person, text }),
    log: () => undefined,
    pollMs: 5,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });

  const ops = new OpsWorker({
    sessions: { events: { on: () => {} } } as never,
    store: { readTranscript: () => [], sessions: new Map() } as never,
    options: () => ({}),
    tellOrchestrator: (person, text) => told.push({ person, text }),
    personTurn: () => true,
    file: path.join(os.tmpdir(), `ops-w10760-${Date.now()}.json`),
    ownRequestProblem: (id, userId) => (id === 'w10760' && userId === 'ben' ? undefined : 'not your open request'),
    cellMachineUpdate: (o) => hub.start(o),
  });

  // Gate checks: non-ops person, dispatcher, non-owned request, invalid project/machine.
  await assert.rejects(() => ops.cellMachineInstall(orch('o1', OTHER), { project: 'lens-scout', machine: 'cassidy-pc', workId: 'w10760', installTools: true }), /only from Lothsahn's and Ben's/);
  await assert.rejects(() => ops.cellMachineInstall(orch('d1', undefined, 'dispatcher'), { project: 'lens-scout', machine: 'cassidy-pc', workId: 'w10760', installTools: true }), /only from Lothsahn's and Ben's/);
  await assert.rejects(() => ops.cellMachineInstall(orch('o2', BEN), { project: 'lens-scout', machine: 'cassidy-pc', workId: 'w9999', installTools: true }), /not your open request/);
  await assert.rejects(() => ops.cellMachineInstall(orch('o2', BEN), { project: 'unknown-cell', machine: 'cassidy-pc', workId: 'w10760', installTools: true }), /no configured cell/);

  // w10894: it would change nothing there, so it is refused with the setting that decides.
  await assert.rejects(() => ops.cellMachineInstall(orch('o2', BEN), { project: 'lens-scout', machine: 'cassidy-pc', workId: 'w10760', maxAgentsPerSandbox: 4 }), /machine_settings agentLimit/);

  // Happy path: starts immediately, polls to completion, tells Ben's orchestrator.
  const reply = await ops.cellMachineInstall(orch('o2', BEN), { project: 'lens-scout', machine: 'cassidy-pc', workId: 'w10760', installTools: true });
  assert.match(reply, /Updating cassidy-pc in project "lens-scout" over its daemon's link/);
  assert.match(reply, /agent tools step/);
  assert.match(reply, /restart the daemon/);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(told.length, 1);
  assert.equal(told[0]!.person.userId, 'ben');
  assert.match(told[0]!.text, /\[machine update for w10760\]/);
  assert.match(told[0]!.text, /3261b5d20 → ab3b67a3c/);
  assert.match(told[0]!.text, /Agent tools step succeeded on cassidy-pc/);
  assert.match(told[0]!.text, /Post-tools daemon restart sent to cassidy-pc \(daemon is back online\)/);
});

test('w10760: OpsWorker.machineInstall with installTools runs linkUpdate -> linkTools -> linkRestart on hub machines', async () => {
  const calls: string[] = [];
  const told: string[] = [];
  const ops = new OpsWorker({
    sessions: { events: { on: () => {} } } as never,
    store: { readTranscript: () => [], sessions: new Map() } as never,
    options: () => ({}),
    tellOrchestrator: (_p, text) => told.push(text),
    personTurn: () => true,
    file: path.join(os.tmpdir(), `ops-w10760-hub-${Date.now()}.json`),
    ownRequestProblem: () => undefined,
    machine: () => ({ id: 'beast', root: 'F:\\ffw', platform: 'win32', target: 'beast' }),
    linkUpdate: async (id) => {
      calls.push(`update:${id}`);
      return makeReport();
    },
    linkTools: async (id) => {
      calls.push(`tools:${id}`);
      return makeReport({ form: 'tools' });
    },
    linkRestart: async (id) => {
      calls.push(`restart:${id}`);
    },
  });

  const reply = ops.machineInstall(orch('o-ben', BEN), { machine: 'beast', workId: 'w10760', installTools: true });
  assert.match(reply, /agent tools step over the link too/);
  await flush();
  assert.deepEqual(calls, ['update:beast', 'tools:beast', 'restart:beast']);
  assert.equal(told.length, 2);
  assert.match(told[1]!, /Post-tools daemon restart sent/);
});

test('w10760: formatCellMachineUpdateReport formats deferred and failed outcomes clearly', () => {
  const txt = formatCellMachineUpdateReport('lens-scout', 'w10760', {
    jobId: 'j1',
    machine: 'cassidy-pc',
    tools: true,
    restartAfterTools: true,
    done: true,
    status: 'failed',
    startedAt: new Date().toISOString(),
    update: makeReport({ ok: false, deferred: 'asleep', note: 'on battery' }),
  });
  assert.match(txt, /DEFERRED, not failed/);
  assert.match(txt, /cassidy-pc \(project lens-scout\)/);
});

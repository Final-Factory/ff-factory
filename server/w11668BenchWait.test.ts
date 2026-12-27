// w11668: on 2026-12-27 a computer refused four requests' workers for an exclusive bench ticket ("send again when it ends").
// The messages waited in the send queue, but the ledger cleanup read the queue's own "refused to start it" line as a refused
// tool and raised a question card for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Store } from './store.ts';
import { SessionManager, CAP_REFUSED_HOLD_MS } from './sessions.ts';
import { MachineManager, machineHoldRefusal } from './machines.ts';
import { ROOM_WAIT } from './resumeMove.ts';
import { FakeAgent, PROBES, until } from './machineSandboxesTestKit.ts';
import { Daemon } from '../machine/daemon.ts';
import { ADMISSION_TAG } from '../machine/childAdmission.ts';
import { LedgerSweep } from './ledgerSweep.ts';
import { turnEvidence, turnTroubleOf } from './ledgerRules.ts';
import { workLiveAll } from '../shared/workState.ts';
import type { LaunchSpec } from './launch.ts';
import type { Config } from './config.ts';
import type { MachineSandbox, WorkItem } from '../shared/types.ts';
import { startCheck } from './startChecks.ts';
import { tmpDir } from './testTmp.ts';

const TICKET = 'exclusive bench ticket (w11514 17-minute quiet check, 0055a004)';
const BENCH = `this machine is held by an ${TICKET}; send again when it ends ${ADMISSION_TAG}`;

async function world(t: { after: (fn: () => Promise<void>) => void }) {
  const tmp = tmpDir('ffsb-w11668-');
  const cfg = { dataDir: tmp, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store = new Store(tmp);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  const dir = path.join(tmp, 'agents', 'agent1');
  mm.hooks = {
    specFor: (info) => ({ cwd: dir, settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: dir, protectedPaths: [], gameRepos: [] }, model: info.model }),
    handlersFor: () => ({}),
  };
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => mm.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sb: MachineSandbox = { id: 'agent1', branch: 'sandbox/agent1', base: 'origin/develop', path: dir, purpose: 'unused', status: 'ready', createdAt: '', unity: { state: 'stopped' }, sessionIds: [] };
  const { token } = mm.register({ id: 'biscuit', host: 'biscuit', purpose: 'unused', status: 'ready', repoPath: tmp, home: tmp, portalUrl: url, sandboxes: [sb] });
  const d = new Daemon({ portalUrl: url, id: 'biscuit', token, repoPath: tmp, appDir: tmp, claude: 'definitely-not-a-claude-binary', maxEventsFile: path.join(tmp, 'max-events.jsonl') }, (i, s, o, e) => new FakeAgent(i, s, o, e), PROBES);
  d.start();
  t.after(async () => {
    d.shutdown();
    await until('disconnect', () => !mm.isOnline('biscuit')).catch(() => undefined);
    server.close();
    store.flush();
    await store.saved();
    await startCheck('notes', 'exists', tmp);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  await until('online', () => mm.isOnline('biscuit') && !!store.machines.get('biscuit')?.info);
  const hold: { why?: string } = {};
  const inner = d as unknown as { startRefusal(spec: LaunchSpec, id: string): string | undefined };
  const real = inner.startRefusal.bind(d);
  inner.startRefusal = (spec, id) => hold.why ?? real(spec, id);

  // A worker that reported and stopped.
  const h = mm.createSession('biscuit', { kind: 'worker', sandbox: 'agent1', title: 'w11153', permissionMode: 'default' });
  const id = h.info.id;
  sessions.send(id, 'w11153: the work');
  await until('its turn ended', () => h.info.status === 'idle' && h.live);
  h.stop();
  await until('stopped', () => !h.live);

  const w = { id: 'w11153', title: 'Belts', brief: 'Fix it.', priority: 'normal', status: 'active', requestedBy: { userId: 'ben', displayName: 'Ben' }, requesters: [{ userId: 'ben', displayName: 'Ben' }], sessionIds: [id], notes: [], log: [], prs: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } as unknown as WorkItem;
  store.putWork(w);
  const cards: string[] = [];
  const resumed: string[] = [];
  const step = (over: { startWaits?: (id: string) => boolean } = { startWaits: (sid) => sessions.startWaits(sid) }) => {
    const sweep = new LedgerSweep({
      cfg,
      store,
      orchestrators: { escalateError: (_: string, e: { what: string }) => void cards.push(e.what), ledgerEdit: (_: string, __: string, f: (x: WorkItem) => void) => f(w), replaceStopped: () => assert.fail('placed again') } as never,
      resume: (sid) => void resumed.push(sid),
      now: () => Date.now() + 3_600_000,
      ...over,
    });
    const did = (sweep as unknown as { troubleStep(w: WorkItem, s: unknown[], a: unknown[]): string | false }).troubleStep(w, [h.info], []);
    sweep.close();
    return did;
  };
  return { cfg, tmp, store, sessions, h, id, hold, w, cards, resumed, step };
}

test('w11668: a start refused for a bench ticket waits for it by name, raises no card, and goes when the ticket ends', async (t) => {
  const x = await world(t);
  x.hold.why = BENCH;
  x.sessions.send(x.id, 'the pull request merged: go on', 'system');
  await until('queued again', () => x.sessions.queued().some((q) => q.id === x.id && !!q.refusedAt));
  const q = x.sessions.queued().find((y) => y.id === x.id)!;
  assert.equal(q.on, 'machine');
  assert.equal(q.why, `biscuit is held by an ${TICKET}`);
  assert.doesNotMatch(q.why, ROOM_WAIT, 'it does not move to another computer');

  // As the cleanup found it: the worker's process stopped, the refusal line its last event.
  Object.assign(x.h.info, { status: 'stopped', turnOpenSince: new Date().toISOString() });
  assert.equal(x.sessions.startWaits(x.id), true);
  assert.equal(x.step(), 'held');
  assert.deepEqual(x.cards, []);
  assert.deepEqual(x.resumed, [], 'no second message beside the kept one');
  delete x.h.info.turnOpenSince;
  x.step({});
  assert.deepEqual(x.cards, [], 'the queue line alone is no refused tool either');

  const session = (sid: string) => (sid === x.id ? { ...x.h.info, queuedSend: q.why, queuedOn: 'machine' as const } : undefined);
  const live = workLiveAll([x.w], { session, now: Date.now() }).get('w11153')!;
  assert.equal(live.state, 'blocked');
  assert.deepEqual(live.waitsOn, [TICKET]);

  // The portal starts again meanwhile: the message and its wait are in the queue's file.
  const again = new SessionManager(x.cfg, x.store);
  assert.ok(again.queued().some((y) => y.id === x.id && y.text === q.text && !!y.refusedAt), 'kept over a restart');

  // Still held at the next try: kept. Then the ticket ends.
  x.sessions.drain(Date.now() + CAP_REFUSED_HOLD_MS + 1000);
  await until('refused again', () => x.sessions.queued().some((y) => y.id === x.id && y.refusedAt !== q.refusedAt));
  x.hold.why = undefined;
  x.sessions.drain(Date.now() + 2 * (CAP_REFUSED_HOLD_MS + 1000));
  await until('delivered', () => x.h.live && x.store.readTranscript(x.id).some((e) => e.kind === 'user' && /go on/.test(e.text)));
  assert.equal(x.sessions.queued().length, 0);
  assert.equal(x.sessions.startWaits(x.id), false);
});

test('w11668: a full computer is the same wait; a tool that was really refused still raises a card', async (t) => {
  const x = await world(t);
  x.hold.why = `already 9 agents mid-turn on this machine, every project's together (its total 9) ${ADMISSION_TAG}`;
  x.sessions.send(x.id, 'go on', 'system');
  await until('queued again', () => x.sessions.startWaits(x.id));
  assert.equal(x.sessions.queued()[0]!.on, 'capacity');
  assert.match(x.sessions.queued()[0]!.why, ROOM_WAIT, 'it may still move to a computer with room');
  Object.assign(x.h.info, { status: 'stopped', turnOpenSince: new Date().toISOString() });
  assert.equal(x.step(), 'held');
  assert.deepEqual(x.cards, []);

  x.sessions.dropQueued(x.id, 'test');
  x.store.append(x.id, { kind: 'error', text: 'Permission denied by the guard: a push to master' });
  Object.assign(x.h.info, { status: 'error', statusDetail: 'Permission denied by the guard: a push to master' });
  assert.equal(x.step(), 'acted');
  assert.equal(x.cards.length, 1);
  assert.match(x.cards[0]!, /refused tool: Permission denied by the guard/);
});

test('w11668: a denial beside the queue line still counts', () => {
  const at = '2026-12-27T08:40:00.000Z';
  const line = { seq: 2, ts: at, kind: 'system', text: `Its machine refused to start it for now (biscuit is held by an ${TICKET}): the message waits` };
  const s = { status: 'stopped', lastActivityAt: at, turnOpenSince: at } as never;
  const denied = { seq: 1, ts: at, kind: 'error', text: 'the push was denied by the hook' };
  assert.equal((turnTroubleOf(s, turnEvidence([denied, line] as never)) as { cause: string }).cause, 'refused');
  assert.notEqual((turnTroubleOf(s, turnEvidence([line] as never)) as { cause: string }).cause, 'refused');
});

test('w11668: every hold on the whole computer is named; a count or another refusal is not one', () => {
  const of = (s: string) => machineHoldRefusal('m3', `${s} ${ADMISSION_TAG}`);
  assert.equal(of('this machine is paused: an update; send again when it runs'), 'm3 is paused: an update');
  assert.equal(of('this machine is growing its Dev Drive (98 GB); send again when it finishes'), 'm3 is growing its Dev Drive (98 GB)');
  assert.equal(of('this machine is held for agents: a demo; send again when the hold is lifted'), 'm3 is held for agents: a demo');
  assert.equal(of('this machine starts no agent now: low disk; send again when that is over'), 'm3 starts no agent now: low disk');
  assert.match(of("this machine's memory pressure is high: it starts no more of project x's agents until that eases (w11648)")!, /^m3's memory pressure is high/);
  assert.equal(of('already 4 agents mid-turn for project x on this machine (its cap 4)'), undefined);
  assert.equal(machineHoldRefusal('m3', 'Permission denied: this machine is paused: x'), undefined);
});

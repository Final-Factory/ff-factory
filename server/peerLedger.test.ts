import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ConditionalDecision, WorkBlocker, WorkItem } from '../shared/types.ts';
import { conditionalVerdict } from '../shared/conditional.ts';
import { blockerProblem, blockerVerdict, type BlockerFacts } from '../shared/blockers.ts';
import type { Auth } from './auth.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { cellInternal, type CellInternalDeps } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import { heavyEndOf } from './heavyWork.ts';
import type { Projects } from './projects.ts';
import { FRESH_MS, PeerLedger, findWork, missingWork, unreadWork, type OwnLedger } from './peerLedger.ts';
import type { Store } from './store.ts';
import { handedUpLine } from './workRead.ts';
import { agentsRoom, putRequests, setup } from './orchestratorsTestKit.ts';

/**
 * w11534: the portal's requests and Final Factory's are two ledgers since H4. On 2026-12-25 at 22:46:24Z, after its restart,
 * the hub stalled w11514, w7103 and w8990 as "wNNN is not in the ledger": each waits on a request of the other ledger, which
 * nothing had asked. A wait now stalls so only once that ledger was read and has no such request.
 */

const T0 = Date.parse('2026-12-25T22:46:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const item = (id: string, o: Partial<WorkItem> = {}) => ({ id, title: `Request ${id}`, status: 'active', sessionIds: [], log: [], ...o }) as unknown as WorkItem;
const own = (items: WorkItem[], o: Partial<OwnLedger> = {}): OwnLedger => ({ work: new Map(items.map((w) => [w.id, w])), delivered: () => false, reported: () => false, ...o });
const on = (ref: string, o: Partial<WorkBlocker> = {}): WorkBlocker => ({ kind: 'request', ref, what: `${ref} finishing`, at: iso(T0), by: 'worker aaaa1111', ...o });

/** The two halves of the ledger, and one exchange as the hub makes it (or its failure). */
function halves() {
  const clock = { now: T0 };
  const hub = new PeerLedger('the Final Factory ledger', () => clock.now);
  const cell = new PeerLedger("the portal's ledger", () => clock.now);
  const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const exchange = (hubOwn: OwnLedger, cellOwn: OwnLedger) => {
    assert.equal(cell.take(wire(hub.message(hubOwn))), undefined);
    assert.equal(hub.take(wire(cell.message(cellOwn))), undefined);
  };
  return { clock, hub, cell, exchange };
}

test('w11534: a lookup has three outcomes: found, answered "no such request", and not read', () => {
  const { clock, hub, exchange } = halves();
  const s = { work: new Map([['w1', item('w1')]]), peer: hub };
  assert.match(unreadWork(s, 'w2')!, /the Final Factory ledger could not be read \(it has not answered since this portal started\)/);
  assert.equal(unreadWork(s, 'w1'), undefined, 'its own request needs no other ledger');
  assert.match(unreadWork(s, 'w3')!, /could not be read/);
  exchange(own([item('w1')]), own([item('w2', { status: 'done', outcome: 'Shipped' })]));
  assert.deepEqual([findWork(s, 'W2')?.status, findWork(s, 'w2')?.outcome, unreadWork(s, 'w2')], ['done', 'Shipped', undefined]);
  assert.deepEqual([findWork(s, 'w3'), unreadWork(s, 'w3')], [undefined, undefined], 'it answered: none');
  assert.match(unreadWork(s, 'w4')!, /has not answered about w4 yet/);
  assert.match(missingWork(s, 'w2', 'none'), /^w2 is a request of the Final Factory ledger, not of this one \(done there\)/);
  assert.match(missingWork(s, 'w4', 'none'), /could not be read .*ask again/);
  assert.equal(missingWork(s, 'w3', 'no such'), 'no such');
  // Down: its last answers hold for FRESH_MS, then are not read, the "none" among them.
  hub.failed('it is unreachable');
  clock.now += FRESH_MS;
  assert.equal(findWork(s, 'w2')?.status, 'done');
  clock.now += 1;
  assert.equal(findWork(s, 'w2'), undefined);
  for (const id of ['w2', 'w3']) assert.match(unreadWork(s, id)!, /could not be read \(it is unreachable\)/);
});

test('w11534: an empty ledger, a bad answer and an answer nobody asked for never say a request does not exist', () => {
  const { hub, exchange } = halves();
  assert.ok(hub.unread('w3'));
  exchange(own([]), own([]));
  assert.ok(hub.unread('w3'), 'an empty ledger is one that is not loaded');
  assert.match(hub.take('<html>') ?? '', /not a ledger message/);
  assert.equal(hub.take({ want: [], answers: [{ id: 'w3', status: 'nonsense' }, { id: 'w9', none: true }] }), undefined);
  assert.ok(hub.unread('w3'));
  assert.ok(hub.unread('w9'));
});

test('w11534: a wait on a delivery or a report in the other ledger is answered there, in both directions', () => {
  const { clock, hub, cell, exchange } = halves();
  const facts = (p: PeerLedger): BlockerFacts => ({ now: clock.now, work: (id) => p.get(id), unread: (id) => p.unread(id), deliveredSince: (w, since, waiter) => p.delivered(w, since, waiter), reportedSince: (w, since) => p.reported(w, since) });
  const asked: string[] = [];
  const theirs = (id: string, yes: { v: boolean }) => own([item(id)], { delivered: (w, since, waiter) => (asked.push(`${w.id} ${since} ${waiter}`), yes.v), reported: () => yes.v });
  const yes = { v: false };
  const step = () => {
    clock.now += 11_000;
    exchange(theirs('w1', yes), theirs('w2', yes));
  };
  const verdicts = () => [blockerVerdict(on('w2', { on: 'report' }), facts(hub), 'w1').state, blockerVerdict(on('w1', { on: 'report' }), facts(cell), 'w2').state];
  assert.deepEqual(verdicts(), ['open', 'open'], 'not read');
  for (let i = 0; i < 5; i++) (step(), verdicts());
  assert.deepEqual(verdicts(), ['open', 'open'], 'read: not delivered');
  assert.ok(asked.includes(`w2 ${T0} w1`) && asked.includes(`w1 ${T0} w2`), asked.join(' | '));
  yes.v = true;
  for (let i = 0; i < 3; i++) (step(), verdicts());
  assert.deepEqual(verdicts(), ['clear', 'clear']);
});

test('w11534: a message stays under the hub\'s 64 KB, and what did not fit is asked and answered later', () => {
  const { clock, hub, exchange } = halves();
  const many = Array.from({ length: 300 }, (_, i) => item(`w${i + 1}`, { status: 'done', outcome: 'é'.repeat(700), title: 'é'.repeat(200) }));
  for (const w of many) hub.get(w.id);
  assert.ok(Buffer.byteLength(JSON.stringify(hub.message(own([item('w999')])))) < 64 * 1024);
  for (let i = 0; i < 40; i++) {
    exchange(own([item('w999')]), own(many));
    clock.now += 1000;
  }
  assert.deepEqual(many.filter((w) => !hub.get(w.id)).map((w) => w.id), []);
});

test('w11534: verdicts, a block, a decision that waits for a request and a heavy-work setting hold while the ledger is not read', () => {
  const { hub, exchange } = halves();
  const f = { now: T0, work: (id: string) => hub.get(id), unread: (id: string) => hub.unread(id) };
  const d = { id: 'd1', when: { kind: 'request_done', ref: 'w2' }, action: 'done', expires: iso(T0 - 1) } as unknown as ConditionalDecision;
  const heavy = () => heavyEndOf({ at: iso(T0 - 1000), untilRequest: 'w2' }, f.work, T0, f.unread);
  const v = blockerVerdict(on('w2'), f);
  assert.deepEqual([v.state, v.state === 'open' && v.unread], ['open', true]);
  assert.equal(blockerProblem({ kind: 'request', ref: 'w2', what: 'x' } as never, 'w1', f as never), undefined, 'the wait is taken');
  assert.equal(conditionalVerdict(d, f as never).state, 'wait', 'not even at its expiry');
  assert.equal(heavy(), undefined);
  exchange(own([item('w1')]), own([item('w7')]));
  assert.deepEqual(blockerVerdict(on('w2'), f), { state: 'stuck', why: 'w2 is not in the ledger (both ledgers were read)' });
  assert.match(blockerProblem({ kind: 'request', ref: 'w2', what: 'x' } as never, 'w1', f as never) ?? '', /no request "w2"/);
  assert.equal(conditionalVerdict(d, f as never).state, 'drop');
  assert.match(heavy() ?? '', /not in the ledger/);
});

test('w11534: a merged request whose target is not read yet is not read', () => {
  const { clock, hub, exchange } = halves();
  const theirs = own([item('w2', { status: 'merged', mergedInto: 'w5' }), item('w5')]);
  const f = { now: T0, work: (id: string) => hub.get(id), unread: (id: string) => hub.unread(id) };
  blockerVerdict(on('w2'), f);
  exchange(own([item('w1')]), theirs);
  const v = blockerVerdict(on('w2'), f);
  assert.deepEqual([v.state, v.state === 'open' && v.unread], ['open', true]);
  assert.equal(heavyEndOf({ at: iso(T0), untilRequest: 'w2' }, f.work, T0, f.unread), undefined);
  clock.now += 1000;
  exchange(own([item('w1')]), theirs);
  assert.deepEqual(blockerVerdict(on('w2'), f), { state: 'open', why: 'w2 (merged into w5) is active' });
});

test('w11534: a follow-up filed in a ledger that is not read says so to a worker', () => {
  const { hub } = halves();
  const s = { work: new Map<string, WorkItem>(), peer: hub };
  const w = item('w1', { handedUp: { at: iso(T0), items: [], filed: ['w2'] } as never });
  assert.match(handedUpLine(w, (id) => s.work.get(id), (id, none) => missingWork(s, id, none))!, /w2 is not in this ledger, and the Final Factory ledger could not be read/);
});

/** A real portal ledger with the watch, whose other half is `theirs` once `exchange` runs. */
function portal(t: Parameters<typeof setup>[0]) {
  const env = setup(t);
  agentsRoom(env.agents, []);
  const clock = { now: Date.now() };
  const peer = new PeerLedger('the Final Factory ledger', () => clock.now);
  env.store.peer = peer;
  const watch = new BlockerWatch({ store: env.store, orchestrators: env.o });
  const cell = new PeerLedger("the portal's ledger", () => clock.now);
  const exchange = (theirs: WorkItem[]) => {
    clock.now += 11_000;
    assert.equal(cell.take(peer.message(watch.ownLedger())), undefined);
    assert.equal(peer.take(cell.message(own(theirs))), undefined);
  };
  return { ...env, watch, clock, peer, exchange };
}
const waits = (ref: string): Partial<WorkItem> => ({ status: 'blocked', blocked: on(ref) });

test('w11534: a restart with the cell not linked yet keeps every wait, and list_work says the ledger could not be read', async (t) => {
  const { store, agents, watch, exchange, call, dispatcher } = portal(t);
  putRequests(store, [{ id: 'w11514', ...waits('w11532') }, { id: 'w8990', ...waits('w8946') }]);
  await watch.tick();
  await watch.tick();
  for (const id of ['w11514', 'w8990']) assert.equal(store.work.get(id)!.status, 'blocked', id);
  const live = agents.workLive().get('w11514')!;
  assert.match(live.why, /the Final Factory ledger could not be read/);
  assert.match(JSON.stringify(await call(dispatcher().info, 'list_work', { id: 'w11514' })), /Final Factory ledger could not be read/);
  await assert.rejects(async () => {
    const r = await call(dispatcher().info, 'list_work', { id: 'w8946' });
    throw new Error(JSON.stringify(r));
  }, /w8946 is not in this ledger, and the Final Factory ledger could not be read/);
  // It links: one is still open there, the other closed.
  exchange([item('w11532'), item('w8946', { status: 'done', outcome: 'Live' })]);
  await watch.tick();
  assert.equal(store.work.get('w11514')!.status, 'blocked');
  assert.doesNotMatch(agents.workLive().get('w11514')!.why, /could not be read/);
  assert.notEqual(store.work.get('w8990')!.status, 'blocked', 'its wait is over');
  assert.notEqual(store.work.get('w8990')!.status, 'stalled');
});

test('w11534: a cell down for a while stalls nothing, and a request that truly does not exist still stalls', async (t) => {
  const { store, watch, clock, peer, exchange } = portal(t);
  putRequests(store, [{ id: 'w1', ...waits('w50') }, { id: 'w2', ...waits('w51') }]);
  await watch.tick();
  exchange([item('w50'), item('w51')]);
  await watch.tick();
  peer.failed('it is unreachable');
  for (const min of [1, 5, 60]) {
    clock.now += min * 60_000;
    await watch.tick();
    assert.deepEqual(['w1', 'w2'].map((id) => store.work.get(id)!.status), ['blocked', 'blocked'], `${min} min`);
  }
  // Back, and it has no w51 at all.
  exchange([item('w50')]);
  await watch.tick();
  assert.equal(store.work.get('w1')!.status, 'blocked');
  assert.equal(store.work.get('w2')!.status, 'stalled');
  assert.match(store.work.get('w2')!.stalled!.reason, /w51 is not in the ledger \(both ledgers were read\)$/);
  // Not read again: the true stall stands, it does not flap.
  peer.failed('it is unreachable');
  clock.now += 60 * 60_000;
  await watch.tick();
  assert.equal(store.work.get('w2')!.status, 'stalled');
});

test('w11534: the requests the old lookup stalled wait again at once, before the other ledger answers', async (t) => {
  const { store, watch, exchange } = portal(t);
  const stalled = (ref: string, reason: string): Partial<WorkItem> => ({ status: 'stalled', blocked: on(ref), stalled: { at: iso(T0), kind: 'blocked', reason, gates: [on(ref)] } });
  putRequests(store, [
    { id: 'w7103', ...stalled('w7024', 'blocked on w7024 (w7024 finishing): w7024 is not in the ledger') },
    { id: 'w9', ...stalled('w60', 'blocked on w60 (w60 finishing): w60 is stalled: no activity for 24 hours') },
  ]);
  await watch.tick();
  assert.deepEqual([store.work.get('w7103')!.status, store.work.get('w7103')!.blocked?.ref], ['blocked', 'w7024']);
  assert.equal(store.work.get('w9')!.status, 'stalled', 'a real stall says nothing new while its ledger is not read');
  exchange([item('w7024'), item('w60')]);
  await watch.tick();
  assert.deepEqual([store.work.get('w7103')!.status, store.work.get('w9')!.status], ['blocked', 'blocked']);
});

test('w11534: a ledger with no other half behaves as before', async (t) => {
  const { store, watch } = portal(t);
  store.peer = undefined;
  putRequests(store, [{ id: 'w1', ...waits('w50') }]);
  await watch.tick();
  assert.equal(store.work.get('w1')!.status, 'stalled');
  assert.match(store.work.get('w1')!.stalled!.reason, /w50 is not in the ledger$/);
});

test('w11534: the hub asks the Final Factory cell alone over POST /internal/ledger; a cell down or without the call leaves it not read', { timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-peer-'));
  fs.mkdirSync(path.join(dir, 'cells'));
  const cellPeer = new PeerLedger("the portal's ledger");
  const reached: string[] = [];
  const mode = { old: false };
  const cells: { id: string; protocol: 'http:'; host: string; port: number; remote: boolean }[] = [];
  const servers: http.Server[] = [];
  for (const id of ['final-factory', 'light-tree']) {
    fs.writeFileSync(path.join(dir, 'cells', id), `${'ab'.repeat(32)}\n`);
    const deps = {
      project: id,
      readJson: async (req: http.IncomingMessage) => {
        let b = '';
        for await (const c of req) b += String(c);
        return JSON.parse(b) as unknown;
      },
      send: (res: http.ServerResponse, status: number, body: unknown) => (res.writeHead(status), res.end(JSON.stringify(body))),
      ...(id === 'final-factory' ? { ledger: (b: unknown) => (cellPeer.take(b), { status: 200, body: cellPeer.message(own([item('w8946')])) }) } : {}),
    } as unknown as CellInternalDeps;
    const s = http.createServer((req, res) => {
      reached.push(`${id} ${req.url}`);
      if (mode.old) return void (res.writeHead(404), res.end('{}'));
      void cellInternal(deps, req, res, req.url!);
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    cells.push({ id, protocol: 'http:', host: '127.0.0.1', port: (s.address() as { port: number }).port, remote: false });
  }
  t.after(() => {
    for (const s of servers) (s.closeAllConnections(), s.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const proxy = new CellProxy({ auth: { accounts: () => [], roleIn: () => undefined } as unknown as Auth, projects: { cells: () => cells, list: () => [] } as unknown as Projects, secretsDir: dir, machineLinkMode: () => 'tailnet' as never, publicUrl: () => undefined, send: () => undefined, log: () => undefined });
  const hub = new PeerLedger('the Final Factory ledger');
  const s = { work: new Map(), peer: hub } as unknown as Store;
  const ask = () => proxy.exchangeLedger(hub, () => own([item('w8990')]));
  findWork(s, 'w8946');
  mode.old = true;
  await ask();
  assert.match(unreadWork(s, 'w8946')!, /its release has no such call yet/);
  mode.old = false;
  await ask();
  assert.equal(findWork(s, 'w8946')?.status, 'active');
  assert.ok(reached.every((r) => r === 'final-factory /internal/ledger'), reached.join(' | '));
  servers[0].closeAllConnections();
  await new Promise<void>((r) => servers[0].close(() => r()));
  await ask();
  assert.match(unreadWork(s, 'w1')!, /it is unreachable/);
  assert.equal(findWork(s, 'w8946')?.status, 'active', 'the last answer holds while it is fresh');
});

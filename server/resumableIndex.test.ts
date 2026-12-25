/**
 * w8938: the machines heartbeat reads the ledger once for every computer (server/resumable.ts resumableIndex) instead of
 * four times for each. What a daemon is told decides which temp folders and leftovers its sweeps take (w1097, w1379,
 * w4671), so the new reading must tell every computer exactly what the old one did, to the byte, and must keep nothing
 * from one call to the next.
 *
 * The functions named ref* are the code before w8938 (commit 6d212765), copied as it was: `this.store` became a parameter
 * and the names got a prefix, nothing else. Never tidy them or point them at server/resumable.ts: they are what the
 * daemons were told. Each test compares the bytes of the two over generated ledgers, and a failure names its seed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { ciWaitGates, ownersOf, resumableIndex, resumableSessions, type SessionOwner } from './resumable.ts';
import { gateSetter, gatesOf, isWith } from '../shared/blockers.ts';
import { WORK_OPEN, type Machine, type SessionInfo, type WorkItem, type WorkPriority } from '../shared/types.ts';
import type { Config } from './config.ts';
import { tmpDir } from './testTmp.ts';

// ---------------------------------------------------------------------------------------------------------------------
// The code before w8938, server/resumable.ts
// ---------------------------------------------------------------------------------------------------------------------

function refResumableSessions(sessionIds: Iterable<string>, work: Iterable<WorkItem>, _now = Date.now(), wakes: Iterable<string> = []): string[] {
  const items = [...work].filter((w) => w.status !== 'merged' && (WORK_OPEN.includes(w.status) || w.status === 'stalled'));
  const withThem = new Set<string>(wakes);
  for (const w of items) for (const sid of refWorkersOf(w)) withThem.add(sid);
  return [...sessionIds].filter((sid) => withThem.has(sid)).sort();
}

function refWorkersOf(w: WorkItem): Set<string> {
  return new Set([...w.sessionIds, ...Object.keys(w.movedOff ?? {}), ...refOwnGates(w)]);
}

function refOwnGates(w: WorkItem): string[] {
  if (w.status === 'merged' || !(WORK_OPEN.includes(w.status) || w.status === 'stalled')) return [];
  return gatesOf(w).flatMap((g) => gateSetter(g) ?? []);
}

function refOwnersOf(sessions: Iterable<{ id: string; machineSandbox?: string; status?: SessionInfo['status'] }>, work: Iterable<WorkItem>): Record<string, SessionOwner> {
  const bySession = new Map<string, WorkItem[]>();
  const gated = new Map<WorkItem, Set<string>>();
  for (const w of work) {
    const own = new Set(refOwnGates(w));
    gated.set(w, own);
    for (const sid of refWorkersOf(w)) {
      const list = bySession.get(sid);
      if (list) list.push(w);
      else bySession.set(sid, [w]);
    }
  }
  const out: Record<string, SessionOwner> = {};
  for (const s of sessions) {
    const mine = bySession.get(s.id) ?? [];
    if (!mine.some((w) => w.status !== 'merged' && (WORK_OPEN.includes(w.status) || w.status === 'stalled'))) continue;
    out[s.id] = {
      ...(s.machineSandbox ? { sandbox: s.machineSandbox } : {}),
      requests: mine.map((w) => ({ id: w.id.toLowerCase(), status: w.status, with: isWith(w, s.id) || !!gated.get(w)?.has(s.id), ...(w.priority ? { priority: w.priority } : {}) })).sort((a, b) => a.id.localeCompare(b.id)),
      // Not before w8938: w10898's mark, for a session whose turn is over (its own rules: server/w10898CiWaitRelease.test.ts).
      ...((s.status === 'idle' || s.status === 'stopped') && ciWaitGates(mine, s.id) ? { ciWait: true as const } : {}),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The code before w8938, server/machines.ts (MachineManager's methods: `store` was this.store, `links` this.links)
// ---------------------------------------------------------------------------------------------------------------------

const refResumableKey = (ids: string[], wakes: Record<string, string>, owners: Record<string, SessionOwner> = {}) => `${ids.join(',')}|${Object.entries(wakes).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}@${v}`).join(',')}|${JSON.stringify(owners)}`;

function refResumableOf(store: Store, m: Machine): string[] {
  return refResumableSessions(m.sessionIds.filter((sid) => store.sessions.has(sid)), store.work.values(), Date.now(), Object.keys(refWakesOf(store, m)));
}

function refOwnersOfMachine(store: Store, m: Machine): Record<string, SessionOwner> {
  const sessions = m.sessionIds.flatMap((sid) => {
    const info = store.sessions.get(sid);
    return info ? [{ id: sid, machineSandbox: info.machineSandbox, status: info.status }] : [];
  });
  return refOwnersOf(sessions, store.work.values());
}

function refWakesOf(store: Store, m: Machine): Record<string, string> {
  const out: Record<string, string> = {};
  const mine = new Set(m.sessionIds);
  const later = (sid: string, at: string) => {
    const t = Date.parse(at);
    const had = Date.parse(out[sid] ?? '');
    if (Number.isFinite(t) && !(t <= had)) out[sid] = at;
  };
  for (const sid of m.sessionIds) {
    const at = store.sessions.get(sid)?.wakeAt;
    if (at) out[sid] = at;
  }
  for (const w of store.work.values()) {
    if (!w.heldCheckIns || w.status === 'merged' || !(WORK_OPEN.includes(w.status) || w.status === 'stalled')) continue;
    for (const h of w.heldCheckIns) if (!h.resume && mine.has(h.session) && store.sessions.has(h.session)) later(h.session, h.at);
  }
  return out;
}

type RefLinks = Map<string, { ws: { send(s: string): void } }>;

function refPushResumable(store: Store, links: RefLinks, sentResumable: Map<string, string>) {
  for (const [id, link] of links) {
    const m = store.machines.get(id);
    if (!m) continue;
    const ids = refResumableOf(store, m);
    const wakes = refWakesOf(store, m);
    const owners = refOwnersOfMachine(store, m);
    const key = refResumableKey(ids, wakes, owners);
    if (sentResumable.get(id) === key) continue;
    sentResumable.set(id, key);
    // mayReturn (w11174) is empty here: these worlds hold no standing agent, queued message or open turn (machines.test.ts has them).
    link.ws.send(JSON.stringify({ type: 'resumable', sessionIds: ids, wakes, owners, mayReturn: [] }));
  }
}

/** The three answers of a welcome before w8938 (welcomeOf), and the key it recorded as sent. */
function refWelcome(store: Store, m: Machine) {
  const resumable = refResumableOf(store, m);
  const wakes = refWakesOf(store, m);
  const owners = refOwnersOfMachine(store, m);
  return { resumable, wakes, owners, key: refResumableKey(resumable, wakes, owners) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Generated portals
// ---------------------------------------------------------------------------------------------------------------------

/** A seeded generator (mulberry32): a failing ledger is found again from its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { int, pick: <T>(of: readonly T[]): T => of[int(of.length)]!, chance: (p: number) => next() < p };
}
type Rng = ReturnType<typeof rng>;

// The workers a store can hold ('42' reads as a number: an object lists such a key before the others, whatever the order
// it was written in), and two it dropped long ago.
const KNOWN = ['a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'c1', 'c2', 'c3', 'd1', 'd2', '42', 'e1', 'e2'];
const ANY = [...KNOWN, 'gone1', 'gone2'];
const MACHINES = ['m1', 'm2', 'm3', 'm4', 'm5'];
const STATUSES: readonly WorkItem['status'][] = ['new', 'question', 'queued', 'blocked', 'active', 'stalled', 'merged', 'done', 'rejected', 'cancelled'];
const CLOSED: readonly WorkItem['status'][] = ['merged', 'done', 'rejected', 'cancelled'];
const PRIORITIES: readonly WorkPriority[] = ['low', 'normal', 'high', 'urgent'];
const T0 = '2026-12-01T00:00:00.000Z';
// A check-in's `at` is compared as a date (later()): the same moment written two ways (the one read first stays, so the
// order the check-ins are read in shows in the bytes), an earlier one, a later one, one that is no date and none at all.
const TIMES = ['2026-12-01T10:00:00.000Z', '2026-12-02T08:30:00.000Z', '2026-12-02T08:30:00Z', '2026-12-02T01:30:00.000-07:00', '2026-12-03T23:59:59.000Z', '2026-11-20T00:00:00.000Z', 'soon', ''];

const upTo = <T>(r: Rng, n: number, of: () => T): T[] => Array.from({ length: r.int(n + 1) }, of);

/** A gate, set by a worker of the request, by a worker that is not on it, by a person, or with a `by` that names no worker. */
const gate = (r: Rng, on: readonly string[]) =>
  ({ kind: 'ci', ref: 'o/r#1', what: 'CI on #1', at: r.pick(TIMES), by: r.pick([`worker ${r.pick(ANY)}`, `worker ${r.pick(on.length ? on : ANY)}`, `worker ${r.pick(on.length ? on : ANY)}`, 'someone', 'orchestrator', `worker ${r.pick(ANY)} again`]) }) as unknown as NonNullable<WorkItem['blocked']>;

/**
 * A request in any state, with no worker, one (the usual), or several (one of them twice now and then), workers moved off
 * it (an empty record too), gates beside a state that is not blocked and second gates without a first, held check-ins
 * (a gate's resume among them), and a priority or none.
 */
function request(r: Rng, id: string): WorkItem {
  const status = r.pick(STATUSES);
  const sessionIds = Array.from({ length: r.pick([0, 1, 1, 1, 1, 2, 2, 3, 4]) }, () => r.pick(ANY));
  const blocked = r.chance(status === 'blocked' ? 0.9 : 0.15);
  return {
    id,
    title: id,
    brief: '',
    status,
    createdAt: T0,
    updatedAt: T0,
    keys: [],
    requesters: [],
    prs: [],
    log: [],
    sessionIds,
    links: Object.fromEntries(sessionIds.filter(() => r.chance(0.7)).map((sid) => [sid, { at: r.pick(TIMES), how: 'sent' }])),
    ...(r.chance(0.3) ? { movedOff: Object.fromEntries(upTo(r, 2, () => [r.pick(ANY), r.pick(TIMES)])) } : {}),
    ...(blocked ? { blocked: gate(r, sessionIds) } : {}),
    ...(r.chance(blocked ? 0.4 : 0.1) ? { alsoBlocked: upTo(r, 2, () => gate(r, sessionIds)) } : {}),
    ...(r.chance(0.3) ? { heldCheckIns: upTo(r, 3, () => ({ session: r.pick(ANY), at: r.pick(TIMES), note: 'a run', ...(r.chance(0.25) ? { resume: true } : {}) })) } : {}),
    ...(r.chance(0.5) ? { priority: r.pick(PRIORITIES) } : {}),
  } as unknown as WorkItem;
}

const session = (r: Rng, id: string) =>
  ({ id, kind: 'worker', title: id, status: 'stopped', createdAt: T0, lastActivityAt: T0, ...(r.chance(0.7) ? { machineSandbox: r.pick(['slot1', 'slot2', '']) } : {}), ...(r.chance(0.35) ? { wakeAt: r.pick(TIMES) } : {}) }) as unknown as SessionInfo;

const machine = (id: string, sessionIds: string[]) =>
  ({ id, host: id, purpose: 'work', status: 'ready', online: true, repoPath: '/r', home: '/h', portalUrl: 'http://x', sandboxRoot: '/sb', maxSandboxes: 8, sessionIds, createdAt: T0, sandboxes: [] }) as unknown as Machine;

interface World {
  work: Map<string, WorkItem>;
  sessions: Map<string, SessionInfo>;
  machines: Map<string, Machine>;
}

/**
 * A portal: a ledger of 0 to 45 requests, most of the known workers as sessions, and five machines. m1 to m3 and m5 list
 * any workers (some the store dropped, some twice, some that another machine lists too); m4 has no session at all.
 */
function world(r: Rng): World {
  const work = new Map<string, WorkItem>();
  const count = r.pick([0, 1, 6, 20, 45]);
  for (let i = 0; i < count; i++) {
    // Now and then an id in capitals beside the same one in small letters: a daemon is told both in small letters, they
    // sort as equals, and their order in the ledger decides.
    const id = r.chance(0.08) ? `W${r.int(count)}` : `w${i}`;
    work.set(id, request(r, id));
  }
  const sessions = new Map<string, SessionInfo>();
  for (const id of KNOWN) if (r.chance(0.9)) sessions.set(id, session(r, id));
  const machines = new Map<string, Machine>();
  for (const id of MACHINES) machines.set(id, machine(id, id === 'm4' ? [] : Array.from({ length: r.int(9) }, () => r.pick(ANY))));
  return { work, sessions, machines };
}

const waits = (w: WorkItem) => !CLOSED.includes(w.status);

test('w8938: over generated ledgers, resumableSessions and ownersOf answer byte for byte what they did before the one read', () => {
  const seen = { owners: 0, closedListed: 0, sameId: 0, viaMove: 0, viaGate: 0, viaWake: 0, named: 0 };
  for (let seed = 1; seed <= 400; seed++) {
    const r = rng(seed);
    const w = world(r);
    const work = [...w.work.values()];
    for (const m of w.machines.values()) {
      // As the machines code asks (its sessions the store still has), then with ids the store dropped, then every id.
      for (const ids of [m.sessionIds.filter((sid) => w.sessions.has(sid)), m.sessionIds, ANY]) {
        const wakes = ids.filter(() => r.chance(0.2));
        const what = `seed ${seed}, ${m.id}, sessions ${ids.join(' ')}`;
        const resumable = refResumableSessions(ids, work, 0, wakes);
        assert.equal(JSON.stringify(resumableSessions(ids, work, 0, wakes)), JSON.stringify(resumable), `${what}: resumable`);
        assert.equal(JSON.stringify(resumableSessions(ids, w.work.values(), 0, wakes)), JSON.stringify(resumable), `${what}: resumable, the ledger read from its iterator`);
        const sessions = ids.map((id) => ({ id, machineSandbox: w.sessions.get(id)?.machineSandbox }));
        const owners = refOwnersOf(sessions, work);
        assert.equal(JSON.stringify(ownersOf(sessions, work)), JSON.stringify(owners), `${what}: owners`);
        assert.equal(JSON.stringify(ownersOf(sessions, w.work.values())), JSON.stringify(owners), `${what}: owners, the ledger read from its iterator`);
        const plain = new Set(refResumableSessions(ids, work));
        seen.viaWake += resumable.filter((sid) => !plain.has(sid)).length;
        seen.named += resumable.length;
        for (const o of Object.values(owners)) {
          seen.owners++;
          seen.closedListed += o.requests.filter((q) => CLOSED.includes(q.status as WorkItem['status'])).length;
          // Two requests told under one id (W7 and w7): only their order in the ledger tells which comes first.
          seen.sameId += o.requests.length - new Set(o.requests.map((q) => q.id)).size;
        }
      }
    }
    // The index itself: only a session a request still waits for has a list, and it is every request that names the
    // session, closed ones among them, in the ledger's order.
    const index = resumableIndex(work);
    assert.deepEqual([...index.waited].sort(), [...new Set(work.filter(waits).flatMap((q) => [...refWorkersOf(q)]))].sort(), `seed ${seed}: who is waited for`);
    assert.deepEqual([...index.bySession.keys()].sort(), [...index.waited].sort(), `seed ${seed}: the sessions with a list`);
    for (const [sid, list] of index.bySession) assert.deepEqual(list.map((q) => q.id), work.filter((q) => refWorkersOf(q).has(sid)).map((q) => q.id), `seed ${seed}: the requests of ${sid}`);
    for (const q of work.filter(waits)) {
      seen.viaMove += Object.keys(q.movedOff ?? {}).filter((sid) => !q.sessionIds.includes(sid)).length;
      seen.viaGate += refOwnGates(q).filter((sid) => !q.sessionIds.includes(sid)).length;
    }
  }
  // The generator still makes the cases this test is for: were one of these 0, the comparison above would prove less.
  for (const [what, n] of Object.entries(seen)) assert.ok(n > 100, `the ledgers had ${n} of ${what}: ${JSON.stringify(seen)}`);
});

// ---------------------------------------------------------------------------------------------------------------------
// The MachineManager itself
// ---------------------------------------------------------------------------------------------------------------------

type Inside = {
  links: Map<string, unknown>;
  sentResumable: Map<string, string>;
  pushResumable(): void;
  welcomeOf(m: Machine, sessions: { id: string; lastSeq: number }[]): { resumable: string[]; wakes: Record<string, string>; owners: Record<string, SessionOwner> };
};

/** A portal's store and machines, with links that record what each computer is sent instead of a socket, and the reference's beside them. */
function portal() {
  const tmp = tmpDir('ffsb-resumable-');
  const cfg = { dataDir: tmp, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store = new Store(tmp);
  const inside = new MachineManager(cfg, store, new SessionManager(cfg, store)) as unknown as Inside;
  const got: [string, string][] = [];
  const want: [string, string][] = [];
  const refLinks: RefLinks = new Map();
  const refSent = new Map<string, string>();
  const p = {
    store,
    inside,
    parked: new Map<string, Machine>(),
    linked: (id: string) => refLinks.has(id),
    connect(id: string) {
      inside.links.set(id, { ws: { send: (s: string) => got.push([id, s]), ping() {}, terminate() {}, close() {} }, lastPong: Date.now(), since: Date.now() });
      refLinks.set(id, { ws: { send: (s) => want.push([id, s]) } });
    },
    disconnect(id: string) {
      inside.links.delete(id);
      refLinks.delete(id);
    },
    /** A new portal's state: `w`, nobody connected and nothing sent yet. */
    fill(w: World) {
      for (const map of [store.work, store.sessions, store.machines, inside.links, inside.sentResumable, refLinks, refSent, p.parked]) map.clear();
      for (const [k, v] of w.work) store.work.set(k, v);
      for (const [k, v] of w.sessions) store.sessions.set(k, v);
      for (const [k, v] of w.machines) store.machines.set(k, v);
    },
    /** One heartbeat's pushResumable, old and new, on the same state: the same computers are sent the same bytes in the same order. Answers how many. */
    beat(what: string): number {
      got.length = 0;
      want.length = 0;
      refPushResumable(store, refLinks, refSent);
      inside.pushResumable();
      assert.deepEqual(got, want, `${what}: what the computers are sent`);
      assert.deepEqual([...inside.sentResumable], [...refSent], `${what}: what each computer was last told`);
      return want.length;
    },
    /** A daemon's welcome, old and new: the same three answers, and the same record of what it was told. */
    welcome(m: Machine, what: string) {
      const ref = refWelcome(store, m);
      refSent.set(m.id, ref.key);
      const now = inside.welcomeOf(m, []);
      assert.equal(JSON.stringify([now.resumable, now.wakes, now.owners]), JSON.stringify([ref.resumable, ref.wakes, ref.owners]), `${what}: the welcome of ${m.id}`);
      assert.deepEqual([...inside.sentResumable], [...refSent], `${what}: what each computer was last told after the welcome of ${m.id}`);
    },
  };
  return p;
}
type Portal = ReturnType<typeof portal>;

const one = <T>(r: Rng, of: Iterable<T>): T | undefined => {
  const all = [...of];
  return all.length ? r.pick(all) : undefined;
};

/**
 * Every kind of change the answers depend on, each made in place, as the portal's own code changes a request before it
 * saves it: nothing here calls putWork, so Store.workRev never moves, and an answer kept from the last beat would show.
 */
const CHANGES: Record<string, (r: Rng, p: Portal) => void> = {
  'a request changes state': (r, { store }) => {
    const w = one(r, store.work.values());
    if (w) w.status = r.pick(STATUSES);
  },
  'a request closes': (r, { store }) => {
    const w = one(r, store.work.values());
    if (w) w.status = r.pick(CLOSED);
  },
  'a request reopens': (r, { store }) => {
    const w = one(r, [...store.work.values()].filter((q) => !waits(q)));
    if (w) w.status = r.pick(['active', 'queued', 'stalled'] as const);
  },
  'a worker is linked': (r, { store }) => {
    const w = one(r, store.work.values());
    if (!w) return;
    const sid = r.pick(ANY);
    if (!w.sessionIds.includes(sid) || r.chance(0.1)) w.sessionIds.push(sid);
    (w.links ??= {})[sid] = { at: r.pick(TIMES), how: 'linked' };
  },
  'a worker is moved off': (r, { store }) => {
    const w = one(r, store.work.values());
    if (!w?.sessionIds.length) return;
    const [sid] = w.sessionIds.splice(r.int(w.sessionIds.length), 1);
    (w.movedOff ??= {})[sid!] = r.pick(TIMES);
  },
  'a move is forgotten': (r, { store }) => {
    const w = one(r, store.work.values());
    if (w) delete w.movedOff;
  },
  'a gate is set': (r, { store }) => {
    const w = one(r, store.work.values());
    if (!w) return;
    w.blocked = gate(r, w.sessionIds);
    if (r.chance(0.8)) w.status = 'blocked';
  },
  'a second gate is set': (r, { store }) => {
    const w = one(r, store.work.values());
    if (w) (w.alsoBlocked ??= []).push(gate(r, w.sessionIds));
  },
  'a gate clears': (r, { store }) => {
    const w = one(r, store.work.values());
    if (!w) return;
    delete w.blocked;
    if (r.chance(0.5)) delete w.alsoBlocked;
    if (w.status === 'blocked') w.status = 'active';
  },
  'a block holds a check-in': (r, { store }) => {
    const w = one(r, store.work.values());
    if (w) (w.heldCheckIns ??= []).push({ session: r.pick(ANY), at: r.pick(TIMES), note: 'a run' });
  },
  'a held check-in is given back': (r, { store }) => {
    const w = one(r, [...store.work.values()].filter((q) => q.heldCheckIns?.length));
    if (!w) return;
    if (r.chance(0.5)) w.heldCheckIns![0]!.resume = true;
    else w.heldCheckIns!.shift();
  },
  'a priority changes': (r, { store }) => {
    const w = one(r, store.work.values());
    if (w) w.priority = r.pick(PRIORITIES);
  },
  'a request is filed': (r, { store }) => {
    const id = `w${100 + r.int(40)}`;
    store.work.set(id, request(r, id));
  },
  'a request is dropped': (r, { store }) => {
    const w = one(r, store.work.values());
    if (w) store.work.delete(w.id);
  },
  'a request goes to the end of the ledger': (r, { store }) => {
    const w = one(r, store.work.values());
    if (!w) return;
    store.work.delete(w.id);
    store.work.set(w.id, w);
  },
  'a check-in is set or cancelled': (r, { store }) => {
    const s = one(r, store.sessions.values());
    if (!s) return;
    if (r.chance(0.6)) s.wakeAt = r.pick(TIMES);
    else delete s.wakeAt;
  },
  'a worker changes sandbox': (r, { store }) => {
    const s = one(r, store.sessions.values());
    if (s) s.machineSandbox = r.pick(['slot1', 'slot2', 'slot3', '']);
  },
  'a session is dropped': (r, { store }) => {
    const s = one(r, store.sessions.values());
    if (s) store.sessions.delete(s.id);
  },
  'a session is made': (r, { store }) => {
    const id = r.pick(KNOWN);
    store.sessions.set(id, session(r, id));
  },
  'a machine gets a session': (r, { store }) => {
    const m = one(r, store.machines.values());
    if (m) m.sessionIds.push(r.pick(ANY));
  },
  'a machine loses a session': (r, { store }) => {
    const m = one(r, store.machines.values());
    if (m?.sessionIds.length) m.sessionIds.splice(r.int(m.sessionIds.length), 1);
  },
  "a machine's sessions change order": (r, { store }) => {
    const m = one(r, store.machines.values());
    if (m) m.sessionIds.reverse();
  },
  'a machine record is written anew': (r, { store }) => {
    const m = one(r, store.machines.values());
    if (m) store.machines.set(m.id, { ...m, sessionIds: [...m.sessionIds] });
  },
  'a machine record goes or comes back': (r, p) => {
    const id = r.pick(MACHINES);
    const m = p.store.machines.get(id);
    if (m) {
      p.parked.set(id, m);
      p.store.machines.delete(id);
    } else if (p.parked.has(id)) p.store.machines.set(id, p.parked.get(id)!);
  },
  'a computer connects or drops': (r, p) => {
    const id = r.pick([...MACHINES, 'ghost']);
    if (p.linked(id)) p.disconnect(id);
    else p.connect(id);
  },
};
const CHANGE_NAMES = Object.keys(CHANGES);

test('w8938: each computer is told what it was told before, at every beat and welcome, whatever changed in place since the last', () => {
  const p = portal();
  const seen = { sent: 0, quiet: 0, welcomes: 0 };
  const hit = new Set<string>();
  for (let seed = 1; seed <= 80; seed++) {
    const r = rng(seed * 7919);
    p.fill(world(r));
    // m1 to m4 are connected; m5 has a record and no link; 'ghost' is a link whose machine record is gone.
    for (const id of ['m1', 'm2', 'm3', 'm4', 'ghost']) p.connect(id);
    seen.sent += p.beat(`seed ${seed}, the first beat`);
    assert.equal(p.beat(`seed ${seed}, a second beat with nothing changed`), 0, `seed ${seed}: a beat with nothing changed sends nothing`);
    for (let step = 0; step < 30; step++) {
      const names = Array.from({ length: 1 + r.int(3) }, () => r.pick(CHANGE_NAMES));
      for (const name of names) CHANGES[name]!(r, p);
      const what = `seed ${seed}, step ${step} (${names.join(', ')})`;
      if (r.chance(0.25)) {
        const m = one(r, p.store.machines.values());
        if (m) {
          p.welcome(m, what);
          seen.welcomes++;
        }
      }
      const sent = p.beat(what);
      if (sent) for (const name of names) hit.add(name);
      seen.sent += sent;
      if (!sent) seen.quiet++;
      assert.equal(p.beat(`${what}, again with nothing changed`), 0, `${what}: a beat with nothing changed sends nothing`);
    }
  }
  // Each kind of change reached a computer at least once (alone or with another), and many beats had nothing to say.
  assert.deepEqual(CHANGE_NAMES.filter((name) => !hit.has(name)), [], 'the kinds of change after which no computer was told anything');
  for (const [what, n] of Object.entries(seen)) assert.ok(n > 200, `the walk had ${n} of ${what}: ${JSON.stringify(seen)}`);
});

test('w8938: a beat reads the ledger once however many computers are connected, again at the next beat, and not at all with none', () => {
  const p = portal();
  p.fill(world(rng(20261209)));
  let reads = 0;
  const values = p.store.work.values;
  p.store.work.values = function (this: Map<string, WorkItem>) {
    reads++;
    return values.call(this);
  } as typeof values;
  const beat = () => {
    reads = 0;
    p.inside.pushResumable();
    return reads;
  };
  assert.equal(beat(), 0, 'nobody is connected');
  p.connect('ghost');
  assert.equal(beat(), 0, 'the only link is of a machine with no record');
  for (const id of ['m1', 'm2', 'm3', 'm4']) p.connect(id);
  assert.equal(beat(), 1, 'four computers, one read');
  assert.equal(beat(), 1, 'the next beat reads again: nothing is kept between two');
  reads = 0;
  p.inside.welcomeOf(p.store.machines.get('m1')!, []);
  assert.equal(reads, 1, "a welcome's three answers come from one read");
});

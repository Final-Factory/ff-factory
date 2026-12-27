// w11141: the waiting counts (the tab bar, a cell's badge) read a request's workers and their other requests from an index,
// with the answers a scan of the whole ledger and of every session gave. Counted, never timed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionInfo, WorkItem } from '../shared/types.ts';
import { holdsWorker, onYou } from '../shared/waiting.ts';
import { roomShares, workLive, workLiveAll, type WorkLiveFacts } from '../shared/workState.ts';

const BEN = { userId: 'ben', displayName: 'Ben' };
const LOTH = { userId: 'lothsahn', displayName: 'Lothsahn' };
const NOW = Date.parse('2026-12-24T18:00:00Z');
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const item = (id: string, o: Partial<WorkItem> = {}): WorkItem => ({
  id, title: `Request ${id}`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true,
  status: 'active', createdAt: ago(48), updatedAt: ago(1), sessionIds: [], overlaps: [], asks: 0, log: [], ...o,
});
const session = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => ({
  id, kind: 'worker', title: id, status: 'idle', permissionMode: 'default', createdAt: ago(48), lastActivityAt: ago(2), turns: 3, costUsd: 1, pendingPermissions: [], ...o,
});

/** The same small numbers every run. */
function random(seed: number) {
  let x = seed;
  return (n: number) => ((x = (x * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
}

/** A ledger where workers share requests, wait on each other's, on people and on one pull request's CI. */
function ledger(seed: number, n: number) {
  const r = random(seed);
  const w = (i: number) => `w${i}`;
  const items = Array.from({ length: n }, (_, i) => {
    const sids = [...new Set(Array.from({ length: r(4) }, () => `s${r(Math.ceil(n / 3))}`))];
    const status = (['active', 'active', 'active', 'blocked', 'blocked', 'done', 'merged', 'queued'] as const)[r(8)];
    const pr = r(6);
    const gate = r(2)
      ? { kind: 'request', ref: w(r(n)), what: 'a request', at: ago(r(9)), by: sids[0] ?? 'dispatcher' }
      : { kind: 'ci', ref: `o/r#${pr}`, what: 'its CI', at: ago(r(9)), by: sids[0] ?? 'dispatcher' };
    return item(w(i), {
      sessionIds: sids, status,
      ...(status === 'blocked' ? { blocked: gate as never } : {}),
      ...(status === 'merged' ? { mergedInto: w(r(n)) } : {}),
      ...(r(2) ? { prs: [{ repo: 'o/r', number: pr, state: 'open' }] as never } : {}),
      ...(r(9) === 0 ? { stalled: { kind: 'idle', reason: 'its worker stopped', at: ago(1) } as never } : {}),
    });
  });
  const sessions = Array.from({ length: Math.ceil(n / 3) }, (_, i) => {
    const on = w(r(n));
    const says = [`${on}: still open: waiting on Ben to pick one`, `${on}: still open: blocked on ${w(r(n))}`, 'All good.', undefined][r(4)];
    return session(`s${i}`, {
      status: (['idle', 'idle', 'stopped', 'running'] as const)[r(4)],
      ...(says ? { lastResult: says, lastResultAt: ago(r(5)) } : {}),
      ...(r(5) === 0 ? { waitingOn: { who: 'Ben', what: 'a login', at: ago(r(5)), ...(r(2) ? { request: on } : {}) } as never } : {}),
      ...(r(9) === 0 ? { pendingPermissions: [{ requestId: `p${i}`, toolName: 'Bash', input: {}, createdAt: ago(1) }] as never } : {}),
    });
  });
  return { items, sessions };
}
const factsOf = (items: WorkItem[], sessions: SessionInfo[]): WorkLiveFacts => {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  return { items, session: (id) => byId.get(id), now: NOW };
};

test('w11141: every request\'s state is the one a scan of the whole ledger gives', () => {
  const states = new Set<string>();
  const elsewhere = { n: 0 };
  for (let seed = 1; seed <= 40; seed++) {
    const { items, sessions } = ledger(seed, 60);
    const f = factsOf(items, sessions);
    const all = workLiveAll(items, f);
    // workLive without `ledger` scans every request.
    const scan: WorkLiveFacts = { ...f, shares: roomShares(items, f) };
    for (const w of items) {
      const l = workLive(w, scan);
      assert.deepEqual(all.get(w.id), l, `seed ${seed} ${w.id}`);
      if (l) states.add(l.state);
      if (l?.why.includes('recorded on') || (l?.state === 'blocked' && w.status !== 'blocked')) elsewhere.n++;
    }
  }
  for (const s of ['waiting', 'working', 'blocked', 'stalled', 'queued']) assert.ok(states.has(s), `no ${s} request in the ledgers`);
  assert.ok(elsewhere.n > 20, `only ${elsewhere.n} requests read another one's wait`);
});

test('w11141: what waits on a person lists the same cards, each holding a worker as a scan of every session says', () => {
  let cards = 0;
  let holding = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const { items, sessions } = ledger(seed, 60);
    const live = workLiveAll(items, factsOf(items, sessions));
    const r = onYou({ sessions, work: items, live, me: { ...BEN, reviewer: true, role: 'owner' } });
    for (const c of r.items) {
      if (c.kind !== 'wait') continue;
      cards++;
      const holds = holdsWorker(c.item.w, sessions);
      if (holds) holding++;
      assert.equal(c.holds, holds, `seed ${seed} ${c.key}`);
    }
  }
  assert.ok(cards > 50 && holding > 10 && holding < cards, `${holding} of ${cards}`);
});

/** `list` with every read of a `field` of its objects counted. */
function counted<T extends object>(list: T[], field: keyof T) {
  const reads = { n: 0 };
  const seen = list.map((x) => {
    const v = x[field];
    return Object.defineProperty({ ...x }, field, { enumerable: true, get: () => (reads.n++, v) }) as T;
  });
  return { seen, reads };
}

test('w11141: twice the requests and workers take about twice the reads, not four times', () => {
  const reads = (n: number) => {
    const sessions = Array.from({ length: n }, (_, i) => session(`s${i}`, { lastResult: `w${i}: still open: waiting on Ben to pick one`, lastResultAt: ago(1), waitingOn: { who: 'Ben', what: 'a pick', at: ago(1) } as never }));
    // Each request has a worker of its own that waits on Ben, and is `stalled` by nothing: the whole of workLiveOf's scans.
    const w = counted(Array.from({ length: n }, (_, i) => item(`w${i}`, { sessionIds: [`s${i}`], prs: [{ repo: 'o/r', number: i, state: 'open' }] as never })), 'status');
    const s = counted(sessions, 'kind');
    const live = workLiveAll(w.seen, factsOf(w.seen, s.seen));
    const r = onYou({ sessions: s.seen, work: w.seen, live, me: { ...BEN, reviewer: true, role: 'owner' } });
    assert.equal(r.items.length, n);
    return { work: w.reads.n, sessions: s.reads.n };
  };
  const small = reads(100);
  const big = reads(200);
  assert.ok(big.work <= small.work * 2.2, `requests: ${small.work} reads, then ${big.work}`);
  assert.ok(big.sessions <= small.sessions * 2.2, `sessions: ${small.sessions} reads, then ${big.sessions}`);
});

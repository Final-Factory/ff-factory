import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, isDormantSession } from './store.ts';
import { REFRESH_EVERY } from './durable.ts';
import { SpendStore } from './spend.ts';
import { SessionRevs } from './pageState.ts';
import { dropKeptParts, hashOf, partsHave } from '../shared/pageParts.ts';
import { waitElsewhere } from '../shared/blockers.ts';
import { readPortalLogs } from './portalLogs.ts';
import type { AppState, SessionInfo, WorkItem } from '../shared/types.ts';

const mkWork = (id: string, status: WorkItem['status'], extra: Partial<WorkItem> = {}): WorkItem =>
  ({
    id,
    title: `Title ${id}`,
    status,
    priority: 'normal',
    kind: 'bug',
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    requestedBy: { userId: 'ben', displayName: 'Ben' },
    requesters: [{ userId: 'ben', displayName: 'Ben' }],
    keys: [],
    sessionIds: [],
    brief: `Brief ${id}`,
    notes: [],
    log: [],
    ...extra,
  }) as unknown as WorkItem;

const mkSession = (id: string, status: SessionInfo['status'], extra: Partial<SessionInfo> = {}): SessionInfo =>
  ({
    id,
    kind: 'worker',
    title: `Session ${id}`,
    status,
    createdAt: '2026-12-23T00:00:00.000Z',
    lastActivityAt: '2026-12-23T00:00:00.000Z',
    turns: 3,
    sdkSessionId: `sdk-${id}`,
    pendingPermissions: [],
    ...extra,
  }) as unknown as SessionInfo;

const piecesToString = (pieces: readonly (string | Buffer)[]): string =>
  Buffer.concat(pieces.map((p) => (typeof p === 'string' ? Buffer.from(p, 'utf8') : p))).toString('utf8');

test('w10825: Store.workPieces() is byte-for-byte identical to JSON.stringify and invalidates on updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10825-work-'));
  try {
    const store = new Store(dir);
    // Empty ledger
    assert.equal(piecesToString(await store.workPieces()), JSON.stringify({ seq: 0, items: [] }, null, 2));

    // Mix of open, stalled, done, cancelled, merged
    store.workSeq = 5;
    store.putWork(mkWork('w1', 'active'));
    store.putWork(mkWork('w2', 'done'));
    store.putWork(mkWork('w3', 'cancelled'));
    store.putWork(mkWork('w4', 'merged', { mergedInto: 'w1' }));
    store.putWork(mkWork('w5', 'stalled'));

    const expected1 = JSON.stringify({ seq: store.workSeq, items: [...store.work.values()] }, null, 2);
    // First call populates cache; second call hits cache
    assert.equal(piecesToString(await store.workPieces()), expected1);
    assert.equal(piecesToString(await store.workPieces()), expected1);

    // Mutate a cached closed item via putWork
    store.putWork(mkWork('w2', 'done', { title: 'Updated w2' }));
    const expected2 = JSON.stringify({ seq: store.workSeq, items: [...store.work.values()] }, null, 2);
    assert.equal(piecesToString(await store.workPieces()), expected2);

    // Mutate via direct Map.set (used by tests) and dropWork
    store.work.set('w3', mkWork('w3', 'cancelled', { title: 'Direct set w3' }));
    store.dropWork(['w4']);
    const expected3 = JSON.stringify({ seq: store.workSeq, items: [...store.work.values()] }, null, 2);
    assert.equal(piecesToString(await store.workPieces()), expected3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w10825: Store.statePieces() is byte-for-byte identical to JSON.stringify and invalidates on updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10825-state-'));
  try {
    const store = new Store(dir);
    store.putSession(mkSession('s1', 'running'));
    store.putSession(mkSession('s2', 'stopped', { placeReleased: { at: '2026-12-23T00:00:00.000Z', sandbox: 'sb1', why: 'done', branch: 'b' } }));
    store.putSession(mkSession('s3', 'error'));
    await store.saved();

    const expected1 = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
    // Second call uses cached Buffers for s2/s3
    assert.equal(piecesToString(await store.statePieces()), expected1);
    assert.equal(JSON.parse(expected1).sessions.length, 3);

    // Update cached stopped session and verify new output
    store.putSession(mkSession('s2', 'stopped', { title: 'Changed s2' }));
    const after = piecesToString(await store.statePieces());
    assert.ok(after.includes('"Changed s2"'));
    assert.equal(JSON.parse(after).sessions.find((x: SessionInfo) => x.id === 's2').title, 'Changed s2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w10825: Store secondary indexes (openWork, mergedInto, activeSessions, openAskSessions) stay in sync', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10825-idx-'));
  try {
    const store = new Store(dir);
    store.work.set('w1', mkWork('w1', 'active'));
    store.work.set('w2', mkWork('w2', 'done'));
    store.work.set('w3', mkWork('w3', 'merged', { mergedInto: 'w1' }));
    assert.deepEqual([...store.openWork.keys()], ['w1']);
    assert.deepEqual(
      store.mergedInto('w1').map((w) => w.id),
      ['w3'],
    );
    const revBefore = store.workItemRevs.get('w1') ?? 0;
    store.putWork(mkWork('w1', 'done'));
    assert.equal(store.openWork.size, 0);
    assert.equal((store.workItemRevs.get('w1') ?? 0) > revBefore, true);

    const dormant = mkSession('d1', 'stopped', { placeReleased: { at: '2026-12-23T00:00:00.000Z', sandbox: 'sb1', why: 'done', branch: 'b' } });
    const active = mkSession('a1', 'running');
    const orchWithAsk = mkSession('o1', 'idle', { kind: 'orchestrator', openAsks: [{ id: 'ask1', request: 'w1', question: 'q', options: [], at: '2026-12-23T00:00:00.000Z' }] as never });
    assert.equal(isDormantSession(dormant), true);
    assert.equal(isDormantSession(active), false);
    store.sessions.set('d1', dormant);
    store.sessions.set('a1', active);
    store.sessions.set('o1', orchWithAsk);
    assert.equal(store.activeSessions.has('d1'), false);
    assert.equal(store.activeSessions.has('a1'), true);
    assert.equal(store.activeSessions.has('o1'), true);
    assert.deepEqual([...store.openAskSessions.keys()], ['o1']);

    // Waking a dormant session promotes it into activeSessions
    store.putSession({ ...dormant, wakeAt: '2026-12-24T00:00:00.000Z' });
    assert.equal(store.activeSessions.has('d1'), true);
    store.removeSession('o1');
    assert.equal(store.openAskSessions.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w10825: SessionRevs.savedAsync matches SessionRevs.saved byte-for-byte', async () => {
  const sessions = new Map<string, SessionInfo>([
    ['s1', mkSession('s1', 'running')],
    ['s2', mkSession('s2', 'stopped')],
  ]);
  const r1 = new SessionRevs('boot1');
  const saved1 = r1.saved(sessions);
  const r2 = new SessionRevs('boot2', { ready: false });
  const loadP = r2.load(saved1, sessions, 0);
  const asyncJson = await r2.savedAsync(sessions, 0);
  await loadP;
  assert.equal(asyncJson, JSON.stringify(r2.saved(sessions)));
});

test('w10825: dropKeptParts with custom hashWork matches default hashOf', () => {
  const work = [mkWork('w1', 'active'), mkWork('w2', 'done')];
  const state = { work, sessions: [], machines: [], reports: [], accounts: [], standingAgents: [], delegations: [] } as unknown as AppState;
  const raw = partsHave(state);
  const d1 = dropKeptParts(state, raw);
  const d2 = dropKeptParts(state, raw, (w) => hashOf(w));
  assert.deepEqual(d2, d1);
});

test('w10825: waitElsewhere with openWork + lookup follows merged requests', () => {
  const w1 = mkWork('w1', 'active', { sessionIds: ['s1'] });
  const w2 = mkWork('w2', 'blocked', { sessionIds: ['s1'], blocked: { kind: 'request', ref: 'w3', what: 'w3', at: '2026-12-23T00:00:00.000Z', by: 'worker' } as never });
  const w3 = mkWork('w3', 'merged', { mergedInto: 'w1' });
  const all = new Map<string, WorkItem>([
    ['w1', w1],
    ['w2', w2],
    ['w3', w3],
  ]);
  // w2 waits on w3 which merged into w1 -> cycle back to w1 -> undefined
  const res = waitElsewhere(w1, [w1, w2], (id) => id === 's1', (id) => all.get(id.toLowerCase()));
  assert.equal(res, undefined);
});

test('w10825: SpendStore background save writes valid JSON matching persisted()', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10825-spend-'));
  try {
    const store = new Store(dir);
    const spend = new SpendStore(dir, {
      session: (id) => store.sessions.get(id),
      work: () => store.work.values(),
      now: () => Date.parse('2026-12-23T12:00:00.000Z'),
      priorResults: () => 0,
    });
    const tok = () => ({ in: 100, out: 50, cr: 200, cw: 10, usd: 0.12345 });
    spend.requests.set('w1', { id: 'w1', title: 'Req 1', total: tok(), estimated: tok(), models: { m: tok() }, cats: { worker: tok() }, days: { '2026-12-23': tok() }, sessions: { s1: { role: 'worker', total: tok(), models: { m: tok() }, turns: 1 } } } as never);
    spend.sessions.set('s1', { id: 's1', role: 'worker', total: tok(), estimated: tok(), models: { m: tok() }, cats: { worker: tok() }, requests: { w1: 0.12345 }, turns: 1 } as never);
    spend.flush();
    const syncText = fs.readFileSync(path.join(dir, 'spend.json'), 'utf8');
    // Force async write via private persistedSlicedPieces check
    const asyncPieces = await (spend as unknown as { persistedSlicedPieces(): Promise<(string | Buffer)[]> }).persistedSlicedPieces();
    assert.equal(piecesToString(asyncPieces), syncText);
    // Second call hits cache and still matches byte-for-byte
    const asyncPieces2 = await (spend as unknown as { persistedSlicedPieces(): Promise<(string | Buffer)[]> }).persistedSlicedPieces();
    assert.equal(piecesToString(asyncPieces2), syncText);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w10825: async readPortalLogs usage_history preserves symlink refusal and formatting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10825-uh-'));
  try {
    const mDir = path.join(dir, 'usage-history', 'biscuit');
    fs.mkdirSync(mDir, { recursive: true });
    fs.writeFileSync(
      path.join(mDir, 'usage-history.jsonl'),
      JSON.stringify({ at: '2026-12-23T12:00:00.000Z', cpuPct: 25, memPct: 50, load1: 1.5, agents: 2, unity: 0 }) + '\n',
    );
    const out = await readPortalLogs(
      {
        dataDir: dir,
        now: () => Date.parse('2026-12-23T13:00:00.000Z'),
        machineIds: () => ['biscuit'],
        machine: (id) => (id === 'biscuit' ? ({ id: 'biscuit', local: false } as never) : undefined),
        journal: async () => ({ lines: [] }),
      },
      { source: 'usage_history', machine: 'biscuit', limit: 10 },
    );
    assert.ok(out.includes('biscuit'));

    // Symlink must still be refused
    const secret = path.join(dir, 'secret.txt');
    fs.writeFileSync(secret, 'nope');
    const badDir = path.join(dir, 'usage-history', 'evil');
    fs.mkdirSync(badDir, { recursive: true });
    fs.symlinkSync(secret, path.join(badDir, 'usage-history.jsonl'));
    await assert.rejects(
      () =>
        readPortalLogs(
          {
            dataDir: dir,
            now: () => Date.parse('2026-12-23T13:00:00.000Z'),
            machineIds: () => ['evil'],
            machine: (id) => (id === 'evil' ? ({ id: 'evil', local: false } as never) : undefined),
            journal: async () => ({ lines: [] }),
          },
          { source: 'usage_history', machine: 'evil', limit: 10 },
        ),
      /link: refused/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w10825: a record changed in place without putWork/putSession is right on disk again within REFRESH_EVERY saves', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10825-heal-'));
  try {
    const store = new Store(dir);
    for (let i = 0; i < 40; i++) {
      store.putWork(mkWork(`w${i}`, 'done'));
      store.putSession(mkSession(`s${i}`, 'stopped'));
    }
    await store.workPieces();
    await store.statePieces();
    for (const w of store.work.values()) w.title = 'changed in place';
    for (const s of store.sessions.values()) s.title = 'changed in place';
    let work = '';
    let state = '';
    for (let i = 0; i < REFRESH_EVERY; i++) {
      work = piecesToString(await store.workPieces());
      state = piecesToString(await store.statePieces());
    }
    assert.equal(work, JSON.stringify({ seq: store.workSeq, items: [...store.work.values()] }, null, 2));
    assert.deepEqual(JSON.parse(state).sessions, JSON.parse(JSON.stringify([...store.sessions.values()])));
    await store.saved();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w10825: a record replaced while a save yields is never cached as it was', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10825-race-'));
  try {
    const store = new Store(dir);
    for (let i = 0; i < 5; i++) {
      store.putWork(mkWork(`w${i}`, 'done'));
      store.putSession(mkSession(`s${i}`, 'stopped'));
    }
    // sliceMs 0: the loop yields before every record, so the replacement lands between the list and the last record.
    const saves = [store.workPieces(0), store.statePieces(0)];
    store.putWork(mkWork('w4', 'done', { title: 'new' }));
    store.putSession(mkSession('s4', 'stopped', { title: 'new' }));
    await Promise.all(saves);
    const work = JSON.parse(piecesToString(await store.workPieces()));
    const state = JSON.parse(piecesToString(await store.statePieces()));
    assert.equal(work.items[4].title, 'new');
    assert.equal(state.sessions[4].title, 'new');
    await store.saved();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w10825: a ledger sync, a system call and a transcript mark serialize only the records they touch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10825-spend-only-'));
  try {
    const work = Array.from({ length: 200 }, (_, i) => mkWork(`w${i + 1}`, 'done'));
    const spend = new SpendStore(dir, { session: () => undefined, work: () => work.values(), now: () => Date.parse('2026-12-23T12:00:00.000Z'), priorResults: () => 0 });
    const tok = () => ({ in: 100, out: 50, cr: 200, cw: 10, usd: 0.12345 });
    const at = '2026-12-23T00:00:00.000Z';
    for (const w of work) {
      const sid = `s-${w.id}`;
      spend.requests.set(w.id, { id: w.id, title: w.title, kind: 'other', firstAt: at, lastAt: at, turns: 1, calls: 1, compactions: 0, total: tok(), estimated: tok(), models: { m: tok() }, cats: {}, days: { '2026-12-23': tok() }, sessions: { [sid]: { role: 'worker', total: tok(), models: { m: tok() }, turns: 1, how: {} } } } as never);
      spend.sessions.set(sid, { id: sid, role: 'worker', title: sid, firstAt: at, lastAt: at, calls: 1, ctxMax: 1, compactions: 0, total: tok(), estimated: tok(), models: { m: tok() }, cats: {}, requests: { [w.id]: 0.12345 }, turns: 1 } as never);
    }
    const inner = spend as unknown as { persistedSlicedPieces(): Promise<(string | Buffer)[]>; persisted(): unknown; reqBufCache: Map<string, Buffer>; sessBufCache: Map<string, Buffer> };
    const save = async () => assert.equal(piecesToString(await inner.persistedSlicedPieces()), JSON.stringify(inner.persisted()));
    /** The records whose cached text `act` dropped; the next save must still be right to the byte. */
    const dropped = async (act: () => void) => {
      const reqs = [...inner.reqBufCache.keys()];
      const sess = [...inner.sessBufCache.keys()];
      act();
      const out = [...reqs.filter((k) => !inner.reqBufCache.has(k)), ...sess.filter((k) => !inner.sessBufCache.has(k))];
      await save();
      return out;
    };
    spend.syncWork();
    await save();
    assert.deepEqual(await dropped(() => spend.syncWork()), [], 'nothing moved');
    const cases: [string, Partial<WorkItem>][] = [
      ['title', { title: 'Renamed' }],
      ['status', { status: 'active' }],
      ['requesters', { requesters: [{ userId: 'x', displayName: 'X' }] as never }],
      ['project', { repo: 'Final-Factory/ffu' } as never],
    ];
    for (const [what, change] of cases) {
      Object.assign(work[4], change);
      assert.deepEqual(await dropped(() => spend.syncWork()), ['w5'], what);
    }
    // A kind the record holds wrong is put right on disk too.
    spend.requests.get('w9')!.kind = 'nonsense' as never;
    inner.reqBufCache.delete('w9');
    await save();
    assert.deepEqual(await dropped(() => spend.syncWork()), ['w9'], 'kind');
    // Gone from the ledger: closed.
    spend.requests.get('w7')!.closedAt = undefined;
    inner.reqBufCache.delete('w7');
    await save();
    work.splice(6, 1);
    assert.deepEqual(await dropped(() => spend.syncWork()), ['w7'], 'dropped from the ledger');
    assert.deepEqual(await dropped(() => spend.setTranscript('s-w3', { state: 'pruned', prunedAt: at })), ['s-w3']);
    const call = () => spend.recordSystem('_standing:x', at, { m: tok() }, undefined, 'Ben', 'judge');
    await dropped(call);
    assert.deepEqual(await dropped(call), ['_standing:x', 'sys:_standing:x']);
    const extra = () => spend.recordExtra('s-w3', at, { m: tok() }, 'ff-eval');
    await dropped(extra);
    const x = await dropped(extra);
    assert.ok(x.includes('s-w3') && x.length <= 3, x.join());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

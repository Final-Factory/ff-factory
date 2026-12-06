// w8420: LothLaptop takes no build or test work (lothsahn's standing rule: it shuts off when our work runs on it; it went
// down at 08:51Z on 2026-12-05 with four ffu CI jobs on it, w8413). The placement, capacity, timed and ffu move-offer lines
// never name it for game-repo, FFU, timed, player or window work; read-only agent work still goes there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORK_SETTING_DEFAULTS, noBuildWorkOf, timedPlacementRefusalOf } from './machines.ts';

// w8509: LothLaptop's default is no load tests and no GPU work now; these tests check the noBuildWork setting (w8420's
// rule), so this file turns it on there (node --test runs each file in its own process).
const NB = 'test: the noBuildWork setting, as w8420 had it on LothLaptop';
WORK_SETTING_DEFAULTS.lothlaptop = { noBuildWork: NB };
import { busyReasons, capacityLines, fitOf, hasAgentRoom, hasRoom, pickComputer, pickTimed, roomForWork, roomNow, timedLine, type Computer } from './placement.ts';
import { ffuMovePass } from './ffuMove.ts';
import { moveDecision, type MoveFacts } from './resumeMove.ts';
import { exclusionReason } from './exclusionAudit.ts';
import { buildWorkOf, unfitWhy } from '../shared/capacity.ts';
import type { FfuSlotsReport, SessionInfo } from '../shared/types.ts';

const GB = 1024 ** 3;
const NOW = Date.parse('2026-12-05T12:00:00Z');
// LothLaptop as the portal builds it (agents.ts): its timed refusal and its no-build-work reason both from machines.ts.
const LAPTOP = { noTimedRuns: timedPlacementRefusalOf({ id: 'lothlaptop' }), noBuildWork: noBuildWorkOf('lothlaptop') };
const box = (id: string, maxAgents: number, platform: string, o: Partial<Computer> = {}): Computer => ({
  id,
  online: true,
  live: 0,
  midTurn: 0,
  maxAgents,
  sandboxes: 1,
  maxSandboxes: Math.max(1, Math.ceil(maxAgents / 2)),
  freeSandboxes: 1,
  memUsedBytes: 8 * GB,
  memTotalBytes: 64 * GB,
  editors: 0,
  maxEditors: 2,
  platform,
  ...o,
});
// LothLaptop idle with every kind of room; every other computer full, so a bare room count would pick it.
const laptop = (o: Partial<Computer> = {}) => box('lothlaptop', 4, 'win32', { ...LAPTOP, ffuSlotFree: true, agentSeats: 2, ...o });
const full = (c: Computer): Computer => ({ ...c, freeSandboxes: 0, sandboxes: c.maxSandboxes, agentSeats: 0 });
const fleet = () => [full(box('beast', 6, 'win32')), full(box('lothdesktop', 10, 'win32')), laptop()];
const work = (o: Record<string, unknown>) => ({ needs: 'agent' as const, title: 'read the logs', brief: 'read only', notes: [], ...o });

test('w8420, w8509: the noBuildWork setting reads any id case and bars timed work', () => {
  assert.equal(noBuildWorkOf('lothlaptop'), NB);
  assert.equal(noBuildWorkOf({ id: 'LothLaptop' }), NB);
  for (const id of ['lothdesktop', 'beast', 'm3', 'm5', 'biscuit', undefined]) assert.equal(noBuildWorkOf(id), undefined, String(id));
  assert.match(timedPlacementRefusalOf({ id: 'lothlaptop' }) ?? '', /^it takes no build or test work: test: the noBuildWork/);
});

test('w8420: no game room on LothLaptop (so no game placement, room move or away move goes there); agent room stays', () => {
  const p = laptop();
  assert.equal(hasRoom(p), false);
  assert.ok(busyReasons(p).some((r) => /takes no build or test work \(test: the noBuildWork/.test(r)), busyReasons(p).join('; '));
  assert.equal(hasAgentRoom(p), true, 'read-only agent work still has room there');
  assert.equal(pickComputer(fleet(), undefined, {}, 'game'), undefined, 'game work waits; it never names lothlaptop');
  assert.equal(pickComputer(fleet(), 'lothlaptop', {}, 'game'), undefined, 'not even as the last computer used');
  assert.equal(pickComputer(fleet(), undefined, { prefer: ['lothlaptop'] }, 'game'), undefined, 'not even preferred');
});

test('w8420: room now (the ledger ping, a queue refusal, the queued-while-room flag) never offers LothLaptop, for agent work either', () => {
  const r = roomNow(fleet());
  assert.deepEqual(r.agent, [], 'no agent room offered there');
  assert.deepEqual(r.game, []);
  const brief = { needs: 'agent' as const, title: 'fix the tests', brief: 'run npm test and npm run prepush', notes: [], priority: 'normal' as const };
  assert.deepEqual(roomForWork(r, brief).ids, []);
  assert.deepEqual(roomForWork(r, { ...work({}), priority: 'normal' as const }).ids, [], 'read-only work is not offered it either: it goes there only by name');
  // reserved for high priority, or held with an exception for the request: still never offered (third review, 3)
  const reserved = roomNow(fleet(), { minPriority: { lothlaptop: 'high' } as never });
  assert.deepEqual(roomForWork(reserved, { ...brief, priority: 'urgent' as const }).ids, []);
  assert.ok(!(reserved.reserved ?? []).some((x) => x.id === 'lothlaptop'));
  const held = roomNow(fleet(), { hold: { lothlaptop: 'drained' } });
  assert.ok(!held.held.some((x) => x.id === 'lothlaptop'));
  assert.deepEqual(roomForWork(held, { ...brief, priority: 'normal' as const, id: 'w9' }).ids, []);
  // control: an ordinary laptop with the same room is offered
  const ctl = roomNow([full(box('beast', 6, 'win32')), box('lunalaptop', 4, 'win32', { agentSeats: 2 })]);
  assert.deepEqual(ctl.agent, ['lunalaptop']);
  assert.deepEqual(roomForWork(ctl, brief).ids, ['lunalaptop']);
});

test('w8420: FFU work never goes to LothLaptop, even with an ffu slot free and agent room; it goes elsewhere or waits', () => {
  assert.equal(pickComputer(fleet(), undefined, { ffu: true }, 'agent'), undefined);
  const withM5 = [...fleet(), box('m5', 4, 'darwin', { ffuSlotFree: true, agentSeats: 2 })];
  const p = pickComputer(withM5, undefined, { ffu: true }, 'agent')!;
  assert.equal(p.pick.id, 'm5');
  assert.match(p.why, /1 computer\(s\) that take no build or test work left out \(w8420\)/);
  assert.doesNotMatch(p.why, /lothlaptop/i);
  assert.equal(fitOf(laptop()).ffuSlotFree, undefined, 'the room fit never says LothLaptop has an ffu slot to take');
});

test('w8420: timed work, its capacity line and timed placement never name LothLaptop', () => {
  assert.equal(pickTimed(fleet(), {}, 'timed'), undefined);
  assert.equal(pickTimed([laptop()], {}, 'timed:win32'), undefined);
  assert.equal(pickComputer(fleet(), undefined, {}, 'game', false, 'timed'), undefined);
  const open = [box('beast', 6, 'win32'), laptop()];
  assert.equal(pickTimed(open, {}, 'timed')?.pick.id, 'beast');
  const line = timedLine(open) ?? '';
  assert.match(line, /^Next timed work .*: beast \(/);
  assert.doesNotMatch(line, /\): lothlaptop|> lothlaptop/);
  const busy = timedLine([full(box('beast', 6, 'win32')), laptop()]) ?? '';
  assert.doesNotMatch(busy, /first of: [^;]*lothlaptop/, busy);
  for (const l of capacityLines(open, undefined, {})) {
    if (l.startsWith('Next timed work') || l.startsWith('Next game work') || /goes to|first of/.test(l)) assert.doesNotMatch(l.replace(/never lothlaptop \([^)]*\)+/g, ''), /\blothlaptop\b(?! \(it takes no)/, l);
  }
});

test('w8420: unfitWhy keeps build, test, timed, player, Live view and window work off LothLaptop; read-only agent work fits', () => {
  const fit = { lothlaptop: fitOf(laptop()), beast: fitOf(box('beast', 6, 'win32')) };
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ needs: 'game' }, /game-repo work/],
    [{ repo: 'Final-Factory/ffu' }, /FFU work/],
    [{ timedLeg: true }, /timed work/],
    [{ needs: 'game', brief: 'run a perf A/B benchmark of the two branches' }, /game-repo work/],
    [{ windowMark: { window: true, at: '2026-12-05T10:00:00Z', by: 'lothsahn', note: 'takes a still' } }, /window/],
  ];
  for (const [o, re] of cases) {
    const why = unfitWhy(work(o) as Parameters<typeof unfitWhy>[0], 'lothlaptop', fit);
    assert.match(why ?? '', /^lothlaptop takes no build or test work \(noBuildWork: test: the noBuildWork[^)]*\), and this is .*: only read-only agent work goes there$/, JSON.stringify(o));
    assert.match(why ?? '', re, JSON.stringify(o));
    assert.equal(unfitWhy(work(o) as Parameters<typeof unfitWhy>[0], 'beast', fit) === why, false);
  }
  assert.equal(unfitWhy(work({}) as Parameters<typeof unfitWhy>[0], 'lothlaptop', fit), undefined, 'reading, no build, no test, no timing fits');
  assert.equal(buildWorkOf(work({}) as Parameters<typeof buildWorkOf>[0]), undefined);
  assert.match(buildWorkOf(undefined) ?? '', /game-repo work/);
});

test('w8420: the exclusion audit has a reason that keeps build work off LothLaptop; read-only work has none (control)', () => {
  const facts = { crashHolds: [], prefs: {}, computers: [laptop()] };
  const game = exclusionReason('lothlaptop', { id: 'w1', needs: 'game', notes: [] } as never, facts);
  assert.equal(game?.kind, 'capability');
  assert.match(game?.reason ?? '', /lothlaptop takes no build or test work \(noBuildWork: test: the noBuildWork.*game-repo work/);
  assert.equal(exclusionReason('lothlaptop', { id: 'w2', needs: 'agent', notes: [] } as never, facts), undefined);
});

test('w8420: the ffu move pass never offers LothLaptop as a place to move to', () => {
  const report = (free: number): FfuSlotsReport => ({ at: new Date(NOW - 60_000).toISOString(), max: 4, slots: [0, 1, 2, 3].map((i) => (i < free ? { id: `slot${i + 1}`, free: true, stale: false } : { id: `slot${i + 1}`, free: false, stale: false, holder: `h${i}` })) });
  const waiters = [{ session: 'good', since: new Date(NOW - 40 * 60_000).toISOString(), seen: new Date(NOW - 30_000).toISOString() }];
  const said: string[] = [];
  const pass = (places: Computer[]) =>
    ffuMovePass(
      {
        places,
        statsOf: (id) => ({ ffuSlots: id === 'lothdesktop' ? { ...report(0), waiters } : report(4) }),
        session: (id) => ({ id, kind: 'worker', status: 'idle', machineId: 'lothdesktop', machineSandbox: 'slot5', pendingPermissions: [] }) as unknown as SessionInfo,
        openWork: () => [{ id: 'w9001', title: 'ffu work' }],
        told: new Map(),
        report: (t) => said.push(t),
      },
      NOW,
    );
  const desk = box('lothdesktop', 10, 'win32', { ffuSlotsFull: 'all 4 held' });
  assert.deepEqual(pass([desk, laptop()]), [], 'lothlaptop has 4 free slots and room, and is never offered');
  // its own waiters are still offered a move off it (its report is kept; review of #2011, B1)
  const off = ffuMovePass(
    {
      places: [laptop({ ffuSlotFree: false, ffuSlotsFull: 'all 4 held' }), box('m5', 4, 'darwin', { ffuSlotFree: true, agentSeats: 2 })],
      statsOf: (id) => ({ ffuSlots: id === 'lothlaptop' ? { ...report(0), waiters: [{ ...waiters[0], session: 'onlaptop' }] } : report(4) }),
      session: (id) => ({ id, kind: 'worker', status: 'idle', machineId: 'lothlaptop', machineSandbox: 'a', pendingPermissions: [] }) as unknown as SessionInfo,
      openWork: () => [{ id: 'w9002', title: 'ffu work' }],
      told: new Map(),
      report: () => undefined,
    },
    NOW,
  );
  assert.deepEqual(off, ['onlaptop']);
  assert.equal(said.length, 0);
  assert.deepEqual(pass([desk, laptop(), box('m5', 4, 'darwin', { ffuSlotFree: true, agentSeats: 2 })]), ['good']);
  assert.match(said[0] ?? '', /move_to "m5"/);
  assert.doesNotMatch(said[0] ?? '', /lothlaptop"/);
});

test('w8420: placement never picks LothLaptop for agent work either (a move or a restart cannot tell read-only work); it goes elsewhere or waits', () => {
  const open = [box('beast', 6, 'win32', { agentSeats: 2 }), laptop()];
  const p = pickComputer(open, 'lothlaptop', { prefer: ['lothlaptop'] }, 'agent')!;
  assert.equal(p.pick.id, 'beast', 'even preferred or last used');
  assert.match(p.why, /1 computer\(s\) that take no build or test work left out \(w8420\)/);
  assert.doesNotMatch(p.why, /lothlaptop/i);
  assert.equal(pickComputer(fleet(), undefined, {}, 'agent'), undefined, 'nothing else has room: it waits');
});

test('w8420: a resume or away move never goes to LothLaptop, agent or game work; an ordinary laptop in its place is picked (control)', () => {
  for (const kind of ['agent', 'game'] as const) {
    for (const away of [undefined, 'beast (offline 6 min)']) {
      const facts = (other: Computer): MoveFacts => ({ machine: 'beast', released: true, branch: 'w1-fix', canSave: true, requests: [{ id: 'w1', priority: 'normal', kind }], places: [full(box('beast', 6, 'win32')), other], prefs: {}, ...(away ? { away } : {}) });
      const d = moveDecision(facts(laptop()));
      assert.ok(!('move' in d && d.move.to === 'lothlaptop'), `${kind}, away ${away}: ${JSON.stringify(d)}`);
      const c = moveDecision(facts(box('otherlaptop', 4, 'win32', { ffuSlotFree: true, agentSeats: 2 })));
      assert.ok('move' in c && c.move.to === 'otherlaptop', `control ${kind}, away ${away}: ${JSON.stringify(c)}`);
    }
  }
});

test('w8420 fifth review: a timed run queued for LothLaptop before the rule fails when its daemon says hello, rather than being sent; one for another computer is sent (control)', async (t) => {
  const { TimedRuns } = await import('./timedRuns.ts');
  const { writeJsonDurable } = await import('./durable.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8420-timed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = '2026-12-05T10:00:00.000Z';
  const run = (id: string, machine: string) => ({ id, session: 's1', requests: ['w1'], what: 'A/B', from: 'beast', machine, state: 'queued', createdAt: at, updatedAt: at });
  writeJsonDurable(path.join(dir, 'timed-runs.json'), { runs: [run('t1', 'lothlaptop'), run('t2', 'beast')], pieces: {} });
  const posted: string[] = [];
  const notes: string[] = [];
  const tr = new TimedRuns({
    dataDir: dir,
    store: { get: () => undefined } as never,
    machines: () => [{ id: 'lothlaptop', platform: 'win32' }, { id: 'beast', platform: 'win32' }] as never,
    isOnline: () => true,
    offers: () => true,
    post: (id) => (posted.push(id), true),
    deliver: async () => ({}) as never,
    note: (_r, line) => void notes.push(line),
  });
  tr.onHello('lothlaptop', []);
  await new Promise((r) => setImmediate(r));
  assert.equal(tr.get('t1')?.state, 'failed');
  assert.match(tr.get('t1')?.error ?? '', /^lothlaptop takes no build or test work \(noBuildWork: test: the noBuildWork[^)]*\), so it never runs there/);
  assert.ok(!posted.includes('lothlaptop'), 'nothing is sent to it');
  assert.match(notes.join('\n'), /timed run t1 for lothlaptop FAILED before it started/);
  tr.onHello('beast', []);
  assert.notEqual(tr.get('t2')?.state, 'failed', 'a run for another computer is not failed by the rule');
});

test('w8420 sixth review: an FFU worker in a light folder (no branch known) on LothLaptop is moved, not kept there; elsewhere the old stay holds (control)', () => {
  const pc = (id: string, over: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 3, maxSandboxes: 3, freeSandboxes: 3, platform: 'win32', ...over });
  const places: Computer[] = [pc('lothlaptop', { noBuildWork: 'test rule', maxAgents: 2 }), pc('lothdesktop'), pc('beast')];
  const f: MoveFacts = { machine: 'lothlaptop', released: false, canSave: true, requests: [{ id: 'w9', priority: 'normal', kind: 'agent', ffu: true }], places, prefs: {} };
  const d = moveDecision({ ...f, noBuild: 'test rule' });
  assert.ok('move' in d, JSON.stringify(d));
  assert.notEqual((d as { move: { to: string } }).move.to, 'lothlaptop');
  assert.deepEqual(moveDecision({ ...f, machine: 'beast' }), { stay: 'its branch is not known, so its work may exist only on beast' });
});

test('w8420 eighth review: a pin of build work to LothLaptop, set or read from constraints, is no pin; read-only work keeps it (control)', async () => {
  const { machinePinOf } = await import('./machinePin.ts');
  const known = ['lothlaptop', 'lothdesktop', 'beast'];
  const game = { id: 'w1', needs: 'game', title: 'fix the belt bug', brief: 'fix and run EditMode tests', notes: [] } as never;
  const read = { id: 'w2', needs: 'agent', title: 'read the logs', brief: 'read only', notes: [] } as never;
  assert.equal(machinePinOf({ ...(game as object), machinePin: { ids: ['lothlaptop'], why: 'x' } } as never, known), undefined);
  assert.equal(machinePinOf({ ...(game as object), constraints: 'must run on LothLaptop' } as never, known), undefined);
  assert.deepEqual(machinePinOf({ ...(game as object), machinePin: { ids: ['lothlaptop', 'beast'], why: 'x' } } as never, known)?.ids, ['beast']);
  assert.deepEqual(machinePinOf({ ...(read as object), constraints: 'must run on LothLaptop' } as never, known)?.ids, ['lothlaptop']);
  assert.deepEqual(machinePinOf({ ...(game as object), constraints: 'must run on beast' } as never, known)?.ids, ['beast'], 'control: another computer');
});

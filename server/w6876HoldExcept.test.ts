import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holdLetsThrough } from '../shared/capacity.ts';
import { workLive } from '../shared/workState.ts';
import type { WorkItem } from '../shared/types.ts';
import { drainHolds, newDrain } from './machineDrain.ts';
import { forWork, heldText, holdReason, pickComputer, roomForWork, roomIds, roomNow, type Computer, type PlacementPrefs } from './placement.ts';
import { agentsRoomFacts, BEN, pingOrder, putRequests, setup, T0 } from './orchestratorsTestKit.ts';

// w6876, 2026-11-28: lothsahn drained lothlaptop at 23:44Z except for w6665, w5403, w5603 and w6342 ("I want to make sure no
// FFU or FinalFactory goes to it. I just want to let you update it, its install, fences, etc."; "Let w6342 go through as an
// exclusion though"). list_machines said each "may start here (the hold lets it through)", and lothlaptop was online at 0/1
// agents, yet every capacity pass logged "no computer with room can take w4851, w6342, w6665, w6840, w5403, w5603 now" for
// over 30 min: roomNow put lothlaptop under `held` with no exceptions, roomForWork read only `game`/`agent`, pickComputer's
// holdOf read the hold alone, and roomFacts tracked no since for it. Only holdReason (start_agent's check) read the list.

const WORDS = "I'm going to unpause LothLaptop, but I want to make sure no FFU or FinalFactory goes to it. I just want to let you update it, its install, fences, etc.";
const EXCEPT = ['w6665', 'w5403', 'w5603', 'w6342'];
const pc = (id: string, over: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 3, maxSandboxes: 3, freeSandboxes: 3, platform: 'win32', ...over });
// The fleet at 23:46Z: every other computer full, lothlaptop idle (1 agent, 1 sandbox).
const FLEET: Computer[] = [pc('beast', { live: 6, midTurn: 6, sandboxes: 6, maxSandboxes: 6, freeSandboxes: 0 }), pc('lothlaptop', { maxAgents: 1, sandboxes: 1, maxSandboxes: 1, freeSandboxes: 1 })];

function drainedPrefs(): PlacementPrefs {
  const d = newDrain({ words: WORDS, who: 'lothsahn', except: EXCEPT }, "lothsahn's orchestrator", new Date(T0));
  assert.ok(typeof d !== 'string', String(d));
  const { hold, except } = drainHolds([{ id: 'lothlaptop', drain: d }], Date.parse(T0));
  return { hold, holdExcept: except };
}

const item = (id: string, over: Partial<WorkItem> = {}) => ({ id, title: `Request ${id}`, brief: 'x', notes: [], priority: 'normal' as const, needs: 'agent' as const, ...over });

test('w6876: holdLetsThrough is the one test: any of the ids, any case, and nothing without a list', () => {
  assert.equal(holdLetsThrough(EXCEPT, 'W6665'), true);
  assert.equal(holdLetsThrough(EXCEPT, ['w1', 'w6342']), true);
  assert.equal(holdLetsThrough(EXCEPT, 'w4851'), false);
  assert.equal(holdLetsThrough(undefined, 'w6665'), false);
  assert.equal(holdLetsThrough([], 'w6665'), false);
  assert.equal(holdLetsThrough(EXCEPT, undefined), false);
});

test('w6876: a drained computer is room for the requests its except names and for no other; the hold itself is unchanged', () => {
  const prefs = drainedPrefs();
  const before = JSON.stringify(prefs);
  const r = roomNow(FLEET, prefs);
  assert.deepEqual([r.game, r.agent], [[], []], 'held: no general room');
  assert.deepEqual(r.held.map((h) => [h.id, h.except]), [['lothlaptop', EXCEPT]]);
  for (const id of EXCEPT) {
    assert.deepEqual(roomForWork(r, item(id)).ids, ['lothlaptop'], `${id} may start there`);
    assert.deepEqual(roomIds(r, 'agent', 'normal', id), ['lothlaptop']);
    assert.equal(heldText(r.held, 'agent', id), '', `${id} is not told lothlaptop is held`);
    assert.equal(holdReason('lothlaptop', prefs, [id]), undefined, 'the start check agrees');
  }
  // FFU and Final Factory work outside the list: no room, and the Queued reason still names the hold.
  for (const id of ['w4851', 'w6840']) {
    assert.deepEqual(roomForWork(r, item(id)).ids, [], `${id} stays queued`);
    assert.deepEqual(roomForWork(r, item(id, { needs: 'game' })).ids, []);
    assert.match(heldText(r.held, 'agent', id), /^lothlaptop has room but is held \(drained: lothsahn: "I'm going to unpause LothLaptop/);
    assert.match(holdReason('lothlaptop', prefs, [id]) ?? '', /lothlaptop is drained: lothsahn/);
  }
  assert.equal(JSON.stringify(prefs), before, 'reading the room changes no hold');
});

test('w6876: pickComputer places an excepted request on the drained computer (forWork) and never another', () => {
  const prefs = drainedPrefs();
  assert.equal(pickComputer(FLEET, undefined, prefs, 'agent'), undefined, 'without a request nothing goes there');
  assert.equal(pickComputer(FLEET, undefined, forWork(prefs, 'w4851'), 'agent'), undefined, 'w4851 is not let through');
  assert.equal(forWork(prefs, 'w4851'), prefs, 'a request not let through reads the prefs as they are');
  assert.equal(pickComputer(FLEET, undefined, forWork(prefs, 'w6665'), 'agent')?.pick.id, 'lothlaptop');
  assert.equal(pickComputer(FLEET, undefined, forWork(prefs, ['w1', 'w6342']), 'game')?.pick.id, 'lothlaptop', 'a move serving one excepted request (as holdReason reads it)');
  assert.ok(prefs.hold?.lothlaptop, 'forWork leaves the hold itself in place');
});

test('w6876: the live state reads a held computer that lets the request through as its room, and the others as held', () => {
  const prefs = drainedPrefs();
  const r = roomNow(FLEET, prefs);
  const facts = { items: [] as WorkItem[], session: () => undefined, now: Date.parse(T0) + 60 * 60_000, room: r.game, agentRoom: r.agent, heldRoom: r.held, roomFit: r.fit, roomSince: { 'agent:lothlaptop': Date.parse(T0), 'game:lothlaptop': Date.parse(T0) } };
  const w = (id: string) => ({ ...item(id), status: 'queued', requesters: [], requestedBy: BEN, createdAt: T0, updatedAt: T0, sessionIds: [], log: [], queuedFor: { at: T0 } }) as unknown as WorkItem;
  const mine = workLive(w('w6665'), facts);
  assert.match(mine?.why ?? '', /lothlaptop has an agent slot/, String(mine?.why));
  assert.deepEqual(mine?.roomOn, ['lothlaptop'], 'the WRONG flag counts it');
  const other = workLive(w('w4851'), facts);
  assert.match(other?.why ?? '', /no computer that could take it has an agent slot; lothlaptop has an agent slot but is held \(drained/, String(other?.why));
  assert.equal(other?.roomOn, undefined);
});

test('w6876: the capacity ping names the excepted request beside a drained computer with room, and not the request outside the list', async (t) => {
  const { store, agents, o, dispatcher, heard } = setup(t);
  putRequests(store, [
    { id: 'w4851', by: BEN, status: 'queued', needs: 'agent', createdAt: '2026-10-24T01:00:00.000Z', queuedFor: { at: '2026-10-24T01:00:00.000Z' } },
    { id: 'w6665', by: BEN, status: 'queued', needs: 'agent', priority: 'urgent', createdAt: '2026-10-24T02:00:00.000Z', queuedFor: { at: '2026-10-24T02:00:00.000Z' } },
  ]);
  const r = roomNow(FLEET, drainedPrefs());
  agentsRoomFacts(agents, { game: r.game, agent: r.agent, held: r.held });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  o.capacityMayHaveFreed('lothlaptop unpaused from its tray app');
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  const ping = heard(dispatcher().info.id, '[ledger] Capacity may have freed').at(-1)?.text ?? '';
  assert.deepEqual(pingOrder(ping), ['w6665'], ping);
});

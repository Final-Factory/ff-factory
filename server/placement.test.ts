import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_BUILD, DEFAULT_LIVE, EVEN_MARGIN, SPILL_AT_PCT, loadOf, loadText, spillOf, buildLine, RAM_BUSY_PCT, agentBusyReasons, busyReasons, capacityLines, editorsFull, hasAgentRoom, hasRoom, liveLine, pickComputer, pickTimed, placementHint, preferLine, roomNow, roomOf, type Computer, type PlacementPrefs } from './placement.ts';

/**
 * Where new work goes (w416): spread by room between the computers with sandboxes ("Game work should be spread between
 * LothDesktop and Beast, not just when BEAST is full", Lothsahn). The full case uses the dispatcher's own measurement
 * at ~05:22 UTC on 2026-10-05: BEAST with 7 live agents against 6, 55 of 64 GB, all 5 sandboxes in use; LothDesktop with
 * 2 of 5 agents, 30 of 64 GB, 2 sandboxes free.
 */

const GB = 1024 ** 3;
const BEAST: Computer = { id: 'beast', online: true, live: 7, midTurn: 5, maxAgents: 12, sandboxes: 5, maxSandboxes: 5, freeSandboxes: 0, memUsedBytes: 55 * GB, memTotalBytes: 64 * GB, editors: 2, maxEditors: 3 };
const LOTH: Computer = { id: 'lothdesktop', online: true, live: 2, midTurn: 1, maxAgents: 5, sandboxes: 3, maxSandboxes: 5, freeSandboxes: 2, memUsedBytes: 30 * GB, memTotalBytes: 64 * GB, editors: 1, maxEditors: 2 };
/** Both idle: no agents, sandboxes free, RAM mostly free. */
const idle = (id: string, maxAgents: number): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents, sandboxes: 2, maxSandboxes: 5, freeSandboxes: 2, memUsedBytes: 16 * GB, memTotalBytes: 64 * GB, editors: 0, maxEditors: 2 });

/** Place one new worker on `id`: one more live agent, one free sandbox used (or one more made), an editor, 10 GB. */
function place(cs: Computer[], id: string): Computer[] {
  return cs.map((c) =>
    c.id !== id
      ? c
      : { ...c, live: c.live + 1, midTurn: c.midTurn + 1, ...(c.freeSandboxes ? { freeSandboxes: c.freeSandboxes - 1 } : { sandboxes: c.sandboxes + 1 }), editors: (c.editors ?? 0) + 1, memUsedBytes: (c.memUsedBytes ?? 0) + 10 * GB },
  );
}

test('w416: with both idle, placements spread evenly: one each in turn', () => {
  let cs = [idle('beast', 6), idle('lothdesktop', 6)];
  let last: string | undefined;
  const order: string[] = [];
  for (let i = 0; i < 4; i++) {
    const p = pickComputer(cs, last)!;
    order.push(p.pick.id);
    cs = place(cs, p.pick.id);
    last = p.pick.id;
  }
  assert.deepEqual(order, ['beast', 'lothdesktop', 'beast', 'lothdesktop']);
  // Even room and the same live agents: the one that did not take the last.
  const tie = pickComputer([idle('beast', 6), idle('lothdesktop', 6)], 'beast')!;
  assert.equal(tie.pick.id, 'lothdesktop');
  assert.match(tie.why, /room about even \(beast \d+%, lothdesktop \d+%\), the same live agents; beast took the last one/);
});

test('w416: with different limits (BEAST 6 agents, LothDesktop 5), six placements still split three and three', () => {
  // Three editors each (w4775: a computer at its editor limit has no room for game work).
  let cs: Computer[] = [{ ...idle('beast', 6), maxEditors: 3 }, { ...idle('lothdesktop', 5), maxEditors: 3 }];
  let last: string | undefined;
  const n: Record<string, number> = { beast: 0, lothdesktop: 0 };
  for (let i = 0; i < 6; i++) {
    const id = pickComputer(cs, last)!.pick.id;
    n[id]++;
    cs = place(cs, id);
    last = id;
  }
  assert.deepEqual(n, { beast: 3, lothdesktop: 3 });
});

test('w416: with one busier, the other is picked, and placing on the busier one says so', () => {
  const beast: Computer = { ...idle('beast', 6), live: 4, midTurn: 3, freeSandboxes: 0, sandboxes: 4, memUsedBytes: 44 * GB, editors: 2, maxEditors: 3 };
  const loth = idle('lothdesktop', 5);
  assert.equal(hasRoom(beast), true, 'busier, not busy');
  assert.ok(roomOf(loth) - roomOf(beast) >= EVEN_MARGIN);
  const p = pickComputer([beast, loth])!;
  assert.equal(p.pick.id, 'lothdesktop');
  assert.match(p.why, /^most room \(\d+% vs \d+% on beast\)$/);
  assert.equal(preferLine([beast, loth]), `Next new game-repo work: lothdesktop (${p.why}).`);
  const hint = placementHint('beast', [beast, loth]);
  assert.match(hint ?? '', /^ Note: beast has \d+% room; the next new game-repo work goes to lothdesktop \(most room/);
  assert.match(hint ?? '', /Unless this work needs beast \(the review folder, a brief that pins it, or a worker going on in its own sandbox\), put it there\.$/);
  assert.equal(placementHint('lothdesktop', [beast, loth]), undefined, 'placing on the next one says nothing');
  // And the other way round: LothDesktop busier, BEAST picked.
  assert.equal(pickComputer([idle('beast', 6), { ...loth, live: 4, freeSandboxes: 0, sandboxes: 5, memUsedBytes: 50 * GB }])!.pick.id, 'beast');
});

test('w416: BEAST full (the 05:22 numbers): busy, LothDesktop is next, and the capacity block shows both with their room', () => {
  // w1983: 7 live agents of 6 alone is not busy (5 mid-turn); its RAM and sandboxes are.
  assert.deepEqual(busyReasons(BEAST), ['RAM 86% used', 'no free sandbox (5 of 5 made, all in use)']);
  assert.equal(roomOf(BEAST), 0);
  const lines = capacityLines([BEAST, LOTH]);
  assert.match(lines[0], /^## Capacity/);
  assert.equal(lines[1], '- beast: BUSY (RAM 86% used; no free sandbox (5 of 5 made, all in use)): load 86% (CPU unknown over the last minute; w2054); 7 live agents of 12 (5 mid-turn); 0 of 5 sandboxes free; RAM 86% used; editors 2 of 3; agent slot: free (5 of 12 mid-turn)');
  assert.match(lines[2], /^- lothdesktop: ROOM \d+%: load 20% \(CPU unknown over the last minute; w2054\); 2 live agents of 5 \(1 mid-turn\); 2 of 5 sandboxes free \(2 more can be made\); RAM 47% used; editors 1 of 2; agent slot: free \(1 of 5 mid-turn\)$/);
  assert.equal(lines[3], 'Next new game-repo work: lothdesktop (the only one with room; beast is busy).');
  assert.match(placementHint('beast', [BEAST, LOTH]) ?? '', /^ Note: beast is busy \(RAM 86% used; no free sandbox .*\); the next new game-repo work goes to lothdesktop/);
});

test('w10397: a computer at full CPU with half its agents mid-turn takes no new work; full CPU alone still does', () => {
  const c: Computer = { ...LOTH, maxAgents: 20, cpuPct: 100, midTurn: 10, live: 10 };
  const why = /^CPU 100% over the last minute with 10 of 20 agents mid-turn/;
  assert.match(busyReasons(c).join(), why);
  assert.match(agentBusyReasons(c).join(), why);
  for (const kind of ['game', 'agent'] as const) {
    assert.equal(pickComputer([c], undefined, { prefer: ['lothdesktop'] }, kind), undefined, 'it queues');
    assert.equal(pickComputer([{ ...c, midTurn: 9 }], undefined, { prefer: ['lothdesktop'] }, kind)?.pick.id, 'lothdesktop', 'few agents: one build fills the CPU');
    assert.equal(pickComputer([{ ...c, cpuPct: 94 }], undefined, { prefer: ['lothdesktop'] }, kind)?.pick.id, 'lothdesktop');
  }
  assert.deepEqual(busyReasons({ ...c, cpuPct: undefined }), [], 'no CPU report: not known');
  assert.deepEqual(busyReasons({ ...c, midTurn: 20 }), ['20 agents mid-turn of 20'], 'its cap says it alone');
});

test('w416: each reason alone makes a computer busy: its agent limit, RAM at the line, no sandbox to use or make', () => {
  const ok: Computer = { ...BEAST, live: 3, memUsedBytes: 40 * GB, freeSandboxes: 1 };
  assert.equal(hasRoom(ok), true);
  assert.deepEqual(busyReasons({ ...ok, live: 12, midTurn: 12 }), ['12 agents mid-turn of 12'], 'at the limit is busy');
  // w1983 (BEAST at 03:50Z on 2026-10-24: "9 live agents of 6", 3 mid-turn, beast/slot4 free): idle agents between turns
  // do not fill the cap, as start_agent's gate (machines.ts capFull) does not count them either.
  assert.deepEqual(busyReasons({ ...ok, live: 9, midTurn: 3 }), [], 'idle workers between turns leave room');
  assert.deepEqual(busyReasons({ ...ok, memUsedBytes: (RAM_BUSY_PCT / 100) * 64 * GB }), [`RAM ${RAM_BUSY_PCT}% used`]);
  assert.deepEqual(busyReasons({ ...ok, memUsedBytes: 0.84 * 64 * GB }), [], 'under the line');
  assert.deepEqual(busyReasons({ ...ok, freeSandboxes: 0, sandboxes: 4 }), [], 'none free, but one more can be made');
  assert.deepEqual(busyReasons({ ...ok, online: false }), ['offline']);
});

test('w416: no note on the next one, none when nothing has room, and one computer alone gets no "next" line', () => {
  const lothOff: Computer = { ...LOTH, online: false };
  assert.equal(placementHint('beast', [BEAST, lothOff]), undefined, 'nothing has room: nowhere better to point');
  assert.equal(preferLine([BEAST, lothOff]), 'No computer has room for new work now.');
  assert.equal(preferLine([LOTH]), undefined);
  assert.equal(capacityLines([LOTH]).length, 3, 'its header, its line and the non-game line');
  assert.deepEqual(capacityLines([]), []);
});

// ---------------------------------------------------------------- w428: a recorded preference

/**
 * Ben, 2026-10-05: "favor using lothdesktop and the m5 and m3 because beast is having issues with its processor and keeps
 * crashing". The m5 and the m3 have no sandboxes, so since w536 they take no workers and are no computers here.
 */
const PREFS: PlacementPrefs = { prefer: ['lothdesktop', 'm5', 'm3'], avoid: { beast: 'BEAST unstable, 2026-10-05' } };

test('w428: with the preference set, LothDesktop first, and BEAST only when it is full', () => {
  // BEAST idle with the most room still comes last.
  const beast = idle('beast', 6);
  let cs = [beast, idle('lothdesktop', 5)];
  assert.ok(roomOf(beast) >= roomOf(cs[1]));
  const first = pickComputer(cs, undefined, PREFS)!;
  assert.equal(first.pick.id, 'lothdesktop');
  assert.match(first.why, /^first with room in placement\.prefer \(lothdesktop > m5 > m3\), under 50% load \(w2054\); loads: lothdesktop 0% \(CPU unknown, 0 of 5 agents mid-turn\)$/);
  assert.match(preferLine(cs, undefined, PREFS)!, /^Next new game-repo work: lothdesktop \(first with room in placement\.prefer/);
  // LothDesktop full: BEAST, and the line says why.
  cs = [beast, { ...idle('lothdesktop', 5), live: 5, midTurn: 5 }];
  const last = pickComputer(cs, undefined, PREFS)!;
  assert.equal(last.pick.id, 'beast');
  assert.match(last.why, /^only avoided computers have room \(beast: BEAST unstable, 2026-10-05\)/);
});

test('w428: the capacity block tags each computer, and placing on an avoided BEAST says so', () => {
  const cs = [idle('beast', 6), idle('lothdesktop', 5)];
  const lines = capacityLines(cs, undefined, PREFS);
  assert.match(lines[0], /^## Capacity \(placement\.prefer first, spilling to the next under 50% load \(placement\.spillAtPercent, w2054\), avoided last, the rest spread by room;/);
  assert.match(lines[1], /^- beast \[avoided: BEAST unstable, 2026-10-05\]: ROOM \d+%: load 0% \(CPU unknown over the last minute; w2054\); 0 live agents of 6/);
  assert.match(lines[2], /^- lothdesktop \[preferred #1\]: ROOM \d+%/);
  assert.match(lines[3], /^Next new game-repo work: lothdesktop \(first with room in placement\.prefer/);
  // BEAST avoided: Live view work does not override the avoid (w1600).
  assert.match(lines[4], /^Next Live view work \(game work whose worker streams a Live view, w1600\): lothdesktop \(Live view work, but beast is avoided \(BEAST unstable, 2026-10-05\); so the general placement: first with room in placement\.prefer/);
  assert.match(lines[5], /^Next urgent release work \(a quick or urgent release, w1639; a normal release is FFBox's and needs none\): lothdesktop \(Urgent release work goes to the first with room in placement\.build \(beast > lothdesktop/);
  assert.match(lines[6], /^Next timed work \(benchmarks, perf A\/Bs and probes; on the platform it names, w1628\): lothdesktop /);
  assert.equal(lines.length, 8, "header, two computers, the next game line, the Live view, release build and timed lines and the non-game line");
  assert.match(placementHint('beast', cs, undefined, PREFS) ?? '', /^ Note: beast is avoided \(BEAST unstable, 2026-10-05\); the next new game-repo work goes to lothdesktop \(first with room in placement\.prefer/);
  assert.equal(placementHint('lothdesktop', cs, undefined, PREFS), undefined);
});

test('w428: avoid alone keeps BEAST last; "host" names this host\'s own pool', () => {
  const avoidOnly: PlacementPrefs = { avoid: { beast: 'unstable' } };
  const roomy = [idle('beast', 6), { ...idle('lothdesktop', 5), live: 3 }];
  assert.ok(roomOf(roomy[0]) > roomOf(roomy[1]), 'BEAST has more room');
  assert.equal(pickComputer(roomy, undefined, avoidOnly)!.pick.id, 'lothdesktop');
  assert.equal(pickComputer([roomy[0], { ...roomy[1], live: 5, midTurn: 5 }], undefined, avoidOnly)!.pick.id, 'beast');
  assert.equal(pickComputer([idle('this host', 6), idle('lothdesktop', 5)], undefined, { prefer: ['host'] })!.pick.id, 'this host');
});

test('w467: the note names the review folder where the portal runs, not BEAST\'s path', () => {
  const beast = { ...idle('beast', 6), live: 4, freeSandboxes: 0, sandboxes: 4, memUsedBytes: 44 * GB, editors: 2 };
  const hint = placementHint('beast', [beast, idle('lothdesktop', 5)], undefined, {}, '/srv/fff/review') ?? '';
  assert.match(hint, /the review folder \(\/srv\/fff\/review\), a brief that pins it/);
  assert.doesNotMatch(hint, /F:\\ffsb|from BEAST/);
});

test('w615: a machine whose GPU Whisper is loaded says how much VRAM it holds; unloaded or unmeasured, nothing', async () => {
  const { voiceVram } = await import('./placement.ts');
  assert.deepEqual(voiceVram({ state: 'ready', vramMiB: 1161 }), { voiceVramMiB: 1161 });
  assert.deepEqual(voiceVram({ state: 'idle', vramMiB: 1161 }), {});
  assert.deepEqual(voiceVram({ state: 'ready' }), {});
  assert.deepEqual(voiceVram(undefined), {});
  const lines = capacityLines([{ ...BEAST, voiceVramMiB: 1161 }, LOTH]);
  assert.match(lines[1], /; editors 2 of 3; Whisper holds ~1\.1 GB VRAM \(unloaded for the editors when VRAM runs short\); agent slot: free \(5 of 12 mid-turn\)$/);
  assert.doesNotMatch(lines[2], /Whisper/);
});

/**
 * Live view work goes to BEAST first (w1600, Ben, 2026-10-19: "can you prioritize beast for stuff that needs live view? live
 * view is often too slow"), while every other piece of game work keeps the general preference (the m5 and lothdesktop first).
 */
const M5_FIRST: PlacementPrefs = { prefer: ['m5', 'lothdesktop'] };

test('w1600: Live view work goes to BEAST first when it has room; other game work keeps placement.prefer', () => {
  assert.deepEqual(DEFAULT_LIVE, ['beast']);
  const cs = [idle('beast', 6), idle('lothdesktop', 5), idle('m5', 3)];
  assert.equal(pickComputer(cs, undefined, M5_FIRST)!.pick.id, 'm5', 'game work: placement.prefer as before');
  const live = pickComputer(cs, undefined, M5_FIRST, 'game', false, true)!;
  assert.equal(live.pick.id, 'beast');
  assert.match(live.why, /^Live view work goes to the first with room in placement\.live \(beast; w1600/);
  // Work that needs no editor never streams a Live view: the flag changes nothing for it.
  assert.equal(pickComputer(cs, undefined, M5_FIRST, 'agent', false, true)!.pick.id, 'm5');
  // placement.live set: its order wins.
  assert.equal(pickComputer(cs, undefined, { ...M5_FIRST, live: ['LothDesktop', 'beast'] }, 'game', false, true)!.pick.id, 'lothdesktop');
});

test('w1600: BEAST full, held or avoided: Live view work falls back to the general placement, and says why', () => {
  const full: Computer = { ...idle('beast', 6), live: 6, midTurn: 6 };
  const cs = [full, idle('lothdesktop', 5), idle('m5', 3)];
  const p = pickComputer(cs, undefined, M5_FIRST, 'game', false, true)!;
  assert.equal(p.pick.id, 'm5');
  assert.match(p.why, /^Live view work, but beast is busy \(6 agents mid-turn of 6\); so the general placement: first with room in placement\.prefer \(m5 > lothdesktop\)/);
  const held = pickComputer([idle('beast', 6), idle('m5', 3)], undefined, { ...M5_FIRST, hold: { beast: 'Ben testing' } }, 'game', false, true)!;
  assert.equal(held.pick.id, 'm5');
  assert.match(held.why, /beast is held \(Ben testing\)/);
  const avoided = pickComputer([idle('beast', 6), idle('m5', 3)], undefined, { avoid: { beast: 'unstable' } }, 'game', false, true)!;
  assert.equal(avoided.pick.id, 'm5');
  assert.match(avoided.why, /beast is avoided \(unstable\)/);
  // Nothing has room at all: no pick, and the line says so.
  assert.equal(pickComputer([full], undefined, {}, 'game', false, true), undefined);
  assert.equal(liveLine([full, { ...idle('m5', 3), live: 3, midTurn: 3 }], undefined, {}), 'No computer has room for Live view work now.');
  assert.equal(liveLine([idle('beast', 6)], undefined, {}), undefined, 'one computer: no line, like preferLine');
});

test('w1600: the capacity block names where the next Live view work goes, with BEAST\'s bench lock when a timed run holds it', () => {
  const beast: Computer = { ...idle('beast', 6), benchLock: { owner: 'BEAST pid 4121 worker 21:04:10 probe A round 2 (/f/ffw/sandboxes/slot4)', since: '2026-10-19T21:04:10.000Z' } };
  const cs = [beast, idle('lothdesktop', 5), idle('m5', 3)];
  const lines = capacityLines(cs, undefined, M5_FIRST);
  assert.match(lines[1], /^- beast: ROOM \d+%: .*; its bench lock is held since 21:04Z \(BEAST pid 4121 .*probe A round 2 .*\): a timed run; agent slot/);
  assert.match(lines[4], /^Next new game-repo work: m5 \(first with room in placement\.prefer/);
  assert.match(lines[5], /^Next Live view work \(game work whose worker streams a Live view, w1600\): beast \(Live view work goes to the first with room in placement\.live \(beast; .*\); its bench lock is held since 21:04Z .*: its worker waits for it before it starts its editor\)\.$/);
  assert.match(lines[6], /^Next urgent release work \(a quick or urgent release, w1639; .*\): beast \(Urgent release work goes to the first with room in placement\.build \(beast > lothdesktop; w1639: "beast, if offline, LothDesktop"\); its bench lock is held since 21:04Z .*: its worker waits for it before it starts its build\); its build runs in beast\/slot1 \(w1668\): start it there when FREE, else anywhere there and build_plan moves it in\.$/);
  assert.match(lines[7], /^Next timed work /);
  assert.match(lines[8], /^Next non-game work/);
  // start_agent's note for Live view work placed elsewhere names BEAST; for other game work, the m5.
  assert.match(placementHint('lothdesktop', cs, undefined, M5_FIRST, undefined, 'game', false, true) ?? '', /^ Note: lothdesktop has \d+% room; the next new Live view work goes to beast \(Live view work goes to/);
  assert.match(placementHint('lothdesktop', cs, undefined, M5_FIRST) ?? '', /the next new game-repo work goes to m5/);
  assert.equal(placementHint('beast', cs, undefined, M5_FIRST, undefined, 'game', false, true), undefined);
});

/**
 * Builds go to BEAST first too (w1606, Ben, 2026-10-20: "when you know builds are coming up, we also prioritize using beast for
 * builds because its faster"), by their own list (placement.build), and a computer a build is coming to is held for new work.
 */
test('w1606: build work goes to placement.build first (beast), falls back when it is held for a coming build, and says so', () => {
  assert.deepEqual(DEFAULT_BUILD, ['beast', 'lothdesktop'], 'w1639, lothsahn: "beast, if offline, LothDesktop"');
  const cs = [idle('beast', 6), idle('lothdesktop', 5), idle('m5', 3)];
  const b = pickComputer(cs, undefined, M5_FIRST, 'game', false, 'build')!;
  assert.equal(b.pick.id, 'beast');
  assert.match(b.why, /^Urgent release work goes to the first with room in placement\.build \(beast > lothdesktop; w1639: "beast, if offline, LothDesktop"\)/);
  assert.equal(pickComputer(cs, undefined, { ...M5_FIRST, build: ['m5'] }, 'game', false, 'build')!.pick.id, 'm5', 'placement.build set: its order wins');
  assert.equal(pickComputer(cs, undefined, { ...M5_FIRST, live: ['lothdesktop'] }, 'game', false, 'build')!.pick.id, 'beast', 'placement.live is the Live views\' list, not the builds\'');
  // A build coming to BEAST holds it (Agents.placement() adds BuildPlans.holds()): new build work goes elsewhere, saying why.
  const held = pickComputer(cs, undefined, { ...M5_FIRST, hold: { beast: 'a build is coming at 05:10Z (0.50.0.112, worker abc; w1606): no new work until it is done' } }, 'game', false, 'build')!;
  assert.equal(held.pick.id, 'lothdesktop', 'the next in placement.build');
  assert.match(held.why, /^Urgent release work goes to the first with room in placement\.build/);
  assert.match(buildLine(cs, undefined, M5_FIRST) ?? '', /^Next urgent release work \(a quick or urgent release, w1639; .*\): beast/);
  assert.match(placementHint('m5', cs, undefined, M5_FIRST, undefined, 'game', false, 'build') ?? '', /the next new urgent release work goes to beast/);
});

/**
 * The spill tiers (w2054). lothsahn, 2026-10-24: "If a priority machine is over 50% full it should send work later down the
 * list for any machine less than 50% full. Once the priority list is all at 50%+ do the same for the overflow list." A
 * computer's load is the larger of its CPU use over the last minute and its agents mid-turn over its cap (loadOf).
 */
const SPILL_PREFS: PlacementPrefs = { prefer: ['beast', 'lothdesktop', 'm5', 'biscuit', 'm3'] };
const at = (id: string, maxAgents: number, midTurn: number, cpuPct?: number): Computer => ({ ...idle(id, maxAgents), live: midTurn, midTurn, ...(cpuPct !== undefined ? { cpuPct } : {}) });

test("w2054: load is the larger of CPU use and agents mid-turn over the cap; CPU unknown is the agents' share", () => {
  assert.equal(SPILL_AT_PCT, 50);
  assert.equal(loadOf(at('beast', 6, 2, 70)), 70, "CPU above the agents' share");
  assert.equal(loadOf(at('beast', 6, 4, 20)), 67, 'agents above CPU: 4 of 6');
  assert.equal(loadOf(at('beast', 6, 1)), 17, 'no CPU report');
  assert.equal(loadText(at('m5', 3, 1, 40)), 'm5 40% (CPU 40%, 1 of 3 agents mid-turn)');
});

test('w2054 tier 1: least loaded preferred computer under 50% load (w10073), spilling past busier ones', () => {
  // All equally calm: prefer order breaks ties (beast first). When beast has higher load, picks least loaded (m5 at 5%).
  const even = [at('beast', 6, 0, 5), at('lothdesktop', 5, 0, 5), at('m5', 3, 0, 5), at('lothlaptop', 2, 0, 3)];
  const a0 = pickComputer(even, undefined, SPILL_PREFS)!;
  assert.equal(a0.pick.id, 'beast');
  assert.match(a0.why, /^first with room in placement\.prefer \(beast > lothdesktop > m5 > biscuit > m3\), under 50% load \(w2054\); loads: beast 5% /);
  const calm = [at('beast', 6, 1, 20), at('lothdesktop', 5, 0, 10), at('m5', 3, 0, 5), at('lothlaptop', 2, 0, 3)];
  const a = pickComputer(calm, undefined, SPILL_PREFS)!;
  assert.equal(a.pick.id, 'm5', 'w10073: balances across preferred computers instead of piling onto beast');
  assert.match(a.why, /^least loaded in placement\.prefer \(beast > lothdesktop > m5 > biscuit > m3\), under 50% load \(w10073\); loads: /);
  // BEAST over 50% by CPU, LothDesktop at exactly 50% by agents (3 of 6: "at or over" is full): the m5, third in the list.
  const busy = [at('beast', 6, 1, 72), at('lothdesktop', 6, 3, 30), at('m5', 3, 1, 20), at('lothlaptop', 2, 0, 3)];
  const b = pickComputer(busy, undefined, SPILL_PREFS)!;
  assert.equal(b.pick.id, 'm5');
  assert.match(b.why, /^spilled past beast, lothdesktop \(at 50% load or more\) to the least loaded in placement\.prefer under 50% \(beast > lothdesktop > m5 > biscuit > m3\) \(w10073, placement\.spillAtPercent\); loads: beast 72% \(CPU 72%, 1 of 6 agents mid-turn\), lothdesktop 50% \(CPU 30%, 3 of 6 agents mid-turn\), m5 33% /);
  // A preferred computer without room is skipped as before, whatever its load: m5 at its cap, so tier 2.
  const noRoom = busy.map((c) => (c.id === 'm5' ? { ...c, midTurn: 3, live: 3 } : c));
  assert.equal(pickComputer(noRoom, undefined, SPILL_PREFS)!.pick.id, 'lothlaptop');
});

test('w2054 tier 2: every preferred computer at 50% or more: the overflow computers under 50%', () => {
  const cs = [at('beast', 6, 3, 60), at('lothdesktop', 5, 3, 40), at('m5', 3, 2, 30), at('biscuit', 2, 1, 55), at('m3', 2, 1, 20), at('lothlaptop', 2, 0, 10)];
  const p = pickComputer(cs, undefined, SPILL_PREFS)!;
  assert.equal(p.pick.id, 'lothlaptop');
  assert.match(p.why, /^every computer in placement\.prefer with room is at 50% load or more \(beast, lothdesktop, m5, biscuit, m3\), so the overflow under 50% \(w2054, placement\.spillAtPercent\): lothlaptop the only one under it; loads: /);
  // An avoided overflow computer is never a spill target: with none other under 50%, tier 3 picks least loaded preferred (m3 50% < biscuit 55%).
  assert.equal(pickComputer(cs, undefined, { ...SPILL_PREFS, avoid: { lothlaptop: 'test' } })!.pick.id, 'm3');
  // A held computer is never picked, whatever its load.
  assert.equal(pickComputer(cs, undefined, { ...SPILL_PREFS, hold: { lothlaptop: 'lothsahn playing' } })!.pick.id, 'm3');
});

test('w2054 tier 3: everything at 50% or more: least loaded in placement.prefer up to real capacity (w10073), then the overflow', () => {
  const cs = [at('beast', 6, 3, 80), at('lothdesktop', 5, 3, 60), at('m5', 3, 2, 50), at('lothlaptop', 2, 1, 60)];
  const p = pickComputer(cs, undefined, SPILL_PREFS)!;
  assert.equal(p.pick.id, 'lothdesktop', 'lothdesktop 60% < m5 67% (2 of 3) < beast 80%');
  assert.match(p.why, /^every computer with room is at 50% load or more, so least loaded in placement\.prefer up to capacity \(w10073\): least loaded in placement\.prefer \(beast > lothdesktop > m5 > biscuit > m3\); loads: /);
  // LothDesktop at its real cap (5 of 5 mid-turn): m5 (67%) before beast (80%), never overflow while preferred has room.
  const full = cs.map((c) => (c.id === 'lothdesktop' ? { ...c, midTurn: 5, live: 5 } : c));
  assert.equal(pickComputer(full, undefined, SPILL_PREFS)!.pick.id, 'm5');
  // Every preferred one at its cap: the overflow, as before.
  const allFull = cs.map((c) => (c.id === 'lothlaptop' ? c : { ...c, midTurn: c.maxAgents, live: c.maxAgents }));
  const o = pickComputer(allFull, undefined, SPILL_PREFS)!;
  assert.equal(o.pick.id, 'lothlaptop');
  assert.match(o.why, /none in placement\.prefer has room; the only one with room/);
});

test('w2054: placement.spillAtPercent moves the threshold; 100 turns the tiers off; bad values fall back to 50', () => {
  const cs = [at('beast', 6, 2, 60), at('lothdesktop', 5, 1, 20), at('lothlaptop', 2, 0, 5)];
  assert.equal(pickComputer(cs, undefined, SPILL_PREFS)!.pick.id, 'lothdesktop', 'default 50: BEAST at 60% spills');
  assert.equal(pickComputer(cs, undefined, { ...SPILL_PREFS, spillAtPercent: 70 })!.pick.id, 'lothdesktop', '70: both under 70%, least loaded (lothdesktop 20% < beast 60%) wins');
  assert.equal(pickComputer(cs, undefined, { ...SPILL_PREFS, spillAtPercent: 15 })!.pick.id, 'lothlaptop', '15: both preferred over it, the overflow at 5% is not');
  const off = pickComputer(cs, undefined, { ...SPILL_PREFS, spillAtPercent: 100 })!;
  assert.equal(off.pick.id, 'beast', '100: the strict order of before w2054');
  assert.equal(off.why, 'first with room in placement.prefer (beast > lothdesktop > m5 > biscuit > m3)');
  for (const bad of [0, 101, Number.NaN]) assert.equal(spillOf({ spillAtPercent: bad }), SPILL_AT_PCT, String(bad));
  // The Capacity block says the rule and each computer's load.
  const lines = capacityLines(cs, undefined, SPILL_PREFS);
  assert.match(lines[0], /^## Capacity \(placement\.prefer first, spilling to the next under 50% load \(placement\.spillAtPercent, w2054\), avoided last/);
  assert.match(lines[1], /^- beast \[preferred #1\]: ROOM \d+%: load 60% \(CPU 60% over the last minute; w2054\); 2 live agents of 6/);
  assert.match(preferLine(cs, undefined, SPILL_PREFS) ?? '', /^Next new game-repo work: lothdesktop \(spilled past beast/);
});

/**
 * w4775: a computer at or over its Unity editor limit has no room for game work (lothdesktop at 11:30Z on 2026-11-19:
 * "Unity editors 4 of 3: OVER LIMIT", RAM 97%, yet w4773 and w4774 were placed there and their editor starts refused at
 * 11:41Z, while m3 had 0 of 1 editors in use). Agent-only work still goes there; an editor up in a free sandbox is one a
 * new worker takes without a new slot.
 */
const LOTH_FULL: Computer = { id: 'lothdesktop', online: true, live: 4, midTurn: 2, maxAgents: 6, sandboxes: 6, maxSandboxes: 8, freeSandboxes: 2, memUsedBytes: 40 * GB, memTotalBytes: 64 * GB, editors: 4, maxEditors: 3, platform: 'win32' };
const M3: Computer = { id: 'm3', online: true, live: 0, midTurn: 0, maxAgents: 3, sandboxes: 1, maxSandboxes: 3, freeSandboxes: 1, memUsedBytes: 10 * GB, memTotalBytes: 36 * GB, editors: 0, maxEditors: 1, platform: 'darwin', noTimedRuns: 'no timed runs on m3' };

test('w4775: a computer at or over its editor limit has no room for game work, and still has room for agent-only work', () => {
  assert.equal(editorsFull(LOTH_FULL), 'Unity editors 4 of 3, over its limit: no editor for new game work');
  assert.equal(editorsFull({ ...LOTH_FULL, editors: 3 }), 'Unity editors 3 of 3: no editor for new game work');
  assert.equal(editorsFull({ ...LOTH_FULL, editors: 2 }), undefined);
  assert.equal(editorsFull({ ...LOTH_FULL, idleEditors: 1 }), undefined, 'an editor up in a free sandbox is taken over, no new slot');
  assert.equal(editorsFull({ ...LOTH_FULL, maxEditors: undefined }), undefined, 'no limit reported: not judged');
  assert.ok(busyReasons(LOTH_FULL).includes('Unity editors 4 of 3, over its limit: no editor for new game work'));
  assert.equal(hasRoom(LOTH_FULL), false);
  assert.equal(hasAgentRoom(LOTH_FULL), true);
  const room = roomNow([LOTH_FULL, M3]);
  assert.deepEqual(room.game, ['m3']);
  assert.deepEqual(room.agent.sort(), ['lothdesktop', 'm3']);
});

test('w4775: new game work goes to the computer with a free editor, the next-work line and the capacity block say so', () => {
  const p = pickComputer([LOTH_FULL, M3], undefined)!;
  assert.equal(p.pick.id, 'm3');
  assert.match(preferLine([LOTH_FULL, M3])!, /^Next new game-repo work: m3 /);
  assert.equal(pickComputer([LOTH_FULL, M3], undefined, {}, 'agent') !== undefined, true);
  const cap = capacityLines([LOTH_FULL, M3]).join('\n');
  assert.match(cap, /lothdesktop[^\n]*Unity editors 4 of 3, over its limit/);
});

test('w4775: timed work waits while the only computer that takes it is at its editor limit (never m3)', () => {
  assert.equal(pickTimed([LOTH_FULL, M3], {}, 'timed'), undefined);
  assert.equal(pickTimed([{ ...LOTH_FULL, editors: 2 }, M3], {}, 'timed')!.pick.id, 'lothdesktop');
});

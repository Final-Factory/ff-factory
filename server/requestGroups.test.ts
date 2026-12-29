// w11771: small related requests done as one job: one worker, one pull request, each member closing on its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkBlocker, WorkItem } from '../shared/types.ts';
import { groupLine } from '../shared/workLabels.ts';
import { describeItem } from './work.ts';
import { AreaIndex, GROUP_MAX, groupBrief, groupExcluded, groupingMode, planGroups, readGrouping, SMALL_BRIEF_CHARS, ungroupLines } from './requestGroups.ts';
import { notDoneReason } from './ledgerRules.ts';
import { planOpenPrs } from './openPrLimit.ts';
import { agentsRoom, BEN, LOTH, putRequests, setup, setupOnMachine, until } from './orchestratorsTestKit.ts';

const FFU = 'Final-Factory/ffu';
const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const item = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({
  id, title: `Request ${id}`, brief: 'Do it.', status: 'queued', priority: 'normal', repo: FFU, keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true,
  createdAt: ago(1000 * MIN - Number(id.slice(1)) * MIN), updatedAt: ago(0), sessionIds: [], overlaps: [], asks: 0, log: [], ...over,
}) as WorkItem;
const gate = (kind: WorkBlocker['kind'], ref: string) => ({ kind, ref, what: `${kind} ${ref}`, at: ago(MIN), by: 'test' }) as WorkBlocker;

/** Sixty requests about other things, so a word or a file has a share to be uncommon in. */
const NOUNS = ['mining', 'turret', 'camera', 'asteroid', 'inventory', 'railgun', 'docking', 'weather', 'audio', 'tutorial', 'economy', 'pathing'];
const filler = (from = 900) => Array.from({ length: 60 }, (_, i) => item(`w${from + i}`, { title: `Tune ${NOUNS[i % 12]} step ${i}`, brief: `Change crates/${NOUNS[i % 12]}/src/m${i}.rs`, status: 'done' }));
const belt = (n: number, over: Partial<WorkItem> = {}) => item(`w${n}`, { title: `Conveyor splitter ${['arrow', 'colour', 'tooltip', 'sound', 'icon', 'label'][n % 6]}`, brief: 'Fix it in crates/ffu-belts/src/splitter.rs', ...over });

test('w11771: requests naming the same uncommon file are one group, of five at most; unrelated ones and other repositories are not', () => {
  const of = [1, 2, 3, 4, 5, 6].map((n) => belt(n));
  const other = item('w7', { title: 'Repaint the skybox nebula', brief: 'crates/ffu-sky/src/nebula.rs' });
  const all = [...of, other];
  const groups = planGroups(all, new AreaIndex([...filler(), ...all]), true);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].members.length, GROUP_MAX);
  assert.ok(!groups[0].members.includes(other));
  assert.match(groups[0].why, /splitter\.rs/);
  const mixed = [belt(1), belt(2, { repo: 'Final-Factory/ff-factory' })];
  assert.deepEqual(planGroups(mixed, new AreaIndex([...filler(), ...mixed]), false), []);
  const people = [belt(1), belt(2, { requestedBy: BEN, requesters: [BEN] })];
  assert.deepEqual(planGroups(people, new AreaIndex([...filler(), ...people]), false), [], 'different people');
  const apart = [belt(1, { groupApart: ['w2'] }), belt(2)];
  assert.deepEqual(planGroups(apart, new AreaIndex([...filler(), ...apart]), false), [], 'split before');
});

test('w11771: a file or words that much of the repository shares group nothing', () => {
  const of = Array.from({ length: 30 }, (_, i) => item(`w${i + 1}`, { title: `Alpha ${NOUNS[i % 12]}${i} thing`, brief: 'See crates/ffu-core/src/sim.rs' }));
  assert.deepEqual(planGroups(of, new AreaIndex([...filler(), ...of]), false), []);
});

test('w11771: every exclusion', () => {
  assert.equal(groupExcluded(belt(1)), undefined);
  assert.equal(groupExcluded(belt(1, { status: 'blocked', blocked: gate('openprs', FFU) })), undefined, 'held by the open pull request limit is what grouping is for');
  const no: [string, Partial<WorkItem>][] = [
    ['urgent', { priority: 'urgent' }],
    ['frantic', { priority: 'frantic' as WorkItem['priority'] }],
    ['a crash', { title: 'Crash when a splitter is placed' }],
    ['a hang', { title: 'Game hangs on the splitter panel' }],
    ['a desync', { title: 'Desync with two splitters' }],
    ['a flaky main', { title: 'Flaky splitter test on main' }],
    ['a broken main', { title: 'main is red: splitter test fails' }],
    ['a large brief', { brief: 'x'.repeat(SMALL_BRIEF_CHARS + 1) }],
    ['a lock', { status: 'blocked', blocked: gate('lock', 'steam-dev') }],
    ['a date', { status: 'blocked', blocked: gate('time', '2027-01-04T00:00:00Z') }],
    ["a person's answer", { status: 'question' }],
    ['another request', { status: 'blocked', blocked: gate('request', 'w5') }],
    ['a date in its words', { brief: 'Not before 2027-01-04. Fix it.' }],
    ["a person's go in its words", { brief: "Do not start until Ben's go." }],
    ['a player', { source: { kind: 'discord-bug' } as WorkItem['source'] }],
    ['started', { status: 'active', sessionIds: ['s1'] }],
    ['closed', { status: 'done' }],
    ['a report', { report: { kind: 'investigation', by: 'lothsahn', at: ago(0) } as unknown as WorkItem['report'] }],
    ['a pinned computer', { machinePin: { machine: 'beast' } as unknown as WorkItem['machinePin'] }],
  ];
  for (const [what, over] of no) assert.ok(groupExcluded(belt(1, over)), what);
  assert.ok(groupExcluded(belt(1), { fixesTrunk: () => true }), 'fixes the trunk');
  for (const brief of [
    'The splitter test fails on every run: main is red since this morning.',
    `${'The arrow is drawn too low. '.repeat(20)}With two players the host and client desync here.`,
    'This is urgent: players hit it now.',
    'Ben has to say which colour first.',
    'Place it twice and the game crashes.',
  ]) assert.ok(groupExcluded(belt(1, { brief })), brief.slice(-60));
  for (const brief of ['The belt immediately stops, as in FF1. No crash is known.', 'The player has to choose a colour first.']) assert.equal(groupExcluded(belt(1, { brief })), undefined, brief);
  for (const title of ['Show the release date on the splitter card', 'Splitter panel: step 2 text is cut off', 'Copy all belts to the clipboard', 'Review button is misaligned', 'Plan view tooltip is misaligned', 'Upload icon is blurry'])
    assert.equal(groupExcluded(belt(1, { title })), undefined, title);
  for (const title of ['Design a splitter', 'Splitter: design the panel', 'Belts: spec for lanes', 'Measure belt throughput', 'Review the belt code', 'Release 0.9.2', 'Port all belts', 'Belt refactor', 'Investigate slow belts', 'Belts, part 2'])
    assert.ok(groupExcluded(belt(1, { title })), title);
  assert.ok(groupExcluded(belt(1, { ledgerRead: { by: 'lothsahn', at: ago(0) } })), 'allowed the ledger, which the others are not');
  assert.ok(groupExcluded(belt(1), { waitedOn: () => true }), 'others wait on it');
  assert.ok(groupExcluded(belt(1), { underWay: () => true }), 'its start is under way');
});

test('w11771: the setting is off, propose or auto; unset proposes', () => {
  assert.equal(groupingMode(undefined), 'propose');
  assert.equal(readGrouping('off'), 'off');
  assert.throws(() => readGrouping('yes'), /placement\.grouping is one of off, propose, auto/);
});

test('w11771: the brief asks one pull request, a line and a DONE for each, and UNGROUP is read from a report', () => {
  const g = { id: 'g1', state: 'confirmed' as const, members: ['w1', 'w2'], lead: 'w1', why: 'both change splitter.rs', repo: FFU, at: ago(0), by: 'dispatcher' };
  const brief = groupBrief(g, [belt(1), belt(2)]);
  for (const re of [/`Request: w1`/, /`Request: w2`/, /ONE pull request/, /DONE: <id>/, /UNGROUP: <id>/]) assert.match(brief, re);
  assert.deepEqual(ungroupLines('w1 is done.\n\nUNGROUP: w2: it needs a sim change; branch w2-colour\nDONE: w1'), [{ id: 'w2', why: 'it needs a sim change; branch w2-colour' }]);
  assert.match(groupLine({ id: 'w2', group: g }), /Grouped \(g1\) with w1: both change splitter\.rs; starts with w1/);
});

test('w11771: a started group is one pull request to come for the open pull request limit', () => {
  const g = { id: 'g1', state: 'started' as const, members: ['w1', 'w2', 'w3'], lead: 'w1', why: 'x', repo: FFU, at: ago(0), by: 'dispatcher' };
  const of = [1, 2, 3].map((n) => belt(n, { status: 'active', sessionIds: ['s1'], links: { s1: { at: ago(MIN) } } as unknown as WorkItem['links'], group: g }));
  const p = planOpenPrs({ key: FFU.toLowerCase(), limit: { repo: FFU, limit: 25 }, now: NOW, of: [...of, belt(4)], count: { at: ago(MIN), open: 23, newest: 3000 }, candidates: [belt(4)], underWay: () => false, turns: new Map(), last: new Map() });
  assert.equal(p.room, 1);
});

test('w11771: a member no worker named in the merged pull request is not closed by it', () => {
  const g = { id: 'g1', state: 'started' as const, members: ['w1', 'w2'], lead: 'w1', why: 'x', repo: FFU, at: ago(0), by: 'dispatcher' };
  assert.ok(notDoneReason(belt(2, { group: g, status: 'active' }), []));
});

// ---------------------------------------------------------------- the ledger

/** The orchestrators on a clock the test moves, with the belt requests of `ns` queued among the filler. */
function ledger(t: Parameters<typeof setup>[0], ns: number[], mode?: 'off' | 'propose' | 'auto') {
  const e = setup(t, { autoDispatch: 'live' });
  const clock = { now: NOW };
  (e.o as unknown as { now: () => Date }).now = () => new Date(clock.now);
  const placed: string[] = [];
  const told: string[] = [];
  (e.o as unknown as { d: { autoAssessAndRun?: unknown } }).d.autoAssessAndRun = async (w: WorkItem) => (placed.push(w.id), 'handled');
  (e.o as unknown as { toDispatcher: (s: string) => boolean }).toDispatcher = (s) => (told.push(s), true);
  if (mode) e.cfg.placement = { grouping: mode };
  putRequests(e.store, [...filler(), ...ns.map((n) => belt(n, { queuedFor: { at: ago(MIN) } }))]);
  const w = (n: number) => e.store.work.get(`w${n}`)!;
  const edit = (n: number, over: Partial<WorkItem>) => e.store.putWork({ ...w(n), ...over });
  return { ...e, clock, placed, told, w, edit };
}

test('w11771: propose: the dispatcher is told once with each member and why; nothing is held', (t) => {
  const e = ledger(t, [1, 2, 3]);
  e.o.groupPass();
  assert.deepEqual([1, 2, 3].map((n) => [e.w(n).status, e.w(n).group?.state]), Array(3).fill(['queued', 'proposed']));
  assert.equal(e.told.length, 1);
  assert.match(e.told[0], /w1, w2, w3 \(.*splitter\.rs/);
  e.clock.now += 40 * MIN;
  e.o.groupPass();
  assert.equal(e.told.length, 1);
  assert.match(describeItem(e.w(2), (id) => id), /Group proposed \(g1\) with w1, w3/);
});

test('w11771: requests the dispatcher was told of are not proposed again in another mix', (t) => {
  const e = ledger(t, [1, 2]);
  e.o.groupPass();
  assert.equal(e.told.length, 1);
  putRequests(e.store, [belt(3, { queuedFor: { at: ago(MIN) } })]);
  for (let i = 0; i < 20; i++) {
    e.clock.now += 40 * MIN;
    e.o.groupPass();
  }
  assert.equal(e.told.length, 1);
  assert.deepEqual([e.w(1).group?.members, e.w(3).group], [['w1', 'w2'], undefined]);
});

test('w11771: requests queued for different computers are no group; a group goes where its members need', (t) => {
  const e = ledger(t, [1, 2, 3]);
  e.edit(2, { queuedFor: { at: ago(MIN), needs: ['mac'] } });
  e.o.groupPass();
  assert.deepEqual(e.w(1).group?.members, ['w1', 'w3']);
  assert.throws(() => e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2'], why: 'x y z' }), /different ones \(w1: any, w2: mac\)/);
});

test('w11771: a member queued past the group gate leaves the group, which goes on', (t) => {
  const e = ledger(t, [1, 2, 3]);
  e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2', 'w3'], why: 'one panel' });
  e.o.decide({ id: 'w2', action: 'queue', note: 'no room', override_gate: 'lothsahn: start w2 now' } as Parameters<typeof e.o.decide>[0]);
  assert.deepEqual(e.o.groupToStart(e.w(2)).map((w) => w.id), ['w2'], 'by itself, never as if it led');
  e.o.groupPass();
  assert.deepEqual([e.w(2).group, e.w(2).status, e.w(1).group?.members], [undefined, 'queued', ['w1', 'w3']]);
});

test('w11771: a lead that no longer fits starts alone, also before the minute pass has seen it', (t) => {
  const e = ledger(t, [1, 2, 3]);
  e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2', 'w3'], why: 'one panel' });
  e.edit(1, { priority: 'urgent' });
  assert.deepEqual(e.o.groupToStart(e.w(1)).map((w) => w.id), ['w1']);
  assert.deepEqual([e.w(1).group, e.w(2).group?.members, e.w(2).status], [undefined, ['w2', 'w3'], 'queued']);
});

test('w11771: confirm: the others wait for the lead; one raised to urgent leaves and starts alone', (t) => {
  const e = ledger(t, [1, 2, 3]);
  e.o.groupPass();
  assert.match(e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2', 'w3'], why: 'one panel, one file' }), /w1 leads/);
  assert.deepEqual([1, 2, 3].map((n) => e.w(n).status), ['queued', 'blocked', 'blocked']);
  assert.match(e.o.gateProblem(e.w(2)) ?? '', /one job with w1/);
  e.edit(3, { priority: 'urgent' });
  e.o.groupPass();
  assert.deepEqual([e.w(3).status, e.w(3).group, e.w(2).group?.members], ['queued', undefined, ['w1', 'w2']]);
  e.o.groupPass();
  assert.equal(e.w(2).status, 'blocked');
});

test('w11771: the lead raised to urgent hands the lead on; a pair left with one is no group', (t) => {
  const e = ledger(t, [1, 2, 3]);
  e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2', 'w3'], why: 'one panel' });
  e.edit(1, { priority: 'urgent' });
  e.o.groupPass();
  assert.deepEqual([e.w(2).status, e.w(3).status, e.w(3).blocked?.ref], ['queued', 'blocked', 'w2']);
  e.edit(2, { status: 'cancelled' });
  e.o.groupPass();
  assert.deepEqual([e.w(3).status, e.w(3).group], ['queued', undefined]);
});

test('w11771: confirm refuses what may not be grouped, naming it', (t) => {
  const e = ledger(t, [1, 2, 3]);
  e.edit(2, { priority: 'urgent' });
  assert.throws(() => e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2'], why: 'x y z' }), /w2 is not grouped/);
  e.edit(3, { requestedBy: BEN, requesters: [BEN] });
  assert.throws(() => e.o.groupWork({ action: 'confirm', ids: ['w1', 'w3'], why: 'x y z' }), /the same people/);
  assert.throws(() => e.o.groupWork({ action: 'confirm', ids: ['w1'], why: 'x y z' }), /2 to 5/);
});

test('w11771: split before the start: the member starts alone with its brief, and is not proposed with them again', (t) => {
  const e = ledger(t, [1, 2, 3]);
  e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2', 'w3'], why: 'one panel' });
  const brief = e.w(2).brief;
  e.o.groupWork({ action: 'split', ids: ['w2'], why: 'another crate' });
  assert.deepEqual([e.w(2).status, e.w(2).group, e.w(2).brief, e.w(2).queuedFor !== undefined], ['queued', undefined, brief, true]);
  e.clock.now += 10 * MIN;
  e.o.groupPass();
  assert.ok(!e.w(2).group);
  assert.deepEqual(e.w(1).group?.members, ['w1', 'w3']);
});

test('w11771: off: nothing is proposed, confirmed groups are undone and every member is queued again', (t) => {
  const e = ledger(t, [1, 2, 3]);
  e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2', 'w3'], why: 'one panel' });
  e.cfg.placement = { grouping: 'off' };
  e.o.groupPass();
  assert.deepEqual([1, 2, 3].map((n) => [e.w(n).status, e.w(n).group]), Array(3).fill(['queued', undefined]));
  assert.throws(() => e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2'], why: 'x y z' }), /switched off/);
  assert.equal(e.told.length, 0);
});

/** `ledger` with computers to pin to, and w1 to w3 confirmed as one job. */
function pinLedger(t: Parameters<typeof setup>[0]) {
  const e = ledger(t, [1, 2, 3]);
  (e.o as unknown as { machineIds: () => string[] }).machineIds = () => ['laptop', 'desk'];
  e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2', 'w3'], why: 'one panel' });
  const pins = () => [1, 2, 3].map((n) => e.w(n).machinePin?.ids.join());
  const members = () => [1, 2, 3].map((n) => e.w(n).group?.members.join());
  const pin = (n: number, on: string, note = 'its screen') => e.o.decide({ id: `w${n}`, pin: on, note } as Parameters<typeof e.o.decide>[0]);
  return { ...e, pins, members, pin };
}
const WHOLE = Array(3).fill('w1,w2,w3');

for (const n of [1, 2]) test(`w11771: a pin on ${n === 1 ? 'the lead' : 'a member that waits'} of a confirmed group pins the whole group, which stays one job`, (t) => {
  const e = pinLedger(t);
  assert.match(e.pin(n, 'laptop', 'lothsahn: start group g1 (w1, w2, w3) on the laptop'), /one job \(group g1\), so all of them are pinned to laptop/);
  e.o.groupPass();
  assert.deepEqual([e.pins(), e.members()], [Array(3).fill('laptop'), WHOLE]);
  assert.deepEqual([e.w(1).queuedFor?.needs, e.w(2).groupHeld?.needs, e.w(3).status], [['laptop'], ['laptop'], 'blocked']);
  for (const m of [1, 2, 3]) {
    assert.ok(e.w(m).log.some((l) => /pinned to laptop by the dispatcher with its whole group g1/.test(l)), `w${m} says so`);
    assert.ok(!e.w(m).log.some((l) => /left group/.test(l)));
  }
  assert.deepEqual(e.o.groupToStart(e.w(1)).map((w) => w.id), ['w1', 'w2', 'w3']);
});

test('w11771: lifting the pin of one lifts it for the group, which stays one job', (t) => {
  const e = pinLedger(t);
  e.pin(2, 'laptop');
  assert.match(e.pin(3, 'none'), /none of them is pinned now/);
  e.o.groupPass();
  assert.deepEqual([e.pins(), e.members(), e.w(1).queuedFor?.needs, e.w(2).groupHeld?.needs], [Array(3).fill(undefined), WHOLE, undefined, undefined]);
  assert.equal(e.o.groupToStart(e.w(1)).length, 3);
});

test('w11771: a pin another member cannot follow is refused and changes nothing', (t) => {
  const e = pinLedger(t);
  e.edit(3, { constraints: 'Must run on desk.' });
  assert.throws(() => e.pin(1, 'laptop'), /w3 cannot go to laptop: it must run on desk .*None of them is pinned.*group_work split/);
  assert.deepEqual([e.pins(), e.members()], [Array(3).fill(undefined), WHOLE]);
});

test("w11771: a person's computer for the lead, given with its start, takes the group along", (t) => {
  const e = pinLedger(t);
  e.o.pinByPerson(e.w(1), 'laptop', 'lothsahn: start these on the laptop');
  assert.deepEqual(e.o.groupToStart(e.w(1)).map((w) => w.id), ['w1', 'w2', 'w3']);
  assert.deepEqual(e.pins(), Array(3).fill('laptop'));
});

test("w11771: a person's computer for the start of a pinned group moves the whole group's pin, or is refused", (t) => {
  const e = pinLedger(t);
  e.pin(2, 'laptop');
  e.o.pinByPerson(e.w(1), 'desk', 'lothsahn: these on the desk computer');
  assert.deepEqual(e.o.groupToStart(e.w(1)).map((w) => w.id), ['w1', 'w2', 'w3']);
  assert.deepEqual(e.pins(), Array(3).fill('desk'));
  e.edit(3, { constraints: 'Must run on desk.' });
  assert.throws(() => e.o.pinByPerson(e.w(1), 'laptop', 'lothsahn: on the laptop'), /w3 cannot go to laptop/);
  assert.deepEqual(e.pins(), Array(3).fill('desk'));
});

test('w11771: a started group is pinned as one, by the dispatcher or by a person', (t) => {
  const e = pinLedger(t);
  for (const n of [1, 2, 3]) e.edit(n, { status: 'active', group: { ...e.w(n).group!, state: 'started' } });
  e.pin(2, 'laptop');
  assert.deepEqual(e.pins(), Array(3).fill('laptop'));
  e.o.pinByPerson(e.w(3), 'desk', 'lothsahn: move it to the desk computer');
  assert.deepEqual(e.pins(), Array(3).fill('desk'));
});

test('w11771: a decision refused after its pin says the group is pinned; one started alone is pinned alone', (t) => {
  const e = pinLedger(t);
  const queue = (over: object) => e.o.decide({ id: 'w2', action: 'queue', pin: 'laptop', note: 'its screen', ...over } as Parameters<typeof e.o.decide>[0]);
  assert.throws(() => queue({}), /one job with w1.*The pin was done: w2, w1, w3 are one job/);
  assert.deepEqual(e.pins(), Array(3).fill('laptop'));
  const f = pinLedger(t);
  f.o.decide({ id: 'w2', action: 'queue', pin: 'laptop', note: 'its screen', override_gate: 'lothsahn: start w2 now' } as Parameters<typeof f.o.decide>[0]);
  f.o.groupPass();
  assert.deepEqual([f.pins(), f.w(2).group, f.w(1).group?.members], [[undefined, 'laptop', undefined], undefined, ['w1', 'w3']]);
});

test('w11771: a member that leaves for another reason neither gives nor takes a pin', (t) => {
  const e = pinLedger(t);
  e.edit(1, { constraints: 'Must run on laptop.' });
  e.edit(3, { priority: 'urgent' });
  e.o.groupPass();
  assert.deepEqual([e.pins(), e.w(3).group], [['laptop', 'laptop', undefined], undefined]);
  const f = pinLedger(t);
  f.edit(1, { constraints: 'Must run on laptop.', priority: 'urgent' });
  f.o.groupPass();
  assert.deepEqual([f.pins(), f.w(2).group?.members], [Array(3).fill(undefined), ['w2', 'w3']]);
});

test("w11771: a member's own constraints pin the group at the next look; one that names another computer leaves", (t) => {
  const e = pinLedger(t);
  e.edit(2, { constraints: 'Must run on laptop.' });
  e.o.groupPass();
  assert.deepEqual([e.pins(), e.members()], [Array(3).fill('laptop'), WHOLE]);
  const f = pinLedger(t);
  f.edit(1, { constraints: 'Must run on laptop.' });
  f.edit(3, { constraints: 'Must run on desk.' });
  f.o.groupPass();
  assert.deepEqual([f.w(3).group, f.w(1).group?.members, f.w(2).machinePin?.ids], [undefined, ['w1', 'w2'], ['laptop']]);
  assert.ok(f.w(3).log.some((l) => /left group g1: it is pinned to desk, and w1 to laptop/.test(l)));
});

test('w11771: when the lead starts elsewhere, a member that must run on another computer is not brought along', (t) => {
  const e = pinLedger(t);
  e.edit(3, { constraints: 'Must run on desk.' });
  assert.deepEqual(e.o.groupToStart(e.w(1)).map((w) => w.id), ['w1', 'w2']);
  assert.deepEqual(e.pins(), Array(3).fill(undefined));
});

test('w11771: requests pinned to one same computer may be confirmed as a group; a pin on only some is refused', (t) => {
  const e = ledger(t, [1, 2]);
  (e.o as unknown as { machineIds: () => string[] }).machineIds = () => ['laptop', 'desk'];
  const pin = (n: number) => e.o.decide({ id: `w${n}`, pin: 'laptop', note: 'its screen' } as Parameters<typeof e.o.decide>[0]);
  const confirm = () => e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2'], why: 'one panel' });
  pin(1);
  assert.throws(confirm, /w2 is not grouped: w1 is pinned to laptop, and it is not.*decide_work pin/);
  pin(2);
  assert.match(confirm(), /w1, w2 are one job/);
  e.o.groupPass();
  assert.deepEqual([e.w(1).group?.state, e.w(2).group?.state], ['confirmed', 'confirmed']);
});

test('w11771: a pinned member that leaves for another reason takes only itself out; the others stay one job, unpinned', (t) => {
  const e = pinLedger(t);
  e.o.pinByPerson(e.w(3), 'desk', 'lothsahn: w3 on the desk computer');
  e.edit(3, { priority: 'urgent' });
  e.o.groupPass();
  assert.deepEqual([e.w(3).group, e.w(1).group?.members, e.w(2).group?.state], [undefined, ['w1', 'w2'], 'confirmed']);
  assert.deepEqual(e.pins(), [undefined, undefined, 'desk']);
});

test('w11771: override_gate without a start does not make a pin the member\'s own: the group moves, and is unpinned, together', (t) => {
  const e = pinLedger(t);
  e.pin(1, 'desk');
  const over = (pin: string) => e.o.decide({ id: 'w2', pin, note: 'its screen', override_gate: 'lothsahn: w2 on the laptop' } as Parameters<typeof e.o.decide>[0]);
  assert.match(over('laptop'), /all of them are pinned to laptop/);
  e.o.groupPass();
  assert.deepEqual([e.pins(), e.members()], [Array(3).fill('laptop'), WHOLE]);
  assert.match(over('none'), /none of them is pinned now/);
  e.o.groupPass();
  assert.deepEqual([e.pins(), e.members()], [Array(3).fill(undefined), WHOLE]);
});

test('w11771: a member queued past the gate is pinned alone, also before the minute pass has seen it', (t) => {
  const e = pinLedger(t);
  e.o.decide({ id: 'w2', action: 'queue', note: 'no room', override_gate: 'lothsahn: start w2 now' } as Parameters<typeof e.o.decide>[0]);
  e.pin(2, 'laptop');
  assert.deepEqual(e.pins(), [undefined, 'laptop', undefined]);
  e.o.groupPass();
  assert.deepEqual([e.pins(), e.w(1).group?.members], [[undefined, 'laptop', undefined], ['w1', 'w3']]);
});

test('w11771: a split member keeps the pin it had and goes on alone; the group keeps its own', (t) => {
  const e = pinLedger(t);
  e.pin(1, 'laptop');
  e.o.groupWork({ action: 'split', ids: ['w3'], why: 'another crate' });
  assert.deepEqual([e.w(3).status, e.w(3).queuedFor?.needs, e.w(1).group?.members], ['queued', ['laptop'], ['w1', 'w2']]);
  e.pin(3, 'none');
  assert.deepEqual(e.pins(), ['laptop', 'laptop', undefined]);
});

test('w11771: auto confirms without the dispatcher', (t) => {
  const e = ledger(t, [1, 2], 'auto');
  e.o.groupPass();
  assert.deepEqual([e.w(1).group?.state, e.w(2).blocked?.kind], ['confirmed', 'group']);
  assert.equal(e.told.length, 0);
});

test('w11771: "Start now" takes one member out and starts it alone', (t) => {
  const e = ledger(t, [1, 2, 3]);
  e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2', 'w3'], why: 'one panel' });
  e.o.bumpWork('w2', LOTH);
  assert.notEqual(e.w(2).status, 'blocked');
  assert.deepEqual([e.w(2).group, e.w(1).group?.members], [undefined, ['w1', 'w3']]);
});

// ---------------------------------------------------------------- a real start

/** w1, w2 and w3 of one repository, grouped and started by start_agent on the lead. */
async function startedGroup(t: Parameters<typeof setupOnMachine>[0]) {
  const e = await setupOnMachine(t);
  agentsRoom(e.agents, ['pc']);
  putRequests(e.store, [1, 2, 3].map((n) => ({ id: `w${n}`, title: `Splitter ${['arrow', 'colour', 'tooltip'][n - 1]}`, brief: `BRIEF-${n}`, repo: 'Final-Factory/FinalFactory', status: 'queued' as const, queuedFor: { at: new Date().toISOString() } })));
  const g = await e.call(e.dispatcher().info, 'group_work', { action: 'confirm', ids: ['w1', 'w2', 'w3'], why: 'one panel' });
  assert.equal(g.isError, false, g.text);
  const alone = await e.call(e.dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'two', work_id: 'w2' });
  assert.match(alone.text, /one job with w1/);
  const r = await e.call(e.dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'one', work_id: 'w1' });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /w1, w2, w3 as one job/);
  const w = (n: number) => e.store.work.get(`w${n}`)!;
  const sid = w(1).sessionIds.at(-1)!;
  await until('its first turn', () => e.sessions.get(sid).info.status === 'idle');
  return { ...e, w, sid };
}

test('w11771: one start gives the worker every brief and links every member', async (t) => {
  const e = await startedGroup(t);
  for (const n of [1, 2, 3]) {
    assert.deepEqual([e.w(n).status, e.w(n).group?.state, e.w(n).sessionIds.includes(e.sid)], ['active', 'started', true], `w${n}`);
    assert.equal(e.w(n).blocked, undefined);
  }
  const said = JSON.stringify(e.store.readTranscript(e.sid));
  for (const re of [/BRIEF-1/, /BRIEF-2/, /BRIEF-3/, /`Request: w3`/, /ONE pull request/]) assert.match(said, re);
});

test('w11771: members close one by one, each on its own DONE', async (t) => {
  const e = await startedGroup(t);
  e.o.workerTurnEnded(e.sessions.get(e.sid).info, 'w1 is verified.\n\nDONE: w1\nLearned: nothing new');
  assert.deepEqual([1, 2, 3].map((n) => e.w(n).status), ['done', 'active', 'active']);
  e.o.workerTurnEnded(e.sessions.get(e.sid).info, 'w3 is verified.\n\nDONE: w3\nLearned: nothing new\nw2: still open: its test');
  assert.deepEqual([1, 2, 3].map((n) => e.w(n).status), ['done', 'active', 'done']);
});

test('w11771: a member its worker gives back is queued with what was done, and the others go on to close', async (t) => {
  const e = await startedGroup(t);
  for (const n of [1, 2, 3]) e.store.putWork({ ...e.w(n), prs: [{ repo: FFU, number: 77, state: 'open', url: 'https://github.com/Final-Factory/ffu/pull/77', head: 'w1-splitter', via: 'request' } as unknown as NonNullable<WorkItem['prs']>[number]] });
  e.o.workerTurnEnded(e.sessions.get(e.sid).info, 'w2 needs a sim change.\n\nUNGROUP: w2: needs a sim change; branch w2-colour\nw1: still open: CI\nw3: still open: CI');
  assert.equal(e.w(2).group, undefined);
  assert.ok(['new', 'queued'].includes(e.w(2).status), e.w(2).status);
  assert.equal(e.w(2).brief, 'BRIEF-2');
  assert.match(e.w(2).notes!.at(-1)!.text, /pull\/77 \(branch w1-splitter\).*w2-colour/s);
  assert.equal(e.w(2).prs?.length ?? 0, 0, 'the shared pull request no longer closes it');
  assert.deepEqual([e.w(1).status, e.w(3).status, e.w(1).group?.members], ['active', 'active', ['w1', 'w3']]);
});

test('w11771: the dispatcher splits a started member: its worker is told to stop on it and keeps the rest', async (t) => {
  const e = await startedGroup(t);
  const sent: string[] = [];
  const real = e.sessions.send.bind(e.sessions);
  e.sessions.send = ((id: string, s: string, ...rest: unknown[]) => (id === e.sid && sent.push(s), (real as (...a: unknown[]) => unknown)(id, s, ...rest))) as typeof e.sessions.send;
  const r = await e.call(e.dispatcher().info, 'group_work', { action: 'split', ids: ['w3'], why: 'another system' });
  assert.equal(r.isError, false, r.text);
  assert.match(sent.join('\n'), /w3 .* is split off your job/);
  assert.deepEqual([e.w(3).group, e.w(1).status, e.w(2).status], [undefined, 'active', 'active']);
  assert.match(e.w(3).notes!.at(-1)!.text, new RegExp(e.sid));
  e.store.putWork({ ...e.w(1), status: 'done' });
  assert.match((await e.call(e.dispatcher().info, 'group_work', { action: 'split', ids: ['w1'], why: 'too late' })).text, /done already/);
});

test('w11771: a member started past its gate on a person\'s word starts alone, and the others stay a group', async (t) => {
  const e = await setupOnMachine(t);
  agentsRoom(e.agents, ['pc']);
  putRequests(e.store, [1, 2, 3].map((n) => ({ id: `w${n}`, title: `Splitter ${['arrow', 'colour', 'tooltip'][n - 1]}`, brief: `BRIEF-${n}`, repo: 'Final-Factory/FinalFactory', status: 'queued' as const, queuedFor: { at: new Date().toISOString() } })));
  await e.call(e.dispatcher().info, 'group_work', { action: 'confirm', ids: ['w1', 'w2', 'w3'], why: 'one panel' });
  const r = await e.call(e.dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'two', work_id: 'w2', override_gate: 'Ben: start w2 now' });
  assert.equal(r.isError, false, r.text);
  assert.doesNotMatch(r.text, /as one job/);
  const w = (n: number) => e.store.work.get(`w${n}`)!;
  assert.deepEqual([w(2).status, w(2).group, w(1).sessionIds.length, w(1).group?.state, w(1).group?.members], ['active', undefined, 0, 'confirmed', ['w1', 'w3']]);
  const said = JSON.stringify(e.store.readTranscript(w(2).sessionIds.at(-1)!));
  assert.doesNotMatch(said, /BRIEF-1|ONE pull request/);
  await until('its first turn', () => e.sessions.get(w(2).sessionIds.at(-1)!).info.status === 'idle');
});

test('w11771: a group handed back from its worker starts again as one, on one start_agent for any of them', async (t) => {
  const e = await startedGroup(t);
  const told: string[] = [];
  e.o.toDispatcher = ((s: string) => told.push(s) > 0) as typeof e.o.toDispatcher;
  const info = e.sessions.get(e.sid).info;
  e.sessions.get(e.sid).stop();
  for (const n of [1, 2, 3]) e.o.handBack(e.w(n), info, { machine: 'pc', sandbox: 'alpha', branch: 'w1-splitter', why: 'paused', note: `HALF-${n}`, how: 'a test', siblingIds: ['w1', 'w2', 'w3'] });
  assert.match(told[0], /one job with w2, w3 .*one start_agent/);
  await until('the sandbox is free', () => !e.sessions.get(e.sid).live);
  let got: { prompt: string; attachments?: { id: string }[] } | undefined;
  const agents = e.agents as unknown as { startWorker: (a: { prompt: string }) => unknown; attachmentsFor: (ids: unknown, w?: WorkItem) => { id: string }[] };
  const real = agents.startWorker.bind(agents);
  // Each member's own files go with the start; the harness has no attachment store, so they are only looked at.
  agents.attachmentsFor = (_ids, w) => (w ? [{ id: `att_${w.id}` }] : []);
  agents.startWorker = (a) => ((got = a), real({ ...a, attachments: [] } as typeof a));
  const r = await e.call(e.dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Carry on', title: 'again', work_id: 'w2', extra_agent: true });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /w2, w1, w3 as one job/);
  const next = e.w(2).sessionIds.at(-1)!;
  assert.notEqual(next, e.sid);
  for (const n of [1, 2, 3]) assert.deepEqual([e.w(n).status, e.w(n).sessionIds.at(-1), e.w(n).group?.members], ['active', next, ['w1', 'w2', 'w3']], `w${n}`);
  for (const re of [/BRIEF-1/, /BRIEF-3/, /HALF-1/, /HALF-2/, /HALF-3/, /may have begun/]) assert.match(got!.prompt, re);
  assert.deepEqual(got!.attachments!.map((a) => a.id).sort(), ['att_w1', 'att_w2', 'att_w3']);
  assert.deepEqual(e.o.groupToStart(e.w(1)).map((w) => w.id), ['w1'], 'with a worker on it, nobody is brought twice');
  await until('its first turn', () => e.sessions.get(next).info.status === 'idle');
});

test('w11771: the wait a member carried for the whole worker stays when that member leaves', async (t) => {
  const e = await startedGroup(t);
  const ci = { kind: 'prs', ref: 'ci:Final-Factory/FinalFactory#77', what: 'CI on #77', at: new Date().toISOString(), by: `worker ${e.sid}`, setBy: e.sid } as unknown as WorkBlocker;
  e.store.putWork({ ...e.w(3), status: 'blocked', blocked: ci });
  e.o.workerTurnEnded(e.sessions.get(e.sid).info, 'Example:\n```\nUNGROUP: w2: only quoted\n```\nUNGROUP: w3: it grew\nDONE: w1\nLearned: nothing new\nw2: still open: blocked on CI');
  assert.equal(e.w(3).group, undefined);
  assert.equal(e.w(3).blocked, undefined);
  assert.ok(e.w(2).group, 'a quoted line splits nothing');
  assert.deepEqual([e.w(1).status, e.w(2).status, e.w(2).blocked?.ref], ['done', 'blocked', 'ci:Final-Factory/FinalFactory#77']);
});

test('w11771: a split that is refused for one id changes none', async (t) => {
  const e = await startedGroup(t);
  e.store.putWork({ ...e.w(1), status: 'done' });
  const r = await e.call(e.dispatcher().info, 'group_work', { action: 'split', ids: ['w3', 'w1'], why: 'another system' });
  assert.match(r.text, /done already/);
  assert.deepEqual([e.w(3).status, e.w(3).group?.members], ['active', ['w1', 'w2', 'w3']]);
});

test('w11771: a lead much like its mates starts by itself: they are no duplicates to judge', async (t) => {
  const e = await setupOnMachine(t);
  agentsRoom(e.agents, ['pc']);
  putRequests(e.store, [1, 2].map((n) => ({
    id: `w${n}`, title: `Splitter ${['arrow', 'colour'][n - 1]}`, brief: `BRIEF-${n}`, repo: 'Final-Factory/FinalFactory', status: 'queued' as const, queuedFor: { at: new Date().toISOString() },
    overlaps: [{ kind: 'work', ref: `w${3 - n}`, title: 'Splitter', status: 'queued', score: 0.95, shared: ['splitter'] }] as unknown as WorkItem['overlaps'],
  })));
  e.cfg.orchestrator.autoDispatch = 'live';
  assert.equal(e.agents.assessAutoDispatch(e.store.work.get('w1')!, 'capacity_freed'), 'wake_model', 'ungrouped, a likely duplicate is for the dispatcher');
  await e.call(e.dispatcher().info, 'group_work', { action: 'confirm', ids: ['w1', 'w2'], why: 'one panel' });
  assert.equal(typeof e.agents.assessAutoDispatch(e.store.work.get('w1')!, 'capacity_freed'), 'function');
});

test('w11771: a request raised to urgent by what waits on it (w11770) is not grouped', () => {
  const of = [belt(1), belt(2)];
  assert.equal(groupExcluded(of[0]), undefined);
  assert.match(groupExcluded({ ...of[0], raised: { to: 'urgent', by: 'w9' } } as WorkItem) ?? '', /urgent/);
});

test('w11771: confirming ffu_build on the lead does not split a group that already builds FFU; marking it non-build does', (t) => {
  const e = ledger(t, [1, 2]);
  e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2'], why: 'same station_middle.rs functions' });
  e.edit(1, { status: 'new', queuedFor: undefined });
  e.o.decide({ id: 'w1', action: 'queue', ffu_build: true, window: false, timed: false, note: 'FFU code fix' } as Parameters<typeof e.o.decide>[0]);
  assert.deepEqual(e.o.groupToStart(e.w(1), 'lothlaptop').map((w) => w.id), ['w1', 'w2']);
  assert.ok(!e.w(2).log.some((l) => /left group/.test(l)));
  e.o.decide({ id: 'w1', ffu_build: false, note: 'docs only' } as Parameters<typeof e.o.decide>[0]);
  assert.deepEqual(e.o.groupToStart(e.w(1), 'lothlaptop').map((w) => w.id), ['w1']);
  assert.ok(e.w(2).log.some((l) => /left group g1: it now differs/.test(l)));
});

test('w11771: widening the lead\'s queued machines does not split the group on start; a hard needs_only restriction still holds', (t) => {
  const e = ledger(t, [1, 2]);
  for (const n of [1, 2]) e.edit(n, { queuedFor: { at: ago(MIN), needs: ['beast', 'm3'] } });
  e.o.groupWork({ action: 'confirm', ids: ['w1', 'w2'], why: 'same file' });
  e.edit(1, { queuedFor: { at: ago(MIN), needs: ['beast', 'lothlaptop', 'm3'] } });
  assert.deepEqual(e.o.groupToStart(e.w(1), 'lothlaptop').map((w) => w.id), ['w1', 'w2']);
  const f = ledger(t, [1, 2]);
  for (const n of [1, 2]) f.edit(n, { queuedFor: { at: ago(MIN), needs: ['mac'], only: true, why: 'Metal' } });
  f.o.groupWork({ action: 'confirm', ids: ['w1', 'w2'], why: 'same file' });
  assert.deepEqual(f.o.groupToStart(f.w(1), 'mac').map((w) => w.id), ['w1', 'w2']);
  assert.deepEqual(f.o.groupToStart(f.w(1), 'pc').map((w) => w.id), ['w1']);
  assert.ok(f.w(2).log.some((l) => /left group g1: it now differs/.test(l)));
});

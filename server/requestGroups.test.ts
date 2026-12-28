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

// w11722: "Not stalled: it waits for a quiet turn on LothDesktop" kept w11354, a leg pinned to LothDesktop, from starting for
// over 12 h. A computer is ruled out only by words that keep the work off it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { excludedMachinesFromText, liftedMachinesFromText, textExclusions } from './machineWords.ts';
import { exclusionReason, type ExclusionFacts } from './exclusionAudit.ts';
import { pinnedLegStep } from './timedLegPlace.ts';
import type { Computer } from './placement.ts';
import { putRequests, T0, twoComputers } from './orchestratorsTestKit.ts';

const KNOWN = ['beast', 'biscuit', 'lothdesktop', 'lothlaptop', 'm3', 'm5'];
const out = (text: string, known: readonly string[] = KNOWN) => Object.keys(excludedMachinesFromText(text, known)).sort();
const W11354 = 'Not stalled: it waits for a quiet turn on LothDesktop. For the dispatcher: keep it queued there, after w11345 and w11533.';
const W10603 = 'no save has a median of about 30 ms on biscuit';

test('w11722: a "not" or "no" about something else rules no computer out', () => {
  for (const text of [
    W11354,
    W10603,
    'It never did before, and biscuit is the only one that shows it.',
    'Not stalled, it waits for its turn on LothDesktop',
    'not ready as it is queued on LothDesktop',
    'It was not measured on biscuit yet',
    'The fix has not run on BEAST',
    'not only on BEAST',
    'not elsewhere, only on LothDesktop',
    'never on any computer except biscuit',
    'Do not run it anywhere but biscuit or BEAST',
    'not excluded from BEAST',
    'no longer ruled out: BEAST',
    'Not stalled: it waits for a turn on LothDesktop, so the numbers hold, and should start after w1',
    'No worker was started on biscuit',
    'Not stuck: it is queued on m5 behind w1',
    'do not avoid BEAST',
  ]) assert.deepEqual(out(text), [], text);
});

test('w11722: every real exclusion still rules its computers out', () => {
  for (const [text, ids] of [
    ['not on BEAST', ['beast']],
    ['never on LothLaptop', ['lothlaptop']],
    ['no load tests on BEAST or LothLaptop', ['beast', 'lothlaptop']],
    ['anywhere but m3', ['m3']],
    ['any computer other than m3 or BEAST', ['beast', 'm3']],
    ['any computer except BEAST', ['beast']],
    ['Do NOT run on BEAST, LothLaptop, or m5', ['beast', 'lothlaptop', 'm5']],
    ['Do not run on: BEAST, m5', ['beast', 'm5']],
    ['Not allowed: BEAST / m5', ['beast', 'm5']],
    ['Do not build, run or test on BEAST', ['beast']],
    ['Do not build, run on BEAST', ['beast']],
    ['No load tests: they crash BEAST', ['beast']],
    ['no timed work is allowed on BEAST', ['beast']],
    ['no work that has a player on BEAST', ['beast']],
    ['no leg was to run on BEAST', ['beast']],
    ['No work has permission to start on BEAST', ['beast']],
    ['It was not allowed on BEAST', ['beast']],
    ['Not on BEAST (it is failing) or LothLaptop', ['beast', 'lothlaptop']],
    ['Not on BEAST, which is failing, or LothLaptop', ['beast', 'lothlaptop']],
    ['not on BEAST, only on LothDesktop', ['beast']],
    ['not on BEAST, use biscuit', ['beast']],
    ['Not stalled, but never on BEAST', ['beast']],
    ['Not stalled: it waits on LothDesktop, not on BEAST', ['beast']],
    ['no save has 30 ms on biscuit; keep it off biscuit', ['biscuit']],
    ['avoid m5', ['m5']],
    ['Not ready: it runs on BEAST but must not', ['beast']],
    ['Never did, and BEAST is off limits', ['beast']],
    ['run without BEAST', ['beast']],
    ['It must not be measured on biscuit', ['biscuit']],
    ['Not on m3, anywhere except BEAST', ['beast', 'm3']],
  ] as const) assert.deepEqual(out(text), ids, text);
});

test('w11722: words that only look like a report or a new clause keep the computer out (the independent review\'s sentences)', () => {
  for (const text of [
    'Never have it on BEAST',
    'Do not have this run on BEAST',
    'I would rather not have it on BEAST',
    'Do not run this, it runs on BEAST badly',
    'Do not run this, it runs on BEAST and crashes it',
    'Do not run load tests, it will run on BEAST and crash it',
    'No timed runs: they run on BEAST and fail',
    'No load tests, they start on BEAST and crash it',
    'Never start this, it stays on BEAST for hours',
    'Not this one: the run goes to BEAST and dies',
    'Do not let it run, because it runs on BEAST',
    'Do not just run it on BEAST',
    'Never only on BEAST: not at all',
    'Not only m3, BEAST too',
    'Not just BEAST: m5 is out as well',
    'It does not matter which machine except BEAST',
    'I do not mind where it runs except BEAST',
    'I do not mind running on any computer except BEAST',
    'Not picky about the computer except BEAST',
    'No machines are excluded except BEAST',
    'Not urgent so anywhere but BEAST',
    'No GPU needed so any computer except BEAST',
    'Not forbidden on m3, but forbidden on BEAST',
    'not barred on m3 but barred on BEAST',
    'Do not run on m3, start on BEAST, or wait for m5',
    'Never run on m3, queue on BEAST, or start on m5',
    'Timed work has never been run on BEAST and never will',
    'It had not been run on BEAST and must stay that way',
    'Tests were not run on BEAST for a reason',
    'No build has succeeded on BEAST, so keep off',
    'No Unity work has finished on BEAST, do not place it there',
    'No load test has run on BEAST since its CPU failed',
    'No timed run has been reliable on BEAST',
    'No test has passed on BEAST',
    'No run had stable numbers on BEAST',
    'It has not finished on BEAST',
    'Never had a good run on BEAST',
    'Never did work on BEAST',
    'Timed work was never run on BEAST by design',
    'As it was not tested on BEAST, keep it away',
    'No work had been placed on BEAST',
    'Not merely slow on BEAST, it crashes',
    'Do not start: it is pinned to BEAST',
    'Do not start it, as it is waiting on BEAST',
    'Do not place it as it runs on BEAST',
    'Do not do the following: it must run on BEAST',
    'not on m3, use BEAST only for builds',
  ]) assert.ok(out(text).includes('beast'), text);
});

test('w11722: a later note lifts an earlier exclusion only in words that say so, and a later exclusion stands again', () => {
  for (const text of ['It may run on BEAST now', 'BEAST is allowed again', 'BEAST is no longer ruled out', 'not excluded from BEAST', 'Must run on BEAST', 'Settled with Ben: it may run on BEAST.', '- It may run on BEAST.', 'Yes, it may run on BEAST.', 'You can run it on BEAST', 'It is OK to run on BEAST', 'This leg is allowed on BEAST'])
    assert.deepEqual(liftedMachinesFromText(text, KNOWN), ['beast'], text);
  for (const text of ['It ran well on BEAST', 'It may not run on BEAST', 'may run on BEAST? No: not on BEAST', 'BEAST is not allowed', 'If the CPU is replaced it may run on BEAST', 'BEAST is allowed only for builds',
    'BEAST is fine as a build computer', 'BEAST is fine, it answered the ping.', 'BEAST is allowed to sleep', 'It may run on BEAST, which would be a disaster', 'May run on BEAST, so pin it elsewhere', 'It may run on BEAST tomorrow',
    'BEAST is not excluded in the config and that is wrong', "It must run on BEAST's successor", 'May run on BEAST-2'])
    assert.deepEqual(liftedMachinesFromText(text, KNOWN), [], text);
  const at = (n: number) => new Date(Date.parse(T0) + n * 60_000).toISOString();
  const w = (notes: [number, string][]) => ({ id: 'w2', brief: 'Do not run on BEAST.', createdAt: at(1), notes: notes.map(([n, text]) => ({ at: at(n), by: 'Lothsahn', text })) });
  const ids = (x: ReturnType<typeof w>, parent?: ReturnType<typeof w>) => Object.keys(textExclusions(x, parent, KNOWN));
  assert.deepEqual(ids(w([])), ['beast']);
  assert.deepEqual(ids(w([[2, 'BEAST is allowed again.']])), []);
  assert.deepEqual(ids(w([[2, 'BEAST is allowed again.'], [3, 'Not on BEAST after all.']])), ['beast']);
  assert.deepEqual(ids(w([[2, 'BEAST is allowed again.']]), { ...w([[3, 'never on BEAST']]), id: 'w1' }), ['beast'], "its asker's later note counts");
  const x = { ...w([]), brief: 'Time it.' };
  const no = { at: at(2), by: 'Ben', text: 'Not on BEAST.', own: true };
  const yes = { at: at(3), by: 'Ben', text: 'It may run on BEAST.', own: false };
  assert.deepEqual(ids({ ...x, notes: [no, yes] }), ['beast'], "an orchestrator's words lift nothing a person said");
  assert.deepEqual(ids({ ...x, notes: [no, { ...yes, verbatim: ['It may run on BEAST.'] }] } as typeof x), [], "the person's very words do");
  assert.deepEqual(ids({ ...w([]), notes: [yes] }), [], "it lifts the brief's");
  assert.deepEqual(ids({ ...w([]), notes: [yes] }, { ...x, id: 'w1', constraints: 'Never on BEAST.' } as typeof x), ['beast'], "and leaves the asker's constraints");
});

test('w11722: a long text is read fast', () => {
  const t0 = performance.now();
  for (const s of ['not BEAST ', 'BEAST, m5 or ', 'not excluded from ', 'no a b c has 3 ', 'Not stalled: it waits ']) out(s.repeat(Math.ceil(60_000 / s.length)));
  assert.ok(performance.now() - t0 < 5_000);
});

test('w11722: the audit reads the words the same way, and a computer\'s settings win over a note that lifts', () => {
  const pc = (o: Partial<Computer> = {}): Computer => ({ id: 'beast', online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 4, maxSandboxes: 5, freeSandboxes: 2, ...o });
  const facts = (o: Partial<Computer> = {}): ExclusionFacts => ({ crashHolds: [], prefs: {}, config: {}, computers: [pc(o), pc({ id: 'lothdesktop' })] });
  const leg = { id: 'w2', title: 'x', brief: 'Do not run on BEAST.', createdAt: T0, notes: [{ at: T0, by: 'Lothsahn', text: W11354 }], timedLeg: { for: 'w1', forSession: 's', from: 'm5', small: [] } };
  assert.equal(exclusionReason('lothdesktop', leg, facts()), undefined);
  assert.equal(exclusionReason('beast', leg, facts())?.kind, 'person');
  const lifted = { ...leg, notes: [{ at: T0, by: 'Lothsahn', text: 'BEAST is allowed again' }] };
  assert.equal(exclusionReason('beast', lifted, facts()), undefined);
  assert.equal(exclusionReason('beast', lifted, facts({ noLoadTests: 'failing CPU' }))?.kind, 'capability');
  const step = pinnedLegStep({ id: 'w2', priority: 'high', places: [pc({ noLoadTests: 'failing CPU' })], occupants: {}, now: 0, blipMs: 0 }, { ids: ['beast'], why: 'pin' });
  assert.match(('wait' in step && step.short?.join()) || '', /takes no load tests/);
});

test('w11722: w11354\'s note no longer keeps its pinned leg from starting; a real contradiction is told to its orchestrator at once, once', async (t) => {
  const { store, agents, o } = await twoComputers(t);
  const leg = (id: string, brief: string, note?: string) => ({
    id, needs: 'agent' as const, status: 'queued' as const, brief, queuedFor: { at: T0, needs: ['pc'] }, machinePin: { ids: ['pc'], why: 'its screen' },
    timedLeg: { for: 'w1', forSession: 's', from: 'beast', small: ['pc'] }, ...(note ? { notes: [{ at: T0, by: 'Lothsahn', text: note }] } : {}),
  });
  putRequests(store, [{ id: 'w1', status: 'active' }, leg('w2', 'Time it.', W11354.replace('LothDesktop', 'pc')), leg('w3', 'Time it, never on pc.')]);
  const step = (id: string) => agents.timedLegStepFor(store.work.get(id)!)!;
  assert.doesNotMatch(JSON.stringify(step('w2')), /excluded/);
  assert.match(step('w3').conflict?.why ?? '', /pc.*never on pc/);
  (o as unknown as { now: () => Date }).now = () => new Date(Date.parse(T0) + 60_000);
  const told: string[] = [];
  const portal: unknown[] = [];
  o.toPeople = (_p, text, _e, inPortal) => void (told.push(text), portal.push(inPortal));
  o.timedLegBound();
  o.timedLegBound();
  const mine = told.filter((x) => /w3/.test(x));
  assert.equal(mine.length, 1, told.join('\n'));
  assert.match(mine[0]!, /pinned to pc.*never on pc.*may run on pc/s);
  assert.equal(store.work.get('w3')!.log.filter((l) => /w11722/.test(l)).length, 1);
  assert.equal(store.work.get('w3')!.status, 'queued');
  assert.ok(portal.every((x) => x === false), "sent for the leg's own ledger, not w11722's");
  const w3 = store.work.get('w3')!;
  store.putWork({ ...w3, notes: [{ at: new Date(Date.parse(T0) + 90_000).toISOString(), by: 'Lothsahn', text: 'I think pc would do.' }] });
  o.timedLegBound();
  o.timedLegBound();
  assert.equal(told.filter((x) => /w3/.test(x)).length, 2, 'a note that names the computer and lifts nothing is told once');
  store.putWork({ ...store.work.get('w3')!, notes: [{ at: new Date(Date.parse(T0) + 95_000).toISOString(), by: 'Lothsahn', text: 'It may run on pc.' }] });
  assert.equal(step('w3').conflict, undefined);
});

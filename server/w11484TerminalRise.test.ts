import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TerminalRise } from './terminalRise.ts';
import { setup, until } from './orchestratorsTestKit.ts';
import type { UsageSample } from '../shared/usageHistory.ts';

const T = Date.parse('2026-12-25T13:30:00Z');
const at = (i: number) => new Date(T + i * 600_000).toISOString();
const wt = (i: number, visibleTerminals: number, more: Partial<UsageSample> = {}) => ({ at: at(i), visibleTerminals, visibleConsoles: 0, openConsoleProcs: 1, ...more }) as UsageSample;
/** LothLaptop's rise of 2026-12-25, as its samples showed it. */
const LOTHLAPTOP = [0, 0, 39, 61, 105, 127, 149, 160, 171, 182, 204, 204, 204];

test("w11484: LothLaptop's rise is told at its second high sample and at each further step, then no more while it stays flat", () => {
  const r = new TerminalRise(() => []);
  const told = LOTHLAPTOP.flatMap((n, i) => r.seen('lothlaptop', wt(i, n)).map((h) => [i, h.count, h.lowest]));
  assert.deepEqual(told, [[3, 61, 0], [4, 105, 0], [5, 127, 0], [6, 149, 0], [7, 160, 0], [8, 171, 0], [9, 182, 0], [10, 204, 0]]);
});

test('w11484: normal counts, one-sample jumps and samples without counts (a Mac) tell nothing', () => {
  const r = new TerminalRise(() => []);
  const oc = [1, 9, 1, 4, 30, 1, 1, 9, 9];
  assert.deepEqual(oc.flatMap((n, i) => r.seen('lothdesktop', wt(i, 1, { openConsoleProcs: n }))), []);
  assert.deepEqual([0, 1, 2].flatMap((i) => r.seen('m5', { at: at(i) } as UsageSample)), []);
});

test('w11484: console windows and OpenConsole processes count too, and a rise that was cleared is told again', () => {
  const r = new TerminalRise(() => []);
  const said = [0, 12, 12, 0, 12, 12].flatMap((n, i) => r.seen('beast', wt(i, 1, { visibleConsoles: n, openConsoleProcs: 1 + n })).map((h) => `${i} ${h.what}`));
  assert.deepEqual(said, ['2 visible console windows', '2 OpenConsole.exe processes', '5 visible console windows', '5 OpenConsole.exe processes']);
});

test('w11484: a portal restart remembers the rise, does not tell it twice, and a resent day is no news', () => {
  const stored = LOTHLAPTOP.slice(0, 5).map((n, i) => wt(i, n));
  const r = new TerminalRise(() => stored);
  assert.deepEqual(r.seen('lothlaptop', wt(5, 106)), []);
  for (const s of stored) assert.deepEqual(r.seen('lothlaptop', s), []);
  assert.deepEqual(r.seen('lothlaptop', wt(6, 149)).map((h) => [h.count, h.lowest]), [[149, 0]]);
  // Down only until the restart: the first high sample is stored, the second comes after it.
  const early = new TerminalRise(() => stored.slice(0, 3));
  assert.deepEqual(early.seen('lothlaptop', wt(3, 61)).map((h) => h.count), [61]);
});

test('w11484: a rise files one request for the system payer and tells the dispatcher; the next rise of that machine adds a line, another machine files its own', async (t) => {
  const { o, store, heard, dispatcher } = setup(t);
  const hit = { machine: 'lothlaptop', what: 'visible Windows Terminal windows', count: 61, lowest: 0, lowestAt: at(1), at: at(3) };
  const filed = () => [...store.work.values()].filter((w) => w.title.includes('leftover terminal windows'));
  o.terminalRise(hit);
  assert.equal(filed().length, 1);
  const w = filed()[0];
  assert.equal(w.title, 'Investigate: leftover terminal windows are piling up on lothlaptop (61 visible Windows Terminal windows, was 0)');
  assert.deepEqual([w.repo, w.needs, w.humanAsked, w.status, w.priority], ['Final-Factory/ff-factory', 'agent', false, 'new', 'normal']);
  assert.match(w.brief, /never end WindowsTerminal\.exe/);
  await until('the dispatcher hears of the request', () => heard(dispatcher().info.id, '[work request]').some((e) => e.text.includes(`${w.id} `)));
  o.terminalRise({ ...hit, count: 105, at: at(4) });
  assert.equal(filed().length, 1);
  assert.match(w.log.at(-1)!, /still rising \(w11484\): 105 visible Windows Terminal windows on lothlaptop/);
  o.terminalRise({ ...hit, machine: 'beast' });
  assert.equal(filed().length, 2);
  // A request a person filed about that machine's windows, still open, takes the line instead of a second request.
  w.title = 'Fix 204 WindowsTerminal windows on LothLaptop';
  o.terminalRise({ ...hit, count: 204, at: at(10) });
  assert.equal(filed().length, 1);
  assert.match(w.log.at(-1)!, /204 visible/);
  // Closed: a new rise means the fix did not hold.
  w.status = 'done';
  o.terminalRise({ ...hit, count: 20, at: at(20) });
  assert.equal(filed().length, 2);
});

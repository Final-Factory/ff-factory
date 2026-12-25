import { NOW, at, own, world, type Owners } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ffuSlotMain, readSlotState, releaseSlot, slotCheckout, takeSlot } from '../machine/ffuSlots.ts';
import { priorityRank, type FfuSlotsReport, type FfuSlotView, type WorkItem } from '../shared/types.ts';
import { SLOT_GRANT_MS, slotTurn, slotWaitsOf } from './ffuSlotWait.ts';
import { ownersOf } from './resumable.ts';

/**
 * w11473: on biscuit (2026-12-25, 16:22Z) f023fb5c (high) took slot1 while the portal was resuming 64a4d218 (normal) for it, and the
 * slot list had just called it "set aside for 64a4d218". A slot a worker was resumed for is that worker's, whoever else asks.
 */

const MIN = 60_000;
const iso = (min: number) => new Date(NOW + min * MIN).toISOString();
const LIVE = ['aaaa1111', 'bbbb2222', 'cccc3333'];
const high: Owners[string] = { requests: [{ id: 'w3', status: 'active', with: true, priority: 'high' }] };
const asleep: Owners[string] = { requests: [{ id: 'w2', status: 'blocked', with: true }], slotWait: iso(1) };
const resumed: Owners[string] = { requests: [{ id: 'w2', status: 'active', with: true }], slotWait: iso(1), slotGranted: iso(41) };

/** aaaa1111 held the only slot, bbbb2222 (normal) sleeps in line for it, and it is released at 40 min; cccc3333 is high and not in line. */
function released(t: Parameters<typeof world>[0]) {
  const { root, remote } = world(t);
  const awake: Owners = Object.fromEntries(LIVE.map((s) => [s, own('active')]));
  const as = (s: string, min: number, bbbb2222: Owners[string]) => at(root, s, NOW + min * MIN, { live: LIVE, owners: { ...awake, bbbb2222, cccc3333: high } });
  takeSlot(as('aaaa1111', 0, own('active')), { remote });
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 1, own('active'))), 4);
  releaseSlot(as('aaaa1111', 40, asleep));
  return { root, remote, as };
}

test('w11473: a more urgent worker is refused a slot set aside for another, told whose and until when, and its worker gets it at once', (t) => {
  const { root, as } = released(t);
  for (const min of [41, 42]) {
    const c = as('cccc3333', min, resumed); // not in line, then in line before it
    assert.equal(ffuSlotMain(['take'], c), 4);
    assert.match(c.said.join(''), new RegExp(`set aside for bbbb2222 until ${iso(51).slice(11, 16)} UTC`));
  }
  const b = as('bbbb2222', 43, resumed);
  assert.equal(ffuSlotMain(['take'], b), 0, b.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'bbbb2222');
});

test('w11473: a slot set aside for a worker the line on file has lost is still its', (t) => {
  const { root, as } = released(t);
  const file = path.join(root, 'ffu-sandboxes', 'slots.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete st.waiters;
  fs.writeFileSync(file, JSON.stringify(st));
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 42, resumed)), 4);
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 43, resumed)), 0);
});

test('w11473: a reservation that ran out blocks nobody, even while the portal still names it', (t) => {
  const { as } = released(t);
  assert.equal(ffuSlotMain(['take'], as('aaaa1111', 50.5, resumed)), 4, 'half a minute left');
  const a = as('aaaa1111', 51, resumed);
  assert.equal(ffuSlotMain(['take'], a), 0, a.said.join(''));
});

test('w11473: a slot swept from a worker is not given back to it while set aside for another', (t) => {
  const { root, as } = released(t);
  const file = path.join(root, 'ffu-sandboxes', 'slots.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(st.slots[0], { freedFrom: 'cccc3333', freedAt: iso(40), usedAt: iso(0) });
  fs.writeFileSync(file, JSON.stringify(st));
  // Written to before the sweep, not since: the fixture's files are dated now.
  for (const f of fs.readdirSync(slotCheckout(root, 'slot1'))) fs.utimesSync(path.join(slotCheckout(root, 'slot1'), f), NOW / 1000, NOW / 1000);
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 42, resumed)), 4);
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 43, resumed)), 0);
});

for (const [when, reads] of [['before the slot is handed over', 1], ['while its checkout is set up', 2]] as const)
  test(`w11473: a worker resumed ${when} keeps the slot from a take that began earlier`, (t) => {
    const { root, as } = released(t);
    const c = as('cccc3333', 40.9, asleep);
    let n = 0;
    c.readFacts = () => (++n >= reads ? as('cccc3333', 41, resumed).facts : c.facts);
    assert.equal(ffuSlotMain(['take', '--branch', 'feat'], c), 4, c.said.join(''));
    assert.match(c.said.join(''), /slot1 is set aside for bbbb2222 until/);
    assert.equal(readSlotState(root).slots[0].holder, undefined, 'left released');
    const b = as('bbbb2222', 42, resumed);
    assert.equal(ffuSlotMain(['take'], b), 0, b.said.join(''));
  });

test('w11473: with nobody resumed a more urgent worker still goes first, and the list promises the slot to nobody', (t) => {
  const { as } = released(t);
  const l = as('', 40.5, asleep);
  ffuSlotMain(['list'], l);
  assert.match(l.out.join(''), /next in line: bbbb2222/);
  assert.doesNotMatch(l.out.join(''), /set aside/);
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 41, asleep)), 0, 'strict priority (w8597)');
});

test('w11473: of two takes at the same moment the one the slot is set aside for gets it', async (t) => {
  const { root, remote } = released(t);
  const now = Date.now();
  const facts = { ...at(root, '', now, { live: LIVE }).facts, owners: { bbbb2222: { ...resumed, slotGranted: new Date(now).toISOString() }, cccc3333: high } };
  const file = path.join(root, 'facts.json');
  fs.writeFileSync(file, JSON.stringify(facts));
  const code = `await import(${JSON.stringify(new URL('./testLocalRemotes.ts', import.meta.url).href)});
    const { realFfuSlotDeps, takeSlot } = await import(${JSON.stringify(new URL('../machine/ffuSlots.ts', import.meta.url).href)});
    try { takeSlot({ ...realFfuSlotDeps(process.env), max: 1, readMax: undefined, procs: undefined, partialView: undefined, admission: undefined, freeGB: () => 500 }, { remote: ${JSON.stringify(remote)} }); } catch (e) { console.error(e.message); process.exit(4); }`;
  const take = (session: string) =>
    new Promise<[number | null, string]>((done) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, FF_WORKER_ROOT: root, FF_SESSION_ID: session, FF_CLEANUP_FACTS: file }, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (x) => (err += x));
      p.on('close', (c) => done([c, err]));
    });
  const [c, b] = await Promise.all([take('cccc3333'), take('bbbb2222')]);
  assert.equal(b[0], 0, b[1]);
  assert.equal(c[0], 4, c[1]);
  assert.equal(readSlotState(root).slots.filter((s) => s.holder).map((s) => s.holder).join(), 'bbbb2222');
});

test('w11473: one worker waiting under five requests is set aside one slot, and holds up nobody behind it', () => {
  const ids = ['w10635', 'w10959', 'w10963', 'w10970', 'w11034'];
  const gate = (session: string, min: number) => ({ kind: 'ffuslot', ref: 'beast', by: `worker ${session}`, at: iso(min) });
  const item = (id: string, session: string, over: object) => ({ id, title: id, priority: 'normal', sessionIds: [session], ...over }) as unknown as WorkItem;
  const other = item('w9', 'eeee', { status: 'blocked', blocked: gate('eeee', 6) });
  const five = ids.map((id, i) => item(id, 'dddd', { status: 'blocked', blocked: gate('dddd', i + 1), ...(i === 4 ? { priority: 'high' } : {}) }));
  const now = NOW + 20 * MIN;
  const waits = slotWaitsOf([...five, other], now);
  assert.deepEqual(waits.map((w) => [w.session, w.since, w.rank]), [['dddd', iso(1), priorityRank('high')], ['eeee', iso(6), priorityRank('normal')]]);
  const slot = (n: number) => ({ id: `slot${n}`, free: true, stale: false, why: '' }) as FfuSlotView;
  const ready = (session: string, all: WorkItem[], free: number) => {
    const report: FfuSlotsReport = { at: iso(10), max: 2, slots: [slot(1), slot(2)].slice(0, free) };
    return slotTurn({ machine: 'beast', session, waits: slotWaitsOf(all, now), report: { ...report, max: free }, freeBytes: 500 * 1024 ** 3, warnGB: 15, rankOf: () => priorityRank('normal') }).ready;
  };
  assert.equal(ready('eeee', [...five, other], 2), true, 'the second slot is the next worker’s');
  assert.equal(ready('eeee', [...five, other], 1), false);

  // Resumed under one of them while the others still wait, then under all five.
  const grant = (w: WorkItem, min: number) => ({ ...w, status: 'active', blocked: undefined, slotGrants: [{ session: 'dddd', machine: 'beast', since: iso(1), at: iso(min) }] }) as unknown as WorkItem;
  const one = [...five.slice(0, 4), grant(five[4], 19)];
  assert.equal(ready('eeee', [...one, other], 2), true);
  assert.equal(ready('eeee', [...one, other], 1), false);
  assert.equal(ready('dddd', [...one, other], 1), true, 'its other requests clear for the same slot');
  const all = five.map((w) => grant(w, 19));
  assert.equal(slotWaitsOf(all, now).length, 1);
  assert.equal(ready('eeee', [...all, other], 2), true);
  assert.ok(SLOT_GRANT_MS > MIN);
  // The computer is told of the grant whichever request is read first.
  const live = [...five.slice(0, 4), { ...grant(five[4], 0), slotGrants: [{ session: 'dddd', machine: 'beast', since: iso(1), at: new Date().toISOString() }] } as unknown as WorkItem];
  for (const order of [live, [...live].reverse()]) assert.ok(ownersOf([{ id: 'dddd' }], order).dddd.slotGranted);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ffuLeaseOn, leaseAtStart } from './ffuSlots.ts';

/**
 * w5616 (lease stage 3, lothsahn on r406: "Lease one ffu slot to an FFU worker when it starts, writable by that worker
 * only"): the daemon's take of an ffu slot as an ffu request's worker starts (ffuSlots.ts leaseAtStart, machine/daemon.ts
 * ffuLeaseAtStart), and which daemon.json `ffuSlotLease` values run the lease at all.
 */

const ok = (slot: string) => async () => ({ code: 0, slot, say: `ffu-slot: took ${slot}\n` });

test('w5616 stage 3: "on" and "start" run the lease; anything else does not', () => {
  for (const v of ['on', 'start']) assert.equal(ffuLeaseOn(v), true, v);
  for (const v of ['off', undefined, '', 'warn', true, 'START']) assert.equal(ffuLeaseOn(v), false, String(v));
});

test('w5616 stage 3: a worker that holds no slot is leased one, and told how to set it up on its branch', async () => {
  let takes = 0;
  const note = await leaseAtStart({ held: () => [], take: async () => (takes++, ok('slot3')()), boundMs: 60_000, log: () => {} });
  assert.equal(takes, 1);
  assert.match(note ?? '', /leased you ffu slot slot3/);
  assert.match(note ?? '', /ffu-slot take --branch <your branch>/);
  assert.match(note ?? '', /no second slot/);
});

test('w5616 stage 3: a resumed worker that holds a slot already is leased none and told nothing', async () => {
  let takes = 0;
  const note = await leaseAtStart({ held: () => ['slot1'], take: async () => (takes++, ok('slot2')()), boundMs: 60_000, log: () => {} });
  assert.equal(note, undefined);
  assert.equal(takes, 0);
});

test('w5616 stage 3: no slot free (exit 4) is said, with the wait; any other refusal is logged and starts the worker anyway', async () => {
  const none = await leaseAtStart({ held: () => [], take: async () => ({ code: 4, say: 'no slot is free\n' }), boundMs: 60_000, log: () => {} });
  assert.match(none ?? '', /no ffu slot was free/);
  assert.match(none ?? '', /take --wait 9 --branch/);
  const logged: string[] = [];
  assert.equal(await leaseAtStart({ held: () => [], take: async () => ({ code: 3, say: 'busy\nthe lock is held\n' }), boundMs: 60_000, log: (l) => void logged.push(l) }), undefined);
  assert.match(logged.join('\n'), /exit 3: the lock is held/);
  assert.equal(await leaseAtStart({ held: () => [], take: async () => Promise.reject(new Error('rpc down')), boundMs: 60_000, log: (l) => void logged.push(l) }), undefined, 'a take that throws never fails the start');
  assert.equal(await leaseAtStart({ held: () => { throw new Error('slots.json unreadable'); }, take: ok('slot1'), boundMs: 60_000, log: (l) => void logged.push(l) }), undefined);
  assert.match(logged.join('\n'), /could not read the slot table/);
});

test('w5616 stage 3: a take slower than the bound lets the agent start, goes on, and is logged when it ends', async () => {
  let finish!: (v: { code: number; slot?: string; say: string }) => void;
  const logged: string[] = [];
  const note = await leaseAtStart({
    held: () => [],
    take: () => new Promise((r) => (finish = r)),
    boundMs: 120_000,
    sleep: async () => {},
    log: (l) => void logged.push(l),
  });
  assert.match(note ?? '', /was not done when you started/);
  finish({ code: 0, slot: 'slot2', say: '' });
  await new Promise((r) => setImmediate(r));
  assert.match(logged.join('\n'), /finished after the agent started: exit 0, slot2/);
});

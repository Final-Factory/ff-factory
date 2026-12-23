import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ffuLeaseOn, lastBranchOf, leaseAtStart, startLease, wantsLeaseAtStart } from './ffuSlots.ts';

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

test('review w9084 L1: the daemon leases at start only for an ffu worker in a sandbox, under "start", not already running', () => {
  const w = { sandbox: 'slot1', ffuWorker: true };
  assert.equal(wantsLeaseAtStart(w, 'start', false), true);
  assert.equal(wantsLeaseAtStart(w, 'on', false), false, '"on" leases only when the worker asks');
  assert.equal(wantsLeaseAtStart(w, undefined, false), false);
  assert.equal(wantsLeaseAtStart(w, 'start', true), false, 'a running agent took its slot when it started');
  assert.equal(wantsLeaseAtStart({ sandbox: 'slot1' }, 'start', false), false, 'the worker of a game request');
  assert.equal(wantsLeaseAtStart({ ffuWorker: true }, 'start', false), false, 'no sandbox');
});

test('review w9084 L4: the take at start asks for the branch this worker last had a slot on, and says so', async () => {
  const st = {
    slots: [
      { id: 'slot1', lastHolder: 'me', branch: 'old', usedAt: '2026-12-01T00:00:00Z' },
      { id: 'slot2', lastHolder: 'me', branch: 'w1-fix', usedAt: '2026-12-10T00:00:00Z' },
      { id: 'slot3', holder: 'other', lastHolder: 'me', branch: 'newest', usedAt: '2026-12-11T00:00:00Z' },
      { id: 'slot4', lastHolder: 'other', branch: 'theirs', usedAt: '2026-12-12T00:00:00Z' },
    ],
  };
  assert.equal(lastBranchOf(st, 'me'), 'w1-fix', 'the newest free one it held; one another worker holds now is passed over');
  assert.equal(lastBranchOf(st, 'new'), undefined);
  assert.equal(lastBranchOf({ slots: [{ id: 'slot1', lastHolder: 'me' }] }, 'me'), undefined, 'a slot left detached names no branch');
  const asked: (string | undefined)[] = [];
  const note = await leaseAtStart({ held: () => [], take: async (b) => (asked.push(b), ok('slot2')()), branch: 'w1-fix', boundMs: 60_000, log: () => {} });
  assert.deepEqual([...asked], ['w1-fix']);
  assert.match(note ?? '', /leased you ffu slot slot2 on w1-fix, the branch you last had a slot on,/);
  await leaseAtStart({ held: () => [], take: async (b) => (asked.push(b), ok('slot3')()), boundMs: 60_000, log: () => {} });
  assert.deepEqual([...asked], ['w1-fix', undefined], 'no branch known: a branchless take');
});

test('review w9084 L2: a start refused after its lease took a slot gives that slot back, whether the take ended first or after', async () => {
  const back: string[] = [];
  let l = startLease((s) => void back.push(s));
  const note = await leaseAtStart({ held: () => [], take: ok('slot2'), taken: l.taken, boundMs: 60_000, log: () => {} });
  assert.match(note ?? '', /slot2/);
  assert.deepEqual([...back], [], 'nothing given back while the start may still go on');
  l.refused();
  assert.deepEqual([...back], ['slot2']);
  l.refused();
  assert.deepEqual([...back], ['slot2'], 'given back once');
  // a take past the bound that ends after the refusal
  let finish!: (v: { code: number; slot?: string; say: string }) => void;
  l = startLease((s) => void back.push(s));
  await leaseAtStart({ held: () => [], take: () => new Promise((r) => (finish = r)), taken: l.taken, boundMs: 1, sleep: async () => {}, log: () => {} });
  l.refused();
  assert.deepEqual([...back], ['slot2']);
  finish({ code: 0, slot: 'slot5', say: '' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([...back], ['slot2', 'slot5']);
  // a start that went on keeps its slot; a take that got none gives nothing back
  l = startLease((s) => void back.push(s));
  await leaseAtStart({ held: () => [], take: ok('slot6'), taken: l.taken, boundMs: 60_000, log: () => {} });
  l = startLease((s) => void back.push(s));
  await leaseAtStart({ held: () => [], take: async () => ({ code: 4, say: '' }), taken: l.taken, boundMs: 60_000, log: () => {} });
  l.refused();
  assert.deepEqual([...back], ['slot2', 'slot5']);
});

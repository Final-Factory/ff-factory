import { NOW, git, world, deps, at, own } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ffuSlotMain, readSlotState, slotCheckout, takeSlot, releaseSlot } from '../machine/ffuSlots.ts';

/**
 * w3764: ffu slots (what a take picks: the CARGO_HOME match and the rescue of a same-home slot). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test("w5616 (review w7445): a free slot goes first to a taker whose CARGO_HOME built it, before a warmer one; a take with another home is told its dependencies rebuild", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const fwd = (p: string) => p.split(path.sep).join('/');
  const a = { ...deps(root, 'aaaa1111', { live: ['aaaa1111', 'bbbb2222'] }), cargoHome: home('slotA') };
  const b = { ...deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] }), cargoHome: home('slotB'), now: () => Date.now() + 60_000 };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot1')?.cargoHome, fwd(home('slotA')));
  assert.deepEqual(releaseSlot(a), ['slot1']);
  assert.deepEqual(releaseSlot(b), ['slot2']);
  const a2 = { ...deps(root, 'cccc3333', { live: ['cccc3333'] }), cargoHome: home('slotA') };
  assert.equal(takeSlot(a2, { remote }), 'slot1', "slotA's home built slot1: it goes first though slot2 was used later");
  assert.doesNotMatch(a2.said.join(''), /another CARGO_HOME/);
  const c = { ...deps(root, 'dddd4444', { live: ['cccc3333', 'dddd4444'] }), cargoHome: home('slotC') };
  assert.equal(takeSlot(c, { remote }), 'slot2');
  assert.match(c.said.join(''), /built with another CARGO_HOME, so its dependencies rebuild once/);
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot2')?.cargoHome, fwd(home('slotC')), 'it now records the new home');
});

test("w5616 (review w7454): a same-home slot whose last holder left work is not taken before a clean slot; the clean one goes, and nothing is rescued", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
  const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.deepEqual(releaseSlot(b), ['slot2']);
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['aaaa1111', 'cccc3333'], owners: { cccc3333: own('active') }, max: 2 }), cargoHome: home('slotA') };
  assert.equal(takeSlot(c, { remote }), 'slot2', "slot1 was built with slotA's home, but its finished holder's work would have to be rescued");
  assert.deepEqual(readSlotState(root).rescues ?? [], [], 'no rescue');
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')), "aaaa1111's work stays where it was");
  assert.match(c.said.join(''), /built with another CARGO_HOME, so its dependencies rebuild once/);
});

test("w5616 (reviews w7454, w7455): a Medium agent's take records the CARGO_HOME it keeps: a non-sandbox worker with the same one is told of no rebuild, a sandbox taker is", (t) => {
  const { root, remote } = world(t);
  const shared = path.join(root, 'cache', 'cargo');
  const fwd = (p: string) => p.split(path.sep).join('/');
  const m = { ...deps(root, 'aaaa1111', { live: ['aaaa1111'] }), cargoHome: shared, medium: '1', keptCargoHome: shared };
  assert.equal(takeSlot(m, { remote }), 'slot1');
  assert.ok(!m.out.join('').includes('CARGO_HOME'), 'take still exports no CARGO_HOME to a Medium agent (w5947)');
  assert.equal(readSlotState(root).slots[0].cargoHome, fwd(shared));
  assert.deepEqual(releaseSlot(m), ['slot1']);
  const w = { ...deps(root, 'bbbb2222', { live: ['bbbb2222'] }), cargoHome: shared };
  assert.equal(takeSlot(w, { remote }), 'slot1');
  assert.doesNotMatch(w.said.join(''), /another CARGO_HOME/, 'the same folder: nothing rebuilds');
  assert.deepEqual(releaseSlot(w), ['slot1']);
  const m2 = { ...deps(root, 'cccc3333', { live: ['cccc3333'] }), medium: '1', keptCargoHome: undefined };
  assert.equal(takeSlot(m2, { remote }), 'slot1');
  assert.equal(readSlotState(root).slots[0].cargoHome, '(inherited)', 'a Medium home that is not known');
  assert.deepEqual(releaseSlot(m2), ['slot1']);
  const s = { ...deps(root, 'dddd4444', { live: ['dddd4444'] }), cargoHome: path.join(root, 'cache', 'slots', 'slotA', 'cargo') };
  assert.equal(takeSlot(s, { remote }), 'slot1');
  assert.match(s.said.join(''), /built with another CARGO_HOME, so its dependencies rebuild once/);
});

test("w5616 (review w7456): one take runs git status at most once per free slot for the order, and on the branch's slots only when the branch has one", (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444', 'eeee5555'];
  const takers = live.slice(0, 4).map((s, i) => at(root, s, NOW + i * 60_000, { live, max: 4 }));
  takers.forEach((d, i) => assert.equal(takeSlot(d, { branch: i === 3 ? 'feat' : undefined, remote }), `slot${i + 1}`));
  for (const d of takers) releaseSlot(d);
  const statuses = (branch: string | undefined) => {
    const e = at(root, 'eeee5555', NOW + 300_000, { live, max: 4 });
    const n: Record<string, number> = {};
    const real = e.git;
    e.git = (args, cwd, env) => {
      const k = /slot\d+/.exec(cwd ?? '')?.[0] ?? 'elsewhere';
      if (args.includes('status')) n[k] = (n[k] ?? 0) + 1;
      return real(args, cwd, env);
    };
    const id = takeSlot(e, { branch, remote });
    releaseSlot(e);
    return { id, n };
  };
  // The taken slot's checkout also gets the three a take ran before this PR (measured on main: 3, on the taken slot only).
  const feat = statuses('feat');
  assert.equal(feat.id, 'slot4');
  assert.deepEqual(feat.n, { slot4: 4 }, "the branch has a clean slot: the other checkouts are not looked at, and slot4's once for the order");
  const any = statuses(undefined);
  for (const [id, k] of Object.entries(any.n)) assert.equal(k, id === any.id ? 4 : 1, `${id}: git status once for the order`);
  assert.equal(Object.keys(any.n).length, 4, 'every free slot is looked at once');
});

test("w5616 (review w7455): a RELEASED same-home slot written to after its release is not taken before a clean slot; the clean one goes, and nothing is rescued", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
  const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.deepEqual(releaseSlot(a), ['slot1']);
  assert.deepEqual(releaseSlot(b), ['slot2']);
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// written after the release\n');
  const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['cccc3333'], max: 2 }), cargoHome: home('slotA') };
  assert.equal(takeSlot(c, { remote }), 'slot2', "slot1 was built with slotA's home, but what is in it would have to be rescued");
  assert.deepEqual(readSlotState(root).rescues ?? [], [], 'no rescue');
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')), 'the work stays where it was');
});

for (const left of ['held by a finished holder', 'released'] as const) {
  test(`w5616 (review w7455): the branch's only slot needs a rescue (${left}) and was built with another home: a clean slot built with the taker's home is taken instead, with no rescue`, (t) => {
    const { root, remote } = world(t);
    const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
    const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
    const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
    assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
    assert.equal(takeSlot(b, { branch: 'other', remote }), 'slot2');
    assert.deepEqual(releaseSlot(b), ['slot2']);
    if (left === 'released') assert.deepEqual(releaseSlot(a), ['slot1']);
    fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
    const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['aaaa1111', 'cccc3333'], owners: { cccc3333: own('active') }, max: 2 }), cargoHome: home('slotA') };
    assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot2', 'slot1 is on feat, but it needs a rescue and was built with slotB\'s home');
    assert.deepEqual(readSlotState(root).rescues ?? [], [], 'no rescue');
    assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')));
    assert.doesNotMatch(c.said.join(''), /another CARGO_HOME/);
  });
}

test("w5616 (review w7454): when no slot on the branch was built with the taker's home, a clean one built with it is taken instead", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
  const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
  assert.equal(takeSlot(a, { branch: 'other', remote }), 'slot1');
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot2');
  releaseSlot(a);
  releaseSlot(b);
  const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['cccc3333'], max: 2 }), cargoHome: home('slotA') };
  assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot1', "slot2 is on feat, but slot1 was built with slotA's home");
  assert.doesNotMatch(c.said.join(''), /another CARGO_HOME/);
});

// w7548: the slots' lock and the line for a slot (LothDesktop, 2026-12-01: nine workers waited 30-60 min on four held slots).

test('w7548: a lock left by a stopped take is taken over at once when its process is gone, and after LOCK_STALE_MS when not known', (t) => {
  const { root, remote } = world(t);
  const lock = path.join(root, 'ffu-sandboxes', '.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner'), `dead1234 ${new Date().toISOString()} pid=4242\n`);
  const a = deps(root, 'aaaa1111');
  a.pidRuns = (p) => p !== 4242;
  let slept = 0;
  a.sleep = () => void slept++;
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 0, 'no wait for a gone owner');
  assert.match(a.said.join(''), /took over the slots' lock: its owner \(process 4242\) no longer runs/);
  assert.ok(!fs.existsSync(lock), 'the lock is given back after the take');

  // An owner that runs (or an old lock with no pid) holds it: `take --wait` looks again past LOCK_WAIT_MS instead of giving up
  // (exit 3 was w7515's and w7539's), and the lock goes once it is older than LOCK_STALE_MS.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner'), `live5678 ${new Date().toISOString()}\n`);
  let clock = Date.now();
  const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'], max: 2 });
  b.now = () => clock;
  b.sleep = (ms) => void (clock += ms);
  assert.equal(ffuSlotMain(['take', '--wait', '30'], b), 0, b.said.join(''));
  assert.match(b.said.join(''), /held over 15 min/);
  assert.ok(clock - Date.now() >= 14 * 60_000, 'it waited for the stale line, not less');
});

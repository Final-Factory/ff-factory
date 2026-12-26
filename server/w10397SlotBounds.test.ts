import { NOW, at, own, world } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LIST_JUDGE_MS, LOOK_LOCK, boundedReads, ffuSlotBrokered, ffuSlotMain, slotsBase, slotsReport, takeSlot } from '../machine/ffuSlots.ts';

/** w10397: on LothDesktop, with its CPU full, one `ffu-slot list --json` took 57 s, others ran into the daemon's 60 s limit, and one take said nothing for over 12 min. */

const MIN = 60_000;
const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
const owners = Object.fromEntries(live.map((s) => [s, own('active')]));

test('w10397: a list on a slow computer answers in time, and calls no held slot free that it did not judge', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote });
  takeSlot(at(root, 'bbbb2222', NOW, { live, owners, max: 2 }), { remote });
  // Both holders are gone, so an unhurried list judges their slots with git; each git run takes 15 s here unless ended earlier.
  const d = at(root, 'cccc3333', NOW + MIN, { live: ['cccc3333'], owners: { cccc3333: own('active') }, max: 2 });
  let clock = NOW + MIN;
  d.now = () => clock;
  const git = d.git;
  let runs = 0;
  d.git = (args, cwd, env, limitMs) => {
    runs++;
    assert.ok(limitMs! > 0 && limitMs! <= LIST_JUDGE_MS, 'every run has an end');
    clock += Math.min(15_000, limitMs!);
    return limitMs! < 15_000 ? { code: 1, out: '', err: 'ended' } : git(args, cwd, env);
  };
  d.procs = (limitMs) => ((clock += Math.min(15_000, limitMs!)), []);
  assert.equal(ffuSlotMain(['list', '--json'], d), 0);
  assert.ok(clock - (NOW + MIN) <= LIST_JUDGE_MS, `${clock - NOW - MIN} ms`);
  assert.ok(runs > 0, 'it judged what it could');
  const slots = (JSON.parse(d.out.join('')) as { slots: { free?: boolean; why?: string }[] }).slots;
  assert.equal(slots.length, 2);
  assert.ok(slots.some((s) => /not judged further/.test(JSON.stringify(s))));
  for (const s of slots) if (/not judged further/.test(JSON.stringify(s))) assert.notEqual(s.free, true);
});

test('w10397: past its deadline a bounded list starts no process at all', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote });
  const d = at(root, 'cccc3333', NOW, { live, owners });
  let clock = NOW;
  d.now = () => clock;
  d.git = () => assert.fail('git ran');
  d.procs = () => assert.fail('the process list was read');
  const b = boundedReads(d, 1_000);
  clock += 1_000;
  assert.equal(slotsReport(b).slots.length, 1);
});

test("w10397: a take waits for its two locks no longer than one lock's limit, together", (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote });
  let clock = NOW + MIN;
  const d = at(root, 'bbbb2222', clock, { live, owners });
  d.now = () => clock;
  d.pidRuns = () => true;
  const hold = (name: string) => {
    const lock = path.join(slotsBase(root), name);
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner'), `x pid=${process.pid}\n`);
    fs.utimesSync(lock, clock / 1000, clock / 1000);
  };
  hold('.lock');
  hold(LOOK_LOCK.lock);
  const from = clock;
  d.sleep = () => {
    clock += 10_000;
    // the look lock comes free after 6 minutes; the slots' lock never does
    if (clock - from >= 6 * MIN) fs.rmSync(path.join(slotsBase(root), LOOK_LOCK.lock), { recursive: true, force: true });
  };
  assert.equal(ffuSlotMain(['take'], d), 3, d.said.join(''));
  assert.ok(clock - from <= 10 * MIN + 20_000, `${(clock - from) / MIN} min`);
});

test('w10397: a take the daemon has not answered yet says that it waits, and its place', async (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 1 }), { remote });
  assert.equal(ffuSlotMain(['take'], at(root, 'cccc3333', NOW + MIN, { live, owners, max: 1 })), 4);
  assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW + 2 * MIN, { live, owners, max: 1 })), 4);
  const said = async (cmd: string) => {
    const d = at(root, 'bbbb2222', NOW + 3 * MIN, { live, owners, max: 1 });
    // answered once two lines were said (a take), or after a while (a release)
    const call = async () => {
      for (let i = 0; i < 200 && d.said.length < 2 && (cmd === 'take' || i < 10); i++) await new Promise((r) => setTimeout(r, 5));
      return { code: 4, say: 'answer\n' };
    };
    assert.equal(await ffuSlotBrokered([cmd], d, call, () => 9, undefined, { firstMs: 5, everyMs: 5 }), 4);
    const n = d.said.length;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(d.said.length, n, 'nothing more after the answer');
    return d.said;
  };
  const take = await said('take');
  assert.match(take[0], /still waiting for the daemon's answer after \d+ s; you are 2 of 2 in line, since /);
  assert.ok(take[0].includes(new Date(NOW + 2 * MIN).toISOString()));
  assert.equal(take.at(-1), 'answer\n');
  assert.deepEqual(await said('release'), ['answer\n']);
});

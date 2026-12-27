import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clearFfuSlots, type FfuSlotClearDeps } from './ffuSlotClear.ts';
import { holdSlotsLock, readSlotState, slotTakeUnderWay, slotTarget, takeSlot } from './ffuSlots.ts';
import { Daemon } from './daemon.ts';
import { runCleanup } from '../server/cleanup.ts';
import { describeFfuSlotClear, ffuSlotsAsked } from '../shared/ffuSlotClear.ts';
import type { ProcLite } from '../server/installLeftovers.ts';
import { tmpDir } from '../server/testTmp.ts';
import { deps as slotDeps, target as makeTarget, world } from '../server/ffuSlotsTestKit.ts';

/** w11640: machine_cleanup with ffu_slots takes the target folders of named, released ffu slots, and nothing else. */

const base = (root: string) => path.join(root, 'ffu-sandboxes');
const ME: ProcLite = { pid: process.pid, ppid: 1, cmd: 'daemon' };

function setSlots(root: string, slots: object[]) {
  fs.mkdirSync(base(root), { recursive: true });
  fs.writeFileSync(path.join(base(root), 'slots.json'), JSON.stringify({ slots }));
}

/** An install folder with released slots 1 and 2 (built in just now, so warm) and slot 3, held. */
function setup(t: TestContext) {
  const root = fs.realpathSync.native(tmpDir('w11640-', t));
  setSlots(root, [{ id: 'slot1', usedAt: new Date().toISOString() }, { id: 'slot2' }, { id: 'slot3', holder: 'aaaa1111', takenAt: '2026-12-26T01:00:00Z' }]);
  for (const s of ['slot1', 'slot2', 'slot3']) {
    makeTarget(root, s, 0, 500, 500);
    fs.writeFileSync(path.join(base(root), s, 'holder'), 'beside');
    fs.mkdirSync(path.join(base(root), s, 'cargo'));
  }
  const records: Record<string, unknown>[] = [];
  const said: string[] = [];
  const d: FfuSlotClearDeps = {
    root,
    guard: () => ({ keep: [], inUse: [], home: path.join(root, 'home') }),
    procs: async () => [ME],
    places: async () => [],
    record: (e) => void records.push(e),
    log: (l) => void said.push(l),
    lockWaitMs: 0,
  };
  return { root, d, records, said, at: (s: string) => slotTarget(root, s) };
}

const by = "Test Person's orchestrator";

test('w11640: a dry run lists what the real run then removes: the named released slots\' whole target, warm or not, and nothing beside it', async (t) => {
  const { root, d, records, said, at } = setup(t);
  const dry = await clearFfuSlots(d, { slots: ['slot1', 'slot3'], dryRun: true, by });
  assert.deepEqual(dry.rows.map((r) => [r.slot, r.outcome]), [['slot1', 'would-remove'], ['slot3', 'kept']]);
  assert.ok(dry.rows[0]!.bytes! >= 1000);
  assert.ok(fs.existsSync(at('slot1')) && !records.length && !said.length, 'nothing removed, nothing logged as removed');
  assert.match(describeFfuSlotClear(dry), /dry run, nothing removed.*would remove 1 of 2[\s\S]*slot1: would remove .*target {2}[\d.]+ GB[\s\S]*slot3: kept: taken by aaaa1111/);

  const real = await clearFfuSlots(d, { slots: ['slot1', 'slot3'], by });
  assert.deepEqual(real.rows.map((r) => [r.slot, r.outcome, r.path, r.bytes]), [['slot1', 'removed', dry.rows[0]!.path, dry.rows[0]!.bytes], ['slot3', 'kept', at('slot3'), undefined]]);
  assert.deepEqual(fs.readdirSync(path.join(base(root), 'slot1')).sort(), ['cargo', 'ffu', 'holder'], 'only target went, and no renamed copy is left');
  assert.ok(fs.existsSync(at('slot2')), 'a slot not named is not touched');
  assert.ok(fs.existsSync(at('slot3')), "a taken slot's target stays");
  assert.ok(!fs.existsSync(path.join(base(root), '.lock')), 'the lock is given back');
  assert.equal(records.length, 1);
  assert.equal(records[0]!.by, by);
  assert.equal(records[0]!.freedBytes, dry.rows[0]!.bytes);
  assert.match((records[0]!.removedAll as { why: string }[])[0]!.why, /slot1, asked for by name by Test Person's orchestrator/);
  assert.match(said[0]!, /asked by Test Person's orchestrator: slot1: removed/);

  assert.deepEqual((await clearFfuSlots(d, { slots: ['slot1'], by })).rows.map((r) => r.outcome), ['empty'], 'a second run finds nothing');
});

test('w11640: an unknown slot, a path or an empty list refuses the whole call', async (t) => {
  const { root, d, at } = setup(t);
  await assert.rejects(clearFfuSlots(d, { slots: ['slot1', 'slot9'], by }), /slot9: no such ffu slot on this computer \(it has slot1, slot2, slot3\)\. Nothing was removed/);
  for (const bad of [at('slot1'), '../slot1', 'slot1/target', 'slot1/../slot2', 'Slot1', 'slot0', '', 'repo', 7]) assert.throws(() => ffuSlotsAsked(['slot2', bad]), /slot names only/, String(bad));
  assert.throws(() => ffuSlotsAsked([]), /at least one/);
  assert.throws(() => ffuSlotsAsked('slot1'), /at least one/);
  assert.equal(ffuSlotsAsked(undefined), undefined);
  assert.deepEqual(ffuSlotsAsked(['slot2', 'slot2']), ['slot2']);
  fs.writeFileSync(path.join(base(root), 'slots.json'), '{"slo');
  await assert.rejects(clearFfuSlots(d, { slots: ['slot1'], by }), /could not be read.*Nothing was removed/s);
  assert.ok(fs.existsSync(at('slot1')) && fs.existsSync(at('slot2')));
});

test('w11640: a slot taken after the dry run, or at any later moment up to its delete, stays whole', async (t) => {
  const { root, d, records, at } = setup(t);
  const free = [{ id: 'slot1' }];
  const held = [{ id: 'slot1', holder: 'bbbb2222' }];
  setSlots(root, free);
  assert.equal((await clearFfuSlots(d, { slots: ['slot1'], dryRun: true, by })).rows[0]!.outcome, 'would-remove');
  setSlots(root, held);
  assert.match((await clearFfuSlots(d, { slots: ['slot1'], by })).rows[0]!.why!, /taken by bbbb2222/);
  // The process list is read in each look: before the lock, under it before and after the size walk, and after the rename.
  for (let n = 1; n <= 4; n++) {
    setSlots(root, free);
    let i = 0;
    const r = await clearFfuSlots({ ...d, procs: async () => (++i === n && setSlots(root, held), [ME]) }, { slots: ['slot1'], by });
    assert.equal(i, n, 'the look that saw it ended the clean-up');
    assert.match(r.rows[0]!.why!, /taken by bbbb2222/, `look ${n}`);
    assert.ok(fs.existsSync(path.join(at('slot1'), 'debug', 'deps', 'x.rlib')), `look ${n}: whole, under its own name`);
    assert.deepEqual(fs.readdirSync(path.join(base(root), 'slot1')).filter((x) => x.startsWith('target')), ['target']);
  }
  assert.ok(records.every((r) => r.removed === 0));
});

test('w11640: a slot a process uses stays, and so does one whose processes cannot be read', async (t) => {
  const { root, d, at } = setup(t);
  const why = async (o: Partial<FfuSlotClearDeps>) => (await clearFfuSlots({ ...d, ...o }, { slots: ['slot1'], by })).rows[0]!.why ?? '';
  assert.match(await why({ procs: async () => [ME, { pid: 7, ppid: 1, cmd: `rustc --out-dir ${path.join(at('slot1'), 'debug')}` }] }), /pid 7/);
  assert.match(await why({ places: async () => [{ pid: 8, exe: path.join(at('slot1'), 'debug', 'ffu') }] }), /a program runs from it \(pid 8/);
  assert.match(await why({ places: async () => [{ pid: 9, cwd: path.join(base(root), 'slot1', 'ffu') }] }), /a process works in it \(pid 9/);
  assert.match(await why({ procs: async () => undefined }), /process list could not be read/);
  assert.match(await why({ procs: async () => [] }), /process list could not be read/);
  assert.match(await why({ places: async () => undefined }), /could not be read/);
  // One that starts from the folder after its rename gets it back.
  let i = 0;
  assert.match(await why({ places: async () => (++i === 4 ? [{ pid: 5, exe: path.join(at('slot1'), 'debug', 'ffu') }] : []) }), /a program runs from it.*put back/);
  assert.ok(fs.existsSync(path.join(at('slot1'), 'debug')));
});

test('w11640: a link in target is never followed, and a target that is a link stays', async (t) => {
  const { root, d, at } = setup(t);
  const outside = path.join(root, 'someone');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'work.txt'), 'keep me');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outside, path.join(at('slot1'), 'debug', 'out'), type);
  const r = await clearFfuSlots(d, { slots: ['slot1'], by });
  // Windows: a junction leading out keeps the target; elsewhere the delete takes the link itself away.
  assert.equal(r.rows[0]!.outcome, process.platform === 'win32' ? 'kept' : 'removed');
  assert.equal(fs.readFileSync(path.join(outside, 'work.txt'), 'utf8'), 'keep me');

  fs.rmSync(at('slot2'), { recursive: true });
  fs.symlinkSync(outside, at('slot2'), type);
  assert.match((await clearFfuSlots(d, { slots: ['slot2'], by })).rows[0]!.why!, /plain folder|link or junction/);
  assert.equal(fs.readFileSync(path.join(outside, 'work.txt'), 'utf8'), 'keep me');
  assert.ok(fs.lstatSync(at('slot2')), 'the link stays too');

  // The Windows walk, on every system: a link leading out keeps the target.
  setSlots(root, [{ id: 'slot3' }]);
  fs.symlinkSync(outside, path.join(at('slot3'), 'debug', 'out'), type);
  assert.match((await clearFfuSlots({ ...d, platform: 'win32' }, { slots: ['slot3'], by })).rows[0]!.why!, /is a link or junction to/);
  assert.ok(fs.existsSync(at('slot3')));
});

test('w11640: a git repo in target keeps it', async (t) => {
  const { d, at } = setup(t);
  fs.mkdirSync(path.join(at('slot1'), 'tmp', 'clone', '.git'), { recursive: true });
  assert.match((await clearFfuSlots(d, { slots: ['slot1'], by })).rows[0]!.why!, /holds a git repo/);
  assert.ok(fs.existsSync(at('slot1')));
});

test('w11640: a take under way keeps the slot: the slots\' lock, the looks\' lock or a ticket in line, of a process that runs', async (t) => {
  const { root, d, at } = setup(t);
  const why = async () => (await clearFfuSlots(d, { slots: ['slot1'], by })).rows[0]!.why ?? '';
  const lock = (name: string, pid: number) => {
    fs.mkdirSync(path.join(base(root), name), { recursive: true });
    fs.writeFileSync(path.join(base(root), name, 'owner'), `bbbb2222 x pid=${pid}\n`);
  };
  const drop = (name: string) => fs.rmSync(path.join(base(root), name), { recursive: true });
  for (const name of ['.lock', '.look-lock']) {
    lock(name, process.pid);
    assert.match(await why(), /a take, a release or a sweep is under way .*bbbb2222/, name);
    assert.match(fs.readFileSync(path.join(base(root), name, 'owner'), 'utf8'), /bbbb2222/, "another's lock is left alone");
    drop(name);
  }
  for (const line of ['.lock-line', '.look-line']) {
    fs.mkdirSync(path.join(base(root), line));
    fs.writeFileSync(path.join(base(root), line, `1-${String(process.pid).padStart(10, '0')}-abc`), '');
    assert.match(await why(), /waits in/, line);
    drop(line);
  }
  const gone = 2 ** 30;
  lock('.lock', gone);
  assert.match(await why(), /left behind by a stopped process/, 'a dead lock is not taken over either');
  assert.ok(fs.existsSync(at('slot1')));
  drop('.lock');
  lock('.look-lock', gone);
  assert.equal(await why(), '', "a stopped take's look holds nothing back");
  assert.ok(!fs.existsSync(at('slot1')));
});

test('w11640: a real take waits for the delete, then gets the slot', async (t) => {
  const { root, remote } = world(t);
  const { d } = setup(t);
  setSlots(root, [{ id: 'slot1' }]);
  makeTarget(root, 'slot1', 0);
  let tried = false;
  const r = await clearFfuSlots(
    {
      ...d,
      root,
      remove: async (items, guard, busy) =>
        runCleanup(items, guard, async (it) => {
          const no = await busy!(it);
          if (it.movedTo && !no) {
            tried = true;
            assert.match((await slotTakeUnderWay(root))!, /held by clean-up/);
            let now = Date.now(); // moves only while the take waits, so the hold never looks stale to it
            const b = { ...slotDeps(root, 'bbbb2222', { max: 1 }), now: () => now, sleep: () => void (now += 60_000) };
            assert.throws(() => takeSlot(b, { remote }), /lock/i);
            assert.equal(readSlotState(root).slots[0]!.holder, undefined);
          }
          return no;
        }),
    },
    { slots: ['slot1'], by },
  );
  assert.ok(tried);
  assert.equal(r.rows[0]!.outcome, 'removed', r.rows[0]!.why ?? '');
  assert.equal(takeSlot(slotDeps(root, 'bbbb2222', { max: 1 }), { remote }), 'slot1');
});

test('w11640: a lock another process took over is not given back by the old hold', async (t) => {
  const { root } = setup(t);
  const h = await holdSlotsLock(root, 'clean-up', { waitMs: 0 });
  assert.ok('release' in h);
  assert.ok(await h.holds());
  fs.writeFileSync(path.join(base(root), '.lock', 'owner'), `bbbb2222 x pid=${process.pid}\n`);
  assert.equal(await h.holds(), false);
  await h.release();
  assert.ok(fs.existsSync(path.join(base(root), '.lock')));
});

test("w11640: the daemon clears named slots while its clean-up is list-only, logs it, and a project's daemon sends the caller to the main portal", async (t) => {
  const { root, at } = setup(t);
  const make = (app: string, extra: object) => {
    fs.mkdirSync(app, { recursive: true });
    const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude', ...extra } as never);
    t.after(() => d.shutdown());
    const i = d as unknown as { onMessage(m: object): void; out(m: object): void; freshProcs: unknown; procPlaces: unknown; cleanupSettings: { staleOutput?: object } };
    i.freshProcs = async () => [ME];
    i.procPlaces = async () => [];
    i.cleanupSettings = { ...i.cleanupSettings, staleOutput: { mode: 'dry-run' } };
    const sent: Record<string, any>[] = [];
    i.out = (m) => void sent.push(m as Record<string, any>);
    const ask = async (m: object) => {
      i.onMessage({ type: 'ffu_slots_clear', id: 'q', by, ...m });
      for (let n = 0; n < 1000; n++) {
        const k = sent.findIndex((x) => x.type === 'ffu_slots_cleared');
        if (k >= 0) return sent.splice(k, 1)[0]!;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('no answer');
    };
    return { i, sent, ask };
  };
  const main = make(path.join(root, 'daemon'), {});
  const child = make(path.join(root, 'child-daemon'), { parentAdmission: path.join(root, 'child-daemon', 'channel.json'), sharedRoot: true, project: 'final-factory' });

  assert.match((await child.ask({ slots: ['slot1'] })).error, /ask for the pass in the main portal/);
  assert.ok(fs.existsSync(at('slot1')));

  const dry = await main.ask({ slots: ['slot1'], dryRun: true });
  assert.equal(dry.result.rows[0].outcome, 'would-remove', JSON.stringify(dry));
  assert.ok(fs.existsSync(at('slot1')));
  const real = await main.ask({ slots: ['slot1', 'slot3'] });
  assert.deepEqual(real.result.rows.map((r: { outcome: string }) => r.outcome), ['removed', 'kept'], JSON.stringify(real));
  assert.ok(!fs.existsSync(at('slot1')) && fs.existsSync(at('slot2')) && fs.existsSync(at('slot3')));
  assert.deepEqual(main.i.cleanupSettings.staleOutput, { mode: 'dry-run' }, 'the setting is as it was');
  const entry = main.sent.find((x) => x.type === 'cleanup_log')!.entry;
  assert.deepEqual([entry.trigger, entry.by, entry.removed], ['ffu-slots', by, 1]);
  assert.match((await main.ask({ slots: ['slot8'] })).error, /no such ffu slot/);
});

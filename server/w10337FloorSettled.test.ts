import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CleanupRunner, describeShortfall, runCleanup, type CleanupGuard } from './cleanup.ts';
import { ffuFloorStepOf } from './ffuFloor.ts';
import * as leftovers from './installLeftovers.ts';
import { cleanupPass } from './staleOutput.ts';
import { plan, rel, target } from './ffuSlotsTestKit.ts';

const GB = 1024 ** 3;
const MIN = 60_000;
const skip = process.platform === 'win32' ? 'Windows keeps the 15 min' : false;

/**
 * m3 on 2026-12-23: slot1 held by a worker that builds, slot2 (11.9 GB) and slot3 (8.1 GB) given back, the drive at 14.8 GB. Ages
 * in minutes, by the clock at the moment of the call: when each target was last written and its slot released.
 */
function m3(t: { after(f: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337m3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const there = (s: string) => fs.existsSync(path.join(root, 'ffu-sandboxes', s, 'target'));
  const guard: CleanupGuard = { keep: [], inUse: [path.join(root, 'tmp', 'ffa-cbb75b1e')], home: path.join(root, 'home') };
  const procs = async () => [{ pid: 1, ppid: 0, cmd: '/sbin/init' }];
  const places = async () => [];
  const at = (slot2: number, slot3: number, extra: Record<string, unknown> = {}) => {
    const ago = (m: number) => new Date(Date.now() - m * MIN).toISOString();
    target(root, 'slot1', 2 / 60);
    if (slot2 && (there('slot2') || !there('slot3'))) target(root, 'slot2', slot2 / 60);
    if (slot3) target(root, 'slot3', slot3 / 60);
    fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'cbb75b1e' }, { id: 'slot2', usedAt: ago(slot2), ...extra }, { id: 'slot3', usedAt: ago(slot3), ...extra }] }));
  };
  const step = (mode = 'on') => ffuFloorStepOf({ cfg: { root, ffuFloorMode: mode }, floorBytes: 30 * GB, free: async () => (14.8 + (there('slot2') ? 0 : 11.9) + (there('slot3') ? 0 : 8.1)) * GB, guard: () => guard, procs, places })!;
  const busyNow = leftovers.ffuSlotBusyNow(root, procs, () => guard, Date.now, places, procs);
  const pass = () => cleanupPass({ opts: { stale: false, dryRun: false }, guard, mode: 'on', regular: async () => [], stale: async () => ({ items: [], listed: [] }), root, busyNow, floor: step() });
  return { root, there, at, step, pass, remove: (items: Parameters<typeof runCleanup>[0]) => runCleanup(items, guard, busyNow) };
}

test('w10337: m3, 18:07Z: a slot given back 11 min before goes in that pass, not only after 15 min', { skip }, async (t) => {
  const c = m3(t);
  c.at(1, 1);
  c.at(4, 11);
  const run = await c.pass();
  assert.deepEqual(run.removed.map((r) => rel(c.root, r.path)), ['ffu-sandboxes/slot3/target']);
  assert.ok(c.there('slot1') && c.there('slot2'), 'the held slot, and the one given back 4 min ago');
});

test('w10337: a released slot freed by a sweep, or without a release time, keeps the 15 min', async (t) => {
  for (const extra of [{ freedFrom: 'gone0001' }, { usedAt: undefined }]) {
    const c = m3(t);
    c.at(1, 1);
    c.at(4, 11, extra);
    assert.deepEqual((await c.pass()).removed, []);
    assert.ok(c.there('slot2') && c.there('slot3'));
  }
});

test('w10337: the settle time by slot and system, and the release counts as a use', async (t) => {
  assert.equal(leftovers.floorSettleMs({ usedAt: 'x' }, 'darwin'), 5 * MIN);
  assert.equal(leftovers.floorSettleMs({ usedAt: 'x' }, 'win32'), 15 * MIN);
  assert.equal(leftovers.floorSettleMs({ usedAt: 'x', freedFrom: 'a' }, 'linux'), 15 * MIN);
  assert.equal(leftovers.floorSettleMs({ usedAt: 'x', holder: 'a' }, 'linux'), 15 * MIN);
  assert.equal(leftovers.floorSettleMs(undefined, 'linux'), 15 * MIN);
  const c = m3(t);
  c.at(40, 40, { usedAt: new Date(Date.now() - 2 * MIN).toISOString() });
  assert.deepEqual((await c.step().plan()), [], 'written 40 min ago, given back 2 min ago');
  const said = await plan(c.root, { low: true, critical: true, scope: 'ffu-slots', floor: true, procs: [{ pid: 1, ppid: 0, cmd: '/sbin/init' }], inUse: [path.join(c.root, 'tmp', 'ffa-cbb75b1e')] });
  assert.deepEqual(said.held?.map((h) => rel(c.root, h.path)).sort(), ['ffu-sandboxes/slot2/target', 'ffu-sandboxes/slot3/target'], 'the released ones, not the held slot (the other rules say that one)');
  assert.match(said.held![0]!.why, /written or released 2 min ago, within the settle time/);
});

test('w10337: the low-disk notice does not call a released slot kept for its settle time a warm cache', () => {
  const notice = (why: string) => describeShortfall({ removed: 0, freedBytes: 0, freeBytes: 14 * GB, softFreeGB: 20, held: [{ path: '/ffw/ffu-sandboxes/slot2/target', bytes: 21 * GB, why: `an ffu slot's cargo target kept: ${why}` }] } as unknown as Parameters<typeof describeShortfall>[0]);
  assert.doesNotMatch(notice('written or released 3 min ago, within the settle time'), /must NOT be trimmed/);
  assert.match(notice('held by running or resumable worker abc'), /must NOT be trimmed/);
});

const CAP = "an ffu slot's cargo target kept: over the 16 GB cap after its stale units, ";
const NESTED = "; an ffu slot's nested cargo target compat-base kept: written 38 min ago, within its settle time of 60 min";

test('w10337: m3 25 Dec 18:57Z: a released slot over the cap, written minutes ago, is no warm cache in the notice', () => {
  const notice = (why: string) => describeShortfall({ removed: 0, freedBytes: 0, freeBytes: 18 * GB, softFreeGB: 60, held: [{ path: '/ffw/ffu-sandboxes/slot1/target', bytes: 24.3 * GB, why }] } as unknown as Parameters<typeof describeShortfall>[0]);
  const released = notice(`${CAP}written 5 min ago, within the settle time${NESTED}`);
  assert.doesNotMatch(released, /must NOT be trimmed/);
  assert.match(released, /24\.3 GB of it is the cargo target of released FFU build slots, which clean-up takes by itself/);
  for (const why of [`${CAP}held by running or resumable worker abc, written 5 min ago, within the settle time`, `an ffu slot's cargo target kept: a running process names it (pid 1: x)${NESTED}`]) {
    assert.match(notice(why), /must NOT be trimmed/, why);
    assert.doesNotMatch(notice(why), /released FFU build slots/, why);
  }
});

test('w10337: the cap rule names the holder of a slot that has one, so a held target never reads as released', async (t) => {
  const c = m3(t);
  c.at(1, 1);
  const o = { low: true, settings: { ffuSlotTargetCapGB: 1e-9 } };
  const why = async (inUse: string[]) => (await plan(c.root, { ...o, procs: [{ pid: 1, ppid: 0, cmd: '/sbin/init' }], inUse })).held?.find((h) => rel(c.root, h.path) === 'ffu-sandboxes/slot1/target')?.why ?? '';
  assert.match(await why([path.join(c.root, 'tmp', 'ffa-cbb75b1e')]), /after its stale units, held by running or resumable worker cbb75b1e, written 2 min ago/);
  assert.match(await why([]), /after its stale units, written 2 min ago/);
});

test('w10337: no notice while a released target covers what is short; the next pass sends it if the space is still short', async () => {
  let now = Date.parse('2026-12-25T18:57:00Z');
  let bytes = 24 * GB;
  const notices: string[] = [];
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 20 }),
    diskPaths: () => ['/ffw'],
    statfs: async () => ({ free: 18 * GB, total: 400 * GB }),
    pass: async () => ({ removed: [], failed: [], bytes: 0, held: bytes ? [{ path: '/ffw/ffu-sandboxes/slot1/target', bytes, why: `${CAP}written 5 min ago, within the settle time` }] : [] }),
    consumers: async () => [],
    log: () => undefined,
    done: (_s, n) => void (n && notices.push(n)),
    now: () => now,
  });
  await r.tick();
  assert.deepEqual(notices, []);
  bytes = GB;
  now += 15 * MIN;
  await r.tick();
  assert.equal(notices.length, 1, 'too small to cover it');
});

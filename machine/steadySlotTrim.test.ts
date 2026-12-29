import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon } from './daemon.ts';
import { SteadySlotTrim, STEADY_TRIM_EVERY_MS, STEADY_TRIM_IDLE_MS, steadySlotTrimMode, trimItems, wholeItem, type SteadySlotTrimDeps } from './steadySlotTrim.ts';
import { holdSlotsLock } from './ffuSlots.ts';
import { runCleanup, type CleanupItem } from '../server/cleanup.ts';
import { machineCleanupSettings, type Config } from '../server/config.ts';
import { normalizeSetting } from '../server/appConfig.ts';
import { portalStoredValue, portalValueProblem } from '../shared/machineConfig.ts';
import { planInstallLeftovers, type ProcLite } from '../server/installLeftovers.ts';
import { tmpDir } from '../server/testTmp.ts';
import { unitTarget } from '../server/ffuSlotsTestKit.ts';

/** w11648: with steadyFfu, a released slot's old build output goes while staleOutput only lists, and nothing else does. */

const ME: ProcLite = { pid: process.pid, ppid: 1, cmd: 'daemon' };
const base = (root: string) => path.join(root, 'ffu-sandboxes');
const target = (root: string, id: string) => path.join(base(root), id, 'target');
const ASK = { session: 'cccc3333', since: new Date().toISOString(), seen: new Date().toISOString(), disk: true };
const setSlots = (root: string, slots: object[], waiters: object[] = [ASK]) => {
  fs.mkdirSync(base(root), { recursive: true });
  fs.writeFileSync(path.join(base(root), 'slots.json'), JSON.stringify({ slots, waiters }));
};
const hashes = (dir: string) => fs.readdirSync(path.join(dir, 'debug', 'deps')).join(' ');
const OLD = '4444444444444444'; // unitTarget's stale unit
const NEW = '3333333333333333';
const stale = (root: string, id: string) => hashes(target(root, id)).includes(OLD);

function rootOf(t: TestContext, slots: object[] = [{ id: 'slot1' }], waiters?: object[]) {
  const root = fs.realpathSync.native(tmpDir('w11648t-', t));
  setSlots(root, slots, waiters);
  for (const s of slots as { id: string }[]) unitTarget(root, s.id);
  return root;
}

/** The trim alone, over the real plan and the real removal. */
function rig(root: string, o: Partial<SteadySlotTrimDeps> = {}) {
  const said: string[] = [];
  const records: Record<string, unknown>[] = [];
  const guard = { keep: [], inUse: [], home: path.join(root, 'home') };
  const d: SteadySlotTrimDeps = {
    root,
    off: () => undefined,
    waits: async () => false,
    low: () => false,
    short: async () => false,
    startShort: async () => undefined,
    busyNow: async () => undefined,
    plan: async (slots) => (await planInstallLeftovers({ root, sandboxes: [], tempRoots: [], guard, procs: [ME], places: [], self: [process.pid], scope: 'ffu-busy-retry', slots, low: true })).items,
    remove: (items, busy) => runCleanup(items, guard, busy),
    record: (e) => void records.push(e),
    log: (l) => void said.push(l),
    lockWaitMs: 50,
    ...o,
  };
  return { trim: new SteadySlotTrim(d), said, records, d };
}

test('a released slot loses its stale units and keeps the current ones; the log and record name slot, size and reason', async (t) => {
  const root = rootOf(t);
  const r = rig(root);
  const run = await r.trim.maybeTick();
  assert.ok(run && run.removed.length && run.bytes > 0, JSON.stringify([run, r.said]));
  assert.ok(!stale(root, 'slot1') && hashes(target(root, 'slot1')).includes(NEW));
  assert.match(r.said.join('\n'), /slot1: [\d.]+ GB removed, because the disk refused the take of worker cccc3333: /);
  assert.equal(r.records[0]!.trigger, 'steady-slot-trim');
  const hold = await holdSlotsLock(root, 'test', { waitMs: 50 });
  assert.ok(!('why' in hold), 'the lock was given back');
  await hold.release();
});

test('a held slot is kept, whoever holds it: this portal, another portal, or a session nobody knows', async (t) => {
  for (const holder of ['aaaa1111', 'ffffffff', 'not-a-session']) {
    const root = rootOf(t, [{ id: 'slot1', holder, takenAt: '2026-12-01T00:00:00Z' }]);
    let planned = 0;
    const r = rig(root, { plan: async () => (planned++, []) });
    assert.equal(await r.trim.maybeTick(), undefined);
    assert.ok(stale(root, 'slot1') && planned === 0, holder);
  }
});

test('a slot list that cannot be read, or does not name the slot, keeps everything', async (t) => {
  const root = rootOf(t);
  fs.writeFileSync(path.join(base(root), 'slots.json'), '{ "slots": [');
  const r = rig(root, { low: () => true });
  await r.trim.maybeTick();
  assert.ok(stale(root, 'slot1'));
  assert.match(r.said.join('\n'), /could not be read/);
  setSlots(root, [{ id: 'slot2' }]);
  await rig(root).trim.maybeTick();
  assert.ok(stale(root, 'slot1'));
});

test('a slot taken, or taken and released, after the plan is kept; so is one whose lock another has', async (t) => {
  for (const now of [{ id: 'slot1', holder: 'ffffffff', takenAt: new Date().toISOString() }, { id: 'slot1', takenAt: new Date().toISOString(), usedAt: new Date().toISOString() }]) {
    const root = rootOf(t);
    const r = rig(root);
    const plan = r.d.plan;
    r.d.plan = async (s) => {
      const items = await plan(s);
      assert.ok(items.length);
      setSlots(root, [now]);
      return items;
    };
    const run = await r.trim.maybeTick();
    assert.ok(stale(root, 'slot1') && run!.removed.length === 0 && run!.failed.length > 0, JSON.stringify(run));
  }
  const root = rootOf(t);
  const hold = await holdSlotsLock(root, 'a take', { waitMs: 50 });
  assert.ok(!('why' in hold));
  await rig(root).trim.maybeTick();
  assert.ok(stale(root, 'slot1'));
  await hold.release();
});

test('a slot freed from its worker because others waited is kept: that worker may still build there', async (t) => {
  const freed = { id: 'slot1', freedContended: true, freedFrom: 'aaaa1111', freedAt: new Date().toISOString() };
  const root = rootOf(t, [freed]);
  const r = rig(root);
  assert.equal(await r.trim.maybeTick(), undefined);
  await r.trim.maybeTick();
  assert.ok(stale(root, 'slot1'));
  assert.equal(r.said.length, 1, 'said once');
  assert.match(r.said[0]!, /slot1: kept though .*freed from aaaa1111/);
});

test('an old refusal asks only while the disk is still short', async (t) => {
  const root = rootOf(t, undefined, [{ ...ASK, seen: new Date(Date.now() - 3_600_000).toISOString() }]);
  assert.equal(await rig(root).trim.maybeTick(), undefined);
  assert.ok(stale(root, 'slot1'));
  await rig(root, { short: async () => true }).trim.maybeTick();
  assert.ok(!stale(root, 'slot1'));
});

test('nobody in line: trimmed once the disk is under what a new start needs, and only a released slot', async (t) => {
  const startShort = async () => '16.0 GB free is under the 19 GB a new FFU worker needs here';
  const root = rootOf(t, undefined, []);
  assert.equal(await rig(root).trim.maybeTick(), undefined, 'enough for a start: kept');
  assert.ok(stale(root, 'slot1'));
  const r = rig(root, { startShort });
  await r.trim.maybeTick();
  assert.ok(!stale(root, 'slot1') && hashes(target(root, 'slot1')).includes(NEW));
  assert.match(r.said.join('\n'), /removed, because 16\.0 GB free is under the 19 GB/);
  for (const s of [{ holder: 'aaaa1111', takenAt: '2026-12-01T00:00:00Z' }, { freedContended: true, freedFrom: 'aaaa1111' }]) {
    const kept = rootOf(t, [{ id: 'slot1', ...s }], []);
    await rig(kept, { startShort }).trim.maybeTick();
    assert.ok(stale(kept, 'slot1'), JSON.stringify(s));
  }
});

test('a look for a start that found nothing waits 15 minutes, but never holds up a take the disk refuses', async (t) => {
  const root = rootOf(t, undefined, []);
  let at = Date.now();
  let plans = 0;
  const r = rig(root, { now: () => at, startShort: async () => 'short', plan: async () => (plans++, []) });
  await r.trim.maybeTick();
  at += STEADY_TRIM_IDLE_MS - 1;
  await r.trim.maybeTick();
  assert.equal(plans, 1);
  setSlots(root, [{ id: 'slot1' }], [{ ...ASK, seen: new Date(at).toISOString() }]);
  await r.trim.maybeTick();
  assert.equal(plans, 2, 'the refused take is looked at at once');
});

test('the daemon asks for a start by what the slot needs: under it a released slot is trimmed, at it or unknown it is kept', async (t) => {
  const GB = 1024 ** 3;
  const slot = { id: 'slot1', free: true, stale: false, why: '', targetBytes: 23 * GB };
  for (const [name, free, report, gone] of [['under', 18.9, true, true], ['enough', 19, true, false], ['no report', 18.9, false, false], ['free unknown', undefined, true, false]] as const) {
    const root = rootOf(t, undefined, []);
    const d = daemon(t, root, path.join(root, 'daemon'));
    Object.assign(d.pool, { diskWarnGB: 10 });
    Object.assign(d.i, {
      sandboxFree: async () => (free === undefined ? undefined : free * GB),
      ffuReport: report ? { at: new Date().toISOString(), max: 1, slots: [slot], warmGB: 9 } : undefined,
    });
    (d.i as unknown as { pool: { diskState(): object } }).pool.diskState = () => ({ level: 'ok' });
    const run = await d.i.steadySlotTrim.maybeTick();
    assert.equal(!stale(root, 'slot1'), gone, `${name}: ${JSON.stringify(run)}`);
  }
});

test("busy by the daemon's checks: kept without the lock; a take that comes while it removes ends it", async (t) => {
  const root = rootOf(t);
  let removes = 0;
  const run = await rig(root, { busyNow: async () => 'cargo builds in it', remove: async () => (removes++, { removed: [], failed: [], bytes: 0 }) }).trim.maybeTick();
  assert.equal(removes, 0);
  assert.equal(run!.failed[0]!.why, 'cargo builds in it');
  const why: (string | undefined)[] = [];
  await rig(root, {
    remove: async (items, busy) => {
      why.push(await busy(items[0]!));
      setSlots(root, [{ id: 'slot1', holder: 'ffffffff', takenAt: new Date().toISOString() }]);
      why.push(await busy(items[0]!));
      return { removed: [], failed: [], bytes: 0 };
    },
  }).trim.maybeTick();
  assert.equal(why[0], undefined);
  assert.match(why[1]!, /taken by ffffffff/);
});

test('a plan of the whole target takes nothing and says so', async (t) => {
  const root = rootOf(t);
  const r = rig(root, { plan: async () => [{ path: target(root, 'slot1'), rule: 'ffu-slot-target', why: 'unused 8 days', bytes: 1 } as unknown as CleanupItem] });
  assert.equal((await r.trim.maybeTick())!.removed.length, 0);
  assert.ok(stale(root, 'slot1'));
  assert.match(r.said.join(), /would take more than old build output/);
});

test('only entries inside the target are ever taken from a plan', () => {
  const T = path.resolve('/r/ffu-sandboxes/slot1/target');
  const it = (p: string, rule: string, members?: string[]) => ({ path: p, rule, why: '', bytes: 1, ...(members ? { members } : {}) }) as unknown as CleanupItem;
  const ok = [it(T, 'ffu-slot-target', [path.join(T, 'debug', 'x')]), it(path.join(T, 'debug', 'incremental'), 'ffu-slot-target'), it(path.join(T, 'nested'), 'ffu-slot-nested-target')];
  const no = [
    it(T, 'ffu-slot-target'), // whole
    it(T, 'ffu-slot-target', []),
    it(T, 'ffu-slot-target', [path.join(T, 'a'), path.join(T, '..', 'ffu', 'src')]), // a member outside
    it(path.join(T, '..', 'ffu', 'target'), 'ffu-slot-target'),
    it(path.join(T, '..', 'target.gone-1'), 'ffu-slot-target'),
    it(path.join(T, '..', '..', 'slot2', 'target', 'debug'), 'ffu-slot-target'),
    it(path.join(T, 'debug'), 'session-temp'),
  ];
  assert.deepEqual(trimItems([...no, ...ok], T), ok);
});

test('spacing: 5 minutes after a trim, 15 after nothing to take, none without a reason or while it must wait', async (t) => {
  const root = rootOf(t);
  let at = Date.now();
  let plans = 0;
  let waits = true;
  const r = rig(root, { now: () => at, waits: async () => waits });
  const plan = r.d.plan;
  r.d.plan = async (s) => (plans++, plan(s));
  await r.trim.maybeTick();
  assert.equal(plans, 0);
  waits = false;
  await r.trim.maybeTick();
  assert.equal(plans, 1);
  at += STEADY_TRIM_EVERY_MS - 1;
  await r.trim.maybeTick();
  assert.equal(plans, 1);
  at += 1;
  await r.trim.maybeTick(); // nothing left
  assert.equal(plans, 2);
  at += STEADY_TRIM_IDLE_MS - 1;
  await r.trim.maybeTick();
  assert.equal(plans, 2);
  setSlots(root, [{ id: 'slot1' }], [{ ...ASK, disk: undefined }]);
  at += 60_000;
  assert.equal(await r.trim.maybeTick(), undefined, 'a waiter the disk did not refuse is no reason');
  assert.equal(plans, 2);
});

function daemon(t: TestContext, root: string, app: string, extra: object = {}) {
  fs.mkdirSync(app, { recursive: true });
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude', ...extra } as ConstructorParameters<typeof Daemon>[0]);
  t.after(() => d.shutdown());
  const i = d as unknown as { freshProcs: unknown; procPlaces: unknown; cleanupSettings: Record<string, unknown>; out(m: object): void; currentPool(): object; steadySlotTrim: { maybeTick(): Promise<{ removed: unknown[]; failed: { why: string }[] } | undefined>; nextAt: number } };
  i.freshProcs = async () => [ME];
  i.procPlaces = async () => [];
  i.cleanupSettings = { ...i.cleanupSettings, staleOutput: { mode: 'dry-run' } };
  const pool = { steadyFfu: true };
  const was = i.currentPool.bind(i);
  i.currentPool = () => ({ ...was(), ...pool });
  const sent: Record<string, any>[] = [];
  i.out = (m) => void sent.push(m as Record<string, any>);
  return { i, pool, sent };
}

test('the daemon, staleOutput in dry-run: the released slot is trimmed, everything else stays', async (t) => {
  const root = rootOf(t, [{ id: 'slot1' }, { id: 'slot2', holder: 'ffffffff', takenAt: '2026-12-01T00:00:00Z' }]);
  const old = new Date(Date.now() - 30 * 86_400_000);
  const others = [path.join(base(root), 'slot1', 'ffu', 'target', 'debug', 'a.o'), path.join(base(root), 'slot1', 'target-old', 'debug', 'a.o'), path.join(root, 'tmp', 'ffa-dead0001', 'a.txt'), path.join(base(root), 'slot9', 'target', 'debug', 'a.o')];
  for (const f of others) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'x');
    for (const p of [f, path.dirname(f), path.dirname(path.dirname(f))]) fs.utimesSync(p, old, old);
  }
  const d = daemon(t, root, path.join(root, 'daemon'));
  const run = await d.i.steadySlotTrim.maybeTick();
  assert.ok(run?.removed.length, JSON.stringify(run));
  assert.ok(!stale(root, 'slot1') && stale(root, 'slot2'));
  for (const f of others) assert.ok(fs.existsSync(f), f);
  const entry = d.sent.find((x) => x.type === 'cleanup_log')!.entry;
  assert.equal(entry.trigger, 'steady-slot-trim');
  assert.deepEqual(d.i.cleanupSettings.staleOutput, { mode: 'dry-run' });
});

test("the daemon keeps the slot: steady_ffu off, its own setting off, staleOutput off, a project's daemon, a process in the target, an unreadable process list", async (t) => {
  type D = ReturnType<typeof daemon>;
  const cases: [string, (d: D, root: string) => void, object?][] = [
    ['steady off', (d) => void (d.pool.steadyFfu = false)],
    ['setting off', (d) => void (d.i.cleanupSettings.steadySlotTrim = 'off')],
    ['stale output off', (d) => void (d.i.cleanupSettings.staleOutput = { mode: 'off' })],
    ['child', () => undefined, { parentAdmission: 'x', sharedRoot: true, project: 'final-factory' }],
    ['a process runs from it', (d, root) => void (d.i.freshProcs = async () => [ME, { pid: 999_999, ppid: 1, cmd: `${path.join(target(root, 'slot1'), 'debug', 'ffu-headless')} serve` }])],
    ['processes unreadable', (d) => void (d.i.freshProcs = async () => undefined)],
  ];
  for (const [name, set, extra] of cases) {
    const root = rootOf(t);
    const d = daemon(t, root, path.join(root, 'daemon'), extra ? { ...extra, ...('parentAdmission' in extra ? { parentAdmission: path.join(root, 'daemon', 'channel.json') } : {}) } : {});
    set(d, root);
    assert.ok(d.i.steadySlotTrim, name);
    const run = await d.i.steadySlotTrim.maybeTick();
    assert.ok(stale(root, 'slot1'), name);
    // The first four never start; the last two do and find nothing they may take.
    assert.equal(run === undefined, cases.findIndex((c) => c[0] === name) < 4, `${name}: ${JSON.stringify(run)}`);
  }
});

test('a link inside target/ that leads elsewhere: what it points at is never touched', async (t) => {
  const root = rootOf(t);
  const out = path.join(root, 'elsewhere');
  fs.mkdirSync(path.join(out, 'deps'), { recursive: true });
  fs.cpSync(path.join(target(root, 'slot1'), 'debug'), out, { recursive: true, preserveTimestamps: true });
  fs.rmSync(path.join(target(root, 'slot1'), 'debug'), { recursive: true });
  fs.symlinkSync(out, path.join(target(root, 'slot1'), 'debug'), 'junction');
  const before = fs.readdirSync(path.join(out, 'deps')).sort();
  const d = daemon(t, root, path.join(root, 'daemon'));
  const run = await d.i.steadySlotTrim.maybeTick();
  assert.equal(run?.removed.length ?? 0, 0, JSON.stringify(run));
  assert.deepEqual(fs.readdirSync(path.join(out, 'deps')).sort(), before);

  // a planned entry that is itself a link: whatever else goes, the folder it leads to stays whole
  const root3 = rootOf(t);
  const fp = path.join(target(root3, 'slot1'), 'debug', '.fingerprint');
  const unit = fs.readdirSync(fp).find((n) => n.includes(OLD))!;
  const far = path.join(root3, 'far');
  fs.renameSync(path.join(fp, unit), far);
  fs.symlinkSync(far, path.join(fp, unit), 'junction');
  const kept = fs.readdirSync(far).sort();
  const run3 = await daemon(t, root3, path.join(root3, 'daemon')).i.steadySlotTrim.maybeTick();
  assert.deepEqual(fs.readdirSync(far).sort(), kept, JSON.stringify(run3));
  assert.ok(kept.length > 0);

  // the target itself a link
  const root2 = rootOf(t);
  const real = path.join(root2, 'real-target');
  fs.renameSync(target(root2, 'slot1'), real);
  fs.symlinkSync(real, target(root2, 'slot1'), 'junction');
  await daemon(t, root2, path.join(root2, 'daemon')).i.steadySlotTrim.maybeTick();
  assert.ok(hashes(real).includes(OLD));
});

test('the setting: on when unset, off for anything else, per machine, and never kept in a machine file', () => {
  assert.deepEqual([undefined, 'on', 'off', 'dry-run', 1].map(steadySlotTrimMode), ['on', 'on', 'off', 'off', 'off']);
  const of = (v: unknown, id = 'm3') => machineCleanupSettings({ machines: { cleanup: { steadySlotTrim: v } } } as unknown as Config, id).steadySlotTrim;
  assert.deepEqual([of(undefined), of('off'), of({ m3: 'off' }), of({ m3: 'off' }, 'beast'), of({ '*': 'off', m3: 'on' }), of('x')], ['on', 'off', 'off', 'on', 'on', 'off']);
  assert.throws(() => normalizeSetting('machines.cleanup.steadySlotTrim', 'dry-run'), /"on".*"off"/);
  const v = { everyMinutes: 60, softFreeGB: 20, steadySlotTrim: 'off' };
  assert.equal(portalValueProblem('cleanup', v), undefined);
  assert.deepEqual(portalStoredValue('cleanup', v), { everyMinutes: 60, softFreeGB: 20 });
});

/** A daemon with `free` GB free, a slot reported at `size` GB, and one old unit in it: once that is gone, what stands between it and a new build is the warm target itself. */
function stuck(t: TestContext, o: { free?: number; size?: number; slot?: object; idleMin?: number; extra?: object } = {}) {
  const GB = 1024 ** 3;
  const ago = (min: number) => new Date(Date.now() - min * 60_000);
  const root = rootOf(t, [{ id: 'slot1', usedAt: ago(o.idleMin ?? 60).toISOString(), ...o.slot }], []);
  const age = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) age(path.join(dir, e.name));
      else fs.utimesSync(path.join(dir, e.name), ago(o.idleMin ?? 60), ago(o.idleMin ?? 60));
    fs.utimesSync(dir, ago(o.idleMin ?? 60), ago(o.idleMin ?? 60));
  };
  const src = path.join(base(root), 'slot1', 'ffu', 'src.rs');
  fs.mkdirSync(path.dirname(src), { recursive: true });
  fs.writeFileSync(src, 'x');
  const d = daemon(t, root, path.join(root, 'daemon'), o.extra);
  Object.assign(d.pool, { diskWarnGB: 10 });
  Object.assign(d.i, {
    // The portal has said which stopped workers a request waits for; before that nothing whole goes.
    welcomed: true,
    owners: {},
    ffuQueued: [1],
    lastStats: { stats: { memPressure: 'normal' } },
    procs: async () => d.i.freshProcs instanceof Function ? d.i.freshProcs() : undefined,
    sandboxFree: async () => (o.free ?? 15.8) * GB,
    ffuReport: { at: new Date().toISOString(), max: 1, slots: [{ id: 'slot1', free: true, stale: false, why: '', targetBytes: 13.8 * GB }], warmGB: 7 },
  });
  (d.i as unknown as { pool: { diskState(): object } }).pool.diskState = () => ({ level: 'ok' });
  const trim = d.i.steadySlotTrim as unknown as { maybeTick(): Promise<{ removed: { why: string }[]; failed: { why: string }[] } | undefined>; nextAt: number; startNextAt: number; d: SteadySlotTrimDeps };
  const realSize = trim.d.whole!.size;
  trim.d.whole!.size = async () => (o.size ?? 13.8) * GB;
  const said: string[] = [];
  trim.d.log = (l) => void said.push(l);
  /** Once for the old output, once more for what is left. */
  const twice = async () => {
    await trim.maybeTick();
    const swept = fs.existsSync(target(root, 'slot1'));
    trim.nextAt = trim.startNextAt = 0;
    if (swept) age(target(root, 'slot1'));
    return { swept, run: await trim.maybeTick() };
  };
  return { root, d, trim, realSize, said, twice, src, whole: () => fs.existsSync(path.join(target(root, 'slot1'), 'CACHEDIR.TAG')) };
}

test('m3, 2026-12-29: 15.8 GB free, 17 needed in the warm target, 24 without it: old output first, then the whole target of the released slot', async (t) => {
  const s = stuck(t);
  const { swept, run } = await s.twice();
  assert.ok(swept, 'the first look takes old output alone: ' + s.said.join(' | '));
  assert.match(s.said[0] ?? '', /slot1: [\d.]+ GB removed, because 15\.8 GB free is under/);
  assert.equal(run?.removed.length, 1, JSON.stringify([run, s.said]));
  assert.ok(!fs.existsSync(target(s.root, 'slot1')) && fs.existsSync(s.src), 'the checkout stays');
  assert.match(s.said.join('\n'), /slot1: its whole target, [\d.]+ GB, removed, because 15\.8 GB free is under the 17 GB .*without it 29\.6 GB are free of the 24 GB a new build then needs/);
  assert.deepEqual(s.d.i.cleanupSettings.staleOutput, { mode: 'dry-run' });
  const hold = await holdSlotsLock(s.root, 'test', { waitMs: 50 });
  assert.ok(!('why' in hold), 'the lock was given back');
  await hold.release();
});

test('the whole target stays: room for a warm build, no room even without it, held, freed from a worker, just given back, in use, before the portal has said who waits, nothing waiting, memory pressure, sizes or writes not counted, a link, warn mode, its own setting off', async (t) => {
  type S = ReturnType<typeof stuck>;
  const now = new Date().toISOString();
  const cases: [string, Parameters<typeof stuck>[1], ((s: S) => void)?][] = [
    ['a warm build fits', { free: 17 }],
    ['a cold build would not fit either', { size: 8.1 }],
    ['no FFU work waits', {}, (s) => void Object.assign(s.d.i, { ffuQueued: [] })],
    ...['warn', 'critical', undefined].map((memPressure): (typeof cases)[number] => [`memory pressure ${memPressure}`, {}, (s) => void Object.assign(s.d.i, { lastStats: { stats: { memPressure } } })]),
    ['its size is not measured yet, 18 GB free, 17 needed if it is warm', { free: 18 }, (s) => void Object.assign(s.d.i, { ffuReport: { at: now, max: 1, slots: [{ id: 'slot1', free: true, stale: false, why: '' }], warmGB: 7 } })],
    ['another build still writes 9 GB', {}, (s) => void Object.assign(s.d.i, { ffuReport: { at: now, max: 2, pendingGB: 9, slots: [{ id: 'slot1', free: true, stale: false, why: '', targetBytes: 13.8 * 1024 ** 3 }, { id: 'slot2', free: false, stale: false, why: '', targetBytes: 5 * 1024 ** 3 }], warmGB: 7 } })],
    ['held', { slot: { holder: 'ffffffff', takenAt: now } }],
    ['freed because others waited', { slot: { freedContended: true, freedFrom: 'aaaa1111', freedAt: now } }],
    ['given back a moment ago', { slot: { usedAt: now } }],
    ['a program runs from it', {}, (s) => void (s.d.i.freshProcs = async () => [ME, { pid: 999_999, ppid: 1, cmd: `${path.join(target(s.root, 'slot1'), 'debug', 'ffu-headless')} serve` }])],
    ['the portal has not said yet who waits', {}, (s) => void Object.assign(s.d.i, { welcomed: false })],
    ['processes unreadable', {}, (s) => void (s.d.i.freshProcs = async () => undefined)],
    ['ffuFloorMode warn', { extra: { ffuFloorMode: 'warn' } }],
    ['ffuFloorMode off', { extra: { ffuFloorMode: 'off' } }],
    ['the trim is off', {}, (s) => void (s.d.i.cleanupSettings.steadySlotTrim = 'off')],
    ['steady_ffu off', {}, (s) => void (s.d.pool.steadyFfu = false)],
  ];
  await Promise.all(cases.map(async ([name, o, set]) => {
    const s = stuck(t, o);
    set?.(s);
    await s.twice();
    assert.ok(s.whole(), `${name}: ${s.said.join(' | ')}`);
  }));
});

test('what clearing frees counts a hard-linked output once', async (t) => {
  const s = stuck(t);
  const dir = path.join(s.root, 'links');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a'), Buffer.alloc(1_000_000));
  fs.linkSync(path.join(dir, 'a'), path.join(dir, 'b'));
  const bytes = await s.realSize({ path: dir } as CleanupItem);
  assert.ok(bytes >= 900_000 && bytes < 1_500_000, `${bytes}`);
});

test('a held slot beside the released one keeps its target', async (t) => {
  const s = stuck(t);
  unitTarget(s.root, 'slot2');
  setSlots(s.root, [{ id: 'slot1', usedAt: new Date(Date.now() - 3_600_000).toISOString() }, { id: 'slot2', holder: 'ffffffff', takenAt: new Date().toISOString() }], []);
  await s.twice();
  assert.deepEqual([s.whole(), fs.existsSync(path.join(target(s.root, 'slot2'), 'CACHEDIR.TAG'))], [false, true], s.said.join(' | '));
});

test('a folder listed over the slot count, never measured, does not hold the clear up', async (t) => {
  const s = stuck(t);
  const r = (s.d.i as unknown as { ffuReport: { slots: object[] } }).ffuReport;
  r.slots.push({ id: 'slot2', free: true, stale: false, why: 'lent to a clone' });
  await s.twice();
  assert.ok(!s.whole(), s.said.join(' | '));
});

test('a take the disk refused is demand enough with nothing queued; with neither, the next look is in 5 minutes', async (t) => {
  const s = stuck(t);
  Object.assign(s.d.i, { ffuQueued: [] });
  await s.twice();
  assert.ok(s.whole());
  assert.ok(Math.max(s.trim.nextAt, s.trim.startNextAt) <= Date.now() + STEADY_TRIM_EVERY_MS);
  setSlots(s.root, [{ id: 'slot1', usedAt: new Date(Date.now() - 3_600_000).toISOString() }], [{ ...ASK, since: new Date().toISOString(), seen: new Date().toISOString() }]);
  s.trim.nextAt = s.trim.startNextAt = 0;
  await s.trim.maybeTick();
  assert.ok(!s.whole(), s.said.join(' | '));
});

test('a slot given back a moment ago is looked at again in 5 minutes, not 15', async (t) => {
  const s = stuck(t, { slot: { usedAt: new Date().toISOString() } });
  await s.twice();
  assert.ok(s.whole());
  assert.ok(Math.max(s.trim.nextAt, s.trim.startNextAt) <= Date.now() + STEADY_TRIM_EVERY_MS, s.said.join(' | '));
});

test('a target that is a link is left alone, and so is what it points at', async (t) => {
  const s = stuck(t);
  const away = path.join(s.root, 'away');
  fs.renameSync(target(s.root, 'slot1'), away);
  fs.symlinkSync(away, target(s.root, 'slot1'), 'junction');
  const w = s.trim.d.whole!;
  w.plan = async () => [{ path: target(s.root, 'slot1'), rule: 'ffu-slot-target', why: 'x', base: path.join(base(s.root), 'slot1'), ffuSlot: { id: 'slot1', mark: '', strict: true } } as CleanupItem];
  s.trim.d.plan = async () => [];
  await s.trim.maybeTick();
  assert.ok(path.relative(fs.realpathSync.native(away), fs.realpathSync.native(target(s.root, 'slot1'))) === '' && fs.existsSync(path.join(away, 'CACHEDIR.TAG')), s.said.join(' | '));
  assert.match(s.said.join(' '), /slot1: kept: .*link or junction/);
});

test('old output that could not be taken is not "none left": the whole target stays', async (t) => {
  const s = stuck(t);
  s.trim.d.busyNow = async (it) => (it.members ? 'something uses it' : undefined);
  const run = await s.trim.maybeTick();
  assert.deepEqual([run?.removed.length, run?.failed.length, s.whole()], [0, 1, true], s.said.join(' | '));
});

test('a slot taken between the plan of its whole target and the delete keeps it', async (t) => {
  const s = stuck(t);
  const w = s.trim.d.whole!;
  const plan = w.plan;
  let planned = 0;
  w.plan = async () => {
    const items = await plan();
    planned += items.length;
    if (items.length) setSlots(s.root, [{ id: 'slot1', holder: 'ffffffff', takenAt: new Date().toISOString() }], []);
    return items;
  };
  const { run } = await s.twice();
  assert.equal(planned, 1);
  assert.ok(s.whole() && run?.failed.length, JSON.stringify(run));
});

test('only a whole target the strict re-check covers is ever taken whole', () => {
  const T = path.join(path.resolve('/r'), 'ffu-sandboxes', 'slot1', 'target');
  const it = (o: Partial<CleanupItem>): CleanupItem => ({ path: T, rule: 'ffu-slot-target', why: '', base: path.dirname(T), ffuSlot: { id: 'slot1', mark: 'm', strict: true }, ...o });
  assert.ok(wholeItem([it({})], T, 'slot1'));
  for (const bad of [it({ members: [path.join(T, 'x')] }), it({ path: path.dirname(T) }), it({ path: path.join(T, 'debug') }), it({ rule: 'session-temp' }), it({ ffuSlot: undefined }), it({ ffuSlot: { id: 'slot1', mark: 'm' } }), it({ ffuSlot: { id: 'slot2', mark: 'm', strict: true } })]) assert.equal(wholeItem([bad], T, 'slot1'), undefined, JSON.stringify(bad));
});

test("a whole target that holds a file somebody saved, or any git repo, is kept, also when it came after the plan or cannot be told", async (t) => {
  const old = new Date(Date.now() - 3_600_000);
  const put = (at: string, text = 'mine') => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, text);
    for (let p = at; path.basename(p) !== 'slot1'; p = path.dirname(p)) fs.utimesSync(p, old, old); // no "in use minutes ago" to hide behind
  };
  const cases: [string, (dir: string) => void, RegExp][] = [
    ['a note', (dir) => put(path.join(dir, 'notes.md')), /files somebody saved in it \(notes\.md/],
    ['a result in a folder', (dir) => put(path.join(dir, 'results', 'bench.csv')), /files somebody saved in it/],
    ['a repo', (dir) => { put(path.join(dir, 'clone', '.git', 'HEAD'), 'ref: refs/heads/main\n'); put(path.join(dir, 'clone', '.env')); }, /git repo/],
  ];
  for (const [what, make, why] of cases) {
    const s = stuck(t);
    // Put there once the plan is made: the delete itself must ask.
    const plan = s.trim.d.whole!.plan;
    s.trim.d.whole!.plan = async () => {
      const items = await plan();
      if (items.length) make(target(s.root, 'slot1'));
      return items;
    };
    const { run } = await s.twice();
    assert.ok(s.whole(), what);
    assert.equal(run?.removed.length, 0, what);
    assert.match(s.said.join('\n'), why, `${what}: ${s.said.join(' | ')}`);
  }
});

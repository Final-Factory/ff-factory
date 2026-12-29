/** w11819: a runaway ffu build is ended by the daemon whose worker started it, and by no other. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { FLAG_DEFAULTS } from '../shared/machineStandard.ts';
import { tmpDir } from '../server/testTmp.ts';
import { startAdmissionServer, reportToParentFull, Admission } from './childAdmission.ts';
import { SlotGrowthStop, slotGrowthStopMode, type Handed, type Proc, type SlotGrowthStopDeps } from './slotGrowthStop.ts';
import { GrowthOrders, GrowthOrderTaker, ORDER_FRESH_MS, growthOrderOf, slotGrowthHandLine, slotGrowthHandMode, type GrowthOrder } from './slotGrowthHand.ts';

const GB = 1024 ** 3;
const MAIN = path.resolve('/ffw/ffu-sandboxes');
const LIGHT = path.resolve('/ff-lens/ffu-sandboxes');
const build = (slots: string, id: string, n: number): Proc[] => [
  { pid: n, ppid: 1, cmd: '/rust/bin/cargo build --workspace' },
  { pid: n + 1, ppid: n, cmd: `/tools/sccache rustc --crate-name x --out-dir ${path.join(slots, id, 'target', 'debug', 'deps')}` },
];

/** One computer: the main daemon and two projects' ones ("full" shares the main folder, "lens" has its own), and whose worker each cargo is. */
function computer(o: { mode?: string; hand?: string; runs?: string[]; owner: Record<number, 'main' | 'full' | 'lens' | 'person'> }) {
  const w = {
    now: 1_000_000,
    free: 5,
    critical: 10,
    hold: undefined as number | undefined,
    sizes: { [path.join(MAIN, 'slot1')]: 34, [path.join(MAIN, 'slot2')]: 20, [path.join(LIGHT, 'slot1')]: 25 } as Record<string, number>,
    procs: [] as Proc[],
    born: (pid: number) => pid * 10_000,
    ended: [] as string[],
    walks: [] as string[],
    walk: undefined as Promise<void> | undefined,
    log: [] as string[],
    entries: [] as Record<string, unknown>[],
  };
  const deps = (who: 'main' | 'full' | 'lens', slots: string) => ({
    free: async () => w.free * GB,
    criticalBytes: () => w.critical * GB,
    slotsDir: () => slots,
    procs: async () => w.procs,
    workers: async (pids: number[]) => new Set(pids.filter((p) => o.owner[p] === who)),
    born: async (pids: number[]) => new Map(pids.map((p) => [p, w.born(p)])),
    end: async (pid: number, same?: () => Promise<boolean>) => {
      if (same && !(await same())) return false;
      w.ended.push(`${who}:${pid}`);
      w.procs = w.procs.filter((p) => p.pid !== pid && p.ppid !== pid);
      return true;
    },
    holdFloorBytes: () => w.hold,
    log: (l: string) => void w.log.push(`${who}: ${l}`),
    record: (e: Record<string, unknown>) => void w.entries.push({ who, ...e }),
    now: () => w.now,
  });
  const orders = new GrowthOrders((l) => void w.log.push(`main: ${l}`));
  const runs = o.runs ?? ['full', 'lens'];
  const mode = slotGrowthStopMode(o.mode);
  const main = new SlotGrowthStop({
    ...deps('main', MAIN),
    mode: () => mode,
    floorBytes: () => 30 * GB,
    capBytes: () => 16 * GB,
    targetBytes: async (t) => (w.walks.push(t), t.startsWith(LIGHT) && (await w.walk), (w.sizes[path.dirname(t)] ?? 0) * GB),
    sweepWaits: () => true,
    sweep: async () => undefined,
    handMode: () => slotGrowthHandMode(mode, o.hand),
    otherSlots: () => [{ project: 'lens', dir: LIGHT }],
    sessions: async (pids) => new Map(pids.flatMap((p) => (o.owner[p] && o.owner[p] !== 'person' ? [[p, `s${p}`] as const] : []))),
    hand: ({ project, builds, ...rest }: Handed) => {
      const to = (project ? [project] : ['full']).filter((p) => runs.includes(p));
      for (const p of to) orders.give(p, { ...rest, builds: builds.map(({ pid, born }) => ({ pid, born })) });
      return { whose: builds.map((b) => b.session).join(), projects: to, ...(to.length ? {} : { not: 'its daemon does not run' }) };
    },
  } satisfies SlotGrowthStopDeps);
  const takers = { full: new GrowthOrderTaker(deps('full', MAIN)), lens: new GrowthOrderTaker(deps('lens', LIGHT)) };
  /** A project's daemon reports, and follows what the answer brings. */
  const ask = async (p: 'full' | 'lens') => {
    const order = orders.take(p, w.now);
    return order ? takers[p].take(order) : undefined;
  };
  /** One look, with the hand-over it started. */
  const tick = async () => {
    const own = await main.tick();
    return (await main.handing) ?? own;
  };
  return { w, main: { tick, stop: main }, orders, takers, ask };
}

test('w11819: the main daemon ends its own worker\'s build as before, and asks nobody', async () => {
  const c = computer({ hand: 'on', owner: { 100: 'main' } });
  c.w.procs = build(MAIN, 'slot1', 100);
  assert.equal(await c.main.tick(), 'slot1');
  assert.deepEqual(c.w.ended, ['main:100']);
  assert.equal(c.orders.take('full', c.w.now), undefined);
});

test('w11819: another project\'s worker\'s build is ended by that project\'s daemon, never by the main one', async () => {
  for (const [who, slots, key] of [['full', MAIN, 'slot1'], ['lens', LIGHT, 'lens/slot1']] as const) {
    const c = computer({ hand: 'on', owner: { 100: who } });
    c.w.procs = build(slots, 'slot1', 100);
    assert.equal(await c.main.tick(), key);
    assert.deepEqual(c.w.ended, []);
    assert.deepEqual(await c.ask(who), [100]);
    assert.deepEqual(c.w.ended, [`${who}:100`]);
    assert.match(c.w.log.join('\n'), new RegExp(`main: slot growth \\(w11819\\).*s100.*handed to its own daemon[^]*${who}: slot growth \\(w11819\\): ended 1 of 1`));
    assert.deepEqual(c.w.entries.map((e) => [e.who, e.ended]), [['main', []], [who, [100]]]);
    assert.equal(await c.ask(who), undefined, 'an order is given once');
  }
});

test('w11819: the folder is measured once, by the main daemon', async () => {
  const c = computer({ hand: 'on', owner: { 100: 'lens' } });
  c.w.procs = build(LIGHT, 'slot1', 100);
  await c.main.tick();
  await c.ask('lens');
  assert.deepEqual(c.w.walks, [path.join(LIGHT, 'slot1', 'target')]);
});

test('w11819: who ends what, in every mode of the computer and of the hand-over', async () => {
  const seen: Record<string, string[]> = {};
  for (const mode of ['off', 'warn', 'on'])
    for (const hand of [undefined, 'off', 'warn', 'on']) {
      const c = computer({ mode, hand, owner: { 100: 'main', 200: 'full' } });
      for (const [id, n] of [['slot1', 100], ['slot2', 200]] as const) {
        c.w.procs = build(MAIN, id, n);
        c.w.now += 60_000;
        await c.main.tick();
        await c.ask('full');
      }
      seen[`${mode}/${hand}`] = c.w.ended;
    }
  for (const [k, ended] of Object.entries(seen)) assert.deepEqual(ended, k === 'on/on' ? ['main:100', 'full:200'] : k.startsWith('on/') ? ['main:100'] : [], k);
});

test('w11819: warn is the default: both daemons say it once, nothing ends, and the main daemon\'s own smaller build still does', async () => {
  assert.equal(slotGrowthHandMode('on', undefined), 'warn');
  assert.equal(slotGrowthHandMode('on', 'yes'), 'warn');
  assert.equal(FLAG_DEFAULTS.slotGrowthHandMode, JSON.stringify(slotGrowthHandMode('on', undefined)), 'the machine standard names the same default');
  assert.match(slotGrowthHandLine('on', undefined), /: warn \(the default\)/);
  assert.match(slotGrowthHandLine('off', 'on'), /: off \(daemon\.json/);
  const c = computer({ owner: { 100: 'full', 200: 'main' } });
  c.w.procs = [...build(MAIN, 'slot1', 100), ...build(MAIN, 'slot2', 200)];
  assert.equal(await c.main.tick(), 'slot2');
  c.w.now += 60_000;
  assert.equal(await c.main.tick(), undefined);
  c.orders.take('full', c.w.now); // lost on its way
  c.w.now += 60_000;
  await c.main.tick();
  assert.deepEqual(await c.ask('full'), [100], 'given again');
  for (let n = 0; n < 5; n++) (c.w.now += 60_000), await c.main.tick(), await c.ask('full');
  assert.deepEqual(c.w.ended, ['main:200']);
  assert.equal(c.w.log.filter((l) => /^main: .*w11819, warn-only.*would be asked/.test(l)).length, 1);
  assert.equal(c.w.log.filter((l) => /^full: .*w11819, warn-only.*would end 1/.test(l)).length, 1);
});

test('w11819: a build whose daemon does not run, or does not ask in time, is left running, and the next slot has its turn', async () => {
  const c = computer({ hand: 'on', runs: [], owner: { 100: 'full', 200: 'main' } });
  c.w.procs = [...build(MAIN, 'slot1', 100), ...build(MAIN, 'slot2', 200)];
  assert.equal(await c.main.tick(), 'slot2');
  c.w.now += 60_000;
  assert.equal(await c.main.tick(), undefined);
  assert.match(c.w.log.at(-1)!, /s100.*left running, its daemon does not run/);

  const d = computer({ hand: 'on', owner: { 100: 'full', 200: 'full' } });
  d.w.procs = [...build(MAIN, 'slot1', 100), ...build(MAIN, 'slot2', 200)];
  assert.equal(await d.main.tick(), 'slot1', 'handed over');
  d.w.now += 60_000;
  d.orders.expire(d.w.now);
  assert.match(d.w.log.at(-1)!, /full's daemon did not ask within 45 s.*pid 100.*left running/);
  assert.equal(await d.main.tick(), 'slot2', 'not the same one again first');
  assert.deepEqual(await d.ask('full'), [200]);
  d.w.now += 60_000;
  assert.equal(await d.main.tick(), 'slot1', 'offered again');
  assert.deepEqual(await d.ask('full'), [100]);
  assert.deepEqual(d.w.ended, ['full:200', 'full:100']);
});

test('w11819: a hand-over keeps none of the main daemon\'s own builds waiting', async () => {
  const c = computer({ hand: 'on', owner: { 100: 'full', 200: 'main', 300: 'lens' } });
  c.w.procs = build(MAIN, 'slot1', 100);
  assert.equal(await c.main.tick(), 'slot1');
  c.w.procs = [...c.w.procs, ...build(MAIN, 'slot2', 200), ...build(LIGHT, 'slot1', 300)];
  c.w.walks = [];
  c.w.now += 30_000;
  assert.equal(await c.main.tick(), 'slot2', 'half a minute later');
  assert.deepEqual(c.w.ended, ['main:200']);
  assert.ok(!c.w.walks.some((p) => p.startsWith(LIGHT)), 'no other folder is measured first');
});

test('w11819: a person\'s build is handed to nobody', async () => {
  const c = computer({ hand: 'on', owner: { 100: 'person' } });
  c.w.procs = build(LIGHT, 'slot1', 100);
  assert.equal(await c.main.tick(), undefined);
  assert.deepEqual([c.w.log, c.orders.take('lens', c.w.now)], [[], undefined]);
});

test('w11819: a project\'s daemon ends nothing on the order\'s word alone', async () => {
  const order = (over: Partial<GrowthOrder> = {}): GrowthOrder => ({ mode: 'on', slot: 'slot1', builds: [{ pid: 100, born: 1_000_000 }], targetBytes: 34 * GB, capBytes: 16 * GB, criticalBytes: 10 * GB, at: 1_000_000, ...over });
  const run = async (o: GrowthOrder, set: (c: ReturnType<typeof computer>) => void = () => undefined, owner: Parameters<typeof computer>[0]['owner'] = { 100: 'full' }) => {
    const c = computer({ owner });
    c.w.procs = build(MAIN, 'slot1', 100);
    set(c);
    await c.takers.full.take(o);
    return c.w.ended;
  };
  assert.deepEqual(await run(order()), ['full:100'], 'the control');
  assert.deepEqual(await run(order({ mode: 'warn' })), []);
  for (const other of ['main', 'lens', 'person'] as const) assert.deepEqual(await run(order(), undefined, { 100: other }), [], `${other}'s`);
  assert.deepEqual(await run(order({ slot: 'slot2' })), [], 'another slot');
  assert.deepEqual(await run(order({ builds: [{ pid: 100, born: 900_000 }] })), [], 'the pid is another program now');
  assert.deepEqual(await run(order({ builds: [{ pid: 101, born: 1_010_000 }] })), [], 'not a cargo');
  assert.deepEqual(await run(order({ at: 1_000_000 - ORDER_FRESH_MS - 1 })), [], 'old');
  assert.deepEqual(await run(order(), (c) => (c.w.free = 11)), [], 'there is room again');
  assert.deepEqual(await run(order(), (c) => (c.w.critical = 4)), [], 'over its own critical line');
  assert.deepEqual(await run(order(), (c) => (c.w.hold = 2 * GB)), [], 'a timed run');
  assert.deepEqual(await run(order(), (c) => (c.w.procs = [{ pid: 100, ppid: 1, cmd: 'cargo test' }])), [], 'it runs its tests by now');
  const later = (c: ReturnType<typeof computer>) => void Object.defineProperty(c.w, 'free', { get: () => ((c.w.procs = [{ pid: 100, ppid: 1, cmd: 'cargo test' }]), 5) });
  assert.deepEqual(await run(order(), later), [], 'it went on to its tests after the first look');
  assert.deepEqual(await run(order(), (c) => (c.w.procs = build(LIGHT, 'slot1', 100))), [], 'the same slot of another folder');
});

test('w11819: the order crosses the channel whole, and one of another shape is none', async () => {
  const o: GrowthOrder = { mode: 'on', slot: 'slot1', builds: [{ pid: 100, born: 5 }], targetBytes: 3, capBytes: 2, criticalBytes: 1, at: 9 };
  for (const bad of [null, 'x', { ...o, mode: 'off' }, { ...o, mode: 'ON' }, { ...o, slot: '../slot1' }, { ...o, builds: [] }, { ...o, builds: [{ pid: 1, born: 5 }] }, { ...o, builds: [{ pid: 100 }] }, { ...o, criticalBytes: '10' }, { ...o, at: undefined }]) assert.equal(growthOrderOf(bad), undefined, JSON.stringify(bad));
  const orders = new GrowthOrders(() => undefined);
  orders.give('lens', { ...o, at: Date.now() });
  const srv = await startAdmissionServer({
    admission: new Admission(),
    projectOf: (t) => ({ a: 'lens', b: 'full' })[t],
    holds: () => ({ total: 4, parentUsed: 0 }),
    reported: () => undefined,
    reportReply: (project, knowsWorkers) => ({ growth: knowsWorkers ? orders.take(project) : undefined }),
    log: () => undefined,
  });
  const dir = tmpDir('ff-w11819-');
  try {
    const report = async (token: string, knows = true) => {
      const file = path.join(dir, `${token}.json`);
      fs.writeFileSync(file, JSON.stringify({ url: srv.url, token }));
      return (await reportToParentFull(file, { counted: [], ...(knows ? { knowsWorkers: true } : {}) }))?.growth;
    };
    assert.equal(await report('a', false), undefined, 'its portal has not told it its workers yet');
    assert.equal(await report('b'), undefined, 'another project\'s order is not shown');
    const { at, ...rest } = (await report('a'))!;
    assert.ok(at > 9);
    assert.deepEqual(rest, { mode: 'on', slot: 'slot1', builds: [{ pid: 100, born: 5 }], targetBytes: 3, capBytes: 2, criticalBytes: 1 });
    assert.equal(await report('a'), undefined);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w11819: a long walk of another folder keeps no own build waiting', async () => {
  const c = computer({ owner: { 200: 'main', 300: 'lens' } });
  c.w.procs = build(LIGHT, 'slot1', 300);
  let go = () => undefined as void;
  c.w.walk = new Promise<void>((r) => (go = r));
  await c.main.stop.tick();
  c.w.procs = [...c.w.procs, ...build(MAIN, 'slot2', 200)];
  c.w.now += 30_000;
  assert.equal(await c.main.stop.tick(), 'slot2');
  assert.equal(c.w.walks.filter((p) => p.startsWith(LIGHT)).length, 1, 'one walk at a time');
  go();
  await c.main.stop.handing;
  assert.deepEqual(c.w.ended, ['main:200']);
});

test('w11819: own builds started again after each end do not keep a hand-over waiting for ever', async () => {
  const c = computer({ hand: 'on', owner: { 100: 'full', 200: 'main' } });
  let handed = 0;
  for (let n = 0; n < 12; n++) {
    c.w.procs = [...build(MAIN, 'slot1', 100), ...build(MAIN, 'slot2', 200)];
    if ((await c.main.tick()) === 'slot1') handed++;
    c.w.now += 60_000;
  }
  assert.equal(c.w.ended.length, 12, 'and every own end still comes');
  assert.ok(handed >= 1 && handed <= 3, `${handed}`);
});

test('w11819: every slot of a project gets its turn, though each look gives all orders again', () => {
  const orders = new GrowthOrders(() => undefined);
  const seen = new Set<string>();
  for (let t = 0; t < 10; t++) {
    if (t % 2 === 0) for (const n of [1, 2, 3, 4, 5]) orders.give('p', { mode: 'warn', slot: `slot${n}`, builds: [{ pid: 9, born: 1 }], targetBytes: 1, capBytes: 1, criticalBytes: 1, at: t * 15_000 + 1 });
    seen.add(orders.take('p', t * 15_000 + 1)!.slot);
  }
  assert.equal(seen.size, 5);
});

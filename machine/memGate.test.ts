import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Proc } from './unity.ts';
import { LoadGate, type LoadGateState } from './loadRunners.ts';
import { BISCUIT_MEM_GATE, MEM_GATE_DEFAULTS, MemGate, memGateNumbers, memGateOf, MemLooks, readMemTraffic, unityPlentyGB, type MemSnapshot, type MemTraffic } from './memGate.ts';
import { assess, unityMemBlockReason, type SlotRequest } from './unitySlots.ts';

const R = '/home/x/ffw/ffu-runners/ffu-biscuit';
const at = (hms: string, day = '2026-12-28') => Date.parse(`${day}T${hms}Z`);
const biscuit = (availGB: number, swapFreeGB: number): MemSnapshot => ({ availGB, totalGB: 26.5, swapFreeGB, swapTotalGB: 8 });

const SHUT: LoadGateState = { closed: false, since: '2026-12-25T08:00:00Z', suspended: [], memClosed: true };

function rig(saved?: LoadGateState) {
  const st = { now: at('08:00:00'), mem: biscuit(20, 5), traffic: undefined as MemTraffic | undefined, saved };
  const calls: string[] = [];
  const logs: string[] = [];
  const procs: Proc[] = [{ pid: 500, ppid: 1, name: 'Runner.Listener', cmd: `${R}/bin/Runner.Listener run` }];
  const gate = new LoadGate({
    settings: undefined,
    memGate: BISCUIT_MEM_GATE,
    mem: () => st.mem,
    memTraffic: () => st.traffic,
    procs: async () => procs,
    freshProcs: async () => procs,
    cpu: () => 10,
    suspend: async (_pid, resume) => void calls.push(resume ? 'resume' : 'suspend'),
    diag: () => '[2026-12-23 03:30:00Z INFO Terminal] WRITE LINE: 2026-12-23 03:30:00Z: Job check completed with result: Succeeded\n',
    read: () => st.saved,
    write: (s) => void (st.saved = s),
    log: (l) => void logs.push(l),
    now: () => st.now,
  });
  const look = async (now: number, availGB: number, swapFreeGB: number) => {
    Object.assign(st, { now, mem: biscuit(availGB, swapFreeGB) });
    await gate.tick();
    return !!gate.state().memClosed;
  };
  /** The same reading every 5 s for up to three minutes: the seconds until the gate opens. */
  const settle = async (from: number, availGB: number, swapFreeGB: number) => {
    for (let s = 0; s <= 180; s += 5) if (!(await look(from + s * 1000, availGB, swapFreeGB))) return s;
    return undefined;
  };
  return { st, calls, logs, look, settle };
}

test('w11788: 2026-12-28 on biscuit: shut by a shortage, it opens a minute after 09:13Z (17.1 GB available, 0.4 GB of swap free) and stays open', async () => {
  const r = rig();
  assert.equal(await r.look(at('08:53:00'), 10.4, 0.4), true);
  assert.equal(await r.look(at('09:03:00'), 12.9, 0.4), true);
  assert.equal(await r.settle(at('09:13:00'), 17.1, 0.4), 60);
  const later: [string, number][] = [['09:23:00', 19.6], ['09:33:00', 18.7], ['09:43:00', 20.7], ['09:53:00', 21.9], ['10:03:00', 21.2], ['10:13:00', 21.5], ['10:23:00', 21.7], ['10:33:00', 21.3]];
  for (const [t, avail] of later) assert.equal(await r.look(at(t), avail, 0.4), false, t);
  assert.deepEqual(r.calls, ['suspend', 'resume']);
  assert.match(r.logs.find((l) => /open again/.test(l))!, /open again after 21 min: memory good for 60 s.*17\.1 of 26\.5 GB RAM available, swap 0\.4 of 8\.0 GB free/);
});

test('w11788: 2026-12-25 15:22Z on biscuit: 16.1 GB available and 0.9 GB of swap free neither shuts the gate nor keeps it shut', async () => {
  const t = at('15:22:00', '2026-12-25');
  assert.equal(await rig().look(t, 16.1, 0.9), false);
  assert.equal(await rig(SHUT).settle(t, 16.1, 0.9), 60);
});

test('w11788: the memory kill of 2026-12-23 03:46Z: the gate shuts before it, on available memory, and stays shut through it', async () => {
  const r = rig();
  const d = '2026-12-23';
  assert.equal(await r.look(at('03:37:24', d), 16.4, 1.7), false);
  const kill: [string, number, number][] = [['03:42:17', 6.4, 3.0], ['03:44:21', 9.4, 0.0], ['03:45:22', 9.2, 0.2], ['03:46:40', 6.9, 2.4]];
  for (const [t, avail, swap] of kill) assert.equal(await r.look(at(t, d), avail, swap), true, t);
  assert.deepEqual(r.calls, ['suspend']);
});

test('w11788: swap running low shuts the gate at 15.6 GB available (15.7 GB was free a minute before two kills), and holds it there', async () => {
  const r = rig();
  const t0 = at('12:36:00', '2026-12-24');
  assert.equal(await r.look(t0, 15.7, 1.1), false);
  assert.equal(await r.look(t0 + 20_000, 15.6, 0.95), true);
  assert.equal(await r.settle(t0 + 25_000, 15.7, 1.1), undefined);
  assert.equal(await r.settle(t0 + 600_000, 15.7, 1.6), 60);
});

test('w11788: with old pages in swap and memory moving about 16 GB, the gate stays shut without a whole minute over it', async () => {
  const r = rig();
  const t0 = at('12:00:00');
  assert.equal(await r.look(t0, 12, 0.4), true);
  for (let i = 1; i <= 60; i++) assert.equal(await r.look(t0 + i * 5000, i % 6 ? 16.2 : 15.8, 0.4), true, `${i}`);
  assert.deepEqual(r.calls, ['suspend']);
});

test('w11788: a shortage and the way back (2026-12-28 04:56Z to 05:36Z, swap figures made up): shut at 13.3 GB, open from 15 with swap free', async () => {
  const r = rig();
  const shut: [string, number, number][] = [['04:56:00', 12.3, 3], ['05:06:00', 1.1, 0.5], ['05:17:00', 0.5, 0], ['05:26:00', 0.3, 0], ['05:36:00', 13.3, 0.4]];
  for (const [t, avail, swap] of shut) assert.equal(await r.look(at(t), avail, swap), true, t);
  assert.equal(await r.settle(at('05:46:00'), 14.9, 5), undefined);
  assert.equal(await r.settle(at('05:56:00'), 15, 1.5), 60);
  assert.deepEqual(r.calls, ['suspend', 'resume']);
});

test('w11788: swap filling at 1.5 GB a minute shuts the gate with plenty of memory, and it opens once a minute has passed without', async () => {
  const r = rig();
  const t0 = at('12:00:00');
  let shutAt: number | undefined;
  for (let i = 0; i <= 12; i++) if ((await r.look(t0 + i * 5000, 20, 5 - i * 0.125)) && shutAt === undefined) shutAt = i * 5;
  assert.equal(shutAt, 40);
  assert.match(r.logs[0]!, /swap filled by 1\.0 GB in about 60 s/);
  const openAt = await r.settle(t0 + 65_000, 20, 3.5);
  assert.ok(openAt! >= 60 && openAt! <= 120, `${openAt}`);
  assert.deepEqual(r.calls, ['suspend', 'resume']);
});

test('w11788: a fill is seen over late looks, and a shut gate stays shut over a restart or a clock set back while swap fills', async () => {
  const t0 = at('12:00:00');
  // Looks 62 s apart, each 1.6 GB down.
  const late = rig();
  assert.equal(await late.look(t0, 20, 5), false);
  assert.equal(await late.look(t0 + 62_000, 20, 3.4), true);
  assert.equal(await late.look(t0 + 124_000, 20, 1.8), true);
  // A daemon that starts with the gate shut knows no swap history: it waits the whole window, and sees the fill go on.
  const restarted = rig(SHUT);
  for (let i = 0; i <= 24; i++) assert.equal(await restarted.look(t0 + i * 5000, 20, 3.8 - i * 0.125), true, `${i}`);
  const back = rig(SHUT);
  await back.look(t0, 20, 4);
  assert.equal(await back.look(t0 - 3_600_000, 20, 3.9), true);
  assert.equal(await back.settle(t0 - 3_595_000, 20, 3.9), 55);
});

test('w11788: a slow fall of free swap with plenty of memory is no reason to pause', async () => {
  const r = rig();
  for (let i = 0; i <= 120; i++) assert.equal(await r.look(at('12:00:00') + i * 5000, 20, 6 - i * 0.05), false);
});

test('w11788: a computer without swap, or with no reading of it, is judged by its memory alone', () => {
  for (const m of [{ totalGB: 26.5 }, { totalGB: 26.5, swapTotalGB: 0, swapFreeGB: 0 }]) {
    const g = new MemGate(BISCUIT_MEM_GATE);
    const looks = new MemLooks(BISCUIT_MEM_GATE);
    const closed = (availGB: number, was: boolean, now: number) => {
      looks.add({ ...m, availGB }, now);
      return g.look({ ...m, availGB }, was, now, looks).closed;
    };
    assert.equal(closed(14, false, 0), false);
    assert.equal(closed(12.9, false, 5000), true);
    assert.equal(closed(15, true, 10_000), true);
    assert.equal(closed(15, true, 70_000), false);
  }
});

test('w11788: the gate lines carry the swap-out and the memory pressure of the last minute', async () => {
  const r = rig();
  r.st.traffic = { swapOutPages: 1000, stallUs: 0 };
  await r.look(at('12:00:00'), 20, 5);
  r.st.traffic = { swapOutPages: 6000, stallUs: 2_500_000 };
  await r.look(at('12:00:50'), 12, 5);
  assert.match(r.logs[0]!, /last 50 s: 5000 pages swapped out, tasks waited for memory 5\.0% of the time/);
  const files: Record<string, string> = { '/proc/vmstat': 'pswpin 3\npswpout 42\n', '/proc/pressure/memory': 'some avg10=0.00 avg60=0.00 avg300=0.00 total=77\n' };
  assert.deepEqual(readMemTraffic((p) => files[p] ?? assert.fail(p)), { swapOutPages: 42, stallUs: 77 });
  assert.deepEqual(readMemTraffic(() => assert.fail('no such file')), {});
});

test('w11788: daemon.json memGate changes the numbers on any computer; a bad one gates by the defaults and says so', () => {
  assert.deepEqual(memGateOf('Biscuit', undefined), BISCUIT_MEM_GATE);
  assert.equal(memGateOf('beast', undefined), undefined);
  assert.equal(memGateOf('biscuit', { plentyAvailGB: 18 }, 26.5)!.plentyAvailGB, 18);
  assert.equal(memGateOf('beast', { pauseBelowAvailGB: 14 }, 64)!.pauseBelowAvailGB, 14);
  for (const bad of [null, 5, [], { plentyAvailGB: '18' }, { plentyAvailGB: 0 }, { plenty: 18 }, { plentyAvailGB: 14 }, { resumeAtAvailGB: 12 }, { resumeAtSwapGB: 0.5 }, { windowSeconds: 1 }, { plentyAvailGB: 28 }]) {
    const n = memGateNumbers(bad, 26.5);
    assert.deepEqual(n.numbers, MEM_GATE_DEFAULTS);
    assert.match(n.bad!, /memGate: the defaults are used/, JSON.stringify(bad));
    for (const id of ['biscuit', 'beast']) assert.deepEqual(memGateOf(id, bad, 26.5), BISCUIT_MEM_GATE);
  }
});

test('w11788: a computer too small for the defaults is gated by numbers that fit it, and by none when they are bad', () => {
  assert.equal(memGateOf('small', { pauseBelowAvailGB: 6 }, 15.5), undefined);
  assert.equal(memGateOf('small', { pauseBelowAvailGB: 6, resumeAtAvailGB: 8, plentyAvailGB: 10 }, 15.5)!.pauseBelowAvailGB, 6);
});

test('w11788: a Unity start ignores low free swap only with plenty of memory and swap known not to be filling', () => {
  const m = { ramPct: 35, memTotalGB: 26.5, swapFreeGB: 0.4, swapTotalGB: 8, ciJobs: 0, plentyAvailGB: 16, swapFilling: false };
  const swap = /swap 0\.4 of 8\.0 GB free/;
  assert.equal(unityMemBlockReason({ ...m, memFreeGB: 17.1 }), undefined);
  assert.match(unityMemBlockReason({ ...m, memFreeGB: 15.7 })!, swap);
  assert.match(unityMemBlockReason({ ...m, memFreeGB: undefined })!, swap);
  for (const swapFilling of [true, undefined]) assert.match(unityMemBlockReason({ ...m, memFreeGB: 17.1, swapFilling })!, swap);
  // Room beside a CI job is still asked for.
  assert.match(unityMemBlockReason({ ...m, memFreeGB: 17.1, ciJobs: 1 })!, /GB needed/);

  assert.equal(unityPlentyGB(undefined, 26.5), 16);
  assert.equal(unityPlentyGB(undefined, 64), 22);
  assert.equal(unityPlentyGB({ plentyAvailGB: 20 }, 64), 20);
  assert.equal(unityPlentyGB({ plentyAvailGB: 'x' }, 26.5), 16);

  const now = at('09:13:00');
  const req: SlotRequest = { id: 'r1', pid: 100, holder: 'sandbox:slot1', label: 'build', count: 1, createdAt: now };
  const base = { ...m, platform: 'linux' as const, procs: [] as Proc[], requests: [req], places: [], limit: 1, now };
  assert.deepEqual(assess({ ...base, memFreeGB: 17.1 }).grant, ['r1']);
  assert.deepEqual(assess({ ...base, memFreeGB: 15.7 }).grant, []);
});

test('w11788: what Unity asks of the looks: unknown until they span a minute or once they are old, then whether swap fills', () => {
  const looks = new MemLooks(MEM_GATE_DEFAULTS);
  for (let t = 0; t < 60_000; t += 5000) {
    looks.add(biscuit(20, 4), t);
    assert.equal(looks.filling(t), undefined);
  }
  looks.add(biscuit(20, 4), 60_000);
  assert.equal(looks.filling(60_000), false);
  assert.equal(looks.filling(95_000), undefined);
  looks.add(biscuit(20, 2.9), 65_000);
  assert.equal(looks.filling(65_000), true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Proc } from './unity.ts';
import { LoadGate, type LoadGateState } from './loadRunners.ts';
import { BISCUIT_MEM_GATE, MEM_GATE_DEFAULTS, MemGate, memGateNumbers, memGateOf, readMemTraffic, type MemSnapshot, type MemTraffic } from './memGate.ts';
import { assess, unityMemBlockReason, type SlotRequest } from './unitySlots.ts';

const R = '/home/x/ffw/ffu-runners/ffu-biscuit';
const at = (hms: string, day = '2026-12-28') => Date.parse(`${day}T${hms}Z`);
const biscuit = (availGB: number, swapFreeGB: number): MemSnapshot => ({ availGB, totalGB: 26.5, swapFreeGB, swapTotalGB: 8 });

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
  return { st, calls, logs, look };
}

test('w11788: 2026-12-28 on biscuit: shut by a shortage, it opens at 09:13Z with 17.1 GB available and 0.4 GB of swap free, and stays open', async () => {
  const r = rig();
  assert.equal(await r.look(at('08:53:00'), 10.4, 0.4), true);
  assert.equal(await r.look(at('09:03:00'), 12.9, 0.4), true);
  assert.equal(await r.look(at('09:13:00'), 17.1, 0.4), false);
  const later: [string, number][] = [['09:23:00', 19.6], ['09:33:00', 18.7], ['09:43:00', 20.7], ['09:53:00', 21.9], ['10:03:00', 21.2], ['10:13:00', 21.5], ['10:23:00', 21.7], ['10:33:00', 21.3]];
  for (const [t, avail] of later) assert.equal(await r.look(at(t), avail, 0.4), false, t);
  assert.deepEqual(r.calls, ['suspend', 'resume']);
  assert.match(r.logs.find((l) => /open again/.test(l))!, /open again after 20 min: memory recovered, 17\.1 of 26\.5 GB RAM available, swap 0\.4 of 8\.0 GB free/);
});

test('w11788: 2026-12-25 15:22Z on biscuit: 16.1 GB available and 0.9 GB of swap free neither shuts the gate nor keeps it shut', async () => {
  const t = at('15:22:00', '2026-12-25');
  assert.equal(await rig().look(t, 16.1, 0.9), false);
  assert.equal(await rig({ closed: false, memClosed: true, since: '2026-12-25T15:00:00Z', suspended: [] } as LoadGateState).look(t, 16.1, 0.9), false);
});

test('w11788: the memory kill of 2026-12-23 03:46Z: the gate shuts before it and stays shut through it', async () => {
  const r = rig();
  const d = '2026-12-23';
  assert.equal(await r.look(at('03:37:24', d), 16.4, 1.7), false);
  const kill: [string, number, number][] = [['03:42:17', 6.4, 3.0], ['03:44:21', 9.4, 0.0], ['03:45:22', 9.2, 0.2], ['03:46:40', 6.9, 2.4]];
  for (const [t, avail, swap] of kill) assert.equal(await r.look(at(t, d), avail, swap), true, t);
  assert.deepEqual(r.calls, ['suspend']);
});

test('w11788: low swap with memory that is not plenty still shuts the gate and holds it (15.7 GB was free a minute before two kills)', async () => {
  const r = rig();
  assert.equal(await r.look(at('12:00:00'), 14.9, 0.9), true);
  assert.equal(await r.look(at('12:10:00'), 15.7, 1.1), true);
  assert.equal(await r.look(at('12:20:00'), 15.7, 1.6), false);
});

test('w11788: with old pages in swap the gate does not flap as memory moves between 15 and 16 GB', async () => {
  const r = rig();
  assert.equal(await r.look(at('12:00:00'), 12, 0.4), true);
  for (const [i, avail] of [15.9, 16.1, 15.9, 15.1, 16.2, 15.5].entries()) assert.equal(await r.look(at('12:10:00') + i * 5000, avail, 0.4), i === 0, `${avail}`);
  assert.deepEqual(r.calls, ['suspend', 'resume']);
});

test('w11788: a shortage and the way back (2026-12-28 04:56Z to 05:36Z): shut until 15 GB, not at 13.3', async () => {
  const r = rig();
  const shut: [string, number, number][] = [['04:56:00', 12.3, 3], ['05:06:00', 1.1, 0.5], ['05:17:00', 0.5, 0], ['05:26:00', 0.3, 0], ['05:36:00', 13.3, 0.4]];
  for (const [t, avail, swap] of shut) assert.equal(await r.look(at(t), avail, swap), true, t);
  assert.equal(await r.look(at('05:46:00'), 17, 0.4), false);
  assert.deepEqual(r.calls, ['suspend', 'resume']);
});

test('w11788: swap filling quickly shuts the gate with plenty of memory, and it opens a minute after the filling stops', async () => {
  const r = rig();
  const t0 = at('12:00:00');
  // 1.5 GB a minute, as measured before the kill of 2026-12-23.
  let shutAt: number | undefined;
  for (let i = 0; i <= 12; i++) if ((await r.look(t0 + i * 5000, 20, 5 - i * 0.125)) && shutAt === undefined) shutAt = i * 5;
  assert.equal(shutAt, 40);
  assert.match(r.logs[0]!, /swap filled by 1\.0 GB within 60 s/);
  assert.equal(await r.look(t0 + 65_000, 20, 3.5), true);
  let openAt: number | undefined;
  for (let i = 14; i <= 30 && openAt === undefined; i++) if (!(await r.look(t0 + i * 5000, 20, 3.5))) openAt = i * 5;
  assert.ok(openAt! > 65 && openAt! <= 125, `${openAt}`);
});

test('w11788: a slow fall of free swap with plenty of memory is no reason to pause', async () => {
  const r = rig();
  for (let i = 0; i <= 120; i++) assert.equal(await r.look(at('12:00:00') + i * 5000, 20, 6 - i * 0.05), false);
});

test('w11788: a computer without swap, or with no reading of it, is judged by its memory alone', () => {
  for (const m of [{ totalGB: 26.5 }, { totalGB: 26.5, swapTotalGB: 0, swapFreeGB: 0 }]) {
    const g = new MemGate(BISCUIT_MEM_GATE);
    assert.equal(g.look({ ...m, availGB: 14 }, false, 0).closed, false);
    assert.equal(g.look({ ...m, availGB: 12.9 }, false, 5000).closed, true);
    assert.equal(g.look({ ...m, availGB: 15 }, true, 10_000).closed, false);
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

test('w11788: daemon.json memGate changes the numbers on any computer; a bad one is ignored whole and said', () => {
  assert.deepEqual(memGateOf('Biscuit', undefined), BISCUIT_MEM_GATE);
  assert.equal(memGateOf('beast', undefined), undefined);
  assert.equal(memGateOf('biscuit', { plentyAvailGB: 18 })!.plentyAvailGB, 18);
  assert.equal(memGateOf('beast', { pauseBelowAvailGB: 14 })!.pauseBelowAvailGB, 14);
  for (const bad of [null, 5, [], { plentyAvailGB: '18' }, { plentyAvailGB: 0 }, { plenty: 18 }, { plentyAvailGB: 14 }, { resumeAtAvailGB: 12 }, { resumeAtSwapGB: 0.5 }]) {
    const n = memGateNumbers(bad);
    assert.deepEqual(n.numbers, MEM_GATE_DEFAULTS);
    assert.match(n.bad!, /memGate is ignored/, JSON.stringify(bad));
    assert.deepEqual(memGateOf('biscuit', bad), BISCUIT_MEM_GATE);
    assert.equal(memGateOf('beast', bad), undefined);
  }
});

test('w11788: a Unity start ignores low free swap with plenty of memory, and waits on it without', () => {
  const m = { ramPct: 35, memTotalGB: 26.5, swapFreeGB: 0.4, swapTotalGB: 8, ciJobs: 0 };
  assert.equal(unityMemBlockReason({ ...m, memFreeGB: 17.1 }), undefined);
  assert.match(unityMemBlockReason({ ...m, memFreeGB: 15.7 })!, /swap 0\.4 of 8\.0 GB free/);
  assert.match(unityMemBlockReason({ ...m, memFreeGB: 17.1, plentyAvailGB: 18 })!, /swap 0\.4 of 8\.0 GB free/);
  assert.match(unityMemBlockReason({ ...m, memFreeGB: undefined })!, /swap 0\.4 of 8\.0 GB free/);
  // Room beside a CI job is still asked for.
  assert.match(unityMemBlockReason({ ...m, memFreeGB: 17.1, ciJobs: 1 })!, /GB needed/);

  const now = at('09:13:00');
  const req: SlotRequest = { id: 'r1', pid: 100, holder: 'sandbox:slot1', label: 'build', count: 1, createdAt: now };
  const base = { ...m, platform: 'linux' as const, procs: [] as Proc[], requests: [req], places: [], limit: 1, now };
  assert.deepEqual(assess({ ...base, memFreeGB: 17.1 }).grant, ['r1']);
  assert.deepEqual(assess({ ...base, memFreeGB: 15.7 }).grant, []);
});

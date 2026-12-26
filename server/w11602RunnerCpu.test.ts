import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BISCUIT_CI_FIRST } from '../machine/ciFirst.ts';
import { CPU_DROPIN, CPU_DROPIN_NAME, NORMAL_CPU_WEIGHT, runnerCpuMode, type RunnerCpuMode } from '../machine/runnerCpu.ts';
import { DROPIN, DROPIN_NAME, RunnerUnits, unitCpuWeight } from '../machine/runnerUnits.ts';

/**
 * w11602: biscuit's runner unit ran at Nice=10, CPUWeight=50 (w2896) beside worker builds at 0 and 100 (w10397). A fake
 * systemd stands in: set-property changes the kernel's weight, and any restart or stop would show in `calls`.
 */
const UNIT = 'ffu-runner.service';
const ROOT = '/home/ben-ryding/ffw/ffu-runners/ffu-biscuit';
const CGROUP = `/user.slice/user-1000.slice/user@1000.service/app.slice/${UNIT}`;

function world(o: { weight?: string; active?: boolean; holds?: boolean } = {}) {
  const w = {
    mode: 'enforce' as RunnerCpuMode,
    weight: o.weight ?? '50',
    files: new Map([[DROPIN_NAME, DROPIN]]),
    calls: [] as string[],
    logs: [] as string[],
    failSet: false,
  };
  const units = new RunnerUnits({
    units: () => [{ unit: UNIT, root: ROOT }],
    readDropin: (_u, name = DROPIN_NAME) => w.files.get(name),
    writeDropin: (_u, text, name = DROPIN_NAME) => void w.files.set(name, text),
    cpu: {
      mode: () => w.mode,
      ownWeight: () => 50,
      removeDropin: (_u, name) => void w.files.delete(name),
      cgroupWeight: (cg) => (assert.equal(cg, CGROUP), w.weight),
    },
    systemctl: async (args) => {
      if (args[0] === 'show') return `ActiveState=${o.active === false ? 'inactive' : 'active'}\nResult=success\n${o.active === false ? '' : `ControlGroup=${CGROUP}\n`}`;
      w.calls.push(args.join(' '));
      if (args[0] === 'set-property') {
        if (w.failSet) throw new Error('no bus');
        if (!o.holds) w.weight = args.at(-1)!.replace('CPUWeight=', '');
      }
      return '';
    },
    freeBytes: async () => 1e12,
    floorGB: () => 10,
    // a job runs all along
    census: async () => ({ listeners: [{ pid: 899, root: ROOT, busy: true }], workers: [{ pid: 900, root: ROOT }], leftovers: [] }),
    diag: () => undefined,
    paused: () => new Set(),
    log: (t) => void w.logs.push(t),
    now: () => 0,
  });
  return { w, units };
}

const SET = `set-property --runtime ${UNIT} CPUWeight=100`;

test('a runner gets the weight of a worker build\'s scope while its job runs, once, with no restart', async () => {
  assert.equal(NORMAL_CPU_WEIGHT, BISCUIT_CI_FIRST.cpuWeight);
  assert.match(CPU_DROPIN, new RegExp(`^Nice=${BISCUIT_CI_FIRST.nice}$`, 'm'));
  const { w, units } = world();
  await units.tick();
  assert.equal(w.files.get(CPU_DROPIN_NAME), CPU_DROPIN);
  assert.deepEqual(w.calls, ['daemon-reload', SET]);
  assert.equal(w.weight, '100');
  assert.match(w.logs.join('\n'), /cpu\.weight 50 -> 100, the runner and its job left running/);
  await units.tick();
  assert.equal(w.calls.length, 2, 'nothing left to do');
});

test('"off" sets the unit file\'s own weight and removes the drop-in, once, with no restart', async () => {
  const { w, units } = world();
  await units.tick();
  w.mode = 'off';
  w.calls.length = 0;
  await units.tick();
  await units.tick();
  await units.tick();
  assert.equal(w.weight, '50');
  assert.equal(w.files.has(CPU_DROPIN_NAME), false);
  assert.deepEqual(w.calls, [`set-property --runtime ${UNIT} CPUWeight=50`, 'daemon-reload']);
});

test('"off" on a unit never changed, and "warn", change nothing', async () => {
  for (const mode of ['off', 'warn'] as const) {
    const { w, units } = world();
    w.mode = mode;
    await units.tick();
    await units.tick();
    assert.deepEqual(w.calls, []);
    assert.equal(w.files.has(CPU_DROPIN_NAME), false);
    assert.equal(w.logs.filter((l) => /would set Nice=0 and CPUWeight=100/.test(l)).length, mode === 'warn' ? 1 : 0);
  }
});

test('a failed set-property is said once and tried again; "off" keeps the drop-in until the weight is back', async () => {
  const { w, units } = world();
  w.failSet = true;
  await units.tick();
  await units.tick();
  assert.equal(w.logs.filter((l) => /could not set its CPU share/.test(l)).length, 1);
  assert.equal(w.calls.filter((c) => c === SET).length, 2);
  w.failSet = false;
  await units.tick();
  assert.equal(w.weight, '100');
  w.mode = 'off';
  w.failSet = true;
  await units.tick();
  assert.equal(w.files.has(CPU_DROPIN_NAME), true);
});

test('a stopped unit, one whose cpu controller is off, and one the kernel keeps lower', async () => {
  const stopped = world({ active: false });
  await stopped.units.tick();
  assert.deepEqual(stopped.w.calls, ['daemon-reload'], 'it starts with the drop-in');
  const noController = world({ weight: '-' });
  await noController.units.tick();
  assert.deepEqual(noController.w.calls, ['daemon-reload']);
  assert.match(noController.w.logs.join('\n'), /cpu controller is off/);
  const held = world({ holds: true });
  await held.units.tick();
  await held.units.tick();
  assert.equal(held.w.logs.filter((l) => /cpu\.weight is still 50/.test(l)).length, 1);
});

test('the mode: enforce unset, off off a real machine, warn for anything unknown; the unit file\'s weight is read', () => {
  assert.equal(runnerCpuMode(true), 'enforce');
  assert.equal(runnerCpuMode(true, 'off'), 'off');
  assert.equal(runnerCpuMode(true, 'yes'), 'warn');
  assert.equal(runnerCpuMode(false, 'enforce'), 'off');
  assert.equal(unitCpuWeight('[Service]\nNice=10\nCPUWeight=50\n'), 50);
  assert.equal(unitCpuWeight('[Service]\n'), undefined);
});

// w11602 (lothsahn, 2026-12-26: "Shouldn't all builds be normal priority?"): a Linux CI runner gets the same CPU share as a
// worker build. Builds run at systemd's defaults (nice 0, CPUWeight 100, machine/ciFirst.ts, w10397), while biscuit's runner
// units still said Nice=10 and CPUWeight=50 (w2896), so a CI job got half of a build's share. RunnerUnits (runnerUnits.ts)
// gives every runner unit CPU_DROPIN and sets the weight of a running one with `systemctl --user set-property --runtime`,
// which restarts nothing. Between two cgroups the weight alone decides; Nice only orders threads inside one, so a listener
// that runs keeps its old nice until its next start and no runner is restarted for it.
import type { UnitShow } from './runnerUnits.ts';

export const CPU_DROPIN_NAME = 'ff-runner-cpu.conf';
/** systemd's default CPUWeight, the one worker builds' scopes run at (ciFirst.ts BISCUIT_CI_FIRST). */
export const NORMAL_CPU_WEIGHT = 100;
export const CPU_DROPIN = [
  '# Written by FF Factory (w11602): CI jobs get the same CPU share as worker builds. Back to the unit\'s own values:',
  '# "runnerCpuEqual": "off" in daemon.json.',
  '[Service]',
  'Nice=0',
  `CPUWeight=${NORMAL_CPU_WEIGHT}`,
  '',
].join('\n');

export type RunnerCpuMode = 'off' | 'warn' | 'enforce';

/**
 * daemon.json runnerCpuEqual: unset or "enforce" keeps runners at the normal share, "off" gives a unit its own values back,
 * "warn" or anything else only logs.
 */
export function runnerCpuMode(real: boolean, configured?: unknown): RunnerCpuMode {
  if (!real) return 'off';
  if (configured === undefined) return 'enforce';
  return configured === 'off' || configured === 'enforce' ? configured : 'warn';
}

export interface RunnerCpuDeps {
  mode(): RunnerCpuMode;
  /** CPUWeight in the unit file itself; undefined when it sets none. */
  ownWeight(unit: string): number | undefined;
  removeDropin(unit: string, name: string): void;
  /** A cgroup's cpu.weight as the kernel holds it ('-' when the cpu controller is off there). */
  cgroupWeight(cgroup: string): string;
}

/** What setting a unit's weight needs of RunnerUnits. */
export interface RunnerCpuUnit {
  unit: string;
  systemctl(args: string[]): Promise<string>;
  show(out: string): UnitShow;
  log(text: string): void;
  sayOnce(key: string, text: string): void;
}

/** Sets a running unit's weight to `want` when the kernel holds another; answers whether nothing is left to do. */
export async function applyWeight(d: RunnerCpuDeps, u: RunnerCpuUnit, want: number): Promise<boolean> {
  const read = async () => {
    const s = u.show(await u.systemctl(['show', '-p', 'ActiveState', '-p', 'ControlGroup', u.unit]));
    return s.activeState === 'active' && s.controlGroup ? d.cgroupWeight(s.controlGroup) : undefined;
  };
  const had = await read();
  if (had === undefined || had === String(want)) return true;
  if (had === '-') {
    u.sayOnce('cpu-controller', 'the cpu controller is off for its cgroup: its nice decides, and changes at its next start');
    return true;
  }
  await u.systemctl(['set-property', '--runtime', u.unit, `CPUWeight=${want}`]);
  const now = await read();
  if (now !== undefined && now !== String(want)) {
    u.sayOnce(`cpu-held/${want}`, `cpu.weight is still ${now} after CPUWeight=${want} was set: tried again each pass`);
    return false;
  }
  u.log(`cpu.weight ${had} -> ${want}, the runner and its job left running`);
  return true;
}

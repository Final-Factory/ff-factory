import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MachinePlatform } from '../shared/types.ts';
import { FEATURE_KEYS, baselineDrift, featureFlags } from '../shared/machineBaseline.ts';
import { FLAG_DEFAULTS, MACHINE_FLAG_DEFAULTS, effectiveFlag, standardGaps } from '../shared/machineStandard.ts';
import { runnerFirstSettings } from './installLeftovers.ts';
import { mainDaemonFacts } from './machineCensus.ts';

const OSES: readonly MachinePlatform[] = ['win32', 'darwin', 'linux'];
const IDS = [...new Set(['beast', 'lothdesktop', 'lothlaptop', 'biscuit', 'm3', 'm5', ...Object.keys(MACHINE_FLAG_DEFAULTS)])];
const HELD = ['playerCacheMode', 'smallLeavingsMode'] as const;

test('w11780: every switch runnerFirstSettings decides has the same default in the machine standard, on every machine', () => {
  const keys = Object.keys(runnerFirstSettings({})).filter((k) => (FEATURE_KEYS as readonly string[]).includes(k));
  for (const k of HELD) assert.ok(keys.includes(k), k);
  for (const k of keys) assert.ok(k in FLAG_DEFAULTS, `${k} has no FLAG_DEFAULTS entry`);
  for (const os of OSES) {
    for (const id of IDS) {
      const runs = runnerFirstSettings({ id }, os) as unknown as Record<string, unknown>;
      for (const k of keys) assert.equal(effectiveFlag(os, k, 'unset', id), JSON.stringify(runs[k]), `${k} unset on ${id} (${os})`);
    }
  }
});

test("w11780: the main daemon's switches show on where unset, warn on m5, and a value set by hand as it is", () => {
  const modes = (id: string, platform: MachinePlatform, cfg: Record<string, unknown> = {}) => {
    const m = mainDaemonFacts({ id, platform, info: { baseline: { flags: featureFlags(cfg) } } }).modes;
    return HELD.map((k) => m[k]);
  };
  assert.deepEqual(modes('biscuit', 'linux'), ['"on"', '"on"']);
  assert.deepEqual(modes('lothlaptop', 'win32'), ['"on"', '"on"']);
  assert.deepEqual(modes('m3', 'darwin'), ['"on"', '"on"']);
  assert.deepEqual(modes('m5', 'darwin'), ['"warn"', '"warn"']);
  assert.deepEqual(modes('lothdesktop', 'win32', { playerCacheMode: 'warn' }), ['"warn"', '"on"']);
});

test("w11780: m5's own default is no gap to the standard, and drift shows the values m3 and m5 run by", () => {
  const flags = { playerCacheMode: 'unset', smallLeavingsMode: 'unset' };
  assert.deepEqual(standardGaps('darwin', flags, undefined, 'm5'), []);
  assert.deepEqual(standardGaps('darwin', flags, undefined, 'm3'), []);
  assert.deepEqual(standardGaps('win32', { playerCacheMode: '"warn"' }, undefined, 'lothdesktop').map((g) => [g.value, g.standard]), [['"warn"', '"on"']]);
  const drift = baselineDrift(['m3', 'm5'].map((id) => ({ id, platform: 'darwin' as const, baseline: { tools: {}, flags } }))).get('darwin');
  assert.deepEqual(drift?.map((d) => [d.key, d.values]), HELD.map((k) => [`flag.${k}`, [{ value: '"on"', machines: ['m3'] }, { value: '"warn"', machines: ['m5'] }]]));
});

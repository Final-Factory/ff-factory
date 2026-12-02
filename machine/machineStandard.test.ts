import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baselineDrift, FEATURE_KEYS, featureFlags } from '../shared/machineBaseline.ts';
import { FLAG_DEFAULTS, OS_KEYS, ROLE_KEYS, STANDARD, standardGaps, standardLine, standardOf } from '../shared/machineStandard.ts';

const keys: readonly string[] = FEATURE_KEYS;

test('every key the standard names is a daemon feature key or a portal setting', () => {
  for (const k of [...Object.keys(FLAG_DEFAULTS), ...Object.keys(OS_KEYS), ...ROLE_KEYS, ...Object.keys(STANDARD)]) {
    assert.ok(keys.includes(k) || ['portal.slotRepos', 'portal.belowNormal'].includes(k), k);
  }
});

test('unset and its default are one value, so they are no drift (lothdesktop\'s explicit "warn" against BEAST\'s unset)', () => {
  const d = baselineDrift([
    { id: 'beast', platform: 'win32', baseline: { tools: {}, flags: { readLog: 'unset', longRuns: 'unset', hostRestage: 'unset' } } },
    { id: 'lothdesktop', platform: 'win32', baseline: { tools: {}, flags: { readLog: '"warn"', longRuns: '"warn"', hostRestage: '"on"' } } },
  ]).get('win32') ?? [];
  assert.deepEqual(d.map((x) => x.key), ['flag.hostRestage']);
  assert.deepEqual(d[0].values.map((v) => v.value).sort(), ['"on"', '"warn"']);
});

test('a role key, a helper not read yet and a key of another OS are never drift', () => {
  const d = baselineDrift([
    { id: 'beast', platform: 'win32', baseline: { tools: {}, flags: { winCiFirst: 'unset', 'install.nodeRule': 'tailnet', pathFence: '"warn"' } } },
    { id: 'lothdesktop', platform: 'win32', baseline: { tools: {}, flags: { winCiFirst: '"enforce"', 'install.nodeRule': 'unread', pathFence: 'unset' } } },
  ]);
  assert.equal(d.get('win32'), undefined);
});

test('a machine is off the standard where it runs a weaker stage, and a stronger stage it never ran needs a go', () => {
  const flags = featureFlags({ storeLock: 'off', updateLock: 'enforce', workerIntegrity: 'low', workerIntegrityLockGameData: true }, {});
  const gaps = standardGaps('win32', flags, { slotRepos: 'unset', belowNormal: 'on', librarySeed: 'set', commitCheck: 'on' });
  const by = Object.fromEntries(gaps.map((g) => [g.key, g]));
  assert.equal(by.storeLock.standard, '"on"');
  assert.equal(by.storeLock.needsGo, true);
  assert.equal(by['portal.slotRepos'].needsGo, false, 'the brief asked for slot repos everywhere');
  assert.equal(by.updateLock, undefined);
  assert.equal(by.workerIntegrity, undefined);
  assert.equal(by['portal.belowNormal'], undefined);
  assert.equal(by.winCiFirst, undefined, 'a role key has no standard');
  assert.equal(by.pathFence, undefined, 'pathFence does not act on Windows');
  assert.match(standardLine(gaps) ?? '', /storeLock "off" \(standard "on", needs a go\)/);
});

test('a machine on the standard has no line, and a key an older daemon does not report is left out', () => {
  const std: Record<string, string> = {};
  for (const k of keys) {
    const v = standardOf('darwin', k);
    if (v !== undefined) std[k] = v;
  }
  assert.equal(standardLine(standardGaps('darwin', std, { slotRepos: 'all' })), undefined);
  assert.deepEqual(standardGaps('darwin', {}, undefined), []);
});

test('a move to a weaker stage needs no go', () => {
  const gaps = standardGaps('linux', { workerCaps: '"enforce"' });
  assert.deepEqual(gaps, [{ key: 'workerCaps', value: '"enforce"', standard: '"warn"', needsGo: false }]);
});

test('helperHeal and longRuns are compared on every OS (w7755 review)', () => {
  const gaps = standardGaps('darwin', { helperHeal: '"off"', longRuns: '"off"' });
  assert.deepEqual(gaps.map((g) => g.key), ['helperHeal', 'longRuns']);
  const d = baselineDrift([
    { id: 'a', platform: 'linux', baseline: { tools: {}, flags: { helperHeal: '"off"' } } },
    { id: 'b', platform: 'linux', baseline: { tools: {}, flags: { helperHeal: 'unset' } } },
  ]).get('linux') ?? [];
  assert.deepEqual(d.map((x) => x.key), ['flag.helperHeal']);
});

test('workerSsh refuse is the standard: a machine on it has no gap, and one unset needs a go (w7761 review)', () => {
  assert.deepEqual(standardGaps('win32', { workerSsh: '"refuse"' }), []);
  assert.deepEqual(standardGaps('win32', { workerSsh: 'unset' }), [{ key: 'workerSsh', value: '"off"', standard: '"refuse"', needsGo: true }]);
});

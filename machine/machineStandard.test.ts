import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baselineDrift, FEATURE_KEYS, featureFlags } from '../shared/machineBaseline.ts';
import { FLAG_DEFAULTS, HEAL, OS_KEYS, PORTAL_HEAL, ROLE_KEYS, STANDARD, healKeep, healPortalToStandard, healToStandard, withKeep, healTurnsConfigOn, machineStandardMode, standardGaps, standardLine, standardOf } from '../shared/machineStandard.ts';
import { convergeDaemonConfig } from '../shared/machineConfig.ts';
import { healExplicit, healLines, machineStandardFlag } from '../scripts/worker/worker.ts';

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
  const flags = featureFlags({ storeLock: 'off', hostRestage: 'warn', updateLock: 'enforce', workerIntegrity: 'low', workerIntegrityLockGameData: true }, {});
  const gaps = standardGaps('win32', flags, { slotRepos: 'unset', belowNormal: 'off', librarySeed: 'set', commitCheck: 'on' });
  const by = Object.fromEntries(gaps.map((g) => [g.key, g]));
  assert.equal(by.storeLock.standard, '"on"');
  assert.equal(by.storeLock.needsGo, false, 'lothsahn approved it on 2026-12-02: the heal makes it');
  assert.equal(by.hostRestage.needsGo, false, 'lothsahn approved it on 2026-12-03: the heal makes it');
  assert.equal(by['portal.slotRepos'].needsGo, false, 'the brief asked for slot repos everywhere');
  assert.equal(by.updateLock, undefined);
  assert.equal(by.workerIntegrity, undefined);
  assert.equal(by['portal.belowNormal'], undefined);
  assert.equal(by.winCiFirst, undefined, 'a role key has no standard');
  assert.equal(by.pathFence, undefined, 'pathFence does not act on Windows');
  assert.match(standardLine(gaps) ?? '', /hostRestage "warn" \(standard "on"\)/);
  const off = standardGaps('win32', featureFlags({ workerTranscriptLabels: false }, {}), { belowNormal: 'on' });
  for (const k of ['workerTranscriptLabels', 'portal.belowNormal']) assert.equal(off.find((g) => g.key === k)?.needsGo, false, `${k}: lothsahn approved it (2026-12-03; below normal off: 2026-12-26, w10397)`);
  assert.match(standardLine(gaps) ?? '', /storeLock "off" \(standard "on"\)/);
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

test('workerSsh refuse is the standard: a machine on it has no gap, and one unset is healed with lothsahn\'s go (w7761 review)', () => {
  assert.deepEqual(standardGaps('win32', { workerSsh: '"refuse"' }), []);
  assert.deepEqual(standardGaps('win32', { workerSsh: 'unset' }), [{ key: 'workerSsh', value: '"off"', standard: '"refuse"', needsGo: false }]);
});

test('the heal raises each approved switch to its standard on every OS it acts on (w7745, lothsahn 2026-12-02)', () => {
  for (const os of ['win32', 'darwin', 'linux'] as const) {
    for (const [k, h] of Object.entries(HEAL)) {
      if (h.os && !h.os.includes(os)) continue;
      assert.equal(JSON.stringify(h.to), standardOf(os, k), `${k} on ${os}: the heal writes the standard`);
    }
  }
});

test('the heal raises only weaker stages, leaves the rest, and lets this run\'s flags win', () => {
  const d = { sharedLock: 'warn', updateLock: 'enforce', workerIsolation: 'configs', workerSsh: 'refuse', slotClaudeHome: 'custom', hostRestage: 'warn', runnerEnvHeal: 'off' };
  const h = healToStandard('win32', d, { heal: true, worktrees: 0, explicit: ['runnerEnvHeal'] });
  assert.equal(h.daemon.sharedLock, 'on');
  assert.equal(h.daemon.workerIsolation, 'home+path');
  assert.equal(h.daemon.updateLock, 'enforce');
  assert.equal(h.daemon.slotClaudeHome, 'custom', 'a value it does not know is never guessed at');
  assert.equal(h.daemon.hostRestage, 'on', 'lothsahn approved it on 2026-12-03');
  assert.equal(h.daemon.workerTranscriptLabels, true, 'lothsahn approved it on 2026-12-03 (Windows)');
  assert.equal(healToStandard('darwin', { hostRestage: 'warn' }, { heal: true, worktrees: 0 }).daemon.workerTranscriptLabels, undefined, 'transcript labels are a Windows switch');
  assert.equal(h.daemon.runnerEnvHeal, 'off', 'the flag of this run wins');
  assert.equal(h.daemon.workerIntegrityLockGameData, true);
  assert.equal(h.daemon.storeLock, 'on');
  assert.equal(h.daemon.runnerPlace, 'move');
  assert.equal(h.daemon.ffuSlotLease, 'on', 'lothsahn approved it on 2026-12-06 (w8630)');
  assert.equal(healToStandard('linux', { ffuSlotLease: 'off' }, { heal: true, worktrees: 0 }).daemon.ffuSlotLease, 'on', 'every OS, from off too');
  assert.equal(healToStandard('win32', { ffuSlotLease: 'start' }, { heal: true, worktrees: 0 }).daemon.ffuSlotLease, 'start', 'w5616 stage 3: the heal never lowers start (on plus the take at worker start) to on');
  assert.deepEqual(healKeep({}, { ffuSlotLease: 'off' }), ['ffuSlotLease'], '--ffu-slot-lease off keeps it off against the heal (the way back)');
  assert.equal(healToStandard('darwin', withKeep({ ffuSlotLease: 'off' }, ['ffuSlotLease']), { heal: true, worktrees: 0 }).daemon.ffuSlotLease, 'off');
  // w8814: the shared compile caches are a prototype on LothDesktop: off by default, in no heal, so only an explicit flag turns it on.
  assert.equal(h.daemon.ffuCacheShare, undefined, 'the heal never writes it');
  assert.equal(healToStandard('win32', { ffuCacheShare: 'on' }, { heal: true, worktrees: 0 }).daemon.ffuCacheShare, 'on', 'a machine that has it on keeps it');
  assert.equal('ffuCacheShare' in HEAL || 'ffuCacheShare' in STANDARD, false);
  assert.equal(FLAG_DEFAULTS.ffuCacheShare, '"off"');
  for (const os of ['win32', 'darwin', 'linux'] as const) assert.equal(standardOf(os, 'ffuCacheShare'), undefined, `${os}: a role key, left to the machine`);
  assert.equal(d.sharedLock, 'warn', 'the input is not changed');
  const mac = healToStandard('darwin', {}, { heal: true, worktrees: 0 });
  assert.equal(mac.daemon.workerIntegrityLockGameData, undefined, 'a Windows-only switch is not written on macOS');
});

test('storeLock and runnerPlace wait for slot repos; warn and a test install heal nothing', () => {
  const h = healToStandard('linux', { storeLock: 'off' }, { heal: true, worktrees: 2 });
  assert.equal(h.daemon.storeLock, 'off');
  assert.equal(h.daemon.runnerPlace, undefined);
  assert.deepEqual(h.waiting, ['storeLock (2 worktrees of the main clone left)', 'runnerPlace (2 worktrees of the main clone left)']);
  assert.match(healLines(h, false).join('\n'), /waits for slot repos/);
  const off = healToStandard('linux', { sharedLock: 'off' }, { heal: false, worktrees: 0 });
  assert.deepEqual(off, { daemon: { sharedLock: 'off' }, raised: [], waiting: [], kept: [] });
  assert.equal(machineStandardMode(undefined), 'heal');
  assert.equal(machineStandardMode('warn'), 'warn');
  assert.equal(machineStandardFlag('warn'), 'warn');
  assert.throws(() => machineStandardFlag('on'), /warn or heal/);
  assert.deepEqual(healExplicit({ sharedLock: 'warn', maxUnity: 2 }), ['sharedLock']);
});

test('the heal turns the machine config on only when no --machine-config is given and it is not on yet', () => {
  assert.equal(healTurnsConfigOn({}, { heal: true }), true);
  assert.equal(healTurnsConfigOn({ machineConfig: 'warn' }, { heal: true }), true);
  assert.equal(healTurnsConfigOn({ machineConfig: 'enforce' }, { heal: true }), false);
  assert.equal(healTurnsConfigOn({}, { heal: true, flag: 'warn' }), false, 'the run\'s flag wins');
  assert.equal(healTurnsConfigOn({}, { heal: false }), false);
});

test('turning enforce on over a stale file takes the portal afresh (LothDesktop: the old 15/10 GB disk guard never comes back)', () => {
  const file = JSON.stringify({ version: 1, id: 'lothdesktop', daemon: { slotClaudeHome: 'warn' }, portal: { diskWarnGB: 15, diskCriticalGB: 10 }, holds: {} });
  const c = convergeDaemonConfig({ daemon: { machineConfig: 'enforce', workerIntegrity: 'low', slotClaudeHome: 'on' }, id: 'lothdesktop', platform: 'win32', read: { state: 'read', text: file }, turnedOn: true });
  assert.equal(c.daemon.slotClaudeHome, 'on', 'daemon.json is kept');
  assert.deepEqual(c.base?.portal, {}, 'the portal section is refilled from the portal');
  assert.ok(c.adopted?.some((x) => x.startsWith('slotClaudeHome')));
});

test("w10397 (lothsahn, 2026-12-26: \"run unity at normal priority\"): the heal takes below-normal editors off in the file's portal section on every OS", () => {
  assert.equal(PORTAL_HEAL.unityBelowNormal.standard, 'portal.belowNormal');
  for (const os of ['win32', 'darwin', 'linux'] as const) {
    const unset = healPortalToStandard(os, { maxSandboxes: 4, slotRepos: 'all' }, { heal: true });
    assert.deepEqual(unset.portal, { maxSandboxes: 4, slotRepos: 'all', unityBelowNormal: false }, os);
    assert.deepEqual(unset.raised, ['unityBelowNormal: unset -> false'], os);
    assert.deepEqual(healPortalToStandard(os, undefined, { heal: true }).portal, { unityBelowNormal: false, slotRepos: 'all' }, 'an empty section (a turn-on just emptied it) too');
    const was = healPortalToStandard(os, { unityBelowNormal: true, slotRepos: 'all' }, { heal: true });
    assert.deepEqual(was.raised, ['unityBelowNormal: true -> false'], `${os}: what the standard before it wrote`);
    const same = { unityBelowNormal: false, slotRepos: 'all' };
    assert.equal(healPortalToStandard(os, same, { heal: true }).portal, same);
    assert.equal(healPortalToStandard(os, {}, { heal: false }).raised.length, 0, 'machineStandard warn changes nothing');
  }
});

test('w7745: --transcript-labels off keeps the labels off against the heal, as every healed switch\'s own flag does', () => {
  assert.deepEqual(healKeep({}, { workerTranscriptLabels: false }), ['workerTranscriptLabels']);
  const d = withKeep({ workerTranscriptLabels: false }, ['workerTranscriptLabels']);
  assert.equal(healToStandard('win32', d, { heal: true, worktrees: 0 }).daemon.workerTranscriptLabels, false);
  assert.deepEqual(healKeep(d, { workerTranscriptLabels: true }), [], '--transcript-labels on gives it back to the heal');
  assert.deepEqual(healExplicit({ workerTranscriptLabels: false, hostRestage: 'warn' }).sort(), ['hostRestage', 'workerTranscriptLabels']);
});

test('w7745: the heal raises slot repos to all in the file\'s portal section on every OS, from unset only', () => {
  for (const os of ['win32', 'darwin', 'linux'] as const) {
    const up = healPortalToStandard(os, { maxSandboxes: 4 }, { heal: true });
    assert.equal(up.portal?.slotRepos, 'all', os);
    assert.ok(up.raised.includes('slotRepos: unset -> "all"'), `${os}: ${up.raised.join('; ')}`);
  }
  for (const theirs of ['new', 'off'] as const) {
    const r = healPortalToStandard('linux', { slotRepos: theirs, unityBelowNormal: false }, { heal: true });
    assert.equal(r.portal?.slotRepos, theirs, `a person's ${theirs} stays`);
    assert.deepEqual(r.raised, []);
  }
  assert.equal(healPortalToStandard('darwin', {}, { heal: false }).raised.length, 0, 'machineStandard warn changes nothing');
});

test('w10363: every install and update raises the disk check of ffu-slot take to on, and a flag that lowers it lasts', () => {
  assert.equal(FLAG_DEFAULTS.ffuTakeAdmissionMode, '"on"');
  for (const os of ['win32', 'darwin', 'linux'] as const) {
    for (const daemon of [{}, { ffuTakeAdmissionMode: 'warn' }, { ffuTakeAdmissionMode: 'off' }]) {
      assert.equal(healToStandard(os, daemon, { heal: true, worktrees: 0 }).daemon.ffuTakeAdmissionMode, 'on', `${os} ${JSON.stringify(daemon)}`);
    }
  }
  // These switches' flags are not named as their daemon.json keys.
  const flags = { ffuTakeAdmissionMode: 'ffuTakeAdmission', ffuTakeSweepMode: 'ffuTakeSweep', ffuFirstSweepMode: 'ffuFirstSweep', deadSlotCacheMode: 'deadSlotCache', runnerTargetMode: 'runnerTargetCap' };
  for (const [key, flag] of Object.entries(flags)) {
    assert.deepEqual(healKeep({}, { [flag]: 'warn' }), [key], `${flag} warn is kept`);
    const lowered = withKeep({ [key]: 'warn' }, [key]);
    assert.equal(healToStandard('linux', lowered, { heal: true, worktrees: 0 }).daemon[key], 'warn', `a later update leaves ${key}`);
    assert.deepEqual(healKeep(lowered, { [flag]: 'on' }), [], `${flag} on gives it back to the heal`);
  }
});

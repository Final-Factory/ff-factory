// w9743: Windows Dev Drive Defender performance mode, trust, and scoped Dev Drive exclusions.
// Covers defenderArgs, parseDefenderOutput, elevatedCheck validation, ELEVATED_CODE membership,
// helperBaseline parsing/flags/drift, list_machines line formatting, and cross-machine baselineDrift.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { checkSteps, type CheckContext } from './elevatedCheck.ts';
import { ELEVATED_CODE } from './elevatedRoute.ts';
import { helperHealDecision } from './helperAsks.ts';
import { defenderArgs, defenderTarget, parseDefenderOutput } from './worker.ts';
import {
  devDriveDefenderFlag,
  devDriveDefenderLine,
  helperBaselineLine,
  helperBaselineScript,
  helperDrift,
  helperFlags,
  helperPrograms,
  parseHelperBaseline,
  readHelperBaseline,
  type DevDriveDefenderRecord,
} from '../../machine/helperBaseline.ts';
import { baselineDrift } from '../../shared/machineBaseline.ts';

const WIN_CTX: CheckContext = {
  platform: 'win32',
  root: 'D:\\work\\ffw',
  firewallScript: 'D:\\work\\ffw\\daemon\\src\\scripts\\worker\\firewall.ps1',
  defenderScript: 'D:\\work\\ffw\\daemon\\src\\scripts\\worker\\defender.ps1',
  devDriveScript: 'D:\\work\\ffw\\daemon\\src\\scripts\\worker\\devdrive.ps1',
  adminKeysFile: 'C:\\ProgramData\\ssh\\administrators_authorized_keys',
};

const PS_DEFENDER = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WIN_CTX.defenderScript!];

test('w9743: ELEVATED_CODE includes scripts/worker/defender.ps1 for the protected elevated copy', () => {
  assert.ok(ELEVATED_CODE.includes('scripts/worker/defender.ps1'));
});

test('w9743: defenderArgs omits -WorkerRoot when root is on the Dev Drive and includes it when outside', () => {
  const onDrive = defenderArgs('ensure', 'f', 'F:\\ffw');
  assert.ok(onDrive.includes('-Action') && onDrive.includes('ensure'));
  assert.ok(onDrive.includes('-Letter') && onDrive.includes('F'));
  assert.equal(onDrive.includes('-WorkerRoot'), false, 'F:\\ffw is already inside F:\\');

  const outside = defenderArgs('ensure', 'v', 'D:\\work\\ffw');
  assert.ok(outside.includes('-Letter') && outside.includes('V'));
  const idx = outside.indexOf('-WorkerRoot');
  assert.ok(idx >= 0 && outside[idx + 1] === 'D:\\work\\ffw');
});

test('w9743: parseDefenderOutput parses trailing FFW-DEFENDER JSON and rejects malformed lines', () => {
  const now = new Date('2026-12-18T08:00:00Z');
  const out = [
    'Dev Drive Defender (w9743): F: applied: excluded F:\\ (devDrive=True, trusted=True, performanceMode=True, excluded=True).',
    'FFW-DEFENDER {"action":"ensure","letter":"f","paths":["F:\\\\"],"devDrive":true,"trusted":true,"defenderAvailable":true,"performanceMode":true,"excluded":true,"changed":["excluded F:\\\\"]}',
  ].join('\r\n');
  const rec = parseDefenderOutput(out, now);
  assert.deepEqual(rec, {
    letter: 'F',
    paths: ['F:\\'],
    devDrive: true,
    trusted: true,
    performanceMode: true,
    excluded: true,
    defenderAvailable: true,
    checkedAt: '2026-12-18T08:00:00.000Z',
  });
  assert.equal(parseDefenderOutput('no marker here', now), undefined);
  assert.equal(parseDefenderOutput('FFW-DEFENDER {"letter":"bad"}', now), undefined);
});

test('w9743: checkSteps validates defender steps and refuses C:, drive roots, Users folders, and wrong scripts', () => {
  assert.deepEqual(checkSteps([{ kind: 'defender', args: [...PS_DEFENDER, '-Action', 'ensure', '-Letter', 'F'] }], WIN_CTX), []);
  assert.deepEqual(checkSteps([{ kind: 'defender', args: [...PS_DEFENDER, '-Action', 'remove', '-Letter', 'V', '-WorkerRoot', 'D:\\work\\ffw'] }], WIN_CTX), []);

  // Must refuse C: (system drive)
  const cDrive = checkSteps([{ kind: 'defender', args: [...PS_DEFENDER, '-Action', 'ensure', '-Letter', 'C'] }], WIN_CTX);
  assert.ok(cDrive.some((e) => /non-C drive letter/.test(e)), String(cDrive));

  // Must refuse drive root as WorkerRoot
  const rootVol = checkSteps([{ kind: 'defender', args: [...PS_DEFENDER, '-Action', 'ensure', '-Letter', 'V', '-WorkerRoot', 'D:\\'] }], WIN_CTX);
  assert.ok(rootVol.some((e) => /must not be a drive root/.test(e)), String(rootVol));

  // Must refuse C:\Users\... as WorkerRoot
  const usersDir = checkSteps([{ kind: 'defender', args: [...PS_DEFENDER, '-Action', 'ensure', '-Letter', 'V', '-WorkerRoot', 'C:\\Users\\loth\\ffw'] }], WIN_CTX);
  assert.ok(usersDir.some((e) => /must not be under Users/.test(e)), String(usersDir));

  // Must refuse WorkerRoot outside c.root
  const outsideRoot = checkSteps([{ kind: 'defender', args: [...PS_DEFENDER, '-Action', 'ensure', '-Letter', 'V', '-WorkerRoot', 'E:\\other\\dir'] }], WIN_CTX);
  assert.ok(outsideRoot.some((e) => /not under the worker root/.test(e)), String(outsideRoot));

  // Must refuse wrong script
  const wrongScript = checkSteps([{ kind: 'defender', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\evil.ps1', '-Action', 'ensure', '-Letter', 'F'] }], WIN_CTX);
  assert.ok(wrongScript.some((e) => /does not run this code's own defender\.ps1/.test(e)), String(wrongScript));

  // Must refuse unknown parameter
  const badFlag = checkSteps([{ kind: 'defender', args: [...PS_DEFENDER, '-Action', 'ensure', '-Letter', 'F', '-Command', 'calc'] }], WIN_CTX);
  assert.ok(badFlag.some((e) => /not a parameter its script takes/.test(e)), String(badFlag));
});

test('w9743: helperBaselineScript reads Defender unelevated and parseHelperBaseline parses perf + exclusions', () => {
  const p = helperPrograms('F:\\ffw', 1, []);
  const script = helperBaselineScript(p, 'F:\\ffw\\tmp');
  assert.ok(script.includes('Get-MpPreference'), 'queries Defender preferences read-only');
  assert.doesNotMatch(script, /Set-MpPreference|Add-MpPreference|Remove-MpPreference/);

  const parsed = parseHelperBaseline([
    'sshd none',
    'defender-perf 1',
    'defender-excl F:\\;D:\\work\\ffw',
    'read apps=1 addrs=1 inbound=1',
    'stale=0',
  ].join('\r\n'));
  assert.equal(parsed?.defenderPerf, 1);
  assert.deepEqual(parsed?.defenderExcl, ['f:', 'd:\\work\\ffw']);

  const hidden = parseHelperBaseline([
    'sshd none',
    'defender-perf 0',
    'defender-excl hidden-or-none',
    'read apps=1 addrs=1 inbound=1',
    'stale=0',
  ].join('\r\n'));
  assert.equal(hidden?.defenderPerf, 0);
  assert.equal(hidden?.defenderExcl, 'hidden-or-none');

  // w9852: the script drops Windows 11's unelevated "N/A: Must be an administrator ..." placeholder ...
  assert.ok(script.includes("-notmatch '^N/A'"), 'script filters the N/A placeholder');
  assert.ok(helperBaselineScript(p, 'F:\\ffw\\tmp', 'F:\\ffw').includes("[System.IO.DriveInfo]'F:\\').DriveFormat"), 'root file system falls back to DriveInfo unelevated (w9852)');
  // ... and a helper still on the old script that prints it is read as hidden, not as a one-entry path list.
  const na = parseHelperBaseline([
    'sshd none',
    'defender-perf 1',
    'defender-excl N/A: Must be an administrator to view exclusions',
    'read apps=1 addrs=1 inbound=1',
    'stale=0',
  ].join('\r\n'));
  assert.equal(na?.defenderExcl, 'hidden-or-none');
  const unc = parseHelperBaseline(['sshd none', 'defender-excl \\\\host\\share;V:\\', 'read apps=1 addrs=1 inbound=1', 'stale=0'].join('\r\n'));
  assert.deepEqual(unc?.defenderExcl, ['\\\\host\\share', 'v:']);
  const okRec: DevDriveDefenderRecord = { letter: 'V', paths: ['V:\\', 'V:\\ffw'], devDrive: true, trusted: true, performanceMode: true, excluded: true, defenderAvailable: true, checkedAt: '2026-12-18T08:00:00Z' };
  assert.equal(devDriveDefenderFlag('V', okRec, na), 'ok (excluded, performance mode on, trusted)');
  // A real visible list without the recorded paths still reads missing.
  const real = parseHelperBaseline(['sshd none', 'defender-perf 1', 'defender-excl D:\\other', 'read apps=1 addrs=1 inbound=1', 'stale=0'].join('\r\n'));
  assert.equal(devDriveDefenderFlag('V', okRec, real), 'exclusion missing');
});

test('w9743: devDriveDefenderFlag, helperDrift, helperHealDecision, and devDriveDefenderLine', () => {
  const okRec: DevDriveDefenderRecord = {
    letter: 'F',
    paths: ['F:\\'],
    devDrive: true,
    trusted: true,
    performanceMode: true,
    excluded: true,
    defenderAvailable: true,
    checkedAt: '2026-12-18T08:00:00Z',
  };
  const liveHidden = { sshd: false, defenderPerf: 1, defenderExcl: 'hidden-or-none' as const, ok: [], missing: [], wide: [], public: [], addressesRead: [], addressesFailed: [], stale: 0 };
  const liveOff = { ...liveHidden, defenderPerf: 0 };
  const liveMissingExcl = { ...liveHidden, defenderExcl: ['d:\\other'] };

  assert.equal(devDriveDefenderFlag(undefined, undefined, liveHidden), 'ok (no Dev Drive)');
  assert.equal(devDriveDefenderFlag('F', okRec, liveHidden), 'ok (excluded, performance mode on, trusted)');
  assert.equal(devDriveDefenderFlag('F', { ...okRec, devDrive: false, trusted: false }, liveHidden), 'ok (excluded, performance mode on, plain ReFS)');
  assert.equal(devDriveDefenderFlag('F', { ...okRec, defenderAvailable: false, excluded: false, performanceMode: false }, liveHidden), 'ok (Defender not available)');
  assert.equal(devDriveDefenderFlag('F', okRec, liveOff), 'performance mode off');
  assert.equal(devDriveDefenderFlag('F', okRec, liveMissingExcl), 'exclusion missing');
  assert.equal(devDriveDefenderFlag('V', okRec, liveHidden), 'missing', 'letter changed from F to V');
  assert.equal(devDriveDefenderFlag('F', undefined, liveHidden), 'missing');
  assert.equal(devDriveDefenderFlag('F', { ...okRec, trusted: false }, liveHidden), 'untrusted');

  // Drift and heal trigger on missing / performance mode off
  const driftMissing = helperDrift({ 'install.devDriveDefender': 'missing' });
  assert.deepEqual(driftMissing, ['devDriveDefender missing']);
  const heal = helperHealDecision({ update: true, elevated: false, console: false, desktop: true, heal: 'on', drift: driftMissing, declined: undefined });
  assert.equal(heal.run, true);
  assert.equal(heal.onDesktop, true);

  // Configured ok produces zero drift
  assert.deepEqual(helperDrift({ 'install.devDriveDefender': 'ok (excluded, performance mode on, trusted)' }), []);
  assert.deepEqual(helperDrift({ 'install.devDriveDefender': 'ok (no Dev Drive)' }), []);

  // list_machines line shown on Windows only
  assert.equal(devDriveDefenderLine('win32', { 'install.devDriveDefender': 'ok (excluded, performance mode on, trusted)' }), 'Dev Drive Defender (w9743): ok (excluded, performance mode on, trusted)');
  assert.equal(devDriveDefenderLine('darwin', { 'install.devDriveDefender': 'ok (excluded, performance mode on, trusted)' }), undefined);
  assert.equal(devDriveDefenderLine('win32', {}), undefined);
});

test('w9743: readHelperBaseline reads root.json devDrive + devDriveDefender and produces zero cross-machine drift between F: and V:', async () => {
  const makeRootJson = (letter: string, configured: boolean) => JSON.stringify({
    devDrive: { vhdx: `D:\\work\\devdrive.vhdx`, letter, maxGB: 300, inUse: true },
    ...(configured ? {
      devDriveDefender: {
        letter,
        paths: [`${letter}:\\`],
        devDrive: true,
        trusted: true,
        performanceMode: true,
        excluded: true,
        defenderAvailable: true,
        checkedAt: '2026-12-18T08:00:00Z',
      },
    } : {}),
  });
  const psOk = async () => 'sshd none\r\ndefender-perf 1\r\ndefender-excl hidden-or-none\r\nread apps=0 addrs=0 inbound=0\r\nstale=0';

  const beastFlags = await readHelperBaseline({
    root: 'F:\\ffw',
    pairs: 1,
    key: true,
    platform: 'win32',
    unity: [],
    ps: psOk,
    read: (f) => (f.endsWith('root.json') ? makeRootJson('F', true) : JSON.stringify({ root: path.win32.join('F:\\ffw', 'players'), count: 1 })),
  });
  const lothFlags = await readHelperBaseline({
    root: 'V:\\ffw',
    pairs: 1,
    key: true,
    platform: 'win32',
    unity: [],
    ps: psOk,
    read: (f) => (f.endsWith('root.json') ? makeRootJson('V', true) : JSON.stringify({ root: path.win32.join('V:\\ffw', 'players'), count: 1 })),
  });
  const unconfiguredFlags = await readHelperBaseline({
    root: 'V:\\ffw',
    pairs: 1,
    key: true,
    platform: 'win32',
    unity: [],
    ps: psOk,
    read: (f) => (f.endsWith('root.json') ? makeRootJson('V', false) : JSON.stringify({ root: path.win32.join('V:\\ffw', 'players'), count: 1 })),
  });

  assert.equal(beastFlags['install.devDriveDefender'], 'ok (excluded, performance mode on, trusted)');
  assert.equal(lothFlags['install.devDriveDefender'], 'ok (excluded, performance mode on, trusted)');
  assert.equal(unconfiguredFlags['install.devDriveDefender'], 'missing');

  // Same canonical value on F: and V: -> zero cross-machine baseline drift
  const noDrift = baselineDrift([
    { id: 'beast', platform: 'win32', baseline: { tools: {}, flags: { 'install.devDriveDefender': beastFlags['install.devDriveDefender'] } } },
    { id: 'lothdesktop', platform: 'win32', baseline: { tools: {}, flags: { 'install.devDriveDefender': lothFlags['install.devDriveDefender'] } } },
  ]);
  assert.equal(noDrift.get('win32'), undefined);

  // One missing -> baselineDrift flags it
  const hasDrift = baselineDrift([
    { id: 'beast', platform: 'win32', baseline: { tools: {}, flags: { 'install.devDriveDefender': beastFlags['install.devDriveDefender'] } } },
    { id: 'lothlaptop', platform: 'win32', baseline: { tools: {}, flags: { 'install.devDriveDefender': unconfiguredFlags['install.devDriveDefender'] } } },
  ]);
  assert.ok(hasDrift.get('win32')?.some((d) => d.key === 'flag.install.devDriveDefender'));

  // Helper baseline line includes devDriveDefender when missing
  const p = helperPrograms('V:\\ffw', 1, []);
  const fWithMissing = helperFlags(p, parseHelperBaseline(await psOk()), true, 'ok', 'missing');
  assert.match(helperBaselineLine('win32', fWithMissing) ?? '', /devDriveDefender missing/);
});

test('w9801: defenderTarget takes the installer Dev Drive whole, and a root on its own ReFS drive (BEAST F:\\ffw) as root-only', () => {
  assert.deepEqual(defenderTarget('v', 'D:\\work\\ffw', 'NTFS'), { letter: 'V', rootOnly: false });
  assert.deepEqual(defenderTarget(undefined, 'F:\\ffw', 'ReFS'), { letter: 'F', rootOnly: true });
  assert.equal(defenderTarget(undefined, 'D:\\work\\ffw', 'NTFS'), undefined, 'no Dev Drive, root on NTFS: nothing to configure');
  assert.equal(defenderTarget(undefined, 'C:\\ffw', 'ReFS'), undefined, 'never the system drive');
  assert.equal(defenderTarget(undefined, 'E:\\ffw', 'ReFS', 'E:'), undefined, 'never a non-C system drive');
  assert.equal(defenderTarget('C', 'C:\\ffw', 'NTFS'), undefined);
});

test('w9801: defenderArgs -RootOnly passes the worker root and checkSteps accepts it only on the named drive', () => {
  const ctx: CheckContext = { ...WIN_CTX, root: 'F:\\ffw', defenderScript: 'F:\\ffw\\daemon\\src\\scripts\\worker\\defender.ps1' };
  const ps = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ctx.defenderScript!];
  const args = defenderArgs('ensure', 'f', 'F:\\ffw', true);
  const i = args.indexOf('-WorkerRoot');
  assert.ok(i >= 0 && args[i + 1] === 'F:\\ffw' && args.includes('-RootOnly'));
  assert.deepEqual(checkSteps([{ kind: 'defender', args: [...ps, '-Action', 'ensure', '-Letter', 'F', '-WorkerRoot', 'F:\\ffw', '-RootOnly'] }], ctx), []);
  assert.match(checkSteps([{ kind: 'defender', args: [...ps, '-Action', 'ensure', '-Letter', 'F', '-RootOnly'] }], ctx).join(' '), /-RootOnly needs -WorkerRoot/);
  assert.match(checkSteps([{ kind: 'defender', args: [...ps, '-Action', 'ensure', '-Letter', 'G', '-WorkerRoot', 'F:\\ffw', '-RootOnly'] }], ctx).join(' '), /is not on G:/);
});

test('w9801: readHelperBaseline checks a root on its own ReFS drive (no root.json devDrive) instead of saying no Dev Drive', async () => {
  const slot = JSON.stringify({ root: path.win32.join('F:\\ffw', 'players'), count: 1 });
  const ps = (excl: string) => async () => `sshd none\r\ndefender-perf 1\r\ndefender-excl ${excl}\r\nrootfs ReFS\r\nread apps=0 addrs=0 inbound=0\r\nstale=0`;
  const unconfigured = await readHelperBaseline({ root: 'F:\\ffw', pairs: 1, key: true, platform: 'win32', unity: [], ps: ps('hidden-or-none'), read: (f) => (f.endsWith('root.json') ? '{}' : slot) });
  assert.equal(unconfigured['install.devDriveDefender'], 'missing');
  const rec = { letter: 'F', paths: ['F:\\ffw'], devDrive: true, trusted: true, performanceMode: true, excluded: true, defenderAvailable: true, checkedAt: '2026-12-18T15:00:00Z' };
  const rootJson = JSON.stringify({ devDriveDefender: rec });
  const ok = await readHelperBaseline({ root: 'F:\\ffw', pairs: 1, key: true, platform: 'win32', unity: [], ps: ps('F:\\ffw;D:\\other'), read: (f) => (f.endsWith('root.json') ? rootJson : slot) });
  assert.equal(ok['install.devDriveDefender'], 'ok (excluded, performance mode on, trusted)');
  const gone = await readHelperBaseline({ root: 'F:\\ffw', pairs: 1, key: true, platform: 'win32', unity: [], ps: ps('F:\\other'), read: (f) => (f.endsWith('root.json') ? rootJson : slot) });
  assert.equal(gone['install.devDriveDefender'], 'exclusion missing');
  const ntfs = await readHelperBaseline({ root: 'D:\\work\\ffw', pairs: 1, key: true, platform: 'win32', unity: [], ps: async () => 'sshd none\r\nrootfs NTFS\r\nread apps=0 addrs=0 inbound=0\r\nstale=0', read: (f) => (f.endsWith('root.json') ? '{}' : slot) });
  assert.equal(ntfs['install.devDriveDefender'], 'ok (no Dev Drive)');
});

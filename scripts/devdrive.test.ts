// w900: a worker install's Dev Drive (scripts/worker/devdrive.ts, devdrive.ps1, the helper's boot mount; docs/worker-install.md
// "The Dev Drive"). The PowerShell halves run here under PowerShell 7 with the Windows disk cmdlets faked
// (scripts/worker/test/devdrive-scenario.ps1) when `pwsh` is on the PATH (CI's Linux and Windows runners have it; FF_PWSH names
// another); the real VHDX is made, remounted and re-run by scripts/worker/test/devdrive-e2e.ts on a Windows runner.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cancelledGrow, carryDevDrive, claudeSlug, decideDevDrive, DEV_DRIVE_SIZES, defaultMaxGB, devDriveDirs, devDriveNeedGB, devDriveGuard, linkRootFolders, liveDumpRetireDecision, moveSandboxes, ourLiveDumpPath, parseDevDriveOutput, type MoveDeps, type PoolRec } from './worker/devdrive.ts';
import { daemonJson, devDriveFlags, layoutOf, manifestFor, parseArgs, planUpdate, preflightProblems, type Facts, type InstallOptions, type Manifest } from './worker/worker.ts';
import { saveWork } from '../server/saveWork.ts';
import { fenceToRoot } from '../server/cleanup.ts';
import { roomLevel } from '../server/hostHealth.ts';
import { linkTarget } from '../server/fsLink.ts';
import { tmpDir } from '../server/testTmp.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PWSH = process.env.FF_PWSH || 'pwsh';
const hasPwsh = spawnSync(PWSH, ['-NoProfile', '-Command', '1'], { env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' } }).status === 0;
const needPwsh = hasPwsh ? false : 'PowerShell 7 (pwsh) is not installed here';
// The faked disks are for computers that have none. On a real Windows the same mount (attach, the letter, a taken letter, the repointing
// of daemon.json, the pool's record, the junctions and a worktree) runs against a real VHDX in scripts/worker/test/devdrive-e2e.ts, where
// the Storage cmdlets are the real ones and no stub can stand in for them reliably (the stubbed Set-Partition was bypassed on the runner).
const needFake = process.platform === 'win32' ? 'covered by devdrive-e2e.ts on a real Windows' : needPwsh;
// w6476: removed when this file's process exits, whatever a test did or did not remove itself.
const tmp = (name: string) => tmpDir(`w900-${name}-`);

// ---------------------------------------------------------------- the letter

/** Select-DriveLetter (scripts/privileged/devdrive-lib.ps1) on the lists given. */
function pick(o: { inUse?: string[]; mapped?: string[]; reserved?: string[]; skip?: string[]; prefer?: string }): { letter: string | null; rejected: Record<string, string> } {
  const arr = (a: string[] = []) => (a.length ? `@(${a.map((x) => `'${x}'`).join(',')})` : '@()');
  const script = `. '${path.join(HERE, 'privileged', 'devdrive-lib.ps1')}'
$r = Select-DriveLetter -InUse ${arr(o.inUse)} -Mapped ${arr(o.mapped)} -Reserved ${arr(o.reserved)} -Skip ${arr(o.skip)} -Prefer '${o.prefer ?? ''}'
@{ letter = $r.Letter; rejected = $r.Rejected } | ConvertTo-Json -Compress`;
  const out = execFileSync(PWSH, ['-NoProfile', '-Command', script], { encoding: 'utf8', env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' } });
  return JSON.parse(out);
}

const ALL = 'ABCDEFGHIJKLMNOPQRSTUV'.split('');

test('letters: the first free one from V: down', { skip: needPwsh }, () => {
  assert.equal(pick({ inUse: ['C', 'D', 'F'] }).letter, 'V');
  assert.equal(pick({}).letter, 'V');
  assert.equal(pick({ inUse: ['V'] }).letter, 'U');
  assert.equal(pick({ inUse: ['V', 'U', 'T'] }).letter, 'S');
  // W: to Z: are never tried (Z: is where a share is mapped first), even when everything below is gone.
  assert.equal(pick({ inUse: ALL }).letter, null);
});

test('letters: a letter in use, mapped to a network share, reserved by Windows or excluded is passed over, and says why', { skip: needPwsh }, () => {
  const r = pick({ inUse: ['C', 'D', 'V'], mapped: ['U'], reserved: ['T', 'S'], skip: ['R'] });
  assert.equal(r.letter, 'Q');
  assert.deepEqual(r.rejected, { V: 'in use', U: 'mapped network drive', T: 'reserved by Windows for another volume', S: 'reserved by Windows for another volume', R: 'excluded' });
  // Case and a colon do not matter; a list in one string neither (what a task's -Skip "U,T" carries).
  assert.equal(pick({ inUse: ['v:'], mapped: ['u'] }).letter, 'T');
  assert.equal(pick({ skip: ['V,U;T'] }).letter, 'S');
});

test('letters: A: and B: only when nothing else is free, B: before A:', { skip: needPwsh }, () => {
  const c = ALL.filter((l) => l >= 'C');
  assert.equal(pick({ inUse: c }).letter, 'B');
  assert.equal(pick({ inUse: [...c, 'B'] }).letter, 'A');
  assert.equal(pick({ inUse: c, mapped: ['B'] }).letter, 'A');
  assert.equal(pick({ inUse: c, reserved: ['B', 'A'] }).letter, null);
  // Not before: with D: free it is D:, never A: or B:.
  assert.equal(pick({ inUse: ALL.filter((l) => l >= 'E') }).letter, 'D');
});

test('letters: the drive keeps the letter it had; its own reservation does not count against it, another volume holding it does', { skip: needPwsh }, () => {
  assert.equal(pick({ prefer: 'T', reserved: ['T'] }).letter, 'T', "Windows reserved T: for this very volume when it first mounted");
  assert.equal(pick({ prefer: 'T', inUse: ['T'] }).letter, 'V', 'taken: the first free letter from V: down');
  assert.equal(pick({ prefer: 'T', mapped: ['T'], inUse: ['V'] }).letter, 'U');
  assert.equal(pick({ prefer: 'T', skip: ['T'] }).letter, 'V');
});


// ---------------------------------------------------------------- whose letter, without administrator rights (w1633)

/**
 * Get-OwnLetter (scripts/privileged/devdrive-lib.ps1) against faked Storage cmdlets. `image`: what Get-DiskImage answers
 * (null: it throws); `disks`: what Get-Disk lists; `parts`: each disk number's partitions. A session that is not elevated
 * gets the image with Attached but no Number, and `$img | Get-Disk` then fails (measured on lothdesktop, 2026-10-20).
 */
function ownLetter(o: { image: { Attached: boolean; Number?: number | null; DevicePath?: string } | null; disks?: { Number: number; Location: string }[]; parts?: Record<number, { DriveLetter: string; Size: number; Type: string }[]> }): string {
  const vhdx = 'D:\\work\\ffw\\devdrive.vhdx';
  const json = (v: unknown) => `'${JSON.stringify(v ?? null).replace(/'/g, "''")}' | ConvertFrom-Json`;
  const script = `. '${path.join(HERE, 'privileged', 'devdrive-lib.ps1')}'
$Vhdx = '${vhdx}'
$fakeImage = ${json(o.image)}
$fakeDisks = @(${json(o.disks ?? [])})
$fakeParts = ${json(o.parts ?? {})}
function Get-DiskImage { param($ImagePath, $ErrorAction) if ($null -eq $fakeImage) { throw 'Access denied' }; $fakeImage }
function Get-Disk { $fakeDisks | ForEach-Object { $_ } }
function Get-Partition { param($DiskNumber, $ErrorAction) $p = $fakeParts."$DiskNumber"; if (-not $p) { throw "No MSFT_Partition objects found with property 'DiskNumber' equal to '$DiskNumber'." }; $p }
'[' + (Get-OwnLetter) + ']'`;
  const file = path.join(tmp('own'), 'own.ps1');
  fs.writeFileSync(file, script);
  const out = execFileSync(PWSH, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' } });
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  return out.trim().replace(/^\[|\]$/g, '');
}

const V_PARTS = { 4: [{ DriveLetter: '', Size: 16_759_808, Type: 'Reserved' }, { DriveLetter: 'V', Size: 322_105_753_088, Type: 'Basic' }] };

test('w1633: a mounted Dev Drive counts as attached in a session that is not elevated (the image has no Number, only its DevicePath)', { skip: needPwsh }, () => {
  assert.equal(ownLetter({ image: { Attached: true, Number: null, DevicePath: '\\\\.\\PhysicalDrive4' }, parts: V_PARTS }), 'V', 'lothdesktop\'s case: the update read this as "not attached"');
  assert.equal(ownLetter({ image: { Attached: true, Number: 4, DevicePath: '\\\\.\\PhysicalDrive4' }, parts: V_PARTS }), 'V', 'elevated: the image\'s own Number');
  assert.equal(ownLetter({ image: null, disks: [{ Number: 2, Location: 'PCI Slot 0' }, { Number: 4, Location: 'D:\\work\\ffw\\devdrive.vhdx' }], parts: V_PARTS }), 'V', 'Get-DiskImage refused: the disk whose Location is the VHDX');
});

test('w1633: a Dev Drive that is really not mounted is still "not attached", so the update starts the elevated mount task', { skip: needPwsh }, () => {
  assert.equal(ownLetter({ image: { Attached: false, Number: null, DevicePath: '' }, parts: V_PARTS }), '', 'detached');
  assert.equal(ownLetter({ image: null, disks: [{ Number: 2, Location: 'PCI Slot 0' }], parts: V_PARTS }), '', 'no image answer and no disk is the VHDX');
  assert.equal(ownLetter({ image: { Attached: true, Number: null, DevicePath: '\\\\.\\PhysicalDrive4' }, parts: { 4: [{ DriveLetter: '', Size: 322_105_753_088, Type: 'Basic' }] } }), '', 'attached with no letter');
});

// ---------------------------------------------------------------- the boot mount (the helper's mount task, faked disks)

interface Scenario {
  attached: boolean;
  autoLetter?: string;
  inUse?: string[];
  mapped?: string[];
  reserved?: string[];
  state?: Record<string, unknown> | null;
  files?: Record<string, unknown>;
  /** grow (w1918): the VHDX's maximum, the volume that holds it, editors' command lines, diskpart failing. */
  sizeGB?: number;
  hostGB?: number;
  unity?: string[];
  expandFails?: boolean;
  /** dedup (w4502): the drive's free space, what the job gives back, the job failing. */
  freeGB?: number;
  dedupGainGB?: number;
  dedupFails?: boolean;
  /** w4509: polls the status reports Running before the job ends (-1 never), and a job that never shows as started. */
  dedupRunningPolls?: number;
  dedupNeverStarts?: boolean;
  /** w4517: ReFS dedup never turned on for the volume; this Windows has no ReFS dedup cmdlets. */
  dedupDisabled?: boolean;
  dedupUnavailable?: boolean;
}

/** Run the real ffsb-helper.ps1 mount against a faked PC; returns what it called and wrote. */
function boot(sc: Scenario, o: { letter?: string; flex?: boolean; skip?: string[]; action?: string } = {}) {
  const work = tmp('boot');
  const args = ['-NoProfile', '-File', path.join(HERE, 'worker', 'test', 'devdrive-scenario.ps1'), '-Helper', path.join(HERE, 'privileged', 'ffsb-helper.ps1'), '-Work', work, '-Scenario', JSON.stringify({ autoLetter: '', inUse: ['C', 'D'], mapped: [], reserved: [], state: null, files: {}, ...sc }), '-Letter', o.letter ?? 'V'];
  if (o.flex === false) args.push('-NoFlex');
  if (o.skip) args.push('-Skip', o.skip.join(','));
  if (o.action) args.push('-Action', o.action);
  const out = execFileSync(PWSH, args, { encoding: 'utf8', env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' } });
  fs.rmSync(work, { recursive: true, force: true });
  if (process.env.DEVDRIVE_DEBUG) console.log('boot scenario', JSON.stringify(sc), '=>', out);
  return JSON.parse(out) as { log: string; calls: string[]; held: string; result: { ok: boolean; detail: string } | null; state: { letter: string } | null; daemon: any; pool: PoolRec[] | null };
}

test("grow (w1918): the VHDX is detached, expanded to devdrive.json's wantGB, reattached at its letter and its volume extended; the state file then says the new maximum", { skip: needFake }, () => {
  const g = boot({ attached: true, autoLetter: 'V', state: { letter: 'V', maxGB: 80, wantGB: 112 }, sizeGB: 80, hostGB: 900 }, { action: 'grow' });
  assert.equal(g.result?.ok, true, JSON.stringify(g));
  assert.deepEqual(g.calls, ['Dismount-DiskImage', 'expand 114688', 'Mount-DiskImage', 'Resize-Partition V 112']);
  assert.match(g.result!.detail, /grew V: from 80 to 112 GB/);
  assert.equal((g.state as Record<string, unknown>).maxGB, 112);
  assert.equal('wantGB' in (g.state as Record<string, unknown>), false, 'the want is cleared once it is met');
  assert.equal(g.held, 'V', 'attached again at its letter');
});

test('grow (w1918): never smaller, never past the host volume, never under an editor, and a failed expand still reattaches the drive', { skip: needFake }, () => {
  const same = boot({ attached: true, autoLetter: 'V', state: { letter: 'V', maxGB: 112, wantGB: 80 }, sizeGB: 112 }, { action: 'grow' });
  assert.equal(same.result?.ok, true);
  assert.match(same.result!.detail, /already 112 GB .*never shrinks/);
  assert.deepEqual(same.calls, [], 'nothing detached');
  const huge = boot({ attached: true, autoLetter: 'V', state: { letter: 'V', maxGB: 80, wantGB: 5000 }, sizeGB: 80, hostGB: 900 }, { action: 'grow' });
  assert.equal(huge.result?.ok, false);
  assert.match(huge.result!.detail, /refused: 5000 GB is more than the/);
  assert.deepEqual(huge.calls, []);
  const ed = boot({ attached: true, autoLetter: 'V', state: { letter: 'V', maxGB: 80, wantGB: 112 }, sizeGB: 80, unity: ['"C:\\Unity\\Unity.exe" -projectPath V:\\ffw\\sandboxes\\slot1'] }, { action: 'grow' });
  assert.equal(ed.result?.ok, false);
  assert.match(ed.result!.detail, /refused: 1 Unity editor\(s\) use V:/);
  assert.deepEqual(ed.calls, []);
  const bad = boot({ attached: true, autoLetter: 'V', state: { letter: 'V', maxGB: 80, wantGB: 112 }, sizeGB: 80, expandFails: true }, { action: 'grow' });
  assert.equal(bad.result?.ok, false);
  assert.match(bad.result!.detail, /still 80 GB after diskpart expand vdisk/);
  assert.deepEqual(bad.calls, ['Dismount-DiskImage', 'expand 114688', 'Mount-DiskImage'], 'reattached all the same');
  assert.equal((bad.state as Record<string, unknown>).wantGB, 112, 'the want stays for the next try');
});

test('dedup (w4502, w4509): one full ReFS dedup pass on the drive, capped at 5 h and half the CPU, skipping files changed in the last hour; it waits for the background job and reports the free space before and after', { skip: needFake }, () => {
  const d = boot({ attached: true, autoLetter: 'V', state: { letter: 'V' }, freeGB: 60, dedupGainGB: 50, dedupRunningPolls: 3 }, { action: 'dedup' });
  assert.equal(d.result?.ok, true, JSON.stringify(d));
  assert.deepEqual(d.calls, ['Start-ReFSDedupJob V: full=True 5h cpu=50 minAge=1'], 'a full run: the daily incremental job never pairs copies made on different days');
  // w4509: the job runs on in the background after Start-ReFSDedupJob returns; the result is written once it has stopped.
  assert.equal((d as any).polls, 4, 'three polls while it runs, the fourth sees it stopped');
  assert.match(d.result!.detail, /full dedup job on V: .*\(4 polls\); free 60\.0 -> 110\.0 GB; job duration 00:43:00, saved 50\.0 GB on this run, processed 300\.0 GB, LastRunStatus 0/);
  const hung = boot({ attached: true, autoLetter: 'V', state: { letter: 'V' }, dedupRunningPolls: -1 }, { action: 'dedup' });
  assert.equal(hung.result?.ok, false, 'a job still running past its 5 h Duration plus 15 min is reported, not waited on for ever');
  assert.match(hung.result!.detail, /still running after .*\(630 polls\)/);
  const never = boot({ attached: true, autoLetter: 'V', state: { letter: 'V' }, dedupNeverStarts: true }, { action: 'dedup' });
  assert.equal(never.result?.ok, false);
  assert.match(never.result!.detail, /never seen running in 20 polls/);
  // w4517: every Dev Drive install registers the task; where dedup is off or missing it runs nothing and says why.
  const offd = boot({ attached: true, autoLetter: 'V', state: { letter: 'V' }, dedupDisabled: true }, { action: 'dedup' });
  assert.equal(offd.result?.ok, true, JSON.stringify(offd));
  assert.deepEqual(offd.calls, [], 'no job on a volume without dedup');
  assert.match(offd.result!.detail, /ReFS dedup is not enabled on V:.*nothing to run/);
  const none = boot({ attached: true, autoLetter: 'V', state: { letter: 'V' }, dedupUnavailable: true }, { action: 'dedup' });
  assert.equal(none.result?.ok, true);
  assert.deepEqual(none.calls, []);
  assert.match(none.result!.detail, /ReFS dedup is not available on V: .*not recognized.*nothing to run/);
  const off = boot({ attached: false, autoLetter: '', state: { letter: 'V' } }, { action: 'dedup' });
  assert.equal(off.result?.ok, false);
  assert.match(off.result!.detail, /V: is not mounted/);
  assert.deepEqual(off.calls, []);
  const bad = boot({ attached: true, autoLetter: 'V', state: { letter: 'V' }, dedupFails: true }, { action: 'dedup' });
  assert.equal(bad.result?.ok, false);
  assert.match(bad.result!.detail, /not ready/);
});

test('boot mount: a detached drive is attached and gets its letter back; an attached one is left alone', { skip: needFake }, () => {
  const a = boot({ attached: false, autoLetter: '', state: { letter: 'V' } });
  assert.deepEqual(a.calls, ['Mount-DiskImage', 'Set-Partition V']);
  assert.equal(a.result?.ok, true);
  assert.match(a.result!.detail, /attached .* as V:$/, 'no letter change to report');
  // Windows put it at some letter of its own on the way up (the lowest free one): it is moved to V:.
  assert.deepEqual(boot({ attached: false, autoLetter: 'E', state: { letter: 'V' } }).calls, ['Mount-DiskImage', 'Set-Partition V']);
  // Already attached and lettered: nothing is called (a second boot task, or the daemon's remount asking twice).
  const b = boot({ attached: true, autoLetter: 'V', state: { letter: 'V' } });
  assert.deepEqual(b.calls, []);
  assert.equal(b.result?.ok, true);
  assert.match(b.result!.detail, /V: is already there/);
});

test('boot mount: the letter in the state file wins over the one the task was installed with', { skip: needFake }, () => {
  const r = boot({ attached: false, state: { letter: 'T' } }, { letter: 'V' });
  assert.deepEqual(r.calls, ['Mount-DiskImage', 'Set-Partition T']);
  assert.equal(boot({ attached: true, autoLetter: 'T', state: { letter: 'T' } }, { letter: 'V' }).calls.length, 0);
});

test('boot mount: the letter is taken, so the next free one is used and everything that stored the old one is repointed', { skip: needFake }, () => {
  const files = {
    'daemon.json': { root: 'D:\\work\\ffw', sandboxes: { root: 'V:\\sandboxes', librarySeed: 'V:\\seed\\Library', librarySeedCopy: 'clone', maxSandboxes: 6 }, hostGuard: { hostDiskPaths: ['D:/'] } },
    'sandboxes.json': [
      { id: 'slot1', path: 'V:\\sandboxes\\slot1', logPath: 'V:\\sandboxes\\slot1\\Logs\\editor.log' },
      { id: 'slot2', path: 'V:\\sandboxes\\slot2' },
    ],
  };
  // V: is another volume's, U: a mapped share, T: reserved by Windows for a stick that is not plugged in: the drive goes to S:.
  const r = boot({ attached: false, inUse: ['C', 'D', 'V'], mapped: ['U'], reserved: ['T'], state: { letter: 'V', vhdx: 'D:\\work\\ffw\\devdrive.vhdx' }, files });
  assert.deepEqual(r.calls, ['Mount-DiskImage', 'Set-Partition S']);
  assert.equal(r.result?.ok, true);
  assert.match(r.result!.detail, /the letter changed from V: to S:/);
  assert.equal(r.state?.letter, 'S', 'the state file says where it is now');
  assert.equal(r.daemon.sandboxes.root, 'S:\\sandboxes');
  assert.equal(r.daemon.sandboxes.librarySeed, 'S:\\seed\\Library');
  assert.equal(r.daemon.sandboxes.maxSandboxes, 6, 'everything else is kept');
  assert.equal(r.daemon.root, 'D:\\work\\ffw', 'a path on another drive is not touched');
  assert.deepEqual(r.daemon.hostGuard.hostDiskPaths, ['D:/']);
  assert.deepEqual(r.pool?.map((x) => x.path), ['S:\\sandboxes\\slot1', 'S:\\sandboxes\\slot2']);
  assert.equal(r.pool?.[0].logPath, 'S:\\sandboxes\\slot1\\Logs\\editor.log');
});

test('boot mount: attached by Windows at a letter that is not the drive’s, it is moved to the right one when that is free, else to the next', { skip: needFake }, () => {
  assert.deepEqual(boot({ attached: true, autoLetter: 'E', state: { letter: 'V' } }).calls, ['Set-Partition V']);
  const r = boot({ attached: true, autoLetter: 'E', inUse: ['C', 'D', 'V'], state: { letter: 'V' } });
  assert.deepEqual(r.calls, ['Set-Partition U']);
});

test('boot mount: with no letter free from V: to A: it fails and says so, without touching anything', { skip: needFake }, () => {
  const r = boot({ attached: false, inUse: ALL, state: { letter: 'V' }, files: { 'daemon.json': { sandboxes: { root: 'V:\\sandboxes' } } } });
  assert.equal(r.result?.ok, false);
  assert.match(r.result!.detail, /no free drive letter from V: down to A:/);
  assert.equal(r.daemon.sandboxes.root, 'V:\\sandboxes');
});

test('boot mount: BEAST’s drive (no -Flex) still takes exactly the letter it was installed with', { skip: needFake }, () => {
  const r = boot({ attached: false, autoLetter: 'E', inUse: ['C', 'D'] }, { letter: 'F', flex: false });
  assert.deepEqual(r.calls, ['Mount-DiskImage', 'Set-Partition F']);
  assert.equal(r.result?.ok, true);
  // A fixed letter that is taken is not replaced (the old behaviour): Windows' own error is what the guard retries.
  assert.equal(boot({ attached: true, autoLetter: 'F' }, { letter: 'F', flex: false }).calls.length, 0);
});

// ---------------------------------------------------------------- the decisions

test('the Dev Drive is on by default for a new Windows install, off for an update, and never on a root that is already ReFS', () => {
  const win = { platform: 'win32' as const, hasOne: false, update: false };
  assert.equal(decideDevDrive({ ...win }).action, 'ensure', 'a new install: the default');
  assert.equal(decideDevDrive({ ...win, rootFileSystem: 'NTFS' }).action, 'ensure');
  assert.equal(decideDevDrive({ ...win, flag: 'off' }).action, 'none', '--no-dev-drive');
  assert.equal(decideDevDrive({ ...win, rootFileSystem: 'ReFS' }).action, 'none', "BEAST's F: needs none");
  assert.match(decideDevDrive({ ...win, rootFileSystem: 'ReFS' }).why, /already ReFS/);
  // An update (the portal runs one after every deploy, by itself) never makes one unless asked...
  assert.equal(decideDevDrive({ ...win, update: true }).action, 'none');
  assert.equal(decideDevDrive({ ...win, update: true, flag: 'on' }).action, 'ensure', '--dev-drive');
  // ...and keeps the one the install has (a re-run reuses it), unless told not to touch it.
  assert.equal(decideDevDrive({ ...win, update: true, hasOne: true }).action, 'ensure');
  assert.equal(decideDevDrive({ ...win, update: true, hasOne: true, flag: 'off' }).action, 'none');
  assert.equal(decideDevDrive({ ...win, update: true, hasOne: true, rootFileSystem: 'NTFS' }).action, 'ensure');
  for (const platform of ['darwin', 'linux'] as const) assert.equal(decideDevDrive({ platform, update: false, hasOne: false }).action, 'none');
});

test('the maximum size: what the pool needs from the measured sizes, capped by the host volume’s free space (w1910), and a flag', () => {
  const pool = (maxSandboxes: number, maxAgentsPerSandbox: number) => ({ maxSandboxes, maxAgentsPerSandbox });
  // The safe minimum, LothLaptop's pool (w1947: counted once on disk): 1 sandbox (30) + 1 agent (10) + shared (38) + the 20 GB clean-up room.
  assert.equal(devDriveNeedGB(pool(1, 1)), 98);
  assert.equal(DEV_DRIVE_SIZES.cleanupHeadroomGB, 20);
  // LothLaptop's install: about 869 GB free on D: (841 free + 28 the file had taken, the guard's reading). The old rule gave 1024.
  assert.deepEqual([defaultMaxGB(pool(1, 1), 869).gb, defaultMaxGB(pool(1, 1), 869).short], [98, undefined]);
  assert.match(defaultMaxGB(pool(1, 1), 869).why, /^98 GB: 1 sandbox x 30 \+ 1 agent x 10 \+ 38 shared \+ 20 clean-up room$/);
  // LothDesktop's pool (6 sandboxes, 2 agents each) wants 358; on its D: (186 GB free) it gets what D: holds less 30, and says so.
  assert.equal(devDriveNeedGB(pool(6, 2)), 358);
  const desk = defaultMaxGB(pool(6, 2), 186);
  assert.deepEqual([desk.gb, desk.short], [156, true]);
  assert.match(desk.why, /156 GB, the most the host volume holds \(186 GB free, 30 kept free\), where 6 sandboxes x 30 \+ 12 agents x 10/);
  // A big volume keeps a tenth of its free space.
  assert.equal(defaultMaxGB(pool(20, 6), 2000).gb, 1800);
  // No room for Windows' 50 GB minimum: no drive.
  assert.equal(defaultMaxGB(pool(1, 1), 79).gb, 0);
  assert.equal(defaultMaxGB(pool(1, 1), 80).gb, 50);
  // Free space unknown: the pool's need.
  assert.equal(defaultMaxGB(pool(2, 2), undefined).gb, 38 + 60 + 40 + 20);
  // Whatever the host and the pool, a new drive never starts with the host guard holding agents back (server/hostHealth.ts
  // roomLevel: the host's free space against what the file can still grow), the LothLaptop failure, and the host keeps 30 GB.
  const g = { criticalFreeGB: 10, hysteresisGB: 10 };
  for (const free of [80, 100, 186, 300, 869, 1500, 4000]) {
    for (const [s, a] of [[1, 1], [2, 2], [6, 2], [20, 6]]) {
      const { gb } = defaultMaxGB(pool(s, a), free);
      if (!gb) continue;
      assert.ok(gb >= 50 && gb <= free - 30, `${free} GB free, ${s}x${a}: ${gb}`);
      const fileGB = 0.4; // a new VHDX's file (docs/worker-install.md "The file": about 360 MB)
      assert.equal(roomLevel(free - fileGB, gb - fileGB, 'ok', g), 'ok', `${free} GB free, ${s}x${a}: ${gb}`);
    }
  }
  // The disk guard's own lines are not this rule's: a new machine with nothing passed gets 15 warn and 10 critical, and the
  // drive keeps the 20 GB clean-up line free at its fullest (lothsahn, w1951: "Let's set 10,15,20 as defaults in code for all new installs").
  const guard = devDriveGuard('D:\\', {}, { path: 'D:\\ffw\\devdrive.vhdx', maxGB: 112 });
  assert.deepEqual([guard.warnFreeGB, guard.criticalFreeGB, guard.devDriveMaxGB], [15, 10, 112]);
  assert.equal(DEV_DRIVE_SIZES.cleanupHeadroomGB, 20);
  const f = (...argv: string[]) => {
    const { opts, flags } = parseArgs(['update', ...argv]);
    return devDriveFlags(opts, flags);
  };
  assert.deepEqual(f(), {});
  assert.deepEqual(f('--dev-drive-max-gb', '600', '--dev-drive-skip', 'U,T'), { devDriveMaxGB: 600, devDriveSkip: 'U,T' });
  assert.deepEqual(f('--no-dev-drive'), { devDrive: 'off' });
  assert.deepEqual(f('--dev-drive'), { devDrive: 'on' });
  assert.deepEqual(f('--move-to-dev-drive'), { devDrive: 'on', moveToDevDrive: true });
  assert.throws(() => f('--dev-drive', '--no-dev-drive'), /contradict/);
  assert.throws(() => f('--dev-drive-max-gb', 'lots'), /whole number/);
  assert.throws(() => f('--dev-drive-skip', 'U:\\'), /drive letters/);
});

const GOOD: Facts = {
  platform: 'win32',
  elevated: false,
  nodeVersion: 'v22.17.1',
  git: [2, 50],
  gitLfs: true,
  claude: 'C:\\Users\\l\\.local\\bin\\claude.exe',
  rootState: 'missing',
  rootParentExists: true,
  freeGB: 81,
  portal: { ok: true, me: { id: 'lothdesktop', online: false, agents: [], sandboxes: [] } },
  credentialId: 'lothdesktop',
  loggedOn: true,
};
const OPTS = { root: 'D:\\work\\ffw', portalUrl: 'https://portal.example', maxSandboxes: 3, maxAgentsPerSandbox: 2, maxUnity: 2 };

test('preflight: the Dev Drive flags are checked, and a move needs every sandbox free of workers and editors', () => {
  const bad = (f: Partial<Facts>, o: Partial<InstallOptions> = {}) => preflightProblems({ ...GOOD, ...f }, { ...OPTS, ...o }).join('\n');
  assert.equal(bad({}, { devDrive: 'on', devDriveMaxGB: 600 }), '');
  assert.match(bad({}, { devDriveMaxGB: 20 }), /at least|from 50/);
  assert.match(bad({ platform: 'darwin' }, { devDrive: 'on' }), /Windows feature/);
  assert.match(bad({ sandboxAgents: ['Loth (a1b2, in slot2)'] }, { moveToDevDrive: true }), /1 agent\(s\) are in one: Loth \(a1b2, in slot2\)/);
  assert.match(bad({ sandboxEditors: 2 }, { moveToDevDrive: true }), /2 run\(s\) from D:\\work\\ffw\\sandboxes/);
  assert.match(bad({}, { moveToDevDrive: true, devDrive: 'off' }), /contradict/);
  assert.equal(bad({ sandboxAgents: [], sandboxEditors: 0 }, { moveToDevDrive: true }), '', 'free sandboxes: go');
});

// ---------------------------------------------------------------- daemon.json

const MANIFEST: Manifest = { installId: 'i', layout: 1, machineId: 'lothdesktop', portalUrl: 'https://portal.example', platform: 'win32', service: 'FFFactoryDaemon', slots: 6, repoUrl: 'https://github.com/x/y.git', createdAt: 't', updatedAt: 't', outside: [] };

test('daemon.json on the Dev Drive: the drive’s own paths, block-clone copies, and a host guard that watches the volume the VHDX grows on', () => {
  const l = layoutOf('D:\\work\\ffw');
  const o = { ...OPTS, token: 'ffm_x', repoUrl: 'u', service: 'FFFactoryDaemon', firewall: false, devDriveDirs: { ...devDriveDirs('v'), seedReady: true, blockClone: true } } as InstallOptions;
  const cfg = daemonJson(o, l, 'lothdesktop', undefined) as any;
  assert.equal(cfg.sandboxes.root, 'V:\\sandboxes', 'never the junction D:\\work\\ffw\\sandboxes');
  assert.equal(cfg.sandboxes.librarySeed, 'V:\\seed\\Library');
  assert.equal(cfg.sandboxes.librarySeedCopy, 'clone');
  assert.equal(cfg.root, 'D:\\work\\ffw');
  assert.deepEqual(cfg.extraRoots, ['V:\\sandboxes', 'V:\\seed'], "the clean-up's fence to the install folder counts the drive's folders as inside it");
  assert.deepEqual(cfg.hostGuard, { pollSeconds: 30, warnFreeGB: 15, criticalFreeGB: 10, hysteresisGB: 10, remountMinFreeGB: 30, hostDiskPaths: ['D:/'], reapBrowsersAfterHours: 0, reapEveryMinutes: 15 });
  // No seed yet: no librarySeed (the pool then copies a sandbox's Library once).
  assert.equal((daemonJson({ ...o, devDriveDirs: { ...devDriveDirs('V'), seedReady: false, blockClone: true } }, l, 'lothdesktop', undefined) as any).sandboxes.librarySeed, undefined);
  // A host guard the machine already has (BEAST's, tuned) is kept as it is; a carried old root and seed never beat the drive's.
  const carried = daemonJson({ ...o, update: true, carry: { hostGuard: { pollSeconds: 60, hostDiskPaths: ['C:/'] }, sandboxes: { root: 'D:\\work\\ffw\\sandboxes', librarySeed: 'D:\\work\\ffw\\seed\\Library', diskWarnGB: 50 } } }, l, 'lothdesktop', undefined) as any;
  assert.deepEqual(carried.hostGuard, { pollSeconds: 60, hostDiskPaths: ['C:/'] });
  assert.equal(carried.sandboxes.root, 'V:\\sandboxes');
  assert.equal(carried.sandboxes.librarySeed, 'V:\\seed\\Library');
  assert.equal(carried.sandboxes.diskWarnGB, 50);
  // A volume that does not report block cloning keeps robocopy's honest accounting of a full copy.
  assert.equal((daemonJson({ ...o, devDriveDirs: { ...devDriveDirs('V'), seedReady: true, blockClone: false } }, l, 'lothdesktop', undefined) as any).sandboxes.librarySeedCopy, undefined);
  // The guard uses the pool's own thresholds, so it never refuses work sooner than the pool does.
  assert.equal((devDriveGuard('D:\\', { diskWarnGB: 50, diskCriticalGB: 25 }) as any).warnFreeGB, 50);
  // Without a Dev Drive nothing changes: the root's own folders, no clone mode, no guard of its own.
  const plain = daemonJson({ ...o, devDriveDirs: undefined }, l, 'lothdesktop', undefined) as any;
  assert.equal(plain.sandboxes.root, l.sandboxes);
  assert.equal(plain.sandboxes.librarySeedCopy, undefined);
  assert.equal(plain.hostGuard, undefined);
  assert.equal(plain.extraRoots, undefined);
});

test('an update carries the Dev Drive flags, and says nothing about one when it was not asked', () => {
  const base = planUpdate('D:\\work\\ffw', MANIFEST, { portalUrl: 'https://portal.example', sandboxes: {} }, 'ffm_x', {});
  assert.equal(base.devDrive, undefined);
  assert.equal(base.moveToDevDrive, undefined);
  const move = planUpdate('D:\\work\\ffw', MANIFEST, { portalUrl: 'https://portal.example', sandboxes: {} }, 'ffm_x', { moveToDevDrive: true, devDriveMaxGB: 700, devDriveSkip: 'U' });
  assert.equal(move.devDrive, 'on');
  assert.equal(move.moveToDevDrive, true);
  assert.equal(move.devDriveMaxGB, 700);
  assert.equal(move.devDriveSkip, 'U');
});

// ---------------------------------------------------------------- the root's junctions (re-running is idempotent)

test('the root’s sandboxes and seed folders become junctions to the drive; a re-run keeps them; a new letter retargets them; a real folder with sandboxes in it is never replaced', () => {
  const root = tmp('root');
  const drive = tmp('drive'); // stands in for V:
  const target = { sandboxes: path.join(drive, 'sandboxes'), seed: path.join(drive, 'seed') };
  const made: string[] = [];
  const junction = (t: string, l: string) => {
    made.push(l);
    fs.symlinkSync(t, l, 'junction');
  };
  fs.mkdirSync(path.join(root, 'sandboxes'));
  fs.mkdirSync(path.join(root, 'seed'));
  // Empty real folders (a new install made them): replaced.
  const first = linkRootFolders(root, target, junction);
  assert.deepEqual(first.map((x) => x.action), ['created', 'created']);
  assert.equal(linkTarget(path.join(root, 'sandboxes')), target.sandboxes);
  // A second run: nothing is made, nothing changes.
  made.length = 0;
  const again = linkRootFolders(root, target, junction);
  assert.deepEqual(again.map((x) => x.action), ['kept', 'kept']);
  assert.deepEqual(made, []);
  // The drive came back on another letter: retargeted.
  const other = tmp('drive2');
  const moved = linkRootFolders(root, { sandboxes: path.join(other, 'sandboxes'), seed: path.join(other, 'seed') }, junction);
  assert.deepEqual(moved.map((x) => x.action), ['retargeted', 'retargeted']);
  assert.equal(linkTarget(path.join(root, 'seed')), path.join(other, 'seed'));
  // What is on the drive is never touched by any of it.
  fs.writeFileSync(path.join(other, 'sandboxes', 'keep.txt'), 'x');
  linkRootFolders(root, target, junction);
  assert.equal(fs.readFileSync(path.join(other, 'sandboxes', 'keep.txt'), 'utf8'), 'x');
  // A real folder with something in it is blocked, not replaced.
  const busy = tmp('busy');
  fs.mkdirSync(path.join(busy, 'sandboxes', 'slot1'), { recursive: true });
  const blocked = linkRootFolders(busy, target, junction);
  assert.equal(blocked[0].action, 'blocked');
  assert.match(blocked[0].detail, /real folder with 1 entries/);
  assert.equal(fs.lstatSync(path.join(busy, 'sandboxes')).isDirectory(), true);
  for (const d of [root, drive, other, busy]) fs.rmSync(d, { recursive: true, force: true });
});

test('devdrive.ps1’s last line is parsed, and anything else is not', () => {
  const out = 'formatted V: as a ReFS Dev Drive\nFFW-DEVDRIVE {"letter":"V","created":true,"maxGB":900,"blockClone":true}\n';
  assert.deepEqual(parseDevDriveOutput(out), { letter: 'V', created: true, maxGB: 900, blockClone: true });
  assert.equal(parseDevDriveOutput('FAILED: no free drive letter'), undefined);
  assert.equal(parseDevDriveOutput('FFW-DEVDRIVE {not json}'), undefined);
});

// ---------------------------------------------------------------- moving an existing install's sandboxes

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

/** A root with a bare clone, an origin it pushes to, and two sandboxes as worktrees of it with Libraries and unsaved work. */
function oldInstall() {
  const base = tmp('move');
  const origin = path.join(base, 'origin.git');
  const seedWork = path.join(base, 'seed-work');
  git(base, 'init', '--bare', '-q', '-b', 'main', origin);
  fs.mkdirSync(seedWork);
  git(seedWork, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seedWork, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(seedWork, '.gitignore'), 'Library/\nLogs/\n');
  git(seedWork, 'add', '.');
  git(seedWork, 'commit', '-q', '-m', 'first');
  git(seedWork, 'push', '-q', origin, 'main');
  const root = path.join(base, 'ffw');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(root);
  git(base, 'clone', '-q', '--bare', origin, repo);
  git(repo, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  // saveWork commits in a worktree: the identity comes from the clone's own config (a bare machine has none).
  git(repo, 'config', 'core.autocrlf', 'false'); // a Windows runner would check files out with CRLF
  git(repo, 'config', 'user.name', 'FF Factory test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'fetch', '-q', 'origin');
  const sandboxes = path.join(root, 'sandboxes');
  fs.mkdirSync(sandboxes);
  const recs: PoolRec[] = [];
  for (const id of ['slot1', 'slot2']) {
    const dir = path.join(sandboxes, id);
    git(repo, 'worktree', 'add', '-q', '-b', `sandbox/${id}-w1`, dir, 'origin/main');
    fs.mkdirSync(path.join(dir, 'Library', 'Bee'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Library', 'Bee', `${id}.dat`), `library of ${id}`);
    recs.push({ id, branch: `sandbox/${id}-w1`, base: 'origin/main', path: dir, createdAt: 't', status: 'ready', logPath: path.join(dir, 'Logs', 'editor.log') });
  }
  // slot1 has an unsaved edit and a new file; slot2 an unpushed commit.
  fs.writeFileSync(path.join(sandboxes, 'slot1', 'README.md'), 'edited\n');
  fs.writeFileSync(path.join(sandboxes, 'slot1', 'notes.txt'), 'new file\n');
  fs.writeFileSync(path.join(sandboxes, 'slot2', 'b.txt'), 'b\n');
  git(path.join(sandboxes, 'slot2'), 'add', 'b.txt');
  git(path.join(sandboxes, 'slot2'), 'commit', '-q', '-m', 'unpushed');
  fs.mkdirSync(path.join(root, 'daemon'));
  const stateFile = path.join(root, 'daemon', 'sandboxes.json');
  fs.writeFileSync(stateFile, JSON.stringify(recs, null, 2));
  const drive = path.join(base, 'V');
  return { base, root, repo, sandboxes, stateFile, drive, newSandboxes: path.join(drive, 'sandboxes'), newSeed: path.join(drive, 'seed'), oldSeed: path.join(root, 'seed') };
}

function fakeDeps(over: Partial<MoveDeps> = {}, said: string[] = []): MoveDeps {
  const copy = (src: string, dst: string) => fs.cpSync(src, dst, { recursive: true });
  return {
    git: async (args) => {
      try {
        return { code: 0, stdout: execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' };
      } catch (e) {
        const x = e as { status?: number; stdout?: string; stderr?: string };
        return { code: x.status ?? 1, stdout: String(x.stdout ?? ''), stderr: String(x.stderr ?? '') };
      }
    },
    moveTree: async (src, dst) => {
      copy(src, dst);
      fs.rmSync(src, { recursive: true, force: true });
    },
    cloneTree: async (src, dst) => copy(src, dst),
    removeTree: async (dir) => fs.rmSync(dir, { recursive: true, force: true }),
    save: (dir, branch, message, layout) => saveWork({ dir, branch, message, ...layout }),
    say: (l) => said.push(l),
    ...over,
  };
}

test('moving the sandboxes: unsaved work is committed first, each sandbox is re-created on the drive from the seed, the pool’s record follows', async () => {
  const w = oldInstall();
  const said: string[] = [];
  const claude = path.join(w.base, 'claude-projects');
  fs.mkdirSync(path.join(claude, claudeSlug(path.join(w.sandboxes, 'slot1'))), { recursive: true });
  fs.writeFileSync(path.join(claude, claudeSlug(path.join(w.sandboxes, 'slot1')), 'a.jsonl'), '{}');
  const rep = await moveSandboxes({ repo: w.repo, stateFile: w.stateFile, oldSandboxes: w.sandboxes, oldSeed: w.oldSeed, newSandboxes: w.newSandboxes, newSeed: w.newSeed }, fakeDeps({ claudeProjects: claude }, said));
  assert.deepEqual(rep.moved.map((m) => m.id), ['slot1', 'slot2']);
  assert.ok(rep.moved[0].saved, 'slot1’s edit and new file were committed');
  // w7100 (w7099's M2): the save is pinned to the clone the sandbox is a worktree of, so its normal layout warns nothing.
  assert.deepEqual(said.filter((l) => /w7089 warn/.test(l)), [], said.join(' | '));
  // The work is on the branch, in the root's clone, and checked out in the new worktree.
  const s1 = path.join(w.newSandboxes, 'slot1');
  assert.equal(fs.readFileSync(path.join(s1, 'README.md'), 'utf8'), 'edited\n');
  assert.equal(fs.readFileSync(path.join(s1, 'notes.txt'), 'utf8'), 'new file\n');
  assert.equal(git(w.repo, 'log', '-1', '--format=%s', 'sandbox/slot1-w1').startsWith('FF Factory: saved slot1'), true);
  assert.equal(git(s1, 'status', '--porcelain').split('\n').filter((l) => l && !/__FFFactoryReimport/.test(l)).length, 0, 'clean after the move');
  assert.equal(fs.readFileSync(path.join(w.newSandboxes, 'slot2', 'b.txt'), 'utf8'), 'b\n', 'slot2’s unpushed commit is in the new worktree');
  // The seed came from the freshest sandbox Library (there was no seed), by move, and both sandboxes cloned it.
  assert.ok(rep.seedFrom?.endsWith('Library'));
  assert.equal(fs.existsSync(path.join(w.newSeed, 'Library', 'Bee')), true);
  for (const id of ['slot1', 'slot2']) assert.equal(fs.existsSync(path.join(w.newSandboxes, id, 'Library', 'Bee')), true, `${id} has a Library`);
  // The old folders are empty of sandboxes; the pool's record and a sandbox’s Claude conversations point at the new place.
  assert.deepEqual(fs.readdirSync(w.sandboxes), []);
  const recs = JSON.parse(fs.readFileSync(w.stateFile, 'utf8')) as PoolRec[];
  assert.deepEqual(recs.map((r) => r.path), [s1, path.join(w.newSandboxes, 'slot2')]);
  assert.equal(recs[0].logPath, path.join(s1, 'Logs', 'editor.log'));
  assert.equal(recs[0].branch, 'sandbox/slot1-w1');
  assert.equal(fs.existsSync(path.join(claude, claudeSlug(s1), 'a.jsonl')), true);
  assert.equal(git(w.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 3, 'the bare repo + the two new worktrees; the old ones are pruned');
  // Run again: nothing is on the old path any more, so nothing happens.
  const again = await moveSandboxes({ repo: w.repo, stateFile: w.stateFile, oldSandboxes: w.sandboxes, oldSeed: w.oldSeed, newSandboxes: w.newSandboxes, newSeed: w.newSeed }, fakeDeps());
  assert.deepEqual(again.moved, []);
  fs.rmSync(w.base, { recursive: true, force: true });
});

test('moving the sandboxes: an existing seed is moved, not a sandbox’s Library, and a move cut off after a removal is finished by running it again', async () => {
  const w = oldInstall();
  fs.mkdirSync(path.join(w.oldSeed, 'Library', 'ShaderCache'), { recursive: true });
  fs.writeFileSync(path.join(w.oldSeed, 'Library', 'ShaderCache', 'seed.dat'), 'seed');
  let failOnce = true;
  const deps = fakeDeps({
    cloneTree: async (src, dst) => {
      if (dst.includes('slot2') && failOnce) {
        failOnce = false;
        throw new Error('disk went away');
      }
      fs.cpSync(src, dst, { recursive: true });
    },
  });
  const opts = { repo: w.repo, stateFile: w.stateFile, oldSandboxes: w.sandboxes, oldSeed: w.oldSeed, newSandboxes: w.newSandboxes, newSeed: w.newSeed };
  await assert.rejects(() => moveSandboxes(opts, deps), /disk went away/);
  // slot1 is done and recorded; slot2’s old worktree is gone and its new one has no Library yet; the record still names the old path.
  const mid = JSON.parse(fs.readFileSync(w.stateFile, 'utf8')) as PoolRec[];
  assert.equal(mid[0].path, path.join(w.newSandboxes, 'slot1'));
  assert.equal(mid[1].path, path.join(w.sandboxes, 'slot2'));
  assert.equal(fs.existsSync(path.join(w.sandboxes, 'slot2')), false);
  const rep = await moveSandboxes(opts, deps);
  assert.deepEqual(rep.moved.map((m) => m.id), ['slot2'], 'only the unfinished one');
  assert.equal(fs.existsSync(path.join(w.newSandboxes, 'slot2', 'Library', 'ShaderCache', 'seed.dat')), true, 'cloned from the seed that was moved');
  assert.equal(fs.existsSync(path.join(w.sandboxes, 'slot1')), false);
  assert.equal(fs.existsSync(path.join(w.oldSeed, 'Library')), false, 'the old seed was moved, not copied');
  const final = JSON.parse(fs.readFileSync(w.stateFile, 'utf8')) as PoolRec[];
  assert.deepEqual(final.map((r) => r.path), [path.join(w.newSandboxes, 'slot1'), path.join(w.newSandboxes, 'slot2')]);
  fs.rmSync(w.base, { recursive: true, force: true });
});

test('moving the sandboxes: work that cannot be kept stops everything before anything is removed', async () => {
  const w = oldInstall();
  // A sandbox on a shared branch with uncommitted work: committing there is a person’s decision.
  git(path.join(w.sandboxes, 'slot2'), 'reset', '--hard', '-q');
  git(path.join(w.sandboxes, 'slot2'), 'checkout', '-q', '-b', 'tmp');
  git(w.repo, 'branch', '-f', 'main', 'tmp');
  const dir3 = path.join(w.sandboxes, 'slot3');
  git(w.repo, 'worktree', 'add', '-q', dir3, 'main');
  fs.writeFileSync(path.join(dir3, 'x.txt'), 'x');
  const recs = JSON.parse(fs.readFileSync(w.stateFile, 'utf8')) as PoolRec[];
  recs.push({ id: 'slot3', branch: 'main', base: 'origin/main', path: dir3, createdAt: 't', status: 'ready' });
  fs.writeFileSync(w.stateFile, JSON.stringify(recs));
  await assert.rejects(() => moveSandboxes({ repo: w.repo, stateFile: w.stateFile, oldSandboxes: w.sandboxes, oldSeed: w.oldSeed, newSandboxes: w.newSandboxes, newSeed: w.newSeed }, fakeDeps()), /nothing was moved:\n- slot3 has 1 uncommitted file\(s\) on the shared branch main/);
  assert.equal(fs.existsSync(path.join(w.sandboxes, 'slot1', 'notes.txt')), true, 'slot1 untouched');
  assert.equal(fs.existsSync(w.newSandboxes), false);
  fs.rmSync(w.base, { recursive: true, force: true });
});

test('clean-up’s fence to the install folder counts the Dev Drive’s sandboxes and seed as inside it, and nothing else on that drive', () => {
  const roots = ['D:\\work\\ffw', 'V:\\sandboxes', 'V:\\seed'];
  const f = fenceToRoot(
    [{ path: 'V:/sandboxes/slot3/Library/BurstCache' }, { path: 'V:\\seed\\Library\\Bee' }, { path: 'D:/work/ffw/tmp/ffa-1' }, { path: 'V:/other/x' }, { path: 'V:/sandboxes' }, { path: 'D:/work/ffsb/old' }],
    roots,
  );
  assert.deepEqual(f.inside.map((x) => x.path), ['V:/sandboxes/slot3/Library/BurstCache', 'V:\\seed\\Library\\Bee', 'D:/work/ffw/tmp/ffa-1']);
  assert.deepEqual(f.outside.map((x) => x.path), ['V:/other/x', 'V:/sandboxes', 'D:/work/ffsb/old']);
  assert.match(f.outside[0].why, /D:\\work\\ffw, V:\\sandboxes, V:\\seed/);
});

test('moving the sandboxes: a folder git no longer lists (a removal cut off after git dropped the worktree) is cleared, not read as a detached HEAD (w900, lothdesktop)', async () => {
  const w = oldInstall();
  // slot1: git dropped the worktree but the folder stayed, empty. slot2: the same, with leftovers in it.
  git(w.repo, 'worktree', 'remove', '--force', path.join(w.sandboxes, 'slot1'));
  fs.mkdirSync(path.join(w.sandboxes, 'slot1'));
  git(w.repo, 'worktree', 'remove', '--force', path.join(w.sandboxes, 'slot2'));
  fs.mkdirSync(path.join(w.sandboxes, 'slot2', 'Temp'), { recursive: true });
  fs.writeFileSync(path.join(w.sandboxes, 'slot2', 'Temp', 'held.dat'), 'x');
  const said: string[] = [];
  const rep = await moveSandboxes({ repo: w.repo, stateFile: w.stateFile, oldSandboxes: w.sandboxes, oldSeed: w.oldSeed, newSandboxes: w.newSandboxes, newSeed: w.newSeed }, fakeDeps({}, said));
  assert.deepEqual(rep.moved.map((m) => m.id), ['slot1', 'slot2']);
  for (const id of ['slot1', 'slot2']) assert.equal(git(path.join(w.newSandboxes, id), 'rev-parse', '--abbrev-ref', 'HEAD'), `sandbox/${id}-w1`, `${id} is a worktree on its branch`);
  assert.equal(fs.existsSync(path.join(w.sandboxes, 'slot1')), false, 'the empty folder is gone');
  assert.equal(fs.readFileSync(path.join(`${path.join(w.sandboxes, 'slot2')}.before-dev-drive`, 'Temp', 'held.dat'), 'utf8'), 'x', 'leftovers are set aside whole, never deleted');
  assert.ok(said.some((l) => /empty folder git no longer lists/.test(l)));
  assert.ok(!said.some((l) => /detached/.test(l)));
  fs.rmSync(w.base, { recursive: true, force: true });
});

// ---------------------------------------------------------------- an update of a Dev Drive machine (w1038)

test('w1038: an update of a Dev Drive machine keeps its root and seed on the drive (the 3bc7a07 auto-update reset them to D:)', () => {
  const root = tmp('upd');
  const drive = tmp('upd-drive');
  const l = layoutOf(root);
  fs.writeFileSync(path.join(root, 'devdrive.vhdx'), '');
  fs.writeFileSync(path.join(root, 'devdrive.json'), JSON.stringify({ vhdx: path.join(root, 'devdrive.vhdx'), letter: 'V', maxGB: 702 }));
  fs.symlinkSync(drive, l.sandboxes, 'junction');
  const opts = { portalUrl: 'https://portal.example', service: 'FFFactoryDaemon', maxSandboxes: 6, repoUrl: 'https://github.com/x/y.git' };
  const record = { vhdx: path.join(root, 'devdrive.vhdx'), letter: 'V', maxGB: 702, inUse: true };
  const updateOpts = (m: Manifest) => planUpdate(root, m, { portalUrl: opts.portalUrl, sandboxes: { root: 'V:\\sandboxes', librarySeed: 'V:\\seed\\Library', maxSandboxes: 6 } }, 'ffm_x', {});
  // What the move wrote, then two later runs of install(): each builds a new manifest from the last. The record has to survive them.
  let m = manifestFor({ ...MANIFEST, devDrive: record }, opts, 'lothdesktop', root, 't1', 'win32');
  assert.deepEqual(m.devDrive, record, 'a re-run keeps the record (the bug: it was dropped here, so the next update saw no drive)');
  m = manifestFor(m, opts, 'lothdesktop', root, 't2', 'win32');
  assert.deepEqual(m.devDrive, record);
  // The update with no flags decides to keep the drive, and daemon.json keeps the drive's root and seed.
  const u = updateOpts(m);
  const dec = decideDevDrive({ platform: 'win32', update: true, flag: u.devDrive, hasOne: !!m.devDrive, rootFileSystem: 'NTFS' });
  assert.equal(dec.action, 'ensure');
  const cfg = daemonJson({ ...u, devDriveDirs: { ...devDriveDirs(m.devDrive!.letter), seedReady: true, blockClone: true } }, l, 'lothdesktop', undefined) as any;
  assert.equal(cfg.sandboxes.root, 'V:\\sandboxes');
  assert.equal(cfg.sandboxes.librarySeed, 'V:\\seed\\Library');
  assert.equal(cfg.sandboxes.maxSandboxes, 6);
  // A root.json already wiped by the old code (LothDesktop's after the first re-run) is rebuilt from what the drive left on disk.
  const healed = manifestFor({ ...MANIFEST }, opts, 'lothdesktop', root, 't3', 'win32');
  assert.deepEqual(healed.devDrive, record);
  assert.equal(decideDevDrive({ platform: 'win32', update: true, hasOne: !!healed.devDrive }).action, 'ensure');
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(drive, { recursive: true, force: true });
});

test('w1038: a Dev Drive record is rebuilt only from a drive that is really there, and a machine with none gets none', () => {
  const root = tmp('carry');
  assert.equal(carryDevDrive(undefined, root), undefined, 'no file: none');
  fs.writeFileSync(path.join(root, 'devdrive.json'), JSON.stringify({ letter: 'V', maxGB: 100 }));
  assert.equal(carryDevDrive(undefined, root), undefined, 'a state file without the VHDX is not a drive');
  fs.writeFileSync(path.join(root, 'devdrive.vhdx'), '');
  assert.deepEqual(carryDevDrive(undefined, root), { vhdx: path.join(root, 'devdrive.vhdx'), letter: 'V', maxGB: 100, inUse: false }, 'the drive is made but the sandboxes still on the root: not in use');
  fs.writeFileSync(path.join(root, 'devdrive.json'), 'not json');
  assert.equal(carryDevDrive(undefined, root), undefined);
  fs.writeFileSync(path.join(root, 'devdrive.json'), JSON.stringify({ letter: 'VV' }));
  assert.equal(carryDevDrive(undefined, root), undefined);
  const rec = { vhdx: 'x', letter: 'U', maxGB: 1, inUse: true };
  assert.equal(carryDevDrive({ devDrive: rec }, root), rec, 'the manifest’s own record wins');
  const none = manifestFor(undefined, { portalUrl: 'p', service: 's', maxSandboxes: 1, repoUrl: 'u' }, 'm', tmp('none'), 't', 'linux');
  assert.equal('devDrive' in none, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('moving the sandboxes: a worktree the pool names by another spelling of its path (a short name, a junction, another case) is still the listed one, not a leftover (Windows runner, w1038)', async () => {
  const w = oldInstall();
  // The pool's record reaches the sandboxes through an alias of the folder (on Windows: RUNNER~1 for runneradmin, or a junction); git lists the real path.
  const alias = path.join(w.base, 'alias');
  fs.symlinkSync(w.sandboxes, alias, 'junction');
  const recs = JSON.parse(fs.readFileSync(w.stateFile, 'utf8')) as PoolRec[];
  for (const r of recs) r.path = path.join(alias, r.id);
  fs.writeFileSync(w.stateFile, JSON.stringify(recs));
  const said: string[] = [];
  const rep = await moveSandboxes({ repo: w.repo, stateFile: w.stateFile, oldSandboxes: alias, oldSeed: w.oldSeed, newSandboxes: w.newSandboxes, newSeed: w.newSeed }, fakeDeps({}, said));
  assert.ok(rep.moved[0].saved, "slot1's edit and new file were committed, not skipped as a folder git does not list");
  assert.ok(!said.some((l) => /no longer lists|set aside/.test(l)), said.join('\n'));
  assert.equal(fs.readFileSync(path.join(w.newSandboxes, 'slot1', 'notes.txt'), 'utf8'), 'new file\n');
  fs.rmSync(w.base, { recursive: true, force: true });
});

test('w2748: an update asking for the maximum the drive already has takes back a pending grow; a larger ask or no want changes nothing', () => {
  // LothDesktop, 2026-11-01: a 320 GB grow asked of a 300 GB drive, then cancelled with dev_drive_max_gb 300.
  const lothdesktop = { vhdx: 'D:/work/ffw/devdrive.vhdx', letter: 'V', maxGB: 300, label: 'ffw', wantGB: 320 };
  const kept = { vhdx: 'D:/work/ffw/devdrive.vhdx', letter: 'V', maxGB: 300, label: 'ffw' };
  assert.deepEqual(cancelledGrow(lothdesktop, 300), kept);
  assert.deepEqual(cancelledGrow(lothdesktop, 200), kept, 'smaller (it cannot shrink) still takes the grow back');
  assert.equal('wantGB' in lothdesktop, true, 'the record read is not changed in place');
  assert.equal(cancelledGrow(lothdesktop, 310), undefined, 'a larger ask is a new want, written by wantDevDriveGrow');
  assert.equal(cancelledGrow({ letter: 'V', maxGB: 300 }, 300), undefined, 'no want: the file is left as it is');
});

// ---------------------------------------------------------------- live kernel dumps (w9489)

/** A devdrive-lib.ps1 function's JSON answer to a PowerShell expression. */
function lib(expr: string): any {
  const script = `. '${path.join(HERE, 'privileged', 'devdrive-lib.ps1')}'
ConvertTo-Json -Compress -Depth 4 -InputObject $(${expr})`;
  const out = execFileSync(PWSH, ['-NoProfile', '-Command', script], { encoding: 'utf8', env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' } }).trim();
  return out ? JSON.parse(out) : null;
}
const asList = (x: any) => (x == null ? [] : Array.isArray(x) ? x : [x]);

test('live dumps (w9489, w9528): Windows keeps 3 full live dumps, one per component a day, in its own folder; a second run changes nothing', { skip: needPwsh }, () => {
  const fresh = asList(lib(`Get-LiveDumpPlan @{} 'D:\\work\\ffw'`));
  assert.deepEqual(fresh.map((c: any) => [c.name, c.want]), [['FullLiveReportsMax', 3], ['SystemThrottleThreshold', 0], ['ComponentThrottleThreshold', 24]]);
  assert.match(fresh[0].key, /CrashControl\\FullLiveKernelReports$/);
  // LothDesktop as w9489 left it (measured 2026-12-17 05:37Z): the three values and our folder. Only the folder goes (w9528).
  const loth = asList(lib(`Get-LiveDumpPlan @{ FullLiveReportsMax = 3; SystemThrottleThreshold = 0; ComponentThrottleThreshold = 24; LiveKernelReportsPath = '\\??\\D:\\work\\ffw\\livedumps' } 'D:\\work\\ffw\\'`));
  assert.deepEqual(loth.map((c: any) => [c.name, c.want]), [['LiveKernelReportsPath', null]]);
  assert.match(loth[0].key, /CrashControl\\LiveKernelReports$/);
  assert.deepEqual(asList(lib(`Get-LiveDumpPlan @{ FullLiveReportsMax = 3; SystemThrottleThreshold = 0; ComponentThrottleThreshold = 24 } 'D:\\work\\ffw'`)), []);
  // A folder someone else set is not ours to take away.
  assert.deepEqual(asList(lib(`Get-LiveDumpPlan @{ FullLiveReportsMax = 3; SystemThrottleThreshold = 0; ComponentThrottleThreshold = 24; LiveKernelReportsPath = '\\??\\E:\\dumps' } 'D:\\work\\ffw'`)), []);
  assert.equal(lib(`Test-OurLiveDumpPath '\\??\\d:\\WORK\\ffw\\livedumps\\' 'D:\\work\\ffw'`), true);
  assert.equal(lib(`Test-OurLiveDumpPath '' 'D:\\work\\ffw'`), false);
});

test('live dumps (w9528): the leftovers go only when empty and never on the system drive', { skip: needPwsh }, () => {
  const root = tmp('livedumps');
  const d = path.join(root, 'livedumps');
  fs.mkdirSync(path.join(d, 'WATCHDOG'), { recursive: true });
  fs.writeFileSync(path.join(d, 'WATCHDOG', 'a.dmp'), 'x');
  assert.match(lib(`Remove-LiveDumpLeftovers '${root}' 'Q:'`), /not empty/);
  assert.ok(fs.existsSync(path.join(d, 'WATCHDOG', 'a.dmp')));
  fs.rmSync(path.join(d, 'WATCHDOG'), { recursive: true });
  // The system drive: left alone even empty (on Windows root's own drive stands in for it; elsewhere the first two characters).
  assert.equal(lib(`Remove-LiveDumpLeftovers '${root}' '${root.slice(0, 2)}'`), '');
  assert.ok(fs.existsSync(d));
  assert.match(lib(`Remove-LiveDumpLeftovers '${root}' 'Q:'`), /removed the empty/);
  assert.ok(!fs.existsSync(d));
  assert.equal(lib(`Remove-LiveDumpLeftovers '${root}' 'Q:'`), '');
});

test('live dumps (w9528): an update reads our LiveKernelReportsPath from reg query, and nobody else\'s', () => {
  const out = (v: string) => `\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\CrashControl\\LiveKernelReports\r\n    LiveKernelReportsPath    REG_SZ    ${v}\r\n\r\n`;
  assert.equal(ourLiveDumpPath(out('\\??\\D:\\work\\ffw\\livedumps'), 'D:\\work\\ffw'), '\\??\\D:\\work\\ffw\\livedumps');
  assert.equal(ourLiveDumpPath(out('\\??\\d:\\work\\ffw\\livedumps'), 'D:\\work\\ffw\\'), '\\??\\d:\\work\\ffw\\livedumps');
  assert.equal(ourLiveDumpPath(out('\\??\\E:\\dumps'), 'D:\\work\\ffw'), '');
  assert.equal(ourLiveDumpPath('', 'D:\\work\\ffw'), '');
});

test('live dumps (w9528, second review): the update a computer runs by itself after a deploy never prompts for the removal', () => {
  // The daemon's link: its task runs at LeastPrivilege with no console, so not elevated and not run by a person.
  assert.equal(liveDumpRetireDecision({ elevated: false, personRan: false }), 'report');
  assert.equal(liveDumpRetireDecision({ elevated: false, personRan: true }), 'prompt');
  assert.equal(liveDumpRetireDecision({ elevated: true, personRan: false }), 'remove');
  const src = fs.readFileSync(path.join(import.meta.dirname, 'worker', 'worker.ts'), 'utf8');
  const fn = src.slice(src.indexOf('async function retireLiveDumpFolder('), src.indexOf('async function wantDevDriveGrow('));
  const ask = fn.indexOf('devDriveEnsure(');
  assert.ok(ask > 0, 'the prompt is still there for an update run at the PC');
  assert.ok(fn.indexOf("if (d === 'report') return") > 0 && fn.indexOf("if (d === 'report') return") < ask, 'report returns before any administrator step');
  assert.ok(fn.indexOf("if (d === 'prompt')") < ask, 'the administrator step runs only on prompt');
  assert.doesNotMatch(fn, /noteHelperDeclined|helperAskDecision/, 'no declined record: an unattended update never asks, so none is needed');
});

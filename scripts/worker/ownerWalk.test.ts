// w8156: the elevated rerun's ownership step in one process (ownerWalk.ts), how giveRoot splits its steps (giveRootSteps),
// and the Dev Drive root's ACE check (Test-FullControlAce, scripts/privileged/devdrive-lib.ps1) that skips a grant already there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { giveRootSteps, notOwnedBy } from './worker.ts';
import { ownerWalk, parseOwnerWalk } from './ownerWalk.ts';
import { workerClaudeDir } from '../../server/claudeHome.ts';

const isWin = process.platform === 'win32';
const LINK = isWin ? 'junction' : 'dir';
const ME = process.env.USERNAME ?? os.userInfo().username;
const elevated = isWin && (() => {
  try {
    execFileSync('net', ['session'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const scratch = (t: { after: (f: () => void) => void }) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w8156-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
/** Each path's security descriptor as SDDL (owner, group, access list and its flags), read by Windows PowerShell. */
const sddl = (paths: string[]): string[] =>
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$input | ForEach-Object { (Get-Acl -LiteralPath $_).Sddl }'], { input: paths.join('\n'), encoding: 'utf8' })
    .trim()
    .split(/\r?\n/);

test('w8156: parseOwnerWalk takes a walk as finished only with a DONE line for every step and every FAIL line it counted', () => {
  const out = 'PRIV enabled\r\nPROGRESS 5 0 0 5000\r\nFAIL O\tC:\\r\\a\tUnauthorizedAccessException: denied\r\nFAIL T\tC:\\r\\d\tIOException: listing\r\nDONE 3 10 2 2\r\n';
  // Review w8163: an entry it could not read or give is given alone; only a folder it could not list is given whole.
  assert.deepEqual(parseOwnerWalk(out, 3), { ok: true, checked: 10, given: 2, failed: [{ path: 'C:\\r\\a', recursive: false }, { path: 'C:\\r\\d', recursive: true }], priv: 'enabled' });
  assert.equal(parseOwnerWalk(out, 4).ok, false, 'a step it did not walk');
  assert.equal(parseOwnerWalk(out.replace('DONE 3 10 2 2', 'DONE 3 10 2 3'), 3).ok, false, 'a FAIL line lost on the way');
  assert.equal(parseOwnerWalk('PRIV enabled\nFAIL x\ty', 3).ok, false, 'cut off before DONE');
  assert.equal(parseOwnerWalk('', 0).ok, false, 'nothing at all');
});

test('w8156, w11194: giveRootSteps gives every tree to the one-process walk, the worker Claude folder once as one tree', (t) => {
  const root = scratch(t);
  const claude = workerClaudeDir(root);
  const slot = path.join(claude, 'ff-slots', 'agent1');
  fs.mkdirSync(path.join(slot, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(slot, 'settings.json'), '{}');
  fs.symlinkSync(path.join(claude, 'projects'), path.join(slot, 'projects'), LINK);
  const run = path.join(root, 'tmp', 'run');
  fs.mkdirSync(path.join(run, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(run, 'a.txt'), 'a');
  fs.writeFileSync(path.join(run, 'sub', 'b.txt'), 'b');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(run, 'sandboxes'), LINK);
  fs.mkdirSync(path.join(root, 'tools', 'x'), { recursive: true });
  const list = [
    { path: root, recursive: false },
    { path: path.join(root, 'tmp'), recursive: true },
    { path: path.join(root, 'tools'), recursive: true },
    { path: claude, recursive: false },
    { path: path.join(claude, 'ff-slots'), recursive: false },
    { path: slot, recursive: false },
    { path: path.join(slot, 'plugins'), recursive: true },
    { path: path.join(slot, 'settings.json'), recursive: true },
  ];
  assert.deepEqual(giveRootSteps({ root }, list), [...list.slice(0, 3), { path: claude, recursive: true }]);
});

/** A folder with the list of rights Python gives its private temp folders: its owner's come from OWNER RIGHTS alone. */
const privateFolder = (p: string) => {
  fs.mkdirSync(p);
  execFileSync('icacls', [p, '/inheritance:r', '/grant', '*S-1-3-4:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '/Q']);
  return p;
};

test("w11194: the owner walk leaves its owner's rights on a private temp folder, which icacls /setowner takes even from the same owner", { skip: !isWin }, async (t) => {
  const d = scratch(t);
  const [a, b] = [privateFolder(path.join(d, 'a')), privateFolder(path.join(d, 'b'))];
  const r = await ownerWalk(ME, giveRootSteps({ root: d }, [{ path: a, recursive: true }]), () => {});
  assert.equal(r.ok, true, JSON.stringify(r));
  fs.writeFileSync(path.join(a, 'f'), 'x');
  assert.deepEqual(fs.readdirSync(a), ['f']);
  assert.match(sddl([a])[0], /;;;OW\)/);
  execFileSync('icacls', [b, '/setowner', ME, '/T', '/Q']);
  assert.doesNotMatch(sddl([b])[0], /;;;OW\)/, 'what an elevated run did before w11194');
});

test("w11194: a private temp folder the walk gives from another account opens to its new owner, its list unchanged (elevated)", { skip: !elevated }, async (t) => {
  const d = scratch(t);
  const a = path.join(d, 'a');
  fs.mkdirSync(a);
  execFileSync('icacls', [a, '/setowner', '*S-1-5-32-544', '/Q']);
  execFileSync('icacls', [a, '/inheritance:r', '/grant', '*S-1-3-4:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '/Q']);
  // Made in it afterwards: its entry for its owner comes from the folder above.
  const sub = path.join(a, 'in');
  fs.mkdirSync(sub);
  const rights = () => sddl([a, sub]).map((x) => x.replace(/^.*?D:[A-Z]*/, ''));
  const before = rights();
  const theirs = (await notOwnedBy(ME, [a, sub])).length;
  const r = await ownerWalk(ME, [{ path: a, recursive: true }], () => {});
  assert.deepEqual({ ok: r.ok, given: r.given, failed: r.failed }, { ok: true, given: theirs, failed: [] }, JSON.stringify(r));
  assert.deepEqual(await notOwnedBy(ME, [a, sub]), []);
  for (const x of before) assert.match(x, /;;;OW\)/);
  assert.deepEqual(rights(), before);
});

test('w8156: ownerWalk on NTFS reads every entry of a tree and nothing behind a junction; a dry run changes nothing', { skip: !isWin }, async (t) => {
  const d = scratch(t);
  const tree = path.join(d, 'tree');
  fs.mkdirSync(path.join(tree, 'sub', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'a'), 'a');
  fs.writeFileSync(path.join(tree, 'sub', 'b'), 'b');
  fs.writeFileSync(path.join(tree, 'sub', 'deep', 'c'), 'c');
  const outside = path.join(d, 'outside');
  fs.mkdirSync(outside);
  for (const n of ['x', 'y', 'z']) fs.writeFileSync(path.join(outside, n), n);
  const link = path.join(tree, 'link');
  fs.symlinkSync(outside, link, LINK);
  const lines: string[] = [];
  const mine = await ownerWalk(ME, [{ path: tree, recursive: true }], (l) => lines.push(l), { dryRun: true });
  assert.deepEqual({ ok: mine.ok, checked: mine.checked, given: mine.given, failed: mine.failed }, { ok: true, checked: 6, given: 0, failed: [] }, JSON.stringify(mine));
  // Another account: all six would be given (the dry run gives none), and the junction's three files are not even read.
  const other = await ownerWalk(String.raw`NT AUTHORITY\SYSTEM`, [{ path: tree, recursive: true }], () => {}, { dryRun: true });
  assert.deepEqual({ ok: other.ok, checked: other.checked, given: other.given }, { ok: true, checked: 6, given: 6 }, JSON.stringify(other));
  assert.deepEqual(await notOwnedBy(ME, [tree, path.join(tree, 'sub', 'b')]), [], 'the dry run changed no owner');
  // One entry alone, a junction named as a step (neither read nor given), a path that is gone: three steps, one entry read.
  const alone = await ownerWalk(ME, [{ path: path.join(tree, 'sub'), recursive: false }, { path: link, recursive: true }, { path: path.join(d, 'gone'), recursive: true }], () => {}, { dryRun: true });
  assert.deepEqual({ ok: alone.ok, checked: alone.checked }, { ok: true, checked: 1 }, JSON.stringify(alone));
  // Not done (the account cannot be translated): ok false, so giveRoot gives every step by icacls as before.
  const bad = await ownerWalk('no-such-account-w8156', [{ path: tree, recursive: true }], () => {}, { dryRun: true });
  assert.equal(bad.ok, false);
});

test('w8156: ownerWalk gives an Administrators-owned file in the tree back, and leaves one behind a junction alone (elevated)', { skip: !elevated }, async (t) => {
  const d = scratch(t);
  const tree = path.join(d, 'tree');
  fs.mkdirSync(path.join(tree, 'sub'), { recursive: true });
  const b = path.join(tree, 'sub', 'b');
  fs.writeFileSync(b, 'b');
  const outside = path.join(d, 'outside');
  fs.mkdirSync(outside);
  const x = path.join(outside, 'x');
  fs.writeFileSync(x, 'x');
  fs.symlinkSync(outside, path.join(tree, 'link'), LINK);
  for (const p of [b, x]) execFileSync('icacls', [p, '/setowner', '*S-1-5-32-544', '/Q']);
  assert.deepEqual(await notOwnedBy(ME, [b, x]), [b, x]);
  // Review w8163: every entry's whole descriptor (owner, group, access list, flags), before and after.
  const all = [tree, path.join(tree, 'sub'), b, outside, x];
  const before = sddl(all);
  const r = await ownerWalk(ME, [{ path: tree, recursive: true }], () => {});
  assert.deepEqual({ ok: r.ok, given: r.given, failed: r.failed, priv: r.priv }, { ok: true, given: 1, failed: [], priv: 'enabled' }, JSON.stringify(r));
  assert.deepEqual(await notOwnedBy(ME, [b, x]), [x], 'b is mine again; x, behind the junction, was never touched');
  const after = sddl(all);
  const noOwner = (d: string) => d.replace(/^O:[^:]*?(?=G:|D:|S:)/, '');
  for (const [i, p] of all.entries()) {
    if (p === b) {
      assert.notEqual(after[i], before[i], 'b has a new owner');
      assert.equal(noOwner(after[i]), noOwner(before[i]), `${p}: only the owner changed`);
    } else assert.equal(after[i], before[i], `${p}: nothing changed`);
  }
});

test("w8156: devdrive.ps1's root grant (Grant-DriveRootFullControl) is skipped only when its exact ACE is there, and puts it back when it is missing", { skip: !isWin }, (t) => {
  const d = scratch(t);
  const lib = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'privileged', 'devdrive-lib.ps1');
  const ps1 = path.join(d, 'ace.ps1');
  const dir = path.join(d, 'drive');
  fs.mkdirSync(dir);
  fs.writeFileSync(ps1, `$ErrorActionPreference = 'Stop'
. '${lib}'
$d = '${dir}'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function Grant([string]$spec) { icacls $d /grant "*\${sid}:$spec" /Q | Out-Null; if ($LASTEXITCODE) { throw "icacls $spec $LASTEXITCODE" } }
function Drop { icacls $d /remove:g "*$sid" /Q | Out-Null }
# devdrive.ps1's own step: 'granted' when it ran icacls, 'skipped' when the ACE was there.
function Run { $o = @(Grant-DriveRootFullControl $d $sid); if ($o[-1] -match 'already') { 'skipped' } elseif ($o[-1] -match '^gave ') { 'granted' } else { 'odd: ' + ($o -join ' | ') } }
function Has { [string](Test-FullControlAce $d $sid) }
'inherited only ' + (Has) + ' ' + (Run) + ' ' + (Has)
'run again ' + (Run) + ' ' + (Has)
'another account ' + (Test-FullControlAce $d 'S-1-5-21-1111111111-2222222222-3333333333-1001')
'missing path ' + (Test-FullControlAce (Join-Path $d 'gone') $sid)
Drop; Grant '(OI)(CI)M'; 'modify ' + (Has) + ' ' + (Run) + ' ' + (Has)
Drop; Grant '(CI)F'; 'folders only ' + (Has) + ' ' + (Run) + ' ' + (Has)
Drop; Grant '(OI)(CI)(IO)F'; 'inherit only ' + (Has) + ' ' + (Run) + ' ' + (Has)
Drop; 'removed ' + (Has) + ' ' + (Run) + ' ' + (Has)
`);
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1], { encoding: 'utf8' });
  // Review w8163: the step devdrive.ps1 runs, not a copy of its check: it grants exactly when the ACE is missing, and puts it back.
  assert.deepEqual(out.trim().split(/\r?\n/), [
    'inherited only False granted True',
    'run again skipped True',
    'another account False',
    'missing path False',
    'modify False granted True',
    'folders only False granted True',
    'inherit only False granted True',
    'removed False granted True',
  ]);
  assert.match(fs.readFileSync(path.join(path.dirname(lib), '..', 'worker', 'devdrive.ps1'), 'utf8'), /Grant-DriveRootFullControl "\$\{Letter\}:\\" \$UserSid/, 'devdrive.ps1 runs that step for the drive root');
});

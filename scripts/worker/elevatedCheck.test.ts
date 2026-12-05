// w7032: the installer's elevated half takes its steps file only with the SHA-256 its caller put on the command line,
// reads it once, and checks every step's fields. These prove a swapped, edited or oversized file and out-of-range
// fields are refused, and that the warn-only recovery still runs the steps.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_STEPS_BYTES, SID_RE, checkSteps, readStepsFile, sha256Hex, stepsFromBytes, type CheckContext, type ElevatedStep } from './elevatedCheck.ts';
import { callerCheckMode, devDriveFlags, elevatedFromFile, firewallArgs, firewallSuffixFlag, instanceOptions, layoutOf, main, parseArgs, removeGoneArgs, runElevatedSteps, uninstallElevated, windowsPathForm } from './worker.ts';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.ts');
const BLOB = 'AAAAC3NzaC1lZDI1NTE5AAAAIGgE0GjCLsOOdLNBCR5KKXguNoZCX0Mh7C3tZbQzCDQx';
const PORTAL_LINE = `from="100.124.172.97",no-agent-forwarding,no-port-forwarding,no-X11-forwarding ssh-ed25519 ${BLOB} portal@fff`;
const OTHER = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJPzhFYZX4GtbGkBP2Fl8RqwkZaXjQ9fUWN9P+p+/OX3 ben@laptop';

// A Windows install, as the elevated half sees it: checked on every OS (checkSteps is pure).
const WIN: CheckContext = {
  platform: 'win32',
  root: 'D:\\work\\ffw',
  firewallScript: 'D:\\work\\ffw\\daemon\\src\\scripts\\worker\\firewall.ps1',
  devDriveScript: 'D:\\work\\ffw\\daemon\\src\\scripts\\worker\\devdrive.ps1',
  adminKeysFile: 'C:\\ProgramData\\ssh\\administrators_authorized_keys',
};
// worker.ts firewallArgs('add', ...) for that root, written out.
const FIREWALL = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WIN.firewallScript, '-Root', 'D:\\work\\ffw\\players', '-Pairs', '6', '-AgentNode', 'D:\\work\\ffw\\tools\\node\\node.exe', '-StaleUnder', 'D:\\work\\ffw\\tmp', '-FfuServer', 'D:\\work\\ffw\\ffu\\slot1\\target\\release\\ffu-server.exe;D:\\work\\ffw\\ffu\\slot2\\target\\release\\ffu-server.exe', '-UnityExe', 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.0.47f1\\Editor\\Unity.exe', '-GroupSuffix', '(w513 test)'];
const DEVDRIVE = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WIN.devDriveScript, '-Action', 'ensure', '-Root', 'D:\\work', '-WorkerRoot', 'D:\\work\\ffw', '-DaemonConfig', 'D:\\work\\daemon\\daemon.json', '-MaxGB', '400', '-User', 'LOTHDESKTOP\\loth', '-UserSid', 'S-1-5-21-3623811015-3361044348-30300820-1013', '-Skip', 'U,T', '-Letter', 'V', '-NoTasks'];
const GOOD: ElevatedStep[] = [
  { kind: 'firewall', args: FIREWALL },
  { kind: 'authorize-key', file: WIN.adminKeysFile, line: PORTAL_LINE },
  { kind: 'revoke-key', file: 'c:\\programdata\\ssh\\administrators_authorized_keys', blob: BLOB },
  { kind: 'dev-drive', args: DEVDRIVE },
];

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w7032-'));

test('w7032: the steps file is taken only with the SHA-256 of the bytes the installer wrote', () => {
  const bytes = Buffer.from(JSON.stringify(GOOD));
  const hash = sha256Hex(bytes);
  assert.deepEqual(stepsFromBytes(bytes, hash).steps, GOOD);
  // Swapped: another file's steps under the same name.
  const swapped = Buffer.from(JSON.stringify([{ kind: 'firewall', args: ['-NoProfile', '-Command', 'calc.exe'] }]));
  assert.throws(() => stepsFromBytes(swapped, hash), /refused the steps file: its SHA-256 is not the one the installer wrote/);
  // Edited: one byte of the real file changed (the key line's address).
  const edited = Buffer.from(bytes.toString().replace('100.124.172.97', '100.124.172.98'));
  assert.notEqual(edited.length, 0);
  assert.throws(() => stepsFromBytes(edited, hash), /SHA-256 is not the one/);
  // Not a hash: refused. No hash at all (an installer from before w7032 still in memory, w7034 review): warned, as it
  // ran before w7032.
  assert.throws(() => stepsFromBytes(bytes, 'abc'), /refused the steps file: the SHA-256 on the command line \(--sha256\) is not 64 hex digits/);
  const old = stepsFromBytes(bytes, undefined);
  assert.deepEqual(old.steps, GOOD);
  assert.match(old.warnings.join('\n'), /^WARNING: the steps file \(w7032\): no SHA-256 on the command line .*before w7032/);
  // Huge, even with its own hash.
  const big = Buffer.alloc(MAX_STEPS_BYTES + 1, 0x20);
  assert.throws(() => stepsFromBytes(big, sha256Hex(big)), /over the 65536/);
  // Read through one handle, never more than the cap plus one byte (w7034 review).
  const dir = tmp();
  try {
    const f = path.join(dir, 'big.json');
    fs.writeFileSync(f, Buffer.alloc(4 * MAX_STEPS_BYTES, 0x20));
    assert.equal(readStepsFile(f).length, MAX_STEPS_BYTES + 1);
    assert.throws(() => stepsFromBytes(readStepsFile(f), sha256Hex(fs.readFileSync(f))), /over the 65536/);
    fs.writeFileSync(f, bytes);
    assert.deepEqual(readStepsFile(f), bytes);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => stepsFromBytes(Buffer.from('{"kind":"firewall"}'), sha256Hex('{"kind":"firewall"}')), /not a list of steps/);
});

test('w7032: the recovery (FFW_ELEVATED_HASH=warn, --hash warn) runs a mismatched file with a warning', () => {
  const swapped = Buffer.from(JSON.stringify(GOOD));
  const r = stepsFromBytes(swapped, sha256Hex('something else'), 'warn');
  assert.deepEqual(r.steps, GOOD);
  assert.match(r.warnings.join('\n'), /^WARNING: the steps file \(w7032, hash check warn-only/);
});

test('w7032: the steps an install, an update and an uninstall make pass every field check', () => {
  assert.deepEqual(checkSteps(GOOD, WIN), []);
  assert.deepEqual(checkSteps([{ kind: 'firewall', args: [...FIREWALL.slice(0, 9), '-Remove'] }], WIN), []);
  // w8483: prompt-rules --remove-gone's step (worker.ts removeGoneArgs).
  const gl = layoutOf('D:\\work\\ffw');
  const gone = removeGoneArgs(gl);
  assert.deepEqual(checkSteps([{ kind: 'firewall', args: gone }], { ...WIN, firewallScript: gone[4] }), []);
  assert.deepEqual(gone.slice(5), ['-Root', gl.players, '-RemoveGone']);
  assert.ok(SID_RE.test('S-1-5-18'));
  // w7034 review: an Entra ID account (S-1-12-1-…), a UPN and a non-ASCII name are real accounts, not problems.
  const dd = (user: string, sid: string) => [{ kind: 'dev-drive', args: DEVDRIVE.map((x) => (x === 'LOTHDESKTOP\\loth' ? user : x.startsWith('S-1-5-21') ? sid : x)) }] as ElevatedStep[];
  assert.deepEqual(checkSteps(dd('ben@contoso.com', 'S-1-12-1-1234567890-1234567890-1234567890-1234567890'), WIN), []);
  assert.deepEqual(checkSteps(dd('AzureAD\\BenRyding', 'S-1-12-1-3998217211-1263542911-2366468796-2849734245'), WIN), []);
  assert.deepEqual(checkSteps(dd('MÜNCHEN-PC\\José Müller', 'S-1-5-21-1-2-3-1001'), WIN), []);
  assert.deepEqual(checkSteps(dd('岡田', 'S-1-5-21-1-2-3-1001'), WIN), []);
  for (const bad of ['loth" -Action remove', 'a\nb', 'x;y', 'a\\b\\c', '']) assert.equal(checkSteps(dd(bad, 'S-1-5-21-1-2-3-1001'), WIN).length, 1, bad);
});

test('w7032: out-of-range step fields are named, one problem each', () => {
  const at = (i: number, v: string) => FIREWALL.map((x, j) => (j === i ? v : x));
  const cases: [string, unknown, RegExp][] = [
    ['a script that is not ours', { kind: 'firewall', args: at(4, 'C:\\Users\\loth\\AppData\\Local\\Temp\\evil.ps1') }, /does not run this code's own firewall\.ps1/],
    ['-Command instead of -File', { kind: 'firewall', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'calc.exe'] }, /does not run this code's own firewall\.ps1/],
    ['a firewall path outside the root', { kind: 'firewall', args: at(6, 'C:\\Windows\\System32') }, /-Root "C:\\\\Windows\\\\System32" is not under the worker root D:\\work\\ffw/],
    ['a sibling of the root with its name as a prefix', { kind: 'firewall', args: at(10, 'D:\\work\\ffw-evil\\node.exe') }, /-AgentNode .* is not under the worker root/],
    ['a .. out of the root', { kind: 'firewall', args: at(12, 'D:\\work\\ffw\\..\\..\\Windows') }, /-StaleUnder .* is not under the worker root/],
    ['a share', { kind: 'firewall', args: at(12, '\\\\evil\\share\\tmp') }, /-StaleUnder .* is not under the worker root/],
    ['one ffu path outside the root', { kind: 'firewall', args: at(14, 'D:\\work\\ffw\\ffu\\slot1\\x.exe;C:\\evil.exe') }, /-FfuServer .* has a path not under the worker root/],
    ['a parameter firewall.ps1 does not take', { kind: 'firewall', args: [...FIREWALL, '-Command', 'calc'] }, /"-Command" is not a parameter its script takes/],
    ['a non-number pair count', { kind: 'firewall', args: at(8, '6; calc') }, /-Pairs .* is not a small whole number/],
    ['a Unity path that is not Unity.exe', { kind: 'firewall', args: at(16, 'C:\\Windows\\System32\\cmd.exe') }, /-UnityExe .* is not a list of absolute paths to Unity\.exe/],
    ['a group suffix with a quote', { kind: 'firewall', args: at(18, 'x"; calc') }, /-GroupSuffix .* is not a short group suffix/],
    ['a SID that is not one', { kind: 'dev-drive', args: DEVDRIVE.map((x) => (x.startsWith('S-1-5-21') ? 'S-1-5-21-1; whoami' : x)) }, /-UserSid .* is not a SID/],
    ['an action devdrive.ps1 does not have', { kind: 'dev-drive', args: DEVDRIVE.map((x) => (x === 'ensure' ? 'format' : x)) }, /-Action "format" is not ensure, status or remove/],
    ['a dev-drive config that is not daemon.json', { kind: 'dev-drive', args: DEVDRIVE.map((x) => (x.endsWith('daemon.json') ? 'C:\\Windows\\win.ini' : x)) }, /-DaemonConfig .* is not a daemon\.json/],
    ['another devdrive script', { kind: 'dev-drive', args: DEVDRIVE.map((x) => (x === WIN.devDriveScript ? 'C:\\temp\\devdrive.ps1' : x)) }, /does not run this code's own devdrive\.ps1/],
    ['a key into another file', { kind: 'authorize-key', file: 'C:\\Windows\\System32\\drivers\\etc\\hosts', line: PORTAL_LINE }, /the key file .* is not C:\\ProgramData\\ssh\\administrators_authorized_keys/],
    ['a key line with a second line', { kind: 'authorize-key', file: WIN.adminKeysFile, line: `${PORTAL_LINE}\n${OTHER}` }, /the key line is not one portal key line/],
    ['a key line with other options', { kind: 'authorize-key', file: WIN.adminKeysFile, line: `command="calc" ${OTHER}` }, /the key line is not one portal key line/],
    ['a strict flag that is not true (w7957)', { kind: 'authorize-key', file: WIN.adminKeysFile, line: PORTAL_LINE, strict: 'yes' }, /strict is not true/],
    ['a strict flag on a revoke (w7957)', { kind: 'revoke-key', file: WIN.adminKeysFile, blob: BLOB, strict: true }, /unknown field\(s\) strict/],
    ['a revoke with no blob', { kind: 'revoke-key', file: WIN.adminKeysFile, blob: '' }, /not one base64 key blob/],
    ['a kind there is none of', { kind: 'run', args: ['calc.exe'] }, /unknown kind "run"/],
    ['an extra field', { kind: 'revoke-key', file: WIN.adminKeysFile, blob: BLOB, exe: 'calc' }, /unknown field\(s\) exe/],
    ['not an object', 'calc.exe', /not an object/],
  ];
  for (const [what, step, re] of cases) {
    const problems = checkSteps([step], WIN);
    assert.equal(problems.length, 1, `${what}: ${problems.join(' | ')}`);
    assert.match(problems[0], re, what);
  }
  assert.match(checkSteps([{ kind: 'firewall', args: FIREWALL }], { ...WIN, root: undefined }).join(' '), /needs the worker root on the command line/);
});

test('w7032: runElevatedSteps warns on an out-of-range step and runs it; --check enforce refuses before any step runs', async () => {
  const dir = tmp();
  try {
    const keys = path.join(dir, 'authorized_keys');
    fs.writeFileSync(keys, `${PORTAL_LINE}\n${OTHER}\n`);
    // This file is not the shared admin key file: out of range.
    const steps: ElevatedStep[] = [{ kind: 'revoke-key', file: keys, blob: BLOB }];
    const enforced = path.join(dir, 'enforce.log');
    assert.equal(await runElevatedSteps(steps, enforced, { check: 'enforce' }), 1);
    assert.match(fs.readFileSync(enforced, 'utf8'), /FAILED: refused the administrator steps \(w7032\): step 1: the key file/);
    assert.equal(fs.readFileSync(keys, 'utf8'), `${PORTAL_LINE}\n${OTHER}\n`, 'enforce ran nothing');
    const warned = path.join(dir, 'warn.log');
    assert.equal(await runElevatedSteps(steps, warned), 0);
    assert.match(fs.readFileSync(warned, 'utf8'), /WARNING: administrator step check \(w7032, warn only\): step 1: the key file/);
    assert.equal(fs.readFileSync(keys, 'utf8'), `${OTHER}\n`, 'warn-only still runs the step');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The real route: `node worker.ts elevated --steps <file> --sha256 <hash> --log <log>`, as Start-Process starts it.
function runElevatedCli(dir: string, write: (file: string) => void, hash: string, extra: string[] = []) {
  const file = path.join(dir, 'steps.json');
  const log = path.join(dir, `elevated-${Math.random().toString(36).slice(2)}.log`);
  write(file);
  const r = spawnSync(process.execPath, [WORKER, 'elevated', '--steps', file, '--sha256', hash, '--log', log, ...extra], { encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', err: r.stderr };
}

test('w7032: the elevated command refuses a steps file swapped or edited after the installer wrote it, and runs the real one', async () => {
  const dir = tmp();
  try {
    const keys = path.join(dir, 'authorized_keys');
    const start = `${PORTAL_LINE}\n${OTHER}\n`;
    fs.writeFileSync(keys, start);
    const real = JSON.stringify([{ kind: 'revoke-key', file: keys, blob: 'AAAAC3NzaC1lZDI1NTE5AAAAIJPzhFYZX4GtbGkBP2Fl8RqwkZaXjQ9fUWN9P+p+/OX3' }]);
    const hash = sha256Hex(real);
    // Swapped: the same name, other steps (here: remove the portal's key instead of the other one).
    const swapped = runElevatedCli(dir, (f) => fs.writeFileSync(f, JSON.stringify([{ kind: 'revoke-key', file: keys, blob: BLOB }])), hash);
    assert.equal(swapped.code, 1, swapped.err);
    assert.match(swapped.log, /FAILED: refused the steps file: its SHA-256 is not the one the installer wrote/);
    assert.equal(fs.readFileSync(keys, 'utf8'), start, 'no step ran');
    // Edited: the real file with one field changed.
    const edited = runElevatedCli(dir, (f) => fs.writeFileSync(f, real.replace('authorized_keys', 'authorized_keys2')), hash);
    assert.equal(edited.code, 1, edited.err);
    assert.match(edited.log, /SHA-256 is not the one/);
    // A --sha256 that is not a hash: refused.
    const bad = runElevatedCli(dir, (f) => fs.writeFileSync(f, real), 'not-a-hash');
    assert.equal(bad.code, 1, bad.err);
    assert.match(bad.log, /is not 64 hex digits/);
    assert.equal(fs.readFileSync(keys, 'utf8'), start, 'no step ran');
    // No --sha256 at all (an installer from before w7032 still in memory, w7034 review): it runs, with a warning.
    const bare = path.join(dir, 'bare.log');
    fs.writeFileSync(path.join(dir, 'steps.json'), real);
    assert.equal(await elevatedFromFile({ steps: path.join(dir, 'steps.json'), log: bare }), 0);
    assert.match(fs.readFileSync(bare, 'utf8'), /WARNING: the steps file \(w7032\): no SHA-256 on the command line/);
    assert.equal(fs.readFileSync(keys, 'utf8'), `${PORTAL_LINE}\n`);
    fs.writeFileSync(keys, start);
    // The real file, unchanged: it runs (with the warn-only field note: this test's key file is not the admin one).
    const ok = runElevatedCli(dir, (f) => fs.writeFileSync(f, real), hash);
    assert.equal(ok.code, 0, `${ok.err}${ok.log}`);
    assert.match(ok.log, /removed 1 line\(s\) from /);
    assert.equal(fs.readFileSync(keys, 'utf8'), `${PORTAL_LINE}\n`);
    // The same out-of-range field under --check enforce: refused.
    fs.writeFileSync(keys, start);
    const enforced = runElevatedCli(dir, (f) => fs.writeFileSync(f, real), hash, ['--check', 'enforce']);
    assert.equal(enforced.code, 1);
    assert.match(enforced.log, /refused the administrator steps \(w7032\)/);
    assert.equal(fs.readFileSync(keys, 'utf8'), start);
    // The recovery: --hash warn runs even a mismatched file, and says so.
    const recovered = runElevatedCli(dir, (f) => fs.writeFileSync(f, real), sha256Hex('not it'), ['--hash', 'warn']);
    assert.equal(recovered.code, 0, `${recovered.err}${recovered.log}`);
    assert.match(recovered.log, /WARNING: the steps file \(w7032, hash check warn-only/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7035: the installer asks --check enforce by default; FFW_ELEVATED_CHECK=warn (the recovery) asks warn', () => {
  assert.equal(callerCheckMode({}), 'enforce');
  assert.equal(callerCheckMode({ FFW_ELEVATED_CHECK: 'warn' }), 'warn');
  assert.equal(callerCheckMode({ FFW_ELEVATED_CHECK: 'nonsense' }), 'enforce', 'only warn turns it off');
});

test('w7035: an out-of-range step through the real command: enforce refuses, --check warn (the recovery) runs it, no --check (an older installer) warns', () => {
  const dir = tmp();
  try {
    const keys = path.join(dir, 'authorized_keys');
    const start = `${PORTAL_LINE}\n${OTHER}\n`;
    // This key file is not the shared admin one: out of range.
    const real = JSON.stringify([{ kind: 'revoke-key', file: keys, blob: 'AAAAC3NzaC1lZDI1NTE5AAAAIJPzhFYZX4GtbGkBP2Fl8RqwkZaXjQ9fUWN9P+p+/OX3' }]);
    const hash = sha256Hex(real);
    fs.writeFileSync(keys, start);
    const enforced = runElevatedCli(dir, (f) => fs.writeFileSync(f, real), hash, ['--check', callerCheckMode({})]);
    assert.equal(enforced.code, 1);
    assert.match(enforced.log, /FAILED: refused the administrator steps \(w7032\): step 1: the key file/);
    assert.equal(fs.readFileSync(keys, 'utf8'), start, 'enforce ran nothing');
    const recovered = runElevatedCli(dir, (f) => fs.writeFileSync(f, real), hash, ['--check', callerCheckMode({ FFW_ELEVATED_CHECK: 'warn' })]);
    assert.equal(recovered.code, 0, `${recovered.err}${recovered.log}`);
    assert.match(recovered.log, /WARNING: administrator step check \(w7032, warn only\): step 1: the key file/);
    assert.equal(fs.readFileSync(keys, 'utf8'), `${PORTAL_LINE}\n`, 'the recovery ran the step');
    fs.writeFileSync(keys, start);
    const older = runElevatedCli(dir, (f) => fs.writeFileSync(f, real), hash);
    assert.equal(older.code, 0, `${older.err}${older.log}`);
    assert.match(older.log, /WARNING: administrator step check \(w7035\): no --check on the command line/);
    assert.equal(fs.readFileSync(keys, 'utf8'), `${PORTAL_LINE}\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// w7035 review: what the installer accepts on its command line must pass the check it now enforces.
test('w7035: --dev-drive-skip UT, U;T and u,t all reach the dev-drive step as U,T, which passes the field check', () => {
  const skipOf = (v: string) => {
    const { opts, flags } = parseArgs(['update', '--dev-drive-skip', v]);
    return devDriveFlags(opts, flags).devDriveSkip;
  };
  for (const v of ['UT', 'U;T', 'u,t', 'U,T', 'u;t', 'u']) {
    const skip = skipOf(v);
    assert.equal(skip, v.replace(/[,;]/g, '').toUpperCase().split('').join(','), v);
    assert.deepEqual(checkSteps([{ kind: 'dev-drive', args: [...DEVDRIVE, '-Skip', skip!] }], WIN), [], v);
  }
  // The check itself still allows only the comma form.
  assert.equal(checkSteps([{ kind: 'dev-drive', args: [...DEVDRIVE, '-Skip', 'U;T'] }], WIN).length, 1);
  assert.throws(() => skipOf('U:\\'), /drive letters/);
});

test('w7035: a firewall suffix the check would refuse is refused when the option is read, before anything changes', { timeout: 60_000 }, async () => {
  for (const bad of ['lab#2', 'a;b', 'x"y', '', 'a'.repeat(65)]) {
    assert.throws(() => firewallSuffixFlag(bad), /--firewall-suffix/, bad);
    assert.throws(() => instanceOptions('lens', 'D:\\work\\ffw', { 'firewall-suffix': bad }, 'win32'), /--firewall-suffix/, bad);
  }
  for (const good of ['LS', '(w513 test)', 'lab 2', 'a.b_c-d']) {
    assert.equal(firewallSuffixFlag(good), good);
    assert.deepEqual(checkSteps([{ kind: 'firewall', args: [...FIREWALL.slice(0, -1), good] }], WIN), [], good);
  }
  assert.equal(firewallSuffixFlag(undefined), undefined);
  // Through main, ahead of the usage check, the credential read and install(): nothing was touched. No --credential-stdin,
  // so a main that skipped the suffix check stops on the usage error instead of waiting on stdin.
  await assert.rejects(main(['install', '--root', path.join(os.tmpdir(), 'ffw-w7035-never'), '--portal-url', 'http://127.0.0.1:1', '--firewall-suffix', 'lab#2']), /--firewall-suffix is 1 to 64/);
  assert.equal(fs.existsSync(path.join(os.tmpdir(), 'ffw-w7035-never')), false);
  // The migration checks it first too, ahead of its usage and platform checks (no --root, so nothing else could run).
  await assert.rejects(main(['migrate', '--firewall-suffix', 'lab#2']), /--firewall-suffix is 1 to 64/);
});

test('w7035: the uninstall goes on past a refused administrator step: a WARNING line, and it fails at the end', async () => {
  const steps: ElevatedStep[] = [{ kind: 'firewall', args: ['-NoProfile'] }, { kind: 'revoke-key', file: WIN.adminKeysFile, blob: BLOB }];
  const refused = await uninstallElevated(steps, WIN.root!, async () => {
    throw new Error('the administrator step failed or was declined (1): FAILED: refused the administrator steps: step 1: not this code\'s own firewall.ps1');
  });
  assert.equal(refused.failed, true);
  // The uninstall ends non-zero (5) for it, whatever the rest removes.
  assert.equal(process.exitCode, 5);
  process.exitCode = undefined;
  assert.match(refused.text, /^WARNING: the administrator steps \(firewall, revoke-key\) did not run, and the uninstall goes on without them: .*refused the administrator steps/);
  const seen: unknown[] = [];
  const ok = await uninstallElevated(steps, WIN.root!, async (st, o) => {
    seen.push(st, o);
    return 'done';
  });
  assert.deepEqual(ok, { text: 'done', failed: false });
  assert.equal(process.exitCode, undefined, 'a step batch that ran sets no exit code');
  assert.deepEqual(seen, [steps, { root: WIN.root }]);
  assert.deepEqual(await uninstallElevated([], WIN.root!, async () => assert.fail('no steps, no run')), { text: '', failed: false });
});

test('w7035: a Unity editor path with forward slashes reaches the firewall step in the form the check takes', () => {
  const l = layoutOf('D:\\work\\ffw');
  const unityOf = (editors: string[]) => {
    const a = firewallArgs('add', l, 6, editors, 'test');
    return a[a.indexOf('-UnityExe') + 1];
  };
  const slashed = 'C:/Program Files/Unity/Hub/Editor/6000.3.19f1/Editor/Unity.exe';
  const unity = unityOf([slashed, 'D:\\Unity\\Editor\\Unity.exe']);
  assert.equal(unity, 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.19f1\\Editor\\Unity.exe;D:\\Unity\\Editor\\Unity.exe');
  const i = FIREWALL.indexOf('-UnityExe');
  const step = (u: string): ElevatedStep[] => [{ kind: 'firewall', args: [...FIREWALL.slice(0, i + 1), u, ...FIREWALL.slice(i + 2)] }];
  assert.deepEqual(checkSteps(step(unity), WIN), []);
  assert.equal(checkSteps(step(slashed), WIN).length, 1, 'the unnormalised form is what the check refuses');
  // A UNC path is left as it is (the check still refuses it: an editor on a share is not taken).
  for (const unc of ['\\\\server\\share\\Unity\\Editor\\Unity.exe', '//server/share/Unity/Editor/Unity.exe']) assert.equal(windowsPathForm(unc), unc);
  // Only Windows drive paths are touched: a Mac editor path stays as it is.
  assert.equal(unityOf(['/Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app']), '/Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app');
});

test('w6599: a read log task step passes with add and a SID, or remove alone; anything else is refused', () => {
  const sid = 'S-1-5-21-111-222-333-1001';
  assert.deepEqual(checkSteps([{ kind: 'read-log-task', action: 'add', sid }, { kind: 'read-log-task', action: 'remove' }], WIN), []);
  const bad = checkSteps([{ kind: 'read-log-task', action: 'run', sid }, { kind: 'read-log-task', action: 'add', sid: 'S-1-5-21-1 & calc' }, { kind: 'read-log-task', action: 'remove', sid }, { kind: 'read-log-task', action: 'add', sid, args: ['x'] }, { kind: 'read-log-task', action: 'add', sid, source: 'F:\\x.cs' }], WIN);
  assert.equal(bad.length, 5, bad.join('\n'));
  assert.match(bad[0], /step 1: .*not add or remove/);
  assert.match(bad[1], /step 2: .*not a SID/);
  assert.match(bad[2], /step 3: .*removal takes no account/);
  assert.match(bad[3], /step 4: .*only action and sid/);
  assert.match(bad[4], /step 5: unknown field\(s\) source/);
});

test('w7075 finding 4: action and sid belong to the read log task alone', () => {
  const ctx = { platform: 'win32' as NodeJS.Platform, adminKeysFile: 'C:\\ProgramData\\ssh\\administrators_authorized_keys', firewallScript: 'x', devDriveScript: 'y' };
  const p = checkSteps([{ kind: 'revoke-key', file: ctx.adminKeysFile, blob: 'AAAAC3NzaC1lZDI1NTE5AAAAIA', sid: 'S-1-5-18', action: 'add' } as never], ctx);
  assert.ok(p.some((x) => /unknown field\(s\) sid, action|unknown field\(s\) action, sid/.test(x)), p.join('; '));
});

test('w7957: a strict authorize-key step passes the check', () => {
  assert.deepEqual(checkSteps([{ kind: 'authorize-key', file: WIN.adminKeysFile, line: PORTAL_LINE, strict: true }], WIN), []);
  assert.deepEqual(checkSteps([{ kind: 'authorize-key', file: WIN.adminKeysFile, line: `from="100.124.172.97,fd7a:115c:a1e0::7b01:ac61",no-agent-forwarding,no-port-forwarding,no-X11-forwarding ssh-ed25519 ${BLOB} fff-portal@fff-portal`, strict: true }], WIN), []);
});

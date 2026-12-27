import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ELEVATE_PS, ELEVATE_STRICT_PS } from './elevate.ts';
import { checkSteps, type ElevatedStep } from './elevatedCheck.ts';
import { BOOTSTRAP, elevatedPlan, REFUSED_EXIT, sidFromWhoami } from './elevatedRoute.ts';
import { devDrivePsArgs, elevatedCheckContext, exec, firewallArgs, launchElevated, layoutOf } from './worker.ts';
import { versionProblem } from '../../server/agentUvGh.ts';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('w6665: the strict RunAs launch of a heal never exits 0 when Start-Process fails (the old one did)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  // A missing exe fails Start-Process the way a declined prompt does (a terminating error at the -ErrorAction Stop launch),
  // and needs nobody to click: the old form's `exit $p.ExitCode` with $p null exited 0 and the update called it done.
  const env = { ...process.env, FFW_NODE: path.join(os.tmpdir(), 'ffw-w6665-no-such.exe'), FFW_ARGS: 'x' };
  const strict = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ELEVATE_STRICT_PS], { env, timeoutMs: 60_000 });
  assert.equal(strict.code, 1223, `${strict.stdout}${strict.stderr}`);
  const old = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ELEVATE_PS], { env, timeoutMs: 60_000 });
  assert.equal(old.code, 0, 'the default form is unchanged (and is why strict exists)');
});

// w7032: on Windows paths for real (firewallArgs joins with path.join), so it runs in the Windows job (.github/windows-tests.txt).
test('w7032: the steps worker.ts itself builds pass the elevated half\'s own check', { skip: process.platform !== 'win32' && 'Windows paths' }, () => {
  const l = layoutOf('D:\\work\\ffw');
  const steps: ElevatedStep[] = [
    { kind: 'firewall', args: firewallArgs('add', l, 6, ['C:\\Program Files\\Unity\\Hub\\Editor\\6000.0.47f1\\Editor\\Unity.exe'], 'test') },
    { kind: 'firewall', args: firewallArgs('remove', l, 6, [], 'test') },
    { kind: 'dev-drive', args: devDrivePsArgs(['-Action', 'remove', '-Root', 'D:\\work']) },
  ];
  assert.deepEqual(checkSteps(steps, elevatedCheckContext(l.root)), []);
});

// w7036: the protected elevated launch, for real. Only where this process is already elevated (the Windows job's runner,
// never a person's machine: the harness forbids elevated steps there): Start-Process -Verb RunAs then needs no prompt.
// Its one step removes a key line from a key file in a temp folder, so it changes nothing of the machine.
const isElevatedWin = (() => {
  if (process.platform !== 'win32') return false;
  const r = spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'), ['/groups'], { encoding: 'utf8' });
  return /S-1-16-12288|S-1-16-16384/.test(r.stdout ?? '');
})();
const BLOB_DROP = 'AAAAC3NzaC1lZDI1NTE5AAAAIJPzhFYZX4GtbGkBP2Fl8RqwkZaXjQ9fUWN9P+p+/OX3';
const KEEP = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGgE0GjCLsOOdLNBCR5KKXguNoZCX0Mh7C3tZbQzCDQx keep@x';
const DROP = `ssh-ed25519 ${BLOB_DROP} drop@x`;
const winDir = () => process.env.SystemRoot || 'C:\\Windows';
const programFiles = () => process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files';
const protectedParent = () => path.join(programFiles(), 'ffw-elevated');
const protectedDir = (tag: string) => path.join(protectedParent(), tag);
const powershell = () => path.join(winDir(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const runPs = (script: string, env: NodeJS.ProcessEnv = process.env) => spawnSync(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', env, timeout: 120_000 });
const mySid = () => sidFromWhoami(spawnSync(path.join(winDir(), 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).stdout);
// Each allow rule of a file or folder as "<SID> <rights as a number>" (rights that grant writing: WRITE_MASK).
const rulesOf = (p: string) => runPs(`$a = if ([IO.Directory]::Exists('${p}')) { [IO.Directory]::GetAccessControl('${p}') } else { [IO.File]::GetAccessControl('${p}') }; foreach ($r in $a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) { if ($r.AccessControlType -eq 'Allow') { "$($r.IdentityReference.Value) $([int64][int]$r.FileSystemRights)" } }`).stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => { const [sid, rights] = l.split(' '); return { sid, rights: Number(rights) }; });
// WriteData, AppendData, WriteEA, WriteAttributes, Delete, DeleteChild, WRITE_DAC, WRITE_OWNER, GENERIC_ALL, GENERIC_WRITE.
const WRITE_MASK = 0x2 | 0x4 | 0x10 | 0x100 | 0x10000 | 0x40 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000;
const ownerOf = (dir: string) => spawnSync(path.join(winDir(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command', `[IO.Directory]::GetAccessControl('${dir}').GetOwner([Security.Principal.SecurityIdentifier]).Value`], { encoding: 'utf8' }).stdout.trim();

// The steps revoke a key from a temp file, which the field check (enforce by default since w7035) refuses: these tests
// are of the route, so every launch through the caller passes FFW_ELEVATED_CHECK=warn, the check's recovery.
function keyCase(name: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ffw-w7036-${name}-`));
  const keys = path.join(dir, 'authorized_keys');
  fs.writeFileSync(keys, `${KEEP}\n${DROP}\n`);
  const tag = `t${process.pid}-${name}-${crypto.randomUUID().slice(0, 6)}`;
  const steps: ElevatedStep[] = [{ kind: 'revoke-key', file: keys, blob: BLOB_DROP }];
  const done = () => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(protectedDir(tag), { recursive: true, force: true });
  };
  return { keys, tag, steps, ran: () => fs.readFileSync(keys, 'utf8') === `${KEEP}\n`, done };
}

test('w7036: the protected launch runs node and the code from an Administrators-owned copy and logs there', { skip: !isElevatedWin && 'an elevated Windows runner only' }, async () => {
  const c = keyCase('ok');
  try {
    const text = await launchElevated(c.steps, { tag: c.tag, strict: true, env: { ...process.env, FFW_ELEVATED_ROUTE: '', FFW_ELEVATED_CHECK: 'warn' } });
    assert.match(text, /removed 1 line\(s\) from /);
    assert.ok(c.ran());
    // Node flags the test runner adds are left out with a WARNING; the route itself must not have fallen back.
    assert.doesNotMatch(text, /protected elevated launch \(w7036, warn only\)|refused the elevated launch/, text);
    const d = protectedDir(c.tag);
    assert.equal(ownerOf(d), 'S-1-5-32-544');
    assert.deepEqual(fs.readdirSync(d), ['elevated.log'], 'the copies go; the log stays for the caller');
    assert.match(fs.readFileSync(path.join(d, 'elevated.log'), 'utf8'), /removed 1 line/);
    // w7048 finding 4: the folder is Administrators' and SYSTEM's only; the log is the one thing the account may read.
    for (const r of rulesOf(d)) assert.ok(['S-1-5-32-544', 'S-1-5-18'].includes(r.sid), `${d} lets ${r.sid} in`);
    const me = mySid();
    const logRules = rulesOf(path.join(d, 'elevated.log'));
    for (const r of logRules) assert.ok(['S-1-5-32-544', 'S-1-5-18', me].includes(r.sid), `the log lets ${r.sid} in`);
    const mine = logRules.filter((r) => r.sid === me);
    assert.ok(mine.length > 0, 'the account may read the log');
    for (const r of mine) assert.equal(r.rights & WRITE_MASK, 0, `the account's rights on the log are ${r.rights.toString(16)}`);
  } finally {
    c.done();
  }
});

test('w7036: a folder already there: FFW_ELEVATED_ROUTE=warn runs the old route with a WARNING; the default (enforce since w7049) refuses and runs nothing', { skip: !isElevatedWin && 'an elevated Windows runner only' }, async () => {
  // Only an administrator can make a folder in the protected parent (the first test made it): as this elevated test does.
  assert.ok(fs.existsSync(protectedParent()), 'the first test made the protected parent');
  const c = keyCase('pre');
  try {
    fs.mkdirSync(protectedDir(c.tag));
    const text = await launchElevated(c.steps, { tag: c.tag, env: { ...process.env, FFW_ELEVATED_ROUTE: 'warn', FFW_ELEVATED_CHECK: 'warn' } });
    assert.match(text, /WARNING: protected elevated launch \(w7036, warn only\): .* was there before this launch made it; ran the steps from the checkout instead/);
    assert.ok(c.ran(), text);
  } finally {
    c.done();
  }
  const e = keyCase('pre-enforce');
  try {
    fs.mkdirSync(protectedDir(e.tag));
    await assert.rejects(launchElevated(e.steps, { tag: e.tag, env: { ...process.env, FFW_ELEVATED_ROUTE: '', FFW_ELEVATED_CHECK: 'warn' } }), /protected elevated launch refused/);
    assert.ok(!e.ran(), 'nothing ran');
  } finally {
    e.done();
  }
});

test('w7036: a copy whose hash differs from what the caller read warns and runs (warn only); enforce exits 86 and runs nothing', { skip: !isElevatedWin && 'an elevated Windows runner only' }, () => {
  for (const mode of ['warn', 'enforce'] as const) {
    const c = keyCase(`hash-${mode}`);
    try {
      // The caller "read" other bytes for elevatedCheck.ts than the file holds: as if it changed between the read and the copy.
      const plan = elevatedPlan({ src: SRC, windowsDir: winDir(), programFiles: programFiles(), tag: c.tag, tempDir: os.tmpdir(), steps: c.steps, nodeExe: process.execPath, execArgv: process.execArgv, userSid: mySid(), mode, readFile: (f) => (f.endsWith('elevatedCheck.ts') ? Buffer.from('not these bytes') : fs.readFileSync(f)) });
      assert.ok(plan.dir, plan.warnings.join('\n'));
      for (const w of plan.writes) fs.writeFileSync(w.file, w.bytes, { flag: 'wx' });
      try {
        const r = spawnSync(plan.exe, plan.argLine.split(' '), { encoding: 'utf8', timeout: 5 * 60_000 });
        const log = fs.existsSync(plan.logs[0]) ? fs.readFileSync(plan.logs[0], 'utf8') : '';
        if (mode === 'warn') {
          assert.equal(r.status, 0, `${r.stdout}${r.stderr}${log}`);
          // Twice: the bootstrap's own line (w7058 finding C: it does not rest on the code it warns about), then node's.
          assert.equal(log.match(/WARNING: protected elevated launch \(w7036, warn only\): the copy of .*elevatedCheck\.ts has SHA-256/g)?.length, 2, log);
          assert.ok(c.ran());
        } else {
          assert.equal(r.status, REFUSED_EXIT, `${r.stdout}${r.stderr}${log}`);
          assert.match(`${log}${r.stderr}`, /FAILED: protected elevated launch \(w7036\): the copy of .*elevatedCheck\.ts/);
          assert.match(log, /FAILED: protected elevated launch \(w7036\): the copy of .*elevatedCheck\.ts/, `stderr: ${r.stderr}`);
          assert.ok(!c.ran(), 'nothing ran');
        }
      } finally {
        for (const w of plan.writes) fs.rmSync(w.file, { force: true });
      }
    } finally {
      c.done();
    }
  }
});

test('w7036: the recovery FFW_ELEVATED_ROUTE=old runs the launch before w7036 and makes no protected folder', { skip: !isElevatedWin && 'an elevated Windows runner only' }, async () => {
  const c = keyCase('old');
  try {
    const text = await launchElevated(c.steps, { tag: c.tag, strict: true, env: { ...process.env, FFW_ELEVATED_ROUTE: 'old', FFW_ELEVATED_CHECK: 'warn' } });
    assert.match(text, /off by FFW_ELEVATED_ROUTE=old/);
    assert.match(text, /removed 1 line\(s\) from /);
    assert.ok(c.ran());
    assert.ok(!fs.existsSync(protectedDir(c.tag)));
  } finally {
    c.done();
  }
});

test('w7048 finding 4: a source that is a link is refused (enforce: exit 86, FAILED in the log, nothing ran; warn: the fallback, its reason in the protected log); the copies go', { skip: !isElevatedWin && 'an elevated Windows runner only' }, () => {
  for (const mode of ['enforce', 'warn'] as const) {
    const c = keyCase(`link-${mode}`);
    try {
      const plan = elevatedPlan({ src: SRC, windowsDir: winDir(), programFiles: programFiles(), tag: c.tag, tempDir: os.tmpdir(), steps: c.steps, nodeExe: process.execPath, execArgv: process.execArgv, userSid: mySid(), mode });
      assert.ok(plan.dir, plan.warnings.join('\n'));
      // The steps file is a symbolic link to the real bytes (same hash): a link could read a file only administrators may.
      for (const w of plan.writes) {
        fs.writeFileSync(`${w.file}.real`, w.bytes, { flag: 'wx' });
        fs.symlinkSync(`${w.file}.real`, w.file, 'file');
      }
      try {
        const r = spawnSync(plan.exe, plan.argLine.split(' '), { encoding: 'utf8', timeout: 5 * 60_000 });
        const log = fs.existsSync(plan.logs[0]) ? fs.readFileSync(plan.logs[0], 'utf8') : '';
        if (mode === 'enforce') {
          assert.equal(r.status, REFUSED_EXIT, `${r.stdout}${r.stderr}${log}`);
          assert.match(`${log}${r.stderr}`, /FAILED: protected elevated launch \(w7036\): .* is a link/);
          assert.match(log, /FAILED: protected elevated launch \(w7036\): .* is a link/, `stderr: ${r.stderr}`);
          assert.ok(!c.ran(), 'nothing ran');
        } else {
          // Any failure in the copy step falls back under warn. The reason is in the protected log, written by the
          // bootstrap before the checkout's code starts, so that code cannot drop it (w7058 finding C).
          assert.equal(r.status, 0, `${r.stdout}${r.stderr}${log}`);
          assert.match(log, /WARNING: protected elevated launch \(w7036, warn only\): .* is a link; ran the steps from the checkout instead/, `stderr: ${r.stderr}`);
          assert.ok(c.ran(), 'the fallback ran the step');
        }
        assert.deepEqual(fs.readdirSync(protectedDir(c.tag)), ['elevated.log'], 'the copies go either way');
      } finally {
        for (const w of plan.writes) for (const f of [w.file, `${w.file}.real`]) fs.rmSync(f, { force: true });
        // The warn fallback logs to the old route's log in TEMP too; the protected one goes with c.done().
        for (const f of plan.logs.slice(1)) fs.rmSync(f, { force: true });
      }
    } finally {
      c.done();
    }
  }
});

// w7048 finding 2: what the protected node gets. No elevation needed: the bootstrap's own functions run in a plain
// PowerShell whose environment carries what an account could set in HKCU\Environment.
test('w7048 finding 2: the protected child gets the machine environment, not the account\'s: no code-loading variables, TEMP and TMP in the protected folder, ProgramData from Windows', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const src = fs.readFileSync(BOOTSTRAP, 'utf8');
  const fns = src.slice(src.indexOf('# FFW-VALUES'), src.indexOf('# FFW-MAIN'));
  assert.ok(fns.includes('function Start-Child'), 'the functions are between the markers');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w7048-env-'));
  try {
    const out = path.join(dir, 'env.txt');
    const tmp = path.join(dir, 'tmp');
    const realProgramData = process.env.ProgramData || 'C:\\ProgramData';
    const env: NodeJS.ProcessEnv = { ...process.env, OPENSSL_CONF: 'C:\\planted\\openssl.cnf', OPENSSL_MODULES: 'C:\\planted', SSL_CERT_FILE: 'C:\\planted\\ca.pem', COR_ENABLE_PROFILING: '0', COR_PROFILER: '{00000000-0000-0000-0000-000000000000}', COR_PROFILER_PATH: 'C:\\planted\\p.dll', COMPLUS_FfwPlanted: 'C:\\planted', DOTNET_STARTUP_HOOKS: 'C:\\planted\\h.dll', NODE_OPTIONS: '--require C:\\planted\\x.js', NODE_PATH: 'C:\\planted', TEMP: 'C:\\planted-temp', TMP: 'C:\\planted-temp', ProgramData: 'C:\\planted-pd', ALLUSERSPROFILE: 'C:\\planted-pd', PSModulePath: 'C:\\planted', Path: `C:\\planted;${process.env.Path ?? process.env.PATH ?? ''}` };
    const r = runPs(`${fns}\n$c = Start-Child "$sys\\cmd.exe" '/d /c set > "${out}"' $true '${tmp}' '${dir}'\nexit $c`, env);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    const vars = new Map(fs.readFileSync(out, 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).toUpperCase(), l.slice(l.indexOf('=') + 1)] as const));
    for (const k of vars.keys()) assert.doesNotMatch(k, /^(NODE_|NPM_|OPENSSL_|SSL_|COR_|CORECLR_|COMPLUS_|DOTNET_)/, `${k} reached the child`);
    for (const [k, v] of vars) assert.ok(!v.toLowerCase().includes('planted'), `${k}=${v} reached the child`);
    assert.equal(vars.get('TEMP'), tmp);
    assert.equal(vars.get('TMP'), tmp);
    assert.equal(vars.get('PROGRAMDATA')?.toLowerCase(), realProgramData.toLowerCase());
    assert.equal(vars.get('ALLUSERSPROFILE')?.toLowerCase(), realProgramData.toLowerCase());
    assert.equal(vars.get('SYSTEMROOT')?.toLowerCase(), winDir().toLowerCase());
    assert.match(vars.get('PATH') ?? '', /System32/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w11165: a program ended at its time limit is answered with that reason, also when its output closes at once', async () => {
  const slow = await exec(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 1000 });
  assert.equal(slow.code, -1);
  assert.match(slow.stderr, /\(stopped after 1 s\)/);
  // The wait of agentUvGh.ts versionProblem reads those words: slow is asked again.
  const waits: number[] = [];
  const said = await versionProblem('x', 'the rustc', '1', () => '1', { exec: async (_c, _a, o) => (waits.push(o!.timeoutMs!), waits.length === 1 ? slow : { code: 0, stdout: '1', stderr: '' }) });
  assert.equal(said, undefined);
  assert.equal(waits.length, 2);
});

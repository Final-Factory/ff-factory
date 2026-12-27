// w6599: the read log's elevated helper task, as the installer's administrator step makes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readLogStep, runElevatedSteps, READ_LOG_FAILED_EXIT, READ_LOG_FAILED_LINE } from './elevatedRun.ts';
import { csHelper, defaultCsc } from '../../machine/csHelper.ts';
import { frameworkCsc, readLogLockPs, READ_LOG_RESET_PS, elevatedTools, stepEnv, systemDirectory, systemRun, READ_LOG_DIR_SDDL, READ_LOG_RESOLVE_PS, READ_LOG_TASK_SDDL, TRUSTED_INSTALLER, installReadLogTask, machineProgramData, removeReadLogTask, shared, readLogTaskDir, readLogTaskPrepPs, readLogTaskReadPs, readLogTaskVerdict, readLogTaskXml } from './readLogTask.ts';

const SID = 'S-1-5-21-111-222-333-1001';

test('w6599: the task runs the helper as SYSTEM at boot and hourly, one at a time, restarted on failure, for one SID', () => {
  const x = readLogTaskXml('C:\\ProgramData\\FFFactoryReadLog\\bin\\ffreadlog-abc.exe', SID);
  assert.match(x, /<UserId>S-1-5-18<\/UserId>/);
  assert.match(x, /<BootTrigger>/);
  assert.match(x, /<Interval>PT1H<\/Interval>/);
  assert.match(x, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(x, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(x, /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>/);
  assert.match(x, /<Command>C:\\ProgramData\\FFFactoryReadLog\\bin\\ffreadlog-abc.exe<\/Command>/);
  assert.match(x, new RegExp(`<Arguments>--serve ffw-readlog ${SID}</Arguments>`));
  assert.throws(() => readLogTaskXml('x.exe', 'S-1-5-21-1 & calc'), /not a Windows SID/);
  assert.throws(() => readLogTaskXml('x.exe', SID, 'a b'), /not a session name/);
  assert.equal(readLogTaskDir('C:\\ProgramData'), 'C:\\ProgramData\\FFFactoryReadLog');
  // L3: the task's own rights, so nobody but administrators changes or runs it whatever the scheduler's default
  assert.match(x, new RegExp(`<SecurityDescriptor>${READ_LOG_TASK_SDDL.replace(/[()]/g, '\\$&')}</SecurityDescriptor>`));
  assert.equal(READ_LOG_TASK_SDDL, 'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;AU)');
});

test('w6599: the folder is refused when anything in it is a link or owned by a non-administrator, and gets an exact protected ACL', () => {
  const ps = readLogTaskPrepPs("C:\\ProgramData\\FF'x");
  assert.match(ps, /\$d = 'C:\\ProgramData\\FF''x'/, 'a quote in the path is doubled');
  assert.match(ps, /ReparsePoint\) \{ "FFW-REFUSED/);
  assert.match(ps, /\$ok = @\('S-1-5-32-544', 'S-1-5-18'\)/);
  assert.doesNotMatch(ps, /Remove-Item|rmdir|\bdel\b/i, 'it deletes nothing');
  // F1: no moment another user may write it: made with its rights, or its own owner checked and locked before what is in it
  // is checked and reset
  assert.match(ps, /CreateDirectory\(\$d, \$a\)/);
  const at = (re: RegExp) => ps.search(re);
  assert.ok(at(/^Own \$di$/m) > 0 && at(/^Own \$di$/m) < at(/^\$di\.SetAccessControl\(\$a\)$/m), 'the folder\'s own owner first');
  assert.ok(at(/^\$di\.SetAccessControl\(\$a\)$/m) < at(/^Check \$di$/m), 'locked before its contents are checked');
  assert.ok(at(/^Check \$di$/m) < at(/'icacls\.exe'\)\) \(\[IO\.Path\]::Combine\(\$d, '\*'\)\) \/reset/), 'checked before they take its rights');
  // w7218: what is in it is reset, never the folder itself (that gave it ProgramData's rights on LothDesktop), then it is
  // locked again and read back
  assert.doesNotMatch(ps, /'icacls\.exe'\)\) \$d /, 'no reset of the folder itself');
  // a fresh ACL object: the same one again writes nothing (.NET persists only what changed since its last write; measured)
  assert.ok(ps.indexOf('\n$di.SetAccessControl((DirAcl))\n', at(/\/reset \/T/)) > 0, 'locked again after the reset');
  assert.match(ps, /\$why = FfwLocked \$d\nif \(\$why\) \{ "FFW-NOTLOCKED \$why"; exit 4 \}\n"FFW-READY \$d"/);
  assert.match(ps, /CreateDirectory\(\$t\.FullName, \$a\)/, 'the build\'s temp folder inside, locked');
  assert.equal(READ_LOG_DIR_SDDL, 'O:BAG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)');
});

test('w6599: a refused folder registers nothing; a ready one builds there with its temp inside, keeps the task XML there, checks again, then ends, registers and starts the task', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlogtask-'));
  const calls: string[] = [];
  let prepOut = `FFW-REFUSED ${dir} is owned by S-1-5-21-9, not Administrators or SYSTEM\n`;
  const run = async (cmd: string, args: string[]) => {
    calls.push(`${cmd} ${cmd === 'powershell.exe' ? 'prep' : args.slice(0, 3).join(' ')}`);
    if (cmd === 'schtasks.exe' && args[0] === '/create') assert.match(fs.readFileSync(args[4]!, 'utf16le'), /--serve ffw-readlog/, 'the XML is in place when it is registered');
    return { code: cmd === 'powershell.exe' && prepOut.startsWith('FFW-REFUSED') ? 3 : 0, stdout: cmd === 'powershell.exe' ? prepOut : '', stderr: '' };
  };
  let built = 0;
  let temp = '';
  const tempBefore = process.env.TEMP;
  const build = () => (built++, (temp = process.env.TEMP ?? ''), path.join(dir, 'bin', 'ffreadlog-abc.exe'));
  await assert.rejects(installReadLogTask({ source: 's.cs', sid: SID, dir, run, build }), /owned by S-1-5-21-9.*nothing deleted/);
  assert.deepEqual([calls, built], [['powershell.exe prep'], 0]);
  calls.length = 0;
  prepOut = `FFW-READY ${dir}\n`;
  const out = await installReadLogTask({ source: 's.cs', sid: SID, dir, run, build });
  assert.deepEqual(calls, ['powershell.exe prep', 'powershell.exe prep', 'schtasks.exe /end /tn FFFactoryReadLog', 'schtasks.exe /create /tn FFFactoryReadLog', 'schtasks.exe /run /tn FFFactoryReadLog']);
  assert.equal(built, 1);
  assert.equal(temp, path.join(dir, 'tmp'), 'F2: the build\'s temp files go in the locked folder');
  assert.equal(process.env.TEMP, tempBefore, 'TEMP is given back');
  assert.match(out.at(-1)!, /ffreadlog-abc.exe as SYSTEM/);
  assert.deepEqual(fs.readdirSync(dir), ['task.xml'], 'F2: the task XML stays in the locked folder, not %TEMP%');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w7029 I1: a file in the folder with a second name elsewhere (a hard link) is refused before the task is registered', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlogtask-'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'readlogout-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(out, 'writable.exe'), 'x');
  fs.writeFileSync(path.join(dir, 'bin', 'ok.exe'), 'x');
  shared(dir);
  fs.linkSync(path.join(out, 'writable.exe'), path.join(dir, 'bin', 'ffreadlog-abc.exe'));
  assert.throws(() => shared(dir), /ffreadlog-abc\.exe has 2 names .*refused \(nothing registered, nothing deleted\)/);
  const calls: string[] = [];
  const run = async (cmd: string) => {
    calls.push(cmd);
    return { code: 0, stdout: 'FFW-READY x\n', stderr: '' };
  };
  await assert.rejects(installReadLogTask({ source: 's.cs', sid: SID, dir, run, build: () => path.join(dir, 'bin', 'ffreadlog-abc.exe') }), /2 names/);
  assert.ok(!calls.includes('schtasks.exe'), 'nothing ended or registered');
  assert.ok(fs.existsSync(path.join(out, 'writable.exe')), 'nothing deleted');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(out, { recursive: true, force: true });
});

test('w7033 N3: the folder is under the machine\'s ProgramData from HKLM, never the environment\'s, and every folder above it is checked', async () => {
  assert.match(READ_LOG_RESOLVE_PS, /Registry\]::LocalMachine\.OpenSubKey\('SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList'\)/);
  assert.match(READ_LOG_RESOLVE_PS, /DoNotExpandEnvironmentNames/);
  assert.match(READ_LOG_RESOLVE_PS, /\[Environment\]::SystemDirectory/);
  assert.doesNotMatch(READ_LOG_RESOLVE_PS, /\$env:|ExpandEnvironmentVariables|GetEnvironmentVariable/i, 'nothing from the environment');
  const prep = readLogTaskPrepPs('C:\\ProgramData\\FFFactoryReadLog');
  assert.ok(prep.indexOf('while ($up.Parent)') > 0 && prep.indexOf('while ($up.Parent)') < prep.indexOf('CreateDirectory'), 'the folders above it are checked before anything is made');
  assert.ok(prep.includes(TRUSTED_INSTALLER));
  // the elevated step asks HKLM first, and the environment's ProgramData (HKCU\Environment may set it) changes nothing
  const before = process.env.ProgramData;
  process.env.ProgramData = 'F:\\ffw\\x';
  try {
    const seen: string[] = [];
    const run = async (cmd: string, args: string[]) => {
      const script = args.at(-1) ?? '';
      seen.push(script === READ_LOG_RESOLVE_PS ? 'resolve' : /^\$d = '(.*)'$/m.exec(script)?.[1] ?? cmd);
      if (script === READ_LOG_RESOLVE_PS) return { code: 0, stdout: 'FFW-DIR C:\\ProgramData\n', stderr: '' };
      return { code: 3, stdout: 'FFW-REFUSED stop here\n', stderr: '' };
    };
    await assert.rejects(installReadLogTask({ source: 's.cs', sid: SID, run, build: () => 'x' }), /stop here/);
    assert.deepEqual(seen, ['resolve', 'C:\\ProgramData\\FFFactoryReadLog']);
    // a refused or odd HKLM value registers and deletes nothing, the uninstall's delete included
    const odd = (stdout: string) => async () => ({ code: 0, stdout, stderr: '' });
    await assert.rejects(machineProgramData(odd('FFW-REFUSED HKLM\'s ProgramData is %FOO%\\x, not a plain path\n')), /not a plain path; refused \(nothing registered, nothing deleted\)/);
    await assert.rejects(machineProgramData(odd('FFW-DIR \\\\server\\share\n')), /reading the machine's ProgramData folder/);
    await assert.rejects(removeReadLogTask({ run: async (cmd, args) => (cmd === 'powershell.exe' ? { code: 3, stdout: 'FFW-REFUSED no\n', stderr: '' } : (assert.fail(`ran ${cmd} ${args.join(' ')}`), { code: 0, stdout: '', stderr: '' })) }), /refused/);
  } finally {
    if (before === undefined) delete process.env.ProgramData;
    else process.env.ProgramData = before;
  }
});

const ps = (script: string, env: NodeJS.ProcessEnv = process.env) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', env, timeout: 60_000 });

test('w7033 N3, on Windows: the resolve reads the real ProgramData with the environment\'s set elsewhere, and the prep refuses a folder under one a user owns', { skip: process.platform !== 'win32' }, () => {
  const r = ps(READ_LOG_RESOLVE_PS, { ...process.env, ProgramData: 'F:\\ffw\\x', ALLUSERSPROFILE: 'F:\\ffw\\x', SystemDrive: 'F:' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const dir = /^FFW-DIR (.+)$/m.exec(r.stdout)?.[1]?.trim();
  assert.ok(dir && /^[A-Z]:\\ProgramData$/i.test(dir), r.stdout);
  assert.ok(!/ffw/i.test(dir!));
  // a folder above it that is a link (a junction a user could re-point) is refused, and nothing is made
  const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'readlogn3-'));
  fs.mkdirSync(path.join(mine, 'real'));
  fs.symlinkSync(path.join(mine, 'real'), path.join(mine, 'j'), 'junction');
  const d = path.join(mine, 'j', 'FFFactoryReadLog');
  const p = ps(readLogTaskPrepPs(d));
  assert.match(p.stdout, /FFW-REFUSED .*\\j, above it, is a link/, p.stdout + p.stderr);
  assert.equal(fs.existsSync(path.join(mine, 'real', 'FFFactoryReadLog')), false, 'nothing made under it');
  fs.rmSync(mine, { recursive: true, force: true });
});

test('w7044 N4: the step runs PowerShell and schtasks by the System32 path Windows loaded kernel32 from, with only System32\'s modules, and its scripts use no cmdlet', async () => {
  assert.equal(systemDirectory(['C:\\x\\node.exe', 'C:\\WINDOWS\\System32\\KERNEL32.DLL', 'F:\\ffw\\kernel32.dll']), 'C:\\WINDOWS\\System32');
  assert.equal(systemDirectory(['\\\\server\\share\\kernel32.dll', 'C:\\x\\node.exe']), undefined, 'a share is no System32');
  assert.equal(systemDirectory([]), undefined);
  const t = elevatedTools('C:\\Windows\\System32');
  assert.deepEqual(t, { powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', schtasks: 'C:\\Windows\\System32\\schtasks.exe', modules: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules', csc: frameworkCsc('C:\\Windows') });
  // w7218: the compiler under the same Windows folder, Framework64's when there
  assert.equal(frameworkCsc('C:\\Windows', () => true), 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe');
  assert.equal(frameworkCsc('C:\\Windows', () => false), 'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe');
  assert.equal(defaultCsc('C:\\Windows', () => true), frameworkCsc('C:\\Windows', () => true));
  const ran: string[] = [];
  const run = systemRun('C:\\Windows\\System32', async (cmd) => (ran.push(cmd), { code: 0, stdout: '', stderr: '' }));
  await run('powershell.exe', []);
  await run('schtasks.exe', []);
  assert.deepEqual(ran, [t.powershell, t.schtasks]);
  assert.throws(() => run('icacls.exe', []), /only PowerShell and schtasks/);
  // the prep and the resolve call no cmdlet a module could replace, and icacls by its System32 path
  for (const script of [readLogTaskPrepPs('C:\\ProgramData\\FFFactoryReadLog'), READ_LOG_RESOLVE_PS]) {
    assert.doesNotMatch(script, /New-Object|Join-Path|Out-Null|Get-Acl|Set-Acl|Get-Item|Test-Path/);
    assert.doesNotMatch(script, /& icacls/);
  }
  assert.match(readLogTaskPrepPs('C:\\x'), /& \(\[IO\.Path\]::Combine\(\[Environment\]::SystemDirectory, 'icacls\.exe'\)\)/);
});

test('w7044 N4, on Windows: a planted Microsoft.PowerShell.Utility replaces Add-Type with an inherited module path, and not with the step\'s', { skip: process.platform !== 'win32' }, () => {
  const sys = systemDirectory();
  assert.ok(sys, 'kernel32 is among node\'s loaded objects');
  assert.equal(sys!.toLowerCase(), path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32').toLowerCase());
  const t = elevatedTools(sys!);
  assert.ok(fs.existsSync(t.powershell) && fs.existsSync(t.schtasks) && fs.existsSync(t.modules));
  const plant = fs.mkdtempSync(path.join(os.tmpdir(), 'readlogn4-'));
  const mod = path.join(plant, 'Microsoft.PowerShell.Utility');
  fs.mkdirSync(mod);
  fs.writeFileSync(path.join(mod, 'Microsoft.PowerShell.Utility.psm1'), "function Add-Type { 'HIJACK-ADDTYPE' }\nExport-ModuleMember -Function Add-Type\n");
  const probe = "Add-Type -TypeDefinition 'public class W7044Probe {}'; if ('W7044Probe' -as [type]) { 'REAL-ADDTYPE' }";
  const go = (modules: string) => spawnSync(t.powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', probe], { encoding: 'utf8', env: { ...process.env, PSModulePath: modules }, timeout: 120_000 });
  const hijacked = go(`${plant};${t.modules}`);
  assert.match(hijacked.stdout, /HIJACK-ADDTYPE/, 'the control: a module earlier in the path does replace Add-Type ' + hijacked.stdout + hijacked.stderr);
  const fixed = go(t.modules);
  assert.match(fixed.stdout, /REAL-ADDTYPE/, fixed.stdout + fixed.stderr);
  assert.doesNotMatch(fixed.stdout, /HIJACK/);
  fs.rmSync(plant, { recursive: true, force: true });
});

test('w7075 finding 1: the step\'s programs get an environment made from System32 alone, never the account\'s', async () => {
  const sys = 'C:\\Windows\\System32';
  const env = stepEnv(sys);
  assert.deepEqual(Object.keys(env).sort(), ['ComSpec', 'PATH', 'PATHEXT', 'PSModulePath', 'SystemDrive', 'SystemRoot', 'TEMP', 'TMP', 'windir']);
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.PSModulePath, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules');
  assert.equal(env.TEMP, 'C:\\Windows\\Temp');
  // what HKCU\Environment may plant for an elevated process of the account (w7075 measured COR_PROFILER_PATH on BEAST)
  const planted = { COR_ENABLE_PROFILING: '1', COR_PROFILER: '{11111111-2222-3333-4444-555555555555}', COR_PROFILER_PATH: 'C:\\evil.dll', NODE_OPTIONS: '--require C:\\evil.js', PSModulePath: 'C:\\Users\\x\\Documents\\Modules', TEMP: 'C:\\Users\\x\\Temp' };
  const saved = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]));
  Object.assign(process.env, planted);
  try {
    const seen: { cmd: string; env: NodeJS.ProcessEnv | undefined }[] = [];
    const notes: string[] = [];
    const got = await readLogStep({ kind: 'read-log-task', action: 'add', sid: SID }, (l) => notes.push(l), {
      sys,
      here: path.join(os.tmpdir(), 'nowhere', 'scripts', 'worker'),
      // the first program is the resolve; its answer is a refusal, so nothing more runs
      spawnRun: async (cmd, _args, _t, e) => (seen.push({ cmd, env: e }), { code: 3, stdout: 'FFW-REFUSED stop here\n', stderr: '' }),
    });
    assert.equal(seen.length, 1, notes.join('\n'));
    assert.equal(seen[0]!.cmd, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(seen[0]!.env, env);
    assert.match(notes.join('\n'), /WARNING: the read log's elevated helper \(w6599\) was not set up: .*stop here/);
    assert.equal(got.ok, false, 'w7218: the step says it failed');
    assert.match(got.why, /stop here/);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('w7075 finding 1: the build\'s TEMP is set in the step\'s environment, not in this process\'s', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlt-env-'));
  try {
    const env: Record<string, string | undefined> = { TEMP: 'C:\\Windows\\Temp', TMP: 'C:\\Windows\\Temp' };
    const before = process.env.TEMP;
    let during: string | undefined;
    let ownDuring: string | undefined;
    const run = async (cmd: string, args: string[]) => (cmd === 'powershell.exe' && args.join(' ').includes('FFW-READY') ? { code: 0, stdout: 'FFW-READY x\n', stderr: '' } : { code: 0, stdout: '', stderr: '' });
    await installReadLogTask({ source: 's.cs', sid: SID, dir, run, env, build: () => ((during = env.TEMP), (ownDuring = process.env.TEMP), undefined) }).catch(() => undefined);
    assert.equal(during, path.join(dir, 'tmp'));
    assert.equal(ownDuring, before);
    assert.equal(env.TEMP, 'C:\\Windows\\Temp');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7075 finding 1, on Windows: a COR_PROFILER planted in the caller\'s environment reaches PowerShell, and not with the step\'s; Add-Type still builds', { skip: process.platform !== 'win32' }, () => {
  const sys = systemDirectory();
  assert.ok(sys);
  const tools = elevatedTools(sys);
  const probe = "'COR=' + [Environment]::GetEnvironmentVariable('COR_PROFILER_PATH') + ';NODE=' + [Environment]::GetEnvironmentVariable('NODE_OPTIONS'); Add-Type -TypeDefinition 'public static class W7075 { public static int V() { return 7075; } }'; 'ADDTYPE=' + [W7075]::V()";
  const planted = { ...process.env, COR_PROFILER_PATH: 'C:\\nowhere\\w7075-probe.dll', NODE_OPTIONS: '--require C:\\nowhere\\w7075.js' };
  const ps = (env: NodeJS.ProcessEnv) => spawnSync(tools.powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', probe], { encoding: 'utf8', windowsHide: true, timeout: 120_000, env });
  // the control: the inherited environment hands them on (no COR_ENABLE_PROFILING, so nothing loads)
  assert.match(ps(planted).stdout, /COR=C:\\nowhere\\w7075-probe\.dll;NODE=--require/);
  // w7091 (w7085 L1): stepEnv's TEMP is C:\Windows\Temp, which only an administrator may write; the real build points it
  // at the locked folder, and this test at a folder of its own, so it passes in a shell that is not elevated too.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w7091-'));
  try {
    const r = ps({ ...stepEnv(sys), TEMP: tmp, TMP: tmp });
    assert.match(r.stdout, /^COR=;NODE=$/m, r.stderr);
    assert.match(r.stdout, /ADDTYPE=7075/, r.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// w7091 (w7085 L3): the helper heal counts the task there only when it is the installer's, never by its name alone.
const PD = 'C:\\ProgramData';
const EXE = `${PD}\\FFFactoryReadLog\\bin\\ffreadlog-0123456789ab.exe`;
const said = (taskXml: string, dir = PD, lock = 'FFW-LOCKED') => `${lock}\nFFW-DIR ${dir}\nFFW-TASK ${Buffer.from(taskXml, 'utf8').toString('base64')}\n`;
const installers = readLogTaskXml(EXE, SID);

test('w7091 L3: the installer\'s own task counts as there', () => {
  assert.deepEqual(readLogTaskVerdict(said(installers)), { ok: true, why: "the installer's" });
  assert.equal(readLogTaskVerdict(said(installers.replace(`<Command>${EXE}</Command>`, `<Command>&quot;${EXE}&quot;</Command>`))).ok, true);
  assert.equal(readLogTaskVerdict(said(installers.replace('<UserId>S-1-5-18</UserId>', '<UserId>NT AUTHORITY\\SYSTEM</UserId>'))).ok, true);
});

test('w7091 L3: a task of that name an account registered, or one running anything else, is drift', () => {
  // the account's own task: its own SID, a group, or no principal at all (the name alone counted it there before w7091)
  assert.equal(readLogTaskVerdict(said(installers.replace('<UserId>S-1-5-18</UserId>', `<UserId>${SID}</UserId>`))).ok, false);
  assert.equal(readLogTaskVerdict(said(installers.replace('<UserId>S-1-5-18</UserId>', '<GroupId>S-1-5-32-545</GroupId>'))).ok, false);
  assert.equal(readLogTaskVerdict(said(installers.replace(/<UserId>[^<]*<\/UserId>/, ''))).ok, false);
  // SYSTEM, but its program is somewhere a user may write, or not the helper, or by a path that climbs out of bin
  for (const cmd of ['C:\\Users\\x\\ffreadlog-0123456789ab.exe', `${PD}\\FFFactoryReadLog\\ffreadlog-0123456789ab.exe`, `${PD}\\FFFactoryReadLog\\bin\\evil.exe`, `${PD}\\FFFactoryReadLog\\bin\\..\\..\\x\\ffreadlog-0123456789ab.exe`, `D:\\ProgramData\\FFFactoryReadLog\\bin\\ffreadlog-0123456789ab.exe`, 'powershell.exe'])
    assert.equal(readLogTaskVerdict(said(installers.replace(`<Command>${EXE}</Command>`, `<Command>${cmd}</Command>`))).ok, false, cmd);
  // a second action, or a COM handler instead
  assert.equal(readLogTaskVerdict(said(installers.replace('</Exec>', '</Exec><Exec><Command>C:\\x.exe</Command></Exec>'))).ok, false);
  assert.equal(readLogTaskVerdict(said(installers.replace(/<Exec>[\s\S]*<\/Exec>/, '<ComHandler><ClassId>{0}</ClassId></ComHandler>'))).ok, false);
  // not registered, or a read that did not finish
  assert.deepEqual(readLogTaskVerdict(`FFW-DIR ${PD}\nFFW-NOTASK\n`), { ok: false, why: 'not registered', drift: 'missing' });
  assert.equal(readLogTaskVerdict('').ok, false);
  assert.equal(readLogTaskVerdict(`FFW-TASK ${Buffer.from(installers).toString('base64')}\n`).ok, false);
  assert.throws(() => readLogTaskReadPs("x'; evil"), /not a task name/);
});

test('w7091 L3, on Windows: the unelevated read finds the machine\'s ProgramData and says a missing task is not there', { skip: process.platform !== 'win32' }, () => {
  const sys = systemDirectory();
  assert.ok(sys);
  const r = spawnSync(elevatedTools(sys).powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', readLogTaskReadPs('FFW-w7091-no-such-task')], { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: stepEnv(sys) });
  assert.match(r.stdout, /^FFW-DIR [A-Za-z]:\\/m, r.stderr);
  assert.deepEqual(readLogTaskVerdict(r.stdout), { ok: false, why: 'not registered', drift: 'missing' }, r.stdout + r.stderr);
});

test('w7218: the installer\'s task in a folder that is not admin-only is drift of its own, so the heal asks again', () => {
  assert.deepEqual(readLogTaskVerdict(said(installers, PD, `FFW-UNLOCKED ${PD}\\FFFactoryReadLog inherits its parent's rights`)), { ok: false, why: `its folder is not admin-only: ${PD}\\FFFactoryReadLog inherits its parent's rights`, drift: 'folder-not-admin-only' });
  assert.deepEqual(readLogTaskVerdict(said(installers, PD, '')), { ok: false, why: 'its folder is not admin-only: not read', drift: 'folder-not-admin-only' }, 'no lock line counts as off');
  assert.equal(readLogTaskVerdict(said(installers.replace('<UserId>S-1-5-18</UserId>', `<UserId>${SID}</UserId>`), PD, 'FFW-LOCKED')).drift, 'missing');
  // the read script reads the folder with the same check the prep ends with
  assert.match(readLogTaskReadPs(), /function FfwLocked/);
  assert.match(readLogTaskReadPs(), /FfwLocked \(\[IO\.Path\]::Combine\(\$p, 'FFFactoryReadLog'\)\)/);
  assert.throws(() => readLogLockPs(['S-1-5-21-1; calc']), /not a Windows SID/);
  // worker.ts: the drift names it, and `readLogTask ` is what the read log step addresses
  const src = fs.readFileSync(path.join(import.meta.dirname, 'worker.ts'), 'utf8');
  assert.match(src, /drift\.push\(`readLogTask \$\{v\.drift \?\? 'missing'\}`\)/);
  assert.match(src, /\/\^readLogTask \/\.test\(d\) \? readLog/);
});

test('w7218: a prep that finds the folder not admin-only after locking it registers nothing; a failed build says why', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readlogtask-'));
  try {
    const calls: string[] = [];
    const run = async (cmd: string) => (calls.push(cmd), cmd === 'powershell.exe' ? { code: 4, stdout: `FFW-NOTLOCKED ${dir} inherits its parent's rights\n`, stderr: '' } : { code: 0, stdout: '', stderr: '' });
    await assert.rejects(installReadLogTask({ source: 's.cs', sid: SID, dir, run, build: () => undefined }), /is not admin-only after it was locked: .*inherits its parent's rights; nothing registered/);
    assert.deepEqual(calls, ['powershell.exe']);
    const ready = async (cmd: string) => ({ code: 0, stdout: cmd === 'powershell.exe' ? `FFW-READY ${dir}\n` : '', stderr: '' });
    await assert.rejects(installReadLogTask({ source: 's.cs', sid: SID, dir, run: ready, build: () => undefined, buildWhy: ['could not build: A required privilege is not held by the client'] }), /could not be built in .*: could not build: A required privilege is not held by the client$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7218: every step done but the read log helper exits READ_LOG_FAILED_EXIT, with its reason and a marker in the log; a set-up one exits 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlt-exit-'));
  try {
    const log = path.join(dir, 'log');
    const step = { kind: 'read-log-task' as const, action: 'add' as const, sid: SID };
    const failed = async (_s: unknown, note: (l: string) => void) => (note('WARNING: the read log\'s elevated helper (w6599) was not set up: could not build'), { ok: false, why: 'could not build' });
    assert.equal(await runElevatedSteps([step], log, { readLog: failed }), READ_LOG_FAILED_EXIT);
    const text = fs.readFileSync(log, 'utf8');
    assert.match(text, /was not set up: could not build/);
    assert.match(text, new RegExp(`^${READ_LOG_FAILED_LINE}$`, 'm'));
    assert.notEqual(READ_LOG_FAILED_EXIT, 0);
    assert.notEqual(READ_LOG_FAILED_EXIT, 1);
    fs.rmSync(log);
    assert.equal(await runElevatedSteps([step], log, { readLog: async () => ({ ok: true, why: '' }) }), 0);
    assert.doesNotMatch(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', new RegExp(READ_LOG_FAILED_LINE));
    // the installer's callers count it done (warn only), and say it failed
    const src = fs.readFileSync(path.join(import.meta.dirname, 'worker.ts'), 'utf8');
    assert.equal(src.match(/code !== 0 && code !== READ_LOG_FAILED_EXIT\) throw/g)?.length, 2);
    assert.match(src, /FAILED to set up \(warn only/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// w7218, on Windows: the folder check on a real folder (the test's own account counted with Administrators and SYSTEM)
test('w7218, on Windows: a protected folder is admin-only; `icacls <dir> /reset /T` unlocks it, the prep\'s reset of what is in it does not, and a file others may write is caught', { skip: process.platform !== 'win32' }, () => {
  const sys = systemDirectory();
  assert.ok(sys);
  const ps = (script: string) => spawnSync(elevatedTools(sys).powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  const me = ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value').stdout.trim();
  assert.match(me, /^S-1-5-/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7218-lock-'));
  try {
    const q = dir.replace(/'/g, "''");
    const script = `${readLogLockPs([me])}$ErrorActionPreference = 'Stop'
$d = '${q}'
$di = [IO.DirectoryInfo]::new($d)
$a = [Security.AccessControl.DirectorySecurity]::new()
$a.SetAccessRuleProtection($true, $false)
foreach ($s in @('S-1-5-18', 'S-1-5-32-544', '${me}')) { $a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')) }
$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'), 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
$di.SetAccessControl($a)
[void][IO.Directory]::CreateDirectory([IO.Path]::Combine($d, 'bin'))
[IO.File]::WriteAllText([IO.Path]::Combine($d, 'bin', 'x.exe'), 'x')
$icacls = [IO.Path]::Combine([Environment]::SystemDirectory, 'icacls.exe')
'A=' + (FfwLocked $d)
[void](& $icacls $d /reset /T /C /Q)
'B=' + (FfwLocked $d)
$b = [Security.AccessControl.DirectorySecurity]::new()
$b.SetSecurityDescriptorSddlForm($a.GetSecurityDescriptorSddlForm('Access'), 'Access')
$di.SetAccessControl($b)
${READ_LOG_RESET_PS}
'C=' + (FfwLocked $d)
[void](& $icacls ([IO.Path]::Combine($d, 'bin', 'x.exe')) /grant '*S-1-5-32-545:(M)')
'D=' + (FfwLocked $d)
`;
    const r = ps(script);
    const at = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(r.stdout)?.[1]?.trim();
    assert.equal(at('A'), '', r.stdout + r.stderr);
    assert.match(at('B') ?? '', /inherits its parent's rights/, 'the old reset of the folder itself: LothDesktop\'s folder (measured)');
    assert.equal(at('C'), '', `the prep's reset of what is in it keeps the folder locked: ${r.stdout}${r.stderr}`);
    assert.match(at('D') ?? '', /x\.exe lets S-1-5-32-545 do more than read and run/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7218, on Windows: csc.exe builds the read log helper without Add-Type', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7218-csc-'));
  try {
    const logs: string[] = [];
    const exe = csHelper(dir, path.join(import.meta.dirname, '..', '..', 'machine', 'winReadLog.cs'), 'ffreadlog', 'w7218 test', (l) => logs.push(l));
    assert.ok(exe && fs.existsSync(exe), logs.join('\n'));
    assert.match(path.basename(exe), /^ffreadlog-[0-9a-f]{12}\.exe$/);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'bin')), [path.basename(exe)], 'no part or source left');
    assert.equal(fs.readFileSync(exe).subarray(0, 2).toString('latin1'), 'MZ');
    // a bad source says the compiler's words
    fs.writeFileSync(path.join(dir, 'bad.cs'), 'class {');
    assert.equal(csHelper(dir, path.join(dir, 'bad.cs'), 'ffbad', 'w7218 bad', (l) => logs.push(l)), undefined);
    assert.match(logs.join('\n'), /w7218 bad: could not build: .*error CS/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7091 L3: the helper heal reads the task through readLogTaskVerdict, not by its name alone', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'worker.ts'), 'utf8');
  const body = /function readLogTaskThere\(\)[^{]*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
  assert.match(body, /readLogTaskVerdict\(/);
  assert.match(body, /readLogTaskReadPs\(/);
  assert.doesNotMatch(body, /schtasks/);
});

test('w10281: systemDirectory caches its result and leaves process.report.excludeNetwork unchanged', { skip: process.platform !== 'win32' }, () => {
  const report = process.report as NodeJS.ProcessReport & { excludeNetwork?: boolean };
  const before = report.excludeNetwork;
  const first = systemDirectory();
  assert.ok(first, 'expected System32 path on Windows');
  assert.equal(report.excludeNetwork, before, 'excludeNetwork is restored after getReport');
  const origGetReport = report.getReport;
  report.getReport = () => {
    throw new Error('cached systemDirectory must not call getReport again');
  };
  try {
    assert.equal(systemDirectory(), first);
  } finally {
    report.getReport = origGetReport;
  }
});

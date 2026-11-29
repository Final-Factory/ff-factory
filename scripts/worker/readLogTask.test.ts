// w6599: the read log's elevated helper task, as the installer's administrator step makes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { READ_LOG_DIR_SDDL, READ_LOG_RESOLVE_PS, READ_LOG_TASK_SDDL, TRUSTED_INSTALLER, installReadLogTask, machineProgramData, removeReadLogTask, shared, readLogTaskDir, readLogTaskPrepPs, readLogTaskXml } from './readLogTask.ts';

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
  assert.ok(at(/^Check \$di$/m) < at(/icacls\.exe \$d \/reset/), 'checked before they take its rights');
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

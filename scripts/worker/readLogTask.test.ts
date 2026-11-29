// w6599: the read log's elevated helper task, as the installer's administrator step makes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { READ_LOG_DIR_SDDL, installReadLogTask, readLogTaskDir, readLogTaskPrepPs, readLogTaskXml } from './readLogTask.ts';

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
});

test('w6599: the folder is refused when anything in it is a link or owned by a non-administrator, and gets an exact protected ACL', () => {
  const ps = readLogTaskPrepPs("C:\\ProgramData\\FF'x");
  assert.match(ps, /\$d = 'C:\\ProgramData\\FF''x'/, 'a quote in the path is doubled');
  assert.match(ps, /ReparsePoint\) \{ "FFW-REFUSED/);
  assert.match(ps, /\$ok = @\('S-1-5-32-544', 'S-1-5-18'\)/);
  assert.doesNotMatch(ps, /Remove-Item|rmdir|\bdel\b/i, 'it deletes nothing');
  assert.equal(READ_LOG_DIR_SDDL, 'O:BAG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)');
});

test('w6599: a refused folder registers nothing; a ready one builds there, then ends, registers and starts the task', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'readlogtask-'));
  const calls: string[] = [];
  let prepOut = 'FFW-REFUSED C:\\ProgramData\\FFFactoryReadLog is owned by S-1-5-21-9, not Administrators or SYSTEM\n';
  const run = async (cmd: string, args: string[]) => (calls.push(`${cmd} ${cmd === 'powershell.exe' ? 'prep' : args.slice(0, 3).join(' ')}`), { code: cmd === 'powershell.exe' && prepOut.startsWith('FFW-REFUSED') ? 3 : 0, stdout: cmd === 'powershell.exe' ? prepOut : '', stderr: '' });
  let built = 0;
  const build = () => (built++, 'C:\\ProgramData\\FFFactoryReadLog\\bin\\ffreadlog-abc.exe');
  await assert.rejects(installReadLogTask({ source: 's.cs', sid: SID, dir: 'C:\\ProgramData\\FFFactoryReadLog', run, build, tmp }), /owned by S-1-5-21-9.*nothing deleted/);
  assert.deepEqual([calls, built], [['powershell.exe prep'], 0]);
  calls.length = 0;
  prepOut = 'FFW-READY C:\\ProgramData\\FFFactoryReadLog\n';
  const out = await installReadLogTask({ source: 's.cs', sid: SID, dir: 'C:\\ProgramData\\FFFactoryReadLog', run, build, tmp });
  assert.deepEqual(calls, ['powershell.exe prep', 'schtasks.exe /end /tn FFFactoryReadLog', 'schtasks.exe /create /tn FFFactoryReadLog', 'schtasks.exe /run /tn FFFactoryReadLog']);
  assert.equal(built, 1);
  assert.match(out.at(-1)!, /runs C:\\ProgramData\\FFFactoryReadLog\\bin\\ffreadlog-abc.exe as SYSTEM/);
  assert.deepEqual(fs.readdirSync(tmp), [], 'the task XML is removed');
  fs.rmSync(tmp, { recursive: true, force: true });
});

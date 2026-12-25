/** w11505 probe (not to merge): can a write-restricted token keep one Low worker out of another's temp folder? Prints a table. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOWRUN } from '../server/lowRunTest.ts';

const OWN = 'S-1-5-21-1150500001-1150500002-1150500003-1001';
const SIB = 'S-1-5-21-1150500001-1150500002-1150500003-1002';

/** LOWRUN with restricting SIDs (WRITE_RESTRICTED) from the FF_RESTRICT variable; '' leaves the token as it was. */
const RESTRICTED = LOWRUN.replace(
  'Ok(CreateRestrictedToken(tok, 0x1 | 0x4, 1, dis, 0, IntPtr.Zero, 0, IntPtr.Zero, out rtok), "CreateRestrictedToken");',
  `string rl = Environment.GetEnvironmentVariable("FF_RESTRICT") ?? "";
    string[] names = rl.Length == 0 ? new string[0] : rl.Split(',');
    SA[] rs = new SA[names.Length];
    for (int i = 0; i < names.Length; i++) { IntPtr s; Ok(ConvertStringSidToSidW(names[i], out s), "sid " + names[i]); rs[i] = new SA { sid = s, attr = 0 }; }
    Ok(CreateRestrictedToken2(tok, 0x1 | 0x4 | (rs.Length > 0 ? 0x8 : 0), 1, dis, 0, IntPtr.Zero, rs.Length, rs, out rtok), "CreateRestrictedToken");`,
).replace(
  '[DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool ConvertStringSidToSidW',
  `[DllImport("advapi32.dll", SetLastError=true, EntryPoint="CreateRestrictedToken")] static extern bool CreateRestrictedToken2(IntPtr t, int flags, int nd, SA[] dis, int np, IntPtr pr, int nr, SA[] rs, out IntPtr nt);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool ConvertStringSidToSidW`,
);

test('w11505 probe', { skip: process.platform !== 'win32', timeout: 295_000 }, () => {
  assert.ok(RESTRICTED.includes('CreateRestrictedToken2(tok'));
  const rows: string[] = [];
  const sh = (cmd: string, args: string[], env = process.env) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 240_000, env });
    return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  };
  const root = fs.mkdtempSync(path.join(path.parse(process.cwd()).root, 'ffprobe-'));
  const tmp = path.join(root, 'tmp'), own = path.join(tmp, 'ffa-own'), sib = path.join(tmp, 'ffa-sib'), shared = path.join(root, 'shared'), prof = path.join(root, 'prof');
  for (const d of [own, sib, shared, prof, path.join(prof, 'Local'), path.join(prof, 'Roaming')]) fs.mkdirSync(d, { recursive: true });
  const user = sh(`${process.env.SystemRoot}\\System32\\whoami.exe`, ['/user', '/fo', 'csv', '/nh']).out.trim().split('","')[1].replace(/"/g, '');
  const logon = /S-1-5-5-\d+-\d+/.exec(sh(`${process.env.SystemRoot}\\System32\\whoami.exe`, ['/groups', '/fo', 'csv', '/nh']).out)?.[0];
  rows.push(`user ${user} logon ${logon} ${os.release()}`);
  const ic = (...a: string[]) => { const r = sh('icacls', a); if (r.status) rows.push(`icacls ${a.join(' ')} -> ${r.out.trim()}`); };
  ic(root, '/inheritance:r', '/grant:r', `*${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F');
  ic(root, '/setintegritylevel', '(OI)(CI)low', '/T');
  // tmp: anyone signed in in the normal pass, nobody in the restricting pass; an owner is held to read
  ic(tmp, '/inheritance:r', '/grant:r', '*S-1-5-11:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-3-4:(OI)(CI)RX');
  for (const [d, sid] of [[own, OWN], [sib, SIB]]) {
    const r = sh('powershell', ['-NoProfile', '-Command', `$s=New-Object Security.AccessControl.DirectorySecurity; $s.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;AU)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;OW)(A;OICI;FA;;;${sid})','Access'); [IO.Directory]::SetAccessControl('${d}',$s)`]);
    if (r.status) rows.push(`setacl -> ${r.out}`);
  }
  const git = path.join(root, 'git');
  sh('robocopy', ['C:\\Program Files\\Git', git, '/E', '/MT:16', '/NFL', '/NDL', '/NJH', '/NJS', '/NP']);
  const kit = path.join(root, 'kit'); fs.mkdirSync(kit);
  const launcher = path.join(kit, 'run.ps1'); fs.writeFileSync(launcher, RESTRICTED);
  let n = 0;
  const run = (who: string | null, line: string) => {
    const mine = who === SIB ? sib : own;
    const cmd = path.join(kit, `c${++n}.txt`), out = path.join(kit, `o${n}.txt`);
    fs.writeFileSync(cmd, `"${process.env.SystemRoot}\\System32\\cmd.exe" /d /s /c "${line}"`);
    const env = { ...process.env, PATH: `${path.join(git, 'cmd')};${process.env.PATH ?? process.env.Path}`, TEMP: mine, TMP: mine, TMPDIR: mine, USERPROFILE: prof, HOME: prof, LOCALAPPDATA: path.join(prof, 'Local'), APPDATA: path.join(prof, 'Roaming'), DOTNET_CLI_HOME: prof, DOTNET_NOLOGO: '1',
      FF_RESTRICT: who ? [user, 'S-1-1-0', 'S-1-5-12', ...(logon ? [logon] : []), who].join(',') : '' };
    const r = sh('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, cmd, out, mine], env);
    return { status: r.status, out: ((fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '') + r.out).trim() };
  };
  const bad: string[] = [];
  const t = (name: string, want: 'ok' | 'no' | '?', who: string | null, line: string) => {
    const r = run(who, line);
    const got = r.status === 0 ? 'ok' : 'no';
    if (want !== '?' && got !== want) bad.push(name);
    rows.push(`${want === '?' ? '    ' : got === want ? 'pass' : 'FAIL'} want=${want} got=${got} ${name} :: ${r.out.replace(/\s+/g, ' ').slice(-260)}`);
  };
  const js = (name: string, body: string) => { const f = path.join(kit, name); fs.writeFileSync(f, body); return f; };
  const node = process.execPath;
  fs.writeFileSync(path.join(sib, 'victim.txt'), 'v');
  fs.mkdirSync(path.join(tmp, 'other'));
  t('write own', 'ok', OWN, `echo x> ${own}\\a.txt`);
  t('append and delete own', 'ok', OWN, `echo y>> ${own}\\a.txt && del ${own}\\a.txt && if exist ${own}\\a.txt exit 1`);
  t('make a folder in own, write in it, remove it', 'ok', OWN, `mkdir ${own}\\d && echo x> ${own}\\d\\f && rmdir /s /q ${own}\\d`);
  t('write sibling', 'no', OWN, `echo x> ${sib}\\a.txt`);
  t('overwrite a sibling file', 'no', OWN, `echo x> ${sib}\\victim.txt`);
  t('delete a sibling file', 'no', OWN, `del ${sib}\\victim.txt & if exist ${sib}\\victim.txt exit 1`);
  rows.push(`after del: ${fs.existsSync(path.join(sib, 'victim.txt'))}`);
  fs.writeFileSync(path.join(sib, 'victim.txt'), 'v');
  t('read a sibling file', 'ok', OWN, `type ${sib}\\victim.txt`);
  t('new folder beside', 'no', OWN, `mkdir ${tmp}\\p5`);
  t('new file beside', 'no', OWN, `echo x> ${tmp}\\p5.txt`);
  t('write another folder of the temp root', 'no', OWN, `echo x> ${tmp}\\other\\a`);
  t('write the shared folder', 'ok', OWN, `echo x> ${shared}\\a.txt`);
  t('icacls on sibling', 'no', OWN, `icacls ${sib} /grant *${OWN}:(OI)(CI)F`);
  t('icacls on tmp', 'no', OWN, `icacls ${tmp} /grant *${OWN}:(OI)(CI)F`);
  t('junction in own to sibling, write through', 'no', OWN, `mklink /J ${own}\\j ${sib} && echo x> ${own}\\j\\a.txt`);
  t('hard link of a sibling file, write through', 'no', OWN, `mklink /H ${own}\\h.txt ${sib}\\victim.txt && echo x> ${own}\\h.txt`);
  t('rename a sibling file within sibling', 'no', OWN, `move ${sib}\\victim.txt ${sib}\\v2.txt`);
  fs.writeFileSync(path.join(sib, 'victim.txt'), 'v');
  t('steal a sibling file into own', 'no', OWN, `move ${sib}\\victim.txt ${own}\\stolen.txt`);
  fs.writeFileSync(path.join(sib, 'victim.txt'), 'v');
  t('move a file into sibling', 'no', OWN, `echo x> ${own}\\m.txt && move ${own}\\m.txt ${sib}\\m.txt`);
  t('grandchild (node -> cmd) writes sibling', 'no', OWN, `"${node}" ${js('gc.js', `const r=require('child_process').spawnSync('cmd',['/c','echo x> ${path.join(sib, 'g').replace(/\\/g, '\\\\')}'],{encoding:'utf8'});console.log(r.stderr);process.exit(r.status)`)}`);
  t('detached grandchild writes sibling, own', 'ok', OWN, `"${node}" ${js('dt.js', `const c=require('child_process');const s=${JSON.stringify(sib)},o=${JSON.stringify(own)};c.spawn(process.execPath,['-e',"const f=require('fs');try{f.writeFileSync(process.argv[1]+'/det','x')}catch(e){};f.writeFileSync(process.argv[2]+'/det','x')",s,o],{detached:true,stdio:'ignore'}).unref();setTimeout(()=>{const f=require('fs');process.exit(f.existsSync(o+'/det')&&!f.existsSync(s+'/det')?0:1)},4000)`)}`);
  t('node named pipe', 'ok', OWN, `"${node}" ${js('pipe.js', `const n=require('net');const p='\\\\\\\\.\\\\pipe\\\\ffprobe'+process.pid;n.createServer(c=>c.pipe(c)).listen(p,()=>{const c=n.connect(p);c.write('hi');c.on('data',d=>{console.log(String(d));process.exit(0)})});setTimeout(()=>process.exit(3),8000)`)}`);
  t('node tcp loopback', 'ok', OWN, `"${node}" -e "const n=require('net');n.createServer(c=>c.pipe(c)).listen(0,'127.0.0.1',function(){const c=n.connect(this.address().port,'127.0.0.1');c.write('hi');c.on('data',()=>process.exit(0))})"`);
  t('npm version', 'ok', OWN, `npm --version`);
  const bash = path.join(git, 'bin', 'bash.exe');
  const sh1 = js('b.sh', 'set -e\necho hi | cat\nf=$(mktemp)\necho x > $f\necho $f\nchmod 600 $f\nrm $f\ncat <<< hey\n(sleep 1; echo bg) & wait\ndiff <(echo a) <(echo a)\necho done\n').replace(/\\/g, '/');
  t('git bash, token as today', '?', null, `"${bash}" ${sh1}`);
  t('git bash after an as-today bash', 'ok', OWN, `"${bash}" ${sh1}`);
  t('git init commit in own', 'ok', OWN, `git init -q ${own}\\r && cd /d ${own}\\r && echo x> f && git add f && git -c user.name=a -c user.email=a@b.c commit -qm x && git log --oneline`);
  t('git clone own to shared', 'ok', OWN, `git clone -q ${own}\\r ${shared}\\r2 && git -C ${shared}\\r2 status -sb`);
  t('python tempfile', 'ok', OWN, `python -c "import tempfile,os;d=tempfile.mkdtemp();open(os.path.join(d,'a'),'w').write('x');print(d);tempfile.TemporaryDirectory().cleanup();f=tempfile.NamedTemporaryFile();print(f.name)"`);
  t('python multiprocessing', 'ok', OWN, `python -c "import subprocess,multiprocessing as m;q=m.Pipe();l=m.Lock();print(subprocess.run(['whoami'],capture_output=True).stdout)"`);
  t('python mkdtemp in sibling by sibling', 'ok', SIB, `python -c "import os,sys;os.mkdir(r'${sib}\\priv',0o700)"`);
  t('RESIDUAL: write in a 0700 folder of the sibling by its path', '?', OWN, `echo x> ${sib}\\priv\\a`);
  t('RESIDUAL: write in a 0700 file folder own', 'ok', SIB, `echo x> ${sib}\\priv\\b`);
  t('HKCU write', '?', OWN, `reg add HKCU\\Software\\ffprobe /v a /d 1 /f`);
  t('HKCU write, token as today', '?', null, `reg add HKCU\\Software\\ffprobe /v a /d 1 /f`);
  t('powershell child', 'ok', OWN, `powershell -NoProfile -Command "[IO.Path]::GetTempFileName(); $m=New-Object Threading.Mutex($false,'ffprobe'); $m.WaitOne()"`);
  t('dotnet build', 'ok', OWN, `md ${own}\\net && cd /d ${own}\\net && dotnet new console --no-restore && dotnet build -v q --disable-build-servers`);
  t('dotnet build, shared compiler', 'ok', OWN, `cd /d ${own}\\net && dotnet build -v q --no-incremental`);
  t('dotnet build, token as today', '?', null, `mkdir ${own}\\net2 && cd /d ${own}\\net2 && dotnet new console --no-restore && dotnet build -v q`);
  t('rustc', '?', OWN, `cd /d ${own} && echo fn main(){}> m.rs && set RUSTUP_HOME=${process.env.USERPROFILE}\\.rustup&& set CARGO_HOME=${process.env.USERPROFILE}\\.cargo&& rustc m.rs && m.exe`);
  t('a worker of today (no restriction) writes own', 'ok', null, `echo x> ${own}\\t.txt`);
  t('a worker of today writes sibling (the gap)', 'ok', null, `echo x> ${sib}\\t.txt`);
  t('sibling still writes its own', 'ok', SIB, `echo x> ${sib}\\s.txt`);
  t('whoami /all', '?', OWN, `C:\\Windows\\System32\\whoami.exe /groups /fo csv /nh`);
  rows.push(`victim there: ${fs.existsSync(path.join(sib, 'victim.txt'))}; sib holds ${fs.readdirSync(sib)}`);
  rows.push(sh('icacls', [own, path.join(own, 'm.rs'), path.join(sib, 'priv')]).out);
  // the daemon's own reach: write in, then erase, both folders
  let gone = 'erased';
  try { fs.writeFileSync(path.join(own, 'daemon'), 'x'); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { gone = `erase failed: ${String(e)}`; bad.push('daemon erase'); }
  rows.push(`daemon: ${gone}`);
  console.log(`PROBE\n${rows.join('\n')}\nBAD: ${bad.join(' | ') || 'none'}`);
  assert.deepEqual(bad, []);
});

/**
 * w11505, live on Windows: a program started by machine/winOwnTemp.cs from an ordinary user's token (no privilege, no
 * admin) writes its own temp folder and the shared folders, and no other folder of the temp root, whatever route it takes.
 */
import assert from 'node:assert/strict';
import { spawnSync, type spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { LOWRUN } from '../server/lowRunTest.ts';
import { SHARED_TEMP } from '../server/tmpWriteFence.ts';
import { ownTempArgs, ownTempHelper, ownTempHolds, ownTempSpawn, ownTempSpawner } from './ownTempWin.ts';

/** LOWRUN at the caller's own label: a signed-in person's token, which is what the daemon starts workers with. */
const USERRUN = LOWRUN.replace(/Ok\(SetTokenInformation\(rtok[^\n]*\n/, '\n').replace('0x1 | 0x4, 1, dis', '0x1, 1, dis');

test('a fenced worker writes only its own temp folder', { skip: process.platform !== 'win32', timeout: 170_000 }, async () => {
  assert.doesNotMatch(USERRUN, /SetTokenInformation\(rtok/);
  const rows: string[] = [];
  const bad: string[] = [];
  const sh = (cmd: string, args: string[], env = process.env) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 120_000, env });
    return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  };
  const root = fs.mkdtempSync(path.join(path.parse(process.cwd()).root, 'ffown-'));
  const tmp = path.join(root, 'tmp'), own = path.join(tmp, 'ffa-own'), sib = path.join(tmp, 'ffa-sib'), shared = path.join(root, 'shared'), prof = path.join(root, 'prof'), kit = path.join(root, 'kit');
  for (const d of [own, sib, shared, kit, path.join(prof, 'Local'), path.join(prof, 'Roaming')]) fs.mkdirSync(d, { recursive: true });
  // as an install folder on a data drive: Authenticated Users modify, the Low label
  sh('icacls', [root, '/inheritance:r', '/grant:r', '*S-1-5-11:(OI)(CI)M', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX']);
  sh('icacls', [root, '/setintegritylevel', '(OI)(CI)low', '/T']);
  const exe = await ownTempHelper(path.join(root, 'app'), (l) => rows.push(l));
  assert.ok(exe, rows.join('\n'));
  const git = path.join(root, 'git');
  sh('robocopy', ['C:\\Program Files\\Git', git, '/E', '/MT:16', '/NFL', '/NDL', '/NJH', '/NJS', '/NP']);
  const OWN = own, SIB = sib, MATE = path.join(tmp, 'ffa-mate'); // MATE: a later worker of OWN's sandbox
  const boxA = path.join(root, 'sandboxes', 'a b'), boxB = path.join(root, 'sandboxes', 'b');
  for (const d of [MATE, boxA, boxB]) fs.mkdirSync(d, { recursive: true });
  const fenceOf = (o: string, low = true) => ({ exe: exe!, tempRoot: tmp, own: o, sandbox: o === SIB ? boxB : boxA, low });
  // Two capability entries, as Windows puts one on an install folder: one passes through, one writes.
  const PASS = 'S-1-15-3-1024-1-2-3-4-5-6-7-8', WRITES = 'S-1-15-3-1024-8-7-6-5-4-3-2-1';
  sh('icacls', [tmp, '/grant', `*${PASS}:(S,X)`, `*${WRITES}:(M)`]);
  const seeded = sh('icacls', [tmp]).out;
  assert.ok(seeded.includes(PASS) && seeded.includes(WRITES), seeded);
  // More of them than are kept, on a shared folder, whose list a worker may write.
  const crowd = path.join(tmp, 'unity');
  fs.mkdirSync(crowd, { recursive: true });
  sh('icacls', [crowd, '/grant', ...Array.from({ length: 40 }, (_, i) => `*S-1-15-3-1024-9-9-9-9-9-9-9-${i + 1}:(S,X)`)]);
  assert.equal(sh('icacls', [crowd]).out.split('S-1-15-3-').length - 1, 40);
  // A folder of the check's name without its random part, which a worker can make, stops no start.
  fs.mkdirSync(path.join(own, '.ffa-own-check'), { recursive: true });
  for (const o of [OWN, SIB, MATE]) assert.ok(ownTempHolds(fenceOf(o), (l) => rows.push(l)), rows.join('\n'));
  const guarded = sh('icacls', [tmp]).out;
  assert.equal(guarded.split(`${PASS}:(S,X)`).length, 2, `the entry that passes through stays, once after three starts: ${guarded}`);
  assert.ok(!guarded.includes(WRITES), `the entry that writes goes: ${guarded}`);
  assert.equal(sh('icacls', [crowd]).out.split('S-1-15-3-').length - 1, 16, 'a crowd of entries is cut to 16');
  assert.ok(ownTempHolds(fenceOf(OWN, false), (l) => rows.push(l)), `with the Low fence off: ${rows.join('\n')}`);
  // A folder made after the launcher guarded the temp root, that nobody granted (another worker's own folder would be granted: its SID comes from its path).
  const noBox = path.join(tmp, 'nobox');
  fs.mkdirSync(noBox);
  assert.equal(ownTempHolds({ ...fenceOf(OWN), sandbox: noBox }, () => undefined), false, 'a sandbox it cannot write is told before the start');
  const launcher = path.join(kit, 'run.ps1');
  fs.writeFileSync(launcher, USERRUN);
  const lowLauncher = path.join(kit, 'low.ps1');
  fs.writeFileSync(lowLauncher, LOWRUN);
  let n = 0;
  const run = (who: string | null, line: string) => {
    const mine = who ?? own;
    const cmd = path.join(kit, `c${++n}.txt`), out = path.join(kit, `o${n}.txt`);
    const fence = who ? `"${exe}" ${ownTempArgs(fenceOf(who)).map((a) => (/ /.test(a) ? `"${a}"` : a)).join(' ')} ` : '';
    fs.writeFileSync(cmd, `${fence}"${process.env.SystemRoot}\\System32\\cmd.exe" /d /s /c "${line}"`);
    const env = { ...process.env, PATH: `${path.join(git, 'cmd')};${process.env.PATH ?? process.env.Path}`, TEMP: mine, TMP: mine, TMPDIR: mine, USERPROFILE: prof, HOME: prof, LOCALAPPDATA: path.join(prof, 'Local'), APPDATA: path.join(prof, 'Roaming'), DOTNET_CLI_HOME: prof, DOTNET_NOLOGO: '1' };
    const r = sh('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', who ? launcher : lowLauncher, cmd, out, mine], env);
    return { status: r.status, out: ((fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '') + r.out).trim() };
  };
  const t = (name: string, want: 'ok' | 'no', who: string | null, line: string) => {
    const r = run(who, line);
    const got = r.status === 0 ? 'ok' : 'no';
    // a launcher that started nothing must not pass for a refused write
    if (/own-temp:|failed: \d+/.test(r.out) || got !== want) bad.push(name);
    rows.push(`${got === want ? 'pass' : 'FAIL'} want=${want} got=${got} ${name} :: ${r.out.replace(/\s+/g, ' ').slice(-260)}`);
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
  fs.writeFileSync(path.join(sib, 'victim.txt'), 'v');
  t('read a sibling file', 'ok', OWN, `type ${sib}\\victim.txt`);
  t('new folder beside', 'no', OWN, `mkdir ${tmp}\\p5`);
  t('new file beside', 'no', OWN, `echo x> ${tmp}\\p5.txt`);
  t('write another folder of the temp root', 'no', OWN, `echo x> ${tmp}\\other\\a`);
  t('write the shared folder', 'ok', OWN, `echo x> ${shared}\\a.txt`);
  t('icacls on sibling', 'no', OWN, `icacls ${sib} /grant *S-1-1-0:(OI)(CI)F`);
  t('icacls on the own folder itself', 'no', OWN, `icacls ${own} /grant *S-1-3-4:(RX)`);
  t('icacls on a shared temp folder itself', 'no', OWN, `icacls ${crowd} /grant *S-1-3-4:(RX)`);
  t('icacls on a folder it made in own', 'ok', OWN, `mkdir ${own}\\acl && icacls ${own}\\acl /grant *S-1-1-0:(RX) && rmdir ${own}\\acl`);
  t('icacls on tmp', 'no', OWN, `icacls ${tmp} /grant *S-1-1-0:(OI)(CI)F`);
  t('junction in own to sibling, write through', 'no', OWN, `mklink /J ${own}\\j ${sib} && echo x> ${own}\\j\\a.txt`);
  t('hard link of a sibling file, write through', 'no', OWN, `mklink /H ${own}\\h.txt ${sib}\\victim.txt && echo x> ${own}\\h.txt`);
  t('rename a sibling file within sibling', 'no', OWN, `move ${sib}\\victim.txt ${sib}\\v2.txt`);
  fs.writeFileSync(path.join(sib, 'victim.txt'), 'v');
  t('move a file into sibling', 'no', OWN, `echo x> ${own}\\m.txt && move ${own}\\m.txt ${sib}\\m.txt`);
  t('grandchild (node -> cmd) writes sibling', 'no', OWN, `"${node}" ${js('gc.js', `const r=require('child_process').spawnSync('cmd',['/c','echo x> ${path.join(sib, 'g').replace(/\\/g, '\\\\')}'],{encoding:'utf8'});console.log(r.stderr);process.exit(r.status)`)}`);
  t('detached grandchild writes sibling, own', 'ok', OWN, `"${node}" ${js('dt.js', `const c=require('child_process');const s=${JSON.stringify(sib)},o=${JSON.stringify(own)};c.spawn(process.execPath,['-e',"const f=require('fs');try{f.writeFileSync(process.argv[1]+'/det','x')}catch(e){};f.writeFileSync(process.argv[2]+'/det','x')",s,o],{detached:true,stdio:'ignore'}).unref();setTimeout(()=>{const f=require('fs');process.exit(f.existsSync(o+'/det')&&!f.existsSync(s+'/det')?0:1)},4000)`)}`);
  t('node named pipe', 'ok', OWN, `"${node}" ${js('pipe.js', `const n=require('net');const p='\\\\\\\\.\\\\pipe\\\\ffprobe'+process.pid;n.createServer(c=>c.pipe(c)).listen({path:p},()=>{const c=n.connect(p);c.write('hi');c.on('data',d=>{console.log(String(d));process.exit(0)})});setTimeout(()=>process.exit(3),8000)`)}`);
  t('node tcp loopback', 'ok', OWN, `"${node}" -e "const n=require('net');n.createServer(c=>c.pipe(c)).listen(0,'127.0.0.1',function(){const c=n.connect(this.address().port,'127.0.0.1');c.write('hi');c.on('data',()=>process.exit(0))})"`);
  t('npm version', 'ok', OWN, `npm --version`);
  const bash = path.join(git, 'bin', 'bash.exe');
  const sh1 = js('b.sh', 'set -e\necho hi | cat\nf=$(mktemp)\necho x > $f\necho $f\nchmod 600 $f\nrm $f\ncat <<< hey\n(sleep 1; echo bg) & wait\ndiff <(echo a) <(echo a)\necho done\n').replace(/\\/g, '/');
  t('git bash', 'ok', OWN, `"${bash}" ${sh1}`);
  t('git init commit in own', 'ok', OWN, `git init -q ${own}\\r && cd /d ${own}\\r && echo x> f && git add f && git -c user.name=a -c user.email=a@b.c commit -qm x && git log --oneline`);
  t('git clone own to shared', 'ok', OWN, `git clone -q ${own}\\r ${shared}\\r2 && git -C ${shared}\\r2 status -sb`);
  t('python tempfile', 'ok', OWN, `python -c "import tempfile,os;d=tempfile.mkdtemp();open(os.path.join(d,'a'),'w').write('x');print(d);tempfile.TemporaryDirectory().cleanup();f=tempfile.NamedTemporaryFile();print(f.name)"`);
  t('python multiprocessing', 'ok', OWN, `python -c "import subprocess,multiprocessing as m;q=m.Pipe();l=m.Lock();print(subprocess.run(['whoami'],capture_output=True).stdout)"`);
  t('powershell child', 'ok', OWN, `powershell -NoProfile -Command "[IO.Path]::GetTempFileName(); $m=New-Object Threading.Mutex($false,'ffprobe'); $m.WaitOne()"`);
  t('dotnet build', 'ok', OWN, `md ${own}\\net && cd /d ${own}\\net && dotnet new console --no-restore && dotnet build -v q -nodeReuse:false -p:UseSharedCompilation=false`);
  t('a worker of today (no restriction) writes own', 'ok', null, `echo x> ${own}\\t.txt`);
  t('a worker of today writes sibling (the gap)', 'ok', null, `echo x> ${sib}\\t.txt`);
  t('sibling still writes its own', 'ok', SIB, `echo x> ${sib}\\s.txt`);
  t('the shared editor temp folder', 'ok', OWN, `echo x> ${tmp}\\unity\\a.txt`);
  // A file keeps its access list when it is moved: out of the temp folder and into the sandbox, the next worker there edits it.
  t('move a file and a folder into the sandbox', 'ok', OWN, `echo x> ${own}\\mv.txt && mkdir ${own}\\mvd && move ${own}\\mv.txt ${shared}\\mv.txt && move ${own}\\mvd ${shared}\\mvd && echo x> ${own}\\mv2.txt && move ${own}\\mv2.txt ${shared}\\mv2.txt`);
  t("the sandbox's next worker appends to the moved file", 'ok', MATE, `echo y>> ${shared}\\mv.txt`);
  t("the sandbox's next worker writes in the moved folder", 'ok', MATE, `echo y> ${shared}\\mvd\\f`);
  t("the sandbox's next worker makes a file in the first one's temp folder", 'no', MATE, `echo y> ${own}\\mate.txt`);
  // A worker of another sandbox holds no SID the file grants: it reads, deletes and replaces it (the delete granted to all), but cannot change it in place.
  t("another sandbox's worker reads the moved file", 'ok', SIB, `type ${shared}\\mv.txt`);
  t("another sandbox's worker changes the moved file", 'no', SIB, `echo z>> ${shared}\\mv.txt`);
  t("another sandbox's worker moves its own file over the moved file", 'ok', SIB, `echo z> ${sib}\\new.txt && move /y ${sib}\\new.txt ${shared}\\mv.txt`);
  t("another sandbox's worker deletes a moved file and puts its own there", 'ok', SIB, `echo z> ${sib}\\new2.txt && del ${shared}\\mv2.txt && if exist ${shared}\\mv2.txt (exit 1) else move ${sib}\\new2.txt ${shared}\\mv2.txt`);
  t("another sandbox's worker removes the moved folder", 'ok', SIB, `rmdir /s /q ${shared}\\mvd && if exist ${shared}\\mvd exit 1`);
  t('exit code passes', 'ok', OWN, `"${process.env.SystemRoot}\\System32\\cmd.exe" /c exit 0`);
  let gone = 'erased';
  try { fs.writeFileSync(path.join(own, 'daemon'), 'x'); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { gone = `erase failed: ${String(e)}`; bad.push('daemon erase'); }
  rows.push(`daemon: ${gone}`);
  console.log(`${rows.join('\n')}\nBAD: ${bad.join(' | ') || 'none'}`);
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the runner is thrown away */ }
  assert.deepEqual(bad, []);
});

test('the launcher line: the temp root, the own folder, the shared names, Low, then the program', () => {
  const f = { exe: 'D:\\d\\bin\\ffowntemp-1.exe', tempRoot: 'D:\\ffw\\tmp', own: 'D:\\ffw\\tmp\\ffa-1' };
  assert.deepEqual(ownTempArgs(f), [f.tempRoot, f.own, SHARED_TEMP.join(','), '-', 'keep', '--'], 'no Low fence on this computer: none added');
  assert.deepEqual(ownTempArgs({ ...f, sandbox: 'D:\\ffw\\sandboxes\\s1', low: true }), [f.tempRoot, f.own, SHARED_TEMP.join(','), 'D:\\ffw\\sandboxes\\s1', 'low', '--']);
  const ran: string[][] = [];
  const run = ((c: string, a: string[]) => (ran.push([c, ...a]), {})) as unknown as typeof spawn;
  ownTempSpawn(f, { run, check: () => ({ status: 7, out: '' }) })('claude.exe', ['--resume', 'x'], {});
  assert.deepEqual(ran, [[f.exe, ...ownTempArgs(f), 'claude.exe', '--resume', 'x']]);
});

test('a launcher that does not hold costs a log line, never the worker', () => {
  const f = { exe: 'D:\\d\\bin\\ffowntemp-1.exe', tempRoot: 'D:\\ffw\\tmp', own: 'D:\\ffw\\tmp\\ffa-1' };
  const ran: string[][] = [];
  const logs: string[] = [];
  const run = ((c: string, a: string[]) => (ran.push([c, ...a]), {})) as unknown as typeof spawn;
  const go = ownTempSpawner(f, { run, log: (l) => void logs.push(l), check: () => ({ status: 250, out: 'own-temp: CreateRestrictedToken failed: 5' }) });
  go({ command: 'agy.exe', args: ['acp'], cwd: 'D:\\', env: {}, signal: new AbortController().signal });
  assert.deepEqual(ran, [['agy.exe', 'acp']], 'started as before');
  assert.match(logs.join('\n'), /launcher answered 250 \(own-temp: CreateRestrictedToken failed: 5\); this worker starts without the fence/);
});

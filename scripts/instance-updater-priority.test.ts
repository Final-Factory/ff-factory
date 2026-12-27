// w10847: the Windows cell updater raises itself to Normal CPU, I/O 2 and memory 5 before its first git or npm. The
// "windows" tests here run it for real from a process lowered to what a priority-7 task starts at, and read the values of
// the updater and of what git and npm start with calls of their own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpDir } from '../server/testTmp.ts';
import { PORTAL_PRIORITY_PS } from './instance/new.ts';
import { NORMAL, type RaiseDeps, priorityTypePs, raiseOwnPriority, raiseTaskPs, setPriorityArgs } from './instance/priority.ts';

const app = path.resolve(import.meta.dirname, '..');
const isWin = process.platform === 'win32';
const windows = { skip: isWin ? false : 'Windows only' };
const LOW = 'class 0x4000, I/O 1, memory 2';
const RAISED = 'class 0x20, I/O 2, memory 5';
const { PRIORITY_BELOW_NORMAL, PRIORITY_NORMAL } = os.constants.priority;

/** A raise on a pretend Windows: what it did, in order, and what it logged. */
function pretend(over: Partial<RaiseDeps> = {}) {
  const did: string[] = [];
  const log: string[] = [];
  raiseOwnPriority((l) => log.push(l), {
    platform: 'win32',
    pid: 42,
    getPriority: () => PRIORITY_BELOW_NORMAL,
    setPriority: (n) => void did.push(`set ${n}`),
    powershell: (args) => {
      did.push('powershell');
      assert.deepEqual(args, setPriorityArgs(42, NORMAL));
      return { status: 0, stdout: `pid 42 from class 0x20, I/O 1, memory 2 to ${RAISED}\r\n`, stderr: '' };
    },
    ...over,
  });
  return { did, log };
}

test('the raise sets the class from Node first, then all three natively, and logs one line with before and after', () => {
  const r = pretend();
  assert.deepEqual(r.did, [`set ${PRIORITY_NORMAL}`, 'powershell']);
  assert.deepEqual(r.log, [`updater priority (w10847): pid 42 from ${LOW} to ${RAISED}`]);
});

test('a failed raise is one line in the log and never throws', () => {
  const failed = /^updater priority \(w10847\): the raise failed \(.*\); the pass goes on$/;
  const cases: [Partial<RaiseDeps>, RegExp][] = [
    [{ powershell: () => ({ status: null, stdout: '', stderr: '', error: new Error('spawnSync powershell.exe ETIMEDOUT') }) }, /ETIMEDOUT; class 0x4000 before/],
    [{ powershell: () => ({ status: 1, stdout: '', stderr: 'Add-Type : no compiler\r\nat line 2' }) }, /exit 1: Add-Type : no compiler; class 0x4000/],
    [{ powershell: () => ({ status: 0, stdout: '', stderr: '' }) }, /no output/],
    [{ powershell: () => ({ status: 0, stdout: 'could not open pid 42: error 5\r\n', stderr: '' }) }, /could not open pid 42: error 5/],
    [{ powershell: () => ({ status: 0, stdout: 'pid 42 from class 0x20, I/O 1, memory 2 to class 0x20, I/O 1, memory 5; I/O: 0xC0000022', stderr: '' }) }, /I\/O: 0xC0000022/],
    [{ powershell: () => { throw new Error('boom'); } }, /boom/],
  ];
  for (const [over, why] of cases) {
    const { log } = pretend(over);
    assert.equal(log.length, 1, log.join('\n'));
    assert.match(log[0], failed);
    assert.match(log[0], why);
  }
  // Node refused the class, the native calls set all three: raised.
  const r = pretend({ setPriority: () => { throw new Error('EACCES'); } });
  assert.deepEqual(r.log, [`updater priority (w10847): pid 42 from ${LOW} to ${RAISED}`]);
});

test('nothing is raised or logged off Windows', () => {
  assert.deepEqual(pretend({ platform: 'linux' }), { did: [], log: [] });
});

test('the updater is set to Normal, a portal to AboveNormal as before, and neither to HighQoS', () => {
  assert.match(priorityTypePs(NORMAL), /SetPriorityClass\(h, 0x20\)[^]*int io = 2;[^]*int m = 5;/);
  assert.match(PORTAL_PRIORITY_PS, /SetPriorityClass\(h, 0x8000\)[^]*int io = 2;[^]*int m = 5;/);
  // SetProcessInformation class 0 is ProcessMemoryPriority; 4, ProcessPowerThrottling, is HighQoS (w10511's trial).
  for (const s of [priorityTypePs(NORMAL), PORTAL_PRIORITY_PS]) assert.deepEqual(s.match(/SetProcessInformation\(h, \d+/g), ['SetProcessInformation(h, 0']);
});

const registerScript = path.join(app, 'scripts', 'instance', 'register-updater.ps1');

test('register-updater.ps1 registers the task with -Priority 4', () => {
  assert.match(fs.readFileSync(registerScript, 'utf8'), /\$settings = New-ScheduledTaskSettingsSet [^\n]*`\r?\n[^\n]* -Priority 4\r?\n/);
});

const encoded = (script: string) => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];

test('windows: the settings register-updater.ps1 hands to Register-ScheduledTask read priority 4', windows, () => {
  // Aliases win over the module's own commands, so nothing is registered on this computer.
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const r = spawnSync(
    'powershell.exe',
    encoded(
      [
        "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
        'function FakeRegister { [CmdletBinding()] param($TaskName, $Action, $Trigger, $Settings, $Principal, $Description, [switch]$Force) [Console]::Out.WriteLine("priority=" + $Settings.Priority) }',
        'function FakeGet { }',
        'Set-Alias Register-ScheduledTask FakeRegister; Set-Alias Get-ScheduledTask FakeGet',
        `$text = [IO.File]::ReadAllText(${q(registerScript)}).Replace('$PSScriptRoot', ${q(q(path.dirname(registerScript)))})`,
        `& ([scriptblock]::Create($text)) -List ${q(registerScript)} -Node ${q(process.execPath)} -TaskName 'ff-w10847-never-registered'`,
      ].join('\n'),
    ),
    { encoding: 'utf8', windowsHide: true, timeout: 120_000 },
  );
  assert.equal(r.stdout.trim(), 'priority=4', r.stderr);
});

/** Prints a process's own values, read with calls of the test's own: this PowerShell's, or `pid`'s. */
const readArgs = (pid?: number) =>
  encoded(
    [
      "$ProgressPreference='SilentlyContinue'",
      `$k=Add-Type -PassThru -Name K -Namespace T -MemberDefinition '[DllImport("kernel32")]public static extern uint GetPriorityClass(IntPtr h);[DllImport("kernel32")]public static extern bool GetProcessInformation(IntPtr h,int c,out int v,int l);[DllImport("ntdll")]public static extern int NtQueryInformationProcess(IntPtr h,int c,out int v,int l,IntPtr r);'`,
      `$h=(Get-Process -Id ${pid ?? '$PID'}).Handle;$i=0;$m=0`,
      '[void]$k::NtQueryInformationProcess($h,33,[ref]$i,4,[IntPtr]::Zero);[void]$k::GetProcessInformation($h,0,[ref]$m,4)',
      `[Console]::Out.WriteLine(('class 0x{0:X}, I/O {1}, memory {2}' -f $k::GetPriorityClass($h),$i,$m))`,
    ].join('\n'),
  );

test('windows: the raise reaches the updater process itself, and the git and npm it starts afterwards inherit it', windows, () => {
  const dir = tmpDir('w10847-');
  const reader = `powershell.exe ${readArgs().join(' ')}`;
  assert.ok(reader.length < 8000, `cmd.exe takes 8191 characters: ${reader.length}`);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { prio: reader } }));
  const file = path.join(dir, 'updater.mjs');
  fs.writeFileSync(
    file,
    `import { spawnSync } from 'node:child_process';
import { raiseOwnPriority, setPriorityArgs } from ${JSON.stringify(pathToFileURL(path.join(app, 'scripts', 'instance', 'priority.ts')).href)};
const run = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, cwd: ${JSON.stringify(dir)} }); return /class 0x.*/.exec(r.stdout)?.[0].trim() ?? JSON.stringify(r); };
const all = () => ({
  self: run('powershell.exe', ${JSON.stringify(readArgs())}.with(-1, Buffer.from(Buffer.from(${JSON.stringify(readArgs(987654321).at(-1))}, 'base64').toString('utf16le').replace('987654321', String(process.pid)), 'utf16le').toString('base64'))),
  git: run('git', ['-c', ${JSON.stringify(`alias.prio=!${reader}`)}, 'prio']),
  npm: run('cmd.exe', ['/d', '/s', '/c', 'npm run --silent prio']),
});
const log = [];
spawnSync('powershell.exe', setPriorityArgs(process.pid, { cls: 0x4000, io: 1, memory: 2 }), { windowsHide: true });
const before = all();
raiseOwnPriority((l) => log.push(l));
console.log(JSON.stringify({ pid: process.pid, before, after: all(), log }));
`,
  );
  const r = spawnSync(process.execPath, [file], { encoding: 'utf8', windowsHide: true, timeout: 300_000 });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.deepEqual(got.before, { self: LOW, git: LOW, npm: LOW }, r.stdout);
  assert.deepEqual(got.after, { self: RAISED, git: RAISED, npm: RAISED }, r.stdout);
  assert.deepEqual(got.log, [`updater priority (w10847): pid ${got.pid} from ${LOW} to ${RAISED}`]);
});

/** Runs a node script without blocking this process, which answers as the lead meanwhile. */
function node(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, { env, windowsHide: true, timeout: 300_000 });
    let out = '';
    p.stdout.on('data', (b) => (out += b));
    p.stderr.on('data', (b) => (out += b));
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, out }));
  });
}

test('a pass of the real script raises itself before its first git, and so does the re-run from the moved checkout', async () => {
  const dir = tmpDir('w10847-pass-');
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  // The updater's own checkout: this code, one commit behind its origin, which the lead runs.
  const origin = path.join(dir, 'origin');
  const self = path.join(dir, 'self');
  fs.mkdirSync(path.join(origin, 'scripts', 'instance'), { recursive: true });
  for (const f of ['update-all.ts', 'priority.ts', 'staged.ts', 'startTree.ts']) fs.copyFileSync(path.join(app, 'scripts', 'instance', f), path.join(origin, 'scripts', 'instance', f));
  for (const f of ['server/githubStep.ts', 'shared/gitCredential.ts']) {
    fs.mkdirSync(path.dirname(path.join(origin, f)), { recursive: true });
    fs.copyFileSync(path.join(app, f), path.join(origin, f));
  }
  fs.writeFileSync(path.join(origin, 'package.json'), '{"type":"module"}');
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'one');
  git(dir, 'clone', '-q', origin, self);
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'two');
  const lead = git(origin, 'rev-parse', 'HEAD');

  const server = http.createServer((_q, s) => s.end(JSON.stringify({ sha: lead })));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const list = path.join(dir, 'instances.json');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    fs.writeFileSync(list, JSON.stringify({ version: 1, leader: { url }, self, instances: [{ name: 'demo', dir: path.join(dir, 'demo'), portalTask: 'ff-w10847-none', enabled: false }] }));
    const script = path.join(self, 'scripts', 'instance', 'update-all.ts');
    // Started, on Windows, from a process at what a priority-7 task starts at.
    const start = path.join(dir, 'start.mjs');
    fs.writeFileSync(
      start,
      `import { spawnSync } from 'node:child_process';
import { setPriorityArgs } from ${JSON.stringify(pathToFileURL(path.join(app, 'scripts', 'instance', 'priority.ts')).href)};
if (process.platform === 'win32') spawnSync('powershell.exe', setPriorityArgs(process.pid, { cls: 0x4000, io: 1, memory: 2 }), { windowsHide: true });
process.exitCode = spawnSync(process.execPath, process.argv.slice(2), { stdio: 'inherit' }).status ?? 1;
`,
    );
    const r = await node([start, script, '--list', list, '--immediate']);
    const logFile = path.join(dir, 'update-all.log');
    const lines = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).map((l) => l.replace(/^\S+ /, '').replace(/pid \d+/, 'pid N'));
    assert.equal(r.code, 0, r.out);
    assert.equal(git(self, 'rev-parse', 'HEAD'), lead, r.out);
    const moved = lines.findIndex((l) => l.startsWith('updater: its own checkout moved '));
    assert.ok(moved >= 0, lines.join('\n'));
    const raises = lines.map((l, k) => [k, l] as const).filter(([, l]) => l.startsWith('updater priority'));
    if (!isWin) return assert.deepEqual(raises, []);
    assert.deepEqual(raises, [
      [0, `updater priority (w10847): pid N from ${LOW} to ${RAISED}`],
      // The re-run inherited it from the pass that started it, and raises itself all the same.
      [moved + 1, `updater priority (w10847): pid N from ${RAISED} to ${RAISED}`],
    ]);

    // No PowerShell on its PATH: the raise fails, is logged, and the pass still ends well.
    fs.rmSync(logFile);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'));
    const f = await node([script, '--list', list, '--immediate', '--no-self'], { ...env, Path: dir });
    assert.equal(f.code, 0, f.out);
    assert.match(fs.readFileSync(logFile, 'utf8'), /updater priority \(w10847\): the raise failed \(.*ENOENT.*\); the pass goes on/);
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'update-all.json'), 'utf8')).lastPass, f.out);
  } finally {
    server.close();
  }
});

test("windows: a cell's task below Normal goes to priority 4 with nothing else changed; one at Normal or above is left alone", windows, () => {
  const run = (script: string) => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout.trim();
  };
  const name = `ff-w11104-test-${process.pid}`;
  const xml = () => run(`Export-ScheduledTask -TaskName '${name}'`);
  const priority = /<Priority>(\d+)<\/Priority>/;
  // The settings and the principal of new.ts's taskScript, Disabled as the updater has it, with nothing that ever starts it.
  const register = (n: number) =>
    run(
      [
        "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
        `$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -Priority ${n} -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew`,
        "$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0' -WorkingDirectory 'C:\\'",
        '$p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited',
        '$t = New-ScheduledTaskTrigger -Once -At (Get-Date).AddYears(5)',
        `Register-ScheduledTask -TaskName '${name}' -Action $a -Trigger $t -Settings $s -Principal $p -Description 'w11104 test' -Force | Out-Null`,
        `Disable-ScheduledTask -TaskName '${name}' | Out-Null`,
      ].join('; '),
    );
  try {
    register(7);
    const before = xml();
    assert.equal(run(raiseTaskPs(name)), 'priority 7 to 4');
    const after = xml();
    assert.equal(priority.exec(after)?.[1], '4', after);
    const rest = (s: string) => s.replace(/\s*<Priority>\d+<\/Priority>/, '');
    assert.equal(rest(after), rest(before));
    assert.match(after, /<Enabled>false<\/Enabled>/);
    assert.equal(run(raiseTaskPs(name)), '', 'a second raise has nothing to do');
    for (const n of [6, 2]) {
      register(n);
      assert.equal(run(raiseTaskPs(name)), '');
      assert.equal(priority.exec(xml())?.[1], String(n));
    }
  } finally {
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Unregister-ScheduledTask -TaskName '${name}' -Confirm:$false`], { windowsHide: true });
  }
});

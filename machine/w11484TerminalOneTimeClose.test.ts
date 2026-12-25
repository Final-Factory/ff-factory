import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { WINDOW_GRANTS, closeGrantedWindows, windowGrantScript, type WindowGrant } from './terminalOneTimeClose.ts';

test('w11484: only the 206 windows lothsahn said may go are granted, on their own computer, and the script ends no process', async () => {
  assert.deepEqual(WINDOW_GRANTS.map((g) => [g.machine, g.pid, g.name, g.startedAt, g.cls, new Set(g.handles).size, g.handles.length]), [['lothlaptop', 21528, 'WindowsTerminal', '2026-12-25T13:42:51Z', 'CASCADIA_HOSTING_WINDOW_CLASS', 206, 206]]);
  const script = windowGrantScript(WINDOW_GRANTS[0]!);
  assert.doesNotMatch(script, /Kill|Stop-Process|taskkill|TerminateProcess/i);
  // Windows takes a command line of 32,767 characters.
  assert.ok(Buffer.from(script, 'utf16le').toString('base64').length < 30_000);
  const ran: string[] = [];
  const log: string[] = [];
  const run = async (s: string) => (ran.push(s), 'before 206, closed 206\r\n');
  await closeGrantedWindows({ machine: 'beast', log: (l) => log.push(l), run });
  assert.equal(ran.length + log.length, 0);
  await closeGrantedWindows({ machine: 'lothlaptop', log: (l) => log.push(l), run });
  assert.equal(ran.length, 1);
  assert.match(log[0]!, /asking its 206 listed windows to close, and no other$/);
  assert.match(log[1]!, /before 206, closed 206$/);
});

test('w11484: a close that fails is logged, never thrown', async () => {
  const log: string[] = [];
  await closeGrantedWindows({ machine: 'lothlaptop', log: (l) => log.push(l), run: async () => { throw new Error('no powershell'); } });
  assert.match(log[1]!, /failed \(no powershell\)/);
});

// Five see-through windows of one process: A and B listed, C listed but retitled since, D not listed, E listed but refusing to close.
const FORMS = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Name N -Namespace T -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);'
$forms = 'A','B','C','D','E' | ForEach-Object { $f = New-Object System.Windows.Forms.Form; $f.Text = 'Terminal'; $f.Opacity = 0; $f.ShowInTaskbar = $false; $f.Tag = $_; $f.Show(); $f }
$forms[2].Text = 'my work'
$forms[4].Add_FormClosing({ param($s, $e) $e.Cancel = $true })
$c = New-Object System.Text.StringBuilder 256
$null = [T.N]::GetClassName($forms[0].Handle, $c, 256)
$at = (Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
[Console]::Out.WriteLine((@{ cls = $c.ToString(); at = $at; h = @($forms | ForEach-Object { [long]$_.Handle }) } | ConvertTo-Json -Compress))
$end = (Get-Date).AddSeconds(100)
$was = ''
while ((Get-Date) -lt $end) {
  [System.Windows.Forms.Application]::DoEvents()
  $now = -join @($forms | Where-Object { -not $_.IsDisposed } | ForEach-Object { $_.Tag })
  if ($now -ne $was) { [Console]::Out.WriteLine("open $now"); $was = $now }
  Start-Sleep -Milliseconds 20
}
`;

test('w11484: real windows: the listed ones close; an unlisted one, a retitled one and the process stay', { skip: process.platform === 'win32' ? false : 'Windows only' }, async () => {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(FORMS, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    const until = async (re: RegExp) => {
      for (let i = 0; i < 600 && !re.test(out); i++) await new Promise((r) => setTimeout(r, 100));
      assert.match(out, re);
    };
    await until(/open ABCDE/);
    const said = JSON.parse(out.split('\n')[0]!) as { cls: string; at: string; h: number[] };
    const [a, b, c, , e] = said.h as [number, number, number, number, number];
    const g: WindowGrant = { machine: 'a', pid: child.pid!, name: 'powershell', startedAt: said.at, cls: said.cls, title: 'Terminal', handles: [a, b, c, e, 4] };
    const say = async (x: Partial<WindowGrant>) => {
      const log: string[] = [];
      await closeGrantedWindows({ machine: 'a', grants: [{ ...g, ...x }], log: (l) => log.push(l) });
      return log.at(-1)!;
    };
    const [start, name] = await Promise.all([say({ startedAt: '2026-12-25T13:42:51Z' }), say({ name: 'WindowsTerminal' })]);
    assert.match(start, /: other powershell /);
    assert.match(name, /: other powershell /);
    assert.doesNotMatch(out, /open (?!ABCDE)/);
    assert.match(await say({}), /: before 5, closed 2, still open after being asked 1, left \(in use since: other title\) 1, refused 0, listed but gone 1, after 3$/);
    await until(/open CDE\r?\n$/);
    assert.equal(child.exitCode, null, 'the process is left running');
  } finally {
    child.kill();
  }
});

/** What a read-only diagnosis job may send to a machine (w11622): by route and by language. Text only: nothing here runs. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type RemoteOs, checkRemote, refusalText, stdinLang, wholeInvocation } from './opsReadOnly.ts';

const PS = 'powershell -NoProfile -Command -';
const encoded = (script: string) => `powershell -NoProfile -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
const refused = (command: string, os: RemoteOs, stdin?: string) => checkRemote(command, os, stdin).filter((f) => f.level === 'refuse');
const lines = (...l: string[]) => l.join('\n');

test('the 2026-12-26 script: a helper named rd is refused before anything is sent (w11622)', () => {
  const script = lines('$dir = "F:\\x\\logs"', 'function rd($p){', '  $s = [IO.File]::Open($p, "Open", "Read", "ReadWrite")', '  $s.Length; $s.Close()', '}', 'foreach ($f in Get-ChildItem $dir) { rd $f.FullName }');
  const found = refused(PS, 'win32', script);
  assert.deepEqual(
    found.map((f) => f.line),
    [2, 6],
  );
  assert.match(found[0].why, /alias of Remove-Item, and an alias wins over a function.*Verb-Noun name/);
  assert.match(refusalText(found), /REFUSED: .*nothing was run[^]*line 2: function rd[^]*line 6: rd \$f\.FullName/);
  assert.deepEqual(refused(PS, 'win32', script.replaceAll('rd', 'Read-Part')), []);
});

const BAD: [string, RemoteOs, string?][] = [
  // PowerShell by every route
  [PS, 'win32', '$x = 1\nif ($a) { Remove-Item "F:\\x" -Recurse }'],
  ['powershell -File -', 'win32', 'del F:\\x'],
  ['powershell -NoProfile -Command "Remove-Item F:\\x"', 'win32'],
  ['powershell Remove-Item F:\\x', 'win32'],
  [encoded('del F:\\x'), 'win32'],
  ['Remove-Item F:\\x', 'win32'],
  [PS, 'win32', 'gci F:\\x | % { $_.Delete() }'],
  [PS, 'win32', 'gci F:\\x|%{rd($_)}'],
  [PS, 'win32', 'if (1) { gci } Remove-Item x'],
  [PS, 'win32', '[IO.File]::WriteAllText("a","b")'],
  [PS, 'win32', '"hi" | Out-File x'],
  [PS, 'win32', '"hi" | Set-Content x'],
  [PS, 'win32', 'gci > F:\\o.txt'],
  [PS, 'win32', '"a $(del F:\\x) b"'],
  [PS, 'win32', '$null = New-Item x'],
  [PS, 'win32', '$r = & "C:\\Windows\\System32\\schtasks.exe" /delete /tn x'],
  [PS, 'win32', 'cmd /c "del F:\\x"'],
  [PS, 'win32', 'Start-Process taskkill -ArgumentList "/pid 5"'],
  [PS, 'win32', 'sc stop foo'],
  [PS, 'win32', 'Stop-Service foo'],
  [PS, 'win32', 'Set-Alias look Remove-Item'],
  [PS, 'win32', "@'\nimport os\nos.remove('x')\n'@ | python -"],
  // cmd.exe
  ['del F:\\x', 'win32'],
  ['cmd /c "dir & rd /s /q F:\\x"', 'win32'],
  ['dir > F:\\x.txt', 'win32'],
  ['if exist F:\\x del F:\\x', 'win32'],
  ['for %f in (F:\\*) do del %f', 'win32'],
  ['reg add HKCU\\x', 'win32'],
  ['python -c "import os; os.remove(\'x\')"', 'win32'],
  ['node -', 'win32', 'require("fs").unlinkSync("x")'],
  // sh, bash, zsh
  ['bash -s', 'darwin', 'for f in *; do\n rm "$f"\ndone'],
  ['', 'linux', 'rm x'],
  ['sh -s -- a', 'linux', 'function f { rm x; }\nf'],
  ['bash -c "mv a b"', 'linux'],
  ['zsh -lc "rm x"', 'darwin'],
  ['find /tmp -name x -exec rm {} \\;', 'linux'],
  ['find . -delete', 'linux'],
  ['ls | xargs -n 1 rm -f', 'linux'],
  ['echo x > /tmp/y', 'linux'],
  ['cat > /tmp/x', 'linux'],
  ['echo "$(rm x)"', 'linux'],
  ['sudo launchctl bootout system/x', 'darwin'],
  ['git -C /x reset --hard', 'linux'],
  ['sed -i s/a/b/ f', 'linux'],
  ['timeout 5 /bin/rm x', 'linux'],
  ['kill 5', 'linux'],
  ['curl -so x http://y', 'linux'],
  // python and node
  ['python3 -', 'darwin', 'import os\nos.remove("x")'],
  ['python3 - <<E\nimport shutil\nshutil.rmtree("x")\nE', 'linux'],
  ['python3 -c "open(\'x\',\'w\')"', 'linux'],
  ['python3 -', 'linux', 'import subprocess\nsubprocess.run(["rm", "-rf", "x"])'],
  ["python3 -c \"from pathlib import Path; Path('x').write_text('')\"", 'linux'],
  ['node -e "require(\'fs\').rmSync(\'x\')"', 'linux'],
  ['node -', 'darwin', 'const {execSync}=require("child_process");\nexecSync("rm -rf x")'],
  ['node --input-type=module -', 'linux', 'import fs from "node:fs/promises";\nawait fs.rm("x");'],
];

test('a clear delete, write or change is refused, by every route and in every language', () => {
  const missed = BAD.filter(([command, os, stdin]) => !refused(command, os, stdin).length);
  assert.deepEqual(missed, []);
});

const GOOD: [string, RemoteOs, string?][] = [
  [
    PS,
    'win32',
    lines(
      "$ErrorActionPreference='SilentlyContinue'",
      '# rm x',
      '<# del y',
      '#>',
      'function Read-Part($p){ Get-Content $p -Tail 5 }',
      "Read-Part 'F:\\rm\\x'",
      "$h=@{ move='a'; del = 3 }",
      "$names = 'rm', 'del'",
      "if ($n -eq 'rm') { 'del' } else { 'rd' }",
      "Get-Process | ? { $_.CPU -gt 3 } | Select Name,@{n='x';e={$_.Id}} | ft -auto | Out-String -Width 200",
      '"done: $($h.Count) > 3"',
    ),
  ],
  [PS, 'win32', 'Get-WinEvent -FilterHashtable @{LogName="System"; Id=41} -MaxEvents 5 2>$null | ForEach-Object { "$($_.TimeCreated) $($_.Message -replace "`n"," ")" }'],
  [PS, 'win32', 'schtasks /query /fo csv; sc.exe query x; reg query HKLM\\x; $s="a".Replace("a","b"); $env:X="1"; Remove-Item alias:rd; Start-Sleep 1; Set-Location F:\\'],
  [PS, 'win32', '$m=[regex]::Matches($t,"x"); foreach ($k in $m) { $k.Value }\nswitch ($x) { 1 { "a" } default { "b" } }\ntry { gi x } catch { "no: $_" } finally { }'],
  [PS, 'win32', '$z=[IO.Compression.ZipFile]::OpenRead($p); $z.Entries | select Name; $z.Dispose(); if ((gi x).LastWriteTime -gt $d) { 1 }'],
  [PS, 'win32', 'Get-CimInstance Win32_Process | where { $_.Name -like "node*" } | sort CreationDate | % { $_.CommandLine } 2>&1 | Out-Null'],
  ['powershell -NoProfile -Command "Get-Item F:\\x | Select Length"', 'win32'],
  [encoded('Get-Item F:\\x'), 'win32'],
  ['dir /b F:\\x 2>nul | findstr foo', 'win32'],
  ['type F:\\x\\daemon.log', 'win32'],
  ['git -C F:\\x log --oneline -5', 'win32'],
  [
    'bash -s',
    'darwin',
    lines(
      'set -e',
      'case "$1" in',
      ' rm) echo x;;',
      ' *) ls;;',
      'esac',
      'if [[ a > b && c < d ]]; then echo y; fi',
      '(( a > 3 )) || true',
      'x=$(( 3 > 2 ))',
      'log(){ echo "$@"; }',
      'log hi 2>&1 >/dev/null',
      'cat <<E',
      'rm x > y',
      'E',
      'echo "rm -rf /" # rm x',
    ),
  ],
  ["ps aux | grep -v rm | awk '{ if ($3 > 2) print }'", 'darwin'],
  ['launchctl print gui/501/x; log show --last 5m; defaults read x; pmset -g; plutil -convert json -o - x', 'darwin'],
  ['for f in /x/*; do stat "$f"; done', 'linux'],
  ['uptime', 'linux'],
  ['tar -tzf x.tgz | head; crontab -l; curl -s -o /dev/null http://x; command -v rm', 'linux'],
  ['zcat x | sed -n 1,5p; kill -0 5; systemctl status x; git branch -a; git config --get a.b', 'linux'],
  ['python3 -c "import json;print(json.load(open(\'x\'))[\'a\'])"', 'linux'],
  ['python3 -', 'linux', 'for l in open("x", "rb"):\n  print(l.replace(b"a",b"b"))\nimport subprocess\nsubprocess.run(["ls","-l"])\n# os.remove("x")'],
  ["node -e \"console.log(require('fs').readFileSync('x','utf8'))\"", 'linux'],
];

test('reading passes: names of deletes in text, comments and tables are no commands', () => {
  for (const [command, os, stdin] of GOOD) assert.deepEqual(refused(command, os, stdin), [], command);
});

test('what cannot be read is logged, not refused', () => {
  for (const [command, os, stdin] of [
    [PS, 'win32', '& $tool x'],
    [PS, 'win32', 'iex $code'],
    ['powershell -File F:\\x.ps1', 'win32'],
    ['bash /x/y.sh', 'linux'],
    ['eval "$x"', 'linux'],
    ['cat x | python3', 'linux'],
    ['python3 -', 'linux', 'import subprocess\nsubprocess.run(cmd)'],
  ] as [string, RemoteOs, string?][])
    assert.deepEqual([...new Set(checkRemote(command, os, stdin).map((f) => f.level))], ['log'], command);
});

test('stdin is read as a script only when the command runs it', () => {
  assert.equal(stdinLang(PS, 'win32'), 'powershell');
  assert.equal(stdinLang('cd /x && sudo bash -s', 'linux'), 'posix');
  assert.equal(stdinLang('python3', 'darwin'), 'python');
  assert.equal(stdinLang('node -', 'darwin'), 'node');
  assert.equal(stdinLang('', 'win32'), 'cmd');
  assert.equal(stdinLang('grep x', 'linux'), undefined);
  assert.equal(stdinLang('python3 -c "print(1)"', 'linux'), undefined);
  assert.deepEqual(wholeInvocation('powershell -NoProfile -ExecutionPolicy Bypass -File F:\\a.ps1 -Id 3', 'win32'), { lang: 'powershell', file: 'F:\\a.ps1', args: ['-Id', '3'] });
});

test('what the replay of real diagnoses taught: helpers around git, and a method called by name (w11622)', () => {
  const levels = (script: string) => checkRemote('powershell -NoProfile -Command -', 'win32', script).map((f) => f.level);
  assert.deepEqual(levels('function g($d) { $a=@($args); git -C $d @a }\ng F:\\x log'), ['log']);
  assert.deepEqual(levels('git -C $d status'), []);
  assert.deepEqual(levels('git -C $d checkout main'), ['refuse']);
  assert.deepEqual(levels('gci F:\\x | % { "{0} {1}" -f $_.Name, $_.Length }'), []);
  assert.deepEqual(levels('gci F:\\x | % Name'), []);
  for (const bad of ['gci F:\\x | % Delete', 'gci F:\\x | ForEach-Object -MemberName Delete', 'gci F:\\x | % { ri $_ }', 'gci F:\\x | foreach MoveTo F:\\y']) assert.deepEqual(levels(bad), ['refuse'], bad);
});

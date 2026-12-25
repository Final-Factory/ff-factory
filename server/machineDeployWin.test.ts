import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import * as win from './machineDeployWin.ts';
import { KEEPER_MARK, KEEPER_RUNS_TAG, keeperScript } from '../machine/longRuns.ts';
import { bundle, daemonConfig, macControlScript, parseWinProbe, pickRepo, platformOfUname, probeSlug, TASK_ALREADY_RUNNING, winControlAnswer } from './machineDeploy.ts';
import { SSH_REACHABLE_ARGS, daemonLogPath, machineForPath } from './machines.ts';
import { checkShell } from './guard.ts';
import { DAEMON_YIELD_EXIT, keepAwakeCommand } from '../machine/daemon.ts';
import { editorBinary, editorLogPath, editorTree, editorsFor, parseWinProcs, reportersFor, winLaunchScript } from '../machine/unity.ts';
import { ROOT } from './config.ts';
import { powershell } from './testPowershell.ts';
import { listArchives, maintainLogs } from '../machine/logRetention.ts';
import { DAEMON_ENDING_MARKER } from '../machine/freezeWatch.ts';
import { tmpDir } from './testTmp.ts';
import { stopByConfigScript, stopOldScript } from '../scripts/worker/migrate.ts';
import { startFileText } from '../machine/runnerStart.ts';
import { RUNNER_ALREADY_RUNS, runnerRestartScript } from '../machine/hostGuard.ts';

// Windows machines (docs/machines.md, "Windows machines"): the scripts the portal sends over ssh, the platform
// branching, and (on a Windows CI runner only) the scripts run for real by Windows PowerShell.

const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const decode = (b64: string) => Buffer.from(b64, 'base64');
/** The base64 blobs Write-B64 writes in an install script, by file name. */
const blobs = (script: string) => Object.fromEntries([...script.matchAll(/Write-B64 '([^']+)' '([A-Za-z0-9+/=]+)'/g)].map((m) => [m[1], decode(m[2])]));

test('windows: the ssh command line is the same under cmd.exe and PowerShell (no quotes, no $, no &)', () => {
  const argv = win.psCommand();
  assert.equal(argv[0], 'powershell.exe');
  for (const a of argv) assert.match(a, /^[\w.=+/-]+$/, `"${a.slice(0, 40)}" would be read differently by the two shells`);
  const encoded = argv[argv.indexOf('-EncodedCommand') + 1];
  assert.equal(decode(encoded).toString('utf16le'), win.BOOTSTRAP);
  assert.match(win.BOOTSTRAP, /OpenStandardInput/);
  assert.equal(win.DATA_MARK.length, 9, 'the bootstrap splits the payload off 9 characters after the mark');
});

test('windows: every script is plain PowerShell (no template leftovers) and single-quotes what it embeds', () => {
  const node = "C:\\Users\\O'Brien\\AppData\\Roaming\\nvm\\v24.1.0\\node.exe";
  const scripts = {
    probe: win.probeScript('Some-Org/Some.Game'),
    upload: win.uploadScript(),
    uploadFile: win.uploadScript(undefined, '.ff-factory-upload-1.tgz'),
    npm: win.npmScript(node, 'abc1234'),
    supervisor: win.supervisorScript(node, false),
    install: win.installScript({ sid: SID, home: 'C:\\Users\\Ben', config: '{}', node, flag: false }),
    start: win.controlScript('start'),
    stop: win.controlScript('stop'),
    restart: win.controlScript('restart'),
    uninstall: win.uninstallScript(),
  };
  for (const [name, s] of Object.entries(scripts)) {
    assert.doesNotMatch(s, /undefined|\[object |\$\{/, `${name}: a TypeScript value leaked into the script`);
  }
  assert.match(scripts.probe, /\$slug = 'Some-Org\/Some\.Game'/);
  assert.throws(() => win.probeScript("x/y'; Remove-Item C:\\"), /not an owner\/name repo slug/);
  assert.match(scripts.npm, /Split-Path -Parent 'C:\\Users\\O''Brien\\/, "an apostrophe in a path is doubled inside '...'");
  assert.match(scripts.supervisor, /\$node = 'C:\\Users\\O''Brien\\/);
  // Probe: platform, user SID for the task, the newest node from PATH and the usual installers, a native claude.exe.
  for (const k of ["'platform' 'win32'", "'sid'", 'nvm', 'Volta', 'fnm', 'scoop', 'claude.exe', "'repo'"]) assert.ok(scripts.probe.includes(k), `probe: ${k}`);
  // Stop, then start: in that order; stop alone does not start; start alone does not stop.
  assert.ok(scripts.restart.indexOf('Stop-FFDaemon)') < scripts.restart.indexOf('Start-FFDaemon;'));
  assert.doesNotMatch(scripts.stop, /Start-FFDaemon;/);
  assert.doesNotMatch(scripts.start, /'stopped=' \+/);
  assert.match(scripts.uninstall, /Unregister-ScheduledTask -TaskName 'FFFactoryDaemon'/);
});

test('windows: scripts are pure ASCII even for a user named Björn (the input may be re-encoded under a PowerShell default shell)', () => {
  assert.equal(win.psq("O'Brien"), "'O''Brien'");
  assert.equal(win.psq('C:\\Users\\Björn\\n.exe'), "([string]'C:\\Users\\Bj' + [char]0x00F6 + 'rn\\n.exe')");
  assert.equal(win.psq('ü😀'), '([string][char]0x00FC + [char]0xD83D + [char]0xDE00)', 'beyond the BMP: both UTF-16 halves');
  const node = 'C:\\Users\\Björn\\nodejs\\node.exe';
  const config = daemonConfig({ portalUrl: 'https://p.example', id: 'b', token: 't', repoPath: 'D:\\Spiele\\FinalFactory-ä' });
  for (const s of [win.npmScript(node, 'v'), win.installScript({ sid: SID, home: 'C:\\Users\\Björn', config, node, flag: false }), win.probeScript('a/b'), win.BOOTSTRAP]) {
    assert.match(s, /^[\x00-\x7f]*$/, 'a character beyond ASCII in a script');
  }
  const p = parseWinProbe(`home~b64=${Buffer.from('C:\\Users\\Björn').toString('base64')}\nrepo~b64=${Buffer.from('D:\\Spiele\\FF-ä').toString('base64')}\nrepo=D:\\x\n`);
  assert.equal(p.home, 'C:\\Users\\Björn');
  assert.deepEqual(p.repos, ['D:\\Spiele\\FF-ä', 'D:\\x']);
  assert.match(win.BOOTSTRAP, /Replace\(\[string\]\[char\]13 \+ \[char\]10, \[string\]\[char\]10\)/, 'CRLF from an outer PowerShell back to LF');
  assert.match(win.BOOTSTRAP, /no script arrived on stdin'\); exit 3/);
});

test('windows: the stop spares the Unity editor and Hub (the user\'s), and holds the task off while it kills', () => {
  const s = win.controlScript('stop');
  assert.ok(s.includes(`$Agents.IsPresent '${win.KEEPER_RX}'`), 'a long run\'s keeper is spared like an agent host (w6367), by its exact form');
  assert.ok(!s.includes(`$hosts += '${KEEPER_MARK}'`), 'not by the mark anywhere in a command line (review w7429)');
  assert.match(s, /-notmatch '\^\(Unity\( Hub\)\?\|Runner\\\.\(Listener\|Worker\)\)\\\.exe\$'/, 'Unity and Unity Hub, a CI runner (w7269), and their children are left running');
  assert.ok(s.indexOf('Disable-ScheduledTask') < s.indexOf('Stop-Process -Id') && s.indexOf('Stop-Process -Id') < s.indexOf('Enable-ScheduledTask'), 'disabled while killing, so restart-on-failure cannot bring it back');
  assert.match(s, /'app\\machine\\daemon\.ts'/);
  assert.match(s, /run-daemon\.ps1/);
  // w1918: a survivor fails the stop, naming it, so nothing new starts beside it (three daemons on LothLaptop).
  assert.ok(s.indexOf('Enable-ScheduledTask') < s.indexOf('throw "the old daemon did not stop: pid(s)'), 'the task is on again before it throws');
});

/** The daemon's `bench_queue.py hold` for a worker (machine/benchProxy.ts take), and for a ticket of its own. */
const HOLD = '"C:\\Python313\\python.exe" -s C:\\ff\\trusted\\bench\\bench_queue.py --lock D:\\work\\ffw\\daemon\\bench.lock hold --mode shared --what "unity: Test in editmode" --owner-pid 82000 --status C:\\ff\\bench-holds\\h0123456789abcdef --owner-kind service';
const OWN_HOLD = HOLD.replace('C:\\ff\\bench-holds\\h0123456789abcdef', 'C:\\Temp\\bench-status-1');

test('w10523: the stop knows a worker\'s bench ticket helper by its command line, and nothing else by it', () => {
  const rx = new RegExp(win.HOLD_HELPER_RX, 'i'); // PowerShell's -match ignores case
  assert.match(HOLD, rx);
  assert.match(`${HOLD} --keep --resume t00003543`, rx);
  assert.match(HOLD.replace('C:\\ff\\trusted\\bench\\bench_queue.py', '"C:\\Users\\A B\\bench_queue.py"').replace(/--status (\S+)/, '--status "$1"'), rx);
  assert.doesNotMatch(OWN_HOLD, rx);
  assert.doesNotMatch('git grep bench-holds bench_queue.py', rx);
  assert.doesNotMatch(HOLD.replace(' hold ', ' status '), rx);
});

test('windows (real PowerShell): the stop walks to real children only; a process whose dead parent\'s id was reused is not one (w906)', { skip: !powershell && 'no PowerShell here' }, () => {
  // wininit.exe as on a GitHub runner: started at boot, its parent's id long free, then drawn by the daemon stand-in.
  // Start times in Unix seconds; the list goes to a variable first, as Windows PowerShell's ConvertFrom-Json pipes an
  // array on as one object.
  const procs = [
    { ProcessId: 748, ParentProcessId: 600, Name: 'node.exe', CommandLine: 'node C:\\ff\\app\\machine\\daemon.ts', At: 1791655210 },
    { ProcessId: 760, ParentProcessId: 748, Name: 'node.exe', CommandLine: 'node -e shell', At: 1791655211 },
    { ProcessId: 764, ParentProcessId: 760, Name: 'conhost.exe', CommandLine: 'conhost.exe 0x4', At: 1791655211 },
    { ProcessId: 770, ParentProcessId: 748, Name: 'node.exe', CommandLine: 'node C:\\ff\\app\\machine\\agentHost.ts x', At: 1791655212 },
    // w6367: a long run's keeper (KEEPER_SCRIPT opens with KEEPER_MARK) and the night under it
    { ProcessId: 780, ParentProcessId: 748, Name: 'node.exe', CommandLine: `C:\\low\\node.exe -e "/*${KEEPER_MARK}*/const{spawn}=require(1)" bash.exe`, At: 1791655213 },
    { ProcessId: 782, ParentProcessId: 780, Name: 'bash.exe', CommandLine: 'bash.exe nightly_run.sh', At: 1791655213 },
    // the same through the Low node copy (machine/lowIntegrity.ts LOW_COPY_NAME), its path quoted
    { ProcessId: 784, ParentProcessId: 748, Name: 'node-123-456-2.exe', CommandLine: `"C:\\ff\\tools\\low\\node-123-456-2.exe" -e "/*${KEEPER_MARK}*/const{spawn}=require(1)" bash.exe`, At: 1791655213 },
    // review w7429: the mark elsewhere is no keeper. A git grep under the daemon goes with it; outside the daemon's tree,
    // -Agents takes neither a node with the mark in a later argument nor one whose mark is in other case
    { ProcessId: 786, ParentProcessId: 748, Name: 'git.exe', CommandLine: `git.exe grep ${KEEPER_MARK}`, At: 1791655213 },
    // w10523: a worker's bench ticket helper and its console run on with the worker's job; the daemon's own (an editor's ticket) goes with it
    { ProcessId: 796, ParentProcessId: 748, Name: 'python.exe', CommandLine: HOLD, At: 1791655213 },
    { ProcessId: 798, ParentProcessId: 796, Name: 'conhost.exe', CommandLine: 'conhost.exe 0x4', At: 1791655213 },
    { ProcessId: 800, ParentProcessId: 748, Name: 'python.exe', CommandLine: OWN_HOLD, At: 1791655213 },
    { ProcessId: 794, ParentProcessId: 600, Name: 'node.exe', CommandLine: `node.exe C:\\t\\x.js C:\\a\\node.exe -e "/*${KEEPER_MARK}*/x"`, At: 1791655213 }, // review w7430 minor 1
    { ProcessId: 790, ParentProcessId: 600, Name: 'node.exe', CommandLine: `node.exe -e "1" "/*${KEEPER_MARK}*/"`, At: 1791655213 },
    { ProcessId: 792, ParentProcessId: 600, Name: 'NODE.EXE', CommandLine: `C:\\x\\NODE.EXE -e "/*${KEEPER_MARK.toUpperCase()}*/"`, At: 1791655213 },
    { ProcessId: 772, ParentProcessId: 748, Name: 'Unity.exe', CommandLine: 'Unity.exe -projectPath D:\\FF', At: 1791655212 },
    { ProcessId: 860, ParentProcessId: 748, Name: 'wininit.exe', CommandLine: '', At: 1791615601 },
    { ProcessId: 976, ParentProcessId: 860, Name: 'services.exe', CommandLine: '', At: 1791615602 },
    { ProcessId: 6316, ParentProcessId: 976, Name: 'Runner.Worker.exe', CommandLine: 'Runner.Worker.exe spawnclient', At: 1791655140 },
  ];
  // The kill set skips its own $PID: a CI runner's PowerShell drew 760 once and the walk left out 760 and 764 (run
  // 47291872392, w8083). The ids go to PowerShell shifted past any real one, and come back as written here.
  const SHIFT = 1_000_000_000; // inside the script's [int], far past any process id Windows hands out
  const shifted = procs.map((p) => ({ ...p, ProcessId: p.ProcessId + SHIFT, ParentProcessId: p.ParentProcessId + SHIFT }));
  const run = (agents: boolean) => {
    const script = `${win.KILL_SET}
$procs = ConvertFrom-Json $env:FF_PROCS
$all = @($procs | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine; CreationDate = [DateTimeOffset]::FromUnixTimeSeconds($_.At).UtcDateTime } })
(Get-FFKillSet $all @('C:\\ff\\app\\machine\\daemon.ts') @('C:\\ff\\app\\machine\\agentHost.ts') $${agents ? 'true' : 'false'} '${win.KEEPER_RX}') -join ','`;
    return execFileSync(powershell!, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, FF_PROCS: JSON.stringify(shifted) }, encoding: 'utf8' }).trim().split(',').filter(Boolean).map((id) => Number(id) - SHIFT).join(',');
  };
  assert.equal(run(false), '748,760,786,800,764', 'the daemon, its shell and the shell\'s console, and a git grep that names the mark (review w7429); not the agent host, a long run\'s keeper (node or its Low copy) or its night (w6367), Unity, nor wininit and the runner below it');
  assert.equal(run(true), '748,760,770,786,796,800,764,798', 'a stop with -Agents takes the host, but no keeper that names no long-runs folder of its own (780, 784; w8185) and no node whose mark is out of place or in other case (790, 792)');
});

test('windows: the task runs at logon of this user, in their session, not elevated, at normal priority, forever', () => {
  const x = win.taskXml(SID, 'C:\\Users\\A&B\\');
  assert.match(x, /<LogonTrigger>\s*<Enabled>true<\/Enabled>\s*<UserId>S-1-5-21-[\d-]+<\/UserId>/);
  assert.match(x, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(x, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(x, /<Priority>4<\/Priority>/, "a task's default priority 7 is below normal, inherited by every agent and Unity");
  assert.match(x, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(x, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>\s*<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
  assert.match(x, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(x, /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>/);
  assert.match(x, /-WindowStyle Hidden -File "C:\\Users\\A&amp;B\\\.ff-factory\\run-daemon\.ps1"<\/Arguments>/, 'the path is XML-escaped and has no doubled slash');
  // w603: under Windows Terminal as the default terminal -WindowStyle Hidden leaves a window open; a headless conhost has none.
  assert.match(x, /<Command>conhost\.exe<\/Command>\s*<Arguments>--headless powershell\.exe -NoProfile /);
  assert.match(x, /<WorkingDirectory>C:\\Users\\A&amp;B\\\.ff-factory<\/WorkingDirectory>/);
  assert.throws(() => win.taskXml('Ben', 'C:\\Users\\Ben'), /not a Windows SID/);
});

test('windows: the install writes daemon.json without a BOM, the supervisor with one, and registers then starts the task', () => {
  const config = daemonConfig({ portalUrl: 'https://beast.tail.ts.net', id: 'lothdesktop', token: 'ffm_lothdesktop_x', repoPath: 'D:\\Games\\FinalFactory', claude: 'C:\\Users\\L\\.local\\bin\\claude.exe' });
  const s = win.installScript({ sid: SID, home: 'C:\\Users\\L', config, node: 'C:\\Program Files\\nodejs\\node.exe', flag: true });
  const b = blobs(s);
  assert.deepEqual(Object.keys(b).sort(), ['daemon.json', 'run-daemon.ps1']);
  assert.notEqual(b['daemon.json'][0], 0xef, 'JSON.parse refuses a BOM');
  assert.deepEqual(JSON.parse(b['daemon.json'].toString('utf8')), JSON.parse(config));
  assert.deepEqual([...b['run-daemon.ps1'].subarray(0, 3)], [0xef, 0xbb, 0xbf], 'Windows PowerShell reads a BOM-less script as ANSI');
  const sup = b['run-daemon.ps1'].subarray(3).toString('utf8');
  assert.equal(sup, win.supervisorScript('C:\\Program Files\\nodejs\\node.exe', true));
  assert.match(sup, /--experimental-strip-types --disable-warning=ExperimentalWarning/);
  const xml = /FromBase64String\('([A-Za-z0-9+/=]+)'\)\)/.exec(s)?.[1];
  assert.equal(decode(xml!).toString('utf8'), win.taskXml(SID, 'C:\\Users\\L'));
  const order = ['Stop-FFDaemon', 'Move-Retry $new $app', "Write-B64 'daemon.json'", 'Register-ScheduledTask', 'Test-FFLoggedOn) { Start-FFDaemon'].map((k) => s.indexOf(k));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `install steps out of order: ${order}`);
});

test('windows: the supervisor finds its own folder, passes the config, restarts with backoff, and keeps the last run\'s logs', () => {
  const s = win.supervisorScript('C:\\nodejs\\node.exe', false);
  assert.match(s, /\$F = \$PSScriptRoot/, 'not $env:USERPROFILE: the folder it was written to');
  assert.match(s, /'--disable-warning=ExperimentalWarning' \+ ' "' \+ \$daemon \+ '" "' \+ \(Join-Path \$F 'daemon\.json'\)/);
  assert.doesNotMatch(s, /strip-types/);
  assert.match(s, /-NoNewWindow -PassThru -RedirectStandardOutput/);
  assert.match(s, /\$delay = \[Math\]::Min\(\$delay \* 2, 300\)/);
  // w2038: each run's log is kept under its own stamp (never one .prev that the next restart overwrites).
  assert.doesNotMatch(s, /\.prev/);
  assert.match(s, /ToString\("yyyyMMdd'T'HHmmssfff'Z'"\)/);
  assert.match(s, /Move-Item -LiteralPath \$f\.FullName -Destination \$to/);
  // w1918: a daemon that ended for a newer one of its machine (DAEMON_YIELD_EXIT) is not started again.
  assert.match(s, new RegExp(`if \\(\\$proc\\.ExitCode -eq ${DAEMON_YIELD_EXIT} -and -not \\$asked\\) \\{[^}]*; break \\}`));
});

// w6784: BEAST's daemon was stuck mid-exit for hours after the freeze watch's SIGKILL (2026-11-28 07:41Z) while run-daemon.ps1
// sat in a bare $proc.WaitForExit() and logged nothing. The wait is now in steps and says when a daemon that wrote its ending
// marker has not exited $stuckAfter s later (warn only).
test('windows: the supervisor waits in steps, removes a stale ending marker, and logs a daemon stuck mid-exit (w6784)', () => {
  const s = win.supervisorScript('C:\\nodejs\\node.exe', false);
  assert.doesNotMatch(s, /\$proc\.WaitForExit\(\)/, 'no unbounded wait');
  assert.match(s, /while \(-not \$proc\.WaitForExit\(\$waitStepMs\)\)/);
  assert.match(s, new RegExp(`\\$marker = Join-Path \\$logs '${DAEMON_ENDING_MARKER.replace('.', '\\.')}'`));
  assert.match(s, new RegExp(`\\$stuckAfter = ${win.SUPERVISOR_STUCK_AFTER_S}\\n`));
  const removed = s.indexOf('Remove-Item -LiteralPath $marker');
  assert.ok(removed > 0 && removed < s.indexOf('$proc = Start-Process'), "a marker of the last run is gone before the next starts");
  assert.ok(s.indexOf('while (-not $proc.WaitForExit') < s.indexOf('if ($proc.ExitCode -eq'), 'the exit code is read once it exited');
});

// w6784: BEAST's machine_daemon start at 2026-11-28 08:20Z answered "started" and changed nothing: the task was already
// running (one instance), its supervisor waiting on a daemon stuck mid-exit.
test('windows: a start reads the task\'s state and the supervisor\'s last daemon first, and says when the task was already running (w6784)', () => {
  const s = win.controlScript('start');
  // w6785's review: Get-ScheduledTask is CIM, which hung on BEAST: it runs in a child with a time bound.
  const state = s.indexOf(`'state=' + (Invoke-FFBounded "(Get-ScheduledTask -TaskName 'FFFactoryDaemon' -ErrorAction SilentlyContinue).State" ${win.TASK_STATE_WAIT_MS})`);
  assert.ok(state > 0 && state < s.indexOf('Start-FFDaemon;'), 'before the start');
  assert.match(s, /Select-String 'started the daemon, pid \(\\d\+\)'/, 'the line run-daemon.ps1 writes');
  assert.match(win.supervisorScript('C:\\n\\node.exe', false), /Say "started the daemon, pid \$\(\$proc\.Id\)"/);
  assert.doesNotMatch(win.controlScript('restart'), /state=/, 'a restart stopped it first');
  assert.equal(winControlAnswer('state=Ready\nstarted=True\n'), 'started the FFFactoryDaemon task');
  assert.equal(winControlAnswer('state=Running\r\ndaemonPid=16100 alive=True\r\nstarted=True\r\n'), `the FFFactoryDaemon task ${TASK_ALREADY_RUNNING}; its supervisor's last daemon is pid 16100, still running`);
  assert.equal(winControlAnswer('state=Running\nstarted=True\n'), `the FFFactoryDaemon task ${TASK_ALREADY_RUNNING}`);
  assert.equal(winControlAnswer('state=\nstarted=False\n'), 'nobody is logged on there, so the daemon starts at the next logon');
  assert.equal(winControlAnswer('stopped=2\nstarted=True\n'), 'stopped the FFFactoryDaemon task (2 process(es) ended; Unity editors left running); started the FFFactoryDaemon task');
  assert.ok(/^[\x00-\x7F]*$/.test(s), 'pure ASCII (psq)');
});

// w6784: the supervisor's wait, its recovery and the ssh route are run whole by real PowerShell in supervisorWin.test.ts.

test('windows: the probe output is parsed (CRLF too), and the shortest clone wins unless one was given', () => {
  const p = parseWinProbe(
    [
      'platform=win32',
      'home=C:\\Users\\Loth',
      'user=LOTHDESKTOP\\Loth',
      `sid=${SID}`,
      'os=Microsoft Windows 11 Pro 10.0.26100.0',
      'loggedOn=True',
      'tar=True',
      'node=C:\\Program Files\\nodejs\\node.exe',
      'nodev=24.1.0',
      'git=C:\\Program Files\\Git\\cmd\\git.exe',
      'repo=D:\\dev\\FinalFactory\\Copy\\FinalFactory',
      'repo=D:\\FinalFactory',
      '',
    ].join('\r\n'),
  );
  assert.equal(p.home, 'C:\\Users\\Loth');
  assert.equal(p.sid, SID);
  assert.equal(p.loggedOn, true);
  assert.equal(p.tar, true);
  assert.equal(p.nodeVersion, '24.1.0');
  assert.equal(p.claude, undefined);
  assert.deepEqual(p.repos, ['D:\\dev\\FinalFactory\\Copy\\FinalFactory', 'D:\\FinalFactory']);
  assert.equal(pickRepo(undefined, p.repos), 'D:\\FinalFactory');
  assert.equal(pickRepo('E:\\ff', p.repos), 'E:\\ff');
  assert.equal(pickRepo(undefined, []), undefined);
  assert.equal(parseWinProbe('loggedOn=False\n').loggedOn, false);
});

test('windows: a deploy that knows its clone does not search for one; the probe never calls a method on an empty pipeline (w424)', () => {
  // The portal's own host passes its base clone: no walk of the home folder and every drive (which on BEAST also
  // finds the live game's checkout).
  assert.equal(probeSlug({ repoPath: 'C:\\ffsb\\_base', repoSlug: 'Some-Org/SomeGame' }), '');
  assert.equal(probeSlug({ repoSlug: 'Some-Org/SomeGame' }), 'Some-Org/SomeGame');
  assert.equal(probeSlug({}), '');
  assert.match(win.probeScript(''), /\$slug = ''\nif \(\$git -and \$slug\)/, 'no slug: the search is skipped');
  // Windows PowerShell casts a pipeline with no output to $null, not '': `[string](& git ... | Select-Object -First
  // 1)` then .Trim() threw on BEAST for a repo without an origin, and the whole probe failed (2026-10-05).
  assert.doesNotMatch(win.probeScript('Some-Org/SomeGame'), /=\s*\[string\]\(&/);
});

test('windows (real PowerShell): a reinstall or restart stops the daemon and its other children but leaves the agent hosts and what they run; a stop or uninstall ends them too (w605)', { skip: process.platform !== 'win32' && 'Windows only', timeout: 3 * 60_000 }, async (t) => {
  // Only stand-ins of its own, under a throwaway folder, and a task name that does not exist: so it runs on any Windows
  // box, never touching the computer's real daemon (service.only: no other daemon folder is looked at).
  const appDir = tmpDir('ffwin-stop-');
  const service = { task: 'FFW605StopTest', only: true };
  const daemonMark = path.join(appDir, 'app', 'machine', 'daemon.ts');
  const hostMark = path.join(appDir, 'app', 'machine', 'agentHost.ts');
  const out = path.join(appDir, 'pids.json');
  const keep = 'setInterval(() => {}, 1000)';
  // The daemon stand-in names daemon.ts; it starts a shell (a plain child, as the caffeinate holder is) and a detached
  // host naming agentHost.ts, whose agent is its own plain child.
  const host = `const a = require('child_process').spawn(process.execPath, ['-e', '${keep}'], { stdio: 'ignore' }); require('fs').writeFileSync(process.argv[2], String(a.pid)); ${keep}`;
  const daemon = `const { spawn } = require('child_process'); const [, daemonMark, out] = process.argv; const hostMark = require('path').join(require('path').dirname(daemonMark), 'agentHost.ts');
const shell = spawn(process.execPath, ['-e', '${keep}'], { stdio: 'ignore' });
const host = spawn(process.execPath, ['-e', ${JSON.stringify(host)}, hostMark, out + '.agent'], { detached: true, stdio: 'ignore' });
host.unref();
require('fs').writeFileSync(out, JSON.stringify({ daemon: process.pid, shell: shell.pid, host: host.pid })); ${keep}`;
  spawn(process.execPath, ['-e', daemon, daemonMark, out], { stdio: 'ignore', windowsHide: true, env: withoutCoverage() }).unref();
  const pids: number[] = [];
  t.after(() => {
    // Only real ids: on Windows node's kill of pid 0 ends this very process (libuv takes 0 as the current one). And only the
    // stand-ins themselves (w7382): an id whose process ended may already be a newcomer's.
    const ids = pids.filter((x) => x > 0);
    const now = ids.length ? starts(ids) : [];
    for (const p of ids.filter((x, i) => now[i] !== '0' && now[i] === born.get(x))) {
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        // gone
      }
    }
    fs.rmSync(appDir, { recursive: true, force: true });
  });
  // w7382: a stand-in runs while a process with its id AND its start runs, never by its id alone: the agent ends with its host
  // (node puts a plain child in a job that ends it when its parent goes), so its id is free for the rest of the stop, and
  // Windows reuses ids (w906). A newcomer that drew it read as the agent "still alive" (run 46592605145: [false, true]).
  // StartTime ticks as text (they pass 2^53), '0' for no such process.
  const starts = (ids: number[]): string[] =>
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(@(${ids.join(',')}) | ForEach-Object { $q = Get-Process -Id $_ -ErrorAction SilentlyContinue; if ($q) { [string]$q.StartTime.ToUniversalTime().Ticks } else { '0' } }) -join ','`], { encoding: 'utf8', env: withoutCoverage(), windowsHide: true })
      .trim()
      .split(',');
  const born = new Map<number, string>();
  const alive = (...ids: number[]) => starts(ids).map((s, i) => s !== '0' && s === born.get(ids[i]));
  // Until both files hold their ids, not merely exist: one read between its creation and its write gave agent pid 0, and
  // alive(0) and a kill of 0 are this test's own process (w906: the whole file died silently, exit 1).
  const read = () => {
    try {
      const ids = JSON.parse(fs.readFileSync(out, 'utf8')) as { daemon: number; shell: number; host: number };
      const agent = Number(fs.readFileSync(out + '.agent', 'utf8'));
      return [ids.daemon, ids.shell, ids.host, agent].every((x) => Number.isInteger(x) && x > 0) ? { ...ids, agent } : undefined;
    } catch {
      return undefined;
    }
  };
  const end = Date.now() + 30_000;
  let got = read();
  while (!got && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 100));
    got = read();
  }
  assert.ok(got, 'the stand-ins wrote their ids');
  const p = got;
  const agent = got.agent;
  // w8185: real keepers of other installs, as a live night on the computer running this test has (another daemon folder's
  // long-runs, and one started before w7724 that names none). This stop ran Stop-FFDaemon -Agents on LothDesktop's live
  // process list and ended the 2026-12-04 nightly's keeper; none of them is this stop's to end. Without "go" a keeper waits
  // a minute on its open stdin, then exits.
  const otherRuns = path.join(tmpDir('ffwin-other-'), 'long-runs');
  const strangers = [keeperScript(otherRuns), keeperScript(undefined)].map((s) => spawn(process.execPath, ['-e', s, process.execPath, appDir, '[]', '60'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }));
  const stranger = strangers.map((c) => c.pid ?? 0);
  pids.push(p.daemon, p.shell, p.host, agent, ...stranger);
  starts(pids).forEach((s, i) => born.set(pids[i], s));
  assert.ok([...born.values()].every((s) => s !== '0'), `the stand-ins run: ${JSON.stringify([...born])}`);

  const restart = await runPs(win.stopScript(false, appDir, service), { timeoutMs: 60_000 });
  assert.equal(restart.code, 0, restart.stderr);
  // The daemon and its shell, and the console hosts Windows gives console programs.
  assert.ok(Number(/stopped=(\d+)/.exec(restart.stdout)?.[1]) >= 2, restart.stdout);
  assert.deepEqual(alive(p.daemon, p.shell), [false, false], 'the daemon and its shell are stopped');
  // Gone, so out of the clean-up's list: Windows reuses ids, and a kill by a stale one ends a stranger (w906).
  pids.splice(0, 2);
  assert.deepEqual(alive(p.host, agent), [true, true], 'the agent host and its agent run on');

  // A stop (or the uninstall): the host too, though its daemon is gone and it is nobody's child any more.
  const stop = await runPs(win.stopScript(true, appDir, service), { timeoutMs: 60_000 });
  assert.equal(stop.code, 0, stop.stderr);
  assert.deepEqual(alive(p.host, agent), [false, false], `a stop ends the host and its agent: ${stop.stdout.trim()}`);
  assert.deepEqual(alive(...stranger), [true, true], `another install's keeper and an untagged one run on (w8185): ${stop.stdout.trim()}`);
  for (const c of strangers) c.kill();
  pids.length = 0;
  assert.match(win.controlScript('stop'), /Stop-FFDaemon -Agents/);
  assert.match(win.uninstallScript(), /Stop-FFDaemon -Agents/);
  assert.match(win.controlScript('restart'), /\(Stop-FFDaemon\)/);
  assert.match(win.installScript({ sid: SID, home: 'C:\\Users\\Ben', config: '{}', node: 'C:\\n\\node.exe', flag: false }), /\$null = Stop-FFDaemon\n/);
});

test('windows (real PowerShell): the probe survives a repo without an origin, and without a slug it searches nothing',{ skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  // Read-only, so it runs on any Windows box, not only CI: a throwaway home with the clone and a repo that has no
  // origin (as BEAST has), searched as the home folder; the drives' own repos may show up too and are ignored.
  const home = tmpDir('ffwin-probe-', t);
  const clone = path.join(home, 'games', 'SomeGame');
  const bare = path.join(home, 'scratch', 'no-origin');
  for (const d of [clone, bare]) execFileSync('git', ['init', '-q', d]);
  execFileSync('git', ['-C', clone, 'remote', 'add', 'origin', 'https://github.com/Some-Org/SomeGame.git']);
  const real = (x: string) => fs.realpathSync.native(x).toLowerCase();
  const probed = await runPs(win.probeScript('Some-Org/SomeGame'), { env: { USERPROFILE: home }, timeoutMs: 3 * 60_000 });
  assert.equal(probed.code, 0, probed.stderr);
  const p = parseWinProbe(probed.stdout);
  assert.ok(p.sid && p.node, probed.stdout);
  assert.ok(p.repos.map(real).includes(real(clone)), `the clone is found: ${p.repos.join(', ')}`);
  assert.ok(!p.repos.map(real).includes(real(bare)), 'the repo without an origin is skipped, not fatal');
  const known = await runPs(win.probeScript(''), { env: { USERPROFILE: home }, timeoutMs: 60_000 });
  assert.equal(known.code, 0, known.stderr);
  assert.deepEqual(parseWinProbe(known.stdout).repos, []);
  assert.ok(parseWinProbe(known.stdout).sid);
});

test('platform: uname tells a Mac or a Linux PC; a Windows PC fails it, or answers MINGW/MSYS when Git\'s tools are on its PATH', () => {
  assert.equal(platformOfUname('Darwin\n', 0), 'darwin');
  assert.equal(platformOfUname('MINGW64_NT-10.0-26100\n', 0), 'win32');
  assert.equal(platformOfUname('MSYS_NT-10.0-22631', 0), 'win32');
  assert.equal(platformOfUname('MINGW32_NT-10.0-26200', 0), 'win32');
  assert.equal(platformOfUname('CYGWIN_NT-10.0-26200', 0), 'win32');
  assert.equal(platformOfUname('UCRT64_NT-10.0-26200\n', 0), 'win32', 'any *_NT-<version> is Windows');
  assert.equal(platformOfUname('CLANG64_NT-10.0-26200', 0), 'win32');
  assert.equal(platformOfUname('MINGW64_NT-10.0-26200', 127), 'win32', 'even when the exit code is odd');
  assert.equal(platformOfUname('Darwin extra', 0), 'other', 'only an exact Darwin is a Mac');
  assert.equal(platformOfUname("'uname' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n", 1), undefined, 'cmd.exe: ask PowerShell next');
  assert.equal(platformOfUname('', 1), undefined);
  assert.equal(platformOfUname('Linux\n', 0), 'linux');
  assert.equal(platformOfUname('FreeBSD\n', 0), 'other');
});

test('platform: ssh reachability runs "exit 0", which cmd.exe and PowerShell run too ("true" is not a command there)', () => {
  assert.deepEqual(SSH_REACHABLE_ARGS('loth').slice(-3), ['loth', 'exit', '0']);
});

test('mac: start, stop, restart and uninstall of the LaunchAgent', () => {
  assert.match(macControlScript('start'), /launchctl print gui\/\$\(id -u\)\/com\.fffactory\.daemon .*\|\| launchctl bootstrap gui\/\$\(id -u\) "\$HOME\/Library\/LaunchAgents\/com\.fffactory\.daemon\.plist"/);
  assert.match(macControlScript('stop'), /launchctl bootout gui\/\$\(id -u\)\/com\.fffactory\.daemon/);
  assert.doesNotMatch(macControlScript('stop'), /rm -f/, 'a stop keeps the plist: the daemon loads again at the next login');
  assert.match(macControlScript('restart'), /kickstart -k gui\/\$\(id -u\)\/com\.fffactory\.daemon/);
  assert.match(macControlScript('uninstall'), /rm -f "\$HOME\/Library\/LaunchAgents\/com\.fffactory\.daemon\.plist"/);
  // w605: a stop or uninstall ends this daemon's agent hosts; a restart leaves them for the next daemon.
  assert.match(macControlScript('stop', 'com.fffactory.daemon', "/Users/o'b/ffw/daemon/"), /pkill -f '\/Users\/o'\\''b\/ffw\/daemon\/app\/machine\/agentHost\.ts' 2>\/dev\/null \|\| true/);
  assert.match(macControlScript('uninstall'), /pkill -f "\$HOME\/\.ff-factory\/app\/machine\/agentHost\.ts"/);
  assert.doesNotMatch(macControlScript('restart'), /pkill/);
});

test('daemon: keeps the machine awake with caffeinate on a Mac, SetThreadExecutionState on Windows, a logind inhibitor on Linux, nothing elsewhere', () => {
  assert.deepEqual(keepAwakeCommand('darwin', 42), ['caffeinate', '-i', '-w', '42']);
  const l = keepAwakeCommand('linux', 42)!;
  assert.equal(l[0], 'systemd-inhibit');
  assert.ok(l.includes('--what=idle:sleep'));
  assert.deepEqual(l.slice(-4), ['tail', '--pid=42', '-f', '/dev/null'], 'ends with the daemon, like caffeinate -w');
  assert.equal(keepAwakeCommand('freebsd', 42), undefined);
  const w = keepAwakeCommand('win32', 42)!;
  assert.equal(w[0], 'powershell.exe');
  const ps = decode(w[w.indexOf('-EncodedCommand') + 1]).toString('utf16le');
  assert.match(ps, /SetThreadExecutionState\(\[uint32\]2147483649\)/, 'ES_CONTINUOUS | ES_SYSTEM_REQUIRED');
  assert.match(ps, /Wait-Process -Id 42\b/, 'ends with the daemon, like caffeinate -w');
});

test('machines: a path under a Windows machine\'s clone or home is that machine\'s (any case, either slash); a Mac\'s exactly', () => {
  const ms = [
    { id: 'm5', repoPath: '/Users/ben/nevergames/FinalFactory', home: '/Users/ben', platform: undefined },
    { id: 'lothdesktop', repoPath: 'D:\\Games\\FinalFactory', home: 'C:\\Users\\Loth', platform: 'win32' as const },
  ];
  assert.equal(machineForPath('d:/games/finalfactory/Assets/Screenshots/a.png', ms)?.id, 'lothdesktop');
  assert.equal(machineForPath('C:\\Users\\Loth\\.ff-factory\\agents\\x\\b.png', ms)?.id, 'lothdesktop');
  assert.equal(machineForPath('C:\\Users\\Lothar\\b.png', ms), undefined, 'a prefix of a folder name is not the folder');
  assert.equal(machineForPath('/Users/ben/nevergames/FinalFactory/a.png', ms)?.id, 'm5');
  assert.equal(machineForPath('/users/ben/a.png', ms), undefined, "a Mac's paths compare exactly");
  assert.equal(machineForPath('F:\\ffsb\\slot1\\a.png', ms), undefined, "the host's own paths stay the host's");
  assert.match(daemonLogPath('win32'), /%USERPROFILE%\\\.ff-factory\\logs\\daemon\.log/);
  assert.match(daemonLogPath(undefined), /^~\/\.ff-factory\/logs\/daemon\.log$/);
});

test('guard on a Windows machine: its daemon (node.exe, the task) is off limits', () => {
  const ctx = { cwd: 'C:/Users/Loth/FinalFactory', gameRepos: [], remotes: () => [] } as unknown as Parameters<typeof checkShell>[1];
  for (const cmd of [
    'taskkill /IM node.exe /F',
    'taskkill /F /IM "claude.exe"',
    'Get-Process node | Stop-Process -Force',
    'Stop-Process -Name node',
    'schtasks /End /TN FFFactoryDaemon',
    'schtasks.exe /TN FFFactoryDaemon /Change /DISABLE',
    'Stop-ScheduledTask -TaskName FFFactoryDaemon',
    'Get-ScheduledTask FFFactoryDaemon | Unregister-ScheduledTask -Confirm:$false',
  ]) {
    assert.ok(checkShell(cmd, ctx), `should be refused: ${cmd}`);
  }
  for (const cmd of ['schtasks /Query /TN FFFactoryDaemon', 'Get-ScheduledTask FFFactoryDaemon']) {
    assert.equal(checkShell(cmd, ctx), undefined, `should be allowed: ${cmd}`);
  }
});

// ---- Unity on a Windows machine (machine/unity.ts)

const WREPO = 'D:\\Games\\FinalFactory';
const EDITOR = '"C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.1f1\\Editor\\Unity.exe"';
const wprocs = [
  { pid: 10, ppid: 1, cmd: `${EDITOR} -projectpath "d:\\games\\finalfactory" -useHub -hubIPC` },
  { pid: 11, ppid: 10, cmd: '"C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.1f1\\Editor\\Data\\Tools\\UnityShaderCompiler.exe" -port 1' },
  { pid: 12, ppid: 10, cmd: 'C:\\Windows\\system32\\conhost.exe 0x4' },
  { pid: 13, ppid: 10, cmd: '"D:\\Games\\FinalFactory\\Builds\\FinalFactory.exe" -host' },
  { pid: 14, ppid: 13, cmd: '"D:\\Games\\FinalFactory\\Builds\\FinalFactory_Data\\x.exe"' },
  { pid: 15, ppid: 10, cmd: '"C:\\Program Files\\nodejs\\node.exe" mcp.js' },
  { pid: 16, ppid: 10, cmd: `${EDITOR} -projectPath "D:\\Games\\FinalFactory_clone_0"` },
  { pid: 17, ppid: 1, cmd: `${EDITOR} -batchMode -projectPath D:\\Games\\FinalFactory -name AssetImportWorker0` },
  { pid: 18, ppid: 1, cmd: '"C:\\Program Files\\Unity Hub\\Unity Hub.exe"' },
  { pid: 19, ppid: 10, cmd: '"C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.1f1\\Editor\\UnityCrashHandler64.exe" --attach 10' },
  { pid: 20, ppid: 1, cmd: '"C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.1f1\\Editor\\Data\\Tools\\UnityBugReporter.exe" --project D:\\Games\\FinalFactory' },
];

test('windows unity: the editor with this clone open, in any case or slash, not a batch worker or another project', () => {
  assert.deepEqual(editorsFor(wprocs, WREPO, 'win32').map((p) => p.pid), [10]);
  assert.deepEqual(editorsFor(wprocs, 'd:/games/finalfactory/', 'win32').map((p) => p.pid), [10]);
  assert.deepEqual(editorsFor(wprocs, WREPO, 'darwin'), [], "a Mac's rules do not see Unity.exe");
  const t = editorTree(wprocs, 10, WREPO, 'win32');
  assert.deepEqual(t.kill.sort((a, b) => a - b), [10, 11, 12, 19]);
  assert.equal(t.spared.length, 3, `spared: ${t.spared.join('; ')}`);
  assert.ok(t.spared.some((s) => /FinalFactory \(a program it started\) \(pid 13\)/.test(s)), 'a game player it launched');
  assert.ok(t.spared.some((s) => /node\/claude \(pid 15\)/.test(s)));
  assert.ok(t.spared.some((s) => /another project's editor .*clone_0/.test(s)));
  assert.deepEqual(reportersFor(wprocs, WREPO, 'win32').map((p) => p.pid), [20], 'UnityCrashHandler64 runs beside every editor: not evidence');
});

test('windows unity: the editor binary from the Hub (a custom install folder first), its log, the process list and the launch', () => {
  const env = { ProgramFiles: 'C:\\Program Files', APPDATA: 'C:\\Users\\L\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\L\\AppData\\Local' };
  const files: Record<string, string> = {
    'D:\\Games\\FinalFactory/ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 6000.3.1f1\n',
    'C:\\Users\\L\\AppData\\Roaming\\UnityHub\\secondaryInstallPath.json': '"E:\\\\Unity"',
  };
  const read = (p: string) => {
    if (!(p in files)) throw new Error(`ENOENT ${p}`);
    return files[p];
  };
  const hit = (want: string) => (p: string) => p === want;
  assert.equal(editorBinary(WREPO, hit('E:\\Unity\\6000.3.1f1\\Editor\\Unity.exe'), read, 'C:\\Users\\L', 'win32', env), 'E:\\Unity\\6000.3.1f1\\Editor\\Unity.exe');
  assert.equal(editorBinary(WREPO, hit('C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.1f1\\Editor\\Unity.exe'), read, 'C:\\Users\\L', 'win32', env), 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.1f1\\Editor\\Unity.exe');
  assert.throws(() => editorBinary(WREPO, () => false, read, 'C:\\Users\\L', 'win32', env), /Unity 6000\.3\.1f1 is not installed in E:\\Unity or C:\\Program Files/);
  assert.equal(editorLogPath('win32', env), 'C:\\Users\\L\\AppData\\Local\\Unity\\Editor\\Editor.log');
  assert.deepEqual(parseWinProcs('{"pid":4,"ppid":0,"name":"System","cmd":""}'), [{ pid: 4, ppid: 0, cmd: 'System', name: 'System' }], 'ConvertTo-Json gives one object for one process');
  assert.deepEqual(parseWinProcs('[{"pid":1,"ppid":0,"name":"a.exe","cmd":"a.exe -x"},{"pid":2,"ppid":1,"name":"b.exe","cmd":null}]').map((p) => p.cmd), ['a.exe -x', 'b.exe']);
  // A command line with raw control characters (U+0000-U+001F) among ~90 KB of processes: read, not a failed watch.
  const many = Array.from({ length: 600 }, (_, i) => `{"pid":${i + 10},"ppid":1,"name":"p${i}.exe","cmd":"C:\\\\Tools\\\\p${i}.exe --a-long-argument-list-to-reach-the-size-seen-on-LothDesktop ${'x'.repeat(80)}"}`);
  const ctl = Array.from({ length: 0x20 }, (_, i) => String.fromCharCode(i)).join('');
  const listing = `[${many.join(',')},{"pid":9999,"ppid":1,"name":"Unity.exe","cmd":"Unity.exe -projectPath D:\\\\FF ${ctl}"}]`;
  assert.ok(listing.length > 88_189);
  const procs = parseWinProcs(listing, () => assert.fail('nothing to skip'));
  assert.equal(procs.length, 601);
  assert.equal(procs.at(-1)!.cmd, `Unity.exe -projectPath D:\\FF ${ctl}`);
  assert.equal(
    winLaunchScript("C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.1f1\\Editor\\Unity.exe", ['-projectPath', "D:\\Loth's Games\\FF"], "D:\\Loth's Games\\FF"),
    `(Start-Process -FilePath 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.1f1\\Editor\\Unity.exe' -ArgumentList '-projectPath "D:\\Loth''s Games\\FF"' -WorkingDirectory 'D:\\Loth''s Games\\FF' -PassThru).Id`,
  );
});

// ---- For real, on a Windows CI runner: Windows PowerShell runs the scripts (no ssh), in a throwaway home.
// Only in CI: this registers (and removes) a scheduled task and starts a daemon, which a developer's own
// Windows box (the portal host) must not get from a plain `npm test`.

const onWindowsCi = process.platform === 'win32' && process.env.CI === 'true';

/**
 * The environment for a process that starts a node of its own and later ends it (a daemon stand-in, the real daemon a
 * script starts). `node --test --experimental-test-coverage` sets NODE_V8_COVERAGE for the test file and every node below
 * it inherits it; one ended abruptly leaves its coverage file empty, and the runner then fails the whole run with
 * "coverage file is empty" though every test passed (w858: 2 of 20 shard runs on a Windows runner).
 *
 * Empty, not deleted: node's spawn copies NODE_V8_COVERAGE into any env that has no such key (lib/child_process.js,
 * copyProcessEnvToEnv), so a deleted one came straight back, and an empty one turns coverage off (w906: the probe's
 * `node -p`, ended by `Select-Object -First 1` as it wrote its coverage, was the empty file in every failed run).
 */
function withoutCoverage(env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...env, NODE_V8_COVERAGE: '' };
}

test('withoutCoverage: a node started with it writes no coverage, though node copies NODE_V8_COVERAGE into every child (w906)', () => {
  const dir = tmpDir('ffwin-nocov-');
  const before = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = before || dir;
  try {
    const out = execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env.NODE_V8_COVERAGE ?? null))'], { env: withoutCoverage(), encoding: 'utf8' });
    assert.ok(out === '""' || out === 'null', `the child still has NODE_V8_COVERAGE=${out}`);
    assert.deepEqual(fs.readdirSync(dir), [], 'no coverage file');
  } finally {
    if (before === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Run a script the way psScript does over ssh, but locally: the same encoded bootstrap, fed on stdin. `shell`
 * stands in for sshd's default shell: sshd runs the command line through `cmd.exe /c` or `powershell.exe -c`.
 */
function runPs(script: string, opts: { data?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; shell?: 'cmd' | 'powershell'; raw?: boolean } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const line = win.psCommand().join(' ');
    const [exe, ...args] = opts.shell === 'cmd' ? ['cmd.exe', '/c', line] : opts.shell === 'powershell' ? ['powershell.exe', '-c', line] : win.psCommand();
    // w6864: a temp USERPROFILE without AppData\Local made PowerShell write its module cache into the working directory
    // (the repo); testEnv.ts pins PSModuleAnalysisCachePath to the real cache file (not 'nul', w6895: minutes per test on
    // a runner), and the temp folder is the working directory.
    const child = spawn(exe, args, { env: withoutCoverage(opts.env), cwd: os.tmpdir(), windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? 120_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: stdout.replace(/\r\n/g, '\n'), stderr });
    });
    child.stdin.end(opts.raw ? script : win.stdinOf(script, opts.data));
  });
}

test('windows (real PowerShell): every script parses', { skip: !onWindowsCi && 'Windows CI only' }, () => {
  const node = process.execPath;
  const all = [
    win.BOOTSTRAP,
    win.probeScript('Some-Org/SomeGame'),
    win.uploadScript(),
    win.uploadScript('D:\\ff', '.ff-factory-upload-1.tgz'),
    win.npmScript(node, 'abc1234'),
    win.supervisorScript(node, true),
    win.installScript({ sid: SID, home: 'C:\\Users\\Ben', config: '{}', node, flag: false }),
    win.controlScript('restart'),
    win.uninstallScript(),
  ];
  const dir = tmpDir('ffwin-parse-');
  try {
    all.forEach((s, i) => fs.writeFileSync(path.join(dir, `${i}.ps1`), s));
    const check =
      "$bad = 0; Get-ChildItem -LiteralPath $env:FFDIR -Filter *.ps1 | ForEach-Object { $e = $null; $t = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$t, [ref]$e); foreach ($x in $e) { $bad++; Write-Output ($_.Name + ': ' + $x.Message + ' at line ' + $x.Extent.StartLineNumber) } }; if ($bad) { exit 1 }";
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { env: { ...process.env, FFDIR: dir }, encoding: 'utf8' });
    assert.equal(out.trim(), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('windows (real PowerShell): the bootstrap runs a script from stdin with its payload, under cmd.exe and PowerShell as the shell, and fails loudly', { skip: !onWindowsCi && 'Windows CI only' }, async () => {
  const script = `$x = ${win.psq('Grüße')}\nif ($x.Length -eq 5) { 'name ok' }\n[Console]::Out.WriteLine('len=' + $FFData.Trim().Length + ' data=' + $FFData.Trim())`;
  for (const shell of [undefined, 'cmd', 'powershell'] as const) {
    const ok = await runPs(script, { data: 'QUJDRA==', shell });
    assert.equal(ok.code, 0, `${shell ?? 'direct'}: ${ok.stderr}`);
    assert.match(ok.stdout, /name ok/, `${shell ?? 'direct'}: a non-ASCII literal survives`);
    assert.match(ok.stdout, /len=8 data=QUJDRA==/, `${shell ?? 'direct'}: the payload arrives (${ok.stdout})`);
    const bad = await runPs("$ErrorActionPreference = 'Stop'\nthrow 'the script failed on purpose'", { shell });
    assert.notEqual(bad.code, 0, `${shell ?? 'direct'}: a failing script must not exit 0`);
    assert.match(bad.stderr + bad.stdout, /the script failed on purpose/);
  }
  const empty = await runPs('');
  assert.equal(empty.code, 3, 'nothing on stdin is an error, not a silent success');
  const nothing = await runPs('', { raw: true });
  assert.equal(nothing.code, 3, 'not even the end mark: an error too');
  const cut = await runPs("[Console]::Out.WriteLine('ran')", { raw: true });
  assert.equal(cut.code, 3, 'a script without its end mark was cut off on the way: not run');
  assert.doesNotMatch(cut.stdout, /ran/);
  assert.match(cut.stderr, /without its end mark/);
  // Larger than one 64 KB read, and with a payload: the bootstrap stops at the end mark, over several reads.
  const big = await runPs(`${'# padding\n'.repeat(9000)}[Console]::Out.WriteLine('big ok ' + $FFData.Trim().Length)`, { data: 'A'.repeat(200_000), shell: 'cmd' });
  assert.equal(big.code, 0, big.stderr);
  assert.match(big.stdout, /big ok 200000/);
});

test('windows: stdin is the script, the payload after DATA_MARK, then END_MARK (the bootstrap reads up to it, never to EOF)', () => {
  assert.equal(win.stdinOf('s'), 's\n#FFEND\n');
  assert.equal(win.stdinOf('s', 'QUJD'), 's\n#FFDATA\nQUJD\n#FFEND\n');
  assert.doesNotMatch(win.BOOTSTRAP, /CopyTo/, 'CopyTo waits for EOF, which never comes on some PCs past a few KB of stdin');
  assert.match(win.BOOTSTRAP, /EndsWith\('#FFEND'\)\) \{ break \}/);
});

test('remote failures say the exit code, whether the timeout killed it, and both output streams', () => {
  assert.equal(win.failureDetail({ code: -1, stdout: '', stderr: '', timedOut: true }), 'timed out and killed (code -1); no stderr; no stdout');
  assert.equal(win.failureDetail({ code: 1, stdout: 'a\nb\n', stderr: 'boom\n' }), 'exit code 1; stderr: boom; stdout: a | b');
});

test('windows (real PowerShell): probe, unpack, npm ci, install into an app_dir, the daemon says hello as win32, stop, uninstall', { skip: !onWindowsCi && 'Windows CI only', timeout: 12 * 60_000 }, async (t) => {
  // A user folder with a non-ASCII name, as a Björn would have.
  // w7197: each step's time, said in the log, so a slow run shows which step it was.
  let mark = Date.now();
  const took = (step: string) => {
    t.diagnostic(`${step}: ${((Date.now() - mark) / 1000).toFixed(1)} s`);
    mark = Date.now();
  };
  // w7197: on the runner's work drive (RUNNER_TEMP, D:), not the tests' temp folder on C:. npm ci writes about 6,200 files
  // here, and on C: unpacking them took 45 of its 46 s (run 46366875041; zod alone 41 s), most of a 167 s run that put this
  // file over its 180 s limit. On D: the same npm ci takes 8 s and the test 26-27 s (runs 46368514684, 46370036297). Off the
  // system drive the install folder also gets the read fence's label, as on our machines' F: and V:. t.after removes it.
  const home = process.env.RUNNER_TEMP ? fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'ffwin-hömé-')) : tmpDir('ffwin-hömé-');
  const env = { USERPROFILE: home };
  // The daemon's folder elsewhere than %USERPROFILE%\.ff-factory (add_machine app_dir, e.g. D:\work\.ff-factory).
  const appDir = path.join(home, 'work drive', '.ff-factory');
  t.after(async () => {
    await runPs(win.uninstallScript(appDir), { env });
    fs.rmSync(home, { recursive: true, force: true });
  });
  // A clone of the game repo in the throwaway home, found by its origin.
  const clone = path.join(home, 'nevergames', 'FinalFactory');
  fs.mkdirSync(clone, { recursive: true });
  execFileSync('git', ['init', '-q', clone]);
  execFileSync('git', ['-C', clone, 'remote', 'add', 'origin', 'https://github.com/Some-Org/SomeGame.git']);

  // Under PowerShell as sshd's default shell, the harder of the two.
  const probed = await runPs(win.probeScript('Some-Org/SomeGame'), { env, timeoutMs: 5 * 60_000, shell: 'powershell' });
  assert.equal(probed.code, 0, probed.stderr);
  const p = parseWinProbe(probed.stdout);
  const real = (x: string) => fs.realpathSync.native(x).toLowerCase();
  assert.equal(real(p.home), real(home));
  assert.match(p.sid, /^S-1-5-/);
  assert.ok(p.node && p.nodeVersion, `no node found: ${probed.stdout}`);
  assert.ok(p.git, 'git found');
  assert.equal(p.tar, true);
  assert.deepEqual(p.repos.map(real), [real(clone)]);
  took('probe');

  // The bundle as scp leaves it (a file), unpacked and then deleted.
  const tgz = path.join(home, '.ff-factory-upload-1.tgz');
  fs.writeFileSync(tgz, Buffer.from(await bundle(ROOT), 'base64'));
  const up = await runPs(win.uploadScript(appDir, tgz), { env, timeoutMs: 5 * 60_000, shell: 'powershell' });
  assert.equal(up.code, 0, up.stderr);
  assert.ok(fs.existsSync(path.join(appDir, 'app.new', 'machine', 'daemon.ts')));
  assert.ok(!fs.existsSync(tgz), 'the uploaded bundle is deleted after unpacking');
  // w5980: app.new carries the read fence's give-back label of its own (inherited by what tar made), so the rename to app
  // keeps it readable to Low workers under a No-Read-Up daemon folder.
  // On the system drive (the runner's temp folder) it is skipped and said: the fence labels nothing there.
  const lab = execFileSync('icacls', [path.join(appDir, 'app.new')], { encoding: 'utf8' });
  if (path.parse(appDir).root.slice(0, 2).toLowerCase() === (process.env.SystemDrive || 'C:').slice(0, 2).toLowerCase()) {
    assert.match(up.stdout, /read-back label on .* skipped: on the system drive/, up.stdout);
    assert.doesNotMatch(lab, /Mandatory Label/, lab);
  } else {
    assert.match(lab, /Mandatory Label\\Medium Mandatory Level:\(OI\)\(CI\)\(NW\)/, lab);
  }
  assert.doesNotMatch(up.stdout, /read-back label .* not set/, up.stdout);
  took('bundle and unpack');

  // w7197: npm's own timing log, so a slow step says which of npm's phases it was (the cache is warm: C:\\npm\\cache under
  // the test's home too, run 46364033483).
  const npmLogs = path.join(home, 'npm-logs');
  const npm = await runPs(win.npmScript(p.node!, 'abc1234', appDir), { env: { ...env, npm_config_timing: 'true', npm_config_logs_dir: npmLogs }, timeoutMs: 8 * 60_000 });
  npmTimes(t, npmLogs, path.join(appDir, 'app.new', 'node_modules'));
  assert.equal(npm.code, 0, npm.stderr || npm.stdout);
  assert.equal(fs.readFileSync(path.join(appDir, 'app.new', 'machine', 'VERSION'), 'utf8').trim(), 'abc1234');
  took('npm ci');

  // A stand-in portal: the daemon must connect and say hello as a Windows machine.
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/machine' });
  t.after(() => wss.close());
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const hello = new Promise<Record<string, unknown>>((resolve) => wss.on('connection', (ws) => ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.type === 'hello') resolve(m);
  })));
  const portalUrl = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  const config = daemonConfig({ portalUrl, id: 'lothdesktop', token: 'ffm_lothdesktop_' + 'x'.repeat(43), repoPath: clone, claude: p.claude, appDir });
  const inst = await runPs(win.installScript({ sid: p.sid, home, config, node: p.node!, flag: false, appDir }), { env, timeoutMs: 3 * 60_000 });
  assert.equal(inst.code, 0, inst.stderr);
  assert.match(inst.stdout, /started=(True|False)/);
  assert.ok(fs.existsSync(path.join(appDir, 'app', 'machine', 'daemon.ts')), 'app.new became app');
  assert.ok(!fs.existsSync(path.join(home, '.ff-factory')), 'nothing went to the default folder');
  took('install');
  assert.equal(execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-ScheduledTask -TaskName '${win.TASK_NAME}').Principal.LogonType`], { encoding: 'utf8' }).trim(), 'Interactive');
  // The runner may have no desktop session (started=False), or one the task does not start in: then run the
  // supervisor as the task would.
  const within = <T,>(pr: Promise<T>, ms: number) => Promise.race([pr, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
  took('task check');
  let h = /started=True/.test(inst.stdout) ? await within(hello, 30_000) : undefined;
  took(`hello from the task (${/started=\w+/.exec(inst.stdout)?.[0]}, ${h ? 'came' : 'none'})`);
  if (!h) {
    const sup = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(appDir, 'run-daemon.ps1')], { detached: true, stdio: 'ignore', windowsHide: true, env: withoutCoverage() });
    sup.unref();
    h = await within(hello, 90_000);
  }
  took('hello from the supervisor run by hand');
  assert.ok(h, `no hello from the daemon; logs:\n${logs(appDir)}`);
  const info = h.info as { platform?: string; os?: string };
  assert.equal(info.platform, 'win32');
  assert.match(info.os ?? '', /^Windows/);

  const stop = await runPs(win.controlScript('stop', appDir), { env });
  assert.equal(stop.code, 0, stop.stderr);
  const n = Number(/stopped=(\d+)/.exec(stop.stdout)?.[1]);
  assert.ok(n >= 2, `the supervisor and the daemon were stopped (${stop.stdout.trim()})`);
  took('stop');
});

/** w7197: npm's slowest phases from its debug log, and how many files it wrote, as diagnostics. */
function npmTimes(t: { diagnostic: (m: string) => void }, logsDir: string, modules: string) {
  try {
    const log = fs.readdirSync(logsDir).filter((f) => f.endsWith('-debug-0.log')).map((f) => fs.readFileSync(path.join(logsDir, f), 'utf8')).join('\n');
    const phases = [...log.matchAll(/timing (\S+) Completed in (\d+)ms/g)].map((m) => [m[1], Number(m[2])] as const).sort((a, b) => b[1] - a[1]);
    t.diagnostic(`npm phases: ${phases.slice(0, 8).map(([n, ms]) => `${n} ${(ms / 1000).toFixed(1)} s`).join(', ') || '(none logged)'}`);
  } catch (e) {
    t.diagnostic(`npm phases: no log (${(e as Error).message})`);
  }
  let files = 0;
  let bytes = 0;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else {
        files++;
        bytes += fs.statSync(path.join(d, e.name)).size;
      }
    }
  };
  try {
    walk(modules);
  } catch {}
  t.diagnostic(`npm wrote ${files} files, ${Math.round(bytes / 1e6)} MB, into ${modules}`);
}

function logs(appDir: string) {
  const dir = path.join(appDir, 'logs');
  try {
    return fs.readdirSync(dir).map((f) => `${f}: ${fs.readFileSync(path.join(dir, f), 'utf8').slice(-800)}`).join('\n');
  } catch {
    return '(none)';
  }
}

// w1532: the tray app the daemon builds and starts on a Windows PC (machine/tray.ts, machine/tray/FFFactoryTray.cs). Built
// with the C# compiler every Windows PC has, it says hello with its low-level input hooks, counts a key that SendInput
// injected (an agent driving the game, a test) as injected and never as a person's, sends no `input` for it, and ends on quit.
test('windows (real tray app): built with the in-box csc, it starts, counts a SendInput key as injected (never a person), keeps the foreground lock timeout at 0 (w6350), and quits (w1532)', { skip: process.platform !== 'win32' && 'Windows only', timeout: 3 * 60_000 }, async (t) => {
  const { buildTray, traySourceDir, trayInstance } = await import('../machine/tray.ts');
  const dir = tmpDir('ff-tray-');
  // One hook, the tray ended before its folder goes (w1758): Windows refuses to delete the exe of a running process, and a
  // throwing after hook skips the ones after it, so a failed test left the tray running with its pipes holding the file's
  // process open until the run's deadline.
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((r) => child!.once('exit', r));
      child.kill();
      await gone;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const first = await buildTray(traySourceDir(), dir);
  assert.equal(first.built, true);
  assert.ok(fs.existsSync(first.exe) && fs.existsSync(path.join(dir, 'fff.ico')) && fs.existsSync(path.join(dir, 'fff-paused.ico')));
  assert.equal((await buildTray(traySourceDir(), dir)).built, false, 'the same sources: not built again');
  const tray = spawn(first.exe, ['--instance', trayInstance(dir)], { stdio: ['pipe', 'pipe', 'pipe'] });
  child = tray;
  const lines: Record<string, unknown>[] = [];
  let buf = '';
  tray.stdout.on('data', (d: Buffer) => {
    buf += d.toString();
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });
  const waitFor = async (type: string, ms = 30_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const hit = lines.find((l) => l.type === type);
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`no ${type} from the tray; it said: ${JSON.stringify(lines)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const hello = await waitFor('hello');
  t.diagnostic(`tray hello: ${JSON.stringify(hello)}`);
  tray.stdin.write(`${JSON.stringify({ type: 'state', paused: false, why: 'No schedule: work runs any time', schedule: 'none', work: 'No agents working here', settings: { schedule: { enabled: false, start: '22:00', end: '08:00', days: [0, 1, 2, 3, 4, 5, 6] }, activity: { enabled: true, idleMinutes: 90 } }, machine: 'test' })}\n`);
  if (hello.hooks === 'keyboard and mouse') {
    let counts: Record<string, unknown>;
    // Injected input only on a CI runner (w5754's review): on a person's own Windows PC a plain `npm test` must not press keys
    // or buttons into the window they have focused (an X2 press is "Forward" in a browser). The selftest leg below runs anywhere.
    if (onWindowsCi) {
    // An injector started and compiled before the key is due (Add-Type takes seconds on a cold runner), then sending on cue:
    // F24 down and up (a key no program acts on) and an X2 ("forward") button press, injected the way agents' tools inject
    // input. An X press that names no button never reaches a hook (CI run 45644678696: the key counted, that click not).
    const ps1 = path.join(dir, 'inject.ps1');
    fs.writeFileSync(ps1, `Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Inj {
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit, Size = 40)] public struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public KEYBDINPUT ki; [FieldOffset(8)] public MOUSEINPUT mi; }
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  public static uint Key(ushort vk) {
    var a = new INPUT[2];
    a[0].type = 1; a[0].ki.wVk = vk;
    a[1].type = 1; a[1].ki.wVk = vk; a[1].ki.dwFlags = 2;
    return SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
  }
  public static uint XClick() {
    var a = new INPUT[2];
    a[0].type = 0; a[0].mi.mouseData = 2; a[0].mi.dwFlags = 0x80;
    a[1].type = 0; a[1].mi.mouseData = 2; a[1].mi.dwFlags = 0x100;
    return SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
  }
}
'@
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
$null = [Console]::In.ReadLine()
[Console]::Out.WriteLine(([string][Inj]::Key(0x87)) + ' ' + ([string][Inj]::XClick()))
`);
    const inj = spawn(powershell ?? 'powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let injOut = '';
    t.after(() => { if (inj.exitCode === null && inj.signalCode === null) inj.kill(); });
    inj.stdout.on('data', (d: Buffer) => { injOut += d.toString(); });
    const injSaid = async (re: RegExp) => {
      const end = Date.now() + 60_000;
      for (let m = re.exec(injOut); !m; m = re.exec(injOut)) {
        if (Date.now() > end || inj.exitCode !== null) throw new Error(`the injector said: ${injOut}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      return re.exec(injOut)!;
    };
    await injSaid(/ready/);
    // w5743: the tray's window thread busy for longer than Windows waits for a low-level hook (LowLevelHooksTimeout, at most
    // 1 s since Windows 10 1709) while the key and the click arrive, as a slow paint or a registry scan makes it. The hooks
    // run on a thread of their own, so they still see both. Before w5743 they ran on that thread: Windows skipped them.
    tray.stdin.write(`${JSON.stringify({ type: 'busy', ms: 1200 })}\n`);
    await waitFor('busy');
    inj.stdin.write('go\n');
    const sent = (await injSaid(/(\d+) (\d+)/)).slice(1);
    assert.deepEqual(sent, ['2', '2'], 'SendInput took the key and the click down and up');
    await new Promise((r) => setTimeout(r, 1500));
    tray.stdin.write(`${JSON.stringify({ type: 'counts' })}\n`);
    counts = await waitFor('counts');
    t.diagnostic(`tray counts: ${JSON.stringify(counts)}`);
    assert.ok(Number(counts.injectedKeys) >= 1, 'the hook saw the injected key as injected, its window thread busy');
    assert.ok(Number(counts.injectedClicks) >= 1, 'the hook saw the injected click as injected, its window thread busy');
    if (Number(counts.personKeys) === 0 && Number(counts.personClicks) === 0) assert.equal(lines.filter((l) => l.type === 'input').length, 0, "injected input is never a person's input");
    else t.diagnostic('someone used this computer during the test: the no-input check is skipped');
    } else {
      t.diagnostic('not a CI runner: no input is injected here (Windows CI only); the selftest leg still runs');
      tray.stdin.write(`${JSON.stringify({ type: 'counts' })}\n`);
      counts = await waitFor('counts');
    }
    // w5743: a person's key and click (the hook data a keyboard and a mouse make: no injected flag) through the same hook
    // procedures count as a person's, and the tray tells the daemon (input). No program can make that input itself.
    const from = lines.length;
    const next = async (type: string) => {
      const end = Date.now() + 10_000;
      for (;;) {
        const hit = lines.slice(from).find((l) => l.type === type);
        if (hit) return hit;
        if (Date.now() > end) throw new Error(`no ${type} from the tray; it said: ${JSON.stringify(lines.slice(from))}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    tray.stdin.write(`${JSON.stringify({ type: 'selftest' })}\n`);
    await next('selftest');
    tray.stdin.write(`${JSON.stringify({ type: 'counts' })}\n`);
    const after = await next('counts');
    t.diagnostic(`tray counts after a person's key and click: ${JSON.stringify(after)}`);
    assert.ok(Number(after.personKeys) >= Number(counts.personKeys) + 1, "a person's key counts as a person's");
    assert.ok(Number(after.personClicks) >= Number(counts.personClicks) + 1, "a person's click counts as a person's");
    assert.equal(Number(after.injectedKeys), Number(counts.injectedKeys), "a person's key is never injected");
    assert.equal(Number(after.injectedClicks), Number(counts.injectedClicks), "a person's click is never injected");
    const input = await next('input');
    assert.ok(input.kind === 'key' || input.kind === 'click', `the tray sent the person's input (${JSON.stringify(input)})`);
  } else t.diagnostic(`the tray's input hooks did not install here (${String(hello.hooks)}): the injected-key check is skipped`);
  // w6350: the foreground lock guard. The live ForegroundLockTimeout is set to Windows' logon value (2147483647) the way a
  // logon does, the state turns the guard on, and the tray must put 0 back by itself, then what the computer had is put back.
  // On a CI runner the guard must win; elsewhere a refused set (error 5 from a Low process, as an agent's) is a diagnostic.
  {
    const since = (from: number, type: string, ok: (l: Record<string, unknown>) => boolean = () => true, ms = 15_000) => async () => {
      const end = Date.now() + ms;
      for (;;) {
        const hit = lines.slice(from).find((l) => l.type === type && ok(l));
        if (hit) return hit;
        if (Date.now() > end) throw new Error(`no ${type} from the tray; it said: ${JSON.stringify(lines.slice(from))}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const flt = async (set?: number) => {
      const from = lines.length;
      tray.stdin.write(`${JSON.stringify(set === undefined ? { type: 'flt' } : { type: 'flt', set })}\n`);
      return since(from, 'flt')();
    };
    const state = (fltGuard: boolean) => tray.stdin.write(`${JSON.stringify({ type: 'state', paused: false, why: 'x', schedule: 'none', work: 'x', settings: { schedule: { enabled: false, start: '22:00', end: '08:00', days: [0] }, activity: { enabled: false, idleMinutes: 90 } }, machine: 'test', fltGuard })}\n`);
    const had = Number((await flt()).live);
    t.diagnostic(`the live ForegroundLockTimeout here: ${had} ms`);
    // Only a caller that may force the foreground can set the value (SystemParametersInfo, SPI_SETFOREGROUNDLOCKTIMEOUT:
    // "The calling thread must be able to change the foreground window, otherwise the call fails"), and the tray in the
    // background may only once the lock has expired (SetForegroundWindow's rules), which at 0 it always has. So the test
    // arms it only from 0; a value Windows already armed (a hosted runner that logged on just before, w6366) is used as it
    // is: a direct set of it is refused with error 87, and the guard must still repair it.
    const armed = had === 0 ? await flt(2147483647) : { type: 'flt', live: had, set: true, error: 0 };
    t.diagnostic(had === 0 ? `set to 2147483647: ${JSON.stringify(armed)}` : `already armed at ${had} ms: the guard leg starts from it`);
    if (armed.set !== true || armed.live !== (had === 0 ? 2147483647 : had)) {
      assert.ok(!process.env.CI, `a CI runner must let the tray set the live ForegroundLockTimeout: ${JSON.stringify(armed)}`);
      t.diagnostic('the live value could not be set here (an agent at Low integrity): the guard leg is skipped');
    } else {
      const from = lines.length;
      state(true);
      const on = await since(from, 'flt_guard', (l) => l.on === true)();
      t.diagnostic(`guard on: ${JSON.stringify(on)}`);
      // A failing line is one attempt, not the verdict: the guard tries again every 2 s, and its momentary window waits for
      // 3 s without input, so an attempt right after the test's own injected key and click reports failing: 1 (w6366).
      const fixed = await since(from, 'flt_guard', (l) => l.live === 0, 60_000)();
      t.diagnostic(`guard: ${JSON.stringify(fixed)}; its log: ${JSON.stringify(lines.slice(from).filter((l) => l.type === 'log').map((l) => l.text))}`);
      assert.equal(fixed.live, 0, `the guard put 0 back: ${JSON.stringify(fixed)}`);
      assert.equal((await flt()).live, 0, 'the live value read afterwards is 0');
      const off = lines.length;
      state(false);
      await since(off, 'flt_guard', (l) => l.on === false)();
      // Off, it no longer repairs: Windows' value set again stays.
      if ((await flt(2147483647)).live === 2147483647) {
        await new Promise((r) => setTimeout(r, 4_000));
        assert.equal((await flt()).live, 2147483647, 'off, the guard leaves the live value alone');
      }
    }
    const back = await flt(had);
    t.diagnostic(`put back ${had}: ${JSON.stringify(back)}`);
  }
  tray.stdin.write(`${JSON.stringify({ type: 'quit' })}\n`);
  const code = await new Promise<number | null>((r) => tray.on('exit', (c) => r(c)));
  assert.equal(code, 0);
});

// w2038: the supervisor's rotation, run for real (the rest of retention: logRetention.test.ts).
test('logs: the real supervisor block, run by PowerShell over many restarts, keeps every run', { skip: process.platform !== 'win32' && 'PowerShell runs the Windows supervisor' }, () => {
  const s = win.supervisorScript('C:\\nodejs\\node.exe', false);
  const fn = /function Rotate-Out\(\$base\) \{[\s\S]*?\n\}\n/.exec(s)?.[0];
  assert.ok(fn, 'Rotate-Out in supervisorScript (w6784)');
  const block = `${fn}$null = Rotate-Out 'daemon'\n$null = Rotate-Out 'daemon.err'\n`;
  const dir = tmpDir('fflogs-');
  // The same second twice (a fast crash loop) must not overwrite either.
  const script = `$logs = $env:FFLOGS\n${block}`;
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(path.join(dir, 'daemon.log'), `run ${i}\n`);
    fs.writeFileSync(path.join(dir, 'daemon.err.log'), i % 2 ? `err ${i}\n` : '');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, FFLOGS: dir } });
  }
  const runs = listArchives(dir).filter((x) => x.base === 'daemon.log');
  assert.equal(runs.length, 6);
  assert.deepEqual(runs.map((x) => fs.readFileSync(path.join(dir, x.name), 'utf8')).sort(), [0, 1, 2, 3, 4, 5].map((i) => `run ${i}\n`));
  assert.equal(listArchives(dir).filter((x) => x.base === 'daemon.err.log').length, 3, 'empty err logs are not archived');
  maintainLogs(dir, { platform: 'win32' });
  assert.equal(listArchives(dir).filter((x) => x.base === 'daemon.log' && x.gz).length, 5);
});

test('w5980: the staged app.new gets the read fence give-back label before tar unpacks into it', () => {
  for (const s of [win.uploadScript(), win.uploadScript('D:\ff', '.ff-factory-upload-1.tgz')]) {
    const label = s.indexOf("[FfStageLabel]::Set($new, 'S:(ML;OICI;NW;;;ME)')");
    assert.ok(label > s.indexOf("New-Item -ItemType Directory -Force $new"), 'after app.new is made');
    assert.ok(label < s.indexOf("'-xzf'"), 'before tar makes its files, so they inherit it');
    assert.match(s, /^"@$/m, 'the here-string closes at column 0');
  }
});

// The label for real, under a parent closed as on closes the daemon's folder: the files made in app.new after it is set
// read as given back (their first label is NW, not NW NR). SystemDrive is pointed elsewhere for the child only, so the
// runner's temp folder (on C:) stands in for a work drive; a Low process cannot set a Medium label (1299), so skipped there.
test('w5980 (Windows): app.new labelled before tar keeps its files given back under a No-Read-Up daemon folder', { skip: process.platform !== 'win32' ? 'Windows only' : /S-1-16-4096\b/.test(execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), ['/groups'], { encoding: 'utf8' })) ? 'this process is Low' : false }, async () => {
  const { labelScript, NO_READ_UP } = await import('../machine/lowIntegrity.ts');
  const ps = (script: string, env: NodeJS.ProcessEnv = process.env) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n${script}`, 'utf16le').toString('base64')], { encoding: 'utf8', env });
  // Windows names are any case (Git Bash passes SYSTEMDRIVE): one key, or the first one wins.
  const withSystemDrive = (v: string) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'systemdrive')), SystemDrive: v });
  const d = tmpDir('ff-w5980-stage-');
  try {
    assert.match(ps(labelScript([{ path: d, sddl: NO_READ_UP.dir }])), /^ok 0/m);
    const stage = path.join(d, 'app.new');
    fs.mkdirSync(stage);
    const out = ps(`$ErrorActionPreference = 'Stop'\n$new = '${stage.replace(/'/g, "''")}'\n${win.readBackScript('$new')}\n'end'`, withSystemDrive('Q:'));
    assert.doesNotMatch(out, /read-back label/, out);
    fs.mkdirSync(path.join(stage, 'machine'));
    fs.writeFileSync(path.join(stage, 'machine', 'ghApp.ts'), 'x');
    for (const x of [stage, path.join(stage, 'machine'), path.join(stage, 'machine', 'ghApp.ts')]) {
      const first = execFileSync('icacls', [x], { encoding: 'utf8' }).split(/\r?\n/).find((l) => /Mandatory Label/.test(l)) ?? '';
      assert.match(first, /Medium Mandatory Level:.*\(NW\)/, `${x}: ${first}`);
      assert.doesNotMatch(first, /\(NR\)/, `${x}: ${first}`);
    }
    // And on the system drive it is skipped: the same folder, with SystemDrive left as it is when that is its drive.
    const sysOut = ps(`$new = '${stage.replace(/'/g, "''")}'\n${win.readBackScript('$new')}`, withSystemDrive(stage.slice(0, 2)));
    assert.match(sysOut, /skipped: on the system drive/, sysOut);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// w7269: a runner whose listener runs (it may be running a job) is never started again, by the logon start file or by the
// daemon's restart script; one with no listener is started. A copy of node named Runner.Listener.exe inside the runner's bin
// stands in for the listener.
function w7269Runner(t: { after: (fn: () => void) => void }) {
  const dir = fs.realpathSync.native(tmpDir('ffw7269-', t));
  const root = path.join(dir, 'ffu-test');
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  const marker = path.join(root, 'started.txt');
  fs.writeFileSync(path.join(root, 'run.cmd'), '@echo started>"%~dp0started.txt"\r\n');
  const listener = path.join(root, 'bin', 'Runner.Listener.exe');
  fs.copyFileSync(process.execPath, listener);
  const listen = () => {
    const p = spawn(listener, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
    t.after(() => p.kill());
    return p;
  };
  const started = async () => {
    for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
    return fs.existsSync(marker);
  };
  return { dir, root, marker, listen, started };
}

test('w7269 (real cmd and PowerShell): the start file skips a runner whose listener runs, starts one with none, logs each', { skip: process.platform !== 'win32' && 'needs cmd.exe' }, async (t) => {
  const r = w7269Runner(t);
  const startDir = path.join(r.dir, 'runner-start');
  fs.mkdirSync(startDir);
  const file = path.join(startDir, 'start-runner.cmd');
  fs.writeFileSync(file, startFileText('win32'));
  const log = path.join(startDir, 'start-runner.log');
  const p = r.listen();
  await new Promise((res) => setTimeout(res, 500));
  execFileSync('cmd.exe', ['/d', '/c', 'call', file, r.root], { stdio: 'ignore' });
  assert.equal(await new Promise((res) => setTimeout(() => res(fs.existsSync(r.marker)), 2000)), false, 'run.cmd must not run beside a live listener');
  assert.match(fs.readFileSync(log, 'utf8'), new RegExp(`skip .*ffu-test: its runner already runs \\(pid ${p.pid}\\), not started again \\(w7269\\)`));
  p.kill();
  await new Promise((res) => p.once('exit', res));
  execFileSync('cmd.exe', ['/d', '/c', 'call', file, r.root], { stdio: 'ignore' });
  assert.equal(await r.started(), true, 'with no listener the start file starts run.cmd');
  assert.match(fs.readFileSync(log, 'utf8'), /start .*ffu-test: no listener of it runs \(w7269\)/);
});

// The start with no listener (a scheduled task, else Start-Process run.cmd) is w3721's, unchanged; it is not run here, as
// Start-Process of a .cmd never returns in a sandboxed worker's session (measured on BEAST for w7269).
test('w7269 (real PowerShell): the restart script starts nothing while the runner\'s listener runs, and says so', { skip: process.platform !== 'win32' && 'needs Windows processes' }, async (t) => {
  const r = w7269Runner(t);
  const p = r.listen();
  await new Promise((res) => setTimeout(res, 500));
  const busy = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', runnerRestartScript(r.root)], { encoding: 'utf8', timeout: 60_000 }).trim();
  assert.ok(busy.startsWith(RUNNER_ALREADY_RUNS), busy);
  assert.ok(busy.includes(`pid ${p.pid}`), busy);
  await new Promise((res) => setTimeout(res, 1000));
  assert.equal(fs.existsSync(r.marker), false, 'run.cmd did not run');
  p.kill();
  await new Promise((res) => p.once('exit', res));
});

test('w7269 (real PowerShell): the daemon stop leaves a CI runner the daemon started, and what it runs, alone', { skip: !powershell && 'no PowerShell here' }, () => {
  const procs = [
    { ProcessId: 748, ParentProcessId: 600, Name: 'node.exe', CommandLine: 'node C:\\ff\\app\\machine\\daemon.ts', At: 1791655210 },
    { ProcessId: 760, ParentProcessId: 748, Name: 'powershell.exe', CommandLine: 'powershell.exe -Command start', At: 1791655211 },
    { ProcessId: 770, ParentProcessId: 760, Name: 'cmd.exe', CommandLine: 'cmd.exe /c "F:\\ffw\\ffu-runners\\ffu-beast\\run.cmd"', At: 1791655212 },
    { ProcessId: 771, ParentProcessId: 770, Name: 'cmd.exe', CommandLine: 'cmd.exe /c ""F:\\ffw\\ffu-runners\\ffu-beast\\run-helper.cmd""', At: 1791655212 },
    { ProcessId: 772, ParentProcessId: 771, Name: 'Runner.Listener.exe', CommandLine: '"F:\\ffw\\ffu-runners\\ffu-beast\\bin\\Runner.Listener.exe" run', At: 1791655213 },
    { ProcessId: 780, ParentProcessId: 748, Name: 'Runner.Worker.exe', CommandLine: '"F:\\ffw\\ffu-runners\\ffu-beast\\bin\\Runner.Worker.exe" spawnclient 1 2', At: 1791655214 },
    { ProcessId: 781, ParentProcessId: 780, Name: 'cargo.exe', CommandLine: 'cargo test', At: 1791655215 },
  ];
  const script = `${win.KILL_SET}
$procs = ConvertFrom-Json $env:FF_PROCS
$all = @($procs | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine; CreationDate = [DateTimeOffset]::FromUnixTimeSeconds($_.At).UtcDateTime } })
(Get-FFKillSet $all @('C:\\ff\\app\\machine\\daemon.ts') @('C:\\ff\\app\\machine\\agentHost.ts') $false) -join ','`;
  const out = execFileSync(powershell!, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, FF_PROCS: JSON.stringify(procs) }, encoding: 'utf8' }).trim();
  assert.equal(out, '748,760', 'the daemon and its shell; not the runner\'s run.cmd, run-helper.cmd, listener, worker, nor the job\'s cargo');
});

test('windows (real PowerShell): a keeper no live long-runs record names ends with the daemon under enforce, and is spared under warn (w7724; w7687, review w7430 minor 1)', { skip: !powershell && 'no PowerShell here' }, () => {
  const now = Math.floor(Date.now() / 1000);
  // No pid here is a multiple of 4, as every real one on Windows is: the kill set leaves out the PowerShell that runs it, and
  // on a CI runner on 2026-12-25 that one was 784, a keeper's made-up pid then.
  const procs = [
    { ProcessId: 749, ParentProcessId: 600, Name: 'node.exe', CommandLine: 'node C:\\ff\\app\\machine\\daemon.ts', At: now - 7200 },
    // listed: its record's startedAt is a second after the keeper started
    { ProcessId: 781, ParentProcessId: 749, Name: 'node.exe', CommandLine: `C:\\low\\node.exe -e "/*${KEEPER_MARK}*//*${KEEPER_RUNS_TAG}{RUNS}*/x" bash.exe`, At: now - 3600 },
    // unlisted: no live record has its pid
    { ProcessId: 785, ParentProcessId: 749, Name: 'node-123-456-2.exe', CommandLine: `"C:\\ff\\tools\\low\\node-123-456-2.exe" -e "/*${KEEPER_MARK}*//*${KEEPER_RUNS_TAG}{RUNS}*/x" bash.exe`, At: now - 3600 },
    // a reused pid: a record names 787, but this process started an hour after that record (no keeper of it)
    { ProcessId: 787, ParentProcessId: 749, Name: 'node.exe', CommandLine: `C:\\low\\node.exe -e "/*${KEEPER_MARK}*//*${KEEPER_RUNS_TAG}{RUNS}*/x" bash.exe`, At: now - 1800 },
    // the night under the unlisted keeper 785 goes with it under enforce
    { ProcessId: 789, ParentProcessId: 785, Name: 'bash.exe', CommandLine: 'bash.exe nightly_run.sh', At: now - 3590 },
    // young: started 30 s ago, before its record is written; spared and not named, under either rule
    { ProcessId: 797, ParentProcessId: 749, Name: 'node.exe', CommandLine: `C:\\low\\node.exe -e "/*${KEEPER_MARK}*//*${KEEPER_RUNS_TAG}{RUNS}*/x" bash.exe`, At: now - 30 },
  ];
  const dir = tmpDir('keeper-runs-');
  const lr = path.join(dir, 'long-runs');
  fs.mkdirSync(lr, { recursive: true });
  const iso = (s: number) => new Date(s * 1000).toISOString();
  fs.writeFileSync(path.join(lr, 'lr-a.json'), JSON.stringify({ id: 'lr-a', pid: 781, startedAt: iso(now - 3599) }));
  fs.writeFileSync(path.join(lr, 'lr-b.json'), JSON.stringify({ id: 'lr-b', pid: 787, startedAt: iso(now - 5400) }));
  fs.writeFileSync(path.join(lr, 'lr-old.json'), JSON.stringify({ id: 'lr-old', pid: 785, startedAt: iso(now - 22 * 3600) }));
  fs.writeFileSync(path.join(lr, 'lr-bad.json'), '{ half');
  fs.writeFileSync(path.join(lr, 'other.json'), JSON.stringify({ pid: 785, startedAt: iso(now - 3599) }));
  const run = (agents: boolean, runs: string, rule = '', env: Record<string, string> = {}) => {
    const script = `${win.KILL_SET}
$FFDirs = @($env:FF_DIR)
$procs = ConvertFrom-Json $env:FF_PROCS
$all = @($procs | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine.Replace('{RUNS}', (Join-Path $env:FF_DIR 'long-runs')); CreationDate = [DateTimeOffset]::FromUnixTimeSeconds($_.At).UtcDateTime } })
${runs}
$k = (Get-FFKillSet $all @('C:\\ff\\app\\machine\\daemon.ts') @('C:\\ff\\app\\machine\\agentHost.ts') $${agents ? 'true' : 'false'} '${win.KEEPER_RX}' $runs ${rule} -KeeperDirs @(Get-FFKeeperDirs)) -join ','
"$k|$($script:FFKeeperUnlisted -join ',')|$(@($runs | ForEach-Object { $_.pid }) -join ',')"`;
    const e: Record<string, string | undefined> = { ...process.env, FF_PROCS: JSON.stringify(procs), FF_DIR: dir, ...env };
    if (!('FF_KEEPER_RULE' in env)) delete e.FF_KEEPER_RULE;
    return execFileSync(powershell!, ['-NoProfile', '-NonInteractive', '-Command', script], { env: e, encoding: 'utf8' }).trim();
  };
  const records = '$runs = @(Get-FFKeeperRuns)';
  // enforce, as Stop-FFDaemon passes it by default (Get-FFKeeperRule)
  assert.equal(run(false, records, '(Get-FFKeeperRule)'), '749,785,787,789|785,787|781,787', 'enforce: the unlisted 785 (its only record is past 21 h) and the reused 787 end with the daemon, 785\'s night with it; the listed 781 and the 30 s old 797 are spared');
  assert.equal(run(false, records, "'enforce'"), '749,785,787,789|785,787|781,787', 'enforce named outright: the same');
  // the way back to warn: FF_KEEPER_RULE=warn in the environment or in daemon.json's env
  assert.equal(run(false, records, '(Get-FFKeeperRule)', { FF_KEEPER_RULE: 'warn' }), '749|785,787|781,787', 'FF_KEEPER_RULE=warn: every keeper is spared and the unlisted ones are named, as #1847 did');
  fs.writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({ env: { FF_KEEPER_RULE: 'warn' } }));
  assert.equal(run(false, records, '(Get-FFKeeperRule)'), '749|785,787|781,787', 'daemon.json env FF_KEEPER_RULE=warn: the same');
  fs.writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({ env: { FF_KEEPER_RULE: 'enforce' } }));
  assert.equal(run(false, records, '(Get-FFKeeperRule)'), '749,785,787,789|785,787|781,787', 'any other value is enforce');
  fs.writeFileSync(path.join(dir, 'daemon.json'), '{ half');
  assert.equal(run(false, records, '(Get-FFKeeperRule)'), '749,785,787,789|785,787|781,787', 'an unreadable daemon.json is enforce');
  // no rule passed (an older caller): warn
  assert.equal(run(false, records), '749|785,787|781,787', 'no rule passed: warn, as before');
  assert.equal(run(true, records, "'enforce'"), '749,781,785,787,797,789||781,787', 'with -Agents every keeper ends, as before, and none is named');
  assert.equal(run(false, '$runs = $null', "'enforce'"), '749||', 'no records asked (migrate.ts, the old call): every keeper spared, nothing named, even under enforce');
});

test('windows (real PowerShell): a stop in the middle of a live long run spares its keeper and ends an unlisted one, read from the live process list (w7724)', { skip: (process.platform !== 'win32' && 'Get-CimInstance Win32_Process is Windows only') || (!powershell && 'no PowerShell here') }, async () => {
  // Real keepers started as machine/longRuns.ts starts them (node -e keeperScript(<long-runs folder>) ..., the folder with a
  // space in it), seen through Get-CimInstance as Stop-FFDaemon sees them. The listed one stands for
  // lr-20261202T081341-96fa03, the night that survived two daemon restarts on 2026-12-02. A third names no folder (a keeper
  // started before w7724): spared under enforce too (review w7775 finding 1).
  const dir = tmpDir('keeper live-');
  const lr = path.join(dir, 'long-runs');
  fs.mkdirSync(lr);
  // Without "go" a keeper waits a minute on its open stdin, then exits: long enough for the stop to read it.
  const start = (script: string) => spawn(process.execPath, ['-e', script, process.execPath, dir, '[]', '60'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  const listed = start(keeperScript(lr));
  const unlisted = start(keeperScript(lr));
  const untagged = start(keeperScript(undefined));
  try {
    await new Promise((r) => setTimeout(r, 1500));
    fs.writeFileSync(path.join(lr, 'lr-20261202T081341-96fa03.json'), JSON.stringify({ id: 'lr-20261202T081341-96fa03', pid: listed.pid, startedAt: new Date().toISOString() }));
    const script = `${win.KILL_SET}
$FFDirs = @($env:FF_DIR)
$all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, CommandLine, CreationDate)
$runs = @(Get-FFKeeperRuns)
$ids = @(${listed.pid}, ${unlisted.pid}, ${untagged.pid})
$mine = @($all | Where-Object { $ids -contains [int]$_.ProcessId } | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine; CreationDate = $_.CreationDate.AddMinutes(-5) } })
$k = (Get-FFKillSet $mine @('C:\\nothing\\daemon.ts') @() $false '${win.KEEPER_RX}' $runs 'enforce' @(Get-FFKeeperDirs))
"$($k -join ',')|$($script:FFKeeperUnlisted -join ',')|$($script:FFKeeperForeign -join ',')|$($mine.Count)"`;
    const env: Record<string, string | undefined> = { ...process.env, FF_DIR: dir };
    delete env.FF_KEEPER_RULE;
    const out = execFileSync(powershell!, ['-NoProfile', '-NonInteractive', '-Command', script], { env, encoding: 'utf8' }).trim();
    assert.equal(out, `${unlisted.pid}|${unlisted.pid}|${untagged.pid}|3`, `only the unlisted keeper (${unlisted.pid}) is queued and named; the night's keeper (${listed.pid}) and the untagged ${untagged.pid} are spared`);
  } finally {
    listed.kill();
    unlisted.kill();
    untagged.kill();
  }
});

test('windows (real PowerShell): Stop-FFDaemon itself ends an unlisted keeper under enforce, warns when the long-runs folder cannot be listed or is missing, and a moved folder keeps its night once the deploy carries the records (w7724, review w7769)', { skip: !powershell && 'no PowerShell here' }, () => {
  const now = Math.floor(Date.now() / 1000);
  const keeper = `C:\\low\\node.exe -e "/*${KEEPER_MARK}*//*${KEEPER_RUNS_TAG}{RUNS}*/x" bash.exe`;
  // Odd pids: Windows hands out only multiples of 4, and Get-FFKillSet skips its own $PID, so a fake 748 was skipped
  // whenever the real PowerShell got pid 748 (ff-factory run 49916284345: "ended=" empty).
  const procs = [
    { ProcessId: 749, ParentProcessId: 600, Name: 'node.exe', CommandLine: '{DAEMON}', At: now - 7200 },
    // the night's keeper: lr-20261202T081341-96fa03 names it
    { ProcessId: 781, ParentProcessId: 749, Name: 'node.exe', CommandLine: keeper, At: now - 3600 },
    // a keeper no record names
    { ProcessId: 785, ParentProcessId: 749, Name: 'node.exe', CommandLine: keeper, At: now - 3600 },
  ];
  const record = JSON.stringify({ id: 'lr-20261202T081341-96fa03', pid: 781, startedAt: new Date((now - 3599) * 1000).toISOString() });
  const withRecord = (d: string) => {
    fs.mkdirSync(path.join(d, 'long-runs'), { recursive: true });
    fs.writeFileSync(path.join(d, 'long-runs', 'lr-20261202T081341-96fa03.json'), record);
    return d;
  };
  // Stop-FFDaemon's own code (stopFns), run as an update's stop runs it, with the process list, the task and the kill faked:
  // Stop-Process records the ids it was asked to end, and Get-Process answers for each until it is "ended". `pre` runs
  // first (a fault, or the deploy's carry); `agents` is the stop's -Agents.
  // `runs` is the long-runs folder the keepers name ({RUNS}; by default the stopping daemon's own); `procs` the process list.
  const stop = (dir: string, o: { pre?: string; agents?: boolean; env?: Record<string, string>; runs?: string; procs?: typeof procs } = {}) => {
    const script = `$ErrorActionPreference = 'Stop'
${win.stopFns('ff-test-no-such-task')}
${win.MOVE_KEEPER_RUNS}
$F = $env:FF_DIR
$FFDirs = @($F)
$daemon = 'node ' + (Join-Path $F 'app\\machine\\daemon.ts')
$runsDir = if ($env:FF_RUNS) { $env:FF_RUNS } else { Join-Path $F 'long-runs' }
$procs = ConvertFrom-Json $env:FF_PROCS
$script:Fake = @($procs | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine.Replace('{DAEMON}', $daemon).Replace('{RUNS}', $runsDir); CreationDate = [DateTimeOffset]::FromUnixTimeSeconds($_.At).UtcDateTime } })
$script:Ended = New-Object System.Collections.Generic.HashSet[int]
function Get-ScheduledTask { }
function Get-CimInstance { $script:Fake }
function Stop-Process { param($Id, [switch]$Force) $null = $script:Ended.Add([int]$Id) }
function Get-Process { param($Id) $p = @($script:Fake | Where-Object { [int]$_.ProcessId -eq [int]$Id }); if ($p.Count -and -not $script:Ended.Contains([int]$Id)) { [pscustomobject]@{ StartTime = $p[0].CreationDate } } }
${o.pre ?? ''}
$null = Stop-FFDaemon${o.agents ? ' -Agents' : ''}
"ended=$(@($script:Ended | Sort-Object) -join ',')"`;
    const e: Record<string, string | undefined> = { ...process.env, FF_PROCS: JSON.stringify(o.procs ?? procs), FF_DIR: dir, FF_RUNS: o.runs ?? '', ...o.env };
    if (!o.env?.FF_KEEPER_RULE) delete e.FF_KEEPER_RULE;
    return execFileSync(powershell!, ['-NoProfile', '-NonInteractive', '-Command', script], { env: e, encoding: 'utf8' }).trim();
  };
  const ended = (out: string) => /ended=(.*)$/.exec(out)?.[1];

  // enforce (no rule set): the unlisted 785 ends with the daemon, the night's 781 is spared
  const live = withRecord(tmpDir('keeper-stop-'));
  let out = stop(live);
  assert.equal(ended(out), '749,785', out);
  assert.match(out, /long runs \(enforce, w7724\): keeper pid\(s\) 785 ended with the daemon/);
  // the way back: FF_KEEPER_RULE=warn spares both and names 785
  out = stop(live, { env: { FF_KEEPER_RULE: 'warn' } });
  assert.equal(ended(out), '749', out);
  assert.match(out, /long runs \(warn, w7687\): keeper pid\(s\) 785 spared/);
  // -Agents ends every keeper, as before
  assert.equal(ended(stop(live, { agents: true })), '749,781,785');

  // the long-runs folder there but not listable: warn, nothing but the daemon ends, and it says why
  out = stop(live, { pre: "function Get-ChildItem { throw 'Access to the path is denied.' }" });
  assert.equal(ended(out), '749', `an unreadable long-runs folder ends no keeper: ${out}`);
  assert.match(out, /long-runs folder could not be listed, so no keeper is ended/);
  assert.match(out, /long runs \(warn, w7687\): keeper pid\(s\) 781, 785 spared/);

  // review w7769: the deploy moved the daemon's folder during the night, and the records stayed in the old one. The keepers
  // name the old folder, so the new folder's stop spares them as not its own (review w7775) ...
  const old = withRecord(tmpDir('keeper-old-'));
  const oldRuns = path.join(old, 'long-runs');
  const moved = tmpDir('keeper-new-');
  out = stop(moved, { runs: oldRuns });
  assert.equal(ended(out), '749', `keepers of the old folder are not the new folder's to end: ${out}`);
  assert.match(out, /long runs \(w7724\): keeper pid\(s\) 781, 785 spared: no live record of this daemon names them/);
  // ... and a keeper naming this folder, with no long-runs folder there at all, falls back to warn
  out = stop(moved);
  assert.equal(ended(out), '749', `a daemon folder with no long-runs folder ends no keeper: ${out}`);
  assert.match(out, /781, 785 spared, though no live long-runs record names them \(no long-runs folder in the daemon folders/);
  // The install's own stop has the old folder among $FFDirs (head()), so the old folder's keepers are its own: it spares
  // the night and ends the unlisted one; then its carry (Move-FFKeeperRuns $F $FFDirs) moves the record across ...
  out = stop(moved, { runs: oldRuns, pre: `$FFDirs = @($F, ${win.psq(old)})` });
  assert.equal(ended(out), '749,785', out);
  out = stop(moved, { runs: oldRuns, pre: `Move-FFKeeperRuns $F @($F, ${win.psq(old)})` });
  assert.match(out, /carried lr-20261202T081341-96fa03\.json from/);
  assert.ok(fs.existsSync(path.join(moved, 'long-runs', 'lr-20261202T081341-96fa03.json')), 'the record is in the new folder');
  assert.ok(!fs.existsSync(path.join(old, 'long-runs', 'lr-20261202T081341-96fa03.json')), 'and no longer in the old one');
  // ... so the next stop, from the new folder alone, finds the night's record (781 listed, not named) and spares 785 as the
  // old folder's, never ending a night for want of a record
  assert.equal(ended(out), '749', out);
  assert.match(out, /keeper pid\(s\) 785 spared: no live record of this daemon names them/);
  // a keeper started from the new folder after the move is its own: unlisted, it ends
  out = stop(moved);
  assert.equal(ended(out), '749,785', out);
  // a record of the same name already in the new folder is kept
  fs.writeFileSync(path.join(old, 'long-runs', 'lr-20261202T081341-96fa03.json'), '{ "other": true }');
  out = stop(moved, { pre: `Move-FFKeeperRuns $F @($F, ${win.psq(old)})` });
  assert.doesNotMatch(out, /carried/);
  assert.equal(fs.readFileSync(path.join(moved, 'long-runs', 'lr-20261202T081341-96fa03.json'), 'utf8'), record);

  // review w7775 finding 1: a second FF Factory install on this PC (docs/worker-install.md, w14). Install A runs the night
  // (its record names 781) and an unlisted keeper 785, both naming A's long-runs folder. B, which has had long runs of its
  // own (an empty long-runs folder), is stopped: it ends neither, under enforce, and says why.
  const a = withRecord(tmpDir('keeper-a-'));
  const b = tmpDir('keeper-b-');
  fs.mkdirSync(path.join(b, 'long-runs'));
  out = stop(b, { runs: path.join(a, 'long-runs') });
  assert.equal(ended(out), '749', `B's stop ends none of A's keepers: ${out}`);
  assert.doesNotMatch(out, /enforce, w7724/);
  assert.match(out, /keeper pid\(s\) 781, 785 spared: no live record of this daemon names them, and they name no long-runs folder of this daemon/);
  // A's own stop still enforces on A's unlisted keeper, the folder named in another case and with a trailing slash
  assert.equal(ended(stop(a, { runs: path.join(a.toUpperCase(), 'long-runs') + '\\' })), '749,785');
  // a keeper started before w7724 names no folder: spared under enforce, and named
  const bare = procs.map((p) => ({ ...p, CommandLine: p.CommandLine.replace(`/*${KEEPER_RUNS_TAG}{RUNS}*/`, '') }));
  out = stop(a, { procs: bare });
  assert.equal(ended(out), '749', out);
  assert.match(out, /keeper pid\(s\) 785 spared: no live record of this daemon names them/);
  // w8185: with -Agents (a stop, an uninstall, a migrate) B still ends none of A's keepers, nor A one that names no folder;
  // A's own -Agents stop ends both of its own
  assert.equal(ended(stop(b, { runs: path.join(a, 'long-runs'), agents: true })), '749');
  assert.equal(ended(stop(a, { procs: bare, agents: true })), '749');
  assert.equal(ended(stop(a, { agents: true })), '749,781,785');
});

test('windows: the install carries the long runs\' records into its folder after the stop; a migrate\'s stop ends every keeper (-Agents), so it has no night to carry (w7724, review w7769)', () => {
  const s = win.installScript({ sid: 'S-1-5-21-1', home: 'C:\\Users\\u', config: '{}', node: 'C:\\node\\node.exe', flag: true, appDir: 'D:\\new\\daemon', previousAppDir: 'D:\\old\\daemon' });
  const stopAt = s.indexOf('$null = Stop-FFDaemon');
  const carryAt = s.indexOf('Move-FFKeeperRuns $F $FFDirs');
  assert.ok(stopAt > 0 && carryAt > stopAt, 'carried once the old daemon is stopped');
  assert.ok(carryAt < s.indexOf('function Move-Retry'), 'and before the code moves');
  assert.ok(s.includes("'D:\\old\\daemon'"), 'the previous folder is among $FFDirs');
  assert.match(stopOldScript('D:\\old\\daemon', 'FFDaemon'), /Stop-FFDaemon -Agents/);
  assert.match(stopByConfigScript('FFDaemon', ['D:\\old\\daemon\\app\\machine\\daemon.ts']), /Get-FFKillSet \$all \$marks @\(\) \$true\)/);
});

test('w8913: install and uninstall leave a logon task that runs another install\'s folder (BEAST, 2026-12-10)', () => {
  const install = win.installScript({ sid: SID, home: 'C:\\Users\\rydin', config: '{}', node: 'C:\\n\\node.exe', flag: false });
  // Refused before anything stops or moves.
  const guard = install.indexOf("$elsewhere = Get-FFTaskElsewhere 'FFFactoryDaemon' $FFDirs");
  assert.ok(guard > 0 && guard < install.indexOf('$null = Stop-FFDaemon') && guard < install.indexOf('Register-ScheduledTask'), 'the check comes first');
  assert.match(install, /if \(\$elsewhere\) \{ throw "the FFFactoryDaemon task on this computer runs \$elsewhere, another FF Factory install/);
  const uninstall = win.uninstallScript();
  assert.match(uninstall, /if \(\$elsewhere\) \{ "kept=the FFFactoryDaemon task runs \$elsewhere, another install's \(w8913\)" \} else \{ Unregister-ScheduledTask -TaskName 'FFFactoryDaemon'/);
  // A second install's own task name is checked by its own name.
  assert.match(win.installScript({ sid: SID, home: 'C:\\Users\\rydin', config: '{}', node: 'C:\\n\\node.exe', flag: false, appDir: 'E:\\work\\x\\daemon', service: { task: 'FFFactoryDaemon-x', only: true } }), /Get-FFTaskElsewhere 'FFFactoryDaemon-x' \$FFDirs/);
});

test('w8913 (real PowerShell): Get-FFTaskElsewhere names a task folder that is not one of ours, and only that', { skip: (process.platform !== 'win32' || !powershell) && 'Windows paths: Windows PowerShell only' }, () => {
  const run = (wd: string, dirs: string[]) =>
    execFileSync(powershell!, ['-NoProfile', '-NonInteractive', '-Command', `${win.TASK_OWNER_FN}\n$r = Get-FFTaskElsewhere 'FFFactoryDaemon' @(${dirs.map((d) => `'${d}'`).join(',')}) '${wd}' -Given\nif ($r) { 'other=' + $r } else { 'ours' }`], { encoding: 'utf8', windowsHide: true }).trim();
  // BEAST: the hub's task runs its worker root's daemon folder; the Wingman cell's deploy (default folder) must not take it.
  assert.equal(run('E:\\work\\daemon', ['C:\\Users\\rydin\\.ff-factory']), 'other=E:\\work\\daemon');
  // Its own folder, in another case or with a trailing backslash, or through %USERPROFILE%: ours.
  assert.equal(run('C:\\USERS\\rydin\\.ff-factory\\', ['C:\\Users\\rydin\\.ff-factory']), 'ours');
  assert.equal(run('%USERPROFILE%\\.ff-factory', [`${process.env.USERPROFILE ?? 'C:\\Users\\x'}\\.ff-factory`]), 'ours');
  // The previous deploy's folder (a move of app_dir) is ours too, and a task that names no folder is taken as ours.
  assert.equal(run('D:\\old\\.ff-factory', ['E:\\new', 'D:\\old\\.ff-factory']), 'ours');
  assert.equal(run('', ['E:\\new']), 'ours');
});

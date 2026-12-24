// w8413: LothLaptop runs no CI runner (lothsahn: "LothLaptop takes no build or test work. It shuts off (overheats) when our
// work runs on it"). The ban table, the stop script's shape, the daemon's look, and every start route in daemon.ts gated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CI_RUNNERS_ALLOWED, NO_CI_RUNNERS, NoCiRunners, SET_ASIDE, noCiRunnersWhy, noCiScript, parseNoCiOut, plainWinRoot } from './noCiRunners.ts';
import { RunnerAdopt } from './runnerAdopt.ts';
import { tmpDir } from '../server/testTmp.ts';

const onWindowsCi = process.platform === 'win32' && process.env.CI === 'true';

test('the ban: lothlaptop alone, with lothsahn\'s words; no other machine and no inherited key', () => {
  assert.deepEqual(Object.keys(NO_CI_RUNNERS), ['lothlaptop']);
  assert.match(noCiRunnersWhy('lothlaptop') ?? '', /lothsahn.*LothLaptop takes no build or test work.*w8413/);
  for (const m of ['lothdesktop', 'beast', 'biscuit', 'm3', 'm5', 'constructor', 'toString', '', undefined]) assert.equal(noCiRunnersWhy(m), undefined, String(m));
  assert.equal(RunnerAdopt.offered('lothlaptop'), false);
});

test('the script takes only a plain drive-letter root', () => {
  assert.equal(plainWinRoot('V:/ffw/'), 'V:\\ffw');
  assert.equal(plainWinRoot('D:\\work\\ffw'), 'D:\\work\\ffw');
  for (const bad of ["V:\\ffw'; calc", 'V:\\ff\u2019w', '\\\\server\\share', 'ffw', 'V:\\ffw$(x)']) {
    assert.equal(plainWinRoot(bad), undefined, bad);
    assert.throws(() => noCiScript(bad), /not a plain worker root/);
  }
});

test('the script ends listeners and sets registrations aside, reports tasks without changing them, and deletes nothing', () => {
  const s = noCiScript('V:\\ffw');
  assert.match(s, /\$root = 'V:\\ffw'/);
  assert.match(s, /"task-left/);
  // w8413 fourth review: a task is never changed (Task Scheduler keeps it on C:); a self-updated runner's bin.<version> is a runner's folder
  assert.doesNotMatch(s, /(Disable|Set)-ScheduledTask|schtasks/i);
  assert.ok(s.includes("-notmatch '^bin(\\.[\\d.]+)?$'"), 'bin or bin.<version>');
  assert.match(s, /Get-Process -Name Runner\.Listener,Runner\.Worker/);
  assert.match(s, /Stop-Process -Id \$p\.Id -Force/);
  assert.match(s, /Move-Item -LiteralPath \$f -Destination \$to/);
  assert.match(s, /'\.runner','\.credentials','\.credentials_rsaparams','\.runner_migrated','\.credentials_migrated'/);
  // an operations runner (FF Factory's deploys) is never touched: its folder is never a runner's, and a task whose action
  // names it (in Arguments: conhost ... cd /d <folder> && run.cmd) is skipped before any other match
  assert.match(s, /\$mark = 'ff-ops-runner'/);
  assert.match(s, /if \(IsOps \$c\.FullName\) \{ \[void\]\$ops\.Add/);
  assert.match(s, /if \(IsOps \$d\) \{ \[void\]\$ops\.Add\(\$d\); continue \}/);
  assert.ok(s.indexOf('foreach ($d in $ops)') < s.indexOf('foreach ($d in $dirs) { if ((Under $d) -and -not (Allowed $d) -and ($a -match'), 'ops skip before the match');
  // w8413 third review: a job's children go too (the whole tree), workers before listeners; only folders under the root are
  // touched (a process or a task outside the install folder is only reported)
  assert.match(s, /& taskkill\.exe \/PID \$p\.Id \/T \/F/);
  assert.match(s, /Sort-Object \{ if \(\$_\.p\.Name -eq 'Runner\.Worker'\) \{ 0 \} else \{ 1 \} \}/);
  assert.match(s, /if \(-not \(Under \$q\.d\) -or \(Allowed \$q\.d\) -or \(Spared \$q\.d\)\) \{ continue \}/);
  assert.match(s, /\$hit = \(\$a -match \[regex\]::Escape\(\$root \+ '\\'\)\) -and/);
  assert.ok(s.indexOf('taskkill.exe') < s.indexOf('Stop-Process'), 'Stop-Process only where taskkill fails');
  // a listener counts only from <folder>\bin with run.cmd beside bin; registrations renamed only under the root
  assert.match(s, /\(Split-Path \$bin -Leaf\) -notmatch '[^']*' -or -not \(Test-Path -LiteralPath \(Join-Path \$d 'run\.cmd'\)\)/);
  assert.match(s, /if \(-not \(Under \$d\)\) \{ "outside/);
  // the sandboxes walk never follows a junction or symlink and stops 4 folders down
  assert.equal(s.match(/ReparsePoint\) \{ continue \}/g)?.length, 2);
  assert.match(s, /\$w\.n -lt 3/);
  assert.doesNotMatch(s, /-Recurse/);
  // tasks it cannot list are said, not silenced
  assert.match(s, /Get-ScheduledTask -ErrorAction SilentlyContinue -ErrorVariable te\); if \(\$te\) \{ "tasks-failed/);
  // nothing removed, unregistered or deleted; no task started
  for (const no of [/Remove-Item/i, /Unregister-ScheduledTask/i, /schtasks[^\n]*\/delete/i, /Start-ScheduledTask/i, /Enable-ScheduledTask/i, /config\.cmd/i]) assert.doesNotMatch(s, no);
  // the files-only form looks at no process and no task
  const f = noCiScript('V:\\ffw', { filesOnly: true });
  assert.doesNotMatch(f, /Get-Process|Get-ScheduledTask/);
  assert.match(f, /Move-Item/);
});

test('parseNoCiOut reads what the script did', () => {
  const out = [
    'task-left\t\\ffu-lothlaptop-1',
    'stopped\tRunner.Listener\t4101\tV:\\ffw\\ffu-runners\\ffu-lothlaptop-1',
    'set-aside\tV:\\ffw\\ffu-runners\\ffu-lothlaptop-1\\.runner\tV:\\ffw\\ffu-runners\\ffu-lothlaptop-1\\.runner.no-ci-w8413-20261205100000',
    'stop-failed\tRunner.Worker\t4102\tAccess is denied',
    'unseen\t1',
    'tasks-failed\tAccess is denied',
    'outside\tC:\\actions-runner',
    'runners\t4',
  ].join('\r\n');
  const look = parseNoCiOut(out);
  assert.equal(look.runners, 4);
  assert.deepEqual(look.did, [
    'ended Runner.Listener 4101 in V:\\ffw\\ffu-runners\\ffu-lothlaptop-1',
    `set V:\\ffw\\ffu-runners\\ffu-lothlaptop-1\\.runner aside as V:\\ffw\\ffu-runners\\ffu-lothlaptop-1\\.runner${SET_ASIDE}-20261205100000`,
  ]);
  assert.deepEqual(look.failed, ['Runner.Worker 4102 Access is denied']);
  assert.equal(look.blind.length, 4);
  assert.match(look.blind.shift()!, /^scheduled task \\ffu-lothlaptop-1 starts a runner: left enabled/);
  assert.match(look.blind[0], /^1 Runner\.Listener or Runner\.Worker process\(es\) whose folder this daemon cannot see/);
  assert.match(look.blind[1], /could not list the scheduled tasks: Access is denied/);
  assert.match(look.blind[2], /C:\\actions-runner is outside the worker root: its listener left running/);
});

test('the look: runs only on a banned Windows machine, says what it did, says an idle look once', async () => {
  const lines: string[] = [];
  const scripts: string[] = [];
  let out = 'task-left\t\\ffu-lothlaptop-3\nstopped\tRunner.Listener\t9\tV:\\ffw\\ffu-runners\\ffu-lothlaptop-3\nruns\nrunners\t4\n';
  const mk = (machine: string, platform: NodeJS.Platform, root: string | undefined) =>
    new NoCiRunners({ machine, platform, root, log: (l) => lines.push(l), powershell: async (s) => (scripts.push(s), { code: 0, out, err: '' }) });
  // another machine: nothing run, nothing said
  assert.equal(await mk('lothdesktop', 'win32', 'V:\\ffw').tick(), undefined);
  assert.deepEqual([scripts, lines], [[], []]);
  // lothlaptop on a root the script refuses, or not on Windows: nothing run, said once
  const odd = mk('lothlaptop', 'win32', '\\\\x\\y');
  await odd.tick();
  await odd.tick();
  assert.equal(scripts.length, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^no ci runners: lothlaptop runs no CI runner .*not a plain path/);
  lines.length = 0;
  const n = mk('lothlaptop', 'win32', 'V:/ffw');
  assert.equal(n.on, true);
  const look = await n.tick();
  assert.equal(scripts.length, 1);
  assert.equal(look?.runners, 4);
  assert.match(lines[0], /^no ci runners: ended Runner\.Listener 9 in V:\\ffw\\ffu-runners\\ffu-lothlaptop-3/);
  assert.match(lines[1], /^no ci runners: scheduled task \\ffu-lothlaptop-3 starts a runner: left enabled/);
  // an idle look is said once, not every 10 minutes
  out = 'runners\t4\n';
  lines.length = 0;
  await n.tick();
  await n.tick();
  assert.equal(lines.length, 1);
  // w9541: lothlaptop's four are allowed all the same, and the idle line says so
  assert.match(lines[0], /it runs ffu-lothlaptop-1 and .*ffu-lothlaptop-4 all the same .*4 runner folder\(s\) here, the others can neither start nor connect$/);
  // a failure or a blind spot is said once while it lasts, and the idle line does not claim more than it saw
  out = 'stop-failed\tRunner.Worker\t5\tAccess is denied\nunseen\t1\nrunners\t4\n';
  lines.length = 0;
  await n.tick();
  await n.tick();
  assert.deepEqual(lines.map((l) => l.replace(/ .*/, '')), ['no', 'no']);
  assert.match(lines[0], /could not: Runner\.Worker 5 Access is denied/);
  assert.match(lines[1], /1 Runner\.Listener or Runner\.Worker process\(es\)/);
  out = 'unseen\t1\nrunners\t4\n';
  lines.length = 0;
  await n.tick();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /those under the worker root can neither start nor connect \(see the lines above/);
});

test('the look: a failing script is said once per distinct failure and never throws', async () => {
  const lines: string[] = [];
  const n = new NoCiRunners({ machine: 'lothlaptop', platform: 'win32', root: 'V:\\ffw', log: (l) => lines.push(l), powershell: async () => ({ code: 1, out: '', err: 'boom' }) });
  await n.tick();
  await n.tick();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /the look failed: boom/);
  const t = new NoCiRunners({ machine: 'lothlaptop', platform: 'win32', root: 'V:\\ffw', log: (l) => lines.push(l), powershell: async () => { throw new Error('no powershell'); } });
  assert.equal(await t.tick(), undefined);
  assert.match(lines.at(-1) ?? '', /the look failed: no powershell/);
});

test('daemon.ts: every runner start route and the look are gated by the ban (w8413)', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'daemon.ts'), 'utf8');
  // LoadGate's start after a hold
  assert.match(src, /start: async \(root: string\) => \{\s*\/\/ w8413[^\n]*\n[^\n]*\n\s*const noCi = noCiRunnersWhy\(cfg\.id\);\s*if \(noCi\) return `not started: /);
  // RunnerEnv's restart and revive
  assert.match(src, /held: \(r\) => \{\s*\/\/ w8413[^\n]*\n\s*if \(noCiRunnersWhy\(cfg\.id\)\) return true;/);
  // RunnerPlace and RunnerStart: off
  assert.equal(src.match(/if \(noCiRunnersWhy\(cfg\.id\)\) return 'off';/g)?.length, 2);
  // RunnerPlace: nor a move under way
  assert.match(src, /never: \(\) => noCiRunnersWhy\(cfg\.id\),/);
  // the host guard's start after a grow
  assert.match(src, /deferRunners: \(roots: string\[\]\) => \{\s*const noCi = noCiRunnersWhy\(this\.cfg\.id\);\s*return noCi \? `this machine runs no CI runner/);
  assert.match(src, /held: \(\) => !!this\.loadGate\.state\(\)\.hold \|\| !!noCiRunnersWhy\(cfg\.id\)/, "RunnerUnits (Linux) restarts none for its hook");
  // RunnerAdopt is built only when offered (offered is false for a banned machine)
  assert.match(src, /RunnerAdopt\.offered\(cfg\.id\)\) \{\s*this\.runnerAdopter = new RunnerAdopt/);
  // the look on its timers
  assert.match(src, /if \((?:real|machineReal) && noCiRunnersWhy\(cfg\.id\)\) \{\s*this\.noCiRunners = new NoCiRunners/);
  assert.match(src, /(?:timer |timerFn\(')noCiRunners\.first[\s\S]{0,200}(?:timer |timerFn\(')noCiRunners\.tick/);
});

test('windows: the script parses, and its files-only form sets a runner\'s registration aside', { skip: !onWindowsCi && 'Windows CI only' }, (t) => {
  const root = fs.realpathSync.native(tmpDir('noci-', t));
  const parse = (script: string) =>
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$e = $null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$e); $e.Count'], { input: script, encoding: 'utf8' }).trim();
  assert.equal(parse(noCiScript(root)), '0');
  // w9541: the form with allowed runners (restore, caps, start, counters) parses too
  assert.equal(parse(noCiScript(root, { allow: CI_RUNNERS_ALLOWED.lothlaptop })), '0');
  const dir = path.join(root, 'ffu-runners', 'ffu-wintest');
  const deep = path.join(root, 'sandboxes', 'a', 'b', 'c', 'ffu-runners', 'ffu-deep');
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, '.runner_migrated'), '{}');
  const ops = path.join(root, 'ffu-runners', 'ffu-ops');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(ops, { recursive: true });
  for (const f of ['.runner', '.credentials']) {
    fs.writeFileSync(path.join(dir, f), '{}');
    fs.writeFileSync(path.join(ops, f), '{}');
  }
  fs.writeFileSync(path.join(ops, 'ff-ops-runner'), '');
  // actions/runner writes its registration files Hidden: they are set aside all the same
  for (const f of [path.join(dir, '.runner'), path.join(deep, '.runner_migrated')]) execFileSync('attrib.exe', ['+h', f]);
  // five folders below sandboxes is past the walk: left alone
  const five = path.join(root, 'sandboxes', 'a', 'b', 'c', 'd', 'ffu-runners', 'ffu-five');
  fs.mkdirSync(five, { recursive: true });
  fs.writeFileSync(path.join(five, '.runner'), '{}');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', noCiScript(root, { filesOnly: true })], { encoding: 'utf8' });
  const look = parseNoCiOut(out);
  assert.equal(look.runners, 2, out);
  assert.equal(look.did.length, 3, out);
  assert.equal(look.failed.length, 0, out);
  // a runner four folders below sandboxes, registered by a migrated file alone, is found and set aside
  assert.deepEqual(fs.readdirSync(deep), [`.runner_migrated${SET_ASIDE}`]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`.credentials${SET_ASIDE}`, `.runner${SET_ASIDE}`]);
  assert.deepEqual(fs.readdirSync(ops).sort(), ['.credentials', '.runner', 'ff-ops-runner']);
  assert.deepEqual(fs.readdirSync(five), ['.runner']);
  // a second set-aside of a re-registered runner keeps the first
  fs.writeFileSync(path.join(dir, '.runner'), '{}');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', noCiScript(root, { filesOnly: true })], { encoding: 'utf8' });
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith(`.runner${SET_ASIDE}`)).length, 2);
});

test('w8413 review: the ban ignores id case; the walk is a queue; registrations are set aside before any listener is ended', () => {
  assert.equal(noCiRunnersWhy('LothLaptop'), noCiRunnersWhy('lothlaptop'));
  assert.ok(noCiRunnersWhy('LOTHLAPTOP'));
  const s = noCiScript('V:\\ffw');
  assert.match(s, /Generic\.Queue\[object\]/);
  assert.doesNotMatch(s, /Select-Object -Skip/, 'no whole-queue copy per step');
  assert.ok(s.indexOf('Move-Item') < s.indexOf('Stop-Process'), 'a listener that relaunches finds no registration');
  assert.ok(s.indexOf('Stop-Process') < s.indexOf('Get-ScheduledTask'), 'tasks last: a hung Task Scheduler never blocks the set-aside or the kill');
  assert.doesNotMatch(s, /Get-ScheduledTask -ErrorAction Stop/, 'one unreadable task never hides the rest');
});

// w9541: lothsahn, 2026-12-17: "Actually turn on all 4". LothLaptop stays in NO_CI_RUNNERS (no adopt, place, start entry or
// revive), but the look puts its four runners' registrations back, keeps the build caps in their .env, starts each through its
// own scheduled task, and logs the heat and headroom.
test('w9541: the allowed runners on lothlaptop, their caps, and no other machine', async () => {
  const { CI_RUNNERS_ALLOWED, ciRunnersAllowed, lookEveryMs, LOOK_EVERY_MS, LOOK_ALLOWED_EVERY_MS } = await import('./noCiRunners.ts');
  assert.deepEqual(Object.keys(CI_RUNNERS_ALLOWED), ['lothlaptop']);
  const a = ciRunnersAllowed('LothLaptop');
  assert.deepEqual(a?.runners, ['ffu-lothlaptop-1', 'ffu-lothlaptop-2', 'ffu-lothlaptop-3', 'ffu-lothlaptop-4']);
  assert.match(a?.why ?? '', /lothsahn.*turn on all 4.*w9541/);
  assert.deepEqual(Object.fromEntries(a!.env), { FFU_BUILD_SLOTS: '4', FFU_BUILD_JOBS: '16', CARGO_BUILD_JOBS: '16', RUST_TEST_THREADS: '32' });
  for (const m of ['lothdesktop', 'beast', 'biscuit', 'constructor', '', undefined]) assert.equal(ciRunnersAllowed(m), undefined, String(m));
  assert.equal(lookEveryMs('lothlaptop'), LOOK_ALLOWED_EVERY_MS);
  assert.equal(lookEveryMs('beast'), LOOK_EVERY_MS);
  // every other route stays off there
  assert.ok(noCiRunnersWhy('lothlaptop'));
  assert.equal(RunnerAdopt.offered('lothlaptop'), false);
});

test('w9541: the script spares, restores, caps and starts only the allowed runners, and refuses odd names', () => {
  const allow = { runners: ['ffu-lothlaptop-3'], env: [['FFU_BUILD_SLOTS', '1']] as [string, string][], why: 'x' };
  const s = noCiScript('V:\\ffw', { allow });
  assert.match(s, /\[void\]\$allow\.Add\('ffu-lothlaptop-3'\)/);
  assert.match(s, /Move-Item -LiteralPath \$from -Destination \$f/);
  assert.match(s, /\$want = @\('FFU_BUILD_SLOTS=1'\)/);
  assert.match(s, /if \(-not \(Under \$q\.d\) -or \(Allowed \$q\.d\) -or \(Spared \$q\.d\)\) \{ continue \}/, 'an allowed listener is never ended');
  assert.match(s, /Start-ScheduledTask -TaskPath \$t\.TaskPath -TaskName \$t\.TaskName/);
  assert.ok(s.indexOf('foreach ($d in $ops)') < s.indexOf('foreach ($d in $dirs) { if ((Allowed $d) -and ($a -match'), 'ops skip before the allowed match');
  assert.doesNotMatch(s, /(Disable|Set|Register|Unregister)-ScheduledTask|schtasks|Remove-Item/i);
  assert.match(s, /Thermal Zone Information\(\*\)\\Temperature/);
  // the set-aside of the others comes after the allowed runner's branch, which ends in continue
  assert.ok(s.indexOf('if (Allowed $d) {') < s.indexOf("$to = $f + '.no-ci-w8413'"));
  // no allow: no counters, no start
  const plain = noCiScript('V:\\ffw');
  assert.doesNotMatch(plain, /Get-Counter|Start-ScheduledTask|\$allow\.Add/);
  assert.throws(() => noCiScript('V:\\ffw', { allow: { ...allow, runners: ["x'; calc"] } }), /not a plain runner name/);
  assert.throws(() => noCiScript('V:\\ffw', { allow: { ...allow, env: [['A', "1'; calc"]] } }), /not a plain \.env line/);
});

test('w9541: the look says what it put back and started, and logs the heat', async () => {
  const { healthLine } = await import('./noCiRunners.ts');
  const lines: string[] = [];
  const scripts: string[] = [];
  const out = [
    'restored\tV:\\ffw\\ffu-runners\\ffu-lothlaptop-3\\.runner.no-ci-w8413\tV:\\ffw\\ffu-runners\\ffu-lothlaptop-3\\.runner',
    'env\tV:\\ffw\\ffu-runners\\ffu-lothlaptop-3\tFFU_BUILD_SLOTS=1',
    'started\tV:\\ffw\\ffu-runners\\ffu-lothlaptop-3\t\\ffu-lothlaptop-3',
    'health\t\\\\lothlaptop\\thermal zone information(\\_tz.tz01)\\temperature\t355.2',
    'health\t\\\\lothlaptop\\thermal zone information(\\_tz.tz01)\\% passive limit\t100',
    'health\t\\\\lothlaptop\\thermal zone information(\\_tz.tz01)\\throttle reasons\t0',
    'health\t\\\\lothlaptop\\processor(_total)\\% processor time\t41.6',
    'health\t\\\\lothlaptop\\memory\\available mbytes\t70000',
    'runners\t4',
  ].join('\n');
  const n = new NoCiRunners({ machine: 'lothlaptop', platform: 'win32', root: 'V:\\ffw', log: (l) => lines.push(l), powershell: async (s) => (scripts.push(s), { code: 0, out, err: '' }) });
  const look = await n.tick();
  assert.match(scripts[0], /\$allow\.Add\('ffu-lothlaptop-4'\)/);
  assert.equal(look?.health.length, 5);
  assert.ok(lines.some((l) => /put .*\.runner\.no-ci-w8413 back as .*\.runner \(an allowed runner\)/.test(l)));
  assert.ok(lines.some((l) => /started .*ffu-lothlaptop-3 through its task/.test(l)));
  const h = lines.find((l) => l.startsWith('no ci runners: health: ')) ?? '';
  assert.match(h, /tz01 82\.1 °C passive 100% throttle 0, CPU 42%, 68\.4 GB memory free/);
  assert.equal(healthLine([]), 'no counters');
});

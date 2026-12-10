// w7248: the baseline runner (lothsahn: "a small root/SYSTEM baseline runner on every OS, installed once, that fetches
// ff-factory main itself and takes no input from workers"), warn only; w7327 adds enforce on Windows. The pure parts
// everywhere; the runner itself run for real against a local server standing in for GitHub: the PowerShell runner on
// Windows (warn, and enforce with a stub baselineEnforce.ts and a zip of this test's own node), the sh runner on Linux and macOS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { checkSteps, type CheckContext } from './elevatedCheck.ts';
import { ELEVATED_CODE } from './elevatedRoute.ts';
import { BASELINE_FAILED_LINE, baselineStep, runElevatedSteps } from './elevatedRun.ts';
import { AGENT_NODE } from '../../server/agentNodePin.ts';
import { BASELINE_STEP_SRC, baselineClearCodePs, MACHINE_RE, NODE_PIN_RE, RUNNER_PS1_SRC, RUNNER_SH_SRC, baselineDir, baselineLine, baselineFolderPs, baselineFolderVerdict, baselineOldStatusWait, readOldStatusSeen, writeOldStatusSeen, type BaselineStatus, type OldStatusSeen, baselineRunnerDrift, baselineRunnerState, baselineStatusFresh, BASELINE_FETCH_FAILED, BaselineUnreadable, baselineReadPresent, readBaselineStatus, BASELINE_STATUS_MAX_AGE_MS, localRunnerMode, localRunnerModeOf, baselineStepArgs, baselineTaskXml, lowerMode, parseBaselineStatus, repoMode, runnerConf, runnerFile, KEEP_ENFORCE_RUNNER, KEEP_STATUS_MAX_AGE_MS, enforceKeepsRunner, fetchedRunnerName, runsFromFetched } from './baselineRunner.ts';
import { READ_LOG_TASK_SDDL } from './readLogTask.ts';
import { helperHealDecision } from './helperAsks.ts';

const REPO_CONF = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'deploy', 'baseline-runner.conf'), 'utf8');

test('w7248: the repo\'s mode for a machine: its own line, else the default, else off; anything unknown is off', () => {
  // w7327: enforce on LothDesktop, then BEAST after a clean day there, on lothsahn's go; every other machine stays warn until its own PR
  for (const on of ['lothdesktop', 'beast']) assert.equal(repoMode(REPO_CONF, on), 'enforce', on);
  for (const other of ['biscuit', 'm3', 'm5', 'lothlaptop', 'ffbox']) assert.equal(repoMode(REPO_CONF, other), 'warn', other);
  assert.doesNotMatch(REPO_CONF, /^default\s+enforce\s*$/m, 'enforce is never the default');
  assert.deepEqual(REPO_CONF.match(/^machine[ \t]+\S+[ \t]+enforce(?=[ \t\r]*$)/gm), ['machine lothdesktop enforce', 'machine beast enforce'], 'only these machines, each added in its own PR on lothsahn\'s go');
  // the way back with nobody at the machine is one line appended at main (the last line for a machine wins), or `all off`
  assert.equal(repoMode(`${REPO_CONF}machine lothdesktop off\n`, 'lothdesktop'), 'off');
  assert.equal(repoMode(`${REPO_CONF}machine lothdesktop warn\n`, 'lothdesktop'), 'warn');
  assert.equal(repoMode(`${REPO_CONF}all off\n`, 'lothdesktop'), 'off');
  assert.equal(repoMode(`${REPO_CONF}machine beast off\n`, 'beast'), 'off');
  assert.equal(repoMode(`${REPO_CONF}all off\n`, 'beast'), 'off');
  const t = 'default warn\nmachine m5 off\nmachine biscuit enforce\nmachine beast bogus\n';
  assert.equal(repoMode(t, 'm5'), 'off');
  assert.equal(repoMode(t, 'biscuit'), 'enforce');
  assert.equal(repoMode(t, 'beast'), 'off', 'an unknown mode is off');
  assert.equal(repoMode(t, 'other'), 'warn');
  assert.equal(repoMode('# nothing\n', 'x'), 'off');
  assert.equal(repoMode(undefined, 'x'), 'off', 'no file (a 404) is off');
  assert.equal(repoMode('default warn\r\nmachine m5 off\r\n', 'm5'), 'off', 'CRLF lines');
  assert.equal(repoMode('machine m5 off\nmachine m5 warn\n', 'm5'), 'warn', 'the last line wins');
  assert.equal(lowerMode('warn', 'enforce'), 'warn');
  assert.equal(lowerMode('enforce', 'off'), 'off');
  assert.equal(lowerMode('enforce', 'enforce'), 'enforce');
  // w7327 (review w7275 N2): `all <mode>` caps every machine, whatever name its runner has
  const all = 'default enforce\nmachine lothdesktop enforce\nall off\n';
  for (const name of ['lothdesktop', 'other', 'renamed-by-a-worker']) assert.equal(repoMode(all, name), 'off', name);
  assert.equal(repoMode('machine m5 enforce\nall warn\n', 'm5'), 'warn');
  assert.equal(repoMode('machine m5 off\nall enforce\n', 'm5'), 'off', 'all never raises a machine');
  assert.equal(repoMode('default enforce\nall bogus\n', 'x'), 'off', 'an unknown cap is off');
});

test('w7248: runner.conf keeps the mode set at the machine (a new one is warn) and takes only a plain machine name', () => {
  assert.match(runnerConf('lothdesktop'), /^machine=lothdesktop\nmode=warn\n/m);
  assert.match(runnerConf('m5', 'machine=m5\nmode=off\n'), /^mode=off$/m, 'an administrator\'s off stays off');
  assert.match(runnerConf('m5', 'mode=enforce\r\n'), /^mode=enforce$/m);
  assert.match(runnerConf('m5', 'mode=yes\n'), /^mode=warn$/m);
  // w7327 (review w7275 N2): a machine that has a name keeps it; the name given (root.json's) names only a new runner
  assert.match(runnerConf('renamed', 'machine=lothdesktop\nmode=warn\n'), /^machine=lothdesktop$/m);
  assert.match(runnerConf('m5', 'machine=Bad Name\nmode=warn\n'), /^machine=m5$/m, 'a name the runner would not take is replaced');
  for (const bad of ['', 'LothDesktop', '-x', 'a b', 'a\nmode=enforce', 'a'.repeat(64)]) assert.throws(() => runnerConf(bad), /not a machine name/, bad);
  assert.ok(MACHINE_RE.test('a'.repeat(63)));
});

test('w7248: the task runs the runner as SYSTEM at boot and hourly, one at a time, with the read log task\'s rights and no argument a worker gives', () => {
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const runner = 'C:\\ProgramData\\FFFactoryBaseline\\runner-0123456789ab.ps1';
  const x = baselineTaskXml(ps, runner);
  assert.match(x, /<UserId>S-1-5-18<\/UserId>/);
  assert.match(x, /<BootTrigger>\s*<Enabled>true<\/Enabled>\s*<Delay>PT5M<\/Delay>/);
  assert.match(x, /<Interval>PT1H<\/Interval>/);
  assert.match(x, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(x, /<ExecutionTimeLimit>PT1H<\/ExecutionTimeLimit>/);
  assert.ok(x.includes(`<SecurityDescriptor>${READ_LOG_TASK_SDDL}</SecurityDescriptor>`));
  assert.ok(x.includes(`<Arguments>-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${runner}"</Arguments>`));
  assert.doesNotMatch(x, /-Dir|-TestBase/, 'the installed task gives no test argument');
  assert.throws(() => baselineTaskXml('powershell.exe', runner), /full path/);
  assert.throws(() => baselineTaskXml(ps, 'C:\\Users\\x\\runner.ps1'), /runner-<hash>/);
  assert.throws(() => baselineTaskXml(ps, 'C:\\ProgramData\\x" -Command "calc\\runner-0123456789ab.ps1'), /runner-<hash>/);
});

test('w7248: the runner\'s name carries its own SHA-256; the sudo step takes the runner on stdin with its hash and a fixed /bin/sh', () => {
  for (const [p, src, ext] of [['win32', RUNNER_PS1_SRC, 'ps1'], ['linux', RUNNER_SH_SRC, 'sh'], ['darwin', RUNNER_SH_SRC, 'sh']] as const) {
    const r = runnerFile(p);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
    assert.equal(r.sha, sha);
    assert.equal(r.name, `runner-${sha.slice(0, 12)}.${ext}`);
  }
  const sha = 'a'.repeat(64);
  const a = baselineStepArgs('add', { machine: 'biscuit', sha }, 'SCRIPT');
  assert.deepEqual(a, ['--', '/bin/sh', '-c', 'SCRIPT', 'ffw-baseline-step', 'add', 'biscuit', sha]);
  assert.deepEqual(baselineStepArgs('remove', {}, 'SCRIPT'), ['--', '/bin/sh', '-c', 'SCRIPT', 'ffw-baseline-step', 'remove']);
  assert.throws(() => baselineStepArgs('add', { machine: 'Bad Name', sha }, 'S'), /not a machine name/);
  assert.throws(() => baselineStepArgs('add', { machine: 'm5', sha: 'xyz' }, 'S'), /SHA-256/);
  assert.equal(baselineStepArgs('add', { machine: 'm5', sha })[3], fs.readFileSync(BASELINE_STEP_SRC, 'utf8'), 'the step is this code\'s own file');
  assert.equal(baselineDir('linux'), '/usr/local/libexec/ffw-baseline');
  assert.equal(baselineDir('darwin'), '/Library/Application Support/FFFactoryBaseline');
  assert.equal(baselineDir('win32', 'C:\\ProgramData'), 'C:\\ProgramData\\FFFactoryBaseline');
  assert.equal(baselineDir('win32'), undefined);
});

test('w7248: the runner is current only when its unit (or the Windows runner.conf) is there and names this install\'s runner', () => {
  const name = 'runner-0123456789ab.sh';
  const dir = '/usr/local/libexec/ffw-baseline';
  const files = new Map<string, string>();
  const read = (p: string) => files.get(p);
  const exists = (p: string) => files.has(p);
  assert.equal(baselineRunnerState('linux', dir, name, read, exists), 'missing');
  files.set('/etc/systemd/system/ffw-baseline.service', `ExecStart=/bin/sh ${dir}/runner-ffffffffffff.sh --run\n`);
  assert.equal(baselineRunnerState('linux', dir, name, read, exists), 'stale');
  files.set(`${dir}/${name}`, '');
  assert.equal(baselineRunnerState('linux', dir, name, read, exists), 'stale', 'the unit runs another runner');
  files.set('/etc/systemd/system/ffw-baseline.service', `ExecStart=/bin/sh ${dir}/${name} --run\n`);
  assert.equal(baselineRunnerState('linux', dir, name, read, exists), 'current');
  const wd = 'C:\\ProgramData\\FFFactoryBaseline';
  const w = new Set<string>();
  assert.equal(baselineRunnerState('win32', wd, 'runner-0123456789ab.ps1', () => undefined, (p) => w.has(p)), 'missing');
  w.add(`${wd}\\runner.conf`);
  assert.equal(baselineRunnerState('win32', wd, 'runner-0123456789ab.ps1', () => undefined, (p) => w.has(p)), 'stale');
  w.add(`${wd}\\runner-0123456789ab.ps1`);
  assert.equal(baselineRunnerState('win32', wd, 'runner-0123456789ab.ps1', () => undefined, (p) => w.has(p)), 'current');
  assert.equal(baselineRunnerState('win32', undefined, 'x'), 'missing');
});

test('w7327: a Windows runner that is not this install\'s is drift the update asks for, named by the runner it would place, unless runner.conf caps it at enforce or off', () => {
  const wd = 'C:\\ProgramData\\FFFactoryBaseline';
  const conf = (mode?: string) => (p: string) => (p === `${wd}\\runner.conf` && mode !== undefined ? `# x\nmachine=lothdesktop\nmode=${mode}\n` : undefined);
  assert.equal(localRunnerMode(wd, conf('warn')), 'warn');
  assert.equal(localRunnerMode(wd, conf('enforce')), 'enforce');
  assert.equal(localRunnerMode(wd, conf('loud')), 'off', 'review w7353: the runner takes any other word as off');
  assert.equal(localRunnerMode(wd, conf()), undefined, 'no runner.conf');
  assert.equal(localRunnerMode(undefined, conf('warn')), undefined);
  assert.equal(localRunnerModeOf('machine=x\r\nmode= Enforce \r\n'), 'enforce', 'review w7353: trimmed, any case, as the runner reads it');
  assert.equal(localRunnerModeOf('\uFEFFmode=warn\nmode=enforce\n'), 'warn', 'the first mode= line');
  assert.equal(localRunnerModeOf(' mode=enforce\n'), 'off', 'a line that does not start mode= is not read, as in the runner');
  assert.equal(localRunnerModeOf('machine=x\n'), 'off', 'no mode= line: the runner runs nothing');
  const name = 'runner-0123456789ab.ps1';
  const now = Date.parse('2026-12-01T05:00:00Z');
  const st = (effective: string, at = '2026-12-01T04:17:01Z') => parseBaselineStatus(`at=${at}\nos=windows\nmachine=lothdesktop\nsha=${'a'.repeat(40)}\nlocal=enforce\nrepo=enforce\neffective=${effective}\nresult=x\n`);
  assert.equal(baselineRunnerDrift('current', 'warn', name), undefined);
  assert.equal(baselineRunnerDrift('stale', 'warn', name), `baselineRunner stale ${name}`, 'LothDesktop, 2026-12-01: a warn runner from before w7327');
  assert.equal(baselineRunnerDrift('missing', undefined, name), `baselineRunner missing ${name}`, 'review w7348: named, so a declined prompt is asked again for the next runner');
  assert.equal(baselineRunnerDrift('stale', undefined, name), `baselineRunner stale ${name}`, 'an unreadable runner.conf still asks');
  assert.equal(baselineRunnerDrift('stale', 'enforce', name), undefined, 'enforce with no status yet replaces itself with main\'s; the update\'s older code would undo it');
  assert.equal(baselineRunnerDrift('missing', 'off', name), undefined, 'a person set it off');
  assert.equal(baselineRunnerDrift('stale', 'enforce', name, st('enforce'), now), undefined, 'effective enforce: it replaces itself');
  assert.equal(baselineRunnerDrift('stale', 'enforce', name, st('warn'), now), `baselineRunner stale ${name}`, 'review w7348: main caps it at warn, so it never replaces itself');
  assert.equal(baselineRunnerDrift('stale', 'enforce', name, st('off'), now), `baselineRunner stale ${name}`, 'main caps it at off (its kill switch): still placed, for when it is back on');
  assert.equal(baselineRunnerDrift('stale', 'warn', name, st('warn'), now), `baselineRunner stale ${name}`);
  assert.equal(baselineRunnerDrift('stale', 'enforce', name, st('enforce', '2026-11-01T04:17:01Z'), now), `baselineRunner stale ${name}`, 'review w7353: a month-old enforce status is a runner that stopped, not one replacing itself');
  assert.equal(baselineRunnerDrift('stale', 'enforce', name, st('enforce', '2026-12-01T06:17:01Z'), now), `baselineRunner stale ${name}`, 'a status from the future is not believed');
  const failed = parseBaselineStatus(`at=2026-12-01T04:17:01Z\nos=windows\nmachine=lothdesktop\nsha=\nlocal=enforce\nrepo=\neffective=off\nresult=failed: could not read main's commit from https://api.github.com: timed out\n`);
  assert.equal(baselineRunnerDrift('stale', 'enforce', name, failed, now), undefined, 'review w7353 (03d3781a P3-2b): an hour whose fetch failed writes effective=off, which is no cap: no extra prompt');
  const stuck = parseBaselineStatus(`at=2026-12-01T04:17:01Z\nos=windows\nmachine=lothdesktop\nsha=${'a'.repeat(40)}\nlocal=enforce\nrepo=enforce\neffective=off\nresult=failed: the archive downloaded is not ff-factory ${'a'.repeat(40)} (its pax header names another)\n`);
  assert.equal(baselineRunnerDrift('stale', 'enforce', name, stuck, now), `baselineRunner stale ${name}`, 'review w7356: a failure that stays never replaces the runner, so it is drift');
  assert.equal(BASELINE_FETCH_FAILED.test("failed: main's commit: https://api.github.com answered HTTP 503"), true);
  assert.equal(BASELINE_FETCH_FAILED.test('failed: could not download ff-factory abc: HTTP 502'), true);
  assert.equal(BASELINE_FETCH_FAILED.test('failed: could not extract ff-factory abc: x'), false);
  assert.equal(baselineRunnerDrift('stale', 'enforce', name, st('enforce', 'yesterday'), now), `baselineRunner stale ${name}`);
});

test('w7327 (review w7353): a folder not admin-only is believed in nothing, and this install\'s runner that stopped writing its status is drift', () => {
  const name = 'runner-0123456789ab.ps1';
  const now = Date.parse('2026-12-01T05:00:00Z');
  const st = (at: string) => parseBaselineStatus(`at=${at}\nos=windows\nmachine=lothdesktop\nsha=${'a'.repeat(40)}\nlocal=warn\nrepo=warn\neffective=warn\nresult=x\n`);
  // a worker made FFFactoryBaseline with runner.conf mode=off: the off is not believed, and the entry is sure (one prompt; the step refuses the folder)
  assert.equal(baselineRunnerDrift('stale', 'off', name, undefined, now, 'C:\\ProgramData\\FFFactoryBaseline is owned by S-1-5-21-1-2-3-1001'), `baselineRunner foreign-folder ${name}`);
  assert.equal(baselineRunnerDrift('current', 'enforce', name, st('2026-12-01T04:17:01Z'), now, 'x is a link'), `baselineRunner foreign-folder ${name}`);
  assert.equal(baselineRunnerDrift('current', 'warn', name, st('2026-12-01T04:17:01Z'), now), undefined, 'ran this hour');
  assert.equal(baselineRunnerDrift('current', 'warn', name, st('2026-11-30T06:00:00Z'), now), undefined, '23 hours: a PC asleep overnight still reads as running');
  assert.equal(baselineRunnerDrift('current', 'warn', name, st('2026-11-29T04:17:01Z'), now), `baselineRunner not-running ${name}`, 'two days without a status: the task is gone or disabled');
  assert.equal(baselineRunnerDrift('current', 'off', name, st('2026-11-29T04:17:01Z'), now), undefined, 'a person set it off');
  assert.equal(baselineRunnerDrift('current', 'warn', name, undefined, now), undefined, 'no status yet');
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  assert.equal(baselineStatusFresh(st(iso(now - BASELINE_STATUS_MAX_AGE_MS)), now), true);
  assert.equal(baselineStatusFresh(st(iso(now - BASELINE_STATUS_MAX_AGE_MS - 1000)), now), false);
  assert.deepEqual(baselineFolderVerdict('FFW-ADMIN\r\n'), { v: 'admin' });
  assert.deepEqual(baselineFolderVerdict('FFW-NODIR\r\n'), { v: 'nodir' }, 'review w7356: no folder is its own verdict, and nothing is read from that path after it');
  assert.deepEqual(baselineFolderVerdict('FFW-FOREIGN C:\\ProgramData\\FFFactoryBaseline could not be read: Attempted to perform an unauthorized operation.\r\n'), { v: 'foreign', why: 'C:\\ProgramData\\FFFactoryBaseline could not be read: Attempted to perform an unauthorized operation.' }, 'review w7356: a folder that cannot be read is not the installer\'s');
  const ps = baselineFolderPs('C:\\ProgramData\\FFFactoryBaseline');
  assert.match(ps, /try \{[\s\S]*Foreign \$d \$true[\s\S]*\} catch \{ \$why = "\$\(\$d\.FullName\) could not be read/, 'review w7356: a read that throws is foreign, never unread');
  assert.match(ps, /'runner\.conf', 'status', 'runner\.log'/, 'review w7356: the files Locked checks');
  assert.match(ps, /try \{\n  if \(-not \$d\.Exists\)/, 'review w7364: the existence check is inside the try too');
  assert.doesNotMatch(ps, /if \(-not \$own\) \{ return '' \}/, 'review w7356: the files\' rights are checked too');
  assert.throws(() => baselineFolderPs('C:\\x\u2019; Write-Output planted; \u2019'), /not a plain Windows path/, 'review w7356: PowerShell\'s typographic quotes');
  assert.deepEqual(baselineFolderVerdict('FFW-FOREIGN C:\\x is owned by S-1-5-21-9\r\n'), { v: 'foreign', why: 'C:\\x is owned by S-1-5-21-9' });
  assert.deepEqual(baselineFolderVerdict('Exception calling GetAccessControl'), { v: 'unread' });
  assert.throws(() => baselineFolderPs("C:\\x'; Write-Output planted; '"), /not a plain Windows path/);
});

test('w7327 (review w7353): the folder read, run for real: a folder a user made reads foreign, none reads as no folder', { skip: process.platform !== 'win32' }, () => {
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = (dir: string) => spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', baselineFolderPs(dir)], { encoding: 'utf8', windowsHide: true, timeout: 60_000 }).stdout ?? '';
  const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w7327-'));
  try {
    fs.writeFileSync(path.join(mine, 'runner.conf'), 'machine=x\nmode=off\n');
    const v = baselineFolderVerdict(run(mine));
    assert.equal(v.v, 'foreign', JSON.stringify(v));
    assert.deepEqual(baselineFolderVerdict(run(path.join(mine, 'none'))), { v: 'nodir' });
  } finally {
    fs.rmSync(mine, { recursive: true, force: true });
  }
});

test('w7248: the update\'s line says what the runner last did and that, with enforce on, this update\'s administrator steps would need no prompt', () => {
  const sha = 'b'.repeat(40);
  const st = parseBaselineStatus(`at=2026-11-30T10:17:00Z\nos=windows\nmachine=lothdesktop\nsha=${sha}\nlocal=warn\nrepo=warn\neffective=warn\nresult=warn only: would run X\nwould=X\n`);
  assert.ok(st);
  assert.equal(st.sha, sha);
  assert.equal(parseBaselineStatus('nothing'), undefined);
  assert.equal(parseBaselineStatus(undefined), undefined);
  const l = baselineLine('current', st, 'the firewall rules', 'win32');
  assert.match(l, /^Baseline runner \(w7248, warn only\): last ran 2026-11-30T10:17:00Z, ff-factory bbbbbbbbbbbb, mode warn/);
  assert.match(l, /With enforce on, it would make the firewall rules itself as SYSTEM, so this update would need no administrator prompt for them\.$/);
  assert.match(baselineLine('current', st, undefined, 'linux'), /warn only: would run X\.$/);
  assert.match(baselineLine('missing', undefined, 'the firewall rules', 'win32'), /not installed here.*Until it is in, the firewall rules needs the administrator step/);
  assert.match(baselineLine('stale', undefined, undefined, 'linux'), /an older runner, has not run yet\.$/);
  const off = parseBaselineStatus('at=x\neffective=off\nresult=off (this machine: warn, ff-factory y: off): nothing fetched\n');
  assert.match(baselineLine('current', off, 'the read log\'s root unit', 'linux'), /It would not run the read log's root unit yet \(mode off\)\.$/);
});

test('w7248: the elevated step takes only `baseline-runner add <machine>` or `remove`, and its code is in the checked copy', () => {
  const WIN: CheckContext = { platform: 'win32', root: 'D:\\work\\ffw', firewallScript: 'D:\\x\\firewall.ps1', devDriveScript: 'D:\\x\\devDrive.ps1', adminKeysFile: 'C:\\ProgramData\\ssh\\administrators_authorized_keys' };
  assert.deepEqual(checkSteps([{ kind: 'baseline-runner', action: 'add', machine: 'lothdesktop' }], WIN), []);
  assert.deepEqual(checkSteps([{ kind: 'baseline-runner', action: 'remove' }], WIN), []);
  for (const bad of [
    { kind: 'baseline-runner', action: 'add' },
    { kind: 'baseline-runner', action: 'add', machine: 'Loth Desktop' },
    { kind: 'baseline-runner', action: 'remove', machine: 'x' },
    { kind: 'baseline-runner', action: 'run', machine: 'x' },
    { kind: 'baseline-runner', action: 'add', machine: 'x', args: ['-TestBase', 'http://127.0.0.1:1'] },
    { kind: 'baseline-runner', action: 'add', machine: 'x', file: 'C:\\x.ps1' },
  ]) assert.notDeepEqual(checkSteps([bad], WIN), [], JSON.stringify(bad));
  assert.ok(ELEVATED_CODE.includes('scripts/worker/baselineRunner.ts'));
  assert.ok(ELEVATED_CODE.includes('scripts/worker/baselineRunner.ps1'));
});

test('w7248: a baseline step that fails is a warning line, never a failed administrator step', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-baseline-step-'));
  try {
    const log = path.join(tmp, 'log');
    fs.writeFileSync(log, '');
    const seen: unknown[] = [];
    const baseline: typeof baselineStep = async (s, note) => (seen.push(s), note('WARNING: the baseline runner: no'), { ok: false, why: 'no' });
    const code = await runElevatedSteps([{ kind: 'baseline-runner', action: 'add', machine: 'lothdesktop' }], log, { baseline });
    assert.equal(code, 0, 'never fatal');
    assert.deepEqual(seen, [{ kind: 'baseline-runner', action: 'add', machine: 'lothdesktop' }]);
    const lines = fs.readFileSync(log, 'utf8').split(/\r?\n/);
    assert.ok(lines.includes(BASELINE_FAILED_LINE), lines.join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

// ---- the runner itself, against a local stand-in for GitHub ----

type Site = { sha: string; conf: string | undefined; tar: Buffer; hits: string[]; nodeZip?: { path: string; body: Buffer } };

/** w7327: the stand-in for scripts/worker/baselineEnforce.ts: it records its arguments and environment and prints what the test left in stub.say. */
const STUB_ENFORCE = `import fs from 'node:fs';
import path from 'node:path';
const a = process.argv.slice(2);
const dir = a[a.indexOf('--dir') + 1]!;
fs.writeFileSync(path.join(dir, 'stub.out'), JSON.stringify({ argv: process.argv.slice(1), env: process.env, cwd: process.cwd() }));
process.stdout.write(fs.readFileSync(path.join(dir, 'stub.say'), 'utf8'));
`;

const pinText = (p: { version: string; zip: string; sha256: string; exeSha256: string }) =>
  `export const AGENT_NODE = {\n  version: '${p.version}',\n  zip: '${p.zip}',\n  sha256: '${p.sha256}',\n  exeSha256: '${p.exeSha256}',\n  treeSha256: '${'0'.repeat(64)}',\n} as const;\n`;

let repoCount = 0;
function tinyRepo(tmp: string, pin?: string): { sha: string; tar: Buffer; otherTar: Buffer } {
  const repo = path.join(tmp, `repo${repoCount++}`);
  fs.mkdirSync(path.join(repo, 'scripts', 'worker'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'scripts', 'worker', 'elevatedRun.ts'), '// the elevated steps\n');
  fs.writeFileSync(path.join(repo, 'scripts', 'worker', 'baselineEnforce.ts'), STUB_ENFORCE);
  if (pin !== undefined) {
    fs.mkdirSync(path.join(repo, 'server'));
    fs.writeFileSync(path.join(repo, 'server', 'agentNodePin.ts'), pin);
  }
  const git = (...a: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: repo, encoding: 'buffer' });
    assert.equal(r.status, 0, r.stderr.toString());
    return r.stdout;
  };
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'one');
  const one = git('rev-parse', 'HEAD').toString().trim();
  fs.writeFileSync(path.join(repo, 'two.txt'), 'two\n');
  git('add', '.');
  // w7327 (review w7275 N5): links as git stores them (mode 120000), made without the OS's link rights
  const blob = (text: string) => {
    const r = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: text, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('update-index', '--add', '--cacheinfo', `120000,${blob('two.txt')},AGENTS.md`);
  git('update-index', '--add', '--cacheinfo', `120000,${blob('../../../outside.txt')},scripts/worker/leaves.ts`);
  git('commit', '-qm', 'two');
  const sha = git('rev-parse', 'HEAD').toString().trim();
  return { sha, tar: git('archive', '--format=tar.gz', `--prefix=ff-factory-${sha}/`, sha), otherTar: git('archive', '--format=tar.gz', `--prefix=ff-factory-${one}/`, one) };
}

async function serve(site: Site): Promise<{ base: string; close: () => Promise<void> }> {
  const s = http.createServer((req, res) => {
    const u = req.url ?? '';
    site.hits.push(u);
    if (u === '/api/repos/Final-Factory/ff-factory/commits/main') {
      res.writeHead(200, { 'content-type': 'application/vnd.github.sha' });
      return res.end(site.sha);
    }
    if (u === `/raw/Final-Factory/ff-factory/${site.sha}/deploy/baseline-runner.conf`) {
      if (site.conf === undefined) return res.writeHead(404).end('404: Not Found');
      return res.writeHead(200).end(site.conf);
    }
    if (u === `/codeload/Final-Factory/ff-factory/tar.gz/${site.sha}`) return res.writeHead(200, { 'content-type': 'application/x-gzip' }).end(site.tar);
    if (site.nodeZip && u === site.nodeZip.path) return res.writeHead(200, { 'content-type': 'application/zip' }).end(site.nodeZip.body);
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => new Promise((r) => s.close(() => r())) };
}

function run(cmd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { windowsHide: true });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('error', (e) => resolve({ code: -1, out: String(e) }));
    c.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

type Runner = { dir: string; file: string; go: (base: string) => Promise<{ code: number; out: string }> };

const sys32 = (exe: string) => path.join(process.env.SystemRoot ?? 'C:\Windows', 'System32', exe);

function windowsRunner(tmp: string): Runner {
  const dir = path.join(tmp, 'FFFactoryBaseline');
  fs.mkdirSync(dir);
  const me = spawnSync(sys32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).stdout.trim().split(',')[1]!.replace(/"/g, '');
  const r = spawnSync(sys32('icacls.exe'), [dir, '/inheritance:r', '/grant:r', `*${me}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-11:(OI)(CI)RX'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const rf = runnerFile('win32');
  const file = path.join(dir, rf.name);
  fs.writeFileSync(file, rf.source);
  fs.writeFileSync(path.join(dir, 'runner.conf'), runnerConf('lothdesktop'));
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return { dir, file, go: (base) => run(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-Dir', dir, '-TestBase', base]) };
}

function shRunner(tmp: string): Runner {
  const dir = path.join(tmp, 'ffw-baseline');
  fs.mkdirSync(dir, { mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  const rf = runnerFile(process.platform);
  const file = path.join(dir, rf.name);
  fs.writeFileSync(file, rf.source, { mode: 0o644 });
  fs.writeFileSync(path.join(dir, 'runner.conf'), runnerConf('lothdesktop'), { mode: 0o644 });
  return { dir, file, go: (base) => run('/bin/sh', [file, '--run', '--dir', dir, '--test-base', base]) };
}

const status = (dir: string) => parseBaselineStatus(fs.readFileSync(path.join(dir, 'status'), 'utf8'));

test('w7248: the runner, run for real: warn fetches main\'s archive and records what it would run; the repo or the machine turns it off before any fetch; a wrong archive or a changed runner is refused', { skip: process.platform !== 'win32' && process.platform !== 'linux' && process.platform !== 'darwin' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-baseline-'));
  const { sha, tar, otherTar } = tinyRepo(tmp);
  const site: Site = { sha, conf: 'default warn\n', tar, hits: [] };
  const srv = await serve(site);
  try {
    const r = process.platform === 'win32' ? windowsRunner(tmp) : shRunner(tmp);
    const who = process.platform === 'win32' ? 'SYSTEM' : 'root';

    // warn: main's code fetched, checked and kept; the status says what it would run
    let o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    let st = status(r.dir);
    assert.ok(st, 'a status file');
    assert.equal(st.effective, 'warn');
    assert.equal(st.sha, sha);
    assert.equal(st.machine, 'lothdesktop');
    assert.match(st.result, /^warn only: would run the administrator steps of ff-factory/);
    assert.match(st.would, new RegExp(`as ${who}, with no administrator prompt$`));
    assert.ok(fs.existsSync(path.join(r.dir, 'code', sha, 'scripts', 'worker', 'elevatedRun.ts')));
    // w7327 (review w7275 N5): no link of the archive is kept, the one inside the tree nor the one leaving it
    assert.ok(fs.existsSync(path.join(r.dir, 'code', sha, 'two.txt')));
    for (const l of ['AGENTS.md', path.join('scripts', 'worker', 'leaves.ts')]) {
      assert.throws(() => fs.lstatSync(path.join(r.dir, 'code', sha, l)), /ENOENT/, `${l} is gone`);
    }
    assert.ok(site.hits.some((h) => h.startsWith('/codeload/')));
    assert.match(fs.readFileSync(path.join(r.dir, 'runner.log'), 'utf8'), /fetched ff-factory|warn only/);

    // w7327: enforce on Linux and macOS is not on (review w7275 N1): acts as warn and says so. Windows enforce is the tests below.
    if (process.platform !== 'win32') {
      site.conf = 'default warn\nmachine lothdesktop enforce\n';
      fs.writeFileSync(path.join(r.dir, 'runner.conf'), runnerConf('lothdesktop', 'mode=enforce\n'));
      o = await r.go(srv.base);
      assert.equal(o.code, 0, o.out);
      assert.match(status(r.dir)!.result, /^enforce is not on for Linux and macOS until review w7275 N1 is settled \(docs\/worker-install\.md\): acted as warn; would run/);
      fs.writeFileSync(path.join(r.dir, 'runner.conf'), runnerConf('lothdesktop'));
    }

    // the way back with nobody at the machine: main sets the machine off; nothing is downloaded
    site.conf = 'default warn\nmachine lothdesktop off\n';
    site.hits.length = 0;
    o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    st = status(r.dir)!;
    assert.equal(st.effective, 'off');
    assert.equal(st.repo, 'off');
    assert.ok(!site.hits.some((h) => h.startsWith('/codeload/')), site.hits.join(' '));

    // w7327: `all off` stops it too, whatever its name; nothing is downloaded
    site.conf = 'default warn\nmachine lothdesktop warn\nall off\n';
    site.hits.length = 0;
    o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    assert.equal(status(r.dir)!.effective, 'off');
    assert.ok(!site.hits.some((h) => h.startsWith('/codeload/')), site.hits.join(' '));

    // no deploy/baseline-runner.conf at main (404): off
    site.conf = undefined;
    o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    assert.equal(status(r.dir)!.effective, 'off');

    // off at the machine: nothing fetched at all
    site.conf = 'default warn\n';
    fs.writeFileSync(path.join(r.dir, 'runner.conf'), runnerConf('lothdesktop', 'mode=off\n'));
    site.hits.length = 0;
    o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    assert.equal(status(r.dir)!.effective, 'off');
    assert.deepEqual(site.hits, []);
    fs.writeFileSync(path.join(r.dir, 'runner.conf'), runnerConf('lothdesktop'));

    // an archive of another commit is refused and nothing of it is kept
    fs.rmSync(path.join(r.dir, 'code'), { recursive: true, force: true });
    site.tar = otherTar;
    o = await r.go(srv.base);
    assert.notEqual(o.code, 0, o.out);
    assert.match(status(r.dir)!.result, /^failed: the archive downloaded is not ff-factory/);
    assert.ok(!fs.existsSync(path.join(r.dir, 'code', sha)));
    site.tar = tar;

    // a changed runner refuses to run at all (its name carries its hash)
    fs.appendFileSync(r.file, '\n# changed\n');
    site.hits.length = 0;
    o = await r.go(srv.base);
    assert.notEqual(o.code, 0, o.out);
    assert.match(o.out, /has changed since it was installed/);
    assert.deepEqual(site.hits, []);

    // only a local test server is taken as -TestBase / --test-base
    o = await r.go('http://example.com:80');
    assert.notEqual(o.code, 0);
    assert.match(o.out, /local test server only/);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('w7248, on Linux and macOS: the runner refuses a folder others may write, before it reads anything', { skip: process.platform !== 'linux' && process.platform !== 'darwin' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-baseline-'));
  try {
    const r = shRunner(tmp);
    fs.chmodSync(r.dir, 0o777);
    const o = await r.go('http://127.0.0.1:9');
    assert.notEqual(o.code, 0);
    assert.match(o.out, /is not a folder only root writes: nothing run/);
    assert.ok(!fs.existsSync(path.join(r.dir, 'status')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('w7248, on Windows: the runner refuses a folder that inherits its rights or lets Users write, before it reads anything', { skip: process.platform !== 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-baseline-'));
  try {
    const r = windowsRunner(tmp);
    const g = spawnSync(sys32('icacls.exe'), [r.dir, '/grant', '*S-1-5-32-545:(OI)(CI)M'], { encoding: 'utf8' });
    assert.equal(g.status, 0, g.stdout + g.stderr);
    let o = await r.go('http://127.0.0.1:9');
    assert.notEqual(o.code, 0);
    assert.match(o.out, /lets .* do more than read and run: nothing run/);
    const i = spawnSync(sys32('icacls.exe'), [r.dir, '/inheritance:e'], { encoding: 'utf8' });
    assert.equal(i.status, 0, i.stdout + i.stderr);
    o = await r.go('http://127.0.0.1:9');
    assert.notEqual(o.code, 0);
    assert.match(o.out, /inherits its parent's rights|do more than read and run/);
    assert.ok(!fs.existsSync(path.join(r.dir, 'status')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

// ---- w7327: enforce on Windows: the runner gets the commit's pinned node, runs the commit's baselineEnforce.ts with it, and puts its line in status ----

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

type NodeZip = { version: string; zip: string; body: Buffer; sha256: string; exeSha256: string };
let nodeZipMemo: NodeZip | undefined;

/** This test's own node.exe in a zip laid out as nodejs.org's (node-<version>-win-x64/node.exe), made by System32's tar.exe. Once per run. */
function nodeZip(): NodeZip {
  if (nodeZipMemo) return nodeZipMemo;
  const version = 'v24.99.0';
  const zip = `node-${version}-win-x64.zip`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-nodezip-'));
  try {
    const top = zip.slice(0, -4);
    fs.mkdirSync(path.join(work, 'stage', top), { recursive: true });
    fs.copyFileSync(process.execPath, path.join(work, 'stage', top, 'node.exe'));
    const t = spawnSync(sys32('tar.exe'), ['-a', '-cf', path.join(work, zip), '-C', path.join(work, 'stage'), top], { encoding: 'utf8' });
    assert.equal(t.status, 0, t.stdout + t.stderr);
    const body = fs.readFileSync(path.join(work, zip));
    nodeZipMemo = { version, zip, body, sha256: sha256(body), exeSha256: sha256(fs.readFileSync(process.execPath)) };
    return nodeZipMemo;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const pinOf = (z: NodeZip, over: Partial<Parameters<typeof pinText>[0]> = {}) => pinText({ version: z.version, zip: z.zip, sha256: z.sha256, exeSha256: z.exeSha256, ...over });
const say = (r: Runner, text: string) => fs.writeFileSync(path.join(r.dir, 'stub.say'), text);
const nodeHits = (s: Site) => s.hits.filter((h) => h.startsWith('/nodejs/')).length;
const stubRan = (r: Runner) => fs.existsSync(path.join(r.dir, 'stub.out'));

/** A Windows runner (local mode `local`) against a site whose archive has the stub baselineEnforce.ts and a pin of this test's node zip. */
async function enforceSite(tmp: string, conf: string, local: 'warn' | 'enforce') {
  const z = nodeZip();
  const { sha, tar } = tinyRepo(tmp, pinOf(z));
  const site: Site = { sha, conf, tar, hits: [], nodeZip: { path: `/nodejs/dist/${z.version}/${z.zip}`, body: z.body } };
  const srv = await serve(site);
  const r = windowsRunner(tmp);
  fs.writeFileSync(path.join(r.dir, 'runner.conf'), runnerConf('lothdesktop', `mode=${local}\n`));
  say(r, 'FFW-ENFORCE nothing-needed\n');
  return { z, site, srv, r };
}

test('w7327, on Windows: enforce downloads the pinned node once, runs the commit\'s baselineEnforce.ts with it in a clean environment, and records its line', { skip: process.platform !== 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-baseline-'));
  const { z, site, srv, r } = await enforceSite(tmp, 'default warn\nmachine lothdesktop enforce\n', 'enforce');
  const leak = { NODE_OPTIONS: process.env.NODE_OPTIONS, FFW_LEAK: process.env.FFW_LEAK };
  try {
    process.env.NODE_OPTIONS = '--max-old-space-size=64';
    process.env.FFW_LEAK = '1';
    const made = 'read-log-task:ffreadlog-0123456789ab; baseline-runner:runner-aaaaaaaaaaaa';
    say(r, `FFW-ENFORCE made=${made} skipped= failed=\n`);

    // T1: the first run
    let o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    const out = JSON.parse(fs.readFileSync(path.join(r.dir, 'stub.out'), 'utf8')) as { argv: string[]; env: Record<string, string>; cwd: string };
    const script = path.join(r.dir, 'code', site.sha, 'scripts', 'worker', 'baselineEnforce.ts');
    assert.deepEqual(out.argv.map((a) => a.toLowerCase()), [script, '--dir', r.dir, '--sha', site.sha, '--log', path.join(r.dir, 'enforce.log')].map((a) => a.toLowerCase()), 'the arguments are the fixed ones');
    const env = Object.fromEntries(Object.entries(out.env).map(([k, v]) => [k.toLowerCase(), v]));
    assert.deepEqual(Object.keys(env).sort(), ['path', 'systemroot', 'temp', 'tmp', 'windir'], 'nothing of the runner\'s own environment');
    assert.equal(env.path!.toLowerCase(), path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32').toLowerCase());
    assert.equal(env.temp!.toLowerCase(), path.join(r.dir, 'tmp').toLowerCase());
    assert.ok(fs.statSync(path.join(r.dir, 'node', z.version, 'node.exe')).isFile());
    assert.ok(!fs.existsSync(path.join(r.dir, '.node.zip')), 'the zip is not kept');
    assert.equal(nodeHits(site), 1);
    let st = status(r.dir)!;
    assert.equal(st.effective, 'enforce');
    assert.equal(st.enforce, 'ok');
    assert.equal(st.made, made);
    assert.equal(st.skipped, '');
    assert.equal(st.failed, '');
    assert.equal(st.node, z.version);
    assert.match(st.result, new RegExp(`^enforce: made ${made}`));

    // T2: the second run uses the cached node (and the archive's code is already there: one api hit)
    fs.rmSync(path.join(r.dir, 'stub.out'));
    site.hits.length = 0;
    o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    assert.equal(nodeHits(site), 0, site.hits.join(' '));
    assert.equal(site.hits.filter((h) => h.startsWith('/api/')).length, 1);
    assert.ok(stubRan(r));

    // a cached node.exe that is not the pin's is dropped and fetched again
    fs.appendFileSync(path.join(r.dir, 'node', z.version, 'node.exe'), 'x');
    site.hits.length = 0;
    o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    assert.equal(nodeHits(site), 1);
    assert.equal(sha256(fs.readFileSync(path.join(r.dir, 'node', z.version, 'node.exe'))), z.exeSha256);

    // nothing needed
    say(r, 'FFW-ENFORCE nothing-needed\n');
    o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    st = status(r.dir)!;
    assert.equal(st.enforce, 'nothing-needed');
    assert.equal(st.made, '');
    assert.match(st.result, /^enforce: nothing needed/);

    // a step that failed: exit 1, what was made still said
    say(r, 'FFW-ENFORCE made=baseline-runner:runner-aaaaaaaaaaaa skipped= failed=read-log-task:csc.exe failed\n');
    o = await r.go(srv.base);
    assert.equal(o.code, 1, o.out);
    st = status(r.dir)!;
    assert.equal(st.enforce, 'failed: read-log-task:csc.exe failed');
    assert.equal(st.made, 'baseline-runner:runner-aaaaaaaaaaaa');
    assert.match(st.result, /^enforce failed: read-log-task:csc\.exe failed/);

    // no line, or one the runner does not read, or a script that fails: failed, never a guess
    for (const [text, why] of [['', /printed no FFW-ENFORCE line/], ['FFW-ENFORCE hello\n', /not one this runner reads/], ['nothing here\n', /printed no FFW-ENFORCE line/]] as const) {
      say(r, text);
      o = await r.go(srv.base);
      assert.equal(o.code, 1, o.out);
      assert.match(status(r.dir)!.enforce, why);
    }
    fs.rmSync(path.join(r.dir, 'stub.say'));
    o = await r.go(srv.base);
    assert.equal(o.code, 1, o.out);
    assert.match(status(r.dir)!.enforce, /^failed: node exited/);
  } finally {
    for (const [k, v] of Object.entries(leak)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('w7327, on Windows: a node zip or a node.exe that is not the pin\'s runs nothing and leaves no node behind', { skip: process.platform !== 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-baseline-'));
  const { z, site, srv, r } = await enforceSite(tmp, 'default enforce\n', 'enforce');
  const nothingLeft = () => {
    assert.ok(!stubRan(r), 'baselineEnforce.ts did not run');
    const nodeDir = path.join(r.dir, 'node');
    assert.deepEqual(fs.existsSync(nodeDir) ? fs.readdirSync(nodeDir, { recursive: true }) : [], []);
    assert.ok(!fs.existsSync(path.join(r.dir, '.node.zip')));
  };
  try {
    // other bytes than the pin's sha256 (what a hijacked mirror would send)
    site.nodeZip!.body = Buffer.concat([z.body, Buffer.from('x')]);
    let o = await r.go(srv.base);
    assert.equal(o.code, 1, o.out);
    assert.match(status(r.dir)!.enforce, /^failed: the node zip downloaded is not the one the pin names/);
    nothingLeft();

    // not a zip at all, with the pin naming it: refused at the entry, not run
    const junk = Buffer.from('not a zip');
    const j = tinyRepo(tmp, pinOf(z, { sha256: sha256(junk) }));
    site.sha = j.sha;
    site.tar = j.tar;
    site.nodeZip!.body = junk;
    o = await r.go(srv.base);
    assert.equal(o.code, 1, o.out);
    assert.match(status(r.dir)!.enforce, /^failed: /);
    nothingLeft();

    // the right zip, a pin whose exeSha256 is not its node.exe's
    const w = tinyRepo(tmp, pinOf(z, { exeSha256: 'f'.repeat(64) }));
    site.sha = w.sha;
    site.tar = w.tar;
    site.nodeZip!.body = z.body;
    o = await r.go(srv.base);
    assert.equal(o.code, 1, o.out);
    assert.match(status(r.dir)!.enforce, /^failed: node\.exe from the zip is not the one the pin names/);
    nothingLeft();

    // a pin the runner does not read (two version lines, or a zip name that is not the version's)
    for (const bad of [`${pinOf(z)}export const X = {\n  version: 'v1.2.3',\n};\n`, pinOf(z, { zip: 'node-v1.2.3-win-x64.zip' }), pinOf(z, { version: 'v24.99.0 ' })]) {
      const b = tinyRepo(tmp, bad);
      site.sha = b.sha;
      site.tar = b.tar;
      o = await r.go(srv.base);
      assert.equal(o.code, 1, o.out);
      assert.match(status(r.dir)!.enforce, /^failed: .*(lines, not one|is not node-|has no)/);
      nothingLeft();
    }
    assert.equal(site.hits.filter((h) => h.startsWith('/nodejs/') && !h.endsWith(z.zip)).length, 0);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('w7327, on Windows: enforce needs both the machine and the repo; warn at either, or off at the repo, fetches no node and runs nothing', { skip: process.platform !== 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-baseline-'));
  const { site, srv, r } = await enforceSite(tmp, 'default enforce\nmachine lothdesktop enforce\n', 'warn');
  const none = (effective: string) => {
    assert.equal(status(r.dir)!.effective, effective);
    assert.equal(status(r.dir)!.enforce, '');
    assert.equal(nodeHits(site), 0, site.hits.join(' '));
    assert.ok(!stubRan(r), 'baselineEnforce.ts did not run');
  };
  try {
    // T5: warn at the machine, enforce at the repo; and the other way round
    let o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    none('warn');
    assert.match(status(r.dir)!.result, /^warn only: would run/);
    fs.writeFileSync(path.join(r.dir, 'runner.conf'), runnerConf('lothdesktop', 'mode=enforce\n'));
    site.conf = 'default warn\n';
    o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    none('warn');

    // T6: the way back with nobody at the machine: the repo says off, by machine, default or all; nothing at all is downloaded
    for (const conf of ['default warn\nmachine lothdesktop off\n', 'default off\n', 'default enforce\nmachine lothdesktop enforce\nall off\n']) {
      site.conf = conf;
      site.hits.length = 0;
      o = await r.go(srv.base);
      assert.equal(o.code, 0, `${conf}\n${o.out}`);
      none('off');
      assert.ok(!site.hits.some((h) => h.startsWith('/codeload/')), `${conf}: ${site.hits.join(' ')}`);
    }
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('w7327: the runner reads the node pin with the expressions NODE_PIN_RE holds, once each, and they give the real AGENT_NODE', () => {
  const text = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'server', 'agentNodePin.ts'), 'utf8');
  const ps = fs.readFileSync(RUNNER_PS1_SRC, 'utf8');
  for (const k of ['version', 'zip', 'sha256', 'exeSha256'] as const) {
    assert.equal(text.match(new RegExp(NODE_PIN_RE[k].source, 'gm'))!.length, 1, k);
    assert.equal(NODE_PIN_RE[k].exec(text)![1], AGENT_NODE[k], k);
    assert.equal(NODE_PIN_RE[k].exec(text.replace(/\n/g, '\r\n'))![1], AGENT_NODE[k], `${k}, CRLF checkout`);
    assert.ok(ps.includes(NODE_PIN_RE[k].source.replace(/'/g, "''")), `baselineRunner.ps1 holds the ${k} expression`);
  }
  assert.equal(AGENT_NODE.zip, `node-${AGENT_NODE.version}-win-x64.zip`, 'the runner builds the download from the version and checks the zip name against it');
});

test('w7327: under enforce the update\'s line says what the runner made and which steps still ask; a warn status reads as before', () => {
  const sha = 'b'.repeat(40);
  const e = parseBaselineStatus(`at=2026-11-30T10:17:00Z\nos=windows\nmachine=lothdesktop\nsha=${sha}\nlocal=enforce\nrepo=enforce\neffective=enforce\nresult=enforce: made x\nenforce=ok\nmade=read-log-task:ffreadlog-0123456789ab\nskipped=baseline-runner:the fetched runner does not parse\nfailed=\nnode=v24.22.1\n`);
  assert.ok(e);
  assert.deepEqual([e.enforce, e.made, e.skipped, e.failed, e.node], ['ok', 'read-log-task:ffreadlog-0123456789ab', 'baseline-runner:the fetched runner does not parse', '', 'v24.22.1']);
  const l = baselineLine('current', e, 'the firewall rules', 'win32');
  assert.match(l, /^Baseline runner \(w7327, enforce\): last ran 2026-11-30T10:17:00Z, ff-factory bbbbbbbbbbbb, mode enforce \(this machine enforce, main enforce\)/);
  assert.match(l, /Enforce: ok, made read-log-task:ffreadlog-0123456789ab, skipped baseline-runner:the fetched runner does not parse\./);
  assert.match(l, /every other administrator step this update takes \(the firewall rules\) still asks\.$/);
  assert.doesNotMatch(l, /would need no administrator prompt/);
  const w = parseBaselineStatus(`at=x\nsha=${sha}\neffective=warn\nresult=warn only: would run X\nwould=X\n`)!;
  assert.deepEqual([w.enforce, w.made, w.skipped, w.failed, w.node], ['', '', '', '', ''], 'a status from before w7327');
  assert.match(baselineLine('current', w, 'the firewall rules', 'win32'), /^Baseline runner \(w7248, warn only\)/);
});

test('w7354: under enforce the install step keeps a runner that replaced itself with main\'s; anything else is placed as before', () => {
  const now = new Date('2026-12-02T10:00:00Z');
  const sha = 'a'.repeat(40);
  const st = (o: Record<string, string> = {}) => parseBaselineStatus(Object.entries({ at: '2026-12-02T09:17:01Z', sha, local: 'enforce', repo: 'enforce', effective: 'enforce', result: 'ok', ...o }).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  const base = { conf: 'machine=lothdesktop\nmode=enforce\n', status: st(), now, installName: 'runner-111111111111.ps1', mainName: 'runner-222222222222.ps1', present: ['runner-222222222222.ps1'], fromFetched: false };
  assert.equal(KEEP_ENFORCE_RUNNER, 'warn', 'warn first: the step only says what it would keep');
  assert.equal(enforceKeepsRunner(base), 'runner-222222222222.ps1', 'an older daemon\'s elevated step would overwrite main\'s runner');
  assert.equal(enforceKeepsRunner({ ...base, fromFetched: true }), undefined, 'the runner\'s own refresh (E1) to main\'s newer commit is never held back');
  assert.equal(enforceKeepsRunner({ ...base, conf: 'machine=lothdesktop\nmode=warn\n' }), undefined, 'warn at the machine');
  assert.equal(enforceKeepsRunner({ ...base, conf: undefined }), undefined, 'no runner.conf (a new install)');
  assert.equal(enforceKeepsRunner({ ...base, status: st({ effective: 'warn' }) }), undefined, 'main caps it at warn: it does not replace itself');
  assert.equal(enforceKeepsRunner({ ...base, status: undefined }), undefined, 'no status yet');
  assert.equal(enforceKeepsRunner({ ...base, status: st({ at: new Date(now.getTime() - KEEP_STATUS_MAX_AGE_MS - 1000).toISOString() }) }), undefined, 'a status hours old: the runner is not running');
  assert.equal(enforceKeepsRunner({ ...base, status: st({ at: '2026-12-03T10:00:00Z' }) }), undefined, 'a status from the future');
  assert.equal(enforceKeepsRunner({ ...base, status: st({ sha: '' }) }), undefined, 'no commit fetched');
  assert.equal(enforceKeepsRunner({ ...base, present: [] }), undefined, 'a missing runner is placed');
  assert.equal(enforceKeepsRunner({ ...base, present: ['runner-333333333333.ps1'] }), undefined, 'the runner there is not main\'s');
  assert.equal(enforceKeepsRunner({ ...base, mainName: undefined }), undefined, 'main\'s runner unread');
  assert.equal(enforceKeepsRunner({ ...base, mainName: base.installName, present: [base.installName] }), undefined, 'the install\'s runner is main\'s: nothing to keep');
  assert.equal(localRunnerModeOf('machine=x\nmode=enforce\r\n'), 'enforce');
  assert.equal(localRunnerModeOf('mode=enforced\n'), 'off', 'the runner reads another word as off');
});

test('w7354: the runner\'s own refresh is told apart by where its code lies, and main\'s runner name is read from the fetched commit', () => {
  const w32 = path.win32.join;
  const dir = w32('C:', 'ProgramData', 'FFFactoryBaseline');
  assert.equal(runsFromFetched(dir, w32(dir, 'code', 'a'.repeat(40), 'scripts', 'worker', 'baselineRunner.ps1')), true);
  assert.equal(runsFromFetched(dir, w32('c:', 'programdata', 'ffFactoryBaseline', 'CODE', 'x', 'baselineRunner.ps1')), true, 'case-insensitive');
  assert.equal(runsFromFetched(dir, w32('V:', 'ffw', 'daemon', 'src', 'scripts', 'worker', 'baselineRunner.ps1')), false, 'the daemon\'s checkout');
  assert.equal(runsFromFetched(dir, w32(dir, 'codex', 'baselineRunner.ps1')), false, 'a sibling whose name starts with code');
  assert.equal(runsFromFetched(dir, `${dir}${path.win32.sep}code${path.win32.sep}..${path.win32.sep}runner.ps1`), false, 'no way out with ..');
  assert.equal(runsFromFetched(dir, w32(dir, 'code')), false, 'the code folder itself is no runner');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w7354-'));
  try {
    const sha = 'b'.repeat(40);
    const w = path.join(tmp, 'code', sha, 'scripts', 'worker');
    fs.mkdirSync(w, { recursive: true });
    fs.writeFileSync(path.join(w, 'baselineRunner.ps1'), 'main\'s runner\n');
    const want = `runner-${crypto.createHash('sha256').update('main\'s runner\n').digest('hex').slice(0, 12)}.ps1`;
    if (process.platform === 'win32') {
      assert.equal(fetchedRunnerName(tmp, sha), want);
      assert.equal(fetchedRunnerName(tmp, 'c'.repeat(40)), undefined, 'no such commit fetched');
    }
    assert.equal(fetchedRunnerName(tmp, path.win32.join('..', '..', 'x')), undefined, 'only a commit id names a folder');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('w7327 (review w7364): a runner file that is there but cannot be read throws, not "no file"', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-present-'));
  try {
    assert.equal(baselineReadPresent(path.join(dir, 'status')), undefined, 'no file: undefined');
    fs.writeFileSync(path.join(dir, 'status'), 'at=x\n');
    assert.equal(baselineReadPresent(path.join(dir, 'status')), 'at=x\n');
    // a folder in its place stands for any read that fails on a file that is there (EISDIR here; a sharing violation on Windows)
    fs.mkdirSync(path.join(dir, 'runner.conf'));
    assert.throws(() => baselineReadPresent(path.join(dir, 'runner.conf')), BaselineUnreadable);
    assert.throws(() => readBaselineStatus(dir, () => { throw new BaselineUnreadable('held'); }), BaselineUnreadable, 'the status read passes it on');
    assert.throws(() => localRunnerMode(dir, () => { throw new BaselineUnreadable('held'); }), BaselineUnreadable, 'the conf read passes it on');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7374, on Windows: a runner.log held open with no sharing does not stop the runner: it still writes its status', { skip: process.platform !== 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-baseline-'));
  const { sha, tar } = tinyRepo(tmp);
  const site: Site = { sha, conf: 'default warn\n', tar, hits: [] };
  const srv = await serve(site);
  const r = windowsRunner(tmp);
  const log = path.join(r.dir, 'runner.log');
  fs.writeFileSync(log, 'earlier line\r\n');
  // node opens files sharing read and write, so a second PowerShell holds the log the way any user could: FileShare None
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const hold = `$f = [IO.File]::Open('${log.replace(/'/g, "''")}', 'Open', 'Read', 'None'); 'held'; [Console]::In.ReadLine() | Out-Null; $f.Close()`;
  const holder = spawn(ps, ['-NoProfile', '-NonInteractive', '-Command', hold], { windowsHide: true });
  const ended = new Promise((res) => holder.on('close', res));
  try {
    await new Promise<void>((res, rej) => {
      holder.stdout.on('data', (d) => { if (String(d).includes('held')) res(); });
      holder.on('close', (c) => rej(new Error(`the holder ended (${c}) before it held the log`)));
    });
    assert.throws(() => fs.appendFileSync(log, 'x'), /EBUSY|EPERM/, 'the log is held: a write to it fails');
    const o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    const st = status(r.dir);
    assert.ok(st, 'a status file, though the log could not be written');
    assert.equal(st.effective, 'warn');
    assert.equal(st.sha, sha);
    assert.match(st.result, /^warn only: would run the administrator steps of ff-factory/);
    holder.stdin.end('\n');
    await ended;
    // released: the next run logs again
    const again = await r.go(srv.base);
    assert.equal(again.code, 0, again.out);
    assert.match(fs.readFileSync(log, 'utf8'), /^earlier line\r\n[\s\S]*warn only: would run/);
  } finally {
    if (holder.exitCode === null) holder.kill();
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('w7374: the runner writes its log best-effort, so a write that throws reaches neither Status nor enforce', () => {
  const ps = fs.readFileSync(RUNNER_PS1_SRC, 'utf8').replace(/\r\n/g, '\n');
  assert.match(ps, /function Log\(\[string\]\$line\) \{\n  \$p = [^\n]*\n  for \([^\n]*\n    try \{ \[IO\.File\]::AppendAllText\(\$p, [^\n]*; return \} catch \{ Start-Sleep -Milliseconds 200 \}/);
  assert.match(ps, /  try \{\n    if \(\[IO\.File\]::Exists\(\$lp\)\)[\s\S]*?\n  \} catch \{ \}/, 'the trim is best-effort too');
});

test('w7327 (LothDesktop): the install step removes the links in the old runner\'s code cache, as links and never followed, and no file, and only from a locked folder', { skip: process.platform !== 'win32' }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-clear-'));
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // the test runs unelevated and owns its tree, so it trusts its own account (testOnlySid); the install step never does
  const me = spawnSync(sys32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).stdout.trim().split(',')[1]!.replace(/"/g, '');
  const run = (dir: string, sid?: string) => spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', baselineClearCodePs(dir, sid)], { encoding: 'utf8' });
  const clear = (dir: string) => run(dir, me);
  try {
    // outside the folder: what a link points at, which must survive
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'not the cache');
    const r = windowsRunner(tmp);
    const sha = path.join(r.dir, 'code', 'a'.repeat(40));
    fs.mkdirSync(path.join(sha, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(sha, 'CLAUDE.md'), 'x');
    fs.writeFileSync(path.join(sha, 'scripts', 'ro.ts'), 'x');
    fs.chmodSync(path.join(sha, 'scripts', 'ro.ts'), 0o444);
    // as the old runner left it: AGENTS.md a link to CLAUDE.md (a file symbolic link needs a right a test may lack)
    let fileLink = true;
    try {
      fs.symlinkSync(path.join(outside, 'keep.txt'), path.join(sha, 'AGENTS.md'), 'file');
    } catch {
      fileLink = false;
    }
    // review w7387 P3.5: say which leg ran
    t.diagnostic(fileLink ? 'the file symbolic link leg ran' : 'no file symbolic link here (EPERM): junctions only');
    fs.symlinkSync(outside, path.join(sha, 'junction'), 'junction');
    fs.symlinkSync(outside, path.join(sha, 'scripts', 'deep'), 'junction');
    fs.mkdirSync(path.join(r.dir, 'code', 'b'.repeat(40)));

    // review w7388 P1: the account running the step is not trusted (elevated, it is the person's, which workers may share)
    let o = run(r.dir);
    assert.equal(o.status, 0, o.stdout + o.stderr);
    assert.match(o.stdout, new RegExp(`^FFW-KEPT .*(is owned by|lets) ${me}`, 'm'));
    assert.ok(fs.existsSync(path.join(sha, 'junction')), 'a folder the running account owns or may change is not walked');
    assert.throws(() => baselineClearCodePs(r.dir, "x'); Remove-Item C:\\"), /not an account SID/);

    // the folder lets Users write: left as it is, nothing deleted
    const g = spawnSync(sys32('icacls.exe'), [r.dir, '/grant', '*S-1-5-32-545:(OI)(CI)M'], { encoding: 'utf8' });
    assert.equal(g.status, 0, g.stdout + g.stderr);
    o = clear(r.dir);
    assert.equal(o.status, 0, o.stdout + o.stderr);
    assert.match(o.stdout, /^FFW-KEPT .* lets .* do more than read and run/m);
    assert.ok(fs.existsSync(path.join(sha, 'CLAUDE.md')), 'nothing deleted from a folder others may write');
    const rm = spawnSync(sys32('icacls.exe'), [r.dir, '/remove:g', '*S-1-5-32-545'], { encoding: 'utf8' });
    assert.equal(rm.status, 0, rm.stdout + rm.stderr);

    // locked: only the links go, as links, at any depth; every file stays, and what a link points at is untouched
    o = clear(r.dir);
    assert.equal(o.status, 0, o.stdout + o.stderr);
    assert.match(o.stdout, new RegExp(`^FFW-UNLINKED ${fileLink ? 3 : 2}$`, 'm'));
    assert.deepEqual(fs.readdirSync(sha).sort(), ['CLAUDE.md', 'scripts']);
    assert.deepEqual(fs.readdirSync(path.join(sha, 'scripts')), ['ro.ts'], 'a link deeper down goes too; the files stay');
    assert.ok(fs.existsSync(path.join(r.dir, 'code', 'b'.repeat(40))), 'no folder deleted');
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'not the cache', 'a link is never followed');
    assert.ok(fs.existsSync(r.file) && fs.existsSync(path.join(r.dir, 'runner.conf')));
    assert.match(clear(r.dir).stdout, /^FFW-UNLINKED 0$/m, 'again: nothing left to remove');

    // review w7387 P2: a folder below `code` that others may write is never walked into (it could be swapped for a link)
    const sub = path.join(sha, 'scripts');
    fs.symlinkSync(outside, path.join(sub, 'deep'), 'junction');
    const gs = spawnSync(sys32('icacls.exe'), [sub, '/grant', '*S-1-5-32-545:(OI)(CI)M'], { encoding: 'utf8' });
    assert.equal(gs.status, 0, gs.stdout + gs.stderr);
    o = clear(r.dir);
    assert.equal(o.status, 0, o.stdout + o.stderr);
    assert.match(o.stdout, /^FFW-KEPT .*scripts lets .* do more than read and run/m);
    assert.ok(fs.existsSync(path.join(sub, 'deep')), 'nothing removed inside a folder others may write');
    const rs = spawnSync(sys32('icacls.exe'), [sub, '/remove:g', '*S-1-5-32-545'], { encoding: 'utf8' });
    assert.equal(rs.status, 0, rs.stdout + rs.stderr);
    assert.match(clear(r.dir).stdout, /^FFW-UNLINKED 1$/m);

    // `code` itself a link: left as it is
    fs.chmodSync(path.join(sha, 'scripts', 'ro.ts'), 0o666);
    fs.rmSync(path.join(r.dir, 'code'), { recursive: true });
    fs.symlinkSync(outside, path.join(r.dir, 'code'), 'junction');
    o = clear(r.dir);
    assert.match(o.stdout, /^FFW-KEPT .*code is a link/m);
    assert.ok(fs.existsSync(path.join(outside, 'keep.txt')));
    fs.rmdirSync(path.join(r.dir, 'code'));

    // no cache, or no folder: nothing to do
    assert.match(clear(r.dir).stdout, /^FFW-NOCODE$/m);
    assert.match(clear(path.join(tmp, 'none')).stdout, /^FFW-NOCODE$/m);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('w7327 (LothDesktop): the install step removes the links in the code cache before its folder check, and says why when it could not', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'baselineRunner.ts'), 'utf8').replace(/\r\n/g, '\n');
  const at = (s: string) => { const i = src.indexOf(s); assert.ok(i > 0, s); return i; };
  assert.ok(at("'-Command', baselineClearCodePs(dir)]);") < at("    await prep('');\n"), 'unlinked before the first folder check');
  assert.match(src, /the links in its code cache were not removed: \$\{kept\}/);
  // review w7388 P1: as the install step calls it, only Administrators and SYSTEM are trusted, never the running account
  assert.match(baselineClearCodePs('X'), /^\$okSids = @\('S-1-5-32-544', 'S-1-5-18'\)$/m);
  assert.doesNotMatch(baselineClearCodePs('X'), /GetCurrent/);
});

test('w8941: a runner status that is old only because the PC was off for days raises no prompt; a runner that really stopped still does, once', () => {
  const name = 'runner-0123456789ab.ps1';
  const status = (at: string, effective = 'warn') => parseBaselineStatus(`at=${at}\nos=windows\nmachine=lothlaptop\nsha=${'a'.repeat(40)}\nlocal=warn\nrepo=warn\neffective=${effective}\nresult=x\n`);
  const h = 3600_000;
  // LothLaptop, 2026-12-09: its last status from 36 h before it came back online; the update ran 28 s after
  const back = Date.parse('2026-12-09T05:23:07Z');
  const old = status('2026-12-07T17:11:00Z');
  const heal = (drift: string[], declined?: { at: string; why: string; items: string[] }) => helperHealDecision({ update: true, elevated: false, console: false, desktop: true, heal: 'on', drift, declined });
  const read = (st: BaselineStatus | undefined, seen: OldStatusSeen | undefined, now: number, state: 'current' | 'stale' = 'current', local: 'warn' | 'enforce' = 'warn') => {
    const w = baselineOldStatusWait(st, seen, now);
    const d = baselineRunnerDrift(state, local, name, st, now, undefined, w.wait);
    return { seen: w.seen, drift: d ? [d] : [] };
  };

  // a stale status after a long offline: unread, so no prompt
  const first = read(old, undefined, back + 28_000);
  assert.deepEqual(first.drift, [`baselineRunner unread old-status ${name}`]);
  assert.equal(heal(first.drift).run, false, 'only an unread entry: no UAC prompt');
  // the runner's missed hour runs on waking: a fresh status ends the wait and drops the record
  const after = read(status('2026-12-09T05:24:00Z'), first.seen, back + 40 * 60_000);
  assert.deepEqual(after, { seen: undefined, drift: [] });
  // an enforce runner of another install with an old status may replace itself on its first hour back: waited for too
  assert.deepEqual(read(status('2026-12-07T17:11:00Z', 'enforce'), undefined, back, 'stale', 'enforce').drift, [`baselineRunner unread old-status ${name}`]);
  // a runner not this install's under warn is real drift, old status or not: it still prompts
  assert.deepEqual(read(old, undefined, back, 'stale').drift, [`baselineRunner stale ${name}`]);
  assert.equal(heal([`baselineRunner stale ${name}`]).run, true);

  // a task that is really gone: the same old status 2 h after an update first found it is not-running, and prompts
  const later = read(old, first.seen, back + 2 * h + 60_000);
  assert.deepEqual(later.drift, [`baselineRunner not-running ${name}`]);
  assert.equal(later.seen!.first, first.seen!.first);
  const asked = heal(later.drift);
  assert.equal(asked.run, true, 'a fresh read showing real drift still prompts');
  // declined: not asked again for the same, only when something new is missing
  const declined = { at: new Date(back + 2 * h).toISOString(), why: 'declined', items: later.drift };
  assert.equal(heal(read(old, later.seen, back + 5 * h).drift, declined).run, false, 'a declined prompt is not repeated');
  assert.equal(heal([...read(old, later.seen, back + 5 * h).drift, 'readLogTask missing'], declined).run, true, 'something new missing asks again');
  // waiting, the entry is unread, so it never counts as new against a declined not-running either
  assert.equal(heal(first.drift, declined).run, false);

  // the wait starts over after a gap longer than the status limit (the PC may have been off again), and for another status
  assert.equal(baselineOldStatusWait(old, first.seen, back + 30 * h).wait, true);
  assert.equal(baselineOldStatusWait(old, { ...first.seen!, at: '2026-12-06T00:00:00Z' }, back + 3 * h).wait, true);
  assert.equal(baselineOldStatusWait(old, { at: old!.at, first: 'x', last: 'y' }, back + 3 * h).wait, true, 'an unreadable record waits');
  assert.equal(baselineOldStatusWait(old, { at: old!.at, first: new Date(back + 9 * h).toISOString(), last: new Date(back).toISOString() }, back + 3 * h).wait, true, 'a first sight ahead of the clock is not believed');
  assert.deepEqual(baselineOldStatusWait(undefined, first.seen, back), { wait: false, seen: undefined }, 'no status yet: nothing to wait for (and no drift)');
  // without the wait (an elevated or console update reads the same way as before), the old status is not-running as before
  assert.equal(baselineRunnerDrift('current', 'warn', name, old, back), `baselineRunner not-running ${name}`);

  // the record round-trips through the root, and an absent one is removed
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8941-'));
  try {
    assert.equal(readOldStatusSeen(root), undefined);
    writeOldStatusSeen(root, first.seen);
    assert.deepEqual(readOldStatusSeen(root), first.seen);
    writeOldStatusSeen(root, undefined);
    assert.equal(readOldStatusSeen(root), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

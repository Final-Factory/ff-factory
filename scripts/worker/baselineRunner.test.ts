// w7248: the baseline runner (lothsahn: "a small root/SYSTEM baseline runner on every OS, installed once, that fetches
// ff-factory main itself and takes no input from workers"), warn only. The pure parts everywhere; the runner itself run for
// real against a local server standing in for GitHub: the PowerShell runner on Windows, the sh runner on Linux and macOS.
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
import { BASELINE_STEP_SRC, MACHINE_RE, RUNNER_PS1_SRC, RUNNER_SH_SRC, baselineDir, baselineLine, baselineRunnerState, baselineStepArgs, baselineTaskXml, lowerMode, parseBaselineStatus, repoMode, runnerConf, runnerFile } from './baselineRunner.ts';
import { READ_LOG_TASK_SDDL } from './readLogTask.ts';

const REPO_CONF = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'deploy', 'baseline-runner.conf'), 'utf8');

test('w7248: the repo\'s mode for a machine: its own line, else the default, else off; anything unknown is off', () => {
  assert.equal(repoMode(REPO_CONF, 'lothdesktop'), 'warn', 'main ships warn for every machine');
  assert.doesNotMatch(REPO_CONF, /^(default|machine\s+\S+)\s+enforce\s*$/m, 'enforce is its own PR, on lothsahn\'s go');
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- the runner itself, against a local stand-in for GitHub ----

type Site = { sha: string; conf: string | undefined; tar: Buffer; hits: string[] };

function tinyRepo(tmp: string): { sha: string; tar: Buffer; otherTar: Buffer } {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'scripts', 'worker'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'scripts', 'worker', 'elevatedRun.ts'), '// the elevated steps\n');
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

    // enforce in the repo: not built, acts as warn and says so
    site.conf = 'default warn\nmachine lothdesktop enforce\n';
    fs.writeFileSync(path.join(r.dir, 'runner.conf'), runnerConf('lothdesktop', 'mode=enforce\n'));
    o = await r.go(srv.base);
    assert.equal(o.code, 0, o.out);
    assert.match(status(r.dir)!.result, /^enforce is not built yet \(w7248\): acted as warn/);
    fs.writeFileSync(path.join(r.dir, 'runner.conf'), runnerConf('lothdesktop'));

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
    fs.rmSync(tmp, { recursive: true, force: true });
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
    fs.rmSync(tmp, { recursive: true, force: true });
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// w5999: the macOS and Windows CI runners' temp folders inside the worker root (machine/runnerEnv.ts).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import {
  FIRST_LOOK_MS,
  GIVE_UP_MS,
  RESTART_SETTLE_MS,
  RunnerEnv,
  envFileValues,
  envTempFile,
  hasEnv,
  keepOriginal,
  launchctlEnv,
  seenText,
  plistEnv,
  plistRunner,
  runnerEnvOps,
  runnerEnvTempDir,
  wantedEnv,
  winRelaunchScript,
  withEnv,
  type EnvRunner,
  type RunnerEnvDeps,
  type RunnerEnvState,
} from '../machine/runnerEnv.ts';
import { COOLDOWN_MS } from '../machine/runnerUnits.ts';
import { HEALS_PER_DAY, HEAL_WINDOW_MS, type RunnerHealMode, runnerEnvHealLine, runnerHealMode } from '../machine/runnerHeal.ts';

test('runnerEnvTempDir: _tmp inside ffw, runner-tmp/<folder> outside, Windows paths case-insensitive and native', () => {
  assert.equal(runnerEnvTempDir('V:\\ffw\\ffu-runners\\ffu-lothdesktop-1', 'V:\\ffw', 'win32'), 'V:\\ffw\\ffu-runners\\ffu-lothdesktop-1\\_tmp');
  assert.equal(runnerEnvTempDir('v:/FFW/ffu-runners/x', 'V:\\ffw', 'win32'), 'v:\\FFW\\ffu-runners\\x\\_tmp');
  assert.equal(runnerEnvTempDir('C:\\actions-runner', 'F:\\ffw', 'win32'), 'F:\\ffw\\runner-tmp\\actions-runner');
  assert.equal(runnerEnvTempDir('/Users/b/ffw/ffu-runners/ffu-m3-2', '/Users/b/ffw', 'darwin'), '/Users/b/ffw/ffu-runners/ffu-m3-2/_tmp');
  assert.equal(runnerEnvTempDir('/Users/b/actions-runner', '/Users/b/ffw', 'darwin'), '/Users/b/ffw/runner-tmp/actions-runner');
  // a sibling whose name starts with the root's is outside it
  assert.equal(runnerEnvTempDir('/Users/b/ffw2/r', '/Users/b/ffw', 'darwin'), '/Users/b/ffw/runner-tmp/r');
  assert.equal(runnerEnvTempDir('/Users/b/r', undefined, 'darwin'), undefined);
});

test('wantedEnv and hasEnv: Windows gets TEMP, TMP and TMPDIR, and its names match in any case', () => {
  assert.deepEqual(wantedEnv('X', 'darwin'), [['TMPDIR', 'X'], ['DOTNET_EnableDiagnostics', '0'], ['GITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT', '300']]);
  const w = wantedEnv('V:\\t', 'win32');
  assert.deepEqual(w.map(([k]) => k), ['TEMP', 'TMP', 'TMPDIR', 'DOTNET_EnableDiagnostics', 'GITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT']);
  assert.ok(hasEnv(new Map([['temp', 'V:\\t'], ['Tmp', 'V:\\t'], ['TMPDIR', 'V:\\t'], ['DOTNET_ENABLEDIAGNOSTICS', '0'], ['github_actions_runner_channel_timeout', '300']]), w, 'win32'));
  // w9116: a .env without the channel timeout is rewritten (and its idle listener restarted once), so a worker slow to
  // start is not killed at 30 s and its job lost at its 10-minute lock
  assert.ok(!hasEnv(new Map([['TEMP', 'V:\\t'], ['TMP', 'V:\\t'], ['TMPDIR', 'V:\\t'], ['DOTNET_EnableDiagnostics', '0']]), w, 'win32'));
  assert.ok(!hasEnv(new Map([['tmpdir', 'X'], ['DOTNET_EnableDiagnostics', '0']]), wantedEnv('X', 'darwin'), 'darwin'));
  assert.ok(!hasEnv(new Map([['TEMP', 'V:\\t']]), w, 'win32'));
});

test('withEnv: rewrites a wanted key in place, drops its repeats, adds the missing ones, keeps CRLF and the rest', () => {
  const before = 'CARGO_HOME=V:\\ffw\\cargo\r\nTEMP=C:\\Users\\x\\AppData\\Local\\Temp\r\nPATH=a;b\r\ntemp=old\r\n';
  const after = withEnv(before, wantedEnv('V:\\r\\_tmp', 'win32'), 'win32');
  assert.equal(after, 'CARGO_HOME=V:\\ffw\\cargo\r\nTEMP=V:\\r\\_tmp\r\nPATH=a;b\r\nTMP=V:\\r\\_tmp\r\nTMPDIR=V:\\r\\_tmp\r\nDOTNET_EnableDiagnostics=0\r\nGITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT=300\r\n');
  assert.ok(hasEnv(envFileValues(after), wantedEnv('V:\\r\\_tmp', 'win32'), 'win32'));
  // idempotent
  assert.equal(withEnv(after, wantedEnv('V:\\r\\_tmp', 'win32'), 'win32'), after);
  assert.equal(withEnv(undefined, [['A', '1']], 'win32'), 'A=1\r\n');
  assert.equal(withEnv('B=2', [['A', '1']], 'darwin'), 'B=2\nA=1\n');
});

test('envFileValues: the last line of a key wins, as Runner.Listener LoadAndSetEnv reads it', () => {
  const m = envFileValues('A=1\nnot a line\n=x\nA=2\nB=c=d\n');
  assert.equal(m.get('A'), '2');
  assert.equal(m.get('B'), 'c=d');
  assert.equal(m.size, 2);
});

test('plistRunner and plistEnv: a LaunchAgent running <dir>/runsvc.sh of a configured runner', () => {
  const j = { Label: 'actions.runner.Final-Factory-ffu.ffu-m3-2', ProgramArguments: ['/Users/b/ffw/ffu-runners/ffu-m3-2/runsvc.sh'], EnvironmentVariables: { ACTIONS_RUNNER_SVC: '1', N: 3 } };
  const has = (p: string) => p === '/Users/b/ffw/ffu-runners/ffu-m3-2/.runner';
  assert.deepEqual(plistRunner(j, '/p.plist', has), { name: j.Label, root: '/Users/b/ffw/ffu-runners/ffu-m3-2', plist: '/p.plist' });
  assert.equal(plistRunner(j, '/p.plist', () => false), undefined);
  assert.equal(plistRunner({ Label: 'x', ProgramArguments: ['/bin/sh'] }, '/p', () => true), undefined);
  assert.equal(plistRunner(null, '/p', () => true), undefined);
  assert.deepEqual([...plistEnv(j)], [['ACTIONS_RUNNER_SVC', '1']]);
  assert.equal(plistEnv({}).size, 0);
});

test('launchctlEnv: reads the job environment block only, undefined when there is none', () => {
  const out = [
    'gui/501/actions.runner.x = {',
    '\tactive count = 1',
    '\tenvironment = {',
    '\t\tACTIONS_RUNNER_SVC => 1',
    '\t\tTMPDIR => /Users/b/ffw/runner-tmp/actions-runner',
    '\t}',
    '',
    '\tdefault environment = {',
    '\t\tPATH => /usr/bin:/bin',
    '\t\tTMPDIR => /var/folders/x/T/',
    '\t}',
    '',
    '\tinherited environment = {',
    '\t\tSSH_AUTH_SOCK => /private/tmp/x',
    '\t}',
    '}',
  ].join('\n');
  assert.deepEqual([...launchctlEnv(out)!], [['ACTIONS_RUNNER_SVC', '1'], ['TMPDIR', '/Users/b/ffw/runner-tmp/actions-runner']]);
  assert.equal(launchctlEnv(out.replace('\tenvironment = {', '\tsomething = {')), undefined);
  assert.equal(launchctlEnv(undefined), undefined);
  assert.equal(launchctlEnv('\tenvironment = {\n\t\tA => 1\n'), undefined); // cut short
});

test('winRelaunchScript: TerminateProcess with exit code 2, only of a Runner.Listener, refuses a bad pid', () => {
  const s = winRelaunchScript(64860);
  assert.match(s, /TerminateProcess\(h, 2\)/);
  assert.match(s, /OpenProcess\(0x0001/);
  assert.match(s, /Get-Process -Id 64860/);
  assert.match(s, /'Runner\.Listener'/);
  assert.throws(() => winRelaunchScript(0));
  assert.throws(() => winRelaunchScript(1.5));
});

test('keepOriginal: copies a file once and never over an earlier copy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w5999-'));
  try {
    const f = path.join(dir, '.env');
    fs.writeFileSync(f, 'A=1\n');
    keepOriginal(dir, 'r/1', f, '.env');
    fs.writeFileSync(f, 'A=2\n');
    keepOriginal(dir, 'r/1', f, '.env');
    assert.equal(fs.readFileSync(path.join(dir, 'tmp-daemon', 'runner-env', 'r_1.env.orig'), 'utf8'), 'A=1\n');
    keepOriginal(dir, 'none', path.join(dir, 'missing'), '.env');
    assert.ok(!fs.existsSync(path.join(dir, 'tmp-daemon', 'runner-env', 'none.env.orig')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// runs on every OS: the census names the folder in another case (and with forward slashes) only where that resolves
test('runnerEnvOps on Windows: finds ffu-runners, writes .env keeping its original, skips a service runner', async () => {
  const ffw = fs.mkdtempSync(path.join(os.tmpdir(), 'w5999-'));
  try {
    const r1 = path.join(ffw, 'ffu-runners', 'ffu-x-1');
    fs.mkdirSync(r1, { recursive: true });
    fs.writeFileSync(path.join(r1, '.runner'), '{}');
    fs.writeFileSync(path.join(r1, '.env'), 'PATH=a\r\n');
    fs.mkdirSync(path.join(ffw, 'ffu-runners', 'not-a-runner'));
    const ops = runnerEnvOps({ platform: 'win32', workerRoot: ffw, home: ffw, uid: 0, exec: async () => '' });
    const census: RunnerCensus = { listeners: [{ pid: 9, root: process.platform === 'win32' ? r1.replace(/\\/g, '/').toUpperCase() : r1, busy: false }], workers: [], leftovers: [] };
    const rs = await ops.runners(census);
    assert.equal(rs.length, 1, JSON.stringify(rs));
    const r = rs.find((x) => x.name.toLowerCase() === 'ffu-x-1')!;
    // ops.tempDir makes a Windows path (runnerEnvTempDir, tested above), which resolves only on Windows
    const want = wantedEnv(path.join(r1, '_tmp'), 'win32');
    assert.ok(!hasEnv((await ops.configured(r))!, want, 'win32'));
    await ops.configure(r, want);
    assert.ok(hasEnv((await ops.configured(r))!, want, 'win32'));
    assert.equal(fs.readFileSync(path.join(ffw, 'tmp-daemon', 'runner-env', `${r.name}.env.orig`), 'utf8'), 'PATH=a\r\n');
    assert.equal(await ops.unrestartable!(r, 9), undefined);
    fs.writeFileSync(path.join(r1, '.service'), 'x');
    assert.match((await ops.unrestartable!(r, 9))!, /Windows service/);
    assert.equal((await ops.configured({ name: 'n', root: path.join(ffw, 'nothing') }))!.size, 0);
  } finally {
    fs.rmSync(ffw, { recursive: true, force: true });
  }
});

test('runnerEnvOps on macOS: plutil writes the keys, adding EnvironmentVariables when there is none', async () => {
  const ffw = fs.mkdtempSync(path.join(os.tmpdir(), 'w5999-'));
  try {
    const plist = path.join(ffw, 'actions.runner.x.plist');
    fs.writeFileSync(plist, '<plist/>');
    const calls: string[][] = [];
    const ops = runnerEnvOps({
      platform: 'darwin',
      workerRoot: ffw,
      home: ffw,
      uid: 501,
      exec: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return cmd === 'plutil' && args[0] === '-convert' ? JSON.stringify({ Label: 'actions.runner.x' }) : '';
      },
    });
    const r: EnvRunner = { name: 'actions.runner.x', root: '/Users/b/actions-runner', plist };
    await ops.configure(r, wantedEnv('/t', 'darwin'));
    assert.deepEqual(calls.slice(1), [
      ['plutil', '-insert', 'EnvironmentVariables', '-xml', '<dict/>', plist],
      ['plutil', '-replace', 'EnvironmentVariables.TMPDIR', '-string', '/t', plist],
      ['plutil', '-replace', 'EnvironmentVariables.DOTNET_EnableDiagnostics', '-string', '0', plist],
      ['plutil', '-replace', 'EnvironmentVariables.GITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT', '-string', '300', plist],
      ['plutil', '-replace', 'KeepAlive', '-bool', 'true', plist],
    ]);
    assert.ok(fs.existsSync(path.join(ffw, 'tmp-daemon', 'runner-env', 'actions.runner.x.plist.orig')));
    calls.length = 0;
    await ops.restart(r, 5);
    assert.deepEqual(calls, [
      ['launchctl', 'bootout', 'gui/501/actions.runner.x'],
      ['launchctl', 'bootstrap', 'gui/501', plist],
    ]);
  } finally {
    fs.rmSync(ffw, { recursive: true, force: true });
  }
});

test('envTempFile: one name per writer, so two daemons never share a temp file; configure leaves none behind (w6945)', async () => {
  const f = path.join('V:', 'ffw', 'ffu-runners', 'ffu-x-1', '.env');
  assert.notEqual(envTempFile(f, 'V:/ffw', 10), envTempFile(f, 'V:/ffw/ben-factory/worker', 10));
  assert.notEqual(envTempFile(f, 'V:/ffw', 10), envTempFile(f, 'V:/ffw', 11));
  assert.equal(envTempFile(f, 'V:/ffw', 10), envTempFile(f, 'v:/FFW', 10));
  assert.ok(envTempFile(f, 'V:/ffw', 10).startsWith(`${f}.ff-tmp-`));
  const ffw = fs.mkdtempSync(path.join(os.tmpdir(), 'w6945-'));
  try {
    const r1 = path.join(ffw, 'ffu-runners', 'ffu-x-1');
    fs.mkdirSync(r1, { recursive: true });
    fs.writeFileSync(path.join(r1, '.env'), 'PATH=a\n');
    const ops = runnerEnvOps({ platform: 'win32', workerRoot: ffw, home: ffw, uid: 0, exec: async () => '' });
    await ops.configure({ name: 'ffu-x-1', root: r1 }, wantedEnv(path.join(r1, '_tmp'), 'win32'));
    assert.deepEqual(fs.readdirSync(r1).sort(), ['.env']);
  } finally {
    fs.rmSync(ffw, { recursive: true, force: true });
  }
});

test('configure: a directory at the old shared temp name does not stop the write, and a failed write leaves no temp file (w6945)', async () => {
  const ffw = fs.mkdtempSync(path.join(os.tmpdir(), 'w6945b-'));
  try {
    const r1 = path.join(ffw, 'ffu-runners', 'ffu-x-1');
    fs.mkdirSync(path.join(r1, '.env.ff-tmp'), { recursive: true });
    fs.writeFileSync(path.join(r1, '.env'), 'PATH=a\n');
    const ops = runnerEnvOps({ platform: 'win32', workerRoot: ffw, home: ffw, uid: 0, exec: async () => '' });
    const r ={ name: 'ffu-x-1', root: r1 };
    await ops.configure(r, wantedEnv(path.join(r1, '_tmp'), 'win32'));
    assert.ok(fs.readFileSync(path.join(r1, '.env'), 'utf8').includes('TEMP='));
    // a rename that fails (the target is a directory) removes the writer's temp file
    fs.rmSync(path.join(r1, '.env'));
    fs.mkdirSync(path.join(r1, '.env'));
    await assert.rejects(ops.configure(r, wantedEnv(path.join(r1, '_tmp'), 'win32')));
    assert.deepEqual(fs.readdirSync(r1).sort(), ['.env', '.env.ff-tmp']);
  } finally {
    fs.rmSync(ffw, { recursive: true, force: true });
  }
});

test('RunnerEnv: a .env that already holds the wanted values is not written, and nothing is logged as written (w6945)', async () => {
  const h = harness({ current: true });
  h.setConf(new Map([['PATH', 'a'], ...wantedEnv(TMP, 'win32')]));
  await h.env.tick();
  await h.env.tick();
  assert.ok(!h.did.includes('configure'), h.did.join());
  assert.ok(!h.lines.some((l) => /wrote /.test(l)), h.lines.join('\n'));
});

// The class, with fakes

const ROOT = 'V:\\ffw\\ffu-runners\\ffu-x-1';
const MAC_ROOT = '/Users/benryding/lens-scout-runner';
const TMP = `${ROOT}\\_tmp`;

function harness(o: { busyLog?: string; current?: boolean | undefined; ops?: boolean; held?: boolean; seen?: string; mode?: RunnerHealMode; platform?: 'win32' | 'darwin'; owns?: boolean } = {}) {
  let now = 1_000_000;
  let state: RunnerEnvState | undefined;
  let conf = new Map<string, string>([['PATH', 'a']]);
  // the census names a Windows root with forward slashes; a macOS one as it is
  const croot = o.platform === 'darwin' ? MAC_ROOT : 'V:/ffw/ffu-runners/ffu-x-1';
  let census: RunnerCensus = { listeners: [{ pid: 7, root: croot, busy: false }], workers: [], leftovers: [] };
  const lines: string[] = [];
  const did: string[] = [];
  const paused = new Set<number>();
  const r: EnvRunner = o.platform === 'darwin' ? { name: 'ffu-x-1', root: MAC_ROOT, plist: '/p.plist' } : { name: 'ffu-x-1', root: ROOT };
  const deps: RunnerEnvDeps = {
    platform: o.platform ?? 'win32',
    runners: async () => [r],
    tempDir: () => TMP,
    configured: async () => new Map(conf),
    configure: async (_r, want) => {
      did.push('configure');
      conf = new Map([...conf, ...want]);
    },
    current: async () => o.current,
    seen: async () => o.seen,
    healMode: () => o.mode ?? 'warn',
    restart: async (_r, pid) => {
      did.push(`restart ${pid}`);
      census = { listeners: [], workers: [], leftovers: [] };
    },
    alive: async (x, c) => c.listeners.some((l) => l.root.toLowerCase() === x.root.replace(/\\/g, '/').toLowerCase()),
    ...(o.owns === undefined ? {} : { owns: () => o.owns! }),
    start: async () => {
      did.push('start');
      return 'scheduled task';
    },
    held: () => !!o.held,
    opsRunner: () => !!o.ops,
    census: async () => census,
    diag: () => o.busyLog,
    paused: () => paused,
    readState: () => (state ? JSON.parse(JSON.stringify(state)) : undefined),
    writeState: (s) => {
      state = JSON.parse(JSON.stringify(s));
    },
    log: (t) => lines.push(t),
    now: () => now,
  };
  return {
    env: new RunnerEnv(deps),
    deps,
    did,
    lines,
    paused,
    state: () => state,
    setState: (s: RunnerEnvState) => (state = s),
    advance: (ms: number) => (now += ms),
    setCensus: (c: RunnerCensus) => (census = c),
    setConf: (c: Map<string, string>) => (conf = c),
    back: (pid: number) => (census = { listeners: [{ pid, root: croot, busy: false }], workers: [], leftovers: [] }),
  };
}

test('RunnerEnv: writes the configuration, then restarts the idle listener once on the next pass, and never again', async () => {
  const h = harness({ current: false });
  await h.env.tick();
  assert.deepEqual(h.did, ['configure']);
  await h.env.tick();
  assert.deepEqual(h.did, ['configure', 'restart 7']);
  assert.equal(h.state()!.done['ffu-x-1'], TMP);
  assert.equal(h.state()!.restarting.length, 1);
  h.back(8);
  for (let i = 0; i < 10; i++) {
    h.advance(COOLDOWN_MS);
    await h.env.tick();
  }
  assert.deepEqual(h.did, ['configure', 'restart 7'], 'restarted once only');
  assert.equal(h.state()!.restarting.length, 0, 'back for good once settled');
  assert.ok(h.lines.some((l) => /is back after its restart/.test(l)));
  // a new daemon run (a fresh class) reads the state and does not restart it either
  const again = new RunnerEnv({ ...h.deps });
  await again.tick();
  assert.deepEqual(h.did, ['configure', 'restart 7']);
});

test('RunnerEnv: a listener already started with it is left alone', async () => {
  const h = harness({ current: true });
  await h.env.tick();
  await h.env.tick();
  assert.deepEqual(h.did, ['configure']);
});

test('RunnerEnv: unreadable listener environment is said once and restarts nothing', async () => {
  const h = harness({ current: undefined });
  for (let i = 0; i < 4; i++) await h.env.tick();
  assert.deepEqual(h.did, ['configure']);
  assert.equal(h.lines.filter((l) => /could not tell whether listener/.test(l)).length, 1);
});

test('RunnerEnv: never restarts a busy, worker-running, paused or operations runner', async () => {
  for (const kind of ['busy', 'worker', 'paused', 'log', 'ops'] as const) {
    const h = harness({ current: false, ops: kind === 'ops', busyLog: kind === 'log' ? '[2026-11-26 10:00:00Z INFO JobDispatcher] Job request 1 received.' : undefined });
    if (kind === 'busy') h.setCensus({ listeners: [{ pid: 7, root: 'V:/ffw/ffu-runners/ffu-x-1', busy: true }], workers: [], leftovers: [] });
    if (kind === 'worker') h.setCensus({ listeners: [{ pid: 7, root: 'V:/ffw/ffu-runners/ffu-x-1', busy: false }], workers: [{ pid: 9, root: 'v:/ffw/ffu-runners/FFU-X-1' }], leftovers: [] });
    if (kind === 'paused') h.paused.add(7);
    await h.env.tick();
    await h.env.tick();
    assert.deepEqual(h.did, ['configure'], kind);
  }
});

test('RunnerEnv: a fresh census just before the restart wins over the pass census', async () => {
  const h = harness({ current: false });
  await h.env.tick(); // configure
  let n = 0;
  const census = h.deps.census;
  h.deps.census = async () => (++n === 2 ? { listeners: [{ pid: 7, root: 'V:/ffw/ffu-runners/ffu-x-1', busy: true }], workers: [], leftovers: [] } : census());
  await h.env.tick();
  assert.deepEqual(h.did, ['configure']);
  assert.equal(h.state(), undefined, 'nothing recorded for a runner not restarted');
});

test('RunnerEnv: a runner gone after its restart is started again after two looks, at most every 10 minutes, never while held', async () => {
  const h = harness({ current: false });
  await h.env.tick();
  await h.env.tick(); // restart; census now empty
  assert.deepEqual(h.did, ['configure', 'restart 7']);
  await h.env.tick(); // too soon to look
  h.advance(FIRST_LOOK_MS);
  await h.env.tick(); // first miss
  assert.ok(!h.did.includes('start'));
  h.advance(60_000);
  await h.env.tick(); // second miss: started
  assert.equal(h.did.filter((d) => d === 'start').length, 1);
  h.advance(60_000);
  await h.env.tick();
  assert.equal(h.did.filter((d) => d === 'start').length, 1, 'not again within 10 minutes');
  h.advance(10 * 60_000);
  await h.env.tick();
  assert.equal(h.did.filter((d) => d === 'start').length, 2);
  // back, then settled
  h.back(11);
  h.advance(RESTART_SETTLE_MS);
  await h.env.tick();
  assert.equal(h.state()!.restarting.length, 0);
});

test('RunnerEnv: a runner that exits 5 again after recovery started it is started again (the settle counts from that start)', async () => {
  const h = harness({ current: false });
  await h.env.tick();
  await h.env.tick(); // restart at t0; census empty
  const gone = { listeners: [], workers: [], leftovers: [] };
  h.back(8); // the relaunched listener retries its session conflict...
  h.advance(4 * 60_000);
  await h.env.tick();
  h.setCensus(gone); // ...and exits 5 at 4 minutes
  h.advance(60_000);
  await h.env.tick();
  h.advance(60_000);
  await h.env.tick(); // two looks: started
  assert.equal(h.did.filter((d) => d === 'start').length, 1);
  assert.ok(h.state()!.restarting[0].startedAt, 'the start is kept in the state file');
  h.back(9); // the started one conflicts too...
  h.advance(4 * 60_000);
  await h.env.tick();
  assert.equal(h.state()!.restarting.length, 1, 'not back for good 10 minutes after the first restart: 4 after its start');
  h.setCensus(gone); // ...and exits 5 again
  for (let i = 0; i < 6; i++) {
    h.advance(60_000);
    await h.env.tick();
  }
  assert.equal(h.did.filter((d) => d === 'start').length, 2, 'started again, 10 minutes after the last start');
  h.back(10);
  h.advance(RESTART_SETTLE_MS);
  await h.env.tick();
  assert.equal(h.state()!.restarting.length, 0);
  // a new daemon run keeps the start time: it waits START_EVERY_MS from it, not from its own start
  const h2 = harness({ current: false });
  h2.setState({ restarting: [{ name: 'ffu-x-1', root: ROOT, at: 1_000_000 - 20 * 60_000, pid: 7, startedAt: 1_000_000 - 60_000 }], done: { 'ffu-x-1': TMP } });
  h2.setCensus(gone);
  for (let i = 0; i < 3; i++) {
    h2.advance(60_000);
    await h2.env.tick();
  }
  assert.ok(!h2.did.includes('start'), 'not within 10 minutes of the kept start');
});

test('RunnerEnv: recovery waits while a hold has the runners, and gives up after a day, said', async () => {
  const held = harness({ current: false, held: true });
  held.setState({ restarting: [{ name: 'ffu-x-1', root: ROOT, at: 1_000_000, pid: 7 }], done: { 'ffu-x-1': TMP } });
  held.setCensus({ listeners: [], workers: [], leftovers: [] });
  for (let i = 0; i < 5; i++) {
    held.advance(FIRST_LOOK_MS);
    await held.env.tick();
  }
  assert.ok(!held.did.includes('start'));
  const h = harness({ current: false });
  h.setState({ restarting: [{ name: 'ffu-x-1', root: ROOT, at: 1_000_000, pid: 7 }], done: { 'ffu-x-1': TMP } });
  h.setCensus({ listeners: [], workers: [], leftovers: [] });
  h.advance(GIVE_UP_MS + 1);
  await h.env.tick();
  await h.env.tick();
  assert.ok(!h.did.includes('start'));
  assert.equal(h.state()!.restarting.length, 0);
  assert.ok(h.lines.some((l) => /no longer started by this/.test(l)));
});

test('RunnerEnv: a failed write is said once and nothing is restarted; a failing step never throws', async () => {
  const h = harness({ current: false });
  h.deps.configure = async () => {
    throw new Error('EPERM');
  };
  await h.env.tick();
  await h.env.tick();
  assert.equal(h.lines.filter((l) => /could not write its configuration/.test(l)).length, 1);
  assert.ok(!h.did.some((d) => d.startsWith('restart')));
  h.deps.census = async () => {
    throw new Error('ps failed');
  };
  await h.env.tick();
  assert.ok(h.lines.some((l) => /ps failed/.test(l)));
});

// w7013: a later mismatch after the one restart is a heal (machine/runnerHeal.ts)

test('runnerEnvHealLine: the start-up line names the mode the heal will use, every value', () => {
  assert.equal(runnerEnvHealLine('enforce'), 'runner env heal: enforce (w7013)');
  assert.equal(runnerEnvHealLine('off'), 'runner env heal: off (w7013)');
  assert.equal(runnerEnvHealLine('warn'), 'runner env heal: warn (w7013)');
  assert.equal(runnerEnvHealLine(undefined), 'runner env heal: warn (the default: daemon.json has no runnerEnvHeal) (w7013)');
  assert.equal(runnerEnvHealLine('ENFORCE'), 'runner env heal: warn (daemon.json runnerEnvHeal "ENFORCE" is not off, warn or enforce) (w7013)');
});

test('runnerHealMode: only "off" and "enforce" are taken as given; unset or anything else is "warn"', () => {
  assert.equal(runnerHealMode('off'), 'off');
  assert.equal(runnerHealMode('enforce'), 'enforce');
  for (const v of [undefined, null, 'warn', 'ENFORCE', 1, {}]) assert.equal(runnerHealMode(v), 'warn');
});

test('seenText and macOS seen: the m5 lens-scout job loaded with ben-factory TMPDIR while its plist has ffw (w7012)', async () => {
  const want = wantedEnv('/Users/benryding/ffw/runner-tmp/lens-scout', 'darwin');
  const loaded = ['gui/501/actions.runner.bryding-lens-scout.m5-lens-scout = {', '\tenvironment = {', '\t\tTMPDIR => /Users/benryding/ben-factory/worker/runner-tmp/lens-scout', '\t\tDOTNET_EnableDiagnostics => 0', '\t\tGITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT => 300', '\t}', '}'].join('\n');
  assert.equal(seenText(launchctlEnv(loaded)!, want, 'darwin'), 'TMPDIR=/Users/benryding/ben-factory/worker/runner-tmp/lens-scout');
  // w9116: a job loaded before the channel timeout was written names it unset
  const before = loaded.replace('\t\tGITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT => 300\n', '');
  assert.equal(seenText(launchctlEnv(before)!, want, 'darwin'), 'TMPDIR=/Users/benryding/ben-factory/worker/runner-tmp/lens-scout, GITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT=(unset)');
  assert.equal(seenText(new Map([['tmpdir', '/x']]), [['TMPDIR', '/x']], 'win32'), '', 'Windows names in any case');
  assert.equal(seenText(new Map(), [['DOTNET_EnableDiagnostics', '0']], 'darwin'), 'DOTNET_EnableDiagnostics=(unset)');
  const ops = runnerEnvOps({ platform: 'darwin', workerRoot: '/Users/benryding/ffw', home: '/Users/benryding', uid: 501, exec: async () => loaded });
  const r: EnvRunner = { name: 'actions.runner.bryding-lens-scout.m5-lens-scout', root: '/Users/benryding/lens-scout-runner', plist: '/p.plist' };
  assert.equal(await ops.seen!(r, 5, want), 'TMPDIR=/Users/benryding/ben-factory/worker/runner-tmp/lens-scout');
  assert.equal(await ops.current(r, 5, want), false);
  const off = runnerEnvOps({ platform: 'darwin', workerRoot: '/w', home: '/h', uid: 501, exec: async () => Promise.reject(new Error('no job')) });
  assert.equal(await off.seen!(r, 5, want), undefined);
});

/** The one restart used (done), the listener still without the values: the state m5's ffw daemon was in. */
function healed(o: Parameters<typeof harness>[0]) {
  const h = harness({ current: false, ...o });
  h.setConf(new Map([['PATH', 'a'], ...wantedEnv(TMP, o?.platform ?? 'win32')]));
  h.setState({ restarting: [], done: { 'ffu-x-1': TMP } });
  return h;
}

test('RunnerEnv (w7013): after its one restart, warn says the heal once and restarts nothing', async () => {
  const h = healed({ seen: 'TMPDIR=/other', mode: 'warn' });
  for (let i = 0; i < 4; i++) {
    await h.env.tick();
    h.advance(COOLDOWN_MS);
  }
  assert.deepEqual(h.did, []);
  assert.equal(h.lines.filter((l) => /^runner units: ffu-x-1 .* has TMPDIR=\/other, not what this daemon wrote .*would restart it once \(w7013, warn/.test(l)).length, 1, h.lines.join('\n'));
});

test('RunnerEnv (w7013): enforce restarts the idle listener once per value seen, never again for one, said each time', async () => {
  const o: { seen?: string; mode: RunnerHealMode; current: boolean } = { seen: 'TMPDIR=/other', mode: 'enforce', current: false };
  const h = harness(o);
  h.setConf(new Map([['PATH', 'a'], ...wantedEnv(TMP, 'win32')]));
  h.setState({ restarting: [], done: { 'ffu-x-1': TMP } });
  await h.env.tick();
  assert.deepEqual(h.did, ['restart 7']);
  assert.match(h.lines.join('\n'), /runner units: ffu-x-1 \(V:\\ffw\\ffu-runners\\ffu-x-1\): idle listener pid 7 has TMPDIR=\/other, not what this daemon wrote \(TEMP=.*DOTNET_EnableDiagnostics=0, GITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT=300\): restarted once for it \(w7013\)/);
  h.back(8);
  for (let i = 0; i < 6; i++) {
    h.advance(COOLDOWN_MS);
    await h.env.tick();
  }
  assert.deepEqual(h.did, ['restart 7'], 'the same value after its heal: left running');
  assert.equal(h.lines.filter((l) => /still has TMPDIR=\/other after its restart for it: left running/.test(l)).length, 1);
  // a new value earns one more; a fresh daemon (a new class on the same state) does not repeat the old one
  o.seen = 'TMPDIR=/third';
  h.advance(COOLDOWN_MS);
  await h.env.tick();
  assert.deepEqual(h.did, ['restart 7', 'restart 8']);
  h.back(9);
  const again = new RunnerEnv({ ...h.deps });
  for (let i = 0; i < 4; i++) {
    h.advance(COOLDOWN_MS);
    await again.tick();
  }
  assert.deepEqual(h.did, ['restart 7', 'restart 8']);
  assert.equal(h.state()!.healed!['ffu-x-1'].length, 2);
  // a listener that has the values now is left alone
  o.current = true;
  o.seen = 'TMPDIR=/fourth';
  h.advance(COOLDOWN_MS);
  await again.tick();
  assert.deepEqual(h.did, ['restart 7', 'restart 8']);
});

test('RunnerEnv (w7013): enforce never heals a busy, paused or operations runner, off says nothing, an unreadable seen is said once, three a day', async () => {
  for (const kind of ['busy', 'paused', 'ops'] as const) {
    const h = healed({ seen: 'TMPDIR=/other', mode: 'enforce', ops: kind === 'ops' });
    if (kind === 'busy') h.setCensus({ listeners: [{ pid: 7, root: 'V:/ffw/ffu-runners/ffu-x-1', busy: true }], workers: [], leftovers: [] });
    if (kind === 'paused') h.paused.add(7);
    await h.env.tick();
    assert.deepEqual(h.did, [], kind);
  }
  const off = healed({ seen: 'TMPDIR=/other', mode: 'off' });
  await off.env.tick();
  assert.deepEqual(off.did, []);
  assert.ok(!off.lines.some((l) => /w7013/.test(l)), off.lines.join('\n'));
  const blind = healed({ mode: 'enforce' });
  await blind.env.tick();
  await blind.env.tick();
  assert.deepEqual(blind.did, []);
  assert.equal(blind.lines.filter((l) => /could not read what listener pid 7 has instead/.test(l)).length, 1);
  const o: { seen?: string; mode: RunnerHealMode; current: boolean } = { seen: 'TMPDIR=/v0', mode: 'enforce', current: false };
  const many = harness(o);
  many.setConf(new Map([['PATH', 'a'], ...wantedEnv(TMP, 'win32')]));
  many.setState({ restarting: [], done: { 'ffu-x-1': TMP } });
  let pid = 7;
  for (let i = 1; i <= 5; i++) {
    await many.env.tick();
    many.back(++pid);
    many.advance(COOLDOWN_MS);
    o.seen = `TMPDIR=/v${i}`;
  }
  assert.equal(many.did.filter((d) => d.startsWith('restart')).length, HEALS_PER_DAY, many.did.join(', '));
  assert.equal(many.lines.filter((l) => /restarted 3 times in 24 h/.test(l)).length, 2);
  many.advance(HEAL_WINDOW_MS);
  await many.env.tick();
  assert.equal(many.did.filter((d) => d.startsWith('restart')).length, HEALS_PER_DAY + 1, 'a day later a new value may be healed again');
});

test('RunnerEnv (w7013, w7045): the m5 case end to end on macOS: enforce restarts the loaded job once for its other TMPDIR, never again', async () => {
  const o: { seen?: string; mode: RunnerHealMode; current: boolean; platform: 'darwin' } = { seen: 'TMPDIR=/Users/benryding/ben-factory/worker/runner-tmp/lens-scout', mode: 'enforce', current: false, platform: 'darwin' };
  const h = healed(o);
  await h.env.tick();
  assert.deepEqual(h.did, ['restart 7'], h.lines.join('\n'));
  assert.match(h.lines.join('\n'), /runner units: ffu-x-1 \(\/Users\/benryding\/lens-scout-runner\): idle listener pid 7 has TMPDIR=\/Users\/benryding\/ben-factory\/worker\/runner-tmp\/lens-scout, not what this daemon wrote \(TMPDIR=.*, DOTNET_EnableDiagnostics=0, GITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT=300\): restarted once for it \(w7013\)/);
  h.back(8);
  for (let i = 0; i < 4; i++) {
    h.advance(COOLDOWN_MS);
    await h.env.tick();
  }
  assert.deepEqual(h.did, ['restart 7']);
});

test('RunnerEnv (w7045): a runner this install does not own, or one whose job worker runs, is never healed', async () => {
  const notMine = healed({ seen: 'TMPDIR=/other', mode: 'enforce', owns: false });
  await notMine.env.tick();
  assert.deepEqual(notMine.did, []);
  const working = healed({ seen: 'TMPDIR=/other', mode: 'enforce' });
  working.setCensus({ listeners: [{ pid: 7, root: 'V:/ffw/ffu-runners/ffu-x-1', busy: false }], workers: [{ pid: 9, root: 'v:/ffw/ffu-runners/FFU-X-1' }], leftovers: [] });
  await working.env.tick();
  await working.env.tick();
  assert.deepEqual(working.did, []);
});

test('RunnerEnv (w7045 F3): the first restart counts toward the three a day, as on Linux', async () => {
  const o: { seen?: string; mode: RunnerHealMode; current: boolean } = { seen: 'TMPDIR=/v1', mode: 'enforce', current: false };
  const h = harness(o);
  await h.env.tick(); // writes .env
  await h.env.tick(); // the first restart
  assert.deepEqual(h.did, ['configure', 'restart 7']);
  assert.equal(h.state()!.healed!['ffu-x-1'].length, 1);
  let pid = 7;
  for (let i = 2; i <= 5; i++) {
    h.back(++pid);
    h.advance(COOLDOWN_MS);
    await h.env.tick();
    o.seen = `TMPDIR=/v${i}`;
  }
  assert.equal(h.did.filter((d) => d.startsWith('restart')).length, HEALS_PER_DAY, h.did.join(', '));
});

test('runnerEnvOps on Windows: seen names when .env last changed', async () => {
  const ffw = fs.mkdtempSync(path.join(os.tmpdir(), 'w7013-'));
  try {
    const r1 = path.join(ffw, 'ffu-runners', 'ffu-x-1');
    fs.mkdirSync(r1, { recursive: true });
    fs.writeFileSync(path.join(r1, '.env'), 'PATH=a\r\n');
    const t = new Date('2026-11-29T03:31:00Z');
    fs.utimesSync(path.join(r1, '.env'), t, t);
    const ops = runnerEnvOps({ platform: 'win32', workerRoot: ffw, home: ffw, uid: 0, exec: async () => '' });
    assert.equal(await ops.seen!({ name: 'ffu-x-1', root: r1 }, 9, wantedEnv(path.join(r1, '_tmp'), 'win32')), '.env changed at 2026-11-29T03:31:00.000Z after it started');
  } finally {
    fs.rmSync(ffw, { recursive: true, force: true });
  }
});

test('RunnerEnv (w7046): under a load-gate hold no listener is restarted for its environment, first or heal', async () => {
  const heal = healed({ seen: 'TMPDIR=/other', mode: 'enforce', held: true });
  await heal.env.tick();
  await heal.env.tick();
  assert.deepEqual(heal.did, []);
  assert.equal(heal.lines.filter((l) => /load-gate hold .*not restarted for its environment/.test(l)).length, 1);
  const o: { current: boolean; held: boolean } = { current: false, held: true };
  const first = harness(o);
  await first.env.tick();
  await first.env.tick();
  assert.deepEqual(first.did, ['configure'], 'held: .env written, no first restart');
  o.held = false;
  first.advance(COOLDOWN_MS);
  await first.env.tick();
  assert.deepEqual(first.did, ['configure', 'restart 7']);
});

test('RunnerEnv: a runner\'s extra values are written with the rest, and a file that has them is left alone (w11484)', async () => {
  const h = harness({ current: true });
  const seen: (string | undefined)[] = [];
  h.deps.extraEnv = async (_r, have) => (seen.push(have.get('HOOK')), [['HOOK', 'x.dll']]);
  await h.env.tick();
  await h.env.tick();
  assert.deepEqual(h.did, ['configure']);
  assert.deepEqual(seen, [undefined, 'x.dll']);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BenchQuiet, PAUSE_CAP_MS, imageOf, isBuildTool, programOf, quietPicks, type QuietHolder, type QuietState } from './benchQuiet.ts';
import { sendSignal } from './benchRunners.ts';
import { readEnvs } from './leftovers.ts';
import { winSuspendScript } from './loadRunners.ts';
import type { ProcEnv } from './leftovers.ts';
import type { Proc } from './unity.ts';

// w7737: during w7664's exclusive turn on LothDesktop (ticket t00001293) other sessions ran cargo, clippy, a build.sh and a
// release ffu-server beside the timing (w7719). Holder session "hold0000", others "other111" and "other222".
const H: QuietHolder = { ticket: 't00001293', session: 'hold0000', ownerPid: 100 };
const PROCS: Proc[] = [
  { pid: 1, ppid: 0, cmd: 'init' },
  // the holder: its shell, its own cargo and the timed run's player under its process
  { pid: 100, ppid: 1, cmd: 'bash' },
  { pid: 101, ppid: 100, cmd: '/home/u/.cargo/bin/cargo build --release' },
  { pid: 102, ppid: 101, cmd: '/home/u/.rustup/toolchains/stable/bin/rustc --crate-name ffu' },
  // the holder session's cargo started from another shell (not under ownerPid): kept by FF_SESSION_ID
  { pid: 110, ppid: 1, cmd: 'cargo test' },
  // another session: cargo, its rustc and linker, clippy, a build script, a release ffu-server, its claude and node
  { pid: 200, ppid: 1, cmd: 'claude' },
  { pid: 201, ppid: 200, cmd: 'bash -c ./build.sh' },
  { pid: 202, ppid: 201, cmd: 'cargo build' },
  { pid: 203, ppid: 202, cmd: 'rustc --crate-name sim' },
  { pid: 204, ppid: 202, cmd: 'cc -o target/x' },
  { pid: 205, ppid: 201, cmd: '"C:\\Users\\b\\.rustup\\toolchains\\stable\\bin\\clippy-driver.exe" --edition 2021' },
  { pid: 206, ppid: 202, cmd: 'target/debug/build/ring-abc/build-script-build' },
  { pid: 207, ppid: 1, cmd: 'target/release/ffu-server --port 7000' },
  { pid: 208, ppid: 1, cmd: 'node /x/agent-host.js' },
  { pid: 209, ppid: 1, cmd: 'ffu-mcp --stdio' },
  { pid: 210, ppid: 1, cmd: 'git fetch' },
  // a second session on Windows: image names given
  { pid: 300, ppid: 1, cmd: 'C:\\x\\link.exe /OUT:a.exe', name: 'link.exe' },
  { pid: 301, ppid: 1, cmd: 'C:\\x\\ffu-headless.exe run', name: 'ffu-headless.exe' },
  // a person's own cargo (no FF session), and one started for a person
  { pid: 400, ppid: 1, cmd: 'cargo run' },
  { pid: 401, ppid: 1, cmd: 'ffu --window' },
  // a CI job: listener, worker and its cargo; and a Unity MCP python
  { pid: 500, ppid: 1, cmd: '/r/bin/Runner.Listener run' },
  { pid: 501, ppid: 500, cmd: '/r/bin/Runner.Worker spawnclient 1 2' },
  { pid: 502, ppid: 501, cmd: 'cargo test --workspace' },
  // the daemon's timed run's own ffu binary
  { pid: 600, ppid: 1, cmd: 'ffu-bench --frames 600' },
];
const ENVS = new Map<number, ProcEnv>([
  [101, { session: 'hold0000' }],
  [102, { session: 'hold0000' }],
  [110, { session: 'hold0000' }],
  ...[200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210].map((pid): [number, ProcEnv] => [pid, { session: 'other111' }]),
  [300, { session: 'other222' }],
  [301, { session: 'other222' }],
  [401, { person: 'ben' }],
  [502, { session: 'other111', ci: true }],
  [600, { session: 'hold0000', run: 'r42' }],
]);

test('imageOf reads image names and command lines on every OS', () => {
  assert.equal(imageOf({ cmd: '/home/u/.cargo/bin/cargo build' }), 'cargo');
  assert.equal(imageOf({ cmd: '"C:\\Program Files\\x\\clippy-driver.exe" a' }), 'clippy-driver');
  assert.equal(imageOf({ cmd: 'whatever', name: 'LINK.EXE' }), 'link');
  assert.ok(isBuildTool({ cmd: 'ffu-server --port 1' }));
  assert.ok(!isBuildTool({ cmd: 'ffu-mcp' }));
  assert.ok(!isBuildTool({ cmd: 'claude' }));
  assert.ok(!isBuildTool({ cmd: 'node server.js' }));
  assert.ok(!isBuildTool({ cmd: 'x', name: 'Unity.exe' }));
});

test('a granted exclusive turn picks every other session build tool and nothing else (w7737)', () => {
  const picks = quietPicks(PROCS, ENVS, H);
  assert.deepEqual(
    picks.map((p) => p.pid),
    [202, 203, 204, 205, 206, 207, 300, 301],
  );
  // what "no other session's build tool running" means: every build tool left out is the holder's, a person's, CI's or the timed run's
  const left = PROCS.filter((p) => isBuildTool(p) && !picks.some((q) => q.pid === p.pid)).map((p) => p.pid);
  assert.deepEqual(left, [101, 102, 110, 400, 401, 502, 600]);
  for (const pid of left) {
    const e = ENVS.get(pid);
    assert.ok(!e?.session || e.session === H.session || e.person || e.ci || e.run, `pid ${pid} is another session's build tool`);
  }
});

test('BenchQuiet logs what it would suspend once per change, and nothing without a holder', async () => {
  const lines: string[] = [];
  let holder: QuietHolder | undefined = H;
  let procs = PROCS;
  const envAsks: number[][] = [];
  const q = new BenchQuiet({
    mode: 'warn',
    holder: () => holder,
    procs: async () => procs,
    envOf: async (pids) => (envAsks.push(pids), ENVS),
    log: (l) => lines.push(l),
  });
  await q.tick();
  await q.tick();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^bench quiet: t00001293: would suspend 8 build tool process\(es\) of other sessions \(warn-only, w7737\): cargo 202 \(session other111\), rustc 203/);
  assert.match(lines[0], /ffu-server 207 .*link 300 \(session other222\), ffu-headless 301/);
  // only build tools' environments are read
  assert.ok(!envAsks[0].includes(200) && !envAsks[0].includes(208));
  procs = PROCS.filter((p) => p.pid < 200 || p.pid >= 400);
  await q.tick();
  assert.equal(lines.at(-1), 'bench quiet: t00001293: no other session\'s build tool runs now (warn-only, w7737)');
  holder = undefined;
  await q.tick();
  assert.equal(lines.length, 2);
  // off reads nothing
  const off = new BenchQuiet({ mode: 'off', holder: () => H, procs: async () => assert.fail('read'), envOf: async () => assert.fail('read'), log: () => assert.fail('log') });
  await off.tick();
});

test('a turn whose build tools are the holder\'s own or CI\'s reads no environment, and each process is read once (w7749 F1)', async () => {
  const asks: number[][] = [];
  let procs = PROCS.filter((p) => p.pid <= 102 || p.pid >= 500);
  const q = new BenchQuiet({
    mode: 'warn',
    holder: () => H,
    procs: async () => procs,
    envOf: async (pids) => (asks.push(pids), ENVS),
    log: () => undefined,
  });
  // the holder's cargo and rustc are below ownerPid, the CI cargo below a Runner.Worker; the timed run's ffu-bench is read once
  await q.tick();
  await q.tick();
  assert.deepEqual(asks, [[600]]);
  procs = procs.filter((p) => p.pid !== 600);
  await q.tick();
  assert.equal(asks.length, 1);
  // another session's cargo shows up: only it is read, and only once
  procs = [...procs, ...PROCS.filter((p) => p.pid === 202)];
  await q.tick();
  await q.tick();
  assert.deepEqual(asks, [[600], [202]]);
});

test('cargo test binaries are build tools, and an unquoted path with spaces is read whole (w7749 F2, F3)', () => {
  // F2: an integration test binary and a unit test binary under target/, cargo-nextest
  assert.ok(isBuildTool({ cmd: 'target/debug/deps/failover-61b5f9b5559a661a --test-threads 4' }));
  assert.ok(isBuildTool({ cmd: '"V:\\ffw\\slot\\target\\debug\\deps\\zone_failover-194fa6e5bdaffd39.exe" --exact', name: 'zone_failover-194fa6e5bdaffd39.exe' }));
  assert.ok(isBuildTool({ cmd: '/home/u/.cargo/bin/cargo-nextest nextest run' }));
  assert.ok(!isBuildTool({ cmd: 'target/debug/failover --x' }));
  assert.ok(!isBuildTool({ cmd: '/x/node_modules/deps/thing-61b5f9b5559a661a' }));
  // F3: ps leaves a macOS path with spaces unquoted
  const files = new Set(['/Users/b/My Work/target/release/ffu-server', '/bin/bash']);
  const exists = (p: string) => files.has(p);
  assert.equal(programOf('/Users/b/My Work/target/release/ffu-server --port 7000', exists), '/Users/b/My Work/target/release/ffu-server');
  assert.equal(imageOf({ cmd: '/Users/b/My Work/target/release/ffu-server --port 7000' }, exists), 'ffu-server');
  // a first word that is a file is never extended: bash running a script named cargo is bash
  assert.equal(imageOf({ cmd: '/bin/bash /tmp/a b/cargo' }, (p) => files.has(p) || p === '/bin/bash /tmp/a b/cargo'), 'bash');
  assert.equal(programOf('/nowhere/x y z', exists), '/nowhere/x');
});

/** A fake machine: which pids are suspended, and quiet.json. */
function fakeEnforce(holder: () => QuietHolder | undefined, procs: () => Proc[], now: () => number, state?: QuietState) {
  const stopped = new Set<number>();
  const lines: string[] = [];
  let file = state;
  const q = new BenchQuiet({
    mode: 'enforce',
    holder,
    procs: async () => procs(),
    envOf: async () => ENVS,
    log: (l) => lines.push(l),
    suspend: (pid, resume) => {
      if (resume) stopped.delete(pid);
      else stopped.add(pid);
    },
    read: () => file,
    write: (s) => (file = s),
    now,
  });
  return { q, stopped, lines, file: () => file };
}

test('a granted exclusive turn leaves no other session\'s build tool running, and its end resumes them (w7737)', async () => {
  let holder: QuietHolder | undefined = H;
  const m = fakeEnforce(() => holder, () => PROCS, () => 1_000);
  await m.q.tick();
  // every build tool still running is the holder's, a person's, CI's or the timed run's
  const running = PROCS.filter((p) => isBuildTool(p) && !m.stopped.has(p.pid));
  for (const p of running) {
    const e = ENVS.get(p.pid);
    assert.ok(!e?.session || e.session === H.session || e.person || e.ci || e.run, `pid ${p.pid} (${p.cmd}) is another session's build tool, still running`);
  }
  assert.deepEqual([...m.stopped].sort((a, b) => a - b), [202, 203, 204, 205, 206, 207, 300, 301]);
  assert.deepEqual(m.file()?.paused.map((p) => p.pid).sort((a, b) => a - b), [202, 203, 204, 205, 206, 207, 300, 301]);
  assert.match(m.lines[0], /^bench quiet: t00001293: paused 8 build tool process\(es\) of other sessions to the turn's end or 15 min/);
  // a second tick pauses nothing twice (NtSuspendProcess counts: one suspend, one resume)
  await m.q.tick();
  assert.equal(m.lines.length, 1);
  holder = undefined;
  await m.q.tick();
  assert.equal(m.stopped.size, 0);
  assert.deepEqual(m.file()?.paused, []);
  assert.match(m.lines.at(-1)!, /resumed 8 process\(es\) \(the turn ended, w7737\)/);
});

test('a process paused 15 minutes runs again and is not paused again that turn; the next turn may pause it (w7737)', async () => {
  let t = 0;
  let holder: QuietHolder | undefined = H;
  const procs = PROCS.filter((p) => p.pid !== 207);
  const m = fakeEnforce(() => holder, () => procs, () => t);
  await m.q.tick();
  assert.ok(m.stopped.has(202));
  // a new one shows up later: paused then, so its own 15 minutes start then
  procs.push(PROCS.find((p) => p.pid === 207)!);
  t = 5 * 60_000;
  await m.q.tick();
  assert.ok(m.stopped.has(207));
  t = PAUSE_CAP_MS;
  await m.q.tick();
  assert.ok(!m.stopped.has(202) && m.stopped.has(207));
  assert.match(m.lines.at(-1)!, /resumed 7 process\(es\) \(paused 15 min, the cap, w7737\)/);
  t += 60_000;
  await m.q.tick();
  assert.ok(!m.stopped.has(202), 'paused again after the cap');
  t = 5 * 60_000 + PAUSE_CAP_MS;
  await m.q.tick();
  assert.equal(m.stopped.size, 0);
  // the next ticket starts fresh
  holder = { ...H, ticket: 't00001300' };
  await m.q.tick();
  assert.ok(m.stopped.has(202) && m.stopped.has(207));
});

test('a daemon restarted mid-turn keeps what quiet.json says it paused, and resumes it when the turn ends (w7737)', async () => {
  let holder: QuietHolder | undefined = H;
  const before: QuietState = { ticket: H.ticket, paused: [{ pid: 202, cmd: 'cargo build', image: 'cargo', session: 'other111', at: 0 }, { pid: 999, cmd: 'cargo gone', image: 'cargo', session: 'other111', at: 0 }] };
  const m = fakeEnforce(() => holder, () => PROCS, () => 60_000, before);
  m.stopped.add(202);
  await m.q.tick();
  assert.match(m.lines[0], /2 process\(es\) paused before the daemon started/);
  // 999 ended: forgotten; 202 kept with its first pause time
  assert.deepEqual(m.q.pausedNow().find((p) => p.pid === 202)?.at, 0);
  assert.ok(!m.q.pausedNow().some((p) => p.pid === 999));
  holder = undefined;
  await m.q.tick();
  assert.equal(m.stopped.size, 0);
  // a restart after the turn ended resumes at once
  const late = fakeEnforce(() => undefined, () => PROCS, () => 0, before);
  late.stopped.add(202);
  await late.q.tick();
  assert.equal(late.stopped.size, 0);
  assert.deepEqual(late.file()?.paused, []);
});

test('on Linux a real other session\'s cargo is stopped during the turn and runs again after it (w7737)', { skip: process.platform !== 'linux' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bq-'));
  const cargo = path.join(dir, 'cargo');
  fs.copyFileSync('/bin/sleep', cargo);
  fs.chmodSync(cargo, 0o755);
  const child = spawn(cargo, ['60'], { env: { ...process.env, FF_SESSION_ID: 'other-real' }, stdio: 'ignore' });
  const state = () => fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8').split(') ')[1][0];
  try {
    await new Promise((r) => setTimeout(r, 200));
    const procs = async (): Promise<Proc[]> => [{ pid: child.pid!, ppid: process.pid, cmd: fs.readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').split('\0').join(' ').trim() }];
    let holder: QuietHolder | undefined = { ticket: 't-real', session: 'holder-real' };
    const q = new BenchQuiet({
      mode: 'enforce',
      holder: () => holder,
      procs,
      envOf: (pids) => readEnvs('linux', pids, { ci: true }),
      log: () => undefined,
      suspend: (pid, resume) => sendSignal(pid, resume ? 'SIGCONT' : 'SIGSTOP'),
    });
    await q.tick();
    assert.equal(state(), 'T', 'the other session\'s cargo is stopped during the turn');
    holder = undefined;
    await q.tick();
    assert.notEqual(state(), 'T', 'it runs again once the turn ends');
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('on Windows a real other session\'s cargo.exe is suspended during the turn and resumed after it (w7737)', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bq-'));
  const cargo = path.join(dir, 'cargo.exe');
  fs.copyFileSync(process.execPath, cargo);
  const child = spawn(cargo, ['-e', 'setTimeout(() => {}, 60000)'], { env: { ...process.env, FF_SESSION_ID: 'other-real' }, stdio: 'ignore' });
  const ps = (script: string) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
  // every thread waits Suspended while NtSuspendProcess holds the process
  const suspended = () => ps(`@((Get-Process -Id ${child.pid}).Threads | ForEach-Object { [string]$_.WaitReason }) -join ','`).split(',').every((w) => w === 'Suspended');
  try {
    await new Promise((r) => setTimeout(r, 1000));
    const procs = async (): Promise<Proc[]> => [{ pid: child.pid!, ppid: process.pid, cmd: `"${cargo}" -e x`, name: 'cargo.exe' }];
    let holder: QuietHolder | undefined = { ticket: 't-real', session: 'holder-real' };
    const q = new BenchQuiet({
      mode: 'enforce',
      holder: () => holder,
      procs,
      envOf: (pids) => readEnvs('win32', pids, { ci: true }),
      log: () => undefined,
      suspend: (pid, resume) => void ps(winSuspendScript(pid, resume)),
    });
    await q.tick();
    assert.equal(q.pausedNow().length, 1, 'the other session cargo.exe was picked');
    assert.ok(suspended(), 'it is suspended during the turn');
    holder = undefined;
    await q.tick();
    assert.ok(!suspended(), 'it runs again once the turn ends');
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 500));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

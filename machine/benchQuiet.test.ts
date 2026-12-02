import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BenchQuiet, imageOf, isBuildTool, quietPicks, type QuietHolder } from './benchQuiet.ts';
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

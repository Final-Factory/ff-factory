import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BenchQuiet,
  PAUSE_CAP_MS,
  QUIET_LOCK_STALE_MS,
  exitAfterQuiet,
  fileQuietLock,
  fileQuietOrphans,
  imageOf,
  isBuildTool,
  quietFile,
  readQuietFile,
  writeQuietFile,
  programOf,
  quietPicks,
  type QuietHolder,
  type QuietPaused,
  type QuietState,
} from './benchQuiet.ts';
import { ciMemoryMarks } from '../shared/ciMemorySetting.ts';
import { CiMemory } from './ciMemory.ts';
import { releaseQuiet } from './quietRelease.ts';
import { readEnvs } from './leftovers.ts';
import { quietSignal, unixQuietSignal, type QuietResult, type QuietTarget } from './quietSignal.ts';
import type { ProcEnv } from './leftovers.ts';
import type { Proc } from './unity.ts';

// w7737: during w7664's exclusive turn on LothDesktop (ticket t00001293) other sessions ran cargo, clippy, a build.sh and a
// release ffu-server beside the timing (w7719). Holder session "hold0000", others "other111" and "other222".
const H: QuietHolder = {
  ticket: 't00001293',
  session: 'hold0000',
  ownerPid: 100,
};
const PROCS: Proc[] = [
  { pid: 1, ppid: 0, cmd: 'init' },
  // the holder: its shell, its own cargo and the timed run's player under its process
  { pid: 100, ppid: 1, cmd: 'bash' },
  { pid: 101, ppid: 100, cmd: '/home/u/.cargo/bin/cargo build --release' },
  {
    pid: 102,
    ppid: 101,
    cmd: '/home/u/.rustup/toolchains/stable/bin/rustc --crate-name ffu',
  },
  // the holder session's cargo started from another shell (not under ownerPid): kept by FF_SESSION_ID
  { pid: 110, ppid: 1, cmd: 'cargo test' },
  // another session: cargo, its rustc and linker, clippy, a build script, a release ffu-server, its claude and node
  { pid: 200, ppid: 1, cmd: 'claude' },
  { pid: 201, ppid: 200, cmd: 'bash -c ./build.sh' },
  { pid: 202, ppid: 201, cmd: 'cargo build' },
  { pid: 203, ppid: 202, cmd: 'rustc --crate-name sim' },
  { pid: 204, ppid: 202, cmd: 'cc -o target/x' },
  {
    pid: 205,
    ppid: 201,
    cmd: '"C:\\Users\\b\\.rustup\\toolchains\\stable\\bin\\clippy-driver.exe" --edition 2021',
  },
  {
    pid: 206,
    ppid: 202,
    cmd: 'target/debug/build/ring-abc/build-script-build',
  },
  { pid: 207, ppid: 1, cmd: 'target/release/ffu-server --port 7000' },
  { pid: 208, ppid: 1, cmd: 'node /x/agent-host.js' },
  { pid: 209, ppid: 1, cmd: 'ffu-mcp --stdio' },
  { pid: 210, ppid: 1, cmd: 'git fetch' },
  // a second session on Windows: image names given
  { pid: 300, ppid: 1, cmd: 'C:\\x\\link.exe /OUT:a.exe', name: 'link.exe' },
  {
    pid: 301,
    ppid: 1,
    cmd: 'C:\\x\\ffu-headless.exe run',
    name: 'ffu-headless.exe',
  },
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
  assert.match(
    lines[0],
    /^bench quiet: t00001293: would suspend 8 build tool process\(es\) of other sessions \(warn-only, w7737\): cargo 202 \(session other111\), rustc 203/,
  );
  assert.match(lines[0], /ffu-server 207 .*link 300 \(session other222\), ffu-headless 301/);
  // only build tools' environments are read
  assert.ok(!envAsks[0].includes(200) && !envAsks[0].includes(208));
  procs = PROCS.filter((p) => p.pid < 200 || p.pid >= 400);
  await q.tick();
  assert.equal(lines.at(-1), "bench quiet: t00001293: no other session's build tool runs now (warn-only, w7737)");
  holder = undefined;
  await q.tick();
  assert.equal(lines.length, 2);
  // off reads nothing
  const off = new BenchQuiet({
    mode: 'off',
    holder: () => H,
    procs: async () => assert.fail('read'),
    envOf: async () => assert.fail('read'),
    log: () => assert.fail('log'),
  });
  await off.tick();
});

test("a turn whose build tools are the holder's own or CI's reads no environment, and each process is read once (w7749 F1)", async () => {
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
  assert.ok(
    isBuildTool({
      cmd: 'target/debug/deps/failover-61b5f9b5559a661a --test-threads 4',
    }),
  );
  assert.ok(
    isBuildTool({
      cmd: '"V:\\ffw\\slot\\target\\debug\\deps\\zone_failover-194fa6e5bdaffd39.exe" --exact',
      name: 'zone_failover-194fa6e5bdaffd39.exe',
    }),
  );
  assert.ok(isBuildTool({ cmd: '/home/u/.cargo/bin/cargo-nextest nextest run' }));
  assert.ok(!isBuildTool({ cmd: 'target/debug/failover --x' }));
  assert.ok(!isBuildTool({ cmd: '/x/node_modules/deps/thing-61b5f9b5559a661a' }));
  // F3: ps leaves a macOS path with spaces unquoted
  const files = new Set(['/Users/b/My Work/target/release/ffu-server', '/bin/bash']);
  const exists = (p: string) => files.has(p);
  assert.equal(programOf('/Users/b/My Work/target/release/ffu-server --port 7000', exists), '/Users/b/My Work/target/release/ffu-server');
  assert.equal(imageOf({ cmd: '/Users/b/My Work/target/release/ffu-server --port 7000' }, exists), 'ffu-server');
  // a first word that is a file is never extended: bash running a script named cargo is bash
  assert.equal(
    imageOf({ cmd: '/bin/bash /tmp/a b/cargo' }, (p) => files.has(p) || p === '/bin/bash /tmp/a b/cargo'),
    'bash',
  );
  assert.equal(programOf('/nowhere/x y z', exists), '/nowhere/x');
});

const keyOf = (p: { pid: number; cmd: string }) => `${p.pid} ${p.cmd}`;

/**
 * A fake machine, checked as quietSignal checks a real one: each process (pid and command line) has an image and a start
 * (0, long ago, unless `starts` says), and a suspend count (NtSuspendProcess counts; a resume at 0 stays 0).
 */
function fakeEnforce(
  holder: () => QuietHolder | undefined,
  procs: () => Proc[],
  now: () => number,
  state?: QuietState,
  opts: {
    mode?: 'enforce' | 'warn' | 'off';
    listed?: () => Proc[];
    fresh?: () => Proc[];
    onSignal?: (t: QuietTarget[], resume: boolean) => void;
    fail?: boolean;
    /** quiet.json cannot be written (w8112 finding C) */
    writeFails?: boolean;
    /** every resume answers "failed" (w8112 finding E: OpenProcess access denied) */
    resumeFails?: () => boolean;
  } = {},
) {
  const starts = new Map<string, number>();
  const counts = new Map<string, number>();
  const lines: string[] = [];
  const signals: { pids: number[]; resume: boolean }[] = [];
  let file = state;
  const q = new BenchQuiet({
    mode: opts.mode ?? 'enforce',
    holder,
    procs: async () => (opts.listed ?? procs)(),
    ...(opts.fresh ? { freshProcs: async () => opts.fresh!() } : {}),
    envOf: async () => ENVS,
    log: (l) => lines.push(l),
    signal: async (targets, resume) => {
      signals.push({ pids: targets.map((t) => t.pid), resume });
      opts.onSignal?.(targets, resume);
      const out = targets.map((t): QuietResult => {
        if (resume && opts.resumeFails?.()) return { pid: t.pid, status: 'failed', err: 'OpenProcess error 5' };
        const p = procs().find((x) => x.pid === t.pid);
        if (!p) return { pid: t.pid, status: 'gone', err: 'no such process' };
        const start = starts.get(keyOf(p)) ?? 0;
        if (t.id === undefined && imageOf(p) !== t.image) return { pid: t.pid, status: 'gone', err: 'another image' };
        if (t.id !== undefined ? t.id !== String(start) : start >= t.before) return { pid: t.pid, status: 'gone', err: 'started later' };
        const c = counts.get(keyOf(p)) ?? 0;
        counts.set(keyOf(p), resume ? Math.max(0, c - 1) : c + 1);
        return { pid: t.pid, status: 'done', id: String(start) };
      });
      if (opts.fail) throw new Error('powershell timed out');
      return out;
    },
    read: () => file,
    write: (s) => {
      if (opts.writeFails) return false;
      file = s;
      return true;
    },
    now,
  });
  /** The process at this pid now, and whether it is suspended. */
  const suspended = (pid: number) => {
    const p = procs().find((x) => x.pid === pid);
    return !!p && (counts.get(keyOf(p)) ?? 0) > 0;
  };
  const anySuspended = () => [...counts.values()].some((c) => c > 0);
  return {
    q,
    suspended,
    anySuspended,
    counts,
    starts,
    lines,
    signals,
    file: () => file,
  };
}

const pidsOf = (m: { suspended: (pid: number) => boolean }) => PROCS.map((p) => p.pid).filter((pid) => m.suspended(pid));

test("a granted exclusive turn leaves no other session's build tool running, and its end resumes them (w7737)", async () => {
  let holder: QuietHolder | undefined = H;
  const m = fakeEnforce(
    () => holder,
    () => PROCS,
    () => 1_000,
  );
  await m.q.tick();
  // every build tool still running is the holder's, a person's, CI's or the timed run's
  const running = PROCS.filter((p) => isBuildTool(p) && !m.suspended(p.pid));
  for (const p of running) {
    const e = ENVS.get(p.pid);
    assert.ok(!e?.session || e.session === H.session || e.person || e.ci || e.run, `pid ${p.pid} (${p.cmd}) is another session's build tool, still running`);
  }
  assert.deepEqual(pidsOf(m), [202, 203, 204, 205, 206, 207, 300, 301]);
  assert.deepEqual(
    m
      .file()
      ?.paused.map((p) => p.pid)
      .sort((a, b) => a - b),
    [202, 203, 204, 205, 206, 207, 300, 301],
  );
  assert.match(m.lines[0], /^bench quiet: t00001293: paused 8 build tool process\(es\) of other sessions to the turn's end or 15 min/);
  // one call for all of them (w8095 finding 5), and a second tick pauses nothing twice (NtSuspendProcess counts)
  assert.equal(m.signals.length, 1);
  await m.q.tick();
  assert.equal(m.lines.length, 1);
  assert.ok([...m.counts.values()].every((c) => c <= 1));
  holder = undefined;
  await m.q.tick();
  assert.ok(!m.anySuspended());
  assert.deepEqual(m.file()?.paused, []);
  assert.match(m.lines.at(-1)!, /resumed 8 process\(es\) \(the turn ended, w7737\)/);
});

test('a process paused 15 minutes runs again and is not paused again that turn; the next turn may pause it (w7737)', async () => {
  let t = 0;
  let holder: QuietHolder | undefined = H;
  const procs = PROCS.filter((p) => p.pid !== 207);
  const m = fakeEnforce(
    () => holder,
    () => procs,
    () => t,
  );
  await m.q.tick();
  assert.ok(m.suspended(202));
  // a new one shows up later: paused then, so its own 15 minutes start then
  procs.push(PROCS.find((p) => p.pid === 207)!);
  t = 5 * 60_000;
  await m.q.tick();
  assert.ok(m.suspended(207));
  t = PAUSE_CAP_MS;
  await m.q.tick();
  assert.ok(!m.suspended(202) && m.suspended(207));
  assert.match(m.lines.at(-1)!, /resumed 7 process\(es\) \(paused 15 min, the cap, w7737\)/);
  t += 60_000;
  await m.q.tick();
  assert.ok(!m.suspended(202), 'paused again after the cap');
  t = 5 * 60_000 + PAUSE_CAP_MS;
  await m.q.tick();
  assert.ok(!m.anySuspended());
  // the next ticket starts fresh
  holder = { ...H, ticket: 't00001300' };
  await m.q.tick();
  assert.ok(m.suspended(202) && m.suspended(207));
});

test('a daemon restarted mid-turn keeps what quiet.json says it paused, and resumes it when the turn ends (w7737)', async () => {
  let holder: QuietHolder | undefined = H;
  const before: QuietState = {
    ticket: H.ticket,
    paused: [
      {
        pid: 202,
        cmd: 'cargo build',
        image: 'cargo',
        session: 'other111',
        at: 0,
        before: 1,
        id: '0',
      },
      {
        pid: 999,
        cmd: 'cargo gone',
        image: 'cargo',
        session: 'other111',
        at: 0,
        before: 1,
        id: '0',
      },
    ],
  };
  const m = fakeEnforce(
    () => holder,
    () => PROCS,
    () => 60_000,
    before,
  );
  m.counts.set('202 cargo build', 1);
  await m.q.tick();
  assert.match(m.lines[0], /2 process\(es\) paused before the daemon started/);
  // 202 kept with its first pause time, and not suspended a second time
  assert.deepEqual(m.q.pausedNow().find((p) => p.pid === 202)?.at, 0);
  assert.equal(m.counts.get('202 cargo build'), 1);
  holder = undefined;
  await m.q.tick();
  assert.ok(!m.anySuspended());
  // 999 ended meanwhile: forgotten once the resume says no such process runs
  assert.deepEqual(m.file()?.paused, []);
  assert.ok(m.lines.some((l) => /1 paused process\(es\) ended meanwhile: cargo 999/.test(l)));
  // a restart after the turn ended resumes at once
  const late = fakeEnforce(
    () => undefined,
    () => PROCS,
    () => 0,
    before,
  );
  late.counts.set('202 cargo build', 1);
  await late.q.tick();
  assert.ok(!late.anySuspended());
  assert.deepEqual(late.file()?.paused, []);
});

test('a reused pid is never paused, and a paused process whose pid was reused is never forgotten unresumed (w8095 finding 1)', async () => {
  let holder: QuietHolder | undefined = H;
  // the cached listing still shows link.exe at 300; the machine already runs a person's app.exe there
  const listed = PROCS.filter((p) => p.pid === 300 || p.pid === 1);
  let machine: Proc[] = [
    { pid: 1, ppid: 0, cmd: 'init' },
    { pid: 300, ppid: 1, cmd: 'C:\\x\\app.exe', name: 'app.exe' },
  ];
  const m = fakeEnforce(
    () => holder,
    () => machine,
    () => 1_000,
    undefined,
    { listed: () => listed },
  );
  await m.q.tick();
  assert.equal(m.signals.length, 1);
  assert.ok(!m.suspended(300), 'app.exe at the reused pid is not suspended');
  assert.deepEqual(m.q.pausedNow(), [], 'and not tracked');
  // the uncached listing alone already keeps it out: no signal at all
  const f = fakeEnforce(
    () => H,
    () => machine,
    () => 1_000,
    undefined,
    { listed: () => listed, fresh: () => machine },
  );
  await f.q.tick();
  assert.equal(f.signals.length, 0);

  // same image: another session's rustc 203 is paused, ends, and the holder's own rustc starts at pid 203
  machine = PROCS.filter((p) => p.pid <= 203);
  const r = fakeEnforce(
    () => holder,
    () => machine,
    () => 1_000,
  );
  await r.q.tick();
  assert.ok(r.suspended(203));
  r.counts.delete('203 rustc --crate-name sim');
  machine = [...machine.filter((p) => p.pid !== 203), { pid: 203, ppid: 100, cmd: 'rustc --crate-name sim' }];
  r.starts.set('203 rustc --crate-name sim', Date.now() + 60_000);
  await r.q.tick();
  // still tracked while the turn goes on (not dropped because the listing changed), never signalled again
  assert.ok(r.q.pausedNow().some((p) => p.pid === 203));
  holder = undefined;
  await r.q.tick();
  assert.equal(r.counts.get('203 rustc --crate-name sim') ?? 0, 0, "the holder's rustc was never suspended or resumed");
  assert.deepEqual(r.q.pausedNow(), []);
  assert.ok(!r.anySuspended());
});

test('switching benchQuiet to "warn" or "off", or stopping the daemon, resumes what quiet.json lists (w8095 finding 2)', async () => {
  const st = (): QuietState => ({
    ticket: H.ticket,
    paused: [
      {
        pid: 202,
        cmd: 'cargo build',
        image: 'cargo',
        session: 'other111',
        at: 0,
        before: 1,
        id: '0',
      },
    ],
  });
  for (const mode of ['warn', 'off'] as const) {
    const m = fakeEnforce(
      () => H,
      () => PROCS,
      () => 1_000,
      st(),
      { mode },
    );
    m.counts.set('202 cargo build', 1);
    await m.q.tick();
    assert.ok(!m.anySuspended(), `${mode} resumes it`);
    assert.deepEqual(m.file()?.paused, []);
    assert.ok(
      m.lines.some((l) => l.includes(`resumed 1 process(es) (benchQuiet is "${mode}" now`)),
      `${mode}: ${m.lines.join(' | ')}`,
    );
    // and pauses nothing itself
    await m.q.tick();
    assert.ok(!m.anySuspended());
  }
  // the daemon stops mid-turn: everything runs again, and nothing is paused after
  let t = 0;
  const m = fakeEnforce(
    () => H,
    () => PROCS,
    () => t,
  );
  await m.q.tick();
  assert.ok(m.anySuspended());
  await m.q.release();
  assert.ok(!m.anySuspended());
  assert.deepEqual(m.file()?.paused, []);
  await m.q.tick();
  assert.ok(!m.anySuspended());
  // started again 10 min into the same turn: paused again, for the 5 min left of their 15
  t = 10 * 60_000;
  const again = fakeEnforce(
    () => H,
    () => PROCS,
    () => t,
    m.file(),
  );
  await again.q.tick();
  assert.ok(again.suspended(202));
  assert.equal(again.q.pausedNow().find((p) => p.pid === 202)?.at, 0);
  t = PAUSE_CAP_MS;
  await again.q.tick();
  assert.ok(!again.anySuspended());
});

test('quiet.json lists a process before its suspend, and a suspend with no answer is kept and resumed (w8095 findings 3, 4)', async () => {
  let holder: QuietHolder | undefined = H;
  let file: QuietState | undefined;
  const m = fakeEnforce(
    () => holder,
    () => PROCS,
    () => 1_000,
    undefined,
    {
      onSignal: (t, resume) => {
        if (!resume) file = m.file();
      },
      fail: true,
    },
  );
  await m.q.tick();
  // written before the call: a daemon that died during it would still resume them
  assert.deepEqual(
    file?.paused.map((p) => p.pid).sort((a, b) => a - b),
    [202, 203, 204, 205, 206, 207, 300, 301],
  );
  // the call threw after suspending: every target is kept
  assert.ok(m.anySuspended());
  assert.equal(m.q.pausedNow().length, 8);
  assert.ok(m.lines.some((l) => /could not pause cargo 202: powershell timed out \(kept/.test(l)));
  holder = undefined;
  const ok = fakeEnforce(
    () => undefined,
    () => PROCS,
    () => 1_000,
    m.file(),
  );
  for (const [k, c] of m.counts) ok.counts.set(k, c);
  await ok.q.tick();
  assert.ok(!ok.anySuspended());
  assert.deepEqual(ok.file()?.paused, []);
});

/** Another agent session's environment: on a CI runner the test inherits GITHUB_ACTIONS and RUNNER_TRACKING_ID, which mark a CI job the turn never pauses. */
function otherSessionEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FF_SESSION_ID: 'other-real' };
  for (const k of ['GITHUB_ACTIONS', 'RUNNER_TRACKING_ID', 'FF_FOR_PERSON', 'FF_TIMED_RUN', 'FF_UNITY_MCP']) delete env[k];
  return env;
}

test("on Linux a real other session's cargo is stopped during the turn and runs again after it (w7737)", { skip: process.platform !== 'linux' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bq-'));
  const cargo = path.join(dir, 'cargo');
  // a script named cargo: the kernel sets its comm from the script's file name. A copied /bin/sleep is uutils' multicall
  // binary on Ubuntu 26.04 and exits when named cargo; a copied node's comm did not read cargo there (CI run 47303546621).
  fs.writeFileSync(cargo, '#!/bin/sh\nwhile :; do sleep 5; done\n');
  fs.chmodSync(cargo, 0o755);
  const child = spawn(cargo, [], {
    env: otherSessionEnv(),
    stdio: 'ignore',
  });
  const state = () => fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8').split(') ')[1][0];
  // A signal is delivered when the process next runs: a sleeping one is woken (R) and only then stops, so the state read
  // at once after SIGSTOP can still say R (CI run 47334860696, w8101). Wait for it to settle, at most 5 s.
  const settled = async (want: (s: string) => boolean): Promise<string> => {
    for (let i = 0; i < 100 && !want(state()); i++) await new Promise((res) => setTimeout(res, 50));
    return state();
  };
  try {
    await new Promise((r) => setTimeout(r, 1000));
    const procs = async (): Promise<Proc[]> => [
      {
        pid: child.pid!,
        ppid: process.pid,
        cmd: `${cargo} -e x`,
      },
    ];
    // the identity check: another image, or a start after the listing, is refused and never stopped
    const sig = quietSignal('linux');
    assert.equal((await sig([{ pid: child.pid!, image: 'rustc', before: Date.now() }], false))[0].status, 'gone');
    assert.equal((await sig([{ pid: child.pid!, image: 'cargo', before: Date.now() - 60_000 }], false))[0].status, 'gone');
    assert.notEqual(state(), 'T');
    // its start is boot time (whole seconds, from the wall clock) plus ticks: on a CI VM whose clock was stepped it can read
    // seconds later than it was, and a process that looks newer than the listing is rightly left alone (CI runs 47312387034,
    // 47314537554). Wait until the check takes it for the listed one, then give it back.
    for (let i = 0; ; i++) {
      const r = (await sig([{ pid: child.pid!, image: 'cargo', before: Date.now() }], false))[0];
      if (r.status === 'done') {
        assert.equal((await sig([{ pid: child.pid!, image: 'cargo', before: Date.now(), id: r.id }], true))[0].status, 'done');
        break;
      }
      assert.ok(i < 60, `the stand-in was never taken for the listed one: ${JSON.stringify(r)}`);
      await new Promise((res) => setTimeout(res, 250));
    }
    assert.notEqual(state(), 'T');
    const lines: string[] = [];
    let holder: QuietHolder | undefined = {
      ticket: 't-real',
      session: 'holder-real',
    };
    const q = new BenchQuiet({
      mode: 'enforce',
      holder: () => holder,
      procs,
      freshProcs: procs,
      envOf: (pids) => readEnvs('linux', pids, { ci: true }),
      log: (l) => lines.push(l),
      signal: sig,
    });
    await q.tick();
    assert.equal(await settled((s) => s === 'T'), 'T', `the other session's cargo is stopped during the turn; the log: ${lines.join(' | ')}`);
    assert.match(q.pausedNow()[0].id ?? '', /^\d+$/);
    holder = undefined;
    await q.tick();
    assert.notEqual(await settled((s) => s !== 'T'), 'T', 'it runs again once the turn ends');
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 250,
    });
  }
});

test(
  "on Windows a real other session's cargo.exe is suspended during the turn and resumed after it (w7737)",
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bq-'));
    const cargo = path.join(dir, 'cargo.exe');
    fs.copyFileSync(process.execPath, cargo);
    // w8129: lives longer than the test can take on a loaded machine (184 s measured on LothDesktop); killed in finally
    const child = spawn(cargo, ['-e', 'setTimeout(() => {}, 900000)'], {
      env: otherSessionEnv(),
      stdio: 'ignore',
    });
    const ps = (script: string) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
    // every thread waits Suspended while NtSuspendProcess holds the process
    const suspended = () =>
      ps(`@((Get-Process -Id ${child.pid}).Threads | ForEach-Object { [string]$_.WaitReason }) -join ','`)
        .split(',')
        .every((w) => w === 'Suspended');
    try {
      await new Promise((r) => setTimeout(r, 1000));
      const procs = async (): Promise<Proc[]> => [
        {
          pid: child.pid!,
          ppid: process.pid,
          cmd: `"${cargo}" -e x`,
          name: 'cargo.exe',
        },
      ];
      // the identity check, on the handle it would suspend: another image, or a start after the listing, is refused
      const sig = quietSignal('win32');
      const refused = await sig(
        [
          { pid: child.pid!, image: 'rustc', before: Date.now() },
          { pid: 4_000_000, image: 'cargo', before: Date.now() },
        ],
        false,
      );
      assert.deepEqual(
        refused.map((r) => r.status),
        ['gone', 'gone'],
      );
      assert.equal((await sig([{ pid: child.pid!, image: 'cargo', before: Date.now() - 60_000 }], false))[0].status, 'gone');
      assert.ok(!suspended(), 'a refused target is never suspended');
      let holder: QuietHolder | undefined = {
        ticket: 't-real',
        session: 'holder-real',
      };
      const q = new BenchQuiet({
        mode: 'enforce',
        holder: () => holder,
        procs,
        freshProcs: procs,
        envOf: (pids) => readEnvs('win32', pids, { ci: true }),
        log: () => undefined,
        signal: sig,
      });
      await q.tick();
      assert.equal(q.pausedNow().length, 1, 'the other session cargo.exe was picked');
      assert.match(q.pausedNow()[0].id ?? '', /^\d+$/);
      assert.ok(suspended(), 'it is suspended during the turn');
      // a resume with another start time is refused: the process stays suspended
      assert.equal((await sig([{ ...q.pausedNow()[0], id: '1' }], true))[0].status, 'gone');
      assert.ok(suspended());
      holder = undefined;
      await q.tick();
      assert.ok(!suspended(), 'it runs again once the turn ends');
    } finally {
      child.kill();
      // w8095 finding 7: the copied exe stays locked a moment after kill(); a cleanup error must not hide a failed assert
      fs.rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 250,
      });
    }
  },
);

// ---- w8112's review: a failed read is never "gone"; one identity before and after SIGSTOP; quiet.json must be written first

/** A fake Unix: /proc stat lines or ps lines per pid, which pids kill(pid, 0) finds free, and the signals sent. */
function fakeUnix(o: {
  stat?: (pid: number, read: number) => string | NodeJS.ErrnoException;
  ps?: (read: number) => { stdout: string; code: number; timedOut?: boolean };
  free?: (pid: number) => boolean;
}) {
  const kills: string[] = [];
  let reads = 0;
  let psReads = 0;
  const deps = {
    readFile: (f: string) => {
      if (f === '/proc/uptime') return '1000.00 1000.00';
      const pid = Number(/\/proc\/(\d+)\/stat/.exec(f)![1]);
      const r = o.stat!(pid, reads++);
      if (typeof r !== 'string') throw r;
      return r;
    },
    ps: async () => ({ stderr: '', ...o.ps!(psReads++) }),
    free: o.free ?? (() => false),
    kill: (pid: number, sig: NodeJS.Signals) => void kills.push(`${sig} ${pid}`),
  };
  return { deps, kills };
}
const statLine = (pid: number, comm: string, ticks: number) => `${pid} (${comm}) S ${Array(18).fill('0').join(' ')} ${ticks} 0 0`;
const errno = (code: string) => Object.assign(new Error(code), { code });

test('a read that fails or times out answers "failed", never "gone", so a paused process is never dropped (w8112 finding A)', async () => {
  const before = Date.now();
  // macOS: ps timed out and printed nothing; kill(pid, 0) finds the pid taken
  const mac = fakeUnix({ ps: () => ({ stdout: '', code: 1, timedOut: true }) });
  for (const resume of [false, true]) {
    const [r] = await unixQuietSignal('darwin', [{ pid: 202, image: 'cargo', id: 'Mon Dec  1 10:00:00 2026', before }], resume, mac.deps);
    assert.equal(r.status, 'failed', `resume=${resume}: ${r.err}`);
  }
  assert.deepEqual(mac.kills, []);
  // ps did not list it and kill(pid, 0) says ESRCH: gone
  const macGone = fakeUnix({ ps: () => ({ stdout: '', code: 1 }), free: () => true });
  assert.equal((await unixQuietSignal('darwin', [{ pid: 202, image: 'cargo', id: 'x', before }], true, macGone.deps))[0].status, 'gone');
  // Linux: EACCES or EIO on /proc/<pid>/stat is unknown; ENOENT with the pid free is gone; ENOENT with the pid taken is unknown
  for (const [err, free, want] of [
    ['EACCES', true, 'failed'],
    ['EIO', false, 'failed'],
    ['ENOENT', false, 'failed'],
    ['ENOENT', true, 'gone'],
  ] as const) {
    const lin = fakeUnix({ stat: () => errno(err), free: () => free });
    const [r] = await unixQuietSignal('linux', [{ pid: 202, image: 'cargo', id: '500', before }], true, lin.deps);
    assert.equal(r.status, want, `${err} free=${free}`);
    assert.deepEqual(lin.kills, []);
  }
  // the read after SIGSTOP fails: it stays "done" (listed, resumed later), and is not continued
  const after = fakeUnix({ stat: (pid, n) => (n === 0 ? statLine(pid, 'cargo', 500) : errno('EIO')) });
  const [r] = await unixQuietSignal('linux', [{ pid: 202, image: 'cargo', before: Number.POSITIVE_INFINITY }], false, after.deps);
  assert.equal(r.status, 'done');
  assert.equal(r.id, '500');
  assert.deepEqual(after.kills, ['SIGSTOP 202']);
  // and the BenchQuiet side: a resume answered "failed" keeps the entry in quiet.json until one is answered "done"
  let failing = true;
  let holder: QuietHolder | undefined = H;
  const m = fakeEnforce(
    () => holder,
    () => PROCS,
    () => 1_000,
    undefined,
    { resumeFails: () => failing },
  );
  await m.q.tick();
  holder = undefined;
  await m.q.tick();
  await m.q.tick();
  assert.equal(m.file()?.paused.length, 8);
  failing = false;
  await m.q.tick();
  assert.equal(m.file()?.paused.length, 0);
  assert.ok(!m.anySuspended());
});

test('the check after SIGSTOP and the resume use one identity, the start: an exec between them drops nothing (w8112 finding B)', async () => {
  // cargo execs rustc (same pid, same start ticks, new comm) between the suspend's two reads, and before the resume
  const u = fakeUnix({ stat: (pid, n) => statLine(pid, n === 0 ? 'cargo' : 'rustc', 500) });
  const [s] = await unixQuietSignal('linux', [{ pid: 202, image: 'cargo', before: Number.POSITIVE_INFINITY }], false, u.deps);
  assert.equal(s.status, 'done');
  const [r] = await unixQuietSignal('linux', [{ pid: 202, image: 'cargo', id: s.id, before: 0 }], true, u.deps);
  assert.equal(r.status, 'done');
  assert.deepEqual(u.kills, ['SIGSTOP 202', 'SIGCONT 202']);
  // a pid that another process took (another start) is still never signalled on resume
  const o = fakeUnix({ stat: (pid) => statLine(pid, 'cargo', 900) });
  assert.equal((await unixQuietSignal('linux', [{ pid: 202, image: 'cargo', id: '500', before: 0 }], true, o.deps))[0].status, 'gone');
  assert.deepEqual(o.kills, []);
});

test('an entry with no start id is resumed by its image, whatever the wall clock says (w8112 finding F)', async () => {
  // the daemon stopped between SIGSTOP and its answer: the entry has `before` but no id, and the clock moved since
  const u = fakeUnix({ stat: (pid) => statLine(pid, 'cargo', 10_000_000) });
  const [r] = await unixQuietSignal('linux', [{ pid: 202, image: 'cargo', before: 0 }], true, u.deps);
  assert.equal(r.status, 'done');
  assert.deepEqual(u.kills, ['SIGCONT 202']);
  // another program at that pid is not continued
  const v = fakeUnix({ stat: (pid) => statLine(pid, 'bash', 1) });
  assert.equal((await unixQuietSignal('linux', [{ pid: 202, image: 'cargo', before: Date.now() }], true, v.deps))[0].status, 'gone');
  assert.deepEqual(v.kills, []);
});

test('quiet.json that cannot be written pauses nothing (w8112 finding C)', async () => {
  const m = fakeEnforce(
    () => H,
    () => PROCS,
    () => 1_000,
    undefined,
    { writeFails: true },
  );
  await m.q.tick();
  assert.equal(m.signals.length, 0);
  assert.ok(!m.anySuspended());
  assert.deepEqual(m.q.pausedNow(), []);
  assert.ok(m.lines.some((l) => l.includes('quiet.json could not be written, so nothing is paused')));
});

test('a process that never resumes is said once a minute, not every tick (w8112 finding E)', async () => {
  let t = 1_000;
  let holder: QuietHolder | undefined = H;
  const m = fakeEnforce(
    () => holder,
    () => PROCS,
    () => t,
    undefined,
    { resumeFails: () => true },
  );
  await m.q.tick();
  holder = undefined;
  for (let i = 0; i < 12; i++, t += 5_000) await m.q.tick();
  const said = (l: string) => l.includes('could not resume') && l.includes(' 202:');
  assert.equal(m.lines.filter(said).length, 1);
  t += 5_000;
  await m.q.tick();
  assert.equal(m.lines.filter(said).length, 2);
  assert.ok(m.anySuspended());
});

// ---- w8122's review: two daemons side by side (G), a zombie main thread (H), the yield's wait (D)

test('two daemons side by side never stack a suspend, and quiet.json keeps whatever either paused (w8122 finding G)', async () => {
  // one machine: suspend counts per pid (NtSuspendProcess stacks), one quiet.json, one quiet.lock
  const counts = new Map<number, number>();
  let file: QuietState | undefined;
  let lockOwner: string | undefined;
  const lock = (me: string) => ({
    take: () => (lockOwner === undefined || lockOwner === me ? ((lockOwner = me), true) : false),
    held: () => lockOwner === me,
    drop: () => void (lockOwner === me && (lockOwner = undefined)),
  });
  let holder: QuietHolder | undefined = H;
  const daemon = (me: string) =>
    new BenchQuiet({
      mode: 'enforce',
      holder: () => holder,
      procs: async () => PROCS,
      envOf: async () => ENVS,
      log: () => undefined,
      signal: async (targets, resume) =>
        targets.map((t): QuietResult => {
          const c = counts.get(t.pid) ?? 0;
          counts.set(t.pid, resume ? Math.max(0, c - 1) : c + 1);
          return { pid: t.pid, status: 'done', id: '0' };
        }),
      read: () => file,
      write: (s) => ((file = s), true),
      lock: lock(me),
      now: () => 1_000,
    });
  const old = daemon('old');
  await old.tick();
  assert.equal(file?.paused.length, 8);
  // the update starts the new daemon beside it: it pauses nothing and writes nothing while the old one holds the lock
  const neu = daemon('new');
  for (let i = 0; i < 3; i++) {
    await neu.tick();
    await old.tick();
  }
  assert.ok(
    [...counts.values()].every((c) => c <= 1),
    `stacked: ${JSON.stringify([...counts])}`,
  );
  assert.equal(file?.paused.length, 8);
  assert.deepEqual(neu.pausedNow(), []);
  // the old one yields: it resumes all and drops the lock; the new one takes it and pauses them again, once each
  await old.release('the daemon yields');
  assert.ok([...counts.values()].every((c) => c === 0));
  await neu.tick();
  assert.ok([...counts.values()].every((c) => c <= 1));
  assert.equal(file?.paused.length, 8);
  // an entry another daemon wrote while this one held nothing is merged, not overwritten
  file = { ...file!, paused: [...file!.paused, { pid: 999, cmd: 'cargo build', image: 'cargo', session: 'other999', at: 1_000, before: 1_000, id: '0' }] };
  counts.set(999, 1);
  await neu.tick();
  assert.ok(file.paused.some((p) => p.pid === 999));
  holder = undefined;
  await neu.tick();
  assert.ok(
    [...counts.values()].every((c) => c === 0),
    `left suspended: ${JSON.stringify([...counts])}`,
  );
  assert.equal(file.paused.length, 0);
});

test('quiet.lock: one daemon holds it; a dead or stale holder is taken over (w8122 finding G)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietlock-'));
  try {
    let t = 1_000_000;
    const live = new Set([11, 22, 33]);
    const a = fileQuietLock(
      root,
      11,
      (p) => live.has(p),
      () => t,
    );
    const b = fileQuietLock(
      root,
      22,
      (p) => live.has(p),
      () => t,
    );
    assert.ok(a.take());
    assert.ok(a.take(), 'kept');
    assert.ok(!b.take());
    assert.ok(a.held() && !b.held());
    a.drop();
    assert.ok(b.take());
    // b's daemon dies: its lock is taken over at once
    live.delete(22);
    assert.ok(a.take());
    // a's daemon hangs (pid alive, lock untouched past the stale time): taken over
    const c = fileQuietLock(
      root,
      33,
      (p) => live.has(p),
      () => t,
    );
    assert.ok(!c.take());
    t = Date.now() + QUIET_LOCK_STALE_MS + 1_000;
    assert.ok(c.take());
    assert.ok(!a.held());
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});

test('Linux: a zombie main thread with other threads running is the process, not gone (w8122 finding H)', async () => {
  const zstat = (pid: number) => `${pid} (cargo) Z ${Array(18).fill('0').join(' ')} 500 0 0`;
  for (const [status, want] of [
    ['Name:\tcargo\nThreads:\t3\n', 'done'],
    ['Name:\tcargo\nThreads:\t1\n', 'gone'],
  ] as const) {
    const kills: string[] = [];
    const deps = {
      readFile: (f: string) => (f.endsWith('/status') ? status : f === '/proc/uptime' ? '1000.00 1000.00' : zstat(202)),
      free: () => false,
      kill: (pid: number, sig: NodeJS.Signals) => void kills.push(`${sig} ${pid}`),
    };
    const [r] = await unixQuietSignal('linux', [{ pid: 202, image: 'cargo', id: '500', before: 0 }], true, deps);
    assert.equal(r.status, want, status);
    assert.deepEqual(kills, want === 'done' ? ['SIGCONT 202'] : []);
  }
});

test('a daemon yielding to a newer one exits only once what it paused is resumed, or at the cap (w8112 finding D)', async () => {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let exited = false;
  const done = exitAfterQuiet(released, () => (exited = true), 0, 5_000);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!exited, 'exited before the resume');
  release();
  await done;
  assert.ok(exited);
  // a resume that never ends: it exits at the cap
  let capped = false;
  await exitAfterQuiet(new Promise<void>(() => undefined), () => (capped = true), 0, 30);
  assert.ok(capped);
});

// ---- w8129's review: a suspend in flight across a lock takeover, and a quiet.json that could not be read

test('a suspend that lands after another daemon took the lock is resumed, by it or the next daemon, never left behind (w8129 I, w8140 K, w8143 2)', async () => {
  // fails: how many of the old daemon's resumes fail. 2: its release() retries until one works. Infinity: it exits with them
  // still suspended, listed in quiet.orphans, and the next daemon resumes them. putFails (w8143 finding 2): how many
  // quiet.orphans writes fail. 2: written on a later try, so still left to the next daemon. Infinity: the exit names them.
  for (const [fails, putFails] of [
    [2, 0],
    [Infinity, 0],
    [Infinity, 2],
    [Infinity, Infinity],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietorphan-'));
    try {
      const counts = new Map<number, number>();
      let file: QuietState | undefined;
      let lockOwner: string | undefined;
      const lock = (me: string) => ({
        take: () => (lockOwner === undefined || lockOwner === me ? ((lockOwner = me), true) : false),
        held: () => lockOwner === me,
        drop: () => void (lockOwner === me && (lockOwner = undefined)),
      });
      let holder: QuietHolder | undefined = H;
      // the old daemon's suspend stalls (a slow PowerShell, the machine asleep) until `land` is called, then takes
      let land!: () => void;
      const landed = new Promise<void>((r) => (land = r));
      let resumeFails = 0;
      let putsLeft = putFails;
      const disk = fileQuietOrphans(root);
      const orphans = {
        ...disk,
        put: (q: QuietPaused) => (putsLeft-- > 0 ? false : disk.put(q)),
      };
      const daemon = (me: string, lines: string[]) =>
        new BenchQuiet({
          mode: 'enforce',
          holder: () => holder,
          procs: async () => PROCS,
          envOf: async () => ENVS,
          log: (l) => lines.push(l),
          signal: async (targets, resume) => {
            if (!resume && me === 'old') await landed;
            if (resume && me === 'old' && resumeFails > 0) {
              resumeFails--;
              return targets.map((t): QuietResult => ({ pid: t.pid, status: 'failed', err: 'OpenProcess error 5' }));
            }
            return targets.map((t): QuietResult => {
              const c = counts.get(t.pid) ?? 0;
              counts.set(t.pid, resume ? Math.max(0, c - 1) : c + 1);
              return { pid: t.pid, status: 'done', id: '0' };
            });
          },
          read: () => file,
          write: (s) => ((file = s), true),
          lock: lock(me),
          orphans,
          orphanRetryMs: 60,
          orphanRetryStepMs: 5,
          now: () => 1_000,
        });
      const oldLines: string[] = [];
      const old = daemon('old', oldLines);
      void old.tick();
      // the orphans are read on a thread first (w10397)
      for (let i = 0; i < 1_000 && file?.paused.length !== 8; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(file?.paused.length, 8, 'listed before the suspend');
      // the lock goes stale and the new daemon takes it; the turn has ended: it resumes what quiet.json lists and drops it
      lockOwner = 'new';
      holder = undefined;
      const neu = daemon('new', []);
      await neu.tick();
      assert.equal(file?.paused.length, 0);
      // the old daemon is told to stop while its suspend is still in flight: as the daemon does, it exits once release()
      // ends (capped) and the suspend settled
      let exited = false;
      const exit = exitAfterQuiet(
        old.release(),
        () => (exited = true),
        0,
        5_000,
        () => old.suspendsSettled(),
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(!exited, 'the old daemon does not exit while its suspend is in flight');
      resumeFails = fails;
      land();
      await exit;
      assert.ok(exited);
      assert.ok(
        oldLines.some((l) => l.includes('taken over during a suspend')),
        oldLines.join('\n'),
      );
      assert.equal(file?.paused.length, 0, 'the old daemon never writes quiet.json without the lock');
      const left = fileQuietOrphans(root).list();
      if (fails === 2) {
        assert.ok(
          [...counts.values()].every((c) => c === 0),
          `release() retried until resumed: ${JSON.stringify([...counts])}`,
        );
        assert.equal(left.length, 0);
      } else if (putFails === Infinity) {
        assert.ok([...counts.values()].some((c) => c > 0));
        assert.equal(left.length, 0);
        assert.ok(
          oldLines.some((l) => l.includes('8 of them could not be written to quiet.orphans')),
          oldLines.join('\n'),
        );
        assert.ok(
          oldLines.some((l) => /exits with 8 process\(es\) still suspended that could not be resumed or written/.test(l)),
          'named as it exits, never said to be kept',
        );
        assert.ok(!oldLines.some((l) => l.includes('kept in quiet.orphans')));
      } else {
        assert.ok(
          [...counts.values()].some((c) => c > 0),
          'its resumes failed: still suspended as it exits',
        );
        assert.equal(left.length, 8, 'and listed in quiet.orphans');
        if (putFails) assert.ok(oldLines.some((l) => l.includes('could not be written to quiet.orphans')));
        // the next daemon's tick resumes them from disk and empties quiet.orphans
        await neu.tick();
        assert.ok(
          [...counts.values()].every((c) => c === 0),
          `left suspended: ${JSON.stringify([...counts])}`,
        );
        assert.equal(fileQuietOrphans(root).list().length, 0);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  }
});

test('with quiet.json unreadable a daemon still resumes what it paused at the turn end and at the cap (w8140 finding L)', async () => {
  let t = 1_000;
  let holder: QuietHolder | undefined = H;
  const counts = new Map<number, number>();
  let unreadable = false;
  let file: QuietState | undefined;
  const make = () =>
    new BenchQuiet({
      mode: 'enforce',
      holder: () => holder,
      procs: async () => PROCS,
      envOf: async () => ENVS,
      log: () => undefined,
      signal: async (targets, resume) =>
        targets.map((tg): QuietResult => {
          const c = counts.get(tg.pid) ?? 0;
          counts.set(tg.pid, resume ? Math.max(0, c - 1) : c + 1);
          return { pid: tg.pid, status: 'done', id: '0' };
        }),
      read: () => {
        if (unreadable) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return file;
      },
      write: (s) => ((file = s), true),
      now: () => t,
    });
  // the turn ends while quiet.json cannot be read
  let q = make();
  await q.tick();
  assert.ok([...counts.values()].some((c) => c > 0));
  unreadable = true;
  holder = undefined;
  await q.tick();
  assert.ok(
    [...counts.values()].every((c) => c === 0),
    `the turn ended: ${JSON.stringify([...counts])}`,
  );
  // the cap runs out while quiet.json cannot be read
  unreadable = false;
  holder = H;
  file = undefined;
  q = make();
  await q.tick();
  assert.ok([...counts.values()].some((c) => c > 0));
  unreadable = true;
  t += PAUSE_CAP_MS;
  await q.tick();
  assert.ok(
    [...counts.values()].every((c) => c === 0),
    `the cap: ${JSON.stringify([...counts])}`,
  );
});

test('only a missing quiet.json is empty: an unreadable one pauses nothing and writes nothing (w8129 finding J)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietread-'));
  try {
    assert.equal(readQuietFile(root), undefined, 'no file: nothing paused');
    assert.ok(writeQuietFile(root, { ticket: 't1', paused: [] }));
    assert.deepEqual(readQuietFile(root), { ticket: 't1', paused: [] });
    fs.writeFileSync(quietFile(root), '{"ticket": "t1", "pau');
    assert.throws(() => readQuietFile(root), 'a file that does not parse is no empty one');
    fs.rmSync(quietFile(root));
    fs.mkdirSync(quietFile(root));
    assert.throws(() => readQuietFile(root), 'EISDIR (as EBUSY or EPERM) is no empty one');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
  // a daemon restarted mid-turn whose first reads fail: it neither pauses them a second time nor overwrites the file
  let t = 1_000;
  let holder: QuietHolder | undefined = H;
  const first = fakeEnforce(
    () => holder,
    () => PROCS,
    () => t,
  );
  await first.q.tick();
  const listed = first.file()!;
  assert.equal(listed.paused.length, 8);
  const counts = first.counts;
  let busy = 3;
  const lines: string[] = [];
  let file: QuietState | undefined = listed;
  const writes: QuietState[] = [];
  const q = new BenchQuiet({
    mode: 'enforce',
    holder: () => holder,
    procs: async () => PROCS,
    envOf: async () => ENVS,
    log: (l) => lines.push(l),
    signal: async (targets, resume) =>
      targets.map((tg): QuietResult => {
        const p = PROCS.find((x) => x.pid === tg.pid)!;
        const c = counts.get(keyOf(p)) ?? 0;
        counts.set(keyOf(p), resume ? Math.max(0, c - 1) : c + 1);
        return { pid: tg.pid, status: 'done', id: '0' };
      }),
    read: () => {
      if (busy > 0) {
        busy--;
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return file;
    },
    write: (s) => (writes.push(s), (file = s), true),
    now: () => t,
  });
  for (let i = 0; i < 3; i++) {
    await q.tick();
    t += 5_000;
  }
  assert.ok(
    [...counts.values()].every((c) => c <= 1),
    `stacked: ${JSON.stringify([...counts])}`,
  );
  assert.deepEqual(writes, [], 'nothing written while quiet.json could not be read');
  assert.equal(lines.filter((l) => l.includes('could not be read')).length, 1, 'said once a minute');
  await q.tick();
  assert.equal(q.pausedNow().length, 8, 'read again: it holds what the first daemon paused');
  assert.ok([...counts.values()].every((c) => c <= 1));
  holder = undefined;
  await q.tick();
  assert.ok([...counts.values()].every((c) => c === 0));
  assert.equal(file!.paused.length, 0);
});

test('after Stop-FFDaemon ends the daemon, quietRelease resumes what quiet.json and quiet.orphans list (w8143 finding 1)', async () => {
  const entry = (pid: number): QuietPaused => ({ pid, cmd: `cargo build ${pid}`, image: 'cargo', session: 'other111', at: 0, before: 1, id: '0' });
  for (const works of [true, false]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietrelease-'));
    try {
      // what a daemon killed by Stop-Process -Force leaves: quiet.json, an orphan, and its quiet.lock with its dead pid
      assert.ok(writeQuietFile(root, { ticket: 't1', paused: [entry(202), entry(203)], first: {} }));
      assert.ok(fileQuietOrphans(root).put(entry(300)));
      fs.writeFileSync(path.join(path.dirname(quietFile(root)), 'quiet.lock'), '2147483646 dead');
      const resumed: number[] = [];
      const lines: string[] = [];
      const left = await releaseQuiet(root, (l) => lines.push(l), {
        signal: async (targets, resume) => {
          assert.ok(resume, 'it only ever resumes');
          if (!works) return targets.map((t): QuietResult => ({ pid: t.pid, status: 'failed', err: 'OpenProcess error 5' }));
          resumed.push(...targets.map((t) => t.pid));
          return targets.map((t): QuietResult => ({ pid: t.pid, status: 'done', id: '0' }));
        },
        orphanRetryMs: 30,
        orphanRetryStepMs: 5,
      });
      if (works) {
        assert.equal(left, 0, lines.join('\n'));
        assert.deepEqual([...new Set(resumed)].sort(), [202, 203, 300]);
        assert.deepEqual(readQuietFile(root)?.paused, []);
        assert.equal(fileQuietOrphans(root).list().length, 0);
      } else {
        // what it could not resume stays listed for the next daemon
        assert.equal(left, 3);
        assert.equal(readQuietFile(root)?.paused.length, 2);
        assert.equal(fileQuietOrphans(root).list().length, 1);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  }
});

test('quietRelease --daemon-stopped takes over a quiet.lock whose pid the OS gave again to a live process (w8182 finding B)', async () => {
  const entry = (pid: number): QuietPaused => ({ pid, cmd: `cargo build ${pid}`, image: 'cargo', session: 'other111', at: 0, before: 1, id: '0' });
  for (const daemonStopped of [false, true]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietrelease-'));
    try {
      assert.ok(writeQuietFile(root, { ticket: 't1', paused: [entry(202)], first: {} }));
      // the killed daemon's lock, fresh, naming a pid that runs again (this test's own)
      fs.writeFileSync(path.join(path.dirname(quietFile(root)), 'quiet.lock'), `${process.pid} killed-daemon`);
      const resumed: number[] = [];
      const left = await releaseQuiet(root, () => {}, {
        signal: async (targets) => {
          resumed.push(...targets.map((t) => t.pid));
          return targets.map((t): QuietResult => ({ pid: t.pid, status: 'done', id: '0' }));
        },
        orphanRetryMs: 0,
        daemonStopped,
      });
      if (daemonStopped) {
        assert.equal(left, 0);
        assert.deepEqual(resumed, [202]);
        assert.deepEqual(readQuietFile(root)?.paused, []);
      } else {
        assert.equal(left, 1, 'without the flag a live pid keeps the lock: run by hand beside a daemon, it touches nothing');
        assert.deepEqual(resumed, []);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  }
});

test('quietRelease reads quiet.json again while another program holds it, then resumes what it lists (w8190 finding C)', async () => {
  const entry = (pid: number): QuietPaused => ({ pid, cmd: `cargo build ${pid}`, image: 'cargo', session: 'other111', at: 0, before: 1, id: '0' });
  for (const freed of [true, false]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietrelease-'));
    try {
      assert.ok(writeQuietFile(root, { ticket: 't1', paused: [entry(202)], first: {} }));
      const good = fs.readFileSync(quietFile(root), 'utf8');
      // unreadable as a scanner's open without sharing makes it (EBUSY): a file that does not parse throws the same way
      fs.writeFileSync(quietFile(root), '{"ticket": "t1", "pau');
      const timer = freed ? setTimeout(() => fs.writeFileSync(quietFile(root), good), 60) : undefined;
      const resumed: number[] = [];
      const lines: string[] = [];
      const left = await releaseQuiet(root, (l) => lines.push(l), {
        signal: async (targets) => {
          resumed.push(...targets.map((t) => t.pid));
          return targets.map((t): QuietResult => ({ pid: t.pid, status: 'done', id: '0' }));
        },
        orphanRetryMs: freed ? 5_000 : 100,
        orphanRetryStepMs: 10,
        daemonStopped: true,
      });
      clearTimeout(timer);
      if (freed) {
        assert.equal(left, 0, lines.join('\n'));
        assert.deepEqual(resumed, [202]);
        assert.deepEqual(readQuietFile(root)?.paused, []);
      } else {
        assert.equal(left, 1, 'never read: it says one is still listed, and the file is kept for the next daemon');
        assert.deepEqual(resumed, []);
        assert.ok(lines.some((l) => l.includes('quiet.json could not be read')));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  }
});

test("a CI job short of memory pauses other sessions' compiles and nothing else, and they go on once it has memory (w10817)", async () => {
  let t = Date.parse('2026-12-23T23:32:31Z');
  let jobs: number | undefined = 1;
  let availGB: number | undefined = 9;
  let timed: QuietHolder | undefined;
  const ci = new CiMemory({ settings: () => ciMemoryMarks('8/12'), ciJobs: () => jobs, availGB: () => availGB, now: () => t });
  const m = fakeEnforce(
    () => timed ?? ci.holder(),
    () => PROCS,
    () => t,
  );
  const tick = async (gb: number | undefined, n: number | undefined = 1) => {
    availGB = gb;
    jobs = n;
    t += 5_000;
    await m.q.tick();
    return m.anySuspended();
  };
  assert.equal(await tick(9), false, 'enough memory');
  assert.equal(await tick(3.5, 0), false, 'no CI job');
  jobs = undefined;
  await m.q.tick();
  assert.equal(m.anySuspended(), false, 'CI jobs not known');

  assert.equal(await tick(3.5), true);
  for (const p of PROCS.filter((x) => m.suspended(x.pid))) {
    assert.match(imageOf(p), /^(cargo|rustc|cc|link|clippy-driver)$/);
    assert.ok(!ENVS.get(p.pid)?.ci && !ENVS.get(p.pid)?.person);
  }
  assert.ok(m.suspended(202) && m.suspended(203) && !m.suspended(502));
  assert.match(m.lines.at(-1)!, /ci-memory-23:32:\d\dZ: paused \d+ build tool process\(es\) of other sessions while a CI job runs and there is no memory for them beside it, up to 15 min/);
  const ticket = ci.holder()!.ticket;
  assert.equal(await tick(11), true, 'between the marks they stay');
  assert.equal(ci.holder()!.ticket, ticket);
  // w10898: at the upper mark the first goes on, and the next once there is room for it too
  assert.equal(await tick(12), true);
  assert.ok(!m.suspended(101) && !m.suspended(102) && m.suspended(202) && m.suspended(300));
  assert.match(m.lines.at(-1)!, /resumed \d+ process\(es\) \(its turn: there is memory for it/);
  assert.equal(await tick(12), true, 'one more only with room for both');
  assert.equal(await tick(20), false);

  assert.equal(await tick(3.5), true);
  t += PAUSE_CAP_MS;
  assert.equal(await tick(3.5), false, 'the 15-minute cap holds here too');
  assert.equal(await tick(3.5, 0), false);
  assert.equal(await tick(3.5), true);
  timed = H;
  await tick(3.5);
  assert.ok(m.suspended(202));
  timed = undefined;
  assert.equal(await tick(20, 0), false);
  assert.match(m.lines.at(-1)!, /\(the turn ended, w7737\)/);
});

test('a machine with no entry never pauses for CI memory (w10817)', () => {
  const ci = new CiMemory({ settings: () => ciMemoryMarks('off'), ciJobs: () => 1, availGB: () => 0.5, now: () => 0 });
  assert.equal(ci.holder(), undefined);
});

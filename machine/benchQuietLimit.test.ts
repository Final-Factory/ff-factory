// w11514: on biscuit on 2026-12-24 ticket t00000787 held the machine for 62 minutes; the builds it paused ran again after
// 15, and a CI job after 45, inside the turn, and its result said neither.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BenchQuiet, CHAIN_BREAK_MS, OUTSIDE, standingServer, PAUSE_CAP_MS, TURN_PAUSE_CAP_MS, TURN_PAUSE_CHAIN_MS, type QuietHolder, type QuietLook, type QuietState } from './benchQuiet.ts';
import { BenchOverlap, OVERLAP_FILE, QUIET_WATCH_FILE, overlapLines, readOverlap, writeOverlap, writeQuietWatch, type OverlapRecord } from './benchOverlap.ts';
import { heldBackArgs } from './benchHeldBack.ts';
import { BENCH_WARN_LEAD_MIN, turnDraining, turnNearEnd } from './benchLock.ts';
import type { ProcEnv } from './leftovers.ts';
import type { Proc } from './unity.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-24T19:27:18Z');

/** Each OS as its process listing shows it: the build tools and a CI runner's worker with and without the ci-park hook. */
const OSES = [
  { os: 'linux', cargo: '/home/u/.cargo/bin/cargo build', rustc: '/home/u/.rustup/toolchains/s/bin/rustc --crate-name a', runner: '/home/u/ffw/ffu-runners/ffu-biscuit', exe: '', py: 'python3 /opt/bench_queue.py ci-park' },
  { os: 'darwin', cargo: '/Users/b/.cargo/bin/cargo build', rustc: '/Users/b/.rustup/toolchains/s/bin/rustc --crate-name a', runner: '/Users/b/ffw/ffu-runners/ffu-m5', exe: '', py: 'python3 /opt/bench_queue.py ci-park' },
  { os: 'win32', cargo: 'C:\\u\\.cargo\\bin\\cargo.exe build', rustc: 'C:\\u\\.rustup\\toolchains\\s\\bin\\rustc.exe --crate-name a', runner: 'D:\\ffw\\ffu-runners\\ffu-beast-1', exe: '.exe', py: 'python.exe D:\\ffw\\bench-hook\\bench_queue.py ci-park' },
] as const;

type Os = (typeof OSES)[number];
const sep = (o: Os) => (o.os === 'win32' ? '\\' : '/');
const ciWorker = (o: Os, parked: boolean): Proc[] => [
  { pid: 900, ppid: 1, cmd: `${o.runner}${sep(o)}bin${sep(o)}Runner.Listener${o.exe} run` },
  { pid: 901, ppid: 900, cmd: `${o.runner}${sep(o)}bin${sep(o)}Runner.Worker${o.exe} spawnclient 1 2` },
  ...(parked ? [{ pid: 902, ppid: 901, cmd: o.py }] : []),
];
const runnerOf = (o: Os) => o.runner.split(/[\\/]/).pop();

const A = 'aaaaaaaa-1111';
const B = 'bbbbbbbb-2222';
const holderOf = (ticket: string, more: Partial<QuietHolder> = {}): QuietHolder => ({ ticket, session: 'hold0000', ownerPid: 100, timed: true, ...more });

function machine(o: Os, start: { procs: Proc[]; envs: Record<number, ProcEnv>; holder?: QuietHolder; state?: QuietState }) {
  const w = { now: T0, procs: start.procs, envs: start.envs, holder: start.holder as QuietHolder | undefined, file: start.state, lines: [] as string[], looks: [] as QuietLook[], stopped: new Set<number>(), watched: 0 };
  const make = () =>
    new BenchQuiet({
      mode: 'enforce',
      workerRoot: o.os === 'win32' ? 'D:\\ffw' : '/home/u/ffw',
      holder: () => w.holder,
      procs: async () => w.procs,
      envOf: async (pids) => new Map(pids.flatMap((p) => (w.envs[p] ? [[p, w.envs[p]] as const] : []))),
      log: (l) => w.lines.push(l),
      signal: async (targets, resume) => {
        for (const t of targets) if (resume) w.stopped.delete(t.pid); else w.stopped.add(t.pid);
        return targets.map((t) => ({ pid: t.pid, status: 'done' as const, id: '0' }));
      },
      read: () => w.file,
      write: (s) => ((w.file = JSON.parse(JSON.stringify(s)) as QuietState), true),
      now: () => w.now,
      onLook: (l) => void w.looks.push(l),
      onWatch: () => void w.watched++,
    });
  let q = make();
  const to = async (ms: number, every = 30_000) => {
    while (w.now < T0 + ms) {
      w.now = Math.min(w.now + every, T0 + ms);
      await q.tick();
    }
  };
  return { w, to, tick: () => q.tick(), restart: () => (q = make()) };
}

for (const o of OSES) {
  const builds: Proc[] = [
    { pid: 200, ppid: 1, cmd: o.cargo },
    { pid: 201, ppid: 200, cmd: o.rustc },
  ];
  const envs = { 200: { session: A }, 201: { session: A }, 202: { session: A }, 300: { session: B } };

  test(`${o.os}: a build stands still past 15 minutes of a timed turn, to its end (w11514)`, async () => {
    const m = machine(o, { procs: builds, envs, holder: holderOf('t00000787') });
    await m.tick();
    assert.deepEqual([...m.w.stopped], [200, 201]);
    await m.to(TURN_PAUSE_CAP_MS - 30_000);
    assert.deepEqual([...m.w.stopped], [200, 201]);
    assert.ok(TURN_PAUSE_CAP_MS >= (30 + BENCH_WARN_LEAD_MIN) * MIN, 'the cap outlasts a turn and its warning');
    m.w.holder = undefined;
    await m.to(TURN_PAUSE_CAP_MS);
    assert.equal(m.w.stopped.size, 0);
  });

  test(`${o.os}: at the cap a session's build runs again whole, and what it starts then is not paused again (w11514)`, async () => {
    const m = machine(o, { procs: builds, envs, holder: holderOf('t00000787') });
    await m.tick();
    await m.to(20 * MIN);
    // a compiler of the same build, first seen 20 minutes in, ends with the rest, not 15 minutes of its own later
    m.w.procs = [...builds, { pid: 202, ppid: 200, cmd: o.rustc }];
    await m.to(21 * MIN);
    assert.ok(m.w.stopped.has(202));
    await m.to(TURN_PAUSE_CAP_MS);
    assert.equal(m.w.stopped.size, 0);
    m.w.procs = [builds[0], { pid: 202, ppid: 200, cmd: o.rustc }, { pid: 300, ppid: 1, cmd: o.cargo }];
    m.w.envs = { ...envs };
    await m.to(TURN_PAUSE_CAP_MS + MIN);
    // another session's build that starts late has its own cap
    assert.deepEqual([...m.w.stopped], [300]);
    const look = m.w.looks.at(-1)!;
    assert.deepEqual([...new Set(look.running.map((r) => `${r.who}: ${r.why}`))], ['session aaaaaaaa: paused 35 min, the cap']);
    assert.deepEqual(look.paused, [B]);
  });

  test(`${o.os}: the record lists a resumed build and a CI job that starts inside the turn, with their times (w11514)`, async () => {
    const m = machine(o, { procs: [...builds, ...ciWorker(o, true)], envs, holder: holderOf('t00000787') });
    const kept: { rec?: OverlapRecord } = {};
    const held: string[] = [];
    const ov = new BenchOverlap({
      read: () => undefined,
      write: (_t, r) => void (kept.rec = JSON.parse(JSON.stringify(r)) as OverlapRecord),
      held: async (_t, text) => (held.push(text), 0),
      nearEnd: () => m.w.now >= T0 + 25 * MIN,
      log: () => undefined,
      now: () => m.w.now,
    });
    const run = async (ms: number) => {
      while (m.w.now < T0 + ms) {
        m.w.now += 5_000;
        await m.tick();
        ov.look(m.w.looks.at(-1)!);
        await ov.told();
      }
    };
    await run(24 * MIN);
    assert.deepEqual(kept.rec?.items, []);
    assert.deepEqual(held, []);
    await run(26 * MIN);
    assert.equal(held[0], `the paused builds of session aaaaaaaa and the CI job parked on ${runnerOf(o)}`);
    assert.ok(held.length >= 4, 'said again before bench_queue.py forgets it (60 s)');
    m.w.procs = [...builds, ...ciWorker(o, false)];
    await run(36 * MIN);
    m.w.procs = [builds[0]];
    await run(40 * MIN);
    const rec = kept.rec!;
    const at = (ms: number) => (T0 + ms) / 1000;
    const ci = rec.items.find((i) => i.kind === 'ci')!;
    assert.deepEqual(ci, { kind: 'ci', who: '', what: `on ${runnerOf(o)}`, why: 'let go by the ci-park hook', from: at(26 * MIN + 5_000), to: at(36 * MIN + 5_000) });
    const build = rec.items.find((i) => i.kind === 'build')!;
    assert.equal(build.who, 'session aaaaaaaa');
    assert.equal(build.why, 'paused 35 min, the cap');
    assert.ok(Math.abs(build.from - at(TURN_PAUSE_CAP_MS)) <= 10, `${build.from}`);
    assert.equal(build.to, undefined);
    assert.equal(held.at(-1), '', 'nothing is held back any more');
    assert.match(overlapLines(rec, m.w.now).join('\n'), /NOT QUIET: CI job on .* 19:53:23Z to 20:03:23Z \(let go by the ci-park hook\)/);
  });
}

const L = OSES[0];
const one: Proc[] = [{ pid: 200, ppid: 1, cmd: L.cargo }];
const oneEnv = { 200: { session: A } };

test('no build is paused while the machine\'s CI jobs drain, and the cap counts from the clock\'s start (w11514)', async () => {
  const m = machine(L, { procs: one, envs: oneEnv, holder: holderOf('t00000001') });
  await m.tick();
  assert.equal(m.w.stopped.size, 1);
  m.w.holder = holderOf('t00000001', { draining: true });
  await m.to(20 * MIN);
  assert.equal(m.w.stopped.size, 0);
  const looks = m.w.looks.length;
  m.w.holder = holderOf('t00000001');
  await m.to(20 * MIN + 30_000);
  assert.equal(m.w.stopped.size, 1);
  assert.equal(m.w.looks.length, looks + 1, 'the draining time is no look at the turn');
  await m.to(20 * MIN + TURN_PAUSE_CAP_MS - MIN);
  assert.equal(m.w.stopped.size, 1);
  assert.equal(turnDraining({ ciWait: true }), true);
  assert.equal(turnDraining({ approved: true }), true);
  assert.equal(turnDraining({ approved: true, turnStart: 5 }), false);
  assert.equal(turnDraining({}), false);
});

test('turns back to back hold a session back 90 minutes in all, a daemon restart included, and a real run clears it (w11514)', async () => {
  const m = machine(L, { procs: one, envs: oneEnv });
  let ticket = 0;
  const turn = async (from: number, to: number) => {
    m.w.holder = holderOf(`t0000000${++ticket}`);
    await m.to(from + 30_000);
    const stopped = m.w.stopped.size;
    await m.to(to);
    return stopped;
  };
  assert.equal(await turn(0, 30 * MIN), 1);
  assert.equal(await turn(30 * MIN, 60 * MIN), 1);
  m.restart();
  assert.equal(await turn(60 * MIN, 89 * MIN), 1);
  await m.to(93 * MIN);
  assert.equal(m.w.stopped.size, 0, 'the 90 minutes are used up inside the third turn');
  assert.match(m.w.lines.at(-1)!, /held back 90 min by turns back to back, the cap/);
  assert.equal(await turn(93 * MIN, 100 * MIN), 0);
  assert.equal(m.w.looks.at(-1)!.running[0].why, `held back ${TURN_PAUSE_CHAIN_MS / MIN} min by turns back to back, the cap`);
  m.w.holder = undefined;
  await m.to(100 * MIN + CHAIN_BREAK_MS);
  assert.equal(await turn(100 * MIN + CHAIN_BREAK_MS, 120 * MIN), 1);
});

test('a holder that is no timed turn keeps the 15 minutes per process (w7737)', async () => {
  const m = machine(L, { procs: one, envs: oneEnv, holder: { ticket: 'nightly', session: 'n', ownerPid: 100 } });
  await m.tick();
  await m.to(PAUSE_CAP_MS - 30_000);
  assert.equal(m.w.stopped.size, 1);
  await m.to(PAUSE_CAP_MS + 30_000);
  assert.equal(m.w.stopped.size, 0);
  assert.equal(m.w.looks.length, 0);
});

test("a person's build beside the turn is listed, the holder's own is not (w11514)", async () => {
  const procs: Proc[] = [
    { pid: 100, ppid: 1, cmd: 'bash' },
    { pid: 101, ppid: 100, cmd: L.cargo },
    { pid: 110, ppid: 1, cmd: L.cargo },
    { pid: 400, ppid: 1, cmd: L.cargo },
  ];
  const m = machine(L, { procs, envs: { 110: { session: 'hold0000' }, 400: {} }, holder: holderOf('t00000001') });
  await m.tick();
  assert.deepEqual(m.w.looks[0].running, [{ who: OUTSIDE, image: 'cargo', why: "a person's work is never paused" }]);
  assert.equal(m.w.watched, 1);
});

const lookOf = (ticket: string, running: QuietLook['running'] = []): QuietLook => ({ holder: holderOf(ticket), procs: [], running, paused: [] });

test('the record goes on after a restart, names the time nobody looked, and joins a build seen again at once (w11514)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w11514-'));
  try {
    const dir = path.join(root, 'daemon', 'bench.queue', 't00000001');
    fs.mkdirSync(dir, { recursive: true });
    let now = T0;
    const make = () => new BenchOverlap({ read: (t) => readOverlap(root, t), write: (t, r) => writeOverlap(root, t, r), log: () => undefined, now: () => now });
    const b = [{ who: 'session aaaaaaaa', image: 'rustc' }];
    let ov = make();
    const look = (running: QuietLook['running'] = [], step = 5_000) => {
      now += step;
      ov.look(lookOf('t00000001', running));
    };
    look();
    look(b);
    look();
    assert.deepEqual(readOverlap(root, 't00000001')!.items, [], 'one look is a build paused as it starts');
    look(b);
    look([{ who: 'session aaaaaaaa', image: 'cargo' }]);
    look();
    look(b);
    ov = make();
    look(b, 10_000);
    let r = readOverlap(root, 't00000001')!;
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0].what, 'cargo, rustc');
    assert.equal(r.items[0].from, T0 / 1000 + 20);
    assert.equal(r.items[0].to, undefined);
    ov = make();
    look([], 3 * MIN);
    r = readOverlap(root, 't00000001')!;
    assert.equal(r.gaps.length, 1);
    assert.equal(r.items[0].to, r.gaps[0].from);
    assert.match(overlapLines(r, now).at(-1)!, /NOT WATCHED 19:28:03Z to 19:31:03Z/);
    assert.match(overlapLines({ v: 1, first: now / 1000 - 60, last: now / 1000, items: [], gaps: [] }, now)[0], /^quiet to its end/);
    assert.match(overlapLines(undefined, now)[0], /^NOT RECORDED/);

    assert.equal(await writeQuietWatch(root, T0), undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'daemon', 'bench.queue', QUIET_WATCH_FILE), 'utf8')), { ts: T0 / 1000 });
    // a ticket let go meanwhile is not made again, and no other name is a path
    assert.ok(writeOverlap(root, 't00000002', r));
    assert.ok(!fs.existsSync(path.join(root, 'daemon', 'bench.queue', 't00000002')));
    assert.match(writeOverlap(root, '../x', r)!, /not a ticket name/);
    assert.deepEqual(fs.readdirSync(dir), [OVERLAP_FILE]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a queue script from before w11514 is asked once a turn, not every 15 seconds', async () => {
  let asked = 0;
  let now = T0;
  const lines: string[] = [];
  const ov = new BenchOverlap({ read: () => undefined, write: () => undefined, held: async () => (asked++, 2), log: (l) => lines.push(l), now: () => now });
  for (let i = 0; i < 10; i++) {
    now += 20_000;
    ov.look({ ...lookOf('t00000001'), paused: [A] });
    await ov.told();
  }
  assert.equal(asked, 1);
  assert.match(lines.join('\n'), /did not take what the turn holds back \(exit 2/);
  assert.deepEqual(heldBackArgs('q.py', ['-s'], '/r/daemon/bench.lock', 't00000001', 'x'), ['-s', 'q.py', '--lock', '/r/daemon/bench.lock', 'limits', '--ticket', 't00000001', '--held', 'x']);
});

test('a turn hears what it holds back only from its last minutes on (w11514)', () => {
  assert.equal(turnNearEnd(T0 + 20 * MIN, T0), false);
  assert.equal(turnNearEnd(T0 + BENCH_WARN_LEAD_MIN * MIN, T0), true);
});

for (const o of OSES) {
  test(`${o.os}: an installed FFU server beside the turn is named, and the turn is still quiet (w11514, t00000801)`, async () => {
    const world = o.os === 'win32' ? 'C:\\u\\ffu-world\\bin\\ffu-server.exe' : '/home/u/ffu-world/bin/ffu-server';
    const prog = world.replace(/\\/g, '/');
    const m = machine(o, { procs: [{ pid: 500, ppid: 1, cmd: `${world} --dir x/sector --listen 100.64.0.1:7778` }], envs: {}, holder: holderOf('t00000001') });
    await m.tick();
    const look = m.w.looks[0];
    assert.deepEqual(look.running, []);
    assert.deepEqual(look.standing, [prog]);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w11514-'));
    try {
      fs.mkdirSync(path.join(root, 'daemon', 'bench.queue', 't00000001'), { recursive: true });
      let now = T0;
      const ov = new BenchOverlap({ read: (t) => readOverlap(root, t), write: (t, r) => writeOverlap(root, t, r), log: () => undefined, now: () => now });
      for (let i = 0; i < 3; i++, now += 5_000) ov.look(look);
      const lines = overlapLines(readOverlap(root, 't00000001'), now);
      assert.match(lines[0], /^quiet to its end/);
      assert.equal(lines[1], `standing server beside it, as beside every turn here: ${prog} (w11514)`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const o of OSES) {
  test(`${o.os}: the shared worlds right under the worker folder are standing servers (w11514, t00000814)`, async () => {
    const at = (w: string) => (o.os === 'win32' ? `D:\\ffw\\${w}\\bin\\ffu-server.exe` : `/home/u/ffw/${w}/bin/ffu-server`);
    const [main, ff1] = [at('ffu-world'), at('ffu-world-ff1')];
    const m = machine(o, {
      procs: [
        { pid: 500, ppid: 1, cmd: `${main} --dir x/ffu-world/sector --start factory:2000:1 --tps 16 --listen 100.64.0.1:7777` },
        { pid: 501, ppid: 500, cmd: `${main} --ffu-crash-monitor @ffu-crash-500-1 x/crashes ffu-server 500` },
        { pid: 600, ppid: 1, cmd: `${ff1} --dir x/ffu-world-ff1/sector --start world-file:x/start.world --tps 16 --listen 100.64.0.1:7778` },
        { pid: 601, ppid: 600, cmd: `${ff1} --ffu-crash-monitor @ffu-crash-600-1 x/crashes ffu-server 600` },
      ],
      envs: {},
      holder: holderOf('t00000814'),
    });
    await m.tick();
    assert.deepEqual(m.w.looks[0].running, []);
    assert.deepEqual(m.w.looks[0].standing, [main, ff1].map((p) => p.replace(/\\/g, '/')));
    assert.deepEqual([...m.w.stopped], []);
  });
}

test('a server from a cargo target, a worker install or a session is no standing one (w11514)', async () => {
  const none = () => false;
  for (const cmd of [
    '/home/u/src/ffu/target/release/ffu-server --listen :1',
    '/home/u/ffw/ffu-slots/2/bin/ffu-server --listen :1',
    'D:\\ffw\\ffu-slots\\2\\bin\\ffu-server.exe --listen :1',
    '/home/u/ffw/sandboxes/agent-work/a/ffu-world/bin/ffu-server --listen :1',
    '/home/u/ffw/tmp/ffa-1/ffu-world/bin/ffu-server --listen :1',
    '/home/u/ffw/ffu-worlds/bin/ffu-server --listen :1',
    '/home/u/ffw/ffu-world/target/release/bin/ffu-server --listen :1',
    '/home/u/ffu-world/bin/ffu-headless serve',
    'ffu-server --listen :1',
  ])
    assert.equal(standingServer({ cmd }, cmd.startsWith('D:') ? 'd:/ffw/' : '/home/u/ffw', none), undefined, cmd);
  const cmd = '/home/u/ffu-world/bin/ffu-server --listen :1';
  const m = machine(L, { procs: [{ pid: 500, ppid: 1, cmd }], envs: { 500: { person: 'p' } }, holder: holderOf('t00000001') });
  await m.tick();
  assert.deepEqual(m.w.looks[0].running, [{ who: OUTSIDE, image: 'ffu-server', why: "a person's work is never paused" }]);
});

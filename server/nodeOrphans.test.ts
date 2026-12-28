// w11174: a finished worker's programs that run the daemon's own node are found by session and ancestry (machine/nodeOrphans.ts).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LeftoverReaper, envFrom, localReaders, macEnvLine, personEnv, readEnvs, winEnvScript, realInspect, slotContext, slotProcList, type LeftoverDeps, type ProcEnv } from '../machine/leftovers.ts';
import { above, hostWatchTestKind, isAgentNodeCmd, macCiMarks, nodeOrphanMode, readCiMarks, scopeSession, testAgentHostOwner, withOwner, withoutDaemonNode, type NodeOrphanMode } from '../machine/nodeOrphans.ts';
import { scopeUnit } from '../machine/linuxScope.ts';
import { realDeps, type Proc, type UnityPlatform } from '../machine/unity.ts';
import { testOwner } from '../shared/testOwner.ts';
import { finishedRows, runningIn, type CleanupFacts, type SlotContext } from './cleanupFolders.ts';
import { fencedPs } from './testProcs.ts';

const MIN = 60_000;
interface P extends Proc {
  env?: ProcEnv;
  /** Returned only by strictEnvOf (like FF_TEST_OWNER, which ordinary envOf drops). */
  testEnv?: ProcEnv;
  ci?: boolean;
  /** Its environment cannot be read. */
  unread?: boolean;
  born?: number;
  /** CPU ms it uses each minute. */
  busy?: number;
}
interface Layout {
  platform: UnityPlatform;
  root: string;
  node: string;
  init: P;
  sep: string;
}
const LINUX: Layout = { platform: 'linux', root: '/home/u/ffw', node: '/home/u/ffw/daemon/node-v24.22.1/bin/node', init: { pid: 9212, ppid: 1, cmd: '/usr/lib/systemd/systemd --user' }, sep: '/' };
const MAC: Layout = { platform: 'darwin', root: '/Users/u/ffw', node: '/Users/u/ffw/daemon/node-v24.22.1/bin/node', init: { pid: 1, ppid: 0, cmd: '/sbin/launchd' }, sep: '/' };
const WIN: Layout = { platform: 'win32', root: 'D:\\work\\ffw', node: '"D:\\work\\ffw\\daemon\\node-v24.22.1\\node.exe"', init: { pid: 4, ppid: 0, cmd: 'System', name: 'System' }, sep: '\\' };
const at = (l: Layout, ...p: string[]) => [l.root, ...p].join(l.sep);
const env = (session: string): ProcEnv => ({ session, sandbox: 'agent6', machine: 'biscuit' });

/** The two programs of biscuit, 2026-12-21, on each system: a test run and the test file that hangs, their starter gone. */
const orphans = (l: Layout, session = '8d8cbd98'): P[] => {
  const top = l.platform === 'win32' ? 777_777 : l.init.pid;
  return [
    { pid: 3745131, ppid: top, cmd: `${l.node} --test ${at(l, 'tmp', `ffa-${session}`, 'ff-watchdog-x', 'hang.test.ts')}`, name: 'node.exe', env: env(session) },
    { pid: 3745231, ppid: 3745131, cmd: `${l.node} ${at(l, 'tmp', `ffa-${session}`, 'ff-watchdog-x', 'hang.test.ts')}`, name: 'node.exe', env: env(session) },
  ];
};
const daemon = (l: Layout): P => ({ pid: 100, ppid: l.init.pid, cmd: `${l.node} ${at(l, 'daemon', 'app', 'machine', 'daemon.ts')} ${at(l, 'daemon', 'daemon.json')}`, name: 'node.exe' });

function machine(l: Layout, extra: P[], o: { mode?: NodeOrphanMode; live?: string[]; resumable?: string[]; own?: string; ready?: boolean; pause?: string; ciFails?: boolean; scope?: string; root?: string; timedRun?: string; /** 0: the real one. */ grace?: number } = {}) {
  const st = { procs: [l.init, daemon(l), ...extra], now: 1_000 * 60 * MIN, live: new Set(o.live ?? []), signals: [] as string[], logs: [] as string[], events: [] as string[], open: new Map((o.resumable ?? []).map((id) => [id, 'a request still waits for it'])) };
  const deps: LeftoverDeps = {
    platform: l.platform,
    machineId: 'biscuit',
    procs: async () => st.procs.map(({ pid, ppid, cmd, name }) => ({ pid, ppid, cmd, ...(name ? { name } : {}) })),
    envOf: async (pids) => new Map(st.procs.filter((p) => pids.includes(p.pid) && p.env && !p.unread).map((p) => [p.pid, p.env!])),
    ...(extra.some((p) => p.testEnv)
      ? {
          strictEnvOf: async (pids, unread) => {
            const out = new Map<number, ProcEnv>();
            for (const p of st.procs) {
              if (!pids.includes(p.pid)) continue;
              if (p.unread) {
                unread.add(p.pid);
                continue;
              }
              if (p.testEnv) out.set(p.pid, p.testEnv);
              else if (p.env) out.set(p.pid, p.env);
            }
            return out;
          },
        }
      : {}),
    inspect: async (pids) => st.procs.filter((p) => pids.includes(p.pid)).map((p) => ({ pid: p.pid, startedAt: p.born ?? 1, cpuMs: ((p.busy ?? 0) * st.now) / MIN })),
    sessionLive: (id) => st.live.has(id),
    sessionKnown: (id) => id !== 'stranger',
    resumable: (id) => (o.resumable ?? []).includes(id),
    wakeAt: () => undefined,
    liveSandboxes: () => new Set(),
    ready: () => o.ready ?? true,
    slotRoots: () => [at(l, 'players')],
    tempRoot: () => at(l, 'tmp'),
    leases: () => [],
    protectedPaths: () => [at(l, 'repo'), at(l, 'daemon')],
    places: () => [],
    self: () => [100, l.init.pid],
    host: 'biscuit',
    kill: (pid, sig) => {
      st.signals.push(`${sig} ${pid}`);
      st.procs = st.procs.filter((p) => p.pid !== pid);
    },
    exists: () => false,
    remove: () => undefined,
    sleep: async () => undefined,
    now: () => st.now,
    log: (x) => void st.logs.push(x),
    onEvent: (x) => void st.events.push(x),
    ...(o.pause ? { pauseEnds: () => o.pause } : {}),
    ...(o.mode ? { nodeOrphans: () => o.mode! } : {}),
    ciMarks: async (pids) => {
      if (o.ciFails) throw new Error('ps failed');
      const of = st.procs.filter((p) => pids.includes(p.pid));
      return { ci: new Set(of.filter((p) => p.ci).map((p) => p.pid)), unread: new Set(of.filter((p) => p.unread).map((p) => p.pid)) };
    },
    ownSession: () => o.own,
    notClosed: (id) => st.open.get(id),
    ...(o.grace === undefined ? { closedGraceMs: 2 * MIN } : o.grace ? { closedGraceMs: o.grace } : {}),
    ...(o.scope ? { scope: o.scope } : {}),
    ...(o.root ? { root: o.root } : {}),
    timedRunLive: (id) => id === o.timedRun,
  };
  const reaper = new LeftoverReaper(deps);
  return {
    st,
    reaper,
    looks: async (n: number) => {
      for (let i = 0; i < n; i++) {
        st.now += MIN;
        await reaper.look();
      }
    },
  };
}

for (const l of [LINUX, MAC, WIN]) {
  test(`w11174 ${l.platform}: a finished worker's test run on the daemon's node is ended in mode end, child first, and only it`, async () => {
    const m = machine(l, orphans(l), { mode: 'end' });
    await m.looks(1);
    assert.deepEqual(m.st.signals, [], 'one look ends nothing');
    await m.looks(8);
    assert.deepEqual(m.st.signals, ['SIGTERM 3745231', 'SIGTERM 3745131']);
    assert.match(m.st.events.join('\n'), /left by worker 8d8cbd98/);
  });

  test(`w11174 ${l.platform}: mode log names both once and signals nothing; off says and does nothing`, async () => {
    const m = machine(l, orphans(l), { mode: 'log' });
    await m.looks(20);
    assert.deepEqual(m.st.signals, []);
    assert.deepEqual(m.st.events, []);
    const said = m.st.logs.filter((x) => x.includes('would end'));
    assert.equal(said.length, 2, m.st.logs.join('\n'));
    assert.match(said.find((x) => x.includes('pid 3745131 '))!, /FF_NODE_ORPHANS=log\): would end pid 3745131 .*left by worker 8d8cbd98 \(sandbox agent6\).*hang\.test\.ts/);
    const r = m.reaper.report();
    assert.deepEqual([r.players, r.others, r.persons, r.busyJobs], [[], 0, [], []], 'a log-only look reports nothing new');
    for (const mode of ['off', undefined] as const) {
      const off = machine(l, orphans(l), { mode });
      await off.looks(20);
      assert.deepEqual([off.st.signals, off.st.logs], [[], []]);
    }
  });

  test(`w11174 ${l.platform}: a live worker's node test run, the daemon, an agent host and a CI runner's node are all spared`, async () => {
    const top = l.platform === 'win32' ? 777_777 : l.init.pid;
    const m = machine(
      l,
      [
        // A live worker: its host, claude, a test run below them, and one it detached.
        { pid: 200, ppid: top, cmd: `${l.node} ${at(l, 'daemon', 'app', 'machine', 'agentHost.ts')} ${at(l, 'daemon', 'hosts', 'live1')}`, name: 'node.exe', env: env('live1') },
        { pid: 201, ppid: 200, cmd: 'claude', name: 'claude.exe', env: env('live1') },
        { pid: 202, ppid: 201, cmd: `${l.node} --test a.test.ts`, name: 'node.exe', env: env('live1') },
        { pid: 203, ppid: top, cmd: `${l.node} --test detached.test.ts`, name: 'node.exe', env: env('live1') },
        // A lingering host whose worker reads as stopped: its tree stays its own.
        { pid: 210, ppid: top, cmd: `${l.node} ${at(l, 'daemon', 'app', 'machine', 'agentHost.ts')} ${at(l, 'daemon', 'hosts', 'gone1')}`, name: 'node.exe', env: env('gone1') },
        { pid: 211, ppid: 210, cmd: `${l.node} --test b.test.ts`, name: 'node.exe', env: env('gone1') },
        // The daemon's own helper, though it carries a stopped worker's session.
        { pid: 220, ppid: 100, cmd: `${l.node} -e work()`, name: 'node.exe', env: env('gone1') },
        // A CI runner started from a stopped worker's shell, its job's node and that one's child; and a node above a job.
        { pid: 230, ppid: top, cmd: `${l.node} run-runner.js`, name: 'node.exe', env: env('gone1') },
        { pid: 231, ppid: 230, cmd: `${l.node} index.js`, name: 'node.exe', env: env('gone1'), ci: true },
        { pid: 232, ppid: 231, cmd: `${l.node} --test c.test.ts`, name: 'node.exe', env: env('gone1') },
      ],
      { mode: 'end', live: ['live1'] },
    );
    await m.looks(30);
    assert.deepEqual(m.st.signals, []);
    assert.match(m.st.logs.join('\n'), /kept pid 230 .*pid 231 \(below it\) is a CI runner's/);
  });

  test(`w11174 ${l.platform}: what cannot be read or attributed is kept, and said once`, async () => {
    const top = l.platform === 'win32' ? 777_777 : l.init.pid;
    const m = machine(
      l,
      [
        { pid: 300, ppid: top, cmd: `${l.node} --test ${at(l, 'tmp', 'ffa-gone1', 'x.test.ts')}`, name: 'node.exe', env: env('gone1'), unread: true },
        { pid: 301, ppid: top, cmd: `${l.node} --test y.test.ts`, name: 'node.exe' },
        { pid: 302, ppid: top, cmd: `${l.node} --test z.test.ts`, name: 'node.exe', env: { session: 'other', machine: 'elsewhere' } },
        // Its own environment reads, its child's does not.
        { pid: 303, ppid: top, cmd: `${l.node} --test v.test.ts`, name: 'node.exe', env: env('gone1') },
        { pid: 304, ppid: 303, cmd: 'helper', name: 'helper.exe', unread: true },
      ],
      { mode: 'end' },
    );
    await m.looks(30);
    assert.deepEqual(m.st.signals, []);
    for (const pid of [300, 301, 302, 303]) assert.equal(m.st.logs.filter((x) => x.includes(`kept pid ${pid} `)).length, 1, `pid ${pid}\n${m.st.logs.join('\n')}`);
  });
}

test('w11174: kept while CI marks cannot be read, before the welcome, for the daemon\'s own session, and never hurried by a pause', async () => {
  for (const o of [{ ciFails: true }, { ready: false }, { own: '8d8cbd98' }, { live: ['8d8cbd98'] }, { live: ['8d8cbd98'], pause: 'the pause ran out' }]) {
    const m = machine(LINUX, orphans(LINUX), { mode: 'end', ...o });
    await m.looks(30);
    assert.deepEqual(m.st.signals, [], JSON.stringify(o));
  }
  // A request still waits for the worker: kept however long that takes, and its grace starts when it closes.
  const m = machine(LINUX, orphans(LINUX), { mode: 'end', resumable: ['8d8cbd98'], grace: 0 });
  await m.looks(300);
  assert.deepEqual(m.st.signals, []);
  assert.equal(m.st.logs.filter((x) => /kept pid 3745131 .*is stopped, not closed: a request still waits for it/.test(x)).length, 1, m.st.logs.join('\n'));
  m.st.open.clear();
  await m.looks(20);
  assert.deepEqual(m.st.signals, [], 'closed 19 minutes');
  await m.looks(2);
  assert.equal(m.st.signals.length, 2);
});

test('w11174/w11355: unset defaults to end on macOS and Linux, log on Windows; explicit unknown values fall back to log', () => {
  assert.deepEqual(
    [undefined, '', '  ', 'END ', 'off', 'log', 'on', 'enforce'].map((v) => nodeOrphanMode(v, 'darwin')),
    ['end', 'end', 'end', 'end', 'off', 'log', 'log', 'log'],
  );
  assert.deepEqual(
    [undefined, '', '  '].map((v) => nodeOrphanMode(v, 'linux')),
    ['end', 'end', 'end'],
  );
  assert.deepEqual(
    [undefined, '', '  ', 'END ', 'off', 'log', 'on'].map((v) => nodeOrphanMode(v, 'win32')),
    ['log', 'log', 'log', 'end', 'off', 'log', 'log'],
  );
});

test('w11174: only the daemon folder\'s node, npm, npx and corepack are taken off a command line', () => {
  const k = ['/home/u/ffw/daemon', 'c:/ff worker/daemon'];
  const names = (c: string) => k.some((x) => withoutDaemonNode(c, k).includes(x));
  for (const c of ['/home/u/ffw/daemon/node-v24.22.1/bin/node --test a', '/home/u/ffw/daemon/node-v24.22.1/bin/node /home/u/ffw/daemon/node-v24.22.1/bin/npm test', 'node /home/u/ffw/daemon/node-v26.0.0/lib/node_modules/npm/bin/npm-cli.js ci', '"c:/ff worker/daemon/node-v24.22.1/node.exe" --test a']) assert.equal(names(c), false, c);
  for (const c of ['/home/u/ffw/daemon/node-v24.22.1/bin/node /home/u/ffw/daemon/app/machine/agentHost.ts x', '/home/u/ffw/daemon/node-v24.22.1/bin/claude', '/home/u/ffw/daemon/node-v24.22.1/bin/node --import=/home/u/ffw/daemon/app/x.ts a', '/home/u/ffw/daemon/node-package/bin/node a', '/home/u/ffw/daemon/node-v24.22.1/bin/node /home/u/ffw/daemon/node-v24.22.1/lib/node_modules/@anthropic-ai/claude-code/cli.js']) assert.equal(names(c), true, c);
});

test('w11174: a parent born after its child is a reused pid, not above it', () => {
  const procs = [{ pid: 10, ppid: 20, cmd: 'a' }, { pid: 20, ppid: 30, cmd: 'b' }, { pid: 30, ppid: 1, cmd: 'c' }];
  assert.deepEqual(above(10, procs, () => false), [20, 30]);
  assert.deepEqual(above(10, procs, () => false, new Map([[10, { pid: 10, startedAt: 5_000 }], [20, { pid: 20, startedAt: 90_000 }]])), []);
});

test('w11174: a Mac\'s ps lines as CI marks; no environment is unread, one with no line too, a defunct one is neither', () => {
  const r = macCiMarks('  10 node a HOME=/Users/u PATH=/bin GITHUB_ACTIONS=true\n  11 node b PATH=/bin\n  12 node c\n  14 (node)\n  15 <defunct>\n', [10, 11, 12, 13, 14, 15]);
  assert.deepEqual([[...r.ci], [...r.unread]], [[10], [11, 12, 13]]);
});

test('w11174: a real process\'s CI marker is read, and a gone one is neither', { skip: process.platform !== 'linux' }, async () => {
  const start = (e: NodeJS.ProcessEnv) => spawn(process.execPath, ['-e', 'console.log(1); setTimeout(() => 0, 20000)'], { env: { PATH: process.env.PATH, ...e }, stdio: ['ignore', 'pipe', 'ignore'] });
  const kids = [start({ RUNNER_TRACKING_ID: 'github_1' }), start({})];
  try {
    await Promise.all(kids.map((k) => new Promise((r) => k.stdout!.once('data', r))));
    const [ci, plain] = kids.map((k) => k.pid!);
    const r = await readCiMarks('linux', [ci!, plain!, 2 ** 22 + 5], async () => new Map());
    assert.deepEqual([[...r.ci], [...r.unread]], [[ci], []]);
  } finally {
    for (const k of kids) k.kill();
  }
});

test('w11174: a worker that comes back between two signals: its other program is let be, not called stuck, and ended once closed again', async () => {
  const m = machine(LINUX, orphans(LINUX), { mode: 'end' });
  const kill = m.reaper['d'].kill;
  m.reaper['d'].kill = async (pid, sig) => {
    m.st.open.set('8d8cbd98', 'it is on a request that is not closed');
    return kill(pid, sig);
  };
  await m.looks(6);
  assert.deepEqual(m.st.signals, ['SIGTERM 3745231'], 'the parent gets no signal at all');
  assert.match(m.st.events[0]!, /^ended 1 process.*3745231; let be 1 process.*3745131/);
  assert.doesNotMatch(m.st.events.join(), /could not end|SIGKILL/);
  m.reaper['d'].kill = kill;
  m.st.open.clear();
  await m.looks(5);
  assert.deepEqual(m.st.signals, ['SIGTERM 3745231', 'SIGTERM 3745131'], 'not shelved for an hour, and SIGTERM first');
});

test('w11174: a worker open for a moment between two looks starts its 20 minutes again', async () => {
  const m = machine(LINUX, orphans(LINUX), { mode: 'end', grace: 20 * MIN });
  const kill = m.reaper['d'].kill;
  m.reaper['d'].kill = async (pid, sig) => {
    m.st.open.set('8d8cbd98', 'it is on a request that is not closed');
    return kill(pid, sig);
  };
  for (let i = 0; i < 23; i++) {
    await m.looks(1);
    m.st.open.clear();
  }
  assert.deepEqual(m.st.signals, ['SIGTERM 3745231']);
  await m.looks(16);
  assert.deepEqual(m.st.signals, ['SIGTERM 3745231']);
  await m.looks(5);
  assert.deepEqual(m.st.signals, ['SIGTERM 3745231', 'SIGTERM 3745131']);
});

test('w11174: a program that ignores SIGTERM and then fails its check gets no SIGKILL, and no signal each look', async () => {
  const m = machine(LINUX, [lone(LINUX)], { mode: 'end' });
  const { inspect } = m.reaper['d'];
  let blind = false;
  m.reaper['d'].kill = async (pid, sig) => {
    m.st.signals.push(`${sig} ${pid}`);
    blind = true;
  };
  m.reaper['d'].inspect = async (pids) => (blind ? [] : inspect(pids));
  for (let i = 0; i < 40; i++) {
    blind = false;
    await m.looks(1);
  }
  assert.deepEqual(m.st.signals, ['SIGTERM 500']);
  assert.equal(m.st.events.length, 1);
  assert.match(m.st.events[0]!, /^let be 1 process.*pid 500/);
});

test('w11174: a listing that fails after SIGTERM does not call a program ended that was let be', async () => {
  const m = machine(LINUX, orphans(LINUX), { mode: 'end' });
  const { kill, procs } = m.reaper['d'];
  m.reaper['d'].kill = async (pid, sig) => {
    m.st.open.set('8d8cbd98', 'the portal is not connected');
    return kill(pid, sig);
  };
  m.reaper['d'].sleep = async () => {
    m.reaper['d'].procs = async () => {
      m.reaper['d'].procs = procs;
      throw new Error('ps failed');
    };
  };
  await m.looks(6);
  assert.match(m.st.events[0]!, /^ended 1 process.*3745231; let be 1 process.*3745131/);
});

test('w11174: mode end says so when the last check drops a tree: a new program came in below it', async () => {
  const m = machine(LINUX, [lone(LINUX)], { mode: 'end' });
  const { procs } = m.reaper['d'];
  m.reaper['d'].freshProcs = async () => [...(await procs()), { pid: 501, ppid: 500, cmd: 'new' }];
  await m.looks(6);
  assert.deepEqual(m.st.signals, []);
  assert.equal(m.st.logs.filter((x) => /kept pid 500 .*changed while it was looked at/.test(x)).length, 1);
});

test('w11174: one that fails its check before SIGTERM is not SIGKILLed when the check passes again', async () => {
  const m = machine(LINUX, orphans(LINUX), { mode: 'end' });
  const kill = m.reaper['d'].kill;
  m.reaper['d'].kill = async (pid, sig) => {
    if (pid === 3745231) m.st.open.set('8d8cbd98', 'the portal is not connected');
    return kill(pid, sig);
  };
  m.reaper['d'].sleep = async () => void m.st.open.clear();
  await m.looks(6);
  assert.equal(m.st.signals[0], 'SIGTERM 3745231');
  assert.ok(!m.st.signals.some((x) => x.startsWith('SIGKILL')), m.st.signals.join());
});

test('w11174: a look that fails to read environments counts for no time closed', async () => {
  const m = machine(LINUX, orphans(LINUX), { mode: 'end', grace: 20 * MIN });
  await m.looks(15);
  m.reaper['d'].strictEnvOf = async () => {
    throw new Error('ps failed');
  };
  await m.looks(10);
  m.reaper['d'].strictEnvOf = undefined;
  await m.looks(15);
  assert.deepEqual(m.st.signals, [], 'the clock began again after the failed looks');
  await m.looks(10);
  assert.equal(m.st.signals.length, 2);
});

/** A finished worker's lone test run, and what else is on the machine: it must be kept in mode end. */
const lone = (l: Layout, o: Partial<P> = {}): P => ({ pid: 500, ppid: l.init.pid, cmd: `${l.node} --test q.test.ts`, name: 'node.exe', env: env('gone1'), ...o });
const NODE = LINUX.node;
const keptCases: [string, P[], Parameters<typeof machine>[2]?][] = [
  ['a live worker above it', [{ pid: 400, ppid: 9212, cmd: 'bash run.sh', env: env('live1') }, lone(LINUX, { ppid: 400 })]],
  ['a live worker below it', [lone(LINUX), { pid: 501, ppid: 500, cmd: 'python3 x', env: env('live1') }]],
  ['a waiting worker below it', [lone(LINUX), { pid: 501, ppid: 500, cmd: 'python3 x', env: env('wait1') }], { resumable: ['wait1'] }],
  ['a living parent of no worker', [{ pid: 400, ppid: 9212, cmd: 'tmux' }, lone(LINUX, { ppid: 400 })]],
  ['a daemon started below it with a worker of its own', [lone(LINUX), { pid: 501, ppid: 500, cmd: `node /tmp/clone/machine/daemon.ts /tmp/x.json`, env: env('gone1') }]],
  ['an idle CI runner below it', [lone(LINUX), { pid: 501, ppid: 500, cmd: '/home/u/r1/bin/Runner.Listener run', env: env('gone1') }]],
  ['an idle CI runner by its folder', [lone(LINUX), { pid: 501, ppid: 500, cmd: '/home/u/ffw/ffu-runners/r1/run.sh', env: env('gone1') }]],
  ['a program for a person below it', [lone(LINUX), { pid: 501, ppid: 500, cmd: 'app', env: { ...env('gone1'), person: 'gone1' } }]],
  ['a live timed run below it', [lone(LINUX), { pid: 501, ppid: 500, cmd: 'python3 bench', env: { ...env('gone1'), run: 'tr_1' } }], { timedRun: 'tr_1' }],
  ['a program that names the main clone below it', [lone(LINUX), { pid: 501, ppid: 500, cmd: 'git -C /home/u/ffw/repo log', env: env('gone1') }]],
  ['another scope', [lone(LINUX, { env: { ...env('gone1'), root: '/home/u/ffw', scope: 'ffu' } })], { scope: 'hub', root: '/home/u/ffw' }],
  ['no scope in its environment', [lone(LINUX, { env: { ...env('gone1'), root: '/home/u/ffw' } })], { scope: 'hub', root: '/home/u/ffw' }],
  ['no root in its environment', [lone(LINUX, { env: { ...env('gone1'), scope: 'hub' } })], { scope: 'hub', root: '/home/u/ffw' }],
  ['its own work', [lone(LINUX, { busy: 5_000 })]],
  ['a daemon by a relative path below it', [lone(LINUX), { pid: 501, ppid: 500, cmd: 'node machine/daemon.ts cfg.json', env: env('gone1') }]],
  ['work below it', [lone(LINUX), { pid: 501, ppid: 500, cmd: 'cc1', env: env('gone1'), busy: 5_000 }]],
  ['a helper of no session below it', [lone(LINUX), { pid: 501, ppid: 500, cmd: 'helper' }]],
  ['an agent scope of another worker', [lone(LINUX, { env: { ...env('gone1'), inScope: 'live1' } })]],
  ['an agent scope, but another computer named', [lone(LINUX, { env: { session: 'gone1', by: 'scope', machine: 'elsewhere' } })]],
  ['a session this daemon does not know', [lone(LINUX, { env: env('stranger') })]],
];
test('w11174: kept in mode end by any one of its kin, its scope or its work', async () => {
  for (const [what, procs, o] of keptCases) {
    const m = machine(LINUX, procs, { mode: 'end', live: ['live1'], ...o });
    await m.looks(40);
    assert.deepEqual(m.st.signals.filter((x) => x.endsWith(' 500')), [], what);
    assert.equal(m.st.logs.filter((x) => x.includes('kept pid 500 ')).length, 1, `${what}\n${m.st.logs.join('\n')}`);
  }
  // A waiting worker above it; the sweep's own grace for that worker's shell is not reached in 10 looks.
  const w = machine(LINUX, [{ pid: 400, ppid: 9212, cmd: 'bash run.sh', env: env('wait1') }, lone(LINUX, { ppid: 400 })], { mode: 'end', resumable: ['wait1'] });
  await w.looks(10);
  assert.deepEqual(w.st.signals, []);
  // The same process with nothing to keep it, its scope and root said, is ended.
  const m = machine(LINUX, [lone(LINUX, { env: { ...env('gone1'), root: '/home/u/ffw', scope: 'hub' } })], { mode: 'end', scope: 'hub', root: '/home/u/ffw' });
  await m.looks(9);
  assert.deepEqual(m.st.signals, ['SIGTERM 500']);
});

test('w11174: a worker that comes back starts its clock again, and a pid that went to another program is not ended', async () => {
  const m = machine(LINUX, orphans(LINUX), { mode: 'end' });
  await m.looks(2);
  m.st.live.add('8d8cbd98');
  await m.looks(3);
  m.st.live.delete('8d8cbd98');
  await m.looks(2);
  assert.deepEqual(m.st.signals, []);
  for (const p of m.st.procs) if (p.pid === 3745231) p.cmd = `${NODE} other.ts`;
  await m.looks(1);
  assert.ok(!(m.st.signals as string[]).includes('SIGTERM 3745231'), 'a new command line starts its looks again');
});

test('w11174: a read that fails, or loses a process, or a child that comes at the last moment, keeps it', async () => {
  const d = (m: ReturnType<typeof machine>) => (m.reaper as unknown as { d: LeftoverDeps }).d;
  const two = (): P[] => [lone(LINUX), { pid: 501, ppid: 500, cmd: 'app', env: env('gone1') }];
  // The strict read throws: nothing judged, said once.
  const a = machine(LINUX, two(), { mode: 'end' });
  d(a).strictEnvOf = async () => Promise.reject(new Error('ps -E failed (1)'));
  await a.looks(30);
  assert.deepEqual(a.st.signals.filter((x) => x.endsWith(' 500')), []);
  assert.equal(a.st.logs.filter((x) => x.includes('look failed')).length, 1);
  // Every second read of a look gives nothing for one process, or says it is unread.
  for (const how of ['lost', 'unread']) {
    const b = machine(LINUX, two(), { mode: 'end' });
    let first = true;
    d(b).strictEnvOf = async (pids, unread) => {
      const got = await d(b).envOf(pids);
      if (!first) got.delete(501);
      if (!first && how === 'unread') unread.add(501);
      first = !first;
      return got;
    };
    await b.looks(9);
    assert.deepEqual(b.st.signals, [], how);
    assert.ok(b.st.logs.some((x) => x.includes('environment that cannot be read')), b.st.logs.join('\n'));
  }
  // A child that starts between the judging and the ending.
  const c = machine(LINUX, [lone(LINUX)], { mode: 'end' });
  d(c).freshProcs = async () => [...(await d(c).procs()), { pid: 777, ppid: 500, cmd: 'Runner.Worker' }];
  await c.looks(30);
  assert.deepEqual(c.st.signals, []);
  // The same command under the same pid, started since.
  const e = machine(LINUX, [lone(LINUX)], { mode: 'end' });
  d(e).freshProcs = async () => {
    for (const p of e.st.procs) if (p.pid === 500) p.born = e.st.now;
    return d(e).procs();
  };
  await e.looks(9);
  assert.deepEqual(e.st.signals, []);
});

test('w11174: a waiting script with a new short child each minute is at work, and what a resumed worker started has its own grace', async () => {
  const m = machine(LINUX, [lone(LINUX)], { mode: 'end' });
  for (let i = 0; i < 40; i++) {
    m.st.procs = [...m.st.procs.filter((p) => p.pid < 1000), { pid: 1000 + i, ppid: 500, cmd: `step ${i}`, env: env('gone1') }];
    await m.looks(1);
  }
  assert.deepEqual(m.st.signals, []);
  // A clock already run out, and a process started later under the same closed session.
  const r = machine(LINUX, [lone(LINUX)], { mode: 'log', grace: 10 * MIN });
  await r.looks(20);
  r.st.procs.push(lone(LINUX, { pid: 502, cmd: `${NODE} --test later.ts`, born: r.st.now }));
  await r.looks(9);
  assert.ok(!r.st.logs.some((x) => x.includes('would end pid 502 ')));
  await r.looks(4);
  assert.ok(r.st.logs.some((x) => x.includes('would end pid 502 ')));
});

test('w11174: a worker given work again just before SIGTERM, or between it and SIGKILL, keeps what still runs', async () => {
  const d = (m: ReturnType<typeof machine>) => (m.reaper as unknown as { d: LeftoverDeps }).d;
  // Reopened while the last listing is taken; mode log says so and does not say "would end".
  for (const mode of ['end', 'log'] as const) {
    const a = machine(LINUX, [lone(LINUX)], { mode });
    d(a).freshProcs = async () => {
      a.st.open.set('gone1', 'it has a check-in set');
      return d(a).procs();
    };
    await a.looks(30);
    assert.deepEqual(a.st.signals, []);
    assert.ok(!a.st.logs.some((x) => x.includes('would end')), a.st.logs.join('\n'));
  }
  // SIGTERM does not end it; the worker comes back, or nothing changes, in the seconds before SIGKILL.
  for (const back of [true, false]) {
    const b = machine(LINUX, [lone(LINUX)], { mode: 'end' });
    d(b).kill = (pid, sig) => void b.st.signals.push(`${sig} ${pid}`);
    d(b).sleep = async () => void (back && b.st.live.add('gone1'));
    await b.looks(9);
    assert.deepEqual(b.st.signals, back ? ['SIGTERM 500'] : ['SIGTERM 500', 'SIGKILL 500']);
  }
});

test('w11174: hours asleep count neither as closed nor as idle', async () => {
  const m = machine(LINUX, [lone(LINUX, { busy: 30_000 })], { mode: 'end' });
  await m.looks(2);
  // Asleep: the clock moves, the program does no work.
  const inspect = (m.reaper as unknown as { d: LeftoverDeps }).d;
  const real = inspect.inspect;
  const slept = 8 * 60 * MIN;
  inspect.inspect = async (pids) => (await real(pids)).map((f) => ({ ...f, cpuMs: f.cpuMs! - (30_000 * slept) / MIN }));
  m.st.now += slept;
  await m.looks(30);
  assert.deepEqual(m.st.signals, [], 'at work before and after');
  const idle = machine(LINUX, [lone(LINUX)], { mode: 'end', grace: 0 });
  await idle.looks(15);
  idle.st.now += slept;
  await idle.looks(19);
  assert.deepEqual(idle.st.signals, [], 'closed for 20 minutes awake, from the wake on');
  await idle.looks(6);
  assert.deepEqual(idle.st.signals, ['SIGTERM 500']);
});

test('w11174: an agent scope names the owner only while nothing else the program says names another install', async () => {
  for (const [said, ended] of [[{}, true], [{ root: '/home/u/ffw', scope: 'hub' }, true], [{ root: '/home/u/other' }, false], [{ scope: 'dev' }, false]] as const) {
    const m = machine(LINUX, [lone(LINUX, { env: { session: 'gone1', by: 'scope', ...said } })], { mode: 'end', root: '/home/u/ffw', scope: 'hub' });
    await m.looks(15);
    assert.deepEqual(m.st.signals, ended ? ['SIGTERM 500'] : [], JSON.stringify(said));
  }
});

test('w11174: a pid given to another program while the kills run one after another is not signalled', async () => {
  for (const hit of ['SIGTERM', 'SIGKILL']) {
    const m = machine(WIN, orphans(WIN), { mode: 'end' });
    const d = (m.reaper as unknown as { d: LeftoverDeps }).d;
    d.kill = (pid, sig) => {
      m.st.signals.push(`${sig} ${pid}`);
      if (sig !== hit) return;
      // The child ends, its parent with it, and the parent's pid goes to another program.
      m.st.procs = m.st.procs.filter((p) => p.pid !== 3745131 && p.pid !== 3745231).concat({ pid: 3745131, ppid: 4, cmd: 'notepad.exe', name: 'notepad.exe' });
    };
    await m.looks(12);
    assert.deepEqual(m.st.signals, hit === 'SIGTERM' ? ['SIGTERM 3745231'] : ['SIGTERM 3745231', 'SIGTERM 3745131', 'SIGKILL 3745231']);
  }
});

test('w11174: mode log takes "would end" back when the work is opened again, and says it anew when it closes', async () => {
  const m = machine(LINUX, [lone(LINUX)], { mode: 'log' });
  const said = () => m.st.logs.map((x) => (x.includes('would end') ? 'end' : /stopped, not closed/.test(x) ? 'open' : 'other')).filter((x) => x !== 'other');
  await m.looks(12);
  m.st.open.set('gone1', 'it has a check-in set');
  await m.looks(5);
  m.st.open.delete('gone1');
  await m.looks(12);
  assert.deepEqual(said(), ['end', 'open', 'end']);
});

test('w11174: with nothing that says a worker is closed, nothing is ended', async () => {
  const m = machine(LINUX, orphans(LINUX), { mode: 'end' });
  delete (m.reaper as unknown as { d: LeftoverDeps }).d.notClosed;
  await m.looks(60);
  assert.deepEqual(m.st.signals, []);
});

test('w11174: programs of no worker that come and go leave no line each', async () => {
  const m = machine(LINUX, [], { mode: 'log' });
  for (let i = 0; i < 30; i++) {
    m.st.procs = [...m.st.procs.filter((p) => p.pid < 1000), { pid: 1000 + i, ppid: 9212, cmd: `${NODE} step${i}.ts` }];
    await m.looks(1);
  }
  assert.deepEqual(
    m.st.logs.filter((x) => !x.includes('): summary: ')),
    [],
  );
});

test('w11174: the look itself decides the same in every mode', async () => {
  // A small seeded generator: the same tables each run.
  let seed = 11174;
  const rnd = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 12) % n;
  let ended = 0;
  let judged = 0;
  for (let i = 0; i < 300; i++) {
    const l = [LINUX, MAC, WIN][i % 3]!;
    const table: P[] = [];
    for (let k = 0; k < 9; k++) {
      const s = ['gone1', 'gone2', 'live1'][rnd(3)]!;
      const cmd = [`${l.node} --test t${k}.ts`, `node t${k}.ts`, `python3 t${k}.py`, `bash -c "until false; do sleep 5; done"`, `${l.node} ${at(l, 'daemon', 'app', 'machine', 'agentHost.ts')} h${k}`][rnd(5)]!;
      table.push({ pid: 600 + k, ppid: k && rnd(2) ? 600 + rnd(k) : l.init.pid, cmd, name: 'node.exe', ...(rnd(5) ? { env: env(s) } : {}), busy: rnd(4) ? 0 : 5_000 });
    }
    const play = async (mode: NodeOrphanMode | undefined) => {
      const m = machine(l, table.map((p) => ({ ...p })), { mode, live: ['live1'], resumable: ['gone2'] });
      const reports: unknown[] = [];
      for (let n = 0; n < 16; n++) {
        await m.looks(1);
        reports.push(m.reaper.report());
      }
      judged += m.st.logs.filter((x) => x.includes('would end')).length;
      return { signals: m.st.signals, events: m.st.events, reports, logs: m.st.logs.filter((x) => !x.includes('FF_NODE_ORPHANS')) };
    };
    const base = await play(undefined);
    ended += base.signals.length;
    assert.deepEqual(await play('log'), base, `table ${i}`);
  }
  assert.ok(ended > 100 && judged > 30, `the tables exercise both: ${ended} signals, ${judged} would end`);
});

test('w11174: real processes: a planted orphan and its child are ended, one with a CI marker and one of a live worker stay', { skip: process.platform === 'win32' }, async (t) => {
  fencedPs(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11174-real-')));
  const node = path.join(root, 'daemon', 'node-v24.0.0', 'bin', 'node');
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.symlinkSync(process.execPath, node);
  const plant = (session: string, e: NodeJS.ProcessEnv = {}) =>
    spawn(node, ['-e', "const c = require('child_process').spawn(process.argv0, ['-e', 'setTimeout(() => 0, 60000)'], { stdio: 'ignore' }); console.log(c.pid); setTimeout(() => 0, 60000)"], {
      argv0: node,
      env: { HOME: root, PATH: process.env.PATH, FF_SESSION_ID: session, FF_MACHINE_ID: 'biscuit', FF_WORKER_ROOT: root, FF_DAEMON_SCOPE: 'hub', ...e },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  const kids = [plant('gone1'), plant('gone1', { GITHUB_ACTIONS: 'true' }), plant('live1')];
  const all: number[] = [];
  try {
    for (const k of kids) all.push(k.pid!, Number(String(await new Promise((r) => k.stdout!.once('data', r)))));
    const m = machine({ ...LINUX, platform: process.platform as UnityPlatform, root }, [], { mode: 'end', live: ['live1'], scope: 'hub', root });
    const pf = process.platform as UnityPlatform;
    const list = async () => (await localReaders(pf).procs()).filter((p) => all.includes(p.pid) && !/<defunct>/.test(p.cmd));
    const ended: string[] = [];
    m.st.now = Date.now();
    Object.assign((m.reaper as unknown as { d: LeftoverDeps }).d, {
      procs: list,
      envOf: (pids: number[]) => readEnvs(pf, pids),
      inspect: (pids: number[]) => realInspect(pf)(pids),
      ciMarks: (pids: number[]) => readCiMarks(pf, pids, async () => new Map()),
      kill: (pid: number, sig: NodeJS.Signals) => {
        ended.push(`${sig} ${pid}`);
        process.kill(pid, sig);
      },
      sleep: () => new Promise((r) => setTimeout(r, 300)),
    } satisfies Partial<LeftoverDeps>);
    await m.looks(9);
    assert.deepEqual(ended, [`SIGTERM ${all[1]}`, `SIGTERM ${all[0]}`], m.st.logs.join('\n'));
  } finally {
    for (const pid of all) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ended already
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w11355: real Windows processes: FF_TEST_OWNER orphan with child and FF_SESSION_ID orphan are ended; CI, live and unreadable stay', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11355-win-')));
  const daemonNode = path.join(root, 'daemon', 'node-v24.0.0', 'node.exe');
  const agentNode = path.join(root, 'tools', 'node', 'node.exe');
  const placeNode = (dst: string) => {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    try {
      fs.linkSync(process.execPath, dst);
    } catch {
      fs.copyFileSync(process.execPath, dst);
    }
  };
  placeNode(daemonNode);
  placeNode(agentNode);

  // Clean environment (no inherited GITHUB_ACTIONS / RUNNER_TRACKING_ID from CI) with the Windows keys node.exe needs.
  const baseEnv: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    COMSPEC: process.env.COMSPEC ?? 'C:\\Windows\\System32\\cmd.exe',
    PATH: process.env.PATH ?? '',
    TEMP: root,
    TMP: root,
    USERPROFILE: root,
  };
  const ownerVal = testOwner({ FF_SESSION_ID: 'gone1', FF_MACHINE_ID: 'biscuit', FF_WORKER_ROOT: root, FF_DAEMON_SCOPE: 'hub' })!;
  const spawnNode = (exe: string, code: string, extraEnv: NodeJS.ProcessEnv) =>
    spawn(exe, ['-e', code], { env: { ...baseEnv, ...extraEnv }, stdio: ['ignore', 'pipe', 'ignore'] });
  const readyLine = (p: ReturnType<typeof spawn>) =>
    new Promise<string>((resolve, reject) => {
      let buf = '';
      const onData = (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          p.stdout!.off('data', onData);
          resolve(buf.slice(0, nl).trim());
        }
      };
      p.stdout!.on('data', onData);
      p.once('error', reject);
      p.once('exit', (code) => reject(new Error(`planted process exited early (${code})`)));
    });

  // 1. Closed-worker FF_TEST_OWNER orphan (under <root>\tools\node\node.exe) with a child process -> both ended.
  const ownerParent = spawnNode(
    agentNode,
    "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => 0, 180000)'], { stdio: 'ignore' }); console.log(c.pid); setTimeout(() => 0, 180000);",
    { FF_TEST_OWNER: ownerVal },
  );
  // 2. Closed-worker FF_SESSION_ID orphan (under <root>\daemon\node-v24.0.0\node.exe) -> ended.
  const sessionOrphan = spawnNode(daemonNode, 'console.log(process.pid); setTimeout(() => 0, 180000);', {
    FF_SESSION_ID: 'gone2',
    FF_MACHINE_ID: 'biscuit',
    FF_WORKER_ROOT: root,
    FF_DAEMON_SCOPE: 'hub',
  });
  // 3. CI-marked process (GITHUB_ACTIONS=true) -> kept.
  const ciMarked = spawnNode(daemonNode, 'console.log(process.pid); setTimeout(() => 0, 180000);', {
    FF_SESSION_ID: 'gone3',
    FF_MACHINE_ID: 'biscuit',
    FF_WORKER_ROOT: root,
    FF_DAEMON_SCOPE: 'hub',
    GITHUB_ACTIONS: 'true',
  });
  // 4. Live worker's process -> kept.
  const liveWorker = spawnNode(daemonNode, 'console.log(process.pid); setTimeout(() => 0, 180000);', {
    FF_SESSION_ID: 'live1',
    FF_MACHINE_ID: 'biscuit',
    FF_WORKER_ROOT: root,
    FF_DAEMON_SCOPE: 'hub',
  });
  // 5. Closed-worker process whose environment cannot be read -> kept.
  const unreadable = spawnNode(daemonNode, 'console.log(process.pid); setTimeout(() => 0, 180000);', {
    FF_SESSION_ID: 'gone4',
    FF_MACHINE_ID: 'biscuit',
    FF_WORKER_ROOT: root,
    FF_DAEMON_SCOPE: 'hub',
  });

  const owned = new Set<number>();
  const spawned = [ownerParent, sessionOrphan, ciMarked, liveWorker, unreadable];
  // Windows hands an ended process's pid to the next one that starts, here another test file's node: a pid is ours only
  // while its command line names this test's own folder, and a process we spawned is asked by its handle (w11545).
  const mark = path.basename(root).toLowerCase();
  const list = async () => (await localReaders('win32').procs()).filter((p) => owned.has(p.pid) && p.cmd.toLowerCase().includes(mark));
  const running = async (pid: number) => {
    const p = spawned.find((x) => x.pid === pid);
    return p ? p.exitCode === null && p.signalCode === null : (await list()).some((x) => x.pid === pid);
  };
  /** TerminateProcess returns before the process is gone, and node hears of the exit later still. */
  const ended = async (pid: number) => {
    for (let i = 0; i < 50 && (await running(pid)); i++) await new Promise((r) => setTimeout(r, 200));
    return !(await running(pid));
  };
  try {
    const ownerChildPid = Number(await readyLine(ownerParent));
    await Promise.all([readyLine(sessionOrphan), readyLine(ciMarked), readyLine(liveWorker), readyLine(unreadable)]);
    const ownerParentPid = ownerParent.pid!;
    const sessionOrphanPid = sessionOrphan.pid!;
    const ciMarkedPid = ciMarked.pid!;
    const liveWorkerPid = liveWorker.pid!;
    const unreadablePid = unreadable.pid!;
    for (const pid of [ownerParentPid, ownerChildPid, sessionOrphanPid, ciMarkedPid, liveWorkerPid, unreadablePid]) {
      assert.ok(Number.isInteger(pid) && pid > 0, `invalid pid: ${pid}`);
      owned.add(pid);
    }

    // Confirm real Windows PEB read sees FF_TEST_OWNER only when owner: true is requested (ordinary sweep ignores it).
    assert.equal((await readEnvs('win32', [ownerParentPid, ownerChildPid])).size, 0, 'ordinary readEnvs ignores FF_TEST_OWNER');
    const ownerRead = await readEnvs('win32', [ownerParentPid, ownerChildPid], { owner: true });
    assert.equal(ownerRead.get(ownerParentPid)?.session, 'gone1', 'strict readEnvs reads FF_TEST_OWNER on parent');
    assert.equal(ownerRead.get(ownerParentPid)?.by, 'test');
    assert.equal(ownerRead.get(ownerChildPid)?.session, 'gone1', 'strict readEnvs reads FF_TEST_OWNER on child');

    const m = machine({ ...WIN, root, node: `"${daemonNode}"` }, [], { mode: 'end', live: ['live1'], scope: 'hub', root });
    // `list` holds only processes this test spawned, so nothing else on the host can ever be seen or touched.
    const winKill = realDeps('win32').kill;
    const signalled: string[] = [];
    const strictRead = (pids: number[], unread: Set<number>) => {
      if (pids.includes(unreadablePid)) unread.add(unreadablePid);
      const readable = pids.filter((p) => p !== unreadablePid);
      return readable.length ? readEnvs('win32', readable, { unread, owner: true }) : Promise.resolve(new Map<number, ProcEnv>());
    };
    const ciRead = (pids: number[]) =>
      readCiMarks('win32', pids, (want, unread) => {
        if (want.includes(unreadablePid)) unread.add(unreadablePid);
        const readable = want.filter((p) => p !== unreadablePid);
        return readable.length ? readEnvs('win32', readable, { ci: true, unread }) : Promise.resolve(new Map<number, ProcEnv>());
      });
    m.st.now = Date.now();
    Object.assign((m.reaper as unknown as { d: LeftoverDeps }).d, {
      procs: list,
      freshProcs: list,
      envOf: (pids: number[]) => readEnvs('win32', pids),
      strictEnvOf: strictRead,
      inspect: (pids: number[]) => realInspect('win32')(pids),
      ciMarks: ciRead,
      kill: async (pid: number, sig: 'SIGTERM' | 'SIGKILL') => {
        // Hard guard: this test must NEVER signal any process it did not spawn.
        assert.ok(owned.has(pid), `refusing to signal non-test pid ${pid}`);
        signalled.push(`${sig} ${pid}`);
        return (await running(pid)) ? winKill(pid, sig) : undefined;
      },
      sleep: () => new Promise((r) => setTimeout(r, 300)),
    } satisfies Partial<LeftoverDeps>);

    // Advance by 3 min per look (< LOOK_GAP_MS = 5 min) so 4 looks pass LOOKS (2), CLOSED_GRACE_MS (2 min), and BUSY_HOLD_MS (5 min).
    for (let i = 0; i < 4; i++) {
      m.st.now += 3 * MIN;
      await m.reaper.look();
    }

    const logs = m.st.logs.join('\n');
    // Ended: FF_TEST_OWNER child before parent, plus FF_SESSION_ID daemon-node orphan.
    assert.equal(await ended(ownerChildPid), true, `FF_TEST_OWNER child ${ownerChildPid} should be ended\n${logs}`);
    assert.equal(await ended(ownerParentPid), true, `FF_TEST_OWNER parent ${ownerParentPid} should be ended\n${logs}`);
    assert.equal(await ended(sessionOrphanPid), true, `FF_SESSION_ID orphan ${sessionOrphanPid} should be ended\n${logs}`);
    const childIdx = signalled.findIndex((s) => s.endsWith(` ${ownerChildPid}`));
    const parentIdx = signalled.findIndex((s) => s.endsWith(` ${ownerParentPid}`));
    assert.ok(childIdx >= 0 && parentIdx >= 0 && childIdx < parentIdx, `expected child before parent: ${signalled.join(', ')}\n${logs}`);

    // Kept: CI-marked, live worker, and unreadable environment.
    assert.equal(await running(ciMarkedPid), true, `CI-marked ${ciMarkedPid} should stay alive\n${logs}`);
    assert.equal(await running(liveWorkerPid), true, `live worker ${liveWorkerPid} should stay alive\n${logs}`);
    assert.equal(await running(unreadablePid), true, `unreadable ${unreadablePid} should stay alive\n${logs}`);
    for (const kept of [ciMarkedPid, liveWorkerPid, unreadablePid]) {
      assert.ok(!signalled.some((s) => s.endsWith(` ${kept}`)), `kept pid ${kept} must never be signalled: ${signalled.join(', ')}\n${logs}`);
    }
    assert.ok(m.st.logs.some((x) => x.includes(`kept pid ${ciMarkedPid} `) && x.includes("CI runner's or job's")), `expected CI kept log\n${logs}`);
    assert.ok(m.st.logs.some((x) => x.includes(`kept pid ${unreadablePid} `) && x.includes('cannot be read')), `expected unreadable kept log\n${logs}`);
  } finally {
    // By handle: never a pid that is another process's by now. The one child we hold no handle of is looked up again first.
    for (const p of spawned) p.kill('SIGKILL');
    for (const p of await list().catch(() => [])) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        // ended already
      }
    }
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
});

// ---------------------------------------------------------------- ff-leftovers folders and check

test('w11174: a folder a program runs in is kept, with the pid and the program', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11174-'));
  try {
    const ctx = (o: Partial<SlotContext>): SlotContext => ({ host: 'h', alive: () => true, ...o });
    const p = (pid: number, cmd: string) => ({ procs: [cmd], procList: [{ pid, ppid: 1, cmd }] });
    const none = async () => [];
    assert.match((await runningIn(dir, ctx({ ...p(3745131, `node --test ${path.join(dir, 'hang.test.ts')}`), places: none })))!, /a program runs in it now \(pid 3745131, its command line names it: node --test/);
    assert.match((await runningIn(dir, ctx({ ...p(7, 'node x'), places: async () => [{ pid: 7, cwd: path.join(dir, 'sub') }] })))!, /pid 7, working folder .*: node x/);
    assert.match((await runningIn(dir, ctx({ ...p(8, 'tool'), places: async () => [{ pid: 8, exe: path.join(dir, 'tool') }] })))!, /pid 8, its program is/);
    assert.equal(await runningIn(dir, ctx({ ...p(9, `node ${dir}-other/x`), places: async () => [{ pid: 9, cwd: `${dir}-other` }] })), undefined);
    assert.match((await runningIn(dir, ctx({})))!, /could not be read/);
    assert.match((await runningIn(dir, ctx({ ...p(9, 'x'), places: async () => undefined })))!, /could not be read/);
    assert.equal(await runningIn(dir, undefined), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w11174: a program whose command names nothing is still found by its working folder, the asker\'s own chain never', async () => {
  const read = async () => [{ pid: 20, cwd: '/x/agent6' }, { pid: 30, cwd: '/x/agent6/sub' }];
  const ctx = (places: typeof read) => slotContext({ procs: async () => [{ pid: 12, ppid: 20, cmd: 'node leftovers.ts' }], places, self: 12, callers: [20] });
  assert.match((await runningIn('/x/agent6', await ctx(read)))!, /pid 30, working folder/);
  assert.equal(await runningIn('/x/agent6', await ctx(async () => [{ pid: 20, cwd: '/x/agent6' }])), undefined);
});

test('w11174: a check\'s own pipeline is not a program in the folder', () => {
  const sh = 'bash -c ff-leftovers check /x/agent6 | head';
  const procs = [{ pid: 10, ppid: 1, cmd: sh }, { pid: 14, ppid: 11, cmd: sh }, { pid: 11, ppid: 10, cmd: sh }, { pid: 12, ppid: 10, cmd: 'node leftovers.ts check /x/agent6' }, { pid: 13, ppid: 10, cmd: 'node /x/agent6/a.ts' }];
  assert.deepEqual(slotProcList(procs, 12).map((p) => p.pid), [13]);
});

test('w11174: a finished worker\'s bulk is kept whole while a program runs anywhere in its folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffa-gone1'));
  try {
    for (const d of ['a', 'b']) {
      fs.mkdirSync(path.join(dir, d, 'node_modules', 'x'), { recursive: true });
      fs.writeFileSync(path.join(dir, d, 'package.json'), '{}');
    }
    const rows = (cmd: string) => finishedRows(dir, { low: false } as CleanupFacts, { now: Date.now() + 48 * 60 * MIN, slots: { host: 'h', alive: () => true, procs: [cmd], procList: [{ pid: 7, ppid: 1, cmd }] } });
    assert.deepEqual((await rows('node elsewhere')).map((r) => r.verdict), ['delete', 'delete']);
    const kept = await rows(`node ${path.join(dir, 'a', 'x.ts')}`);
    assert.deepEqual(kept.map((r) => [r.path, r.verdict]), [[dir, 'keep']]);
    assert.match(kept[0]!.why, /a program runs in it now \(pid 7/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w11174: the filter a check\'s output goes to is skipped; another program beside it is not', () => {
  const procs = [{ pid: 10, ppid: 1, cmd: 'bash' }, { pid: 11, ppid: 10, cmd: 'node leftovers.ts check /x/a' }, { pid: 12, ppid: 10, cmd: 'grep /x/a' }, { pid: 13, ppid: 10, cmd: 'tee /x/a/out' }, { pid: 14, ppid: 10, cmd: 'node --test /x/a/t.ts' }, { pid: 15, ppid: 14, cmd: 'tail -f /x/a/log' }];
  assert.deepEqual(slotProcList(procs, 11).map((p) => p.pid), [13, 14, 15]);
});

test('w11174: a test run says whose it is, on every OS, and the sweep itself does not read it', async (t) => {
  const worker = { FF_SESSION_ID: 'gone1', FF_MACHINE_ID: 'biscuit', FF_WORKER_ROOT: '/Users/a b/ffw', FF_DAEMON_SCOPE: 'hub', FF_TIMED_RUN: 'tr_1', FF_SANDBOX_ID: 'agent6' };
  const owner = testOwner(worker)!;
  assert.doesNotMatch(owner, /\s/);
  assert.equal(testOwner({ FF_TEST_OWNER: owner }), owner, 'a run inside a run keeps it');
  assert.equal(testOwner({}), undefined);
  const want = { session: 'gone1', machine: 'biscuit', root: '/Users/a b/ffw', scope: 'hub', run: 'tr_1', sandbox: 'agent6' };
  assert.deepEqual(withOwner(envFrom([`FF_TEST_OWNER=${owner}`])), { ...want, by: 'test' });
  assert.deepEqual(withOwner(macEnvLine(` 12 node --test HOME=/x FF_TEST_OWNER=${owner} PATH=/y`)!.env), { ...want, by: 'test' });
  assert.match(winEnvScript([1234]), /owner = \$m\['FF_TEST_OWNER'\]/);
  assert.equal(envFrom([`FF_TEST_OWNER=${owner}`]).session, undefined, 'without withOwner it names no session');
  assert.equal(withOwner({ session: 'own', owner }).session, 'own');
  assert.equal(withOwner({ person: 'p', owner }).session, undefined);
  assert.equal(withOwner({ owner: '%zz' }).session, undefined);
  assert.equal(personEnv({ FF_TEST_OWNER: owner, PATH: '/x' }, 'p', 'linux').FF_TEST_OWNER, undefined);
  if (process.platform === 'win32') return;
  fencedPs(t);
  const kid = spawn(process.execPath, ['-e', "console.log(1); setTimeout(() => 0, 60000)"], { env: { HOME: '/x', PATH: process.env.PATH, FF_TEST_OWNER: owner }, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((r) => kid.stdout.once('data', r));
    const pf = process.platform as UnityPlatform;
    assert.equal((await readEnvs(pf, [kid.pid!])).size, 0);
    assert.equal((await readEnvs(pf, [kid.pid!], { owner: true })).get(kid.pid!)?.session, 'gone1');
  } finally {
    kid.kill('SIGKILL');
  }
});

test('w11174: on Linux the agent scope names the worker of a process that names none; one this daemon does not know is kept', async () => {
  const cg = (unit: string) => `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n`;
  assert.equal(scopeSession(cg('ffw-agent-8d8cbd98-mxxz8eg4c.scope')), '8d8cbd98');
  assert.equal(scopeSession(cg('ffw-agent-8d8cbd98-mxxz8eg4c.scope/sub')), '8d8cbd98');
  for (const u of ['ffw-unity-8d8cbd98-mx1.scope', 'ffw-agent-h-1.scope', 'ff-factory-daemon.service', 'x-ffw-agent-8d8cbd98-mx1.scope', 'ffw-agent-8d8cbd98-mx1.scopes']) assert.equal(scopeSession(cg(u)), undefined, u);
  assert.equal(scopeSession(cg(scopeUnit('agent', '8d8cbd98'))), '8d8cbd98');
  assert.deepEqual(withOwner({}, () => cg('ffw-agent-8d8cbd98-mx1.scope')), { session: '8d8cbd98', by: 'scope' });
  assert.equal(withOwner({ person: 'p' }, () => cg('ffw-agent-8d8cbd98-mx1.scope')).session, undefined);
  assert.deepEqual(withOwner({ session: 'own' }, () => cg('ffw-agent-8d8cbd98-mx1.scope')), { session: 'own', inScope: '8d8cbd98' });
  assert.deepEqual(withOwner({ session: '8d8cbd98' }, () => cg('ffw-agent-8d8cbd98-mx1.scope')), { session: '8d8cbd98' });

  const byScope: ProcEnv = { session: 'gone1', by: 'scope' };
  const o = { mode: 'end' as const, scope: 'hub', root: '/home/u/ffw' };
  const both = (): P[] => orphans(LINUX, 'gone1').map((p) => ({ ...p, env: byScope }));
  const known = machine(LINUX, both(), o);
  await known.looks(9);
  assert.deepEqual(known.st.signals, ['SIGTERM 3745231', 'SIGTERM 3745131']);
  const logged = machine(LINUX, both(), { ...o, mode: 'log' });
  await logged.looks(9);
  assert.deepEqual(logged.st.signals, []);
  assert.ok(logged.st.logs.some((x) => x.includes('would end pid 3745131 ') && x.includes('left by worker gone1, named by its agent scope')), logged.st.logs.join('\n'));
  const unknown = machine(LINUX, both(), o);
  (unknown.reaper as unknown as { d: LeftoverDeps }).d.sessionKnown = () => false;
  await unknown.looks(30);
  assert.deepEqual(unknown.st.signals, []);
  const live = machine(LINUX, both(), { ...o, live: ['gone1'] });
  await live.looks(30);
  assert.deepEqual(live.st.signals, []);
});

test('w11355: an idle helper beside a busy sibling or of the same busy closed worker is kept while it works, and ended once idle', async () => {
  // Case 1: idle supervisor (500) with a busy child (501) and an idle helper sibling (502).
  const tree = machine(
    LINUX,
    [
      lone(LINUX, { pid: 500 }),
      { pid: 501, ppid: 500, cmd: `${NODE} worker.ts`, env: env('gone1'), busy: 5_000 },
      { pid: 502, ppid: 500, cmd: `${NODE} helper.ts`, env: env('gone1') },
    ],
    { mode: 'end', grace: 20 * MIN },
  );
  await tree.looks(50);
  assert.deepEqual(tree.st.signals, [], 'busy sibling keeps idle helper');
  assert.ok(tree.st.logs.some((x) => /kept pid 502 .*pid 501 \(in its tree\) is still at work/.test(x)), tree.st.logs.join('\n'));
  // Once the sibling stops working, the whole tree ends after BUSY_HOLD_MS.
  for (const p of tree.st.procs) if (p.pid === 501) p.busy = 0;
  await tree.looks(10);
  assert.deepEqual(tree.st.signals.sort(), ['SIGTERM 500', 'SIGTERM 501', 'SIGTERM 502']);

  // Case 2: detached busy program (600) and detached idle helper (601) of the same closed worker.
  const detached = machine(
    LINUX,
    [
      lone(LINUX, { pid: 600, cmd: `${NODE} main.ts`, busy: 5_000 }),
      lone(LINUX, { pid: 601, cmd: `${NODE} helper.ts` }),
    ],
    { mode: 'end', grace: 20 * MIN },
  );
  await detached.looks(50);
  assert.deepEqual(detached.st.signals, [], 'busy program of the same closed worker keeps detached idle helper');
  assert.ok(detached.st.logs.some((x) => /kept pid 601 .*pid 600 \(of the same worker gone1\) is still at work/.test(x)), detached.st.logs.join('\n'));
  // Once the busy program finishes and goes idle, both end.
  for (const p of detached.st.procs) if (p.pid === 600) p.busy = 0;
  await detached.looks(10);
  assert.deepEqual(detached.st.signals.sort(), ['SIGTERM 600', 'SIGTERM 601']);
});

test('w11355: hostWatchTestKind and testAgentHostOwner match only exact narrow pre-#2645 shapes', () => {
  const macKeys = ['/Users/u/ffw/repo', '/Users/u/ffw/daemon'];
  const winKeys = ['d:/work/ffw/repo', 'd:/work/ffw/daemon'];
  const parentScript =
    "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync('child.pid',String(c.pid));setInterval(()=>{},1000)";
  const childScript = 'setInterval(()=>{},1000)';

  assert.equal(hostWatchTestKind(`${MAC.node} -e ${parentScript}`, macKeys, 'darwin'), 'parent');
  assert.equal(hostWatchTestKind(`${MAC.node} -e ${childScript}`, macKeys, 'darwin'), 'child');
  assert.equal(hostWatchTestKind(`${WIN.node} -e "${parentScript}"`, winKeys, 'win32'), 'parent');
  assert.equal(hostWatchTestKind(`${WIN.node} -e "${childScript}"`, winKeys, 'win32'), 'child');
  // Rejects other scripts, extra flags, and non-daemon node.
  assert.equal(hostWatchTestKind(`${MAC.node} -e setInterval(()=>{},2000)`, macKeys, 'darwin'), undefined);
  assert.equal(hostWatchTestKind(`${MAC.node} --inspect -e ${childScript}`, macKeys, 'darwin'), undefined);
  assert.equal(hostWatchTestKind(`/usr/local/bin/node -e ${childScript}`, macKeys, 'darwin'), undefined);

  // testAgentHostOwner
  assert.deepEqual(
    testAgentHostOwner(
      `${MAC.node} --disable-warning=ExperimentalWarning /Users/u/ffw/sandboxes/agent-work/agent6/ff-factory/machine/agentHost.ts /Users/u/ffw/tmp/ffa-287b525f/ffsb-hosts-Sa7yfQ/app/hosts/73377115`,
      MAC.root,
      'darwin',
    ),
    { owner: '287b525f', hostSession: '73377115' },
  );
  assert.deepEqual(
    testAgentHostOwner(
      `${WIN.node} D:\\work\\ffw\\sandboxes\\agent1\\ff-factory\\machine\\agentHost.ts D:\\work\\ffw\\tmp\\ffa-287b525f\\ffsb-hosts-x\\app\\hosts\\73377115`,
      WIN.root,
      'win32',
    ),
    { owner: '287b525f', hostSession: '73377115' },
  );
  // Rejects real daemon hosts folder, path traversal, wrong root, missing hosts/<id>.
  assert.equal(testAgentHostOwner(`${MAC.node} /Users/u/ffw/daemon/app/machine/agentHost.ts /Users/u/ffw/daemon/hosts/73377115`, MAC.root, 'darwin'), undefined);
  assert.equal(testAgentHostOwner(`${MAC.node} /Users/u/ffw/sandboxes/agent6/machine/agentHost.ts /Users/u/ffw/tmp/ffa-287b525f/../../daemon/hosts/73377115`, MAC.root, 'darwin'), undefined);
  assert.equal(testAgentHostOwner(`${MAC.node} /Users/u/ffw/sandboxes/agent6/machine/agentHost.ts /other/tmp/ffa-287b525f/app/hosts/73377115`, MAC.root, 'darwin'), undefined);
  assert.equal(testAgentHostOwner(`${MAC.node} /Users/u/ffw/sandboxes/agent6/machine/agentHost.ts /Users/u/ffw/tmp/ffa-287b525f/app/not-hosts`, MAC.root, 'darwin'), undefined);
});

test('w11355: pre-#2645 hostWatch.test.ts leftovers end only when parent is gone, exact cmd, and old enough', async () => {
  const parentCmd = `${MAC.node} -e const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync('child.pid',String(c.pid));setInterval(()=>{},1000)`;
  const childCmd = `${MAC.node} -e setInterval(()=>{},1000)`;
  const oldBorn = 1; // > 4 hours before st.now (1000 * 60 MIN)

  // Log mode logs would end for orphaned parent (700), its child (701), and orphaned child (702).
  const logged = machine(
    MAC,
    [
      { pid: 700, ppid: 1, cmd: parentCmd, born: oldBorn },
      { pid: 701, ppid: 700, cmd: childCmd, born: oldBorn },
      { pid: 702, ppid: 1, cmd: childCmd, born: oldBorn },
    ],
    { mode: 'log', root: MAC.root },
  );
  await logged.looks(9);
  assert.deepEqual(logged.st.signals, []);
  for (const pid of [700, 701, 702]) {
    assert.ok(logged.st.logs.some((x) => x.includes(`would end pid ${pid} `) && x.includes('hostWatch.test.ts')), `missing would end for ${pid}:\n${logged.st.logs.join('\n')}`);
  }

  // End mode ends child before parent and orphaned child.
  const ended = machine(
    MAC,
    [
      { pid: 700, ppid: 1, cmd: parentCmd, born: oldBorn },
      { pid: 701, ppid: 700, cmd: childCmd, born: oldBorn },
      { pid: 702, ppid: 1, cmd: childCmd, born: oldBorn },
    ],
    { mode: 'end', root: MAC.root },
  );
  await ended.looks(9);
  assert.deepEqual([...ended.st.signals].sort(), ['SIGTERM 700', 'SIGTERM 701', 'SIGTERM 702']);
  assert.ok(ended.st.signals.indexOf('SIGTERM 701') < ended.st.signals.indexOf('SIGTERM 700'), 'child ended before parent');

  // Young (< 4h) is kept.
  const young = machine(
    MAC,
    [{ pid: 710, ppid: 1, cmd: parentCmd, born: 1_000 * 60 * MIN - 30 * MIN }],
    { mode: 'end', root: MAC.root },
  );
  await young.looks(10);
  assert.deepEqual(young.st.signals, [], 'young hostWatch process kept');

  // Live parent keeps both parent and child.
  const withParent = machine(
    MAC,
    [
      { pid: 720, ppid: 1, cmd: '/bin/zsh -c test', born: oldBorn },
      { pid: 721, ppid: 720, cmd: parentCmd, born: oldBorn },
      { pid: 722, ppid: 721, cmd: childCmd, born: oldBorn },
    ],
    { mode: 'end', root: MAC.root },
  );
  await withParent.looks(10);
  assert.deepEqual(withParent.st.signals, [], 'live parent keeps hostWatch tree');

  // Unexpected child keeps whole tree; CI mark or person mark keeps it.
  const badChild = machine(
    MAC,
    [
      { pid: 730, ppid: 1, cmd: parentCmd, born: oldBorn },
      { pid: 731, ppid: 730, cmd: `${MAC.node} -e console.log(1)`, born: oldBorn },
    ],
    { mode: 'end', root: MAC.root },
  );
  await badChild.looks(10);
  assert.deepEqual(badChild.st.signals, [], 'unexpected child keeps hostWatch parent');

  const ciOrPerson = machine(
    MAC,
    [
      { pid: 740, ppid: 1, cmd: childCmd, born: oldBorn, ci: true },
      { pid: 741, ppid: 1, cmd: childCmd, born: oldBorn, env: { person: 'ben' } },
      { pid: 742, ppid: 1, cmd: childCmd, born: oldBorn, unread: true },
    ],
    { mode: 'end', root: MAC.root },
  );
  await ciOrPerson.looks(10);
  assert.deepEqual(ciOrPerson.st.signals, [], 'ci/person/unread kept');
});

test('w11355: test agentHost.ts in a closed worker temp folder ends only when parent is gone and no live session uses it', async () => {
  const testHostCmd = `${MAC.node} --disable-warning=ExperimentalWarning /Users/u/ffw/sandboxes/agent-work/agent6/ff-factory/machine/agentHost.ts /Users/u/ffw/tmp/ffa-287b525f/ffsb-hosts-Sa7yfQ/app/hosts/73377115`;
  const realHostCmd = `${MAC.node} --disable-warning=ExperimentalWarning /Users/u/ffw/daemon/app/machine/agentHost.ts /Users/u/ffw/daemon/hosts/73377115`;

  // Closed owner (287b525f), unused fake hostSession (73377115), parent gone: logged in log mode, ended in end mode.
  const logged = machine(MAC, [{ pid: 37405, ppid: 1, cmd: testHostCmd }], { mode: 'log', root: MAC.root });
  await logged.looks(9);
  assert.deepEqual(logged.st.signals, []);
  assert.ok(logged.st.logs.some((x) => x.includes('would end pid 37405 ') && x.includes("test agentHost.ts in worker 287b525f's temp folder")), logged.st.logs.join('\n'));

  const ended = machine(MAC, [{ pid: 37405, ppid: 1, cmd: testHostCmd }, { pid: 37406, ppid: 1, cmd: realHostCmd }], { mode: 'end', root: MAC.root });
  await ended.looks(9);
  assert.deepEqual(ended.st.signals, ['SIGTERM 37405'], 'ends test agentHost.ts and spares real daemon agentHost.ts');

  // Kept when owner is live, or owner is waiting (resumable), or hostSession is live, or parent is still alive.
  const ownerLive = machine(MAC, [{ pid: 37405, ppid: 1, cmd: testHostCmd }], { mode: 'end', root: MAC.root, live: ['287b525f'] });
  await ownerLive.looks(10);
  assert.deepEqual(ownerLive.st.signals, [], 'live owner keeps test agentHost.ts');

  const ownerWaiting = machine(MAC, [{ pid: 37405, ppid: 1, cmd: testHostCmd }], { mode: 'end', root: MAC.root, resumable: ['287b525f'] });
  await ownerWaiting.looks(10);
  assert.deepEqual(ownerWaiting.st.signals, [], 'waiting owner keeps test agentHost.ts');

  const hostLive = machine(MAC, [{ pid: 37405, ppid: 1, cmd: testHostCmd }], { mode: 'end', root: MAC.root, live: ['73377115'] });
  await hostLive.looks(10);
  assert.deepEqual(hostLive.st.signals, [], 'live hostSession keeps test agentHost.ts');

  const hasParent = machine(
    MAC,
    [
      { pid: 37400, ppid: 1, cmd: '/bin/zsh -c test' },
      { pid: 37405, ppid: 37400, cmd: testHostCmd },
    ],
    { mode: 'end', root: MAC.root },
  );
  await hasParent.looks(10);
  assert.deepEqual(hasParent.st.signals, [], 'live parent keeps test agentHost.ts');
});

test('w11355: Windows <root>/tools/node/node.exe is judged by nodePass without sparing normal FF_SESSION_ID processes', async () => {
  assert.equal(isAgentNodeCmd('"v:/ffw/tools/node/node.exe" --import ./scripts/testenv.ts', 'v:/ffw'), true);
  assert.equal(isAgentNodeCmd('v:/ffw/tools/node/node.exe -e "setTimeout(()=>{},1000)"', 'v:/ffw'), true);
  assert.equal(isAgentNodeCmd('v:/ffw/tools/node/npm.cmd test', 'v:/ffw'), true);
  assert.equal(isAgentNodeCmd('powershell -c "ls v:/ffw/tools/node/node.exe"', 'v:/ffw'), false, 'argument only, not the executable');
  assert.equal(isAgentNodeCmd('c:/other/tools/node/node.exe -v', 'v:/ffw'), false, 'wrong root');
  assert.equal(isAgentNodeCmd('v:/ffw/tools/node/node.exe', undefined), false);

  const childScript = 'setInterval(()=>{},1000)';
  assert.equal(hostWatchTestKind(`"V:\\ffw\\tools\\node\\node.exe" -e "${childScript}"`, ['d:/work/ffw/daemon'], 'win32', 'v:/ffw'), 'child');
  assert.equal(hostWatchTestKind(`/v/ffw/tools/node/node -e "${childScript}"`, ['/d/work/ffw/daemon'], 'darwin', '/v/ffw'), undefined, 'tools/node is Windows-only');

  // Mirrors lothdesktop: daemon at D:\work\ffw\daemon, worker root & tools/node at V:\ffw.
  const winRoot = 'V:\\ffw';
  const agentNode = '"V:\\ffw\\tools\\node\\node.exe"';
  const testOwnerEnv = withOwner({
    owner: testOwner({ FF_SESSION_ID: '932bcd50', FF_MACHINE_ID: 'biscuit', FF_WORKER_ROOT: winRoot, FF_DAEMON_SCOPE: 'hub' }),
  });
  const testProc: P = {
    pid: 549356,
    ppid: 777_777,
    cmd: `${agentNode} --import ./scripts/testEnv.ts -e "setTimeout(()=>{},5400000)"`,
    name: 'node.exe',
    testEnv: testOwnerEnv,
  };
  const normalProc: P = {
    pid: 549357,
    ppid: 777_777,
    cmd: `${agentNode} -e "setInterval(()=>{},1000)"`,
    name: 'node.exe',
    env: { session: '8d8cbd98', machine: 'biscuit', root: winRoot, scope: 'hub' },
  };
  const protProc: P = {
    pid: 549358,
    ppid: 777_777,
    cmd: `${agentNode} D:\\work\\ffw\\daemon\\app\\machine\\daemon.ts`,
    name: 'node.exe',
    testEnv: testOwnerEnv,
  };
  const personProc: P = {
    pid: 549359,
    ppid: 777_777,
    cmd: `${agentNode} app.js`,
    name: 'node.exe',
    env: { person: '8d8cbd98' },
  };

  // In log mode: ordinary sweep still ends normalProc (FF_SESSION_ID); nodePass logs would end for testProc (FF_TEST_OWNER); protProc and personProc are spared.
  const logged = machine(WIN, [testProc, normalProc, protProc, personProc], { mode: 'log', root: winRoot, scope: 'hub' });
  await logged.looks(9);
  assert.deepEqual(logged.st.signals, ['SIGTERM 549357'], 'ordinary sweep still ends FF_SESSION_ID process in log mode');
  assert.ok(logged.st.logs.some((x) => x.includes('would end pid 549356 ') && x.includes('named by its test run')), logged.st.logs.join('\n'));
  assert.ok(!logged.st.logs.some((x) => x.includes('would end pid 549358 ')), 'protected-path process spared');
  assert.ok(!logged.st.logs.some((x) => x.includes('would end pid 549359 ')), 'person process spared');

  // In end mode: nodePass ends testProc too, while protProc and personProc stay spared.
  const ended = machine(WIN, [testProc, protProc, personProc], { mode: 'end', root: winRoot, scope: 'hub' });
  await ended.looks(9);
  assert.deepEqual(ended.st.signals, ['SIGTERM 549356'], 'nodePass ends Windows tools/node testEnv process in end mode');
});

test('w11355: nodePass logs a one-line summary on the first pass and once an hour thereafter, even with 0 candidates', async () => {
  const empty = machine(WIN, [], { mode: 'log' });
  await empty.looks(5);
  const summaryLines = () => empty.st.logs.filter((x) => x.includes('FF_NODE_ORPHANS=log): summary:'));
  assert.equal(summaryLines().length, 1, 'logged once on first pass, not every minute');
  assert.match(summaryLines()[0]!, /summary: 0 candidate\(s\), 0 stopped-worker, 0 due/);
  await empty.looks(60);
  assert.equal(summaryLines().length, 2, 'logged again after an hour');
});

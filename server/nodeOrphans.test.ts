// w11174: a finished worker's programs that run the daemon's own node are found by session and ancestry (machine/nodeOrphans.ts).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LeftoverReaper, slotProcList, type LeftoverDeps, type ProcEnv } from '../machine/leftovers.ts';
import { above, macCiMarks, nodeOrphanMode, readCiMarks, withoutDaemonNode, type NodeOrphanMode } from '../machine/nodeOrphans.ts';
import type { Proc, UnityPlatform } from '../machine/unity.ts';
import { runningIn, type SlotContext } from './cleanupFolders.ts';

const MIN = 60_000;
interface P extends Proc {
  env?: ProcEnv;
  ci?: boolean;
  /** Its environment cannot be read. */
  unread?: boolean;
  born?: number;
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

function machine(l: Layout, extra: P[], o: { mode?: NodeOrphanMode; live?: string[]; resumable?: string[]; own?: string; ready?: boolean; pause?: string; ciFails?: boolean } = {}) {
  const st = { procs: [l.init, daemon(l), ...extra], now: 1_000 * 60 * MIN, live: new Set(o.live ?? []), signals: [] as string[], logs: [] as string[], events: [] as string[] };
  const deps: LeftoverDeps = {
    platform: l.platform,
    machineId: 'biscuit',
    procs: async () => st.procs.map(({ pid, ppid, cmd, name }) => ({ pid, ppid, cmd, ...(name ? { name } : {}) })),
    envOf: async (pids) => new Map(st.procs.filter((p) => pids.includes(p.pid) && p.env && !p.unread).map((p) => [p.pid, p.env!])),
    inspect: async (pids) => st.procs.filter((p) => pids.includes(p.pid)).map((p) => ({ pid: p.pid, startedAt: p.born ?? 1, cpuMs: 0 })),
    sessionLive: (id) => st.live.has(id),
    sessionKnown: () => true,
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
    await m.looks(5);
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
    assert.match(said[0]!, /FF_NODE_ORPHANS=log\): would end pid 3745131 .*left by worker 8d8cbd98 \(sandbox agent6\).*hang\.test\.ts/);
    const r = m.reaper.report();
    assert.deepEqual([r.players, r.others, r.persons, r.busyJobs], [[], 0, [], []], 'a log-only look reports nothing new');
    for (const mode of ['off', undefined] as const) {
      const off = machine(l, orphans(l), { mode });
      await off.looks(20);
      assert.deepEqual([off.st.signals, off.st.logs], [[], []]);
    }
  });

  test(`w11174 ${l.platform}: a live worker's node test run, the daemon, an agent host and a CI runner's node are all spared`, async () => {
    const top = l.init.pid;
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
    assert.match(m.st.logs.join('\n'), /kept pid 230 .*pid 231, itself or above or below it, is a CI runner's/);
  });

  test(`w11174 ${l.platform}: what cannot be read or attributed is kept, and said once`, async () => {
    const top = l.init.pid;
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
  // A request still waits for the worker: ten minutes, not two.
  const m = machine(LINUX, orphans(LINUX), { mode: 'end', resumable: ['8d8cbd98'] });
  await m.looks(9);
  assert.deepEqual(m.st.signals, []);
  await m.looks(3);
  assert.equal(m.st.signals.length, 2);
});

test('w11174: only "off" and "end" leave log', () => {
  assert.deepEqual([undefined, '', 'END ', 'off', 'on', 'enforce'].map((v) => nodeOrphanMode(v)), ['log', 'log', 'end', 'off', 'log', 'log']);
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

test('w11174: a Mac\'s ps lines as CI marks; no line or no environment is unread', () => {
  const r = macCiMarks('  10 node a HOME=/Users/u GITHUB_ACTIONS=true\n  11 node b PATH=/bin\n  12 node c\n', [10, 11, 12, 13]);
  assert.deepEqual([[...r.ci], [...r.unread]], [[10], [12, 13]]);
});

test('w11174: a real process\'s CI marker is read, and a gone one is unread', { skip: process.platform !== 'linux' }, async () => {
  const start = (e: NodeJS.ProcessEnv) => spawn(process.execPath, ['-e', 'console.log(1); setTimeout(() => 0, 20000)'], { env: { PATH: process.env.PATH, ...e }, stdio: ['ignore', 'pipe', 'ignore'] });
  const kids = [start({ RUNNER_TRACKING_ID: 'github_1' }), start({})];
  try {
    await Promise.all(kids.map((k) => new Promise((r) => k.stdout!.once('data', r))));
    const [ci, plain] = kids.map((k) => k.pid!);
    const r = await readCiMarks('linux', [ci!, plain!, 2 ** 22 + 5], async () => new Map());
    assert.deepEqual([[...r.ci], [...r.unread]], [[ci], [2 ** 22 + 5]]);
  } finally {
    for (const k of kids) k.kill();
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

test('w11174: a check\'s own pipeline is not a program in the folder', () => {
  const sh = 'bash -c ff-leftovers check /x/agent6 | head';
  const procs = [{ pid: 10, ppid: 1, cmd: sh }, { pid: 14, ppid: 11, cmd: sh }, { pid: 11, ppid: 10, cmd: sh }, { pid: 12, ppid: 10, cmd: 'node leftovers.ts check /x/agent6' }, { pid: 13, ppid: 10, cmd: 'node /x/agent6/a.ts' }];
  assert.deepEqual(slotProcList(procs, 12).map((p) => p.pid), [13]);
});

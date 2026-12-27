// w8348: the daemon's remaining state files in <worker root>/tmp (runnerUnits' runner-units.json, the CI load gate's
// ci-load-gate.json, ciFirstWin's ci-first-lowered.json), which a worker can write, moved to <root>/tmp-daemon (no worker
// writes it) with the w7241 pattern (machine/daemonState.ts): the old file is read once, removed, a marker closes the old
// place, and what came from there acts only on what the daemon can check is its own. Each test plants a forged entry in the
// old file, as a worker could, and checks that it acts on nothing; and that a file put back at the old place after the move is
// never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { daemonStateFile, daemonStateMarker, oldDaemonStateFile, readDaemonState } from './daemonState.ts';
import { RUNNER_UNITS_STATE, RunnerUnits, readUnitHeals, runnerUnitsStateFile, type RunnerUnitsDeps } from './runnerUnits.ts';
import { LOAD_GATE_STATE, LOTHDESKTOP_GATE, LoadGate, loadGateFile, readLoadGateFile, type LoadGateDeps } from './loadRunners.ts';
import { LOTHDESKTOP_CI_FIRST, LOWERED_STATE, WinCiFirst, loweredFile, readLowered, writeLowered, type ProcFact, type WinCiFirstDeps, type WinProc } from './ciFirstWin.ts';
import { runnerCensus } from './benchRunners.ts';
import { DAEMON_TEMP_KEEP, cleanupRules, DEFAULT_CLEANUP } from '../server/cleanup.ts';

function scratch(): { root: string; done: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8348-'));
  const root = path.join(dir, 'root');
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  return { root, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const plantOld = (root: string, name: string, v: unknown) => fs.writeFileSync(oldDaemonStateFile(root, name), typeof v === 'string' ? v : JSON.stringify(v));

test('daemonState: the old file is read once, removed and closed by a marker; one put back later is never read', () => {
  const s = scratch();
  try {
    const lines: string[] = [];
    plantOld(s.root, 'x.json', { a: 1 });
    assert.deepEqual(readDaemonState(s.root, 'x.json', (l) => lines.push(l)), { text: '{"a":1}', old: true });
    assert.equal(fs.existsSync(oldDaemonStateFile(s.root, 'x.json')), false, 'removed');
    assert.equal(fs.existsSync(daemonStateFile(s.root, 'x.json')), false, 'the old text is never copied as it was');
    assert.equal(daemonStateMarker(s.root, 'x.json'), path.join(s.root, 'tmp-daemon', 'x.migrated'));
    assert.ok(fs.existsSync(daemonStateMarker(s.root, 'x.json')), 'marker written');
    assert.match(lines.join('\n'), /read once and removed/);
    plantOld(s.root, 'x.json', { forged: true });
    assert.deepEqual(readDaemonState(s.root, 'x.json'), { text: undefined, old: false }, 'the old place is closed');
    assert.ok(fs.existsSync(oldDaemonStateFile(s.root, 'x.json')), 'and left alone');
  } finally {
    s.done();
  }
});

test('daemonState: with no old file the marker is still written, so a file a worker makes there later is never read', () => {
  const s = scratch();
  try {
    assert.deepEqual(readDaemonState(s.root, 'y.json'), { text: undefined, old: false });
    plantOld(s.root, 'y.json', { forged: true });
    assert.deepEqual(readDaemonState(s.root, 'y.json'), { text: undefined, old: false });
  } finally {
    s.done();
  }
});

test('daemonState: a link at the old place is never read through', { skip: process.platform === 'win32' ? 'file symlinks need Developer Mode on Windows' : false }, () => {
  const s = scratch();
  try {
    const target = path.join(path.dirname(s.root), 'secret.json');
    fs.writeFileSync(target, '{"s":1}');
    fs.symlinkSync(target, oldDaemonStateFile(s.root, 'z.json'));
    assert.deepEqual(readDaemonState(s.root, 'z.json'), { text: undefined, old: false });
    assert.equal(fs.readFileSync(target, 'utf8'), '{"s":1}', 'what it led to is untouched');
  } finally {
    s.done();
  }
});

test('runnerUnits: no mark of the old file is taken, not even one for a unit this daemon runs; migration happens once', () => {
  const s = scratch();
  try {
    plantOld(s.root, RUNNER_UNITS_STATE, { 'ffu-biscuit-1.service': [{ key: 'predicted', at: 50 }], 'forged.service': [{ key: 'k', at: 5 }] });
    const lines: string[] = [];
    assert.deepEqual(readUnitHeals(s.root, (l) => lines.push(l)), {});
    assert.match(lines.join('\n'), /are not taken/);
    assert.equal(runnerUnitsStateFile(s.root), path.join(s.root, 'tmp-daemon', 'runner-units.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(runnerUnitsStateFile(s.root), 'utf8')), {});
    plantOld(s.root, RUNNER_UNITS_STATE, { 'ffu-biscuit-1.service': [{ key: 'again', at: 60 }] });
    assert.deepEqual(readUnitHeals(s.root), {}, 'the old place is closed');
  } finally {
    s.done();
  }
});

test('runnerUnits: a forged mark in the old file keeps no unit from its heal (RunnerUnits reads none)', async () => {
  const s = scratch();
  try {
    plantOld(s.root, RUNNER_UNITS_STATE, { 'mine.service': [{ key: 'k', at: 1 }, { key: 'k2', at: 2 }, { key: 'k3', at: 3 }] });
    let got: Record<string, unknown> | undefined;
    const d = {
      units: () => [{ unit: 'mine.service', root: '/r/mine' }],
      readHeals: () => (got = readUnitHeals(s.root)),
      writeHeals: () => undefined,
      systemctl: async () => '',
      freeBytes: async () => undefined,
      floorGB: () => 0,
      census: async () => runnerCensus([]),
      diag: () => undefined,
      paused: () => new Set<number>(),
      log: () => undefined,
      now: () => 1_000,
    } as unknown as RunnerUnitsDeps;
    await new RunnerUnits(d).tick();
    assert.deepEqual(got, {});
  } finally {
    s.done();
  }
});

const R = 'V:/ffw/ffu-runners';
const L1 = { pid: 4101, ppid: 1, cmd: `"${R}\\ffu-lothdesktop-1\\bin\\Runner.Listener.exe" run` };
const NOW = Date.parse('2026-12-04T12:00:00Z');

function gate(root: string, o: { paused?: number[]; procs?: typeof L1[] } = {}) {
  const calls: string[] = [];
  const log: string[] = [];
  const d: LoadGateDeps = {
    settings: LOTHDESKTOP_GATE,
    procs: async () => o.procs ?? [L1],
    cpu: () => 0,
    suspend: async (pid, resume) => void calls.push(`${resume ? 'resume' : 'suspend'} ${pid}`),
    diag: () => '[2026-12-04 11:00:00Z INFO Terminal] WRITE LINE: 2026-12-04 11:00:00Z: Listening for Jobs\n', // idle and settled
    othersPaused: () => new Set(o.paused ?? []),
    start: async (r) => {
      calls.push(`start ${r}`);
      return 'run.cmd';
    },
    read: () => readLoadGateFile(root, (l) => log.push(l)),
    write: () => undefined,
    log: (t) => log.push(t),
    now: () => NOW,
  };
  return { g: new LoadGate(d), calls, log };
}

test('load gate: from the old file a forged runner to start on the lift and a forged hold are not taken; nothing is started', async () => {
  const s = scratch();
  try {
    plantOld(s.root, LOAD_GATE_STATE, {
      closed: false,
      suspended: [],
      hold: { why: 'forged', since: '2026-12-04T00:00:00Z', confirmedAt: '2099-01-01T00:00:00Z' },
      startOnLift: ['C:/ffw/sandboxes/agent-work/agent1/evil'],
    });
    const { g, calls, log } = gate(s.root);
    assert.equal(g.state().hold, undefined, 'the hold is the portal\'s to repeat');
    assert.equal(g.state().startOnLift, undefined);
    await g.tick();
    assert.deepEqual(calls.filter((c) => c.startsWith('start')), [], 'no forged folder is started');
    assert.match(log.join('\n'), /named 1 runner\(s\) to start when the hold lifts \(C:\/ffw\/sandboxes\/agent-work\/agent1\/evil\): not taken/);
    assert.equal(loadGateFile(s.root), path.join(s.root, 'tmp-daemon', 'ci-load-gate.json'));
    const kept = JSON.parse(fs.readFileSync(loadGateFile(s.root), 'utf8'));
    assert.equal(kept.startOnLift, undefined);
    assert.equal(kept.hold, undefined);
  } finally {
    s.done();
  }
});

test('load gate: an old suspended entry resumes only a listener of its runner that no timed run paused; a forged pid acts on nothing', async () => {
  for (const paused of [[], [4101]]) {
    const s = scratch();
    try {
      plantOld(s.root, LOAD_GATE_STATE, {
        closed: false,
        suspended: [
          { pid: 4101, root: `${R}/ffu-lothdesktop-1`, at: '2026-12-01T00:00:00Z' },
          { pid: 999, root: `${R}/ffu-lothdesktop-1`, at: '2026-12-01T00:00:00Z' }, // not that runner's listener
          { pid: 'x', root: 1 },
        ],
      });
      const { g, calls } = gate(s.root, { paused });
      assert.deepEqual(g.state().suspended.map((p) => [p.pid, p.old]), [[4101, true], [999, true]]);
      await g.tick();
      assert.deepEqual(calls, paused.length ? [] : ['resume 4101'], `paused ${paused}`);
      assert.deepEqual(g.state().suspended, [], 'every old entry is dropped');
    } finally {
      s.done();
    }
  }
});

const L2 = { pid: 4102, ppid: 1, cmd: `"${R}\\ffu-lothdesktop-2\\bin\\Runner.Listener.exe" run` };

test('load gate: a forged old suspended entry never stops a hold from draining a running listener', async () => {
  const s = scratch();
  try {
    plantOld(s.root, LOAD_GATE_STATE, {
      closed: false,
      suspended: [
        { pid: 4101, root: `${R}/ffu-lothdesktop-1`, at: '2026-12-01T00:00:00Z' },
        { pid: 4102, root: `${R}/ffu-lothdesktop-2`, at: '2099-01-01T00:00:00Z' }, // a future time is never taken
      ],
    });
    const { g, calls } = gate(s.root, { procs: [L1, L2] });
    assert.deepEqual(g.state().suspended.map((p) => p.pid), [4101]);
    await g.setHold('a person holds this machine'); // the portal's word, before the first look
    for (let i = 0; i < 3; i++) await g.tick();
    assert.ok(calls.includes('suspend 4101'), `listener 4101 suspended by the hold: ${calls}`);
    assert.ok(calls.includes('suspend 4102'), `listener 4102 suspended by the hold: ${calls}`);
    assert.deepEqual(g.state().suspended.map((p) => [p.pid, p.old]).sort(), [[4101, undefined], [4102, undefined]], 'now the daemon\'s own entries');
  } finally {
    s.done();
  }
});

test('load gate: migration happens once; a file put back at the old place is never read', () => {
  const s = scratch();
  try {
    plantOld(s.root, LOAD_GATE_STATE, { closed: true, suspended: [{ pid: 4101, root: `${R}/ffu-lothdesktop-1`, at: '2026-12-01T00:00:00Z' }] });
    assert.deepEqual(readLoadGateFile(s.root)?.suspended.map((p) => p.pid), [4101]);
    plantOld(s.root, LOAD_GATE_STATE, { closed: false, suspended: [{ pid: 777, root: 'C:/evil', at: '2026-12-01T00:00:00Z' }], startOnLift: ['C:/evil'] });
    const again = readLoadGateFile(s.root);
    assert.deepEqual(again?.suspended.map((p) => p.pid), [4101], 'read from tmp-daemon');
    assert.equal(again?.startOnLift, undefined);
  } finally {
    s.done();
  }
});

const P = os.constants.priority;
const ROOT = 'V:\\ffw';
const PROCS: WinProc[] = [
  { pid: 20, ppid: 5, cmd: 'node.exe agentHost.ts' },
  { pid: 22, ppid: 20, cmd: 'python.exe tool.py' }, // an agent's tool of this root
  { pid: 40, ppid: 1, cmd: 'Runner.Worker.exe' }, // a CI job's
  { pid: 41, ppid: 1, cmd: 'svchost.exe' }, // nobody's: no FF environment
  { pid: 42, ppid: 1, cmd: 'other.exe' }, // an agent's tool of another root
  { pid: 23, ppid: 20, cmd: '"C:\\Unity\\Editor\\Unity.exe" -batchmode' }, // a batch Unity an agent started: never raised from the old record
];

function ciFirst(root: string, o: { noEnv?: boolean; envThrows?: boolean } = {}) {
  const prio = new Map<number, number>(PROCS.map((p) => [p.pid, P.PRIORITY_BELOW_NORMAL]));
  const set: [number, number][] = [];
  const lines: string[] = [];
  const env: Record<number, { session?: string; root?: string; ci?: boolean }> = {
    22: { session: 'aaaa1111', root: ROOT },
    40: { ci: true, root: ROOT, session: 'aaaa1111' },
    42: { session: 'bbbb2222', root: 'V:\\other' },
  };
  const d: WinCiFirstDeps = {
    settings: { ...LOTHDESKTOP_CI_FIRST, priority: P.PRIORITY_BELOW_NORMAL },
    procs: async () => PROCS,
    census: (ps) => runnerCensus(ps),
    hosts: () => [{ session: 'aaaa1111', pid: 20 }],
    priorityOf: (pid) => prio.get(pid),
    facts: async (pids) => pids.filter((p) => prio.has(p)).map((p): ProcFact => ({ pid: p, startedAt: 100 + p, cpuMs: 0 })),
    machineBusyMs: () => 0,
    envOf: o.noEnv ? undefined : o.envThrows ? async () => { throw new Error('WMI busy'); } : async (pids) => new Map(pids.flatMap((p) => (env[p] ? [[p, env[p]] as const] : []))),
    root: ROOT,
    self: 5,
    mode: 'off',
    setPriority: (pid, p) => {
      prio.set(pid, p);
      set.push([pid, p]);
      return true;
    },
    record: { read: () => readLowered(root), write: (l) => writeLowered(root, l) },
    now: () => 1_000_000,
    log: (l) => void lines.push(l),
  };
  return { cf: new WinCiFirst(d), set, lines, prio };
}

test('ci first: an old entry is raised back only for an agent\'s tool of this root with the start recorded, and never above Normal', async () => {
  const s = scratch();
  try {
    plantOld(s.root, LOWERED_STATE, {
      '22@122': { prev: P.PRIORITY_HIGH, at: 500 }, // ours, but the forged priority is High: raised to Normal only
      '40@140': { prev: P.PRIORITY_HIGH, at: 500 }, // a CI job's process
      '41@141': { prev: P.PRIORITY_HIGHEST, at: 500 }, // a process with no FF environment
      '42@142': { prev: P.PRIORITY_NORMAL, at: 500 }, // another root's tool
      '22@999': { prev: P.PRIORITY_NORMAL, at: 500 }, // pid 22 with another start time
    });
    const r = ciFirst(s.root);
    await r.cf.tick();
    assert.deepEqual(r.set, [[22, P.PRIORITY_NORMAL]], 'only 22, and only to Normal');
    for (const pid of [40, 41, 42]) assert.equal(r.prio.get(pid), P.PRIORITY_BELOW_NORMAL, `${pid} untouched`);
    assert.match(r.lines.join('\n'), /4 entries of the old <root>\/tmp record name no agent's tool of this root still running/);
    assert.equal(loweredFile(s.root), path.join(s.root, 'tmp-daemon', 'ci-first-lowered.json'));
    assert.equal(fs.existsSync(oldDaemonStateFile(s.root, LOWERED_STATE)), false);
  } finally {
    s.done();
  }
});

test('ci first: migration happens once; a record put back at the old place is never read', async () => {
  const s = scratch();
  try {
    plantOld(s.root, LOWERED_STATE, { '41@141': { prev: P.PRIORITY_HIGHEST, at: 500 } });
    const first = ciFirst(s.root);
    await first.cf.tick();
    assert.deepEqual(first.set, []);
    plantOld(s.root, LOWERED_STATE, { '22@122': { prev: P.PRIORITY_HIGH, at: 500 } });
    assert.deepEqual(readLowered(s.root), {}, 'the old place is closed');
    const second = ciFirst(s.root);
    await second.cf.tick();
    assert.deepEqual(second.set, [], 'nothing raised from a file put back');
  } finally {
    s.done();
  }
});

test('ci first: an old entry is kept marked old in tmp-daemon, and what the daemon itself wrote is raised as before', async () => {
  const s = scratch();
  try {
    plantOld(s.root, LOWERED_STATE, { '22@122': { prev: P.PRIORITY_LOW, at: 500 } }); // a forged Idle: put back to Normal all the same
    assert.deepEqual(readLowered(s.root), { '22@122': { prev: P.PRIORITY_NORMAL, at: 500, old: true } }, 'kept marked old in tmp-daemon');
    assert.deepEqual(readLowered(s.root)['22@122'].old, true, 'still old when read back from tmp-daemon');
    writeLowered(s.root, { '22@122': { prev: P.PRIORITY_NORMAL, at: 500 } }); // as the daemon writes what it lowers
    const r = ciFirst(s.root);
    await r.cf.tick();
    assert.deepEqual(r.set, [[22, P.PRIORITY_NORMAL]]);
  } finally {
    s.done();
  }
});

test('ci first: a migration whose write fails keeps the old record in memory, and its entries are still checked', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'a read-only folder needs POSIX modes and no root' : false }, async () => {
  const s = scratch();
  try {
    plantOld(s.root, LOWERED_STATE, { '22@122': { prev: P.PRIORITY_NORMAL, at: 500 } });
    fs.mkdirSync(path.join(s.root, 'tmp-daemon'));
    fs.chmodSync(path.join(s.root, 'tmp-daemon'), 0o500);
    const lines: string[] = [];
    try {
      assert.deepEqual(readLowered(s.root, (l) => lines.push(l)), { '22@122': { prev: P.PRIORITY_NORMAL, at: 500, old: true } });
    } finally {
      fs.chmodSync(path.join(s.root, 'tmp-daemon'), 0o700);
    }
    assert.match(lines.join('\n'), /could not keep the old record/);
  } finally {
    s.done();
  }
});

test('ci first: with no environment to read, an old entry in a live agent host\'s tree is still raised to Normal; one outside it, or a Unity, is not', async () => {
  const s = scratch();
  try {
    plantOld(s.root, LOWERED_STATE, {
      '22@122': { prev: P.PRIORITY_NORMAL, at: 500 }, // under host 20 (Git Bash's children show no environment)
      '23@123': { prev: P.PRIORITY_NORMAL, at: 500 }, // a batch Unity under host 20
      '41@141': { prev: P.PRIORITY_NORMAL, at: 500 }, // in no host's tree
    });
    const r = ciFirst(s.root, { noEnv: true });
    await r.cf.tick();
    assert.deepEqual(r.set, [[22, P.PRIORITY_NORMAL]]);
    assert.match(r.lines.join('\n'), /2 entries of the old <root>\/tmp record name no agent's tool/);
  } finally {
    s.done();
  }
});

test('ci first: an environment read that fails still raises an old entry in a live agent host\'s tree to Normal', async () => {
  const s = scratch();
  try {
    plantOld(s.root, LOWERED_STATE, { '22@122': { prev: P.PRIORITY_NORMAL, at: 500 }, '41@141': { prev: P.PRIORITY_NORMAL, at: 500 } });
    const r = ciFirst(s.root, { envThrows: true });
    await r.cf.tick();
    assert.deepEqual(r.set, [[22, P.PRIORITY_NORMAL]]);
  } finally {
    s.done();
  }
});

test('daemon state: an old file the daemon cannot read is left in place for a person and never read as state', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'POSIX modes, not as root' : false }, () => {
  const s = scratch();
  try {
    plantOld(s.root, LOWERED_STATE, { '22@122': { prev: P.PRIORITY_NORMAL, at: 500 } });
    const was = path.join(s.root, 'tmp', LOWERED_STATE);
    fs.chmodSync(was, 0o000);
    const lines: string[] = [];
    try {
      assert.deepEqual(readDaemonState(s.root, LOWERED_STATE, (l) => lines.push(l)), { text: undefined, old: false });
      assert.ok(fs.existsSync(was), 'left in place');
    } finally {
      fs.chmodSync(was, 0o600);
    }
    assert.match(lines.join('\n'), /left in place and never read/);
    assert.deepEqual(readDaemonState(s.root, LOWERED_STATE), { text: undefined, old: false }, 'the marker closes it');
  } finally {
    s.done();
  }
});

test('load gate: a forged closed gate in the old file is not taken', () => {
  const s = scratch();
  try {
    plantOld(s.root, LOAD_GATE_STATE, { closed: true, since: '2026-12-01T00:00:00Z', suspended: [] });
    const { g } = gate(s.root);
    assert.equal(g.state().closed, false);
    assert.equal(g.state().since, undefined);
  } finally {
    s.done();
  }
});

test('clean-up: temp-old never ages the daemon\'s state files or the markers out of tmp-daemon', () => {
  for (const n of [RUNNER_UNITS_STATE, LOAD_GATE_STATE, LOWERED_STATE, 'runner-env.json', 'runner-env', 'runner-place.json', 'abandoned-git-looks*.json']) assert.ok(DAEMON_TEMP_KEEP.includes(n), n);
  assert.ok(DAEMON_TEMP_KEEP.includes('*.migrated'));
  const rules = cleanupRules({ platform: 'linux', home: '/home/u', tmp: '/tmp', daemonTemp: '/home/u/ffw/tmp-daemon' }, DEFAULT_CLEANUP);
  const old = rules.find((r) => r.id === 'temp-old' && r.dir === '/home/u/ffw/tmp-daemon');
  for (const n of DAEMON_TEMP_KEEP) assert.ok(old?.except?.includes(n), n);
  // no other rule takes them from tmp-daemon by name
  const named = rules.filter((r) => r.dir === '/home/u/ffw/tmp-daemon' && r.names);
  for (const r of named)
    for (const n of ['runner-units.json', 'ci-load-gate.json', 'ci-first-lowered.json', 'runner-units.migrated'])
      assert.ok(!r.names!.some((g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i').test(n)), `${r.id} takes ${n}`);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PauseSccache, sccacheProcs, samePathOn, type PauseSccacheDeps, type SccacheServer } from '../machine/pauseSccache.ts';
import { PAUSE_DAEMON_KILL_MS, PAUSE_RESWEEP_MS, PauseStop, type PauseStopDeps } from '../machine/pauseStop.ts';
import type { SlotServerAddr } from '../machine/compileCache.ts';
import { portRegistry, runnerPortKey } from '../machine/compileCachePorts.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// w8242 (lothsahn, 2026-12-04): "Can we shutdown sscache when the daemon is paused and resume it when the daemon is restarted?"
// A paused machine's daemon stops every sccache server of the compile cache, a CI runner's only once its job is over, and
// never deletes a cache folder (nothing here touches one: it only asks servers to stop and ends processes).

const key = (at: SlotServerAddr) => ('port' in at ? `port:${at.port}` : `uds:${at.uds}`);

function fake(o: { servers: SccacheServer[]; up: string[]; jobs?: string[]; procs?: { pid: number; cmd: string }[]; stopFails?: boolean; stuck?: string[]; onStop?: (at: string, jobs: string[]) => void }) {
  const st = { up: new Set(o.up), jobs: [...(o.jobs ?? [])], stops: [] as string[], kills: [] as number[], procs: [...(o.procs ?? [])] };
  const d: PauseSccacheDeps = {
    servers: async () => o.servers,
    jobs: async () => st.jobs,
    listening: async (at) => st.up.has(key(at)),
    stop: async (at) => {
      if (o.stopFails) return false;
      st.stops.push(key(at));
      o.onStop?.(key(at), st.jobs);
      if (!o.stuck?.includes(key(at))) st.up.delete(key(at));
      return true;
    },
    procs: async () => st.procs,
    kill: async (pid) => {
      st.kills.push(pid);
      st.procs = st.procs.filter((p) => p.pid !== pid);
      return true;
    },
    sameRoot: (a, b) => samePathOn(a, b, 'win32'),
    wait: async () => {},
    log: () => {},
  };
  return { st, d, ps: new PauseSccache(d) };
}

test('w11563: the server of a slot an unknown worker holds, and any server nobody can place meanwhile, is left running', async () => {
  const { st, d, ps } = fake({ servers: [slot1, slot2, run1], up: ['port:4401', 'uds:\\x00ffw-sccache-abc-def', 'port:4501'], procs: [{ pid: 9, cmd: 'sccache' }] });
  d.theirs = (slot) => slot === undefined || slot === 'slot1';
  const said = await ps.stopAll();
  assert.deepEqual(st.stops, ['uds:\\x00ffw-sccache-abc-def', 'port:4501']);
  assert.deepEqual(st.kills, []);
  assert.match(said.join(), /slot1 .*left running/);
  d.theirs = () => false;
  await ps.stopAll();
  assert.deepEqual([st.stops.at(-1), st.kills], ['port:4401', [9]], 'the control');
});

const slot1: SccacheServer = { what: 'slot1', at: { port: 4401 } };
const slot2: SccacheServer = { what: 'slot2', at: { uds: '\\x00ffw-sccache-abc-def' } };
const run1: SccacheServer = { what: 'runner ffu-1', at: { port: 4501 }, runnerRoot: 'V:\\ffw\\ffu-runners\\ffu-1' };
const run2: SccacheServer = { what: 'runner ffu-2', at: { port: 4502 }, runnerRoot: 'V:\\ffw\\ffu-runners\\ffu-2' };

test('w8242: every listening slot and idle runner server is asked to stop; one not listening is left alone', async () => {
  const { st, ps } = fake({ servers: [slot1, slot2, run1, run2], up: ['port:4401', 'uds:\\x00ffw-sccache-abc-def', 'port:4501'] });
  const done = await ps.stopAll();
  assert.deepEqual(st.stops, ['port:4401', 'uds:\\x00ffw-sccache-abc-def', 'port:4501']);
  assert.equal(st.up.size, 0);
  assert.equal(done.filter((l) => / stopped$/.test(l)).length, 3, done.join('\n'));
});

test('w8242: a runner whose CI job runs keeps its server (said once), and loses it at the first sweep after the job ends', async () => {
  const { st, ps } = fake({ servers: [slot1, run1, run2], up: ['port:4401', 'port:4501', 'port:4502'], jobs: ['v:/ffw/ffu-runners/ffu-1/'] });
  const first = await ps.stopAll();
  assert.deepEqual(st.stops, ['port:4401', 'port:4502']);
  assert.ok(first.some((l) => /runner ffu-1.*left to its running CI job/.test(l)), first.join('\n'));
  const again = await ps.stopAll();
  assert.equal(again.length, 0, 'said once per pause');
  st.jobs = [];
  await ps.stopAll();
  assert.deepEqual(st.stops, ['port:4401', 'port:4502', 'port:4501']);
  ps.reset();
  st.up.add('port:4501');
  st.jobs = ['V:\\ffw\\ffu-runners\\ffu-1'];
  assert.ok((await ps.stopAll()).some((l) => /left to its running CI job/.test(l)), 'said again at the next pause');
});

test('w8242: stray sccache processes are ended only while no CI job runs on the machine', async () => {
  const procs = [{ pid: 77, cmd: 'D:\\work\\ffw\\daemon\\tools\\sccache-0.20.1\\sccache.exe' }];
  const busy = fake({ servers: [], up: [], jobs: ['V:\\ffw\\ffu-runners\\ffu-1'], procs });
  await busy.ps.stopAll();
  assert.deepEqual(busy.st.kills, []);
  const idle = fake({ servers: [], up: [], procs });
  const done = await idle.ps.stopAll();
  assert.deepEqual(idle.st.kills, [77]);
  assert.ok(done.some((l) => /sccache process 77 ended/.test(l)));
});

test('w8242: a stop that cannot run or does not take is said, never thrown', async () => {
  const cannot = fake({ servers: [slot1], up: ['port:4401'], stopFails: true });
  assert.ok((await cannot.ps.stopAll()).some((l) => /could not ask it to stop/.test(l)));
  const stuck = fake({ servers: [slot1], up: ['port:4401'], stuck: ['port:4401'] });
  assert.ok((await stuck.ps.stopAll()).some((l) => /still listens after its stop/.test(l)));
  const broken = new PauseSccache({ ...fake({ servers: [], up: [] }).ps['d' as never] as PauseSccacheDeps, servers: async () => { throw new Error('boom'); }, jobs: async () => [] });
  assert.deepEqual(await broken.stopAll(), ['sccache: boom']);
});

test('w8242: sccacheProcs finds only the programs FF Factory places, quoted or not, on any OS spelling', () => {
  const exes = ['D:\\work\\ffw\\daemon\\tools\\sccache-0.20.1\\sccache.exe', 'V:\\ffw\\tools\\sccache-0.20.1\\sccache.exe'];
  const procs = [
    { pid: 1, cmd: 'D:\\work\\ffw\\daemon\\tools\\sccache-0.20.1\\sccache.exe' },
    { pid: 2, cmd: '"v:\\ffw\\tools\\sccache-0.20.1\\SCCACHE.EXE" ' },
    { pid: 3, cmd: 'C:\\Users\\ben\\.cargo\\bin\\sccache.exe' },
    { pid: 4, cmd: 'V:\\ffw\\tools\\sccache-0.20.1\\sccache.exe.bak' },
    { pid: 5, cmd: 'cargo build' },
  ];
  assert.deepEqual(sccacheProcs(procs, exes, 'win32').map((p) => p.pid), [1, 2]);
  const posix = [{ pid: 6, cmd: '/home/u/ffw/tools/sccache-0.20.1/sccache' }, { pid: 7, cmd: '/HOME/u/ffw/tools/sccache-0.20.1/sccache' }];
  assert.deepEqual(sccacheProcs(posix, ['/home/u/ffw/tools/sccache-0.20.1/sccache'], 'linux').map((p) => p.pid), [6]);
});

test('w8242: PauseStop stops the sccache servers at its deadline after the workers, at every resweep, and resets on unpause', async () => {
  const st = { now: 0, order: [] as string[], timers: [] as { at: number; fn: () => void; off: boolean }[], resumed: 0, sccache: 0 };
  const d: PauseStopDeps = {
    machineId: 'lothdesktop',
    timedRuns: () => [],
    cancelTimed: () => {},
    liveSessions: () => (st.order.includes('worker') ? [] : ['s1']),
    endSession: async () => void st.order.push('worker'),
    editors: () => [],
    closeEditor: async () => 'stopped',
    endLeftovers: async () => [],
    endSccache: async () => {
      st.sccache++;
      st.order.push('sccache');
      return ['sccache of slot1 (port 4401) stopped'];
    },
    resumed: () => void st.resumed++,
    now: () => st.now,
    setTimer: (fn, ms) => {
      const t = { at: st.now + ms, fn, off: false };
      st.timers.push(t);
      return { cancel: () => void (t.off = true) };
    },
    log: () => {},
  };
  const ps = new PauseStop(d);
  const advance = async (ms: number) => {
    const end = st.now + ms;
    for (;;) {
      const due = st.timers.filter((t) => !t.off && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      st.now = due.at;
      due.off = true;
      due.fn();
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    }
    st.now = end;
  };
  ps.update(true, 'tray');
  await advance(PAUSE_DAEMON_KILL_MS - 1);
  assert.equal(st.sccache, 0, 'nothing before the deadline: a worker finishing its step may still build');
  await advance(1);
  assert.deepEqual(st.order, ['worker', 'sccache'], 'after the workers end');
  await advance(PAUSE_RESWEEP_MS);
  assert.equal(st.sccache, 2, 'again at the resweep');
  ps.update(false, '');
  assert.equal(st.resumed, 1);
  await advance(PAUSE_RESWEEP_MS * 4);
  assert.equal(st.sccache, 2, 'nothing once it runs again');
});

test('w8242 review w8250: a CI job that starts while servers are being stopped keeps its runner server and stops the stray kill', async () => {
  const procs = [{ pid: 88, cmd: 'D:\\work\\ffw\\daemon\\tools\\sccache-0.20.1\\sccache.exe' }];
  // the job on ffu-2 starts during slot1's stop: run2 is asked again before its stop, and the kill again after the stops
  const { st, ps } = fake({ servers: [slot1, run2], up: ['port:4401', 'port:4502'], procs, onStop: (at, jobs) => void (at === 'port:4401' && jobs.push('V:\\ffw\\ffu-runners\\ffu-2')) });
  const done = await ps.stopAll();
  assert.deepEqual(st.stops, ['port:4401']);
  assert.ok(done.some((l) => /runner ffu-2.*left to its running CI job/.test(l)), done.join('\n'));
  assert.deepEqual(st.kills, [], 'no process ended while a job runs');
});

test('w8242 review w8250: a stop that cannot run is said once per pause, not at every resweep', async () => {
  const { ps } = fake({ servers: [slot1], up: ['port:4401'], stopFails: true });
  assert.equal((await ps.stopAll()).length, 1);
  assert.deepEqual(await ps.stopAll(), []);
  ps.reset();
  assert.equal((await ps.stopAll()).length, 1, 'said again at the next pause');
});

test("w8242 review w8250: the registry's peek reads a port and never writes one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8242-'));
  try {
    const file = path.join(dir, 'ports.json');
    const r = portRegistry(file);
    const k1 = runnerPortKey('V:\\ffw\\ffu-runners\\ffu-1');
    assert.equal(r.peek?.(k1), undefined);
    assert.equal(fs.existsSync(file), false, 'no registry made by a peek');
    const given = r.port(k1);
    assert.notEqual(given, undefined);
    const before = fs.readFileSync(file, 'utf8');
    assert.equal(portRegistry(file).peek?.(k1), given);
    assert.equal(portRegistry(file).peek?.(runnerPortKey('V:\\ffw\\ffu-runners\\ffu-2')), undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'the file unchanged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

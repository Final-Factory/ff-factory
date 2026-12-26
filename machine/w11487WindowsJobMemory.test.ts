import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as settled } from 'node:timers/promises';
import { CiJobMemory } from './ciJobMemory.ts';
import { parseRunnerTemps, readRunnerTemps } from './leftovers.ts';
import type { Proc } from './unity.ts';
import { tmpDir } from '../server/testTmp.ts';

/** w11487: on Windows a CI job's compilers hang below a Git Bash process that ended, so the job was measured at 0.1 GB. */

const R = 'D:\\work\\ffw\\ffu-runners';
const job = (pid: number, name: string): Proc[] => [
  { pid, ppid: 1, name: 'Runner.Worker.exe', cmd: `"${R}\\${name}\\bin\\Runner.Worker.exe" spawnclient 1 2` },
  { pid: pid + 1, ppid: pid, name: 'bash.exe', cmd: 'bash gate.sh' },
  // its parent, pid + 5, has ended
  { pid: pid + 10, ppid: pid + 5, name: 'cargo.exe', cmd: 'cargo clippy' },
  { pid: pid + 11, ppid: pid + 10, name: 'rustc.exe', cmd: 'rustc' },
];
const treeIn = (procs: Proc[]) => (pid: number) => {
  const out = [pid];
  for (let i = 0; i < out.length; i++) out.push(...procs.filter((p) => p.ppid === out[i]).map((p) => p.pid));
  return out;
};

function setup(file: string) {
  const s = { now: Date.parse('2026-12-26T18:00:00Z'), held: new Map<number, number>(), temps: new Map<number, string>(), fails: false, asked: [] as number[][], lines: [] as string[] };
  const m = new CiJobMemory({
    stateFile: file,
    now: () => s.now,
    memOf: async (pids) => new Map(pids.map((p) => [p, s.held.get(p) ?? 0.05])),
    runnerTemps: async (pids) => {
      s.asked.push(pids);
      if (s.fails) throw new Error('refused');
      return new Map([...s.temps].filter(([p]) => pids.includes(p)));
    },
    jobName: (root) => (root.endsWith('1') ? 'gate' : 'test'),
    log: (l) => s.lines.push(l),
  });
  const look = async (procs: Proc[]) => {
    const r = await m.look(procs, treeIn(procs), true);
    await settled();
    s.now += 60_000;
    return r;
  };
  return { s, m, look };
}

test("w11487: a Windows CI job's memory counts though the parent of its compilers has ended, each to its own runner", async (t) => {
  const { s, m, look } = setup(path.join(tmpDir('ff-w11487w-', t), 'ci.json'));
  const editor: Proc = { pid: 900, ppid: 1, name: 'Unity.exe', cmd: 'Unity.exe' };
  const procs = [...job(100, 'pc-1'), ...job(200, 'pc-2'), editor];
  s.temps = new Map([[110, `${R}\\pc-1\\_work\\_temp`], [210, 'd:/work/ffw/ffu-runners/pc-2/_work/_temp']]);
  s.held = new Map([[111, 7], [211, 3], [900, 10]]);
  await look(procs);
  const r = await look(procs);
  assert.equal(r.heldGB, 10.3, 'both jobs, compilers and all, and not the editor');
  assert.equal(Math.round(r.growGB * 10) / 10, 9.7);
  assert.deepEqual(s.asked[1], [], 'a process is read once');
  await look(procs);
  await look(procs);
  await look([]);
  assert.deepEqual(s.lines.map((l) => /memory: (\S+ peaked at \d+)/.exec(l)?.[1]), ['gate peaked at 7', 'test peaked at 3']);
  assert.equal(m.peakOf('gate'), 10, 'one run is not trusted yet');
});

test('w11487: a job whose environments could not be read keeps no peak, and the failure is said once', async (t) => {
  const { s, m, look } = setup(path.join(tmpDir('ff-w11487w-', t), 'ci.json'));
  s.fails = true;
  for (let run = 0; run < 4; run++) {
    for (let i = 0; i < 4; i++) await look(job(100 + run * 100, 'pc-1'));
    await look([]);
  }
  assert.equal(m.peakOf('gate'), 10);
  assert.equal(s.lines.length, 1);
  assert.match(s.lines[0], /count as unmeasured: refused/);
});

test('w11487: the peaks a Windows computer kept before the fix are dropped, those kept since are not', (t) => {
  const file = path.join(tmpDir('ff-w11487w-', t), 'ci.json');
  const peaks = { gate: [0.1, 0.2, 0.3] };
  fs.writeFileSync(file, JSON.stringify({ peaks, live: {} }));
  assert.equal(setup(file).m.peakOf('gate'), 10);
  const linux = new CiJobMemory({ stateFile: file, now: () => 0, memOf: async () => new Map() });
  assert.equal(linux.peakOf('gate'), 0.3, 'elsewhere the walk was right');
  fs.writeFileSync(file, JSON.stringify({ v: 2, peaks: { gate: [6, 12, 7] }, live: {} }));
  assert.equal(setup(file).m.peakOf('gate'), 12);
});

test('w11487: what the Windows reader printed', () => {
  assert.deepEqual([...parseRunnerTemps('12 D:\\a b\\_work\\_temp\r\n40 E:\\x\r\nread\r\n')], [[12, 'D:\\a b\\_work\\_temp'], [40, 'E:\\x']]);
  assert.equal(parseRunnerTemps('read\r\n').size, 0);
  assert.throws(() => parseRunnerTemps('12 D:\\a\r\n'), /did not finish/);
});

test('w11487: a real process says which runner started it', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  const start = (env: NodeJS.ProcessEnv) => {
    const p = spawn(process.execPath, ['-e', "console.log('up'); setInterval(() => {}, 1000)"], { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    t.after(() => p.kill());
    return new Promise<number>((up) => p.stdout.once('data', () => up(p.pid!)));
  };
  const temp = `${R}\\pc-1\\_work\\_temp`;
  const { RUNNER_TEMP: _own, ...none } = process.env;
  const [ci, other] = await Promise.all([start({ ...none, RUNNER_TEMP: temp }), start(none)]);
  assert.deepEqual([...(await readRunnerTemps([ci, other]))], [[ci, temp]]);
});

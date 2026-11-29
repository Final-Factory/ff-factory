import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import { moveOps, swapRoot, winRemoveStartupScript, winRepointScript, winStartScript, type MoveOps } from '../machine/runnerMove.ts';
import { RunnerPlace, VERIFY_MS, runnerPlaceMode, type PlaceState, type PlacedRunner, type RunnerRegistration } from '../machine/runnerPlace.ts';
import { winRelaunchScript } from '../machine/runnerEnv.ts';

/**
 * w7019 stage 2 (lothsahn, 2026-11-29: "1. Yes move it. 2. Yes can delete one file 3. Go on BEAST"): BEAST's ffu-beast in
 * C:\Users\rydin\ffu-runner, started by the scheduled task \ffu-runner, re-made in F:\ffw\ffu-runners\ffu-beast while idle.
 */

const OLD = 'C:\\Users\\rydin\\ffu-runner';
const NEW = 'F:\\ffw\\ffu-runners\\ffu-beast';
const FFU: RunnerRegistration = { agentName: 'ffu-beast', poolName: 'ffu-machines', gitHubUrl: 'https://github.com/Final-Factory' };

/** A machine with listeners the fake operations start and end, a clock the sleeps move, and the steps taken. */
function world(o: { busy?: boolean; newComesUp?: boolean; jobDuringCopy?: boolean; state?: PlaceState; listeners?: { pid: number; root: string }[] } = {}) {
  let now = 1_000_000;
  let pid = 100;
  let listeners: { pid: number; root: string; busy: boolean }[] = (o.listeners ?? [{ pid: 7, root: OLD }]).map((l) => ({ ...l, busy: !!o.busy }));
  let state: PlaceState | undefined = o.state;
  const steps: string[] = [];
  const lines: string[] = [];
  const ops: MoveOps = {
    copy: async (_r, to) => {
      steps.push(`copy ${to}`);
      if (o.jobDuringCopy) listeners = listeners.map((l) => ({ ...l, busy: true }));
    },
    repoint: async (_r, from, to) => (steps.push(`repoint ${from} -> ${to}`), 'scheduled task ffu-runner'),
    stop: async (_r, p) => {
      steps.push(`stop ${p}`);
      listeners = listeners.filter((l) => l.pid !== p);
    },
    start: async (_r, root) => {
      steps.push(`start ${root}`);
      if (root === OLD || o.newComesUp !== false) listeners.push({ pid: ++pid, root, busy: false });
      return 'scheduled task ffu-runner';
    },
    removeOldStart: async (_r, from) => (steps.push(`remove startup ${from}`), 'C:\\Users\\rydin\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\ffu-runner.cmd'),
  };
  const census = async (): Promise<RunnerCensus> => ({ listeners: listeners.map((l) => ({ ...l })), workers: [], leftovers: [] });
  let mode: 'warn' | 'move' | 'off' = 'move';
  const place = new RunnerPlace({
    platform: 'win32',
    workerRoot: 'F:\\ffw',
    runners: async () => [{ name: 'ffu-runner', root: OLD } satisfies PlacedRunner],
    owns: () => true,
    registration: () => FFU,
    exists: () => false,
    log: (l) => lines.push(l),
    mode: () => mode,
    move: {
      ops,
      census,
      diag: () => undefined,
      paused: () => new Set(),
      held: () => false,
      opsRunner: () => false,
      readState: () => state,
      writeState: (s) => {
        state = JSON.parse(JSON.stringify(s)) as PlaceState;
      },
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  });
  return { place, steps, lines, state: () => state, setMode: (m: typeof mode) => (mode = m), listeners: () => listeners };
}

test('runnerPlace: "move" and "off" as written, anything else is warn', () => {
  assert.deepEqual([runnerPlaceMode('move'), runnerPlaceMode('off'), runnerPlaceMode(undefined), runnerPlaceMode('enforce'), runnerPlaceMode(1)], ['move', 'off', 'warn', 'warn', 'warn']);
});

test('warn and off move nothing; off says nothing', async () => {
  const w = world();
  w.setMode('warn');
  await w.place.tick();
  assert.deepEqual(w.steps, []);
  assert.match(w.lines[0], /left where it is and running \(warn only\)/);
  const off = world();
  off.setMode('off');
  await off.place.tick();
  assert.deepEqual([off.steps, off.lines], [[], []]);
});

test('an idle runner is copied, its task pointed at the copy, the old listener ended, the copy started and checked, its Startup file deleted', async () => {
  const w = world();
  await w.place.tick();
  assert.deepEqual(w.steps, [`copy ${NEW}`, `repoint ${OLD} -> ${NEW}`, 'stop 7', `start ${NEW}`, `remove startup ${OLD}`]);
  assert.equal(w.state()?.moves[0].phase, 'done');
  assert.deepEqual(w.listeners().map((l) => l.root), [NEW]);
  assert.match(w.lines.at(-1)!, new RegExp(`is re-made in .*ffu-beast and has listened there for ${VERIFY_MS / 60_000} min .*deleted .*Startup.ffu-runner\\.cmd`));
  // the next look finds nothing outside the root to move
  w.steps.length = 0;
  await w.place.tick();
  assert.deepEqual(w.steps, []);
});

test('a busy runner is never touched: said once, moved at a later idle look', async () => {
  const w = world({ busy: true });
  await w.place.tick();
  await w.place.tick();
  assert.deepEqual(w.steps, []);
  assert.equal(w.lines.filter((l) => /busy: moved once it is idle, never mid-job/.test(l)).length, 1);
});

test('a job that comes while it is copied: the task points back, the copy goes, and nothing is ended', async () => {
  const w = world({ jobDuringCopy: true });
  await w.place.tick();
  assert.deepEqual(w.steps, [`copy ${NEW}`, `repoint ${OLD} -> ${NEW}`, `repoint ${NEW} -> ${OLD}`]);
  assert.deepEqual(w.state()?.moves, []);
  assert.deepEqual(w.listeners().map((l) => l.pid), [7]);
});

test('a copy that does not come up is put back: the old folder started again, and not moved again', async () => {
  const w = world({ newComesUp: false });
  await w.place.tick();
  assert.deepEqual(w.steps, [`copy ${NEW}`, `repoint ${OLD} -> ${NEW}`, 'stop 7', `start ${NEW}`, `repoint ${NEW} -> ${OLD}`, `start ${OLD}`]);
  assert.equal(w.state()?.moves[0].phase, 'failed');
  assert.deepEqual(w.listeners().map((l) => l.root), [OLD]);
  w.steps.length = 0;
  await w.place.tick();
  await w.place.tick();
  assert.deepEqual(w.steps, []);
  assert.equal(w.lines.filter((l) => /failed before .*not tried again by this/.test(l)).length, 1);
});

test('a move the daemon died in: finished when the copy listens, put back when nothing does, under any mode', async () => {
  const at = 1;
  const up = world({ listeners: [{ pid: 9, root: NEW }], state: { moves: [{ name: 'ffu-runner', from: OLD, to: NEW, phase: 'started', at }] } });
  up.setMode('warn');
  await up.place.tick();
  assert.equal(up.state()?.moves[0].phase, 'done');
  assert.deepEqual(up.steps, [`remove startup ${OLD}`]);
  const down = world({ listeners: [], state: { moves: [{ name: 'ffu-runner', from: OLD, to: NEW, phase: 'stopped', at }] } });
  down.setMode('off');
  await down.place.tick();
  assert.deepEqual(down.steps, [`repoint ${NEW} -> ${OLD}`, `start ${OLD}`]);
  assert.equal(down.state()?.moves[0].phase, 'failed');
});

test('swapRoot replaces whole paths only (Windows: any case)', () => {
  assert.equal(swapRoot('cd /d c:\\users\\rydin\\ffu-runner && run.cmd', OLD, NEW, 'win32'), `cd /d ${NEW} && run.cmd`);
  assert.equal(swapRoot(`${OLD}-2\\run.cmd`, OLD, NEW, 'win32'), `${OLD}-2\\run.cmd`);
  assert.equal(swapRoot('WorkingDirectory=/home/b/ffu-runner\nExecStart=/home/b/ffu-runner/runsvc.sh', '/home/b/ffu-runner', '/home/b/ffw/ffu-runners/ffu-b', 'linux'), 'WorkingDirectory=/home/b/ffw/ffu-runners/ffu-b\nExecStart=/home/b/ffw/ffu-runners/ffu-b/runsvc.sh');
});

test('the Windows scripts take only plain folder paths, and end the old listener with exit code 0', () => {
  assert.throws(() => winRepointScript("C:\\x'; Remove-Item C:\\", NEW));
  assert.throws(() => winStartScript('\\\\server\\share'));
  assert.match(winRepointScript(OLD, NEW), /Set-ScheduledTask -InputObject \$t -ErrorAction Stop/);
  assert.match(winRepointScript(OLD, NEW), /\$t\.Count -ne 1/);
  assert.match(winRemoveStartupScript(OLD, NEW), /GetFolderPath\('Startup'\)\) \(\$t\.TaskName \+ '\.cmd'\)/);
  assert.match(winRelaunchScript(7, 0), /TerminateProcess\(h, 0\)/);
  assert.match(winRelaunchScript(7), /TerminateProcess\(h, 2\)/);
});

test('the copy leaves the job, log and temp folders, points .env at the new folder and is renamed in whole', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w7019-move-'));
  try {
    const from = path.join(base, 'old');
    const wr = path.join(base, 'ffw');
    const to = path.join(wr, 'ffu-runners', 'ffu-x');
    for (const d of ['_work/r', '_diag', '_tmp', 'bin', 'bench-hook']) fs.mkdirSync(path.join(from, d), { recursive: true });
    fs.writeFileSync(path.join(from, '.runner'), '{}');
    fs.writeFileSync(path.join(from, 'bin', 'Runner.Listener'), 'x');
    fs.writeFileSync(path.join(from, '_work', 'r', 'big'), 'x');
    fs.writeFileSync(path.join(from, '.env'), `HOOK=${from}/bench-hook/h.sh\nTMPDIR=/elsewhere\n`);
    const ops = moveOps({ platform: 'linux', workerRoot: wr, uid: 0, exec: async () => '', envFor: (_to, t) => `${t}EXTRA=1\n` });
    await ops.copy({ name: 'ffu-x', root: from }, to);
    assert.deepEqual(fs.readdirSync(to).sort(), ['.env', '.runner', 'bench-hook', 'bin']);
    assert.equal(fs.readFileSync(path.join(to, '.env'), 'utf8'), `HOOK=${to}/bench-hook/h.sh\nTMPDIR=/elsewhere\nEXTRA=1\n`);
    assert.equal(fs.readFileSync(path.join(from, '.env'), 'utf8'), `HOOK=${from}/bench-hook/h.sh\nTMPDIR=/elsewhere\n`);
    await assert.rejects(ops.copy({ name: 'ffu-x', root: from }, to), /already exists/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

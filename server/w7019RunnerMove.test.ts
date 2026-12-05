import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import { JobRunning, REGISTRATION_FILES, TASK_READONLY, checkFolder, moveOps, placeStateFileOf, placeStateMarkerOf, placeStateStore, stageDirOf, swapRoot, winRepointScript, winCheckScript, winStartScript, winStopScript, winSwapStartupScript, type MoveOps } from '../machine/runnerMove.ts';
import { RETRY_MS, RunnerPlace, VERIFY_MS, retriable, runnerPlaceMode, type MoveEntry, type PlaceState, type PlacedRunner, type RunnerRegistration } from '../machine/runnerPlace.ts';
import { runnerEnvTempDir, wantedEnv, withEnv } from '../machine/runnerEnv.ts';

/**
 * w7019 stage 2 (lothsahn, 2026-11-29: "1. Yes move it. 2. Yes can delete one file 3. Go on BEAST"): BEAST's ffu-beast in
 * C:\Users\rydin\ffu-runner, started by the scheduled task \ffu-runner and Startup\ffu-runner.cmd, re-made in
 * F:\ffw\ffu-runners\ffu-beast while idle, never mid-job, and put back by itself when anything fails.
 */

const OLD = 'C:\\Users\\rydin\\ffu-runner';
const NEW = 'F:\\ffw\\ffu-runners\\ffu-beast';
const FFU: RunnerRegistration = { agentName: 'ffu-beast', poolName: 'ffu-machines', gitHubUrl: 'https://github.com/Final-Factory' };

interface L {
  pid: number;
  root: string;
  busy: boolean;
}

/** A machine with listeners the fake operations start and end, a clock the sleeps move, and the steps taken. */
const IDLE_LOG = '[2026-11-29 10:00:00Z INFO Runner] WRITE LINE: 2026-11-29 10:00:00Z: Listening for Jobs';

function world(
  o: {
    busy?: boolean;
    newComesUp?: boolean;
    jobDuringCopy?: boolean;
    jobAtStop?: boolean;
    copyFails?: boolean;
    checkFails?: boolean;
    diag?: string;
    exists?: (p: string) => boolean;
    state?: PlaceState;
    listeners?: { pid: number; root: string; busy?: boolean }[];
    never?: string;
  } = {},
) {
  let now = 1_000_000;
  let pid = 100;
  let listeners: L[] = (o.listeners ?? [{ pid: 7, root: OLD }]).map((l) => ({ ...l, busy: l.busy ?? !!o.busy }));
  let state: PlaceState | undefined = o.state;
  const steps: string[] = [];
  const lines: string[] = [];
  const ops: MoveOps = {
    check: async () => {
      if (o.checkFails) throw new Error('2 scheduled tasks start it');
    },
    copy: async (_r, to) => {
      steps.push(`copy ${to}`);
      if (o.copyFails) throw new Error('EPERM');
      if (o.jobDuringCopy) listeners = listeners.map((l) => ({ ...l, busy: true }));
    },
    discard: async (to) => void steps.push(`discard ${to}`),
    keepFailed: async (to) => (steps.push(`keep ${to}`), `${to}.failed`),
    repoint: async (_r, from, to) => (steps.push(`repoint ${from} -> ${to}`), 'scheduled task ffu-runner'),
    stop: async (_r, p) => {
      if (o.jobAtStop) throw new JobRunning(`a job runs under listener pid ${p}`);
      steps.push(`stop ${p}`);
      listeners = listeners.filter((l) => l.pid !== p);
    },
    start: async (_r, root) => {
      steps.push(`start ${root}`);
      if (root === OLD || o.newComesUp !== false) listeners.push({ pid: ++pid, root, busy: false });
      return 'scheduled task ffu-runner';
    },
    swapOldStart: async (_r, from) => (steps.push(`swap startup ${from}`), 'C:\\Users\\rydin\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\ffu-runner.cmd'),
  };
  const census = async (): Promise<RunnerCensus> => ({ listeners: listeners.map((l) => ({ ...l })), workers: [], leftovers: [] });
  let mode: 'warn' | 'move' | 'off' = 'move';
  const place = new RunnerPlace({
    platform: 'win32',
    workerRoot: 'F:\\ffw',
    runners: async () => [{ name: 'ffu-runner', root: OLD } satisfies PlacedRunner],
    owns: () => true,
    registration: () => FFU,
    exists: o.exists ?? (() => false),
    log: (l) => lines.push(l),
    mode: () => mode,
    never: () => o.never,
    move: {
      ops,
      census,
      diag: () => ('diag' in o ? o.diag : IDLE_LOG),
      paused: () => new Set(),
      held: () => false,
      opsRunner: () => false,
      restarting: () => false,
      // OLD names a profile folder: never probe it on this disk (w7343)
      service: () => false,
      workFolder: () => undefined,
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
  return {
    place,
    steps,
    lines,
    state: () => state,
    setMode: (m: typeof mode) => (mode = m),
    listeners: () => listeners,
    setBusy: (root: string, busy: boolean) => (listeners = listeners.map((l) => (l.root === root ? { ...l, busy } : l))),
    later: (ms: number) => (now += ms),
  };
}

const entry = (phase: MoveEntry['phase'], why?: string): PlaceState => ({ moves: [{ name: 'ffu-runner', from: OLD, to: NEW, phase, at: 1, ...(why ? { why } : {}) }] });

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

test('an idle runner is copied, its task pointed at the copy, the old listener ended, the copy started and checked, its Startup file pointed at it', async () => {
  const w = world();
  await w.place.tick();
  assert.deepEqual(w.steps, [`copy ${NEW}`, `repoint ${OLD} -> ${NEW}`, 'stop 7', `start ${NEW}`, `swap startup ${OLD}`]);
  assert.equal(w.state()?.moves[0].phase, 'done');
  assert.deepEqual(w.listeners().map((l) => l.root), [NEW]);
  assert.match(w.lines.at(-1)!, new RegExp(`is re-made in .*ffu-beast and has listened there for ${VERIFY_MS / 60_000} min .*Startup.ffu-runner\\.cmd now starts it there at logon`));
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

test('a job that comes while it is copied, or just before the stop: the task points back, the copy goes, nothing is ended', async () => {
  for (const o of [{ jobDuringCopy: true }, { jobAtStop: true }]) {
    const w = world(o);
    await w.place.tick();
    assert.deepEqual(w.steps, [`copy ${NEW}`, `repoint ${OLD} -> ${NEW}`, `repoint ${NEW} -> ${OLD}`, `discard ${NEW}`]);
    assert.deepEqual(w.state()?.moves, []);
    assert.deepEqual(w.listeners().map((l) => l.pid), [7]);
  }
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

// w7203: BEAST's move at 00:52:20Z, as its state file holds it
const DENIED = `pointing its start at ${NEW} failed: Set-ScheduledTask : Access is denied. (Exception from HRESULT: 0x80070005 (E_ACCESSDENIED))`;

test('retriable: only a Windows move whose task was denied, and only once', () => {
  const e = (why: string, retried?: boolean): MoveEntry => ({ name: 'ffu-runner', from: OLD, to: NEW, phase: 'failed', at: 1, why, ...(retried ? { retried } : {}) });
  assert.equal(retriable(e(DENIED), 'win32'), true);
  assert.equal(retriable(e(DENIED, true), 'win32'), false);
  assert.equal(retriable(e(DENIED), 'linux'), false);
  assert.equal(retriable(e('the copy in F: was not up'), 'win32'), false);
  assert.equal(retriable(e(`pointing its start at ${NEW} failed: 2 scheduled tasks start it`), 'win32'), false);
});

test('w7203: a move failed on a denied task waits while the check still refuses, then is tried once more, and a second failure stays', async () => {
  // still read-only: the check refuses, nothing is copied, the failed entry stays
  const ro = world({ checkFails: true, state: entry('failed', DENIED) });
  await ro.place.tick();
  assert.deepEqual(ro.steps, []);
  assert.equal(ro.state()?.moves[0].phase, 'failed');
  // the task can be changed now: moved, its old entry replaced
  const w = world({ state: entry('failed', DENIED) });
  await w.place.tick();
  assert.deepEqual(w.steps, [`copy ${NEW}`, `repoint ${OLD} -> ${NEW}`, 'stop 7', `start ${NEW}`, `swap startup ${OLD}`]);
  assert.deepEqual(w.state()?.moves.map((m) => [m.phase, m.retried]), [['done', true]]);
  assert.ok(w.lines.some((l) => /failed before .*Access is denied.*tried once more/.test(l)));
  // tried once more and failed again: never a third time
  const again = world({ newComesUp: false, state: entry('failed', DENIED) });
  await again.place.tick();
  assert.deepEqual(again.state()?.moves.map((m) => [m.phase, m.retried]), [['failed', true]]);
  again.steps.length = 0;
  await again.place.tick();
  assert.deepEqual(again.steps, []);
  // the retry undone for a job during its copy drops its entry, never its mark: a later denial of it is not tried again
  const undone = world({ jobDuringCopy: true, state: entry('failed', DENIED) });
  await undone.place.tick();
  assert.deepEqual(undone.state()?.moves, []);
  assert.equal(undone.state()?.retried?.length, 1);
  assert.equal(retriable({ ...entry('failed', DENIED).moves[0] }, 'win32', undone.state()?.retried), false);
  // any other failure is never tried again
  const other = world({ state: entry('failed', 'the copy in F: was not up') });
  await other.place.tick();
  assert.deepEqual(other.steps, []);
});

test('a put-back never ends a copy that runs a job: it waits for idle, and no new move starts meanwhile', async () => {
  const w = world({ listeners: [{ pid: 9, root: NEW, busy: true }], state: entry('putback', 'the copy in F: was not up') });
  await w.place.tick();
  await w.place.tick();
  assert.deepEqual(w.steps, []);
  assert.equal(w.state()?.moves[0].phase, 'putback');
  assert.equal(w.lines.filter((l) => /runs a job: ended once it is idle, never mid-job/.test(l)).length, 1);
  w.setBusy(NEW, false);
  await w.place.tick();
  assert.deepEqual(w.steps, ['stop 9', `repoint ${NEW} -> ${OLD}`, `start ${OLD}`]);
  assert.equal(w.state()?.moves[0].phase, 'failed');
});

test('a move the daemon died in, under any mode: finished when the copy listens, undone or put back when it does not', async () => {
  const up = world({ listeners: [{ pid: 9, root: NEW }], state: entry('stopping') });
  up.setMode('warn');
  await up.place.tick();
  assert.equal(up.state()?.moves[0].phase, 'done');
  assert.deepEqual(up.steps, [`swap startup ${OLD}`]);
  const down = world({ listeners: [], state: entry('stopping') });
  down.setMode('off');
  await down.place.tick();
  assert.deepEqual(down.steps, [`repoint ${NEW} -> ${OLD}`, `start ${OLD}`]);
  assert.equal(down.state()?.moves[0].phase, 'failed');
  const before = world({ state: entry('repointed') });
  before.setMode('off');
  await before.place.tick();
  assert.deepEqual(before.steps, [`repoint ${NEW} -> ${OLD}`, `discard ${NEW}`]);
  assert.deepEqual(before.state()?.moves, []);
  const copying = world({ state: entry('copying') });
  await copying.place.tick();
  assert.deepEqual(copying.steps.slice(0, 1), [`discard ${NEW}`]);
});

test('a move undone for a job, or a copy that failed, is tried again after RETRY_MS, not at the next look', async () => {
  const w = world({ jobDuringCopy: true });
  await w.place.tick();
  w.setBusy(OLD, false);
  w.steps.length = 0;
  await w.place.tick();
  assert.deepEqual(w.steps, []);
  w.later(RETRY_MS);
  await w.place.tick();
  assert.equal(w.steps[0], `copy ${NEW}`);
  const f = world({ copyFails: true });
  await f.place.tick();
  assert.deepEqual([f.steps, f.state()?.moves], [[`copy ${NEW}`, `discard ${NEW}`], []]);
  assert.match(f.lines.at(-1)!, /copying it to .* failed: EPERM; left running where it is, tried again in 30 min/);
});

test('nothing is copied when its start could not be pointed back, or its log cannot be read', async () => {
  const c = world({ checkFails: true });
  await c.place.tick();
  await c.place.tick();
  assert.deepEqual(c.steps, []);
  assert.equal(c.lines.filter((l) => /cannot be pointed at .* and back \(2 scheduled tasks start it\): not moved by this/.test(l)).length, 1);
  const d = world({ diag: undefined });
  await d.place.tick();
  assert.deepEqual(d.steps, []);
  assert.ok(d.lines.some((l) => /busy: moved once it is idle, never mid-job/.test(l)));
});

test('a moved runner that no listener runs for at two looks in a row is started from its copy, under any mode', async () => {
  const w = world({ listeners: [], exists: (p) => p === NEW, state: entry('done') });
  w.setMode('off');
  await w.place.tick();
  assert.deepEqual(w.steps, []);
  await w.place.tick();
  assert.deepEqual(w.steps, [`start ${NEW}`]);
  assert.match(w.lines.at(-1)!, /no listener ran for it at two looks in a row: started there/);
  w.steps.length = 0;
  await w.place.tick();
  await w.place.tick();
  assert.deepEqual(w.steps, []);
});

test('w8413: a machine that runs no CI runner carries on no move: a moved runner with no listener is never started, under any mode', async () => {
  const w = world({ listeners: [], exists: (p) => p === NEW, state: entry('done'), never: 'LothLaptop takes no build or test work' });
  for (const m of ['move', 'warn', 'off'] as const) {
    w.setMode(m);
    await w.place.tick();
    await w.place.tick();
  }
  assert.deepEqual(w.steps, []);
  const p = world({ listeners: [], exists: (x) => x === NEW || x === OLD, state: entry('putback'), never: 'no' });
  await p.place.tick();
  await p.place.tick();
  assert.deepEqual(p.steps, []);
});

test('a verified move whose old folder runs again (a reboot before its Startup file was pointed) is put back, not finished', async () => {
  const w = world({ listeners: [{ pid: 7, root: OLD }], state: entry('verified') });
  await w.place.tick();
  assert.deepEqual(w.steps, [`repoint ${NEW} -> ${OLD}`]);
  assert.equal(w.state()?.moves[0].phase, 'failed');
});

test('swapRoot replaces whole paths only (Windows: any case)', () => {
  assert.equal(swapRoot('cd /d c:\\users\\rydin\\ffu-runner && run.cmd', OLD, NEW, 'win32'), `cd /d ${NEW} && run.cmd`);
  assert.equal(swapRoot(`${OLD}-2\\run.cmd`, OLD, NEW, 'win32'), `${OLD}-2\\run.cmd`);
  assert.equal(swapRoot('WorkingDirectory=/home/b/ffu-runner\nExecStart=/home/b/ffu-runner/run.sh', '/home/b/ffu-runner', '/home/b/ffw/ffu-runners/ffu-b', 'linux'), 'WorkingDirectory=/home/b/ffw/ffu-runners/ffu-b\nExecStart=/home/b/ffw/ffu-runners/ffu-b/run.sh');
  assert.equal(swapRoot('/x/home/b/ffu-runner', '/home/b/ffu-runner', '/n', 'linux'), '/x/home/b/ffu-runner');
});

test('the scripts take only plain folder paths; the stop refuses while a job runs; no task is stopped blind', () => {
  const KEEP = 'F:\\ffw\\tmp\\runner-place';
  assert.throws(() => winRepointScript("C:\\x'; Remove-Item C:\\", NEW, KEEP));
  assert.throws(() => winStartScript('\\\\server\\share'));
  assert.throws(() => checkFolder('/Users/a/<x>', 'darwin'));
  assert.equal(checkFolder('/home/b/ffu-runner/', 'linux'), '/home/b/ffu-runner');
  const re = winRepointScript(OLD, NEW, KEEP);
  assert.match(re, /Set-ScheduledTask -InputObject \$t -ErrorAction Stop/);
  assert.ok(re.indexOf('Export-ScheduledTask') < re.indexOf('Set-ScheduledTask'));
  assert.match(re, /Settings\.Priority = 4/);
  assert.match(re, /Get-ScheduledTask -ErrorAction SilentlyContinue/);
  assert.match(winCheckScript(OLD, NEW), /starts \$to already"\); exit 3/);
  assert.match(re, /\$t\.Count -ne 1/);
  assert.match(re, /ExecutionTimeLimit = 'PT0S'/);
  assert.match(re, /if \(\$t\.Count -eq 0\) \{ \$d = @\(& \$starts \$to\)/);
  assert.doesNotMatch(winStartScript(NEW), /Stop-ScheduledTask/);
  assert.match(winStartScript(NEW), /exit 5/);
  const stop = winStopScript(7, OLD);
  assert.match(stop, /ParentProcessId=7/);
  // compiled first, then the worker and log checks, then the end
  assert.ok(stop.indexOf('Add-Type') < stop.indexOf('Runner.Worker.exe'));
  assert.ok(stop.indexOf('Runner.Worker.exe') < stop.indexOf('Running job: '));
  assert.ok(stop.indexOf('Running job: ') < stop.indexOf('[FFRelaunch]::Run(7)'));
  assert.match(stop, /ffu-runner\\_diag' -Filter 'Runner_\*\.log'/);
  const sw = winSwapStartupScript(OLD, NEW, 'F:\\ffw\\tmp\\runner-place');
  assert.match(sw, /\.orig'\)/);
  assert.match(sw, /Move-Item -LiteralPath \(\$f \+ '\.ff-tmp'\) -Destination \$f -Force/);
  assert.match(sw, /GetFolderPath\('Startup'\)\) \(\$t\[0\]\.TaskName \+ '\.cmd'\)/);
});

test('a copy whose Medium label cannot be set is removed before anything starts it there (w7229)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w7229-move-'));
  const plat = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
  try {
    const from = path.join(base, 'old');
    const wr = path.join(base, 'ffw');
    const to = path.join(wr, 'ffu-runners', 'ffu-x');
    fs.mkdirSync(path.join(from, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(from, 'bin', 'Runner.Listener'), 'x');
    const seen: string[] = [];
    const ops = moveOps({ platform: plat, workerRoot: wr, uid: 0, exec: async () => '', mediumFor: async (t) => { seen.push(t); throw new Error('still labelled Low'); } });
    await assert.rejects(ops.copy({ name: 'ffu-x', root: from }, to), /still labelled Low/);
    assert.deepEqual(seen, [to]);
    assert.equal(fs.existsSync(to), false);
    assert.ok(fs.existsSync(path.join(from, 'bin', 'Runner.Listener')), 'the runner where it was is untouched');
    // a staging folder that reads Low: nothing is copied there at all
    const stages: string[] = [];
    const refused = moveOps({ platform: plat, workerRoot: wr, uid: 0, exec: async () => '', stageCheck: async (d) => { stages.push(d); throw new Error('the staging folder is labelled Low'); } });
    await assert.rejects(refused.copy({ name: 'ffu-x', root: from }, to), /labelled Low/);
    assert.deepEqual(stages, [stageDirOf(wr)]);
    assert.deepEqual([fs.existsSync(to), fs.readdirSync(stageDirOf(wr))], [false, []]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the move state file is kept where no worker writes, and one left in <root>/tmp is read once and moved (w7241)', () => {
  const wr = fs.mkdtempSync(path.join(os.tmpdir(), 'w7241-state-'));
  try {
    const said: string[] = [];
    const store = placeStateStore<{ step: string }>(wr, (l) => said.push(l));
    const old = path.join(wr, 'tmp', 'runner-place.json');
    assert.equal(store.file, path.join(wr, 'tmp-daemon', 'runner-place.json'));
    assert.equal(placeStateFileOf(wr), store.file);
    // a move under way when the daemon updates: the old file is read once, written to the new place and removed
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, JSON.stringify({ step: 'repointed' }));
    assert.deepEqual(store.read(), { step: 'repointed' });
    assert.deepEqual([fs.existsSync(old), JSON.parse(fs.readFileSync(store.file, 'utf8'))], [false, { step: 'repointed' }]);
    assert.equal(said.length, 1);
    assert.match(said[0], /state file moved .*w7241/);
    // an old file that turns up again is never read once the new one is there
    fs.writeFileSync(old, JSON.stringify({ step: 'planted' }));
    assert.deepEqual(store.read(), { step: 'repointed' });
    // the new file gone (a finished move, the clean-up): the old place is still never read, the marker closes it
    fs.rmSync(store.file);
    assert.equal(fs.existsSync(placeStateMarkerOf(wr)), true);
    assert.equal(store.read(), undefined);
    store.write({ step: 'copied' });
    assert.deepEqual(store.read(), { step: 'copied' });
    assert.equal(JSON.parse(fs.readFileSync(old, 'utf8')).step, 'planted', 'a write goes to tmp-daemon only');
  } finally {
    fs.rmSync(wr, { recursive: true, force: true });
  }
});

test('the old state file is looked at once per machine: never again after a first read found none (w7241 review)', () => {
  const wr = fs.mkdtempSync(path.join(os.tmpdir(), 'w7241-once-'));
  try {
    const store = placeStateStore<{ step: string }>(wr);
    const old = path.join(wr, 'tmp', 'runner-place.json');
    // a machine that never moved a runner: the first read finds nothing and leaves the marker
    assert.equal(store.read(), undefined);
    assert.equal(fs.existsSync(placeStateMarkerOf(wr)), true);
    // a Low worker plants a put-back entry in the old place afterwards: never read
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, JSON.stringify({ step: 'planted' }));
    assert.equal(store.read(), undefined);
    assert.equal(placeStateStore<{ step: string }>(wr).read(), undefined, 'a fresh store (a daemon restart) too');
    // an old file that does not parse on the first look: no move, left where it is, and closed for good
    const wr2 = path.join(wr, 'b');
    fs.mkdirSync(path.join(wr2, 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(wr2, 'tmp', 'runner-place.json'), '{not json');
    const s2 = placeStateStore<{ step: string }>(wr2);
    assert.equal(s2.read(), undefined);
    assert.equal(fs.existsSync(path.join(wr2, 'tmp', 'runner-place.json')), true);
    fs.writeFileSync(path.join(wr2, 'tmp', 'runner-place.json'), JSON.stringify({ step: 'planted' }));
    assert.equal(s2.read(), undefined);
  } finally {
    fs.rmSync(wr, { recursive: true, force: true });
  }
});

test('kept originals go where no worker writes; put-back copies stay in <root>/tmp (w7241)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w7241-keep-'));
  try {
    const wr = path.join(base, 'ffw');
    // Linux: the unit file's original
    const unit = path.join(base, 'ffu-x.service');
    fs.writeFileSync(unit, 'ExecStart=/home/u/runner/run.sh\n');
    const ran: string[] = [];
    const lin = moveOps({ platform: 'linux', workerRoot: wr, uid: 1000, exec: async (c, a) => { ran.push([c, ...a].join(' ')); return ''; } });
    const r = { name: 'ffu-x', root: '/home/u/runner', unitFile: unit } as Parameters<MoveOps['repoint']>[0];
    await lin.repoint(r, '/home/u/runner', '/ffw/ffu-runners/ffu-x');
    assert.equal(fs.readFileSync(path.join(stageDirOf(wr), 'ffu-x.service.orig'), 'utf8'), 'ExecStart=/home/u/runner/run.sh\n');
    assert.equal(fs.existsSync(path.join(wr, 'tmp', 'runner-place', 'ffu-x.service.orig')), false);
    assert.match(fs.readFileSync(unit, 'utf8'), /\/ffw\/ffu-runners\/ffu-x\/run\.sh/);
    assert.deepEqual(ran, ['systemctl --user daemon-reload']);
    // a failed copy: kept in <root>/tmp/runner-place, its registration files removed
    const to = path.join(wr, 'ffu-runners', 'ffu-x');
    fs.mkdirSync(to, { recursive: true });
    fs.writeFileSync(path.join(to, '.runner'), '{}');
    const k = await lin.keepFailed(to);
    assert.equal(path.dirname(k), path.join(wr, 'tmp', 'runner-place'));
    assert.deepEqual([fs.existsSync(to), fs.existsSync(path.join(k, '.runner'))], [false, false]);
    // Windows: the task export and the Startup file's original go to the same folder
    if (process.platform === 'win32') {
      const scripts: string[] = [];
      const win = moveOps({ platform: 'win32', workerRoot: wr, uid: 0, exec: async (_c, a) => (scripts.push(a[a.length - 1]), 'ffu-runner') });
      await win.repoint(r, 'C:\\Users\\u\\ffu-runner', path.join(wr, 'ffu-runners', 'ffu-x'));
      await win.swapOldStart!(r, 'C:\\Users\\u\\ffu-runner', path.join(wr, 'ffu-runners', 'ffu-x'));
      assert.equal(scripts.length, 2);
      for (const s of scripts) {
        assert.ok(s.includes(stageDirOf(wr)), 'kept in tmp-daemon');
        assert.ok(!s.includes(path.join(wr, 'tmp', 'runner-place')), 'nothing kept in tmp');
      }
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the copy leaves the job, log and temp folders, points .env at the new folder, makes its temp folder after the rename', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w7019-move-'));
  const plat = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
  try {
    const from = path.join(base, 'old');
    const wr = path.join(base, 'ffw');
    const to = path.join(wr, 'ffu-runners', 'ffu-x');
    for (const d of ['_work/r', '_diag', '_tmp', 'bin', 'bench-hook']) fs.mkdirSync(path.join(from, d), { recursive: true });
    for (const f of REGISTRATION_FILES) fs.writeFileSync(path.join(from, f), '{}');
    fs.writeFileSync(path.join(from, 'bin', 'Runner.Listener'), 'x');
    fs.writeFileSync(path.join(from, '_work', 'r', 'big'), 'x');
    const sep = path.sep;
    fs.writeFileSync(path.join(from, '.env'), `HOOK=${from}${sep}bench-hook${sep}h.sh\nOTHER=/elsewhere\n`);
    // the daemon's own wiring (machine/daemon.ts): the copy's .env gets its temp folder, made after the rename
    const tmpOf = (t: string) => runnerEnvTempDir(t, wr, plat === 'win32' ? 'win32' : 'darwin')!;
    const ops = moveOps({
      platform: plat,
      workerRoot: wr,
      uid: 0,
      exec: async () => '',
      envFor: (t, text) => withEnv(text, wantedEnv(tmpOf(t), plat === 'win32' ? 'win32' : 'darwin'), plat === 'win32' ? 'win32' : 'darwin'),
      dirsFor: (t) => [tmpOf(t)],
    });
    await ops.copy({ name: 'ffu-x', root: from }, to);
    assert.deepEqual(fs.readdirSync(to).sort(), ['.credentials', '.credentials_migrated', '.credentials_rsaparams', '.env', '.runner', '.runner_migrated', '_tmp', 'bench-hook', 'bin']);
    const env = fs.readFileSync(path.join(to, '.env'), 'utf8');
    assert.ok(env.includes(`HOOK=${to}${sep}bench-hook${sep}h.sh`), env);
    assert.ok(env.includes(`TMPDIR=${tmpOf(to)}`), env);
    assert.equal(fs.readFileSync(path.join(from, '.env'), 'utf8'), `HOOK=${from}${sep}bench-hook${sep}h.sh\nOTHER=/elsewhere\n`);
    assert.equal(fs.existsSync(path.join(wr, 'tmp-daemon', 'runner-place', 'ffu-x.copy')), false);
    // w7229: staged in the daemon's own temp folder, never in <root>/tmp, which workers write
    assert.equal(stageDirOf(wr), path.join(wr, 'tmp-daemon', 'runner-place'));
    assert.equal(fs.existsSync(path.join(wr, 'tmp', 'runner-place', 'ffu-x.copy')), false);
    await assert.rejects(ops.copy({ name: 'ffu-x', root: from }, to), /already exists/);
    // a put-back copy kept for a look has no registration to run a second listener from
    const kept = await ops.keepFailed(to);
    assert.equal(fs.existsSync(to), false);
    assert.deepEqual(REGISTRATION_FILES.filter((f) => fs.existsSync(path.join(kept, f))), []);
    assert.ok(fs.existsSync(path.join(kept, 'bin', 'Runner.Listener')));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// w7019: on BEAST, Windows PowerShell 5.1 unwrapped the one task found (`$t = & $starts $from`) into one CimInstance
// whose .Count was not 1, so the check refused (exit 3). Run the scripts under powershell.exe 5.1 with
// one fake task (a function named Get-ScheduledTask shadows the cmdlet).
const PS51 = 'powershell.exe';
test('PowerShell 5.1: one task that starts the old folder passes the check and the repoint finds it', { skip: process.platform !== 'win32' }, async (t) => {
  const { spawnSync } = await import('node:child_process');
  const v = spawnSync(PS51, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
  if (v.status !== 0 || v.stdout.trim() !== '5') return t.skip('no Windows PowerShell 5.1 here');
  const KEEP = 'F:\\ffw\\tmp\\runner-place';
  // exactly one task, as on BEAST: Get-ScheduledTask's pipeline output of one object
  const task = `function Get-ScheduledTask { [pscustomobject]@{ TaskName = 'ffu-runner'; TaskPath = '\\'; Actions = @([pscustomobject]@{ Execute = '${OLD}\\run.cmd'; Arguments = ''; WorkingDirectory = '${OLD}' }) } }`;
  // w7203: its security descriptor, as the Task Scheduler's COM API gives it; the current user (never BA: CI runs elevated)
  const me = '$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)';
  const sddl = (dacl: string) => `function Get-FfwTaskSddl($task) { "D:${dacl}" }`;
  const fake = `${task}\n${sddl(`(A;;FA;;;SY)(A;;FA;;;${me})`)}`;
  // passed as the daemon passes it (moveOps' ps: one -Command argument)
  const run = (script: string, f = fake) => spawnSync(PS51, ['-NoProfile', '-NonInteractive', '-Command', `${f}\n${script}`], { encoding: 'utf8', windowsHide: true });
  const check = run(winCheckScript(OLD, NEW));
  assert.equal(check.status, 0, check.stderr);
  // w7203: as on BEAST, a task its user only reads (registered elevated) is refused before anything is copied, and so is one
  // that denies it write (any write bit) or gives it only part of write; a generic write alone is enough
  const gw = run(winCheckScript(OLD, NEW), `${task}\n${sddl(`(A;;GW;;;${me})`)}`);
  assert.equal(gw.status, 0, gw.stderr);
  for (const dacl of [`(A;;FA;;;SY)(A;;FR;;;${me})`, `(A;;FA;;;SY)(D;;GW;;;${me})(A;;FA;;;${me})`, `(D;;0x2;;;${me})(A;;FA;;;${me})`, `(A;;0x2;;;${me})`]) {
    const ro = run(winCheckScript(OLD, NEW), `${task}\n${sddl(dacl)}`);
    assert.equal(ro.status, 4, `${dacl}: ${ro.stderr}`);
    assert.match(ro.stderr, new RegExp(`^${TASK_READONLY}: scheduled task \\\\ffu-runner does not let .* change it .*grant-runner-task\\.ps1 -Task ffu-runner`));
  }
  // already pointed: none starts the old folder, the one task starting the new folder is named
  const done = run(winRepointScript('C:\\Users\\rydin\\other', OLD, KEEP));
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stdout.trim(), 'ffu-runner');
  const swapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7019-ps51-'));
  try {
    fs.writeFileSync(path.join(swapDir, 'ffu-runner.cmd'), `@start "" /d "${NEW}" conhost.exe --headless cmd.exe /c "${OLD}\\run.cmd"\r\n`);
    const keep = path.join(swapDir, 'keep');
    fs.mkdirSync(keep);
    // the task starts OLD, so the Startup file is found by its task's name
    const swap = run(winSwapStartupScript(OLD, NEW, keep, swapDir));
    assert.equal(swap.status, 0, swap.stderr);
    assert.equal(swap.stdout.trim(), path.join(swapDir, 'ffu-runner.cmd'), swap.stderr);
    assert.match(fs.readFileSync(path.join(swapDir, 'ffu-runner.cmd'), 'utf8'), /cmd\.exe \/c "F:\\ffw\\ffu-runners\\ffu-beast\\run\.cmd"/);
  } finally {
    fs.rmSync(swapDir, { recursive: true, force: true });
  }
});

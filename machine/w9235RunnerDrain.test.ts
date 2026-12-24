import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sendSignal } from './benchRunners.ts';
import { jobEnded, LoadGate, PAUSED_LOOK_MS, type LoadGateDeps, type LoadGateState } from './loadRunners.ts';
import { followListenerLog, WinSuspender } from './runnerDrain.ts';
import type { Proc } from './unity.ts';
import { runnerHoldReportOf, runnerHoldText } from '../shared/runnerHold.ts';

/**
 * w9235: LothLaptop was paused at 04:53:40Z on 2026-12-24 and ffu-lothlaptop-3 took three more jobs, each 1-2 s after the
 * last. A pause lets the running job finish, then the runner takes none until the unpause.
 */

const R = '/w/ffu-runners';
const T0 = Date.parse('2026-12-24T04:53:40Z');
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const said = (ms: number, who: string, text: string) => `[${stamp(ms)}Z INFO ${who}] ${text}\n`;
const taken = (ms: number, id: string) => said(ms, 'BrokerMessageListener', `Acknowledging runner request '${id}'.`) + said(ms, 'Terminal', `WRITE LINE: ${stamp(ms)}Z: Running job: ${id}`);
const ended = (ms: number, id: string) => said(ms, 'Terminal', `WRITE LINE: ${stamp(ms)}Z: Job ${id} completed with result: Succeeded`);

function machine(names: string[], o: { state?: LoadGateState; follow?: boolean; off?: string[] } = {}) {
  const pid = (n: string) => 4100 + names.indexOf(n) + 1;
  const s = {
    now: T0,
    paused: false,
    off: new Set(o.off ?? []),
    logs: new Map(names.map((n) => [n, taken(T0 - 7_200_000, 'old') + ended(T0 - 3_600_000, 'old')])),
    busy: new Set<string>(),
    stopped: new Set<string>(),
    calls: [] as string[],
    listings: 0,
    log: [] as string[],
    file: o.state,
    onSuspend: undefined as ((n: string) => void) | undefined,
    fail: false,
    looking: undefined as (() => void) | undefined,
    draining: [] as boolean[],
  };
  const name = (root: string) => root.split('/').pop()!;
  const procs = async () => {
    s.listings++;
    return names.flatMap((n): Proc[] => [
      { pid: pid(n), ppid: 1, cmd: `${R}/${n}/bin/Runner.Listener run` },
      ...(s.busy.has(n) ? [{ pid: pid(n) + 100, ppid: pid(n), cmd: `${R}/${n}/bin/Runner.Worker spawnclient 1 2` }] : []),
    ]);
  };
  const d: LoadGateDeps = {
    settings: undefined,
    pause: () => (s.paused ? { why: 'paused by hand', since: '2026-12-24T04:53:40Z' } : undefined),
    procs,
    cpu: () => 0,
    suspend: async (p, resume) => {
      const n = names[p - 4101];
      s.calls.push(`${resume ? 'resume' : 'suspend'} ${n}`);
      if (s.fail) return 'OpenProcess failed: error 5';
      if (resume) s.stopped.delete(n);
      else {
        s.stopped.add(n);
        s.onSuspend?.(n);
      }
    },
    diag: (root) => s.logs.get(name(root)),
    opsRunner: (root) => name(root) === 'ops',
    scaledOff: (root) => s.off.has(name(root)),
    scaledAny: () => s.off.size > 0,
    ...(o.follow === false
      ? {}
      : {
          follow: (root) => {
            let seen = '';
            const tail = () => s.logs.get(name(root));
            return { grown: () => (tail() === seen ? undefined : (seen = tail()!)), tail, close: () => undefined };
          },
          every: (look) => {
            s.looking = look;
            return () => void (s.looking = undefined);
          },
        }),
    draining: (on) => s.draining.push(on),
    read: () => s.file,
    write: (st) => void (s.file = JSON.parse(JSON.stringify(st))),
    log: (t) => s.log.push(t),
    now: () => s.now,
  };
  const add = (n: string, text: string) => s.logs.set(n, s.logs.get(n)! + text);
  const start = (n: string, id: string) => {
    s.busy.add(n);
    add(n, taken(s.now, id));
  };
  const end = (n: string, id: string) => {
    s.busy.delete(n);
    add(n, ended(s.now, id));
  };
  return { s, d, start, end, gate: () => new LoadGate(d) };
}

test('w9235: a pause stops an idle runner at once, lets a running job finish, and stops that runner before its next job', async () => {
  const { s, start, end, gate } = machine(['a', 'b', 'ops']);
  start('b', 'one');
  const g = gate();
  await g.tick();
  assert.deepEqual(s.calls, [], 'not paused: nothing is touched');
  s.paused = true;
  await g.tick();
  assert.deepEqual(s.calls, ['suspend a'], 'b runs a job; the operations runner is never stopped');
  assert.equal(runnerHoldText(g.holdReport()), 'runners draining (1 busy: b; 1 stopped)');
  s.now += 300_000;
  await g.lookAtEnds();
  assert.deepEqual(s.calls, ['suspend a'], 'the job runs on');
  end('b', 'one');
  await g.lookAtEnds();
  assert.deepEqual(s.calls, ['suspend a', 'suspend b'], 'the moment its job ends, with no 10 s of idle');
  await g.tick();
  assert.equal(runnerHoldText(g.holdReport()), 'runners stopped by the pause (a, b)');
  assert.equal(s.looking, undefined, 'nothing left to watch');
  assert.deepEqual(s.draining, [true, false]);
  s.paused = false;
  await g.tick();
  assert.deepEqual(s.calls.slice(2), ['resume a', 'resume b'], 'an unpause brings both back');
  assert.equal(g.holdReport(), undefined);
  assert.ok(s.log.some((l) => /this machine was unpaused: runner .*\/b .*resumed/.test(l)));
});

test('w9235: with jobs back to back the 5 s look alone never stops a runner (the fault), and the watch does', async () => {
  const queue = async (follow: boolean) => {
    const m = machine(['a'], { follow });
    m.s.paused = true;
    const g = m.gate();
    m.start('a', 'j0');
    let jobs = 1;
    for (let sec = 0; sec < 600; sec++) {
      m.s.now += 1000;
      if (!m.s.stopped.has('a')) {
        if (sec % 60 === 58) m.end('a', `j${jobs - 1}`);
        if (sec % 60 === 59) m.start('a', `j${jobs++}`);
      }
      m.s.looking?.();
      await new Promise((r) => setImmediate(r));
      if (sec % 5 === 0) await g.tick();
    }
    return jobs;
  };
  assert.equal(await queue(false), 11, 'one new job a minute for ten minutes');
  assert.equal(await queue(true), 1, 'only the job that ran at the pause');
});

test('w9235: a runner that took its next job in the instant it was suspended runs it, and is stopped at its end', async () => {
  const { s, start, end, gate } = machine(['a']);
  start('a', 'one');
  s.paused = true;
  const g = gate();
  await g.tick();
  s.onSuspend = () => start('a', 'two');
  end('a', 'one');
  await g.lookAtEnds();
  assert.deepEqual(s.calls, ['suspend a', 'resume a']);
  assert.deepEqual(s.file!.suspended, []);
  s.onSuspend = undefined;
  await g.tick();
  await g.lookAtEnds();
  assert.equal(s.calls.length, 2, 'job two is left alone');
  end('a', 'two');
  await g.lookAtEnds();
  assert.equal(s.calls.at(-1), 'suspend a');
  assert.ok(s.stopped.has('a'));
});

test('w9235: a daemon restarted while paused keeps the stopped runners stopped and still stops the busy one', async () => {
  const { s, start, end, gate } = machine(['a', 'b']);
  start('b', 'one');
  s.paused = true;
  const first = gate();
  await first.tick();
  first.stop();
  assert.equal(s.looking, undefined);
  const g = gate();
  await g.tick();
  assert.deepEqual(s.calls, ['suspend a'], 'not suspended twice, not resumed');
  end('b', 'one');
  await g.lookAtEnds();
  assert.deepEqual([...s.stopped].sort(), ['a', 'b']);
  // unpaused while no daemon runs: the next one brings them back
  s.paused = false;
  await gate().tick();
  assert.equal(s.stopped.size, 0);
});

test('w9235: an unpause brings back the configured count: a runner ci_runners scaled down stays off', async () => {
  const { s, gate } = machine(['a', 'b'], { off: ['b'] });
  s.paused = true;
  const g = gate();
  await g.tick();
  assert.equal(s.stopped.size, 2);
  s.paused = false;
  await g.tick();
  assert.deepEqual([...s.stopped], ['b']);
  // scaled up while paused again: back at the unpause, not before
  s.paused = true;
  await g.tick();
  s.off.clear();
  await g.tick();
  assert.equal(s.stopped.size, 2);
  s.paused = false;
  await g.tick();
  assert.equal(s.stopped.size, 0);
});

test('w9235: a hold and a ci_runners scale-down stop a runner at its job\'s end too', async () => {
  const m = machine(['a', 'b'], { off: ['a'] });
  m.start('a', 'one');
  m.start('b', 'one');
  const g = m.gate();
  await g.tick();
  m.end('a', 'one');
  m.end('b', 'one');
  await g.lookAtEnds();
  assert.deepEqual([...m.s.stopped], ['a'], 'b is still wanted');
  assert.equal(m.s.file!.suspended[0].scaled, true);
  m.start('b', 'two');
  await g.setHold('lothsahn: "Hold it"');
  m.end('b', 'two');
  await g.lookAtEnds();
  assert.deepEqual([...m.s.stopped].sort(), ['a', 'b']);
  // the portal's hold lifts while the machine is paused: the pause keeps them stopped
  m.s.paused = true;
  await g.setHold(undefined);
  assert.equal(m.s.stopped.size, 2);
  assert.equal(g.holdReport()?.pause, true);
});

test('w9235: unpaused while the suspend was under way: the runner is resumed, never left stopped with no record', async () => {
  const { s, start, end, gate } = machine(['a']);
  start('a', 'one');
  s.paused = true;
  const g = gate();
  await g.tick();
  s.onSuspend = () => void (g.state().suspended = []); // what the unpause's look does meanwhile
  end('a', 'one');
  await g.lookAtEnds();
  assert.deepEqual(s.calls, ['suspend a', 'resume a']);
});

test('w9235: a suspend that fails at a job\'s end leaves no record, and the ordinary look tries again', async () => {
  const { s, start, end, gate } = machine(['a']);
  start('a', 'one');
  s.paused = true;
  const g = gate();
  await g.tick();
  s.fail = true;
  end('a', 'one');
  await g.lookAtEnds();
  assert.deepEqual(s.file!.suspended, []);
  s.fail = false;
  s.now += 15_000;
  await g.tick();
  assert.ok(s.stopped.has('a'));
});

test('w9235: a paused machine whose runners are stopped lists its processes once a minute, not every 5 s', async () => {
  const { s, gate } = machine(['a', 'b']);
  s.paused = true;
  const g = gate();
  await g.tick();
  const from = s.listings;
  for (let t = 0; t < 10 * PAUSED_LOOK_MS; t += 5_000) {
    s.now += 5_000;
    await g.tick();
  }
  assert.ok(s.listings - from >= 9 && s.listings - from <= 11, `${s.listings - from} listings in ten minutes`);
  s.paused = false;
  await g.tick();
  assert.equal(s.stopped.size, 0, 'an unpause does not wait for the minute');
});

test('w9235: only a job of GitHub\'s run service counts as ended for the watch', () => {
  assert.ok(jobEnded(taken(T0, 'x') + ended(T0 + 1000, 'x')));
  assert.equal(jobEnded(taken(T0, 'x')), undefined);
  assert.equal(jobEnded(taken(T0, 'x') + ended(T0 + 1000, 'x') + taken(T0 + 2000, 'y')), undefined);
  assert.equal(jobEnded(taken(T0, 'x') + ended(T0 + 1, 'x') + said(T0 + 2, 'Terminal', `WRITE LINE: ${stamp(T0)}Z: Running job: y`) + ended(T0 + 3, 'y')), undefined, 'y was not acknowledged: the listener still completes it');
});

test('w9235: the portal keeps the report\'s pause and says so', () => {
  const r = runnerHoldReportOf({ why: 'paused by hand', since: '', stopped: ['a'], busy: [], startOnLift: ['b'], pause: true });
  assert.ok(r);
  assert.equal(runnerHoldText(r), 'runners stopped by the pause (a); 1 start again when it is unpaused');
});

test('w9235: a real process that takes its next job 700 ms after the last is suspended between them', { timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'drain-'));
  fs.mkdirSync(path.join(root, '_diag'));
  const file = path.join(root, '_diag', 'Runner_20261224-000000-utc.log');
  fs.writeFileSync(file, '');
  const script = `
    const fs = require('fs'), now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
    const say = (who, x) => fs.appendFileSync(${JSON.stringify(file)}, '[' + now() + 'Z INFO ' + who + '] ' + x + '\\n');
    let n = 0;
    const take = () => { say('BrokerMessageListener', "Acknowledging runner request '" + ++n + "'."); setTimeout(end, 2500); };
    const end = () => { say('Terminal', 'WRITE LINE: ' + now() + 'Z: Job j' + n + ' completed with result: Succeeded'); setTimeout(take, 700); };
    take();`;
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  const win = process.platform === 'win32' ? new WinSuspender(() => undefined) : undefined;
  const suspend = async (pid: number, resume: boolean) => (win ? ((await win.call(pid, resume)) ?? 'the helper is not ready') || undefined : sendSignal(pid, resume ? 'SIGCONT' : 'SIGSTOP'));
  let paused = true;
  let state: LoadGateState | undefined;
  const g = new LoadGate({
    settings: undefined,
    pause: () => (paused ? { why: 'paused by hand', since: '' } : undefined),
    procs: async () => [
      { pid: child.pid!, ppid: 1, cmd: `${root}/bin/Runner.Listener run` },
      { pid: 999_999_1, ppid: child.pid!, cmd: `${root}/bin/Runner.Worker spawnclient 1 2` },
    ],
    cpu: () => 0,
    suspend,
    diag: () => fs.readFileSync(file, 'utf8'),
    follow: (r) => followListenerLog(r),
    every: (look) => {
      const i = setInterval(look, 50);
      return () => clearInterval(i);
    },
    draining: (on) => win?.keep(on),
    read: () => undefined,
    write: (st) => void (state = st),
    log: () => undefined,
    now: Date.now,
  });
  t.after(() => {
    g.stop();
    win?.keep(false);
    child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const jobs = () => fs.readFileSync(file, 'utf8').split('Acknowledging').length - 1;
  await g.tick();
  // a cold PowerShell may miss the first ends: each miss runs one more job
  for (const until = Date.now() + 30_000; !state?.suspended.length && Date.now() < until; ) await new Promise((r) => setTimeout(r, 100));
  assert.equal(state?.suspended.length, 1, 'suspended between two jobs');
  const at = jobs();
  await new Promise((r) => setTimeout(r, 2_000));
  assert.equal(jobs(), at, 'no job taken while suspended');
  if (process.platform !== 'win32') assert.equal(at, 1);
  paused = false;
  await g.tick();
  for (const until = Date.now() + 10_000; jobs() === at && Date.now() < until; ) await new Promise((r) => setTimeout(r, 100));
  assert.equal(jobs(), at + 1, 'and takes jobs again once unpaused');
});

test('w9235: daemon.ts gives the gate its own pause, and every runner look asks for a pause as well as a hold', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'daemon.ts'), 'utf8');
  assert.match(src, /new LoadGate\(\{[\s\S]{0,200}pause: \(\) => \{\s*const p = this\.pause\.current\(\);/);
  assert.doesNotMatch(src, /loadGate\.state\(\)\.hold|\bst\.hold\b/, 'the portal\'s hold alone would let a paused machine\'s runner be started or restarted');
  assert.match(src, /this\.pauseStop\?\.update\(p\.paused, p\.detail\);\s*this\.lookAtRunners\(\);/, 'a pause and an unpause act at once');
});

// w11614: the main daemon ends a project daemon the last one left behind, and only that one. The whole of it, with a real hung
// daemon and a worker mid-turn, is a case of server/twoPortals.test.ts (its own CI job on Windows, macOS and Linux).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { CHILDREN, ChildDaemons, childFiles, childRootOf, childrenFile, type ChildProc } from '../machine/childDaemons.ts';
import { endLeftover, lastLine, LEFTOVER, lookQuery, parseLook, readRunning, realLeftoverProcs, runningFile, whoIs, writeRunning, type LeftoverProcs, type ProcSeen, type RunningChild } from '../machine/childRunning.ts';
import type { DaemonConfig } from '../machine/daemon.ts';
import type { FromDaemon } from './machineProtocol.ts';
import { tmpDir } from './testTmp.ts';
import { fencedPs } from './testProcs.ts';

Object.assign(LEFTOVER, { SELF_MS: 60, TERM_MS: 60, KILL_MS: 5_000, LOOK_MS: 5 });

const T = Date.parse('2026-12-25T06:06:50.000Z');
const rec: RunningChild = { project: 'legal', pid: 67319, from: T + 60, to: T + 90, script: '/w/daemon/app/machine/daemon.ts', config: '/ff-legal/daemon/daemon.json' };
const its: ProcSeen = { startedAt: T, cmd: `/w/node ${rec.script} ${rec.config}` };

const until = async (what: string, cond: () => boolean) => {
  const end = Date.now() + 20_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('what each system says of a process is read: its start in UTC and its whole command line', () => {
  const posix = 'Ss   Fri Dec 25 06:06:50 2026 /w/node --a /w/my app/daemon.ts /c/é.json\n';
  for (const p of ['linux', 'darwin'] as const) {
    assert.deepEqual(parseLook(posix, p), { startedAt: T, cmd: '/w/node --a /w/my app/daemon.ts /c/é.json' });
    assert.deepEqual(parseLook('Z    Fri Dec  5 06:06:50 2026 [node] <defunct>', p), { startedAt: Date.parse('2026-12-05T06:06:50Z'), cmd: '[node] <defunct>', zombie: true });
    assert.equal(parseLook('', p), undefined);
    assert.equal(lookQuery(7, p).env.TZ, 'UTC');
  }
  assert.deepEqual(parseLook(`${T} "C:\\w\\node.exe" "D:\\my w\\daemon.ts" D:\\c.json\r\n`, 'win32'), { startedAt: T, cmd: '"C:\\w\\node.exe" "D:\\my w\\daemon.ts" D:\\c.json' });
  assert.equal(parseLook('gone\r\n', 'win32'), 'gone');
  // A command line this user may not read: not known, never "another program".
  assert.equal(parseLook(`${T} \r\n`, 'win32'), undefined);
});

test('only a process whose start and command line both fit is the recorded one', () => {
  assert.equal(whoIs(rec, its), 'same');
  assert.equal(whoIs(rec, 'gone'), 'gone');
  assert.equal(whoIs(rec, { ...its, zombie: true }), 'gone');
  assert.equal(whoIs(rec, { startedAt: T + 3_600_000, cmd: '/usr/bin/vim' }), 'other');
  assert.equal(whoIs(rec, { ...its, startedAt: T + 60_000 }), 'unsure', 'a daemon of that project, started by somebody else');
  assert.equal(whoIs(rec, { ...its, cmd: '(node)' }), 'unsure', 'a command line that could not be read');
  assert.equal(whoIs(rec, { ...its, cmd: its.cmd.replace('ff-legal', 'ff-other') }), 'unsure', "another project's daemon");
  // Linux: the clock was set after it started, and the start tick still tells.
  assert.equal(whoIs({ ...rec, mark: 'b:5' }, { ...its, startedAt: T + 3_600_000, mark: 'b:5' }), 'same');
  assert.equal(whoIs({ ...rec, mark: 'b:5' }, { ...its, mark: 'b:6' }), 'unsure');
});

/** A computer with one process, which ends on the signals in `on`. */
function computer(o: { sees?: ProcSeen | 'gone' | Error; on?: string[]; alive?: boolean } = {}) {
  const pc = { sees: o.sees ?? its, on: o.on ?? ['SIGKILL'], up: o.alive ?? true, signals: [] as string[] };
  const procs: LeftoverProcs = {
    alive: () => pc.up,
    mark: () => undefined,
    look: async () => {
      if (pc.sees instanceof Error) throw pc.sees;
      return pc.sees;
    },
    kill: (_pid, s) => {
      pc.signals.push(s);
      if (pc.on.includes(s)) pc.up = false;
    },
  };
  return { pc, procs };
}

test('a leftover is asked, then killed; another program, or one that only partly fits, is never signalled', async () => {
  const hung = computer();
  assert.equal((await endLeftover(rec, hung.procs)).ok, true);
  assert.deepEqual(hung.pc.signals, ['SIGTERM', 'SIGKILL']);

  const stopping = computer();
  setTimeout(() => (stopping.pc.up = false), 10);
  assert.equal((await endLeftover(rec, stopping.procs)).ok, true);
  assert.deepEqual(stopping.pc.signals, [], 'one already stopping is left to it');

  for (const [sees, ok] of [[{ startedAt: T + 9e6, cmd: 'vim' }, true], [{ ...its, startedAt: T + 9e6 }, false], [new Error('WMI hangs'), false]] as const) {
    const { pc, procs } = computer({ sees: sees as ProcSeen | Error });
    assert.equal((await endLeftover(rec, procs)).ok, ok);
    assert.deepEqual(pc.signals, []);
  }

  // Its pid changed hands between SIGTERM and SIGKILL.
  const reused = computer();
  const kill = reused.procs.kill;
  reused.procs.kill = (pid, s) => (kill(pid, s), void (reused.pc.sees = { startedAt: T + 9e6, cmd: 'vim' }));
  assert.equal((await endLeftover(rec, reused.procs)).ok, true);
  assert.deepEqual(reused.pc.signals, ['SIGTERM']);
});

test('this system, live: a hung process with a worker of its own is known by its record and ended alone', { timeout: 120_000 }, async (t) => {
  fencedPs(t);
  const dir = tmpDir('w11614-live é-', t);
  const script = path.join(dir, 'hung daemon.mjs');
  const config = path.join(dir, 'daemon.json');
  const said = path.join(dir, 'worker.pid');
  fs.writeFileSync(
    script,
    `import { spawn } from 'node:child_process'; import fs from 'node:fs';
const w = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 100000)'], { detached: true, stdio: 'ignore' });
process.on('SIGTERM', () => process.exit(0));
fs.writeFileSync(${JSON.stringify(said)}, String(w.pid));
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`,
  );
  const procs = realLeftoverProcs();
  const from = Date.now();
  const p = spawn(process.execPath, [script, config], { stdio: 'ignore', env: { ...process.env, NODE_V8_COVERAGE: '' } });
  const mark = procs.mark(p.pid!);
  const mine: RunningChild = { project: 'legal', pid: p.pid!, from, to: Date.now(), ...(mark ? { mark } : {}), script, config };
  let worker = 0;
  t.after(() => {
    for (const pid of [p.pid!, worker].filter(Boolean)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
  });
  await until('it hangs', () => fs.existsSync(said) && !!fs.readFileSync(said, 'utf8'));
  worker = Number(fs.readFileSync(said, 'utf8'));
  assert.equal(process.platform === 'linux', !!mark);
  assert.equal(whoIs(mine, await procs.look(mine.pid)), 'same');
  assert.equal((await endLeftover({ ...mine, from: from - 9e6, to: from - 9e6, mark: mark && 'x:1' }, procs)).ok, false);
  assert.ok(procs.alive(mine.pid), 'recorded with another start: not ended');
  const r = await endLeftover(mine, procs);
  assert.ok(r.ok, r.what);
  assert.ok(!procs.alive(mine.pid));
  assert.ok(procs.alive(worker), 'its worker runs on');
  assert.equal(await procs.look(mine.pid), 'gone');
});

/** A main daemon's children on a scratch root, their processes made up. */
function main(t: { after: (fn: () => void | Promise<void>) => void }, o: { procs: LeftoverProcs; assigned?: boolean; linked?: () => boolean }) {
  const root = path.join(tmpDir('w11614-', t), 'ffw');
  const appDir = path.join(root, 'daemon');
  fs.mkdirSync(appDir, { recursive: true });
  if (o.assigned !== false) fs.writeFileSync(childrenFile(appDir), JSON.stringify([{ project: 'legal', cap: 1, reserve: 0, assignedAt: '' }]));
  writeRunning(runningFile(appDir), [rec]);
  // As its assignment left it.
  fs.mkdirSync(path.join(childRootOf(root, 'legal'), 'secrets'), { recursive: true });
  const sent: FromDaemon[] = [];
  const log: string[] = [];
  const made: EventEmitter[] = [];
  const d = new ChildDaemons({
    cfg: { portalUrl: 'http://127.0.0.1:9', id: 'mx', token: '', root } as DaemonConfig,
    appDir,
    script: path.join(root, 'daemon', 'app', 'machine', 'daemon.ts'),
    nodeArgs: [],
    version: 'v',
    holds: () => ({}) as never,
    send: (m) => void sent.push(m),
    log: (l) => void log.push(l),
    lockSecrets: async (dir) => void fs.mkdirSync(dir, { recursive: true }),
    procs: o.procs,
    linked: o.linked,
    spawn: () => {
      const ev = new EventEmitter();
      made.push(ev);
      const end = () => void setImmediate(() => ev.emit('exit', 0, null));
      return { pid: 5000 + made.length, stdin: { end }, kill: end, once: ev.once.bind(ev) } as unknown as ChildProc;
    },
  });
  t.after(() => d.stopAll());
  return { d, appDir, root, sent, log, made, rows: () => readRunning(runningFile(appDir)) };
}

test('the new one starts only once the old one is gone, and is written down from its start to its end', async (t) => {
  const { pc, procs } = computer();
  const m = main(t, { procs });
  await m.d.start();
  assert.equal(m.made.length, 0, 'nothing is started beside it');
  await until('the new one', () => m.made.length === 1);
  assert.deepEqual(pc.signals, ['SIGTERM', 'SIGKILL']);
  const [row] = m.rows();
  assert.deepEqual([m.rows().length, row.pid, row.project, row.config], [1, 5001, 'legal', childFiles(childRootOf(m.root, 'legal')).config]);
  assert.ok(row.from <= row.to && Date.now() - row.to < 60_000);
  m.made[0].emit('exit', 1, null);
  assert.deepEqual(m.rows(), []);
});

test('one that is gone, or whose pid is another program now, holds nothing up', async (t) => {
  for (const c of [computer({ alive: false }), computer({ sees: { startedAt: T + 9e6, cmd: 'vim' } })]) {
    const m = main(t, { procs: c.procs });
    await m.d.start();
    await until('the new one', () => m.made.length === 1);
    assert.deepEqual(c.pc.signals, []);
  }
});

test('one that cannot be ended: no second one, the portal is told once it hears, and it is tried again', async (t) => {
  const was = CHILDREN.BACKOFF_MS;
  CHILDREN.BACKOFF_MS = 5;
  t.after(() => void (CHILDREN.BACKOFF_MS = was));
  const { pc, procs } = computer();
  let refuses = true;
  let linked = false;
  const kill = procs.kill;
  procs.kill = (pid, s) => {
    if (refuses) throw new Error('kill EPERM');
    kill(pid, s);
  };
  const m = main(t, { procs, linked: () => linked });
  await m.d.start();
  const tries = () => m.log.filter((l) => /could not be ended: kill EPERM/.test(l)).length;
  await until('two tries', () => tries() >= 2);
  assert.equal(m.sent.length, 0);
  linked = true;
  const n = tries();
  await until('two more', () => tries() >= n + 2);
  assert.equal(m.made.length, 0);
  assert.equal(m.sent.length, 1, 'once, not at every try');
  const [said] = m.sent;
  assert.ok(said.type === 'project_rollout' && !said.ok && /pid 67319.*could not be ended: kill EPERM.*No second one/.test(said.why ?? '') && said.why!.length < 500, JSON.stringify(said));
  refuses = false;
  await until('the new one', () => m.made.length === 1);
  assert.equal(pc.up, false);
});

test('one of a project that is not assigned here any more is ended too, and none is started', async (t) => {
  const { pc, procs } = computer();
  const m = main(t, { procs, assigned: false });
  await m.d.start();
  await until('it is ended', () => !pc.up && m.rows().length === 0);
  assert.equal(m.made.length, 0);
});

test('unassigned while the old one is being ended: it is gone before the portal hears so, and none is started', async (t) => {
  const { pc, procs } = computer();
  const m = main(t, { procs });
  await m.d.start();
  await m.d.unassign('legal');
  assert.equal(pc.up, false);
  assert.deepEqual(m.sent.map((x) => x.type), ['project_unassigned']);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(m.made.length, 0);
});

test("a daemon that cannot be written down is stopped, for the next main daemon would not know it", async (t) => {
  const m = main(t, { procs: computer({ alive: false }).procs });
  // A folder where the list's temporary file goes: no write gets through.
  fs.mkdirSync(`${runningFile(m.appDir)}.tmp`);
  await m.d.start();
  await until('its stop', () => m.log.some((l) => /daemon exited/.test(l)));
  assert.ok(m.sent.some((x) => x.type === 'project_rollout' && !x.ok && /could not be written down/.test(x.why ?? '')));
});

test("a log's last line, or none", (t) => {
  const f = path.join(tmpDir('w11614-log-', t), 'daemon.log');
  assert.equal(lastLine(f), undefined);
  fs.writeFileSync(f, `${'x'.repeat(9_000)}\none\r\ntwo\r\n`);
  assert.equal(lastLine(f), 'two');
});

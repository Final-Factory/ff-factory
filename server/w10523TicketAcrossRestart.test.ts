import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BenchProxy, RESTORE_RETRY_MS, type BenchProxyDeps } from '../machine/benchProxy.ts';
import { benchQueueDir, queueTickets, ticketNews } from '../machine/benchQueue.ts';
import { benchLockDir } from '../machine/benchLock.ts';
import { DaemonRpc, RPC_ENV, TOKEN_ENV, loadRpcKey, makeToken } from '../machine/daemonRpc.ts';
import { UnitySlots, slotRpcHandlers } from '../machine/unitySlots.ts';
import { testChildEnv } from './testChildEnv.ts';

/**
 * w10523: LothDesktop, 2026-12-23. At 12:33Z a daemon update ended, with the daemon, the helpers that held six running jobs'
 * bench tickets; the jobs ran on. At 12:48:57Z exclusive ticket t00003558 was granted beside slot4's batch Unity, whose
 * shared ticket t00003543 was one of the six. Here: a real `unity-slot run`, a test daemon whose helper is killed with it,
 * and a second daemon on the same folder.
 *
 * The queue is a stand-in with the game repo's rules (bench_queue.py `hold --keep`, `--resume`; its own tests are
 * scripts/tests/test_bench_ticket_lives_with_job.py there). FF_TEST_BENCH_QUEUE=<a bench_queue.py> runs the real one.
 */
const FAKE_QUEUE = `
const fs = require('node:fs'), path = require('node:path');
const a = process.argv.slice(2);
const opt = (n) => { const i = a.indexOf(n); return i < 0 ? undefined : a[i + 1]; };
const q = path.join(path.dirname(opt('--lock')), 'bench.queue');
const up = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
const json = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return undefined; } };
const status = opt('--status'), owner = Number(opt('--owner-pid')), mode = opt('--mode'), again = opt('--resume');
// As bench_queue.py's own replace: Windows refuses a rename over a file somebody is reading, so it is tried again for 2 s (w11713).
const put = (f, s) => {
  fs.writeFileSync(f + '.tmp', s);
  for (const end = Date.now() + 2000; ; ) {
    try { return fs.renameSync(f + '.tmp', f); } catch (e) { if (Date.now() > end) throw e; }
  }
};
const say = (s) => put(status, s);
const names = () => fs.readdirSync(q).filter((n) => /^t\\d{8}$/.test(n)).sort();
const live = (n) => {
  const i = json(path.join(q, n, 'info.json'));
  if (!i) return undefined;
  if (up(i.pid)) return i;
  return i.keep && fs.existsSync(path.join(q, n, 'granted')) && !fs.existsSync(i.keep + '.release') && up(i.owner_pid) ? i : undefined;
};
fs.mkdirSync(q, { recursive: true });
let name = again;
if (again) {
  const i = live(again);
  if (!i || fs.existsSync(path.join(q, again, 'revoked'))) { say('gave up: ' + again + ' cannot be held again'); process.exit(80); }
  const f = path.join(q, again, 'info.json');
  put(f, JSON.stringify({ ...i, pid: process.pid }));
} else {
  name = 't' + String(Number((names().pop() || 't0').slice(1)) + 1).padStart(8, '0');
  fs.mkdirSync(path.join(q, name));
  fs.writeFileSync(path.join(q, name, 'info.json'), JSON.stringify({ mode, pid: process.pid, owner_pid: owner, owner_start: '1', created: new Date().toISOString(), what: opt('--what'), session: process.env.FF_SESSION_ID, ...(a.includes('--keep') ? { keep: status } : {}) }));
}
const dir = path.join(q, name);
let granted = !!again;
if (again) say('granted ' + name + ' ' + mode + ' pid ' + process.pid); else say('waiting ' + name);
setInterval(() => {
  if (fs.existsSync(status + '.release') || !up(owner)) { fs.rmSync(dir, { recursive: true, force: true }); say('released ' + name); process.exit(0); }
  if (granted) return;
  const ahead = names().filter((n) => n < name).map(live).filter(Boolean);
  if (ahead.some((i) => mode === 'exclusive' || i.mode === 'exclusive')) return;
  granted = true;
  fs.writeFileSync(path.join(dir, 'granted'), JSON.stringify({ at: new Date().toISOString() }));
  say('granted ' + name + ' ' + mode + ' pid ' + process.pid);
}, 50);
`;
const REAL = process.env.FF_TEST_BENCH_QUEUE;
const ME = { session: 'w10523-worker', sandbox: 'slot4' };
const TIMED = { session: 'w10323-worker', sandbox: 'slot5' };

const nap = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ; await nap(50)) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`not in ${ms / 1000} s: ${what}`);
  }
}
const up = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

type T = { after: (fn: () => void | Promise<void>) => void };
function machine(t: T, script = 'RULES_VERSION = 11\n# "--place" "--keep" "--resume"\n') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w10523-'));
  const sb = path.join(root, 'sandboxes', 'slot4');
  fs.mkdirSync(path.join(sb, 'scripts', 'bench'), { recursive: true });
  fs.writeFileSync(path.join(sb, 'scripts', 'bench', 'bench_queue.py'), script);
  const fake = path.join(root, 'queue.cjs');
  fs.writeFileSync(fake, FAKE_QUEUE);
  const dir = path.join(root, 'daemon', 'bench-holds');
  const kids: ChildProcess[] = [];
  const log: string[] = [];
  let clock = 0;
  const proxy = (more: Partial<BenchProxyDeps> = {}) =>
    new BenchProxy({
      dir,
      lock: () => benchLockDir(root),
      root,
      sandboxPath: () => sb,
      alive: up,
      sessionOf: async () => undefined,
      now: () => Date.now() + clock,
      log: (l) => log.push(l),
      spawnHelper: (python, args, o) => {
        const i = args.findIndex((a) => a.endsWith('bench_queue.py'));
        const c = REAL
          ? spawn(python, [...args.slice(0, i), REAL, ...args.slice(i + 1)], { env: o.env, stdio: 'ignore', windowsHide: true })
          : spawn(process.execPath, [fake, ...args.slice(i + 1)], { env: o.env, stdio: 'ignore', windowsHide: true });
        kids.push(c);
        return { pid: c.pid, onExit: (cb) => void c.on('exit', (code) => (deaf.has(c) ? undefined : cb(code))) };
      },
      ...more,
    });
  /** Helpers whose daemon is gone: nobody hears them exit. */
  const deaf = new Set<ChildProcess>();
  /** As Stop-FFDaemon: the daemon ends and its helpers with it. */
  const killHelpers = async (heard = false) => {
    const now = [...kids];
    for (const c of now) {
      if (!heard) deaf.add(c);
      c.kill('SIGKILL');
    }
    await until('the helpers ended', () => now.every((c) => c.exitCode !== null || c.signalCode !== null));
  };
  t.after(async () => {
    await killHelpers();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const queue = benchQueueDir(benchLockDir(root));
  return { root, dir, kids, log, proxy, killHelpers, queue, skip: (ms: number) => (clock += ms) };
}
/** A job that runs on whatever happens to the daemon. */
function job(t: T): ChildProcess {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => void c.kill('SIGKILL'));
  return c;
}
const granted = (p: BenchProxy, c: typeof ME, handle: string) => until('granted', async () => ((s) => (s.kind === 'granted' ? s : undefined))(await p.state(c, { handle })));

test('w10523: a daemon restart in the middle of a unity-slot run: the run keeps its ticket, no exclusive ticket is granted beside it, and its log says so', { timeout: 120_000 }, async (t) => {
  const m = machine(t);
  const slotQueue = path.join(m.root, 'slot-queue');
  fs.mkdirSync(slotQueue);
  const key = loadRpcKey(path.join(m.root, 'key'));
  const info = path.join(m.root, 'rpc.json');
  const daemon = async () => {
    const proxy = m.proxy();
    const slots = new UnitySlots({ dir: slotQueue, platform: 'linux', procs: async () => [], alive: () => true, now: () => Date.now(), limit: () => 2, places: () => [], ramPct: () => undefined });
    const rpc = new DaemonRpc({ key, infoFile: info, handlers: { ...slotRpcHandlers(slotQueue), ...proxy.handlers() } });
    await rpc.start();
    const timer = setInterval(() => void slots.tick().catch(() => undefined), 50);
    let down = false;
    const stop = () => {
      if (down) return;
      down = true;
      clearInterval(timer);
      slots.close();
      rpc.close();
    };
    t.after(stop);
    return { proxy, stop };
  };
  const one = await daemon();
  const env: NodeJS.ProcessEnv = testChildEnv({ FF_WORKER_ROOT: m.root, FF_SESSION_ID: ME.session, FF_SANDBOX_ID: 'slot4', [RPC_ENV]: info, [TOKEN_ENV]: makeToken(key, ME) });
  delete env.FF_BENCH_TICKET;
  delete env.FF_BENCH_TICKETS;
  const finish = path.join(m.root, 'finish');
  const run = spawn(
    process.execPath,
    ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', path.join(import.meta.dirname, '..', 'machine', 'unitySlots.ts'), 'run', '--', process.execPath, '-e', `setInterval(() => require('node:fs').existsSync(${JSON.stringify(finish)}) && process.exit(0), 50)`],
    { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  t.after(() => void run.kill('SIGKILL'));
  let said = '';
  run.stderr!.on('data', (d) => (said += String(d)));
  run.stdout!.on('data', (d) => (said += String(d)));
  const held = await until('the run holds its shared ticket', () => (fs.existsSync(m.queue) ? fs.readdirSync(m.queue).find((n) => /^t\d{8}$/.test(n) && fs.existsSync(path.join(m.queue, n, 'granted'))) : undefined)).catch((e) => {
    throw new Error(`${(e as Error).message}\n${said}\n${m.log.join('\n')}`);
  });
  const since = fs.readFileSync(path.join(m.queue, held, 'granted'), 'utf8');

  one.stop();
  await m.killHelpers();
  // The gap: no helper, no daemon. The next daemon is asked for an exclusive ticket before it has restored anything.
  const two = await daemon();
  const timer = job(t);
  const ex = await two.proxy.take(TIMED, { mode: 'exclusive', reason: 'timing', what: 'timed run', ownerPid: timer.pid });
  await nap(2_500);
  assert.equal((await two.proxy.state(TIMED, { handle: ex.handle })).kind, 'waiting', 'an exclusive ticket is not granted beside the run');
  await two.proxy.restoreAll(true);

  await until('the run log names the loss and the recovery', () => /was gone at .*w10523/.test(said) && /has a new helper since .*w10523/.test(said)).catch((e) => {
    throw new Error(`${(e as Error).message}\n${said}\n${m.log.join('\n')}`);
  });
  assert.equal(run.exitCode, null, 'the run goes on');
  assert.equal(fs.readFileSync(path.join(m.queue, held, 'granted'), 'utf8'), since, 'the same ticket from the same moment: the time held counts');
  assert.equal((await two.proxy.state(TIMED, { handle: ex.handle })).kind, 'waiting');
  fs.writeFileSync(finish, '');
  await until('the run ended', () => run.exitCode !== null);
  assert.equal(run.exitCode, 0, said);
  await granted(two.proxy, TIMED, ex.handle);
});

test('w10523: a job that died with the daemon gives its ticket back: the queue goes on and nothing holds it again', { timeout: 60_000 }, async (t) => {
  const m = machine(t);
  const one = m.proxy();
  const j = job(t);
  const a = await one.take(ME, { mode: 'shared', what: 'build', ownerPid: j.pid });
  await granted(one, ME, a.handle);
  await m.killHelpers();
  j.kill('SIGKILL');
  await until('the job ended', () => j.signalCode !== null);
  const two = m.proxy();
  await two.restoreAll(true);
  const timer = job(t);
  const ex = await two.take(TIMED, { mode: 'exclusive', reason: 'timing', what: 'timed', ownerPid: timer.pid });
  await granted(two, TIMED, ex.handle);
  const s = await until('the dead job holds nothing', async () => ((x) => (x.kind === 'failed' ? x : undefined))(await two.state(ME, { handle: a.handle })));
  assert.equal(s.kind, 'failed');
});

test('w10523: a ticket revoked while no helper held it is not taken again, and its run is told it was revoked', { timeout: 60_000 }, async (t) => {
  const m = machine(t);
  const one = m.proxy();
  const a = await one.take(ME, { mode: 'shared', what: 'build', ownerPid: job(t).pid });
  const g = await granted(one, ME, a.handle);
  await m.killHelpers();
  fs.writeFileSync(path.join(m.queue, g.ticket!, 'revoked'), JSON.stringify({ at: '2026-12-23T12:40:00Z', why: 'the shared group held it 60 min' }));
  const two = m.proxy();
  const before = m.kids.length;
  await two.restoreAll(true);
  const s = await two.state(ME, { handle: a.handle });
  assert.equal(s.kind, 'failed');
  assert.match(s.line, /^revoked t\d{8} at 2026-12-23T12:40:00Z: the shared group held it 60 min/);
  assert.equal(m.kids.length, before, 'no helper was started for it');
});

test('w10523: a ticket its owner let go while no helper held it stays let go', { timeout: 60_000 }, async (t) => {
  const m = machine(t);
  const one = m.proxy();
  const a = await one.take(ME, { mode: 'shared', what: 'build', ownerPid: job(t).pid });
  await granted(one, ME, a.handle);
  await m.killHelpers();
  const two = m.proxy();
  await two.release(ME, { handle: a.handle });
  const before = m.kids.length;
  assert.equal(await two.restoreAll(true), 0);
  assert.equal(m.kids.length, before);
  const ex = await two.take(TIMED, { mode: 'exclusive', reason: 'timing', what: 'timed', ownerPid: job(t).pid });
  await granted(two, TIMED, ex.handle);
});

test('w10523: a helper that dies under a running daemon is replaced at once, one at a time, and one that keeps dying is retried with a growing wait', { timeout: 60_000 }, async (t) => {
  const m = machine(t);
  // The daemon's clock moves only here (w11787): on a busy computer the second helper took longer to start than the wait
  // between two tries (2.5 s after a recovery), so a third one was right and the count below was not.
  let now = Date.now();
  const p = m.proxy({ now: () => now });
  const a = await p.take(ME, { mode: 'shared', what: 'build', ownerPid: job(t).pid });
  const g = await granted(p, ME, a.handle);
  await m.killHelpers(true);
  await until('a second helper', () => m.kids.length === 2);
  const s = await until('the loss is over', async () => ((x) => (x.loss?.back ? x : undefined))(await p.state(ME, { handle: a.handle })));
  assert.equal(s.kind, 'granted');
  assert.equal(s.ticket, g.ticket);
  await m.killHelpers(true);
  await nap(300);
  assert.equal(m.kids.length, 2, 'not again within the wait');
  assert.equal((await p.state(ME, { handle: a.handle })).kind, 'granted', 'the queue keeps the ticket meanwhile');
  assert.equal(queueTickets(benchLockDir(m.root), up).length, 1, 'and the daemon still counts it');
  now += RESTORE_RETRY_MS[0] + 1_000;
  // The state look above asks for a helper too, and may be the one that starts it (w11807: its look at the disk is off the
  // event loop), so the helpers are counted, not who started them.
  const both = await Promise.all([p.restoreAll(), p.restoreAll()]);
  assert.ok(both[0] + both[1] <= 1, 'one helper, though asked twice');
  await until('a third helper', () => m.kids.length >= 3);
  await nap(300);
  assert.equal(m.kids.length, 3, 'one helper, though asked three times');
});

test('w10523: after a restart a helper\'s pid that another process has now does not count as the helper', { timeout: 60_000 }, async (t) => {
  const m = machine(t);
  const one = m.proxy();
  const a = await one.take(ME, { mode: 'shared', what: 'build', ownerPid: job(t).pid });
  await granted(one, ME, a.handle);
  const old = m.kids[0].pid!;
  await m.killHelpers();
  // The old pid answers again: another process has it, started a minute later.
  const two = m.proxy({ alive: (pid) => pid === old || up(pid), startedAt: async (pids) => new Map(pids.map((x) => [x, Date.now() + 60_000])) });
  assert.equal(await two.restoreAll(true), 1);
  // The same process still there, started when the record says: its helper, left alone.
  const three = m.proxy({ startedAt: async (pids) => new Map(pids.map((x) => [x, Date.now() - 1_000])) });
  assert.equal(await three.restoreAll(true), 0);
});

test('w10523: with a queue script that cannot keep a ticket the helper is asked for nothing new, and nothing is restored', { timeout: 60_000 }, async (t) => {
  if (REAL) return;
  const m = machine(t, 'RULES_VERSION = 11\n# "--place"\n');
  const one = m.proxy();
  const a = await one.take(ME, { mode: 'shared', what: 'build', ownerPid: job(t).pid });
  await granted(one, ME, a.handle);
  assert.equal('keep' in JSON.parse(fs.readFileSync(path.join(m.dir, `${a.handle}.json`), 'utf8')), false);
  await m.killHelpers();
  const two = m.proxy();
  assert.equal(await two.restoreAll(true), 0);
  assert.equal((await two.state(ME, { handle: a.handle })).kind, 'failed');
});

test('w10523: a run says each loss, recovery and final loss once, and leaves a revoke to the revoke\'s own words', () => {
  const news = ticketNews('t00003543');
  const g = { kind: 'granted' as const, ticket: 't00003543', line: 'granted t00003543 shared pid 1' };
  assert.deepEqual(news(g), []);
  assert.equal(news(g, { at: 'A' }).length, 1);
  assert.equal(news(g, { at: 'A' }).length, 0);
  assert.match(news(g, { at: 'A', back: 'B' })[0], /t00003543 has a new helper since B/);
  assert.equal(news(g, { at: 'A', back: 'B' }).length, 0);
  assert.match(news({ kind: 'failed', line: 'the helper is gone' })[0], /is lost and could not be kept: the helper is gone/);
  assert.equal(news({ kind: 'failed', line: 'the helper is gone' }).length, 0);
  assert.deepEqual(ticketNews('t1')({ kind: 'failed', line: 'revoked t1 at A: limit' }), []);
});

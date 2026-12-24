import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { benchLockDir, timedHolder } from '../machine/benchLock.ts';
import { benchQueueDir, queueTickets, type QueueTicket } from '../machine/benchQueue.ts';
import { HOOK_DIR, HookRefresh, gitBlobId } from '../machine/hookRefresh.ts';
import { UnityMemory, readClaims } from '../machine/memClaims.ts';
import { pidAlive } from '../machine/pids.ts';
import { LOOK_KEEP_MS, TicketLook } from '../machine/ticketLook.ts';
import { WinProcsHelper } from '../machine/winProcs.ts';
import { quickLook } from './fsChecks.ts';
import { startCheck } from './startChecks.ts';

/** w10397, third round: the calls that still held LothDesktop's event loop 5 s or more on 2026-12-24, and its process helper. */

function tmp(t: { after: (fn: () => void) => void }) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10397c-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return d;
}

/** Fails the test when this process, rather than a thread, touches a path below `root`. */
function noFileCallsHere(t: import('node:test').TestContext, root: string) {
  const seen: string[] = [];
  for (const name of ['readdirSync', 'readFileSync', 'existsSync', 'mkdirSync', 'writeFileSync', 'renameSync', 'lstatSync', 'openSync'] as const) {
    const real = fs[name] as (...a: unknown[]) => unknown;
    t.mock.method(fs, name, ((...a: unknown[]) => {
      if (String(a[0]).startsWith(root)) seen.push(`${name} ${String(a[0])}`);
      return real(...a);
    }) as never);
  }
  return seen;
}

function ticket(root: string, name: string, info: Record<string, unknown>) {
  const dir = path.join(benchQueueDir(benchLockDir(root)), name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ ticket: name, mode: 'exclusive', max_min: 30, created: new Date().toISOString(), ...info }));
  fs.writeFileSync(path.join(dir, 'granted'), JSON.stringify({ ts: Date.now() / 1000 }));
}

test('w10397: the bench queue read on the thread is the one read here, and the timed holder comes from it with no file call', async (t) => {
  const root = tmp(t);
  const lock = benchLockDir(root);
  ticket(root, 't00000001', { pid: process.pid, what: 'a timed run', session: 's1' });
  ticket(root, 't00000002', { pid: 2 ** 30, what: 'its helper is gone' });
  const here = queueTickets(lock, pidAlive);
  assert.deepEqual(here.map((x) => x.ticket), ['t00000001']);
  const look = new TicketLook({ read: () => quickLook('queueTickets', lock, undefined), readNow: () => queueTickets(lock, pidAlive), log: () => assert.fail('no failure') });
  const seen = noFileCallsHere(t, root);
  await look.refresh();
  assert.deepEqual(look.tickets(), here);
  assert.equal(timedHolder(root, Date.now(), pidAlive, look.tickets())?.session, 's1');
  assert.deepEqual(seen, []);
});

test("w10397: the thread judges a ticket by the daemon's boot, which it cannot know itself", async (t) => {
  const root = tmp(t);
  ticket(root, 't00000001', { pid: process.pid, created: new Date(Date.now() - 86_400_000).toISOString() });
  const lock = benchLockDir(root);
  assert.equal((await quickLook('queueTickets', lock, undefined)).length, 1);
  assert.equal((await quickLook('queueTickets', lock, Date.now())).length, 0);
});

test('w10397: before the first answer and after a failed read the look reads here; a slow read is not joined by another; one nothing refreshes is dropped', async () => {
  const one = (ticket: string) => [{ ticket } as QueueTicket];
  const log: string[] = [];
  let asks = 0;
  let now = 0;
  let answer: { ok: (v: QueueTicket[]) => void; no: (e: Error) => void } | undefined;
  const look = new TicketLook({ read: () => (asks++, new Promise((ok, no) => (answer = { ok, no }))), readNow: () => one('here'), log: (l) => log.push(l), now: () => now });
  const names = () => look.tickets().map((x) => x.ticket);
  assert.deepEqual(names(), ['here']);
  const first = look.refresh();
  await look.refresh();
  assert.equal(asks, 1);
  answer!.ok(one('thread'));
  await first;
  assert.deepEqual(names(), ['thread']);
  now += LOOK_KEEP_MS + 1;
  assert.deepEqual(names(), ['here'], 'paused: the timer is skipped');
  for (let i = 0; i < 2; i++) {
    const next = look.refresh();
    if (!i) assert.deepEqual(names(), ['thread'], 'a slow disk: the last answer, never a read here');
    answer!.no(new Error('the thread stopped'));
    await next;
    assert.deepEqual(names(), ['here']);
  }
  assert.equal(log.length, 1, 'said once');
});

test('w10397: the memory claim is written and read on the thread, and stands before others() is asked', async (t) => {
  const root = tmp(t);
  const deps = { root, pid: process.pid, stateFile: path.join(root, 'seen.json'), now: Date.now, alive: pidAlive, memOf: async () => new Map<number, number>() };
  const m = new UnityMemory({ ...deps, files: { write: (...a) => quickLook('writeClaim', ...a), read: (...a) => quickLook('readClaims', ...a) } });
  const seen = noFileCallsHere(t, root);
  await m.claim(7);
  assert.deepEqual(await m.others(), { ciGB: 0, workersGB: 0 }, 'its own is not counted');
  assert.deepEqual(seen, []);
  assert.equal(readClaims(root, { now: Date.now(), alive: pidAlive, own: 1 }).ciGB, 7);
  // refresh, then a new claim, as the timer and a look may do together: the last one stands
  void m.refresh();
  await m.claim(3);
  assert.equal(readClaims(root, { now: Date.now(), alive: pidAlive, own: 1 }).ciGB, 3);
  await m.claim(0);
  assert.equal(readClaims(root, { now: Date.now(), alive: pidAlive, own: 1 }).ciGB, 0);
});

test('w10397: a thread that fails still leaves the claims counted, and an unwritten claim is said once', async (t) => {
  const root = tmp(t);
  const log: string[] = [];
  const m = new UnityMemory({
    root, pid: 1, stateFile: path.join(root, 'seen.json'), now: Date.now, alive: pidAlive, memOf: async () => new Map(), log: (l) => log.push(l),
    files: { write: async () => { throw new Error('stopped'); }, read: async () => { throw new Error('stopped'); } },
  });
  await new UnityMemory({ root, pid: process.pid, stateFile: '', now: Date.now, alive: pidAlive, memOf: async () => new Map() }).claim(5);
  assert.equal((await m.others()).ciGB, 5);
  await m.claim(2);
  await m.claim(2);
  assert.equal(log.length, 1);
});

test("w10397: the hook refresh looks at a runner's folder on the thread, and still leaves a linked bench-hook alone", async (t) => {
  const root = tmp(t);
  const files = { 'bench_queue.py': 'old\n', 'ci_runner_hook.sh': 'old sh\n' };
  const source = { 'bench_queue.py': { text: 'new\n', earlier: new Set([gitBlobId('old\n')]) }, 'ci_runner_hook.sh': { text: 'new sh\n', earlier: new Set([gitBlobId('old sh\n')]) } };
  const elsewhere = path.join(root, 'elsewhere');
  const runners = ['r1', 'r2'].map((n) => path.join(root, n));
  for (const dir of [path.join(runners[0], HOOK_DIR), elsewhere]) {
    fs.mkdirSync(dir, { recursive: true });
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  }
  fs.mkdirSync(runners[1]);
  fs.symlinkSync(elsewhere, path.join(runners[1], HOOK_DIR), 'junction');
  const lines: string[] = [];
  const wrote: string[] = [];
  const seen = noFileCallsHere(t, root);
  await new HookRefresh({
    mode: 'enforce', root, source: async () => source, now: Date.now, log: (l) => lines.push(l),
    census: async () => ({ listeners: runners.map((r, i) => ({ pid: i + 1, root: r, busy: false })), workers: [], leftovers: [] }) as never,
    opsRunner: () => false, owns: () => true, ownershipEnforced: () => true,
    read: (f) => startCheck('sweep', 'readText', f), isLink: (d) => startCheck('sweep', 'isLink', d), insideRoot: (d, r) => startCheck('sweep', 'insideRoot', d, r),
    write: (f) => void wrote.push(f),
  }).tick();
  assert.deepEqual(seen, []);
  assert.deepEqual(wrote.sort(), Object.keys(files).map((f) => path.join(runners[0], HOOK_DIR, f)).sort());
  assert.ok(lines.some((l) => l.includes(runners[1]) && l.includes('is a link or a junction')), lines.join('\n'));
});

test('w10397: the process list gets 40 s before WMI is asked, a time-out is named as one, and slow answers are told once in ten minutes', async () => {
  let now = 0;
  let took = 0;
  let timedOut = false;
  const limits: number[] = [];
  const log: string[] = [];
  const h = new WinProcsHelper({
    now: () => now,
    log: (l) => log.push(l),
    build: async () => 'ffprocs.exe',
    run: async (_exe, _args, limit) => (limits.push(limit), (now += took), timedOut ? { code: -1, stdout: '', stderr: 'Command failed', timedOut } : { code: 0, stdout: 'x', stderr: '' }),
  });
  await new Promise((r) => setImmediate(r));
  const ask = (what: 'procs' | 'commit' = 'procs') => h.ask(what, (o) => o);
  await ask();
  await ask('commit');
  assert.deepEqual(limits, [40_000, 15_000]);
  took = 22_000;
  assert.equal(await ask(), 'x');
  assert.equal(await ask(), 'x');
  assert.equal(log.length, 1);
  assert.match(log[0], /1 answer\(s\) took over 15 s .* 22\.0 s/);
  timedOut = true;
  assert.equal(await ask(), undefined);
  assert.match(log[1], /procs failed \(no answer in 40 s\); asking WMI instead/);
});

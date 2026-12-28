import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { BenchProxy, LOOK_GAP_MS, UNASKED_MS, type BenchProxyDeps } from '../machine/benchProxy.ts';
import { RpcBenchTicket } from '../machine/benchQueue.ts';
import { benchLockDir } from '../machine/benchLock.ts';
import { DaemonRpc, RPC_ENV, TOKEN_ENV, loadRpcKey, makeToken, rpcCall } from '../machine/daemonRpc.ts';
import { testChildEnv } from './testChildEnv.ts';

/**
 * w100208: a bench/take that times out on the client while the daemon still takes the ticket. The caller never learns the
 * handle, and its process runs on (the nightly's did, for hours), so only the daemon can let the ticket go.
 *
 * The helper is a stand-in: "granted" at once, until `<status>.release`. FF_TEST_BENCH_QUEUE=<a bench_queue.py> runs the
 * game repo's real one, in this test's own queue folder.
 */
const HELPER = `
const fs = require('node:fs'), s = process.argv[process.argv.indexOf('--status') + 1];
const put = (l) => fs.writeFileSync(s, l);
put('granted t00000001 shared pid ' + process.pid);
setInterval(() => { if (fs.existsSync(s + '.release')) { put('released t00000001'); process.exit(0); } }, 20);
`;
const REAL = process.env.FF_TEST_BENCH_QUEUE;
const ME = { session: 'w100208-night', sandbox: 'slot2' };
const nap = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(what: string, f: () => boolean, ms = 20_000) {
  for (const end = Date.now() + ms; !f(); await nap(20)) if (Date.now() > end) throw new Error(`not in ${ms / 1000} s: ${what}`);
}

type T = { after: (fn: () => void | Promise<void>) => void };
async function machine(t: T) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w100208-'));
  const sb = path.join(root, 'sandboxes', 'slot2');
  fs.mkdirSync(path.join(sb, 'scripts', 'bench'), { recursive: true });
  fs.writeFileSync(path.join(sb, 'scripts', 'bench', 'bench_queue.py'), 'RULES_VERSION = 11\n# "--place" "--keep" "--resume"\n');
  const dir = path.join(root, 'daemon', 'bench-holds');
  const kids: ChildProcess[] = [];
  const log: string[] = [];
  const m = {
    root, dir, kids, log,
    clock: 0,
    /** The daemon is slow before it takes the ticket (awaiting), or its loop is held while it does (blocking). */
    slowMs: 0, blockMs: 0,
    held: () => kids.filter((c) => c.exitCode === null && c.signalCode === null).length,
    proxy: () => new BenchProxy({ ...deps }),
  };
  const deps: BenchProxyDeps = {
    dir, root,
    lock: () => benchLockDir(root),
    sandboxPath: () => sb,
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    sessionOf: async () => {
      await nap(m.slowMs);
      return ME.session;
    },
    now: () => Date.now() + m.clock,
    unaskedGraceMs: 300,
    log: (l) => log.push(l),
    spawnHelper: (python, args, o) => {
      if (m.blockMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, m.blockMs);
      const i = args.findIndex((a) => a.endsWith('bench_queue.py'));
      const c = REAL
        ? spawn(python, [...args.slice(0, i), REAL, ...args.slice(i + 1)], { env: o.env, stdio: 'ignore', windowsHide: true })
        : spawn(process.execPath, ['-e', HELPER, '--', ...args.slice(i + 1)], { env: o.env, stdio: 'ignore', windowsHide: true });
      kids.push(c);
      return { pid: c.pid, onExit: (cb) => void c.on('exit', cb) };
    },
  };
  t.after(async () => {
    for (const c of kids) c.kill('SIGKILL');
    await until('the helpers ended', () => m.held() === 0);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const proxy = m.proxy();
  const key = loadRpcKey(path.join(root, 'key'));
  const info = path.join(root, 'rpc.json');
  const rpc = new DaemonRpc({ key, infoFile: info, handlers: proxy.handlers(), log: (l) => log.push(l) });
  await rpc.start();
  t.after(() => rpc.close());
  const env: NodeJS.ProcessEnv = testChildEnv({ [RPC_ENV]: info, [TOKEN_ENV]: makeToken(key, ME) });
  const take = (ms: number) => rpcCall<{ handle: string }>('bench/take', { mode: 'shared', what: 'shared nightly battery', ownerPid: process.pid, ownerKind: 'script' }, env, ms);
  return { ...m, m, first: proxy, env, take, rpc, key, info };
}

test('w100208: the caller hung up while the daemon was still at its take: no ticket is taken', { timeout: 60_000 }, async (t) => {
  const x = await machine(t);
  x.m.slowMs = 3000;
  await assert.rejects(x.take(1000), /did not answer/);
  await until('the daemon dropped the take', () => x.log.some((l) => /hung up before it was taken/.test(l)));
  assert.equal(x.kids.length, 0);
});

test('w100208: the caller timed out, and the daemon granted the ticket all the same: it is let go, its owner still running', { timeout: 60_000 }, async (t) => {
  const x = await machine(t);
  // A held loop: the client is another process in real life, so it is one here (this one's timer would be held too).
  x.m.blockMs = 1500;
  const child = spawn(process.execPath, ['-e', `fetch(process.argv[1], { method: 'POST', headers: { authorization: 'Bearer ' + process.env.${TOKEN_ENV} }, body: process.argv[2], signal: AbortSignal.timeout(700) }).then(() => process.exit(0), () => process.exit(7))`,
    `http://127.0.0.1:${(JSON.parse(fs.readFileSync(x.env[RPC_ENV]!, 'utf8')) as { port: number }).port}/v1/bench/take`, JSON.stringify({ mode: 'shared', what: 'shared nightly battery', ownerPid: process.pid })], { env: x.env, stdio: 'ignore', windowsHide: true });
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 7, 'the client gave up');
  await until('the ticket is granted', () => fs.readdirSync(x.dir).some((n) => /^h[0-9a-f]{16}$/.test(n) && fs.readFileSync(path.join(x.dir, n), 'utf8').startsWith('granted')));
  await x.first.restoreAll();
  assert.equal(x.held(), 1, 'not before its time: a caller may still be on its way to its first ask');
  x.m.clock = UNASKED_MS + 1000;
  await x.first.restoreAll();
  await until('no ticket is held', () => x.held() === 0);
  assert.ok(x.log.some((l) => /let go: its caller never asked/.test(l)));
});

test('w100208: a ticket its caller asks about stays, however long, and across a daemon restart', { timeout: 60_000 }, async (t) => {
  const x = await machine(t);
  const ticket = await new RpcBenchTicket({ mode: 'shared', what: 'a build', env: x.env, pollMs: 50 }).take();
  t.after(() => ticket.release());
  await until('granted', () => ticket.state().kind === 'granted');
  x.m.clock = 60 * UNASKED_MS;
  await x.first.restoreAll();
  const next = x.m.proxy();
  x.m.clock *= 2;
  await next.restoreAll();
  await nap(300);
  assert.equal(x.held(), 1);
  ticket.release();
  await until('released', () => x.held() === 0);
});

test('w100208: a restart before the first ask gives the caller its time anew, then the ticket goes', { timeout: 60_000 }, async (t) => {
  const x = await machine(t);
  await x.take(10_000);
  x.m.clock = 10 * UNASKED_MS;
  const next = x.m.proxy();
  await next.restoreAll(true);
  await nap(200);
  assert.equal(x.held(), 1);
  x.m.clock += UNASKED_MS + 1000;
  await next.restoreAll();
  await until('no ticket is held', () => x.held() === 0);
});

const marker = (x: { dir: string }, h: string) => path.join(x.dir, `${h}.unasked`);

test('w11787: an ask that comes while the ticket is about to go keeps it; one that comes after hears it is gone, never "granted"', { timeout: 60_000 }, async (t) => {
  const x = await machine(t);
  const a = await x.take(10_000);
  const b = await x.take(10_000);
  await until('both granted', () => [a, b].every((k) => fs.existsSync(path.join(x.dir, k.handle))));
  x.m.clock = UNASKED_MS + 1000;
  const look = x.first.restoreAll();
  await nap(100); // within the grace
  assert.equal((await x.first.state(ME, { handle: a.handle })).kind, 'granted');
  await look;
  await assert.rejects(x.first.state(ME, { handle: b.handle }), (e: { status?: number; message: string }) => e.status === 404 && /was let go/.test(e.message));
  await until('only the asked one is held', () => x.held() === 1);
  assert.ok(!fs.existsSync(path.join(x.dir, `${a.handle}.release`)));
});

test('w11787: after a sleep or a stall of the daemon the caller has its time anew', { timeout: 60_000 }, async (t) => {
  const x = await machine(t);
  const a = await x.take(10_000);
  x.m.clock = LOOK_GAP_MS + 60 * UNASKED_MS;
  await x.first.restoreAll();
  assert.ok(!fs.existsSync(path.join(x.dir, `${a.handle}.release`)));
  x.m.clock += UNASKED_MS + 1000;
  await x.first.restoreAll();
  await until('no ticket is held', () => x.held() === 0);
});

test('w11787: "granted" is not said while the marker cannot be removed, so no later daemon drops a ticket in use', { timeout: 60_000 }, async (t) => {
  const x = await machine(t);
  const a = await x.take(10_000);
  await until('granted', () => fs.existsSync(path.join(x.dir, a.handle)));
  // A folder with something in it in the marker's place: rm without recursive fails on every OS.
  fs.rmSync(marker(x, a.handle));
  fs.mkdirSync(path.join(marker(x, a.handle), 'x'), { recursive: true });
  assert.equal((await x.first.state(ME, { handle: a.handle })).kind, 'waiting');
  x.m.clock = UNASKED_MS + 1000;
  await x.first.restoreAll();
  assert.equal(x.held(), 1, 'it was asked about');
  fs.rmSync(marker(x, a.handle), { recursive: true });
  assert.equal((await x.first.state(ME, { handle: a.handle })).kind, 'granted');
  const next = x.m.proxy();
  x.m.clock += UNASKED_MS + 1000;
  await next.restoreAll();
  assert.ok(!fs.existsSync(path.join(x.dir, `${a.handle}.release`)));
});

test('w11787: a release the daemon did not hear is asked again until it does', { timeout: 60_000 }, async (t) => {
  const x = await machine(t);
  const ticket = await new RpcBenchTicket({ mode: 'shared', what: 'a build', env: x.env, pollMs: 50 }).take();
  await until('granted', () => ticket.state().kind === 'granted');
  x.rpc.close();
  await nap(100);
  ticket.release();
  await nap(300);
  assert.equal(x.held(), 1, 'the daemon is down');
  const next = new DaemonRpc({ key: x.key, infoFile: x.info, handlers: x.m.proxy().handlers() });
  await next.start();
  t.after(() => next.close());
  await until('released', () => x.held() === 0);
});

test('w11787: a ticket released while the daemon is still at its take is let go once it has a handle', { timeout: 60_000 }, async (t) => {
  const x = await machine(t);
  x.m.slowMs = 500;
  const ticket = new RpcBenchTicket({ mode: 'shared', what: 'a build', env: { ...x.env }, pollMs: 50 });
  const took = ticket.take();
  await nap(100);
  ticket.release();
  await took;
  await until('it was taken and let go', () => x.kids.length === 1 && x.held() === 0);
});

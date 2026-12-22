/**
 * The machines heartbeat's event-loop block (w8938), measured on a synthetic portal of a real one's size. Every 20 s
 * MachineManager.heartbeat tells each connected computer which of its stopped workers a request or a check-in still waits
 * for (pushResumable): their temp folders and leftovers survive on that word. Timed as the portal runs it between two beats
 * where nothing changed, so nothing is sent. Local only: CI runs no timing tests (CONTRIBUTING.md "Performance").
 *
 *   node --import ./scripts/testEnv.ts scripts/bench-resumable.ts [--sessions 977] [--work 6400] [--machines 6]
 *     [--openWork 3000] [--keep 0] [--stalled 40] [--moved 300] [--gated 200] [--held 60] [--rounds 31]
 *   node --expose-gc --min-semi-space-size=512 --max-semi-space-size=512 --import ./scripts/testEnv.ts scripts/bench-resumable.ts --alloc 1 [...]
 *
 * --openWork: the requests not closed (the last ones of the ledger); --stalled of the closed ones are stalled; --moved
 * requests have a worker they moved off, --gated open ones a gate a second worker set, --held open ones a held check-in.
 * --keep: only the newest that many requests' workers are still sessions of the store (0: every request's); an older
 * request names workers the store dropped since.
 * The default sizes are scripts/bench-loop-blocks.ts's (the live portal of 2026-11-27: 1033 sessions, about 6400 requests,
 * 6 computers); its 3000 open requests are that script's guess for another path and far more than a portal has open, so
 * every session comes out as an owner with some twenty requests, and writing that answer out is most of what is left.
 * A shape nearer a live ledger (one computer's own record on 2026-12-09: 17 owners, 22 requests between them):
 * --work 9000 --sessions 1050 --openWork 100 --keep 1100.
 * --alloc 1 prints what one call allocates instead of the timings (the heap's growth over one call with no collection
 * in it, which is why the young generation is made that large).
 * It runs on the code before w8938 too (it looks which methods the MachineManager has): copied into a checkout of 6d212765,
 * it gave the "before" of that pull request's table.
 *
 * The portal VM's two shared vCPUs are slower than a workstation: read the numbers as a ratio.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Store } from '../server/store.ts';
import { SessionManager } from '../server/sessions.ts';
import { MachineManager } from '../server/machines.ts';
import { machineTokensFile } from '../server/machineTokens.ts';
import type { Config } from '../server/config.ts';
import type { Machine, SessionInfo, WorkItem } from '../shared/types.ts';

const arg = (k: string, d: number) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const N = arg('sessions', 977);
const W = arg('work', 6400);
const M = arg('machines', 6);
const OPEN = arg('openWork', 3000);
const KEEP = arg('keep', 0);
const STALLED = arg('stalled', 40);
const MOVED = arg('moved', 300);
const GATED = arg('gated', 200);
const HELD = arg('held', 60);
const ROUNDS = arg('rounds', 31);
const ALLOC = arg('alloc', 0) > 0;
const T = new Date(Date.now() - 86_400_000).toISOString();
const SOON = new Date(Date.now() + 3_600_000).toISOString();
const PRIORITIES = ['low', 'normal', 'normal', 'normal', 'high', 'urgent'] as const;

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'resumable-'));
const cfg = {
  dataDir: dir,
  sandboxRoot: dir,
  standingRoot: path.join(dir, '_agents'),
  repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
  defaultBase: 'origin/main',
  models: ['opus'],
  defaultModel: 'opus',
  protectedPaths: [],
  limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
  orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
  worker: { permissionMode: 'bypassPermissions', effort: 'low' },
  unity: {},
} as unknown as Config;
const store = new Store(dir);
const sid = (i: number) => `s${(i % N).toString(16).padStart(7, '0')}`;
for (let i = 0; i < N; i++) {
  store.sessions.set(sid(i), {
    id: sid(i),
    kind: 'worker',
    title: `w${6000 + (i % 400)}: a request`,
    status: i % 25 === 0 ? 'idle' : 'stopped',
    permissionMode: 'bypassPermissions',
    createdAt: T,
    lastActivityAt: T,
    turns: 12,
    costUsd: 3.21,
    pendingPermissions: [],
    machineId: `m${i % M}`,
    machineSandbox: `slot${(i >> 3) % 8}`,
    ...(i % 31 === 0 ? { wakeAt: SOON } : {}),
  } as unknown as SessionInfo);
}
for (let k = 0; k < M; k++) {
  // A few ids of sessions the store dropped since: the portal's records hold some, and every read skips them.
  const ids = [...Array.from({ length: N }, (_, i) => i).filter((i) => i % M === k).map(sid), `gone${k}a`, `gone${k}b`];
  store.machines.set(`m${k}`, { id: `m${k}`, host: `m${k}`, purpose: 'work', status: 'ready', online: true, repoPath: '/r', home: '/h', portalUrl: 'http://x', sandboxRoot: '/sb', maxSandboxes: 8, sessionIds: ids, createdAt: T, sandboxes: [] } as unknown as Machine);
}
const every = (count: number, of: number) => (count > 0 ? Math.max(1, Math.floor(of / count)) : Infinity);
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
// The requests' workers walk the sessions in steps that share no factor with their count, so every session gets its share.
let STRIDE = 7;
while (gcd(STRIDE, N) !== 1) STRIDE++;
for (let i = 0; i < W; i++) {
  const fromEnd = W - 1 - i;
  const open = fromEnd < OPEN;
  const stalled = !open && i % every(STALLED, W - OPEN) === 0;
  const created = new Date(Date.now() - 86_400_000 + i * 1000).toISOString();
  const kept = !KEEP || fromEnd < KEEP;
  const who = (k: number) => (kept ? sid(i * STRIDE + k) : `old${i.toString(16)}-${k}`);
  const a = who(0);
  const b = who(3);
  // Most requests had one worker; every sixth had a second, and --moved of them a worker they moved off.
  const moved = i % every(MOVED, W) === 0;
  const gated = open && fromEnd % every(GATED, OPEN) === 0;
  const held = open && fromEnd % every(HELD, OPEN) === 1;
  const status = open ? (gated || i % 5 === 0 ? 'blocked' : 'active') : stalled ? 'stalled' : i % 9 === 0 ? 'merged' : 'done';
  store.work.set(`w${i}`, {
    id: `w${i}`,
    title: `request ${i}`,
    brief: 'a brief',
    status,
    priority: PRIORITIES[(i * 7) % PRIORITIES.length],
    createdAt: created,
    updatedAt: created,
    keys: [`ref:${i}`],
    sessionIds: i % 6 === 0 ? [a, b] : [a],
    links: { [a]: { at: created, how: 'sent' }, ...(i % 6 === 0 ? { [b]: { at: created, how: 'sent' } } : {}) },
    ...(moved ? { movedOff: { [who(5)]: created } } : {}),
    ...(status === 'blocked' ? { blocked: { kind: 'ci', ref: 'o/r#1', what: 'CI on #1', at: created, by: gated ? `worker ${who(11)}` : `worker ${a}` } } : {}),
    ...(held ? { heldCheckIns: [{ session: a, at: SOON, note: 'look at the run' }] } : {}),
    requesters: [{ userId: 'someone', displayName: 'someone' }],
    prs: [],
    log: [],
  } as unknown as WorkItem);
}
fs.writeFileSync(machineTokensFile(dir), JSON.stringify(Object.fromEntries([...store.machines.keys()].map((k) => [k, `hash-${k}`]))), { mode: 0o600 });
const sm = new SessionManager(cfg, store);
const machines = new MachineManager(cfg, store, sm);
let sent = 0;
let bytes = 0;
// MachineManager's private parts, before w8938 (each computer's answer read the ledger itself) and since (resumableNow, from
// one read): the script runs on both, so the same rows compare them.
type Inside = {
  links: Map<string, unknown>;
  sentResumable: Map<string, string>;
  heartbeat(): void;
  dropRevoked(): void;
  pushResumable(): void;
  welcomeOf(m: Machine, sessions: { id: string; lastSeq: number }[]): { resumable: string[]; wakes: Record<string, string>; owners: Record<string, unknown> };
  resumableNow?(m: Machine, index: unknown): unknown;
  resumableOf(m: Machine): string[];
  wakesOf(m: Machine): Record<string, string>;
  ownersOfMachine(m: Machine): Record<string, unknown>;
};
const inside = machines as unknown as Inside;
for (const k of store.machines.keys()) {
  inside.links.set(k, {
    ws: {
      send: (s: string) => {
        sent++;
        bytes += s.length;
      },
      ping: () => {},
      terminate: () => {},
      close: () => {},
    },
    lastPong: Date.now(),
    since: Date.now(),
  });
}

const time = (label: string, fn: () => unknown, rounds = ROUNDS) => {
  fn();
  fn();
  const ms: number[] = [];
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now();
    fn();
    ms.push(performance.now() - t0);
  }
  ms.sort((a, b) => a - b);
  console.log(`${label.padEnd(62)} median ${ms[rounds >> 1].toFixed(2).padStart(8)} ms  max ${ms.at(-1)!.toFixed(2).padStart(8)} ms`);
};
const all = [...store.machines.values()];
const open = [...store.work.values()].filter((w) => !['done', 'merged', 'rejected', 'cancelled', 'stalled'].includes(w.status)).length;
console.log(`synthetic portal: ${N} sessions, ${W} requests (${open} open), ${M} machines connected`);

// The first beat after a start: every computer is told once.
{
  const t0 = performance.now();
  inside.pushResumable();
  console.log(`${'pushResumable, first call (cold, every computer is told)'.padEnd(62)} ${(performance.now() - t0).toFixed(2).padStart(15)} ms  (${sent} messages, ${Math.round(bytes / 1024)} kB)`);
}
const told = sent;
if (ALLOC) {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (!gc) throw new Error('--alloc 1 needs: node --expose-gc --min-semi-space-size=512 --max-semi-space-size=512');
  // Warm, as a portal that has run a while: cold code allocates more (iterator objects the optimizer removes).
  for (let r = 0; r < 60; r++) inside.pushResumable();
  const grown: number[] = [];
  for (let r = 0; r < 5; r++) {
    gc();
    const before = process.memoryUsage().heapUsed;
    inside.pushResumable();
    grown.push(process.memoryUsage().heapUsed - before);
  }
  grown.sort((a, b) => a - b);
  console.log(`${`pushResumable, ${M} computers, nothing changed: allocates`.padEnd(62)} median ${(grown[2]! / 1048576).toFixed(2).padStart(8)} MB`);
  sm.stopAll();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}
time(`heartbeat, whole (credential check, ${M} pings, pushResumable)`, () => inside.heartbeat());
time('  its credential check (dropRevoked: reads the tokens file)', () => inside.dropRevoked());
time(`  pushResumable, ${M} computers, nothing changed`, () => inside.pushResumable());
if (inside.resumableNow) {
  const { resumableIndex } = (await import('../server/resumable.ts')) as unknown as { resumableIndex(work: Iterable<WorkItem>): unknown };
  time('    the ledger, read once (resumableIndex)', () => resumableIndex(store.work.values()));
  const index = resumableIndex(store.work.values());
  time(`    each computer's answer from it x ${M} (resumableNow)`, () => all.map((m) => inside.resumableNow!(m, index)));
} else {
  time(`    resumableOf x ${M} (the open requests' workers, and wakesOf)`, () => all.map((m) => inside.resumableOf(m)));
  time(`    wakesOf x ${M} (the check-ins, a pass over the ledger)`, () => all.map((m) => inside.wakesOf(m)));
  time(`    ownersOfMachine x ${M} (every request, closed ones too)`, () => all.map((m) => inside.ownersOfMachine(m)));
}
// One daemon's connect: its welcome carries the same three answers (its sessions' last sequence numbers left out here).
time('welcomeOf, one computer (a daemon connects)', () => {
  const key = inside.sentResumable.get('m0');
  inside.welcomeOf(store.machines.get('m0')!, all[0]!.sessionIds.filter((id) => store.sessions.has(id)).map((id) => ({ id, lastSeq: 0 })));
  if (key !== undefined) inside.sentResumable.set('m0', key);
});
if (sent !== told) console.log(`NOTE: ${sent - told} more messages were sent while nothing changed (the timings above include them)`);
const w = inside.welcomeOf(all[0]!, []);
console.log(`m0 is told: ${w.resumable.length} resumable sessions, ${Object.keys(w.wakes).length} check-ins, ${Object.keys(w.owners).length} owners (${Math.round(JSON.stringify(w.owners).length / 1024)} kB)`);
sm.stopAll();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);

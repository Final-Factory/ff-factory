// w7121: the daemon folder's update lock (scripts/worker/updateLock.ts): two updates on one machine never overlap, a
// stale lock (its holder gone, or its pid reused) is broken, and warn never keeps an update out past its wait. The
// overlaps here are real processes synchronized by files, not by timing; scripts/worker/test/link-e2e.ts runs one against
// a real daemon on Windows, macOS and Linux.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { holderLine, linuxStartTicks, takeUpdateLock, UpdateLockRefused, updateLockFile, updateLockModeOf, withUpdateLock, type LockHolder } from './updateLock.ts';
import { fencedPs } from '../../server/testProcs.ts';

const scratch = (name: string) => fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), `w7121-${name}-`));
const quiet = () => undefined;
const noStart = async () => new Map<number, number>();
const writeLock = (dir: string, h: Partial<LockHolder>) => fs.writeFileSync(updateLockFile(dir), JSON.stringify({ pid: 1, what: 'a test holder', at: '2026-11-29T22:09:45Z', host: 'test', nonce: 'n0', ...h }));

/** A child that takes the lock, writes `inside` with an exclusive create (so an overlap throws), waits for `go`, then ends. */
const CHILD = `
import fs from 'node:fs';
import path from 'node:path';
const [mod, dir, name, go] = process.argv.slice(2);
const { withUpdateLock } = await import(mod);
const lines = [];
await withUpdateLock(dir, name, { mode: 'warn', say: (l) => { lines.push(l); if (/waiting for it to end/.test(l)) fs.writeFileSync(path.join(dir, name + '.waiting'), l); }, pollMs: 20 }, async (lock) => {
  fs.writeFileSync(path.join(dir, 'inside'), name, { flag: 'wx' });
  fs.writeFileSync(path.join(dir, name + '.in'), lock.how);
  if (go) { const until = Date.now() + 60000; while (!fs.existsSync(go) && Date.now() < until) await new Promise((r) => setTimeout(r, 20)); }
  fs.rmSync(path.join(dir, 'inside'));
});
fs.writeFileSync(path.join(dir, name + '.out'), JSON.stringify(lines));
`;

function child(F: string, dir: string, name: string, go = '') {
  const file = path.join(F, 'child.mjs');
  if (!fs.existsSync(file)) fs.writeFileSync(file, CHILD);
  const mod = new URL('./updateLock.ts', import.meta.url).href;
  const p = spawn(process.execPath, [...process.execArgv, file, mod, dir, name, go], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (b) => (err += b));
  return new Promise<{ code: number; err: string }>((resolve) => p.on('close', (code) => resolve({ code: code ?? -1, err })));
}

async function until(what: string, f: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('w7121: a second updater waits for the first, then goes on; they never overlap', async () => {
  const F = scratch('overlap');
  const dir = path.join(F, 'daemon');
  fs.mkdirSync(dir);
  const go = path.join(F, 'go');
  const first = child(F, dir, 'first', go);
  await until('the first to hold the lock', () => fs.existsSync(path.join(dir, 'first.in')));
  const second = child(F, dir, 'second');
  // The second is waiting: its lock line is the first's, and it is not inside.
  await until('the second to start waiting', () => fs.existsSync(path.join(dir, 'second.waiting')));
  assert.ok(!fs.existsSync(path.join(dir, 'second.in')), 'the second is not inside while the first holds the lock');
  assert.match(fs.readFileSync(updateLockFile(dir), 'utf8'), /"what":"first"/);
  fs.writeFileSync(go, '');
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.code, 0, a.err);
  assert.equal(b.code, 0, b.err);
  assert.equal(fs.readFileSync(path.join(dir, 'first.in'), 'utf8'), 'took');
  assert.equal(fs.readFileSync(path.join(dir, 'second.in'), 'utf8'), 'waited');
  const said = JSON.parse(fs.readFileSync(path.join(dir, 'second.out'), 'utf8')) as string[];
  assert.match(said[0] ?? '', /Update lock \(w7121\): first \(pid \d+ on .*\) is updating this daemon; waiting for it to end/);
  assert.match(said.at(-1) ?? '', /first .* ended; this update goes on/);
  assert.ok(!fs.existsSync(updateLockFile(dir)), 'the last one out removes the lock');
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7121: several updaters racing on one stale lock: one breaks it, each goes in alone', async () => {
  const F = scratch('race');
  const dir = path.join(F, 'daemon');
  fs.mkdirSync(dir);
  // A holder that is gone: a pid no process has (the child of a finished spawn).
  const gone = spawn(process.execPath, ['-e', '0']);
  await new Promise((r) => gone.on('close', r));
  writeLock(dir, { pid: gone.pid!, what: 'a crashed installer', nonce: 'dead' });
  const runs = await Promise.all(['r1', 'r2', 'r3', 'r4'].map((n) => child(F, dir, n)));
  for (const r of runs) assert.equal(r.code, 0, r.err); // an overlap throws EEXIST on "inside"
  const hows = ['r1', 'r2', 'r3', 'r4'].map((n) => fs.readFileSync(path.join(dir, `${n}.in`), 'utf8'));
  assert.ok(hows.includes('broke'), `one broke the stale lock: ${hows.join(', ')}`);
  assert.ok(!fs.existsSync(updateLockFile(dir)));
  assert.ok(!fs.existsSync(updateLockFile(dir) + '.break'), 'no break guard is left');
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7121: a stale lock is broken: its process gone, or its pid now another process (pid reuse)', async () => {
  const F = scratch('stale');
  const said: string[] = [];
  writeLock(F, { pid: 424242, nonce: 'dead' });
  const a = await takeUpdateLock(F, 'me', { mode: 'enforce', say: (l) => said.push(l), alive: () => false, startTimes: noStart });
  assert.equal(a.how, 'broke');
  assert.match(said.join('\n'), /no longer holds it: its process \(pid 424242\) is gone\. Breaking it\./);
  a.release();
  // The pid lives, but it started an hour after the holder did: another process has it now.
  said.length = 0;
  writeLock(F, { pid: 4242, startedAt: 1_000_000, nonce: 'reused' });
  const b = await takeUpdateLock(F, 'me', { mode: 'enforce', say: (l) => said.push(l), alive: () => true, startTimes: async (pids) => new Map(pids.map((p) => [p, p === 4242 ? 1_000_000 + 3_600_000 : 5]) as [number, number][]) });
  assert.equal(b.how, 'broke');
  assert.match(said.join('\n'), /pid 4242 is another process now/);
  b.release();
  // The same pid and a start time within the slack (ps lstart's whole seconds): the holder, so it is waited for.
  writeLock(F, { pid: 4242, startedAt: 1_000_000, nonce: 'live' });
  let t = 0;
  const c = await takeUpdateLock(F, 'me', { mode: 'warn', say: quiet, alive: () => true, startTimes: async () => new Map([[4242, 1_000_900]]), now: () => t, sleep: async (ms) => void (t += ms), waitMs: 10_000 });
  assert.equal(c.how, 'warned');
  assert.match(fs.readFileSync(updateLockFile(F), 'utf8'), /"nonce":"live"/, 'a live lock is never broken');
  c.release();
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7121: a live holder past the wait: warn says it would refuse and goes on; enforce refuses, naming the holder', async () => {
  const F = scratch('live');
  writeLock(F, { pid: 4242, what: 'the installer (install.ps1 -Update)', nonce: 'live' });
  let t = 0;
  const clock = { alive: () => true, startTimes: noStart, now: () => t, sleep: async (ms: number) => void (t += ms) };
  const said: string[] = [];
  const w = await takeUpdateLock(F, 'the link update job da8039bd', { mode: 'warn', say: (l) => said.push(l), ...clock });
  assert.equal(w.how, 'warned');
  assert.equal(w.held, false);
  assert.ok(w.waitedMs >= 15 * 60_000, `it waited the whole 15 min (${w.waitedMs})`);
  assert.match(said.at(-1) ?? '', /^WARNING: update lock \(w7121, warn\): this update would be refused under enforce: .*the installer \(install\.ps1 -Update\) \(pid 4242/);
  assert.equal(said.filter((l) => /waiting for it to end/.test(l)).length, 15, 'one waiting line a minute, so the job log never goes quiet');
  w.release();
  assert.match(fs.readFileSync(updateLockFile(F), 'utf8'), /"nonce":"live"/, "a warned release leaves the holder's lock");
  t = 0;
  await assert.rejects(takeUpdateLock(F, 'me', { mode: 'enforce', say: quiet, ...clock }), (e: unknown) => {
    assert.ok(e instanceof UpdateLockRefused);
    assert.match(e.message, /^Not updating: another update holds this daemon's update lock .*the installer \(install\.ps1 -Update\) \(pid 4242 on test.*Nothing was changed/);
    assert.equal(e.holder?.pid, 4242);
    return true;
  });
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7121: a lock file that does not parse is a creator mid-write until 30 s old, then a crashed one', async () => {
  const F = scratch('torn');
  fs.writeFileSync(updateLockFile(F), '{"pid": 12');
  let t = Date.now();
  const clock = { alive: () => true, startTimes: noStart, now: () => t, sleep: async (ms: number) => void (t += ms) };
  const fresh = await takeUpdateLock(F, 'me', { mode: 'warn', say: quiet, ...clock, waitMs: 10_000 });
  assert.equal(fresh.how, 'warned', 'a fresh unreadable lock is waited for');
  fresh.release();
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(updateLockFile(F), old, old);
  t = Date.now();
  const said: string[] = [];
  const broke = await takeUpdateLock(F, 'me', { mode: 'enforce', say: (l) => said.push(l), ...clock });
  assert.equal(broke.how, 'broke');
  assert.match(said.join('\n'), /an updater whose lock file cannot be read no longer holds it: its lock file does not parse/);
  broke.release();
  assert.equal(holderLine(undefined), 'an updater whose lock file cannot be read');
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7121: a take in the process that holds the lock is its own (the link job's update); a release never removes another's lock", async () => {
  const F = scratch('nested');
  const outer = await takeUpdateLock(F, 'the link update job', { mode: 'enforce', say: quiet });
  assert.equal(outer.how, 'took');
  await withUpdateLock(F, "the installer's update", { mode: 'enforce', say: quiet }, async (inner) => {
    assert.equal(inner.how, 'reentrant');
  });
  assert.ok(fs.existsSync(updateLockFile(F)), "the nested release leaves the outer take's lock");
  outer.release();
  outer.release();
  assert.ok(!fs.existsSync(updateLockFile(F)));
  // Ours was broken and another updater holds it now: our release leaves theirs.
  const mine = await takeUpdateLock(F, 'me', { mode: 'enforce', say: quiet });
  writeLock(F, { pid: 4242, nonce: 'theirs' });
  mine.release();
  assert.match(fs.readFileSync(updateLockFile(F), 'utf8'), /"nonce":"theirs"/);
  // A lock someone else holds is not ours to re-enter, even in this process.
  let t = 0;
  const w = await takeUpdateLock(F, 'me', { mode: 'warn', say: quiet, alive: () => true, startTimes: noStart, now: () => t, sleep: async (ms) => void (t += ms), waitMs: 5_000 });
  assert.equal(w.how, 'warned');
  // withUpdateLock releases when its work throws.
  fs.rmSync(updateLockFile(F));
  await assert.rejects(withUpdateLock(F, 'me', { mode: 'enforce', say: quiet }, async () => { throw new Error('the update failed'); }), /the update failed/);
  assert.ok(!fs.existsSync(updateLockFile(F)));
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7121: the lock records this process and its start time, so a stale check can tell a reused pid', async (t) => {
  fencedPs(t);
  const F = scratch('record');
  const l = await takeUpdateLock(F, 'me', { mode: 'enforce', say: quiet });
  const h = JSON.parse(fs.readFileSync(updateLockFile(F), 'utf8')) as LockHolder;
  assert.equal(h.pid, process.pid);
  assert.equal(h.host, os.hostname());
  assert.ok(typeof h.startedAt === 'number' && Math.abs(h.startedAt - (Date.now() - process.uptime() * 1000)) < 120_000, `startedAt ${h.startedAt} is this process's start`);
  l.release();
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7121: the link job's nested take is its own when the installer names the daemon folder another way (a junction or link)", async () => {
  const F = scratch('alias');
  const dir = path.join(F, 'daemon');
  fs.mkdirSync(dir);
  const alias = path.join(F, 'alias');
  fs.symlinkSync(dir, alias, 'junction');
  const outer = await takeUpdateLock(dir, 'the link update job', { mode: 'enforce', say: quiet });
  const inner = await takeUpdateLock(alias, "the installer's update", { mode: 'enforce', say: quiet, waitMs: 0 });
  assert.equal(inner.how, 'reentrant');
  inner.release();
  assert.ok(fs.existsSync(updateLockFile(dir)), "the nested release leaves the outer take's lock");
  outer.release();
  assert.ok(!fs.existsSync(updateLockFile(dir)));
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7121 review: an empty lock file (a creator killed between its create and its write) is waited for, then broken; never a spin', async () => {
  const F = scratch('empty');
  fs.writeFileSync(updateLockFile(F), '');
  let t = Date.now();
  let sleeps = 0;
  const clock = { alive: () => true, startTimes: noStart, now: () => t, sleep: async (ms: number) => void ((t += ms), sleeps++) };
  const fresh = await takeUpdateLock(F, 'me', { mode: 'warn', say: quiet, ...clock, waitMs: 10_000 });
  assert.equal(fresh.how, 'warned', 'a fresh empty lock is waited for, within the bound');
  assert.ok(sleeps >= 4, `it slept between looks (${sleeps})`);
  fresh.release();
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(updateLockFile(F), old, old);
  t = Date.now();
  const broke = await takeUpdateLock(F, 'me', { mode: 'enforce', say: quiet, ...clock });
  assert.equal(broke.how, 'broke');
  broke.release();
  assert.ok(!fs.existsSync(updateLockFile(F)));
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7121 review: after a warn, the same process's nested take goes on at once: one wait, never two", async () => {
  const F = scratch('nested-warn');
  writeLock(F, { pid: 4242, nonce: 'nested-warn-holder' });
  let t = 0;
  const clock = { alive: () => true, startTimes: noStart, now: () => t, sleep: async (ms: number) => void (t += ms) };
  const outer = await takeUpdateLock(F, 'the link update job', { mode: 'warn', say: quiet, ...clock });
  assert.equal(outer.how, 'warned');
  const at = t;
  const inner = await takeUpdateLock(F, "the installer's update", { mode: 'warn', say: quiet, ...clock });
  assert.deepEqual([inner.how, inner.held, t - at], ['warned', false, 0]);
  inner.release();
  outer.release();
  // Released: a later take waits for that holder again.
  const again = await takeUpdateLock(F, 'me', { mode: 'warn', say: quiet, ...clock, waitMs: 4_000 });
  assert.ok(again.waitedMs >= 4_000);
  again.release();
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7143: a holder that changed during the outer wait does not make the nested take wait a second 15 min', async () => {
  const F = scratch('nested-warn-changed');
  writeLock(F, { pid: 4242, nonce: 'first-holder' });
  let t = 0;
  const said: string[] = [];
  const clock = { alive: () => true, startTimes: noStart, now: () => t, sleep: async (ms: number) => void (t += ms) };
  const outer = await takeUpdateLock(F, 'the link update job', { mode: 'warn', say: quiet, ...clock });
  assert.equal(outer.how, 'warned');
  // Another updater has the lock by the time the installer's nested take looks.
  writeLock(F, { pid: 4343, nonce: 'second-holder' });
  const at = t;
  const inner = await takeUpdateLock(F, "the installer's update", { mode: 'warn', say: (l) => said.push(l), ...clock });
  assert.deepEqual([inner.how, inner.held, t - at], ['warned', false, 0]);
  assert.match(said.join('\n'), /pid 4343.*holds it now; this update already waited its 15 min and goes on without it/);
  inner.release();
  outer.release();
  // The lock gone by then: the nested take takes it as usual.
  const outer2 = await takeUpdateLock(F, 'the link update job', { mode: 'warn', say: quiet, ...clock });
  assert.equal(outer2.how, 'warned');
  fs.rmSync(updateLockFile(F));
  const inner2 = await takeUpdateLock(F, "the installer's update", { mode: 'warn', say: quiet, ...clock });
  assert.deepEqual([inner2.how, inner2.held], ['took', true]);
  inner2.release();
  outer2.release();
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7121 review: on Linux the start in clock ticks decides, so a wall-clock step never breaks a live holder's lock", async () => {
  const F = scratch('ticks');
  // ps lstart moved by a 10 s clock step, the ticks unchanged: the holder, waited for.
  writeLock(F, { pid: 4242, startedAt: 1_000_000, ticks: 777, nonce: 'ticks-live' });
  let t = 0;
  const clock = { alive: () => true, startTimes: async () => new Map([[4242, 1_010_000]]), now: () => t, sleep: async (ms: number) => void (t += ms), waitMs: 4_000 };
  const w = await takeUpdateLock(F, 'me', { mode: 'warn', say: quiet, ...clock, ticks: () => 777 });
  assert.equal(w.how, 'warned');
  w.release();
  // Another tick start: another process has the pid.
  const said: string[] = [];
  const b = await takeUpdateLock(F, 'me', { mode: 'enforce', say: (l) => said.push(l), ...clock, ticks: () => 999 });
  assert.equal(b.how, 'broke');
  assert.match(said.join('\n'), /pid 4242 is another process now \(it started at tick 999, the holder at tick 777\)/);
  b.release();
  if (process.platform === 'linux') {
    const mine = linuxStartTicks(process.pid);
    assert.ok(typeof mine === 'number' && mine > 0, `this process's tick start: ${mine}`);
  } else assert.equal(linuxStartTicks(process.pid), undefined);
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7121 review: a live holder's start time is read once per 30 s, not on every 2 s look", async () => {
  const F = scratch('cache');
  writeLock(F, { pid: 4242, startedAt: 1_000_000, nonce: 'cache-live' });
  let t = 0;
  let reads = 0;
  const w = await takeUpdateLock(F, 'me', { mode: 'warn', say: quiet, alive: () => true, startTimes: async (pids) => ((reads += pids.includes(4242) ? 1 : 0), new Map([[4242, 1_000_000]])), now: () => t, sleep: async (ms) => void (t += ms), waitMs: 120_000 });
  assert.equal(w.how, 'warned');
  assert.ok(reads >= 4 && reads <= 5, `${reads} reads in 2 min of 2 s looks`);
  w.release();
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7121: the machine's mode is daemon.json's updateLock: enforce only when it says exactly enforce, warn for anything else", () => {
  const F = scratch('mode');
  const daemonJson = path.join(F, 'daemon.json');
  assert.equal(updateLockModeOf(F), 'warn', 'no daemon.json');
  assert.equal(updateLockModeOf(path.join(F, 'nope')), 'warn', 'no daemon folder');
  for (const [text, want] of [
    ['{"updateLock":"enforce"}', 'enforce'],
    ['{"updateLock":"warn"}', 'warn'],
    ['{"id":"beast"}', 'warn'],
    ['{"updateLock":"ENFORCE"}', 'warn'],
    ['{"updateLock":true}', 'warn'],
    ['{"updateLock":null}', 'warn'],
    ['null', 'warn'],
    ['[]', 'warn'],
    ['{"updateLock":"enforce"', 'warn'],
    ['not json at all', 'warn'],
    ['', 'warn'],
  ] as const) {
    fs.writeFileSync(daemonJson, text);
    assert.equal(updateLockModeOf(F), want, text);
  }
  fs.rmSync(daemonJson);
  fs.mkdirSync(daemonJson);
  assert.equal(updateLockModeOf(F), 'warn', 'a daemon.json that cannot be read');
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7121: a taker that uses the machine's mode is refused under enforce and leaves the live holder's lock; warn goes on", async () => {
  const F = scratch('machine-mode');
  // A live holder that is not this take: this process's pid under a nonce this process never made.
  writeLock(F, { pid: process.pid, what: 'a hand-run installer', nonce: 'foreign-live' });
  const fast = { say: quiet, startTimes: noStart, waitMs: 40, pollMs: 5 };
  fs.writeFileSync(path.join(F, 'daemon.json'), '{"updateLock":"enforce"}');
  await assert.rejects(takeUpdateLock(F, 'the link update job', { ...fast, mode: updateLockModeOf(F) }), (e: unknown) => {
    assert.ok(e instanceof UpdateLockRefused);
    assert.match(e.message, /^Not updating: another update holds this daemon's update lock .*a hand-run installer \(pid \d+ on test.*Nothing was changed/);
    assert.equal(e.holder?.nonce, 'foreign-live');
    return true;
  });
  assert.match(fs.readFileSync(updateLockFile(F), 'utf8'), /"nonce":"foreign-live"/, "the holder's lock file is left as it was");
  // The same machine with its setting gone: warn, the take goes on without the lock and the holder's file stays.
  fs.rmSync(path.join(F, 'daemon.json'));
  const w = await takeUpdateLock(F, 'the link update job', { ...fast, mode: updateLockModeOf(F) });
  assert.equal(w.how, 'warned');
  assert.equal(w.held, false);
  w.release();
  assert.match(fs.readFileSync(updateLockFile(F), 'utf8'), /"nonce":"foreign-live"/);
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7121: enforce still breaks a stale lock, so a crashed updater never locks a machine out', async () => {
  const F = scratch('machine-stale');
  fs.writeFileSync(path.join(F, 'daemon.json'), '{"updateLock":"enforce"}');
  writeLock(F, { pid: 424242, nonce: 'dead' });
  const lines: string[] = [];
  const l = await takeUpdateLock(F, 'me', { say: (x) => lines.push(x), mode: updateLockModeOf(F), alive: (p) => p !== 424242, startTimes: noStart, waitMs: 40, pollMs: 5 });
  assert.equal(l.how, 'broke');
  assert.equal(l.held, true);
  l.release();
  assert.ok(!fs.existsSync(updateLockFile(F)));
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7192: a lock file that is there but cannot be read is waited for, never spun on, then gone past with a warning in either mode', async () => {
  const F = scratch('unreadable');
  // A folder where the lock file goes: the exclusive create says EEXIST and every read fails (EISDIR), on every OS.
  fs.mkdirSync(updateLockFile(F));
  for (const mode of ['warn', 'enforce'] as const) {
    let t = Date.now();
    let sleeps = 0;
    const lines: string[] = [];
    const l = await takeUpdateLock(F, 'me', { mode, say: (x) => lines.push(x), alive: () => true, startTimes: noStart, now: () => t, sleep: async (ms: number) => void ((t += ms), sleeps++), waitMs: 10_000, pollMs: 2_000 });
    assert.deepEqual([l.held, l.how], [false, 'warned'], mode);
    assert.ok(sleeps >= 4 && sleeps <= 6, `${mode}: it slept between looks and counted them against the wait (${sleeps})`);
    assert.match(lines.join('\n'), /cannot be read[\s\S]*waiting for it to go[\s\S]*WARNING: update lock \(w7192[\s\S]*goes on without the lock/, mode);
    l.release();
  }
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7192: under enforce, a stale lock this user cannot remove is waited for, then gone past with a warning, not refused as if live', async () => {
  const F = scratch('unremovable');
  fs.writeFileSync(path.join(F, 'daemon.json'), '{"updateLock":"enforce"}');
  writeLock(F, { pid: 424242, nonce: 'dead' });
  let t = Date.now();
  let removes = 0;
  const lines: string[] = [];
  const eperm = () => {
    removes++;
    throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
  };
  const l = await takeUpdateLock(F, 'me', { mode: updateLockModeOf(F), say: (x) => lines.push(x), alive: (p) => p !== 424242, startTimes: noStart, now: () => t, sleep: async (ms: number) => void (t += ms), waitMs: 10_000, pollMs: 2_000, remove: eperm });
  assert.deepEqual([l.held, l.how], [false, 'warned']);
  assert.ok(removes >= 5, `it tried again at each look (${removes})`);
  const said = lines.join('\n');
  assert.equal(said.match(/Breaking it\./g)?.length, 1, 'the stale holder is named once, not at every look');
  assert.match(said, /judged stale \(its process \(pid 424242\) is gone\) and could not be removed[\s\S]*goes on without the lock; remove \S*update\.lock by hand/);
  assert.doesNotMatch(said, /did not end within/, 'not worded as a live holder');
  l.release();
  assert.ok(fs.existsSync(updateLockFile(F)), 'the file it could not remove is still there');
  // A live holder past the wait is still refused under enforce: only a lock no live updater holds is gone past.
  t = Date.now();
  await assert.rejects(takeUpdateLock(F, 'me', { mode: 'enforce', say: quiet, alive: () => true, startTimes: noStart, now: () => t, sleep: async (ms: number) => void (t += ms), waitMs: 10_000, remove: eperm }), UpdateLockRefused);
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7198: a read that fails at the deadline is judged by the last holder read well: refused under enforce while it runs, gone past once it ends', async () => {
  const F = scratch('lastgood');
  for (const ends of [false, true]) {
    writeLock(F, { pid: 515151, nonce: 'live' });
    let t = Date.now();
    let sleeps = 0;
    // After two good looks the file becomes unreadable (a folder at its path: EISDIR on every OS), as a scan would make it.
    const sleep = async (ms: number) => {
      t += ms;
      if (++sleeps === 2) {
        fs.rmSync(updateLockFile(F));
        fs.mkdirSync(updateLockFile(F));
      }
    };
    const lines: string[] = [];
    const deps = { mode: 'enforce' as const, say: (x: string) => lines.push(x), alive: (p: number) => p === 515151 && !(ends && sleeps >= 3), startTimes: noStart, now: () => t, sleep, waitMs: 10_000, pollMs: 2_000 };
    if (!ends) {
      await assert.rejects(takeUpdateLock(F, 'me', deps), (e: Error) => e instanceof UpdateLockRefused && /a test holder[\s\S]*cannot be read now[\s\S]*judged by its last read/.test(e.message));
      assert.doesNotMatch(lines.join('\n'), /WARNING: update lock \(w7192/, 'never gone past while its holder runs');
    } else {
      const l = await takeUpdateLock(F, 'me', deps);
      assert.deepEqual([l.held, l.how], [false, 'warned'], 'its holder ended, so the unreadable file is gone past');
      assert.match(lines.join('\n'), /WARNING: update lock \(w7192, enforce\)[\s\S]*cannot be read/);
      l.release();
    }
    fs.rmSync(updateLockFile(F), { recursive: true, force: true });
  }
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7198: a crashed breaker's guard that cannot be removed is gone past under enforce, naming the guard, not refused as if live", async () => {
  const F = scratch('guard');
  writeLock(F, { pid: 424242, nonce: 'dead' });
  // A folder where the guard goes, older than unreadableStaleMs: its rm fails (EISDIR) on every OS.
  fs.mkdirSync(`${updateLockFile(F)}.break`);
  let t = Date.now() + 3_600_000;
  const lines: string[] = [];
  const l = await takeUpdateLock(F, 'me', { mode: 'enforce', say: (x) => lines.push(x), alive: (p) => p !== 424242, startTimes: noStart, now: () => t, sleep: async (ms: number) => void (t += ms), waitMs: 10_000, pollMs: 2_000 });
  assert.deepEqual([l.held, l.how], [false, 'warned']);
  const said = lines.join('\n');
  assert.match(said, /judged stale[\s\S]*crashed breaker's guard[\s\S]*goes on without the lock; remove \S*\.break by hand/);
  assert.doesNotMatch(said, /did not end within/, 'not worded as a live holder');
  l.release();
  fs.rmSync(F, { recursive: true, force: true });
});

/** w7331: a child that takes the lock, says it holds it, then ends as `how` says without reaching withUpdateLock's finally. */
const DIES = `
import fs from 'node:fs';
import path from 'node:path';
const [mod, dir, how] = process.argv.slice(2);
const { withUpdateLock } = await import(mod);
await withUpdateLock(dir, 'a dying updater', { mode: 'enforce', say: () => {} }, async () => {
  fs.writeFileSync(path.join(dir, 'held'), String(process.pid));
  if (how === 'crash') setTimeout(() => { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }); }, 50);
  await new Promise(() => setInterval(() => {}, 1000));
});
`;

function dying(F: string, dir: string, how: string) {
  const file = path.join(F, 'dies.mjs');
  if (!fs.existsSync(file)) fs.writeFileSync(file, DIES);
  const mod = new URL('./updateLock.ts', import.meta.url).href;
  const p = spawn(process.execPath, [...process.execArgv, file, mod, dir, how], { stdio: ['ignore', 'pipe', 'pipe'] });
  return { p, done: new Promise<number>((resolve) => p.on('close', (code, sig) => resolve(code ?? (sig ? 128 : -1)))) };
}

test('w7331: an updater that crashes past its finally (an unhandled EPIPE) still removes its lock as it exits', async () => {
  const F = scratch('crash');
  const dir = path.join(F, 'daemon');
  fs.mkdirSync(dir);
  const { done } = dying(F, dir, 'crash');
  const code = await done;
  assert.notEqual(code, 0, 'the child crashed');
  assert.ok(fs.existsSync(path.join(dir, 'held')), 'it held the lock before it crashed');
  assert.ok(!fs.existsSync(updateLockFile(dir)), 'no lock is left behind');
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7333 P2: on macOS and Linux node resets a SIGHUP its parent ignored (nohup), so a SIGHUP ends the updater; its lock goes with it', { skip: process.platform === 'win32' && 'POSIX signal dispositions only' }, async () => {
  const F = scratch('nohup');
  const dir = path.join(F, 'daemon');
  fs.mkdirSync(dir);
  const file = path.join(F, 'dies.mjs');
  fs.writeFileSync(file, DIES);
  const mod = new URL('./updateLock.ts', import.meta.url).href;
  const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
  const argv = [process.execPath, ...process.execArgv, file, mod, dir, 'hang'].map(q).join(' ');
  const p = spawn('sh', ['-c', `trap '' HUP; exec ${argv}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const done = new Promise<void>((resolve) => p.on('close', () => resolve()));
  await until('the child to hold the lock', () => fs.existsSync(path.join(dir, 'held')));
  p.kill('SIGHUP');
  await done;
  // Measured on CI before the hook was on POSIX: node dies of this SIGHUP even with it ignored at exec.
  assert.equal(p.signalCode, 'SIGHUP', 'the SIGHUP ended it, as node resets an ignored SIGHUP at startup');
  assert.equal(fs.existsSync(updateLockFile(dir)), false, 'its lock went with it');
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7331: the exit and signal hooks are there only while a lock is held', async (t) => {
  fencedPs(t);
  const F = scratch('hooks');
  const before = process.listenerCount('exit');
  await withUpdateLock(F, 'me', { say: quiet, mode: 'enforce' }, async () => {
    assert.equal(process.listenerCount('exit'), before + 1);
    await withUpdateLock(F, 'me again', { say: quiet, mode: 'enforce' }, async () => assert.equal(process.listenerCount('exit'), before + 1));
    assert.equal(process.listenerCount('exit'), before + 1, 'a nested release keeps them');
  });
  assert.equal(process.listenerCount('exit'), before);
  assert.equal(process.listenerCount('SIGHUP'), 0);
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7333 P2: the lock hooks SIGHUP and SIGINT on every OS, and never SIGTERM', async (t) => {
  fencedPs(t);
  const F = scratch('which-signals');
  const sigs = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;
  const before = sigs.map((x) => process.listenerCount(x));
  await withUpdateLock(F, 'me', { say: quiet, mode: 'enforce' }, async () => {
    assert.deepEqual(
      sigs.map((x) => process.listenerCount(x)),
      [before[0]! + 1, before[1]! + 1, before[2]!],
    );
  });
  assert.deepEqual(sigs.map((x) => process.listenerCount(x)), before);
  fs.rmSync(F, { recursive: true, force: true });
});

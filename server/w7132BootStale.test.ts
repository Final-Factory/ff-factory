// w7132: a lock (a player-slot lease, a bench ticket, a long run's record) written before this computer's last boot is dead,
// and a player slot filled before it, or one that fails the launch check, is laid out again from the build cache.
// lothlaptop, 2026-11-29: a power cut left 4 leases whose pids answered EPERM after the reboot, holding slot1 for 12 h, and
// slot1-0's player the right sizes and all zeros, its marker still ready.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BOOT_CLOCK_SLACK_MS, anchorFromEarlierBoot, anchorSavedMs, bootAnchorWarning, bootAnchorSaved, bootedAtMs, initBootAnchor, lockDeadSinceBoot, pidAlive, pidState, resetBootAnchor } from '../machine/pids.ts';
import { borrowPair, foreignTicket, launchCheck, layOut, linkInto, refillSlot, slotFree } from '../machine/timedRunner.ts';
import { benchQueueDir, queueTickets } from '../machine/benchQueue.ts';
import { benchLockDir } from '../machine/benchLock.ts';
import { timingHeld } from './installLeftovers.ts';
import { liveRuns } from '../machine/longRuns.ts';
import { hashVariant, scanBuild, writePiece } from '../machine/timedRunPack.ts';
import { tmpDir } from './testTmp.ts';

const HOST = os.hostname().toLowerCase();
const BOOT = Date.parse('2026-11-29T22:28:25Z'); // lothlaptop's boot after the power cut
const lease = (root: string, slot: string, pid: number, timeMs: number) => {
  fs.mkdirSync(path.join(root, slot, 'leases'), { recursive: true });
  fs.writeFileSync(path.join(root, slot, 'leases', `${HOST}-${pid}-x.json`), JSON.stringify({ pid, host: HOST, time: timeMs / 1000 }));
};

test('w7132: lockDeadSinceBoot: before boot is dead; within the clock slack only a foreign pid; after boot it says nothing', () => {
  const ours = (pid: number) => pid === 4242;
  assert.equal(lockDeadSinceBoot(BOOT - 6 * 3600_000, 4242, BOOT, ours), true, 'hours before the boot: dead even if the pid answers as ours (reused)');
  assert.equal(lockDeadSinceBoot(BOOT - 36_000, 6336, BOOT, ours), true, '36 s before the boot, a pid that answers EPERM (lothlaptop 6336): dead');
  assert.equal(lockDeadSinceBoot(BOOT - 36_000, 4242, BOOT, ours), false, 'within the slack, a holder we may signal: kept (a clock stepped forward)');
  assert.equal(lockDeadSinceBoot(BOOT - BOOT_CLOCK_SLACK_MS - 1, 4242, BOOT, ours), true);
  assert.equal(lockDeadSinceBoot(BOOT + 1000, 6336, BOOT, ours), false, 'after the boot: the pid check decides');
  assert.equal(lockDeadSinceBoot(BOOT - 6 * 3600_000, 6336, undefined, ours), false, 'no boot known: says nothing');
  assert.equal(lockDeadSinceBoot(NaN, 6336, BOOT, ours), false, 'no time written: says nothing');
});

test('w7132: a player-slot lease from before boot is free though its pid answers; a live lease after boot still holds', async (t) => {
  const root = path.join(tmpDir('w7132slots-', t), 'players');
  const now = BOOT + 15 * 60_000; // 22:43Z, the second failed run
  const alive = (pid: number) => [35188, 6336, 4242].includes(pid); // 35188 and 6336 answered EPERM after the reboot
  lease(root, 'slot1-0', 35188, Date.parse('2026-11-29T16:52:00Z'));
  lease(root, 'slot1-0', 21216, Date.parse('2026-11-29T16:21:00Z'));
  lease(root, 'slot1-1', 6336, Date.parse('2026-11-29T22:27:49Z'));
  assert.equal(slotFree(path.join(root, 'slot1-0'), alive, now), false, 'no boot given with an injected world: the old answer (they hold)');
  assert.equal(slotFree(path.join(root, 'slot1-0'), alive, now, BOOT), true, 'from before the boot: free');
  // 6336 was written 36 s before the boot: within the slack it holds only while it answers as ours. Here it answers
  // (the injected world's alive is its ours), so it holds; the real-pid test below shows EPERM's answer.
  assert.equal(slotFree(path.join(root, 'slot1-1'), alive, now, BOOT), false);
  fs.rmSync(path.join(root, 'slot1-1', 'leases'), { recursive: true });
  lease(root, 'slot1-1', 6336, BOOT - 20 * 60_000);
  assert.equal(slotFree(path.join(root, 'slot1-1'), alive, now, BOOT), true);
  const p = borrowPair(root, ['slot1'], 2, { ownerPid: 4242, run: 'tr_test', session: 's' }, alive, now, BOOT);
  assert.equal(p?.sandbox, 'slot1', 'a timed run gets slot1');
  assert.equal(slotFree(path.join(root, 'slot1-0'), alive, now, BOOT), false, 'its own lease, written after the boot, holds');
  assert.equal(borrowPair(root, ['slot1'], 2, { ownerPid: 4242, run: 'tr_2', session: 's' }, alive, now, BOOT), undefined);
});

test('w7132: with the system\'s own pid check, a lease from just before boot whose pid answers EPERM is free; after boot it holds', async (t) => {
  const foreign = process.platform === 'win32' ? 4 : 1; // System / launchd, init: EPERM for a process that is not root
  if (pidState(foreign) !== 'foreign') return t.skip(`pid ${foreign} answers ${pidState(foreign)} here (running as root?)`);
  const root = path.join(tmpDir('w7132real-', t), 'players');
  // The real boot, seen a minute after it (a machine up longer than 12 h has expired such a lease by its age anyway).
  t.after(resetBootAnchor);
  const boot = initBootAnchor(undefined);
  const now = boot + 60_000;
  lease(root, 'slot1-0', foreign, boot - 36_000);
  assert.equal(pidAlive(foreign), true, 'EPERM still means a process with that pid runs');
  assert.equal(slotFree(path.join(root, 'slot1-0'), pidAlive, now), true, 'its holder ended with the boot');
  lease(root, 'slot1-1', foreign, boot + 30_000);
  assert.equal(slotFree(path.join(root, 'slot1-1'), pidAlive, now), false, 'written after the boot by a pid that runs: held');
  lease(root, 'slot2-0', process.pid, boot - 36_000);
  assert.equal(slotFree(path.join(root, 'slot2-0'), pidAlive, now), false, 'within the slack, a holder that runs as ours: held');
  assert.equal(slotFree(path.join(root, 'slot2-0'), pidAlive, now, boot + 20 * 60_000), true, 'long before a later boot: free though it answers');
});

test('w7132: a bench ticket from before boot is no one\'s (foreignTicket, queueTickets, timingHeld); one after boot still is', async (t) => {
  const root = tmpDir('w7132tickets-', t);
  const q = benchQueueDir(benchLockDir(root));
  const ticket = (name: string, pid: number, created: number) => {
    fs.mkdirSync(path.join(q, name), { recursive: true });
    fs.writeFileSync(path.join(q, name, 'info.json'), JSON.stringify({ pid, mode: 'exclusive', what: `probe ${name}`, created: new Date(created).toISOString(), reason: 'timing' }));
  };
  const alive = (pid: number) => pid === 6336 || pid === 4242;
  ticket('t00000001', 6336, BOOT - 3600_000);
  assert.match(foreignTicket(root, alive) ?? '', /t00000001/, 'no boot given: the old answer');
  assert.equal(foreignTicket(root, alive, BOOT), undefined, 'from before the boot: no one holds the bench');
  assert.deepEqual(queueTickets(benchLockDir(root), alive, BOOT), []);
  assert.equal(timingHeld(root, undefined, alive, BOOT), undefined);
  ticket('t00000002', 4242, BOOT + 60_000);
  assert.match(foreignTicket(root, alive, BOOT) ?? '', /t00000002 exclusive "probe t00000002"/, 'after the boot: held');
  assert.match(timingHeld(root, undefined, alive, BOOT) ?? '', /t00000002/);
});

test('w7132: a long run started before boot is not live', async (t) => {
  const dir = tmpDir('w7132runs-', t);
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ id: 'a', pid: 7, sandbox: 'sb1', startedAt: new Date(BOOT - 3600_000).toISOString() }));
  fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ id: 'b', pid: 7, sandbox: 'sb1', startedAt: new Date(BOOT + 60_000).toISOString() }));
  // Read an hour after the boot: a fixed boot ages past a run's limit, which drops any record (pastLimit, review w7429).
  assert.deepEqual(liveRuns({ dir, alive: () => true }, BOOT, BOOT + 3600_000).map((r) => r.id), ['b']);
});

/** A build in the cache, laid out in timing/builds/b0 and linked into slot1-0 as a worker's turn does. */
async function world(t: { after(fn: () => void): void }) {
  const d = tmpDir('w7132fill-', t);
  const src = path.join(d, 'src');
  fs.mkdirSync(path.join(src, 'finalfactory_Data', 'Managed'), { recursive: true });
  fs.writeFileSync(path.join(src, 'finalfactory.exe'), 'player');
  fs.writeFileSync(path.join(src, 'finalfactory_Data', 'Managed', 'FFCore.dll'), 'core'.repeat(1000));
  const files = scanBuild(src);
  const v = { files, pieces: await hashVariant(src, files) };
  const cache = path.join(d, 'cache');
  fs.mkdirSync(cache);
  for (const p of v.pieces) await writePiece(src, p, path.join(cache, p.sha256));
  const build = path.join(d, 'timing', 'builds', 'b0');
  assert.equal(await layOut(v, build, cache), 'written');
  const slot = path.join(d, 'players', 'slot1-0');
  fs.mkdirSync(path.join(slot, 'leases'), { recursive: true }); // borrowPair's lease made the slot folder
  const key = fs.readFileSync(path.join(build, '.timed-build'), 'utf8').trim();
  assert.equal(linkInto(build, slot, v.files, key, 'tr_a'), 'linked');
  const dll = path.join(slot, 'player', 'finalfactory_Data', 'Managed', 'FFCore.dll');
  /** What the power cut did: the same size, all zeros (in place, so a hard-linked build file is zeroed too). */
  const zero = () => {
    const fd = fs.openSync(dll, 'r+');
    fs.writeSync(fd, Buffer.alloc(4000), 0, 4000, 0);
    fs.closeSync(fd);
  };
  return { v, cache, build, slot, key, dll, zero };
}

test('w7132: a slot filled before the last boot is filled again, not kept; one filled after it is kept', async (t) => {
  const w = await world(t);
  assert.equal(linkInto(w.build, w.slot, w.v.files, w.key, 'tr_b'), 'kept', 'filled after this boot: kept');
  const m = JSON.parse(fs.readFileSync(path.join(w.slot, 'slot.json'), 'utf8'));
  assert.equal(linkInto(w.build, w.slot, w.v.files, w.key, 'tr_b', { boot: m.filled * 1000 + 40_000 }), 'linked', 'the machine booted 40 s after the fill');
  // a build folder laid out again (its files new) leaves the slot's old links behind: refilled
  // It comes later than the slot's copies, as it does in use (minutes or days later). Within the test's few milliseconds,
  // Linux's coarse file clock (a kernel tick) can stamp the new build files with the copies' own mtime, so a copy "written
  // after it" still held: 'kept' on ubuntu CI (w8290's run 47504530210). The copies are dated ten seconds back instead.
  const before = new Date(Date.now() - 10_000);
  for (const f of w.v.files) fs.utimesSync(path.join(w.slot, 'player', f.path), before, before);
  fs.rmSync(path.join(w.build, '.timed-build'));
  assert.equal(await layOut(w.v, w.build, w.cache), 'written');
  assert.equal(linkInto(w.build, w.slot, w.v.files, w.key, 'tr_c'), 'linked', 'not the build folder\'s files any more');
  assert.equal(linkInto(w.build, w.slot, w.v.files, w.key, 'tr_c'), 'kept');
});

test('w7132: a slot that fails the launch check (zeroed by a power cut) is laid out again from the cache and launches', async (t) => {
  const w = await world(t);
  w.zero();
  const dir = path.join(w.slot, 'player');
  assert.match((await launchCheck(w.v, dir))?.problem ?? '', /are not the build's/, 'without a refill: refused, as before');
  const said: string[] = [];
  const wrong = await launchCheck(w.v, dir, () => refillSlot(w.v, w.build, w.cache, { dir: w.slot, run: 'tr_d' }), (p) => said.push(p));
  assert.equal(wrong, undefined, 'refilled: it launches');
  assert.equal(said.length, 1);
  assert.equal(fs.readFileSync(w.dll, 'utf8'), 'core'.repeat(1000));
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.slot, 'slot.json'), 'utf8')).state, 'ready');
  // a refill that cannot mend it (the build itself is wrong) still refuses
  const bad = { ...w.v, pieces: w.v.pieces.map((p) => ({ ...p, sha256: '0'.repeat(64) })) };
  assert.ok(await launchCheck(bad, dir, async () => {}));
});

test('w7132 review: the boot is the earliest seen in this boot, so a clock set forward frees no live lock; a restart keeps it, a reboot starts again', async (t) => {
  t.after(resetBootAnchor);
  const file = path.join(tmpDir('w7132anchor-', t), 'daemon', 'boot-anchor.json');
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(bootedAtMs(), undefined, 'no anchor in this process: the rule is off');
  const root = path.join(tmpDir('w7132anchorslots-', t), 'players');
  lease(root, 'slot1-0', 1, Date.now() - 3600_000);
  assert.equal(slotFree(path.join(root, 'slot1-0'), pidAlive), pidState(1) === 'gone', 'without an anchor a lease whose pid answers holds');
  // the daemon starts 2 minutes after the boot
  assert.equal(initBootAnchor(file, BOOT + 120_000, 120), BOOT);
  const writtenMs = BOOT + 30 * 60_000; // a live lease written half an hour in
  // the wall clock is set 2 h forward at uptime 40 min: the raw boot reads 2 h later, the anchor does not move
  const after = { now: BOOT + 40 * 60_000 + 2 * 3600_000, up: 40 * 60 };
  assert.equal(bootedAtMs(after.now, after.up), BOOT);
  assert.equal(lockDeadSinceBoot(writtenMs, 4242, bootedAtMs(after.now, after.up), () => true), false, 'still live');
  assert.equal(lockDeadSinceBoot(writtenMs, 4242, after.now - after.up * 1000, () => true), true, 'what the raw boot would have said');
  // a restarted daemon (a deploy) after the step reads the anchor back
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, after.now + 60_000, after.up + 60), BOOT);
  // a clock set back moves it earlier at once
  assert.equal(bootedAtMs(BOOT + 50 * 60_000 - 3600_000, 50 * 60), BOOT - 3600_000);
  // after a reboot (the uptime is less than the one saved) it starts again
  await bootAnchorSaved();
  resetBootAnchor();
  const reboot = BOOT + 5 * 3600_000;
  assert.equal(initBootAnchor(file, reboot + 90_000, 90), reboot);
});

test('w7207: an anchor saved before this boot began is an earlier boot\'s (power flapping); warn-only, it is still taken; this boot\'s own anchor is not flagged', async (t) => {
  t.after(resetBootAnchor);
  const file = path.join(tmpDir('w7207anchor-', t), 'daemon', 'boot-anchor.json');
  await bootAnchorSaved();
  resetBootAnchor();
  // a long boot, then a cut: the anchor file says boot BOOT, last saved at uptime 3 h
  initBootAnchor(file, BOOT + 60_000, 60);
  bootedAtMs(BOOT + 3 * 3600_000, 3 * 3600);
  await bootAnchorSaved();
  // a short boot after it: 20 min, cut again. Its uptime (20 min) is less than the saved 3 h: started again, and since
  // w8850 with the line that says the save-time rule saw this restart too (server/w8850BootAnchorWarn.test.ts)
  await bootAnchorSaved();
  resetBootAnchor();
  const short = BOOT + 3 * 3600_000 + 30_000;
  assert.equal(initBootAnchor(file, short + 60_000, 60), short);
  assert.match(bootAnchorWarning ?? '', /an earlier boot's \(w7207, warn-only: the uptime, 60 s now, says so too/);
  bootedAtMs(short + 20 * 60_000, 20 * 60);
  await bootAnchorSaved();
  // the next boot comes up 10 s after that cut and its daemon starts at uptime 25 min (longer than the short boot ran):
  // the uptime test alone takes the short boot's anchor; its last save (the short boot's minute 20) is before this boot began
  await bootAnchorSaved();
  resetBootAnchor();
  const next = short + 20 * 60_000 + 10_000;
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(anchorFromEarlierBoot(s, next), true);
  assert.equal(initBootAnchor(file, next + 25 * 60_000, 25 * 60), short, 'warn-only: the earlier boot is still taken (fewer locks dead)');
  assert.match(bootAnchorWarning ?? '', /an earlier boot's \(w7207, warn-only/);
  // a lease the short boot left (written at its minute 10) is not before this (taken) boot: held, as before; the raw boot frees it
  const shortLease = short + 10 * 60_000;
  assert.equal(lockDeadSinceBoot(shortLease, 4242, bootedAtMs(next + 25 * 60_000, 25 * 60), () => true), false);
  assert.equal(lockDeadSinceBoot(shortLease, 4242, next, () => true), true, 'what enforcing would free');
  // this boot's own anchor, read back by a restarted daemon (a deploy), is not flagged, even after a 2 h forward clock step
  assert.equal(anchorFromEarlierBoot(JSON.parse(fs.readFileSync(file, 'utf8')), next), false);
  // the running daemon saved at its minute 39, after the step (it saves once a minute)
  bootedAtMs(next + 39 * 60_000 + 2 * 3600_000, 39 * 60);
  await bootAnchorSaved();
  await bootAnchorSaved();
  resetBootAnchor();
  initBootAnchor(file, next + 40 * 60_000 + 2 * 3600_000, 40 * 60);
  assert.equal(bootAnchorWarning, undefined, 'saved each minute with the stepped clock, so not older than the raw boot');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).suspect?.boot, short, 'the verdict of the first start is carried on');
  // the known gap: a restart whose last save came before a step larger than that save's uptime reads this boot's anchor as
  // older (shown on a file without the verdict); warn-only keeps it, so nothing more is freed
  const f = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete f.suspect;
  fs.writeFileSync(file, JSON.stringify(f));
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, next + 41 * 60_000 + 50 * 3600_000, 41 * 60), short);
  assert.match(bootAnchorWarning ?? '', /warn-only/);
  // a torn save time with no usable fields is an earlier boot's (not this boot's proof)
  assert.equal(anchorFromEarlierBoot({}, next), true);
  assert.equal(anchorSavedMs({ boot: 1000, uptime: 2, at: 'x' }), 3000);
});

test('w7207 review (w7214): the earlier-boot verdict stays in the anchor file across saves and restarts, and goes once the anchor moves; nothing changes the boot taken', async (t) => {
  t.after(resetBootAnchor);
  const file = path.join(tmpDir('w7214anchor-', t), 'daemon', 'boot-anchor.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const short = BOOT;
  const next = BOOT + 20 * 60_000 + 10_000;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // the short boot's last save: at its minute 20
  fs.writeFileSync(file, JSON.stringify({ boot: short, uptime: 1200, at: new Date(short + 1200_000).toISOString() }));
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, next + 25 * 60_000, 25 * 60), short, 'warn-only: taken');
  assert.deepEqual(read().suspect, { boot: short, saved: new Date(short + 1200_000).toISOString() }, 'the verdict is in the file');
  bootedAtMs(next + 26 * 60_000, 26 * 60);
  await bootAnchorSaved();
  assert.equal(read().suspect?.boot, short, 'kept in the once-a-minute save');
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, next + 30 * 60_000, 30 * 60), short);
  assert.equal(bootAnchorWarning, undefined, 'a restarted daemon does not log it again');
  assert.equal(read().suspect?.boot, short, 'but carries it on');
  // a clock set back far enough that the raw boot is earlier than the suspect one: the anchor moves and the verdict goes
  bootedAtMs(next + 31 * 60_000 - 3 * 3600_000, 31 * 60);
  await bootAnchorSaved();
  assert.equal(read().suspect, undefined);
  // the slack's edge: saved exactly ANCHOR_SAVE_SLACK_MS before the raw boot is this boot's; 1 ms more is an earlier boot's
  assert.equal(anchorFromEarlierBoot({ at: new Date(next - 5_000).toISOString() }, next), false);
  assert.equal(anchorFromEarlierBoot({ at: new Date(next - 5_001).toISOString() }, next), true);
  // a corrupt but valid boot (beyond what a Date can print) is still taken as before, never the later raw boot
  fs.writeFileSync(file, JSON.stringify({ boot: -1e17, uptime: 10, at: '2026-11-01T00:00:00.000Z' }));
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, next + 3600_000, 3600), -1e17);
  assert.match(bootAnchorWarning ?? '', /-100000000000000000/);
});

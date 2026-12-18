// w8850: the boot anchor's warn line (w7207, warn-only) after a real restart of the computer. Before it, the line was
// written only when the uptime test had MISSED the restart (a boot shorter than this boot's uptime at daemon start); a
// daemon starts about a minute into a boot, so five real restarts in the warn week left no line. Injected clocks only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ANCHOR_TMP_FRESH_MS, bootAnchorWarning, bootAnchorSaved, bootedAtMs, initBootAnchor, resetBootAnchor, sweepAnchorTmp } from '../machine/pids.ts';
import { tmpDir } from './testTmp.ts';

const BOOT = Date.parse('2026-12-01T18:31:44Z'); // BEAST's boot after an unclean restart
const HOUR = 3600_000;
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as { boot: number; uptime: number; at: string; suspect?: unknown };
const EARLIER = /an earlier boot's \(w7207, warn-only/; // what the evidence pass greps daemon.log for

/** A daemon that started `startS` into the boot at `boot` and ran, saving each minute, until uptime `untilS`. */
async function daemonRan(file: string, boot: number, startS: number, untilS: number): Promise<string | undefined> {
  await bootAnchorSaved();
  resetBootAnchor();
  initBootAnchor(file, boot + startS * 1000, startS);
  const warned = bootAnchorWarning;
  for (let up = startS + 60; up <= untilS; up += 60) {
    bootedAtMs(boot + up * 1000, up);
    await bootAnchorSaved();
  }
  return warned;
}

function anchorFile(t: NonNullable<Parameters<typeof tmpDir>[1]>, prefix: string) {
  t.after(resetBootAnchor);
  return path.join(tmpDir(prefix, t), 'daemon', 'boot-anchor.json');
}

test('w8850: a clean restart of the computer (daemon up 70 s into the new boot, anchor saved at a longer uptime) logs one warn line and starts the anchor again', async (t) => {
  const file = anchorFile(t, 'w8850clean-');
  assert.equal(await daemonRan(file, BOOT, 70, 6 * 3600), undefined, 'the first start of a root: no anchor yet, no line');
  assert.equal(read(file).uptime, 6 * 3600 - 50);
  // shut down cleanly at 6 h, back 40 s later; the daemon starts 70 s in
  const boot2 = BOOT + 6 * HOUR + 40_000;
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, boot2 + 70_000, 70), boot2, 'the anchor starts again at this boot, as before');
  assert.match(bootAnchorWarning ?? '', EARLIER, 'one line for the restart');
  assert.match(bootAnchorWarning ?? '', /starts again at 2026-12-02T00:32:24\.000Z as before/);
  assert.equal(read(file).boot, boot2);
  assert.equal(read(file).suspect, undefined, 'this boot\'s own anchor carries no suspect mark: player_slots.py still frees by it');
});

test('w8850: an unclean restart (a power cut: the last save is up to a minute old) logs one warn line too', async (t) => {
  const file = anchorFile(t, 'w8850cut-');
  await daemonRan(file, BOOT, 65, 65 + 47 * 60); // the last save 47 min in; the power goes 59 s later, before the next
  const boot2 = BOOT + (65 + 47 * 60 + 59) * 1000 + 25_000;
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, boot2 + 77_000, 77), boot2);
  assert.match(bootAnchorWarning ?? '', EARLIER);
  assert.equal(read(file).suspect, undefined);
  // power flapping, the case that already warned: the boot was shorter than this one's uptime at daemon start, so the
  // uptime test keeps its anchor; still one line, and the mark
  const boot3 = boot2 + 100_000; // it went down 3 s after that save; now the daemon starts 90 s in, past the saved 77 s
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, boot3 + 90_000, 90), boot2, 'warn-only: kept');
  assert.match(bootAnchorWarning ?? '', /an earlier boot's \(w7207, warn-only: kept/);
  assert.deepEqual(read(file).suspect, { boot: boot2, saved: new Date(boot2 + 77_000).toISOString() });
});

test('w8850: each restart of the computer logs exactly one line; daemon restarts within the boot log none', async (t) => {
  const file = anchorFile(t, 'w8850count-');
  const lines: string[] = [];
  const start = async (boot: number, startS: number, untilS: number) => {
    const w = await daemonRan(file, boot, startS, untilS);
    if (w) lines.push(w);
  };
  await start(BOOT, 70, 3600);
  await start(BOOT, 3600 + 5, 2 * 3600); // an update restarts the daemon 5 s after its last save
  await start(BOOT, 2 * 3600 + 90, 2 * 3600 + 90); // a crash, back 90 s later (past a missed save)
  await start(BOOT, 2 * 3600 + 91, 3 * 3600); // and again 1 s after that start's save
  assert.deepEqual(lines, [], 'a plain daemon restart: no line');
  assert.equal(read(file).boot, BOOT);
  const boot2 = BOOT + 3 * HOUR + 30_000;
  await start(boot2, 66, 1800); // the computer restarts
  assert.equal(lines.length, 1);
  await start(boot2, 1800 + 20, 3600); // the daemon restarts in the new boot: no second line for the same restart
  await start(boot2, 3600 + 20, 2 * 3600);
  assert.equal(lines.length, 1, 'one line per restart of the computer, not per daemon start');
  const boot3 = boot2 + 2 * HOUR + 30_000;
  await start(boot3, 75, 600);
  assert.equal(lines.length, 2);
  assert.ok(lines.every((l) => EARLIER.test(l)));
  assert.equal(read(file).boot, boot3);
});

test('w8850: a forward clock step within a boot (BEAST: 2.06 s) logs no line, at a restart of the daemon or without one', async (t) => {
  const file = anchorFile(t, 'w8850step-');
  await daemonRan(file, BOOT, 70, 3600);
  const STEP = 2_060;
  // the clock steps forward 2.06 s; the running daemon's anchor does not move
  assert.equal(bootedAtMs(BOOT + 3660_000 + STEP, 3660), BOOT);
  assert.equal(bootAnchorWarning, undefined);
  // the daemon restarts after the step
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, BOOT + 3700_000 + STEP, 3700), BOOT, 'the anchor is kept');
  assert.equal(bootAnchorWarning, undefined, 'no line for a clock step');
  assert.equal(read(file).suspect, undefined);
  // a step of an hour, far past the slack, with an anchor saved an hour into the boot: still this boot's, no line
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, BOOT + 3800_000 + STEP + HOUR, 3800), BOOT);
  assert.equal(bootAnchorWarning, undefined);
  // and a restart of the computer after a step still logs its one line
  const boot2 = BOOT + 2 * HOUR + STEP + HOUR;
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, boot2 + 70_000, 70), boot2);
  assert.match(bootAnchorWarning ?? '', EARLIER);
});

test('w8850: a restart of the computer whose clock was set back past the last save still logs one line, a different one', async (t) => {
  const file = anchorFile(t, 'w8850back-');
  await daemonRan(file, BOOT, 70, 3600);
  // back up with the wall clock 2 h behind: the save reads as later than this boot began, but the uptime went back
  const boot2 = BOOT + HOUR + 30_000 - 2 * HOUR;
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, boot2 + 70_000, 70), boot2, 'starts again, as before');
  assert.match(bootAnchorWarning ?? '', /the uptime went back to 70 s: an earlier boot's that the save time misses.*\(w7207, warn-only/);
  assert.doesNotMatch(bootAnchorWarning ?? '', EARLIER, 'not counted as a restart the save-time rule saw');
});

test('w8850: temp files left beside the anchor by interrupted saves are removed at daemon start; a running process\'s fresh one is kept', async (t) => {
  const file = anchorFile(t, 'w8850tmp-');
  const dir = path.dirname(file);
  await daemonRan(file, BOOT, 70, 600);
  const stray = path.join(dir, 'boot-anchor.json.73100.tmp'); // BEAST's
  const mine = path.join(dir, `boot-anchor.json.${process.pid}.tmp`);
  const other = path.join(dir, 'boot-anchor.json.bak'); // not a save's temp file: left alone
  for (const f of [stray, mine, other]) fs.writeFileSync(f, '{"boot":1');
  // a live process's (another daemon of this root, mid-save) is kept while fresh, and goes once it is old
  assert.equal(sweepAnchorTmp(file, () => true), 1, 'only this process\'s own stale one');
  assert.ok(fs.existsSync(stray) && !fs.existsSync(mine));
  assert.equal(sweepAnchorTmp(file, () => true, Date.now() + ANCHOR_TMP_FRESH_MS + 1000), 1);
  assert.ok(!fs.existsSync(stray));
  // a dead process's goes at once, through initBootAnchor
  fs.writeFileSync(stray, '{"boot":1');
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, BOOT + 700_000, 700), BOOT);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['boot-anchor.json', 'boot-anchor.json.bak']);
  assert.equal(read(file).boot, BOOT, 'the anchor itself is untouched');
});

test('w8850: a save that fails leaves no temp file behind', async (t) => {
  const file = anchorFile(t, 'w8850fail-');
  fs.mkdirSync(file, { recursive: true }); // the anchor's path is a folder: the rename over it is refused
  await bootAnchorSaved();
  resetBootAnchor();
  assert.equal(initBootAnchor(file, BOOT + 70_000, 70), BOOT, 'the anchor in memory still holds');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['boot-anchor.json']);
});

test('w9764: the minute\'s save runs off the event loop, one at a time, and the newest anchor asked for meanwhile is the one left', async (t) => {
  const file = anchorFile(t, 'w9764save-');
  await bootAnchorSaved();
  resetBootAnchor();
  initBootAnchor(file, BOOT + 60_000, 60);
  bootedAtMs(BOOT + 3 * 3600_000, 3 * 3600);
  assert.equal(read(file).uptime, 60, 'not written on the caller\'s turn');
  // the clock set back twice while the save runs: both move the anchor; the later one is written after it
  bootedAtMs(BOOT + 3 * 3600_000 + 1000 - HOUR, 3 * 3600 + 1);
  bootedAtMs(BOOT + 3 * 3600_000 + 2000 - 2 * HOUR, 3 * 3600 + 2);
  await bootAnchorSaved();
  assert.deepEqual([read(file).boot, read(file).uptime], [BOOT - 2 * HOUR, 3 * 3600 + 2]);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['boot-anchor.json'], 'no temp file left');
});

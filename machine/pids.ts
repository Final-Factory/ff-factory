// Whether a process lives, and whether a lock its pid holds can still be live after the machine restarted (w7132).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { perProject } from '../server/projectRun.ts';

/**
 * Whether a process lives. Node's signal 0 checks a native pid on Windows too (libuv uv_kill: OpenProcess, then
 * GetExitCodeProcess for STILL_ACTIVE; it never terminates). EPERM means a process with that pid EXISTS but this one may
 * not signal it: another user's, or on Windows a protected or higher-integrity one (OpenProcess ERROR_ACCESS_DENIED).
 * So EPERM-means-alive is right for "does pid N run", on Windows, macOS and Linux alike; it is wrong only as "does the
 * holder that wrote pid N run", because the system hands a dead holder's pid to another process. A lock read with it
 * also needs lockDeadSinceBoot (w7132: lothlaptop, 2026-11-29, pids 35188 and 6336 of leases from before a power cut
 * answered EPERM after the reboot and held player slot1 for 12 h).
 */
export function pidAlive(pid: number): boolean {
  return pidState(pid) !== 'gone';
}

/** 'ours': it runs and this process may signal it; 'foreign': it runs but EPERM (another user's, protected); 'gone'. */
export function pidState(pid: number): 'ours' | 'foreign' | 'gone' {
  if (!Number.isInteger(pid) || pid <= 0) return 'gone';
  try {
    process.kill(pid, 0);
    return 'ours';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? 'foreign' : 'gone';
  }
}

/** The boot as this moment's clocks say it (ms since the epoch): wall clock less os.uptime, as the daemon's hello sends bootedAt. */
export const rawBootMs = (now = Date.now(), uptimeS = os.uptime()): number => now - uptimeS * 1000;

/**
 * w7132 review: the boot lock readers use, the EARLIEST rawBootMs seen in this boot. A wall clock set forward moves
 * rawBootMs later by the step (os.uptime does not move: Windows GetTickCount64, Linux CLOCK_BOOTTIME, macOS kern.boottime,
 * which XNU shifts with the step), so a live lock written before the step would read as written before the boot. The
 * earliest one does not move with a forward step. It is kept in `file` (the daemon's <root>/daemon/boot-anchor.json) with
 * the uptime it was last seen at, so a restarted daemon keeps it: the same boot while os.uptime is at least that uptime
 * (uptime never goes back within a boot); after a reboot it starts again. A process that never called initBootAnchor
 * has no anchor: bootedAtMs answers undefined and the before-boot rule is off there (the old answer: held).
 */
/** The anchor file's verdict (w7207 review): the earlier boot's anchor this boot took, kept while it is still the anchor. */
export type AnchorSuspect = { boot: number; saved?: string };
type Anchor = { file?: string; boot: number; savedUptime: number; suspect?: AnchorSuspect };
interface BootAnchorState {
  anchor?: Anchor;
  warning?: string;
  saving?: Promise<void>;
  saveNext?: { a: Anchor; file: string; text: string; uptimeS: number };
}
const bootState = perProject<BootAnchorState>();
const stateOf = (): BootAnchorState => (bootState.now ??= {});

/**
 * w7207 (review of game PR #4534): how far the anchor's last save may lie before this boot's raw start and still be this
 * boot's. Every save of an earlier boot happened before that boot ended, so before this boot began; a save of this boot
 * came after its start. `uptime >= saved uptime` alone takes an earlier boot's anchor whenever that boot ran less long
 * than this one has (power flapping: a short boot, a cut, a longer one). A few seconds cover the clocks' rounding (os.uptime
 * is whole seconds on some systems); a clock set back since the save makes an earlier boot's anchor look newer (it is then
 * taken, an earlier boot: fewer locks dead, the safe side). A clock set forward by more than the uptime the last save was
 * made at plus this makes this boot's own anchor look older to a reader before the next save (about 1 min). And a daemon
 * that starts again in that gap (an update, a crash: its last save is from before the step) marks this boot's own anchor
 * `suspect`, and keeps that mark for the rest of the boot, since its saves carry it while the anchor's boot is unchanged
 * (w7217 review P3 on #1754). Warn-only, so that costs only what the mark costs: player_slots.py frees no before-boot
 * lease in that boot. Starting the anchor again on that mark (enforce, w7221) would start it at the stepped raw boot,
 * which a forward step has moved later, so it must not do that for a gap that a clock step could explain.
 * Chosen over a boot id: Linux has /proc/sys/kernel/random/boot_id and macOS kern.bootsessionuuid, but Windows has none a
 * process reads without a subprocess or the registry, and the save time works the same on all three.
 */
export const ANCHOR_SAVE_SLACK_MS = 5_000;

/** The anchor file's last save (ms): its `at`, or its boot plus its uptime when that is later or `at` is unreadable. */
export function anchorSavedMs(s: { boot?: unknown; uptime?: unknown; at?: unknown }): number | undefined {
  const at = typeof s.at === 'string' ? Date.parse(s.at) : NaN;
  const sum = typeof s.boot === 'number' && typeof s.uptime === 'number' ? s.boot + s.uptime * 1000 : NaN;
  const best = Math.max(Number.isFinite(at) ? at : -Infinity, Number.isFinite(sum) ? sum : -Infinity);
  return Number.isFinite(best) ? best : undefined;
}

/** Whether an anchor file read back is an earlier boot's by its last save (w7207): saved before this boot's raw start. */
export const anchorFromEarlierBoot = (s: { boot?: unknown; uptime?: unknown; at?: unknown }, rawBoot: number): boolean => {
  const saved = anchorSavedMs(s);
  return saved === undefined || saved < rawBoot - ANCHOR_SAVE_SLACK_MS;
};

/**
 * w7207 warn-only (lothsahn's lockout rule: a change in what gets freed ships warn-only first): an anchor that passes the
 * uptime test but was saved before this boot began is still taken, as before, and initBootAnchor says so here for the
 * daemon to log. Taking it keeps the earlier boot, so fewer locks read as dead: the old answer. Turning it on (start the
 * anchor again instead) is a later stage, once those lines have shown only earlier boots' anchors. The verdict is kept in
 * the file as `suspect` (w7214 review P2: each save writes a fresh `at`, which would hide the earlier boot from readers),
 * in every save while the anchor is still that boot, and dropped once a raw boot earlier than it moves the anchor; a
 * restarted daemon carries it on. Readers that can take the anchor less (player_slots.py) treat a suspect one as none.
 * w8850: the line is written for EVERY restart of the computer the file shows, once each: also when the uptime went back
 * and the anchor starts again anyway (no `suspect` then: the new anchor is this boot's own), since that is nearly every
 * real restart and the warn period must show what the save-time rule makes of them. A daemon restart within a boot and a
 * forward clock step no larger than the saved uptime plus the slack write none.
 */
export let bootAnchorWarning: string | undefined;
/** Per-project boot anchor warning (w11567 step 5). */
export const bootAnchorWarningNow = (): string | undefined => bootState.now?.warning;

const iso = (ms: number) => (Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : String(ms));

export function initBootAnchor(file: string | undefined, now = Date.now(), uptimeS = os.uptime()): number {
  let boot = rawBootMs(now, uptimeS);
  let suspect: AnchorSuspect | undefined;
  const st = stateOf();
  let warn: string | undefined;
  if (file) {
    sweepAnchorTmp(file);
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8')) as { boot?: number; uptime?: number; at?: string; suspect?: { boot?: unknown } };
      if (typeof s.boot === 'number' && typeof s.uptime === 'number' && uptimeS >= s.uptime) {
        const raw = boot;
        boot = Math.min(boot, s.boot); // first, as before: nothing below may change the boot taken (w7214 review P3)
        if (boot === s.boot && s.suspect && typeof s.suspect === 'object' && s.suspect.boot === s.boot) {
          suspect = s.suspect as AnchorSuspect; // a restarted daemon keeps the verdict
        } else if (boot === s.boot && anchorFromEarlierBoot(s, raw)) {
          suspect = { boot: s.boot, ...(typeof s.at === 'string' ? { saved: s.at } : {}) };
          warn =
            `boot anchor: ${file} was last saved ${s.at ?? '?'} (uptime ${s.uptime} s), before this boot began ` +
            `${iso(raw)}: an earlier boot's (w7207, warn-only: kept, so its boot ${iso(s.boot)} is used)`;
        }
      } else if (typeof s.boot === 'number' && typeof s.uptime === 'number') {
        // w8850: the uptime went back, so the computer restarted and the anchor starts again here, as before. Say what the
        // save-time rule (anchorFromEarlierBoot) makes of the same file, one line per restart: until this line, the rule
        // spoke only when the uptime test had missed the restart (a boot shorter than this one's uptime at daemon start),
        // and a daemon starts about a minute into a boot, so no restart in the warn week left a line (5 of 5, 0 lines).
        // No `suspect` here: the anchor written below is this boot's own, and a suspect one frees nothing in player_slots.py.
        warn = anchorFromEarlierBoot(s, boot)
          ? `boot anchor: ${file} was last saved ${s.at ?? '?'} (uptime ${s.uptime} s), before this boot began ` +
            `${iso(boot)}: an earlier boot's (w7207, warn-only: the uptime, ${uptimeS} s now, says so too, so the anchor ` +
            `starts again at ${iso(boot)} as before; its boot was ${iso(s.boot)})`
          : `boot anchor: ${file} was last saved ${s.at ?? '?'} (uptime ${s.uptime} s), not before this boot began ` +
            `${iso(boot)}, but the uptime went back to ${uptimeS} s: an earlier boot's that the save time misses, a clock ` +
            `set back since (w7207, warn-only: the anchor starts again at ${iso(boot)} as before; its boot was ${iso(s.boot)})`;
      }
    } catch {
      // none yet, or unreadable: this boot starts its anchor here
    }
  }
  st.warning = warn;
  bootAnchorWarning = warn;
  st.anchor = { file, boot, savedUptime: -1, ...(suspect ? { suspect } : {}) };
  save(st, uptimeS, now);
  return boot;
}

/**
 * w8850: the temp files earlier saves left beside the anchor (`<file>.<pid>.tmp`): a daemon killed between its write and
 * its rename, or a rename the system refused (BEAST kept boot-anchor.json.73100.tmp). Nothing reads them, and each failed
 * save would add one. Removed at daemon start unless a running process's fresh one: another daemon of this root that is
 * mid-save (an update's hand-over) keeps the file it is about to rename. Answers how many it removed.
 */
export const ANCHOR_TMP_FRESH_MS = 60_000;
export function sweepAnchorTmp(file: string, alive: (pid: number) => boolean = pidAlive, nowMs = Date.now()): number {
  let removed = 0;
  try {
    const dir = path.dirname(file);
    const base = path.basename(file);
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(`${base}.`) || !name.endsWith('.tmp')) continue;
      const pid = name.slice(base.length + 1, -'.tmp'.length);
      if (!/^\d+$/.test(pid)) continue;
      const tmp = path.join(dir, name);
      try {
        if (Number(pid) !== process.pid && alive(Number(pid)) && nowMs - fs.statSync(tmp).mtimeMs < ANCHOR_TMP_FRESH_MS) continue;
        fs.unlinkSync(tmp);
        removed++;
      } catch {
        // gone meanwhile, or not ours to remove: the next start tries again
      }
    }
  } catch {
    // no folder yet
  }
  return removed;
}

/** What a save writes now: the anchor's boot, the uptime and the time, and a suspect verdict of this boot. */
function anchorText(a: Anchor, uptimeS: number, now: number): string {
  const suspect = a.suspect && a.suspect.boot === a.boot ? { suspect: a.suspect } : {};
  return JSON.stringify({ boot: a.boot, uptime: uptimeS, at: new Date(now).toISOString(), ...suspect });
}

/** The daemon start's save (initBootAnchor), on the event loop: once per start, before anything else waits on it. */
function save(st: BootAnchorState, uptimeS: number, now = Date.now()) {
  const anchor = st.anchor;
  if (!anchor?.file) return;
  const tmp = `${anchor.file}.${process.pid}.tmp`;
  try {
    // w7132 review: written to a temp file, flushed, then renamed over the old one, so a daemon killed mid-write leaves
    // the last whole anchor (a torn file would start the anchor again at a boot a forward clock step has moved later).
    fs.mkdirSync(path.dirname(anchor.file), { recursive: true });
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, anchorText(anchor, uptimeS, now));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, anchor.file);
    anchor.savedUptime = uptimeS;
  } catch {
    // the anchor in memory still holds for this process
    try {
      fs.unlinkSync(tmp); // w8850: a save that failed (a rename the system refused) leaves no temp file behind
    } catch {
      // none was written
    }
  }
}

/**
 * w9764: the minute's save, off the event loop (fs.promises: the same temp file, fsync and rename as save). On BEAST's F: Dev
 * Drive the synchronous one's close held the daemon's event loop 9.7 s (daemon.log stall profile, 2026-12-18). One at a time;
 * asks while one runs are folded into one save of the newest anchor after it.
 */
function saveLater(st: BootAnchorState, uptimeS: number, now: number) {
  const anchor = st.anchor;
  if (!anchor?.file) return;
  st.saveNext = { a: anchor, file: anchor.file, text: anchorText(anchor, uptimeS, now), uptimeS };
  if (st.saving) return;
  st.saving = (async () => {
    while (st.saveNext) {
      const { a, file, text, uptimeS: up } = st.saveNext;
      st.saveNext = undefined;
      const tmp = `${file}.${process.pid}.tmp`;
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const fh = await fs.promises.open(tmp, 'w');
        try {
          await fh.writeFile(text);
          await fh.sync();
        } finally {
          await fh.close();
        }
        await fs.promises.rename(tmp, file);
        if (a.savedUptime < up) a.savedUptime = up;
      } catch {
        // the anchor in memory still holds for this process
        await fs.promises.unlink(tmp).catch(() => {}); // w8850: a save that failed leaves no temp file behind
      }
    }
  })().finally(() => {
    st.saving = undefined;
  });
}

/** The minute's saves asked for so far, written (tests; w9764). */
export async function bootAnchorSaved(): Promise<void> {
  const st = bootState.now;
  while (st?.saving) await st.saving;
}

/** This boot's anchor, folding in the moment's rawBootMs (undefined without initBootAnchor). Saved once a minute or when it moves. */
export function bootedAtMs(now = Date.now(), uptimeS = os.uptime()): number | undefined {
  const st = bootState.now;
  const anchor = st?.anchor;
  if (!anchor) return undefined;
  const raw = rawBootMs(now, uptimeS);
  const moved = raw < anchor.boot;
  if (moved) {
    anchor.boot = raw;
    anchor.suspect = undefined; // an earlier raw boot than the suspect one: that one is no longer the anchor
  }
  if (moved || (uptimeS - anchor.savedUptime >= 60 && !st.saving)) saveLater(st, uptimeS, now);
  return anchor.boot;
}

/** Tests: forget this process's anchor. */
export const resetBootAnchor = () => {
  bootState.now = undefined;
  bootAnchorWarning = undefined;
};

/**
 * How far before the boot a lock may be written and still be a live one's, for a wall clock set forward after it was
 * written (an NTP step in the first minutes after boot): a lock's time and the boot come from the same clock, so only a
 * forward step later than the write can put a lock written after boot before it.
 */
export const BOOT_CLOCK_SLACK_MS = 10 * 60_000;

/**
 * w7132: whether a lock (a player-slot lease, a bench ticket) written at `writtenMs` by holder `pid` on THIS computer is
 * dead because the computer booted since: every process that ran before a boot ended with it, so its pid, if it answers
 * now, is another process's. Written more than BOOT_CLOCK_SLACK_MS before the boot: dead, whatever the pid answers.
 * Written within the slack before it: dead unless the pid runs as ours (a holder we may signal: the daemon's own owner
 * process, a worker's player_slots.py or bench_queue.py helper); a foreign (EPERM) pid there is a system process that took
 * the number. Written after the boot, or `boot` unknown (undefined: a test's injected world), it says nothing (false).
 * Known gap (w7206 review P3): the anchor is the earliest boot the daemon has seen, so a wall clock set forward by more than
 * the slack BEFORE the daemon first starts in a boot moves the anchor too; a lock written before that step (by a process
 * the daemon did not start, in those first minutes) can then read as before the boot. A guess, not measured: a step that
 * large comes from a wrong hardware clock, and is rare.
 */
export function lockDeadSinceBoot(writtenMs: number, pid: number, boot: number | undefined, ours: (pid: number) => boolean = (p) => pidState(p) === 'ours'): boolean {
  if (boot === undefined || !Number.isFinite(writtenMs) || !Number.isFinite(boot) || writtenMs >= boot) return false;
  if (writtenMs < boot - BOOT_CLOCK_SLACK_MS) return true;
  return !ours(pid);
}

/**
 * The boot a lock reader uses with the `alive` it was given: the real one with the system's own check (pidAlive), none
 * with one a test injects, which stands for a world of its own pids and its own boot (tests pass `boot` to set one).
 */
export const bootFor = (alive: (pid: number) => boolean, boot?: number): number | undefined => boot ?? (alive === pidAlive ? bootedAtMs() : undefined);

/** The daemon's anchor file (initBootAnchor). */
export const bootAnchorFile = (root: string) => path.join(root, 'daemon', 'boot-anchor.json');

/** The "runs as ours" check that goes with `alive`: the system's for pidAlive, the injected world's own otherwise. */
export const oursFor = (alive: (pid: number) => boolean): ((pid: number) => boolean) => (alive === pidAlive ? (p) => pidState(p) === 'ours' : alive);

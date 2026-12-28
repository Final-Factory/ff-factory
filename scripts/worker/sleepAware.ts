/**
 * w9199: an update's waits that do not count the time the machine slept. m5 (a MacBook on battery, in Maintenance Sleep,
 * waking for a few seconds about every 15 min) rolled back two updates on 2026-12-14 (jobs 750f6578 and b218f34d) whose new
 * daemon had started and connected: the installer's wait (worker.ts update) and the job's (linkJob.ts) read Date.now, so
 * 897, 680 and 1037 s of sleep counted as the new daemon's silence, and caffeinate's PreventSystemSleep does not hold on
 * battery. Every OS's updater runs the same TypeScript waits, so the fix is the same on macOS, Windows and Linux.
 *
 * - awakeClock: wall time less the gaps where this process did not run (a timer due every tickMs that fires more than
 *   gapMs late: the machine slept, or the whole process was frozen). Pure over the `now` it is given, so tests feed it a
 *   simulated sleep gap.
 * - waitForDaemon: the installer's wait for the portal to see the new daemon, on that clock. A machine that slept during it
 *   and whose new daemon started is deferred, not failed, once SLEEP_DEFER_MS of wall time has gone by: the code stays, and
 *   the portal sends the update again later (server/machineRollout.ts, `deferred`).
 * - asleepBeforeStart: on battery and slept within SLEEP_RECENT_MS, so the update is deferred before anything changes.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** A tick more than this late past its due counts as time asleep (a poll's HTTP call or a restart never blocks the loop). */
export const SLEEP_GAP_MS = 30_000;
export const SLEEP_TICK_MS = 5_000;
/**
 * Wall time a wait that saw sleep goes on before it ends deferred: under the portal's own wait for the job's report
 * (server/machines.ts LINK_UPDATE_MS, 90 min) less a slow install (ROLLOUT_LIMITS.installMs, 15 min) and the put-back.
 */
export const SLEEP_DEFER_MS = 45 * 60_000;
/** A machine on battery that slept this recently is likely sleeping on and off (Maintenance Sleep): not updated now. */
export const SLEEP_RECENT_MS = 30 * 60_000;

export interface AwakeClock {
  /** Milliseconds since the clock started, less the time asleep. */
  awake(): number;
  /** Milliseconds asleep since the clock started. */
  slept(): number;
  /** Wall milliseconds since the clock started. */
  wall(): number;
  stop(): void;
}

export function awakeClock(now: () => number = Date.now, o: { tickMs?: number; gapMs?: number; timer?: boolean } = {}): AwakeClock {
  const tickMs = o.tickMs ?? SLEEP_TICK_MS;
  const gapMs = o.gapMs ?? SLEEP_GAP_MS;
  const start = now();
  let last = start;
  let asleep = 0;
  const tick = () => {
    const t = now();
    const d = t - last;
    if (d > tickMs + gapMs) asleep += d - tickMs;
    last = t;
  };
  const timer = o.timer === false ? undefined : setInterval(tick, tickMs);
  timer?.unref();
  return {
    awake: () => {
      tick();
      return last - start - asleep;
    },
    slept: () => {
      tick();
      return asleep;
    },
    wall: () => now() - start,
    stop: () => clearInterval(timer),
  };
}

export interface PowerState {
  onBattery?: boolean;
  /** When the machine last went to sleep (ms since the epoch), if it did since it booted. */
  lastSleepAt?: number;
}

/** sysctl kern.sleeptime's `{ sec = 1765720000, usec = 1 } ...` as ms; 0 (never slept since boot) is undefined. Exported for tests. */
export function parseSleepTime(out: string): number | undefined {
  const m = /sec\s*=\s*(\d+)/.exec(out);
  const sec = m ? Number(m[1]) : 0;
  return sec > 0 ? sec * 1000 : undefined;
}

/** pmset -g batt's first line names the source: "Now drawing from 'Battery Power'". Exported for tests. */
export function parsePmsetBatt(out: string): boolean | undefined {
  const m = /drawing from '([^']+)'/.exec(out);
  return m ? /battery/i.test(m[1]) : undefined;
}

function run(cmd: string, args: string[]): string | undefined {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch {
    return undefined;
  }
}

/** Whether a Linux machine runs on battery: a Mains supply that is offline, or a battery discharging with no Mains. */
function linuxOnBattery(dir = '/sys/class/power_supply'): boolean | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  const read = (n: string, f: string) => {
    try {
      return fs.readFileSync(path.join(dir, n, f), 'utf8').trim();
    } catch {
      return undefined;
    }
  };
  const mains = names.filter((n) => read(n, 'type') === 'Mains');
  if (mains.length) return !mains.some((n) => read(n, 'online') === '1');
  const bats = names.filter((n) => read(n, 'type') === 'Battery');
  return bats.length ? bats.some((n) => read(n, 'status') === 'Discharging') : undefined;
}

/** This machine's power source and last sleep, where the OS says (macOS: both; Linux: the power source; Windows: neither). */
export function powerState(platform: NodeJS.Platform = process.platform): PowerState {
  if (platform === 'darwin') {
    const batt = run('pmset', ['-g', 'batt']);
    const sleep = run('sysctl', ['-n', 'kern.sleeptime']);
    return { onBattery: batt === undefined ? undefined : parsePmsetBatt(batt), lastSleepAt: sleep === undefined ? undefined : parseSleepTime(sleep) };
  }
  if (platform === 'linux') return { onBattery: linuxOnBattery() };
  return {};
}

/** "machine asleep on battery, update deferred" and why, when an update should not start now. Exported for tests. */
export function asleepBeforeStart(p: PowerState, now: number): string | undefined {
  if (!p.onBattery || p.lastSleepAt === undefined) return undefined;
  const ago = now - p.lastSleepAt;
  if (ago < 0 || ago > SLEEP_RECENT_MS) return undefined;
  return `machine asleep on battery, update deferred: it runs on battery and slept ${Math.round(ago / 60_000)} min ago (it sleeps on and off; the update would count that sleep as a dead daemon), so nothing was changed; an update of the rollout after a deploy is sent again later (w9199)`;
}

/** The note of an update whose wait saw the machine sleep. Exported for tests. */
export function deferredNote(slept: number, p: PowerState): string {
  const power = p.onBattery ? 'on battery' : p.onBattery === false ? 'on mains power' : 'its power source unknown';
  return `machine asleep on battery, update deferred: it slept ${Math.round(slept / 1000)} s of the wait for its new daemon (${power}); the new code stays in place and its daemon started, so nothing was put back, and the portal looks again later (w9199)`;
}

export interface DaemonWait<V> {
  look: () => Promise<V>;
  ok: (v: V) => boolean;
  refused: (v: V) => boolean;
  /** The new daemon writes its log (still starting): waited for, never restarted. */
  busy: () => boolean;
  /** The new daemon wrote a start of its own since the install, and is not in a crash loop. */
  started: () => boolean;
  restart: () => Promise<void>;
  quietMs: number;
  maxMs: number;
  clock: AwakeClock;
  say: (line: string) => void;
  progress?: (waitedMs: number) => void;
  pause?: (ms: number) => Promise<void>;
  /** The install ended badly: the daemon was restarted once already. */
  restarted?: boolean;
  deferMs?: number;
  /** Said after "restarting it once": what is restarted (the daemon's service). */
  restartWhat?: string;
}

/**
 * The installer's wait (w7646) for the portal to see the new daemon, on awake time (w9199): a daemon writing its log is waited
 * for up to maxMs; one whose log stays still for quietMs is restarted once and given quietMs again. Sleep counts toward
 * neither. A wait that saw sleep and has gone on SLEEP_DEFER_MS of wall time ends `deferred` once the new daemon started.
 */
export async function waitForDaemon<V>(w: DaemonWait<V>): Promise<{ view: V; deferred?: number }> {
  const pause = w.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deferMs = w.deferMs ?? SLEEP_DEFER_MS;
  let restartedAt: number | undefined = w.restarted ? w.clock.awake() : undefined;
  let saidBusy = false;
  let view = await w.look();
  while (!w.ok(view)) {
    const waited = w.clock.awake();
    const slept = w.clock.slept();
    if (slept > 0 && w.clock.wall() >= deferMs) {
      if (w.started()) return { view, deferred: slept };
      // A new daemon that never started is broken however long the machine slept: the caller puts the code before back.
      w.say(`The machine slept ${Math.round(slept / 1000)} s of this wait, but the new daemon never started: not deferred (w9199).`);
      break;
    }
    if (waited >= w.maxMs) break;
    // w8913: a cell refuses this daemon whatever it runs.
    if (w.refused(view)) break;
    if (w.busy()) {
      if (!saidBusy && waited >= w.quietMs) {
        saidBusy = true;
        w.say(`The portal does not see the new daemon yet, but it is writing its log (still starting): waiting for it, up to ${Math.round(w.maxMs / 60_000)} min, without restarting it (w7646).`);
      }
    } else if (waited >= w.quietMs) {
      if (restartedAt === undefined) {
        w.say(`The portal does not see the new daemon, and its log has not moved for ${w.quietMs % 60_000 === 0 ? `${w.quietMs / 60_000} min` : `${Math.round(w.quietMs / 1000)} s`} awake${slept > 0 ? ` (${Math.round(slept / 1000)} s asleep not counted, w9199)` : ''}: restarting it once${w.restartWhat ? ` (${w.restartWhat})` : ''}...`);
        await w.restart();
        restartedAt = w.clock.awake();
      } else if (w.clock.awake() - restartedAt >= w.quietMs) break;
    }
    w.progress?.(waited);
    await pause(2000);
    view = await w.look();
  }
  return { view };
}

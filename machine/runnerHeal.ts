// w7013: a CI runner whose live environment differs from what this daemon wrote for it is healed: restarted once more while
// idle, once for each different value it is seen with, never in a loop. Measured on m5 on 2026-11-29 (w7012): the plist of
// actions.runner.bryding-lens-scout.m5-lens-scout held ffw's TMPDIR=/Users/benryding/ffw/runner-tmp/lens-scout, while
// `launchctl print` showed the loaded job with TMPDIR=/Users/benryding/ben-factory/worker/runner-tmp/lens-scout. Two
// installs had rewritten that plist in turn until w6853's ownership rule settled it on ffw (11-29 03:31Z), and a relaunch at
// 11-26 20:23Z had loaded ben-factory's value. ffw's daemon had already used its one restart for that temp folder
// (machine/runnerEnv.ts, w5999), so the stale job stayed. The same once-only rule sat in machine/runnerUnits.ts (Linux, w5834).
//
// The rule now, on every OS: the first restart for a temp folder is as before. A later mismatch is a heal: keyed by what was
// wanted and what the listener had (its "seen" values), so a value it was already restarted for is not restarted for again
// (a restart that did not take is said once and left running), and at most HEALS_PER_DAY heals per runner in 24 h. A heal
// obeys daemon.json runnerEnvHeal (lothsahn's lockout rule): "warn" (stage 1, the default when unset) only logs "would
// restart", "enforce" restarts, "off" does neither. Read at every look, so the ops worker's edit over ssh takes effect with
// no daemon restart. Every heal line starts "runner units:" on every OS.

export type RunnerHealMode = 'off' | 'warn' | 'enforce';

/** daemon.json runnerEnvHeal: unset, unreadable or unknown is "warn" (stage 1 of the rollout, w7013). */
export function runnerHealMode(configured: unknown): RunnerHealMode {
  return configured === 'off' || configured === 'enforce' ? configured : 'warn';
}

/** The daemon's start-up line for daemon.json runnerEnvHeal (w7013), every OS, so a person sees the switch took without
 * reading daemon.json; a value that is not off, warn or enforce is named (it counts as warn). Log only: the heal itself still
 * reads daemon.json at every look. */
export function runnerEnvHealLine(configured: unknown): string {
  const mode = runnerHealMode(configured);
  const odd = configured !== undefined && configured !== mode ? ` (daemon.json runnerEnvHeal ${JSON.stringify(configured)} is not off, warn or enforce)` : configured === undefined ? ' (the default: daemon.json has no runnerEnvHeal)' : '';
  return `runner env heal: ${mode}${odd} (w7013)`;
}

/** At most this many heals of one runner in HEAL_WINDOW_MS. */
export const HEALS_PER_DAY = 3;
export const HEAL_WINDOW_MS = 24 * 3_600_000;
/** The marks kept per runner (the newest): at 3 a day, a key is remembered for 10 days or more. */
export const HEAL_KEEP = 32;

export interface HealMark {
  key: string;
  at: number;
}

/** What a heal is for: the wanted values and what the listener had. */
export function healKey(want: [string, string][], seen: string): string {
  return `${want.map(([k, v]) => `${k}=${v}`).join(';')}|${seen}`;
}

/** "again": already restarted for this; "capped": HEALS_PER_DAY in the window; "new": may be healed. */
export function healVerdict(marks: HealMark[] | undefined, key: string, now: number): 'again' | 'capped' | 'new' {
  const m = Array.isArray(marks) ? marks : [];
  if (m.some((x) => x?.key === key)) return 'again';
  return m.filter((x) => typeof x?.at === 'number' && now - x.at < HEAL_WINDOW_MS).length >= HEALS_PER_DAY ? 'capped' : 'new';
}

export function addMark(marks: HealMark[] | undefined, key: string, now: number): HealMark[] {
  return [...(Array.isArray(marks) ? marks : []), { key, at: now }].slice(-HEAL_KEEP);
}

/** The heal's "warn" line's tail: what turns it on. */
export const HEAL_WARN_TAIL = 'w7013, warn: daemon.json runnerEnvHeal "enforce" heals it';

/**
 * The daemon's start-up line for daemon.json runnerListenerHeal (w9597), every OS, so a person sees the switch took
 * without reading daemon.json; a value that is not off, warn or enforce is named (it counts as warn). Log only: the
 * listener heal itself still reads daemon.json at every look.
 */
export function runnerListenerHealLine(configured: unknown): string {
  const mode = runnerHealMode(configured);
  const odd = configured !== undefined && configured !== mode ? ` (daemon.json runnerListenerHeal ${JSON.stringify(configured)} is not off, warn or enforce)` : configured === undefined ? ' (the default: daemon.json has no runnerListenerHeal)' : '';
  return `runner listener heal: ${mode}${odd} (w9597)`;
}

/** The listener heal's "warn" line's tail: what turns it on. */
export const LISTENER_HEAL_WARN_TAIL = 'w9597, warn: daemon.json runnerListenerHeal "enforce" heals it';

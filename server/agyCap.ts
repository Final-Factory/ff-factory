/**
 * w9491 (ben, 2026-12-16: "make sure that this portal cannot use more than 80% of my weekly google usage so i have 20% for
 * my personal use. make a deterministic script to handle checking this and preventing the portal from using it"): the cap on
 * how much of an Antigravity sign-in's weekly Gemini quota the portal may spend.
 *
 * The decision is one pure function (agyCapState) of the sign-in's last `agy usage` reading, the config (agyCap) and the
 * clock: no agent judges it. A held sign-in is refused at every agy start (secrets.ts agySessionEnv and coordinatorAgyEnv),
 * its Gemini is "out" to every model list (Auto falls back to Claude as at 100%, agents.ts gemini()), and a worker running on
 * it moves to Claude with a hand-off before its next turn (agents.ts modelPlan). docs/agy-runtime.md "The weekly cap".
 */

/** Default share of the weekly Gemini window the portal may use (config agyCap.weeklyPercent). */
export const AGY_CAP_DEFAULT_PERCENT = 80;
/** How a worker's move off Gemini for the cap begins its why (agents.ts agyCapPlan): it starts a new conversation, not the kept one. */
export const AGY_CAP_MOVE_WHY = "Gemini is held by the portal's weekly cap";
/**
 * Default age after which a reading counts as unknown and the sign-in is held (config agyCap.staleMinutes). The cap's own
 * timer asks for a fresh reading every AGY_CAP_RECHECK_NEAR_MS near the cap and every AGY_CAP_RECHECK_MS elsewhere, so 60
 * minutes is two missed checks at the slow cadence or a dozen near the cap: long enough that one failed `agy usage` (a
 * network blip, a sign-in refresh) does not flip every coordinator to Claude, short enough that the most Gemini an unread
 * meter can spend is about one hour of the portal's use.
 */
export const AGY_CAP_DEFAULT_STALE_MINUTES = 60;
/** Within this many points below the cap the meter is read every AGY_CAP_RECHECK_NEAR_MS. */
export const AGY_CAP_NEAR_POINTS = 15;
export const AGY_CAP_RECHECK_NEAR_MS = 5 * 60_000;
export const AGY_CAP_RECHECK_MS = 30 * 60_000;

export interface AgyCapConfig {
  /** Share of the weekly Gemini window (percent used) at or above which the portal stops using the sign-in; 100 or more: off. */
  weeklyPercent?: number | null;
  /** Minutes after which a reading is unknown, and unknown is held (fail safe). */
  staleMinutes?: number | null;
  /** The vault entry names the cap applies to; absent or empty: every Antigravity sign-in. */
  signIns?: string[] | null;
}

/** A sign-in's newest Gemini weekly reading: used percent, when the window resets, and when it was read (ms). */
export interface AgyCapReading {
  weeklyPct?: number;
  resetsAt?: string;
  atMs?: number;
}

export interface AgyCapState {
  name: string;
  /** Whether the cap applies to this sign-in at all. */
  capped: boolean;
  /** Whether the portal is kept off the sign-in now. */
  held: boolean;
  /** "over" (at or above the cap), "unknown" (no reading or a stale one), or undefined (free). */
  reason?: 'over' | 'unknown';
  capPercent: number;
  /** Used percent of the weekly Gemini window at the reading, when there is one. */
  pct?: number;
  resetsAt?: string;
  readAt?: string;
  /** Minutes since the reading. */
  ageMinutes?: number;
  /** When a hold for being over lifts (the weekly reset). */
  until?: string;
  /** One plain line for logs, refusals and system_status. */
  line: string;
}

export const capPercentOf = (c: AgyCapConfig | undefined): number => {
  const n = Number(c?.weeklyPercent);
  return Number.isFinite(n) && c?.weeklyPercent !== null && c?.weeklyPercent !== undefined ? n : AGY_CAP_DEFAULT_PERCENT;
};
export const staleMsOf = (c: AgyCapConfig | undefined): number => {
  const n = Number(c?.staleMinutes);
  return (Number.isFinite(n) && n > 0 && c?.staleMinutes !== null && c?.staleMinutes !== undefined ? n : AGY_CAP_DEFAULT_STALE_MINUTES) * 60_000;
};
export const capAppliesTo = (c: AgyCapConfig | undefined, name: string): boolean =>
  !c?.signIns?.length || c.signIns.some((n) => n.trim().toLowerCase() === name.trim().toLowerCase());

const utc = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

/**
 * The cap's decision for one sign-in, deterministic in its inputs:
 * - cap 100 or more, or a sign-in the cap does not name: never held by the cap (agy's own 100% refusal still applies);
 * - no reading, or one older than staleMinutes: held (unknown counts as capped);
 * - a fresh reading whose weekly window has reset since: free (the new window starts near 0%);
 * - a fresh reading at or above the cap: held until the weekly reset;
 * - else free.
 */
export function agyCapState(name: string, r: AgyCapReading | undefined, cfg: AgyCapConfig | undefined, now: number): AgyCapState {
  const capPercent = capPercentOf(cfg);
  const pct = r?.weeklyPct !== undefined && Number.isFinite(r.weeklyPct) ? r.weeklyPct : undefined;
  const base = {
    name,
    capPercent,
    ...(pct !== undefined ? { pct } : {}),
    ...(r?.resetsAt ? { resetsAt: r.resetsAt } : {}),
    ...(r?.atMs ? { readAt: new Date(r.atMs).toISOString(), ageMinutes: Math.max(0, Math.round((now - r.atMs) / 60_000)) } : {}),
  };
  const meter = pct !== undefined ? `Gemini weekly ${Math.round(pct)}% used${r?.resetsAt ? `, resets ${utc(r.resetsAt)}` : ''}${r?.atMs ? `, read ${base.ageMinutes} min ago` : ''}` : 'Gemini weekly not read';
  if (capPercent >= 100 || !capAppliesTo(cfg, name)) {
    return { ...base, capped: false, held: false, line: `${name}: no portal cap (${capPercent >= 100 ? `config agyCap.weeklyPercent ${capPercent}` : 'not in config agyCap.signIns'}); ${meter}` };
  }
  const stale = staleMsOf(cfg);
  if (pct === undefined || !r?.atMs || now - r.atMs > stale) {
    return {
      ...base,
      capped: true,
      held: true,
      reason: 'unknown',
      line: `${name}: Gemini held for its owner's own use: its weekly meter is ${pct === undefined || !r?.atMs ? 'not read yet' : `older than ${Math.round(stale / 60_000)} min`} and an unknown reading counts as over the portal's ${capPercent}% cap (w9491); ${meter}`,
    };
  }
  const resetMs = r.resetsAt ? Date.parse(r.resetsAt) : NaN;
  if (Number.isFinite(resetMs) && resetMs <= now) {
    return { ...base, capped: true, held: false, line: `${name}: Gemini free for the portal: its weekly window reset at ${utc(r.resetsAt!)} after the last reading (${meter}); cap ${capPercent}%` };
  }
  if (pct >= capPercent) {
    return {
      ...base,
      capped: true,
      held: true,
      reason: 'over',
      ...(r.resetsAt ? { until: r.resetsAt } : {}),
      line: `${name}: Gemini held for its owner's own use${r.resetsAt ? ` until ${utc(r.resetsAt)}` : ''}: ${meter}, at or over the portal's ${capPercent}% cap (w9491)`,
    };
  }
  return { ...base, capped: true, held: false, line: `${name}: Gemini free for the portal: ${meter}, under the portal's ${capPercent}% cap` };
}

/** When the cap's timer should ask for a fresh reading of this sign-in: ms since its reading beyond which it is due. */
export function agyCapRecheckMs(s: AgyCapState): number {
  if (!s.capped) return Infinity;
  if (s.held && s.reason === 'over') return AGY_CAP_RECHECK_MS;
  if (s.pct === undefined || s.held) return AGY_CAP_RECHECK_NEAR_MS;
  return s.pct >= s.capPercent - AGY_CAP_NEAR_POINTS ? AGY_CAP_RECHECK_NEAR_MS : AGY_CAP_RECHECK_MS;
}

/** The All projects notice for a change of a sign-in's hold, or undefined when nothing changed that people should hear. */
export function agyCapNotice(was: AgyCapState | undefined, now: AgyCapState): string | undefined {
  if (!now.capped) return was?.held ? `[FF Factory] Gemini is free for the portal again on ${now.name}: the weekly cap no longer applies to it (${now.line}).` : undefined;
  if (!!was?.held === now.held) return undefined;
  if (now.held) {
    return now.reason === 'over'
      ? `[FF Factory] Gemini cap engaged (w9491): ${now.name} has used ${Math.round(now.pct!)}% of its weekly Gemini quota, at or over the portal's ${now.capPercent}% cap. The portal stops using it${now.until ? ` until the weekly reset at ${utc(now.until)}` : ''}; orchestrators, the dispatcher and Auto workers run on Claude meanwhile, and the rest stays for its owner's own use.`
      : `[FF Factory] Gemini cap engaged (w9491): ${now.name}'s weekly Gemini meter has no fresh reading (${now.ageMinutes !== undefined ? `the last is ${now.ageMinutes} min old` : 'none yet'}), and an unknown reading counts as over the ${now.capPercent}% cap. The portal runs on Claude until a fresh reading shows room.`;
  }
  // Only a change seen while the portal runs: a first look that finds it free says nothing.
  if (!was) return undefined;
  return `[FF Factory] Gemini cap lifted (w9491): ${now.line}. The portal uses Gemini again.`;
}

export interface AgyCapDeps {
  cfg: () => AgyCapConfig | undefined;
  /** Every Antigravity sign-in's vault entry name. */
  signIns: () => string[];
  /** A sign-in's newest Gemini weekly reading (the last good `agy usage` check, else the last kept quota sample). */
  reading: (name: string) => AgyCapReading | undefined;
  now?: () => number;
  /** Ask for a fresh `agy usage` reading of every sign-in now. */
  recheck?: () => void;
  /** Tell people (the All projects chat of the sign-in's owner). */
  notify?: (name: string, text: string) => void;
  log?: (line: string) => void;
}

/**
 * w9491: the cap over every sign-in. held() answers each start from a fresh agyCapState (deterministic, no cached verdict);
 * tick() (each minute) asks for a fresh reading when one is due and tells people once when a hold engages or lifts.
 */
export class AgyCapWatch {
  private readonly last = new Map<string, AgyCapState>();
  private lastRecheck = 0;
  private timer?: ReturnType<typeof setInterval>;
  private readonly d: AgyCapDeps;
  constructor(d: AgyCapDeps) {
    this.d = d;
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  state(name: string): AgyCapState {
    return agyCapState(name, this.d.reading(name), this.d.cfg(), this.now());
  }

  /** Why the portal may not use this sign-in now, and until when, or undefined. */
  held(name: string): { why: string; until?: string } | undefined {
    const s = this.state(name);
    return s.held ? { why: s.line, ...(s.until ? { until: s.until } : {}) } : undefined;
  }

  states(): AgyCapState[] {
    return this.d.signIns().map((n) => this.state(n));
  }

  /** The system_status / Usage line for each sign-in. */
  statusLines(): string[] {
    return this.states().map((s) => `Gemini weekly cap (w9491, config agyCap.weeklyPercent ${s.capPercent}%): ${s.line}`);
  }

  tick(): void {
    const now = this.now();
    let due = false;
    for (const s of this.states()) {
      const was = this.last.get(s.name);
      this.last.set(s.name, s);
      const text = agyCapNotice(was, s);
      if (text) {
        this.d.log?.(`agy cap: ${s.line}`);
        try {
          this.d.notify?.(s.name, text);
        } catch (e) {
          this.d.log?.(`agy cap: telling people failed: ${String((e as Error)?.message ?? e)}`);
        }
      }
      const age = s.readAt ? now - Date.parse(s.readAt) : Infinity;
      if (age >= agyCapRecheckMs(s)) due = true;
    }
    // At most one forced reading per near-cap interval, whatever many sign-ins ask.
    if (due && now - this.lastRecheck >= AGY_CAP_RECHECK_NEAR_MS) {
      this.lastRecheck = now;
      this.d.recheck?.();
    }
  }

  start() {
    this.timer = setInterval(() => this.tick(), 60_000);
    this.timer.unref?.();
    return this;
  }

  close() {
    clearInterval(this.timer);
  }
}

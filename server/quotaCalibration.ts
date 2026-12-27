/**
 * w9226: Quota history and calibration for every plan (Gemini via Antigravity `agy usage` and Claude via UsageTracker).
 *
 * Persists periodic quota readings (`data/quota-history.json`, 14-day retention) and fits observed quota deltas across
 * busy stretches (consecutive readings in the same reset window where quota % increased by >= 1%) against our measured
 * spend/token counts from the turn log, producing:
 * - `unitsPerWeeklyPct` and `unitsPerFiveHourPct` (USD per 1% for Claude; effective weighted tokens per 1% for Gemini)
 * - calibration error (`maePct` in percentage points and `mape` relative error across stretches)
 * - fallback window calibration when only one reading exists in the current weekly window
 *
 * Read-only on quotas; stores no tokens, emails or secrets (only safe account/sign-in keys and percentages).
 */
import path from 'node:path';
import { SnapshotFile, checkObject, readJsonDurable } from './durable.ts';
import { fmtTokens, fmtUsd, type PlanCalibration } from '../shared/spend.ts';

export interface QuotaSample {
  at: string;
  /** Canonical account key (e.g. "agy-ben" for Gemini, or Claude token key / label). */
  account: string;
  /** Optional alternate keys that map to the same plan (e.g. "agy:<fingerprint>"). */
  aliases?: string[];
  provider: 'claude' | 'gemini';
  weeklyPct?: number;
  weeklyResetsAt?: string;
  fiveHourPct?: number;
  fiveHourResetsAt?: string;
}

export interface CalibrationTurn {
  atMs: number;
  /** Safe account/sign-in string recorded on the turn. */
  account: string;
  provider: 'claude' | 'gemini';
  /** USD for Claude; effective weighted tokens for Gemini. */
  units: number;
}

interface QuotaHistoryFile {
  version: 1;
  samples: Record<string, QuotaSample[]>;
}

const RETENTION_MS = 14 * 86_400_000;
const MAX_SAMPLES_PER_ACCOUNT = 2000;
const DEDUPE_MS = 2 * 60_000;
const SAME_RESET_TOLERANCE_MS = 15 * 60_000;
const SAVE = { delayMs: 3000, intervalMs: 30_000, label: 'quota-history' };

const sameResetWindow = (a?: string, b?: string): boolean => {
  if (!a || !b) return true;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return true;
  return Math.abs(ta - tb) <= SAME_RESET_TOLERANCE_MS;
};

interface StretchFit {
  unitsPerPct?: number;
  stretches: number;
  maePct?: number;
  mape?: number;
}

/**
 * Fit usage units per 1% of quota across busy stretches (Δpct >= 1% in the same reset window with Δunits > 0).
 * Advances an anchor across flat polls (Δpct === 0) so spend accumulated while an integer percentage stays unchanged
 * is included in the stretch rather than dropped.
 */
export function fitStretches(
  samples: readonly { atMs: number; pct: number; resetsAt?: string }[],
  unitsBetween: (fromMs: number, toMs: number) => number,
): StretchFit {
  if (samples.length < 2) return { stretches: 0 };
  const all: { dPct: number; dUnits: number; onEdge: boolean; resetGroup: number; contiguous: boolean }[] = [];
  let anchor = samples[0];
  let anchorOnEdge = false;
  let resetGroup = 0;
  let prevPushedEndMs = -1;
  for (let i = 1; i < samples.length; i++) {
    const cur = samples[i];
    if (cur.atMs <= anchor.atMs) continue;
    if (!sameResetWindow(anchor.resetsAt, cur.resetsAt) || cur.pct < anchor.pct) {
      anchor = cur;
      anchorOnEdge = false;
      resetGroup++;
      continue;
    }
    const dPct = cur.pct - anchor.pct;
    if (dPct < 1) continue;
    const dUnits = unitsBetween(anchor.atMs, cur.atMs);
    if (dUnits > 0) {
      all.push({ dPct, dUnits, onEdge: anchorOnEdge, resetGroup, contiguous: anchor.atMs === prevPushedEndMs });
      prevPushedEndMs = cur.atMs;
    }
    anchor = cur;
    anchorOnEdge = true;
  }
  if (!all.length) return { stretches: 0 };
  // Drop a 1%-tick startup stretch (where anchor was the first observed poll, not an integer boundary transition)
  // once we have >= 3 clean edge-to-edge stretches.
  const edgeOnly = all.filter((s) => s.onEdge);
  const stretches = !all[0].onEdge && all[0].dPct === 1 && edgeOnly.length >= 3 ? edgeOnly : all;
  const sumUnits = stretches.reduce((a, x) => a + x.dUnits, 0);
  const sumPct = stretches.reduce((a, x) => a + x.dPct, 0);
  const unitsPerPct = sumPct > 0 ? sumUnits / sumPct : undefined;
  if (!unitsPerPct || stretches.length < 2) {
    return { unitsPerPct, stretches: stretches.length };
  }
  // Coalesce contiguous same-reset-window 1%-tick stretches when total observed % is large enough so single-turn
  // timestamp jitter across integer 1% boundaries averages out instead of inflating MAE/MAPE.
  const minStepPct = sumPct >= 20 ? 5 : sumPct >= 9 ? 3 : 1;
  const evalStretches: { dPct: number; dUnits: number; resetGroup: number; contiguousTail: boolean }[] = [];
  if (minStepPct > 1) {
    let cur: { dPct: number; dUnits: number; resetGroup: number; contiguousFromPrev: boolean } | undefined;
    for (const s of stretches) {
      if (cur && s.resetGroup === cur.resetGroup && s.contiguous && cur.dPct < minStepPct) {
        cur.dPct += s.dPct;
        cur.dUnits += s.dUnits;
      } else {
        if (cur) evalStretches.push({ dPct: cur.dPct, dUnits: cur.dUnits, resetGroup: cur.resetGroup, contiguousTail: cur.contiguousFromPrev });
        cur = { dPct: s.dPct, dUnits: s.dUnits, resetGroup: s.resetGroup, contiguousFromPrev: s.contiguous };
      }
    }
    if (cur) {
      const prev = evalStretches.at(-1);
      if (prev && cur.dPct < minStepPct && cur.resetGroup === prev.resetGroup && cur.contiguousFromPrev) {
        prev.dPct += cur.dPct;
        prev.dUnits += cur.dUnits;
      } else {
        evalStretches.push({ dPct: cur.dPct, dUnits: cur.dUnits, resetGroup: cur.resetGroup, contiguousTail: cur.contiguousFromPrev });
      }
    }
  }
  const scored = evalStretches.length >= 2 ? evalStretches : stretches;
  let absErrSum = 0;
  let relErrSum = 0;
  for (const s of scored) {
    const pred = s.dUnits / unitsPerPct;
    const err = Math.abs(pred - s.dPct);
    absErrSum += err;
    relErrSum += err / s.dPct;
  }
  return {
    unitsPerPct,
    stretches: stretches.length,
    maePct: Math.round((absErrSum / scored.length) * 100) / 100,
    mape: Math.round((relErrSum / scored.length) * 1000) / 1000,
  };
}

/** Format a PlanCalibration concisely for spend_report text. */
export function formatCalibration(c: PlanCalibration, provider: 'claude' | 'gemini'): string {
  const unit = (u: number) => (provider === 'claude' ? fmtUsd(u) : `${fmtTokens(u)} eff. tok`);
  const parts: string[] = [];
  if (c.unitsPerWeeklyPct !== undefined) {
    const err = c.weeklyMaePct !== undefined ? `, ±${c.weeklyMaePct.toFixed(1)}pp (${Math.round((c.weeklyMape ?? 0) * 100)}% err)` : '';
    parts.push(`${unit(c.unitsPerWeeklyPct)}/1% weekly${c.weeklyStretches ? ` (${c.weeklyStretches} stretch${c.weeklyStretches === 1 ? '' : 'es'}${err})` : ' (window)'}`);
  }
  if (c.unitsPerFiveHourPct !== undefined) {
    const err = c.fiveHourMaePct !== undefined ? `, ±${c.fiveHourMaePct.toFixed(1)}pp` : '';
    parts.push(`${unit(c.unitsPerFiveHourPct)}/1% 5h${c.fiveHourStretches ? ` (${c.fiveHourStretches} stretch${c.fiveHourStretches === 1 ? '' : 'es'}${err})` : ''}`);
  }
  return parts.length ? `calibrated: ${parts.join('; ')}` : 'not yet calibrated';
}

export class QuotaCalibrationStore {
  private readonly byAccount = new Map<string, QuotaSample[]>();
  /** w10983: every key and alias, lower case, with the first account (in `byAccount`'s order) it names. Dropped when samples change. */
  private names?: Map<string, { order: number; key: string }>;
  private readonly file: SnapshotFile;
  private readonly now: () => number;

  constructor(dataDir: string, now: () => number = Date.now) {
    this.now = now;
    const p = path.join(dataDir, 'quota-history.json');
    this.file = new SnapshotFile(p, () => JSON.stringify(this.persisted()), SAVE);
    const loaded = readJsonDurable<QuotaHistoryFile>(p, { check: checkObject });
    for (const [k, list] of Object.entries(loaded?.samples ?? {})) {
      if (Array.isArray(list) && list.length) this.byAccount.set(k, list);
    }
  }

  private persisted(): QuotaHistoryFile {
    const samples: Record<string, QuotaSample[]> = {};
    for (const [k, list] of this.byAccount) if (list.length) samples[k] = list;
    return { version: 1, samples };
  }

  flush() {
    this.file.flushSync();
  }

  recordSample(s: QuotaSample): void {
    if (s.weeklyPct === undefined && s.fiveHourPct === undefined) return;
    const key = s.account;
    // w9697: if a sign-in was renamed (e.g. agy-ben -> vault-ben-4), merge the old key's history and aliases into the new key
    // when any incoming alias (such as agy:<fingerprint>) already belongs to an existing entry of the same provider.
    let mergedAliases: string[] | undefined = s.aliases ? [...s.aliases] : undefined;
    if (s.aliases?.length) {
      const incoming = new Set(s.aliases.map((a) => a.toLowerCase()));
      for (const [oldKey, oldList] of [...this.byAccount]) {
        if (oldKey === key) continue;
        const matchesOld = oldList.some(
          (x) => x.provider === s.provider && x.aliases?.some((a) => incoming.has(a.toLowerCase())),
        );
        if (!matchesOld) continue;
        const cur = this.byAccount.get(key) ?? [];
        const moved = oldList.map((x) => ({
          ...x,
          account: key,
          aliases: [...new Set([...(x.aliases ?? []), oldKey])],
        }));
        const combined = [...moved, ...cur].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
        this.byAccount.set(key, combined);
        this.byAccount.delete(oldKey);
        this.names = undefined;
        mergedAliases = [...new Set([...(mergedAliases ?? []), oldKey])];
        this.file.changed();
      }
    }
    const sample: QuotaSample = mergedAliases ? { ...s, aliases: mergedAliases } : s;
    const list = this.byAccount.get(key) ?? [];
    const last = list.at(-1);
    const tMs = Date.parse(sample.at) || this.now();
    if (
      last &&
      tMs - (Date.parse(last.at) || 0) < DEDUPE_MS &&
      last.weeklyPct === sample.weeklyPct &&
      last.fiveHourPct === sample.fiveHourPct &&
      last.weeklyResetsAt === sample.weeklyResetsAt &&
      last.fiveHourResetsAt === sample.fiveHourResetsAt
    ) {
      return;
    }
    list.push(sample);
    const cutoff = this.now() - RETENTION_MS;
    const trimmed = list.filter((x) => (Date.parse(x.at) || 0) >= cutoff).slice(-MAX_SAMPLES_PER_ACCOUNT);
    this.byAccount.set(key, trimmed);
    this.names = undefined;
    this.file.changed();
  }

  /** Resolve an account key or persisted alias (e.g. a rotated `account agy:<fp>` or renamed `Antigravity sign-in agy-ben`) back to its canonical plan key. */
  canonicalAccount(account: string): string | undefined {
    if (this.byAccount.has(account)) return account;
    const low = account.toLowerCase();
    const bare = low.replace(/^account /, '').replace(/^antigravity sign-in /, '').split(/\s+/)[0];
    const names = (this.names ??= this.indexNames());
    const a = names.get(low);
    const b = names.get(bare);
    return (a && b ? (a.order <= b.order ? a : b) : (a ?? b))?.key;
  }

  /** w10983: read once for all lookups; spend_report asks for every account name on every plan, over thousands of samples each. */
  private indexNames(): Map<string, { order: number; key: string }> {
    const names = new Map<string, { order: number; key: string }>();
    let order = 0;
    for (const [key, list] of this.byAccount) {
      const at = { order: order++, key };
      const add = (name: string) => {
        const n = name.toLowerCase();
        if (!names.has(n)) names.set(n, at);
      };
      add(key);
      for (const s of list) s.aliases?.forEach(add);
    }
    return names;
  }

  samplesFor(account: string): QuotaSample[] {
    const k = this.canonicalAccount(account);
    return k ? (this.byAccount.get(k) ?? []) : [];
  }

  latestFor(account: string): QuotaSample | undefined {
    return this.samplesFor(account).at(-1);
  }

  /**
   * Calibrate `account` (and any matching aliases) against `turns` from the turn log.
   * Uses stretch deltas first; falls back to the current 7-day window when < 1 weekly stretch has been observed yet.
   */
  calibrate(
    account: string,
    provider: 'claude' | 'gemini',
    turns: readonly CalibrationTurn[],
    matchesAccount: (turnAccount: string) => boolean = (a) => a === account,
  ): PlanCalibration {
    const list = this.samplesFor(account).filter((s) => s.provider === provider);
    if (!list.length) return { weeklyStretches: 0, fiveHourStretches: 0, method: 'none' };

    // w10983: a few dozen account names over hundreds of thousands of turns: each name is matched once.
    const matched = new Map<string, boolean>();
    const matches = (name: string): boolean => {
      let m = matched.get(name);
      if (m === undefined) matched.set(name, (m = matchesAccount(name)));
      return m;
    };
    const matching = turns
      .filter((t) => t.provider === provider && Number.isFinite(t.atMs) && t.units > 0 && matches(t.account))
      .sort((a, b) => a.atMs - b.atMs);

    // w10983: from the first turn after `fromMs` to the last up to `toMs`, never the whole log for each stretch.
    const unitsBetween = (fromMs: number, toMs: number): number => {
      let lo = 0;
      let hi = matching.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (matching[mid].atMs > fromMs) hi = mid;
        else lo = mid + 1;
      }
      let sum = 0;
      for (; lo < matching.length && matching[lo].atMs <= toMs; lo++) sum += matching[lo].units;
      return sum;
    };

    const weeklySamples = list
      .filter((s) => typeof s.weeklyPct === 'number')
      .map((s) => ({ atMs: Date.parse(s.at) || 0, pct: s.weeklyPct!, resetsAt: s.weeklyResetsAt }))
      .sort((a, b) => a.atMs - b.atMs);
    const fiveSamples = list
      .filter((s) => typeof s.fiveHourPct === 'number')
      .map((s) => ({ atMs: Date.parse(s.at) || 0, pct: s.fiveHourPct!, resetsAt: s.fiveHourResetsAt }))
      .sort((a, b) => a.atMs - b.atMs);

    const wFit = fitStretches(weeklySamples, unitsBetween);
    const fFit = fitStretches(fiveSamples, unitsBetween);

    let unitsPerWeeklyPct = wFit.unitsPerPct;
    let method: PlanCalibration['method'] = wFit.stretches > 0 || fFit.stretches > 0 ? 'stretches' : 'none';

    // Window fallback when no weekly stretch has been recorded yet, if we have a weekly reading > 0 and reset timestamp.
    if (unitsPerWeeklyPct === undefined && weeklySamples.length > 0) {
      const latest = weeklySamples.at(-1)!;
      if (latest.pct >= 1 && latest.resetsAt) {
        const resetMs = Date.parse(latest.resetsAt);
        if (Number.isFinite(resetMs)) {
          const windowStart = resetMs - 7 * 86_400_000;
          const used = unitsBetween(windowStart, latest.atMs);
          if (used > 0) {
            unitsPerWeeklyPct = used / latest.pct;
            if (method === 'none') method = 'window';
          }
        }
      }
    }

    return {
      ...(unitsPerWeeklyPct !== undefined ? { unitsPerWeeklyPct } : {}),
      ...(fFit.unitsPerPct !== undefined ? { unitsPerFiveHourPct: fFit.unitsPerPct } : {}),
      weeklyStretches: wFit.stretches,
      fiveHourStretches: fFit.stretches,
      ...(wFit.maePct !== undefined ? { weeklyMaePct: wFit.maePct } : {}),
      ...(wFit.mape !== undefined ? { weeklyMape: wFit.mape } : {}),
      ...(fFit.maePct !== undefined ? { fiveHourMaePct: fFit.maePct } : {}),
      ...(fFit.mape !== undefined ? { fiveHourMape: fFit.mape } : {}),
      method,
    };
  }
}

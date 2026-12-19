// Model priority lists (w9100, lothsahn, 2026-12-13: "let the user select between what I want for the chat model (which is
// the orchestrators we interact with) separately from the worker model (which powers the implementation and review).
// Figure out some way to deal with the dispatcher too", and the go for "a reorderable priority/fallback list of models").
//
// Claude and Antigravity (agy, Gemini) are two engines behind one abstraction: an ordered list of models per use, the
// first one whose engine can run now is used, and the next ones are its fallbacks. One entry pins that model. A person
// keeps three lists (chat: their orchestrator; worker: implementation and review workers; small: workers the dispatcher is
// sure are small, w2010's "small:" starts); the dispatcher has one list for the whole portal, which owners set. No list
// stored is Auto: the defaults below (w9135, lothsahn, 2026-12-13: Chat Primary Opus / Fallback Gemini 4 Neon; Workers
// Primary Gemini 4 Neon, Opus; Workers small tasks Primary Gemini 4 Neon, Sonnet; Dispatcher unchanged).
// Pure: the server (server/agents.ts, server/index.ts) and the Settings page (web/src/components/Settings.tsx) share it.
// docs/vault.md section 4, "Model lists".

import type { ModelTiers } from './types.ts';

export type ModelEngine = 'claude' | 'agy';

/** All configured model engines in catalog order (w9590: general cross-provider fallback iterates these with no fixed pairing). */
export const MODEL_ENGINES: readonly ModelEngine[] = ['claude', 'agy'] as const;

/** A person's lists. "dispatcher" is the portal's own list (AppSettings.dispatcherModels), owners only. */
export const MODEL_LIST_KINDS = ['chat', 'worker', 'small'] as const;
export type ModelListKind = (typeof MODEL_LIST_KINDS)[number];
export type AnyModelList = ModelListKind | 'dispatcher';

export interface CatalogModel {
  /** What lists store and what a session is started with: a Claude alias, or the agy `--model` id. */
  id: string;
  engine: ModelEngine;
  /** The Settings label. */
  label: string;
  /** The full model id, for the note under it. */
  full: string;
}

/**
 * The models a list may hold. The Gemini ids are the ones the Gemini API lists for Google AI Ultra accounts (measured by
 * w8013 on 2026-12-03: models/gemini-4-argon, -carbon, -hydrogen, -neon) and agy takes as `--model` (agy 1.5.23,
 * https://antigravity.google/docs/models names "Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Gemini 4 Argon",
 * and "gemini-4-neon-xhigh" for Neon's extra-high level). w9877: Gemini Helium (released 2026-12-18) is "gemini-helium" in the
 * Gemini API (https://aistudio.google.com/docs/models/gemini-helium) and "gemini-helium" / "gemini-helium-xhigh" as agy's
 * `--model` (https://antigravity.google/docs/models); it draws on the same shared Gemini quota as Neon.
 */
export const MODEL_CATALOG: readonly CatalogModel[] = [
  { id: 'fable', engine: 'claude', label: 'Fable 5.2', full: 'claude-fable-5-2' },
  { id: 'opus', engine: 'claude', label: 'Opus 5.5', full: 'claude-opus-5-5' },
  { id: 'sonnet', engine: 'claude', label: 'Sonnet 5.5', full: 'claude-sonnet-5-5' },
  { id: 'gemini-4-neon', engine: 'agy', label: 'Gemini 4 Neon', full: 'gemini-4-neon' },
  { id: 'gemini-4-neon-xhigh', engine: 'agy', label: 'Gemini 4 Neon, extra-high effort', full: 'gemini-4-neon-xhigh' },
  { id: 'gemini-helium', engine: 'agy', label: 'Gemini Helium', full: 'gemini-helium' },
  { id: 'gemini-helium-xhigh', engine: 'agy', label: 'Gemini Helium, extra-high effort', full: 'gemini-helium-xhigh' },
  { id: 'gemini-4-carbon', engine: 'agy', label: 'Gemini 4 Carbon', full: 'gemini-4-carbon' },
  { id: 'gemini-4-argon', engine: 'agy', label: 'Gemini 4 Argon', full: 'gemini-4-argon' },
  { id: 'gemini-4-hydrogen', engine: 'agy', label: 'Gemini 4 Hydrogen', full: 'gemini-4-hydrogen' },
];

/** The longest list kept (every model once). */
export const MODEL_LIST_MAX = MODEL_CATALOG.length;

export const catalogModel = (id: string | undefined): CatalogModel | undefined => MODEL_CATALOG.find((m) => m.id === (id ?? '').trim().toLowerCase());
export const modelLabel = (id: string): string => catalogModel(id)?.label ?? id;
/** The engine a model runs on: a gemini-* id on agy, anything else on Claude. */
export const engineOf = (id: string): ModelEngine => (/^gemini-/i.test(id.trim()) ? 'agy' : 'claude');

/** What each list is for, under its title on the Settings page. */
export const MODEL_LIST_INFO: Readonly<Record<AnyModelList, { title: string; hint: string }>> = {
  chat: { title: 'Chat', hint: 'Your orchestrator: the chat you talk to.' },
  worker: { title: 'Workers', hint: 'Implementation and review workers started for your requests.' },
  small: { title: 'Workers, small tasks', hint: 'Workers the dispatcher is sure have a small, contained task.' },
  dispatcher: { title: 'Dispatcher', hint: 'The portal’s dispatcher, for everyone. This is a global portal setting.' },
};

/** Short hover explanations for the Primary and Fallback tier labels in Settings → Models (w9133). */
export const MODEL_TIER_INFO: Readonly<Record<keyof ModelTiers, { label: string; tip: string }>> = {
  primary: {
    label: 'Primary',
    tip: 'Weekly-only plans order by soonest reset; plans with a 5-hour limit use the weighted quota score (weekly % left per effective hour to reset × 5-hour room). When both are present, the best 5-hour plan competes against the soonest-expiring weekly-only plan on that score. A single model pins it.',
  },
  fallback: {
    label: 'Fallback',
    tip: 'Tried in list order only when no Primary model can run (for example, out of quota or no sign-in).',
  },
};

/** The shortest time to the weekly reset the weighted quota score divides by (w971, restored w9194). */
export const MIN_HOURS_TO_RESET = 1;

/** Default soft offset in hours taken off time to the weekly reset so room nears the front smoothly (w1659, restored w9194). */
export const DEFAULT_RESET_OFFSET_HOURS = 24;

/**
 * Mixed-plan comparison weight for a 5-hour-capped plan against a weekly-only plan (w9194, lothsahn 2026-12-14:
 * "for a plan that has a 5-hour reset, we want to use up its sessions as we go so that we don't end up with a bunch of time
 * at the end of the week that we can't consume"). A weekly-only plan can burn its remaining quota in a late burst, whereas
 * a 5-hour plan loses burn capacity every 5-hour window it sits idle (~3x more calendar lead time needed). Applied ONLY when
 * comparing a 5-hour plan against the soonest-expiring weekly-only plan; 5-hour vs 5-hour and weekly-only vs weekly-only are
 * unaffected.
 */
export const FIVE_HOUR_MIXED_WEIGHT = 3;

/**
 * The hours to a weekly reset the weighted quota score divides by (w1659, restored w9194):
 * h - offset * (1 - e^(-h / offset)), floored at MIN_HOURS_TO_RESET.
 */
export function effectiveHours(hours: number, offset = DEFAULT_RESET_OFFSET_HOURS): number {
  const h = offset > 0 ? hours - offset * (1 - Math.exp(-hours / offset)) : hours;
  return Math.max(MIN_HOURS_TO_RESET, h);
}

/**
 * Weighted quota score in %/day (w971, w1659, restored w9194):
 * ((100 - weeklyPercent) / effectiveHours(hoursToWeeklyReset, offsetHours)) * 24 * (100 - sessionPercent) / 100.
 * A plan with no 5-hour limit passes sessionPercent = 0 (full 5-hour room, never the old 50% placeholder of r36).
 * `capPercent` (default 100) is the share of the weekly quota the portal may use (w9203): the Gemini cap (w9491, 80) or a
 * Claude token's own weekly cap (w2785). The weekly room is measured up to it, not to 100%, so a plan nearing its cap is not
 * scored as if the owner's reserved share were still open to the portal.
 * Returns undefined when weeklyResetsAt is missing or unparseable.
 */
export function quotaScorePerDay(o: {
  weeklyPercent: number;
  weeklyResetsAt?: string;
  sessionPercent?: number;
  now: number;
  offsetHours?: number;
  capPercent?: number;
}): number | undefined {
  const reset = o.weeklyResetsAt ? Date.parse(o.weeklyResetsAt) : NaN;
  if (!Number.isFinite(reset)) return undefined;
  const hours = effectiveHours((reset - o.now) / 3_600_000, o.offsetHours ?? DEFAULT_RESET_OFFSET_HOURS);
  const cap = typeof o.capPercent === 'number' && Number.isFinite(o.capPercent) ? Math.min(100, Math.max(0, o.capPercent)) : 100;
  const left = Math.max(0, cap - o.weeklyPercent);
  const sessionLeft = Math.max(0, 100 - (o.sessionPercent ?? 0));
  return ((left / hours) * 24 * sessionLeft) / 100;
}

/**
 * Hybrid quota ranking (w9194, lothsahn 2026-12-14):
 * - Weekly-only plans (no 5-hour window, `hasSessionLimit === false`): ordered strictly by soonest weekly reset.
 * - Plans with a 5-hour window (`hasSessionLimit === true`): ordered by highest weighted quota score (%/day).
 * - Mixed (both present): repeatedly compare the highest-scoring 5-hour plan against the soonest-expiring weekly-only plan
 *   on the same %/day headroom-per-effective-hour scale (the weekly-only plan has full 1.0x 5-hour room). Higher score wins;
 *   ties break by `tieBreak`.
 * - Unscored candidates (missing reading or reset) come last, in `tieBreak` order.
 */
export interface QuotaCandidate {
  score?: number;
  resetsAtMs: number;
  hasSessionLimit: boolean;
}

const scoreDiff = (a: number, b: number) => (Math.abs(a - b) > 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)) ? b - a : 0);

export function rankQuotaCandidates<T extends QuotaCandidate>(items: readonly T[], tieBreak: (a: T, b: T) => number): T[] {
  const weeklyOnly: T[] = [];
  const fiveHour: T[] = [];
  const unscored: T[] = [];
  for (const x of items) {
    if (x.score === undefined || !Number.isFinite(x.score)) unscored.push(x);
    else if (x.hasSessionLimit) fiveHour.push(x);
    else weeklyOnly.push(x);
  }
  weeklyOnly.sort((a, b) => a.resetsAtMs - b.resetsAtMs || tieBreak(a, b));
  fiveHour.sort((a, b) => scoreDiff(a.score!, b.score!) || tieBreak(a, b));
  unscored.sort((a, b) => a.resetsAtMs - b.resetsAtMs || tieBreak(a, b));

  const out: T[] = [];
  let wi = 0;
  let fi = 0;
  while (wi < weeklyOnly.length && fi < fiveHour.length) {
    const w = weeklyOnly[wi];
    const f = fiveHour[fi];
    const cmp = scoreDiff(f.score! * FIVE_HOUR_MIXED_WEIGHT, w.score!) || w.resetsAtMs - f.resetsAtMs || tieBreak(f, w);
    if (cmp <= 0) {
      out.push(f);
      fi++;
    } else {
      out.push(w);
      wi++;
    }
  }
  while (wi < weeklyOnly.length) out.push(weeklyOnly[wi++]);
  while (fi < fiveHour.length) out.push(fiveHour[fi++]);
  for (const u of unscored) out.push(u);
  return out;
}

/**
 * A list as kept (w9100, updated w9194): `primary` models compete via hybrid quota ranking (weekly-only plans by soonest
 * reset, 5-hour plans by weighted quota score, mixed by comparing the best 5-hour plan against the soonest-expiring
 * weekly-only plan on the same %/day scale), so Claude and Antigravity plans both get used up before they reset; `fallback`
 * models are used in strict order only when no primary model can run. One primary model pins it.
 */
export type { ModelTiers };

const dedupe = (xs: string[]) => [...new Set(xs)];
const tiers = (primary: string[], fallback: string[] = []): ModelTiers => {
  const p = dedupe(primary);
  return { primary: p, fallback: dedupe(fallback).filter((m) => !p.includes(m)) };
};

/**
 * What Auto is for each list (w9135, lothsahn, 2026-12-13):
 * - chat: Primary orchestratorModel (opus), Fallback gemini (gemini-4-neon), or Primary orchestratorModel alone when
 *   config orchestrator.gemini is "off" (`geminiOff`).
 * - worker: Primary gemini-4-neon and workerModel (opus), no Fallback.
 * - small: Primary gemini-4-neon and sonnet, no Fallback.
 * - dispatcher: unchanged (config orchestrator.gemini if set, then orchestratorModel).
 */
export function autoModelTiers(kind: AnyModelList, o: { gemini?: string; geminiOff?: boolean; agyDefault?: boolean; orchestratorModel?: string; workerModel?: string } = {}): ModelTiers {
  const own = o.orchestratorModel?.trim() || 'opus';
  switch (kind) {
    case 'chat':
      if (o.geminiOff) return tiers([own]);
      return o.agyDefault ? tiers([o.gemini || 'gemini-4-neon'], [own]) : tiers([own], [o.gemini || 'gemini-4-neon']);
    case 'dispatcher':
      return o.gemini || (o.agyDefault && !o.geminiOff) ? tiers([o.gemini || 'gemini-4-neon'], [own]) : tiers([own]);
    case 'worker':
      return tiers(['gemini-4-neon', o.workerModel?.trim() || 'opus']);
    case 'small':
      return tiers(['gemini-4-neon', 'sonnet']);
  }
}

function listProblem(list: unknown, what: string, seen: Set<string>): string | undefined {
  if (!Array.isArray(list)) return `${what} is an array of model ids`;
  for (const x of list) {
    const m = typeof x === 'string' ? catalogModel(x) : undefined;
    if (!m) return `${JSON.stringify(x)} is not a model here: one of ${MODEL_CATALOG.map((c) => c.id).join(', ')}`;
    if (seen.has(m.id)) return `${m.id} is in the list twice`;
    seen.add(m.id);
  }
  return undefined;
}

/**
 * The problem with a list a person or a tool sends, or undefined. null is Auto. A plain array is a Primary tier with no
 * Fallback (the shape before tiers); else `{primary, fallback?}`. A model may appear once across both tiers.
 */
export function modelListProblem(list: unknown): string | undefined {
  if (list === null || list === undefined) return undefined;
  const seen = new Set<string>();
  if (Array.isArray(list)) return listProblem(list, 'a model list', seen);
  if (typeof list !== 'object') return 'a model list is {primary: [...], fallback: [...]}, an array of model ids, or null for Auto';
  const o = list as { primary?: unknown; fallback?: unknown };
  return listProblem(o.primary ?? [], 'primary', seen) ?? listProblem(o.fallback ?? [], 'fallback', seen);
}

/**
 * A list as kept: lower case, catalog ids only, no repeats across tiers; undefined (Auto) when both tiers are empty. A
 * Fallback with no Primary moves up to Primary (something has to compete). Takes the old plain-array shape as Primary.
 */
export function normalizeModelTiers(list: unknown): ModelTiers | undefined {
  if (!list) return undefined;
  const clean = (xs: unknown) => (Array.isArray(xs) ? xs.filter((x): x is string => typeof x === 'string').map((x) => x.trim().toLowerCase()).filter((x) => !!catalogModel(x)) : []);
  const raw = Array.isArray(list) ? { primary: clean(list), fallback: [] } : { primary: clean((list as ModelTiers).primary), fallback: clean((list as ModelTiers).fallback) };
  const t = raw.primary.length ? tiers(raw.primary, raw.fallback) : tiers(raw.fallback);
  return t.primary.length ? t : undefined;
}

/** Each person's lists, by user id (AppSettings.modelLists). */
export type ModelListsByPerson = Readonly<Record<string, Partial<Record<ModelListKind, ModelTiers>>>>;

const keyOf = (byPerson: ModelListsByPerson | undefined, person: string | undefined) =>
  person ? Object.keys(byPerson ?? {}).find((k) => k.toLowerCase() === person.toLowerCase()) : undefined;

/** A person's own list of that kind, or undefined for Auto. */
export function storedModelTiers(byPerson: ModelListsByPerson | undefined, person: string | undefined, kind: ModelListKind): ModelTiers | undefined {
  const k = keyOf(byPerson, person);
  return normalizeModelTiers(k ? byPerson![k]?.[kind] : undefined);
}

/** The lists with `person`'s `kind` set to `list` (undefined or empty: Auto, the key removed). `person` is the login's own spelling. */
export function withModelTiers(byPerson: ModelListsByPerson | undefined, person: string, kind: ModelListKind, list: unknown): Record<string, Partial<Record<ModelListKind, ModelTiers>>> {
  const k = keyOf(byPerson, person) ?? person;
  const out: Record<string, Partial<Record<ModelListKind, ModelTiers>>> = { ...(byPerson ?? {}) };
  const mine = { ...(out[k] ?? {}) };
  const keep = normalizeModelTiers(list);
  if (keep) mine[kind] = keep;
  else delete mine[kind];
  if (k !== person) delete out[k];
  if (Object.keys(mine).length) out[person] = mine;
  else delete out[person];
  return out;
}

/**
 * What an engine says of a model now: `out` (why it cannot run: "Gemini quota used up until 14:00 UTC"), else usable, with
 * `resetsAt` (ISO) when its quota window resets, `score` (%/day, w9194), and `hasSessionLimit` (true when the plan has a
 * 5-hour window; false for weekly-only plans such as Claude Ultra).
 */
export interface ModelState {
  out?: string;
  resetsAt?: string;
  score?: number;
  hasSessionLimit?: boolean;
}
export type ModelAvailability = (model: string, engine: ModelEngine) => ModelState;

export interface ModelResolution {
  /** The model to start on. */
  model: string;
  engine: ModelEngine;
  /** The tier it came from. */
  tier: 'primary' | 'fallback';
  /** Its quota's reset, when the pick knew it. */
  resetsAt?: string;
  /** Its weighted quota score in %/day, when known (w9194). */
  score?: number;
  /** The list it came from is Auto (no list stored): callers keep their per-role rules for a Claude pick (routine turns, small starts). */
  auto: boolean;
  /** The list it was picked from. */
  tiers: ModelTiers;
  /** The models that could not run now, and why. */
  skipped: { model: string; why: string }[];
  /** Usable primary models it was picked over (a lower score or later reset), for the Settings line. */
  passed: { model: string; resetsAt?: string; score?: number }[];
  /** Nothing in the list can run now: `model` is its first primary entry, which waits for its engine as before w9100. */
  none?: true;
}

const resetMs = (iso: string | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : Infinity;
};

/**
 * The model a list picks now (w9100, updated w9194). Primary: of the models whose engine can run them, the one with the
 * highest weighted quota score (weekly % left per effective hour to reset × 5-hour room; a scored model beats an unscored
 * one; ties within 1e-9 break by soonest future reset, then list order). Fallback: the first that can run, in order, only
 * when no primary one can. When none can, the first primary entry is kept (it waits for its pool, as a session always did).
 */
export function resolveModelTiers(t: ModelTiers, available: ModelAvailability, auto = false, now = Date.now()): ModelResolution {
  const skipped: { model: string; why: string }[] = [];
  const when = (iso?: string) => {
    const ms = resetMs(iso);
    return ms > now ? ms : Infinity;
  };
  const ok: { model: string; resetsAt?: string; resetsAtMs: number; score?: number; hasSessionLimit: boolean; i: number }[] = [];
  t.primary.forEach((model, i) => {
    const st = available(model, engineOf(model));
    if (st.out) skipped.push({ model, why: st.out });
    else {
      const score = typeof st.score === 'number' && Number.isFinite(st.score) ? st.score : undefined;
      ok.push({ model, resetsAt: st.resetsAt, resetsAtMs: when(st.resetsAt), score, hasSessionLimit: st.hasSessionLimit ?? true, i });
    }
  });
  if (ok.length) {
    const ranked = rankQuotaCandidates(ok, (a, b) => a.resetsAtMs - b.resetsAtMs || a.i - b.i);
    const best = ranked[0];
    return {
      model: best.model,
      engine: engineOf(best.model),
      tier: 'primary',
      ...(best.resetsAt ? { resetsAt: best.resetsAt } : {}),
      ...(best.score !== undefined ? { score: best.score } : {}),
      auto,
      tiers: t,
      skipped,
      passed: ranked
        .slice(1)
        .map(({ model, resetsAt, score }) => ({ model, ...(resetsAt ? { resetsAt } : {}), ...(score !== undefined ? { score } : {}) })),
    };
  }
  for (const model of t.fallback) {
    const st = available(model, engineOf(model));
    if (!st.out)
      return {
        model,
        engine: engineOf(model),
        tier: 'fallback',
        ...(st.resetsAt ? { resetsAt: st.resetsAt } : {}),
        ...(typeof st.score === 'number' && Number.isFinite(st.score) ? { score: st.score } : {}),
        auto,
        tiers: t,
        skipped,
        passed: [],
      };
    skipped.push({ model, why: st.out });
  }
  const first = t.primary[0] ?? 'opus';
  return { model: first, engine: engineOf(first), tier: 'primary', auto, tiers: t, skipped, passed: [], none: true };
}

/** One line for a log or a tool's reply: "gemini-4-neon (primary; score 22.7%/day; quota resets 2026-12-14T09:00Z)" or "opus (fallback; skipped ...)". */
export function resolutionLine(r: ModelResolution): string {
  const skipped = r.skipped.map((s) => `${s.model}: ${s.why}`).join('; ');
  if (r.none) return `${r.model} (nothing in the list can run now, so it waits for its pool: ${skipped})`;
  const bits = [
    r.tier,
    ...(r.score !== undefined ? [`score ${r.score.toFixed(1)}%/day`] : []),
    ...(r.resetsAt ? [`quota resets ${r.resetsAt.slice(0, 16)}Z`] : []),
    ...(skipped ? [`skipped ${skipped}`] : []),
  ];
  return `${r.model} (${bits.join('; ')})`;
}

/** Every model of a list, primary first. */
export const tierModels = (t: ModelTiers | undefined): string[] => (t ? [...t.primary, ...t.fallback] : []);

/** The legacy Claude choices (w8628 "Default model") and Gemini ones (agy's), as set_default_model and old clients send them. */
export const LEGACY_CLAUDE = ['fable', 'opus', 'sonnet'] as const;
export const LEGACY_GEMINI: Readonly<Record<string, string>> = { neon: 'gemini-4-neon', 'neon-xhigh': 'gemini-4-neon-xhigh', helium: 'gemini-helium', 'helium-xhigh': 'gemini-helium-xhigh' };

/**
 * w9100's migration of the settings w8628 kept (AppSettings.model: one Claude model forced on a person's orchestrator and
 * workers alike; AppSettings.geminiModel: the model of their agy runs) into lists, once, at load: a forced Claude model
 * becomes the Primary of their Chat, Workers and small-task lists (it forced all three), and a Gemini pick becomes their
 * Workers Fallback (after Opus as Primary when no Claude model was forced), so Claude stays first as it was. Undefined:
 * nothing to migrate (lists kept already, or no old setting).
 */
export function migrateModelSettings(s: { model?: Record<string, string>; geminiModel?: Record<string, string>; modelLists?: unknown }): Record<string, Partial<Record<ModelListKind, ModelTiers>>> | undefined {
  if (s.modelLists !== undefined) return undefined;
  const people = new Set([...Object.keys(s.model ?? {}), ...Object.keys(s.geminiModel ?? {})]);
  if (!people.size) return undefined;
  const out: Record<string, Partial<Record<ModelListKind, ModelTiers>>> = {};
  for (const p of people) {
    const c = (s.model?.[p] ?? '').toLowerCase();
    const claude = (LEGACY_CLAUDE as readonly string[]).includes(c) ? c : undefined;
    const gemini = LEGACY_GEMINI[(s.geminiModel?.[p] ?? '').toLowerCase()];
    const lists: Partial<Record<ModelListKind, ModelTiers>> = {};
    if (claude) lists.chat = tiers([claude]);
    if (claude) lists.small = tiers([claude]);
    if (claude || gemini) lists.worker = tiers([claude ?? 'opus'], gemini ? [gemini] : []);
    if (Object.keys(lists).length) out[p] = lists;
  }
  return out;
}

/** The first model of an engine in a list, primary first (the Gemini model an agy run takes when config, not the list, put it there). */
export const firstOfEngine = (t: ModelTiers | undefined, engine: ModelEngine): string | undefined => tierModels(t).find((m) => engineOf(m) === engine);

/**
 * w9100 / w9194: an Antigravity sign-in's Gemini quota as a list sees it, from its last `agy usage` check (AgyAccounts,
 * w9018): `out` when a Gemini group's window is used up (100%) and has not reset yet; else its weighted quota score
 * (weekly % left per effective hour to reset × 5-hour room, w9194) and reset time. A missing or already-reset 5-hour meter
 * counts as 0% used (full 5-hour room, never the old 50% placeholder of r36). When a group has only a 5-hour window and no
 * weekly window, its score is computed over the 5-hour window with offset 0. No check yet, or no Gemini group: usable,
 * score and reset unknown (agy itself refuses a run past its quota, and the coordinator falls back then).
 */
export function agyGeminiQuota(
  groups: readonly { group: string; weekly?: { percent: number; resetsAt?: string }; fiveHour?: { percent: number; resetsAt?: string } }[] | undefined,
  now = Date.now(),
  offsetHours = DEFAULT_RESET_OFFSET_HOURS,
  capPercent = 100,
): ModelState {
  const gem = (groups ?? []).filter((g) => /gemini/i.test(g.group));
  const live = (iso: string | undefined) => !iso || !(Date.parse(iso) <= now);
  const future = (iso: string | undefined): iso is string => !!iso && Date.parse(iso) > now;
  for (const g of gem) {
    for (const m of [g.weekly, g.fiveHour]) {
      if (m && m.percent >= 100 && live(m.resetsAt)) return { out: `Gemini quota (${g.group}) used up${m.resetsAt ? ` until ${m.resetsAt.slice(0, 16).replace('T', ' ')} UTC` : ''}` };
    }
  }
  const scored: { resetsAt: string; score: number; hasSessionLimit: boolean }[] = [];
  for (const g of gem) {
    if (g.weekly && future(g.weekly.resetsAt)) {
      const hasSessionLimit = !!g.fiveHour;
      const sessionPercent = g.fiveHour && live(g.fiveHour.resetsAt) ? g.fiveHour.percent : 0;
      const score = quotaScorePerDay({ weeklyPercent: g.weekly.percent, weeklyResetsAt: g.weekly.resetsAt, sessionPercent, now, offsetHours, capPercent });
      if (score !== undefined) scored.push({ resetsAt: g.weekly.resetsAt, score, hasSessionLimit });
    } else if (g.fiveHour && future(g.fiveHour.resetsAt)) {
      const score = quotaScorePerDay({ weeklyPercent: g.fiveHour.percent, weeklyResetsAt: g.fiveHour.resetsAt, sessionPercent: 0, now, offsetHours: 0 });
      if (score !== undefined) scored.push({ resetsAt: g.fiveHour.resetsAt, score, hasSessionLimit: true });
    }
  }
  if (scored.length) {
    scored.sort((a, b) => scoreDiff(a.score, b.score) || Date.parse(a.resetsAt) - Date.parse(b.resetsAt));
    return { resetsAt: scored[0].resetsAt, score: scored[0].score, hasSessionLimit: scored[0].hasSessionLimit };
  }
  const soonest = (xs: (string | undefined)[]) => xs.filter(future).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const resetsAt = soonest(gem.map((g) => g.weekly?.resetsAt)) ?? soonest(gem.map((g) => g.fiveHour?.resetsAt));
  return resetsAt ? { resetsAt } : {};
}

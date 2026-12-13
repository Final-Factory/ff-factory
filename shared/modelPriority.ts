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
 * and "gemini-4-neon-xhigh" for Neon's extra-high level).
 */
export const MODEL_CATALOG: readonly CatalogModel[] = [
  { id: 'fable', engine: 'claude', label: 'Fable 5.2', full: 'claude-fable-5-2' },
  { id: 'opus', engine: 'claude', label: 'Opus 5.5', full: 'claude-opus-5-5' },
  { id: 'sonnet', engine: 'claude', label: 'Sonnet 5.5', full: 'claude-sonnet-5-5' },
  { id: 'gemini-4-neon', engine: 'agy', label: 'Gemini 4 Neon', full: 'gemini-4-neon' },
  { id: 'gemini-4-neon-xhigh', engine: 'agy', label: 'Gemini 4 Neon, extra-high effort', full: 'gemini-4-neon-xhigh' },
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
    tip: 'Picks the available model whose quota resets soonest, so no plan resets with unused quota. Ties or unknown reset times follow list order; a single model pins it.',
  },
  fallback: {
    label: 'Fallback',
    tip: 'Tried in list order only when no Primary model can run (for example, out of quota or no sign-in).',
  },
};

/**
 * A list as kept (w9100, lothsahn's "Primary + Fallback tiers with soonest-reset scheduling in Primary"): `primary` models
 * compete, and the one whose quota resets soonest is used, so neither a Claude plan nor an Antigravity plan resets with quota
 * left unused; `fallback` models are used in strict order only when no primary model can run. One primary model pins it.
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
export function autoModelTiers(kind: AnyModelList, o: { gemini?: string; geminiOff?: boolean; orchestratorModel?: string; workerModel?: string } = {}): ModelTiers {
  const own = o.orchestratorModel?.trim() || 'opus';
  switch (kind) {
    case 'chat':
      return o.geminiOff ? tiers([own]) : tiers([own], [o.gemini || 'gemini-4-neon']);
    case 'dispatcher':
      return o.gemini ? tiers([o.gemini], [own]) : tiers([own]);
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
 * `resetsAt` (ISO) when its quota window that would go unused resets (the weekly one; agy's 5-hour one when it has no weekly).
 */
export interface ModelState {
  out?: string;
  resetsAt?: string;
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
  /** The list it came from is Auto (no list stored): callers keep their per-role rules for a Claude pick (routine turns, small starts). */
  auto: boolean;
  /** The list it was picked from. */
  tiers: ModelTiers;
  /** The models that could not run now, and why. */
  skipped: { model: string; why: string }[];
  /** Usable primary models it was picked over (a later reset), for the Settings line. */
  passed: { model: string; resetsAt?: string }[];
  /** Nothing in the list can run now: `model` is its first primary entry, which waits for its engine as before w9100. */
  none?: true;
}

const resetMs = (iso: string | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : Infinity;
};

/**
 * The model a list picks now (w9100). Primary: of the models whose engine can run them, the one whose quota resets soonest
 * (a reset already past or unknown counts as last; ties and unknowns keep list order). Fallback: the first that can run, in
 * order, only when no primary one can. When none can, the first primary entry is kept (it waits for its pool, as a session
 * always did).
 */
export function resolveModelTiers(t: ModelTiers, available: ModelAvailability, auto = false, now = Date.now()): ModelResolution {
  const skipped: { model: string; why: string }[] = [];
  const ok: { model: string; resetsAt?: string; i: number }[] = [];
  t.primary.forEach((model, i) => {
    const st = available(model, engineOf(model));
    if (st.out) skipped.push({ model, why: st.out });
    else ok.push({ model, resetsAt: st.resetsAt, i });
  });
  const when = (x: { resetsAt?: string }) => {
    const ms = resetMs(x.resetsAt);
    return ms > now ? ms : Infinity;
  };
  if (ok.length) {
    const best = [...ok].sort((a, b) => when(a) - when(b) || a.i - b.i)[0];
    return { model: best.model, engine: engineOf(best.model), tier: 'primary', resetsAt: best.resetsAt, auto, tiers: t, skipped, passed: ok.filter((x) => x !== best).map(({ model, resetsAt }) => ({ model, resetsAt })) };
  }
  for (const model of t.fallback) {
    const st = available(model, engineOf(model));
    if (!st.out) return { model, engine: engineOf(model), tier: 'fallback', resetsAt: st.resetsAt, auto, tiers: t, skipped, passed: [] };
    skipped.push({ model, why: st.out });
  }
  const first = t.primary[0] ?? 'opus';
  return { model: first, engine: engineOf(first), tier: 'primary', auto, tiers: t, skipped, passed: [], none: true };
}

/** One line for a log or a tool's reply: "gemini-4-neon (primary, resets 2026-12-14T09:00Z)" or "opus (fallback; skipped ...)". */
export function resolutionLine(r: ModelResolution): string {
  const skipped = r.skipped.map((s) => `${s.model}: ${s.why}`).join('; ');
  if (r.none) return `${r.model} (nothing in the list can run now, so it waits for its pool: ${skipped})`;
  const bits = [r.tier, ...(r.resetsAt ? [`quota resets ${r.resetsAt.slice(0, 16)}Z`] : []), ...(skipped ? [`skipped ${skipped}`] : [])];
  return `${r.model} (${bits.join('; ')})`;
}

/** Every model of a list, primary first. */
export const tierModels = (t: ModelTiers | undefined): string[] => (t ? [...t.primary, ...t.fallback] : []);

/** The legacy Claude choices (w8628 "Default model") and Gemini ones (agy's), as set_default_model and old clients send them. */
export const LEGACY_CLAUDE = ['fable', 'opus', 'sonnet'] as const;
export const LEGACY_GEMINI: Readonly<Record<string, string>> = { neon: 'gemini-4-neon', 'neon-xhigh': 'gemini-4-neon-xhigh' };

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
 * w9100: an Antigravity sign-in's Gemini quota as a list sees it, from its last `agy usage` check (AgyAccounts, w9018):
 * `out` when a Gemini group's window is used up (100%) and has not reset yet; else when the quota that would go unused
 * resets (the soonest Gemini weekly reset, or 5-hour when no group has a weekly). No check yet, or no Gemini group: usable,
 * reset unknown (agy itself refuses a run past its quota, and the coordinator falls back then).
 */
export function agyGeminiQuota(groups: readonly { group: string; weekly?: { percent: number; resetsAt?: string }; fiveHour?: { percent: number; resetsAt?: string } }[] | undefined, now = Date.now()): ModelState {
  const gem = (groups ?? []).filter((g) => /gemini/i.test(g.group));
  const live = (iso: string | undefined) => !iso || !(Date.parse(iso) <= now);
  for (const g of gem) {
    for (const m of [g.weekly, g.fiveHour]) {
      if (m && m.percent >= 100 && live(m.resetsAt)) return { out: `Gemini quota (${g.group}) used up${m.resetsAt ? ` until ${m.resetsAt.slice(0, 16).replace('T', ' ')} UTC` : ''}` };
    }
  }
  const soonest = (xs: (string | undefined)[]) => xs.filter((x): x is string => !!x && Date.parse(x) > now).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const resetsAt = soonest(gem.map((g) => g.weekly?.resetsAt)) ?? soonest(gem.map((g) => g.fiveHour?.resetsAt));
  return resetsAt ? { resetsAt } : {};
}

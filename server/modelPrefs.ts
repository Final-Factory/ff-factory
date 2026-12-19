// Each person's default models (w8628, lothsahn, 2026-12-06: "a configuration option for the default model for the pool ...
// under "Claude pool" ... Fable/Opus/Sonnet", "For each there should also be an "Auto" option that will pick the best model.
// That should do what we do today", "The model setting should be per user, as it is today for the pool selection").
// Stored like the pool setting (AppSettings.model / .geminiModel, by user id); "auto" is the absence of a key, so a person
// who never picks runs exactly as before. docs/vault.md section 4, "Default model".

/** The Claude choices: "auto" keeps today's per-role models; the others force that model on the person's sessions. */
export const CLAUDE_MODEL_CHOICES = ['auto', 'fable', 'opus', 'sonnet'] as const;
export type ClaudeModelChoice = (typeof CLAUDE_MODEL_CHOICES)[number];

/** The full ids the aliases stand for (the Claude 5 family), for the Settings label only: sessions get the alias. */
export const CLAUDE_MODEL_IDS: Readonly<Record<Exclude<ClaudeModelChoice, 'auto'>, string>> = {
  fable: 'claude-fable-5-2',
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
};

/**
 * The Antigravity CLI (agy) choices and the `--model` id each passes (agy 1.5.23, https://antigravity.google/docs/models:
 * "gemini-4-neon", "gemini-4-neon-xhigh"). "auto" passes no --model: agy's own default, which is Neon (lothsahn: "For
 * Antigravity, Auto should use Neon"), so nothing changes for an account whose plan lacks it until someone picks.
 */
export const GEMINI_MODEL_CHOICES = ['auto', 'neon', 'neon-xhigh', 'helium', 'helium-xhigh'] as const;
export type GeminiModelChoice = (typeof GEMINI_MODEL_CHOICES)[number];
/** w8996: config orchestrator.gemini's model id ("neon" → gemini-4-neon), or undefined when coordinators run on Claude. */
export function coordinatorGeminiModel(setting: string | null | undefined): string | undefined {
  const v = (setting ?? '').trim();
  if (!v || v === 'off') return undefined;
  return (GEMINI_MODEL_IDS as Record<string, string>)[v] ?? (/^gemini-[a-z0-9.-]{1,60}$/.test(v) ? v : undefined);
}

export const GEMINI_MODEL_IDS: Readonly<Record<Exclude<GeminiModelChoice, 'auto'>, string>> = {
  neon: 'gemini-4-neon',
  'neon-xhigh': 'gemini-4-neon-xhigh',
  helium: 'gemini-helium',
  'helium-xhigh': 'gemini-helium-xhigh',
};

const keyOf = (prefs: Readonly<Record<string, string>> | undefined, person: string | undefined) =>
  person ? Object.keys(prefs ?? {}).find((k) => k.toLowerCase() === person.toLowerCase()) : undefined;

/** A person's forced Claude model ("fable", "opus", "sonnet"), or undefined for Auto (no setting, nobody, or an unknown value). */
export function claudeModelOf(prefs: Readonly<Record<string, string>> | undefined, person: string | undefined): Exclude<ClaudeModelChoice, 'auto'> | undefined {
  const k = keyOf(prefs, person);
  const v = k ? prefs![k] : undefined;
  return v && v !== 'auto' && (CLAUDE_MODEL_CHOICES as readonly string[]).includes(v) ? (v as Exclude<ClaudeModelChoice, 'auto'>) : undefined;
}

/** A person's Gemini choice, "auto" when unset. */
export function geminiChoiceOf(prefs: Readonly<Record<string, string>> | undefined, person: string | undefined): GeminiModelChoice {
  const k = keyOf(prefs, person);
  const v = k ? prefs![k] : undefined;
  return v && (GEMINI_MODEL_CHOICES as readonly string[]).includes(v) ? (v as GeminiModelChoice) : 'auto';
}

/** The `--model` id agy is run with for a person, or undefined (Auto: agy's default, Neon). */
export function geminiModelIdOf(prefs: Readonly<Record<string, string>> | undefined, person: string | undefined): string | undefined {
  const c = geminiChoiceOf(prefs, person);
  return c === 'auto' ? undefined : GEMINI_MODEL_IDS[c];
}

/**
 * The settings with `person`'s set to `value`: "auto" (or null/empty) removes their key. Throws, nothing changed, on an
 * unknown login or a value not in `choices`. `people` are the logins (user ids); keys are kept in the login's own spelling.
 */
export function withModelPref(
  prefs: Readonly<Record<string, string>> | undefined,
  person: string,
  value: string | null | undefined,
  people: readonly string[],
  choices: readonly string[],
  what: string,
): Record<string, string> {
  const who = people.find((u) => u.toLowerCase() === person.trim().toLowerCase());
  if (!who) throw new Error(`${person} is not a login here (${people.join(', ')})`);
  const v = (value ?? '').trim().toLowerCase() || 'auto';
  if (!choices.includes(v)) throw new Error(`${what} is one of ${choices.join(', ')} (got "${value}")`);
  const out = Object.fromEntries(Object.entries(prefs ?? {}).filter(([k]) => k.toLowerCase() !== who.toLowerCase()));
  if (v !== 'auto') out[who] = v;
  return out;
}

/** A model_reason "asked: <the person's words>": a start whose model a person named keeps it over a forced default (a "small: ..." one does not). */
export const isAskedReason = (reason: string | undefined) => /^\s*asked\s*:/i.test(reason ?? '');

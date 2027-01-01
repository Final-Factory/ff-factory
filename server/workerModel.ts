// Which model a worker starts on (w2010, lothsahn, 2026-10-24: "workers should be opus medium thinking", then "if the
// dispatcher is confident the task is small, it can start a sonnet worker directly"). Every worker starts on config
// defaultModel (opus) at worker.effort (medium); an orchestrator that names another model says why in model_reason, and
// the reason goes into the request's log and the start reply. docs/orchestrators.md "Which model a worker starts on".

import { isAskedReason } from './modelPrefs.ts';
import { engineOf } from '../shared/modelPriority.ts';

/** What start_agent says when an orchestrator names another model with no reason. */
export const MODEL_REASON_HELP =
  'model_reason is required with a model other than the default: "small: <why it fits Small tasks>" (read-only/post-deploy log checks, fixed-script bench or timed legs, routine disk clean-up or branch salvage, docs/wording/changelogs, dependency bumps, mechanical merges/refactors, or contained single-subsystem bug/test/tooling fixes with clear done-criteria; never architecture, security fences/guards/redaction, cleanup data-loss safety, simulation/determinism/netcode/save state, ambiguous design, independent reviews, or open-ended root-cause hunts), or "asked: <the person\'s words naming the model>". Otherwise leave model out: workers start on the default.';

/**
 * Whether config models admit a model (w5): an entry of the list, or a full Claude id ("claude-fable-5-2",
 * "claude-opus-5-5[1m]") of a family the list names by its alias, so a model Anthropic releases can be picked by its id
 * as soon as the bundled Claude Code knows it, without a config edit.
 */
export function modelAllowed(models: string[], model: string): boolean {
  if (models.includes(model) || isGeminiModel(model)) return true;
  const family = /^claude-(opus|sonnet|haiku|fable|mythos)-\d{1,2}(?:-\d{1,2})?(?:\[1m\])?$/.exec(model)?.[1];
  return !!family && models.includes(family);
}

/**
 * w8946 (ben, 2026-12-10: "please use neon high to plan for the final factory cell work, and neon medium to implement"): a
 * Gemini model ("gemini-4-neon"). A worker started on one runs on the Antigravity CLI (docs/agy-runtime.md, "One worker on
 * agy") with its person's Antigravity sign-in, whatever config agentProvider says for workers.
 */
export const isGeminiModel = (model: string | undefined): boolean => /^gemini-[a-z0-9][a-z0-9.-]*$/.test((model ?? '').trim().toLowerCase());

/** The model Auto starts a worker on (w8744: config defaultModel is "auto", which is Opus; a test rig may name another). */
export const autoWorkerModel = (cfg: { defaultModel: string }): string => {
  const m = cfg.defaultModel?.trim().toLowerCase();
  return m && m !== 'auto' ? m : 'opus';
};

/** Whether a model reason marks a small task ("small: <why>"): the person's Small tasks list applies (w9100). */
export const isSmallReason = (reason: string | undefined): boolean => /^\s*small\s*:/i.test(reason ?? '');

/** The model Auto starts a small task on (w11692): Sonnet, where config models admits it, else what Auto starts any worker on. */
export const autoSmallModel = (cfg: { models: string[]; defaultModel: string }): string => (modelAllowed(cfg.models, 'sonnet') ? 'sonnet' : autoWorkerModel(cfg));

/** What a model parameter's description says it takes. */
export const modelChoices = (cfg: { models: string[]; defaultModel: string }) =>
  `One of ${cfg.models.join(', ')} or their full ids, or a Gemini model such as gemini-4-neon or gemini-helium (runs on agy). Omit it: the person's default (Settings, read live), else Auto (${autoWorkerModel(cfg)}).`;

/** Families a "small: <why>" reason may pick under Auto (w2010: a task the dispatcher is sure is small). */
const SMALL_MODELS: ReadonlySet<string> = new Set(['sonnet', 'haiku']);

/**
 * What start_agent answers an orchestrator that names a model under Auto with neither "small:" (sonnet or haiku) nor
 * "asked:" (w8744: at 22:24Z on 2026-12-06 the dispatcher started w8736 on fable with model_reason "lothsahn's default
 * model", a copy from its context, 7 minutes after lothsahn set his default back to Auto in Settings).
 */
export const autoModelRefusal = (cfg: { defaultModel: string }, model: string, who: string | undefined) =>
  `${who ? `${who}'s` : "the person's"} default model is Auto now (Settings, "Claude pool", the same setting set_default_model writes; read live at every start, never from your notes): leave model out and the worker starts on ${autoWorkerModel(cfg)}. ${model} needs model_reason "asked: <the person's words naming ${model} for this request>"${SMALL_MODELS.has(modelFamily(model)) ? ' or "small: <why it fits Small tasks>"' : ''}.`;

/**
 * w8888: the start line's model words when the person's default changed between start_agent reading it (`was`) and the
 * worker's start reading it again (`now`): startWorker took `now`, so the line says that, not the note made from `was`.
 */
export function liveDefaultNote(cfg: { models: string[]; defaultModel: string }, note: string, was: string | undefined, now: string | undefined, who: string | undefined, reason?: string): string {
  if (was === now) return note;
  if (isSmallReason(reason)) return smallNote(now ?? autoSmallModel(cfg), reason, who, !now);
  const whose = who ? `${who}'s` : "the person's";
  return now ? ` on ${now} (default list: ${now}; ${whose} default model)` : ` on ${autoWorkerModel(cfg)} (default list: ${autoWorkerModel(cfg)}; ${whose} default model is Auto now)`;
}

/** w11711: the start line's model words for a worker its start moved to another provider (startWorker): what it runs on too. */
export function movedAtStartNote(runsOn: string | undefined, note: string): string {
  const named = /^ on (\S+)/.exec(note)?.[1];
  return named && runsOn && engineOf(named) !== engineOf(runsOn) ? `${note}, moved at its start to ${runsOn}` : note;
}

/** At most this many characters of a reason are kept in the log. */
export const MODEL_REASON_MAX = 200;

/** w11692: a small start's words when its model came from a list: the reason stays in the log, so small starts can be counted. */
function smallNote(model: string, reason: string | undefined, who: string | undefined, auto = false): string {
  const why = (reason ?? '').replace(/\s+/g, ' ').trim().slice(0, MODEL_REASON_MAX);
  return ` on ${model} (small list: ${model}; ${why}; ${who ? `${who}'s` : "the person's"} Small tasks list${auto ? ' is Auto' : ''})`;
}

/**
 * The model a start names and the words its log line carries (" on sonnet (small: one doc file)"), or throws: an unknown
 * model, or an orchestrator naming a non-default model without a reason. A person (from "human") needs no reason: naming
 * the model is their explicit choice.
 */
export function workerModelChoice(
  cfg: { models: string[]; defaultModel: string },
  a: { model?: string; model_reason?: string },
  from: 'human' | 'orchestrator',
  forced?: string,
  who?: string,
): { model?: string; note: string; asked?: true } {
  const raw = a.model?.trim().toLowerCase() || undefined;
  const model = raw === 'auto' ? undefined : raw;
  const auto = autoWorkerModel(cfg);
  // w8703: a model a person named (a dashboard start on another model than the default, or "asked: <their words>") is
  // kept on the session (SessionInfo.modelPinned), so a later change of their default model leaves that worker alone.
  const named = !!model && (isAskedReason(a.model_reason) || (from === 'human' && model !== (forced ?? auto)));
  // w8628: the person's default model (Settings, "Claude pool") replaces the orchestrator's pick; a model the person named
  // (a dashboard start, or "asked: <their words>") still wins. startWorker puts the forced one on a start that names none.
  if (forced) {
    const asked = !!model && (from === 'human' || isAskedReason(a.model_reason));
    if (!asked && isSmallReason(a.model_reason)) return { model: undefined, note: smallNote(forced, a.model_reason, who) };
    if (!asked) return { model: undefined, note: ` on ${forced} (default list: ${forced}; ${who ? `${who}'s` : "the person's"} default model)` };
    const reason = a.model_reason?.replace(/\s+/g, ' ').trim().slice(0, MODEL_REASON_MAX);
    // w8742: asked for the model that is their default as well: still asked, so a later default change leaves it alone.
    if (sameModel(model, forced)) return { model: undefined, note: ` on ${forced}${reason && isAskedReason(reason) ? ` (${reason})` : " (the person's default model)"}`, ...(named ? { asked: true as const } : {}) };
    if (!modelAllowed(cfg.models, model)) throw new Error(`model must be one of ${cfg.models.join(', ')} or a full id of one of those families (default ${forced})`);
    return { model, note: ` on ${model}${reason ? ` (${reason})` : ''}`, asked: true };
  }
  // w11692: a small task that names no model starts on Auto's small model, not on the default one (it fell to Opus).
  if (!model && isSmallReason(a.model_reason)) return { model: autoSmallModel(cfg), note: smallNote(autoSmallModel(cfg), a.model_reason, who, true) };
  // w11877: every start line says which list picked the model; Auto's own pick too.
  if (named && model === auto) return { model, note: ` on ${auto} (${(a.model_reason ?? '').replace(/\s+/g, ' ').trim().slice(0, MODEL_REASON_MAX)})`, asked: true };
  if (!model || model === auto) return { model, note: ` on ${auto} (default list: ${auto}; Auto)` };
  // w8742 (lothsahn, 2026-12-06): on Auto, a model an orchestrator names because it is "the person's default model" is a
  // stale copy (the default is read here, at the start, as `forced`): the worker starts on the default instead.
  if (from === 'orchestrator' && !named && namesDefault(a.model_reason)) return { model: undefined, note: ` on ${auto} (not ${model}: the person's default is Auto now)` };
  if (!modelAllowed(cfg.models, model)) throw new Error(`model must be one of ${cfg.models.join(', ')} or a full id of one of those families (default ${auto})`);
  const reason = a.model_reason?.replace(/\s+/g, ' ').trim().slice(0, MODEL_REASON_MAX);
  if (from === 'orchestrator' && !reason) throw new Error(MODEL_REASON_HELP);
  // w8744 (lothsahn: "It should be honored unless I specifically tell you to dispatch a workitem with a different model"):
  // under Auto an orchestrator names another model only for a small task (sonnet, haiku) or on the person's words.
  if (from === 'orchestrator' && !isAskedReason(reason) && !(isSmallReason(reason) && SMALL_MODELS.has(modelFamily(model)))) {
    throw new Error(autoModelRefusal(cfg, model, who));
  }
  return { model, note: ` on ${model}${reason ? ` (${reason})` : ''}`, ...(named ? { asked: true as const } : {}) };
}

/**
 * The family a model names ("fable" for "fable", "claude-fable-5-2" and "claude-fable-5-2[1m]"), else the name itself in
 * lower case. A session's `model` is the name it was started with (keptModel), its `activeModel` the full id that answers.
 */
export function modelFamily(model: string | undefined): string {
  const m = (model ?? '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '');
  return /^claude-(opus|sonnet|haiku|fable|mythos)-/.exec(m)?.[1] ?? m;
}

/** Whether two model names are the same family ("opus" and "claude-opus-5-5"). */
export const sameModel = (a: string | undefined, b: string | undefined) => !!a && !!b && modelFamily(a) === modelFamily(b);

/**
 * w11694: a versioned Claude id as its alias ("claude-opus-5-5[1m]" is "opus[1m]"), which Claude Code resolves to the
 * newest version it knows at each start. An alias and a Gemini name stay as they are.
 */
export function unversioned(model: string): string {
  const m = /^claude-(opus|sonnet|haiku|fable|mythos)-[\w.-]+(\[[^\]]*\])?$/i.exec(model.trim());
  return m ? `${m[1]}${m[2] ?? ''}`.toLowerCase() : model;
}

/**
 * w11694: the `model` a session keeps once its process reports the id it runs on. The next start passes `model` again, so
 * keeping the reported id held a resumed session on the version of its first start for good. The name it was asked for
 * stays (an alias, or an id someone named); a process that reports another model leaves that model's alias. The version
 * that answers is `activeModel`.
 */
export function keptModel(asked: string | undefined, reported: string | undefined): string | undefined {
  if (!reported) return asked;
  return sameModel(asked, reported) ? asked : unversioned(reported);
}

/**
 * w11694, once: the sessions saved before keptModel hold the id their process reported. Each goes back to its alias, so its
 * next start is on the latest version, unless someone named that id: its start line in a request's log does ("started
 * worker <id> ... on claude-opus-5-5"), or `named` does (its standing agent's or the config's own model). A worker whose
 * model a person picked, with no start line left to read, keeps its id too. Changes the sessions in place; says which.
 */
export function unversionSessions(
  sessions: Iterable<{ id: string; model?: string; modelPinned?: 'asked' | 'auto'; modelAuto?: string }>,
  logs: Iterable<readonly string[] | undefined>,
  named: (id: string) => string | undefined,
): { moved: string[]; kept: string[] } {
  const starts = new Map<string, string[]>();
  for (const log of logs) {
    for (const l of log ?? []) {
      const id = /\bstarted worker (\S+) /.exec(l)?.[1];
      if (id) starts.set(id, [...(starts.get(id) ?? []), l]);
    }
  }
  const moved: string[] = [];
  const kept: string[] = [];
  for (const s of sessions) {
    const id = s.model;
    if (!id || unversioned(id) === id) continue;
    const lines = starts.get(s.id);
    const inLine = lines?.some((l) => l.split(' on ').some((rest) => rest.startsWith(id) && !/^[\w[-]/.test(rest.slice(id.length))));
    if (named(s.id) === id || inLine || (s.modelPinned === 'asked' && !lines)) {
      kept.push(`${s.id} (${id})`);
      continue;
    }
    s.model = unversioned(id);
    if (s.modelAuto) s.modelAuto = unversioned(s.modelAuto);
    moved.push(`${s.id} (${id})`);
  }
  return { moved, kept };
}

/**
 * w8703 (lothsahn, 2026-12-06: "Can we switch the workers to fable?", "When the model is switched on the UI it should
 * affect running workers too"): the model a worker's next process starts on when that is not the one it runs on, or
 * undefined (it keeps its model). `forced` is its person's default model (Settings, "Claude pool"; undefined for Auto and
 * for work nobody asked for). A worker whose model a person named, or that was started for nobody, keeps it
 * (`modelPinned`). Back on Auto, a worker a default model moved returns to the model Auto gave it (`modelAuto`); one that
 * no default ever moved keeps its own. docs/vault.md section 4, "Default model".
 */
export function workerModelWant(
  s: { model?: string; modelPinned?: 'asked' | 'auto'; modelAuto?: string },
  forced: string | undefined,
): { model: string; auto: boolean } | undefined {
  if (s.modelPinned) return undefined;
  if (forced) return sameModel(forced, s.model) ? undefined : { model: forced, auto: false };
  return s.modelAuto && !sameModel(s.modelAuto, s.model) ? { model: s.modelAuto, auto: true } : undefined;
}

/**
 * w8703: whether worker `sessionId`'s start line in a request's log names a model a person asked for ("started worker
 * <id> ... on <model> (asked: ...)", workerModelChoice's note): a worker from before SessionInfo.modelPinned was recorded
 * keeps that model, as one started since does.
 */
export function startedAsked(log: readonly string[] | undefined, sessionId: string): boolean {
  return (log ?? []).some((l) => l.includes(`started worker ${sessionId} `) && /\(asked\s*:/i.test(l));
}

/** w8742: whether a model reason says the model is someone's default ("the person's default model", "lothsahn's default model"). */
const namesDefault = (reason: string | undefined) => !isAskedReason(reason) && /\bdefault model\b/i.test(reason ?? '');

/**
 * w8742 (lothsahn, 2026-12-06: "All fable should be paused", then back to Auto): whether worker `sessionId`'s start line in
 * a request's log says its model came from a default ("on fable (the person's default model)", or an orchestrator's "on
 * fable (lothsahn's default model)"), not from a person: a worker started so before w8703 recorded modelAuto (or one a
 * dispatcher started on a stale copy of the default) follows a return to Auto like one started since.
 */
export function startedOnDefault(log: readonly string[] | undefined, sessionId: string): boolean {
  return (log ?? []).some((l) => {
    if (!l.includes(`started worker ${sessionId} `)) return false;
    return [...l.matchAll(/\son (?:claude-)?(?:opus|sonnet|haiku|fable|mythos)[\w.\[\]-]* \(([^)]*)\)/gi)].some((m) => namesDefault(m[1]));
  });
}

/**
 * w8703: system_status's "N running" part of a token's line, with each agent's model: how many run on each model, and the
 * first agents by title with theirs ("fable", or "opus, fable from its next turn" when its person's default model moves it).
 * Empty when nothing runs there.
 */
export function agentsOnLine(on: readonly { title: string; model?: string; next?: string }[], show = 3): string {
  if (!on.length) return '';
  const name = (m: string | undefined) => modelFamily(m) || 'model unknown';
  const counts = new Map<string, number>();
  for (const a of on) counts.set(name(a.model), (counts.get(name(a.model)) ?? 0) + 1);
  const by = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([m, n]) => `${n} on ${m}`).join(', ');
  const moving = on.filter((a) => a.next).length;
  const each = on.slice(0, show).map((a) => `${a.title} [${name(a.model)}${a.next ? `, ${modelFamily(a.next)} from its next turn` : ''}]`);
  return `${on.length} running (${by}${moving ? `; ${moving} move at their next turn, w8703` : ''}): ${each.join(', ')}${on.length > show ? ', …' : ''}`;
}

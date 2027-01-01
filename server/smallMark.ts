import type { WorkItem } from '../shared/types.ts';
import { isAskedReason } from './modelPrefs.ts';
import { autoWorkerModel, isSmallReason, sameModel } from './workerModel.ts';

/**
 * w11877: a request's durable "small" mark (WorkItem.smallMark). Until it, "small" was only the model_reason of one
 * start_agent call, so every start without those words (FF Factory's own timed-leg start, automatic dispatch, a replacement
 * worker, a dispatcher that left the reason out) put a fixed-script leg on the person's Workers list (w100528, w100534).
 * Every start reads it here: docs/orchestrators.md, "Which model a worker starts on".
 */
export type SmallMark = NonNullable<WorkItem['smallMark']>;

const SMALL_WHY_MAX = 160;
const clean = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/^small\s*:\s*/i, '').slice(0, SMALL_WHY_MAX);

export const smallMarkOf = (small: boolean, why: string, by: string, at: string): SmallMark => ({ small, why: clean(why) || (small ? 'marked small' : 'not small'), by, at });

const EXPLICIT_SMALL_TITLE = /^\s*(?:\[\s*small(?:\s+task)?\s*:?\s*\]|small(?:\s+task)?\s*:)/i;
const EXPLICIT_SMALL_BRIEF_LINE = /(?:^|\n)\s*(?:\[\s*small(?:\s+task)?\s*:?\s*\]|small(?:\s+task)?\s*:|(?:task\s+)?size\s*:\s*small\b)/i;
const EXPLICIT_SMALL_PHRASE = /\b(?:fits\s+(?:the\s+)?small\s+tasks?\b|route\s+(?:this\s+)?to\s+(?:the\s+)?small\s+tasks?\b|this\s+(?:is\s+a\s+|task\s+is\s+)small\s+task\b)/i;
const WORKTREE_SALVAGE_TITLE = /^\s*save\s+or\s+drop\s+the\s+work\s+left\s+in\b/i;

/**
 * Why a request starts on its person's Small tasks list ("small: <why>"), or undefined for their Workers list. Its mark
 * decides, set or cleared. Without one, two clear cases are small (w11860): a worktree-salvage job, and a request whose own
 * title or brief says it is Small. Nothing else is read from the words: security, root-cause and architecture work is never
 * moved down unless it is marked.
 */
export function requestSmallReason(w: Partial<Pick<WorkItem, 'title' | 'brief' | 'constraints' | 'folderSave' | 'smallMark'>> | undefined): string | undefined {
  if (!w) return undefined;
  if (w.smallMark) return w.smallMark.small ? `small: ${w.smallMark.why}` : undefined;
  const title = w.title ?? '';
  if (w.folderSave || WORKTREE_SALVAGE_TITLE.test(title)) return 'small: routine worktree-salvage job';
  const text = `${w.brief ?? ''}${w.constraints ? `\n${w.constraints}` : ''}`;
  if (EXPLICIT_SMALL_TITLE.test(title) || EXPLICIT_SMALL_BRIEF_LINE.test(text) || EXPLICIT_SMALL_PHRASE.test(text)) return 'small: explicitly marked Small in request';
  return undefined;
}

/**
 * The model and reason a start of `w` goes by. A small request's start is a "small:" start whatever the call says, except
 * for a model a person named: "asked: <their words>", or their own dashboard start on another model than its preselected
 * default (`forced`, else Auto's).
 */
export function withSmallMark<A extends { model?: string; model_reason?: string }>(
  cfg: { defaultModel: string },
  a: A,
  w: Parameters<typeof requestSmallReason>[0],
  from: 'human' | 'orchestrator',
  forced?: string,
): A {
  if (isSmallReason(a.model_reason)) return a;
  const why = requestSmallReason(w);
  if (!why) return a;
  const model = a.model?.trim().toLowerCase();
  if (model && model !== 'auto' && (isAskedReason(a.model_reason) || (from === 'human' && !sameModel(model, forced ?? autoWorkerModel(cfg))))) return a;
  return { ...a, model: undefined, model_reason: why };
}

/** Work a timed leg's brief may add to its timing that needs the default model. A "no" or "do not" before it takes it back. */
const NEEDS_DEFAULT: readonly [RegExp, string][] = [
  [/\b(?:diagnos(?:e|is|ing)|root[- ]caus(?:e|ing)|investigat(?:e|ion|ing)|bisect(?:ing)?|(?:find|work) out why|hunt(?:ing)?)\b/i, 'open-ended diagnosis'],
  [/\b(?:judg(?:e|ing)|compar(?:e|ing)|assess(?:ing)?|rat(?:e|ing))\b[^.\n]{0,40}\b(?:picture|image|visual|stills?|looks?)\b|\b(?:picture|image|visual)[- ]quality\b/i, 'picture-quality judgement'],
  [/\b(?:implement|refactor|rewrite|optimi[sz]e|(?:fix|patch|change|edit|write|modify) (?:the |any |its )?(?:code|bugs?|shaders?|systems?|regressions?|engine|source))\b/i, 'code changes'],
];
const NEGATED = /\b(?:no|not|never|without|don't|do not|nothing to|neither|nor)\b[^.;\n]{0,40}$/i;

/** Why a timed leg's brief needs the default model, or undefined: a build and a fixed timing script, which is small. */
export function timedLegNeedsDefault(text: string): string | undefined {
  for (const [re, what] of NEEDS_DEFAULT) {
    for (const m of text.matchAll(new RegExp(re.source, 'gi'))) if (!NEGATED.test(text.slice(Math.max(0, m.index - 60), m.index))) return what;
  }
  return undefined;
}

/** The mark a timed leg is filed with: set, or cleared with what in its brief needs the default model. */
export function timedLegMark(text: string, by: string, at: string): SmallMark {
  const needs = timedLegNeedsDefault(text);
  return smallMarkOf(!needs, needs ? `its brief asks for ${needs}` : 'fixed-script timed leg', by, at);
}

/** Open timed legs from before the mark that have no worker and no mark yet (the one-time backfill at start). */
export function legsToMark(items: Iterable<WorkItem>): WorkItem[] {
  return [...items].filter((w) => w.timedLeg && !w.smallMark && !w.sessionIds.length && ['new', 'queued', 'blocked', 'question', 'stalled'].includes(w.status));
}

/** A leg's own words: its title and brief before the lines FF Factory adds (newTimedLeg). */
export const legWords = (w: Pick<WorkItem, 'title' | 'brief'>): string => `${w.title}\n${w.brief.split(/\n*FF Factory filed this for worker /)[0]}`;

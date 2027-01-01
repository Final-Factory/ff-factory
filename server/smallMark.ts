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

/** The request log's words for a mark, at filing and when it is set: the verdict and its reason. */
export const markLine = (m: SmallMark): string => `${m.small ? 'small: starts on the Small tasks list' : 'not small: starts on the default list'} (w11877): ${m.why}`;

/** A default-list start line says why its request was held off the Small tasks list: "(default list: opus; not small: <why>; ...". */
export const withHeldWhy = (note: string, w: Pick<WorkItem, 'smallMark'> | undefined): string => {
  const m = w?.smallMark;
  return m && !m.small ? note.replace(/\(default list: [^;]+; /, (s) => `${s}not small: ${m.why}; `) : note;
};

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

/** An ask's verb stands on its own word: not "optimize-belts" (a branch), "fix/stall" or "investigate.py" (a script). */
const END = String.raw`\b(?![-_/]\w|\.\w)`;
const CAUSE = String.raw`(?:root[- ]causes?|causes?\b(?! of w\d)|why\b|what (?:causes|caused|makes|made|slows|slowed))`;
/** What a timed leg's brief may ask for beside its timing that needs the default model, as the ask itself is worded. */
const ASKS: readonly [string, string][] = [
  [`(?:diagnose|investigate|bisect|root[- ]cause|hunt (?:down|for)|look into|dig into)${END}`, 'open-ended diagnosis'],
  [String.raw`(?:find|determine|identify|establish|explain|(?:work|figure|find) out|(?:track|pin|hunt) down)\b[^.;:\n]{0,30}?\b${CAUSE}`, 'open-ended diagnosis'],
  [String.raw`(?:report|give|write|provide|produce|deliver|do|perform|run|add|include)\b(?:[^.;\n]{0,60}?\b(?:and|with|plus))?\s+(?:an?|the|your|its)\s+(?:[\w-]+\s+){0,2}?(?:diagnosis|investigation|root[- ]cause(?: analysis)?)\b(?!\s+(?:\w+\s+){0,2}(?:w\d|PR\b|#\d))`, 'open-ended diagnosis'],
  [String.raw`(?:judge|compare|assess|rate|review|evaluate|score)\b(?:(?!\b(?:at|with|after|before|from|per|using)\b)[^.;\n]){0,40}\b(?:pictures?|images?|visuals?|stills?|screenshots?|looks?)\b(?![- ](?:quality[- ])?(?:pass|preset|setting|level|mode|script|test)s?\b)`, 'picture-quality judgement'],
  [String.raw`(?:say|tell|report|decide|pick|choose|judge)\b[^.;\n]{0,20}\b(?:which|whether|if|how)\b[^.;\n]{0,30}\blooks?\b`, 'picture-quality judgement'],
  [`(?:implement|refactor|rewrite|optimi[sz]e)${END}`, 'code changes'],
  [String.raw`(?:fix|patch|change|edit|write|modify) (?:the |any |its |that |this )?(?:[\w-]+ )?(?:code|bugs?|shaders?|systems?|regressions?|engine|source)${END}`, 'code changes'],
];
/** What puts a verb in the asking position: the sentence's start, "then", "if it is slower, ...", "you must ...", a label. */
const LEAD = String.raw`(?:^\W*(?:\d+[.)]\s*)?(?:step \d+\W+)?(?:(?:please|also|next|finally|afterwards?|first|second|third|last|and|now)\b,?\s+)*|\bthen,?\s+(?:also\s+)?|\bplease\s+|^\W*(?:if|when|once|where|after|before|should|for)\b[^,]*,\s*|\b(?:you|(?:the|this|its) (?:worker|leg))\s+(?:must|should|needs? to|ha(?:ve|s) to|(?:is|are) to|will)\s+(?:also\s+)?|\b(?:goal|task|job|aim|ask)\b[^.:]{0,20}\bis to\s+|(?<!(?:\bw\d+|\bPR|#\d+)\)?):\s+)`;
/** A sentence that gives orders: its later verbs ("Build both, run the script and diagnose any stall") are orders too. */
const ORDER = /^\W*(?:\d+[.)]\s*)?(?:(?:please|then|also|next|finally|first)\b,?\s+)*(?:build|run|time|measure|report|compare|record|check|take|capture|load|play|profile|bench(?:mark)?|use|start|launch|read|post|publish|collect|repeat|clone|test|look|open|view)\b/i;
const NEGATED = /\b(?:no need to|nothing to|neither|nor|never|don't|do not|does not|not to|must not|should not|without)\b[^.;]{0,80}$/i;
/** A line that tells the story so far. */
const BACKGROUND = /^\W*(?:for )?(?:background|context|history|earlier|previous(?:ly)?|prior|parent|title|so far|follows|follow-up (?:of|to)|related|why)\b[^:.]{0,40}:/i;
/** A "no" the verb itself carries: "change no code", "fix none of the bugs" (w100572's "Measure only: change no code, open no PR"). */
const NO_AFTER = /^\W*[\w-]+(?: (?:out|down|for|into))? (?:no|none|nothing|neither|zero)\b(?!-)/i;
const NEEDED = /\b(?:(?:needs?|wants?|requires?|asks? for)\s+(?!(?:no|neither|zero)\s)(?:an?\s+|the\s+)?(?:[\w-]+\s+)?(?:diagnosis|investigation|picture[- ]quality judge?ment)|(?:diagnosis|investigation|picture[- ]quality judge?ment)\s+(?:is\s+)?(?:needed|wanted|required))\b/i;
const QUESTION = /^\W*(?:so\s+)?(?:why|what (?:causes|caused|makes|made))\b.*\?/i;
const PURPOSE = String.raw`(?<!\b(?:written|made|used|built|added|meant|filed|was|were|tried|order) )\bto\s+`;

/** The text in sentences, wrapped lines joined ("do not" / "investigate" on the next line is one sentence). */
function sentences(text: string): string[] {
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const prev = lines.at(-1);
    if (prev !== undefined && (prev.length >= 50 || /\b(?:not|never|to|the|an?|and|or|of|for)\s*$/i.test(prev)) && /^\s*[^\s\-*•\d]/.test(line) && !/[.:;!?]\s*$/.test(prev)) lines[lines.length - 1] = `${prev} ${line.trim()}`;
    else lines.push(line);
  }
  return lines.flatMap((l) => l.replace(/\b(vs|e\.g|i\.e|approx)\./gi, '$1').split(/(?<=[.!?](?<!^\W*\d+\.))\s+|;\s*/)).filter((s) => s.trim());
}

/** What the text asks for that needs the default model (`what`), and the words that ask it. */
type Ask = { what: string; words: string };
function askIn(text: string, purpose = false): Ask | undefined {
  const found = (what: string, words: string): Ask => ({ what, words: words.replace(/\s+/g, ' ').trim().slice(0, 60) });
  for (const s of sentences(text)) {
    if (BACKGROUND.test(s)) continue;
    const needed = NEEDED.exec(s);
    if (needed && !/\b(?:no|not|never|without|if)\b[^.;]{0,40}$/i.test(s.slice(0, needed.index)) && !/\bw\d+\W*(?:\w+\W+){0,2}$/i.test(s.slice(0, needed.index))) return found(/picture/i.test(needed[0]) ? 'picture-quality judgement' : 'open-ended diagnosis', needed[0]);
    if (QUESTION.test(s)) return found('open-ended diagnosis', s);
    const lead = `(?:${LEAD}${ORDER.test(s) ? String.raw`|(?:,|\band\b)\s+(?:and\s+|also\s+)*` : ''}${purpose ? `|${PURPOSE}` : ''})`;
    for (const [ask, what] of ASKS) {
      for (const m of s.matchAll(new RegExp(`${lead}(?=(?<ask>${ask}))`, 'gi'))) {
        if (!NEGATED.test(s.slice(0, m.index)) && !NO_AFTER.test(s.slice(m.index + m[0].length))) return found(what, m.groups!.ask!);
      }
    }
  }
  return undefined;
}

const COMMIT = /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b|\bPR\s*#?\d+|#\d+\b/i;
const SCRIPT = /\bscripts?\b|\b[\w-]+\.(?:py|sh|ts|mjs|js|ps1)\b|\bnpm run\b|\bcargo (?:run|bench|test)\b/i;
/** Words that quote someone or something: a pull request's title, a log line. */
const quoted = (s: string) => s.replace(/"[^"\n]*"|`[^`\n]*`|“[^”\n]*”/g, '""').replace(/\([^()\n]*\b(?:w\d+|PR|#\d+)[^()\n]*\)/g, '()');

/**
 * Why a timed leg needs the default model, or undefined: a build and a fixed timing script, which is small. It goes by what
 * the brief asks for, never by a word it mentions: w100550 was held not small for "iteration 2 after w100537 diagnosis", an
 * earlier leg's. An ask only its title, a quote or a purpose ("to find why") words is in doubt: a leg with set commits and a
 * script is small all the same.
 */
export function timedLegNeedsDefault(brief: string, title = ''): string | undefined {
  return legAsk(brief, title)?.what;
}
function legAsk(brief: string, title: string): Ask | undefined {
  const asked = askIn(quoted(brief));
  if (asked || (COMMIT.test(brief) && SCRIPT.test(brief))) return asked;
  return askIn(`${title}\n${brief}`, true);
}

/** What the automatic rule writes as the reason of a cleared mark. */
const NEEDS_WHY = 'its brief asks for ';
/** The mark a timed leg is filed with: set, or cleared with what its brief asks for that needs the default model. */
export function timedLegMark(leg: { title: string; brief: string }, by: string, at: string): SmallMark {
  const needs = legAsk(leg.brief, leg.title);
  return smallMarkOf(!needs, needs ? `${NEEDS_WHY}${needs.what} ("${needs.words}")` : 'fixed-script timed leg', by, at);
}

const NOT_STARTED: readonly WorkItem['status'][] = ['new', 'queued', 'blocked', 'question', 'stalled'];
/** Open timed legs from before the mark that have no worker and no mark yet (the one-time backfill at start). */
export function legsToMark(items: Iterable<WorkItem>): WorkItem[] {
  return [...items].filter((w) => w.timedLeg && !w.smallMark && !w.sessionIds.length && NOT_STARTED.includes(w.status));
}

/** Waiting timed legs the automatic rule itself marked not small, to judge again. One a person or a dispatcher marked never is. */
export function legsToJudgeAgain(items: Iterable<WorkItem>, running: (w: WorkItem) => boolean): WorkItem[] {
  return [...items].filter((w) => w.timedLeg && w.smallMark?.small === false && /^FF Factory(?: \(timed_place\))?$/.test(w.smallMark.by) && w.smallMark.why.startsWith(NEEDS_WHY) && NOT_STARTED.includes(w.status) && !running(w));
}

/** A leg's own words: its title and brief before the lines FF Factory adds (newTimedLeg). */
export const legWords = (w: Pick<WorkItem, 'title' | 'brief'>): { title: string; brief: string } => ({ title: w.title.replace(/^Timed leg for w\d+:\s*/, ''), brief: w.brief.split(/\n*FF Factory filed this for worker /)[0]! });

/** The journal line of the marking at start, or undefined when it marked none. */
export function markedLegsLine(m: { small: string[]; notSmall: string[]; judgedAgain: string[] }): string | undefined {
  const part = (ids: string[], what: string) => `${ids.length} ${what}${ids.length ? ` (${ids.join(', ')})` : ''}`;
  if (!m.small.length && !m.notSmall.length && !m.judgedAgain.length) return undefined;
  return `small mark (w11877): queued timed legs marked: ${part(m.small, 'small')}, ${part(m.notSmall, 'not small')}; judged again from not small to small: ${part(m.judgedAgain, 'leg(s)')}`;
}

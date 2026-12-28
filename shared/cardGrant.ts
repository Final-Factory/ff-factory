// A person's answer to their orchestrator's own card (ask_person), as their own words for what that card asked (w11794;
// docs/orchestrators.md, "An answer to a card is the person's own answer"). Pure text rules: the server
// (Orchestrators.cardAnswers) finds the card and the answer in the transcript and asks here whether they cover a call.
//
// The answer may be short ("Yes, deploy now"): what it allows is read from the card, never from the call. The card must
// propose the action in one of a few known shapes, and any word that is not known refuses: a list of what is dangerous to
// let through would never be whole. A refusal costs a second question; the person's own turn, a quote of four words and a
// reaction still pass as before.
import type { Ask } from './ask.ts';
import { mentions, sentencesOf, startsPortalOf, type GateNeed, type GateVerb } from './reactionGrant.ts';

type CardText = Pick<Ask, 'question' | 'about'> & { options?: readonly { label: string; description?: string }[] };

/** Words that turn an answer or a question into a no, a wait or a condition. */
const HOLDS =
  /\b(?:not|no|nope|nah|never|nothing|none|cannot|without|unless|until|till?|before|after|afterwards|once|when|whenever|whether|if|instead|rather|later|soon|eventually|tomorrow|tonight|overnight|evening|morning|afternoon|night|noon|midnight|weekend|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|minutes?|mins?|hours?|days?|weeks?|months?|next|first|wait\w*|hold|skip|delay|postpone|pause|stop|leave|keep|but|except|only|while|during|upon|following|pending|provided|providing|assuming|subject|depend\w*|conditional\w*|contingent|don['’]?t|won['’]?t|can['’]?t|shouldn['’]?t|isn['’]?t)\b|n['’]t\b|\bat\s+\d/i;
/** Beside the question: words that always tie the action to something, and words that do in a sentence on how it runs. */
const TIED = /\b(?:unless|until|till|as\s+soon\s+as|provided|providing|assuming|pending|subject\s+to|contingent|conditional\w*|depend(?:s|ing)?\s+on|tomorrow|tonight|this\s+(?:evening|afternoon|weekend)|on\s+hold|not\s+before|but\s+only|only\s+(?:if|when|once|after)|(?:ask|wait|check)\b[^.!?]*\bfirst)\b/i;
const MAYBE = /\b(?:if|when|whenever|after|before|later|only|waits?\s+for|in\s+(?:\S+\s+){1,3}(?:minutes?|hours?|days?|weeks?)|once(?!\s*(?:$|[,.;)]|(?:and|or|for|per|more|a)\b)))\b/i;
const RUNS = /\b(?:goes?|going|starts?|begins?|happens?|runs?|will|waits?|should|must|deploys?|ships?|lands?|approv\w*|this\s+is)\b/i;
/** "after the deploy", "when it is back": what the action itself does, no condition on it. */
const EFFECT = /\b(?:after|during|while|when)\s+(?:the\s+(?:deploy|restart|portal)\b|it\s+(?:is\s+back|restarts)\b)/gi;
/** A later message with one of these takes an answer back. */
const TAKES_BACK = /\b(?:no|nope|nah|nein|wait|hang\s+on|hold|stop|cancel|abort|undo|revert|never\s?mind|don['’]?t|do\s+not|instead|actually|changed?|rethink|first|later|tomorrow|tonight|postpone|delay|pause|skip|forget|scratch|leave\s+it|not\s+(?:yet|now|today))\b/i;
const CANCELS = /^(?:cancel\w*|drop\w*|withdrawn?|abandoned|duplicate|obsolete|won't\s+do|not\s+needed)$/i;
const DONE = /^(?:done|handled|finished|complete|completed|resolved)$/i;

const YES = /^(?:(?:yes|yep|yeah|yup|ok|okay|sure|approved|agreed|please|go ahead|do it|go for it|go|sounds good)\b[\s,.!:;–—-]*(?:and\s+)?)+/i;
const LEAD = /(?:^|[,;:]\s+(?:so\s+|and\s+)?|^(?:so|and)\s+)(?:(?:may|shall|should|can|could)\s+i|(?:do\s+you\s+)?want\s+me\s+to|would\s+you\s+like\s+me\s+to|(?:is\s+it\s+)?ok(?:ay)?\s+(?:if\s+i|to))\s+(?:(?:now|just|also|please|go\s+ahead\s+and)\s+)*/gi;

/** The words that name each action, as they stand right after the offer. */
const ACTIONS: Record<string, GateVerb[]> = {
  approve: ['approve', 'approve_delegation'],
  accept: ['approve', 'approve_delegation'],
  decline: ['decline'],
  reject: ['decline'],
  close: ['close_done', 'close_cancelled'],
  mark: ['close_done'],
  cancel: ['close_cancelled'],
  drop: ['close_cancelled'],
  withdraw: ['close_cancelled'],
  deploy: ['deploy'],
  redeploy: ['deploy'],
  put: ['deploy'],
  restart: ['restart'],
  // Not gates: they end the words of the action before them, and nothing after them is read.
  start: [],
  merge: [],
  delete: [],
  remove: [],
  file: [],
  stop: [],
  reopen: [],
  tell: [],
  send: [],
  update: [],
};
const JOINS = new Set(['and', 'then', 'also', ',', '&', '+', ';']);
const GLUE = new Set(['the', 'request', 'requests', 'work', 'intake', 'item', 'items', 'both', 'and', ',', '&', '+', 'delegation', 'delegations', 'now', 'please']);
const PRONOUNS = new Set(['it', 'this', 'that', 'them', 'these', 'those']);
const words = (s: string) => new Set(s.split(' '));
/** All a portal deploy may say about itself: any other word may name another thing ("the map", "Steam", "the script"). */
const DEPLOY_WORDS = words(
  "the a an our your this that these those it them all of to in with and for , & + now today today's finished merged ready waiting latest newest current new portal portal's ff factory factory's fixes fix changes change updates version build main code work commits commit pr prs pull request requests live right away one single go deploy restart please again",
);
const RESTART_WORDS = words("the our ff factory portal now today please again right away one go and ,");
/** What a bare yes may add to the action it repeats, and what it may add on a portal deploy. */
const FILLER = new Set([...PRONOUNS, ...words('yes the both , & + and now please do go ahead all right away today thanks thank you')]);
const LIVE_FILLER = words('put live portal fixes changes in one deploy');

const tokensOf = (s: string) => s.toLowerCase().replace(/’/g, "'").match(/[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+#\d+|#?[\p{L}\p{N}](?:[\p{L}\p{N}'_-]*[\p{L}\p{N}])?|[,;&+]/gu) ?? [];
const isRef = (t: string) => /^w\d+$/.test(t) || /#\d+$/.test(t);
/** The sentence without what stands in brackets or quotes (a title), which names no action; a colon or a dash reads as a comma. */
const bare = (s: string) => s.replace(/\([^()]*\)|["“][^"“”]*["”]/g, ' ').replace(/\s*:\s+|\s+[–—-]\s+|\s*—\s*/g, ' , ');
/** Without a title right after the request it names: words in it hold nothing back. */
const untitled = (s: string) => s.replace(/\b(w\d+)(?:\s*[,:]?\s*["“][^"“”]*["”]|\s*\(["“][^"“”]*["”]\))/gi, '$1');
/** Letters of another alphabet that look alike, invisible characters and other question marks hide words from these rules. */
const odd = (s: string) => /\p{Cf}|？/u.test(s.replace(/\u200D|\uFE0F/g, '')) || /[^\P{L}\p{Script=Latin}]/u.test(s) || /\p{L}\u200D|\u200D\p{L}/u.test(s);

/** Every request `text` names, with those the call names. */
function named(text: string, refs: readonly string[]): Set<string> {
  return new Set([...tokensOf(text).filter((t) => /^w\d+$/.test(t)), ...refs.filter((r) => mentions(text, r)).map((r) => r.toLowerCase())]);
}
/** Whether `s` names every one of `refs` and no other request. */
function onlyRefs(s: string, refs: readonly string[]): boolean {
  const all = named(s, refs);
  return refs.every((r) => all.has(r)) && all.size === refs.length;
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * `s` without the one condition the call itself waits for ("once w7 is merged"), or undefined when it does not say exactly
 * that: two facts, a failure or a person's word is more than the call waits for.
 */
function withoutFact(s: string, also: readonly string[]): string | undefined {
  if (also.length !== 1) return undefined;
  const pr = /#\d+$/.exec(also[0]!)?.[0];
  const ref = [also[0]!, ...(pr ? [pr] : [])].map(escaped).join('|');
  const re = new RegExp(`,?\\s+(?:once|when|after|if)\\s+(?:the\\s+)?(?:pull\\s+request\\s+|pr\\s+)?(?:${ref})(?:\\s+(?:is|has|gets?))?(?:\\s+been)?(?:\\s+(?:merged|merges|done|closed|closes|finished|finishes|live|lands|landed|deployed|complete|completes))?(?=\\s*[?.!]*$)`, 'i');
  return re.test(s) ? s.replace(re, '') : undefined;
}

/** One action's words after its verb: the requests it names, whether it says "it", and whether its end is one this knows. */
function objects(verb: string, after: readonly string[], refs: readonly string[]) {
  const has = new Set<string>();
  let it = false;
  let i = 0;
  for (; i < after.length; i++) {
    const t = after[i]!;
    if (isRef(t) || refs.includes(t)) has.add(t);
    else if (PRONOUNS.has(t)) it = true;
    else if (!GLUE.has(t)) break;
  }
  const tail = after.slice(i).filter((t, n, all) => !(n === all.length - 1 && JOINS.has(t)));
  // ", the belt fix from FFBox": what the request is.
  const told = after[i - 1] === ',' && has.size > 0 && /^(?:a|an|its)$/.test(tail[0] ?? '') && !tail.includes(',');
  const theTold = i >= 2 && after[i - 1] === 'the' && after[i - 2] === ',' && has.size > 0 && !tail.includes(',');
  const as = tail[0] === 'as' ? tail.slice(1).filter((t) => t !== 'a' && t !== 'now').join(' ') : undefined;
  const cancels = as !== undefined && CANCELS.test(as);
  const done = as !== undefined && DONE.test(as);
  const closes = verb === 'close' || verb === 'mark';
  const ok = told || theTold || !tail.length || (closes && (cancels || done));
  return { has, it, ok, last: told || theTold, cancels, done };
}

/** Whether a portal deploy's or restart's words are all about the portal. */
const portalWords = (verb: string, after: readonly string[]) =>
  verb === 'restart'
    ? after.includes('portal') && after.every((t) => RESTART_WORDS.has(t))
    : (verb !== 'put' || after.includes('live')) && after.some((t) => t === 'portal' || t === "portal's") && after.every((t) => DEPLOY_WORDS.has(t) || isRef(t) || /^\d+$/.test(t));

/**
 * Whether `s` proposes `need` right after an offer ("May I …") or as its first word. Each action before it must be one this
 * reads whole, so nothing it stands inside of ("update the guide on how to deploy and restart …") counts. `it`: the
 * requests an "it" means.
 */
function offers(s: string, need: GateNeed, it: ReadonlySet<string>): boolean {
  const refs = (need.refs ?? []).map((r) => r.toLowerCase());
  if (need.verb === 'cell_start') return startsPortalOf(s, need.refs ?? []);
  const leads = [...s.matchAll(LEAD)];
  if (leads.length > 1) return false;
  const rest = leads.length ? s.slice(leads[0]!.index + leads[0]![0].length) : s;
  if (need.verb === 'main_clone') {
    const machine = need.also?.length === 1 ? escaped(need.also[0]!) : '';
    if (!machine || refs.length !== 1 || leads.length !== 1) return false;
    const who = `(?:let|allow|give|grant)\\s+(?:(?:the\\s+)?workers?\\s+(?:on|of)\\s+)?${escaped(refs[0]!)}(?:['’]s\\s+workers?)?`;
    const use = '(?:to\\s+)?(?:(?:use|edit|change|enter|work\\s+in(?:side)?|access(?:\\s+to)?)\\s+)?';
    const clone = `(?:${machine}['’]s\\s+main[\\s_-]clone|(?:the\\s+)?main[\\s_-]clone(?:\\s+access)?\\s+(?:on|of|at)\\s+${machine})(?:\\s+access)?`;
    return new RegExp(`^${who}\\s+${use}${clone}(?:\\s+now)?[\\s?.!]*$`, 'i').test(rest);
  }
  if (need.verb === 'job') return leads.length === 1 && refs.length > 0 && /^(?:have|ask|let|get|send|tell|give)\s+(?:the\s+)?(?:ops|orchestration)\s+worker\b/i.test(rest) && onlyRefs(rest, refs);
  const all = tokensOf(bare(rest));
  // The clauses: an action word counts where an action can start, so "in one deploy" starts none.
  const starts = all.flatMap((t, i) => (Object.hasOwn(ACTIONS, t) && (i === 0 || JOINS.has(all[i - 1]!)) ? [i] : []));
  if (starts[0] !== 0) return false;
  for (const [n, at] of starts.entries()) {
    const verb = all[at]!;
    const verbs = ACTIONS[verb]!;
    if (!verbs.length) return false;
    let after = all.slice(at + 1, starts[n + 1] ?? all.length);
    // "deploy and restart the portal": the first has the second's object.
    if (after.every((t) => JOINS.has(t)) && starts[n + 1] !== undefined) after = all.slice(starts[n + 1]! + 1, starts[n + 2] ?? all.length);
    while (after.length && JOINS.has(after.at(-1)!)) after = after.slice(0, -1);
    const portal = verbs.includes('deploy') || verbs.includes('restart');
    if (portal) {
      if (!portalWords(verb, after)) return false;
      // "Deploy the portal finished?" asks how it went.
      if (!leads.length && (!/^(?:the|now|portal|today's|these|all|it|our)$/.test(after[0]!) || /^(?:finished|merged|ready|done|live|today)$/.test(after.at(-1)!) && verb !== 'put')) return false;
      if (verbs.includes(need.verb)) return !refs.length;
      continue;
    }
    const o = objects(verb, after, refs);
    if (!o.ok || (!o.has.size && !(o.it && it.size))) return false;
    const has = o.has.size ? o.has : it;
    if (verbs.includes(need.verb) && refs.length && refs.every((r) => has.has(r))) {
      const cancels = verbs.length === 1 ? need.verb === 'close_cancelled' : o.cancels;
      if (need.verb === 'close_cancelled' ? cancels : need.verb === 'close_done' ? !cancels && (verb !== 'mark' || o.done) : true) return true;
    }
    if (o.last) return false;
  }
  return false;
}

/** Whether words beside the question tie the action to something the call would not wait for. */
const tied = (text: string) => sentencesOf(text.replace(EFFECT, ' ')).some((s) => TIED.test(s) || (MAYBE.test(s) && RUNS.test(s)));

/** Whether the card's question is one offer of `need`: its last sentence, the only one that asks, with no choice left in it. */
function asks(ask: CardText, need: GateNeed, fact: boolean): boolean {
  const sentences = sentencesOf(ask.question);
  let last = sentences.at(-1);
  if (!last?.endsWith('?') || sentences.filter((s) => s.includes('?')).length !== 1) return false;
  if (sentences.slice(0, -1).some((s) => TIED.test(s) || MAYBE.test(s) || /\bnot\b|n['’]t\b/i.test(s)) || tied(ask.about ?? '')) return false;
  if (fact) {
    const without = withoutFact(last, need.also!);
    if (without === undefined) return false;
    last = `${without}?`;
  }
  last = untitled(last);
  if (/\bor\b/i.test(last) || HOLDS.test(last)) return false;
  // An "it" is the one request the person can read on the card, outside a title; of several it is not clear which.
  const one = named(bare(`${ask.question}\n${ask.about ?? ''}`), need.refs ?? []);
  return offers(last, need, one.size === 1 ? one : new Set());
}

/**
 * Whether the answer `said` (the option clicked, `chosen`, or typed words) to `ask` allows `need`. A yes, or one that only
 * repeats the action, allows what the card's one question offers; an option that says more is judged by its own words alone,
 * so "Yes, close w6 only" never closes the w5 its question also named.
 */
export function cardCovers(ask: CardText, said: string, chosen: boolean, need: GateNeed): boolean {
  let answer = said.replace(/\s+/g, ' ').replace(/\s*\(recommended\)\s*$/i, '').trim();
  const option = chosen ? ask.options?.find((o) => o.label === said) : undefined;
  // A label FF Factory cut ends in "…": its last words, a condition perhaps, are not in it.
  if (!answer || /[?()[\]{}"“”„«»]|…|\.\.\.\s*$/.test(answer) || [ask.question, ask.about ?? '', answer, option?.description ?? ''].some(odd)) return false;
  // Any emoji but a yes says something this does not read ("ok 👎").
  if (/\p{Extended_Pictographic}/u.test(answer.replace(/👍|✅/gu, ''))) return false;
  answer = answer.replace(/👍|✅/gu, ' ').trim() || 'yes';
  if (tied(option?.description ?? '')) return false;
  // The fact a decision waits for stands in the answer or in the question.
  let fact = need.verb !== 'main_clone' && !!need.also?.length;
  if (fact) {
    const without = withoutFact(answer, need.also!);
    if (without !== undefined) [answer, fact] = [without, false];
  }
  if (HOLDS.test(answer)) return false;
  // A typed yes to a card with several yeses, or with a yes that is tied to something, does not say which.
  if (!chosen && ask.options?.some((o) => YES.test(o.label) && !cardCovers(ask, o.label, true, need))) return false;
  const yes = YES.test(answer);
  const rest = answer.replace(YES, '').replace(/[\s.!]+$/, '');
  const said1 = tokensOf(rest);
  const refs = (need.refs ?? []).map((r) => r.toLowerCase());
  const acts = (t: string) => Object.hasOwn(ACTIONS, t) && ACTIONS[t]!.includes(need.verb);
  const plain = said1.every((t) => FILLER.has(t) || acts(t) || refs.includes(t) || (need.verb === 'deploy' && LIVE_FILLER.has(t)) || (need.verb === 'restart' && t === 'portal'));
  const names = said1.some((t) => refs.includes(t));
  if (plain && (yes || said1.some(acts)) && (!names || onlyRefs(rest, refs)) && asks(ask, need, fact)) return true;
  if (!chosen || !rest || fact || tied(ask.about ?? '')) return false;
  const own = need.verb === 'cell_start' || need.verb === 'job' || need.verb === 'main_clone' ? `May I ${rest}` : rest;
  if (offers(own, need, new Set())) return true;
  // "Decline it" where the question asks to approve that one request.
  return need.verb === 'decline' && /^(?:decline|reject)(?:\s+(?:it|this|that|the request))?$/i.test(rest) && asks(ask, { verb: 'approve', refs: need.refs }, false);
}

/** Whether words are about what `need` is, so that they may take an answer for it back. */
export function touches(about: string, need: GateNeed): boolean {
  if (/\b(?:everything|anything|all of (?:it|that|them))\b/i.test(about)) return true;
  if (need.refs?.length) return need.refs.some((r) => mentions(about, r));
  return /\b(?:re)?deploy|\brestart|\bportal\b|\blive\b/i.test(about);
}

/** Whether an answer says no more than yes, or thanks. */
const agrees = (typed: string) => {
  const rest = typed.replace(/👍|✅/gu, ' ').trim().replace(YES, '');
  return !/\p{Extended_Pictographic}/u.test(rest) && !HOLDS.test(rest) && tokensOf(rest).every((t) => FILLER.has(t) || LIVE_FILLER.has(t));
};

/**
 * Whether a later message of the person's own typing takes back what they answered for `need` before it. When in doubt it
 * does: only a yes, a plain question, or words clearly about something else leave the answer standing.
 */
export function revokes(typed: string, need: GateNeed): boolean {
  const s = typed.replace(/\s+/g, ' ').trim();
  if (agrees(s)) return false;
  if (touches(s, need) || TAKES_BACK.test(s)) return true;
  const holds = HOLDS.test(s);
  if (/\?\s*$/.test(s)) return holds && /\b(?:it|this|that|them)\b/i.test(s);
  if (tokensOf(s).some(isRef)) return holds;
  return tokensOf(s).filter((t) => /[\p{L}\p{N}]/u.test(t)).length < 6 || (holds && /\b(?:it|this|that|them)\b/i.test(s));
}

/** Whether the answer to another card, a later one, takes back what `need` was allowed by: it is about it and is no plain go. */
export function cardRevokes(asked: string, answer: string, need: GateNeed): boolean {
  return touches(`${asked}\n${answer}`, need) && [asked, answer].some((s) => HOLDS.test(s) || TAKES_BACK.test(s));
}

/** The option a typed "1" or "option 1" names (from 0), or undefined. */
export const numbered = (typed: string) => {
  const n = /^(?:option\s+)?(\d)\s*[.)]?$/i.exec(typed.trim())?.[1];
  return n === undefined ? undefined : Number(n) - 1;
};

const short = (s: string, max: number) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max).trimEnd()}...` : one;
};
/** `"Yes, deploy now" to card #29823: "May I put …?"`: what a decision's record says it rests on. */
export const cardWords = (seq: number, said: string, question: string) => `"${short(said, 160)}" to card #${seq}: "${short(question, 240)}"`;

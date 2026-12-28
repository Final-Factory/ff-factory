// A person's answer to their orchestrator's own card (ask_person), as their own words for what that card asked (w11794;
// docs/orchestrators.md, "An answer to a card is the person's own answer"). Pure text rules: the server
// (Orchestrators.cardGrants) finds the card and the answer in the transcript and asks here whether they cover a call.
//
// The answer may be short ("Yes, deploy now"): what it allows is read from the card, never from the call. It says no when in
// doubt; the person's own turn, a quote of four words or a reaction still pass as before.
import type { Ask } from './ask.ts';
import { mentions, sentencesOf, startsPortalOf, type GateNeed, type GateVerb } from './reactionGrant.ts';

/** Words that turn an answer or a question into a no, a wait or a condition. */
const HOLDS = /\b(?:not|no|never|nothing|none|cannot|without|unless|until|till|before|after|afterwards|once|when|whenever|if|instead|rather|later|tomorrow|tonight|wait|hold|skip|delay|postpone|stop|leave|keep|but|except|only|don['’]?t|won['’]?t|can['’]?t|shouldn['’]?t|isn['’]?t)\b|n['’]t\b/i;
/** The part of HOLDS a decision that waits for a fact may use: the fact itself must be named (GateNeed.also). */
const CONDITION = /\b(?:once|when|after|if)\b/gi;
/** A later message of the person's with one of these takes back every answer before it. */
const TAKES_BACK = /\b(?:wait|hold|stop|cancel|abort|undo|revert|never ?mind|not|don['’]?t|do not|no)\b/i;
const CANCELS = /\b(?:cancel\w*|drop\w*|withdraw\w*|abandon\w*|duplicate|obsolete|won['’]?t do|not needed)\b/i;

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
  start: ['cell_start'],
  // Not gates: they end the words of the action before them.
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
/** All a portal deploy or restart may say about itself: any other word may name another thing ("the map", "Steam", "the script"). */
const PORTAL_WORDS = new Set(
  "the a an our your this that these those it them all of to in with and for , & + now today today's finished merged ready waiting latest newest current new portal portal's portals ff factory factory's fixes fix changes change updates version build main code work commits commit pr prs pull request requests live right away one single go deploy restart please again soon".split(' '),
);
/** What a bare yes may add to the action it repeats. */
const FILLER = new Set([...PRONOUNS, ...GLUE, 'yes', 'do', 'go', 'ahead', 'all', 'right', 'away']);

const tokensOf = (s: string) => s.toLowerCase().replace(/’/g, "'").match(/[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+#\d+|#?[\p{L}\p{N}](?:[\p{L}\p{N}'_-]*[\p{L}\p{N}])?|[,;&+]/gu) ?? [];
const isRef = (t: string) => /^w\d+$/.test(t) || /#\d+$/.test(t);
/** The sentence without what stands in brackets or quotes (a title), which names no action. */
const bare = (s: string) => s.replace(/\([^()]*\)|["“][^"“”]*["”]/g, ' ');

/** Every request the card's words name, with those the call names. */
function named(text: string, refs: readonly string[]): Set<string> {
  return new Set([...tokensOf(text).filter((t) => /^w\d+$/.test(t)), ...refs.filter((r) => mentions(text, r)).map((r) => r.toLowerCase())]);
}

/** Whether `s` proposes `need` right after an offer ("May I …") or as its first word. `all` is what the card says, for an "it". */
function offers(s: string, need: GateNeed, all: string): boolean {
  const refs = (need.refs ?? []).map((r) => r.toLowerCase());
  if (need.verb === 'cell_start') return startsPortalOf(s, need.refs ?? []);
  const leads = [...s.matchAll(LEAD)];
  if (leads.length > 1) return false;
  const rest = leads.length ? s.slice(leads[0]!.index + leads[0]![0].length) : s;
  if (need.verb === 'main_clone') return leads.length === 1 && /^(?:let|allow|give|grant)\b/i.test(rest) && /\bmain[\s_-]clone\b/i.test(rest) && onlyRefs(rest, refs);
  if (need.verb === 'job') return leads.length === 1 && refs.length > 0 && /^(?:have|ask|let|get|send|tell|give)\s+(?:the\s+)?(?:ops|orchestration)\s+worker\b/i.test(rest) && onlyRefs(rest, refs);
  const words = tokensOf(bare(rest));
  // The clauses: an action word counts where an action can start, so "in one deploy" starts none.
  const starts = words.flatMap((t, i) => (Object.hasOwn(ACTIONS, t) && (i === 0 || JOINS.has(words[i - 1]!)) ? [i] : []));
  if (starts[0] !== 0) return false;
  return starts.some((at, n) => {
    const verb = words[at]!;
    if (!ACTIONS[verb]!.includes(need.verb)) return false;
    const after = words.slice(at + 1, starts[n + 1] ?? words.length);
    if (need.verb === 'deploy' || need.verb === 'restart') {
      if (refs.length || (verb === 'put' && !after.includes('live'))) return false;
      return after.some((t) => /^portal/.test(t)) && after.every((t) => PORTAL_WORDS.has(t) || isRef(t) || /^\d+$/.test(t));
    }
    if (!refs.length) return false;
    const has = new Set<string>();
    let it = false;
    let i = 0;
    for (; i < after.length; i++) {
      const t = after[i]!;
      if (isRef(t) || refs.includes(t)) has.add(t);
      else if (PRONOUNS.has(t)) it = true;
      else if (!GLUE.has(t)) break;
    }
    const tail = after.slice(i).join(' ');
    // "it" is the one request the card names; of several it is not clear which.
    if (!has.size && (it || !tail || /^(?:as|because|since)\b/.test(tail))) {
      const one = named(all, refs);
      if (one.size === 1) for (const r of one) has.add(r);
    }
    if (!refs.every((r) => has.has(r))) return false;
    const cancels = ACTIONS[verb]!.length === 1 ? need.verb === 'close_cancelled' : CANCELS.test(tail);
    if (need.verb === 'close_cancelled') return cancels;
    if (need.verb !== 'close_done') return true;
    return !cancels && (verb !== 'mark' || /\b(?:done|handled|finished|complete|completed|resolved)\b/.test(tail));
  });
}

/** Whether `s` names every one of `refs` and no other request. */
function onlyRefs(s: string, refs: readonly string[]): boolean {
  const all = named(s, refs);
  return refs.every((r) => all.has(r)) && all.size === refs.length;
}

/** Whether words hold back: a no, a wait, or a condition the call does not itself wait for. */
const holds = (s: string, need: GateNeed) => HOLDS.test(need.also?.length && need.verb !== 'main_clone' ? s.replace(CONDITION, ' ') : s);

/**
 * Whether the answer `said` (the option clicked, `chosen`, or typed words) to `ask` allows `need`. A yes, or one that only
 * repeats the action, allows what the card's one question offers; an option that says more is judged by its own words alone,
 * so "Yes, close w6 only" never closes the w5 its question also named. `request`: the one the card says it is about, for an "it".
 */
export function cardCovers(ask: Pick<Ask, 'question' | 'about'>, said: string, chosen: boolean, need: GateNeed, request = ''): boolean {
  const answer = said.replace(/\s+/g, ' ').trim();
  if (!answer || answer.includes('?') || holds(answer, need)) return false;
  // Any emoji but a yes says something this does not read ("ok 👎").
  if (/\p{Extended_Pictographic}/u.test(answer.replace(/👍|✅/gu, ''))) return false;
  const all = `${ask.question}\n${answer}\n${ask.about ?? ''}\n${request}`;
  if ((need.also ?? []).some((a) => !mentions(`${ask.question}\n${answer}`, a))) return false;
  const yes = YES.test(answer);
  const rest = answer.replace(YES, '').replace(/[\s.!]+$/, '');
  const portal = need.verb === 'deploy' || need.verb === 'restart';
  const plain = tokensOf(rest).every((t) => FILLER.has(t) || (Object.hasOwn(ACTIONS, t) && ACTIONS[t]!.includes(need.verb)) || (portal && t !== 'deploy' && t !== 'restart' && PORTAL_WORDS.has(t)));
  if (plain && (yes || rest) && asks(ask.question, need, all)) return true;
  return chosen && !!rest && offers(need.verb === 'cell_start' || need.verb === 'job' || need.verb === 'main_clone' ? `May I ${rest}` : rest, need, all);
}

/** Whether the card's question is one offer of `need`: its last sentence, the only one that asks, with no choice left in it. */
function asks(question: string, need: GateNeed, all: string): boolean {
  const sentences = sentencesOf(question);
  const last = sentences.at(-1);
  if (!last?.endsWith('?') || sentences.filter((s) => s.includes('?')).length !== 1) return false;
  if (/\bor\b/i.test(last) || holds(last, need)) return false;
  return offers(last, need, all);
}

/** Whether a later message of the person's own typing takes back what they answered before it. */
export const takesBack = (typed: string) => TAKES_BACK.test(typed);
/** Whether another card's words are about what `need` is, so that its answer may take this one's back. */
export const touches = (about: string, need: GateNeed) => (need.refs?.length ? need.refs.some((r) => mentions(about, r)) : /\b(?:deploy|restart|portal|live)/i.test(about));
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

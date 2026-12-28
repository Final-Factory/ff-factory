// A person's 👍/✅ or 👎/❌ on their orchestrator's proposal, as their own words for that action (w1039; docs/orchestrators.md,
// "A reaction can be the person's own answer"). Pure text rules, no imports: the server (Orchestrators.reactionTurn) asks
// them whether a click covers the call a gate is about to refuse, and the tests run them without a portal.
//
// A click is scoped to what the message it is on proposes: a sentence of that message must name the request (or whatever the
// call is about) and the action together, and the message must be an offer or a question. Nothing else in the turn is covered.

export const YES_EMOJI = ['👍', '✅'] as const;
export const NO_EMOJI = ['👎', '❌'] as const;

/** What a reaction can stand in for. Each is a gate that needs the person's own words. */
export type GateVerb = 'approve' | 'decline' | 'close_done' | 'close_cancelled' | 'main_clone' | 'deploy' | 'restart' | 'cell_start' | 'job' | 'approve_delegation';

/** What the call a gate is about to refuse is: the action, the things it names, and facts the proposal must mention. */
export interface GateNeed {
  verb: GateVerb;
  /** Each must be in the sentence that proposes the action: a request id ("w983"), a delegation id. */
  refs?: string[];
  /** Each must be somewhere in the message: the fact a conditional decision waits for ("w1037", a pull request). */
  also?: string[];
  /** w11794, for a card's answer, which must say the same: the fact the call waits for, whole, and an ops job's text. */
  when?: { kind: 'pr_merged' | 'pr_closed' | 'request_done'; ref: string };
  text?: string;
}

/** One click that is armed: an answer to a proposal the orchestrator made, good for a while and for what it proposed. */
export interface ReactionGrant {
  /** The message it is on (a transcript seq) and the emoji. */
  seq: number;
  emoji: string;
  yes: boolean;
  /** When the person clicked (ms). */
  at: number;
  /** The orchestrator's message, its own words (clipped to PROPOSAL_CHARS). */
  text: string;
  /** What this grant already did (verb + refs), so one click does each thing once. */
  used: string[];
}

/** How long a click stays armed (ms): the orchestrator may be busy, and a proposal goes stale. A guess. */
export const GRANT_MS = 2 * 3_600_000;
/** How old a proposal may be when the person clicks it (ms). A guess; the gates still check the request's state. */
export const PROPOSAL_MAX_AGE_MS = 48 * 3_600_000;
/** How much of the message is read for what it proposes. */
export const PROPOSAL_CHARS = 6000;

const DONE_WORDS = /\bdone\b|\bhandled\b|\bresolv|\bfinished\b|\bcomplete|\bshipped\b|\bfixed\b/i;
const CANCEL_WORDS = /\bcancel|\bdrop|\bwithdraw|\babandon|\bduplicate|\bwon'?t (do|fix)\b|\bnot needed\b|\bobsolete\b/i;
const CLOSE = /\bclos(e|es|ing)\b/i;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a sentence proposes starting the portal of project `refs[0]` now (w11544): "start the legal project's portal",
 * "start the stopped portal of legal". Not a start of something else that names the project ("start a worker on the legal
 * page"), nor a sentence that says no, tells what was done, or waits for something. The offer ("shall I", "want me to")
 * stands right before the verb and the sentence ends after the portal, so nothing else rides along ("... and wipe its
 * data"). It says no when in doubt: the person can still ask in words.
 */
export function startsPortalOf(s: string, refs: readonly string[]): boolean {
  if (/\b(not|never|without|leave|instead|rather|once|after|until|unless|when|if|started|stop)\b|n['’]t\b/i.test(s)) return false;
  if (refs.length !== 1) return false;
  const id = `["'\u201c\u2018\`(]*(?<![\\w-])${esc(refs[0])}(?![\\w-])["'\u201d\u2019\`)]*`;
  const lead = '(?:(?:up|the|its|this|project|stopped|failed|own|cell)\\s+)*';
  const noun = '(?:portal|cell|server)';
  const end = '(?:\\s+(?:again|now|back|up))*(?:\\s+with\\s+an?\\s+(?:memory\\s+)?cap\\s+of\\s+[\\d.]+\\s*[GM]B?)?[\\s?.!)*"\u201d]*$';
  const named = `${id}(?:['\u2019]?s)?\\s+(?:project(?:['\u2019]?s)?\\s+)?(?:stopped\\s+|own\\s+)*${noun}`;
  const of = `${noun}\\s+(?:(?:of|for)\\s+)?(?:the\\s+)?(?:project\\s+|cell\\s+)?${id}(?:\\s+project)?`;
  const offer = '(?:^|[,;:.]\\s+(?:so\\s+)?)[*"\u201c(]*(?:(?:shall|should|can|could|may)\\s+i|(?:do\\s+you\\s+)?want\\s+me\\s+to|would\\s+you\\s+like\\s+me\\s+to|ok(?:ay)?\\s+to|i(?:[\'\u2019]ll|\\s+will|\\s+can))';
  return new RegExp(`${offer}\\s+(?:(?:now|just|also)\\s+)?(?:re-?)?start\\s+${lead}(?:${named}|${of})${end}`, 'i').test(s);
}

/** Whether a sentence proposes the action: a bare "close" means done unless it says cancel, and cancel unless it says done. */
const VERBS: Record<GateVerb, (sentence: string, refs: readonly string[]) => boolean> = {
  approve: (s) => /\bapprov|\baccept|\bgreen-?light|\bgo ahead|\blet (it|them) (run|through|in)\b/i.test(s),
  decline: (s) => /\bdeclin|\breject|\bturn(ing)? (it |them )?down\b|\brefus/i.test(s),
  close_done: (s) => DONE_WORDS.test(s) || (CLOSE.test(s) && !CANCEL_WORDS.test(s)),
  close_cancelled: (s) => CANCEL_WORDS.test(s) || (CLOSE.test(s) && !DONE_WORDS.test(s)),
  main_clone: (s) => /main[\s_-]?clone/i.test(s),
  deploy: (s) => /\bdeploy/i.test(s),
  restart: (s) => /\brestart/i.test(s),
  cell_start: startsPortalOf,
  job: () => true,
  approve_delegation: (s) => /\bapprov|\baccept|\bgo ahead/i.test(s),
};

const OFFER_WORDS = /\b(can|could|shall|should|want|wish|propose|proposal|suggest|recommend|let me|i'?ll|i will|would you|ok to|okay to|go ahead|say (so|if|the word)|ready to|plan to|about to|ok if|okay if|may i|do you)\b/i;

/** Whether the text asks a question or makes an offer or proposal; a status report with a word in it is not one. */
export function proposes(text: string): boolean {
  return text.includes('?') || OFFER_WORDS.test(text);
}

/** The sentences and lines of a text, which is how far a proposal reaches ("close w983" and "w1037" in one sentence). */
export function sentencesOf(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?][*_)"'”’`]*)\s+(?=\S)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Whether `ref` is named in `text`: "w983" and not "w9830"; a pull request "owner/repo#123" by that or by "#123" alone. */
export function mentions(text: string, ref: string): boolean {
  const r = ref.trim();
  if (!r) return false;
  const forms = [r];
  const pr = /#(\d+)$/.exec(r);
  if (pr) forms.push(`#${pr[1]}`);
  return forms.some((f) => new RegExp(`(?<![\\w])${esc(f)}(?![\\w])`, 'i').test(text));
}

/** The same for a close as done, whose reason often says "not", "cancelled" or "instead". */
const PUTS_OFF = /\b(?:hold|wait|postpone|delay|pause|skip|abort|put (?:\w+ )?off)\b/i;
/** Words of a proposal to put an action off or give it up. */
export const HOLDS_BACK = /\b(?:hold|wait|halt|stop|cancel|abort|undo|revert|skip|postpone|delay|pause|forget|ignore|later|tomorrow|tonight|instead|not|rethink|think (?:again|about|it over)|take\b.*\bback|keep\b.*\bback|put\b.*\boff|leave\b.*\b(?:for|until|till|alone)|before i|(?:last|previous) (?:answer|yes|click))\b/i;
// What a message asks may stand in another sentence than the action it names: "Should I cancel it? The deploy has w5 in it."
// The rules below read every question and offer of the message for one to hold the action, put it off or give it up (w11804).
// They refuse when in doubt: the person can still say it in words.

/** Verbs that give a thing up; for a close as cancelled that is the action itself. */
const GIVE_UP = "cancel(?:l?ing)?|abort(?:ing)?|stop(?:ping)?|skip(?:ping)?|drop(?:ping)?(?!\\s+(?:a|you|him|her|them)\\s)|withdraw(?:ing)?|abandon(?:ing)?|forget(?:ting)?|scrap(?:ping)?";
/** Verbs that keep it from happening now. */
const PUT_OFF =
  "(?:with)?hold(?:ing)?|wait(?:ing)?|halt(?:ing)?|postpon(?:e|ing)|delay(?:ing)?|defer(?:ring)?|paus(?:e|ing)|suspend(?:ing)?|freez(?:e|ing)|shelv(?:e|ing)|park(?:ing)?|block(?:ing)?|ignor(?:e|ing)|undo(?:ing)?|revert(?:ing)?|roll(?:ing)?\\s+(?:\\w+\\s+)?back|rethink(?:ing)?|reconsider(?:ing)?|think(?:ing)?\\s+(?:again|about|it over)|put(?:ting)?\\s+(?:[\\w'’-]+\\s+){0,4}(?:off|on\\s+hold)|tak(?:e|ing)\\s+(?:[\\w'’-]+\\s+){1,4}(?:back|out)|leav(?:e|ing)|keep(?:ing)?(?!\\s+(?:an\\s+eye|you|watch|track|going|looking|monitoring))|giv(?:e|ing)\\s+(?:\\w+\\s+)?(?:another|more|some|a)\\s+(?:\\w+\\s+)?(?:time|while|minutes?|hours?|days?|weeks?)";
const TURN_DOWN = 'declin(?:e|ing)|reject(?:ing)?|refus(?:e|ing)|turn(?:ing)?\\s+(?:\\w+\\s+)?down';
const PAST = 'held|on\\s+hold|cancell?ed|stopped|skipped|dropped|withdrawn|abandoned|postponed|delayed|deferred|paused|suspended|shelved|parked|blocked|ignored|reverted|undone|put\\s+(?:off|on\\s+hold)|left|kept|pending|closed\\s+as\\s+cancell?ed';
const ASKS_I = '(?:shall|should|may|can|could|must)\\s+(?:i|we)';
const OFFER = `(?:${ASKS_I}|(?:i|we)(?:['’](?:ll|d)|\\s+(?:will|would|can|could|should|want|plan|intend))|(?:i['’]m|i\\s+am|we\\s+are|we['’]re)\\s+going|let\\s+me|let['’]?s|suggest|recommend|recommendation|propose|proposal|suggestion|advise|(?:want|like|prefer)\\s+(?:me|us)|ok(?:ay)?\\s+(?:to|if\\s+(?:i|we))|better|best|ready\\s+to|about\\s+to|(?:how|what)\\s+about|say\\s+(?:yes|so|if|the\\s+word))`;
const FILLER = "(?:[\\s,:]+(?:to|and|i|we|is|that|please|just|now|also|then|rather|better|instead|perhaps|maybe|simply|still|first|go|ahead|for\\s+now|be|on))*[\\s,:]+";
const re = (s: string) => new RegExp(s, 'i');
/** An offer or question whose own verb, right behind it, is `verbs`; "should it be held?" too. */
const asksTo = (verbs: string) => re(`\\b${OFFER}${FILLER}(?:${verbs})\\b`);
const LEAD_PUT_OFF = asksTo(PUT_OFF);
const LEAD_GIVE_UP = asksTo(GIVE_UP);
const LEAD_TURN_DOWN = asksTo(TURN_DOWN);
const LEAD_PASSIVE = re(`\\b(?:shall|should|may|can|could|must|let|better|best)\\b[^,;.?!]{0,60}\\b(?:be|stay|remain|get)\\s+(?:${PAST})\\b`);
const LEAD_NOT = re(`\\b(?:${ASKS_I}\\s+(?:\\w+\\s+)?not|(?:i|we)\\s+won['’]?t|let['’]?s\\s+not|rather\\s+not|better\\s+not)\\b`);
const ASKED = re(`\\b(?:${GIVE_UP}|${PUT_OFF}|${PAST})\\b`);
const ASKED_OFF = re(`\\b(?:${PUT_OFF}|held|on\\s+hold|postponed|delayed|deferred|paused|suspended|shelved|parked)\\b`);
const ASKED_DOWN = re(`\\b(?:${TURN_DOWN}|declined|rejected|refused)\\b`);
const OFFERED = re(`\\b${OFFER}\\b.*(?<!\\b(?:the|its|your|no)\\s)\\b(?:${GIVE_UP}|${PUT_OFF})\\b`);
/** Another time, or a no, in a question; in an offer only beside what it points at ("I will do it tomorrow"). */
const ANOTHER_TIME = /\b(?:later|tomorrow|tonight|instead|first|another time|next (?:week|month|time)|before (?:i|we|that|it)|rather|not|don['’]?t|won['’]?t)\b/i;
const OFFERS_LATER = re(`\\b${OFFER}\\b.*\\b(?:later|tomorrow|tonight|instead|another time|next (?:week|month)|(?<!\\b(?:can|could)\\s)not)\\b`);
const POINTS_AT = /\b(?:it|this|that|them|these|those)\b/i;
/** A wait for the ops worker to be free and for nothing else puts nothing off. */
const OPS_WAIT =
  /\bwait(?:ing)?\s+(?:for\s+the\s+ops\s+worker(?:\s+to\s+(?:be\s+(?:free|done)|finish))?|(?:until|till)\s+(?:the\s+ops\s+worker\s+(?:is|has)\s+(?:free|done|finished)|it\s+is\s+free))(?=\W*(?:$|(?:and\s+)?then\s+(?:i(?:['’]ll|\s+will)\s+)?(?:deploy|start|restart|send|do|run)\b))/gi;
/** "If it fails, I will revert it": what comes after the action, no way to put it off. */
const AFTERWARDS = /\bif\s+(?:it|this|that|anything|something|the\s+\w+)\s+(?:fails|breaks|crashes|goes\s+wrong)\b.*\b(?:revert|undo|roll\s+(?:\w+\s+)?back)\b/i;
const CANCELS_ACT = re(`\\b(?:${GIVE_UP})\\s+(?:[\\w'’-]+\\s+){0,3}(?:re-?)?(?:deploy|restart)`);
const GIVES_IT_UP = re(`\\b(?:${GIVE_UP}|clos(?:e|ing))\\s+(?:it|this|that|them|both|these|those)\\b|\\b(?:it|this|that|they)\\s+be\\s+(?:cancell?ed|dropped|withdrawn|abandoned|closed)\\b`);

/** Whether a sentence of the message, other than the one that names the action, asks or offers to hold it back. */
function holdsAll(s: string, verb: GateVerb): boolean {
  const question = s.includes('?');
  if (LEAD_NOT.test(s) && (question || POINTS_AT.test(s) || VERBS[verb](s, []))) return true;
  if (!question && AFTERWARDS.test(s)) return false;
  const rest = question ? s : s.replace(OPS_WAIT, ' ');
  if (LEAD_PUT_OFF.test(rest) || LEAD_GIVE_UP.test(rest) || LEAD_PASSIVE.test(rest)) return true;
  if (verb !== 'decline' && (LEAD_TURN_DOWN.test(rest) || (question && ASKED_DOWN.test(rest)))) return true;
  // The reason behind a proposal ("..., since it is not needed") is not what it asks.
  const asked = rest.replace(/(?<=\S)[\s,]+(?:since|because)\b[^,;?]*/gi, ' ');
  if (question) return ASKED.test(asked) || HOLDS_BACK.test(asked) || ANOTHER_TIME.test(asked);
  return OFFERED.test(asked) || (OFFERS_LATER.test(asked) && (POINTS_AT.test(asked) || VERBS[verb](asked, [])));
}

/** Whether the sentence that names the action asks to hold it back itself. */
function holdsOwn(s: string, verb: GateVerb): boolean {
  if (LEAD_NOT.test(s) || LEAD_PUT_OFF.test(s)) return true;
  if (verb === 'close_cancelled') return CANCELS_ACT.test(s);
  if (LEAD_GIVE_UP.test(s) || LEAD_PASSIVE.test(s) || (verb !== 'decline' && LEAD_TURN_DOWN.test(s))) return true;
  return (verb === 'close_done' ? PUTS_OFF : HOLDS_BACK).test(s);
}

/** Whether a sentence that gives something up asks for just the close as cancelled of `refs`, which `named` names. */
function cancelsJust(s: string, refs: readonly string[], named: string): boolean {
  if (LEAD_NOT.test(s) || ASKED_OFF.test(s) || CANCELS_ACT.test(s)) return false;
  if (refs.length && refs.every((r) => mentions(s, r))) return VERBS.close_cancelled(s, refs);
  return GIVES_IT_UP.test(s) && !/\bw\d+\b/i.test(s) && !/\b(?:re-?)?(?:deploy|restart)/i.test(named);
}

/** The message's sentences with a question that is wrapped over two lines in one piece. */
const askedIn = (text: string) => sentencesOf(text.replace(/[*_`~]+(?=\S)|(?<=\S)[*_`~]+/g, '').replace(/(?<![.!?:;\n])[ \t]*\n[ \t]*(?=[a-z])/g, ' '));

/**
 * Whether a click covers `need`. Returns the sentence of the proposal it answered (the person's words for the record), or
 * undefined. A yes (👍 ✅) covers the action the message proposes: the verb and every ref in one sentence of an offer or a
 * question. A no (👎 ❌) is not a yes to anything; its one use is declining an intake request whose approval the message
 * proposed ("shall I approve w5?" and 👎: declined, the only other way to answer it). A message that asks or offers, in any
 * sentence, to hold back, put off or give up covers nothing (w11804), except the close as cancelled that it asks for.
 */
export function grantCovers(g: ReactionGrant, need: GateNeed): string | undefined {
  const key = grantKey(need);
  if (g.used.includes(key)) return undefined;
  if (!proposes(g.text)) return undefined;
  const refs = need.refs ?? [];
  if (need.verb === 'job' && !refs.length) return undefined;
  let verb: (sentence: string, refs: readonly string[]) => boolean;
  if (g.yes) verb = VERBS[need.verb];
  else if (need.verb === 'decline') verb = VERBS.approve;
  else return undefined;
  if ((need.also ?? []).some((a) => !mentions(g.text, a))) return undefined;
  // A yes to "should I hold the deploy?" is no yes to the deploy (w11794), wherever the message names the deploy (w11804).
  const plain = (s: string) => askedIn(s).join(' ');
  const all = askedIn(g.text);
  return sentencesOf(g.text).find((s) => {
    if (!refs.every((r) => mentions(s, r)) || !verb(s, refs) || holdsOwn(plain(s), need.verb)) return false;
    const own = plain(s);
    return !all.some((x) => x !== own && holdsAll(x, need.verb) && !(need.verb === 'close_cancelled' && cancelsJust(x, refs, own)));
  });
}

export const grantKey = (need: GateNeed) => `${need.verb} ${(need.refs ?? []).map((r) => r.toLowerCase()).sort().join(',')}`;

/** `👍 on #22038: "...close w983 as handled..."`: what a decision's record says it rests on. */
export function grantWords(g: Pick<ReactionGrant, 'emoji' | 'seq'>, sentence: string): string {
  const own = sentence.replace(/\s+/g, ' ').trim();
  const clipped = own.length > 240 ? `${own.slice(0, 240).trimEnd()}...` : own;
  return `${g.emoji} on #${g.seq}: "...${clipped}..."`;
}

/** The proposal's own words, for grants: the message minus an earlier quote or FF Factory note, clipped. */
export function proposalText(text: string, held: string | readonly string[], mark: string): string {
  let own = text.split(mark)[0];
  for (const h of typeof held === 'string' ? [held] : held) if (h) own = own.split(h)[0];
  own = own.trim();
  return own.length > PROPOSAL_CHARS ? own.slice(0, PROPOSAL_CHARS) : own;
}

export const isYes = (emoji: string) => (YES_EMOJI as readonly string[]).includes(emoji);
export const isNo = (emoji: string) => (NO_EMOJI as readonly string[]).includes(emoji);

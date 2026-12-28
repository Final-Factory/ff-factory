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
    .split(/\n+|(?<=[.!?])\s+(?=\S)/)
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
/** Verbs that keep it from happening now, whatever stands behind them. */
const SETS_ASIDE =
  "(?:with)?hold(?:ing)?|wait(?:ing)?|halt(?:ing)?|postpon(?:e|ing)|delay(?:ing)?|defer(?:ring)?|paus(?:e|ing)|suspend(?:ing)?|freez(?:e|ing)|shelv(?:e|ing)|park(?:ing)?|undo(?:ing)?|revert(?:ing)?|roll(?:ing)?\\s+(?:[\\w'’-]+\\s+){0,4}back|rethink(?:ing)?|reconsider(?:ing)?|think(?:ing)?\\s+(?:again|about|it over)|put(?:ting)?\\s+(?:[\\w'’-]+\\s+){0,4}(?:off|on\\s+hold)|call(?:ing)?\\s+(?:[\\w'’-]+\\s+){0,4}off|push(?:ing)?\\s+(?:[\\w'’-]+\\s+){1,4}(?:back|(?:to|until)\\s+(?:next|later|tomorrow|\\w+day))|mov(?:e|ing)\\s+(?:[\\w'’-]+\\s+){1,4}to\\s+(?:next|later|tomorrow|\\w+day)|reschedul(?:e|ing)|let(?:ting)?\\s+(?:[\\w'’-]+\\s+){1,5}(?:sit|rest|wait|lie)";
/** Verbs that do so only with the action behind them: "leave it", not "leave a note". */
const LEAVES = "leav(?:e|ing)|keep(?:ing)?(?!\\s+(?:an\\s+eye|you|watch|track|going|looking|monitoring))|block(?:ing)?|ignor(?:e|ing)|revisit(?:ing)?|sit(?:ting)?\\s+on";
const PUT_OFF =
  `${SETS_ASIDE}|${LEAVES}|tak(?:e|ing)\\s+(?:[\\w'’-]+\\s+){1,4}(?:back|out)|send(?:ing)?\\s+(?:[\\w'’-]+\\s+){1,3}back|giv(?:e|ing)\\s+(?:[\\w'’-]+\\s+){0,4}(?:another|more|some|a)\\s+(?:\\w+\\s+)?(?:time|while|minutes?|hours?|days?|weeks?)`;
/** More of them that also mean other things, so read only right behind "should I". */
const PUTS_AWAY = 'kill|bin|table|veto|retract|scrub|exclude|remove|pull|disable|avoid|prevent|reverse|unqueue|dequeue|sideline|mothball|bump';
const BACKS_OUT = 'do\\s+nothing|say\\s+no|give\\s+up|stay\\s+away|do\\s+without|refrain|never\\s+mind|back\\s+(?:out|off)';
const ALSO_OFF =
  `${PUTS_AWAY}|${BACKS_OUT}|back\\s+(?:[\\w'’-]+\\s+){0,4}(?:out|off)|turn\\s+(?:[\\w'’-]+\\s+){0,4}off|turn\\s+(?:off|out)|reopen|schedule|left|kept|come\\s+back\\s+to|against|no`;
/** A day it is put off to. */
const WEEKDAY = '(?:mon|tues|wednes|thurs|fri|satur|sun)day';
const PART = '(?:morning|afternoon|evening|night)';
const A_DAY = `(?:on|next|for|until|till|by|this|it|them|that)\\s+${WEEKDAY}|${WEEKDAY}(?=\\s+${PART}|\\s*(?:[?.,!]|$))|next\\s+(?:week|month|sprint)|(?:over|at|on|after|this)\\s+(?:the\\s+)?weekend|after\\s+the\\s+(?:playtest|release|holidays?)|(?:this|in\\s+the|tomorrow)\\s+${PART}|tomorrow|tonight|overnight|(?:at|by)\\s+(?:the\\s+)?end\\s+of|during\\s+the|with\\s+${WEEKDAY}['’]s|${WEEKDAY}\\s+at|in\\s+(?:half\\s+an|a\\s+couple\\s+of)\\s+(?:minutes?|hours?|days?|weeks?)|at\\s+\\d{1,2}(?=\\s*(?:[?.,!]|$))|at\\s+(?:noon|midnight|\\d{1,2}(?::\\d\\d|\\s*[ap]m))|in\\s+(?:\\d+|an?|one|two|three|a\\s+few|some)\\s+(?:minutes?|hours?|days?|weeks?)`;
const TURN_DOWN = 'declin(?:e|ing)|reject(?:ing)?|refus(?:e|ing)|turn(?:ing)?\\s+(?:\\w+\\s+)?down';
const PAST = 'held|on\\s+hold|cancell?ed|stopped|skipped|dropped|withdrawn|abandoned|postponed|delayed|deferred|paused|suspended|shelved|parked|blocked|ignored|reverted|undone|put\\s+(?:off|on\\s+hold)|(?:left|kept)\\s+(?:open|waiting|as|for|alone|until|out)|pending|closed\\s+as\\s+cancell?ed';
const ASKS_I = '(?:shall|should|may|can|could|must)\\s+(?:i|we)';
const OFFER = `(?:${ASKS_I}|(?:i|we)(?:['’](?:ll|d)|\\s+(?:will|would|can|could|should|want|plan|intend))|(?:i['’]m|i\\s+am|we\\s+are|we['’]re)\\s+going|let\\s+me|let['’]?s|suggest|recommend|recommendation|propose|proposal|suggestion|advise|(?:want|like|prefer)\\s+(?:me|us)|ok(?:ay)?\\s+(?:to|if\\s+(?:i|we))|better|best|ready\\s+to|about\\s+to|(?:how|what)\\s+about|say\\s+(?:yes|so|if|the\\s+word))`;
const FILLER = "(?:[\\s,:]{1,9}(?:to|and|i|we|is|that|please|just|now|also|then|rather|better|instead|perhaps|maybe|simply|still|first|go|ahead|for\\s+now|be|on)){0,9}[\\s,:]{1,9}";
const re = (s: string) => new RegExp(s, 'i');
/** An offer or question whose own verb, right behind it, is `verbs`; "should it be held?" too. */
const asksTo = (verbs: string) => re(`\\b${OFFER}${FILLER}(?:${verbs})\\b`);
const LEAD_PUT_OFF = asksTo(`${PUT_OFF}|${ALSO_OFF}`);
const LEAD_GIVE_UP = asksTo(GIVE_UP);
const LEAD_TURN_DOWN = asksTo(TURN_DOWN);
const LEAD_PASSIVE = re(`\\b(?:shall|should|may|can|could|must|let|better|best)\\b(?!['’]t)[^,;.?!]{0,60}\\b(?:be|stay|remain|get)\\s+(?:${PAST})\\b`);
const LEAD_NOT = re(`\\b(?:${ASKS_I}\\s+(?:\\w+\\s+)?not|(?:i|we)\\s+won['’]?t|let['’]?s\\s+not|rather\\s+not|better\\s+not)\\b`);
const ASKED = re(`\\b(?:waits|holds|${GIVE_UP}|${PUT_OFF}|${PAST})\\b`);
const ASKED_OFF = re(`\\b(?:${PUT_OFF}|held|on\\s+hold|postponed|delayed|deferred|paused|suspended|shelved|parked)\\b`);
const ASKED_DOWN = re(`\\b(?:${TURN_DOWN}|declined|rejected|refused)\\b`);
const OFFERED = re(`\\b${OFFER}\\b.*(?<!\\b(?:the|its|your|no)\\s)\\b(?:${GIVE_UP}|${PUT_OFF})\\b`);
const ON_A_DAY = re(`\\b(?:${A_DAY})\\b`);
/** Another time, or a no, in a question; in an offer only beside what it points at ("I will do it tomorrow"). */
const ANOTHER_TIME = /\b(?:later|tomorrow|tonight|instead|first|another time|next (?:week|month|time)|before (?:i|we|that|it)|rather|not|don['’]?t|won['’]?t)\b/i;
const OFFERS_LATER = re(`\\b${OFFER}\\b.*\\b(?:later|tomorrow|tonight|instead|another time|next (?:week|month)|(?<!\\b(?:can|could)\\s)not)\\b`);
const POINTS_AT = /\b(?:it|this|that|them|these|those)\b/i;
/** Statements that put nothing off: a wait for the ops worker alone or for the person's own yes, a note, an update. */
const OPS_DONE = String.raw`(?:is|has|becomes)\s+(?:free|idle|done|finished|available)(?:\s+with)?(?:\s+w\d+)?`;
const WAIT = String.raw`\b(?:wait|hold)(?:ing)?(?:\s+(?:with\s+)?(?:it|this|that))?\s+`;
const THEN_ACTS = String.raw`(?=\W*(?:$|(?:and\s+)?then\s+(?:i(?:['’]ll|\s+will)\s+)?(?:deploy|start|restart|send|do|run)\b|before\s+i\s+(?:deploy|start|restart|send|do|run)\s+(?:it|this|that)\W*$))`;
const YOUR_YES = String.raw`your\s+(?:go-ahead|go|ok|okay|yes|word|answer|approval)`;
/** The rest of a clause: a "but", "so" or "though" behind it may turn it round. */
const CLAUSE = String.raw`(?:(?!\b(?:but|so|though|although|however|still)\b)[^;])*`;
const PUTS_NOTHING_OFF = [
  String.raw`${WAIT}(?:until|till)\s+(?:the\s+ops\s+worker\s+${OPS_DONE}|it\s+is\s+free)${THEN_ACTS}`,
  String.raw`(?<=\bops\s+worker\b[^.;]*)${WAIT}(?:until|till)\s+it\s+${OPS_DONE}${THEN_ACTS}`,
  String.raw`${WAIT}for\s+the\s+ops\s+worker(?:\s+if\s+it\s+is\s+busy|(?:['’]s\s+(?:current\s+)?job)?\s+to\s+(?:(?:be|become)\s+(?:free|done|idle|available)|finish(?:\s+(?!and\b|or\b|then\b)[\w'’-]+){0,4}))?${THEN_ACTS}`,
  String.raw`${WAIT}(?:for\s+${YOUR_YES}|(?:until|till)\s+(?:i\s+have\s+${YOUR_YES}|you\s+(?:say|answer|approve|agree|tell)(?:\s+(?:so|yes|go|me))?))(?=\W*(?:$|before\s+i\b))`,
  String.raw`\b(?:won['’]t|will\s+not)\s+[^,;]{0,40}\b(?:(?:before|until|unless)\s+you\s+(?:say|answer|approve|agree|tell)\b|without\s+${YOUR_YES}\b)[^,;]*$`,
  String.raw`\bleave\s+(?:you\s+)?(?:a|the)\s+(?:\w+\s+)?(?:note|comment|link|message)\b`,
  String.raw`\bkeep\s+(?:[\w'’-]+\s+(?:posted|informed|updated)|the\s+(?:\w+\s+)?(?:branch|logs?|backup))\b`,
  // What happens without a yes, and how to say no.
  String.raw`(?:\bif\s+not(?=\s*,|\s+(?:i|we|then)\b)|\botherwise|\bif\s+you(?:['’]d|\s+would)\s+rather\s+not)\b${CLAUSE}`,
  String.raw`^(?:say|tell\s+me|let\s+me\s+know)\s+(?:so\s+)?if\s+(?:you(?:['’]d|\s+would)?\s+(?:rather|want|prefer|like)|not)\b${CLAUSE}`,
  String.raw`\bnot\s+(?:be\s+)?needed\b`,
].map((x) => new RegExp(x, 'gi'));
/** "Now rather than later" speaks for it. */
const NOT_LATER = /\b(?:rather\s+than|instead\s+of|not)\s+(?:later|tomorrow|wait(?:ing)?)\b/gi;
/** "If it fails, I will revert it": what can come after the action, no way to put it off. */
const UNDOES = '(?:revert|undo|roll\\s+(?:\\w+\\s+)?back)';
const TROUBLE = '\\bif\\s+(?:(?:it|this|that|anything|something|the\\s+\\w+)\\s+(?:fails|breaks|crashes|goes\\s+wrong)|needed|necessary)\\b';
const AFTERWARDS = new RegExp(
  `\\b(?:i|we|you)\\s+can\\s+(?:(?:always|still)\\s+)?(?:${UNDOES}|reopen|stop\\s+it\\s+(?:at\\s+)?any\\s*time)\\b(?:(?!\\b(?:but|so|though|although|and)\\b|\\s[-–—]\\s)[^,;:(])*|${TROUBLE}(?:(?!\\b(?:but|so|though|although|hold|wait)\\b)[^;])*?\\b${UNDOES}\\b|\\b${UNDOES}\\b[^,;]*?${TROUBLE}`,
  'gi',
);
/** "w5 is waiting for your approval" asks for it. */
const WAITS_FOR_YOU = new RegExp(String.raw`\b(?:waits|wait|waiting|holding|hold|pending)\s+(?:(?:it|this)\s+)?(?:only\s+)?(?:(?:for|on)\s+(?:(?:your|an?|the)\s+)?(?:go-ahead|go|ok|okay|yes|word|answer|approval|reply|confirmation|decision)\b(?!\s+(?:from|by|of|on)\b)|(?:for|on)\s+you\b(?!\s+to\b)|to\s+be\s+approved|(?:until|till)\s+you\s+(?:say|answer|approve|agree|tell|confirm))\b`, 'gi');
const CANCELS_ACT = re(`\\b(?:${GIVE_UP})\\s+(?:[\\w'’-]+\\s+){0,4}(?:(?:re-?)?(?:deploy|restart)|job|release|build|run)\\b`);
/** A thing put aside for a time, or taken out of one deploy, is not cancelled. */
const FOR_A_TIME = /\b(?:for (?:now|today|the moment|a (?:while|bit))|today|tonight|tomorrow|this (?:week|time)|until|till|from (?:the|this|next|today['’]?s?))\b/i;
const GIVES_IT_UP = re(`\\b(?:${GIVE_UP}|clos(?:e|ing))\\s+(?:it|this|that|them|both|these|those)\\b|\\b(?:it|this|that|they)\\s+be\\s+(?:cancell?ed|dropped|withdrawn|abandoned|closed)\\b`);
/** The sentence that names the action says no to it, or that it is held. */
const OWN_NO = /\b(?:do|should|would|ca|must)n['’]?t\b|\bwon['’]?t\b(?! (?:take|hurt|break|need)\b)|\bcannot\b|\b(?:am|i['’]m|be|vote|voted|decided|advise|recommend) against\b|\bnever mind\b|\bon hold\b|\b(?:held|paused|postponed|delayed|suspended|shelved|waits|waiting|holding|skipping|pausing)\b|\btoo (?:early|risky|soon)\b|\b(?:is|are) off\b|^no\b|\b(?:ask|check)\b.*\bbefore\b|\bon hold\b/i;
const OWN_HELD = /\b(?:held|paused|on hold|postponed|waits|holding|skipping|too early|too risky|too soon|reopen|never mind)\b|\b(?:ask|check)\b.*\bbefore\b/i;
/** The same for a close, whose reason often says "not": only a no right before the close itself. */
const OWN_NO_CLOSE = /(?:\bnot\b(?! (?:needed|any|longer|only|just))|n['’]t\b|\bagainst\b|\bbefore\b.*\bnot\b)[^,;:]{0,40}\b(?:clos|cancel|drop|withdraw)/i;
/** A line that is itself an order to hold ("- Hold it until Monday"), as an option under a question. */
const ORDERS_HOLD = re(`(?:^|:\\s+)(?:[-•*]|\\d+[.)]|\\(?[a-d][.)])?\\s*(?:or\\s+)?(?:${GIVE_UP}|${PUT_OFF})\\b(?!\\s+(?:in\\s+mind|issues?|bugs?))`);
/** A question that says nothing of its own and asks about the sentence before it. */
const BARE = /^(?:(?:is|would|does) (?:that|this|it) (?:be )?(?:(?:ok|okay|fine|good|right|all right|work)(?: (?:with|for|by) you)?)|(?:do you )?want (?:that|this|it|me to)|(?:do you )?agreed?|(?:sound|look)s? good|(?:all )?right|ok|okay|fine|yes|good|shall i|should i|may i|good to go|are you (?:ok|okay|fine) with (?:it|that|this)|green light)(?: then)?\s*\?$|^(?:just )?say the word\W*$/i;
/** Words that say go to an action named elsewhere. */
const GOES_AHEAD = /\b(?:go ahead(?! and\b| with (?!it\b|this\b|that\b))|go for it|proceed|do (?:it|that|this|so)|make it so|your (?:go-ahead|go|ok|okay|yes|word))\b/i;
const GOES_BY_VERB: Partial<Record<GateVerb, RegExp>> = {
  main_clone: /\b(?:give|grant|allow) (?:it|them|that|this|access)\b(?! (?:a|an|another|some|more)\b)|\blet (?:it|them) have\b/i,
  restart: /\b(?:start|run) (?:it|that|this)\b|\bkick (?:it|that|this) off\b/i,
  cell_start: /\bstart (?:it|that|this)\b/i,
  approve: /\b(?:start|run) (?:it|that|this)\b/i,
  deploy: /\b(?:start|run|ship|launch) (?:it|that|this)\b|\bkick (?:it|that|this) off\b|\b(?:put|roll|push|send) (?:it|this|that) (?:out|live)\b|\bgo live\b/i,
  job: /\b(?:send|give|hand|pass) (?:it|this|that|them) (?:over )?to the ops worker\b|\b(?:send|hand|pass) (?:it|this|that|them)(?: over| on)?(?=\W*$)|\b(?:queue|start|run) (?:it|this|that|them)\b/i,
};

const withoutReason = (s: string) => s.replace(/(?<=\S)[\s,]{1,9}(?:since|because|so that)\b[^,;?]*/gi, ' ');

/** A statement without the parts that put nothing off. */
const harmless = (s: string) => [AFTERWARDS, ...PUTS_NOTHING_OFF].reduce((x, p) => x.replace(p, ' '), s);

/** Whether a sentence of the message, other than the one that names the action, asks or offers to hold it back. */
function holdsAll(s: string, verb: GateVerb, refs: readonly string[]): boolean {
  const question = s.includes('?');
  let rest = s.replace(NOT_LATER, ' ');
  if (!question) {
    // "I will leave w6 as it is" is about another request.
    if (refs.length && !refs.some((r) => mentions(s, r)) && /\b(?:leav(?:e|ing)|keep(?:ing)?)\s+w\d+\s+(?:as\s+it\s+is|open|alone)\W*$/i.test(s)) return false;
    rest = harmless(rest.replace(WAITS_FOR_YOU, ' '));
  }
  if (ORDERS_HOLD.test(rest.trim())) return true;
  if (LEAD_NOT.test(rest) && (question || POINTS_AT.test(rest) || VERBS[verb](rest, []))) return true;
  if (/\b(?:do|should|would)n['’]t\s+do\s+(?:it|this|that)\b/i.test(rest) || (ON_A_DAY.test(rest) && ASKING.test(rest) && (question || GOES_AHEAD.test(rest) || VERBS[verb](rest, []) || (verb !== 'approve' && !!GOES_BY_VERB[verb]?.test(rest)) || /\b(?:rather|prefer|better|best|suggest|recommend|propose|plan)\b/i.test(rest)))) return true;
  if (LEAD_PUT_OFF.test(rest) || LEAD_GIVE_UP.test(rest) || LEAD_PASSIVE.test(rest)) return true;
  if (verb !== 'decline' && (LEAD_TURN_DOWN.test(rest) || (question && ASKED_DOWN.test(rest)))) return true;
  // The reason behind a proposal ("..., since it is not needed") is not what it asks.
  const asked = withoutReason(rest);
  if (question) return ASKED.test(asked) || HOLDS_BACK.test(asked) || ANOTHER_TIME.test(asked);
  return OFFERED.test(asked) || (OFFERS_LATER.test(asked) && (POINTS_AT.test(asked) || VERBS[verb](asked, [])));
}

/** A go that waits for something, or a no, is no go. */
const NO_GO = /\b(?:not|never|once|after|before|until|unless|when|later)\b|n['’]t\b/i;
const ASKING = re(`\\?|\\b(?:${OFFER.replace('|ready\\s+to|about\\s+to', '').replace('|better|best', '')}|(?:i['’]m|i\\s+am|we\\s+are)\\s+ready\\s+to|go\\s+ahead|you\\s+want|if\\s+you|your\\s+(?:go-ahead|go|ok|okay|yes|word))\\b|^[-•*\\s]*(?:can|ready\\s+to)\\b|👍|✅`);

/** "It gave up at 03:10, so shall I ...": the time before a "so" tells what happened, not when to act. */
const WHAT_HAPPENED = re(`^[^?;]{0,300}?,\\s*so\\s+(?=${ASKS_I}\\b)`);

/** Whether the sentence that names the action asks to hold it back itself. */
function holdsOwn(own: string, verb: GateVerb): boolean {
  const s = own.replace(WAITS_FOR_YOU, ' ');
  if (verb !== 'close_cancelled' && (verb === 'close_done' ? PUTS_OFF : HOLDS_BACK).test(s)) return true;
  if (LEAD_NOT.test(s) || LEAD_PUT_OFF.test(s) || (ON_A_DAY.test(withoutReason(s).replace(WHAT_HAPPENED, '')) && ASKING.test(s))) return true;
  if (verb.startsWith('close') && OWN_NO_CLOSE.test(s)) return true;
  if (verb === 'close_cancelled') return CANCELS_ACT.test(s) || (FOR_A_TIME.test(s) && ASKING.test(s)) || /\bpostponed\b|\btoo (?:early|risky|soon)\b|\b(?:ask|check)\b.*\bbefore\b/i.test(s);
  if (LEAD_GIVE_UP.test(s) || LEAD_PASSIVE.test(s) || (verb !== 'decline' && LEAD_TURN_DOWN.test(s))) return true;
  return verb === 'close_done' ? OWN_HELD.test(withoutReason(s)) : OWN_NO.test(withoutReason(s));
}

const YOUR_SAY = new RegExp(String.raw`\b(?:before|once|when|after|until|unless)\s+(?:you|i\s+have\s+your)\b|\bwithout\s+your\b|\b(?:wo|do)n['’]t\b(?=.*\b(?:without|before|until|unless)\s+you)|\bnot\b(?=.*\b(?:without|before|until|unless)\s+you)`, 'gi');
/** Whether a sentence says go to the action that a plain statement of the message names: its verb, or "go ahead". */
function saysGo(s: string, verb: GateVerb, refs: readonly string[]): boolean {
  if (!ASKING.test(s) || NO_GO.test(s.replace(YOUR_SAY, ' ')) || ON_A_DAY.test(s) || (/\bw\d+\b/i.test(s) && refs.length > 0 && !refs.every((r) => mentions(s, r)))) return false;
  return (verb !== 'job' && VERBS[verb](s.replace(/\bgo ahead\b/gi, ' '), refs)) || GOES_AHEAD.test(s) || !!GOES_BY_VERB[verb]?.test(s);
}


const HOLD_TOLD = re(`\\b(?:waits|holds|${GIVE_UP}|${PUT_OFF}|held|on\\s+hold|postponed|delayed|deferred|paused|suspended|shelved|parked|clos(?:e|ing))\\b`);
const tellsHold = (s: string) => HOLD_TOLD.test(harmless(s.replace(NOT_LATER, ' ').replace(WAITS_FOR_YOU, ' '))) || ORDERS_HOLD.test(s);

/** Whether a sentence that gives something up asks for just the close as cancelled of `refs`, which `named` names. */
function cancelsJust(s: string, refs: readonly string[], named: string): boolean {
  if (LEAD_NOT.test(s) || ASKED_OFF.test(s) || CANCELS_ACT.test(s) || FOR_A_TIME.test(s) || /\b(?:skip|stop)/i.test(s)) return false;
  // Two closes asked in one message: "Shall I cancel w5? Shall I cancel w6?"
  if (/\bw\d+\b/i.test(s) && ASKING.test(named)) return VERBS.close_cancelled(s, refs);
  if (refs.length && refs.every((r) => mentions(s, r))) return VERBS.close_cancelled(s, refs);
  return GIVES_IT_UP.test(s) && !/\bw\d+\b/i.test(s) && !/\b(?:re-?)?(?:deploy|restart)/i.test(named);
}

/** The message's sentences as the person reads them: no markup, a wrapped question in one piece, "OK?" with what it asks about. */
function askedIn(text: string): string[] {
  const flat = text
    .replace(/[*_`~]+(?=\S)|(?<=\S)[*_`~]+/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/,(?:\s*,)+/g, ',')
    .replace(/:[ \t]*\n+[ \t]*(?:[-•*]|\d+[.)])[ \t]+/g, ': ')
    .replace(/(?<![.!?:;\n])[ \t]*\n[ \t]*(?=[a-z])/g, ' ');
  const out: string[] = [];
  for (const s of flat.split(/\n+|(?<=[.!?][)"'”’]*)\s+(?=\S)/).map((x) => x.trim()).filter(Boolean)) {
    if (BARE.test(s) && out.length) out[out.length - 1] += ` ${s}`;
    else out.push(s);
  }
  return out;
}

// ---- The same wording for a card's answer (shared/cardGrant.ts, w11806) ----
// There a yes to "should I park it?", or "park it" itself, takes an earlier answer back. That rule does not know the action, so a
// verb with other everyday meanings counts only with the action, a request or a word that points at it right behind it.

const ACT_NOUN = "(?:the|this|that|your|today['’]s)\\s+(?:[\\w-]+\\s+){0,2}?(?:(?:re-?)?(?:deploy(?:ment)?|start)|release|roll-?out|launch|job|build|approval|answer|yes|go-ahead)";
const POINTED = `(?:(?:all|both)\\s+(?:of\\s+)?)?(?:it|this|that|them|these|those|everything|${ACT_NOUN})\\b(?!\\s+(?:up\\s+to\\s+date|posted|informed|short|brief|simple|clear|coming|in\\s+(?:the\\s+)?(?:changelog|notes?|list|docs?))\\b)`;
const TAKES_AWAY = 'revok(?:e|ing)|rescind(?:ing)?|disregard(?:ing)?|ditch(?:ing)?';
const objectOf = (thing: string) =>
  `(?:${GIVE_UP}|${LEAVES}|${PUTS_AWAY}|${TURN_DOWN}|${TAKES_AWAY})\\s+${thing}|(?:tak(?:e|ing)|send(?:ing)?|turn(?:ing)?)\\s+${thing}\\s+(?:back|out|off|down)\\b|giv(?:e|ing)\\s+${thing}\\s+(?:another|more|some|a)\\s+(?:\\w+\\s+)?(?:time|while|minutes?|hours?|days?|weeks?)\\b`;
/** "The freeze", "a delay": a thing, no order. */
const NO_NOUN = "(?<!\\b(?:the|an?|your|my|its|any|no|car|theme)\\s)";
/** Verbs in the form of an order: "I am waiting for Ben" puts nothing off. */
const ORDER = '(?!\\w+ing\\b)';
const WILLING = `(?:${OFFER}|want|prefer|rather|mind|ok|okay|fine|happy|sense)`;
const ASIDE = re(`${NO_NOUN}\\b${ORDER}(?:${SETS_ASIDE})\\b`);
const ASIDE_OBJECT = re(`\\b(?:${objectOf(`(?:${POINTED}|w\\d+\\b)`)})`);
const ASIDE_PAST = `${PAST}|called\\s+off|frozen|declined|rejected|refused|scrapped|killed|binned|ditched|revoked|reversed|pulled|rescheduled|rolled\\s+back|(?:pushed|moved)\\s+(?:back|to\\s+(?:next|later|tomorrow|\\w+day))|(?:put|kept)\\s+on\\s+ice`;
const ASIDE_WILLING = re(`\\b${WILLING}\\b.*(?:${NO_NOUN}\\b(?:${SETS_ASIDE})|\\b(?:${ASIDE_PAST}))\\b`);
const ASIDE_PASSIVE = re(`\\b(?:shall|should|may|can|could|must|let|better|best)\\b(?!['’]t)[^,;.?!]{0,60}\\b(?:be|stay|remain|get)\\s+(?:${ASIDE_PAST})\\b`);
/** "I'm parking it", "Parking it. OK?": told as going on, not "I am waiting for Ben's clip". */
const ASIDE_NOW = re(`(?:^\\W*|\\b(?:i['’]m|i\\s+am|we['’]re|we\\s+are)\\s+(?:(?:now|just|still)\\s+)?)(?=\\w+ing\\b)(?!waiting\\s+(?:for|on)\\b)(?:${SETS_ASIDE}|${objectOf(`(?:${POINTED}|w\\d+\\b)`)})\\b`);
/** Other ways to say no to it: left as it is, advised against, something else first, the answer itself in doubt. */
const ASIDE_ELSE = re(`\\b(?:leav(?:e|ing)|keep(?:ing)?)\\s+[^,;?!]{1,60}\\bas(?:\\s+(?:it|they)\\s+(?:is|are)|-is|\\s+is)\\b|\\b(?:advise|recommend|decide|vote)\\s+against\\b|\\b${OFFER}\\b[^,;]{0,40}\\b(?:ask|check|test|try|verify|confirm|fix|finish|look)\\b[^,;]{0,40}\\bfirst\\b(?=\\s*(?:[^\\w\\s]|$)|\\s+(?:and|then|before|or|so|to|with|if|instead|today|now)\\b)|\\bchanged?\\s+your\\s+mind\\b`);
const ASIDE_LEAD = asksTo(`${SETS_ASIDE}|${BACKS_OUT}|${objectOf(`(?:${POINTED}|w\\d+\\b)`)}`);
/** Asks what was, or who and why: a yes to it decides nothing. */
const ASKS_WHAT_WAS = re(`^(?:did|was|were|has|had|who|why)\\b(?!\\s+(?:you|we|i)\\b)(?!.*\\b${OFFER}\\b)`);

/** An offer that names an action or points at one: "I will do it on Monday", not "I will look at the crash that Ben had on Monday". */
const AN_OFFER = re(`\\b${OFFER}\\b`);
const ON_THE_ACT = /\b(?:it|this|them|these|those)\b|\bthat\b(?!\s+[a-z])|\b(?:do|start|send|run) that\b|\b(?:re-?)?(?:deploy|start)|\brelease\b|\bapprov|\bclos(?:e|ing)\b/i;

/** What a statement says beside when it acts: a few minutes, what others do later, what it leaves alone. */
const NO_DELAY = /\bin\s+(?:[1-5]?\d|an?|one|two|three|a\s+few|a\s+couple\s+of|some)\s+minutes?\b|,?\s+so\s+(?:that\s+)?(?!(?:i|we|it|this|that|they|let)\b)(?:[\w'’-]+\s+){1,3}?(?:can|could)\s+(?:test|check|try|play|see|look|use|review|verify|watch)\b[^,;]*|\b(?:i|we)\s+(?:won['’]?t|will\s+not)\s+\w+\s+(?:anything|any|nothing)\s+(?:else|other)\b/gi;
/** Longer than any sentence people write: not read, and taken for a hold. */
const SENTENCE_CHARS = 10_000;

/** Whether a message asks or offers, in any sentence, to hold something back, put it off or give it up, so that a yes to it is a no. */
export function asksToHold(text: string): boolean {
  return askedIn(text).some((x) => {
    if (x.length > SENTENCE_CHARS) return true;
    const s = x.replace(NOT_LATER, ' ').replace(WAITS_FOR_YOU, ' ');
    if (s.includes('?')) return !ASKS_WHAT_WAS.test(s) && [ASIDE, ASIDE_OBJECT, ASIDE_WILLING, ASIDE_LEAD, ASIDE_PASSIVE, ASIDE_NOW, ASIDE_ELSE, LEAD_NOT, ON_A_DAY].some((p) => p.test(s));
    const rest = harmless(s).replace(NO_DELAY, ' ');
    return [ASIDE_LEAD, ASIDE_PASSIVE, ASIDE_NOW, ASIDE_ELSE].some((p) => p.test(rest)) || (ON_THE_ACT.test(rest) && (LEAD_NOT.test(rest) || (ON_A_DAY.test(rest) && AN_OFFER.test(rest))));
  });
}

const NOT_W = "(?!w\\d)[\\w'’-]+\\s+";
const NAMED_DAY = `(?:${WEEKDAY}|next\\s+(?:week|month|sprint)|(?:the\\s+|this\\s+)?weekend)`;
/** Their own order to put off what the message names or points at; one that names just another request ("park w9") is about that. */
const SAYS_ASIDE = re(`${NO_NOUN}\\b${ORDER}(?:${SETS_ASIDE.replaceAll("[\\w'’-]+\\s+", NOT_W)})\\b(?!\\s+(?:off\\s+)?(?:on\\s+|with\\s+)?w\\d)`);
const SAYS_OBJECT = re(`\\b${ORDER}(?:${objectOf(POINTED)})`);
const SAYS_DAY = re(`^\\W*(?:(?:ok(?:ay)?|yes|please|maybe|better|but|only|not\\s+(?:before|until))[\\s,]+)*(?:(?:on|over|at)\\s+)?${NAMED_DAY}\\b(?!\\s+(?:is\\s+an?|was)\\b)|\\b(?:do|put|push|move|make|deploy|restart|start|ship|send(?!\\s+(?:me|us)\\b)|run|leave)\\s+(?:${NOT_W}){0,4}?(?:(?:on|to|for|at|over|by)\\s+)?${NAMED_DAY}\\b`);

const SAYS_NOW = re(`\\b(?:i['’]m|i\\s+am|we['’]re|we\\s+are)\\s+(?=\\w+ing\\b)(?!waiting\\s+(?:for|on)\\b)(?:${SETS_ASIDE.replaceAll("[\\w'’-]+\\s+", NOT_W)})\\b(?!\\s+(?:off\\s+)?(?:on\\s+|with\\s+)?w\\d)|\\bput\\s+(?:${NOT_W}){1,4}on\\s+ice\\b`);
/** Whether typed words put off, whatever they are about ("shelve it", "put it off"). */
export const setsAside = (said: string): boolean => SAYS_ASIDE.test(said) || SAYS_NOW.test(said);
/** The same, and "drop it", "leave it", "do it on Monday": about what they answer, so for a reader that knows what that is. */
export const putsOff = (said: string): boolean => setsAside(said) || SAYS_OBJECT.test(said) || SAYS_DAY.test(said);

/**
 * Whether a click covers `need`. Returns the sentence of the proposal it answered (the person's words for the record), or
 * undefined. A yes (👍 ✅) covers the action the message proposes: the verb and every ref in one sentence of an offer or a
 * question. A no (👎 ❌) is not a yes to anything; its one use is declining an intake request whose approval the message
 * proposed ("shall I approve w5?" and 👎: declined, the only other way to answer it). A message that asks or offers, in any
 * sentence, to hold back, put off or give up covers nothing (w11804), except the close as cancelled that it asks for; and an
 * action named only in a plain statement is covered only when another sentence says go to it ("Should I go ahead?").
 */
export function grantCovers(g: ReactionGrant, need: GateNeed): string | undefined {
  const key = grantKey(need);
  if (g.used.includes(key)) return undefined;
  if (!proposes(g.text)) return undefined;
  // A clipped message may ask to hold it in the part that is gone.
  if (g.text.length >= PROPOSAL_CHARS) return undefined;
  const refs = need.refs ?? [];
  if (need.verb === 'job' && !refs.length) return undefined;
  let verb: (sentence: string, refs: readonly string[]) => boolean;
  if (g.yes) verb = VERBS[need.verb];
  else if (need.verb === 'decline') verb = VERBS.approve;
  else return undefined;
  if ((need.also ?? []).some((a) => !mentions(g.text, a))) return undefined;
  // A yes to "should I hold the deploy?" is no yes to the deploy (w11794), wherever the message names the deploy (w11804). A no
  // answers a proposed approval, so that is what must not be held back or turned down.
  const asked: GateVerb = g.yes ? need.verb : 'approve';
  const all = askedIn(g.text);
  // "Shall I go ahead and close w5?" is a yes to the close, not to an approval.
  const names = (x: string) => refs.every((r) => mentions(x, r)) && verb(x, refs) && verb(x.replace(/\bgo ahead and\b/gi, ' '), refs);
  const seen = new Map<string, boolean>();
  const holds = (x: string) => {
    if (!seen.has(x)) seen.set(x, holdsAll(x, asked, refs));
    return seen.get(x)!;
  };
  return sentencesOf(g.text).find((s) => {
    if (!names(s)) return false;
    if (asked !== 'close_cancelled' && (asked === 'close_done' ? PUTS_OFF : HOLDS_BACK).test(s)) return false;
    const plain = askedIn(s).join(' ');
    const own = all.filter((x) => (x.includes(plain) || plain.includes(x)) && names(x));
    if ((own.length ? own : [plain]).some((x) => holdsOwn(x, asked))) return false;
    const rest = all.filter((x) => !own.includes(x));
    if (rest.some((x) => holds(x) && !(asked === 'close_cancelled' && cancelsJust(x, refs, plain)))) return false;
    // A plain statement ("w5 still needs your approval.") proposes nothing: another sentence must say go to it. When that one
    // does not name the action ("Shall I go ahead?"), a hold told beside it may be what it means.
    const named = (x: string) => asked !== 'job' && VERBS[asked](x.replace(/\bgo ahead\b/gi, ' '), refs) && !/\bthen\W*$/i.test(x);
    const told = (x: string) => tellsHold(x) && !(asked === 'close_cancelled' && cancelsJust(x, refs, plain));
    const go = rest.filter((x) => saysGo(x, asked, refs));
    const points = rest.filter((x) => x.includes('?') && GOES_AHEAD.test(x) && !named(x));
    if (points.length && rest.some((x) => !points.includes(x) && told(x))) return false;
    if ((own.length ? own : [plain]).some((x) => ASKING.test(x))) return true;
    return go.some(named) || (go.length > 0 && !rest.some((x) => !go.includes(x) && told(x)));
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

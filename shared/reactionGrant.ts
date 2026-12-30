// A person's 👍/✅ or 👎/❌ on their orchestrator's proposal, as their own words for that action (w1039; docs/orchestrators.md,
// "A reaction can be the person's own answer"). Pure text rules, no imports: the server (Orchestrators.reactionTurn) asks
// them whether a click covers the call a gate is about to refuse, and the tests run them without a portal.
//
// A click is scoped to what the message it is on proposes: a sentence of that message must name the request (or whatever the
// call is about) and the action together, and the message must be an offer or a question. Nothing else in the turn is covered.

export const YES_EMOJI = ['👍', '✅'] as const;
export const NO_EMOJI = ['👎', '❌'] as const;

/** What a reaction can stand in for. Each is a gate that needs the person's own words. */
export type GateVerb = 'approve' | 'decline' | 'close_done' | 'close_cancelled' | 'main_clone' | 'deploy' | 'restart' | 'cell_start' | 'job' | 'approve_delegation' | 'set_app_config';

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
  decline: (s) => /\bdeclin|\breject|\bturn(ing)? (it |them |w\d+ )?down\b|\brefus/i.test(s),
  close_done: (s) => DONE_WORDS.test(s) || (CLOSE.test(s) && !CANCEL_WORDS.test(s)),
  close_cancelled: (s) => CANCEL_WORDS.test(s) || (CLOSE.test(s) && !DONE_WORDS.test(s)),
  main_clone: (s) => /main[\s_-]?clone/i.test(s),
  deploy: (s) => /\bdeploy/i.test(s),
  restart: (s) => /\brestart/i.test(s),
  cell_start: startsPortalOf,
  job: () => true,
  approve_delegation: (s) => /\bapprov|\baccept|\bgo ahead/i.test(s),
  set_app_config: () => false,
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
const PUTS_AWAY = 'axe|nix|spike|torpedo|kill|bin|table|veto|retract|scrub|exclude|remove|pull|disable|avoid|prevent|reverse|unqueue|dequeue|sideline|mothball|bump';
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
const ASIDE_ELSE = re(`\\b(?:leav(?:e|ing)|keep(?:ing)?)\\s+[^,;?!]{1,60}\\bas(?:\\s+(?:it|they)\\s+(?:is|are)|-is|\\s+is)\\b|\\b(?:advise|recommend|decide|vote)\\s+against\\b|\\b${OFFER}\\b[^,;]{0,40}\\b(?:ask|check|test|try|verify|confirm|fix|finish|look)\\b[^,;]{0,40}\\bfirst\\b(?=\\s*(?:[^\\w\\s]|$)|\\s+(?:and|then|before|or|so|to|with|if|instead|today|now|about)\\b)|\\bchanged?\\s+your\\s+mind\\b`);
/** "So no deploy today?", "The deploy is parked for now. OK?": a question that tells it as off (w11808). */
const ASIDE_TOLD = re(`^\\W*(?!.*\\b${ASKS_I}\\b)(?:(?:(?:so|then|ok|okay|and|well|right)[\\s,]+)*no\\s+(?:more\\s+)?(?:(?:re-?)?(?:deploy|restart)|release|roll-?out)s?\\b(?!\\s+(?:is\\s+)?(?:needed|required|problem|issue|note))[^:;]*$|.*\\b(?:deploys?|restarts?|release|roll-?out|approval(?:\\s+of\\s+w\\d+)?|it|this|that)\\s+(?:is|are|was|were|got|stays?|remains?|(?:has|have)\\s+been|will\\s+(?:be|stay|remain))\\s+(?:(?:now|still|all)\\s+)?(?!pending)(?:${ASIDE_PAST}|off)\\b)`);
const ASIDE_LEAD = asksTo(`${SETS_ASIDE}|${BACKS_OUT}|${objectOf(`(?:${POINTED}|w\\d+\\b)`)}`);
/** Asks what was, or who and why: a yes to it decides nothing. */
const ASKS_WHAT_WAS = re(`^(?:did|was|were|has|had|who|why)\\b(?!\\s+(?:you|we|i)\\b)(?!.*\\b${OFFER}\\b)`);

/** An offer that names an action or points at one: "I will do it on Monday", not "I will look at the crash that Ben had on Monday". */
const AN_OFFER = re(`\\b${OFFER}\\b`);
const ON_THE_ACT = /\b(?:it|this|them|these|those)\b|\bthat\b(?!\s+[a-z])|\b(?:do|start|send|run) that\b|\b(?:re-?)?(?:deploy|start)|\brelease\b|\bapprov|\bclos(?:e|ing)\b/i;

/** What a statement says beside when it acts: a few minutes, what others do later, what it leaves alone. */
const NO_DELAY = /\bin\s+(?:[1-5]?\d|an?|one|two|three|a\s+few|a\s+couple\s+of|some)\s+minutes?\b|,?\s+so\s+(?:that\s+)?(?!(?:i|we|it|this|that|they|let)\b)(?:[\w'’-]+\s+){1,3}?(?:can|could)\s+(?:test|check|try|play|see|look|use|review|verify|watch)\b(?:(?!\b(?:and|but)\b)[^,;])*|\b(?:i|we)\s+(?:won['’]?t|will\s+not)\s+\w+\s+(?:anything|any|nothing)\s+(?:else|other)\b/gi;
/** Longer than any sentence people write: not read, and taken for a hold. */
const SENTENCE_CHARS = 10_000;

/** Whether a message asks or offers, in any sentence, to hold something back, put it off or give it up, so that a yes to it is a no. */
export function asksToHold(text: string): boolean {
  return askedIn(text).some((x) => {
    if (x.length > SENTENCE_CHARS) return true;
    const s = x.replace(NOT_LATER, ' ').replace(WAITS_FOR_YOU, ' ');
    if (s.includes('?')) return !ASKS_WHAT_WAS.test(s) && [ASIDE, ASIDE_OBJECT, ASIDE_WILLING, ASIDE_LEAD, ASIDE_PASSIVE, ASIDE_NOW, ASIDE_ELSE, ASIDE_TOLD, LEAD_NOT, ON_A_DAY].some((p) => p.test(s));
    const rest = harmless(s).replace(NO_DELAY, ' ');
    return [ASIDE_LEAD, ASIDE_PASSIVE, ASIDE_NOW, ASIDE_ELSE].some((p) => p.test(rest)) || (ON_THE_ACT.test(rest) && (LEAD_NOT.test(rest) || (ON_A_DAY.test(rest) && AN_OFFER.test(rest))));
  });
}

// ---- What a proposal looks like (w11808) ----
// Three rounds of new words for "call it off" showed that a list of them is never whole. So the gate asks the other way round: a
// yes covers an action only when a sentence plainly proposes doing it: an offer or a question whose own verb, right behind it, is
// the action, on the thing the call names. A wording these rules do not know covers nothing, and the orchestrator asks again. The
// rules above still refuse what they know, behind this one.

/** Offers in statement order; what stands before one must end a clause ("I doubt I should deploy" offers nothing). */
const LEAD_SAYS = [
  "(?:i|we)(?:['’](?:ll|d)|\\s+(?:will|would|can|could|should|may))(?:\\s+(?:like|be\\s+(?:glad|happy))\\s+to)?",
  "(?:i|we)(?:['’]d)?\\s+(?:plan|intend|want|suggest|recommend|propose)(?:\\s+(?:to|that\\s+(?:i|we|you)|(?:i|we|you)))?",
  "(?:i['’]m|i\\s+am|we['’]re|we\\s+are)(?:\\s+(?:ready|about|going|happy|set)\\s+to)?",
  "(?:(?:do|did)\\s+)?you['’]?d?\\s+(?:want|like)\\s+(?:me|us)\\s+to",
  "(?:do\\s+you\\s+)?want\\s+(?:(?:me|us)\\s+)?to|would\\s+you\\s+like\\s+(?:(?:me|us)\\s+)?to",
  "(?:do|can|could|will|would)\\s+you",
  "(?:(?:is|would)\\s+(?:it|that)\\s+(?:be\\s+)?|(?:are|would)\\s+you\\s+(?:be\\s+)?)?(?:ok(?:ay)?|fine|al{1,2}\\s?right|happy)\\s+(?:(?:for\\s+me|with\\s+you)\\s+)?(?:to|if\\s+(?:i|we)|with\\s+(?:me|us)|for\\s+me\\s+to)",
  "(?:(?:am\\s+i|are\\s+we|is\\s+it)\\s+)?(?:ready|good|clear|cleared|safe|time)\\s+to",
  "let\\s+me|let['’]?s|please",
  "(?:is\\s+(?:now|this|it)\\s+)?(?:a\\s+)?good\\s+time\\s+to",
  "(?:i\\s+(?:only\\s+)?need|(?:(?:i\\s+am|i['’]m)\\s+)?waiting\\s+(?:only\\s+)?for)\\s+your\\s+(?:yes|ok|okay|go|go-ahead|word)\\s+to",
  "(?:how|what)\\s+about(?:\\s+(?:if\\s+)?(?:i|we))?",
  "(?:let\\s+me\\s+know|tell\\s+me|say(?:\\s+(?:so|yes|the\\s+word))?)\\s+(?:if|and)\\s+(?:i['’]ll|i\\s+(?:should|can|may|will)|i|you\\s+want\\s+me\\s+to)",
  "(?:my|the|one)\\s+(?:recommendation|suggestion|proposal|advice|plan)(?:\\s+is\\s+(?:to|that\\s+(?:i|we))|\\s*:)",
].join('|');
/** Offers in question order, which open a clause by themselves. */
const LEAD_ASKS = '(?:shall|should|may|can|could)\\s+(?:i|we|the\\s+ops\\s+worker)';
const SO_THEN = '(?:[\\s,]+(?:just|now|also|then|please|again|simply|next|finally|quickly|both|go\\s+(?:ahead|on)\\s+and|(?:have|let|ask|tell|get)\\s+the\\s+ops\\s+worker(?:\\s+to)?)(?=[\\s,])){0,4}[\\s,:]+';
const CLAUSE_START = /(?:^|[,;:.?!()–—]["'”’)]*\s*|\s-\s+|\b(?:so|and|then|but|ok|okay|yes|(?:i|we|you)\s+think|(?:i|we)\s+believe)\s+)[-•*"'“‘(\s]*(?:\d+[.)]\s+)?$/i;
/** "Why should I", "I doubt that I can", "or shall I": before an offer, these make it none. */
const NO_OFFER_BEFORE = /\bonly\s+(?:then|if|when|after|once)\b|\breason\s+why\b|\b(?:neither|nor|(?:on|under|in|at|by)\s+no)\b|\b(?:why|when|how|what|which|where|who|whose|whether|if|than|rather|instead|wonder|doubt|not|never|hardly|nobody|or|either)\b[^,;:]*$|n['’]t\b[^,;:]*$|^\W*(?:why|how|what|which|where|who)\b|^\W*when\s*,|\bor\W*$/i;
/** What may stand behind a noun or a go, so that nothing turns it round ("the deploy freeze", "the deploy off"). */
const GOES_NO_FURTHER =
  '(?=\\s*$|\\s*[,.?!;:)(“"—–]|\\s+-\\s|\\s+(?:now|again|today|right|straight|please|too|then|and|once|after|when|if|as|since|because|while|with\\s+(?:it|this|that|the|w\\d+)|of|from|here|w\\d+|so|to\\s+(?:the\\s+)?(?:main|portal|live|prod|production|all|every)|for\\s+(?:you|w\\d+|the\\s+portal|main)|on\\s+(?!hold|ice|pause|the))\\b)';
const DET = "(?:(?:the|a|this|that|your|our|today['’]s|another)\\s+(?:(?!(?:of|no|not|and|or|to|then|from|for|test|fake|pretend|mock|dry|trial|staging|demo|docs?|daemon|worker|\\w*['’]s)\\s)[\\w.'’#/-]+\\s+){0,2})?";
const NOT_NOTHING = '(?!-|\\s+(?:no|nothing|none|neither|nowhere|never|less|fewer|freezes?)\\b)';
const LIGHT = '(?:start|run|do|make|kick\\s+off|trigger|begin|proceed\\s+with|go\\s+ahead\\s+with|queue|launch|ship|send(?:\\s+(?:out|off))?|push(?:\\s+out)?|perform|carry\\s+out)(?:ing)?';
const IT = '(?:it|this|that|them|these|those|both)';
const HERE = '(?:now|again|today|please|too|as\\s+well)';
const plainNoun = (stem: string) => (stem === 'deploy' ? '(?:re-?)?deploy(?:ment)?' : 'restart');

/** "Shall I drop the hold (w5)?", "close the PR (w5)": what is acted on is not the request. */
const NOT_THE_REQUEST = '(?:hold|block|decline|objection|freeze|ban|stop|close|teardown|burial|loss|clean-?up|prs?|branch|plan|merge|review|runs?|deploy|restart|timer|priority|volume|conflict|tests?|clone|time|end|answer|veto|approval|acceptance|go-ahead|closing|postponement|abandonment|offer|issue|session|terminal|chat|worker|reminder|label|question|limit|invitation)';
/** The requests an action is on: "w5", "both w5 and w6 (belts)", "Ben's request w5", "the belt fix (w5)". */
function onRef(ref: string): string {
  const id = esc(ref.replace(/[*_`~]+/g, ''));
  const kind = "(?:(?:the|both|all|also|now|this|that|your|new|pending|open|intake|work|item|items|requests?|delegations?|[\\w-]+['’]s)\\s+){0,5}";
  const aside = '(?:\\s*\\([^()]{0,200}\\)|\\s*["“][^"“”]{0,200}["”])?';
  const sep = '(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+|\\s*[&+]\\s*|\\s+plus\\s+)';
  const title = `(?:(?!(?:and|or|then|but|not|no|instead|of|for|to|by|on|about|with|without|against|besides|except|excluding|minus|that|which|who|everything|every|all|plan|pull|w\\d+|\\w*(?:cancell|delet|remov|revo[ck]|scrap|withdraw|rejection|refus)\\w*|(?:merg|remov|delet|bin|clos|dropp|kill)ing)\\s)[\\w'’"“”./&-]+\\s+){0,11}(?!(?:and|or|then|but|not|no|instead|of|for|to|by|on|about|with|without|that|which|who|everything|every|all|w\\d+|\\w*(?:cancell|delet|remov|revo[ck]|scrap|withdraw|rejection|refus)\\w*|${NOT_THE_REQUEST})\\s)[\\w'’"“”./&-]+\\s+\\((?:request\\s+)?`;
  return `(?:${kind}(?:(?=(?<item>["'“‘(]*w\\d+["'”’)]*${aside}${sep}(?:requests?\\s+)?))\\k<item>){0,12}["'“‘(]*|${title})${id}(?![\\w-])(?!['’]s\\b)["'”’)]*${aside}`;
}

/** What a deploy and a restart of the portal are on; "restart the worker on w5" and "deploy the docs" are other things. */
const DEPLOYABLE = "(?:the|this|that|these|those|it|them|all|both|and|of|new|latest|current|whole|merged|ready|green|two|three|four|five|\\d+|(?:w|#|pr\\s*#?)\\d+|[\\w.-]+(?:/[\\w.-]+)?#\\d+|prs?|ff|factory|(?:the\\s+)?portal(?:['’]s)?|main|master|branch|fix(?:es)?|changes?|commits?|requests?|merges|version|release|update|build|code|everything|[0-9a-f]{7,40}|(?!a\\b)[a-z])(?![\\w'’-])";
const RESTARTABLE = "(?:the|this|our|your|it|whole|ff|factory|portal(?:['’]s)?|server)(?![\\w'’-])";
const DONE_AS = '(?:as\\s+)?(?:done|handled|resolved|finished|completed?|shipped|fixed)';
const CANCELLED_AS = '(?:as\\s+)?(?:(?:a\\s+)?duplicate|cancell?ed|dropped|withdrawn|abandoned|obsolete|not\\s+needed)';
const ACTS: Partial<Record<GateVerb, { does: string; done: string; marked?: string }>> = {
  approve: { does: 'approv(?:e|ing)|accept(?:ing)?|green-?light(?:ing)?|go(?:ing)?\\s+ahead\\s+(?:with|on)', done: 'approved|accepted|green-?lit', marked: '(?:as\\s+)?(?:approved|accepted)' },
  decline: { does: 'declin(?:e|ing)|reject(?:ing)?|refus(?:e|ing)|turn(?:ing)?\\s+down', done: 'declined|rejected|refused|turned\\s+down', marked: '(?:as\\s+)?(?:declined|rejected|refused)' },
  close_done: { does: 'clos(?:e|ing)|resolv(?:e|ing)|complet(?:e|ing)|finish(?:ing)?', done: 'closed|resolved|completed', marked: DONE_AS },
  close_cancelled: { does: 'clos(?:e|ing)|cancell?(?:ing)?|drop(?:ping)?|withdraw(?:ing)?|abandon(?:ing)?', done: 'closed|cancell?ed|dropped|withdrawn|abandoned', marked: CANCELLED_AS },
};
ACTS.approve_delegation = ACTS.approve;

/** The action as an offer's verb (`does`), as a question about it (`passive`), and as a question with no offer word (`bare`). */
interface Shapes { does: string; passive: string; bare: string }
const shapesSeen = new Map<string, Shapes>();
/** `ref`: one the action is on; undefined for "it", in a sentence behind the one that names it. */
function shapes(verb: GateVerb, ref: string | undefined): Shapes {
  const key = `${verb} ${ref ?? ''}`;
  const had = shapesSeen.get(key);
  if (had) return had;
  const on = ref === undefined ? `${IT}\\b(?!\\s+[\\w'’-]+ing\\b)` : onRef(ref);
  let out: Shapes;
  if (verb === 'deploy' || verb === 'restart') {
    const noun = plainNoun(verb);
    const act = verb === 'deploy' ? '(?:re-?)?deploy(?:ing)?' : 'restart(?:ing)?';
    const past = verb === 'deploy' ? '(?:re-?)?deployed' : 'restarted';
    const what = `(?:${verb === 'deploy' ? DEPLOYABLE : RESTARTABLE}(?:\\s*,)?\\s+)`;
    out = {
      does: `${act}\\b${NOT_NOTHING}|${LIGHT}\\s+${DET}${noun}${GOES_NO_FURTHER}`,
      passive: `(?:(?:the|this|that|a|your|today['’]s)\\s+)${what}{0,2}${noun}\\s+(?:(?:now|also|then)\\s+)?(?:be\\s+(?:started|done|run|made|kicked\\s+off|sent|triggered|queued|launched)|go\\s+(?:ahead|out|live)|start|run|proceed|happen)${GOES_NO_FURTHER}|${what}{1,5}be\\s+${past}\\b`,
      bare: `(?:${act}(?:\\s+(?:it|this|that|main|master|everything|the|both|w\\d+|[0-9a-f]{7,40})\\b(?!\\s+(?:freeze|off)\\b)|(?:\\s+${HERE})*(?=\\s*(?:\\?|,\\s*(?:ok|okay|yes|right|good|please|agreed?)\\b)))|${LIGHT}\\s+${DET}${noun}${GOES_NO_FURTHER})`,
    };
  } else if (verb === 'main_clone') {
    const clone = "(?:(?:access\\s+to|use\\s+of|the|its|a|write|temporary|one-time|machine['’]s)\\s+){0,4}main[\\s_-]?clone(?!\\s+(?:ban|block|freeze|lock|refusal|denial)\\b)";
    const onIt = ref === undefined ? `(?:give|grant|allow)\\s+${IT}\\b|let\\s+${IT}\\s+(?:have|use)\\b|(?:give|grant|allow)\\s+(?:the\\s+)?access\\b` : `(?:give|giving|grant(?:ing)?|allow(?:ing)?)\\s+(?:${on}\\s+(?:to\\s+use\\s+)?${clone}|${clone}(?:\\s+access)?\\s+(?:to|for)\\s+${on})|let(?:ting)?\\s+${on}\\s+(?:use|have|into|onto|work\\s+in|write\\s+to)\\s+${clone}|open(?:ing)?\\s+${clone}\\s+(?:up\\s+)?(?:for|to)\\s+${on}`;
    out = { does: onIt, passive: `${on}\\s+(?:be\\s+(?:given|granted|allowed)|get|have|use|work\\s+in)\\s+${clone}`, bare: ref === undefined ? onIt : `${onIt}|(?:is\\s+it\\s+)?ok(?:ay)?\\s+(?:for|if)\\s+${on}\\s+(?:to\\s+use|uses?)\\s+${clone}` };
  } else if (verb === 'job') {
    // A job can be any work: the offer must be to hand it over or start it.
    const job = `(?:send|sending|give|giving|hand(?:ing)?|pass(?:ing)?(?!\\s+on\\b)|queue|queuing|run(?:ning)?|start(?:ing)?)(?:\\s+(?:over|off|on)(?!\\s+hold))?\\s+(?:(?:the|a|an|this|that)\\s+(?:ops\\s+(?:worker\\s+)?)?(?:job|work|message)\\s+(?:for|on|of)\\s+|(?:the\\s+)?ops\\s+worker\\s+(?:(?:the|a)\\s+job\\s+(?:for|on|of)\\s+)?)?${on}|(?:have|let|ask|tell|get)\\s+the\\s+ops\\s+worker\\b(?=[^;?!]*?${on})`;
    out = { does: job, passive: `${on}\\s+(?:go\\s+to\\s+the\\s+ops\\s+worker|be\\s+(?:sent|given|handed|passed|queued|started|run)${GOES_NO_FURTHER.replace('\\s*$|', '\\s*$|\\s+to\\s+the\\s+ops\\s+worker|')})`, bare: job };
  } else {
    const a = ACTS[verb];
    if (!a) return { does: '(?!)', passive: '(?!)', bare: '(?!)' };
    const extra =
      verb === 'decline' ? `|turn(?:ing)?\\s+${on}\\s+down\\b(?=\\s*(?:$|[?.!]|,?\\s*(?:ok|okay|yes|right|please|now|agreed)\\b|as\\s+(?:a\\s+duplicate|out\\s+of\\s+scope|not\\s+needed)\\b))` : verb.startsWith('approve') ? `|(?:record|log|have|get|count)\\s+your\\s+(?:approval|acceptance)\\s+(?:of|for|on)\\s+${on}` + (ref === undefined ? `|let\\s+(?:it|them)\\s+(?:run|through|in)\\b` : '') : '';
    const does = `(?:${a.does})\\s+(?:(?:now|also|just|out)\\s+)?${on}|mark(?:ing)?\\s+${on}\\s+${a.marked}\\b${extra}`;
    out = { does, passive: `${on}\\s+(?:(?:now|also|then)\\s+)?be\\s+(?:${a.done}|marked\\s+${a.marked})\\b${verb === 'approve' && ref !== undefined ? `|${on}\\s+go\\s+ahead(?=\\W*$)` : ''}`, bare: `${does}${ref === undefined ? '' : `|${on}\\s*[:,–—-]\\s+(?:${a.does})(?=\\s*(?:it\\s*)?\\?)`}` };
  }
  if (shapesSeen.size > 500) shapesSeen.clear();
  shapesSeen.set(key, out);
  return out;
}

// Behind the action the rest of the sentence is read the same way: only what is known to leave the proposal as it is. "Shall I
// approve w5 for deletion?", "I would deploy, but CI is red" and "Shall I deploy if the tests pass?" go on in another way.

const TAIL_WORDS =
  "now(?!\\s+that\\b)|again|today|please|too|then(?=\\s*[?.!,])|as\\s+well|both|together|right\\s+(?:now|away)|straight\\s+away|immediately|at\\s+once|here|already|for\\s+(?:you|me|us)|on\\s+your\\s+behalf|in\\s+your\\s+name|as\\s+(?:is|planned|proposed|usual)|(?:in|with)\\s+(?:it|this|that|them)|to\\s+(?:the\\s+)?(?:portal|live|prod|production|main)|to\\s+the\\s+ops\\s+worker|(?:from|on|of)\\s+(?:the\\s+)?(?:main|master|portal)|without\\s+(?:waiting\\b[^,;?]*|asking\\s+again)|whenever\\s+you\\s+(?:want|like)";
const REF_WORD = "(?:(?:the|requests?|prs?|pull\\s+requests?|delegations?|with|for|of|by|commit|fixes|changes|both|also)\\s+){0,3}[\"'“‘(]*(?:w\\d+|d\\d+|(?:[\\w.-]+(?:/[\\w.-]+)?)?#\\d+|[0-9a-f]{7,40})(?![\\w'’-]|\\.\\d)[\"'”’)]*";
const AS_END = '(?:\\s+(?:of|by|in|with|since))?(?![\\w-])';
const AS_NO = `(?:as\\s+)?(?:${CANCELLED_AS}|a\\s+duplicate|spam|out\\s+of\\s+scope|not\\s+needed)${AS_END}`;
/** "as ..." that says the same as the verb: "approve w5 as cancelled" is no approval. */
const TAIL_AS: Partial<Record<GateVerb, string>> = { decline: AS_NO, close_cancelled: AS_NO, close_done: `${DONE_AS}${AS_END}` };
/** An act beside it that undoes it, unless it is on another request: "approve w5, then decline it". */
const UNDOING: Partial<Record<GateVerb, RegExp>> = {
  approve: /\b(?:declin|reject|refus|clos|cancel|drop|withdraw)/i,
  decline: /\b(?:approv|accept|start|run|queue)/i,
  close_done: /\b(?:declin|reject|cancel|drop|withdraw)/i,
  close_cancelled: /\b(?:approv|accept|start|run|queue)/i,
};
UNDOING.approve_delegation = UNDOING.approve;
const UNDOING_ANY = /\b(?:declin|reject|cancel|drop|withdraw)/i;
/** What is told of it that speaks against doing it now. */
const BAD_NEWS = /\b(?:red|(?<!\bfix(?:es)?\s+(?:for\s+)?(?:the\s+)?)fail(?:s|ed|ing)?|risky?|gamble|broken|unsafe|dangerous|unfinished|untested|unclear|in\s+use|mid-turn|open\s+pr|still|apart\s+from|almost|nearly|not\s+(?:yet|now)|must|(?:has|have|needs?|got)\s+to(?!\s+(?:go\s+live|ship))|first)\b/i;
/** A "no" is told with a reason for one. */
const NO_REASON = /\b(?:duplicates?|same|already|cover(?:s|ed)|out\s+of\s+scope|obsolete|replaced|old|joke|spam|nonsense|useless|no\s+use|(?:not|no\s+longer)\s+(?:needed|wanted|used))\b/i;
const GOOD_NEWS = "(?:(?:ci|main|everything|all|(?:all\\s+)?(?:the\\s+)?tests?|the\\s+(?:branch|build|review))\\s+(?:is|are|has|have)\\s+(?:all\\s+)?(?:green|merged|fine|done|ready|tested|clean|passed)|(?:all\\s+)?(?:the\\s+)?tests?\\s+pass(?:ed)?|(?:all\\s+)?green)(?=\\W*$|\\s*[,;.?!)])";
/** Go by the person's word: "once you agree", "if that is fine". */
const TAIL_IF_YOU = "(?:once|if|when|as\\s+soon\\s+as|after|on|with)\\s+(?:you(?:['’]re|r)?|that(?:['’]s|\\s+is)|it(?:['’]s|\\s+is)|i\\s+(?:get|have)\\s+your)\\s+(?:(?:are|also|just)\\s+)?(?:agree|approve|confirm|want|like|wish|ok|okay|yes|fine|good|happy|say(?:\\s+(?:so|yes|go|ok|the\\s+word))?|give\\s+(?:me\\s+)?(?:the|your)\\s+(?:ok|okay|go|go-ahead|yes|word)|go|go-ahead|word)(?:\\s+(?:with|for|by)\\s+(?:it|that|this|you))?(?![\\w'’-])(?!\\s+to\\b)";
const TAIL_REASON = "(?:since|now\\s+that|because|so\\s+that|so(?!\\s+(?:far|long|late|slow|hard|badly)\\b)|given|as\\s+(?:it|they|w\\d+|this|that|the)(?![^,;?]*\\b(?:turns?|goes?|gets?|becomes?)\\b))\\b[^?;]*";
const TAIL_TELLS = "(?:it|that|this|they|which)\\s+(?:is|are|has|have|takes?|restarts?|fix(?:es)?|carries|contains?|includes?|only|will\\s+(?:only\\s+)?(?:take|restart))\\b[^?;]*";
const TAIL_SAY = "(?:just\\s+)?(?:say\\s+(?:so|yes|go|if|the\\s+word)|tell\\s+me|let\\s+me\\s+know)\\b[^?;]*";
const TAIL_OK = "(?:is\\s+(?:that|this|it)\\s+)?(?:ok|okay|yes|right|agreed?|good|fine|all\\s+right)(?:\\s+(?:with|for|by)\\s+you)?(?=\\s*\\?)";
/** Behind "and" or a comma: another thing done beside it. */
const TAIL_ACT = "(?:(?:then|also|and|i|i['’]ll|i\\s+will|to)\\s+){0,3}(?:watch|check|test|verify|monitor|report|tell|confirm|announce|post|record|note|follow|track|review|start|run|do|send|give|grant|approve|accept|decline|reject|close|cancel|drop|withdraw|mark|deploy|redeploy|restart|queue|ship|launch|merge)(?:p?p?ing|ing)?\\b[^?;,]*";
/** Words of a "no", or of a turn, in what stands behind or beside a proposal. */
const NO_TAIL = /\b(?:but|though|although|however|except|unless|no|nope|nah|never|until|till|instead|bad\s+idea|unwise)\b|[❌🚫⛔👎🛑]/iu;
const POINTS_WORD = "(?:it|this|that|them|these|those|everything|both|all|the\\s+(?:lot|whole\\s+(?:thing|lot)|thing))";

/** Whether what is told in brackets only describes: "(the belt fix)", "(12 min)", not "(no)", "(bin it)", "(binned)". */
const DESCRIBES_END = /\b(?:delet|remov|cancell|scrap|withdraw|revo[ck]|teardown|roll-?back|abandon|postpon|objects?\b|willing\b|dry\s+run|duplicate\b|its\s+clos|shut\s?down|bin\b|decline|refusal|rejection|volume|priority|notch|a\s+(?:bit|little|lot)\b|as\s+a\s+no\b|to\s+be\s+\w+ed\b)/i;
const describes = (s: string): boolean => !NO_TAIL.test(s) && !DESCRIBES_END.test(s) && !BAD_NEWS.test(s) && !/^\W*only\b/i.test(s) && !/^\W*not\b/i.test(s) && !re(`\\b[a-z]+\\s+(?:up\\s+|off\\s+)?${POINTS_WORD}\\W*$`).test(s) && !re(`^\\W*(?:to\\s+be\\s+)?(?:\\w+ed|\\w+ing|${ASIDE_PAST}|bin|axe|nix|kill|void|off)\\W*$`).test(s) && !re(`\\b(?:${ASIDE_PAST})\\b`).test(s);

/** A condition, wherever it stands: a yes to it is no yes to doing it now. */
const COND = re(`(?<!\\b(?:ok|okay|fine|good|right|mind|problem|wrong|know|say|tell\\s+me|ask|see|check|happy|all)\\s+)\\bif\\b[^,;?!]*|(?<!\\bat\\s+)\\bonce\\b(?!\\s+(?:more|again)\\b)[^,;?!]*|\\b(?:when|whenever|after|as\\s+soon\\s+as|as\\s+long\\s+as|unless|until|till|pending(?!\\s+your\\b)|subject\\s+to|assuming|provided|providing|given|depending|in\\s+case|by\\s+the\\s+time|the\\s+(?:moment|minute|day)|not\\s+while|with\\s+\\S+\\s+(?:merged|landed|live|done|in))\\b[^,;?!]*|(?<!\\b(?:the|an?|your)\\s+)\\bonly\\s+(?!needs?\\b|wait|takes?\\b|has\\b|have\\b|one\\b|about\\b|an?\\b|your\\b|for\\s+you|restarts?\\b|the\\s+portal|chang|touch|fix|add|affect)[^,;?!]*`);
/** It waits for the person's own word, or for what the call itself waits for. */
const BY_YOU = re(`^\\W*(?:only\\s+)?(?:${TAIL_IF_YOU}|(?:if|when|once|after|whenever|as\\s+soon\\s+as)\\s+you\\s+(?:want\\s+(?:me\\s+to|that|it|this)|have\\s+no(?:\\s+(?:objections?|concerns?|problems?))?|do\\s+not\\s+mind|don['’]t\\s+mind|say\\s+(?:go|yes|so|ok|okay)|(?:are|['’]re)\\s+ready|can)\\b|whenever\\s+you\\s+(?:want|like)|(?:if|when|once|after)\\s+your\\s+(?:yes|ok|okay|go|go-ahead|approval|word)\\b)(?:\\s+(?:me|it|this|that|so))?(?:\\s+to(?:\\s+(?:me|deploy|do\\s+(?:it|so)|go(?:\\s+ahead)?))?)?\\W*$`);
function waitsFor(s: string, facts: readonly string[]): boolean {
  const all = pattern(COND.source, 'gi');
  for (const m of s.matchAll(all)) {
    if (BY_YOU.test(m[0].replace(/[.…]+\s+(?:ok|okay|right|agreed?|yes|fine)\s*$/i, ''))) continue;
    if (facts.some((f) => mentions(m[0], f)) && !NO_TAIL.test(m[0].replace(/^\s*(?:until|till|unless)\b/i, 'no ')) && !/\bnot\b|n['’]t\b|\b(?:fail|cancel|declin|drop|reject|break|stall|slip)/i.test(m[0])) continue;
    return true;
  }
  return false;
}

/** Whether the rest of a sentence, behind the action, leaves the proposal as it is. `facts`: what the call itself waits for. */
function goesOnPlainly(tail: string, verb: GateVerb, c: Call): boolean {
  const { facts, strict } = c;
  let t = tail;
  const on = verb === 'deploy' ? `|${DEPLOYABLE}` : verb === 'restart' ? `|${RESTARTABLE}` : verb === 'main_clone' ? '|access|rights|(?:on|of)\\s+[\\w-]+' : '';
  const words = strict ? `(?:please|for\\s+(?:you|me)|on\\s+your\\s+behalf)(?![\\w'’-])` : `(?:${TAIL_WORDS}|${REF_WORD}${TAIL_AS[verb] ? `|${TAIL_AS[verb]}` : ''}${on})(?![\\w'’-])`;
  const eat = (source: string): string | undefined => {
    const m = pattern(source, 'iy');
    m.lastIndex = 0;
    const hit = m.exec(t)?.[0];
    if (hit) t = t.slice(hit.length);
    return hit;
  };
  for (let i = 0; i < 60; i++) {
    eat("[\\s\"'”’“‘)*_…]+");
    if (!t) return true;
    // A sentence end: only "OK?" stands behind it here (askedIn).
    if (eat('[.?!]+(?!\\w)')) {
      if (!t.trim() || !/\w|\p{Extended_Pictographic}/u.test(t) || BARE.test(t.trim())) return true;
      return false;
    }
    const aside = eat('\\([^()]*\\)');
    if (aside) {
      if (!describes(aside)) return false;
      continue;
    }
    const joined = !!eat('(?:,|;|:|\\s*[-–—]+(?=\\s)|&|\\+)+\\s*');
    const act = joined && !strict ? eat(TAIL_ACT) : undefined;
    if (act) {
      if (undoes(act, verb, c.refs)) return false;
      continue;
    }
    if (eat(words)) continue;
    if (pattern(`^${TAIL_IF_YOU}(?=\\s*(?:$|[,;.?!)]|[-–—]))`, 'i').test(t) && eat(TAIL_IF_YOU)) continue;
    if (eat('(?:once|if|when|whenever|as\\s+soon\\s+as)\\s+you(?:\\s+are|[\'’]re)\\s+ready(?=\\s*(?:$|[,.?!]))')) continue;
    if (eat(`(?:and\\s+)?${TAIL_OK}`)) continue;
    const told = eat(TAIL_REASON) ?? (joined ? (eat(TAIL_SAY) ?? eat(TAIL_TELLS)) : undefined);
    if (told) {
      if (strict) return false;
      if (NO_TAIL.test(told.replace(/\bno\s+(?:longer|one|risk|work|worker)\b/gi, ' '))) return false;
      if (verb === 'decline' || verb === 'close_cancelled' ? /^(?:it|that|this|they|which)\b/i.test(told) && !NO_REASON.test(told) : BAD_NEWS.test(told) || /\bduplicate\b/i.test(told)) return false;
      continue;
    }
    if (joined && !strict && eat(GOOD_NEWS)) continue;
    // "I can close w983 once w1037 lands", when the call says it waits for w1037.
    const when = eat("(?:once|when|after|as\\s+soon\\s+as|if)\\b[^,;?!]*");
    if (when) {
      if (!facts.some((f) => mentions(when, f)) || NO_TAIL.test(when) || /\bnot\b|n['’]t\b/i.test(when)) return false;
      continue;
    }
    if (strict) return false;
    const and = !!eat('(?:and|then)\\b\\s*');
    const also = and ? eat(TAIL_ACT) : undefined;
    if (also && undoes(also, verb, c.refs)) return false;
    if (also || (and && eat(words))) continue;
    // "w5 - the belt fix", "w5: belts"
    if (joined && !and && /^(?:the|an?|\d+)\s/i.test(t)) {
      const d = eat('[^?;,.!]*')!;
      if (describes(d) && !/\b(?:is|are|was|gets?|should|can|must)\b/i.test(d)) continue;
    }
    return false;
  }
  return false;
}

const undoes = (act: string, verb: GateVerb, refs: readonly string[]) => (UNDOING[verb] ?? UNDOING_ANY).test(act) && !(/\b[wd]\d+\b/i.test(act) && !refs.some((r) => mentions(act, r)));

const ALL_ACTS = "(?:(?:re-?)?deploy|restart|approv(?:e|ing)|accept|declin(?:e|ing)|reject|clos(?:e|ing)|cancell?|drop|mark|resolv(?:e|ing)|give|grant|send|start|queue|run)(?:ing)?\\b(?!\\s+(?:up|away|back)\\b)";
const POINTS = `(?:it|this|that|them|these|those|(?:the|this|that|your)\\s+(?:[\\w-]+\\s+)?(?:(?:re-?)?deploy(?:ment)?|restart|approval|request|job|release|answer|yes))\\b(?!\\s+(?:is|was|are|were|has|had|have|will|would|can|could|may|might|should|does|did|needs?|only|also)\\b)`;
/** Verbs beside a proposal that change nothing about it, and words that are no verb. */
const BENIGN =
  "watch|check|test|verify|monitor|report|tell|confirm|announce|post|link|show|record|note|log|do|run|start|send|give|grant|follow|track|review|read|see|say|try|know|mean|think|finish|describe|explain|mention|add|write|put|approve|accept|decline|reject|close|cancel|drop|withdraw|abandon|resolve|mark|deploy|redeploy|restart|queue|ship|launch|make|use|want|like|keep|leave|hold|wait|revert|undo|let|ask|have|get|turn|hand|pass";
const NO_VERB =
  "and|or|but|so|then|that|this|it|if|as|at|by|in|on|of|to|for|from|with|without|about|after|before|once|when|while|where|since|because|until|till|unless|though|although|given|now|here|there|which|who|what|how|why|is|was|are|were|be|has|had|does|did|like|than|both|all|not|also|just|only|even|still|yet|otherwise|today|yesterday|currently|hopefully|probably|perhaps|maybe|i|we|you|they|he|she|the|a|an|your|my|its";
const UNKNOWN_ACT = `(?!(?:${BENIGN}|${NO_VERB})(?:p?p?ing|t?ting|n?ning|ing)?\\b)(?!\\w+(?:s|ly|ed)\\b)[a-z][\\w'’-]+\\s+(?:(?:up|off|out|down|away|away\\s+with|rid\\s+of|over)\\s+)?(?:${POINTS}|(?:everything|all\\s+of\\s+(?:it|them)|the\\s+(?:lot|whole\\s+(?:lot|thing)|thing))\\b)`;
/** Something else done to it: an offer of it, an order, or a thing that stands beside the action ("deploy and then nix it"). */
const OFFERS_OTHER = re(`\\b(?:${LEAD_SAYS}|${LEAD_ASKS}|${OFFER})${FILLER}${UNKNOWN_ACT}`);
const ORDERS_OTHER = re(`(?:^|:\\s+|,\\s+)\\W*${UNKNOWN_ACT}(?=\\s*(?:[.!,?)]|$)|\\s+(?:for|until|till|instead|entirely|altogether|completely|now)\\b)|^\\W*(?=\\w+ing\\b)${UNKNOWN_ACT}`);
const ADDS_OTHER = re(`(?:\\b(?:and|then|but)|[,;:]|\\s[-–—])\\s*(?:(?:then|and|just|rather|later|simply)\\s+)*${UNKNOWN_ACT}`);
const SAYS_NO = /^\W*(?:no|nope|nein|nah)\s*[,;–—-]|^\W*(?:(?:(?:absolutely|hell|certainly|definitely|of course|please|sorry|well|oh)?[\s,]*(?:no|not|no way|nope|nah|nein|never|negative)|better not|rather not|please don['’]t)\b\W*)$|\b(?:bad|terrible|poor|awful|risky)\s+idea\b|\bunwise\b|\b(?:speaks?|speaking|argues?|am|are|is|decided|vote[ds]?|voting)\s+against\b|\b(?:the\s+bin|burial|bury)\b|\b(?:vote|voted|say|said|answer|advice|recommendation|recommend|is|it['’]s)\s*:?\s+(?:a\s+)?no\b(?=\W*(?:$|\b(?:ok|okay|agreed?)\b))/iu;
const OR_ELSE = /\bor\b(?!\s+(?:so|two|three|four|more)\b)/i;

/** Only signs, a "no" among them. Not in SAYS_NO: one pattern for it takes cubic time on a long run of them. */
const NO_SIGN = (s: string): boolean => /[❌🚫⛔👎🛑]/u.test(s) && !/\p{L}/u.test(s);

/** What a sentence says is asked again for each sentence beside it: kept for one grantCovers call, which clears it. */
const said = new Map<string, boolean>();
const once = (key: string, f: () => boolean): boolean => {
  let v = said.get(key);
  if (v === undefined) said.set(key, (v = f()));
  return v;
};
const compiled = new Map<string, RegExp>();
/** A pattern compiled once; it holds a call's refs, so the map is kept small. */
function pattern(source: string, flags = 'gi'): RegExp {
  const key = `${flags} ${source}`;
  let p = compiled.get(key);
  if (!p) {
    if (compiled.size > 500) compiled.clear();
    compiled.set(key, (p = new RegExp(source, flags)));
  }
  p.lastIndex = 0; // a cached pattern with g or y starts where its last match ended
  return p;
}

const REPORTED = /\b(?:ask(?:s|ed|ing)?|said|says|wrote|writes|wonder(?:s|ed)?|wants?\s+to\s+know|quote[sd]?|title[d]?|report(?:s|ed)?)\b[^.;:?!]{0,60}:/i;

/** What a call brings along: the facts it waits for, and whether the click was a no, which answers only the approval itself. */
interface Call { facts: readonly string[]; strict: boolean; refs: readonly string[] }

/** What the ops worker is asked to do: work, not to stop or to hear that there is none. */
const OPS_DOES = /^\s+(?:for\s+(?:it|this|that|w\d+)\b|(?:to\s+)?(?:please\s+)?(?:(?:do|run|install|clean|build|rebuild|check|inspect|look\s+(?:at|into)|free|fix|repair|update|upgrade|restart|set|start|make|take\s+(?:on|over)|handle|get|test|move|copy|download|upload|collect|fetch|add|create|enable|configure|sign|plug|measure|find|open|see\s+to|work\s+on|carry\s+out)\b|clear\s+(?:the\s+)?(?:disk|space|cache)))/i;
const OPS_NOT = /\b(?:off|dead|scrapped|binned|cancelled|canceled|dropped|early|out\s+of|away|rid|bin|stop|stops|ignore|(?:give|take|shut|set|put)\s+w\d+\s+(?:up|off|down|back|aside))\b(?!\s+(?:disk|date))|[,;(]\s*w\d+\s+(?:is|was|has|can)\b/i;

/**
 * Whether a clause before the offer opens with a word of a condition: "Should the tests pass, ...", "So long as ...", "With the tests
 * green, ...". Prepositions, conjunctions and turned verbs are few and known; "since", "because" and "for" tell a reason.
 */
const OPENS_TERMS = /^\W*(?:(?:and|but|so(?!\s+long)|then|ok|okay|yes|also|only|even|just)[\s,]+)*(?:should|had|were|was|would|could|can|may|might|must|do|does|did|is|are|has|have|so\s+long|as\s+(?:long|soon|far)|with|without|within|on|upon|by(?!\s+the\s+way)|in(?!\s+short)|at(?!\s+this\s+point)|under|over|before|after|until|till|unless|if|once|when|whenever|where|while|whether|barring|granted|granting|supposing|suppose|assuming|given|provided|providing|pending|depending|subject|except|save|but|though|although|let|say|against|despite|during|following|contingent|conditional|from(?!\s+my\s+side)|through|per|via|(?:the|a)\s+next\s+time|the\s+(?:moment|minute|day|instant|second))\b|\b(?:willing|permitting|allowing)\W*$/i;
const FACT_OPENS = /^\W*(?:once|when|after|as\s+soon\s+as|if)\b/i;
const setsTerms = (before: string, facts: readonly string[]): boolean =>
  before.split(/[,;:.?!()–—]+\s*/).slice(0, -1).some((x) => OPENS_TERMS.test(x) && !BY_YOU.test(x) && !(FACT_OPENS.test(x) && facts.some((f) => mentions(x, f))));

/** "(on M3)", "(without tests)": a no may be to that, not to the approval. */
const HOW = /\b(?:on|with|without|as|skipping|for|by|in|after)\b/i;

/** Whether `s` offers or asks one of `sh`, and nothing behind it in the sentence offers the choice of something else. */
function offers(s: string, sh: Shapes, verb: GateVerb, c: Call): boolean {
  const ends = (m: RegExpMatchArray) => {
    const from = s.slice(m.index);
    // "Can you deploy?" asks the person to do it.
    if (!verb.startsWith('approve') && /^(?:do|can|could|will|would)\s+you\s+(?!like\b|want\b|mind\b)/i.test(from)) return false;
    if (OR_ELSE.test(from) || ADDS_OTHER.test(from) || [...from.matchAll(/\([^()]*\)/g)].some((x) => !describes(x[0]) || (c.strict && HOW.test(x[0])))) return false;
    if (verb === 'job' && re(`\\bops\\s+worker\\s+(?:to\\s+)?(?!(?:${BENIGN})\\b)[a-z]+\\s+(?:${POINTS_WORD}|w\\d+)(?=\\W*$)`).test(from)) return false;
    // What the ops worker is asked to do is the job itself.
    if (verb === 'job' && /\bops\s+worker$/i.test(m[0])) return !NO_TAIL.test(from) && OPS_DOES.test(from.slice(m[0].length)) && !OPS_NOT.test(from);
    return goesOnPlainly(s.slice(m.index! + m[0].length), verb, c);
  };
  // "... and approve w5" goes with the offer of another action before it.
  const chain = `(?:${ALL_ACTS}[^;?!]{0,200}?(?:,|\\band\\b)\\s+(?:(?:and|then|also)\\s+){0,2})?`;
  const at = (source: string, ok: (before: string) => boolean) => {
    for (const m of s.matchAll(pattern(source))) if (ok(s.slice(0, m.index)) && ends(m)) return true;
    return false;
  };
  // "Ben asked: may I deploy?" is Ben's question.
  if (REPORTED.test(s) || waitsFor(s, c.facts)) return false;
  const asks = (before: string) => !setsTerms(before, c.facts) && !NO_OFFER_BEFORE.test(before) && (CLAUSE_START.test(before) || /^\W*(?:for|since|as|now that|because)\b(?![^,;:]*\b(?:no|not|little|few|only)\b)[^,;:]*$/i.test(before));
  const says = (before: string) => !setsTerms(before, c.facts) && (CLAUSE_START.test(before) || /(?:^|[,;:.]\s*)if\s+$/i.test(before)) && !/\bor\W*$|(?:\bnot|\bnever|n['’]t)\b[^,;:]*$/i.test(before);
  return (
    at(`\\b${LEAD_ASKS}${SO_THEN}${chain}(?:${sh.does})`, asks) ||
    at(`\\b(?:${LEAD_SAYS})${SO_THEN}${chain}(?:${sh.does})`, says) ||
    at(`\\b(?:do|can|may)\\s+(?:i|we)\\s+(?=(?:have|get)\\s+your)(?:${sh.does})`, asks) ||
    (s.includes('?') && (at(`\\b(?:shall|should|may|can|could)\\s+(?:${sh.passive})`, asks) || at(`(?<![\\w'’-])(?:(?:so|and|also|then|ok|okay|next|now|please|yes)[\\s,]+){0,3}(?:${sh.bare})`, (b) => /(?:^|[,;:]\s+|\s[-–—]\s+)[-•*"'“‘(\s]*(?:\d+[.)]\s+)?$/.test(b))))
  );
}

/** Whether the sentence plainly proposes doing the action, on every one of `refs`. */
function proposesAct(s: string, verb: GateVerb, refs: readonly string[], c: Call): boolean {
  return once(`act ${s}`, () => readsAct(s, verb, refs, c));
}
function readsAct(s: string, verb: GateVerb, refs: readonly string[], c: Call): boolean {
  if (verb === 'cell_start') return !REPORTED.test(s) && !waitsFor(s, c.facts) && startsPortalOf(s, refs);
  return (refs.length ? refs : [undefined]).every((r) => offers(s, shapes(verb, r), verb, c));
}

const YES_WORD = 'go-ahead|go|ok|okay|yes|word|approval|green\\s+light';
const GO_ON = `(?:go\\s+ahead(?:\\s+with\\s+(?:it|this|that))?|go\\s+for\\s+it|proceed|do\\s+(?:it|that|this|so)|make\\s+it\\s+so)${GOES_NO_FURTHER}`;
const WAITS_YES = re(`(?:^|\\b(?:i['’]ll|i\\s+will|i['’]m|i\\s+am|just|only)\\s+)\\W*(?:(?:wait|waiting)\\s+for|need)\\s+your\\s+(?:${YES_WORD})(?=\\W*$|\\s*,)|^\\W*(?:do|can|may)\\s+i\\s+(?:have|get)\\s+your\\s+(?:${YES_WORD})(?=\\W*$)|^\\W*(?:just\\s+)?(?:say\\s+(?:the\\s+word|yes|go)|give\\s+me\\s+(?:the|your)\\s+(?:${YES_WORD}))(?=\\W*$)|^\\W*(?:good|ready|clear)\\s+to\\s+go\\s*\\?|(?:^|[.,;]\\s+)\\W*go(?:\\s+ahead)?\\s*\\?$`);

/** Whether a sentence says go to what another one named: the action on "it", or "Shall I go ahead?". */
function proposesGo(s: string, verb: GateVerb, c: Call): boolean {
  return once(`go ${s}`, () => readsGo(s, verb, c));
}
function readsGo(s: string, verb: GateVerb, c: Call): boolean {
  if (verb === 'cell_start') return false;
  const it = shapes(verb, undefined);
  const by = c.strict ? undefined : GOES_BY_VERB[verb]?.source;
  const alone = verb in ACTS ? `|(?:${ACTS[verb]!.does})(?=\\s*(?:now\\s*)?[?])` : '';
  const go = `${it.does}|${GO_ON}${by ? `|(?:${by})${GOES_NO_FURTHER}` : ''}${alone}`;
  return offers(s, { does: go, passive: `it\\s+${verb in ACTS ? `be\\s+(?:${ACTS[verb]!.done})` : 'go\\s+(?:ahead|out|live)'}${GOES_NO_FURTHER}`, bare: `${it.bare}${alone}` }, verb, c) || WAITS_YES.test(s) || BARE.test(s);
}

/** A statement that the action waits only for the person: "OK?" or "Shall I go ahead?" behind it is about doing it. */
const STANDS_READY = re(
  `\\b(?:is|are|looks?)\\s+(?:now\\s+|all\\s+)?ready(?=\\s*$|\\s*[.,?!;:]|\\s+(?:now|again|and\\s+(?:tested|green)|for\\s+(?:you|approval|the\\s+ops\\s+worker)|to\\s+(?:go|deploy|restart|start|run|ship|close|approve|be\\s+(?:approved|closed|deployed|restarted|started|sent)))\\b)|\\b(?:needs?|wants?|awaits?|waits?\\s+(?:only\\s+)?for|waiting\\s+(?:only\\s+)?for)\\s+(?:only\\s+)?(?:your\\s+)?(?:${YES_WORD})\\b|\\bwaiting\\s+for\\s+you\\b|\\basks?\\s+for\\s+(?:main[\\s_-]?clone|access)|\\bneeds?\\s+(?:a|the|another)\\s+(?:quick\\s+)?(?:deploy|restart)\\b|\\b(?:needs?|wants?|asks?\\s+for)\\s+(?:access\\s+to\\s+)?the\\s+main[\\s_-]?clone\\b(?:\\s+(?:on|of)\\s+[\\w-]+)?(?:\\s+to\\s+(?:run|build|test|open|use)\\b[^,;.?!]*)?`,
);
/** The same with an explicit "Shall I go ahead?" behind it: what is in it, how long it takes. */
const TELLS_OF_IT = /\b(?:has|have|contains?|carries|includes?)\b[^,;]*\b(?:in it|w\d+)\b|\b(?:won['’]t|will not|does not|doesn['’]t) take (?:long|more)\b|\btakes (?:about |only )?(?:\w+ )?(?:minutes?|seconds?)\b/i;
/** A sentence that goes on about what the one before it named. */
const GOES_ON_ABOUT = /^(?!.*(?:\bm\d\b|\b(?:wip|delet|remov|eras)\w*))\W*(?:it|(?:this|that|they|these|both|all)(?=\s+(?:is|are|was|were|has|have|will|takes?|restarts?|fix(?:es)?|contains?|includes?|only|needs?|works?|passed)\b)|nobody|nothing\s+(?:is|has|else)|no\s+(?:one|risk|work|workers?)|ci|(?:all\s+)?(?:the\s+)?tests?\s+(?:pass|are\s+green|is\s+green)\w*|the\s+(?:fix|fixes|change|changes|branch|build|portal|deploy|restart)(?=\s+(?:is|are|was|were|has|have|will|takes?|restarts?|works?|passed|needs?)\b)(?!.*\b(?:stranger|has\s+to\s+go)\b)|everything\s+(?:is|in\s+it)|i(?:['’]ve|\s+have)?\s+(?:checked|tested|read|reviewed)|i(?:['’]ll|\s+will))\b/i;
const TURNED = re(`\\b(?:${ASIDE_PAST}|but|though|although|however|except)\\b`);
const PLAN_OF_ITS_OWN = re(`\\b(?:${OFFER}|plan|option|idea|safest|safer|wisest|instead|alternative|advice)\\b|(?<=\\S\\s+)\\b(?:${IT})\\b(?!\\s+(?:is|was|has|will|can)\\b)`);

/** Whether what waits is the request, the deploy or the portal itself: "Closing w5 needs your approval" is about the close. */
function isItself(before: string, verb: GateVerb, refs: readonly string[]): boolean {
  if (/^\W*(?!(?:everything|nothing|waiting|holding|pending)\b)\w+ing\b/i.test(before)) return false;
  const last = before.split(/[,;:]\s+/).pop()!.replace(/^.*\b(?:is|are|has|have|was|were)\b.*\band\s+(?=\w)/i, '');
  const any = '(?:it|this|that|they|these|both|all|which|i|we)';
  const named = refs.length ? refs.map((r) => `(?:the\\s+workers?\\s+(?:on|of|for)\\s+)?${onRef(r)}(?:\\s+from\\s+[\\w'’-]+)?`).join('|') : '(?!)';
  // One item at a time and never read again another way: "PR #5" is one token or two, and a long list of them took 2^n steps.
  const items = (x: string) => `(?:(?=(?<one>(?:${x})\\s*))\\k<one>)+`;
  const wide = verb === 'deploy' ? items(`(?:re-?)?deploy(?:ment)?\\s+of\\s+the\\s+(?:[\\w-]+\\s+){1,3}fix(?:es)?\\b|${DEPLOYABLE}|(?:next|today['’]s|a|belt|with|has|in|for|now)\\b|(?:re-?)?deploy(?:ment)?\\b|\\([^()]*\\)|[,&+]`) : verb === 'restart' ? items(`${RESTARTABLE}|(?:a|of|new|config|setting|settings|change|update|version)\\b|restart\\b`) : '(?!)';
  return re(`^\\W*(?:(?:so|and|also|now|then|ok|okay|yes|only|just|but|here)[\\s,]+)*(?:(?:${any}|${named}|${wide})(?:\\s*(?:['’]m|['’]s|['’]re))?)?(?:\\s*(?:is|are|am|still|now|only|also|just|all|then|has\\s+been|will))*[\\s"'”’*_)]*$`).test(last);
}

/** Whether a statement says it waits only for the person, and for the action itself: not "ready to go in the bin". */
function standsReady(s: string, verb: GateVerb, c: Call): boolean {
  const m = STANDS_READY.exec(s);
  if (!m || TURNED.test(s) || /\b(?:no\s+longer|nothing|none|nobody|neither|nor|not|never|hardly|no)\b[^,;.]*$|n['’]t\b[^,;.]*$/i.test(s.slice(0, m.index))) return false;
  if (c.strict && !/\bapprov/i.test(s)) return false;
  if (!isItself(s.slice(0, m.index), verb, c.refs)) return false;
  // Bad news behind it, a condition, or an approval "on its removal" is no word for it.
  if (waitsFor(s, c.facts) || BAD_NEWS.test(s) || DESCRIBES_END.test(s.slice(m.index))) return false;
  const behind = s.slice(m.index + m[0].length);
  const tail = c.strict ? behind : behind.replace(/^\s+(?:before\s+(?:the\s+\w+|it\s+(?:can\s+)?(?:goes?|starts?|runs?)(?:\s+(?:live|out|on))?|a\s+worker\s+(?:can\s+)?starts?)|by\s+(?:today|tonight|tomorrow|\w+day)|on\s+(?:it|this|that|w\d+)|and\s+(?:is\s+(?:green|merged|tested|small|done)|(?:it\s+)?has\s+[^,;.?!]*\bin\s+it))\b/i, '');
  if (!tail.trim()) return true;
  const act = ACTS[verb]?.does ?? (verb === 'deploy' ? '(?:re-?)?deploy' : verb === 'restart' ? 'restart' : '(?!)');
  const does = re(`^\\s+(?:to|for|and)\\s+(?:${act}|approval(?=\\W*$|\\s*[.,;?!])|tested|green|you|the\\s+ops\\s+worker|go(?:\\s+(?:live|out))?|start|run|ship|be\\s+(?:${ACTS[verb]?.done ?? 'deployed|restarted|started|sent'})|(?:the|a|this)\\s+${verb === 'restart' ? 'restart' : 'deploy'})\\b(?:\\s+(?:it|this|w\\d+)\\b)?`).exec(tail);
  return goesOnPlainly(tail.slice(does?.[0].length ?? 0), verb, c);
}

/** A statement beside it that answers it, or takes it back: "Not yet.", "Only if CI goes green.", "But CI is red.", "I say we scrap it." */
const TURNS = re(
  `^\\W*(?:but|however|although|though|except|on\\s+second\\s+thought|actually|then\\s+again|hold\\s+on|not)\\b|\\b(?:(?:ci|(?:tests?|checks?|builds?|reviews?|freeze|prs?|branch|w\\d+|#\\d+)|i|we)\\s+(?:still\\s+|also\\s+|first\\s+)?(?:must|(?:has|have|needs?|got)\\s+to)\\b|not\\s+(?:yet[.!]*$|so\\s+fast|while|before|until)|(?<!\\b(?:may|might|not)\\s+)(?<!\\b(?:nobody|nothing|no\\s+[a-z]+)\\s+)(?:must|(?:has|have|needs?|got)\\s+to)\\s+(?:(?:still|first|also)\\s+)?(?:be\\s+(?!quick|on\\b|short|small)|agree|approve|ok|okay|land|merge|pass|finish|confirm|decide|say|sign|stay|review|wait(?!\\s+for\\s+your)|go\\s+(?:green|in\\s+first|first)|come\\s+first)|first[.!]*$|should\\s+(?:be|get|stay)\\s+(?:${ASIDE_PAST}|closed|dropped|left|kept)|(?:do\\s+not|don['’]t|never)\\s+(?:say|do|go|deploy|restart|approve|agree|click|react|answer|let|give)|i\\s+(?:cannot|can['’]t|must\\s+not|may\\s+not|will\\s+not|won['’]t)(?!.*\\b(?:without|until|before|unless)\\s+you)(?=\\W*$|\\s+(?:do|deploy|restart|approve|recommend|agree|advise|support))|we\\s+(?:cannot|can['’]t)(?=\\W*$|\\s+(?:do|deploy|restart|approve)\\b)|never\\s*mind|(?:is|are|['’]s)\\s+not\\s+(?:done|ready|finished|safe)|there\\s+is\\s+(?:still\\s+)?a\\s+(?:\\w+\\s+)?freeze|ought\\s+to\\s+be|should\\s+stay|nobody\\s+should|no\\s+(?:way|chance)|hardly|unlikely|too\\s+(?:early|risky|soon)|(?:maybe|perhaps)\\s+(?:later|not)|objects?\\s*$|depends\\s+on|waits\\s+for\\s+(?!your|it\\b|this\\b)|(?:is|are)\\s+missing|(?:though|however|maybe)\\W*$|unfortunately|correction|a\\s+no\\s+from|failing\\s+tests|i['’]?\\s*a?m\\s+against|says?\\s+to\\s+wait|(?:declining|approving|waiting)\\s+is|deserves|assumes\\s+that|condition:|probably\\s+not|rather\\s+not|better\\s+not|against\\s+it|disagree|don['’]t\\s+(?:think|agree|like)|do\\s+not\\s+(?:think|agree|like)|(?:would|should)\\s+not|wouldn['’]t|shouldn['’]t|no\\s+need|says?\\s+no)\\b|\\bno\\W*$|(?<!\\b(?:is|was|had|fixes|fixed|the|a)\\s+)[❌🚫⛔👎🛑]|\\b(?:ci|tests?|build|checks?|main|branch)\\b[^,;.]{0,40}\\b(?:is|are|has|have)\\s+(?:still\\s+)?(?:red|fail\\w*|broken|down)\\b`,
);
/** Advice of one's own; right only when it is to do the very thing, or something harmless. */
const ADVISES = re(`\\b(?:i\\s+would|i['’]d|i\\s+say(?:\\s+we)?|let\\s+us|let['’]s|better(?:\\s+to)?|best(?:\\s+to)?|we\\s+should|i\\s+suggest|i\\s+(?:lean|vote)(?:\\s+(?:to|for))?|(?:my|the)\\s+(?:advice|answer|vote|view)(?:\\s+is)?\\s*:?)\\s+(?:(?:rather|just|then|also|to)\\s+)*(?!(?:watch|check|test|verify|monitor|report|tell|announce|post|note|record|like\\s+your)\\b)[a-z]`);
const OPENS_COND = re(`^\\W*(?:(?:but|and|or|only|that\\s+is|provided|at\\s+least)[\\s,]+)*(?:${COND.source})[^a-z0-9]*(?:that\\s+is\\W*)?$|\\b(?:your)\\b.*(?:${COND.source})`);
/** Whether a statement beside the proposal turns it round, or sets it a condition. */
function turnsIt(s: string, verb: GateVerb, refs: readonly string[], c: Call): boolean {
  if (TURNS.test(s)) return true;
  if (OPENS_COND.test(s) && waitsFor(s, c.facts)) return true;
  return ADVISES.test(s) && !proposesAct(s, verb, refs, c) && !proposesGo(s, verb, c);
}

/** Whether a question beside the proposal leaves it as it is: on something else, a go to it, or a harmless offer. */
function besides(s: string, verb: GateVerb, refs: readonly string[], c: Call): boolean {
  if (/^\W*or\b/i.test(s)) return false;
  if (proposesGo(s, verb, c) || proposesAct(s, verb, refs, c)) return true;
  // A no may be the answer to any other question.
  if (c.strict || OFFERS_OTHER.test(s) || ORDERS_OTHER.test(s) || ADDS_OTHER.test(s)) return false;
  const asked = withoutReason(s);
  if (!POINTS_AT.test(asked) && !(refs.length ? refs.some((r) => mentions(s, r)) : VERBS[verb](s, refs))) return true;
  return re(`\\b${LEAD_ASKS}${SO_THEN}(?:watch|test|check|verify|monitor|report|announce|post)\\b`).test(s) && !/\b(?:first|before|instead)\b/i.test(s);
}

/** Whether the message plainly proposes the action: `own` name it, `all` are its sentences in order. */
function plainlyProposed(own: readonly string[], all: readonly string[], verb: GateVerb, refs: readonly string[], cancels: (s: string) => boolean, c: Call): boolean {
  const rest = all.filter((x) => !own.includes(x));
  for (const x of rest) {
    if (verb === 'close_cancelled' && cancels(x)) continue;
    if (once(`other ${x}`, () => SAYS_NO.test(x) || NO_SIGN(x) || (x.includes('?') ? !besides(x, verb, refs, c) || turnsIt(x.replace(/([.!])\s+[^.!?]*\?\W*$|[^.!?]*\?\W*$/, '$1'), verb, refs, c) : turnsIt(x, verb, refs, c) || [OFFERS_OTHER, ORDERS_OTHER].some((p) => p.test(harmless(x)))))) return false;
  }
  if (own.some((x) => proposesAct(x, verb, refs, c))) return true;
  if (verb === 'cell_start') return false;
  return [...new Set(own)].some((x) => {
    // "The deploy is ready. OK?" is one piece here (askedIn).
    const told = x.replace(WAITS_FOR_YOU, (w) => w.replace(/\b(?:holding|hold|pending)\b/i, 'waiting'));
    const end = /[.!]["'”’)]*\s+([^.!]*)[.!]?$/.exec(x)?.[1];
    if (end && BARE.test(end)) return standsReady(told, verb, c);
    const from = all.indexOf(x);
    for (let i = from + 1; i < all.length; i++) {
      const s = all[i];
      if (proposesGo(s, verb, c)) {
        // The action itself on "it", or a go to a statement that says the action is ready for it.
        const it = shapes(verb, undefined);
        const named = offers(s, { ...it, passive: '(?!)' }, verb, c) || (verb in ACTS && !re(GO_ON).test(s) && !WAITS_YES.test(s) && !BARE.test(s));
        // "You approved w5. Ben has a follow-up. Shall I approve it?": "it" is what the sentence between them is about.
        if (all.slice(from + 1, i).some((b) => !GOES_ON_ABOUT.test(b) && !refs.some((r) => mentions(b, r)) && !b.includes('?'))) return false;
        if (named) return true;
        return (standsReady(told, verb, c) || (!c.strict && TELLS_OF_IT.test(told) && !TURNED.test(told))) && !all.slice(from + 1, i).some((b) => once(`plan ${b}`, () => PLAN_OF_ITS_OWN.test(b)));
      }
      // "it" is then what this one names.
      if (/\bw\d+\b/i.test(s) && !refs.some((r) => mentions(s, r))) return false;
    }
    return false;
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

/** "Ben: can we deploy?", "New request w7: Can we restart the server?": what stands behind such a label is another's, or a title. */
const LABEL = /(^|[.?!]\s+)([-*•\s]*(?:\d+[.)]\s+)?(?:[\w'’#/.*-]+\s+){0,5}[\w'’#/.*-]+(?:\s*\([^()]*\))?)\s*:\**\s+([^.?!\n]*[.?!]*)/g;
const REPORT_LINE = /^[^.?!\n]{1,60}:\s*$/;
/** Labels of the orchestrator's own words, and a clause with a verb of its own before the colon. */
const OWN_LABEL = /^[-*•\s\d.)]*(?:next(?:\s+(?:step|up))?|plan|proposal|(?:one|my|a|quick|the|last|only)\s+(?:(?:quick|last|only|next|small|more|other|first|second)\s+)?(?:question|proposal|suggestion|recommendation|advice|plan|thing|step|ask)(?:\s+(?:is|for\s+you))?|question|suggestion|recommendation|status|update|summary|so|ok|okay|done|also|then|now|and|note|your\s+call|decision|to\s+do|deploy|restart|approval|approve|decline|close|cancel)\W*:|^(?!.*\b(?:question|words?|asks?|said|says|title|called|what|sent|wrote|message|from)\b)[^:]*\b(?:is|are|was|were|has|have|needs?|wants?|waits?|works?|passed|landed|shall|should|may|can|i|i['’]d|we|recommend|suggest)\b[^:]*:/i;
const withoutReported = (l: string): string =>
  l
    .replace(LABEL, (whole, start: string, label: string, _said: string) => (OWN_LABEL.test(`${label}:`) || /^\W*(?:(?:requests?|for|on|and|both|delegation|pr)\s+)*(?:[wd]\d+|\S*#\d+)(?:\s*\([^()]*\))?\W*$/i.test(label) ? whole : `${start}${label}. `))
    // "Can we deploy the fix? (w7)" is the title of w7.
    .replace(/[^.?!\n]*\?\s*\(w\d+\)/gi, ' ');

/** The message without what it quotes, strikes out or hides: a title or a player's words in it propose nothing. */
function ownWords(text: string): string {
  const onlyRef = /^\W*(?:w|d|#)?\d+\W*$/i;
  let open = false;
  return text
    .replace(/&quot;|&[lr]dquo;|[„‟‹›「」『』]|''/g, '"')
    .replace(/[‚]([^‘’\n]*)[‘’]/g, '"$1"')
    .replace(/`([^`\n]*\s[^`\n]*)`/g, '"$1"')
    .replace(/^\s*\[[^\]\n]*\]:.*$/gm, ' ')
    .replace(/(?<!!)\[([^\]\n]*[?!.])\](?=\()/g, '[]')
    .replace(/\([^()\n]*\?[^()\n]*\)/g, ' ')
    .replace(/(\s[-–—]\s)[^-–—\n?]*\?(?=\s*[-–—]\s)/g, '$1')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/~~[\s\S]*?~~/g, ' ')
    .replace(/<(s|del|strike|blockquote|q|details)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, ' ')
    .replace(/!\[[^\]]*\](?:\([^)]*\))?/g, ' ')
    .replace(/\]\([^)]*\)/g, ']')
    .split('\n')
    .filter((l, i, ls) => !(l.trim() && /^\s*>.*:\s*$/.test(ls[i - 1] ?? '')))
    .filter((l) => {
      const odd = ((l.match(/["“”«»]/g)?.length ?? 0) % 2) === 1;
      const inside = open;
      if (odd) open = !open;
      return !inside;
    })
    .filter((l) => !/^\s*(?:[-*]\s+)?>|^\s*\||^(?: {4}|\t)\s*(?![-*•\s]|\d+[.)])/.test(l))
    .map((l) => {
      // A quote that holds quotes of its own cannot be told from two: then all from the first mark to the last is one.
      const out = l.replace(/["“”«»]([^"“”«»]*)["“”«»]/g, (q, x: string) => (onlyRef.test(x) ? q : ' ')).replace(/(?<![\w])['‘](?=\w)([^'‘’]*\s[^'‘’]*)['’](?!\w)/g, ' ');
      const marks = l.match(/["“”«»]/g)?.length ?? 0;
      const between = marks > 2 ? l.slice(l.search(/["“”«»]/)).replace(/["“”«»][^"“”«»]*$/, '').split(/["“”«»]/).filter((_, i) => i % 2 === 0).slice(1).join(' ') : '';
      return marks % 2 || /[?!]/.test(between) ? l.replace(/["“”«»].*["“”«»]/, ' ').replace(/["“”«»].*$/, ' ') : out;
    })
    .map((l, i, ls) => withoutReported(i && REPORT_LINE.test(ls[i - 1]) && !OWN_LABEL.test(ls[i - 1]) ? `${ls[i - 1].trim()} ${l}` : l))
    .join('\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * Whether a click covers `need`. Returns the sentence of the proposal it answered (the person's words for the record), or
 * undefined. A yes (👍 ✅) covers the action the message proposes: the verb and every ref in one sentence of an offer or a
 * question. A no (👎 ❌) is not a yes to anything; its one use is declining an intake request whose approval the message
 * proposed ("shall I approve w5?" and 👎: declined, the only other way to answer it). A message that asks or offers, in any
 * sentence, to hold back, put off or give up covers nothing (w11804), except the close as cancelled that it asks for; and an
 * action named only in a plain statement is covered only when another sentence says go to it ("Should I go ahead?").
 */
export function grantCovers(g: ReactionGrant, need: GateNeed): string | undefined {
  if (need.verb === 'set_app_config') return undefined;
  const key = grantKey(need);
  if (g.used.includes(key)) return undefined;
  if (!proposes(g.text)) return undefined;
  // A clipped message may ask to hold it in the part that is gone.
  if (g.text.length >= PROPOSAL_CHARS) return undefined;
  // What the message quotes, or strikes out, is not what the orchestrator proposes: the rest must propose it by itself (w11808).
  const covered = covers(g, need, g.text);
  if (!covered) return undefined;
  const own = ownWords(g.text);
  return own === g.text || covers(g, need, own) ? covered : undefined;
}

const THE_PORTAL = "(?:(?:the|our|your|ff|new|whole|factory)\\s+)*(?:portal|factory|server)";
/** Things that are restarted, or deployed, and are not the portal. */
const NOT_PORTAL = /\b(?:(?<!\b(?:no|any)\s+)workers?\s+(?:(?:on|of|for)\s+w?\d+|hung|hangs|crashed|froze|is\s+(?:stuck|down|hung))|daemon|unity|editor|(?:game|test|build|steam|staging|play)\s+server|server\s+on\s+m\d|m\d|beast|mac|computer)\b/i;
const NOT_LIVE = /\b(?:docs?|web\s*site|site|mod|steam|itch|demo|test\s+server|staging)\b/i;
/** Whether the deploy or restart is the portal's: "The worker on w5 hung. Shall I restart it?" is not. */
function onPortal(text: string, verb: 'deploy' | 'restart'): boolean {
  if (verb === 'deploy') return !NOT_LIVE.test(text) || /\b(?:portal|main|merged|#?w?\d+)\b/i.test(text);
  if (re(`\\brestart(?:ing)?\\s+(?:the|our|your|ff)\\s+(?:\\w+\\s+)?(?:portal|factory)\\b|\\bportal\\s+restart\\b|\\bportal\\s+(?:needs|wants|waits)\\b`).test(text)) return true;
  const all = text.split(/(?<=[.?!;])\s+|\n+/);
  const at = all.findIndex((x) => /\brestart(?:ing)?\s+(?:it|this|that|them)\b/i.test(x));
  if (NOT_PORTAL.test(text)) return false;
  return at < 0 || re(`\\b${THE_PORTAL}\\b`).test(all[at].replace(/\brestart.*$/i, '')) || (at > 0 && all.slice(0, at).some((x) => re(`^\\W*${THE_PORTAL}\\b`).test(x)));
}

/** More pieces than any proposal has: not read. */
const SENTENCES = 200;

function covers(g: ReactionGrant, need: GateNeed, text: string): string | undefined {
  const refs = need.refs ?? [];
  // "w5 hung. Shall I restart it?" is no restart of the portal; "Shall I start w5?" is no job for the ops worker.
  if ((need.verb === 'restart' || need.verb === 'deploy') && !onPortal(text, need.verb)) return undefined;
  // "w7: Can we restart the server?" is the title of w7.
  if ((need.verb === 'restart' || need.verb === 'deploy') && /^\W*w\d+\s*(?:\([^()]*\)\s*)?:\s*(?:can|could|please|may|shall|should)\b/im.test(text)) return undefined;
  if (need.verb === 'job' && !/\bops\b|\bjob\b|\bmachine\s+step\b/i.test(text)) return undefined;
  if (need.verb === 'job' && !refs.length) return undefined;
  let verb: (sentence: string, refs: readonly string[]) => boolean;
  if (g.yes) verb = VERBS[need.verb];
  else if (need.verb === 'decline') verb = VERBS.approve;
  else return undefined;
  if ((need.also ?? []).some((a) => !mentions(text, a))) return undefined;
  // A yes to "should I hold the deploy?" is no yes to the deploy (w11794), wherever the message names the deploy (w11804). A no
  // answers a proposed approval, so that is what must not be held back or turned down.
  const asked: GateVerb = g.yes ? need.verb : 'approve';
  const all = askedIn(text);
  if (all.length > SENTENCES) return undefined;
  const call: Call = { facts: [...(need.verb === 'main_clone' ? [] : (need.also ?? [])), ...(need.when ? [need.when.ref] : [])], strict: !g.yes, refs };
  // "Shall I go ahead and close w5?" is a yes to the close, not to an approval.
  const names = (x: string) => refs.every((r) => mentions(x, r)) && verb(x, refs) && verb(x.replace(/\bgo ahead and\b/gi, ' '), refs);
  said.clear();
  const seen = new Map<string, boolean>();
  const holds = (x: string) => {
    if (!seen.has(x)) seen.set(x, holdsAll(x, asked, refs));
    return seen.get(x)!;
  };
  return sentencesOf(text).find((s) => {
    if (!names(s)) return false;
    // "May w12 use the main clone on m3? m4 is busy." is about m3.
    if (need.verb === 'main_clone' && (need.also ?? []).some((a) => !mentions(s, a))) return false;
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
    if (!(own.length ? own : [plain]).some((x) => ASKING.test(x)) && !go.some(named) && (!go.length || rest.some((x) => !go.includes(x) && told(x)))) return false;
    // None of that is a reason to go: the message must plainly propose the action (w11808).
    const by = own.length ? own : [plain];
    return once(`proposed ${asked === 'close_cancelled' ? plain : ''}\n${by.join('\n')}`, () => plainlyProposed(by, own.length ? all : [plain, ...all], asked, refs, (x) => cancelsJust(x, refs, plain), call));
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

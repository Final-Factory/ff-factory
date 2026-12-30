// What a person's answer to their orchestrator's card lets it do (w11794; docs/orchestrators.md, "An answer to a card is the
// person's own answer"). Nothing is guessed from the card's prose: an option says in its `allows` field, in one of a few fixed
// forms, what choosing it lets the orchestrator do, FF Factory writes that on the card in its own words (allowsLine, which
// shared/ask.ts puts in the option's description), and the answer covers exactly that call. Pure text rules, no server.
import { conditionName, parseCondition } from './conditional.ts';
import { asksToHold, HOLDS_BACK, mentions, putsOff, setsAside, type GateNeed } from './reactionGrant.ts';
import { VOICE_LINE } from './replies.ts';

/** The longest ops job a card may allow: the person reads it whole on the card. */
export const JOB_CHARS = 200;
export const ALLOWS_CHARS = JOB_CHARS + 10;
/** An option of a card that names such an action and yet allows none says so with this. */
export const ALLOWS_NOTHING = 'nothing';
export const ALLOWS_FORMS =
  '"deploy", "restart", "approve w5", "decline w5", "close_done w5", "close_cancelled w5" (each of these four also with " when pr_merged owner/repo#12", " when pr_closed owner/repo#12" or " when request_done w7"), "main_clone w5 <machine>", "cell_start <project id>" (with its memory_max behind it if you give one: "cell_start legal 2G"), "approve_delegation <id>", "set_app_config <key>" (or "set_app_config <key> <machine>"), or "job: <the exact ops worker message>"';

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
const WHAT: Record<string, string> = { approve: 'approve', decline: 'decline', close_done: 'close as done:', close_cancelled: 'cancel:' };

/** What an option's `allows` says, or why it says nothing FF Factory knows. */
export function parseAllows(raw: string): { need?: GateNeed; does: string } | { problem: string } {
  const s = flat(raw);
  const bad = { problem: `allows: "${s.slice(0, 80)}" is none of the known forms: ${ALLOWS_FORMS}, or "${ALLOWS_NOTHING}"` };
  // Only plain visible characters: what the person reads is what is compared.
  if (!s || /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u.test(s)) return bad;
  if (s === ALLOWS_NOTHING) return { does: '' };
  if (s === 'deploy') return { need: { verb: 'deploy' }, does: 'deploy the FF Factory portal' };
  if (s === 'restart') return { need: { verb: 'restart' }, does: 'restart the FF Factory portal' };
  const job = /^job: (.+)$/.exec(s)?.[1];
  if (job) return job.length > JOB_CHARS ? { problem: `allows: a job is at most ${JOB_CHARS} characters, since your person reads it whole; ask in their own turn for a longer one` } : { need: { verb: 'job', text: job }, does: `send the ops worker exactly this: "${job}"` };
  let m = /^(approve|decline|close_done|close_cancelled) (w\d+)(?: when (pr_merged|pr_closed|request_done) (\S+))?$/i.exec(s);
  if (m) {
    const [verb, ref] = [m[1]!.toLowerCase() as 'approve', m[2]!.toLowerCase()];
    if (!m[3]) return { need: { verb, refs: [ref] }, does: `${WHAT[verb]} ${ref}` };
    try {
      const when = parseCondition({ [m[3].toLowerCase()]: m[4]! }, ref);
      return { need: { verb, refs: [ref], when }, does: `${WHAT[verb]} ${ref} when ${conditionName(when)}` };
    } catch (e) {
      return { problem: `allows: ${(e as Error).message}` };
    }
  }
  m = /^main_clone (w\d+) ([\w.-]+)$/i.exec(s);
  if (m) return { need: { verb: 'main_clone', refs: [m[1]!.toLowerCase()], also: [m[2]!] }, does: `let ${m[1]!.toLowerCase()} work in the main clone on ${m[2]}` };
  m = /^cell_start ([\w-]+)(?: (\d{1,5}(?:\.\d{1,3})?[MG]))?$/i.exec(s);
  if (m) return { need: { verb: 'cell_start', refs: [m[1]!], ...(m[2] ? { text: m[2] } : {}) }, does: `start the portal of project ${m[1]}${m[2] ? ` with a memory cap of ${m[2]}` : ''}` };
  m = /^approve_delegation ([\w-]+)$/.exec(s);
  if (m) return { need: { verb: 'approve_delegation', refs: [m[1]!] }, does: `approve delegation ${m[1]}` };
  m = /^set_app_config ([a-zA-Z][\w.-]*)(?: ([\w.-]+))?$/i.exec(s);
  if (m) return { need: { verb: 'set_app_config', refs: [m[1]!], ...(m[2] ? { also: [m[2]!] } : {}) }, does: `change setting ${m[1]}${m[2] ? ` on ${m[2]}` : ''}` };
  return bad;
}

/** One call, whole: the action, what it names, the fact it waits for, a job's text. Two calls with the same key are the same call. */
export function needKey(n: GateNeed): string {
  const all = (xs?: readonly string[]) => [...new Set((xs ?? []).map((x) => x.toLowerCase()))].sort().join(',');
  const parts = n.verb === 'job' ? [flat(n.text ?? '')] : n.verb === 'cell_start' ? [all(n.refs), (n.text ?? '').toLowerCase()] : [all(n.refs), n.when ? `${n.when.kind} ${n.when.ref.toLowerCase()}` : all(n.also)];
  return [n.verb, ...parts].join(' ').trim();
}

/** Whether a call that went through did what `given` allows: the same action on the same things, whatever fact, machine or cap it named. */
export const didIt = (given: GateNeed, done: GateNeed) =>
  given.verb === done.verb && (done.verb === 'job' || done.verb === 'set_app_config' ? needKey(given) === needKey(done) : needKey({ verb: given.verb, refs: given.refs }) === needKey({ verb: done.verb, refs: done.refs }));

/** The start of FF Factory's own line on a card; nobody else may write it there (shared/ask.ts). */
export const ALLOWS_LEAD = 'Lets your orchestrator';

/** The line FF Factory adds to an option that allows something, as the person sees it on the card. */
export function allowsLine(raw: string | undefined): string {
  const a = raw === undefined ? undefined : parseAllows(raw);
  return a && 'need' in a && a.need ? `${ALLOWS_LEAD} do this once, within 2 hours: ${a.does}${/["”]$/.test(a.does) ? '' : '.'}` : '';
}

/** The card in its asker's own words, for the checks on how it is written: FF Factory's line names requests by id on purpose. */
export function withoutAllows<A extends { options: readonly { description: string; allows?: string }[] }>(ask: A): A {
  return { ...ask, options: ask.options.map((o) => ({ ...o, description: o.description.replace(allowsLine(o.allows), '').trim() })) };
}

/** What choosing `option` allows, if anything. */
export function allowed(option: { allows?: string } | undefined): GateNeed | undefined {
  const a = option?.allows === undefined ? undefined : parseAllows(option.allows);
  return a && 'need' in a ? a.need : undefined;
}

type Card = { question: string; about?: string; options: readonly { label: string; description?: string; allows?: string; recommended?: boolean }[] };

/** Words that tie an action to a fact or a time. The line on the card says "within 2 hours", so nothing beside it may say otherwise. */
const TIES =
  /\b(?:once\s+(?!an?\b|and\b)\S|(?:after|until|unless|if|when|whenever|before|while|till)\s+\S|as\s+soon\s+as|the\s+moment|provided|providing|assuming|pending|subject\s+to|depend\w*|waits?\s+for|later|tomorrow|tonight|(?:this|in\s+the|friday|monday)\s+(?:morning|afternoon|evening)|overnight|weekend|(?:on\s+)?(?:mon|tues|wednes|thurs|fri|satur|sun)day|next\s+(?:week|month)|not\s+yet|starts?\s+at|at\s+(?:\d|noon|midnight|one\b|two\b|three\b|four\b|five\b|six\b|seven\b|eight\b|nine\b|ten\b|eleven\b|twelve\b))|\b(?:don['’]?t|do\s+not|never)\b/i;
/**
 * Beside the question, a tie counts only where it says when the action happens: a sentence that starts with it ("After Ben has
 * tested it."), or one that says it goes, starts or waits then. "The chat is away while it restarts" is a consequence.
 */
const STARTS_TIED = /^(?:only|after|once|until|unless|if|when|as\s+soon\s+as|the\s+moment|provided|assuming|pending|not\s+before)\b/i;
const GOES = /\b(?:goes|go|going|starts?|waits?|happens?|begins?|runs?|deploys?|restarts?|follows|takes\s+place|(?:is|be|are|gets?)\s+\w+ed)\b(.*)$/i;
function tieBeside(text: string): string | undefined {
  for (const one of text.split(/[.!?;:]\s+|\n|\s[-–]\s/).map((x) => x.trim())) {
    const tied = STARTS_TIED.test(one) ? one : GOES.exec(one)?.[1];
    const hit = tied && TIES.exec(tied)?.[0];
    if (hit) return hit;
  }
  return undefined;
}
/** Words that ask for one of these actions: in a question that asks to do it, or as an answer that does it. */
const PORTAL_ACT = /\b(?:re-?)?(?:deploy|start)\w*\b[^.?!]*\bportal\b|\bportal\b[^.?!]*\b(?:(?:re-?)?deploy\w*|restart\w*|live)\b|\blive\b[^.?!]*\bportal\b/i;
const DECIDES = /\b(?:approve|decline|reject|close|cancel)\s+(?:it\s+)?w\d+\b/i;
const ACT_FIRST = /^(?:yes,?\s+)?(?:please\s+)?(?:(?:deploy|restart)\b|(?:approve|decline|reject|close|cancel)\s+w\d+\b)/i;
const ASKS_TO = /\b(?:may|shall|should|can|could)\s+(?:i|we)\b|\bok(?:ay)?\s+(?:to|if)\b|\bwant\s+me\s+to\b|\bready\s+to\b/i;
const asksForAct = (q: string) => q.split(/[.!]\s+/).some((x) => ACT_FIRST.test(x.trim()) || (!/^(?:which|what|who|where|how|why)\b/i.test(x.trim()) && ASKS_TO.test(x) && (PORTAL_ACT.test(x) || DECIDES.test(x))));

/** Labels that say no. */
const NAYS = /^(?:no|nope|nah|not|never|nothing|don['’]?t|do not|leave|keep|wait|hold|stop|skip|later|cancel)\b/i;
/** Why a card may not go out as it is because of what its options allow, or undefined. `words` drops the stills from a text. */
export function allowsRefusal(ask: Card, words: (s: string) => string = (s) => s): string | undefined {
  const giving = ask.options.filter((o) => allowed(o));
  for (const o of giving) {
    const need = allowed(o)!;
    const beside = [o.label, words(o.description ?? '').replace(allowsLine(o.allows), ''), words(ask.question), ask.about ?? ''];
    const missing = (need.refs ?? []).filter((r) => !beside.some((t) => mentions(t, r)));
    if (NAYS.test(o.label) && !(need.verb === 'close_cancelled' && /^cancel/i.test(o.label))) return `"${o.label}" reads as a no and allows "${o.allows}". Give the action to the answer that says yes to it, and name what it does in its label.`;
    if (missing.length) return `"${o.label}" allows "${o.allows}", and the card nowhere says what ${missing.join(' and ')} is. Name it in the question with what it is about.`;
    const tie = need.when ? undefined : ([beside[0]!, beside[2]!].map((t) => TIES.exec(t)?.[0]).find(Boolean) ?? [beside[1]!, beside[3]!].map(tieBeside).find(Boolean));
    if (tie) return `"${o.label}" allows "${o.allows}" right away, but the card also says "${flat(tie)}", which reads as a condition or another time. Say it without that, or leave out allows and ask when it is time${need.verb.startsWith('close') || need.verb === 'approve' || need.verb === 'decline' ? ' (or give the fact it waits for: "approve w5 when pr_merged owner/repo#12")' : ''}.`;
  }
  if (ask.options.some((o) => o.allows !== undefined)) return undefined;
  if (!asksForAct(words(ask.question)) && !ask.options.some((o) => ACT_FIRST.test(o.label))) return undefined;
  return `This card asks for something that needs your person's own words, and no answer says what it lets you do, so a yes would not count as theirs in a later turn. Give the option that does it allows: ${ALLOWS_FORMS}. FF Factory shows it on the card. If no answer is meant to let you do such a thing, give one allows: "${ALLOWS_NOTHING}".`;
}

const tokensOf = (s: string): string[] => s.toLowerCase().replace(/’/g, "'").match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) ?? [];
const set = (s: string) => new Set(s.split(' '));
const YES = set('yes yep yeah yup ok okay sure ja approved agreed alright absolutely definitely lgtm');
const FILL = set('please now go ahead do it that this the thanks thank you danke and of course sounds good to me fine great perfect');
/** Other everyday words for a deploy. */
const LIVE = set('ship live put them out portal');
const ACTS = set('deploy restart approve decline close cancel start put ship send');
/** A typed text with FF Factory's note that it was dictated taken off. */
const typedOf = (s: string) => flat(s.replace(VOICE_LINE, ' ').replace(/^\s*\[voice:[^\]\n]*\]\s*/, ''));
const YES_PHRASE = /^(?:(?:(?:yes|ok|okay|sure),? )?go for it|go ahead|do it|do that|please do|of course|sounds good|(?:yes|ok|okay|sure),? you (?:can|may))\b/i;

/** A word that turns round what stands after it. */
const NEGATES = /^(?:no|not|never|without|don'?t|won'?t|cannot|can'?t)$/;

/** The yes at the start of a typed text and what it says beyond that, or undefined when it has anything but plain words. */
function read(typed: string): { yes: boolean; rest: string[] } | undefined {
  const s = typedOf(typed).replace(/👍\p{Emoji_Modifier}?|✅/gu, ' yes ').trim();
  if (!s || /[^\p{Script=Latin}\p{Nd}\s.,!'’-]/u.test(s)) return undefined;
  const phrase = YES_PHRASE.exec(s)?.[0];
  const all = tokensOf(phrase ? s.slice(phrase.length) : s);
  return { yes: !!phrase || all.some((t) => YES.has(t)), rest: all.filter((t) => !YES.has(t) && !FILL.has(t)) };
}

/** The option a typed "1" or "option 1" names (from 0), or undefined. */
const numbered = (typed: string) => {
  const n = /^(?:option\s+)?(\d)\s*[.)]?$/i.exec(typedOf(typed))?.[1];
  return n === undefined ? undefined : Number(n) - 1;
};

/**
 * Which option a person's reply to a card chose: its label (a click sends that), its number, or a plain yes that can mean one
 * option only. A yes means an option that says yes, or that does what the question asks for ("May I deploy ..?" and "Deploy
 * now"); any other word in it must be one of that option's label. Undefined when it is not clear, and for anything more.
 */
export function answered(ask: Card, said: string): number | undefined {
  const own = typedOf(said);
  const exact = ask.options.findIndex((o) => o.label === said.trim() || o.label.toLowerCase() === own.toLowerCase());
  if (exact >= 0) return exact;
  const n = numbered(said);
  if (n !== undefined) return ask.options[n] ? n : undefined;
  const r = read(said);
  if (!r || r.rest.some((t) => /^(?:not?|never|nein|don't)$/.test(t))) return undefined;
  const asks = /^(?:may|shall|should|can|could) i (?:now |please )?([a-z]+)\b/i.exec(flat(ask.question))?.[1]?.toLowerCase();
  const fits = ask.options.flatMap((o, i) => {
    // What a label says it does not do ("Restart only, no deploy", "No, don't deploy yet") is no word for choosing it.
    const words = tokensOf(o.label);
    const not = words.findIndex((t) => NEGATES.test(t));
    const label = not < 0 ? words : words.slice(0, not);
    if (!r.rest.every((t) => label.includes(t) || (LIVE.has(t) && allowed(o)?.verb === 'deploy'))) return [];
    const says = r.rest.some((t) => ACTS.has(t));
    return says || (r.yes && (YES.has(label[0] ?? '') || YES_PHRASE.test(o.label) || label[0] === asks)) ? [i] : [];
  });
  return fits.length === 1 ? fits[0] : undefined;
}

/** Whether the answer `said` to card `ask` is the person's go for exactly the call `need`. */
export function cardCovers(ask: Card, said: string, need: GateNeed): boolean {
  const i = answered(ask, said);
  const given = i === undefined ? undefined : allowed(ask.options[i]);
  return !!given && needKey(given) === needKey(need);
}

/** Words that take something back, or put it off. */
const TAKES_BACK = /\b(?:no|nope|nah|nein|not|wait|hang\s+on|hold|stop|cancel|abort|undo|revert|never\s?mind|don['’]?t|instead|actually|chang\w+|rethink|think|second\s+thoughts|take\b.*\bback|sorry|oops|hmm+|rather|first|later|tomorrow|tonight|postpone|delay|pause|skip|forget|scratch|misclick|wrong|mistake|leave\s+it|if|unless|until|before|after|once|everything|anything)\b|👎|❌/i;
/** Whether typed words take something back or put it off, in those words or the ones a question to hold is read by (w11806). */
export const takesBack = (s: string): boolean => TAKES_BACK.test(s) || TAKES_ANSWER.test(s) || putsOff(s);
/** A sentence that offers to do it without asking, except to wait only until the ops worker is free. */
const OFFERS = /\b(?:i(?:['’]ll| will| would| can| could)|let me|then i|say yes)\b/i;
/** A wait for the ops worker to be free and for nothing else. */
const OPS_FREE = /\b(?:wait|hold)\b[^.,;:]{0,30}\b(?:until|till)\s+(?:the ops worker (?:is|has) (?:free|done|finished)|it is free)(?=\W*(?:$|(?:and )?then (?:i(?:['’]ll| will) )?(?:deploy|start|send|do|run|put)\b))/i;
/** Words that take back the answer itself, wherever they are said. */
const TAKES_ANSWER =
  /(?<!\bdid\s+(?:you|i|we|ben)\s+)\b(?:revok(?:e|ing)|rescind(?:ing)?|retract(?:ing)?|withdraw(?:ing)?|disregard(?:ing)?|cancel(?:l?ing)?|ignor(?:e|ing)|forget)\s+(?:my|the|that|this)\s+(?:(?:last|previous|earlier)\s+)?(?:yes|ok|okay|answer|approval|click|go-ahead)\b(?!\s+(?:of|for|to|on)\s+w\d)|\bmy\s+(?:(?:last|previous|earlier)\s+)?(?:yes|ok|okay|answer|approval|click|go-ahead)\s+(?:is|was)\s+(?:withdrawn|revoked|cancell?ed|void|off|wrong|no\s+longer)\b|\bwant\s+my\s+(?:yes|ok|okay|answer|approval|go-ahead)\s+back\b/i;
/** An answer that takes the person's last answer back. */
export const TAKES_WHOLE = /\btake\b.*\bback\b|\b(?:undo|forget|scratch|ignore)\b/i;
/** Whether `said` is a yes to a message or card that asks whether to hold something back. */
export function holdsBack(asked: string, said: string): boolean {
  if (TAKES_WHOLE.test(said) || TAKES_ANSWER.test(said)) return true;
  const first = tokensOf(typedOf(said).replace(/👍\p{Emoji_Modifier}?|✅/gu, ' yes '))[0] ?? '';
  if (!YES.has(first) && !YES_PHRASE.test(typedOf(said)) && !PRAISE.test(typedOf(said))) return false;
  return asksToHold(asked) || asked.split(/(?<=[.!?])[*_)"'”’`]*\s+|\n/).some((x) => x.includes('?') ? HOLDS_BACK.test(x) : OFFERS.test(x) && HOLDS_BACK.test(x.replace(OPS_FREE, '')));
}
/** A question that names nothing of its own: it points at what the person just answered. */
const POINTS = /\b(?:it|this|that|sure|still|ahead|anyway|now|go on|(?:your|last|previous) (?:answer|yes|click))\b/i;
/** Words in the answer to another card that stop more than that card is about. */
const STOPS = /\b(?:stop|halt|freeze|hold|pause|abort|wait|everything|anything)\b|\bcancel\s+(?:it\s+)?all\b/i;
const PRAISE = /^(?:(?:very\s+)?(?:nice|great|good|cool|perfect|excellent|awesome|lovely)(?:\s+(?:work|job|one|stuff))?|well\s+done|thanks|thank\s+you|danke)[\s.!]*$/i;
/** The few plain questions that ask only how it stands; any other question may be a doubt. */
const STATUS =
  /^(?:did (?:it|the (?:deploy|restart|job)) (?:go (?:live|out|through)|work|run|finish)|has (?:it|the (?:deploy|restart|job)) (?:gone (?:live|out)|run|finished)|is (?:it|the (?:deploy|restart|job)) (?:live|done|out|finished)|how long (?:does|will) (?:it|that|this) take|when (?:does|will) it (?:go live|run|start|be live|be done)|how (?:is|are) [\w-]+)(?: yet| now| already)?\s*\?$/i;

/** Whether words are about what `need` is. */
export function touches(about: string, need: GateNeed): boolean {
  if (need.verb === 'job') return /\bops\b/i.test(about) || (need.text ?? '').split(/\W+/).some((t) => /^w\d+$/i.test(t) && mentions(about, t)) || !!need.refs?.some((r) => mentions(about, r));
  if (need.refs?.length) return need.refs.some((r) => mentions(about, r));
  return /\b(?:re-?)?deploy|\brestart|\blive\b|\b(?:go(?:es|ing)?|put|roll(?:ed|ing)?|went) (?:\w+ )?out\b|\bpublish/i.test(about);
}

/** Words of nearly every card, which say nothing of what it is about. */
const COMMON = set(
  'this that these those with from what which when where have been will would should could shall your they them then than there here about into over more most some also just only very please make take give want need work works worker workers done today today\'s finished next first last card orchestrator request requests approve approved decline close closed cancel merged tested ready fixes fixed answer option good keep still does doing already nothing lets once within hours exactly send start show look like each every other another both',
);
const WHOLE_PORTAL = 'release build builds version ship rollout crash crashes broken portal everything deploy restart live server';
/** What a text is about: its longer words (roughly, without their endings) and names like m3 or w5. */
const topicsOf = (s: string) => new Set(tokensOf(s).filter((t) => !COMMON.has(t) && (t.length >= 4 || /^[a-z]+\d+$/.test(t))).map((t) => t.replace(/'?s$/, '').slice(0, 5)));

/** Whether a text shares a word with the answer that allowed `need`: `given` is what that card asked and what its chosen answer says. */
function shares(text: string, need: GateNeed, given: string, except: readonly string[] = []): boolean {
  const whole = need.verb === 'deploy' || need.verb === 'restart' ? WHOLE_PORTAL : '';
  const mine = topicsOf(`${given} ${need.text ?? ''} ${(need.refs ?? []).join(' ')} ${(need.also ?? []).join(' ')} ${whole}`);
  if (whole) mine.add('live').add('ship');
  return [...topicsOf(text)].some((t) => mine.has(t) && !except.includes(t));
}

/**
 * Whether a later message of the person's own typing takes back what they answered for `need` before it. It does, unless it is
 * a plain yes, thanks, a question how it stands, or plainly about another request: it names one, points at nothing else, and
 * shares no word with the card. When it is not clear, the orchestrator asks again.
 */
export function revokes(typed: string, need: GateNeed, given = ''): boolean {
  const s = typedOf(typed);
  const r = read(s);
  if (PRAISE.test(s) || (r?.yes && !r.rest.length)) return false;
  if (STATUS.test(s)) return /^how (?:is|are)\b/i.test(s) && shares(s, need, given);
  if (takesBack(s)) return true;
  return !/\bw\d+\b/i.test(s) || /\b(?:this|that|it|rest|others?|all)\b/i.test(s) || touches(s, need) || shares(s, need, given);
}

/**
 * Whether the answer to another, later card, or words in the person's other chat, take back what `need` was allowed by: it is
 * about it (`asked` is all that card says), or stops more than its own card, and does not allow it again. `gives`: what the
 * answer chosen there allows; `could`: what any answer of it did.
 */
export function cardRevokes(asked: string, answer: string, need: GateNeed, given = '', gives?: GateNeed, could: readonly GateNeed[] = []): boolean {
  if (gives && needKey(gives) === needKey(need)) return false;
  // "portal" alone is what half of all cards are about.
  if (takesBack(answer) && POINTS.test(asked.split('\n')[0]!)) return true;
  return TAKES_ANSWER.test(answer) || STOPS.test(answer) || setsAside(answer) || could.some((c) => needKey(c) === needKey(need)) || touches(`${asked}\n${answer}`, need) || shares(`${asked}\n${answer}`, need, given, ['porta']);
}

/** Whether words written after a click on a card that asked `asked` for request `id` may take that click back. */
export const unsays = (typed: string, id: string, asked: string): boolean => {
  const r = read(typed);
  if (PRAISE.test(typedOf(typed)) || (r?.yes && !r.rest.length)) return false;
  return takesBack(typedOf(typed)) || shares(typed, { verb: 'job', refs: [id] }, asked);
};

const short = (s: string, max: number) => {
  const one = flat(s);
  return one.length > max ? `${one.slice(0, max).trimEnd()}...` : one;
};
/** `"Yes, deploy now" to card #29823: "May I put …?"`: what a decision's record says it rests on. */
export const cardWords = (seq: number, said: string, question: string) => `"${short(said, 160)}" to card #${seq}: "${short(question, 240)}"`;

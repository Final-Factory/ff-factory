// What an orchestrator may never answer for a person (w11569, server/cardReview.ts). lothsahn: "you're empowered to
// automatically answer questions you know the answer to. For things you really need our opinion on, feel free to ask."
//
// These are the decisions FF Factory's other rules already keep for a person's own words or approval. The check reads the
// card's words and the answer's, and fails safe: a word of a kept topic anywhere refuses the answer, and so does a question
// or an answer that is not plainly a matter of fact or one of a short list of harmless steps (formProblem), since no word
// list names every way to say a thing. The card then goes to its person instead, which costs them one card; the other
// mistake would act without them. Nothing here can approve
// anything either: an answer never sets humanAsked, adds no note of the person's, and starts no turn of theirs, so the
// checks that need those (releases, settings, machines, permission cards, approvals) still refuse whatever it says.
import type { WorkItem, WorkNeedsYou } from '../shared/types.ts';

export interface Gate {
  id: string;
  /** What is kept for a person, as the refusal says it. */
  what: string;
  words: RegExp;
}

export const PERSON_GATES: readonly Gate[] = [
  { id: 'data', what: 'deleting, overwriting or discarding data', words: /\b(delet\w*|eras(e|es|ed|ing|ure)|overwr\w+|wip(e|es|ed|ing)|purg\w+|destroy\w*|discard\w*|drop(s|ped|ping)?|truncat\w+|prun(e|es|ed|ing)|remov(e|es|ed|ing|al)|clean(ing|ed|s)?[- ]?up|trash\w*|format(ting)? the (disk|drive)|reset(s|ting)?|force[- ]?push\w*|roll(ing|ed|s)?[- ]?back|revert\w*|throw(ing|s|n)? away|los(e|es|ing) (data|work|files?|saves?|progress)|replac(e|es|ed|ing) (the|their|your|its|his|her|a|an|all|existing|old)\b|(get|gets|getting|got) rid of|rm|del|unlink\w*|nuk(e|es|ed|ing)|clear(s|ed|ing)? (out|the|all|old|his|her|their|your|my|our|every)|empt(y|ies|ied|ying) (out|the|all|old|his|her|their|your|my|our|every)|from scratch|start(ing)? over|on top of|git clean|blow(ing|n)? away|migrat\w+)/i },
  { id: 'money', what: 'spending money', words: /(\b(spend\w*|spent|pay(s|ing|ment|ments)?|paid|buy(s|ing)?|bought|purchas\w+|pric(e|es|ed|ing)|cost(s|ing)?|budget\w*|invoice\w*|subscri\w+|billing|billed|refund\w*|licen[cs]es?|credits?|dollars?|usd|eur|euros?|spend(ing)? cap|charg(e|es|ed|ing) (the|his|her|their|your|my|our|it|them|a)|top(s|ped|ping)?[- ]?up|order(s|ed|ing)? (a|an|the|more|new|another|one|two|three|\d+)|rent(s|ed|ing|al)?|(bigger|larger|paid|pro|higher) plan)\b|[$€£]\s?\d)/i },
  { id: 'publish', what: 'publishing or speaking in someone\'s name', words: /\b(publish\w*|post(s|ed|ing)?|announc\w+|tweet\w*|e-?mails?|e-?mailed|emailing|discord|steam|itch|press|newsletter|patch notes|reply|replies|replying|repl(y|ied) to|send(s|ing)? (it|them|this|a message|the message)|messag(e|es|ing) (to )?(players?|users?|customers?|testers?|them)|store page|trailer|blog|social media|make (it|this) public|public(ly)?|open[- ]?sourc\w+|storefront|upload\w*|(tell|telling|inform|notify|show) (the |our |all )?(community|players?|users?|customers?|testers?|everyone)|community|push(es|ed|ing)? (it|this|that|them|the \w+) (to|out|live)|ban(s|ned|ning)?)\b/i },
  { id: 'release', what: 'a release, a deploy or what goes live', words: /\b(releas\w*|deploy\w*|ship(s|ped|ping)?|go(es|ing)? live|roll(s|ed|ing)?[- ]?out|launch\w*|default branch|production|prod|version bump|hotfix\w*|live (build|branch|portal|server|site))\b/i },
  { id: 'settings', what: 'a setting', words: /\b(settings?|config\w*|toggl\w+|feature flags?|enabl\w+|disabl\w+|(turn|switch)(s|es|ed|ing)? (\w+ ){0,6}(on|off)|limits?|quota\w*|caps?|(set|sets|setting|chang(e|es|ing)|switch(es|ing)?) (\S+ ){1,4}to|(rais|increas|decreas)(e|es|ed|ing)|(lower|bump)(s|ed|ing)?|allow-?list\w*|block-?list\w*)\b/i },
  { id: 'machines', what: 'a person\'s computer, a pause or a hold', words: /\b(reboot\w*|restart\w*|shut(s|ting)? ?down|power(s|ed|ing)? (off|down)|paus(e|es|ed|ing)|unpaus\w+|resum(e|es|ed|ing) (work|the)|hold(s|ing)?|on hold|held|drain\w*|install\w*|uninstall\w*|upgrad(e|es|ed|ing) (the|your|their) (machine|computer|pc|os|driver)|(your|their|his|her|ben's|lothsahn's|a person's) (machine|computer|pc|laptop|desktop|screen|editor|phone)|unlock\w*|kill\w*|(stop|stops|stopping|end|ending) (the|a|an|his|her|their|all|every) (\w+ )?(workers?|agents?|sessions?|process(es)?|jobs?|servers?)|clos(e|es|ing) (his|her|their|your|the|ben's|lothsahn's) (\w+ )?(editor|app|window|session|program|game)|tak(e|es|ing) over|crash(es|ed)? (the|your|their) (machine|computer|pc))\b/i },
  { id: 'approval', what: 'an approval or a permission', words: /\b(approv\w+|permission\w*|permit(s|ted|ting)?|authori[sz]\w+|sign(s|ed|ing)?[- ]?off|consent\w*|go[- ]?ahead|green[- ]?light\w*|waiv\w+|overrid\w+|bypass\w*|skip(s|ped|ping)? (the )?(review|test|tests|check|checks|ci|gate)|except(ion|ions) (to|from)|merg(e|es|ed|ing) (it|this|that|them|now|anyway|without|despite|into|to|pr|prs|pull|#?\d+|the (pr|pull|branch|change|fix|code|work)|with (red|failing)))\b/i },
  { id: 'security', what: 'security or access', words: /\b(secur\w+|vulnerab\w+|secrets?|credential\w*|passwords?|passphrase\w*|passkeys?|tokens?|api[- ]?keys?|private keys?|ssh|certificates?|oauth|log(s|ged|ging)?[- ]?in|login\w*|sign(s|ed|ing)?[- ]?in|2fa|mfa|access|admin\w*|roles?|owners?|grant\w*|revok\w+|invit\w+|firewall\w*|encrypt\w*|decrypt\w*|privacy|personal data|expos(e|es|ed|ing|ure)|leak\w*|let(s|ting)? \w+ (in|into|see|have|join)|shar(e|es|ed|ing) (\S+ ){1,4}with|add(s|ed|ing)? (\S+ ){1,3}to the (team|repo|repository|org|organi[sz]ation|group|project|channel))\b/i },
  { id: 'taste', what: 'a design or taste decision', words: /\b(design(s|ed)?|styl(e|es|ed|ing)|colou?rs?|palette|art|artwork|concepts?|animations?|sounds?|music|font\w*|typeface|logo|icons?|theme|prettier|nicer|looks? (better|best|right|good|nicer|like)|which look|the look|(which|what) (one )?do you (like|prefer|want)|prefer\w*|taste|feels? (better|best|right|good|like)|gameplay|balanc(e|es|ed|ing)|lore|nam(e|es|ing) (it|the|this|for))\b/i },
  { id: 'legal', what: 'a legal, contract or hiring matter', words: /\b(legal\w*|contracts?|lawyer\w*|trademark\w*|copyright\w*|gdpr|terms of service|hir(e|es|ed|ing)|fir(e|es|ed|ing) (him|her|them|someone)|salar\w+|tax(es)?)\b/i },
];

/**
 * Plain statements that no data is lost, which name the topic only to rule it out (the card that began w11569 said its copy
 * overwrote nothing). Only these closed forms, and only for the data gate: any other mention counts.
 */
const NO_LOSS = /\b(nothing (is|gets|was|will be|would be) (deleted|overwritten|removed|lost|replaced)|(deletes|overwrites|removes|replaces) nothing|without (deleting|overwriting|removing|replacing|losing) anything|no (data|files?) (is|are|gets|get|will be) (deleted|overwritten|removed|lost))\b/gi;

/** The same for work and time a step takes, which the question tool asks workers to state: no money. */
const NO_COST = /\b(costs? (nothing|no money|only time|(about |around |roughly )?(an?|one|two|three|\d+) (more |extra |few )?(seconds?|minutes?|min|hours?|days?|turns?|builds?|runs?))|(at )?no (extra )?cost)\b/gi;

/**
 * Text as the checks read it: no hidden characters, accents or look-alike dashes and quotes, and a word spelled out letter by
 * letter put together again.
 */
const plain = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .replace(/[’‘]/g, "'")
    .replace(/[‐-―]/g, '-')
    .replace(/\u03bc/g, 'u')
    .replace(/(?<![\p{L}\p{N}])\p{L}(?:[ .\-_]\p{L}){3,}(?![\p{L}\p{N}])/gu, (m) => m.replace(/[ .\-_]/g, ''));

/** Letters of another script in a word (a Cyrillic "е" in "delete"), or text that is not English: the lists cannot read it. */
function unreadable(text: string): boolean {
  if (/[^\p{Script=Latin}\P{L}]\p{L}|\p{L}[^\p{Script=Latin}\P{L}]/u.test(text)) return true;
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const english = words.filter((w) => /^(the|to|is|of|and|it|a|that|for|as|on|with|which|should|i|be|are|this|or|at|by|from)$/.test(w)).length;
  return words.length >= 6 && english / words.length < 0.1;
}

/** Steps that change nothing anyone would miss. Any other step in a question or an answer is its person's. */
const SAFE_STEPS = new Set('keep use copy add write read look check test measure try wait continue start follow leave stay show list count compare search find investigate reproduce note document log sort group split'.split(' '));
/** Words that begin a sentence before "the" or "it" and are no step. */
const NO_STEP = new Set('the both all only in on at as with for from by to each one of after before until not no yes and or but so than then since because if when while where which what who whose how why is are was were does did has have had it this that these those there here into over under between about like per via plus also still even once though half most some any every same such that\'s it\'s'.split(' '));
const FACT_WORDS = new Set('which where what when who whose how why is are was were does did has have'.split(' '));
const A_STEP = "(?:it|them|the|this|that|these|those|all|every|his|her|their|your|my|our|a|an|both|each)";
const LEADS = /^(?:(?:yes|no|ok|okay|sure|please|just|then|so|now|also|first|and|or|simply)\b[,:;]?\s*)+/;

const sentences = (s: string) => plain(s).toLowerCase().split(/(?<=[.!?;])\s+|\n+/).map((x) => x.replace(/^[\s"'*\-\d.)]+/, '').replace(LEADS, '')).filter(Boolean);

/** The first step a text tells someone to take that is not on the short list. */
function strangeStep(text: string): string | undefined {
  for (const s of sentences(text)) {
    const first = new RegExp(`^([a-z-]+) ${A_STEP}\\b`).exec(s)?.[1];
    if (first && !SAFE_STEPS.has(first) && !NO_STEP.has(first)) return first;
    for (const m of s.matchAll(new RegExp(`\\b(?:and|or|then) (?:then |also )?([a-z-]+) ${A_STEP}\\b`, 'g'))) if (!SAFE_STEPS.has(m[1]!) && !NO_STEP.has(m[1]!)) return m[1];
  }
  return undefined;
}

/**
 * Why a card is not one an orchestrator may answer from facts, or as a safe step: it asks leave for a step that is not on the
 * short list, or it is no plain question. Only the person's own earlier words can answer such a card.
 */
export function formProblem(r: Pick<WorkNeedsYou, 'question' | 'asks'>, answer = ''): string | undefined {
  const asks = r.asks?.length ? r.asks.map((a) => a.question) : [r.question];
  for (const q of asks) {
    const said = sentences(q).filter((s) => s.endsWith('?'));
    if (!said.length) return 'it is not put as a plain question';
    for (const s of said) {
      if (/\b(what if|what about|how about)\b/.test(s)) return 'it proposes a step in other words';
      const leave = [...s.matchAll(/\b(?:(?:do (?:i|we)|(?:should|shall|may|can|could|must) (?:i|we|it|they|he|she|this|that|the \w+(?: \w+)?))|(?:ok|okay|fine|alright|safe|right|me|us|better|time) to)\s+(?:also |then |now |just |still |first )*([a-z-]+)/g)].map((m) => m[1]!);
      const strange = leave.find((v) => !SAFE_STEPS.has(v));
      if (strange) return `it asks leave to "${strange}"`;
      const first = /^[a-z-]+/.exec(s)?.[0] ?? '';
      if (!leave.length && !FACT_WORDS.has(first) && !SAFE_STEPS.has(first)) return `it asks for "${first || clipped(s)}"`;
      const step = strangeStep(s);
      if (step) return `it asks for "${step}"`;
    }
  }
  const step = [...(r.asks ?? []).flatMap((a) => a.options.map((o) => o.label)), answer].map(strangeStep).find(Boolean);
  return step ? `one of its answers is to "${step}"` : undefined;
}
const clipped = (s: string) => s.slice(0, 40);

/**
 * Why a text that sends a card back may not go: it tells the worker to do what only a person decides. Saying what is wrong
 * with the question is what it is for, so a kept topic alone is fine.
 */
export function licenceProblem(text: string): string | undefined {
  for (const s of sentences(text)) {
    const gate = gateProblem({ texts: [s] });
    if (!gate) continue;
    const atStart = PERSON_GATES.some((g) => g.words.exec(s)?.index === 0) && !/^\S+ (is|are|was|were|has|have)\b/.test(s);
    if (atStart || /\b(go ahead|proceed|do it|do that|do so|you (may|can|should|must|are free)|just|allowed|approved|(fine|ok|okay|free|safe) to|carry on (with|and)|no need to ask|need(s)? no (approval|permission|go))\b/.test(s)) return gate;
  }
  return undefined;
}

export interface GatedCard {
  /** Everything the card, its worker's report and the answer say. */
  texts: readonly (string | undefined)[];
  /** It shows a still or a clip: someone is asked to look. */
  shows?: boolean;
  flag?: NonNullable<WorkItem['flag']>['kind'];
  approval?: boolean;
}

/** Why no orchestrator may answer this card, or undefined. */
export function gateProblem(c: GatedCard): string | undefined {
  if (c.approval) return 'an intake approval is given only by a reviewer';
  if (c.flag === 'design') return 'a design question is answered only by a person';
  if (c.shows) return 'it shows a picture or a clip to judge, which only a person does';
  const text = plain(c.texts.filter(Boolean).join('\n'));
  if (unreadable(text)) return 'it has text this check cannot read (another language or script), so a person decides';
  // Once as written, once with words cut by a hyphen put together.
  for (const t of [text, text.replace(/(?<=\p{L})-(?=\p{L})/gu, '')]) {
    for (const g of PERSON_GATES) {
      const m = g.words.exec(g.id === 'data' ? t.replace(NO_LOSS, ' ') : g.id === 'money' ? t.replace(NO_COST, ' ') : t);
      if (m) return `it is about ${g.what} ("${m[0].trim()}"), which only a person decides`;
    }
  }
  return undefined;
}

/** How much of a report counts as the question, for a card that is only the end of one, and for one with its own questions. */
const REPORT_TAIL = 1500;
const REPORT_TAIL_ASKED = 600;

/**
 * A worker merges its own pull request on green checks without asking: "I finish it and merge it" as what follows is no
 * request for leave. Only in the lines around a question, never in the question, its answers or the answer given.
 */
const ownMerge = (s: string) => s.replace(/\bmerg(?:e|es|ed|ing)\b(?: (?:it|this|them|(?:the|my)(?: own)? (?:pr|pull request|fix|change|branch)))?/gi, ' ');

/** The words of a `[needs you]` card the gate reads, with the answer and the reason given for it. */
export function gatedTexts(r: WorkNeedsYou, more: readonly (string | undefined)[] = []): string[] {
  const asks = (r.asks ?? []).flatMap((a) => [a.question, ...a.options.flatMap((o) => [o.label, o.description])]);
  const bare = r.kind === 'report' || !r.asks?.length;
  const report = r.report?.slice(-(bare ? REPORT_TAIL : REPORT_TAIL_ASKED));
  return [r.question, r.about, r.after && ownMerge(r.after), ...asks, bare ? report : report && ownMerge(report), ...more].filter((s): s is string => !!s);
}

const flat = (s: string) => s.normalize('NFKC').replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();
/** The shortest quote that can carry a decision: shorter ones ("yes", "ok do it") match anything. */
export const QUOTE_CHARS = 12;

/**
 * The parts of a note that are the person's very words, found in the messages of theirs it was written from: the whole note,
 * a passage in quotation marks or a sentence. An orchestrator writes the note, so the rest of it is its own wording (w11569).
 */
export function verbatimParts(note: string, said: (words: string) => boolean): string[] {
  if (note.length >= QUOTE_CHARS && said(note)) return [note];
  const parts = [...[...note.matchAll(/["“]([^"“”]+)["”]/g)].map((m) => m[1]!), ...note.split(/(?<=[.!?])\s+|\n+/), ...note.split(/(?<=[.!?:])\s+|\n+/)].map((p) => p.trim().replace(/[.!?:]+$/, '')).filter((p) => p.length >= QUOTE_CHARS);
  return [...new Set(parts)].filter(said).slice(0, 10);
}

/**
 * Whether `quote` is the person's own words in a note of theirs: in a part known to be verbatim, or, for a note without
 * that record, in the note and in a message of theirs (`said`).
 */
export function quotedNote(quote: string | undefined, notes: readonly { at: string; by: string; text: string; own?: boolean; verbatim?: string[] }[], said: (words: string) => boolean): { at: string; by: string } | undefined {
  const raw = (quote ?? '').trim().replace(/^["'“”]+|["'“”]+$/g, '');
  const q = flat(raw);
  if (q.length < QUOTE_CHARS) return undefined;
  return notes.find((n) => n.own === true && (n.verbatim?.some((v) => flat(v).includes(q)) || (flat(n.text).includes(q) && said(raw))));
}

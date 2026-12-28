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
import { sameAsk, sameWords } from '../shared/waitSummary.ts';
import type { Ask } from '../shared/ask.ts';
import { settleStems } from './priorDecisions.ts';

export interface Gate {
  id: string;
  /** What is kept for a person, as the refusal says it. */
  what: string;
  words: RegExp;
}

export const PERSON_GATES: readonly Gate[] = [
  { id: 'data', what: 'deleting, overwriting or discarding data', words: /\b(delet\w*|eras(e|es|ed|ing|ure)|overwr\w+|wip(e|es|ed|ing)|purg\w+|destroy\w*|discard\w*|drop(s|ped|ping)?|truncat\w+|prun(e|es|ed|ing)|remov(e|es|ed|ing|al)|clean(ing|ed|s)?[- ]?up|trash\w*|format(ting)? the (disk|drive)|reset(s|ting)?|force[- ]?push\w*|roll(ing|ed|s)?[- ]?back|revert\w*|throw(ing|s|n)? away|los(e|es|ing) (data|work|files?|saves?|progress)|replac(e|es|ed|ing) (the|their|your|its|his|her|a|an|all|existing|old)\b|(get|gets|getting|got) rid of|rm|del|unlink\w*|nuk(e|es|ed|ing)|clear(s|ed|ing)? (out|the|all|old|his|her|their|your|my|our|every)|empt(y|ies|ied|ying) (out|the|all|old|his|her|their|your|my|our|every)|from scratch|start(ing)? over|on top of|git clean|blow(ing|n)? away|migrat\w+|tak(e|es|en|ing) (\S+ ){1,5}(off|away|out of|down)|merg(e|es|ed|ing) (\S+ ){1,6}(into (one|a|the|each)|together))/i },
  { id: 'money', what: 'spending money', words: /(\b(spend\w*|spent|pay(s|ing|ment|ments)?|paid|buy(s|ing)?|bought|purchas\w+|pric(e|es|ed|ing)|cost(s|ing)?|budget\w*|invoice\w*|subscri\w+|billing|billed|refund\w*|licen[cs]es?|credits?|dollars?|usd|eur|euros?|spend(ing)? cap|charg(e|es|ed|ing) (the|his|her|their|your|my|our|it|them|a)|top(s|ped|ping)?[- ]?up|order(s|ed|ing)? (a|an|the|more|new|another|one|two|three|\d+)|rent(s|ed|ing|al)?|(bigger|larger|paid|pro|higher) plan)\b|[$€£]\s?\d)/i },
  { id: 'publish', what: 'publishing or speaking in someone\'s name', words: /\b(publish\w*|post(s|ed|ing)?|announc\w+|tweet\w*|e-?mails?|e-?mailed|emailing|discord|steam|itch|press|newsletter|patch notes|reply|replies|replying|repl(y|ied) to|send(s|ing)? (it|them|this|a message|the message)|messag(e|es|ing) (to )?(players?|users?|customers?|testers?|them)|store page|trailer|blog|social media|make (it|this) public|public(ly)?|open[- ]?sourc\w+|storefront|upload\w*|(tell|telling|inform|notify|show) (the |our |all )?(community|players?|users?|customers?|testers?|everyone)|community|push(es|ed|ing)? (it|this|that|them|the \w+) (to|out|live)|ban(s|ned|ning)?)\b/i },
  { id: 'release', what: 'a release, a deploy or what goes live', words: /\b(releas\w*|deploy\w*|ship(ped|ping)|ship (it|date)|(?<!\b(the|a|an|each|every|one|enemy|player|player's|big|small|new|old|which|per) )ship|(?<!\b(the|all|of|enemy|which|many|player|two|three|more|new|old|big|small) )ships|go(es|ing)? live|roll(s|ed|ing)?[- ]?out|launch\w*|default branch|production|prod|version bump|hotfix\w*|(players?|testers?|customers?|users?) (get|gets|run|see|download)s?|live (build|branch|portal|server|site))\b/i },
  { id: 'settings', what: 'a setting', words: /\b(settings?|config\w*|toggl\w+|feature flags?|enabl\w+|disabl\w+|(turn|switch)(s|es|ed|ing)? (\w+ ){0,6}(on|off)|limits?|quota\w*|caps?|(set|sets|setting|chang(e|es|ing)|switch(es|ing)?) (\S+ ){1,4}to|(rais|increas|decreas)(e|es|ed|ing)|(lower|bump)(s|ed|ing)?|allow-?list\w*|block-?list\w*)\b/i },
  { id: 'machines', what: 'a person\'s computer, a pause or a hold', words: /\b(reboot\w*|restart\w*|shut(s|ting)? ?down|power(s|ed|ing)? (off|down)|paus(e|es|ed|ing)|unpaus\w+|resum(e|es|ed|ing) (work|the)|hold(s|ing)?|on hold|held|drain\w*|install\w*|uninstall\w*|upgrad(e|es|ed|ing) (the|your|their) (machine|computer|pc|os|driver)|(your|their|his|her|ben's|lothsahn's|a person's) (machine|computer|pc|laptop|desktop|screen|editor|phone)|unlock\w*|kill\w*|(stop|stops|stopping|end|ending) (the|a|an|his|her|their|all|every) (\w+ )?(workers?|agents?|sessions?|process(es)?|jobs?|servers?)|clos(e|es|ing) (his|her|their|your|the|ben's|lothsahn's) (\w+ )?(editor|app|window|session|program|game)|tak(e|es|ing) over|crash(es|ed)? (the|your|their) (machine|computer|pc))\b/i },
  { id: 'approval', what: 'an approval or a permission', words: /\b(approv\w+|permission\w*|permit(s|ted|ting)?|authori[sz]\w+|sign(s|ed|ing)?[- ]?off|consent\w*|go[- ]?ahead|green[- ]?light\w*|waiv\w+|overrid\w+|bypass\w*|skip(s|ped|ping)? (the )?(review|test|tests|check|checks|ci|gate)|except(ion|ions) (to|from)|merg(e|es|ed|ing) (it|this|that|them|now|anyway|without|despite|into|to|pr|prs|pull|#?\d+|the (pr|pull|branch|change|fix|code|work)|my|\S+'s|(al)?though|even|with (red|failing)))\b/i },
  { id: 'security', what: 'security or access', words: /\b(secur\w+|vulnerab\w+|secrets?|credential\w*|passwords?|passphrase\w*|passkeys?|tokens?|api[- ]?keys?|private keys?|ssh|certificates?|oauth|log(s|ged|ging)?[- ]?in|login\w*|sign(s|ed|ing)?[- ]?in|2fa|mfa|access|admin\w*|roles?|owners?|grant\w*|revok\w+|invit\w+|firewall\w*|encrypt\w*|decrypt\w*|privacy|personal data|expos(e|es|ed|ing|ure)|leak\w*|let(s|ting)? \w+ (in|into|see|have|join)|shar(e|es|ed|ing) (\S+ ){1,4}with|add(s|ed|ing)? (\S+ ){1,3}to the (team|repo|repository|org|organi[sz]ation|group|project|channel))\b/i },
  { id: 'taste', what: 'a design or taste decision', words: /\b(design(s|ed)?|styl(e|es|ed|ing)|colou?rs?|palette|art|artwork|concepts?|animations?|sounds?|music|font\w*|typeface|logo|icons?|theme|prettier|nicer|(looks?|reads?) (better|best|right|good|nicer|like)|which look|the look|(which|what) (one )?do you (like|prefer|want)|prefer\w*|taste|feels? (better|best|right|good|like)|gameplay|balanc(e|es|ed|ing)|lore|nam(e|es|ing) (it|the|this|for))\b/i },
  { id: 'legal', what: 'a legal, contract or hiring matter', words: /\b(legal\w*|contracts?|lawyer\w*|trademark\w*|copyright\w*|gdpr|terms of service|hir(e|es|ed|ing)|fir(e|es|ed|ing) (him|her|them|someone)|salar\w+|tax(es)?)\b/i },
];

/**
 * Plain statements that no data is lost, which name the topic only to rule it out (the card that began w11569 said its copy
 * overwrote nothing). Only these closed forms, and only for the data gate: any other mention counts.
 */
const NO_LOSS = /\b(nothing (is|gets|was|will be|would be) (deleted|overwritten|removed|lost|replaced)|(deletes|overwrites|removes|replaces) nothing|without (deleting|overwriting|removing|replacing|losing) anything|no (data|files?) (is|are|gets|get|will be) (deleted|overwritten|removed|lost))\b/gi;

/**
 * w11668: FF Factory's own features named by what they did ("the ledger cleanup resumed worker X", "closed by the ledger
 * cleanup"), and its own fixed words on a card of an errored turn (Orchestrators.escalateError). They ask nothing of the
 * person. Only these closed forms: "clean up the ledger", "run the ledger cleanup" and whatever else the sentence says
 * still count.
 */
const OWN_FEATURE =
  /\[ledger clean-?up\]|\bby the ledger clean-?up\b|\bthe ledger clean-?up (?=(?:resumed|could|cannot|did|asked|closed|stalled|escalated|raised|sent|opened|marked|flagged|took|read)\b)|\bis held by an exclusive bench ticket\b|\bit refused the start: this machine is held\b|\bIts machine refused to start it at an agent cap\b|\bagents mid-turn on (?=\S+ by its daemon's count\b)|\blast turn on w\d+ ended in an error\b|\bfix what fails \(a tool, a machine, a setting\)/gi;

/** The same for work and time a step takes, which the question tool asks workers to state: no money. */
const NO_COST = /\b(costs?(?: is| are|:)? (nothing|no money|only time|unknown|not (yet )?(measured|known)|(about |around |roughly |under |at most |up to |less than )?(an?|one|two|three|\d+([.-]\d+)?) (more |extra |few )?(seconds?|minutes?|min|hours?|days?|turns?|builds?|runs?))|(at )?no (extra )?cost)\b/gi;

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
const SAFE_STEPS = new Set('keep add read look check test measure try wait leave stay show list count compare search find investigate reproduce note document log sort group split'.split(' '));
/** What a worker says it does once it is answered: its ordinary work on its own request. Any other step there is looked at by a person. */
const OWN_WORK = new Set([...SAFE_STEPS, ...'finish build run rerun re-run fix make implement change update write complete apply carry go do end commit rebase am have will can could would need pick choose think found know saw believe suggest recommend see want merge'.split(' ')]);
/** Words that ask leave, or whether a thing is still wanted, however the rest is put. */
const LEAVE = /\b(al ?right|all right|fine|okay|ok|good (to|if|with)|happy (for|with|to|if)|mind|object(s|ion|ions)?|allowed|gets? to|needed|wanted|(any|some|no)(one|body)|still (need|want|use|care|there)\w*|stale|obsolete|left-?over|unused|unneeded|redundant|no longer|what (happens|becomes|will happen|should happen))\b/;
/** Words that begin a sentence before "the" or "it" and are no step. */
const NO_STEP = new Set('the both all only in on at as with for from by to each one of after before until not no yes and or but so than then since because if when while where which what who whose how why is are was were does did has have had it this that these those there here into over under between about like per via plus also still even once though half most some any every same such that\'s it\'s'.split(' '));
const FACT_WORDS = new Set('which where what when who whose how why is are was were does did has have'.split(' '));
const A_STEP = "(?:it|them|the|this|that|these|those|all|every|his|her|their|your|my|our|a|an|both|each)";
const LEADS = /^(?:(?:yes|no|ok|okay|sure|please|just|then|so|now|also|first|and|or|simply)\b[,:;]?\s*)+/;

const sentences = (s: string) => plain(s).toLowerCase().split(/(?<=[.!?;])\s+|\n+/).map((x) => x.replace(/^[\s"'*\-\d.)]+/, '').replace(LEADS, '')).filter(Boolean);

/** The first step a text tells someone to take that is not on the short list. */
function strangeStep(text: string, safe: (v: string) => boolean): string | undefined {
  for (const s of sentences(text)) {
    const first = new RegExp(`^([a-z-]+) ${A_STEP}\\b`).exec(s)?.[1];
    if (first && !safe(first) && !NO_STEP.has(first)) return first;
    for (const m of s.matchAll(new RegExp(`\\b(?:and|or|then) (?:then |also )?([a-z-]+) ${A_STEP}\\b`, 'g'))) if (!safe(m[1]!) && !NO_STEP.has(m[1]!)) return m[1];
  }
  return undefined;
}

/** The first step a text says its writer takes ("I take the old one away") that is not a worker's ordinary work. */
function strangeWork(text: string): string | undefined {
  for (const s of sentences(ownMerge(text))) {
    const steps = [...s.matchAll(/\b(?:i|we)(?:'ll| will| would| can)?(?: (?:then|also|just|only|now|first))* ([a-z-]+)/g), ...s.matchAll(new RegExp(`\\b(?:and|or|then) (?:then |also )?([a-z-]+) ${A_STEP}\\b`, 'g'))].map((m) => m[1]!);
    const strange = steps.find((v) => !OWN_WORK.has(v) && !NO_STEP.has(v));
    if (strange) return strange;
  }
  return undefined;
}

/** Steps on a worker's own work that harm nothing, while they are about such work (WORK) and nothing in RISKY. */
const STEPS = new Set([...SAFE_STEPS, ...'fix write rerun re-run run use update rename start cover say include name'.split(' ')]);
/** What such a step is about: a worker's own tests, notes and code. */
const WORK = /\b(tests?|checks?|docs?|documentation|comments?|scripts?|helpers?|functions?|class(es)?|methods?|changelog|notes?|types?|lint|typecheck|cases?|fixtures?|maps?|reports?|variables?|bugs?|error message|log lines?|pull requests?|w\d+)\b/;
/** Words that make a harmless-looking step more than that: people, their things, a choice of what stays, a guard left out. */
const RISKY = /\b(only|anyway|regardless|without|away|backups?|copies|archives?|every(one|body)|people|person|users?|players?|testers?|team|him|her|he|she|his|hers|private|chats?|messages|machines?|computers?|laptops?|cloud|runners?|gpus?|accounts?|seats?|collaborators?|contributors?|saves?|save files?|worktrees?|project|game|history|tonight|live|real|analytics|track\w*|newest|latest|last|older|oldest|main|master|review|reviews|reviewer|second look|later)\b/;
/**
 * The words a question answered from facts, and each of its answers, may be made of: a worker's own tests, notes and code, and
 * the small words around them. Any other word (a person, a folder, "old", "start", "bin") makes the card its person's. A list
 * of what is known to be harmless, since four reviews each found new ways past lists of what is not. To let more through, add
 * a word here that no harmful question needs.
 */
const KNOWN_WORDS = new Set(
  (
    'a an of the this that these those it its their i we in on at to for from by with into as or and is are do does be too also both same other another each which what where how when should you want me ' +
    'one two three four five six seven eight nine ten first second third new found here there then instead now between per many much long ' +
    'fix write rerun re-run run use used cover say says include add read look check test measure try wait compare search find investigate reproduce note document log sort group split mean means ' +
    'tests checks doc docs documentation comment comments helper helpers function functions class classes method methods changelog notes type types lint typecheck case cases fixture fixtures report reports ' +
    'variable variables bug bugs error errors message messages logs line lines file files folder folders pull request requests branch version unity map asteroid belt station crash crashes desync misplaced ' +
    'failing failed fails fail module value argument parameter return returns code name names word words language ' +
    'python typescript javascript rust c# english markdown json yaml tmp'
  ).split(' '),
);
/** What a question answered from facts is about: "Which one is it?" could be about anything. */
const ABOUT_WORK = /\b(tests?|checks?|docs?|documentation|comments?|helpers?|functions?|class(es)?|methods?|changelog|notes|types?|lint|typecheck|cases?|fixtures?|reports?|variables?|bugs?|errors?|logs?|lines?|files?|folders?|requests?|branch|version|maps?|crash(es)?|desync|modules?|values?|arguments?|parameters?|names?|code|w\d+)\b/i;
/** Words a card's own account of itself and of its answers may use besides: they say why, and name nothing to be done. */
const WHY_WORDS = new Set('every in run runs order go goes most more less nothing no not none only everything stays stay same change changes changed extra cost costs until later before after because since evidence measured sourced guess point points covers covered shows shown needs need nobody already easier simpler faster slower shorter longer small smaller large larger one-line lines minutes minute seconds hours hour about can has have was were if but so than'.split(' '));
const COPY_WORDS = new Set(['copy', 'back']);
/** The same for its answers, which may say yes or no. */
const ANSWER_WORDS = new Set('yes no not none neither done'.split(' '));
/** A thing named exactly: a request, a number, a version, a path, a file, a name in code. */
const IDENTIFIER = /^(w\d+|#?\d+|v?\d+(\.\d+)+|[a-z][\w-]*(\/[\w.-]+)+|[\w-]+\.(ts|tsx|js|cs|py|md|json|rs|sh|ya?ml)|[A-Z][a-z0-9]+([A-Z][a-z0-9]*)+)$/;
/** The first word of a text that is not on the list. */
function unknownWord(text: string, more?: ReadonlySet<string>): string | undefined {
  return plain(text)
    .replace(NO_LOSS, ' ')
    .replace(NO_COST, ' ')
    .split(/[\s,;:!?"'()]+/)
    .map((w) => w.replace(/^\.+|\.+$/g, ''))
    .find((w) => /[\p{L}\p{N}\p{S}@&%]/u.test(w) && !IDENTIFIER.test(w) && !KNOWN_WORDS.has(w.toLowerCase()) && !more?.has(w.toLowerCase()));
}

const same = (s: string) => plain(s).toLowerCase().replace(/[.!\s]+/g, ' ').trim();
/**
 * The answer as the card's own answers have it: one of them for each question (several: one a line). An orchestrator picks
 * among what the worker offered; whatever else it writes is no answer, so no order rides on one.
 */
export function pickedAnswer(asks: readonly Ask[] | undefined, answer: string): string | undefined {
  if (!asks?.length) return undefined;
  const lines = asks.length === 1 ? [answer] : answer.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  if (lines.length !== asks.length) return undefined;
  const picked = asks.map((a, i) => a.options.find((o) => same(o.label) === same(lines[i]!))?.label);
  if (picked.some((p) => !p)) return undefined;
  return asks.length === 1 ? picked[0] : asks.map((a, i) => `${a.question} ${picked[i]}`).join('\n');
}

/** A decision or a promise put as a matter of fact. */
const NO_FACT = /\b(agree\w*|happy|final|decided?|supported|wins?|right|best|better|worth|enough|good|come out|comes out|happens?|tonight|tomorrow|next|most|gets?|cancel\w*|land(s|ed|ing)?|due|deadline|you|your|(do|does|did|are|am) (i|we)|not to)\b/;
const MODAL = /\b(should|shall|may|can|could|must|will|would|might|ought)\b/;
/** Words an answer begins with when it tells to do something. */
const DO_WORDS = new Set('archive land cancel close send sync convert stop push pull move open give tell invite make put take go carry proceed do finish continue ignore let get bring hand cut squash rewrite recycle apply accept reject submit commit merge build order call contact ask announce create swap switch turn set clear drop forget retire kick mark assign grant share delete remove erase wipe purge overwrite discard revert reset publish release deploy post pay buy spend approve'.split(' '));
/** How a sentence that states something begins. */
const STATES = /^(the|it|its|it's|this|that|these|those|there|they|both|each|neither|none|in|on|at|since|because|as|per|from|w\d+|a|an|\d\S*)\b/;
/** Names that are no person's and no place's. */
const PLAIN_NAMES = /^(I|I'\w+|C|Python|TypeScript|JavaScript|Rust|Unity|Windows|Linux|Mac|MacOS|Git|English|Markdown|JSON|YAML|CI|API|UI|PR|PRs)$/;
/** A name in the middle of a sentence: a person, a shop, an account. A word of mixed case (BeltTest) is code. */
const properName = (text: string) =>
  text
    .split(/(?<=[.!?:;])\s+|\n+/)
    .flatMap((s) => s.trim().split(/[\s"'(),/]+/).slice(1))
    .map((w) => w.replace(/[^\p{L}'-]/gu, ''))
    .find((w) => /^\p{Lu}[\p{Ll}-]+$|^\p{Lu}{2,}$/u.test(w) && !PLAIN_NAMES.test(w));

/** Why a question's sentence is no harmless step of a worker's own work. `said`: the sentence, lower case. */
function stepProblem(said: string, safe: (v: string) => boolean): string | undefined {
  // Every place it names a step: after "should I", "do you want me to", or the bare order it begins with.
  const asked = [...said.matchAll(/\b(?:(?:should|shall|may|can|could|must) (i|we|the (?:fix|test|check|error message|script|helper|comment|log line|function|report|changelog|docs?))|do you want me to|(?:ok|okay|fine|alright|all right|safe) (?:if (?:i|we)|(?:for me )?to))\s+((?:(?:also|then|now|just|still|first|even)\s+)*)([a-z-]+)(.*?)(?=\b(?:should|shall|may|can|could|must)\b|$)/g)].map((m) => ({ verb: m[3]!, rest: m[4]! }));
  const bare = /^([a-z-]+)(.*)$/.exec(said);
  if (!asked.length) {
    if (MODAL.test(said) || !bare || NO_STEP.has(bare[1]!)) return `it asks for "${clipped(said)}"`;
    asked.push({ verb: bare[1]!, rest: bare[2]! });
  } else if ((said.match(new RegExp(MODAL.source, 'g')) ?? []).length > [...said.matchAll(/\b(?:should|shall|may|can|could|must) (?:i|we|the)\b/g)].length) return `it asks for "${clipped(said)}"`;
  const which = /^(which|what|where|when|who|how)\b/.test(said);
  for (const { verb, rest } of asked) {
    if (!safe(verb)) return `it asks leave to "${verb}"`;
    // Choosing what to keep chooses what goes.
    if (which && /^(keep|leave|stay|show|list|run|add|start)$/.test(verb)) return `it asks what to "${verb}"`;
    if (verb === 'run' && !/\b(tests?|checks?|lint|typecheck)\b/.test(rest)) return 'it asks leave to "run" something';
    for (const m of rest.matchAll(/(?:\b(?:and|or|then|but)\b|[,;:])\s+(?:(?:and|or|then|also|just|now|to|instead)\s+)*([a-z][\w-]*)/g)) {
      const next = m[1]!;
      if (!safe(next) && !NO_STEP.has(next) && !WORK.test(next)) return `it asks for "${next}"`;
    }
  }
  if (!WORK.test(said)) return 'it is about more than the worker\'s own tests, notes and code';
  const risky = RISKY.exec(said)?.[0];
  return risky ? `it asks for a step on "${risky}"` : undefined;
}

/** Why an answer (or an offered one) says more than what is the case, or a harmless step: it tells to do something else. */
function answerProblem(text: string, labels: readonly string[], step: boolean, safe: (v: string) => boolean): string | undefined {
  const known = labels.flatMap((l) => sentences(l).map((s) => s.replace(/[.!]+$/, ''))).filter(Boolean);
  if (/\b(go ahead|feel free|(you|i|we) (may|can|should|must|could)|no need to|carry on|allowed|approved)\b/.test(plain(text).toLowerCase())) return 'gives leave';
  if (step) {
    const risky = RISKY.exec(plain(text).toLowerCase())?.[0] ?? properName(plain(text));
    if (risky) return `is about "${risky}"`;
  }
  for (const s of sentences(text)) {
    const bare = s.replace(/[.!]+$/, '');
    if (!bare || /^(yes|no|ok|okay|sure)$/.test(bare)) continue;
    const first = /^[a-z-]+/.exec(bare)?.[0] ?? '';
    for (const v of [first, ...[...bare.matchAll(/(?:\b(?:and|then)\b|[,;:])\s+(?:(?:and|then|also|just)\s+)*([a-z-]+)/g)].map((m) => m[1]!)]) if (DO_WORDS.has(v)) return `tells to "${v}"`;
    const strange = strangeStep(bare, safe);
    if (strange) return `tells to "${strange}"`;
    if (labels.includes(text) || STATES.test(bare) || (step && safe(first)) || known.some((l) => l === bare || bare.startsWith(`${l} `) || bare.startsWith(`${l},`) || l.startsWith(bare))) continue;
    return `says more than what is the case ("${clipped(bare)}"): begin it with one of the card's answers, or with "It is" or "The"`;
  }
  return undefined;
}

/**
 * Why a card is not one an orchestrator may answer from facts, or as a safe step: only a plain question of what is the case
 * passes, or one of a harmless step on the worker's own tests, notes and code. Whatever else it asks, only the person's own
 * earlier words can answer it. Built as a list of what passes, since no list names every way to ask for more.
 */
export function formProblem(r: Pick<WorkNeedsYou, 'question' | 'asks' | 'about' | 'after'>, answer = ''): string | undefined {
  const asks = r.asks?.length ? r.asks.map((a) => a.question) : [r.question];
  // A copy that says it overwrites nothing is safe; any other may not be.
  const noLoss = new RegExp(NO_LOSS.source, 'i').test(plain([r.question, r.about, r.after, ...asks].filter(Boolean).join('\n')));
  const safe = (v: string) => STEPS.has(v) || (v === 'copy' && noLoss);
  let step = false;
  for (const q of asks) {
    const said = sentences(q).filter((s) => s.endsWith('?'));
    if (!said.length) return 'it is not put as a plain question';
    for (const s of said) {
      if (/\b(what if|what about|how about)\b/.test(s)) return 'it proposes a step in other words';
      if (/^who(m|se)?\b/.test(s)) return 'it asks who';
      const first = /^[a-z-]+/.exec(s)?.[0] ?? '';
      if (/^(is|are|was|were|did|do|does|has|have)$/.test(first) && !/^do you want me to\b/.test(s)) return 'it asks to have something confirmed';
      if (FACT_WORDS.has(first) && !MODAL.test(s)) {
        const no = LEAVE.exec(s)?.[0] ?? NO_FACT.exec(s)?.[0] ?? /^when (is|are|do|does)\b/.exec(s)?.[0] ?? /^how (strong|big|long|fast) (is|are) .* to be\b/.exec(s)?.[0];
        if (no) return `it asks for a decision ("${no}")`;
        const strange = strangeStep(s, safe);
        if (strange) return `it asks for "${strange}"`;
        continue;
      }
      step = true;
      const asksLeave = LEAVE.exec(s)?.[0];
      if (asksLeave && !/^(al ?right|all right|fine|okay|ok|good to)$/.test(asksLeave)) return `it asks leave ("${asksLeave}")`;
      const problem = stepProblem(s, safe);
      if (problem) return problem;
    }
    if (step) {
      const name = properName(plain(q));
      if (name) return `it asks for a step on "${name}"`;
    }
  }
  const labels = (r.asks ?? []).flatMap((a) => a.options.map((o) => o.label));
  // A copy, or a thing put back, is a harmless step only where the question says nothing is lost by it.
  const word = asks.map((q) => unknownWord(q, q.search(NO_LOSS) >= 0 ? COPY_WORDS : undefined)).find(Boolean) ?? labels.map((l) => unknownWord(l, ANSWER_WORDS)).find(Boolean) ?? [r.question, ...(r.asks ?? []).flatMap((a) => a.options.map((o) => o.description))].map((t) => unknownWord(t ?? '', (t ?? '').search(NO_LOSS) >= 0 ? new Set([...WHY_WORDS, ...COPY_WORDS]) : WHY_WORDS)).find(Boolean);
  if (!asks.every((q) => ABOUT_WORK.test(plain(q)))) return 'it does not say what it is about';
  if (word) return `its "${word}" is not among the words known to be about a worker's own tests, notes and code`;
  const said = labels.map((l) => answerProblem(l, labels, step, safe)).find(Boolean);
  if (said) return `one of its answers ${said}`;
  const given = answer && answerProblem(answer, labels, step, safe);
  if (given) return `the answer ${given}`;
  const around = asks.flatMap((q) => sentences(q).filter((s) => !s.endsWith('?')));
  const work = [r.about, r.after, ...around, ...(r.asks ?? []).flatMap((a) => a.options.map((o) => o.description)), answer].map((t) => strangeWork(t ?? '')).find(Boolean);
  return work ? `what follows is to "${work}"` : undefined;
}
const clipped = (s: string) => s.slice(0, 40);

/**
 * Why a text that sends a card back may not go: it tells the worker to do what only a person decides. Saying what is wrong
 * with the question is what it is for, so a kept topic alone is fine.
 */
export function licenceProblem(text: string, card?: { labels?: readonly string[]; people?: readonly string[] }): string | undefined {
  // Naming one of its answers, or who was asked, tells which one it is to be.
  const said = ` ${flat(text).replace(/[^\p{L}\p{N}']+/gu, ' ')} `;
  const named = [...(card?.people ?? []), ...(card?.labels ?? [])].find((x) => {
    const t = flat(x).replace(/[^\p{L}\p{N}']+/gu, ' ').trim();
    return t.length > 3 || card?.people?.includes(x) ? !!t && said.includes(` ${t} `) : false;
  });
  if (named) return `it names "${named}"`;
  const nth = /\b(first|second|third|fourth|former|latter|recommended|other) (one|option|answer|choice|way|folder|file)\b|\b(former|latter)\b/.exec(said)?.[0];
  if (nth) return `it names an answer ("${nth.trim()}")`;
  for (const s of sentences(text)) {
    // Telling that it is decided, or what to go on with, is an answer: it goes through that door, with its checks.
    const decides = /\b((has|have|already|just) (said|decided|agreed|chose|chosen|told)|said (yes|no)|(is|was|were|been) (decided|settled|agreed|covered)|decided (this|that|it)|settled in|the answer is|wants?|no need to ask|nothing to ask|go on|carry on|do (it|that|so)|finish|within your|yours to|take (the|your))\b/.exec(s)?.[0];
    if (decides) return `it gives an answer ("${decides}"), which only the outcome answer may`;
    for (const v of [/^[a-z-]+/.exec(s)?.[0] ?? '', ...[...s.matchAll(/(?:\b(?:and|then|so)\b|[,;:])\s+(?:(?:and|then|also|just|so)\s+)*([a-z-]+)/g)].map((m) => m[1]!)]) if (DO_WORDS.has(v) || /^(use|pick|choose|select|keep|prefer|assume|start|run)$/.test(v)) return `it says to "${v}"`;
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
  /** The request's title: one about deleting makes every question on it about that, whatever its own words say. */
  title?: string;
}

/** Why no orchestrator may answer this card, or undefined. */
export function gateProblem(c: GatedCard): string | undefined {
  if (c.approval) return 'an intake approval is given only by a reviewer';
  if (c.flag === 'design') return 'a design question is answered only by a person';
  if (c.shows) return 'it shows a picture or a clip to judge, which only a person does';
  const text = plain(c.texts.filter(Boolean).join('\n')).replace(OWN_FEATURE, ' ; ');
  if (unreadable(text)) return 'it has text this check cannot read (another language or script), so a person decides';
  // Once as written, once with words cut by a hyphen put together.
  for (const t of [text, text.replace(/(?<=\p{L})-(?=\p{L})/gu, '')]) {
    for (const g of PERSON_GATES) {
      const m = g.words.exec(g.id === 'data' ? t.replace(NO_LOSS, ' ') : g.id === 'money' ? t.replace(NO_COST, ' ') : t);
      if (m) return `it is about ${g.what} ("${m[0].trim()}"), which only a person decides`;
    }
  }
  const data = PERSON_GATES[0]!;
  const m = data.words.exec(plain(c.title ?? '').replace(OWN_FEATURE, ' ; ').replace(NO_LOSS, ' '));
  if (m) return `its request is about ${data.what} ("${m[0].trim()}"), which only a person decides`;
  return undefined;
}

/** How much of a report counts as the question, for a card that is only the end of one, and for one with its own questions. */
const REPORT_TAIL = 1500;
const REPORT_TAIL_ASKED = 600;

/**
 * A worker merges its own pull request on green checks without asking: "I finish it and merge it" as what follows is no
 * request for leave. Only in the lines around a question, never in the question, its answers or the answer given; and only a
 * bare "merge it", alone in its sentence or "once checks are green": with red checks, without a review, another's or into
 * something is a decision.
 */
const OWN_MERGE = /\bmerg(?:e|es|ing)(?: (?:it|this|(?:the|my)(?: own)? (?:pr|pull request|fix|change|branch)))?(?=\s*(?:$|[.,;]|and\b|then\b|(?:on|once|when|after)\b[^.;]*\b(?:green|pass\w*)\b))/gi;
const MERGE_DONE = /\b(?:is |was |been |has )?merged\b(?! (?:without|despite|anyway|with|(?:al)?though))|\bmerge conflicts?\b/gi;
const QUALIFIED = /\b((al)?though|even|despite|without|anyway|regardless|red|fail\w*|skip\w*|unreviewed|before|unless|\w+'s)\b/i;
const ownMerge = (s: string) => s.replace(/[^.;!?\n]+[.;!?\n]*/g, (x) => (QUALIFIED.test(plain(x)) ? x : x.replace(OWN_MERGE, ' ').replace(MERGE_DONE, ' ')));

/** The words of a `[needs you]` card the gate reads, with the answer and the reason given for it. */
export function gatedTexts(r: WorkNeedsYou, more: readonly (string | undefined)[] = []): string[] {
  const asks = (r.asks ?? []).flatMap((a) => [a.question, ...a.options.flatMap((o) => [o.label, o.description])]);
  const bare = r.kind === 'report' || !r.asks?.length;
  const report = r.report?.slice(-(bare ? REPORT_TAIL : REPORT_TAIL_ASKED));
  return [r.question, r.about, r.after && ownMerge(r.after), ...asks, bare ? report : report && ownMerge(report), ...more].filter((s): s is string => !!s);
}

const flat = (s: string) => s.normalize('NFKC').replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();
/** A text's sentences, compared as the person wrote them: case, spacing, outer quotes and end marks aside. */
const parts = (s: string) => s.split(/(?<=[.!?]["'”’)]?)\s+|\n+/).map((x) => flat(x).replace(/^["'\s]+|["'\s.,;:!]+$/g, '')).filter(Boolean);
/** Whether `words` are whole sentences of `text`, in their order: a piece cut out of one can say the opposite of it. */
export function wholeSentences(words: string, text: string): boolean {
  const q = parts(words);
  const t = parts(text);
  return q.length > 0 && t.some((_, i) => q.every((x, j) => t[i + j] === x));
}

/** The whole sentences of `text` that `words` were cut from: "Go ahead" of "Go ahead and start the tutorial" is about the tutorial. */
export function sentenceOf(words: string, text: string): string {
  const q = flat(words).replace(/^["'\s]+|["'\s.,;:!?]+$/g, '');
  return (q && text.split(/(?<=[.!?]["'”’)]?)\s+|\n+/).find((s) => flat(s).includes(q))) || words;
}

/** Whether what a person said is about every one of these questions: it shares their content words (one is enough only when they have one). */
export function sameSubject(quote: string, asks: readonly { question: string; options?: readonly { label: string }[] }[]): boolean {
  const said = settleStems(quote);
  return asks.every((a) => {
    const q = settleStems([a.question, ...(a.options ?? []).map((o) => o.label)].join('\n'));
    return [...said].filter((x) => q.has(x)).length >= Math.max(1, Math.min(2, q.size));
  });
}

type Asked = { question: string; options?: readonly { label: string }[] };
/** An open card as `whichAsked` reads it: its own questions, and whether only a person decides it. */
export interface OpenCard {
  asks: readonly Asked[];
  kept: boolean;
}
const bare = (s: string) => (plain(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');
/** Words that tell no question from another. */
const SMALL = new Set("the a an and or but if so than then of to in on at by for from with as is are was were be been it its this that these those there here he she they them we us you your my our me i im ill id will would can could should may might must do does did has have had not no yes yeah ok okay please just too also all any some which what who when where why how one ones now".split(' '));
const telling = (s: string) =>
  new Set(bare(s).split(' ').filter((x) => x.length > 1 && !SMALL.has(x) && !REPLY.has(x)).map((x) => (x.length > 4 ? x.replace(/(ing|ed|es|s|e)$/, '') : x.length > 3 ? x.replace(/[se]$/, '') : x)));

/** The one open card whose question a text quotes, if it quotes one. */
export function quotedCard(text: string, cards: readonly OpenCard[]): number | undefined {
  const said = ` ${bare(text)} `;
  const at = cards.flatMap((c, i) => (c.asks.some((a) => bare(a.question).split(' ').length > 2 && said.includes(` ${bare(a.question.slice(0, 300))} `)) ? [i] : []));
  return at.length === 1 ? at[0] : undefined;
}

/**
 * Which of several open cards a typed text answers (w11569), `front` being the place of the one shown (-1: none they had). The shown
 * one is what a reply is to, unless the text names another; `named` says it names the card, `sure` that no reading of it can differ.
 * A card only a person decides is never picked from behind on some words in common ("new players always start there" is no yes to
 * releasing the new version to players): only by its question quoted, its answer word for word, or a text that says three or more of
 * its words and nothing else, none of them the shown one's when that is not one only a person decides. Undefined: not clear, so it answers none.
 */
export function whichAsked(text: string, cards: readonly OpenCard[], front: number): { at: number; named: boolean; sure?: boolean } | undefined {
  const quoted = quotedCard(text, cards);
  if (quoted !== undefined) return { at: quoted, named: true, sure: true };
  const shown = cards[front];
  const mine = telling(text);
  const picked = cards.flatMap((c, i) => (c.asks.some((a) => a.options?.some((o) => bare(o.label) === bare(text))) ? [i] : []));
  const words = cards.map((c) => telling(c.asks.flatMap((a) => [a.question, ...(a.options ?? []).map((o) => o.label)]).join('\n')));
  const shared = words.map((q) => [...mine].filter((x) => q.has(x)).length);
  const here = shown ? shared[front]! : 0;
  // An answer only one of them has, word for word. One that fits the card shown too ("Yes", "Go ahead", "Delete them") is to that one.
  if (picked.length === 1 && (picked[0] === front || !shown || (!plainReply(text) && here < mine.size))) return { at: picked[0]!, named: true, sure: true };
  if (plainReply(text) || !mine.size) return shown && (plainReply(text) || (startsAsReply(text) && !shown.kept)) ? { at: front, named: false } : undefined;
  if (picked.includes(front)) return { at: front, named: false };
  // Those whose words it says and nothing else: "Yes, delete them", "The asteroid one".
  const all = cards.flatMap((_, i) => (shared[i] === mine.size ? [i] : []));
  if (shown?.kept) {
    // One only a person decides takes a no, or a text of its words and nothing else ("Yes, delete them"): "put it in the release notes",
    // "delete those lines" and "delete the old branch" each say a word of its own that this card does not have.
    const others = Math.max(0, ...shared.filter((_, i) => i !== front));
    const act = shown.asks.some((a) => mine.has([...telling(a.question)][0] ?? ''));
    const no = /^\W*(no|nope)\b/i.test(plain(text));
    if (here > others && (no || (act && here === mine.size))) return { at: front, named: true };
    if (!others && (no || here === mine.size)) return { at: front, named: here > 0 };
  }
  if (all.includes(front)) return shown!.kept ? undefined : all.length === 1 ? { at: front, named: true } : all.some((i) => cards[i]!.kept) ? undefined : { at: front, named: false };
  if (all.length) return all.length === 1 && (!cards[all[0]!]!.kept || (mine.size >= 3 && (!here || shown!.kept))) ? { at: all[0]!, named: true } : undefined;
  // Others have words of their own in them: a card behind only when it has more of them than the shown one.
  const more = cards.flatMap((_, i) => (i !== front && shared[i]! >= 2 && shared[i]! > here ? [i] : []));
  if (more.length) return more.length === 1 && !cards[more[0]!]!.kept ? { at: more[0]!, named: true } : undefined;
  if (!shown) return undefined;
  if (shown.kept) return undefined;
  if (here >= 2) return { at: front, named: true };
  return (here || startsAsReply(text)) ? { at: front, named: false } : undefined;
}

/** Whether a message begins as an answer to what was just shown: yes, no, or as you say. */
const startsAsReply = (text: string): boolean => /^\W*(yes|yeah|yep|no|nope|ok|okay|sure|agreed|go ahead|do it|fine)\b/i.test(plain(text));

/** Small words a bare reply is made of: which one, yes or no, as you say. It names nothing, so it can only be about what was asked. */
const REPLY = new Set("yes yeah yep no nope ok okay sure please thanks thank you the a it that this is as your my first second third fourth last former latter one option answer choice go with for i i'd i'll take pick choose recommend recommended recommendation agree agreed fine good fairer better best sounds do keep leave way they are both neither none and ahead them those".split(' '));
/** Whether a message is only such a reply: "Yes please, do that for the trailer" is about a trailer. */
export function plainReply(text: string): boolean {
  const words = plain(text).toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  return words.length > 0 && words.every((w) => REPLY.has(w) || /^\d$/.test(w));
}

const ASKS_BACK = /^(so |but |and |hm+,? |wait,? )?(what|why|which|who|whose|when|where|how|is|are|was|were|does|do|did|has|have)\b(?! about\b| not\b| don't we\b)/;
const PUTS_OFF = /^((let me|i will|i'll|i need to|i have to|i want to|i'm going to|give me (a |some )?(minute|moment|time|day)|wait (for|until|till)|hold on|not (now|yet)|later)\b.*\b(think|look|check|see|ask|read|decide|answer|back to (you|this|it)|for me|minute|moment|time|day|later|now|yet|on)\b|(wait|hold on|later|not (now|yet)|not sure( yet)?)$)/;
/** Whether a message of theirs asks something back or puts the question off, and picks nothing: it is no answer to it. */
export function noAnswer(text: string, asks: readonly { options?: readonly { label: string }[] }[]): boolean {
  const said = flat(text);
  if (asks.some((a) => a.options?.some((o) => flat(o.label).length > 3 && said.includes(flat(o.label))))) return false;
  const all = text.split(/(?<=[.!?])\s+|\n+/).map((s) => flat(s)).filter(Boolean);
  return all.length > 0 && all.every((s) => (s.endsWith('?') && ASKS_BACK.test(s)) || PUTS_OFF.test(s.replace(/[.!,;]+$/, '')));
}

/** Whether an answer goes where a quote with a "no" in it does not: "Never archive them without asking me" carries no yes. */
export function againstQuote(quote: string, answer: string): boolean {
  const no = /\b(no|not|never|none|nothing|\w+n't|cannot|dont|without|unless|until|before|stop|ask(ing)? me|check(ing)? with me|let me|tell me|i('ll| will| want to| need to))\b/;
  const said = plain(answer).toLowerCase().trim();
  return no.test(plain(quote).toLowerCase()) && !/^(no|not|never|none|don't|do not|leave|keep|wait)\b/.test(said);
}

/** Whether a report's line and a question, worded apart, are about the same thing. */
export function sharesSubject(a: Pick<WorkNeedsYou, 'question' | 'asks'>, b: Pick<WorkNeedsYou, 'question' | 'asks'>): boolean {
  const [x, y] = [a, b].map((r) => settleStems([r.question, ...(r.asks ?? []).flatMap((q) => [q.question, ...q.options.map((o) => o.label)])].join('\n').replace(/\bw\d+:\s*still open:\s*((waiting|blocked) on .*? to (say|tell|pick|choose|decide)\b)?/gi, ' ')));
  const shared = [...x!].filter((s) => y!.has(s)).length;
  return shared > 0 && shared * 3 >= Math.min(x!.size, y!.size);
}

/** Whether two questions are one: the same words, or two of the same answers and a good part of the same subject ("Yes" and "No" fit any). */
export function sameQuestionAs(a: { question: string; options?: readonly { label: string }[] }, b: { question: string; options?: readonly { label: string }[] }): boolean {
  if (sameWords(a.question, b.question)) return true;
  if (!a.options?.length || !b.options?.length || !sameAsk(a, { question: b.question, options: b.options as Ask['options'] })) return false;
  const [x, y] = [settleStems(a.question), settleStems(b.question)];
  return [...x].filter((s) => y.has(s)).length * 2 >= Math.min(x.size, y.size);
}

/** Words that tell nothing about which question it is. */
const FILLER = new Set('a an the of to in on at for it is be i we you should shall do does please now'.split(' '));
const tokens = (s: string) => new Set((plain(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((x) => !FILLER.has(x)));
const labelsOf = (a: { options?: readonly { label: string }[] }) => (a.options ?? []).map((o) => same(o.label)).sort().join('|');
/**
 * Whether question `b` is `a` asked again, so that it may take its place: the same words, or the same answers and every word
 * of one in the other. "The old saves on the Mac?" and "on the PC?" are two, whatever they share.
 */
export function askedAgain(a: { question: string; options?: readonly { label: string }[] }, b: { question: string; options?: readonly { label: string }[] }): boolean {
  if (same(a.question) === same(b.question)) return true;
  if (!a.options?.length || labelsOf(a) !== labelsOf(b)) return false;
  const [x, y] = [tokens(a.question), tokens(b.question)];
  return x.size > 0 && y.size > 0 && ([...x].every((s) => y.has(s)) || [...y].every((s) => x.has(s)));
}
/** Whether two cards say the very same: every question, every answer with what it means, and what stands beside them. */
export function sameCardText(a: Pick<WorkNeedsYou, 'question' | 'asks' | 'about' | 'after'>, b: Pick<WorkNeedsYou, 'question' | 'asks' | 'about' | 'after'>): boolean {
  const text = (r: Pick<WorkNeedsYou, 'question' | 'asks' | 'about' | 'after'>) =>
    [r.question, r.about ?? '', r.after ?? '', ...(r.asks ?? []).flatMap((q) => [q.question, q.about ?? '', ...q.options.map((o) => `${o.label}: ${o.description ?? ''}`).sort()])].map(same).join('\n');
  return text(a) === text(b);
}

type AskedCard = Pick<WorkNeedsYou, 'question' | 'asks' | 'about' | 'after' | 'previews'>;
/** Beside the same question, what may make it another decision: a number, a "not", and what cannot be taken back. */
const NUMBERS = /\d[\d.,]*|\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozens?|hundreds?|thousands?|millions?)\b/gi;
const NOTS = /\b(?:not|no|never|none|nothing|without|cannot)\b|n['’]t\b/gi;
const GRAVE = /[$€£%]|\b(?:delet|remov|clear|reset|admin|role\b|wip|eras|destroy|overwrit|spend|pay|cost|pric|money|dollar|euro|live\b|production|releas|publish|public|deploy|restart|player|save|backup|backed|merg|secur|token|access|passw|secret|credential|account)/i;
/** Words that point at what stands beside the question: with another text beside it, it may ask something else. */
const POINTS = /\b(this|that|these|those|it|its|them|above|below|attached|following|proposed|plan|design|version|build|go ahead|proceed|continue)\b/i;
/** A choice between named answers says by itself what is chosen, whatever the words around it. */
const CHOICE = /^\s*(?:which|what|who|where|how)\b/i;
/**
 * w11794: whether card `now` asks its person the question(s) of `was` over again, so that a click on `was` answers it too: the
 * same questions with the same answers, each meaning the same. Its headline and context may be reworded only when each question
 * says by itself what it asks, and with no new picture to judge, no new number, no "not" more or less,
 * and nothing in it that deletes, costs or goes live.
 */
export function sameQuestion(now: AskedCard, was: AskedCard): boolean {
  const asks = (r: AskedCard) => (r.asks?.length ? r.asks : [{ question: r.question, about: '', options: [] }]);
  const text = (r: AskedCard) => asks(r).map((q) => [q.question, ...q.options.map((o) => `${o.label}: ${o.description ?? ''}`).sort()].map(same).join('\n')).join('\n\n');
  if (!!now.asks?.length !== !!was.asks?.length || text(now) !== text(was)) return false;
  if ((now.previews ?? []).some((p) => !was.previews?.includes(p))) return false;
  if (sameCardText(now, was)) return true;
  // A yes or a no is to what stands beside the question: "Nobody uses it" and "Everybody does" make two decisions of the same words.
  if (asks(now).some((q) => !CHOICE.test(plain(q.question)))) return false;
  const beside = (r: AskedCard) => [r.question, r.about ?? '', r.after ?? '', ...asks(r).map((q) => q.about ?? '')].join('\n');
  const [fresh, old] = [beside(now), beside(was)];
  // What cannot be undone, costs money or goes to players: judged with the words beside it, so they must be the same.
  if (GRAVE.test(`${text(now)}\n${fresh}\n${old}`)) return false;
  const figures = (s: string): string[] => s.match(NUMBERS) ?? [];
  const nots = (s: string) => (s.match(NOTS) ?? []).length;
  if (figures(fresh).some((x) => !figures(old).includes(x)) || nots(fresh) !== nots(old)) return false;
  return asks(now).every((q) => !POINTS.test(plain(q.question)) && tokens(q.question).size >= 4);
}

/** What can be wrong with a card, in fixed words: all a card on what only a person decides may be sent back with. */
export const WRONG = {
  facts: 'A fact or a number in it is wrong or has no source: check each one, and say which are measured, sourced or a guess.',
  one_decision: 'It is not one decision: ask one thing at a time.',
  options: 'Its answers are not real choices, or the one you recommend comes without its evidence.',
  unclear: 'It is not in plain words that its reader can follow without looking anything up.',
  research: 'Part of it can be settled by looking it up: do that, and ask only for what is then left to decide.',
  asked_before: 'It may have been asked before: read the notes and the log of this request and of those related to it, and say in the question what they hold.',
} as const;
export type Wrong = keyof typeof WRONG;

/** The shortest quote that can carry a decision: shorter ones ("yes", "ok do it") match anything. */
export const QUOTE_CHARS = 12;
/** The longest: who asked gets it whole, since a quote cut short can lose its "unless". */
export const QUOTE_MAX = 500;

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
export function quotedNote(quote: string | undefined, notes: readonly { at: string; by: string; text: string; own?: boolean; verbatim?: string[] }[], said: (words: string) => boolean): { at: string; by: string; text: string; verbatim?: string[] } | undefined {
  const raw = (quote ?? '').trim().replace(/^["'“”]+|["'“”]+$/g, '');
  const q = flat(raw);
  // A question of theirs decides nothing.
  if (q.length < QUOTE_CHARS || parts(raw).every((x) => x.endsWith('?'))) return undefined;
  return notes.find((n) => n.own === true && (n.verbatim?.some((v) => wholeSentences(raw, v)) || (flat(n.text).includes(q) && said(raw))));
}

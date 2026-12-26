// What an orchestrator may never answer for a person (w11569, server/cardReview.ts). lothsahn: "you're empowered to
// automatically answer questions you know the answer to. For things you really need our opinion on, feel free to ask."
//
// These are the decisions FF Factory's other rules already keep for a person's own words or approval. The check reads the
// card's words and the answer's, and fails safe: a word of a kept topic anywhere refuses the answer, and the card goes to
// its person instead, which costs them one card; the other mistake would act without them. Nothing here can approve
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
  { id: 'data', what: 'deleting, overwriting or discarding data', words: /\b(delet\w*|eras(e|es|ed|ing|ure)|overwr\w+|wip(e|es|ed|ing)|purg\w+|destroy\w*|discard\w*|drop(s|ped|ping)?|truncat\w+|prun(e|es|ed|ing)|remov(e|es|ed|ing|al)|clean(ing|ed|s)?[- ]?up|trash\w*|format(ting)? the (disk|drive)|reset(s|ting)?|force[- ]?push\w*|roll(ing|ed|s)?[- ]?back|revert\w*|throw(ing|s|n)? away|los(e|es|ing) (data|work|files?|saves?|progress)|replac(e|es|ed|ing) (the|their|your|its|his|her|a|an|all|existing|old)\b)/i },
  { id: 'money', what: 'spending money', words: /(\b(spend\w*|spent|pay(s|ing|ment|ments)?|paid|buy(s|ing)?|bought|purchas\w+|pric(e|es|ed|ing)|cost(s|ing)?|budget\w*|invoice\w*|subscri\w+|billing|billed|refund\w*|licen[cs]es?|credits?|dollars?|usd|eur|euros?|spend(ing)? cap)\b|[$€£]\s?\d)/i },
  { id: 'publish', what: 'publishing or speaking in someone\'s name', words: /\b(publish\w*|post(s|ed|ing)?|announc\w+|tweet\w*|e-?mails?|e-?mailed|emailing|discord|steam|itch|press|newsletter|patch notes|reply|replies|replying|repl(y|ied) to|send(s|ing)? (it|them|this|a message|the message)|messag(e|es|ing) (to )?(players?|users?|customers?|testers?|them)|store page|trailer|blog|social media|make (it|this) public|public(ly)?|open[- ]?sourc\w+)\b/i },
  { id: 'release', what: 'a release, a deploy or what goes live', words: /\b(releas\w*|deploy\w*|ship(s|ped|ping)?|go(es|ing)? live|roll(s|ed|ing)?[- ]?out|launch\w*|default branch|production|prod|version bump|hotfix\w*|live (build|branch|portal|server|site))\b/i },
  { id: 'settings', what: 'a setting', words: /\b(settings?|config\w*|toggl\w+|feature flags?|enabl\w+|disabl\w+|(turn|switch)(s|es|ed|ing)? (it |them |this |that |\w+ )?(on|off)|limits?|quota\w*|allow-?list\w*|block-?list\w*)\b/i },
  { id: 'machines', what: 'a person\'s computer, a pause or a hold', words: /\b(reboot\w*|restart\w*|shut(s|ting)? ?down|power(s|ed|ing)? (off|down)|paus(e|es|ed|ing)|unpaus\w+|resum(e|es|ed|ing) (work|the)|hold(s|ing)?|on hold|held|drain\w*|install\w*|uninstall\w*|upgrad(e|es|ed|ing) (the|your|their) (machine|computer|pc|os|driver)|(your|their|his|her|ben's|lothsahn's|a person's) (machine|computer|pc|laptop|desktop|screen|editor|phone)|unlock\w*|crash(es|ed)? (the|your|their) (machine|computer|pc))\b/i },
  { id: 'approval', what: 'an approval or a permission', words: /\b(approv\w+|permission\w*|permit(s|ted|ting)?|authori[sz]\w+|sign(s|ed|ing)?[- ]?off|consent\w*|go[- ]?ahead|green[- ]?light\w*|waiv\w+|overrid\w+|bypass\w*|skip(s|ped|ping)? (the )?(review|test|tests|check|checks|ci|gate)|except(ion|ions) (to|from)|merge (it |this )?(without|anyway|despite|with (red|failing)))\b/i },
  { id: 'security', what: 'security or access', words: /\b(secur\w+|vulnerab\w+|secrets?|credential\w*|passwords?|passphrase\w*|passkeys?|tokens?|api[- ]?keys?|private keys?|ssh|certificates?|oauth|log(s|ged|ging)?[- ]?in|login\w*|sign(s|ed|ing)?[- ]?in|2fa|mfa|access|admin\w*|roles?|owners?|grant\w*|revok\w+|invit\w+|firewall\w*|encrypt\w*|decrypt\w*|privacy|personal data|expos(e|es|ed|ing|ure)|leak\w*)\b/i },
  { id: 'taste', what: 'a design or taste decision', words: /\b(design(s|ed)?|styl(e|es|ed|ing)|colou?rs?|palette|art|artwork|concepts?|animations?|sounds?|music|font\w*|typeface|logo|icons?|theme|prettier|nicer|looks? (better|best|right|good|nicer|like)|which look|the look|(which|what) (one )?do you (like|prefer|want)|prefer\w*|taste|feels? (better|best|right|good|like)|gameplay|balanc(e|es|ed|ing)|lore|nam(e|es|ing) (it|the|this|for))\b/i },
  { id: 'legal', what: 'a legal, contract or hiring matter', words: /\b(legal\w*|contracts?|lawyer\w*|trademark\w*|copyright\w*|gdpr|terms of service|hir(e|es|ed|ing)|fir(e|es|ed|ing) (him|her|them|someone)|salar\w+|tax(es)?)\b/i },
];

/**
 * Plain statements that no data is lost, which name the topic only to rule it out (the card that began w11569 said its copy
 * overwrote nothing). Only these closed forms, and only for the data gate: any other mention counts.
 */
const NO_LOSS = /\b(nothing (is|gets|was|will be|would be) (deleted|overwritten|removed|lost|replaced)|(deletes|overwrites|removes|replaces) nothing|without (deleting|overwriting|removing|replacing|losing) anything|no (data|files?) (is|are|gets|get|will be) (deleted|overwritten|removed|lost))\b/gi;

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
  const text = c.texts.filter(Boolean).join('\n').normalize('NFKC').replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '').replace(/[’‘]/g, "'").replace(/[‐-―]/g, '-');
  for (const g of PERSON_GATES) {
    const m = g.words.exec(g.id === 'data' ? text.replace(NO_LOSS, ' ') : text);
    if (m) return `it is about ${g.what} ("${m[0].trim()}"), which only a person decides`;
  }
  return undefined;
}

/** How much of a report counts as the question, for a card that is only the end of one. */
const REPORT_TAIL = 1500;

/** The words of a `[needs you]` card the gate reads, with the answer and the reason given for it. */
export function gatedTexts(r: WorkNeedsYou, more: readonly (string | undefined)[] = []): string[] {
  const asks = (r.asks ?? []).flatMap((a) => [a.question, ...a.options.flatMap((o) => [o.label, o.description])]);
  const bare = r.kind === 'report' || !r.asks?.length;
  return [r.question, r.about, r.after, ...asks, bare ? r.report?.slice(-REPORT_TAIL) : undefined, ...more].filter((s): s is string => !!s);
}

const flat = (s: string) => s.normalize('NFKC').replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();
/** The shortest quote that can carry a decision: shorter ones ("yes", "ok do it") match anything. */
export const QUOTE_CHARS = 12;

/** Whether `quote` is in the person's own notes: only those they gave in a turn of theirs (`own`) count. */
export function quotedNote(quote: string | undefined, notes: readonly { at: string; by: string; text: string; own?: boolean }[]): { at: string; by: string } | undefined {
  const q = flat(quote ?? '').replace(/^["']+|["']+$/g, '');
  if (q.length < QUOTE_CHARS) return undefined;
  return notes.find((n) => n.own === true && flat(n.text).includes(q));
}

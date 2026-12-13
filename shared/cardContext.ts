// Every decision card a person sees stands on its own (w7369, lothsahn, 2026-12-01: "What is this question about?" and "The
// cards you show me often do not have good context and I don't know what they're about"; 2026-11-08, on an intake card:
// "I don't know what this means, what I'm approving, or anything... there's no summary... What am I approving?").
//
// A card an agent writes (an orchestrator's ask_person, a worker's waiting_on_person) carries `about`: what the request is
// and why it asks now, in plain words for someone who has read nothing about it. The card shows it right under the
// question, above the answers. Each answer says what happens if it is picked. Ids, pull request numbers, commits, paths
// and code do not count as words here: "PR #1785" with nothing beside it says nothing to a person who has not opened it.
//
// A machine cannot tell whether a plain line makes sense to the person (w7355's "the read-log allowlist change" was plain
// words and still jargon to lothsahn); this check refuses the cards that are certainly too thin (missing, only ids, a few
// words, the title again) and says exactly what to add. The rest is the evidence-gate line for cards (ff-agents).
// No imports from the page or the server: both and `node --test` load it.
import { ABOUT_CHARS, splitMedia } from './ask.ts';

export { ABOUT_CHARS };
/** At least this many plain words in `about`, once ids, numbers, paths and code are set aside. */
export const ABOUT_MIN_WORDS = 8;
/** At least this many of its words of four letters or more that the request's title does not already have. */
export const ABOUT_NEW_WORDS = 3;
/** At least this many plain words in each answer's description: what happens if it is picked. */
export const ANSWER_MIN_WORDS = 3;
/**
 * Most characters of words in a card's question (w9137, lothsahn 2026-12-13: "These cards are still complex. Can you make
 * sure each card gives me only what you think I need to make a decision and communicate it to you?"). One plain sentence;
 * context goes in `about`, detail stays on the request.
 */
export const CARD_QUESTION_MAX = 180;
/** Most characters of words in an option's own description: one short line on the consequence of picking it (w9137). */
export const CARD_DESCRIPTION_MAX = 200;

/** What is no word for a person: ids, numbers, commits, paths, links and code. */
const NOT_WORDS: readonly RegExp[] = [
  /`[^`]*`/g, // code
  /\bhttps?:\/\/\S+/gi, // links
  /(?:^|\s)(?:\/[\w.@~-]+){2,}\/?/g, // POSIX paths
  /\b[A-Za-z]:[\\/]\S*/g, // Windows paths
  /\b(?:pull request|pr|issue|report)\s*#?\d+\b/gi, // "PR #1785", "pull request 1785", "report 412"
  /#\d+\b/g, // "#1785"
  /\b[wr]\d+\b/gi, // request and report ids: w7355, r411
  /\b(?:tr|att|ses)_[0-9a-z]+\b/gi, // timed runs, attachments
  /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi, // commits and session ids
  /\b\S+\.(?:ts|tsx|js|cs|py|rs|md|json|ya?ml|sh|ps1|png|jpe?g|mp4|log|txt)\b/gi, // file names
];

/** The plain words of `s`: its stills, ids, numbers, paths and code left out. */
export function plainWords(s: string): string[] {
  let t = splitMedia(s ?? '').text;
  for (const re of NOT_WORDS) t = t.replace(re, ' ');
  return t.match(/[A-Za-z][A-Za-z'’]*/g)?.filter((w) => w.length > 1 || /^[aI]$/.test(w)) ?? [];
}

const STOP = new Set('about after also been before being could does from have here into just more must need only over said same some than that their them then there these they this those very want were what when where which while will with would your'.split(' '));
/** Words of four letters or more that carry meaning, lower case. */
export const content = (words: readonly string[]) => words.map((w) => w.toLowerCase().replace(/['’]s?$/, '')).filter((w) => w.length >= 4 && !STOP.has(w));

/** An example of a good line, shown in each refusal. */
const EXAMPLE = '"A second review of the change that lets workers read more folders without a warning; it passed, and the review comment has to be posted from one of the GitHub accounts"';

/**
 * What is wrong with a card's `about` line, or undefined. `title`: the request's title, when the card names one (a line that
 * only repeats it adds nothing to what the card shows). `field` names it in the refusal ("about").
 */
export function aboutProblem(about: unknown, opts: { title?: string; field?: string } = {}): string | undefined {
  const field = opts.field ?? 'about';
  const what = `${field} is the card's context, shown right under the question above the answers (w7369: a person decides from the card alone). Give what the request is and why you ask now, in plain words for someone who has read nothing about it, e.g. ${EXAMPLE}`;
  const line = typeof about === 'string' ? about.replace(/\s+/g, ' ').trim() : '';
  if (!line) return `${field}: missing. ${what}.`;
  const words = plainWords(line);
  if (words.length < ABOUT_MIN_WORDS) {
    return `${field}: "${line.slice(0, 120)}" has ${words.length} plain word${words.length === 1 ? '' : 's'} once ids, pull request numbers, commits, paths and code are set aside; it needs at least ${ABOUT_MIN_WORDS}. An id or a number says nothing to a person who has not opened it: say in words what that request or pull request does. ${what}.`;
  }
  if (opts.title) {
    const titled = new Set(content(plainWords(opts.title)));
    const fresh = new Set(content(words).filter((w) => !titled.has(w)));
    if (fresh.size < ABOUT_NEW_WORDS) {
      return `${field}: "${line.slice(0, 120)}" only repeats the request's title. Say what the work does and why this question comes now. ${what}.`;
    }
  }
  return undefined;
}

/**
 * What is wrong with the answers' descriptions, or undefined: each says, in plain words, what happens if it is picked
 * (w7369: "what happens with each answer"). Takes the questions as checkAsk returns them.
 */
export function answersProblem(asks: readonly { options: readonly { label: string; description?: string }[] }[]): string | undefined {
  for (const [qi, a] of asks.entries()) {
    for (const [i, o] of a.options.entries()) {
      // A label checkAsk shortened rides in front of its description ("<full label> - <description>"): only the words after it
      // are the description's own.
      const d = o.description ?? '';
      const own = !o.label.endsWith('…') ? d : d.includes(' - ') ? d.slice(d.indexOf(' - ') + 3) : '';
      const n = plainWords(own).length;
      if (n < ANSWER_MIN_WORDS) {
        const where = `${asks.length > 1 ? `question ${qi + 1}, ` : ''}answer ${i + 1} ("${o.label.slice(0, 60)}")`;
        return `${where}: its description has ${n} plain word${n === 1 ? '' : 's'}; it needs at least ${ANSWER_MIN_WORDS}, saying what happens if the person picks it ("I post the comment from your account and the merge goes ahead", "Nothing is posted; the review stays in my report") (w7369).`;
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- card clarity (w9137)

const CLARITY_ABS_PATH = /(?:^|[\s(`'"])(?:\/(?:srv|home|Users|tmp|var|opt|mnt)\/|[A-Za-z]:[\\/])[^\s`'")]+/;
const CLARITY_REL_PATH = /(?:^|[\s(`'"])(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,6}\b/;
const CLARITY_FILE_NAME = /\b[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|cs|py|rs|md|json|ya?ml|toml|tsv|csv|sh|ps1|bat|cmd|sql|xml|html|css|log|txt|lock|ini|cfg|conf)\b/i;
const CLARITY_BACKTICK = /`[^`\n]+`/;
const CLARITY_SCOPE = /\b[A-Za-z_]\w*::[A-Za-z_]\w*\b/;
const CLARITY_SNAKE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/;
const CLARITY_CAMEL = /\b[a-z]{2,}[A-Z][a-zA-Z0-9]*\b/g;
const PRODUCT_CAMEL = /^(?:macOS|iPadOS|iPhone|iPad|gitHub|youTube|powerShell|steamDeck|openAI|chatGPT|deepMind|playWright|javaScript|typeScript|eBay)$/i;
const CLARITY_FLAG = /(?:^|[\s(])--[a-z][a-z0-9-]+\b/;
const CLARITY_WORKER_OR_HASH = /\b(?:worker|session)\s+[0-9a-f]{8}\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i;
const CLARITY_PR_REF = /(?:^|[^\w&])#\d{3,6}\b/g;
const CLARITY_REQ_ID = /\b([wr]\d+)\b/gi;

/** Internal harness and repo jargon that has plain-English words people recognize (w9137). */
const JARGON: readonly { re: RegExp; instead: string }[] = [
  { re: /\bdaemon\b/i, instead: '"the machine\'s background service" or "the runner"' },
  { re: /\b(?:per-slot|slot['’]s|slot\s+fence|path\s+fence|process\s+fence)\b/i, instead: '"keeping each worker in its own folder"' },
  { re: /\bwarn-only\b/i, instead: '"logging only, not blocking yet"' },
  { re: /\b(?:switch(?:ed|ing)?|turn(?:ed|ing)?|go(?:ing)?|move(?:d|ing)?|put)\s+(?:\S+\s+){0,4}to\s+enforcing\b|\benforcing\s+(?:mode|fence|caps?)\b|\b(?:fence|caps?)\s+(?:to\s+)?enforcing\b/i, instead: '"actually blocking"' },
  { re: /\bshell[- ]groups?\b/i, instead: '"a worker\'s list of running processes"' },
  { re: /\btsv\b/i, instead: '"record file" or "saved list"' },
  { re: /\bfifos?\b/i, instead: '"status pipe" or "status file"' },
  { re: /\b(?:allowlist|denylist|whitelist|blacklist)\b/i, instead: '"allowed list" or "blocked list"' },
  { re: /\b(?:ffu-lint|ffu-slot|unity-slot|ff-pr|ff-leftovers|ffnightly|ffauto)\b/i, instead: 'what that tool or check does in plain words' },
  { re: /\b(?:fast-suite|pr gate|merge gate)\b/i, instead: '"the pull-request checks"' },
  { re: /\b(?:worktree|pretooluse|mcp bridge)\b/i, instead: 'plain words instead of harness internals' },
  { re: /\bleftover sweep\b/i, instead: '"cleaning up processes after a worker stops"' },
  { re: /\bhand-?ups?\b/i, instead: '"follow-up request"' },
  { re: /\b(?:agent slot|light folder)\b/i, instead: '"a worker"' },
];

/** Whether a request or report id at `end` in `text` is immediately followed by its plain meaning ("w5616 (worker folder fences)", "w5, the belt fix"). */
function idHasMeaning(text: string, end: number): boolean {
  const after = text.slice(end);
  const paren = /^\s*\(([^)]{4,})\)/.exec(after);
  if (paren && plainWords(paren[1]).length >= 2) return true;
  const appositive = /^\s*(?:,|—|–|\s-\s|:)\s*([^.!?;)\n]{4,})/.exec(after);
  if (appositive && plainWords(appositive[1]).length >= 2) return true;
  return false;
}

/** First bare request or report id in `text` (one with no plain meaning beside it), or undefined. */
function bareIdIn(text: string): string | undefined {
  for (const m of text.matchAll(CLARITY_REQ_ID)) {
    const end = (m.index ?? 0) + m[0].length;
    if (!idHasMeaning(text, end)) return m[1];
  }
  return undefined;
}

/**
 * What makes one card field (`question`, `about`, an option label or description) too technical or internal for a person
 * to decide from (w9137), or undefined. `allowBareId`: option labels may name the request id alone ("Approve w5") once the
 * question and `about` explain it.
 */
export function clarityProblem(text: string, where: string, opts: { allowBareId?: boolean } = {}): string | undefined {
  const words = splitMedia(text ?? '').text;
  if (!words) return undefined;
  const abs = CLARITY_ABS_PATH.exec(words)?.[0]?.trim();
  if (abs) return `${where}: names path "${abs}"; leave paths off the card (stills go as ![what](<path>), detail stays on the request, w9137).`;
  const rel = CLARITY_REL_PATH.exec(words)?.[0]?.trim();
  if (rel) return `${where}: names file "${rel}"; leave file names off the card and say what it does in plain words (detail stays on the request, w9137).`;
  const file = CLARITY_FILE_NAME.exec(words)?.[0];
  if (file) return `${where}: names file "${file}"; leave file names off the card and say what it does in plain words (detail stays on the request, w9137).`;
  const tick = CLARITY_BACKTICK.exec(words)?.[0];
  if (tick) return `${where}: uses inline code ${tick}; use plain words on the card instead of code (w9137).`;
  const scope = CLARITY_SCOPE.exec(words)?.[0];
  if (scope) return `${where}: uses code identifier "${scope}"; use plain words on the card instead of code names (w9137).`;
  const snake = CLARITY_SNAKE.exec(words)?.[0];
  if (snake) return `${where}: uses code identifier "${snake}"; use plain words on the card instead of code names (w9137).`;
  for (const m of words.matchAll(CLARITY_CAMEL)) {
    if (!PRODUCT_CAMEL.test(m[0])) return `${where}: uses code identifier "${m[0]}"; use plain words on the card instead of code names (w9137).`;
  }
  const flag = CLARITY_FLAG.exec(words)?.[0]?.trim();
  if (flag) return `${where}: uses command flag "${flag}"; say what it does in plain words (w9137).`;
  const wh = CLARITY_WORKER_OR_HASH.exec(words)?.[0];
  if (wh) return `${where}: names internal id "${wh}"; leave worker, session and commit ids off the card (w9137).`;
  if ((words.match(CLARITY_PR_REF) ?? []).length > 1) {
    return `${where}: lists pull request numbers; say in plain words what each choice does (the PRs stay on the request, w9137).`;
  }
  for (const j of JARGON) {
    const hit = j.re.exec(words)?.[0];
    if (hit) return `${where}: uses internal jargon "${hit}"; say ${j.instead} in plain words (w9137).`;
  }
  if (!opts.allowBareId) {
    const bare = bareIdIn(words);
    if (bare) return `${where}: names bare id "${bare}" without its plain meaning; drop the id or add what it is right beside it, e.g. "${bare} (what it does)" (w9137).`;
  }
  return undefined;
}

/**
 * Full clarity check for a decision card (`ask_person`, `waiting_on_person`, `decide_work ask`, w9137):
 * - one short plain question (at most CARD_QUESTION_MAX characters of words);
 * - short, plain option consequences (at most CARD_DESCRIPTION_MAX characters);
 * - no file names, paths, code identifiers, internal jargon or bare ids anywhere on the card.
 * Preserves the w7369 `about` context rule (what the request is and why, in plain words).
 */
export function cardClarityProblem(
  asks: readonly { question: string; options: readonly { label: string; description?: string }[] }[],
  opts: { about?: string } = {},
): string | undefined {
  if (opts.about) {
    const aboutBad = clarityProblem(opts.about, 'about');
    if (aboutBad) return aboutBad;
  }
  for (const [qi, a] of asks.entries()) {
    const qName = asks.length > 1 ? `question ${qi + 1}` : 'question';
    const qWords = splitMedia(a.question).text;
    if (qWords.length > CARD_QUESTION_MAX) {
      return `${qName}: ${qWords.length} characters; keep the question to one short plain sentence (at most ${CARD_QUESTION_MAX} characters). Put why it matters in about and detail on the request (w9137).`;
    }
    const qBad = clarityProblem(a.question, qName);
    if (qBad) return qBad;
    for (const [i, o] of a.options.entries()) {
      const aName = `${asks.length > 1 ? `question ${qi + 1}, ` : ''}answer ${i + 1}`;
      const labelBad = clarityProblem(o.label, `${aName} label`, { allowBareId: true });
      if (labelBad) return labelBad;
      const d = o.description ?? '';
      const own = !o.label.endsWith('…') ? d : d.includes(' - ') ? d.slice(d.indexOf(' - ') + 3) : '';
      const ownWords = splitMedia(own).text;
      if (ownWords.length > CARD_DESCRIPTION_MAX) {
        return `${aName} description: ${ownWords.length} characters; keep each answer's consequence to one short line (at most ${CARD_DESCRIPTION_MAX} characters, w9137).`;
      }
      const descBad = clarityProblem(own, `${aName} description`);
      if (descBad) return descBad;
    }
  }
  return undefined;
}

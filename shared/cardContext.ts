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

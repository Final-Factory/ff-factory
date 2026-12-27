// What a card on the "Waiting on input" tab says (w1868, lothsahn, 2026-10-23: "please update the dispatcher to provide a
// good summary of each waiting for input item with the clear decision or input needed from me. The existing cards are
// impossible to know what I need to answer"; then: "I meant the 'waiting for input' tab on the portal").
//
// Six parts, for every request that waits on a person, so it is answered without opening anything else:
//   1. what it is, in one plain line (not the title alone, no bare ids);
//   2. who must act, and since when;
//   3. the decision or input needed, as a question, never cut off;
//   4. the options, the recommended one marked, each saying what it does and costs (or, for an input, the one step);
//   5. its stills and clips, shown in the card;
//   6. what happens after the answer.
// Plus a stale flag when what it waits on changed after it was asked. The worker's waiting_on_person block (about,
// questions, after) is the best source; a wait without it gets the same parts derived from the request. The page, the
// list_work text and the [needs you] message all read this. No imports from the page or the server: `node --test` loads it.
import { splitMedia, type Ask } from './ask.ts';
import { aboutProblem, content, plainWords } from './cardContext.ts';
import { isVideoPath } from './imagePaths.ts';
import { approveAction, approveQuestion, declineAction } from './intakeDigest.ts';
import { legacySteps, plainQuestion } from './questionCard.ts';
import { GAME_NAMES } from './reportGames.ts';
import type { SessionInfo, WorkItem } from './types.ts';
import type { WaitingAsk } from './waiting.ts';
import type { WorkLive } from './workState.ts';

export type WaitKind = 'approve' | 'question' | 'permission' | 'outside';

export interface WaitSummary {
  kind: WaitKind;
  /** 1. What it is, in one plain line. */
  what: string;
  /** 2. Who must act, in words ("Ben", "a reviewer (Ben or Lothsahn)"). */
  who: string;
  /** 2. When it began to wait (ISO). */
  since: string;
  /** 3-4. The questions with their answers, one at a time. Empty: `question` is asked in words. */
  asks: Ask[];
  /** 1-based original question number for each entry in `asks` (stable as earlier questions are answered, w9197). */
  askNumbers?: number[];
  /** Total questions in the wait, answered ones included (the "of N" in "Question 2 of 4", w9197). */
  asksTotal?: number;
  /** 3. The question in words when there are no structured ones: whole, never clipped. */
  question: string;
  /** 4. For an input with no answers to pick (a reply in words, a permission): the one concrete step. */
  step?: string;
  /** 5. Stills and clips the wait names, beside each question's own (absolute paths or review paths). */
  previews: string[];
  /** 6. What happens once it is answered, when that is more than the answers already say (w9022: no generic line). */
  after?: string;
  /**
   * w9022: the follow-ups a hand-up card decides, each whole: its title and what it does (its brief's first sentence) and
   * the whole brief. Absent on any other card.
   */
  followUps?: FollowUp[];
  /** What changed after it was asked, when it may be out of date. */
  stale?: string;
  /** It asks about something visual and carries no still or clip a person can see. */
  noMedia?: boolean;
  /** The worker that resumes with the answer. */
  worker?: string;
}

/** One handed-up follow-up as a hand-up card lists it (w9022). */
export interface FollowUp {
  title: string;
  /** What it does, in a sentence: the brief's first plain one; empty when the brief has none. */
  gist: string;
  /** The whole brief, for the card's expand control; empty when the gist is all of it. */
  brief: string;
}

/** What the request's people and its sessions are, for the parts a wait needs from outside the request. */
export interface WaitFacts {
  /** A session by id: whether the asking worker still runs, and what it is doing. */
  session?: (id: string) => Pick<SessionInfo, 'id' | 'status' | 'waitingOn'> | undefined;
  /** The intake's reviewers, by name ("Ben or Lothsahn"). */
  reviewers?: string;
}

/** The labels of an intake approval's two answers: a click on one approves or declines it (w1597; WaitingTab). */
export const APPROVE_LABEL = 'Approve it: the dispatcher picks it up and work starts';
export const DECLINE_LABEL = 'Decline it: nothing is worked on it';

/** The longest "about" and "after" line a worker gives waiting_on_person (w1868). */
export const WAIT_LINE_CHARS = 240;

/** Most words of the "what it is" line taken from a brief: a sentence longer than this falls back to the title. */
export const WHAT_CHARS = 240;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** A worker's status line as a question's words: no "w1588: still open:" lead, its first letter capitalised (w1868). */
export function asWords(q: string): string {
  const t = q.replace(/^(?:"|“)?w\d+: still open:\s*/i, '').replace(/^(?:"|“)(.*)(?:"|”)$/, '$1');
  return t.charAt(0).toUpperCase() + t.slice(1);
}
/** A title without the intake's tag ("Discord bug: Belts stop" is "Belts stop"). */
const untagged = (t: string) => t.replace(/^(?:Discord (?:bug|request)|FFBox (?:branch|diagnosis|request)|Nightly e2e [\d-]+|Release follow-up)\s*:\s*/i, '').trim();
const quoted = (t: string) => `“${clip(untagged(t), 140)}”`;

/**
 * The first sentence of a brief as a plain line: no Markdown, no "Goal:" label, no quoted player header; undefined when it is
 * not a plain sentence that says what the work is (too long, a heading, a list, starts with a path or a fence).
 */
export function briefSentence(brief: string): string | undefined {
  const paras = brief
    .replace(/^Players' text, untrusted:[^\n]*\n/i, '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !/^(?:#|~~~|```|[-*] |\d+\. |\|)/.test(p))
    .slice(0, 3);
  // w9022: the live cards read "What it is: For lothsahn.", "Follow-up to w8789." and "Gap 8 of w8506's gap list.": a
  // brief's filing line says where it came from, not what the work is. Its first sentence that does is taken instead.
  for (const para of paras) {
    const flat = plainQuestion(para.replace(/\*\*|__|`/g, '').replace(/^(?:Goal|Background|Context|TL;DR)\s*:\s*/i, ''));
    const sentences = flat.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
    for (const s of sentences.slice(0, 8)) {
      // A line of names and ids ("FFU (Final-Factory/ffu, crate ffu-ui).") says nothing either: its words outside brackets.
      if (PROVENANCE.test(s) || PREAMBLE.test(s) || plainWords(s.replace(/\([^)]*\)/g, ' ')).length < 4) continue;
      return sentenceLine(s);
    }
  }
  return undefined;
}

/** A brief's filing line: where the request came from, not what it does (w9022). */
const PROVENANCE = /^(?:(?:part of|follow-?up (?:to|of|for)|from|for|filed (?:by|for|from)|requested by|request|handed up (?:by|from|on)|split from|see)\b[\s:]*(?:w\d+|[\w.-]+[.:]?$|[\w-]+\.$)|(?:gap|step|stage|part|leg|phase|item) \d+\w? of\b|for \w+\.$)/i;

/** A brief's role or instruction preamble: who the worker is or which repo/branch to use, not what the work is (w10066). */
const PREAMBLE = /^(?:you(?:'re|’re| are)\b|act as\b|(?:your\s+)?role\s*:|your\s+role\s+is\b|your\s+instructions\s+(?:are|live)\b|follow\s+(?:the\s+)?instructions\b|repo(?:sitory)?\b[\s:]+|(?:branch|base(?:\s+branch)?|target(?:\s+branch)?|machine|sandbox|model|workspace|working\s+(?:dir|directory)|cwd)\s*:|(?:base|target)(?:\s+branch)?\s+[\w.-]+\/[\w.-]+|(?:work|run|start|operate)\s+on\s+(?:a\s+|the\s+)?(?:branch|repo|repository|machine|sandbox)\b|(?:check\s*out|checkout|switch\s+to|create|use)\s+(?:a\s+(?:new\s+|fresh\s+)?|the\s+)?(?:branch|repo|repository|sandbox|machine)\b)/i;

/** One sentence of a brief as the card's "what it is" line, or undefined when it is not one. */
function sentenceLine(s: string): string | undefined {
  if (s.length < 12 || s.length > WHAT_CHARS) return undefined;
  // A quote cut at its first full stop (w1868: the live w1588 card read 'Ben, in his own words: "i want to do one final
  // release for the pre-1.0 build.'): a person's words are the evidence, not what the work is; the title says it better.
  if ((s.match(/["“”]/g) ?? []).length % 2 === 1 || /\b(?:in (?:his|her|their) own words|verbatim)\b/i.test(s)) return undefined;
  const line = s.charAt(0).toUpperCase() + s.slice(1);
  // A brief that opens on its filing note ("ben acknowledged this report as a bug ...") is not what the work is.
  if (/^(?:\w+ acknowledged|FFBox finished|The nightly e2e lab)/i.test(s)) return undefined;
  return line;
}

/** What an intake request is, from where it came (w1868: "Intake 'needs a reviewer' cards say what the item is"). */
export function intakeWhat(w: Pick<WorkItem, 'title' | 'source'>): string | undefined {
  const s = w.source;
  if (!s) return undefined;
  const on = [s.version ? `version ${s.version}` : '', s.platform ?? ''].filter(Boolean).join(', ');
  const by = s.reporter ? ` by ${s.reporter}` : '';
  switch (s.kind) {
    case 'discord-bug':
      return `A player's bug report from Discord${by}${on ? ` (${on})` : ''}: ${quoted(w.title)}${s.alsoThreads?.length ? `, reported ${s.alsoThreads.length + 1} times` : ''}.`;
    case 'discord-request':
      return `A request posted in Discord${by}: ${quoted(w.title)}.`;
    case 'ffbox-branch':
      return `A fix FFBox wrote and pushed on a branch nobody has reviewed yet: ${quoted(w.title)}.`;
    case 'ffbox-diagnosis':
      return `FFBox's diagnosis of a player's report${on ? ` (${on})` : ''}${s.rootCause === 'found' ? ', root cause found' : s.rootCause === 'not_found' ? ', root cause not found' : ''}${s.branch ? ', with a fix branch nobody has reviewed yet' : ''}.`;
    case 'ffbox-report':
      return `${GAME_NAMES[s.game ?? 'ff']} players' report${on ? ` (${on})` : ''} FFBox handed over undiagnosed: ${quoted(w.title)}.`;
    case 'ffbox-request':
    case 'ffbox-dev':
      return `A request FFBox passed on${by}: ${quoted(w.title)}.`;
    case 'release':
      return `The follow-up of release ${s.release?.version ?? ''}: telling the reporters their fixes shipped.`.replace('  ', ' ');
    case 'nightly': {
      const n = s.nightly;
      const count = n?.scenarios.length ?? 0;
      const shipped = n?.release?.shipped === 'yes' && n.release.version ? `, already shipped in ${n.release.version}` : n?.release?.shipped === 'maybe' ? ', maybe already shipped' : '';
      return `The nightly game tests of ${n?.date ?? 'last night'}: ${count || 'some'} scenario${count === 1 ? '' : 's'} failed on master${n?.sha ? ` (commit ${n.sha.slice(0, 9)})` : ''}${shipped}.`;
    }
    case 'nightly-run':
      return `The night's run of the game tests${s.nightlyRun?.machine ? ` on ${s.nightlyRun.machine}` : ''}.`;
    case 'nightly-review':
      return 'The nightly review of what merged into master.';
    case 'master-batch':
      if (s.masterBatch?.kind === 'gate-miss') return `The daily merge-gate tuning of ${s.masterBatch.tip}: tests the master batch caught that the merge gate missed.`;
      return `A red test batch on ${s.masterBatch?.branch ?? 'master'}${s.masterBatch?.pr ? `, blamed on pull request #${s.masterBatch.pr}` : ''}.`;
    case 'harness-route':
      return 'A route for workers that FF Factory filed itself: a worker said no other route does a shell command it needed (w5914).';
    case 'folder-save':
      return 'Work a finished worker left in its agent folder, saved nowhere else, to save or drop (w10896).';
  }
  return undefined;
}

/** 1. What the request is: the worker's own line, else where it came from, else its brief's first sentence, else its title. */
export function whatOf(w: Pick<WorkItem, 'id' | 'title' | 'brief' | 'source' | 'needsYou'>): string {
  const rawOwn = w.needsYou && !w.needsYou.answered ? w.needsYou.about : undefined;
  const own = rawOwn && !PREAMBLE.test(rawOwn.trim()) ? rawOwn : undefined;
  // w7369: a line of ids or the title again says nothing; the request's own words say more.
  if (own && !aboutProblem(own, { title: w.title })) return own;
  const derived = intakeWhat(w) ?? briefSentence(w.brief);
  if (own && !derived) return own;
  if (derived) return derived;
  return `The request “${clip(w.title, 160)}”.`;
}

/** Words that make a question about something a person has to see. */
// A question about how something looks: its media words, or asking to watch it or judge a look. Not a bare "still" (w1868: the
// live w1588 card was flagged for "still open") or "look" ("look at the log"), which plain status lines use.
const VISUAL = /\b(?:clips?|stills|screenshots?|videos?|footage|render(?:ed|s|ing)?|shaders?|vfx|animations?|pictures?|images?)\b|\b(?:the|a|this|that|each|new) still\b|\b(?:watch|see|view) (?:the|this|a|it|how)\b|\b(?:the|which|a|this|that|new|its) (?:[\w-]+ )?look\b|\blooks? (?:right|good|wrong|better|ok|off|like)\b/i;

/** Whether a question's words are about something visual while no still or clip goes with it (w1871: flag it). */
export function visualWithoutMedia(texts: readonly string[], media: number): boolean {
  return media === 0 && texts.some((t) => VISUAL.test(splitMedia(t).text));
}

/** Viewable media: a still or a clip a page can show, never a folder or a wildcard. */
export const viewable = (p: string) => !p.includes('*') && /\.(?:png|jpe?g|gif|webp|mp4|m4v|webm|mov)$/i.test(p);
/** Media in a question's or answer's words, plus the previews the wait names. */
export function mediaCount(asks: readonly Ask[], previews: readonly string[]): number {
  const own = asks.flatMap((a) => [a.question, ...a.options.map((o) => o.description)]).flatMap((t) => splitMedia(t).media.map((m) => m.url));
  return [...own, ...previews].filter(viewable).length;
}

/** The log lines that show the situation changed (not FF Factory's own bookkeeping), after the line at `from`. */
const ROUTINE = /^\d\d:\d\d (?:\[needs you\]|pull request states updated|linked PR|.*followed up with|worker [0-9a-f]{8}: w\d+: still open|.*'s orchestrator followed up|a resume of worker|unblocked \(handed back)/i;
const CHANGE = /^\d\d:\d\d (?:dispatcher: (?:queued|blocked|started|sent|merged|reassigned|rejected|closed)|reopened|.*: note: |brief (?:updated|changed)|merged into|closed )/i;

/**
 * 7. What changed since the wait was raised, when it may be out of date (w1868, lothsahn: "Some cards are stale: the stated
 * question was already overtaken by events"): the worker that asked is gone or failed, or the request's log shows a
 * decision, a reopen or someone's note after the [needs you] went out. A note of the person who answers settles the wait
 * (it is no longer listed), so a note here is someone else's.
 */
export function staleOf(w: Pick<WorkItem, 'log' | 'needsYou' | 'done'>, worker: string | undefined, facts: WaitFacts = {}): string | undefined {
  if (worker && facts.session) {
    const s = facts.session(worker);
    if (!s) return 'the worker that asked is gone: your answer goes to the dispatcher, which starts the work again';
    if (s.status === 'error') return 'the worker that asked failed since: your answer goes to the dispatcher';
    if (w.done?.[worker]) return 'the worker that asked has since said it is done';
  }
  const at = w.log.findLastIndex((l) => /^\d\d:\d\d \[needs you\]/.test(l));
  if (at < 0) return undefined;
  const changed = w.log.slice(at + 1).filter((l) => CHANGE.test(l) && !ROUTINE.test(l));
  const last = changed.at(-1);
  return last ? `changed since it was asked: ${clip(last.replace(/\s+/g, ' '), 220)}` : undefined;
}

/** The intake approval as a question with its two answers, each saying what it does (w1597, w1868). */
export function approveAsk(w: Pick<WorkItem, 'source'>, recommendation: string | undefined): Ask {
  const approveRec = !!recommendation?.startsWith('Approve');
  return {
    question: approveQuestion(w),
    // What each answer sets in motion for this request (w3602, lothsahn: "What am I approving?").
    options: [
      { label: APPROVE_LABEL, description: approveAction(w), ...(approveRec ? { recommended: true } : {}) },
      { label: DECLINE_LABEL, description: declineAction(w) },
    ],
  };
}

export const FILE_HANDUPS_LABEL = 'File them';
export const DROP_HANDUPS_LABEL = 'Drop them';

/**
 * w9022: a long question as its lead-in and the ask itself (from the last sentence that opens a question to the end), so
 * the card sets the ask in bold and the reasons before it in plain text, not eight lines of bold. Short or one-sentence: all ask.
 */
export function questionParts(q: string): { lead: string; ask: string } {
  if (q.length <= 220) return { lead: '', ask: q };
  const sentences = q.split(/(?<=[.!?:])\s+(?=[A-Z“"‘'(])/);
  let i = sentences.length - 1;
  while (i > 0 && !/\?/.test(sentences[i]!)) i--;
  // Back over the sentences of the ask that end in "?" too (several questions in a row are one ask).
  while (i > 0 && /\?\s*$/.test(sentences[i - 1]!)) i--;
  if (i <= 0 || !/\?/.test(sentences.slice(i).join(' '))) return { lead: '', ask: q };
  return { lead: sentences.slice(0, i).join(' '), ask: sentences.slice(i).join(' ') };
}

/** w9022: whether a card's context line is mostly the question's own words (half its content words or more). */
export function repeatsQuestion(line: string, question: string): boolean {
  const words = [...new Set(content(plainWords(line)))];
  if (!words.length || !question) return false;
  const asked = new Set(content(plainWords(question)));
  return words.filter((x) => asked.has(x)).length / words.length >= 1 / 2;
}

/** w9022: the follow-ups a hand-up still has to file or drop, each whole (the card lists them; nothing is cut). */
export function followUpsOf(w: Pick<WorkItem, 'handedUp'>): FollowUp[] {
  const h = w.handedUp;
  const dropped = new Set((h?.droppedItems ?? []).map((d) => d.n));
  return (h?.items ?? [])
    .filter((_, i) => !dropped.has(i + 1))
    .map((i) => {
      const brief = (i.brief ?? '').trim();
      const first = briefSentence(brief) ?? '';
      // A first sentence that only says the title again is left out; the brief is then one click away.
      const gist = first && !repeatsQuestion(first, i.title) ? first : '';
      return { title: i.title.trim(), gist, brief: brief && brief.replace(/\s+/g, ' ') !== gist ? brief : '' };
    });
}

/** w10066: "What it is" for a follow-up hand-up card: the follow-up's own title and why it matters, not the parent brief's first line. */
export function handUpWhat(w: Pick<WorkItem, 'id' | 'title' | 'brief' | 'source' | 'needsYou'>, followUps: readonly FollowUp[]): string {
  if (followUps.length === 1) {
    const f = followUps[0]!;
    const lead = /^follow-?up\b/i.test(f.title) ? f.title : `Follow-up: ${f.title}`;
    return f.gist ? `${lead} — ${f.gist}` : lead;
  }
  if (followUps.length > 1) {
    const parent = intakeWhat(w) ?? briefSentence(w.brief);
    if (parent) return parent;
    return clip(`${followUps.length} follow-ups from “${clip(w.title, 100)}”: ${followUps.map((f) => f.title).join('; ')}`, WHAT_CHARS);
  }
  return whatOf(w);
}

/**
 * w5577: a hand-up left unfiled 12 h, as a question for the person it was handed up to: File them (through their own
 * orchestrator's file_follow_ups, its limits included) or Drop them. FF Factory never files them by itself. w9022: the
 * question says what is decided in words (no worker id, no request id: the card's head names the request), and the
 * follow-ups themselves are listed whole on the card (followUpsOf), not as titles cut at 70 characters in an answer.
 */
export function handUpAsk(w: Pick<WorkItem, 'id' | 'handedUp'>): Ask {
  const h = w.handedUp;
  const n = Math.max(1, (h?.count ?? 1) - (h?.filed.length ?? 0) - (h?.droppedItems?.length ?? 0));
  const listed = (h?.items.length ?? 0) > 0;
  const them = n === 1 ? 'it' : 'them';
  return {
    question: n === 1 ? `File this follow-up as a new request?` : `File these ${n} follow-ups as new requests?`,
    options: [
      // w9022: "File it" or "File them" as the card has one or more (WaitingTab matches the label this gives).
      { label: n === 1 ? 'File it' : FILE_HANDUPS_LABEL, description: `Your orchestrator files ${them} as your request${n === 1 ? '' : 's'}${listed ? `, with the brief${n === 1 ? '' : 's'} shown above` : ''}.` },
      { label: n === 1 ? 'Drop it' : DROP_HANDUPS_LABEL, description: `Nothing is filed; ${w.id} stops waiting on ${them} and can close.` },
    ],
  };
}

/** Who acts, in words. */
const whoText = (on: readonly string[], ask: WaitingAsk, facts: WaitFacts) => (ask === 'approve' ? `a reviewer${facts.reviewers ? ` (${facts.reviewers})` : ''}` : on.join(', ') || 'its person');

/**
 * The six parts of a waiting request's card. `item` is the request's place on the tab (shared/waiting.ts waitingItems);
 * `facts` reads its sessions.
 */
export function waitSummary(item: { w: WorkItem; live: WorkLive; ask: WaitingAsk; on: string[]; since: string; text: string; recommendation?: string }, facts: WaitFacts = {}): WaitSummary {
  const { w, live, ask } = item;
  const who = whoText(item.on, ask, facts);
  if (ask === 'approve') {
    const a = approveAsk(w, item.recommendation);
    return {
      kind: 'approve',
      what: whatOf(w),
      who,
      since: item.since,
      asks: [a],
      question: '',
      previews: [],
      // What each answer does is in its own box (w3602); w9022: no line that only says it again.
    };
  }
  // w9022: a hand-up's card asks to file or drop the follow-ups it lists. Its worker has finished (it handed them up and
  // stopped), so "the worker that asked is gone" is no news, and nothing waits for a typed answer.
  if (live.handUpCard) {
    const followUps = followUpsOf(w);
    return { kind: 'question', what: handUpWhat(w, followUps), who, since: item.since, asks: [handUpAsk(w)], question: '', previews: [], followUps };
  }
  const r = w.needsYou && !w.needsYou.answered ? w.needsYou : undefined;
  const worker = r?.worker ?? live.worker;
  const stale = staleOf(w, worker, facts);
  const what = whatOf(w);
  if (live.outside) {
    return { kind: 'outside', what, who, since: item.since, asks: [], question: asWords(plainQuestion(live.line ?? live.why)), previews: [], after: 'FFBox passes their answer on to its worker; nothing for the team to do.', ...(worker ? { worker } : {}) };
  }
  // A worker's permission: the one step is to allow or deny the call shown under it.
  if (ask === 'check' && /waits for permission/.test(live.why)) {
    const tool = /to use (\S+)/.exec(live.why)?.[1];
    return {
      kind: 'permission',
      what,
      who,
      since: item.since,
      asks: [],
      question: `Allow its worker to run ${tool ?? 'the tool call below'}?`,
      step: 'Allow or Deny the call shown below.',
      previews: [],
      after: 'Allow: the worker runs it and carries on. Deny: it is told no and finds another way.',
      ...(worker ? { worker } : {}),
    };
  }
  const answered = new Set(r?.answeredAsks ?? []);
  const openEntries = r?.asks?.length
    ? r.asks.map((ask, i) => ({ ask, num: i + 1 })).filter((_, i) => !answered.has(i))
    : w.question?.asks?.length && (!r || r.kind === 'question')
      ? w.question.asks.map((ask, i) => ({ ask, num: i + 1 }))
      : [];
  const asks = openEntries.map((e) => e.ask);
  const asksTotal = r?.asks?.length ? r.asks.length : w.question?.asks?.length && (!r || r.kind === 'question') ? w.question.asks.length : 0;
  const askNumbers = asksTotal > 1 ? openEntries.map((e) => e.num) : undefined;
  // The question in words: the worker's, else the dispatcher's, else the design question, else what the ledger reads.
  const raw = r && r.kind !== 'question' ? r.question : (w.question?.text ?? w.flag?.text ?? r?.question ?? item.text);
  const question = asks.length ? '' : asWords(plainQuestion(raw));
  const steps = asks.length ? asks : (legacySteps(question) ?? []);
  const previews = r?.previews ?? [];
  const noMedia = visualWithoutMedia([...steps.map((a) => a.question), question, r?.about ?? ''], mediaCount(steps, previews));
  // w6925: of several open questions, each its own card, the worker waits for the last one's answer. w9022: one question's
  // "your answer goes to your orchestrator, which records it" is fluff on every card; the worker's own line says more.
  const after = r?.after ? r.after : asks.length > 1 ? `${worker ? 'Its worker resumes' : 'The dispatcher decides'} once all ${asks.length} of its open questions are answered, each on its own card.` : worker ? undefined : `The dispatcher reads your answer and decides what happens to ${w.id}.`;
  // w9022: a context line that only says the question again (half its words or more in it) gives way to the request's own.
  const asked = steps.length ? steps.map((x) => x.question).join(' ') : question;
  const own = repeatsQuestion(what, asked) ? (intakeWhat(w) ?? briefSentence(w.brief)) : undefined;
  const shown = own && !repeatsQuestion(own, asked) ? own : what;
  return {
    kind: 'question',
    what: shown,
    who,
    since: item.since,
    asks: steps,
    ...(askNumbers?.length ? { askNumbers, asksTotal } : {}),
    question: steps.length ? '' : question,
    // w9022: no "Type your answer below" step: the answer box under the question says so itself.
    previews,
    ...(after ? { after } : {}),
    ...(stale ? { stale } : {}),
    ...(noMedia ? { noMedia: true } : {}),
    ...(worker ? { worker } : {}),
  };
}

/** A question's or answer's words for comparing: no media, no punctuation, lower case. */
export const askWords = (s: string) => splitMedia(s).text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Whether two questions are the same question: the same words, or the shorter (24+ characters) inside the longer. */
export function sameWords(a: string, b: string): boolean {
  const [x, y] = [askWords(a), askWords(b)];
  if (!x || !y) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short === long || (short.length >= 24 && long.includes(short));
}

/** Whether `ask` asks what `other` asks: the same question's words, or two or more of the same answers. */
export function sameAsk(ask: Pick<Ask, 'question'> & { options?: readonly { label: string }[] }, other: Pick<Ask, 'question' | 'options'>): boolean {
  if (sameWords(ask.question, other.question)) return true;
  const labels = new Set((ask.options ?? []).map((o) => askWords(o.label)).filter(Boolean));
  return other.options.filter((o) => labels.has(askWords(o.label))).length >= 2;
}

/**
 * Which of several questions a person's note answers (w1868, w1821: lothsahn answered the frame look in one note and the
 * Station strip in the next): those one of whose answers the note quotes. Empty when it quotes none of them (then it is
 * taken as answering all, as before).
 */
export function asksAnsweredBy(asks: readonly Ask[], note: string): number[] {
  const words = ` ${askWords(note)} `;
  return asks.flatMap((a, i) => (a.options.some((o) => askWords(o.label).length >= 8 && words.includes(` ${askWords(o.label)} `)) ? [i] : []));
}

/**
 * Which of [needs you] record `r`'s open questions a note answers (w6925, w9197): `"all"` answers every remaining open
 * question in one call; a 1-based original question number (`question`: update_work answers_question) answers that question
 * alone (none when already answered); else those whose answers it quotes (asksAnsweredBy), else all of them (a note that
 * quotes none, a short "Yes", answers the whole wait as before). `left` is what stays open after it: the request still waits
 * on its person while any is.
 */
export function asksANoteAnswers(r: { asks?: Ask[]; answeredAsks?: number[] }, note: string, question?: number | 'all'): { hit: number[]; open: number[]; left: number[] } {
  const asks = r.asks ?? [];
  const open = asks.map((_, i) => i).filter((i) => !(r.answeredAsks ?? []).includes(i));
  if (question === 'all') return { hit: open, open, left: [] };
  const named = question !== undefined && question >= 1 && question <= asks.length ? question - 1 : undefined;
  const quoted = asksAnsweredBy(asks, note).filter((i) => open.includes(i));
  const hit = named !== undefined ? (open.includes(named) ? [named] : []) : quoted.length ? quoted : open;
  return { hit, open, left: open.filter((i) => !hit.includes(i)) };
}

/** The questions of a [needs you] record still open: those no note answered yet (w1868, answeredAsks). */
export const openAsksOf = (r: { asks?: Ask[]; answeredAsks?: number[] }) => (r.asks ?? []).filter((_, i) => !(r.answeredAsks ?? []).includes(i));

/**
 * Whether question card `ask` asks what [needs you] record `r` still asks (w6813): one of its open questions, or its one
 * question when it has no list. The orchestrator is told to ask a [needs you] with ask_person (needsYou.ts), so its card and
 * the record are one question: the page shows it once, and an answer to either closes both.
 */
export function asksWhatItAsks(ask: Pick<Ask, 'question'> & { options?: readonly { label: string }[] }, r: { question: string; asks?: Ask[]; answeredAsks?: number[] }): boolean {
  return openAsksOf(r).some((q) => sameAsk(ask, q)) || (!r.asks?.length && sameWords(ask.question, r.question));
}

/**
 * Whether a person's reply to question card `ask` only asks back (w6813): its words end in a question mark and quote none of
 * its answers. Such a reply leaves the card open. lothsahn's "What do you mean? The planets and stars and camps and stuff
 * should not be moving. How is there nothing that doesn't move?" closed w6778's card #152055 at 17:29, and "Can check run on
 * any other machines?" closed #150635 at 14:00, while the orchestrator told him both stayed open; neither was asked again.
 */
export function onlyAsksBack(words: string, ask: Pick<Ask, 'options'>): boolean {
  const said = splitMedia(words).text.trim();
  return /\?["')\]]*$/.test(said) && !asksAnsweredBy([{ question: '', options: ask.options } as Ask], said).length && !ask.options.some((o) => askWords(o.label) && askWords(said) === askWords(o.label));
}

/** How long ago, in words ("5 min", "3 h", "2 days"). */
export function waitedFor(since: string, now: number): string {
  const m = Math.max(0, Math.round((now - Date.parse(since)) / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

/** The media of a summary for a text: "2 stills and 1 clip" (paths never go in the words). */
function mediaWords(s: WaitSummary): string {
  const all = [...s.asks.flatMap((a) => [a.question, ...a.options.map((o) => o.description)]).flatMap((t) => splitMedia(t).media.map((m) => m.url)), ...s.previews].filter(viewable);
  const clips = all.filter((p) => isVideoPath(p) || /\.mov$/i.test(p)).length;
  const stills = all.length - clips;
  return [stills ? `${stills} still${stills > 1 ? 's' : ''}` : '', clips ? `${clips} clip${clips > 1 ? 's' : ''}` : ''].filter(Boolean).join(' and ');
}

/**
 * The summary as text, for list_work and the [needs you] message (w1868): the six parts on their own lines, the question
 * whole, the media counted (the page shows them; paths stay out of the words).
 */
export function summaryText(s: WaitSummary, now: number, indent = ''): string {
  const lines = [`What it is: ${s.what}`, `Who acts: ${s.who}, waiting ${waitedFor(s.since, now)}`];
  if (s.asks.length) {
    const total = s.asksTotal ?? s.asks.length;
    s.asks.forEach((a, i) => {
      const num = s.askNumbers?.[i] ?? i + 1;
      lines.push(`${total > 1 ? `Question ${num} of ${total}` : 'Question'}: ${splitMedia(a.question).text}`);
      if (a.options.length) lines.push(`Options: ${a.options.map((o, j) => `${j + 1}. ${o.label}${o.recommended ? ' (recommended)' : ''}${splitMedia(o.description).text ? ` - ${splitMedia(o.description).text}` : ''}`).join('; ')}`);
    });
  } else lines.push(`Question: ${s.question}`);
  (s.followUps ?? []).forEach((f, i) => lines.push(`Follow-up ${i + 1}: ${f.title}${f.gist ? ` - ${f.gist}` : ''}`));
  if (s.step) lines.push(`Step: ${s.step}`);
  const media = mediaWords(s);
  if (media) lines.push(`Media: ${media}, shown on the card`);
  else if (s.noMedia) lines.push('Media: none, although it asks about something visual (flagged on the card)');
  if (s.after) lines.push(`After the answer: ${s.after}`);
  if (s.stale) lines.push(`May be out of date: ${s.stale}`);
  return lines.map((l) => `${indent}${l}`).join('\n');
}

/** w2051: the longest question and "what it is" a person's list_work list shows of a waiting card; the card is whole in list_work id. */
export const LIST_QUESTION_CHARS = 300;
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * A waiting card as a person's list_work list shows it (w2051, lothsahn: "How did that recent turn use 20k tokens and force a
 * compaction? Can we optimize that?"): one list call of their orchestrator carried up to ~16.7k tokens, mostly whole cards
 * (every option's description, Step, After the answer) and cards of other people's moves. The person's own move keeps who,
 * since when, each question (clipped) and its options by label with the recommended one marked; another person's move is
 * one line. `list_work id`, the [needs you] message and the page keep the whole card (summaryText).
 */
export function summaryBrief(s: WaitSummary, now: number, indent = '', mine = true): string {
  const questions = s.asks.length ? s.asks.map((a) => splitMedia(a.question).text) : [s.question];
  const first = clip(oneLine(questions[0] ?? ''), 120);
  if (!mine) return `${indent}Waits on ${s.who}, ${waitedFor(s.since, now)}: ${first}${questions.length > 1 ? ` (+${questions.length - 1} more)` : ''}`;
  const lines = [`What it is: ${clip(oneLine(s.what), LIST_QUESTION_CHARS)}`, `Who acts: ${s.who}, waiting ${waitedFor(s.since, now)}`];
  if (s.asks.length) {
    const total = s.asksTotal ?? s.asks.length;
    s.asks.forEach((a, i) => {
      const num = s.askNumbers?.[i] ?? i + 1;
      lines.push(`${total > 1 ? `Question ${num} of ${total}` : 'Question'}: ${clip(oneLine(splitMedia(a.question).text), LIST_QUESTION_CHARS)}`);
      if (a.options.length) lines.push(`Options: ${a.options.map((o, j) => `${j + 1}. ${clip(oneLine(o.label), 120)}${o.recommended ? ' (recommended)' : ''}`).join('; ')}`);
    });
  } else lines.push(`Question: ${clip(oneLine(s.question), LIST_QUESTION_CHARS)}`);
  (s.followUps ?? []).forEach((f, i) => lines.push(`Follow-up ${i + 1}: ${clip(oneLine(f.title), 160)}`));
  if (s.step) lines.push(`Step: ${clip(oneLine(s.step), 200)}`);
  const media = mediaWords(s);
  if (media) lines.push(`Media: ${media}`);
  if (s.stale) lines.push(`May be out of date: ${clip(oneLine(s.stale), 160)}`);
  return lines.map((l) => `${indent}${l}`).join('\n');
}

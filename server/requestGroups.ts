// Grouping small related requests into one job with one pull request (w11771, docs/orchestrators.md "Grouping small
// requests"): which unstarted requests may share a worker, which of them are small, and which are close enough. This file
// decides, from the requests' own words and with no model call, so it answers the same whichever model dispatches;
// Orchestrators.groupPass proposes or makes the groups, starts them as one and takes them apart again.

import { effectivePriority } from '../shared/effectivePriority.ts';
import { gatesOf } from '../shared/blockers.ts';
import { isFfuCargoWork, needsBuild, needsLive, needsTimed, readsAsFfuWork } from '../shared/capacity.ts';
import { atLeast, type WorkGroup, type WorkItem } from '../shared/types.ts';
import { failureOf } from './failurePriority.ts';
import { stripCodeFences } from './ledgerRules.ts';
import { hadWorker, repoKey } from './openPrLimit.ts';
import { capacityOrder, startProblem } from './work.ts';

/** placement.grouping: `propose` (the default) names groups for the dispatcher to confirm, `auto` makes them, `off` does neither. */
export type GroupingMode = 'off' | 'propose' | 'auto';
export const GROUPING_MODES: readonly GroupingMode[] = ['off', 'propose', 'auto'];
export const DEFAULT_GROUPING: GroupingMode = 'propose';

export const groupingMode = (set: unknown): GroupingMode => (GROUPING_MODES.includes(set as GroupingMode) ? (set as GroupingMode) : DEFAULT_GROUPING);

export function readGrouping(value: unknown): GroupingMode {
  if (!GROUPING_MODES.includes(value as GroupingMode)) throw new Error(`placement.grouping is one of ${GROUPING_MODES.join(', ')}`);
  return value as GroupingMode;
}

/** lothsahn's own size for a group of small FFU requests is 3 to 5 for each worker and pull request; two is still one CI run saved. */
export const GROUP_MAX = 5;
export const GROUP_MIN = 2;
/** New groups are looked for this often: the held ones wait hours, and each look reads every recent title of the repository. */
export const GROUP_PLAN_MS = 5 * 60_000;
/** The dispatcher hears of new proposals at most this often, this many at once: a notice wakes a model. */
export const GROUP_TELL_MS = 30 * 60_000;
export const GROUPS_PER_NOTICE = 6;
/** How far back the repository's requests are read for how common a word or a file is. */
export const GROUP_CORPUS_MS = 14 * 86_400_000;
/** A brief longer than this is no small fix, however it is titled. */
export const SMALL_BRIEF_CHARS = 3000;
/** So is one with more steps than this. */
export const SMALL_STEPS = 7;
/** A name used by more than this share of the repository's requests says nothing about the area: a file every change touches. */
export const COMMON_SHARE = 0.025;
/**
 * How rare the words two titles share must be together. Measured on ffu's merged pull requests: of all pairs 2% changed a
 * file in common, of pairs naming one same uncommon file 56%, of pairs sharing two words of 9 or more 41%. Groups made at
 * 9, 11 and 13 were about the same files in 59%, 63% and 61% of cases, so higher only finds fewer (docs/orchestrators.md).
 */
export const WORDS_SCORE = 11;

const SENT_STATES = new Set(['new', 'queued', 'blocked']);

/**
 * Title words that name big or open-ended work: a design, an investigation, a measurement, a release. Those that are a thing
 * on screen as often as a job (the Review button, a release date) count only where they read as the job.
 */
const LARGE_TITLE =
  /\b(?:redesign|specification|epic|milestone|(?:phase|part) \d|investigat\w*|audit|benchmark\w*|profiling|soak|playtest\w*|rewrite|rework|refactor\w*|overhaul|migrat\w*|architecture|roll ?out|cherry-?pick|bisect\w*|entire|whole (?:system|game)|full (?:pass|sweep|parity)|sweep|(?:move|convert|port|change|switch|import|replace|update|rename) (?:all|every)\b)\b|(?:^|: )(?:design|measure|profile|research|survey|bench|publish|deploy)\b|\b(?:design|spec|plan|review|research|survey|measure|profile|release|deploy|publish|upload) (?:and|the|an?|how|what|which|whether|why|of|for|our|new|v?\d[\w.]*)\b|\b(?:design|spec|plan|review|research|survey|release)$/i;
const LARGE_BRIEF = /\b(?:multi-?day|several (?:days|weeks|pull requests|PRs)|in stages|staged (?:build|rollout)|write (?:a|the) (?:spec|design)|(?:large|big|major) (?:change|port|refactor|rewrite|feature))\b/i;
/** A date, or a person's word, that the brief itself makes the start wait for. The ledger's own gates are read apart. */
const WAITS_FOR_SOMEONE =
  /\b(?:do not start|don't start|not (?:to be )?start(?:ed)? (?:before|until)|start (?:only )?(?:after|once|when)|hold (?:this |it )?(?:until|for)|on hold|wait(?:s|ing)? for (?:\w+'s |an? |the )?(?:go|ok|approval|yes|word|answer)|(?:needs|pending) (?:\w+'s )(?:go|ok|approval|yes|word)|(?:not before|not until|no earlier than) (?:the )?(?:\d|mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|tomorrow|next)\w*)\b/i;
const URGENT_WORDS = /\b(?:urgent|frantic|asap|emergency|immediately|hotfix|right now)\b/i;
/** The same three in a brief, where they must be said of this request: a brief may name an old crash, or what is not urgent. */
const URGENT_BRIEF = /\b(?:this|it) (?:is|'s) (?:very |really )?(?:urgent|frantic|an emergency)\b|(?:^|\n)\W*urgent\b|\basap\b|\bhotfix\b/i;
const FAILURE_BRIEF =
  /\b(?:game|client|server|editor|engine|player|sector|it|which|that|this) (?:then |now |also |always |sometimes )?(?:crash(?:es|ed)|panic(?:s|ked)|hangs|hung|freezes|froze|deadlock(?:s|ed)|desync(?:s|ed))\b|\b(?:is|was|causes?|caused|leads? to|ends? in) an? (?:\w+ )?(?:crash|panic|hang|freeze|deadlock|desync)\b|\b(?:host|clients?|peers?|machines?) (?:and \w+ )?(?:desync|diverge)\w*/i;
const TRUNK_BRIEF = /\bfixes-trunk\b|\b(?:main|master|trunk) (?:is|was|went|goes) (?:broken|red|failing|flaky)\b|\b(?:broken|red|failing|flaky) (?:main|master|trunk)\b/i;
/** A person named as the one who must decide first; "the player has to choose" is the game's. */
const PERSON_DECIDES = /\b(?!Players?\b|Users?\b|The\b|It\b|This\b|That\b|You\b|He\b|She\b|They\b|We\b|One\b|Which\b|FFU\b)(?:[A-Z]\w+|lothsahn) (?:has|needs) to (?:say|decide|choose|pick|approve|confirm|answer)\b|\b(?:ask|check with) (?:Ben|[Ll]othsahn) (?:first|before)\b/;
const FAILURE_WORDS = /\b(?:crash(?:es|ed|ing)?|panic(?:s|ked|king)?|hang(?:s|ing)?|hung|freez(?:e|es|ing)|frozen|deadlock\w*|desync\w*|diverg\w*|data loss|corrupt\w*)\b/i;
const TRUNK_WORDS = /\bfixes-trunk\b|\b(?:broken|red|failing|flaky) (?:main|master|trunk|tests?|CI|checks?)\b|\b(?:main|master|trunk|CI) (?:is|was|went|goes|runs?) (?:broken|red|failing|flaky)\b|\bflak(?:y|e|es|iness)\b/i;

/** The repository a request is for, by repoKey; undefined when it does not say, and then it is never grouped. */
export function groupRepoOf(w: WorkItem): string | undefined {
  return repoKey(w.repo) ?? (readsAsFfuWork(w) ? repoKey('ffu') : undefined);
}

/** Why `w` is large, or undefined when it reads as small. */
export function largeReason(w: Pick<WorkItem, 'title' | 'brief' | 'constraints'>): string | undefined {
  const title = LARGE_TITLE.exec(w.title);
  if (title) return `its title says "${title[0]}"`;
  const text = `${w.brief}\n${w.constraints ?? ''}`;
  if (text.length > SMALL_BRIEF_CHARS) return `its brief is ${text.length} characters (small: at most ${SMALL_BRIEF_CHARS})`;
  const steps = text.split('\n').filter((l) => /^\s*(?:[-*•]|\d+[.)])\s+\S/.test(l)).length;
  if (steps > SMALL_STEPS) return `its brief has ${steps} steps (small: at most ${SMALL_STEPS})`;
  const brief = LARGE_BRIEF.exec(text);
  return brief ? `its brief says "${brief[0]}"` : undefined;
}

export interface GroupFacts {
  fixesTrunk?: (w: WorkItem) => boolean;
  underWay?: (id: string) => boolean;
  /** Started, running or gathered elsewhere: another open request waits on it, or it on another. */
  waitedOn?: (w: WorkItem) => boolean;
  /** Why the computer `w` or its group must run on keeps it out. Absent: any pin does. */
  pinProblem?: (w: WorkItem) => string | undefined;
}

/**
 * Why `w` never shares a job, or undefined when it may. The brief of w11771 names them: urgent work, crashes, hangs and
 * desyncs, a broken main, large items, and work under a hold, a date or a person's go; the rest are kinds of request whose
 * start, place or close is their own.
 */
export function groupExcluded(w: WorkItem, facts: GroupFacts = {}): string | undefined {
  const closed = startProblem(w);
  if (closed) return closed;
  if (hadWorker(w)) return 'it already had a worker';
  if (w.prs?.some((p) => p.via)) return 'it has a pull request already';
  if (!SENT_STATES.has(w.status)) return `it is ${w.status}`;
  if (atLeast(effectivePriority(w), 'urgent')) return `it is ${effectivePriority(w)}`;
  if (w.openPrPass) return `${w.openPrPass.by} asked to start it now`;
  const words = `${w.title}\n${w.brief}`;
  // A failure is looked for in the title and by the triage's own reading: a brief may name an old crash in passing.
  const failure = failureOf(w);
  if (failure) return `it is a ${failure.kind}`;
  const failing = FAILURE_WORDS.exec(w.title);
  if (failing) return `its title says "${failing[0]}"`;
  const urgent = URGENT_WORDS.exec(w.title);
  if (urgent) return `its title says "${urgent[0]}"`;
  if (TRUNK_WORDS.test(w.title) || facts.fixesTrunk?.(w)) return 'it fixes a broken or flaky main';
  const said = FAILURE_BRIEF.exec(w.brief) ?? URGENT_BRIEF.exec(w.brief);
  if (said) return `its brief says "${said[0].trim()}"`;
  if (TRUNK_BRIEF.test(w.brief)) return 'it fixes a broken or flaky main';
  const gate = gatesOf(w).find((g) => g.kind !== 'openprs' && g.kind !== 'group');
  if (gate) return `it is blocked on ${gate.what}`;
  if (w.question || w.needsYou || w.flag || w.approval?.state === 'pending') return 'it waits on a person';
  const go = WAITS_FOR_SOMEONE.exec(words) ?? WAITS_FOR_SOMEONE.exec([w.constraints ?? '', ...(w.notes ?? []).map((n) => n.text)].join('\n'));
  if (go) return `it says "${go[0]}"`;
  const decides = PERSON_DECIDES.exec(`${words}\n${w.constraints ?? ''}`);
  if (decides) return `it says "${decides[0]}"`;
  // What one request was allowed holds for its worker, who would have it for the others too.
  if (w.ledgerRead || w.spendRead || w.mainCloneAccess || w.loadTestYes || w.heavyWorkYes || w.slotGrants?.length || w.benchGrants?.length) return 'a person allowed it something of its own';
  if (w.conditional?.length) return 'a decision it was given depends on a condition';
  if (w.source) return "it came from a player or a bot, whose words keep their own worker";
  if (w.delegation || w.unattributed) return 'no person asked for it themselves';
  if (w.pair || w.timedLeg || w.legs?.length || w.fanOut) return 'it runs in legs';
  if (w.report) return 'it is a report';
  if (w.diskCleanup) return 'it is a disk clean-up';
  const pinned = facts.pinProblem ? facts.pinProblem(w) : w.machinePin && 'it is pinned to a computer';
  if (pinned) return pinned;
  if (w.handedBack || w.reopenedAt || w.handoff) return 'it carries on earlier work';
  if (needsLive(w) || needsBuild(w) || needsTimed(w)) return 'it needs a place of its own (a Live view, a build or a timed run)';
  if (facts.waitedOn?.(w)) return 'another request waits on it';
  if (facts.underWay?.(w.id)) return 'it is being started';
  return largeReason(w);
}

/** Whom a request belongs to, for payment, commits and every requester: only equal ones share a worker. */
export function groupOwner(w: WorkItem): string {
  const people = [...new Set([w.requestedBy, ...w.requesters].map((r) => r.userId.toLowerCase()))].sort();
  return [w.requestedBy.userId.toLowerCase(), people.join('+'), w.runsFor?.userId.toLowerCase() ?? '', w.runsFor?.githubUserId?.toLowerCase() ?? ''].join('|');
}

/** What must be equal within a group: the repository, the people, and the kind of place its worker needs. */
export function groupBucket(w: WorkItem): string | undefined {
  const repo = groupRepoOf(w);
  return repo && [repo, groupOwner(w), w.needs ?? 'game', isFfuCargoWork(w) ? 'build' : ''].join('|');
}

// ---------------------------------------------------------------- the area

const STOP = new Set(
  `leave leaves alone nothing guard guards time times big the and for with from into its their that this when not are was has have had only now new old off out over under after before while each every one two all any can does did
  than then them they what which who how per via show shows shown draw draws drawn stay stays keep keeps kept take takes set sets main part row follow follows following step way
  more less first last again still same own like also through between where there here been being but must should would could will may let lets get gets got give gives given
  fix fixes fixed add adds added make makes made use uses used port ports match matches matched parity test tests stop stops no longer instead without within up down
  request pull small bug issue change changes changed update updates work works player players game ffu ff1`.split(/\s+/),
);

/** The words of a title that could name an area: no ids, no verbs every fix uses, singular. */
export function areaWords(title: string): Set<string> {
  const out = new Set<string>();
  for (const [raw] of title.replace(/\bw\d+\b|#\d+/gi, ' ').matchAll(/[A-Za-z][A-Za-z0-9_]{2,}/g)) {
    const w = raw.toLowerCase().replace(/ies$/, 'y').replace(/([a-z]{3})(?<!s)s$/, '$1');
    if (!STOP.has(raw.toLowerCase()) && !STOP.has(w)) out.add(w);
  }
  return out;
}

/** The files a request names, by file name: two briefs write one path in different lengths. */
export function areaFiles(w: Pick<WorkItem, 'title' | 'brief'>): Set<string> {
  const text = `${w.title}\n${w.brief}`.slice(0, SMALL_BRIEF_CHARS + 200);
  return new Set([...text.matchAll(/[\w./-]*\b[\w-]+\.(?:rs|cs|ts|tsx|js|mjs|py|sh|ps1|ya?ml|toml|wgsl|shader|hlsl|css|uxml|uss|prefab|asset)\b/g)].map((m) => m[0].split('/').pop()!.toLowerCase()));
}

const specKeys = (w: Pick<WorkItem, 'keys'>) => (w.keys ?? []).filter((k) => /^spec:/i.test(k)).map((k) => k.toLowerCase());

interface Area {
  words: Set<string>;
  files: Set<string>;
}

/** How common each word and file is among a repository's requests: what a shared one is worth. */
export class AreaIndex {
  private readonly words = new Map<string, number>();
  private readonly files = new Map<string, number>();
  private readonly areas = new Map<string, Area>();
  private n = 0;

  constructor(corpus: Iterable<Pick<WorkItem, 'id' | 'title' | 'brief'>>, read: (w: Pick<WorkItem, 'id' | 'title' | 'brief'>) => Area = readArea) {
    for (const w of corpus) {
      const a = read(w);
      this.areas.set(w.id, a);
      this.n++;
      for (const x of a.words) this.words.set(x, (this.words.get(x) ?? 0) + 1);
      for (const x of a.files) this.files.set(x, (this.files.get(x) ?? 0) + 1);
    }
  }

  /** Never fewer than 6 uses: with a short ledger everything would be common. */
  private common(uses: number): boolean {
    return uses > Math.max(6, this.n * COMMON_SHARE);
  }

  /** How close two requests are and in what, or undefined when nothing says they share an area. */
  link(a: Pick<WorkItem, 'id' | 'title' | 'brief' | 'keys'>, b: Pick<WorkItem, 'id' | 'title' | 'brief' | 'keys'>): { score: number; strong: boolean; why: string } | undefined {
    const x = this.areas.get(a.id) ?? readArea(a);
    const y = this.areas.get(b.id) ?? readArea(b);
    const files = [...x.files].filter((f) => y.files.has(f) && !this.common(this.files.get(f) ?? 0));
    const words = [...x.words].filter((w) => y.words.has(w));
    // A short ledger is scored as one of 400 requests: with 10 to count, no word is ever rare.
    const n = Math.max(this.n, 400);
    const score = words.reduce((s, w) => s + Math.log(n / Math.max(1, this.words.get(w) ?? 1)), 0);
    const near = words.length >= 2 && score >= WORDS_SCORE;
    const spec = specKeys(a).find((k) => specKeys(b).includes(k));
    if (!files.length && !near && !(spec && words.length)) return undefined;
    const why = [files.length ? `both name ${files.slice(0, 2).join(' and ')}` : '', words.length ? `both are about ${words.slice(0, 4).join(', ')}` : '', spec ? `both are ${spec.replace(':', ' ')}` : ''].filter(Boolean).join('; ');
    return { score: score + (files.length ? 10 + files.length : 0) + (spec ? 3 : 0), strong: files.length > 0 && words.length > 0, why };
  }
}

export const readArea = (w: Pick<WorkItem, 'title' | 'brief'>): Area => ({ words: areaWords(w.title), files: areaFiles(w) });

// ---------------------------------------------------------------- the groups

export interface PlannedGroup {
  members: WorkItem[];
  why: string;
  repo: string;
}

/** Whether the two may never be put together again: one was taken out of a group with the other. */
export const keptApart = (a: WorkItem, b: WorkItem): boolean => !!a.groupApart?.includes(b.id) || !!b.groupApart?.includes(a.id);

/**
 * The groups to make of `candidates` (each already allowed by groupExcluded): closest pair first, then whichever request is
 * close to EVERY member, up to GROUP_MAX, so a chain of near misses never ends up in one job. `strongOnly` (auto mode) takes
 * only pairs that name one same file and share a word: nobody looks at those before they start.
 */
export function planGroups(candidates: readonly WorkItem[], index: AreaIndex, strongOnly = false): PlannedGroup[] {
  const buckets = new Map<string, WorkItem[]>();
  for (const w of candidates) {
    const bucket = groupBucket(w);
    const key = bucket && `${bucket}|${groupNeeds(w)}`;
    if (key) buckets.set(key, [...(buckets.get(key) ?? []), w]);
  }
  const out: PlannedGroup[] = [];
  for (const of of buckets.values()) {
    if (of.length < GROUP_MIN) continue;
    const links = new Map<string, { score: number; why: string }>();
    const key = (a: WorkItem, b: WorkItem) => (a.id < b.id ? `${a.id} ${b.id}` : `${b.id} ${a.id}`);
    const pairs: { a: WorkItem; b: WorkItem; score: number }[] = [];
    for (let i = 0; i < of.length; i++) {
      for (let j = i + 1; j < of.length; j++) {
        const [a, b] = [of[i], of[j]];
        const l = keptApart(a, b) ? undefined : index.link(a, b);
        if (!l || (strongOnly && !l.strong)) continue;
        links.set(key(a, b), l);
        pairs.push({ a, b, score: l.score });
      }
    }
    pairs.sort((p, q) => q.score - p.score || key(p.a, p.b).localeCompare(key(q.a, q.b)));
    const used = new Set<string>();
    for (const { a, b } of pairs) {
      if (used.has(a.id) || used.has(b.id)) continue;
      const members = [a, b];
      while (members.length < GROUP_MAX) {
        let best: { w: WorkItem; score: number } | undefined;
        for (const w of of) {
          if (used.has(w.id) || members.includes(w)) continue;
          const to = members.map((m) => links.get(key(m, w)));
          if (to.some((l) => !l)) continue;
          const score = Math.min(...to.map((l) => l!.score));
          if (!best || score > best.score) best = { w, score };
        }
        if (!best) break;
        members.push(best.w);
      }
      for (const m of members) used.add(m.id);
      members.sort(capacityOrder);
      out.push({ members, why: links.get(key(a, b))!.why, repo: groupRepoOf(a)! });
    }
  }
  return out;
}

/** The computers a request is pinned to or was queued for, in one order; empty when any will do. A confirmed member's are kept in groupHeld. */
export const groupNeeds = (w: WorkItem): string => [...(w.machinePin?.ids ?? w.groupHeld?.needs ?? w.queuedFor?.needs ?? w.openPrHeld?.needs ?? [])].map((n) => n.toLowerCase()).sort().join('+');

/** The members of `w`'s group, its lead first, that `find` still has in it. */
export function membersOf(w: Pick<WorkItem, 'group'>, find: (id: string) => WorkItem | undefined): WorkItem[] {
  const g = w.group;
  if (!g) return [];
  return g.members.map(find).filter((m): m is WorkItem => m?.group?.id === g.id).sort((a, b) => Number(b.id === g.lead) - Number(a.id === g.lead));
}

/**
 * What the one worker of a group is told, before each member's own request as filed. Each member is finished, reported and
 * closed by itself: closing one says nothing of the others.
 */
export function groupBrief(group: WorkGroup, members: readonly Pick<WorkItem, 'id' | 'title'>[], again = false): string {
  const ids = members.map((m) => m.id);
  return [
    `\n\n---\nOne job, ${members.length} requests (group ${group.id}, added by the harness, w11771): ${group.why}. Do them all, on one branch and in ONE pull request${again ? ', which the worker before you may have begun: carry on from its branch and pull request (the handovers below)' : ''}:`,
    ...members.map((m) => `- ${m.id}: ${m.title}`),
    '',
    `- Make each request its own commit or commits, never one commit for two, so one can be taken out again.`,
    `- The pull request's description has one line for each request in it, each on its own line: ${ids.map((id) => `\`Request: ${id}\``).join(', ')}, and every \`Discord:\` and \`Report:\` line each one needs.`,
    `- Verify each request against its own done-criteria. In your report give each its own part, and one \`DONE: <id>\` line for each that is verified; ${ids[0]}'s DONE closes ${ids[0]} only. One that is not finished gets \`<id>: still open: <what is left>\`.`,
    `- One that fails, grows large or turns out not to belong must not hold up the others: take its commits out of the pull request onto a pushed branch of its own, take its \`Request:\` line out, and end your report with a line \`UNGROUP: <id>: <why, and its branch>\`. It goes back to the queue with that and gets its own worker.`,
  ].join('\n');
}

/** The members a worker's report asks to take out of its group: `UNGROUP: w123: why`. */
export function ungroupLines(report: string): { id: string; why: string }[] {
  return [...stripCodeFences(report).matchAll(/^[ \t*_`-]*UNGROUP:[ \t*_`]*(w\d+)\b[*_`]*[ \t]*[:,-]?[ \t]*(.*)$/gim)].map((m) => ({ id: m[1].toLowerCase(), why: m[2].replace(/[`*]+$/, '').trim().slice(0, 400) || 'its worker gave no reason' }));
}

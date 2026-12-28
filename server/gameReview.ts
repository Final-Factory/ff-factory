/**
 * w11793: a functional change to a game gets a person's review before a worker starts (lothsahn, 2026-12: "Please have me
 * review all functional game changes to ff1 before they get filed ... Test changes are fine ... Game crashes hangs and
 * stalls can be fixed automatically ... I'd really like the review to happen before we start work").
 *
 * This file decides and nothing else: what kind of change a request asks for, whether a person's own words ask for it, which
 * files of a pull request are the game, and whether the pull request may merge. The hold itself is the intake's own approval
 * (WorkItem.approval, config intake.reviewers): there is no second approval system. docs/game-review.md.
 *
 * Two checks, one behind the other. At filing the text is all there is, so an unclear request is held. At the merge the files
 * are known, so a request that started as tests, tooling, docs, stills or a diagnosis and then changed the game is held there.
 * Only a crash, hang, stall or desync request may change the game without a person, so those are read strictly: by a
 * report's own kind or by the title, never by the brief, which names crashes in passing.
 */
import type { GameChangeKind, GameReviewMode, WorkItem } from '../shared/types.ts';
import { GAME_BRIEF, HOLD_WHY } from '../shared/gameHold.ts';
import { readsAsFfuWork } from '../shared/capacity.ts';
import { structuredFailure, wordFailure } from './failurePriority.ts';
import { repoKey } from './openPrLimit.ts';
import { REPO_CI } from './repoCi.ts';

/**
 * The kinds that may start without a person, each switchable. `desync` is the orchestrators' reading of the earlier intake
 * rule, not lothsahn's words; `trunk` (the server's own request for a trunk that does not build, or a batch revert that
 * conflicts) is this change's.
 */
export const EXEMPT_KINDS = ['crash', 'hang', 'stall', 'desync', 'trunk', 'tests', 'tooling', 'docs', 'stills', 'diagnosis'] as const;
export type ExemptKind = (typeof EXEMPT_KINDS)[number];
/** The kinds whose pull request may also change the game. */
const FIXES: ReadonlySet<GameChangeKind> = new Set<GameChangeKind>(['crash', 'hang', 'stall', 'desync', 'trunk']);
/** What an orchestrator may declare for a request whose text is unclear: only kinds the merge check stands behind. */
export const DECLARABLE = ['tests', 'tooling', 'docs', 'stills', 'diagnosis'] as const;
export type DeclaredKind = (typeof DECLARABLE)[number];

export interface GameReviewRule {
  mode: GameReviewMode;
  /** A kind set to false is held like any other change. Absent: exempt. */
  exempt?: Partial<Record<ExemptKind, boolean>>;
}
/** Live config `gameReview`: repository ("owner/name") to its rule, over the default in server/repoCi.ts. */
export type GameReviewConfig = Record<string, GameReviewRule>;

export interface RepoReview {
  repo: string;
  key: string;
  mode: 'warn' | 'on';
  exempt: (k: GameChangeKind) => boolean;
  notGame: readonly RegExp[];
}

const ruleRepo = (repo: string | undefined) => {
  const key = repoKey(repo);
  return key ? REPO_CI.find((c) => c.gameReview && repoKey(c.repo) === key) : undefined;
};

/** The rule of a repository, or undefined when it has none or its rule is off. */
export function reviewOf(repo: string | undefined, cfg: GameReviewConfig | undefined): RepoReview | undefined {
  const c = ruleRepo(repo);
  if (!c?.gameReview) return undefined;
  const key = repoKey(c.repo)!;
  const live = Object.entries(cfg ?? {}).find(([k]) => repoKey(k) === key)?.[1];
  const mode = live?.mode ?? c.gameReview.mode;
  if (mode === 'off') return undefined;
  const set: Partial<Record<string, boolean>> = { ...c.gameReview.exempt, ...live?.exempt };
  return { repo: c.repo, key, mode, exempt: (k) => (EXEMPT_KINDS as readonly string[]).includes(k) && set[k] !== false, notGame: c.gameReview.notGame };
}

/** The rule a request is under: its own repository's, else the project's game; none for portal work and for FFU work. */
export function reviewOfWork(w: Pick<WorkItem, 'ledger' | 'repo' | 'title' | 'brief'>, gameRepo: string | undefined, cfg: GameReviewConfig | undefined): RepoReview | undefined {
  if (w.ledger === 'portal') return undefined;
  if (w.repo?.trim()) return reviewOf(w.repo, cfg);
  // A title that names FF1 is FF1's, whatever else it names; one that opens with FFU is FFU's, even if it needs a game sandbox.
  if (!FF1.test(w.title) && (/^ffu\b/i.test(plainTitle(w.title)) || readsAsFfuWork(w))) return undefined;
  return reviewOf(gameRepo, cfg);
}
const FF1 = /\bff1\b|\bfinal-factory\/finalfactory\b/i;

/**
 * The record of the game project's work for another repository: nothing at filing. Its pull request on the game's own
 * repository is held like any other, since the repository was read from what the request says of itself.
 */
export function recordOther(w: WorkItem, gameRepo: string | undefined, cfg: GameReviewConfig | undefined, at: string): void {
  const rule = w.ledger === 'portal' ? undefined : reviewOf(gameRepo, cfg);
  if (rule) w.gameReview = { kind: 'other', why: w.repo?.trim() ? `it was filed for ${w.repo.trim().slice(0, 80)}` : 'its text reads as FFU work', mode: rule.mode, held: false, at };
}

/** The value of config `gameReview`, checked; undefined puts every repository back on its default. */
export function readGameReview(value: unknown): GameReviewConfig | undefined {
  if (value === undefined || value === null) return undefined;
  const say = 'gameReview is { "Final-Factory/FinalFactory": { "mode": "off" | "warn" | "on", "exempt": { "desync": false } } }';
  let o: unknown = value;
  if (typeof o === 'string') {
    try {
      o = JSON.parse(o) as unknown;
    } catch {
      throw new Error(say);
    }
  }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new Error(say);
  const out: GameReviewConfig = {};
  for (const [repo, v] of Object.entries(o as Record<string, unknown>)) {
    const known = ruleRepo(repo);
    if (!known) throw new Error(`${say}; "${repo.slice(0, 60)}" has no game review (server/repoCi.ts gives a repository one)`);
    const r = (typeof v === 'object' && v !== null ? v : {}) as { mode?: unknown; exempt?: unknown };
    if (r.mode !== 'off' && r.mode !== 'warn' && r.mode !== 'on') throw new Error(`${say}; mode is off, warn or on`);
    const extra = Object.keys(r).find((k) => k !== 'mode' && k !== 'exempt');
    if (extra) throw new Error(`${say}; it has no "${extra.slice(0, 40)}"`);
    const exempt: Partial<Record<ExemptKind, boolean>> = {};
    if (r.exempt !== undefined) {
      if (typeof r.exempt !== 'object' || r.exempt === null || Array.isArray(r.exempt)) throw new Error(say);
      for (const [k, on] of Object.entries(r.exempt)) {
        if (!(EXEMPT_KINDS as readonly string[]).includes(k) || typeof on !== 'boolean') throw new Error(`${say}; exempt takes true or false for ${EXEMPT_KINDS.join(', ')}`);
        exempt[k as ExemptKind] = on;
      }
    }
    out[known.repo] = { mode: r.mode, ...(Object.keys(exempt).length ? { exempt } : {}) };
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------- what a request asks for

/** The whole program stands still, not a ship, a bot or an animation: what a hang, a freeze or a stall must name. */
const PROGRAM =
  /\b(?:the game|games?|client|host|server|editor|engine|app|application|main thread|render thread|worker threads?|heartbeats?|loading|loads? (?:screen|of|a|the)|(?:on|at|while|when|during|after) (?:load|loading|save|saving|start ?up|launch|boot|quit|quitting|exit|join|joining|connect(?:ing)?)|autosaves?|lockstep|process|not responding|(?:stops?|stopped) responding|watchdog)\b/i;
const STALL = /\bstall(?:s|ed|ing)?\b/i;
/** More than the fix: with one of these a crash title also changes the game, so a person looks. */
const MORE = /\b(?:adds?|adding|new|introduces?|re-?balances?|redesigns?|also|increases?|decreases?|raises?|lowers?|nerfs?|buffs?|re-?works?|replaces?)\b/i;
/** Crash words about the reporting of crashes. */
const REPORTING =
  /\bcrash(?:es)?(?:['’]s)? (?:dumps?|reports?|reporters?|uploads?|logs?|are (?:not )?(?:sent|reported))\b|\b(?:hangs?|freezes?|desyncs?) (?:reporters?|uploads?|are (?:not )?(?:sent|reported)|reports? (?:is|are|was|were|do|does|go|goes|never|not)\b)/i;

// BAL-mid-lifeastwo, CLIP-W2681, MP-W1782-circuit-blueprint: the nightly lab's scenario ids.
const TESTS = /\b(?:(?:BAL|CLIP|MP|SOLO|DECK|VIS)-[\w-]+|tests?|testing|test-?cases?|regression checks?|fixtures?|scenarios?|flak(?:y|es?|iness)|(?:edit|play)mode|census|audits?|soak|repro)\b/i;
const TOOLING =
  /\b(?:nightly|bench(?:es|mark\w*)?|ci|github actions?|workflows?|build scripts?|build_player|player slots?|test_player_slots|[\w-]+\.(?:py|sh|yml|yaml)|runners?|harness|merge gate|art exporter|editor tools?|profil(?:er|ing) (?:tool|script|run)s?|release notes|version bump|bump the version|steam (?:build|upload|branch)|cache reuse)\b/i;
const DOCS = /\b(?:docs?|documentation|readme|changelog|claude\.md|agents\.md|how ?to ?play|wiki|specs?|patch notes)\b/i;
// One "still" is a picture only as a noun ("a still of the menu"): "the card still lists Charge" is a bug in the game.
const STILLS =
  /\b(?:stills|(?:an?|one|each|every|the|new|reference) still(?=\s*(?:$|[.,;:()]|(?:of|for|from|image|picture|frame)\b))|screenshots?|reference (?:captures?|clips?|shots?|images?)|captures? (?:of|for)|(?:ui|screen|visual) evidence|footage|how to film)\b|^captures?\b/i;
/** What a title's opening ("clip: ...") says it makes. */
const EVIDENCE = /^(?:clips?|proofs?|ff1 reference)$/i;
const NOUNS: readonly [DeclaredKind, RegExp][] = [
  ['stills', STILLS],
  ['tests', TESTS],
  ['tooling', TOOLING],
  ['docs', DOCS],
];
const RELEASE = /^(?:release\b|v?\d+(?:\.\d+)+ release(?=\s*(?:$|[(:,]|(?:on|to|via)\b))|cut (?:a |the )?release\b|(?:\d+\.){2,3}\d+\s*$|(?:a )?(?:quick|urgent|new) (?:dev )?(?:release|build)\b|push a new (?:dev )?build\b)/i;
const DIAGNOSIS =
  /^(?:please )?(?:investigate|find out|why|diagnose|research|report|measure|profile|audit|look into|check (?:whether|if|why|that)|compare|review|list|explain|triage|estimate|work out|figure out|is|are|does|do|what|how|where|which|when)\b/i;
/**
 * Openings that run or read the game as it is, whatever verbs the rest holds ("Verify Land mode keeps paths", "Time the
 * frame-cap fix"). Not "Play a sound when ...", "Time the waves to the music" or "Read-only mode for blueprints".
 */
const RUNS =
  /^(?:please )?(?:verify\b|settle by (?:a )?runs?\b|read-only(?::| (?:analysis|audit|check|count|investigation|look|replay|report|research|review|search|study|survey)\b)|timed (?:a\/b|check|comparison|runs?)\b|time (?:how|(?:the|an?) (?!.*\b(?:to|with|so|when)\b))|play (?:the|through|as|an?) (?!.*\b(?:sounds?|music|animations?|effects?|jingles?|cues?|voices?|clips?|alerts?|alarms?|when|whenever|if)\b)|record (?:a|the) (?:clip|video)\b|answer (?!.*\b(?:when|if)\b))/i;
/** A verb that changes something: with one, a diagnosis or a clause about something else is a change. */
const CHANGES =
  /\b(?:fix(?:e[sd])?|fixing|implement\w*|build it|adds?|make|makes|change[sd]?|remove[sd]?|restore[sd]?|repair\w*|stops?|no longer|let|lets|allow\w*|enforce\w*|keeps?|give|gives|show|shows|port|ports|re-?work\w*|replace[sd]?|disable[sd]?|enable[sd]?|raise[sd]?|lower\w*|increase\w*|reduce\w*|credit|transfer|skip|hide|move[sd]?|guard|harden|re-?balance\w*|re-?design\w*|tune[sd]?|tweak\w*|introduce\w*|nerf\w*|buff\w*|rename[sd]?|swap\w*|convert\w*|improve\w*|speed up|turns? (?:on|off))\b/i;

export interface GameChange {
  kind: GameChangeKind;
  /** In one line, for the request's log and its row. */
  why: string;
}

const said = (re: RegExp, s: string) => re.exec(s)?.[0].trim() ?? '';

/** The title without its leading request ids and branch tag ("[pre-1.0] w9513: "). */
export const plainTitle = (t: string) => t.replace(/^\s*(?:\[[^\]]{1,30}\]\s*)?(?:w\d+(?:\s*[,/&]\s*w\d+)*\s*:?\s*)?/i, '').trim();

/** A crash, hang, stall or desync the request is the fix for, read from a report's own kind, else the title alone. */
function failureChange(w: Pick<WorkItem, 'title' | 'source' | 'triage'>): GameChange | undefined {
  const t = plainTitle(w.title);
  const f = structuredFailure(w.source, w.triage);
  if (f) return { kind: f.kind, why: f.why };
  if (MORE.test(t) || REPORTING.test(t)) return undefined;
  const word = wordFailure(t);
  if (word && (word.kind !== 'hang' || PROGRAM.test(t))) return { kind: word.kind, why: word.why };
  if (STALL.test(t) && PROGRAM.test(t)) return { kind: 'stall', why: `its title says "${said(STALL, t)}" of the running game` };
  return undefined;
}

/** The kind a title names when every part of it that changes something is about tests, tooling, docs or stills. */
function nounChange(title: string): GameChange | undefined {
  const t = plainTitle(title);
  const hit = (s: string) => NOUNS.find(([, re]) => re.test(s));
  const head = /^([^:]{1,60}):\s/.exec(t)?.[1];
  if (head && EVIDENCE.test(head)) return { kind: 'stills', why: `its title is about stills ("${head}")` };
  const lead = head ? hit(head) : undefined;
  if (lead) return { kind: lead[0], why: `its title is about ${lead[0]} ("${said(lead[1], head!)}")` };
  const about = hit(t);
  if (!about) return undefined;
  const parts = t.split(/[;:,(]|\band\b/i).map((p) => p.trim());
  // "..., so a mask bake no longer sets off a collection" says what the change is for, not a second change.
  if (parts.some((p) => CHANGES.test(p) && !hit(p) && !/^(?:so|because|which)\b/i.test(p))) return undefined;
  // "Fix the requester count found by the nightly run": what is changed comes before the word that joins the noun to it.
  const before = t.slice(0, about[1].exec(t)?.index ?? 0);
  if (/\b(?:by|from|in|after|on|with|per|for)\b/i.test(before) && CHANGES.test(before)) return undefined;
  return { kind: about[0], why: `its title is about ${about[0]} ("${said(about[1], t)}")` };
}

/** "..., and fix what breaks": a later part that orders a change. "keeps" and "fixed" say what is looked at. */
const thenChanges = (t: string) =>
  t
    .split(/[;:,(/]|\b(?:and|then|or)\b/i)
    .slice(1)
    .some((p) => {
      const m = CHANGES.exec(p.trim());
      return m?.index === 0 && !/(?:s|ed)$/i.test(m[0]);
    });

/** Sources that start by themselves to find out what is wrong: a change to the game they find is handed up. */
const DIAGNOSES: Partial<Record<NonNullable<WorkItem['source']>['kind'], string>> = {
  nightly: 'the nightly lab filed it to find the cause',
  'nightly-review': 'the nightly merge review filed it',
  'master-batch': 'a red master batch filed it to find the cause',
  'folder-save': 'it saves work left in a folder',
  'harness-route': 'it builds a route for the harness',
};

/** What a request asks for. `declared` (its orchestrator's word) counts only where the text says nothing clear. */
export function changeOf(w: Pick<WorkItem, 'title' | 'source' | 'triage' | 'report'> & Partial<Pick<WorkItem, 'timedLeg' | 'pair' | 'folderSave'>>, declared?: DeclaredKind): GameChange {
  if (w.timedLeg || w.pair) return { kind: 'tests', why: 'it is a run for another request' };
  if (w.folderSave) return { kind: 'diagnosis', why: DIAGNOSES['folder-save']! };
  const t = plainTitle(w.title);
  const failure = failureChange(w);
  if (failure) return failure;
  const kind = w.source?.kind;
  if (kind === 'nightly-run') return { kind: 'tooling', why: 'it is the night’s scheduled run' };
  if (kind === 'release' || RELEASE.test(t)) return { kind: 'tooling', why: 'it is a release' };
  if (kind && DIAGNOSES[kind]) return { kind: 'diagnosis', why: DIAGNOSES[kind]! };
  const noun = nounChange(w.title);
  if (noun) return noun;
  if (RUNS.test(t) && !thenChanges(t)) return { kind: 'diagnosis', why: `its title asks to run or read the game as it is ("${said(RUNS, t)}")` };
  const asks = CHANGES.test(t);
  if (asks) return { kind: 'game', why: `its title asks for a change ("${said(CHANGES, t)}") that is not named as tests, tooling, docs, stills or a crash, hang or stall fix` };
  if (DIAGNOSIS.test(t)) return { kind: 'diagnosis', why: `its title asks to find something out ("${said(DIAGNOSIS, t)}")` };
  if (w.report) return { kind: 'diagnosis', why: 'it is marked as a report' };
  if (declared) return { kind: declared, why: `its orchestrator declared it ${declared}, and its title does not say otherwise` };
  return { kind: 'unclear', why: 'its title does not say what kind of change it is, and an unclear one is held' };
}

// ---------------------------------------------------------------- a person's own words

const COMMON = new Set(
  'about after again also been before being could does doing done dont from game games have into just like make more much need only other please really request should some something still than that their them then there these they thing things this those time want wants well were what when where which while will with without work would your final factory look check worker start file'.split(' '),
);
const stem = (s: string) => s.replace(/(?:ing|ies|ed|es|s|y)$/, '');
const content = (s: string) => new Set((s.toLowerCase().match(/[a-z][a-z'-]{3,}/g) ?? []).filter((x) => !COMMON.has(x)).map(stem));

/**
 * Whether words a person wrote ask for this request: at least four words, more than a question about how things stand, and
 * about the same thing as its title. The caller has already found them in a message of theirs; a "yes" or "go on" is held,
 * since it does not say what it agrees to and the reviewer's approval is one click.
 */
export function wordsAskFor(words: string | undefined, title: string, shared = 1): boolean {
  const q = words?.replace(/\s+/g, ' ').trim() ?? '';
  if (q.split(' ').length < 4 || PUTS_OFF.test(q)) return false;
  if (/^(?:what|how|when|where|who|is|are|did|do|does|has|have|why|should|if)\b[^.!]*\?\s*$/i.test(q)) return false;
  const mine = content(q);
  const of = content(plainTitle(title));
  return of.size > 0 && [...of].filter((x) => mine.has(x)).length >= Math.min(shared, of.size);
}

/** Words that put a change off or refuse it: they ask for nothing. */
const PUTS_OFF = /\b(?:hold (?:off|on|it|this|that)|not yet|wait (?:for|until|till|with)|(?:don['’]?t|do not|never) (?:file|start|build|make|change|do|merge|ship|add|touch)|leave (?:it|that|this|them) alone)\b/i;

/**
 * The sentence of a person's own messages that asks for this request, or undefined. Nobody chose it as the one that asks, so
 * it shares two words with the title, where a quote its orchestrator picked out shares one.
 */
export function askedIn(messages: readonly string[], title: string): string | undefined {
  const parts = messages.flatMap((m) => m.split(/(?<=[.!?])\s+|\n+/)).map((x) => x.trim());
  return parts.find((x) => wordsAskFor(x, title, 2));
}

// ---------------------------------------------------------------- the record

export interface Known {
  /** A person's own words, already found in a message of theirs. */
  asked?: { by: string; words: string };
  /** The kind, where the server filed it for a known reason. */
  change?: GameChange;
  declared?: DeclaredKind;
  /** Its approval is on record but no reviewer gave it by a click or in a turn of theirs. */
  relayed?: boolean;
}

/**
 * Writes a new request's record and, in mode on, puts it on hold: the intake's own pending approval, which every start
 * already refuses. Answers the line to log. One that is running already is not held; the merge check has it.
 */
export function recordReview(w: WorkItem, rule: RepoReview, k: Known, reviewer: (userId: string) => boolean, at: string): string {
  const change = k.change ?? changeOf(w, k.declared);
  const by = w.approval?.state === 'approved' && w.approval.by !== 'auto' && !k.relayed ? w.approval.by : undefined;
  const approved = !!by && reviewer(by.userId);
  const held = !rule.exempt(change.kind) && !k.asked && !approved;
  w.gameReview = { kind: change.kind, why: change.why, mode: rule.mode, held, at, ...(k.asked ? { asked: { ...k.asked, words: k.asked.words.slice(0, 300), at } } : {}), ...(k.relayed ? { relayed: true } : {}) };
  const stops = held && rule.mode === 'on' && w.status === 'new';
  if (stops && w.approval?.state !== 'pending') w.approval = { state: 'pending', why: `${HOLD_WHY}${change.why}` };
  const why = held ? change.why : k.asked ? `${k.asked.by} asked for it in their own words` : approved ? `approved by ${by!.displayName}` : change.why;
  return reviewLine('filing', w, stops ? 'held' : held ? (rule.mode === 'on' ? 'running, left to the merge check' : 'would hold') : 'passes', why);
}

// ---------------------------------------------------------------- the pull request

/** The files of a pull request that are the game. Whatever the repository's list does not name is the game. */
export function gameFiles(files: readonly string[], rule: Pick<RepoReview, 'notGame'>): string[] {
  const version = (f: string) => /\/FFVersion\.cs$/.test(f);
  // A version bump writes both: the build number in ProjectSettings changes nothing a player does.
  const bump = files.some(version);
  return files.filter((raw) => {
    const f = raw.replace(/\.meta$/, '');
    if (version(f) || (bump && f === 'ProjectSettings/ProjectSettings.asset')) return false;
    return !rule.notGame.some((re) => re.test(f));
  });
}

export interface MergeVerdict {
  /** pass; refuse (mode on); would (it would be refused in mode on). */
  what: 'pass' | 'refuse' | 'would';
  why: string;
  /** The requests without an approval or an exemption. */
  missing: string[];
  files: string[];
}

/** How a request lets its pull request change the game, or undefined. `reviewer`: whether a user id is a reviewer's. */
export function clearedToChange(w: WorkItem, rule: RepoReview, reviewer: (userId: string) => boolean): string | undefined {
  const a = w.approval;
  if (a?.state === 'pending' || a?.state === 'declined') return undefined;
  const g = w.gameReview;
  // An auto-approve rule's approval is no person's, and one FFBox relayed is not the reviewer's own turn.
  if (a?.state === 'approved' && a.by && a.by !== 'auto' && !g?.relayed && reviewer(a.by.userId)) return `${w.id} was approved by ${a.by.displayName}`;
  if (g?.asked) return `${w.id} is asked for in ${g.asked.by}'s own words`;
  if (g && FIXES.has(g.kind) && rule.exempt(g.kind)) return `${w.id} is a ${g.kind} fix`;
  return undefined;
}

/**
 * Whether a pull request may merge. `works`: its requests, each with the requests merged into it (one approval covers what
 * was grouped under it). A request filed before the rule was on (no record, or one written in warn) is never refused: work
 * already under way is not stopped.
 */
export function mergeVerdict(x: { files: readonly string[]; works: readonly { w: WorkItem; merged: readonly WorkItem[] }[]; rule: RepoReview; reviewer: (userId: string) => boolean }): MergeVerdict {
  const files = gameFiles(x.files, x.rule);
  if (!files.length) return { what: 'pass', why: 'it changes no game file', missing: [], files };
  if (!x.works.length) return { what: 'pass', why: 'no request of the ledger is on it', missing: [], files };
  const how: string[] = [];
  const missing: WorkItem[] = [];
  for (const { w, merged } of x.works) {
    const ok = w.approval?.state === 'pending' || w.approval?.state === 'declined' ? undefined : [w, ...merged].map((m) => clearedToChange(m, x.rule, x.reviewer)).find(Boolean);
    if (ok) how.push(ok);
    else missing.push(w);
  }
  if (!missing.length) return { what: 'pass', why: how.join('; '), missing: [], files };
  const bound = missing.filter((w) => w.gameReview?.mode === 'on');
  const stopped = x.rule.mode === 'on' && bound.length ? bound : missing;
  const ids = stopped.map((w) => w.id);
  const list = `${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}`;
  const why = `it changes the game (${list}) and ${ids.join(', ')} ${ids.length > 1 ? 'have' : 'has'} no reviewer's approval, no person's own words asking for it and no crash, hang or stall exemption`;
  return { what: x.rule.mode === 'on' && bound.length ? 'refuse' : 'would', why, missing: ids, files };
}

/** The line every decision logs, for the first day's breakdown by source and kind. */
export function reviewLine(at: 'filing' | 'merge', w: Pick<WorkItem, 'id' | 'title' | 'source' | 'gameReview'>, what: string, why: string): string {
  return `game review: ${at} ${what} ${w.id} source=${w.source?.kind ?? 'request'} kind=${w.gameReview?.kind ?? 'none'} "${w.title.slice(0, 90)}": ${why}`;
}

/** What a request that starts by itself is told: the game change it may find is not its to build. */
export const HAND_UP =
  'Game review (w11793): this request may change tests, scenarios, tooling and docs. A change to the game itself (its code, assets, data or text) needs a yes from a person first (w100240), unless it fixes a crash, hang, stall or desync: when you find one is needed, do not build it; hand up a brief with hand_up_requests: ' +
  GAME_BRIEF +
  '. A pull request that changes the game without that approval is not merged.';

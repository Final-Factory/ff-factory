// The ledger cleanup's rules (docs/orchestrators.md, "Ledger cleanup"): which pull requests belong to a request, when a
// merge ends it, what a worker's final report says, how a worker was cut off, and which requests have gone quiet. All
// pure: server/ledgerSweep.ts gathers the facts and applies the result.
import type { SessionInfo, TranscriptEvent, WorkErrorHandled, WorkItem, WorkPr } from '../shared/types.ts';
import type { Config } from './config.ts';
import { agySilentEnd, handUpsPending, requestWaitOf } from '../shared/workState.ts';
import { discordThreadsIn, mergedText } from './mergedIntake.ts';
import { afterReopen, requestDonesOf } from './work.ts';
import { onRequest } from '../shared/blockers.ts';

export interface CleanupSettings {
  enabled: boolean;
  everyHours: number;
  /** GitHub owner/name repos whose pull requests are linked to requests; undefined: the game repo and this app's own. */
  repos?: string[];
}

/** config.json "ledger.cleanup": on every 4 hours unless set otherwise (1 to 168 hours). */
export function cleanupSettings(cfg: Pick<Config, 'ledger'>): CleanupSettings {
  const c = cfg.ledger?.cleanup ?? {};
  const hours = Number(c.everyHours);
  return {
    enabled: c.enabled !== false,
    everyHours: Number.isFinite(hours) && hours >= 1 ? Math.min(168, hours) : 4,
    ...(Array.isArray(c.repos) ? { repos: c.repos.filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r)) } : {}),
  };
}

/** Quiet this long, with no running worker, before a request counts as stalled (Lothsahn, w306: 24 hours). */
export const STALL_AFTER_MS = 24 * 3_600_000;
/** A worker's last report is left alone this long before a request is closed on it: the person may still be talking to it. */
export const REPORT_QUIET_MS = 60 * 60_000;

/** A pull request as the sweep sees it, from gh. */
export interface PrRecord {
  repo: string;
  number: number;
  url: string;
  title: string;
  body: string;
  head: string;
  base: string;
  state: 'open' | 'merged' | 'closed';
  createdAt: string;
  mergedAt?: string;
  closedAt?: string;
  sha?: string;
}

const idsOn = (text: string, re: RegExp) => [...new Set([...text.matchAll(re)].map((m) => m[1].toLowerCase()))];

/** The `Request: w293` and `Part of: w293` lines of a PR description: the ledger requests it says it is for. */
export function requestIdsIn(text: string): string[] {
  return idsOn(text, /^\s*(?:Request|Part of):\s*(w\d+)\b/gim);
}

/**
 * The requests a PR says it is one step of, with a `Part of: w424` line (w424): linked like a `Request:` line, but its
 * merge leaves them open for what follows (another PR, a deploy, a check), until a `Request:` PR of theirs merges or
 * their worker reports `DONE: <id>`. A `Request:` line for the same request wins.
 */
export function partOfIdsIn(text: string): string[] {
  const full = new Set(idsOn(text, /^\s*Request:\s*(w\d+)\b/gim));
  return idsOn(text, /^\s*Part of:\s*(w\d+)\b/gim).filter((id) => !full.has(id));
}

/**
 * The requests a PR's title names as its own (w631): a leading "w165: …", "w604/w556: …" or "w605 (1): …", or a title
 * that ends in its ids alone, "… (w184)", "… (w197/w214)". 407 of the 606 PRs of both repos name a request in their
 * title, and the PRs from before the `Request:` line (w293) only there: Ben's w150–w214 sat stalled for days with every
 * PR merged. A request named inside other words ("(w170 diagnostics)", "since w170", "w292 index-shift regression") is
 * not one. `part`: the title says it is a step, not the whole (a numbered part, a plan, docs only, diagnostics, a
 * follow-up, a draft), so its merge leaves the request open like `Part of:`.
 */
export function titleIdsIn(title: string): { ids: string[]; part: boolean } {
  const ids = new Set<string>();
  const list = (s: string) => s.split(/\s*[/,&+]\s*/).map((x) => x.trim().toLowerCase());
  const lead = /^\s*((?:w\d+\s*[/,&+]\s*)*w\d+)\s*(\(\s*\d+\s*\))?\s*:/i.exec(title);
  if (lead) for (const id of list(lead[1])) ids.add(id);
  const tail = /\(\s*((?:w\d+\s*[/,&+]\s*)*w\d+)\s*\)\s*$/i.exec(title);
  if (tail) for (const id of list(tail[1])) ids.add(id);
  const part = !!lead?.[2] || /\b(plan|docs only|design|investigation|diagnostics|follow-?up|draft|part \d|step \d|phase \d|do not merge)\b/i.test(title);
  return { ids: [...ids], part };
}

/** Why a request stays open after a merge because its last merged PR said `Part of: <id>`, or undefined. */
export function partOfReason(id: string, prs: readonly WorkPr[]): string | undefined {
  const last = prs.filter((p) => p.state === 'merged').sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')).at(-1);
  return last?.partOf ? `PR #${last.number} is one step of it (${last.via === 'title' ? 'its title marks it a step' : `its description says Part of: ${id}`}); more follows` : undefined;
}

/** `https://github.com/<owner>/<name>/pull/<n>` links in text a worker wrote. */
export function prUrlsIn(text: string): { repo: string; number: number }[] {
  return [...text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g)].map((m) => ({ repo: m[1], number: Number(m[2]) }));
}

const SHARED_BRANCH = /^(develop|master|main|release\/.*)$/;

/** A PR a worker opened itself: its `gh pr create` printed the URL, at this time. */
export interface OpenedPr {
  repo: string;
  number: number;
  at: string;
}

export type LinkedPr = PrRecord & { via: NonNullable<WorkPr['via']>; partOf: boolean };

/**
 * Which of several requests a worker's work at time `at` belongs to: the latest one filed by then. A worker that does
 * requests one after another (w314, then w324) opens each one's PRs for the request it was on, never the earlier one's.
 */
export function ownerAt<T extends Pick<WorkItem, 'id' | 'createdAt'>>(requests: readonly T[], at: string): T | undefined {
  return requests.filter((r) => r.createdAt <= at).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id, 'en', { numeric: true }))[0];
}

/**
 * The pull requests that belong to a request, on strong evidence only (w340): its description has `Request: <id>`; the
 * request's own worker opened it while working on that request (`ctx.opened`, already limited to what this request owns),
 * after the request was filed; or its head branch is the request's own branch (an intake request's `ffbox/...`).
 * Never from related ids, from PR numbers a brief or a report mentions, from a worker or sandbox the request merely shares,
 * or for a PR that merged before the request was filed. A PR that says it is for another request is not this one's.
 */
export function prsOf(w: WorkItem, all: readonly PrRecord[], ctx: { opened: readonly OpenedPr[] }): LinkedPr[] {
  const mine = new Set([w.id, ...(w.mergedInto ? [w.mergedInto] : [])]);
  const branch = w.source?.branch && !SHARED_BRANCH.test(w.source.branch) ? w.source.branch : undefined;
  const out: LinkedPr[] = [];
  for (const p of all) {
    if (p.state === 'merged' && p.mergedAt && p.mergedAt < w.createdAt) continue;
    // w11771: split off its group: the group's pull request is the others', also while its description still names it.
    if (w.groupLeft?.prs.includes(`${p.repo.toLowerCase()}#${p.number}`)) continue;
    // A reopened request (w731): a PR created before the reopen is not the reopened work's, whatever it says or who opened it.
    if (!afterReopen(w, p.createdAt)) continue;
    const says = requestIdsIn(p.body);
    let via: LinkedPr['via'] | undefined;
    if (says.length) via = says.some((id) => mine.has(id)) ? 'line' : undefined;
    else if (ctx.opened.some((o) => o.number === p.number && o.repo.toLowerCase() === p.repo.toLowerCase()) && p.createdAt >= w.createdAt) via = 'worker';
    else if (branch && p.head === branch) via = 'branch';
    // Its title names it (w631): also when its description says it is for another request ("w604/w556: …", Request: w604).
    const titled = via ? undefined : titleIdsIn(p.title);
    if (titled?.ids.some((id) => mine.has(id))) via = 'title';
    if (via) out.push({ ...p, via, partOf: via === 'title' ? titled!.part : via === 'line' && partOfIdsIn(p.body).some((id) => mine.has(id)) });
  }
  return out;
}

/** Merge a request's stored PRs with what gh says now (gh wins on state; a stored PR gh no longer lists keeps its last state). */
export function mergePrs(stored: readonly WorkPr[], found: readonly (PrRecord & { via?: WorkPr['via']; partOf?: boolean })[]): WorkPr[] {
  const out = new Map<string, WorkPr>();
  // A link made before w340 carries no `via`: it only stays when the strict rules find it again.
  for (const p of stored.filter((x) => x.via)) out.set(`${p.repo.toLowerCase()}#${p.number}`, p);
  for (const f of found) {
    const key = `${f.repo.toLowerCase()}#${f.number}`;
    const was = out.get(key);
    // A PR read by number with no description keeps the threads its link read.
    const threads = f.body ? [...new Set(discordThreadsIn(f.body))].slice(0, 20) : was?.threads;
    out.set(key, {
      repo: f.repo,
      number: f.number,
      url: f.url,
      title: f.title.slice(0, 200),
      head: f.head,
      state: f.state,
      ...(f.via ? { via: f.via } : was?.via ? { via: was.via } : {}),
      // A link found now says whether it is `Part of:`; a PR only looked up by number keeps what its link said.
      ...((f.via ? f.partOf : was?.partOf) ? { partOf: true } : {}),
      ...(threads?.length ? { threads } : {}),
      ...(f.state === 'merged' ? { at: f.mergedAt, ...(f.sha ? { sha: f.sha } : {}) } : f.state === 'closed' ? { at: f.closedAt } : {}),
      ...(was?.noted && was.state === f.state ? { noted: was.noted } : {}),
    });
  }
  return [...out.values()].sort((a, b) => a.number - b.number);
}

// ---------------------------------------------------------------- what is left after a merge

/**
 * A release request's title (w515): it cuts, ships or tags a release, names the build it releases ("Release 0.50.0.74",
 * "Release Build 79", "Hotfix release 0.50.0.55"), or posts its notes. A title that merely says "release" ("the release
 * pipeline", "Release-readiness check", "until the new release is verified") is not one, nor is a cut by a count ("Net row
 * cut 11 px", w4565): a build cut or shipped by number is a version ("cut 0.50.0.75") or says "build"/"v".
 */
const RELEASE_TITLE = /\bci-release\b|\bbundleVersion\b|^\W*((hotfix|develop|master|beta) )?release (\(?\d|build \d|v\d)|\b(cut|ship|tag)\b[^.;:\n]{0,24}\brelease\b(?!-)|\b(cut|ship|tag) (build \d+|v\d+(\.\d+)*|\d+(\.\d+)+)\b|\b(post|publish|write)\b[^;:\n]{0,30}\b(patch|release) notes\b/i;
/** A release request's brief: it runs ci-release, or asks for the patch notes to be posted. "Add a patch notes line" is not one (w487). */
const RELEASE_BRIEF = /\/ff-agents:ci-release\b|\b(post|publish)\b[^.\n]{0,30}\bpatch notes\b|\bpatch notes (are |get )?(posted|published)\b/i;
/**
 * A step the brief puts after the merge (w515): only where it says so ("post-merge", "after the merge, verify", "run a
 * 2-peer check after the merge", "audit it when it lands", "once merged, deploy", "merge, then deploy"). A 2-peer check or a paired audit in a
 * "Done when" list that ends "merge once green and verified" comes before the merge (w408, w411, w449, w454, w484, w489).
 */
const PEER_CHECK = /\bpost-merge\b|\bafter (it|the pr|the merge|merging)\b[^.\n]{0,40}\b(merges?|merged|lands?|landed|check|verify|test|run|watch|audit)\b|\bonce (it'?s |the pr is )?merged\b|\b(check|verify|test|run|watch|audit|confirm)\b[^.\n]{0,60}\b(after (the merge|merging|it merges|it'?s merged|it lands)|(when|once) (it|the pr) (lands|merges|is merged|has merged))\b|\b(then|and) deploy(ed)?\b/i;
const PLAN = /\bPR ?([1-9])\b[^]*\bPR ?([2-9])\b|\b(phase|part|step|stage) ?\d+ (of|\/) ?\d+\b|\bstacked (prs?|pull requests)\b|\bin (two|three|four|2|3|4) (prs?|pull requests|steps|phases)\b/i;
const MORE_COMING = /\b(more (is |are )?coming|second pr|next pr|follow-?up pr|follow-?ups?|remaining (steps?|work|items?)|still (needs?|to do|have to|open)|next steps?|will (then )?(open|file|do|follow|post|send)|not yet|todo|to do next|left to do|waiting (for|on)|blocked)\b/i;

/** Whether the request is a release (its work ends when the build is live and the patch notes are posted). */
export const isRelease = (w: Pick<WorkItem, 'title' | 'brief'> & Partial<Pick<WorkItem, 'prs'>>) =>
  releaseRun(w) || ((RELEASE_TITLE.test(w.title) || RELEASE_BRIEF.test(w.brief)) && !harnessOnly(w));

/** The repos of FF Factory and the agents' harness: a request whose every PR is in one changes tooling, not a build (w2446). */
const HARNESS_REPOS = new Set(['final-factory/ff-factory', 'final-factory/final-factory-agents', 'final-factory/finalfactory-agent-kit']);
/**
 * What the request did, over the words of its title (w2446; lothsahn, 2026-10-28: "Release detection should come from what
 * the request does (a release run), not from "release" or "patch notes" in its title"): a version bump PR of it (head
 * release/<n> or urgent/<v>, trigger-ci-release.sh) is a release run; PRs only in the harness repos are not (w2444, "Release
 * harness: post patch notes once live on development", ff-factory #740, was held for notes it never had to post).
 */
const releaseRun = (w: Partial<Pick<WorkItem, 'prs'>>) => (w.prs ?? []).some((p) => /^(urgent\/|release\/\d)/.test(p.head ?? ''));
const harnessOnly = (w: Partial<Pick<WorkItem, 'prs'>>) => !!w.prs?.length && w.prs.every((p) => HARNESS_REPOS.has(p.repo.toLowerCase()));

/**
 * What is still left after a PR of this request merged, in words, or undefined when nothing is: a release is done when
 * its build is live and its notes are posted; a request that asks for a check after the merge (a 2-peer run) or plans
 * several PRs is not done by one; nor is one whose worker's last report says more is coming or waits on someone.
 */
export function afterMergeReason(w: Pick<WorkItem, 'title' | 'brief' | 'constraints' | 'question' | 'flag' | 'legs'> & Partial<Pick<WorkItem, 'id' | 'prs'>>, reports: readonly string[]): string | undefined {
  if (w.question) return 'it waits on a question';
  // w1863: w1789 merged two PRs while its m5 timing leg waited; the leg is work left, not a report's words.
  if (w.legs?.length) return `its leg${w.legs.length > 1 ? 's' : ''} for ${w.legs.map((l) => l.needs.join(' or ')).join(' and ')} ${w.legs.length > 1 ? 'are' : 'is'} queued and not started`;
  if (w.flag) return w.flag.kind === 'error' ? 'it waits on an escalated error' : 'it waits on a design question';
  const brief = `${w.title}\n${w.brief}\n${w.constraints ?? ''}`;
  if (isRelease(w)) return 'a release ends when the build is live and the patch notes are posted';
  if (PEER_CHECK.test(brief)) return 'its brief asks for a step after the merge (a check, an audit, a verification)';
  if (PLAN.test(brief)) return 'its brief plans more than one PR';
  // w10222: a report that explicitly says DONE for this request (in either order, without a still-open line for it)
  // is not saying "more is coming" even when its body mentions a follow-up or remaining items elsewhere.
  const wid = w.id?.toLowerCase();
  const last = reports
    .filter((r) => {
      const dones = doneIdsIn(r);
      const open = stillOpenIn(r);
      if (wid) return !(dones.includes(wid) && !open.has(wid));
      return !(dones.length > 0 && open.size === 0);
    })
    .map((r) => r.slice(-700))
    .find((r) => MORE_COMING.test(r));
  if (last) return `its worker's last report says more is coming: "${last.trim().slice(-160).replace(/\s+/g, ' ')}"`;
  return undefined;
}

// ---------------------------------------------------------------- a deploy after the merge (w631)

/** A sentence about deploying this app after the merge: the portal (fffctl update, ops_worker deploy) or the machines' daemons. */
const DEPLOY_SENTENCE = /\b(re)?deploy(s|ed|ing|ment)?\b|\bfffctl update\b|\b(worker|machine|daemon)s?'? (update|install|reinstall)s?\b|\bupdate (the |each |every |all )?(worker |enrolled )?(machines?|workers?|daemons?)\b|\b(re)?install(ed|s)? on (the |each |every |all )?(machines?|workers?)\b/i;
/** Steps that are not a deploy even when the same sentence names one: a sentence with these is never set aside. */
const OTHER_STEP = /\b(audit(ed|s)?|2-peer|two-peer|paired|nightly|soak|release notes|patch notes|ci-release)\b/i;
/** The deploy step names the worker machines (their daemons must run the merge too). */
const MACHINE_STEP = /\b(worker|machine|daemon)s?'? (update|install|reinstall)s?\b|\bupdate (the |each |every |all )?(worker |enrolled )?(machines?|workers?|daemons?)\b|\b(re)?install(ed|s)? on (the |each |every |all )?(machines?|workers?)\b|--update\b|-Update\b/i;
/** The deploy step names the portal itself. */
const PORTAL_STEP = /\bportal\b|\bfffctl update\b|\bops_worker deploy\b|\bthe app\b/i;

const sentences = (t: string) => t.split(/(?<=[.!?;])\s+|\n+/).filter((s) => s.trim());

/**
 * What deploys a request still waits on when a deploy is the only step left after its merge (w631: w605, w513, w537 and
 * w600 stayed open after their PRs merged, the brief or the last report naming a portal deploy or machine updates, which
 * then happened through the ops worker or by hand while nothing told the ledger), or undefined: nothing is left, or
 * something besides a deploy is (afterMergeReason still finds a reason once the sentences about deploying are set aside).
 * `portal`: this app's portal must run the merge; `machines`: every connected worker machine's daemon too.
 */
export function deployStep(w: Pick<WorkItem, 'title' | 'brief' | 'constraints' | 'question' | 'flag' | 'legs'> & Partial<Pick<WorkItem, 'prs'>>, reports: readonly string[]): { portal: boolean; machines: boolean } | undefined {
  if (w.question || w.flag || w.legs?.length || isRelease(w)) return undefined;
  if (!afterMergeReason(w, reports)) return undefined;
  const aside: string[] = [];
  const strip = (t: string) =>
    sentences(t)
      .filter((s) => {
        if (!DEPLOY_SENTENCE.test(s) || OTHER_STEP.test(s)) return true;
        aside.push(s);
        return false;
      })
      .join(' ');
  const rest = { title: strip(w.title), brief: strip(w.brief), constraints: strip(w.constraints ?? '') };
  // Each report as afterMergeReason reads it: its last 700 characters.
  const tails = reports.map((r) => strip(r.slice(-700)));
  if (!aside.length || afterMergeReason(rest, tails)) return undefined;
  const text = aside.join(' ');
  const machines = MACHINE_STEP.test(text);
  return { portal: PORTAL_STEP.test(text) || !machines, machines };
}

/** A check, after "then" or "after the deploy", that the worker says it does itself once the deploy has happened. */
const THEN_CHECK = /\bthen\b[^.;\n]{0,40}?\b(verify|verifies|check|checks|confirm|confirms|test|tests|watch|read|reads|show|shows|look|try|smoke)\b[^.\n]{0,140}/i;
const AFTER_DEPLOY_CHECK = /\b(?:after|once|when)\b[^.;\n]{0,40}\b(?:deploy\w*|goes live|is live|lands)\b[^.;\n]{0,30}?[,:]?\s*(?:I|it|the worker|we)?\s*(?:will |'ll )?(?:verify|check|confirm|test|watch|read|show|look|try|smoke)\b[^.\n]{0,140}/i;

/**
 * The step a worker's report puts after a deploy that the worker does itself ("waiting for the go-ahead for the portal
 * deploy ...; then I verify a live PR read and the health check", w889), or undefined. Only text after a mention of
 * deploying counts. Such a request is not finished when the deploy lands: its worker is resumed to do it (w890), and the
 * cleanup does not close the request on the deploy alone.
 */
export function postDeployStep(reports: readonly string[]): string | undefined {
  for (const r of reports) {
    const tail = r.slice(-700);
    const at = tail.search(DEPLOY_SENTENCE);
    if (at < 0) continue;
    const m = THEN_CHECK.exec(tail.slice(at)) ?? AFTER_DEPLOY_CHECK.exec(tail);
    if (m) return m[0].replace(/\s+/g, ' ').trim();
  }
  return undefined;
}

/** "merged as #9 (abc123def456) on 2026-10-03", from the PR that merged last. */
export function prMergedText(p: WorkPr): string {
  return mergedText({ number: p.number, sha: p.sha, at: p.at });
}

// ---------------------------------------------------------------- a worker's final report

const DONE_STATEMENT = /(^|\n)\s*[*_#>\s-]*(done|delivered|complete[d]?|finished|all done)\b|\b(is|are|was|were|now|has been|have been) (done|complete[d]?|delivered|finished|merged|live|posted|published|sent|fixed)\b|\bnothing (more|else|left) to do\b|\bno further (work|steps?|action)\b|\b(fully |already )?merged (in)?to (develop|main|master)\b|\bso I'?m idle\b|\bnothing (is |was )?(still )?(open|pending)( or (open|pending))?\b/i;
/** Phrases that say nothing is left, which NOT_DONE's words (open, pending) would otherwise read as work left (w363). */
const NOTHING_LEFT = /\bnothing (is |was )?(still )?(open|pending|left)( or (open|pending))?\b|\bno (open|pending) (PRs?|work|questions?|steps?)\b/gi;
const NOT_DONE = /\b(blocked|waiting (for|on)|needs? (your|a|an|the) (decision|input|approval|answer|confirmation)|could(n'?t| not)|cannot|can'?t|unable|failed|errors?|still (needs?|to|have|open)|remaining|next steps?|follow-?ups?|todo|not yet|pending|question|please (decide|confirm|tell|let)|let me know)\b/i;
const NOTES_POSTED = /discord\.com\/channels\/\d+\/\d+\/\d+/;

/**
 * What a worker's final report says about its request: `delivered` when it states plainly that the work is done, with
 * nothing left, waiting or asked; `more` when it says something is left or waits; otherwise `unsure`. Only `delivered`
 * closes a request. A release's report must also link the posted patch notes.
 */
export function reportVerdict(report: string | undefined, release = false): 'delivered' | 'more' | 'unsure' {
  const text = (report ?? '').trim();
  if (!text) return 'unsure';
  const tail = text.slice(-700);
  if (NOT_DONE.test(tail.replace(NOTHING_LEFT, '')) || /\?\s*$/.test(tail)) return 'more';
  if (!DONE_STATEMENT.test(tail)) return 'unsure';
  if (release && !(NOTES_POSTED.test(tail) && /\b(live|landed)\b/i.test(tail))) return 'unsure';
  return 'delivered';
}

// ---------------------------------------------------------------- how a worker was cut off

const LIMIT = /(usage|session|weekly|rate|plan)[ -]limit|hit your limit|limit (reached|resets?)|resets? (at|in|on) \d|too many requests|overloaded|429/i;
const REFUSED = /permission (was )?denied|was denied|denied by|refused|not allowed|blocked by (the )?(guard|hook|rule)|guard:/i;

export type CutOff = { kind: 'limit' | 'restart' | 'refused'; reason: string };

/** A turn whose whole result is Claude's limit line ("You've hit your session limit · resets 7pm"). */
export const LIMIT_END = /^\W*(you'?ve (hit|reached) your (\w+[ -])?limit|(claude )?(usage|session|weekly) limit (reached|hit))/i;

/**
 * w8924: a turn whose whole result is Claude refusing the credential itself (an auth or entitlement refusal), not a limit:
 * "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your
 * admin to enable access" (vault token ben-pw, 2026-12-09 20:10Z, worker 0ced0cfc on w8923), "Invalid API key · Please run
 * /login", "OAuth token has been revoked", an account or organization disabled, a subscription revoked or ended, or the
 * API's own 401 authentication_error / 403 permission_error. Such a token fails every turn until a person acts, so it is
 * marked unusable (UsageTracker.markRefused), never a rate or usage limit (LIMIT_END, a 429): that case resets by itself.
 * Anchored at the start and short, so a report that quotes the line is not one. Claude Code may put "Failed to authenticate."
 * before the API's line (w10805). w11685: an ended or unpaid plan reads "Claude Code can't use your Claude subscription,
 * usually because your plan has ended or a payment is past due", and the API's own code for it is oauth_org_not_allowed. Cloudflare's 403 page behind the same words (w4058) names no refusal and is not one.
 */
const AUTH_REFUSED_RE = new RegExp(
  '^\\W*(?:failed to authenticate[.:]\\s*)?(api error: 40[13]\\b.*(authentication_error|permission_error|oauth|revoked|disabled|invalid bearer token|invalid authentication credentials)|api error: 400\\b.*oauth_org_not_allowed|' +
    'your organization has disabled claude|(your |this )?organization (has been|is) (disabled|suspended)|' +
    '(your |this )?account (has been|is) (disabled|suspended|banned|deactivated)|' +
    'claude code can[\'’]t use your claude subscription|oauth_org_not_allowed\\b|' +
    'invalid api key|oauth token (revoked|has been revoked|has expired|is invalid|was revoked)|' +
    '(your )?(claude )?(subscription|plan) (access )?(has been |was |is )?(revoked|disabled|cancell?ed|ended|expired|inactive)|' +
    'claude (code|subscription) access (has been |is )?(disabled|revoked))',
  'i',
);
export function authRefused(text: string | undefined): boolean {
  const t = (text ?? '').trim();
  if (!t || t.length > 400 || LIMIT_END.test(t) || /\b(rate|usage|session|weekly)[ -]limit|\b429\b|too many requests/i.test(t)) return false;
  return AUTH_REFUSED_RE.test(t);
}

/**
 * Whether a worker that is not running stopped for a reason a resume could fix: a usage or rate limit, an app restart
 * (its turn was still open when its process ended), or a refused tool (which would refuse again). `evidence` is its
 * status detail and the text of its last few events.
 */
export function cutOffOf(s: Pick<SessionInfo, 'status' | 'statusDetail' | 'turnOpenSince'> & { lastResult?: string }, evidence: readonly string[]): CutOff | undefined {
  // A usage limit ends the turn normally (idle) with only Claude's limit line as its result (w363: w17, w34, w36, w83, w93
  // said "You've hit your session/weekly limit" and nothing resumed or stalled them).
  const limitEnd = s.status === 'idle' && LIMIT_END.test((s.lastResult ?? '').trim());
  if (s.status !== 'stopped' && s.status !== 'error' && !limitEnd) return undefined;
  if (limitEnd) return { kind: 'limit', reason: `stopped on a usage or rate limit: ${(s.lastResult ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)}` };
  const text = [s.statusDetail ?? '', ...evidence].join('\n');
  const clip = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 160);
  if (LIMIT.test(text)) return { kind: 'limit', reason: `stopped on a usage or rate limit: ${clip(text.split('\n').find((l) => LIMIT.test(l)) ?? text)}` };
  if (REFUSED.test(text)) return { kind: 'refused', reason: `stopped on a refused tool: ${clip(text.split('\n').find((l) => REFUSED.test(l)) ?? text)}` };
  if (/restart/i.test(s.statusDetail ?? '') || (s.turnOpenSince && s.status === 'stopped')) return { kind: 'restart', reason: 'its turn was cut off by an app restart' };
  return undefined;
}

// ---------------------------------------------------------------- a last turn that ended in an error (w1870)

/** A turn the CLI ended with an error subtype instead of a report: its result reads "stopped: error_during_execution". */
const STOPPED_RESULT = /^stopped: (error_[a-z_]+)/;
/**
 * A turn the API ended: its whole result is Claude Code's error line (w1733: "API Error: Can't reach the API server …"),
 * or that line behind "Failed to authenticate." (w4058: "Failed to authenticate. API Error: 403 Attention Required! |
 * Cloudflare", Cloudflare's challenge page for the machine's address, which Claude Code does not retry for an OAuth token).
 * Read as a report it resumed nothing; as an errored turn the cleanup resumes it after ERROR_SETTLE_MS. A refused
 * credential (401 authentication_error) still escalates through NEEDS_PERSON.
 */
const API_ERROR_RESULT = /^(?:Failed to authenticate\.\s*)?API Error\b/i;
/**
 * A tool the harness or a person refused, in the words Claude Code and the hooks use. Narrower than REFUSED: a failed
 * tool's own output ("connection refused") is no refusal, and a refusal is escalated at once (it would be refused again).
 */
const REFUSED_TOOL = /\bpermission (to use \S+ )?(was |has been )?denied\b|\bwas denied\b|\bdenied by\b|\bblocked by (the )?(guard|hook|rule)\b|\bguard:|\bhook error\b|\btool use was rejected\b/i;
/** The system line an interrupt leaves in a host session's transcript (AgentSession.interrupt). */
const INTERRUPTED = /^interrupted\.?$/i;
/** Errors only a person can clear, and what each needs (w1870, lothsahn: "escalated to an operator if the error can't be fixed"). */
const NEEDS_PERSON: readonly [RegExp, string][] = [
  [/\bnot logged in\b|\bplease run \/login\b|\binvalid api key\b|\bauthentication_error\b|\b(oauth|login) token (has )?expired\b|\bgh auth login\b/i, 'a login'],
  [/\bresource not accessible by (personal access|integration) token\b|\bwithout `?workflows?`? permission\b|\bpermission to \S+ denied to\b|\bmust have admin rights\b/i, 'a permission'],
  [/\b(machine|computer|daemon|agent host) (\S+ )?(is )?(offline|unreachable|not connected)\b|\bno agent host\b|\bdisk (is )?full\b|\bno space left on device\b/i, 'a machine'],
];

/**
 * How a worker's last turn ended, when not with a report (w1870): `interrupt`, stopped mid-turn on purpose by the
 * dispatcher or a person (interrupt_agent, stop_agent, the UI: SessionInfo.stoppedOnPurpose), which is no error; or
 * `error`: its turn ended in an error result (error_during_execution and the like), a usage or rate limit, an app restart,
 * a refused tool (cutOffOf), or the session itself failed. `needs` names what only a person can give (a login, a
 * permission, a machine), read in its failed tools' output (`tools`, toolErrors) too. `turnAt` tells one errored turn from
 * the next. Undefined for a turn that ended with a report.
 */
export type TurnTrouble =
  | { kind: 'interrupt'; reason: string; turnAt: string }
  | { kind: 'error'; cause: 'error' | 'limit' | 'restart' | 'refused' | 'crash'; reason: string; turnAt: string; needs?: string; /** agySilentEnd's (w11728). */ silent?: true };

export function turnTroubleOf(
  s: Pick<SessionInfo, 'status' | 'statusDetail' | 'turnOpenSince' | 'stoppedOnPurpose' | 'lastActivityAt' | 'lastResultAt'> & { lastResult?: string },
  evidence: readonly string[],
  tools: readonly string[] = [],
): TurnTrouble | undefined {
  const result = (s.lastResult ?? '').trim();
  const stopped = STOPPED_RESULT.exec(result)?.[1] ?? (API_ERROR_RESULT.test(result) ? 'an API error' : undefined);
  const turnAt = s.lastResultAt ?? s.lastActivityAt;
  // A turn that ended with a report, and no turn open since, is no trouble whatever its words say: the report's own
  // "refused" or "limit" is not a refused tool or a cut-off (w1867's "`ff-pr merge` reported #562 as refused"). Only a
  // failed session is.
  const reported = !!result && !stopped && !LIMIT_END.test(result) && !s.turnOpenSince;
  if (reported && s.status !== 'error') return undefined;
  const text = [s.statusDetail ?? '', ...tools, ...evidence, result].join('\n');
  const needs = NEEDS_PERSON.find(([re]) => re.test(text))?.[1];
  // w11728: an interrupted agy turn leaves no result, so the silent end of an earlier turn stays the last one: only an
  // "Interrupted." after it is this turn's.
  const from = agySilentEnd(result) ? evidence.findLastIndex((e) => agySilentEnd(e)) + 1 : 0;
  const onPurpose = !!s.stoppedOnPurpose || evidence.slice(from).some((e) => INTERRUPTED.test(e.trim()));
  if (stopped && onPurpose) return { kind: 'interrupt', reason: `its turn was interrupted on purpose (${stopped})`, turnAt };
  const silent = s.turnOpenSince || s.status === 'error' ? undefined : agySilentEnd(result);
  if (silent) return { kind: 'error', cause: 'error', reason: `its last turn ended in ${stopped}: ${silent.replace(/\s+/g, ' ').slice(0, 400)}`, turnAt, silent: true };
  const cut = reported ? undefined : cutOffOf(s, evidence);
  if (cut) return { kind: 'error', cause: cut.kind, reason: cut.reason, turnAt, ...(needs ? { needs } : {}) };
  if (stopped) {
    const cause = LIMIT.test(text) ? 'limit' : REFUSED_TOOL.test(text) ? 'refused' : 'error';
    // The newest such line: the last few events can reach back into an earlier turn.
    const line = text.split('\n').findLast((l) => (cause === 'limit' ? LIMIT : cause === 'refused' ? REFUSED_TOOL : /\S/).test(l) && !STOPPED_RESULT.test(l.trim()));
    return { kind: 'error', cause, reason: `its last turn ended in ${stopped}${line ? `: ${line.replace(/\s+/g, ' ').trim().slice(0, 160)}` : ''}`, turnAt, ...(needs ? { needs } : {}) };
  }
  if (s.status === 'error') return { kind: 'error', cause: 'crash', reason: `its session failed${s.statusDetail ? `: ${s.statusDetail.replace(/\s+/g, ' ').trim().slice(0, 160)}` : ''}`, turnAt, ...(needs ? { needs } : {}) };
  return undefined;
}

/**
 * w11668: the send queue's own line that a computer did not take a start yet (SessionManager.requeueRefused). The message is
 * kept and sent again, so it is no refused tool: read as one, four requests waiting for a bench ticket became question cards.
 */
const startRefused = (e: TranscriptEvent) => e.kind === 'system' && /^Its machine refused to start it (at an agent cap|for now) \(/.test(e.text);

/** The text of a worker's last few transcript events that can say how its turn ended (its errors, system lines, results, words). */
export const turnEvidence = (events: readonly TranscriptEvent[]) => events.filter((e) => !startRefused(e)).flatMap((e) => (e.kind === 'error' || e.kind === 'system' || e.kind === 'result' || e.kind === 'assistant' ? [e.text] : []));
/** Its failed tools' output: what a person may have to give (a login, a permission), never a cut-off by itself. */
export const toolErrors = (events: readonly TranscriptEvent[]) => events.flatMap((e) => (e.kind === 'tool_result' && e.isError ? [e.text] : []));

/** The last error lines of a worker's transcript, for an escalation (w1870): its errors, system lines, failed tools and results. */
export const errorLinesOf = (events: readonly TranscriptEvent[], n = 3) =>
  events
    .filter((e) => e.kind === 'error' || (e.kind === 'system' && !startRefused(e)) || (e.kind === 'result' && !e.ok && !STOPPED_RESULT.test(e.text.trim())) || (e.kind === 'tool_result' && e.isError))
    .slice(-n)
    .map((e) => (e as { text: string }).text.replace(/\s+/g, ' ').trim().slice(0, 240))
    .filter(Boolean);

/** Resumes for errors one worker gets on one request before the cleanup escalates instead (a different error each time). */
export const ERROR_RESUMES = 2;
/** An errored turn this fresh is left alone for now: the dispatcher or the worker's own check-in may be on it already. */
export const ERROR_SETTLE_MS = 10 * 60_000;

/** An error in a few words, to tell the same error again from a new one: no numbers, ids or times. */
export const errorKey = (reason: string) => {
  const [head, ...rest] = reason.toLowerCase().split(':');
  const words = rest.join(':').replace(/\b[0-9a-f]{7,}\b|\d+/g, '#').match(/[a-z_#]+/g) ?? [];
  return `${head.trim()}: ${words.slice(0, 3).join(' ')}`;
};

export type TroubleDecision =
  | { do: 'none' }
  | { do: 'wait'; why: string }
  | { do: 'leave'; why: string }
  | { do: 'replace' }
  | { do: 'resume' }
  | { do: 'escalate'; why: string; step: string };

/**
 * What the cleanup does about a request whose latest worker's turn ended in trouble instead of a report (w1870), given
 * what it did before for that worker (`prev`, WorkItem.errorHandled): nothing for a turn it already handled; an interrupt
 * is re-placed (left to the dispatcher when it queued or blocked the request itself); an error is resumed, at most
 * ERROR_RESUMES times, and escalated to a person when that cannot fix it: the same error after a resume, a refused tool
 * (it would be refused again), or what only a person can give. A usage limit is not decided here (cutOffStep's wait).
 */
export function troubleDecision(w: Pick<WorkItem, 'status'>, t: TurnTrouble, prev: WorkErrorHandled | undefined, now: number): TroubleDecision {
  if (prev && prev.turnAt === t.turnAt) return { do: 'none' };
  const fresh = now - (Date.parse(t.turnAt) || 0) < ERROR_SETTLE_MS;
  if (t.kind === 'interrupt') {
    if (w.status === 'queued' || w.status === 'blocked') return { do: 'leave', why: `the request is ${w.status}: the dispatcher places it again` };
    return fresh ? { do: 'wait', why: 'it was interrupted minutes ago: the dispatcher may be placing it now' } : { do: 'replace' };
  }
  if (t.needs) return { do: 'escalate', why: `it needs ${t.needs}, which only a person can give`, step: `give the worker ${t.needs} (${t.reason.slice(0, 120)}), then add a note to the request: the worker resumes with it` };
  if (t.cause === 'refused') return { do: 'escalate', why: 'a refused tool would be refused again on a resume', step: 'allow what was refused, or say in a note how the worker should do it instead: it resumes with your note' };
  const again = prev && prev.how === 'resumed' && errorKey(prev.error) === errorKey(t.reason);
  if (again) return { do: 'escalate', why: `the same error came back after the cleanup resumed it (${prev.at.slice(0, 16).replace('T', ' ')} UTC)`, step: 'read the error lines and say in a note what the worker should do differently, or fix what fails (a tool, a machine, a setting): it resumes with your note' };
  if (prev && prev.resumes >= ERROR_RESUMES) return { do: 'escalate', why: `it ended in an error again after ${prev.resumes} resumes by the cleanup`, step: 'read the error lines and say in a note what the worker should do differently: it resumes with your note' };
  if (fresh) return { do: 'wait', why: 'its errored turn ended minutes ago' };
  if (w.status === 'queued') return { do: 'leave', why: 'the request is queued: its next worker gets the error with the request' };
  return { do: 'resume' };
}

/** The "Done when" part of a request's brief (the request's done criteria), clipped; undefined when the brief has none. */
export function doneCriteriaOf(brief: string): string | undefined {
  const m = /(?:^|\n)[\s*_#>-]*done when[*_]*:?[*_]*[ \t]*\n?([^]*?)(?=\n\s*\n\s*(?:\*\*|#|---|[A-Z][\w ]{2,40}:)|$)/i.exec(brief ?? '');
  const text = m?.[1]?.trim();
  return text ? (text.length > 900 ? `${text.slice(0, 899).trimEnd()}…` : text) : undefined;
}

/**
 * Why a request whose PRs merged must not close yet on its worker's word (w1870, lothsahn: "Merged PRs are not enough on
 * their own"): its latest worker's last report is not a DONE for it (a `DONE: wNNN` line, or the DONE the ledger
 * recorded from that report). Undefined when it is, or when no worker ever worked on it (a person's own PR).
 */
export function notDoneReason(w: Pick<WorkItem, 'id' | 'done' | 'reopenedAt'> & Partial<Pick<WorkItem, 'group' | 'groupLeft'>>, workers: readonly SessionInfo[]): string | undefined {
  const last = [...workers].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];
  // w11771: a group's pull request may name one that no worker did: not started with the others, or split off them.
  if (!last) return w.group || w.groupLeft ? `no worker reported ${w.id} done: ${w.groupLeft ? 'it was split off its group' : 'its group has not started it'}` : undefined;
  const report = last.lastResult ?? '';
  // A DONE from before a reopen says nothing about the reopened work (w731).
  if (doneIdsIn(report).includes(w.id.toLowerCase()) && afterReopen(w, last.lastResultAt ?? last.lastActivityAt)) return undefined;
  const said = requestDonesOf(w)[last.id];
  const reportAt = Date.parse(last.lastResultAt ?? '') || 0;
  if (said && (Date.parse(said.at) || 0) >= reportAt - 60_000) return undefined;
  const line = report.replace(/\s+/g, ' ').trim();
  return `its latest worker ${last.id}'s last report is not a DONE for ${w.id}${line ? ` ("${line.length > 120 ? `${line.slice(0, 119)}…` : line}")` : ''}`;
}

/**
 * Why a merged request must stay open whatever its PRs and reports say (w2493, lothsahn: "the cleanup never closes a request
 * that is blocked (on a time, another request, a machine or a person)"): a question open, a worker waiting on a person for
 * it (waiting_on_person), or a blocker the dispatcher or a worker set (not the cleanup's own deploy block, which the deploy
 * clears) after the last DONE for it. w2443 and w2014 were closed at 00:00Z on 2026-10-29 while the dispatcher had them
 * blocked on w2482 and on 2026-10-31 16:04Z. Undefined when nothing holds it.
 */
export function heldOpenReason(w: Pick<WorkItem, 'id' | 'status' | 'blocked' | 'question' | 'done' | 'reopenedAt'>, workers: readonly SessionInfo[]): string | undefined {
  if (w.question) return 'it waits on a question';
  const id = w.id.toLowerCase();
  const waiting = workers.find((s) => s.waitingOn && (!s.waitingOn.request || s.waitingOn.request.toLowerCase() === id));
  if (waiting?.waitingOn) return `its worker ${waiting.id} waits on ${waiting.waitingOn.who} to ${waiting.waitingOn.what.replace(/\s+/g, ' ').slice(0, 120)}`;
  const b = w.status === 'blocked' ? w.blocked : undefined;
  if (!b || b.by === 'ledger cleanup') return undefined;
  // A DONE for it after the block was set says the block is the last thing left behind it (w643's w650).
  const dones = [
    ...Object.values(requestDonesOf(w)).map((d) => Date.parse(d.at) || 0),
    ...workers.filter((s) => doneIdsIn(s.lastResult ?? '').includes(id) && afterReopen(w, s.lastResultAt ?? s.lastActivityAt)).map((s) => Date.parse(s.lastResultAt ?? s.lastActivityAt) || 0),
  ];
  if (dones.some((t) => t >= (Date.parse(b.at) || 0))) return undefined;
  return `it is blocked on ${b.what.replace(/\s+/g, ' ').slice(0, 120)} (set by ${b.by})`;
}

// ---------------------------------------------------------------- DONE: wNNN (w419)

export function stripCodeFences(text: string): string {
  return (text ?? '').replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[ \t]*$/gm, '');
}

const DONE_NEGATED = /\b(?:not\s+(?:yet\s+)?done|isn'?t\s+done|aren'?t\s+done|wasn'?t\s+done|weren'?t\s+done|not\s+yet\b)/i;

/**
 * The requests a worker's report says are finished: lines that are `DONE: w342` or `w342: DONE` (w10222; markdown around
 * it allowed), one request per line, several lines allowed. The id (or DONE in the reversed order) may be followed by a
 * parenthesised title, a dash or colon, or bold text (w2614: `DONE: w2555 (make it obvious …) **TL;DR:** …` is one), or
 * by a full stop or semicolon and then prose (w4968: cf9dfb2f's `DONE: w4964. ffu PR #924 merged as ad75b93d, …` was read
 * as no DONE at all, and w4964 sat Stalled for 1.5 h). A mention inside a sentence ("reply DONE: w342"), quoted text, a
 * fenced code block, a negated sentence ("not DONE"), or prose straight after ("DONE: w342 and more text") is not one.
 */
export function doneIdsIn(text: string): string[] {
  const clean = stripCodeFences(text);
  const out = new Set<string>();
  for (const m of clean.matchAll(/^[\s*_>`-]*DONE:?[*_`]*\s+[*_`]*(w\d+)(?!\w)(?:[\s.`*_]*$|[`*_]*\s*(?:[(—–:]|-\s|\*\*|__|[.;]\s).*$)/gim)) {
    if (!DONE_NEGATED.test(m[0])) out.add(m[1].toLowerCase());
  }
  for (const m of clean.matchAll(/^[\s*_>`-]*(w\d+)[*_`]*\s*[:—–-]\s*[*_`]*DONE(?!\w)(?:[\s.`*_]*$|[`*_]*\s*(?:[(—–:]|-\s|\*\*|__|[.;]\s).*$)/gim)) {
    if (!DONE_NEGATED.test(m[0])) out.add(m[1].toLowerCase());
  }
  return [...out];
}

const DONE_TRAILER = /^[\s*_>`-]*(?:Learned|Ships in|pre-1\.0|FFU)[*_`]*:/i;

/**
 * w10222: a trailing line that looks like a DONE attempt (`DONE`, `DONE: 10169`, `w10169 DONE`, `DONE: w10169 and w10170`)
 * that `doneIdsIn` could not accept, so `doneMarkers` sends the worker a rejection reason instead of passing in silence.
 * Ignores quoted text, fenced code blocks, negated/questioned lines ("not DONE", "DONE?"), `LEG DONE:`, and normal prose.
 */
export function malformedDoneLine(text: string): string | undefined {
  const lines = stripCodeFences(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  while (lines.length && DONE_TRAILER.test(lines[lines.length - 1])) lines.pop();
  const last = lines.at(-1);
  if (!last) return undefined;
  if (doneIdsIn(last).length || legDoneIdsIn(last).length || stillOpenIn(last).size || pausedIn(last).size) return undefined;
  if (/^[\s*_>`-]*["'“‘]/.test(last)) return undefined;
  if (/\b(?:not|no|never|isn'?t|aren'?t|wasn'?t|weren'?t)\b[^.\n]{0,20}\bdone\b|\bdone\b[^.\n]{0,10}\bnot\b|\bdone\s*\?/i.test(last)) return undefined;
  const looksDone =
    /^[\s*_>`-]*DONE(?:\s*[:—–-]\s*.*|\s+w?\d+.*)?[\s.`*_]*$/.test(last) ||
    /^[\s*_>`-]*w\d+[*_`]*\s*(?:[:—–-]\s*)?[*_`]*done\b/i.test(last) ||
    /^[\s*_>`-]*done:?[*_`]*\s+[*_`]*w\d+\b/i.test(last);
  return looksDone ? last.replace(/^[\s*_>`-]+/, '').trim() : undefined;
}

/**
 * The requests a worker's report says are fully covered by other work (w3248; lothsahn: "Please make sure workers close out
 * work requests if they're fully superseded by another"): lines `SUPERSEDED: w342 by w340` (or `by #3244`, `by PR 3244,
 * merged on master`), markdown around them allowed, one request per line. `by` is what covers it, as written (200 characters
 * at most); the first line for a request wins.
 */
export function supersededIn(text: string): { id: string; by: string }[] {
  const out = new Map<string, string>();
  for (const m of (text ?? '').matchAll(/^[\s*_>`-]*SUPERSEDED:?[*_`]*\s+[*_`]*(w\d+)(?!\w)[*_`]*\s+by\s+(\S.*?)[\s*_`]*$/gim)) {
    const id = m[1].toLowerCase();
    if (!out.has(id)) out.set(id, m[2].trim().slice(0, 200));
  }
  return [...out].map(([id, by]) => ({ id, by }));
}

/**
 * The requests a worker's report says ONE LEG of is finished (w2972): lines that start `LEG DONE: w2895`, any words after the
 * id (`LEG DONE: w2895 row M2.17`). A fan-out's row worker ends with it: its leg is recorded as done and the request stays
 * open for its other legs (Orchestrators.legDoneMarkers); only a `DONE: <id>` closes it. 50e2b52d (w2895 row M2.17) declined
 * the merge-on-green pilot on 2026-11-03 because the pilot took only a DONE line.
 */
export function legDoneIdsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of (text ?? '').matchAll(/^[\s*_>`-]*LEG[ -]DONE:?[*_`]*\s+[*_`]*(w\d+)(?!\w)/gim)) out.add(m[1].toLowerCase());
  return [...out];
}

/**
 * A worker's status lines for requests that are not finished (w631): `w342: still open: the 2-peer check`, also
 * `NOT DONE: w342: …` (markdown around it allowed), by request id, the line as written.
 */
export function stillOpenIn(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of (text ?? '').matchAll(/^[\s*_>`-]*(?:NOT[ -]DONE:?\s*[*_`]*(w\d+)\b|(w\d+)[*_`]*\s*[:—–-]\s*[*_`]*\s*(?:still open|not done)\b).*$/gim)) {
    const id = (m[1] ?? m[2]).toLowerCase();
    if (!out.has(id)) out.set(id, m[0].replace(/^[\s*_>`-]+/, '').trim());
  }
  return out;
}

/**
 * A worker's "ready for" lines (w4225): `w4207: ready for the pair run`, `w4207: ready for stills, needs a non-m3 computer`
 * (markdown around it allowed), by request id, every such line as written. They say the next step is ready to start and,
 * unlike a still-open line, more than one may stand per request. e14a483b ended its turn on w4207 at 22:03Z on 2026-11-14
 * with these two and "still open: pair run, stills and CI", filed nothing, and the request sat Stalled for 2 h
 * (Agents.pairWaitNudge and Agents.readyLegQueue now read them).
 */
export function readyForIn(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of (text ?? '').matchAll(/^[\s*_>`-]*(w\d+)[*_`]*\s*[:—–-]\s*[*_`]*\s*ready (?:for|to)\b.*$/gim)) {
    const id = m[1].toLowerCase();
    out.set(id, [...(out.get(id) ?? []), m[0].replace(/^[\s*_>`-]+/, '').replace(/[\s*_`]+$/, '').trim()]);
  }
  return out;
}

/** A worker's status lines by request (w4225): its still-open line first, then its "ready for" lines. */
export function statusLinesIn(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [id, line] of stillOpenIn(text)) out.set(id, [line]);
  for (const [id, lines] of readyForIn(text)) out.set(id, [...(out.get(id) ?? []), ...lines]);
  return out;
}

/**
 * A worker's lines setting a request aside while it does other work first (w915): `w342: paused: waiting for w414's PR`,
 * also `w342: set aside …` (markdown around it allowed), by request id, the line as written. The request shows Paused
 * ("worker on w414 first") instead of Stalled; `<id>: still open: …` takes it up again.
 */
export function pausedIn(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of (text ?? '').matchAll(/^[\s*_>`-]*(w\d+)[*_`]*\s*[:—–-]\s*[*_`]*\s*(?:paused|set aside|on hold)\b.*$/gim)) {
    const id = m[1].toLowerCase();
    if (!out.has(id)) out.set(id, m[0].replace(/^[\s*_>`-]+/, '').trim());
  }
  return out;
}

/**
 * Whether a report from a worker on request `ref` carries what `waiter`, blocked on `ref` reporting, waits for (w1869;
 * lothsahn: a block on "w1785 reporting (dec9a619's LothDesktop timing …)" cleared on "w1785: still open: the LothDesktop
 * A/B is running…", and w1820's worker resumed with no timing). It does only with `DONE: <ref>`, a line `For <waiter>: …`
 * (its worker is told to write one, Orchestrators.tellReportWaited), or a still-open line that waits on the waiter
 * (`reportWaitsOn`, w2357). A progress report, a reply ("understood"), or a turn end with no status line at all does not:
 * w2335 was woken four times on 2026-10-27 by its timed leg w2338's turns that said only that its bench ticket was still
 * queued (w2377), and w2419 twice the same evening by its pair run w2425's client leg saying it waited for the host (w2426,
 * lothsahn: "a request blocked on a pair run resumes only once the host leg has reported its result"). Before w2426 any
 * other waiter also took a report with no still-open line, or one naming `ref`, as delivery.
 */
export function reportDelivers(report: string | undefined, ref: string, waiter?: string): boolean {
  if (!report) return false;
  if (doneIdsIn(report).includes(ref.toLowerCase())) return true;
  return !!waiter && (reportFor(report, waiter) || reportWaitsOn(report, ref, waiter));
}

/** Whether a report has a line `For <waiter>: …` (w1869): the result a request blocked on its request's report waits for. */
export function reportFor(report: string | undefined, waiter: string): boolean {
  return !!report && /^w\d+$/i.test(waiter) && new RegExp(`^[\\s*_>\`-]*for\\s+${waiter.toLowerCase()}\\b[*_\`]*\\s*[:—–-]`, 'im').test(report);
}

/**
 * Whether pair run `ref`'s legs have delivered its result to `waiter`, the request that asked for it (w2426, lothsahn: "a
 * request blocked on a pair run resumes only once the host leg has reported its result (the "For wNNN:" line and DONE), or
 * once every leg has ended. A leg's mid-run turn end (waiting on message_pair, a build finished) must not unblock it").
 * `legs` are the legs' latest finished reports, leg 1 (the host) first (undefined: none yet, or mid-turn). It delivers when
 * the host's report has both the `For <waiter>:` line and `DONE: <ref>`, when the host's still-open line waits on the
 * waiter (w2357: a cycle nothing else wakes), or when every leg's report says `DONE: <ref>`. A client leg's report never
 * delivers by itself, whatever it names: w2425's client said "The "For w2419:" result line will come from the host leg's
 * report" while the host was still building, and w2419 resumed on it (2026-10-27 21:00 and 21:01 UTC).
 */
export function pairDelivers(legs: readonly (string | undefined)[], ref: string, waiter?: string): boolean {
  const id = ref.toLowerCase();
  const host = legs[0];
  if (host && waiter && doneIdsIn(host).includes(id) && reportFor(host, waiter)) return true;
  if (host && waiter && reportWaitsOn(host, ref, waiter)) return true;
  return legs.length > 0 && legs.every((r) => !!r && doneIdsIn(r).includes(id));
}

/**
 * Whether a report from a worker on `ref` says `ref` now waits on `waiter` (w2357): its still-open or paused line for `ref`
 * waits on `waiter` ("w2338: still open: waiting for w2335's worker 9524a4bc to send its fix commit"), read as the ledger
 * reads a wait (shared/workState.ts requestWaitOf): a mere mention, "its fix-side legs at e947f566c4 on
 * sandbox/slot3-w2335, queued for biscuit's bench ticket", is no wait on it (w2377). Then `waiter`, blocked
 * on `ref` reporting, has what it can act on (the half that is done, and what is asked of it), and holding it would close
 * a cycle nothing wakes (w2335 and its timed leg w2338, 2026-10-27).
 */
export function reportWaitsOn(report: string | undefined, ref: string, waiter: string): boolean {
  if (!report || !/^w\d+$/i.test(waiter) || waiter.toLowerCase() === ref.toLowerCase()) return false;
  const id = ref.toLowerCase();
  const line = stillOpenIn(report).get(id) ?? pausedIn(report).get(id);
  return !!line && requestWaitOf(line, id) === waiter.toLowerCase();
}

/** The PRs the ledger holds as open that a worker's report says merged (w515: "PR #1089 was merged", ".../pull/1089 merged"). */
export function mergedMentionsIn(text: string, prs: readonly WorkPr[]): WorkPr[] {
  if (!/\bmerged\b/i.test(text ?? '')) return [];
  return prs.filter((p) => p.state === 'open' && new RegExp(`(#|/pull/|\\bPR )${p.number}\\b`, 'i').test(text));
}

/** Words that say how a step after the merge went: a report that says DONE must cover it. */
const STEP_REPORTED = /\b(audit(ed)?|2-peer|two-peer|paired|verif(y|ied|ication)|checked|nightly|soak|no desyncs?|first[- ]hour|re-?ran|ran|passed|green|confirmed)\b/i;

/**
 * Why a worker's `DONE: <id>` cannot close this request yet, or undefined when it can: a pull request of it is still
 * open, a release whose report does not link the posted patch notes and say it is live, a step after the merge the
 * brief asks for that the report does not cover, or a brief that plans several PRs when fewer than two merged and the
 * report does not say they all did. `unverified`: open PRs gh could not read just now (w515): the refusal says so rather
 * than "still open", which the ledger cannot know.
 */
/**
 * w2969: why a request does not close while follow-up requests its worker handed up are not filed yet (WorkItem.handedUp):
 * w2194 closed on c68864ef's DONE on 2026-10-30 with its five build requests unfiled, and nothing filed them for six days.
 * Its DONE is kept and closes it by itself once they are filed or its person closes it (Orchestrators.handUpFiled).
 */
export function handUpProblem(w: Pick<WorkItem, 'handedUp'>): string | undefined {
  const left = handUpsPending(w);
  if (!left) return undefined;
  const h = w.handedUp!;
  const to = h.to.length ? `${h.to.join(' and ')}'s orchestrator` : 'the requester\'s orchestrator';
  return `${left} of the ${h.count} follow-up request${h.count === 1 ? '' : 's'} handed up for it ${left === 1 ? 'is' : 'are'} not filed yet (sent to ${to} at ${h.at.slice(11, 16)} UTC, w2969). Nothing more is needed from you: your DONE is kept, and it closes by itself once they are filed or its person closes it`;
}

export function doneProblem(w: Pick<WorkItem, 'title' | 'brief' | 'constraints' | 'prs' | 'handedUp'>, report: string, unverified: readonly number[] = []): string | undefined {
  const handUp = handUpProblem(w);
  if (handUp) return handUp;
  const open = (w.prs ?? []).find((p) => p.state === 'open');
  if (open && unverified.includes(open.number)) return `couldn't verify PR #${open.number} on GitHub just now (the ledger last read it as open): say DONE again in a later report`;
  if (open) return `PR #${open.number} is still open: merge or close it first`;
  const brief = `${w.title}\n${w.brief}\n${w.constraints ?? ''}`;
  if (isRelease(w) && !(NOTES_POSTED.test(report) && /\b(live|landed)\b/i.test(report))) return 'a release is done when its build is live and its patch notes are posted: say it is live and link the posted notes';
  if (PEER_CHECK.test(brief) && !STEP_REPORTED.test(report)) return 'its brief asks for a step after the merge (a check, an audit, a verification): say in the report what it showed';
  const merged = (w.prs ?? []).filter((p) => p.state === 'merged').length;
  if (PLAN.test(brief) && merged < 2 && !/\b(all|both|every|the last|final) (of the )?(prs?|pull requests|parts|phases|steps|stages)\b/i.test(report)) return 'its brief plans more than one PR: say they have all merged';
  return undefined;
}

/**
 * The `Learned:` line of a DONE report (w741), its text after the colon: the file or PR where the worker wrote down
 * what the request taught it, `problem: <what got in the way, where>` (w8978), or "nothing new". A line of its own, markdown around it allowed, or (w4968) a sentence of
 * its own inside a line, after a full stop or semicolon, with a capital L: cf9dfb2f's `DONE: w4964. … pre-1.0: no.
 * Learned: nothing new; …`.
 */
export function learnedIn(text: string): string | undefined {
  const m = (text ?? '').match(/^[\s*_>`-]*Learned[*_`]*:[*_`]*[ \t]*(\S.*)$/im) ?? (text ?? '').match(/[.;][ \t]+[*_`]*Learned[*_`]*:[*_`]*[ \t]*(\S.*)$/m);
  return m ? m[1].trim() : undefined;
}

/**
 * Why a live DONE needs its `Learned:` line first (w741; Ben, 2026-10-09: "If you learn something after struggling or
 * figure out new ways to do things better, update the harness"): none at all, or "nothing new" or "problem:" (w8978:
 * a task may report what got in the way instead of a harness edit, lothsahn for Ben, 2026-12-22) on a request a person
 * reopened (a reopen is a correction: its DONE names the check that would have caught the miss, or why there is none).
 * Asked only of a DONE as it is said (doneMarkers), never of one stored before this rule, so those still close.
 */
export function learnedProblem(w: Pick<WorkItem, 'reopenedAt'>, report: string): string | undefined {
  const learned = learnedIn(report);
  if (!learned) return 'say what it taught you: add a line `Learned: <the file or PR where you wrote it down>`, `Learned: problem: <what got in the way, where>` or `Learned: nothing new` (the ff-agents evidence-gate skill, lessons/lessons-belong-in-the-harness-repo.md)';
  if (w.reopenedAt && /^[*_`"]*(nothing new\b|problem:)/i.test(learned)) return 'a person reopened it: the `Learned:` line names the check that would have caught the miss (a file or PR), or says `no check possible: <why>`';
  return undefined;
}

/**
 * Why a live DONE needs its report first (w2541, docs/reports.md): the request is marked as one whose result is a report
 * (a design, an analysis, a profile, research) and none is filed for it yet.
 */
export function reportProblem(w: Pick<WorkItem, 'report' | 'reports'>): string | undefined {
  // w5223: a mark no person asked for (the dispatcher's, or one made outside a person's turn) holds no DONE.
  if (!w.report || w.report.asked === false || w.reports?.length) return undefined;
  return `its result is a report (${w.report.kind}, asked by ${w.report.by}): file it first with mcp__machine__file_report (title, kind ${w.report.kind}, the whole result as Markdown with its stills and evidence labels), then say DONE again`;
}

// ---------------------------------------------------------------- asking about a merged request (w419)

/** No word about a merged request this long, and the cleanup asks its worker whether it is done (see followUpDecision). */
export const FOLLOW_UP_QUIET_MS = 6 * 3_600_000;
/** At most one such question per request a day. */
export const FOLLOW_UP_EVERY_MS = 24 * 3_600_000;

export type FollowUp = { kind: 'ask'; worker: SessionInfo; why: string; quietHours: number } | { kind: 'stall'; why: string };

/**
 * When the cleanup may next ask about this merged request: 6 hours after the last word about it (its merge, a report
 * from a worker still on it, the last question), and a day after the last question.
 */
export function followUpDue(w: Pick<WorkItem, 'prs' | 'followUp'>, workers: readonly SessionInfo[], serving: (s: SessionInfo) => boolean): number {
  const asked = w.followUp ? Date.parse(w.followUp.at) || 0 : 0;
  const mergedAt = Math.max(0, ...(w.prs ?? []).filter((p) => p.state === 'merged').map((p) => Date.parse(p.at ?? '') || 0));
  const word = Math.max(mergedAt, asked, ...workers.filter(serving).map((s) => Date.parse(s.lastActivityAt) || 0));
  return Math.max(word + FOLLOW_UP_QUIET_MS, asked ? asked + FOLLOW_UP_EVERY_MS : 0);
}

/**
 * What the cleanup does about a request whose pull requests merged but which stays open for a step after the merge
 * (`reason`, afterMergeReason's): nothing while there was word about it in the last 6 hours (a report from a worker still
 * on it, the merge itself, or the last question) or it was asked in the last day; else ask its most recent worker
 * "Is it done?", or, when no worker is left to ask, stall it as follow-up unconfirmed. `serving` says whether a worker's
 * current turn is on this request (shared/workState.ts servedBy): a worker that moved on brings no word about it.
 */
export function followUpDecision(
  w: Pick<WorkItem, 'prs' | 'followUp'>,
  workers: readonly SessionInfo[],
  reason: string,
  now: number,
  serving: (s: SessionInfo) => boolean,
  canResume: boolean,
): FollowUp | undefined {
  const prs = w.prs ?? [];
  const merged = prs.filter((p) => p.state === 'merged');
  if (!merged.length || prs.some((p) => p.state === 'open')) return undefined;
  if (now < followUpDue(w, workers, serving)) return undefined;
  const asked = w.followUp ? Date.parse(w.followUp.at) || 0 : 0;
  const mergedAt = Math.max(0, ...merged.map((p) => Date.parse(p.at ?? '') || 0));
  const word = Math.max(mergedAt, asked, ...workers.filter(serving).map((s) => Date.parse(s.lastActivityAt) || 0));
  const quietHours = Math.floor((now - word) / 3_600_000);
  const worker = [...workers].filter((s) => s.status !== 'error').sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];
  if (!worker || !canResume) return { kind: 'stall', why: `follow-up unconfirmed: ${reason}, no word for ${quietHours} h, and ${worker ? 'this server cannot resume its worker' : 'no worker is left to ask'}` };
  return { kind: 'ask', worker, why: reason, quietHours };
}

// ---------------------------------------------------------------- gone quiet, and covered by newer work

/** A request nothing is working on: new, queued or active, with no one's question, approval or design call pending. */
export function stallCandidate(w: WorkItem): boolean {
  if (!['new', 'queued', 'active'].includes(w.status)) return false;
  if (w.approval?.state === 'pending' || w.question || w.flag) return false;
  // A standing agent's delegation the dispatcher queued waits for capacity, however long (w527: no expiry while queued).
  if (w.delegation && w.status === 'queued') return false;
  return true;
}

/** A request that only looks: its title, or the opening of its brief, says it investigates and fixes nothing (w10349, w9312). */
export function investigationOnly(w: Pick<WorkItem, 'title' | 'brief'>): boolean {
  return /\b(?:investigat(?:e|ion)|diagnos(?:e|is)|analysis|audit)[ -]only\b|\bdo(?:es)? not fix (?:the|any) (?:bugs?|faults?|findings?)\b/i.test(`${w.title}\n${w.brief.slice(0, 2000)}`);
}

/** Whether `w` came out of `y`: `y` handed it up, or `w` names `y` (its related ids, title or brief) and was filed after it. */
export function cameOutOf(w: WorkItem, y: WorkItem): boolean {
  if (y.handedUp?.filed.some((id) => id.toLowerCase() === w.id)) return true;
  if (y.createdAt > w.createdAt) return false;
  return w.keys.includes(`work:${y.id}`) || (w.relatedIds ?? []).some((id) => id.trim().toLowerCase() === y.id) || new RegExp(`\\b${y.id}\\b`, 'i').test(`${w.title}\n${w.brief}`);
}

/**
 * The keys that can show two requests are the same work: not `work:`, which only says that one names the other (or both name
 * a third). w10681, a fix, named w10349, the audit that found it, and was stalled as superseded by it (w11219).
 */
export const sameWorkKeys = (keys: readonly string[]): string[] => keys.filter((k) => !k.startsWith('work:'));

/**
 * The finished request that probably covers an old one: a newer finished release for a release, else a strong overlap
 * (`strong`, worked out on sameWorkKeys) that `w` did not come out of and that did more than look, unless `w` only looks too.
 */
export function supersededBy(w: WorkItem, finished: readonly WorkItem[], strong: readonly { ref: string }[]): WorkItem | undefined {
  const newer = finished.filter((y) => y.status === 'done' && y.id !== w.id && y.updatedAt > w.createdAt);
  if (isRelease(w)) {
    const y = newer.filter((x) => isRelease(x) && x.createdAt > w.createdAt).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (y) return y;
  }
  for (const o of strong) {
    const y = newer.find((x) => x.id === o.ref);
    if (y && !cameOutOf(w, y) && (!investigationOnly(y) || investigationOnly(w))) return y;
  }
  return undefined;
}

/**
 * w8545: the worker a report hands request `wid` to, from its own still-open line only, when that line's detail starts with
 * the hand-over: "w8487: still open: handed to worker 1d9bd364 on m3", "still open: handed it back to session `1d9bd364`",
 * "still open: handed over to the new worker on m3 (1d9bd364)". Anything before "handed" ("should be handed", "not handed",
 * "if it is handed") or a question mark before the id is no hand-over, so a guess never takes a request off its worker.
 * w8487's stand-down session 454c2019 ended at 00:02Z on 2026-12-06 with that first line. "moved to worker X" and "passed
 * to worker X" hand over too: w8500's stand-down session 1972c6ad ended at 00:01Z with "w8500: still open: moved to worker
 * e85161c5 on m3; this BEAST session is standing down", pushed nothing, and held w8500 open past e85161c5's DONE at 05:11.
 */
export function handedOnTo(text: string, wid: string): string | undefined {
  return handOver(text, wid)?.to;
}

/**
 * handedOnTo, held to a hand-over that gives the work up (w8545 review 7, w8661 after review 8), for letting a rescue
 * session go: refused when the words right after the id give it a purpose ("to rerun the Mac tests", "for testing", "and
 * back to me"), or the line keeps work with the reporter ("I merge", "merge after", "I keep", "I push", "back to me", "then
 * the merge", "this session merges"). Markdown around the id, a bracket, "on m3", "now", first person ("I'm standing
 * down") and any clause after it are fine. "moved to worker X on m3; this BEAST session is standing down" and "**handed to
 * worker X on m3**" hand over; "passed to worker X to rerun the Mac tests; I merge after" and "moved to worker X on m3 but
 * it never picked the fix up, so I keep it" do not. Only a rescue session with something of its own pending reads this:
 * one with nothing pending lets the request go whatever it says (Orchestrators.workerTurnEnded).
 */
export function plainHandOverTo(text: string, wid: string): string | undefined {
  const h = handOver(text, wid);
  if (!h) return undefined;
  const line = h.after.split('\n')[0]!;
  const rest = line.replace(/^[`*_)\]]*(?:\s*[([][^)\]\n]*[)\]])?(?:\s+on [\w/.-]+)?(?:\s+now)?[`*_]*\s*/i, '');
  if (/^(?:to|for|so that|and (?:back|then))\b/i.test(rest)) return undefined;
  if (/\b(?:I|we)(?:'ll| will| then)? (?:merge|keep|push|finish|rerun|run|review|take it back)\b|\bmerges? (?:it )?after\b|\bback to me\b|\bthen (?:I|we|the merge)\b|\bthis (?:\w+ )?session (?:merges|keeps|pushes|finishes|runs)\b/.test(line)) return undefined;
  return h.to;
}

function handOver(text: string, wid: string): { to: string; after: string } | undefined {
  const line = stillOpenIn(text).get(wid.toLowerCase());
  if (!line) return undefined;
  const detail = line
    .replace(/^.*?\b(?:still open|not[ -]done)\b[*_`]*\s*[:—–-]?\s*/i, '')
    .replace(/^[*_`]*w\d+[*_`]*\s*[:—–-]?\s*/i, '')
    .replace(/^[*_`]*(?:still open|not done)\b[*_`]*\s*[:—–-]?\s*/i, '');
  const m = /^[*_`\s]*(?:it (?:was|is|has been) |was |has been )?(?:handed|moved|passed)(?: it)?(?: back| over| on| off)? to\b([^.;?\n]{0,60}?)[`(]?\b([0-9a-f]{8})\b/i.exec(detail);
  // "handed to me from worker X", "handed to this session by X": how it reached the reporter, not where it went.
  if (!m || /\b(?:me|us|this session|from|by)\b/i.test(m[1]!)) return undefined;
  // After the id (w8545 review 5): "X's branch" names something of X's, a question mark or a condition ("once", "when", "if",
  // "until", "unless") makes it a guess or a plan, and "for review" sends work to look at, not the request.
  const after = detail.slice(m.index + m[0].length);
  if (/^[`)]?['’]s\b/i.test(after) || /^[^.;\n]{0,80}\?/.test(after) || /^[`)]?[\s,]*(?:on [\w/-]+\s*,?\s*)?(?:once|when|if|until|unless|for (?:a )?review)\b/i.test(after)) return undefined;
  return { to: m[2]!.toLowerCase(), after };
}

/**
 * w8545 review 6: session `id` was started for request `w` by a message for a worker `w` had been moved off
 * (Agents.startFreshSession marks it in `rescueSessions`): a stand-down or rescue session, never the request's holder for the
 * w2079 move, and let go when its report hands `w` on. A mark, not link times or wording: a link's time is rewritten on every
 * message, and a title can say "stand down" for any reason.
 */
/** Drop the rescue mark of `ids` (w8545 review 7): a session linked or messaged on purpose holds its request as any worker does. */
export function unmarkRescue(w: Pick<WorkItem, 'rescueSessions'>, ids: string[]) {
  if (!w.rescueSessions || !ids.some((id) => w.rescueSessions![id])) return;
  const rest = Object.fromEntries(Object.entries(w.rescueSessions).filter(([id]) => !ids.includes(id)));
  w.rescueSessions = Object.keys(rest).length ? rest : undefined;
}

export function isRescueSession(w: Pick<WorkItem, 'rescueSessions'>, id: string): boolean {
  return !!w.rescueSessions?.[id];
}

/**
 * w8545: request `w`'s last worker report handed it to a worker (handedOnTo; plainHandOverTo for a rescue session still on
 * it, w8661) that `w` was moved off and is not on now (onRequest: one linked again since is on it), else undefined: nobody
 * may hold it (LedgerSweep.handedAwayStep flags it). A rescue session reporting it is taken off `w` when its report is kept
 * (Orchestrators.workerTurnEnded), so it holds nothing either. It reads the report as kept: findings keep a long report's
 * tail (FINDING_TAIL, w8662), where the still-open line is.
 */
export function handedAway(w: Pick<WorkItem, 'id' | 'findings' | 'sessionIds' | 'links' | 'movedOff' | 'rescueSessions'>): { by: string; at: string; to: string } | undefined {
  const last = [...(w.findings ?? [])].reverse().find((f) => f.by !== 'ledger');
  if (!last) return undefined;
  const on = onRequest(w, last.by);
  // w8661 (review 8): a rescue session still on it read by the same test as its release (plainHandOverTo): a line that keeps
  // the work with it ("I merge after") is no hand-over, so it holds the request.
  const to = on && isRescueSession(w, last.by) ? plainHandOverTo(last.text, w.id) : handedOnTo(last.text, w.id);
  if (!to || to === last.by || !w.movedOff?.[to] || onRequest(w, to)) return undefined;
  // A reporter still on it holds it, unless it is a rescue session (isRescueSession), which is never the holder.
  if (on && !isRescueSession(w, last.by)) return undefined;
  return { by: last.by, at: last.at, to };
}

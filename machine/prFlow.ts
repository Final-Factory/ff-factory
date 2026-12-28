// ff-pr (w1478): a worker's pull request routine in one command each, so it costs a model call or two, not ten.
// Measured on 81 beast worker sessions of 2026-10-15..18: 163 pull requests took 825 CI-polling calls, 581 git
// fetch/merge/push calls and 141 create/merge calls, about 10 calls each, and every call re-reads the session's ~346k
// tokens of context. `ff-pr push` does the merge of the base (only when it conflicts, w7947), the push, the PR and the w907 check that the push landed
// (the PR's head is HEAD, not CONFLICTING) in one call and prints the blocked_on line to wait with; after the wait,
// `ff-pr merge` reads the head's check runs (the fine-grained token cannot read check runs through `gh pr checks`, so
// it reads workflow runs) and merges on green with --match-head-commit, or names what is red or still running.
//
//   ff-pr push [--base <branch>] [--title <t> --body-file <f>] [--draft] [--merge-base | --no-merge-base]
//   ff-pr status [--pr <n>]
//   ff-pr merge [--pr <n>]
//
// Exit codes: 0 done (pushed and landed, green, merged), 1 the worker must act (a conflict, red CI, a push that did not
// land, no PR and no title), 2 usage, 3 CI still running (wait with blocked_on, then run it again) or, once per pull request,
// held for one more gate run because a type it uses, or the same source files, changed on the base (machine/clashGate.ts, w11479, w11697).
import { asksGameReview, GAME_REVIEW_OP, gameGate } from './gameReviewGate.ts';
import type { GameMergeAnswer } from '../server/gameReviewMerge.ts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gitFenceSync, type GitLaunch, gitStart, isGit, REFUSED_EXIT, refusedStderr } from '../server/safeGit.ts';
import { slotWriteRefusal } from './ffuSlots.ts';
import { awayLabels, awayLabelsOf, awayNote, failedNote, mergeRunners, nextRunnerPage, runnerListPaths, settleJobs, type Leg, type Runner as GhRunner } from './awayRunners.ts';
import { MAX_FILES, noPrCi, workflowTrigger } from './ciPaths.ts';
import { fontAtlasNoise, mayBeDynamicFont } from '../server/editorNoise.ts';
import { pinnedClaude } from './baseline.ts';
import { heldBeforeMerge, daemonClashPortal, type ClashPortal } from './clashGate.ts';
import { STALE_EVIDENCE, evidenceArgs, evidenceGated, evidencePython, evidenceRefusal, evidenceVerdict, findLocalPrEvidence, noScriptRefusal, updateEvidencePlugin } from './evidenceGate.ts';
import { isMainModule } from './isMain.ts';
import { isFfu } from '../server/ffuConflicts.ts';
import { conflictedFiles, logConflict, mergeInProgress, noteScriptMerge, originRepo, remergeFiles, takeScriptMerge } from './ffuRemerge.ts';
import { capLines, verdictLines } from '../shared/ciVerdict.ts';

export interface Ran {
  code: number;
  out: string;
  err: string;
}
export type Runner = (cmd: string, args: string[], o?: { cwd?: string }) => Ran;
export interface PrDeps {
  run: Runner;
  write: (s: string) => void;
  sleep: (ms: number) => void;
  /** w3088: the pr_evidence.py `merge` runs on a gated repository's pull request first (machine/evidenceGate.ts); none refuses. */
  evidenceScript?: () => string | undefined;
  python?: string;
  /**
   * w4926: brings this machine's ff-agents plugin up to the released version (claude plugin marketplace update, then
   * claude plugin update), for a refusal that says only that the local pr_evidence.py is older than the released one.
   * Answers what went wrong, or undefined when it worked. None: such a refusal stands.
   */
  updatePlugin?: () => string | undefined;
  /** w11479: asks and tells the portal about `merge`'s clash and stale files checks (machine/clashGate.ts). None: no check. */
  clashPortal?: ClashPortal;
  /** The environment ff-pr runs in, named when gh cannot authenticate (w5430). None: nothing is named. */
  env?: NodeJS.ProcessEnv;
  /** w6038: the folder ff-pr runs in; in an ffu slot its session does not hold (FF_SESSION_ID in env), push and merge refuse. None: no check. */
  cwd?: string;
}

/** One workflow run on the PR's head, as `gh run list --json` answers it. */
export interface WorkflowRun {
  databaseId: number;
  name?: string;
  workflowName?: string;
  status: string;
  conclusion?: string;
  createdAt?: string;
  /** w7771: its workflow file (.github/workflows/ci.yml), on a run read by id. */
  path?: string;
  /** w7771: found through the commit's check runs, not gh run list (unindexedHeadRuns). */
  unindexed?: boolean;
}

export interface CiVerdict {
  state: 'green' | 'red' | 'pending' | 'none';
  red: string[];
  pending: string[];
}

const GOOD = new Set(['success', 'skipped', 'neutral']);

/**
 * The verdict of a head's workflow runs. A workflow run again on the same commit (a rerun, rerun-lost-runner.yml) counts
 * by its newest run only, so an old red run that a rerun turned green does not hold the merge.
 */
export function ciVerdict(runs: WorkflowRun[]): CiVerdict {
  const newest = new Map<string, WorkflowRun>();
  for (const r of runs) {
    const k = r.workflowName || r.name || String(r.databaseId);
    const had = newest.get(k);
    if (!had || r.databaseId > had.databaseId) newest.set(k, r);
  }
  const red: string[] = [];
  const pending: string[] = [];
  for (const [k, r] of newest) {
    if (r.status !== 'completed') pending.push(k);
    else if (!GOOD.has((r.conclusion ?? '').toLowerCase())) red.push(`${k} (${r.conclusion || 'no conclusion'}, run ${r.databaseId})`);
  }
  return { state: !newest.size ? 'none' : red.length ? 'red' : pending.length ? 'pending' : 'green', red, pending };
}

interface Pr {
  number: number;
  url: string;
  headRefOid: string;
  mergeable: string;
  state: string;
  baseRefName: string;
  baseRefOid?: string;
  /** w5549: its head branch, and whether that branch is in another repository (a fork). */
  headRefName?: string;
  isCrossRepository?: boolean;
}

interface Opts {
  base?: string;
  title?: string;
  bodyFile?: string;
  draft: boolean;
  /** w7947: 'conflict' merges the base in only when it conflicts with HEAD; 'always' (--merge-base) and 'never' (--no-merge-base). */
  mergeBase: 'conflict' | 'always' | 'never';
  pr?: string;
}

export function parseArgs(argv: string[]): { cmd: string; o: Opts } | string {
  const cmd = argv[0] ?? '';
  const o: Opts = { draft: false, mergeBase: 'conflict' };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    try {
      if (a === '--base') o.base = val();
      else if (a === '--title') o.title = val();
      else if (a === '--body-file') o.bodyFile = val();
      else if (a === '--pr') {
        const v = val();
        if (o.pr !== undefined && o.pr !== v) return `--pr ${v} and ${o.pr} name different pull requests`;
        o.pr = v;
      }
      else if (a === '--draft') o.draft = true;
      else if (a === '--no-merge-base') o.mergeBase = 'never';
      else if (a === '--merge-base') o.mergeBase = 'always';
      else if (!a.startsWith('-') && (cmd === 'status' || cmd === 'merge')) {
        // the form the ci-release skill writes: ff-pr merge <n> (w5166)
        if (o.pr !== undefined && o.pr !== a) return `${a} and ${o.pr} name different pull requests`;
        o.pr = a;
      } else return `unknown option ${a}`;
    } catch (e) {
      return (e as Error).message;
    }
  }
  if (!['push', 'status', 'merge'].includes(cmd)) return cmd ? `unknown command ${cmd}` : 'no command';
  if ((o.title === undefined) !== (o.bodyFile === undefined)) return '--title and --body-file go together';
  return { cmd, o };
}

export const USAGE = `usage: ff-pr push [--base <branch>] [--title <t> --body-file <f>] [--draft] [--merge-base | --no-merge-base]
       ff-pr status [<n> | --pr <n>]
       ff-pr merge [<n> | --pr <n>]
  push: merge origin/<base> in only when it conflicts with the branch (stops on the conflict; --merge-base merges it
        anyway, when the branch needs code that just landed on the base; w7947), push the branch, open its PR when --title/--body-file are given
        and it has none, check that the PR's head is HEAD and it does not conflict (w907), and print the blocked_on to wait with
  status: the PR and its head's CI (workflow runs), nothing changed
  merge: merge the PR (--merge --match-head-commit) when every workflow run on its head finished green and, in
         Final-Factory/FinalFactory, pr_evidence.py --repo <repo> --pr <n> passes (w3088); else say what is red, running or failing
Exit: 0 done, 1 you must act (conflict, red, push not landed, Evidence check failed), 2 usage, 3 CI still running, or merge held once for one more
      gate run: a type changed on one side is used in the other's new code (Final-Factory/ffu, w11479).
`;

// w5836: gh 2.46.0 (Ubuntu's apt gh, on biscuit) has no baseRefOid among `gh pr view --json` fields and refuses the whole
// call with `Unknown JSON field: "baseRefOid"`, so ff-pr said "no PR" for every PR there. The fields ff-pr cannot do
// without come first; the rest are asked only of a gh that has them, and baseRefOid then comes from the REST API.
const PR_NEEDED = ['number', 'url', 'headRefOid', 'mergeable', 'state', 'baseRefName'];
const PR_FIELDS = [...PR_NEEDED, 'baseRefOid', 'headRefName', 'isCrossRepository'];

/** The fields gh lists after `Unknown JSON field: "x"` / `Available fields:`, or undefined when it said something else. */
export function ghAvailableFields(said: string): Set<string> | undefined {
  const m = /Unknown JSON field[\s\S]*?Available fields:\s*([\s\S]*)$/i.exec(said);
  if (!m) return undefined;
  const names = m[1].split(/\s+/).filter((w) => /^[A-Za-z][A-Za-z0-9]*$/.test(w));
  return names.length ? new Set(names) : undefined;
}

/** What gh said when it failed, short enough for one ff-pr line and never empty. */
function ghSaid(r: Ran, what: string): string {
  const s = (r.err || r.out).trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 4).join(' / ');
  return s ? s.slice(0, 600) : `${what} exited ${r.code} and said nothing`;
}

/** The PR (of this branch, or number `pr`), or gh's own words for why it could not be read (w5836: never hidden). */
function prView(d: Pick<PrDeps, 'run'>, pr?: string): { pr?: Pr; err?: string } {
  let fields = PR_FIELDS;
  for (;;) {
    const r = d.run('gh', ['pr', 'view', ...(pr ? [pr] : []), '--json', fields.join(',')]);
    if (r.code !== 0) {
      const said = ghSaid(r, 'gh pr view');
      const has = ghAvailableFields(`${r.err}\n${r.out}`);
      const kept = has ? fields.filter((f) => has.has(f)) : fields;
      if (has && kept.length < fields.length && PR_NEEDED.every((f) => kept.includes(f))) {
        fields = kept;
        continue;
      }
      return { err: said };
    }
    let got: Pr;
    try {
      got = JSON.parse(r.out) as Pr;
    } catch {
      return { err: `gh pr view answered no JSON: ${r.out.trim().slice(0, 200)}` };
    }
    if (!fields.includes('baseRefOid') && got.url && got.number) {
      const b = d.run('gh', ['api', `repos/${repoOf(got.url)}/pulls/${got.number}`, '--jq', '.base.sha']);
      if (b.code === 0 && /^[0-9a-f]{40}$/.test(b.out.trim())) got.baseRefOid = b.out.trim();
    }
    return { pr: got };
  }
}

/** gh pr view's "this branch has none", as opposed to gh failing (w5836). */
const NO_PR_FOR_BRANCH = /no (?:open )?pull requests? found/i;

function repoOf(url: string): string {
  return /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(url)?.[1] ?? '<owner/repo>';
}

function headRuns(d: PrDeps, sha: string, repo?: string): WorkflowRun[] | string {
  const r = d.run('gh', ['run', 'list', '--commit', sha, '--json', 'databaseId,name,workflowName,status,conclusion,createdAt', '-L', '100']);
  if (r.code !== 0) return (r.err || r.out).trim().split('\n').slice(-3).join(' ');
  let runs: WorkflowRun[];
  try {
    runs = JSON.parse(r.out) as WorkflowRun[];
  } catch {
    return 'gh run list answered no JSON';
  }
  if (!runs.length && repo && !repo.startsWith('<')) runs = unindexedHeadRuns(d, repo, sha);
  if (repo) settleAwayRuns(d, repo, runs);
  return runs;
}

/**
 * w7771: a head's workflow runs when `gh run list --commit` found none. That list is GitHub's filtered run search, which
 * can miss runs for hours (w6158, server/blockerWatch.ts orUnindexedRuns): measured 2026-12-02 on ff-factory#1870, head
 * 5ad45658, its four runs (two pull_request, two workflow_dispatch started by hand, all green) were absent from
 * `actions/runs?head_sha=` and `?branch=` while each read fine by id and the commit's check runs named them. So the commit's
 * check runs give the run ids (details_url .../actions/runs/<id>/job/<job>), and each run is read by id: any event counts
 * (pull_request, workflow_dispatch, push). Nothing readable: none, as before.
 */
export function unindexedHeadRuns(d: Pick<PrDeps, 'run'>, repo: string, sha: string): WorkflowRun[] {
  // every page (a head with more than 100 check runs keeps its later runs), one details_url per line
  const c = d.run('gh', ['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--paginate', '--jq', '.check_runs[] | (.details_url // .html_url // "")']);
  if (c.code !== 0) return [];
  const ids = new Set<number>();
  for (const line of c.out.split('\n')) {
    const m = /\/actions\/runs\/(\d+)/.exec(line);
    if (m) ids.add(Number(m[1]));
  }
  const runs: WorkflowRun[] = [];
  for (const id of ids) {
    const r = d.run('gh', ['api', `repos/${repo}/actions/runs/${id}`]);
    if (r.code !== 0) continue;
    try {
      const w = JSON.parse(r.out) as { id?: number; name?: string; path?: string; status?: string; conclusion?: string | null; head_sha?: string; created_at?: string };
      if (w.head_sha && w.head_sha.toLowerCase() !== sha.toLowerCase()) continue;
      runs.push({ databaseId: w.id ?? id, name: w.name, workflowName: w.name, status: w.status ?? 'queued', conclusion: w.conclusion ?? undefined, createdAt: w.created_at, path: w.path, unindexed: true });
    } catch {
      /* unreadable: skipped */
    }
  }
  return runs;
}

/**
 * w3147 (machine/awayRunners.ts): a run that waits only on legs queued for an away runner label, every runner of it offline,
 * counts as a green finish, so ff-pr merges an ffu PR on green Linux and Windows legs while the m3 is off. w3272: a run
 * with a failed leg counts as a red finish at once, the m3 on or off. In place.
 */
export function settleAwayRuns(d: Pick<PrDeps, 'run'>, repo: string, runs: WorkflowRun[]): number {
  const labels = awayLabelsOf(repo);
  if (!labels.length || runs.every((w) => w.status === 'completed')) return 0;
  // w6828: the repository's runner list and the organization's, merged (w6824 moved the machines' ffu runners to an
  // organization runner group); either refused, the other stands alone. ff-pr has no link to FF Factory's machines, so a
  // label no listed runner carries is not away here (the portal's CI wait asks the machine link for it).
  // A list cut short (a later page failed) is unreadable, not whole: a runner on the unread page may be online (w6830).
  const list = (path: string): { runners?: GhRunner[] } | undefined => {
    const runners: GhRunner[] = [];
    for (let page: number | undefined = 1; page !== undefined; ) {
      const rr = d.run('gh', ['api', `${path}?per_page=100${page > 1 ? `&page=${page}` : ''}`]);
      if (rr.code !== 0) return undefined;
      let body: { runners?: GhRunner[]; total_count?: number };
      try {
        body = JSON.parse(rr.out) as typeof body;
      } catch {
        return undefined;
      }
      runners.push(...(body.runners ?? []));
      page = nextRunnerPage(page, body, runners.length);
    }
    return { runners };
  };
  const paths = runnerListPaths(repo);
  const away = awayLabels(mergeRunners(list(paths.repo), list(paths.org)), labels);
  let legs = 0;
  for (const w of runs) {
    if (w.status === 'completed') continue;
    const j = d.run('gh', ['api', `repos/${repo}/actions/runs/${w.databaseId}/jobs?per_page=100`]);
    if (j.code !== 0) continue;
    let jobs: Leg[];
    try {
      jobs = (JSON.parse(j.out) as { jobs?: Leg[] }).jobs ?? [];
    } catch {
      continue;
    }
    const s = settleJobs(jobs, away);
    if (!s) continue;
    w.status = 'completed';
    w.conclusion = s.conclusion;
    const name = `${w.name ?? w.workflowName ?? w.databaseId}`;
    if (s.conclusion === 'failure') w.name = `${name}${failedNote(s.failed)}`;
    else {
      legs += s.legs;
      w.name = `${name}${awayNote(s.legs, away)}`;
    }
  }
  return legs;
}

function ciLine(v: CiVerdict): string {
  if (v.state === 'none') return 'CI: no workflow run on this head yet (GitHub may not have started it; a branch gets CI only through a PR)';
  if (v.state === 'green') return 'CI: green';
  return `CI: ${v.state}${v.red.length ? `; red: ${v.red.join(', ')}` : ''}${v.pending.length ? `; running: ${v.pending.join(', ')}` : ''}`;
}

/**
 * w5017 (machine/ciPaths.ts): whether no workflow runs on this PR because its workflows' pull_request path filters, read
 * at the PR's base, leave out every file it changes (ffu's ci.yml ignores docs/**). Anything it cannot read says no.
 */
export function prSkipsCi(d: Pick<PrDeps, 'run'>, pr: Pr): { skips: boolean; why: string } {
  const w = prWorkflows(d, pr);
  if (typeof w === 'string') return { skips: false, why: w };
  return noPrCi(w.names, w.load, w.files);
}

/** The PR's changed files and its base's workflow files (names, and a loader of each one's text), or why they could not be read. */
function prWorkflows(d: Pick<PrDeps, 'run'>, pr: Pr): { files: string[]; names: string[]; load: (name: string) => string | undefined } | string {
  const repo = repoOf(pr.url);
  const ref = pr.baseRefOid || pr.baseRefName;
  const f = d.run('gh', ['api', `repos/${repo}/pulls/${pr.number}/files`, '--paginate', '--jq', '.[] | .filename, (.previous_filename // empty)']);
  if (f.code !== 0) return `its changed files could not be read: ${(f.err || f.out).trim().split('\n').pop()}`;
  const files = [...new Set(f.out.split('\n').map((l) => l.trim()).filter(Boolean))];
  const l = d.run('gh', ['api', `repos/${repo}/contents/.github/workflows?ref=${ref}`, '--jq', '.[] | select(.type == "file") | .name']);
  if (l.code !== 0) return `the base's workflows could not be listed: ${(l.err || l.out).trim().split('\n').pop()}`;
  const names = l.out
    .split('\n')
    .map((n) => n.trim())
    .filter((n) => /\.ya?ml$/.test(n));
  const load = (name: string) => {
    const r = d.run('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/.github/workflows/${name}?ref=${ref}`]);
    return r.code === 0 ? r.out : undefined;
  };
  return { files, names, load };
}

/**
 * w7771: when the head's runs were found only through its check runs (unindexedHeadRuns: GitHub's run search missed them, as
 * it does while pull_request events are dropped and CI is started by hand), each base workflow whose pull_request trigger
 * matches the PR's files must have one of them, or the head is not green yet: a hand start may have left out a path-filtered
 * workflow (vm-scripts.yml) that the pull request would have run (w7760's caution). Each one missing, or a list that cannot be
 * read, is named as still to run, with the command that starts it.
 */
export function workflowsWithoutRun(d: Pick<PrDeps, 'run'>, pr: Pr, runs: WorkflowRun[]): string[] {
  const w = prWorkflows(d, pr);
  if (typeof w === 'string') return [`the pull request's workflows (${w})`];
  // GitHub runs the merge commit's workflow files: the head's copy of one the PR adds or changes, the base's copy of every
  // other (a head behind its base has stale copies); one the PR deletes or renames away is not run
  const repo = repoOf(pr.url);
  const h = d.run('gh', ['api', `repos/${repo}/contents/.github/workflows?ref=${pr.headRefOid}`, '--jq', '.[] | select(.type == "file") | .name']);
  if (h.code !== 0) return [`the pull request's workflows (the head's workflows could not be listed: ${(h.err || h.out).trim().split('\n').pop()})`];
  const headNames = h.out
    .split('\n')
    .map((n) => n.trim())
    .filter((n) => /\.ya?ml$/.test(n));
  const loadHead = (name: string) => {
    const r = d.run('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/.github/workflows/${name}?ref=${pr.headRefOid}`]);
    return r.code === 0 ? r.out : undefined;
  };
  const isTouched = (n: string) => w.files.includes(`.github/workflows/${n}`);
  const names = [...new Set([...headNames.filter(isTouched), ...w.names.filter((n) => !isTouched(n))])];
  const ran = new Set(runs.map((r) => (r.path ?? '').replace(/^\.github\/workflows\//, '')).filter(Boolean));
  const out: string[] = [];
  for (const name of names) {
    if (ran.has(name)) continue;
    const yaml = isTouched(name) ? loadHead(name) : w.load(name);
    if (yaml === undefined) {
      out.push(`${name} (could not be read)`);
      continue;
    }
    // over MAX_FILES GitHub reads no path filter (a filtered workflow runs too), while its branch filter still holds
    if (workflowTrigger(yaml, w.files, pr.baseRefName, w.files.length <= MAX_FILES).kind !== 'runs') continue;
    // workflow_dispatch starts only a workflow on the default branch: one the PR adds runs only on a pull_request event
    if (!w.names.includes(name))
      out.push(`${name} (no run on this head, and the pull request would run it; it is new in this pull request, so gh workflow run cannot start it until it is on the default branch: only a pull_request event runs it, else merge by hand)`);
    else out.push(`${name} (no run on this head, and the pull request would run it: gh workflow run ${name} --ref ${pr.headRefName ?? '<branch>'})`);
  }
  return out;
}

function noCiLine(pr: Pr, why: string): string {
  return `CI: none will run: ${why} (workflows at ${pr.baseRefName} ${(pr.baseRefOid || '').slice(0, 10)})`.replace(/ \)$/, ')');
}

function waitLine(pr: Pr, sha: string): string {
  return `next: mcp__machine__blocked_on with head "${sha}" and prs ["ci:${repoOf(pr.url)}#${pr.number}"], end your turn; on resume: ff-pr merge`;
}

function git(d: PrDeps, args: string[]): Ran {
  return d.run('git', args);
}

/**
 * w5069: a warning, never a refusal, for each dynamic TextMesh Pro font asset the branch changes where the Unity editor's
 * runtime atlas growth is the only change (server/editorNoise.ts fontAtlasNoise: glyph, character, glyph-rect and
 * kerning tables, and the atlas texture's pixels). A worker's `git add -A` commits them: 27 of the game repo's 227 FF
 * Factory saves did, and 6d6488f046 cancelled PR #4137's CI (w5067). A person may change a font on purpose, so it only
 * names them, with the command that drops them. Compared against the merge base: what this branch adds, not the base's.
 */
export function atlasWarning(d: PrDeps, base: string): string[] {
  const mb = git(d, ['merge-base', 'HEAD', `origin/${base}`]).out.trim();
  if (!mb) return [];
  const changed = git(d, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=M', mb, 'HEAD', '--', '*.asset']).out.split('\0').filter(Boolean);
  const noise: string[] = [];
  for (const f of changed) {
    const now = git(d, ['show', `HEAD:${f}`]);
    if (now.code !== 0 || !mayBeDynamicFont(f, now.out)) continue;
    const was = git(d, ['show', `${mb}:${f}`]);
    if (was.code === 0 && fontAtlasNoise(was.out, now.out)) noise.push(f);
  }
  if (noise.length) {
    const q = (f: string) => `"${f.replace(/(["$`\\])/g, '\\$1')}"`;
    d.write(
      `ff-pr: warning: ${noise.length} dynamic TMP font atlas(es) changed only by the Unity editor growing them at runtime (w5069), probably not yours to commit:\n` +
        noise.map((f) => `  ${f}\n`).join('') +
        `  to drop them: git checkout origin/${base} -- ${noise.map(q).join(' ')} && git commit -m "drop editor font atlas noise", then ff-pr push again\n`,
    );
  }
  return noise;
}

function defaultBase(d: PrDeps): string {
  const r = git(d, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  return r.code === 0 && r.out.trim() ? r.out.trim().replace(/^origin\//, '') : 'main';
}

/**
 * w11720: an ffu merge of the base stopped on `files`: ffu's own script goes first (machine/ffuRemerge.ts). All settled: the
 * merge is committed and not pushed, since no one has compiled it yet; the next `ff-pr push` pushes it. Else the worker is
 * told only the files still in conflict. Always 1: the worker must act.
 */
function scriptFirst(d: PrDeps, a: { repo: string; pr?: number; branch: string; base: string; files: string[] }): number {
  const { files, base } = a;
  const r = remergeFiles(d, base, files);
  let merge: string | undefined;
  if (r.settled === 'all') {
    const c = git(d, ['commit', '--no-edit']);
    if (c.code === 0) merge = git(d, ['rev-parse', 'HEAD']).out.trim();
    else r.why = `git commit failed: ${(c.err || c.out).trim().split('\n').pop()}`;
  }
  if (merge) noteScriptMerge(d, merge);
  logConflict(d, { repo: a.repo, ...(a.pr ? { pr: a.pr } : {}), branch: a.branch, ...r, ...(merge ? { merge } : {}) });
  if (merge) {
    d.write(
      `ff-pr: merging origin/${base} conflicted in ${files.length} file(s), and tools/keep_sorted.py --remerge settled all of them; the merge is committed as ${merge.slice(0, 10)} and NOT pushed:\n${files.join('\n')}\n` +
        'next: read git show --remerge-diff, compile and run the tests the merge touches in your ffu slot, then ff-pr push again.\n',
    );
    return 1;
  }
  const settled = files.filter((f) => !r.left.includes(f));
  const did =
    r.settled === 'all'
      ? `; tools/keep_sorted.py --remerge settled every file, but ${r.why}`
      : r.settled === 'not-run'
        ? ` (tools/keep_sorted.py --remerge not run: ${r.why})`
        : `${settled.length ? `; tools/keep_sorted.py --remerge settled and staged ${settled.length} of ${files.length} file(s)` : '; tools/keep_sorted.py --remerge was run on each file and settled none whole'}${r.why ? ` (${r.why})` : ''}`;
  d.write(`ff-pr: merging origin/${base} stopped${did}${r.left.length ? `. Still in conflict in:\n${r.left.join('\n')}` : ''}\nResolve, compile and test the merge, commit, and run ff-pr push again.\n`);
  return 1;
}

export function push(d: PrDeps, o: Opts): number {
  const branch = git(d, ['branch', '--show-current']).out.trim();
  if (!branch) {
    d.write('ff-pr: not on a branch (detached HEAD)\n');
    return 1;
  }
  // The shell guard (server/guard.ts PROTECTED_BRANCH) never sees the push this script makes, so it refuses the same
  // ones: master/main take changes only through a pull request, and develop is retired (w1137).
  if (/^(?:master|main|develop)$/i.test(branch)) {
    d.write(`ff-pr: you are on ${branch}, which takes changes only through a pull request: commit on your own branch\n`);
    return 1;
  }
  const first = prView(d);
  // w5836: gh failing is not "this branch has no PR": say gh's words before anything is pushed.
  if (first.err && !NO_PR_FOR_BRANCH.test(first.err)) {
    d.write(`ff-pr: gh pr view failed, so nothing is pushed: ${first.err}\n`);
    return 1;
  }
  let pr = first.pr;
  const base = o.base ?? pr?.baseRefName ?? defaultBase(d);
  if (base === branch) {
    d.write(`ff-pr: the base (${base}) is the branch itself\n`);
    return 1;
  }
  const repo = pr ? repoOf(pr.url) : (originRepo(d) ?? '');
  const dirty = git(d, ['status', '--porcelain', '--untracked-files=no']).out.trim();
  if (dirty) d.write(`ff-pr: note: ${dirty.split('\n').length} changed file(s) not committed; they are not pushed\n`);
  // w7947 (lothsahn, 2026-12-03: "merge main only on conflict, no up-to-date rule, the main batch catches the rest"): a
  // pull_request run already tests the branch merged with the base as it is when the run starts, so merging the base in
  // only to stay current bought nothing and cost every open PR a whole CI run per merge to the base (66 of ffu's 85 PR
  // runs in 3 hours, w7942). The base comes in when it conflicts, which GitHub would refuse to merge, or on --merge-base.
  // w9702: FF Factory's CI queue merges the base into a held-back branch on GitHub when it admits its run ("Update branch"):
  // the remote branch is then ahead of this clone, and a plain push would be refused. Its commits come in first.
  const rf = git(d, ['fetch', '-q', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  if (rf.code === 0 && git(d, ['merge-base', '--is-ancestor', `origin/${branch}`, 'HEAD']).code === 1) {
    const m = git(d, ['merge', '--no-edit', `origin/${branch}`]);
    if (m.code !== 0) {
      const conflicts = git(d, ['diff', '--name-only', '--diff-filter=U']).out.trim();
      d.write(`ff-pr: origin/${branch} has commits this clone lacks (FF Factory's CI queue merges ${base} in on GitHub when it starts a held-back run); merging them stopped${conflicts ? ` on conflicts in:\n${conflicts}\n` : `: ${(m.err || m.out).trim()}\n`}Resolve, commit, and run ff-pr push again.\n`);
      return 1;
    }
    d.write(`ff-pr: merged origin/${branch}, which had commits this clone lacked (FF Factory's CI queue merges ${base} in when it starts a held-back run)\n`);
  }
  if (o.mergeBase !== 'never') {
    const f = git(d, ['fetch', '-q', 'origin', base]);
    if (f.code !== 0) {
      d.write(`ff-pr: git fetch origin ${base} failed: ${(f.err || f.out).trim()}\n`);
      return 1;
    }
  }
  // git merge-tree --write-tree (git 2.38+) answers 0 for a clean merge and 1 for a conflict and touches nothing; any
  // other answer (an older git) merges as before, and says so. No --quiet: it came in git 2.50, and 2.45 and 2.48 answer
  // 129 "unknown option" to it (measured, w7951), so every push would merge again.
  const tree = o.mergeBase === 'conflict' ? git(d, ['merge-tree', '--write-tree', 'HEAD', `origin/${base}`]) : null;
  const clean = tree?.code === 0;
  if (tree && tree.code !== 0 && tree.code !== 1) {
    d.write(`ff-pr: git merge-tree --write-tree answered ${tree.code} (a git older than 2.38?), so origin/${base} is merged in as before\n`);
  }
  if (clean) d.write(`ff-pr: origin/${base} merges cleanly, so it is not merged in (w7947: the PR's CI tests the merge with ${base}; --merge-base when the branch needs its new code)\n`);
  if (o.mergeBase === 'always' || (o.mergeBase === 'conflict' && !clean)) {
    const underway = mergeInProgress(d);
    const m = git(d, ['merge', '--no-edit', `origin/${base}`]);
    if (m.code !== 0 && !underway && isFfu(repo)) {
      const files = conflictedFiles(d);
      if (files.length) return scriptFirst(d, { repo, pr: pr?.state === 'OPEN' ? pr.number : undefined, branch, base, files });
    }
    if (m.code !== 0) {
      const conflicts = git(d, ['diff', '--name-only', '--diff-filter=U']).out.trim();
      d.write(`ff-pr: merging origin/${base} stopped${conflicts ? ` on conflicts in:\n${conflicts}\n` : `: ${(m.err || m.out).trim()}\n`}Resolve, commit, and run ff-pr push again.\n`);
      return 1;
    }
    const said = m.out.trim().split('\n').pop() ?? '';
    d.write(`ff-pr: merged origin/${base}: ${said || 'done'}\n`);
  }
  atlasWarning(d, base);
  const p = git(d, ['push', '-u', 'origin', `HEAD:refs/heads/${branch}`]);
  if (p.code !== 0) {
    d.write(`ff-pr: git push failed:\n${(p.err || p.out).trim()}\n`);
    return 1;
  }
  const sha = git(d, ['rev-parse', 'HEAD']).out.trim();
  let opened = false;
  if (!pr || pr.state !== 'OPEN') {
    if (pr && pr.state === 'MERGED') {
      d.write(`ff-pr: ${pr.url} is already merged; open a new PR for these commits (--title/--body-file)\n`);
      if (!o.title) return 1;
    }
    if (!o.title || !o.bodyFile) {
      d.write(`ff-pr: pushed ${branch} at ${sha.slice(0, 10)}; it has no open PR: run ff-pr push --title <t> --body-file <f> to open one\n`);
      return 1;
    }
    if (!fs.existsSync(o.bodyFile)) {
      d.write(`ff-pr: no body file at ${o.bodyFile}\n`);
      return 1;
    }
    const c = d.run('gh', ['pr', 'create', '--base', base, '--head', branch, '--title', o.title, '--body-file', o.bodyFile, ...(o.draft ? ['--draft'] : [])]);
    if (c.code !== 0) {
      d.write(`ff-pr: gh pr create failed:\n${(c.err || c.out).trim()}\n`);
      return 1;
    }
    pr = undefined;
    opened = true;
  }
  // w907: the push must show as the PR's head, and the PR must not conflict, before a CI wait means anything. GitHub
  // takes a few seconds to move the head and work out mergeable (UNKNOWN until then).
  let viewErr: string | undefined;
  for (let i = 0; i < 12; i++) {
    ({ pr, err: viewErr } = prView(d));
    if (pr && pr.headRefOid === sha && pr.mergeable !== 'UNKNOWN') break;
    d.sleep(5_000);
  }
  if (!pr) {
    d.write(`ff-pr: pushed, but gh pr view finds no PR for this branch: ${viewErr ?? 'no answer'}\n`);
    return 1;
  }
  // w11746: the portal reads this line to know the PR as this worker's own (server/store.ts prCreateResults).
  if (opened) d.write(`ff-pr: opened ${pr.url}\n`);
  if (pr.headRefOid !== sha) {
    d.write(`ff-pr: the push did not land: ${pr.url} is at ${pr.headRefOid.slice(0, 10)}, HEAD is ${sha.slice(0, 10)} (w907)\n`);
    return 1;
  }
  const scripted = isFfu(repo) ? takeScriptMerge(d) : undefined;
  if (scripted) logConflict(d, { repo, pr: pr.number, branch, settled: 'pushed', merge: scripted, head: sha });
  if (pr.mergeable === 'CONFLICTING') {
    d.write(`ff-pr: ${pr.url} conflicts with ${pr.baseRefName}: merge origin/${pr.baseRefName} in, resolve, and run ff-pr push again\n`);
    return 1;
  }
  evidenceWarning(d, pr);
  const skip = prSkipsCi(d, pr);
  const next = skip.skips ? `${noCiLine(pr, skip.why)}\nnext: ff-pr merge (no CI to wait for)` : waitLine(pr, sha);
  d.write(`ff-pr: ${pr.url} head ${sha} (${pr.mergeable.toLowerCase()}), base ${pr.baseRefName}\n${next}\n`);
  return 0;
}

/**
 * One Evidence check. w4926: when what is wrong is that this machine's ff-agents is a release behind (w4873's version bump
 * was refused at 1.34.382 against 1.34.383, and passed after a hand-run plugin update), ff-pr updates the plugin, finds the
 * newest pr_evidence.py again and runs it once more, instead of refusing for a reason no PR edit fixes. Any other refusal,
 * a failed update, or a second run's verdict stands as it is.
 */
function runEvidence(d: PrDeps, script: string, repo: string, pr: number): { r: Ran; v: ReturnType<typeof evidenceVerdict> } {
  const once = (s: string) => {
    const r = d.run(d.python ?? evidencePython(), evidenceArgs(s, repo, pr));
    return { r, v: evidenceVerdict(r.code, r.out, r.err) };
  };
  const first = once(script);
  const stale = first.v.ok ? null : STALE_EVIDENCE.exec(`${first.r.out}\n${first.r.err}`);
  if (!stale || !d.updatePlugin) return first;
  d.write(`ff-pr: this machine's pr_evidence.py is ff-agents ${stale[1]}, but ${stale[2]} is released: updating the plugin and checking again\n`);
  const failed = d.updatePlugin();
  if (failed) {
    d.write(`ff-pr: the plugin update failed: ${failed}\n`);
    return first;
  }
  return once(d.evidenceScript?.() ?? script);
}

/**
 * w4498: after a push, the Evidence check the merge will run, as a warning only: a description that fails it is fixed now,
 * not found after green CI (FinalFactory #3748 and #3760 had no Evidence section, each refused only at the merge).
 */
function evidenceWarning(d: PrDeps, pr: Pr): void {
  const repo = repoOf(pr.url);
  if (!evidenceGated(repo)) return;
  const script = d.evidenceScript?.();
  if (!script) return;
  const { r, v } = runEvidence(d, script, repo, pr.number);
  if (v.ok) return;
  d.write(
    `ff-pr: WARNING: ${evidenceRefusal(repo, pr.number, r.code, v)}\n` +
      `ff-pr merge and merge on green refuse it until it passes: give its description a "## Evidence" section (a "Kind:" line, Kind: other for tooling, tests or automation code; a claims table, | Claim | Basis |, each row MEASURED or SOURCED; a "Not verified:" line) with gh pr edit ${pr.number} --body-file <f>.\n`,
  );
}

function prAndCi(d: PrDeps, o: Opts): { pr: Pr; v: CiVerdict; runs: WorkflowRun[] } | number {
  const { pr, err } = prView(d, o.pr);
  if (!pr) {
    d.write(`ff-pr: no PR ${o.pr ? o.pr : 'for this branch'}: gh pr view failed: ${err ?? 'no answer'}\n`);
    return 1;
  }
  const runs = headRuns(d, pr.headRefOid, repoOf(pr.url));
  if (typeof runs === 'string') {
    d.write(`ff-pr: ${pr.url}: could not read its CI: ${runs}\n`);
    return 1;
  }
  const v = ciVerdict(runs);
  if (pr.state === 'OPEN' && runs.some((r) => r.unindexed)) {
    const missing = workflowsWithoutRun(d, pr, runs);
    if (missing.length) return { pr, runs, v: { ...v, state: v.state === 'red' ? 'red' : 'pending', pending: [...v.pending, ...missing] } };
  }
  return { pr, v, runs };
}

export function status(d: PrDeps, o: Opts): number {
  const got = prAndCi(d, o);
  if (typeof got === 'number') return got;
  const { pr, v } = got;
  const skip = v.state === 'none' ? prSkipsCi(d, pr) : undefined;
  d.write(`ff-pr: ${pr.url} ${pr.state.toLowerCase()}, head ${pr.headRefOid.slice(0, 10)}, ${pr.mergeable.toLowerCase()}, base ${pr.baseRefName}\n${skip?.skips ? noCiLine(pr, skip.why) : ciLine(v)}\n`);
  return v.state === 'green' || skip?.skips ? 0 : v.state === 'red' ? 1 : 3;
}

/**
 * w3088: a gated repository's pull request merges only when `pr_evidence.py --repo <repo> --pr <n>` exits 0. A FAIL, a
 * usage error, a gh failure or no script refuses, naming the failing lines; a pull request the script does not cover
 * (no game code or assets) passes there by itself.
 */
function evidencePasses(d: PrDeps, pr: Pr): boolean {
  const repo = repoOf(pr.url);
  if (!evidenceGated(repo)) return true;
  const script = d.evidenceScript?.();
  if (!script) {
    d.write(`ff-pr: not merged: ${noScriptRefusal(repo, pr.number)}\n`);
    return false;
  }
  const { r, v } = runEvidence(d, script, repo, pr.number);
  if (v.ok) {
    d.write(`ff-pr: Evidence: ${v.lines[0]}\n`);
    return true;
  }
  d.write(`ff-pr: not merged: ${pr.url}: ${evidenceRefusal(repo, pr.number, r.code, v)}\nFix the evidence or the claim (gh pr edit ${pr.number} --body-file <f>), then ff-pr merge again.\n`);
  return false;
}

/**
 * w5549 (the w5451 audit, item 17): ff-pr merge merges the worker's own pull request, the one of the branch it has checked
 * out, as merge on green does (server/mergeOwner.ts). A head in another repository (a fork) is refused, and so is a --pr
 * whose head branch is not the checkout's: the refusal names both. A careless `--pr <n>` with another worker's number is
 * caught here; this runs in the worker's own shell, so it is no wall against a worker that means harm (merge on green is).
 */
function notOwnPr(d: PrDeps, o: Opts, pr: Pr): string | undefined {
  if (pr.isCrossRepository === true) return `its head ${pr.headRefName ?? ''} is a branch of another repository (a fork), not of ${repoOf(pr.url)}`;
  if (!o.pr || !pr.headRefName) return undefined;
  const mine = git(d, ['branch', '--show-current']).out.trim();
  if (mine && mine === pr.headRefName) return undefined;
  return `its head branch is ${pr.headRefName}, and this checkout is on ${mine || 'no branch'}`;
}

/** w11691: what the logs of the newest red runs say failed (shared/ciVerdict.ts), or nothing when they cannot be read. */
function redLines(d: PrDeps, pr: Pr, v: CiVerdict): string[] {
  const runs = v.red.flatMap((l) => /, run (\d+)\)$/.exec(l)?.[1] ?? []).slice(0, 3);
  return capLines(runs.flatMap((id) => verdictLines(d.run('gh', ['run', 'view', id, '-R', repoOf(pr.url), '--log-failed']).out)));
}

/** w11793: whether the portal's game review holds this pull request for a reviewer; it has then said so. */
function heldByGameReview(d: PrDeps, pr: Pr): boolean {
  const repo = repoOf(pr.url);
  if (!d.clashPortal || !asksGameReview(repo, d.env ?? {})) return false;
  let got: Partial<GameMergeAnswer> | Error;
  try {
    got = d.clashPortal({ op: GAME_REVIEW_OP, repo, pr: pr.number }) as Partial<GameMergeAnswer>;
  } catch (e) {
    got = e as Error;
  }
  const g = gameGate(`${repo}#${pr.number}`, got);
  if (g.refusal || g.note) d.write(`ff-pr: ${g.refusal ?? g.note}\n`);
  return !!g.refusal;
}

export function merge(d: PrDeps, o: Opts): number {
  const got = prAndCi(d, o);
  if (typeof got === 'number') return got;
  const { pr, v } = got;
  const notOwn = pr.state === 'OPEN' ? notOwnPr(d, o, pr) : undefined;
  if (notOwn) {
    d.write(`ff-pr: not merged: ${pr.url} is not this branch's pull request: ${notOwn}. ff-pr merge merges only your own (w5549): run it in the checkout of the branch you pushed.\n`);
    return 1;
  }
  if (pr.state === 'MERGED') {
    d.write(`ff-pr: ${pr.url} is already merged\n`);
    return 0;
  }
  if (pr.state !== 'OPEN') {
    d.write(`ff-pr: ${pr.url} is ${pr.state.toLowerCase()}\n`);
    return 1;
  }
  // w5017: no workflow run at all, and none will come because every changed file is under the workflows' path filters
  // (an ffu docs/ PR): the head check below (--match-head-commit) is the gate. A run that exists, red or running, never
  // takes this way.
  const skip = v.state === 'none' ? prSkipsCi(d, pr) : undefined;
  if (skip?.skips) d.write(`ff-pr: ${noCiLine(pr, skip.why)}; merging on the head check\n`);
  else if (v.state !== 'green') {
    const said = v.state === 'red' ? redLines(d, pr, v) : [];
    d.write(`ff-pr: not merged: ${pr.url} ${ciLine(v)}${skip ? ` (CI is expected: ${skip.why})` : ''}\n${v.state === 'red' ? `${said.map((l) => `  ${l}\n`).join('')}Read a red run with gh run view <run> --log-failed, fix, and ff-pr push.\n` : `${waitLine(pr, pr.headRefOid)}\n`}`);
    return v.state === 'red' ? 1 : 3;
  }
  if (!evidencePasses(d, pr)) return 1;
  if (heldByGameReview(d, pr)) return 1;
  if (v.state === 'green' && heldBeforeMerge(d, { repo: repoOf(pr.url), number: pr.number, head: pr.headRefOid, headRef: pr.headRefName, base: pr.baseRefName }, got.runs)) return 3;
  const m = d.run('gh', ['pr', 'merge', String(pr.number), '--merge', '--match-head-commit', pr.headRefOid]);
  if (m.code !== 0) {
    // w1867: a 502 from GitHub can come back on a merge it made ("Merge already in progress" on the retry, the PR page
    // OPEN for minutes after): the base holding the head is the answer, not the error.
    const landed =
      git(d, ['fetch', '-q', 'origin', pr.baseRefName]).code === 0 &&
      git(d, ['merge-base', '--is-ancestor', pr.headRefOid, `origin/${pr.baseRefName}`]).code === 0;
    if (landed) {
      d.write(`ff-pr: ${pr.url} merged at head ${pr.headRefOid.slice(0, 10)}: origin/${pr.baseRefName} holds it, though gh pr merge answered:\n${(m.err || m.out).trim()}\n(GitHub's PR page may show it open for a few minutes.)\n`);
      return 0;
    }
    d.write(`ff-pr: gh pr merge refused:\n${(m.err || m.out).trim()}\n`);
    return 1;
  }
  const after = prView(d, String(pr.number)).pr;
  d.write(`ff-pr: ${pr.url} ${after?.state === 'MERGED' ? 'merged' : `merge asked (state ${after?.state ?? 'unknown'})`} at head ${pr.headRefOid.slice(0, 10)}\n`);
  return 0;
}

/**
 * w5430: the worker environment's gh check, before anything is pushed. A worker whose gh cannot authenticate (the Low
 * fence's APPDATA move hid the machine's gh login: "You are not logged into any GitHub hosts") used to push its branch and
 * then fail at gh pr create. Answers the loud refusal, or undefined when gh is logged in. A run with GitHub Apps
 * (FF_GH_APP_NAMES) is left out: its gh token comes per repository (machine/ghApp.ts). gh's token lines are never repeated.
 */
export function ghAuthProblem(d: PrDeps, env: NodeJS.ProcessEnv = d.env ?? {}): string | undefined {
  if (env.FF_GH_APP_NAMES) return undefined;
  const r = d.run('gh', ['auth', 'status', '--hostname', 'github.com']);
  if (r.code === 0) return undefined;
  const said = `${r.out}\n${r.err}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/token/i.test(l))
    .slice(0, 2)
    .join(' / ');
  return (
    `ff-pr: gh cannot authenticate to github.com, so nothing is pushed or opened (gh auth status exited ${r.code}${said ? `: ${said.slice(0, 300)}` : ''}).\n` +
    `gh reads GH_TOKEN, else GH_CONFIG_DIR (${env.GH_CONFIG_DIR || 'unset'}), else %APPDATA%\\GitHub CLI (APPDATA ${env.APPDATA || 'unset'}). ` +
    'A Low-integrity sandbox worker gets GH_CONFIG_DIR from its daemon (w5430); without it this is an FF Factory fault to report to your orchestrator. Never copy a token into the environment.\n'
  );
}

export function prMain(argv: string[], d: PrDeps): number {
  const a = parseArgs(argv);
  if (typeof a === 'string') {
    d.write(`ff-pr: ${a}\n${USAGE}`);
    return 2;
  }
  // w6038: ff-pr's own git runs FF Factory's hooks, not the ffu slot's, so it checks the slot's holder and branch itself.
  const slot = a.cmd !== 'status' && d.cwd ? slotWriteRefusal(d.cwd, d.env?.FF_SESSION_ID, `ff-pr ${a.cmd}`) : undefined;
  if (slot) {
    d.write(`${slot}\n`);
    return 1;
  }
  const auth = ghAuthProblem(d);
  if (auth) {
    d.write(auth);
    return 1;
  }
  return a.cmd === 'push' ? push(d, a.o) : a.cmd === 'status' ? status(d, a.o) : merge(d, a.o);
}

export const realPrDeps: PrDeps = {
  run: (cmd, args, o) => {
    // gh goes through machine/ghApp.ts's gh shim on every OS (Node finds gh.exe itself on Windows, past the shim's .cmd): a
    // GitHub App's token on a repository the app is installed on (w1519), and the fleet's GitHub throttle (w9813), in the
    // merge lane for `ff-pr merge` (prMainLane).
    if (cmd === 'gh') {
      const r = spawnSync(process.execPath, [...process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), GH_SHIM_SCRIPT, 'gh', ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 15 * 60_000 });
      return { code: r.status ?? (r.error ? 127 : 1), out: r.stdout ?? '', err: r.stderr ?? (r.error ? r.error.message : '') };
    }
    // w5541: git runs no program the checkout's own config names (server/safeGit.ts).
    const f: { args: string[]; env?: NodeJS.ProcessEnv; refused?: string; launch?: GitLaunch } = isGit(cmd) ? gitFenceSync(args, {}) : { args };
    if (f.refused !== undefined) return { code: REFUSED_EXIT, out: '', err: refusedStderr(f.refused) };
    const g = isGit(cmd) ? gitStart(f, f.args, cmd) : { cmd, args: f.args };
    const r = spawnSync(g.cmd, g.args, { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 10 * 60_000, ...(o?.cwd ? { cwd: o.cwd } : {}), ...(f.env ? { env: f.env } : {}) });
    return { code: r.status ?? (r.error ? 127 : 1), out: r.stdout ?? '', err: r.stderr ?? (r.error ? r.error.message : '') };
  },
  write: (s) => void process.stdout.write(s),
  sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  evidenceScript: () => findLocalPrEvidence(),
  updatePlugin: () => updateEvidencePlugin(process.env, process.platform, pluginClaude(process.env)),
  clashPortal: daemonClashPortal(),
  env: process.env,
  cwd: process.cwd(),
};

/**
 * w7004 step 7: the claude ff-pr's plugin update runs: the one the daemon's agents run (FF_AGENT_CLAUDE, which the daemon sets
 * from its own choice, so daemon.json pinnedClaude 'off' reaches here), else the pinned one, else undefined (the PATH's).
 */
export function pluginClaude(env: NodeJS.ProcessEnv, pinned: () => string | undefined = () => pinnedClaude()): string | undefined {
  return env.FF_AGENT_CLAUDE || pinned();
}

/** Write the ff-pr shims (sh for Git Bash and macOS/Linux, .cmd for PowerShell) into the agents' bin folder. */
export function installPrShim(bin: string, node = process.execPath, nodeArgs = process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), script = import.meta.filename): void {
  const fwd = (p: string) => p.replace(/\\/g, '/');
  const q = (s: string) => `"${s.replace(/(["$`\\])/g, '\\$1')}"`;
  fs.mkdirSync(bin, { recursive: true });
  const sh = path.join(bin, 'ff-pr');
  fs.writeFileSync(`${sh}.tmp`, `#!/bin/sh\n# FF Factory: a worker's pull request routine (machine/prFlow.ts). Written by the machine daemon at start.\nexec ${[fwd(node), ...nodeArgs, fwd(script)].map(q).join(' ')} "$@"\n`);
  fs.chmodSync(`${sh}.tmp`, 0o755);
  fs.renameSync(`${sh}.tmp`, sh);
  fs.writeFileSync(`${sh}.cmd`, `@echo off\r\nrem FF Factory: a worker's pull request routine (machine/prFlow.ts).\r\n${[node, ...nodeArgs, script].map((s) => `"${s}"`).join(' ')} %*\r\n`);
}

/** machine/ghApp.ts beside this file: ff-pr's gh calls run through it (realPrDeps.run). */
const GH_SHIM_SCRIPT = path.join(path.dirname(import.meta.filename), 'ghApp.ts');

/**
 * w9813: the throttle lane ff-pr's gh calls take: `ff-pr merge`'s (its CI reads and the merge) the merge lane, which goes
 * ahead of every worker's reads, so a merge is never refused because workers are reading run history; else the shim's own.
 */
export const prMainLane = (argv: readonly string[]) => (argv[0] === 'merge' ? 'merge' : undefined);

// Run when started directly (the ff-pr shim).
if (isMainModule(import.meta.filename)) {
  const lane = prMainLane(process.argv.slice(2));
  if (lane) process.env.FF_GH_LANE = lane;
  try {
    process.exit(prMain(process.argv.slice(2), realPrDeps));
  } catch (e) {
    process.stderr.write(`ff-pr: ${(e as Error).message}\n`);
    process.exit(2);
  }
}

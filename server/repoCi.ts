// w9701: what FF Factory knows of each game repo's CI, per repo, so a trunk-red hold and a mass merge (server/trunkHold.ts,
// server/trunkWatch.ts) work the same on Final-Factory/ffu (main) and Final-Factory/FinalFactory (FF1, master), and the
// shared CI priority queue (w9702) reads and cancels runs through the same few calls instead of its own.
//
// Everything here reads GitHub Actions through gh (`gh api`), with the token the caller's Runner carries: a fine-grained
// token reads Actions runs, jobs and logs and cancels or dispatches runs, but not check runs (docs/vault.md 13).
import type { Runner } from './githubTokens.ts';

/** One repo's CI, as the trunk hold and a mass merge see it. */
export interface RepoCi {
  /** "owner/repo". */
  repo: string;
  /** The trunk branch: main (ffu), master (FF1). */
  trunk: string;
  /** The workflow file whose pull request runs are the merge gate ("ci.yml", "main.yml"). */
  gateWorkflow: string;
  /** The gate job's name in that workflow ("gate", "Test in editmode"). */
  gateJob: RegExp;
  /**
   * The gate job's step a build break fails in: ffu's test build with clippy inside it; FF1's one step that compiles and
   * tests, where only a log with a compile error (`error CS…`) counts as a build break.
   */
  buildStep: RegExp;
  /** Which compiler's errors the log carries. */
  lang: 'rust' | 'csharp';
  /**
   * Whether the gate workflow's own runs on the trunk (a push) run the same gate job, so a trunk run that fails in the build
   * with an error is a break by itself (FF1: main.yml runs "Test in editmode" on every push to master). ffu's trunk runs
   * are the hourly batch, other jobs: its breaks are read from the pull request runs only.
   */
  trunkGate: boolean;
  /** The workflows whose trunk runs a mass merge coalesces (cancelled while it merges, one check once it ends). */
  trunkRuns: string[];
  /** The one trunk check FF Factory dispatches when a mass merge has merged (workflow_dispatch on the trunk). */
  trunkCheck: { workflow: string; fields?: Record<string, string> };
  /** The trunk workflow runs whose success says the trunk builds again (a later green clears a trunk-red hold). */
  trunkGreen: string[];
  /**
   * The job and step of a trunk run of `workflow` that build and lint it: when that step passed in every such job, the trunk
   * builds, whatever its tests did. ffu's main batch failed its GPU test legs all night on 2026-12-17 after it built again
   * (runs 50193127349, 50206171555), and mainhash.yml runs no clippy: neither says a clippy break is fixed (w9701).
   */
  trunkBuild: { workflow: string; job: RegExp; step: RegExp };
  /**
   * w9702: the CI priority queue (server/ciQueue.ts). `mode` 'on' holds PR gate runs back past the free runners, 'dry'
   * only works out and logs what it would do, 'off' does nothing. `labels`: the runner labels the gate's jobs ask for (a
   * runner with all of them can take one); `jobs`: the jobs a gate run queues on them (FF1's PR run queues several).
   */
  queue: {
    mode: 'on' | 'dry' | 'off';
    labels: string[];
    jobs: number;
    /** w10518: runners kept from pull requests by a runner group, used until (or when) GitHub's own list cannot be read. */
    reserved?: string[];
  };
  /**
   * w10154: before merge-on-green merges a PR, check whether the trunk moved in overlapping src/ crates since the PR's
   * green gate run started; if so, update the branch and wait for the fast incremental recheck instead of merging stale.
   */
  freshBeforeMerge?: boolean;
  /**
   * w11793: functional changes to this repository's game wait for a reviewer (server/gameReview.ts). `mode` and `exempt` are
   * the defaults under live config `gameReview`; `notGame`: the paths that are tests, tooling or docs. Any other is the game.
   */
  gameReview?: { mode: 'off' | 'warn' | 'on'; exempt?: Record<string, boolean>; notGame: readonly RegExp[] };
}

export const REPO_CI: readonly RepoCi[] = [
  {
    repo: 'Final-Factory/ffu',
    trunk: 'main',
    gateWorkflow: 'ci.yml',
    gateJob: /^gate$/,
    buildStep: /^the test build, clippy inside it/,
    lang: 'rust',
    trunkGate: false,
    // ci.yml is main's batch (batch.yml dispatches it at most hourly), mainhash.yml runs on every push, culprit.yml bisects a
    // red batch and reverts: none of them should judge a half-merged main.
    trunkRuns: ['ci.yml', 'mainhash.yml', 'culprit.yml'],
    trunkCheck: { workflow: 'ci.yml' },
    trunkGreen: ['ci.yml'],
    // check (Linux) and check (Windows): the whole workspace's test build with clippy-driver as its rustc wrapper (w7943).
    trunkBuild: { workflow: 'ci.yml', job: /^check \(/, step: /cargo test .*--no-run/ },
    // The gate job runs on `runs-on: ffu`: any runner labelled ffu, Linux or Windows (ci.yml's gate).
    // ffu-beast-3 is main's alone (runner group ffu-main-reserved; ffu's docs/ci-runners.md).
    queue: { mode: 'on', labels: ['ffu'], jobs: 1, reserved: ['ffu-beast-3'] },
    freshBeforeMerge: true,
  },
  {
    repo: 'Final-Factory/FinalFactory',
    trunk: 'master',
    gateWorkflow: 'main.yml',
    gateJob: /^Test in editmode$/,
    buildStep: /^Activate Unity and run tests$/,
    lang: 'csharp',
    trunkGate: true,
    trunkRuns: ['main.yml', 'master-batch.yml'],
    trunkCheck: { workflow: 'main.yml' },
    trunkGreen: ['main.yml'],
    trunkBuild: { workflow: 'main.yml', job: /^Test in editmode$/, step: /^Activate Unity and run tests$/ },
    // Every job of main.yml runs on ffgithubrunners. 'dry' until the queue has run on ffu (lothsahn: "Turn it on for ffu
    // first if that's safer, then for FF1").
    // w9702: a PR's main.yml starts 4 jobs at once; 2 end within a minute, Nightly e2e ledger in 3-5 min, Test in editmode in
    // 11-16 min (measured on 5 PR runs, 2026-12-18): about 18 runner-minutes over a 13-minute run, so 2 runners a run.
    queue: { mode: 'on', labels: ['ffgithubrunners'], jobs: 2 },
    // Desync fixes are exempt by the orchestrators' reading of the earlier intake rule: `desync: false` here, or in live
    // config gameReview, holds them too.
    gameReview: {
      mode: 'warn',
      exempt: { desync: true },
      notGame: [
        /^Assets\/Tests(?:Slow)?(?:\/|$)/,
        /\/(?:Tests|PlayModeTests|EditModeTests|Editor)(?:\/|$)/,
        /^(?:docs|Documentation|specs|scripts|Tools|cicd|deploy|ValidationScenarios|\.github|\.claude|\.codex|\.specify|\.vscode)(?:\/|$)/,
        // Files at the root: notes, scripts and git's own settings.
        /^[^/]+\.(?:md|txt|sh|py|ps1|yml|yaml|toml)$/,
        /^\.(?:git\w*|editorconfig|dockerignore)$/,
      ],
    },
  },
];

/** The CI of `repo` ("owner/repo", any case), or undefined for a repo FF Factory holds nothing in. */
export function repoCi(repo: string | undefined): RepoCi | undefined {
  const r = (repo ?? '').trim().toLowerCase();
  return REPO_CI.find((c) => c.repo.toLowerCase() === r);
}

/** A workflow run as the Actions API lists it (the fields used here). */
export interface ActionsRun {
  /** w11800: set by the trunk watch, not GitHub: the run's Linux graphics card tests did not run. */
  gpuNote?: string;
  id: number;
  name?: string;
  path?: string;
  event?: string;
  status?: string;
  conclusion?: string | null;
  head_branch?: string;
  head_sha?: string;
  created_at?: string;
  run_attempt?: number;
  pull_requests?: { number: number }[];
}

export interface ActionsJob {
  id: number;
  name?: string;
  status?: string;
  labels?: string[];
  runner_name?: string | null;
  run_id?: number;
  conclusion?: string | null;
  steps?: { name?: string; status?: string; conclusion?: string | null }[];
}

/** Statuses of a run that has not finished: queued and waiting ones hold no runner yet. */
export const NOT_DONE = ['queued', 'waiting', 'pending', 'requested', 'in_progress'];

/** The workflow file of a run ("ci.yml" of ".github/workflows/ci.yml"). */
export function workflowOf(r: Pick<ActionsRun, 'path'>): string {
  return (r.path ?? '').split('/').pop() ?? '';
}

/** The pull request number of a pull_request run, or undefined (a fork's run lists none). */
export function prOfRun(r: ActionsRun): number | undefined {
  return r.pull_requests?.[0]?.number;
}

export async function ghJson<T>(gh: Runner, args: string[]): Promise<T> {
  const r = await gh('gh', ['api', ...args]);
  if (r.code !== 0) throw new Error(`gh api ${args[args.length - 1]}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return JSON.parse(r.stdout) as T;
}

/** Runs of `workflow` in the repo, newest first (one page: `per_page` at most 100). */
export async function listRuns(gh: Runner, c: RepoCi, workflow: string, q: { event?: string; status?: string; branch?: string; head_sha?: string; created?: string; per_page?: number } = {}): Promise<ActionsRun[]> {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ per_page: 100, ...q })) if (v !== undefined) p.set(k, String(v));
  const body = await ghJson<{ workflow_runs?: ActionsRun[] }>(gh, ['-X', 'GET', `repos/${c.repo}/actions/workflows/${workflow}/runs?${p}`]);
  return body.workflow_runs ?? [];
}

/** The repo's runs that have not finished, every workflow (queued, waiting and in progress). */
export async function unfinishedRuns(gh: Runner, c: RepoCi): Promise<ActionsRun[]> {
  const out: ActionsRun[] = [];
  for (const status of ['queued', 'waiting', 'pending', 'requested', 'in_progress']) {
    const body = await ghJson<{ workflow_runs?: ActionsRun[] }>(gh, ['-X', 'GET', `repos/${c.repo}/actions/runs?status=${status}&per_page=100`]);
    out.push(...(body.workflow_runs ?? []));
  }
  return [...new Map(out.map((r) => [r.id, r])).values()];
}

/** Whether a trunk run's jobs built and linted the trunk (RepoCi.trunkBuild): the step passed in each such job, at least one. */
export function builtIn(c: RepoCi, jobs: readonly ActionsJob[]): boolean {
  const js = jobs.filter((j) => c.trunkBuild.job.test(j.name ?? ''));
  return js.length > 0 && js.every((j) => j.steps?.some((st) => c.trunkBuild.step.test(st.name ?? '') && st.conclusion === 'success'));
}

export async function runJobs(gh: Runner, c: Pick<RepoCi, 'repo'>, run: number): Promise<ActionsJob[]> {
  return (await ghJson<{ jobs?: ActionsJob[] }>(gh, [`repos/${c.repo}/actions/runs/${run}/jobs?per_page=100`])).jobs ?? [];
}

/** w10270: one run as it is now. */
export async function runOf(gh: Runner, c: RepoCi, run: number): Promise<ActionsRun> {
  return ghJson<ActionsRun>(gh, [`repos/${c.repo}/actions/runs/${run}`]);
}

/** w10845: the runs of one commit, finished ones too. */
export async function runsOfHead(gh: Runner, c: RepoCi, head: string): Promise<ActionsRun[]> {
  return (await ghJson<{ workflow_runs?: ActionsRun[] }>(gh, ['-X', 'GET', `repos/${c.repo}/actions/runs?head_sha=${head}&per_page=30`])).workflow_runs ?? [];
}

/** A job's whole log (plain text; gh refuses its escape sequences unless told they are fine). */
export async function jobLog(gh: Runner, c: Pick<RepoCi, 'repo'>, job: number): Promise<string> {
  const r = await gh('gh', ['api', '--allow-escape-sequences', `repos/${c.repo}/actions/jobs/${job}/logs`]);
  if (r.code !== 0) throw new Error(`the log of job ${job}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return r.stdout;
}

/** Cancel a run (one that already finished answers 409: no harm). */
export async function cancelRun(gh: Runner, c: RepoCi, run: number): Promise<boolean> {
  const r = await gh('gh', ['api', '-X', 'POST', `repos/${c.repo}/actions/runs/${run}/cancel`]);
  return r.code === 0;
}

/** Dispatch `workflow` on `ref` (the trunk check after a mass merge). */
export async function dispatch(gh: Runner, c: RepoCi, workflow: string, ref: string, fields: Record<string, string> = {}): Promise<void> {
  const args = ['api', '-X', 'POST', `repos/${c.repo}/actions/workflows/${workflow}/dispatches`, '-f', `ref=${ref}`];
  for (const [k, v] of Object.entries(fields)) args.push('-f', `inputs[${k}]=${v}`);
  const r = await gh('gh', args);
  if (r.code !== 0) throw new Error(`dispatch ${workflow} on ${ref}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
}

/** The files a pull request changes, its labels, title and branch (for a fix's bypass). */
export async function prFacts(gh: Runner, c: RepoCi, pr: number): Promise<{ files: string[]; labels: string[]; title: string; body?: string; head?: string; branch?: string }> {
  const r = await gh('gh', ['pr', 'view', String(pr), '-R', c.repo, '--json', 'files,labels,title,body,headRefOid,headRefName']);
  if (r.code !== 0) throw new Error(`gh pr view ${pr}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  const j = JSON.parse(r.stdout) as { files?: { path: string }[]; labels?: { name: string }[]; title?: string; body?: string; headRefOid?: string; headRefName?: string };
  return {
    files: (j.files ?? []).map((f) => f.path),
    labels: (j.labels ?? []).map((l) => l.name),
    title: j.title ?? '',
    ...(j.body ? { body: j.body } : {}),
    ...(j.headRefOid ? { head: j.headRefOid } : {}),
    ...(j.headRefName ? { branch: j.headRefName } : {}),
  };
}

/** The files changed between two commits (`base...head`; GitHub lists at most 300). */
export async function changedFiles(gh: Runner, c: RepoCi, base: string, head: string): Promise<string[]> {
  const j = await ghJson<{ files?: { filename: string }[] }>(gh, [`repos/${c.repo}/compare/${base}...${head}`, '--jq', '{files: [.files[] | {filename}]}']);
  return (j.files ?? []).map((f) => f.filename);
}

/** The trunk's tip commit. */
export async function trunkTip(gh: Runner, c: RepoCi): Promise<string> {
  const j = await ghJson<{ sha?: string }>(gh, [`repos/${c.repo}/commits/${c.trunk}`, '--jq', '{sha: .sha}']);
  if (!j.sha) throw new Error(`no tip for ${c.repo}@${c.trunk}`);
  return j.sha;
}

/** w9702: a self-hosted runner as the organization's list gives it. */
export interface ActionsRunner {
  name: string;
  status?: string;
  busy?: boolean;
  labels: string[];
  /** w10518: in a runner group only selected workflows at a fixed ref may use (main's ci.yml): no pull request's job runs on it. */
  reserved?: boolean;
}

/** w9702: the organization's self-hosted runners (every page). */
export async function orgRunners(gh: Runner, org: string): Promise<ActionsRunner[]> {
  const out: ActionsRunner[] = [];
  for (let page = 1; page <= 5; page++) {
    const j = await ghJson<{ total_count?: number; runners?: { name: string; status?: string; busy?: boolean; labels?: { name: string }[] }[] }>(gh, ['-X', 'GET', `orgs/${org}/actions/runners?per_page=100&page=${page}`]);
    for (const r of j.runners ?? []) out.push({ name: r.name, status: r.status, busy: r.busy, labels: (r.labels ?? []).map((l) => l.name) });
    if ((j.runners ?? []).length < 100) break;
  }
  return out;
}

/**
 * w10518: the names of the runners in the organization's runner groups restricted to selected workflows. GitHub pins a
 * selected workflow to a branch, tag or commit and a pull request's run has the ref refs/pull/<n>/merge, so such a runner
 * (ffu-beast-3 in ffu-main-reserved) never takes a PR gate, though it carries the gate's labels and lists as online and
 * idle. Throws when GitHub refuses the read (it needs the organization's self-hosted runners permission).
 */
export async function reservedRunners(gh: Runner, org: string): Promise<string[]> {
  const j = await ghJson<{ runner_groups?: { id: number; restricted_to_workflows?: boolean }[] }>(gh, ['-X', 'GET', `orgs/${org}/actions/runner-groups?per_page=100`]);
  const out: string[] = [];
  for (const g of (j.runner_groups ?? []).filter((x) => x.restricted_to_workflows)) {
    const r = await ghJson<{ runners?: { name: string }[] }>(gh, ['-X', 'GET', `orgs/${org}/actions/runner-groups/${g.id}/runners?per_page=100`]);
    out.push(...(r.runners ?? []).map((x) => x.name));
  }
  return out;
}

/** w9702: re-run a finished run, every job (a cancelled gate run held back by the queue). */
export async function rerunRun(gh: Runner, c: RepoCi, run: number): Promise<void> {
  const r = await gh('gh', ['api', '-X', 'POST', `repos/${c.repo}/actions/runs/${run}/rerun`]);
  if (r.code !== 0) throw new Error(`re-run ${run}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
}

/**
 * w9702: how far a pull request's head is behind the trunk's tip (commits on the trunk it lacks): 0 when it already holds
 * the tip, so a re-run of its run tests today's trunk.
 */
export async function behindTrunk(gh: Runner, c: RepoCi, head: string): Promise<number> {
  const j = await ghJson<{ behind_by?: number }>(gh, [`repos/${c.repo}/compare/${c.trunk}...${head}`, '--jq', '{behind_by: .behind_by}']);
  return j.behind_by ?? 0;
}

/**
 * w9702: merge the trunk into a pull request's branch on GitHub (the "Update branch" button), at exactly `head`: a new
 * merge commit, whose push starts a fresh pull_request run. 'conflict' when the trunk does not merge cleanly; throws on
 * anything else (a moved head, a refused token).
 */
export async function updateBranch(gh: Runner, c: RepoCi, pr: number, head: string): Promise<'ok' | 'conflict'> {
  const r = await gh('gh', ['api', '-X', 'PUT', `repos/${c.repo}/pulls/${pr}/update-branch`, '-f', `expected_head_sha=${head}`]);
  if (r.code === 0) return 'ok';
  const said = (r.stderr || r.stdout).trim();
  if (/merge conflict/i.test(said)) return 'conflict';
  throw new Error(`update-branch #${pr}: ${said.slice(0, 300)}`);
}

/** w9702: a pull request's head commit and state now. */
export async function prHead(gh: Runner, c: RepoCi, pr: number): Promise<{ head: string; state: string }> {
  const j = await ghJson<{ head?: string; state?: string }>(gh, [`repos/${c.repo}/pulls/${pr}`, '--jq', '{head: .head.sha, state: .state}']);
  return { head: j.head ?? '', state: j.state ?? '' };
}

/**
 * w10856: whether `head` is GitHub's own merge of the trunk into `from` (what updateBranch makes): committed by GitHub, with
 * `from` as its first parent. A push of anyone's own is not, so it is never taken for the queue's.
 */
export async function isTrunkMergeOf(gh: Runner, c: RepoCi, head: string, from: string): Promise<boolean> {
  const first = await trunkMergeBase(gh, c, head);
  return !!first && !!from && first.startsWith(from.toLowerCase());
}

/** w10758: the commit GitHub merged the trunk into to make `head`; undefined when `head` is anyone's own commit. */
export async function trunkMergeBase(gh: Runner, c: RepoCi, head: string): Promise<string | undefined> {
  const j = await ghJson<{ committer?: { login?: string } | null; commit?: { message?: string }; parents?: { sha: string }[] }>(gh, [`repos/${c.repo}/commits/${head}`]);
  const first = j.parents?.[0]?.sha.toLowerCase();
  return j.committer?.login === 'web-flow' && j.parents?.length === 2 && first && j.commit?.message?.startsWith(`Merge branch '${c.trunk}' into `) ? first : undefined;
}

/** What onceGreen read; `failed`: the failed gate run a "no" rests on. */
export interface OnceGreen {
  green: boolean;
  failed?: number;
}

/** w10758: how many merges of the trunk `onceGreen` follows back from a head. */
const ONCE_GREEN_STEPS = 8;

/**
 * w10758: whether the pull request's own content at `head` has passed its gate before: only GitHub's merges of the trunk lie
 * between `head` and a commit whose pull request gate succeeded, and no gate of that content failed since. Read from GitHub,
 * so it holds however the wait lost its mark. It decides the queue's order only: the run on today's trunk is still made.
 * w11660: a failure in `trunkBroke` (runs that failed on the trunk's own break) says nothing about the content: passed by.
 */
export async function onceGreen(gh: Runner, c: RepoCi, head: string, trunkBroke?: ReadonlySet<number>): Promise<OnceGreen> {
  let at = head;
  for (let i = 0; i < ONCE_GREEN_STEPS; i++) {
    const from = await trunkMergeBase(gh, c, at);
    if (!from) return { green: false };
    const gates = (await runsOfHead(gh, c, from)).filter((r) => r.event === 'pull_request' && workflowOf(r) === c.gateWorkflow);
    const failed = gates.find((r) => r.conclusion === 'failure' && !trunkBroke?.has(r.id));
    if (failed) return { green: false, failed: failed.id };
    if (gates.some((r) => r.conclusion === 'success')) return { green: true };
    at = from;
  }
  return { green: false };
}

/**
 * w10750: whether each pull request merges cleanly into its base (null while GitHub computes it; asking starts that), its
 * state and its head, 50 to a GraphQL call. One read each (8 a minute) never got past the front of a queue of 150.
 */
export async function prsMergeable(gh: Runner, c: RepoCi, prs: readonly number[]): Promise<Map<number, { open: boolean; mergeable: boolean | null; head: string }>> {
  const out = new Map<number, { open: boolean; mergeable: boolean | null; head: string }>();
  const [owner, name] = c.repo.split('/');
  const chunks: number[][] = [];
  for (let i = 0; i < prs.length; i += 50) chunks.push(prs.slice(i, i + 50));
  const answers = await Promise.allSettled(
    chunks.map((ns) =>
      ghJson<{ data?: { repository?: Record<string, { state?: string; mergeable?: string; headRefOid?: string } | null> } }>(gh, [
        'graphql',
        '-f',
        `query=query($o:String!,$n:String!){repository(owner:$o,name:$n){${ns.map((n) => `p${n}:pullRequest(number:${n}){state mergeable headRefOid}`).join(' ')}}}`,
        '-f',
        `o=${owner}`,
        '-f',
        `n=${name}`,
      ]),
    ),
  );
  // One part refused leaves its pull requests for the next look; every part refused is an error.
  const refused = answers.filter((a) => a.status === 'rejected');
  if (refused.length && refused.length === answers.length) throw refused[0].reason;
  for (const a of answers) {
    if (a.status === 'rejected') continue;
    for (const [k, v] of Object.entries(a.value.data?.repository ?? {})) {
      if (!v) continue;
      out.set(Number(k.slice(1)), { open: v.state === 'OPEN', mergeable: v.mergeable === 'CONFLICTING' ? false : v.mergeable === 'MERGEABLE' ? true : null, head: v.headRefOid ?? '' });
    }
  }
  return out;
}

/** w10750: the repo-relative paths of files changed by a pull request (first 100). */
export async function prFilePaths(gh: Runner, c: RepoCi, pr: number): Promise<string[]> {
  const j = await ghJson<{ filename?: string }[]>(gh, [`repos/${c.repo}/pulls/${pr}/files?per_page=100`]);
  return Array.isArray(j) ? j.map((f) => f.filename ?? '').filter(Boolean) : [];
}

/**
 * w10270: whether a pull request is merged, and if not whether it can be. GitHub's `state` is only ever open or closed (a
 * merged one reads "closed", `merged: true`), so nothing here compares it with "merged". Parsed whole, without --jq, so a
 * test's fake answers what GitHub answers.
 */
export async function prMerge(gh: Runner, c: RepoCi, pr: number): Promise<{ open: boolean; merged: boolean; mergedAt?: string; sha?: string; draft: boolean; mergeable: boolean; head: string; branch: string }> {
  const j = await ghJson<{ state?: string; merged?: boolean; merged_at?: string | null; merge_commit_sha?: string | null; draft?: boolean; mergeable?: boolean | null; head?: { sha?: string; ref?: string } }>(gh, [`repos/${c.repo}/pulls/${pr}`]);
  return {
    open: j.state === 'open',
    merged: j.merged === true,
    ...(j.merged_at ? { mergedAt: j.merged_at } : {}),
    ...(j.merge_commit_sha ? { sha: j.merge_commit_sha } : {}),
    draft: j.draft === true,
    mergeable: j.mergeable === true,
    head: j.head?.sha ?? '',
    branch: j.head?.ref ?? '',
  };
}

/** w11144: the branch a pull request merges into: another pull request's when it is stacked. */
export async function prBaseBranch(gh: Runner, c: RepoCi, pr: number): Promise<string> {
  const ref = (await ghJson<{ base?: { ref?: string } }>(gh, [`repos/${c.repo}/pulls/${pr}`])).base?.ref;
  if (!ref) throw new Error(`pull request #${pr} of ${c.repo} names no base`);
  return ref;
}

/** w11841: commit SHAs on `head` that are not on `c.trunk` (up to 250, as GitHub's compare API returns). */
export async function unmergedCommits(gh: Runner, c: RepoCi, head: string): Promise<string[]> {
  const j = await ghJson<{ commits?: { sha?: string }[] }>(gh, [
    `repos/${c.repo}/compare/${c.trunk}...${head}`,
    '--jq',
    '{commits: [.commits[]? | {sha}]}',
  ]);
  return (j.commits ?? []).map((k) => k.sha ?? '').filter(Boolean);
}

type Patched = { patch?: string }[];
/** Whether a diff adds or removes a line with `word` in it. */
const names = (files: Patched | undefined, word: string) =>
  Array.isArray(files) && files.some((f) => (f.patch ?? '').split('\n').some((l) => /^[+-]/.test(l) && l.toLowerCase().includes(word.toLowerCase())));

/** w10270: whether a pull request's own diff names `word` (a test's name). */
export async function prNames(gh: Runner, c: RepoCi, pr: number, word: string): Promise<boolean> {
  return names(await ghJson<Patched>(gh, [`repos/${c.repo}/pulls/${pr}/files?per_page=100`]), word);
}

/** w10270: whether a trunk commit's diff (a merge's: against the trunk before it) names `word`. */
export async function commitNames(gh: Runner, c: RepoCi, sha: string, word: string): Promise<boolean> {
  return names((await ghJson<{ files?: Patched }>(gh, [`repos/${c.repo}/commits/${sha}`])).files, word);
}

/** w11447: whether a trunk commit's diff touches `file` (repo-relative path, forward slashes). */
export async function commitTouchesFile(gh: Runner, c: RepoCi, sha: string, file: string): Promise<boolean> {
  const norm = file.replace(/\\/g, '/').toLowerCase();
  const files = (await ghJson<{ files?: { filename?: string }[] }>(gh, [`repos/${c.repo}/commits/${sha}`])).files;
  return Array.isArray(files) && files.some((f) => (f.filename ?? '').replace(/\\/g, '/').toLowerCase() === norm);
}

/** w10270, w11447: the commits that landed on the trunk itself since `since`, newest first (its first parents: never a merged branch's own). */
export async function trunkCommits(gh: Runner, c: RepoCi, since: string): Promise<{ sha: string; date: string; message?: string }[]> {
  const p = new URLSearchParams({ sha: c.trunk, since, per_page: '100' });
  const all = await ghJson<{ sha: string; parents?: { sha: string }[]; commit?: { committer?: { date?: string }; message?: string } }[]>(gh, [`repos/${c.repo}/commits?${p}`]);
  const out: { sha: string; date: string; message?: string }[] = [];
  if (!Array.isArray(all)) return out;
  const bySha = new Map(all.map((x) => [x.sha, x]));
  for (let x = all[0]; x; x = bySha.get(x.parents?.[0]?.sha ?? '')!) {
    out.push({ sha: x.sha, date: x.commit?.committer?.date ?? '', ...(x.commit?.message ? { message: x.commit.message } : {}) });
  }
  return out;
}

/** w10234: when a workflow run was created on GitHub (ISO), for checking whether a PR run predates a merged fix on trunk. */
export async function runCreatedAt(gh: Runner, c: RepoCi, run: number): Promise<string | undefined> {
  const j = await ghJson<{ created_at?: string }>(gh, [`repos/${c.repo}/actions/runs/${run}`, '--jq', '{created_at: .created_at}']);
  return j.created_at || undefined;
}

/**
 * w10234, w11447: the newest commit on `c.trunk` touching `file` (repo-relative path), with when it actually landed on
 * `c.trunk`. GitHub's `commits?path=...` returns the branch commit whose committer date can precede the merge into
 * `c.trunk` (ffu-trunk-6: ffu#3666's branch commit was 14:33:10Z, merged 15:18:35Z), so we also check `commits/{sha}/pulls`
 * for a merged PR targeting `c.trunk` and use its merge commit and `merged_at` when newer.
 */
export async function latestFileCommit(gh: Runner, c: RepoCi, file: string): Promise<{ sha: string; date: string; pr?: number } | undefined> {
  const p = new URLSearchParams({ sha: c.trunk, path: file, per_page: '1' });
  const j = await ghJson<{ sha?: string; date?: string } | null>(gh, [
    `repos/${c.repo}/commits?${p}`,
    '--jq',
    'if length > 0 then {sha: .[0].sha, date: (.[0].commit.committer.date // .[0].commit.author.date)} else null end',
  ]);
  if (!j?.sha || !j?.date) return undefined;
  let sha = j.sha;
  let date = j.date;
  let pr: number | undefined;
  const pulls = await ghJson<{ number?: number; merged_at?: string | null; merge_commit_sha?: string | null; base?: { ref?: string } }[]>(gh, [
    `repos/${c.repo}/commits/${j.sha}/pulls`,
  ]).catch(() => []);
  if (Array.isArray(pulls)) {
    const mergedToTrunk = pulls
      .filter((x) => x.merged_at && (!x.base?.ref || x.base.ref === c.trunk))
      .sort((a, b) => (Date.parse(a.merged_at!) || 0) - (Date.parse(b.merged_at!) || 0));
    const first = mergedToTrunk[0];
    if (first?.merged_at && (Date.parse(first.merged_at) || 0) > (Date.parse(date) || 0)) {
      date = first.merged_at;
      if (first.merge_commit_sha) sha = first.merge_commit_sha;
      if (first.number) pr = first.number;
    }
  }
  return { sha, date, ...(pr ? { pr } : {}) };
}

/** w10234: whether `descendant` contains `ancestor` in git history (i.e. `ancestor...descendant` is identical or ahead). */
export async function commitContains(gh: Runner, c: RepoCi, ancestor: string, descendant: string): Promise<boolean> {
  const j = await ghJson<{ status?: string; behind_by?: number }>(gh, [
    `repos/${c.repo}/compare/${ancestor}...${descendant}`,
    '--jq',
    '{status: .status, behind_by: .behind_by}',
  ]);
  return j.status === 'identical' || j.status === 'ahead' || j.behind_by === 0;
}

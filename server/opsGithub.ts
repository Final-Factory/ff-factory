// The orchestration worker's GitHub calls (w11641, docs/ops-worker.md "Git and GitHub jobs"). lothsahn, w11633: "We should
// only use GitHub from the vault". The portal makes the call in its own process, on the vault token of the person the open
// job is for (GithubTokens.runner), so no token enters the worker's shell and no computer's own gh login is used. It
// does what its jobs were measured to need and no more: REST reads of the organisation's repositories, and deleting one
// feature branch. Everything else (a merge, a push, a clone, a runner token) is refused with who does it instead.

import { redactSecrets } from './secrets.ts';
import { judgeBranchDelete } from './protectedBranches.ts';
import { OWNER_ONLY_REPOS } from './githubAuthority.ts';
import { GITHUB_ORG } from '../shared/githubRequirements.ts';
import type { RunOptions, RunResult } from './proc.ts';

type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

/** Whom a call is for, from the open job (OpsWorker.githubJob): never from the tool's arguments. */
export interface OpsGithubJob {
  person: { userId: string; displayName: string };
  readOnly: boolean;
}

export interface OpsGithubAsk {
  action: 'read' | 'delete_branch';
  path?: string;
  as?: 'json' | 'raw' | 'diff';
  jq?: string;
  paginate?: boolean;
  match?: string;
  offset?: number;
  repo?: string;
  branch?: string;
  expect_sha?: string;
}

export const OPS_GITHUB_LIMITS = { pageChars: 20_000, keepMs: 10 * 60_000, timeoutMs: 120_000 };

const NOT_HERE =
  "ops_github does REST reads and one-branch deletes only. A merge, a pull request change, a push or anything that needs a clone is a sandbox worker's: say in your report what is needed, for the orchestrator to give to one. A CI runner is set up with the ops_worker runner_adopt action";

/** What may follow repos/<org>/<repo>/. Nothing here answers a secret: runner tokens, hooks, keys and secrets are left out. */
const REPO_READS: readonly RegExp[] = [
  /^$/,
  /^(?:contents|readme)(?:\/.*)?$/,
  /^git\/(?:refs?|matching-refs|trees|commits|tags|blobs)(?:\/.*)?$/,
  /^(?:branches|commits|compare|pulls|issues|releases|tags|labels|milestones)(?:\/.*)?$/,
  /^(?:activity|languages|contributors|deployments|environments|rulesets|rules\/branches\/.+)$/,
  /^(?:check-runs|check-suites)\/\d+(?:\/.*)?$/,
  /^actions\/(?:runs|workflows|artifacts|caches|runners)$/,
  /^actions\/runs\/\d+(?:\/(?:jobs|artifacts|timing|attempts\/\d+(?:\/jobs)?))?$/,
  /^actions\/jobs\/\d+(?:\/logs)?$/,
  /^actions\/workflows\/[^/]+(?:\/runs)?$/,
  /^actions\/runners\/\d+$/,
];
const ORG_READS = /^(?:repos|actions\/runners(?:\/\d+)?)$/;

const ORG = GITHUB_ORG.toLowerCase();

/** "owner/name" as given ("https://github.com/" and ".git" dropped), or a refusal when it is not the organisation's. */
function orgRepo(v: string | undefined): string {
  const m = /^(?:https:\/\/github\.com\/)?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(v?.trim() ?? '');
  if (!m || /^\.+$/.test(m[2])) throw new Error(`repo: "OWNER/NAME", e.g. ${GITHUB_ORG}/ffu`);
  if (m[1].toLowerCase() !== ORG) throw new Error(`repo: only ${GITHUB_ORG}'s repositories, not ${m[1]}/${m[2]}`);
  return `${m[1]}/${m[2]}`;
}

/** The REST path to read, checked and spelled for gh, or a thrown refusal. */
export function readPath(raw: string | undefined): string {
  const given = (raw ?? '').trim().replace(/^https:\/\/api\.github\.com\//, '').replace(/^\//, '');
  if (!given) throw new Error(`path: a REST path, e.g. repos/${GITHUB_ORG}/ffu/pulls/12`);
  const at = given.indexOf('?');
  const base = (at < 0 ? given : given.slice(0, at)).replace(/\/$/, '');
  const query = at < 0 ? '' : given.slice(at + 1);
  // gh fills {owner} in from a clone, and a # would cut the rest off.
  if (/\s/.test(base) || /[\n\r\\{}#]/.test(given) || given.startsWith('-')) throw new Error('path: write it out in full, with no backslash, brace or #, and spaces only in the query');
  let plain: string;
  try {
    plain = decodeURIComponent(base);
  } catch {
    throw new Error('path: a percent sign that encodes nothing');
  }
  if (/[%\\?#\n\r]/.test(plain) || plain.split('/').some((s) => s === '' || s === '.' || s === '..')) throw new Error('path: no empty, "." or ".." part, and nothing encoded twice');
  // gh also fills in :owner, :repo and :branch, which "head=OWNER:branch-x" would hit: an encoded colon reads the same to GitHub.
  const spelled = `${base}${query ? `?${query.replace(/ /g, '%20')}` : ''}`.replace(/:/g, '%3A');
  if (plain === 'rate_limit') return spelled;
  const [top, owner = '', repo = ''] = plain.split('/');
  if (top === 'repos' && owner && repo) {
    if (owner.toLowerCase() !== ORG) throw new Error(`path: only ${GITHUB_ORG}'s repositories, not ${owner}/${repo}`);
    const rest = plain.split('/').slice(3).join('/');
    if (REPO_READS.some((r) => r.test(rest))) return spelled;
  }
  if (top === 'orgs' && owner.toLowerCase() === ORG && ORG_READS.test(plain.split('/').slice(2).join('/'))) return spelled;
  if (/^search\/(?:issues|code|commits)$/.test(plain)) {
    const qs = new URLSearchParams(query).getAll('q');
    const scopes = [...(qs[0] ?? '').matchAll(/(^|\s)(-?)(repo|org|user):"?([^\s"/]+)/gi)].filter((s) => !s[2]);
    if (qs.length !== 1 || !scopes.length || scopes.some((s) => s[4].toLowerCase() !== ORG) || /\bOR\b|[()]/.test(qs[0])) throw new Error(`path: a search names its scope, only ${GITHUB_ORG}'s, with no OR or brackets: search/issues?q=repo:${GITHUB_ORG}/ffu is:pr is:open`);
    return spelled;
  }
  throw new Error(`path: ${plain} is not one of this tool's reads (repos/${GITHUB_ORG}/<repo>/… contents, git, branches, commits, compare, pulls, issues, actions runs, jobs and runners; orgs/${GITHUB_ORG}/repos and actions/runners; search/issues, code and commits; rate_limit). ${NOT_HERE}`);
}

/** Why this jq filter is refused. gh runs it with the process's environment in reach (`env`, `$ENV`), where the token is. */
export function jqProblem(jq: string): string | undefined {
  if (/\benv\b/i.test(jq)) return 'jq: no env or $ENV, not even as a field name (they read the portal\'s environment)';
  if (/\b(?:import|include|input_filename|debug|stderr)\b/.test(jq)) return 'jq: a plain filter only, no modules, debug or stderr';
  return undefined;
}

/** GitHub's text made safe to show: secrets and token shapes masked, and the short-lived ?token= in a private file's link. */
const shown = (text: string) => redactSecrets(text).replace(/([?&](?:token|sig|X-Amz-Signature)=)[^"'&\s]+/gi, '$1[redacted]');

/** The last answer read, for its next page: one, for a few minutes, so paging costs no call. */
let kept: { key: string; at: number; text: string; on: string } | undefined;

function page(text: string, ask: OpsGithubAsk): string {
  let body = text;
  let head = '';
  if (ask.match) {
    const words = ask.match.toLowerCase();
    const lines = text.split('\n');
    const hits = lines.filter((l) => l.toLowerCase().includes(words));
    head = `${hits.length} of ${lines.length} lines hold "${ask.match}".\n`;
    body = hits.join('\n');
  }
  const from = Math.min(ask.offset ?? 0, body.length);
  const to = Math.min(from + OPS_GITHUB_LIMITS.pageChars, body.length);
  const more = to < body.length ? `\n[characters ${from} to ${to} of ${body.length}: the same call with offset ${to} answers the next page without asking GitHub again; jq or match makes it shorter]` : '';
  return `${head}${body.slice(from, to) || '(empty)'}${more}`;
}

const failed = (r: RunResult) => shown(`${r.stderr}\n${r.stdout}`.trim() || `gh ended with code ${r.code}`).slice(0, 800);

export interface OpsGithubDeps {
  /** ghRunner for this person: takes the vault token, and follows machines.githubVaultOnly when there is none. */
  runner: (person: string, what: string, used: (name: string) => void) => Runner;
  /** Whether everyone this job is for may change FF Factory's own repository (githubAuthority, w8934). */
  mayChangeOwnerOnly: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
}

/** One call of ops_github, for `job`'s person. Throws a refusal or GitHub's own error, with no secret in either. */
export async function opsGithub(ask: OpsGithubAsk, job: OpsGithubJob, d: OpsGithubDeps): Promise<string> {
  const now = d.now ?? Date.now;
  const log = d.log ?? ((l: string) => console.log(l));
  // Whose token GitHub was asked on, by name and owner, never the token: every answer and GitHub error ends with it.
  let used: string | undefined;
  const on = () => (used ? `\n[asked GitHub on ${used}]` : '');
  const gh = (args: string[]) => d.runner(job.person.userId, `an ops worker job's ${ask.action === 'read' ? 'read' : 'branch delete'}`, (name) => { used = name; })('gh', args, { timeoutMs: OPS_GITHUB_LIMITS.timeoutMs });

  if (ask.action === 'read') {
    if (ask.repo || ask.branch || ask.expect_sha) throw new Error("read takes a path (repo, branch and expect_sha are delete_branch's)");
    const path = readPath(ask.path);
    const bad = ask.jq ? jqProblem(ask.jq) : undefined;
    if (bad) throw new Error(bad);
    if (ask.jq && ask.as && ask.as !== 'json') throw new Error(`jq reads json, not as "${ask.as}"`);
    const args = ['api', '--method', 'GET', path];
    if (ask.as === 'raw' || ask.as === 'diff') args.push('-H', `Accept: application/vnd.github.${ask.as}`);
    if (ask.paginate) args.push('--paginate');
    if (ask.jq) args.push(`--jq=${ask.jq}`);
    const key = JSON.stringify([job.person.userId, args]);
    if (ask.offset && kept?.key === key && now() - kept.at < OPS_GITHUB_LIMITS.keepMs) return page(kept.text, ask) + kept.on;
    const r = await gh(args);
    if (r.code !== 0) throw new Error(`GitHub: ${failed(r)}${on()}`);
    kept = { key, at: now(), text: shown(r.stdout.trimEnd()), on: on() };
    return page(kept.text, ask) + kept.on;
  }

  if (ask.path || ask.jq || ask.paginate || ask.as || ask.match || ask.offset) throw new Error('delete_branch takes repo, branch and expect_sha only');
  if (job.readOnly) throw new Error('this is a read-only diagnosis job: report the branch that should go; deleting it waits for a job the person asks for');
  const repo = orgRepo(ask.repo);
  const branch = (ask.branch ?? '').trim();
  const no = judgeBranchDelete(branch);
  if (no) throw new Error(no);
  if (ask.expect_sha && !/^[0-9a-f]{7,40}$/i.test(ask.expect_sha)) throw new Error('expect_sha: the commit the branch should be at, 7 to 40 hex digits');
  if (OWNER_ONLY_REPOS.includes(`github.com/${repo.toLowerCase()}`) && !d.mayChangeOwnerOnly()) throw new Error(`deleting a branch of ${repo} is refused for this job (w8934): someone it is for has no portal grant. Say so in your report`);
  const name = branch.replace(/^refs\/heads\//i, '');
  const ref = `heads/${name.split('/').map(encodeURIComponent).join('/')}`;
  const head = await gh(['api', '--method', 'GET', `repos/${repo}/git/ref/${ref}`, '--jq=.object.sha']);
  if (head.code !== 0) throw new Error((/HTTP 404/.test(`${head.stderr} ${head.stdout}`) ? `${repo} has no branch ${name} (or the token cannot see the repository): nothing was deleted` : `GitHub: ${failed(head)}. Nothing was deleted`) + on());
  const sha = head.stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`GitHub gave no commit for ${name}. Nothing was deleted`);
  if (ask.expect_sha && !sha.toLowerCase().startsWith(ask.expect_sha.toLowerCase())) throw new Error(`${name} is at ${sha}, not ${ask.expect_sha}: it has moved. Nothing was deleted`);
  const r = await gh(['api', '--method', 'DELETE', `repos/${repo}/git/refs/${ref}`]);
  if (r.code !== 0) throw new Error(`GitHub did not confirm deleting ${name}: ${failed(r)}. Read the branch again before you report${on()}`);
  log(`ops-worker: deleted the branch ${name} of ${repo} (it was at ${sha}) for ${job.person.userId}'s job${used ? `, on ${used}` : ''}`);
  return `Deleted the branch ${name} of ${repo}. It was at ${sha} (put that in your report: a branch made at that commit restores it).${on()}`;
}

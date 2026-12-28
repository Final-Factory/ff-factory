/**
 * Whether GitHub has a commit on a branch or pull request now, asked of GitHub itself (w11250). A shallow clone cannot tell: a commit
 * below the tip of a branch is not in what `git ls-remote` lists, and the history that would show it is not in the clone. The
 * delete checks used to download that history to find out: hundreds of MB, cut off at 60 s, at every try.
 *
 * What counts as saved: GitHub's compare says the commit is an ancestor of a tip that the remote's own `ls-remote` listed a moment
 * ago. GitHub showing a commit is not enough: it shows those of deleted branches and of forks too.
 *
 * The refs to compare with come from the pull requests GitHub knows the commit in, and from the caller (branches of the same
 * name, the default branch): a repository has thousands of branches, and GitHub has no call that searches them all. So a
 * commit may be saved and not be found: it then counts as unsaved, as ever.
 *
 * Only "this commit is an ancestor of that one" is remembered. It can never stop being true, and it is used only while a
 * remote still lists that tip, so a branch deleted or forced back since proves nothing. That a commit was not found, or that
 * a branch exists, is asked anew each time. The daemon keeps what is remembered in a file of its own folder (`keepAncestorsIn`):
 * a check stops after MAX_COMMITS, and one that forgot at each restart never got through a clone with many commits.
 */
import fs from 'node:fs';
import { run } from '../server/proc.ts';
import { GITHUB_LATER } from '../shared/folderState.ts';
import { appTokenFor } from '../shared/githubAppRoute.ts';
import { trustedAppDir, trustedGh } from './evidenceGate.ts';
import { ghAppPaths, readGhAppTokens } from './ghApp.ts';
import { ownGhEnv } from '../server/ownGh.ts';
import { perProject } from '../server/projectRun.ts';

export { GITHUB_LATER };

/** What GitHub said, or why it could not be asked. */
export type GithubAnswer = { status: number; body?: unknown; why?: undefined } | { why: string; status?: undefined };
/** A GET of a REST path (`repos/o/r/...`). */
export type AskGithub = (path: string) => Promise<GithubAnswer>;

/** GitHub gives a login 5,000 calls an hour, which every computer and tool of that login shares. This cap stands in for a lease of the portal's throttle (docs/github-throttle.md). */
export const CALLS_PER_HOUR = 150;
const HOUR_MS = 60 * 60_000;
/** Commits asked about per check, and tips each is compared with. */
export const MAX_COMMITS = 20;
export const MAX_TIPS = 12;
/** Calls after which a check asks about no further commit. */
export const MAX_CALLS = 60;
const REMEMBERED = 2000;

/** `owner/name` of a github.com address, or undefined for any other. */
export function githubSlug(url: string): string | undefined {
  const m = /^(?:https:\/\/(?:[^/@\s]+@)?github\.com\/|ssh:\/\/(?:[^/@\s]+@)?github\.com(?::\d+)?\/|(?:[^/@:\s]+@)?github\.com:)\/?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m && !/^\.+$/.test(m[1]!) && !/^\.+$/.test(m[2]!) ? `${m[1]}/${m[2]}` : undefined;
}

type RunGh = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>;
const realGh: RunGh = async (args) => {
  const go = (env: Record<string, string> = {}) => run(trustedGh(), args, { timeoutMs: 20_000, env: { ...process.env, GH_PROMPT_DISABLED: '1', ...(env.GH_TOKEN ? env : ownGhEnv('gh api (is work on GitHub)')) } });
  const r = await go();
  // No token here, or one that is not shown the repository: the GitHub App's token, if the portal gave one (as machine/benchQueue.ts does).
  if (r.code === 0 || r.timedOut || !/HTTP 40[14]|gh auth login|GH_TOKEN/i.test(r.stderr)) return r;
  const tokens = readGhAppTokens(ghAppPaths(trustedAppDir()).file);
  const token = appTokenFor(tokens, /^repos\/([^/]+\/[^/]+)\//.exec(args.at(-1) ?? '')?.[1], [...new Set(tokens.map((t) => t.app))], Date.now())?.token;
  return token ? go({ GH_TOKEN: token }) : r;
};

/** Asks through gh, at most `perHour` times an hour, and not at all for an hour once GitHub says it was too much. */
export function githubAsker(gh: RunGh = realGh, now: () => number = Date.now, perHour = CALLS_PER_HOUR): AskGithub {
  let calls: number[] = [];
  let pausedUntil = 0;
  return async (path) => {
    const t = now();
    if (t < pausedUntil) return { why: `its limit of calls was reached; ${GITHUB_LATER}` };
    calls = calls.filter((c) => t - c < HOUR_MS);
    if (calls.length >= perHour) return { why: `this computer asked it ${perHour} times in the last hour, its own limit; ${GITHUB_LATER}` };
    calls.push(t);
    const r = await gh(['api', '--hostname', 'github.com', '--method', 'GET', path]);
    if (r.code === 0) {
      try {
        return { status: 200, body: JSON.parse(r.stdout) as unknown };
      } catch {
        return { why: 'its answer could not be read' };
      }
    }
    if (r.timedOut) return { why: 'it did not answer in time' };
    const status = Number(/\(HTTP (\d{3})\)/.exec(r.stderr)?.[1] ?? 0);
    if (status === 429 || (status === 403 && /rate limit|abuse/i.test(r.stderr))) {
      pausedUntil = t + HOUR_MS;
      return { why: `its limit of calls was reached; ${GITHUB_LATER}` };
    }
    if (status === 404 || (status === 422 && /No commit found/i.test(r.stderr))) return { status };
    return { why: r.stderr.trim().split('\n')[0]!.slice(0, 160) || `gh ended with ${r.code}` };
  };
}

/** `<commit> <tip it is an ancestor of>`, oldest first. */
const ancestors = new Set<string>();
/** Each project's own file, in its own daemon's folder. What is remembered is all's: it is a fact about the commit, whoever asked. */
const kept = perProject<string>();
/** The appends to `kept`, one after the other, off the event loop: one of 42 characters held BEAST's daemon for 13 s (w11127). */
let keeping: Promise<void> = Promise.resolve();
/** Resolves once every pair remembered so far is in the file, or could not be written. */
export const ancestorsKept = (): Promise<void> => keeping;
const add = (pair: string): void => {
  ancestors.add(pair);
  for (const k of ancestors) {
    if (ancestors.size <= REMEMBERED) break;
    ancestors.delete(k);
  }
};
const remember = (sha: string, tip: string): void => {
  add(`${sha} ${tip}`);
  const file = kept.now;
  if (!file) return;
  // Starts with a line end too, so a line that a crash cut off spoils no other. One not written is asked again after a restart.
  keeping = keeping.then(() => fs.promises.appendFile(file, `\n${sha} ${tip}\n`)).catch(() => undefined);
};
/**
 * Whether GitHub was seen to have `sha`, on a branch or not: kept as a pair of the commit with itself, which proves nothing else.
 * That is no proof that it is saved (see above). It only tells a commit downloaded from there from one GitHub never got (w11492).
 */
export const cameFromGithub = (sha: string): boolean => ancestors.has(`${sha} ${sha}`);
/** Forgets all, and which file it was kept in. */
export const forgetAncestors = (): void => {
  ancestors.clear();
  kept.now = undefined;
};

/** Reads what an earlier daemon remembered in `file`, which belongs in the daemon's own folder (closed to fenced workers), and keeps the rest there from now on. */
export function keepAncestorsIn(file: string): void {
  kept.now = file;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const all = text.split('\n').filter(Boolean);
  for (const l of all) if (/^[0-9a-f]{40} [0-9a-f]{40}$/.test(l)) add(l);
  if (all.length <= REMEMBERED) return;
  try {
    fs.writeFileSync(file, [...ancestors].join('\n') + '\n');
  } catch {
    // It stays long until a later start.
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** Refs a person or a tool pushed to. `refs/pull/N/merge` is GitHub's own trial merge, which it makes anew or drops. */
const pushedRef = (ref: string): boolean => /^refs\/heads\/./.test(ref) || /^refs\/pull\/\d+\/head$/.test(ref);

/**
 * Whether a branch or pull request in `refs` (ref to commit, as `ls-remote` listed them just now) of `slug` holds commit `sha`.
 * `tip` is the one that shows it. `also` are refs to compare with beside those of its pull requests, which are left out without `pullsToo`; a function is called only when GitHub is asked. `why`: GitHub could not be asked, so nothing is known.
 */
export async function onGithub(ask: AskGithub, slug: string, sha: string, refs: Map<string, string>, also: string[] | (() => Promise<string[]>), pullsToo = true): Promise<{ saved: true; tip: string; why?: undefined } | { saved: false; why?: string }> {
  if (!/^[0-9a-f]{40}$/.test(sha)) return { saved: false };
  for (const [ref, tip] of refs) if (pushedRef(ref) && (tip === sha || ancestors.has(`${sha} ${tip}`))) return { saved: true, tip };
  const pulls: GithubAnswer = pullsToo ? await ask(`repos/${slug}/commits/${sha}/pulls?per_page=20`) : { status: 200, body: [] };
  if (pulls.why !== undefined) return { saved: false, why: pulls.why };
  // 422: GitHub has no such commit. 404 is the repository itself, gone or not shown to this login.
  if (pulls.status === 422) return { saved: false };
  if (pulls.status !== 200 || !Array.isArray(pulls.body)) return { saved: false, why: `it does not show ${slug} to this computer's login` };
  if (pullsToo && !cameFromGithub(sha)) remember(sha, sha);
  const tips = new Set<string>();
  const compareWith = (ref: string): void => {
    const tip = refs.get(ref);
    if (tip && pushedRef(ref) && /^[0-9a-f]{40}$/.test(tip) && tips.size < MAX_TIPS) tips.add(tip);
  };
  for (const p of pulls.body.map(obj)) if (Number.isInteger(p.number)) compareWith(`refs/pull/${p.number as number}/head`);
  for (const ref of typeof also === 'function' ? await also() : also) compareWith(ref);
  for (const tip of tips) {
    // One commit a page, and the second page: the answer's own fields are the same and it lists no files.
    const r = await ask(`repos/${slug}/compare/${tip}...${sha}?per_page=1&page=2`);
    if (r.why !== undefined) return { saved: false, why: r.why };
    // 404: the two share no history.
    if (r.status !== 200) continue;
    const b = obj(r.body);
    if ((b.status === 'behind' || b.status === 'identical') && b.ahead_by === 0 && obj(b.merge_base_commit).sha === sha) {
      remember(sha, tip);
      return { saved: true, tip };
    }
  }
  return { saved: false };
}

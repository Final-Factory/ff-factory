import { execFile } from 'node:child_process';
import { runOffThread } from './hostProbe.ts';

/**
 * Which GitHub repos are public, and the git settings that make agents commit with the public identity in every
 * clone (w3093). Used by the guard's identity rule (any repo GitHub reports as public, not only
 * the configured ones) on the host and on the machines, and by the worker launch (docs/machines.md).
 */

type Run = (cmd: string, args: string[]) => string | undefined | Promise<string | undefined>;

/** w6237: on the probe thread (server/hostProbe.ts): the guard asks this inside the portal, whose loop a spawn would hold. */
const runOff: Run = async (cmd, args) => {
  const r = await runOffThread(cmd, args, 10_000);
  return r.code === 0 ? r.stdout : undefined;
};

const HOUR = 3_600_000;
const visibility = new Map<string, { isPublic: boolean | undefined; at: number }>();

/**
 * Whether a repo ("github.com/owner/name") is public: `gh api repos/<owner>/<name>` (.private), else an
 * anonymous request to the GitHub API (200: anyone can see it). Cached: public for a day, private for an
 * hour, unknown for 5 minutes. undefined when neither could tell.
 */
export async function repoIsPublic(key: string, now = Date.now(), run: Run = runOff): Promise<boolean | undefined> {
  const m = /^github\.com\/([\w.-]+)\/([\w.-]+)$/i.exec(key);
  if (!m) return undefined;
  const hit = visibility.get(key.toLowerCase());
  if (hit && now - hit.at < (hit.isPublic ? 24 * HOUR : hit.isPublic === false ? HOUR : 5 * 60_000)) return hit.isPublic;
  let isPublic: boolean | undefined;
  const gh = (await run('gh', ['api', `repos/${m[1]}/${m[2]}`, '--jq', '.private']))?.trim();
  if (gh === 'false') isPublic = true;
  else if (gh === 'true') isPublic = false;
  else {
    const code = (await run('curl', ['-s', '-o', process.platform === 'win32' ? 'NUL' : '/dev/null', '-w', '%{http_code}', '--max-time', '8', `https://api.github.com/repos/${m[1]}/${m[2]}`]))?.trim();
    if (code === '200') isPublic = true;
    else if (code === '404') isPublic = false;
  }
  visibility.set(key.toLowerCase(), { isPublic, at: now });
  return isPublic;
}

/** Forget cached answers (tests). */
export function clearVisibilityCache() {
  visibility.clear();
  owned.clear();
}

const owned = new Map<string, { repos: string[]; at: number; refreshing?: boolean }>();

/**
 * The public repos ("owner/name") of these GitHub owners, from `gh repo list --visibility public`. Returns
 * what is cached at once (empty the first time) and refreshes in the background every hour, so a launch
 * never waits on GitHub.
 */
export function publicReposOf(owners: string[], now = Date.now()): string[] {
  const out: string[] = [];
  if (process.env.NODE_TEST_CONTEXT) return out;
  for (const o of new Set(owners.map((x) => x.toLowerCase()))) {
    const hit = owned.get(o);
    if (hit) out.push(...hit.repos);
    if (hit?.refreshing || (hit && now - hit.at < HOUR)) continue;
    const entry = { repos: hit?.repos ?? [], at: hit?.at ?? 0, refreshing: true };
    owned.set(o, entry);
    const child = execFile('gh', ['repo', 'list', o, '--visibility', 'public', '--limit', '500', '--json', 'nameWithOwner', '--jq', '.[].nameWithOwner'], { timeout: 30_000, windowsHide: true }, (err, stdout) => {
      entry.refreshing = false;
      if (err) return; // try again on the next launch
      entry.repos = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      entry.at = Date.now();
      for (const r of entry.repos) visibility.set(`github.com/${r}`.toLowerCase(), { isPublic: true, at: entry.at });
    });
    child.unref?.();
  }
  return [...new Set(out)];
}

/** "owner/name" of a GitHub URL or key, or undefined. */
export function githubSlug(url: string): string | undefined {
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/**
 * Environment that makes git commit as `identity` in every repository an agent touches (w3093): command-scope config
 * (GIT_CONFIG_COUNT) `user.name` and `user.email`, which outrank the machine's global identity and a clone's own
 * user.name/user.email, so a fresh clone in a temp folder (ffu, a tool repo) commits as the noreply address too and
 * GitHub's email-privacy rule ("push declines due to email privacy restrictions") never refuses the push. Nobody's
 * gitconfig changes; only the agent's processes see it, and `git -c` or `--author` still win where a worker means them.
 * Appended after the entries already in `baseEnv`. Needs git 2.31+ (GIT_CONFIG_COUNT).
 */
export function gitIdentityEnv(identity: { name: string; email: string }, baseEnv: NodeJS.ProcessEnv = {}): Record<string, string> {
  if (!identity.name || !identity.email) return {};
  const n = Number(baseEnv.GIT_CONFIG_COUNT ?? 0) || 0;
  return {
    [`GIT_CONFIG_KEY_${n}`]: 'user.name',
    [`GIT_CONFIG_VALUE_${n}`]: identity.name,
    [`GIT_CONFIG_KEY_${n + 1}`]: 'user.email',
    [`GIT_CONFIG_VALUE_${n + 1}`]: identity.email,
    GIT_CONFIG_COUNT: String(n + 2),
  };
}

/**
 * Neutral GitHub noreply identity (w10192): used when a person has no known GitHub identity or for automatic / standing
 * commits that belong to no single person. Passes GitHub's GH007 email-privacy rule and `scripts/check-identity.ts`
 * without silently crediting another person's GitHub account or exposing a real name / private email.
 */
export const NEUTRAL_GIT_IDENTITY = { name: 'FF Factory', email: 'ff-factory@users.noreply.github.com' } as const;

/**
 * A GitHub user's privacy-safe commit identity from `GET /user` (w10192): login as `user.name` (never a real name from
 * their profile) and `<id>+<login>@users.noreply.github.com` as `user.email` (fetched from their account, not guessed).
 */
export function noreplyIdentity(login: string, userId: number): { name: string; email: string } {
  return { name: login, email: `${userId}+${login}@users.noreply.github.com` };
}

/**
 * The identity workers and standing agents commit with (gitIdentityEnv), and the public repos the guard holds to it: the
 * configured ones plus every public repo of their owners and the game repo's owner (cached, refreshed in the background).
 * Uses `person` (the request creator's GitHub noreply identity, w10192) when known, else `NEUTRAL_GIT_IDENTITY` so no
 * commit silently credits someone else.
 */
export function workerGitIdentity(
  pub: { repos: string[]; name?: string; email?: string },
  gameRepoUrl: string,
  person?: { name: string; email: string },
  publicRepos: (owners: string[]) => string[] = publicReposOf,
): { name: string; email: string; repos: string[] } {
  const id = person?.name && person.email ? person : NEUTRAL_GIT_IDENTITY;
  const listed = pub.repos.map(githubSlug).filter((x): x is string => !!x);
  const owners = [...listed, githubSlug(gameRepoUrl) ?? ''].map((s) => s.split('/')[0]).concat(person?.name ? [person.name] : []).filter(Boolean);
  return { name: id.name, email: id.email, repos: [...new Set([...listed, ...publicRepos(owners)])] };
}

let me: { login: string; id: number; at: number } | undefined;
let meRefreshing = false;

/** The gh account's login and noreply email ("<id>+<login>@users.noreply.github.com"), cached; refreshed in the background. */
export function ghNoreply(now = Date.now()): { login: string; email: string } | undefined {
  if (!meRefreshing && (!me || now - me.at > 24 * HOUR)) {
    meRefreshing = true;
    execFile('gh', ['api', 'user', '--jq', '.id, .login'], { timeout: 30_000, windowsHide: true }, (err, stdout) => {
      meRefreshing = false;
      const m = /^(\d+)\s+(\S+)/.exec(stdout?.trim() ?? '');
      if (!err && m) me = { id: Number(m[1]), login: m[2], at: Date.now() };
    });
  }
  return me ? { login: me.login, email: `${me.id}+${me.login}@users.noreply.github.com` } : undefined;
}

/**
 * The credential for the portal's own git calls on github.com (w11565, docs/vault.md 13.1).
 *
 * The main portal uses its vault too where machines.githubFromVault has "portal" on (w11633); its service account's own login
 * (`fffctl gh-login`) answers only while machines.githubVaultOnly is off and the vault has no token for the repository. A project's
 * cell runs as an account of its own that never gets a login, and must not get another computer's: until w11565 its base
 * refresh failed with "could not read Username for 'https://github.com'". A cell's git uses its own vault instead: the
 * system payer's GitHub entry, or a GitHub App's token for a repository one is installed on. The token goes in the
 * environment of the one git call that talks to GitHub, never in its arguments, a config file or a log line.
 */
import { githubCredentialEnv } from './launch.ts';
import { githubTokens, type GithubTokens } from './githubTokens.ts';

/** "owner/name" of an https://github.com URL; undefined for any other remote (ssh, a local path, another host). */
export function githubHttpsRepo(url: string): string | undefined {
  const m = /^https:\/\/(?:[^@/]+@)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** `missing`: this portal must use its vault for `url` and the vault has no usable token (a line for the failure). */
export interface PortalGitAccess {
  env: Record<string, string>;
  missing?: string;
}

/** What a git call that fetches from or pushes to `url` adds to its environment; empty where the portal's own login answers (GithubTokens.gitAccess). */
export function portalGitAccess(url: string, prior: Record<string, string | undefined> = process.env, tokens: Pick<GithubTokens, 'gitAccess'> | undefined = githubTokens()): PortalGitAccess {
  const repo = githubHttpsRepo(url);
  const a = repo ? tokens?.gitAccess(repo) : undefined;
  if (!a) return { env: {} };
  if (!a.token) return { env: {}, missing: a.missing };
  // The credential helper of a run's GitHub Apps is a worker machine's; the portal's own calls answer with GH_TOKEN alone.
  return { env: { GH_TOKEN: a.token, ...githubCredentialEnv({ GIT_CONFIG_COUNT: prior.GIT_CONFIG_COUNT }) } };
}

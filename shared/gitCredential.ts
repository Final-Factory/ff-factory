// How git is given a GitHub token from the environment. No imports: server/launch.ts uses it, and so do the deploy scripts
// (server/githubStep.ts), which run before npm ci.

/**
 * The git credential helper for a run the token vault gave a GitHub token (docs/vault.md, w512): for https://github.com
 * only, the helpers git would otherwise use are cleared (an empty value resets the list) and one reads GH_TOKEN from the
 * environment when git asks. So git pushes as that token whatever helper the machine has (a keyring, Git Credential
 * Manager), and the token is never written to any config. Command-scope config entries (GIT_CONFIG_*), appended after
 * the ones already in `prior` (the public identity's).
 */
export const GITHUB_HELPER = '!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f';
export function githubCredentialEnv(prior: Record<string, string | undefined>, helper = GITHUB_HELPER): Record<string, string> {
  const n = Number(prior.GIT_CONFIG_COUNT ?? 0) || 0;
  // A run with GitHub Apps (w1519, machine/ghApp.ts): its daemon's helper, which answers by repository, so git must send the
  // repository's path (useHttpPath); it answers GH_TOKEN for every repository no app covers.
  const app = prior.FF_GH_APP_HELPER;
  return {
    [`GIT_CONFIG_KEY_${n}`]: 'credential.https://github.com.helper',
    [`GIT_CONFIG_VALUE_${n}`]: '',
    [`GIT_CONFIG_KEY_${n + 1}`]: 'credential.https://github.com.helper',
    [`GIT_CONFIG_VALUE_${n + 1}`]: app || helper,
    ...(app ? { [`GIT_CONFIG_KEY_${n + 2}`]: 'credential.https://github.com.useHttpPath', [`GIT_CONFIG_VALUE_${n + 2}`]: 'true' } : {}),
    GIT_CONFIG_COUNT: String(n + (app ? 3 : 2)),
  };
}

/**
 * w11642: GITHUB_HELPER that also notes in the file $FF_GITHUB_MARK what git asked of it: `get` (GitHub wanted a login), `store`
 * (GitHub took it), `erase` (GitHub refused it). Only those words; never the token.
 */
export const MARKED_GITHUB_HELPER = '!f() { echo "$1" 2>/dev/null >>"$FF_GITHUB_MARK"; test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f';
/** Only the notes: added after the computer's own helpers, it answers nothing, so they are used as before. */
const MARK_ONLY_HELPER = '!f() { echo "$1" 2>/dev/null >>"$FF_GITHUB_MARK"; }; f';
export function markOnlyEnv(prior: Record<string, string | undefined>): Record<string, string> {
  const n = Number(prior.GIT_CONFIG_COUNT ?? 0) || 0;
  return { [`GIT_CONFIG_KEY_${n}`]: 'credential.https://github.com.helper', [`GIT_CONFIG_VALUE_${n}`]: MARK_ONLY_HELPER, GIT_CONFIG_COUNT: String(n + 1) };
}

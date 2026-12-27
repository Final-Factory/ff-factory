// What FF Factory says about GitHub tokens on a worker's computer (w1463, w11633, docs/vault.md section 13.9). lothsahn: "We
// should only use GitHub from the vault". A computer's own gh login is its owner's: FF Factory neither reads nor reports it.
// The portal hands each daemon a vault token for its own git and gh, and each run its person's. Pure, shared by both sides.

/**
 * What a run of a project with no GitHub token of its own is told on a project's child daemon, which never lends the
 * computer's gh login (w11548, docs/multi-project.md 3.2).
 */
export const NO_PROJECT_GITHUB = "this project has no GitHub token of its own, and this computer's own GitHub login is never lent to a project";
/** What such a run's GH_TOKEN says, so gh never looks for the computer's login in the OS keyring. Not a token. */
export const NO_GITHUB_TOKEN = 'this-project-has-no-github-token';

/** Why a call with no vault token fails under machines.githubVaultOnly. A shell echoes it inside double quotes: plain words only. */
export const NO_VAULT_GITHUB = 'FF Factory has no usable GitHub token in its vault for this, and never uses the login of the computer itself: add or rotate a GitHub token on the Token vault page';
/** What such a call's GH_TOKEN says, so gh never looks for the computer's login. Not a token. */
export const NO_VAULT_GITHUB_TOKEN = 'no-vault-github-token-for-this-computer';
/** Ends each log line of a use machines.githubVaultOnly would refuse, while it is off: one grep lists them. */
export const GITHUB_LOG_ONLY = '(log only, w11633)';
/** Ends each log line of a use it did refuse. */
export const GITHUB_REFUSED = '(refused, w11633)';

/** The vault token a computer's daemon uses for its own git and gh, by name and last four; or why there is none. Never a value. */
export interface VaultGithub {
  label?: string;
  missing?: string;
}

/** list_machines' part. */
export const vaultGithubLine = (g: VaultGithub) => (g.label ? `GitHub: ${g.label} from the vault (works)` : `GitHub: NO WORKING VAULT TOKEN (${g.missing ?? 'the vault has none'})`);

/**
 * The worker brief's line (w1463, w11633): what this run's gh and git push act as. `vaultToken`: the vault GitHub entry it
 * gets as GH_TOKEN ("vault-ben-github …abcd"). `refused`: with none, the computer's own login is refused too
 * (machines.githubVaultOnly).
 */
export function ghBriefLine(vaultToken: string | undefined, refused = false): string {
  if (vaultToken) {
    return `- GitHub token: this run's gh and git push use ${vaultToken} from the vault. A vault GitHub token is fine-grained: Workflows (read and write) is required of it (docs/vault.md 13.2) but cannot be checked without writing. If GitHub refuses a push of .github/workflows ("refusing to allow ... without \`workflows\` permission"), another computer changes nothing: commit the rest, push without the workflow file, and report that the token's owner must add that permission. Never print a token or run gh auth login.`;
  }
  return `- GitHub token: none: the vault has no usable GitHub token for this run's person. ${refused ? 'gh and git push to GitHub do not work in this run until it has one' : 'If GitHub refuses a push or a gh call, that is why'}: report it (a GitHub token is added or rotated on the Token vault page). Never run gh auth login.`;
}

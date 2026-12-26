// Each machine's own gh login and its token's scopes (w1463, docs/machines.md "The machine's gh login"). Ben: a worker four
// times now had a push of a .github/workflows file refused because its machine's gh token lacks the `workflow` scope (the
// latest w1459 on BEAST, whose lesson in final-factory-agents PR #241 asks for "FF Factory naming the machine's gh scopes in
// each brief"). The daemon reads `gh auth status` (machine/ghLogin.ts) and reports the account and the scope NAMES only,
// never the token; the portal shows them in list_machines, puts a line in every worker's brief, and places work that changes
// .github/workflows on a machine whose token may push it (server/placement.ts). Pure, shared by the daemon and the portal.

/** What a daemon reports of its machine's gh login (FromDaemon `gh_login`). Names only: no token, no part of one. */
export interface GhLogin {
  /** When the daemon last read it (ISO). */
  checkedAt: string;
  /** gh answered with a logged-in account on github.com. */
  ok: boolean;
  /** The GitHub account it acts as ("bryding"). */
  account?: string;
  /**
   * The OAuth scopes GitHub reports for the token ("repo", "workflow", "read:org"), sorted. Empty: GitHub reported none,
   * which is a fine-grained token (its permissions are not scopes and cannot be read) or a token granted no scope.
   */
  scopes?: string[];
  /** Where gh found it: "keyring", "oauth_token" (gh's hosts file), "GH_TOKEN", "GITHUB_TOKEN". */
  source?: string;
  /** Why there is no account (gh missing, not logged in, GitHub did not answer), in FF Factory's own words. */
  error?: string;
}

/**
 * What a run of a project with no GitHub token of its own is told on a project's child daemon, which never lends the
 * computer's gh login (w11548, docs/multi-project.md 3.2).
 */
export const NO_PROJECT_GITHUB = "this project has no GitHub token of its own, and this computer's own GitHub login is never lent to a project";
/** What such a run's GH_TOKEN says, so gh never looks for the computer's login in the OS keyring. Not a token. */
export const NO_GITHUB_TOKEN = 'this-project-has-no-github-token';
/** A child daemon's report in place of the computer's login: it holds whether or not a run has a token. Under ERRORS characters. */
export const LOGIN_NOT_LENT = "this computer's own GitHub login is never lent to a project";

/** The scope GitHub requires to create or change a file under .github/workflows/ (a classic or OAuth token). */
export const WORKFLOW_SCOPE = 'workflow';

const ACCOUNT = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const SCOPE = /^[a-z][a-z0-9:_-]{0,39}$/;
const SOURCE = /^[A-Za-z0-9_.-]{1,40}$/;
const ERRORS = 160;

/**
 * A report as the portal keeps it, or undefined when it is not one: only an account name, scope names and a source that
 * look like GitHub's are kept, so nothing else (a token, a path, gh's own text) can reach the portal's record, a brief or a
 * log through it, whatever a daemon sends.
 */
export function sanitizeGhLogin(raw: unknown): GhLogin | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const checkedAt = typeof r.checkedAt === 'string' && !Number.isNaN(Date.parse(r.checkedAt)) ? new Date(r.checkedAt).toISOString() : undefined;
  if (!checkedAt) return undefined;
  const account = typeof r.account === 'string' && ACCOUNT.test(r.account) ? r.account : undefined;
  const scopes = Array.isArray(r.scopes) ? [...new Set(r.scopes.filter((s): s is string => typeof s === 'string' && SCOPE.test(s)))].sort() : undefined;
  const source = typeof r.source === 'string' && SOURCE.test(r.source) ? r.source : undefined;
  const ok = r.ok === true && !!account;
  const error = !ok ? cleanError(typeof r.error === 'string' ? r.error : 'no account reported') : undefined;
  return { checkedAt, ok, ...(account ? { account } : {}), ...(scopes ? { scopes } : {}), ...(source ? { source } : {}), ...(error ? { error } : {}) };
}

/** An error line with anything token-like taken out and cut short: it is shown in list_machines and briefs. */
function cleanError(text: string): string {
  return text
    .replace(/(?<![A-Za-z0-9_])(gh[pousr]_|github_pat_)[A-Za-z0-9_]*/g, '<token>')
    .replace(/[A-Za-z0-9_\-+/=]{32,}/g, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, ERRORS);
}

/** Scope names from gh's "repo, workflow" (JSON) or "'repo', 'workflow'" (text). */
export function scopeList(text: string): string[] {
  return [...new Set(text.split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter((s) => SCOPE.test(s)))].sort();
}

/**
 * The active github.com account from `gh auth status --active --hostname github.com --json hosts` (gh 2.71 and later):
 * {"hosts":{"github.com":[{"state":"success","active":true,"login":"bryding","tokenSource":"keyring","scopes":"gist, repo"}]}}.
 * Undefined when the text is not that JSON (an older gh: parse its text instead).
 */
export function parseGhStatusJson(text: string, now: Date): GhLogin | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  const hosts = (doc as { hosts?: Record<string, unknown> } | null)?.hosts;
  if (!hosts || typeof hosts !== 'object') return undefined;
  const list = Array.isArray(hosts['github.com']) ? (hosts['github.com'] as Record<string, unknown>[]) : [];
  const a = list.find((x) => x && x.active === true) ?? list[0];
  const checkedAt = now.toISOString();
  if (!a) return { checkedAt, ok: false, error: 'gh is not logged in to github.com' };
  const login = typeof a.login === 'string' && ACCOUNT.test(a.login) ? a.login : undefined;
  const source = typeof a.tokenSource === 'string' && SOURCE.test(a.tokenSource) ? a.tokenSource : undefined;
  if (a.state !== 'success' || !login) {
    // gh 2.102.0 on an invalid token (measured by w5932): exit 0, state "error", login "", and an error naming "401 Unauthorized".
    const why = a.state === 'timeout' ? 'GitHub did not answer gh in time' : source === NO_TOKEN_SOURCE ? REFUSED_NO_TOKEN : typeof a.error === 'string' && /\b401\b/.test(a.error) ? REFUSED_401 : 'GitHub refused the login (gh auth status: not valid)';
    return { checkedAt, ok: false, ...(login ? { account: login } : {}), ...(source ? { source } : {}), error: why };
  }
  return { checkedAt, ok: true, account: login, scopes: scopeList(typeof a.scopes === 'string' ? a.scopes : ''), ...(source ? { source } : {}) };
}

/**
 * The active github.com account from `gh auth status --active --hostname github.com`'s text, for a gh without --json:
 * "✓ Logged in to github.com account bryding (keyring)" (or older "as bryding (oauth_token)") and "Token scopes: 'gist',
 * 'repo'". Its "Token:" line is never read.
 */
export function parseGhStatusText(text: string, now: Date): GhLogin {
  const checkedAt = now.toISOString();
  const blocks = text.split(/\r?\n(?=\s*(?:[✓X!]\s*)?(?:Logged in|Failed to log in))/);
  const block = blocks.find((b) => /Active account:\s*true/i.test(b)) ?? blocks.find((b) => /Logged in to github\.com/i.test(b)) ?? text;
  const m = /Logged in to github\.com (?:account|as) ([A-Za-z0-9-]+)(?: \(([^)\s]+)\))?/i.exec(block);
  if (!m || !ACCOUNT.test(m[1])) {
    // "X Failed to log in to github.com account bryding (keyring)" / "The token in keyring is invalid." (gh 2.102.0, w5932): a 401.
    const failed = /Failed to log in|invalid|expired/i.test(text);
    const why = failed && /The token in default is invalid|account [A-Za-z0-9-]+ \(default\)/i.test(text) ? REFUSED_NO_TOKEN : failed && /is invalid|401/i.test(text) ? REFUSED_401 : /not logged in|gh auth login/i.test(text) && !failed ? 'gh is not logged in to github.com' : failed ? 'GitHub refused the login (gh auth status: not valid)' : 'gh auth status named no github.com account';
    const who = /Failed to log in to github\.com account ([A-Za-z0-9-]+)/i.exec(text)?.[1];
    return { checkedAt, ok: false, ...(who && ACCOUNT.test(who) ? { account: who } : {}), error: why };
  }
  const scopes = /Token scopes:\s*([^\r\n]*)/i.exec(block)?.[1] ?? '';
  const source = m[2] && SOURCE.test(m[2]) ? m[2] : undefined;
  return { checkedAt, ok: true, account: m[1], scopes: /^none$/i.test(scopes.trim()) ? [] : scopeList(scopes), ...(source ? { source } : {}) };
}

/** The error of a login GitHub answered with 401 (w5932): the token is invalid, expired or revoked. */
export const REFUSED_401 = 'GitHub refused the token (HTTP 401: invalid, expired or revoked)';

/**
 * gh's token source when it found no token at all for the active account (gh's TokenForUser, `gh.TokenSourceDefault`):
 * its keyring entry did not answer and hosts.yml holds none, so gh asked GitHub with an empty token and got a 401 (w5546:
 * the ops worker's ssh session to beast, whose key sign-in cannot read Credential Manager, printed "The token in default
 * is invalid" while the daemon's own reading of the same login was good).
 */
export const NO_TOKEN_SOURCE = 'default';

/** The error of a login whose token gh could not read (w5546): not a revoked token; the store did not answer or is empty. */
export const REFUSED_NO_TOKEN = 'GitHub refused the login: gh found no token it could read (Credential Manager or Keychain did not answer, or the entry is gone)';

/**
 * Whether a reading says GitHub refused the login (w5932): its token is no good, not gh missing, not logged in or a blip.
 * Runs there with no vault GitHub token get that token as GH_TOKEN (w5548), so their pushes, pull requests and CI reads fail.
 */
export function ghLoginRefused(gh: GhLogin | undefined): boolean {
  return !!gh && !gh.ok && /^GitHub refused/.test(gh.error ?? '');
}

/** A machine as the gh login warnings see it: its id, whether its daemon is connected, and its last gh reading. */
export interface GhLoginMachine {
  id: string;
  online: boolean;
  gh?: GhLogin;
}

const refusedOnes = (ms: readonly GhLoginMachine[]) => ms.filter((m) => m.online && ghLoginRefused(m.gh));

/** What a person does about it: sign gh in again at that computer's own desktop (an ssh session reads no Windows or Mac login). */
const reLogin = (id: string) => `a person signs gh in again at ${id}'s own desktop: gh auth login -h github.com -s repo,workflow,read:org,gist (over ssh gh cannot read a Windows Credential Manager or Mac Keychain login and answers 401 even when it is good)`;

/** system_status's WARNING lines (w5932): one per connected machine whose own gh login GitHub refuses. */
export function ghLoginStatusLines(ms: readonly GhLoginMachine[]): string[] {
  return refusedOnes(ms).map((m) => `WARNING: gh login (w5932): ${m.id}'s own gh login${m.gh!.account ? ` (${m.gh!.account})` : ''}: ${m.gh!.error}, read ${m.gh!.checkedAt.slice(11, 16)}Z. Its runs with no vault GitHub token cannot push, open pull requests or read CI. Fix: ${reLogin(m.id)}`);
}

/** The dashboard banner's text (w5932), or undefined when no connected machine's gh login is refused. */
export function ghLoginBanner(ms: readonly GhLoginMachine[]): string | undefined {
  const bad = refusedOnes(ms);
  if (!bad.length) return undefined;
  return `GitHub refuses the gh login of ${bad.map((m) => `${m.id}${m.gh!.account ? ` (${m.gh!.account})` : ''}`).join(', ')} (HTTP 401): work there with no vault GitHub token cannot push or read CI. Fix: ${bad.length === 1 ? reLogin(bad[0].id) : 'a person signs gh in again at the desktop of each: gh auth login -h github.com -s repo,workflow,read:org,gist'}.`;
}

/** Whether the login may push a change to .github/workflows: true, false, or undefined when unknown (no report, an error, no scopes reported). */
export function canPushWorkflows(gh: GhLogin | undefined): boolean | undefined {
  if (!gh?.ok || !gh.scopes) return undefined;
  if (gh.scopes.includes(WORKFLOW_SCOPE)) return true;
  // No scope at all is what GitHub reports for a fine-grained token, whose Workflows permission cannot be read.
  return gh.scopes.length ? false : undefined;
}

/** "bryding (gist, read:org, repo)", "bryding (no scopes reported: a fine-grained token?)", "not logged in (…)". */
export function ghLoginLabel(gh: GhLogin | undefined): string {
  if (!gh) return 'not reported yet (an older daemon)';
  if (!gh.ok) return `${gh.account ? `${gh.account}, ` : ''}not usable (${gh.error ?? 'unknown'})`;
  return `${gh.account} (${gh.scopes?.length ? gh.scopes.join(', ') : 'no scopes reported: a fine-grained token, whose Workflows permission cannot be read'})`;
}

/** What the login means for workflow files, in a few words. */
export function workflowWords(gh: GhLogin | undefined): string {
  const can = canPushWorkflows(gh);
  return can === true ? 'can push .github/workflows' : can === false ? 'cannot push .github/workflows (no workflow scope)' : 'whether it can push .github/workflows is unknown';
}

/** list_machines' part: "gh: bryding (repo, workflow; can push .github/workflows)". */
export function ghMachineLine(gh: GhLogin | undefined): string {
  return gh?.ok ? `gh: ${gh.account} (${gh.scopes?.length ? gh.scopes.join(', ') : 'no scopes reported'}; ${workflowWords(gh)})` : `gh: ${ghLoginLabel(gh)}`;
}

/**
 * Words that say a request changes a GitHub Actions workflow file: ".github/workflows", "a workflow file", "the workflow
 * scope", "main.yml" beside a CI word. A wrong yes only steers the work to a machine that can push such a file.
 */
const WORKFLOW_WORDS: readonly RegExp[] = [
  /\.github[\\/]+workflows\b/i,
  /\bworkflows?\s+(?:files?|scopes?|permissions?|ya?ml)\b/i,
  /\b(?:add|edit|change|update|modify|fix|touch|write)\w*\s+(?:a\s+|an\s+|the\s+|its\s+|our\s+)?(?:new\s+)?(?:CI\s+|GitHub\s+Actions?\s+|Actions\s+)workflows?\b/i,
  /\b(?:ci|main|windows|release|master-batch|nightly)\.ya?ml\b[^\n]{0,80}\b(?:CI|jobs?|steps?|workflows?|Actions)\b/i,
  /\b(?:CI|jobs?|steps?|workflows?|Actions)\b[^\n]{0,80}\b(?:ci|main|windows|release|master-batch|nightly)\.ya?ml\b/i,
];

/** Whether `text` (a request's title, brief, the start prompt) says the work changes .github/workflows. */
export function changesWorkflows(text: string | undefined): boolean {
  const t = text ?? '';
  return WORKFLOW_WORDS.some((re) => re.test(t));
}

/**
 * The worker brief's line (w1463): what this run's gh and git push act as, and whether that may push .github/workflows.
 * `vaultToken`: the vault GitHub entry this run gets as GH_TOKEN ("vault-ben-github …abcd"), which overrides the machine's
 * login (docs/vault.md section 13). `able`: the other machines whose login has the workflow scope.
 */
export function ghBriefLine(machine: string, gh: GhLogin | undefined, vaultToken: string | undefined, able: readonly string[]): string {
  const elsewhere = able.filter((m) => m !== machine);
  const handOff = `such a change must be pushed from a machine that can (${elsewhere.length ? `${elsewhere.join(', ')}: list_machines shows each machine's gh` : 'none reports the workflow scope now: list_machines shows each machine\'s gh'}); commit the rest, push without the workflow file, and hand that step to your orchestrator. Never print a token`;
  if (vaultToken) {
    return `- GitHub token: this run's gh and git push use ${vaultToken} from the vault, not this machine's login (${ghLoginLabel(gh)}). A vault GitHub token is fine-grained: Workflows (read and write) is required of it (docs/vault.md 13.2) but cannot be checked without writing, so if GitHub refuses a push of .github/workflows ("refusing to allow ... without \`workflows\` permission"), ${handOff}.`;
  }
  if (gh?.error === LOGIN_NOT_LENT) return `- GitHub token: none: ${NO_PROJECT_GITHUB}. gh and git push to GitHub do not work in this run until the project's vault has a token.`;
  const can = canPushWorkflows(gh);
  const who = `this machine's gh token: ${ghLoginLabel(gh)}`;
  if (can === true) return `- GitHub token: ${who}: it can push changes to .github/workflows.`;
  if (can === false) return `- GitHub token: ${who}: it cannot push .github/workflows (GitHub refuses a workflow file without the \`workflow\` scope); ${handOff}.`;
  return `- GitHub token: ${who}: whether it can push .github/workflows is unknown (\`gh auth status\` shows its scopes; it needs \`workflow\`); if GitHub refuses such a push, ${handOff}.`;
}

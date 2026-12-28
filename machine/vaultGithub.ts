// The vault GitHub token this daemon's own git and gh use (w11633, docs/vault.md section 13.9). lothsahn: "We should only use
// GitHub from the vault". The portal sends it (`own_github`) after each hello and whenever it changes; it is kept in memory
// only, never written to a file or a log. Every git call of this process that reaches a remote gets it (server/safeGit.ts
// setNetGitEnv), and so does each gh call of its own (server/ownGh.ts).
//
// With no usable vault token, config machines.githubVaultOnly decides: off (the default), the computer's own login answers as
// it did before and the log says once per use what would have been refused; on, the call gets no login at all and fails with
// a plain message. Every line about that carries GITHUB_LOG_ONLY or GITHUB_REFUSED, so one grep finds what the rule did.
import { githubCredentialEnv } from '../server/launch.ts';
import { addSecretValues } from '../server/secrets.ts';
import { setOwnGhEnv } from '../server/ownGh.ts';
import { projectNow, type ProjectRun } from '../server/projectRun.ts';
import { setNetGitEnv } from '../server/safeGit.ts';
import { GITHUB_LOG_ONLY, GITHUB_REFUSED, NO_VAULT_GITHUB, NO_VAULT_GITHUB_TOKEN } from '../shared/ghLogin.ts';

type Env = Record<string, string | undefined>;

/** What the portal sends: the token and its vault name, or why there is none, and whether the computer's own login is refused. */
export interface OwnGithubToken {
  token?: string;
  /** "vault-lothsahn-github …abcd". */
  label?: string;
  missing?: string;
  vaultOnly?: boolean;
}

/** How long a first call after a start waits for the portal's token before it goes on without one. */
export const FIRST_TOKEN_WAIT_MS = 30_000;
const SAID_MAX = 500;

/**
 * A credential helper that answers nothing and says why on stderr, for a git call that has no vault token under
 * machines.githubVaultOnly: git then stops with "could not read Username" after our line. A public repository never asks.
 */
const REFUSING_HELPER = `!f() { test "$1" = get && echo "${NO_VAULT_GITHUB}" >&2; exit 1; }; f`;

export class OwnGithub {
  private now?: OwnGithubToken;
  private readonly said = new Set<string>();
  private log: (line: string) => void = () => undefined;
  private expects = false;
  private arrived: () => void = () => undefined;
  private first: Promise<void> = Promise.resolve();
  private answer: Promise<void> = Promise.resolve();

  /** The daemon calls this once at its start: from here a first call waits up to `waitMs` for the portal's token. */
  start(log: (line: string) => void, waitMs = FIRST_TOKEN_WAIT_MS): void {
    this.log = log;
    this.expects = true;
    this.answer = new Promise((resolve) => (this.arrived = resolve));
    this.first = this.answered(waitMs);
  }

  set(t: OwnGithubToken): void {
    if (t.token) addSecretValues([t.token], { recent: true });
    const words = (x: OwnGithubToken | undefined) => (x ? `${x.token ? x.label ?? 'a vault token' : `none (${x.missing ?? 'no reason given'})`}${x.vaultOnly ? '; own login refused' : ''}` : '');
    if (words(t) !== words(this.now)) this.log(`github: this daemon's own git and gh use ${t.token ? `${t.label ?? 'a vault token'} from the vault` : `no vault token: ${t.missing ?? 'the portal has none'}`}${t.vaultOnly ? "; the computer's own login is refused (machines.githubVaultOnly)" : ''} (w11633)`);
    this.now = t;
    this.arrived();
  }

  /** Settles when the portal has sent its first answer, or the wait for it is over. */
  ready(): Promise<void> {
    return this.first;
  }

  /**
   * Settles when the portal has sent its first answer, however long that takes, or after `maxMs`. For what can wait for a
   * link that comes up late (LothLaptop's token came 91 s and 117 s after two starts), so it never runs on the computer's login.
   */
  answered(maxMs?: number): Promise<void> {
    if (maxMs === undefined) return this.answer;
    return new Promise((resolve) => {
      const t = setTimeout(resolve, maxMs);
      t.unref?.();
      void this.answer.then(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  get token(): string | undefined {
    return this.now?.token;
  }

  get vaultOnly(): boolean {
    return this.now?.vaultOnly === true;
  }

  /** Says, once per `what`, that a call without a vault token uses the computer's own login, or is refused. */
  note(what: string): void {
    if (!this.expects || this.said.has(what) || this.said.size >= SAID_MAX) return;
    this.said.add(what);
    this.log(this.vaultOnly ? `github: ${what}: ${NO_VAULT_GITHUB} ${GITHUB_REFUSED}` : `github: ${what}: no vault GitHub token, so this computer's own login answers; machines.githubVaultOnly would refuse it ${GITHUB_LOG_ONLY}`);
  }

  /** What a gh call of the daemon's own adds to its environment. */
  env(what: string): Record<string, string> {
    if (this.now?.token) return { GH_TOKEN: this.now.token };
    this.note(what);
    return this.vaultOnly ? { GH_TOKEN: NO_VAULT_GITHUB_TOKEN } : {};
  }

  /** What a git call that reaches a remote adds to its environment; undefined: nothing. */
  gitEnv(args: readonly string[], env: Env): Env | undefined {
    if (!this.expects || env.GH_TOKEN) return undefined;
    if (this.now?.token) return { GH_TOKEN: this.now.token, ...githubCredentialEnv(env) };
    this.note(`git ${args.find((a) => /^[a-z][a-z-]+$/.test(a) && a !== 'git') ?? ''}`.trim());
    if (!this.vaultOnly) return undefined;
    const n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
    const key = 'credential.https://github.com.helper';
    return { [`GIT_CONFIG_KEY_${n}`]: key, [`GIT_CONFIG_VALUE_${n}`]: '', [`GIT_CONFIG_KEY_${n + 1}`]: key, [`GIT_CONFIG_VALUE_${n + 1}`]: REFUSING_HELPER, GIT_CONFIG_COUNT: String(n + 2), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };
  }
}

const vaults = new WeakMap<ProjectRun, OwnGithub>();
/** The one of the project whose work this is (server/projectRun.ts). Idle (adds nothing, says nothing) until a daemon starts it. */
export function ownGithub(): OwnGithub {
  const p = projectNow();
  const had = vaults.get(p);
  if (had) return had;
  const made = new OwnGithub();
  vaults.set(p, made);
  return made;
}

/** At the daemon's start, before its first fetch: the git calls of this project's work ask its ownGithub() from here on. */
export function useVaultGithub(log: (line: string) => void, waitMs?: number): void {
  const vault = ownGithub();
  vault.start(log, waitMs);
  setOwnGhEnv((what) => vault.env(what), (maxMs) => vault.answered(maxMs));
  setNetGitEnv({ ready: () => vault.ready(), env: (args, env) => vault.gitEnv(args, env) });
}

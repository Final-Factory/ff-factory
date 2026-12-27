/**
 * The vault GitHub token for the portal's deploy and set-up scripts (w11642, docs/vault.md 13.10). They run beside a portal
 * that may be down, so this opens its vault itself, as `fffctl vault` does (server/vaultCli.ts).
 *
 *   FF_TOKEN_FD=3 FFSB_CONFIG=<config.json> [FFF_VAULT_KEY_FILE=<key>] node server/deployToken.ts     3>&1 >/dev/null
 *
 * The answer goes to file descriptor 3 only, for a caller that keeps it in its memory: a run by hand prints no token. Lines:
 * "token <name …last4>" and then KEY=VALUE for git's environment (GH_TOKEN and the credential helper), or "missing <why>".
 *
 * It changes nothing on disk (it runs as root in the VM, and beside a running portal): a damaged file is a reason, not
 * something to mend here, which is why each is checked before the portal's own readers, which mend, open it.
 * No npm package is imported: an update runs it before npm ci. Callers: server/githubStep.ts, deploy/vm/guest/lib.sh.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MARKED_GITHUB_HELPER, githubCredentialEnv } from '../shared/gitCredential.ts';
import type { UserInfo } from '../shared/types.ts';
import { configPath, loadConfig } from './config.ts';
import { checkObject } from './durable.ts';
import { Identity } from './identity.ts';
import { VAULT_FILE, Vault, checkVault, keySource, unattributedPerson } from './vault.ts';

export type DeployToken = { token: string; label: string } | { missing: string };

/** A JSON file that is there and passes `check`; else why not. Never moves or mends it. */
function readable(file: string, what: string, check: (v: unknown) => string | undefined, absent: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? absent : `${what} cannot be read (${(e as NodeJS.ErrnoException).code})`;
  }
  try {
    return check(JSON.parse(text)) ? `${what} is damaged` : undefined;
  } catch {
    return `${what} is damaged`; // never the parser's message: it quotes the file
  }
}

/** The token for work nobody asked for by name: whose it is, as for a daemon's own git (GithubTokens.daemonToken, w11633). */
export function deployToken(env: NodeJS.ProcessEnv = process.env): DeployToken {
  const file = configPath();
  const noConfig = readable(file, 'config.json', checkObject, `first-time set-up: no portal config at ${file} yet, so no vault`);
  if (noConfig) return { missing: noConfig };
  const cfg = loadConfig();
  const vaultFile = path.join(cfg.dataDir, VAULT_FILE);
  const noVault = readable(vaultFile, 'the vault', checkVault, 'first-time set-up: this portal has no vault yet');
  if (noVault) return { missing: noVault };
  const key = env.FFF_VAULT_KEY_FILE ? { file: env.FFF_VAULT_KEY_FILE } : keySource(cfg, env);
  // The picks (which session is on which Claude account) are not for here: a name that is never there, so none is read or written.
  const vault = new Vault({ file: vaultFile, key: () => key, picksFile: path.join(cfg.dataDir, 'no-picks-for-the-deploy-token') });
  const s = vault.status();
  if (s.key !== 'loaded') return { missing: `the vault is locked: its key is ${s.key}${s.why ? ` (${s.why})` : ''}` };
  const users = (): UserInfo[] => {
    const raw = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'users.json'), 'utf8')) as { username: string; displayName?: string; role?: string }[];
    return raw.map((u) => ({ ...u, userId: u.username, displayName: u.displayName ?? u.username }) as unknown as UserInfo);
  };
  const people = [...new Set([unattributedPerson(cfg, 'intake'), new Identity(cfg, users).systemPayer().userId].filter((p): p is string => !!p))];
  for (const person of people) {
    const x = vault.githubFor(person);
    if (x) return { token: x.token, label: `${x.entry.name} …${x.entry.last4}` };
  }
  return { missing: `the vault has no usable GitHub token for ${people.join(' or ')}` };
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ');

/** What goes to the descriptor. */
export function answerText(t: DeployToken, prior: NodeJS.ProcessEnv = process.env): string {
  if ('missing' in t) return `missing ${oneLine(t.missing)}\n`;
  const env = { GH_TOKEN: t.token, ...githubCredentialEnv({ GIT_CONFIG_COUNT: prior.GIT_CONFIG_COUNT }, MARKED_GITHUB_HELPER) };
  return `token ${oneLine(t.label)}\n${Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join('')}`;
}

if (import.meta.main) {
  // Asked for by name: with no descriptor 3 of the caller's, that number can be one of node's own.
  if (process.env.FF_TOKEN_FD !== '3') {
    console.error('deployToken answers on file descriptor 3 only (FF_TOKEN_FD=3); it prints nothing here');
    process.exit(2);
  }
  let t: DeployToken;
  try {
    t = deployToken();
  } catch (e) {
    t = { missing: `the vault could not be opened (${(e as Error).message})` };
  }
  fs.writeSync(3, answerText(t));
}

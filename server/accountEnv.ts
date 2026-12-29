import { createHash } from 'node:crypto';

/**
 * What server/secrets.ts needs of an account, apart from server/usage.ts (w11818): usage.ts imports the Claude Agent SDK, and
 * secrets.ts is reached (through logRedact.ts and machine/usageHistory.ts) by the check threads (startChecksThread.ts), which
 * `worker.ts tools` also runs, from <root>/daemon/src, where there is no node_modules. Nothing here may import a package, nor a
 * module that does: server/w11818NoPackages.test.ts.
 */

/**
 * Environment variables that would make the CLI use something other than the stored claude.ai login.
 * Removed for the usage request only; the agents' environment is untouched.
 */
export const AUTH_ENV = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_SIMPLE',
];

/**
 * The usage request's environment: the agents' environment without the credentials that would shadow the stored
 * login. Also what an agent set to run on the stored login starts with (server/secrets.ts, docs/accounts.md).
 */
export function usageEnv<E extends Record<string, string | undefined>>(env: E): E {
  const out = { ...env };
  for (const k of AUTH_ENV) delete out[k];
  return out;
}

/** A token's account key: a hash prefix, so equal tokens are one account and the key reveals nothing. */
export const tokenKey = (token: string) => `token:${createHash('sha256').update(token).digest('hex').slice(0, 12)}`;

// w11878 (lothsahn: "Yes, stop agents syncing to the steam cloud entirely. It's why my steam cloud filled up"): a game an
// agent starts never talks to Steam. FFU reads FFU_NO_STEAM, FF1 FF_NO_STEAM. Every start path of an agent's shell, editor,
// player, timed run and long run puts both in last (withNoSteam), so a daemon.json "env", an env file or a caller turns
// neither off: there is no exception and no switch. What is started for a person gets neither (withoutNoSteam). Nothing is
// written to the computer's or the user's own environment. docs/machines.md "Agents' games stay off Steam".

export const NO_STEAM_ENV = { FFU_NO_STEAM: '1', FF_NO_STEAM: '1' } as const;

/** Windows' names are case-insensitive: another spelling is the same variable there. */
const NAME = /^FFU?_NO_STEAM$/i;

/** `env` less both variables, in any spelling: for a program a person uses. */
export function withoutNoSteam<E extends Record<string, string | undefined>>(env: E): E {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !NAME.test(k))) as E;
}

/** `env` with both set to 1, whatever it said before. */
export function withNoSteam<E extends Record<string, string | undefined>>(env: E): E & typeof NO_STEAM_ENV {
  return { ...withoutNoSteam(env), ...NO_STEAM_ENV };
}

/** Both variables as `env` really has them, for a run's log: these two only, never another name or value of `env`. */
export const noSteamLine = (env: Record<string, string | undefined>): string =>
  Object.keys(NO_STEAM_ENV).map((k) => `${k}=${env[k] ?? '(not set)'}`).join(' ');

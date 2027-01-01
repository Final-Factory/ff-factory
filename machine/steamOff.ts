// w11878 (lothsahn: "Yes, stop agents syncing to the steam cloud entirely. It's why my steam cloud filled up"): every
// Final Factory (FF1) editor and player an agent starts carries the game's own `-ffNoSteam` (game repo
// Assets/Scripts/Steam/SteamworksManager.cs, w2806), which wins over every other Steam setting there: the process never logs
// into Steam. A process that does is tracked by Steam as the game, and Steam then syncs the signed-in user's real save folder
// (Auto-Cloud), whatever FF_GAME_DATA_DIR says. There is no exception and no switch. The environment half is
// shared/noSteam.ts. A game or editor a person starts never passes here. docs/machines.md "Agents' games stay off Steam".

export const NO_STEAM_ARG = '-ffNoSteam';

/** `args` with the argument once and first: an argument before it that lacks its value (`-logFile`) cannot swallow it. */
export function withSteamOff(args: readonly string[]): string[] {
  return [NO_STEAM_ARG, ...args.filter((a) => a.toLowerCase() !== NO_STEAM_ARG.toLowerCase())];
}

/** A Unity editor's or the FF1 player's own binary, by file name: Windows, macOS, Linux. */
const GAME_BINARY = /^(unity(\.exe)?|finalfactory(\.exe|\.x86_64)?)$/i;
/** Programs that start the command in their own arguments. */
const WRAPPER = /^(env|timeout|gtimeout|nice|ionice|nohup|setsid|stdbuf|time|caffeinate|arch|taskpolicy|xvfb-run|systemd-run|prlimit)(\.exe)?$/i;
const baseOf = (p: string) => p.replace(/\\/g, '/').split('/').pop() ?? '';

/**
 * A command line (`unity-slot run -- <rest>`) with the argument right after the Unity or FF1 binary it starts, directly or
 * through a wrapper (`timeout 600 Unity ...`). Any other command is left as given: a script that starts Unity inside is not
 * seen here.
 */
export function commandWithSteamOff(rest: readonly string[]): string[] {
  const at = GAME_BINARY.test(baseOf(rest[0] ?? '')) ? 0 : WRAPPER.test(baseOf(rest[0] ?? '')) ? rest.findIndex((a) => GAME_BINARY.test(baseOf(a))) : -1;
  return at < 0 ? [...rest] : [...rest.slice(0, at + 1), ...withSteamOff(rest.slice(at + 1))];
}

const ON = /^(1|true|yes|on)$/i;

/**
 * The first argument that asks for Steam, or undefined: an automation player's Steam login (`-ffAutomationSteam true`; any
 * other value leaves it off), a Steam lobby to join or tag, or a launch through the Steam client.
 */
export function steamAskIn(args: readonly string[]): string | undefined {
  return args.find((a, i) => {
    const t = a.trim();
    if (/^-ffAutomationSteam$/i.test(t)) return ON.test((args[i + 1] ?? '').trim());
    return /^(-ffAutomationSteamLobby(Tag)?|\+connect_lobby|-applaunch)$/i.test(t) || /^steam:\/\//i.test(t);
  });
}

export const steamAskText = (arg: string) =>
  `${arg} asks for Steam, and no game an agent starts may use it (w11878, lothsahn: "stop agents syncing to the steam cloud entirely"); there is no exception. Run it without Steam (LAN, localhost or Relay).`;

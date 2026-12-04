/**
 * The game ports' firewall on Linux and macOS, read side (w8274; scripts/worker/gamePorts.ts runs the root step). Here in
 * machine/ because the daemon reads it (helperBaseline.ts readUnixHelpers) and its code is `git archive` of server, shared
 * and machine only (scripts/worker/worker.ts): an import of scripts/worker from machine/ stopped every test daemon from
 * starting (PR #1983's first worker-update run). The daemon has no step script, so it cannot tell a stale step from a
 * current one: it reads any recorded step as current, and the installer, which has the script, says stale.
 */
import fs from 'node:fs';
import path from 'node:path';

// Linux and macOS paths, read the same on any OS (a test run on Windows too).
const pjoin = path.posix.join;

export const GAME_PORTS_FIRST = 7777;
export const GAME_PORTS_LAST = 9999;
export const TAILNET = ['100.64.0.0/10', 'fd7a:115c:a1e0::/48'] as const;
export const MAC_GAME_PORTS_DIR = '/Library/Application Support/FFFactoryGamePorts';
export const MAC_GAME_PORTS_LABEL = 'com.finalfactory.gameports';
export const MAC_GAME_PORTS_PLIST = `/Library/LaunchDaemons/${MAC_GAME_PORTS_LABEL}.plist`;
export const MAC_GAME_PORTS_ANCHOR = 'com.apple/ffw.gameports';
export const LINUX_GAME_PORTS_DIR = '/usr/local/libexec/ffw-gameports';
export const LINUX_GAME_PORTS_UNIT = '/etc/systemd/system/ffw-gameports.service';
export const LINUX_GAME_PORTS_TIMER = '/etc/systemd/system/ffw-gameports.timer';
export const LINUX_GAME_PORTS_TABLE = 'inet ffw_gameports';

/** The one pf rule the anchor holds, as `pfctl -a com.apple/ffw.gameports -sr` prints it (and the step reads it back). */
export const MAC_DROP_RULE = `block drop in quick on ! lo0 proto udp from ! <ffw_tailnet> to any port ${GAME_PORTS_FIRST}:${GAME_PORTS_LAST}`;
/** The nft rule that drops, as `nft list table inet ffw_gameports` prints it, counters aside. */
export const LINUX_DROP_RE = new RegExp(`udp dport ${GAME_PORTS_FIRST}-${GAME_PORTS_LAST} counter packets \\d+ bytes \\d+ drop`);

/** The folder of the step's files on this OS, or undefined where there is none (Windows: firewall.ps1's rules). */
export function gamePortsDir(platform: NodeJS.Platform = process.platform): string | undefined {
  return platform === 'darwin' ? MAC_GAME_PORTS_DIR : platform === 'linux' ? LINUX_GAME_PORTS_DIR : undefined;
}

const readOrUndefined = (f: string) => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return undefined;
  }
};

/**
 * Whether this install's step is the one in place, read without root (its folder, version and unit, timer or plist are
 * world-readable): `current`, `stale` (another version: the next install or update with a terminal replaces it) or `missing`.
 * `sha` undefined (the daemon, which has no step script): any recorded version counts as current.
 */
export function gamePortsState(platform: NodeJS.Platform = process.platform, sha?: string, read: (p: string) => string | undefined = readOrUndefined, exists: (p: string) => boolean = fs.existsSync): 'current' | 'stale' | 'missing' {
  const dir = gamePortsDir(platform);
  if (!dir) return 'missing';
  const runner = platform === 'darwin' ? [MAC_GAME_PORTS_PLIST] : [LINUX_GAME_PORTS_UNIT, LINUX_GAME_PORTS_TIMER];
  const version = read(pjoin(dir, 'version'))?.trim();
  if (version === undefined && !runner.some((f) => exists(f))) return 'missing';
  return (sha === undefined ? version !== undefined : version === sha) && runner.every((f) => exists(f)) ? 'current' : 'stale';
}


/** The loader's `status`, read: when it last ran, its verdict, pf's state (macOS) and the rules it read back. */
export interface GamePortsStatus {
  at?: string;
  load?: string;
  pf?: string;
  /** macOS: whether pf's main ruleset held Apple's `anchor "com.apple/*"`, through which ours is evaluated (yes or no). */
  mainAnchor?: string;
  rules: string;
}

export function parseGamePortsStatus(text: string | undefined): GamePortsStatus | undefined {
  if (text === undefined) return undefined;
  const at = /^at (\S+)$/m.exec(text)?.[1];
  const load = /^load (\S+)$/m.exec(text)?.[1];
  const pf = /^pf (\S+)$/m.exec(text)?.[1];
  const mainAnchor = /^main-anchor (\S+)$/m.exec(text)?.[1];
  const i = text.indexOf('\nrules:\n');
  return { ...(at ? { at } : {}), ...(load ? { load } : {}), ...(pf ? { pf } : {}), ...(mainAnchor ? { mainAnchor } : {}), rules: i < 0 ? '' : text.slice(i + 8) };
}

/** The flag's value when the rules are in and read back: the ok value. */
export const GAME_PORTS_OK = 'ok (tailnet only)';
/** Before lothsahn's go, a machine nobody put them on reads so: said on list_machines, never drift. */
export const GAME_PORTS_NONE = 'none (w8274: put in per machine until the rollout)';
/** The loader runs every hour: a status older than this says it stopped. */
const STALE_MS = 3 * 3_600_000;

/**
 * `install.gamePorts` (helperBaseline.ts readUnixHelpers, list_machines): ok when the step is current and its loader's last
 * read-back (within three hours) holds our drop rule (and pf is on, on a Mac); else what is off.
 */
export function gamePortsFlag(platform: NodeJS.Platform, state: 'current' | 'stale' | 'missing', status: GamePortsStatus | undefined, now = Date.now()): string {
  if (state === 'missing') return GAME_PORTS_NONE;
  if (!status) return 'unread (no status)';
  const why: string[] = [];
  if (status.load !== 'ok') why.push(`load ${status.load ?? 'unread'}`);
  if (platform === 'darwin' && status.pf !== 'Enabled') why.push(`pf ${status.pf ?? 'unread'}`);
  if (platform === 'darwin' && status.mainAnchor !== 'yes') why.push(status.mainAnchor === 'no' ? 'pf\'s main ruleset has no anchor "com.apple/*"' : 'main anchor unread');
  const has = platform === 'darwin' ? status.rules.split('\n').some((l) => l.trim() === MAC_DROP_RULE) : LINUX_DROP_RE.test(status.rules);
  if (!has) why.push('drop rule missing');
  const t = status.at ? Date.parse(status.at) : NaN;
  if (!Number.isFinite(t) || now - t > STALE_MS) why.push(`last loaded ${status.at ?? 'never'}`);
  if (why.length) return `not loaded (${why.join(', ')})`;
  return state === 'stale' ? `${GAME_PORTS_OK}; stale step (the next install or update at a terminal replaces it)` : GAME_PORTS_OK;
}

/** This computer's `install.gamePorts`, read unelevated; undefined on Windows (firewall.ps1's rules are read there). */
export function readGamePorts(platform: NodeJS.Platform = process.platform, read: (p: string) => string | undefined = readOrUndefined, exists: (p: string) => boolean = fs.existsSync, now = Date.now(), sha?: string): string | undefined {
  const dir = gamePortsDir(platform);
  if (!dir) return undefined;
  const state = gamePortsState(platform, sha, read, exists);
  return gamePortsFlag(platform, state, state === 'missing' ? undefined : parseGamePortsStatus(read(pjoin(dir, 'status'))), now);
}

/** Root's own remover, written by the step beside the rules: `sudo /bin/sh <this>` takes everything of ours out. */
export function gamePortsRemover(platform: NodeJS.Platform = process.platform): string | undefined {
  const dir = gamePortsDir(platform);
  return dir ? pjoin(dir, 'remove.sh') : undefined;
}

/** What the uninstall removes, as root.json records it (`outside` kind `game-ports`). */
export function gamePortsOutsideName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' ? `pf anchor ${MAC_GAME_PORTS_ANCHOR} (${MAC_GAME_PORTS_LABEL})` : `nftables table ${LINUX_GAME_PORTS_TABLE} (ffw-gameports.timer)`;
}

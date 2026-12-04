/**
 * The game ports' firewall on Linux and macOS (w8274, following w8248's Windows rules; docs/worker-install.md "The game
 * ports on Linux and macOS (w8274)"). lothsahn: "we should still lock down external access of the worker stuff like ssh and
 * game port... make sure that any changes that we fix apply to all daemons across all operating systems as agreed."
 *
 * Inbound UDP 7777-9999 (UnityTransport: the Unity editor's play mode and the player slots, audit w8243) is dropped unless it
 * comes from the tailnet or loopback, on every network: Linux and macOS have no network profile to tell home from public.
 * macOS: the pf anchor com.apple/ffw.gameports, loaded at boot and hourly by the LaunchDaemon com.finalfactory.gameports.
 * Linux: the nftables table inet ffw_gameports, loaded by ffw-gameports.service at boot and ffw-gameports.timer hourly.
 * Made by root (gamePortsStep.sh, through sudo, the script on its command line as baselineStep.sh is) and read back here
 * unelevated from the loader's world-readable `status`.
 *
 * Rollout (lothsahn's lockout rule): an install or update puts it in only when asked (`--game-ports`, or the `game-ports`
 * command); once a machine has it, every install or update with a terminal or as root keeps it current. Every machine gets
 * it only after lothsahn's go, in a PR of its own.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Linux and macOS paths, read the same on any OS (a test run on Windows too).
const pjoin = path.posix.join;

export const GAME_PORTS_STEP_SRC = path.join(import.meta.dirname, 'gamePortsStep.sh');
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

/** The step's text and its SHA-256 (the version the step records in its folder). */
export function gamePortsStep(src = GAME_PORTS_STEP_SRC): { script: string; sha: string } {
  const script = fs.readFileSync(src, 'utf8');
  return { script, sha: crypto.createHash('sha256').update(script).digest('hex') };
}

/** The folder of the step's files on this OS, or undefined where there is none (Windows: firewall.ps1's rules). */
export function gamePortsDir(platform: NodeJS.Platform = process.platform): string | undefined {
  return platform === 'darwin' ? MAC_GAME_PORTS_DIR : platform === 'linux' ? LINUX_GAME_PORTS_DIR : undefined;
}

/** sudo's arguments: the step's text on its command line, read here from this install's own code; /bin/sh by its full path. */
export function gamePortsStepArgs(action: 'add' | 'remove', step = gamePortsStep()): string[] {
  return ['--', '/bin/sh', '-c', step.script, 'ffw-game-ports', action, ...(action === 'add' ? [step.sha] : [])];
}

/** Runs the root step through sudo (its password from the terminal, or none as root). Resolves to its exit code. */
export function runGamePortsStep(action: 'add' | 'remove', o: { sudoFlags?: string[] } = {}): Promise<number> {
  const args = gamePortsStepArgs(action);
  return new Promise((resolve) => {
    const child = spawn('/usr/bin/sudo', [...(o.sudoFlags ?? []), '-p', 'The game ports, tailnet only (w8274): password for %u: ', ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', () => resolve(127));
    child.on('exit', (code) => resolve(code ?? 1));
  });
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
 */
export function gamePortsState(platform: NodeJS.Platform = process.platform, sha = gamePortsStep().sha, read: (p: string) => string | undefined = readOrUndefined, exists: (p: string) => boolean = fs.existsSync): 'current' | 'stale' | 'missing' {
  const dir = gamePortsDir(platform);
  if (!dir) return 'missing';
  const runner = platform === 'darwin' ? [MAC_GAME_PORTS_PLIST] : [LINUX_GAME_PORTS_UNIT, LINUX_GAME_PORTS_TIMER];
  const version = read(pjoin(dir, 'version'))?.trim();
  if (version === undefined && !runner.some((f) => exists(f))) return 'missing';
  return version === sha && runner.every((f) => exists(f)) ? 'current' : 'stale';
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
  let s: string;
  try {
    s = sha ?? gamePortsStep().sha;
  } catch {
    return 'unread (no step script)';
  }
  const state = gamePortsState(platform, s, read, exists);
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

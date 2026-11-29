// The machine config (w6949; lothsahn, 2026-11-29: "All differences between machines should be recorded in the config
// files. There shoudln't be differences outside there--that way the install can take thge config and setup the machine",
// and "The config file should be stored on the machine, but outside the V:. It should be located on the main drive where
// config files should go for a program based on the OS"): one machine.json per worker, at the OS's standard place for a
// program's config (machineConfigPath), holding every value chosen for that machine. The installer and every update are
// to read it and converge daemon.json and the machine to it (the enforce stage); root.json, devdrive.json and the slot
// configs stay derived state the installer rewrites. Design: docs/machine-config.md.
//
// Warn stage (this file's first form): the config is read and compared, never written; nothing acts on it. The daemon
// reports where daemon.json is off it (MachineConfigReport, its hello's info.machineConfig), the portal where its own
// record is off it, and both say which differences between machines of one OS lie outside the config.

import path from 'node:path';
import { FEATURE_KEYS, flagValue, type Drift } from './machineBaseline.ts';

export const MACHINE_CONFIG_VERSION = 1;

/**
 * Where machine.json lives: the OS's place for a program's machine config, outside the ffw root, on the system drive.
 * Windows: %ProgramData%\FinalFactory\machine.json, beside player-slots.json (the daemon's own account can create files
 * there unelevated: BUILTIN\Users has create-files on the folder and CREATOR OWNER full control of what it creates,
 * measured on BEAST 2026-11-28 with icacls). macOS: ~/Library/Application Support/FinalFactory/machine.json, the user's
 * Application Support, since the daemon is a LaunchAgent running as the user and /Library/Application Support is
 * root-owned (writing there takes sudo). Linux: $XDG_CONFIG_HOME/finalfactory/machine.json (~/.config when unset or not
 * absolute, as the XDG Base Directory spec says), since the daemon is a systemd --user unit and /etc takes root.
 */
export function machineConfigPath(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === 'win32') return path.win32.join(env.ProgramData || 'C:\\ProgramData', 'FinalFactory', 'machine.json');
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'FinalFactory', 'machine.json');
  const xdg = env.XDG_CONFIG_HOME && path.posix.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.posix.join(home, '.config');
  return path.posix.join(xdg, 'finalfactory', 'machine.json');
}

/**
 * The daemon.json keys outside FEATURE_KEYS that are a choice made for one machine, so the config holds them too:
 * timing, the sweeps, the portal host's guard, a GPU machine's voice, a machine's own CI runner folders, and what the
 * installer takes as options or a person set by hand (the daemon's extra environment, the Unity editor folder and
 * executable, the Unity MCP server, the Unity slots mailbox; w6950 review F4). Sizing (`sandboxes`) is the config's
 * portal section (PORTAL_SIZING_KEYS), which daemon.json's copy must match.
 */
export const DAEMON_CHOICE_KEYS = [
  'sandboxIdleStopMinutes',
  'sessionSweep',
  'cleanup',
  'hostGuard',
  'voice',
  'ownRunners',
  'env',
  'unityEditorRoot',
  'unityPath',
  'unityMcpServer',
  'unitySlotsDir',
] as const;

/**
 * daemon.json's switch for this file's stage (`machine_update machine_config`): a feature key the baseline compares, never
 * in the file, so a file cannot turn its own enforcement on or off.
 */
export const SWITCH_DAEMON_KEYS: readonly string[] = ['machineConfig'];

/** Every daemon.json key the config's daemon section holds: the feature switches and the choices above. */
export const CONFIG_DAEMON_KEYS: readonly string[] = [...FEATURE_KEYS, ...DAEMON_CHOICE_KEYS].filter((k) => !SWITCH_DAEMON_KEYS.includes(k));

/**
 * daemon.json keys the installer derives, never chosen per machine, so the config does not hold them, each for its
 * reason. A literal list, not "the rest" (w6950 review F4): a new DaemonConfig key fails the test until someone puts it in
 * exactly one of CONFIG_DAEMON_KEYS, DERIVED_DAEMON_KEYS and SECRET_DAEMON_KEYS.
 */
export const DERIVED_DAEMON_KEYS: readonly string[] = [
  // The layout: the root's folders, written from the root (scripts/worker/worker.ts layoutOf, daemonJson).
  'root',
  'repoPath',
  'appDir',
  'tempDir',
  'maxEventsFile',
  'configFile',
  'slotQueueDir',
  // The installer finds it: the Dev Drive's or the root's other roots (daemonJson drops a carried one on the drive).
  'extraRoots',
  // The claude the install probed.
  'claude',
  // Identity and the portal: the config's own `id` is compared; the URL and a relocation are the portal's.
  'id',
  'portalUrl',
  'previousPortalUrl',
  'relocatedAt',
  // The credential's file, inside <root>/secrets (the credential itself is SECRET_DAEMON_KEYS).
  'tokenFile',
  // Retired: the installer drops it (w536).
  'maxSessions',
  // Sizing: compared with the config's portal section (daemonConfigDrift).
  'sandboxes',
  // Tests only (updateOrigin, w5516's update e2e).
  'updateOrigin',
];

/** daemon.json keys that hold a secret: never in the config, never printed. */
export const SECRET_DAEMON_KEYS: readonly string[] = ['token'];

/** The pool's sizing, in the portal record (what the daemon runs by, w2474) and in daemon.json's `sandboxes`. */
export const PORTAL_SIZING_KEYS = ['maxSandboxes', 'maxAgentsPerSandbox', 'maxUnity', 'maxSandboxAgents', 'diskWarnGB', 'diskCriticalGB'] as const;

/**
 * The config's portal section: the portal's record of the machine (sizing and pool extras, add_machine and
 * machine_update), the hard-coded sets in server/machines.ts (NO_TIMED_RUNS, NO_PLAYERS) and config.json's machines
 * section (personPlay, with server/config.ts PERSON_PLAY_DEFAULTS; activityPause; cleanup), each as its effective value.
 */
export const PORTAL_CONFIG_KEYS = [
  ...PORTAL_SIZING_KEYS,
  'librarySeed',
  'librarySeedCopy',
  'librarySeedGB',
  'unityBelowNormal',
  'slotRepos',
  'commitCheck',
  'protectedPaths',
  'noTimedRuns',
  'noPlayers',
  'playOnly',
  'noSsh',
  'personPlay',
  'activityPause',
  'cleanup',
] as const;

/** The holds a person put on one machine, which no machine_update may lift (`holds`). */
export const HOLD_KEYS = ['systemSettings'] as const;

/**
 * The machines whose system settings are on hold today, and why (server/opsWorker.ts refuses runner_priority enforce
 * there). Moved here from opsWorker.ts (w6949) so the config's seed and the refusal read one list; lifting one is a code
 * change its person approves.
 */
export const SYSTEM_SETTINGS_HOLDS: Readonly<Record<string, string>> = {
  beast: "Ben's hold on BEAST's system settings (w6163)",
};

export interface MachineConfig {
  version: number;
  /** The machine's id, as daemon.json's `id`. */
  id: string;
  /** daemon.json's chosen keys (CONFIG_DAEMON_KEYS), as daemon.json holds them. A key left out is unset there. */
  daemon: Record<string, unknown>;
  /** The portal's values for this machine (PORTAL_CONFIG_KEYS), each as its effective value. */
  portal: Record<string, unknown>;
  /** The machine's holds (HOLD_KEYS): a reason each. */
  holds: Record<string, string>;
}

/** A key name that would hold a secret: refused anywhere in the file, and only its name is ever said. */
const SECRET_NAME = /token|secret|password|passwd|credential|api[-_]?key|private[-_]?key|cookie/i;

/** The first secret-looking key name anywhere in `v` ("daemon.voice.apiKey"), else undefined. */
export function secretKeyIn(v: unknown, at = ''): string | undefined {
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) {
      const s = secretKeyIn(x, `${at}[${i}]`);
      if (s) return s;
    }
    return undefined;
  }
  if (!v || typeof v !== 'object') return undefined;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const here = at ? `${at}.${k}` : k;
    if (SECRET_NAME.test(k)) return here;
    const s = secretKeyIn(x, here);
    if (s) return s;
  }
  return undefined;
}

/** Where a JSON parse failed, as "line L column C" (from the message's position only), else "a parse error": no text of the file. */
export function jsonErrorAt(text: string, e: Error): string {
  const m = /position (\d+)/.exec(e.message);
  if (!m) return /end of (JSON )?input|Unexpected end/i.test(e.message) ? 'it ends early' : 'a parse error';
  const before = text.slice(0, Number(m[1])).split(/\r?\n/);
  return `at line ${before.length} column ${before[before.length - 1].length + 1}`;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * machine.json's text as a config, or why not. Refused, and read no further: a secret-looking key anywhere (named, its
 * value never said), another version, a missing id, a section that is not an object, a key no section knows.
 */
export function parseMachineConfig(text: string): { config: MachineConfig } | { error: string; refused?: true } {
  let j: unknown;
  try {
    j = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    // Never the parser's message: V8 quotes the file's text in it, which can be a secret's value (w6950 review F1).
    return { error: `not JSON (${jsonErrorAt(text, e as Error)})` };
  }
  if (!isObject(j)) return { error: 'not a JSON object' };
  const secret = secretKeyIn(j);
  if (secret) return { error: `it holds a secret-looking key, ${secret}: secrets stay in the secrets folder and the vault`, refused: true };
  if (j.version !== MACHINE_CONFIG_VERSION) return { error: `version ${typeof j.version === 'number' ? j.version : `of type ${typeof j.version}`}, not ${MACHINE_CONFIG_VERSION}` };
  if (typeof j.id !== 'string' || !j.id) return { error: 'no id' };
  const known: Record<string, readonly string[]> = { daemon: CONFIG_DAEMON_KEYS, portal: PORTAL_CONFIG_KEYS, holds: HOLD_KEYS };
  for (const k of Object.keys(j)) if (!['version', 'id', ...Object.keys(known)].includes(k)) return { error: `unknown key ${k}` };
  for (const [s, keys] of Object.entries(known)) {
    if (j[s] !== undefined && !isObject(j[s])) return { error: `${s} is not an object` };
    const odd = Object.keys((j[s] as Record<string, unknown> | undefined) ?? {}).find((k) => !keys.includes(k));
    if (odd) return { error: `${s}.${odd} is not a key the ${s} section holds` };
  }
  const holds = (j.holds as Record<string, unknown> | undefined) ?? {};
  const odd = Object.entries(holds).find(([, v]) => typeof v !== 'string');
  if (odd) return { error: `holds.${odd[0]} is not a reason (text)` };
  return { config: { version: MACHINE_CONFIG_VERSION, id: j.id, daemon: { ...((j.daemon as object) ?? {}) }, portal: { ...((j.portal as object) ?? {}) }, holds: holds as Record<string, string> } };
}

/**
 * The config the installer writes where a machine has none (the enforce stage), from today's values, so nothing changes
 * at rollout: daemon.json's chosen keys as it has them, the portal's effective values (undefined left out) and the holds.
 */
export function seedMachineConfig(o: { id: string; daemon: Record<string, unknown>; portal: Record<string, unknown>; holds?: Record<string, string> }): MachineConfig {
  const pick = (from: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(keys.filter((k) => from[k] !== undefined).map((k) => [k, from[k]]));
  return { version: MACHINE_CONFIG_VERSION, id: o.id, daemon: Object.fromEntries(Object.entries(pick(o.daemon, CONFIG_DAEMON_KEYS)).filter(([, v]) => !secretKeyIn(v))), portal: pick(o.portal, PORTAL_CONFIG_KEYS), holds: { ...(o.holds ?? {}) } };
}

// ---------------------------------------------------------------- enforce stage (w6949, docs/machine-config.md)

/** daemon.json `machineConfig`: warn (unset) reports only; enforce has every update converge daemon.json to the file. */
export type MachineConfigMode = 'warn' | 'enforce';
export function machineConfigMode(v: unknown): MachineConfigMode {
  return v === 'enforce' ? 'enforce' : 'warn';
}

/**
 * The worker fence that must be on before the file is acted on (w6950 review F6): with it off, a worker could have
 * written the file. Windows' Low integrity cannot write up into ProgramData's Medium folder; Seatbelt and Landlock allow
 * writes only to listed folders, and the config's folder is none of them.
 */
/**
 * The fence keys of every OS (w6958 review): the file never sets or unsets one, so a file without them cannot turn a fence
 * off and hold every later update; only a person's machine_update flag moves a fence, and the write-back records it.
 */
export const FENCE_DAEMON_KEYS: readonly string[] = ['workerIntegrity', 'workerFence', 'writeLock'];

export function workerFenceOf(platform: NodeJS.Platform): { key: string; want: unknown } {
  if (platform === 'win32') return { key: 'workerIntegrity', want: 'low' };
  if (platform === 'darwin') return { key: 'workerFence', want: 'seatbelt' };
  return { key: 'writeLock', want: true };
}

/** How the file was read for the converge step. */
export type MachineConfigRead = { state: 'missing' } | { state: 'unreadable'; reason: string } | { state: 'read'; text: string };

export interface MachineConfigConverge {
  mode: MachineConfigMode;
  /** daemon.json's settings to carry into the update: the file's chosen keys over the old ones (or the old ones, held). */
  daemon: Record<string, unknown>;
  /** What the file changed, one line each; a value with a secret-looking key is not shown. */
  changed: string[];
  /** Fence keys where the file differs and daemon.json's value was kept (FENCE_DAEMON_KEYS), one line each. */
  kept?: string[];
  /** Write the file after the update from this base, its daemon section from daemon.json as written (machineConfigAfter). */
  base?: MachineConfig;
  /** Why the file was not acted on: the update goes on with daemon.json as it was. */
  held?: string;
  /** There was no file: it is seeded, and written even if one with the same bytes appeared since (its owner was never checked, w7038 review F5). */
  seeded?: boolean;
}

/** A daemon.json value the file can never hold: one with a secret-looking key inside (an `env` with a token). */
const secretHeld = (v: unknown) => !!secretKeyIn(v);

/**
 * The enforce stage's step before an update writes daemon.json. warn: nothing. enforce: the file's daemon section replaces
 * daemon.json's chosen keys (a key left out is unset), except values holding a secret-looking key, which stay in daemon.json
 * only, and the fence keys, which the file never moves (FENCE_DAEMON_KEYS). No file yet: the update seeds it from today's values, so nothing changes. A file it cannot trust (the fence off, not
 * read, refused, another machine's, an owner that is not the daemon's account or an administrator) is held: nothing is
 * changed from it and the update goes on, so a bad file never stops an update (the recovery: docs/machine-config.md).
 */
export function convergeDaemonConfig(o: { daemon: Record<string, unknown>; id: string; platform: NodeJS.Platform; read: MachineConfigRead; ownerProblem?: string }): MachineConfigConverge {
  const mode = machineConfigMode(o.daemon.machineConfig);
  const keep = (held?: string): MachineConfigConverge => ({ mode, daemon: o.daemon, changed: [], ...(held ? { held } : {}) });
  if (mode === 'warn') return keep();
  const fence = workerFenceOf(o.platform);
  if (o.daemon[fence.key] !== fence.want) return keep(`the worker fence is off here (daemon.json ${fence.key} is not ${JSON.stringify(fence.want)}), so a worker could have written the file (w6950 review F6)`);
  if (o.read.state === 'missing') return { mode, daemon: o.daemon, changed: [], seeded: true, base: seedMachineConfig({ id: o.id, daemon: o.daemon, portal: {}, holds: machineHoldsOf(o.id) }) };
  if (o.read.state === 'unreadable') return keep(`the file could not be read (${o.read.reason})`);
  if (o.ownerProblem) return keep(o.ownerProblem);
  const p = parseMachineConfig(o.read.text);
  if ('error' in p) return keep(`the file is ${p.refused ? 'refused' : 'not a config'}: ${p.error}`);
  if (p.config.id.toLowerCase() !== o.id.toLowerCase()) return keep(`the file is for machine ${JSON.stringify(p.config.id)}, not ${o.id}`);
  const next = { ...o.daemon };
  const changed: string[] = [];
  const kept: string[] = [];
  const shown = (v: unknown) => (v === undefined ? 'unset' : secretHeld(v) ? 'a value with a secret-looking key, not shown' : short(flagValue(v)));
  for (const k of CONFIG_DAEMON_KEYS) {
    if (secretHeld(o.daemon[k])) continue;
    const want = p.config.daemon[k];
    if (flagValue(want) === flagValue(o.daemon[k])) continue;
    if (FENCE_DAEMON_KEYS.includes(k)) {
      kept.push(`${k}: daemon.json ${shown(o.daemon[k])} kept (the file says ${shown(want)}; a fence moves only by machine_update)`);
      continue;
    }
    changed.push(`${k}: ${shown(o.daemon[k])} -> ${shown(want)}`);
    if (want === undefined) delete next[k];
    else next[k] = want;
  }
  return { mode, daemon: next, changed, ...(kept.length ? { kept } : {}), base: p.config };
}

/**
 * The file an enforcing update writes: its base with the daemon section from daemon.json as written, so a machine_update
 * flag lands in the file too and the next update keeps it. Values holding a secret-looking key are left out (`secretOnly`).
 */
export function machineConfigAfter(base: MachineConfig, after: Record<string, unknown>): { config: MachineConfig; secretOnly: string[] } {
  const secretOnly = CONFIG_DAEMON_KEYS.filter((k) => after[k] !== undefined && secretHeld(after[k]));
  const daemon = Object.fromEntries(CONFIG_DAEMON_KEYS.filter((k) => after[k] !== undefined && !secretHeld(after[k])).map((k) => [k, after[k]]));
  return { config: { ...base, daemon, holds: { ...machineHoldsOf(base.id), ...base.holds } }, secretOnly };
}

/**
 * w6950 review F6: the folder of a machine's config file, from the path its daemon reported (either OS's separators, as the
 * portal may run on another OS), for the agent tool guard's protected paths: a worker neither writes nor names it (it reads
 * the file's drift through list_machines). Undefined for no path or a bare file name.
 */
export function machineConfigFolder(file: string | undefined): string | undefined {
  const m = file ? /^(.*)[\\/][^\\/]+$/.exec(file) : null;
  return m && m[1] ? m[1] : undefined;
}

/** The holds a machine has today (SYSTEM_SETTINGS_HOLDS), for its seed. */
export function machineHoldsOf(id: string): Record<string, string> {
  const h = SYSTEM_SETTINGS_HOLDS[id.toLowerCase()];
  return h ? { systemSettings: h } : {};
}

const MAX_ITEMS = 20;
const short = (s: string) => (s.length > 60 ? `${s.slice(0, 59)}…` : s);

/**
 * Where daemon.json is off the config, key by key ("storeLock: config \"on\", daemon.json \"off\""): the chosen keys,
 * the pool's sizing in daemon.json's `sandboxes` against the config's portal section, and the id. Values are compared as
 * the baseline compares them (flagValue: sorted JSON, the root and home as <root> and <home>).
 */
export function daemonConfigDrift(c: MachineConfig, daemon: Record<string, unknown>, o: { root?: string; home?: string } = {}): string[] {
  const out: string[] = [];
  if (typeof daemon.id === 'string' && daemon.id.toLowerCase() !== c.id.toLowerCase()) out.push(`id: config ${JSON.stringify(c.id)}, daemon.json ${JSON.stringify(daemon.id)}`);
  for (const k of CONFIG_DAEMON_KEYS) {
    // A value with a secret-looking key (an `env` with a token) is compared but never printed (w6950 review F3).
    const shown = (v: unknown) => (secretKeyIn(v) ? 'a value with a secret-looking key, not shown' : short(flagValue(v, o)));
    if (flagValue(c.daemon[k], o) !== flagValue(daemon[k], o)) out.push(`${k}: config ${shown(c.daemon[k])}, daemon.json ${shown(daemon[k])}`);
  }
  const pool = isObject(daemon.sandboxes) ? daemon.sandboxes : undefined;
  if (pool) {
    for (const k of PORTAL_SIZING_KEYS) {
      // daemon.json names the agent total maxAgents (the pool's settings); the record names it maxSandboxAgents.
      const have = pool[k === 'maxSandboxAgents' ? 'maxAgents' : k];
      if (have === undefined || c.portal[k] === undefined) continue;
      if (flagValue(have) !== flagValue(c.portal[k])) out.push(`sandboxes.${k}: config ${flagValue(c.portal[k])}, daemon.json ${flagValue(have)}`);
    }
  }
  return out;
}

/** Where the portal's effective values for the machine are off the config's portal section and holds. */
export function portalConfigDrift(c: MachineConfig, portal: Record<string, unknown>, holds: Record<string, string>): string[] {
  const out: string[] = [];
  for (const k of PORTAL_CONFIG_KEYS) {
    const want = flagValue(c.portal[k]);
    const have = flagValue(portal[k]);
    if (want !== have) out.push(`${k}: config ${short(want)}, portal ${short(have)}`);
  }
  for (const k of HOLD_KEYS) if ((c.holds[k] ?? '') !== (holds[k] ?? '')) out.push(`holds.${k}: config ${c.holds[k] ? 'set' : 'unset'}, portal ${holds[k] ? 'set' : 'unset'}`);
  return out;
}

/** daemon.json keys no list knows (hand-set, or left by an older install): a difference outside the config. */
export function unknownDaemonKeys(daemon: Record<string, unknown>): string[] {
  const known = new Set<string>([...CONFIG_DAEMON_KEYS, ...DERIVED_DAEMON_KEYS, ...SECRET_DAEMON_KEYS, ...SWITCH_DAEMON_KEYS, 'sandboxes']);
  return Object.keys(daemon).filter((k) => !known.has(k)).sort();
}

/**
 * The keys on which this machine differs from the other machines of its OS (baselineDrift) that the config does not
 * hold: tool versions and the installer's helpers (install.*), which every machine of an OS must share, and any other key
 * not a config key. The enforce switch (SWITCH_DAEMON_KEYS) is a per-machine choice set by machine_update, never in the file,
 * so it is inside too (w7038). The rule says there are none (lothsahn: "There shoudln't be differences outside there").
 */
export function driftOutsideConfig(id: string, drifts: Drift[] | undefined): string[] {
  const inside = (key: string) => (key.startsWith('flag.') && [...CONFIG_DAEMON_KEYS, ...SWITCH_DAEMON_KEYS].includes(key.slice(5))) || (key.startsWith('portal.') && ['librarySeed', 'belowNormal', 'slotRepos', 'commitCheck'].includes(key.slice(7)));
  return (drifts ?? []).filter((d) => d.values.some((v) => v.machines.includes(id)) && !inside(d.key)).map((d) => d.key);
}

/** What a daemon reports of its machine config (its hello's info.machineConfig, warn stage). */
export interface MachineConfigReport {
  path: string;
  /** ok: read; missing: no file yet; unreadable: not a config (why); refused: a secret-looking key (named in why). */
  state: 'ok' | 'missing' | 'unreadable' | 'refused';
  why?: string;
  /** daemonConfigDrift's lines (state ok only). */
  daemon: string[];
  /** unknownDaemonKeys (whatever the state). */
  unknown: string[];
  /** The config's portal section and holds (state ok only), for the portal to compare with its own. */
  portal?: Record<string, unknown>;
  holds?: Record<string, string>;
}

/** The report for one machine: its config file's text (undefined: no file) against its daemon.json. */
export function machineConfigReport(file: string, text: string | undefined, daemon: Record<string, unknown>, o: { root?: string; home?: string; readError?: string } = {}): MachineConfigReport {
  const unknown = unknownDaemonKeys(daemon);
  if (o.readError) return { path: file, state: 'unreadable', why: o.readError.slice(0, 160), daemon: [], unknown };
  if (text === undefined) return { path: file, state: 'missing', daemon: [], unknown };
  const p = parseMachineConfig(text);
  if ('error' in p) return { path: file, state: p.refused ? 'refused' : 'unreadable', why: p.error.slice(0, 160), daemon: [], unknown };
  return { path: file, state: 'ok', daemon: daemonConfigDrift(p.config, daemon, o), unknown, portal: p.config.portal, holds: p.config.holds };
}

const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, MAX_ITEMS).map((x) => x.slice(0, 200)) : []);

/**
 * A daemon's reported config, kept within bounds (lists of 20, lines of 200, the portal section only its known keys as
 * short JSON), else undefined. A secret-looking key in the portal section drops the section: the daemon never sends one,
 * so one here is not trusted.
 */
export function sanitizeMachineConfigReport(v: unknown): MachineConfigReport | undefined {
  if (!isObject(v) || typeof v.path !== 'string' || !['ok', 'missing', 'unreadable', 'refused'].includes(v.state as string)) return undefined;
  const out: MachineConfigReport = { path: v.path.slice(0, 300), state: v.state as MachineConfigReport['state'], daemon: strList(v.daemon), unknown: strList(v.unknown) };
  if (typeof v.why === 'string') out.why = v.why.slice(0, 160);
  if (out.state === 'ok' && isObject(v.portal) && !secretKeyIn(v.portal)) {
    out.portal = Object.fromEntries(
      Object.entries(v.portal)
        .filter(([k]) => (PORTAL_CONFIG_KEYS as readonly string[]).includes(k))
        .filter(([, x]) => (JSON.stringify(x) ?? '').length <= 1000),
    );
  }
  if (out.state === 'ok' && isObject(v.holds)) out.holds = Object.fromEntries(Object.entries(v.holds).filter(([k, x]) => (HOLD_KEYS as readonly string[]).includes(k) && typeof x === 'string').map(([k, x]) => [k, (x as string).slice(0, 300)]));
  return out;
}

/**
 * list_machines' line (warn stage), or undefined when the daemon sends no report (an older one). `portal` and `holds`:
 * the portal's own effective values for the machine; `outside`: driftOutsideConfig's keys.
 */
export function machineConfigLine(r: MachineConfigReport | undefined, portal: Record<string, unknown>, holds: Record<string, string>, outside: string[]): string | undefined {
  if (!r) return undefined;
  const parts: string[] = [];
  if (r.state === 'missing') parts.push(`no config file yet at ${r.path}`);
  else if (r.state !== 'ok') parts.push(`config file ${r.state} at ${r.path}${r.why ? ` (${r.why})` : ''}`);
  else {
    const fromPortal = r.portal ? portalConfigDrift({ version: MACHINE_CONFIG_VERSION, id: '', daemon: {}, portal: r.portal, holds: r.holds ?? {} }, portal, holds) : [];
    const off = [...r.daemon, ...fromPortal];
    if (off.length) parts.push(`off its config: ${off.slice(0, 8).join('; ')}${off.length > 8 ? `; and ${off.length - 8} more` : ''}`);
  }
  if (r.unknown.length) parts.push(`daemon.json keys no config or install writes: ${r.unknown.join(', ')}`);
  if (outside.length) parts.push(`differs from its OS's machines outside the config: ${outside.join(', ')}`);
  return parts.length ? `machine config (w6949, warn only): ${parts.join('; ')}` : undefined;
}

/** The update's and tools run's line (warn stage): what the daemon would report, and that nothing was changed. */
export function machineConfigUpdateLine(r: MachineConfigReport): string {
  if (r.state === 'missing' && !r.unknown.length) return `Machine config (w6949, warn only): none yet at ${r.path}; the converging install (a later stage) writes it from today's values. Nothing was changed.`;
  const parts: string[] = [];
  if (r.state === 'missing') parts.push(`none yet at ${r.path}`);
  else if (r.state !== 'ok') parts.push(`${r.state} at ${r.path}${r.why ? ` (${r.why})` : ''}`);
  else if (r.daemon.length) parts.push(`daemon.json is off it: ${r.daemon.join('; ')}`);
  if (r.unknown.length) parts.push(`daemon.json keys no config or install writes: ${r.unknown.join(', ')}`);
  if (!parts.length) return `Machine config (w6949): daemon.json matches ${r.path}.`;
  return `WARNING: machine config (w6949, warn only): ${parts.join('; ')}. Nothing was changed.`;
}

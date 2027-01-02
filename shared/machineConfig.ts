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
import { PORTAL_HEAL } from './machineStandard.ts';
import type { Machine } from './types.ts';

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
 * timing, the sweeps, the portal host's guard, a GPU machine's voice, a machine's own CI runner folders, the compile cache's server and size (w7864), and what the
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
  'compileCache',
  'env',
  'unityEditorRoot',
  'unityPath',
  'unityMcpServer',
  'unitySlotsDir',
  // w5768: the machine's cap on parallel rustc and linker jobs (unset on all but the machine its memory limits).
  'rustBuildJobs',
  // w11788: the memory gate's numbers, which follow the computer's RAM and swap.
  'memGate',
  // w11871: per-machine overrides for the mid-turn hang watch (silentMin, lookMin, busyCpuSec, maxBusyMin).
  'hangWatch',
  // w7745 (w7780 review F1): the switches an explicit flag holds below the machine standard, kept by the file too.
  'machineStandardKeep',
] as const;

/**
 * daemon.json's switches for this file's stage (`machine_update machine_config` and, w7076, `machine_config_writers`):
 * feature keys the baseline compares, never in the file, so a file cannot turn its own enforcement on or off.
 */
export const SWITCH_DAEMON_KEYS: readonly string[] = ['machineConfig', 'machineConfigWriters'];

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
  // A child daemon's (w8913 S3 / w8946 / w10802): its project, its parent's admission channel, its parent's root/appDir
  // for pinned tools, and its own RPC key file, written by the parent's childConfig, never by the installer; a machine's
  // own daemon.json holds none of them.
  'project',
  'parentAdmission',
  'parentRoot',
  'parentAppDir',
  'rpcKeyFile',
  'sharedRoot',
  'fullProfile',
];

/** daemon.json keys that hold a secret: never in the config, never printed. */
export const SECRET_DAEMON_KEYS: readonly string[] = ['token'];

/** The pool's sizing, in the portal record (what the daemon runs by, w2474) and in daemon.json's `sandboxes`. */
export const PORTAL_SIZING_KEYS = ['agentLimit', 'maxSandboxes', 'maxAgentsPerSandbox', 'maxUnity', 'diskWarnGB', 'diskCriticalGB'] as const;

/**
 * Portal keys no longer used, which a file written before may still hold (w10894: maxSandboxAgents, now agentLimit). The
 * file is read as before and keeps them, so a daemon or portal rolled back still finds its value; nothing else reads them.
 */
export const RETIRED_PORTAL_KEYS: readonly string[] = ['maxSandboxAgents'];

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
  'steadyFfu',
  'playerMaxFps',
  'playerRefusedArgs',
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

/**
 * w7002: where the portal keeps each portal key. `record`: the machine's record (add_machine, machine_update, a root's
 * install); `appConfig`: config.json's machines section, per machine; `reported`: what the machine's own install says in
 * its hello (root.json's ssh), so the portal only reports a file that differs. Every PORTAL_CONFIG_KEYS key is in one.
 */
export const PORTAL_KEY_HOMES: Readonly<Record<(typeof PORTAL_CONFIG_KEYS)[number], 'record' | 'appConfig' | 'reported'>> = {
  maxSandboxes: 'record',
  maxAgentsPerSandbox: 'record',
  maxUnity: 'record',
  agentLimit: 'record',
  diskWarnGB: 'record',
  diskCriticalGB: 'record',
  librarySeed: 'record',
  librarySeedCopy: 'record',
  librarySeedGB: 'record',
  unityBelowNormal: 'record',
  steadyFfu: 'record',
  playerMaxFps: 'record',
  playerRefusedArgs: 'record',
  slotRepos: 'record',
  commitCheck: 'record',
  protectedPaths: 'record',
  noTimedRuns: 'record',
  noPlayers: 'record',
  playOnly: 'record',
  noSsh: 'reported',
  personPlay: 'appConfig',
  activityPause: 'appConfig',
  cleanup: 'appConfig',
};

/**
 * w7002 ("There shoudln't be differences outside there"): every key of the portal's machine record, by where its value
 * comes from, so a new per-machine choice cannot be added outside the file without tsc saying so. `config`: the file's
 * portal section (PORTAL_CONFIG_KEYS); `daemon`: daemon.json keys the file's daemon section holds; `install`: what the
 * installer derives from the layout (DERIVED_DAEMON_KEYS' folders, root.json); `identity`: the machine's name and label;
 * `state`: what its daemon last reported or the portal tracks while it runs, never a choice.
 */
export const MACHINE_RECORD_KEY_HOMES: Readonly<Record<keyof Machine, 'config' | 'daemon' | 'install' | 'identity' | 'state'>> = {
  id: 'identity',
  name: 'identity',
  purpose: 'identity',
  host: 'install',
  ssh: 'install',
  // The install decides it (root.json's ssh, adoptLayout): the file's noSsh is reported only (PORTAL_KEY_HOMES).
  noSsh: 'install',
  sshPending: 'state',
  status: 'state',
  statusDetail: 'state',
  projectLink: 'state',
  online: 'state',
  lastSeen: 'state',
  platform: 'install',
  daemonStopped: 'state',
  backstopAt: 'state',
  pause: 'state',
  drain: 'state',
  workSettings: 'state',
  ffuSlotCount: 'state',
  ciMemory: 'state',
  ciRunnerCounts: 'state',
  limitSettings: 'state',
  ciRunners: 'state',
  daemonExtras: 'daemon',
  guard: 'state',
  fence: 'state',
  runnerHold: 'state',
  relocatedTo: 'state',
  repoPath: 'install',
  home: 'install',
  root: 'install',
  awaitingInstall: 'state',
  preRoot: 'install',
  appDir: 'install',
  unityEditorRoot: 'daemon',
  unityPath: 'daemon',
  tempDir: 'install',
  sandboxRoot: 'install',
  maxSandboxes: 'config',
  maxAgentsPerSandbox: 'config',
  maxUnity: 'config',
  diskWarnGB: 'config',
  diskCriticalGB: 'config',
  sandboxes: 'state',
  local: 'install',
  agentLimit: 'config',
  maxSandboxAgents: 'state', // retired (w10894), kept for a rolled-back portal
  protectedPaths: 'config',
  librarySeed: 'config',
  librarySeedCopy: 'config',
  librarySeedGB: 'config',
  unityBelowNormal: 'config',
  steadyFfu: 'config',
  unityPriorityChosen: 'state',
  playerMaxFps: 'config',
  playerRefusedArgs: 'config',
  slotRepos: 'config',
  commitCheck: 'config',
  noTimedRuns: 'config',
  noPlayers: 'config',
  playOnly: 'config',
  machineConfigBase: 'state',
  machineConfigSent: 'state',
  portalUrl: 'install',
  sessionIds: 'state',
  removedSessions: 'state',
  info: 'state',
  steam: 'state',
  selfReboot: 'state',
  desktop: 'state',
  git: 'state',
  lastCleanup: 'state',
  createdAt: 'state',
};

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
  const known: Record<string, readonly string[]> = { daemon: CONFIG_DAEMON_KEYS, portal: [...PORTAL_CONFIG_KEYS, ...RETIRED_PORTAL_KEYS], holds: HOLD_KEYS };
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
 * w7076, daemon.json `machineConfigWriters`: warn (unset) only says who else can write the file; enforce has that hold the
 * file as the owner check does, under machineConfig enforce with the fence on. Off on every machine until lothsahn's go.
 */
export function machineConfigWritersMode(v: unknown): MachineConfigMode {
  return v === 'enforce' ? 'enforce' : 'warn';
}

/** w7076: how a writers check that could not run begins its answer (machine/machineConfigWriters.ts). */
export const WRITERS_UNREAD = 'who may write it could not be read';

/**
 * w7076: the writers check's answer in words, `how` after the request id (", warn only: ..."): one that could not run
 * says so (review w7097 P3 #2), never that others can write the file.
 */
export function writersWords(writers: string, how = ''): string {
  return writers.startsWith(WRITERS_UNREAD) ? `who else can write the file could not be read (w7076${how})${writers.slice(WRITERS_UNREAD.length)}` : `others can write the file (w7076${how}): ${writers}`;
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
/** w11548: the rules for the projects connected to a computer, a fence too: a person sets them in daemon.json, and the write-back records them. */
export const CHILD_RULE_KEYS: readonly string[] = ['childFenceMode', 'childGithubMode', 'childProgram', 'childRuleModes', 'closedCloneRepos'];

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
  /**
   * w7003: this update turns enforce on, so daemon.json is kept and the file takes it: the file's keys daemon.json differs
   * from, one line each. A file left from an earlier enforce went stale while warn wrote nothing to it (LothDesktop lost a
   * runnerEnvHeal flag set under warn).
   */
  adopted?: string[];
}

/** A daemon.json value the file can never hold: one with a secret-looking key inside (an `env` with a token). */
const secretHeld = (v: unknown) => !!secretKeyIn(v);

/**
 * The enforce stage's step before an update writes daemon.json. warn: nothing. enforce: the file's daemon section replaces
 * daemon.json's chosen keys (a key left out is unset), except values holding a secret-looking key, which stay in daemon.json
 * only, and the fence keys, which the file never moves (FENCE_DAEMON_KEYS). No file yet: the update seeds it from today's values, so nothing changes. A file it cannot trust (the fence off, not
 * read, refused, another machine's, an owner that is not the daemon's account or an administrator) is held: nothing is
 * changed from it and the update goes on, so a bad file never stops an update (the recovery: docs/machine-config.md).
 * `turnedOn` (w7003): the update that turns enforce on keeps daemon.json and has the file take it, as a seed does; its
 * portal section starts empty, so the portal's values of today fill it (w7745).
 */
export function convergeDaemonConfig(o: { daemon: Record<string, unknown>; id: string; platform: NodeJS.Platform; read: MachineConfigRead; ownerProblem?: string; writersProblem?: string; turnedOn?: boolean }): MachineConfigConverge {
  const mode = machineConfigMode(o.daemon.machineConfig);
  const keep = (held?: string): MachineConfigConverge => ({ mode, daemon: o.daemon, changed: [], ...(held ? { held } : {}) });
  if (mode === 'warn') return keep();
  const fence = workerFenceOf(o.platform);
  if (o.daemon[fence.key] !== fence.want) return keep(`the worker fence is off here (daemon.json ${fence.key} is not ${JSON.stringify(fence.want)}), so a worker could have written the file (w6950 review F6)`);
  if (o.read.state === 'missing') return { mode, daemon: o.daemon, changed: [], seeded: true, base: seedMachineConfig({ id: o.id, daemon: o.daemon, portal: {}, holds: machineHoldsOf(o.id) }) };
  if (o.read.state === 'unreadable') return keep(`the file could not be read (${o.read.reason})`);
  if (o.ownerProblem) return keep(o.ownerProblem);
  // w7076 enforce: who else can write the file (machineConfigWriters' answer) holds it, under machineConfigWriters enforce
  // only; an answer that could not be read holds too (it fails closed). Warn: said, never held.
  if (o.writersProblem && machineConfigWritersMode(o.daemon.machineConfigWriters) === 'enforce') return keep(writersWords(o.writersProblem));
  const p = parseMachineConfig(o.read.text);
  if ('error' in p) return keep(`the file is ${p.refused ? 'refused' : 'not a config'}: ${p.error}`);
  if (p.config.id.toLowerCase() !== o.id.toLowerCase()) return keep(`the file is for machine ${JSON.stringify(p.config.id)}, not ${o.id}`);
  const shown = (v: unknown) => (v === undefined ? 'unset' : secretHeld(v) ? 'a value with a secret-looking key, not shown' : short(flagValue(v)));
  if (o.turnedOn) {
    const adopted = CONFIG_DAEMON_KEYS.filter((k) => !secretHeld(o.daemon[k]) && flagValue(p.config.daemon[k]) !== flagValue(o.daemon[k])).map((k) => `${k}: the file ${shown(p.config.daemon[k])} -> ${shown(o.daemon[k])}`);
    // w7745 (lothsahn: "LothDesktop first after its stale file is refreshed"): the file's portal section is dropped too, so
    // the portal's values of today fill it (portalConfigSync's toFile: a key the file leaves out takes the portal's), as a
    // seed's empty portal section does, and a file written long ago never brings back an old disk guard.
    return { mode, daemon: o.daemon, changed: [], adopted, base: { ...p.config, portal: {} } };
  }
  const next = { ...o.daemon };
  const changed: string[] = [];
  const kept: string[] = [];
  for (const k of CONFIG_DAEMON_KEYS) {
    if (secretHeld(o.daemon[k])) continue;
    const want = p.config.daemon[k];
    if (flagValue(want) === flagValue(o.daemon[k])) continue;
    if (FENCE_DAEMON_KEYS.includes(k)) {
      kept.push(`${k}: daemon.json ${shown(o.daemon[k])} kept (the file says ${shown(want)}; a fence moves only by machine_update)`);
      continue;
    }
    if (CHILD_RULE_KEYS.includes(k)) {
      kept.push(`${k}: daemon.json ${shown(o.daemon[k])} kept (the file says ${shown(want)}; a person changes it in daemon.json, or one project's by machine_update project_rules)`);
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
      // The agent limit is not daemon.json's: the daemon runs by the one in the portal's welcome (w10894), and an old
      // daemon.json still holds a maxAgents that meant half of it.
      if (k === 'agentLimit') continue;
      const have = pool[k];
      if (have === undefined || c.portal[k] === undefined) continue;
      if (flagValue(have) !== flagValue(c.portal[k])) out.push(`sandboxes.${k}: config ${flagValue(c.portal[k])}, daemon.json ${flagValue(have)}`);
    }
  }
  return out;
}

/** Where the portal's effective values for the machine are off the config's portal section and holds. */
export function portalConfigDrift(c: MachineConfig, portal: Record<string, unknown>, holds: Record<string, string>, dropped: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const k of PORTAL_CONFIG_KEYS) {
    if (dropped.includes(k)) {
      out.push(`${k}: config not compared (${DROPPED_WHY.split(',')[0]})`);
      continue;
    }
    // Compared whole and as the portal stores it (w7002 review S1, S4); only the line is short.
    if (!samePortalValue(k, c.portal[k], portal[k]) || (k === 'cleanup' && isObject(c.portal.cleanup) && isObject(portal.cleanup) && c.portal.cleanup.staleOutput !== undefined && fullValue(c.portal.cleanup.staleOutput) !== fullValue(portal.cleanup.staleOutput))) {
      out.push(`${k}: config ${short(flagValue(c.portal[k]))}, portal ${short(flagValue(portal[k]))}`);
    }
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
  /** w7002: portal keys the portal's sanitizer dropped from `portal` (each over 1000 characters of JSON); never the daemon's. */
  dropped?: string[];
  /** w7002: daemon.json `machineConfig` (absent from an older daemon: warn). */
  mode?: MachineConfigMode;
  /**
   * w7002, enforce only: why the file may not be acted on (convergeDaemonConfig's held: the fence off, its owner, another
   * machine's id), or "not checked yet" until the daemon's owner check is done.
   */
  held?: string;
  /** w7002, enforce only: the daemon checked the file and may act on it. Neither this nor held: not checked yet. */
  trusted?: true;
  /** w7002, enforce only: why the portal's last values were not written into the file (machine_config_portal). */
  writeError?: string;
  /**
   * w7002 review 4: the `seq` of the last machine_config_portal the daemon is done with (written, or not written with no
   * retry left), so the portal knows which of its writes this report's file already shows.
   */
  portalSeq?: number;
  /**
   * w7076, warn stage, either mode: who but the file's owner, an administrator or SYSTEM (root) can write the file or
   * replace it, as the daemon's last check found (machine/machineConfigWriters.ts). Reported only: its values are still taken.
   */
  writers?: string;
  /** w7076, enforce only: daemon.json machineConfigWriters is enforce, so the writers hold the file (`held`). */
  writersMode?: 'enforce';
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
    const known = Object.entries(v.portal).filter(([k]) => (PORTAL_CONFIG_KEYS as readonly string[]).includes(k));
    const long = ([, x]: [string, unknown]) => (JSON.stringify(x) ?? '').length > 1000;
    out.portal = Object.fromEntries(known.filter((e) => !long(e)));
    // w7002 review S2: named, so a dropped value is not read as one the file leaves out.
    const dropped = known.filter(long).map(([k]) => k);
    if (dropped.length) out.dropped = dropped;
  }
  if (out.state === 'ok' && isObject(v.holds)) out.holds = Object.fromEntries(Object.entries(v.holds).filter(([k, x]) => (HOLD_KEYS as readonly string[]).includes(k) && typeof x === 'string').map(([k, x]) => [k, (x as string).slice(0, 300)]));
  if (v.mode === 'enforce') {
    out.mode = 'enforce';
    // Trusted only when it says so: an enforcing daemon that sends neither has not checked the file (or is too old to).
    if (typeof v.held === 'string') out.held = v.held.slice(0, 300);
    else if (v.trusted === true) out.trusted = true;
    else out.held = 'not checked yet';
    if (typeof v.writeError === 'string') out.writeError = v.writeError.slice(0, 300);
    if (typeof v.portalSeq === 'number' && Number.isFinite(v.portalSeq)) out.portalSeq = v.portalSeq;
    if (v.writersMode === 'enforce') out.writersMode = 'enforce';
  } else if (v.mode === 'warn') out.mode = 'warn';
  if (typeof v.writers === 'string' && v.writers) out.writers = v.writers.slice(0, 600);
  return out;
}

// ---------------------------------------------------------------- the portal's values from the file (w7002)

const isInt = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isNum = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const isText = (v: unknown, max = 300) => typeof v === 'string' && v.length <= max;

/** add_machine's and machine_update's sizing bounds, whole numbers (server/machines.ts limitOptions checks with these). */
export const SANDBOX_LIMIT_BOUNDS = {
  maxSandboxes: [1, 8],
  maxAgentsPerSandbox: [1, 8],
  maxUnity: [0, 8],
  diskWarnGB: [1, 10_000],
  diskCriticalGB: [1, 10_000],
  agentLimit: [1, 64],
} as const satisfies Record<string, readonly [number, number]>;

/** w7026: the bounds of a machine's playerMaxFps, in frames per second (add_machine, machine_update, machine.json's portal section). */
export const PLAYER_MAX_FPS_BOUNDS = [30, 1000] as const;

/** w7026: `v` as a playerMaxFps the daemon may apply (a whole number within PLAYER_MAX_FPS_BOUNDS), else undefined: no cap. */
export function playerMaxFpsOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= PLAYER_MAX_FPS_BOUNDS[0] && v <= PLAYER_MAX_FPS_BOUNDS[1] ? v : undefined;
}

/** w7026: a machine's playerRefusedArgs: at most this many flags of at most this many characters each. */
export const PLAYER_REFUSED_ARGS_BOUNDS = { items: 16, chars: 64 } as const;

/** w7026: whether `v` is one refused flag: "-" and 1 to 63 characters without whitespace (a launch switch such as -force-device-index). */
const isRefusedFlag = (v: unknown): v is string => typeof v === 'string' && v.length <= PLAYER_REFUSED_ARGS_BOUNDS.chars && /^-\S+$/.test(v);

/** w7026: why `v` is no playerRefusedArgs list (each entry trimmed first), or undefined. An empty list is one: it clears the key. */
export function playerRefusedArgsProblem(v: unknown): string | undefined {
  if (!Array.isArray(v) || v.length > PLAYER_REFUSED_ARGS_BOUNDS.items) return `not a list of at most ${PLAYER_REFUSED_ARGS_BOUNDS.items} flags`;
  const bad = v.find((x) => !isRefusedFlag(typeof x === 'string' ? x.trim() : x));
  return bad === undefined ? undefined : `${JSON.stringify(bad)} is not a flag (it starts with "-", has no spaces and is at most ${PLAYER_REFUSED_ARGS_BOUNDS.chars} characters)`;
}

/** w7026: the list as the portal stores it: entries trimmed, each once, none as undefined. Not a list as it is, for portalValueProblem to refuse. */
export function playerRefusedArgsOf(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const kept = [...new Set(v.map((x) => (typeof x === 'string' ? x.trim() : x)))];
  return kept.length ? (kept as string[]) : undefined;
}

/** w7026: the entries of `v` the daemon may refuse by (the valid flags of a list, trimmed), none for anything else. */
export function playerRefusedArgsIn(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x.trim() : x)).filter(isRefusedFlag) : [];
}

/**
 * A folder as the portal stores it (add_machine's machine_dir, server/machines.ts machineDir): trimmed, without a trailing
 * slash, a Windows one (C:\... or C:/...) with backslashes. Throws unless absolute; "" or blank: undefined.
 */
export function storedMachineDir(p: string | undefined, what: string): string | undefined {
  const t = p?.trim();
  if (!t) return undefined;
  if (/^[a-zA-Z]:[\\/]/.test(t)) return t.replace(/\//g, '\\').replace(/(?<![:\\])\\+$/, '');
  if (t.startsWith('/')) return t.replace(/(?<=.)\/+$/, '');
  throw new Error(`${what} "${t}" must be an absolute path (/Users/... on a Mac, D:\\... on Windows)`);
}

const TEXT_KEYS: ReadonlySet<string> = new Set(['noTimedRuns', 'noPlayers', 'playOnly']);

/**
 * w7002 review (S4): portal key `k`'s value as the portal stores and reads it, so the file and the portal compare alike:
 * a reason trimmed ("" or blank: none, as noTimedRunsOf reads it), a folder as machineDir stores it ("" clears a seed), a
 * protected path list of none as none, and of cleanup only its per-machine part (staleOutput is every machine's, apart). A
 * value that is not one (a relative folder) stays as it is, for portalValueProblem to refuse.
 */
export function portalStoredValue(k: string, v: unknown): unknown {
  if (TEXT_KEYS.has(k) && typeof v === 'string') return v.trim() || undefined;
  const dir = (p: unknown) => {
    try {
      return typeof p === 'string' ? storedMachineDir(p, k) : p;
    } catch {
      return p;
    }
  };
  if (k === 'librarySeed') return dir(v);
  if (k === 'playerRefusedArgs' && Array.isArray(v) && v.every((x) => typeof x === 'string')) return playerRefusedArgsOf(v);
  if (k === 'protectedPaths' && Array.isArray(v)) {
    // Blank entries dropped, as machine_update's protected_paths drops them (w7002 review 2).
    const kept = v.filter((p) => typeof p !== 'string' || p.trim() !== '').map(dir);
    return kept.length ? kept : undefined;
  }
  if (k === 'cleanup' && isObject(v)) {
    // steadySlotTrim (w11648) and rebuildableCaches (w11762) are set on the portal only, as staleOutput is: a machine's file neither keeps nor sets it.
    const { staleOutput: _, steadySlotTrim: _trim, rebuildableCaches: _caches, ...own } = v;
    return own;
  }
  return v;
}

/**
 * The value a take writes into the portal's record. As portalStoredValue, except that a blank reason is written as "", not
 * left out: the record's "" clears a built-in reason (NO_TIMED_RUNS, NO_PLAYERS), and leaving it out brings that back
 * (w7002 review 2). The compare is on the effective value (configValuesOf reads noTimedRunsOf), so "" there is none.
 */
export function portalRecordValue(k: string, v: unknown): unknown {
  return TEXT_KEYS.has(k) && typeof v === 'string' ? v.trim() : portalStoredValue(k, v);
}

/** Whole sorted JSON (never flagValue's short one, review S1): two values the same here are the same. */
function fullValue(v: unknown): string {
  const sort = (x: unknown): unknown => (Array.isArray(x) ? x.map(sort) : isObject(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort(x[k])])) : x);
  return v === undefined ? 'unset' : (JSON.stringify(sort(v)) ?? 'unset');
}

/** Whether the file's and the portal's value for portal key `k` are the same as the portal stores them. */
export function samePortalValue(k: string, file: unknown, portal: unknown): boolean {
  return fullValue(portalStoredValue(k, file)) === fullValue(portalStoredValue(k, portal));
}

const STALE_OUTPUT_KEYS = ['mode', 'everyHours', 'untouchedHours', 'shaBuildDays', 'runRetentionDays', 'logRetentionDays', 'tempHours'];

/**
 * Why the file's value for portal key `k` is outside the portal's own bounds, else undefined. The bounds are the ones a
 * person's change meets: add_machine's (SANDBOX_LIMIT_BOUNDS, storedMachineDir, reasons of up to 300 characters) and
 * set_config's for config.json's machines keys (server/appConfig.ts normalizeSetting: personPlay's grace 1 to 240 minutes
 * and a name of up to 40, activityPause's idle 1 to 1440, cleanup every 0 or 15 to 1440 minutes and 10 to 2000 GB;
 * machine/machinePortalConfig.test.ts checks them against it). A value out of bounds is never taken: the portal keeps its own.
 */
export function portalValueProblem(k: string, v: unknown): string | undefined {
  const absolute = (p: unknown) => {
    try {
      return typeof p === 'string' && p.length <= 300 && storedMachineDir(p, k) !== undefined;
    } catch {
      return false;
    }
  };
  const ok = ((): boolean => {
    switch (k) {
      case 'maxSandboxes':
      case 'maxAgentsPerSandbox':
      case 'maxUnity':
      case 'diskWarnGB':
      case 'diskCriticalGB':
      case 'agentLimit':
        return isInt(v, SANDBOX_LIMIT_BOUNDS[k][0], SANDBOX_LIMIT_BOUNDS[k][1]);
      case 'librarySeedGB':
        return isNum(v, 0, 10_000);
      case 'playerMaxFps':
        return isInt(v, PLAYER_MAX_FPS_BOUNDS[0], PLAYER_MAX_FPS_BOUNDS[1]);
      case 'playerRefusedArgs':
        return playerRefusedArgsProblem(v) === undefined;
      case 'librarySeed':
        // "" clears the seed, as add_machine's library_seed "" does.
        return v === '' || absolute(v);
      case 'librarySeedCopy':
        return v === 'robocopy' || v === 'clone';
      case 'unityBelowNormal':
      case 'steadyFfu':
      case 'noSsh':
        return typeof v === 'boolean';
      case 'slotRepos':
        return v === 'new' || v === 'all' || v === 'off';
      case 'commitCheck':
        return v === 'warn' || v === 'off';
      case 'protectedPaths':
        return Array.isArray(v) && v.length <= MAX_ITEMS && v.every((p) => (typeof p === 'string' && p.trim() === '') || absolute(p));
      case 'noTimedRuns':
      case 'noPlayers':
      case 'playOnly':
        return isText(v);
      case 'personPlay':
        return isObject(v) && typeof v.enabled === 'boolean' && isInt(v.graceMinutes, 1, 240) && (v.who === undefined || (typeof v.who === 'string' && /^[\w .'-]{1,40}$/.test(v.who.trim()))) && Object.keys(v).every((x) => ['enabled', 'graceMinutes', 'who'].includes(x));
      case 'activityPause':
        return isObject(v) && typeof v.enabled === 'boolean' && isInt(v.idleMinutes, 1, 1440) && Object.keys(v).every((x) => ['enabled', 'idleMinutes'].includes(x));
      case 'cleanup':
        // Its staleOutput is every machine's (config machines.cleanup.staleOutput), so the plan reports it apart.
        return isObject(v) && (v.everyMinutes === 0 || isInt(v.everyMinutes, 15, 1440)) && isInt(v.softFreeGB, 10, 2000) && (v.staleOutput === undefined || (isObject(v.staleOutput) && Object.keys(v.staleOutput).every((x) => STALE_OUTPUT_KEYS.includes(x)))) && (v.steadySlotTrim === undefined || v.steadySlotTrim === 'on' || v.steadySlotTrim === 'off') && (v.rebuildableCaches === undefined || ['on', 'warn', 'off'].includes(v.rebuildableCaches as string)) && Object.keys(v).every((x) => ['everyMinutes', 'softFreeGB', 'staleOutput', 'steadySlotTrim', 'rebuildableCaches'].includes(x));
      default:
        return false;
    }
  })();
  return ok ? undefined : `${short(flagValue(v))} is outside the portal's bounds for ${k}`;
}

/** What the portal does with one machine's file (portalConfigPlan). */
export interface PortalConfigPlan {
  /** Keys where the file's value differs and is within bounds: the portal takes it (enforce) or would (warn). */
  take: { key: string; from: unknown; to: unknown }[];
  /** Keys where the file's value is out of bounds (portalValueProblem): the portal keeps its own. */
  refused: { key: string; why: string }[];
  /** Keys the file leaves out where the portal has a value: the portal's value goes into the file (a seeded file's empty section). */
  toFile: { key: string; value: unknown }[];
  /**
   * Where the file differs but the portal does not take it from one machine's file: a `reported` key (PORTAL_KEY_HOMES:
   * its install decides it) and cleanup's staleOutput (every machine's rule).
   */
  reported: { key: string; why: string }[];
}

/** Why a value the portal's sanitizer dropped (over 1000 characters of JSON) is neither taken nor overwritten. */
export const DROPPED_WHY = 'too long for the daemon report (over 1000 characters), so the portal leaves it and the file as they are';

/**
 * w7002 (lothsahn, 2026-11-29: "The worker setting files should be the system of record. The portal should reflect what
 * the worker has, and if there is a discrepancy the portal should fix it by updating its value"): what the portal takes
 * from machine `file`'s portal section against its own effective values (MachineManager.configValuesOf). A key the file
 * leaves out is not unset: an enforcing update seeds a file with an empty portal section, so the portal's value is written
 * into it instead (toFile).
 */
export function portalConfigPlan(file: Record<string, unknown>, portal: Record<string, unknown>, dropped: readonly string[] = []): PortalConfigPlan {
  const plan: PortalConfigPlan = { take: [], refused: [], toFile: [], reported: [] };
  for (const k of PORTAL_CONFIG_KEYS) {
    // A value the sanitizer dropped is not "left out" (review S2): the portal must not write its own over it.
    if (dropped.includes(k)) {
      plan.refused.push({ key: k, why: `${k} is ${DROPPED_WHY}` });
      continue;
    }
    const want = file[k];
    if (want === undefined) {
      if (portal[k] !== undefined) plan.toFile.push({ key: k, value: portal[k] });
      continue;
    }
    if (k === 'cleanup' && isObject(want) && isObject(portal.cleanup) && want.staleOutput !== undefined && fullValue(want.staleOutput) !== fullValue(portal.cleanup.staleOutput)) {
      plan.reported.push({ key: 'cleanup.staleOutput', why: "every machine's rule (config machines.cleanup.staleOutput), not one machine's" });
    }
    if (samePortalValue(k, want, portal[k])) continue;
    if (PORTAL_KEY_HOMES[k] === 'reported') {
      plan.reported.push({ key: k, why: "the machine's install decides it" });
      continue;
    }
    const why = portalValueProblem(k, want);
    if (why) plan.refused.push({ key: k, why });
    else plan.take.push({ key: k, from: portal[k], to: portalRecordValue(k, want) });
  }
  // add_machine's rule across two keys: the critical level is not above the warn level, as the portal would hold them.
  const after = (k: string) => (plan.take.find((t) => t.key === k)?.to ?? portal[k]) as number | undefined;
  const warn = after('diskWarnGB');
  const critical = after('diskCriticalGB');
  if (warn !== undefined && critical !== undefined && critical > warn) {
    for (const k of ['diskWarnGB', 'diskCriticalGB']) {
      const i = plan.take.findIndex((t) => t.key === k);
      if (i >= 0) plan.refused.push({ key: k, why: `diskCriticalGB ${critical} would be above diskWarnGB ${warn}` }), plan.take.splice(i, 1);
    }
  }
  return plan;
}

/** w7002 enforce: the portal keys a portal writes into a machine's file (all but the ones its install decides). */
export const PORTAL_WRITE_KEYS: readonly string[] = PORTAL_CONFIG_KEYS.filter((k) => PORTAL_KEY_HOMES[k] !== 'reported');

/** What the portal does with an enforcing machine's file (portalConfigSync). */
export interface PortalConfigSync {
  /** portalConfigPlan's answer, with the keys a person changed on the portal left to the portal (they go to the file). */
  plan: PortalConfigPlan;
  /** What goes into the file's portal section: the portal's value, or null to take the key out. Empty: nothing to write. */
  write: Record<string, unknown>;
  /** The keys a person changed on the portal since the last agreement (they overwrite the file). */
  changed: string[];
  /** The values both sides agree on after this pass: the record's next machineConfigBase. */
  base: Record<string, unknown>;
}

/**
 * w7002, enforce: one machine's file against the portal's values, by `base`, the values the two last agreed on. lothsahn,
 * 2026-11-29: "The worker setting files should be the system of record. The portal should reflect what the worker has, and
 * if there is a discrepancy the portal should fix it by updating its value. If a user makes a setting change on the portal
 * to be sent to the worker, it should overwrite whatever the worker currently has." So, per key where they differ:
 * - the portal's value is still the agreed one (or there is no agreement yet): the file changed, and the portal takes it;
 * - the file's value is still the agreed one: a person changed the portal (online or not), and the portal's value goes into
 *   the file (null when they cleared it); also when both changed;
 * - `installOwned` keys (a root install's sandbox count, which its installer makes the player folders for): the portal's.
 * A key the file leaves out gets the portal's value (portalConfigPlan's toFile). Reported and dropped keys are never written.
 */
export function portalConfigSync(file: Record<string, unknown>, portal: Record<string, unknown>, base: Record<string, unknown> | undefined, o: { dropped?: readonly string[]; installOwned?: readonly string[]; pending?: readonly string[] } = {}): PortalConfigSync {
  const dropped = o.dropped ?? [];
  const changed: string[] = [];
  const write: Record<string, unknown> = {};
  const view = { ...file };
  // A portal value outside the portal's own bounds is one it sets itself (a local machine's clean-up of none, server/index.ts
  // cleanupFor): neither taken from the file nor written into it, only reported (w7002 re-review 1).
  const own = PORTAL_WRITE_KEYS.filter((k) => portal[k] !== undefined && portalValueProblem(k, portal[k]));
  for (const k of PORTAL_WRITE_KEYS) {
    if (dropped.includes(k) || own.includes(k) || file[k] === undefined || samePortalValue(k, file[k], portal[k])) continue;
    // No agreement on the key yet is the file's: it is the system of record.
    // A key the portal wrote and the daemon is not done with yet (`pending`): the file may still show an older write of the
    // portal's own, never the file's change, so the portal's value stands (w7002 review 4).
    // w7745 review 11 (P2): the installer's heal writes its standard into a file section where the key was unset
    // (healPortalToStandard), which can be before the portal's own value reached the file (a turn-on emptied it). So a file
    // value that is the heal's and not the agreed one never overwrites a value the portal holds: a person's
    // add_machine slot_repos off or unity_below_normal false stands, and goes into the file.
    const healed = k in PORTAL_HEAL && portal[k] !== undefined && samePortalValue(k, file[k], PORTAL_HEAL[k].to) && !(base !== undefined && k in base && samePortalValue(k, file[k], base[k]));
    const portalMoved = healed || o.pending?.includes(k) || (base !== undefined && k in base && !samePortalValue(k, portal[k], base[k]));
    if (!o.installOwned?.includes(k) && !portalMoved) continue;
    changed.push(k);
    delete view[k];
    if (portal[k] === undefined) write[k] = null;
  }
  const plan = portalConfigPlan(view, portal, dropped);
  for (const t of plan.take.filter((x) => own.includes(x.key))) plan.reported.push({ key: t.key, why: "the portal sets this machine's own value, outside the file's bounds" });
  plan.take = plan.take.filter((x) => !own.includes(x.key));
  // What the daemon would drop (sanitizePortalWrite) is never sent; cleanup's every-machine staleOutput stays out of the file
  // (w7002 review P2-2, P2-3).
  for (const t of plan.toFile) {
    const v = t.key === 'cleanup' ? portalStoredValue('cleanup', t.value) : t.value;
    if (PORTAL_WRITE_KEYS.includes(t.key) && v !== undefined && !portalValueProblem(t.key, v) && (JSON.stringify(v) ?? '').length <= 1000) write[t.key] = v;
  }
  // A portal value that cannot be written (a local machine's clean-up of none, a list over 1000 characters) is reported as
  // drift, not as a pending write nor as going into the file (w7002 re-review 1, 4).
  const pending = changed.filter((k) => k in write);
  for (const t of plan.toFile.filter((x) => !(x.key in write))) {
    plan.reported.push({ key: t.key, why: "the portal's value cannot go into the file (out of its bounds or over 1000 characters)" });
  }
  plan.toFile = plan.toFile.filter((x) => x.key in write);
  const next: Record<string, unknown> = { ...(base ?? {}) };
  for (const k of PORTAL_WRITE_KEYS) {
    const took = plan.take.find((t) => t.key === k);
    if (took) next[k] = file[k];
    else if (file[k] !== undefined && samePortalValue(k, file[k], portal[k])) next[k] = file[k];
    else if (file[k] === undefined && portal[k] === undefined) delete next[k];
    // A file value out of bounds with no agreement yet: the portal's is the agreement, so a person's later change to the key
    // counts as the portal's move and overwrites the file (w7002 review P2-7).
    else if (!(k in next) && portal[k] !== undefined && plan.refused.some((r) => r.key === k)) next[k] = portal[k];
  }
  return { plan, write, changed: pending, base: next };
}

/**
 * The values a portal's machine_config_portal message may write, for the daemon: PORTAL_WRITE_KEYS only, each within the
 * portal's bounds (portalValueProblem) and at most 1000 characters, or null to take it out; a secret-looking key drops it
 * all. Undefined: nothing to write.
 */
export function sanitizePortalWrite(v: unknown): Record<string, unknown> | undefined {
  if (!isObject(v) || secretKeyIn(v)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (!PORTAL_WRITE_KEYS.includes(k)) continue;
    if (x === null || ((JSON.stringify(x) ?? '').length <= 1000 && !portalValueProblem(k, x))) out[k] = x;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The file's portal section with `write` over it: a null takes its key out. */
export function portalSectionAfter(portal: Record<string, unknown>, write: Record<string, unknown>): Record<string, unknown> {
  const out = { ...portal };
  for (const [k, x] of Object.entries(write)) {
    if (x === null) delete out[k];
    else out[k] = x;
  }
  return out;
}

/** portalConfigPlan's lines for list_machines (the portal's own words, each value short). */
export function portalConfigPlanParts(plan: PortalConfigPlan, taken: boolean): string[] {
  const v = (x: unknown) => (x === undefined ? 'unset' : short(flagValue(x)));
  const parts: string[] = [];
  const list = (xs: string[]) => `${xs.slice(0, 8).join('; ')}${xs.length > 8 ? `; and ${xs.length - 8} more` : ''}`;
  if (plan.take.length) parts.push(`${taken ? 'the portal took from the file' : 'the portal would take from the file'}: ${list(plan.take.map((t) => `${t.key} ${v(t.from)} -> ${v(t.to)}`))}`);
  if (plan.refused.length) parts.push(`the portal keeps its own: ${list(plan.refused.map((r) => r.why))}`);
  if (plan.toFile.length) parts.push(`the file holds no ${plan.toFile.map((t) => t.key).join(', ')}: the portal's value${plan.toFile.length > 1 ? 's go' : ' goes'} into it`);
  if (plan.reported.length) parts.push(`the file differs where one machine's file does not decide (reported only): ${list(plan.reported.map((r) => `${r.key}, ${r.why}`))}`);
  return parts;
}

/**
 * list_machines' line, or undefined when the daemon sends no report (an older one). `portal` and `holds`: the portal's own
 * effective values for the machine; `outside`: driftOutsideConfig's keys; `sync`: the portal's last pass on an enforcing
 * machine's trusted file (MachineManager.syncMachineConfig), which says what it took and what the file gets.
 */
export function machineConfigLine(r: MachineConfigReport | undefined, portal: Record<string, unknown>, holds: Record<string, string>, outside: string[], sync?: PortalConfigSync): string | undefined {
  if (!r) return undefined;
  const parts: string[] = [];
  if (r.state === 'missing') parts.push(`no config file yet at ${r.path}`);
  else if (r.state !== 'ok') parts.push(`config file ${r.state} at ${r.path}${r.why ? ` (${r.why})` : ''}`);
  else {
    // w7002: an enforcing machine whose daemon trusts its file says what the portal would take from it; any other says the
    // drift, as the warn stage did.
    const synced = r.mode === 'enforce' && r.trusted === true && r.portal ? sync : undefined;
    const plan = synced?.plan ?? (r.mode === 'enforce' && r.trusted === true && r.portal ? portalConfigPlan(r.portal, portal, r.dropped) : undefined);
    const fromPortal = r.portal ? portalConfigDrift({ version: MACHINE_CONFIG_VERSION, id: '', daemon: {}, portal: r.portal, holds: r.holds ?? {} }, portal, holds, r.dropped) : [];
    // With a plan, its parts say the portal keys' drift, so only the holds' stays here.
    const off = [...r.daemon, ...(plan ? fromPortal.filter((l) => l.startsWith('holds.')) : fromPortal)];
    if (off.length) parts.push(`off its config: ${off.slice(0, 8).join('; ')}${off.length > 8 ? `; and ${off.length - 8} more` : ''}`);
    if (plan) parts.push(...portalConfigPlanParts(plan, !!synced));
    else if (r.mode === 'enforce' && r.held) parts.push(`the portal takes nothing from the file: ${r.held}`);
    if (synced?.changed.length) parts.push(`changed on the portal, so the file gets the portal's: ${synced.changed.join(', ')}`);
    // An old error with nothing left to write is past (w7002 review P2-5): the daemon keeps it until its next write.
    if (r.writeError && (!synced || Object.keys(synced.write).length)) parts.push(`the daemon did not write the portal's values into the file: ${r.writeError}`);
  }
  // w7076: under writers enforce a hold for the writers already says them; another hold says them as enforced.
  const writersEnforced = r.mode === 'enforce' && r.writersMode === 'enforce';
  if (r.writers && !(writersEnforced && r.held === writersWords(r.writers))) parts.push(writersWords(r.writers, writersEnforced ? ', enforce: they hold the file' : ', warn only: its values are still taken'));
  if (r.unknown.length) parts.push(`daemon.json keys no config or install writes: ${r.unknown.join(', ')}`);
  if (outside.length) parts.push(`differs from its OS's machines outside the config: ${outside.join(', ')}`);
  return parts.length ? `machine config (${r.mode === 'enforce' ? 'w7002, enforce' : 'w6949, warn only'}): ${parts.join('; ')}` : undefined;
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

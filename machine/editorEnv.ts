import { secretEnvNames } from '../shared/secretShapes.ts';
import { workerToolCacheEnv } from './sharedCaches.ts';

/**
 * w5864: the environment a fenced (Low) Windows sandbox editor needs, and nothing else. `launchFenced` gave it the daemon's
 * whole `process.env` (daemon.json's `env` included, daemon.ts), and a Low worker at the same integrity level can read a Low
 * editor's memory and environment, so any credential in there reached every worker. w5901 (the enforce stage, after the
 * warn-only one of ff-factory #1290): the editor starts with this environment; one that does not come up with it is
 * started again once with the whole one (fullEnvFallback below, machine/unity.ts MacUnity.bootCheck). The editor needs Windows' own
 * variables, the worker root's folders (rootEnv in daemon.ts: Unity's package and Asset Store caches among them), the Unity
 * MCP bridge's and the game's editor scripts' switches, and what the launch adds on top (the temp folder, the fence's
 * APPDATA/LOCALAPPDATA/USERPROFILE/UNITY_MCP_STATUS_DIR, the sandbox's game data and uv folders). Licensing needs no
 * variable: the editor reaches the Low licensing client by `-licensingIpc` (w5427).
 *
 * Traced from: Unity and Windows (the system variables below), the game repo's editor code (every
 * `Environment.GetEnvironmentVariable` under Assets: FF_WORKER_ROOT, FF_TEST_HISTORY, FF_TEST_HISTORY_DIR (w5616: the sandbox's own spool folder), FF_MUTE (w9328: AudioController's mute), FF_NO_STEAM and FFU_NO_STEAM (w11878: no Steam), UNITY_JOBS_NATIVE_LEAK_DETECTION_MODE,
 * TEMP, PATH, HOME, USER; the rest are batch, CI or player variables a daemon never sets), and com.coplaydev.unity-mcp's
 * (its UNITY_MCP_ switches, named in SWITCHES; the telemetry switches, PATH, SystemRoot, ProgramFiles).
 */

/** Windows' own variables: the loader, the shell, the profile and the processor, none of them a credential. */
const WINDOWS = [
  'ALLUSERSPROFILE', 'APPDATA', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'COMPUTERNAME', 'COMSPEC',
  'DRIVERDATA', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'LOGONSERVER', 'NUMBER_OF_PROCESSORS', 'OS', 'PATH', 'PATHEXT',
  'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'PROGRAMDATA', 'PROGRAMFILES',
  'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PUBLIC', 'SESSIONNAME', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERDOMAIN',
  'USERDOMAIN_ROAMINGPROFILE', 'USERNAME', 'USERPROFILE', 'WINDIR',
  // Git for Windows' home (the editor runs git for git packages); the user's names, read by the game's editor scripts.
  'HOME', 'USER',
];

/** The worker root's folders (daemon.ts rootEnv): paths only. Unity reads UPM_CACHE_ROOT and ASSETSTORE_CACHE_PATH. */
const ROOT = ['FF_WORKER_ROOT', 'FF_PLAYER_SLOT_ROOT', 'UV_CACHE_DIR', 'UV_TOOL_DIR', 'UV_TOOL_BIN_DIR', 'FF_DETERMINISM_AUDIT_DIR', 'FF_GAME_DATA_DIR', 'FF_PLAYER_HOME', 'CARGO_HOME', ...Object.keys(workerToolCacheEnv('/', 'win32'))];

/**
 * Switches the bridge and the game's editor scripts read. w6991: the bridge's own names one by one, not a `UNITY_MCP_`
 * prefix (any name under it passed, a short secret too): every `UNITY_MCP_*` that com.coplaydev.unity-mcp v10.3.0
 * (the game's packages-lock.json pin) reads (Editor/Helpers/TelemetryHelper.cs, Services/HttpAutoStartHandler.cs, Services/McpEditorShutdownCleanup.cs,
 * Services/Transport/Transports/StdioBridgeHost.cs) and the game's editor scripts' UNITY_MCP_STATUS_DIR. A name a newer
 * bridge adds is left out and named in the start line; an editor that does not come up without it falls back.
 */
const SWITCHES = [
  'FF_TEST_HISTORY', 'FF_TEST_HISTORY_DIR', 'FF_MUTE', 'FF_NO_STEAM', 'FFU_NO_STEAM', 'UNITY_JOBS_NATIVE_LEAK_DETECTION_MODE', 'DISABLE_TELEMETRY', 'MCP_DISABLE_TELEMETRY',
  'UNITY_MCP_STATUS_DIR', 'UNITY_MCP_ALLOW_BATCH', 'UNITY_MCP_DISABLE_TELEMETRY', 'UNITY_MCP_STDIO_COMMAND_TIMEOUT_MS',
];

/** Every name a fenced editor may get from the daemon's environment, upper-cased (Windows' names are case-insensitive). */
export const FENCED_EDITOR_ENV_ALLOW: ReadonlySet<string> = new Set([...WINDOWS, ...ROOT, ...SWITCHES].map((n) => n.toUpperCase()));

const allowed = (name: string) => FENCED_EDITOR_ENV_ALLOW.has(name.toUpperCase());

export interface FencedEditorEnv {
  /** The environment to start the editor with. */
  env: Record<string, string>;
  /** The daemon's variables left out, by name, sorted. */
  stripped: string[];
  /** Of those, or of the allowed ones dropped all the same, the ones that look like a credential (by name or by value). */
  secretLike: string[];
}

/**
 * The fenced editor's environment: the allowed part of `base` (the daemon's process.env), then `extra` (the launch's own
 * temp, fence and sandbox variables, set by the daemon, never a credential) on top. A variable whose name or value looks
 * like a credential (shared/secretShapes.ts secretEnvNames) is left out even where its name is allowed.
 */
export function fencedEditorEnv(base: NodeJS.ProcessEnv, ...extra: (Record<string, string> | undefined)[]): FencedEditorEnv {
  const kept: Record<string, string> = {};
  const stripped: string[] = [];
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== 'string') continue;
    if (allowed(k)) kept[k] = v;
    else stripped.push(k);
  }
  const env: Record<string, string> = { ...kept };
  // A name the launch sets itself (its TEMP, TMPDIR, USERPROFILE) is replaced, not left out: never reported stripped.
  const set = new Set(extra.flatMap((e) => Object.keys(e ?? {})).map((k) => k.toUpperCase()));
  for (let i = stripped.length - 1; i >= 0; i--) if (set.has(stripped[i].toUpperCase())) stripped.splice(i, 1);
  for (const e of extra) for (const [k, v] of Object.entries(e ?? {})) {
    // One spelling per name: a later `Path` replaces an earlier `PATH`, as Windows would see it.
    for (const old of Object.keys(env)) if (old !== k && old.toUpperCase() === k.toUpperCase()) delete env[old];
    env[k] = v;
  }
  const secret = secretEnvNames(env);
  for (const k of secret) delete env[k];
  const secretLike = [...new Set([...secret, ...secretEnvNames(Object.fromEntries(stripped.map((k) => [k, base[k]])))])].sort();
  return { env, stripped: [...new Set([...stripped, ...secret])].sort(), secretLike };
}

const names = (r: FencedEditorEnv) => `${r.stripped.length} variable(s): ${r.stripped.join(', ') || 'none'}${r.secretLike.length ? `; of them like a credential: ${r.secretLike.join(', ')}` : ''}`;

/** The daemon log's line for one fenced start with the minimal environment (names only, never a value). */
export function fencedEditorEnvLine(project: string, r: FencedEditorEnv): string {
  return `editor env (w5864): ${project} started at Low with the minimal environment; it left out ${names(r)}`;
}

/** The daemon log's line for a fenced start with the daemon's whole environment, after the fallback (names only). */
export function fencedEditorFullEnvLine(project: string, r: FencedEditorEnv): string {
  return `editor env (w5864): ${project} started at Low with the daemon's whole environment (the full-env fallback, until the daemon restarts); the minimal one leaves out ${names(r)}`;
}

/** The WARNING when a fenced editor did not come up with the minimal environment and starts again with the whole one. */
export function fencedEditorFallbackWarning(project: string, why: string, r: FencedEditorEnv | undefined): string {
  return `editor env (w5864): WARNING: ${project} did not come up with the minimal environment (${why}); starting it again once with the daemon's whole environment, which this sandbox keeps until the daemon restarts. The minimal environment left out ${r ? names(r) : 'the variables its start line names'}`;
}

/**
 * w5901: the sandboxes whose fenced editor did not come up with the minimal environment, by project path (case- and
 * slash-insensitive). They start with the daemon's whole environment until the daemon restarts: it lives in memory only.
 */
const fullEnv = new Set<string>();
const projectKey = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
export const fullEnvFallback = {
  has: (project: string) => fullEnv.has(projectKey(project)),
  add: (project: string) => void fullEnv.add(projectKey(project)),
  /** Tests only: the daemon's restart. */
  clear: () => fullEnv.clear(),
};

// What an agent host gets of the daemon's environment, by name (w11567, step 3d). A host started with all of it, whatever the
// computer, a person's shell or another project's settings had put there. One worker program is to serve every project, so a host
// is to get what is named here, what its project named itself in daemon.json's "env", and what its launch gives it. This only
// says what would be left out until FF_HOST_ENV is "on". Hosts that run keep what they started with.
//
// Never on the list: a login of the computer's or of the daemon's own (GH_TOKEN is projectEnv's, a Claude token the launch's).
import { projectNow, type ProjectRun } from '../server/projectRun.ts';
import { RPC_ENV, TOKEN_ENV } from './daemonRpc.ts';

type Env = Record<string, string | undefined>;

const names = (s: string): string[] => s.trim().split(/\s+/);

/** Each entry is a whole name, or the start of one where it ends in `*`. Upper and lower case are one, as on Windows. */
export const HOST_ENV_NAMES: readonly string[] = [
  // Where things are, whose they are and the language.
  ...names(`PATH PATHEXT HOME USER LOGNAME USERNAME USERPROFILE USERDOMAIN USERDOMAIN_ROAMINGPROFILE COMPUTERNAME HOSTNAME LOGONSERVER
    SESSIONNAME HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA PROGRAMDATA ALLUSERSPROFILE PUBLIC PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432
    COMMONPROGRAMFILES COMMONPROGRAMFILES(X86) COMMONPROGRAMW6432 SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC OS DRIVERDATA PSMODULEPATH
    NUMBER_OF_PROCESSORS PROCESSOR_* SHELL SHLVL PWD OLDPWD _ TERM COLORTERM LANG LANGUAGE LC_* TZ TMPDIR TMP TEMP TMPPREFIX`),
  // The person's desktop session: windows, sound, the user's services.
  ...names(`DISPLAY WAYLAND_DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS DESKTOP_SESSION PULSE_SERVER SDL_AUDIO_DRIVER SDL_AUDIODRIVER
    SDL_VIDEODRIVER XDG_* XPC_FLAGS XPC_SERVICE_NAME __CF_USER_TEXT_ENCODING __CFBUNDLEIDENTIFIER OSLOGRATELIMIT INVOCATION_ID
    JOURNAL_STREAM MANAGERPID SYSTEMD_EXEC_PID`),
  // How the network is reached.
  ...names('HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS'),
  // Where tools and their caches are.
  ...names(`CARGO_HOME RUSTUP_HOME RUSTUP_TOOLCHAIN SCCACHE_DIR SCCACHE_CONF SCCACHE_BASEDIRS SCCACHE_LOCAL_RW_MODE DOTNET_ROOT
    DOTNET_CLI_HOME NUGET_PACKAGES NVM_DIR NVM_HOME NVM_SYMLINK NPM_CONFIG_CACHE NPM_CONFIG_PREFIX NPM_CONFIG_USERCONFIG
    COREPACK_ENABLE_AUTO_PIN PIP_CACHE_DIR PLAYWRIGHT_BROWSERS_PATH UV_CACHE_DIR UV_PYTHON_INSTALL_DIR UV_TOOL_BIN_DIR UV_TOOL_DIR
    ASSETSTORE_CACHE_PATH UPM_CACHE_ROOT UNITY_MCP_STATUS_DIR CHOCOLATEYINSTALL PSEXECUTIONPOLICYPREFERENCE HOMEBREW_* VULKAN_SDK VK_* JAVA_HOME EDITOR PAGER
    NODEFAULTCURRENTDIRECTORYINEXEPATH NODE_V8_COVERAGE`),
  // git and gh: their settings, and the project's own token (projectEnv).
  ...names(`GH_TOKEN GITHUB_TOKEN GH_CONFIG_DIR GH_NO_UPDATE_NOTIFIER GH_PROMPT_DISABLED GIT_CONFIG_* GIT_CEILING_DIRECTORIES
    GIT_TERMINAL_PROMPT GIT_SSH_COMMAND GIT_SSH_VARIANT GIT_EDITOR GCM_INTERACTIVE`),
  // Claude Code's settings that hold no login.
  ...names('CLAUDE_CONFIG_DIR CLAUDE_CODE_GIT_BASH_PATH CLAUDE_CODE_TMPDIR DISABLE_AUTOUPDATER MCP_TIMEOUT'),
  // FF Factory's folders and switches: this daemon's own, never one session's, and never its call token (DAEMON_CALL).
  ...names(`FF_WORKER_ROOT FF_APP_DIR FF_GAME_DATA_DIR FF_PLAYER_HOME FF_PLAYER_SLOT_ROOT FF_PLAYER_BROKER FF_PLAYER_CACHE
    FF_UNITY_SLOTS FF_UNITY_EDITOR_HOME FF_UNITY_EDITOR_ROOT FF_UNITY_MCP_EDITOR_STATUS_DIR FF_TEST_HISTORY_DIR FF_NIGHTLY_ROOT
    FF_DETERMINISM_AUDIT_DIR FF_SYSTEM_TMPDIR FF_PINNED_RUST_BIN FF_PINNED_RUST_WHY FF_RUSTUP_HOME_BEFORE FF_COMPILE_CACHE_* FF_SCCACHE
    FF_SCCACHE_* FF_FFU_* FF_CLAUDE_* FF_AGENT_CLAUDE FF_AGENT_PYTHON_GRACE FF_AGY_BUNDLE FF_AGY_HOME FF_AGY_PATH FF_AGY_MODEL
    FF_SKILLS FF_AGENTS_PLUGIN FF_WORKER_ISOLATION FF_WORKER_SSH FF_LANDLOCK_ABI FF_CLEANUP_FACTS FF_DAEMON_SCOPE FF_MACHINE_ID
    FF_ABANDONED_GIT FF_ABANDONED_GIT_FILES FF_ABANDONED_GIT_DAYS FF_SPAWN_THREAD FF_WRITE_THREAD FF_PROBE_GUARD FF_WIN_PROCS FF_GH_THROTTLE
    FF_GH_MAX_WAIT_S FF_PYTHON FF_FFMPEG FF_PR_EVIDENCE FF_MUTE FFU_MUTE FF_NO_STEAM FFU_NO_STEAM FF_CHECKOUT_PIN FF_AGENT_HOST_FAKE FF_AGENT_HOST_CODE`),
];

const whole = new Set(HOST_ENV_NAMES.filter((n) => !n.endsWith('*')));
const starts = HOST_ENV_NAMES.filter((n) => n.endsWith('*')).map((n) => n.slice(0, -1));

/** Whether a host is to get a variable of this name; `own`: the names the project's daemon.json gives in "env". */
export function hostGets(name: string, own: readonly string[] = []): boolean {
  const n = name.toUpperCase();
  return whole.has(n) || starts.some((s) => n.startsWith(s)) || own.some((o) => o.toUpperCase() === n);
}

/** FF_HOST_ENV (daemon.json `env`): "warn" (unset, or a word it does not know) only logs, "on" leaves the rest out, "off" looks at nothing. */
export type HostEnvMode = 'off' | 'warn' | 'on';
export function hostEnvMode(v: string | undefined): HostEnvMode {
  const s = v?.trim().toLowerCase();
  return s === 'off' || s === 'on' ? s : 'warn';
}

/** The names each project's log has said already: once each, however many hosts start. */
const said = new WeakMap<ProjectRun, Set<string>>();

/**
 * The daemon's own call token and address (daemonRpc.ts). No host needs them: each agent gets its own in its LaunchSpec, and a
 * worker that reads its host's environment could otherwise call as the daemon. Left out whatever FF_HOST_ENV says.
 */
const DAEMON_CALL = new Set([RPC_ENV, TOKEN_ENV]);
const withoutDaemonCall = (env: Env): Env =>
  Object.keys(env).some((k) => DAEMON_CALL.has(k.toUpperCase())) ? Object.fromEntries(Object.entries(env).filter(([k]) => !DAEMON_CALL.has(k.toUpperCase()))) : env;

/** `env` as a new host of the project whose work this is starts with it. Names what is not on the list, never a value. */
export function listedHostEnv(all: Env, log: (line: string) => void, mode: HostEnvMode = hostEnvMode(process.env.FF_HOST_ENV)): Env {
  const env = withoutDaemonCall(all);
  if (mode === 'off') return env;
  const p = projectNow();
  const out = Object.keys(env).filter((k) => env[k] !== undefined && !hostGets(k, p.envNames));
  if (!out.length) return env;
  let told = said.get(p);
  if (!told) said.set(p, (told = new Set()));
  const fresh = out.filter((k) => !told.has(k)).sort();
  for (const k of fresh) told.add(k);
  if (fresh.length) {
    const what = mode === 'on' ? 'a new host does not get' : 'a new host gets, and FF_HOST_ENV "on" would leave out,';
    log(`host environment: ${what} ${fresh.map((k) => JSON.stringify(k).slice(1, -1)).join(', ')} (on neither the list nor daemon.json's "env", w11567)`);
  }
  if (mode !== 'on') return env;
  const left = new Set(out);
  return Object.fromEntries(Object.entries(env).filter(([k]) => !left.has(k)));
}

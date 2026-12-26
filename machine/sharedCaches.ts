import { bareEnv } from './maxEventsFence.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentRustToolchainBin, pinnedRustReady } from '../server/agentRust.ts';
import { agentAgyDir, agentGhDir, agentGitleaksDir, agentShellcheckDir, agentUvDir, pinnedAgyReady, pinnedGhReady, pinnedGitleaksReady, pinnedShellcheckReady, pinnedUvReady } from '../server/agentUvGh.ts';
import { MEDIUM_CACHE_CHILD } from '../server/claudeHome.ts';
import { DAEMON_RUST_FOLDER, PINNED_RUST, PINNED_RUSTUP, rustToolchainFolder, type RustTarget } from '../server/rustPin.ts';
import { DAEMON_AGY_FOLDER, DAEMON_GH_FOLDER, DAEMON_GITLEAKS_FOLDER, DAEMON_SHELLCHECK_FOLDER, DAEMON_UV_FOLDER, PINNED_AGY, PINNED_GH, PINNED_GITLEAKS, PINNED_SHELLCHECK, PINNED_UV } from '../server/uvGhPin.ts';
import { fencedArgv, type WorkerFence } from '../server/workerFence.ts';
import { isExplicitMedium } from './lowIntegrity.ts';
import { FF_LANDLOCK, LOCK_PYTHON } from './writeLock.ts';
import { execFileOffThread } from '../server/spawnThread.ts';

/**
 * The machine's shared caches inside the worker install folder (w5281). Before it, every `uv run --with pillow ...` the
 * worker prompt prescribes filled the user's own uv cache (`~/.cache/uv`, 36.9 GB on m5 on 2026-11-23: 64 cached
 * environments, 62 of them older than 14 days, and 19.5 GB of archives), and the game's determinism audits wrote
 * `DeterminismAudit` (5.2 GB) into the game's data folder: both outside the folder, where no agent and no clean-up may delete.
 * The daemon puts these in its own environment (rootEnv), so every agent, editor, player and batch run it starts inherits them.
 */
export const sharedCacheDir = (root: string) => path.join(root, 'cache');
export const workerUvCacheDir = (root: string) => path.join(sharedCacheDir(root), 'uv');
/**
 * The daemon's and Medium agents' own uv cache, <root>/cache-medium/uv (w5565, item 5 of the w5451 audit): they run uvx
 * (the Unity MCP server) and `uv run --with ...` from it, so it sits where no worker fence lets a worker write, and
 * sandbox agents keep workerUvCacheDir (daemon.ts runSpec).
 */
export const mediumUvCacheDir = (root: string) => path.join(root, MEDIUM_CACHE_CHILD, 'uv');

/**
 * The daemon's own UV_CACHE_DIR at start (w5565): the Medium cache, also in place of the workers' one a daemon started by
 * an older one may have carried over; one daemon.json names (any other folder) stays. Undefined when it is already right.
 */
export function mediumUvCacheFor(env: Record<string, string | undefined>, root: string): string | undefined {
  const cur = env.UV_CACHE_DIR;
  if (cur && path.resolve(cur) !== path.resolve(workerUvCacheDir(root))) return undefined;
  return mediumUvCacheDir(root);
}

/**
 * uv's tool folder (UV_TOOL_DIR, default ~/.local/share/uv/tools, %APPDATA%\uv\tools on Windows), split the way w5565
 * split the cache (w5693). `uvx` takes a temp file there on every run (uv 0.11.27: "Could not create temporary file ...
 * at path ~/.local/share/uv/tools/.tmpXXXX"), and no worker fence lets a worker write the person's home, so on m5 every
 * Seatbelt-fenced sandbox agent's Unity MCP server (`uvx --from mcpforunityserver ...`) exited at start: UnityMCP
 * CONNECTION_CLOSED. Opening the home folder to workers is no fix: the daemon and Medium agents run uvx from it too, so a
 * worker could plant a tool there that runs outside the fence. So workers get <root>/cache/uv-tools, which every fence
 * already opens (the `cache` child), and the daemon and Medium agents <root>/cache-medium/uv-tools, which none does.
 */
export const workerUvToolDir = (root: string) => path.join(sharedCacheDir(root), 'uv-tools');
export const mediumUvToolDir = (root: string) => path.join(root, MEDIUM_CACHE_CHILD, 'uv-tools');

/**
 * The daemon's own UV_TOOL_DIR at start (w5693), as mediumUvCacheFor: unset or the workers' one moves to the Medium
 * folder; one daemon.json names (any other folder) stays. Undefined when there is nothing to change.
 */
export function mediumUvToolFor(env: Record<string, string | undefined>, root: string): string | undefined {
  const cur = env.UV_TOOL_DIR;
  if (cur && path.resolve(cur) !== path.resolve(workerUvToolDir(root))) return undefined;
  return mediumUvToolDir(root);
}

/**
 * Sets the daemon's UV_TOOL_DIR to the Medium tool folder once it is made (w5693). The fallback, so a machine never loses
 * its daemon's or Medium agents' uvx over it: when the folder cannot be made, UV_TOOL_DIR stays as it was (uv's own
 * default, what every daemon used before w5693) and the answer is the warning to log. Undefined when nothing was to do.
 */
export function applyMediumUvToolDir(env: Record<string, string | undefined>, root: string, mkdir: (dir: string) => void = (d) => fs.mkdirSync(d, { recursive: true })): string | undefined {
  const dir = mediumUvToolFor(env, root);
  if (!dir) return undefined;
  try {
    mkdir(dir);
  } catch (e) {
    return `uv tool folder: could not make ${dir} (${(e as Error).message}); the daemon and Medium agents keep ${env.UV_TOOL_DIR ? env.UV_TOOL_DIR : "uv's own default"} (w5693)`;
  }
  env.UV_TOOL_DIR = dir;
  return `uv tool folder: ${dir} for the daemon and Medium agents; sandbox agents use ${workerUvToolDir(root)} (w5693)`;
}

/**
 * uv's tool bin folder (UV_TOOL_BIN_DIR, default ~/.local/bin), where `uv tool install` puts a tool's command (w5745).
 * `uvx` never writes it; a sandbox agent's `uv tool install` did, and every fence refuses the person's home, so workers
 * get <root>/cache/uv-bin. The daemon and Medium agents keep ~/.local/bin: it is on their PATH, which a folder of their
 * own would not be, and no worker can write it.
 */
export const workerUvToolBinDir = (root: string) => path.join(sharedCacheDir(root), 'uv-bin');

/**
 * What a sandbox agent's environment adds, and its editor's (w5745: machine/sandboxes.ts realPoolDeps): w5565 the workers'
 * uv cache in place of the daemon's Medium one; w5693 the workers' uv tool folder; w5745 the workers' uv tool bin folder.
 * The cache: one daemon.json names (any other folder) stays. The tool and bin folders: only one inside the workers' cache
 * stays; uv's default in the person's home (unset), the Medium one or any other folder becomes the workers' one, since
 * workers write only inside the root and every fence refuses the rest. This is the one rule (w5745 (a)): the Seatbelt
 * fence's env (server/workerFence.ts fenceEnv) no longer sets its own. uv's managed Pythons (UV_PYTHON_INSTALL_DIR) stay
 * where they are, read-only to workers: docs/worker-root.md 2.8.
 */
export function sandboxUvEnv(env: Record<string, string | undefined>, root: string | undefined): Record<string, string> {
  if (!root) return {};
  const same = (a: string, b: string) => path.resolve(a) === path.resolve(b);
  const inCache = (p: string | undefined) => {
    if (!p) return false;
    const rel = path.relative(path.resolve(sharedCacheDir(root)), path.resolve(p));
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  const out: Record<string, string> = {};
  if (env.UV_CACHE_DIR && same(env.UV_CACHE_DIR, mediumUvCacheDir(root))) out.UV_CACHE_DIR = workerUvCacheDir(root);
  if (!inCache(env.UV_TOOL_DIR)) out.UV_TOOL_DIR = workerUvToolDir(root);
  if (!inCache(env.UV_TOOL_BIN_DIR)) out.UV_TOOL_BIN_DIR = workerUvToolBinDir(root);
  return out;
}
/**
 * Read by the game (FF_DETERMINISM_AUDIT_DIR, NetworkDeterminismAuditRetention.AuditRoot) and the audit scripts in place of
 * `<game data>/DeterminismAudit`. No clean-up pass deletes in it (server/cleanup.ts PROTECTED_SEGMENTS: an `audit` segment is
 * never removed); the game's own retention keeps it to 40 entries and 10 GB.
 */
export const workerDeterminismAuditDir = (root: string) => path.join(sharedCacheDir(root), 'determinism-audit');

/**
 * The other tools' caches, each by the variable its own docs give (w5297, lothsahn: "under no circumstances should workers
 * write outside of ffw"). Without them a worker's `pip`, `npx`, Playwright, Unity's Package Manager and Asset Store
 * downloads, `dotnet` and every XDG-following tool wrote into the person's home folder. Caches only: nothing here holds a
 * login, a licence or a setting a person made, so a fresh folder costs one download. Basis, all sourced:
 * - UPM_CACHE_ROOT, ASSETSTORE_CACHE_PATH: Unity manual, "upm config cache" and "Customize the asset package cache
 *   location" (the variable beats the Preferences window and the user config file).
 * - PIP_CACHE_DIR, npm_config_cache, NUGET_PACKAGES, DOTNET_CLI_HOME, PLAYWRIGHT_BROWSERS_PATH: each tool's own docs.
 * - XDG_CACHE_HOME (macOS and Linux): the XDG base directory spec; uv, pip, gh, Mesa's shader cache and Unity's Linux
 *   editor cache follow it. Not XDG_CONFIG_HOME or XDG_DATA_HOME: Unity's Linux licence and gh's login live there.
 * - GH_NO_UPDATE_NOTIFIER: gh writes its update check's state.yml under the home folder; with a token in GH_TOKEN it writes
 *   nothing else (gh help environment).
 * Exported for tests (server/outsideWrites.test.ts lists every path variable and fails on one outside the root).
 */
export function workerToolCacheEnv(root: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const c = (...p: string[]) => path.join(sharedCacheDir(root), ...p);
  return {
    PIP_CACHE_DIR: c('pip'),
    npm_config_cache: c('npm'),
    UPM_CACHE_ROOT: c('upm'),
    ASSETSTORE_CACHE_PATH: c('asset-store'),
    NUGET_PACKAGES: c('nuget', 'packages'),
    DOTNET_CLI_HOME: c('dotnet'),
    PLAYWRIGHT_BROWSERS_PATH: c('ms-playwright'),
    ...(platform === 'win32' ? {} : { XDG_CACHE_HOME: c('xdg') }),
    GH_NO_UPDATE_NOTIFIER: '1',
  };
}

/**
 * Where a Unity editor the daemon starts keeps its temp files on Windows (w5297): `<root>/tmp/unity` in place of the
 * person's `%LOCALAPPDATA%\Temp` (the editor's crash folders, Bee's and the shader compiler's scratch). Windows only:
 * there Unity's licensing client talks over a named pipe, not a file in the temp folder. macOS and Linux: editorTmpdirEnv
 * (w5833), behind a switch. Empty without a root.
 */
export function editorTempEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (platform !== 'win32' || !env.FF_WORKER_ROOT) return {};
  const t = path.join(env.FF_WORKER_ROOT, 'tmp', 'unity');
  // TMPDIR too (w6000): Git Bash, Python and the tools the editor starts read it, and inherited it would be the daemon's
  // own <root>/tmp-daemon, closed to a fenced (Low) editor.
  return { TMP: t, TEMP: t, TMPDIR: t };
}

/** w5833: the longest TMPDIR a sandbox editor gets. Unix socket paths stop at 104 bytes (macOS; 108 on Linux), and the editor's .NET binds `<TMPDIR>/dotnet-diagnostic-<pid>-<start>-socket` (up to 51 more bytes) and `<TMPDIR>/<random>.xyu/ipc_<pid>_htc_1` there (measured on biscuit). */
export const EDITOR_TMPDIR_MAX = 50;

/**
 * A sandbox editor's temp folder on macOS and Linux (w5833, lothsahn: "under no circumstances should workers write outside
 * of ffw", "And not just Windows, Mac and Linux too"): TMPDIR=`<root>/tmp/editor-<sandbox>` when daemon.json
 * `editorTmpdir` is "on" (`ops_worker machine_update editor_tmpdir`; off by default, and off is the recovery). Measured on
 * biscuit (Unity 6000.3.19f1, a batch editor of the game under strace, 2026-11-25): the editor finds the licensing client,
 * UPM, the shader compiler and ILPP on fixed `/tmp` paths whatever TMPDIR says, and licensed and resolved its packages with
 * it moved; what follows TMPDIR is .NET's diagnostic and IPC sockets, Roslyn's VBCSCompiler folder, UnityCBMCrashes and
 * `Path.GetTempPath()` (the game's tests). Windows has editorTempEnv. Empty when off, on Windows, without a root, or past
 * EDITOR_TMPDIR_MAX.
 */
export function editorTmpdirEnv(root: string | undefined, sandbox: string, on: boolean, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (!on || platform === 'win32' || !root) return {};
  const t = path.join(root, 'tmp', `editor-${sandbox}`);
  return t.length > EDITOR_TMPDIR_MAX ? {} : { TMPDIR: t };
}

/**
 * The machine's cargo home inside the install folder (w5501): the crates registry, its index and git checkouts every ffu
 * slot and every worker's cargo shares. Before it, BEAST's agents used the person's `~/.cargo` on C:, where a worker under
 * the Windows Low-integrity fence cannot write: a `cargo fetch` of a crate not yet downloaded failed with "Access is denied
 * (os error 5)" (measured 2026-11-24, w5499). `cache` is a root child, so every fence lets a worker write it: Windows labels
 * it Low with (OI)(CI) and what is made in it inherits Low (lowIntegrity.ts lowTargets), and Seatbelt and Landlock open
 * it with the other WORKER_CHILDREN (lowIntegrity.ts openChildren, w5569).
 */
export const workerCargoHomeDir = (root: string) => path.join(sharedCacheDir(root), 'cargo');
/** Root children a cargo home already set there may not stay in: the daemon's and the secrets (no worker writes them) and the CI runners' (Medium on Windows, lowIntegrity.ts CI_CHILDREN). */
const CARGO_HOME_NOT_UNDER = ['daemon', 'secrets', 'ffu-runners'];

/**
 * The CARGO_HOME the daemon gives its agents, and the old one to seed it from. A CARGO_HOME already inside the root and
 * writable for a worker stays (LothDesktop's `V:/ffw/tools/cargo`, set in its environment); anything else (unset, so
 * cargo's `~/.cargo`, or a folder outside the root) moves to `<root>/cache/cargo`, seeded from the old one. Exported for tests.
 */
export function workerCargoHome(root: string, env: NodeJS.ProcessEnv, home: string, p: typeof path = path, exists: (f: string) => boolean = fs.existsSync): { home: string; seedFrom?: string } {
  const now = env.CARGO_HOME?.trim();
  if (now) {
    const rel = p.relative(p.resolve(root), p.resolve(now));
    const first = rel.split(/[\\/]/)[0]?.toLowerCase() ?? '';
    // w5717: `tools` is Medium on Windows and a Low worker cannot make a new folder in it, so a cargo home there stays
    // only while it is there; once gone it moves to `<root>/cache/cargo` like any other.
    const gone = first === 'tools' && !exists(p.resolve(now));
    if (rel && !rel.startsWith('..') && !p.isAbsolute(rel) && !CARGO_HOME_NOT_UNDER.includes(first) && !gone) return { home: p.resolve(now) };
  }
  const to = p.join(root, 'cache', 'cargo');
  const from = now ? p.resolve(now) : p.join(home, '.cargo');
  return p.resolve(from).toLowerCase() === p.resolve(to).toLowerCase() ? { home: to } : { home: to, seedFrom: from };
}

/** What a seed copies from the old cargo home: the registry's index and downloaded crates, git dependencies' bare clones, and its config. Not `bin` (the person's installed tools, found on PATH where they are), `registry/src` (unpacked again from the cache), nor `credentials*` (a login). */
export const CARGO_SEED_PIECES = [['registry', 'index'], ['registry', 'cache'], ['git', 'db'], ['config.toml'], ['config']];

/**
 * Seeds a new cargo home from the old one (w5501), so the first build after the move downloads nothing: each piece of
 * CARGO_SEED_PIECES that the old home has and the new one lacks is copied into `<to>/.seed` and renamed into place, so
 * cargo never sees half a piece (a worker's cargo that made a piece first keeps its own; the copy is dropped). Reads the
 * old home only: nothing there is written, moved or deleted. Never throws; answers a line for the daemon's log.
 */
export async function seedCargoHome(from: string, to: string, o: { cp?: (a: string, b: string) => Promise<void> } = {}): Promise<string> {
  const cp = o.cp ?? ((a: string, b: string) => fs.promises.cp(a, b, { recursive: true, errorOnExist: false, force: false, preserveTimestamps: true }));
  const holds = (a: string, b: string) => {
    const x = path.relative(path.resolve(a), path.resolve(b));
    return x === '' || (!x.startsWith('..') && !path.isAbsolute(x));
  };
  if (holds(from, to) || holds(to, from)) return `cargo home: not seeding ${to} from ${from}: one holds the other`;
  const done: string[] = [];
  const failed: string[] = [];
  const stage = path.join(to, '.seed');
  for (const piece of CARGO_SEED_PIECES) {
    const src = path.join(from, ...piece);
    const dst = path.join(to, ...piece);
    const name = piece.join('/');
    try {
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
      const tmp = path.join(stage, piece.join('-'));
      await fs.promises.rm(tmp, { recursive: true, force: true });
      await fs.promises.mkdir(stage, { recursive: true });
      await cp(src, tmp);
      await fs.promises.mkdir(path.dirname(dst), { recursive: true });
      if (fs.existsSync(dst)) await fs.promises.rm(tmp, { recursive: true, force: true });
      else {
        await fs.promises.rename(tmp, dst);
        done.push(name);
      }
    } catch (e) {
      failed.push(`${name} (${(e as Error).message.slice(0, 160)})`);
    }
  }
  await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => undefined);
  if (!done.length && !failed.length) return `cargo home: ${to} (nothing to seed from ${from})`;
  return `cargo home: ${to}${done.length ? `, seeded ${done.join(', ')} from ${from}` : ''}${failed.length ? `; could not copy ${failed.join('; ')} (cargo downloads them)` : ''}`;
}

/**
 * A batch Unity run under `unity-slot run` that names no `-logFile` wrote the person's own Editor.log
 * (`%LOCALAPPDATA%\Unity\Editor`, `~/Library/Logs/Unity`, `~/.config/unity3d`), over the one their own editor keeps (w5297).
 * Such a run gets `-logFile <TMPDIR>/unity-<label>-<time>.log`, the worker's own temp folder; anything else is left as given.
 * Undefined when nothing is added.
 */
export function batchUnityLogFile(rest: string[], env: NodeJS.ProcessEnv, label: string, now = new Date()): string | undefined {
  const [cmd = '', ...args] = rest;
  const base = cmd.replace(/\\/g, '/').split('/').pop() ?? '';
  if (!/^unity(\.exe)?$/i.test(base)) return undefined;
  if (!args.some((a) => /^-batchmode$/i.test(a)) || args.some((a) => /^-logfile$/i.test(a))) return undefined;
  const dir = env.TMPDIR || env.TEMP || env.TMP || (env.FF_WORKER_ROOT ? path.join(env.FF_WORKER_ROOT, 'tmp') : undefined);
  if (!dir) return undefined;
  const slug = label.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'run';
  return path.join(dir, `unity-${slug}-${now.toISOString().replace(/[-:.]/g, '').slice(0, 15)}.log`);
}

/** A normal prune this often; below the soft threshold, this often instead. */
export const UV_PRUNE_EVERY_HOURS = 24;
export const UV_PRUNE_LOW_EVERY_HOURS = 1;
/**
 * `uv cache prune` waits while another uv process reads the cache (its in-use check; never `--force`, which would pull files
 * from under a running `uv run`). A prune still waiting after this is ended and tried again at the next turn.
 */
export const UV_PRUNE_TIMEOUT_MS = 15 * 60_000;

/** Where uv may be when the daemon's PATH (a launchd or service PATH) lacks it: PATH first, then the installers' places. */
export function uvCandidates(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): string[] {
  const exe = platform === 'win32' ? 'uv.exe' : 'uv';
  const P = platform === 'win32' ? path.win32 : path.posix;
  const sep = platform === 'win32' ? ';' : ':';
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const onPath = (env[pathKey] ?? '').split(sep).filter(Boolean).map((d) => P.join(d, exe));
  const extra =
    platform === 'win32'
      ? [P.join(home, '.local', 'bin', exe), P.join(home, '.cargo', 'bin', exe), ...(env.LOCALAPPDATA ? [P.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', exe)] : [])]
      : [P.join(home, '.local', 'bin', exe), P.join(home, '.cargo', 'bin', exe), '/opt/homebrew/bin/uv', '/usr/local/bin/uv', '/usr/bin/uv'];
  return [...new Set([...onPath, ...extra])];
}

export function findUv(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), platform: NodeJS.Platform = process.platform, exists = (p: string) => fs.existsSync(p)): string | undefined {
  return uvCandidates(env, home, platform).find((p) => exists(p));
}

/**
 * The pinned uv 0.13.10 (server/uvGhPin.ts PINNED_UV) the worker install places and only the daemon writes, as the daemon
 * runs it: the Unity MCP's uvx, the cache warm-up and the prune (w7004 step 3b). Windows: `<root>\tools\uv\uv.exe` and
 * `uvx.exe`, only when pinnedUvReady says the files there are the stamped ones, never just because the folder exists. Mac and
 * Linux: `<appDir>/uv-<version>/uv` and `uvx` (DAEMON_UV_FOLDER), both files; workers cannot write the daemon's folder, so
 * there is no stamp to check (scripts/worker/tools.sh hashed the tarball). Undefined otherwise, and `d.why` is told why (for a
 * log line, not an error): the daemon then keeps the computer's uv, as before step 3b.
 *
 * The daemon asks once per process (machine/daemon.ts pinnedUvDecision), because `uv cache prune` of uv 0.13.10 deletes every
 * bucket of uv 0.11 and 0.12 and theirs those of 0.13.10 (the bucket names differ): the uvx agents run, the warm-up that fills
 * their cache and the prune of it must be one uv.
 */
/** A lookup kept once made: called, it looks itself when it is due; `due` and `keep` let a thread make the look first (w11127). */
export interface KeptLookup<T> {
  (): T | undefined;
  /** Whether a call now would look (never looked, or a miss old enough to look again). */
  due(): boolean;
  /** Takes a look made elsewhere, as its own; one that is no longer due is dropped. */
  keep(found: T | undefined, why: string): void;
}

/**
 * w10802: Memoize a pinned tool lookup so a hit is kept for the process lifetime, while a miss is re-checked after
 * `recheckMs` (default 60 s), matching agentPythonLookup and pinnedNodeDecision. Eliminates permanent `null` memoization
 * when a tool is placed after daemon startup (e.g. via `worker.ts tools` or a background sync) without needing a daemon restart.
 */
export function pinnedToolLookup<T>(
  find: (why: (w: string) => void) => T | undefined,
  d: {
    now?: () => number;
    recheckMs?: number;
    onHit?: (found: T, wasMiss: boolean) => void;
    onFirstMiss?: (why: string) => void;
  } = {},
): KeptLookup<T> {
  const now = d.now ?? (() => performance.now());
  const recheckMs = d.recheckMs ?? 60_000;
  let memo: T | null | undefined;
  let missAt = 0;
  const due = () => memo === undefined || (memo === null && now() - missAt >= recheckMs);
  const keep = (found: T | undefined, why: string) => {
    if (!due()) return;
    const before = memo;
    memo = found ?? null;
    missAt = now();
    if (found !== undefined) d.onHit?.(found, before === null);
    else if (before === undefined) d.onFirstMiss?.(why);
  };
  const lookup = () => {
    if (due()) {
      let why = 'not found';
      const found = find((w) => (why = w));
      keep(found, why);
    }
    return memo ?? undefined;
  };
  return Object.assign(lookup, { due, keep });
}

/** Optional parent tool locations for a project's (child) daemon, light (w10802) or full (w11595): resolves the machine's single shared pinned tool cache. */
export type PinnedToolParents = {
  /** Parent daemon's worker root (Windows `<parentRoot>\tools\<name>`). */
  parentRoot?: string;
  /** Parent daemon's appDir / read-only codeAppDir (macOS/Linux `<parentAppDir>/<tool>-<version>`). */
  parentAppDir?: string;
};

type PinnedBinDeps = PinnedToolParents & {
  ready?: (root: string) => { ok: boolean; why: string };
  isFile?: (p: string) => boolean;
  why?: (why: string) => void;
};

export function pinnedUv(
  root: string | undefined,
  appDir: string,
  platform: NodeJS.Platform = process.platform,
  d: PinnedBinDeps = {},
): { uv: string; uvx: string } | undefined {
  const no = (why: string) => {
    d.why?.(why);
    return undefined;
  };
  if (platform === 'win32') {
    const roots = [root, d.parentRoot].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
    if (!roots.length) return no('no worker root');
    const ready = d.ready ?? ((x: string) => pinnedUvReady(x));
    let lastWhy = 'not found';
    for (const rRoot of roots) {
      const r = ready(rRoot);
      if (r.ok) {
        const dir = agentUvDir(rRoot);
        return { uv: path.win32.join(dir, 'uv.exe'), uvx: path.win32.join(dir, 'uvx.exe') };
      }
      lastWhy = r.why;
    }
    return no(lastWhy);
  }
  if (platform !== 'darwin' && platform !== 'linux') return no(`no pinned uv ${PINNED_UV.version} for ${platform}`);
  const isFile = d.isFile ?? ((p: string) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true);
  const dirs = [appDir, d.parentAppDir].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
  let lastMissing: string[] = [];
  for (const dir of dirs) {
    const uv = path.join(dir, DAEMON_UV_FOLDER, 'uv');
    const uvx = path.join(dir, DAEMON_UV_FOLDER, 'uvx');
    const missing = [uv, uvx].filter((p) => !isFile(p));
    if (!missing.length) return { uv, uvx };
    lastMissing = missing;
  }
  return no(`no file at ${lastMissing.join(' or ')}`);
}

/**
 * w7004 step 4: the pinned gh the daemon and agents run, as pinnedUv: Windows `<root>\tools\gh\bin\gh.exe` only when
 * pinnedGhReady's whole-tree stamp checks, Mac and Linux `<daemon folder>/gh-<version>/bin/gh` (tools.sh ff_gh_dir) when it is
 * a file; else undefined, and `why` says why. Never throws.
 */
export function pinnedGh(
  root: string | undefined,
  appDir: string,
  platform: NodeJS.Platform = process.platform,
  d: PinnedBinDeps = {},
): string | undefined {
  return pinnedBin({ name: 'gh', version: PINNED_GH.version, winDir: agentGhDir, ready: pinnedGhReady, folder: DAEMON_GH_FOLDER }, root, appDir, platform, d);
}

/**
 * w8014: Google's pinned Antigravity CLI, whose folder the daemon puts on agents' PATH, as pinnedGh: Windows
 * `<root>\tools\agy\bin\agy.exe` only when pinnedAgyReady's whole-tree stamp checks, Mac and Linux
 * `<daemon folder>/agy-<version>/bin/agy` (tools.sh ff_agy_dir) when it is a file; else undefined, and `why` says why. The
 * daemon never runs it. Never throws.
 */
export function pinnedAgy(
  root: string | undefined,
  appDir: string,
  platform: NodeJS.Platform = process.platform,
  d: PinnedBinDeps = {},
): string | undefined {
  return pinnedBin({ name: 'agy', version: PINNED_AGY.version, winDir: agentAgyDir, ready: pinnedAgyReady, folder: DAEMON_AGY_FOLDER }, root, appDir, platform, d);
}

/** What pinnedAgy does, for a tool whose one program is `<folder>/bin/<name>` (`.exe` on Windows, in `<root>\tools\<name>`). */
function pinnedBin(
  t: { name: string; version: string; winDir: (root: string) => string; ready: (root: string) => { ok: boolean; why: string }; folder: string },
  root: string | undefined,
  appDir: string,
  platform: NodeJS.Platform,
  d: PinnedBinDeps,
): string | undefined {
  const no = (why: string) => {
    d.why?.(why);
    return undefined;
  };
  if (platform === 'win32') {
    const roots = [root, d.parentRoot].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
    if (!roots.length) return no('no worker root');
    const ready = d.ready ?? t.ready;
    let lastWhy = 'not found';
    for (const rRoot of roots) {
      const r = ready(rRoot);
      if (r.ok) return path.win32.join(t.winDir(rRoot), 'bin', `${t.name}.exe`);
      lastWhy = r.why;
    }
    return no(lastWhy);
  }
  if (platform !== 'darwin' && platform !== 'linux') return no(`no pinned ${t.name} ${t.version} for ${platform}`);
  const isFile = d.isFile ?? ((p: string) => {
    try {
      return fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;
    } catch {
      return false;
    }
  });
  const dirs = [appDir, d.parentAppDir].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
  let lastExe = '';
  for (const dir of dirs) {
    const exe = path.join(dir, t.folder, 'bin', t.name);
    if (isFile(exe)) return exe;
    lastExe = exe;
  }
  return no(`no file at ${lastExe}`);
}

/**
 * w8987: the pinned ShellCheck, whose folder the daemon puts on agents' PATH (`npm run prepush` finds it there), as pinnedAgy:
 * Windows `<root>\tools\shellcheck\bin\shellcheck.exe` only when pinnedShellcheckReady's whole-tree stamp checks, Mac and Linux
 * `<daemon folder>/shellcheck-<version>/bin/shellcheck` (tools.sh ff_shellcheck_dir) when it is a file; else undefined, and
 * `why` says why. The daemon never runs it. Never throws.
 */
export const pinnedShellcheck = (root: string | undefined, appDir: string, platform: NodeJS.Platform = process.platform, d: PinnedBinDeps = {}): string | undefined =>
  pinnedBin({ name: 'shellcheck', version: PINNED_SHELLCHECK.version, winDir: agentShellcheckDir, ready: pinnedShellcheckReady, folder: DAEMON_SHELLCHECK_FOLDER }, root, appDir, platform, d);

/** w8987: the pinned gitleaks, the same way (`<root>\tools\gitleaks\bin\gitleaks.exe`, `<daemon folder>/gitleaks-<version>/bin/gitleaks`; tools.sh ff_gitleaks_dir). */
export const pinnedGitleaks = (root: string | undefined, appDir: string, platform: NodeJS.Platform = process.platform, d: PinnedBinDeps = {}): string | undefined =>
  pinnedBin({ name: 'gitleaks', version: PINNED_GITLEAKS.version, winDir: agentGitleaksDir, ready: pinnedGitleaksReady, folder: DAEMON_GITLEAKS_FOLDER }, root, appDir, platform, d);

/**
 * w7004: the rustc and cargo of the pinned Rust toolchain (server/rustPin.ts) the baseline probe runs, as pinnedGh: Windows
 * <root>/tools/rust (agentRustToolchainBin: rustup/toolchains/<toolchain>-<triple>/bin) only when pinnedRustReady's whole-tree stamp checks, Mac and
 * Linux the same folder under `<daemon folder>/rust-<toolchain>` (tools.sh ff_rust_dir) when both are files; else undefined, and
 * `why` says why. Warn-only: nothing runs them but the probe, and no PATH holds them. `arch` is process.arch by default. Never throws.
 */
export function pinnedRust(
  root: string | undefined,
  appDir: string,
  platform: NodeJS.Platform = process.platform,
  d: PinnedBinDeps & { arch?: string } = {},
): { rustc: string; cargo: string } | undefined {
  const no = (why: string) => {
    d.why?.(why);
    return undefined;
  };
  const arch = d.arch ?? process.arch;
  if (platform === 'win32') {
    const roots = [root, d.parentRoot].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
    if (!roots.length) return no('no worker root');
    const ready = d.ready ?? ((x: string) => pinnedRustReady(x, arch));
    let lastWhy = 'not found';
    for (const rRoot of roots) {
      const r = ready(rRoot);
      if (r.ok) {
        const bin = agentRustToolchainBin(rRoot, arch);
        return bin ? { rustc: path.win32.join(bin, 'rustc.exe'), cargo: path.win32.join(bin, 'cargo.exe') } : no(`no pinned rustup ${PINNED_RUSTUP.version} build for win32-${arch}`);
      }
      lastWhy = r.why;
    }
    return no(lastWhy);
  }
  if (platform !== 'darwin' && platform !== 'linux') return no(`no pinned Rust ${PINNED_RUST.toolchain} for ${platform}`);
  const target = `${platform}-${arch}` as RustTarget;
  if (!PINNED_RUSTUP.assets[target]) return no(`no pinned rustup ${PINNED_RUSTUP.version} build for ${target}`);
  const isFile = d.isFile ?? ((p: string) => {
    try {
      return fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;
    } catch {
      return false;
    }
  });
  const dirs = [appDir, d.parentAppDir].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
  let lastMissing: string[] = [];
  for (const dir of dirs) {
    const bin = path.join(dir, DAEMON_RUST_FOLDER, 'rustup', 'toolchains', rustToolchainFolder(target), 'bin');
    const rustc = path.join(bin, 'rustc');
    const cargo = path.join(bin, 'cargo');
    const missing = [rustc, cargo].filter((p) => !isFile(p));
    if (!missing.length) return { rustc, cargo };
    lastMissing = missing;
  }
  return no(`no file at ${lastMissing.join(' or ')}`);
}

/** The bytes `uv cache prune` says it removed ("Removed 67 files (527.2KiB)"), 0 when it removed nothing. */
export function prunedBytes(out: string): number {
  const m = /Removed\s+[\d,]+\s+files?\s+\(([\d.]+)\s*([KMGT]?i?B)\)/i.exec(out);
  if (!m) return 0;
  const unit = m[2]!.toUpperCase();
  const pow = ({ B: 0, KIB: 1, KB: 1, MIB: 2, MB: 2, GIB: 3, GB: 3, TIB: 4, TB: 4 } as Record<string, number>)[unit] ?? 0;
  return Math.round(Number(m[1]) * 1024 ** pow);
}

export interface UvPruneDeps {
  dir: string;
  uv(): string | undefined;
  run(uv: string, args: string[], timeoutMs: number): Promise<{ out: string; error?: string }>;
  log(line: string): void;
  now?: () => number;
  /** Runs the prune as the daemon's own write, for the shared-lock warn watch (w6314: m5 logged its deletes as a worker's). */
  around?: <T>(f: () => Promise<T>) => Promise<T>;
  /** w8101 (r422 finding 6): the prune deletes in a cache workers may write, so it runs with their rights (UvRunAs). */
  as?: UvRunAs;
}

/** One `uv cache prune` of the machine's shared uv cache at a time, daily (hourly while space is low), never blocking a pass. */
export class UvCachePruner {
  private lastAt = 0;
  private running?: Promise<number | undefined>;
  private readonly d: UvPruneDeps;
  constructor(d: UvPruneDeps) {
    this.d = d;
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  due(low: boolean): boolean {
    if (this.running) return false;
    const every = (low ? UV_PRUNE_LOW_EVERY_HOURS : UV_PRUNE_EVERY_HOURS) * 3_600_000;
    return this.now() - this.lastAt >= every;
  }

  /** Starts a prune when one is due and returns it (the bytes freed, undefined when it did not run); the caller need not wait. */
  maybe(low: boolean): Promise<number | undefined> | undefined {
    if (!this.due(low)) return undefined;
    return this.start();
  }

  /**
   * w9062: a prune that ended no more than `maxAgeMs` ago, run now when there is none (the one in progress waited for), so
   * the slot caches clone a seed without the garbage a day of uv runs leaves (biscuit, 2026-12-12: a prune of cache/uv
   * freed 6.10 GB, which every clone made before it had copied). The bytes freed, undefined when it did not run.
   */
  async fresh(maxAgeMs: number): Promise<number | undefined> {
    if (this.running) return this.running;
    if (this.lastAt > 0 && this.now() - this.lastAt < maxAgeMs) return undefined;
    return this.start();
  }

  private start(): Promise<number | undefined> | undefined {
    // No cache folder yet is not a prune: the next pass looks again (w5281: m5's first pass after the deploy ran seconds
    // before the first uv run made the folder, and the day's slot went with it).
    if (!fs.existsSync(this.d.dir)) return undefined;
    this.lastAt = this.now();
    const uv = this.d.uv();
    if (!uv) {
      this.d.log(`uv cache prune: no uv found (PATH, ~/.local/bin, ~/.cargo/bin, Homebrew); ${this.d.dir} not pruned`);
      return undefined;
    }
    const prune = async () => {
      // --no-config: no uv.toml a worker left in the cache or its folders is read (r423 m4).
      const argv = ['--no-config', 'cache', 'prune', '--cache-dir', this.d.dir];
      const w: Awaited<ReturnType<UvRunAs>> = this.d.as ? await this.d.as(uv, argv) : { cmd: uv, argv };
      if ('refuse' in w) return { out: '', error: w.refuse };
      try {
        return await this.d.run(w.cmd, w.argv, UV_PRUNE_TIMEOUT_MS);
      } finally {
        w.done?.();
      }
    };
    const p = (this.d.around ? this.d.around(prune) : prune())
      .then(({ out, error }) => {
        if (error) {
          this.d.log(`uv cache prune of ${this.d.dir}: ${error.slice(0, 200)}`);
          return undefined;
        }
        const bytes = prunedBytes(out);
        this.d.log(`uv cache prune of ${this.d.dir}: freed ${(bytes / 2 ** 30).toFixed(2)} GB`);
        return bytes;
      })
      .finally(() => {
        this.running = undefined;
      });
    this.running = p;
    return p;
  }
}

/** Runs a command with a timeout, low and hidden; the error text when it failed or timed out. */
export function runQuiet(bin: string, args: string[], timeoutMs: number): Promise<{ out: string; error?: string }> {
  return new Promise((resolve) => {
    execFileOffThread(bin, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (e, stdout, stderr) => {
      const out = `${stdout ?? ''}\n${stderr ?? ''}`;
      if (e) resolve({ out, error: (e as NodeJS.ErrnoException & { killed?: boolean }).killed ? `still waiting after ${Math.round(timeoutMs / 60_000)} min (another uv process holds the cache); tried again next turn` : String(stderr || e.message).trim() });
      else resolve({ out });
    });
  });
}

/**
 * Fills `cacheDir` with the Unity MCP server's package when it is not there yet (machine/unityMcp.ts uvWarmRuns); what
 * it did, in a line for the log; a server that is not `uvx --from <pkg>` is not warmed, and the line says so (w8006: m3's
 * skip was silent, its caches empty, and nothing in the log said why). `agentEnv` is what the agents'
 * environment changes (`for` names them in the line): a Low agent's APPDATA and LOCALAPPDATA move into the root
 * (lowIntegrity.ts lowEnv), so uv finds no managed Python there, picks another one from PATH and needs other packages, and
 * a cache warmed under the daemon's own APPDATA still had no Unity MCP bridge for them (BEAST, w5402).
 */
export async function warmUvCache(command: string, runs: { offline: string[]; online: string[] } | undefined, cacheDir: string, run: (bin: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ out?: string; error?: string }>, agentEnv: Record<string, string> = {}, forWhom = 'agents', trust?: UvWarmTrust, guard: UvWarmGuard = 'warn'): Promise<string> {
  if (!runs) return `unity mcp: not warming the uv cache${forWhom === 'agents' ? '' : ` for ${forWhom}`}: the server (${command}) is not uvx --from <pkg>, so ${cacheDir} is filled only when an agent first starts it`;
  // w5542: the entry may come from <root>/claude/.claude.json, which workers can write, and this runs at the daemon's level:
  // never a uvx or a --from package inside the worker root (outside the daemon's folder). w7004 step 3b: except the pinned
  // uvx (`pinnedUvx`: <root>\tools\uv\uvx.exe on Windows, which only the daemon writes and pinnedUv checked against its stamp),
  // exactly that path as the command and no other uvx in the root; the --from arguments stay checked.
  const pinned = trust?.pinnedUvx !== undefined && samePath(command, trust.pinnedUvx, trust.root);
  const planted = trust && [command, ...runs.online].find((a, i) => !(i === 0 && pinned) && workerWritable(fileUrlPath(a), trust.root, trust.appDir));
  if (planted) return `unity mcp: did not warm the uv cache${forWhom === 'agents' ? '' : ` for ${forWhom}`}: ${planted} is in a folder workers can write (w5542)`;
  // A Low agent's APPDATA is inside the root: its uv.toml is a worker's file. w8023 (w8033 finding 6): no run of the warm
  // reads a uv config, the daemon's own included; it costs nothing and leaves no config in question.
  const lowEnv = !!trust && Object.values(agentEnv).some((v) => workerWritable(v, trust.root, trust.appDir));
  const tag = forWhom === 'agents' ? '' : ` for ${forWhom}`;
  // uv's errors span lines; the log and its readers take one line per event.
  const oneLine = (e: string) => e.replace(/\s+/g, ' ').trim().slice(0, 300);
  if (guard === 'enforce') return oneFillAtATime(() => enforcedUvFill(command, runs.online, cacheDir, run, agentEnv, tag, forWhom, oneLine, pinned, lowEnv, trust));
  const env: NodeJS.ProcessEnv = { ...process.env, ...agentEnv, UV_CACHE_DIR: cacheDir, UV_NO_CONFIG: '1' };
  // w8023: the two gaps w8009's review of #1911 found. `warn` (daemon.json uvWarmGuard "warn", the way back) logs what
  // `enforce` would refuse and warms as before, through uvx, which runs the env's python from the cache it fills.
  const warns: string[] = [];
  const would = (what: string) => warns.push(`unity mcp: uv warm guard (warn only, w8023) would refuse the warm${tag}: ${what}`);
  const out = (line: string) => [...warns, line].join('\n');
  const source = uvWarmSourceProblem(runs.online);
  if (source) would(source);
  const guarded = (args: string[]) => [...UV_WARM_GUARD_ARGS, ...args];
  const why = (e: string) => `it ran only without ${UV_WARM_GUARD_ARGS.join(' ')} (a source build, or a Python uv would download outside ${cacheDir}): ${oneLine(e)}`;
  const off = await run(command, guarded(runs.offline), env);
  if (!off.error) return out(`unity mcp: its package is in ${cacheDir}${tag}`);
  if (guard === 'warn' && !(await run(command, runs.offline, env)).error) {
    would(`the offline check ${why(off.error)}`);
    return out(`unity mcp: its package is in ${cacheDir}${tag}`);
  }
  const fail = (e: string) => out(`unity mcp: could not fill ${cacheDir} with its package${tag}, so ${forWhom} here get no Unity MCP bridge: ${oneLine(e)}`);
  const online = await run(command, guarded(runs.online), env);
  if (!online.error) return out(`unity mcp: filled ${cacheDir} with its package${tag}`);
  const plain = await run(command, runs.online, env);
  if (plain.error) return fail(plain.error);
  would(`the online fill ${why(online.error)}`);
  return out(`unity mcp: filled ${cacheDir} with its package${tag}`);
}

/**
 * w8023, from w8009's review of #1911: the warm runs at the daemon's level, and its `--from` may come from
 * `<root>/claude/.claude.json`, which workers can write. `warn` logs `unity mcp: uv warm guard (warn only, w8023) would
 * refuse ...` and warms as before; `enforce` (the daemon's default since the enforce step, uvWarmGuardOf) refuses, and
 * fills the cache with `uv pip install --target`, which runs nothing from the cache (enforcedUvFill).
 */
export type UvWarmGuard = 'warn' | 'enforce';

/** daemon.json `uvWarmGuard`: "warn" is the way back (w8023); anything else, unset included, enforces. */
export function uvWarmGuardOf(v: unknown): UvWarmGuard {
  return v === 'warn' ? 'warn' : 'enforce';
}

/** The index the enforced warm resolves against (w8033 finding 5): a pin means PyPI's file, never an index from the environment. */
export const UV_WARM_INDEX = 'https://pypi.org/simple';

/**
 * uv variables the enforced warm keeps from the daemon's environment: TLS and network tuning only. Every other `UV_*`
 * (indexes, find-links, constraints, a Python request or preference, a tool or project folder) is dropped (w8033 finding 5).
 */
const UV_WARM_ENV_KEEP = new Set(['UV_SYSTEM_CERTS', 'UV_NATIVE_TLS', 'UV_HTTP_TIMEOUT', 'UV_HTTP_RETRIES', 'UV_REQUEST_TIMEOUT', 'UV_CONCURRENT_DOWNLOADS']);

/** The environment of the enforced warm: the daemon's, less its uv and venv variables, plus the agents' changes and the guard's. */
export function enforcedUvEnv(base: NodeJS.ProcessEnv, agentEnv: Record<string, string>, cacheDir: string, lowNoPin: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    const K = k.toUpperCase();
    if ((K.startsWith('UV_') && !UV_WARM_ENV_KEEP.has(K)) || K === 'VIRTUAL_ENV' || K === 'CONDA_PREFIX' || K.startsWith('PIP_')) continue;
    env[k] = v;
  }
  return { ...env, ...agentEnv, UV_CACHE_DIR: cacheDir, UV_NO_CONFIG: '1', UV_PYTHON_DOWNLOADS: 'never', ...(lowNoPin ? { UV_NO_MANAGED_PYTHON: '1' } : {}) };
}

/** The uv beside a uvx (`uvx.exe` gives `uv.exe`, in the same folder): the enforced warm runs `uv pip install`, which uvx has not. */
export function uvBesideUvx(uvx: string): string {
  return uvx.replace(/uvx(\.exe)?$/i, (_m, ext: string | undefined) => `uv${ext ?? ''}`);
}

/**
 * What the daemon vouches for in a warm: the worker root and its own folder, the uvx it pinned, its account's SID for
 * the warm folder's rights (Windows), and how the copy into the agents' cache gets those agents' rights (w8101).
 */
export interface UvWarmTrust {
  root: string;
  appDir: string;
  pinnedUvx?: string;
  account?: string;
  copyAs?: UvRunAs;
}

/**
 * The enforced warm (w8023). Gap 1: only `mcpforunityserver` pinned to one version (no local `+label`, w8033 finding 3),
 * from PyPI, wheels only (`--no-build`). Gap 2: `--no-python-downloads`, and for the Low warm with no UV_PYTHON pin no
 * uv-managed Python either (`UV_NO_MANAGED_PYTHON`: their folder is under the root's APPDATA, which workers write, w8033
 * finding 7). w8033 finding 4: uvx runs the env's `python` from inside the cache it fills (`archive-v0/<id>`), which
 * Medium agents can write; this runs `uv pip install --target <a fresh folder of the daemon's>` instead, which fills the
 * same wheel and index cache the agents' `uvx --offline` then installs from (measured on LothDesktop, uv 0.13.10: 72
 * packages, 92 MB, the agents' run then started offline) and does not run the env's `python`. w8101 (w8085 finding 1): uv
 * probes its Python with a script it writes under `<UV_CACHE_DIR>/.tmp<random>/python/`, which a worker who can write the
 * agents' cache could swap while the daemon warms (raced and won in a scratch cache), so every uv run here uses the
 * daemon's own cache, `<appDir>/uv-warm/cache` (kept between warms, shared by the Medium and Low warms), and only then are
 * its wheel, archive and index entries copied into the agents' cache (`copyUvCacheEntries`), running nothing from it.
 * Without `trust` (tests only: the daemon always passes it) that cache is beside the agents' one.
 * Its interpreter is the agents' own: their UV_PYTHON pin, else what `uv python find --system` names (uvx's own pick,
 * measured the same), never one inside the cache or in a folder workers can write (w8085 finding 3). No plain fallback: what uv refuses is refused, and a network fault costs one run, not two (w8033 finding 2).
 */
let fillChain: Promise<unknown> = Promise.resolve();
/**
 * w8101: the enforced fills of one daemon run one after the other. They share the daemon's own warm folder, and the
 * sandbox and Low warms fill the same `cache/uv`: run at once on LothDesktop, the sandbox copy failed (exit 1, 2026-12-04
 * T16:01:14) two seconds before the Low one filled it, as a file one copy checked was then made by the other
 * (COPYFILE_EXCL).
 */
export function oneFillAtATime<T>(f: () => Promise<T>): Promise<T> {
  const next = fillChain.then(f, f);
  fillChain = next.catch(() => undefined);
  return next;
}

async function enforcedUvFill(command: string, online: string[], cacheDir: string, run: (bin: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ out?: string; error?: string }>, agentEnv: Record<string, string>, tag: string, forWhom: string, oneLine: (e: string) => string, pinned: boolean, lowEnv: boolean, trust?: UvWarmTrust): Promise<string> {
  const refuse = (why: string) => `unity mcp: did not warm the uv cache${tag}: ${why} (w8023)`;
  const req = uvWarmRequirement(online);
  if (typeof req !== 'string') return refuse(req.problem);
  // The pinned uvx's uv is in the same folder only the daemon writes; any other uv must pass the root check, as the uvx did.
  const uv = uvBesideUvx(command);
  if (uv === command) return refuse(`${command} is not a uvx`);
  if (trust && !pinned && workerWritable(uv, trust.root, trust.appDir)) return refuse(`${uv} is in a folder workers can write`);
  const lowNoPin = lowEnv && !agentEnv.UV_PYTHON;
  // w8101 (w8085 finding 1): every uv run of the warm uses the daemon's own cache, so uv's interpreter probe script
  // (`<UV_CACHE_DIR>/.tmp<random>/python/get_interpreter_info.py`) is never in a folder a worker can write: neither Low nor
  // fenced workers can write the daemon's folder, and other accounts are shut out of this one (lockUvWarmDir, r422
  // finding 2). Same-account Medium processes can, as they can the daemon's folder and the daemon itself.
  const warmDir = trust ? path.join(trust.appDir, 'uv-warm') : path.join(path.dirname(cacheDir), 'uv-warm');
  const own = uvWarmOwnCacheIn(warmDir);
  let moved: string | undefined;
  if (trust) {
    const locked = await lockUvWarmDir(warmDir, (c, a) => run(c, a, process.env), trust.account);
    if (locked.refuse) return refuse(`its own cache folder: ${locked.refuse}`);
    moved = locked.moved;
  } else {
    fs.mkdirSync(warmDir, { recursive: true });
  }
  const aside = moved ? `; an earlier ${warmDir} that was not closed is left at ${moved}` : '';
  fs.mkdirSync(own, { recursive: true });
  const env = enforcedUvEnv(process.env, agentEnv, own, lowNoPin);
  let py: string | undefined = agentEnv.UV_PYTHON;
  if (!py) {
    const found = await run(uv, ['python', 'find', '--system', '--no-project', '--no-python-downloads', ...(lowNoPin ? ['--no-managed-python'] : [])], env);
    py = found.error ? undefined : (found.out ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (!py) return `unity mcp: could not fill ${cacheDir} with its package${tag}, so ${forWhom} here get no Unity MCP bridge: uv found no Python${lowNoPin ? ' outside uv-managed ones' : ''}: ${oneLine(found.error ?? 'no output')}`;
  }
  if (inFolderLoose(cacheDir, py)) return refuse(`the Python ${py} is inside the cache it fills`);
  if (trust && workerWritable(py, trust.root, trust.appDir)) return refuse(`the Python ${py} is in a folder workers can write`);
  const install = async (offline: boolean) => {
    const target = fs.mkdtempSync(path.join(warmDir, 't-'));
    try {
      return await run(uv, ['pip', 'install', ...(offline ? ['--offline'] : []), ...UV_WARM_GUARD_ARGS, '--default-index', UV_WARM_INDEX, '--python', py!, '--target', target, '--quiet', req], env);
    } finally {
      // w8101: on LothDesktop a file in it was still open just after uv ended (EPERM, 2026-12-04T15:06:25), and the throw
      // lost the warm. Retried; a folder left in the daemon's own warm folder costs only its files.
      try {
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // left in warmDir
      }
    }
  };
  let filled = false;
  if ((await install(true)).error) {
    const fill = await install(false);
    if (fill.error) return `unity mcp: could not fill ${cacheDir} with its package${tag}, so ${forWhom} here get no Unity MCP bridge: ${oneLine(fill.error)}`;
    filled = true;
  }
  // Then into the agents' cache, by file copy alone: nothing of the named cache runs (w8101).
  let copied: { files: number; dirs: number; links: number; skipped: number };
  try {
    copied = await copyUvCacheEntries(own, cacheDir, { trustedAbove: trust?.root, as: trust?.copyAs });
  } catch (e) {
    return `unity mcp: could not fill ${cacheDir} with its package${tag}, so ${forWhom} here get no Unity MCP bridge: copying from the daemon's uv cache ${own}: ${oneLine((e as Error).message)} (w8101)`;
  }
  return uvCopyLine(cacheDir, tag, copied, filled) + aside;
}

/** The fill line of a copy from the daemon's uv cache into `cacheDir` (the shared caches' and the slot clones'). */
function uvCopyLine(cacheDir: string, tag: string, copied: { files: number; dirs: number; links: number; skipped: number }, downloaded = false): string {
  if (!copied.files && !copied.dirs && !copied.links) return `unity mcp: its package is in ${cacheDir}${tag}${copied.skipped ? ` (${copied.skipped} links of the daemon's uv cache left out)` : ''}`;
  return `unity mcp: filled ${cacheDir} with its package${tag} (${copied.files} files${copied.links ? `, ${copied.links} of uv's own links` : ''}${copied.skipped ? `, ${copied.skipped} other links left out` : ''}${downloaded ? ', downloaded' : ''}, copied from the daemon's uv cache)`;
}

/** The daemon's own uv cache in its warm folder `warmDir` (enforcedUvFill). */
const uvWarmOwnCacheIn = (warmDir: string) => path.join(warmDir, 'cache');
/** The daemon's own uv cache, which every uv run of the enforced warm uses (enforcedUvFill), under its app folder. */
export const uvWarmOwnCache = (appDir: string) => uvWarmOwnCacheIn(path.join(appDir, 'uv-warm'));

/**
 * w8101 (w8271, m3 2026-12-04): a sandbox's own uv clone (`cache/slots/<sandbox>/uv`, slotCaches.ts), filled from the
 * daemon's own uv cache `own` by the same file copy as the workers' `cache/uv` (copyUvCacheEntries, with the rights `as` of
 * the workers who write the clone), running nothing from it. A clone is made from `cache/uv` only when its sandbox gets one
 * and again at its daily refresh, which waits for the sandbox to be idle, so the clones made before the warm filled
 * `cache/uv` lacked the package: m3's agent1 had no mcpforunityserver, and its agents' `uvx --offline` failed. Call it only
 * after the enforced warm filled `own` (its line said filled or in): with nothing in `own` it would say "in" for nothing.
 * Run it inside oneFillAtATime (the daemon wraps each clone's turn of eachUvClone in it, taken before the slot caches'
 * lanes: review w8278 2), so none reads `own` while a fill writes it; it does not take that chain itself.
 */
export function fillUvClone(own: string, cloneDir: string, forWhom: string, o: { trustedAbove: string; as: UvRunAs }): Promise<string> {
  const tag = ` for ${forWhom}`;
  return (async () => {
    try {
      return uvCopyLine(cloneDir, tag, await copyUvCacheEntries(own, cloneDir, o));
    } catch (e) {
      return `unity mcp: could not fill ${cloneDir} with its package${tag}, so ${forWhom} get no Unity MCP bridge offline: copying from the daemon's uv cache ${own}: ${(e as Error).message.replace(/\s+/g, ' ').trim().slice(0, 300)} (w8101)`;
    }
  })();
}

/**
 * w8101 (r422 findings 1 and 6): how a command that writes a cache workers can write runs with those workers' own rights,
 * or why it cannot. A folder a worker swaps for a link between a check and a write then sends the write, or a delete,
 * only where that worker could write anyway. Undefined runs it as the daemon: for a cache only same-account Medium
 * processes write (cache-medium/uv: their rights are the daemon's), or one the shared lock closes to workers.
 */
/** `done`, when given, is called once the run has ended, run or not (the daemon's hold on cache/uv, w8212). */
export type UvRunAs = (cmd: string, argv: string[]) => Promise<{ cmd: string; argv: string[]; done?: () => void } | { refuse: string }>;

/**
 * The fenced command for macOS and Linux (Windows runs a Low copy of the program instead, made by the daemon): the
 * workers' Seatbelt fence with `dir` writable and its read rules off (the copy reads the daemon's own cache; nothing it
 * reads leaves the machine), or ff-landlock.py's write lock as the workers have it, with no grant added (r424): it
 * already opens every uv cache a worker writes (`<root>/cache` whole under off and warn; under on, its children but
 * the shared `cache/uv`, which runs as the daemon), and an added grant is opened by path, so a folder above `dir` a
 * worker swapped for a link moved it to the link's target (`--rw` r423 M1, `--rw-nofollow` above the last part r424).
 * With no fence or lock there, the workers are not fenced from the daemon's files either, and it runs as is.
 */
export function uvWriterArgv(platform: NodeJS.Platform, w: { fence?: WorkerFence; linuxLock?: string[] }, cmd: string, argv: string[], dir: string): { cmd: string; argv: string[] } {
  if (platform === 'darwin' && w.fence) {
    const [c, ...a] = fencedArgv({ ...w.fence, readOff: true, extraWritable: [...(w.fence.extraWritable ?? []), dir] }, cmd, argv);
    return { cmd: c, argv: a };
  }
  if (platform === 'linux' && w.linuxLock) return { cmd: LOCK_PYTHON, argv: [FF_LANDLOCK, ...w.linuxLock, '--', cmd, ...argv] };
  return { cmd, argv };
}

/**
 * r425's sweep: the workers' cache `cache/uv` with the shared lock on, on macOS and Linux. Workers started before the
 * switch keep the fence or lock they started with (Seatbelt and Landlock rules are fixed for a process's life), which
 * writes all of `<root>/cache`, so they could still swap a folder there for a link while the daemon writes or prunes it.
 * So it runs as such a worker would, never as the daemon: macOS, the workers' fence without the shared lock's rules (it
 * matches real paths, so a link leads only where that fence writes); Linux, ff-landlock.py with `/dev` and
 * `<root>/cache` writable (granted by path, but `<root>` is closed to every worker, so `cache` cannot be swapped; a link
 * inside leads only below it). With no fence or lock there, the workers are not fenced from the daemon's files either.
 */
export function uvSharedOnArgv(platform: NodeJS.Platform, w: { fence?: WorkerFence; linuxLock?: string[] }, root: string, cmd: string, argv: string[], dir: string): { cmd: string; argv: string[] } {
  if (platform === 'darwin' && w.fence) return uvWriterArgv(platform, { fence: { ...w.fence, sharedLocked: undefined, sharedLockParents: undefined } }, cmd, argv, dir);
  if (platform === 'linux' && w.linuxLock) return { cmd: LOCK_PYTHON, argv: [FF_LANDLOCK, '--rw', '/dev', '--rw', sharedCacheDir(root), '--', cmd, ...argv] };
  return { cmd, argv };
}

/**
 * r425's sweep, Windows: the first link or junction below `dir`, else undefined (Dirents: lstat misses a junction).
 * Before the daemon writes or prunes `cache/uv` with the shared lock on, which Low workers could write before the switch:
 * a junction they planted then could only point where Low writes (Windows refuses one into a folder they cannot write,
 * measured EPERM), but a symbolic link (Developer Mode) is not so bound, and uv's cache on Windows holds no link (0 of
 * 6,862 entries of a warm, measured), so one there refuses the run.
 */
export async function uvLinkInside(dir: string): Promise<string | undefined> {
  let d: fs.Dir;
  try {
    d = await fs.promises.opendir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  const sub: string[] = [];
  for await (const e of d) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) return p;
    if (e.isDirectory()) sub.push(p);
  }
  for (const p of sub) {
    const l = await uvLinkInside(p);
    if (l) return l;
  }
  return undefined;
}

/**
 * Review w8183 must-fix 3, w8192 and w8203, Windows: why the daemon may not write or prune `cache/uv` with the shared lock
 * on, else undefined. Any doubt refuses; the warm then says why. With Low workers (lowWanted), all of these must hold:
 * - the worker fence is on (a failed Low setup still resolves fenceReady);
 * - nothing from `root` down to `dir`'s parent is a link, and the parent (`cache`) reads an explicit Medium label of its
 *   own (w8192 hole B; a check of the moment, not relied on alone: w8212 must-fix 2);
 * - `dir` is a folder this daemon process made itself (`fresh`, uvFreshCache): the old one moved aside and a new one made
 *   with its Medium label in the same call, once per process and remembered only in memory. Labelling the old tree Medium
 *   is not enough (w8192 hole A, w8203): Windows checks the label only when a handle is opened, so a Low worker that opened
 *   a folder in it while it was still Low-writable (the shared lock off, or a failed Low setup) keeps a write or
 *   WRITE_OWNER handle across any relabel and can turn an emptied folder into a junction later (measured on BEAST by
 *   w8203). Nor is a record on disk (w8212 must-fix 1), nor the parent's label alone (must-fix 2: a WRITE_OWNER handle on
 *   `cache` held since the lock was off can put a Low label back on it); the daemon then holds `dir` open for the whole
 *   run and checks it is the one it made (daemon.ts uvRunAs, uvDirWin.ts holdDir);
 * - `dir` then is a folder, no link, and reads a Medium label of its own.
 * With workers at Medium there is no label to rely on: nothing inside may be a link (uvLinkInside), as before.
 */
export async function uvSharedWindowsRefusal(
  dir: string,
  o: { lowWanted: boolean; fenceState: string; root: string; icacls: (dir: string) => Promise<{ code: number | null; stdout: string }>; fresh: () => Promise<string | undefined> },
): Promise<string | undefined> {
  const no = (why: string) => `${why}: not run as the daemon (w8101)`;
  if (o.lowWanted) {
    if (o.fenceState !== 'on') return no(`the worker fence is ${o.fenceState}, not on, so Low workers may still write ${dir}`);
    const rel = path.relative(o.root, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return no(`${dir} is not inside ${o.root}`);
    // Every name from the root down to dir, read from its parent's listing (a Dirent sees a junction; lstat misses one):
    // the parent's first, then dir's once fresh made it.
    const names = rel.split(path.sep);
    let at = o.root;
    const walk = (list: string[]) => {
    for (const name of list) {
      let e: fs.Dirent | undefined;
      try {
        e = fs.readdirSync(at, { withFileTypes: true }).find((x) => x.name.toLowerCase() === name.toLowerCase());
      } catch (err) {
        return no(`${at} could not be read (${(err as Error).message})`);
      }
      at = path.join(at, name);
      if (!e) return no(`${at} is not there`);
      if (e.isSymbolicLink() || !e.isDirectory()) return no(`${at} is a link, junction or file, not a folder`);
    }
    return undefined;
    };
    const above = walk(names.slice(0, -1));
    if (above) return above;
    const parent = path.dirname(dir);
    const pr = await o.icacls(parent).catch((e: Error) => ({ code: -1, stdout: e.message }));
    if (pr.code !== 0 || !isExplicitMedium(pr.stdout)) return no(`${parent} does not read a Medium label of its own (${pr.code !== 0 ? `icacls exit ${pr.code}` : 'none'}), so a Low worker could move ${dir} aside`);
    const anew = await o.fresh().catch((e: Error) => e.message);
    if (anew) return no(`${dir} could not be made anew by the daemon, so a Low worker may still hold a handle in it (${anew.slice(0, 300)})`);
    const self = walk(names.slice(-1));
    if (self) return self;
    const r = await o.icacls(dir).catch((e: Error) => ({ code: -1, stdout: e.message }));
    if (r.code !== 0 || !isExplicitMedium(r.stdout)) return no(`${dir} does not read Medium (${r.code !== 0 ? `icacls exit ${r.code}` : 'no Medium label'}), so Low workers may still write it`);
    return undefined;
  }
  const link = await uvLinkInside(dir).catch((e: Error) => `(could not be read: ${e.message})`);
  return link ? no(`${link} inside ${dir} is a link or junction`) : undefined;
}

/** The name an old `cache/uv` is moved aside to before it is deleted (uvFreshCache): `<uv>-old-<ms>`. */
export const UV_OLD_NAME = /^uv-old-\d+$/;

/**
 * Reviews w8203 and w8212: `dir` (`cache/uv`) made anew, a folder no Low process can hold a write handle in. Windows checks
 * a label only when a handle is opened, so a Low worker that opened a folder in the old one while it was Low-writable (the
 * shared lock off, or a failed Low setup) keeps that handle across any relabel. Nothing on disk says an old one may be kept:
 * `cache` is Low-writable while the lock is off, so a worker could forge or pin any record there (w8212 must-fix 1); the
 * daemon calls this once per process (daemon.ts uvFreshTree) and keeps the answer in memory. The old folder, link or not,
 * is moved aside under the same parent as `uv-old-<ms>` (a refused move refuses: a process still has something open in
 * it, EPERM measured on LothDesktop; nothing is deleted in place), and the new one made by `make` with its Medium label in
 * the same call (uvDirWin.ts makeLabelledDir: never inherits whatever `cache` reads then, w8212 must-fix 2a; a name
 * someone took meanwhile refuses). Answers its file id as `make` read it from the very handle that made the folder (no
 * moment unheld between making it and reading its id, review w8213), which every later run checks while it holds the
 * folder open. Every `uv-old-*` there is deleted in the background by `remove` (noFollowDelete: never through a
 * junction a held handle makes mid-way).
 */
export async function uvFreshCache(
  dir: string,
  o: { make: (dir: string) => Promise<{ id: string } | { refuse: string }>; remove: (old: string) => Promise<string | undefined>; log: (line: string) => void; now?: () => number },
): Promise<{ id: string } | { refuse: string }> {
  const parent = path.dirname(dir);
  const old = path.join(parent, `uv-old-${(o.now ?? Date.now)()}`);
  try {
    fs.renameSync(dir, old);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { refuse: `${dir} could not be moved aside (${(e as Error).message})` };
  }
  for (const n of fs.readdirSync(parent).filter((x) => UV_OLD_NAME.test(x))) {
    void o.remove(path.join(parent, n)).then((why) => o.log(why ? `uv warm: ${why} (w8101; tried again at the next daemon start)` : `uv warm: deleted the old ${path.join(parent, n)} (w8101)`));
  }
  const made = await o.make(dir).catch((e: Error) => ({ refuse: e.message }));
  return 'refuse' in made ? { refuse: `${dir} could not be made with a Medium label (${made.refuse})` } : { id: made.id };
}

/**
 * The copy itself, run as its own process (`node -e UV_COPY_SCRIPT <from> <to>`) with the rights `UvRunAs` gives it. It
 * runs nothing from either cache. Every name in a folder of the agents' cache is read from its Dirents (lstat misses a
 * `\??\Global\` junction on Windows, a Dirent does not, w6247): a link there ends the copy (exit 3). An existing file is
 * compared only after it is opened non-blocking and fstat says it is a regular file of the same size (a FIFO or a huge
 * file stalls nothing, r422 finding 5), in 1 MB pieces. Prints `{"files":n,"dirs":n}`.
 */
export const UV_COPY_SCRIPT = String.raw`'use strict';
const fs = require('node:fs'), path = require('node:path');
const [, from, to] = process.argv;
const BUCKET = /^(archive|wheels|simple)-v\d+$/;
const NB = fs.constants.O_NONBLOCK || 0;
let files = 0, dirs = 0, links = 0, skipped = 0;
function fail(m) { process.stderr.write(m + '\n'); process.exit(3); }
function listing(d) {
  try { return new Map(fs.readdirSync(d, { withFileTypes: true }).map((e) => [e.name, e])); }
  catch (e) { if (e.code === 'ENOENT') return new Map(); throw e; }
}
function sameFile(s, d, size) {
  let fd;
  try { fd = fs.openSync(d, fs.constants.O_RDONLY | NB); } catch { return false; }
  const a = Buffer.alloc(1 << 20), b = Buffer.alloc(1 << 20);
  let sfd;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size !== size) return false;
    sfd = fs.openSync(s, 'r');
    for (let o = 0; o < size; ) {
      const n = fs.readSync(sfd, a, 0, a.length, o);
      if (!n || fs.readSync(fd, b, 0, n, o) !== n || !a.subarray(0, n).equals(b.subarray(0, n))) return false;
      o += n;
    }
    return true;
  } finally { fs.closeSync(fd); if (sfd !== undefined) fs.closeSync(sfd); }
}
// uv's own links (macOS and Linux: wheels-v*/<index>/<name>/<wheel> -> ../../../archive-v0/<id>): made again in to with
// the same relative target only when that target has uv's shape: exactly as many '..' as the link's folder is deep below
// to, then a bucket, then plain names (no '.', '..', empty part, '\' or ':'). Climbed from the link's place in to, through
// folders the walk made or found as real folders (a link there is refused), it reaches to itself and goes down into a
// bucket by plain names, so it resolves inside to however the kernel walks it (review w8267). Any other link is left out.
// A link is written and removed as itself (symlinkSync, unlink), never followed; one already there with the same target
// is kept, one with another target replaced, and a real file or folder in its place is left as it is (w8101, m3 and m5).
function uvShaped(t, d) {
  // Node on Windows answers a relative link's target with backslashes; uv makes none there.
  const parts = process.platform === 'win32' ? t.split(/[\\/]/) : t.split('/');
  const depth = path.relative(to, path.dirname(d)).split(path.sep).length;
  let k = 0;
  while (parts[k] === '..') k++;
  const rest = parts.slice(k);
  return k === depth && rest.length >= 2 && BUCKET.test(rest[0]) && rest.every((p) => p && p !== '.' && p !== '..' && !/[\\:]/.test(p));
}
function mirrorLink(s, d, e) {
  const t = fs.readlinkSync(s);
  if (!uvShaped(t, d)) { skipped++; return; }
  if (e && !e.isSymbolicLink()) return;
  if (e) {
    if (fs.readlinkSync(d) === t) return;
    try { fs.unlinkSync(d); } catch (x) { if (x.code !== 'EPERM' && x.code !== 'EISDIR') throw x; fs.rmdirSync(d); }
  }
  let dir = false;
  try { dir = fs.statSync(s).isDirectory(); } catch { /* a dangling link: a file link */ }
  fs.symlinkSync(t, d, dir ? 'dir' : 'file');
  links++;
}
function walk(src, dst, keep, top) {
  const there = listing(dst);
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name.startsWith('.tmp')) continue;
    if (top && !(ent.isDirectory() && BUCKET.test(ent.name))) continue;
    const s = path.join(src, ent.name), d = path.join(dst, ent.name), e = there.get(ent.name);
    if (ent.isSymbolicLink()) { mirrorLink(s, d, e); continue; }
    if (e && e.isSymbolicLink()) fail(d + ' is a link or junction');
    if (ent.isDirectory()) {
      if (e && !e.isDirectory()) fail(d + ' is not a folder');
      if (e && keep) continue;
      if (!e) { fs.mkdirSync(d); dirs++; }
      // archive-v*: each entry is a folder named by a random id; one already there is kept whole (an agent's uvx may use it).
      walk(s, d, top && ent.name.startsWith('archive-'), false);
    } else if (ent.isFile()) {
      if (e && !e.isFile()) fail(d + ' is not a file');
      const size = fs.statSync(s).size;
      if (e && sameFile(s, d, size)) continue;
      if (e) fs.unlinkSync(d);
      fs.copyFileSync(s, d, fs.constants.COPYFILE_EXCL);
      files++;
    }
  }
}
const t = listing(path.dirname(to)).get(path.basename(to));
if (t && (t.isSymbolicLink() || !t.isDirectory())) fail(to + ' is a link or not a folder');
if (!t) fs.mkdirSync(to, { recursive: true });
walk(from, to, false, true);
process.stdout.write(JSON.stringify({ files, dirs, links, skipped }));
`;

/**
 * What a failed copy said, in one line: the thrown error's own line when there is one. Its last lines are only node's
 * stack and version ("} Node.js v24.22.1", LothDesktop daemon.log 2026-12-04T16:01:14, w8101).
 */
export function copyFailure(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const thrown = lines.find((l) => /^[A-Za-z]*Error\b|^Error:|\bE[A-Z]{3,}\b:/.test(l));
  return (thrown ?? lines.slice(-3).join(' ')).slice(0, 300);
}

/** A copy that runs longer than this is ended (a stalled disk, or a worker holding a file open; r422 finding 5). */
export const UV_COPY_TIMEOUT_MS = 20 * 60_000;

/**
 * w8101: copy the wheel, archive and index entries of the daemon's own uv cache `from` into the agents' cache `to`
 * (UV_COPY_SCRIPT, in a process of its own). `as` gives it the rights of the workers who write `to` (r422 finding 1: a
 * check-then-write copy as the daemon can be sent outside `to` by a folder swapped for a junction mid-copy; reproduced),
 * so a race wins a worker nothing it could not write itself. Before it, `to` must be where its path says, below
 * `trustedAbove` (the worker root). Returns what it wrote. A child, so the daemon's loop never waits on it (one copy of
 * ~5,000 files took 6 s to 5 min inside the daemon's own process on LothDesktop, measured).
 */
export async function copyUvCacheEntries(from: string, to: string, o: { trustedAbove?: string; as?: UvRunAs; timeoutMs?: number } = {}): Promise<{ files: number; dirs: number; links: number; skipped: number }> {
  const trustedAbove = o.trustedAbove ?? path.dirname(to);
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const real = async (p: string) => fold(path.resolve(await fs.promises.realpath(p)));
  if (fs.existsSync(to)) {
    const toReal = await real(to);
    const meant = fold(path.join(await real(trustedAbove), path.relative(trustedAbove, to)));
    if (toReal !== meant) throw new Error(`${to} leads outside where it should be (${toReal})`);
  }
  let cmd = process.execPath;
  let argv = ['-e', UV_COPY_SCRIPT, from, to];
  let done: (() => void) | undefined;
  if (o.as) {
    const w = await o.as(cmd, argv);
    if ('refuse' in w) throw new Error(w.refuse);
    ({ cmd, argv, done } = w);
  }
  const out = await new Promise<string>((resolve, reject) => {
    // r423 m3: none of the daemon's tokens or keys reach a child the workers' rights could open; PATH finds python3 or sandbox-exec.
    execFileOffThread(cmd, argv, { timeout: o.timeoutMs ?? UV_COPY_TIMEOUT_MS, maxBuffer: 1 << 20, windowsHide: true, env: { ...bareEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}) } }, (err, stdout, stderr) => {
      if (err) reject(new Error(`the copy failed (${err.killed ? 'timed out' : `exit ${err.code}`}): ${copyFailure(String(stderr) || err.message)}`));
      else resolve(String(stdout));
    });
  }).finally(() => done?.());
  const r = JSON.parse(out.trim().split('\n').pop() ?? '{}') as { files?: number; dirs?: number; links?: number; skipped?: number };
  return { files: r.files ?? 0, dirs: r.dirs ?? 0, links: r.links ?? 0, skipped: r.skipped ?? 0 };
}

/**
 * The Windows half of lockUvWarmDir, one PowerShell 5.1 run (.NET Framework: `Directory.CreateDirectory(path,
 * DirectorySecurity)` makes the folder with its rights in one step). `ours`: a real folder (no reparse point) this account
 * owns, protected (nothing inherited), with only allow rules for this account and SYSTEM. Kept when it is; else moved aside
 * as it is (Rename-Item moves a junction itself) and a fresh one made under a random name, checked ours and empty, and
 * renamed into place (refused when something took the name meanwhile). Prints `kept` or `made <the old one's new name>`.
 */
export const UV_WARM_LOCK_PS = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$d = '@DIR@'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
function Ours([string]$p) {
  $i = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
  if (-not $i -or -not $i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
  $a = $i.GetAccessControl('Owner, Access')
  if (-not $a.AreAccessRulesProtected -or -not $me.Equals($a.GetOwner([Security.Principal.SecurityIdentifier]))) { return $false }
  foreach ($r in $a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($r.AccessControlType -ne 'Allow' -or $r.IsInherited -or -not ($me.Equals($r.IdentityReference) -or $r.IdentityReference.Value -eq 'S-1-5-18')) { return $false }
  }
  return $true
}
if (Ours $d) { 'kept'; exit 0 }
$old = ''
if (Get-Item -LiteralPath $d -Force -ErrorAction SilentlyContinue) {
  $old = (Split-Path -Leaf $d) + '.old-' + (Get-Date -Format yyyyMMddHHmmss) + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
  Rename-Item -LiteralPath $d -NewName $old
}
$n = $d + '.new-' + [guid]::NewGuid().ToString('N')
$s = New-Object Security.AccessControl.DirectorySecurity
$s.SetSecurityDescriptorSddlForm("O:$($me.Value)D:PAI(A;OICI;FA;;;$($me.Value))(A;OICI;FA;;;SY)")
$null = [IO.Directory]::CreateDirectory($n, $s)
if (-not (Ours $n) -or @(Get-ChildItem -LiteralPath $n -Force).Count) { throw "$n was not made as asked" }
Rename-Item -LiteralPath $n -NewName (Split-Path -Leaf $d)
if (-not (Ours $d)) { throw "$d is not the folder just made" }
"made $old"
`;

/** PowerShell's own error text out of what it wrote (a CLIXML stream's `Error` strings, else the text), at most 300 characters. */
export function uvPsError(text: string): string {
  const parts = [...text.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map((m) => m[1].replace(/_x000D__x000A_/g, ' '));
  return (parts.length ? parts.join('') : text.replace(/#< CLIXML|<Objs[^]*?<\/Objs>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 300) || 'no answer';
}

/** The PowerShell 5.1 of this Windows, by its full path (never one on a PATH a worker could reach). */
const windowsPowerShell = () => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/**
 * w8101 (r422 finding 2, r425): the daemon's warm folder `<appDir>/uv-warm`, so that only this account (and SYSTEM) has
 * ever been able to write what is in it. A folder that is already so is kept (it was made so by an earlier warm, and
 * nobody else could get in since); any other, a link included, is moved aside untouched and a fresh one made, so the
 * daemon never changes the rights of a tree another account may still hold. r423-r424 reset an old folder's rights in
 * place: an explicit rule on the folder itself survived `/inheritance:r /grant:r` (r425 M1), and `icacls /T` goes through
 * a junction planted meanwhile (measured on LothDesktop). Windows: protected, only this account and SYSTEM (D:\ hands
 * Authenticated Users Modify down to the daemon's folder on LothDesktop), made with those rights in one step
 * (UV_WARM_LOCK_PS), then an explicit Medium label. macOS and Linux: owned by this account, mode 700, made by mkdtemp and
 * renamed into place. The old folder is left where it was moved (its name in `moved`): deleting a tree another account
 * may still change would be the same race. Same-account Medium processes can still write it, as they can the daemon's
 * folder and the daemon itself: that is the boundary. `refuse`: why not.
 */
export async function lockUvWarmDir(dir: string, run: (cmd: string, argv: string[]) => Promise<{ out?: string; error?: string }>, account?: string): Promise<{ refuse?: string; moved?: string }> {
  const parent = path.dirname(dir);
  const base = path.basename(dir);
  fs.mkdirSync(parent, { recursive: true });
  if (process.platform === 'win32') {
    if (!account) return { refuse: `no account to give ${dir} to` };
    const script = UV_WARM_LOCK_PS.replace('@DIR@', () => dir.replace(/'/g, "''"));
    const r = await run(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
    // The answer is its last `kept` or `made` line, not its last line: runQuietEnv puts stderr after stdout, and PowerShell
    // 5.1 writes a CLIXML progress record there ("Preparing modules for first use") when its output is not a console. On
    // LothDesktop that record was read as the answer and every warm refused (be5e1b62, daemon.log 2026-12-04T13:36).
    const lines = (r.out ?? '').split(/\r?\n/).map((l) => l.trim());
    const said = lines.filter((l) => /^(kept|made\b)/.test(l)).pop();
    if (r.error || !said) return { refuse: `${dir}: ${uvPsError(r.error ?? (lines.filter(Boolean).pop() || 'no answer'))}` };
    const l = await run('icacls', [dir, '/setintegritylevel', '(OI)(CI)M', '/Q']);
    if (l.error) return { refuse: `icacls ${dir}: ${l.error.trim().slice(0, 200)}` };
    const old = said.slice('made'.length).trim();
    return old ? { moved: path.join(parent, old) } : {};
  }
  const uid = process.getuid?.();
  const ours = () => {
    try {
      const st = fs.lstatSync(dir);
      return st.isDirectory() && st.uid === uid && (st.mode & 0o077) === 0;
    } catch {
      return false;
    }
  };
  if (ours()) return {};
  let moved: string | undefined;
  try {
    fs.lstatSync(dir);
    moved = path.join(parent, `${base}.old-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${Math.random().toString(16).slice(2, 10)}`);
    fs.renameSync(dir, moved);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { refuse: `${dir}: ${(e as Error).message}` };
  }
  const fresh = fs.mkdtempSync(path.join(parent, `${base}.new-`));
  try {
    fs.renameSync(fresh, dir);
  } catch (e) {
    fs.rmdirSync(fresh);
    return { refuse: `${dir}: ${(e as Error).message}`, ...(moved ? { moved } : {}) };
  }
  return { ...(ours() ? {} : { refuse: `${dir} is not the folder just made` }), ...(moved ? { moved } : {}) };
}

/** `child` is `dir` or inside it, any case and either slash (a Python inside the cache is refused on every OS). */
function inFolderLoose(dir: string, child: string): boolean {
  const n = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const d = n(dir);
  const c = n(child);
  return c === d || c.startsWith(`${d}/`);
}

/**
 * Gap 2: with no usable Python uv downloads one into its Python folder (the daemon's APPDATA, or a Low agent's under the
 * root), outside the cache it was given. Gap 1: a package with no wheel is built from source, and its build code runs as the
 * daemon. Both refused by uv itself (measured with uv 0.13.10 on LothDesktop: mcpforunityserver==10.0.0 fills with them).
 */
export const UV_WARM_GUARD_ARGS = ['--no-build', '--no-python-downloads'];

/**
 * Gap 1's other half: the package must be a registry package pinned to one version (`name==1.2.3`, extras allowed, or
 * uvx's `name@1.2.3`). A URL, a `git+` source, a path, a direct reference (`name @ ...`) or an unpinned name is what
 * workers could point the daemon's warm at; the reason, or undefined when it is one.
 */
export function uvWarmSourceProblem(online: string[]): string | undefined {
  const r = uvWarmRequirement(online);
  return typeof r === 'string' ? undefined : r.problem;
}

/**
 * The `--from` package as a pip requirement (`name[extras]==version`; uvx's `name@version` turned into that), or why it
 * is not one the warm takes. w8033 finding 3: no local version label (`==10.0.0+evil`): PyPI takes none, so one can only
 * come from another index.
 */
export function uvWarmRequirement(online: string[]): string | { problem: string } {
  const i = online.indexOf('--from');
  const pkg = i < 0 ? undefined : online[i + 1];
  if (!pkg) return { problem: 'no --from package' };
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(\[[A-Za-z0-9._,-]+\])?(?:==|@)([A-Za-z0-9][A-Za-z0-9.!_-]*)$/.exec(pkg);
  if (!m || /^latest$/i.test(m[3])) return { problem: `--from ${pkg} is not a registry package pinned to one version (name==version, no +local label)` };
  // PEP 503 normalised name: `MCP_For.Unity-Server` is `mcp-for-unity-server`.
  const norm = m[1].toLowerCase().replace(/[-_.]+/g, '-');
  if (!UV_WARM_PACKAGES.includes(norm)) return { problem: `--from ${pkg} is not a package the daemon warms (${UV_WARM_PACKAGES.join(', ')})` };
  return `${m[1]}${m[2] ?? ''}==${m[3]}`;
}

/** The packages the daemon warms (PEP 503 names): MCP for Unity's server, what every machine registers (w5377, w8006). */
export const UV_WARM_PACKAGES = ['mcpforunityserver'];

/**
 * The path of a `file://` or `git+file://` argument, else the argument. A Windows file URL keeps its drive and loses the
 * slash before it (`file:///V:/x` is `V:/x`): left as `/V:/x`, Windows resolved it onto the current drive, outside the
 * root, and a package a worker planted in the root was warmed (w5810, found by the daily Windows run).
 */
export function fileUrlPath(a: string): string {
  return a.replace(/^(git\+)?file:\/\//, '').replace(/^\/([A-Za-z]:[\\/])/, '$1');
}

/** Whether two absolute paths are the same file, by the root's flavour of path (a Windows one without regard to case). */
function samePath(a: string, b: string, root: string): boolean {
  const win = /^[A-Za-z]:[\\/]|^\\\\/.test(root);
  const P = win ? path.win32 : path.posix;
  const fold = (x: string) => (win ? x.toLowerCase() : x);
  return P.isAbsolute(a) && P.isAbsolute(b) && fold(P.resolve(a)) === fold(P.resolve(b));
}

/** w5542: whether `p` is an absolute path inside the worker root and outside the daemon's folder (where workers can write). */
export function workerWritable(p: string, root: string, appDir: string): boolean {
  const P = /^[A-Za-z]:[\\/]|^\\\\/.test(root) ? path.win32 : path.posix;
  if (!P.isAbsolute(p)) return false;
  const inside = (dir: string) => {
    const fold = (x: string) => (P === path.win32 ? x.toLowerCase() : x);
    const rel = P.relative(fold(P.resolve(dir)), fold(P.resolve(p)));
    return rel === '' || (!!rel && !rel.startsWith('..') && !P.isAbsolute(rel));
  };
  return inside(root) && !inside(appDir);
}

/** runQuiet with an environment. */
export function runQuietEnv(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = UV_PRUNE_TIMEOUT_MS): Promise<{ out: string; error?: string }> {
  return new Promise((resolve) => {
    execFileOffThread(bin, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env, maxBuffer: 16 * 1024 * 1024 }, (e, stdout, stderr) => {
      resolve({ out: `${stdout ?? ''}\n${stderr ?? ''}`, ...(e ? { error: String(stderr || e.message).trim() } : {}) });
    });
  });
}

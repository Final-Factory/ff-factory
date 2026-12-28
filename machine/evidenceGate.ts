// The Evidence gate before a merge (w3088). The game repo's CLAUDE.md: "A PR that changes simulation or what a player sees
// carries an `## Evidence` section, checked with that skill's `pr_evidence.py` before it merges." w3080's #3180 merged on
// green CI with its section still failing: the worker ran `pr_evidence.py --pr 3180` with no --repo, which printed only a
// usage error (exit 2), and `ff-pr merge` in the same command merged. So both merge paths that act without a person,
// `ff-pr merge` (machine/prFlow.ts) and the merge-on-green pilot (server/blockerWatch.ts ghMerge, w2045), run
// `pr_evidence.py --repo <repo> --pr <n>` first (for the game repo and ffu, EVIDENCE_GATED) and refuse on anything but exit 0: a FAIL, a usage error, a gh failure, or
// no python or no script to run. The script decides which pull requests it covers: one with no game code or assets
// changed prints "PASS: no game code or assets changed" and exits 0, so docs, tools and tests still merge.
import { mediumPluginClaudeEnv, WORKER_VAR } from '../server/claudeHome.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gitOffThread } from '../server/safeGit.ts';
import { perProject } from '../server/projectRun.ts';
import { daemonOwnPythonPath } from '../server/daemonPythonPin.ts';
import { readChildFence } from './childFence.ts';
import { rpcAvailable, rpcCall, type RpcHandler } from './daemonRpc.ts';
import { isMainModule } from './isMain.ts';

type PlatformPath = typeof path.posix;

/**
 * The repositories whose pull requests the gate checks (lower case). ffu since w3098: pr_evidence.py holds an ffu PR that
 * touches art/ or the code that draws the image (ffu-bake, ffu-render, a .wgsl; w2895, w3097) to its 'Reference capture:'
 * and 'Art language:' lines, and passes any other ffu PR ("no game code or assets changed", exit 0).
 */
export const EVIDENCE_GATED = new Set(['final-factory/finalfactory', 'final-factory/ffu']);

export const evidenceGated = (repo: string) => EVIDENCE_GATED.has(repo.toLowerCase());

/** The python the script runs under: FF_PYTHON, else python on Windows and python3 elsewhere (machine/benchQueue.ts). */
export const evidencePython = (env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform) =>
  env.FF_PYTHON || (platform === 'win32' ? 'python' : 'python3');

const SCRIPT = ['skills', 'evidence-gate', 'pr_evidence.py'];

function pluginVersion(plugin: string, read: (p: string) => string, P: PlatformPath): number[] {
  try {
    const v = String((JSON.parse(read(P.join(plugin, '.claude-plugin', 'plugin.json'))) as { version?: unknown }).version ?? '');
    return v.split(/[.+-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : 0));
  } catch {
    return [];
  }
}

function newer(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

export interface FindDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  /** The worker install folder, for FF Factory's own checkout of the plugin repo (server/agentTools.ts toolsCheckout). */
  root?: string;
  exists?: (p: string) => boolean;
  list?: (dir: string) => string[];
  read?: (p: string) => string;
  /** The path rules of the machine it runs on (tests: path.win32 for BEAST, path.posix for a Mac). Default: this one's. */
  pathApi?: PlatformPath;
}

/**
 * The newest pr_evidence.py on this machine, by its plugin.json version: the plugin cache's versions, FF_SKILLS's, and the
 * tools checkout's. The newest, because a copy older than the released ff-agents FAILs every pull request ("this
 * pr_evidence.py is ff-agents X, but Y is released", w733), and checklists/merge.md picks it the same way (sort -V).
 * FF_PR_EVIDENCE names one outright. Undefined when there is none: the gate then refuses.
 */
export function findPrEvidence(d: FindDeps): string | undefined {
  const exists = d.exists ?? ((p: string) => fs.existsSync(p));
  const list = d.list ?? ((dir: string) => { try { return fs.readdirSync(dir); } catch { return []; } });
  const read = d.read ?? ((p: string) => fs.readFileSync(p, 'utf8'));
  const P = d.pathApi ?? path;
  if (d.env.FF_PR_EVIDENCE) return exists(d.env.FF_PR_EVIDENCE) ? d.env.FF_PR_EVIDENCE : undefined;
  // w5305: the folder whose plugins the agents load (the legacy ~/.claude until the worker root's folder has them). w5543: the
  // daemon runs this script at Medium, so the Medium agents' folder, never the one workers can write.
  const cfgDir = mediumPluginClaudeEnv(d.env).CLAUDE_CONFIG_DIR;
  const cache = P.join(cfgDir || P.join(d.home, '.claude'), 'plugins', 'cache', 'final-factory-agents', 'ff-agents');
  const plugins = list(cache).map((v) => P.join(cache, v));
  if (d.env.FF_SKILLS) plugins.push(P.dirname(d.env.FF_SKILLS));
  const root = d.root ?? d.env.FF_WORKER_ROOT;
  // w5597: only FF Factory's checkout in <root>/tools-medium, which no worker writes. The old <root>/tools checkout is
  // never read here (w5723): a Low worker could plant a newer pr_evidence.py there and the merge gate would run it.
  if (root) plugins.push(P.join(root, 'tools-medium', 'final-factory-agents', 'plugins', 'ff-agents'));
  let best: { script: string; v: number[] } | undefined;
  for (const p of plugins) {
    const script = P.join(p, ...SCRIPT);
    if (!exists(script)) continue;
    const v = pluginVersion(p, read, P);
    if (!best || newer(v, best.v)) best = { script, v };
  }
  return best?.script;
}

/** pr_evidence.py's refusal of itself (its stale_problem): this copy is older than the released ff-agents. */
export const STALE_EVIDENCE = /this pr_evidence\.py is ff-agents (\S+), but (\S+) is released/;

/**
 * w4926: brings this machine's ff-agents plugin up to the released version, the update pr_evidence.py's stale refusal names
 * (`claude plugin marketplace update final-factory-agents`, then `claude plugin update ff-agents@final-factory-agents`).
 * Plugins otherwise move only when a portal deploy runs registerAgents.sh, so a release made between two deploys refused
 * every gated merge on a machine (w4873, 1.34.382 against 1.34.383). Answers what went wrong, or undefined when it worked.
 * 2.9 to 3.3 s on LothDesktop (measured, 2026-11-20).
 */
export function updateLocalPlugin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, claude?: string, spawn = spawnSync): string | undefined {
  // w7004 step 7: the pinned claude (the Agent SDK's binary, baseline.ts pinnedClaude) when it is there, with its own updater
  // off, as the daemon's agents run it; the PATH's claude only when it is not.
  const opts = { encoding: 'utf8', windowsHide: true, timeout: 5 * 60_000, env: { ...env, DISABLE_AUTOUPDATER: '1' } } as const;
  for (const args of [['plugin', 'marketplace', 'update', 'final-factory-agents'], ['plugin', 'update', 'ff-agents@final-factory-agents']]) {
    // The PATH's claude is an npm shim (claude.cmd) on Windows, which spawnSync runs only through a shell; the words are fixed.
    const r = claude ? spawn(claude, args, opts) : platform === 'win32' ? spawn(`claude ${args.join(' ')}`, { ...opts, shell: true }) : spawn('claude', args, opts);
    if (r.status !== 0) return `claude ${args.join(' ')}: ${(r.stderr || r.stdout || r.error?.message || `exit ${r.status}`).replace(/\s+/g, ' ').trim().slice(0, 300)}`;
  }
  return undefined;
}

/**
 * w9186: daemon RPC op that refreshes `<root>/tools-medium/final-factory-agents` outside the worker fence when `ff-pr`
 * hits a stale `pr_evidence.py` between portal deploys.
 */
export const EVIDENCE_REFRESH_OP = 'evidence/refresh';

/** Coalesce/rate-limit back-to-back refreshes on the daemon so a burst of workers does not hammer GitHub. */
export const EVIDENCE_REFRESH_COOLDOWN_MS = 30_000;

/**
 * w9186: whether `env` belongs to a sandbox worker whose `CLAUDE_CONFIG_DIR` points at the shared `<root>/claude` (or is
 * unset, falling back to `~/.claude`), both of which are closed to fenced workers under `slot_fence on`. Running
 * `claude plugin marketplace update` there fails with Permission denied on `claude/plugins/marketplaces/final-factory-agents..clone`.
 */
export function isSharedWorkerClaudeDir(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.FF_SANDBOX_ID) return false;
  if (!env.CLAUDE_CONFIG_DIR) return true;
  const workerDir = env[WORKER_VAR] || (env.FF_WORKER_ROOT ? path.join(env.FF_WORKER_ROOT, 'claude') : undefined);
  return !!workerDir && path.resolve(env.CLAUDE_CONFIG_DIR) === path.resolve(workerDir);
}

export type RpcEvidenceRefreshResult = 'ok' | 'unsupported' | { error: string };

/**
 * w9186: ask the daemon (outside the fence) to refresh `<root>/tools-medium/final-factory-agents` synchronously from
 * `ff-pr` (whose CLI is synchronous). Uses `--rpc-refresh` on this module so the HTTP call runs with the caller's token.
 */
export function rpcRefreshEvidenceSync(env: NodeJS.ProcessEnv = process.env, spawn = spawnSync): RpcEvidenceRefreshResult {
  const nodeArgs = process.execArgv.filter((a) => /strip-types|transform-types/.test(a));
  const r = spawn(process.execPath, [...nodeArgs, import.meta.filename, '--rpc-refresh'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 130_000,
    env,
  });
  if (r.status === 0 && r.stdout.trim() === 'ok') return 'ok';
  if (r.status === 4) return 'unsupported';
  const msg = (r.stderr || r.stdout || r.error?.message || `exit ${r.status}`).replace(/\s+/g, ' ').trim().slice(0, 300);
  return { error: msg };
}

/**
 * w9186: refresh `pr_evidence.py` when `ff-pr` sees `STALE_EVIDENCE`. Inside a worker with daemon RPC, routes the refresh
 * outside the fence through `evidence/refresh` (updating `<root>/tools-medium/final-factory-agents`, which `findPrEvidence`
 * reads and every fenced worker can read). Never runs `claude plugin marketplace update` against a closed shared
 * `<root>/claude/plugins` folder (w9171's refusal on biscuit). Outside FF Factory (no daemon RPC, or a non-shared home on
 * an older daemon), falls back to `updateLocalPlugin`.
 */
export function updateEvidencePlugin(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  claude?: string,
  deps: {
    rpcRefresh?: (env: NodeJS.ProcessEnv) => RpcEvidenceRefreshResult;
    localUpdate?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, claude?: string) => string | undefined;
  } = {},
): string | undefined {
  const local = deps.localUpdate ?? ((e, p, c) => updateLocalPlugin(e, p, c));
  if (rpcAvailable(env)) {
    const r = (deps.rpcRefresh ?? rpcRefreshEvidenceSync)(env);
    if (r === 'ok') return undefined;
    if (r !== 'unsupported') return `daemon ${EVIDENCE_REFRESH_OP}: ${r.error}`;
    if (isSharedWorkerClaudeDir(env)) {
      return `shared plugins folder (${env.CLAUDE_CONFIG_DIR || '~/.claude'}) is read-only under the fence and the daemon does not yet support ${EVIDENCE_REFRESH_OP}; wait for the next tools publish`;
    }
    return local(env, platform, claude);
  }
  if (isSharedWorkerClaudeDir(env)) {
    return `shared plugins folder (${env.CLAUDE_CONFIG_DIR || '~/.claude'}) is read-only under the fence; skipping in-fence plugin refresh`;
  }
  return local(env, platform, claude);
}

/**
 * w9186: daemon-side RPC handler for `evidence/refresh`. Runs outside every worker fence, refreshes
 * `<root>/tools-medium/final-factory-agents` (which `findPrEvidence` already reads), coalesces concurrent callers onto
 * one fetch, and skips redundant fetches within `EVIDENCE_REFRESH_COOLDOWN_MS`.
 */
export function evidenceRefreshRpcHandler(o: {
  root: string;
  refresh?: (co: string) => Promise<string | undefined>;
  now?: () => number;
  log?: (l: string) => void;
}): RpcHandler {
  const co = path.join(path.resolve(o.root), 'tools-medium', 'final-factory-agents');
  const now = o.now ?? Date.now;
  const doRefresh = o.refresh ?? ((dir: string) => refreshTrustedCheckout(dir, {}, { force: true }));
  let inFlight: Promise<string | undefined> | undefined;
  let lastOk = -Infinity;
  return async (caller) => {
    if (now() - lastOk < EVIDENCE_REFRESH_COOLDOWN_MS) return { ok: true, cached: true, script: checkoutScript(co) };
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(() => doRefresh(co))
        .finally(() => {
          inFlight = undefined;
        });
    }
    const err = await inFlight;
    if (err) {
      o.log?.(`evidence refresh: ${co} for ${caller.session} failed: ${err}`);
      return { ok: false, error: err };
    }
    lastOk = now();
    o.log?.(`evidence refresh: updated ${co} for ${caller.session}`);
    return { ok: true, script: checkoutScript(co) };
  };
}

export const findLocalPrEvidence = (env: NodeJS.ProcessEnv = process.env) => findPrEvidence({ env, home: os.homedir() });

/** final-factory-agents, public: cloned with no credential helper and no prompt (server/agentTools.ts publishAgentTools). */
export const AGENTS_REPO = 'https://github.com/Final-Factory/final-factory-agents.git';
const AGENTS_BRANCH = 'master';
const ANON_GIT = ['-c', 'credential.helper=', '-c', 'credential.interactive=never'];

/** pr_evidence.py in a checkout of final-factory-agents: one path, never a pick among versions (w5542). */
export const checkoutScript = (co: string, P: PlatformPath = path) => P.join(co, 'plugins', 'ff-agents', ...SCRIPT);

/**
 * w5542: the daemon's folder (daemon.ts appDirOfConfig: daemon.json's appDir, else `<root>/daemon`, else ~/.ff-factory),
 * read from the host's own environment, which a worker cannot change. Workers cannot write it on any OS: Windows keeps it
 * Medium against the Low workers, the Mac fence and Linux's ff-landlock.py take it out of the root (docs/worker-fence.md).
 */
export function trustedAppDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir(), P: PlatformPath = path): string {
  if (env.FF_APP_DIR) return env.FF_APP_DIR;
  return env.FF_WORKER_ROOT ? P.join(env.FF_WORKER_ROOT, 'daemon') : P.join(home, '.ff-factory');
}

/** The guard's own checkout of final-factory-agents, in the daemon's folder (w5542). */
export const trustedAgentsCheckout = (appDir: string, P: PlatformPath = path) => P.join(appDir, 'trusted', 'final-factory-agents');

/** How old the trusted checkout may be before the guard fetches it again before a check (a stale copy FAILs, w733). */
export const TRUSTED_MAX_AGE_MS = 10 * 60_000;
const REFRESHED = 'ff-refreshed';

export interface TrustedRefreshDeps {
  /** git, run synchronously: the guard answers a tool call synchronously (server/guard.ts). */
  git?: (args: string[]) => { code: number; stderr: string } | Promise<{ code: number; stderr: string }>;
  now?: () => number;
  /** The host's environment for git: never the worker's PATH or git settings. */
  env?: NodeJS.ProcessEnv;
}

/**
 * w5542: brings the guard's trusted checkout of final-factory-agents' master up to date from GitHub, as the portal's own
 * (portalPrEvidence), when it is missing, older than maxAgeMs, or `force` (the copy said a newer one is released). A first
 * clone goes to a folder of its own and is renamed into place, so two agent hosts never see half a clone. Answers what
 * failed, or undefined; a failed fetch leaves the copy it had.
 */
export async function refreshTrustedCheckout(co: string, d: TrustedRefreshDeps = {}, opts: { maxAgeMs?: number; force?: boolean } = {}): Promise<string | undefined> {
  const now = d.now ?? Date.now;
  const env: NodeJS.ProcessEnv = { ...(d.env ?? process.env), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  // w6237: the guard refreshes this inside the portal: its clone and fetch run on the probe thread, never on the loop.
  const git = d.git ?? (async (args: string[]) => {
    const r = await gitOffThread([...ANON_GIT, ...args], { env, timeoutMs: 2 * 60_000, daemonOnly: true }); // workers cannot write this checkout
    return { code: r.code < 0 ? 1 : r.code, stderr: r.stderr };
  });
  const said = (r: { code: number; stderr: string }) => r.stderr.replace(/\s+/g, ' ').trim().slice(0, 200) || `exit ${r.code}`;
  const marker = path.join(co, '.git', REFRESHED);
  try {
    if (!fs.existsSync(path.join(co, '.git'))) {
      fs.mkdirSync(path.dirname(co), { recursive: true });
      const tmp = `${co}.clone-${process.pid}-${now()}`;
      const r = await git(['clone', '--quiet', '--depth', '1', '--branch', AGENTS_BRANCH, AGENTS_REPO, tmp]);
      if (r.code !== 0) {
        fs.rmSync(tmp, { recursive: true, force: true });
        return `git clone ${AGENTS_REPO}: ${said(r)}`;
      }
      fs.writeFileSync(path.join(tmp, '.git', REFRESHED), '');
      try {
        if (fs.existsSync(co)) fs.rmSync(co, { recursive: true, force: true });
        fs.renameSync(tmp, co);
      } catch {
        // Another host's clone got there first: use its.
        fs.rmSync(tmp, { recursive: true, force: true });
      }
      return undefined;
    }
    let age = Infinity;
    try { age = now() - fs.statSync(marker).mtimeMs; } catch { /* never refreshed */ }
    if (!opts.force && age < (opts.maxAgeMs ?? TRUSTED_MAX_AGE_MS)) return undefined;
    const f = await git(['-C', co, 'fetch', '--quiet', '--depth', '1', 'origin', AGENTS_BRANCH]);
    if (f.code !== 0) return `git fetch in ${co}: ${said(f)}`;
    const r = await git(['-C', co, 'reset', '--quiet', '--hard', 'FETCH_HEAD']);
    if (r.code !== 0) return `git reset in ${co}: ${said(r)}`;
    fs.writeFileSync(marker, '');
    return undefined;
  } catch (e) {
    return `the trusted checkout ${co}: ${(e as Error).message}`;
  }
}

/** Whether `p` is `dir` or inside it, by the path rules of the machine (Windows: no case). */
function within(p: string, dir: string, P: PlatformPath): boolean {
  const fold = (s: string) => (P === path.win32 ? s.toLowerCase() : s);
  const rel = P.relative(fold(P.resolve(dir)), fold(P.resolve(p)));
  return rel === '' || (!!rel && !rel.startsWith('..') && !P.isAbsolute(rel));
}

/**
 * w5542: a PATH with no folder a worker can write: every entry inside the worker root is dropped except the daemon's
 * folder (the shims folder comes first in a worker's PATH: `<root>/tools-medium/shims` on macOS and Linux with the path
 * fence on (w5899), `<root>/tools-medium/shims` on Windows too (Medium; `<root>/tools/shims` from w5838 to w6101); with the path fence warn or off, or for an agent
 * started before the move, `<root>/unity-slots/bin`, which workers can write, so a planted `python3` or `gh` there would
 * run at the host's level), and so is every relative or empty entry (the working directory).
 */
export function trustedPathValue(value: string | undefined, root: string | undefined, appDir: string, P: PlatformPath = path): string {
  const delim = P === path.win32 ? ';' : ':';
  return (value ?? '').split(delim).filter((e) => e && P.isAbsolute(e) && (!root || !within(e, root, P) || within(e, appDir, P))).join(delim);
}

/** A file's existence as resolveTrusted checks it: a plain file Node can stat (a Store alias cannot: EACCES, measured). */
const isFileOnDisk = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Whether `p` is there at all, a link included (a Microsoft Store app execution alias reads as a symlink to lstat). */
const isThere = (p: string): boolean => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * w6899: a folder of Microsoft Store app execution aliases (`%LOCALAPPDATA%\Microsoft\WindowsApps`, any account's). Its
 * python.exe is not a Python but a reparse point that opens the Store: Node's statSync gives EACCES on it, a Low process
 * cannot start it, and at Medium it prints "Python was not found" unless the Store's Python is installed. LothLaptop's
 * daemon had nothing else, and refused every `unity-slot run`.
 */
export const isStoreAliasDir = (dir: string): boolean => /(^|[\\/])Microsoft[\\/]WindowsApps[\\/]*$/i.test(dir);

/**
 * The program a bare name runs from a trusted PATH, as an absolute path (w5542). On Windows libuv looks in the working
 * directory before PATH (src/win/process.c search_path), and the guard's working directory is the worker's sandbox, so
 * the gate never spawns a bare name there. Undefined when there is none. On Windows a folder of Store app execution
 * aliases never answers (w6899): each alias found there is put in `skipped`, so the caller can say why there was none.
 */
export function resolveTrusted(name: string, pathValue: string, P: PlatformPath = path, exists: (p: string) => boolean = isFileOnDisk, pathext = '.COM;.EXE;.BAT;.CMD', skipped?: string[], there: (p: string) => boolean = isThere): string | undefined {
  if (P.isAbsolute(name)) return exists(name) ? name : undefined;
  const win = P === path.win32;
  const exts = win && !/\.\w+$/.test(name) ? pathext.split(';').filter(Boolean) : [''];
  for (const dir of pathValue.split(win ? ';' : ':').filter(Boolean)) {
    const alias = win && isStoreAliasDir(dir);
    for (const ext of exts) {
      const p = P.join(dir, name + ext.toLowerCase());
      if (alias) {
        if (skipped && (exists(p) || there(p)) && !skipped.includes(p)) skipped.push(p);
        continue;
      }
      if (exists(p)) return p;
    }
  }
  return undefined;
}

/**
 * w5542/w5572: a python and an environment for a script the host runs at its own level: no PYTHON* setting but UTF8 and
 * IOENCODING (a PYTHONPATH or pycache prefix could name a worker's folder), a PATH with no worker-writable folder, and the
 * python resolved on it to an absolute path (FF_PYTHON refused inside the worker root). Run it with `-s`.
 * w6899: on Windows, with no FF_PYTHON, the daemon's own pinned Python (`<daemon folder>\python-<version>`, put there by
 * the installer and every update, server/daemonPython.ts) comes first; a machine without it yet goes on to the PATH.
 */
export function trustedPython(o: {
  workerEnv: NodeJS.ProcessEnv; host?: NodeJS.ProcessEnv; root: string | undefined; appDir: string;
  platform?: NodeJS.Platform; P?: PlatformPath; exists?: (p: string) => boolean; there?: (p: string) => boolean;
}): { python: string; env: NodeJS.ProcessEnv } | { error: string } {
  const platform = o.platform ?? process.platform;
  const P = o.P ?? (platform === 'win32' ? path.win32 : path.posix);
  const host = o.host ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(o.workerEnv)) if (!/^PYTHON/i.test(k) || /^PYTHON(UTF8|IOENCODING)$/i.test(k)) env[k] = v;
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = trustedPathValue(env[pathKey] ?? host.PATH, o.root, o.appDir, P);
  const want = evidencePython(host, platform);
  if (P.isAbsolute(want) && o.root && within(want, o.root, P) && !within(want, o.appDir, P)) return { error: `FF_PYTHON ${want} is in a folder workers can write` };
  const exists = o.exists ?? isFileOnDisk;
  if (!host.FF_PYTHON) {
    // w6899 (Windows), w6923 (Mac and Linux: tools.sh places python-build-standalone's build there).
    // w11595: a project's daemon has none of its own: the main install's, in the folder that install names in its fence.json.
    const main = readChildFence(o.appDir)?.codeAppDir;
    for (const dir of main ? [o.appDir, main] : [o.appDir]) {
      const own = daemonOwnPythonPath(dir, platform, P.join);
      if (exists(own)) return { python: own, env };
    }
  }
  const skipped: string[] = [];
  const python = resolveTrusted(want, env[pathKey]!, P, exists, env.PATHEXT ?? host.PATHEXT, skipped, o.there);
  if (!python) {
    const alias = skipped.length ? ` (skipped ${skipped.join(', ')}: a Microsoft Store app execution alias, not a Python)` : '';
    const own = !host.FF_PYTHON ? `; the daemon's own ${daemonOwnPythonPath(o.appDir, platform, P.join)} is not there yet, which the next machine update puts there` : '';
    return { error: `no ${want} on a trusted PATH${alias}${own}` };
  }
  return { python, env };
}

export interface TrustedEvidence {
  /** The python, as an absolute path outside the worker-writable folders. */
  python: string;
  /** The arguments: `-s` (no user site, where APPDATA or ~/.local could hold a planted .pth), then evidenceArgs. */
  args: string[];
  env: NodeJS.ProcessEnv;
  /** The trusted checkout, as the working directory: never the sandbox (Windows looks for `gh` in it first). */
  cwd: string;
}

/**
 * w5542: how the guard runs pr_evidence.py at the host's level: the script from the trusted checkout only, the python and
 * PATH with no worker-writable folder, no PYTHON* settings (a PYTHONPATH or pycache prefix could name one), and the game
 * checkout's HUD pins named by FF_HUD_DATA (the script reads them from its working directory otherwise). Either the run or
 * why it cannot be run.
 */
export function trustedEvidenceRun(o: {
  script: string; repo: string; pr: string | number; workerEnv: NodeJS.ProcessEnv; hostEnv?: NodeJS.ProcessEnv;
  appDir: string; sandboxDir?: string; platform?: NodeJS.Platform; P?: PlatformPath; exists?: (p: string) => boolean;
}): TrustedEvidence | { error: string } {
  const platform = o.platform ?? process.platform;
  const P = o.P ?? (platform === 'win32' ? path.win32 : path.posix);
  const host = o.hostEnv ?? process.env;
  const t = trustedPython({ ...o, platform, P, host, root: o.workerEnv.FF_WORKER_ROOT || host.FF_WORKER_ROOT });
  if ('error' in t) return t;
  const { python, env } = t;
  if (!env.FF_HUD_DATA && o.sandboxDir) {
    const has = o.exists ?? ((p: string) => fs.existsSync(p));
    for (let d = P.resolve(o.sandboxDir); ; d = P.dirname(d)) {
      const hud = P.join(d, ...HUD_DATA_DIR.split('/'));
      if (has(P.join(hud, 'hud-pins.json'))) { env.FF_HUD_DATA = hud; break; }
      if (P.dirname(d) === d) break;
    }
  }
  return { python, args: ['-s', ...evidenceArgs(o.script, o.repo, o.pr)], env, cwd: P.dirname(o.script) };
}

export type GitRun = (cmd: string, args: string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface PortalEvidenceDeps {
  /** The portal's data folder: its own checkout is `<dataDir>/tools/final-factory-agents` (the portal's, not a worker root's; findPrEvidence no longer looks there, w5597). */
  dataDir: string;
  run: GitRun;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (p: string) => boolean;
  list?: (dir: string) => string[];
  read?: (p: string) => string;
}

let refreshing: Promise<void> | undefined;

/**
 * w3110: the merge-on-green pilot runs in the portal's own process (server/blockerWatch.ts ghMerge, on the portal VM), not
 * on the worker's machine, and the portal has no plugin cache, no FF_SKILLS and no worker root: every gated merge after
 * w3088 was refused with "no pr_evidence.py found" (FinalFactory #3186, #3187, ffu #237, 2026-11-04), whichever machine
 * the worker was on. So the portal keeps its own shallow checkout of final-factory-agents' master, brought up to date
 * before each check (pr_evidence.py fails every PR from a copy older than the released one, w733), and runs that
 * checkout's script only (w5542: never the newest of several copies). A clone or fetch that fails leaves the copy it had;
 * with none, undefined, and the merge is refused.
 */
export async function portalPrEvidence(d: PortalEvidenceDeps): Promise<string | undefined> {
  const co = path.join(d.dataDir, 'tools', 'final-factory-agents');
  const exists = d.exists ?? ((p: string) => fs.existsSync(p));
  const env: NodeJS.ProcessEnv = { ...(d.env ?? process.env), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const anon = ['-c', 'credential.helper=', '-c', 'credential.interactive=never'];
  const git = (args: string[]) => d.run('git', [...anon, ...args], { env, timeoutMs: 2 * 60_000 });
  // One refresh at a time: two merges at once would race for the checkout's lock.
  refreshing ??= (async () => {
    try {
      if (!exists(path.join(co, '.git'))) {
        if (exists(co)) return;
        fs.mkdirSync(path.dirname(co), { recursive: true });
        await git(['clone', '--quiet', '--depth', '1', '--branch', AGENTS_BRANCH, AGENTS_REPO, co]);
      } else if ((await git(['-C', co, 'fetch', '--quiet', '--depth', '1', 'origin', AGENTS_BRANCH])).code === 0) {
        await git(['-C', co, 'reset', '--quiet', '--hard', 'FETCH_HEAD']);
      }
    } catch {
      // The copy it had, if any.
    }
  })().finally(() => { refreshing = undefined; });
  await refreshing;
  // w5542: its own checkout's script, never the newest of several copies.
  const script = checkoutScript(co);
  return exists(script) ? script : undefined;
}

/** The command the gate runs: the script, the repository and the pull request, always all three. */
export const evidenceArgs = (script: string, repo: string, pr: number | string) => [script, '--repo', repo, '--pr', String(pr)];

export interface EvidenceVerdict {
  ok: boolean;
  /** What it said: the verdict's first line on a pass; on a refusal, the failing lines (or the last lines it printed). */
  lines: string[];
}

/**
 * The verdict of one run: exit 0 passes, anything else refuses. A FAIL names its reasons as `- ` lines after the
 * `evidence-gate: FAIL` line (notes, `- note:`, are left out); a usage error or a gh failure prints no such lines, so its
 * last lines are named instead.
 */
export function evidenceVerdict(code: number, out: string, err: string): EvidenceVerdict {
  const all = `${out}\n${err}`.split(/\r?\n/).map((l) => l.trimEnd());
  if (code === 0) return { ok: true, lines: [all.find((l) => l.trim()) ?? 'PASS'] };
  const fails = all.filter((l) => /^- /.test(l) && !/^- note:/.test(l));
  return { ok: false, lines: fails.length ? fails : all.filter((l) => l.trim()).slice(-4) };
}

/** One refusal, for a person or a worker to act on: the command, how it ended, and each failing line. */
export function evidenceRefusal(repo: string, pr: number | string, code: number, v: EvidenceVerdict): string {
  const how = code === 127 ? 'could not run' : code === 2 ? 'usage error, exit 2' : `exit ${code}`;
  return `the Evidence check refused it (pr_evidence.py --repo ${repo} --pr ${pr}, ${how}):\n${v.lines.map((l) => `  ${l}`).join('\n')}`;
}

/** The refusal when there is no pr_evidence.py to run. */
export const noScriptRefusal = (repo: string, pr: number | string) =>
  `the Evidence check could not run for ${repo}#${pr}: no pr_evidence.py found (the ff-agents plugin cache, FF_SKILLS or the tools checkout); merge it by hand only after pr_evidence.py --repo ${repo} --pr ${pr} passes`;

/** The game repository, whose pr_evidence.py checks read its HUD pins (lower case). */
const HUD_REPO = 'final-factory/finalfactory';
/** Where the game repo keeps them (w2998: ui_layout.py's HUD_DATA_DIR), and the files pr_evidence.py's unity-ui import reads. */
export const HUD_DATA_DIR = 'scripts/nightly/ui_layout';
const HUD_FILES = ['hud-pins.json', 'hud-clusters.json'] as const;

export type HudData = { dir: string } | { error: string } | undefined;

/**
 * w3190: pr_evidence.py reads hud-pins.json from a game checkout (unity-ui's ui_layout.hud_data: $FF_HUD_DATA, $FF_GAME_REPO,
 * else the working directory's), and the merge-on-green pilot runs it on the portal, in no game checkout: #3229 (w3156) was
 * refused with "hud-pins.json (or the clusters file) lives in the game repo at scripts/nightly/ui_layout/ (w2998)". So before
 * the check of a game repo pull request the files are read from GitHub at the pull request's base branch, as it is now (no
 * clone to go stale), into a fresh folder named to the script as FF_HUD_DATA. The base, not the head: a pin changes only
 * when the person asks, through a harness PR (hud-pins.json's own "about"), so a PR cannot loosen the pins it is checked
 * against. Undefined for another repository; an error, naming what gh said, when the pins cannot be read.
 */
export async function fetchHudData(repo: string, pr: number | string, run: GitRun, opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}, tmp: string = os.tmpdir()): Promise<HudData> {
  if (repo.toLowerCase() !== HUD_REPO) return undefined;
  const said = (r: { code: number; stdout: string; stderr: string }) => (r.stderr || r.stdout || `exit ${r.code}`).replace(/\s+/g, ' ').trim().slice(0, 200);
  const p = await run('gh', ['pr', 'view', String(pr), '-R', repo, '--json', 'baseRefName'], opts);
  let base = '';
  try { base = p.code === 0 ? String((JSON.parse(p.stdout) as { baseRefName?: unknown }).baseRefName ?? '') : ''; } catch { /* below */ }
  if (!base) return { error: `its base branch cannot be read: ${said(p)}` };
  const dir = fs.mkdtempSync(path.join(tmp, 'fff-hud-data-'));
  for (const f of HUD_FILES) {
    const r = await run('gh', ['api', '-H', 'Accept: application/vnd.github.raw+json', `repos/${repo}/contents/${HUD_DATA_DIR}/${f}?ref=${encodeURIComponent(base)}`], opts);
    if (r.code !== 0 || !r.stdout.trim()) {
      // Only the pins are needed (pr_evidence.py pins()); a missing clusters file leaves the script to say so if it reads it.
      if (f === 'hud-pins.json') {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); // w6476: no folder left when the pins cannot be read
        return { error: `${HUD_DATA_DIR}/${f} cannot be read from ${repo} at ${base}: ${said(r)}` };
      }
      continue;
    }
    fs.writeFileSync(path.join(dir, f), r.stdout);
  }
  return { dir };
}

/** w5542: gh on the agent host's PATH with every folder workers can write left out (the shims folder comes first there: `<root>/tools-medium/shims` on Windows, w6101 (`<root>/tools/shims` from w5838), and on macOS and Linux, w5899, or `<root>/unity-slots/bin` with the path fence warn or off). */
export function trustedGh(root: string | undefined = process.env.FF_WORKER_ROOT, appDir: string = trustedAppDir()): string {
  return daemonGh.now ?? resolveTrusted('gh', trustedPathValue(process.env.PATH ?? process.env.Path, root, appDir)) ?? 'gh';
}

const daemonGh = perProject<string>();
/**
 * w7004 step 4: the pinned gh the daemon decided on at its start (machine/daemon.ts pinnedGhDecision), trustedGh's answer
 * in the daemon's own process from then on. Set in code only, never from the environment (a worker sets its own), so the
 * guard and the portal, which never call this, keep PATH's.
 */
export function useDaemonGh(gh: string | undefined): void {
  daemonGh.now = gh;
}

/** w5542: git the same way, for the guard's reads of a worker's repository. */
export function trustedGit(): string {
  return resolveTrusted('git', trustedPathValue(process.env.PATH ?? process.env.Path, process.env.FF_WORKER_ROOT, trustedAppDir())) ?? 'git';
}

/** w5542: git options for reading a repository a worker can write: none of its config may run a program at the host's level. */
// `remote -v` and `log` run no hooks, no pager (stdout is a pipe) and no external diff (--no-ext-diff); a repo's fsmonitor and a
// signature check (gpg.program) are the programs left, both off here.
export const TRUSTED_GIT = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'];

/** Whether `p` is a file this user may run (POSIX). */
function runnable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * w5836: a `python` in the agents' bin folder (first on a worker's PATH) on a macOS or Linux machine that has python3 and no
 * python (biscuit: Ubuntu ships only python3), so the documented `python "$FF_SKILLS/evidence-gate/pr_evidence.py"` and
 * every other `python …` command run there. It runs that python3 by its full path. Removed again once the machine has a
 * python of its own; Windows has none (its python is `python`). Answers what it did. Nothing trusts it: the merge gate
 * resolves its own python3 outside this worker-writable folder (trustedPython). w7004 step 6e: whether a shim is wanted is
 * decided from the computer's PATH alone, never from the agents' pinned python (pinnedDir): the shim it writes runs the
 * pinned python3 (else its python) when there is one, the computer's python3 otherwise. So a write after the pinned python
 * is placed (the retry of a failed start-time write) points the shim at it and never removes it: agents started before
 * have the shim but not the pinned folder on their PATH.
 */
export function installPythonShim(bin: string, pathVar = process.env.PATH ?? '', platform: NodeJS.Platform = process.platform, canRun = runnable, pinnedDir?: string | (() => string | undefined)): 'written' | 'removed' | 'none' {
  if (platform === 'win32') return 'none';
  const shim = path.join(bin, 'python');
  const dirs = pathVar.split(':').filter((d) => d && path.resolve(d) !== path.resolve(bin));
  const find = (name: string) => dirs.map((d) => path.posix.join(d, name)).find((p) => canRun(p));
  const mine = fs.existsSync(shim) && fs.readFileSync(shim, 'utf8').includes('# FF Factory: python (w5836)');
  const python3 = find('python3');
  if (find('python') || !python3) {
    if (!mine) return 'none';
    fs.rmSync(shim, { force: true });
    return 'removed';
  }
  if (fs.existsSync(shim) && !mine) return 'none';
  const from = typeof pinnedDir === 'function' ? pinnedDir() : pinnedDir;
  const pinned = from ? ['python3', 'python'].map((n) => path.posix.join(from, n)).find((p) => canRun(p)) : undefined;
  writePythonShim(bin, pinned ?? python3);
  return 'written';
}

function writePythonShim(bin: string, exe: string): void {
  const shim = path.join(bin, 'python');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(`${shim}.tmp`, `#!/bin/sh\n# FF Factory: python (w5836): this machine has only python3. Written by the machine daemon; it runs the agents' pinned python once placed (w7004).\nexec "${exe.replace(/(["$`\\])/g, '\\$1')}" "$@"\n`);
  fs.chmodSync(`${shim}.tmp`, 0o755);
  fs.renameSync(`${shim}.tmp`, shim);
}

/**
 * w7004 step 6d: when the agents' pinned python turns up after the daemon wrote its shims, point our python shim in bin
 * at it (its python3, else its python). Never removed here, even when the pinned folder has a python of its own: agents
 * started before the late hit have the shim but not the pinned folder on their PATH, and on a python3-only machine
 * removing it would leave them no python. A shim that is not ours, or none, is left as it is.
 */
export function repointPythonShim(bin: string, dir: string, platform: NodeJS.Platform = process.platform, canRun = runnable): 'written' | 'none' {
  if (platform === 'win32') return 'none';
  const shim = path.join(bin, 'python');
  if (!fs.existsSync(shim) || !fs.readFileSync(shim, 'utf8').includes('# FF Factory: python (w5836)')) return 'none';
  const exe = ['python3', 'python'].map((n) => path.posix.join(dir, n)).find((p) => canRun(p));
  if (!exe) return 'none';
  writePythonShim(bin, exe);
  return 'written';
}

/** w7004 step 6d: repointPythonShim in each folder; one that throws is logged and the folders after it are still done. */
export function repointPythonShims(bins: Iterable<string>, dir: string, log: (line: string) => void, repoint: (bin: string, dir: string) => unknown = repointPythonShim): void {
  for (const bin of bins) {
    try {
      repoint(bin, dir);
    } catch (e) {
      log(`python: the python shim in ${bin} is not pointed at the pinned python (${(e as Error).message}); the next start writes it`);
    }
  }
}

if (isMainModule(import.meta.filename) && process.argv.includes('--rpc-refresh')) {
  rpcCall<{ ok?: boolean; error?: string }>(EVIDENCE_REFRESH_OP, {}, process.env, 120_000).then(
    (r) => {
      if (r?.ok) {
        process.stdout.write('ok\n');
        process.exit(0);
      }
      process.stderr.write(`${r?.error ?? 'daemon returned not ok'}\n`);
      process.exit(1);
    },
    (e: Error) => {
      const code = (e as { status?: number }).status === 404 ? 4 : 1;
      process.stderr.write(`${e.message}\n`);
      process.exit(code);
    },
  );
}

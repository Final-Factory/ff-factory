// The daemon's half of the machine baseline (w6603, shared/machineBaseline.ts): the versions of the tools its agents run
// and its feature keys, sent in its hello. Read only: it runs each tool's --version and nothing else, and a tool that is
// missing or fails is reported so, never fixed here.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { agentGitPathDir, agentGitProblem, gitBashPath, gitExePath } from '../server/agentGit.ts';
import { agentNodePathDir } from '../server/agentNode.ts';
import { pinnedAgy, pinnedGh, pinnedGitleaks, pinnedRust, pinnedShellcheck, pinnedUv, type PinnedToolParents } from './sharedCaches.ts';
import { featureFlags, TOOL_UNREAD, versionOf, type MachineBaseline, type ToolSource } from '../shared/machineBaseline.ts';
import { pythonExe } from './benchQueue.ts';
import { execFileOffThread } from '../server/spawnThread.ts';
import { perProject } from '../server/projectRun.ts';
import { startCheck } from '../server/startChecks.ts';
import { agentPythonDir, pinnedAgentPython, pinnedAgentPythonReady } from '../server/agentPython.ts';
import { trustedPython } from './evidenceGate.ts';
import { readHelperBaseline, readUnixHelpers, type EditorWhere } from './helperBaseline.ts';
import { installHasSsh, installHelpersOf } from './installSsh.ts';
import { bareEnv } from './maxEventsFence.ts';
import { readJson } from './selfUpdate.ts';
import { LOCAL, failureDetail, scriptCommand, stdinOf } from '../server/machineDeployWin.ts';

export type ProbeRun = (cmd: string, args: string[], o: { timeoutMs: number; env?: NodeJS.ProcessEnv }) => Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>;

/**
 * The claude its agents run: the daemon's configured one, else the Agent SDK's own binary for this OS (what the sessions
 * start, machine/daemon.ts), else `claude` on the PATH. w6603: a daemon with no `claude` on its task's PATH reported
 * "claude ?" though its agents ran the SDK's copy.
 */
export function agentClaude(configured: string | undefined, platform: NodeJS.Platform = process.platform, arch: string = process.arch, resolve: (id: string) => string = createRequire(import.meta.url).resolve): string {
  if (configured) return configured;
  try {
    const dir = path.dirname(resolve(`@anthropic-ai/claude-agent-sdk-${platform}-${arch}/package.json`));
    return path.join(dir, platform === 'win32' ? 'claude.exe' : 'claude');
  } catch {
    return 'claude';
  }
}

/**
 * w7004 step 5: the pinned claude, the Agent SDK's own binary for this OS (`@anthropic-ai/claude-agent-sdk-<os>-<arch>`),
 * which package-lock.json fixes by version and hash and the installer's and updater's `npm ci` place (PINNED_TOOLS claude;
 * a test keeps the pin equal to the SDK's claudeCodeVersion). The one when it is a file; else undefined, and `why` says
 * why. Never throws.
 */
export function pinnedClaude(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  d: { resolve?: (id: string) => string; isFile?: (p: string) => boolean; why?: (why: string) => void; musl?: boolean } = {},
): string | undefined {
  // w7004 step 7: on a musl Linux (Alpine) the SDK's `-musl` package, as the SDK's own picker does; the glibc build cannot
  // start there. Its glibc one is looked for after it, as before.
  const base = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
  const ids = platform === 'linux' && (d.musl ?? isMusl()) ? [`${base}-musl`, base] : [base];
  const resolve = d.resolve ?? createRequire(import.meta.url).resolve;
  let exe: string | undefined;
  for (const c of ids) {
    try {
      exe = path.join(path.dirname(resolve(`${c}/package.json`)), platform === 'win32' ? 'claude.exe' : 'claude');
      break;
    } catch {
      // the next one
    }
  }
  if (exe === undefined) {
    d.why?.(`no ${ids.join(' or ')} installed`);
    return undefined;
  }
  const isFile = d.isFile ?? ((p: string) => {
    try {
      return fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;
    } catch {
      return false;
    }
  });
  if (isFile(exe)) return exe;
  d.why?.(`no file at ${exe}`);
  return undefined;
}

/** The files an Agent SDK binary package holds beside its claude (its package.json `files`, and npm's own), none a command. */
const CLAUDE_PACKAGE_FILES = new Set(['package.json', 'readme.md', 'license.md', 'license']);

/**
 * w7462: the folder to put on the agents' PATH front (ahead of the profile's folders) so a plain `claude` in their shells (plugin scripts, `claude -p`) is
 * the pinned one, not the profile's self-updating copy (npm's or ~/.local/bin's). Only a folder that holds the pinned
 * claude and nothing a shell would run instead of another tool: its package's metadata (README.md, LICENSE.md,
 * package.json) is allowed, anything else leaves PATH as it was and `why` says what was there. Undefined, with `why`, when
 * there is no pinned claude or its folder cannot be read. Never throws.
 */
export function pinnedClaudePathDir(
  exe: string | undefined,
  platform: NodeJS.Platform = process.platform,
  d: { readdir?: (dir: string) => string[]; why?: (why: string) => void } = {},
): string | undefined {
  if (!exe) {
    d.why?.('no pinned claude');
    return undefined;
  }
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (!p.isAbsolute(exe)) {
    d.why?.(`the pinned claude ${exe} is not an absolute path`);
    return undefined;
  }
  const dir = p.dirname(exe);
  let names: string[];
  try {
    names = (d.readdir ?? ((x: string) => fs.readdirSync(x)))(dir);
  } catch (e) {
    d.why?.(`cannot read ${dir}: ${(e as Error).message}`);
    return undefined;
  }
  const own = p.basename(exe).toLowerCase();
  if (!names.some((n) => n.toLowerCase() === own)) {
    d.why?.(`no ${p.basename(exe)} in ${dir}`);
    return undefined;
  }
  const others = names.filter((n) => n.toLowerCase() !== own && !CLAUDE_PACKAGE_FILES.has(n.toLowerCase()));
  if (others.length) {
    d.why?.(`${dir} also holds ${others.join(', ')}, which would shadow the agents' own`);
    return undefined;
  }
  return dir;
}

let cachedMusl: boolean | undefined;

/**
 * A Linux whose C library is musl, not glibc (cached once per process).
 * Reads `/proc/self/maps` with a `/lib/ld-musl-*.so.1` fallback instead of `process.report.getReport()`,
 * which enumerates network handles and runs reverse DNS synchronously on the event loop (w10281).
 */
export function isMusl(opts?: {
  platform?: NodeJS.Platform;
  readFile?: (p: string, enc: BufferEncoding) => string;
  readdir?: (p: string) => string[];
}): boolean {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'linux') return false;
  const custom = opts?.platform !== undefined || opts?.readFile !== undefined || opts?.readdir !== undefined;
  if (!custom && cachedMusl !== undefined) return cachedMusl;
  const readFile = opts?.readFile ?? ((p: string, enc: BufferEncoding) => fs.readFileSync(p, enc));
  const readdir = opts?.readdir ?? ((p: string) => fs.readdirSync(p));
  let musl = false;
  let decided = false;
  try {
    const maps = readFile('/proc/self/maps', 'utf8');
    if (/(?:^|\/)(?:ld-musl-|libc\.musl-)/m.test(maps)) {
      musl = true;
      decided = true;
    } else if (/(?:^|\/)(?:ld-linux-|libc\.so(?:\.\d+)?\b|libc-\d)/m.test(maps)) {
      musl = false;
      decided = true;
    }
  } catch {
    // fall through to /lib loader check
  }
  if (!decided) {
    try {
      musl = readdir('/lib').some((name) => /^ld-musl-.*\.so\.1$/.test(name));
    } catch {
      musl = false;
    }
  }
  if (!custom) cachedMusl = musl;
  return musl;
}

/** The baseline's git and bash when the agents' own Git is not the one installed there (w11612, server/agentGit.ts agentGitProblem). */
export const AGENT_GIT_REFUSED = 'refused (not the installed one)';
/** A Windows machine whose workers are Low, where the daemon has no Low node to start their Git with (w11616). */
export const AGENT_GIT_NO_NODE = 'not checked (no Low node)';

/** The baseline's python when the daemon has no trusted one and only a Microsoft Store alias was found (w6899). */
export const STORE_ALIAS_ONLY = 'missing (only the Microsoft Store alias)';

/**
 * The programs probed for each tool: [command, args]. On Windows the agents' own node and git (tools/) when installed.
 * With the daemon's folder (appDir), python is the one the daemon runs its trusted scripts with (evidenceGate.ts
 * trustedPython: its own pinned copy, else a python on a PATH with no worker-writable folder), and when there is none the
 * command is empty and its value says why: 'missing', or STORE_ALIAS_ONLY (w6899: LothLaptop's daemon had only that).
 */
export function toolCommands(o: PinnedToolParents & { root?: string; appDir?: string; claude?: string; agentPython?: string | null; rust?: { rustc: string; cargo: string } | null; node?: string | null; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; exists?: (p: string) => boolean; gitProblem?: (dir: string) => string | undefined }): Record<string, [string, string[]]> {
  const platform = o.platform ?? process.platform;
  const exists = o.exists ?? fs.existsSync;
  const parents = parentsOf(o);
  const nodeDir = agentNodePathDir(o.root, platform, exists, o.parentRoot);
  const rust = o.rust !== undefined ? (o.rust ?? undefined) : o.root || o.appDir ? pinnedRust(o.root, o.appDir ?? '', platform, { ...parents, isFile: (p) => exists(p) }) : undefined;
  const gitDir = agentGitPathDir(o.root, platform, exists, o.parentRoot);
  // A test's `exists` names files that are not there to be read.
  const gitProblem = o.gitProblem ?? (o.exists ? () => undefined : agentGitProblem);
  const agentGit = (exe: (dir: string) => string, name: string): [string, string[]] => (!gitDir ? [name, ['--version']] : gitProblem(gitDir) ? ['', [AGENT_GIT_REFUSED]] : [exe(gitDir), ['--version']]);
  return {
    // w7004: on Mac and Linux, the installer's pinned node once the daemon found it (o.node, its decision: the file, or null
    // for none; pinnedPosixNode), the one it puts first on the agents' PATH; else PATH's, as before.
    agentNode: [nodeDir ? path.join(nodeDir, 'node.exe') : (platform !== 'win32' && o.node) || 'node', ['--version']],
    claude: [agentClaude(o.claude, platform), ['--version']],
    git: agentGit(gitExePath, 'git'),
    bash: agentGit(gitBashPath, 'bash'),
    // w7004 step 4: the pinned gh agents and the daemon run, once it is placed (sharedCaches.ts pinnedGh), else PATH's.
    gh: [(o.root || o.appDir ? pinnedGh(o.root, o.appDir ?? '', platform, { ...parents, isFile: (p) => exists(p) }) : undefined) ?? 'gh', ['--version']],
    // w8014: the pinned Antigravity CLI agents run, once it is placed (sharedCaches.ts pinnedAgy), else PATH's.
    agy: [(o.root || o.appDir ? pinnedAgy(o.root, o.appDir ?? '', platform, { ...parents, isFile: (p) => exists(p) }) : undefined) ?? 'agy', ['--version']],
    // w8987: the pinned ShellCheck and gitleaks agents run (`npm run prepush`), once placed (sharedCaches.ts pinnedShellcheck, pinnedGitleaks), else PATH's.
    shellcheck: [(o.root || o.appDir ? pinnedShellcheck(o.root, o.appDir ?? '', platform, { ...parents, isFile: (p) => exists(p) }) : undefined) ?? 'shellcheck', ['--version']],
    gitleaks: [(o.root || o.appDir ? pinnedGitleaks(o.root, o.appDir ?? '', platform, { ...parents, isFile: (p) => exists(p) }) : undefined) ?? 'gitleaks', ['--version']],
    python: o.appDir ? daemonPythonCommand(o.appDir, o.root, platform, o.env ?? process.env, o.exists) : [pythonExe(o.env ?? process.env, platform), ['--version']],
    // w7004 step 6: the python agents run, the pinned one once it is placed (server/agentPython.ts pinnedAgentPython), else
    // PATH's by its absolute path; a Microsoft Store alias is never run (it opens the Store), and its value says so.
    // The daemon passes its once-per-start decision (agentPython: its folder, or null for none), so a probe never hashes
    // the Windows copy's whole tree on the event loop again (w7110 review); without it, the stamp is checked here.
    agentPython: agentPythonCommand(o.root, o.appDir, platform, o.env ?? process.env, exists, o.agentPython, parents),
    // w7004 step 3b: the pinned uv agents and the daemon run, once its stamp checks (sharedCaches.ts pinnedUv), else PATH's.
    uv: [(o.root || o.appDir ? pinnedUv(o.root, o.appDir ?? '', platform, { ...parents, isFile: (p) => exists(p) })?.uv : undefined) ?? 'uv', ['--version']],
    // w7004: the rustc and cargo of the pinned Rust toolchain once it is placed (sharedCaches.ts pinnedRust), else PATH's.
    // The daemon passes its decision (rust: the two files, or null for none), so a probe never hashes the Windows copy's
    // whole tree (about 600 MB) on the event loop; without it, the stamp is checked here.
    rustc: [rust?.rustc ?? 'rustc', ['--version']],
    cargo: [rust?.cargo ?? 'cargo', ['--version']],
  };
}

/** Only the main install's folders of what was asked (w11595): a project's daemon names them, any other has none. */
const parentsOf = (o: PinnedToolParents): PinnedToolParents => ({ ...(o.parentRoot ? { parentRoot: o.parentRoot } : {}), ...(o.parentAppDir ? { parentAppDir: o.parentAppDir } : {}) });

type ToolsAsked = Parameters<typeof toolCommands>[0];
/** toolCommands, and the file each command runs. */
export function probeTools(o: ToolsAsked): { cmds: Record<string, [string, string[]]>; files: Record<string, string | undefined> } {
  const cmds = toolCommands(o);
  return { cmds, files: Object.fromEntries(Object.entries(cmds).map(([name, [cmd]]) => [name, resolveTool(cmd, o.env ?? process.env, o.platform, o.exists)])) };
}

function agentPythonCommand(root: string | undefined, appDir: string | undefined, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, exists: (p: string) => boolean, decided?: string | null, parents: PinnedToolParents = {}): [string, string[]] {
  // w11610: Windows' stamp check reads the real disk, so it is asked only for a python `exists` reports, as the rest of this probe.
  const ready = (r: string) => (exists(path.join(agentPythonDir(r), 'python.exe')) ? pinnedAgentPythonReady(r) : { ok: false, why: 'none there' });
  const dir = decided !== undefined ? (decided ?? undefined) : root || appDir ? pinnedAgentPython(root, appDir ?? '', platform, { ...parents, ready, isFile: (p) => exists(p) }) : undefined;
  if (dir) return [platform === 'win32' ? path.win32.join(dir, 'python.exe') : path.posix.join(dir, 'python3'), ['--version']];
  const found = resolveTool(pythonExe(env, platform), env, platform, exists);
  if (!found) return ['', ['missing']];
  return platform === 'win32' && /[\\/]Microsoft[\\/]WindowsApps[\\/]/i.test(found) ? ['', [STORE_ALIAS_ONLY]] : [found, ['--version']];
}

function daemonPythonCommand(appDir: string, root: string | undefined, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, exists?: (p: string) => boolean): [string, string[]] {
  const t = trustedPython({ workerEnv: env, host: env, root, appDir, platform, ...(exists ? { exists } : {}) });
  if ('python' in t) return [t.python, ['--version']];
  return ['', [/Microsoft Store app execution alias/.test(t.error) ? STORE_ALIAS_ONLY : 'missing']];
}

/**
 * The file a command runs (w7004): itself when it is a path, else the first match on the PATH (on Windows with each
 * PATHEXT extension), else undefined.
 */
export function resolveTool(cmd: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): string | undefined {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (!cmd) return undefined;
  if (p.isAbsolute(cmd)) return cmd;
  const exts = platform === 'win32' ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())] : [''];
  for (const dir of (env.PATH ?? env.Path ?? '').split(p.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = p.join(dir, `${cmd}${ext}`);
      if ((platform !== 'win32' || ext) && exists(f)) return f;
    }
  }
  return undefined;
}

/**
 * Where a tool's file is (w7004): 'ffw' under the root or the daemon's folder (or the main install's, for a project's daemon, w11595), 'profile' under the user's home (the root
 * is looked at first: a Mac's root is inside the home), else 'system'.
 */
export function toolSource(file: string, o: PinnedToolParents & { root?: string; appDir?: string; home?: string; platform?: NodeJS.Platform }): ToolSource {
  const win = (o.platform ?? process.platform) === 'win32';
  const p = win ? path.win32 : path.posix;
  const norm = (x: string) => {
    const r = p.resolve(x);
    return win ? r.toLowerCase() : r;
  };
  const f = norm(file);
  const under = (dir: string | undefined) => !!dir && (f === norm(dir) || f.startsWith(norm(dir) + p.sep));
  if (under(o.root) || under(o.appDir) || under(o.parentRoot) || under(o.parentAppDir)) return 'ffw';
  if (under(o.home)) return 'profile';
  return 'system';
}

/**
 * A local PowerShell script's output; throws when it fails (the helper baseline's read, 60 s). On the spawn thread (w11127):
 * ending one that ran past its time held BEAST's daemon for 12 s.
 */
function localPs(script: string): Promise<string> {
  const [cmd, args] = scriptCommand(LOCAL);
  return new Promise((resolve, reject) => {
    execFileOffThread(cmd, args, { input: stdinOf(script), timeout: 60_000, windowsHide: true, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout.replace(/\r\n/g, '\n'));
      reject(new Error(failureDetail({ code: typeof err.code === 'number' ? err.code : -1, stdout, stderr: stderr || err.message, timedOut: err.killed === true })));
    });
  });
}

/**
 * The install.* flags (w6913): on Windows the helper baseline as the machine has it (machine/helperBaseline.ts: the
 * firewall rules, the slot config, the portal's key where an sshd runs), read unelevated; elsewhere root.json's record
 * (installHelpersOf). Empty without a readable root.json.
 */
export async function installFlags(root: string | undefined, platform: NodeJS.Platform, ps: (script: string) => Promise<string>, env?: NodeJS.ProcessEnv, where?: EditorWhere): Promise<Record<string, string>> {
  // On the tool-check thread (w11807): the baseline is read again on a timer.
  const { m, helpers, ssh } = await startCheck('tools', 'installLook', root);
  if (!root || (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux')) return helpers;
  if (!m || typeof m.slots !== 'number') return platform === 'win32' ? {} : helpers;
  // A Mac or Linux PC (w6913, "run the same check on Mac and Linux"): its slot config and the portal's key, read itself.
  if (platform !== 'win32') return readUnixHelpers({ root, pairs: m.slots, platform });
  return readHelperBaseline({ root, pairs: m.slots, key: ssh === true, ps, platform, ...(typeof m.firewallSuffix === 'string' && m.firewallSuffix ? { suffix: m.firewallSuffix } : {}), ...(env ? { env } : {}), ...(where ? { where } : {}) });
}

/** What installFlags reads of an install's root.json. */
export function installLook(root: string | undefined) {
  return {
    m: root ? readJson<{ slots?: unknown; firewallSuffix?: unknown }>(path.join(root, 'root.json')) : undefined,
    helpers: installHelpersOf(root),
    ssh: root ? installHasSsh(root) : undefined,
  };
}

/** The helper read in flight (one at a time) and the last one that finished, for a hello that could not wait for it. */
const helperRead = perProject<Promise<Record<string, string>>>();
const lastHelpers = perProject<Record<string, string>>();

/** The flag a hello carries when its helper read had not finished and none had before: shown, never taken as ok. */
export const HELPERS_PENDING = { 'install.helpers': 'pending' } as const;

/**
 * The install.* flags without holding up the hello (w6913 review): waits at most `waitMs` for the read (a cold
 * Windows Firewall read can take seconds, up to its 60 s cap), else answers the last finished read, or HELPERS_PENDING
 * when none has finished, and lets this one finish in the background (the daemon then keeps no probe cache, so the next
 * hello carries it). Never throws.
 */
export async function helperFlagsFor(read: () => Promise<Record<string, string>>, waitMs: number): Promise<Record<string, string>> {
  const run = (helperRead.now ??= read()
    .catch(() => ({}) as Record<string, string>)
    .then((r) => ((lastHelpers.now = r), r))
    .finally(() => (helperRead.now = undefined)));
  let cancel = () => {};
  const late = new Promise<undefined>((res) => {
    const t = setTimeout(() => res(undefined), waitMs);
    cancel = () => clearTimeout(t);
  });
  const got = await Promise.race([run, late]);
  cancel();
  return got ?? lastHelpers.now ?? { ...HELPERS_PENDING };
}

/** w7093: the helper read still running after a hello answered without it (late, pending or the last read's), else undefined. */
export function helperReadInFlight(): Promise<Record<string, string>> | undefined {
  return helperRead.now;
}

/** For tests: forget the helper read in flight and the last one. */
export function resetHelperFlags(): void {
  helperRead.now = undefined;
  lastHelpers.now = undefined;
}

/** w8386: the daemon's own Unity locations (unity_editor_root, unity_path), whose editors the install's rules must cover. */
function cfgUnity(cfg: Record<string, unknown>): EditorWhere {
  const s = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const editorRoot = s(cfg.unityEditorRoot), unityPath = s(cfg.unityPath);
  return { ...(editorRoot ? { editorRoot } : {}), ...(unityPath ? { unityPath } : {}) };
}

/** w11616: how the daemon starts a program of the agents' Git (its argv), or undefined where it may not. */
export type AgentGitStart = (argv: string[]) => string[] | undefined;

/** Runs each tool's --version (in parallel, 15 s each) and reads the daemon's feature keys and the install's helpers. */
export async function probeBaseline(o: PinnedToolParents & { run: ProbeRun; agentGitStart?: AgentGitStart; cfg: Record<string, unknown>; root?: string; appDir?: string; home?: string; claude?: string; agentPython?: string | null; rust?: { rustc: string; cargo: string } | null; node?: string | null; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; exists?: (p: string) => boolean; ps?: (script: string) => Promise<string>; helperWaitMs?: number; daemonExe?: string; helpers?: Record<string, string> }): Promise<MachineBaseline> {
  // w11127: the stamp and link checks of the pinned tools run on a thread; a test's `exists` cannot go there.
  const { root, appDir, claude, agentPython, rust, node, env } = o;
  const { cmds, files } = o.exists ? probeTools(o) : await startCheck('soon', 'probeTools', { root, appDir, ...parentsOf(o), claude, agentPython, rust, node, env: env && { ...env }, platform: o.platform });
  // w7093 review: `helpers`, a helper read already finished (the late one a hello went without), is taken as it is, not read again.
  const helpers = o.helpers ? Promise.resolve(o.helpers) : helperFlagsFor(() => installFlags(o.root, o.platform ?? process.platform, o.ps ?? localPs, o.env, cfgUnity(o.cfg)), o.helperWaitMs ?? 15_000);
  const entries = await Promise.all(
    Object.entries(cmds).map(async ([name, [cmd, args]]) => {
      // No command: the tool is known missing without running anything, and its one argument says how (daemonPythonCommand).
      if (!cmd) return [name, args[0] ?? 'missing'] as const;
      // w11555, w11612: the agents' own Git is theirs to write, so its git and bash get none of this daemon's tokens.
      const bare = (name === 'git' || name === 'bash') && path.win32.isAbsolute(cmd) ? { env: bareEnv() } : {};
      // w11616: and they start as `agentGitStart` says, so never above the workers' own level.
      const start = bare.env && o.agentGitStart ? o.agentGitStart([cmd, ...args]) : [cmd, ...args];
      if (!start) return [name, AGENT_GIT_NO_NODE] as const;
      const r: Awaited<ReturnType<ProbeRun>> = await o.run(start[0], start.slice(1), { timeoutMs: 15000, ...bare }).catch((e: Error) => ({ code: -1, stdout: '', stderr: e.message }));
      if (r.timedOut) return [name, TOOL_UNREAD] as const;
      if (r.code === 0) return [name, versionOf(`${r.stdout}\n${r.stderr}`)] as const;
      const why = `${r.stderr || r.stdout}`.trim().split(/\r?\n/)[0] ?? '';
      return [name, /ENOENT|not found|not recognized/i.test(why) || (r.code === -1 && !why) ? 'missing' : `failed (exit ${r.code})`] as const;
    }),
  );
  // w7004: where each tool that ran is, as `<tool>.from` (shared/machineBaseline.ts pinnedToolsLine).
  const platform = o.platform ?? process.platform;
  const where = (file: string | undefined) => (file ? toolSource(file, { root: o.root, appDir: o.appDir, ...parentsOf(o), home: o.home, platform }) : undefined);
  const froms = Object.entries(files).flatMap(([name, file]) => {
    const from = where(file);
    return from ? [[`${name}.from`, from] as const] : [];
  });
  const daemonFrom = where(o.daemonExe ?? process.execPath);
  return { tools: { daemonNode: versionOf(process.version), ...(daemonFrom ? { 'daemonNode.from': daemonFrom } : {}), ...Object.fromEntries(entries), ...Object.fromEntries(froms) }, flags: { ...featureFlags(o.cfg, { root: o.root, home: o.home }), ...(await helpers) } };
}

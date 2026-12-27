// Claude Code CLI + Agent SDK smoke session health check (w10137): verifies the CLI binary runs (`--version`) and
// completes a minimal 1-turn non-persistent SDK session reporting a resolved model id (e.g. claude-sonnet-5-6).
// Used both before bumping the SDK in ClaudeSdkUpdater (isolated staging dir) and after updating worker machines in
// MachineRollout (lothdesktop canary first, with automatic rollback on failure).

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { query as defaultQuery, type Options, type Query } from '@anthropic-ai/claude-agent-sdk';
import { run as runProc, type RunOptions, type RunResult } from './proc.ts';
import { tokenPipeOptions } from './tokenPipe.ts';

/** Default model alias for smoke sessions (w10137: always an alias, never a hardcoded model version id). */
export const CLAUDE_SMOKE_MODEL_DEFAULT = 'sonnet';

/** Default time limit of a smoke session's first try (ms). */
export const CLAUDE_SMOKE_TIMEOUT_MS = 60_000;

/**
 * How long each try of `claude --version` may take (ms, w11146). It was one try of 15 s: on 2026-12-24 BEAST's check failed
 * 17 s after its update job ended (very likely that limit: the program and the computer were fine), and it was recorded as a
 * failed update. The first run of a new ~200 MB program is read from disk and scanned by the virus scanner, beside whatever
 * else the computer does. Only a time-out is tried again: a program that is missing, corrupt or exits non-zero fails at once.
 */
export const CLAUDE_VERSION_TRIES_MS: readonly number[] = [30_000, 60_000];

/** The most the version check takes. */
const CLAUDE_VERSION_BUDGET_MS = CLAUDE_VERSION_TRIES_MS.reduce((a, b) => a + b, 0);

/**
 * The limits of the session's tries, as multiples of its `timeoutMs` (w11146). One try of 70 s put BEAST back to its older code
 * on 2026-12-24 (22:03Z): the session had started and named its model, its disks were 100% busy, and no answer came in time.
 * Only a time-out is tried again: a session that answers with an error, or ends by itself, fails at once.
 */
const CLAUDE_SESSION_TRIES: readonly number[] = [1, 2];

/** The most a whole smoke check takes when its session is given `sessionMs` (who waits for one: machines.ts smokeClaude). */
export function claudeSmokeBudgetMs(sessionMs: number): number {
  return CLAUDE_VERSION_BUDGET_MS + CLAUDE_SESSION_TRIES.reduce((a, b) => a + b, 0) * sessionMs;
}

export interface ClaudeSmokeResult {
  ok: boolean;
  cliVersion?: string;
  sdkVersion?: string;
  modelId?: string;
  error?: string;
  durationMs: number;
  /** Set when smoke check could not run due to missing credentials (never treated as a broken CLI). */
  skipped?: boolean;
}

export type SmokeQueryFn = (params: { prompt: string; options?: Options }) => Query;
export type SmokeVersionRunner = (cmd: string, args: string[], opts: RunOptions) => Promise<RunResult>;

export interface ClaudeSmokeOptions {
  /** Path to the `claude` / `claude.exe` binary to test. Defaults to the SDK's own platform binary under `rootDir`. */
  claudeExecutable?: string;
  /** Model alias to pass to the smoke session (default: `'sonnet'`). */
  model?: string;
  /** Extra environment variables (e.g. `CLAUDE_CODE_OAUTH_TOKEN`). `DISABLE_AUTOUPDATER=1` is always forced. */
  env?: Record<string, string | undefined>;
  /** Working directory for the smoke session (default: `rootDir`). */
  cwd?: string;
  /** Root directory containing `node_modules/@anthropic-ai/claude-agent-sdk` (defaults to this repo's root). */
  rootDir?: string;
  /** Explicit path to an isolated staging SDK's `sdk.mjs` to dynamically import instead of the running process's SDK. */
  sdkModulePath?: string;
  /** Time limit of the session's first try in ms (default: 60s); one that times out gets a second, longer one (CLAUDE_SESSION_TRIES). */
  timeoutMs?: number;
  /** The time limit of each try of `claude --version` (tests; default CLAUDE_VERSION_TRIES_MS). */
  versionTriesMs?: readonly number[];
  /** Injectable query function for tests. */
  queryFn?: SmokeQueryFn;
  /** Injectable version command runner for tests. */
  runVersion?: SmokeVersionRunner;
  /** Injectable clock for tests. */
  now?: () => number;
}

const DEFAULT_ROOT = path.resolve(import.meta.dirname, '..');

/** Parse a semver `X.Y.Z` from `claude --version` output (e.g. `"2.1.355 (Claude Code)"`). */
export function parseClaudeVersion(output: string): string | undefined {
  const m = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(output);
  return m?.[1];
}

/** Read the installed `@anthropic-ai/claude-agent-sdk` package version under `rootDir` (never throws). */
export function installedSdkVersion(rootDir: string = DEFAULT_ROOT): string | undefined {
  try {
    const raw = fs.readFileSync(path.join(rootDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'), 'utf8');
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The first line a program printed itself: run() puts Node's own "Command failed: ..." where a program printed no error. */
function programSaid(r: RunResult): string {
  const line = (s: string) => s.trim().split(/\r?\n/)[0].slice(0, 300);
  const err = line(r.stderr);
  return err && !err.startsWith('Command failed:') ? err : line(r.stdout);
}

let cachedLinuxMusl: boolean | undefined;

/**
 * Detect whether the running Linux host uses musl libc (cached once per process).
 * Reads `/proc/self/maps` (in-memory kernel procfs) with a `/lib/ld-musl-*.so.1` fallback,
 * avoiding `process.report.getReport()`, which enumerates network handles and runs reverse DNS
 * synchronously on the event loop (w10281: froze the portal for 149.9 s).
 */
export function isLinuxMusl(opts?: {
  platform?: NodeJS.Platform;
  readFile?: (p: string, enc: BufferEncoding) => string;
  readdir?: (p: string) => string[];
}): boolean {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'linux') return false;
  const custom = opts?.platform !== undefined || opts?.readFile !== undefined || opts?.readdir !== undefined;
  if (!custom && cachedLinuxMusl !== undefined) return cachedLinuxMusl;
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
  if (!custom) cachedLinuxMusl = musl;
  return musl;
}

/** Resolve the platform's `@anthropic-ai/claude-agent-sdk-<os>-<arch>` binary inside `rootDir/node_modules`. */
export function resolveSdkBinary(
  rootDir: string = DEFAULT_ROOT,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  opts?: { musl?: boolean },
): string | undefined {
  const base = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
  const musl = platform === 'linux' && (opts?.musl ?? (platform === process.platform ? isLinuxMusl() : false));
  const pkgs = musl ? [`${base}-musl`, base] : [base];
  const bin = platform === 'win32' ? 'claude.exe' : 'claude';
  for (const pkg of pkgs) {
    const exe = path.join(rootDir, 'node_modules', pkg, bin);
    try {
      if (fs.statSync(exe, { throwIfNoEntry: false })?.isFile()) return exe;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

/**
 * Run a Claude Code smoke session verifying that:
 * 1. The CLI binary starts and reports a semver version (`--version`).
 * 2. A minimal 1-turn non-persistent SDK session on the requested model alias starts and reports its resolved model id.
 */
export async function runClaudeSmoke(opts: ClaudeSmokeOptions = {}): Promise<ClaudeSmokeResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  const rootDir = opts.rootDir ?? DEFAULT_ROOT;
  const sdkVersion = installedSdkVersion(rootDir);
  const exe = opts.claudeExecutable ?? resolveSdkBinary(rootDir);
  const runVer = opts.runVersion ?? runProc;
  const env: Record<string, string | undefined> = { ...process.env, ...opts.env, DISABLE_AUTOUPDATER: '1' };

  if (!exe) {
    return {
      ok: false,
      ...(sdkVersion ? { sdkVersion } : {}),
      error: `Claude Code binary not found under ${rootDir}`,
      durationMs: Math.max(0, now() - started),
    };
  }

  let cliVersion: string | undefined;
  try {
    const tries = opts.versionTriesMs ?? CLAUDE_VERSION_TRIES_MS;
    let ver!: RunResult;
    let timedOutTries = 0;
    for (const timeoutMs of tries) {
      const t0 = now();
      ver = await runVer(exe, ['--version'], { timeoutMs, env });
      // One that ends itself with an exit code when it is stopped at the limit (a SIGTERM handler) timed out all the same.
      if (!ver.timedOut && (ver.code === 0 || now() - t0 < timeoutMs)) break;
      timedOutTries++;
    }
    const timedOut = timedOutTries === tries.length;
    if (timedOut || ver.code !== 0) {
      const said = programSaid(ver);
      return {
        ok: false,
        ...(sdkVersion ? { sdkVersion } : {}),
        error: timedOut
          ? `claude --version timed out after ${tries.map((ms) => `${Math.round(ms / 1000)} s`).join(', then after ')} (${said ? `it said: ${said}` : 'it printed nothing'})`
          : `claude --version failed (${said || `exit ${ver.code}`})`,
        durationMs: Math.max(0, now() - started),
      };
    }
    cliVersion = parseClaudeVersion(`${ver.stdout}\n${ver.stderr}`);
    if (!cliVersion) {
      return {
        ok: false,
        ...(sdkVersion ? { sdkVersion } : {}),
        error: `claude --version returned no semver (${(ver.stdout || ver.stderr).trim().slice(0, 120)})`,
        durationMs: Math.max(0, now() - started),
      };
    }
  } catch (e) {
    return {
      ok: false,
      ...(sdkVersion ? { sdkVersion } : {}),
      error: `claude --version threw: ${(e as Error).message}`,
      durationMs: Math.max(0, now() - started),
    };
  }

  let queryFn: SmokeQueryFn;
  try {
    if (opts.queryFn) {
      queryFn = opts.queryFn;
    } else if (opts.sdkModulePath) {
      const mod = (await import(pathToFileURL(opts.sdkModulePath).href)) as { query?: SmokeQueryFn };
      if (typeof mod.query !== 'function') throw new Error(`staged SDK at ${opts.sdkModulePath} exports no query()`);
      queryFn = mod.query;
    } else {
      queryFn = defaultQuery;
    }
  } catch (e) {
    return {
      ok: false,
      cliVersion,
      ...(sdkVersion ? { sdkVersion } : {}),
      error: `failed to load Agent SDK: ${(e as Error).message}`,
      durationMs: Math.max(0, now() - started),
    };
  }

  const limits = CLAUDE_SESSION_TRIES.map((x) => x * (opts.timeoutMs ?? CLAUDE_SMOKE_TIMEOUT_MS));
  let modelId: string | undefined;
  let resultError: string | undefined;
  for (const [i, timeoutMs] of limits.entries()) {
    modelId = undefined;
    resultError = undefined;
    let answered = false;
    let timedOut = false;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, timeoutMs);
    timer.unref();
    try {
      const q = queryFn({
        prompt: 'Reply with OK',
        options: {
          model: opts.model ?? CLAUDE_SMOKE_MODEL_DEFAULT,
          cwd: opts.cwd ?? rootDir,
          settingSources: [],
          persistSession: false,
          maxTurns: 1,
          tools: [],
          abortController: abort,
          env,
          ...(opts.queryFn ? {} : tokenPipeOptions()),
          pathToClaudeCodeExecutable: exe,
        },
      });
      for await (const msg of q) {
        if (msg.type === 'system' && 'subtype' in msg && msg.subtype === 'init') {
          const m = (msg as { model?: unknown }).model;
          if (typeof m === 'string' && m.trim()) modelId = m.trim();
        } else if (msg.type === 'assistant') {
          const m = (msg as { message?: { model?: unknown } }).message?.model;
          if (typeof m === 'string' && m.trim()) modelId = m.trim();
        } else if (msg.type === 'result') {
          answered = true;
          if ('is_error' in msg && msg.is_error) {
            const errs = 'errors' in msg && Array.isArray(msg.errors) ? msg.errors.filter((x): x is string => typeof x === 'string') : [];
            const res = 'result' in msg && typeof msg.result === 'string' ? msg.result : '';
            resultError = errs.join('; ') || res || `session ended with ${msg.subtype}`;
          }
          break;
        }
      }
    } catch (e) {
      if (!timedOut && !modelId) resultError = (e as Error).message;
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
    // An answer, or any end of its own before the limit, is the verdict; only a session stopped at the limit is tried again.
    if (answered || !timedOut) break;
    resultError = `smoke session timed out after ${limits.slice(0, i + 1).map((ms) => `${Math.round(ms / 1000)} s`).join(', then after ')} (${modelId ? 'it had started, no answer came' : 'it never started'})`;
  }

  const durationMs = Math.max(0, now() - started);
  if (resultError) {
    return {
      ok: false,
      cliVersion,
      ...(sdkVersion ? { sdkVersion } : {}),
      ...(modelId ? { modelId } : {}),
      error: resultError,
      durationMs,
    };
  }
  if (!modelId) {
    return {
      ok: false,
      cliVersion,
      ...(sdkVersion ? { sdkVersion } : {}),
      error: 'smoke session finished without reporting a resolved model id',
      durationMs,
    };
  }
  return {
    ok: true,
    cliVersion,
    ...(sdkVersion ? { sdkVersion } : {}),
    modelId,
    durationMs,
  };
}

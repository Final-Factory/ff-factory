// Automatic @anthropic-ai/claude-agent-sdk updater (w10137): periodically checks npm for newer Claude Code SDK
// releases, installs candidates into an isolated staging directory, runs a 1-turn Claude Code smoke session
// (verifying CLI version and resolved model id) before touching `main`, skips and records known-bad versions, and
// files an automated update request when a new version passes smoke. Rollout to machines is then gated by
// MachineRollout's canary-first (`lothdesktop`) smoke check + automatic rollback.

import fs from 'node:fs';
import path from 'node:path';
import { readJsonDurable } from './durable.ts';
import { fileWrites } from './writeLane.ts';
import { installedSdkVersion, resolveSdkBinary, runClaudeSmoke, type ClaudeSmokeResult } from './claudeSmoke.ts';
import { run as runProc, type RunOptions, type RunResult } from './proc.ts';

export const CLAUDE_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
export const CLAUDE_SDK_REGISTRY_URL = `https://registry.npmjs.org/${CLAUDE_SDK_PACKAGE}/latest`;
export const CLAUDE_SDK_UPDATER_FILE = 'claude-sdk-updater.json';

export const CLAUDE_SDK_UPDATER_LIMITS = {
  /** Default interval between npm registry checks (6 hours). */
  checkMs: 6 * 3_600_000,
  /** Wait after portal boot before the first check (5 minutes). */
  firstDelayMs: 5 * 60_000,
  /** Timeout for fetching the npm registry metadata (30 seconds). */
  npmTimeoutMs: 30_000,
  /** Timeout for `npm install` in the isolated staging directory (5 minutes). */
  installTimeoutMs: 5 * 60_000,
  /** Timeout for the staged smoke session (60 seconds). */
  smokeTimeoutMs: 60_000,
  /** Maximum history entries retained in state. */
  history: 30,
};

/** Compare two semver `major.minor.patch` strings: -1 if a < b, 0 if equal, 1 if a > b. */
export function compareSemver(a: string, b: string): number {
  const parse = (s: string): [number, number, number] | undefined => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(s.trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

export interface RegistryLatest {
  version: string;
  claudeCodeVersion?: string;
}

/** Fetch the latest `@anthropic-ai/claude-agent-sdk` metadata from npm. */
export async function fetchLatestSdkVersion(
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = CLAUDE_SDK_UPDATER_LIMITS.npmTimeoutMs,
): Promise<RegistryLatest> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  timer.unref();
  try {
    const res = await fetchFn(CLAUDE_SDK_REGISTRY_URL, {
      headers: { accept: 'application/json' },
      signal: abort.signal,
    });
    if (!res.ok) throw new Error(`npm registry returned HTTP ${res.status}`);
    const body = (await res.json()) as { version?: unknown; claudeCodeVersion?: unknown };
    if (typeof body.version !== 'string' || !/^\d+\.\d+\.\d+/.test(body.version)) {
      throw new Error(`npm registry returned invalid version (${String(body.version)})`);
    }
    return {
      version: body.version.trim(),
      ...(typeof body.claudeCodeVersion === 'string' && body.claudeCodeVersion.trim() ? { claudeCodeVersion: body.claudeCodeVersion.trim() } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface ClaudeSdkUpdateEvent {
  at: string;
  action: 'up-to-date' | 'smoke-failed' | 'filed' | 'skipped-failed' | 'already-pending' | 'skipped-no-token' | 'error';
  current?: string;
  latest?: string;
  cliVersion?: string;
  modelId?: string;
  workId?: string;
  error?: string;
}

export interface ClaudeSdkUpdaterState {
  currentSdk?: string;
  lastGoodSdk?: string;
  lastCheckedAt?: string;
  pendingVersion?: { version: string; cliVersion?: string; modelId?: string; workId?: string; at: string };
  failedVersions: Record<string, { error: string; cliVersion?: string; at: string }>;
  history: ClaudeSdkUpdateEvent[];
}

export interface ClaudeSdkUpdaterDeps {
  dataDir: string;
  enabled: () => boolean;
  /** Interval override in ms (from config `claudeSdkAutoUpdate.checkHours`). */
  checkMs?: () => number;
  /** Currently installed `@anthropic-ai/claude-agent-sdk` version. Defaults to `installedSdkVersion()`. */
  currentSdk?: () => string | undefined;
  /** Fetch latest version from npm. Defaults to `fetchLatestSdkVersion()`. */
  fetchLatest?: () => Promise<RegistryLatest>;
  /** Obtain a Claude OAuth token from the Vault for the isolated staging smoke session (undefined = skip). */
  claudeToken: () => string | undefined;
  /** Stage and smoke-test a candidate SDK version in an isolated directory. Defaults to real `npm install` + `runClaudeSmoke`. */
  stageAndSmoke?: (version: string, token: string) => Promise<ClaudeSmokeResult>;
  /** File a ledger request to bump `@anthropic-ai/claude-agent-sdk` to the smoke-verified version. Returns request id (e.g. `w10200`). */
  fileUpdate: (info: { version: string; current: string; cliVersion?: string; modelId?: string }) => Promise<string | undefined> | string | undefined;
  /** Notify the dispatcher / log channel on smoke failure or filed update. */
  tell?: (text: string) => void;
  now?: () => number;
  log?: (line: string) => void;
  limits?: Partial<typeof CLAUDE_SDK_UPDATER_LIMITS>;
}

/** Default staging smoke test: installs `@anthropic-ai/claude-agent-sdk@<version>` in an isolated dir and runs `runClaudeSmoke`. */
export async function stageAndSmokeSdk(
  dataDir: string,
  version: string,
  token: string,
  opts: {
    run?: (cmd: string, args: string[], o: RunOptions) => Promise<RunResult>;
    smoke?: typeof runClaudeSmoke;
    installTimeoutMs?: number;
    smokeTimeoutMs?: number;
  } = {},
): Promise<ClaudeSmokeResult> {
  const stagingRoot = path.join(dataDir, 'claude-sdk-staging');
  const stageDir = path.join(stagingRoot, `${version.replace(/[^0-9A-Za-z.-]/g, '_')}-${Date.now()}`);
  const run = opts.run ?? runProc;
  const smoke = opts.smoke ?? runClaudeSmoke;
  await fs.promises.mkdir(stageDir, { recursive: true });
  try {
    await fs.promises.writeFile(path.join(stageDir, 'package.json'), JSON.stringify({ name: 'fff-claude-sdk-staging', private: true }, null, 2));
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const install = await run(
      npmCmd,
      ['install', '--no-audit', '--no-fund', '--loglevel=error', `${CLAUDE_SDK_PACKAGE}@${version}`],
      { cwd: stageDir, timeoutMs: opts.installTimeoutMs ?? CLAUDE_SDK_UPDATER_LIMITS.installTimeoutMs },
    );
    if (install.code !== 0) {
      const detail = (install.stderr || install.stdout).trim().split(/\r?\n/)[0] || `exit ${install.code}`;
      return { ok: false, error: `staging npm install ${CLAUDE_SDK_PACKAGE}@${version} failed (${detail})`, durationMs: 0 };
    }
    const exe = resolveSdkBinary(stageDir);
    const sdkModulePath = path.join(stageDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs');
    return await smoke({
      claudeExecutable: exe,
      rootDir: stageDir,
      sdkModulePath,
      cwd: stageDir,
      env: { CLAUDE_CODE_OAUTH_TOKEN: token },
      timeoutMs: opts.smokeTimeoutMs ?? CLAUDE_SDK_UPDATER_LIMITS.smokeTimeoutMs,
    });
  } finally {
    try {
      await fs.promises.rm(stageDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // best-effort cleanup
    }
  }
}

export class ClaudeSdkUpdater {
  private readonly d: ClaudeSdkUpdaterDeps;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly lim: typeof CLAUDE_SDK_UPDATER_LIMITS;
  private readonly file: string;
  state: ClaudeSdkUpdaterState = { failedVersions: {}, history: [] };
  private busy = false;
  private timer?: NodeJS.Timeout;
  private firstTimer?: NodeJS.Timeout;

  constructor(d: ClaudeSdkUpdaterDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.log = d.log ?? ((line) => console.log(`claude sdk updater: ${line}`));
    this.lim = { ...CLAUDE_SDK_UPDATER_LIMITS, ...d.limits };
    this.file = path.join(d.dataDir, CLAUDE_SDK_UPDATER_FILE);
    this.load();
  }

  private load(): void {
    const saved = readJsonDurable<ClaudeSdkUpdaterState>(this.file);
    if (saved && typeof saved === 'object') {
      this.state = {
        ...saved,
        failedVersions: saved.failedVersions && typeof saved.failedVersions === 'object' ? saved.failedVersions : {},
        history: Array.isArray(saved.history) ? saved.history.slice(-this.lim.history) : [],
      };
    }
  }

  private save(): Promise<void> {
    return fileWrites.writeJson(this.file, this.state, {}).catch((e: Error) => {
      this.log(`could not save state: ${e.message}`);
    });
  }

  private record(ev: ClaudeSdkUpdateEvent): Promise<void> {
    this.state.history.push(ev);
    if (this.state.history.length > this.lim.history) {
      this.state.history = this.state.history.slice(-this.lim.history);
    }
    return this.save();
  }

  start(): this {
    if (this.timer || this.firstTimer) return this;
    const interval = Math.max(60_000, this.d.checkMs?.() ?? this.lim.checkMs);
    this.firstTimer = setTimeout(() => {
      this.firstTimer = undefined;
      void this.checkOnce();
      this.timer = setInterval(() => void this.checkOnce(), interval);
      this.timer.unref();
    }, this.lim.firstDelayMs);
    this.firstTimer.unref();
    return this;
  }

  stop(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.timer) clearInterval(this.timer);
    this.firstTimer = undefined;
    this.timer = undefined;
  }

  async checkOnce(): Promise<ClaudeSdkUpdateEvent> {
    const at = new Date(this.now()).toISOString();
    if (this.busy) return { at, action: 'up-to-date', current: this.state.currentSdk };
    if (!this.d.enabled()) return { at, action: 'up-to-date', current: this.state.currentSdk };
    this.busy = true;
    try {
      const current = (this.d.currentSdk ?? installedSdkVersion)();
      if (!current) {
        const ev: ClaudeSdkUpdateEvent = { at, action: 'error', error: 'could not determine installed @anthropic-ai/claude-agent-sdk version' };
        this.record(ev);
        return ev;
      }
      this.state.currentSdk = current;
      this.state.lastCheckedAt = at;
      if (this.state.pendingVersion && compareSemver(this.state.pendingVersion.version, current) <= 0) {
        this.state.lastGoodSdk = current;
        delete this.state.pendingVersion;
      } else if (!this.state.lastGoodSdk) {
        this.state.lastGoodSdk = current;
      }

      const latest = await (this.d.fetchLatest ?? (() => fetchLatestSdkVersion(fetch, this.lim.npmTimeoutMs)))();
      if (compareSemver(latest.version, current) <= 0) {
        const ev: ClaudeSdkUpdateEvent = { at, action: 'up-to-date', current, latest: latest.version };
        this.save();
        return ev;
      }

      const priorFail = this.state.failedVersions[latest.version];
      if (priorFail) {
        const ev: ClaudeSdkUpdateEvent = { at, action: 'skipped-failed', current, latest: latest.version, error: priorFail.error };
        this.save();
        return ev;
      }

      if (this.state.pendingVersion?.version === latest.version) {
        const ev: ClaudeSdkUpdateEvent = { at, action: 'already-pending', current, latest: latest.version, workId: this.state.pendingVersion.workId };
        this.save();
        return ev;
      }

      const token = this.d.claudeToken();
      if (!token) {
        const ev: ClaudeSdkUpdateEvent = { at, action: 'skipped-no-token', current, latest: latest.version };
        this.log(`found ${CLAUDE_SDK_PACKAGE}@${latest.version} (current ${current}), but no Vault Claude token is available to run the staging smoke check`);
        this.record(ev);
        return ev;
      }

      this.log(`found newer ${CLAUDE_SDK_PACKAGE}@${latest.version} (current ${current}); running isolated staging smoke check...`);
      const smoke = await (this.d.stageAndSmoke
        ? this.d.stageAndSmoke(latest.version, token)
        : stageAndSmokeSdk(this.d.dataDir, latest.version, token, {
            installTimeoutMs: this.lim.installTimeoutMs,
            smokeTimeoutMs: this.lim.smokeTimeoutMs,
          }));

      if (!smoke.ok) {
        const error = smoke.error ?? 'staging smoke check failed';
        this.state.failedVersions[latest.version] = { error, ...(smoke.cliVersion ? { cliVersion: smoke.cliVersion } : {}), at };
        const ev: ClaudeSdkUpdateEvent = { at, action: 'smoke-failed', current, latest: latest.version, ...(smoke.cliVersion ? { cliVersion: smoke.cliVersion } : {}), error };
        await this.record(ev);
        const msg = `[claude sdk auto-update] ${CLAUDE_SDK_PACKAGE}@${latest.version} FAILED isolated staging smoke check (${error}); skipped — staying on ${current}.`;
        this.log(msg);
        this.d.tell?.(msg);
        return ev;
      }

      const workId = await this.d.fileUpdate({
        version: latest.version,
        current,
        ...(smoke.cliVersion ? { cliVersion: smoke.cliVersion } : {}),
        ...(smoke.modelId ? { modelId: smoke.modelId } : {}),
      });
      this.state.pendingVersion = {
        version: latest.version,
        ...(smoke.cliVersion ? { cliVersion: smoke.cliVersion } : {}),
        ...(smoke.modelId ? { modelId: smoke.modelId } : {}),
        ...(workId ? { workId } : {}),
        at,
      };
      const ev: ClaudeSdkUpdateEvent = {
        at,
        action: 'filed',
        current,
        latest: latest.version,
        ...(smoke.cliVersion ? { cliVersion: smoke.cliVersion } : {}),
        ...(smoke.modelId ? { modelId: smoke.modelId } : {}),
        ...(workId ? { workId } : {}),
      };
      await this.record(ev);
      const msg = `[claude sdk auto-update] ${CLAUDE_SDK_PACKAGE}@${latest.version} (CLI ${smoke.cliVersion ?? '?'}, model ${smoke.modelId ?? '?'}) passed staging smoke check; filed ${workId ?? 'update request'} to bump from ${current} and roll out via lothdesktop canary.`;
      this.log(msg);
      this.d.tell?.(msg);
      return ev;
    } catch (e) {
      const error = (e as Error).message;
      const ev: ClaudeSdkUpdateEvent = { at, action: 'error', current: this.state.currentSdk, error };
      this.record(ev);
      this.log(`check failed: ${error}`);
      return ev;
    } finally {
      this.busy = false;
    }
  }
}

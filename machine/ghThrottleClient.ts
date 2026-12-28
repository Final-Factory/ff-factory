// w9813: a worker's gh commands take a lease from the portal's one GitHub throttle (server/ghThrottleHub.ts) before they run,
// through their machine's daemon (`gh/permit`, `gh/done` over machine/daemonRpc.ts), and give it back with what GitHub
// answered. The gh shim (machine/ghApp.ts) and ff-pr (machine/prFlow.ts) run every gh through withGhThrottle.
//
// It fails open: with no daemon to ask (a person's own shell, a portal from before w9813, the link down), gh runs as before.
// It never sends the token, only its fingerprint (the first 12 hex digits of its SHA-256, as the vault names tokens).
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { bareTestRun, rpcAvailable, rpcCall } from './daemonRpc.ts';
import { classifyGh, isGhLane, outcomeOf, type GhCall, type GhLane, type GhOutcome } from '../shared/ghThrottle.ts';

export const fingerprintOfToken = (token: string) => createHash('sha256').update(token).digest('hex').slice(0, 12);

/** The longest a worker's gh waits for its lease before it gives up with a rate-limit refusal (the Bash tool stops at 120 s). */
export const WORKER_MAX_WAIT_MS = 90_000;
/** A merge (ff-pr merge, gh pr merge) waits longer: it is what must go through. */
export const MERGE_MAX_WAIT_MS = 10 * 60_000;
/** Tries of a read (or a merge) GitHub refused for a rate limit, the first one included. */
export const WORKER_TRIES = 2;
/** The poll interval a watch command gets when it names none (gh run watch polls every 3 s by default: 20 calls a minute). */
export const WATCH_INTERVAL_S = 30;

export interface GhExecResult {
  code: number;
  stderr: string;
  /** The start of what it printed, when the caller kept it (ff-pr); the shim streams it straight through. */
  stdoutHead?: string;
}

export interface ThrottleDeps {
  permit: (body: Record<string, unknown>) => Promise<{ lease?: string; account?: string; waitMs?: number; why?: string }>;
  done: (body: Record<string, unknown>) => Promise<unknown>;
  /** GitHub's own budget, read when a call was refused (`gh api rate_limit` costs nothing), else undefined. */
  rateLimit: () => GhOutcome | undefined;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  say: (line: string) => void;
}

export function realThrottleDeps(env: NodeJS.ProcessEnv, gh: string | undefined): ThrottleDeps {
  return {
    permit: (b) => rpcCall('gh/permit', b, env, 15_000),
    done: (b) => rpcCall('gh/done', b, env, 15_000),
    rateLimit: () => (gh ? readRateLimit(gh, env) : undefined),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    say: (l) => process.stderr.write(`${l}\n`),
  };
}

/** `gh api rate_limit` (free): the remaining and reset of whichever of core and graphql is empty, else neither. */
export function readRateLimit(gh: string, env: NodeJS.ProcessEnv): GhOutcome | undefined {
  try {
    const r = spawnSync(gh, ['api', 'rate_limit'], { env: { ...env, FF_GH_THROTTLED: '1' }, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    if (r.status !== 0) return undefined;
    return rateLimitOutcome(JSON.parse(r.stdout));
  } catch {
    return undefined;
  }
}

/** From `gh api rate_limit`'s answer: a spent budget (core or graphql) as remaining 0 until its reset, else undefined. */
export function rateLimitOutcome(j: { resources?: Record<string, { remaining?: number; reset?: number }> }): GhOutcome | undefined {
  for (const k of ['core', 'graphql']) {
    const b = j.resources?.[k];
    if (b && b.remaining === 0 && Number.isFinite(b.reset)) return { kind: 'limited', remaining: 0, resetS: b.reset, resource: k };
  }
  return undefined;
}

/** The lane a worker's call takes: FF_GH_LANE (ff-pr sets merge for its merge), else its kind's; never the portal's. */
export function workerLane(c: GhCall, env: NodeJS.ProcessEnv): GhLane {
  const asked = isGhLane(env.FF_GH_LANE) ? env.FF_GH_LANE : c.lane;
  return asked === 'portal' ? 'worker' : asked;
}

/** A watch command with no interval of its own polls every WATCH_INTERVAL_S instead of gh's 3 s (run watch) or 10 s (pr checks). */
export function slowWatch(args: readonly string[], c: GhCall): string[] {
  if (!c.long || args.some((a) => a === '-i' || a === '--interval' || a.startsWith('--interval=') || /^-i\d/.test(a))) return [...args];
  return [...args, '--interval', String(WATCH_INTERVAL_S)];
}

/**
 * Run one gh command (`exec` with its arguments) under the throttle. Free calls, a run without a daemon to ask, a token-less
 * run, a test run without its guard (daemonRpc.ts bareTestRun) and FF_GH_THROTTLED (set for the calls this module makes itself) skip it.
 */
export async function withGhThrottle(args: readonly string[], env: NodeJS.ProcessEnv, exec: (args: string[]) => Promise<GhExecResult>, d: ThrottleDeps): Promise<GhExecResult> {
  const c = classifyGh(args);
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (c.free || !token || env.FF_GH_THROTTLED || env.FF_GH_THROTTLE === 'off' || bareTestRun(env) || !rpcAvailable(env)) return exec([...args]);
  const lane = workerLane(c, env);
  const argv = slowWatch(args, c);
  const fp = fingerprintOfToken(token);
  const maxWait = lane === 'merge' ? MERGE_MAX_WAIT_MS : Number(env.FF_GH_MAX_WAIT_S) > 0 ? Number(env.FF_GH_MAX_WAIT_S) * 1000 : WORKER_MAX_WAIT_MS;
  const tries = c.read || lane === 'merge' ? WORKER_TRIES : 1;
  let last: GhExecResult | undefined;
  for (let i = 0; i < tries; i++) {
    const start = d.now();
    let grant: { lease: string; account: string } | undefined;
    let told = false;
    for (;;) {
      let g: Awaited<ReturnType<ThrottleDeps['permit']>>;
      try {
        g = await d.permit({ fp, lane, cost: c.cost, ...(c.bucket ? { bucket: c.bucket } : {}) });
      } catch {
        // No answer (an old portal, the link down): as before w9813.
        return exec(argv);
      }
      if (g.lease && g.account) {
        grant = { lease: g.lease, account: g.account };
        break;
      }
      const waitMs = Math.max(250, Number(g.waitMs) || 1000);
      if (d.now() - start + waitMs > maxWait) {
        const why = g.why ?? 'the account is at its limit';
        d.say(`gh: held back by FF Factory's GitHub throttle (w9813) for ${Math.round((d.now() - start) / 1000)} s and not run: ${why}. API rate limit exceeded on the shared account; run it again in a minute, and read run history with ff-runs, never with many gh or API calls at once.`);
        return last ?? { code: 1, stderr: `gh: API rate limit exceeded (held by FF Factory's GitHub throttle, w9813): ${why}\n` };
      }
      if (!told) {
        told = true;
        d.say(`gh: waiting for FF Factory's GitHub throttle (w9813): ${g.why ?? 'busy'}`);
      }
      await d.sleep(waitMs);
    }
    // A watch holds its lease only for its first read: its polls are slowed instead (slowWatch).
    if (c.long) void d.done({ account: grant.account, lease: grant.lease }).catch(() => undefined);
    const r = await exec(argv);
    let out = outcomeOf(r.code, r.stderr, r.stdoutHead ?? '');
    if (out.kind === 'limited' && out.remaining === undefined) out = { ...out, ...(d.rateLimit() ?? {}), kind: 'limited' };
    if (!c.long) await d.done({ account: grant.account, lease: grant.lease, outcome: out }).catch(() => undefined);
    last = r;
    if (out.kind !== 'limited') return r;
  }
  return last!;
}

/** Run gh with stdin and stdout passed through and stderr both shown and kept (its last 16 KB) for the throttle to read. */
export function spawnGh(gh: string, env: NodeJS.ProcessEnv): (args: string[]) => Promise<GhExecResult> {
  return (args) =>
    new Promise((resolve) => {
      const p = spawn(gh, args, { stdio: ['inherit', 'inherit', 'pipe'], env, windowsHide: true });
      let err = '';
      p.stderr!.on('data', (b: Buffer) => {
        process.stderr.write(b);
        err = (err + b.toString('utf8')).slice(-16_384);
      });
      p.on('error', (e) => resolve({ code: 127, stderr: `gh: ${e.message}\n` }));
      p.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), stderr: err }));
    });
}

// w9813 (lothsahn: "Throttle workers' GitHub API calls so a crowd of workers can't trip GitHub's per-minute rate limit"): one
// throttle per GitHub account for every gh command the portal and the workers make on it, with priority lanes so the portal's
// merges and CI reads always go ahead of bulk history reads.
//
// Why (docs/github-throttle.md): on 2026-12-18 14:39–14:50Z one worker's 8-thread job-history script (about 2,400 calls in
// under two minutes) made GitHub refuse every caller of lothsahn's token with 403 "API rate limit exceeded" while the hourly
// budget had 4,759 of 5,000 left: GitHub's per-minute limit, not the hourly one. The portal's CI waits paused and two merges
// were refused. GitHub's documented secondary limits (docs.github.com, "Rate limits for the REST API", read 2026-12-18): no
// more than 100 concurrent requests (REST and GraphQL together), 900 points a minute for REST (a GET is 1 point, a POST, PATCH,
// PUT or DELETE 5), 2,000 for GraphQL, 90 s of CPU time per 60 s, 80 content-creating requests a minute; after a refusal wait
// `retry-after` seconds when given, else until `x-ratelimit-reset` when remaining is 0, else at least a minute, backing off
// exponentially.
//
// The throttle is a pure state machine (no clock, no IO): `acquire` answers a lease or how long to wait, `release` takes what
// the command saw. The portal holds one (server/ghThrottleHub.ts); workers ask it through their daemon (machine/ghApp.ts gh
// shim, machine/ghThrottleClient.ts). Callers poll on `waitMs`: a lane leaves room for the lanes above it (keepFree,
// keepPoints), so a higher lane never waits for a lower one's work, whatever order the polls come in.

/** Priority lanes, highest first: a merge, the portal's own reads (CI waits, the CI queue, PR state), a worker's gh, bulk history. */
export type GhLane = 'merge' | 'portal' | 'worker' | 'bulk';
export const GH_LANES: readonly GhLane[] = ['merge', 'portal', 'worker', 'bulk'];
export const isGhLane = (x: unknown): x is GhLane => typeof x === 'string' && (GH_LANES as readonly string[]).includes(x);

/** GitHub's own resources a command spends besides the REST/GraphQL points: code search is 10 a minute, other search 30. */
export type GhBucket = 'code_search' | 'search';

export interface GhLimits {
  /** gh commands in flight at once across the fleet, per account (GitHub allows 100 requests; one gh command may run a few at a time). */
  maxInFlight: number;
  laneInFlight: Record<GhLane, number>;
  /** Slots a lane leaves free for the lanes above it. */
  keepFree: Record<GhLane, number>;
  /** Points (about one per REST request, five per write) a rolling minute may hold, per account; GitHub's REST limit is 900. */
  pointsPerMin: number;
  lanePointsPerMin: Record<GhLane, number>;
  /** Points of the minute a lane leaves for the lanes above it. */
  keepPoints: Record<GhLane, number>;
  /** Hourly calls a lane leaves for the lanes above it (x-ratelimit-remaining); w3758's worker reserve is 750. */
  hourlyReserve: Record<GhLane, number>;
  bucketPerMin: Record<GhBucket, number>;
  /** A lease not given back by then is taken back (a killed gh shim must not hold a slot). */
  leaseMs: number;
  /** The first wait after a refusal without retry-after (GitHub: "at least one minute"), doubled per refusal in a row up to coolMaxMs. */
  coolMinMs: number;
  coolMaxMs: number;
}

export const GH_LIMITS: GhLimits = {
  maxInFlight: 10,
  laneInFlight: { merge: 10, portal: 8, worker: 6, bulk: 2 },
  keepFree: { merge: 0, portal: 1, worker: 3, bulk: 5 },
  pointsPerMin: 450,
  lanePointsPerMin: { merge: 450, portal: 400, worker: 300, bulk: 150 },
  keepPoints: { merge: 0, portal: 25, worker: 100, bulk: 200 },
  hourlyReserve: { merge: 0, portal: 150, worker: 750, bulk: 1500 },
  bucketPerMin: { code_search: 8, search: 25 },
  leaseMs: 3 * 60_000,
  coolMinMs: 60_000,
  coolMaxMs: 15 * 60_000,
};

const MIN_MS = 60_000;

/** What one gh command is: its lane, its estimated points, whether it only reads (safe to run again), and what else it spends. */
export interface GhCall {
  lane: GhLane;
  cost: number;
  read: boolean;
  bucket?: GhBucket;
  /** No GitHub API call at all (auth, version, help, config, the free rate-limit read): never throttled. */
  free?: boolean;
  /** A command that polls by itself for minutes (run watch, pr checks --watch): its lease is given back as it starts. */
  long?: boolean;
}

const flagValue = (args: readonly string[], ...names: string[]): string | undefined => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    for (const n of names) {
      if (a === n) return args[i + 1];
      if (n.startsWith('--') && a.startsWith(`${n}=`)) return a.slice(n.length + 1);
      if (!n.startsWith('--') && a.startsWith(n) && a.length > n.length) return a.slice(n.length);
    }
  }
  return undefined;
};
const has = (args: readonly string[], ...names: string[]) => args.some((a) => names.includes(a) || names.some((n) => n.startsWith('--') && a.startsWith(`${n}=`)));

/**
 * A gh command's lane, cost and kind, from its arguments. A guess on purpose (gh runs one to a few requests a command): `gh run
 * list -L 400` is 5 (four pages of 100 and the workflows), `gh api --paginate` 10, a write 5, else 1.
 */
export function classifyGh(args: readonly string[]): GhCall {
  const [a0 = '', a1 = ''] = args.filter((a) => !a.startsWith('-') || a === '--version').slice(0, 2);
  if (!args.length || ['auth', 'version', '--version', 'help', 'config', 'completion', 'alias', 'extension', 'status'].includes(a0) || has(args, '--help', '-h')) {
    // `gh status` reads notifications; the rest never reach the API (gh auth status reads /user once: cheap, never held).
    return a0 === 'status' ? { lane: 'worker', cost: 3, read: true } : { lane: 'worker', cost: 0, read: true, free: true };
  }
  if (a0 === 'api') {
    const target = args.slice(1).find((a) => !a.startsWith('-')) ?? '';
    if (/^\/?rate_limit\b/.test(target)) return { lane: 'worker', cost: 0, read: true, free: true };
    const method = (flagValue(args, '--method', '-X') ?? (has(args, '-f', '-F', '--field', '--raw-field', '--input') && target !== 'graphql' ? 'POST' : 'GET')).toUpperCase();
    const graphqlWrite = target === 'graphql' && args.some((a) => /\bmutation\b/.test(a));
    const write = graphqlWrite || (target !== 'graphql' && method !== 'GET' && method !== 'HEAD');
    const bucket: GhBucket | undefined = /^\/?search\/code\b/.test(target) ? 'code_search' : /^\/?search\//.test(target) ? 'search' : undefined;
    if (has(args, '--paginate')) return { lane: 'bulk', cost: 10, read: !write, ...(bucket ? { bucket } : {}) };
    return { lane: 'worker', cost: write ? 5 : 1, read: !write, ...(bucket ? { bucket } : {}) };
  }
  if (a0 === 'search') return { lane: 'worker', cost: 1, read: true, bucket: a1 === 'code' ? 'code_search' : 'search' };
  if (a0 === 'run') {
    if (a1 === 'list') {
      const limit = Number(flagValue(args, '--limit', '-L') ?? 20) || 20;
      return { lane: limit > 100 ? 'bulk' : 'worker', cost: Math.ceil(Math.min(limit, 1000) / 100) + 1, read: true };
    }
    if (a1 === 'watch') return { lane: 'worker', cost: 1, read: true, long: true };
    if (a1 === 'view') return has(args, '--log', '--log-failed') ? { lane: 'worker', cost: 3, read: true } : { lane: 'worker', cost: 2, read: true };
    // A download is mostly a byte transfer of minutes, not API calls: its slot goes back once it has started (w9813: two
    // downloads held both bulk slots, and a portal bulk read waited 290 s with GitHub's budget nearly untouched).
    if (a1 === 'download') return { lane: 'bulk', cost: 3, read: true, long: true };
    if (['rerun', 'cancel', 'delete'].includes(a1)) return { lane: 'worker', cost: 5, read: false };
  }
  if (a0 === 'pr') {
    if (a1 === 'merge') return { lane: 'merge', cost: 5, read: false };
    if (a1 === 'checks') return has(args, '--watch') ? { lane: 'worker', cost: 1, read: true, long: true } : { lane: 'worker', cost: 2, read: true };
    if (a1 === 'list') {
      const limit = Number(flagValue(args, '--limit', '-L') ?? 30) || 30;
      return { lane: limit > 100 ? 'bulk' : 'worker', cost: Math.ceil(Math.min(limit, 2000) / 100), read: true };
    }
    if (['view', 'diff', 'status'].includes(a1)) return { lane: 'worker', cost: 1, read: true };
    return { lane: 'worker', cost: 5, read: false };
  }
  if (a0 === 'issue' || a0 === 'release' || a0 === 'repo' || a0 === 'workflow' || a0 === 'cache' || a0 === 'secret' || a0 === 'variable' || a0 === 'label' || a0 === 'gist') {
    const read = ['list', 'view', 'status', ''].includes(a1);
    return { lane: 'worker', cost: read ? 1 : 5, read };
  }
  return { lane: 'worker', cost: 1, read: false };
}

/** What a finished command saw of GitHub's limits (from its words, and the headers of `gh api -i` when it printed them). */
export interface GhOutcome {
  /** ok; limited: refused by a rate limit (403/429 with GitHub's words); error: any other failure. */
  kind: 'ok' | 'limited' | 'error';
  retryAfterS?: number;
  /** x-ratelimit-remaining and -reset (epoch seconds) of the resource the answer was on. */
  remaining?: number;
  resetS?: number;
  resource?: string;
}

/** Whether a command's words say GitHub refused it for a rate limit (the primary limit's words included: GitHub sends them for its per-minute limit too, measured 2026-12-18). */
export const isRateLimited = (text: string) => /rate limit exceeded|secondary rate limit|abuse detection|HTTP 429|exceeded a secondary/i.test(text);

/** The outcome of a gh run from its exit code, stderr and (for `gh api -i`) the head of its stdout. */
export function outcomeOf(code: number, stderr: string, stdoutHead = ''): GhOutcome {
  const o: GhOutcome = { kind: code === 0 ? 'ok' : isRateLimited(`${stderr}\n${stdoutHead}`) ? 'limited' : 'error' };
  const head = /^HTTP\/[\d.]+ \d{3}[^\n]*\n([\s\S]*?)\r?\n\r?\n/.exec(stdoutHead.replace(/\r\n/g, '\n'));
  if (head) {
    const h = new Map(head[1].split('\n').map((l) => [l.slice(0, l.indexOf(':')).trim().toLowerCase(), l.slice(l.indexOf(':') + 1).trim()] as const));
    const n = (k: string) => (h.has(k) && Number.isFinite(Number(h.get(k))) ? Number(h.get(k)) : undefined);
    if (n('retry-after') !== undefined) o.retryAfterS = n('retry-after');
    if (n('x-ratelimit-remaining') !== undefined) o.remaining = n('x-ratelimit-remaining');
    if (n('x-ratelimit-reset') !== undefined) o.resetS = n('x-ratelimit-reset');
    if (h.get('x-ratelimit-resource')) o.resource = h.get('x-ratelimit-resource');
    if (/^HTTP\/[\d.]+ (403|429)/.test(stdoutHead) && o.kind !== 'ok' && (o.retryAfterS !== undefined || o.remaining === 0)) o.kind = 'limited';
  }
  return o;
}

export type GhGrant = { lease: string; waitMs?: undefined; why?: undefined } | { lease?: undefined; waitMs: number; why: string };

interface Lease {
  lane: GhLane;
  cost: number;
  at: number;
  who: string;
}

interface AccountState {
  leases: Map<string, Lease>;
  /** Points granted in the last minute: [at, cost, lane]. */
  window: [number, number, GhLane][];
  buckets: Record<GhBucket, number[]>;
  coolUntil: number;
  coolWhy: string;
  strikes: number;
  /** The hourly budget the last answer reported, lowered by each grant until the next report. */
  hourly?: { remaining: number; resetAt: number };
}

/** Counts by lane, for the log line and the burst test. */
export interface LaneStats {
  granted: number;
  waited: number;
  waitMs: number;
  maxWaitMs: number;
  limited: number;
  points: number;
}

const emptyStats = (): LaneStats => ({ granted: 0, waited: 0, waitMs: 0, maxWaitMs: 0, limited: 0, points: 0 });

export class GhThrottle {
  readonly limits: GhLimits;
  private readonly accounts = new Map<string, AccountState>();
  private seq = 0;
  /** Per account and lane since the last takeStats. */
  private stats = new Map<string, Record<GhLane, LaneStats>>();
  /** When a caller first waited, by its own key, so a grant after waits counts the whole wait. */
  private firstWait = new Map<string, number>();

  constructor(limits: Partial<GhLimits> = {}) {
    this.limits = { ...GH_LIMITS, ...limits };
  }

  private state(account: string): AccountState {
    let s = this.accounts.get(account);
    if (!s) {
      s = { leases: new Map(), window: [], buckets: { code_search: [], search: [] }, coolUntil: 0, coolWhy: '', strikes: 0 };
      this.accounts.set(account, s);
    }
    return s;
  }

  private stat(account: string, lane: GhLane): LaneStats {
    let s = this.stats.get(account);
    if (!s) {
      s = { merge: emptyStats(), portal: emptyStats(), worker: emptyStats(), bulk: emptyStats() };
      this.stats.set(account, s);
    }
    return s[lane];
  }

  private tidy(s: AccountState, now: number) {
    for (const [id, l] of s.leases) if (now - l.at > this.limits.leaseMs) s.leases.delete(id);
    while (s.window.length && now - s.window[0][0] >= MIN_MS) s.window.shift();
    for (const b of Object.values(s.buckets)) while (b.length && now - b[0] >= MIN_MS) b.shift();
    if (s.hourly && s.hourly.resetAt <= now) s.hourly = undefined;
  }

  /** In flight now and points this minute, for an account (tests and the log). */
  load(account: string, now: number): { inFlight: number; points: number; coolMs: number } {
    const s = this.state(account);
    this.tidy(s, now);
    return { inFlight: s.leases.size, points: s.window.reduce((a, w) => a + w[1], 0), coolMs: Math.max(0, s.coolUntil - now) };
  }

  /**
   * Ask to run one command on `account` in `lane`, costing about `cost` points. `who` names the caller for the wait count (a
   * session, "portal: CI on <pr>"); the same `who` polling again after a wait is one wait.
   */
  acquire(account: string, lane: GhLane, cost: number, now: number, who = '', bucket?: GhBucket): GhGrant {
    const L = this.limits;
    const s = this.state(account);
    this.tidy(s, now);
    const wait = (waitMs: number, why: string): GhGrant => {
      const k = `${account}\u0000${who}`;
      if (who && !this.firstWait.has(k)) {
        this.firstWait.set(k, now);
        this.stat(account, lane).waited++;
        while (this.firstWait.size > 5000) this.firstWait.delete(this.firstWait.keys().next().value!);
      }
      return { waitMs: Math.max(250, Math.ceil(waitMs)), why };
    };
    // A command bigger than its lane's whole minute still runs once the minute is empty enough.
    const c = Math.max(0, Math.min(cost, L.lanePointsPerMin[lane], L.pointsPerMin - L.keepPoints[lane]));
    // After a refusal: everything but merges waits it out; one merge at a time may try (its own retry honours the wait).
    if (s.coolUntil > now && !(lane === 'merge' && s.leases.size === 0)) return wait(s.coolUntil - now, `GitHub refused a call on this token ${s.coolWhy}; waiting it out`);
    if (s.hourly && s.hourly.remaining - c < L.hourlyReserve[lane]) {
      if (lane !== 'merge' || s.hourly.remaining <= 0) return wait(s.hourly.resetAt - now + 1000, `the token's hourly budget is down to ${s.hourly.remaining}; the last ${L.hourlyReserve[lane]} are kept for merges and the portal's CI reads`);
    }
    const inLane = [...s.leases.values()].filter((l) => l.lane === lane).length;
    if (s.leases.size + L.keepFree[lane] >= L.maxInFlight || inLane >= L.laneInFlight[lane]) {
      return wait(1000, `${s.leases.size} GitHub commands are running on this token (${inLane} ${lane}); at most ${L.laneInFlight[lane]} ${lane} and ${L.maxInFlight - L.keepFree[lane]} in all may`);
    }
    const used = s.window.reduce((a, w) => a + w[1], 0);
    const laneUsed = s.window.reduce((a, w) => a + (w[2] === lane ? w[1] : 0), 0);
    const totalRoom = L.pointsPerMin - L.keepPoints[lane] - used;
    const laneRoom = L.lanePointsPerMin[lane] - laneUsed;
    const room = Math.min(totalRoom, laneRoom);
    if (c > room) {
      // The wait until enough of this minute's points fall out of the window (only this lane's when its own limit binds).
      const laneBinds = laneRoom < totalRoom;
      let need = c - room;
      let until = now + 1000;
      for (const w of s.window) {
        if (laneBinds && w[2] !== lane) continue;
        need -= w[1];
        until = w[0] + MIN_MS;
        if (need <= 0) break;
      }
      return wait(until - now, `this token's last minute holds ${used} points (${laneUsed} ${lane}); ${lane} may use ${L.lanePointsPerMin[lane]} and leave ${L.keepPoints[lane]} for the lanes above it`);
    }
    if (bucket) {
      const b = s.buckets[bucket];
      if (b.length >= L.bucketPerMin[bucket]) return wait(b[0] + MIN_MS - now, `GitHub allows ${bucket === 'code_search' ? 10 : 30} ${bucket.replace('_', ' ')} calls a minute; ${b.length} ran in the last one`);
      b.push(now);
    }
    const lease = `g${(++this.seq).toString(36)}`;
    s.leases.set(lease, { lane, cost: c, at: now, who });
    if (c) s.window.push([now, c, lane]);
    if (s.hourly) s.hourly.remaining -= c;
    const st = this.stat(account, lane);
    st.granted++;
    st.points += c;
    const k = `${account}\u0000${who}`;
    const first = who ? this.firstWait.get(k) : undefined;
    if (first !== undefined) {
      this.firstWait.delete(k);
      st.waitMs += now - first;
      st.maxWaitMs = Math.max(st.maxWaitMs, now - first);
    }
    return { lease };
  }

  /** The command `lease` ran for has ended, with what it saw (undefined: nothing known, e.g. the caller died). */
  release(account: string, lease: string, outcome: GhOutcome | undefined, now: number) {
    const s = this.state(account);
    const l = s.leases.get(lease);
    s.leases.delete(lease);
    if (!outcome) return;
    this.note(account, outcome, now, l?.lane);
  }

  /** Take what an answer said about the limits: a refusal starts or lengthens the wait; a good answer after one ends the back-off. */
  note(account: string, o: GhOutcome, now: number, lane?: GhLane) {
    const L = this.limits;
    const s = this.state(account);
    if (o.remaining !== undefined && o.resetS !== undefined && (o.resource ?? 'core') === 'core') s.hourly = { remaining: o.remaining, resetAt: o.resetS * 1000 };
    if (o.kind === 'limited') {
      if (lane) this.stat(account, lane).limited++;
      let ms: number;
      let why: string;
      if (o.retryAfterS !== undefined) {
        ms = o.retryAfterS * 1000;
        why = `with retry-after ${o.retryAfterS} s`;
      } else if (o.remaining === 0 && o.resetS !== undefined) {
        ms = o.resetS * 1000 - now;
        why = `with its hourly budget spent until ${new Date(o.resetS * 1000).toISOString().slice(11, 16)}Z`;
      } else {
        // Inside a wait, the same episode's back-off again from now; after it, doubled.
        ms = Math.min(L.coolMaxMs, L.coolMinMs * 2 ** (s.coolUntil > now ? Math.max(0, s.strikes - 1) : s.strikes));
        why = `(the per-minute limit; back-off ${Math.round(ms / 1000)} s)`;
      }
      // A refusal inside the current wait is the same episode: it does not double the back-off again.
      if (s.coolUntil <= now) s.strikes = Math.min(s.strikes + 1, 6);
      if (now + ms > s.coolUntil) {
        s.coolUntil = now + Math.min(ms, 61 * MIN_MS);
        s.coolWhy = why;
      }
    } else if (o.kind === 'ok' && s.coolUntil <= now) {
      s.strikes = 0;
    }
  }

  /** The counts since the last take, by account and lane, and starts new ones. */
  takeStats(): Map<string, Record<GhLane, LaneStats>> {
    const out = this.stats;
    this.stats = new Map();
    return out;
  }
}

/** "lothsahn: merge 3 (wait max 0 s), portal 120, worker 40 (12 waited, max 9 s), bulk 6 (6 waited, max 58 s), refused 0". */
export function throttleLine(stats: Map<string, Record<GhLane, LaneStats>>): string {
  const parts: string[] = [];
  for (const [account, lanes] of stats) {
    const l = GH_LANES.filter((n) => lanes[n].granted || lanes[n].waited).map((n) => {
      const s = lanes[n];
      return `${n} ${s.granted} (${s.points} pts${s.waited ? `, ${s.waited} waited, max ${Math.round(s.maxWaitMs / 1000)} s` : ''}${s.limited ? `, ${s.limited} refused` : ''})`;
    });
    if (l.length) parts.push(`${account}: ${l.join(', ')}`);
  }
  return parts.join(' | ');
}

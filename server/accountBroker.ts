// w10805 (Track B, step 6 of w10796): Hub-authoritative account broker for all project cells.
//
// The hub owns the single authoritative account pool, Claude UsageTracker polling, Google OAuth refresh (AgyAccounts),
// agyCap, refusal/out marks, cross-cell occupancy, and per-user model/pool preferences.
//
// Channel direction (hub-initiated, same HMAC-SHA256 + hubPeer channel as all other /internal/* routes):
// - Hub -> Cell: PUT /internal/claude        (sealed credentials for allowed pool/personal entries; zero secrets logged)
// - Hub -> Cell: PUT /internal/account-state (read-only usage, marks, refusals, agy health/cap, other-cell live counts, lease TTL; ZERO secrets)
// - Hub -> Cell: PUT /internal/user-prefs    (per-user modelLists + pool preferences; ZERO secrets)
// - Hub <- Cell: POST /internal/account-events (polled every 5s: cell-observed markOut/markRefused/rateLimit + live occupancy,
//   and the Account pool changes made there, w11736: server/poolAsks.ts; once a minute what it used of each account, w11810)
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { AgyQuotaGroup, AppSettings, ModelTiers, PlanUsage, PrefChange, PrefKind, ProjectLimitState } from '../shared/types.ts';
import { PORTAL_POOL, keptPools, poolValueOf, type KeptPool } from '../shared/poolChoices.ts';
import { checkPoolAnswers, checkPoolAsks, type PoolAnswer, type PoolAsk } from './poolAsks.ts';
import { checkLimitState, checkUseReport, limitHolds, type ProjectUseReport } from './projectLimits.ts';
import { withPrefChange } from './prefSource.ts';
import { checkObject, readJsonDurable } from './durable.ts';
import { saveJsonSoon } from './writeLane.ts';
import { modelListProblem, normalizeModelTiers, type ModelListKind } from '../shared/modelPriority.ts';
import type { TokenOutMark, TokenRefusal } from './usage.ts';

/** How long a hub-pushed account-state lease remains active on a cell during a hub restart or brief blip (10 minutes). */
export const ACCOUNT_LEASE_TTL_MS = 10 * 60_000;
/** How often the hub refreshes /internal/account-state even when unchanged, keeping the 10-minute lease fresh. */
export const ACCOUNT_LEASE_REFRESH_MS = 2 * 60_000;
/** Maximum age of a last-known hub pool snapshot before a cell treats it as critically stale (24 hours). */
export const ACCOUNT_POOL_MAX_STALE_MS = 24 * 60 * 60_000;
/** How long a cell's reported live occupancy counts are kept on the hub without a fresh poll (60 seconds). */
export const OCCUPANCY_MAX_AGE_MS = 60_000;
/** Persisted last-known hub account state on a cell (contains ZERO secrets). */
export const ACCOUNT_STATE_FILE = 'hub-account-state.json';

const KEY_RE = /^token:[0-9a-f]{8,64}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_ACCOUNTS = 64;
/** A vault entry's id (server/vault.ts). */
const HUB_ID = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_EVENTS = 200;
const MODEL_LIST_KINDS: readonly ModelListKind[] = ['chat', 'worker', 'small'];

export interface HubClaudeAccountState {
  /** Token key ("token:<fingerprint>"). Never a secret token value. */
  key: string;
  label?: string;
  usage?: PlanUsage;
  /** Whether the hub holds a fresh reading (vs persisted) for this token. */
  fresh?: boolean;
  /** Authoritative rate-limit / usage-limit out mark, or null if clear. */
  out?: TokenOutMark | null;
  /** Authoritative refusal mark (w8924), or null if clear. */
  refused?: TokenRefusal | null;
  /** Live sessions on this token across the hub and OTHER cells (excluding the receiving cell). */
  otherLive?: number;
  /** w11810: the receiving project's own limit on this token, when it has one. */
  limit?: ProjectLimitState;
}

export interface HubAgyCapState {
  held: boolean;
  capped: boolean;
  capPercent: number;
  line: string;
  why?: string;
  until?: string;
}

export interface HubAgyAccountState {
  name: string;
  fingerprint: string;
  owner?: string;
  email?: string;
  checkedAt: number;
  ok: boolean;
  error?: string;
  model?: string;
  quota?: AgyQuotaGroup[];
  usage?: string[];
  /** Authoritative agyCap state from the hub (w9491). */
  cap?: HubAgyCapState;
  /** Live sessions on this sign-in across the hub and OTHER cells (excluding the receiving cell). */
  otherLive?: number;
  /** w11810: the receiving project's own limit on this sign-in, when it has one. */
  limit?: ProjectLimitState;
}

export interface HubAccountStatePayload {
  version: 1;
  /** Hub epoch ms when this snapshot was built. */
  asOf: number;
  /** Epoch ms when this lease expires (asOf + ACCOUNT_LEASE_TTL_MS). */
  leaseExpiresAt: number;
  claude: HubClaudeAccountState[];
  agy: HubAgyAccountState[];
  /**
   * w11814: the main portal's vault.pool.weeklyCapPercent of the Claude accounts lent to this project, by the main portal's entry
   * id (a cell may hold an entry under another name). A map, an empty one too, is every cap there is; absent (a main portal of
   * a release before) or unreadable, the cell keeps the caps it last had.
   */
  weeklyCaps?: Record<string, number>;
}

export type CellAccountEvent =
  | {
      seq: number;
      kind: 'markOut';
      key: string;
      label?: string;
      mark: TokenOutMark;
    }
  | {
      seq: number;
      kind: 'markRefused';
      key: string;
      label?: string;
      refusal: TokenRefusal;
    }
  | {
      seq: number;
      kind: 'rateLimit';
      key: string;
      at: number;
      rateLimitType?: string;
      utilization?: number;
      resetsAt?: number;
    };

export type CellAccountEventInput =
  | { kind: 'markOut'; key: string; label?: string; mark: TokenOutMark }
  | { kind: 'markRefused'; key: string; label?: string; refusal: TokenRefusal }
  | { kind: 'rateLimit'; key: string; at: number; rateLimitType?: string; utilization?: number; resetsAt?: number };

export interface CellAccountEventsAnswer {
  boot: string;
  seq: number;
  events: CellAccountEvent[];
  liveClaude: Record<string, number>;
  liveAgy: Record<string, number>;
  /** w11736: changes of the Account pool setting made in this project, for the main portal to settle. */
  poolAsks?: PoolAsk[];
  /** w11810: what this project used of each account, when the poll asked for it. */
  usage?: ProjectUseReport;
}

export interface HubUserPrefsPayload {
  version: 1;
  /** Per-user pool preference (login -> pref string). Only users with a grant to this cell are included. */
  pool: Record<string, string>;
  /** Per-user model lists (login -> { chat?, worker?, small? }). Only users with a grant to this cell are included. */
  modelLists: Record<string, Partial<Record<ModelListKind, ModelTiers>>>;
  /** Optional portal-wide dispatcher model list (null clears to Auto). */
  dispatcherModels?: ModelTiers | null;
  /** w11685: a person asked, on the main portal's Settings page, that this project take its setting in place of `here`. */
  followPool?: KeptPool & { name: string };
  /**
   * w11736: the main portal keeps the Account pool setting for every project: each of this cell's people with the main record's
   * last change. A cell of a release before ignores it and keeps its own setting as before.
   */
  poolSet?: Record<string, PrefChange | null>;
  /** w11736: the answers to the changes this cell asked for, sent with the values they led to. */
  poolAnswers?: PoolAnswer[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function checkOutMark(v: unknown): TokenOutMark | undefined {
  if (!isObj(v)) return undefined;
  if (v.field !== 'session' && v.field !== 'weekly') return undefined;
  if (!isFiniteNum(v.until) || !isFiniteNum(v.at) || typeof v.why !== 'string' || v.why.length > 500) return undefined;
  return { field: v.field, until: v.until, at: v.at, why: v.why };
}

function checkRefusal(v: unknown): TokenRefusal | undefined {
  if (!isObj(v)) return undefined;
  if (!isFiniteNum(v.at) || typeof v.why !== 'string' || v.why.length > 500) return undefined;
  return { at: v.at, why: v.why };
}

/** w11814: the pushed weekly caps, or undefined when there are none to read: an unusable map must not cost the cell the rest of the push. */
function checkWeeklyCaps(v: unknown): Record<string, number> | undefined {
  if (!isObj(v)) return undefined;
  const list = Object.entries(v);
  if (list.length > MAX_ACCOUNTS || !list.every(([id, n]) => HUB_ID.test(id) && isFiniteNum(n) && n >= 0 && n <= 100)) return undefined;
  return Object.fromEntries(list) as Record<string, number>;
}

/** w11814: the main portal's caps for the Claude accounts lent to a project. */
export function lentWeeklyCaps(lent: readonly { id: string; name: string; kind?: string }[], caps: Readonly<Record<string, number>> | undefined): Record<string, number> {
  return Object.fromEntries(lent.filter((e) => (e.kind ?? 'claude') === 'claude' && caps?.[e.name] !== undefined).map((e) => [e.id, caps![e.name]]));
}

/** w11814: the main portal's caps by the names the entries have in this project. */
export function mainCapsByName(state: Pick<HubAccountStatePayload, 'weeklyCaps'> | undefined, entries: readonly { name: string; kind: string; fromHub?: { id: string } }[]): Record<string, number> {
  const caps = state?.weeklyCaps;
  if (!caps) return {};
  return Object.fromEntries(entries.filter((e) => e.kind === 'claude' && e.fromHub && caps[e.fromHub.id] !== undefined).map((e) => [e.name, caps[e.fromHub!.id]]));
}

/** Validate PUT /internal/account-state body. Returns the normalized payload or an error string. */
export function checkHubAccountState(v: unknown): HubAccountStatePayload | string {
  if (!isObj(v)) return 'not a JSON object';
  if (v.version !== 1) return 'unsupported account-state version';
  if (!isFiniteNum(v.asOf) || !isFiniteNum(v.leaseExpiresAt) || v.leaseExpiresAt < v.asOf) return 'invalid asOf/leaseExpiresAt';
  if (!Array.isArray(v.claude) || v.claude.length > MAX_ACCOUNTS) return 'claude must be a list of at most 64 entries';
  if (!Array.isArray(v.agy) || v.agy.length > MAX_ACCOUNTS) return 'agy must be a list of at most 64 entries';

  const claude: HubClaudeAccountState[] = [];
  for (const raw of v.claude) {
    if (!isObj(raw) || typeof raw.key !== 'string' || !KEY_RE.test(raw.key)) return 'malformed claude account key';
    if (raw.label !== undefined && (typeof raw.label !== 'string' || raw.label.length > 120)) return 'malformed claude label';
    if (raw.fresh !== undefined && typeof raw.fresh !== 'boolean') return 'malformed claude fresh flag';
    if (raw.otherLive !== undefined && (!Number.isInteger(raw.otherLive) || (raw.otherLive as number) < 0 || (raw.otherLive as number) > 10_000)) return 'malformed claude otherLive';
    let out: TokenOutMark | null | undefined;
    if (raw.out === null) out = null;
    else if (raw.out !== undefined) {
      const checked = checkOutMark(raw.out);
      if (!checked) return `malformed out mark for ${raw.key}`;
      out = checked;
    }
    let refused: TokenRefusal | null | undefined;
    if (raw.refused === null) refused = null;
    else if (raw.refused !== undefined) {
      const checked = checkRefusal(raw.refused);
      if (!checked) return `malformed refusal for ${raw.key}`;
      refused = checked;
    }
    if (raw.usage !== undefined && !isObj(raw.usage)) return `malformed usage for ${raw.key}`;
    const limit = checkLimitState(raw.limit);
    if (raw.limit !== undefined && !limit) return `malformed limit for ${raw.key}`;
    claude.push({
      key: raw.key,
      ...(raw.label !== undefined ? { label: raw.label } : {}),
      ...(raw.usage !== undefined ? { usage: raw.usage as unknown as PlanUsage } : {}),
      ...(raw.fresh !== undefined ? { fresh: raw.fresh } : {}),
      ...(out !== undefined ? { out } : {}),
      ...(refused !== undefined ? { refused } : {}),
      ...(raw.otherLive !== undefined ? { otherLive: raw.otherLive as number } : {}),
      ...(limit ? { limit } : {}),
    });
  }

  const agy: HubAgyAccountState[] = [];
  for (const raw of v.agy) {
    if (!isObj(raw) || typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) return 'malformed agy name';
    if (typeof raw.fingerprint !== 'string' || !/^[0-9a-f]{8,64}$/.test(raw.fingerprint)) return `malformed agy fingerprint for ${raw.name}`;
    if (!isFiniteNum(raw.checkedAt) || typeof raw.ok !== 'boolean') return `malformed agy health for ${raw.name}`;
    if (raw.otherLive !== undefined && (!Number.isInteger(raw.otherLive) || (raw.otherLive as number) < 0 || (raw.otherLive as number) > 10_000)) return `malformed agy otherLive for ${raw.name}`;
    const limit = checkLimitState(raw.limit);
    if (raw.limit !== undefined && !limit) return `malformed limit for ${raw.name}`;
    let cap: HubAgyCapState | undefined;
    if (raw.cap !== undefined) {
      if (!isObj(raw.cap) || typeof raw.cap.held !== 'boolean' || typeof raw.cap.capped !== 'boolean' || !isFiniteNum(raw.cap.capPercent) || typeof raw.cap.line !== 'string') {
        return `malformed agy cap for ${raw.name}`;
      }
      cap = {
        held: raw.cap.held,
        capped: raw.cap.capped,
        capPercent: raw.cap.capPercent,
        line: raw.cap.line.slice(0, 300),
        ...(typeof raw.cap.why === 'string' ? { why: raw.cap.why.slice(0, 300) } : {}),
        ...(typeof raw.cap.until === 'string' ? { until: raw.cap.until.slice(0, 64) } : {}),
      };
    }
    agy.push({
      name: raw.name,
      fingerprint: raw.fingerprint,
      ...(typeof raw.owner === 'string' ? { owner: raw.owner.slice(0, 64) } : {}),
      ...(typeof raw.email === 'string' ? { email: raw.email.slice(0, 200) } : {}),
      checkedAt: raw.checkedAt,
      ok: raw.ok,
      ...(typeof raw.error === 'string' ? { error: raw.error.slice(0, 300) } : {}),
      ...(typeof raw.model === 'string' ? { model: raw.model.slice(0, 120) } : {}),
      ...(Array.isArray(raw.quota) ? { quota: raw.quota as AgyQuotaGroup[] } : {}),
      ...(Array.isArray(raw.usage) ? { usage: raw.usage.filter((s): s is string => typeof s === 'string').slice(0, 20) } : {}),
      ...(cap ? { cap } : {}),
      ...(raw.otherLive !== undefined ? { otherLive: raw.otherLive as number } : {}),
      ...(limit ? { limit } : {}),
    });
  }

  const weeklyCaps = checkWeeklyCaps(v.weeklyCaps);
  return { version: 1, asOf: v.asOf, leaseExpiresAt: v.leaseExpiresAt, claude, agy, ...(weeklyCaps ? { weeklyCaps } : {}) };
}

/** Validate POST /internal/account-events response on the hub. */
export function checkCellAccountEventsAnswer(v: unknown): CellAccountEventsAnswer | string {
  if (!isObj(v)) return 'not a JSON object';
  if (typeof v.boot !== 'string' || !/^[0-9a-f]{8,32}$/.test(v.boot)) return 'malformed boot';
  if (!Number.isInteger(v.seq) || (v.seq as number) < 0) return 'malformed seq';
  if (!Array.isArray(v.events) || v.events.length > MAX_EVENTS) return 'malformed events';

  const events: CellAccountEvent[] = [];
  for (const raw of v.events) {
    if (!isObj(raw) || !Number.isInteger(raw.seq) || (raw.seq as number) < 1) return 'malformed event seq';
    if (typeof raw.key !== 'string' || !KEY_RE.test(raw.key)) return 'malformed event key';
    if (raw.kind === 'markOut') {
      const mark = checkOutMark(raw.mark);
      if (!mark) return 'malformed markOut event';
      events.push({ seq: raw.seq as number, kind: 'markOut', key: raw.key, ...(typeof raw.label === 'string' ? { label: raw.label.slice(0, 120) } : {}), mark });
    } else if (raw.kind === 'markRefused') {
      const refusal = checkRefusal(raw.refusal);
      if (!refusal) return 'malformed markRefused event';
      events.push({ seq: raw.seq as number, kind: 'markRefused', key: raw.key, ...(typeof raw.label === 'string' ? { label: raw.label.slice(0, 120) } : {}), refusal });
    } else if (raw.kind === 'rateLimit') {
      if (!isFiniteNum(raw.at)) return 'malformed rateLimit event';
      events.push({
        seq: raw.seq as number,
        kind: 'rateLimit',
        key: raw.key,
        at: raw.at,
        ...(typeof raw.rateLimitType === 'string' ? { rateLimitType: raw.rateLimitType.slice(0, 40) } : {}),
        ...(isFiniteNum(raw.utilization) ? { utilization: raw.utilization } : {}),
        ...(isFiniteNum(raw.resetsAt) ? { resetsAt: raw.resetsAt } : {}),
      });
    } else {
      return 'unknown event kind';
    }
  }

  const checkLiveMap = (m: unknown, keyRe: RegExp): Record<string, number> | undefined => {
    if (m === undefined) return {};
    if (!isObj(m)) return undefined;
    const out: Record<string, number> = {};
    const entries = Object.entries(m);
    if (entries.length > MAX_ACCOUNTS) return undefined;
    for (const [k, n] of entries) {
      if (!keyRe.test(k) || !Number.isInteger(n) || (n as number) < 0 || (n as number) > 10_000) return undefined;
      if ((n as number) > 0) out[k] = n as number;
    }
    return out;
  };

  const liveClaude = checkLiveMap(v.liveClaude, KEY_RE);
  if (!liveClaude) return 'malformed liveClaude';
  const liveAgy = checkLiveMap(v.liveAgy, NAME_RE);
  if (!liveAgy) return 'malformed liveAgy';

  const poolAsks = checkPoolAsks(v.poolAsks);
  const usage = checkUseReport(v.usage);
  return { boot: v.boot, seq: v.seq as number, events, liveClaude, liveAgy, ...(poolAsks.length ? { poolAsks } : {}), ...(usage ? { usage } : {}) };
}

/** Validate PUT /internal/user-prefs body on a cell. */
export function checkUserPrefsBody(v: unknown): HubUserPrefsPayload | string {
  if (!isObj(v)) return 'not a JSON object';
  if (v.version !== 1) return 'unsupported user-prefs version';
  if (!isObj(v.pool)) return 'pool must be an object';
  if (!isObj(v.modelLists)) return 'modelLists must be an object';

  const pool: Record<string, string> = {};
  for (const [u, pref] of Object.entries(v.pool)) {
    if (!USER_RE.test(u) || typeof pref !== 'string' || pref.length > 100) return `malformed pool pref for ${u.slice(0, 40)}`;
    pool[u] = pref;
  }

  const modelLists: Record<string, Partial<Record<ModelListKind, ModelTiers>>> = {};
  for (const [u, lists] of Object.entries(v.modelLists)) {
    if (!USER_RE.test(u) || !isObj(lists)) return `malformed modelLists for ${u.slice(0, 40)}`;
    const out: Partial<Record<ModelListKind, ModelTiers>> = {};
    for (const [k, tiers] of Object.entries(lists)) {
      if (!(MODEL_LIST_KINDS as readonly string[]).includes(k)) return `unknown model list kind ${k.slice(0, 40)}`;
      if (tiers === null || tiers === undefined) continue;
      const bad = modelListProblem(tiers);
      if (bad) return `${u}.${k}: ${bad}`;
      out[k as ModelListKind] = tiers as ModelTiers;
    }
    if (Object.keys(out).length) modelLists[u] = out;
  }

  let dispatcherModels: ModelTiers | null | undefined;
  if (v.dispatcherModels !== undefined) {
    if (v.dispatcherModels === null) {
      dispatcherModels = null;
    } else {
      const bad = modelListProblem(v.dispatcherModels);
      if (bad) return `dispatcherModels: ${bad}`;
      dispatcherModels = v.dispatcherModels as ModelTiers;
    }
  }

  let followPool: HubUserPrefsPayload['followPool'];
  if (v.followPool !== undefined) {
    const f = v.followPool;
    if (!isObj(f) || typeof f.person !== 'string' || !USER_RE.test(f.person) || ![f.here, f.main, f.name].every((x) => typeof x === 'string' && x.length <= 100)) return 'malformed followPool';
    followPool = { person: f.person, here: f.here as string, main: f.main as string, name: f.name as string };
  }

  // w11736: the main portal keeps the pool setting for all projects, and answers the changes asked for here.
  let poolSet: HubUserPrefsPayload['poolSet'];
  if (v.poolSet !== undefined) {
    if (!isObj(v.poolSet)) return 'poolSet must be an object';
    poolSet = {};
    for (const [u, c] of Object.entries(v.poolSet)) {
      const texts = isObj(c) ? [c.at, c.by, c.name, c.via, c.was, c.where ?? ''] : [];
      if (!USER_RE.test(u) || (c !== null && (!texts.length || !texts.every((x) => typeof x === 'string' && x.length <= 300)))) return `malformed poolSet for ${u.slice(0, 40)}`;
      const r = c as PrefChange | null;
      poolSet[u] = r && { at: r.at, by: r.by, name: r.name, via: r.via, was: r.was, ...(r.where ? { where: r.where } : {}) };
    }
  }
  const poolAnswers = v.poolAnswers === undefined ? undefined : checkPoolAnswers(v.poolAnswers);
  if (v.poolAnswers !== undefined && !poolAnswers) return 'malformed poolAnswers';

  return { version: 1, pool, modelLists, ...(dispatcherModels !== undefined ? { dispatcherModels } : {}), ...(followPool ? { followPool } : {}), ...(poolSet ? { poolSet } : {}), ...(poolAnswers ? { poolAnswers } : {}) };
}

/**
 * Cell-side outbox for account events (markOut, markRefused, rateLimit) polled by the hub via POST /internal/account-events.
 * Tracks unacknowledged local marks so an in-flight older hub snapshot never wipes out a brand-new local refusal before the hub polls it.
 */
export class CellAccountEvents {
  readonly boot: string;
  private seq = 0;
  private ackedSeq = 0;
  private readonly items: CellAccountEvent[] = [];

  constructor(boot?: string) {
    this.boot = boot ?? randomBytes(8).toString('hex');
  }

  record(ev: CellAccountEventInput): CellAccountEvent {
    const entry = { ...ev, seq: ++this.seq } as CellAccountEvent;
    this.items.push(entry);
    if (this.items.length > MAX_EVENTS) this.items.shift();
    return entry;
  }

  /** Latest `at` timestamp of an unacknowledged local markOut/markRefused for `key`, if any. */
  pendingMarkAt(key: string, kind: 'markOut' | 'markRefused'): number | undefined {
    let latest: number | undefined;
    for (const ev of this.items) {
      if (ev.seq <= this.ackedSeq || ev.key !== key || ev.kind !== kind) continue;
      const at = ev.kind === 'markOut' ? ev.mark.at : ev.refusal.at;
      if (latest === undefined || at > latest) latest = at;
    }
    return latest;
  }

  /** Answer the hub's POST /internal/account-events `{ boot?, after? }` poll. */
  answer(body: unknown, liveClaude: Record<string, number>, liveAgy: Record<string, number>): CellAccountEventsAnswer {
    const b = isObj(body) ? body : {};
    const sameBoot = b.boot === this.boot;
    const after = sameBoot && typeof b.after === 'number' && Number.isInteger(b.after) && b.after >= 0 ? b.after : 0;
    if (sameBoot && after > this.ackedSeq) this.ackedSeq = after;
    const events = this.items.filter((e) => e.seq > after);
    return { boot: this.boot, seq: this.seq, events, liveClaude, liveAgy };
  }
}

/**
 * Cell-side broker state: stores and persists the hub's latest authoritative account-state snapshot & lease.
 * Contains ZERO secret token values (only fingerprints, names, meters, marks, caps, and occupancy counts).
 */
export class CellAccountBroker {
  private readonly file: string;
  private readonly now: () => number;
  private current?: HubAccountStatePayload;
  private claudeByKey = new Map<string, HubClaudeAccountState>();
  private agyByName = new Map<string, HubAgyAccountState>();

  constructor(dataDir: string, now: () => number = Date.now) {
    this.file = path.join(dataDir, ACCOUNT_STATE_FILE);
    this.now = now;
    const kept = readJsonDurable<unknown>(this.file, { check: checkObject });
    if (kept !== undefined) {
      const checked = checkHubAccountState(kept);
      if (typeof checked !== 'string') this.setInMemory(checked);
    }
  }

  private setInMemory(p: HubAccountStatePayload) {
    this.current = p;
    this.claudeByKey = new Map(p.claude.map((c) => [c.key, c]));
    this.agyByName = new Map(p.agy.map((a) => [a.name, a]));
  }

  /** Apply a newly validated hub account-state payload; persists durably if changed. */
  apply(pushed: HubAccountStatePayload): boolean {
    const kept = this.current?.weeklyCaps;
    const p = pushed.weeklyCaps || !kept ? pushed : { ...pushed, weeklyCaps: kept };
    const prev = this.current ? JSON.stringify(this.current) : '';
    this.setInMemory(p);
    const next = JSON.stringify(p);
    if (prev !== next) {
      // best-effort persistence; in-memory state is authoritative
      saveJsonSoon(this.file, p, { indent: 2 });
      return true;
    }
    return false;
  }

  state(): HubAccountStatePayload | undefined {
    return this.current;
  }

  /** True once this cell has ever received hub account state. */
  hasHubState(): boolean {
    return !!this.current;
  }

  /** True while the hub's lease is active (covers normal operation + brief hub restarts up to ACCOUNT_LEASE_TTL_MS). */
  isLeaseActive(now: number = this.now()): boolean {
    return !!this.current && now <= this.current.leaseExpiresAt;
  }

  /** True if the last-known hub snapshot is older than ACCOUNT_POOL_MAX_STALE_MS (24h). */
  isPoolTooStale(now: number = this.now()): boolean {
    return !!this.current && now - this.current.asOf > ACCOUNT_POOL_MAX_STALE_MS;
  }

  claudeStateOf(key: string): HubClaudeAccountState | undefined {
    return this.claudeByKey.get(key);
  }

  agyStateOf(name: string): HubAgyAccountState | undefined {
    return this.agyByName.get(name);
  }

  allAgyStates(): HubAgyAccountState[] {
    return this.current?.agy ?? [];
  }

  /** Live sessions on `token:<fp>` across the hub and OTHER cells (0 when lease expired so stale occupancy never blocks forever). */
  otherClaudeLive(fp: string, now: number = this.now()): number {
    if (!this.isLeaseActive(now)) return 0;
    return this.claudeByKey.get(`token:${fp}`)?.otherLive ?? 0;
  }

  /** Live sessions on Antigravity sign-in `name` across the hub and OTHER cells (0 when lease expired). */
  otherAgyLive(name: string, now: number = this.now()): number {
    if (!this.isLeaseActive(now)) return 0;
    return this.agyByName.get(name)?.otherLive ?? 0;
  }

  /** Authoritative hub agyCap state for `name` while the lease is active, else undefined (cell falls back to local agyCap). */
  agyCapOf(name: string, now: number = this.now()): HubAgyCapState | undefined {
    if (!this.isLeaseActive(now)) return undefined;
    return this.agyByName.get(name)?.cap;
  }

  /**
   * w11810: the hold of this project's own limit on an account (`token:<fingerprint>`, or an Antigravity sign-in's name). It
   * stands to its reset time even while the main portal is away; one without a reset time only while the lease is active.
   */
  limitHeld(account: string, now: number = this.now()): { why: string; until?: string } | undefined {
    const s = (account.startsWith('token:') ? this.claudeByKey.get(account) : this.agyByName.get(account))?.limit;
    return limitHolds(s, now, this.isLeaseActive(now));
  }

  /** w11810: whether the main portal sent this project any limit. */
  hasLimits(): boolean {
    return [...(this.current?.claude ?? []), ...(this.current?.agy ?? [])].some((a) => !!a.limit);
  }

  /** w11810: one line per limit this project has, for system_status. */
  limitLines(): string[] {
    return [...(this.current?.claude ?? []), ...(this.current?.agy ?? [])].flatMap((a) => (a.limit ? [`Project limit (set on the main portal): ${a.limit.line}`] : []));
  }
}

/**
 * Hub-side tracker of live account occupancy reported by every project cell (via POST /internal/account-events).
 * Entries expire after OCCUPANCY_MAX_AGE_MS so an unreachable or restarted cell never pins occupancy forever.
 */
export class HubOccupancyTracker {
  private readonly now: () => number;
  private readonly cells = new Map<string, { at: number; claude: Record<string, number>; agy: Record<string, number> }>();

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Update a cell's live occupancy counts; returns true if any count changed. */
  update(cellId: string, liveClaude: Record<string, number>, liveAgy: Record<string, number>, now: number = this.now()): boolean {
    const prev = this.cells.get(cellId);
    const same = prev && JSON.stringify(prev.claude) === JSON.stringify(liveClaude) && JSON.stringify(prev.agy) === JSON.stringify(liveAgy);
    this.cells.set(cellId, { at: now, claude: { ...liveClaude }, agy: { ...liveAgy } });
    return !same;
  }

  /** Total live sessions on `key` ("token:<fp>") across the hub and all cells EXCEPT `excludeCellId`. */
  otherClaudeLive(excludeCellId: string | undefined, key: string, hubLive: number, now: number = this.now()): number {
    let total = hubLive;
    for (const [id, entry] of this.cells) {
      if (id === excludeCellId || now - entry.at > OCCUPANCY_MAX_AGE_MS) continue;
      total += entry.claude[key] ?? 0;
    }
    return total;
  }

  /** Total live sessions on Antigravity sign-in `name` across the hub and all cells EXCEPT `excludeCellId`. */
  otherAgyLive(excludeCellId: string | undefined, name: string, hubLive: number, now: number = this.now()): number {
    let total = hubLive;
    for (const [id, entry] of this.cells) {
      if (id === excludeCellId || now - entry.at > OCCUPANCY_MAX_AGE_MS) continue;
      total += entry.agy[name] ?? 0;
    }
    return total;
  }

  /** Live sessions on `key` across all cells (for adding to the hub's own liveOn count). */
  cellsClaudeLive(key: string, now: number = this.now()): number {
    return this.otherClaudeLive(undefined, key, 0, now);
  }

  /** Live sessions on Antigravity sign-in `name` across all cells. */
  cellsAgyLive(name: string, now: number = this.now()): number {
    return this.otherAgyLive(undefined, name, 0, now);
  }
}

type PrefSettings = Pick<AppSettings, 'pool' | 'modelLists' | 'dispatcherModels' | 'hubPrefs' | 'prefChanges' | 'poolHeld'>;

const tiersText = (t: unknown): string | undefined => {
  const n = normalizeModelTiers(t);
  return n && `${n.primary.join(', ')}${n.fallback.length ? `; fallback ${n.fallback.join(' > ')}` : ''}`;
};

/**
 * w11736: whose main record wins outright where a project held another value when the setting became one for all projects:
 * lothsahn asked for that ("One setting for all projects"). Anyone else's project value stays until they choose (poolHeld),
 * so nobody's work moves to other accounts unasked. Read only at that switch, once per project.
 */
const MAIN_WINS_AT_SWITCH = 'lothsahn';

/**
 * w11736: a cell's pool settings under a main portal that keeps them for all projects (`poolSet`): the main record's, each
 * person's, with who set it, when and where; and the values still held from before (settings.poolHeld).
 */
function mainPools(settings: PrefSettings, prefs: HubUserPrefsPayload, poolSet: NonNullable<HubUserPrefsPayload['poolSet']>): Required<Pick<AppSettings, 'pool' | 'poolHeld' | 'prefChanges'>> {
  const base = settings.hubPrefs;
  const people = new Map(Object.entries(poolSet).map(([u, c]) => [u.toLowerCase(), c] as const));
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const poolHeld: NonNullable<AppSettings['poolHeld']> = {};
  if (!base?.poolSet) {
    for (const k of keptPools(settings.pool, prefs.pool)) {
      const u = k.person.toLowerCase();
      if (people.has(u) && u !== MAIN_WINS_AT_SWITCH) poolHeld[u] = { value: k.here, seen: people.get(u)?.at ?? null };
    }
  } else {
    for (const [u, h] of Object.entries(settings.poolHeld ?? {})) {
      const main = poolValueOf(prefs.pool, u);
      if (people.has(u) && (people.get(u)?.at ?? null) === h.seen && same(main, poolValueOf(base.pool, u)) && !same(main, h.value)) poolHeld[u] = h;
    }
  }
  const pool = Object.fromEntries(Object.entries(prefs.pool).filter(([u]) => !poolHeld[u.toLowerCase()]));
  for (const [u, h] of Object.entries(poolHeld)) pool[Object.keys(poolSet).find((k) => same(k, u)) ?? u] = h.value;
  let prefChanges = settings.prefChanges ?? {};
  for (const [u, c] of people) {
    if (poolHeld[u]) continue;
    const { [`pool:${u}`]: _old, ...rest } = prefChanges;
    prefChanges = c ? { ...rest, [`pool:${u}`]: c } : rest;
  }
  return { pool, poolHeld, prefChanges };
}

/**
 * Merge the hub's people's preferences into a cell's settings: a preference moves only when the hub's own value moved
 * since its last push (`settings.hubPrefs`), so one set on the cell alone survives every resend, while a hub change or
 * clear reaches the cell. On the first push, with no last push to compare, the hub's value wins where it has one and the
 * cell's stays where it has none. A cell's own setting is never sent to the hub. The Account pool is that way only under a
 * main portal of a release before w11736: with `poolSet` the main record is every project's (mainPools). `poolPeople`: whose pool setting changed. `kept`: whose pool setting stays another here than on the hub,
 * which the cell answers so the hub's log says it (w11685). `changes` names each old value, so an overwritten one can be read back from the cell's log.
 */
export function mergeHubPrefs(settings: PrefSettings, prefs: HubUserPrefsPayload, at = new Date().toISOString()): { patch: Partial<AppSettings>; changes: string[]; poolPeople: string[]; kept: string[] } {
  const base = settings.hubPrefs;
  const changes: string[] = [];
  let prefChanges = settings.prefChanges;
  const record = (kind: PrefKind, person: string, was: string) => {
    prefChanges = withPrefChange({ prefChanges }, kind, person, { by: person, name: person, via: 'hub' }, was, at);
  };
  const merge = <V>(kind: PrefKind, what: string, mine: Readonly<Record<string, V>>, hub: Readonly<Record<string, V>>, last: Readonly<Record<string, V>>, text: (v: V | undefined) => string | undefined): Record<string, V> => {
    const out = { ...mine };
    const keyIn = (r: Readonly<Record<string, V>>, u: string) => Object.keys(r).find((k) => k.toLowerCase() === u);
    const valueIn = (r: Readonly<Record<string, V>>, u: string): V | undefined => {
      const k = keyIn(r, u);
      return k === undefined ? undefined : r[k];
    };
    for (const u of new Set([...Object.keys(hub), ...Object.keys(last)].map((k) => k.toLowerCase()))) {
      const next = valueIn(hub, u);
      const had = valueIn(mine, u);
      if (text(next) === text(valueIn(last, u)) || text(next) === text(had)) continue;
      const old = keyIn(out, u);
      const login = keyIn(hub, u) ?? old ?? u;
      if (old !== undefined) delete out[old];
      if (next !== undefined) out[login] = next;
      changes.push(`${login}'s ${what}: ${text(had) ?? 'unset'} -> ${text(next) ?? 'unset'}`);
      record(kind, login, text(had) ?? (kind === 'pool' ? PORTAL_POOL : 'Auto'));
    }
    return out;
  };

  const main = prefs.poolSet && mainPools(settings, prefs, prefs.poolSet);
  const pool = main?.pool ?? merge('pool', 'pool', settings.pool ?? {}, prefs.pool, base?.pool ?? {}, (v) => v);
  if (main) prefChanges = main.prefChanges;
  const here = new Map(Object.entries(pool).map(([u, v]) => [u.toLowerCase(), v]));
  const was = new Map(Object.entries(settings.pool ?? {}).map(([u, v]) => [u.toLowerCase(), v]));
  const poolPeople = [...new Set([...was.keys(), ...here.keys()])].filter((u) => was.get(u) !== here.get(u));
  if (main) for (const u of poolPeople) changes.push(`${u}'s pool: ${was.get(u) ?? 'unset'} -> ${here.get(u) ?? 'unset'}`);
  const plain = (v: string) => v.replace(/\s+/g, ' ').trim();
  const kept = keptPools(pool, prefs.pool).map((k) => `${plain(k.person)}: ${plain(k.here)} here, ${plain(k.main)} on the main portal`);

  const modelLists: NonNullable<AppSettings['modelLists']> = {};
  const ofKind = (lists: AppSettings['modelLists'], kind: ModelListKind): Record<string, ModelTiers> =>
    Object.fromEntries(Object.entries(lists ?? {}).flatMap(([u, l]) => (l[kind] ? [[u, l[kind]]] : [])));
  for (const kind of MODEL_LIST_KINDS) {
    const merged = merge(kind, `${kind} model list`, ofKind(settings.modelLists, kind), ofKind(prefs.modelLists, kind), ofKind(base?.modelLists, kind), tiersText);
    for (const [u, tiers] of Object.entries(merged)) {
      const key = Object.keys(modelLists).find((k) => k.toLowerCase() === u.toLowerCase()) ?? u;
      modelLists[key] = { ...modelLists[key], [kind]: tiers };
    }
  }

  let dispatcherModels = settings.dispatcherModels;
  if (prefs.dispatcherModels !== undefined) {
    const next = tiersText(prefs.dispatcherModels);
    if (next !== tiersText(base?.dispatcherModels) && next !== tiersText(dispatcherModels)) {
      changes.push(`the dispatcher's model list: ${tiersText(dispatcherModels) ?? 'unset'} -> ${next ?? 'unset'}`);
      record('dispatcher', 'dispatcher', tiersText(dispatcherModels) ?? 'Auto');
      dispatcherModels = prefs.dispatcherModels ?? undefined;
    }
  }

  const hubPrefs: NonNullable<AppSettings['hubPrefs']> = {
    pool: prefs.pool,
    modelLists: prefs.modelLists,
    dispatcherModels: prefs.dispatcherModels !== undefined ? prefs.dispatcherModels : (base?.dispatcherModels ?? null),
    ...(prefs.poolSet ? { poolSet: prefs.poolSet } : {}),
  };
  const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  const patch: Partial<AppSettings> = {
    ...(changes.length ? { pool, modelLists, dispatcherModels, prefChanges } : {}),
    ...(differs(base, hubPrefs) ? { hubPrefs } : {}),
    ...(differs(settings.prefChanges ?? {}, prefChanges ?? {}) ? { prefChanges } : {}),
    ...(differs(settings.poolHeld ?? {}, main?.poolHeld ?? {}) ? { poolHeld: main?.poolHeld ?? {} } : {}),
  };
  return { patch, changes, poolPeople, kept };
}

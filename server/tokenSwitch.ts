// When a vault Claude token runs out, its agents move to a token with room in their person's pool (w1745; docs/vault.md
// section 4, "When a token runs out"). lothsahn, 2026-10-22: "we do want to run that account out. Can we have it run the
// account out and then have the dispatcher notice and change them once out?"
//
// An agent keeps the token its process started on while that token works: nothing here moves one early. A token is OUT when
// Claude refuses it (a rate_limit_event with status "rejected" on any session's own requests, or a turn that ends on Claude's
// usage-limit line, ledgerRules LIMIT_END), or when the pool rule retires it (weekly at vault.pool.retireWeeklyPercent, or at the
// token's own cap, vault.pool.weeklyCapPercent, w2785). A
// refusal marks the token used up in the usage tracker until that window's reset (UsageTracker.markOut), so pickPool hands it
// to nobody and Agents.accountMove restarts every idle agent on it, at its next message, on its person's best token
// (w1375's path; never mid-turn, never with a background task running). This module adds the rest:
// - an agent the limit stopped is resumed at once, in the same conversation, sandbox and requests, when its pool can serve it
//   (its process restarts on the pool's pick first); when no token of that pool has room its requests are Blocked on the
//   token's usage gate, as today, and it is resumed when one has (the blocker watch);
// - every switch is logged: the portal journal, each request the agent holds, and system_status (from which token to which,
//   and why). Tokens are only ever named by their vault name and last four characters.
// The dispatcher stays on the token it is pinned to; the ops worker starts a fresh process for every job, so neither is resumed.

import fs from 'node:fs';
import { LIMIT_END, authRefused } from './ledgerRules.ts';
import { readJsonDurable, checkObject } from './durable.ts';
import { saveJsonSoon } from './writeLane.ts';
import type { TokenOutMark, TokenRefusal } from './usage.ts';
import type { PlanUsage, SessionInfo } from '../shared/types.ts';

/** How long an out mark lasts when neither Claude's answer nor the meters give the window's reset (a guess: the next polls decide after it). */
export const OUT_FALLBACK_MS = 60 * 60_000;
/** A session refused again on the token it was resumed from within this long did not move (a background task kept its process): held, not resumed again. */
const STUCK_MS = 2 * 3_600_000;
/** A worker still idle on an out token after a limit stop is resumed again this long after its last turn ended (TokenSwitch.tick). */
export const RETRY_STUCK_MS = 10 * 60_000;
/** At most this many such resumes per worker and token: each one that fails costs a turn that ends at once. */
export const MAX_STUCK_RETRIES = 3;
/** Switches kept for system_status. */
const KEEP = 20;
/** A move not seen to finish within this long is dropped (a held pool waits up to 8 days, docs/vault.md section 4). */
const PENDING_MS = 8 * 86_400_000;

/** The SDK's rate_limit_info, as much of it as is read here. */
export interface RateLimitInfo {
  status?: string;
  rateLimitType?: string;
  resetsAt?: number;
  utilization?: number;
}

/** One switch: an agent whose process ran on `from` and now runs on `to`. */
export interface TokenSwitchRecord {
  at: string;
  sessionId: string;
  kind: SessionInfo['kind'];
  title: string;
  /** "vault-ben-1 …nQAA" */
  from: string;
  to: string;
  why: string;
  /** The requests it holds, whose logs got the line. */
  requests: string[];
}

/** A move asked for and not seen to finish yet: the process stopped on `from` (its key) and has not started on another token. */
interface Pending {
  from: string;
  why: string;
  at: number;
}

export interface TokenSwitchDeps {
  now?: () => number;
  /** data/token-switches.json; absent in tests that need no file. */
  file?: string;
  /** "vault-ben-1 …nQAA" for a vault token's key ("token:<fingerprint>"), undefined for anything else. */
  label: (account: string) => string | undefined;
  /** The token's meters as the pool reads them (for the refused window and its reset). */
  meters: (account: string) => PlanUsage | undefined;
  /** Mark the token out (UsageTracker.markOut). */
  markOut: (account: string, mark: TokenOutMark, label: string) => void;
  /** Whether the token (its key) is out: used up or retired, so the pool hands it to no new job (Agents.tokenUnusable). */
  out: (account: string) => boolean;
  /** Whether the pool this agent's next process starts from (its person's, by their pool setting) can serve it now. */
  serves: (s: SessionInfo) => boolean | undefined;
  /** Resume it: a message the send queue holds until its process has restarted on the pool's pick (worker, orchestrator), or a new run (standing). */
  resume: (s: SessionInfo, text: string) => void;
  /** No token with room: block the worker's requests on this token's usage gate (Orchestrators.tokenStopBlocked); the ids blocked. */
  hold: (s: SessionInfo, ref: string, what: string) => string[];
  /** Put a line in the log of each open request the agent holds; the ids. */
  note: (s: SessionInfo, line: string) => string[];
  log: (line: string) => void;
  /**
   * w5921: the dispatcher or a person's orchestrator ended LIMIT_STREAK turns in a row on Claude's usage limit: tell the
   * operators (index.ts: lothsahn's and Ben's orchestrators). `line` names the token (vault name and last four only), its reset
   * and what was done. Absent: nobody is told (tests that need no alert).
   */
  alert?: (s: SessionInfo, line: string) => void;
  /**
   * w5921: why the dispatcher waits when no token it may run on has room: "it is pinned to vault token …" or "every token of
   * ben's pool is out …; the first to reset is …, at …". Absent: the orchestrators' own words.
   */
  dispatcherWait?: () => string | undefined;
  /** w5921: the dispatcher's session id now: a reset dispatcher is a new session, and the old one's limit is not its own. */
  dispatcherId?: () => string | undefined;
  /** w5921: when the token's out mark ends (UsageTracker.outOf, epoch ms), the one time system_status shows; undefined: not out. */
  outUntil?: (account: string) => number | undefined;
  /**
   * w8924: mark the token refused by Claude itself (UsageTracker.markRefused): unusable for every job until a re-check is served (w11685) or a person clears it.
   * True when newly marked. Absent: an auth refusal is not acted on.
   */
  markRefused?: (account: string, r: TokenRefusal, label: string) => boolean;
  /** w11675: whether `account` is a value its vault entry had before it was rotated (index.ts: Vault.currentKey). */
  replaced?: (account: string) => boolean;
  /**
   * w8924: tell the token's owner's orchestrator, once per refusal mark (index.ts: Orchestrators.toPeople to the vault entry's
   * owner). `line` names the token by vault name and last four only.
   */
  tellOwner?: (account: string, line: string) => void;
  /** w11685: whose account it is, for a line people read. */
  ownerOf?: (account: string) => string | undefined;
  /** w11701: whose accounts the agent runs on, for the row of a request that waits. */
  personOf?: (s: SessionInfo) => string | undefined;
  /** w11685: a line in the agent's own chat. */
  say?: (s: SessionInfo, line: string) => void;
}

/**
 * w5921: this many turns in a row ending on Claude's usage limit alert the operators. One can be a turn the limit cut short
 * before the switch took; two in a row means the agent is stuck on the token (the dispatcher from 03:38Z on 2026-11-26).
 */
export const LIMIT_STREAK = 2;

/** w5921: an orchestrator's (the dispatcher's) run of turns ending on Claude's usage limit on one token. */
interface LimitStreak {
  account: string;
  label: string;
  turns: number;
  /** When the token's refused window resets (epoch ms), as its out mark says. */
  until: number;
  dispatcher: boolean;
  alerted?: boolean;
}

/**
 * w11703: what a re-run after a refusal asks. More than one message can have ended on it (one already on its way when the
 * account was marked), and only one re-run is queued, so it names them all rather than the one before it.
 */
const ASK_UNANSWERED = "Do now what every message you have not answered asked: each one since your last answer that did not end in Claude's refusal (the refusal answered none of them, and there may be more than one), in the order they came, without repeating anything already done.";

const MID_TURN = new Set(['running', 'starting', 'waiting_permission']);

/** Which window a refusal is about: the rate-limit type, else the limit line's words, else the fuller meter. */
export function refusedWindow(type: string | undefined, text: string, u: PlanUsage | undefined): 'session' | 'weekly' {
  if (type === 'five_hour') return 'session';
  if (type?.startsWith('seven_day')) return 'weekly';
  if (/\b(weekly|7[- ]?day|week)\b/i.test(text)) return 'weekly';
  if (/\b(session|5[- ]?hour|five[- ]hour)\b/i.test(text)) return 'session';
  return (u?.session?.percent ?? 0) > (u?.weekly?.percent ?? 0) ? 'session' : 'weekly';
}

/** A pooled token as the orchestrator rule reads it: its meters' key, its label, its pool state and why. */
export interface PoolTokenView {
  key: string;
  label: string;
  state: string;
  why: string;
  /** Retired by the token's own weekly cap (w2785): kept for its person, so leaving it is like leaving a used-up one. */
  capped?: boolean;
}

/**
 * Why an orchestrator's process on `account` moves before its next message (w1745), else undefined. An orchestrator uses its
 * pool up (docs/vault.md section 4: it runs past the caps), so it moves only off a token that is out (used up, which a
 * refusal by Claude makes it, or retired), and only when `pool` (the person whose pool its work runs on) has a token it would
 * be better on: one not used up, and not retired either when it leaves a retired one. Only that pool is read: never another
 * person's.
 */
export function orchestratorOut(pools: Iterable<readonly [string, readonly PoolTokenView[]]>, account: string, pool: string): string | undefined {
  const all = [...pools];
  const hit = all.flatMap(([, list]) => list).find((t) => t.key === account);
  const mine = all.find(([who]) => who.trim().toLowerCase() === pool.trim().toLowerCase())?.[1] ?? [];
  if (!hit) {
    // w10138: token removed or disabled from the vault; move if the pool has a working token.
    if (!account.startsWith('token:')) return undefined;
    return mine.some((t) => t.key !== account && t.state !== 'exhausted' && !t.capped) ? 'a vault token that was removed or disabled' : undefined;
  }
  if (hit.state !== 'retired' && hit.state !== 'exhausted') return undefined;
  // Off a capped token (w2785) any token not used up and not capped is better, as off a used-up one.
  const leaving = hit.state === 'exhausted' || !!hit.capped;
  const better = (t: PoolTokenView) => t.key !== account && t.state !== 'exhausted' && !t.capped && (leaving || t.state !== 'retired');
  return mine.some(better) ? `vault token ${hit.label} (${hit.why})` : undefined;
}

/**
 * What the dispatcher's config names for its Claude account (w5891, w5921): a pinned vault token (`pinned`: its name, its
 * key once the vault has it, and `by`, what pins it), else one pool (`pool`: "pool:<login>" when `named`, else the system payer's by their pool
 * setting). A `by` pin with no `key` is no Claude token the payer may use (a Google account, or one no longer shared). `shared`:
 * the payer owns no Claude token, so their portal pool is what others share with or lend to them.
 */
export interface DispatcherAccount {
  pinned?: { name: string; key?: string; label?: string; by?: string };
  pool: string;
  named: boolean;
  shared?: boolean;
  /** The words for `pool` when it is no person's login (own accounts first, a pinned account; w11685). */
  words?: string;
}

/** What the dispatcher's token lookup reads of a token beside its pool state: marked out (`out`), at the dispatcher's stop line (`atStop`). */
export interface DispatcherMeters {
  out: (key: string) => boolean;
  atStop: (key: string) => boolean;
}

/**
 * w5921: a token of `tokens` other than `except` the dispatcher may move to now: not used up, retired, capped or held, not
 * marked out, and below the dispatcher's stop line. The one rule for a move off a token that is out and for the stop line
 * (review of #1312: a capped or held token counted as room there and moved nothing, so the stop never fired and nothing
 * moved). `held` (w11700): off a used-up token, or for a start, a token held or at its weekly line is room, as the start takes it.
 */
export function dispatcherRoom<T extends PoolTokenView>(tokens: readonly T[], m: DispatcherMeters, except?: string, held = false): T | undefined {
  return tokens.find((t) => {
    if (t.key === except || m.out(t.key) || t.state === 'exhausted' || t.capped) return false;
    return held || (t.state !== 'retired' && t.state !== 'held' && !m.atStop(t.key));
  });
}

/** w11700: for dispatcherMove, whether `tokens` has one to move to from `account`, and whether `account` is at the stop line with one below it. */
export function dispatcherRoomFrom(tokens: readonly PoolTokenView[], m: DispatcherMeters, account: string): { room: boolean; atStop: boolean } {
  const room = !!dispatcherRoom(tokens, m, account);
  const usedUp = m.out(account) || tokens.some((t) => t.key === account && (t.state === 'exhausted' || !!t.capped));
  return { room: room || (usedUp && !!dispatcherRoom(tokens, m, account, true)), atStop: room && m.atStop(account) };
}

const poolSaid = (c: DispatcherAccount) => c.words ?? `${c.pool}'s pool`;

/**
 * w5921: why the dispatcher's process on `account` restarts on another token before its next turn, else undefined (lothsahn,
 * 2026-11-26: "The dispatcher should obey its pool config... If it's out of quota it should pick another sub within that
 * pool. It shouldn't use a different pool"). `out` false: its config names another token or pool than the one it runs on (a
 * pin it is not on; a pool not this token's owner's), applied at once (Agents.applyAccountConfig). `out` true: on its pool,
 * its token is used up or retired, or at the stop line (`atStop`, vault.pool.dispatcherStopPercent), and that pool has a token
 * it may move to (`room`, the caller's one rule, shared with the stop line: review of #1312); it moves at its next message
 * or turn's end. A pin the vault lacks: it stays (its start would fail). Only that one pool is read.
 */
export function dispatcherMove(c: DispatcherAccount, pools: Iterable<readonly [string, readonly PoolTokenView[]]>, account: string, on: { label?: string; owner?: string; /** Whether the token may serve the system payer under their setting (Vault.claudeServes, w11685); absent: its owner is `pool`. */ serves?: boolean; room: boolean; atStop?: boolean }): { why: string; out: boolean } | undefined {
  const label = on.label ?? 'a token no longer in the vault';
  if (c.pinned) {
    if (!c.pinned.key && c.pinned.by) return { why: `its process runs on vault token ${label} and ${c.pinned.by} pins ${c.pinned.name}, which is no Claude token it may use, so it stops there (w11700)`, out: false };
    if (!c.pinned.key || c.pinned.key === account) return undefined;
    return { why: `its process runs on vault token ${label} and ${c.pinned.by ?? 'claudeAccounts.dispatcher'} pins vault token ${c.pinned.label ?? c.pinned.name} now, so it restarts there (w5921)`, out: false };
  }
  // w11685: by the payer's setting itself: compared with `pool`, an account shared with everyone, or any account under own
  // accounts first or a pin, never matched, so it restarted before every message.
  if (!(on.serves ?? on.owner?.trim().toLowerCase() === c.pool.trim().toLowerCase())) {
    return { why: `its process runs on vault token ${label}${on.owner ? ` (${on.owner}'s pool)` : ''} and ${c.named ? `claudeAccounts.dispatcher names ${c.pool}'s pool` : (c.words ? `the system payer's pool setting names ${c.words}` : `it runs on the system payer's pool, ${c.pool}'s by their pool setting`)} now, so it restarts on a token of that pool (w5921)`, out: false };
  }
  if (!on.room) return undefined;
  const out = orchestratorOut(pools, account, c.pool);
  if (out) return { why: `its process runs on ${out}, so it restarts on a token with room in ${poolSaid(c)} (w5921; never another Claude pool)`, out: true };
  if (on.atStop) return { why: `its process runs on vault token ${label}, at the dispatcher's stop line, so it restarts on a token with room in ${poolSaid(c)} (w5921; never another Claude pool)`, out: true };
  return undefined;
}

/** w11700: the model the dispatcher goes on with when no Claude token it may use has room (`model`), else why it has none (`why`). */
export type DispatcherFallback = { model: string } | { why: string };

/** w5921: why the dispatcher waits when no token it may run on has room, with the first of `tokens` (its pool's) to reset, and what became of its list's fallback (w11700). */
export function dispatcherWait(c: DispatcherAccount, tokens: readonly { label: string; until?: number }[], now: number, fallback?: DispatcherFallback): string {
  if (fallback && 'model' in fallback) {
    const what = c.pinned ? `vault token ${c.pinned.label ?? c.pinned.name}, which ${c.pinned.by ?? 'claudeAccounts.dispatcher'} pins,` : `every token of ${poolSaid(c)} (${c.named ? 'claudeAccounts.dispatcher' : "the system payer's"})`;
    return `${what} is out, so its next message runs on ${fallback.model} until Claude has room there (w11700)`;
  }
  const unused = fallback ? `; no fallback was used: ${fallback.why}` : '';
  if (c.pinned?.by && !c.pinned.key) return `${c.pinned.by} pins ${c.pinned.name}, which is no Claude token it may use, so it waits for that account${unused}`;
  if (c.pinned) return `it is pinned to vault token ${c.pinned.label ?? c.pinned.name} (${c.pinned.by ?? 'claudeAccounts.dispatcher'}), so it waits for that token's reset; a pinned dispatcher never moves to another token ("pool:<login>" lets it use any token of that pool, w5891)${unused}`;
  let first: { at: number; label: string } | undefined;
  for (const t of tokens) if (t.until !== undefined && Number.isFinite(t.until) && t.until > now && (!first || t.until < first.at)) first = { at: t.until, label: t.label };
  const when = first ? `; the first to reset is ${first.label}, at ${hhmm(first.at)}` : '';
  return `every token of ${poolSaid(c)} (${c.named ? 'claudeAccounts.dispatcher' : "the system payer's"}) is out, so it waits and never runs on another Claude pool${when}${unused}`;
}

const hhmm = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + 'Z';

/**
 * w11685: a session as its turn ended, read a moment later (`now`, which has the turn's result): on the account and for the person
 * it had `then`. Another person's run on the same standing agent may have started since: read as theirs, their healthy account was
 * marked refused, or the refused run was billed to them. That run is not this turn going on, so the turn reads as over. Once the
 * account or the person changed, the result is the one it had `then` too: the next process may have been refused already.
 */
export function endedTurn(then: Pick<SessionInfo, 'account' | 'requestedBy' | 'lastResult' | 'lastResultOk'>, now: SessionInfo): SessionInfo {
  const other = now.kind === 'standing' && then.requestedBy?.userId !== now.requestedBy?.userId;
  const result = other || then.account !== now.account ? { lastResult: then.lastResult, lastResultOk: then.lastResultOk } : {};
  return { ...now, ...result, account: then.account, requestedBy: then.requestedBy, ...(other && MID_TURN.has(now.status) ? { status: 'idle' as const } : {}) };
}

export class TokenSwitch {
  private readonly d: TokenSwitchDeps;
  private readonly now: () => number;
  /** The token a session was refused on during its current turn (a rejected rate_limit_event), by session id. */
  private readonly refused = new Map<string, string>();
  /** Sessions resumed after a refusal, and on which token, so one whose process could not move is held, not resumed in a loop. */
  private readonly resumed = new Map<string, { account: string; at: number }>();
  /** w11685: when each token was last marked refused anew. A resume from before that was for an earlier mark, since cleared. */
  private readonly markedAt = new Map<string, number>();
  /** Resumes by tick of a worker left on an out token, by session id: on which token, how many, and whether giving up was logged. */
  private readonly retries = new Map<string, { account: string; tries: number; gaveUp?: boolean }>();
  private pending = new Map<string, Pending>();
  private recent: TokenSwitchRecord[] = [];
  /** w5921: the orchestrators (the dispatcher included) whose last turns ended on the limit, by session id. */
  private readonly streaks = new Map<string, LimitStreak>();
  /** When each out token's refused window resets, as markOut set it (epoch ms), by key. */
  private readonly outUntil = new Map<string, number>();
  /** w5921: until when an agent's alert for a token holds (that token's reset), by "<session id>|<key>": a flapping token alerts once. */
  private readonly alertedTill = new Map<string, number>();

  constructor(d: TokenSwitchDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    if (d.file && fs.existsSync(d.file)) {
      try {
        const f = readJsonDurable<{ recent?: TokenSwitchRecord[]; pending?: Record<string, Pending> }>(d.file, { check: checkObject });
        this.recent = (f?.recent ?? []).slice(-KEEP);
        this.pending = new Map(Object.entries(f?.pending ?? {}));
      } catch {
        // none yet
      }
    }
  }

  /** A session's rate_limit_event (the API's answer on its own requests): "rejected" marks its token out. */
  rateLimit(s: SessionInfo, info: RateLimitInfo | undefined) {
    if (info?.status !== 'rejected' || info.rateLimitType === 'overage' || !s.account) return;
    const label = this.d.label(s.account);
    if (!label) return;
    const reset = typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) ? info.resetsAt * 1000 : undefined;
    this.markOut(s.account, label, refusedWindow(info.rateLimitType, '', this.d.meters(s.account)), reset, `Claude refused it (rate limit ${info.rateLimitType ?? 'unnamed'}: rejected) on ${s.kind} ${s.id}'s request`);
    this.refused.set(s.id, s.account);
  }

  /**
   * A session's turn ended. On Claude's usage-limit line, or after a refusal during the turn, its token is out: the agent is
   * resumed on its pool's best token, or held when none has room. Call it once the session reads idle (not mid-turn).
   */
  turnEnded(s: SessionInfo) {
    if (this.authEnded(s)) return;
    const account = s.account;
    const refusedOn = this.refused.get(s.id);
    this.refused.delete(s.id);
    const label = account ? this.d.label(account) : undefined;
    const text = (s.lastResult ?? '').trim();
    const limitLine = LIMIT_END.test(text);
    if (!account || !label || (!limitLine && refusedOn !== account)) {
      this.streaks.delete(s.id);
      // A dispatcher turn that did not end on the limit: no dispatcher of before is limited either (a reset one, a new id).
      if (s.kind === 'orchestrator' && s.orchestratorRole === 'dispatcher') for (const [id, st] of this.streaks) if (st.dispatcher) this.streaks.delete(id);
      return;
    }
    const line = text.replace(/\s+/g, ' ').slice(0, 120);
    if (limitLine) this.markOut(account, label, refusedWindow(undefined, text, this.d.meters(account)), undefined, `${s.kind} ${s.id}'s turn ended on Claude's limit line ("${line}")`);
    const streak = s.kind === 'orchestrator' ? this.count(s, account, label) : undefined;
    if (MID_TURN.has(s.status)) {
      // A message queued behind the turn started the next one: it ends on the limit too, and comes back here. A backlog keeps
      // every reading mid-turn, so the alert goes now (it only warns).
      if (streak) this.alertStreak(s, streak, `nothing yet: messages queued for it start each next turn on ${label} at once, and each ends on the limit too`);
      return;
    }
    const who = `${s.kind} ${s.id}`;
    // w5921: the dispatcher moves like a person's orchestrator, within the pool its config names (serves), and never to
    // another; pinned to one token, it waits for that token's reset (dispatcherWait).
    if (s.kind === 'ops') {
      this.d.log(`token switch (w1745): ${who} stopped on ${label}, which is out; the ops worker starts a fresh process for every job, on a token with room, so it is not resumed`);
      return;
    }
    const why = `${label} ran out (${limitLine ? `"${line}"` : 'Claude refused it'})`;
    const again = this.resumed.get(s.id);
    const stuck = !!again && again.account === account && this.now() - again.at < STUCK_MS;
    const serves = !stuck && this.d.serves(s) === true;
    if (serves) {
      this.resumed.set(s.id, { account, at: this.now() });
      this.moving(s, why);
      this.d.log(`token switch (w1745): ${who} stopped on ${label}, which is out; resumed on a token with room in its pool`);
      if (streak) this.alertStreak(s, streak, 'resumed on a token with room in its own pool (its process restarts there before the turn)');
      this.d.resume(s, this.resumeText(s, label, why));
      return;
    }
    if (stuck) {
      // Its process could not move (a background task keeps it, accountMove): another resume would run on the out token again,
      // and a usage gate would clear at once (its pool has room) and loop. It moves at its first message once the task is done;
      // tick resumes it again RETRY_STUCK_MS later, a few times, and the ledger cleanup resumes a worker a limit cut off (cutOffStep).
      if (streak) this.alertStreak(s, streak, `its process could not move (${s.backgroundTasks ? 'a background task keeps it' : 'it did not restart'}); it moves at its next message once nothing keeps it`);
      this.d.log(`token switch (w1745): ${who} stopped on ${label} again after its resume: its process is still there (${s.backgroundTasks ? 'a background task keeps it' : 'it did not restart'}), so it is not resumed at once; it moves at its next message once nothing keeps the process, or is resumed again in ${RETRY_STUCK_MS / 60_000} min`);
      return;
    }
    const dispatcher = s.kind === 'orchestrator' && s.orchestratorRole === 'dispatcher';
    const reason = (dispatcher ? this.d.dispatcherWait?.() : undefined) ?? 'no token in its pool has room';
    if (s.kind === 'worker') {
      const blocked = this.d.hold(s, label, `${this.owned(account, label)} ran out and ${this.noRoom(s) ?? reason}`);
      this.d.log(`token switch (w1745): ${who} stopped on ${label}, which is out, and ${reason}: ${blocked.length ? `${blocked.join(', ')} blocked on its usage limit, resumed when a token of the pool has room` : 'nothing to block'}`);
    } else {
      this.d.log(`token switch (w1745): ${who} stopped on ${label}, which is out, and ${reason}: it waits (its next message or run starts when a token has room)`);
      if (streak) this.alertStreak(s, streak, `${reason}, so it waits; its next message after a token of its pool has room runs there`);
    }
  }

  /**
   * w8924: a turn that ended on Claude refusing the token itself (ledgerRules authRefused: "Your organization has disabled
   * Claude subscription access for Claude Code", a revoked token, a disabled account), never a rate or usage limit. The token
   * is marked unusable with the reason (markRefused), its owner's orchestrator is told once (tellOwner), and the agent's turn
   * runs again on the next token of its pool (resume: its process restarts on the pool's pick first, as after a limit), or its
   * requests are held when no token there can serve it. True when it was such a turn.
   */
  private authEnded(s: SessionInfo): boolean {
    const account = s.account;
    const text = (s.lastResult ?? '').trim();
    // w11685: Claude's refusal ends the turn as an error; a turn that ended well and only quotes one is the agent's own words.
    if (!account || !this.d.markRefused || s.lastResultOk || !authRefused(text)) return false;
    const label = this.d.label(account);
    if (!label) return false;
    const line = text.replace(/\s+/g, ' ').slice(0, 160);
    const who = `${s.kind} ${s.id}`;
    // w11675: a value the entry had before it was rotated: the entry's token now is another one, and is not marked.
    const replaced = !!this.d.replaced?.(account);
    const fresh = !replaced && this.d.markRefused(account, { at: this.now(), why: `"${line}" (${who}'s turn)` }, label);
    if (fresh) {
      this.markedAt.set(account, this.now());
      const owner = `[token refused] Claude refuses your vault token ${label}: ${who}'s turn ended on "${line}". FF Factory marked it unusable (w8924): no job of any role starts on it, and the agents on it move to the next token of the pool. It stays unusable until the account works again: FF Factory asks again every 6 hours, or an owner clears the mark at once (clear_token_mark, or Refresh usage on the portal), or the token is rotated or removed from the vault. (system_status, "Token refused"; the Vault page)`;
      try {
        this.d.tellOwner?.(account, owner);
      } catch (e) {
        this.d.log(`token refused (w8924): could not tell ${label}'s owner: ${(e as Error).message}`);
      }
    }
    if (MID_TURN.has(s.status)) return true;
    if (s.kind === 'ops') {
      this.d.log(`token refused (w8924): ${who} stopped on ${label}, which Claude refuses; the ops worker starts a fresh process for every job, so it is not resumed`);
      return true;
    }
    if (replaced) {
      const before = this.resumed.get(s.id);
      if (before?.account === account && this.now() - before.at < STUCK_MS) return true;
      this.resumed.set(s.id, { account, at: this.now() });
      this.d.log(`token refused (w11675): ${who} stopped on the value ${label} had before it was rotated; its turn runs again on the new one`);
      this.d.resume(s, `[token refused] Your last turn did not run: Claude refused the token your process started with ("${line}"), and ${label} was given a new one since. Your process restarts on it (w11675); carry on where you were.`);
      return true;
    }
    const why = `Claude refused vault token ${label} ("${line}")`;
    const again = this.resumed.get(s.id);
    // A mark cleared too early (Refresh usage before the plan works again) and refused anew is no stuck process: its message is kept again.
    const stuck = !!again && again.account === account && this.now() - again.at < STUCK_MS && again.at >= (this.markedAt.get(account) ?? 0);
    if (!stuck && this.d.serves(s) === true) {
      this.resumed.set(s.id, { account, at: this.now() });
      this.moving(s, why);
      this.d.log(`token refused (w8924): ${who} stopped on ${label}, which Claude refuses; its turn runs again on the next token of its pool`);
      const same = s.kind === 'worker' ? 'your conversation, sandbox and requests are as you left them' : 'your conversation is as you left it';
      this.d.resume(s, `[token refused] Your last turn did not run: ${why}. FF Factory marked that token unusable and moved you to the next Claude token of the same pool (w8924, docs/vault.md "When Claude refuses a token"); ${same}. ${ASK_UNANSWERED}`);
      return true;
    }
    if (stuck) {
      this.d.log(`token refused (w8924): ${who} stopped on ${label} again after its resume: its process is still there, so it moves at its next message`);
      return true;
    }
    // w11685: said in its chat too: a person saw only Claude's own words, turn after turn, with no account named.
    const whose = this.d.ownerOf?.(account);
    this.d.say?.(s, `${label}${whose ? ` (${whose}'s account)` : ''} is refused by Claude: "${line}". No other account this ${s.kind === 'worker' ? 'worker' : 'chat'} may use has room, so it waits; it never moves to an account outside its person's Account pool setting. It goes on when ${whose ?? 'its owner'} renews the plan or rotates the token (then Refresh usage, or FF Factory's own check every few hours), or when the setting names another account (w11685).${s.kind === 'orchestrator' ? ' Every message not yet answered is kept and runs again then.' : ''}`);
    if (s.kind === 'worker') {
      const blocked = this.d.hold(s, label, `Claude refuses ${this.owned(account, label)} and ${this.noRoom(s) ?? 'no other token in its pool has room'}`);
      this.d.log(`token refused (w8924): ${who} stopped on ${label}, which Claude refuses, and no token in its pool has room: ${blocked.length ? `${blocked.join(', ')} blocked on its usage limit` : 'nothing to block'}`);
    } else {
      this.d.log(`token refused (w8924): ${who} stopped on ${label}, which Claude refuses, and no token in its pool has room: it waits`);
      // Its turn is asked again now: its process stops first (orchestratorPoolMove) and the start waits for the pool with it.
      this.resumed.set(s.id, { account, at: this.now() });
      this.d.resume(s, `[token refused] Your last turn did not run: ${why}. It waited until an account of your person's Account pool setting worked again (w11685); your conversation is as you left it. ${ASK_UNANSWERED}`);
    }
    return true;
  }

  /**
   * w5921: the dispatcher is rate-limited now: its last turn ended on Claude's usage limit and the token's refused window has
   * not reset. "the dispatcher is rate-limited on vault-ben-2 …abcd until 2026-11-26 08:00Z", for the ledger's undecided and
   * stalled text (shared/workState.ts) and system_status; undefined when it is not.
   */
  dispatcherLimited(): string | undefined {
    const now = this.now();
    const current = this.d.dispatcherId?.();
    for (const [id, st] of this.streaks) {
      if (!st.dispatcher || (current !== undefined && id !== current)) continue;
      const until = this.untilOf(st);
      if (until > now) return `the dispatcher is rate-limited on ${st.label} until ${hhmm(until)}`;
    }
    return undefined;
  }

  /** w11569: the same for one orchestrator's chat, by its session id: a card it cannot review goes to its person at once. */
  limited(sessionId: string): string | undefined {
    const st = this.streaks.get(sessionId);
    const until = st ? this.untilOf(st) : 0;
    return st && until > this.now() ? `rate-limited on ${st.label} until ${hhmm(until)}` : undefined;
  }

  /** w11701: the token with whose account it is, for the row of a request that waits. */
  private owned(account: string, label: string): string {
    const owner = this.d.ownerOf?.(account);
    return owner ? `${label} (${owner}'s account)` : label;
  }

  /** w11701: "no other account ann's work may use has room", or undefined when nobody says whose work it is. */
  private noRoom(s: SessionInfo): string | undefined {
    const person = this.d.personOf?.(s);
    return person ? `no other account ${person}'s work may use has room` : undefined;
  }

  /** Count a turn of an orchestrator that ended on the limit on `account`; the streak once it reaches LIMIT_STREAK and is not alerted yet. */
  private count(s: SessionInfo, account: string, label: string): LimitStreak | undefined {
    const was = this.streaks.get(s.id);
    const until = this.d.outUntil?.(account) ?? this.outUntil.get(account) ?? this.now() + OUT_FALLBACK_MS;
    const st: LimitStreak = was?.account === account ? { ...was, turns: was.turns + 1, until } : { account, label, turns: 1, until, dispatcher: s.orchestratorRole === 'dispatcher' };
    this.streaks.set(s.id, st);
    return st.turns >= LIMIT_STREAK && !st.alerted ? st : undefined;
  }

  /** When a streak's token is out until: the usage tracker's mark (the one system_status shows), else the streak's own. */
  private untilOf(st: LimitStreak): number {
    return this.d.outUntil ? (this.d.outUntil(st.account) ?? 0) : st.until;
  }

  /** Tell the operators, once per streak and at most once per token's window: the agent, its token (name and last four), the reset and what was done. */
  private alertStreak(s: SessionInfo, st: LimitStreak, done: string) {
    st.alerted = true;
    const key = `${s.id}|${st.account}`;
    if ((this.alertedTill.get(key) ?? 0) > this.now()) return;
    this.alertedTill.set(key, st.until);
    const who = st.dispatcher ? 'The dispatcher' : `Orchestrator ${s.id} (${s.title})`;
    const line = `[token alert] ${who} ended ${st.turns} turns in a row on Claude's usage limit, on vault token ${st.label}; Claude counts that token's window used up until ${hhmm(st.until)}. What FF Factory did: ${done}. (w5921; system_status, "Token out")`;
    this.d.log(`token alert (w5921): ${who.toLowerCase()} ${s.id}: ${st.turns} limit turns in a row on ${st.label}, until ${hhmm(st.until)}; told the operators`);
    try {
      this.d.alert?.(s, line);
    } catch (e) {
      this.d.log(`token alert (w5921): could not tell the operators: ${(e as Error).message}`);
    }
  }

  /**
   * Every minute (index.ts): a worker still idle on an out token whose last turn ended on Claude's limit line is resumed again,
   * RETRY_STUCK_MS after that turn, at most MAX_STUCK_RETRIES times per token. Without it a worker whose move did not take
   * waited for "its next message", which nothing sent: 7d4cb2df (w1752) sat on vault-ben-1 from 18:31Z on 2026-10-22, its
   * process kept by an agent host that predated the daemon fix, and a portal restart forgets who was resumed. Not while a
   * background task keeps its process (that move waits for the task), and not when its pool has no room (the usage gate holds it).
   */
  tick(sessions: Iterable<SessionInfo>) {
    const now = this.now();
    for (const s of sessions) {
      if (s.kind !== 'worker' || !s.account || MID_TURN.has(s.status) || s.status === 'stopped' || s.status === 'error' || s.backgroundTasks) continue;
      if (!LIMIT_END.test((s.lastResult ?? '').trim()) && (s.lastResultOk || !authRefused(s.lastResult))) continue;
      const ended = Date.parse(s.lastResultAt ?? '');
      if (!Number.isFinite(ended) || now - ended < RETRY_STUCK_MS) continue;
      const label = this.d.label(s.account);
      if (!label || !this.d.out(s.account)) continue;
      // Its last resume is still on its way (the restart, the queued message): not another on top.
      const last = this.resumed.get(s.id);
      if (last?.account === s.account && now - last.at < RETRY_STUCK_MS) continue;
      const r = this.retries.get(s.id);
      const tries = r?.account === s.account ? r.tries : 0;
      const who = `${s.kind} ${s.id}`;
      if (tries >= MAX_STUCK_RETRIES) {
        if (!r?.gaveUp) {
          this.retries.set(s.id, { account: s.account, tries, gaveUp: true });
          this.d.log(`token switch (w1745): ${who} is still on ${label} after ${tries} more resumes; not resumed again, it moves at its next message`);
        }
        continue;
      }
      if (this.d.serves(s) !== true) continue;
      this.retries.set(s.id, { account: s.account, tries: tries + 1 });
      this.resumed.set(s.id, { account: s.account, at: now });
      const why = `${label} ran out ("${(s.lastResult ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)}")`;
      this.moving(s, why);
      this.d.log(`token switch (w1745): ${who} is still idle on ${label}, which is out, ${Math.round((now - ended) / 60_000)} min after its turn stopped there; resumed again on a token with room in its pool (${tries + 1} of ${MAX_STUCK_RETRIES})`);
      this.d.resume(s, this.resumeText(s, label, why));
    }
  }

  /**
   * An idle agent's process is stopped to restart on another account before its next message (Agents.accountMove): remember
   * where it was, so the start that follows is logged as a switch.
   */
  moving(s: Pick<SessionInfo, 'id' | 'account'>, why: string) {
    if (!s.account || !this.d.label(s.account) || this.pending.get(s.id)?.from === s.account) return;
    this.pending.set(s.id, { from: s.account, why, at: this.now() });
    this.save();
  }

  /** A session changed (bus "session"): a pending move whose process now runs on another token is a switch, logged. */
  seen(s: SessionInfo) {
    const p = this.pending.get(s.id);
    if (!p) return;
    if (this.now() - p.at > PENDING_MS) {
      this.pending.delete(s.id);
      this.save();
      return;
    }
    if (!s.account || s.account === p.from || s.status === 'stopped' || s.status === 'error') return;
    this.pending.delete(s.id);
    const from = this.d.label(p.from) ?? 'a vault token no longer in the vault';
    const to = this.d.label(s.account) ?? 'an account outside the vault';
    const line = `token switch (w1745): ${s.kind} ${s.id} moved from ${from} to ${to}: ${p.why}`;
    const requests = this.d.note(s, line);
    this.d.log(`${line}${requests.length ? ` (${requests.join(', ')})` : ''}`);
    this.recent = [...this.recent, { at: new Date(this.now()).toISOString(), sessionId: s.id, kind: s.kind, title: s.title, from, to, why: p.why, requests }].slice(-KEEP);
    this.save();
  }

  /** The switches kept, oldest first. */
  switches(): readonly TokenSwitchRecord[] {
    return this.recent;
  }

  /** system_status: the tokens out now, the moves waiting for a turn, and the last switches (24 hours). */
  statusLines(outs: [string, TokenOutMark][], live: (account: string) => string[], refused: [string, TokenRefusal][] = []): string[] {
    const now = this.now();
    const out: string[] = [];
    for (const [key, r] of refused) {
      const on = live(key);
      out.push(`Token refused (w8924): ${this.d.label(key) ?? 'a vault token'}: Claude refuses it since ${hhmm(r.at)}: ${r.why}. Unusable for every job until Claude answers it again (asked every 6 hours, w11685), an owner clears the mark (clear_token_mark, Refresh usage) or the token is rotated or removed. ${on.length ? `Still on it: ${on.join(', ')}; each moves at its next turn` : 'No agent runs on it'}.`);
    }
    for (const [key, o] of outs) {
      const on = live(key);
      out.push(`Token out (w1745): ${this.d.label(key) ?? 'a vault token'}: ${o.why} (${hhmm(o.at)}); its ${o.field === 'weekly' ? 'weekly' : '5-hour'} window counts as used up until ${hhmm(o.until)}. ${on.length ? `Still on it: ${on.join(', ')}; each moves to a token with room at its next turn, never mid-turn` : 'No agent runs on it'}.`);
    }
    const limited = this.dispatcherLimited();
    if (limited) out.push(`Dispatcher rate-limited (w5921): ${limited[0].toUpperCase()}${limited.slice(1)}: its turns end at once on Claude's usage limit, so it decides nothing before then.`);
    const waiting = [...this.pending].filter(([, p]) => now - p.at <= PENDING_MS);
    if (waiting.length) out.push(`Token switches waiting for their next process (w1745): ${waiting.map(([id, p]) => `${id} from ${this.d.label(p.from) ?? 'a vault token'}`).join(', ')}`);
    const day = this.recent.filter((r) => now - Date.parse(r.at) < 86_400_000);
    if (day.length) {
      out.push(`Token switches in the last 24 h (w1745, docs/vault.md "When a token runs out"): ${day.length}`);
      for (const r of day.slice(-10)) out.push(`  ${r.at.slice(0, 16).replace('T', ' ')}Z ${r.kind} ${r.sessionId}${r.requests.length ? ` (${r.requests.join(', ')})` : ''}: ${r.from} → ${r.to}: ${r.why}`);
    }
    return out;
  }

  private markOut(account: string, label: string, field: 'session' | 'weekly', reset: number | undefined, why: string) {
    const now = this.now();
    const meter = this.d.meters(account)?.[field];
    const fromMeter = meter?.resetsAt ? Date.parse(meter.resetsAt) : NaN;
    const until = reset && reset > now ? reset : Number.isFinite(fromMeter) && fromMeter > now ? fromMeter : now + OUT_FALLBACK_MS;
    this.outUntil.set(account, until);
    this.d.markOut(account, { field, until, at: now, why }, label);
  }

  private resumeText(s: SessionInfo, label: string, why: string) {
    const same = s.kind === 'worker' ? 'your conversation, sandbox and requests are as you left them' : 'your conversation is as you left it';
    return `[token switch] Your last turn stopped because ${why}. FF Factory moved you to a Claude token with room in the same pool (w1745, docs/vault.md "When a token runs out"); ${same}, and ${label} is not used again before its reset. Carry on where you stopped. If the work is already done, say so in one line and stop.`;
  }

  private save() {
    if (!this.d.file) return;
    // not fatal: the journal and the request logs keep the switches
    saveJsonSoon(this.d.file, { recent: this.recent, pending: Object.fromEntries(this.pending) }, { indent: 1, generations: 0 });
  }
}

// What each request costs (w859, asked by Lothsahn: "track the per workitem spend as well as the transcript so we can
// optimize token usage"). docs/spend.md is the long form; the short one:
//
// - Every turn's result line in a transcript carries Claude Code's own usage for it (sessions.ts turnUsage): the SDK's
//   cumulative per-model tokens and dollars, and the context meter's reading (shared/spend.ts). This store takes the
//   difference against the last totals it saw for that session, which is the turn's spend, and adds it to the request
//   the session was on when the turn began. Dollars and tokens are the SDK's; nothing here estimates them, except what
//   is labelled estimated (a session that had run before this existed, a daemon too old to send usage, the backfill).
// - Attribution (attribute): a worker's turn goes to the request named by an `[about wNNN]` line in the messages that
//   began it, else to the request it was last sent (the ledger's `links`, as they stood when the turn began, the same rule
//   as shared/workState.ts servedBy), else to `_unattributed`. A turn on a request shared by linked requests is split
//   evenly among them (the share is recorded as `shared`). An orchestrator's, the dispatcher's, the ops worker's turn goes
//   to the requests its starting messages name (wNNN in their first lines), split evenly, else to the bucket of its own
//   (`_dispatcher`, `_personal:<user>`, `_ops`). A standing agent's turns go to `_standing:<id>`; the workers its delegations
//   start are requests like any other.
// - The record outlives the ledger (which drops requests a week after they close) and the transcripts (the data guard,
//   server/dataGuard.ts, prunes them): everything the page and the report show comes from spend.json.
import fs from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { SnapshotFile, REFRESH_EVERY, STRINGIFY_SLICE_MS, readJsonDurable, checkObject } from './durable.ts';
import { fileWrites, linesNow } from './writeLane.ts';
import { SESSION_REQUESTS_TOP } from './toolOutput.ts';
import type { SessionInfo, TranscriptEvent, WorkItem } from '../shared/types.ts';
import { WORK_OPEN } from '../shared/types.ts';
import { UNRECORDED_ACCOUNT, coordKey, coordLabel, isCoordinatorRole, COORDINATION_NOTE, gemBasis, gemEffectiveTokens, allTokens, type Coordination, type GemDays, type GemUse, type How, PHASES, PHASE_LABEL, perDayEstimateNote, type PerDayEstimate, type Phase, type PhaseDay, type PhaseRow, type ReportOptions, type RequestSpend, type SessionRun, type SessionSpend, type SpendBasis, type SpendPersonRow, type SpendPlanRow, type SpendProjectRow, type SpendReport, type SpendRole, type SpendRoleRow } from '../shared/spend.ts';
export type { How, ReportOptions, RequestSpend, SessionSpend, SpendReport, SpendRole };
import { addCats, carriedTotals, addModels, addTok, fmtTokens, fmtUsd, listUsd, priceOf, scaleTok, sumTok, zeroTok, CATEGORY_LABEL, CHARS_PER_TOKEN, OUTPUT_TOKENS_PER_CHAR, type Cats, type MeterTurn, type ModelTok, type Tok, type TurnUsage } from '../shared/spend.ts';
import { formatCalibration, type CalibrationTurn } from './quotaCalibration.ts';

interface SpendFile {
  version: 1;
  requests: Record<string, RequestSpend>;
  sessions: Record<string, SessionSpend>;
  /** When the backfill from the transcripts that existed ran, and what it covered. */
  backfill?: { at: string; sessions: number; turns: number; usd: number };
  /** Sessions the backfill read and found no turn in (w2026): read once, not again on every start. */
  backfillNone?: string[];
  /** w11792: when the days before the per-day record of models and accounts were read back from the turn log (once). */
  perDay?: { at: string; days: number };
  /** w11826: when existing zero-USD Gemini token records in spend.json were priced at official Gemini API list rates (once). */
  geminiPriced?: { at: string; sessions: number; requests: number; usd: number };
}

/** What the store needs from the portal. */
export interface SpendContext {
  work: () => Iterable<WorkItem>;
  session: (id: string) => SessionInfo | undefined;
  /** How many result lines the session's transcript holds (this one included): 1 = a new session whose totals started at zero. */
  priorResults: (sessionId: string) => number;
  /** A label for a session's account when the process left none (ranAs): a host session's account key. */
  accountLabel?: (info: SessionInfo) => string | undefined;
  /** w2653: the effort a session of this role runs on when none was asked for (the config's default now): an inferred value. */
  effortDefault?: (role: SpendRole) => string | undefined;
  /** w9226: default project name for this portal (config project.name, e.g. "Final Factory"). */
  defaultProject?: string;
  /** w9226: fallback Antigravity sign-in label for legacy Gemini turns that did not record one. */
  defaultAgySignIn?: (role: SpendRole, person?: string) => string | undefined;
  now?: () => number;
}

/**
 * w2653: the effort a session of `role` ran on when nothing recorded one, by when it started: the config defaults as they
 * were. Workers and standing agents ran on cfg.worker.effort, high from the first release until w2000 (FF Factory PR #629)
 * made it settable and it was set to medium at 2026-10-24 07:20 UTC (r15); w2010 (PR #642) then made medium the code
 * default. Orchestrators, the dispatcher and the ops worker ran on medium throughout (cfg.orchestrator.effort; OPS_LIMITS
 * since w597). Every value from here is inferred.
 */
export const WORKER_MEDIUM_FROM = '2026-10-24T07:20:00Z';
export function inferredEffort(role: SpendRole, at: string): string {
  if (role === 'worker' || role === 'standing') return at < WORKER_MEDIUM_FROM ? 'high' : 'medium';
  return 'medium';
}

/** w2653: one live turn in the turn log (data/spend-turns/YYYY-MM.jsonl), the export's exact any-range source. */
export interface TurnLine {
  at: string;
  /** session id, role, machine, sandbox */
  s: string;
  role: SpendRole;
  m?: string;
  sb?: string;
  model?: string;
  effort?: string;
  /** whether model and effort were recorded by the process or inferred */
  src: 'recorded' | 'inferred';
  /** [request id, weight] */
  req: [string, number][];
  models: ModelTok;
  est?: true;
  /** w8920: not a turn of the session's own but spend it made outside them: the ff-eval script it ran (recordExtra). */
  ev?: string;
  /** w9202: a correction of a turn logged before it, not a turn: the difference, which the export's sums add to the turn's line. */
  fix?: string;
  /** w9226: safe account/sign-in label (never a token), used internally for quota calibration matching; omitted from spend_export. */
  acct?: string;
  /** w9226: Gemini (agy) per-call counts for this turn, used for exact-range quota calibration. */
  gem?: GemUse;
}

export const TURN_LOG_DIR = 'spend-turns';

export const isBucket = (id: string) => id.startsWith('_');

/**
 * A backfilled turn's tokens from its dollars (an estimate, labelled so): the output is what the agent wrote, the cache
 * writes are what the next call wrote (its own output and what it read), at the 1-hour rate; what the dollars have left is cache
 * reads at the model's list price. When the characters cost more than the dollars, both are scaled down and nothing was read.
 */
export function estimateTurn(model: string, usd: number, outChars: number, freshChars: number): Tok {
  const p = priceOf(model);
  let out = outChars * OUTPUT_TOKENS_PER_CHAR;
  let cw = freshChars / CHARS_PER_TOKEN + out;
  const known = (out * p.out + cw * 2 * p.in) / 1e6;
  if (known > usd) {
    const f = usd / known;
    out *= f;
    cw *= f;
    return { in: 0, out, cr: 0, cw, usd };
  }
  const cr = ((usd - known) * 1e6) / p.cr;
  return { in: 0, out, cr, cw, usd };
}
const day = (iso: string) => iso.slice(0, 10);

const roundPhaseDays = (days: Record<string, PhaseDay>): Record<string, PhaseDay> =>
  Object.fromEntries(Object.entries(days).map(([d, v]) => [d, Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Math.round((x ?? 0) * 1e4) / 1e4]))]));

/** Add a turn's phase reading to a day (w2018); `f` its share (a split turn) or -1 to take it back out. */
export function addPhaseDay(days: Record<string, PhaseDay>, d: string, m: Pick<MeterTurn, 'phases' | 'pushes' | 'otherPushed'>, f = 1): Record<string, PhaseDay> {
  const o: PhaseDay = { ...(days[d] ?? {}) };
  for (const [ph, usd] of Object.entries(m.phases ?? {}) as [Phase, number][]) o[ph] = (o[ph] ?? 0) + usd * f;
  if (m.pushes) o.pushes = (o.pushes ?? 0) + m.pushes * f;
  if (m.otherPushed) o.otherPushed = (o.otherPushed ?? 0) + m.otherPushed * f;
  return { ...days, [d]: o };
}

/** The phase reading of a set of day maps in a window (w2018): one map per worker session, or per request. */
export function phaseRow(maps: readonly (Record<string, PhaseDay> | undefined)[], sinceDay: string, untilDay: string): PhaseRow | undefined {
  const usd = Object.fromEntries(PHASES.map((p) => [p, 0])) as Record<Phase, number>;
  const pushes: number[] = [];
  for (const m of maps) {
    let seen = false;
    let n = 0;
    for (const [d, v] of Object.entries(m ?? {})) {
      if (d < sinceDay || d > untilDay) continue;
      seen = true;
      for (const p of PHASES) usd[p] += v[p] ?? 0;
      n += v.pushes ?? 0;
    }
    if (seen) pushes.push(Math.round(n));
  }
  if (!pushes.length) return undefined;
  pushes.sort((a, b) => a - b);
  return { usd, sessions: pushes.length, pushes: pushes.reduce((a, b) => a + b, 0), pushesMedian: pushes[Math.floor(pushes.length / 2)], pushesP90: pushes[Math.min(pushes.length - 1, Math.floor(pushes.length * 0.9))] };
}
/**
 * A backfilled turn's dollars from the cost totals (no token counts): the rise, or after a drop the new total when it began again.
 * A drop to no less than half is the CLI's older saved total, the whole running total again (w2007: the dispatcher's turns on
 * 2026-10-10 billed to w863 and w788, $67 each, 335M cache reads beside 3k-10k output tokens): what the turn cost is not in the
 * totals, so it reads nothing.
 */
export function backfillTurnUsd(cost: number, prev: number | undefined): number {
  if (prev === undefined || cost >= prev) return cost - (prev ?? 0);
  return cost >= prev * 0.5 ? 0 : cost;
}
/** The engine a model of the cumulative totals runs on, by its family ("claude", "gemini", ...): each engine's process keeps totals of its own (w9202). */
export const engineOfModel = (model: string): string => model.toLowerCase().split(/[-_.:\/ ]/)[0] || 'unknown';
/**
 * w11826: fill in API list-price USD for Gemini models whose recorded `usd` is 0 (agy on a Google subscription reports $0).
 * Leaves non-zero `usd` and zero-token entries untouched.
 */
export function priceGeminiModels(models: ModelTok): ModelTok {
  const out: ModelTok = {};
  for (const [m, t] of Object.entries(models)) {
    const usd = engineOfModel(m) === 'gemini' && t.usd === 0 && allTokens(t) > 0 ? listUsd(m, t) : t.usd;
    out[m] = usd === t.usd ? t : { ...t, usd };
  }
  return out;
}
/** The totals after a result: its own, and the last ones of every engine it holds no model of (w9202). */
export function keepOtherEngines(prev: ModelTok | undefined, cum: ModelTok): ModelTok {
  const engines = new Set(Object.keys(cum).map(engineOfModel));
  const kept = Object.fromEntries(Object.entries(prev ?? {}).filter(([k]) => !engines.has(engineOfModel(k))));
  return { ...structuredClone(kept), ...structuredClone(cum) };
}
/**
 * w9202: a session that ran on two engines (Claude and agy) may hold Claude turns billed Claude's whole running total. An agy turn
 * bills $0 and may leave no model in the record, so a coordinator (they switch engines per turn, w8996) is always read, and any
 * other session whose models or runs name two engines.
 */
export const needsEngineReplay = (s: Pick<SessionSpend, 'models' | 'role' | 'runs'>): boolean =>
  isCoordinatorRole(s.role) || new Set([...Object.keys(s.models), ...(s.runs ?? []).map((r) => r.model ?? '')].filter(Boolean).map(engineOfModel)).size > 1;
/**
 * w9202: whether correctEngineSwitch reads a session: one that billed two engines, and on a second pass (`again`, version 1 read it
 * already) only one that ran agy turns (its `gem`), the only kind with a Claude turn after an agy turn.
 */
export const engineReplayDue = (s: Pick<SessionSpend, 'models' | 'role' | 'runs' | 'gem'>, again = false): boolean =>
  needsEngineReplay(s) && (!again || Object.keys(s.gem ?? {}).length > 0);
/** w9202: a turn agy ran (Gemini): every model its running totals name is Gemini's. */
export const isGeminiTurn = (u: TurnUsage | undefined): boolean => !!u?.cum && Object.keys(u.cum).length > 0 && Object.keys(u.cum).every((k) => engineOfModel(k) === 'gemini');
/** w9202: a session that may hold agy turns: a coordinator (it switches engines per turn, w8996) or one that ran on Gemini. */
export const mayHoldGemini = (s: Pick<SessionSpend, 'models' | 'role' | 'runs'>): boolean =>
  isCoordinatorRole(s.role) || [...Object.keys(s.models), ...(s.runs ?? []).map((r) => r.model ?? '')].some((k) => k && engineOfModel(k) === 'gemini');
const zeroGem = (): GemUse => ({ turns: 0, ms: 0, ctx: 0, calls: 0, in: 0, cr: 0, out: 0, estTurns: 0 });
const addGemUse = (a: GemUse, b: GemUse, f = 1): GemUse => ({
  turns: a.turns + b.turns * f,
  ms: a.ms + b.ms * f,
  ctx: a.ctx + b.ctx * f,
  calls: (a.calls ?? 0) + (b.calls ?? 0) * f,
  in: (a.in ?? 0) + (b.in ?? 0) * f,
  cr: (a.cr ?? 0) + (b.cr ?? 0) * f,
  out: (a.out ?? 0) + (b.out ?? 0) * f,
  estTurns: (a.estTurns ?? 0) + (b.estTurns ?? 0) * f,
});
/** w9202 / w9226: one agy turn's counts added (by weight) to a day and sign-in. */
export function addGem(days: GemDays | undefined, d: string, account: string, g: GemUse, f = 1): GemDays {
  const out = days ?? {};
  const byAcct = (out[d] ??= {});
  byAcct[account] = addGemUse(byAcct[account] ?? zeroGem(), g, f);
  return out;
}
/** w9202 / w9226: the agy use of the days from sinceDay to untilDay, in all and by sign-in. */
export function gemIn(days: GemDays | undefined, sinceDay = '0000', untilDay = '9999'): { total: GemUse; byAccount: Record<string, GemUse> } {
  let total = zeroGem();
  const byAccount: Record<string, GemUse> = {};
  for (const [d, accts] of Object.entries(days ?? {})) {
    if (d < sinceDay || d > untilDay) continue;
    for (const [a, g] of Object.entries(accts)) {
      total = addGemUse(total, g);
      byAccount[a] = addGemUse(byAccount[a] ?? zeroGem(), g);
    }
  }
  return { total, byAccount };
}
/** w9202 / w9226: human-readable Gemini usage line with explicit provenance label (measured vs estimated). */
export function gemLine(g: GemUse): string {
  const h = g.ms / 3_600_000;
  const dur = h >= 1 ? `${h.toFixed(1)} h` : `${Math.round(g.ms / 60_000)} min`;
  const hasTok = (g.in ?? 0) + (g.cr ?? 0) + (g.out ?? 0) > 0;
  const calls = g.calls && g.calls > 0 ? ` (${Math.round(g.calls)} calls)` : '';
  const basis = gemBasis(g);
  if (hasTok) {
    const inPart = (g.in ?? 0) === 0 && basis === 'estimated' ? '' : `in ${fmtTokens(g.in ?? 0)}, `;
    return `${Math.round(g.turns * 10) / 10} agy turn(s)${calls}, ${dur}, ${inPart}cache read ${fmtTokens(g.cr ?? 0)}, out ${fmtTokens(g.out ?? 0)} [${basis}]`;
  }
  return `${Math.round(g.turns * 10) / 10} agy turn(s)${calls}, ${dur}, ${fmtTokens(g.ctx)} end-context [${basis}]`;
}
export const GEMINI_NOTE =
  'Gemini (agy) tokens are measured per model call from agy\'s conversation DB (gen_metadata) when readable, else estimated from per-step ACP context sums and written characters (or backfilled from transcripts); USD is calculated from those tokens at official Gemini API list rates (equivalent to Claude\'s list-price reporting on subscriptions), and plan % is calibrated against `agy usage` quota readings.';

/** w9226: normalize a repository slug or work item into a human project name. */
export function projectOfWork(w: Pick<WorkItem, 'title' | 'brief' | 'repo' | 'prs'> | undefined, defaultProject = 'Final Factory'): string {
  const repo = w?.repo ?? w?.prs?.[0]?.repo;
  if (repo) {
    const low = repo.toLowerCase();
    if (low.endsWith('/ffu') || low === 'ffu') return 'FFU';
    if (low.endsWith('/ff-factory') || low === 'ff-factory') return 'FF Factory';
    if (low.endsWith('/finalfactory') || low === 'finalfactory') return 'Final Factory';
    return repo;
  }
  const title = w?.title ?? '';
  if (/^FFU\b|\bFinal-Factory\/ffu\b/i.test(title)) return 'FFU';
  if (/^FF Factory\b|\bff-factory\b/i.test(title)) return 'FF Factory';
  return defaultProject;
}

const isAgyAccountLabel = (a: string | undefined): boolean => !!a && (a.includes('agy:') || /^Antigravity sign-in /i.test(a));

/** Strip pool/pin reason suffixes from a vault token ranAs string so variants of the same token merge cleanly. */
export function canonicalClaudeAccountLabel(account: string): string {
  const m = account.match(/^vault token\s+(.+?)(?:\s+\([^)]*\))?$/);
  return m ? m[1].trim() : account;
}

/** Every count of a model's totals at or above the last ones: the totals continued. */
const grewFrom = (c: Tok, p: Tok) => c.usd >= p.usd && c.in >= p.in && c.out >= p.out && c.cr >= p.cr && c.cw >= p.cw;
/** When the portal began recording by the rules of w1160 and w1161 (the a9d5eae restart, 2026-10-13 01:52:30 -06:00, from the journal's first spend backfill line 90 s later). Turns before it were recorded by the old ones. */
export const RULES_FROM_MS = Date.parse('2026-10-13T07:52:30Z');
const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const roundTok = (t: Tok): Tok => ({ in: Math.round(t.in), out: Math.round(t.out), cr: Math.round(t.cr), cw: Math.round(t.cw), usd: round(t.usd) });
const roundModels = (m: ModelTok): ModelTok => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, roundTok(v)]));
const roundCats = (c: Cats): Cats => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, { usd: round(v.usd, 5), tok: Math.round(v.tok) }]));

// ---------------------------------------------------------------------------------------------------------------------
// What kind of work a request is
// ---------------------------------------------------------------------------------------------------------------------

export const KINDS = ['bug fix', 'feature', 'release', 'review', 'investigation', 'ops', 'other'] as const;
export type WorkKind = (typeof KINDS)[number];

/** A request's kind, from its source, title and the start of its brief. Words, in this order: a release is never a bug fix because it mentions fixes. */
export function kindOfWork(w: Pick<WorkItem, 'title' | 'brief' | 'source' | 'delegation'>): WorkKind {
  const s = w.source?.kind;
  if (s === 'release') return 'release';
  if (s === 'ffbox-branch') return 'review';
  if (s === 'ffbox-diagnosis' || s === 'ffbox-report' || s === 'discord-bug') return 'bug fix';
  if (s === 'nightly') return 'investigation';
  const title = w.title.toLowerCase();
  const text = `${title}\n${w.brief.slice(0, 400).toLowerCase()}`;
  if (/\b(release|ci-release|version bump|patch notes|steam upload|ship (a|the) build)\b/.test(title)) return 'release';
  if (/\b(review|code[- ]review|audit|codereview|merge (the|this) pr)\b/.test(title)) return 'review';
  if (/\b(deploy|restart|install|machine|daemon|clean-?up|disk|ops|sandbox|vm|tailscale|worker root|update the portal)\b/.test(title)) return 'ops';
  if (/\b(fix|bug|crash|desync|regression|broken|fails?|failing|error|stuck|hang|leak|wrong|not working|doesn'?t|can'?t|cannot)\b/.test(title)) return 'bug fix';
  if (/\b(investigate|investigation|why|diagnos|analy[sz]e|measure|research|report on|find out|check|look into|compare|survey|explore)\b/.test(title)) return 'investigation';
  if (/\b(add|implement|new|support|build|create|feature|make|let|show|track|allow|enable|port|migrate|rework|redesign|improve)\b/.test(title)) return 'feature';
  if (/\b(fix|bug|crash|desync|regression)\b/.test(text)) return 'bug fix';
  return 'other';
}

// ---------------------------------------------------------------------------------------------------------------------
// Attribution
// ---------------------------------------------------------------------------------------------------------------------

export interface Alloc {
  id: string;
  /** Even shares among the ids of one turn: 1 / n. */
  weight: number;
  how: How;
}

const ABOUT = /\[about\s+([^\]]*)\]/gi;
/** The ids at the start of each item of an [about] list: `w1 "title", w2 "title" (done)`. */
const ABOUT_ID = /(?:^|,\s*)(w\d+)(?=\s+")/gi;
const ID = /\bw\d{1,7}\b/gi;

/** The request ids named by `[about wNNN "title", wMMM "title"]` lines in the messages that began a turn. */
export function aboutIds(texts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const t of texts) {
    for (const m of t.matchAll(ABOUT)) {
      // ids at the start of each item (a title may itself name another request); linear: no backtracking on an unclosed line
      for (const im of m[1].matchAll(ABOUT_ID)) out.add(im[1].toLowerCase());
    }
  }
  return [...out];
}

/**
 * Harness notices that cite a request as a reference, not as their subject (w1161: "[machines] … agents run on through an update
 * (w605)" and "[app restarted] … (… w605)" reach the dispatcher on every restart and billed its turns to w605). An id inside
 * parentheses in one of these is not what the turn is about.
 */
const NOTICE = /^\s*\[(machines|app restarted|restart|host|heartbeat|data restored|machine updates)\]/i;
const withoutParens = (s: string): string => {
  let out = s;
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = out.replace(/\([^()]*\)/g, ' ');
  }
  return out.replace(/\([^()]*$/, ' ');
};

/** Request ids named in the first line(s) of each message: an orchestrator's trigger ("[work request] w859 …", "[worker update] …"). */
export function namedIdsIn(texts: readonly string[], max = 4, legacy = false): string[] {
  const out: string[] = [];
  for (const t of texts) {
    let head = t.split('\n').slice(0, 3).join('\n').slice(0, 400);
    if (!legacy && NOTICE.test(head)) head = withoutParens(head);
    for (const m of head.matchAll(ID)) {
      const id = m[0].toLowerCase();
      if (!out.includes(id)) out.push(id);
    }
  }
  return out.slice(0, max);
}

/**
 * The requests a worker's turn that began at `startMs` served: the one it was last sent (a start or a message with its
 * work_id) and those linked to it since (decide_work link), as the ledger's `links` stood then. A link written after the
 * turn began is another turn's. When the worker has no record at or before `startMs`, its first (the request it was started for).
 */
export function servedAt(sessionId: string, items: readonly WorkItem[], startMs: number): string[] {
  const mine = items
    .filter((w) => w.sessionIds.includes(sessionId))
    .map((w) => {
      const r = w.links?.[sessionId];
      return { id: w.id, at: r ? Date.parse(r.at) || 0 : Date.parse(w.createdAt) || 0, how: r?.how ?? ('sent' as const) };
    });
  if (!mine.length) return [];
  const upTo = mine.filter((x) => x.at <= startMs + 5000);
  const pool = upTo.length ? upTo : [mine.sort((a, b) => a.at - b.at)[0]];
  const lastSent = Math.max(-1, ...pool.filter((x) => x.how === 'sent').map((x) => x.at));
  const served = pool.filter((x) => (x.how === 'sent' ? x.at === lastSent : x.at >= lastSent));
  return (served.length ? served : pool.slice(-1)).map((x) => x.id);
}

const CLOSED = new Set<string>(['merged', 'done', 'rejected', 'cancelled']);
/**
 * Of the requests a worker serves, those not closed before the turn began, unless all are (w1209): a worker that keeps its
 * closed request linked (the ledger never unlinks) spent the turn on the one still open, not half on the closed one. A request reopened is open again.
 */
export function openFirst(ids: readonly string[], items: readonly WorkItem[], startMs: number): string[] {
  if (ids.length < 2) return [...ids];
  const byId = new Map(items.map((w) => [w.id.toLowerCase(), w]));
  const live = ids.filter((id) => {
    const w = byId.get(id.toLowerCase());
    return !(w && CLOSED.has(w.status) && (Date.parse(w.updatedAt) || 0) <= startMs);
  });
  return live.length ? live : [...ids];
}

/** What a session's record says about its kind, for a turn whose session the store no longer holds (a coordinator must never fall to the worker rules). */
function infoOfRecord(s: SessionSpend): Pick<SessionInfo, 'id' | 'kind' | 'orchestratorRole' | 'standingId' | 'requestedBy' | 'title'> | undefined {
  if (s.role === 'worker') return undefined;
  const kind = s.role === 'ops' ? 'ops' : s.role === 'standing' ? 'standing' : 'orchestrator';
  return { id: s.id, kind, title: s.title, ...(kind === 'orchestrator' ? { orchestratorRole: s.role === 'dispatcher' ? ('dispatcher' as const) : ('personal' as const) } : {}), ...(s.person ? { requestedBy: { userId: s.person, displayName: s.person } } : {}) };
}

/** Which request(s) or bucket a turn goes to. `info` is the session; `texts` the messages that began the turn (oldest first). */
export function attribute(info: Pick<SessionInfo, 'id' | 'kind' | 'orchestratorRole' | 'standingId' | 'requestedBy' | 'title'> | undefined, items: readonly WorkItem[], texts: readonly string[], startMs: number, known?: ReadonlySet<string>, legacy = false, closedAware = true): Alloc[] {
  const exists = new Set(items.map((w) => w.id.toLowerCase()));
  // `known`: ids the spend record holds too (the replay of an old turn names a request the ledger has since dropped)
  if (known) for (const id of known) if (!id.startsWith('_')) exists.add(id);
  const even = (ids: string[], how: How): Alloc[] => ids.map((id) => ({ id, weight: 1 / ids.length, how }));
  const kind = info?.kind;
  if (kind === 'standing') return [{ id: `_standing:${info?.standingId ?? 'unknown'}`, weight: 1, how: 'bucket' }];
  if (kind === 'orchestrator') {
    // The ids a message names must be requests (a "w3" in prose is not): only ones the ledger holds count.
    const ids = namedIdsIn(texts, 4, legacy).filter((id) => exists.has(id));
    if (ids.length) return even(ids, 'message');
    return [{ id: info?.orchestratorRole === 'dispatcher' ? '_dispatcher' : `_personal:${info?.requestedBy?.userId ?? 'unknown'}`, weight: 1, how: 'bucket' }];
  }
  if (kind === 'ops') {
    const ids = namedIdsIn(texts, 4, legacy).filter((id) => exists.has(id));
    return ids.length ? even(ids, 'message') : [{ id: '_ops', weight: 1, how: 'bucket' }];
  }
  // a worker
  const about = aboutIds(texts);
  if (about.length) return even(about, 'about');
  const served = info ? (closedAware ? openFirst(servedAt(info.id, items, startMs), items, startMs) : servedAt(info.id, items, startMs)) : [];
  if (served.length) return even(served, 'link');
  // The ledger forgot the request (closed more than a week ago) or never linked it: the dispatcher titles a worker "wNNN: …".
  const titled = /^(w\d{1,7})\s*:/i.exec(info?.title ?? '')?.[1];
  if (titled) return even([titled.toLowerCase()], 'link');
  return [{ id: '_unattributed', weight: 1, how: 'bucket' }];
}

// ---------------------------------------------------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------------------------------------------------

const roundDays = (days: Record<string, ModelTok>): Record<string, ModelTok> => Object.fromEntries(Object.entries(days).map(([d, m]) => [d, roundModels(m)]));

/**
 * w11792: add a turn's spend by model (or account) to its day, in place. A turn taken back out (f < 0, a correction) leaves no figure
 * below zero, and nothing on a day that holds no record: that day stays an estimate.
 */
function addToDay(days: Record<string, ModelTok>, d: string, m: ModelTok, f: number): void {
  if (f < 0 && !days[d]) return;
  const sum = addModels(days[d] ?? {}, m, f);
  days[d] = f < 0 ? positive(sum) : sum;
}

/** Without the figures below zero, and without the entries that hold nothing. */
function positive(m: ModelTok): ModelTok {
  return Object.fromEntries(
    Object.entries(m)
      .map(([k, t]) => [k, subTok(t, zeroTok())] as const)
      .filter(([, t]) => t.usd > 1e-9 || allTokens(t) > 1e-6),
  );
}

/** `t` shared out as `mix` is, each count by its own share, so the parts add up to `t`. */
function spread(t: Tok, mix: ModelTok): ModelTok {
  const entries = Object.entries(mix);
  const sum = sumTok(entries.map(([, x]) => x));
  const share = (x: Tok, k: keyof Tok) => (sum[k] > 0 ? x[k] / sum[k] : sum.usd > 0 ? x.usd / sum.usd : allTokens(sum) > 0 ? allTokens(x) / allTokens(sum) : 1 / entries.length);
  return Object.fromEntries(entries.map(([k, x]) => [k, { in: t.in * share(x, 'in'), out: t.out * share(x, 'out'), cr: t.cr * share(x, 'cr'), cw: t.cw * share(x, 'cw'), usd: t.usd * share(x, 'usd') }]));
}

/**
 * w11792: a request's spend in a window by model (or account): the days' own record, and what no record covers (`rest`, on `restDays`)
 * split as the part of the request's whole life (`life`) that no day records. The parts add up to the window's spend.
 */
function windowMix(days: Record<string, Tok>, perDay: Record<string, ModelTok> | undefined, life: ModelTok, sinceDay: string, untilDay: string): { mix: ModelTok; rest: Tok; restDays: string[] } {
  let mix: ModelTok = {};
  let rest = zeroTok();
  const restDays: string[] = [];
  for (const [d, t] of Object.entries(days)) {
    if (d < sinceDay || d > untilDay || !(t.usd > 0 || allTokens(t) > 0)) continue;
    const rec = positive(perDay?.[d] ?? {});
    const left = subTok(t, sumTok(Object.values(rec)));
    // a thousandth is rounding (the record is saved rounded), not a turn
    const whole = Object.keys(rec).length > 0 && left.usd <= Math.max(0.001, t.usd * 0.001) && (t.usd > 0 || allTokens(left) <= Math.max(5, allTokens(t) * 0.001));
    if (whole) {
      mix = addModels(mix, spread(t, rec));
      continue;
    }
    mix = addModels(mix, rec);
    rest = addTok(rest, left);
    restDays.push(d);
  }
  if (restDays.length) {
    let other = life;
    for (const m of Object.values(perDay ?? {})) other = addModels(other, m, -1);
    other = positive(other);
    if (!(sumTok(Object.values(other)).usd > 0.001)) other = positive(life);
    mix = addModels(mix, spread(rest, Object.keys(other).length ? other : { unknown: rest }));
  }
  return { mix, rest, restDays };
}

/** A request's entry as spend.json keeps it: its counts rounded. */
const persistRequest = (r: RequestSpend): RequestSpend => ({
  ...r,
  total: roundTok(r.total),
  estimated: roundTok(r.estimated),
  models: roundModels(r.models),
  ...(r.accounts ? { accounts: roundModels(r.accounts) } : {}),
  ...(r.coordDays ? { coordDays: Object.fromEntries(Object.entries(r.coordDays).map(([k, d]) => [k, Object.fromEntries(Object.entries(d).map(([day, t]) => [day, roundTok(t)]))])) } : {}),
  cats: roundCats(r.cats),
  ...(r.phaseDays ? { phaseDays: roundPhaseDays(r.phaseDays) } : {}),
  days: Object.fromEntries(Object.entries(r.days).map(([d, t]) => [d, roundTok(t)])),
  ...(r.modelDays ? { modelDays: roundDays(r.modelDays) } : {}),
  ...(r.accountDays ? { accountDays: roundDays(r.accountDays) } : {}),
  sessions: Object.fromEntries(Object.entries(r.sessions).map(([k, v]) => [k, { ...v, total: roundTok(v.total), models: roundModels(v.models) }])),
});
/** A session's entry as spend.json keeps it. */
const persistSession = (s: SessionSpend): SessionSpend => ({ ...s, total: roundTok(s.total), estimated: roundTok(s.estimated), models: roundModels(s.models), ...(s.accounts ? { accounts: roundModels(s.accounts) } : {}), cats: roundCats(s.cats), ...(s.phaseDays ? { phaseDays: roundPhaseDays(s.phaseDays) } : {}), requests: Object.fromEntries(Object.entries(s.requests).map(([k, v]) => [k, round(v)])) });

const SAVE = { delayMs: 2000, intervalMs: 10_000, label: 'spend' };
const roleOf = (i: SessionInfo | undefined): SpendRole => (!i ? 'worker' : i.kind === 'orchestrator' ? (i.orchestratorRole === 'dispatcher' ? 'dispatcher' : 'personal') : i.kind);

/** How many characters of a prompt the attribution rules read. */
const PROMPT_CHARS = 1500;

/** The characters an event stands for in the token estimates: as counted when it was cut (slimForSpend), else its own. */
const charsOf = (e: TranscriptEvent & { chars?: number }): number =>
  e.chars ?? (e.kind === 'tool_use' ? Math.min(20_000, JSON.stringify(e.input ?? {}).length) : 'text' in e && e.text ? e.text.length : 0);

/**
 * A transcript event with only what backfillSession, correctHistory and rebuildCoordination read of it (w11540): a prompt's first
 * characters, a result's numbers, and of everything else its length, so a job holds a transcript's list and not its text.
 */
export function slimForSpend(e: TranscriptEvent): TranscriptEvent {
  const { seq, t, kind } = e;
  // copied: a slice of a string keeps the whole string in memory
  if (kind === 'user') return { seq, t, kind, from: e.from, uuid: e.uuid, text: Buffer.from(e.text.slice(0, PROMPT_CHARS), 'utf16le').toString('utf16le'), chars: e.text.length } as TranscriptEvent;
  if (kind === 'result') return { ...e, text: '' };
  return { seq, t, kind, text: '', chars: charsOf(e) } as unknown as TranscriptEvent;
}

export class SpendStore {
  readonly requests = new Map<string, RequestSpend>();
  readonly sessions = new Map<string, SessionSpend>();
  backfill?: SpendFile['backfill'];
  /** Sessions the backfill read that had no turn before the live record (w2026): before it they were read again on every start. */
  readonly backfillNone = new Set<string>();
  perDay?: SpendFile['perDay'];
  geminiPriced?: SpendFile['geminiPriced'];
  private readonly file: SnapshotFile;
  private readonly path: string;
  private readonly ctx: SpendContext;
  /** The messages that began each session's current turn, newest last: in memory only; a restart falls back to the links. */
  private readonly texts = new Map<string, { uuid?: string; text: string }[]>();
  private readonly now: () => number;
  /** w2653: where each live turn is appended, one file per UTC month. */
  readonly turnDir: string;
  /** w9226: incremental per-month byte-offset cache for readCalibrationTurns so buildReport never re-parses the full turn log. */
  private readonly calCache = new Map<string, { offset: number; turns: CalibrationTurn[] }>();
  /** w10825: per-entry serialized UTF-8 Buffer caches for spend.json background writes (invalidated per-id on live turns, cleared on bulk changes). */
  private readonly reqBufCache = new Map<string, Buffer>();
  private readonly sessBufCache = new Map<string, Buffer>();
  private saves = 0;

  constructor(dataDir: string, ctx: SpendContext) {
    this.ctx = ctx;
    this.now = ctx.now ?? Date.now;
    this.turnDir = path.join(dataDir, TURN_LOG_DIR);
    const file = path.join(dataDir, 'spend.json');
    this.path = file;
    this.file = new SnapshotFile(file, () => JSON.stringify(this.persisted()), SAVE, () => this.persistedSlicedPieces());
    const f = readJsonDurable<SpendFile>(file, { check: checkObject });
    for (const r of Object.values(f?.requests ?? {})) this.requests.set(r.id, r);
    for (const s of Object.values(f?.sessions ?? {})) this.sessions.set(s.id, s);
    this.backfill = f?.backfill;
    this.perDay = f?.perDay;
    this.geminiPriced = f?.geminiPriced;
    for (const id of f?.backfillNone ?? []) this.backfillNone.add(id);
    // w1160: coordination days are keyed by the coordinator's session; the first version keyed them by "dispatcher" and the like,
    // on days that were wrong. Those go, and every coordinator without coordV 2 is rebuilt from its transcript (rebuildCoordination).
    for (const r of this.requests.values()) {
      if (!r.coordDays) continue;
      for (const k of Object.keys(r.coordDays)) if (!this.sessions.has(k)) delete r.coordDays[k];
    }
  }

  private persisted(): SpendFile {
    const requests: Record<string, RequestSpend> = {};
    for (const [id, r] of this.requests) requests[id] = persistRequest(r);
    const sessions: Record<string, SessionSpend> = {};
    for (const [id, s] of this.sessions) sessions[id] = persistSession(s);
    return { version: 1, requests, sessions, ...this.persistedTail() };
  }

  private persistedTail(): Pick<SpendFile, 'backfill' | 'backfillNone' | 'perDay' | 'geminiPriced'> {
    return {
      ...(this.backfill ? { backfill: this.backfill } : {}),
      ...(this.backfillNone.size ? { backfillNone: [...this.backfillNone] } : {}),
      ...(this.perDay ? { perDay: this.perDay } : {}),
      ...(this.geminiPriced ? { geminiPriced: this.geminiPriced } : {}),
    };
  }

  /** JSON.stringify(this.persisted()), byte for byte, a request or session at a time (w3855). */
  private async persistedSliced(sliceMs = STRINGIFY_SLICE_MS): Promise<string> {
    const pieces = await this.persistedSlicedPieces(sliceMs);
    return Buffer.concat(pieces.map((p) => (typeof p === 'string' ? Buffer.from(p, 'utf8') : p))).toString('utf8');
  }

  /**
   * JSON.stringify(this.persisted()) as streamed UTF-8 pieces, a request or session at a time (w3855), reusing cached
   * UTF-8 Buffers for unchanged entries (w10825) so background spend.json writes skip persistRequest/persistSession and
   * JSON.stringify/utf8Write on ~25k historical records.
   */
  private async persistedSlicedPieces(sliceMs = STRINGIFY_SLICE_MS): Promise<(string | Buffer)[]> {
    const indexKey = (k: string) => /^(0|[1-9]\d*)$/.test(k) && Number(k) < 4294967295;
    const BUF_COMMA = Buffer.from(',', 'utf8');
    const out: (string | Buffer)[] = ['{"version":1,"requests":{'];
    let start = performance.now();
    const turn = this.saves++ % REFRESH_EVERY;
    const emitMap = async <T>(map: Map<string, T>, cache: Map<string, Buffer>, persist: (v: T) => unknown) => {
      const entries = [...map];
      const idx = entries.filter(([k]) => indexKey(k));
      const ordered = idx.length ? [...idx.sort((a, b) => Number(a[0]) - Number(b[0])), ...entries.filter(([k]) => !indexKey(k))] : entries;
      let first = true;
      let i = 0;
      for (const [k, v] of ordered) {
        // As Store.workPieces: only the live record's text is cached, and a share of them is written afresh each save.
        const live = map.get(k) === v;
        let buf = live && i++ % REFRESH_EVERY !== turn ? cache.get(k) : undefined;
        if (!buf) {
          const j = JSON.stringify(persist(v));
          if (j === undefined) continue;
          buf = Buffer.from(`${JSON.stringify(k)}:${j}`, 'utf8');
          if (live) cache.set(k, buf);
        }
        if (!first) out.push(BUF_COMMA);
        first = false;
        out.push(buf);
        if (performance.now() - start >= sliceMs) {
          await new Promise((r) => setImmediate(r));
          start = performance.now();
        }
      }
    };
    await emitMap(this.requests, this.reqBufCache, persistRequest);
    out.push('},"sessions":{');
    await emitMap(this.sessions, this.sessBufCache, persistSession);
    const tail = JSON.stringify(this.persistedTail()).slice(1, -1);
    out.push(tail ? `},${tail}}` : '}}');
    return out;
  }

  changed() {
    this.reqBufCache.clear();
    this.sessBufCache.clear();
    this.file.changed();
  }
  private changedOnly(reqIds: Iterable<string>, sessIds: Iterable<string>) {
    for (const id of reqIds) this.reqBufCache.delete(id);
    for (const id of sessIds) this.sessBufCache.delete(id);
    this.file.changed();
  }
  flush() {
    this.file.flushSync();
  }
  async saved() {
    await this.file.idle();
  }

  // ---- recording

  /** A transcript event was appended to a session: the user messages that begin a turn are kept, a result line is recorded. */
  observe(sessionId: string, e: TranscriptEvent) {
    if (e.kind === 'user') {
      const list = this.texts.get(sessionId) ?? [];
      list.push({ uuid: e.uuid, text: e.text.slice(0, PROMPT_CHARS) });
      this.texts.set(sessionId, list.slice(-12));
    } else if (e.kind === 'result') {
      this.record(sessionId, e.t, e.usage, e.costUsd, e.durationMs, e.seq, e.answers);
    }
  }

  private sessionRec(id: string, info: SessionInfo | undefined, at: string): SessionSpend {
    let s = this.sessions.get(id);
    if (!s) {
      s = { id, role: roleOf(info), title: info?.title ?? id, machine: info?.machineId, person: info?.requestedBy?.displayName, firstAt: at, lastAt: at, turns: 0, total: zeroTok(), models: {}, estimated: zeroTok(), requests: {}, cats: {}, calls: 0, ctxMax: 0, compactions: 0, transcript: { state: 'full' } };
      // a coordinator first seen by this code records its days live: nothing to split afterwards (w1160)
      if (isCoordinatorRole(s.role)) s.coordV = 2;
      s.fixV = 2; // recorded by the current rules from its first turn
      s.carriedV = 1; // and by the carried-totals rule (w2007)
      s.engineV = 2; // and by the per-engine totals (w9202)
      s.gemV = 3; // and its agy turns are counted live per call (w9226)
      this.sessions.set(id, s);
    }
    if (info) {
      s.title = info.title;
      s.role = roleOf(info);
      if (info.machineId) s.machine = info.machineId;
      if (info.requestedBy) s.person = info.requestedBy.displayName;
      const sb = info.machineSandbox ?? info.sandboxId;
      if (sb) s.sandbox = sb;
    }
    return s;
  }

  /**
   * w2653: what a live turn ran on. The process's own word (usage.run, a daemon from w2653 on) is recorded; without it the
   * session's model (set from the SDK's init) and the effort it was started with are recorded, and an effort nobody set is the
   * role's default, inferred.
   */
  private runOf(s: SessionSpend, info: SessionInfo | undefined, u: TurnUsage | undefined, at: string): Omit<SessionRun, 'at'> {
    const r = u?.run;
    if (r && (r.model || r.effort)) {
      const effort = r.effort ?? info?.effort;
      if (r.effort || info?.effort) return { model: r.model ?? info?.model, effort, src: 'recorded', from: 'process' };
      // a process passed no effort: the CLI ran on its own default, which nothing here reads
      return { model: r.model ?? info?.model, effort: this.ctx.effortDefault?.(s.role) ?? inferredEffort(s.role, at), src: 'inferred', from: 'default' };
    }
    if (info?.effort) return { model: info.model, effort: info.effort, src: info.model ? 'recorded' : 'inferred', from: 'session' };
    return { model: info?.model ?? mainModel(s), effort: this.ctx.effortDefault?.(s.role) ?? inferredEffort(s.role, at), src: 'inferred', from: 'default' };
  }

  /** A session's runs grow by one when what it runs on changes (a coordinator's per-turn model, w1158; a new process). */
  private noteRun(s: SessionSpend, at: string, run: Omit<SessionRun, 'at'>) {
    const last = s.runs?.at(-1);
    if (last && last.model === run.model && last.effort === run.effort && last.src === run.src) return;
    (s.runs ??= []).push({ at, ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}), src: run.src, ...(run.from ? { from: run.from } : {}) });
  }

  /** One line per live turn (w2653), appended: a failure costs the line, never the turn's record. */
  private logTurn(line: TurnLine) {
    fileWrites
      .appendLines(path.join(this.turnDir, `${line.at.slice(0, 7)}.jsonl`), JSON.stringify(line) + '\n')
      .catch((e: Error) => console.warn(`spend: the turn log missed a turn of ${line.s}: ${e.message}`));
  }

  /**
   * w2653: past sessions' model and effort, once, for every session with no runs: the session's own model and effort while it
   * is still in the state (recorded), else the model that billed most and the role's default effort when it started (inferred).
   * Returns how many it filled.
   */
  backfillRuns(): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.runs?.length) continue;
      const info = this.ctx.session(s.id);
      const model = info?.model ?? mainModel(s);
      const effort = info?.effort;
      const run: SessionRun = {
        at: s.firstAt,
        ...(model ? { model } : {}),
        effort: effort ?? inferredEffort(s.role, s.firstAt),
        // both from the session's own record, or at least one guessed
        src: info?.model && effort ? 'recorded' : 'inferred',
        from: `backfill: model ${info?.model ? 'recorded' : 'billed most'}, effort ${effort ? 'recorded' : 'default'}`,
      };
      s.runs = [run];
      n++;
    }
    if (n) this.changed();
    return n;
  }

  /** The turn's own spend: the difference of the SDK's cumulative totals, or an estimate when there is no baseline. */
  private delta(s: SessionSpend, id: string, u: TurnUsage | undefined, cost: number | undefined, info: SessionInfo | undefined, fromStart = false, legacy = false, carriedAware = true, engineAware = true): { models: ModelTok; estimated: boolean } {
    const cum = u?.cum && Object.keys(u.cum).length ? u.cum : undefined;
    const fallbackModel = info?.model ?? Object.keys(s.models)[0] ?? 'unknown';
    if (cum) {
      const prev = s.cum;
      // w9202: a session that runs some turns on Claude and some on agy (the dispatcher, w8996) has two running totals; each
      // engine's turn is the rise of its own. Replacing them all dropped Claude's at every agy turn, and the next Claude turn
      // was billed its whole running total (about $2,580 a time in December).
      const pricedCum = priceGeminiModels(cum);
      s.cum = engineAware ? keepOtherEngines(prev, pricedCum) : structuredClone(pricedCum);
      if (cost !== undefined) s.lastCost = cost;
      if (!prev) {
        // The first result this store saw for the session. A session that had no result before it started from zero: exact.
        if (fromStart || this.ctx.priorResults(id) <= 1) return { models: structuredClone(pricedCum), estimated: false };
        // One that ran before: its earlier turns are in the totals. This turn alone is the main loop's own usage, priced at list.
        const m = u?.main;
        if (!m) return { models: {}, estimated: true };
        return { models: { [fallbackModel]: { in: m.in, out: m.out, cr: m.cr, cw: m.cw, usd: listUsd(fallbackModel, m) } }, estimated: true };
      }
      // w11826: price zero-USD Gemini entries in prev too (from pre-w11826 spend.json or un-updated daemons) so c.usd - p.usd
      // never double-counts prior turns when the session transitions to a priced cumulative total.
      const pricedPrev = priceGeminiModels(prev);
      // Totals below the last ones that are not this turn alone: the CLI resumed from an older save and carries the whole running
      // total (w2007, carriedTotals). The turn is its own main loop's usage, priced at list; the running total is never a turn.
      const m = u?.main;
      if (!legacy && carriedAware && m && !Object.entries(pricedCum).every(([k, c]) => grewFrom(c, pricedPrev[k] ?? zeroTok()))) {
        const now = sumTok(Object.values(pricedCum));
        const engines = new Set(Object.keys(pricedCum).map(engineOfModel));
        if (carriedTotals(now.in + now.cr + now.cw, m.in + m.cr + m.cw, now.usd, sumTok(Object.entries(pricedPrev).filter(([k]) => engines.has(engineOfModel(k))).map(([, t]) => t)).usd)) {
          return { models: { [fallbackModel]: { in: m.in, out: m.out, cr: m.cr, cw: m.cw, usd: listUsd(fallbackModel, m) } }, estimated: true };
        }
      }
      const out: ModelTok = {};
      for (const [model, c] of Object.entries(pricedCum)) {
        const p = pricedPrev[model] ?? zeroTok();
        // Totals that grew on every count since the last result continued (a resumed process carries its saved totals, w1161):
        // the difference is the turn, whatever the restarted flag says (a portal before w1161 set it on every resume once
        // its own figure ran ahead, and each portal restart then counted the whole running total again).
        const grew = grewFrom(c, p);
        // totals that began again: the agent process says so (usage.restarted), else a drop to half or less (a /clear, an older daemon)
        const reset = (legacy || !grew) && (u?.restarted === true || c.usd < p.usd * 0.5 || c.in < p.in * 0.5 || c.cr < p.cr * 0.5);
        const d = reset ? c : { in: Math.max(0, c.in - p.in), out: Math.max(0, c.out - p.out), cr: Math.max(0, c.cr - p.cr), cw: Math.max(0, c.cw - p.cw), usd: Math.max(0, c.usd - p.usd) };
        if (d.in || d.out || d.cr || d.cw || d.usd) out[model] = d;
      }
      return { models: priceGeminiModels(out), estimated: false };
    }
    // Usage missing (a daemon older than w859): dollars from total_cost_usd, no tokens.
    if (cost === undefined) return { models: {}, estimated: true };
    const prev = s.lastCost;
    s.lastCost = cost;
    const usd = prev === undefined ? (fromStart || this.ctx.priorResults(id) <= 1 ? cost : 0) : cost >= prev ? cost - prev : cost;
    return { models: usd > 0 ? { [fallbackModel]: { ...zeroTok(), usd } } : {}, estimated: true };
  }

  private record(sessionId: string, at: string, u: TurnUsage | undefined, cost: number | undefined, durationMs: number, seq: number, answers?: string[]) {
    const info = this.ctx.session(sessionId);
    const s = this.sessionRec(sessionId, info, at);
    s.liveFrom ??= seq;
    if (s.carriedV !== 1) s.carriedFrom ??= seq; // the first turn the carried-totals rule recorded (w2007): correctCarried leaves it and the rest alone
    if (isCoordinatorRole(s.role) && s.coordV !== 2) s.coordFrom ??= seq;
    const { models, estimated } = this.delta(s, sessionId, u, cost, info);
    // The messages this result answers (its `answers` uuids): one that arrived mid-turn is the next turn's, not this one's.
    const all = this.texts.get(sessionId) ?? [];
    const mine = answers?.length ? all.filter((t) => t.uuid && answers.includes(t.uuid)) : [];
    const used = mine.length ? mine : all;
    const rest = mine.length ? all.filter((t) => !mine.includes(t)) : [];
    if (rest.length) this.texts.set(sessionId, rest);
    else this.texts.delete(sessionId);
    const texts = used.map((t) => t.text);
    const total = sumTok(Object.values(models));
    const startMs = (Date.parse(at) || this.now()) - durationMs;
    const items = [...this.ctx.work()];
    const allocs = attribute(info ?? infoOfRecord(s), items, texts, startMs);
    const run = this.runOf(s, info, u, at);
    this.noteRun(s, at, run);
    const gemTurn = isGeminiTurn(u);
    let account = u?.account ?? this.accountOf(info);
    if (gemTurn && !isAgyAccountLabel(account)) {
      account = this.ctx.defaultAgySignIn?.(s.role, s.person) ?? account;
    }
    const gemMeasured = gemTurn && u?.agySource === 'measured';
    const turnEstimated = gemTurn ? !gemMeasured : estimated;
    this.add({ s, at, models, total, estimated: turnEstimated, meter: u?.meter, allocs, items, info, account });
    let gemUse: GemUse | undefined;
    if (gemTurn) {
      if (s.gemV !== 3) s.gemFrom ??= seq; // backfillGemini reads only the agy turns before it
      gemUse = {
        turns: 1,
        ms: durationMs,
        ctx: u?.agyCtxEnd ?? u?.main?.cr ?? 0,
        calls: u?.agyCalls ?? 1,
        in: total.in,
        cr: total.cr,
        out: total.out,
        estTurns: gemMeasured ? 0 : 1,
      };
      this.addGemTurn(s, at, account, gemUse, allocs, items);
    }
    this.logTurn({
      at,
      s: s.id,
      role: s.role,
      ...(s.machine ? { m: s.machine } : {}),
      ...(s.sandbox ? { sb: s.sandbox } : {}),
      ...(run.model ? { model: run.model } : {}),
      ...(run.effort ? { effort: run.effort } : {}),
      src: run.src,
      req: allocs.map((a) => [a.id, a.weight] as [string, number]),
      models: roundModels(models),
      ...(turnEstimated ? { est: true as const } : {}),
      ...(account && account !== UNRECORDED_ACCOUNT ? { acct: account } : {}),
      ...(gemUse ? { gem: gemUse } : {}),
    });
    this.changedOnly(
      allocs.map((a) => a.id),
      [s.id],
    );
  }

  /**
   * w9226: record a standalone Claude SDK call outside any AgentSession (e.g. MasterRouter, BugThreadWatch sdkJudge)
   * into its standing bucket so no vault-token spend is omitted.
   */
  recordSystem(bucketId: string, at: string, models: ModelTok, account: string | undefined, person: string | undefined, what: string) {
    const total = sumTok(Object.values(models));
    if (!(total.usd > 0 || allTokens(total) > 0)) return;
    const sid = `sys:${bucketId}`;
    let s = this.sessions.get(sid);
    if (!s) {
      s = { id: sid, role: 'standing', title: bucketTitle(bucketId), person, firstAt: at, lastAt: at, turns: 0, total: zeroTok(), models: {}, estimated: zeroTok(), requests: {}, cats: {}, calls: 0, ctxMax: 0, compactions: 0, fixV: 2, carriedV: 1, engineV: 2, gemV: 3 };
      this.sessions.set(sid, s);
    }
    const acct = account ?? UNRECORDED_ACCOUNT;
    const allocs: Alloc[] = [{ id: bucketId, weight: 1, how: 'bucket' }];
    this.add({ s, at, models, total, estimated: false, allocs, account: acct });
    const top = Object.entries(models).sort((a, b) => b[1].usd - a[1].usd)[0]?.[0];
    this.logTurn({
      at,
      s: sid,
      role: 'standing',
      ...(top ? { model: top } : {}),
      src: 'recorded',
      req: [[bucketId, 1]],
      models: roundModels(models),
      ...(acct !== UNRECORDED_ACCOUNT ? { acct } : {}),
      ev: what.slice(0, 80),
    });
    this.changedOnly([bucketId], [sid]);
  }

  /** w9226: read turn-log entries from `sinceMs` onward for quota calibration (both Claude USD and Gemini effective tokens). */
  readCalibrationTurns(sinceMs: number): CalibrationTurn[] {
    const out: CalibrationTurn[] = [];
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.turnDir).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort();
    } catch {
      return out;
    }
    const sinceMonth = new Date(sinceMs).toISOString().slice(0, 7);
    for (const key of this.calCache.keys()) {
      if (key.slice(0, 7) < sinceMonth) this.calCache.delete(key);
    }
    for (const f of files) {
      if (f.slice(0, 7) < sinceMonth) continue;
      const fullPath = path.join(this.turnDir, f);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      let entry = this.calCache.get(f);
      if (!entry || stat.size < entry.offset) {
        entry = { offset: 0, turns: [] };
        this.calCache.set(f, entry);
      }
      if (stat.size > entry.offset) {
        const toRead = stat.size - entry.offset;
        const buf = Buffer.allocUnsafe(toRead);
        let bytesRead = 0;
        let fd: number | undefined;
        try {
          fd = fs.openSync(fullPath, 'r');
          while (bytesRead < toRead) {
            const n = fs.readSync(fd, buf, bytesRead, toRead - bytesRead, entry.offset + bytesRead);
            if (n <= 0) break;
            bytesRead += n;
          }
        } catch {
          bytesRead = 0;
        } finally {
          if (fd !== undefined) {
            try {
              fs.closeSync(fd);
            } catch {
              /* ignore */
            }
          }
        }
        if (bytesRead > 0) {
          const slice = buf.subarray(0, bytesRead);
          const lastNl = slice.lastIndexOf(0x0a);
          const parseLen = lastNl >= 0 ? lastNl + 1 : 0;
          if (parseLen > 0) {
            const text = slice.subarray(0, parseLen).toString('utf8');
            for (const line of text.split('\n')) {
              if (!line) continue;
              try {
                const t = JSON.parse(line) as TurnLine;
                if (t.fix) continue;
                const atMs = Date.parse(t.at);
                if (!Number.isFinite(atMs)) continue;
                const acct = t.acct ?? '';
                if (t.gem && t.gem.turns > 0) {
                  const units = gemEffectiveTokens(t.gem);
                  if (units > 0) entry.turns.push({ atMs, account: acct, provider: 'gemini', units });
                } else {
                  const claudeUsd = Object.entries(t.models)
                    .filter(([m]) => engineOfModel(m) !== 'gemini')
                    .reduce((a, [, v]) => a + (v.usd ?? 0), 0);
                  if (claudeUsd > 0) entry.turns.push({ atMs, account: acct, provider: 'claude', units: claudeUsd });
                }
              } catch {
                /* a torn line */
              }
            }
            entry.offset += parseLen;
          }
        }
      }
      for (const t of entry.turns) {
        if (t.atMs >= sinceMs) out.push(t);
      }
    }
    return out;
  }

  /**
   * w8920: spend a session made outside its own turns (an ff-eval run the daemon ran on its credential, machine/evalRuns.ts):
   * added like one turn of the session, to the request(s) its current turn works on, and to the turn log with `ev` naming it.
   * The turn's own texts stay for its own result.
   */
  recordExtra(sessionId: string, at: string, models: ModelTok, what: string) {
    const total = sumTok(Object.values(models));
    if (!(total.usd > 0 || total.in || total.out || total.cr || total.cw)) return;
    const info = this.ctx.session(sessionId);
    const s = this.sessionRec(sessionId, info, at);
    const texts = (this.texts.get(sessionId) ?? []).map((t) => t.text);
    const items = [...this.ctx.work()];
    const allocs = attribute(info ?? infoOfRecord(s), items, texts, Date.parse(at) || this.now());
    this.add({ s, at, models, total, estimated: false, allocs, items, info, account: this.accountOf(info) });
    const top = Object.entries(models).sort((a, b) => b[1].usd - a[1].usd)[0]?.[0];
    this.logTurn({
      at,
      s: s.id,
      role: s.role,
      ...(s.machine ? { m: s.machine } : {}),
      ...(s.sandbox ? { sb: s.sandbox } : {}),
      ...(top ? { model: top } : {}),
      src: 'recorded',
      req: allocs.map((a) => [a.id, a.weight] as [string, number]),
      models: roundModels(models),
      ev: what.slice(0, 80),
    });
    this.changedOnly(
      allocs.map((a) => a.id),
      [s.id],
    );
  }

  /** The account a live turn ran on: its process's (ranAs, set at each process start), else a host session's account label. */
  private accountOf(info: SessionInfo | undefined): string {
    return info?.ranAs ?? (info ? this.ctx.accountLabel?.(info) : undefined) ?? UNRECORDED_ACCOUNT;
  }

  /** Add one turn's spend to its session and, by weight, to its requests. Also the backfill's entry (no account). */
  add(a: { s: SessionSpend; at: string; models: ModelTok; total: Tok; estimated: boolean; meter?: MeterTurn; allocs: Alloc[]; items?: readonly WorkItem[]; info?: SessionInfo; account?: string; accountMix?: Record<string, number>; sign?: 1 | -1 }) {
    const { s, at, allocs } = a;
    // sign -1 takes a turn back out (correctHistory, w1209): every figure is linear in it except the largest context and the dates
    const k = a.sign ?? 1;
    const total = k === 1 ? a.total : scaleTok(a.total, -1);
    const models = k === 1 ? a.models : addModels({}, a.models, -1);
    // the account(s) the turn ran on: one, or (a turn put back by correctHistory, whose account is not known) the session's own mix
    const parts: [string, number][] = a.accountMix ? Object.entries(a.accountMix) : [[a.account ?? UNRECORDED_ACCOUNT, 1]];
    for (const [acc, p] of parts) s.accounts = addModels(s.accounts ?? {}, { [acc]: total }, p);
    if (k === 1) {
      s.lastAt = at > s.lastAt ? at : s.lastAt;
      if (at < s.firstAt) s.firstAt = at;
    }
    s.turns += k;
    s.total = addTok(s.total, total);
    s.models = addModels(s.models, models);
    if (a.estimated) s.estimated = addTok(s.estimated, total);
    if (a.meter) {
      s.cats = addCats(s.cats, a.meter.cats, k);
      s.calls += a.meter.calls * k;
      if (k === 1) s.ctxMax = Math.max(s.ctxMax, a.meter.ctxMax);
      if (a.meter.compacted) s.compactions += k;
      if (a.meter.reread) s.reread = { n: (s.reread?.n ?? 0) + a.meter.reread.n * k, chars: (s.reread?.chars ?? 0) + a.meter.reread.chars * k, afterCompact: (s.reread?.afterCompact ?? 0) + a.meter.reread.afterCompact * k };
    }
    // w2018: a worker's dollars by phase and its pushes, by day (coordinators' turns have no phases worth reading)
    const phased = s.role === 'worker' && a.meter && (a.meter.phases || a.meter.pushes) ? a.meter : undefined;
    if (phased) s.phaseDays = addPhaseDay(s.phaseDays ?? {}, day(at), phased, k);
    for (const al of allocs) {
      const f = al.weight * k;
      const r = this.requestRec(al.id, a.items, at);
      if (k === 1) {
        r.lastAt = at > r.lastAt ? at : r.lastAt;
        if (at < r.firstAt) r.firstAt = at;
      }
      r.turns += f;
      r.total = addTok(r.total, scaleTok(a.total, f));
      r.models = addModels(r.models, a.models, f);
      for (const [acc, p] of parts) r.accounts = addModels(r.accounts ?? {}, { [acc]: a.total }, f * p);
      if (a.estimated) r.estimated = addTok(r.estimated, scaleTok(a.total, f));
      const d = day(at);
      r.days[d] = addTok(r.days[d] ?? zeroTok(), scaleTok(a.total, f));
      addToDay((r.modelDays ??= {}), d, a.models, f);
      addToDay((r.accountDays ??= {}), d, Object.fromEntries(parts.map(([acc, p]) => [acc, scaleTok(a.total, p)])), f);
      if (isCoordinatorRole(s.role) && !isBucket(al.id)) {
        const byDay = ((r.coordDays ??= {})[s.id] ??= {});
        byDay[d] = addTok(byDay[d] ?? zeroTok(), scaleTok(a.total, f));
      }
      const rs = (r.sessions[s.id] ??= { role: s.role, total: zeroTok(), models: {}, turns: 0, how: {} });
      rs.total = addTok(rs.total, scaleTok(a.total, f));
      rs.models = addModels(rs.models, a.models, f);
      rs.turns += f;
      rs.how[al.how] = (rs.how[al.how] ?? 0) + f;
      if (allocs.length > 1) rs.shared = (rs.shared ?? 0) + f;
      s.requests[al.id] = (s.requests[al.id] ?? 0) + a.total.usd * f;
      if (a.meter) {
        r.cats = addCats(r.cats, a.meter.cats, f);
        r.calls += a.meter.calls * f;
        if (a.meter.compacted) r.compactions += f;
        if (a.meter.reread) r.reread = { n: (r.reread?.n ?? 0) + a.meter.reread.n * f, chars: (r.reread?.chars ?? 0) + a.meter.reread.chars * f, afterCompact: (r.reread?.afterCompact ?? 0) + a.meter.reread.afterCompact * f };
      }
      if (phased) r.phaseDays = addPhaseDay(r.phaseDays ?? {}, day(at), phased, f);
    }
  }

  /**
   * w11792: the days before `modelDays` and `accountDays` were recorded, read back once from the turn log, which holds each live turn's
   * models, requests and (from w9226) account. A day is taken only when the log holds no more than the request's record of it (a
   * correction the log does not know of took some out) and no less than was recorded live; what the log lacks stays an estimate in the
   * reports. Read as a stream, so the loop is not held. Returns the request-days filled.
   */
  async rebuildPerDay(): Promise<number> {
    if (this.perDay) return 0;
    let files: string[] = [];
    try {
      files = (await fs.promises.readdir(this.turnDir)).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    type Logged = { models: ModelTok; accounts: ModelTok; fixed: boolean };
    const logged = new Map<string, Record<string, Logged>>();
    for (const f of files) {
      for await (const line of readline.createInterface({ input: fs.createReadStream(path.join(this.turnDir, f)), crlfDelay: Infinity })) {
        let t: TurnLine;
        try {
          t = JSON.parse(line) as TurnLine;
        } catch {
          continue; // a torn line
        }
        if (!t.at || !t.models || !t.req) continue;
        for (const [id, w] of t.req) {
          let byDay = logged.get(id);
          if (!byDay) logged.set(id, (byDay = {}));
          const e = (byDay[day(t.at)] ??= { models: {}, accounts: {}, fixed: false });
          e.models = addModels(e.models, t.models, w);
          if (t.fix) e.fixed = true;
          else if (t.acct) e.accounts = addModels(e.accounts, { [t.acct]: sumTok(Object.values(t.models)) }, w);
        }
      }
    }
    let n = 0;
    for (const [id, byDay] of logged) {
      const r = this.requests.get(id);
      if (!r) continue;
      for (const [d, e] of Object.entries(byDay)) {
        const had = r.days[d];
        if (!had) continue;
        const take = (days: Record<string, ModelTok>, m: ModelTok): boolean => {
          const got = positive(m);
          const sum = sumTok(Object.values(got));
          const now = sumTok(Object.values(days[d] ?? {}));
          if (!Object.keys(got).length || sum.usd > had.usd * 1.001 + 0.001 || sum.usd < now.usd || allTokens(sum) < allTokens(now)) return false;
          days[d] = got;
          return true;
        };
        if (take((r.modelDays ??= {}), e.models)) n++;
        // a correction's line names no account: that day's accounts stay an estimate
        if (!e.fixed) take((r.accountDays ??= {}), e.accounts);
      }
    }
    this.perDay = { at: new Date(this.now()).toISOString(), days: n };
    this.changed();
    return n;
  }

  /**
   * w11826: price existing recorded Gemini token counts in spend.json (recorded before w11826 with usd = 0) at official
   * Gemini API list rates (`listUsd`), preserving conservation across sessions, requests, days, models, accounts, and
   * coordination. Idempotent: only touches Gemini model entries with `usd === 0` and non-zero tokens.
   */
  repriceGemini(force = false): { sessions: number; requests: number; usd: number } {
    if (this.geminiPriced && !force) return { sessions: 0, requests: 0, usd: 0 };
    const addByWeight = (map: Record<string, Tok> | undefined, addUsd: number, filter: (k: string, t: Tok) => boolean): boolean => {
      if (!map || addUsd <= 0) return false;
      const entries = Object.entries(map).filter(([k, t]) => filter(k, t) && allTokens(t) > 0);
      if (!entries.length) return false;
      const weight = entries.reduce((a, [, t]) => a + allTokens(t), 0);
      if (weight <= 0) return false;
      for (const [, t] of entries) t.usd += addUsd * (allTokens(t) / weight);
      return true;
    };
    let sessionsFixed = 0;
    let requestsFixed = 0;
    let totalUsd = 0;
    for (const s of this.sessions.values()) {
      if (s.cum) s.cum = priceGeminiModels(s.cum);
      let sessAdd = 0;
      let gemTok = 0;
      for (const [m, t] of Object.entries(s.models)) {
        if (engineOfModel(m) !== 'gemini') continue;
        gemTok += allTokens(t);
        if (t.usd === 0 && allTokens(t) > 0) {
          const add = listUsd(m, t);
          t.usd = add;
          sessAdd += add;
        }
      }
      if (sessAdd <= 0) continue;
      s.total.usd += sessAdd;
      if (s.estimated.usd === 0 && allTokens(s.estimated) > 0 && gemTok > 0) {
        s.estimated.usd = sessAdd * Math.min(1, allTokens(s.estimated) / gemTok);
      }
      if (!addByWeight(s.accounts, sessAdd, (k, t) => isAgyAccountLabel(k) && t.usd === 0)) {
        addByWeight(s.accounts, sessAdd, (_k, t) => t.usd === 0);
      }
      sessionsFixed++;
    }
    for (const r of this.requests.values()) {
      const coordAdd = new Map<string, number>();
      for (const [sid, rs] of Object.entries(r.sessions)) {
        let rsAdd = 0;
        for (const [m, t] of Object.entries(rs.models)) {
          if (engineOfModel(m) === 'gemini' && t.usd === 0 && allTokens(t) > 0) {
            const add = listUsd(m, t);
            t.usd = add;
            rsAdd += add;
          }
        }
        if (rsAdd <= 0) continue;
        rs.total.usd += rsAdd;
        const sess = this.sessions.get(sid);
        if (sess) sess.requests[r.id] = (sess.requests[r.id] ?? 0) + rsAdd;
        if (isCoordinatorRole(rs.role)) coordAdd.set(sid, (coordAdd.get(sid) ?? 0) + rsAdd);
      }
      let reqAdd = 0;
      let gemTok = 0;
      for (const [m, t] of Object.entries(r.models)) {
        if (engineOfModel(m) !== 'gemini') continue;
        gemTok += allTokens(t);
        if (t.usd === 0 && allTokens(t) > 0) {
          const add = listUsd(m, t);
          t.usd = add;
          reqAdd += add;
        }
      }
      if (reqAdd <= 0) continue;
      r.total.usd += reqAdd;
      if (r.estimated.usd === 0 && allTokens(r.estimated) > 0 && gemTok > 0) {
        r.estimated.usd = reqAdd * Math.min(1, allTokens(r.estimated) / gemTok);
      }
      if (!addByWeight(r.accounts, reqAdd, (k, t) => isAgyAccountLabel(k) && t.usd === 0)) {
        addByWeight(r.accounts, reqAdd, (_k, t) => t.usd === 0);
      }
      let placedInDays = 0;
      const pricedDays = new Set<string>();
      for (const [d, md] of Object.entries(r.modelDays ?? {})) {
        let dayAdd = 0;
        for (const [m, t] of Object.entries(md)) {
          if (engineOfModel(m) === 'gemini' && t.usd === 0 && allTokens(t) > 0) {
            const add = listUsd(m, t);
            t.usd = add;
            dayAdd += add;
          }
        }
        if (dayAdd <= 0) continue;
        pricedDays.add(d);
        placedInDays += dayAdd;
        if (r.days[d]) r.days[d].usd += dayAdd;
        if (r.accountDays?.[d]) {
          if (!addByWeight(r.accountDays[d], dayAdd, (k, t) => isAgyAccountLabel(k) && t.usd === 0)) {
            addByWeight(r.accountDays[d], dayAdd, (_k, t) => t.usd === 0);
          }
        }
      }
      const rem = reqAdd - placedInDays;
      if (rem > 1e-6) {
        if (
          !addByWeight(r.days, rem, (d, t) => !pricedDays.has(d) && t.usd === 0) &&
          !addByWeight(r.days, rem, (d) => !pricedDays.has(d))
        ) {
          addByWeight(r.days, rem, () => true);
        }
      }
      for (const [sid, cAdd] of coordAdd) {
        const cDays = r.coordDays?.[sid];
        if (!cDays) continue;
        if (!addByWeight(cDays, cAdd, (_d, t) => t.usd === 0)) {
          addByWeight(cDays, cAdd, () => true);
        }
      }
      requestsFixed++;
      totalUsd += reqAdd;
    }
    this.geminiPriced = {
      at: new Date(this.now()).toISOString(),
      sessions: (this.geminiPriced?.sessions ?? 0) + sessionsFixed,
      requests: (this.geminiPriced?.requests ?? 0) + requestsFixed,
      usd: Math.round(((this.geminiPriced?.usd ?? 0) + totalUsd) * 100) / 100,
    };
    if (sessionsFixed || requestsFixed || !force) this.changed();
    return { sessions: sessionsFixed, requests: requestsFixed, usd: totalUsd };
  }

  private requestRec(id: string, items: readonly WorkItem[] | undefined, at: string): RequestSpend {
    let r = this.requests.get(id);
    if (!r) {
      const w = (items ?? [...this.ctx.work()]).find((x) => x.id.toLowerCase() === id);
      r = { id, title: w?.title ?? bucketTitle(id), kind: w ? kindOfWork(w) : isBucket(id) ? 'overhead' : 'other', ...(w ? { project: projectOfWork(w, this.ctx.defaultProject) } : {}), firstAt: at, lastAt: at, turns: 0, total: zeroTok(), models: {}, estimated: zeroTok(), sessions: {}, cats: {}, calls: 0, compactions: 0, days: {}, ...(w ? { filedAt: w.createdAt } : {}) };
      this.requests.set(id, r);
    }
    return r;
  }

  /** The ledger moved on: titles, kinds, status and when each request closed. Called when someone looks, and every few minutes. */
  syncWork() {
    const byId = new Map<string, WorkItem>();
    for (const w of this.ctx.work()) byId.set(w.id.toLowerCase(), w);
    // Only the records that moved are serialized again (w10825): one title change rewrote all ~25k.
    const moved = new Set<string>();
    for (const r of this.requests.values()) {
      if (isBucket(r.id)) continue;
      const w = byId.get(r.id);
      if (!w) {
        // Dropped from the ledger a week after it closed: it was closed by then.
        if (!r.closedAt) {
          r.closedAt = r.lastAt;
          moved.add(r.id);
        }
        continue;
      }
      const open = (WORK_OPEN as readonly string[]).includes(w.status) || w.status === 'stalled';
      const person = w.requesters.map((x) => x.displayName).join(', ');
      const project = projectOfWork(w, this.ctx.defaultProject);
      const kind = kindOfWork(w);
      if (r.title !== w.title || r.status !== w.status || r.person !== person || r.project !== project || r.kind !== kind) moved.add(r.id);
      r.title = w.title;
      r.status = w.status;
      r.person = person;
      r.project = project;
      r.kind = kind;
      if (!r.filedAt && w.createdAt) {
        r.filedAt = w.createdAt;
        moved.add(r.id);
      }
      if (open) {
        if (r.closedAt) {
          r.closedAt = undefined;
          moved.add(r.id);
        }
      } else if (!r.closedAt) {
        r.closedAt = w.updatedAt;
        moved.add(r.id);
      }
    }
    if (moved.size) this.changedOnly(moved, []);
  }

  // ---- backfill

  /**
   * Fill in a session whose turns ran before this store existed, from its transcript (w859). Dollars are the recorded per-turn
   * cost (the result lines' total_cost_usd, differenced), as the SDK reported it; the tokens and the model split are
   * ESTIMATES: the transcript does not hold them. A turn's output tokens are guessed from the characters the agent wrote, what
   * it wrote and read is what the next call wrote to the cache, and the rest of the dollars is cache reads at the model's list
   * price. Every backfilled number is in `estimated`. Only the events before the first one recorded live are used, so a turn
   * is never counted twice. Returns the turns and dollars added.
   */
  backfillSession(sessionId: string, events: readonly TranscriptEvent[], info: SessionInfo | undefined): { turns: number; usd: number } {
    const existing = this.sessions.get(sessionId);
    if (existing?.backfilled || this.backfillNone.has(sessionId)) return { turns: 0, usd: 0 };
    const limit = existing?.liveFrom ?? Infinity;
    const items = [...this.ctx.work()];
    const model = info?.model ?? 'unknown';
    let texts: string[] = [];
    let outChars = 0;
    let freshChars = 0;
    let prevCost: number | undefined;
    let turns = 0;
    let usd = 0;
    let s: SessionSpend | undefined = existing;
    for (const e of events) {
      if (e.seq >= limit) break;
      if (e.kind === 'user') {
        texts.push(e.text.slice(0, PROMPT_CHARS));
        freshChars += charsOf(e);
      } else if (e.kind === 'assistant' || e.kind === 'thinking') outChars += charsOf(e);
      else if (e.kind === 'tool_use') outChars += charsOf(e);
      else if (e.kind === 'tool_result') freshChars += charsOf(e);
      else if (e.kind === 'result') {
        s ??= this.sessionRec(sessionId, info, e.t);
        let d = backfillTurnUsd(e.costUsd, prevCost);
        prevCost = e.costUsd;
        // A resumed session's first result may carry the earlier spend: the session's own total bounds what is believable.
        if (info && info.costUsd > 0 && d > info.costUsd * 1.05) d = info.costUsd;
        const tok = d > 0 ? estimateTurn(model, d, outChars, freshChars) : zeroTok();
        const startMs = (Date.parse(e.t) || 0) - e.durationMs;
        const allocs = attribute(info, items, texts, startMs);
        if (d > 0) {
          this.add({ s, at: e.t, models: { [model]: tok }, total: tok, estimated: true, allocs, items, info });
          for (const al of allocs) {
            const r = this.requests.get(al.id);
            if (r) r.sessions[sessionId].how.backfill = (r.sessions[sessionId].how.backfill ?? 0) + al.weight;
          }
          usd += d;
        } else s.turns++;
        turns++;
        texts = [];
        outChars = 0;
        freshChars = 0;
      }
    }
    if (s) {
      s.backfilled = true;
      s.lastCost ??= prevCost;
    } else this.backfillNone.add(sessionId); // no turn: nothing to record, and nothing to read again (w2026)
    this.changed();
    return { turns, usd };
  }

  /**
   * Record the turns the old rules got wrong again by the current rules (w1209; lothsahn: "The billing needs to be accurate so we can
   * optimize."). Two rules changed on 2026-10-13 (`RULES_FROM_MS`): a restart's first result no longer counts the CLI's whole running total
   * as one turn (w1161: about $200 each for the dispatcher and each orchestrator, per restart, and the same for every resumed worker), and an
   * id cited in parentheses in a harness notice no longer bills the turn to that request (w1160: w605's $1,836). The session's transcript is
   * replayed twice, by the old rules and by the current ones; for each live-recorded turn before then that the two read differently, the
   * old reading is taken out of the record and the current one put in, so the session and every request it touched change by the
   * difference and nothing else. The category figures (`cats`) come from the calls' own usage and do not move with the cost rule.
   * Guarded: the replay must explain the session's recorded total within 5% (backfilled turns are replayed the same way), else nothing is
   * changed and the reason is returned. Once per session (`fixV` 1). Returns what it did.
   */
  correctHistory(sessionId: string, events: readonly TranscriptEvent[] | undefined, info: SessionInfo | undefined): { removedUsd: number; movedUsd: number; turns: number; skipped?: string } {
    const none = { removedUsd: 0, movedUsd: 0, turns: 0 };
    const s = this.sessions.get(sessionId);
    if (!s || s.fixV === 2) return none;
    // fixV 1 (the first release) corrected the live-recorded turns; this one also looks at the backfilled ones, so a session that release corrected is not corrected twice
    const liveDone = s.fixApplied === true;
    s.fixV = 2;
    this.changed();
    if (!events?.length) return { ...none, skipped: 'no transcript' };
    const items = [...this.ctx.work()];
    const known = new Set(this.requests.keys());
    const scL = { models: {} } as SessionSpend;
    const scN = { models: {} } as SessionSpend;
    const liveFrom = s.liveFrom ?? Infinity;
    const diffs: { at: string; mL: ModelTok; mN: ModelTok; tL: Tok; tN: Tok; AL: Alloc[]; AN: Alloc[]; meter?: MeterTurn; estimated?: boolean; backfill?: boolean }[] = [];
    let replayed = 0;
    let pending: { uuid?: string; text: string }[] = [];
    // the backfill's own reading (backfillSession): the recorded cost totals differenced, tokens estimated from the characters
    let prevCost: number | undefined;
    let outChars = 0;
    let freshChars = 0;
    const model = info?.model ?? 'unknown';
    for (const e of events) {
      if (e.kind === 'assistant' || e.kind === 'thinking') outChars += charsOf(e);
      else if (e.kind === 'tool_use') outChars += charsOf(e);
      else if (e.kind === 'tool_result') freshChars += charsOf(e);
      if (e.kind === 'user') {
        pending.push({ uuid: e.uuid, text: e.text.slice(0, PROMPT_CHARS) });
        freshChars += charsOf(e);
      } else if (e.kind === 'result' && e.seq < liveFrom) {
        // A turn backfilled from the cost totals. Before w1161 the portal's own total doubled at a restart (it added the CLI's whole running
        // total to its own), so the turn after a restart read as the running total again: a turn that costs as much as the session had cost
        // so far, from $20 up, is that and nothing else (a real turn cannot), and what it really cost is what is left over.
        const before = prevCost ?? 0;
        let dOld = e.costUsd >= before ? e.costUsd - before : e.costUsd;
        prevCost = e.costUsd;
        if (info && info.costUsd > 0 && dOld > info.costUsd * 1.05) dOld = info.costUsd;
        const restart = before >= 20 && e.costUsd >= before && dOld >= before * 0.9;
        const dNew = restart ? Math.max(0, dOld - before) : dOld;
        replayed += dOld;
        const mine = e.answers?.length ? pending.filter((t) => t.uuid && e.answers!.includes(t.uuid)) : [];
        const used = mine.length ? mine : pending;
        pending = mine.length ? pending.filter((t) => !mine.includes(t)) : [];
        if (dNew !== dOld) {
          const tokOld = dOld > 0 ? estimateTurn(model, dOld, outChars, freshChars) : zeroTok();
          const tokNew = dNew > 0 ? estimateTurn(model, dNew, outChars, freshChars) : zeroTok();
          const startMs = (Date.parse(e.t) || 0) - e.durationMs;
          const texts = used.map((t) => t.text);
          diffs.push({ at: e.t, mL: { [model]: tokOld }, mN: { [model]: tokNew }, tL: tokOld, tN: tokNew, AL: attribute(info ?? infoOfRecord(s), items, texts, startMs, known, true, false), AN: attribute(info ?? infoOfRecord(s), items, texts, startMs, known, false, false), estimated: true, backfill: true });
        }
        outChars = 0;
        freshChars = 0;
      } else if (e.kind === 'result') {
        const old = (Date.parse(e.t) || 0) < RULES_FROM_MS;
        const mL = this.delta(scL, sessionId, e.usage, e.costUsd, info, true, true).models;
        const mN = this.delta(scN, sessionId, e.usage, e.costUsd, info, true, false).models;
        const mine = e.answers?.length ? pending.filter((t) => t.uuid && e.answers!.includes(t.uuid)) : [];
        const used = mine.length ? mine : pending;
        pending = mine.length ? pending.filter((t) => !mine.includes(t)) : [];
        const tL = sumTok(Object.values(mL));
        const tN = sumTok(Object.values(mN));
        replayed += old && !liveDone ? tL.usd : tN.usd;
        outChars = 0;
        freshChars = 0;
        if (!old || liveDone) continue;
        const startMs = (Date.parse(e.t) || 0) - e.durationMs;
        const texts = used.map((t) => t.text);
        const AL = attribute(info ?? infoOfRecord(s), items, texts, startMs, known, true, false);
        const AN = attribute(info ?? infoOfRecord(s), items, texts, startMs, known, false, false);
        const sameAlloc = AL.length === AN.length && AL.every((x, i) => x.id === AN[i].id && Math.abs(x.weight - AN[i].weight) < 1e-9);
        if (sameAlloc && Math.abs(tL.usd - tN.usd) < 1e-9) continue;
        diffs.push({ at: e.t, mL, mN, tL, tN, AL, AN, meter: e.usage?.meter });
      }
    }
    if (!diffs.length) return none;
    if (!(s.total.usd > 0) || Math.abs(replayed - s.total.usd) > s.total.usd * 0.05) return { ...none, skipped: `the replay reads $${replayed.toFixed(2)} where the record holds $${s.total.usd.toFixed(2)}` };
    // the turns' accounts are not in the transcript: spread by the mix the session ran on, so no account goes below what it spent
    const accTotal = Object.values(s.accounts ?? {}).reduce((x, t) => x + Math.max(0, t.usd), 0);
    const accountMix = accTotal > 0 ? Object.fromEntries(Object.entries(s.accounts!).filter(([, t]) => t.usd > 0).map(([k, t]) => [k, t.usd / accTotal])) : undefined;
    let removedUsd = 0;
    let movedUsd = 0;
    for (const d of diffs) {
      this.add({ s, at: d.at, models: d.mL, total: d.tL, estimated: d.estimated ?? false, meter: d.meter, allocs: d.AL, items, accountMix, sign: -1 });
      this.add({ s, at: d.at, models: d.mN, total: d.tN, estimated: d.estimated ?? false, meter: d.meter, allocs: d.AN, items, accountMix, sign: 1 });
      removedUsd += d.tL.usd - d.tN.usd;
      if (d.AL.length !== d.AN.length || d.AL.some((x, i) => x.id !== d.AN[i].id)) movedUsd += d.tN.usd;
    }
    if (diffs.some((d) => !d.backfill) || liveDone) s.fixApplied = true;
    s.acctV = 1;
    if (isCoordinatorRole(s.role)) s.coordV = undefined; // its days are rebuilt from the corrected record
    this.changed();
    return { removedUsd, movedUsd, turns: diffs.length };
  }

  /**
   * Take the carried running totals back out of the turns that were billed them (w2007): a live turn the current rules
   * (`delta`, carriedTotals) read as its own main loop's usage, and a backfilled one whose cost total dropped to no less than half
   * (`backfillTurnUsd`). Each is taken out of the session and its requests as the old rule recorded it and put back by the new one,
   * on the same requests and day, so coordination moves with it. The live turns from `RULES_FROM_MS` on only: before it the record
   * holds the rules correctHistory replays. The replay reads only messages and results (`events`: Store.scanTranscript), so a
   * coordinator's gigabyte transcript is read in pieces. A backfilled turn's tokens were estimated from characters this replay does
   * not read: it comes out as cache reads, the dollars exact. Guarded: what comes out must be in the session and in each request,
   * else nothing changes. Once per session (`carriedV` 1).
   */
  async correctCarried(sessionId: string, events: AsyncIterable<TranscriptEvent> | undefined, info: SessionInfo | undefined): Promise<{ removedUsd: number; turns: number; skipped?: string }> {
    const none = { removedUsd: 0, turns: 0 };
    const s = this.sessions.get(sessionId);
    if (!s || s.carriedV === 1) return none;
    s.carriedV = 1;
    this.changed();
    if (!events) return { ...none, skipped: 'no transcript' };
    const items = [...this.ctx.work()];
    const known = new Set(this.requests.keys());
    const who = info ?? infoOfRecord(s);
    const model = info?.model ?? Object.keys(s.models)[0] ?? 'unknown';
    const scO = { models: {} } as SessionSpend;
    const scN = { models: {} } as SessionSpend;
    const liveFrom = s.liveFrom ?? Infinity;
    const until = s.carriedFrom ?? Infinity;
    const diffs: { at: string; mO: ModelTok; mN: ModelTok; tO: Tok; tN: Tok; estO: boolean; allocs: Alloc[] }[] = [];
    let pending: { uuid?: string; text: string }[] = [];
    let prevCost: number | undefined;
    for await (const e of events) {
      if (e.kind === 'user') {
        pending = [...pending, { uuid: e.uuid, text: e.text.slice(0, PROMPT_CHARS) }].slice(-12);
        continue;
      }
      if (e.kind !== 'result') continue;
      if (e.seq >= until) break; // recorded by the carried-totals rule already
      const mine = e.answers?.length ? pending.filter((t) => t.uuid && e.answers!.includes(t.uuid)) : [];
      const used = mine.length ? mine : pending;
      pending = mine.length ? pending.filter((t) => !mine.includes(t)) : [];
      const startMs = (Date.parse(e.t) || 0) - e.durationMs;
      const allocsOf = () => attribute(who, items, used.map((t) => t.text), startMs, known);
      if (e.seq < liveFrom) {
        const before = prevCost;
        prevCost = e.costUsd;
        if (before === undefined || e.costUsd >= before || e.costUsd < before * 0.5) continue; // both readings agree
        let dOld = e.costUsd;
        if (info && info.costUsd > 0 && dOld > info.costUsd * 1.05) dOld = info.costUsd;
        const tO = estimateTurn(model, dOld, 0, 0);
        diffs.push({ at: e.t, mO: { [model]: tO }, mN: {}, tO, tN: zeroTok(), estO: true, allocs: allocsOf() });
        continue;
      }
      const o = this.delta(scO, sessionId, e.usage, e.costUsd, info, true, false, false);
      const n = this.delta(scN, sessionId, e.usage, e.costUsd, info, true, false, true);
      if ((Date.parse(e.t) || 0) < RULES_FROM_MS) continue;
      const tO = sumTok(Object.values(o.models));
      const tN = sumTok(Object.values(n.models));
      if (Math.abs(tO.usd - tN.usd) < 1e-9 && Math.abs(tO.cr - tN.cr) < 1) continue;
      diffs.push({ at: e.t, mO: o.models, mN: n.models, tO, tN, estO: o.estimated, allocs: allocsOf() });
    }
    if (!diffs.length) return none;
    // what comes out must be there: in the session, and in each request it goes back to
    const out = new Map<string, number>();
    let removedUsd = 0;
    for (const d of diffs) {
      removedUsd += d.tO.usd - d.tN.usd;
      for (const al of d.allocs) out.set(al.id, (out.get(al.id) ?? 0) + (d.tO.usd - d.tN.usd) * al.weight);
    }
    if (removedUsd > s.total.usd + 0.01) return { ...none, skipped: `the replay takes out $${removedUsd.toFixed(2)} where the session holds $${s.total.usd.toFixed(2)}` };
    for (const [id, usd] of out) {
      const have = this.requests.get(id)?.total.usd ?? 0;
      if (usd > have + 0.01) return { ...none, skipped: `the replay takes $${usd.toFixed(2)} out of ${id}, which holds $${have.toFixed(2)}` };
    }
    const accTotal = Object.values(s.accounts ?? {}).reduce((x, t) => x + Math.max(0, t.usd), 0);
    const accountMix = accTotal > 0 ? Object.fromEntries(Object.entries(s.accounts!).filter(([, t]) => t.usd > 0).map(([k, t]) => [k, t.usd / accTotal])) : undefined;
    for (const d of diffs) {
      this.add({ s, at: d.at, models: d.mO, total: d.tO, estimated: d.estO, allocs: d.allocs, items, accountMix, sign: -1 });
      this.add({ s, at: d.at, models: d.mN, total: d.tN, estimated: true, allocs: d.allocs, items, accountMix, sign: 1 });
    }
    this.changed();
    return { removedUsd, turns: diffs.length };
  }

  /** w9202: an agy turn's proxies on its session and, by weight, its requests. */
  private addGemTurn(s: SessionSpend, at: string, account: string, g: GemUse, allocs: Alloc[], items: readonly WorkItem[] | undefined) {
    const d = day(at);
    s.gem = addGem(s.gem, d, account, g);
    for (const al of allocs) {
      const r = this.requestRec(al.id, items, at);
      r.gem = addGem(r.gem, d, account, g, al.weight);
    }
  }

  /**
   * w9202 / w9226: the agy turns a session ran before live per-call tracking (`gemV` 3), from its transcript:
   * counts per-turn model calls and output characters from `assistant`/`thinking`/`tool_use` events so multi-call worker
   * turns are not undercounted by ending-context alone, and resolves sign-ins from `Antigravity sign-in ...`, `agy:...`,
   * `info.ranAs`, `info.account`, or `defaultAgySignIn`. When upgrading from v1/v2 (including long-lived sessions that
   * already had live turns at `gemFrom`), rebuilds `s.gem` cleanly from the full transcript so no v1 `sign-in not recorded`
   * rows or double-counted turns remain.
   */
  async backfillGemini(sessionId: string, events: AsyncIterable<TranscriptEvent> | undefined, info: SessionInfo | undefined): Promise<{ turns: number; ms: number }> {
    const none = { turns: 0, ms: 0 };
    const s = this.sessions.get(sessionId);
    if (!s || s.gemV === 3) return none;
    const isUpgrade = s.gemV === 1 || s.gemV === 2;
    s.gemV = 3;
    this.changed();
    if ((!mayHoldGemini(s) && !s.gem) || !events) return none;
    const items = [...this.ctx.work()];
    const known = new Set(this.requests.keys());
    const who = info ?? infoOfRecord(s);
    const logged = this.loggedTurns(sessionId);
    const agyAccts = Object.keys(s.accounts ?? {}).filter((k) => isAgyAccountLabel(k));
    const fallbackAccount =
      (agyAccts.length === 1 ? agyAccts[0] : undefined) ??
      (isAgyAccountLabel(info?.ranAs) ? info!.ranAs : undefined) ??
      (info?.account?.startsWith('agy:') ? `account ${info.account}` : undefined) ??
      this.ctx.defaultAgySignIn?.(s.role, s.person) ??
      'agy (sign-in not recorded)';
    // When upgrading an existing v1/v2 session, replay the full transcript (live turns carry measured e.usage) so we can
    // replace s.gem cleanly without leaving v1 "sign-in not recorded" rows or double-counting pre-gemFrom turns.
    const until = isUpgrade ? Infinity : (s.gemFrom ?? Infinity);
    let pending: { uuid?: string; text: string }[] = [];
    let turnCalls = 0;
    let turnOutChars = 0;
    let prevCtx = 0;
    let lastKind = '';
    const entries: { at: string; account: string; gem: GemUse; allocs: Alloc[] }[] = [];
    let turns = 0;
    let ms = 0;
    for await (const e of events) {
      if (e.kind === 'user') {
        pending = [...pending, { uuid: e.uuid, text: e.text.slice(0, PROMPT_CHARS) }].slice(-12);
        lastKind = 'user';
        continue;
      }
      if (e.kind === 'assistant' || e.kind === 'thinking') {
        turnOutChars += e.text.length;
        if (lastKind !== 'assistant' && lastKind !== 'thinking' && lastKind !== 'tool_use') turnCalls++;
        lastKind = e.kind;
        continue;
      }
      if (e.kind === 'tool_use') {
        try { turnOutChars += Math.min(20_000, JSON.stringify(e.input ?? {}).length); } catch { /* ignore */ }
        if (lastKind !== 'assistant' && lastKind !== 'thinking' && lastKind !== 'tool_use') turnCalls++;
        lastKind = 'tool_use';
        continue;
      }
      if (e.kind === 'tool_result') {
        lastKind = 'tool_result';
        continue;
      }
      if (e.kind !== 'result') continue;
      const mine = e.answers?.length ? pending.filter((t) => t.uuid && e.answers!.includes(t.uuid)) : [];
      const used = mine.length ? mine : pending;
      pending = mine.length ? pending.filter((t) => !mine.includes(t)) : [];
      const callsThisTurn = Math.max(1, turnCalls);
      const outCharsThisTurn = turnOutChars;
      turnCalls = 0;
      turnOutChars = 0;
      lastKind = 'result';
      if (e.seq >= until) break;
      if (!isGeminiTurn(e.usage)) continue;
      const ctxEnd = e.usage?.agyCtxEnd ?? e.usage?.main?.cr ?? 0;
      const hasMeasured = e.usage?.agySource === 'measured' && e.usage.main && (e.usage.main.in + e.usage.main.cr + e.usage.main.out > 0);
      const gemInTok = hasMeasured ? e.usage!.main!.in : 0;
      const gemCrTok = hasMeasured
        ? e.usage!.main!.cr
        : callsThisTurn > 1 && prevCtx > 0
          ? Math.round(callsThisTurn * ((prevCtx + ctxEnd) / 2))
          : callsThisTurn * ctxEnd;
      const gemOutTok = hasMeasured ? e.usage!.main!.out : Math.round(outCharsThisTurn * OUTPUT_TOKENS_PER_CHAR);
      prevCtx = ctxEnd;
      const acct = (e.usage?.account && isAgyAccountLabel(e.usage.account) ? e.usage.account : undefined) ?? fallbackAccount;
      const req = logged.get(e.t)?.req;
      const startMs = (Date.parse(e.t) || 0) - e.durationMs;
      const allocs: Alloc[] = req ? req.filter(([id]) => known.has(id)).map(([id, weight]) => ({ id, weight, how: (isBucket(id) ? 'bucket' : 'message') as How })) : attribute(who, items, used.map((t) => t.text), startMs, known);
      entries.push({
        at: e.t,
        account: acct,
        gem: { turns: 1, ms: e.durationMs, ctx: ctxEnd, calls: hasMeasured ? (e.usage?.agyCalls ?? callsThisTurn) : callsThisTurn, in: gemInTok, cr: gemCrTok, out: gemOutTok, estTurns: hasMeasured ? 0 : 1 },
        allocs,
      });
      turns++;
      ms += e.durationMs;
    }
    if (turns) {
      if (isUpgrade && s.gem) {
        const oldDays = s.gem;
        s.gem = undefined;
        s.gemFrom = undefined;
        for (const r of this.requests.values()) {
          if (!r.gem || !(sessionId in r.sessions)) continue;
          const share = Object.keys(r.sessions).length === 1 ? 1 : Math.min(1, (r.sessions[sessionId]?.turns ?? 0) / Math.max(1, s.turns));
          for (const [d, accts] of Object.entries(oldDays)) {
            if (!r.gem[d]) continue;
            for (const [a, g] of Object.entries(accts)) {
              const cur = r.gem[d][a];
              if (!cur) continue;
              const f = (cur.calls ?? 0) === 0 ? 1 : share;
              const next: GemUse = {
                turns: Math.max(0, cur.turns - g.turns * f),
                ms: Math.max(0, cur.ms - g.ms * f),
                ctx: Math.max(0, cur.ctx - g.ctx * f),
                ...((cur.calls ?? 0) > 0 ? { calls: Math.max(0, (cur.calls ?? 0) - (g.calls ?? 0) * f) } : {}),
                ...((cur.in ?? 0) > 0 ? { in: Math.max(0, (cur.in ?? 0) - (g.in ?? 0) * f) } : {}),
                ...((cur.cr ?? 0) > 0 ? { cr: Math.max(0, (cur.cr ?? 0) - (g.cr ?? 0) * f) } : {}),
                ...((cur.out ?? 0) > 0 ? { out: Math.max(0, (cur.out ?? 0) - (g.out ?? 0) * f) } : {}),
                ...((cur.estTurns ?? 0) > 0 ? { estTurns: Math.max(0, (cur.estTurns ?? 0) - (g.estTurns ?? 0) * f) } : {}),
              };
              if (next.turns <= 1e-6 && next.ms <= 1e-6) delete r.gem[d][a];
              else r.gem[d][a] = next;
            }
            if (!Object.keys(r.gem[d]).length) delete r.gem[d];
          }
          if (!Object.keys(r.gem).length) delete r.gem;
        }
      }
      for (const ent of entries) this.addGemTurn(s, ent.at, ent.account, ent.gem, ent.allocs, items);
      this.changed();
    }
    return { turns, ms };
  }

  /**
   * w9202: take back what a session that switches engines was billed twice. Until w9202 each result replaced the session's
   * running totals, so an agy turn (Gemini, $0) dropped Claude's and the next Claude turn was billed Claude's whole running
   * total: the dispatcher's turns in December read about $2,580 each, billed to whatever requests they named. The transcript is
   * replayed by the old rule and the new one (`delta`, engineAware); every turn the two read differently is taken out as the old
   * rule recorded it and put back as the new one reads it, on the requests and day the turn log recorded for it (else the
   * attribution rule), on the session's largest Claude account (the turn ran on Claude; the log keeps no account). The session's
   * running totals are left as the replay ends, so its next turn is read right. Guarded like correctCarried: what comes out must
   * be in the session and in each request, else nothing changes. Only a session that billed two engines needs the replay; the
   * rest are marked. Once per session (`engineV` 1).
   *
   * Version 2 (`engineV` 2): what comes out is what the turn log says the turn was billed (net of fix lines already written), not
   * what the replay of the old rule reads: on 2026-12-14 the first run's replay asked $7,735 of the dispatcher's no-request bucket,
   * which holds $6,260, and the guard left the dispatcher as recorded. A turn the log does not hold is left alone; a request that
   * holds less than its share gives what it holds (the session still gives the whole). A session version 1 already read is read
   * again only when it ran agy turns (`gem`).
   */
  async correctEngineSwitch(sessionId: string, events: AsyncIterable<TranscriptEvent> | undefined, info: SessionInfo | undefined): Promise<{ removedUsd: number; turns: number; skipped?: string; capped?: string }> {
    const none = { removedUsd: 0, turns: 0 };
    const s = this.sessions.get(sessionId);
    if (!s || s.engineV === 2) return none;
    const again = s.engineV === 1;
    s.engineV = 2;
    this.changed();
    if (!engineReplayDue(s, again)) return none;
    if (!events) return { ...none, skipped: 'no transcript' };
    const items = [...this.ctx.work()];
    const known = new Set(this.requests.keys());
    const logged = this.loggedTurns(sessionId, true);
    let unlogged = 0;
    const scO = { models: {} } as SessionSpend;
    const scN = { models: {} } as SessionSpend;
    const liveFrom = s.liveFrom ?? Infinity;
    const diffs: { at: string; mO: ModelTok; mN: ModelTok; tO: Tok; tN: Tok; allocs: Alloc[]; line?: TurnLine }[] = [];
    let pending: { uuid?: string; text: string }[] = [];
    for await (const e of events) {
      if (e.kind === 'user') {
        pending = [...pending, { uuid: e.uuid, text: e.text.slice(0, PROMPT_CHARS) }].slice(-12);
        continue;
      }
      if (e.kind !== 'result') continue;
      const mine = e.answers?.length ? pending.filter((t) => t.uuid && e.answers!.includes(t.uuid)) : [];
      pending = mine.length ? pending.filter((t) => !mine.includes(t)) : [];
      if (e.seq < liveFrom) continue; // backfilled from cost totals, not read here
      const o = this.delta(scO, sessionId, e.usage, e.costUsd, info, true, false, true, false);
      const n = this.delta(scN, sessionId, e.usage, e.costUsd, info, true, false, true, true);
      const tO = sumTok(Object.values(o.models));
      const tN = sumTok(Object.values(n.models));
      if (Math.abs(tO.usd - tN.usd) < 1e-9 && Math.abs(tO.cr - tN.cr) < 1 && Math.abs(tO.in - tN.in) < 1) continue;
      // what the turn was billed, from the turn log (net of corrections already logged): the old rule's replay is only the cue
      const line = logged.get(e.t);
      if (!line) {
        unlogged++;
        continue;
      }
      const tL = sumTok(Object.values(line.models));
      if (tL.usd <= tN.usd + 0.005) continue; // billed no more than its own rise: nothing to take out
      const allocs: Alloc[] = line.req.filter(([id]) => known.has(id)).map(([id, weight]) => ({ id, weight, how: (isBucket(id) ? 'bucket' : 'message') as How }));
      diffs.push({ at: e.t, mO: line.models, mN: n.models, tO: tL, tN, allocs, line });
    }
    if (scN.cum) s.cum = scN.cum; // the session's running totals by engine, for its next turn
    if (!diffs.length) return none;
    const out = new Map<string, number>();
    let removedUsd = 0;
    for (const d of diffs) {
      removedUsd += d.tO.usd - d.tN.usd;
      for (const al of d.allocs) out.set(al.id, (out.get(al.id) ?? 0) + (d.tO.usd - d.tN.usd) * al.weight);
    }
    if (removedUsd > s.total.usd + 0.01) return { ...none, skipped: `the replay takes out $${removedUsd.toFixed(2)} where the session holds $${s.total.usd.toFixed(2)}` };
    // a request that holds less than its share gives what it holds (never below zero); the session gives the whole
    const share = new Map<string, number>();
    const caps: string[] = [];
    for (const [id, usd] of out) {
      const have = Math.max(0, this.requests.get(id)?.total.usd ?? 0);
      if (usd > have + 0.01) {
        share.set(id, usd > 0 ? have / usd : 0);
        caps.push(`${id} gave $${have.toFixed(2)} of $${usd.toFixed(2)}`);
      }
    }
    if (share.size) for (const d of diffs) d.allocs = d.allocs.map((a) => (share.has(a.id) ? { ...a, weight: a.weight * share.get(a.id)! } : a));
    const account = Object.entries(s.accounts ?? {})
      .filter(([k]) => !k.startsWith('agy:'))
      .sort((x, y) => y[1].usd - x[1].usd)[0]?.[0];
    for (const d of diffs) {
      this.add({ s, at: d.at, models: d.mO, total: d.tO, estimated: false, allocs: d.allocs, items, account, sign: -1 });
      this.add({ s, at: d.at, models: d.mN, total: d.tN, estimated: false, allocs: d.allocs, items, account, sign: 1 });
      // the export sums the turn log: a line that takes the difference back out, on the same requests
      const back = addModels(addModels({}, d.mN), d.mO, -1);
      const l = d.line;
      this.logTurn({ at: d.at, s: s.id, role: s.role, ...(s.machine ? { m: s.machine } : {}), ...(l?.sb ? { sb: l.sb } : {}), ...(l?.model ? { model: l.model } : {}), ...(l?.effort ? { effort: l.effort } : {}), src: l?.src ?? 'recorded', req: d.allocs.map((a) => [a.id, a.weight] as [string, number]), models: roundModels(back), fix: 'w9202' });
    }
    this.changed();
    const notes = [...caps, ...(unlogged ? [`${unlogged} turn(s) the turn log does not hold left alone`] : [])];
    return { removedUsd, turns: diffs.length, ...(notes.length ? { capped: notes.join(', ') } : {}) };
  }

  /** w9202: the requests and weights the turn log recorded for a session's live turns, by the turn's time. */
  /** A session's turns in the turn log, by time. withFixes: each turn net of the w9202 fix lines logged for it (what it holds now). */
  private loggedTurns(sessionId: string, withFixes = false): Map<string, TurnLine> {
    const out = new Map<string, TurnLine>();
    const fixes = new Map<string, ModelTok>();
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.turnDir).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f));
    } catch {
      return out;
    }
    const needle = `"s":${JSON.stringify(sessionId)}`;
    for (const f of files) {
      for (const line of (linesNow(path.join(this.turnDir, f)) ?? '').split('\n')) {
        if (!line.includes(needle)) continue;
        try {
          const t = JSON.parse(line) as TurnLine;
          if (t.s === sessionId && !t.ev && !t.fix) out.set(t.at, t);
          else if (withFixes && t.s === sessionId && t.fix === 'w9202') fixes.set(t.at, addModels(fixes.get(t.at) ?? {}, t.models));
        } catch {
          /* a torn line */
        }
      }
    }
    for (const [at, m] of fixes) {
      const l = out.get(at);
      if (l) out.set(at, { ...l, models: addModels(addModels({}, l.models), m) });
    }
    return out;
  }

  /**
   * Put right the accounts of what correctHistory changed in its first release (w1209): it took each turn out of, and put it back on, the
   * session's biggest account, so other accounts read negative (-$2,018 and -$1,428 in a 7-day report). The accounts of a corrected session
   * are its accounts before the correction (from the copy of the record, `spend.json.pre-w1209`) scaled to what it now holds, and a request
   * those sessions touched has its accounts spread from its sessions' mixes: an estimate, the totals unchanged. Once per session.
   */
  repairAccounts(): { sessions: number; requests: number } {
    const none = { sessions: 0, requests: 0 };
    const todo = [...this.sessions.values()].filter((x) => x.fixApplied && x.acctV !== 1);
    if (!todo.length) return none;
    let backup: SpendFile | undefined;
    try {
      backup = JSON.parse(fs.readFileSync(`${this.path}.pre-w1209`, 'utf8')) as SpendFile;
    } catch {
      return none;
    }
    const touched = new Set<string>();
    let n = 0;
    for (const s of todo) {
      s.acctV = 1;
      const was = backup.sessions?.[s.id]?.accounts;
      const sum = Object.values(was ?? {}).reduce((x, t) => x + Math.max(0, t.usd), 0);
      if (!was || sum <= 0 || !(s.total.usd > 0)) continue;
      s.accounts = Object.fromEntries(Object.entries(was).filter(([, t]) => t.usd > 0).map(([k, t]) => [k, scaleTok(t, s.total.usd / sum)]));
      for (const id of Object.keys(s.requests)) touched.add(id);
      n++;
    }
    for (const id of touched) {
      const r = this.requests.get(id);
      if (!r) continue;
      let acc: ModelTok = {};
      for (const [sid, rs] of Object.entries(r.sessions)) {
        const s = this.sessions.get(sid);
        const tot = Object.values(s?.accounts ?? {}).reduce((x, t) => x + Math.max(0, t.usd), 0);
        if (!s?.accounts || tot <= 0) acc = addModels(acc, { [UNRECORDED_ACCOUNT]: rs.total });
        else for (const [k, t] of Object.entries(s.accounts)) if (t.usd > 0) acc = addModels(acc, { [k]: rs.total }, t.usd / tot);
      }
      r.accounts = acc;
    }
    this.changed();
    return { sessions: n, requests: touched.size };
  }

  /** A copy of the record before something rewrites history in it (once per tag). */
  async backupOnce(tag: string): Promise<void> {
    const to = `${this.path}.${tag}`;
    const there = (p: string) => fs.promises.access(p).then(() => true, () => false);
    if (!(await there(this.path)) || (await there(to))) return;
    await this.file.savedNow();
    // Under its name only when whole: a crash in the middle leaves no half copy that counts as the backup.
    await fs.promises.copyFile(this.path, `${to}.tmp`);
    await fs.promises.rename(`${to}.tmp`, to);
  }

  /**
   * Give a coordinator session's coordination its days (w1160), from its own transcript (a chat is never pruned). Its turns are
   * replayed the way they were recorded: before `coordFrom` (the first turn the current code recorded) by the older attribution
   * and cost rules (`legacy`: an id cited in parentheses in a harness notice counted, a restart's whole running total was one
   * turn), after it by the current ones, so each request gets the days its recorded dollars were really spent on. The first version
   * replayed old turns by the new rules and scaled the result to the recorded size, which put w605's $1,836 on the wrong days
   * (it read as $1,475 of worker cost in the 3-day window). What the replay does not explain is spread over the days with room
   * left (the request's spend that day minus what coordinators already hold), and no day holds more coordination than the request
   * spent. The session's recorded dollars per request (`SessionSpend.requests`) stay the totals. Estimated where the replay differs.
   * Runs for a session without `coordV` 2; forgets what the session put in the days first. Returns the usd given days.
   */
  rebuildCoordination(sessionId: string, events: readonly TranscriptEvent[] | undefined, info: SessionInfo | undefined): number {
    const s = this.sessions.get(sessionId);
    if (!s || !isCoordinatorRole(s.role) || s.coordV === 2) return 0;
    for (const r of this.requests.values()) if (r.coordDays?.[sessionId]) delete r.coordDays[sessionId];
    const items = [...this.ctx.work()];
    const known = new Set(this.requests.keys());
    const scratch = { models: {} } as SessionSpend;
    const replay = new Map<string, Map<string, Tok>>();
    let pending: { uuid?: string; text: string }[] = [];
    for (const e of events ?? []) {
      if (e.kind === 'user') pending.push({ uuid: e.uuid, text: e.text.slice(0, PROMPT_CHARS) });
      else if (e.kind === 'result') {
        // before the rules changed, a turn was read by the old ones unless correctHistory has already put the current reading in the record
        const legacy = !s.fixApplied && (Date.parse(e.t) || 0) < RULES_FROM_MS;
        const { models } = this.delta(scratch, sessionId, e.usage, e.costUsd, info, true, legacy);
        const mine = e.answers?.length ? pending.filter((t) => t.uuid && e.answers!.includes(t.uuid)) : [];
        const used = mine.length ? mine : pending;
        pending = mine.length ? pending.filter((t) => !mine.includes(t)) : [];
        const total = sumTok(Object.values(models));
        const startMs = (Date.parse(e.t) || 0) - e.durationMs;
        for (const al of attribute(info, items, used.map((t) => t.text), startMs, known, legacy)) {
          if (isBucket(al.id)) continue;
          const days = replay.get(al.id) ?? new Map<string, Tok>();
          days.set(day(e.t), addTok(days.get(day(e.t)) ?? zeroTok(), scaleTok(total, al.weight)));
          replay.set(al.id, days);
        }
      }
    }
    let given = 0;
    for (const [rid, recorded] of Object.entries(s.requests)) {
      const r = this.requests.get(rid);
      if (!r || isBucket(rid) || recorded <= 0) continue;
      // room each day has: what the request spent, less what other coordinators already hold
      const room = new Map<string, number>();
      for (const [d, t] of Object.entries(r.days)) {
        let others = 0;
        for (const [sid, days] of Object.entries(r.coordDays ?? {})) if (sid !== sessionId) others += days[d]?.usd ?? 0;
        room.set(d, Math.max(0, t.usd - others));
      }
      const mine = new Map<string, Tok>();
      const found = replay.get(rid);
      let basis = 0;
      if (found) for (const t of found.values()) basis += t.usd;
      const f = basis > recorded ? recorded / basis : 1;
      let placed = 0;
      if (found) {
        for (const [d, t] of found) {
          const take = Math.min(t.usd * f, room.get(d) ?? 0);
          if (take <= 0) continue;
          mine.set(d, scaleTok(t, take / t.usd));
          room.set(d, (room.get(d) ?? 0) - take);
          placed += take;
        }
      }
      const rest = recorded - placed;
      const roomLeft = [...room.values()].reduce((a, x) => a + x, 0);
      if (rest > 1e-6 && roomLeft > 0) {
        const share = r.sessions[sessionId]?.total;
        const give = Math.min(rest, roomLeft);
        for (const [d, x] of room) {
          if (x <= 0) continue;
          const part = (give * x) / roomLeft;
          const tok = share && share.usd > 0 ? scaleTok(share, part / share.usd) : { ...zeroTok(), usd: part };
          mine.set(d, addTok(mine.get(d) ?? zeroTok(), tok));
          placed += part;
        }
      }
      if (!mine.size) continue;
      const byDay = ((r.coordDays ??= {})[sessionId] ??= {});
      for (const [d, t] of mine) byDay[d] = addTok(byDay[d] ?? zeroTok(), t);
      given += placed;
    }
    s.coordV = 2;
    this.changed();
    return given;
  }

  // ---- reading

  /**
   * A request's cost over its whole life, split into the workers' own and the coordinators' (w1160). Exact: the sessions hold
   * both, whatever the days say. `coordination.by` is per coordinator.
   */
  splitOf(r: RequestSpend): { workers: Tok; coordination: Coordination } {
    let coord = zeroTok();
    const by = new Map<string, number>();
    for (const [sid, rs] of Object.entries(r.sessions)) {
      if (!isCoordinatorRole(rs.role)) continue;
      coord = addTok(coord, rs.total);
      const k = coordKey(rs.role, this.sessions.get(sid)?.person);
      by.set(k, (by.get(k) ?? 0) + rs.total.usd);
    }
    return { workers: subTok(r.total, coord), coordination: mkCoordination(coord, by) };
  }

  /** The same for the UTC days `sinceDay` to `untilDay` (`window` is the request's whole spend in them): the coordination is the days recorded for it, never more than the window. */
  windowSplit(r: RequestSpend, sinceDay: string, untilDay: string, window: Tok): { workers: Tok; coordination: Coordination } {
    let coord = zeroTok();
    const by = new Map<string, number>();
    for (const [sid, days] of Object.entries(r.coordDays ?? {})) {
      const who = this.sessions.get(sid);
      const k = who ? coordKey(who.role, who.person) : 'coordinator';
      for (const [d, t] of Object.entries(days)) {
        if (d < sinceDay || d > untilDay) continue;
        coord = addTok(coord, t);
        by.set(k, (by.get(k) ?? 0) + t.usd);
      }
    }
    if (coord.usd > window.usd && coord.usd > 0) {
      const f = window.usd / coord.usd;
      coord = scaleTok(coord, f);
      for (const [k, v] of by) by.set(k, v * f);
    }
    return { workers: subTok(window, coord), coordination: mkCoordination(coord, by) };
  }

  request(id: string): RequestSpend | undefined {
    return this.requests.get(id.toLowerCase()) ?? this.requests.get(id);
  }
  session(id: string): SessionSpend | undefined {
    return this.sessions.get(id);
  }
  /** Every session that spent on a request, with its share, biggest first. */
  sessionsOf(requestId: string): { session: SessionSpend; share: RequestSpend['sessions'][string] }[] {
    const r = this.request(requestId);
    if (!r) return [];
    return Object.entries(r.sessions)
      .map(([sid, share]) => ({ session: this.sessions.get(sid) ?? ({ id: sid, role: share.role, title: sid, firstAt: r.firstAt, lastAt: r.lastAt, turns: 0, total: zeroTok(), models: {}, estimated: zeroTok(), requests: {}, cats: {}, calls: 0, ctxMax: 0, compactions: 0 } as SessionSpend), share }))
      .sort((a, b) => b.share.total.usd - a.share.total.usd);
  }
  /** Request ids a session served, biggest first. */
  requestsOf(sessionId: string): string[] {
    return Object.entries(this.sessions.get(sessionId)?.requests ?? {})
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);
  }

  /**
   * The transcripts a request's spend needs to stay readable: the sessions that served it, and until when each is kept (ms). A
   * request that is not closed yet keeps its transcripts as long as it is open; a closed one `retainDays` after it closed.
   */
  protectedUntil(sessionId: string, retainDays: number): number | undefined {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    // Orchestrators' and the ops worker's conversations are the chats themselves: never pruned.
    if (s.role === 'dispatcher' || s.role === 'personal' || s.role === 'ops') return Infinity;
    let until = (Date.parse(s.lastAt) || 0) + retainDays * 86_400_000;
    for (const id of Object.keys(s.requests)) {
      const r = this.requests.get(id);
      if (!r || isBucket(id)) continue;
      if (!r.closedAt) return Infinity;
      until = Math.max(until, (Date.parse(r.closedAt) || 0) + retainDays * 86_400_000);
    }
    return until;
  }

  setTranscript(sessionId: string, t: SessionSpend['transcript']) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.transcript = t;
    this.changedOnly([], [sessionId]);
  }

  /** Requests with spend in the window (UTC days `sinceDay` to `untilDay`, inclusive), with that window's own dollars and tokens. */
  inWindow(sinceDay?: string, untilDay?: string, includeBuckets = false): { r: RequestSpend; window: Tok }[] {
    const out: { r: RequestSpend; window: Tok }[] = [];
    for (const r of this.requests.values()) {
      if (!includeBuckets && isBucket(r.id)) continue;
      let w = zeroTok();
      for (const [d, t] of Object.entries(r.days)) if ((!sinceDay || d >= sinceDay) && (!untilDay || d <= untilDay)) w = addTok(w, t);
      if (w.usd > 0 || w.in + w.out + w.cr + w.cw > 0) out.push({ r, window: w });
    }
    return out;
  }
}

/** a - b, no field below zero (rounding, and a window that holds less than the days recorded). */
const subTok = (a: Tok, b: Tok): Tok => ({ in: Math.max(0, a.in - b.in), out: Math.max(0, a.out - b.out), cr: Math.max(0, a.cr - b.cr), cw: Math.max(0, a.cw - b.cw), usd: Math.max(0, a.usd - b.usd) });
const mkCoordination = (tokens: Tok, by: Map<string, number>): Coordination => ({ usd: tokens.usd, tokens, by: [...by].filter(([, v]) => v > 0).map(([k, v]) => ({ who: coordLabel(k), usd: v })).sort((a, b) => b.usd - a.usd) });
const byLine = (c: Coordination) => (c.by.length ? ` (${c.by.map((b) => `${b.who} ${fmtUsd(b.usd)}`).join(', ')})` : '');

function bucketTitle(id: string): string {
  if (id === '_dispatcher') return 'The dispatcher (turns that name no request)';
  if (id === '_ops') return 'The ops worker (jobs that name no request)';
  if (id === '_unattributed') return 'Worker turns tied to no request';
  if (id.startsWith('_personal:')) return `${id.slice(10)}'s orchestrator (turns that name no request)`;
  if (id.startsWith('_standing:')) return `Standing agent ${id.slice(10)}`;
  return id;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------------------------------------------------

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function buildReport(spend: SpendStore, now: number, o: ReportOptions = {}): SpendReport {
  const days = Math.max(1, Math.min(120, o.days ?? 7));
  const sinceDay = utcDay(now - (days - 1) * 86_400_000);
  const untilDay = utcDay(now);
  const rows = spend.inWindow(sinceDay, untilDay, true);
  const reqs = rows.filter((x) => !isBucket(x.r.id));
  const total = sumTok(rows.map((x) => x.window));
  const estimated = sumTok(rows.map((x) => (x.r.total.usd > 0 ? scaleTok(x.r.estimated, x.window.usd / x.r.total.usd) : zeroTok())));
  let models: ModelTok = {};
  let byAccount: Record<string, Tok> = {};
  const guessed = { model: { usd: 0, days: new Set<string>() }, account: { usd: 0, days: new Set<string>() } };
  const guess = (by: 'model' | 'account', w: ReturnType<typeof windowMix>) => {
    guessed[by].usd += w.rest.usd;
    for (const d of w.restDays) guessed[by].days.add(d);
    return w.mix;
  };
  for (const { r } of rows) {
    models = addModels(models, guess('model', windowMix(r.days, r.modelDays, r.models, sinceDay, untilDay)));
    byAccount = addModels(byAccount, guess('account', windowMix(r.days, r.accountDays, r.accounts ?? { [UNRECORDED_ACCOUNT]: r.total }, sinceDay, untilDay)));
  }
  const estimateOf = (by: 'model' | 'account'): PerDayEstimate | undefined => (guessed[by].days.size ? { usd: guessed[by].usd, days: [...guessed[by].days].sort() } : undefined);
  const modelsEstimated = estimateOf('model');
  const accountsEstimated = estimateOf('account');
  const catShare = (r: RequestSpend, usd: number) => {
    const sum = Object.values(r.cats).reduce((a, c) => a + c.usd, 0);
    return sum > 0 ? Object.entries(r.cats).map(([cat, c]) => ({ cat, usd: (c.usd / sum) * usd, pct: c.usd / sum })) : [];
  };
  // w1160: a request's headline cost is its workers' own; the coordinators' turns on it are billed beside it, so the two add up to the window.
  const split = new Map(reqs.map((x) => [x.r.id, spend.windowSplit(x.r, sinceDay, untilDay, x.window)] as const));
  const workers = sumTok(reqs.map((x) => split.get(x.r.id)!.workers));
  const coordTok = sumTok(reqs.map((x) => split.get(x.r.id)!.coordination.tokens));
  const coordBy = new Map<string, number>();
  for (const x of reqs) for (const b of split.get(x.r.id)!.coordination.by) coordBy.set(b.who, (coordBy.get(b.who) ?? 0) + b.usd);
  const coordination: Coordination = { usd: coordTok.usd, tokens: coordTok, by: [...coordBy].map(([who, usd]) => ({ who, usd })).sort((a, b) => b.usd - a.usd) };
  const topCoordination = [...reqs]
    .filter((x) => split.get(x.r.id)!.coordination.usd > 0.005)
    .sort((a, b) => split.get(b.r.id)!.coordination.usd - split.get(a.r.id)!.coordination.usd)
    .slice(0, Math.min(o.top ?? 10, 10))
    .map(({ r }) => ({ id: r.id, title: r.title, status: r.status, coordination: split.get(r.id)!.coordination, workers: split.get(r.id)!.workers.usd }));
  const top = [...reqs]
    .sort((a, b) => split.get(b.r.id)!.workers.usd - split.get(a.r.id)!.workers.usd)
    .slice(0, o.top ?? 10)
    .map(({ r, window }) => ({
      id: r.id,
      title: r.title,
      kind: r.kind,
      status: r.status,
      person: r.person,
      usd: split.get(r.id)!.workers.usd,
      tokens: split.get(r.id)!.workers,
      coordination: split.get(r.id)!.coordination,
      estimatedUsd: r.total.usd > 0 ? (r.estimated.usd * window.usd) / r.total.usd : 0,
      sessions: Object.values(r.sessions).filter((x) => !isCoordinatorRole(x.role)).length,
      closed: !!r.closedAt,
      cats: catShare(r, window.usd)
        .sort((a, b) => b.usd - a.usd)
        .slice(0, 6),
    }));
  const kindMap = new Map<string, { usd: number; n: number; coord: number }>();
  for (const x of reqs) {
    const k = kindMap.get(x.r.kind) ?? { usd: 0, n: 0, coord: 0 };
    k.usd += split.get(x.r.id)!.workers.usd;
    k.coord += split.get(x.r.id)!.coordination.usd;
    k.n++;
    kindMap.set(x.r.kind, k);
  }
  const kinds = [...kindMap].map(([kind, v]) => ({ kind, usd: v.usd, requests: v.n, avg: v.n ? v.usd / v.n : 0, coordination: v.coord })).sort((a, b) => b.usd - a.usd);
  const catUsd = new Map<string, number>();
  let measured = 0;
  let reread: SpendReport['reread'];
  for (const x of reqs) {
    const sh = catShare(x.r, x.window.usd);
    if (!sh.length) continue;
    measured += x.window.usd;
    for (const c of sh) catUsd.set(c.cat, (catUsd.get(c.cat) ?? 0) + c.usd);
    if (x.r.reread) {
      const f = x.r.total.usd > 0 ? x.window.usd / x.r.total.usd : 0;
      reread = { n: (reread?.n ?? 0) + x.r.reread.n * f, chars: (reread?.chars ?? 0) + x.r.reread.chars * f, afterCompact: (reread?.afterCompact ?? 0) + x.r.reread.afterCompact * f };
    }
  }
  const where = [...catUsd].map(([cat, usd]) => ({ cat, label: CATEGORY_LABEL[cat] ?? cat, usd, pct: measured > 0 ? usd / measured : 0 })).sort((a, b) => b.usd - a.usd);
  const buckets = rows.filter((x) => isBucket(x.r.id)).map((x) => ({ id: x.r.id, title: x.r.title, usd: x.window.usd })).sort((a, b) => b.usd - a.usd);
  // w9226: filter out Gemini (agy) accounts from the Claude accounts list and merge variants of the same vault token.
  const rawAccounts = Object.entries(byAccount).map(([account, tokens]) => ({ account, usd: tokens.usd, tokens }));
  // w2018: the workers' dollars by phase and their pushes, fleet-wide, by machine, and for the top requests
  const workerSessions = [...spend.sessions.values()].filter((x) => x.role === 'worker' && x.phaseDays);
  const fleet = phaseRow(workerSessions.map((x) => x.phaseDays), sinceDay, untilDay);
  let phases: SpendReport['phases'];
  if (fleet) {
    const byMachine = new Map<string, SessionSpend[]>();
    for (const x of workerSessions) byMachine.set(x.machine ?? 'portal', [...(byMachine.get(x.machine ?? 'portal') ?? []), x]);
    const machines = [...byMachine].flatMap(([machine, ss]) => {
      const row = phaseRow(ss.map((x) => x.phaseDays), sinceDay, untilDay);
      return row ? [{ machine, ...row }] : [];
    });
    const requests = top.flatMap((t) => {
      const r = spend.request(t.id);
      const row = r?.phaseDays ? phaseRow([r.phaseDays], sinceDay, untilDay) : undefined;
      if (!r || !row) return [];
      // its dollars from the request's own map (a shared session's turns split by weight); sessions and pushes from the sessions that served it
      const own = phaseRow(Object.keys(r.sessions).map((id) => spend.session(id)).filter((x) => x?.role === 'worker').map((x) => x!.phaseDays), sinceDay, untilDay);
      return [{ id: t.id, title: t.title, ...row, ...(own ? { sessions: own.sessions, pushes: own.pushes, pushesMedian: own.pushesMedian, pushesP90: own.pushesP90 } : {}) }];
    });
    phases = { fleet, machines: machines.sort((a, b) => phaseSum(b) - phaseSum(a)), requests };
  }
  // w9226: memoize planQuota per (provider, account) within a single report build so we never repeat calibration per session/request.
  const planQuotaCache = new Map<string, ReturnType<NonNullable<ReportOptions['planQuota']>>>();
  const planQuota: ReportOptions['planQuota'] = o.planQuota
    ? (account, provider) => {
        const k = `${provider}\0${account}`;
        if (planQuotaCache.has(k)) return planQuotaCache.get(k);
        const v = o.planQuota!(account, provider);
        planQuotaCache.set(k, v);
        return v;
      }
    : undefined;
  const gemini = geminiInWindow(spend, sinceDay, untilDay, o.agySignIn, planQuota, o.top ?? 15);

  // w9226: unified breakdowns across all models (Claude + Gemini): by role, by person, by project, and by plan/account.
  const ROLE_LABELS: Record<SpendRole, string> = {
    worker: 'Workers',
    dispatcher: 'Dispatcher',
    personal: 'Personal orchestrators',
    ops: 'Ops worker',
    standing: 'Standing agents',
  };
  const roleMap = new Map<SpendRole, { tok: Tok; claudeUsd: number; geminiUsd: number; estUsd: number; gem: GemUse; claudeWeeklyPct: number; geminiWeeklyPct: number; hasClaudeCal: boolean; hasGemCal: boolean }>();
  const ensureRole = (role: SpendRole) => {
    let e = roleMap.get(role);
    if (!e) {
      e = { tok: zeroTok(), claudeUsd: 0, geminiUsd: 0, estUsd: 0, gem: zeroGem(), claudeWeeklyPct: 0, geminiWeeklyPct: 0, hasClaudeCal: false, hasGemCal: false };
      roleMap.set(role, e);
    }
    return e;
  };
  for (const x of rows) {
    // Attribute window spend to roles using the request's session mix, keeping Claude vs Gemini USD separate for calibration.
    const totUsd = x.r.total.usd;
    const totTok = allTokens(x.r.total);
    if (x.window.usd > 0 || allTokens(x.window) > 0) {
      for (const rs of Object.values(x.r.sessions)) {
        const shareF = totUsd > 0 ? rs.total.usd / totUsd : totTok > 0 ? allTokens(rs.total) / totTok : 0;
        if (shareF <= 0) continue;
        const e = ensureRole(rs.role);
        const shareTok = scaleTok(x.window, shareF);
        e.tok = addTok(e.tok, shareTok);
        let rsClaudeUsd = 0;
        let rsGemUsd = 0;
        for (const [m, t] of Object.entries(rs.models)) {
          if (engineOfModel(m) === 'gemini') rsGemUsd += t.usd;
          else rsClaudeUsd += t.usd;
        }
        const rsModelUsd = rsClaudeUsd + rsGemUsd;
        if (rsModelUsd > 0) {
          e.claudeUsd += shareTok.usd * (rsClaudeUsd / rsModelUsd);
          e.geminiUsd += shareTok.usd * (rsGemUsd / rsModelUsd);
        } else {
          e.claudeUsd += shareTok.usd;
        }
        if (totUsd > 0 && x.r.estimated.usd > 0) e.estUsd += x.r.estimated.usd * (x.window.usd / totUsd) * shareF;
      }
    }
  }
  for (const s of spend.sessions.values()) {
    const g = gemIn(s.gem, sinceDay, untilDay);
    if (!g.total.turns) continue;
    const e = ensureRole(s.role);
    e.gem = addGemUse(e.gem, g.total);
    for (const [acct, u] of Object.entries(g.byAccount)) {
      const q = planQuota?.(acct, 'gemini');
      const unit = q?.calibration?.unitsPerWeeklyPct;
      if (unit && unit > 0) {
        e.geminiWeeklyPct += gemEffectiveTokens(u) / unit;
        e.hasGemCal = true;
      }
    }
  }
  // Calibrated Claude weekly % per role (proportional to each account's calibration when available).
  // Merge Claude account rows that resolve to the same plan label (e.g. different ranAs pool/pin reasons on the same vault token).
  const plans: SpendPlanRow[] = [];
  const claudeAccounts = rawAccounts.filter((a) => !isAgyAccountLabel(a.account));
  const claudeByPlan = new Map<string, { account: string; label: string; usd: number; tokens: Tok; q: ReturnType<NonNullable<ReportOptions['planQuota']>> }>();
  for (const a of claudeAccounts) {
    const q = planQuota?.(a.account, 'claude');
    const rawLabel = q?.label ?? a.account;
    const label = canonicalClaudeAccountLabel(rawLabel);
    const prev = claudeByPlan.get(label);
    if (prev) {
      prev.usd += a.usd;
      prev.tokens = addTok(prev.tokens, a.tokens);
      if (!prev.q?.calibration?.unitsPerWeeklyPct && q?.calibration?.unitsPerWeeklyPct) prev.q = q;
      if (prev.q?.weeklyPct === undefined && q?.weeklyPct !== undefined) prev.q = q;
    } else {
      claudeByPlan.set(label, { account: a.account, label, usd: a.usd, tokens: a.tokens, q });
    }
  }
  const accounts = [...claudeByPlan.values()]
    .map(({ label, usd, tokens }) => ({ account: label, usd, tokens }))
    .sort((a, b) => b.usd - a.usd);
  let totalCalibratedClaudeUsd = 0;
  let totalCalibratedClaudePct = 0;
  for (const { account, label, usd, tokens, q } of [...claudeByPlan.values()].sort((a, b) => b.usd - a.usd)) {
    const cal = q?.calibration;
    const wPct = cal?.unitsPerWeeklyPct && cal.unitsPerWeeklyPct > 0 ? usd / cal.unitsPerWeeklyPct : undefined;
    // 5-hour window share is only meaningful when the report window is <= 1 day (not a 7-day roll-up).
    const fPct = days <= 1 && cal?.unitsPerFiveHourPct && cal.unitsPerFiveHourPct > 0 ? usd / cal.unitsPerFiveHourPct : undefined;
    if (wPct !== undefined) {
      totalCalibratedClaudeUsd += usd;
      totalCalibratedClaudePct += wPct;
    }
    plans.push({
      account,
      label,
      provider: 'claude',
      usd,
      tokens,
      ...(q?.weeklyPct !== undefined ? { weeklyPct: q.weeklyPct } : {}),
      ...(q?.fiveHourPct !== undefined ? { fiveHourPct: q.fiveHourPct } : {}),
      ...(q?.weeklyResetsAt ? { weeklyResetsAt: q.weeklyResetsAt } : {}),
      ...(q?.fiveHourResetsAt ? { fiveHourResetsAt: q.fiveHourResetsAt } : {}),
      ...(q?.quotaStale ? { quotaStale: true, ...(q.quotaAsOf ? { quotaAsOf: q.quotaAsOf } : {}) } : {}),
      ...(wPct !== undefined ? { windowWeeklyPct: Math.round(wPct * 10) / 10 } : {}),
      ...(fPct !== undefined ? { windowFiveHourPct: Math.round(fPct * 10) / 10 } : {}),
      ...(cal && cal.method !== 'none' ? { calibration: cal } : {}),
      basis: wPct !== undefined ? 'calibrated' : 'measured',
    });
  }
  const gemUsdByPlan = new Map<string, number>();
  for (const a of rawAccounts) {
    if (!isAgyAccountLabel(a.account)) continue;
    const q = planQuota?.(a.account, 'gemini');
    const canon = q?.label ?? a.account;
    gemUsdByPlan.set(canon, (gemUsdByPlan.get(canon) ?? 0) + a.usd);
  }
  for (const a of gemini?.bySignIn ?? []) {
    const q = planQuota?.(a.account, 'gemini');
    const cal = q?.calibration;
    const eff = gemEffectiveTokens(a);
    const wPct = cal?.unitsPerWeeklyPct && cal.unitsPerWeeklyPct > 0 ? eff / cal.unitsPerWeeklyPct : undefined;
    const fPct = days <= 1 && cal?.unitsPerFiveHourPct && cal.unitsPerFiveHourPct > 0 ? eff / cal.unitsPerFiveHourPct : undefined;
    const label = q?.label ?? a.signIn ?? a.account;
    const gemUsd = gemUsdByPlan.get(q?.label ?? a.account) ?? gemUsdByPlan.get(a.account) ?? 0;
    plans.push({
      account: a.account,
      label,
      provider: 'gemini',
      usd: gemUsd,
      tokens: { in: a.in ?? 0, out: a.out ?? 0, cr: a.cr ?? 0, cw: 0, usd: gemUsd },
      gemini: a,
      ...(q?.weeklyPct !== undefined ? { weeklyPct: q.weeklyPct } : {}),
      ...(q?.fiveHourPct !== undefined ? { fiveHourPct: q.fiveHourPct } : {}),
      ...(q?.weeklyResetsAt ? { weeklyResetsAt: q.weeklyResetsAt } : {}),
      ...(q?.fiveHourResetsAt ? { fiveHourResetsAt: q.fiveHourResetsAt } : {}),
      ...(q?.quotaStale ? { quotaStale: true, ...(q.quotaAsOf ? { quotaAsOf: q.quotaAsOf } : {}) } : {}),
      ...(wPct !== undefined ? { windowWeeklyPct: Math.round(wPct * 10) / 10 } : {}),
      ...(fPct !== undefined ? { windowFiveHourPct: Math.round(fPct * 10) / 10 } : {}),
      ...(cal && cal.method !== 'none' ? { calibration: cal } : {}),
      basis: wPct !== undefined ? 'calibrated' : gemBasis(a),
    });
  }
  const avgClaudePctPerUsd = totalCalibratedClaudeUsd > 0 ? totalCalibratedClaudePct / totalCalibratedClaudeUsd : undefined;
  const byRole: SpendRoleRow[] = (['worker', 'dispatcher', 'personal', 'ops', 'standing'] as const)
    .filter((role) => roleMap.has(role))
    .map((role) => {
      const e = roleMap.get(role)!;
      const hasGem = e.gem.turns > 0;
      const cPct = avgClaudePctPerUsd && e.claudeUsd > 0 ? Math.round(e.claudeUsd * avgClaudePctPerUsd * 10) / 10 : undefined;
      const gPct = e.hasGemCal ? Math.round(e.geminiWeeklyPct * 10) / 10 : undefined;
      const basis: SpendBasis = cPct !== undefined || gPct !== undefined ? 'calibrated' : e.estUsd > 0.005 || (hasGem && gemBasis(e.gem) === 'estimated') ? 'estimated' : 'measured';
      return {
        role,
        label: ROLE_LABELS[role],
        usd: e.tok.usd,
        claudeUsd: e.claudeUsd,
        geminiUsd: e.geminiUsd,
        tokens: e.tok,
        ...(hasGem ? { gemini: e.gem } : {}),
        ...(cPct !== undefined ? { claudeWeeklyPct: cPct } : {}),
        ...(gPct !== undefined ? { geminiWeeklyPct: gPct } : {}),
        basis,
      };
    })
    .sort((a, b) => b.usd - a.usd || gemEffectiveTokens(b.gemini ?? zeroGem()) - gemEffectiveTokens(a.gemini ?? zeroGem()));

  // By person & by project across all requests (Claude + Gemini)
  const personMap = new Map<string, { tok: Tok; estUsd: number; gem: GemUse; reqs: number }>();
  const projectMap = new Map<string, { tok: Tok; estUsd: number; gem: GemUse; reqs: number }>();
  const seenReqIds = new Set<string>();
  const addDim = (map: Map<string, { tok: Tok; estUsd: number; gem: GemUse; reqs: number }>, key: string, tok: Tok, estUsd: number, gem: GemUse) => {
    const cur = map.get(key) ?? { tok: zeroTok(), estUsd: 0, gem: zeroGem(), reqs: 0 };
    cur.tok = addTok(cur.tok, tok);
    cur.estUsd += estUsd;
    if (gem.turns > 0) cur.gem = addGemUse(cur.gem, gem);
    cur.reqs++;
    map.set(key, cur);
  };
  for (const x of reqs) {
    seenReqIds.add(x.r.id);
    const g = gemIn(x.r.gem, sinceDay, untilDay).total;
    const estUsd = x.r.total.usd > 0 ? (x.r.estimated.usd * x.window.usd) / x.r.total.usd : 0;
    addDim(personMap, x.r.person || 'unassigned', x.window, estUsd, g);
    addDim(projectMap, x.r.project || 'Final Factory', x.window, estUsd, g);
  }
  for (const r of spend.requests.values()) {
    if (isBucket(r.id) || seenReqIds.has(r.id)) continue;
    const g = gemIn(r.gem, sinceDay, untilDay).total;
    if (!g.turns) continue;
    addDim(personMap, r.person || 'unassigned', zeroTok(), 0, g);
    addDim(projectMap, r.project || 'Final Factory', zeroTok(), 0, g);
  }
  const byPerson: SpendPersonRow[] = [...personMap]
    .map(([person, v]) => ({
      person,
      usd: v.tok.usd,
      tokens: v.tok,
      ...(v.gem.turns > 0 ? { gemini: v.gem } : {}),
      requests: v.reqs,
      basis: (v.estUsd > 0.005 || (v.gem.turns > 0 && gemBasis(v.gem) === 'estimated') ? 'estimated' : 'measured') as SpendBasis,
    }))
    .sort((a, b) => b.usd - a.usd || gemEffectiveTokens(b.gemini ?? zeroGem()) - gemEffectiveTokens(a.gemini ?? zeroGem()));
  const byProject: SpendProjectRow[] = [...projectMap]
    .map(([project, v]) => ({
      project,
      usd: v.tok.usd,
      tokens: v.tok,
      ...(v.gem.turns > 0 ? { gemini: v.gem } : {}),
      requests: v.reqs,
      basis: (v.estUsd > 0.005 || (v.gem.turns > 0 && gemBasis(v.gem) === 'estimated') ? 'estimated' : 'measured') as SpendBasis,
    }))
    .sort((a, b) => b.usd - a.usd || gemEffectiveTokens(b.gemini ?? zeroGem()) - gemEffectiveTokens(a.gemini ?? zeroGem()));

  return {
    sinceDay,
    untilDay,
    total,
    estimated,
    models,
    accounts,
    ...(modelsEstimated ? { modelsEstimated } : {}),
    ...(accountsEstimated ? { accountsEstimated } : {}),
    top,
    workers,
    coordination,
    topCoordination,
    kinds,
    where,
    buckets,
    measuredCats: measured,
    ...(reread ? { reread } : {}),
    ...(phases ? { phases } : {}),
    ...(gemini ? { gemini } : {}),
    ...(byRole.length ? { byRole } : {}),
    ...(byPerson.length ? { byPerson } : {}),
    ...(byProject.length ? { byProject } : {}),
    ...(plans.length ? { plans } : {}),
  };
}

const ROLE_NAME: Record<SpendRole, string> = {
  worker: 'Workers',
  dispatcher: 'Dispatcher',
  personal: 'Personal orchestrators',
  ops: 'Ops worker',
  standing: 'Standing agents',
};

/** w9202 / w9226: the window's agy use: by sign-in, by role, and by request (ranked by effective per-call tokens). */
function geminiInWindow(
  spend: SpendStore,
  sinceDay: string,
  untilDay: string,
  signIn: ((account: string) => string | undefined) | undefined,
  planQuota: ReportOptions['planQuota'],
  top: number,
): SpendReport['gemini'] {
  let total: GemUse = zeroGem();
  const byAccount: Record<string, GemUse> = {};
  const roleGem = new Map<SpendRole, { g: GemUse; wPct: number; hasCal: boolean }>();
  for (const s of spend.sessions.values()) {
    const g = gemIn(s.gem, sinceDay, untilDay);
    if (!g.total.turns) continue;
    total = addGemUse(total, g.total);
    const r = roleGem.get(s.role) ?? { g: zeroGem(), wPct: 0, hasCal: false };
    r.g = addGemUse(r.g, g.total);
    for (const [a, u] of Object.entries(g.byAccount)) {
      const q = planQuota?.(a, 'gemini');
      const canon = q?.label ?? a;
      byAccount[canon] = addGemUse(byAccount[canon] ?? zeroGem(), u);
      const unit = q?.calibration?.unitsPerWeeklyPct;
      if (unit && unit > 0) {
        r.wPct += gemEffectiveTokens(u) / unit;
        r.hasCal = true;
      }
    }
    roleGem.set(s.role, r);
  }
  if (!total.turns) return undefined;
  const bySignIn = Object.entries(byAccount)
    .map(([account, g]) => {
      const name = signIn?.(account);
      const q = planQuota?.(account, 'gemini');
      const unit = q?.calibration?.unitsPerWeeklyPct;
      const wPct = unit && unit > 0 ? Math.round((gemEffectiveTokens(g) / unit) * 10) / 10 : undefined;
      return {
        account,
        ...(name ? { signIn: name } : {}),
        ...(q?.weeklyPct !== undefined ? { weeklyPct: q.weeklyPct } : {}),
        ...(q?.fiveHourPct !== undefined ? { fiveHourPct: q.fiveHourPct } : {}),
        ...(wPct !== undefined ? { windowWeeklyPct: wPct } : {}),
        ...(q?.calibration && q.calibration.method !== 'none' ? { calibration: q.calibration } : {}),
        ...g,
      };
    })
    .sort((a, b) => gemEffectiveTokens(b) - gemEffectiveTokens(a) || b.ms - a.ms);
  const byRole = [...roleGem]
    .map(([role, v]) => ({
      role,
      label: ROLE_NAME[role],
      ...(v.hasCal ? { windowWeeklyPct: Math.round(v.wPct * 10) / 10 } : {}),
      ...v.g,
    }))
    .sort((a, b) => gemEffectiveTokens(b) - gemEffectiveTokens(a) || b.ms - a.ms);
  const byRequest = [...spend.requests.values()]
    .flatMap((r) => {
      const g = gemIn(r.gem, sinceDay, untilDay);
      if (!g.total.turns) return [];
      let wPct = 0;
      let hasCal = false;
      for (const [acct, u] of Object.entries(g.byAccount)) {
        const unit = planQuota?.(acct, 'gemini')?.calibration?.unitsPerWeeklyPct;
        if (unit && unit > 0) {
          wPct += gemEffectiveTokens(u) / unit;
          hasCal = true;
        }
      }
      return [{ id: r.id, title: r.title, ...(r.person ? { person: r.person } : {}), ...(r.project ? { project: r.project } : {}), ...(hasCal ? { windowWeeklyPct: Math.round(wPct * 10) / 10 } : {}), ...g.total }];
    })
    .sort((a, b) => gemEffectiveTokens(b) - gemEffectiveTokens(a) || b.ms - a.ms)
    .slice(0, Math.max(1, top));
  return { total, basis: gemBasis(total), bySignIn, byRole, byRequest };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
export function tokLine(t: Tok): string {
  return `${fmtUsd(t.usd)} (in ${fmtTokens(t.in)}, out ${fmtTokens(t.out)}, cache read ${fmtTokens(t.cr)}, cache write ${fmtTokens(t.cw)})`;
}

const phaseSum = (r: PhaseRow) => PHASES.reduce((a, p) => a + r.usd[p], 0);
/** "research before the first edit $1.20 (14%), ...; 12 session(s), 31 push(es) (a session: median 2, p90 6)" (w2018). */
export function phaseLine(r: PhaseRow): string {
  const sum = phaseSum(r);
  const parts = PHASES.map((p) => `${PHASE_LABEL[p]} ${fmtUsd(r.usd[p])} (${sum > 0 ? Math.round((r.usd[p] / sum) * 100) : 0}%)`);
  return `${parts.join(', ')}; ${r.sessions} session(s), ${r.pushes} push(es) (a session: median ${r.pushesMedian}, p90 ${r.pushesP90})`;
}

/** The report as text for the orchestrators' spend_report tool. */
export function renderReport(r: SpendReport): string {
  const lines: string[] = [];
  const note = (by: 'model' | 'account', e: PerDayEstimate | undefined) => (e ? ` ${perDayEstimateNote(e, by)}` : '');
  const hasPricedGemini = Object.entries(r.models).some(([k, v]) => engineOfModel(k) === 'gemini' && v.usd > 0);
  const sourceNote = hasPricedGemini
    ? "Claude turns use Claude Code's own per-turn usage; Gemini (agy) turns are calculated from measured tokens at official Gemini API list rates."
    : "Claude Code's own per-turn usage.";
  lines.push(`Spend ${r.sinceDay} to ${r.untilDay} (UTC days): ${tokLine(r.total)}.${r.estimated.usd > 0.005 ? ` Of that ${fmtUsd(r.estimated.usd)} is estimated (sessions that ran before the tracking, daemons that did not send usage, backfilled transcripts, or ACP-fallback Gemini turns); the rest is ${sourceNote}` : ` All of it is ${sourceNote}`}`);
  const m = Object.entries(r.models).sort((a, b) => b[1].usd - a[1].usd);
  if (m.length) lines.push(`By model: ${m.map(([k, v]) => `${k} ${fmtUsd(v.usd)} (${pct(r.total.usd ? v.usd / r.total.usd : 0)}; in ${fmtTokens(v.in)}, out ${fmtTokens(v.out)}, read ${fmtTokens(v.cr)}, write ${fmtTokens(v.cw)})`).join('; ')}.${note('model', r.modelsEstimated)}`);
  if (r.accounts.length) lines.push(`By Claude account the turns ran on (the account of the process that ran each turn, last four characters only): ${r.accounts.map((a) => `${a.account} ${fmtUsd(a.usd)} (${pct(r.total.usd ? a.usd / r.total.usd : 0)})`).join('; ')}.${note('account', r.accountsEstimated)}`);
  const loose = r.buckets.reduce((a, b) => a + b.usd, 0);
  lines.push(`Of that: the workers' own cost on requests ${fmtUsd(r.workers.usd)}; coordination on requests ${fmtUsd(r.coordination.usd)}${byLine(r.coordination)}; not any request's ${fmtUsd(loose)}. ${COORDINATION_NOTE}`);
  if (r.buckets.length) lines.push(`Not any request's: ${r.buckets.map((b) => `${b.title} ${fmtUsd(b.usd)}`).join('; ')}.`);
  lines.push('', `Top ${r.top.length} requests by the workers' own cost (coordination is billed beside it, not in it):`);
  for (const [i, t] of r.top.entries()) {
    lines.push(`${i + 1}. ${t.id} workers ${fmtUsd(t.usd)}${t.coordination.usd > 0.005 ? `, coordination ${fmtUsd(t.coordination.usd)}${byLine(t.coordination)}` : ''} [${t.kind}${t.closed ? ', closed' : t.status ? `, ${t.status}` : ''}] "${t.title.slice(0, 90)}"${t.person ? ` for ${t.person}` : ''}: ${t.sessions} worker session(s); in ${fmtTokens(t.tokens.in)}, out ${fmtTokens(t.tokens.out)}, read ${fmtTokens(t.tokens.cr)}, write ${fmtTokens(t.tokens.cw)}${t.estimatedUsd > 0.005 ? `; ${fmtUsd(t.estimatedUsd)} estimated` : ''}${t.cats.length ? `. Where it went (all its sessions): ${t.cats.map((c) => `${c.cat} ${pct(c.pct)}`).join(', ')}` : ''}`);
  }
  if (r.topCoordination.length) {
    lines.push('', `Most coordination on a request (an estimate: a turn naming several requests is split evenly), top ${r.topCoordination.length}:`);
    for (const t of r.topCoordination) lines.push(`- ${t.id} coordination ${fmtUsd(t.coordination.usd)}${byLine(t.coordination)}, workers ${fmtUsd(t.workers)}${t.status ? ` [${t.status}]` : ''} "${t.title.slice(0, 70)}"`);
  }
  lines.push('', "By kind of work (requests with spend in the window; the workers' own cost, coordination beside it):");
  for (const k of r.kinds) lines.push(`- ${k.kind}: ${fmtUsd(k.usd)} over ${k.requests} request(s), ${fmtUsd(k.avg)} each; coordination ${fmtUsd(k.coordination)}`);
  if (r.where.length) {
    lines.push('', `Where the money goes inside sessions (${fmtUsd(r.measuredCats)} of the window's requests have a context reading; each call's real tokens shared among what the context held, by characters — an estimate of the split, exact in total):`);
    for (const c of r.where.slice(0, 12)) lines.push(`- ${c.cat}: ${fmtUsd(c.usd)} (${pct(c.pct)}) — ${c.label}`);
    if (r.reread) lines.push(`Re-reads: ${Math.round(r.reread.n)} reads of a range already read in the same session, ${fmtTokens(r.reread.chars / 3.5)} tokens of results${r.reread.afterCompact ? `, ${Math.round(r.reread.afterCompact)} of them after a compaction` : ''}.`);
  } else lines.push('', 'No context readings yet in this window: they come from agents that run the w859 code (a machine daemon updated after it).');
  if (r.phases) {
    lines.push('', "By phase (w2018; the workers' metered list-price dollars: research until the first edit, implementing until the first push, after it until that PR merges or the session goes to another branch, then the rest (w11699: readings before it have that rest inside 'after the first push'); pushes per worker session):");
    lines.push(`- all workers: ${phaseLine(r.phases.fleet)}`);
    for (const m of r.phases.machines) lines.push(`- ${m.machine}: ${phaseLine(m)}`);
    for (const q of r.phases.requests) lines.push(`- ${q.id} "${q.title.slice(0, 60)}": ${phaseLine(q)}`);
  } else lines.push('', 'No phase readings yet in this window: they come from agents that run the w2018 code.');
  if (r.byRole?.length) {
    lines.push('', 'By role across all models (Claude + Gemini):');
    const totalGemEff = r.byRole.reduce((a, x) => a + gemEffectiveTokens(x.gemini ?? zeroGem()), 0);
    const calClaudePlans = (r.plans ?? []).filter((p) => p.provider === 'claude' && p.calibration?.unitsPerWeeklyPct).length;
    for (const row of r.byRole) {
      const claudePlanPart =
        row.claudeWeeklyPct !== undefined
          ? calClaudePlans > 1
            ? row.claudeWeeklyPct >= 100
              ? `, ~${(row.claudeWeeklyPct / 100).toFixed(2)} weekly plans (${row.claudeWeeklyPct}% of 1 plan, across ${calClaudePlans} calibrated plans) [calibrated]`
              : `, ~${row.claudeWeeklyPct}% of 1 weekly plan [calibrated]`
            : `, ~${row.claudeWeeklyPct}% weekly plan [calibrated]`
          : '';
      const cUsd = row.claudeUsd ?? row.usd;
      const gUsd = row.geminiUsd ?? 0;
      const claudePart = cUsd > 0.005 ? `Claude ${fmtUsd(cUsd)} (${pct(r.total.usd ? cUsd / r.total.usd : 0)}${claudePlanPart})` : '';
      const gemEff = gemEffectiveTokens(row.gemini ?? zeroGem());
      const gemUsdPart = gUsd > 0.005 ? `${fmtUsd(gUsd)} (${pct(r.total.usd ? gUsd / r.total.usd : 0)}, API list), ` : '';
      const gemPart = row.gemini?.turns ? `Gemini ${gemUsdPart}${gemLine(row.gemini)} (${pct(totalGemEff > 0 ? gemEff / totalGemEff : 0)} share${row.geminiWeeklyPct !== undefined ? `, ~${row.geminiWeeklyPct}% weekly plan [calibrated]` : ''})` : '';
      lines.push(`- ${row.label}: ${[claudePart, gemPart].filter(Boolean).join(' | ')} [${row.basis}]`);
    }
  }
  if (r.plans?.length) {
    lines.push('', 'By plan / account (live quota [measured], window share [calibrated] when fitted):');
    const sinceMs = Date.parse(`${r.sinceDay}T00:00:00Z`);
    for (const p of r.plans) {
      const resetMs = p.weeklyResetsAt ? Date.parse(p.weeklyResetsAt) : NaN;
      const spansReset = Number.isFinite(resetMs) && Number.isFinite(sinceMs) && resetMs - 7 * 86_400_000 > sinceMs;
      const resetNote = p.weeklyResetsAt ? ` (resets ${p.weeklyResetsAt.slice(0, 16).replace('T', ' ')}Z)` : '';
      const live = p.quotaStale
        ? `stale${p.quotaAsOf ? ` (poll failing since ${p.quotaAsOf.slice(0, 10)})` : ' (poll failing)'}`
        : [p.weeklyPct !== undefined ? `weekly ${Math.round(p.weeklyPct)}% used${resetNote} [measured]` : '', p.fiveHourPct !== undefined ? `5h ${Math.round(p.fiveHourPct)}% used [measured]` : ''].filter(Boolean).join(', ');
      const win = [
        p.windowWeeklyPct !== undefined ? `window ~${p.windowWeeklyPct}% of weekly${spansReset ? ' (spans weekly reset)' : ''} [calibrated]` : '',
        p.windowFiveHourPct !== undefined ? `~${p.windowFiveHourPct}% of 5h [calibrated]` : '',
      ].filter(Boolean).join(', ');
      const cal = p.calibration ? `; ${formatCalibration(p.calibration, p.provider)}` : '';
      const usage =
        p.provider === 'claude'
          ? `${fmtUsd(p.usd)} (${pct(r.total.usd ? p.usd / r.total.usd : 0)})`
          : `${p.usd > 0.005 ? `${fmtUsd(p.usd)} (${pct(r.total.usd ? p.usd / r.total.usd : 0)}, API list) · ` : ''}${gemLine(p.gemini ?? zeroGem())}`;
      lines.push(`- ${p.label} (${p.provider}): ${usage}${win ? ` · ${win}` : ''}${live ? ` · live: ${live}` : ''}${cal}`);
    }
  }
  if (r.byPerson?.length) {
    lines.push('', 'By person (requests in window, Claude + Gemini):');
    for (const p of r.byPerson.slice(0, 12)) {
      const parts = [p.usd > 0.005 ? `${fmtUsd(p.usd)}` : '', p.gemini?.turns ? `Gemini ${gemLine(p.gemini)}` : ''].filter(Boolean);
      lines.push(`- ${p.person}: ${parts.join(' | ')} over ${p.requests} request(s) [${p.basis}]`);
    }
  }
  if (r.byProject?.length) {
    lines.push('', 'By project (requests in window, Claude + Gemini):');
    for (const p of r.byProject) {
      const parts = [p.usd > 0.005 ? `${fmtUsd(p.usd)}` : '', p.gemini?.turns ? `Gemini ${gemLine(p.gemini)}` : ''].filter(Boolean);
      lines.push(`- ${p.project}: ${parts.join(' | ')} over ${p.requests} request(s) [${p.basis}]`);
    }
  }
  if (r.gemini) {
    lines.push('', `${hasPricedGemini ? 'Gemini (agy) (priced at official Gemini API list rates, included in the dollars above)' : 'Gemini (agy), not in the dollars above'}: ${gemLine(r.gemini.total)}. ${GEMINI_NOTE}`);
    lines.push('By sign-in:');
    for (const a of r.gemini.bySignIn) {
      const cal = a.calibration ? ` (${formatCalibration(a.calibration, 'gemini')})` : '';
      const pctPlan = a.windowWeeklyPct !== undefined ? `, ~${a.windowWeeklyPct}% of weekly plan [calibrated]` : '';
      lines.push(`- ${a.signIn ?? a.account}${a.signIn ? ` (${a.account})` : ''}: ${gemLine(a)}${pctPlan}${cal}`);
    }
    if (r.gemini.byRole?.length) {
      const totEff = r.gemini.byRole.reduce((x, y) => x + gemEffectiveTokens(y), 0);
      lines.push('By role (Gemini):');
      for (const rl of r.gemini.byRole) {
        const share = totEff > 0 ? pct(gemEffectiveTokens(rl) / totEff) : '0%';
        lines.push(`- ${rl.label}: ${gemLine(rl)} (${share}${rl.windowWeeklyPct !== undefined ? `, ~${rl.windowWeeklyPct}% weekly plan [calibrated]` : ''})`);
      }
    }
    lines.push(`By request (a turn naming several is split evenly), top ${r.gemini.byRequest.length} by effective tokens:`);
    for (const q of r.gemini.byRequest) {
      const pctPlan = q.windowWeeklyPct !== undefined ? `, ~${q.windowWeeklyPct}% weekly [calibrated]` : '';
      lines.push(`- ${q.id} "${q.title.slice(0, 70)}"${q.project ? ` [${q.project}]` : ''}: ${gemLine(q)}${pctPlan}`);
    }
  }
  return lines.join('\n');
}

/** The "cost so far" tail of list_work's line for a request: "$12.34 (3 sessions, 4.1M read, 210k out)". */
export function costLine(spend: SpendStore | undefined, id: string): string {
  const r = spend?.request(id);
  if (!r || r.total.usd <= 0) return '';
  // The workers' own cost; the coordinators' turns on the request are billed beside it (w1160).
  const { workers, coordination } = spend!.splitOf(r);
  const est = r.estimated.usd > 0.005 ? `, ${fmtUsd(r.estimated.usd)} estimated` : '';
  const n = Object.values(r.sessions).filter((s) => !isCoordinatorRole(s.role)).length;
  const coord = coordination.usd > 0.005 ? ` Coordination (dispatcher and orchestrator turns on it, an estimate): ${fmtUsd(coordination.usd)}.` : '';
  return ` Cost so far: ${fmtUsd(workers.usd)} (${n} session(s); in ${fmtTokens(workers.in)}, out ${fmtTokens(workers.out)}, read ${fmtTokens(workers.cr)}, write ${fmtTokens(workers.cw)}${est}).${coord}`;
}

/** One request's spend in full: models, sessions with their transcripts, categories. `link(sessionId)` gives a session's transcript URL. */
export function renderRequest(spend: SpendStore, id: string, link: (sessionId: string) => string, retainDays: number, signIn?: (account: string) => string | undefined): string {
  const r = spend.request(id);
  if (!r) return `No spend recorded for ${id} (spend is recorded from the turns after the w859 deploy and backfilled from older transcripts).`;
  const lines: string[] = [];
  const { workers, coordination } = spend.splitOf(r);
  if (isBucket(r.id)) {
    // Spend that is no request's (w1209: its days used to read "workers", the header "coordination"): one figure, said once
    const who = coordination.usd > workers.usd ? 'coordinators (dispatcher, orchestrators, ops worker, standing agents)' : 'workers tied to no request';
    lines.push(`${r.id} "${r.title}" [not any request's]: ${tokLine(r.total)}, from ${who}, ${Math.round(r.turns)} turn(s), ${r.firstAt.slice(0, 16).replace('T', ' ')} to ${r.lastAt.slice(0, 16).replace('T', ' ')}.${r.estimated.usd > 0.005 ? ` ${fmtUsd(r.estimated.usd)} of it is estimated.` : ''}`);
    const byDay = Object.entries(r.days).sort((a, b) => b[0].localeCompare(a[0]));
    if (byDay.length) lines.push(`By UTC day, newest first: ${byDay.slice(0, 14).map(([d, t]) => `${d} ${fmtUsd(t.usd)}`).join('; ')}${byDay.length > 14 ? `; ${byDay.length - 14} earlier day(s)` : ''}.`);
  } else {
  lines.push(`${r.id} "${r.title}" [${r.kind}${r.closedAt ? `, closed ${r.closedAt.slice(0, 10)}` : r.status ? `, ${r.status}` : ''}]: workers' own cost ${tokLine(workers)}; coordination ${fmtUsd(coordination.usd)}${byLine(coordination)}; all together ${fmtUsd(r.total.usd)}. ${Math.round(r.turns)} turn(s), ${r.firstAt.slice(0, 16).replace('T', ' ')} to ${r.lastAt.slice(0, 16).replace('T', ' ')}.${r.estimated.usd > 0.005 ? ` ${fmtUsd(r.estimated.usd)} of the all-together figure is estimated.` : ''}`);
  if (coordination.usd > 0.005) lines.push(COORDINATION_NOTE);
  const dayRows = daySplit(r);
  if (dayRows.length) lines.push(`By UTC day (workers / coordination), newest first: ${dayRows.slice(0, 14).map((d) => `${d.day} ${fmtUsd(d.workers)} / ${fmtUsd(d.coordination)}`).join('; ')}${dayRows.length > 14 ? `; ${dayRows.length - 14} earlier day(s)` : ''}.`);
  }
  const m = Object.entries(r.models).sort((a, b) => b[1].usd - a[1].usd);
  if (m.length) {
    lines.push(isBucket(r.id) ? 'Per model:' : 'Per model (workers and coordination together):');
    for (const [k, v] of m) lines.push(`- ${k}: ${tokLine(v)}`);
  }
  const accounts = Object.entries(r.accounts ?? {}).sort((a, b) => b[1].usd - a[1].usd);
  if (accounts.length) {
    lines.push('Per account (the account or Antigravity sign-in each turn ran on):');
    for (const [k, v] of accounts) lines.push(`- ${k}: ${tokLine(v)}`);
  }
  const gem = gemIn(r.gem);
  if (gem.total.turns) {
    const reqPricedGem = Object.entries(r.models).some(([k, v]) => engineOfModel(k) === 'gemini' && v.usd > 0);
    lines.push(`${reqPricedGem ? 'Gemini (agy) (priced at official Gemini API list rates, included in the dollars above)' : 'Gemini (agy), not in the dollars above'}: ${gemLine(gem.total)}. ${GEMINI_NOTE}`);
    for (const [k, g] of Object.entries(gem.byAccount).sort((a, b) => b[1].ms - a[1].ms)) lines.push(`- on ${signIn?.(k) ?? k}: ${gemLine(g)}`);
  }
  lines.push('Sessions, the workers first, then the coordinators (a session that served several requests shows only this request\'s share):');
  const sessionRows = spend.sessionsOf(id).sort((a, b) => Number(isCoordinatorRole(a.share.role)) - Number(isCoordinatorRole(b.share.role)));
  // _unattributed holds hundreds of sessions (an 87k-character answer, w1209): the biggest 25, then a count and their sum
  const SHOWN = 25;
  for (const { session: s, share } of sessionRows.slice(0, SHOWN)) {
    const how = Object.entries(share.how).map(([h, n]) => `${h} ${Math.round(n)}`).join(', ');
    const until = spend.protectedUntil(s.id, retainDays);
    const t = s.transcript;
    const kept = t?.state === 'pruned' ? `transcript pruned ${t.prunedAt?.slice(0, 10) ?? ''}` : `transcript ${t?.state === 'gz' ? 'compressed' : 'kept'}${until && Number.isFinite(until) ? ` until ${new Date(until).toISOString().slice(0, 10)}` : until === Infinity ? ' while the request is open' : ''}`;
    lines.push(`- ${s.id} ${isCoordinatorRole(s.role) ? `coordination (${s.role})` : s.role} "${s.title}"${s.machine ? ` on ${s.machine}` : ''}: ${tokLine(share.total)}, ${Math.round(share.turns)} turn(s) [${how}${share.shared ? `; ${Math.round(share.shared)} shared with other requests` : ''}]; ${kept}; ${link(s.id)}`);
  }
  if (sessionRows.length > SHOWN) lines.push(`- and ${sessionRows.length - SHOWN} more session(s), ${fmtUsd(sessionRows.slice(SHOWN).reduce((a, x) => a + x.share.total.usd, 0))} together`);
  const sum = Object.values(r.cats).reduce((a, c) => a + c.usd, 0);
  if (sum > 0) {
    lines.push(`Where the money went, all its sessions (a context reading of ${Math.round(r.calls)} model calls; shares by characters, exact in total):`);
    for (const [cat, c] of Object.entries(r.cats).sort((a, b) => b[1].usd - a[1].usd).slice(0, 8)) lines.push(`- ${cat}: ${pct(c.usd / sum)} (${fmtUsd((c.usd / sum) * r.total.usd)}) ${CATEGORY_LABEL[cat] ?? ''}`);
    if (r.reread) lines.push(`Re-reads: ${Math.round(r.reread.n)}${r.reread.afterCompact ? `, ${Math.round(r.reread.afterCompact)} after a compaction` : ''}.`);
  }
  const ph = r.phaseDays ? phaseRow([r.phaseDays], '0000', '9999') : undefined;
  if (ph) {
    const own = phaseRow(Object.keys(r.sessions).map((id) => spend.session(id)).filter((x) => x?.role === 'worker').map((x) => x!.phaseDays), '0000', '9999');
    lines.push(`By phase (w2018): ${phaseLine(own ? { ...ph, sessions: own.sessions, pushes: own.pushes, pushesMedian: own.pushesMedian, pushesP90: own.pushesP90 } : ph)}.`);
  }
  return lines.join('\n');
}


/** A request's days, newest first: the workers' own dollars and the coordinators'. */
function daySplit(r: RequestSpend): { day: string; workers: number; coordination: number }[] {
  const coord = new Map<string, number>();
  for (const days of Object.values(r.coordDays ?? {})) for (const [d, t] of Object.entries(days)) coord.set(d, (coord.get(d) ?? 0) + t.usd);
  return Object.entries(r.days)
    .map(([d, t]) => ({ day: d, workers: Math.max(0, t.usd - (coord.get(d) ?? 0)), coordination: Math.min(t.usd, coord.get(d) ?? 0) }))
    .sort((a, b) => b.day.localeCompare(a.day));
}

/** One session's spend, models, context readings and the requests it served. */
export function renderSession(spend: SpendStore, id: string, link: (sessionId: string) => string, requestsTop: number = SESSION_REQUESTS_TOP, signIn?: (account: string) => string | undefined): string {
  const s = spend.session(id);
  if (!s) return `No spend recorded for session ${id}.`;
  const lines = [`${s.id} ${s.role}${isCoordinatorRole(s.role) ? ' (its cost is coordination)' : ''} "${s.title}"${s.machine ? ` on ${s.machine}` : ''}${s.person ? ` for ${s.person}` : ''}: ${tokLine(s.total)}, ${s.turns} turn(s), ${s.firstAt.slice(0, 16).replace('T', ' ')} to ${s.lastAt.slice(0, 16).replace('T', ' ')}.${s.estimated.usd > 0.005 ? ` ${fmtUsd(s.estimated.usd)} of it is estimated.` : ''} Transcript: ${s.transcript?.state === 'pruned' ? `pruned ${s.transcript.prunedAt?.slice(0, 10) ?? ''}` : s.transcript?.state === 'gz' ? 'compressed' : 'kept'}; ${link(s.id)}`];
  for (const [k, v] of Object.entries(s.models).sort((a, b) => b[1].usd - a[1].usd)) lines.push(`- ${k}: ${tokLine(v)}`);
  for (const [k, v] of Object.entries(s.accounts ?? {}).sort((a, b) => b[1].usd - a[1].usd)) lines.push(`- on ${k}: ${tokLine(v)}`);
  const gem = gemIn(s.gem);
  if (gem.total.turns) {
    const sessPricedGem = Object.entries(s.models).some(([k, v]) => engineOfModel(k) === 'gemini' && v.usd > 0);
    lines.push(`${sessPricedGem ? 'Gemini (agy) (priced at official Gemini API list rates, included in the dollars above)' : 'Gemini (agy), not in the dollars above'}: ${gemLine(gem.total)}; ${Object.entries(gem.byAccount).map(([k, g]) => `on ${signIn?.(k) ?? k} ${Math.round(g.turns)} turn(s)`).join(', ')}. ${GEMINI_NOTE}`);
  }
  const reqs = Object.entries(s.requests).sort((a, b) => b[1] - a[1]);
  /** The first `requestsTop` of the requests a session served, most costly first, and what the rest came to (w1159). */
  const top = (entries: [string, number][]) => {
    const shown = entries.slice(0, requestsTop);
    const rest = entries.slice(shown.length);
    return { count: entries.length, cut: rest.length > 0, list: shown.map(([r, usd]) => `${r} ${fmtUsd(usd)}`).join(', '), more: rest.length ? `; and ${rest.length} more, ${fmtUsd(rest.reduce((a, [, usd]) => a + usd, 0))} together (spend_report session with requests: ${Math.min(entries.length, 2000)} lists them all)` : '' };
  };
  if (isCoordinatorRole(s.role)) {
    // a coordinator's turns are billed to the requests its messages name, as coordination, not as the workers' own cost (w1160)
    const owned = reqs.filter(([r]) => !isBucket(r));
    const loose = reqs.filter(([r]) => isBucket(r));
    if (owned.length) {
      const t = top(owned);
      lines.push(`Coordination it billed to requests (a turn naming several is split evenly, an estimate${t.cut ? `; ${t.count} requests, the top ${requestsTop} by cost` : ''}): ${t.list}${t.more}.`);
    }
    if (loose.length) lines.push(`Not any request's: ${loose.map(([r, usd]) => `${r} ${fmtUsd(usd)}`).join(', ')}.`);
  } else if (reqs.length) {
    const t = top(reqs);
    lines.push(`Requests it served (the workers' own cost${t.cut ? `; ${t.count} requests, the top ${requestsTop} by cost` : ''}): ${t.list}${t.more}.`);
  }
  const sum = Object.values(s.cats).reduce((a, c) => a + c.usd, 0);
  if (sum > 0) {
    lines.push(`Context readings (${s.calls} model calls, largest context ${fmtTokens(s.ctxMax)} tokens, ${s.compactions} compaction(s)); where the money went:`);
    for (const [cat, c] of Object.entries(s.cats).sort((a, b) => b[1].usd - a[1].usd).slice(0, 10)) lines.push(`- ${cat}: ${pct(c.usd / sum)} (${fmtUsd((c.usd / sum) * s.total.usd)})`);
    if (s.reread) lines.push(`Re-reads: ${s.reread.n} (${s.reread.afterCompact} after a compaction), ${fmtTokens(s.reread.chars / 3.5)} tokens of results.`);
  }
  const ph = s.phaseDays ? phaseRow([s.phaseDays], '0000', '9999') : undefined;
  if (ph) lines.push(`By phase (w2018): ${phaseLine(ph)}.`);
  return lines.join('\n');
}

/** The model that billed most in a session: its main loop's, nearly always (subagents run cheaper). */
function mainModel(s: SessionSpend): string | undefined {
  let best: string | undefined;
  let usd = -1;
  for (const [m, t] of Object.entries(s.models)) if (t.usd > usd && m !== 'unknown') [best, usd] = [m, t.usd];
  return best;
}

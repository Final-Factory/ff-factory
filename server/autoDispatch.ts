import type { WorkItem } from '../shared/types.ts';
import { unwrapOutsideText } from '../shared/outsideText.ts';
import type { NeedKind } from './placement.ts';

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/**
 * Deterministic dispatcher (w9223): moves routine, mechanical dispatcher decisions into plain server code so the
 * dispatcher model is only woken for real judgement (overlaps/duplicates, conflicts, priority trade-offs, questions
 * to people, or cases code cannot decide).
 *
 * Modes (`cfg.orchestrator.autoDispatch`):
 * - `off`: disabled; every notice and request goes to the dispatcher model as before.
 * - `shadow`: code computes its decision alongside the model and logs every agreement/disagreement (`[auto-dispatch]`).
 * - `live`: code executes mechanical decisions directly (falling back to the model on any error or refusal) and
 *   suppresses purely informational no-op notices from waking the model (while keeping portal journal logs intact).
 */
export type AutoDispatchMode = 'off' | 'shadow' | 'live';

/** Default mode when `cfg.orchestrator.autoDispatch` is unset. Live after shadow-mode verification (w9223). */
export const AUTO_DISPATCH_DEFAULT: AutoDispatchMode = 'live';

export const AUTO_DISPATCH_MODES: readonly AutoDispatchMode[] = ['off', 'shadow', 'live'];

export function autoDispatchMode(configured: AutoDispatchMode | undefined): AutoDispatchMode {
  return configured && (AUTO_DISPATCH_MODES as readonly string[]).includes(configured) ? configured : AUTO_DISPATCH_DEFAULT;
}

// ---------------------------------------------------------------- notice classifier

export type NoticeClassification =
  | { action: 'suppress'; rule: string }
  | { action: 'wake_model'; reason: string };

/**
 * Classify a harness notice destined for the dispatcher session.
 *
 * Only purely informational, already-handled notices with zero dispatcher action are suppressed. Every failure,
 * offline alert, disk-critical alert, move offer, failed resume, and actionable ledger/work message wakes the model.
 * Suppressed notices are still logged to the portal journal and `notifier.host` by their callers.
 */
export function classifyDispatcherNotice(text: string): NoticeClassification {
  const s = text.trim();
  if (!s) return { action: 'wake_model', reason: 'empty' };
  // w10946: notices from computers carry their daemon text in a marked `from computer <id>` block; match both that
  // and legacy single-line notices cleanly.
  const unwrapped = unwrapOutsideText(s);
  const flat = unwrapped.body !== undefined ? `${unwrapped.head} ${unwrapped.body}` : s;

  // 1. Routine daemon update available (auto-updates after verified deploy; w605)
  if (/^\[machines\] \S+'s daemon has an update available /.test(s)) {
    return { action: 'suppress', rule: 'daemon_update_available' };
  }

  // 2. Daemon connected cleanly (no failed resumes)
  if (/^\[machines\] \S+'s daemon is connected\./.test(s) && !s.includes('Not resumed:')) {
    return { action: 'suppress', rule: 'daemon_connected_clean' };
  }

  // 3. Light agent folder kept by cleanup (unpushed commits; cleanup already logged it), unless only a person can settle it (w10896)
  if (/^\[machines\] the light agent folder \S+ is kept: delete refused:/.test(s) && !/a person decides/.test(s)) {
    return { action: 'suppress', rule: 'light_folder_kept' };
  }

  // 4. Worker already resumed automatically by the harness
  if (
    /^\[machines\] [0-9a-f]{6,} ".+" resumes /.test(s) ||
    /^\[machines\] \S+: resumed [0-9a-f]{6,} after its agent host died/.test(s)
  ) {
    return { action: 'suppress', rule: 'worker_resumed_auto' };
  }

  // 5. Sandbox released / worker moved / timed leg started automatically by the harness
  if (
    /^\[machines\] (?:released|reclaiming) \S+ for w\d+/.test(s) ||
    /^\[machines\] w\d+(?:, w\d+)* moved from \S+ to \S+/.test(s) ||
    /^\[machines\] w\d+(?:, w\d+)* stayed with worker /.test(s) ||
    /^\[machines\] timed leg w\d+ started on /.test(s)
  ) {
    return { action: 'suppress', rule: 'sandbox_or_worker_auto' };
  }

  // 6. Routine Unity slot freed housekeeping (capacityMayHaveFreed handles queued work)
  if (/^\[sandboxes\] \S+: Unity slots: freed /.test(flat)) {
    return { action: 'suppress', rule: 'unity_slot_freed' };
  }

  // 7. Routine queued Unity editor start succeeded
  if (/^\[unity\] machine \S+: sandbox \S+: its queued editor start ran /.test(flat)) {
    return { action: 'suppress', rule: 'unity_queued_start_ok' };
  }

  // 8. Repeated vault GitHub token missing warning (only a person can add a vault token; notifier.host already fired)
  if (/^\[host\] No GitHub token for /.test(s)) {
    return { action: 'suppress', rule: 'no_github_token_warning' };
  }

  // 9. Clean portal/cell restart where nothing failed to resume (brand-agnostic across all projects)
  if (
    /^\[app restarted\] .+ restarted \(/.test(s) &&
    !s.includes('WITHOUT a clean stop') &&
    s.includes('No worker sessions needed resuming.') &&
    !s.includes('Could not resume:') &&
    !/failed/i.test(s)
  ) {
    return { action: 'suppress', rule: 'app_restarted_clean' };
  }

  // 10. Machine rollout update report where no machine failed
  if (
    /^\[machine updates\] /.test(s) &&
    !s.includes('FAILED') &&
    !/\berror\b/i.test(s) &&
    !/could not/i.test(s)
  ) {
    return { action: 'suppress', rule: 'machine_updates_clean' };
  }

  // 11. Work update already routed to its worker ("nothing for you to do")
  if (/^\[work update\] /.test(s) && /\(nothing for you\b/i.test(s)) {
    return { action: 'suppress', rule: 'work_update_already_routed' };
  }

  // 12. Routine Library cache trim outcome (sandbox handed back as-is or trimmed cleanly)
  if (/^\[sandboxes\] \S+: sandbox \S+: Library cache trim /.test(flat) && !/\b(?:error|failed)\b/i.test(flat)) {
    return { action: 'suppress', rule: 'library_cache_trim' };
  }

  // 13. Routine Unity editor close for a timed run (reopens automatically when the run ends; w1829)
  if (/^\[sandboxes\] \S+: Editor closed for a timed run /.test(flat) && flat.includes('it reopens when that run ends')) {
    return { action: 'suppress', rule: 'editor_closed_for_timed' };
  }

  // 14. Redundant cleanup trigger while an automatic cleanup pass is already running
  if (/^\[clean-up\] The clean-up pass you started on \S+ failed: a clean-up pass is already running/.test(s)) {
    return { action: 'suppress', rule: 'cleanup_already_running' };
  }

  return { action: 'wake_model', reason: 'actionable_or_unknown' };
}

// ---------------------------------------------------------------- work decision classifier & planner

export type AutoDispatchTrigger = 'work_request' | 'capacity_freed' | 'start_now';

export type AutoDispatchPlan =
  | { decision: 'start'; machine: string; sandbox?: string; needs: NeedKind; why: string; modelReason?: string }
  | { decision: 'queue'; needs: string[]; why: string }
  | { decision: 'noop_stay_queued'; why: string }
  | { decision: 'defer_to_model'; reason: string };

const EXPLICIT_SMALL_TITLE = /^\s*(?:\[\s*small(?:\s+task)?\s*:?\s*\]|small(?:\s+task)?\s*:)/i;
const EXPLICIT_SMALL_BRIEF_LINE = /(?:^|\n)\s*(?:\[\s*small(?:\s+task)?\s*:?\s*\]|small(?:\s+task)?\s*:|(?:task\s+)?size\s*:\s*small\b)/i;
const EXPLICIT_SMALL_PHRASE = /\b(?:fits\s+(?:the\s+)?small\s+tasks?\b|route\s+(?:this\s+)?to\s+(?:the\s+)?small\s+tasks?\b|this\s+(?:is\s+a\s+|task\s+is\s+)small\s+task\b)/i;
const WORKTREE_SALVAGE_TITLE = /^\s*save\s+or\s+drop\s+the\s+work\s+left\s+in\b/i;

/**
 * w11860: return a `"small: ..."` model_reason when deterministic auto-dispatch should route a request to the
 * person's Small tasks model list, or `undefined` to stay on their regular Workers list.
 *
 * Only two clear, low-risk cases qualify:
 * 1. Routine worktree-salvage jobs (`folderSave` or `Save or drop the work left in ...`).
 * 2. Requests whose title or brief explicitly marks them as Small (e.g. `Small:` prefix or explicit Small-task marker).
 *
 * Security, root-cause, architecture, and complex multi-system requests are never auto-downgraded unless explicitly
 * marked Small.
 */
export function autoDispatchSmallReason(
  w: Pick<WorkItem, 'title' | 'brief' | 'constraints' | 'folderSave'>,
): string | undefined {
  if (w.folderSave || WORKTREE_SALVAGE_TITLE.test(w.title)) {
    return 'small: routine worktree-salvage job';
  }
  const briefAndConstraints = w.constraints ? `${w.brief}\n${w.constraints}` : w.brief;
  if (
    EXPLICIT_SMALL_TITLE.test(w.title) ||
    EXPLICIT_SMALL_BRIEF_LINE.test(briefAndConstraints) ||
    EXPLICIT_SMALL_PHRASE.test(briefAndConstraints)
  ) {
    return 'small: explicitly marked Small in request';
  }
  return undefined;
}

const GATE_PHRASE = /\b(?:after|once|wait(?:ing)?\s+(?:for|on|until)|blocked\s+on|depends\s+on|until)\s+(?:w\d+|pr\s*#?\d+|#\d+|that\s+merges|deploy)\b/i;
const MODEL_OVERRIDE_PHRASE = /\b(?:use|run\s+on|with|start\s+on)\s+(?:opus|sonnet|haiku|claude|gemini|neon|fable|codex)\b|\b(?:high|low|max)\s+effort\b/i;
const OPS_PHRASE = /\b(?:ops\s+worker|ops_worker|over\s+ssh)\b/i;
const SAME_WORKER_PHRASE = /\b(?:same\s+worker|same\s+session|existing\s+worker|resume\s+worker|message_agent)\b/i;
const FANOUT_PHRASE = /\b(?:fan[- ]?out|standing\s+target|\d+\s+workers\s+in\s+parallel)\b/i;

/**
 * Inspect a request's text for signals that require dispatcher model judgement rather than mechanical placement.
 * Returns a short reason string if judgement is needed, or `undefined` if clean.
 */
export function hasJudgementSignals(
  w: Pick<WorkItem, 'title' | 'brief' | 'constraints' | 'relatedIds'>,
  opts: { openRelatedLiveWorker?: boolean; machineIds?: readonly string[]; pinIds?: readonly string[] } = {},
): string | undefined {
  const combined = `${w.title}\n${w.constraints ?? ''}\n${w.brief}`;
  if (GATE_PHRASE.test(combined)) return 'gate_phrase';
  if (MODEL_OVERRIDE_PHRASE.test(combined)) return 'model_override_phrase';
  if (OPS_PHRASE.test(combined)) return 'ops_worker_phrase';
  if (SAME_WORKER_PHRASE.test(combined)) return 'same_worker_phrase';
  if (FANOUT_PHRASE.test(combined)) return 'fanout_phrase';
  if (opts.openRelatedLiveWorker) return 'related_open_live_worker';

  // If title or constraints names a known machine that machinePinOf did not capture, let the model judge the pin.
  if (opts.machineIds?.length && !opts.pinIds?.length) {
    const tc = `${w.title}\n${w.constraints ?? ''}`.toLowerCase();
    for (const mid of opts.machineIds) {
      const m = mid.toLowerCase();
      if (m.length >= 2 && new RegExp(`\\b${m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(tc)) {
        return `unparsed_machine_mention:${mid}`;
      }
    }
  }
  return undefined;
}

export interface AutoDispatchEarlyContext {
  blockingOverlapsCount: number;
  allOverlapsCount: number;
  crashPeersCount: number;
  gateProblem?: string;
  liveWorkersCount: number;
  startUnderWay?: string;
  openRelatedLiveWorker: boolean;
  machineIds: readonly string[];
  pinIds: readonly string[];
  allPinnedAway: boolean;
  /** w11344: another worker already received rescued commits from this request's displaced worker, so do not auto-start a second worker. */
  rescuedToWorker?: string;
}

export interface AutoDispatchAssessContext extends AutoDispatchEarlyContext {
  /** Machines that pass every room, hold, lock, bar, disk, window, priority, and sandbox/light check right now. */
  fittingMachines: readonly { id: string; sandbox?: string }[];
  /** Pick the preferred machine from `fittingMachines` using `placement.pickComputer`. */
  pickBest: (ids: readonly string[]) => { id: string; why: string } | undefined;
  /** Summary of why no computer fits right now (for queue note). */
  unfitSummary: string;
}

/**
 * Cheap pre-placement deferral checks (no `roomFacts()` or `places()` needed).
 * Returns a defer reason string if the request must go to the dispatcher model, or `undefined` if placement should run.
 */
export function earlyDeferReason(w: WorkItem, trigger: AutoDispatchTrigger, ctx: AutoDispatchEarlyContext): string | undefined {
  if (w.source) return `intake:${w.source.kind}`;
  if (w.approval?.state === 'pending') return 'approval_pending';
  if (w.declined?.length) return 'previously_declined';
  if (w.pair && (w.pair.legs ?? 2) > 1) return `pair_multi_leg:${w.pair.legs}`;
  if (w.legs?.length && w.status === 'active') return 'active_with_queued_leg';
  if (w.status !== 'new' && w.status !== 'queued') return `status:${w.status}`;
  if (ctx.blockingOverlapsCount > 0) return `blocking_overlaps:${ctx.blockingOverlapsCount}`;
  if (ctx.crashPeersCount > 0) return `crash_peers:${ctx.crashPeersCount}`;
  if (ctx.gateProblem) return 'open_gate';
  if (ctx.liveWorkersCount > 0) return `live_workers:${ctx.liveWorkersCount}`;
  if (ctx.startUnderWay) return 'start_under_way';
  if (ctx.rescuedToWorker) return `rescued_to:${ctx.rescuedToWorker}`;

  // For new filings and Start-now, check non-blocking keyword overlaps and textual judgement signals.
  // For capacity_freed, the request was already triaged as queued for capacity (w10073: avoids waking
  // the dispatcher model on every capacity ping for already-queued batches sharing keywords).
  if (trigger !== 'capacity_freed') {
    if (ctx.allOverlapsCount > 0) return `overlaps:${ctx.allOverlapsCount}`;
    const sig = hasJudgementSignals(w, {
      openRelatedLiveWorker: ctx.openRelatedLiveWorker,
      machineIds: ctx.machineIds,
      pinIds: ctx.pinIds,
    });
    if (sig) return sig;
  }

  if (ctx.pinIds.length && ctx.allPinnedAway) {
    return `pinned_away:${ctx.pinIds.join(',')}`;
  }
  return undefined;
}

/**
 * Pure deterministic planner for a single work item.
 * Never mutates state; returns what deterministic dispatch would do (`start`, `queue`, `noop_stay_queued`, or `defer_to_model`).
 */
export function assessWork(w: WorkItem, trigger: AutoDispatchTrigger, ctx: AutoDispatchAssessContext): AutoDispatchPlan {
  const defer = earlyDeferReason(w, trigger, ctx);
  if (defer) return { decision: 'defer_to_model', reason: defer };

  const kind: NeedKind = w.needs === 'agent' ? 'agent' : 'game';
  if (ctx.fittingMachines.length > 0) {
    const picked = ctx.pickBest(ctx.fittingMachines.map((m) => m.id));
    const chosen = picked ? ctx.fittingMachines.find((m) => m.id === picked.id) ?? ctx.fittingMachines[0]! : ctx.fittingMachines[0]!;
    const modelReason = autoDispatchSmallReason(w);
    return {
      decision: 'start',
      machine: chosen.id,
      ...(chosen.sandbox ? { sandbox: chosen.sandbox } : {}),
      needs: kind,
      why: picked?.why ?? 'first fitting computer',
      ...(modelReason ? { modelReason } : {}),
    };
  }

  // No fitting computer right now.
  if (w.status === 'queued') {
    return { decision: 'noop_stay_queued', why: ctx.unfitSummary || 'no fitting computer has room' };
  }
  return {
    decision: 'queue',
    needs: [...ctx.pinIds],
    why: ctx.unfitSummary || 'no fitting computer has room right now',
  };
}

/** Build the worker prompt for an auto-dispatched start; `requestAsFiled` appends any fields not quoted here. */
export function autoDispatchPrompt(w: Pick<WorkItem, 'id' | 'title' | 'brief' | 'requestedBy'> & { constraints?: string }): string {
  const parts = [
    `[from the orchestrator, for ${w.requestedBy.displayName}]`,
    w.brief.trim(),
  ];
  if (w.constraints?.trim()) parts.push('', `Constraints: ${w.constraints.trim()}`);
  return parts.join('\n');
}

// ---------------------------------------------------------------- shadow-mode comparison tracker

export const WRITE_DISPATCH_TOOLS: ReadonlySet<string> = new Set([
  'start_agent',
  'decide_work',
  'message_agent',
  'stop_agent',
  'interrupt_agent',
  'wake_me',
  'machine_cleanup',
  'set_app_config',
  'create_sandbox',
  'delete_sandbox',
]);

export interface ModelWorkObservation {
  workId: string;
  action: 'start' | 'queue' | 'block' | 'merge' | 'link' | 'ask' | 'reject' | 'done' | 'message' | 'flag_only';
  machine?: string;
  model?: string;
  overrideDuplicate?: string;
}

export interface ShadowComparison {
  kind: 'work' | 'notice';
  verdict: 'AGREE' | 'CONSERVATIVE' | 'DISAGREE';
  workId?: string;
  code: string;
  model: string;
}

export interface AutoDispatchStats {
  workAgree: number;
  workConservative: number;
  workDisagree: number;
  noticeAgree: number;
  noticeDisagree: number;
  liveStarted: number;
  liveQueued: number;
  liveDeferred: number;
  liveFallbacks: number;
  liveSuppressedNotices: number;
}

interface PendingWorkPlan {
  trigger: AutoDispatchTrigger;
  plan: AutoDispatchPlan;
  at: number;
}

const PLAN_TTL_MS = 30 * 60_000;

/**
 * Tracks shadow-mode plans and compares them against the dispatcher model's actual actions,
 * and records live-mode execution counters.
 */
export class AutoDispatchTracker {
  private pendingWork = new Map<string, PendingWorkPlan>();
  private turnSuppressedRules: string[] = [];
  private turnHadWakeNotice = false;
  private turnWriteTools: string[] = [];
  private counters: AutoDispatchStats = {
    workAgree: 0,
    workConservative: 0,
    workDisagree: 0,
    noticeAgree: 0,
    noticeDisagree: 0,
    liveStarted: 0,
    liveQueued: 0,
    liveDeferred: 0,
    liveFallbacks: 0,
    liveSuppressedNotices: 0,
  };
  private log: (line: string) => void;
  private now: () => number;

  constructor(opts: { log?: (line: string) => void; now?: () => number } = {}) {
    this.log = opts.log ?? ((line) => console.log(line));
    this.now = opts.now ?? (() => Date.now());
  }

  stats(): Readonly<AutoDispatchStats> {
    return { ...this.counters };
  }

  private prune() {
    const cutoff = this.now() - PLAN_TTL_MS;
    for (const [id, p] of this.pendingWork) {
      if (p.at < cutoff) this.pendingWork.delete(id);
    }
  }

  recordWorkPlan(workId: string, trigger: AutoDispatchTrigger, plan: AutoDispatchPlan, mode: AutoDispatchMode) {
    this.prune();
    const summary = planSummary(plan);
    if (mode === 'shadow') {
      this.pendingWork.set(workId, { trigger, plan, at: this.now() });
      this.log(`[auto-dispatch] shadow plan trigger=${trigger} work=${workId} plan=${summary}`);
    } else if (mode === 'live') {
      if (plan.decision === 'defer_to_model') this.counters.liveDeferred++;
      this.log(`[auto-dispatch] live plan trigger=${trigger} work=${workId} plan=${summary}`);
    }
  }

  recordLiveOutcome(workId: string, outcome: 'started' | 'queued' | 'held' | 'fallback', detail: string) {
    if (outcome === 'started') this.counters.liveStarted++;
    else if (outcome === 'queued') this.counters.liveQueued++;
    else if (outcome === 'fallback') this.counters.liveFallbacks++;
    this.log(`[auto-dispatch] live ${outcome} work=${workId} detail=${clip(detail, 240)}`);
  }

  recordNotice(c: NoticeClassification, text: string, mode: AutoDispatchMode) {
    if (mode === 'shadow') {
      if (c.action === 'suppress') {
        this.turnSuppressedRules.push(c.rule);
        this.log(`[auto-dispatch] shadow notice rule=${c.rule} text=${JSON.stringify(clip(text.replace(/\s+/g, ' '), 120))}`);
      } else {
        this.turnHadWakeNotice = true;
      }
    } else if (mode === 'live' && c.action === 'suppress') {
      this.counters.liveSuppressedNotices++;
      this.log(`[auto-dispatch] live suppressed rule=${c.rule} text=${JSON.stringify(clip(text.replace(/\s+/g, ' '), 120))}`);
    }
  }

  observeModelToolCall(toolName: string) {
    if (WRITE_DISPATCH_TOOLS.has(toolName)) this.turnWriteTools.push(toolName);
  }

  observeModelWorkAction(obs: ModelWorkObservation): ShadowComparison | undefined {
    this.prune();
    const pending = this.pendingWork.get(obs.workId);
    if (!pending) return undefined;
    this.pendingWork.delete(obs.workId);

    const { plan } = pending;
    const code = planSummary(plan);
    const model = `${obs.action}${obs.machine ? `@${obs.machine}` : ''}${obs.model ? `(${obs.model})` : ''}${obs.overrideDuplicate ? '+override_dup' : ''}`;

    let verdict: ShadowComparison['verdict'];
    if (plan.decision === 'start') {
      if (obs.action === 'start' && !obs.model && !obs.overrideDuplicate) verdict = 'AGREE';
      else verdict = 'DISAGREE';
    } else if (plan.decision === 'queue') {
      if (obs.action === 'queue') verdict = 'AGREE';
      else verdict = 'DISAGREE';
    } else if (plan.decision === 'noop_stay_queued') {
      if (obs.action === 'queue') verdict = 'AGREE';
      else verdict = 'DISAGREE';
    } else {
      // plan.decision === 'defer_to_model'
      if (obs.action === 'start' && !obs.model && !obs.overrideDuplicate) verdict = 'CONSERVATIVE';
      else if (obs.action === 'queue') verdict = 'CONSERVATIVE';
      else verdict = 'AGREE';
    }

    if (verdict === 'AGREE') this.counters.workAgree++;
    else if (verdict === 'CONSERVATIVE') this.counters.workConservative++;
    else this.counters.workDisagree++;

    const cmp: ShadowComparison = { kind: 'work', verdict, workId: obs.workId, code, model };
    this.log(`[auto-dispatch] shadow compare kind=work work=${obs.workId} verdict=${verdict} code=${code} model=${model} totals=agree:${this.counters.workAgree}/cons:${this.counters.workConservative}/disagree:${this.counters.workDisagree}`);
    return cmp;
  }

  observeDispatcherTurnEnd(): ShadowComparison | undefined {
    const suppressed = this.turnSuppressedRules;
    const woke = this.turnHadWakeNotice;
    const tools = this.turnWriteTools;
    this.turnSuppressedRules = [];
    this.turnHadWakeNotice = false;
    this.turnWriteTools = [];

    if (!suppressed.length || woke) return undefined;
    const verdict: ShadowComparison['verdict'] = tools.length === 0 ? 'AGREE' : 'DISAGREE';
    if (verdict === 'AGREE') this.counters.noticeAgree++;
    else this.counters.noticeDisagree++;

    const code = `suppress(${[...new Set(suppressed)].join(',')})`;
    const model = tools.length === 0 ? 'no-op' : `tools(${[...new Set(tools)].join(',')})`;
    const cmp: ShadowComparison = { kind: 'notice', verdict, code, model };
    this.log(`[auto-dispatch] shadow compare kind=notice verdict=${verdict} code=${code} model=${model} totals=agree:${this.counters.noticeAgree}/disagree:${this.counters.noticeDisagree}`);
    return cmp;
  }
}

export function planSummary(plan: AutoDispatchPlan): string {
  switch (plan.decision) {
    case 'start':
      return `start@${plan.machine}${plan.sandbox ? `/${plan.sandbox.split('/').pop()}` : '(light)'}[${plan.needs}]${plan.modelReason ? '(small)' : ''}`;
    case 'queue':
      return `queue${plan.needs.length ? `(${plan.needs.join(',')})` : ''}`;
    case 'noop_stay_queued':
      return 'noop_stay_queued';
    case 'defer_to_model':
      return `defer(${plan.reason})`;
  }
}

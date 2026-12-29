// What a request costs (w859, asked by Lothsahn: "track the per workitem spend as well as the transcript so we can
// optimize token usage"). The pure half, shared by the agent sessions (which measure), the portal (which stores) and
// the web (which shows): the token record, the list prices, and the ContextMeter that says where a session's context
// tokens go. docs/spend.md explains how the numbers are taken and attributed.
//
// Dollars and tokens come from Claude Code's own per-turn usage (the SDK result's modelUsage and total_cost_usd), never
// from an estimate. Only the split of a session's context among kinds of content (ContextMeter) is an estimate: Claude
// Code reports how big each call's context was, not what is in it, so the content is counted in characters and the
// calls' real token counts are shared out in proportion. It says so wherever it is shown.

/** Tokens and dollars of one model, input counted as the API does: `in` is the uncached part, `cr` cache reads, `cw` cache writes. */
export interface Tok {
  in: number;
  out: number;
  cr: number;
  cw: number;
  usd: number;
}
export const zeroTok = (): Tok => ({ in: 0, out: 0, cr: 0, cw: 0, usd: 0 });
export function addTok(a: Tok, b: Partial<Tok>): Tok {
  return { in: a.in + (b.in ?? 0), out: a.out + (b.out ?? 0), cr: a.cr + (b.cr ?? 0), cw: a.cw + (b.cw ?? 0), usd: a.usd + (b.usd ?? 0) };
}
export const scaleTok = (a: Tok, f: number): Tok => ({ in: a.in * f, out: a.out * f, cr: a.cr * f, cw: a.cw * f, usd: a.usd * f });
export const sumTok = (xs: Iterable<Tok>): Tok => {
  let t = zeroTok();
  for (const x of xs) t = addTok(t, x);
  return t;
};
export type ModelTok = Record<string, Tok>;
export function addModels(a: ModelTok, b: ModelTok, f = 1): ModelTok {
  const out: ModelTok = { ...a };
  for (const [m, t] of Object.entries(b)) out[m] = addTok(out[m] ?? zeroTok(), f === 1 ? t : scaleTok(t, f));
  return out;
}
/** Everything in a Tok that counts as tokens read or written (not dollars). */
export const allTokens = (t: Tok) => t.in + t.out + t.cr + t.cw;

/**
 * The SDK's per-model totals for one query() call, cumulative over its turns (result.modelUsage): this is what the
 * result event carries. A resumed conversation continues from the totals it saved, so the first result already holds the
 * earlier turns; the portal takes differences against the last totals it saw (server/spend.ts).
 */
export type Cumulative = ModelTok;

/** Where the context tokens of the calls in a turn went, by kind of content (ContextMeter). `usd` is at list prices. */
export interface CatTok {
  usd: number;
  /** Input-side tokens (read, written, uncached) charged to it. */
  tok: number;
}
export type Cats = Record<string, CatTok>;

/**
 * The phases of a worker session (w2018, docs/spend.md "Where a worker session's money goes, by phase"): `research` until its first
 * edit (Edit, Write, NotebookEdit, a Unity script edit), `implement` until its first push (git push, ff-pr push, gh pr create), then
 * `after-push` while it works on that pull request, then `other-pr` (w11699): after the merge, and on any other branch. Back on the first
 * branch before its merge it is `after-push` again (PhaseTracker). Before w11699 `after-push` ran to the end of the conversation.
 * MEASURED under the old counting on beast (w2008, 148 sessions of 2026-10-19..24): 14% / 30% / 56%.
 */
export const PHASES = ['research', 'implement', 'after-push', 'other-pr'] as const;
export type Phase = (typeof PHASES)[number];
export const PHASE_LABEL: Record<Phase, string> = { research: 'research before the first edit', implement: 'implementing', 'after-push': 'after the first push', 'other-pr': 'after its merge or on another PR' };
/** A push: the call that runs it is still in the phase before; the calls after it are `after-push`. */
export const PUSH_COMMAND = /\b(git\s+push|ff-pr\s+push|gh\s+pr\s+create)\b/;
const EDIT_TOOL = /^(Edit|MultiEdit|Write|NotebookEdit|mcp__UnityMCP__(apply_text_edits|script_apply_edits|create_script))$/;
/** The phase after a tool call by its name and text alone, and whether it was a push; the branch and the merge are PhaseTracker's. */
export function nextPhase(phase: Phase, name: string, input: unknown): { phase: Phase; push: boolean } {
  const cmd = (name === 'Bash' || name === 'PowerShell') && input && typeof (input as { command?: unknown }).command === 'string' ? (input as { command: string }).command : '';
  if (cmd && PUSH_COMMAND.test(cmd)) return { phase: phase === 'other-pr' ? phase : 'after-push', push: true };
  if (phase === 'research' && EDIT_TOOL.test(name)) return { phase: 'implement', push: false };
  return { phase, push: false };
}

/** What a command does to the branch a session works on (w11699). `sure`: the name is a branch for certain, not perhaps a file. */
type BranchStep = { do: 'switch'; name: string; create?: boolean; sure?: boolean } | { do: 'push'; name?: string } | { do: 'merge' };
/** Not a branch a pull request is made on: going there starts no other work. */
const NOT_A_PR_BRANCH = /^(main|master|release|HEAD|-|[0-9a-f]{7,40}|(origin|upstream)\/.*|.*[~^].*)$/;
const branchName = (s: string) => s.replace(/^\+/, '').replace(/^refs\/heads\//, '');

/** The branch steps of a shell command, in order. A deleted remote branch is no step. */
export function branchSteps(cmd: string): BranchStep[] {
  const out: BranchStep[] = [];
  for (const part of cmd.split(/&&|\|\||[;|\n()`]/)) {
    const w = part.replace(/["']/g, '').trim().split(/\s+/);
    if (/^(echo|printf|grep|rg)$/.test(w[0] ?? '')) continue;
    const at = w.findIndex((x) => /^(git|gh|ff-pr|ffu-slot)$/.test(x));
    if (at < 0) continue;
    const tool = w[at];
    let a = w.slice(at + 1);
    /** The value of the first of these options, `--x v` or `--x=v`. */
    const opt = (...names: string[]): string | undefined => {
      for (let i = 0; i < a.length; i++) {
        if (names.includes(a[i])) return a[i + 1];
        const eq = a[i].indexOf('=');
        if (eq > 0 && names.includes(a[i].slice(0, eq))) return a[i].slice(eq + 1);
      }
      return undefined;
    };
    if (tool === 'ff-pr') {
      if (a[0] === 'push') out.push({ do: 'push' });
      else if (a[0] === 'merge') out.push({ do: 'merge' });
    } else if (tool === 'ffu-slot') {
      const name = a[0] === 'take' ? opt('--branch') : undefined;
      if (name) out.push({ do: 'switch', name: branchName(name), sure: true });
    } else if (tool === 'gh') {
      if (a[0] !== 'pr') continue;
      if (a[1] === 'create') {
        const head = opt('--head', '-H')?.replace(/^[^:]*:/, '');
        out.push({ do: 'push', ...(head ? { name: head } : {}) });
      } else if (a[1] === 'merge' && !a.includes('--auto') && !a.includes('--disable-auto')) out.push({ do: 'merge' });
    } else {
      while (a[0]?.startsWith('-')) a = a.slice(a[0] === '-C' || a[0] === '-c' ? 2 : 1);
      const verb = a[0];
      a = a.slice(1);
      const plain = a.filter((x) => !x.startsWith('-') && !/^\d?>/.test(x));
      const made = verb === 'checkout' || (verb === 'worktree' && a[0] === 'add') ? opt('-b', '-B') : verb === 'switch' ? opt('-c', '-C', '--create', '--force-create') : undefined;
      if (made) {
        // `-b x origin/x` picks up a branch that exists: it starts nothing new
        out.push({ do: 'switch', name: made, sure: true, ...(plain.includes(`origin/${made}`) ? {} : { create: true }) });
      } else if (verb === 'switch' && plain[0]) out.push({ do: 'switch', name: plain[0], sure: true });
      else if (verb === 'checkout' && plain.length === 1 && !a.includes('--')) out.push({ do: 'switch', name: plain[0] });
      else if (verb === 'symbolic-ref' && plain[0] === 'HEAD' && plain[1]) out.push({ do: 'switch', name: branchName(plain[1]), sure: true, create: true });
      else if (verb === 'push') {
        if (a.includes('--delete') || a.includes('-d') || plain[1]?.startsWith(':')) continue;
        const name = branchName(plain[1]?.split(':').pop() ?? '');
        out.push({ do: 'push', ...(name && name !== 'HEAD' ? { name } : {}) });
      }
    }
  }
  return out;
}

/** Where a session is among its pull requests (w11699), saved with the meter's tally. */
export interface PhaseState {
  phase: Phase;
  /** The branch it is on, and the one its first push was of (each absent: no command named it). */
  branch?: string;
  home?: string;
  homeMerged?: boolean;
  /** Other branches it pushed and has not merged, the newest last. */
  pushed?: string[];
  /** In `other-pr`: on a branch it already pushed, so this is that pull request's own after-push work. */
  otherPushed?: boolean;
}

/**
 * The phase of a session, call by call (w2018, w11699). The first push ends `implement`; its pull request's merge, or a move to
 * another branch, ends `after-push`. It sees only commands: a merge FF Factory made while the session slept shows at its next
 * branch, and work in a second clone that names no branch counts for the branch before.
 */
export class PhaseTracker {
  private s: PhaseState;
  /** Tool calls that merge, until their result says whether they did. */
  private merges = new Set<string>();
  constructor(s?: PhaseState) {
    this.s = s ? { ...s, ...(s.pushed ? { pushed: [...s.pushed] } : {}) } : { phase: 'research' };
  }
  get phase(): Phase {
    return this.s.phase;
  }
  get otherPushed(): boolean {
    return this.s.phase === 'other-pr' && !!this.s.otherPushed;
  }
  snapshot(): PhaseState {
    return { ...this.s, ...(this.s.pushed ? { pushed: [...this.s.pushed] } : {}) };
  }
  /** A tool call; true when it was a push. */
  tool(id: string, name: string, input: unknown): boolean {
    const n = nextPhase(this.s.phase, name, input);
    const arg = (k: string) => (input && typeof (input as Record<string, unknown>)[k] === 'string' ? ((input as Record<string, unknown>)[k] as string) : '');
    if (name === 'mcp__machine__switch_branch' && arg('branch')) this.to({ do: 'switch', name: arg('branch'), sure: true });
    let pushed = false;
    for (const st of name === 'Bash' || name === 'PowerShell' ? branchSteps(arg('command')) : []) {
      if (st.do === 'switch') this.to(st);
      else if (st.do === 'merge') this.merges.add(id);
      else {
        this.push(st.name);
        pushed = true;
      }
    }
    // a push only nextPhase's looser reading sees (a deleted branch included) still ends `implement`, as it always did
    if (!pushed && this.s.phase !== 'after-push' && this.s.phase !== 'other-pr') {
      if (n.phase === 'after-push') this.push(undefined);
      else this.s.phase = n.phase;
    }
    return n.push;
  }
  /** A tool call's result: a merge that went through ends the pull request's after-push work. */
  result(id: string, text: string, isError = false) {
    if (!this.merges.delete(id) || isError) return;
    // ff-pr says how it ended ("merged at head", "not merged", "refused"); gh pr merge says nothing when it worked
    const said = /^ff-pr: /m.test(text);
    if (said ? !/^ff-pr: \S+ merged at head/m.test(text) : /not mergeable|GraphQL|failed|refused|not possible|HTTP \d/i.test(text)) return;
    const s = this.s;
    if (s.phase === 'after-push') {
      s.phase = 'other-pr';
      s.homeMerged = true;
    } else if (s.phase === 'other-pr') s.pushed = s.pushed?.filter((b) => b !== s.branch);
    s.otherPushed = false;
  }
  private to(st: { do: 'switch'; name: string; create?: boolean; sure?: boolean }) {
    const s = this.s;
    if (NOT_A_PR_BRANCH.test(st.name)) return;
    // `git checkout x` may name a file: only a branch known from before counts
    if (!st.sure && st.name !== s.home && !s.pushed?.includes(st.name)) return;
    if (s.phase === 'research' || s.phase === 'implement') {
      s.branch = st.name;
      return;
    }
    // The first push named no branch: one picked up again, not made, is taken for it
    if (s.home === undefined && s.phase === 'after-push' && !st.create) s.home = st.name;
    s.branch = st.name;
    const home = st.name === s.home && !s.homeMerged;
    s.phase = home ? 'after-push' : 'other-pr';
    s.otherPushed = !home && !!s.pushed?.includes(st.name);
  }
  private push(name: string | undefined) {
    const s = this.s;
    if (s.phase === 'research' || s.phase === 'implement') {
      s.branch = name ?? s.branch;
      s.home = s.branch;
      s.phase = 'after-push';
      return;
    }
    if (name && name !== s.branch) this.to({ do: 'switch', name, sure: true });
    if (s.phase !== 'other-pr') return;
    s.otherPushed = true;
    if (s.branch) s.pushed = [...(s.pushed ?? []).filter((b) => b !== s.branch), s.branch].slice(-20);
  }
}

/**
 * A day's phase reading (w2018): list-price dollars by phase, and the pushes made. `otherPushed` (w11699) is the part of `other-pr`
 * spent on a later pull request after its own push: already in `other-pr`, never added to it.
 */
export type PhaseDay = Partial<Record<Phase, number>> & { pushes?: number; otherPushed?: number };

/** One turn's reading of its context (ContextMeter.drain). */
export interface MeterTurn {
  /** Model calls of the main loop in the turn (a subagent's own calls are not counted). */
  calls: number;
  /** w2018: the turn's metered dollars by the phase each call ran in, and the pushes it made. */
  phases?: Partial<Record<Phase, number>>;
  /** w11699: the part of `phases['other-pr']` on a later pull request after its own push. */
  otherPushed?: number;
  pushes?: number;
  cats: Cats;
  /** Reads of a range of a file this session already read (Read, sed -n, cat): how many, their characters, those after a compaction. */
  reread?: { n: number; chars: number; afterCompact: number };
  /** The largest context a call of the turn read, and the last one's. */
  ctxMax: number;
  ctxEnd: number;
  /** A compaction (or /clear) shrank the context in this turn. */
  compacted?: boolean;
  /**
   * This process resumed a conversation (w1484): `kept` when the meter picked up its tally (the saved MeterState, or the one it
   * held), with the base its first call measured and the one the process before measured, `by` the cache (its read covered the
   * earlier base: the same tokens), by counting (its context less the history and what is new), or `history-shrank` (it counted
   * less than the base before: the history lost tokens the stream does not show, and the base stays), or `carried` (the base is still
   * inside a carried history, w1556: a compaction measures it); `kept: false` when it had none and the history is `carried`.
   */
  resumed?: { kept: true; base: number; prevBase: number; by: 'cache' | 'count' | 'history-shrank' | 'carried' } | { kept: false };
}

/**
 * What the meter knows of a conversation's context, saved after every call so that the next process of the same conversation
 * picks it up (w1484, ContextMeter.snapshot and resume): the characters held by kind, what is new since the last call, the last
 * call's context and the base its process measured, and the files read (hashed). Without it a resumed process's history was
 * one lump of `carried`.
 */
export interface MeterState {
  v: 1;
  held: Record<string, number>;
  fresh: Record<string, number>;
  lastCtx: number;
  base?: number;
  /** The base is inside the carried history: the next compaction measures it (w1556). */
  baseCarried?: boolean;
  summaryNext: number;
  compacted: boolean;
  readSeen: string[];
  readSeenBeforeCompact: string[];
  /** w2018: the phase the conversation is in (absent: a tally saved before w2018, read as `research`). */
  phase?: Phase;
  /** w11699: the branches behind the phase (absent: a tally saved before w11699, or none named yet). */
  pr?: Omit<PhaseState, 'phase'>;
}
/**
 * The smallest base a conversation has (w1556): a base below it is inside a carried history, not measured. MEASURED: the first call of a
 * worker reads a median 54k tokens of base (p10 34k, docs/spend.md "Calibration"); Claude Code's system prompt and tool definitions alone
 * are over 20k. A tally saved with less (the carried resumes before w1556) has its base measured again by its next compaction.
 */
export const MIN_BASE = 8_000;
/** The newest files read a MeterState keeps (each a 14-character hash, readHash): enough to see a re-read, small enough to save after every call. */
export const METER_READS_KEPT = 1500;

/** What a result event carries (TranscriptEvent 'result' and 'system'): the SDK's cumulative totals, the main loop's own turn usage, the context reading. */
export interface TurnUsage {
  cum?: Cumulative;
  /** result.usage: the main loop's tokens in this turn, no dollars, no subagents. A fallback for the first result of a session seen without a baseline. */
  main?: { in: number; out: number; cr: number; cw: number };
  meter?: MeterTurn;
  /** The first result of a new agent process whose totals started again from zero (the SDK did not carry the saved ones): `cum` is this turn in full. */
  restarted?: boolean;
  /**
   * w2653: the model and reasoning effort the process ran this turn on, as it passed them to the SDK (AgentSession.start and
   * switchModel; effort absent: none was passed, so the CLI's own default). Absent on a daemon older than w2653.
   */
  run?: TurnRun;
  /** w9226: whether Gemini (agy) token counts came from agy's gen_metadata DB ('measured') or ACP step/char fallback ('estimated'). */
  agySource?: 'measured' | 'estimated';
  /** w9226: number of model calls inside a Gemini (agy) turn. */
  agyCalls?: number;
  /** w9226: ending context size of a Gemini (agy) turn (ACP usage_update.used), kept beside per-call tokens. */
  agyCtxEnd?: number;
  /** w9226: safe label of the account / sign-in the process ran this turn on (never a token or secret). */
  account?: string;
}

/** w2653: what a turn ran on. */
export interface TurnRun {
  model?: string;
  effort?: string;
}

/**
 * w2653: one stretch of a session on one model and effort: the first is how it started, each later one a change. `src`
 * recorded: the turn's own result said so (TurnUsage.run, or the session's launch fields); inferred: filled in from a
 * default (the config default of its role at the time, or the model that billed most), never seen.
 */
export interface SessionRun {
  at: string;
  model?: string;
  effort?: string;
  src: 'recorded' | 'inferred';
  /** With src inferred: what it was inferred from, in a few words. */
  from?: string;
}

/**
 * Totals a new agent process reports below the last ones seen (w2007): either a count that began again (this turn alone,
 * counted in full) or the CLI's saved totals from a few turns back (it resumed from an older save), which hold the session's
 * whole running total. Counting the second as one turn billed Ben's orchestrator $425 for four turns named w1737 (925M cache
 * reads in a request that lived 1 h 43 min, where a coordinator's turn reads at most a few million) and the dispatcher about
 * $290 for eight turns named w1349-w1351. The turn's own main-loop usage tells them apart: a count that began again holds about
 * this turn (with its subagents), a carried one hundreds of turns. `read`: input, cache read and cache write tokens, summed over
 * the models; `total`, `last`: the dollar totals now and at the last result.
 */
export function carriedTotals(read: number, mainRead: number | undefined, total: number, last: number): boolean {
  return mainRead !== undefined && last > 0 && total >= last * 0.5 && read > 4 * mainRead + 2_000_000;
}

/** The kinds of content a context holds, in the order they are shown. The list comes from what the tool results of a week of workers held. */
export const CATEGORIES = [
  'base',
  'summary',
  'carried',
  'compact-carry',
  'reminder',
  'hook',
  'unitemised',
  'brief',
  'assistant',
  'file-read',
  'reread',
  'search',
  'git',
  'ci-poll',
  'build-test',
  'shell',
  'edit',
  'mcp-unity',
  'mcp-machine',
  'web',
  'subagent',
  'other',
] as const;
export type Category = (typeof CATEGORIES)[number];
export const CATEGORY_LABEL: Record<string, string> = {
  base: 'Base context (system prompt, tool definitions, CLAUDE.md, skill and agent lists): measured by the first call of each process, and the CLAUDE.md and lists a resumed process sends again',
  summary: 'Summary left by a compaction',
  carried: "Context carried over from before this process started (a conversation resumed after a restart whose meter state was not kept: one from before w1484, or one moved to another machine): not itemised, the base context included",
  'compact-carry': 'What a compaction carried over beside its summary: the newest messages it kept, the files and tasks it attached again',
  reminder: "Claude Code's own reminders in the context (the tokens left, edited files, diagnostics, the date and environment), read from its transcript",
  hook: 'Hook output Claude Code added to the context (PreToolUse and Stop hooks), read from its transcript',
  unitemised: "What the meter could not itemise: the error of its characters' estimate, and what Claude Code adds when its transcript cannot be read",
  brief: 'Messages to the agent (briefs, follow-ups, harness notices, task notifications)',
  assistant: "The agent's own text, thinking and tool calls (output tokens included)",
  'file-read': 'File reads (Read, sed -n, cat, head, tail)',
  reread: 'Re-reads of a range of a file it already read',
  search: 'Searches (Grep, Glob, grep, find, ls)',
  git: 'git and gh (not CI)',
  'ci-poll': 'CI and wait polling (gh pr checks, gh run, sleep and until loops, Monitor)',
  'build-test': 'Builds, tests and scripts (python, node, npm, dotnet, tsc, unity-slot, Unity tests)',
  shell: 'Other shell output',
  edit: 'Edits and writes',
  'mcp-unity': 'Unity editor tools and MCP resources',
  'mcp-machine': 'Machine tools (read_work, unity, publish_review, wake_me, blocked_on, …)',
  web: 'Web fetch and search',
  subagent: 'Subagent results',
  other: 'Other tools',
};

/**
 * Characters of tool output and messages per newly written context token, MEASURED on a week of beast's sessions: a least-squares
 * fit over 52,187 calls of the tokens a call wrote (cache write plus uncached input) on the characters of tool results and
 * messages since the previous call and that call's output tokens gave 0.431 tokens per character (2.32 characters per token),
 * 1.01 tokens per output token and 96 tokens per call of nothing visible (docs/spend.md "Calibration"). It is lower than the 3 to 4
 * of plain text because paths, JSON and escapes tokenize densely. The 96 a call (system reminders, hook output) fall in `base`.
 */
export const CHARS_PER_TOKEN = 2.3;
/** Output tokens per visible character of the agent's text and tool calls: thinking is output no transcript shows (MEASURED on the same week: 30.8M output tokens for 40.9M visible characters). */
export const OUTPUT_TOKENS_PER_CHAR = 0.75;
/** What an image in a tool result costs the context, in characters at CHARS_PER_TOKEN (a guess: about 1,500 tokens). */
export const IMAGE_CHARS = 3200;

// ---------------------------------------------------------------------------------------------------------------------
// List prices, USD per million tokens:
// - Claude: https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-24, w11230). Cache writes are 1.25x
//   input for 5 minutes and 2x for 1 hour on every Claude model (`listUsd`); cache reads differ by version.
// - Gemini: https://ai.google.dev/gemini-api/docs/pricing (Standard Paid Tier, read 2026-12-29, w11826). Output rates
//   include thinking tokens; Gemini 4 models have a unified 1M-token context window (no 200k tier) and implicit caching
//   only at 0.05x input (`cw` is 0; starting 2027-01-12 Gemini 4 cache writes become 1.25x input).
// For Claude, dollars come from the SDK's own costUSD and list prices are used to weigh context categories and price
// estimates. For Gemini (`agy` on a Google subscription reports $0), list prices are used to compute API-equivalent USD
// from measured (gen_metadata / ACP usage) or estimated tokens, equivalent to Claude Code's list-price reporting.
// ---------------------------------------------------------------------------------------------------------------------
export interface Price {
  in: number;
  out: number;
  cr: number;
}
/**
 * Each Claude family's prices, newest first, each from the version it began with. A version takes the newest row not newer
 * than itself, so a release after the last row costs what the newest known one does until its own price is added; one older
 * than every row takes the oldest. scripts/compact-compare.py holds a copy.
 */
const PRICES: Readonly<Record<string, readonly (readonly [major: number, minor: number, p: Price])[]>> = {
  fable: [
    [5, 2, { in: 8, out: 40, cr: 0.2 }],
    [5, 1, { in: 10, out: 50, cr: 0.25 }],
    [5, 0, { in: 10, out: 50, cr: 1 }],
  ],
  mythos: [
    [5, 2, { in: 8, out: 40, cr: 0.2 }],
    [5, 1, { in: 10, out: 50, cr: 0.25 }],
    [5, 0, { in: 10, out: 50, cr: 1 }],
  ],
  opus: [
    [5, 5, { in: 4, out: 20, cr: 0.2 }], // 5.6 too
    [4, 5, { in: 5, out: 25, cr: 0.5 }], // 4.5 to 5
    [4, 0, { in: 15, out: 75, cr: 1.5 }],
  ],
  sonnet: [
    [5, 5, { in: 2, out: 10, cr: 0.1 }], // 5.6 too
    [5, 0, { in: 2, out: 10, cr: 0.2 }],
    [4, 0, { in: 3, out: 15, cr: 0.3 }],
  ],
  haiku: [
    [5, 5, { in: 0.1, out: 0.5, cr: 0.01 }], // prompts up to 100,000 tokens; a longer one costs 5x, which a turn's summed tokens cannot show
    [4, 5, { in: 1, out: 5, cr: 0.1 }],
  ],
};
/**
 * Official Google Gemini API Standard Paid Tier list prices (USD per 1M tokens; https://ai.google.dev/gemini-api/docs/pricing,
 * read 2026-12-29, w11826). Matched in order against lowercased model IDs (with optional `models/` or `google/` prefix and
 * effort suffixes such as `-xhigh`).
 */
const GEMINI_PRICES: readonly (readonly [re: RegExp, p: Price])[] = [
  // Gemini 4 series: flat unified 1M-token context window, implicit caching at 0.05x input, output includes thinking tokens.
  [/(?:^|\/)gemini-(?:4-)?(carbon|argon)(?:$|[-_])/, { in: 4, out: 20, cr: 0.2 }], // argon retired and rerouted to carbon
  [/(?:^|\/)gemini-(?:4-)?neon(?:$|[-_])/, { in: 3, out: 15, cr: 0.15 }],
  [/(?:^|\/)gemini-(?:4-)?helium(?:$|[-_])/, { in: 1.5, out: 7.5, cr: 0.075 }],
  [/(?:^|\/)gemini-(?:4-)?hydrogen(?:$|[-_])/, { in: 1.5, out: 7.5, cr: 0.075 }],
  // Standard Gemini 3 / 2.5 API models (text / image / video paid tier rates).
  [/(?:^|\/)gemini-3[.-][68]-flash(?:$|[-_])/, { in: 0.75, out: 3.75, cr: 0.075 }], // promo through 2026-12-31 ($1.50/$7.50/$0.15 from 2027-01-01)
  [/(?:^|\/)gemini-3[.-]5-flash-lite(?:$|[-_])/, { in: 0.3, out: 2.5, cr: 0.03 }],
  [/(?:^|\/)gemini-3[.-]1-pro(?:$|[-_])/, { in: 2, out: 12, cr: 0.2 }], // prompts <= 200k (>200k is $4/$18/$0.40, which summed turn tokens cannot separate)
  [/(?:^|\/)gemini-3[.-]1-flash-lite(?:$|[-_])/, { in: 0.25, out: 1.5, cr: 0.025 }],
  [/(?:^|\/)gemini-3-flash(?:$|[-_])/, { in: 0.5, out: 3, cr: 0.05 }],
  [/(?:^|\/)gemini-2[.-]5-flash-lite(?:$|[-_])/, { in: 0.1, out: 0.4, cr: 0.01 }],
];
const DEFAULT_PRICE: Price = { in: 2, out: 10, cr: 0.2 };
/** "claude-opus-5-6", "anthropic/claude-opus-5-6[1m]", "claude-opus-4-20250514" (4.0: a date is no minor version), or an alias ("opus", "sonnet[1m]"). */
const MODEL_ID = /(?:^|\/)(?:claude-)?(fable|mythos|opus|sonnet|haiku)(?:-(\d{1,2})(?!\d)(?:[-.](\d{1,2})(?!\d))?)?/;
export function priceOf(model: string | undefined): Price {
  const low = (model ?? '').toLowerCase();
  for (const [re, p] of GEMINI_PRICES) if (re.test(low)) return p;
  const m = MODEL_ID.exec(low);
  const rows = m && PRICES[m[1]!];
  if (!m || !rows) return DEFAULT_PRICE;
  if (!m[2]) return rows[0]![2]; // an alias runs the newest of its family
  const major = Number(m[2]);
  const minor = Number(m[3] ?? 0);
  return (rows.find(([a, b]) => major > a || (major === a && minor >= b)) ?? rows[rows.length - 1]!)[2];
}
/** The list price of some tokens: cache writes at the 1-hour rate (the CLI writes 1-hour entries) unless `cw5` says 5-minute. */
export function listUsd(model: string | undefined, t: Partial<Tok> & { cw5?: number }): number {
  const p = priceOf(model);
  const cw5 = t.cw5 ?? 0;
  const cw1 = (t.cw ?? 0) - cw5;
  return ((t.in ?? 0) * p.in + (t.out ?? 0) * p.out + (t.cr ?? 0) * p.cr + cw1 * 2 * p.in + cw5 * 1.25 * p.in) / 1e6;
}

// ---------------------------------------------------------------------------------------------------------------------
// What a tool result is: the categories of the week's tool output
// ---------------------------------------------------------------------------------------------------------------------

export interface ToolKind {
  cat: Category;
  /** With a file read: the file and the range, to see the same range read again. */
  readKey?: string;
}

/** `cd <dir> &&` / `cd <dir>;` at the start of a command is only where it runs. */
export function stripCd(cmd: string): string {
  let c = cmd.trim();
  for (let i = 0; i < 3; i++) {
    const m = /^cd\s+("[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/.exec(c);
    if (!m) break;
    c = c.slice(m[0].length).trim();
  }
  return c;
}

const normPath = (p: string) => p.replace(/\\/g, '/').replace(/^["']|["']$/g, '').toLowerCase();

/** A short stable hash of a read's key (two 32-bit FNV-1a, base 36): what the meter keeps of a file read, so its saved state stays small. */
export function readHash(key: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ key.length;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x01000193 + 2 * i + 1) >>> 0;
  }
  return a.toString(36).padStart(7, '0') + b.toString(36).padStart(7, '0');
}

/** The file a shell reader (sed -n 'a,bp' f, cat f, head -n 20 f, Get-Content f) reads, with its range. */
function shellRead(c: string): string | undefined {
  const m = /^(sed|cat|head|tail|type|Get-Content|gc|bat|nl)\b(.*)$/s.exec(c);
  if (!m) return undefined;
  // only the first command of a pipeline is the read
  const first = m[2].split(/\s*(?:\||&&|;|>)\s*/)[0];
  const toks = first.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const range = m[1] === 'sed' ? /(\d+),(\d+)p/.exec(first) : m[1] === 'head' || m[1] === 'tail' ? /-n?\s*(\d+)/.exec(first) : undefined;
  for (let i = toks.length - 1; i >= 0; i--) {
    const t = toks[i];
    if (t.startsWith('-') || /^['"]?\d+(,\d+)?p?['"]?$/.test(t) || /^['"]\d+/.test(t)) continue;
    if (m[1] === 'sed' && /^['"]?[0-9$,]*[pdqs]/.test(t) && !/[./\\]/.test(t)) continue;
    return `${normPath(t)}:${m[1]}${range ? `:${range[1]}${range[2] ? `-${range[2]}` : ''}` : ''}`;
  }
  return undefined;
}

const CI = /\bgh\s+(pr\s+checks|run\s+(view|watch|list)|workflow\s+view)\b|\bgh\s+api\b[^\n]*\b(check-runs|check-suites|actions\/runs)\b|\b(until|while)\b[^\n]*\b(gh|sleep)\b|^\s*sleep\s+\d|\bStart-Sleep\b/;
const BUILD = /^(python3?|py|node|npm|npx|pnpm|yarn|tsc|dotnet|cargo|make|cmake|pytest|unity-slot|bash|sh|powershell|pwsh|\.\/|\.\\|ffsb|fffctl|msbuild|gradle|go)\b/;
const SEARCH = /^(grep|egrep|rg|find|ls|dir|tree|Select-String|Get-ChildItem|fd|ag|locate|wc|which|where)\b/;
const GIT = /^(git|gh)\b/;

/** What kind of content a tool call's result is, from the tool name and input. */
export function toolKind(tool: string, input: unknown): ToolKind {
  const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const t = tool;
  if (t === 'Read') {
    const p = typeof inp.file_path === 'string' ? inp.file_path : '';
    return { cat: 'file-read', readKey: `${normPath(p)}:read:${inp.offset ?? 0}-${inp.limit ?? ''}${inp.pages ? `:p${inp.pages}` : ''}` };
  }
  if (t === 'Grep' || t === 'Glob' || t === 'LS') return { cat: 'search' };
  if (t === 'Edit' || t === 'Write' || t === 'NotebookEdit' || t === 'MultiEdit') return { cat: 'edit' };
  if (t === 'WebFetch' || t === 'WebSearch') return { cat: 'web' };
  if (t === 'Agent' || t === 'Task') return { cat: 'subagent' };
  if (t === 'Monitor' || t === 'ScheduleWakeup' || t === 'TaskOutput' || t === 'BashOutput' || t === 'TaskStop') return { cat: 'ci-poll' };
  if (t === 'Bash' || t === 'PowerShell') {
    const c = stripCd(typeof inp.command === 'string' ? inp.command : '');
    if (CI.test(c)) return { cat: 'ci-poll' };
    const key = shellRead(c);
    if (key) return { cat: 'file-read', readKey: key };
    if (GIT.test(c)) return { cat: 'git' };
    if (SEARCH.test(c)) return { cat: 'search' };
    if (BUILD.test(c)) return { cat: 'build-test' };
    return { cat: 'shell' };
  }
  if (t.startsWith('mcp__')) {
    if (/UnityMCP|unity/i.test(t)) return { cat: 'mcp-unity' };
    if (/wake_me|blocked_on|waiting_on_person|cancel_wake/.test(t)) return { cat: 'ci-poll' };
    return { cat: 'mcp-machine' };
  }
  if (t === 'ReadMcpResourceTool' || t === 'ListMcpResourcesTool') return { cat: 'mcp-unity' };
  return { cat: 'other' };
}

/** Attachments the CLI writes to its transcript as a record, never sent to the model. */
const RECORD_ATTACHMENTS = new Set(['prompt_snapshot', 'deferred_tools_record', 'thinking_drop', 'atis-latch']);
/** Attachments that carry the base context: the CLI's attachment pass sends them at a process's start and after a compaction. */
export const BASE_ATTACHMENTS = new Set(['instructions', 'skill_listing', 'agent_listing_delta', 'deferred_tools_delta', 'mcp_instructions_delta', 'session_context', 'model', 'auto_mode', 'remote_session_change', 'command_permissions']);
/** Attachments a compaction leaves beside its summary: the files and tasks it carries over. */
const COMPACT_ATTACHMENTS = new Set(['file', 'compact_file_reference', 'task_status', 'plan_file_reference', 'todo', 'invoked_skills', 'nested_memory']);

/**
 * The category of an attachment the CLI added to the context out of the stream's view (w1556), or undefined when it is not sent to
 * the model or the meter already counts it: the base attachments of a process's first call, and of the call after a compaction,
 * are in the base the meter measures (that call's context less what it saw added).
 */
export function hiddenKind(type: string, at: { firstCall: boolean; afterCompact: boolean }): string | undefined {
  if (RECORD_ATTACHMENTS.has(type)) return undefined;
  if (BASE_ATTACHMENTS.has(type)) return at.firstCall || at.afterCompact ? undefined : 'base';
  if (type.startsWith('hook_')) return 'hook';
  if (at.afterCompact && COMPACT_ATTACHMENTS.has(type)) return 'compact-carry';
  return 'reminder';
}

// ---------------------------------------------------------------------------------------------------------------------
// ContextMeter
// ---------------------------------------------------------------------------------------------------------------------

/** One model call's usage, as the assistant message reports it. */
export interface CallUsage {
  id: string;
  model?: string;
  in: number;
  out: number;
  cr: number;
  cw: number;
  /** Of `cw`, the 5-minute entries (the rest are 1-hour). */
  cw5?: number;
}

/**
 * Says where the context tokens of a session go. Feed it what the session sees in order: the user messages, the
 * assistant's content blocks, each tool call and its result, and each model call's usage. For every call it shares the call's real
 * token counts among the kinds of content the context holds, by characters: cache reads go to what was in the context
 * before the call, cache writes and uncached input to what is new since the previous call, and output tokens to the
 * agent's own text. The `base` (the system prompt, tool definitions, CLAUDE.md, skill lists) is measured once, by the first
 * call of the process: its context less what the meter saw added (w1469). After that a call's read is the base first,
 * then what the context held; its write is what is new, then the part of the base and the history the cache did not cover
 * (a cold cache rewrites them all); what is left either way is `unitemised` (reminders and hook output the stream never
 * shows, and the error of the characters' estimate), never the base. A context that suddenly shrinks (a compaction, a
 * /clear) starts a new epoch: the summary is `summary` and files read again after it are counted in `reread.afterCompact`.
 * A conversation goes on across processes (a restart, a usage hold, a follow-up after the host closed): the session saves
 * `snapshot()` after every call and the next process `resume()`s from it (w1484), so its history stays in its categories and
 * its base is measured again; only a resume with no saved state falls back to `carried`.
 *
 * Characters are the estimate; the totals per call are exact. A result's real tokens cannot be told apart from another's by
 * Claude Code's numbers, so the split inside a call is proportional to characters (CHARS_PER_TOKEN only fixes the base).
 */
export class ContextMeter {
  /** Characters of each kind in the context before the next call. */
  private held = new Map<string, number>();
  /** Characters added since the last call: the next call writes them. */
  private fresh = new Map<string, number>();
  private readonly tools = new Map<string, ToolKind>();
  private readonly readSeen = new Set<string>();
  private readSeenBeforeCompact = new Set<string>();
  private cur?: { id: string; model?: string; out: number };
  private lastCtx = 0;
  private turn = blankTurn();
  private compactedOnce = false;
  /** w2018: the conversation's phase; it is saved with the tally, so it outlives a process. */
  private phases = new PhaseTracker();
  /** The next call's unexplained cache read is a conversation resumed from before this process, not the base context (w1209). */
  private carriedNext = false;

  /** A compaction's summary, in tokens (compact_boundary post_tokens): the call that shows the context shrunk writes it (w1469). */
  private summaryNext = 0;
  /** The base context in tokens, measured by this process's first call (0 on a carried one: its carried context holds it). */
  private base?: number;
  /**
   * The base is inside the carried history (a resume with no tally, w1556): no call can tell it apart until a compaction leaves only
   * the base and the summary, and that call measures it. Before w1556 it stayed 0 for good: after the compaction dropped `carried`,
   * every call read the base as `unitemised` (w1510: 37% of its cost).
   */
  private baseCarried = false;
  /** A compaction finished (compact_boundary): the attachments before the next call are the ones it sends with its summary. */
  private compactNext = false;
  /**
   * A new process resumed the conversation with its tally kept (w1484): the next call measures this process's base. When its cache
   * read covers the base the process before measured (`prevBase`), the prompt begins with exactly those tokens (a cache read is an
   * exact prefix match), so the base is the same. Otherwise (a cold cache, a system prompt that changed: its git status, CLAUDE.md) it
   * is the call's context less the history the last call read (`hist`, real tokens: its context less its base) and what is new since.
   */
  private rebaseNext?: { hist: number; prevBase: number };

  /** This process resumed an earlier conversation: its first call reads a context the meter never saw built. */
  carry() {
    if (this.lastCtx === 0) this.carriedNext = true;
  }

  /**
   * A new process resumed the conversation (w1484). With the tally of the process before (`state`, saved by snapshot after its
   * every call), or with what this meter already holds of it (the same AgentSession started the process again), the history
   * stays in its categories and only the base is measured again, by the first call. With neither it is carried (carry).
   * Returns whether the tally was kept.
   */
  resume(state?: MeterState): boolean {
    if (this.lastCtx === 0 && state?.v === 1 && state.lastCtx > 0) this.restore(state);
    if (this.lastCtx === 0) {
      this.carry();
      return false;
    }
    this.carriedNext = false;
    // A tally saved with a base no real base is that small (the carried history held it, before w1556) is healed the same way.
    if (!this.baseCarried && (this.base ?? 0) < MIN_BASE) this.baseCarried = true;
    this.rebaseNext = { hist: Math.max(0, this.lastCtx - (this.base ?? 0)), prevBase: this.base ?? 0 };
    return true;
  }

  /** What the meter knows of the conversation now, to be saved for the next process (resume). */
  snapshot(): MeterState {
    const last = (s: Set<string>) => [...s].slice(-METER_READS_KEPT);
    const { phase, ...pr } = this.phases.snapshot();
    return {
      v: 1,
      held: Object.fromEntries(this.held),
      fresh: Object.fromEntries(this.fresh),
      lastCtx: this.lastCtx,
      ...(this.base !== undefined ? { base: this.base } : {}),
      ...(this.baseCarried ? { baseCarried: true } : {}),
      summaryNext: this.summaryNext,
      compacted: this.compactedOnce,
      readSeen: last(this.readSeen),
      readSeenBeforeCompact: last(this.readSeenBeforeCompact),
      ...(phase !== 'research' ? { phase } : {}),
      ...(Object.keys(pr).length ? { pr } : {}),
    };
  }

  private restore(s: MeterState) {
    const map = (r: Record<string, number> | undefined) => new Map(Object.entries(r ?? {}).filter(([, v]) => Number.isFinite(v) && v > 0));
    this.held = map(s.held);
    this.fresh = map(s.fresh);
    this.lastCtx = s.lastCtx;
    this.base = s.base;
    this.baseCarried = !!s.baseCarried;
    this.summaryNext = s.summaryNext > 0 ? s.summaryNext : 0;
    this.compactedOnce = !!s.compacted;
    this.readSeen.clear();
    for (const k of s.readSeen ?? []) this.readSeen.add(k);
    this.readSeenBeforeCompact = new Set(s.readSeenBeforeCompact ?? []);
    this.phases = new PhaseTracker({ ...s.pr, phase: s.phase && (PHASES as readonly string[]).includes(s.phase) ? s.phase : 'research' });
  }

  /**
   * The current call's final output tokens (the stream's message_delta, w1469). The SDK sends a call's assistant messages as
   * each content block ends, with message_start's usage (an output of about 1); the CLI puts the real count on them only
   * afterwards, in its own transcript. Without this the agent's output, thinking included, read again by every later call,
   * fell in `base`: replayed on beast's 3 days (2026-10-15..18), base read 60% with message_start's count and 28% with the real one.
   */
  output(tokens: number) {
    if (!this.cur || !(tokens > this.cur.out)) return;
    this.chargeOutput(tokens - this.cur.out, this.cur.model, true);
    this.cur.out = tokens;
  }

  /** A compaction finished; its summary holds `tokens` (w1469: it was counted as base, every call after it). */
  summary(tokens: number) {
    if (tokens > 0) this.summaryNext = tokens;
    this.compactNext = true;
  }

  /**
   * An attachment Claude Code put in the context without the stream showing it (w1556), as its own transcript records it
   * (server/cliTranscript.ts): `type` is the attachment's type, `chars` its text. A reminder, hook output, the base sent again by a
   * resumed process, what a compaction carries over beside its summary; the base a process's first call sends is in the base it
   * measures, and so is the base a compaction sends again (hiddenKind).
   */
  attachment(type: string, chars: number) {
    const kind = hiddenKind(type, { firstCall: this.lastCtx === 0 && !this.carriedNext, afterCompact: this.compactNext });
    if (kind) this.add(kind, chars);
  }

  /** Content of a known category that Claude Code added out of the stream's view: a task notification it wrote itself is `brief`. */
  addHidden(cat: Category, chars: number) {
    this.add(cat, chars);
  }

  /** Text that goes into the context from outside: a message to the agent. */
  addUser(chars: number) {
    this.add('brief', chars);
  }
  /**
   * The agent's text, thinking or a tool call's input: nothing to add. The next call writes the previous call's output tokens
   * to the context, and those are exact (a call's usage), thinking included; they are added when the call is seen.
   */
  addAssistant(_chars: number) {}
  addToolUse(id: string, name: string, input: unknown, _inputChars: number) {
    this.tools.set(id, toolKind(name, input));
    if (this.phases.tool(id, name, input)) this.turn.pushes = (this.turn.pushes ?? 0) + 1;
    if (this.tools.size > 4000) this.tools.delete(this.tools.keys().next().value as string);
  }
  /** `said`: the result's text and whether it is an error, for what only the result tells (did a merge go through, w11699). */
  addToolResult(id: string, chars: number, images = 0, said?: { text: string; isError?: boolean }) {
    if (said) this.phases.result(id, said.text, said.isError);
    const kind = this.tools.get(id) ?? { cat: 'other' as Category };
    this.tools.delete(id);
    const n = chars + images * IMAGE_CHARS;
    let cat: string = kind.cat;
    if (kind.cat === 'file-read' && kind.readKey) {
      const key = readHash(kind.readKey);
      const again = this.readSeen.has(key);
      // read before the last compaction and not since: the summary did not keep it, so it is read again
      const afterCompact = !again && this.readSeenBeforeCompact.has(key);
      if (again || afterCompact) {
        cat = 'reread';
        const r = (this.turn.reread ??= { n: 0, chars: 0, afterCompact: 0 });
        r.n++;
        r.chars += n;
        if (afterCompact) r.afterCompact++;
      }
      // newest last (a Set keeps the order it was given): the state keeps the newest ones
      this.readSeen.delete(key);
      this.readSeen.add(key);
    }
    this.add(cat, n);
  }
  private add(cat: string, chars: number) {
    if (chars > 0) this.fresh.set(cat, (this.fresh.get(cat) ?? 0) + chars);
  }

  /**
   * A model call of the main loop. Called on each assistant message; the first one of a message id counts the call, later
   * ones (the message's other content blocks) only raise its output tokens.
   */
  /** One model call's usage: charged to the kinds of content (charge), and its dollars to the phase it ran in (w2018). */
  call(u: CallUsage) {
    const before = this.turnUsd();
    this.charge(u);
    const d = this.turnUsd() - before;
    if (d > 0) {
      const ph = (this.turn.phases ??= {});
      ph[this.phases.phase] = (ph[this.phases.phase] ?? 0) + d;
      if (this.phases.otherPushed) this.turn.otherPushed = (this.turn.otherPushed ?? 0) + d;
    }
  }
  private turnUsd(): number {
    let t = 0;
    for (const c of Object.values(this.turn.cats)) t += c.usd;
    return t;
  }
  private charge(u: CallUsage) {
    if (this.cur && this.cur.id === u.id) {
      this.chargeOutput(u.out - this.cur.out, u.model, true);
      this.cur.out = Math.max(this.cur.out, u.out);
      return;
    }
    const ctx = u.in + u.cr + u.cw;
    if (ctx <= 0) return;
    this.cur = { id: u.id, model: u.model, out: u.out };
    this.chargeOutput(u.out, u.model, false);
    this.turn.calls++;
    this.turn.ctxMax = Math.max(this.turn.ctxMax, ctx);
    this.turn.ctxEnd = ctx;
    let compactCall = false;
    if (this.lastCtx > 0 && ctx < this.lastCtx * 0.6) {
      compactCall = true;
      // A base the carried history held: this call holds only the base, the summary and what is new, so it measures the base (w1556).
      if (this.baseCarried) {
        this.base = undefined;
        this.baseCarried = false;
        this.rebaseNext = undefined;
      }
      // The context shrank: a compaction or a /clear. What was held is gone; what the summary holds is not known by content.
      this.turn.compacted = true;
      this.compactedOnce = true;
      for (const k of this.readSeen) this.readSeenBeforeCompact.add(k);
      this.readSeen.clear();
      this.held = new Map();
      // a resumed process's first call: no history but the summary is left beside its base
      if (this.rebaseNext) this.rebaseNext.hist = 0;
      // Its summary is new in this call's context (the base is written again beside it).
      if (this.summaryNext) this.fresh.set('summary', (this.fresh.get('summary') ?? 0) + this.summaryNext * CHARS_PER_TOKEN);
      this.summaryNext = 0;
    }
    this.lastCtx = ctx;
    const toks = (m: Map<string, number>) => [...m].map(([k, v]) => [k, v / CHARS_PER_TOKEN] as const);
    const heldEst = toks(this.held);
    const freshEst = toks(this.fresh);
    const heldSum = heldEst.reduce((a, [, v]) => a + v, 0);
    const freshSum = freshEst.reduce((a, [, v]) => a + v, 0);
    const newTok = u.cw + u.in;
    const shares: Record<string, { r: number; w: number }> = {};
    const give = (cat: string, r: number, w: number) => {
      if (r <= 0 && w <= 0) return;
      const s = (shares[cat] ??= { r: 0, w: 0 });
      s.r += r;
      s.w += w;
    };
    // What no content explains: unitemised, except in the call after a compaction, where it is what the compaction carried over beside
    // its summary (Claude Code keeps the newest messages and attaches the files and tasks it was working on, w1556), and in the first
    // call of a carried conversation, where it is the history written again on a cold cache (w1556: before, only the part read from the
    // cache was carried, and the rest was read as unitemised by every later call). Either is held as such.
    const left = compactCall ? 'compact-carry' : this.carriedNext ? 'carried' : 'unitemised';
    let leftR = 0;
    let B: number;
    let baseR = 0;
    let hscale: number;
    if (this.carriedNext) {
      // a resumed conversation: what this process never saw built is carried (the base in it), and later calls read it as held
      const carried = Math.max(0, u.cr - heldSum);
      give('carried', carried, 0);
      hscale = heldSum > u.cr ? u.cr / heldSum : 1;
      for (const [k, v] of heldEst) give(k, v * hscale, 0);
      this.held.set('carried', (this.held.get('carried') ?? 0) + carried * CHARS_PER_TOKEN);
      B = this.base = 0;
      this.baseCarried = true;
      this.carriedNext = false;
      this.turn.resumed = { kept: false };
    } else {
      // the first call of a process measures the base: its context less what the meter saw added (w1469), and on a resumed
      // conversation whose tally was kept, less the history the last call before it read too (w1484)
      const r0 = this.rebaseNext;
      if (r0 && this.baseCarried) {
        // the base is still in the carried history: nothing to measure it by until a compaction (w1556)
        this.turn.resumed = { kept: true, base: this.base ?? 0, prevBase: r0.prevBase, by: 'carried' };
        this.rebaseNext = undefined;
      } else if (r0) {
        const cached = r0.prevBase > 0 && u.cr >= r0.prevBase;
        const counted = Math.max(0, ctx - r0.hist - Math.min(freshSum, newTok));
        // Counted below the base before, the history lost what the stream never shows (w1484, replayed on beast's 3 days: Claude
        // Code drops old thinking after a long idle, its thinking_drop, 11k to 57k tokens in 6 of 38 cold resumes): the base stays.
        // Counted above it, the base grew (CLAUDE.md sent again, its `instructions`: +13.5k to +16k in 13).
        const by = cached ? 'cache' : counted < r0.prevBase ? 'history-shrank' : 'count';
        this.base = by === 'count' ? counted : r0.prevBase;
        this.turn.resumed = { kept: true, base: this.base, prevBase: r0.prevBase, by };
        this.rebaseNext = undefined;
      }
      B = this.base ??= Math.max(0, ctx - Math.min(freshSum, newTok));
      // the read: the cached prefix holds the base, then the history
      baseR = Math.min(B, u.cr);
      let r = u.cr - baseR;
      hscale = heldSum > r ? r / heldSum : 1;
      for (const [k, v] of heldEst) give(k, v * hscale, 0);
      r -= heldSum * hscale;
      give('base', baseR, 0);
      give(left, r, 0);
      leftR = r;
    }
    // the write: what is new, then the base and the history the cache did not cover (a cold cache writes them all again)
    let w = newTok;
    const fscale = freshSum > w ? w / freshSum : 1;
    for (const [k, v] of freshEst) give(k, 0, v * fscale);
    w -= freshSum * fscale;
    const baseW = Math.max(0, Math.min(B - baseR, w));
    give('base', 0, baseW);
    w -= baseW;
    const missing = heldSum * (1 - hscale);
    const mscale = missing > 0 ? Math.min(w, missing) / missing : 0;
    for (const [k, v] of heldEst) give(k, 0, v * (1 - hscale) * mscale);
    w -= missing * mscale;
    give(left, 0, w);
    const p = priceOf(u.model);
    const cw5 = Math.min(u.cw, u.cw5 ?? 0);
    const wPrice = u.cw + u.in > 0 ? (u.in * p.in + (u.cw - cw5) * 2 * p.in + cw5 * 1.25 * p.in) / (u.cw + u.in) : p.in;
    for (const [k, s] of Object.entries(shares)) {
      const c = (this.turn.cats[k] ??= { usd: 0, tok: 0 });
      c.usd += (s.r * p.cr + s.w * wPrice) / 1e6;
      c.tok += s.r + s.w;
    }
    // Everything this call read is in the context of the next one, and so is what it wrote (added by chargeOutput: first message of the call below).
    for (const [k, v] of this.fresh) this.held.set(k, (this.held.get(k) ?? 0) + v);
    if (left !== 'unitemised' && leftR + w > 0) this.held.set(left, (this.held.get(left) ?? 0) + (leftR + w) * CHARS_PER_TOKEN);
    this.fresh = new Map();
    this.compactNext = false;
    this.add('assistant', u.out * CHARS_PER_TOKEN);
  }
  /**
   * The output of a call is the agent's own text: charged when first seen, and again for what a later message of the same call adds.
   * It reaches the context with the next call; a rise after the call was seen is added to what that call will write.
   */
  private chargeOutput(tokens: number, model: string | undefined, late: boolean) {
    if (tokens <= 0) return;
    const c = (this.turn.cats.assistant ??= { usd: 0, tok: 0 });
    c.usd += (tokens * priceOf(model).out) / 1e6;
    c.tok += tokens;
    if (late) this.add('assistant', tokens * CHARS_PER_TOKEN);
  }

  /** The reading of the turn that just ended, and a fresh start for the next one (what the context holds is kept). */
  drain(): MeterTurn {
    const t = this.turn;
    this.turn = blankTurn();
    this.cur = undefined;
    return t;
  }
  get compacted() {
    return this.compactedOnce;
  }
  /** The conversation's phase (w2018). */
  get currentPhase(): Phase {
    return this.phases.phase;
  }
  /** The meter holds a conversation: it has seen a call, or picked up a tally (resume). */
  get started() {
    return this.lastCtx > 0;
  }
}

const blankTurn = (): MeterTurn => ({ calls: 0, cats: {}, ctxMax: 0, ctxEnd: 0 });

export function addCats(a: Cats, b: Cats, f = 1): Cats {
  const out: Cats = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const o = out[k] ?? { usd: 0, tok: 0 };
    out[k] = { usd: o.usd + v.usd * f, tok: o.tok + v.tok * f };
  }
  return out;
}

/** 1,234,567 → "1.2M", 12,345 → "12k". */
export function fmtTokens(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? 0 : 1)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(a >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(n));
}
/** "$12.34", "$0.05", "$1,234". */
export function fmtUsd(n: number): string {
  if (n >= 1000) return `$${Math.round(n).toLocaleString('en-US')}`;
  if (n >= 100) return `$${n.toFixed(0)}`;
  return `$${n.toFixed(2)}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// What the portal stores and answers (server/spend.ts); here so the web can type its replies
// ---------------------------------------------------------------------------------------------------------------------

/** The account of a turn that ran before accounts were recorded, or of a backfilled one. */
export const UNRECORDED_ACCOUNT = 'not recorded (before w1031)';

export type SpendRole = 'worker' | 'dispatcher' | 'personal' | 'ops' | 'standing';

/** How a turn was tied to a request: the `[about]` line, the request the worker was last sent, the ids a message named, or none. */
export type How = 'about' | 'link' | 'message' | 'bucket' | 'backfill';

/** w9226: provenance label for every spend figure shown in spend_report and the dashboard. */
export type SpendBasis = 'measured' | 'calibrated' | 'estimated';

/**
 * w9202 / w9226: what agy (Antigravity, Gemini) turns used.
 * Measured from agy's per-call `gen_metadata` SQLite table when readable (exact `in`, `cr`, `out`, `calls`),
 * else estimated from per-step ACP `usage_update` sums and written characters (`estTurns > 0`).
 * `ctx` keeps the ending context sum for backwards compatibility with pre-w9226 records.
 */
export interface GemUse {
  turns: number;
  ms: number;
  ctx: number;
  /** w9226: model calls inside the turns. */
  calls?: number;
  /** w9226: uncached input tokens. */
  in?: number;
  /** w9226: cache-read / per-call context-sum input tokens. */
  cr?: number;
  /** w9226: output tokens (thinking + response). */
  out?: number;
  /** w9226: turns whose token counts were estimated (ACP fallback or transcript backfill) rather than measured from gen_metadata. */
  estTurns?: number;
}
/** w9226: total tokens (in + cr + out) of a GemUse record, falling back to `ctx` for pre-w9226 records. */
export const gemTotalTokens = (g: GemUse): number => {
  const tok = (g.in ?? 0) + (g.cr ?? 0) + (g.out ?? 0);
  return tok > 0 ? tok : g.ctx;
};
/**
 * w9226: weighted token units for quota calibration (uncached input 1x, cache read 0.1x, output 5x — standard Gemini/LLM
 * pricing weight ratios), falling back to `ctx * 0.1` for pre-w9226 records that have no per-call breakdown.
 */
export const gemEffectiveTokens = (g: GemUse): number => {
  const has = (g.in ?? 0) + (g.cr ?? 0) + (g.out ?? 0) > 0;
  return has ? (g.in ?? 0) + (g.cr ?? 0) * 0.1 + (g.out ?? 0) * 5 : g.ctx * 0.1;
};
/** w9226: provenance of a GemUse record: measured when all turns came from gen_metadata, else estimated. */
export const gemBasis = (g: GemUse): 'measured' | 'estimated' => {
  const has = (g.in ?? 0) + (g.cr ?? 0) + (g.out ?? 0) > 0;
  if (!has) return 'estimated';
  return (g.estTurns ?? 0) > 0 ? 'estimated' : 'measured';
};
/** w9202: GemUse by UTC day, then by the account the turn ran on (`account agy:<fingerprint>` or `Antigravity sign-in <name>`). */
export type GemDays = Record<string, Record<string, GemUse>>;

/** One session's spend, over every request it served. */
export interface SessionSpend {
  id: string;
  role: SpendRole;
  title: string;
  machine?: string;
  /** Who it worked for (their display name), when known. */
  person?: string;
  firstAt: string;
  lastAt: string;
  turns: number;
  total: Tok;
  models: ModelTok;
  /** The part of `total` that is estimated (see Estimated). */
  estimated: Tok;
  /** The SDK's cumulative totals at the last result, to take differences against. */
  cum?: ModelTok;
  /** Spend by the Claude account each turn's process ran on (w1031): "vault token vault-lothsahn-1 …EAAA (…)", "host token …9AAA"; last four characters only. */
  accounts?: Record<string, Tok>;
  lastCost?: number;
  /** usd by request (or bucket) id. */
  requests: Record<string, number>;
  cats: Cats;
  calls: number;
  ctxMax: number;
  compactions: number;
  reread?: { n: number; chars: number; afterCompact: number };
  /** w2018: a worker's metered dollars by phase and its pushes, by UTC day (absent: none metered since w2018). */
  phaseDays?: Record<string, PhaseDay>;
  /** The transcript: kept as is, compressed, or pruned (with when). The numbers above stay either way. */
  transcript?: { state: 'full' | 'gz' | 'pruned'; bytes?: number; prunedAt?: string };
  /** The seq of the first transcript event recorded live; the backfill takes only the events before it. */
  liveFrom?: number;
  /**
   * A coordinator session (dispatcher, orchestrator, ops worker; w1160). `coordV` 2: its per-day coordination (`RequestSpend.coordDays`,
   * keyed by this session's id) is complete; a coordinator without it is rebuilt from its transcript (`rebuildCoordination`).
   * `coordFrom`: the seq of the first result recorded by the code that bills coordination (2026-10-13, a9d5eae): the turns before it
   * were recorded by the older attribution and cost rules, which the rebuild replays as they were. `legacyRequests` and `coordSplit`
   * are the first version's marks (kept in the record, no longer read).
   */
  coordV?: number;
  /** `fixV` 1: correctHistory has looked at this session (w1209); `fixApplied`: it changed the record, so the record now reads every turn by the current rules. */
  fixV?: number;
  fixApplied?: boolean;
  /** `carriedV` 1: correctCarried has looked at this session (w2007): no turn of it is billed a carried running total. */
  carriedV?: number;
  /** The seq of the first result the carried-totals rule recorded (w2007): the turns from it on are right already. */
  carriedFrom?: number;
  /** `engineV` 2: correctEngineSwitch has looked at this session (w9202; 1: its first version, which read the old rule's replay, not the turn log): no Claude turn after an agy turn is billed Claude's whole running total. */
  engineV?: number;
  /** w9202: its agy turns (GemUse), by day and sign-in. */
  gem?: GemDays;
  /** `gemV` 2: backfillGemini v2 (per-call step & output estimate + sign-in resolution) has read its agy turns before `gemFrom` (1 was w9202's ending-context-only pass). */
  gemV?: number;
  /** The seq of the first agy turn recorded live (w9202 / w9226): backfillGemini reads only the turns before it. */
  gemFrom?: number;
  /** `acctV` 1: its accounts are right after correctHistory (repairAccounts, w1209). */
  acctV?: number;
  coordFrom?: number;
  legacyRequests?: Record<string, number>;
  coordSplit?: boolean;
  /** The backfill has read this session's transcript. */
  backfilled?: boolean;
  /** w2653: the sandbox it worked in (a host sandbox, or a machine's), when known. */
  sandbox?: string;
  /** w2653: the model and effort it ran on, at its start and at every change, oldest first (SessionRun). */
  runs?: SessionRun[];
}

/** One request's spend (or a bucket's: ids starting with "_"). */
export interface RequestSpend {
  id: string;
  title: string;
  status?: string;
  kind: string;
  person?: string;
  /** w9226: project / repository this request belongs to (e.g. "Final Factory", "FFU", "FF Factory"). */
  project?: string;
  firstAt: string;
  lastAt: string;
  closedAt?: string;
  turns: number;
  total: Tok;
  models: ModelTok;
  estimated: Tok;
  sessions: Record<string, { role: SpendRole; total: Tok; models: ModelTok; turns: number; how: Partial<Record<How, number>>; shared?: number }>;
  /** Spend by the Claude account each turn's process ran on (w1031); turns before it was recorded are under UNRECORDED_ACCOUNT. */
  accounts?: Record<string, Tok>;
  cats: Cats;
  calls: number;
  compactions: number;
  reread?: { n: number; chars: number; afterCompact: number };
  /** w2018: a worker's metered dollars by phase and its pushes, by UTC day (absent: none metered since w2018). */
  phaseDays?: Record<string, PhaseDay>;
  /** Tokens and dollars by UTC day, for a report over a window. Workers and coordinators together. */
  days: Record<string, Tok>;
  /**
   * w11792: `days` by the model, and by the account, each turn ran on. A day (or a part of one) recorded before this, which the turn
   * log could not give back (SpendStore.rebuildPerDay), is missing here: a report estimates it and says so.
   */
  modelDays?: Record<string, ModelTok>;
  accountDays?: Record<string, Record<string, Tok>>;
  /** w2653: when it was filed (the ledger's createdAt), while the ledger held it. */
  filedAt?: string;
  /**
   * The part of `days` that coordinators' turns (dispatcher, a person's orchestrator, the ops worker) spent on this request
   * (w1160), by the coordinator's SESSION id and UTC day. The workers' own cost is `days` minus this. Turns from before the
   * split get their days from `rebuildCoordination`, an estimate (docs/spend.md).
   */
  coordDays?: Record<string, Record<string, Tok>>;
  /** w9202: its agy turns (proxies: GemUse), by weight like `days`, by day and sign-in. */
  gem?: GemDays;
}

/** The sessions whose turns are billed as coordination: they run the work, they do not do it. */
export const isCoordinatorRole = (r: SpendRole | undefined): boolean => r === 'dispatcher' || r === 'personal' || r === 'ops';
/** Who a coordinator is, for the breakdown of a request's coordination cost: "dispatcher", "ops", "personal:<person>". */
export const coordKey = (role: SpendRole, person?: string): string => (role === 'personal' ? `personal:${person ?? 'unknown'}` : role);
export const coordLabel = (key: string): string => (key === 'dispatcher' ? 'dispatcher' : key === 'ops' ? 'ops worker' : key.startsWith('personal:') ? `${key.slice(9)}'s orchestrator` : key);

/** How coordination is counted, said wherever it is shown (docs/spend.md "Coordination"). */
export const COORDINATION_NOTE =
  "Coordination = the dispatcher's, orchestrators' and ops worker's turns, counted for the requests their messages name; a turn naming several requests is split evenly among them (up to 4): an estimate. Turns naming no request are listed apart.";

/** Coordinators' cost on one request (or in a window), by coordinator. */
export interface Coordination {
  usd: number;
  tokens: Tok;
  by: { who: string; usd: number }[];
}

/** w9226: quota calibration fit for one account/sign-in (how many dollars or effective tokens = 1% of plan limit). */
export interface PlanCalibration {
  /** Fitted units (USD for Claude, effective tokens for Gemini) per 1% of weekly plan quota. */
  unitsPerWeeklyPct?: number;
  /** Fitted units per 1% of 5-hour plan quota. */
  unitsPerFiveHourPct?: number;
  /** Number of busy stretches (Δpct >= 1% with Δusage > 0 in the same reset window) used for weekly fit. */
  weeklyStretches: number;
  /** Number of busy stretches used for 5-hour fit. */
  fiveHourStretches: number;
  /** Mean absolute error in percentage points across weekly stretches (when weeklyStretches >= 2). */
  weeklyMaePct?: number;
  /** Mean relative error (0..1+) across weekly stretches (when weeklyStretches >= 2). */
  weeklyMape?: number;
  /** Mean absolute error in percentage points across 5-hour stretches (when fiveHourStretches >= 2). */
  fiveHourMaePct?: number;
  /** Mean relative error across 5-hour stretches (when fiveHourStretches >= 2). */
  fiveHourMape?: number;
  /** How the fit was obtained: 'stretches' (delta between polls) or 'window' (current window total / current %). */
  method: 'stretches' | 'window' | 'none';
}

/** w9226: one plan/account row in the unified spend report (Claude vault token/pool or Gemini Antigravity sign-in). */
export interface SpendPlanRow {
  account: string;
  label: string;
  provider: 'claude' | 'gemini';
  usd: number;
  tokens: Tok;
  gemini?: GemUse;
  /** Current live quota reading from the last poll (measured). */
  weeklyPct?: number;
  fiveHourPct?: number;
  weeklyResetsAt?: string;
  fiveHourResetsAt?: string;
  /** True when the last quota poll failed / is stale, so live % is unavailable rather than 0%. */
  quotaStale?: boolean;
  quotaAsOf?: string;
  /** Calibrated % of weekly / 5-hour plan consumed in this report window. */
  windowWeeklyPct?: number;
  windowFiveHourPct?: number;
  calibration?: PlanCalibration;
  basis: SpendBasis;
}

/** w9226: one role's combined usage across Claude and Gemini. */
export interface SpendRoleRow {
  role: SpendRole;
  label: string;
  /** Total USD across all models (Claude + Gemini API-equivalent). */
  usd: number;
  /** w11826: Claude-only USD for this role (used for Claude weekly % calibration and Claude column). */
  claudeUsd?: number;
  /** w11826: Gemini API-equivalent USD for this role (calculated from tokens at official Gemini API list rates). */
  geminiUsd?: number;
  tokens: Tok;
  gemini?: GemUse;
  /** Calibrated % of weekly plan consumed in this window (summed across accounts with calibration). */
  claudeWeeklyPct?: number;
  geminiWeeklyPct?: number;
  basis: SpendBasis;
}

/** w9226: one person's combined usage across Claude and Gemini. */
export interface SpendPersonRow {
  person: string;
  usd: number;
  tokens: Tok;
  gemini?: GemUse;
  requests: number;
  basis: SpendBasis;
}

/** w9226: one project's combined usage across Claude and Gemini. */
export interface SpendProjectRow {
  project: string;
  usd: number;
  tokens: Tok;
  gemini?: GemUse;
  requests: number;
  basis: SpendBasis;
}

export interface ReportOptions {
  /** Days back (default 7). */
  days?: number;
  top?: number;
  includeBuckets?: boolean;
  /** w9202: an agy account key's sign-in, with its last quota reading, for the Gemini lines ("agy-ben, weekly 100% used, resets …"). */
  agySignIn?: (account: string) => string | undefined;
  /** w9226: live quota + calibration lookup per account key (Claude or Gemini), for plan % and calibration error. */
  planQuota?: (account: string, provider: 'claude' | 'gemini') => {
    label?: string;
    weeklyPct?: number;
    fiveHourPct?: number;
    weeklyResetsAt?: string;
    fiveHourResetsAt?: string;
    quotaStale?: boolean;
    quotaAsOf?: string;
    calibration?: PlanCalibration;
  } | undefined;
}

/** w11792: the part of a report's line by model (or by account) that no per-day record covers: split by each request's other spend. */
export interface PerDayEstimate {
  usd: number;
  /** The UTC days it falls on, oldest first. */
  days: string[];
}

/** How that part is said, on the page and in `spend_report`; undefined when every day is recorded. */
export function perDayEstimateNote(e: PerDayEstimate | undefined, by: 'model' | 'account'): string | undefined {
  if (!e?.days.length) return undefined;
  const days = e.days.length === 1 ? e.days[0] : `${e.days.length} days, ${e.days[0]} to ${e.days.at(-1)}`;
  return `${fmtUsd(e.usd)} of the split by ${by} is estimated (${days}): no ${by} was recorded per day for it, so it is split as the rest of each request's spend was.`;
}

export interface SpendReport {
  sinceDay: string;
  untilDay: string;
  total: Tok;
  estimated: Tok;
  /** The window's dollars by model, from the turns in the window (w11792). */
  models: ModelTok;
  /** What of `models`, and of `accounts`, is an estimate (absent: nothing). */
  modelsEstimated?: PerDayEstimate;
  accountsEstimated?: PerDayEstimate;
  /** The window's dollars by the Claude account the turns ran on (w1031). */
  accounts: { account: string; usd: number; tokens: Tok }[];
  /** Requests ranked by the workers' own cost (`usd`, `tokens`); the coordinators' cost on them is billed apart (w1160). */
  top: { id: string; title: string; kind: string; status?: string; person?: string; usd: number; tokens: Tok; coordination: Coordination; estimatedUsd: number; sessions: number; closed: boolean; cats: { cat: string; usd: number; pct: number }[] }[];
  /** The window's dollars on requests, the workers' own and the coordinators' (w1160); with `buckets` they add up to `total`. */
  workers: Tok;
  coordination: Coordination;
  /** The requests with the most coordination in the window, whatever their workers cost (w1160). */
  topCoordination: { id: string; title: string; status?: string; coordination: Coordination; workers: number }[];
  /** By kind of request: `usd` is the workers' own cost, `coordination` the coordinators'. */
  kinds: { kind: string; usd: number; requests: number; avg: number; coordination: number }[];
  /** Where the context tokens went across the window's requests, by category (list-price shares applied to the measured dollars). */
  where: { cat: string; label: string; usd: number; pct: number }[];
  /** Spend that is no request's: the dispatcher, orchestrators, ops, standing agents, unattributed. */
  buckets: { id: string; title: string; usd: number }[];
  measuredCats: number;
  reread?: { n: number; chars: number; afterCompact: number };
  /** w2018: the workers' metered dollars by phase and their pushes, fleet-wide, by machine and for the top requests (absent: none in the window). */
  phases?: { fleet: PhaseRow; machines: (PhaseRow & { machine: string })[]; requests: (PhaseRow & { id: string; title: string })[] };
  /** w9202 / w9226: agy (Gemini) use in the window, by sign-in, by role, and by request (absent: no agy turn in the window). */
  gemini?: {
    total: GemUse;
    basis: SpendBasis;
    bySignIn: ({ account: string; signIn?: string; weeklyPct?: number; fiveHourPct?: number; windowWeeklyPct?: number; calibration?: PlanCalibration } & GemUse)[];
    byRole?: ({ role: SpendRole; label: string; windowWeeklyPct?: number } & GemUse)[];
    byRequest: ({ id: string; title: string; person?: string; project?: string; windowWeeklyPct?: number } & GemUse)[];
  };
  /** w9226: unified breakdowns across all models (Claude + Gemini + future models). */
  byRole?: SpendRoleRow[];
  byPerson?: SpendPersonRow[];
  byProject?: SpendProjectRow[];
  plans?: SpendPlanRow[];
}

/** A phase reading over a window (w2018): list-price dollars by phase, worker sessions with a reading, and their pushes. */
export interface PhaseRow {
  usd: Record<Phase, number>;
  sessions: number;
  pushes: number;
  /** Pushes per session: median and 90th percentile. */
  pushesMedian: number;
  pushesP90: number;
}


export interface DataGuardConfig {
  /** Days a transcript is kept after the last request it served closed (default 7). */
  retainDays: number;
  /** Compress idle transcripts from this share of the disk used (default 50). */
  gzipAtUsedPercent: number;
  /** Delete transcripts past their retention from this share (default 75). */
  pruneAtUsedPercent: number;
  /** Say so from this share, when the guard cannot get below (default 90). */
  alertAtUsedPercent: number;
  /** A transcript is idle (compressible) when untouched for this long (default 24). */
  gzipIdleHours: number;
  /** How often the guard runs, in minutes (default 60). */
  everyMinutes: number;
  /** false: it deletes no chat at all, and goes on compressing and telling (the default, w11647). */
  deleteChats: boolean;
  /** Days after the last step of a project's move to its own portal in which it deletes nothing (default 14, 0: no pause). */
  movePauseDays: number;
}
/** What the transcripts weigh now, how fast they grow and what 7 more days would add (the measurements docs/spend.md reports). */
export interface Footprint {
  at: string;
  files: number;
  bytes: number;
  gzFiles: number;
  gzBytes: number;
  /** Plain transcripts by the day they were started (file birth time, else last write), newest first, last 14 days. */
  perDay: { day: string; files: number; bytes: number }[];
  /** Average bytes a day over those days that had files. */
  growthPerDay: number;
  /** The largest ones. */
  biggest: { id: string; bytes: number }[];
  disk?: { usedBytes: number; totalBytes: number };
  /** Plain transcripts + 7 days' growth, and the same if every plain transcript were compressed at `gzipRatio`. */
  projected7d: { plain: number; compressed: number };
  gzipRatio?: number;
}


/** GET /api/spend/summary: the cost of each request the page holds. */
export interface SpendSummaryReply {
  /** `usd` and the tokens are the workers' own; `coordinationUsd` is the coordinators' turns on the request (w1160). */
  requests: Record<string, { usd: number; in: number; out: number; cr: number; cw: number; sessions: number; estimatedUsd: number; coordinationUsd: number }>;
}
/** GET /api/spend/request/<id>: one request's spend with its sessions and what happens to their transcripts. */
export interface SpendRequestReply {
  request: RequestSpend | null;
  retainDays?: number;
  sessions: {
    id: string;
    role: SpendRole;
    title: string;
    machine?: string;
    share: RequestSpend['sessions'][string];
    transcript: NonNullable<SessionSpend['transcript']>;
    /** When its transcript may go (ISO), or null when it stays while the request is open or is a chat. */
    keptUntil: string | null;
    keptWhileOpen: boolean;
    hasTranscript: boolean;
  }[];
}
/** GET /api/spend/report: the analysis. */
export interface SpendReportReply {
  report: SpendReport;
  footprint: Footprint;
  guard: DataGuardConfig;
  backfill: { at: string; sessions: number; turns: number; usd: number } | null;
}

// The ledger cleanup (docs/orchestrators.md, "Ledger cleanup"): requests nobody closes by hand. Two passes share this code.
//
// - Every 5 minutes (checkPrs): link each request to the pull requests its workers open, and close it as done when they
//   have merged and nothing is left to do after the merge (w304). The states of the PRs already linked are refreshed for
//   every request, a busy or a closed one too, and a DONE refused on a PR that has merged since is checked again (w515).
//   The first pass after a start that has not done it yet also re-reads every PR the ledger holds as open (the repair).
// - A worker's `DONE: wNNN`, or a report that says a linked PR merged, reads that request's open PRs live (refreshLive).
// - Every `ledger.cleanup.everyHours` hours, and on demand (run): that, plus the intake's merged requests (server/intake.ts
//   checkMerged), requests whose worker reported them delivered, workers a usage limit or a restart cut off (resumed
//   once, else stalled), requests another finished one probably covers, and requests nothing has touched for 24 hours,
//   which become `stalled` for their person to close or reopen (w306). A request whose PRs merged but which stays open
//   for a step after the merge, with no word about it for 6 hours, gets one "Is it done?" to its worker a day; a
//   `DONE: wNNN` reply closes it (server/orchestrators.ts), and with no worker left to ask it stalls (w419).
//
// A request with a running worker is never touched, and nothing here closes a request waiting on a person. Rules:
// server/ledgerRules.ts. Every action is logged on its request; each person's orchestrator hears one line per pass.
import fs from 'node:fs';
import path from 'node:path';
import { isSamePerson } from './vault.ts';
import type { Config } from './config.ts';
import type { Store } from './store.ts';
import { emit } from './store.ts';
import type { Orchestrators } from './orchestrators.ts';
import { checkObject, readJsonDurable } from './durable.ts';
import { saveJsonSoon } from './writeLane.ts';
import { dryRun } from './dryRun.ts';
import { run as runProc } from './proc.ts';
import { ghRunner } from './githubTokens.ts';
import { afterReopen, doneOf, isOpen, replacedLeg, settleByHand } from './work.ts';
import {
  STALL_AFTER_MS,
  REPORT_QUIET_MS,
  FOLLOW_UP_EVERY_MS,
  afterMergeReason,
  deployStep,
  heldOpenReason,
  partOfReason,
  postDeployStep,
  cleanupSettings,
  followUpDecision,
  doneCriteriaOf,
  errorLinesOf,
  isRelease,
  notDoneReason,
  troubleDecision,
  toolErrors,
  turnEvidence,
  turnTroubleOf,
  type TurnTrouble,
  mergePrs,
  ownerAt,
  prUrlsIn,
  prMergedText,
  prsOf,
  reportVerdict,
  stallCandidate,
  handedAway,
  stillOpenIn,
  sameWorkKeys,
  supersededBy,
  type LinkedPr,
  type OpenedPr,
  type PrRecord,
} from './ledgerRules.ts';
import type { LedgerCleanupState, Requester, SessionInfo, WorkErrorHandled, WorkItem, WorkPr } from '../shared/types.ts';
import { agySilentEnd, handUpsPending, holdsOf, servedBy } from '../shared/workState.ts';
import { BLOCKER_STUCK_MS, onRequest } from '../shared/blockers.ts';
import { holdsItsPlace } from '../shared/agentState.ts';
import { appVersion } from './version.ts';
import { baseCloneNone } from './baseClone.ts';
import { repoSlug } from './ciReadHealth.ts';
import { HUB_PROJECT } from './auth.ts';
import { isPortalOnlyHub } from './config.ts';
import { inNumbers, numberOfId } from './requestNumbers.ts';
import { isPortalRepo } from '../shared/portalWork.ts';

const prKey = (p: { repo: string; number: number }) => `${p.repo.toLowerCase()}#${p.number}`;

const CHECK_EVERY_MS = 5 * 60_000;
/** How long a full pass waits for a running pass to end before giving up this turn. */
const RUN_WAIT_MS = 10 * 60_000;
const BUSY: ReadonlySet<SessionInfo['status']> = new Set(['running', 'starting', 'waiting_permission']);
const PRS_PER_REPO = 200;
/** The full pass reads this many (w631): PRs named only by their titles, from before the `Request:` line, are older than 200. */
const PRS_PER_REPO_FULL = 1000;
/** Linked open PRs the list does not reach, read one by one: at most this many a pass (GitHub's rate limit: 5000 an hour). */
const REFRESH_OLD_PRS = 30;

export interface LedgerSweepDeps {
  cfg: Config;
  store: Store;
  orchestrators: Orchestrators;
  /** GitHub owner/name of the repos whose PRs are linked: the game repo and this app's own, besides config's. */
  repos?: () => Promise<string[]>;
  /** The newest PRs of those repos in every state (gh); undefined when gh could not say. */
  prs?: (repos: string[], limit: number) => Promise<PrRecord[] | undefined>;
  /** One PR by number, for a linked PR older than the list reaches. */
  viewPr?: (repo: string, number: number) => Promise<PrRecord | undefined>;
  /** Send a stopped worker a message, which resumes it. */
  resume?: (sessionId: string, text: string) => void;
  /** w11668: whether a message to it waits in the send queue because its computer did not take the start yet. */
  startWaits?: (sessionId: string) => boolean;
  /** Whether the Claude account a worker ran on has room again (no meter near its limit), or undefined when unknown. */
  limitsClear?: (s: SessionInfo) => boolean | undefined;
  /** The intake's merged-branch rule (server/intake.ts checkMerged), run in a full pass; returns the ids it closed. */
  intakeMerged?: () => Promise<string[]>;
  // A deploy after the merge (w631, deployStep): what the portal and the machines run now.
  /** This app's own GitHub repo (owner/name), whose merges a deploy brings out. Default: its checkout's origin. */
  appRepo?: () => Promise<string | undefined>;
  /** The commit the portal runs (version.ts appVersion), or undefined when it is unknown. */
  portalSha?: () => string | undefined;
  /** The connected worker machines and the commit each one's daemon runs (sha undefined when its version is not one). */
  daemons?: () => { id: string; sha?: string }[];
  /** Whether commit `head` contains commit `sha`; undefined when that cannot be told. Default: git, then GitHub's compare. */
  contains?: (sha: string, head: string) => Promise<boolean | undefined>;
  now?: () => number;
}

interface Persisted {
  lastRunAt?: string;
  lastSummary?: string;
  /** The first pass ran: it lists what stayed open and why (the one-time backfill). */
  backfilledAt?: string;
  /** The one-time repair of stale PR states ran (w515): every PR held as open was read again, merged requests re-checked. */
  prRepairAt?: string;
  /** The one-time check of the automatic closes before w1870 ran: which closed on an errored turn, and what happens now. */
  errorCloseCheckAt?: string;
  /** w8545: the report each request was last flagged for as "handed to" a worker no longer on it (`<by>@<at>`), told once. */
  handedNoted?: Record<string, string>;
}

/**
 * closed, resumed, asked, stalled, escalated (w1870: an error a resume cannot fix, to a person) and replaced (w1870: a
 * worker stopped on purpose, to the dispatcher) are what a pass did; open: a merged request that stayed open, and why
 * (told on the first pass only); note: a PR was closed without merging (always told, once).
 */
type Kind = 'closed' | 'resumed' | 'asked' | 'stalled' | 'escalated' | 'replaced' | 'open' | 'note';
interface Action {
  id: string;
  title: string;
  who: readonly Requester[];
  kind: Kind;
  text: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

export class LedgerSweep {
  private readonly d: LedgerSweepDeps;
  private readonly file: string;
  private data: Persisted;
  private readonly timers: NodeJS.Timeout[] = [];
  private busy = false;
  private repoCache?: string[];
  /** The first re-check of automatic closes since this server started has been logged (w340: say it ran). */
  private recheckLogged = false;
  readonly now: () => number;

  constructor(d: LedgerSweepDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.file = path.join(d.cfg.dataDir, 'ledger.json');
    try {
      this.data = readJsonDurable<Persisted>(this.file, { check: checkObject }) ?? {};
    } catch {
      this.data = {};
    }
  }

  get settings() {
    return cleanupSettings(this.d.cfg);
  }

  state(): LedgerCleanupState {
    const s = this.settings;
    return { enabled: s.enabled, everyHours: s.everyHours, ...(this.data.lastRunAt ? { lastRunAt: this.data.lastRunAt } : {}), ...(this.data.lastSummary ? { lastSummary: this.data.lastSummary } : {}), ...(this.busy ? { running: true } : {}) };
  }

  start() {
    // A dry run (server/dryRun.ts): the copied ledger stays as copied, so its counts can be checked against the original.
    if (dryRun()) return this;
    this.d.orchestrators.prsLive = (id) => this.refreshLive(id);
    const every = (ms: number, f: () => void, first: number) => {
      const a = setTimeout(f, first);
      a.unref();
      const b = setInterval(f, ms);
      b.unref();
      this.timers.push(a, b);
    };
    every(CHECK_EVERY_MS, () => void this.checkPrs(), 2 * 60_000);
    const hours = this.settings.everyHours * 3_600_000;
    const sinceLast = this.data.lastRunAt ? this.now() - Date.parse(this.data.lastRunAt) : hours;
    every(hours, () => void this.run(), Math.max(10 * 60_000, hours - sinceLast));
    return this;
  }

  close() {
    for (const t of this.timers) clearTimeout(t);
    this.flush();
  }

  private flush() {
    saveJsonSoon(this.file, this.data, {}, (e) => console.warn('ledger cleanup: could not save its state:', e.message));
  }

  private publish() {
    emit({ type: 'ledger', ledger: this.state() });
  }

  // ---------------------------------------------------------------- the passes

  /** The pull-request rule only (w304): cheap enough to run every few minutes. */
  async checkPrs(): Promise<string[]> {
    if (!this.settings.enabled || this.busy) return [];
    return (await this.pass(false)).filter((a) => a.kind === 'closed').map((a) => a.id);
  }

  /** The whole cleanup (w306), on its schedule or on demand. Returns what it did, in a line. */
  async run(): Promise<string> {
    if (!this.settings.enabled) return 'the ledger cleanup is off (config ledger.cleanup.enabled)';
    // A PR-only pass may be running (every 5 minutes, and the first full pass comes 10 minutes after a start): wait for it
    // rather than skip. Skipping is how no full pass ever ran (w363: `lastRunAt` never written, so nothing finished, cut
    // off, superseded or idle was ever closed, resumed or stalled; each restart put the next try 10 minutes after it).
    for (const end = this.now() + RUN_WAIT_MS; this.busy; ) {
      if (this.now() > end) return 'a cleanup is already running';
      await new Promise((r) => setTimeout(r, 2000));
    }
    const acts = await this.pass(true);
    const summary = this.data.lastSummary ?? summaryOf(acts);
    console.log(`ledger cleanup: full pass: ${summary}`);
    return summary;
  }

  private async pass(full: boolean): Promise<Action[]> {
    this.busy = true;
    this.publish();
    const acts: Action[] = [];
    try {
      const backfill = !this.data.backfilledAt;
      const repair = !this.data.prRepairAt;
      const prs = await this.loadPrs(full ? PRS_PER_REPO_FULL : PRS_PER_REPO);
      if (prs) await this.recheckClosed(prs, acts);
      if (prs) await this.refreshStates(prs, repair);
      const work = [...this.d.store.work.values()];
      if (full && this.d.intakeMerged) {
        for (const id of await this.d.intakeMerged().catch(() => [] as string[])) {
          const w = this.d.store.work.get(id);
          if (w?.autoClosed) acts.push({ id, title: w.title, who: w.requesters, kind: 'closed', text: w.autoClosed.text });
        }
      }
      for (const w of work) {
        const live = this.d.store.work.get(w.id);
        if (!live || !(isOpen(live) || live.status === 'stalled')) continue;
        if (live.approval?.state === 'pending') continue;
        if (full) this.d.orchestrators.standingStep(live);
        // w3708: a pair run's leg that goes on without DONE after the host leg's DONE is asked once, then the run closes.
        if (this.d.orchestrators.pairLegsOverdue(live.id)) continue;
        const workers = live.sessionIds.filter((id) => onRequest(live, id)).map((id) => this.d.store.sessions.get(id)).filter((s): s is SessionInfo => !!s && !replacedLeg(live, s));
        // Whose reports say what is left (w2493): its workers, or, with none (a w1600 move takes the request off its worker
        // until the dispatcher places it again), the workers it was moved off. w2443 and w2014 had no worker at 00:00Z on
        // 2026-10-29, three minutes after their move, so their last "still open" reports went unread and they closed.
        const reporters = workers.length ? workers : this.movedOffWorkers(live);
        this.handedAwayStep(live, workers, acts);
        // A DONE refused while a PR was open, whose PRs are all merged or closed now (w515): it closes on that DONE, unless its
        // latest worker's turn since ended in an error or was interrupted (w1870): that is handled below instead.
        if (Object.keys(doneOf(live)).length && !(live.prs ?? []).some((p) => p.state === 'open') && !this.troubleOf(workers) && !heldOpenReason(live, reporters) && this.d.orchestrators.recheckDone(live.id, 'its PRs have merged or closed since')) {
          console.log(`ledger cleanup: closed ${live.id} on its refused DONE: its PRs have merged or closed since`);
          continue;
        }
        // A Waiting worker (w475: a running job, a queued message or a check-in ahead) will come back, and so will a stopped
        // one its check-in or a queued message resumes (w509): as good as busy here.
        const busy = workers.filter((s) => BUSY.has(s.status) || holdsItsPlace(s, this.now()));
        // w4352: follow-ups its worker handed up and nobody filed are sent again at 2 h, and at 12 h become a card for their
        // person to file or drop (w5577: never filed by FF Factory); a stalled one too (followUpStep never reaches it).
        if (full && !busy.length && handUpsPending(live)) {
          this.d.orchestrators.handUpStep(live);
          const after = this.d.store.work.get(live.id);
          if (!after || !(isOpen(after) || after.status === 'stalled')) continue;
        }
        if (busy.length) {
          // Nothing touches a request a busy worker holds (w915: w909 showed Stalled while its worker, sent w911 after it, was
          // mid-turn on its PR): the worker it was sent, has not said DONE for or let go of, and that paused it. A worker busy
          // on ANOTHER request that has let this one go (it moved on, w418) can still be asked about it (w419): the question
          // waits until its turn ends.
          const holding = busy.some((s) => {
            const h = holdsOf(s.id, work);
            return h.held.has(live.id) || h.paused.has(live.id);
          });
          if (full && !holding) this.followUpStep(live, workers, acts);
          continue;
        }
        try {
          if (prs && (await this.prStep(live, workers, prs, acts, reporters))) continue;
          if (!full) {
            // w11728: a worker agy left silent after its guards refused it is stopped until it is resumed: not in up to
            // everyHours (1dd07484 sat idle until a person's hourly check), but at the first pass after ERROR_SETTLE_MS.
            // One interrupted, cut off or crashed since keeps the full pass's timing.
            if (agySilentEnd(this.latest(workers)?.lastResult)) {
              const t = this.troubleOf(workers)?.t;
              if (t?.kind === 'error' && t.silent) this.troubleStep(live, workers, acts);
            }
            continue;
          }
          // w11668: the pull request step can have sent a worker on, and its computer not have taken it yet: it waits, as above.
          if (workers.some((s) => this.d.startWaits?.(s.id))) continue;
          // An errored or interrupted turn acted on now ends the request's pass; one handled before still lets it be asked
          // about or stall after its quiet day (it reaches its person), but never closes it.
          const trouble = this.troubleStep(live, workers, acts);
          if (trouble === 'acted') continue;
          if (!trouble && this.deliveredStep(live, workers, acts)) continue;
          // w4352: what is left is its requester's orchestrator filing its follow-ups, which handUpStep chases: it is neither
          // asked "Is it done?" nor stalled meanwhile.
          if (handUpsPending(live)) continue;
          if (this.followUpStep(live, workers, acts)) continue;
          this.stallStep(live, workers, acts);
        } catch (e) {
          console.warn(`ledger cleanup: ${live.id}: ${(e as Error).message}`);
        }
      }
      if (!this.data.errorCloseCheckAt) {
        this.errorCloseCheck();
        this.data.errorCloseCheckAt = new Date(this.now()).toISOString();
      }
      if (repair && prs) {
        this.repairReport(acts);
        this.data.prRepairAt = new Date(this.now()).toISOString();
      }
      const notable = acts.filter((a) => a.kind !== 'open' || backfill || repair);
      // Each change in the server log too (w363), with whose request it is.
      for (const a of acts) if (a.kind !== 'open' && a.kind !== 'note') console.log(`ledger cleanup: ${a.kind} ${a.id} (${a.who.map((r) => r.userId).join(', ')}): ${clip(oneLine(a.text), 200)}`);
      this.tell(notable);
      if (full) {
        this.data.lastRunAt = new Date(this.now()).toISOString();
        this.data.lastSummary = summaryOf(acts);
      }
      if (backfill && prs) this.data.backfilledAt = new Date(this.now()).toISOString();
      return acts;
    } finally {
      this.busy = false;
      this.flush();
      this.publish();
    }
  }

  /** One line per person for what changed in a pass; nothing when nothing did. */
  private tell(acts: readonly Action[]) {
    const byPerson = new Map<string, { who: Requester; acts: Action[] }>();
    for (const a of acts) {
      for (const r of a.who) {
        const e = byPerson.get(r.userId.toLowerCase()) ?? { who: r, acts: [] };
        e.acts.push(a);
        byPerson.set(r.userId.toLowerCase(), e);
      }
    }
    for (const { who, acts: mine } of byPerson.values()) {
      const part = (kind: Kind, label: string) => {
        const list = mine.filter((a) => a.kind === kind);
        return list.length ? [`${label} ${list.length}: ${list.map((a) => `${a.id} "${clip(a.title, 60)}" (${a.text})`).join('; ')}`] : [];
      };
      const text = [...part('closed', 'closed as done'), ...part('resumed', 'resumed'), ...part('escalated', 'escalated to you: its error needs a person'), ...part('replaced', 'stopped on purpose, the dispatcher places it again'), ...part('asked', 'asked its worker whether it is done'), ...part('stalled', 'stalled, for you to close or reopen'), ...part('note', 'for your attention'), ...part('open', 'stayed open')].join('. ');
      this.d.orchestrators.toPeople([who], `[ledger cleanup] ${text}.`);
    }
  }

  // ---------------------------------------------------------------- pull requests (w304)

  private async repoSlugs(): Promise<string[]> {
    if (this.d.repos) return this.d.repos();
    if (this.repoCache) return this.repoCache;
    const given = this.settings.repos;
    this.repoCache = given ?? [...new Set([(await slugOf(this.d.cfg.repo.basePath)) ?? this.noCloneSlug(), await this.appSlug()].filter((x): x is string => !!x))];
    return this.repoCache;
  }

  /** With no clone on purpose (w11649) the game repo's name comes from config, so its pull requests still count. */
  private noCloneSlug(): string | undefined {
    return baseCloneNone(this.d.cfg) ? repoSlug(this.d.cfg.repo.url) : undefined;
  }

  private appSlugCache?: string | null;

  /** This app's own repo, owner/name (its checkout's origin), or undefined. */
  private async appSlug(): Promise<string | undefined> {
    if (this.d.appRepo) return this.d.appRepo();
    if (this.appSlugCache === undefined) this.appSlugCache = (await slugOf(path.resolve(import.meta.dirname, '..')).catch(() => undefined)) ?? null;
    return this.appSlugCache ?? undefined;
  }

  private async loadPrs(limit: number): Promise<PrRecord[] | undefined> {
    const repos = await this.repoSlugs();
    if (!repos.length) return undefined;
    if (this.d.prs) return this.d.prs(repos, limit);
    const out: PrRecord[] = [];
    for (const repo of repos) {
      const r = await ghRunner(undefined, 'the ledger sweep')('gh', ['pr', 'list', '-R', repo, '--state', 'all', '--limit', String(limit), '--json', 'number,title,body,headRefName,baseRefName,state,createdAt,mergedAt,closedAt,mergeCommit,url'], { timeoutMs: limit > PRS_PER_REPO ? 180_000 : 45_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
      if (r.code !== 0) return undefined;
      try {
        out.push(...(JSON.parse(r.stdout) as GhPr[]).map((p) => fromGh(repo, p)));
      } catch {
        return undefined;
      }
    }
    return out;
  }

  private async view(repo: string, number: number): Promise<PrRecord | undefined> {
    if (this.d.viewPr) return this.d.viewPr(repo, number);
    const r = await ghRunner(undefined, 'the ledger sweep')('gh', ['pr', 'view', String(number), '-R', repo, '--json', 'number,title,body,headRefName,baseRefName,state,createdAt,mergedAt,closedAt,mergeCommit,url'], { timeoutMs: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
    if (r.code !== 0) return undefined;
    try {
      return fromGh(repo, JSON.parse(r.stdout) as GhPr);
    } catch {
      return undefined;
    }
  }

  /**
   * The PRs this request's workers opened while working on it (w340): the URL a `gh pr create` printed, at the time it ran,
   * kept only when this request is the one the worker was on then (the latest filed by then of the requests that share the
   * worker). A URL a worker merely mentions, or a PR of an earlier request the same worker did, is not one. Read from the whole
   * transcript in pieces, only what was appended since the last pass (Store.prCreateResults, w2026: the last 2,000 or 100,000
   * lines read whole and synchronously held the portal's event loop for tens of seconds every pass).
   */
  private async openedBy(w: WorkItem, workers: readonly SessionInfo[]): Promise<OpenedPr[]> {
    const out: OpenedPr[] = [];
    const all = [...this.d.store.work.values()];
    for (const s of workers) {
      const sharing = all.filter((x) => x.sessionIds.includes(s.id));
      for (const e of await this.d.store.prCreateResults(s.id)) {
        if (e.isError || ownerAt(sharing, e.at)?.id !== w.id) continue;
        for (const u of prUrlsIn(e.text)) out.push({ ...u, at: e.at });
      }
    }
    return out;
  }

  /**
   * w340: requests this cleanup closed on a merged PR within the last 14 days are checked against the strict link rules
   * (server/ledgerRules.ts prsOf). One whose closing PR no longer qualifies is reopened (active with its worker, else new),
   * its wrong links dropped, and its person told. A PR gh cannot show is left alone: no evidence either way.
   */
  private async recheckClosed(all: readonly PrRecord[], acts: Action[]) {
    const since = this.now() - 14 * 86_400_000;
    let checked = 0;
    let reopened = 0;
    for (const w of [...this.d.store.work.values()]) {
      if (w.status !== 'done' || w.autoClosed?.how !== 'prs' || !w.autoClosed.pr || Date.parse(w.autoClosed.at) < since) continue;
      // ONLY ITS OWN CLOSE (w370): a request a person, the dispatcher or a worker closed or reopened after the cleanup
      // closed it is theirs now, and a stale mark from before settleByHand existed (w50, w339) is dropped, not acted on.
      if (handledAfterAutoClose(w.log)) {
        this.d.orchestrators.ledgerEdit(w.id, 'the ledger cleanup dropped its old automatic-close mark: a person closed this request since', (x) => settleByHand(x), true);
        continue;
      }
      checked++;
      try {
        const workers = w.sessionIds.map((id) => this.d.store.sessions.get(id)).filter((s): s is SessionInfo => !!s && !replacedLeg(w, s)); // w2239: not an earlier pair attempt's replaced leg
        const listed = new Map(all.map((p) => [`${p.repo.toLowerCase()}#${p.number}`, p]));
        const records = [...all];
        for (const p of w.prs ?? []) {
          if (listed.has(`${p.repo.toLowerCase()}#${p.number}`)) continue;
          const v = await this.view(p.repo, p.number);
          if (v) records.push(v);
        }
        const strong = prsOf(w, records, { opened: await this.openedBy(w, workers) });
        const closing = w.prs?.find((p) => p.number === w.autoClosed!.pr);
        if (!closing) continue;
        if (closing.via) continue;
        if (strong.some((p) => p.number === closing.number && p.repo === closing.repo)) continue;
        if (!records.some((p) => p.number === closing.number && p.repo === closing.repo)) continue;
        const keep = (w.prs ?? []).filter((p) => strong.some((q) => q.number === p.number && q.repo === p.repo));
        const status = workers.length ? 'active' : 'new';
        const text = `PR #${closing.number} is not this request's by the strict link rules (no Request: ${w.id} line, not opened by its own worker after it was filed, not its branch)`;
        this.d.orchestrators.ledgerEdit(w.id, `reopened by the ledger cleanup: ${text}; it was closed automatically as "${w.autoClosed.text}"`, (x) => {
          x.status = status;
          x.autoClosed = undefined;
          if (x.outcome?.startsWith('closed automatically')) x.outcome = undefined;
          x.prs = keep;
        });
        acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'note', text: `reopened: ${text}` });
        reopened++;
        // IN THE SERVER LOG TOO (w340: after the f4ce1cd deploy it reopened 42 requests, w312 among them, and the log
        // said nothing, so it looked as if it had not run).
        console.log(`ledger cleanup: reopened ${w.id} (${status}): ${text}`);
      } catch (e) {
        console.warn(`ledger cleanup: recheck ${w.id}: ${(e as Error).message}`);
      }
    }
    if (!this.recheckLogged || reopened) {
      this.recheckLogged = true;
      console.log(`ledger cleanup: rechecked ${checked} automatic close(s) from the last 14 days; reopened ${reopened}`);
    }
  }

  /**
   * The states of the PRs already linked to requests (w515), from this pass's list, and by number for the open ones the
   * list does not reach: for every request, a busy one (its PR step is skipped while its worker runs) and a closed one
   * (w443 still showed #1087 open after a person closed it) alike. Reading by number is for open requests only, at most
   * REFRESH_OLD_PRS a pass, except in the one-time repair, which reads every PR held as open. No new links here.
   */
  private async refreshStates(all: readonly PrRecord[], repair: boolean) {
    const listed = new Map(all.map((p) => [`${p.repo.toLowerCase()}#${p.number}`, p]));
    let viewed = 0;
    let failed = 0;
    for (const w of [...this.d.store.work.values()]) {
      const open = (w.prs ?? []).filter((p) => p.state === 'open');
      if (!open.length) continue;
      const live = isOpen(w) || w.status === 'stalled';
      const records: PrRecord[] = [];
      for (const p of open) {
        const l = listed.get(`${p.repo.toLowerCase()}#${p.number}`);
        if (l) records.push(l);
        else if (repair || (live && viewed < REFRESH_OLD_PRS)) {
          viewed++;
          const v = await this.view(p.repo, p.number).catch(() => undefined);
          if (v) records.push(v);
          else failed++;
        }
      }
      if (records.length) this.applyStates(w.id, records, repair ? 'the one-time repair' : 'the 5-minute read', live);
    }
    if (repair) console.log(`ledger cleanup: PR repair: read ${viewed} PR(s) by number beyond the list; ${failed} could not be read`);
  }

  /**
   * A request's open PRs read live from GitHub, one `gh pr view` each (w515): on a worker's DONE (server/orchestrators.ts
   * doneMarkers) and on a report saying a linked PR merged. Updates their states; answers the ones gh could not read.
   * `recheck`: a refused DONE is checked again when one has merged or closed (off for the DONE being decided now).
   */
  async refreshLive(id: string, recheck = false): Promise<{ unverified: number[] }> {
    const w = this.d.store.work.get(id);
    const unverified: number[] = [];
    const found: PrRecord[] = [];
    for (const p of (w?.prs ?? []).filter((x) => x.state === 'open').slice(0, REFRESH_OLD_PRS)) {
      const v = await this.view(p.repo, p.number).catch(() => undefined);
      if (v) found.push(v);
      else unverified.push(p.number);
    }
    if (found.length) this.applyStates(id, found, 'read live from GitHub', recheck);
    return { unverified };
  }

  /**
   * New states for a request's linked PRs from gh's records (no links added or dropped), logged quietly when one changed.
   * `recheck`: when one left open, a DONE refused while it was open is checked again (Orchestrators.recheckDone).
   */
  private applyStates(id: string, records: readonly PrRecord[], how: string, recheck: boolean) {
    const w = this.d.store.work.get(id);
    if (!w?.prs?.length) return;
    const same = (a: { repo: string; number: number }, b: { repo: string; number: number }) => a.number === b.number && a.repo.toLowerCase() === b.repo.toLowerCase();
    const changed: WorkPr[] = [];
    const next = w.prs.map((p) => {
      const r = records.find((x) => same(x, p));
      if (!r || r.state === p.state) return p;
      const { noted: _noted, at: _at, sha: _sha, ...rest } = p;
      const q: WorkPr = { ...rest, state: r.state, ...(r.state === 'merged' ? { at: r.mergedAt, ...(r.sha ? { sha: r.sha } : {}) } : r.state === 'closed' ? { at: r.closedAt } : {}) };
      changed.push(q);
      return q;
    });
    if (!changed.length) return;
    const what = changed.map((p) => `PR #${p.number} ${p.state}`).join(', ');
    this.d.orchestrators.ledgerEdit(id, `pull request states updated (${how}): ${what}`, (x) => void (x.prs = next), true);
    if (recheck && changed.some((p) => p.state !== 'open') && this.d.orchestrators.recheckDone(id, `${what} since (${how})`)) console.log(`ledger cleanup: closed ${id} on its refused DONE: ${what} (${how})`);
  }

  /**
   * The one-time repair's account (w515), in the server log: each open request whose PRs have all merged, and what keeps
   * it open, or that this pass closed it.
   */
  private repairReport(acts: readonly Action[]) {
    const all = [...this.d.store.work.values()];
    for (const a of acts.filter((x) => x.kind === 'closed')) console.log(`ledger cleanup: PR repair: ${a.id} closed: ${clip(oneLine(a.text), 200)}`);
    for (const w of all) {
      if (!(isOpen(w) || w.status === 'stalled') || acts.some((a) => a.id === w.id && a.kind === 'closed')) continue;
      const prs = w.prs ?? [];
      if (!prs.some((p) => p.state === 'merged') || prs.some((p) => p.state === 'open')) continue;
      const workers = w.sessionIds.map((id) => this.d.store.sessions.get(id)).filter((s): s is SessionInfo => !!s && !replacedLeg(w, s)); // w2239: not an earlier pair attempt's replaced leg
      const busy = workers.filter((s) => BUSY.has(s.status) || holdsItsPlace(s, this.now()));
      const reason =
        w.question ? 'it waits on a question' : w.flag ? (w.flag.kind === 'error' ? 'it waits on an escalated error' : 'it waits on a design question') : busy.length ? `its worker ${busy.map((s) => s.id).join(', ')} is busy or waiting, so the cleanup leaves it alone` : (partOfReason(w.id, prs) ?? afterMergeReason(w, workers.map((s) => s.lastResult ?? '')) ?? 'nothing found left; the next pass closes it');
      console.log(`ledger cleanup: PR repair: ${w.id} stays open: ${clip(oneLine(reason), 240)}`);
    }
  }

  /**
   * w11742: the PRs among `links` that name `w`'s number but are another ledger's. The main portal and Final Factory's own
   * portal both used some numbers (w11590), and both read the game's and this app's repos: #2912 of this app said
   * `Request: w11540` for the main portal's w11540, and Final Factory's portal closed its own w11540, never started, on it.
   * This app's own work is the main portal's and never a project's, so its repo tells the two apart. A PR this request's own
   * worker opened is this request's, wherever it is. 'unknown': a project's portal that has not heard its numbers from the
   * main portal yet (they come soon after it starts) and has such a PR, so the PR step waits for a later pass.
   */
  private async otherLedgers(w: WorkItem, links: readonly (WorkPr | LinkedPr)[], opened: readonly OpenedPr[]): Promise<Set<string> | 'unknown'> {
    const { cfg, store } = this.d;
    const cell = !!cfg.cellMode;
    const none = new Set<string>();
    // One portal with one ledger: no number is used twice.
    if (!cell && !isPortalOnlyHub(cfg)) return none;
    const named = links.filter((p) => (p.via === 'line' || p.via === 'title') && isPortalRepo(p.repo) === cell);
    if (!named.length) return none;
    const rule = store.numberRule;
    const own = rule && 'own' in rule ? rule.own : undefined;
    if (cell && !own) return 'unknown';
    const n = numberOfId(w.id);
    // Final Factory's portal and the main one know which numbers both used; any other project counted from w1 before it had its own.
    const shared = store.usedTwice?.(w.id) || (own && cfg.cellMode?.project !== HUB_PROJECT && (n === undefined || !inNumbers(own, n)));
    if (!shared) return none;
    // A worker the request was moved off opened its PRs for it too.
    const mine = new Set([...opened, ...(await this.openedBy(w, this.movedOffWorkers(w)))].map(prKey));
    return new Set(named.map(prKey).filter((k) => !mine.has(k)));
  }

  /** Link PRs, note what changed, close or leave open. True when the request was closed (it needs nothing more). */
  private async prStep(w: WorkItem, workers: readonly SessionInfo[], all: readonly PrRecord[], acts: Action[], reporters: readonly SessionInfo[] = workers): Promise<boolean> {
    const opened = await this.openedBy(w, workers);
    const linked = prsOf(w, all, { opened });
    // w11742: another ledger's request can have the same number, and a PR that names the number may be that one's.
    const strangers = await this.otherLedgers(w, [...(w.prs ?? []), ...linked], opened);
    if (strangers === 'unknown') return false;
    const ours = <P extends WorkPr | LinkedPr>(list: readonly P[]) => list.filter((p) => !strangers.has(prKey(p)));
    const found = ours(linked);
    // A linked PR the list no longer reaches was read by number already this pass (refreshStates).
    let prs = mergePrs(ours(w.prs ?? []), found);
    const dropped = (w.prs ?? []).filter((p) => strangers.has(prKey(p)));
    if (dropped.length) {
      const names = dropped.map((p) => `${p.repo}#${p.number}`).join(', ');
      this.d.orchestrators.ledgerEdit(w.id, `no longer linked: ${names}, which names another ledger's ${w.id} (both ledgers used this number, w11742)`, (x) => void (x.prs = prs.length ? prs : undefined), true);
    }
    if (!prs.length) return false;
    const fresh = prs.filter((p) => !(w.prs ?? []).some((q) => q.repo === p.repo && q.number === p.number));
    const keep = (next: WorkPr[]) => {
      prs = next;
    };
    const note = (p: WorkPr, key: string, line: string) => {
      if (p.noted === key) return;
      keep(prs.map((q) => (q.number === p.number && q.repo === p.repo ? { ...q, noted: key } : q)));
      this.d.orchestrators.ledgerEdit(w.id, line, (x) => void (x.prs = prs), true);
    };
    if (JSON.stringify(prs) !== JSON.stringify(w.prs ?? [])) {
      const line = fresh.length ? `linked ${fresh.map((p) => `PR #${p.number} (${p.state})`).join(', ')}` : 'pull request states updated';
      this.d.orchestrators.ledgerEdit(w.id, line, (x) => void (x.prs = prs), true);
    }
    const open = prs.filter((p) => p.state === 'open');
    const merged = prs.filter((p) => p.state === 'merged');
    const closed = prs.filter((p) => p.state === 'closed');
    for (const p of closed) {
      if (p.noted === 'closed') continue;
      note(p, 'closed', `PR #${p.number} was closed without merging${open.length ? `; PR #${open[0].number} is still open` : ''}`);
      if (!open.length && !merged.length) acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'note', text: `PR #${p.number} was closed without merging; the request stays open` });
    }
    if (!merged.length) return false;
    const last = [...merged].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')).at(-1)!;
    if (open.length) {
      note(last, `merged:open`, `PR #${last.number} merged; still open: PR #${open[0].number} is open`);
      acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'open', text: `PR #${last.number} merged, PR #${open[0].number} is still open` });
      return false;
    }
    const partOf = partOfReason(w.id, prs);
    const reason = partOf ?? afterMergeReason(w, reporters.map((s) => s.lastResult ?? ''));
    // ONLY A DEPLOY LEFT, AND IT HAPPENED (w631): w605, w513, w537 and w600 waited on a portal deploy or machine updates,
    // which the ops worker or a person then did, and nothing told the ledger. What runs now is the evidence.
    const step = reason && !partOf ? await this.appDeployStep(w, reporters, merged) : undefined;
    const deployed = step ? await this.deployedText(step, merged) : undefined;
    if (deployed) {
      // Its worker's own step after the deploy (w890: w889's "then I verify a live PR read and the health check") is not
      // done by the deploy: it is resumed to do it, and the request closes on its report.
      const would = `${prMergedText(last)}; deployed since: ${deployed}`;
      // Never on an errored or interrupted turn (w1870): resumed, placed again or escalated instead.
      if (this.troubleStep(w, workers, acts, would)) return false;
      // Nor while it is blocked or waits on a person (w2493): its blocker resumes it, and a resume here would drop that block.
      const held = heldOpenReason(w, reporters);
      if (held) return this.holdOpen(w, last, would, held, acts, 'held:blocked');
      // Nor on a report that is not a DONE (w1870): the deploy it waited for happened, so its worker carries on now.
      const after = postDeployStep(reporters.map((s) => s.lastResult ?? ''));
      if (after && this.d.orchestrators.resumeAfterDeploy(w.id, deployed, after)) return false;
      const notDone = notDoneReason(w, reporters);
      if (notDone) {
        // Once a day at most: a worker that answers without a DONE is not sent the same thing every pass.
        const asked = Date.parse(w.followUp?.at ?? '') || 0;
        const step = `check every done criterion of ${w.id}, finish what is left, and end with a line \`DONE: ${w.id}\` (or a \`${w.id}: still open:\` line saying what is left)`;
        if (this.now() - asked >= FOLLOW_UP_EVERY_MS && this.d.orchestrators.resumeAfterDeploy(w.id, deployed, step)) {
          const at = new Date(this.now()).toISOString();
          this.d.orchestrators.ledgerEdit(w.id, `the ledger cleanup did not close it on the deploy (w1870): ${notDone}`, (x) => void (x.followUp = { at, sessionId: this.latest(workers)?.id ?? '' }), true);
          acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'resumed', text: `deployed, but ${notDone}` });
          return false;
        }
        return this.holdOpen(w, last, would, notDone, acts);
      }
      this.closeAsDone(w, { how: 'deploy', pr: last.number, sha: last.sha, mergedAt: last.at, text: would }, acts);
      return true;
    }
    if (reason) {
      note(last, `merged:${reason.slice(0, 40)}`, `PR #${last.number} merged; still open: ${reason}`);
      // Only a deploy left, not yet run (w643): Blocked on that deploy, not "Merged, follow-up pending"; it closes above
      // once what runs contains the merge, and a week without one stalls it.
      if (this.deployBlock(w, step, reason, acts)) return false;
      acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'open', text: `PR #${last.number} merged; ${reason}` });
      return false;
    }
    // Merged PRs are not enough on their own (w1870): not on an errored or interrupted turn, nor without its worker's DONE.
    if (this.troubleStep(w, workers, acts, prMergedText(last))) return false;
    const notDone = notDoneReason(w, reporters);
    if (notDone) return this.holdOpen(w, last, prMergedText(last), notDone, acts);
    const held = heldOpenReason(w, reporters);
    if (held) return this.holdOpen(w, last, prMergedText(last), held, acts, 'held:blocked');
    this.closeAsDone(w, { how: 'prs', pr: last.number, sha: last.sha, mergedAt: last.at, text: prMergedText(last) }, acts);
    return true;
  }

  /**
   * A merged request the cleanup would have closed, kept open because its worker's last report is not a DONE (w1870),
   * noted once per merged PR. Its worker is asked "Is it done?" after the follow-up's quiet time (followUpStep), and a
   * report without a DONE or a still-open line is asked about a moment after its turn (server/orchestrators.ts). False:
   * the request was not closed.
   */
  private holdOpen(w: WorkItem, last: WorkPr, would: string, why: string, acts: Action[], key = 'held:not-done'): false {
    if (last.noted !== key) {
      const prs = (w.prs ?? []).map((q) => (q.number === last.number && q.repo === last.repo ? { ...q, noted: key } : q));
      const closes = key === 'held:blocked' ? 'it stays open until that clears and its worker says DONE (w2493)' : "it closes on its worker's DONE (w1870)";
      this.d.orchestrators.ledgerEdit(w.id, `not closed by the ledger cleanup (${would}): ${why}; ${closes}`, (x) => void (x.prs = prs), true);
    }
    acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'open', text: `${would}; not closed: ${why}` });
    return false;
  }

  /**
   * The deploy of this app that is a request's only step left after its merge (deployStep), when every merged PR of it is
   * this app's own with its merge commit known (a game repo's "deploy" is not the portal's); else undefined.
   */
  private async appDeployStep(w: WorkItem, workers: readonly SessionInfo[], merged: readonly WorkPr[]): Promise<{ portal: boolean; machines: boolean } | undefined> {
    const step = deployStep(w, workers.map((s) => s.lastResult ?? ''));
    if (!step || !merged.length) return undefined;
    const app = (await this.appSlug())?.toLowerCase();
    if (!app || merged.some((p) => p.repo.toLowerCase() !== app || !p.sha)) return undefined;
    return step;
  }

  /**
   * A merged request whose only step left is a deploy of this app that has not run yet is Blocked on it (w643), by the
   * cleanup (`by: ledger cleanup`): blocked once, unblocked back to its follow-up when another step turns out to be left,
   * and stalled after BLOCKER_STUCK_MS.deploy without the deploy. A request the dispatcher blocked is its own. Returns
   * whether the request is (still) blocked on the deploy.
   */
  private deployBlock(w: WorkItem, step: { portal: boolean; machines: boolean } | undefined, reason: string | undefined, acts: Action[]): boolean {
    const mine = w.status === 'blocked' && w.blocked?.by === 'ledger cleanup';
    if (w.status === 'blocked' && !mine) return false;
    if (!step) {
      if (mine) this.d.orchestrators.ledgerEdit(w.id, `unblocked by the ledger cleanup: a deploy is no longer the only step left${reason ? ` (still open: ${reason})` : ''}`, (x) => void (x.status = 'active'));
      return false;
    }
    if (!isOpen(w)) return false;
    const what = step.portal && step.machines ? "a portal deploy and the machines' update, after the merge" : step.portal ? 'a portal deploy, after the merge' : "the machines' update, after the merge";
    if (!mine) {
      const at = new Date(this.now()).toISOString();
      const sha = step.portal ? (this.d.portalSha ?? (() => appVersion().sha))() : undefined;
      this.d.orchestrators.ledgerEdit(w.id, `blocked by the ledger cleanup on ${what}: its only step left`, (x) => {
        x.status = 'blocked';
        x.blocked = { kind: 'deploy', ...(step.portal ? {} : { ref: 'machines' }), what, at, by: 'ledger cleanup', ...(sha ? { sha } : {}) };
      });
      acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'open', text: `merged; blocked on ${what}` });
      return true;
    }
    const age = this.now() - (Date.parse(w.blocked!.at) || this.now());
    if (age >= BLOCKER_STUCK_MS.deploy!) {
      this.stall(w, 'blocked', `blocked on ${what} for ${Math.floor(age / 86_400_000)} days: no deploy has run the merge`, acts);
      return false;
    }
    return true;
  }

  /** Answers of `contains`, by "<sha>:<head>" (ancestry never changes; unknown answers are not kept). */
  private readonly containsCache = new Map<string, boolean>();

  /**
   * When a request's only step left after its merge is a deploy of this app (deployStep), and it has happened, how:
   * "the portal runs 1a2b3c4" (and "each connected machine's daemon runs it: beast 1a2b3c4, …" when the step names the
   * machines). Undefined otherwise: another step is left, a merged PR is not this app's (a game repo's "deploy" is not
   * the portal's), or what runs does not contain every merge yet, or cannot be told.
   */
  private async deployedText(step: { portal: boolean; machines: boolean }, merged: readonly WorkPr[]): Promise<string | undefined> {
    const runs = async (head: string) => {
      for (const p of merged) if ((await this.containsSha(p.sha!, head)) !== true) return false;
      return true;
    };
    const parts: string[] = [];
    if (step.portal) {
      const head = (this.d.portalSha ?? (() => appVersion().sha))();
      if (!head || !(await runs(head))) return undefined;
      parts.push(`the portal runs ${head.slice(0, 12)}`);
    }
    if (step.machines) {
      const ds = this.d.daemons?.() ?? [];
      if (!ds.length) return undefined;
      for (const d of ds) if (!d.sha || !(await runs(d.sha))) return undefined;
      parts.push(`each connected machine's daemon runs it (${ds.map((d) => `${d.id} ${d.sha!.slice(0, 12)}`).join(', ')})`);
    }
    return parts.join(', and ');
  }

  private async containsSha(sha: string, head: string): Promise<boolean | undefined> {
    const key = `${sha}:${head}`;
    const known = this.containsCache.get(key);
    if (known !== undefined) return known;
    const r = await (this.d.contains ?? ((a: string, b: string) => this.gitContains(a, b)))(sha, head).catch(() => undefined);
    if (r !== undefined) this.containsCache.set(key, r);
    return r;
  }

  /** git merge-base --is-ancestor in this app's checkout (a release is a worktree of the portal's clone), else GitHub's compare. */
  private async gitContains(sha: string, head: string): Promise<boolean | undefined> {
    const app = path.resolve(import.meta.dirname, '..');
    const g = await runProc('git', ['-C', app, 'merge-base', '--is-ancestor', sha, head], { timeoutMs: 15_000 });
    if (g.code === 0) return true;
    if (g.code === 1) return false;
    const repo = await this.appSlug();
    if (!repo) return undefined;
    const r = await ghRunner(undefined, 'the ledger sweep')('gh', ['api', `repos/${repo}/compare/${sha}...${head}`, '--jq', '.status'], { timeoutMs: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
    const status = r.code === 0 ? r.stdout.trim() : '';
    return status === 'ahead' || status === 'identical' ? true : status === 'behind' || status === 'diverged' ? false : undefined;
  }

  private closeAsDone(w: WorkItem, how: { how: 'prs' | 'report' | 'deploy'; pr?: number; sha?: string; mergedAt?: string; text: string }, acts: Action[]) {
    // w2969: follow-up requests its worker handed up are not filed yet: it closes once they are, or its person closes it.
    if (handUpsPending(w)) return;
    const at = new Date(this.now()).toISOString();
    this.d.orchestrators.ledgerEdit(w.id, `closed automatically by the ledger cleanup: ${how.text}`, (x) => {
      x.status = 'done';
      x.stalled = undefined;
      x.autoClosed = { at, how: how.how, ...(how.pr ? { pr: how.pr } : {}), ...(how.sha ? { sha: how.sha } : {}), ...(how.mergedAt ? { mergedAt: how.mergedAt } : {}), text: how.text };
      x.outcome = clip(`closed automatically: ${how.text}`, 300);
    });
    acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'closed', text: how.text });
  }

  // ---------------------------------------------------------------- finished, cut off, stalled (w306)

  /** The workers request `w` was moved off (Orchestrators.moveOff, WorkItem.movedOff), newest move first. */
  private movedOffWorkers(w: WorkItem): SessionInfo[] {
    return Object.entries(w.movedOff ?? {})
      .sort((a, b) => b[1].localeCompare(a[1]))
      .map(([id]) => this.d.store.sessions.get(id))
      .filter((s): s is SessionInfo => !!s);
  }

  private latest(workers: readonly SessionInfo[]): SessionInfo | undefined {
    return [...workers].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];
  }

  private lastActivity(w: WorkItem, workers: readonly SessionInfo[]): number {
    return Math.max(Date.parse(w.updatedAt) || 0, ...workers.map((s) => Date.parse(s.lastActivityAt) || 0));
  }

  /**
   * A worker's final report states the work is done, nothing is open: close it (the report, not a guess). A stalled
   * request too, when that report came after the stall (w631: a worker that went back to a stalled request and finished
   * it was never read again, so it stayed stalled).
   */
  private deliveredStep(w: WorkItem, workers: readonly SessionInfo[], acts: Action[]): boolean {
    if (!workers.length || w.question || w.flag) return false;
    if ((w.prs ?? []).some((p) => p.state === 'open')) return false;
    // Not while it is blocked or waits on a person (w2493).
    if (heldOpenReason(w, workers)) return false;
    const last = this.latest(workers);
    // A report from before a reopen (w731) says nothing about the reopened work: the worker has to report again.
    if (last && !afterReopen(w, last.lastActivityAt)) return false;
    const reportedSinceStall = w.status === 'stalled' && !!last && (Date.parse(last.lastActivityAt) || 0) > (Date.parse(w.stalled?.at ?? '') || Infinity);
    if (!isOpen(w) && !reportedSinceStall) return false;
    if (!last || last.status === 'error' || this.now() - this.lastActivity(w, workers) < REPORT_QUIET_MS) return false;
    const release = isRelease(w);
    if (reportVerdict(last.lastResult, release) !== 'delivered') return false;
    const reason = release ? undefined : afterMergeReason(w, [last.lastResult ?? '']);
    if (reason) return false;
    // A report that reads as delivered is not a DONE (w1870): its worker is asked to say DONE, once a day, never closed on it.
    if (notDoneReason(w, workers)) return this.askDone(w, last, 'its last report reads as delivered but has no DONE line for it', acts);
    this.closeAsDone(w, { how: 'report', text: `its worker's final report says it is delivered: "${clip(oneLine(last.lastResult ?? ''), 140)}"` }, acts);
    return true;
  }

  /** The latest worker's last turn, when it ended in an error or an interrupt instead of a report (w1870), with its last error lines. */
  private troubleOf(workers: readonly SessionInfo[]): { s: SessionInfo; t: TurnTrouble; lines: string[] } | undefined {
    const last = this.latest(workers);
    if (!last || BUSY.has(last.status)) return undefined;
    const events = this.d.store.readTranscript(last.id, 8);
    const t = turnTroubleOf(last, turnEvidence(events), toolErrors(events));
    return t ? { s: last, t, lines: errorLinesOf(events) } : undefined;
  }

  /**
   * A request whose latest worker's last turn ended in an error or was interrupted (w1870, lothsahn: "Please fix the closing
   * job so it doesn't close out jobs with errors. Those should be resumed to fix the error or escalated to an operator if
   * the error can't be fixed"). Never closed on such a turn: an error is resumed with the error and the request's done
   * criteria (a fresh worker through the dispatcher when the session cannot be resumed), and escalated to the request's
   * person and an operator when that cannot fix it (troubleDecision); a usage limit waits for its reset as before (w363,
   * w1076); an interrupt by the dispatcher or a person is no error: the dispatcher places it again. Each turn is handled
   * once (WorkItem.errorHandled). `would`: what the cleanup would have closed it on. `acted` when it did something now,
   * `held` when there is such a turn and nothing new to do (handled before, minutes old, waiting on a person), false when
   * there is none: on either of the first two the caller must not close the request.
   */
  private troubleStep(w: WorkItem, workers: readonly SessionInfo[], acts: Action[], would?: string): 'acted' | 'held' | false {
    const tr = this.troubleOf(workers);
    if (!tr) return false;
    // What waits on a person, or a request no longer open, is held but not acted on.
    if (!isOpen(w) || w.question || w.flag) return 'held';
    const { s, t, lines } = tr;
    // w11668: its message goes by itself once its computer takes it (a bench ticket, a full computer): nothing for a person,
    // nor a second resume. Read now, not at the pass's start: a pull request read in between can have sent it.
    if (this.d.startWaits?.(s.id)) return 'held';
    if (t.kind === 'error' && (t.cause === 'limit' || t.cause === 'restart') && !t.needs) {
      // A blocked request waits on its blocker (w643), a usage gate included (w1745).
      if (w.status === 'blocked') return 'held';
      this.cutOffStep(w, s, { kind: t.cause, reason: t.reason }, acts);
      return 'acted';
    }
    const prev = w.errorHandled?.[s.id];
    const d = troubleDecision(w.status === 'blocked' ? { status: 'queued' } : w, t, prev, this.now());
    if (d.do === 'none' || d.do === 'wait') return 'held';
    const at = new Date(this.now()).toISOString();
    const instead = would ? ` instead of closing it (${would})` : '';
    const record = (how: WorkErrorHandled['how'], line: string, resumes = prev?.resumes ?? 0) =>
      this.d.orchestrators.ledgerEdit(w.id, line, (x) => void (x.errorHandled = { ...(x.errorHandled ?? {}), [s.id]: { turnAt: t.turnAt, how, at, error: clip(t.reason, 300), resumes } }));
    if (d.do === 'leave') {
      record('left', `not closed by the ledger cleanup (w1870): worker ${s.id}: ${t.reason}; ${d.why}`);
      acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'open', text: `${would ? `${would}; ` : ''}not closed: worker ${s.id}: ${t.reason}; ${d.why}` });
      return 'acted';
    }
    if (d.do === 'replace') {
      record('re-placed', `not closed by the ledger cleanup${instead}: worker ${s.id}: ${t.reason}`);
      this.d.orchestrators.replaceStopped(w, s, `was stopped on purpose mid-turn (${t.reason})`);
      acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'replaced', text: `worker ${s.id} was stopped on purpose mid-turn; not closed` });
      return 'acted';
    }
    const tried = () => {
      const n = prev?.resumes ?? 0;
      return n ? `the ledger cleanup resumed worker ${s.id} ${n === 1 ? 'once' : `${n} times`} (last ${prev!.at.slice(0, 16).replace('T', ' ')} UTC, after: ${clip(prev!.error, 120)})` : 'nothing yet: a resume would not fix it';
    };
    const escalate = (why: string, step: string): 'acted' => {
      const to = this.d.orchestrators.escalateError(w.id, { worker: s.id, turnAt: t.turnAt, what: `${t.reason} (${why})`, lines, tried: tried(), step, ...(s.lastResult ? { report: s.lastResult } : {}) });
      record('escalated', `the ledger cleanup escalated worker ${s.id}'s error${instead} to ${(to ?? []).map((r) => r.displayName).join(', ') || 'nobody (the request is not open)'}: ${why}`);
      acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'escalated', text: `worker ${s.id}: ${clip(t.reason, 120)}; ${why}` });
      return 'acted';
    };
    if (d.do === 'escalate') return escalate(d.why, d.step);
    const criteria = doneCriteriaOf(w.brief);
    const text = [
      `[ledger cleanup] Your last turn on ${w.id} "${clip(w.title, 100)}" ended in an error, and the request is not closed: ${t.reason}.`,
      lines.length ? `Its last error lines:\n${lines.map((l) => `- ${l}`).join('\n')}` : '',
      criteria ? `What it is done when (from its brief):\n${criteria}` : `What is left: read_work ${w.id} for its brief and done criteria.`,
      `Fix the error and finish the work, then end with a line \`DONE: ${w.id}\`. If the error needs a person (a login, a permission, a machine), call waiting_on_person and say what they must do.`,
    ]
      .filter(Boolean)
      .join('\n\n');
    let sent = false;
    try {
      if (this.d.resume) {
        this.d.resume(s.id, text);
        sent = true;
      }
    } catch (e) {
      console.warn(`ledger cleanup: ${w.id}: could not resume ${s.id}: ${(e as Error).message}`);
    }
    if (!sent) {
      // The session cannot be resumed: a fresh worker, through the dispatcher, gets the error with the request.
      record('re-placed', `not closed by the ledger cleanup${instead}: worker ${s.id}: ${t.reason}; its session cannot be resumed, so the dispatcher is told to start a fresh worker`);
      this.d.orchestrators.replaceStopped(w, s, `ended its turn in an error (${t.reason}), and its session cannot be resumed`, true);
      acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'replaced', text: `worker ${s.id}: ${clip(t.reason, 120)}; a fresh worker is to take it` });
      return 'acted';
    }
    record('resumed', `the ledger cleanup resumed worker ${s.id}${instead} (w1870): ${t.reason}`, (prev?.resumes ?? 0) + 1);
    acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'resumed', text: `worker ${s.id}: ${clip(t.reason, 160)}` });
    return 'acted';
  }

  /** A worker a usage limit or a restart stopped: resume it once, or stall the request with the reason (w363, w1076). */
  private cutOffStep(w: WorkItem, last: SessionInfo, cut: { kind: 'limit' | 'restart'; reason: string }, acts: Action[]) {
    const who = w.requesters;
    const stall = (reason: string) => this.stall(w, 'cut-off', reason, acts);
    // A limit of another person's account never holds this request (w1076): the worker is on another person's request too,
    // so the dispatcher gives this one a session of its own on its person's tokens instead of waiting for the reset.
    const clash = cut.kind === 'limit' ? this.d.orchestrators.accountClash(w, last.id) : undefined;
    if (clash && w.resumedBy?.[last.id]) return stall(`${cut.reason}; ${clash}, and the dispatcher was told to give ${w.id} a session of its own (w1076)`);
    if (clash) {
      this.d.orchestrators.limitElsewhere(w, last, cut.reason, clash);
      acts.push({ id: w.id, title: w.title, who, kind: 'note', text: `its worker ${last.id} ${cut.reason}, on another person's account: it does not wait for that limit, the dispatcher gives it a session of its own (w1076)` });
      return;
    }
    if (w.resumedBy?.[last.id]) return stall(`${cut.reason}; the cleanup resumed it once already (${w.resumedBy[last.id].slice(0, 10)}) and it was cut off again`);
    // Its next process starts on another person's tokens than the account at its limit (a take-over, w1031): the limit is
    // not this request's to wait for, and the resume restarts it on theirs (SessionManager.accountMove, w1076).
    const next = this.d.orchestrators.sessionPersonOf(last.id) ?? last.requestedBy?.userId;
    const otherAccount = cut.kind === 'limit' && !!last.ranFor && !!next && !isSamePerson(next, last.ranFor);
    if (cut.kind === 'limit' && !otherAccount) {
      const clear = this.d.limitsClear?.(last);
      if (clear !== true) return stall(`${cut.reason}; ${clear === false ? 'the limit has not reset yet' : 'whether the limit has reset is unknown'}`);
    }
    if (!this.d.resume) return stall(`${cut.reason}; this server cannot resume it`);
    const at = new Date(this.now()).toISOString();
    this.d.orchestrators.ledgerEdit(w.id, `ledger cleanup resumed worker ${last.id} once: ${cut.reason}`, (x) => void (x.resumedBy = { ...(x.resumedBy ?? {}), [last.id]: at }));
    this.d.resume(last.id, `[ledger cleanup] Your last turn on ${w.id} "${clip(w.title, 100)}" was cut off (${cut.reason}) and nobody resumed you. Carry on where you stopped. If the work is already done, say so in one line and stop.`);
    acts.push({ id: w.id, title: w.title, who, kind: 'resumed', text: `worker ${last.id}: ${cut.reason}` });
  }

  /** Ask a worker whose report reads as finished to say DONE (w1870), at most once a day; true when it asked. */
  private askDone(w: WorkItem, last: SessionInfo, why: string, acts: Action[]): boolean {
    const asked = Date.parse(w.followUp?.at ?? '') || 0;
    if (!this.d.resume || this.now() - asked < FOLLOW_UP_EVERY_MS) return false;
    const at = new Date(this.now()).toISOString();
    this.d.orchestrators.ledgerEdit(w.id, `ledger cleanup asked worker ${last.id} whether it is done, instead of closing it (w1870): ${why}`, (x) => void (x.followUp = { at, sessionId: last.id }));
    this.d.resume(
      last.id,
      `[ledger cleanup] Is ${w.id} "${clip(w.title, 100)}" done? Your last report on it reads as finished but has no \`DONE: ${w.id}\` line, and the ledger closes a request only on its worker's DONE. If every step is finished, reply with a line \`DONE: ${w.id}\` (and its \`Learned:\` line). Otherwise say in one line what is left. If you are on other work now, answer this in one line and carry on with it.`,
    );
    acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'asked', text: `worker ${last.id}: ${why}` });
    return true;
  }

  /**
   * The one-time check after w1870 shipped, in the server log: each request an automatic close closed in the last 24 hours
   * whose latest worker's last turn ended in an error or an interrupt, or whose last report is not a DONE, and what the
   * cleanup does with it now. It changes nothing.
   */
  private errorCloseCheck() {
    const since = this.now() - 24 * 3_600_000;
    const closedAt = (w: WorkItem) => {
      if (w.autoClosed?.at) return Date.parse(w.autoClosed.at) || 0;
      // Reopened since (w1829): the log line, dated by the request's own updates around it.
      return w.log.some((l) => /^\d\d:\d\d closed automatically by the ledger cleanup/.test(l)) ? Date.parse(w.updatedAt) || 0 : 0;
    };
    const list = [...this.d.store.work.values()].filter((w) => closedAt(w) >= since);
    console.log(`ledger cleanup: w1870 check: ${list.length} request(s) closed automatically in the last 24 h`);
    for (const w of list) {
      const workers = w.sessionIds.map((id) => this.d.store.sessions.get(id)).filter((s): s is SessionInfo => !!s && !replacedLeg(w, s)); // w2239: not an earlier pair attempt's replaced leg
      const tr = this.troubleOf(workers);
      const notDone = notDoneReason(w, workers);
      let now: string;
      if (tr) {
        const d = troubleDecision(w.status === 'blocked' || w.status === 'done' ? { status: w.status === 'done' ? 'active' : 'queued' } : w, tr.t, undefined, this.now());
        const what = tr.t.kind === 'error' && (tr.t.cause === 'limit' || tr.t.cause === 'restart') && !tr.t.needs ? 'resume it once when the limit has reset (else stall it, as before)' : d.do === 'resume' ? 'resume the worker with the error and the done criteria' : d.do === 'replace' ? 'tell the dispatcher to place it again (an interrupt, not an error)' : d.do === 'leave' ? `leave it to the dispatcher (${d.why})` : d.do === 'escalate' ? `escalate it to its person and an operator (${d.why})` : `wait (${d.do === 'wait' ? d.why : 'already handled'})`;
        now = `its worker ${tr.s.id}'s last turn: ${tr.t.reason}; now: not closed; it would ${what}`;
      } else if (notDone) now = `${notDone}; now: not closed; its worker is asked for its DONE`;
      else now = "its worker's last report is a DONE (or no worker worked on it); now: closes as before";
      console.log(`ledger cleanup: w1870 check: ${w.id} (${w.status}, ${w.requesters.map((r) => r.userId).join(', ')}) closed automatically ${new Date(closedAt(w)).toISOString().slice(0, 16)}Z: ${clip(oneLine(now), 400)}`);
    }
  }

  private stall(w: WorkItem, kind: 'idle' | 'cut-off' | 'superseded' | 'unsure' | 'blocked', reason: string, acts: Action[], by?: string) {
    if (w.status === 'stalled') return;
    const at = new Date(this.now()).toISOString();
    this.d.orchestrators.ledgerEdit(w.id, `stalled by the ledger cleanup: ${reason}`, (x) => {
      x.status = 'stalled';
      x.stalled = { at, kind, reason: clip(reason, 400), ...(by ? { by } : {}) };
    });
    acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'stalled', text: clip(reason, 160) });
  }

  /**
   * Merged, but open for a step after the merge (w419): with no word about it for 6 hours and no question in the last
   * day, ask its most recent worker once "Is it done?" (a `DONE: <id>` reply closes it), or stall it as follow-up
   * unconfirmed when no worker is left to ask. Returns whether it acted.
   */
  private followUpStep(w: WorkItem, workers: readonly SessionInfo[], acts: Action[]): boolean {
    // A blocked request waits on its blocker (w643): the blocker watch unblocks, stalls or asks, not "Is it done?".
    if (!isOpen(w) || w.question || w.flag || w.status === 'blocked') return false;
    // w2969: what is left is filing the follow-ups its worker handed up, which no worker can do: handUpStep (w4352) sends them
    // again and then makes them its person's card (w5577), instead of asking the worker "Is it done?" (w2194 closed on that answer with five stages unfiled).
    if (handUpsPending(w)) return false;
    const prs = w.prs ?? [];
    if (!prs.some((p) => p.state === 'merged') || prs.some((p) => p.state === 'open')) return false;
    const reason = partOfReason(w.id, prs) ?? afterMergeReason(w, workers.map((s) => s.lastResult ?? '')) ?? notDoneReason(w, workers);
    if (!reason) return false;
    const all = [...this.d.store.work.values()];
    const d = followUpDecision(w, workers, reason, this.now(), (s) => servedBy(s.id, all).has(w.id), !!this.d.resume);
    if (!d) return false;
    if (d.kind === 'stall') {
      this.stall(w, 'unsure', d.why, acts);
      return true;
    }
    const last = [...prs].filter((p) => p.state === 'merged').sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')).at(-1)!;
    const at = new Date(this.now()).toISOString();
    this.d.orchestrators.ledgerEdit(w.id, `ledger cleanup asked worker ${d.worker.id} whether it is done (no word for ${d.quietHours} h since PR #${last.number} merged; still open: ${d.why})`, (x) => void (x.followUp = { at, sessionId: d.worker.id }));
    this.d.resume!(
      d.worker.id,
      `[ledger cleanup] Is ${w.id} "${clip(w.title, 100)}" done? PR #${last.number} merged${last.at ? ` (${last.at.slice(0, 16).replace('T', ' ')} UTC)` : ''} and it stayed open: ${d.why}. If every step is finished, reply with a line \`DONE: ${w.id}\` and say how the step after the merge went. Otherwise say in one line what is left. If you are on other work now, answer this in one line and carry on with it.`,
    );
    acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'asked', text: `worker ${d.worker.id}, no word for ${d.quietHours} h` });
    return true;
  }

  /**
   * w8545: a request whose last worker report says it was handed to worker X while X is no longer on it, and no other worker
   * is: nobody may hold it. Flagged once per report: a line in its log, a note for its people, and the dispatcher told to
   * place it again. w8487's stand-down session 454c2019 ended at 00:02Z on 2026-12-06 with "still open: handed to worker
   * 1d9bd364 on m3" after the w2079 move had taken w8487 off 1d9bd364: it sat Stalled for 3 h with no worker.
   */
  private handedAwayStep(w: WorkItem, workers: readonly SessionInfo[], acts: Action[]) {
    let h: ReturnType<typeof handedAway>;
    try {
      h = handedAway(w);
    } catch (e) {
      console.warn(`ledger cleanup: reading ${w.id}'s last report for a hand-over failed: ${(e as Error).message}`);
      return;
    }
    // Another worker with work left on it holds it (one that said DONE for its part does not); a reporter mid-turn may
    // still change its mind; a request handed back to the queue (HANDED BACK, w1532) was told already.
    const done = doneOf(w);
    if (!h || w.status === 'queued' || workers.some((s) => s.id !== h.by && !done[s.id]) || workers.some((s) => s.id === h.by && BUSY.has(s.status))) return;
    const key = `${h.by}@${h.at}`;
    const noted = (this.data.handedNoted ??= {});
    if (noted[w.id] === key) return;
    noted[w.id] = key;
    // Keep the record to the open requests (a closed one is never read again).
    for (const id of Object.keys(noted)) {
      const x = this.d.store.work.get(id);
      if (!x || !(isOpen(x) || x.status === 'stalled')) delete noted[id];
    }
    const off = w.movedOff?.[h.to];
    const text = `its last report (worker ${h.by}, ${h.at.slice(11, 16)}Z) says it was handed to worker ${h.to}, but ${h.to} is not on it${off ? ` (moved off ${off.slice(11, 16)}Z)` : ''} and no other worker holds it (w8545)`;
    this.d.orchestrators.noteMove(w.id, `ledger cleanup: ${text}`);
    this.d.orchestrators.toDispatcher(`[ledger cleanup] ${w.id} "${clip(w.title, 80)}": ${text}. Nobody may hold it: place it again (start_agent with work_id "${w.id}"; or, if worker ${h.to} is to go on, decide_work id "${w.id}" action "link" with session_ids ["${h.to}"] and a note, then message_agent ${h.to} with its work_id), or close it with decide_work.`);
    acts.push({ id: w.id, title: w.title, who: w.requesters, kind: 'note', text });
  }

  /** Nothing running and nothing touched for 24 hours: covered by newer finished work, or simply stalled. Never closed. */
  private stallStep(w: WorkItem, workers: readonly SessionInfo[], acts: Action[]) {
    if (!stallCandidate(w)) return;
    const idle = this.now() - this.lastActivity(w, workers);
    if (idle < STALL_AFTER_MS) return;
    if ((w.prs ?? []).some((p) => p.state === 'open')) return;
    const finished = [...this.d.store.work.values()].filter((y) => y.status === 'done');
    const strong = this.d.orchestrators.currentOverlaps({ ...w, keys: sameWorkKeys(w.keys) }).filter((o) => o.kind === 'work' && o.score >= 0.8);
    const y = supersededBy(w, finished, strong);
    if (y) return this.stall(w, 'superseded', `probably superseded by ${y.id} "${clip(y.title, 80)}", which is done`, acts, y.id);
    // The dispatcher put it in line for a computer: it waits for capacity, however long (w11219; w527 for delegations).
    if (w.status === 'queued') return;
    // A release under the open pull request limit leaves updatedAt alone (w11690).
    if (this.now() - (w.gateEndedAt ?? 0) < STALL_AFTER_MS) return;
    const last = this.latest(workers);
    const days = idle >= 2 * 86_400_000 ? `${Math.floor(idle / 86_400_000)} days` : `${Math.floor(idle / 3_600_000)} hours`;
    // Its worker said what is left, in so many words (w631): that is the reason, not a guess from the report.
    const said = last?.lastResult ? stillOpenIn(last.lastResult).get(w.id) : undefined;
    if (said) return this.stall(w, 'idle', `no worker running and no activity for ${days}; its worker said: "${clip(oneLine(said), 160)}"`, acts);
    if (last && reportVerdict(last.lastResult) === 'unsure' && last.lastResult) {
      return this.stall(w, 'unsure', `no worker running and no activity for ${days}; its worker's last report does not say it is done: "${clip(oneLine(last.lastResult), 140)}"`, acts);
    }
    this.stall(w, 'idle', `no worker running and no activity for ${days}${last ? `; its last worker ${last.id} ended ${last.status}` : '; no worker ever started on it'}`, acts);
  }
}

// ---------------------------------------------------------------- gh

interface GhPr {
  number: number;
  title: string;
  body?: string;
  headRefName: string;
  baseRefName: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  createdAt: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  mergeCommit?: { oid?: string } | null;
  url: string;
}

function fromGh(repo: string, p: GhPr): PrRecord {
  return {
    repo,
    number: p.number,
    url: p.url,
    title: p.title,
    body: p.body ?? '',
    head: p.headRefName,
    base: p.baseRefName,
    state: p.state === 'MERGED' ? 'merged' : p.state === 'CLOSED' ? 'closed' : 'open',
    createdAt: p.createdAt,
    ...(p.mergedAt ? { mergedAt: p.mergedAt } : {}),
    ...(p.closedAt ? { closedAt: p.closedAt } : {}),
    ...(p.mergeCommit?.oid ? { sha: p.mergeCommit.oid } : {}),
  };
}

/**
 * Whether a request's log shows someone other than the cleanup closing or reopening it after the cleanup's last automatic
 * close: a person ("lothsahn: …; closed as done", "ben: reopened"), the dispatcher ("dispatcher: done: …"), or a worker's
 * marker (FIX-LANDED, RESOLVED).
 */
export function handledAfterAutoClose(log: readonly string[]): boolean {
  let at = -1;
  log.forEach((l, i) => {
    if (/^\d\d:\d\d closed automatically/.test(l)) at = i;
  });
  if (at < 0) return false;
  return log.slice(at + 1).some((l) => {
    const m = /^\d\d:\d\d (.*)$/.exec(l);
    const t = m?.[1] ?? '';
    if (/^(reopened by the ledger cleanup|closed automatically|linked PR|pull request states|PR #|the ledger cleanup|stalled by the ledger cleanup|ledger cleanup)/.test(t)) return false;
    return /^dispatcher: (done|declined|rejected|cancelled|merged into)\b/.test(t) || /^worker \S+: (FIX-LANDED|RESOLVED)\b/.test(t) || /^[\w.-]+: (.*; )?(closed as done|cancelled|reopened)\b/.test(t) || /^[\w.-]+: note: .*; (closed as done|cancelled)$/.test(t);
  });
}

export function summaryOf(acts: readonly { kind: Kind }[]): string {
  const n = (k: Kind) => acts.filter((a) => a.kind === k).length;
  const parts = [n('closed') && `closed ${n('closed')}`, n('resumed') && `resumed ${n('resumed')}`, n('escalated') && `escalated ${n('escalated')}`, n('replaced') && `${n('replaced')} sent to be placed again`, n('asked') && `asked ${n('asked')} whether done`, n('stalled') && `stalled ${n('stalled')}`, n('open') && `${n('open')} left open with a reason`].filter(Boolean);
  return parts.length ? parts.join(', ') : 'nothing to do';
}

/** A checkout's GitHub repo, owner/name, from its origin's URL. */
export async function slugOf(dir: string): Promise<string | undefined> {
  return /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec((await runProc('git', ['-C', dir, 'remote', 'get-url', 'origin'], { timeoutMs: 10_000 })).stdout.trim())?.[1];
}

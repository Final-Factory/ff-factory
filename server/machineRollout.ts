import fs from 'node:fs';
import path from 'node:path';
import type { BenchState, Requester } from '../shared/types.ts';
import { SnapshotFile, readJsonDurable } from './durable.ts';
import { fileKey } from './fileStamps.ts';
import { daemonBehind } from './machines.ts';
import { SAFE_ROOT, SAFE_TARGET, workerToolsRemote, workerUpdateRemote } from './opsWorker.ts';
import { AGENT_PLUGINS, EXIT, LINE, formatSlotFill, parseSlotFill, parseVersions, slotsNotFilled, type SlotFill, type Versions } from './agentTools.ts';
import type { LinkUpdateReport } from './machineProtocol.ts';
import { jobSection, settingsOfLog } from './updateLog.ts';
import { DEV_DRIVE_REPORT, parseDevDriveReport, type ParsedDevDriveReport } from './devDriveReport.ts';
import { CUT_DOWNLOAD, UpdateNotReached, UpdateScanTimedOut, UpdateUnanswered } from './machineLink.ts';
import { diskAboveLine, sameCommit } from '../shared/blockers.ts';
import type { ClaudeSmokeResult } from './claudeSmoke.ts';

/** Default canary machine updated and smoke-checked first in every rollout (w10137, lothsahn: "LothDesktop first"). */
export const ROLLOUT_CANARY_DEFAULT = 'lothdesktop';

/**
 * The machine rollout (w887, lothsahn 2026-10-10: "Update FFFactory so that after updating the portal and validating, it
 * automatically updated all the machines."). When a portal deploy has VERIFIED, the new release answered /api/health
 * (deploy/vm/guest/fff-update, `verify`, which then writes data/update.verified.json; a rollback writes nothing), this
 * runs the worker installer's update on every worker root machine, over the portal's own ssh, one machine at a time:
 *
 * - The person's deploy approval covers it. No request, no ops job, no Claude session: the command is the one
 *   ops_worker machine_update writes (workerUpdateRemote), with no setting named, so every limit stays.
 * - Exactly the verified commit (w5516, the w5452 audit's finding 11): the installer is fetched at that commit and told to
 *   install it (`--ref <sha>`, `-Ref <sha>`), never main's head, and refuses a commit it cannot check out. Over the daemon's
 *   link the portal sends that commit and the daemon checks it is on GitHub's main (machine/selfUpdate.ts). An update
 *   whose daemon says hello on another commit is a failure (checkEnded).
 * - An update stops only the daemon; agents in agent hosts are adopted by the new one (docs/worker-install.md, "An update
 *   does not stop running work", w605). So nothing is drained or waited for. Each machine's agents are counted before
 *   and compared with what its daemon says it took back (its hello), and any that ended are named in the report.
 * - A machine that is offline stays pending and is updated when it next says hello. One that fails does not stop the
 *   rest. The installer touches nothing when a prerequisite is missing, and succeeds only on a daemon the portal sees
 *   online; when a failed run leaves the machine offline, this reruns the installer at the commit it ran before.
 * - One report per deploy, to the orchestrator of whoever asked for it (the dispatcher for a deploy by hand), once
 *   every machine is settled or only the offline ones are left; a machine that finishes later gets a short follow-up.
 * - Then the agent tools (w1476, lothsahn 2026-10-18: "Please create a new work item that deploying the latest tools is part
 *   of every deploy operation"): on every worker root machine online after its daemon step, updated or already current, the
 *   installer's tools form (workerToolsRemote, server/agentTools.ts) brings the final-factory-agents plugins to master. The
 *   report gives each plugin's version before and after. A failure there is reported, changes nothing about the daemon and
 *   rolls nothing back; the next machine carries on.
 * - Neither runs beside a timed run (w1861: m5's update and tools job ran inside a timed A/B leg of w1780 on 2026-10-23,
 *   13:19 to 13:22 UTC). While a timed run holds the machine's bench queue exclusively, or held it under benchQuietMs ago
 *   (a timed script lets go between its legs for seconds), its update and its tools publish wait, for benchWaitMs at the
 *   most; the report names the run they wait for.
 */

/** The marker fff-update writes when a deploy verified, and where the rollout keeps its state (both in the data folder). */
export const VERIFIED_FILE = 'update.verified.json';
export const ROLLOUT_FILE = 'machine-rollout.json';

export const ROLLOUT_LIMITS = {
  /** One installer run over ssh (npm ci on a slow machine included). */
  installMs: 15 * 60_000,
  /** One agent tools run over ssh (the installer's clone, then registerAgents.sh: a marketplace pull and three plugin installs). */
  toolsMs: 15 * 60_000,
  /**
   * w5967: how long the portal waits for a tools job over a daemon's link. Longer than the job's own limit (TOOLS_JOB_MS in
   * scripts/worker/linkJob.ts, 90 min since w7646), so the job's own failed report, with its log, comes first. On 2026-11-26 beast's
   * tools job 442c5638 ran past 15 min (its runs before: 2 to 12.5 min) while every other machine's update waited behind it.
   */
  toolsLinkMs: 95 * 60_000,
  /** w5967: a tools publish that has not ended this long after it started is failed with the reason, whatever it waits on. */
  toolsDeadlineMs: 100 * 60_000,
  /** After a failed run, how long the machine gets to be seen online before it counts as left without a daemon. */
  settleMs: 90_000,
  /** The main report waits this long after the verification for machines that are only reconnecting to the new portal. */
  graceMs: 10 * 60_000,
  /** A verified marker older than this is retired without a rollout (stale, e.g. restored data). */
  staleMarkerMs: 24 * 3_600_000,
  tickMs: 30_000,
  /** w1861: a machine's bench must be free this long before its update or tools publish (probe_ab.sh lets go for seconds between legs). */
  benchQuietMs: 90_000,
  /** w1861: a timed run holds a machine's update and tools back this long at the most (an exclusive turn is 30 minutes while
   * anyone waits behind it, and goes on past them while nobody does). */
  benchWaitMs: 45 * 60_000,
  /** w4421: times one rollout sends an update again that a full disk refused, each once the disk is back over its line. */
  diskFullRetries: 3,
  /** w5593: times one rollout sends an update or tools run again whose bundle download was cut, each cutRetryMs after it failed. */
  cutRetries: 3,
  cutRetryMs: 5 * 60_000,
  /** w10940: times one rollout sends an update or tools run again whose git config scan timed out: the first scanRetryMs after
   * it failed, each later one after twice the wait before it (10, 20, 40 min), so a slow computer has time to recover. */
  scanRetries: 3,
  scanRetryMs: 10 * 60_000,
  /** w11146: a machine whose Claude check failed and that could not be put back is looked at again: the first time recheckMs
   * after it, each later one after twice the wait before it (5, 10, 20 min), up to rechecks times in one rollout. */
  rechecks: 3,
  recheckMs: 5 * 60_000,
  /** w9199: a machine whose update job deferred because it slept (a laptop on battery) is sent the update again this much later. */
  asleepRetryMs: 15 * 60_000,
  /** w9562: a machine that refused an update/tools job because another update job is still running (e.g. a previous deploy's
   * agent-tools publish) is retried every inFlightRetryMs up to inFlightWaitMs instead of failing immediately. */
  inFlightRetryMs: 60_000,
  inFlightWaitMs: 20 * 60_000,
  /**
   * w11776: an update its daemon never answered is sent again. A daemon that stayed connected and silent: linkSilentResends
   * times, linkSilentMs after the first, each later one after twice the wait before it (5, 10, 20 min; at once when its link
   * comes back), then it is failed. One whose link dropped (a laptop that sleeps): at every return without end, since each
   * one was a send that could not arrive, but from the linkQuickResends-th on no sooner than linkResendMs after the last, so
   * a daemon that the send itself brought down is not sent it in a tight loop.
   */
  linkSilentResends: 3,
  linkSilentMs: 5 * 60_000,
  linkQuickResends: 3,
  linkResendMs: 10 * 60_000,
};

/** w9562: the daemon refused because another update job (commonly a previous deploy's tools job) is still running. */
export const IN_FLIGHT = /an update job of this machine is still running/i;

/** w4421: an update that failed because the machine's disk was full (ENOSPC on Linux and macOS, Windows' own words). */
export const DISK_FULL = /ENOSPC|no space left on (the )?device|not enough space on the disk|disk (is )?full/i;

/**
 * w5593: the daemon gave up on the bundle's download (machine/selfUpdate.ts downloadBundle: too slow for its 480 s, stalled,
 * or broken) and changed nothing. BEAST 2026-11-25 08:20:52Z: 13754368 of 29217059 bytes in 480 s (35 KB/s) over a relayed
 * link, and every other machine waited for the next deploy; on 2026-11-25 06:27Z a send two minutes after such a cut went out
 * at 8048 KB/s. A link's slow spell passes, so the same update is sent again.
 */
export { CUT_DOWNLOAD };

export interface RolloutMachine {
  id: string;
  /** The worker root folder; absent: not a worker root install. */
  root?: string;
  platform?: string;
  /** user@host the portal's ssh reaches it by. */
  target: string;
  /** The portal's own host. */
  local?: boolean;
}

export interface RolloutHost {
  machines(): RolloutMachine[];
  online(id: string): boolean;
  /** Whether its connected daemon has said hello on this connection: until then its commit is not known, not unknown (w970). */
  hello(id: string): boolean;
  /** The commit its connected daemon says it runs, or undefined. */
  daemon(id: string): string | undefined;
  /** Why its connected daemon is outdated (a protocol out of range), or undefined. */
  outdated(id: string): string | undefined;
  /** The agent processes alive on it now. */
  agents(id: string): { id: string; title: string }[];
  /** What its daemon reported alive in a hello at or after `since` (epoch ms), or undefined when it has said none since. */
  liveAtHello(id: string, since: number): ReadonlySet<string> | undefined;
  /**
   * w11146: whether the portal itself stopped this agent's process at or after `since` (epoch ms): idle too long, its request
   * closed, a person's stop. Such an agent is missing from the new daemon's hello, and the update did not end it.
   */
  stoppedByPortal?(id: string, since: number): boolean;
  /** Run a command on it over the portal's ssh. */
  ssh(target: string, remote: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Whether its connected daemon updates over its own link (w1596): then ssh is not used for it. */
  link?(id: string): boolean;
  /** Why its connected daemon does not update over its link (server/machines.ts linkProblem, w1918): then no ssh either. */
  linkProblem?(id: string): string | undefined;
  /** Its install has no portal ssh (w4674, server/machines.ts noSshProblem): nothing is run on it over ssh. */
  noSsh?(id: string): boolean;
  /** w10802: child daemon managed and rolled by its parent daemon on the hub: skipped by cell MachineRollout. */
  childManaged?(id: string): boolean;
  /** The installer's form over the daemon's link, to the deployed commit: its update job's report (server/machines.ts linkUpdate). */
  linkUpdate?(id: string, form: 'update' | 'tools', commit: string, timeoutMs?: number): Promise<LinkUpdateReport>;
  /** w11146: the commit the portal's own checkout is at. */
  portalCommit?(): Promise<string | undefined>;
  /** w11146: back over the daemon's link to the commit recorded for it (verifiedOf); machines.ts refuses any other. */
  linkRollback?(id: string, commit: string): Promise<LinkUpdateReport>;
  /** Send the report to a person's orchestrator, or (no person) the dispatcher. */
  tell(person: Requester | undefined, text: string): void;
  /** Who asked for the deploy that verified at this time (epoch ms), if anyone did through the ops worker. */
  requesterOf(verifiedAt: number): Requester | undefined;
  /** w1861: the timed run that holds its bench queue exclusively now, for people ("a timed run on m5/slot2 (w1780)"), from
   * its daemon's last stats; undefined when none does (or its daemon does not say). */
  timedRun?(id: string): string | undefined;
  /** w4421: its sandbox volume's free bytes and its pool's warning line, as its daemon last reported them (server/machines.ts diskRoom). */
  diskRoom?(id: string): { freeBytes: number; warnGB: number } | undefined;
  /** w10137: run a minimal 1-turn Claude Code smoke session on this machine after an update; failure triggers automatic rollback. */
  smokeClaude?(id: string): Promise<ClaudeSmokeResult>;
}

/** The agent tools publish on one machine (w1476). */
export interface ToolsOutcome {
  /** slots-not-filled (w11818): the plugins are on master, but half of the slots' own Claude Code homes or more were not filled. */
  status: 'publishing' | 'ok' | 'slots-not-filled' | 'failed' | 'not-published' | 'skipped';
  /** Each plugin's version (absent: not installed) before and after the run, and what final-factory-agents master publishes. */
  before?: Versions;
  after?: Versions;
  latest?: Versions;
  /** The final-factory-agents commit the run installed from. */
  latestSha?: string;
  /** w5597: FF Factory's lasting checkout on the machine as the run left it ("<path> at <sha>", or "none (...)"). */
  checkout?: string;
  note?: string;
  summary?: string[];
  /** w10940: the run was refused because the git fence's config scan timed out. */
  scanTimedOut?: boolean;
  /** A run that published but said WARNING (w1742: a firewall rule missing on a computer the run could not fix). */
  warnings?: string[];
  /** w11818: how many slot homes the run filled, when some were not. */
  slots?: SlotFill;
  at?: string;
}

export interface MachineOutcome {
  status: 'pending' | 'updating' | 'ok' | 'current' | 'failed' | 'skipped';
  /** Why it is pending, skipped or failed. */
  note?: string;
  before?: string;
  after?: string;
  /** The installer's own lines that matter (what ran before and after, settings changed, what the portal sees, a failure). */
  summary?: string[];
  /** Agents that were alive before the update, and the ones its new daemon did not take back. */
  agentsBefore?: number;
  adopted?: number;
  ended?: { id: string; title: string }[];
  /** w11146: how many of them the portal itself stopped meanwhile (idle, or their request closed): not ended by the update. */
  portalStopped?: number;
  /** The adoption could not be checked (the daemon said no hello after the update). */
  adoptionUnknown?: boolean;
  /** Settings the installer changed although none was asked for (a `~ key: before -> after` line). */
  settingsChanged?: string[];
  /** A failed update left the machine offline and the installer was run again at the commit it ran before. */
  rollback?: 'ok' | 'failed';
  /** w11146: why the rollback failed (or was not possible). */
  rollbackError?: string;
  /** w11146: its Claude check and its rollback both failed: when it was last looked at, and how often since. */
  recheck?: { at: string; tries: number };
  /** w11146: its Claude check has begun and not ended: a portal that starts again meanwhile runs it again. */
  checkDue?: boolean;
  /** w11146: the check that failed first, on a machine that passed when it was looked at again. */
  firstCheck?: string;
  at?: string;
  /** The main report named it as it was; a later change is then reported as a follow-up. */
  told?: boolean;
  /** The agent tools publish after the daemon step (w1476). */
  tools?: ToolsOutcome;
  /** w1861: its update or tools publish waits for a timed run on it (`note` says which); not settled meanwhile. */
  held?: boolean;
  /** w4421: the update failed on a full disk: sent again by itself once the disk is back over its line, up to diskFullRetries. */
  diskFull?: { at: string; retries: number };
  /** w5593: its update's (or tools run's) bundle download was cut: sent again by itself cutRetryMs later, up to cutRetries. */
  cutDownload?: { at: string; retries: number };
  /** w10940: its update or tools run (whichever is true) was refused because the git fence's config scan timed out: sent again
   * by itself, up to scanRetries times. */
  scanTimeout?: { at: string; retries: number; update?: boolean; tools?: boolean };
  /** w9199: its update job deferred because the machine slept (a laptop on battery): pending, and sent again from this time. */
  asleepUntil?: string;
  /** w9562: refused because another update job is still running; retried boundedly until inFlightWaitMs. */
  inFlight?: { since: string; retryAt: string; attempts: number };
  /** w9562: tools publish refused because another update job is still running; retried boundedly until inFlightWaitMs. */
  toolsInFlight?: { since: string; retryAt: string; attempts: number };
  /** w11776: its daemon never answered the update: pending, and sent again from retryAt once it is linked. `silent`: tries it
   * stayed connected through; `drops`: tries its link dropped in; `unsure`: an update job may have started in the last one. */
  linkLost?: { silent: number; drops: number; retryAt: string; unsure?: boolean };
  /** w10137: post-update Claude Code smoke session result (CLI version and resolved model id). */
  smoke?: { ok: boolean; cliVersion?: string; modelId?: string; error?: string; skipped?: boolean };
}

export interface RolloutState {
  sha?: string;
  previous?: string;
  verifiedAt?: string;
  by?: Requester;
  /** This rollout also publishes the agent tools (w1476): set when it starts, so a rollout from before never does. */
  tools?: boolean;
  /** The main report went out. */
  reported?: boolean;
  /** w10137: set when the canary machine fails its update or Claude smoke check; remaining machines are halted. */
  halted?: { by: string; reason: string; at: string };
  /**
   * w11146: per machine, the last verified commit it passed a rollout on before this one: the one commit it may be put back
   * on over its link. Written from this file's own outcomes when the next rollout starts (passedBefore), never from what a
   * daemon says it ran, and kept over rollouts a machine missed or failed.
   */
  verified?: Record<string, string>;
  machines: Record<string, MachineOutcome>;
}

export interface RolloutDeps {
  host: RolloutHost;
  /** The portal's data folder: the verified marker is read here, and the state is kept here. */
  dataDir: string;
  /** Off in a dry run and with machines.autoUpdateAfterDeploy false. */
  enabled: () => boolean;
  /** The agent tools publish (w1476); off with machines.publishAgentToolsAfterDeploy false. Default on. */
  tools?: () => boolean;
  /** w10137: canary machine id updated and smoke-checked first (default `'lothdesktop'`; empty/null disables canary gating). */
  canary?: () => string | null | undefined;
  /** w10802: daemon-link-only mode (used in project cells / cellMode): never falls back to ssh for updates, tools, or rollbacks. */
  linkOnly?: () => boolean;
  /** w10801: called once when a fresh verified deploy marker is accepted, to trigger immediate project-cell updates. */
  onVerified?: (sha: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  limits?: Partial<typeof ROLLOUT_LIMITS>;
}

/** Stats older than this say nothing about a machine's bench now (its daemon reports them every 15 s, machine/daemon.ts STATS_MS). */
const BENCH_STATS_FRESH_MS = 3 * 60_000;

/**
 * w1861: the timed run holding a machine's bench queue exclusively, for people ("a timed run on m5/slot2 (w1780)"), from
 * its daemon's last stats (`bench`, machine/benchState.ts, received at `at`), or undefined when none does, the stats are
 * stale or its daemon is older than w1835. Exported for tests.
 */
export function timedRunText(bench: BenchState | undefined, at: number, now = Date.now()): string | undefined {
  if (!bench || bench.mode !== 'exclusive' || !Number.isFinite(at) || now - at > BENCH_STATS_FRESH_MS) return undefined;
  if (bench.legacy) return `an old-style timed run (${clip(bench.legacy.owner, 100)})`;
  const t = bench.running.find((r) => r.mode === 'exclusive');
  if (!t) return 'a timed run';
  const where = [t.host, t.sandbox].filter(Boolean).join('/') || (t.session ? `worker ${t.session}` : '');
  return `a timed run${where ? ` on ${where}` : ''}${t.requests?.length ? ` (${t.requests.join(', ')})` : ''}`;
}

const SHA = /^[0-9a-f]{7,40}$/i;
/** How the note of a machine skipped by a halt starts (w10137). */
const HALTED = 'halted: canary ';
/** w11776: the note of an unanswered update the portal no longer sends, because it runs newer code itself. */
const NEWER_DEPLOY = 'the portal already runs a newer deploy, which is not verified yet';
const FULL_SHA = /^[0-9a-f]{40}$/;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The lines of an installer run worth reporting (scripts/worker/worker.ts `update`): what ran before and after, the settings
 * changed, the Dev Drive's size and a grow asked of it (devdrive.json, which "Settings" never diffs: w1947), what the portal sees,
 * the problems that stopped it. Falls back to the last lines. Exported for tests.
 */
export function installerSummary(out: string): string[] {
  const lines = out.replace(/\r/g, '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  const keep = lines.filter((l) => /^(Before:|After:|Settings|Dev Drive:|The portal sees|FAILED|Not updating|The portal does not|Credential:|Its log:|Project rules |Agent tools slots:)/.test(l) || /^\s+[+~-] \S+: /.test(l) || /^- /.test(l));
  // w9543: the Dev Drive report block is kept whole, after the rest: LothLaptop's baseline items pushed its Dev Drive lines out of the last 14.
  const dd = parseDevDriveReport(out)?.lines ?? [];
  return [...(keep.length ? keep : lines.slice(-6)).slice(-14).map((l) => clip(l.trim(), 240)), ...dd.map((l) => clip(l, 400))];
}

/**
 * What an update job over the daemon's link reported (w5394): the summary and settings of THIS job only. Its `settings` field
 * when the daemon sends one; an older daemon's `log` holds about six jobs' sections, so only this job's (from its
 * `FF Factory update job <id>:` header) is read. Exported for tests.
 */
export function linkReportSummary(r: Pick<LinkUpdateReport, 'id' | 'log' | 'settings'>): { summary: string[]; settings?: string[]; devDrive?: ParsedDevDriveReport } {
  const section = jobSection(r.log ?? '', r.id);
  const settings = r.settings ?? settingsOfLog(section);
  // w9543: the Dev Drive report block, apart, whole: the summary keeps it out, and the message puts it in (with the daemon's word).
  const devDrive = parseDevDriveReport(section);
  const noBlock = (s: string[]) => s.filter((l) => !l.startsWith(DEV_DRIVE_REPORT));
  if (!settings) return { summary: noBlock(installerSummary(section)), ...(devDrive ? { devDrive } : {}) };
  // The settings lines come from the field, whole: the log's own (a "Settings" line and its indented diff lines) are dropped
  // so that neither a stale nor a clipped one shows, and the field's go where the installer prints them (before "Credential:").
  const rest = installerSummary(
    section
      .replace(/\r/g, '')
      .split('\n')
      .filter((l) => !/^Settings\b/.test(l) && !/^\s+[+~-] \S+: /.test(l))
      .join('\n'),
  ).filter((l) => !l.startsWith(DEV_DRIVE_REPORT)).slice(-12);
  const head = settings.length ? ['Settings changed (daemon.json; everything else carried):', ...settings] : ['Settings: none changed (every setting carried).'];
  const at = rest.findIndex((l) => /^(Credential:|The portal sees|The portal does not)/.test(l));
  return { summary: at < 0 ? [...rest, ...head] : [...rest.slice(0, at), ...head, ...rest.slice(at)], settings, ...(devDrive ? { devDrive } : {}) };
}

/** w11818: a tools job that ended well but left half of its slots or more unfilled: what to say of it, else undefined. */
export function linkSlotsNotFilled(r: Pick<LinkUpdateReport, 'id' | 'log'>): string | undefined {
  const s = parseSlotFill(jobSection(r.log ?? '', r.id));
  return slotsNotFilled(s) ? `SLOTS NOT FILLED: ${formatSlotFill(s).replace(/\.+$/, '')}` : undefined;
}

/** The lines of an installer's summary that say what runs after it. */
const RUNS_NOW = /^(After:|The portal sees|The portal does not)/;

/**
 * w11146: an update's summary once the machine was put back: without the update's own word on what runs now, which the
 * rollback undid, and with the rollback's. BEAST's entry of 2026-12-24 said "rolled back to 28ea3b221" and "After: daemon
 * 6c8ac4b64" at once.
 */
function putBackSummary(update: string[] | undefined, rollback: string[] = []): string[] {
  return [...(update ?? []).filter((l) => !RUNS_NOW.test(l)), ...rollback.filter((l) => RUNS_NOW.test(l)).map((l) => `rollback: ${l}`)];
}

/** The `~ key: before -> after` lines of an installer run: settings it changed. A rollout names none, so any is a surprise. */
export function changedSettings(out: string): string[] {
  return out
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^~ \S+: .* -> /.test(l))
    .map((l) => clip(l, 200));
}

/** w11250: how long `updating` holds the light-folder sweep at most; an update took 1 to 7 minutes on 2026-12-25. */
export const UPDATING_MS = 30 * 60_000;

export class MachineRollout {
  private readonly d: RolloutDeps;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly lim: typeof ROLLOUT_LIMITS;
  private readonly file: string;
  private readonly marker: string;
  state: RolloutState = { machines: {} };
  private busy = false;
  /** w11776: a machine linked while a tick ran: another follows it at once. */
  private again = false;
  private timer?: NodeJS.Timeout;
  private firstTick?: NodeJS.Timeout;
  /**
   * Saved in the background (w2044): tick saved once per machine, each a synchronous write with fsync, and one fsync took
   * 1.0-1.4 s on the portal's disk (stall profiles 2026-10-24 17:33-17:41Z: tick > save > writeJsonDurable > fsync). A
   * crash loses at most about a second of it; the portal looks at an unfinished machine again on start.
   */
  private readonly snap: SnapshotFile;
  /** w1861: per machine, since when a timed run holds its update back, when one was last seen, and what. */
  private readonly benchSeen = new Map<string, { since: number; last: number; what: string; over?: boolean }>();

  constructor(d: RolloutDeps) {
    this.d = d;
    this.now = d.now ?? (() => Date.now());
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.lim = { ...ROLLOUT_LIMITS, ...d.limits };
    this.file = path.join(d.dataDir, ROLLOUT_FILE);
    this.marker = path.join(d.dataDir, VERIFIED_FILE);
    this.snap = new SnapshotFile(this.file, () => JSON.stringify(this.state, null, 2) + '\n', { delayMs: 200, intervalMs: 1_000, generations: 0, label: 'machine rollout' });
    const saved = readJsonDurable<RolloutState>(this.file, { generations: 0 });
    if (saved && typeof saved === 'object' && saved.machines) this.state = saved;
    // A run the last portal was in the middle of is lost with it: the machine is looked at again (its daemon says where it is).
    for (const o of Object.values(this.state.machines)) {
      if (o.checkDue && o.smoke?.ok === false) {
        // w11146: its check had failed and its rollback was under way: not sent the same code again; the second look settles it.
        const why = 'the portal restarted during it';
        Object.assign(o, { status: 'failed', rollback: 'failed', rollbackError: why, recheck: { at: new Date(this.now()).toISOString(), tries: 0 }, note: `Claude smoke check failed (${o.smoke.error ?? 'unknown error'}); its rollback was not seen through: ${why}` });
        delete o.checkDue;
      } else if (o.status === 'updating' || (o.checkDue && !o.linkLost)) Object.assign(o, { status: 'pending', checkDue: true, note: 'the portal restarted during its update; looked at again' });
      if (o.tools?.status === 'publishing') delete o.tools;
    }
  }

  start() {
    this.timer = setInterval(() => void this.tick(), this.lim.tickMs);
    this.timer.unref?.();
    this.firstTick = setTimeout(() => void this.tick(), 5_000);
    this.firstTick.unref?.();
  }

  close() {
    clearInterval(this.timer);
    clearTimeout(this.firstTick);
    if (this.snap.pending) this.saveNow();
  }

  /** Resolves once no background save is running or due (tests). */
  idle() {
    return this.snap.idle();
  }

  private save() {
    this.snap.changed();
  }

  /** On disk now, on the main thread: before a taken marker is retired, and at close. */
  private saveNow() {
    this.snap.flushSync();
  }

  private readonly updateBegan = new Map<string, number>();

  /** w11250: whether a machine's daemon is being updated now: it restarts before this ends. One that hangs counts for UPDATING_MS only. */
  updating(id: string): boolean {
    return this.state.machines[id]?.status === 'updating' && this.now() - (this.updateBegan.get(id) ?? 0) < UPDATING_MS;
  }

  /** w11146: the one earlier verified commit recorded for a machine, or undefined. */
  verifiedOf(id: string): string | undefined {
    const v = this.state.verified;
    return v && Object.hasOwn(v, id) && FULL_SHA.test(v[id]) ? v[id] : undefined;
  }

  /**
   * w11146: the record for the next rollout: the commit of the one that ends here, for every machine that passed its Claude
   * check on it. One whose check was skipped, cut short or never made, and one that only said it was on that commit
   * ('current'), keeps the record it had, or none.
   */
  private passedBefore(): Record<string, string> {
    const { sha, machines, verified } = this.state;
    const out = { ...verified };
    if (!sha || !FULL_SHA.test(sha)) return out;
    for (const [id, o] of Object.entries(machines)) if (o.status === 'ok' && !o.checkDue && o.smoke?.ok === true && !o.smoke.skipped) out[id] = sha;
    return out;
  }

  /** A verified deploy's marker, taken once: a new rollout for its commit. */
  private async takeVerified(): Promise<void> {
    // On every tick: from the last look, so a hung disk holds no event loop here (w11167: this took 1.0 s on BEAST).
    if (fileKey(this.marker) === 'missing') return;
    let text: string;
    let v: { sha?: string; previous?: string; at?: string } | undefined;
    try {
      text = await fs.promises.readFile(this.marker, 'utf8');
      v = JSON.parse(text.replace(/^﻿/, ''));
    } catch {
      return; // being written; next tick
    }
    const at = Date.parse(v?.at ?? '');
    const sha = v?.sha?.trim().toLowerCase();
    if (sha && SHA.test(sha) && sha !== this.state.sha && Number.isFinite(at) && this.now() - at <= this.lim.staleMarkerMs) {
      const by = this.d.host.requesterOf(at);
      const tools = this.d.tools?.() !== false;
      this.benchSeen.clear();
      this.state = { sha, previous: v?.previous || undefined, verifiedAt: new Date(at).toISOString(), ...(by ? { by } : {}), ...(tools ? { tools } : {}), verified: this.passedBefore(), machines: {} };
      this.save();
      console.log(`machine rollout: portal ${sha.slice(0, 9)} verified${by ? ` (deploy asked for by ${by.userId})` : ''}; updating the machines' daemons${tools ? ' and agent tools' : ''}`);
      this.d.onVerified?.(sha);
    }
    // Retired only after the state is on disk: a crash in between takes the marker again. A save that failed leaves it for the next tick.
    if (this.snap.pending && !(await this.snap.savedNow())) return;
    // A newer deploy's marker that came while the disk was slow is not this one: the next tick takes it.
    if ((await fs.promises.readFile(this.marker, 'utf8').catch(() => undefined)) !== text) return;
    await fs.promises.rename(this.marker, path.join(this.d.dataDir, 'update.verified.done.json')).catch(() => fs.promises.rm(this.marker, { force: true }));
  }

  /** One pass: take a verification, update every machine that is online and not done, send what is due. */
  async tick(): Promise<void> {
    if (this.busy || !this.d.enabled()) return;
    this.busy = true;
    const publishing: Promise<void>[] = [];
    try {
      await this.takeVerified();
      const sha = this.state.sha;
      if (!sha) return;
      // A machine removed since is not waited for.
      const ordered = this.orderedMachines();
      const known = new Set(ordered.map((m) => m.id));
      for (const id of Object.keys(this.state.machines)) if (!known.has(id)) delete this.state.machines[id];
      for (const id of Object.keys(this.state.verified ?? {})) if (!known.has(id)) delete this.state.verified![id];
      for (const m of ordered) {
        const o = (this.state.machines[m.id] ??= { status: 'pending' });
        await this.recheckSmoke(m, o, sha);
        if (this.state.halted) {
          if (o.status === 'pending') {
            Object.assign(o, { status: 'skipped', note: `${HALTED}${this.state.halted.by} failed (${clip(this.state.halted.reason, 160)})`, at: new Date(this.now()).toISOString() });
          }
          continue;
        }
        this.retryDiskFull(m.id, o);
        this.retryCutDownload(m.id, o);
        this.retryScanTimeout(m.id, o);
        this.retryInFlightTools(m.id, o);
        if (o.status !== 'pending') {
          if (this.toolsDue(m, o)) publishing.push(this.publishTools(m, o));
          this.save();
          if (this.isCanary(m.id) && o.status === 'failed' && !o.diskFull && !o.cutDownload && !o.scanTimeout?.update) {
            this.haltFromCanary(m.id, o.note ?? 'canary update failed');
          }
          continue;
        }
        if (m.local) {
          Object.assign(o, { status: 'skipped', note: "the portal's own host: the portal runs its daemon itself" });
        } else if (this.d.host.childManaged?.(m.id)) {
          Object.assign(o, { status: 'skipped', note: 'child daemon: updated by its parent daemon on the hub' });
        } else if (!m.root) {
          Object.assign(o, { status: 'skipped', note: 'not a worker root install: updated another way (the portal redeploys it itself once idle)' });
        } else if (!this.viaLink(m.id) && !this.isLinkOnly() && (!SAFE_TARGET.test(m.target) || !SAFE_ROOT.test(m.root) || /\s/.test(m.root))) {
          Object.assign(o, { status: 'skipped', note: 'its ssh target or root folder has characters this will not pass to a shell' });
        } else if (!this.d.host.online(m.id)) {
          if (!o.note?.startsWith('offline')) o.note = o.linkLost ? 'offline: its link dropped before it answered the update' : 'offline';
          // w11776: its time asleep is no time its running job was waited for.
          if (o.linkLost) delete o.inFlight;
          // A canary that may have been cut off by its own update holds the others, as its failure would.
          if (this.isCanary(m.id) && o.linkLost?.unsure) break;
          continue;
        } else if (!this.d.host.hello(m.id)) {
          // Connected, but its hello (which carries its commit) has not come yet: w970, beast was read as "unknown" and skipped.
          o.note = 'connected, but its daemon has not said hello yet';
          if (this.isCanary(m.id)) break;
          continue;
        } else if (!this.viaLink(m.id) && (this.d.host.linkProblem?.(m.id) || this.isLinkOnly() || this.d.host.noSsh?.(m.id))) {
          // A connected daemon is not sent to ssh (w1918), and cell/noSsh rollouts never fall back to ssh (w10802).
          Object.assign(o, { status: 'failed', note: this.d.host.linkProblem?.(m.id) ?? 'daemon-link updates only (no ssh)', at: new Date(this.now()).toISOString() });
          console.log(`machine rollout: ${m.id}: failed (${o.note})`);
          if (this.isCanary(m.id)) this.haltFromCanary(m.id, o.note ?? 'link problem');
        } else if (o.asleepUntil && this.needsUpdate(m.id, sha) && Date.parse(o.asleepUntil) > this.now()) {
          // w9199: the machine slept through its last try (a laptop on battery): looked at again from asleepUntil.
          if (this.isCanary(m.id)) break;
          continue;
        } else if (o.inFlight && this.needsUpdate(m.id, sha) && Date.parse(o.inFlight.retryAt) > this.now()) {
          // w9562: another update job was still running on this machine; wait until retryAt without blocking other machines.
          if (this.isCanary(m.id)) break;
          continue;
        } else if (o.linkLost && this.needsUpdate(m.id, sha) && !(await this.linkRetryDue(o, sha))) {
          if (this.isCanary(m.id)) break;
          continue;
        } else if (!this.needsUpdate(m.id, sha)) {
          delete o.inFlight;
          if (!o.checkDue || !this.d.host.smokeClaude) delete o.linkLost;
          if (o.checkDue && this.d.host.smokeClaude) {
            // Not while a timed run holds the machine, nor once the portal runs newer code: its next rollout checks that.
            const held = this.heldBack(m.id);
            const portal = await this.d.host.portalCommit?.();
            if (held || (portal && !sameCommit(portal, sha))) {
              if (held) Object.assign(o, { note: held, held: true });
              if (this.isCanary(m.id)) break;
              continue;
            }
            delete o.held;
            delete o.diskFull;
            delete o.linkLost;
            // w11146: its update ended while the portal restarted: it counts once its check passes.
            Object.assign(o, { status: 'ok', after: this.d.host.daemon(m.id), note: undefined });
            await this.checkClaude(m, o, sha, o.before);
            o.at = new Date(this.now()).toISOString();
            // (Its status changed in there, which the compiler cannot see.)
            if (this.isCanary(m.id) && (o.status as MachineOutcome['status']) === 'failed') this.haltFromCanary(m.id, o.note ?? 'canary update failed');
          } else {
            delete o.checkDue;
            Object.assign(o, { status: 'current', before: this.d.host.daemon(m.id), after: this.d.host.daemon(m.id), at: new Date(this.now()).toISOString() });
          }
        } else {
          const held = this.heldBack(m.id);
          if (held) {
            Object.assign(o, { note: held, held: true });
            if (this.isCanary(m.id)) break;
            continue;
          }
          delete o.held;
          await this.updateOne(m, o, sha);
          const afterStatus = o.status as MachineOutcome['status'];
          if (this.isCanary(m.id) && afterStatus === 'failed' && !o.diskFull && !o.cutDownload && !o.scanTimeout?.update) {
            this.haltFromCanary(m.id, o.note ?? 'canary update failed');
          }
          if (this.isCanary(m.id) && afterStatus === 'pending') {
            this.save();
            break;
          }
        }
        this.save();
        if (this.toolsDue(m, o)) publishing.push(this.publishTools(m, o));
        this.save();
      }
      this.save();
      this.report();
    } catch (e) {
      console.warn('machine rollout:', (e as Error).message);
    } finally {
      this.busy = false;
    }
    if (this.again) {
      this.again = false;
      void this.tick();
    }
    // w5967: the tools publishes run beside the next machines' updates, never in front of them, and the next tick runs while
    // they do (each is a machine of its own: its 'publishing' keeps it from being started twice). This tick's report waits
    // for them; each ends by toolsDeadlineMs at the latest (publishTools).
    if (!publishing.length) return;
    await Promise.all(publishing);
    this.save();
    this.report();
  }

  /**
   * w4421: an update a full disk refused is sent again once the disk has room, not left for the next deploy. On 2026-11-15
   * biscuit refused 3acff0c at 04:08:20Z, "could not write .../update/<sha>.bundle.part: ENOSPC", and still ran 5f9da46
   * after w4283 freed 102 GB, until bb017920's deploy a day later. Room is the line a disk gate clears at (shared/blockers.ts
   * diskAboveLine: the pool's warning line plus the margin), as the daemon last reported it while online.
   */
  private retryDiskFull(id: string, o: MachineOutcome): void {
    if (o.status !== 'failed' || !o.diskFull || o.diskFull.retries >= this.lim.diskFullRetries || !this.d.host.online(id)) return;
    const room = diskAboveLine(id, this.d.host.diskRoom?.(id));
    if (!room) return;
    o.diskFull.retries++;
    Object.assign(o, { status: 'pending', note: `its disk is back (${room}): the update its full disk refused is sent again (try ${o.diskFull.retries} of ${this.lim.diskFullRetries})` });
    delete o.told;
    console.log(`machine rollout: ${id}: ${o.note}`);
  }

  /**
   * w5593: an update, or a tools run, whose bundle download was cut is sent again by itself, cutRetryMs after it failed, while
   * the machine is online, up to cutRetries in one rollout. The daemon changed nothing (selfUpdate.ts throws before it
   * unpacks), so sending the same job again is what the next deploy would have done, sooner.
   */
  private retryCutDownload(id: string, o: MachineOutcome): void {
    const c = o.cutDownload;
    if (!c || c.retries >= this.lim.cutRetries || !this.d.host.online(id) || this.now() - Date.parse(c.at) < this.lim.cutRetryMs) return;
    const toolsCut = o.tools?.status === 'failed' && CUT_DOWNLOAD.test(o.tools.note ?? '');
    let what: string;
    if (o.status === 'failed' && CUT_DOWNLOAD.test(o.note ?? '')) {
      what = 'update';
      c.retries++;
      Object.assign(o, { status: 'pending', note: `its update's download was cut: sent again (try ${c.retries} of ${this.lim.cutRetries})` });
      // Its tools run comes after the update again.
      if (toolsCut || o.tools?.status === 'skipped') delete o.tools;
    } else if (toolsCut && o.status !== 'failed') {
      what = 'agent tools';
      c.retries++;
      delete o.tools;
    } else return;
    delete o.told;
    console.log(`machine rollout: ${id}: the download of its ${what} was cut: sent again (try ${c.retries} of ${this.lim.cutRetries})`);
  }

  /** w10940: how long after its nth failure (0: the first) a timed-out scan's update is sent again. */
  private scanWaitMs(retries: number): number {
    return this.lim.scanRetryMs * 2 ** retries;
  }

  /**
   * w10940: an update, or a tools run, that the daemon refused because the git fence's scan of its checkout's config timed out
   * is sent again by itself while the machine is online, up to scanRetries in one rollout. The daemon changed nothing, and the
   * scan passes once the computer is less busy: BEAST's update to c21dc2743 was refused twice at 09:04-09:06Z on 2026-12-24,
   * and the tools run through the same checkout was taken right after.
   */
  private retryScanTimeout(id: string, o: MachineOutcome): void {
    const c = o.scanTimeout;
    if (!c || c.retries >= this.lim.scanRetries || !this.d.host.online(id) || this.now() - Date.parse(c.at) < this.scanWaitMs(c.retries)) return;
    const toolsCut = !!c.tools && o.tools?.status === 'failed';
    const what = c.update && o.status === 'failed' ? 'update' : toolsCut && o.status !== 'failed' ? 'agent tools' : undefined;
    if (!what) return;
    c.retries++;
    const again = `sent again (try ${c.retries} of ${this.lim.scanRetries})`;
    if (what === 'update') Object.assign(o, { status: 'pending', note: `the git config scan before its update timed out: ${again}` });
    // An update's tools run comes after it again.
    if (toolsCut || o.tools?.status === 'skipped') delete o.tools;
    delete o.told;
    console.log(`machine rollout: ${id}: the git config scan before its ${what} timed out: ${again}`);
  }

  /** w10940: what a timed-out scan's note says next: when it is sent again, or that its resends ran out. */
  private scanNext(retries: number): string {
    return retries < this.lim.scanRetries
      ? `sent again by itself in ${Math.round(this.scanWaitMs(retries) / 60_000)} min`
      : `its ${this.lim.scanRetries} resends are used up and the scan still timed out: the computer has been too slow all this time, so it waits for the next deploy (needs a look at what keeps its disks or CPU busy)`;
  }

  /**
   * w9562: a tools publish refused because another update job was still running is retried once its retryAt passes,
   * bounded by inFlightWaitMs.
   */
  private retryInFlightTools(id: string, o: MachineOutcome): void {
    const f = o.toolsInFlight;
    if (!f || !this.d.host.online(id) || this.now() < Date.parse(f.retryAt)) return;
    if (o.tools?.status === 'failed' && IN_FLIGHT.test(o.tools.note ?? '') && o.status !== 'failed') {
      delete o.tools;
      delete o.told;
      console.log(`machine rollout: ${id}: retrying agent tools after prior update job (attempt ${f.attempts + 1})`);
    } else {
      delete o.toolsInFlight;
    }
  }

  /** w5593/w5628: what a cut download's note says next: when it is sent again, or that its resends ran out (the review's M2). */
  private cutNext(retries: number): string {
    return retries < this.lim.cutRetries
      ? `sent again by itself in ${Math.round(this.lim.cutRetryMs / 60_000)} min`
      : `its ${this.lim.cutRetries} resends were cut too: its link to the portal is slow, stalls or drops, so it waits for the next deploy (needs a look)`;
  }

  /**
   * w11776: a daemon said hello. An update it never answered is sent again now, not at the next tick: m5 was awake for about
   * 5 to 35 s at a time (2026-12-28), and a tick comes every 30 s.
   */
  linked(id: string): void {
    const o = this.state.machines[id];
    if (!o) return;
    if (o.status === 'updating') {
      if (this.busy) this.again = true;
      return;
    }
    if (o.status !== 'pending' || !o.linkLost) return;
    if (o.linkLost.drops <= this.lim.linkQuickResends) o.linkLost.retryAt = new Date(this.now()).toISOString();
    if (this.busy) this.again = true;
    else void this.tick();
  }

  /** w11776: whether an unanswered update is sent again now: past its wait, and the portal still runs the verified commit. */
  private async linkRetryDue(o: MachineOutcome, sha: string): Promise<boolean> {
    if (o.note?.startsWith('offline')) o.note = 'its link dropped before it answered the update';
    if (Date.parse(o.linkLost!.retryAt) > this.now()) return false;
    // A newer deploy not verified yet: its own rollout updates this machine, and the portal hands out no older commit.
    const portal = await this.d.host.portalCommit?.();
    if (!portal || sameCommit(portal, sha)) return true;
    o.note = NEWER_DEPLOY;
    return false;
  }

  /** w11776: its daemon never answered the update: due again, or failed once it stayed silent on a live link too often. */
  private linkLost(o: MachineOutcome, e: UpdateNotReached | UpdateUnanswered, why: string, online: boolean): void {
    const { silent, drops } = o.linkLost ?? { silent: 0, drops: 0 };
    const dropped = !online || !(e instanceof UpdateUnanswered) || e.dropped;
    delete o.inFlight;
    if (!dropped && silent >= this.lim.linkSilentResends) {
      delete o.linkLost;
      Object.assign(o, { status: 'failed', note: `${why}; its daemon stayed connected and silent through ${silent + 1} sends, so it waits for the next deploy (needs a look at its daemon log)` });
      return;
    }
    const wait = !dropped ? this.lim.linkSilentMs * 2 ** silent : drops < this.lim.linkQuickResends ? 0 : this.lim.linkResendMs;
    o.linkLost = {
      silent: silent + (dropped ? 0 : 1),
      drops: drops + (dropped ? 1 : 0),
      retryAt: new Date(this.now() + wait).toISOString(),
      ...(e instanceof UpdateUnanswered && e.unsure ? { unsure: true } : {}),
    };
    Object.assign(o, { status: 'pending', note: `${!online ? 'offline before the update reached it' : dropped ? 'its link dropped before it answered the update' : 'its daemon did not answer the update'} (${why})` });
  }

  /** w11776: when a waiting machine's update is sent, for people. */
  private nextSend(o: MachineOutcome): string {
    if (o.note === NEWER_DEPLOY) return 'The rollout of that deploy updates it.';
    if (o.inFlight) return `It is sent again by itself from ${o.inFlight.retryAt.slice(11, 16)}Z.`;
    if (!o.linkLost || o.note?.startsWith('offline')) return 'It is updated when it next comes online.';
    const at = Date.parse(o.linkLost.retryAt);
    const n = o.linkLost.silent;
    return `It is sent again by itself ${at > this.now() ? `from ${new Date(at).toISOString().slice(11, 16)}Z` : 'as soon as its daemon is linked'}${n ? ` (resend ${n} of ${this.lim.linkSilentResends} to a silent daemon)` : ''}.`;
  }

  /** w11776: what this rollout still owes a machine and sends by itself, for list_machines and machine_update; else undefined. */
  due(id: string): string | undefined {
    const o = this.state.machines[id];
    if (!this.state.sha || this.state.halted || !o || !this.d.enabled()) return undefined;
    const to = `update to ${this.state.sha.slice(0, 9)}`;
    if (o.status === 'pending') return `${to} still due: ${o.held ? `${o.note}.` : `${o.note ?? 'not sent yet'}. ${this.nextSend(o)}`}`;
    const left =
      (o.diskFull && o.diskFull.retries < this.lim.diskFullRetries) ||
      (o.cutDownload && CUT_DOWNLOAD.test(o.note ?? '') && o.cutDownload.retries < this.lim.cutRetries) ||
      (o.scanTimeout?.update && o.scanTimeout.retries < this.lim.scanRetries);
    return o.status === 'failed' && left ? `${to} failed and is sent again by itself: ${o.note}` : undefined;
  }

  /** A commit that is not known counts as outdated (w970), unlike the nag in machines.ts that leaves it alone: the update fixes it. */
  private needsUpdate(id: string, sha: string): boolean {
    const daemon = this.d.host.daemon(id);
    return !!this.d.host.outdated(id) || !daemon || !!daemonBehind({ daemon }, sha);
  }

  /** The installer's update over the portal's ssh (a daemon before w1596, or one not connected when the rollout ran). */
  private async updateOverSsh(m: RolloutMachine, o: MachineOutcome, sha: string, before: string | undefined): Promise<void> {
    const host = this.d.host;
    try {
      const r = await host.ssh(m.target, this.installCommand(m, sha), this.lim.installMs);
      const out = `${r.stdout}\n${r.stderr}`;
      o.summary = installerSummary(out);
      const changed = changedSettings(out);
      if (changed.length) o.settingsChanged = changed;
      if (r.code === 0) {
        Object.assign(o, { status: 'ok', after: host.daemon(m.id) ?? sha.slice(0, 12) });
      } else {
        await this.afterFailure(m, o, sha, `the installer exited ${r.code}`);
      }
    } catch (e) {
      await this.afterFailure(m, o, sha, (e as Error).message);
    }
  }

  /** Its daemon updates over its own link (w1596): the rollout uses that, and ssh only for a daemon that does not. */
  private viaLink(id: string): boolean {
    return !!this.d.host.linkUpdate && !!this.d.host.link?.(id);
  }

  /** w10802: link-only rollout (cellMode): never runs ssh for updates, tools, or rollbacks. */
  private isLinkOnly(): boolean {
    return !!this.d.linkOnly?.();
  }

  /**
   * The update over the daemon's link (w1596): its job runs the same installer update and, when the new daemon does not come
   * back, puts the code that ran before back itself, so nothing here reruns anything. A job that never reports (the machine
   * gone quiet) is handled as an ssh run that failed: waited for, and put back over ssh where the portal can reach it.
   */
  private async updateOverLink(m: RolloutMachine, o: MachineOutcome, sha: string, before: string | undefined): Promise<void> {
    const host = this.d.host;
    let r: LinkUpdateReport;
    try {
      r = await host.linkUpdate!(m.id, 'update', sha);
    } catch (e) {
      const why = `over its daemon's link: ${(e as Error).message}`;
      // w2005: it went quiet before the update reached it (an asleep or hung Mac): nothing to put back, and it is updated when
      // it next comes online, as a machine offline at the deploy is.
      // w11776: so is one whose link dropped, or stayed up in silence, before it answered.
      if (e instanceof UpdateNotReached || e instanceof UpdateUnanswered) return this.linkLost(o, e, why, host.online(m.id));
      if (e instanceof UpdateScanTimedOut) {
        const retries = o.scanTimeout?.retries ?? 0;
        o.scanTimeout = { ...o.scanTimeout, at: new Date(this.now()).toISOString(), retries, update: true };
        delete o.inFlight;
        Object.assign(o, { status: 'failed', note: `${why}; nothing was changed, and the daemon keeps working; ${this.scanNext(retries)}` });
        return;
      }
      if (!IN_FLIGHT.test(why)) delete o.linkLost;
      if (/refused it:/.test(why)) {
        // w9562: if the machine refused because a prior update/tools job is still running, keep it pending and retry
        // boundedly (every inFlightRetryMs up to inFlightWaitMs) instead of permanently failing the daemon rollout.
        if (IN_FLIGHT.test(why)) {
          const since = o.inFlight ? Date.parse(o.inFlight.since) : this.now();
          if (this.now() - since < this.lim.inFlightWaitMs) {
            const until = new Date(since + this.lim.inFlightWaitMs).toISOString().slice(11, 16);
            o.inFlight = { since: new Date(since).toISOString(), retryAt: new Date(this.now() + this.lim.inFlightRetryMs).toISOString(), attempts: (o.inFlight?.attempts ?? 0) + 1 };
            Object.assign(o, { status: 'pending', note: `waiting for its running update job to finish (${why}); retried automatically until ${until}Z` });
            return;
          }
          delete o.inFlight;
          delete o.linkLost;
          Object.assign(o, { status: 'failed', note: `${why}; still running after waiting ${Math.round(this.lim.inFlightWaitMs / 60_000)} min; nothing was changed, and the daemon keeps working` });
          return;
        }
        delete o.inFlight;
        Object.assign(o, { status: 'failed', note: `${why}; nothing was changed, and the daemon keeps working` });
      } else {
        delete o.inFlight;
        await this.afterFailure(m, o, sha, why);
      }
      return;
    }
    delete o.inFlight;
    delete o.linkLost;
    // Only this job's settings (w5394): an older daemon's log holds earlier jobs' too.
    const own = linkReportSummary(r);
    o.summary = own.summary;
    const changed = own.settings ? changedSettings(own.settings.join('\n')) : changedSettings(jobSection(r.log ?? '', r.id));
    if (changed.length) o.settingsChanged = changed;
    if (r.ok) {
      delete o.asleepUntil;
      Object.assign(o, { status: 'ok', after: host.daemon(m.id) ?? r.after ?? sha.slice(0, 12) });
      return;
    }
    if (r.deferred === 'asleep') {
      // w9199: the machine slept (a laptop on battery): not a broken update, nothing was put back; sent again later, and
      // counted current once its daemon says hello on the commit (the new code stays when it had started).
      Object.assign(o, { status: 'pending', after: r.after, note: `asleep: its update job deferred (${r.note ?? 'the machine slept'}); looked at again in ${Math.round(this.lim.asleepRetryMs / 60_000)} min`, asleepUntil: new Date(this.now() + this.lim.asleepRetryMs).toISOString() });
      return;
    }
    if (r.rollback) o.rollback = r.rollback;
    Object.assign(o, { status: 'failed', after: r.after, note: `its update job (over the daemon's link) ${r.note ?? `exited ${r.exit}`}${r.rollback === 'failed' ? ' (OFFLINE or broken: it needs a person)' : ''}` });
  }

  /**
   * The installer of the verified commit, told to install exactly that commit (w5516): never main's head, which may have
   * moved past what the portal checked. No setting is named, so the installer carries every limit as it is. A rollback
   * names the commit it goes back to, with the verified commit's installer.
   */
  private installCommand(m: RolloutMachine, sha: string, daemonRef?: string): string {
    const flag = daemonRef ? (m.platform === 'win32' ? `-DaemonRef ${daemonRef}` : `--daemon-ref ${daemonRef}`) : '';
    return workerUpdateRemote({ root: m.root!, platform: m.platform }, sha, flag);
  }

  /** w10137: configured canary machine id (default `lothdesktop`), lower-cased; undefined when disabled. */
  private canaryId(): string | undefined {
    const raw = this.d.canary ? this.d.canary() : ROLLOUT_CANARY_DEFAULT;
    const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return s || undefined;
  }

  private isCanary(id: string): boolean {
    const c = this.canaryId();
    return !!c && id.toLowerCase() === c;
  }

  /** w10137: order machines so the canary (`lothdesktop`) updates and smoke-checks before any other machine. */
  private orderedMachines(): RolloutMachine[] {
    const list = this.d.host.machines();
    const c = this.canaryId();
    if (!c) return list;
    const canary: RolloutMachine[] = [];
    const rest: RolloutMachine[] = [];
    for (const m of list) (m.id.toLowerCase() === c ? canary : rest).push(m);
    return [...canary, ...rest];
  }

  private haltFromCanary(id: string, reason: string): void {
    if (this.state.halted) return;
    this.state.halted = { by: id, reason, at: new Date(this.now()).toISOString() };
    console.log(`machine rollout: HALTED after canary ${id} failed (${reason}); remaining machines will not be updated`);
  }

  /**
   * w10137: verify the updated machine's Claude Code CLI starts and resolves its model id via a 1-turn smoke session.
   * On failure, automatically roll the machine back to `before` (its last known-good commit) so a bad Claude Code
   * release cannot break workers.
   */
  private async verifyClaudeSmoke(m: RolloutMachine, o: MachineOutcome, sha: string, before: string | undefined): Promise<void> {
    const host = this.d.host;
    let res: ClaudeSmokeResult;
    try {
      res = await host.smokeClaude!(m.id);
    } catch (e) {
      res = { ok: false, error: (e as Error).message, durationMs: 0 };
    }
    if (res.skipped) {
      o.smoke = { ok: true, skipped: true };
      return;
    }
    if (res.ok) {
      o.smoke = {
        ok: true,
        ...(res.cliVersion ? { cliVersion: res.cliVersion } : {}),
        ...(res.modelId ? { modelId: res.modelId } : {}),
      };
      console.log(`machine rollout: ${m.id}: Claude smoke OK (CLI ${res.cliVersion ?? '?'}, model ${res.modelId ?? '?'})`);
      return;
    }
    const err = res.error ?? 'Claude smoke check failed';
    o.smoke = {
      ok: false,
      ...(res.cliVersion ? { cliVersion: res.cliVersion } : {}),
      ...(res.modelId ? { modelId: res.modelId } : {}),
      error: err,
    };
    this.save(); // a portal that restarts during the rollback knows the check failed
    // w11146: to the commit the portal recorded for it, over the link and over ssh, whatever its daemon said it ran.
    const viaLink = this.viaLink(m.id);
    const to = this.verifiedOf(m.id);
    console.log(`machine rollout: ${m.id}: Claude smoke FAILED (${err}); rolling back to ${to?.slice(0, 9) ?? 'unknown'}`);
    let rolledBack = false;
    let said: string[] = [];
    let why: string | undefined;
    if (!to) {
      why = `the portal has no record of an earlier verified commit for it${before ? ` (its daemon said it ran ${before.slice(0, 9)}, which alone is not enough)` : ''}`;
      o.rollback = 'failed';
    } else if (!sameCommit(to, sha)) {
      if (viaLink) {
        try {
          if (!host.linkRollback) throw new Error('this portal sends no rollback over the link');
          const rb = await host.linkRollback(m.id, to);
          said = linkReportSummary(rb).summary;
          if (!rb.ok) why = rb.note ?? `its update job failed (exit ${rb.exit})`;
          else {
            const now = await this.daemonOn(m.id, to);
            rolledBack = sameCommit(now, to);
            if (!rolledBack) why = now ? `its daemon came back on ${now.slice(0, 12)}` : 'its daemon did not come back';
          }
        } catch (e) {
          why = (e as Error).message;
        }
        o.rollback = rolledBack ? 'ok' : 'failed';
      } else if (!this.isLinkOnly() && !host.noSsh?.(m.id)) {
        try {
          const rb = await host.ssh(m.target, this.installCommand(m, sha, to), this.lim.installMs);
          said = installerSummary(`${rb.stdout}\n${rb.stderr}`);
          rolledBack = rb.code === 0 || (await this.waitOnline(m.id));
          if (!rolledBack) why = `the installer ended with exit ${rb.code} and its daemon is offline`;
        } catch (e) {
          why = (e as Error).message;
        }
        o.rollback = rolledBack ? 'ok' : 'failed';
      } else {
        why = 'it takes no update over its link now, and none is sent over ssh';
        o.rollback = 'failed';
      }
      if (rolledBack) Object.assign(o, { after: host.daemon(m.id) ?? to, summary: putBackSummary(o.summary, said) });
    } else {
      why = 'the earlier verified commit recorded for it is the deployed one';
      o.rollback = 'failed';
    }
    if (!rolledBack) {
      o.rollbackError = clip((why ?? 'no reason given').replace(/\s+/g, ' '), 400);
      o.recheck = { at: new Date(this.now()).toISOString(), tries: 0 };
      console.log(`machine rollout: ${m.id}: rollback to ${to?.slice(0, 9) ?? 'unknown'} FAILED (${o.rollbackError}); looked at again in ${Math.round(this.recheckWaitMs(0) / 60_000)} min`);
    }
    Object.assign(o, {
      status: 'failed',
      note: rolledBack
        ? `Claude smoke check failed (${err}); rolled back to ${to!.slice(0, 9)}`
        : `Claude smoke check failed (${err}); rollback to ${to?.slice(0, 9) ?? 'unknown'} failed`,
    });
  }

  /** w11146: verifyClaudeSmoke, marked in the saved state while it runs: a restart of the portal meanwhile does not lose it. */
  private async checkClaude(m: RolloutMachine, o: MachineOutcome, sha: string, before: string | undefined): Promise<void> {
    o.checkDue = true;
    this.save();
    await this.verifyClaudeSmoke(m, o, sha, before);
    delete o.checkDue;
  }

  /** w11146: how long after its nth look a machine is looked at again. */
  private recheckWaitMs(tries: number): number {
    return this.lim.recheckMs * 2 ** tries;
  }

  /**
   * w11146: a machine whose Claude check failed and that could not be put back runs the new code all the same, and may be
   * healthy: BEAST was, on 2026-12-24, and stayed recorded as failed. It is asked again while it is online, a few times
   * (ROLLOUT_LIMITS.rechecks); nothing is installed and no daemon restarts. A pass corrects its outcome, and the canary's
   * lifts the halt it caused, so the machines that halt skipped are updated. A check that was skipped proves nothing.
   */
  private async recheckSmoke(m: RolloutMachine, o: MachineOutcome, sha: string): Promise<void> {
    const c = o.recheck;
    const host = this.d.host;
    const old = this.verifiedOf(m.id);
    if (o.status === 'ok' && !o.checkDue && o.smoke?.ok && !o.smoke.skipped && old && !sameCommit(old, sha) && sameCommit(host.daemon(m.id), old)) {
      // A rollback the portal had stopped waiting for went through after the check that passed.
      const first = o.firstCheck ? `Claude smoke check failed (${o.firstCheck}); it passed when looked at again, and then its rollback to ${old.slice(0, 9)} went through` : `it passed its check, and then went back to ${old.slice(0, 9)}`;
      Object.assign(o, { status: 'failed', rollback: 'ok', after: host.daemon(m.id), note: first, summary: putBackSummary(o.summary) });
      for (const k of ['firstCheck', 'smoke', 'told'] as const) delete o[k];
      console.log(`machine rollout: ${m.id}: ${o.note}`);
      return;
    }
    if (!c || o.status !== 'failed' || !host.smokeClaude || c.tries >= this.lim.rechecks || this.now() - Date.parse(c.at) < this.recheckWaitMs(c.tries)) return;
    // Not while its agent tools are being installed or a timed run holds it: both make it slow, and a check would slow the run.
    if (!host.online(m.id) || !host.hello(m.id) || o.tools?.status === 'publishing' || this.heldBack(m.id)) return;
    // The portal runs other code already (its next rollout is about to start): this one's outcome is not corrected any more.
    const portal = await host.portalCommit?.();
    if (portal && !sameCommit(portal, sha)) return;
    const runs = host.daemon(m.id);
    if (!sameCommit(runs, sha)) {
      delete o.recheck;
      const to = this.verifiedOf(m.id);
      if (!runs || !to || !sameCommit(runs, to)) return;
      // Its rollback went through after the portal stopped waiting for it.
      delete o.rollbackError;
      Object.assign(o, { rollback: 'ok', after: runs, note: `Claude smoke check failed (${o.smoke?.error ?? 'unknown error'}); rolled back to ${to.slice(0, 9)}, seen later`, summary: putBackSummary(o.summary) });
      delete o.told;
      console.log(`machine rollout: ${m.id}: its rollback to ${to.slice(0, 9)} did go through`);
      return;
    }
    let res: ClaudeSmokeResult;
    try {
      res = await host.smokeClaude(m.id);
    } catch (e) {
      res = { ok: false, error: (e as Error).message, durationMs: 0 };
    }
    c.tries++;
    c.at = new Date(this.now()).toISOString();
    const nth = `look ${c.tries} of ${this.lim.rechecks} after its failed check`;
    if (!res.ok || res.skipped || !sameCommit(host.daemon(m.id), sha)) {
      console.log(`machine rollout: ${m.id}: ${nth}: ${res.skipped ? 'the check was skipped' : `still failing (${res.error ?? 'its daemon changed meanwhile'})`}`);
      this.save();
      return;
    }
    console.log(`machine rollout: ${m.id}: ${nth}: Claude smoke OK (CLI ${res.cliVersion ?? '?'}, model ${res.modelId ?? '?'}); recorded as updated`);
    o.firstCheck = o.smoke?.error ?? 'unknown error';
    o.smoke = { ok: true, ...(res.cliVersion ? { cliVersion: res.cliVersion } : {}), ...(res.modelId ? { modelId: res.modelId } : {}) };
    for (const k of ['recheck', 'rollback', 'rollbackError', 'note', 'told'] as const) delete o[k];
    Object.assign(o, { status: 'ok', after: host.daemon(m.id), at: c.at });
    if (o.tools?.status === 'skipped') delete o.tools; // skipped for the failure this corrects: they come now
    if (this.state.halted?.by === m.id) {
      delete this.state.halted;
      console.log(`machine rollout: the halt after canary ${m.id} is lifted; the machines it skipped are updated`);
      for (const x of Object.values(this.state.machines)) {
        if (x.status !== 'skipped' || !x.note?.startsWith(HALTED)) continue;
        x.status = 'pending';
        for (const k of ['note', 'told', 'at'] as const) delete x[k];
      }
    }
    this.save();
  }

  /** The commit a machine's daemon says it runs, waiting a little for its hello to name `sha`. */
  private async daemonOn(id: string, sha: string): Promise<string | undefined> {
    let now = this.d.host.daemon(id);
    for (let i = 0; !sameCommit(now, sha) && i < 6; i++) {
      await this.sleep(Math.min(5_000, this.lim.settleMs));
      now = this.d.host.daemon(id);
    }
    return now;
  }

  /**
   * w5516: an update counts only when the daemon then says hello on the verified commit. One that comes back on another
   * commit (an installer that took a branch's head) is a failure, named, and left running: it is online.
   */
  private async checkEnded(id: string, o: MachineOutcome, sha: string): Promise<void> {
    let now = this.d.host.daemon(id);
    for (let i = 0; now && !sameCommit(now, sha) && i < 6; i++) {
      await this.sleep(Math.min(5_000, this.lim.settleMs));
      now = this.d.host.daemon(id);
    }
    if (!now) return;
    o.after = now;
    if (!sameCommit(now, sha)) Object.assign(o, { status: 'failed', note: `its daemon came back on ${now.slice(0, 12)}, not on the verified commit ${sha.slice(0, 12)}` });
  }

  /** Update one machine, never throwing: its outcome is recorded whatever happens. */
  private async updateOne(m: RolloutMachine, o: MachineOutcome, sha: string): Promise<void> {
    const host = this.d.host;
    const startedAt = this.now();
    const before = host.daemon(m.id);
    const agentsBefore = host.agents(m.id);
    this.updateBegan.set(m.id, this.now());
    Object.assign(o, { status: 'updating', note: undefined, before, agentsBefore: agentsBefore.length });
    delete o.scanTimeout?.update; // this try's own outcome says it again
    for (const k of ['smoke', 'rollback', 'rollbackError', 'recheck', 'firstCheck'] as const) delete o[k];
    this.save();
    console.log(`machine rollout: updating ${m.id} (${before ?? 'unknown'} -> ${sha.slice(0, 9)}; ${agentsBefore.length} agent(s) alive${this.viaLink(m.id) ? "; over its daemon's link" : ''})`);
    if (!FULL_SHA.test(sha)) Object.assign(o, { status: 'failed', note: `the verified commit "${sha}" is not a full 40-character sha, so no installer can be pinned to it; nothing was changed` });
    else if (this.viaLink(m.id)) await this.updateOverLink(m, o, sha, before);
    else await this.updateOverSsh(m, o, sha, before);
    if (o.status === 'ok') await this.checkEnded(m.id, o, sha);
    delete o.checkDue;
    // w11776: an unanswered update may have been taken after all: a machine then found on the commit gets its Claude check too.
    if (o.status === 'pending' && o.linkLost) o.checkDue = true;
    if (o.status === 'ok' && this.d.host.smokeClaude) await this.checkClaude(m, o, sha, before);
    o.at = new Date(this.now()).toISOString();
    // A failed Claude check (w11146) is no failed update: it is looked at again (recheckSmoke), not sent again.
    const checkFailed = o.smoke?.ok === false;
    if (o.status === 'failed' && !checkFailed && DISK_FULL.test([o.note, ...(o.summary ?? [])].join('\n'))) {
      o.diskFull = { at: o.at, retries: o.diskFull?.retries ?? 0 };
      if (o.diskFull.retries < this.lim.diskFullRetries) o.note = `${o.note}; its disk was full: sent again by itself once the disk is back over its warning line`;
    } else if (o.status !== 'failed' || checkFailed) delete o.diskFull;
    if (o.status === 'failed' && !checkFailed && CUT_DOWNLOAD.test(o.note ?? '')) {
      o.cutDownload = { at: o.at, retries: o.cutDownload?.retries ?? 0 };
      o.note = `${o.note}; ${this.cutNext(o.cutDownload.retries)}`;
    }
    // Were the agents taken back by the new daemon? Its hello after the update says what it runs.
    if (agentsBefore.length && o.status !== 'pending') await this.checkAdoption(m.id, o, agentsBefore, startedAt);
    console.log(`machine rollout: ${m.id}: ${o.status}${o.note ? ` (${o.note})` : ''}`);
  }

  /**
   * An update that did not succeed. The installer changes nothing when a prerequisite is missing and leaves the old
   * daemon running, so a machine seen online is simply kept as it was. One that stays offline or outdated is put back on
   * the last verified commit recorded for it (verifiedOf), with the same installer.
   */
  private async afterFailure(m: RolloutMachine, o: MachineOutcome, sha: string, why: string) {
    const host = this.d.host;
    // w11146: only the portal's own record names the commit, never what the daemon said it ran.
    const to = this.verifiedOf(m.id);
    const waited = await this.waitOnline(m.id);
    if (waited) {
      Object.assign(o, { status: 'failed', note: `${why}; the daemon is online (${host.daemon(m.id) ?? 'commit unknown'}) and keeps working` });
      return;
    }
    if (to && !sameCommit(to, sha) && !this.isLinkOnly() && !host.noSsh?.(m.id)) {
      try {
        const r = await host.ssh(m.target, this.installCommand(m, sha, to), this.lim.installMs);
        o.summary = [...(o.summary ?? []), ...installerSummary(`${r.stdout}\n${r.stderr}`).map((l) => `rollback: ${l}`)].slice(-18);
        const back = r.code === 0 || (await this.waitOnline(m.id));
        o.rollback = back ? 'ok' : 'failed';
      } catch {
        o.rollback = 'failed';
      }
    } else o.rollback = 'failed';
    Object.assign(o, {
      status: 'failed',
      note: o.rollback === 'ok' ? `${why}; the daemon was offline, so the installer put it back on ${to!.slice(0, 9)}` : `${why}; the daemon is OFFLINE and could not be put back${to ? '' : ' (the portal has no record of an earlier verified commit for it)'}: it needs a person (the machine's daemon log)`,
    });
  }

  /** A worker root machine whose daemon step is done and that is online now, not yet published to in this rollout. */
  private toolsDue(m: RolloutMachine, o: MachineOutcome): boolean {
    if (!this.state.tools || o.tools || !m.root || m.local) return false;
    if (o.status !== 'ok' && o.status !== 'current' && o.status !== 'failed') return false;
    if (!this.d.host.online(m.id)) {
      // Its daemon failed and is offline: nothing to run the tools on, and the report already says it needs a person.
      if (o.status === 'failed') o.tools = { status: 'skipped', note: 'the machine is offline after its failed daemon update' };
      return false;
    }
    // w1861: the tools run (a marketplace pull, plugin installs) waits for a timed run on the machine, as its update does.
    const held = this.heldBack(m.id);
    if (held) {
      Object.assign(o, { note: held, held: true });
      return false;
    }
    if (o.held) {
      delete o.held;
      if (o.status !== 'failed') delete o.note;
    }
    return true;
  }

  /**
   * w1861: why a machine's update and tools publish wait now, or undefined. A timed run holds its bench queue exclusively
   * (its daemon's stats), or held it under benchQuietMs ago: a timed script lets go between its legs for seconds
   * (probe_ab.sh), and an update in that gap runs inside the next leg. At most benchWaitMs from the first sight, then the
   * update goes ahead (logged), so a run that never lets go does not keep a machine on old code.
   */
  private heldBack(id: string): string | undefined {
    const now = this.now();
    const what = this.d.host.timedRun?.(id);
    let h = this.benchSeen.get(id);
    if (h?.over) return undefined;
    if (what) this.benchSeen.set(id, (h = { since: h?.since ?? now, last: now, what }));
    if (!h) return undefined;
    if (now - h.since >= this.lim.benchWaitMs) {
      h.over = true;
      console.log(`machine rollout: ${id}: ${h.what} has held its bench for ${Math.round((now - h.since) / 60_000)} min; its update goes ahead`);
      return undefined;
    }
    if (!what && now - h.last >= this.lim.benchQuietMs) {
      this.benchSeen.delete(id);
      return undefined;
    }
    const latest = new Date(h.since + this.lim.benchWaitMs).toISOString().slice(11, 16);
    return `held back for ${h.what}${what ? '' : ', which let go moments ago (its next leg may follow)'}: an update beside a timed run spoils its numbers (w1861); it runs once the bench has been free for ${Math.round(this.lim.benchQuietMs / 1000)} s, by ${latest}Z at the latest`;
  }

  /** Publish the latest agent tools on one machine (w1476), never throwing: its outcome is recorded whatever happens. */
  private async publishTools(m: RolloutMachine, o: MachineOutcome): Promise<void> {
    const t: ToolsOutcome = (o.tools = { status: 'publishing' });
    this.save();
    console.log(`machine rollout: publishing the agent tools on ${m.id}`);
    // w5967: whatever the run waits on (a job that never reports, an ssh that never returns), it ends here by toolsDeadlineMs
    // with the reason; an answer after that changes nothing.
    const out: ToolsOutcome = { status: 'publishing' };
    const min = Math.round(this.lim.toolsDeadlineMs / 60_000);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), this.lim.toolsDeadlineMs);
      timer.unref?.();
    });
    const late = (await Promise.race([this.runTools(m, out), deadline])) === 'late';
    clearTimeout(timer);
    if (late) {
      Object.assign(t, { status: 'failed', note: `the agent tools run on ${m.id} did not end within ${min} min, so the rollout stopped waiting for it (w5967); its other machines were not held up` });
    } else Object.assign(t, out);
    t.at = new Date(this.now()).toISOString();
    if (t.status === 'failed' && CUT_DOWNLOAD.test(t.note ?? '')) {
      o.cutDownload = { at: t.at, retries: o.cutDownload?.retries ?? 0 };
      t.note = `${t.note}; ${this.cutNext(o.cutDownload.retries)}`;
    }
    delete o.scanTimeout?.tools;
    if (t.scanTimedOut) {
      const retries = o.scanTimeout?.retries ?? 0;
      o.scanTimeout = { ...o.scanTimeout, at: t.at, retries, tools: true };
      t.note = `${t.note}; ${this.scanNext(retries)}`;
    }
    if (t.status === 'failed' && IN_FLIGHT.test(t.note ?? '')) {
      const since = o.toolsInFlight ? Date.parse(o.toolsInFlight.since) : this.now();
      if (this.now() - since < this.lim.inFlightWaitMs) {
        o.toolsInFlight = { since: new Date(since).toISOString(), retryAt: new Date(this.now() + this.lim.inFlightRetryMs).toISOString(), attempts: (o.toolsInFlight?.attempts ?? 0) + 1 };
        t.note = `${t.note}; retried automatically once the running job finishes (until ${new Date(since + this.lim.inFlightWaitMs).toISOString().slice(11, 16)}Z)`;
      } else {
        delete o.toolsInFlight;
        t.note = `${t.note}; still running after waiting ${Math.round(this.lim.inFlightWaitMs / 60_000)} min`;
      }
    } else {
      delete o.toolsInFlight;
    }
    console.log(`machine rollout: ${m.id}: agent tools ${t.status}${t.note ? ` (${t.note})` : ''}`);
    this.save();
  }

  /** The tools run itself (w1476), its outcome written into t; never throws. */
  private async runTools(m: RolloutMachine, t: ToolsOutcome): Promise<'done'> {
    try {
      if (this.viaLink(m.id)) {
        // Over the daemon's link (w1596): the installer's tools form, run by a job from the deployed commit's checkout.
        const r = await this.d.host.linkUpdate!(m.id, 'tools', this.state.sha!, this.lim.toolsLinkMs);
        Object.assign(t, toolsResult(r.exit, r.log));
        // The link's job runs as the daemon, never elevated, so it can only say a firewall rule is missing (w1742: the agent
        // node's rule never reached lothdesktop or BEAST). The portal's ssh to an administrator's Windows account is
        // elevated (administrators_authorized_keys, w568), and the same tools run there makes the rules.
        const warned = t.warnings ?? [];
        if (m.platform === 'win32' && SAFE_TARGET.test(m.target) && !this.isLinkOnly() && !this.d.host.noSsh?.(m.id) && published(t) && warned.some((w) => w.includes('Windows Firewall'))) {
          console.log(`machine rollout: ${m.id}: a firewall rule is missing; the tools run again over ssh, elevated`);
          try {
            const s = await this.d.host.ssh(m.target, workerToolsRemote({ root: m.root!, platform: m.platform }, this.state.sha!), this.lim.toolsMs);
            const again = toolsResult(s.code, `${s.stdout}\n${s.stderr}`);
            // The second run fills the slots again: its count is the one that holds (w11818).
            if (published(again)) Object.assign(t, { status: again.status, note: again.note, slots: again.slots });
            t.warnings = published(again) ? again.warnings : [...warned, `WARNING: the tools run over ssh, for the firewall rules, ${again.status}: ${again.note ?? ''}`];
            if (!t.warnings?.length) delete t.warnings;
          } catch (e) {
            t.warnings = [...warned, `WARNING: the tools run over ssh, for the firewall rules, failed: ${(e as Error).message}`];
          }
        }
      } else if (this.d.host.linkProblem?.(m.id)) {
        Object.assign(t, { status: 'failed', note: this.d.host.linkProblem(m.id) });
      } else if (this.isLinkOnly() || this.d.host.noSsh?.(m.id)) {
        Object.assign(t, { status: 'failed', note: 'daemon-link updates only (no ssh)' });
      } else {
        const r = await this.d.host.ssh(m.target, workerToolsRemote({ root: m.root!, platform: m.platform }, this.state.sha!), this.lim.toolsMs);
        Object.assign(t, toolsResult(r.code, `${r.stdout}\n${r.stderr}`));
      }
    } catch (e) {
      Object.assign(t, { status: 'failed', note: (e as Error).message, ...(e instanceof UpdateScanTimedOut ? { scanTimedOut: true } : {}) });
    }
    return 'done';
  }

  private async waitOnline(id: string): Promise<boolean> {
    const until = this.now() + this.lim.settleMs;
    for (;;) {
      if (this.d.host.online(id) && !this.d.host.outdated(id)) return true;
      if (this.now() >= until) return false;
      await this.sleep(Math.min(5_000, this.lim.settleMs));
    }
  }

  private async checkAdoption(id: string, o: MachineOutcome, before: { id: string; title: string }[], since: number) {
    let live = this.d.host.liveAtHello(id, since);
    for (let i = 0; !live && i < 6; i++) {
      await this.sleep(Math.min(5_000, this.lim.settleMs));
      live = this.d.host.liveAtHello(id, since);
    }
    if (!live) {
      o.adoptionUnknown = true;
      return;
    }
    const gone = before.filter((a) => !live!.has(a.id));
    const ended = gone.filter((a) => !this.d.host.stoppedByPortal?.(a.id, since));
    Object.assign(o, { adopted: before.length - gone.length, ended, portalStopped: gone.length - ended.length });
  }

  private line(id: string, o: MachineOutcome): string {
    const sums = (o.summary ?? []).map((l) => `    ${l}`);
    const stopped = o.portalStopped ? `${o.portalStopped} stopped by FF Factory itself meanwhile (idle, or their work was over)` : '';
    const agents =
      o.agentsBefore === undefined
        ? ''
        : o.adoptionUnknown
          ? ` ${o.agentsBefore} agent(s) were alive before; the daemon has not said hello since, so whether they were adopted is unchecked.`
          : o.ended?.length
            ? ` AGENTS THAT ENDED (${o.ended.length} of ${o.agentsBefore}): ${o.ended.map((a) => `${a.id} "${clip(a.title, 60)}"`).join(', ')}; the portal resumes the mid-turn ones, an idle one comes back on its next message.${stopped ? ` Apart from these, ${stopped}.` : ''}`
            : ` Agents: ${o.adopted ?? 0} of ${o.agentsBefore} adopted by the new daemon, ${stopped ? `${stopped}, ` : ''}none ended by the update.`;
    const limits = o.status === 'ok' || o.status === 'failed' ? (o.settingsChanged?.length ? ` SETTINGS CHANGED although none was asked for: ${o.settingsChanged.join('; ')}.` : ' Limits unchanged.') : '';
    const smoke = o.smoke && !o.smoke.skipped
      ? o.smoke.ok
        ? ` Claude smoke: CLI ${o.smoke.cliVersion ?? '?'} (${o.smoke.modelId ?? '?'}).${o.firstCheck ? ` Its first check failed (${o.firstCheck}); looked at again, it passed, so it is recorded as updated and nothing was put back.` : ''}`
        : ` Claude smoke FAILED (${o.smoke.error ?? 'unknown error'}).`
      : '';
    const commits = o.before || o.after ? ` ${o.before?.slice(0, 9) ?? '?'} → ${o.after?.slice(0, 9) ?? '?'}.` : '';
    const head =
      o.status === 'ok' ? `updated.${commits}${smoke}${limits}${agents}`
      : o.status === 'current' ? `already on the deployed commit (${o.after?.slice(0, 9) ?? 'unknown'}); its daemon was left alone.`
      : o.status === 'failed' ? `FAILED: ${o.note}.${commits}${smoke}${limits}${agents}${o.rollback ? ` Rollback: ${o.rollback}${o.rollbackError ? ` (${o.rollbackError})` : ''}.` : ''}${o.recheck && o.recheck.tries < this.lim.rechecks ? ` It is looked at again in ${Math.round(this.recheckWaitMs(o.recheck.tries) / 60_000)} min, up to ${this.lim.rechecks} times.` : ''}`
      : o.status === 'skipped' ? `skipped: ${o.note}.`
      : o.status === 'updating' ? 'updating now.'
      : o.held ? `waiting: ${o.note}.`
      : `waiting: ${o.note ?? 'not online'}. ${this.nextSend(o)}`;
    const t = o.tools;
    const toolSums = t && (t.status === 'failed' || t.status === 'not-published') ? (t.summary ?? []).map((l) => `    tools: ${l}`) : [];
    const all = [...sums, ...toolSums];
    const toolsHeld = o.held && o.status !== 'pending' && !t ? ` Its agent tools wait: ${o.note}.` : '';
    return `- ${id}: ${head}${toolsLine(t)}${toolsHeld}${all.length ? `\n${all.join('\n')}` : ''}`;
  }

  /** The main report when every machine is settled (or only offline ones remain after the grace period), then follow-ups. */
  private report() {
    const s = this.state;
    if (!s.sha) return;
    const entries = Object.entries(s.machines);
    const settled = (o: MachineOutcome) => o.status !== 'pending' && o.status !== 'updating' && !o.checkDue && o.tools?.status !== 'publishing' && !o.held;
    const open = entries.filter(([, o]) => !settled(o));
    const graceOver = this.now() - Date.parse(s.verifiedAt ?? '') >= this.lim.graceMs;
    const tail = 'The deploy approval covers these updates; nothing is needed from anyone unless a line above says FAILED, NOT PUBLISHED, NOT FILLED or OFFLINE. Tell the user in a line if it does.';
    if (!s.reported) {
      if (entries.some(([, o]) => o.status === 'updating' || o.tools?.status === 'publishing')) return;
      if (open.length && !graceOver) return;
      const head = `[machine updates] Portal ${s.sha.slice(0, 9)}${s.previous ? ` (was ${s.previous.slice(0, 9)})` : ''} deployed and verified, so FF Factory updated the machines' daemons${s.tools ? ' and published the latest agent tools (final-factory-agents) on them' : ''} by itself (agents keep running through both: no drain, no waiting).`;
      const body = entries.map(([id, o]) => this.line(id, o)).join('\n');
      this.send(`${head}\n${body}\n${tail}`);
      s.reported = true;
      for (const [, o] of entries) if (settled(o)) o.told = true;
      this.save();
      return;
    }
    const fresh = entries.filter(([, o]) => !o.told && settled(o));
    if (!fresh.length) return;
    this.send(`[machine updates] Follow-up for portal ${s.sha.slice(0, 9)}: ${fresh.length === 1 ? 'a machine that was offline or held back' : 'machines that were offline or held back'} now settled${fresh.some(([, o]) => o.firstCheck) ? ', or a failed check that passed when looked at again' : ''}.\n${fresh.map(([id, o]) => this.line(id, o)).join('\n')}\n${tail}`);
    for (const [, o] of fresh) o.told = true;
    this.save();
  }

  private send(text: string) {
    try {
      this.d.host.tell(this.state.by, text.slice(0, 7500));
    } catch (e) {
      console.warn('machine rollout: could not send its report:', (e as Error).message);
    }
  }
}

/** One slot's own WARNING (server/agentTools.ts seedOne); the slots' count says it for all. */
const SLOT_WARNING = /^WARNING: slot \S+'s Claude Code home/;

/** The `worker.ts tools` lines worth reporting: what was not published or failed and why, a warning, the checkout marker. */
function toolsSummary(lines: string[]): string[] {
  const keep = lines.filter((l) => /^(NOT PUBLISHED|FAILED|WARNING|ERROR|Cloned|publish-skills')/.test(l));
  return (keep.length ? keep : lines.slice(-4)).slice(-8).map((l) => clip(l, 240));
}

/** A tools run's outcome from its exit code and output (server/agentTools.ts EXIT and LINE). Exported for tests. */
export function toolsResult(code: number, out: string): Omit<ToolsOutcome, 'at'> {
  const lines = out.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const last = (prefix: string) => [...lines].reverse().find((l) => l.startsWith(prefix));
  const before = last(LINE.before);
  const after = last(LINE.after);
  // "Agent tools latest: final-factory-agents a8449abd8457: ff-agents 1.29.20, ..."
  const latest = /^\S+ ([0-9a-f]{7,40}): (.*)$/i.exec(last(LINE.latest)?.slice(LINE.latest.length).trim() ?? '');
  const checkout = last(LINE.checkout)?.slice(LINE.checkout.length).trim();
  const why = lines.find((l) => /^(NOT PUBLISHED|FAILED|ERROR):/.test(l))?.replace(/^(NOT PUBLISHED|FAILED|ERROR):\s*/, '');
  const failed = code !== EXIT.ok;
  const slots = failed ? undefined : parseSlotFill(out);
  const unfilled = slotsNotFilled(slots);
  return {
    status: unfilled ? 'slots-not-filled' : !failed ? 'ok' : code === EXIT.notPublished ? 'not-published' : 'failed',
    ...(before ? { before: parseVersions(before.slice(LINE.before.length)) } : {}),
    ...(after ? { after: parseVersions(after.slice(LINE.after.length)) } : {}),
    ...(latest ? { latest: parseVersions(latest[2]), latestSha: latest[1] } : {}),
    ...(checkout ? { checkout: clip(checkout, 240) } : {}),
    ...(slots && slots.filled < slots.total ? { slots } : {}),
    ...(unfilled ? { note: clip(formatSlotFill(slots), 300) } : {}),
    ...(failed ? { note: clip(why ?? `the installer's tools run exited ${code}`, 300), summary: toolsSummary(lines) } : {}),
    ...(!failed && lines.some((l) => l.startsWith('WARNING')) ? { warnings: lines.filter((l) => l.startsWith('WARNING')).sort((a, b) => Number(SLOT_WARNING.test(b)) - Number(SLOT_WARNING.test(a))).slice(-4).map((l) => clip(l, 300)) } : {}),
  };
}

/** The run put the plugins on master, whether or not it filled the slots. */
const published = (t: Pick<ToolsOutcome, 'status'>) => t.status === 'ok' || t.status === 'slots-not-filled';

/** The agent tools part of a machine's report line: each plugin's version before → after. Exported for tests. */
export function toolsLine(t: ToolsOutcome | undefined): string {
  if (!t) return '';
  const list =
    t.before || t.after
      ? AGENT_PLUGINS.map((p) => {
          const b = t.before?.[p] ?? 'not installed';
          const a = (t.after ?? t.before)?.[p] ?? 'not installed';
          return b === a ? `${p} ${a}` : `${p} ${b} → ${a}`;
        }).join(', ')
      : 'plugin versions unknown';
  const master = t.latestSha ? ` (final-factory-agents ${t.latestSha.slice(0, 9)}${t.checkout ? `; checkout ${t.checkout}` : ''})` : '';
  const note = (t.note ?? '').replace(/\.+$/, '');
  switch (t.status) {
    case 'ok':
      return ` Agent tools: ${list}${master}; every installed plugin on master.${t.slots ? ` Slots' own Claude Code homes: ${formatSlotFill(t.slots).replace(/\.+$/, '')}.` : ''}${(t.warnings ?? []).map((w) => ` ${w}`).join('')}`;
    case 'slots-not-filled':
      return ` Agent tools: SLOTS NOT FILLED: ${note}. The plugins themselves are on master: ${list}${master}.${(t.warnings ?? []).filter((w) => !SLOT_WARNING.test(w)).map((w) => ` ${w}`).join('')}`;
    case 'not-published':
      return ` Agent tools NOT PUBLISHED: ${note}. ${list}.`;
    case 'failed':
      return ` Agent tools FAILED: ${note}. ${list}.`;
    case 'skipped':
      return ` Agent tools skipped: ${note}.`;
    default:
      return ' Agent tools: publishing now.';
  }
}

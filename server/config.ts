import type { MoveRescueConfig } from './moveRescue.ts';
import type { LightFolderCapConfig } from './lightCap.ts';
import type { CheckoutPinConfig } from './checkoutPin.ts';
import type { PortalSshConfig } from './machineSsh.ts';
import type { AttachmentConfig } from './attachments.ts';
import type { RetentionConfig } from './retention.ts';
import type { ReviewConfig } from './review.ts';
import type { DevRequestsConfig } from './devRequests.ts';
import type { CellModeConfig } from './cellIdentity.ts';
import net from 'node:net';
import { gitExecFileSync, gitOffThread } from './safeGit.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { PermissionMode, ProjectView } from '../shared/types.ts';
import { CLEANUP_SOFT_GB_DEFAULT } from '../shared/types.ts';
import type { MinPriority } from '../shared/capacity.ts';
import type { ExclusionMode } from './placement.ts';
import { checkObject, dataRecoveries, readJsonDurable, writeFileDurable } from './durable.ts';
import { rebuildableCachesMode, type RebuildableCachesMode } from './rebuildableCaches.ts';
import { staleOutputSettings, type StaleOutputSettings } from './staleOutput.ts';
import { checkPoolConfig, type PoolConfig } from './tokenPool.ts';


/**
 * Which vault token this host's agents of a role run on (w1078: every Claude process runs on a vault token, nothing else):
 * "vault", a person's own pool (the orchestrators; the dispatcher on the system payer's), or (w996) "vault:<entry name>",
 * one named vault token (the dispatcher). The host token, the token file and this host's login are gone (lothsahn,
 * 2026-10-12: "everything runs off the vault").
 */
export type ClaudeAccount = 'vault' | `vault:${string}` | `pool:${string}`;
export const CLAUDE_ACCOUNTS: readonly ClaudeAccount[] = ['vault'];
/** What claudeAccounts said before w1078, now ignored: the startup takes them out (server/configMigration.ts). */
export const RETIRED_ACCOUNTS: readonly string[] = ['token', 'login', 'tokenfile'];
/**
 * "vault:<entry name>" (w996): the role runs on that one vault Claude token, whoever's pool it is in (the dispatcher, which has
 * no person to pool for; docs/vault.md, "The dispatcher on a vault token"). The reserve (section 4) then keeps its buffer on
 * that token, not on the token file or the host token.
 */
export const VAULT_PINNED_PREFIX = 'vault:';
/** The roles that may be pinned to one vault token, or to one person's pool (w5891). */
export const VAULT_PINNED_ROLES: readonly string[] = ['dispatcher'];
/** The vault entry a pinned account names ("vault:vault-lothsahn-1" -> "vault-lothsahn-1"), or undefined for any other account. */
export const pinnedVaultEntry = (account: string | undefined): string | undefined => (typeof account === 'string' && account.startsWith(VAULT_PINNED_PREFIX) ? account.slice(VAULT_PINNED_PREFIX.length) : undefined);
/**
 * "pool:<login>" (w5891, lothsahn: "Have it use Ben's pool not a particular token"): the dispatcher runs on any token of that
 * one person's own Claude pool with room, and moves within it when its token runs out (w5921); never on another pool, and
 * that person's pool setting (w1717) does not move it.
 */
export const DISPATCHER_POOL_PREFIX = 'pool:';
/** A login as config names it: letters, digits, ".", "_" and "-", up to 40. */
export const POOL_PERSON = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
/** The person a pool account names ("pool:ben" -> "ben"), or undefined for any other account. */
export const dispatcherPoolOf = (account: string | undefined): string | undefined => (typeof account === 'string' && account.startsWith(DISPATCHER_POOL_PREFIX) ? account.slice(DISPATCHER_POOL_PREFIX.length) : undefined);
/** A vault entry's name as `Vault.add` takes it: lower-case letters, digits, ".", "_" and "-", up to 40 (server/vault.ts NAME). */
export const VAULT_ENTRY_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/**
 * The roles that run on a person's own vault pool ("vault", w738): the orchestrators, each on its own person's tokens, and
 * the dispatcher when it is pinned to no token (then the system payer's pool, w1078).
 */
export const VAULT_ROLES_ACCOUNT: readonly string[] = ['orchestrator', 'dispatcher'];
/**
 * The roles config claudeAccounts sets an account for: the only agents the portal runs itself (w510), every worker and
 * standing agent being a machine's (each on the pool of the person its work is for, docs/vault.md). `dispatcher` (w996):
 * "vault:<entry name>" pins it to one vault token; unset, it runs on the system payer's pool.
 */
export type HostRole = 'orchestrator' | 'dispatcher';
export const HOST_ROLES: readonly HostRole[] = ['orchestrator', 'dispatcher'];
const ROLE_NAMES: Record<HostRole, string> = { orchestrator: 'the orchestrator', dispatcher: 'the dispatcher' };
/** Roles as people read them: "the orchestrator, the dispatcher". */
export const roleNames = (roles: readonly HostRole[]) => roles.map((r) => ROLE_NAMES[r]).join(', ');

/** config.json "intake" (docs/intake.md). Every switch defaults to off, every number to a small cap. */
export interface IntakeConfig {
  discord?: {
    enabled?: boolean;
    /**
     * Forum channels whose new threads are bug reports: aliases from the ffbox config's discord.channels, or ids.
     * Default none; FFBox's channels are never read, whatever this says (docs/intake.md, "FFBox owns #bug-reports").
     */
    bugChannels?: string[];
    /** Channels where trusted people ask Max for work (a message that mentions the bot or replies to it). Default ["dev_chat"]. */
    requestChannels?: string[];
    /** Discord user ids trusted to ask for work, each mapped to an FF Factory login: { "<discord id>": "<user id>" }. Default none. */
    trusted?: Record<string, string>;
    /** Minutes between polls (>= 2, default 5). */
    pollMinutes?: number;
    /** Tests only (e2e/server.ts): the least seconds between two "Check Discord now" polls (default 30). */
    checkNowSeconds?: number;
    /** Intake requests filed from Discord per day, all channels (default 10). */
    dailyCap?: number;
    /** Bug reports filed per reporter per day (default 2). */
    perReporterPerDay?: number;
    /** Start without a person's click, at most maxPerDay a day (default off, 3). */
    autoApprove?: { enabled?: boolean; maxPerDay?: number; bugs?: boolean; requests?: boolean };
  };
  ffbox?: {
    enabled?: boolean;
    /** ffbox/* fix branches become "review and merge" requests (default true once ffbox is enabled). */
    branches?: boolean;
    /** Finished diagnoses with a verdict and a branch become review requests (default true once enabled). */
    diagnoses?: boolean;
    /** Requests FFBox files itself (the connector's "request" message; default true once enabled). */
    requests?: boolean;
    /**
     * Take Max's escalations from FFBox (POST /api/intake/ffbox with a key minted --scope ffbox; docs/intake.md,
     * "Escalations from Max"). Default false.
     */
    escalations?: boolean;
    /** Answer the connector's board_check: FFBox asks the ledger before it works a report (default false). */
    boardCheck?: boolean;
    /**
     * How sure a board_check match must be (server/boardMatch.ts): at or above `high` the ledger has it (in_flight or
     * done); at or above `medium` it may (maybe: FFBox goes ahead and the candidates are linked for a person). Defaults
     * 0.7 and 0.45.
     */
    match?: { high?: number; medium?: number };
    /** The game repo as board answers name it to FFBox ("Final-Factory/FinalFactory"); default: from repo.url. */
    repo?: string;
    dailyCap?: number;
    /**
     * `kinds`: which player reports may start without a person (lothsahn, 2026-12-26, w11586), of "crash", "hang" and
     * "desync"; default all three, [] none. It holds for `desync` and `crash` below and the bug threads' coverage check
     * too; every other report, and one whose kind cannot be told, waits for a reviewer. `enabled` (default false) and
     * `maxPerDay` (3) are for those that no policy below covers.
     */
    autoApprove?: { enabled?: boolean; maxPerDay?: number; kinds?: ('crash' | 'hang' | 'desync')[] };
    /**
     * FFBox desync PRs (Lothsahn, 2026-10-04; docs/intake.md, "FFBox desync PRs"): a desync diagnosis or its ffbox/* PR
     * is approved at once into a review-and-merge request whose worker follows the desync PR policy, at most maxPerDay a
     * day; past that it waits for a reviewer. Default on, 10 a day, inside dailyCap and workLimits.intake.
     */
    desync?: { enabled?: boolean; maxPerDay?: number };
    /**
     * FFBox crash and hang diagnoses (lothsahn, 2026-10-23, w1827; docs/intake.md, "FFBox crash and hang diagnoses"):
     * every one, and its ffbox/* PR, is approved at once into a request whose worker follows the crash-fix policy, at most
     * maxPerDay a day; past that it waits for a reviewer. Default on, 10 a day, inside dailyCap and workLimits.intake.
     */
    crash?: { enabled?: boolean; maxPerDay?: number };
    /**
     * Player reports FFBox hands over undiagnosed (lothsahn, 2026-12-22, w10217; docs/intake.md, "Reports handed over by
     * FFBox"): every one is approved at once and urgent; a repeat joins its open request. At most maxPerDay new requests
     * a day for each game on its own: FFBox keeps and lists what the cap holds back and offers it again. Default on, 10.
     */
    reports?: { enabled?: boolean; maxPerDay?: number };
  };
  /**
   * The bug threads' owners (w1783, docs/intake.md "Every bug thread has an owner"), on by default and read-only on Discord:
   * an owner's reply that a model judges acknowledges the bug files their own approved request, and a coverage check lists
   * every thread of the last `windowDays` that nothing owns and files those that report a crash, a hang or a desync, approved
   * under `ffbox.crash` and `ffbox.desync`'s daily counts (`coverage.file: false` files none); the rest are left for lothsahn (w11574). `channels`: aliases from the ffbox config
   * (default bug_reports and dev_bug_reports). `owners`: { "<discord id>": "<login>" }, added to intake.discord.trusted's
   * ben and lothsahn and the ffbox config's operators. `judgeModel` default "haiku".
   */
  bugThreads?: {
    enabled?: boolean;
    channels?: string[];
    owners?: Record<string, string>;
    pollMinutes?: number;
    windowDays?: number;
    ackLookbackHours?: number;
    judgeModel?: string;
    coverage?: { enabled?: boolean; everyMinutes?: number; file?: boolean; perDay?: number };
  };
  /** The "live in 0.50.0.X" follow-up: watch the base branch for the release that carries each landed fix. */
  release?: { enabled?: boolean; delayMinutes?: number };
  /**
   * The nightly e2e lab (FinalFactory scripts/nightly) posts each night's results to POST /api/intake/nightly with an
   * API key minted `--scope nightly`: every new regression, and a scenario flaky `flakyNights` nights running, becomes
   * a request, or is added to the open request already on that scenario (docs/intake.md, "Nightly e2e regressions").
   */
  nightly?: {
    enabled?: boolean;
    /** Start without a person's click, at most maxPerDay a day (default off, 10). */
    autoApprove?: { enabled?: boolean; maxPerDay?: number };
    /** Nightly requests filed per day (default 10). */
    dailyCap?: number;
    /** A scenario flaky this many nights running is filed like a regression (default 3). */
    flakyNights?: number;
    /** More new requests than this from one night become one batched request for the night (default 4). */
    batchOver?: number;
    /**
     * w11661: the Steam lobby test between LothDesktop and BEAST that FF Factory runs after the night's report
     * (server/steamPair.ts): off (default), warn (only records when it would have started), on. Live; the owner's to set.
     */
    steamPair?: 'off' | 'warn' | 'on';
    /**
     * The portal's nightly schedule (w864; docs/intake.md, "The nightly run"): every day at `time` in `tz` it files a
     * request to run the lab on `machine`, for `person` (a user id; they hear when a night is missing or broken). No
     * report within `reportWithinHours` of the fire is the alarm. Default off, 03:00 America/New_York, lothdesktop, 5.
     */
    run?: { enabled?: boolean; time?: string; tz?: string; machine?: string; person?: string; reportWithinHours?: number };
    /**
     * The nightly merge review (w905; docs/intake.md, "The nightly merge review"): the Nightly Regression Sentry as a
     * job timer. Every day at `time` in `tz` it files a request for `person` to review the merges to master on `machine`;
     * the worker's verifier and test-writer jobs are filed as the Sentry's were. Default off, 06:00 America/New_York,
     * lothdesktop.
     */
    review?: { enabled?: boolean; time?: string; tz?: string; machine?: string; person?: string };
  };
  /**
   * The people who decide (user ids, e.g. ["ben", "lothsahn"]): they approve or decline what needs a human and answer
   * design questions; nobody else can. Default: the owner.
   */
  reviewers?: string[];
  /** How far back finished requests count as duplicates (days, default 14). */
  lookbackDays?: number;
}

/** A portal's project (config `project`, docs/project.md): the seam between FF Factory's core and the job it runs. */
export interface ProjectConfig {
  /** The project's name in the briefs ("Final Factory"). */
  name: string;
  /** One phrase after the name in the orchestrators' first line. */
  description: string;
  /** Whether workers' sandboxes have a Unity editor (the worker brief's "Unity" section). Default true. */
  unity: boolean;
  /** Whether the Discord, FFBox and Max rules belong in the worker brief. Default true. */
  community: boolean;
  /**
   * How workers land finished work: "pull-request" (Final Factory's: a PR into the trunk, merged on green CI) or
   * "local" (no pull requests and no CI; the deployment brief says how work lands, e.g. a person approves it).
   */
  integration: 'pull-request' | 'local';
  /** Markdown that replaces the orchestrators' "what there is" list (sandboxes, machines, FFBox...). Optional. */
  worldBriefFile?: string;
  /** Markdown appended to both orchestrators' briefs as "This deployment". Optional. */
  orchestratorBriefFile?: string;
  /** Markdown appended to every worker's brief as "This deployment", before Reporting. Optional. */
  workerBriefFile?: string;
  /** The orchestrator page's empty-state heading (default "What should the factory work on?"). Optional. */
  heading?: string;
  /**
   * The orchestrator page's suggestion chips, at most 6. Optional: without them Final Factory keeps its own and every
   * other project gets neutral ones (w8938, shared/projectHome.ts).
   */
  suggestions?: string[];
  /** The standing job the Timers dialog gives as its example, e.g. "check the nightly export every morning at 7". Optional, defaulted like the chips. */
  timerExample?: string;
}

export const PROJECT_DEFAULTS: ProjectConfig = {
  name: 'Final Factory',
  description: 'a Unity 6 DOTS space automation game with deterministic lockstep multiplayer',
  unity: true,
  community: true,
  integration: 'pull-request',
};

/** This portal's project with the defaults filled in. */
export function projectOf(cfg: Partial<Pick<Config, 'project' | 'cellMode'>>): ProjectConfig {
  // w8946: non-Final-Factory cells default community to false unless explicitly set true in config.json.
  const communityDefault = cfg.cellMode && cfg.cellMode.project !== 'final-factory' ? false : PROJECT_DEFAULTS.community;
  return { ...PROJECT_DEFAULTS, community: communityDefault, ...cfg.project };
}

/** w17: whether this portal's privacy guards are on (config privacyGuards; by default every factory but Final Factory). */
export function privacyGuardsOn(cfg: Partial<Pick<Config, 'project' | 'privacyGuards'>>): boolean {
  return cfg.privacyGuards ?? projectOf(cfg).name !== PROJECT_DEFAULTS.name;
}

/**
 * The shared product's name (w15, Ben, 2026-11-14: "Ryding Factory"), on every install's pages, Final Factory's included
 * since w9003 (Ben: "change the name of the main thing so its not FF factory but Ryding factory, its confusing with Final
 * Factory cell"). Another install's title reads "Ryding Factory for Lens Scout" (docs/project.md).
 */
export const PRODUCT_NAME = 'Ryding Factory';
/**
 * The product's old name, "FF Factory": still in agents' briefs and tool texts, which Final Factory's install keeps as
 * they are and every other install reads with "Ryding Factory" in its place (branded). No page shows it since w9003.
 */
export const FINAL_FACTORY_PRODUCT_NAME = 'FF Factory';

/** The product's name on this install's pages: "Ryding Factory" on every one (w9003; "FF Factory" before on Final Factory's). */
export function productName(_cfg: Partial<Pick<Config, 'project'>>): string {
  return PRODUCT_NAME;
}

/** Whether this install is Final Factory's own (the default project), not another project's portal. */
export function isFinalFactoryInstall(cfg: Partial<Pick<Config, 'project'>>): boolean {
  return projectOf(cfg).name === PROJECT_DEFAULTS.name;
}

/** The install's name as a title: "Ryding Factory" on Final Factory's (the hub), else "Ryding Factory for <project>". */
export function brandName(cfg: Partial<Pick<Config, 'project'>>): string {
  return isFinalFactoryInstall(cfg) ? PRODUCT_NAME : `${PRODUCT_NAME} for ${projectOf(cfg).name}`;
}

/**
 * Text for people and agents with the product's name of this install (w15): Final Factory's unchanged, any other's with
 * "FF Factory" read as "Ryding Factory". Only for text an agent or a person reads, never for a marker code matches
 * (the "[FF Factory] PAUSE:" notice, machinePause.ts) or an identifier.
 */
export function branded(text: string, cfg: Partial<Pick<Config, 'project'>>): string {
  return isFinalFactoryInstall(cfg) ? text : text.replaceAll(FINAL_FACTORY_PRODUCT_NAME, PRODUCT_NAME);
}

/** What the web app shows of the project (AppState.config.project). */
export function projectView(cfg: Partial<Pick<Config, 'project'>>): ProjectView {
  const p = projectOf(cfg);
  return {
    name: p.name,
    custom: p.name !== PROJECT_DEFAULTS.name,
    product: productName(cfg),
    community: p.community,
    ...(p.heading ? { heading: p.heading } : {}),
    ...(p.suggestions?.length ? { suggestions: p.suggestions } : {}),
    ...(p.timerExample ? { timerExample: p.timerExample } : {}),
  };
}

const briefWarned = new Set<string>();
/** The text of one of the project's brief files ("" when none is set or it cannot be read; a bad file is logged once). */
export function projectBrief(cfg: Partial<Pick<Config, 'project'>>, which: 'worldBriefFile' | 'orchestratorBriefFile' | 'workerBriefFile'): string {
  const rel = projectOf(cfg)[which];
  if (!rel) return '';
  const file = path.resolve(ROOT, rel);
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    if (!briefWarned.has(file)) {
      briefWarned.add(file);
      console.warn(`[config] project.${which} ${file} cannot be read: ${(e as Error).message}`);
    }
    return '';
  }
}

/** Checks config `project` (loadConfig). */
export function checkProjectConfig(cfg: Partial<Pick<Config, 'project'>>): void {
  const p = cfg.project;
  if (p === undefined) return;
  if (typeof p !== 'object' || p === null || Array.isArray(p)) throw new Error('config project is an object, e.g. { "name": "Ken Martin Audiology", "unity": false }');
  for (const key of ['name', 'description', 'worldBriefFile', 'orchestratorBriefFile', 'workerBriefFile', 'heading', 'timerExample'] as const) {
    if (p[key] !== undefined && (typeof p[key] !== 'string' || !p[key]!.trim())) throw new Error(`config project.${key} is a non-empty string`);
  }
  for (const key of ['unity', 'community'] as const) {
    if (p[key] !== undefined && typeof p[key] !== 'boolean') throw new Error(`config project.${key} is true or false`);
  }
  if (p.integration !== undefined && p.integration !== 'pull-request' && p.integration !== 'local') throw new Error('config project.integration is "pull-request" or "local"');
  if (p.suggestions !== undefined && (!Array.isArray(p.suggestions) || p.suggestions.length > 6 || p.suggestions.some((s) => typeof s !== 'string' || !s.trim()))) {
    throw new Error('config project.suggestions is a list of at most 6 non-empty strings');
  }
}

export interface Config {
  port: number;
  /**
   * The address the portal listens on. Default 127.0.0.1 (w5538, security audit finding 30): Tailscale serve and Funnel, the machines
   * and FFBox all reach the portal through a proxy on this machine, so loopback is enough, and a default of 0.0.0.0 would serve the
   * dashboard over plain HTTP to a whole LAN. Set it only for a reason: the portal VM sets "0.0.0.0" because the VM host's health
   * check calls the VM's own address (its firewall admits only that one source). docs/portal-bind-address.md.
   */
  host: string;
  /**
   * Trust X-Forwarded-For/-Proto from a reverse proxy on this machine (Tailscale serve/funnel,
   * Cloudflare tunnel) for rate limiting and Secure cookies. Only loopback peers are believed.
   */
  trustProxy: boolean;
  /**
   * Device approval (docs/identity.md, "Device approval"): "members", a member's login from a browser no owner approved for
   * them waits for an owner's approval in the portal; "off" (the default), a right password is enough.
   */
  deviceApproval?: 'off' | 'members';
  /**
   * New-device approval for owner logins (w5524, docs/identity.md "Owner device approval"): "advisory" (the default, unset),
   * an owner's login from outside the tailnet on a browser no owner approved is let in but logged as one enforce would hold;
   * "enforce", it waits for an owner's approval (w7465); "off", a right password is enough. Tailnet logins are never held.
   */
  ownerDeviceApproval?: 'off' | 'advisory' | 'enforce';
  /**
   * The daemon link (/machine) from the tailnet only (w5575, server/machineLinkGate.ts): "enforce" (unset) refuses it,
   * "warn" logs what would be refused and lets it in, "off" skips the check (the recovery switch, docs/machines.md).
   */
  machineLinkTailnet?: 'off' | 'warn' | 'enforce';
  /**
   * w8913 (docs/multi-project.md §4.2, §4.8): this portal is a project's cell behind the hub. Every request must come
   * from the hub, signed with the secret in secretFile; its own logins, passwords, API keys and device approval are off,
   * and so is every service that belongs to the host (the ops worker, deploys, FFBox, Max, the intake, the watchdogs).
   * hubPeer: "loopback" for a cell on the hub's machine, else the hub's tailnet address (loopback is then refused).
   * Unset (every portal today): nothing changes.
   */
  cellMode?: CellModeConfig;
  /**
   * The portal VM's agents (orchestrators, the dispatcher, the bug-thread judge) as their own OS account (w5598,
   * server/agentAccount.ts, docs/vault.md "In the VM"): "on" starts them through fff-agent.socket as fff-agent, "warn"
   * (unset) starts them as the portal's own account and only checks the socket, "off" as before (the recovery switch).
   * Read live; the VM's switch file (fffctl agents) wins over it. Only where the VM's unit names the socket.
   */
  agentAccount?: 'off' | 'warn' | 'on';
  /**
   * w5950 (server/movedAwayEnforce.ts): a worker whose work moved to another computer (SessionInfo.movedAway) that its
   * daemon still runs at its hello, or that a resume after its drop would wake. "warn" (unset) journals and reports it
   * (w5942); "on" stops it (its sandbox's work saved to a side branch) or skips its resume, and tells its new worker, only
   * when a started new worker holds each of its requests; "off" skips the check (the recovery switch). Read live.
   */
  movedAwayWorkers?: 'off' | 'warn' | 'on';
  /**
   * w11569 (server/cardReview.ts, docs/orchestrators.md "Every card is reviewed first"): whether this project's own
   * orchestrator reviews each question card before its person sees it. "on" holds the card until the review; "log" shows it
   * as before and records what the review would have done; "off" reviews nothing (the recovery switch). Unset is the code
   * default (shared/cardReview.ts CARD_REVIEW_DEFAULT), so a new project has it too. Read live.
   */
  cardReview?: 'off' | 'log' | 'on';
  /**
   * w6998 (server/moveRescue.ts): the move rescue of a worker whose request moves off its computer, by that computer:
   * { default?, machines?: { <id>: mode } } of "off" (the recovery switch), "warn" (its daemon reads the worker's checkouts
   * and temp folder, and the new worker's handover says what is there) or "on" (it also pushes what is not on origin to
   * rescue branches and publishes the temp folder's files). Unset: lothdesktop "warn", the rest "off". Read live.
   */
  moveRescue?: MoveRescueConfig;
  /**
   * w7100 (server/checkoutPin.ts): what a checkout pin's warning does in a daemon's save or ffu slot rescue, by machine:
   * { default?, machines?: { <id>: mode } } of "warn" (said, and the save or rescue goes on: the recovery switch) or "enforce"
   * (refused, the work left where it is). Unset: lothdesktop "enforce", the rest "warn". Pushed with the clean-up config.
   */
  checkoutPin?: CheckoutPinConfig;
  /** w7722: the portal's ssh key audit (server/machineSsh.ts PortalSshConfig). */
  portalSsh?: PortalSshConfig;
  /**
   * w6768 (Agents.resumeLost): a request whose worker's own check-in came due with nothing to deliver it (WorkItem.lostCheckIn).
   * "on" (unset) resumes it elsewhere with the check-in's note: a worker on a computer away past the grace moves as a stopped
   * worker's work does (w2544), a worker that is gone is replaced by a fresh worker where the work fits; "warn" only shows it
   * Stalled and tells the dispatcher once (the recovery switch). Read live.
   */
  lostCheckIns?: 'warn' | 'on';
  /**
   * w6993 (PlaceAgain.lightSweep): whether a light agent folder's worker that already left it (placeReleased: an earlier
   * folder of the same id was deleted under it, or it moved on; a worker placed in a folder has it cleared) still keeps the
   * folder from being deleted. "warn" (unset) keeps today's rule (every worker ever recorded under the folder's id stopped
   * with its work over) and journals once per folder the ones the new rule would delete, with the left workers that hold
   * them; "on" deletes those (the daemon still refuses a folder with unpushed work, and a left worker that is live, not
   * stopped, asking, or has a check-in or queued message ahead still holds it); "off" is today's rule without the journal
   * line (the recovery switch). Read live.
   */
  lightSweepLeft?: 'off' | 'warn' | 'on';
  /**
   * w10750 (server/ciQueue.ts, server/ciQueueWatch.ts): conflict-aware CI queue handling for held-back PRs:
   * "on" (unset) enables both early conflict detection while waiting and file-overlap concurrency avoidance at admission;
   * "early" enables early conflict detection only; "off" disables both (the recovery switch). Read live.
   */
  ciQueueConflicts?: 'off' | 'early' | 'on';
  /**
   * w10758 (server/ciQueue.ts, server/ciQueueWatch.ts, server/blockerWatch.ts): anti-death-spiral backlog scaling:
   * "on" (unset) skips polling held-back PRs in BlockerWatch (O(1) API), merges active PRs immediately on green,
   * prioritizes queued rechecks over fresh normal PRs, and backfills admission conflicts;
   * "poll-only" skips held-back polling only; "off" disables all w10758 behaviour at once. Read live.
   */
  ciQueueScale?: 'off' | 'poll-only' | 'on';
  /**
   * w10758 (server/ciQueue.ts, server/ciQueueWatch.ts): "on" (unset) puts a held-back pull request that passed its gate
   * before, with only the trunk merged in since, ahead of first gates of its priority, and gives those held back one place
   * once frantic runs and rechecks together have had them all for 30 to 45 min; "off" puts back the order before it. Read live.
   */
  ciOnceGreenFirst?: 'off' | 'on';
  /**
   * w10758 (server/ciMetricsDaily.ts): alert lothsahn's FF Factory chat when gates per merged PR rises while the FFU
   * PR backlog grows ("on" unset = enabled; "off" = disabled at once). Read live.
   */
  ciDeathSpiralAlert?: 'off' | 'on';
  /**
   * w10758 (server/ciQueueWatch.ts): limit early conflict checks to the front N held-back PRs ("off" unset = uncapped,
   * preserving w10750's full sweep; "on" = front 5 PRs; integer 1..50 = that front window size). Read live.
   */
  ciEarlyConflictFront?: 'off' | 'on' | number;
  /**
   * w10758 (server/freshBeforeMerge.ts, server/blockerWatch.ts): cap on automatic pre-merge freshness rechecks per
   * (request, PR) (integer 0..5; unset = 2; 0 disables automatic freshness rechecks at once). Read live.
   */
  ciFreshRecheckMax?: number;
  /**
   * w11479 (server/clashCheck.ts, machine/clashGate.ts): before an ffu merge, a type changed on one side and used in the
   * other side's new code costs one more gate run (unset = "on"; "off" turns it off at once on both routes). Read live.
   */
  ciClashCheck?: 'off' | 'on';
  /** w11793: functional changes to a game wait for a reviewer, per repository: off, warn (logged only) or on, and which kinds are exempt (server/gameReview.ts; docs/game-review.md). Absent: the default in server/repoCi.ts. */
  gameReview?: import('./gameReview.ts').GameReviewConfig;
  /**
   * w11697 (server/staleFiles.ts, machine/clashGate.ts): before an ffu merge, a trunk that took 3 or more merges since the
   * green gate and changed 2 or more of the pull request's own source files costs one more gate run (unset = "on"; "off"
   * turns it off at once on both routes). Read live.
   */
  ciStaleFilesCheck?: 'off' | 'on';
  /**
   * w10659 (server/lightCap.ts, PlaceAgain.lightRetire): the limit on light agent folders per computer. Unset is on
   * everywhere, each computer's limit its agent limit (agentCap). `machines` gives a computer its own
   * mode or its own limit; "warn" journals what would be retired, "off" is the way back. Read live.
   */
  lightFolderCap?: LightFolderCapConfig;
  /**
   * w10896 (server/folderSaves.ts): "on" (unset) files a request to save or drop what a finished worker's light folder holds
   * unsaved. "warn" keeps such folders and only reports what it would file; "off" is the way back: no request, and files outside
   * a repository do not keep a folder. Read live.
   */
  folderSaves?: 'off' | 'warn' | 'on';
  /**
   * w11377 (server/looseAttachments.ts): "warn" (unset) logs when a finished worker's light folder holds loose files whose
   * bytes are already in the portal's AttachmentStore without deleting; "on" treats them as saved (daemon re-hashes before
   * rename, portal touches the matched attachment records); "off" disables it at once (the way back). Read live.
   */
  looseAttachments?: 'off' | 'warn' | 'on';
  /**
   * w6050 (server/tmpWriteFence.ts): a worker's shell write into /tmp, /var/tmp, /private/tmp, /var/folders or a Windows
   * system temp folder outside its own folders. "on" (unset) refuses it in the PreToolUse guard; "warn" only notes it after
   * it ran (the w6008 stage: the recovery switch). Read when a worker's process starts, so a change reaches each worker at its
   * next turn.
   */
  tmpWriteFence?: 'warn' | 'on';
  /**
   * w5920 (server/ffuSlotBuildGuard.ts): a worker that holds no ffu slot runs cargo build, test, check, clippy, run, bench or
   * nextest on ffu outside `<root>/ffu-sandboxes`, or points an ffu target into its temp folder. "on" (unset) refuses it in
   * the PreToolUse guard and tells it to wait for a slot; "warn" only notes it after it ran (the w5885 stage: the recovery
   * switch). Read when a worker's process starts, so a change reaches each worker at its next turn.
   */
  ffuSlotFence?: 'warn' | 'on';
  /**
   * w11665 (server/failClosed.ts): a call whose guard hit an error of its own. "on" (unset) refuses it; "warn" lets it
   * through with a log line, the recovery switch for a broken guard. A refusal the guard gives stays one either way. Read
   * when a worker's process starts, so a change reaches each worker at its next turn; orchestrators and the operations
   * worker hear it at their next call (w11670).
   */
  guardErrors?: 'warn' | 'on';
  /**
   * w11747 (server/sessionTools.ts): what a worker or a standing agent loads beside FF Factory's own tools. "task" (unset):
   * ff-discord, ff-speckit and the claude.ai connectors only for work that names them, no MCP server FF Factory or the
   * repository did not name. "all" is the way back: everything its home has enabled. Read when a process starts.
   */
  sessionTools?: 'task' | 'all';
  /**
   * w8067 (server/junctionRmWarn.ts): a Windows worker's Bash `rm -r` of a folder that holds a junction or other link (Git Bash's
   * rm deletes through a junction into its target). "on" (unset) refuses it in the PreToolUse guard and names
   * `cmd //c rd //s //q "..."`; "warn" only warns and lets it run (the w6266 stage: the recovery switch). Read when a worker's
   * process starts, so a change reaches each worker at its next turn.
   */
  junctionRmFence?: 'warn' | 'on';
  /**
   * w11622 (docs/ops-worker.md "Read-only diagnosis jobs"): "on" (unset) holds a `diagnose: true` job of the ops worker to
   * reading: its commands to machines are checked and run where deletes and writes fail. "off" leaves only its instructions.
   * Read before each of its commands, so a change applies at the next one.
   */
  opsReadOnlyGuard?: 'on' | 'off';
  /**
   * The address machines (docs/machines.md) reach this portal at, e.g. the Tailscale Funnel URL
   * "https://<host>.<tailnet>.ts.net". Optional: add_machine can be given it instead.
   */
  publicUrl?: string;
  /**
   * Optional LAN-only HTTPS address for the portal (w9237 / w9248), e.g. "https://192.168.51.10:18790".
   * Offered by the offline/reconnecting banner when the Tailscale/public address cannot connect.
   */
  lanUrl?: string;
  /**
   * The name of the person who runs this portal. Agents' prompts call them "the user"; with a name set,
   * each prompt adds one line saying who that is (ownerLine), so agents can address them by name.
   */
  ownerName?: string;
  /**
   * The Steam build account the urgent release lane uploads as (w5640): steam_upload's install writes it into a computer's
   * `<root>/steam/config.json` (release.steam.account). A setting, never a name in code (lothsahn, w1639: "It should not be
   * hardcoded in the code"); its password stays in the vault (FFSTEAM_PASSWORD, docs/steam-upload.md).
   */
  steamBuildAccount?: string;
  /**
   * How often the Claude plan usage of every account is polled, in minutes (docs/accounts.md): this host's token,
   * login and people's own tokens, and each machine daemon's login. Default 15. The usage endpoint rate-limits.
   */
  usagePollMinutes: number;
  /**
   * w9491 (ben: "make sure that this portal cannot use more than 80% of my weekly google usage so i have 20% for my personal
   * use"): the share of each Antigravity sign-in's weekly Gemini quota the portal may use (weeklyPercent, default 80; 100 or
   * more: off), the age after which an unread meter counts as over it (staleMinutes, default 60), and the sign-ins it applies
   * to (signIns, vault entry names; absent: every one). server/agyCap.ts; docs/agy-runtime.md "The weekly cap".
   */
  agyCap?: import('./agyCap.ts').AgyCapConfig;
  /**
   * Filing caps of the work ledger's automated sources (docs/orchestrators.md): requests an hour and a day per
   * requester, default 10 and 40 each. People filing through their own orchestrator are never capped.
   */
  workLimits?: Partial<Record<'standing' | 'intake', Partial<{ perHour: number; perDay: number }>>>;
  /**
   * The game repo's red master batches (w1180; docs/intake.md, "Master batch reds"): the portal reads the `master-batch.yml`
   * runs of `repo` every 3 minutes and hands a red one back to the culprit PR's request as an urgent revert request.
   * `enabled` defaults to true (an off switch needs no restart), `autoApprove` to { enabled: true, maxPerDay: 10 }, `repo` to
   * Final-Factory/FinalFactory and `workflow` to master-batch.yml.
   */
  /**
   * The live view (w1398, docs/live-view.md): a sandbox game streamed beside its agent's chat. Off unless enabled is true.
   * idleCloseMinutes (w1746): a view idle this long (no turn, job, check-in or viewer) has its sandbox's editor closed; default 15, 0 never.
   */
  live?: { enabled?: boolean; idleCloseMinutes?: number };
  /**
   * Timed work (w2048, server/timedAsk.ts unavailableWait): how long a computer that should take a timed leg or holds a timed
   * run's baseline may be offline before the leg or run stops waiting for it, in whole minutes, when the fleet is idle
   * (default 5) and when it is busy (default 60); between, it grows with the load.
   */
  timing?: { unavailableIdleMinutes?: number; unavailableBusyMinutes?: number };
  /**
   * w8946 (docs/multi-project.md §8.1 H4): hub-level switches for running Final Factory in its own project cell
   * (`/p/final-factory/`) while the hub at `/` is portal-only. All default false (legacy pre-cutover behavior).
   */
  hub?: {
    finalFactoryCell?: boolean;
    forwardLegacyFinalFactory?: boolean;
    forwardUnboundMcp?: boolean;
  };
  masterBatch?: { enabled?: boolean; autoApprove?: { enabled?: boolean; maxPerDay?: number }; repo?: string; workflow?: string; branches?: string[] };
  /** ffu's post-merge revert verdicts, handed to the reverted PR's request (w4930, server/ffuPostMerge.ts): on, Final-Factory/ffu, ci.yml by default; culpritWorkflow, ffu's culprit.yml (w8162), is read beside it. */
  ffuPostMerge?: { enabled?: boolean; repo?: string; workflow?: string; culpritWorkflow?: string };
  /**
   * The per-test history (w4922, server/testHistory.ts, docs/test-history.md): CI's test artifacts of repo
   * (Final-Factory/FinalFactory) and, since w7904, ffu's `ffu-test-results-*` artifacts of Final-Factory/ffu (ffuRepo '' reads
   * none; any other value reads Final-Factory/ffu) are read every 5 minutes, back to backfillDays (21, at most 90). On unless enabled is false.
   */
  testHistory?: { enabled?: boolean; repo?: string; ffuRepo?: string; backfillDays?: number };
  /**
   * The daily merge-gate tuning (w4928, server/gateTuning.ts, docs/gate-tuning.md), from the per-test history: on unless
   * enabled is false, due from hourUtc (9) each day; its one request a day for the tests the gate missed is auto-approved
   * unless autoApprove.enabled is false (maxPerDay 1, at most 10).
   */
  gateTuning?: { enabled?: boolean; hourUtc?: number; autoApprove?: { enabled?: boolean; maxPerDay?: number } };
  /**
   * The automatic portal deploy (w1634, server/autoDeploy.ts, docs/ops-worker.md "Automatic deploys"): a new commit on this
   * app's main with green CI is deployed by itself once main has been quiet for quietMinutes (15) or the first undeployed
   * commit has waited maxWaitMinutes (60). On unless enabled is false (set_app_config autoDeploy.enabled); only on the
   * portal VM (systemd). drainMinutes (30, at most 60): how long the deploy's drain waits for busy turns. repo (owner/name)
   * and branch (main): default this checkout's origin and main.
   */
  autoDeploy?: { enabled?: boolean; quietMinutes?: number; urgentQuietMinutes?: number; maxWaitMinutes?: number; drainMinutes?: number; repo?: string; branch?: string };
  /**
   * Automatic `@anthropic-ai/claude-agent-sdk` updater (w10137, server/claudeSdkUpdater.ts): checks npm periodically
   * (default every 6 hours), smoke-tests candidates in an isolated staging directory before touching `main`, skips
   * known-bad versions, and files an update request when a newer version passes smoke. On unless `enabled` is false.
   */
  claudeSdkAutoUpdate?: { enabled?: boolean; checkHours?: number };
  /**
   * Repos whose history is public, and the identity agents commit to them with. The guard refuses a push
   * to one of `repos` (default: this app's own origin) when a commit in it has an author or committer
   * email that is neither a GitHub noreply address nor `email`. Example:
   * { "name": "Your Name", "email": "12345+you@users.noreply.github.com" }.
   */
  publicGitIdentity?: { name?: string; email?: string; repos?: string[] };
  /**
   * The outside watchdog (docs/self-recovery.md): a machine's daemon checks this host every minute and alerts
   * the user's phone through ntfy. `machine` (default "m5", else the first machine), `healthUrl` (default
   * <publicUrl>/api/health), `host` to ping (default the health URL's host), `ntfyServer` (default ntfy.sh).
   * `enabled: false` turns it off. The ntfy topic is made once, in <dataDir>/outside-watch.json.
   */
  outsideWatch?: { enabled?: boolean; machine?: string; healthUrl?: string; host?: string; ntfyServer?: string };
  /**
   * Machines (docs/machines.md, docs/accounts.md). Every machine's runs take their Claude token from the vault, from the
   * pool of the person the work is for (docs/vault.md section 4; w1078: useHostClaudeEnv and claudeFromVault are gone).
   */
  machines?: {
    /**
     * Per-person GitHub tokens (docs/vault.md section 13, w868; default false): a machine's runs get their person's vault
     * GitHub entry as GH_TOKEN (and the daemon's pushes for them use it); the machine id "portal" is the portal's own gh
     * reads for a request. Off: GitHub entries are given to nobody and every caller keeps its own gh login. true, false,
     * or per machine with "*" for the rest: { "*": true, "beast": false }.
     */
    githubFromVault?: boolean | Record<string, boolean>;
    /**
     * Only vault GitHub tokens (w11633, docs/vault.md section 13.9; default false): what happens where a GitHub call has no
     * usable vault token. false: the computer's own gh login answers, and the log says once per use that this rule would have
     * refused it ("log only, w11633"). true: the call is refused with a plain message. Same shape as githubFromVault, the
     * machine id "portal" for the portal's own calls.
     */
    githubVaultOnly?: boolean | Record<string, boolean>;
    /**
     * Each machine daemon's own clean-up (docs/self-recovery.md): a pass every `everyMinutes` (default 60) and
     * sooner below `softFreeGB` (default 20, w1951). A number for every machine, or per machine with "*" for the rest.
     */
    cleanup?: {
      everyMinutes?: number | Record<string, number>;
      softFreeGB?: number | Record<string, number>;
      /** The stale build and run output rules on every machine (server/staleOutput.ts, w459); absent: their defaults (on). */
      staleOutput?: Partial<StaleOutputSettings>;
      /**
       * w11648 (machine/steadySlotTrim.ts): on a computer with steady_ffu, the old build output inside a released ffu slot's
       * target goes when the disk is low or refused a take, also with staleOutput in dry-run, and all of one such target
       * while FFU work waits and only that makes room for a build. "off" stops both. Absent: on.
       */
      steadySlotTrim?: 'on' | 'off' | Record<string, 'on' | 'off'>;
      /**
       * w11762 (server/rebuildableCaches.ts): caches that are built or downloaded again by themselves and hold nobody's work go
       * while the disk is low, also with staleOutput in dry-run or off. "warn" only says them, "off" leaves them to
       * staleOutput. Absent: on.
       */
      rebuildableCaches?: RebuildableCachesMode | Record<string, RebuildableCachesMode>;
    };
    /**
     * Backlog step 2 (docs/beast-machine.md), off by default: a portal restart or update leaves the agents daemons run
     * running (no drain, no stop), and a daemon from another commit that speaks this portal's protocol still takes new
     * agents (it is redeployed once idle, as before). Turn it on once the host's own daemon has proven itself.
     * In a project's portal (cellMode) it is on unless set to false (w11567).
     */
    keepAgentsOnRestart?: boolean;
    /**
     * The activity pause on a Windows machine (w1574, docs/machines.md "Pausing a machine"): a person's key or click pauses
     * its work until `idleMinutes` (default 90) pass without one. Off unless turned on (lothsahn: "We want it off on all of
     * the workers currently"). true, false, or per machine with "*" for the rest: { "*": false, "newpc": true }. The
     * tray's "Pause when someone uses this PC" writes its machine's entry.
     */
    activityPause?: {
      enabled?: boolean | Record<string, boolean>;
      idleMinutes?: number | Record<string, number>;
    };
    /**
     * A person playing Final Factory on a machine (w1894, docs/unity-lifecycle.md "A person's game"): its daemon tells their
     * game from the agents' players, and while it runs (and `graceMinutes` after, default 10) the agents' editors close,
     * their players quit, their builds drop to idle priority and the portal places nothing there. `enabled` defaults to
     * PERSON_PLAY_DEFAULTS (LothDesktop, lothsahn's PC); `who` names the person in the messages (default there: lothsahn).
     * Each a value for every machine or { "<machine id>": …, "*": … }.
     */
    personPlay?: {
      enabled?: boolean | Record<string, boolean>;
      graceMinutes?: number | Record<string, number>;
      who?: string | Record<string, string>;
    };
    /**
     * After a portal deploy has verified, FF Factory runs the worker installer's update on every worker root machine
     * itself (server/machineRollout.ts, w887). On unless this is false: the kill switch, for when a machine must stay
     * on its commit.
     */
    autoUpdateAfterDeploy?: boolean;
    /**
     * The same rollout also publishes the latest agent tools (final-factory-agents' plugins, `registerAgents.sh`) on every
     * worker root machine (server/agentTools.ts, w1476). On unless this is false.
     */
    publishAgentToolsAfterDeploy?: boolean;
    /**
     * Canary machine updated and Claude smoke-checked first in every rollout (w10137, default `'lothdesktop'`). If the
     * canary fails its update or smoke check, it is rolled back automatically and the rest of the rollout halts.
     */
    rolloutCanary?: string;
  };
  /**
   * Which vault token THIS host's agents run on, per role (docs/accounts.md): the orchestrators on their person's pool
   * ("vault", the only value), the dispatcher on one named token ("vault:<entry name>"), on one person's pool ("pool:<login>",
   * w5891) or, unset, the system payer's pool.
   * Only the orchestrators and the dispatcher run here (w510); workers and standing agents run on machines, on the pool of
   * the person their work is for. Nothing falls back to another credential (w1078).
   */
  claudeAccounts?: Partial<Record<HostRole, ClaudeAccount>>;
  /**
   * Whether each role's agents get the claude.ai connectors of the Claude account they run on (w516): Gmail, Google
   * Drive, Google Calendar, Claude Docs and any other connected on claude.ai, which Claude Code loads by itself on a
   * claude.ai login. Default: off for `orchestrator` (people's own) and `dispatcher`, on for `workers` and `standing`
   * (claudeAiConnectorsFor). For those two on means only for work that names one (w11747, server/sessionTools.ts); `false`
   * keeps them out of all of it. A `claude setup-token` token never loads them. Off: Claude Code's `disableClaudeAiConnectors` setting for an orchestrator, its
   * ENABLE_CLAUDEAI_MCP_SERVERS=false for any other process. docs/accounts.md, "claude.ai connectors".
   */
  claudeAiConnectors?: Partial<Record<ConnectorRole, boolean>>;
  /**
   * Which agent runtime each role's sessions run on (w8912): `claude` (Claude Code, the default) or `agy` (Google's
   * Antigravity CLI over ACP, signed in with a person's Google account from the vault: server/agyQuery.ts). One value for
   * every role, or an object of role → value (orchestrator, dispatcher, ops, workers, standing). docs/agy-runtime.md.
   */
  agentProvider?: AgentProvider | Partial<Record<ProviderRole, AgentProvider>>;
  /**
   * The token vault (docs/vault.md, w512): `keyFile`, the file holding its key (32 bytes, base64), outside the data folder.
   * In the VM the systemd credential fff-vault-key wins (deploy/vm/guest/units/fff-portal.service). The vault itself is
   * data/vault.json.
   */
  vault?: {
    keyFile?: string;
    /**
     * Whose vault tokens work nobody asked for by name runs on (w512, lothsahn 2026-10-06), by where it came from: intake
     * (Discord, FFBox reports, releases), ffbox (FFBox-filed work naming no operator), nightly (the nightly lab's reports,
     * the nightly regression sentry and its delegations). Portal user ids; defaults in server/vault.ts UNATTRIBUTED_DEFAULTS.
     */
    unattributed?: Partial<Record<'intake' | 'ffbox' | 'nightly', string>>;
    /**
     * The repositories every GitHub token must reach (w904, docs/vault.md section 13.2), "owner/name"; default
     * shared/githubRequirements.ts GITHUB_REQUIRED_REPOS. A token missing one gets a dashboard banner.
     */
    githubRepos?: string[];
    /**
     * The Claude token pool's limits (w739, docs/vault.md section 4), one system-wide set that anyone can change with
     * set_app_config: sessionHoldPercent (80), onePerWeeklyPercent (95), retireWeeklyPercent (99), reservePerDayPercent
     * (5: the dispatcher's token keeps this per day left until its weekly reset), reserveSessionPercent (20) and
     * dispatcherStopPercent (95: either meter of the dispatcher's token at or above it stops its workers, w1109),
     * nearResetHours (12: the near-reset caps' window before a token's weekly reset, 0 off, w1539), nearResetFloorTokens (1),
     * and resetOffsetHours (24: the weighted score's soft offset off the hours to a weekly reset, 0 off, w1659, restored w9194).
     * weeklyCapPercent (w2785): a token's own weekly cap by vault entry name ({ "vault-ben-3": 90 }), docs/vault.md section 4.
     */
    pool?: PoolConfig;
  };
  /**
   * Providers (docs/ffbox-integration.md): FFBox, whose connector dials out to /provider. `enabled` (default
   * false) lets it connect; `tokenSha256File` is the file in the secrets folder holding the SHA-256 of its connector token
   * (ffpv1_…), set with `node server/providerToken.ts` or set_app_config providers.ffbox.token; the token itself is never
   * kept, and the hash is never in config.json (w1078, lothsahn: "migrate providers.ffbox { enabled, tokenSha256 } to a file
   * in the secrets folder and have the config reference the filename").
   */
  providers?: {
    ffbox?: {
      enabled?: boolean;
      tokenSha256File?: string;
      /** Before w1078 the hash itself; the start moves it into tokenSha256File (server/configMigration.ts). Read only until then. */
      tokenSha256?: string;
      /**
       * Let the dispatcher hand ledger requests to FFBox (send_to_ffbox; docs/intake.md, "Ledger → FFBox"). Default
       * false; a submit also needs a connector that lists "submit" in hello.accepts.
       */
      sendWork?: boolean;
      /** Operators' ffdev turns handed to FF Factory (docs/ffbox.md, "Dev requests"); server/devRequests.ts fills the defaults. */
      devRequests?: DevRequestsConfig;
    };
  };
  /**
   * The intake (docs/intake.md): Discord #bug-reports threads, trusted people's requests to Max in #dev-chat, and
   * FFBox's diagnoses and fix branches become ledger requests. Everything is off unless switched on here. config.json
   * only, except the ffbox block and the reviewers list, which an owner can set with set_app_config intake.ffbox / intake.reviewers. Read by server/intakeRules.ts intakeSettings(), which fills the defaults.
   */
  intake?: IntakeConfig;
  /**
   * The ledger cleanup (docs/orchestrators.md, "Ledger cleanup"): every `everyHours` (default 4) it closes requests whose
   * pull requests merged or whose worker reported them delivered, resumes workers a limit or restart cut off, and stalls
   * what has gone quiet. `enabled` defaults to true. `repos`: the GitHub owner/name repos whose pull requests are linked to
   * requests (default the game repo and this app's own; an empty list links none).
   * `offlineNoticeMinutes` (w2433, default 60): a request Blocked on a machine that went offline under its worker mid-turn
   * is named to the dispatcher once that machine has been offline this long, with whether its sandbox holds unpushed work.
   */
  ledger?: { cleanup?: { enabled?: boolean; everyHours?: number; repos?: string[] }; offlineNoticeMinutes?: number };
  /**
   * Max, the Discord bot agents post as (docs/max.md). Activity needs nothing: agents' ffdiscord calls append to
   * `eventsFile` (default ~/.config/ff-factory/max-events.jsonl). The token check and inbound read the bot token
   * where it already is, the "discord" section of the ffbox config in `ffboxConfigDir` (default ~/.config/ffbox)
   * and its secrets.env. `inbound.channels`: aliases (or ids) to show read-only, default bug_reports and dev_chat;
   * `inbound.enabled: false` turns it off; `inbound.pollMinutes` (>= 2, default 5). `discordApi`: tests only (a
   * local mock; anything but discord.com or this machine is ignored).
   */
  max?: { eventsFile?: string; ffboxConfigDir?: string; inbound?: { enabled?: boolean; channels?: string[]; pollMinutes?: number }; discordApi?: string };
  /** Where state.json and transcripts live. */
  dataDir: string;
  /**
   * The data folder's disk guard (w859, server/dataGuard.ts, docs/spend.md "Data guard"): transcripts are kept with no time
   * limit (w11647); with `deleteChats` true, `retainDays` (default 7) after the last request they served closed; from `gzipAtUsedPercent` (50) of the disk used, idle ones are
   * compressed, from `pruneAtUsedPercent` (75) those past their retention are deleted, and from `alertAtUsedPercent` (90)
   * it says so when it cannot get below. `gzipIdleHours` (24), `everyMinutes` (60). `deleteChats` false (the default): it deletes nothing;
   * `movePauseDays` (14, 0: no pause): nor for that long after a project's move to its own portal. set_app_config sets
   * retainDays, pruneAtUsedPercent, deleteChats and movePauseDays from the next pass on; the others in config.json.
   */
  dataGuard?: { retainDays?: number; gzipAtUsedPercent?: number; pruneAtUsedPercent?: number; alertAtUsedPercent?: number; gzipIdleHours?: number; everyMinutes?: number; deleteChats?: boolean; movePauseDays?: number };
  /**
   * The portal holds no sandboxes of its own (w510): this is the folder a machine daemon on the portal's own host would keep
   * its sandboxes in (add_machine local takes it as its sandbox_root; the portal's dedicated VM has none), and the default parent of
   * `review.root` and `standingRoot`. Optional (default <dataDir>/sandboxes).
   */
  sandboxRoot: string;
  /**
   * Where the standing agents that ran in the portal itself before w510 kept their folders (<standingRoot>/<id>);
   * today's run on machines (docs/standing-agents.md). Default <sandboxRoot>/_agents. Must not be inside this app's
   * directory or dataDir, which the guard protects.
   */
  standingRoot: string;
  /** Config keys this file still sets that nothing reads any more (w510), named once at startup: retiredConfigKeys. */
  retiredKeys?: string[];
  /** The startup line for a defaultBase naming a retired branch, read as the trunk (w1517): retiredBaseLine. */
  retiredBase?: string;
  /** w8744: config.json still says "defaultModel": "opus", which pruneRetiredConfig rewrites to "auto". */
  retiredModel?: boolean;
  /** The startup line for a config with no "host" (w5538): hostDefaultWarning. Logged where the server listens, never by a CLI. */
  hostWarning?: string;
  repo: {
    /** Clone URL for the base repository. */
    url: string;
    /** The base clone every sandbox worktree hangs off. Created by `npm run setup`. */
    basePath: string;
    /** Optional existing local clone whose object store the base borrows (git --reference). */
    referenceRepo?: string;
    /**
     * Every how many minutes the base clone, which the orchestrators read, is fetched and moved to defaultBase
     * (server/baseRefresh.ts, w467). Default 15; 0 turns it off (the portal VM's fff-base-refresh.timer may do it), except
     * in a project's cell, which always refreshes its own clone (w11565: 0 is the default there).
     */
    refreshMinutes?: number;
  };
  /** Base ref for new sandbox branches. */
  defaultBase: string;
  /**
   * Extra volumes the host guard watches besides the data volume, e.g. "C:/" (also handed to a daemon on the portal's own host,
   * which watches its sandbox drive's host volume with it; the portal's dedicated VM runs none).
   */
  hostDiskPaths: string[];
  /** The disk guard and the sandbox drive's self-recovery (server/hostHealth.ts, docs/self-recovery.md). */
  hostGuard: HostGuardConfig;
  /**
   * What this host's own machine daemon takes for its sandbox editors (MachineManager.localExtras; the portal runs no
   * editor itself, w510): `idleStopMinutes`, an editor whose sandbox has had no agent activity for this long (and no
   * agent mid-turn) is stopped, 0 never; `mcpServer`, the MCP-for-Unity server its workers get as "UnityMCP" (Claude
   * Code registers it per project path, so a fresh worktree would otherwise have no Unity tools at all).
   */
  unity: {
    idleStopMinutes: number;
    mcpServer?: { command: string; args: string[]; env?: Record<string, string> };
  };
  /**
   * What this portal works on (docs/project.md): Final Factory by default. A portal for another job names its project
   * and points at its own brief files; the switches drop the Unity, community (Discord, FFBox, Max) and pull-request
   * parts of the agents' briefs. Unset keys keep Final Factory's briefs exactly.
   */
  project?: Partial<ProjectConfig>;
  /**
   * w17: the worker privacy guard (server/privacyGuard.ts: no whole-desktop capture, no person's own files, no remote
   * access). Absent: on for every factory but Final Factory, whose owners decide (Ben and Lothsahn). privacyGuardsOn reads
   * it. The member rule (shared/actAccess.ts) is on everywhere and does not read it.
   */
  privacyGuards?: boolean;
  /** Folders (relative to a sandbox or a machine's clone; `*` = any one folder) the Screenshots gallery lists. See server/images.ts. */
  screenshotDirs?: string[];
  /**
   * Files people attach to chat messages (docs/attachments.md): the largest one in MB (default 200) and, as this portal's own value
   * in place of `retention.days`, how many days an unused one is kept. Settable with set_app_config.
   */
  attachments?: Partial<AttachmentConfig>;
  /**
   * w11647 (docs/retention.md): large files nothing uses go after `days` (30), at most `batchMB` (250) and `batchFiles` (200) an hour,
   * oldest first. `delete` is false until a person switches it on: the rule then only lists what would go. Setting it false stops a
   * running batch at the next file. All settable with set_app_config, live.
   */
  retention?: RetentionConfig;
  /**
   * Review media workers publish with publish_review (docs/review.md): `root` (default `<sandboxRoot>/_review`), and the
   * caps `maxFileMB` (200), `maxCallMB` (500), `maxFiles` (40).
   */
  review?: Partial<ReviewConfig>;
  /**
   * Where new game-repo work goes first (w428, docs/machines.md "Placing work"): `prefer`, computers in order (machine
   * ids, or "this host"), and `avoid`, computers kept off unless nothing else has room, each with why. Set with
   * set_app_config placement.prefer / placement.avoid; null clears. `hold` (w1089): computers that take NO new work at all,
   * each with who holds it and why ("Ben testing"); set with placement.hold. `holdExcept` (w1863): per held computer, the requests
   * whose workers it still resumes and takes, set by placement.hold's `{ why, except }` form. `live` (w1600): where work that needs a Live
   * view goes first, machine ids in order; unset: beast (placement.ts DEFAULT_LIVE). Set with placement.live. `build` (w1606): where builds run first and which computers a build declared coming
   * clears, machine ids in order; unset: beast (placement.ts DEFAULT_BUILD). Set with placement.build. `minPriority` (w1643):
   * machine id to the lowest priority of work it takes (high: high and urgent only; urgent: urgent only; a computer left out takes
   * all work). Set with placement.minPriority. `spillAtPercent` (w2054): the load past which new work spills down the list
   * (placement.ts SPILL_AT_PCT, 50 when unset). Set with placement.spillAtPercent. `exclusions` (w6754): what FF Factory
   * does with a machine exclusion that cites no live reason (server/exclusionAudit.ts): warn (log it, the default), enforce
   * (drop it and re-queue) or off. Set with placement.exclusions. `openPrLimit` (w11690): repository to the open pull requests at
   * which no new request starts there, or "off"; unset: Final-Factory/ffu 25, every other repository none
   * (server/openPrLimit.ts). Set with placement.openPrLimit. `openPrAdjust` (w11769): repository to how that limit adjusts itself
   * between a floor and a ceiling; unset: Final-Factory/ffu in the log only (server/openPrAdjust.ts). Set with placement.openPrAdjust.
   * `raiseBlockers` (w11770): 'off' ends "Blockers first", where a request goes at the highest priority of what waits on it
   * (server/blockerRaises.ts); unset, it is on.
   * `grouping` (w11771): off, propose (the default) or auto: whether small related requests are grouped into one job
   * (server/requestGroups.ts). Set with placement.grouping.
   */
  placement?: { prefer?: string[]; avoid?: Record<string, string>; hold?: Record<string, string>; holdExcept?: Record<string, string[]>; live?: string[]; build?: string[]; minPriority?: Record<string, MinPriority>; spillAtPercent?: number; exclusions?: ExclusionMode; grouping?: 'off' | 'propose' | 'auto'; openPrLimit?: Record<string, number | 'off'>; openPrAdjust?: Record<string, { mode: 'on' | 'log' | 'off'; floor: number; ceiling: number }>; raiseBlockers?: 'off' };
  /** Paths no sandbox agent may write to or mention in a shell command (e.g. the live co-op checkout). */
  protectedPaths: string[];
  limits: {
    /**
     * A Unity editor is started only with at least this much free RAM (each takes ~8-12 GB). 0: no check. Handed to
     * this host's own daemon's guard (the portal runs no editor itself, w510).
     */
    minFreeRamGB: number;
  };
  models: string[];
  defaultModel: string;
  orchestrator: {
    model: string;
    effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    /** Tell the orchestrator when a worker finishes a turn or needs a permission, so it can report. */
    notifyOnWorkerEvents: boolean;
    /**
     * Where each orchestrator's own memory folder is made (docs/orchestrators.md, "Memory"): <memoryRoot>/dispatcher
     * and <memoryRoot>/person-<user id>. Default <dataDir>/orchestrator-memory, which workers cannot write. When the
     * root is a git repository of its own, the app commits what changes there and pushes it, to a private remote only
     * (server/memoryGit.ts).
     */
    memoryRoot?: string;
    /**
     * Automatic compaction (w535, server/autoCompact.ts, docs/orchestrators.md "Compacting a conversation"): an
     * orchestrator, the dispatcher included, compacts its conversation between turns once its context reaches this many
     * tokens. Default 200,000; 0 turns this trigger off. Settable live (set_app_config).
     */
    compactAtTokens?: number;
    /**
     * Automatic compaction's cost trigger (w535): a turn that cost at least this many USD, with the context at
     * 100,000 tokens or more, compacts the conversation after it. Default 1; 0 turns this trigger off.
     */
    compactAtTurnUsd?: number;
    /**
     * The quiet wait (w1538, server/autoCompact.ts): under compactHardAtTokens, a compaction that is due waits until the
     * conversation has had no turn for this many seconds; a message (a person's or the harness's) starts it again.
     * Default 120; 0 compacts at once. Settable live (set_app_config).
     */
    compactIdleSeconds?: number;
    /**
     * From this context on (tokens) the compaction runs at the turn's end with no quiet wait (w1538). Default 100,000; at
     * or under compactAtTokens, or 0, there is never a quiet wait. Settable live (set_app_config).
     */
    compactHardAtTokens?: number;
    /** Tests only (e2e/server.ts): how long after a turn's end the automatic compaction checks, ms (default 2,000, SETTLE_MS). */
    compactSettleMs?: number;
    /**
     * Deterministic dispatcher (w9223, server/autoDispatch.ts): "off", "shadow" (compute and log agreements/disagreements
     * alongside the dispatcher model) or "live" (execute routine mechanical dispatch decisions in server code and
     * suppress purely informational no-op notices from waking the model). Default "live".
     */
    autoDispatch?: 'off' | 'shadow' | 'live';
    /**
     * The loop guards (w571, server/orchestrators.ts loopGuards, docs/orchestrators.md "Loops, limits and safety"), each
     * a whole number from 1 to 100 that a person's own message starts again. Filings (request_work, update_work) a
     * person's orchestrator makes between two of their messages, default 3.
     */
    filingsPerMessage?: number;
    /**
     * w1867: per person (user id, lower case), the filings limit in turns their own orchestrator's timers started, counted
     * with the rest since they last wrote; a person not named has filingsPerMessage there too. Each 1 to 100.
     */
    timerFilingsPerMessage?: Record<string, number>;
    /**
     * w7859: per person (user id, lower case), quiet chat: true hides the routine harness turns from their own orchestrator
     * chat (shared/quietTurns.ts); the page only, the transcript keeps them. A person not named sees every turn.
     */
    quietChat?: Record<string, boolean>;
    /** Follow-ups (message_agent) to one worker between two of the person's messages, default 3. */
    followUpsPerMessage?: number;
    /** message_person messages to one person until the sender or the recipient writes to their own orchestrator, default 10. Not between the owners (w627, server/orchestrators.ts ownersPair). */
    messagesPerPerson?: number;
    /**
     * The model of the coordinators' routine turns, those no person's own message started (w1158, server/turnModel.ts,
     * docs/orchestrators.md "Which model answers a turn"). Default sonnet (the latest); "off" keeps every turn on `model`.
     * Workers never use it.
     */
    routineModel?: string | null;
    /** Minutes after a turn on `model` during which routine turns stay on `model` too (w1158), default 60: switching back and forth rewrites the conversation into each model's cache. */
    routineAfterMinutes?: number;
    /**
     * w8996 (ben, 2026-12-10: "I want Neon to be our orchestrator agent for everything"): every coordinator of this portal (each
     * person's orchestrator, the portal's own chats and the dispatcher) runs on Gemini through the Antigravity CLI: "neon"
     * (gemini-4-neon), "neon-xhigh", or a gemini-* model id. Absent or "off": on Claude (`model`). The sign-in is
     * `agySignIn`'s, whoever the coordinator is for. When agy cannot start or its quota or sign-in is refused, the coordinator
     * answers on `model` for an hour, and its chat says so (docs/agy-runtime.md "Coordinators on Neon").
     */
    gemini?: string | null;
    /**
     * w8996: the vault's Antigravity sign-in every coordinator on `gemini` runs on; absent: the system payer's own. w9028: written
     * as claudeAccounts writes a Claude pin, "vault:<entry name>" or "pool:<login>" (the sign-in in that person's pool); a bare
     * entry name ("agy-ben", the live value) is still read as "vault:<name>".
     */
    agySignIn?: string | null;
    /**
     * w11755: what a coordinator's chat (and the ops worker's open job) goes on from when it moves between Claude Code and agy.
     * "handOff" (default): a new conversation that starts from the portal's own record of the chat. "resume": as before w11755,
     * each runtime resumes the conversation it last had there and knows nothing of what was said on the other.
     */
    moveContext?: 'handOff' | 'resume';
  };
  worker: {
    permissionMode: PermissionMode;
    effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    /**
     * Workers' automatic compaction (w1469, server/autoCompact.ts, docs/spend.md "Workers compact"): a worker compacts
     * between turns once its context reaches this many tokens. Default 200,000; 0 turns it off. Settable live.
     */
    compactAtTokens?: number;
    /**
     * Compact before a long wait (w1469): a turn that ends with the worker waiting on a person, on another request, a
     * merge or a deploy, or on a check-in an hour or more away compacts it when its context is at least this many tokens,
     * so the conversation is written again small, not whole, after the cache's hour runs out. Default 100,000; 0 off.
     */
    compactBeforeWaitTokens?: number;
    /** The share of worker sessions (by their id) that compact by themselves, 0-100 (w1469's pilot): default 34. */
    compactPilotPercent?: number;
    /**
     * The earlier-compaction pilot (w2002, server/autoCompact.ts, docs/spend.md "Compacting earlier, a pilot"): the share of
     * worker sessions (by a hash of their id, apart from the other pilots) that compact between turns from
     * earlyCompactAtTokens and within a turn from earlyCompactMidTurnTokens. Defaults 100% (every worker, since the pilot's result), 120,000 and 150,000; each threshold
     * at least 80,000. The share reaches a session's mid-turn threshold when its process next starts.
     */
    earlyCompactPilotPercent?: number;
    earlyCompactAtTokens?: number;
    earlyCompactMidTurnTokens?: number;
    /**
     * The share of worker sessions (by a hash of their id, apart from the other pilots') whose agent host adds the read-chain
     * nudge after five reads or searches in a row, 0-100 (w2014's pilot, server/readChain.ts, docs/spend.md "Read chains handed
     * to a subagent, a pilot"): default 100 (the pilot's result; it was 50). It reaches a session when its process next starts.
     */
    readChainPilotPercent?: number;
    /**
     * The share of REQUESTS (by a hash of their id, apart from the other pilots') in the merge-on-green pilot, 0-100 (w2045,
     * server/mergeOnGreen.ts, docs/orchestrators.md "Merge on green, a pilot"): default 0, off. Read live at each blocked_on.
     */
    mergeOnGreenPilotPercent?: number;
    /**
     * The share of requests (by a hash of the request id, apart from the other pilots') whose worker starts a NEW session in
     * the same sandbox and branch at its next message once a pull request of the request merged during its session, 0-100
     * (w2043's one-day pilot, server/freshAfterMerge.ts, docs/spend.md "A fresh session after each merge, a pilot"): default
     * 0, off. Read at each message, so it applies at once.
     */
    freshAfterMergePilotPercent?: number;
  };
  /**
   * The user id automatic work is attributed and billed to: scheduled standing-agent runs and, once FFBox takes
   * work, intake-triggered diagnoses (docs/identity.md). Default: the owner (the first login with role owner).
   */
  systemPayer?: string;
  /** Explicit path to a `claude` executable; default is the SDK's bundled one. */
  claudeExecutable?: string;
  /** Voice input: local speech-to-text behind the composers' mic button (server/voice.ts, docs/voice.md). */
  voice: VoiceConfig;
}

export interface VoiceConfig {
  /** Off: the mic button uses the browser's own speech recognition only. */
  enabled: boolean;
  /** Where `npm run voice-setup` puts uv's Python, the venv and the model. Default <dataDir>/tools/whisper. */
  toolsDir: string;
  /** A faster-whisper model name ("large-v3-turbo", "small.en", "distil-large-v3", …). */
  model: string;
  /** "auto" tries the GPU and falls back to the CPU. */
  device: 'auto' | 'cuda' | 'cpu';
  /** CTranslate2 compute type; default int8_float16 on the GPU, int8 on the CPU. */
  computeType?: string;
  /** Spoken language ("en"); empty = detect per clip. */
  language: string;
  /** Unload the model (end the worker, freeing its VRAM) after this many minutes without dictation. */
  idleMinutes: number;
  cpuThreads: number;
  /** Install the tools in the background at startup when they are missing or out of date. */
  autoInstall: boolean;
  /** Debug: keep each clip and its transcript in <dataDir>/voice-debug. Off: audio is never written to disk. */
  keepAudio: boolean;
  /** Extra words for Whisper's prompt, on top of the built-in list and names from the current state. */
  vocabulary: string[];
  /** A uv executable; default: `uv` on PATH, else one downloaded into toolsDir. */
  uvPath?: string;
  /** Read replies aloud in voice mode with local Kokoro TTS (off: the browser's speech synthesis). */
  tts: boolean;
  /** Kokoro voice when the device asks for none ("af_heart", "am_michael", "bf_emma", "bm_george", …). */
  ttsVoice: string;
  /** "auto": the GPU (CUDA execution provider) if it loads, else the CPU (about real time on this host: slow to start). */
  ttsDevice: 'auto' | 'cuda' | 'cpu';
  /**
   * A worker machine's GPU Whisper first, this portal's own Whisper (the settings above) as the fallback (w615,
   * docs/voice.md "Whisper on a worker's GPU"). Each machine turns its own on (daemon.json `voice`).
   */
  remote: VoiceRemoteConfig;
}

export interface VoiceRemoteConfig {
  /** Send clips to a machine whose daemon offers its GPU Whisper. Off: this portal's own Whisper only. */
  enabled: boolean;
  /** Machine ids to use, first choice first; empty: any machine that offers it. */
  machines: string[];
  /**
   * How long the machine has to return the text, upload included, before this portal's own Whisper takes the clip
   * (lothsahn, 2026-10-07: "Just set an upload timeout of 10s for the voice request").
   */
  timeoutSeconds: number;
}

/**
 * The remote engine's defaults (w615). 10 s for the whole request is lothsahn's (2026-10-07), with clips of 30 s at most.
 * Measured: BEAST's model takes about 0.02 s per audio second (0.6 s for 30 s), and the live link from the VM moved the
 * clip at about 1.7 MB/s (0.19-0.30 s for 6-11 s clips), ~0.025 s per audio second: a 30 s clip needs ~1.5 s. A machine
 * that went away costs one clip 2 s at most (server/machines.ts VOICE_PING_MS).
 */
export const VOICE_REMOTE_DEFAULTS: VoiceRemoteConfig = { enabled: true, machines: [], timeoutSeconds: 10 };

export const VOICE_DEFAULTS: Omit<VoiceConfig, 'toolsDir'> = {
  enabled: true,
  model: 'large-v3-turbo',
  device: 'auto',
  language: 'en',
  idleMinutes: 20,
  cpuThreads: 8,
  autoInstall: true,
  keepAudio: false,
  vocabulary: [],
  tts: true,
  ttsVoice: 'af_heart',
  ttsDevice: 'auto',
  remote: VOICE_REMOTE_DEFAULTS,
};

/** What config may set each of the orchestrators' loop guards to (orchestrator.filingsPerMessage etc., w571). */
export const LOOP_GUARD_RANGE = { min: 1, max: 100 } as const;
/** The default of config usagePollMinutes. */
export const DEFAULT_USAGE_POLL_MINUTES = 15;

/** Workers' reasoning effort when start_agent names none (config worker.effort, settable: set_app_config, w2000). */
export const DEFAULT_WORKER_EFFORT: Config['worker']['effort'] = 'medium';
/** The model Auto starts a worker on when start_agent names none and its person has no default model (w2010, w8744). */
export const DEFAULT_WORKER_MODEL = 'opus';

/** The models config offers when it names none (config models). */
export const DEFAULT_CONFIG_MODELS: readonly string[] = ['opus', 'sonnet', 'haiku', 'fable', 'claude-fable-5-2'];

const DEFAULTS: Omit<Config, 'sandboxRoot' | 'standingRoot' | 'repo' | 'unity' | 'voice' | 'hostGuard'> = {
  port: 8790,
  usagePollMinutes: DEFAULT_USAGE_POLL_MINUTES,
  trustProxy: true,
  host: '127.0.0.1',
  dataDir: './data',
  defaultBase: 'origin/master',
  protectedPaths: [],
  limits: { minFreeRamGB: 10 },
  hostDiskPaths: [],
  // claude-fable-5-2 by its id (w5, Ben: the Lens Scout weighing on Fable 5.2); the pickers offer the families only (w11694); start_agent also takes
  // any full id of a listed family (server/workerModel.ts modelAllowed).
  models: [...DEFAULT_CONFIG_MODELS],
  // The portal-wide default is Auto (w8744, lothsahn, 2026-12-06: "The global default should always be auto for both Claude
  // and the Gemini"): workers start on DEFAULT_WORKER_MODEL (Opus) at medium effort (w2010), the dispatcher may name sonnet
  // for a task it is sure is small (server/workerModel.ts autoWorkerModel), and each person's own default model (Settings,
  // "Claude pool", server/modelPrefs.ts) replaces it for their work.
  defaultModel: 'auto',
  orchestrator: { model: 'opus', effort: 'medium', notifyOnWorkerEvents: true },
  worker: { permissionMode: 'bypassPermissions', effort: DEFAULT_WORKER_EFFORT },
};

/**
 * Config keys that fed the portal's own sandbox pool, editors, workers and standing agents, all gone (w510: the portal
 * runs only the orchestrators and the dispatcher; every sandbox, editor, worker and standing agent is a machine daemon's),
 * and one that nothing has read for a while. A config that still sets one loads; the key is named once at startup and in
 * system_status, and ignored (even a value the key no longer takes, such as claudeAccounts.workers "tokenfile").
 */
export const RETIRED_CONFIG_KEYS: readonly string[] = [
  'hostSandboxes',
  'librarySeed',
  'librarySeedGB',
  'librarySeedCopy',
  'limits.maxUnity',
  'limits.maxSessions',
  'limits.maxIdleAgents',
  'limits.maxSandboxes',
  'limits.minFreeGB',
  'unity.editorPath',
  'unity.extraArgs',
  'unity.watchdog',
  'unity.hang',
  'unity.autoRestart',
  // The account of the standing agents the portal ran itself; those on machines run on the machine's (machines.useHostClaudeEnv).
  'claudeAccounts.standing',
  // The account of the workers of this host's own daemon (w755); they follow machines.useHostClaudeEnv like any machine's.
  'claudeAccounts.workers',
  // Ignored since 2026-09-24 (compacting the sandbox drive is manual only, host_recovery "compact"); nothing read it.
  'hostGuard.compactWhenReclaimGB',
  // Every Claude process runs on a vault token (w1078, lothsahn: "Delete claudeTokenFile and its associated config. Also
  // delete claudeEnv, get rid of the fallback mode, everything runs off the vault"). The start takes them out first, its
  // backup in the secrets folder (server/configMigration.ts).
  'claudeEnv',
  'userClaudeEnv',
  'claudeTokenFile',
  'machines.useHostClaudeEnv',
  'machines.claudeFromVault',
  // w11336: pair testing (ciGroupedRecheck) and its hand-merge block (ciPairMergeBlock) were removed (lothsahn: "Keep it off for good").
  'ciGroupedRecheck',
  'ciPairMergeBlock',
];

/** The retired keys (RETIRED_CONFIG_KEYS) a raw config file sets. */
export function retiredConfigKeys(raw: any): string[] {
  return RETIRED_CONFIG_KEYS.filter((k) => {
    const [a, b] = k.split('.');
    return b === undefined ? raw?.[a] !== undefined : raw?.[a] !== null && typeof raw?.[a] === 'object' && raw[a][b] !== undefined;
  });
}

/** A copy of a raw config without the retired keys (what pruneRetiredConfig and the VM migration write back). */
export function withoutRetiredKeys(raw: any): any {
  const out = { ...raw };
  for (const k of RETIRED_CONFIG_KEYS) {
    const [a, b] = k.split('.');
    if (b === undefined) delete out[a];
    else if (out[a] !== null && typeof out[a] === 'object') {
      out[a] = { ...out[a] };
      delete out[a][b];
    }
  }
  return out;
}

/**
 * Take the retired keys out of the config file itself (w852; Lothsahn: "Yes, remove unused config keys"), and turn a
 * defaultBase naming a retired branch into the trunk (w1518; lothsahn: "Yes, set defaultBase to origin/master now"), as
 * set_app_config writes it: the file as it was kept as config.json.prev first, the new one written through a temp file.
 * One write for both, so config.json.prev is the file as it was, not a half-changed one. Run once at start
 * (server/index.ts), so the startup and system_status lines naming them go with the next start. Only the keys in
 * RETIRED_CONFIG_KEYS, which nothing reads, and defaultBase's value (trunkBase); every other key and its value stays as
 * it was. Returns the keys it took out and the base it changed (none, and nothing written, when there was nothing).
 */
export function pruneRetiredConfig(file: string): { keys: string[]; base?: { from: string; to: string }; model?: { from: string; to: 'auto' } } {
  const text = fs.readFileSync(file, 'utf8');
  const raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  const keys = retiredConfigKeys(raw);
  const from: unknown = raw?.defaultBase;
  const base = typeof from === 'string' && trunkBase(from) !== from ? { from, to: trunkBase(from) } : undefined;
  const model = autoModelMigrates(raw) ? { from: raw.defaultModel as string, to: 'auto' as const } : undefined;
  if (!keys.length && !base && !model) return { keys: [] };
  const out = withoutRetiredKeys(raw);
  if (base) out.defaultBase = base.to;
  if (model) out.defaultModel = model.to;
  writeFileDurable(`${file}.prev`, text, { generations: 0 });
  writeFileDurable(file, JSON.stringify(out, null, 2) + '\n');
  return { keys, ...(base ? { base } : {}), ...(model ? { model } : {}) };
}

/**
 * Whether a raw config's "defaultModel" is the old shipped "opus", which the portal-wide Auto replaces (w8744, lothsahn:
 * "The global default should always be auto"). Auto starts workers on Opus, so the rewrite changes no start; another value
 * (a test portal's "haiku") is a rig's own pick and stays.
 */
export const autoModelMigrates = (raw: any): boolean =>
  typeof raw?.defaultModel === 'string' && raw.defaultModel.trim().toLowerCase() === DEFAULT_WORKER_MODEL;

/** The game repo's branches retired as a base (w1137: `develop`; `master` is the one trunk). */
export const RETIRED_BASES = ['develop'];

/**
 * A base naming a retired branch read as the trunk beside it ("origin/develop" is "origin/master"), any other as it is
 * (w1517). THE NEW DEFAULT ALONE CHANGED NOTHING ON THE PORTAL: w1137 made the default origin/master, but the VM's
 * config.json still said "defaultBase": "origin/develop", so for six days the base clone was moved back to develop's
 * last commit (f946154b3, 2026-10-12) every 15 minutes, the release lookup (intake releaseBumps) read develop's bumps
 * only, and w1516's "already fixed by PR #1597" reached FFBox as `develop@ffa7fc5` with no version, though 0.50.0.102
 * had carried it since 2026-10-13. FFBox maps its own config the same way (ffwatch retire_config_bases).
 */
export function trunkBase(base: string): string {
  const slash = base.indexOf('/');
  const branch = slash > 0 ? base.slice(slash + 1) : base;
  if (!RETIRED_BASES.includes(branch)) return base;
  return slash > 0 ? `${base.slice(0, slash)}/master` : 'master';
}

/** The startup line for a config.json defaultBase that names a retired branch, or undefined. */
export function retiredBaseLine(raw: any): string | undefined {
  const base: unknown = raw?.defaultBase;
  if (typeof base !== 'string' || trunkBase(base) === base) return undefined;
  return `config.json sets "defaultBase": "${base}", a retired branch (w1137: master is the one trunk); read as "${trunkBase(base)}". Change it to "${trunkBase(base)}" (w1517).`;
}

/** The startup line for retired keys, or undefined. */
export function retiredKeysLine(keys: string[] | undefined): string | undefined {
  return keys?.length ? `config.json sets ${keys.join(', ')}, which nothing reads any more (w510: the portal runs no sandboxes, editors, workers or standing agents of its own; w1078: every Claude process runs on a vault token). Ignored; remove them (config.example.json shows what is left).` : undefined;
}

export interface CleanupPolicy {
  /** A clean-up pass this often (minutes; 0: only when free space is below softFreeGB). */
  everyMinutes: number;
  /** Below this much free space: a pass every 15 minutes, including the rules that empty whole caches. 0: warnFreeGB (w1101). */
  softFreeGB: number;
  /** Folder name patterns in the temp folder that are scratch, removed when older than tempOlderThanHours. */
  tempPatterns: string[];
  tempOlderThanHours: number;
  /** A finished agent session's own temp folder (ffa-<session>) goes once untouched this long. */
  sessionTempHours: number;
  /** Anything else in the temp folder goes once untouched this many days (a clone only with nothing unpushed). */
  tempAnyOlderThanDays: number;
  /** Build outputs (a sandbox's Builds folder, build archives in ff-worker) go once untouched this many days. */
  buildsOlderThanDays: number;
  /** The game's PlaytestSessions (playtest screenshots and recordings) go once untouched this many days. */
  playtestDays: number;
  /**
   * This portal's own days for pictures, videos and recordings, in place of `retention.days` (w11647, server/retention.ts). 0: never.
   * No default: a portal without it follows the one rule.
   */
  mediaDays?: number;
  /** Claude Code's task output folders (<temp>/claude/<project>/<session>) go once untouched this many days. */
  claudeTempDays: number;
  /** A GitHub Actions runner's job folders (_work in the actions-runner folders) go once untouched this many days. */
  runnerWorkDays: number;
  /** A Unity project not opened for this many days has its Library reported (system_status, notices)... */
  libraryReportDays: number;
  /** ...and removed past this many (Unity rebuilds it on open). 0: never removed. */
  libraryDeleteDays: number;
  /** Agent temp clones (fff-*, ffsb-*), removed when older than this and without uncommitted or unpushed work. 0: never. */
  cloneOlderThanDays: number;
  clonePatterns: string[];
  /** Explicit rules: entries directly inside `path` older than `olderThanDays` go (e.g. old build outputs). */
  ageRules: { path: string; olderThanDays: number }[];
  /** The stale build and run output rules on this host (server/staleOutput.ts, w459); absent: their defaults (on). */
  staleOutput?: Partial<StaleOutputSettings>;
}

export const DEFAULT_CLEANUP: CleanupPolicy = {
  everyMinutes: 60,
  softFreeGB: 0,
  // Headless-browser profiles from screenshot scripts, and the fast suite's own scratch folders.
  tempPatterns: ['edge-shot-*', 'edge-keys-*', 'edge-icon-*', 'playwright_*dev_profile-*', 'ffsb-voice-*', 'ffsb-auth-*', 'ffsb-integ-*', 'ffsb-smoke-*', 'republish-??????', 'update-steps-??????', 'editor-log-??????', 'appcfg-??????', 'scenes-??????', 'pushed-??????', 'cleanup-test-*', 'ffsb-max-*', 'ffsb-e2e-*', 'ffsb-config-*'],
  tempOlderThanHours: 1,
  sessionTempHours: 2,
  tempAnyOlderThanDays: 7,
  buildsOlderThanDays: 7,
  playtestDays: 14,
  claudeTempDays: 3,
  runnerWorkDays: 14,
  libraryReportDays: 30,
  libraryDeleteDays: 180,
  cloneOlderThanDays: 3,
  clonePatterns: ['fff-*', 'ffsb-*'],
  ageRules: [],
};

/**
 * The soft threshold the portal's host uses: softFreeGB, or warnFreeGB when unset (w1101: the portal is low at its warn
 * level, lothsahn: "not 120GB"). It was warnFreeGB + 40, for BEAST's sandbox drive; the portal's
 * dedicated VM keeps no sandboxes, so its clean-up works hard only once it is low.
 */
export const hostSoftFreeGB = (g: Pick<HostGuardConfig, 'warnFreeGB' | 'cleanup'>) => g.cleanup.softFreeGB || g.warnFreeGB;

/** A machine's clean-up when config machines.cleanup says nothing about it. */
export const MACHINE_CLEANUP_DEFAULTS = { everyMinutes: 60, softFreeGB: CLEANUP_SOFT_GB_DEFAULT };

/** A per-machine setting: a number for every machine, or { "<id>": n, "*": n } (the id wins, then "*"). */
const perMachine = (v: number | Record<string, number> | undefined, id: string): number | undefined => (typeof v === 'number' ? v : v ? (v[id] ?? v['*']) : undefined);

/** Machine `id`'s activity pause (config machines.activityPause, w1574): off and 90 minutes unless set. */
export function machineActivityPause(cfg: Pick<Config, 'machines'>, id: string): { enabled: boolean; idleMinutes: number } {
  const a = cfg.machines?.activityPause;
  const e = a?.enabled;
  const on = typeof e === 'boolean' ? e : e ? (e[id] ?? e['*']) : undefined;
  return { enabled: on === true, idleMinutes: perMachine(a?.idleMinutes, id) ?? ACTIVITY_IDLE_MINUTES };
}
/** The activity pause's idle time when config sets none (machine/pauseRules.ts IDLE_MINUTES). */
export const ACTIVITY_IDLE_MINUTES = 90;

/**
 * Where a person's game is looked for when config machines.personPlay sets nothing (w1894), and who plays there: lothsahn's
 * PC, the one the request is about. Elsewhere it is off until turned on (BEAST runs most of the agents; a game Ben starts
 * there for a test would close every editor on it).
 */
export const PERSON_PLAY_DEFAULTS: Readonly<Record<string, string>> = { lothdesktop: 'lothsahn' };
/** Minutes of grace after the game closes (machine/personPlay.ts GRACE_MIN). */
export const PERSON_PLAY_GRACE_MINUTES = 10;

/** Machine `id`'s person play (config machines.personPlay, w1894): on at PERSON_PLAY_DEFAULTS' machines, 10 minutes of grace. */
export function machinePersonPlay(cfg: Pick<Config, 'machines'>, id: string): { enabled: boolean; graceMinutes: number; who?: string } {
  const p = cfg.machines?.personPlay;
  const e = p?.enabled;
  const on = typeof e === 'boolean' ? e : e ? (e[id] ?? e['*']) : undefined;
  const w = p?.who;
  const who = (typeof w === 'string' ? w : w ? (w[id] ?? w['*']) : undefined) ?? PERSON_PLAY_DEFAULTS[id];
  return { enabled: on ?? id in PERSON_PLAY_DEFAULTS, graceMinutes: perMachine(p?.graceMinutes, id) ?? PERSON_PLAY_GRACE_MINUTES, ...(who ? { who } : {}) };
}

/** What machine `id`'s daemon runs its clean-up with (config machines.cleanup, else the defaults). */
export function machineCleanupSettings(cfg: Pick<Config, 'machines'>, id: string): { everyMinutes: number; softFreeGB: number; staleOutput: StaleOutputSettings; steadySlotTrim: 'on' | 'off'; rebuildableCaches: RebuildableCachesMode } {
  const c = cfg.machines?.cleanup;
  const trim = typeof c?.steadySlotTrim === 'object' && c.steadySlotTrim ? (c.steadySlotTrim[id] ?? c.steadySlotTrim['*']) : c?.steadySlotTrim;
  const caches = typeof c?.rebuildableCaches === 'object' && c.rebuildableCaches ? (c.rebuildableCaches[id] ?? c.rebuildableCaches['*']) : c?.rebuildableCaches;
  return {
    everyMinutes: perMachine(c?.everyMinutes, id) ?? MACHINE_CLEANUP_DEFAULTS.everyMinutes,
    softFreeGB: perMachine(c?.softFreeGB, id) ?? MACHINE_CLEANUP_DEFAULTS.softFreeGB,
    staleOutput: staleOutputSettings(c?.staleOutput),
    steadySlotTrim: trim === undefined || trim === 'on' ? 'on' : 'off',
    rebuildableCaches: rebuildableCachesMode(caches),
  };
}

export interface HostGuardConfig {
  /** How often the guard looks (seconds). 0 turns the whole guard off. */
  pollSeconds: number;
  /** Below this much free space on any watched volume: the portal is low; notify (and a daemon on this host refuses new editors and agents). */
  warnFreeGB: number;
  /** Below this: also a clean-up pass with every rule (and a daemon on this host stops idle editors). Below warnFreeGB. */
  criticalFreeGB: number;
  /** A level clears only this far above its threshold, so it does not flap. */
  hysteresisGB: number;
  /** The sandbox drive is reattached only with at least this much free on the volumes that hold it. */
  remountMinFreeGB: number;
  /** The Dev Drive's VHDX file, for growth checks and compaction (empty: no Dev Drive). */
  devDriveVhdx: string;
  /**
   * Its maximum size in GB (w1070). With it, the volume that holds the VHDX is judged by whether the file can still grow to that
   * maximum (hostHealth.ts roomLevel), not by warnFreeGB: the space the guard reports and gates on is the drive's own.
   */
  devDriveMaxGB?: number;
  /** Kill automation browsers (headless, temp profile, or Playwright's) running longer than this, and orphans. 0: never. */
  reapBrowsersAfterHours: number;
  /** How often the reaper looks (it also runs once at startup). */
  reapEveryMinutes: number;
  cleanup: CleanupPolicy;
}

/**
 * The portal's own host guard (hostGuard.*; the machines' daemons have their own thresholds). Low below 20 GB and critical
 * below 10 GB (w1101, lothsahn 2026-10-12: "Critical level for the portal should be 10GB", then "Let's just set the warning
 * to 20GB both in code and in config."): the portal's dedicated VM has a 115 GB disk and keeps no sandboxes.
 */
export const HOST_GUARD_DEFAULTS: HostGuardConfig = {
  pollSeconds: 30,
  warnFreeGB: 20,
  criticalFreeGB: 10,
  hysteresisGB: 10,
  remountMinFreeGB: 30,
  devDriveVhdx: '',
  reapBrowsersAfterHours: 3,
  reapEveryMinutes: 15,
  cleanup: DEFAULT_CLEANUP,
};

export const ROOT = path.resolve(import.meta.dirname, '..');

/** The config file this server reads: FFSB_CONFIG, else config.json next to the app. */
export function configPath(): string {
  return process.env.FFSB_CONFIG ?? path.join(ROOT, 'config.json');
}

/**
 * A config file's object with the defaults filled in, unchecked and with its paths as written (loadConfig checks and
 * resolves them). Also for reading another computer's config.json (the migration to the VM, server/vmMigration.ts).
 */
export function withDefaults(raw: any): Config {
  const kept = withoutRetiredKeys(raw);
  const accounts = currentAccounts(kept.claudeAccounts);
  if (accounts !== kept.claudeAccounts) kept.claudeAccounts = accounts;
  return {
    ...DEFAULTS,
    ...kept,
    defaultBase: trunkBase(typeof kept.defaultBase === 'string' && kept.defaultBase ? kept.defaultBase : DEFAULTS.defaultBase),
    limits: { ...DEFAULTS.limits, ...kept.limits },
    orchestrator: { ...DEFAULTS.orchestrator, ...kept.orchestrator },
    worker: { ...DEFAULTS.worker, ...kept.worker },
    unity: { idleStopMinutes: 120, ...kept.unity },
    hostGuard: { ...HOST_GUARD_DEFAULTS, ...kept.hostGuard, cleanup: { ...DEFAULT_CLEANUP, ...kept.hostGuard?.cleanup } },
    voice: { ...VOICE_DEFAULTS, toolsDir: '', ...kept.voice, remote: { ...VOICE_REMOTE_DEFAULTS, ...kept.voice?.remote } },
  };
}

/**
 * w5538: a config with no "host" listens on loopback since the default moved from 0.0.0.0. The portal logs this at every start
 * (server/index.ts, beside listen), so a portal reached on its own address (the VM host's health check) says why.
 */
export function hostDefaultWarning(file: string, raw: { host?: unknown }): string | undefined {
  if (raw.host !== undefined) return undefined;
  return `[config] ${file} has no "host": the portal listens on 127.0.0.1 only (the default since w5538). Set "host": "0.0.0.0" where something reaches it on its own address, as the portal VM's host check does (docs/portal-bind-address.md).`;
}

/** w8913: config cellMode checked (docs/multi-project.md §4.2, §4.6); throws on a bad one. */
export function checkCellMode(c: unknown): CellModeConfig | undefined {
  if (c === undefined) return undefined;
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('config cellMode is { "project": "<id>", "hubPeer": "loopback" | "<tailnet address of the hub>", "secretFile": "<absolute path>" }');
  const m = c as Record<string, unknown>;
  if (typeof m.project !== 'string' || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(m.project)) throw new Error('config cellMode.project is a project id (2-32 lowercase letters, digits and -)');
  if (typeof m.hubPeer !== 'string' || (m.hubPeer !== 'loopback' && !net.isIP(m.hubPeer))) throw new Error('config cellMode.hubPeer is "loopback" or the tailnet IP address of the hub');
  if (m.hubPeer !== 'loopback' && /^(127\.|::1$|::ffff:127\.)/i.test(m.hubPeer)) throw new Error('config cellMode.hubPeer: write "loopback" for a hub on this machine');
  if (typeof m.secretFile !== 'string' || !path.isAbsolute(m.secretFile)) throw new Error('config cellMode.secretFile is the absolute path of the hub secret');
  return { project: m.project, hubPeer: m.hubPeer, secretFile: path.resolve(m.secretFile) };
}

/** w8913: whether this portal runs as a project's cell (config cellMode); every §4.8 service checks it where it is built. */
export const isCell = (cfg: Pick<Config, 'cellMode'>): boolean => !!cfg.cellMode;

/** w8946 (H4): true when this process is the portal-only hub (Final Factory lives in its own cell). */
export const isPortalOnlyHub = (cfg: Partial<Pick<Config, 'cellMode' | 'hub'>>): boolean => !cfg.cellMode && cfg.hub?.finalFactoryCell === true;

/**
 * w8946 (H4): whether Final-Factory-style project features (Max, FFBox provider, intake, bug threads, lab fixtures,
 * batch reverts, master batch watch, ffu post-merge watch, CI test history, gate tuning) run in this process.
 * - Legacy hub (pre-H4): true.
 * - Portal-only hub (post-H4): false (those live in the final-factory cell).
 * - Cell: true for `final-factory`, or when `config.project.community === true` is explicitly set; false for other cells.
 */
export function projectFeaturesOn(cfg: Partial<Pick<Config, 'cellMode' | 'hub' | 'project'>>): boolean {
  if (isPortalOnlyHub(cfg)) return false;
  if (!cfg.cellMode) return true;
  if (cfg.cellMode.project === 'final-factory') return true;
  return cfg.project?.community === true;
}

/**
 * w11565: whether this process looks after the CI of the game's repositories (server/repoCi.ts: ffu and FinalFactory): the
 * CI queue, the trunk watch and what they do (hold and cancel runs, file a trunk's fix). Exactly one portal does: Final
 * Factory's own cell, or the one portal of an install not split yet. Two would each file a red trunk's fix.
 */
export function ownsGameCi(cfg: Partial<Pick<Config, 'cellMode' | 'hub' | 'project'>>): boolean {
  if (cfg.cellMode) return cfg.cellMode.project === 'final-factory';
  return !isPortalOnlyHub(cfg) && isFinalFactoryInstall(cfg);
}

export function loadConfig(): Config {
  const file = configPath();
  // Damaged by a crash: the newest good version (config.json.1.., or the .prev setAppConfig keeps) takes its place.
  const raw = readJsonDurable<any>(file, { check: checkObject, extra: [`${file}.prev`] });
  if (!raw) {
    throw new Error(fs.existsSync(file) || dataRecoveries.some((r) => r.file === file) ? `${file} is damaged and no good earlier version is left; restore it by hand.` : `No config at ${file}. Copy config.example.json to config.json and edit it.`);
  }
  const cfg = withDefaults(raw);
  cfg.retiredKeys = retiredConfigKeys(raw);
  cfg.retiredBase = retiredBaseLine(raw);
  if (autoModelMigrates(raw)) cfg.retiredModel = true;
  cfg.hostWarning = hostDefaultWarning(file, raw);
  // The portal keeps no sandboxes (w510): only the base clone the orchestrators read is required.
  if (!cfg.repo) throw new Error('config.json is missing "repo"');
  const windowsOnly = windowsPathsOffWindows(cfg);
  if (windowsOnly.length) throw new Error(`config.json names Windows paths on ${process.platform}: ${windowsOnly.join(', ')}. Use this computer's paths (the portal VM's template is deploy/vm/guest/config.vm.example.json).`);
  checkAccountConfig(cfg);
  checkConnectorConfig(cfg);
  checkProviderConfig(cfg);
  checkProjectConfig(cfg);
  cfg.cellMode = checkCellMode(raw.cellMode);
  cfg.dataDir = path.resolve(ROOT, cfg.dataDir);
  cfg.sandboxRoot = path.resolve(cfg.sandboxRoot || path.join(cfg.dataDir, 'sandboxes'));
  cfg.standingRoot = path.resolve(raw.standingRoot ?? path.join(cfg.sandboxRoot, '_agents'));
  for (const guarded of [ROOT, cfg.dataDir]) {
    const rel = path.relative(guarded, cfg.standingRoot);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error(`standingRoot (${cfg.standingRoot}) must not be inside ${guarded}`);
  }
  cfg.repo.basePath = path.resolve(cfg.repo.basePath);
  const hashFile: unknown = cfg.providers?.ffbox?.tokenSha256File;
  if (hashFile !== undefined) {
    if (typeof hashFile !== 'string' || !path.isAbsolute(hashFile.trim())) throw new Error('config providers.ffbox.tokenSha256File is the absolute path of the file holding the connector token\'s SHA-256 (in the secrets folder)');
    cfg.providers!.ffbox!.tokenSha256File = path.resolve(hashFile.trim());
  }
  if (cfg.vault !== undefined) {
    if (typeof cfg.vault !== 'object' || cfg.vault === null || Array.isArray(cfg.vault)) throw new Error('config vault is an object, e.g. { "keyFile": "/etc/fff/vault.key" }');
    const repos: unknown = cfg.vault.githubRepos;
    if (repos !== undefined && (!Array.isArray(repos) || !repos.length || repos.some((r) => typeof r !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)))) throw new Error('config vault.githubRepos is a list of "owner/name" repositories, e.g. ["Final-Factory/FinalFactory"]');
    const u: unknown = cfg.vault.unattributed;
    if (u !== undefined) {
      if (typeof u !== 'object' || u === null || Array.isArray(u)) throw new Error('config vault.unattributed is an object, e.g. { "intake": "lothsahn", "ffbox": "lothsahn", "nightly": "ben" }');
      for (const [k, v] of Object.entries(u)) {
        if (!['intake', 'ffbox', 'nightly'].includes(k)) throw new Error(`config vault.unattributed.${k}: no such kind of work (intake, ffbox, nightly)`);
        if (typeof v !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(v)) throw new Error(`config vault.unattributed.${k} is a portal user id`);
      }
    }
    if (cfg.vault.keyFile !== undefined) {
      if (typeof cfg.vault.keyFile !== 'string' || !cfg.vault.keyFile.trim()) throw new Error('config vault.keyFile is the path of a file');
      cfg.vault.keyFile = path.resolve(cfg.vault.keyFile);
      const rel = path.relative(cfg.dataDir, cfg.vault.keyFile);
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error(`config vault.keyFile (${cfg.vault.keyFile}) must be outside the data folder (docs/vault.md)`);
    }
  }
  cfg.voice.toolsDir = cfg.voice.toolsDir ? path.resolve(ROOT, cfg.voice.toolsDir) : path.join(cfg.dataDir, 'tools', 'whisper');
  cfg.protectedPaths = cfg.protectedPaths.map((p) => path.resolve(p));
  return cfg;
}

/**
 * The config paths that are Windows paths ("C:/ffsb", "F:\\ffsb") on a computer that is not Windows (w467): there
 * path.resolve('C:/ffsb') is "<cwd>/C:/ffsb", so the portal would quietly make and use folders inside its own. Their
 * key and value each.
 */
export function windowsPathsOffWindows(cfg: Pick<Config, 'sandboxRoot' | 'dataDir' | 'repo' | 'protectedPaths'> & { standingRoot?: string; review?: { root?: string }; hostDiskPaths?: string[] }, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') return [];
  const drive = (v: unknown) => typeof v === 'string' && /^[a-zA-Z]:([\\/]|$)/.test(v);
  const out: string[] = [];
  const one = (key: string, v: unknown) => {
    if (drive(v)) out.push(`${key} "${v}"`);
  };
  one('sandboxRoot', cfg.sandboxRoot);
  one('dataDir', cfg.dataDir);
  one('standingRoot', cfg.standingRoot);
  one('repo.basePath', cfg.repo?.basePath);
  one('review.root', cfg.review?.root);
  (cfg.protectedPaths ?? []).forEach((p, i) => one(`protectedPaths[${i}]`, p));
  (cfg.hostDiskPaths ?? []).forEach((p, i) => one(`hostDiskPaths[${i}]`, p));
  return out;
}

/**
 * config claudeAccounts without the accounts retired in w1078 ("token", "login", "tokenfile"): the role then runs on its
 * vault default. The same object when there is nothing to drop.
 */
export function currentAccounts<T>(a: T): T {
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return a;
  const entries = Object.entries(a as Record<string, unknown>);
  if (!entries.some(([, v]) => typeof v === 'string' && RETIRED_ACCOUNTS.includes(v))) return a;
  return Object.fromEntries(entries.filter(([, v]) => !(typeof v === 'string' && RETIRED_ACCOUNTS.includes(v)))) as T;
}

/**
 * Throws when config claudeAccounts, machines.githubFromVault or vault.pool is malformed: a typo there would otherwise
 * quietly run agents on another token than the one meant.
 */
export function checkAccountConfig(cfg: Pick<Config, 'claudeAccounts' | 'machines'> & Partial<Pick<Config, 'vault'>>) {
  const poolProblem = checkPoolConfig(cfg.vault?.pool);
  if (poolProblem) throw new Error(poolProblem);
  const a: unknown = cfg.claudeAccounts;
  if (a !== undefined) {
    if (typeof a !== 'object' || a === null || Array.isArray(a)) throw new Error('config claudeAccounts is an object, e.g. { "orchestrator": "vault", "dispatcher": "vault:vault-lothsahn-1" }');
    for (const [role, v] of Object.entries(a)) {
      if (!HOST_ROLES.includes(role as HostRole)) throw new Error(`config claudeAccounts.${role}: no such role (${HOST_ROLES.join(', ')})`);
      const pinned = pinnedVaultEntry(v as string);
      if (pinned !== undefined) {
        if (!VAULT_PINNED_ROLES.includes(role)) throw new Error(`config claudeAccounts.${role} cannot be "${v}": only ${VAULT_PINNED_ROLES.join(', ')} can run on one named vault token`);
        if (!VAULT_ENTRY_NAME.test(pinned)) throw new Error(`config claudeAccounts.${role} is "vault:<entry name>", a vault entry's name as \`fffctl vault list\` shows it (lower-case letters, digits, ".", "_", "-"), e.g. "vault:vault-lothsahn-1"`);
        continue;
      }
      const pool = dispatcherPoolOf(v as string);
      if (pool !== undefined) {
        if (!VAULT_PINNED_ROLES.includes(role)) throw new Error(`config claudeAccounts.${role} cannot be "${v}": only ${VAULT_PINNED_ROLES.join(', ')} can run on one named person's pool`);
        if (!POOL_PERSON.test(pool)) throw new Error(`config claudeAccounts.${role} is "pool:<login>", a login with a Claude pool in the vault, e.g. "pool:ben"`);
        continue;
      }
      if (v !== 'vault') throw new Error(`config claudeAccounts.${role} is "vault" (a person's own vault pool)${VAULT_PINNED_ROLES.includes(role) ? ', "vault:<entry name>" (one named vault token) or "pool:<login>" (one person\'s pool)' : ''}: every Claude process runs on a vault token (w1078)`);
    }
  }
  for (const key of ['githubFromVault', 'githubVaultOnly'] as const) {
    const u: unknown = cfg.machines?.[key];
    if (u === undefined || typeof u === 'boolean') continue;
    if (typeof u !== 'object' || u === null || Array.isArray(u)) throw new Error(`config machines.${key} is true, false or { "<machine id>" | "*": true | false }`);
    for (const [id, v] of Object.entries(u)) {
      if (typeof v !== 'boolean') throw new Error(`config machines.${key}.${id} is true or false`);
    }
  }
}

/**
 * Whether a role's agents get the claude.ai connectors (config claudeAiConnectors, w516). Off by default for the
 * orchestrators and the dispatcher: their 58 connector tools (Gmail 30, Google Drive 11, Google Calendar 9, Claude Docs 8)
 * and Claude Docs' instructions were about 41,300 input tokens in every request (measured 2026-10-06), and orchestration
 * never uses them. Workers and standing agents may have them (Ben's creator outreach, w106 and w121, used Gmail), but only
 * for work that names them (w11747, server/sessionTools.ts wantsConnectors).
 */
/** The roles config claudeAiConnectors names: the account roles, and workers and standing agents (which run on machines, w510). */
export type ConnectorRole = HostRole | 'workers' | 'standing';
export const CONNECTOR_ROLES: readonly ConnectorRole[] = [...HOST_ROLES, 'workers', 'standing'];
export const CLAUDE_AI_CONNECTORS_DEFAULT: Readonly<Record<ConnectorRole, boolean>> = { orchestrator: false, dispatcher: false, workers: true, standing: true };

export function claudeAiConnectorsFor(cfg: Pick<Config, 'claudeAiConnectors'>, role: ConnectorRole): boolean {
  const v = cfg.claudeAiConnectors?.[role];
  return typeof v === 'boolean' ? v : CLAUDE_AI_CONNECTORS_DEFAULT[role];
}

/** The agent runtimes config agentProvider names (w8912). */
export type AgentProvider = 'claude' | 'agy';
export const AGENT_PROVIDERS: readonly AgentProvider[] = ['claude', 'agy'];
/** The roles config agentProvider names: the connector roles and the orchestration worker. */
export type ProviderRole = ConnectorRole | 'ops';
export const PROVIDER_ROLES: readonly ProviderRole[] = [...CONNECTOR_ROLES, 'ops'];

/**
 * The runtime a role's sessions run on (config agentProvider); Claude unless it names agy. For ops (w11734) it is only which
 * runtime an Auto Workers list tries first: each job's pool and list decide (Agents.opsRun), always inside the fff-ops sandbox.
 */
export function agentProviderFor(cfg: Pick<Config, 'agentProvider'>, role: ProviderRole): AgentProvider {
  const v = cfg.agentProvider;
  if (typeof v === 'string') return v;
  return v?.[role] ?? 'claude';
}

/** Throws when config agentProvider is malformed. */
export function checkProviderConfig(cfg: Pick<Config, 'agentProvider'>) {
  const c: unknown = cfg.agentProvider;
  if (c === undefined) return;
  const one = (v: unknown, where: string) => {
    if (!AGENT_PROVIDERS.includes(v as AgentProvider)) throw new Error(`config ${where} is ${AGENT_PROVIDERS.map((x) => `"${x}"`).join(' or ')}`);
  };
  if (typeof c === 'string') return one(c, 'agentProvider');
  if (typeof c !== 'object' || c === null || Array.isArray(c)) throw new Error('config agentProvider is "claude", "agy", or an object of role → one of them, e.g. { "workers": "agy" }');
  for (const [role, v] of Object.entries(c)) {
    if (!PROVIDER_ROLES.includes(role as ProviderRole)) throw new Error(`config agentProvider.${role}: no such role (${PROVIDER_ROLES.join(', ')})`);
    one(v, `agentProvider.${role}`);
  }
}

/** Throws when config claudeAiConnectors is malformed: an object of role → true or false. */
export function checkConnectorConfig(cfg: Pick<Config, 'claudeAiConnectors'>) {
  const c: unknown = cfg.claudeAiConnectors;
  if (c === undefined) return;
  if (typeof c !== 'object' || c === null || Array.isArray(c)) throw new Error('config claudeAiConnectors is an object, e.g. { "dispatcher": false, "workers": true }');
  for (const [role, v] of Object.entries(c)) {
    if (!CONNECTOR_ROLES.includes(role as ConnectorRole)) throw new Error(`config claudeAiConnectors.${role}: no such role (${CONNECTOR_ROLES.join(', ')})`);
    if (typeof v !== 'boolean') throw new Error(`config claudeAiConnectors.${role} is true or false`);
  }
}

/** Whose a message is, said in every agent's prompt (w389): the first line of each message, never the portal's owner by default. */
export const SENDER_RULE =
  'Each message names its sender on its first line: "[from <name>]" when a person wrote it, "[from the orchestrator, for <name>]" when an orchestrator sent it on their behalf. Attribute an approval, a hold, an override or a decision only to the person a message names (or the ledger records as asking), in PR descriptions, release notes, ledger notes and reports. When a message names nobody, write "unconfirmed" and ask; never write a name.';

/**
 * How to read a message a person dictated (w8923, ben: "sometimes the transcription can be weird"): the page marks it with
 * shared/replies.ts VOICE_LINE. Every agent reads it, since an orchestrator quotes or relays those words to workers.
 */
export const VOICE_RULE =
  'Text starting "[voice: …]" was dictated: read it for intent, map misheard names to the known requests, people and machines, keep the line when you relay it, and ask back only if the meaning is truly unclear.';

/**
 * The lines agents' prompts add about who runs the portal and whose a message is. Several people use the portal, so
 * the owner is named as the one who runs it, never as the one speaking (w389).
 */
export function ownerLine(cfg: Pick<Config, 'ownerName'>): string {
  const n = cfg.ownerName?.replace(/\s+/g, ' ').trim();
  return n ? `\nThe person who runs this portal is ${n}; others use it too, so that does not make ${n} the sender of a message. ${SENDER_RULE} ${VOICE_RULE}\n` : `\n${SENDER_RULE} ${VOICE_RULE}\n`;
}

let appOrigin: string | undefined | null = null;

/**
 * Reads this app's own origin URL once, off the main thread, for appOriginUrl to answer from (w11874: its first use
 * ran gitExecFileSync on the portal's event loop during the first startAgentHeld).
 */
export async function warmAppOriginUrl(root = ROOT): Promise<string | undefined> {
  if (appOrigin !== null) return appOrigin;
  try {
    const r = await gitOffThread(['-C', root, 'config', '--get', 'remote.origin.url'], { timeoutMs: 5000 });
    appOrigin = r.code === 0 ? r.stdout.trim() || undefined : undefined;
  } catch {
    appOrigin = undefined;
  }
  return appOrigin;
}

/** Reset the cached appOriginUrl (for tests). */
export function resetAppOriginUrlForTest(): void {
  appOrigin = null;
}

/** This app's own origin URL (git config), read once; undefined when it is not a git checkout. */
export function appOriginUrl(): string | undefined {
  if (appOrigin === null) {
    try {
      appOrigin = gitExecFileSync(['-C', ROOT, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim() || undefined;
    } catch {
      appOrigin = undefined;
    }
  }
  return appOrigin;
}

/** The guard's public-repo identity rule for this config: its repos (default this app's origin), name and email. */
export function publicIdentityOf(cfg: Pick<Config, 'publicGitIdentity'>): { repos: string[]; name?: string; email?: string } {
  const own = appOriginUrl();
  const repos = cfg.publicGitIdentity?.repos ?? (own ? [own] : []);
  return { repos, name: cfg.publicGitIdentity?.name, email: cfg.publicGitIdentity?.email };
}

/** One brief line on committing to public repos ("" when there is none to name). */
export function publicIdentityLine(cfg: Pick<Config, 'publicGitIdentity'>, identity?: { name: string; email: string }): string {
  const pub = publicIdentityOf(cfg);
  if (!pub.repos.length) return '';
  const id = identity?.name && identity.email ? identity : pub.name && pub.email ? { name: pub.name, email: pub.email } : undefined;
  const who = id ? `\`${id.name} <${id.email}>\`` : 'your GitHub noreply address (`<id>+<login>@users.noreply.github.com`)';
  return `Commits you push to ${pub.repos.map((r) => `\`${r}\``).join(', ')}, or to any other public GitHub repo, are public: commit there as ${who} (your git already commits as it in every clone, fresh clones in your temp folder included). The harness refuses pushes to public repos whose commits carry any other email.\n`;
}

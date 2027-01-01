import { WORKER_SSH_DROPPED, WORKER_SSH_VAR, ensureSshRefuse, sshRefusePathEnv, workerSshGitEnv, workerSshMode } from './workerSsh.ts';
import { ISOLATION_VAR, type WorkerHome, ensureWorkerHome, isolationEnv, isolationParts } from './workerIsolation.ts';
import { LEGACY_VAR, MEDIUM_VAR, SLOT_HOME_VAR, WORKER_VAR, agentClaudeEnv, ensureSlotHome, pluginClaudeEnv, slotHomeMode, withoutLoginPaths } from './claudeHome.ts';
import { createSdkMcpServer, tool, type Options } from '@anthropic-ai/claude-agent-sdk';
import { POST_TARGETS } from '../shared/ffboxPost.ts';
import { z } from 'zod';
import { WAIT_LINE_CHARS } from '../shared/waitSummary.ts';
import os from 'node:os';
import path from 'node:path';
import { denyRules } from './ownTempDelete.ts';
import { failClosed } from './failClosed.ts';
import { sandboxGuard } from './guard.ts';
import { factoryInstalls, type PrivacyContext } from './privacyGuard.ts';
import { portalDropReader } from './rerunGuard.ts';
import { localPluginEnv } from './pluginPaths.ts';
import { editorBenchGateFor, GATE_HOOK_TIMEOUT_S } from '../machine/editorBenchGate.ts';
import { foreignTimedHold, ownTimedHold, readBenchRefusal, readCrashHold, readTimedAsk, readWorkBars } from '../machine/benchLock.ts';
import { personHoldReason } from '../machine/personPlay.ts';
import { closedRefusalFor } from '../machine/benchTurn.ts';
import { writeLockSpawner } from '../machine/writeLock.ts';
import { standingGuard } from './standingGuard.ts';
import { ghSpendHooks, rateLimitReader } from './ghSpendHook.ts';
import { readChainHook } from './readChainHook.ts';
import { gitIdentityEnv } from './publicGit.ts';
import { usageEnv } from './usage.ts';
import { FFU_SLOTS_PARAM } from '../shared/ffuSlotClear.ts';
import { withNoSteam } from '../shared/noSteam.ts';
import type { StandingToolGroup } from '../shared/types.ts';
import { WORK_LIVE_STATES, type WorkLiveState } from '../shared/workState.ts';
import type { SecretRules } from './secretGuard.ts';
import { WORKER_RULE_TOPICS } from './workerRules.ts';
import { REPORT_KINDS } from '../shared/types.ts';
import { MAX_REPORT_BODY } from './reports.ts';
import { QUERIES as TEST_HISTORY_QUERIES, SOURCES as TEST_HISTORY_SOURCES } from './testHistory.ts';

/**
 * w11647 (lothsahn: "Keep all transcript text"): Claude Code deletes a computer's own transcripts this many days after their last
 * change, 30 by default, each time a session starts. Its settings reference gives 3650 as the value that keeps them (0 is refused).
 */
export const KEEP_TRANSCRIPT_DAYS = 3650;

/** list_reports' filters (w2541), for workers and orchestrators alike. */
export const REPORT_FILTER = {
  query: z.string().max(200).optional().describe('Words that must all be in its title, text, kind, request or operators.'),
  kind: z.enum(REPORT_KINDS).optional(),
  request: z.string().max(16).optional().describe('Only the reports of this request ("w2531").'),
  person: z.string().max(64).optional().describe('Only the reports of requests this operator asked for (user id or display name).'),
  since: z.string().max(40).optional().describe('Updated at or after this ISO date or time.'),
  until: z.string().max(40).optional().describe('Updated at or before this ISO date or time (a bare date takes in its day).'),
  limit: z.number().int().min(1).max(100).optional().describe('At most this many, newest first; default 30.'),
  all: z.boolean().optional().describe("w5223: workers' notes too (an orchestrator sees only the reports for people by default)."),
};
/** test_history's arguments (w4922, server/testHistory.ts QueryArgs), for workers and orchestrators alike. */
export const TEST_HISTORY_ARGS = {
  query: z.enum(TEST_HISTORY_QUERIES).describe('summary, slowest, false_positives, detections, never_caught, failures, test, local_runs, gate_tuning, ci_scoreboard (today vs prev 7d, change, top causes by cost, before/after for compareDate/comparePr), ci_breaks (main breaks by cause), ci_markers, ci_mark (mark a merged change on the trend), sql, set_label, or relabel.'),
  days: z.number().int().min(1).max(3650).optional().describe('The window in days; default 30.'),
  limit: z.number().int().min(1).max(200).optional().describe('At most this many rows; default 20 (sql: 200).'),
  sources: z.array(z.enum(TEST_HISTORY_SOURCES)).max(5).optional().describe('Only runs of these sources; default all.'),
  test: z.string().max(300).optional().describe("A part of the test's full name (query test needs it)."),
  repo: z.string().max(140).optional().describe('w7904: only this repository\'s tests: "ffu" (Final-Factory/ffu, the Rust engine) or "FinalFactory" (the game), or owner/name; default both.'),
  byRate: z.boolean().optional().describe('false_positives: rank by fp / runs instead of count.'),
  minRuns: z.number().int().min(1).max(100000).optional().describe('false_positives with byRate: at least this many runs; default 5.'),
  performance: z.boolean().optional().describe('Include Performance-tagged tests (left out by default).'),
  label: z.enum(['fp', 'detect', 'unknown', 'pending']).optional().describe('failures: only this label. set_label: the label to set (fp, detect or unknown).'),
  sql: z.string().max(4000).optional().describe('query sql: one read-only SELECT (or WITH ... SELECT).'),
  untagged: z.boolean().optional().describe('local_runs: only runs no worker could be named for.'),
  request: z.string().regex(/^w\d+$/).optional().describe('local_runs: only this request\'s runs ("w4922").'),
  failureId: z.number().int().min(1).optional().describe('set_label: the failure (failure_id in query failures).'),
  dryRun: z.boolean().optional().describe('relabel: report only (the default); false writes and logs every change.'),
  batch: z.string().max(40).optional().describe('relabel: undo this batch (its id as the write reported it).'),
  reason: z.string().max(500).optional().describe('set_label: what shows it (a re-run, the commit that fixed it). ci_mark: short label for the marked change.'),
  compareDate: z.string().max(40).optional().describe('ci_scoreboard / ci_mark: ISO date/time ("2026-12-22") for before/after comparison or trend marker.'),
  comparePr: z.number().int().min(1).optional().describe('ci_scoreboard / ci_mark: PR number for before/after comparison or trend marker.'),
  includeRetired: z.boolean().optional().describe('ci_scoreboard: include retired metrics\' retained history.'),
};
import { DESCRIPTION_CHARS, LABEL_INPUT_CHARS, MAX_OPTIONS, MEDIA_CHARS, MIN_OPTIONS } from '../shared/ask.ts';
import { CARD_QUESTION_CHARS, MAX_ASKS } from '../shared/questionCard.ts';
import { GITHUB_HELPER, githubCredentialEnv } from '../shared/gitCredential.ts';
import { rangedNumber } from './forgiving.ts';
import { EXPORT_GROUPS, EXPORT_ROLES, EXPORT_VIEWS } from './spendExport.ts';
import { fenceSpawner, type WorkerFence } from './workerFence.ts';
import type { GitLaunch } from './safeGit.ts';
import { lowTranscriptSpawner } from './transcriptLabels.ts';
import { mcpAllowlist, mcpListSettings } from './sessionTools.ts';

/** w5222: agent_transcript's time window and turn timing (server/turnTiming.ts, Store.readTranscriptBetween), for every role that has it. */
export const TRANSCRIPT_WINDOW_SCHEMA = {
  since: z.string().max(40).optional().describe('From this ISO time with a zone (a window with until; timing: an hour before until by default).'),
  until: z.string().max(40).optional().describe('Up to this ISO time with a zone (default: now). At most 24 h after since.'),
  timing: z.boolean().optional().describe('Answer where each whole turn in the window spent its wall time: model steps, each tool, a person waiting mid-turn (w5222).'),
};

/**
 * Questions for a person as their card asks them (w1597, Ben: "just ask the question clearly, give me the option selections
 * and thats it"): waiting_on_person's and decide_work ask's. Checked again by shared/questionCard.ts checkAsks. `bare`: no
 * field descriptions, for a tool whose own description says it (the dispatcher's always-loaded tools have a budget, w1158).
 */
export const questionsShape = (bare = false) => {
  const d = (s: string) => (bare ? undefined : s);
  // Bare, the limits are checkAsks' alone (each one here is schema text the model reads in every call).
  const str = (max: number, min = 0, what?: string) => {
    if (bare) return z.string();
    const t = z.string().min(min).max(max);
    return what ? t.describe(what) : t;
  };
  const words = d(`ONE plain question of at most ${CARD_QUESTION_CHARS} characters (its stills aside), readable without opening anything; no file paths, PR lists or ids. A still: ![what](<absolute path>).`);
  const label = d('A full-sentence answer in their voice, sent as their words; never just "Yes". Over 90 characters it is shortened and the full text goes in its description.');
  const desc = d('One line: what it changes and what it costs/saves (or "not measured"). Prefer structured changes + cost fields.');
  const changes = d('Structured: what picking this option changes, in a few plain words (w9238).');
  const cost = d('Structured: what it costs or saves with basis, or "not measured" / "no change" (w9238).');
  const rec = d('true on the ONE you recommend.');
  const stillShape = z.object({
    path: str(400, 1, d('Published portal path (/srv/fff/review/...) from publish_review.')),
    look_at: str(200, 1, d('What to look at or compare in this still ("jagged vs smooth station edges").')),
    sides: str(120, 0, d('Which side is which in a comparison ("left: off, right: 2x").')).optional(),
  });
  const stills = z.array(stillShape).max(4).optional().describe('Structured stills/clips (<=4): portal assembles each into a captioned preview (w9238).');
  const options = z.array(
    bare
      ? z.object({
          label: str(LABEL_INPUT_CHARS, 1, label),
          description: str(DESCRIPTION_CHARS + MEDIA_CHARS, 0, desc).optional(),
          recommended: z.boolean().optional(),
        })
      : z.object({
          label: str(LABEL_INPUT_CHARS, 1, label),
          description: str(DESCRIPTION_CHARS + MEDIA_CHARS, 0, desc).optional(),
          changes: str(160, 0, changes).optional(),
          cost: str(120, 0, cost).optional(),
          stills,
          recommended: rec ? z.boolean().optional().describe(rec) : z.boolean().optional(),
        }),
  );
  const asks = z.array(
    bare
      ? z.object({ question: str(CARD_QUESTION_CHARS + MEDIA_CHARS, 1, words), options })
      : z.object({
          question: str(CARD_QUESTION_CHARS + MEDIA_CHARS, 1, words),
          stills,
          options: options.min(MIN_OPTIONS).max(MAX_OPTIONS),
        }),
  );
  return bare ? asks : asks.min(1).max(MAX_ASKS);
};

/** A stdio MCP server the agent process starts (on a machine: the daemon's Unity MCP server, machine/unityMcp.ts). */
export interface StdioServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * Everything needed to start an agent process, as plain data: the portal builds it and a machine daemon
 * turns it into SDK options (docs/machines.md). Hooks and MCP servers are functions, so they cannot
 * cross the wire; the spec names them and buildOptions() rebuilds them where the process runs.
 */
export interface LaunchSpec {
  cwd: string;
  /** A machine sandbox (docs/machines.md): the daemon checks cwd is its folder and gives the guard its editor state. */
  sandbox?: string;
  model?: string;
  effort?: Options['effort'];
  settingSources: NonNullable<Options['settingSources']>;
  /** Appended to the claude_code system prompt. */
  append: string;
  /** Restrict the built-in tools (undefined: all). */
  tools?: string[];
  disallowedTools?: string[];
  /** Claude Code settings on top of the machine's own (the SDK's `settings`, the CLI's --settings): w1480's plugins a worker starts without. An older daemon ignores it. */
  settings?: Record<string, unknown>;
  /**
   * w3328: the worker serves a disk clean-up request for this machine (WorkItem.diskCleanup): the daemon's low-disk gate lets it
   * start down to DISK_CLEANUP_FLOOR_GB free. An older daemon ignores it, and the worker waits as before.
   */
  diskCleanup?: boolean;
  /**
   * w5616 (lease stage 3): a request this worker serves is in the ffu repo (WorkItem.repo, shared/capacity.ts isCargoRepo):
   * under daemon.json `ffuSlotLease` "start" the daemon takes an ffu slot for it before its agent starts (machine/daemon.ts
   * leaseAtStart). An older daemon ignores it, and the worker takes its slot itself. w10337: not once a turn of its has ended.
   */
  ffuWorker?: boolean;
  /** w2014: add the read-chain nudge (server/readChainHook.ts), a PostToolUse hook; a pilot worker's. An older daemon ignores it. */
  readChainNudge?: boolean;
  /** Only the MCP servers named here (plus `mcp`); false loads the user's own too. */
  strictMcp: boolean;
  /**
   * w11747: only this spec's MCP servers and those the repository ships (`<cwd>/.mcp.json`) load, by Claude
   * Code's own allowedMcpServers; any other this home names is left out with one log line. `connectors`: and the claude.ai
   * connectors, for work that needs them. An older daemon ignores it.
   */
  mcpAllow?: true | 'connectors';
  /**
   * Give the agent the machine's Unity MCP server as "UnityMCP", confined to its place's editor (the sandbox's, else
   * the main clone's): the daemon fills in `stdioMcp` from it (machine/unityMcp.ts). An older daemon ignores it.
   */
  unityMcp?: boolean;
  /** Stdio MCP servers the process starts, by name (the daemon's, never the portal's: commands are the machine's). */
  stdioMcp?: Record<string, StdioServer>;
  /** An in-process MCP server whose tool calls are answered by `handlers` (on a machine: the portal). */
  mcp?: {
    server: string;
    /** alwaysLoad and searchHint: from server/toolManifest.ts (w1163); an older daemon ignores them. */
    tools: { name: CatalogTool; description: string; alwaysLoad?: boolean; searchHint?: string }[];
  };
  maxBudgetUsd?: number;
  guard: {
    /** Unity instance prefix (project folder name) and the agent's own folder. */
    id: string;
    ownPath: string;
    protectedPaths: string[];
    gameRepos: string[];
    denyToolPrefixes?: string[];
    /** `secrets`: what it may not read (server/secretGuard.ts); the home secrets are added where it runs. */
    standing?: { folder: string; groups: StandingToolGroup[]; offLimits: string[]; secrets?: SecretRules };
    /** Public repos and their commit identity (config publicGitIdentity). */
    publicIdentity?: { repos: string[]; name?: string; email?: string };
    /** The machine's worker install folder (w896): the guard refuses a delete outside it. An older daemon ignores it. */
    workerRoot?: string;
    /** w6050: "on" refuses a shell write into a system temp folder (server/tmpWriteFence.ts); "warn" or absent (an older portal) only notes it. */
    tmpWriteFence?: 'warn' | 'on';
    /** w5920: "on" refuses a slotless worker's cargo build of ffu outside ffu-sandboxes (server/ffuSlotBuildGuard.ts); "warn" or absent (an older portal) only notes it. */
    ffuSlotFence?: 'warn' | 'on';
    /** w11665: "on" or absent refuses a call whose check hit an error of its own (server/failClosed.ts); "warn" lets it through with a log line. */
    guardErrors?: 'warn' | 'on';
    /** w8067: "on" refuses a Windows worker's `rm -r` of a folder holding a junction (server/junctionRmWarn.ts); "warn" or absent (an older portal) only warns. */
    junctionRmFence?: 'warn' | 'on';
    /**
     * w936: the machine's main clone, when a request this worker serves was granted work there (mainCloneAccess): the guard
     * then judges commands naming it one by one (server/mainCloneGuard.ts). An older daemon ignores it and refuses them all.
     */
    mainClone?: { path: string; requests: string[] };
    /** w8934: repos this worker may not change: not every person it acts for is an owner of Final Factory (server/githubAuthority.ts). An older daemon ignores it. */
    ownerOnlyRepos?: string[];
    /** w3670: the daemon's folder a worker reads its diagnostic files in (server/daemonReads.ts). An older daemon ignores it. */
    daemonReads?: { dir: string; root?: string };
    /** w17: the privacy guards (server/privacyGuard.ts), worked out where it runs. An older daemon ignores it. */
    privacy?: boolean;
  };
  env?: Record<string, string>;
  /**
   * The variables of `env` whose values are secrets (w1688): what the vault granted the run, whatever each is called. The
   * daemon and the agent host mask those values in everything they write or send (server/secrets.ts addSecretEnv); an older
   * daemon goes by the names alone (SECRET_ENV).
   */
  secretEnv?: string[];
  /**
   * w11735: only for a process that runs already: its person's Account pool setting leaves no account of its kind, so `env` holds
   * none and no process may start from this spec. Sent only to a daemon that says it knows it (hello `liveOnly`).
   */
  liveOnly?: true;
  /**
   * Run on the computer's stored claude.ai login (docs/accounts.md): credentials in the process environment it
   * starts from are dropped (usage.ts AUTH_ENV), so only a token in `env` (a person's own) can override the login.
   */
  login?: boolean;
  /** Commit as this identity in every clone (gitIdentityEnv on the machine, w3093); `repos` are the public ones the guard holds to it. */
  publicGit?: { name: string; email: string; repos: string[] };
  claudeExecutable?: string;
  /** Set by a project's light child daemon alone, on a launch it saw carry this OS's fence (w11548; the host's place file keeps it). */
  childFenced?: true;
  /** w11579: the fence and locks a full-profile project's daemon started this run in, set by the daemon alone; the host's place file keeps it. */
  rootFence?: string;
  /** w11555: how that run's agent host starts git, and its own file work in the run's folders: inside the run's fence (machine/childGit.ts). Set by the daemon alone. */
  gitLaunch?: GitLaunch;
  /** Run claude inside the worker write fence (server/workerFence.ts, w5333; daemon.json `workerFence`, off by default). */
  fence?: WorkerFence;
  /** ff-landlock.py's arguments: claude starts under the Linux write lock (machine/writeLock.ts, w5333). */
  writeLock?: string[];
  /** Windows Low fence with daemon.json `workerTranscriptLabels`: this agent's own conversation is labelled Low around its claude (server/transcriptLabels.ts, w5703). */
  transcriptLabels?: boolean;
  /** w5702: the transcripts folder, when the lock lets claude write only its own conversation's (machine/transcriptLock.ts). */
  writeLockTranscripts?: string;
  /** w5616: slot fence "on" on Linux: this agent's slot Claude home; a launch in another home gets `claude` whole (writeLock.ts slotClaudeArgs). */
  writeLockSlotClaude?: { sandbox: string; claudeHome: string; claudeDir: string };
  /** Created before the process starts: `cwd` itself, and these files (relative to cwd) when missing. */
  init?: { files?: Record<string, string> };
}

/** A request's live state (shared/workState.ts), as read_work takes it. */
const LIVE_STATE = z.enum(WORK_LIVE_STATES as unknown as [WorkLiveState, ...WorkLiveState[]]);

/** The tools a spec can ask for, with their input schemas. Descriptions come with the spec. */
export const CATALOG = {
  /** Retired (w575): sandbox labels are their names. Listed in no spec; kept so workers started before it get an answer. */
  set_label: { purpose: z.string().describe('Retired: labels no longer change.') },
  request_delegation: {
    title: z.string().describe('Short label, e.g. "Fix null ref in BeltSystem (Discord #412)".'),
    task: z.string().describe('The full brief for the worker.'),
  },
  my_delegations: {},
  wake_me: {
    minutes: z.number().int().min(1).max(1440).describe('How long until you are messaged again.'),
    note: z.string().describe('What to check or do when you wake: this comes back to you word for word.'),
  },
  /** w754: cancel the worker's own pending wake_me check-in (it has one at a time). */
  cancel_wake: {},
  /** docs/orchestrators.md, "Waiting, Queued, Blocked" (w754): the worker says its request waits only on other requests or pull requests. */
  blocked_on: {
    requests: z.array(z.string().max(16)).max(6).optional().describe('Requests ("w727") that must close as done first. A request often closes later than its pull request merges: to wait for a merge, name the pull request in prs.'),
    reports: z.array(z.string().max(16)).max(6).optional().describe('Requests ("w1761") whose worker must report first: files, stills or results it makes for you (w1841). Clears when its report carries them (its worker is told to mark that report "For <your request>:"; a still-open progress report does not, w1869), or when the request closes.'),
    prs: z.array(z.string().max(200)).max(6).optional().describe('Pull requests that must MERGE first: "owner/repo#123" or the github.com link. Never your own pull request (refused, w8060: nothing merges it but you): wait on its CI with "ci:owner/repo#123" and merge it yourself on green.'),
    head: z.string().max(64).optional().describe('With a ci: pull request (w907): the commit you just pushed (git rev-parse HEAD). FF Factory refuses the wait when the pull request\'s head is another commit (your push did not land) or the pull request conflicts with its base (CI cannot run).'),
    disk: z.boolean().optional().describe('true when you stop because the disk of your machine is low: resumed once it is back above its warning line (w3338).'),
    ffu_slot: z.boolean().optional().describe('true when `ffu-slot take` found no slot free and you have ffu code to compile (w10898): keeps your place in line on your computer and resumes you when a slot is yours. Alone, with nothing else to wait for.'),
    deploys: z.array(z.string().max(40)).max(2).optional().describe('Deploys that must happen first (w890): "portal" for a portal deploy, or a machine id for that machine\'s daemon update. It clears when a different commit runs there; you are resumed then, in any free sandbox, for the check that comes after it.'),
    what: z.string().min(1).max(200).describe('What you wait for, in a line of at most 200 characters ("w727 PR #1291 and w752 fix merged into master").'),
    request: z.string().max(16).optional().describe('The request ("w750") that waits, when you serve several; default: the one you are on.'),
    merge_on_green: z.string().max(12000).optional().describe('Only when FF Factory told you your request is in the merge-on-green pilot (w2045), with one ci: pull request and head: the report you would write after the merge, whole (its DONE line, Learned: and the rest). On green CI FF Factory merges at head and files it, and you are not resumed (a draft pull request, or one whose Evidence check fails, is refused at once with the fix, w4498); on red you are resumed as usual. If GitHub refuses the merge as not mergeable (a conflict with main), FF Factory keeps it and resumes you to merge main in and push: then call blocked_on with the new head and no merge_on_green, and it is re-armed with the kept report (w3906).'),
  },
  /** w1945 (docs/machines.md, "Pair runs"): a check that needs several computers at once, filed as one request; the worker waits on its report. */
  request_pair: {
    what: z.string().min(1).max(100).describe('The run in one line: "MP-lowore-pin-pair on PR #2340".'),
    brief: z.string().min(1).max(6000).describe('What the legs run, as a worker needs it: the branch or commit, the scenario or steps for the host and the clients, what passes (counts, ranges), and where the result goes (a PR comment). Each leg is a new worker that knows nothing else.'),
    legs: z.number().int().min(1).max(4).optional().describe('Computers it needs at once, one worker on each. Default 1 (w4618): one computer runs the host and client side by side (an ffnightly.py MP scenario on the default lab); 2 when it names a reason to need computers at once: cross_os, steam, timed, split, or a pair lab (lab.pair-...) or pair_relay in what or brief. Pass 2 or more only for such a check; a count you pass stands, and a Queued run with no reason and no count passed is cut to 1.'),
    cross_os: z.string().max(300).optional().describe('Only when the change can behave differently across OSes (w1692: float or math-library use in the simulation, Burst or IL2CPP codegen, platform APIs or paths, the desync hash, a desync seen only across OSes): why. Without it the legs go on any free computers, any OS; with it they go on two operating systems. Either way a Mac may host (leg 1), never a client.'),
    timed: z.boolean().optional().describe('A leg takes timing measurements (exclusive bench tickets): no leg goes on a computer that takes no timed runs (m5).'),
    steam: z.string().max(300).optional().describe('Why the legs need Steam (a lobby, a Steam host or join): legs then go only on computers signed in to Steam, each on a different account. Default: read from what and brief. "none": they need none.'),
    menus: z.string().max(300).optional().describe('What its legs click in the game\'s menus (a menu, a dialog; a Steam pair always does): legs then go only on computers whose screen is unlocked. Default: read from what and brief. "none": they click none.'),
    legacy_data: z.string().max(300).optional().describe('w5965: why the player its legs run predates w5297 (a pre-1.0 or 0.50 build, which never reads FF_GAME_DATA_DIR and writes the owner\'s own data folder): legs then go only on Windows computers whose sandbox agents were measured at Medium integrity (or a Mac whose fence is off; w6003), and when too few fit nothing is filed; never Linux. Default: read from what and brief (pre-1.0, 0.50.x). w6189: either way, FF Factory reads GameDataPaths.cs at commit (or the published player\'s commit); one that reads FF_GAME_DATA_DIR (game PR #4357\'s backport on pre-1.0) is no such player and its legs go anywhere, Low-integrity Windows included; give commit, since without one, or for a commit it cannot check, it stays refused. w6235: legacy_data that names another player (another sha, or a 0.50.x.y build such as a Steam one) keeps the mark, since only commit is read; so do what or brief that name one (w6451), or a build named without a number (the Steam pre-1.0 build, an installed or published copy; w6458). "none": it does not.'),
    split: z.string().max(300).optional().describe('w4468: why its peers are spread over its computers, leg 1 the host and the others its clients (a pair lab such as lab.pair-m5-beast.json, the pair relay): its host leg starts no client, so a Mac may host it. Default: read from its words. "none" clears it on an open run.'),
    request: z.string().max(16).optional().describe('The request ("w665") it is for, when you serve several; default: the one you are on.'),
    retry: z.boolean().optional().describe('w2041: your open pair run is running but cannot deliver (a leg is stuck): cancel it and file a fresh one. A run one of whose legs already reported, or whose computer is offline, is retried without it.'),
    avoid: z.array(z.string().max(40)).max(6).optional().describe('w2041: computers (ids such as lothlaptop) no leg may go on, where you saw a leg fail for a machine reason (Tailscale stuck, offline, a broken player).'),
    avoid_why: z.string().max(200).optional().describe('w6687: why each computer in avoid is kept out, citing what FF Factory can check: a live crash hold (its request), a machine hold or pause, a config placement rule, a capability (a Mac client, no players), a person\'s own words, or a leg you saw fail there. A hold a brief only mentions is no reason: check it live first.'),
    pr: z.string().max(200).optional().describe('w2057: the pull request the legs check ("#2340", "Final-Factory/FinalFactory#2340" or its link). Default: the one what or brief names, else the one open pull request of your request. An open pair run of it is joined, not run twice.'),
    player: z.string().max(20).optional().describe("w4613: the attachment id publish_attachment answered for your built player of the head commit (publish_attachment player: <commit>). A leg on a computer of the same OS that lacks it fetches it into its own player cache instead of building (a Windows build took 229 s; its pack is about 750 MB); a leg on another OS builds as before. Without commit, the player's commit is the run's."),
    commit: z.string().max(40).optional().describe('w2057: the head commit the legs run (git rev-parse HEAD). A pair run of the same pull request that finished on it answers with its result, and nothing is filed. w4601: a leg goes first on a computer whose player cache already holds a player of it, and is told its path, so pass it whenever you know it. w4925: a run whose commit CI fails to compile (error CS) ends with those errors before any leg builds or runs a player. w6206: a sha the game repo does not have is refused, naming the real commit it looks like.'),
  },
  /** w5929: a clean-up worker asks its own machine's daemon for one clean-up pass now (Agents.workerCleanup). */
  machine_cleanup: {
    dry_run: z.boolean().optional().describe('List what the pass would remove and what it would keep, removing nothing.'),
    ffu_slots: z.array(z.string()).optional().describe(FFU_SLOTS_PARAM),
  },
  /** w8518: a worker asks its own Windows machine's daemon to run prompt-rules --remove-gone (Agents.workerRemoveGone). */
  firewall_remove_gone: {},
  /** w2969 (docs/orchestrators.md, "Follow-up requests"): briefs a worker wrote for new requests, which only an orchestrator can file. */
  hand_up_requests: {
    items: z
      .array(
        z.object({
          title: z.string().min(1).max(160).describe('The request title, as its dashboard row shows it: "w2194 stage 1: the dragon model and rig".'),
          brief: z.string().min(1).max(4000).describe('The brief as a new worker needs it, whole: what to build, where the design is (file and commit), what done is, what it waits for.'),
          repo: z.string().max(120).optional().describe('The repository the work is in, "owner/name" ("Final-Factory/ffu", "Final-Factory/FinalFactory" for the game). Default: your own request\'s; set it when this item is in another one (w10341).'),
          attachments: z.array(z.string().max(40)).max(10).optional().describe('Ids of files the new request takes along ("att_k2m9x0q7p3a1"): yours from publish_attachment, or your request\'s own. Naming an id only in the brief attaches nothing (w10341).'),
        }),
      )
      .min(1)
      .max(10)
      .describe('The follow-up requests, one item each, in the order they should be filed.'),
    request: z.string().max(16).optional().describe('The request ("w2194") they follow from, when you serve several; default: the one you are on.'),
  },
  /** w1969 (docs/machines.md, "Where a timed leg runs"): asked before an exclusive bench ticket; the portal says here or hands the leg to a small computer. */
  timed_place: {
    what: z.string().max(100).optional().describe('The timed leg in one line: "RoundRobin belt output A/B on PR #2347" (with cancel: the reason; not needed with status).'),
    brief: z.string().max(6000).optional().describe('What the leg runs, as a new worker on another computer needs it: the branch and the commit of each side, the save, the script and its settings (probe_ab_win.sh rounds), what to report. Needed when it is handed off.'),
    platform: z.enum(['windows', 'mac', 'any']).optional().describe('The OS the leg needs (default any: both sides run on one computer, whichever OS).'),
    machine: z.string().max(41).optional().describe('w2521: the one computer the leg must run on, for a hardware reason (its display, its GPU, its OS): "m5" for a Mac; "lothlaptop" on its dedicated GPU only, never its integrated one (w9857). It runs there or waits Queued there, never on an idle or bigger computer. Say why in what or brief.'),
    minutes: z.number().positive().max(24 * 60).optional().describe('How many minutes the leg holds the computer in one go, its settle time included. One exclusive turn is at most 30: a longer leg is refused, so split it into legs of 30 or less (w11514).'),
    same_machine: z.string().max(300).optional().describe('Only when its numbers must come from THIS computer (a side of the A/B already ran here, the brief names it): why. It then runs here. A leg that must run on another named computer is machine, not this.'),
    via: z.enum(['leg', 'timed_run']).optional().describe('timed_run: a Windows player A/B (a save played by two builds), built here and timed by a computer that takes timed runs (w1946, w1996); leg: anything else timed, handed to a new worker on a small computer. Unset: timed_run when such a computer is up, and the answer says when to ask again with leg.'),
    request: z.string().max(16).optional().describe('The request ("w1891") it is for, when you serve several; default: the one you are on.'),
    cancel: z.string().regex(/^tr_[0-9a-f]{10}$/).optional().describe('w2442: instead of asking, stop this timed run ("tr_225384a69f"), one of your own request, or of a request it names: its player ends, its bench ticket goes back, and its worker is told why (what: the reason).'),
    status: z.string().regex(/^tr_[0-9a-f]{10}$/).optional().describe('w3405: instead of asking, say where this timed run ("tr_97da01f124") stands: its state, the run it waits behind on its daemon (a daemon plays one at a time) and what that one waits for, since when, and a free computer to move to once the one ahead has waited past a turn.'),
  },
  /** w1945: a leg of a pair run tells the other legs' workers something. */
  message_pair: {
    text: z.string().min(1).max(4000).describe('What the other legs need to know: "host listens at 100.74.97.12:7890 on commit 1a2b3c4", "client joined at heartbeat 812", "my leg failed: <why>".'),
  },
  /** w11661: a side of the nightly Steam lobby test says it is ready, or how it ended (server/steamPair.ts). */
  steam_test: {
    state: z.enum(['ready', 'result']).describe('ready: prepared, waiting for the go. result: how your side ended (once).'),
    outcome: z.enum(['clean', 'steam-not-connected', 'build-failed', 'lobby-not-created', 'lobby-not-found', 'lobby-not-joined', 'no-client', 'desync', 'player-died', 'timed-out', 'stopped']).optional().describe('With result: the outcome the script printed.'),
    checksums: z.string().max(60).optional().describe('With result: the checksum file, published with publish_attachment ("att_...").'),
    log: z.string().max(60).optional().describe('With result: the log, published the same way.'),
  },
  /** docs/orchestrators.md, "Waiting, Queued, Blocked" (w691): the worker says only a person can move it on. */
  waiting_on_person: {
    withdraw: z.string().min(1).max(300).optional().describe('Only to take back your own open question, because you no longer need the answer: the reason in one plain line (what settled it). Fill who as on the question, and what with the exact words of the question: only that one closes. Never because the person is slow.'),
    who: z.string().min(1).max(120).describe('Whose action it waits on: a name ("Ben"), several separated by commas, or "a reviewer".'),
    what: z.string().min(1).max(400).describe('What they must do, in a line ("reboot the m3 and log in: FileVault asks for a password").'),
    questions: questionsShape().describe(`What their card on the dashboard asks: ONE question per decision (several decisions: one each, at most ${MAX_ASKS}, a card each, w6925), each with 2 to 4 full-sentence answers as buttons, your pick marked recommended, each answer's description saying what it does and costs (time, spend, risk). An action ("reboot the m3") is a question too: "Have you rebooted the m3 and logged in?" with "Done: the m3 is back" / "Not today". Stills and clips go in as ![what](<path>) previews, by the path publish_review answers (a path on your own machine shows on no card); pull requests, ids and report text stay in your report.`),
    about: z.string().min(1).max(WAIT_LINE_CHARS).optional().describe('What the request is and why you ask now, in ONE plain line for someone who has read nothing about it ("The station brakes to a stop after Disable Transit, where today it stops dead; the fix is ready and needs your go"); shown under the question, above the answers. Not the title again; an id or a PR number is no word (w7369: at least 8 plain words).'),
    what_changed: z.string().min(1).max(WAIT_LINE_CHARS).optional().describe('Alias for about: what changed and why it matters now, in one plain line (w9238).'),
    after: z.string().min(1).max(WAIT_LINE_CHARS).describe('What happens once they answer ("I merge the fix and it ships in the next dev build"; "I build the picked look and bring you its clip").'),
    request: z.string().max(16).optional().describe('The request ("w665") it is about, when you serve several; default: all of them.'),
    decided_override: z.string().max(300).optional().describe('Only after a refusal that their note already decided it (w2085), or that their own notes on the request may settle a question (w2756): what those notes leave open, for each question. Logged on the request.'),
    no_previews: z.string().max(300).optional().describe('Only for a question about nothing visual on a request that has review stills or clips: why no preview applies, in a line (w2478). Logged on the request. Never for a design pick (w2664).'),
  },
  unity: {
    action: z.enum(['status', 'start', 'stop', 'restart', 'clear_batch']),
    force: z.boolean().optional().describe('stop/restart: kill the editor at once instead of asking it to quit first (a frozen editor ignores that).'),
  },
  live_view: {
    action: z.enum(['start', 'stop', 'status', 'knobs', 'stage', 'restage']),
    materials: z.array(z.string()).optional().describe('start: the materials whose shader properties are the knobs, as the game names them (e.g. ["VfxComet"]).'),
    fps: z.number().optional().describe('start: frames a second, 1-30 (default 15).'),
    width: z.number().optional().describe('start: frame width in px, 320-1920 (default 960).'),
    stage: z
      .array(
        z.object({
          load: z.string().optional().describe('The save name to load (as game.loadsolo does); first step only.'),
          ffauto: z.string().optional().describe('A game command ("ui.hide|true", "camera.focus|x|z|distance").'),
          csharp: z.string().optional().describe('C# for the editor bridge.'),
          until: z.string().optional().describe('csharp: text its answer must contain before the next step.'),
          timeoutS: z.number().min(1).max(300).optional().describe('csharp with until: seconds to wait (default 30).'),
        }),
      )
      .max(20)
      .optional()
      .describe('start, stage: the recipe that sets the view up again without your turn. One key per step: { "load": "<save name>" } first if any, then { "ffauto": "<command>" } or { "csharp": "<C# for the editor bridge>", "until"?: "<text its answer must contain>", "timeoutS"?: 1-300 }.'),
  },
  /** An urgent release's build on BEAST, else LothDesktop (w1606, w1628; the urgent lane's only since w1639, server/buildPlans.ts): coming, start, done. */
  build_plan: {
    action: z.enum(['coming', 'start', 'done', 'status']),
    release: z.boolean().optional().describe('coming, start: true for an urgent release\'s build (a quick or urgent release, w1639), the only kind build_plan plans: a normal release is FFBox\'s and builds nothing here. Your own player build needs no plan: build where you are.'),
    minutes: z.number().int().min(0).max(240).optional().describe('coming: lead time in minutes until the build starts (0: now).'),
    what: z.string().max(160).optional().describe('coming: what it builds ("Windows player for the w1475 clip").'),
  },
  /**
   * w1946 (docs/machines.md, "A play-only timing machine"). On a machine the daemon reads and sends the builds itself: the
   * portal plans (which pieces it lacks) and hands the run to a computer that takes timed runs (w1996); the worker hears the result in a message.
   */
  timed_run: {
    builds: z
      .array(
        z.object({
          name: z.string().max(24).describe('The variant name in the table, e.g. "base" or "fix" (letters, digits, - and _).'),
          path: z.string().max(400).describe('The built Windows player folder (finalfactory.exe beside finalfactory_Data), in your sandbox, your temp folder or the worker install of this computer.'),
          args: z.array(z.string().max(64)).max(8).optional().describe('Its own -ff switches after the fixed arguments (e.g. ["-ffNoHangWatchdog"], ["-ffFeatures=station-multiselect"]); a file the player reads goes in the build folder, named by its path from there (["-ffDeckTour", "tour.json"]), since the player runs from a copy of that folder; and the Unity switch -force-device-index N to pick the GPU (e.g. ["-force-device-index", "1"]); one build may be listed twice with different switches.'),
        }),
      )
      .min(1)
      .max(4)
      .describe('The players to compare: usually two, the build before your change and the build with it, each built where you are.'),
    save: z.string().max(400).describe('The save every leg loads (.zip, at most 64 MB), copied into your working folder or temp folder.'),
    rounds: z.number().int().min(1).max(20).optional().describe('Rounds (default 2: at most 2 samples per side of a before/after, w3711). Each round runs every variant once, the order reversed on even rounds. More than 2 needs reason.'),
    sample_s: z.number().int().min(5).max(300).optional().describe('Seconds the perf probe samples each leg (default 20). A leg (90 s launch and load + settle + sample + 15 s) is refused past 10 minutes, and a run whose legs plan past one exclusive lock (24 of its 30 minutes) needs reason: time fewer legs now and ask again later in a new run, which queues at the back (w3711).'),
    reason: z.string().max(300).optional().describe('Only for more than 2 rounds, or more legs than one exclusive lock plays: why (a sentence: a strong reason to suspect a result). Its legs then play in turns of at most 30 minutes, each queued again at the back.'),
    settle_s: z.number().int().min(5).max(300).optional().describe('Seconds after the save is ready before the sample (default 25).'),
    res: z.enum(['1920x1080', '1280x720', '1280x800', '2560x1440']).optional().describe('Window size (default 1920x1080).'),
    machine: z.string().max(40).optional().describe('A computer that takes timed runs, by id (a play-only one, or a worker computer of at most 4 agent slots or listed in BIG_TIMED_RUNS; w1996, w2442, w4627); default: play-only first, then the worker computers of at most 4 agent slots, the fewest runs ahead.'),
  },
  switch_branch: {
    branch: z.string().describe('The branch to switch to, e.g. "spec-098-belts".'),
    create_from: z.string().optional().describe('Base for a branch that exists neither here nor on origin. Default origin/master.'),
  },
  /** docs/review.md. On a machine the daemon sends the files itself: the portal gives the plan, the daemon uploads. */
  publish_review: {
    topic: z.string().describe('A short folder name for what is reviewed, e.g. "w283-enemy-attacks".'),
    files: z.array(z.string()).min(1).describe('Paths of the stills, clips and notes on this computer (absolute, or relative to your working folder).'),
    note: z.string().optional().describe('A few lines for the reviewer: what each file shows. Saved beside them as note.md.'),
  },
  /** docs/review.md, "Getting review files back" (w4926). The portal makes each an attachment for this machine; the daemon fetches them. */
  fetch_review: {
    files: z.array(z.string().max(1000)).max(40).optional().describe('Review files by the paths publish_review answered (on the portal\'s computer), or relative to the review folder, e.g. "w4877-clips/swallow.mp4".'),
    topic: z.string().max(200).optional().describe('Instead of files: every file of this review topic, e.g. "w4877-black-hole-swallow-pr4011".'),
  },
  /** docs/attachments.md. On a machine the daemon answers it itself: the portal gives the record, the daemon fetches the file. */
  fetch_attachment: {
    id: z.string().describe('The attachment id, e.g. "att_k2m9x0q7p3a1" (from an [attachments] list).'),
  },
  /**
   * docs/attachments.md, "Agents' files". On a machine the daemon sends the file itself: the portal checks the size and
   * opens an upload bound to that machine, the daemon sends the bytes, the portal checks the SHA-256 and makes the id.
   */
  publish_attachment: {
    file: z.string().optional().describe('The downloadable file to hand on (save, log, zip — never a preview or comparison image, which belongs in publish_review so it renders inline): path in your workdir or TMP.'),
    player: z.string().max(40).optional().describe("Instead of file (w4613): a commit (7 to 40 hex digits) whose game player this computer's shared player cache holds ready for its own OS. It is packed (player/ and build-manifest.json, about 750 MB for Windows) and comes back as an attachment that a computer of the same OS installs into its own player cache with fetch_attachment; give its id to request_pair's player. May return progress; call again to wait."),
  },
  /** docs/ffbox.md, "Players' reports". On a machine the portal fetches the report from FFBox and the daemon the files. */
  fetch_ffbox_report: {
    id: z.string().max(64).describe('The FFBox report id, e.g. "20261003T101500Z-desync-3a9f01c2d4".'),
    file: z.string().max(260).optional().describe('One file inside the zip, exactly as the report lists it (e.g. "logs/Player.log"). Default: the whole zip.'),
    diagnosis: z.string().max(120).optional().describe('Instead of the zip: one file FFBox\'s diagnosis of the report kept, by its name (e.g. "summary.md"); list_ffbox_files what "diagnosis" lists them.'),
    run: z.number().int().min(1).optional().describe('With diagnosis: which diagnosis run (default the newest that kept the file).'),
    game: z.enum(['ff', 'ffu', 'unknown']).optional().describe('ff: a Final Factory report (default). ffu: a Final Factory Universe (FFU) report, which FFBox keeps apart. unknown: one FFBox could not place.'),
  },
  /** docs/ffbox.md, "Release symbols and diagnosis files" (w1542). The portal asks FFBox; nothing on the machine is read. */
  list_ffbox_files: {
    what: z.enum(['symbols', 'reports', 'diagnosis', 'threads', 'open_threads', 'archived_threads']).describe('symbols: the release symbol store (every version, or with version its files). reports: players\' crash, desync and hang reports. diagnosis (needs id): the files FFBox\'s diagnosis of one report kept. threads: the Discord threads created in #bug-reports and dev_bug_reports between since and until, each with its URL, channel, title, created time, FFBox conversation id and verdict. open_threads: every open thread of #bug_reports, dev_bug_reports and #feedback_and_suggestions with its opening post (author, time, files, text), paged with offset and limit. archived_threads: the closed threads of #bug_reports or dev_bug_reports back to the oldest (February 2024), paged with before and limit; with thread, that thread\'s opening post and replies.'),
    version: z.string().max(64).optional().describe('symbols: one release\'s files, e.g. "1.0.0.0". reports: that game version exactly.'),
    commit: z.string().max(40).optional().describe('symbols: the builds made from this commit (7 to 40 hex digits).'),
    name: z.string().max(128).optional().describe('symbols: files whose name holds this, any case (e.g. "burst"); searches every version without version.'),
    platform: z.string().max(64).optional().describe('symbols: WindowsPlayer, OSXPlayer or LinuxPlayer. reports: the platform, any case.'),
    app: z.string().max(16).optional().describe('symbols: main or demo.'),
    id: z.string().max(64).optional().describe('reports: only this report. diagnosis, required: the report id, e.g. 20261003T101500Z-crash-3a9f01c2d4.'),
    kind: z.enum(['any', 'crash', 'desync', 'hang']).optional().describe('reports only (default any).'),
    game: z.enum(['ff', 'ffu', 'unknown']).optional().describe('reports only: ff, Final Factory\'s reports (default), ffu, Final Factory Universe\'s (FFU), which FFBox keeps apart, or unknown, those FFBox could not place.'),
    since: z.string().max(40).optional().describe('reports: received from this ISO time with a zone. threads: created from this ISO time with a zone, e.g. 2026-10-28T22:44:00Z (default 7 days ago).'),
    until: z.string().max(40).optional().describe('reports: received up to this ISO time with a zone. threads: created up to this time (default now).'),
    channel: z.string().max(64).optional().describe('threads and open_threads: one channel by its alias as the list shows it (default every bug channel; open_threads also the feedback channel). archived_threads: bug_reports (default) or dev_bug_reports.'),
    before: z.string().max(40).optional().describe('archived_threads: the next page, as the last one gave it: an ISO time with a zone (threads archived before it), or with thread a message id (the messages before it).'),
    after: z.string().max(25).optional().describe('archived_threads with thread: the messages after this message id, as the last page gave it.'),
    thread: z.string().max(25).optional().describe('open_threads: one thread by its Discord id, with its whole opening post (up to 4000 characters). archived_threads: that thread\'s messages, oldest first, open or closed.'),
    limit: rangedNumber(1, 500, 'How many (symbols default 200, reports default 20, threads default 200, open_threads default 20 and at most 50, archived_threads default 50 and at most 100); a page also stops at about 40 KB.').optional(),
    offset: rangedNumber(0, 100000, 'Skip this many, for the next page (the answer says it).').optional(),
  },
  /** docs/ffbox.md, "Release symbols and diagnosis files" (w1542). The portal fetches the parts from FFBox; the daemon the file. */
  fetch_ffbox_symbols: {
    file: z.string().max(128).describe('The symbol file\'s name as list_ffbox_files lists it, e.g. "lib_burst_generated.pdb", "UnityPlayer_Win64_x64_mono.pdb", "lib_burst_generated.sym", "UnityPlayer.dll".'),
    version: z.string().max(32).optional().describe('The release, e.g. "1.0.0.0". Give this or commit.'),
    commit: z.string().max(40).optional().describe('The build commit instead of the version (7 to 40 hex digits).'),
    platform: z.string().max(16).optional().describe('WindowsPlayer, OSXPlayer or LinuxPlayer, when the name is in more than one build.'),
    app: z.string().max(16).optional().describe('main or demo, when the name is in both.'),
    id: z.string().max(48).optional().describe('The debug id or code id, as list_ffbox_files lists it, when the name is in more than one build.'),
  },
  /** docs/intake.md, "Nightly e2e regressions" (w3939). The portal finds the fixture on the computer that holds the lab's, or in its store; the daemon puts it in the Inbox. */
  fetch_lab_fixture: {
    sha256: z.string().max(64).describe("The fixture's SHA-256, 64 hex digits, as the scenario's `source` gives it (scripts/nightly/scenarios/*.json)."),
    name: z.string().max(128).optional().describe("The file name the scenario names after lab: (e.g. w1440-lifesave-0.50.0.105.zip), checked against the fixture's."),
  },
  /** docs/ffbox.md, "Symbols of an urgent-lane build" (w1639). The portal sends the published archives to FFBox; nothing on the machine is read. */
  file_ffbox_symbols: {
    version: z.string().max(32).describe('The release, e.g. "1.0.0.3".'),
    entries: z
      .array(
        z.object({
          app: z.enum(['main', 'demo']),
          platform: z.enum(['WindowsPlayer', 'OSXPlayer', 'LinuxPlayer']),
          attachment: z.string().max(20).describe('The archive\'s attachment id from publish_attachment (att_...).'),
        }),
      )
      .max(6)
      .optional()
      .describe('One per build to file, as urgent_release.py lists them. Leave it out to see how an upload of this version stands.'),
  },
  /** docs/steam-upload.md (w5551): the daemon runs ffbox ffsteam.py with the build account's credential, which no worker holds. */
  steam_upload: {
    action: z.enum(['check', 'upload', 'status', 'install']).describe('check: can this computer log in to Steam (once every 10 min, or now with guard_code); install: set steamcmd up on this computer (a check or upload does it too when it is missing); upload: upload your release build; status: how the job stands.'),
    version: z.string().max(32).optional().describe('upload: the release, e.g. "1.0.0.12".'),
    app: z.enum(['main', 'demo']).optional().describe('upload: which Steam app (default main).'),
    sha: z.string().max(40).optional().describe('upload: the full commit built (the bump carrying cicd/release-lane.json).'),
    runs: z
      .object({ windows: z.string().max(400).optional(), mac: z.string().max(400).optional(), linux: z.string().max(400).optional() })
      .optional()
      .describe("upload: each platform's run folder (build-release.sh's: release.json, build.log, release/player), in your sandbox or temp folder."),
    live: z.string().max(40).optional().describe('upload: the Steam branch to set live, only the one the release names (development for a master main release, pre-release for a 0.50.x pre-1.0 main release); leave out for none.'),
    preview: z.boolean().optional().describe('upload: steamcmd --preview, a dry run that uploads nothing and sets nothing live.'),
    guard_code: z.string().max(8).optional().describe("check: the code from Steam Guard's email, when a check stopped for one."),
    job: z.string().max(40).optional().describe('status: a job id (default: the job running on this computer).'),
  },
  /** docs/ffbox.md, "Bug threads' files". On a machine the portal fetches the files from FFBox and the daemon puts them in the Inbox. */
  fetch_discord_thread_files: {
    thread: z.string().max(200).describe('The Discord thread: its URL, e.g. "https://discord.com/channels/530867164866150410/1558176042089447425" (a message link in it works), or its id.'),
    file: z.string().max(260).optional().describe('One file of the thread by its name, e.g. "BugReport_20261009_185502.zip". Default: every file of the thread.'),
    sha256: z.string().max(64).optional().describe('One file by its SHA-256 (from an earlier answer), for when the thread has two files of one name.'),
  },
  /** docs/ffbox.md, "History" (w4755). On a machine the portal pages FFBox's history into one JSONL file and the daemon puts it in the Inbox. */
  fetch_ffbox_history: {
    agent_class: z.string().max(32).optional().describe('The container class, default "ffagent"; "" is every class.'),
    after: z.number().int().min(0).optional().describe('Only conversations with an id above this (default 0): the `after` an earlier answer said to continue with.'),
    before: z.number().int().min(0).optional().describe('Only conversations with an id below this (default none).'),
    max_conversations: z.number().int().min(1).max(5000).optional().describe('Most conversations in the file (default 500, at most 5000).'),
    turns: z.number().int().min(0).max(20).optional().describe('Turns kept of each conversation, oldest first (default 10).'),
    chars: z.number().int().min(200).max(32000).optional().describe('Characters of each message or reply (default 4000).'),
    empty: z.boolean().optional().describe('Also the conversations that never ran a turn (default false).'),
  },
  /** docs/ffbox.md, "Posting as Max" (w901). FFBox posts; the daemon reads `file` on the machine and sends its content as text. */
  post_as_max: {
    channel: z.enum(POST_TARGETS).describe('Where to post. dev_patch_notes: a release\'s patch notes. dev_chat: the developers\' chat. agent_testing: a test channel. conversation: a conversation FFBox holds (a #bug-reports or dev_bug_reports thread, an #ask-assistant conversation), named by conversation or thread.'),
    text: z.string().max(2000).optional().describe('The message, at most 2000 characters. Give this or file.'),
    file: z.string().max(260).optional().describe('A file on this computer in your working folder or your own temp folder (TMP) whose content is the message (at most 16 KB and 2000 characters), e.g. Temp/post-0.50.0.94.md. Give this or text.'),
    skip_lines: z.number().int().min(0).max(20).optional().describe('With file: leave out its first N lines (a release-notes file starts with two lines that are not the post: skip_lines 2).'),
    thread: z.string().max(200).optional().describe("A Discord thread id of that channel; with channel conversation, the conversation's Discord thread (its id or URL)."),
    conversation: z.string().max(20).optional().describe("With channel conversation: FFBox's conversation id (ffbox_activity and FFBox's messages name it)."),
    key: z.string().max(80).optional().describe('The dedupe key: a message with the same key in the same place is posted once, and a repeat answers the first one\'s link. Required for dev_patch_notes: the release\'s version, e.g. 0.50.0.94.'),
    new_thread: z.string().max(100).optional().describe('agent_testing only, with no thread: a name; FFBox makes a thread off the posted message (it archives itself after a day), for trying a close where no player is.'),
    images: z.array(z.string().max(260)).max(4).optional().describe('Up to 4 PNG or JPEG images posted with the text (w2723): files on this computer in your working folder or your own temp folder (TMP), at most 4 MB each and 8 MB together, e.g. ["Temp/power-panel.png"]. Discord shows each under its file name. The text is still required.'),
  },
  /** docs/orchestrators.md, "Workers read the ledger" (w642). Read-only: the portal answers from the ledger (server/workRead.ts). */
  /** A worker's rules most tasks do not need (w1482, server/workerRules.ts). */
  read_rules: { topic: z.enum(WORKER_RULE_TOPICS).describe('cleanup, saves or unity: the topic your prompt names.') },
  read_work: {
    id: z.string().max(16).optional().describe('One request in full, e.g. "w631": yours, one yours names, or (with a ledger-read grant) any open or stalled one.'),
    all: z.boolean().optional().describe("List the ledger's open and stalled requests, not only yours and the ones they name. Needs a ledger-read grant on one of your open requests."),
    status: z.enum(['open', 'stalled', 'open_and_stalled', 'any']).optional().describe('Default: any for your own list, open_and_stalled with all (any is refused there).'),
    state: z
      .union([LIVE_STATE, z.array(LIVE_STATE).min(1).max(WORK_LIVE_STATES.length)])
      .optional()
      .describe('Only requests in these live states: working (mid-turn, or between turns with a running job or bench ticket), sleeping (waiting only on a timer: a worker check-in ahead or a time-only gate), waiting (on input: a person must act), queued (capacity only, or not decided by the dispatcher yet), blocked (on a thing: another request, a deploy, a machine, a usage limit, a lock, CI), paused (its worker set it aside for another request), followup (merged, follow-up pending), stalled.'),
    person: z.string().max(64).optional().describe('Only the requests of this person (user id or display name).'),
    offset: rangedNumber(0, undefined, 'Skip this many matching requests (the next page).').optional(),
    limit: rangedNumber(1, 50, 'Requests per page, default 20; a page also stops at 40,000 characters.').optional(),
  },
  /** w4497 (docs/orchestrators.md "Workers read the ledger"): any session's transcript, read-only; every worker's since w4528. */
  agent_transcript: {
    session_id: z.string().max(80).optional().describe('The session id (from search_transcripts). Required; `session` is taken for it.'),
    // w7018: 27 calls in a week (2026-11-22..29) failed on "session" or "limit" for these, as search_transcripts names them.
    session: z.string().max(80).optional().describe('Same as session_id.'),
    last: rangedNumber(5, 400, 'How many events (default 40).').optional(),
    limit: rangedNumber(5, 400, 'Same as last.').optional(),
    full_text: z.boolean().optional().describe('Longer cuts of each message and tool call (default: assistant text 600 characters, tool input 120).'),
    summary: rangedNumber(1, undefined, "An orchestrator's compaction summary in place of its events, with each section's size: 1 the latest, 2 the one before (w10887).").optional(),
    offset: rangedNumber(0, undefined, 'With summary: from this character (the next page).').optional(),
    ...TRANSCRIPT_WINDOW_SCHEMA,
  },
  /** w4497: full-text search over every agent's transcript, read-only; every worker's since w4528. */
  search_transcripts: {
    query: z.string().min(1).max(400).describe('All words must match; "quoted phrases" stay together.'),
    sandbox: z.string().max(80).optional().describe('Only this sandbox ("beast/slot3").'),
    machine: z.string().max(40).optional().describe('Only this machine.'),
    agent: z.string().max(120).optional().describe('A session id, standing agent id or part of a title.'),
    since: z.string().max(40).optional().describe('From this ISO time or date (a time window with until).'),
    until: z.string().max(40).optional().describe('Up to this ISO time or date.'),
    limit: rangedNumber(1, 100, 'Default 30.').optional(),
  },
  /** w4531 (docs/orchestrators.md "Where a request's wall time went"): wall time of the last finished requests, with ledger and transcript grants. */
  work_timing: {
    last: rangedNumber(1, 300, 'How many finished requests, newest first by close time; default 50.').optional(),
    until: z.string().max(40).optional().describe('Only requests closed before this ISO time (an earlier window to compare with).'),
    rows: z.boolean().optional().describe('Also one line per request: its wait, its work and its top causes.'),
  },
  /** docs/spend.md "The export" (w2653): the spend record as CSV, read-only, with a spend-read grant. */
  spend_export: {
    view: z.enum(EXPORT_VIEWS).optional().describe('summary (default), requests, sessions or turns.'),
    since: z.string().max(40).optional().describe('An ISO time with a zone (2026-10-24T07:20:00Z) or a UTC date; default 7 days before until.'),
    until: z.string().max(40).optional().describe('An ISO time with a zone or a UTC date, not included; default now.'),
    group_by: z.enum(EXPORT_GROUPS).optional().describe('view turns: request (default), session, model, effort, role, day, or none for one row per turn.'),
    role: z.enum(EXPORT_ROLES).optional().describe('Only sessions or turns of this role: worker, dispatcher, personal (a person\'s orchestrator), ops, standing.'),
    offset: rangedNumber(0, undefined, 'Rows to skip (the next page: the answer says which offset).').optional(),
    limit: rangedNumber(1, 2000, 'Rows per page, default 500; a page also stops at 40,000 characters.').optional(),
  },
  /** docs/reports.md (w2541): a request's result written down as a report, kept in the portal and shown on its Reports tab. */
  file_report: {
    title: z.string().min(1).max(200).describe('What it is about, in a few words: "Late-game frame time on M3".'),
    kind: z.enum(REPORT_KINDS).describe('analysis, profile, investigation, root-cause, design, research or other.'),
    body: z.string().min(1).max(MAX_REPORT_BODY).describe('The whole result as Markdown: the question, the findings, the numbers with their labels (measured, sourced, guess), what it recommends. Stills and clips from publish_review as ![what it shows](<path>): they are copied into the report and kept with it.'),
    id: z.string().max(12).optional().describe('Revise this report (r12) of your request: a new revision, the older text kept.'),
    note: z.string().max(500).optional().describe('With id: what changed ("added the BEAST numbers").'),
    request: z.string().max(16).optional().describe('The request it is the result of, when you are on more than one ("w2531").'),
    attachments: z.array(z.string().max(40)).max(20).optional().describe('Attachment ids from publish_attachment (a capture, a data file) to keep with it.'),
    review: z.string().max(300).optional().describe('w5223: what a person must review in it, when that is more than a question ("approve the $412 rented scale run"). Without it and with no report asked for, it files as a worker note people do not see by default; a cost estimate always shows.'),
  },
  read_report: {
    id: z.string().max(12).describe('The report, e.g. "r12".'),
    rev: z.number().int().min(1).optional().describe('An older revision (1 is the first); default the latest.'),
  },
  list_reports: REPORT_FILTER,
  test_history: TEST_HISTORY_ARGS,
  /** docs/portal-logs.md (w920). Read-only: the portal answers from a fixed list of sources (server/portalLogs.ts). */
  portal_logs: {
    source: z.string().max(40).optional().describe('What to read (journal, portal, updater, health, cleanup, update_result, update_verified, update_prepared, update_verifying, machine_rollout, auto_deploy, unit_watchdog, coordinator_context, bench_hours). Absent: the list of sources and what is there now.'),
    machine: z.string().max(41).optional().describe('cleanup and bench_hours: a machine id ("lothdesktop", "m5"); absent: the portal host\'s own passes (cleanup) or every machine (bench_hours).'),
    since: z.string().max(40).optional().describe('journal, cleanup and bench_hours: an ISO time with a zone, e.g. 2026-10-10T18:50:00Z. The journal defaults to the last hour.'),
    until: z.string().max(40).optional().describe('journal, cleanup and bench_hours: an ISO time with a zone. Default: now.'),
    grep: z.string().max(200).optional().describe('Only lines containing this text, any case.'),
    regex: z.string().max(100).optional().describe('Only lines matching this pattern of at most 100 characters, any case (no quantified group, backreference or lookaround).'),
    limit: rangedNumber(1, 2000, 'Lines per page, default 200; a page also stops at 48,000 characters.').optional(),
    offset: rangedNumber(0, undefined, 'Matching lines to skip (the next page: the answer says which offset).').optional(),
  },
} satisfies Record<string, z.ZodRawShape>;

export type CatalogTool = keyof typeof CATALOG;
export type ToolHandler = (args: Record<string, unknown>) => Promise<string>;

/** The spec's commit identity as git env, for every clone the agent makes or touches (w3093). */
/**
 * w17: the privacy guard's view of this machine for a worker (server/privacyGuard.ts): its home folder, the folders it may
 * always name (its sandbox, temp folder, worker install, skills, Claude config, protected and granted folders) and the
 * other factories' installs beside it.
 */
function privacyContext(g: LaunchSpec['guard'], env: Record<string, string | undefined>): Omit<PrivacyContext, 'cwd'> {
  const home = os.homedir();
  const allow = [g.ownPath, env.TMPDIR, env.TEMP, env.TMP, g.workerRoot, env.FF_SKILLS, env.CLAUDE_CONFIG_DIR, ...g.protectedPaths, g.mainClone?.path, g.daemonReads?.dir];
  return { win: process.platform === 'win32', home, allow: allow.filter((x): x is string => !!x), installs: factoryInstalls({ home, ...(g.workerRoot ? { workerRoot: g.workerRoot } : {}) }) };
}

/**
 * w7343: the isolation variables of a sandbox agent (server/workerIsolation.ts) under the daemon's workerIsolation
 * (ISOLATION_VAR): its own home and configs are made here, outside every fence; one that cannot be made leaves the parts
 * that need it off for this launch, with a line on the host's log.
 */
export function workerIsolationFor(sandbox: string, processEnv: NodeJS.ProcessEnv, env: Record<string, string | undefined>, root: string, identity?: { name: string; email: string }, personHome = os.homedir()): Record<string, string> {
  const parts = isolationParts(processEnv[ISOLATION_VAR]);
  if (!parts.size) return {};
  let home: WorkerHome | undefined;
  if (parts.has('configs') || parts.has('home')) {
    try {
      home = ensureWorkerHome(root, sandbox, identity, { personHome, warn: (line) => console.warn(line) });
    } catch (e) {
      console.warn(`worker isolation: no home of its own for ${sandbox} (${(e as Error).message}): its gitconfig, gh, npm and HOME stay as before for this launch (w7343)`);
    }
  }
  return isolationEnv({ parts, env, root, ...(home ? { home } : {}), identity: !!(identity?.name && identity.email), personHome, warn: (line) => console.warn(line) });
}

/** The temp folder variables of an environment (TMP, TEMP, TMPDIR, FF_SYSTEM_TMPDIR), those that are set. */
function tempVarsOf(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(['TMP', 'TEMP', 'TMPDIR', 'FF_SYSTEM_TMPDIR'].flatMap((k) => (env[k] ? [[k, env[k]!]] : [])));
}

function publicGitEnvFor(spec: LaunchSpec, baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  return spec.publicGit ? gitIdentityEnv(spec.publicGit, baseEnv) : {};
}

// In a file of its own with no imports: the deploy scripts use it before any npm package is there (w11642).
export { GITHUB_HELPER, githubCredentialEnv };

/**
 * The git credential helper for a Low worker with no vault GitHub token (w5430): the daemon set GH_CONFIG_DIR to the
 * machine's own gh login (machine/lowIntegrity.ts lowEnv), and git asks gh for it (`gh auth git-credential`). The machine's
 * own helpers are cleared for https://github.com, since Git Credential Manager's cannot answer at Low ("could not read
 * Username", measured w5427). Appended after the entries already in `prior`, like githubCredentialEnv.
 */
export const GH_LOGIN_HELPER = '!gh auth git-credential';
export function ghLoginCredentialEnv(prior: Record<string, string | undefined>): Record<string, string> {
  const n = Number(prior.GIT_CONFIG_COUNT ?? 0) || 0;
  return {
    [`GIT_CONFIG_KEY_${n}`]: 'credential.https://github.com.helper',
    [`GIT_CONFIG_VALUE_${n}`]: '',
    [`GIT_CONFIG_KEY_${n + 1}`]: 'credential.https://github.com.helper',
    [`GIT_CONFIG_VALUE_${n + 1}`]: GH_LOGIN_HELPER,
    GIT_CONFIG_COUNT: String(n + 2),
  };
}

/**
 * Git settings that outrank the repository's own config, for a standing agent (w5514). A standing agent may Write files in
 * its folder, so it could write a clone's config, or a folder shaped like a bare repository, naming a program; the next
 * allowed `git status`, `log` or `fetch` would run it. Command-scope config (GIT_CONFIG_COUNT) beats every config file, so
 * these keys hold whatever the repository says: no implicit bare repositories, no fsmonitor program, no hooks, the plain
 * pager, no ext:: transport. Keys a repository names freely (`diff.<driver>.textconv`, `filter.<driver>.clean`) cannot be
 * overridden here, so the standing guard also refuses writes into `.git` (standingGuard.ts gitMetadataProblem).
 * `diff.external` is left out: an empty value makes every `git diff` fail ("cannot run", measured on git 2.50.1), and
 * only a repository's config, which the guard keeps the agent from writing, could set it.
 * GIT_CONFIG_NOSYSTEM drops the system config, except on Windows, where Git for Windows keeps its TLS backend and
 * credential manager there; nobody but an administrator writes that file on any platform. Appended after `prior`'s entries.
 */
export const STANDING_GIT_CONFIG: [string, string][] = [
  ['safe.bareRepository', 'explicit'],
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.pager', 'cat'],
  ['protocol.ext.allow', 'never'],
];
export function standingGitEnv(prior: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const n = Number(prior.GIT_CONFIG_COUNT ?? 0) || 0;
  const env: Record<string, string> = {};
  STANDING_GIT_CONFIG.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${n + i}`] = k;
    env[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  env.GIT_CONFIG_COUNT = String(n + STANDING_GIT_CONFIG.length);
  if (platform !== 'win32') env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

/**
 * SDK options for a spec. `handlers` answers the spec's MCP tools; `processEnv` is the environment to start from (without its
 * credentials for spec.login); `editorRunning`, for a machine sandbox, says whether its editor is up (raw branch switches are
 * refused then).
 */
export function buildOptions(spec: LaunchSpec, handlers: Partial<Record<CatalogTool, ToolHandler>>, processEnv: NodeJS.ProcessEnv = process.env, editorRunning?: () => boolean, junctionRmLog?: (line: string) => void): Options {
  // w5305: the worker root's own Claude Code folder, never the legacy ~/.claude for want of plugins (w11567, server/claudeHome.ts).
  // w5543: a launch that is not a sandbox's runs at Medium, outside every worker fence: the Medium agents' folder instead.
  // w5616: a sandbox agent, with daemon.json slotClaudeHome on, starts in its slot's own home once that is ready; the home is
  // made (or its projects link put back) here, outside every fence, and a failure leaves it on the shared home as before.
  if (spec.sandbox && slotHomeMode(processEnv[SLOT_HOME_VAR]) !== 'off' && processEnv[WORKER_VAR]) {
    try {
      ensureSlotHome(processEnv[WORKER_VAR], spec.sandbox, processEnv[LEGACY_VAR], Date.now(), processEnv[MEDIUM_VAR]);
    } catch {
      // not ready, so agentClaudeEnv keeps the shared home
    }
  }
  const baseEnv = agentClaudeEnv(spec.login ? usageEnv(processEnv) : processEnv, spec.env, undefined, !spec.sandbox, spec.sandbox);
  const g = spec.guard;
  // w7344: daemon.json workerSsh, put in the run's spec env by its daemon (machine/daemon.ts runSpec, server/workerSsh.ts).
  const sshRefused = workerSshMode(spec.env?.[WORKER_SSH_VAR]) === 'refuse';
  // Git fails fast instead of waiting on a credential prompt nobody will answer.
  // w5559: no path to the machine's own Claude login (FF_CLAUDE_LEGACY_DIR) reaches the agent (claudeHome.ts withoutLoginPaths).
  // w11878: every agent's shell, last of all: no game it starts talks to Steam (shared/noSteam.ts).
  const agentEnv = withNoSteam(withoutLoginPaths((() => {
    // w2012: a sandbox worker learns where the ff-agents scripts are (FF_SKILLS), read on this machine at launch, so it never
    // searches the disk for ui_look.py or pr_evidence.py (server/pluginPaths.ts).
    // w5870: a launch that is not a sandbox's never falls back to the old checkout workers write.
    // w11567: read from the legacy folder's plugins while the workers' folder has none.
    const plugins = localPluginEnv(pluginClaudeEnv(baseEnv), g.workerRoot, !spec.sandbox);
    const env: Record<string, string | undefined> = { MCP_TIMEOUT: '120000', ...baseEnv, ...plugins, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...publicGitEnvFor(spec, baseEnv), ...spec.env };
    // w7343: a sandbox worker's own home and configs, not the person's profile (daemon.json workerIsolation).
    if (spec.sandbox && g.workerRoot) Object.assign(env, workerIsolationFor(spec.sandbox, processEnv, env, g.workerRoot, spec.publicGit));
    // A vault GitHub token (GH_TOKEN): gh reads it itself; git gets a helper that reads it (githubCredentialEnv).
    // w5430: a Low worker's gh login (GH_CONFIG_DIR from lowEnv); a GitHub App run keeps its own helper.
    const cred = spec.env?.GH_TOKEN ? { ...env, ...githubCredentialEnv(env) } : spec.env?.GH_CONFIG_DIR && !env.FF_GH_APP_HELPER ? { ...env, ...ghLoginCredentialEnv(env) } : env;
    // w5514: a standing agent's git ignores what a repository's own config says about programs to run (standingGitEnv).
    const git = g.standing ? { ...cred, ...standingGitEnv(cred) } : cred;
    // w7344: under daemon.json workerSsh refuse, git never goes over ssh (server/workerSsh.ts workerSshGitEnv).
    if (!sshRefused) return git;
    const out: Record<string, string | undefined> = { ...git, ...workerSshGitEnv(git) };
    for (const k of WORKER_SSH_DROPPED) delete out[k];
    // The PATH barrier (server/workerSsh.ts ensureSshRefuse): a refusing ssh, scp and sftp first on PATH and, after the
    // Bash tool's login profile, again from CLAUDE_ENV_FILE. Made by this host, outside every fence, in a folder workers
    // cannot write. A folder that cannot be made starts no worker (fails closed, w7375's review): the way back is
    // ops_worker machine_update worker_ssh off.
    if (g.workerRoot) {
      let made: { dir: string; envFile: string };
      try {
        made = ensureSshRefuse(g.workerRoot, out.CLAUDE_ENV_FILE);
      } catch (e) {
        throw new Error(`worker ssh (w7344, daemon.json workerSsh refuse): the refusing ssh folder could not be made, so no worker starts: ${(e as Error).message}. The way back: ops_worker machine_update worker_ssh off`);
      }
      Object.assign(out, sshRefusePathEnv(out, made.dir, made.envFile));
    }
    return out;
  })()));
  // w3758: a worker with a vault GitHub token keeps the token's last calls for the portal's CI waits and merges, and hears
  // when one command of its own spent hundreds of them (server/ghSpendHook.ts).
  // w9813: and its commands that would fan GitHub calls out in parallel are refused (server/ghFanOut.ts).
  const spend = spec.env?.GH_TOKEN ? ghSpendHooks(rateLimitReader(spec.env.GH_TOKEN), Date.now, { env: agentEnv }) : undefined;
  const hooks = [
    failClosed('command', sandboxGuard({
      sandboxId: g.id,
      sandboxPath: g.ownPath,
      protectedPaths: g.protectedPaths,
      gameRepos: g.gameRepos,
      denyToolPrefixes: g.denyToolPrefixes,
      publicIdentity: g.publicIdentity,
      workerRoot: g.workerRoot,
      tmpWriteEnforce: g.tmpWriteFence === 'on',
      ffuSlotEnforce: g.ffuSlotFence === 'on',
      junctionRmEnforce: g.junctionRmFence === 'on',
      // w11186: the computer owner's own block on forced deletes gives way inside this worker's temp folder only.
      ...(spec.sandbox ? { denyRules: () => denyRules(path.join(agentEnv.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json')) } : {}),
      ...(g.daemonReads ? { daemonReads: g.daemonReads } : {}),
      mainClone: g.mainClone,
      ...(g.ownerOnlyRepos?.length ? { ownerOnlyRepos: g.ownerOnlyRepos } : {}),
      ...(g.privacy ? { privacy: privacyContext(g, agentEnv) } : {}),
      ...(sshRefused ? { workerSsh: true } : {}),
      editorRunning,
      // w6266: the junction rm warning's line goes to a log that outlasts the host (the 'junctionRm' signal), not host.log.
      ...(junctionRmLog ? { log: junctionRmLog } : {}),
      // w4136: a rerun of a job whose runner's machine dropped from the portal at the job's end passes (server/rerunGuard.ts).
      ...(handlers.portal_logs ? { machineDrops: portalDropReader(handlers.portal_logs) } : {}),
      // The shell's own variables, so `cd $TMPDIR/ffbox && git push origin HEAD:master` is read where it goes (w1132).
      env: agentEnv,
      // w1750: no player or screen grab beside another worker's timed run; the worker's own session passes.
      ...(g.workerRoot ? { benchBusy: () => foreignTimedHold(g.workerRoot, agentEnv.FF_SESSION_ID) } : {}),
      // w1894: no player or screen grab while a person plays the game on this machine.
      ...(g.workerRoot ? { personBusy: () => personHoldReason(g.workerRoot) } : {}),
      // w3740: no game player for a request whose player or timed leg here last took the machine down, until a person says yes.
      ...(g.workerRoot ? { crashHeld: () => readCrashHold(g.workerRoot, agentEnv.FF_SESSION_ID) } : {}),
      // w9771: enforce noGpuWork, noLoadTests, and refused exclusive bench-lock guards (even when a brief names this machine).
      ...(g.workerRoot ? { workBars: () => readWorkBars(g.workerRoot), benchRefusal: () => readBenchRefusal(g.workerRoot, agentEnv.FF_SESSION_ID) } : {}),
      // w1829: no Unity MCP call into an editor another worker's timed run closed; it says why and when it comes back.
      ...(g.workerRoot ? { benchClosed: () => closedRefusalFor(g.workerRoot, g.id) } : {}),
      // w1923: no timing measurement (an editor snippet reading a clock, a Performance test, a profiler capture) without an
      // exclusive bench ticket of the worker's own session.
      ...(g.workerRoot ? { timingHold: () => ownTimedHold(g.workerRoot, agentEnv.FF_SESSION_ID), session: agentEnv.FF_SESSION_ID, host: os.hostname().split('.')[0].toLowerCase() } : {}),
      // w1969: on a big computer, no exclusive timing ticket before the worker asked timed_place where its leg runs.
      ...(g.workerRoot ? { timedAsk: () => readTimedAsk(g.workerRoot, agentEnv.FF_SESSION_ID) } : {}),
    }), g.guardErrors),
    ...(g.standing ? [failClosed('standing-worker', standingGuard(g.standing), g.guardErrors)] : []),
    ...(spend ? [failClosed('GitHub spend', spend.pre, g.guardErrors)] : []),
  ];
  // w1628: a sandbox's editor compiles, imports and runs tests only in its turn in the machine's bench queue, never
  // beside a timed leg (machine/editorBenchGate.ts). Its own matcher, so it may wait longer than a plain hook. Its tickets
  // carry the worker's session, so they queue at its request's priority (w1628).
  const editorGate = editorRunning && g.workerRoot ? editorBenchGateFor({ sandboxId: g.id, sandboxPath: g.ownPath, root: g.workerRoot, ...(agentEnv.FF_SESSION_ID ? { env: { ...process.env, FF_SESSION_ID: agentEnv.FF_SESSION_ID } } : {}) }) : undefined;
  const mcpServers: NonNullable<Options['mcpServers']> = {};
  // w7343: with worker isolation on, every stdio MCP server gets the agent's own temp folders too (its own env wins).
  const mcpTemp = spec.sandbox && isolationParts(processEnv[ISOLATION_VAR]).size ? tempVarsOf(agentEnv) : {};
  for (const [name, srv] of Object.entries(spec.stdioMcp ?? {})) {
    const env = srv.env || Object.keys(mcpTemp).length ? { ...mcpTemp, ...srv.env } : undefined;
    mcpServers[name] = { type: 'stdio', command: srv.command, args: srv.args, ...(env ? { env } : {}) };
  }
  if (spec.mcp) {
    mcpServers[spec.mcp.server] = createSdkMcpServer({
      name: spec.mcp.server,
      version: '1.0.0',
      // A tool this code does not know (a newer portal talking to an older daemon) is left out, not fatal.
      tools: spec.mcp.tools.filter((t) => (t.name in CATALOG ? true : (console.warn(`launch: no tool "${t.name}" in this version; left out`), false))).map((t) =>
        tool(t.name, t.description, CATALOG[t.name], async (args: Record<string, unknown>) => {
          const h = handlers[t.name];
          try {
            if (!h) throw new Error(`${t.name} is not available here`);
            return { content: [{ type: 'text' as const, text: await h(args) }] };
          } catch (e) {
            return { content: [{ type: 'text' as const, text: `ERROR: ${(e as Error).message}` }], isError: true };
          }
        }, { ...(t.alwaysLoad ? { alwaysLoad: true } : {}), ...(t.searchHint ? { searchHint: t.searchHint } : {}) }),
      ),
    });
  }
  let allowedMcp: Partial<ReturnType<typeof mcpListSettings>> = {};
  if (spec.mcpAllow) {
    const list = mcpAllowlist(Object.keys(mcpServers), spec.cwd, agentEnv);
    allowedMcp = mcpListSettings(list, spec.cwd, spec.mcpAllow === 'connectors');
    const { leftOut } = list;
    // A strict session never loaded the home's own servers, so there is nothing to tell.
    if (leftOut.length && !spec.strictMcp) console.warn(`launch: ${g.id}: MCP servers this computer names that FF Factory did not start with this session: ${leftOut.join(', ')} (config sessionTools "all" loads them, w11747)`);
  }
  return {
    cwd: spec.cwd,
    model: spec.model,
    effort: spec.effort,
    settingSources: spec.settingSources,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: spec.append },
    ...(spec.tools ? { tools: spec.tools } : {}),
    ...(spec.disallowedTools ? { disallowedTools: spec.disallowedTools } : {}),
    settings: { cleanupPeriodDays: KEEP_TRANSCRIPT_DAYS, ...spec.settings, ...allowedMcp },
    strictMcpConfig: spec.strictMcp,
    mcpServers,
    ...(spec.maxBudgetUsd !== undefined ? { maxBudgetUsd: spec.maxBudgetUsd } : {}),
    hooks: {
      PreToolUse: [{ hooks }, ...(editorGate ? [{ matcher: 'mcp__UnityMCP__.*', hooks: [failClosed('editor queue', editorGate.hook, g.guardErrors, undefined, 'editor')], timeout: GATE_HOOK_TIMEOUT_S }] : [])],
      // w2014: the read-chain pilot's one line after five reads or searches in a row.
      ...(spec.readChainNudge || spend ? { PostToolUse: [{ hooks: [...(spec.readChainNudge ? [readChainHook()] : []), ...(spend ? [spend.post] : [])] }] } : {}),
    },
    env: agentEnv,
    ...(spec.claudeExecutable ? { pathToClaudeCodeExecutable: spec.claudeExecutable } : {}),
    ...(spec.fence ? { spawnClaudeCodeProcess: fenceSpawner(spec.fence) } : {}),
    ...(spec.transcriptLabels && process.platform === 'win32' ? { spawnClaudeCodeProcess: lowTranscriptSpawner() } : {}),
    ...(spec.writeLock && process.platform === 'linux' ? { spawnClaudeCodeProcess: writeLockSpawner(spec.writeLock, { transcripts: spec.writeLockTranscripts, ...(spec.writeLockSlotClaude ? { slotClaude: spec.writeLockSlotClaude } : {}) }) } : {}),
  };
}

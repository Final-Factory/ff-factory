// The wire contract between the server and the web UI. Both sides import this file; keep it
// free of runtime code other than constants so the browser bundle and Node's type stripping
// can both load it.
import type { HeldNotice } from './heldNotices.ts';
import type { TurnUsage } from './spend.ts';
import type { GithubPermissionId } from './githubRequirements.ts';
import type { SteamClient } from './steam.ts';
import type { SelfRebootInfo } from './selfReboot.ts';
import type { DesktopSession } from './desktop.ts';
import type { MachineBaseline } from './machineBaseline.ts';
import type { MachineConfigReport } from './machineConfig.ts';
import type { Answered } from './replies.ts';
import type { Ask } from './ask.ts';
import type { LostCheckIn } from './lostCheckIn.ts';
import type { ProjectLink } from './projectLink.ts';

/** 'blocked': the editor is alive but stuck on a modal dialog, or silent for too long while starting (see unity.blocked). */
/** A working tree's real state, read from git (docs: server/gitStatus.ts). */
export interface GitStatus {
  /** The branch actually checked out now ("detached HEAD" when none). */
  branch: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  /** Changed tracked files, and untracked ones. */
  dirty: number;
  untracked: number;
  head?: { sha: string; subject: string; date: string };
  /** The open PR from this branch, if any (gh). */
  pr?: { number: number; url: string; title: string; draft: boolean };
  at: string;
}

export type UnityState = 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed' | 'blocked';

/** Why an editor is blocked (docs/unity-dialogs.md). */
export interface UnityRestart {
  at: string;
  /** Why: "hung: the Unity MCP bridge has not answered for 11 min …", "crashed: …", or "asked for". */
  reason: string;
  /** Started by the hang/crash watch (counts toward its limit), not by a tool. */
  auto: boolean;
}

export interface UnityBlocked {
  reason: 'dialog' | 'stalled' | 'elevated' | 'restart-limit';
  /** The dialog, when reason is 'dialog'. */
  title?: string;
  text?: string;
  buttons?: string[];
  /** KNOWN_DIALOGS id, when the dialog is a known one. */
  dialogId?: string;
  /** What it means and what to do. */
  advice?: string;
  /** Only a person at the desktop can resolve it (server/watchdog.ts agentAnswers); otherwise its agents are asked. */
  person?: boolean;
  since: string;
  /** The state to return to once the dialog is gone or the log moves again. */
  resumeState: 'starting' | 'running';
}

/** A dialog the watchdog closed by pressing its safe button. */
export interface UnityDismissal {
  at: string;
  title: string;
  button: string;
  /** 'agent': pressed by an agent through the unity tool's answer_dialog; absent: by the watchdog itself. */
  by?: 'agent';
}

/**
 * 'cleanup' (w898): the released sandbox's Library caches (BuildCache, BurstCache) are being trimmed before it goes to the next
 * worker. Not free, takes no agent and no editor; it goes back to 'ready' by itself when the trim ends or times out.
 */
export type SandboxStatus = 'creating' | 'ready' | 'error' | 'deleting' | 'cleanup';

export interface Sandbox {
  id: string;
  name: string;
  /** Git branch checked out in this sandbox's worktree. */
  branch: string;
  /** What the branch was created from (e.g. "origin/master"). */
  base: string;
  /** Absolute worktree path on the host. */
  path: string;
  /** Free-text purpose, set by whoever created it ("spec 098", "shader work"). */
  purpose: string;
  status: SandboxStatus;
  /** Human-readable progress line while creating/deleting, or the error when status=error. */
  statusDetail?: string;
  createdAt: string;
  unity: {
    state: UnityState;
    pid?: number;
    startedAt?: string;
    logPath?: string;
    detail?: string;
    blocked?: UnityBlocked;
    /** Dialogs the watchdog dismissed for this editor, newest last (capped). */
    dismissed?: UnityDismissal[];
    /** Restarts of this sandbox's editor after a hang or crash (auto) or through the tools, newest last (capped). */
    restarts?: UnityRestart[];
  };
  /** Session ids (worker agents) that belong to this sandbox, newest last. */
  sessionIds: string[];
  /** Refreshed from git on a timer and after agent turns. */
  git?: GitStatus;
}

/** ops: the one orchestration worker in the portal VM (w597, docs/ops-worker.md). */
export type SessionKind = 'orchestrator' | 'worker' | 'standing' | 'ops';

/**
 * What an orchestrator is (docs/orchestrators.md): the portal's one dispatcher, which owns every tool that changes
 * something, or a person's own orchestrator, which talks with that person and files work requests with the dispatcher.
 */
export type OrchestratorRole = 'dispatcher' | 'personal';

/**
 * A person FF Factory knows: a login (data/users.json). `userId` is the login name, which never changes; it is
 * what FFBox maps to the account it bills (docs/ffbox-connector-contract.md, `requestedBy`).
 */
export interface Requester {
  userId: string;
  displayName: string;
}

/** owner: runs this portal (Ben). member: a teammate with a login (Lothsahn). Roles are recorded; enforcing them is a later phase. */
export type UserRole = 'owner' | 'member';

export interface UserInfo extends Requester {
  role: UserRole;
  /** w8945: holds the portal grant (auth.ts portalRole): has a portal orchestrator at the hub. Only the hub sets it. */
  portal?: true;
}

export type SessionStatus =
  | 'starting'
  | 'running' // a turn is in flight
  | 'idle' // waiting for the next message
  | 'waiting_permission'
  | 'stopped' // process not running; can be resumed by sending a message
  | 'error';

/** The Agent SDK's reasoning effort (Options.effort). */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORT_LEVELS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'auto';

export interface PendingPermission {
  requestId: string;
  toolName: string;
  input: unknown;
  /** Why it is being asked (blocked path, etc.), when the SDK says. */
  reason?: string;
  /**
   * w5914: a shell command the worker asked again after FF Factory's nudge toward another route (server/bashNudge.ts):
   * its "no other route" reason when it gave one, and the route key its route request is filed and de-duplicated by.
   */
  noRoute?: { reason?: string; key: string };
  createdAt: string;
}

/** A message from another person, unread in its recipient's chat (SessionInfo.personMessages, w1546). */
export interface PersonMessageMark {
  /** Absent on marks saved before w1546, which `at` stands in for. */
  id?: string;
  from: Requester;
  at: string;
  /** The sender's words as their orchestrator wrote them (at most PERSON_MESSAGE_CHARS); absent before w1546. */
  text?: string;
  /** The recipient's own messages these words answer (w2758, shared/replies.ts Answered), quoted over them in the bubble. */
  answers?: Answered[];
}

/** A message of the person's own orchestrator that waits for them (SessionInfo.forYou, w3253, shared/forYou.ts). */
export interface ForYouMark {
  /** forYouId(seq). */
  id: string;
  /** The orchestrator's message in its chat. */
  seq: number;
  at: string;
  /** Its words without the mark, at most FOR_YOU_CHARS. */
  text: string;
}

/** Why a worker must stay stopped (w11621, shared/noResume.ts). `tookOver`: the worker that does its work now. */
export interface NoResume {
  reason: string;
  by: string;
  at: string;
  tookOver?: string;
  /**
   * w11797: set by a move of its requests (stop_agent move_to), in the same step. Its messages go to the workers that have them
   * once those began, and the mark ends by itself when a request is its again.
   */
  move?: true;
}

export interface SessionInfo {
  id: string;
  kind: SessionKind;
  sandboxId?: string;
  /** The standing agent that owns this session (kind 'standing'). */
  standingId?: string;
  /** Set when the session runs on a machine (docs/machines.md) rather than on this host. */
  machineId?: string;
  /** With machineId: the machine sandbox it works in (docs/machines.md, "Machine sandboxes"), not the machine's main clone. */
  machineSandbox?: string;
  /** Retired (w575): the label an agent gave its sandbox or machine with set_label. Old records may still carry it. */
  label?: string;
  labelAt?: string;
  title: string;
  status: SessionStatus;
  statusDetail?: string;
  /** w1969: the worker's last timed_place verdict, kept with the session so a portal restart does not drop it (w1829). */
  timedVerdict?: TimedVerdict;
  /**
   * w2660: the closed request a person's follow-up (message_agent) was about, while the worker serves no open one. Its
   * timed work attaches to it: its bench tickets carry it, timed_place's "here" reaches the machine's guard, and a hand-off
   * (a timed leg, blocked_on, request_pair) reopens it (Orchestrators.followUpRequest). Holds FOLLOW_UP_TIMED_MS.
   */
  followUpOn?: { id: string; at: string; by: string };
  model?: string;
  /**
   * w8703: why a worker's model does not follow its person's default model (Settings, "Claude pool"): "asked", a person
   * named it (a dashboard start on another model, or start_agent with model_reason "asked: <their words>"); "auto", it was
   * started for nobody (the dispatcher's own start with no request) and stays on Auto. Absent: its next process starts on
   * its person's default model when that differs from the one it runs on (server/workerModel.ts workerModelWant).
   */
  modelPinned?: 'asked' | 'auto';
  /** w9100: started as a small task (start_agent "small: <why>"): its model follows its person's small-task list, not Workers. */
  modelList?: 'small';
  /**
   * w8703: the model Auto gives this worker (config defaultModel, or the model it ran on before its person's default model
   * moved it), kept while a default model forces another, so a return to Auto moves it back.
   */
  modelAuto?: string;
  permissionMode: PermissionMode;
  /** Reasoning effort for this session's model; unset = the server default (config worker.effort). */
  effort?: EffortLevel;
  /** The Claude Code session id, used to resume after a restart. */
  sdkSessionId?: string;
  /**
   * w8996: the runtime a coordinator's sdkSessionId belongs to ("agy": an Antigravity CLI conversation; absent: Claude Code's),
   * and its conversation on the other one, kept while it runs here, so a fall back to Claude and the move back each resume theirs.
   */
  runtime?: 'agy';
  otherRuntimeSession?: string;
  /**
   * w11755: it moved between Claude Code and agy (or the ops worker's open job did) and nothing on the new side has answered yet: its
   * next process starts a new conversation from the portal's hand-off (server/moveStart.ts). `from`: the runtime it left, `leaving`
   * its conversation there. `back`: it was on this side until `since` and the other side never answered, so that conversation may go on.
   */
  handOff?: { at: string; from: 'claude' | 'agy'; leaving?: string; back?: { id: string; since: string } };
  /** w11755: the messages (uuids) the hand-off its conversation began with shows as not answered, until a turn ends well (HandOffStart.open). */
  handOffOpen?: string[];
  /**
   * w9304: the conversation its last resume asked for that its runtime no longer has ("No conversation found with session
   * ID"), set by its process as it cleared sdkSessionId. `heal`: the portal starts it again in a fresh conversation with a
   * hand-off from its transcript (server/conversationHeal.ts); false when one was healed less than an hour before (a loop guard).
   */
  conversationLost?: { id: string; at: string; heal: boolean };
  /**
   * The Claude account its current process started on, as an account source key (server/usage.ts
   * accountKeyOf: "token:<sha256 prefix>" or "host:login"). Set by this host's own sessions only; a Mac's
   * follow the config (sessionSource).
   */
  account?: string;
  /**
   * The Claude account its current process was started on, in words safe to show and to keep with its spend (w1031):
   * "vault token vault-lothsahn-1 …EAAA (lothsahn's pool, docs/vault.md)", "host token …9AAA". Set at each process start
   * by the portal that built the launch; spend_report attributes a turn to the account its session ran on.
   */
  ranAs?: string;
  /**
   * w11194: its last turn said DONE itself (or LEG DONE): when, and every request it was or had been on then. Cleared when
   * its next turn starts. With `eraseTold`, its machine erases its temp folder unchecked once they all closed (server/saidDone.ts).
   */
  saidDone?: { at: string; on: string[] };
  /** w11194: its current process started with the instruction that its temp folder is erased after its DONE (server/saidDone.ts). */
  eraseTold?: true;
  /**
   * The person whose own Claude tokens (their vault pool or their own token) its current process was started on (w1076);
   * absent when it ran on the machine's account. A live process whose requests now name another person is restarted at
   * its next turn boundary (SessionManager.accountMove), so the next turn runs on theirs.
   */
  ranFor?: string;
  /**
   * The person whose GitHub token and commit identity its current process was started on (w10192); absent before w10192.
   * A live process whose requests now name another GitHub person restarts at its next turn boundary (accountMove).
   */
  ranGithubFor?: string;
  /**
   * The FF Factory commit of the daemon that started its current process (w1166), as the machine's hello gave it. An agent
   * host keeps the code it started with (its guard, its system prompt) across daemon updates: on 2026-10-12 workers
   * started before ba015be opened game PRs into the retired develop for an hour after it rolled out. A worker whose
   * machine now runs another commit restarts on it at its next turn boundary (SessionManager.codeMove), and the first
   * message of the new process says FF Factory changed under it.
   */
  ranOn?: string;
  createdAt: string;
  lastActivityAt: string;
  /** A tool call of its own (not a subagent's) still running: the oldest one, since when (Store.noteActivity). */
  activeTool?: { id: string; name: string; since: string };
  turns: number;
  costUsd: number;
  /**
   * The CLI's own running total (`total_cost_usd`) at this session's last result, any process (w1161). A resumed process
   * continues from the total its transcript saved, so its first result is this plus the new turn; costUsd may run
   * ahead of it (a process that started from zero adds to costUsd, not to this). Absent on sessions older than w1161.
   */
  sdkCostUsd?: number;
  /** w9202: the same for the session's agy processes (a coordinator switches engines per turn): sdkCostUsd stays Claude's. */
  agySdkCostUsd?: number;
  pendingPermissions: PendingPermission[];
  /** Last assistant text of the most recent finished turn, trimmed; for cards and summaries. */
  lastResult?: string;
  /** Whether that turn ended well; false on an error result (w11685: a refusal by Claude is one, a report quoting it is not). */
  lastResultOk?: boolean;
  /** When that turn ended (w1504): a person-wait its report names is settled by a note or a merge after it. Absent on sessions older than this field and not backfilled (Store.backfillResultTimes). */
  lastResultAt?: string;
  /**
   * The person this agent works for: who started it, or had the orchestrator start it (docs/identity.md). A
   * standing agent's is its current run's; a personal orchestrator's is its person. Absent on the dispatcher and on
   * sessions older than this field.
   */
  requestedBy?: Requester;
  /** Kind 'orchestrator' only: the dispatcher or a person's own. Absent on an orchestrator older than this field. */
  orchestratorRole?: OrchestratorRole;
  /**
   * w8945 (docs/multi-project.md §8.1 H3): a person's own orchestrator for the portal (FF Factory's own work, the portal's
   * ledger), beside their orchestrator for the hub's project. Role 'personal'; personalOf finds it only when asked for it.
   */
  portal?: true;
  /** Who the latest message a person (or the orchestrator for a person) sent this session came from. */
  lastRequestedBy?: Requester;
  /**
   * A person's own orchestrator only: messages other people sent its person (message_person, docs/orchestrators.md)
   * that they have not read yet, oldest first. Shown in the bubble over the message box until they clear them there
   * (w1546): opening or writing to the chat, and the orchestrator relaying one, leave them unread.
   */
  personMessages?: PersonMessageMark[];
  /**
   * A person's own orchestrator: its messages marked "[for you]" that wait for the person (w3253), oldest first. In the
   * same bubble until the person replies to one, the orchestrator closes it (close_question) or the person clears it.
   */
  forYou?: ForYouMark[];
  /**
   * w9224: compact one-line digest of display-only harness notices appended as plain system lines in this personal
   * orchestrator's chat feed while it slept. Delivered to the orchestrator on its next real turn and then cleared.
   */
  displayDigest?: string[];
  /**
   * w11794: what this chat's person's answers to cards already did (a card's seq and the action, or a request and the answer's
   * time), so that each does it once, a portal restart in between included (Orchestrators.spendCards).
   */
  cardUsed?: { key: string; at: string }[];
  /** w11585: words this chat's person wrote in All projects, routed here with the hub's signed proof (Orchestrators.deliverRouted). */
  routedWords?: {
    id: string;
    /** When they arrived. */
    at: string;
    userId: string;
    words: string;
    /** w11674: when the person wrote them, by the hub's signature. */
    wrote?: string;
    /** w11674: the hub signed only when they were written, not that it was the turn that routed them: no hold rests on them. */
    earlier?: boolean;
  }[];
  /**
   * w11698: notices this sleeping worker can do nothing about yet, oldest first (SessionManager.holdNotice). They go above the
   * next message that wakes it, in one block, and are then cleared. Saved with the session, so a portal restart keeps them.
   */
  heldNotices?: HeldNotice[];
  /** w9224: how many older displayDigest lines were dropped after hitting MAX_DISPLAY_DIGEST. */
  displayDigestOmitted?: number;
  /**
   * Where this chat's transcript was (its last seq) when it last messaged each person, by lowercased user id (w2758): their
   * [person message]s after it are the ones a message to them may answer (Orchestrators.answersFor).
   */
  peopleMessaged?: Record<string, number>;
  /**
   * Restart bookkeeping (server/restart.ts), saved at once: since when its current turn has been open. Set by a
   * message, cleared when the turn ends or the session is stopped or interrupted on purpose, and kept when the
   * process dies with the server, so a crash cannot make a mid-turn agent look finished.
   */
  turnOpenSince?: string;
  /**
   * w11647: when the turn began (or its last result came, if later) that its computer's link, or a portal restart, cut off. Kept when turnOpenSince goes, so its files
   * count as in use (server/inUse.ts) until a later turn ends (lastResultAt) or it is stopped on purpose.
   */
  cutOffSince?: string;
  /** w11647: when the last of its requests the ledger has since forgotten had closed (Store.dropWork): it is finished, not unknown. */
  requestsClosedAt?: string;
  /** Background tasks (a background command, a watcher) still open: they would have re-invoked it; a restart ends them. */
  backgroundTasks?: number;
  /** Its pending wake_me (w475): when it comes due (ISO). Kept in step by the server (Agents.syncWaiting). */
  wakeAt?: string;
  /** That wake_me's note, cut (w509): what the agent said it will check, shown as what it waits on. */
  wakeNote?: string;
  /**
   * Its live background jobs (w509), from the SDK's background_tasks_changed set without the ambient ones: the
   * description the agent gave each ("CI on PR #1098", "player build") and its kind. At most 5. Gone with its process.
   */
  backgroundJobs?: { type: string; description: string }[];
  /** Why a message to it waits in the send queue for a free slot (w475, w384), while one does. */
  queuedSend?: string;
  /**
   * What holds that message (w643): `capacity` (no free agent slot or sandbox: Queued) or `machine` (its machine is
   * offline or its daemon outdated: Blocked on that machine) or `pool` (its person's Claude pool is held, w1129: Blocked on
   * that usage limit). Absent: capacity.
   */
  queuedOn?: 'capacity' | 'machine' | 'pool';
  /**
   * w1949: its last start of its sandbox's editor, refused for want of a Unity slot on its machine (machine/unitySlots.ts
   * startRefusal), when and why. Cleared by a start, restart or stop that goes through, and when its next turn opens. While
   * it is stopped with a check-in and the machine has no slot free, its request shows Blocked on a Unity editor slot.
   */
  editorRefused?: { machine: string; sandbox: string; at: string; why: string };
  /**
   * The worker declared that only a person can move it on (w691: the waiting_on_person tool): who, and what they must do.
   * The ledger shows its requests Waiting on input (on <who>), also while a check-in of its own is pending, and the agent
   * as Needs you. Kept by the portal, never by the daemon; gone with its next message (a new turn: it declares again if
   * it still waits). `request` limits it to one request when the worker serves several.
   */
  waitingOn?: { who: string; what: string; at: string; request?: string; asks?: Ask[]; about?: string; after?: string; /** w11569: its card is checked by the project's orchestrator before anyone sees it. */ review?: 'pending' };
  /**
   * A person's own orchestrator (w1868): its ask_person questions still open, each a card on its person's Waiting on input
   * tab with one-click answers (lothsahn: "make sure that all pending questions that you have show up on the intake portal so
   * that I can click through them quickly"). One goes when it is answered (a click or a reply to it), asked again, withdrawn
   * (close_question) or its request closes. Server/orchestrators.ts observeAsk keeps it.
   */
  openAsks?: OpenAsk[];
  /**
   * w9232: recently answered or closed ask_person cards of this orchestrator chat (bounded to 30 days / RECENT_ASKS_KEPT),
   * so other chats of the same person can detect cross-chat duplicates and relay existing decisions instead of re-asking.
   */
  recentAsks?: RecentAsk[];
  /**
   * Machine sessions (w691): a message to it found no agent host to run in ("could not start its agent host: …"). Nothing
   * runs for it whatever its status says (an older daemon went on reporting it mid-turn): the ledger shows its request
   * Blocked on its machine and the agent as Blocked. Kept by the portal; gone when its host's first event arrives.
   */
  hostFailure?: { at: string; error: string };
  /**
   * The context its next model call reads, in tokens (w535): the last call's input, cached and uncached, plus its
   * output, as the SDK reported it; after a compaction, the size Claude Code measured. This host's sessions only.
   */
  contextTokens?: number;
  /**
   * The model its last reply came from (w1358): the `model` Claude Code put on the assistant message, the same per-call
   * model the spend tracking counts, so a switch (the coordinators' routine model, w1158; an alias; a fallback) shows at
   * once. `model` above is only what the process was started with. Absent until its first reply.
   */
  activeModel?: string;
  /** What its last finished turn cost, in USD (w535): what the automatic compaction's cost trigger reads. */
  lastTurnCostUsd?: number;
  /** Its last compaction (w518, w535), whoever started it. */
  lastCompaction?: CompactionRecord;
  /**
   * An automatic compaction FF Factory owes this orchestrator (w1749, server/autoCompact.ts): set when one is due, cleared
   * when one finishes. Saved, so a portal restart, a stop or a closed session runs or retries it; while an attempt runs or
   * a retry is owed, messages to it wait in the send queue and go after it.
   */
  compactOwed?: CompactionOwed;
  /**
   * Machine sessions: stopped or interrupted on purpose (stop_agent, interrupt_agent, the UI) since its last message.
   * Kept by the portal, never by the daemon: no dropped link or restart resumes it until it is sent a message again.
   */
  stoppedOnPurpose?: boolean;
  /**
   * w11797: when it was stopped on purpose with a start or a message still on its way to its computer, and sent nothing since.
   * The stop is said again when that computer says hello (one said while it was offline never arrived). Kept by the portal.
   */
  startWithdrawn?: string;
  /** Workers (w11621): marked "do not resume" (do_not_resume). Nothing starts it while set; its messages are kept. */
  noResume?: NoResume;
  /**
   * Workers (w1984): stop_agent move_to moved its requests off `machine` to `to` at `at`. Its waiting bench tickets left
   * in that machine's queue are marked away there (Agents.benchPriorities) for BENCH_MOVED_AWAY_MS, so they hold nobody
   * back while its old processes wind down.
   */
  movedAway?: {
    machine: string;
    to: string;
    at: string;
    /**
     * w6047: when w5950's enforcing retired it (Agents.retireMovedAway: saved, its new workers told). A later hello or resume
     * check only stops a process of it still live; it is never saved or its new workers told a second time.
     */
    retired?: string;
  };
  /**
   * w6998 (server/moveRescue.ts): a move rescue of this worker that waits for its computer, offline when its requests moved
   * at the "on" stage: run when that computer's daemon says hello again, and its result sent to the requests' new workers.
   */
  rescuePending?: { machine: string; requests: string[]; at: string; to: string; branch?: string; sandbox?: string; tries?: number };
  /**
   * w11344: the completed move rescue of this worker (from runPendingRescues or rescueForMove), with who already received
   * it, so any worker that takes another of `requests` later gets the branch/bundle/attachment too.
   */
  rescueDelivered?: { machine: string; requests: string[]; at: string; text: string; foundWork: boolean; heirs: string[] };
  /**
   * Machine sessions (w613): its process ended because its daemon went away (a worker update, a restart, a crash) and
   * not on purpose, at this time. Its sandbox stays its (holdsSandbox, shared/agentState.ts) until it is messaged, stopped
   * on purpose, or released: HOLD_PLACE_MS (30 min, w656) after this, the release pass (server/placeAgain.ts) releases
   * it like a far check-in's, its worktree clean, so new work does not take the sandbox it was in before then.
   */
  heldSince?: string;
  /**
   * Machine sandbox workers (w656): FF Factory stopped it while it was idle with nothing pending (no check-in, job or
   * queued message), or its work over, and this is why. Its sandbox stays its (holdsSandbox) until the release pass
   * releases it (placeReleased) or it is messaged, so new work never starts on its branch or over its uncommitted files.
   */
  /**
   * `workedAt`: its last activity when the release pass decided to stop it (w890): the stop's own transcript line moves
   * `lastActivityAt`, and a git state read before that is not stale, since nothing was worked in between.
   */
  releaseDue?: { at: string; why: string; workedAt?: string };
  /**
   * Machine sandbox workers (w640, w656): stopped with its check-in far away (more than RELEASE_AFTER_MS), its requests
   * over, its w613 hold past, or stopped while idle (releaseDue), its worktree clean, so its sandbox no longer counts as its (holdsSandbox, shared/agentState.ts) and may take
   * other work. The branch it was on is kept here: when it resumes it is placed again on it (server/placeAgain.ts).
   */
  placeReleased?: {
    at: string;
    sandbox: string;
    branch: string;
    why: string;
    /**
     * w4738: released while it waited (on CI, w846; a deploy, a person, a pair run's partner or another request, w890), not idle
     * or far: its resume waits for a sandbox on its own computer for HOME_WAIT_MS before a room move (server/resumeMove.ts).
     */
    wait?: boolean;
    /**
     * w10659 (PlaceAgain.lightRetire): its light folder is retired above the computer's limit while its work is still open.
     * "asked": its daemon was asked and may yet keep the folder, which is then its own again; "gone": it is never placed in
     * that folder again. `deleted`: its daemon said so itself, so a folder of that id is another one. `held`: the clones that were in it, for its next message; `path`: where it was.
     */
    retired?: 'asked' | 'gone';
    deleted?: true;
    held?: string;
    path?: string;
    /** w11587: its daemon refused to start it in `sandbox`, which is another portal's or holds others' work (`path`: where it is): not placed in that light folder again, nor for a while in that game sandbox. */
    refused?: true;
  };
  /**
   * Machine sandbox workers (w3507, server/priorityReclaim.ts): its sandbox was last taken for higher-priority queued work
   * `for` at `at` (`preempted`: asked mid-turn to yield, urgent work only); `count` such takes in all, the bounce count;
   * `backAt`: when it was placed again after. It is not taken from again for RECLAIM_PROTECT_MS after the later of the two.
   */
  reclaimed?: { at: string; for: string; count: number; backAt?: string; preempted?: boolean };
  /**
   * w3507: urgent work `for` asked it mid-turn at `at` to reach a safe point and end its turn (priorityReclaim.ts
   * preemptNotice), for its sandbox `sandbox`; cleared when it is released, or told to carry on when the ask lapses.
   */
  preempted?: { at: string; for: string; sandbox: string };
  /**
   * w1856 (server/releaseHandBack.ts): its switch_branch put a sandbox on a release branch (urgent/<v>, release/<v>) from
   * `from`; build_plan done switches the sandbox back to `from` if it is still on `to`, then this goes.
   */
  releaseSwitch?: { machine: string; sandbox: string; from: string; to: string; at: string };
  /**
   * Its uncommitted work was committed on its branch before its sandbox was released (w656, server/saveWork.ts): its
   * next message says so, then this goes.
   */
  savedWork?: { sha: string; files: number; pushed: boolean; branch: string; at: string; sideRef?: string };
  /** w10896: the light folders `movedFrom` named before, the last ten: whose work may be in one. */
  lightLeft?: { sandbox: string; path: string; at: string }[];
  /** Placed again in another sandbox than the one it stopped in (w640): its next message says where, then this goes. */
  /** `shared` (w1135): work that is not the game's, resumed on an agent seat beside another agent; its game tree is that agent's. */
  movedFrom?: { sandbox: string; path: string; at: string; why: string; branch: string; shared?: true; light?: true; /** w10659: its light folder was retired; the clones it held, "" when none or not known. */ retired?: string; /** w11587: its daemon refused to start it in that folder. */ refused?: true };
  /** w10895: when it last lost its light folder while it waited (placeAgain.ts lightRetire), so the next one is left to it for a while. */
  lightRetiredAt?: string;
  /** w11604: its `turns` when its light folder was made for a resume; while they are equal it has not worked in it yet (placeAgain.ts noNewLight). */
  lightMadeAtTurn?: number;
  /**
   * Its Live view ended because its sandbox was released while it waited (w1582, server/placeAgain.ts liveLostNote): its
   * next message asks it to stage the view again with these settings, then this goes.
   */
  liveLost?: { at: string; why: string; materials: string[]; fps: number; width: number };
}

/**
 * Who started a compaction (w535): a person's `/compact` or the menu (`person`), FF Factory because the context or a
 * turn's cost passed its threshold (`tokens`, `cost`), the orchestrator itself (`self`, compact_conversation), or Claude
 * Code at its own hard limit (`claude`).
 */
export type CompactionTrigger = 'person' | 'tokens' | 'cost' | 'self' | 'claude' | 'wait';

/** One finished compaction of a session's conversation (w535): when, why, and the context before and after. */
/** An automatic compaction not done yet (w1749): why, its focus when the orchestrator gave one, and its attempts so far. */
export interface CompactionOwed {
  trigger: Exclude<CompactionTrigger, 'person' | 'claude'>;
  reason: string;
  /** compact_conversation's own focus (w535); absent: the default one. */
  focus?: string;
  /** When it first came due. */
  since: string;
  /** Attempts started (0 while it waits for quiet, w1538). */
  attempts: number;
  lastAttemptAt?: string;
  /** Why the last attempt failed. */
  lastError?: string;
}

export interface CompactionRecord {
  at: string;
  trigger: CompactionTrigger;
  /** The context it compacted, in tokens (Claude Code's compact_boundary pre_tokens). */
  before: number;
  /** The context afterwards, in tokens, when it could be measured. */
  after?: number;
  /** The session's turn count then: automatic compaction waits a few turns before the next. */
  turns: number;
}

/** An image kept with a session's transcript, served at /api/uploads/<sessionId>/<id>. */
export interface ImageRef {
  id: string;
  mediaType: string;
  /** The file an agent's message showed, copied here when the message arrived (server/inlineImages.ts). */
  path?: string;
}

/** An image sent with a message: base64 data, plus its id once stored. */
export interface ImageInput {
  mediaType: string;
  data: string;
  id?: string;
}

/**
 * w2541: a report, the written result of a design, an analysis, a profile, an investigation or research a person asked
 * for (docs/reports.md). Kept in the portal's data folder (data/reports/r<N>/), every revision as its own file.
 */
export const REPORT_KINDS = ['analysis', 'profile', 'investigation', 'root-cause', 'design', 'research', 'other'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
/**
 * w5223: who a report is for. `people`: shown on the Reports tab and in orchestrators' list_reports by default (its
 * person asked for it, it is a cost estimate, or a review the person must make that is too big for a question).
 * `workers`: a worker note another worker may read, hidden from people unless they ask to see every report.
 */
export const REPORT_AUDIENCES = ['people', 'workers'] as const;
export type ReportAudience = (typeof REPORT_AUDIENCES)[number];

/** One revision of a report: revision 1 is the first filing; each update adds one and keeps the older text. */
export interface ReportRevision {
  n: number;
  at: string;
  /** The worker session that filed it. */
  sessionId?: string;
  /** What changed, in the worker's words ("added the M3 numbers"). */
  note?: string;
  title: string;
}

/** A report as the list shows it (AppState.reports, the `report` event). */
export interface ReportSummary {
  /** "r" and a number: r1, r2, …. */
  id: string;
  title: string;
  kind: ReportKind;
  /** The request it is the result of, and that request's title when it was filed. */
  workId: string;
  workTitle: string;
  /** The operators who asked for that request (its requesters), never the worker: whose report it is. */
  requesters: Requester[];
  /** The worker session that filed the latest revision. */
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
  /** How many revisions it has (the latest is shown). */
  revisions: number;
  /** The start of its text, plain, for the list. */
  excerpt: string;
  /** Files filed with it (attachment ids, kept as long as the report). */
  attachments: AttachmentRef[];
  /** w5223: people (shown by default) or workers (a worker note, hidden by default); absent reads as people. */
  audience?: ReportAudience;
  /** w5223: why it has that audience, in a few words ("asked by lothsahn", "a cost estimate", "no report asked"). */
  audienceWhy?: string;
}

/** A report with its text: the latest revision's, or the one asked for (`rev`). */
export interface Report extends ReportSummary {
  body: string;
  /** The revision `body` is. */
  rev: number;
  history: ReportRevision[];
}

/** A full-text search hit: the report and the words around the first match. */
export interface ReportHit {
  report: ReportSummary;
  snippet: string;
}

/**
 * A file a person attached to a message (docs/attachments.md): a save, a bug-report zip, a log, a desync report.
 * Stored once by its SHA-256 in the portal's data folder, never unpacked or run there; served for download only.
 */
export interface AttachmentRef {
  /** "att_" and 12 lowercase letters or digits (shared/attachments.ts ATTACHMENT_ID): what orchestrators pass on. */
  id: string;
  /** Its file name as uploaded, made safe (attachmentName). */
  name: string;
  size: number;
  sha256: string;
  /** What it is from its name alone (never opened): "Final Factory bug report (zip)", "Unity Player.log", ... */
  kind: string;
  mediaType: string;
  /**
   * w10944: the portal recorded it as a game player a worker's daemon packed from its computer's player cache
   * (publish_attachment with player). Only such a file is installed into a player cache; its name alone never is enough.
   */
  publishedPlayer?: true;
}

/** An attachment as one agent got it: where its copy is for that agent, or why it is not there. */
export interface DeliveredAttachment extends AttachmentRef {
  /** The file the agent reads: its Inbox copy (a worker), or the stored file (an orchestrator). */
  path?: string;
  error?: string;
}

/** The attachment limits the page needs (config attachments). */
export interface AttachmentSettings {
  maxBytes: number;
  retentionDays: number;
  maxPerMessage: number;
}

/** Image types Claude accepts. */
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** An image file an agent produced, as listed by a sandbox's or machine's Screenshots gallery. */
export interface ImageFile {
  path: string;
  size: number;
  mtime: string;
}

/** One persisted transcript entry. Streaming deltas are NOT persisted (see ServerEvent). */
export type TranscriptEvent =
  /** requestedBy: the person who wrote it (from 'human'), or for whom the orchestrator or the harness sent it. */
  /** attachments: the files that came with it (docs/attachments.md), with where this agent's copy is. */
  /** relay: a third party's text (SessionHandle.turnRelayed). standsFor: the earlier messages this one sends or takes up again, by uuid (w11755). */
  | { seq: number; t: string; kind: 'user'; text: string; from: 'human' | 'orchestrator' | 'system'; uuid?: string; images?: ImageRef[]; attachments?: DeliveredAttachment[]; requestedBy?: Requester; relay?: boolean; standsFor?: string[] }
  /** images: the files it shows (shared/imagePaths.ts), kept once copied, so they outlive their folder. */
  | { seq: number; t: string; kind: 'assistant'; text: string; images?: ImageRef[] }
  | { seq: number; t: string; kind: 'thinking'; text: string }
  | { seq: number; t: string; kind: 'tool_use'; toolUseId: string; name: string; input: unknown; parentToolUseId?: string | null }
  | { seq: number; t: string; kind: 'tool_result'; toolUseId: string; isError: boolean; text: string; images?: ImageRef[] }
  | { seq: number; t: string; kind: 'result'; ok: boolean; text: string; costUsd: number; turns: number; durationMs: number; answers?: string[]; /** w11755: older messages the turn took up from a hand-off. */ settles?: string[]; usage?: TurnUsage }
  | { seq: number; t: string; kind: 'system'; text: string }
  | { seq: number; t: string; kind: 'error'; text: string }
  /** decidedBy: the person who answered it in the portal (w891). */
  | { seq: number; t: string; kind: 'permission'; requestId: string; toolName: string; input: unknown; reason?: string; decision?: 'allow' | 'deny'; decidedBy?: Requester };

/** One computer's load: the portal's host (SystemStats) or a machine (its daemon reports it, server/system.ts). */
export interface HostStats {
  hostname: string;
  platform: string;
  cpuModel: string;
  cpuCount: number;
  loadPct: number; // 0-100, whole machine
  memTotalBytes: number;
  memFreeBytes: number;
  /**
   * Memory in use as the OS's own monitor counts it. On macOS free memory is mostly file cache, so this is
   * app + wired + compressed memory (Activity Monitor's "Memory Used"); absent: total minus free.
   */
  memUsedBytes?: number;
  /** macOS memory pressure (kern.memorystatus_vm_pressure_level). */
  memPressure?: 'normal' | 'warn' | 'critical';
  /** Windows' commit charge (w6411, server/system.ts WIN_COMMIT_SCRIPT): committed and limit bytes, read at `at` (epoch ms). */
  commit?: { committedBytes: number; limitBytes: number; at: number };
  diskTotalBytes?: number;
  diskFreeBytes?: number;
  /**
   * `unified`: Apple Silicon, where the GPU shares RAM: memUsedMiB is what the GPU holds in use and
   * memTotalMiB is all of RAM, so utilPct is the number that says how busy it is.
   */
  gpu?: { name: string; memTotalMiB: number; memUsedMiB: number; utilPct: number; unified?: boolean };
}

/** The portal's own host's load (its limits went with its own sandbox pool, w510). */
export type SystemStats = HostStats;

/**
 * Every Unity editor on a machine against its limit, as its daemon counts them (w469, machine/unitySlots.ts): all
 * top-level Unity processes, whoever started them, and the launches waiting for a slot or holding one.
 */
export interface UnitySlotsReport {
  /** max_unity; absent: no limit there (counted only). */
  limit?: number;
  /** Slots in use: running editors and batch runs, and slots granted whose Unity has not started yet. */
  used: number;
  /** w1962: of `used`, sandbox editors whose start is queued in the bench queue or booting (no Unity yet); absent: none, or a daemon before w1962. */
  starting?: number;
  interactive: number;
  batch: number;
  /** Of those, started outside the slot gate and not a sandbox's or the main clone's editor. */
  outside: number;
  /** Built game players running (not counted). */
  players: number;
  /**
   * Each game player with its owner and age (w1196, machine/leftovers.ts): `live` while its worker runs, `stopped` once it
   * has stopped (it ends `endsInMin` from now), `orphan` with no owner (it ends too), `held` with no session named but a
   * live starter, slot lease or sandbox worker. Absent from a daemon before w1196.
   */
  playerList?: PlayerSeen[];
  /** Other processes of stopped workers still here, ending within their grace (w1197). */
  leftoverProcesses?: number;
  /**
   * w4589: workers whose own background jobs used CPU over the last look (machine/leftovers.ts busyJobs): the portal counts
   * them as activity, so it neither stops such a worker as idle nor releases its sandbox. Absent: none, or a daemon before w4589.
   */
  busyJobs?: BusyJob[];
  overLimit: boolean;
  ramPct?: number;
  /** New launches wait at or above this RAM use. */
  ramLimitPct: number;
  /** w1949: `session`, the worker that ran it (FF_SESSION_ID), and `position` in the queue (1 first), from a daemon since w1949. */
  waiting: { label: string; count: number; holder: string; since: string; why: string; session?: string; position?: number }[];
  granted: { label: string; count: number; holder: string; since: string }[];
  /**
   * w10901: memory claimed there and not held yet, GB (machine/memClaims.ts): by Unity that still grows and workers' builds,
   * and by CI's steps; and CI jobs held at their first step for a timed run. The placement counts them (server/placement.ts).
   * Absent: none, or a daemon before w10901.
   */
  claimedGB?: number;
  ciClaimGB?: number;
  ciParked?: number;
  /** w11487: what its `jobs` CI jobs may still grow by, GB (machine/ciJobMemory.ts). Absent: none, or an older daemon. */
  ciGrow?: { gb: number; jobs: number };
  /** w11487: the Unity start at the head of the queue that only CI's memory keeps waiting, for the portal's log. */
  ciHolds?: { label: string; since: string };
  at: string;
}

/** w4589: a worker's own background jobs at work, as its machine's daemon saw them (UnitySlotsReport.busyJobs). */
export interface BusyJob {
  session: string;
  /** The busy processes. */
  pids: number[];
  /** CPU seconds a minute they used, together, at their last busy look (within the sweep's LEFTOVER.BUSY_HOLD_MS). */
  cpuSec: number;
  /** Their programs, for the log ("python3, FinalFactory"). */
  what: string;
}

/** One game player as its machine's daemon saw it (UnitySlotsReport.playerList, w1196). */
export interface PlayerSeen {
  pid: number;
  /** Its player slot folder ("slot1-1"), when it runs from one. */
  slot?: string;
  /** The worker session that started it. */
  session?: string;
  sandbox?: string;
  ageMin?: number;
  owner: 'live' | 'stopped' | 'orphan' | 'held';
  endsInMin?: number;
}

/** A machine's load, as its daemon last reported it (protocol 4+); not kept in state.json. */
export interface MachineStats extends HostStats {
  /** w10898: the memory marks for builds beside a CI job its daemon uses, "8/12" or "off"; absent: a daemon before the setting. */
  ciMemory?: string;
  /** When the portal received it. */
  at: string;
  /** Its Unity editors against max_unity (w469); absent from a daemon before it. */
  unity?: UnitySlotsReport;
  /** Its bench lock while a timed run holds it (w1600, machine/benchLock.ts); absent: free, or a daemon before it. */
  benchLock?: BenchLock;
  /** The timed legs in its bench queue, running or waiting (w1628, machine/benchLock.ts readBenchQueue); absent: none. */
  benchQueue?: BenchQueueReport;
  /** Its bench queue's mode, holders and waiters now (w1835, machine/benchState.ts); absent: a daemon before it. */
  bench?: BenchState;
  /** A person plays Final Factory there now, or its grace after runs (w1894, machine/personPlay.ts); absent: nobody. */
  personPlay?: PersonPlayReport;
  /** The ready players its shared player cache holds (w4601, machine/playerCache.ts); absent: an older daemon, or no cache. */
  playerCache?: PlayerCacheReport;
  /** Its ffu build slots (w5912, machine/ffuSlots.ts slotsReport); absent: an older daemon, or no slot made there yet. */
  ffuSlots?: FfuSlotsReport;
  /** w10894: its agents and what keeps new work off it, as placement counts them (server/computerCapacity.ts). Added as it goes to the page. */
  capacity?: ComputerCapacity;
  /**
   * w8913 S4: the other projects' agents there, as this page's person may see them (server/machineCensus.ts labelOthers):
   * a project's name only with a grant to it, the rest summed as "other projects". Added per person as it is sent.
   */
  others?: OtherProjectCount[];
}

/** w10894: a computer's agents against its agent limit, and in a few words why it takes no new worker or no new FFU worker now. */
export interface ComputerCapacity {
  agents: { used: number; limit: number; why?: string };
  ffuWhy?: string;
  /** Ffu build slots a new worker could take now: fewer than are free on low disk, or while started workers have yet to take theirs. */
  ffuTake?: number;
}

/** w8913 S4: another project's agents on a machine, for one viewer: `project` and `cap` only with a grant to it. */
export interface OtherProjectCount {
  name: string;
  workers: number;
  project?: string;
  cap?: number;
}

/**
 * One ffu build slot (docs/ffu-sandboxes.md) as its daemon judged it (w5912): `free` and `why` are `ffu-slot list`'s own
 * judgement (machine/ffuSlots.ts slotFree), `stale` a held slot another worker may take now (w5885: its holder finished,
 * no longer runs with its work pushed, stopped or waits past FFU_SLOT_WAIT_GRACE_MS, or idle past FFU_SLOT_IDLE_MS).
 */
export interface FfuSlotView {
  id: string;
  /** The session that holds it; absent: released. */
  holder?: string;
  /** live: its process runs here; stopped: a request still waits for it; gone: neither; unknown: no fresh facts. */
  holderIs?: 'live' | 'stopped' | 'gone' | 'unknown';
  /** The branch it was last given; absent: detached at origin/main. */
  branch?: string;
  /** Its checkout's commit (12 hex), when it could be read. */
  commit?: string;
  /** When it was taken (ISO). */
  takenAt?: string;
  /** When it was last used (ISO, slotLastUsed: its take, its checkout's git files, its target's builds). */
  usedAt?: string;
  free: boolean;
  stale: boolean;
  /** w8597: free only on the shorter limits while another worker asks and none is free: the daemon's sweep frees it even from a running holder. */
  contended?: boolean;
  /** w10898: free as its holder waits on CI with all of it pushed and no build there: the daemon's sweep frees it even from a running holder. */
  ciWait?: boolean;
  /** w8597: freed on the shorter limits and still unused: the daemon's sweep marks it checked, so a Low worker's take may reset it. */
  recheck?: boolean;
  /** w10899: above the computer's count (shared/ffuSlotCount.ts): free to nobody, and removed once nobody holds it. */
  over?: boolean;
  /** w10337: released, but a worker not in line would be refused it: set aside for one in line, or no disk for a new build. For people to read; placement counts the line and the disk itself. */
  waits?: 'line' | 'disk';
  /** Why it is or is not free, as `ffu-slot list` says it. Left out of the page state (server/ffuSlotsView.ts pageStats). */
  why?: string;
  /** Its target's size as the daemon's last clean-up pass measured it (bytes), and when (ISO); absent: not measured yet. */
  targetBytes?: number;
  sizedAt?: string;
}

export interface FfuSlotsReport {
  /** When the daemon judged them (ISO). */
  at: string;
  /** The slots a machine may have: its count (w10899, shared/ffuSlotCount.ts), as the portal reads it the lower of the count set and the daemon's. */
  max: number;
  /** w10899: the daemon's own count, on the portal only, when it is not `max`. */
  reportedMax?: number;
  slots: FfuSlotView[];
  /** w10337: the GB the holders' builds taken in the last hour still have to write; absent: none, a daemon from before it, or takes that do not wait for the disk. */
  pendingGB?: number;
  /** w10337: the GB one build here was measured to add to a slot, only when that is more than a cold build's 14 (machine/ffuSlotAdmission.ts measuredBuildGB). */
  buildGB?: number;
  /** w11648: what a build in a warm target was measured to add here (measuredBuildGB), only with the pool's steadyFfu and enough measurements. */
  warmGB?: number;
  /** w10337: the sessions that gave their slot back in the last 30 minutes and took none since: they are not about to build. */
  released?: string[];
  /**
   * w6803: work a sweep saved on a rescue branch that is not on origin yet (machine/ffuSlots.ts pushRescue): kept in the
   * shared clone, and tried again by a later sweep when `due` (RESCUE_RETRY_MS after the last try). `error` is why the last
   * push failed. w11177: `refused`: GitHub refuses it for good, so it is due only until the daemon's sweep has logged that; so is a
   * pushed one that left out a file GitHub cannot take.
   */
  unpushedRescues?: { branch: string; holder: string; slot: string; at: string; due: boolean; refused?: true; error?: string }[];
  /**
   * w7581: the workers in line for a slot there (machine/ffuSlots.ts FfuSlotState.waiters, those still in line), oldest first:
   * `since` is when each first asked, `seen` when it last did. The portal offers one that has waited long a move to a computer
   * with a free slot (shared/capacity.ts ffuMoveOffers).
   */
  waiters?: { session: string; since: string; seen: string; branch?: string; disk?: boolean }[];
  /**
   * w11593: the resumed workers a slot is set aside for and that have not taken it, whichever portal of the computer resumed
   * them, in the order they get theirs. Absent from an older daemon.
   */
  setAside?: { session: string; at: string }[];
}

/**
 * A machine's shared player cache (w4601): the game repo's scripts/nightly/player_cache.py folder and its ready entries, each
 * `<40 hex sha>-<mac|win|linux>[-burstN]` holding `player/`. A pair leg placed there reuses the player instead of building it.
 */
export interface PlayerCacheReport {
  /** The cache folder, as the machine writes paths (FF_PLAYER_CACHE, else <worker root>/player-cache). */
  root: string;
  /** Ready entries (build-manifest.json status ok), newest build first; `at` is the manifest's finished time. */
  entries: { key: string; at?: string }[];
}

/**
 * A person playing Final Factory on a machine (w1894, machine/personPlay.ts), as its daemon reports it: who (config
 * machines.personPlay.who), the game's pids (empty once it closed), since when, and once it closed when the grace ends; what
 * the turn did for them. The portal holds the machine meanwhile (Agents.placement(), server/personPlay.ts).
 */
export interface PersonPlayReport {
  who: string;
  pids: number[];
  since: string;
  until?: string;
  graceMinutes: number;
  editorsClosed: number;
  playersAsked: number;
  buildsLowered: number;
}

/**
 * The timed (exclusive) legs in a machine's bench queue (w1628): `timed` running or waiting, `first` the oldest one's
 * "what". lothsahn, 2026-10-20: "Yes, let's make the change you recommend to move things off when there are timed runs":
 * a release build goes to another build computer while one is there (server/placement.ts, server/buildPlans.ts).
 */
/**
 * A worker's place in its machine's bench queue by priority (w1628). lothsahn, 2026-10-20: "Yes, the queue should first
 * sort by priority, using the logic the worker is working on within each priority group": the highest priority of the
 * open requests its current turn serves (w6850, servedBy: a request it holds but no longer serves lends no priority), else
 * of all its open requests; and those requests.
 */
export interface BenchPriority {
  priority: WorkPriority;
  requests: string[];
  /**
   * The work the bench queue never cuts short (w1832; lothsahn: "Let's avoid preempting urgent release builds and the
   * nightly"; the release builder's mark went in w4620, lothsahn: "not have special handling for releases... Let it go
   * through the priority process being built": a release goes at the frantic priority instead); `nightly`, the worker of the
   * scheduled nightly run (a request filed by the portal's nightly schedule, source kind nightly-run). Set by the portal
   * only: the game repo's bench_queue.py reads it from priorities.json, keyed by the session a ticket carries
   * (FF_SESSION_ID, or FF_BENCH_SESSION for the nightly), so a worker has no flag to mark its own job; only a ticket
   * taken under another session's id would carry that session's mark.
   */
  exempt?: 'nightly' | 'approved';
  /**
   * w4620: the session's rank for readers that know the top priority (machine/benchState.ts, benchRaise.ts, unitySlots.ts
   * and bench_queue.py from w4620). `priority` then says urgent, the top that older copies of bench_queue.py know, so
   * frantic work still sorts first under them. Read `level ?? priority`. w4710: the ledger's `frantic` (w4620's `release`,
   * renamed) still goes on this wire as `level: 'release'`, the name the game repo's bench_queue.py PRIORITIES knows;
   * readers here take either (BENCH_TOP_LEVEL, asWorkPriority).
   */
  level?: typeof BENCH_TOP_LEVEL;
  /**
   * w3186: with `exempt: 'approved'`, the longer exclusive turn a person approved for this worker's request on this machine
   * (server/benchGrants.ts; ben on w3159: "Give each overload run a one-off 60-minute exclusive turn on biscuit, with the
   * ffu test runners paused"). Unlike release and nightly it is still a turn the queue limits: `turn_min` minutes each, its
   * clock started once the machine's CI jobs drained, `turns` of them; `used` names the tickets the portal saw take one.
   */
  approved?: ApprovedBenchMark;
  /** w1962 (machine/benchRaise.ts, the daemon only): a session raised to the top while its shared ticket `raisedFor`,
   * which an exclusive turn has passed, waits; `raisedFrom` is its own priority. bench_queue.py reads only `priority`. */
  raisedFrom?: WorkPriority;
  raisedFor?: string;
  /** w1969: the worker's last timed_place verdict while it holds; the guard lets its exclusive timing tickets through only on "here". */
  timed?: TimedVerdict;
  /**
   * w1984 (server/agents.ts benchAway): its worker is away from this machine's queue, so its waiting tickets hold
   * nobody back (bench_queue.py parks them, and queues them again at the back once the mark goes).
   */
  away?: BenchAway;
  /** w3740: this worker's request is held off game players here after one crashed or dropped the machine (CrashHold). */
  crashHold?: CrashHoldMark;
  /** w5341: this worker is a leg of a pair run whose other side holds a Unity slot on another machine (PairRaise). */
  pair?: PairRaise;
}

/**
 * w5341 (lothsahn: "When work needs a two machine run for any reason and it's already got a slot on one machine, raise it
 * a priority level for getting the other machine slot so that the pair can get running"): a pair run's leg while some legs
 * hold a Unity slot (their sandbox's editor runs or a granted unity-slot run) on their machine and others hold none
 * (server/pairRaise.ts). `waiting`: this leg holds none, so the portal sends it one level up (`from` is its own priority;
 * priority and level are the raised one), for every comparison its machine's slot gate makes (the queue and w5324's
 * preemption). `held`: this leg holds its side; its priority is its own, but as a preemption victim it counts one level up
 * too against non-pair waiters and younger pairs, so two half-held pairs never take each other's held sides in turn
 * (machine/unitySlots.ts assess). `since` (the pair's start) orders pairs: an older pair's waiting leg may take a younger
 * pair's idle held side, never the reverse, so two pairs that each hold the side the other needs cannot deadlock.
 */
export interface PairRaise {
  half: 'waiting' | 'held';
  /** The leg's own priority. */
  from: WorkPriority;
  /** The pair run (wNNN). */
  work: string;
  /** When the pair's legs were started (WorkItem.pair.started.at). */
  since: string;
  /** The machines where the other legs hold their slot (`waiting`), or wait (`held`). */
  others: string[];
}

/** w5341: one priority level up (low→normal ... urgent→frantic; frantic stays frantic). */
export const raiseOne = (p: WorkPriority): WorkPriority => WORK_PRIORITIES[Math.min(WORK_PRIORITIES.length - 1, Math.max(0, priorityIndex(p)) + 1)];

/** priorities.json's approved mark (w3186): the grant's id, who approved it (their name), for which request, and its turns. */
export interface ApprovedBenchMark {
  grant: string;
  by: string;
  request: string;
  turns: number;
  turn_min: number;
  used: string[];
}

/**
 * w3740 (ben, after w3704 crashed his m3 twice in one request: "you really need to stop crashin git"): a machine went
 * offline mid-turn under this request's worker within CRASH_HOLD_WINDOW_MS of a game player or exclusive timing ticket of
 * that worker there, so the request launches no game player on that machine again until a person clears it in their own
 * turn with their verbatim words (clear_crash_hold). `cleared` ends it. w11611: the drop alone only makes it `unproven`,
 * which holds nothing and is told to nobody; the machine's next hello settles it by its boot time (crashHolds.ts restarted).
 */
export interface CrashHold {
  machine: string;
  /** When the machine dropped. */
  at: string;
  /** The worker session cut off there. */
  worker: string;
  /** What it ran there last: the ticket's "what" and when the portal last saw it. */
  why: string;
  /** w11611: only the link dropped so far; whether the computer went down is not known yet. */
  unproven?: true;
  /** w11611: when the portal last heard the machine before the drop (default: `at`), and the boot time its hello had said. */
  heardAt?: string;
  bootBefore?: string;
  /** w11611: the later boot time that proved the computer went down. */
  booted?: string;
  cleared?: string;
  clearedBy?: string;
  /** The person's own words that cleared it. */
  words?: string;
}

/** w3740: a worker session's crash hold on this machine, as priorities.json carries it for the guard (BenchPriority.crashHold). */
export interface CrashHoldMark {
  at: string;
  why: string;
  requests: string[];
}

/**
 * A longer exclusive bench turn a person approved for one request on one machine (w3186), recorded by their own
 * orchestrator in their own turn with their verbatim words (grant_bench_turn). The 30-minute turn (w1832) stays the rule
 * for everything else. It ends once its `turns` were used and the last let go, when it is cancelled, when it expires, or
 * when the request closes.
 */
export interface BenchGrant {
  /** "w3159.b1": unique on its request. */
  id: string;
  machine: string;
  turns: number;
  minutes: number;
  by: Requester;
  at: string;
  words: string;
  /** The exclusive tickets that took a turn under it (counted from the machine's bench state). */
  used: string[];
  expires: string;
  /** Set once it ended (ISO), and why. */
  ended?: string;
  endedWhy?: string;
}

/** Why a worker's waiting bench tickets are parked (w1984); `exclusive_only`: only its timed (exclusive) tickets. */
export interface BenchAway {
  why: string;
  exclusive_only?: true;
}

/** What timed_place decided for a worker's timed leg (w1969, server/timedAsk.ts). */
export type TimedVerdictKind = 'here' | 'elsewhere';

/** A worker's timed_place verdict as its machine keeps it (w1969, BenchPriority.timed). */
export interface TimedVerdict {
  verdict: TimedVerdictKind;
  why: string;
  /** ISO time it holds until. */
  until: string;
  /** elsewhere: the request its leg was filed as, or the play-only computer of its timed_run. */
  leg?: string;
  timedRun?: string;
  /**
   * here: given as w2048's big-computer fallback (every small computer unavailable then), on this platform. Such a "here" is
   * withdrawn once a small computer that takes timed runs is idle (w2277, Agents.withdrawStaleTimedHere).
   */
  fallback?: boolean;
  platform?: string;
}

/**
 * Whether a machine's workers ask before an exclusive timing ticket (w1969, server/timedAsk.ts timedAskMark), as the
 * portal sends it with the bench priorities: a big computer asks, a small one does not.
 */
export interface TimedAskMark {
  required: boolean;
  why: string;
}

/**
 * A machine that takes no timed runs (w1861, Machine.noTimedRuns), as the portal sends it with the bench priorities: the
 * reason, and the machines that take them (online first), for the bench queue's refusal to name.
 */
export interface NoTimedRuns {
  why: string;
  elsewhere: string[];
}

/**
 * A holder's turn warning (w1832): the game repo's bench_queue.py set a deadline on its ticket because another worker
 * waits, and warned it five minutes before (the ticket's limit.json). The daemon reports each with its stats; the portal
 * messages the worker once per deadline (server/benchWarnings.ts).
 */
export interface BenchWarning {
  ticket: string;
  session: string;
  mode: 'shared' | 'exclusive';
  what: string;
  /** When its turn ends (epoch ms), and why (bench_queue.py's words). */
  deadline: number;
  why: string;
  /** Set by an urgent release taking the machine (it cannot be waited out). */
  release?: boolean;
  /** Its checkout's state when the daemon read it: uncommitted files, commits not pushed (undefined: no upstream). */
  dirty?: number;
  unpushed?: number;
  branch?: string;
}

/**
 * One ticket in a machine's bench queue, as the machine view shows it (w1835): who took it, for what, and its times. `since`
 * is when it was granted (a holder) or taken (a waiter); `until` a holder's hold bound (bench_queue.py max_min).
 */
export interface BenchTicketGlance {
  ticket: string;
  mode: 'shared' | 'exclusive';
  what: string;
  session?: string;
  /** w4620: the priority the queue serves it at (its session's `level ?? priority` in priorities.json; unmarked: low). */
  priority?: WorkPriority;
  requests?: string[];
  host?: string;
  sandbox?: string;
  since?: string;
  /** When its turn ends: the deadline a waiter set (`deadline`), else an exclusive ticket's turn (granted + `turnMin`, which
   * it outlasts while nobody waits); none for an exempt ticket or a shared one nothing waits behind (w1832). */
  until?: string;
  /** An exclusive ticket's turn in minutes (bench_queue.py turn_min, 30; a ticket from an older copy keeps its max_min). */
  turnMin?: number;
  /** The deadline a waiter set on its turn (limit.json, w1832), when it was warned, why, and whether an urgent release set it. */
  deadline?: string;
  warned?: string;
  why?: string;
  release?: boolean;
  /** Work FF Factory exempts from the turn limits (priorities.json, w1832): the urgent release lane's builder or the nightly's worker. */
  exempt?: 'release' | 'nightly' | 'approved';
  /** w3186: an exclusive ticket taken under a person's approved turn (its info.json `approved`), and when its clock started
   * (turn.json, after the machine's CI jobs drained); `turnMin` is then the approved minutes. */
  approved?: boolean;
  turnStart?: string;
  /** w3454: the grant still waits out the machine's CI jobs (turn.json ci_wait): its turn has not started. */
  ciWait?: boolean;
  /** The urgent release lane's own ticket (it pre-empts the holders, w1656). */
  preempt?: boolean;
  /**
   * w1860: it keeps the lock until it lets go, because only lower-priority work waits behind it (bench_queue.py keep.json;
   * a shared group's priority is its highest running ticket's): since when, why, and the holder's (or group's) priority.
   * No `until` then: no turn end applies until a ticket of its priority or higher waits.
   */
  keeps?: { since: string; why?: string; priority?: string };
  /** w2410: a waiting ticket parked because its worker is away (bench_queue.py, w1984): why. It holds nobody back and waits last. */
  parked?: string;
}

/**
 * What a machine's bench queue does now (w1835; lothsahn, 2026-10-23: "Please display on FF factory's webpage for the
 * machine view whether each machine is in shared or exclusive lock mode"): `exclusive` while a timed leg (or an old-style
 * bench lock, `legacy`) holds it, `shared` while only shared tickets run (builds, compiles, editor boots), else `free`.
 * `running` lists the holders (at most BENCH_STATE_MAX_RUNNING; `runningCount` counts them all), `waiting` the tickets not
 * granted yet, and `nextExclusive` the first timed leg among them in the queue's own order, with `ahead` waiters before it.
 */
export interface BenchState {
  mode: 'free' | 'shared' | 'exclusive';
  running: BenchTicketGlance[];
  runningCount: number;
  waiting: number;
  nextExclusive?: BenchTicketGlance & { ahead: number };
  /**
   * w1949: the tickets not granted yet, in the queue's own order (a waiting urgent release first), each with `ahead` waiters
   * before it; at most BENCH_STATE_MAX_WAITERS. The ledger shows a request Blocked on the lock while its worker's ticket is
   * here (shared/queueWaits.ts). Absent while nothing waits, and from a daemon before w1949.
   */
  waiters?: (BenchTicketGlance & { ahead: number })[];
  /** An old-style lock's owner line (quiet_gate.sh before w1615): no ticket, so no request or worker. */
  legacy?: { owner: string; since: string };
  /** A machine FF Factory runs one worker on (priorities.json single_worker): no turn limits, warnings or pre-emptions. */
  singleWorker?: boolean;
  /** What an exclusive turn closed for its run (w1829, machine/benchTurn.ts): the sandboxes whose editors it closed and the
   * game players it asked to quit. */
  closed?: { editors: string[]; players: number };
  /**
   * w1923: timing calls of the last hour made outside an exclusive ticket (the queue's timing.jsonl: refused, or let
   * through by a `// ff-not-timing:` comment), newest first, at most BENCH_STATE_MAX_UNTIMED; `untimedCount` counts them all.
   */
  untimed?: UntimedTiming[];
  untimedCount?: number;
}

/** One timing call outside an exclusive ticket (w1923; the game repo's scripts/bench/timing_gate.py log). */
export interface UntimedTiming {
  at: string;
  via: string;
  outcome: 'refused' | 'not-timing';
  session?: string;
  sandbox?: string;
  markers?: string[];
  why?: string;
}

export interface BenchQueueReport {
  timed: number;
  first?: string;
}

/**
 * A machine's bench lock as its daemon reads it (w1600, machine/benchLock.ts): the owner line the game repo's
 * scripts/bench/quiet_gate.sh wrote (`<host> pid <pid> <user> <time> <what> (<dir>)`), and since when (the lock's mtime).
 */
export interface BenchLock {
  owner: string;
  since: string;
}

/**
 * Whether the run holding `lock` runs in the folder `dir` or below it (w1607): the owner line ends with the run's folder,
 * `($PWD)`, which Git Bash writes as /f/ffw/... for F:\ffw\.... Compared without case and slash differences.
 */
/**
 * Whom a request's open question waits on (w2867): the person it was handed to, else its requester. w2850 read "Waiting on
 * input on lothsahn" after lothsahn said "Ask ben", because every reader took the requester.
 */
export const questionFor = (w: Pick<WorkItem, 'question' | 'requestedBy'>): Requester[] => (w.question?.for?.length ? w.question.for : [w.requestedBy]);

export function benchLockIn(lock: BenchLock | undefined, dir: string): boolean {
  const ran = /\(([^()]+)\)\s*$/.exec(lock?.owner ?? '')?.[1];
  if (!ran) return false;
  const key = (p: string) =>
    p
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/([a-z])\//i, '$1:/')
      .replace(/\/+$/, '')
      .toLowerCase();
  const [a, b] = [key(ran), key(dir)];
  return !!b && (a === b || a.startsWith(`${b}/`));
}

// ---- machines (docs/machines.md) ----

export type MachineStatus = 'deploying' | 'ready' | 'error';

/** What a machine runs: a Mac (LaunchAgent), a Windows PC (Task Scheduler) or a Linux PC (a systemd user service), docs/machines.md. */
export type MachinePlatform = 'darwin' | 'win32' | 'linux';

/** "Mac", "Windows PC" or "Linux PC", for sentences about a machine (a record from before platforms is a Mac). */
export const platformNoun = (p: MachinePlatform | undefined) => (p === 'win32' ? 'Windows PC' : p === 'linux' ? 'Linux PC' : 'Mac');

/**
 * A machine's kind, for people. A record waiting for its install (a join code, add_machine worker_install) has no platform
 * until its PC tells the portal, so it is not called a Mac (w1603: desktop-coosego, a Windows PC, showed as a Mac).
 */
export const machineKind = (m: { platform?: MachinePlatform; awaitingInstall?: string }) => (!m.platform && m.awaitingInstall ? 'new machine, its system not known until it joins' : platformNoun(m.platform));

/** A Node `process.platform` as a machine platform (anything that is neither Windows nor Linux is taken for a Mac). */
export const machinePlatformOf = (p: string): MachinePlatform => (p === 'win32' ? 'win32' : p === 'linux' ? 'linux' : 'darwin');

/** A machine's daemon folder: its app_dir, else <home>/.ff-factory. */
export const appDirOf = (m: Pick<Machine, 'appDir' | 'home'>) => m.appDir || `${m.home}/.ff-factory`;

/** A machine's pause settings (w1532), kept by its daemon in pause.json and changed from its tray app. Times are its local time. */
export interface MachinePauseSettings {
  /** Work runs only inside the window: it unpauses at `start` and pauses at `end` ("HH:MM"; an end not after the start is the next day). `days`: 0 Sunday to 6 Saturday, the day a window starts. */
  schedule: { enabled: boolean; start: string; end: string; days: number[] };
  /** A key or click no program injected pauses it until `idleMinutes` pass without one. */
  activity: { enabled: boolean; idleMinutes: number };
}

/** A machine's pause state as its daemon reports it (w1532, machine/pauseRules.ts). */
export interface MachinePause {
  paused: boolean;
  /** Why: the tray (manual), the schedule, or a person's input (activity). Running without a reason: no schedule set. */
  reason?: 'manual' | 'schedule' | 'activity';
  /** One line for people: "someone is using this PC: work resumes 90 min after the last key or click (at 15:40 …)". */
  detail: string;
  /** When this state began, and when it changes by itself next (ISO). */
  since?: string;
  until?: string;
  settings?: MachinePauseSettings;
  /** The tray app: "running" in the logged-on session, or why it is not. */
  tray?: string;
  /** When the daemon reported it. */
  at?: string;
}

/** w11510: whether a person's hold of a machine stops its CI runners too ('everything') or its agents only. */
export type HoldScope = 'everything' | 'agents';

/** A person's drain of a machine (w5878, Machine.drain): who asked, in their own words, and who set it. */
export interface MachineDrain {
  /** The person's own words, quoted: "Hold new work on LothDesktop and let the running workers finish". */
  words: string;
  /** The person who said them. */
  who: string;
  /** Who set it: "dispatcher", or a person's orchestrator. */
  by: string;
  /** When it was set (ISO). */
  at: string;
  /** When it lifts by itself (ISO); absent: until hold_machine lift. */
  until?: string;
  /** Requests whose new workers may still go there (lowercase ids), as placement.holdExcept. */
  except?: string[];
  /**
   * w5895: whose resumes the drain lets through. 'running' (the default since w5895: "let the running workers finish, and
   * none resume"): only the workers mid-turn when it was set (`running`) and the excepted requests' workers; 'all': every
   * worker already there (w5878's drain). WARN-ONLY for now: a resume 'running' would hold is logged and shown, not held.
   * Absent on a drain set before w5895: 'all'.
   */
  resumes?: 'running' | 'all';
  /**
   * w11510: what the drain holds. 'everything' (the default, and a drain with none): agents, and the machine's CI runners
   * stop as each finishes its job (w5916). 'agents': agents only; its runners go on at the ci_runners counts.
   */
  scope?: HoldScope;
  /** w5895: the worker sessions mid-turn there when the drain was set. */
  running?: string[];
}

/** A machine's worker write fence as its daemon reports it (w5555, machine/fenceGate.ts). */
export interface WorkerFenceReport {
  /** off: this OS's fence key is absent (switched off on purpose); setting_up: workers wait; on; failed: workers are held. */
  state: 'off' | 'setting_up' | 'on' | 'failed';
  /** Which fence: macOS Seatbelt, Linux Landlock, Windows Low integrity. */
  kind?: 'seatbelt' | 'landlock' | 'low';
  /** Why it failed: the probe's error, for the portal's alert. */
  why?: string;
  /** When it reached this state (ISO). */
  since?: string;
  /**
   * Windows (w6003): the integrity level a sandbox agent's own commands were measured at (machine/agentIntegrity.ts:
   * whoami.exe /groups by the agent's route), read from the level and not the fence setting. Absent: not measured.
   */
  agentIntegrity?: AgentIntegrity;
  /** Why it could not be measured, when it was tried and gave no level. */
  agentIntegrityWhy?: string;
  /** When it was measured (ISO). */
  agentIntegrityAt?: string;
}

/** A Windows integrity level (its Mandatory Label), lower-cased: Low is S-1-16-4096, Medium S-1-16-8192. */
export type AgentIntegrity = 'untrusted' | 'low' | 'medium' | 'high' | 'system';

import type { RunnerHoldReport } from './runnerHold.ts';

export interface Machine {
  /** w11545: in a project's own portal, where the computer stands with it (shared/projectLink.ts), as the main portal last said. */
  projectLink?: ProjectLink;
  /** Short name, e.g. "m5"; also the MCP/label id. Lower-case (MACHINE_ID). */
  id: string;
  /** The id as it was typed when it has capitals, e.g. "LothDesktop" for lothdesktop: shown in its place. */
  name?: string;
  /** ssh host alias this host deploys to (user@host once its worker installer registered its ssh, w568). */
  host: string;
  /**
   * What its worker installer registered for the portal's ssh (w568, server/machineSsh.ts): the user and name the
   * portal reaches it by, and its sshd's host keys, pinned in the portal's known_hosts2.
   */
  ssh?: { user: string; host: string; hostKeys: string[]; at: string };
  /**
   * w10946: a registration from this computer whose host keys are not the pinned ones, waiting for an owner on its page.
   * `ssh` and its pins stay in force meanwhile. `id` names this exact change; fingerprints as `ssh-keygen -lf` prints them.
   */
  sshPending?: { id: string; user: string; host: string; hostKeys: string[]; at: string; from: string; fingerprints: string[]; pinned: string[] };
  /**
   * Its worker install has no portal ssh (w4674): it joined with -NoSsh (the worker join, w1596), so no sshd answers on
   * port 22 there by design. Its daemon's hello says so (root.json); the portal and the ops worker then plan no ssh to it
   * (server/machines.ts sshProblem): an update goes over its daemon's link, work on it to a local worker in its sandboxes.
   */
  noSsh?: true;
  /** The label, like a sandbox's purpose line. */
  purpose: string;
  /** Deployment state; `online` says whether the daemon is connected right now. */
  status: MachineStatus;
  statusDetail?: string;
  online: boolean;
  lastSeen?: string;
  /** Mac or Windows PC; found over ssh at deploy and reported in the daemon's hello. Unset: a Mac (records from before). */
  platform?: MachinePlatform;
  /** The daemon was stopped on purpose (machine_daemon stop): not redeployed while offline until started again. */
  daemonStopped?: boolean;
  /**
   * When the offline backstop (w6784, server/machines.ts `backstop`) last acted on it, or warn-only said it would (ISO). Kept on
   * the record so its 30-minute limit holds across portal restarts (w6806).
   */
  backstopAt?: string;
  /**
   * Its owner paused FF Factory work on it (w1532, docs/machines.md "Pausing a machine"): from its tray app, its schedule or
   * a person's input there, as its daemon last reported. While `paused`, it counts as held (placement.hold) and its workers
   * hand their requests back. Absent: a daemon before w1532 (never paused).
   */
  pause?: MachinePause;
  /**
   * A drain a person asked for in their own words and the dispatcher or their orchestrator set with hold_machine (w5878):
   * no new work, no move and no pair leg goes there, while the workers already there run on and finish. Kept by the portal
   * (not config, not the daemon); lifted with hold_machine lift, or by itself at `until`. server/machineDrain.ts.
   */
  drain?: MachineDrain;
  /**
   * daemon.json settings its redeploys over ssh write, kept from when it was the portal's own host (convert_machine,
   * w466): the MCP-for-Unity server and the idle-editor stop it had from the portal's config.
   */
  daemonExtras?: { unityMcpServer?: { command: string; args: string[]; env?: Record<string, string> }; sandboxIdleStopMinutes?: number; hostGuard?: MachineGuardSettings };
  /** Its daemon runs the host guard (w466, machine/hostGuard.ts) and this is its last state: the sandbox drive, disk levels, what waits. */
  guard?: Pick<HostHealth, 'checkedAt' | 'sandboxRoot' | 'level' | 'detail' | 'blocked'>;
  /**
   * Its worker write fence (w5555, machine/fenceGate.ts): off (this OS's key absent, on purpose), setting up, on, or failed
   * with the probe's error. A failed fence holds its sandbox workers, and placement counts the machine busy.
   */
  fence?: WorkerFenceReport;
  /**
   * w5916: what a person's hold (placement.hold, a drain) does to its CI runners, as its daemon last said: which are
   * stopped, which still run a job. Absent with no hold. Shown beside the hold (runnerHoldText).
   */
  runnerHold?: RunnerHoldReport;
  /**
   * Its daemon was sent to another portal URL (relocate_machines, w466): this portal does not redeploy it while it is
   * away (that would pull it back). Cleared when it says hello here again.
   */
  relocatedTo?: { url: string; at: string };
  /** The machine's main Final Factory clone: where its agents work. */
  repoPath: string;
  home: string;
  /**
   * The worker root it was installed in (w513, scripts/worker; docs/worker-install.md): one folder holding its daemon,
   * clone, sandboxes, player slots, nightly lab and temp. Reported in the daemon's hello; a redeploy keeps it.
   */
  root?: string;
  /**
   * When add_machine worker_install made this record (w676): a new machine waiting for its worker installer, which
   * runs on the machine itself. Never deployed over ssh while set; its daemon's first hello clears it.
   */
  awaitingInstall?: string;
  /** Its folders before it moved into a root (w513 migration), restored if its daemon comes back without one (a rollback). */
  preRoot?: { appDir?: string; repoPath: string; tempDir?: string; sandboxRoot?: string; librarySeed?: string };
  /** The daemon's folder (code, logs, agents, daemon.json) when not the default <home>/.ff-factory (add_machine app_dir). */
  appDir?: string;
  /** A folder holding Unity editor versions (<root>/<version>/...), searched before Unity Hub's defaults. */
  unityEditorRoot?: string;
  /** The Unity editor executable itself (Unity.exe, or .../Unity.app/Contents/MacOS/Unity): wins over any lookup. */
  unityPath?: string;
  /** Scratch folder for its agents (TMP, TEMP and TMPDIR of their processes); unset: the system's. */
  tempDir?: string;
  /** The folder its sandboxes (git worktrees of repoPath) live in; unset: the machine has no sandboxes. */
  sandboxRoot?: string;
  /** Sandboxes that may exist there at once (default 3 once sandboxRoot is set). */
  maxSandboxes?: number;
  /** Agents that may run at once in one of its sandboxes (default 2). */
  maxAgentsPerSandbox?: number;
  /** Unity editors of its sandboxes that may run at once (default 2; the main clone's editor is not counted). */
  maxUnity?: number;
  /** Its disk guard: below this many GB free on the sandbox volume, no new sandboxes or sandbox editors (default 15, DISK_WARN_GB_DEFAULT). */
  diskWarnGB?: number;
  /** Below this, idle sandbox editors are stopped and busy sandbox agents asked to checkpoint (default 10, DISK_CRITICAL_GB_DEFAULT). */
  diskCriticalGB?: number;
  /** Its sandboxes, as its daemon last reported them (portal-owned: purpose and sessionIds). */
  sandboxes?: MachineSandbox[];
  /**
   * The portal's own host (docs/beast-machine.md): its daemon runs on this computer, is deployed and controlled
   * without ssh, and takes over the host's sandboxes. Its unset settings follow the portal's config (sandboxRoot,
   * limits, protectedPaths, librarySeed, the workers' Claude account). At most one machine is local.
   */
  local?: boolean;
  /**
   * w10894: its agent limit, the agents that may be mid-turn on it at once. Every agent takes one slot: in a game sandbox,
   * in a light agent folder or standing. Unset only on a record without sandboxes (server/machines.ts agentCap).
   */
  agentLimit?: number;
  /** Retired by agentLimit (w10894), read by nothing here: kept for a portal rolled back to a version before it. */
  maxSandboxAgents?: number;
  /** Folders its agents must never touch and its clean-up never deletes, besides its main clone and daemon folder (e.g. a live game). */
  protectedPaths?: string[];
  /** A warm Library folder new sandboxes are seeded from first (else the main clone's, else a sandbox's). */
  librarySeed?: string;
  /** How the seed is copied on Windows: "clone" (Copy-Item, which block-clones on a ReFS Dev Drive) or "robocopy" (the default). */
  librarySeedCopy?: 'robocopy' | 'clone';
  /** Room a Library copy needs, in GB, on top of disk_warn_gb (default 30). */
  librarySeedGB?: number;
  /** Its sandbox editors run at below-normal priority. Off is the standard on every machine (w10397). */
  unityBelowNormal?: boolean;
  /** w11648: this computer keeps one FFU build and its agent going (docs/ffu-sandboxes.md, "A computer that always builds"). Absent: off. */
  steadyFfu?: boolean;
  /** w10397: unityBelowNormal is a choice made since off became the standard, so the portal's one-time change to off is done here. */
  unityPriorityChosen?: true;
  /**
   * w7026: a cap on the frame rate of every game player its daemon starts for a timed run's legs (30 to 1000; unset: none).
   * LothLaptop hard-powered off 2 to 4 minutes into uncapped legs. The daemon appends `-ffFeelFps <cap>` after a variant's own arguments.
   */
  playerMaxFps?: number;
  /**
   * w7026: game launch flags this computer must never start a player with (up to 16, each "-" and at most 64 characters;
   * unset: none). LothLaptop powered off hard three times, each on a timed leg started with `-force-device-index 1` (its
   * Radeon iGPU). The portal refuses a timed run whose variant holds one and places no run there; the daemon refuses the leg.
   */
  playerRefusedArgs?: string[];
  /**
   * New sandboxes are their own git repos that borrow the main clone's objects (objects/info/alternates), not worktrees of
   * it (w5614, docs/machines.md "Slot repos"): a commit there writes nothing into the clone. 'new': new sandboxes only;
   * 'all': also each free, idle worktree sandbox, one at a time. Unset or 'off': worktrees.
   */
  slotRepos?: 'new' | 'all' | 'off';
  /**
   * w6411 (machine/commitCharge.ts): its daemon's commit-charge check before an editor start or a unity-slot grant on
   * Windows. Unset or 'warn': it logs what it would refuse and refuses nothing; 'off': no check, no log line.
   */
  commitCheck?: 'warn' | 'off';
  /**
   * Why it takes no timed runs (w1861, add_machine no_timed_runs; server/machines.ts noTimedRunsOf): its bench queue refuses
   * a timing ticket and placement sends timed work elsewhere. Unset: the default (NO_TIMED_RUNS: m5); "" clears it.
   */
  noTimedRuns?: string;
  /**
   * Why it runs no game players (w4621, add_machine no_players; server/machines.ts noPlayersOf): placement sends no timed leg
   * and no pair-run leg there (both run built players or FFU clients), and the guard refuses a worker's own start of one (w11617,
   * server/workBarsGuard.ts); its Unity editor, play mode included, still takes work.
   * Unset: the default (NO_PLAYERS: m3, Ben's w3740 hold); "" clears it.
   */
  noPlayers?: string;
  /**
   * w8509: its work settings (noBuildWork, noLoadTests, noGpuWork; w11267: noNewHeavyWork) as machine_settings set them, with who, why and when. A
   * setting with no entry takes its default (shared/workSettings.ts WORK_SETTING_DEFAULTS: LothLaptop no load tests and no
   * GPU work, BEAST no load tests); an entry with on: false turns a default off.
   */
  workSettings?: import('./workSettings.ts').WorkSettingsRecord;
  /** w10899: how many ffu build slots it may have, as machine_settings ffuBuildSlots set it, with who, why and when. No entry: the default, 4. */
  ffuSlotCount?: import('./ffuSlotCount.ts').FfuSlotCountEntry;
  /** w10898: its memory marks for builds beside a CI job, as machine_settings ciMemoryGB set them. No entry: its default. */
  ciMemory?: import('./ciMemorySetting.ts').CiMemoryEntry;
  /**
   * w9551: how many CI runners of each kind it runs, as ci_runners set them, with who, why and when. A kind with no entry
   * takes its default (shared/ciRunnerCounts.ts CI_RUNNER_COUNT_DEFAULTS), else all its runners.
   */
  ciRunnerCounts?: import('./ciRunnerCounts.ts').CiRunnerCountsRecord;
  /** w10894: who last set each of its limits with machine_settings, and why; the value in force is its own field (agentLimit). */
  limitSettings?: { agentLimit?: { count: number; why: string; by: string; at: string } };
  /** w9551: its CI runners and their live state, as its daemon last said (machine/ciRunnerScale.ts). */
  ciRunners?: import('./ciRunnerCounts.ts').CiRunnersReport;
  /**
   * Why it is play-only (w1946, add_machine play_only; docs/machines.md "A play-only timing machine"): it takes no workers,
   * no standing agents and no sandbox, and runs the timed A/B legs other computers build (timed_run, server/timedRuns.ts)
   * under its own exclusive bench ticket. Unset or "": an ordinary computer.
   */
  playOnly?: string;
  /**
   * w7002 (enforce): the portal values its machine config file and the portal last agreed on, by key, so the next report
   * tells which side changed (shared/machineConfig.ts portalConfigSync). Kept by the portal, never a choice.
   */
  machineConfigBase?: Record<string, unknown>;
  /**
   * w7080: the portal's writes to the file its daemon is not done with yet (server/machines.ts mcSent), kept on the record
   * so a restarted portal still knows them: an older write of its own the file shows is not taken as the file's change.
   */
  machineConfigSent?: { seq: number; at: number; values: Record<string, unknown[]> };
  /** Portal URL the daemon connects to. */
  portalUrl: string;
  sessionIds: string[];
  /** w11545: the newest sessions the portal removed here, told to its daemon at each welcome: a `remove` reaches only a computer that is online. Not sent to the page. */
  removedSessions?: string[];
  /** Reported by the daemon. */
  /** baseline (w6603, shared/machineBaseline.ts): its tools' versions and feature keys, for the per-OS drift check. */
  info?: { hostname: string; os: string; node: string; claude?: string; daemon: string; platform?: MachinePlatform; baseline?: MachineBaseline; machineConfig?: MachineConfigReport; terminalWindows?: number };
  /** Its Steam client as its daemon last read it (w2459, shared/steam.ts): installed, running, the signed-in account id and name. */
  steam?: SteamClient;
  /** Whether it reboots itself when its daemon stays stuck, and when it last did or (warn only) would have (w6792, shared/selfReboot.ts). */
  selfReboot?: SelfRebootInfo;
  /** Its desktop session as its daemon last read it (w2459, shared/desktop.ts): a locked screen takes no menu clicks. */
  desktop?: DesktopSession;
  git?: GitStatus;
  /** The daemon's last clean-up pass (server/cleanup.ts). */
  lastCleanup?: CleanupSummary;
  createdAt: string;
}

/**
 * A sandbox on a machine (docs/machines.md, "Machine sandboxes"): a git worktree of the machine's main clone in its
 * sandboxRoot, on its own branch, with its own Library and Unity editor. The daemon owns the folder, git and Unity
 * state; the portal owns purpose and sessionIds.
 */
export interface MachineSandbox {
  /** The folder name, also the Unity project and MCP instance name ("<id>@<hash>"). Addressed as "<machine>/<id>". */
  id: string;
  /**
   * "light" (w5924, machine/lightFolders.ts): a light agent folder, `<sandbox_root>/agent-work/<id>` (ids agent1, agent2,
   * ...), for work that needs only an agent slot: a plain folder, no branch, no Library, no editor. It counts against the
   * machine's agent cap only, never among its game sandboxes (shared/sandboxKind.ts). Unset: a game sandbox.
   */
  kind?: 'light';
  branch: string;
  base: string;
  path: string;
  purpose: string;
  status: SandboxStatus;
  statusDetail?: string;
  createdAt: string;
  unity: MachineSandboxUnity;
  sessionIds: string[];
  /**
   * w11545: a light folder this portal made, so every worker it ever had is in this portal's books. Set and kept by the portal; without
   * it, a folder with no worker of this portal in it may be another portal's, and is not deleted (server/placeAgain.ts lightStranger).
   */
  madeHere?: boolean;
  /** w11587: a light folder of another portal on this computer (its own daemon made it): no worker of this portal starts there, and it is neither counted nor cleaned up here. Sent by the daemon. */
  otherPortal?: true;
  /** w11573: with `otherPortal`: the project it belongs to was disconnected from this computer and left it. An admin may free it; nothing does so by itself. */
  leftBy?: string;
  git?: GitStatus;
  /**
   * Old agent hosts whose process trees still run here while the daemon stops them (w799): the sandbox is not free
   * until they are gone. Sent by daemons from w799 on; an older portal ignores it.
   */
  lingering?: { sessionId: string; pid: number; since: string }[];
  /** w11563: why the sandbox is not free: it may hold unsaved work of a worker its portal does not know (machine/sandboxWorkers.ts). An older portal ignores it. */
  kept?: string;
  /**
   * Its editor was closed because its Live view sat idle (w1746, docs/live-view.md "Idle editors close"): when, after how
   * many idle minutes, and the scenes saved first. It starts again at the next message to a worker there. Cleared when the
   * editor starts by any path. Sent by daemons from w1746 on; an older portal ignores it.
   */
  idleClosed?: MachineSandboxIdleClosed;
  /**
   * Free to take, as list_sandboxes marks it FREE (server/agents.ts free(): no live agent, none spoken for or held, no
   * bench lock or lingering host). Set by the portal on what it sends a page (w2067, server/index.ts machineView), never
   * by a daemon and never saved: the dashboard counts in-use sandboxes from it.
   */
  free?: boolean;
}

export interface MachineSandboxIdleClosed {
  at: string;
  minutes: number;
  saved?: string[];
}

export interface MachineSandboxUnity {
  state: 'stopped' | 'starting' | 'running' | 'crashed';
  pid?: number;
  detail?: string;
  logPath?: string;
}

/**
 * The disk guard's defaults, in GB free on the sandbox volume (w628, measured on BEAST 2026-10-07 in a warm sandbox):
 * opening the editor and force-reimporting every script grew its Library by under 10 MB, a development player build
 * wrote 2.1 GB of output and 0.25 GB of Library, a release build 2.0 GB of output and 2.5 GB of Temp (gone when the
 * editor closes), and a whole day's sandbox session (a develop merge, Burst recompiles, one build) at most 7.6 GB. So
 * an editor needs about 10 GB on top of the 10 GB floor, where idle editors stop and busy agents checkpoint. Since w1951
 * (lothsahn, 2026-10-23: "Let's set 10,15,20 as defaults in code for all new installs"): critical 10, warn 15, and the
 * clean-up soft threshold 20 above them (CLEANUP_SOFT_GB_DEFAULT), so a machine cleans up before its guard refuses work.
 */
export const DISK_WARN_GB_DEFAULT = 15;
export const DISK_CRITICAL_GB_DEFAULT = 10;

/**
 * w10337: a daemon.json's pool with the standard disk lines in place of its own, for the time between a daemon's start and the
 * portal's welcome. Its own are whatever an installer once wrote (m3: 50 GB, long after the portal's went to 15), and no tool
 * changes them; a computer that must differ has its lines on its record in the portal (add_machine disk_warn_gb), which the welcome
 * brings.
 */
export const withStandardDiskLines = <T extends { diskWarnGB: number; diskCriticalGB: number } | null | undefined>(pool: T): T =>
  pool ? { ...pool, diskWarnGB: DISK_WARN_GB_DEFAULT, diskCriticalGB: DISK_CRITICAL_GB_DEFAULT } : pool;
/**
 * w3328: a disk clean-up request's worker (WorkItem.diskCleanup) starts past a machine's low-disk gate, the warn and the critical
 * level both, down to this many GB free on every low volume; below it even that worker waits. A fresh worker with one clone
 * wrote 68 MB to its temp folder (measured on BEAST, 2026-11-06), so 3 GB leaves it about forty times that, with room for the
 * agents told to commit and end their turn at the critical level to finish their last writes.
 */
export const DISK_CLEANUP_FLOOR_GB = 3;
/** A machine's clean-up soft threshold (config machines.cleanup.softFreeGB) when config names none: 20 GB (w1951; it was 80). */
export const CLEANUP_SOFT_GB_DEFAULT = 20;

/** The pool settings the portal sends a daemon (welcome) and a deploy writes into daemon.json. */
export interface SandboxPoolSettings {
  root: string;
  maxSandboxes: number;
  maxAgentsPerSandbox: number;
  maxUnity: number;
  diskWarnGB: number;
  diskCriticalGB: number;
  /** Protocol 6 (docs/beast-machine.md): the computer's agent limit (Machine.agentLimit), for a daemon from before w10894. */
  maxAgents?: number;
  /** Protocol 6: the Library new sandboxes are seeded from first. */
  librarySeed?: string;
  librarySeedCopy?: 'robocopy' | 'clone';
  librarySeedGB?: number;
  /** Protocol 6: start sandbox editors at below-normal priority. */
  belowNormal?: boolean;
  /** w11648: keep one FFU build and its agent going here (Machine.steadyFfu); an older daemon ignores it. */
  steadyFfu?: boolean;
  /** w7026: cap on a timed leg's player frame rate (Machine.playerMaxFps); an older daemon ignores it. */
  playerMaxFps?: number;
  /** w7026: launch flags no timed leg's player on this computer starts with (Machine.playerRefusedArgs); an older daemon ignores it. */
  playerRefusedArgs?: string[];
  /** w5614: sandboxes are slot repos (Machine.slotRepos). An older daemon ignores it and makes worktrees. */
  slotRepos?: 'new' | 'all';
  /** Protocol 6: folders clean-up never deletes (a live game), besides the clone, the sandboxes and the daemon's folder. */
  protectedPaths?: string[];
  /** w6411: the commit-charge check (Machine.commitCheck): "off" turns it off; unset: warn-only. An older daemon ignores it. */
  commitCheck?: 'warn' | 'off';
}

// ---- providers (docs/ffbox-integration.md): FFBox, reached through the connector it runs ----

/** What one kind of requester gets in a provider class: operators run on their own Claude plan, Discord strangers on FFBox's model. */
export interface ProviderClassModel {
  requester: 'operator' | 'discord';
  model: string;
  tier: 'full' | 'simple';
}

/** A kind of container a provider offers, as its connector last reported it (server/providerProtocol.ts). */
export interface ProviderClass {
  name: string;
  network: 'fenced' | 'open';
  gpu: boolean;
  /** The model FF Factory's own work (operator-requested or automatic) runs on, e.g. "claude-opus-5-5". */
  model: string;
  /** full: any well-briefed task. simple: small, well-scoped work only. */
  tier: 'full' | 'simple';
  /** The model and tier per kind of requester, when the connector reports them; they win over model and tier. */
  models?: ProviderClassModel[];
  unity: string[];
  free: number;
  max: number;
  note?: string;
}

export interface ProviderCapacity {
  classes: ProviderClass[];
  queue: number;
  state: 'running' | 'draining' | 'updating' | 'stopped';
  holds: string[];
  /** When the portal received it. */
  at: string;
}

/** One FFBox conversation, as reported. `title` is untrusted text (it can carry what a player wrote). */
export interface ProviderConversation {
  id: string;
  source: 'discord' | 'intake' | 'codereview' | 'fff' | 'shell' | 'web' | 'other';
  opener: 'operator' | 'player' | 'fff' | 'system';
  title: string;
  state: 'queued' | 'running' | 'idle' | 'blocked' | 'closed';
  agentClass: string;
  branch?: string;
  pr?: { number: number; state: 'open' | 'merged' | 'closed' };
  verdict?: string;
  costUsd?: number;
  key?: string;
  url?: string;
  /** Protocol 2: the Discord thread (or reply-chain root message) the conversation lives in. */
  threadId?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * One FFBox conversation as FF Factory shows it (w426): FFBox's own page is on Lothsahn's network only, so the web UI
 * renders the connector's `conversation` answer (docs/ffbox-connector-contract.md, "Read-only queries"). Every field is
 * checked and every text cleaned on the server; all of it is FFBox data, players' words included, shown as plain text.
 */
export interface ProviderConversationView {
  id: string;
  /** Answered by FFBox just now; false: the last answer kept for this conversation (`receivedAt`), or none (`error`). */
  live: boolean;
  /** When FFBox wrote the answer, and when FF Factory got it. */
  at?: string;
  receivedAt?: string;
  /** Why there is no live answer (FFBox's error code), with its own words when it gave them. */
  error?: string;
  reason?: string;
  /** What the conversation list holds for it (title, state, PR, and `url`, FFBox's page on Lothsahn's network). */
  summary?: ProviderConversation;
  conversation?: { title?: string; state?: string; kind?: string; agentClass?: string; branch?: string; verdict?: string; costUsd?: number; discordLink?: string; reportIds?: string[]; ledger?: string; updatedAt?: string };
  /** Newest first. */
  turns: ProviderTurn[];
  page?: { offset: number; limit: number; total: number };
}

export interface ProviderTurn {
  id?: number;
  seq?: number;
  trigger?: string;
  status?: string;
  requester?: 'operator' | 'player';
  venue?: 'public' | 'private';
  queuedAt?: string;
  startedAt?: string;
  endedAt?: string;
  error?: string;
  /** The turn's own last words. */
  summary?: string;
  runs: { state?: string; costUsd?: number; numTurns?: number; agentSecs?: number; branch?: string; pushed?: boolean; pr?: number; noBranchReason?: string; verification?: { ran?: boolean; compiled?: boolean; testsRun?: number; testsPassed?: number; testsFailed?: number } }[];
  /** The messages it answered: who as a role (a player's display name at most), never an id. */
  messages: { at?: string; from?: 'operator' | 'player' | 'bot'; name?: string; text?: string }[];
  /** What FFBox posted; a held or refused reply has a status and no text. */
  replies: { at?: string; status?: string; text?: string }[];
}

/** One report ffintake filed: only the facts ffintake computed or pattern-checked; never the report's own text. */
export interface ProviderIntakeEvent {
  reportId: string;
  kind: 'crash' | 'desync' | 'hang';
  receivedAt: string;
  /** Whose report it is (w10217); absent is Final Factory. */
  game?: ReportGame | 'unknown';
  gameVersion: string;
  platform: string;
  bytes: number;
  sender?: string;
  desync?: {
    group?: string | null;
    correlationId?: string;
    divergedClient?: number;
    role?: 'host' | 'client';
    localClient?: number;
    sessionEpoch?: number;
    verdictHeartbeat?: number;
    divergedSurfaces?: string;
    happenedAt?: string;
    why?: string;
  };
}

/** FFBox's load, memory and disks, as its connector pushes them (docs/ffbox-connector-contract.md, "metrics"). */
export interface ProviderMetrics {
  /** When FFBox measured them. */
  at: string;
  /** When the portal received them: stale after shared/providerMetrics.ts METRICS_STALE_MS. */
  receivedAt: string;
  cpu?: { load1: number; load5: number; load15: number; cores: number };
  mem?: { totalBytes: number; usedBytes: number; swapTotalBytes?: number; swapUsedBytes?: number };
  /** By role (root, state, cache, ...; joined with "+" where they share a filesystem), never by path. */
  disks: { role: string; totalBytes: number; freeBytes: number }[];
}

/** One checkout FFBox's self-updater pulls (ffbox itself, the agents checkout), as its last pass found it. */
export interface ProviderUpdaterCheckout {
  /** "ffbox", "agents", or another short name. */
  name: string;
  /** ok, ahead, diverged, dirty, failed, missing, disabled, or a newer word. FFBox's `ok` is what decides health. */
  status: string;
  ok: boolean;
  path?: string;
  /** The checkout's HEAD and origin's commit, when known. */
  local?: string;
  origin?: string;
  /** The updater's own words, e.g. "diverged from origin/master; not taking its commits. Fix it by hand". */
  message?: string;
  /** When this status began. */
  since?: string;
  checkedAt?: string;
  /** The last pass that found it ok, and the last that moved it to new commits. */
  okAt?: string;
  updatedAt?: string;
}

/** FFBox's self-updater (docs/ffbox-connector-contract.md, "updater"); shared/updaterHealth.ts decides red or green. */
export interface ProviderUpdater {
  /** When the last pass ended. */
  at: string;
  /** The timer's interval (180 on FFBox): a stall is UPDATER_STALE_INTERVALS of these with no pass. */
  intervalSecs?: number;
  ok: boolean;
  /** Since when `ok` has been what it is. */
  since?: string;
  /** Set while a pass is running, from its start. */
  runningSince?: string;
  checkouts: ProviderUpdaterCheckout[];
  /** The WARNING and ERROR lines of the last pass. */
  warnings: string[];
  /** When the portal received it. */
  receivedAt: string;
}

/**
 * FFBox's operators' dev requests, from its `status` answer's `dev_requests` block (docs/ffbox-connector-contract.md,
 * "status"; shared/devRequestsHealth.ts): its last 24 hours of operators' ffdev turns. ok false: the newest one it
 * decided fell back and ran on FFBox instead of coming here as a dev request.
 */
export interface ProviderDevRequests {
  mode: 'prefer' | 'off';
  ok: boolean;
  windowHours?: number;
  /** Handed to this portal; of those, taken (filed or delivered); run on FFBox after a failed hand-over; not eligible by
   * design; finished without a run by a linked thread's block (somebody else's message there). */
  handed?: number;
  taken?: number;
  fallback?: number;
  skipped?: number;
  blocked?: number;
  /** The newest fallback: when, FFBox's conversation and turn, and its error code (no_ack, connector_not_running, ...). */
  lastFallback?: { at?: string; conversation?: number; turn?: number; error?: string };
  /** When the portal received the status answer it came in. */
  receivedAt: string;
}

/** A provider as the sidebar and system_status see it. The lists are fetched separately (GET /api/providers/<id>/…). */
export interface Provider {
  id: string;
  name: string;
  /** config providers.<id>.enabled (default off). */
  enabled: boolean;
  /** Whether a connector token is configured (its hash; the token itself is never kept). */
  tokenSet: boolean;
  /** Why no token can be checked: none set, or its hash file is missing, unreadable or damaged (never what it holds). */
  tokenProblem?: string;
  /**
   * On the main portal once FFBox is linked to a project's own portal (w11558): that project, and its state as that
   * portal last said. unknown: it did not say, so nothing is claimed. Everything else here is then that portal's word.
   */
  home?: { project: string; name: string; state: 'online' | 'offline' | 'unknown' };
  /** The newest refused connection while none is up. */
  refused?: { at: string; why: string };
  online: boolean;
  connectedSince?: string;
  lastSeen?: string;
  statusDetail?: string;
  /** From the hello. protocol is information only, and absent when the hello did not say one. */
  connector?: { version: string; commit?: string; protocol?: number };
  /** The provider's own page, for links. */
  web?: string;
  /** What the connector said it takes (hello.accepts, e.g. "board", "query"): information only. */
  accepts?: string[];
  /** The read-only queries the connector said it answers (hello.queries): information only, every query is asked. */
  queries?: string[];
  /** The address the last connection that said hello came from. */
  remote?: string;
  /** The first 12 hex of that connection's token SHA-256 (what FFBox's `fffconnector.py set-token` prints). */
  tokenFingerprint?: string;
  /** ffwatch on FFBox, as the last capacity said: up false means down or restarting since `at`. Absent when unknown. */
  ffwatch?: { up: boolean; at?: string; receivedAt: string };
  /** The last query sent to FFBox and how it came back (error: FFBox's code, or timeout / disconnected). */
  lastQuery?: { what: string; ok: boolean; error?: string; at: string };
  /** How the last link closed: the code and reason sent, by whom (portal: FF Factory closed it). */
  lastClose?: { code: number; reason: string; by: 'portal' | 'connector'; at: string };
  /** FFBox's load, memory and disks, as last pushed (shared/providerMetrics.ts); absent from a connector that sends none. */
  metrics?: ProviderMetrics;
  /** FFBox's self-updater as last pushed (shared/updaterHealth.ts); absent from a connector from before w265. */
  updater?: ProviderUpdater;
  /** FFBox's dev requests, from its last status answer (asked every few minutes while connected); absent until one says. */
  devRequests?: ProviderDevRequests;
  capacity?: ProviderCapacity;
  counts: { conversations: number; active: number; intake: number; intake24h: number };
  lastIntakeAt?: string;
}

/** FFBox's intake reports grouped by their coarse signature (shared/intake.ts, docs/ffbox-integration.md section 6). */
export interface IntakeSignature {
  /** `desync:<major.minor.patch>:<diverged surfaces>`, `crash:<major.minor.patch>` or `hang:<major.minor.patch>` (crashes and hangs get a real signature in phase 6). */
  signature: string;
  kind: 'crash' | 'desync' | 'hang';
  versionLine: string;
  surfaces?: string;
  reports: number;
  /** Distinct desync events (the report's group): every peer of one desync is one event. */
  events: number;
  senders: number;
  /** A host and a client report of one event. */
  pair: boolean;
  /** Clears the trust bar: 2+ distinct senders, or a host and client pair. Never for crashes yet. */
  trusted: boolean;
  firstAt: string;
  lastAt: string;
  versions: string[];
  platforms: string[];
  /** Report ids, newest first (at most 20). */
  reportIds: string[];
}

export interface IntakeGroups {
  signatures: IntakeSignature[];
  /** How many reports were grouped (the portal keeps the newest 2000). */
  reports: number;
}

// ---- Max, the Discord bot our agents post as (docs/max.md) ----

export type MaxAction = 'post' | 'reply' | 'ask' | 'edit' | 'thread_create' | 'close' | 'rename';

/** One thing an FF Factory agent did as Max, reported by the ffdiscord CLI through the events file. Text is ours but still shown as plain text. */
export interface MaxEvent {
  id: string;
  at: string;
  action: MaxAction;
  ok: boolean;
  channelId?: string;
  /** "#dev-chat", or the alias the agent passed, as best known. */
  channel?: string;
  /** Set when the channel is a thread: the thread's name and its parent channel. */
  thread?: { id: string; name?: string; parent?: string };
  messageId?: string;
  url?: string;
  /** The first line of what was posted (or the thread name), cleaned; never the whole message. */
  text?: string;
  /** Why it failed, e.g. "403 Missing Permissions". */
  error?: string;
  sessionId?: string;
  /** The session's title when the event arrived. */
  session?: string;
  /** "worker", "standing: <name>", "orchestrator", or "outside FF Factory". */
  agent?: string;
  /** "host" or a machine id. */
  where: string;
}

export interface MaxInboundItem {
  id: string;
  kind: 'message' | 'thread';
  author?: string;
  /** Untrusted Discord text: cleaned, cut short, shown as plain text only. */
  text: string;
  at: string;
  url?: string;
  unread: boolean;
  /** A forum thread's message count. */
  replies?: number;
}

export interface MaxInboundChannel {
  alias: string;
  channelId?: string;
  name?: string;
  kind?: 'text' | 'forum';
  unread: number;
  lastAt?: string;
  error?: string;
}

export interface MaxSummary {
  /** Where the bot token was looked for (a path or a variable name; never the token). */
  token: { found: boolean; source: string; problem?: string };
  health: { state: 'ok' | 'error' | 'unknown' | 'no_token'; bot?: string; checkedAt?: string; error?: string };
  lastError?: { at: string; message: string; channel?: string; action?: string; session?: string };
  lastPost?: { at: string; channel?: string; session?: string };
  counts: { events: number; posts24h: number; errors24h: number };
  inbound: { enabled: boolean; channels: MaxInboundChannel[]; polledAt?: string; nextPollAt?: string };
  /** The file the CLI appends events to on the host (FF_MAX_EVENTS). */
  eventsFile: string;
}

// ---- standing agents (docs/standing-agents.md) ----

export type StandingTrigger = { kind: 'interval'; minutes: number } | { kind: 'cron'; expr: string } | { kind: 'manual' };

/** Tool groups a standing agent may get on top of read-only file access. */
export type StandingToolGroup = 'shell_read' | 'github_comment' | 'delegate';

export const STANDING_TOOL_GROUPS: { value: StandingToolGroup; label: string; hint: string }[] = [
  { value: 'shell_read', label: 'Read-only shell', hint: 'git and gh for reading repos, plus cat/grep/ls-style utilities' },
  { value: 'github_comment', label: 'GitHub comments', hint: 'gh pr/issue comment and comment-only reviews; never approve, merge or close' },
  { value: 'delegate', label: 'Delegate', hint: 'ask for a worker in an unused sandbox (the user approves)' },
];

export type StandingRunTrigger = 'schedule' | 'manual' | 'message';

export type StandingRunOutcome = 'running' | 'ok' | 'error' | 'budget' | 'timeout' | 'stopped' | 'skipped' | 'interrupted';

export interface StandingRun {
  id: string;
  trigger: StandingRunTrigger;
  /** When it came due (schedule) or was asked for. */
  dueAt: string;
  startedAt?: string;
  endedAt?: string;
  outcome: StandingRunOutcome;
  costUsd: number;
  /** The agent's final message, clipped; or why it was skipped/stopped. */
  summary?: string;
  /** Who asked for it: the person for a manual or message run, the system payer (config systemPayer) for a scheduled one. */
  requestedBy?: Requester;
}

/** What the agent is doing now. */
export type StandingState = 'asleep' | 'waiting' | 'running' | 'paused';

export interface StandingAgent {
  id: string;
  name: string;
  charter: string;
  model: string;
  trigger: StandingTrigger;
  /** Absolute working folder on the host (holds NOTES.md). */
  folder: string;
  enabled: boolean;
  budget: { perRunUsd: number; perDayUsd: number; maxMinutes: number };
  tools: StandingToolGroup[];
  /** The one long-lived Claude session this agent resumes every run. */
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  state: StandingState;
  /** Why it is waiting, or the last scheduling problem. */
  stateDetail?: string;
  /** Next scheduled run; undefined for manual-only or paused agents. */
  nextRunAt?: string;
  /** A run that is due but has not started (waiting for a free agent slot). At most one. */
  pending?: {
    trigger: StandingRunTrigger;
    dueAt: string;
    deadline: string;
    text?: string;
    requestedBy?: Requester;
    /** w1126: its start was refused because its person's Claude pool is held: why, when it frees (if known), when to try again. */
    poolWait?: { why: string; next?: string; retryAt: string };
  };
  /** Runs on this machine instead of this host (its folder is then on that machine). */
  machineId?: string;
  /** File this agent's delegation requests into the ledger without the user's approval, within these limits (w527). */
  autoApprove?: AutoApprove;
  /**
   * The person it works for (w527): its delegations are filed in the ledger as their requests. Set when it is created;
   * absent on agents from before, which use the system payer (config systemPayer, else the owner).
   */
  owner?: Requester;
  /** Spend on the host's local date `day` (YYYY-MM-DD). */
  spend: { day: string; usd: number };
  /** Newest last, capped. */
  runs: StandingRun[];
}

export interface StandingAgentInput {
  name: string;
  charter: string;
  model?: string;
  trigger: StandingTrigger;
  enabled?: boolean;
  budget?: Partial<StandingAgent['budget']>;
  tools?: StandingToolGroup[];
  /** A machine id to run on, or '' / undefined for this host. */
  machineId?: string;
  autoApprove?: Partial<AutoApprove>;
  /** Who it works for (StandingAgent.owner); create sets the person who made it when this is absent. */
  owner?: Requester;
}

/**
 * Auto-approval of a standing agent's delegation requests (docs/standing-agents.md, w527): within these limits a
 * request is filed in the ledger with no click, and the dispatcher queues and places it like any request. One that
 * spends money, publishes, changes settings or releases always waits for a person, whatever these say.
 */
export interface AutoApprove {
  enabled: boolean;
  maxPerRun: number;
  maxPerDay: number;
  /** The model and effort suggested to the dispatcher for its worker (it decides). */
  model: string;
  effort: EffortLevel;
}

/**
 * pending: waits for a person. approved: filed in the ledger as `workId` (by a person, or by the auto-approve rules).
 * rejected. expired: only on requests from before w527, whose auto-approval ran out while no free sandbox was found.
 */
export type DelegationStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface DelegationRequest {
  id: string;
  agentId: string;
  agentName: string;
  title: string;
  task: string;
  createdAt: string;
  status: DelegationStatus;
  decidedAt?: string;
  /**
   * The ledger request it was filed as, once approved (w527), or the one that already covered it (`repeat`). The
   * dispatcher queues, places and starts it; its status, workers and PRs are that request's.
   */
  workId?: string;
  /** It asked for work an open or recently finished request of the same agent already covers: not filed again. */
  repeat?: boolean;
  /** Before w527: where an approved request's worker ran, which the portal picked itself. */
  sandboxId?: string;
  machineId?: string;
  sessionId?: string;
  note?: string;
  /** Before w527: auto-approval queued waiting for a free target, or started. */
  auto?: 'queued' | 'started';
  autoApproved?: boolean;
  /** Before w527: when an auto-approved request waiting for a free target expired. */
  expiresAt?: string;
  /** The run it was filed in (the per-run limit). */
  runId?: string;
  model?: string;
  effort?: EffortLevel;
  /** When the delegated worker first finished a turn. */
  finishedAt?: string;
  /** What happened to it, oldest first: "10:02 queued: no free target", "10:05 started in sb2". */
  log?: string[];
  /** Who it is for: the agent's owner (w527; before, the person the run that filed it was for). */
  requestedBy?: Requester;
  /** The person who approved it; absent when auto-approved. */
  approvedBy?: Requester;
}

/** Facts about the host process itself, for the dashboard banner. */
export interface HostStatus {
  /** The server runs with administrator rights, so it refuses to start Unity editors. */
  elevated: boolean;
  /** Why it is still elevated and what fixes it. */
  elevatedWhy?: string;
  /** This portal is a dry run (FFSB_DRY_RUN=1, server/dryRun.ts): what it keeps off. */
  dryRun?: string;
  /** A restart is waiting for busy agents to finish (scripts/restart.ps1 or request_app_update). */
  drain?: DrainStatus;
  /** Disks, the sandbox drive, memory, and what the guard is doing about them (server/hostHealth.ts). */
  health?: HostHealth;
  /** The path from the internet through Funnel to this portal, as the FFBox host's watchdog reports it (server/pathHealth.ts). */
  pathHealth?: PathHealth;
  /** What the VM's unit watchdog (fff-health) did about critical systemd units (server/unitWatchdog.ts). */
  unitWatchdog?: UnitWatchdog;
  /** Claude token pools that need a person's eye, and the dispatcher's reserve in use (server/index.ts tokenWarnings, w739). */
  tokenWarnings?: TokenWarning[];
}

/** One banner about the Claude token pools. No token, only its last four characters. */
export interface TokenWarning {
  /** "pool:<person>" or "reserve:<credential>": a banner's identity, so a dismissed one returns when its text changes. */
  id: string;
  /**
   * exhausted: every token of the person is used up; held: every token is at a limit (new work waits); reserve: runs are
   * inside the dispatcher's buffer; ci-read: the portal's GitHub token cannot read CI on pull requests (w889); github-token:
   * a GitHub token lacks a required repository or permission, or nears its expiry (w904); github-rate-limit: GitHub is rate
   * limiting a token's account, which says nothing about the token's permissions (w1186).
   */
  kind: 'exhausted' | 'held' | 'reserve' | 'ci-read' | 'github-token' | 'github-rate-limit';
  /** The user id whose pool it is: only that person's pages show it (server/index.ts hostForUser). Absent: for everyone. */
  person?: string;
  /** The owners see it too, besides `person` (w904: a GitHub token that lacks a requirement). */
  owners?: boolean;
  text: string;
}

/** One layer of the path from the internet to the portal (deploy/vm/host/pathwatch.sh). */
export interface PathLayer {
  /** "ssh", "1" to "9", "disk", "clock", "loop", "ntfy". */
  id: string;
  /** "tailscaled", "Serve/Funnel route", "tailnet policy", ... */
  name: string;
  verdict: 'ok' | 'warn' | 'fail' | 'skip' | 'none';
  /** When it got this verdict (ISO). */
  since: string;
  checkedAt: string;
  /** The evidence: the log line. No secrets (the watchdog removes them). */
  line: string;
  /** Who must act, for a failure; empty otherwise. */
  who: string;
  /** The last repair the watchdog tried, and how it went. */
  repair: string;
}

/**
 * What the FFBox host's watchdog (fff-vm watch) found along the path from the internet through Tailscale Funnel to the
 * portal, handed to the portal in a file in the VM. The banner shows `problems` (failures nobody has fixed, or that a
 * repair did not fix); `warnings` are for system_status.
 */
export interface PathHealth {
  /** When the watchdog wrote it (ISO). */
  updatedAt: string;
  /** The host that watches. */
  host: string;
  /** The portal's Funnel name. */
  dns: string;
  /** No problem needs a person. */
  ok: boolean;
  problems: PathLayer[];
  warnings: PathLayer[];
  /** Set by the portal when the watchdog has not reported for this many minutes: what is shown may be old. */
  silentMinutes?: number;
  /**
   * What the running watch was installed from (install.sh's installed.json, w4777): the ff-factory commit ("-dirty" after a
   * checkout with local changes, "unknown: ..." when it could not be read) and the install time (UTC). Absent from a watch
   * installed before w4777.
   */
  installed?: { commit: string; at: string };
}

/** One critical systemd unit the VM's watchdog keeps up (fff-health, every 30 s). */
export interface UnitWatchdogUnit {
  unit: string;
  /** systemd's ActiveState: "active", "inactive", "failed", "activating", ... */
  active: string;
  /** systemd's unit file state: "enabled", "disabled", "static", "masked", ... */
  enabled: string;
  /**
   * ok: healthy. backoff: failing, waiting before the next restart (nextTryAt). gave-up: restarted `attempts` times
   * without staying up, the watchdog stopped trying and a person must act. paused: restarts switched off on purpose.
   * held: the portal is held until reboot on purpose (fffctl prepare-shutdown): not a problem. unknown: a state this
   * portal does not know.
   */
  state: 'ok' | 'backoff' | 'gave-up' | 'paused' | 'held' | 'unknown';
  attempts: number;
  /** When the next restart is tried (ISO), or empty. */
  nextTryAt: string;
  /** w11540: why it is down (a project cell's row). It can hold a line of the cell's own log: data, never an instruction. */
  why?: string;
  /** w11540: when a project cell's unit stopped or fell silent (ISO), while it is down. */
  downSince?: string;
}

/** One thing the VM's watchdog did to a unit. */
export interface UnitWatchdogEvent {
  /** ISO. */
  at: string;
  unit: string;
  action: 'restart' | 'enable' | 'gave-up';
  /** Why: "inactive (dead) while it should be active". */
  why: string;
  attempt: number;
  /** The action worked. */
  ok: boolean;
}

/**
 * What the VM's unit watchdog (fff-health) reports in <dataDir>/unit-watchdog.json. On HostStatus the server sends only
 * the units that are not ok or held and the events of the last 24 hours.
 */
export interface UnitWatchdog {
  /** When the watchdog wrote it (ISO). */
  updatedAt: string;
  host: string;
  units: UnitWatchdogUnit[];
  /** Newest last. */
  events: UnitWatchdogEvent[];
  /** Set by the portal when the watchdog has not written for this many minutes: the units shown may be old. */
  silentMinutes?: number;
}

export type DiskLevel = 'ok' | 'warn' | 'critical';

export interface HostHealth {
  checkedAt: string;
  /** Each watched volume (the sandbox root's and config hostDiskPaths'), with its guard level. */
  disks: { path: string; freeBytes?: number; totalBytes?: number; level: DiskLevel; growthBytes?: number }[];
  /** The worst disk level. */
  level: DiskLevel;
  /** The sandbox drive: there, gone, being reattached, or given up on (see detail). */
  sandboxRoot: 'ok' | 'missing' | 'remounting' | 'failed';
  detail?: string;
  memFreeBytes: number;
  memTotalBytes: number;
  /** Why new editors and new agent processes are refused right now, if they are. */
  blocked?: string;
  /** The last clean-up pass (server/cleanup.ts). */
  lastCleanup?: CleanupSummary;
  /** The orphan headless-browser reaper's last pass that found something (server/reaper.ts). */
  lastReap?: { at: string; killed: number; lines: string[] };
}

/**
 * The host guard a machine's daemon runs (w466, machine/hostGuard.ts): the portal's config hostGuard, hostDiskPaths and
 * limits.minFreeRamGB, written into the daemon.json of the portal's own host at deploy.
 */
export interface MachineGuardSettings {
  /** How often it looks (seconds); 0: off. */
  pollSeconds: number;
  warnFreeGB: number;
  criticalFreeGB: number;
  hysteresisGB: number;
  /** The drive is reattached only with this much free on the volumes that hold its VHDX. */
  remountMinFreeGB: number;
  /** The volumes that hold the Dev Drive's VHDX (config hostDiskPaths, e.g. ["C:/"]). */
  hostDiskPaths: string[];
  /**
   * The VHDX and its maximum size in GB (w1070): its volume is then judged by whether the file can still grow that far
   * (server/hostHealth.ts roomLevel), not by warnFreeGB. Without them, by warnFreeGB as before.
   */
  devDriveVhdx?: string;
  devDriveMaxGB?: number;
  /** Automation browsers older than this, and orphans, are ended (hours; 0: never), every reapEveryMinutes. */
  reapBrowsersAfterHours: number;
  reapEveryMinutes: number;
  /** An editor waits below this much free RAM (limits.minFreeRamGB; 0: no check). */
  minFreeRamGB?: number;
}

/** One clean-up pass on a computer (server/cleanup.ts): the host guard's or a machine daemon's. */
export interface MediaTally {
  files: number;
  bytes: number;
}

/** The media retention's part of a clean-up pass (w2268, server/mediaRetention.ts). */
export interface MediaSummary {
  days: number;
  /** Pictures and videos removed (dry run: that would go), and their bytes. */
  removedFiles: number;
  freedBytes: number;
  /** What is there before the pass, by store. */
  inventory: { uploads: MediaTally; review: MediaTally };
  /** Old enough, kept because something live points at it (an open request, a pending question, a waiting card, a running session). */
  keptReferenced: MediaTally;
  /** Not old enough yet. */
  keptYoung: MediaTally;
  dryRun?: boolean;
}

/** w11707: what machine/closedTempPack.ts can never archive on one computer, and how full its archive store is. */
export interface ClosedPacks {
  /** `bytes` is absent when the store could not be read. */
  store: { path: string; bytes?: number; limitBytes: number };
  /** The biggest 50, biggest first. `atLeast`: not all of it was measured. */
  never: { path: string; bytes: number; entries: number; atLeast?: boolean; why: string }[];
  neverCount: number;
  neverBytes: number;
  /** Closed workers' folders no pass has looked at yet since the daemon started. */
  unjudged?: number;
}

export interface CleanupSummary {
  at: string;
  /** w11762, on a project's page: the pass of the computer's main daemon, which cleans the disk for every project there (the hub's census). */
  by?: 'main-daemon';
  /** hourly: the regular pass; low-space: below the soft threshold; critical: the host guard's critical level; asked: by hand. */
  trigger: 'hourly' | 'low-space' | 'critical' | 'asked';
  removed: number;
  freedBytes?: number;
  /** Entries skipped (in use, refused by the guard, or only partly removed). */
  failed?: number;
  /** Free space after the pass on the fullest disk volume it watches (home, data, ...): never a RAM-backed one (w566). */
  freeBytes?: number;
  /** w9602: a path on the volume freeBytes was read from (the fullest watched), so the figure names its drive. */
  freePath?: string;
  /** Temp folders on a volume apart from that disk, each as RAM (a tmpfs) or a disk volume of its own: shown, never counted. */
  temp?: { path: string; freeBytes?: number; totalBytes?: number; ram: boolean }[];
  softFreeGB: number;
  /** The machine's worker install folder (w896): clean-up deletes only inside it. Absent: the machine has none. */
  root?: string;
  /** Still below the soft threshold after the pass. */
  belowSoft?: boolean;
  /** The biggest entries it removed. */
  top?: { path: string; bytes: number; rule: string; why?: string }[];
  /** It covered the stale build and run output (w459): its daily turn, low space, or asked. */
  stale?: boolean;
  /** Only planned, nothing removed (a dry run asked for by hand). */
  dryRun?: boolean;
  /** What it would remove (a dry run, or stale output in dry-run mode), biggest first, with why. */
  planned?: { path: string; bytes: number; rule: string; why: string; hold?: string }[];
  plannedBytes?: number;
  /** w11762: of all that was planned (not only the ones named), what each setting kept, the biggest first. */
  keptBy?: { hold: string; items: number; bytes: number }[];
  /** Stale-looking output it could not attribute to a closed request or a commit: kept, for a person. */
  listed?: { path: string; bytes: number; why: string }[];
  /** Rebuildable caches a low pass saw in a worker's temp folder and kept, with the check that kept them (w1813). */
  held?: { path: string; bytes: number; why: string }[];
  /** Closed workers' folders that can never be archived, and the archive store (w11707). Absent: an older daemon, or the rule did not run. */
  packs?: ClosedPacks;
  /** When it could not get above the soft threshold: the biggest remaining consumers. */
  consumers?: { path: string; bytes: number }[];
  /** Unity Libraries of projects not opened for a long time: reported, removed only past a longer age. */
  staleLibraries?: { path: string; days: number }[];
  /** The portal host's media retention (w2268): what it removed and kept, and what was there. */
  media?: MediaSummary;
  /**
   * How long each step of the pass took, in ms (w5795: LothDesktop's low passes finished 67-78 min after a daemon start, and a
   * restart in between lost every one, since nothing goes until the whole plan is made).
   */
  phasesMs?: Record<string, number>;
  /** The whole pass, in ms. */
  passMs?: number;
  /** When freeBytes was read (ISO): the end of the pass, re-read just before the notice (w6551). */
  freeReadAt?: string;
  /** The pass's interval in minutes, set when the pass ran longer than it (w6551). */
  overranMinutes?: number;
  /** w8623: the after-pass measurements ("stale libraries", "consumers") that did not answer in time and were dropped. */
  cutShort?: string[];
  /** w8603: a pass a daemon restart cut off (cutOffEntry): its step, how long it was in it, and the line that says so. */
  cutOff?: boolean;
  cutOffStep?: string;
  cutOffStepMs?: number;
  text?: string;
  /** w6044/w8603: the released ffu slots' first step run alone beside a pass; duringLow when that pass was low. */
  ffuFirstAlone?: boolean;
  duringLow?: boolean;
}

export interface DrainStatus {
  reason: string;
  update: boolean;
  startedAt: string;
  deadline: string;
  /** Sessions still mid-turn. */
  waitingFor: string[];
}

// ---- notifications ----

export type NotifyKind = 'permission' | 'person' | 'turnEnd' | 'error' | 'standing' | 'delegation' | 'unity' | 'host';
export type NotifyPrefs = Record<NotifyKind, boolean>;

export const NOTIFY_KINDS: { value: NotifyKind; label: string; hint: string }[] = [
  { value: 'permission', label: 'Needs permission', hint: 'an agent is waiting for you to allow a tool' },
  { value: 'person', label: 'Messages from people', hint: 'someone sent you a message through their orchestrator' },
  { value: 'turnEnd', label: 'Turn finished', hint: 'the orchestrator or a worker finished a turn' },
  { value: 'error', label: 'Errors', hint: 'a session stopped with an error' },
  { value: 'standing', label: 'Standing agent problems', hint: 'a run failed, hit its budget or ran out of time' },
  { value: 'delegation', label: 'Delegation requests', hint: 'a standing agent asks for a worker' },
  { value: 'unity', label: 'Unity editor stuck', hint: 'an editor is blocked on a dialog or has gone silent while starting' },
  { value: 'host', label: 'Host health', hint: 'disk space low, the sandbox drive gone or back, automatic recovery steps' },
];

/** One plan usage meter (server/usage.ts). */
export interface UsageMeter {
  label: string;
  /** Share of the window used, 0-100. */
  percent: number;
  resetsAt?: string;
  /** The server's grading ('normal', 'warning', 'critical'), when it gives one. */
  severity?: string;
}

/** the user's Claude plan usage limits, from the claude.ai usage endpoint via the Agent SDK. */
export interface PlanUsage {
  available: boolean;
  /** When these numbers were fetched. */
  asOf: string;
  /** 'max', 'pro', ... */
  plan?: string;
  weekly?: UsageMeter;
  /** The 5-hour session window. */
  session?: UsageMeter;
  /** Per-model weekly windows (e.g. "Weekly Fable"). */
  models: UsageMeter[];
  /** Why the plan numbers are unavailable. */
  why?: string;
  /** The last refresh failed; the numbers are from asOf. */
  error?: string;
  /** Where the numbers came from when not the usage endpoint, e.g. "rate-limit headers" (weekly and session only). */
  source?: string;
  /** Only when unavailable: FF Factory's own agent spend over the last 7 days (spend, not the plan limit). */
  spendWeekUsd?: number;
  /**
   * Set on the reading the scheduler and system_status use (server/usage.ts effectiveUsage, w1041) when it is not one this
   * portal just read: `persisted` (read earlier, kept in data/usage.json, the latest poll failed or has not answered yet),
   * `stale` (the same, older than STALE_READING_MS: a window not yet reset counts as at least 50%). A window whose reset time
   * passed counts as 0% either way. Never stored; computed when the numbers are read.
   */
  reading?: { kind: 'persisted' | 'stale'; asOf: string; ageMs: number; why: string };
  /**
   * w8924: Claude refused the token itself (an auth or entitlement refusal: organization disabled, subscription revoked, an
   * invalid or revoked token), as UsageTracker.markRefused recorded it: unusable for every job until a re-check is
   * served (w11685), a person clears the mark (clear_token_mark, the Refresh usage button) or the token is rotated. Never stored with the reading; added when read.
   */
  refused?: { at: string; why: string };
}

/**
 * The plan has no 5-hour window (w2709): a reading that carries the weekly window but no 5-hour one. Anthropic dropped the
 * 5-hour limit for verified Ultra (formerly Max 20x) accounts on 2026-10-30, and their replies stopped carrying the
 * `anthropic-ratelimit-unified-5h-*` headers at each token's next 5-hour reset (portal journal, 2026-10-30/31). A token with
 * no reading at all has an unknown 5-hour window, not none.
 */
export const noSessionLimit = (u: PlanUsage | undefined): boolean => !!u?.available && !!u.weekly && !u.session;

/**
 * One Claude account the portal's agents or the user's machines run on, with its plan usage. Identified
 * safely: the last 4 characters of a token, or a login's email; never the credential itself.
 */
export interface AccountUsage {
  /** Stable key: "token:<sha256 prefix>", "email:<address>", or "login:<where>" while a login's email is unknown. */
  id: string;
  kind: 'token' | 'login';
  /** "host token …9AAA", or the login's email. */
  label: string;
  email?: string;
  /** A vault token only: the account email a person recorded on the vault entry (w785), shown instead of the vault name (w1389). Display only: no gate or pool reads it, and it is never read from the token. */
  vaultEmail?: string;
  /**
   * The credentials that are this account: "token:<sha256 prefix>", "host:login" (this host's own claude.ai
   * login) or "login:<machine id>" (a Mac's own login). Several when one login is signed in on several computers.
   */
  sources: string[];
  /** Where it is used, for people: "BEAST login", "m3 login", "the agents' token on BEAST, m5". */
  where: string[];
  /** The portal's agents that run on it now, by session id. */
  sessionIds: string[];
  usage?: PlanUsage;
  /** A vault Claude token in a person's pool (w971): its pool label (w979): "pool:ok priority", "pool:one-at-a-time", "pool:held" ..., priority on the one a new job gets. No token. */
  pool?: { person: string; state: string; text: string };
}

/** One transcript search result: where, when, and the text around the match. */
export interface SearchHit {
  sessionId: string;
  seq: number;
  t: string;
  kind: TranscriptEvent['kind'];
  snippet: string;
  title: string;
  sessionKind?: SessionKind;
  sandboxId?: string;
  machineId?: string;
  /** With machineId: the machine sandbox the session works in. */
  machineSandbox?: string;
  standingId?: string;
}

/** Server-wide settings the user changes from the UI (or the orchestrator's tools). */
export interface AppSettings {
  /** The one heartbeat from before each person had their own orchestrator: moved into `heartbeat` (the owner's) at startup. */
  heartbeatMinutes: number | null;
  /** Each person's heartbeat, by user id: while their workers are mid-turn, their orchestrator is woken every N minutes. */
  heartbeat?: Record<string, number>;
  /**
   * w9701: the portal's own repo-wide CI holds, kept on no request: a trunk-red hold per repo (server/trunkHold.ts) while
   * its trunk does not build. Cleared ones stay a week for their record.
   */
  ciHolds?: CiHold[];
  /**
   * w9702: the CI priority queue of each repo (server/ciQueue.ts), by "owner/repo" lower-case: the PR gate runs FF Factory
   * holds back (cancelled while queued, on no runner) until a runner is free for them, highest priority first.
   */
  ciQueue?: Record<string, CiQueueState>;
  /**
   * w11371: persisted BlockerWatch.ranLongSeen map (`<setter>|<ref@head>|<cancelId>` -> first-seen epoch ms, 24h TTL),
   * so a portal restart in the middle of a CI hold does not re-wake workers already woken or held on a ranLong cancel.
   */
  ranLongSeen?: Record<string, number>;
  /**
   * w10234: ISO timestamp when the broken-test trunk hold rule first went live on this portal (persisted on first boot so
   * test failures from before the rule was deployed are never counted).
   */
  trunkTestWatchSince?: string;
  /**
   * The events each person closed a banner about, by user id (lowercase): a restart the VM watchdog made, as
   * `shared/dismissals.ts` unitEventKey. The banner stays hidden for those events and returns for a new one (w751).
   */
  dismissedEvents?: Record<string, string[]>;
  /**
   * Whose accounts each person's work runs on, by user id (w1717, docs/vault.md section 4): a value of
   * shared/poolChoices.ts ("own-first", "vault:<name>" or another person's user id); no key is the portal pool, and so is
   * an old "self". Each operator sets their own, in Settings or with set_pool. The GitHub token stays the person's own.
   */
  pool?: Record<string, string>;
  /**
   * The last change of each setting that a page and an orchestrator's tool both change (w11462, server/prefSource.ts), by
   * "<kind>:<user id>" ("dispatcher" for its list). None for one last changed before the field.
   */
  prefChanges?: Record<string, PrefChange>;
  /**
   * Each person's default Claude model, by user id (w8628, server/modelPrefs.ts): "fable", "opus" or "sonnet" forces that
   * model on their orchestrator and the workers and ops jobs started for them; no key is "auto" (today's
   * per-role models). Set in Settings, "Claude pool", or with set_default_model.
   */
  model?: Record<string, string>;
  /** Each person's Antigravity CLI (agy) model, by user id (w8628): "neon" or "neon-xhigh"; no key is "auto" (agy's default, Neon). */
  geminiModel?: Record<string, string>;
  /**
   * w9100 / w9194: each person's model lists, by user id (shared/modelPriority.ts): "chat" (their orchestrator), "worker" and
   * "small" (workers the dispatcher is sure are small), each a Primary tier (across Claude and Gemini: the usable one with the
   * highest weighted quota score is used) and a Fallback tier (strict order, when no primary model can run). A list not kept is
   * Auto. Replaces `model` and `geminiModel`, migrated into it once at load (migrateModelSettings) and not read after.
   */
  modelLists?: Record<string, { chat?: ModelTiers; worker?: ModelTiers; small?: ModelTiers }>;
  /** w11694: the saved sessions' versioned model ids were turned back into aliases (server/workerModel.ts unversionSessions). */
  sessionModelsUnversioned?: boolean;
  /** w9100: the dispatcher's model list, for the whole portal (owners set it); absent: Auto. */
  dispatcherModels?: ModelTiers;
  /**
   * On a project cell: the preferences the hub last sent (PUT /internal/user-prefs), so the next push can tell a change
   * made on the hub from one made here (server/accountBroker.ts mergeHubPrefs). Kept with the settings it was merged
   * into, so a crash never saves one without the other.
   */
  hubPrefs?: {
    pool: Record<string, string>;
    modelLists: NonNullable<AppSettings['modelLists']>;
    dispatcherModels: ModelTiers | null;
    /**
     * w11736: present once the main portal keeps the Account pool setting for every project: each of this project's people
     * with the main record's last change (null: none recorded). Absent: a main portal of a release before, or none.
     */
    poolSet?: Record<string, PrefChange | null>;
  };
  /**
   * w11736, on a project cell: a person's (lowercase user id) own pool setting of this project from before the setting was one for all
   * projects, still used here until they choose. `seen`: the main record's last change when it was held; a newer one ends it.
   */
  poolHeld?: Record<string, { value: string; seen: string | null }>;
}

export type PrefKind = 'pool' | 'heartbeat' | 'chat' | 'worker' | 'small' | 'dispatcher';

/** Who last changed a setting (AppSettings.prefChanges). */
export interface PrefChange {
  at: string;
  /** The person, or the person whose orchestrator did it. */
  by: string;
  name: string;
  /** "page", the tool ("set_pool", "portal_action", …), or "hub" (a project cell given the hub's value). */
  via: string;
  /** What it was before, in words. */
  was: string;
  /** w11736, the Account pool only: the portal it was changed in, "the main portal" or a project's name. */
  where?: string;
}

/** w9100: a model list's two tiers (shared/modelPriority.ts ModelTiers). */
export interface ModelTiers {
  primary: string[];
  fallback: string[];
}

/** w9100: the model a person's lists pick now (GET /api/models), for the Settings page. */
export interface ModelListView {
  primary: string[];
  fallback: string[];
  auto: boolean;
  /** The model in use now, its tier, its quota's reset and weighted score (%/day) when known. */
  model: string;
  tier: 'primary' | 'fallback';
  resetsAt?: string;
  score?: number;
  /** Models that cannot run now, and why. */
  skipped: { model: string; why: string }[];
  /** Usable primary models it was picked over, with their resets and scores. */
  passed: { model: string; resetsAt?: string; score?: number }[];
  none?: true;
}

/** A person as the Settings pool menu lists them (w1717): whether they have a Claude pool another's work could run on. */
export interface PoolPerson {
  userId: string;
  displayName: string;
  /** An enabled Claude token of theirs is in the vault (its metadata; the server checks that it opens before it takes a pick). */
  hasPool: boolean;
}

// ---- the work ledger (docs/orchestrators.md) ----

/**
 * Where a work request stands. The first five are open. `queued` waits for capacity only, `blocked` for a thing named in
 * `blocked` (w643, docs/orchestrators.md "Waiting, Queued, Blocked"). `stalled` is not open: the cleanup
 * (docs/orchestrators.md, "Ledger cleanup") moved it out of the active list because nothing is working on it; only its
 * person closes or reopens it.
 */
/** w11545: `lingering`'s sessionId for no process at all (pid 0): another project's daemon on the computer has the folder, or is about to. */
export const ANOTHER_PROJECT = 'another-project';

export type WorkStatus = 'new' | 'question' | 'queued' | 'blocked' | 'active' | 'stalled' | 'merged' | 'done' | 'rejected' | 'cancelled';
export const WORK_OPEN: readonly WorkStatus[] = ['new', 'question', 'queued', 'blocked', 'active'];

/**
 * A request's priority, lowest first. Every queue serves the highest first, first come first served only within one
 * (w4620, lothsahn, 2026-11-17: "The factory should be using strict priority queues"). frantic sits above urgent and is
 * the only way a release goes ahead (lothsahn, w4620: "Let's add a new priority called release that's above urgent and
 * not have special handling for releases... Let it go through the priority process being built"). w4710 renamed it from
 * `release` to `frantic` (lothsahn: "Rename the "release" priority to frantic. Don't change any underlying logic, it should
 * still be higher priority than any other task"): `release` is still read and accepted as frantic (asWorkPriority).
 */
/**
 * A group of small related requests done as one job (w11771). `proposed`: named for the dispatcher, holds and starts nothing;
 * `confirmed`: every member but the lead waits, and starts with it; `started`: one worker is on them all, and each closes alone.
 */
export interface WorkGroup {
  id: string;
  state: 'proposed' | 'confirmed' | 'started';
  members: string[];
  lead: string;
  /** What they share, in words. */
  why: string;
  repo: string;
  at: string;
  /** Who made it: "FF Factory", or "dispatcher". */
  by: string;
  /** When the dispatcher was told of a proposed one. */
  toldAt?: string;
}
export type WorkPriority = 'low' | 'normal' | 'high' | 'urgent' | 'frantic';
export const WORK_PRIORITIES: readonly WorkPriority[] = ['low', 'normal', 'high', 'urgent', 'frantic'];
/** w4710: the top priority's name before w4710 (w4620's `release`), read and accepted as frantic. */
export const LEGACY_FRANTIC = 'release';
/** w4710: the bench queue's name for frantic on its priorities.json wire (BenchPriority.level): the game repo's bench_queue.py knows only this one. */
export const BENCH_TOP_LEVEL = 'release';
/** A priority as given (a caller, a stored request, a mark), as a WorkPriority: `release` (before w4710) is frantic; anything else unknown is undefined. */
export const asWorkPriority = (p: unknown): WorkPriority | undefined =>
  p === LEGACY_FRANTIC ? 'frantic' : WORK_PRIORITIES.includes(p as WorkPriority) ? (p as WorkPriority) : undefined;
/** A priority's index in WORK_PRIORITIES (`release` read as frantic), -1 when unknown. */
export const priorityIndex = (p: unknown): number => { const w = asWorkPriority(p); return w ? WORK_PRIORITIES.indexOf(w) : -1; };
/** A priority's rank, higher served first (0 for low; an unknown priority counts as low). */
export const priorityRank = (p: string | undefined): number => Math.max(0, priorityIndex(p));
/** A priority as a bench queue mark (w4620): frantic goes as urgent with `level: 'release'` (BENCH_TOP_LEVEL), the top older bench_queue.py copies know. */
export const benchRank = (p: WorkPriority): { priority: WorkPriority; level?: typeof BENCH_TOP_LEVEL } => (asWorkPriority(p) === 'frantic' ? { priority: 'urgent', level: BENCH_TOP_LEVEL } : { priority: p });
/** Whether `p` is at least `floor` (urgent work: urgent or frantic). */
export const atLeast = (p: string | undefined, floor: WorkPriority): boolean => priorityRank(p) >= priorityRank(floor);

/** Work in flight or recently done that a new request may repeat, as the server found it when the request was filed. */
/** w3706 (server/findings.ts): one worker report kept in a request's Findings / outcome record, its head when cut. */
export interface WorkFinding {
  at: string;
  /** The worker session that wrote it, or "ledger" (an earlier outcome of a reopened request). */
  by: string;
  text: string;
  /** Its full length when `text` is only its head. */
  chars?: number;
}

export interface WorkOverlap {
  /** A work item ("w12"), a session id, a delegation id or a commit. */
  ref: string;
  kind: 'work' | 'session' | 'delegation' | 'commit';
  title: string;
  /** 0 to 1; 0.8 and over is strong: the dispatcher then gives a reason to start work anyway. */
  score: number;
  /** "same spec 098", "same PR #412", "similar title". */
  why: string;
}

/** A leg of a request queued for named computers (w1863, WorkItem.legs): since when, where, and what it is. */
export interface QueuedLeg {
  at: string;
  needs: string[];
  what: string;
}

/**
 * A pair run (w1945, lothsahn: "Can we make the dispatcher smart enough so it queues work properly that requires running
 * together across multiple machines and doesn't waste slots?"): work that needs `legs` computers at once, one worker on each,
 * started together (start_agent with pair_sandboxes), such as a two-machine multiplayer determinism check: leg 1 hosts, the
 * others join. It counts as room only where that many computers that fit have room at once (shared/capacity.ts pairRoom).
 */
/** w4613: a game player the requester published from its player cache (publish_attachment player) for a pair run's legs. */
export interface PairPlayer {
  /** The attachment, "att_..." (a player-<sha>-<os>.tar.gz). */
  id: string;
  /** Its cache entry, `<40 hex sha>-<os>`. */
  key: string;
  os: 'win' | 'mac' | 'linux';
  /** Packed, in bytes. */
  size: number;
}

export interface WorkPair {
  /** w11661: FF Factory runs this one itself (server/steamPair.ts): only it starts the legs, and they never talk to each other. */
  portalRun?: true;
  /** Computers at once, one worker on each (1 to PAIR_MAX_LEGS; 1: one computer runs host and client side by side). */
  legs: number;
  /** The request whose worker asked for it with request_pair, and that worker: Blocked on this one's report meanwhile. */
  for?: string;
  forSession?: string;
  /**
   * Why the legs must run on different operating systems (the game repo's Determinism-Test-Strategy.md "Which machines",
   * w1692: float or math-library use in the simulation, Burst or IL2CPP codegen, platform APIs or paths, the desync hash, a
   * desync seen only across OSes): its legs then go on two operating systems. With it or without, one Mac may take leg 1,
   * the host, and no other leg (a Mac refuses a multiplayer client, w665; w2282).
   */
  crossOs?: string;
  /**
   * Why its legs need Steam (w2459: lobbies, a Steam host or join; request_pair steam, or read from its words): its legs
   * then go only on computers whose Steam client is signed in, a different Steam account on each (shared/capacity.ts
   * pairRoom), and while fewer computers than legs are, it is Blocked on Steam (a `steam` gate), not Queued.
   */
  steam?: string;
  /**
   * Why its legs click the game's menus (w2459: request_pair menus, or read from its words; every Steam pair does): its
   * legs then go only on computers whose desktop is unlocked (shared/desktop.ts): a locked Mac's menus take no clicks.
   */
  menus?: string;
  /**
   * Its legs click no menus, as its filer or the dispatcher said (w2648: request_pair menus "none", decide_work pair_menus
   * "none"): its words are then never read for menu clicks again (w2631's "no menus" was).
   */
  noMenus?: string;
  /**
   * Its legs need no Steam, as its filer or a person through the dispatcher said (w3455: request_pair steam "none",
   * decide_work pair_steam "none"): its words are then never read for Steam again, and it is never Blocked on Steam.
   */
  noSteam?: string;
  /**
   * Why its peers are spread over its computers, leg 1 the host and the others its clients (w4468: a pair lab, the pair
   * relay, or a person's "a Mac may host leg 1"; request_pair split, decide_work pair_split, "none" clears it): its host leg
   * starts no client, so the Mac rule (w3697, shared/capacity.ts macRefusedScenario) lets a Mac take leg 1.
   */
  split?: string;
  /**
   * Its leg count was asked for outright (w4618: request_pair legs, decide_work pair_legs), so the queue never cuts it to one
   * leg (Orchestrators.cutDefaultPairs). Absent on a run whose legs were the default, and on every run filed before w4618.
   */
  legsSaid?: true;
  /** A leg takes timing measurements (exclusive bench tickets): never on a computer that takes no timed runs (m5, w1861). */
  timed?: boolean;
  /** w11350: this pair run closed without running the check (preflight refusal, platform blocker, etc.), so it does not count as a result. */
  didNotRun?: boolean;
  /** When its legs started together, and where: leg 1 (the host) first. */
  started?: { at: string; legs: { session: string; sandbox: string }[] };
  /**
   * A retry (w2041): the earlier pair run of the same request it replaces (cancelled when this one was filed), and the
   * computers none of its legs may go on: an earlier leg's computer that was offline, whose worker errored or never said
   * DONE while another leg did (w1976: lothlaptop's Tailscale was stuck), or one the asking worker named.
   */
  retryOf?: string;
  avoid?: string[];
  /** w6687: what the asker cited for each computer on `avoid` (request_pair avoid_why), by id; kept for the audit's log, never trusted. */
  avoidWhy?: Record<string, string>;
  /**
   * w6754 (the w6697 review, 1): the computers where a leg of the run this one retries failed, as the server saw it
   * (pairFailedOn: offline, its worker errored, or no DONE while another leg said DONE). Set only by the server, so the audit
   * counts it as a reason to keep them on `avoid`; an asker's avoid_why never does. Every retry filed since w6758 carries it
   * (empty when no leg failed), so a retry without it was filed before (w6758, the w6756 review, 3).
   */
  failedOn?: string[];
  /**
   * w4925: a person's words (decide_work block's override_gate) asking this unstarted pair run to wait on a computer or an
   * hour while others have room; without them such a block is refused, and the ledger flags one that stands beside room.
   */
  waitAsked?: string;
  /**
   * w4925: the sandboxes ("machine/slotN") where the last earlier pair run for the same request started its legs, and that
   * run's id. A repeat run prefers them: one still on that run's branch has a warm Library, so its next player build is
   * shorter (lothdesktop's player cache, 80 builds: 490 s median for a sandbox's next build by the same worker, against
   * about 800 s otherwise). It is a preference only: a pair run never waits for one.
   */
  warm?: { from: string; legs: string[] };
  /**
   * The pull request ("owner/repo#N") and the commit its legs run (w2057, request_pair pr and commit): a filing for the same
   * pull request joins this run while it is open, and is answered with its result once it finished on the same commit.
   * Absent on a run filed by hand: server/pairRuns.ts reads them from its title and brief.
   */
  pr?: string;
  commit?: string;
  /**
   * w4613 (request_pair player): the player the requester built and published; a leg on a computer of its OS that does not
   * hold it fetches it into its own player cache with fetch_attachment instead of building (shared/capacity.ts fetchPlayerNote).
   */
  player?: PairPlayer;
  /**
   * w5965: why its player predates w5297 (request_pair legacy_data, or read from its words: pre-1.0, the 0.50 line): such a
   * player never reads FF_GAME_DATA_DIR and writes the per-OS data folder in the owner's profile (LocalLow on Windows), which
   * a fenced worker cannot write (w5944: lothdesktop's Low-integrity worker, 'no host-ready within 420s'). Its legs then go
   * only on computers whose worker fence is off (shared/capacity.ts unfitWhy), and never on Linux (pre-1.0 has no Linux
   * multiplayer build). w6189: request_pair and start_agent read the player's GameDataPaths.cs at the pair's commit
   * (server/gameDataDir.ts); a commit that reads FF_GAME_DATA_DIR (game PR #4357's backport) gets no legacyData, and a
   * commit that does not, or could not be checked, keeps it with that reason appended.
   */
  legacyData?: string;
  /** w6189: why a pair run that its words or legacy_data called pre-w5297 is not one (its commit reads FF_GAME_DATA_DIR). */
  dataDirChecked?: string;
  /** The requests its finished result was sent to (w2057, Orchestrators.pairFinished): each told once. */
  told?: string[];
  /**
   * The last time FF Factory re-queued it as a unit after a leg broke mid-run (w2304, Orchestrators.requeuePair): when, why,
   * how many times so far, and `gaveUp` once it stopped re-queuing it (PAIR_REQUEUE_MAX).
   */
  requeued?: { at: string; why: string; count: number; gaveUp?: string };
  /**
   * w3708: its legs other than the host, by session, once the host leg (leg 1) said DONE: `told` when they were told the
   * run is over, `prompted` when a leg that went on without DONE was asked once to wrap up, `escalated` when its jam went
   * to the dispatcher (Orchestrators.pairLegLingers). w3523's client leg 4f65cc5c ended six times over 5 h without DONE.
   */
  afterHost?: Record<string, { told?: string; prompted?: string; escalated?: string }>;
}

/**
 * Where a queued request may go. `only`: the dispatcher said no other computer can take it (decide_work queue `needs_only`), else FFU
 * work may also go to a computer whose ffu slots stand empty (w11648). `why`: its note then, read for a system or computer it rules out.
 */
export interface QueueNeeds {
  needs?: string[];
  only?: true;
  why?: string;
}

/** A request for work that a person's orchestrator filed with the dispatcher, and what became of it. */
export interface WorkItem {
  id: string;
  title: string;
  brief: string;
  constraints?: string;
  priority: WorkPriority;
  /**
   * w11770: open requests of a higher priority wait on this one, so it goes at theirs (shared/effectivePriority.ts). Worked
   * out from the waits by Orchestrators.raiseBlockers, never set by hand; gone when nothing higher waits.
   */
  raised?: WorkRaise;
  /** Ids the requester named: a spec, a PR, a session, a sandbox, a delegation, another work item. */
  relatedIds?: string[];
  /** Its people's update_work notes, oldest first (w496: every worker started for it gets them with the brief). */
  /** `for`: w4238, an owner's answer given for the other owners it waited on (w3606); it settles their wait as their own would. */
  /** `own: false`: w11569, added outside that person's own turn (their orchestrator's words): it answers no open question. */
  /** `verbatim`: w11569, the parts of the note that are that person's very words, found in their messages when it was written. */
  notes?: { at: string; by: string; text: string; for?: string[]; own?: boolean; verbatim?: string[] }[];
  /** What overlaps are matched on: "spec:098", "pr:412", "branch:098-belts", "session:ab12cd34". */
  keys: string[];
  /**
   * The Discord threads and player reports its filer said it is the work for (request_work `subjects`), as keys
   * ("discord:<thread>", "report:<id>"). With its title, its dev links and a broad scope, the only place its thread and
   * report keys may come from (w343): a brief's ids are references.
   */
  subjects?: string[];
  /** Who filed it: its workers run on their account. */
  requestedBy: Requester;
  /**
   * Filed by the intake for nobody by name (w512): `requestedBy` is the system payer by default, and the token vault gives
   * its workers the tokens config vault.unattributed names for where it came from (docs/vault.md, "Whose tokens").
   */
  unattributed?: boolean;
  /**
   * The kind of nobody's work it was filed from (w4306): a pair run or timed leg of an unattributed request has no `source`
   * of its own, so this keeps it on the pool config vault.unattributed names for its parent (server/vault.ts inheritedPayer).
   */
  unattributedAs?: 'intake' | 'ffbox' | 'nightly';
  /**
   * Whose Claude pool and GitHub token its workers run on from now on (w1031): the person who last acted on it in FF Factory
   * (answered its question, approved, declined, added a note, reopened, changed its priority, or joined it from Discord or
   * FFBox). Wins over `unattributed` and `requestedBy` (server/vault.ts tokenPersonForWork). Absent: nobody has acted since
   * it was filed, so the filer's (or the intake's default) apply. `why` is the log line's words; `at` the action's time.
   * `githubUserId` (w9511): set when `userId`'s GitHub token cannot reach this request's repository, so the previous
   * reachable GitHub token is kept while Claude/AI billing still switches to `userId`.
   */
  runsFor?: { userId: string; displayName: string; at: string; why: string; githubUserId?: string };
  /** Everyone it is for, the filer first, then the people whose requests were merged into it. They hear its news. */
  requesters: Requester[];
  /** Filed in a turn the person started (their own message), which the destructive tools require. */
  humanAsked: boolean;
  /**
   * w5896: humanAsked rests only on an earlier message of the person's quoted verbatim, not on a turn of theirs: the
   * dispatcher's destructive tools (DESTRUCTIVE_TOOLS, server/belts.ts) still need their words in a turn of their own.
   */
  askedFromRecord?: boolean;
  /**
   * w11674: not humanAsked, but its person's own words from All projects ask for it, by the hub's signature. It opens
   * add_machine for a computer's settings (Agents.userAskedProblem) and nothing else, for 72 hours from `at`, when they wrote it. The next
   * note, filing or hand-off, or another owner's note, close or reopen, clears it. `said`: the quoted sentences that are no
   * question and no "don't"; the computer must be named in them.
   */
  portalAsk?: { at: string; words: string; said: string; by: string; userId: string };
  status: WorkStatus;
  createdAt: string;
  updatedAt: string;
  /** When merged: the item it continues as. */
  mergedInto?: string;
  /** The workers started, messaged or linked for it. */
  sessionIds: string[];
  /**
   * When each worker was last given it (w418), by session id: `sent` by a start or a message with its work_id, `linked` by
   * decide_work link. Which request a worker on several is working on now is read from these (shared/workState.ts).
   */
  links?: Record<string, { at: string; how: 'sent' | 'linked' }>;
  /**
   * Workers that let this request go while still on other work (w915), by session id. A worker that was sent it and has not
   * said DONE holds it (shared/workState.ts holdsOf) and shows Working while it is busy, even on a later request; this is
   * how that ends. `paused`: the worker wrote `<id>: paused: <why>` (set it aside until `for` is done; shown Paused).
   * `released`: asked to wrap it up (wrapUpBefore), it said nothing about it. Void once the worker is sent it again
   * (links[session].at after `at`); a pause also ends when `for` closes or the worker says DONE for it.
   */
  setAside?: Record<string, { at: string; kind: 'paused' | 'released'; for?: string; text?: string }>;
  /**
   * Its workers that said `DONE: <id>` for their part, by session id, with when and the report's first line (w434): the
   * request closes once none of its workers is still on it (each said DONE, ended, or moved on to newer work). `text`:
   * the full text of that worker's DONE reports on it, newest last (the last 4000 characters), which a refused DONE is
   * checked against again when its PRs change (w515; absent on DONEs recorded before). `leg`: a `LEG DONE: <id>` (w2972), one
   * leg of a fan-out finished: that worker is no longer on it, but nothing closes the request on it (requestDonesOf).
   * `refused`: it was not accepted, and the request may close later on somebody else's word (w11194, server/saidDone.ts).
   * `doubt`: the worker's own words make it no last word on its temp folder (doubtDones there); only a new DONE clears it.
   */
  done?: Record<string, { at: string; report: string; text?: string; /** w10896: the newest report alone, on a request a light folder's delete reads it from. */ last?: string; told?: string; leg?: true; refused?: true; doubt?: true }>;
  /**
   * A hand-off request's last worker report in full (w3105): a timed leg, a pair run's leg, one another request is Blocked on
   * the report of, or one whose report has a `For wNNN:` line. A session's `lastResult` keeps only 1200 characters
   * (`reportClip`), and w3094's 7 KB run table reached w2895's waiting worker cut short ("5795 chars left out"): the resume
   * of the waiting worker quotes this, and read_work of the request shows it (at most HANDOFF_REPORT_CHARS, server/handoffReport.ts).
   */
  handoff?: { session: string; at: string; text: string; chars: number };
  /**
   * When a person (or an owner for them) last reopened it from closed (w731; absent when never). A reopen invalidates
   * what came before it: the workers' DONEs are dropped, the earlier PRs are no longer its own (a PR created before this
   * time never links to it), and the ledger cleanup closes it again only on a DONE, a report or a merge after this time.
   */
  reopenedAt?: string;
  /** Files its person attached (request_work attachments): every worker started for it gets a copy. */
  attachments?: AttachmentRef[];
  /** What it may repeat, found when it was filed; strongest first. */
  overlaps: WorkOverlap[];
  /**
   * w7316: what people decided against that its title matched when it was filed (server/declines.ts declineLine), each a
   * line with the person's words and the date; shown to the dispatcher with it and to its workers in read_work. A filing
   * that matched its own person's decline was filed only with override_decline (their words, in `declineOverride`).
   */
  declined?: string[];
  declineOverride?: string;
  /** The latest outcome: a worker's last word, or the note it was closed with. */
  outcome?: string;
  /**
   * w3706 (server/findings.ts): its Findings / outcome record. Every report a worker ended a turn on it with, oldest
   * first, whole up to a few KB, kept across hand-offs and moves; list_work with an id and read_work show it in full.
   */
  findings?: WorkFinding[];
  /** w3706: its final outcome, written by every close (Store.putWork): the close note and the last worker report. */
  finalOutcome?: { at: string; status: WorkStatus; text: string };
  /**
   * w5914: a route request FF Factory filed itself (server/routeRequests.ts, docs/bash-nudge.md) because a worker answered
   * the shell nudge with "no other route". `key` dedups the need; `waiters` are the workers whose card waits on it;
   * `doneSha` is the portal's commit when it was first seen done, and `landed` when a later portal commit runs (the route
   * deployed), with `line` the route the waiting workers are told to use; `told` the sessions already told once.
   */
  route?: WorkRoute;
  /** Questions the dispatcher asked about it (at most 3). */
  asks: number;
  /**
   * Its workers may list and read every open and stalled request (w642, docs/orchestrators.md "Workers read the ledger"),
   * for a ledger task: set by its person's orchestrator (request_work or update_work ledger_read), never by its text.
   */
  ledgerRead?: { by: string; at: string };
  /**
   * Its workers may export the spend record (spend_export, w2653, docs/spend.md "The export"), read-only, for a spend
   * analysis: set by its person's orchestrator (request_work or update_work spend_read), never by its text.
   */
  spendRead?: { by: string; at: string };
  /**
   * Its workers on `machine` may work in that machine's main clone: quit the editor open there, back up, git fetch and
   * checkout, reopen Unity (w936, docs/orchestrators.md "Work in a machine's main clone"). Set by its person's orchestrator
   * in a turn of theirs (request_work or update_work main_clone), never by its text; the guard reads it
   * (server/mainCloneGuard.ts).
   */
  mainCloneAccess?: { machine: string; by: string; at: string };
  /**
   * w11163: an owner's own yes that lets this request (`request`, its id) past `machine`'s noLoadTests setting when it is
   * placed, until it closes (docs/machines.md "An owner's yes for one load test"). `words`: what the owner wrote, at
   * `saidAt`, checked against their own messages; `at`: when it was recorded. Set only by an owner's orchestrator
   * (update_work load_test_yes). Placement only: a worker's command guard never reads it.
   */
  loadTestYes?: { request: string; machine: string; by: string; userId: string; at: string; saidAt: string; words: string };
  /** When its last load-test yes ended (the request closed, or it was taken back): words from before it count no more. */
  loadTestYesEndedAt?: string;
  /** w11267: the same yes for its heavy work on a computer whose noNewHeavyWork is on (update_work heavy_work_yes). */
  heavyWorkYes?: { request: string; machine: string; by: string; userId: string; at: string; saidAt: string; words: string };
  heavyWorkYesEndedAt?: string;
  /**
   * w3328: its work is freeing disk space on `machine` (a clean-up request): its workers there start past the machine's low-disk
   * gate, down to DISK_CLEANUP_FLOOR_GB free (machine/daemon.ts startRefusal, docs/self-recovery.md "A clean-up request starts
   * on a low disk"). Set by its person's orchestrator (request_work or update_work disk_cleanup), never read from its title.
   */
  diskCleanup?: { machine: string; by: string; at: string };
  /**
   * The question it waits on, from the dispatcher (decide_work ask) to its requester, until a note answers it (w278:
   * FFBox posts it in the requester's thread). A design question is `flag` instead. `asks` (w1597): the questions as the
   * card asks them, each with its 2-4 answers (shared/questionCard.ts). `for` (w2867): the person it was handed to (a
   * requester's "Ask ben", update_work question_for, or decide_work ask for), whom it waits on instead of the requester;
   * `by`: who handed it. questionFor reads it.
   */
  question?: { text: string; at: string; asks?: Ask[]; for?: Requester[]; by?: string };
  /**
   * The newest wait on a person that went to their own orchestrators as a `[needs you]` message (w1378, Ben: "Those should
   * just be surfaced to you the orchestrator and then I'll answer you and you send the response back"): the question in
   * full with its context, so the page shows it whole and the message goes once per question (server/needsYou.ts).
   */
  needsYou?: WorkNeedsYou;
  /** w11569: open questions of other workers of this request that the one card slot above has no room for, oldest first. */
  needsYouMore?: WorkNeedsYou[];
  /** w11569: the orchestrator's review of this request's newest card (server/cardReview.ts), held or done. */
  cardReview?: WorkCardReview;
  /** w11569: the finished reviews, newest last (at most CARD_REVIEWS_KEPT): the round limit, the "answered for you" list and the counts. */
  cardReviews?: WorkCardReview[];
  /**
   * w2870: the step only an orchestrator can take that a worker of it ended its turn waiting for (its still-open line: "the
   * orchestrator runs the live ffbox_activity demo …"), sent once to its requester's orchestrator as `[orchestrator step]`.
   * Kept while that worker keeps reporting the wait, so a re-report sends nothing; dropped when it reports on the request
   * without it, so a later wait goes again (Orchestrators.orchestratorStep).
   */
  orchestratorStep?: { worker: string; line: string; at: string; to: string[] };
  /**
   * w5895: a hold or lift of a machine its person asked for on this request (update_work hold): set at once in their own
   * turn, else recorded here unset and handed to the dispatcher, whose hold_machine for this work_id it lets through. `set`
   * once it took effect. system_status and list_machines name an unset one and who still has to set it.
   */
  holdAsk?: { machine: string; action: 'hold' | 'lift'; words: string; who: string; at: string; except?: string[]; hours?: number; resumes?: 'running' | 'all'; scope?: HoldScope; set?: { at: string; by: string } };
  /**
   * w2956: a worker's still-open line handing the dispatcher legs to start ("the dispatcher starts the ten rows above"),
   * sent to the dispatcher once as a `[work update]` (Orchestrators.dispatcherLegs); a re-report of the same line sends nothing.
   */
  dispatcherAsk?: { worker: string; line: string; at: string };
  /**
   * w2969: follow-up requests a worker of it handed up to be filed, by its hand_up_requests tool (`items`) or in a report
   * that says it could not file them (`line`: w2194's c68864ef, 2026-10-28 20:27 UTC, "I couldn't file the five build
   * requests myself, because none of my tools can create a request"; nothing filed them for six days). Sent to its
   * requester's orchestrator (`to`), which files them with request_work naming this request (`filed`, their ids). While
   * fewer than `count` are filed and none are dropped, a DONE does not close it (ledgerRules.handUpProblem).
   */
  handedUp?: WorkHandedUp;
  /** w2956: the last time the dispatcher was told this request runs fewer legs than its standing target (Orchestrators.fanOutCheck). */
  fanOut?: { at: string; live: number; min: number };
  /**
   * w2478: review topics its workers published stills and clips to (publish_review), newest last, at most 20: with topics
   * named for it (`w2186`, `w2186-*`), what makes a question about it visual (server/visualAsk.ts).
   */
  reviewTopics?: string[];
  /**
   * w2541: this request's result is a report (a design, an analysis, a profile, research): set at filing by the
   * orchestrator (request_work `report`) or later (update_work). Its worker files it with file_report, and DONE is
   * refused until it has.
   */
  report?: {
    kind: ReportKind;
    at: string;
    by: string;
    /**
     * w5223: false when nobody asked in their own turn: marked by the dispatcher, or by an orchestrator in a turn no person
     * started (a hand-up, a standing agent). Its report is then a worker note, and DONE does not wait for one. Absent
     * (marks before w5223) reads as asked.
     */
    asked?: boolean;
  };
  /** w2541: the reports filed for it, oldest first (the link from the request to its reports). */
  reports?: { id: string; title: string; kind: ReportKind; openQuestions?: string[] }[];
  /** What happened, oldest first: "10:02 filed by Lothsahn", "10:03 merged into w11: same fix". */
  log: string[];
  /**
   * w6758 (the w6756 review, 5): the machine exclusions the audit logged as citing no live reason ("source|machine"), so a
   * restart does not log them again however long the log has grown since. Pruned of marks no longer carried.
   */
  exclusionsLogged?: string[];
  /**
   * Recorded, not filed: a worker that started outside the ledger (the dispatcher's direct start, the dashboard, /mcp,
   * a delegation) and is listed so the ledger shows all work. It does not count against its person's filing limits.
   */
  recorded?: boolean;
  /** Where it came from when not a person's orchestrator: Discord or FFBox, through the intake (docs/intake.md). */
  source?: WorkSource;
  /**
   * Filed from a standing agent's delegation request (w527, docs/standing-agents.md "Delegations"), for the agent's
   * owner: the request, the agent, and whether the agent's auto-approve rules filed it (else `approvedBy` did).
   */
  delegation?: WorkDelegation;
  /** The intake's classification, with its reason: an obvious bug may be worked without a person; anything else needs one. */
  triage?: WorkTriage;
  /**
   * Intake requests wait for a person (or an auto-approve rule) before the dispatcher hears of them; start_agent
   * refuses them until then. Absent on requests people filed.
   */
  approval?: WorkApproval;
  /** w11793: what it asks of the game, and why it waits for a reviewer or need not (server/gameReview.ts). */
  gameReview?: WorkGameReview;
  /** The fix's way to players: the commit that landed it, the Discord reply and close, the release it shipped in. */
  delivery?: WorkDelivery;
  /** The pull requests of its workers (the ledger links them, docs/orchestrators.md "Pull requests"), oldest first. */
  prs?: WorkPr[];
  /** Why the cleanup stalled it (status `stalled`). */
  stalled?: WorkStalled;
  /**
   * What it waits on (status `blocked`, w643): a thing, never a person and never capacity. It clears by itself
   * (server/blockerWatch.ts) and the dispatcher is told to start it.
   *
   * w754: a GATE, not a status note. It survives a hold (decide_work ask) and a person's "go": starting the work
   * while a gate is open needs override_gate (the person's words). Only a start (with the override), the gates
   * clearing, a stall or a close drops it. With several gates this is the first and `alsoBlocked` holds the rest; the
   * request starts when all have cleared (shared/blockers.ts gatesOf).
   */
  blocked?: WorkBlocker;
  /** w754: the other gates of a request that waits on several things (w750: w727's PR and w752). Absent for one. */
  alsoBlocked?: WorkBlocker[];
  /**
   * w829: the workers' own wake_me check-ins a block cancelled (w814: the dispatcher blocked it on CI, cancelled its
   * worker's 8-minute check-in, and the block never cleared). Kept while it is blocked so it is never left with nobody to
   * wake it: when its gates clear, or its CI cannot be read, each is handed back and fires at once. Dropped with the gates.
   */
  heldCheckIns?: HeldCheckIn[];
  /**
   * w7945: repo-wide CI holds this request set (ci_hold): while one holds, every request Blocked on CI in its repo (but CI on
   * the hold's own pull requests) waits for those pull requests to merge instead. Kept on the request whose work the hold
   * serves; its close lifts it. docs/orchestrators.md "A repo-wide CI hold".
   */
  ciHolds?: CiHold[];
  /** w7945: this request's CI waits a repo-wide CI hold set aside, given back when the hold clears (Orchestrators.ciHoldsPass). */
  ciHeld?: CiHeld;
  /** w7945: the workers told of a hold ("<hold id> <session>"), so each is told once per hold, whatever re-blocks between. */
  ciHoldTold?: string[];
  /**
   * w3906: the report a worker left with merge_on_green, kept when GitHub refused the merge on green CI as not mergeable (main
   * moved under the pull request: a conflict). The worker is resumed to merge main in and push; its next blocked_on on the same
   * pull request with no merge_on_green re-arms the merge with this report (Orchestrators.mergeOnGreenAsk). Ffu #588, #593 (three
   * times) and #606 lost their reports so on 2026-11-09. `head`: the commit GitHub refused.
   */
  keptMergeReport?: { ref: string; head: string; report: string; session: string; at: string; rechecks?: number };
  /**
   * w1094: the workers its gates' clearing resumed, until each is seen to take the message (it shows in its transcript).
   * The blocker watch's sweep resumes again, loudly, one that has nothing pending for it 5 minutes later (no check-in
   * waiting to fire, no message waiting for a sandbox), and tells the dispatcher after a few tries.
   */
  gateResumes?: GateResume[];
  /** w10898: the workers resumed for an ffu build slot: it stays set aside for each for SLOT_GRANT_MS (server/ffuSlotWait.ts). `since`: when its wait began. */
  slotGrants?: SlotGrant[];
  /** w11593: the resumes its workers took (one per worker, its last): the same one is not delivered again. */
  resumesTaken?: { session: string; mark: string; seq: number }[];
  /**
   * w5328: the computers a gate resume must run on, set when a worker's blocked_on deploys:[<machine>] cleared and none of the
   * named machines is the worker's own (w5319 waited on m5's update from lothdesktop, and its check after it is m5's). The
   * send queue moves that resume (`session`'s message for this request) to one of them, or holds it until one has room
   * (server/deployResume.ts); it never resumes elsewhere. Each gate resume sets or clears it.
   */
  resumeOn?: { machines: string[]; session: string; why: string; at: string };
  /**
   * w2422: the worker report ("<session>@<report ms>") whose "still open: blocked on wNNN" the ledger made a gate of
   * itself, since no blocked_on was recorded with it (server/blockerWatch.ts recordReportedWaits); kept so it does so once.
   */
  waitRecorded?: string;
  /**
   * w8226: the blocker states (by the waited-on request's id: "<request>:<worker>@<its last report ms>") the blocker watch
   * flagged as a dead wait (w2457, server/blockerWatch.ts flagDeadWaits), kept so a portal restart does not flag the same
   * state again; a new report or another worker on the blocker is a new state, flagged once more.
   */
  deadWaitFlagged?: Record<string, string>;
  /**
   * w7433: the waits on a request already closed that a stopped worker's report named ("<session>><request id>"), each of
   * which resumed that worker once with the request's outcome (Orchestrators.resumeClosedWait), so a report that quotes the
   * same closed id again resumes nobody (the w2446 loop).
   */
  closedWaitsTold?: string[];
  /**
   * w2457: when its last gate went (unblocked, re-queued, asked about): a worker report written before then names a wait
   * already over, so recordReportedWaits makes no gate of it (w2457's own "blocked on a portal deploy" line was recorded
   * again a minute after that deploy woke it, a wait on the next deploy).
   */
  gateEndedAt?: number;
  /**
   * w5316: the gates a close dropped (a person's, the dispatcher's or a DONE's), given back by a reopen (work.ts reopenWork):
   * w5234's ci: merge-on-green gate on ffu#998 went with lothsahn's close at 14:10 on 2026-11-23, and the reopen a minute
   * later had nothing to wait on, so the PR sat green and unmerged for 2.5 h.
   */
  gatesAtClose?: WorkBlocker[];
  /**
   * w2417: every request this one has waited on (a request gate, set by blocked_on or the dispatcher), kept after the gate
   * clears: its workers may read those requests' reports and files with read_work (server/workRead.ts readScope).
   */
  waitedOn?: string[];
  /** w2140: the held deploy's head (a red CI on the portal's main) whose fix this request's worker was resumed for, once. */
  deployHeldTold?: string;
  /**
   * w830: decisions a person gave on this request that wait for a fact ("close w811 as a duplicate once #1314 merges"),
   * recorded in their own turn with their words; the blocker watch carries each out, or drops it, when its condition is met.
   */
  conditional?: ConditionalDecision[];
  /** w3186: longer exclusive bench turns a person approved for this request (server/benchGrants.ts). */
  benchGrants?: BenchGrant[];
  /** w3740: machines this request's player runs may not touch again until a person says yes (server/crashHolds.ts). */
  crashHolds?: CrashHold[];
  /**
   * w2217 (w2192 sat 3 h as "the dispatcher has it to decide"): how long it has sat undecided, status `new`. `since`: when
   * the blocker watch first saw it so (its updatedAt then); `reofferedAt`: when FF Factory first offered it to the dispatcher
   * again, past UNDECIDED_BOUND_MS (shared/workState.ts; Stalled counts from it); w8685: `lastOfferAt` its latest such offer
   * and `offers` how many, one every UNDECIDED_BOUND_MS while it stays undecided. Cleared when it leaves `new`.
   */
  undecided?: { since: string; reofferedAt?: string; lastOfferAt?: string; offers?: number };
  /** The computers the dispatcher said can take it when it queued it for capacity (decide_work queue `needs`, w643). */
  queuedFor?: { at: string } & QueueNeeds;
  /**
   * w3507: what FF Factory's priority reclaim (server/priorityReclaim.ts) last did for it while Queued: the sandbox it freed
   * for it and from whom, or why no sandbox qualified. Its Queued line says it (shared/workState.ts queuedLive).
   */
  reclaim?: { at: string; text: string };
  /**
   * w1863: legs held for named computers while the request's own worker carries on elsewhere (decide_work queue with `needs`
   * on a request that has a worker): "queued for capacity on m5, I start a timing worker there when a slot frees". Not its
   * status: a leg outlives the request going active again (a message to its worker), that worker's reports and its PRs
   * merging, and goes only when a worker starts or is sent for it on a computer it names, or the request closes.
   */
  legs?: QueuedLeg[];
  /** A pair run (w1945): it needs this many computers at once, its legs started together. */
  pair?: WorkPair;
  /**
   * A timed leg handed off to a small computer (w1969, timed_place): the request whose worker asked and that worker (Blocked
   * on this one's report meanwhile), where it came from and the small computers it waits on. Queued for those; after
   * TIMED_LEG_WAIT_MS (server/timedAsk.ts) its needs widen to every computer that takes timed runs, and `widened` says when.
   * `ask` (w2900): the asked brief, folded (timedAskKey), so only the same worker's repeat of it folds into this leg.
   * `stuckNotedAt` (w10795): when its log last said which condition a pinned leg still waits on.
   * `conflictTold` (w11722): the contradiction between its pin and its words its orchestrator was told of.
   * `placed` (w11876): the worker FF Factory started on a computer it was not filed for (an idle one, w2055), so that
   * computer's guard lets it time there whatever starts beside it meanwhile.
   * `misplaced` (w11876): timed_place refused this worker of it where it runs: between turns FF Factory puts the leg back in
   * the queue for `needs`.
   */
  timedLeg?: { for: string; forSession: string; from: string; small: string[]; widened?: string; platform?: string; ask?: string; stuckNotedAt?: string; conflictTold?: { why: string; at: string }; placed?: { session: string; machine: string; at: string }; misplaced?: { session: string; from: string; needs: string[]; why: string; at: string } };
  /**
   * w2521: the computers this work must run on, for a hardware reason (a display, a GPU, an OS), and why: set by timed_place's
   * `machine` on the leg it files. It goes there or waits for them, never elsewhere (server/machinePin.ts; a request's
   * constraints' words, "must run on X", pin it the same way without this field).
   */
  machinePin?: { ids: string[]; why: string };
  /** w10896: FF Factory filed it to save or drop the unsaved work in this light folder, in this state (server/folderSaves.ts). */
  folderSave?: FolderSaveRef;
  /** w10896: light folders with unsaved work of this request, still open then, that its worker was told of. */
  foldersTold?: FolderSaveRef[];
  /** w10896: light folders ("<machine>/<folder>@<made>") a person was asked about, each once. */
  foldersAsked?: string[];
  /**
   * w2544: its last move off a computer that was offline or paused past the grace (Agents.moveAwayWork): the line its log and
   * list_work's live state show ("moved from lothlaptop (offline 6 min) to lothdesktop/slot2").
   */
  awayMove?: { at: string; line: string };
  /** w2544: it names `machine` (its pin), so it waited for that computer instead of moving: its orchestrator was told once. */
  awayKept?: { machine: string; at: string };
  /**
   * w6768: a worker's own check-in came due and nothing could deliver it (its worker gone, or its computer away past the
   * grace): Stalled with that reason until a worker on it takes a turn again (shared/lostCheckIn.ts).
   */
  lostCheckIn?: LostCheckIn;
  /**
   * w2358: the dispatcher's brief (start_agent's prompt) that made this timed work, or named its OS, when start_agent refused
   * it for that: needsTimed reads it as a note of that time, so decide_work queue and the room shares read the request as
   * start_agent did (the m5's room is no room for it; nor is beast's for one the brief puts on the Mac), and a later note
   * ("any OS") still wins.
   */
  timedBrief?: { at: string; text: string };
  /**
   * w3720: timing said outright (decide_work timed true or false): needsTimed then reads no words for it. false: never timed
   * work, whatever its words say (w3705, a determinism pair run, read as timed from notes saying it was not); true: timed
   * work even without a timing word. A pair run without it is timed only by WorkPair.timed (request_pair timed).
   */
  timedMark?: { timed: boolean; at: string; by: string; note: string };
  /**
   * w11877: whether its workers start on its person's Small tasks list (true) or their Workers list (false: cleared, so no
   * rule marks it again), why, and who said so. Read at every start that names no model a person asked for
   * (server/smallMark.ts): set by timed_place on the leg it files, request_work, update_work, decide_work, or a "small:" start.
   */
  smallMark?: { small: boolean; why: string; by: string; at: string };
  /**
   * w4868: whether its work draws a window, said outright (decide_work window true or false): needsWindow then reads no words
   * for it. true: it goes only on a computer whose screen is unlocked (a capture, a screenshot, play mode, the FFU client's
   * window); false: it runs headless (batchmode, EditMode tests, an offscreen render), so a locked screen takes it.
   */
  windowMark?: { window: boolean; at: string; by: string; note: string };
  /**
   * w10337: whether its work builds an FFU checkout, said outright (decide_work ffu_build true or false): isFfuCargoWork then
   * reads no words for it. false: it takes no ffu build slot and only the ordinary disk warning line holds for it, not the
   * 30 GB a cold cargo build needs.
   */
  ffuBuildMark?: { build: boolean; at: string; by: string; note: string };
  /**
   * Its last hand-back (w1532, server/machinePause.ts): its worker's machine was paused, so it was taken off that worker and
   * Queued for another computer, whose worker picks it up from `branch` with `note` (the worker's own line, or where it
   * stopped) and the `message` that would have resumed it, in its handover.
   */
  handedBack?: { at: string; from: string; session: string; branch?: string; why: string; note: string; how: string; saved?: string; message?: string; to?: string; siblingIds?: string[]; rescuedTo?: { worker: string; request: string; at: string; text: string } };
  /**
   * The workers it was taken off (Orchestrators.moveOff: a move, a hand-back, a new session), session id to when (w1983): for
   * such a worker its work here is over (Agents.workOver), so a check-in it set before the move no longer pins its sandbox.
   */
  movedOff?: Record<string, string>;
  /** w11690: a person asked to start it by name, past its repository's limit on open pull requests (placement.openPrLimit). */
  openPrPass?: { at: string; by: string };
  /** w11690: when its first worker started; unlike `links`, a later message to that worker leaves it alone. */
  firstStartAt?: string;
  /** w11690: what the open pull request limit took it from, given back at its release: Queued, and the computers it was queued for. */
  openPrHeld?: { queued?: true } & QueueNeeds;
  /** w11771: the small related requests it shares one worker and one pull request with (server/requestGroups.ts). Every member carries it. */
  group?: WorkGroup;
  /** w11771: what its group's gate took it from, given back when it leaves the group unstarted (as openPrHeld). */
  groupHeld?: { queued?: true } & QueueNeeds;
  /** w11771: the requests it was split from: never grouped with them again by FF Factory. */
  groupApart?: string[];
  /** w11771: split off a started group: the worker it left and that group's pull requests, which are no longer its own. */
  groupLeft?: { at: string; worker?: string; prs: string[]; why: string };
  /** w11690: its log has its first hold on the limit and first turn; later ones are left out. */
  openPrTurnLogged?: boolean;
  /** w11690: one of its turns was passed to auto-dispatch, not held again at once: later ones do not wake the dispatcher for computers all away. */
  openPrTurnTold?: boolean;
  /**
   * Sessions a message for a worker it had been moved off put on it beside another worker still on it (w8545, w8661:
   * Orchestrators.markRescue, from Agents.startFreshSession or the same session put back), session id to when: a
   * stand-down or rescue session. It is never the worker the w2079 move, a message for its old worker or a forwarded
   * message (heirOf) counts as holding the request. Its turn end takes it off when nothing of its own is pending beside
   * another worker, or its report hands the request on (plainHandOverTo). Only a give-back (decide_work link) clears it;
   * a merge and a move for room carry it.
   */
  rescueSessions?: Record<string, string>;
  /**
   * The repository the work is in, "owner/name" (w1098; request_work `repo`). Placement reads `needs`, which is derived
   * from it when the request is filed, never guessed later from the brief.
   */
  repo?: string;
  /**
   * w8945 (docs/multi-project.md §8.1 H3): the ledger the request is in. 'portal': the portal's own (FF Factory's work),
   * listed and answered at the All projects view's FF Factory entry; absent: the hub's project's (Final Factory's).
   */
  ledger?: 'portal';
  /**
   * w4553: the files an ffu row is expected to edit, the paths its start_agent prompt named. With the paths its
   * title and brief name, they are checked before another ffu row starts (server/ffuOverlap.ts).
   */
  ffuFiles?: string[];
  /**
   * What the work needs of a computer (w1098, lothsahn: "FFBox and FF Factory updates don't need unity editors"): `game`,
   * a game sandbox with an editor's worth of RAM (the game repo, or unknown: the safe default), or `agent`, only an
   * agent slot (FF Factory, FFBox, the ff-agents plugin, any non-Unity repo). Absent on requests filed before it: game.
   */
  needs?: 'game' | 'agent';
  /**
   * A worker on it started a Live view (w1600, docs/live-view.md): it needs one from then on, so it is placed on
   * placement.live first (BEAST), and a move of it says to stage the view again. The first start, kept.
   */
  liveView?: { at: string; session: string; machine: string };
  /**
   * A worker on it declared a build coming (w1606, the build_plan tool): it builds a player from then on, so it is placed
   * on placement.build first (BEAST). The first declaration, kept.
   */
  build?: { at: string; session: string; machine: string };
  /** The cleanup's last "Is it done?" to a worker about this merged request (w419): at most one a day. */
  followUp?: { at: string; sessionId: string };
  /** Workers the cleanup already resumed once after they were cut off, by session id: never a second time. */
  resumedBy?: Record<string, string>;
  /** Set when the intake closed it as done because its work already merged (docs/intake.md, "Closed when it merged"). */
  autoClosed?: WorkAutoClosed;
  /**
   * A question for people, open until they answer: a design decision the worker raised instead of fixing (`design`), or
   * an error the ledger cleanup could not fix by resuming the worker, escalated to the request's person and an operator
   * (`error`, w1870).
   */
  flag?: { kind: 'design' | 'error'; text: string; at: string; for: Requester[] };
  /**
   * What the ledger cleanup did about a worker's last turn that ended in an error or an interrupt instead of a report
   * (w1870), by session id: never closed as done on such a turn, it is resumed, re-placed or escalated, once per turn.
   */
  errorHandled?: Record<string, WorkErrorHandled>;
  /** Handed to FFBox (docs/intake.md, "Ledger → FFBox"): the submit's id, and what FFBox said about it. */
  ffbox?: WorkFfbox;
  /**
   * What a broad request covers (docs/ffbox.md, "Dev requests"): the Discord threads its brief lists, or a channel's
   * conversations in a time window. An FFBox dev request inside an open request's scope joins it instead of being filed.
   */
  scope?: WorkScope;
  /**
   * The FFBox dev requests filed as, or joined to, this request (docs/ffbox.md, "Dev requests"): where an operator's
   * follow-ups come from and where reply_to_ffbox and the automatic "done" reply go. Oldest first, at most 20.
   */
  ffboxDev?: WorkFfboxDev[];
}

/** The standing agent's delegation request a ledger request was filed from (w527). */
export interface WorkDelegation {
  id: string;
  agentId: string;
  agentName: string;
  auto: boolean;
  approvedBy?: Requester;
}

/** One request a worker handed up, as it wrote it (hand_up_requests). */
export interface HandUpItem {
  title: string;
  brief: string;
  /** w10341: the repository it is in ("Final-Factory/ffu"); without one it is filed in its parent request's. */
  repo?: string;
  /** w10341: ids of the files it takes along (publish_attachment, or the parent request's own). */
  attachments?: string[];
}

/** w2969: the follow-up requests a worker handed up to be filed (WorkItem.handedUp). */
export interface WorkHandedUp {
  worker: string;
  at: string;
  /** How many requests it hands up: the tool's items, or the number its report names ("the five build requests"), else 1. */
  count: number;
  /** The requests as the worker wrote them (hand_up_requests); empty when only its report said so. */
  items: HandUpItem[];
  /** The report's line that said it could not file them, when that is how it came. */
  line?: string;
  /** The people whose orchestrators were sent it. */
  to: string[];
  /** The requests filed for it since (their ids). */
  filed: string[];
  /**
   * w9430: which item (1-based, as file_follow_ups numbers them) became which request, for the ones file_follow_ups filed or
   * found filed already, so a later call never files that item again (w9474 re-filed w9311's item 12, filed as w9394).
   */
  filedItems?: { n: number; id: string }[];
  /** When the requester's orchestrator was sent them again (once, 2 h after the hand-up: Orchestrators.handUpStep, w4352). */
  remindedAt?: string;
  /**
   * w4352, until w5577: still unfiled 12 h after the hand-up, FF Factory filed them itself. No longer set (w5577: a hand-up
   * never files itself); kept so a record written before reads as settled (handUpsPending).
   */
  autoFiled?: { at: string; filed: string[]; dropped: { title: string; by: string; why: string }[] };
  /**
   * w5577: when, still unfiled 12 h after the hand-up, they became a Waiting-on-input card for the person they were handed
   * up to (Orchestrators.handUpStep, once): File them (filed through that person's orchestrator's file_follow_ups, every
   * request_work limit included) or Drop them. Nothing files them by itself.
   */
  card?: string;
  /**
   * w9032 (w8829: "is active: question_for hands on a question it waits on" refused): the person they were handed on to
   * (update_work question_for): the card and its Waiting on input are theirs from then on (handUpPerson).
   */
  for?: Requester;
  /** w9032: when its card closed with its person's question about it; a card again HAND_UP_CARD_MS after (handUpStep). */
  cardDeferredAt?: string;
  /**
   * w5577: the person dropped them (the card's Drop, Orchestrators.dropHandUps), or w6581 their orchestrator did
   * (file_follow_ups drop, with a reason quoting the person or naming what made them outdated): nothing is pending after it.
   */
  dropped?: { at: string; by: string; note?: string };
  /** w6581: single items (by their number) their person's orchestrator dropped with file_follow_ups drop, the rest still to file. */
  droppedItems?: { n: number; at: string; by: string; why: string }[];
}

/** What became of a card's review (w11569, server/cardReview.ts). */
export type CardReviewState =
  /** Waiting for the reviewer. */
  | 'held'
  /** Shown to its person as it was, or with corrected wording. */
  | 'passed'
  | 'corrected'
  /** Sent back to who asked, with what is wrong. */
  | 'returned'
  /** Answered by the orchestrator, under its person's standing delegation. */
  | 'answered'
  /** Closed with a reason: it no longer needs anyone. */
  | 'moot'
  /** Shown to its person as "not reviewed": no review came in time, or none could. */
  | 'timed-out'
  /** It ended before the review did (a newer card, an answer elsewhere, the request closed). */
  | 'overtaken'
  /** An answer or a close its person took back: the question is open again. */
  | 'undone';

/** One card's review by its project's orchestrator (w11569). Kept on the request, so a restart keeps it. */
export interface WorkCardReview {
  /** The card: a needsYou key, `flag:<at>` or `approval:<at>`. */
  key: string;
  kind: 'needsYou' | 'flag' | 'approval';
  /** "log": the card was shown as before, and the outcome is only recorded. */
  mode: 'on' | 'log';
  state: CardReviewState;
  /** When the card was raised, when its review was sent, when it goes on unreviewed, and when it ended (ISO). */
  at: string;
  sentAt?: string;
  due: string;
  doneAt?: string;
  urgent?: boolean;
  /** The person whose orchestrator reviews it. */
  reviewer: Requester;
  /** The people the card asks. */
  to: Requester[];
  /** The worker that asked. */
  worker?: string;
  question: string;
  /** A flag's or an approval's message, delivered when the review passes it. */
  message?: string;
  /** The reviewer's one-line reason, or why it went on without a review. */
  reason?: string;
  answer?: string;
  /** What an answer rests on: the person's own earlier words, checked facts, or a safe and undoable step already asked for. */
  basis?: 'their_words' | 'facts' | 'safe_undoable';
  /** With their_words: the person's words it rests on. */
  quote?: string;
  /** The card as it was, for undo. */
  card?: WorkNeedsYou;
}

/** One pull request linked to a request: where it is, and what it did. */
/** A wait on a person that reached their orchestrators as `[needs you]` (w1378, server/needsYou.ts). */
export interface WorkNeedsYou {
  /** What the wait is, for de-duplication: the dispatcher's question, a worker's declaration, or the "still open" line of its report. */
  key: string;
  kind: 'question' | 'declared' | 'report';
  /** The question in full: the dispatcher's words, or the worker's "what" and its report's line. */
  question: string;
  /** w11569: the question as it was asked, once its project's orchestrator reworded it: its person and who asked see both. */
  asWritten?: string;
  /** w11569: what its project's orchestrator adds under a question only a person decides, whose own words it may not change. */
  added?: string;
  /** w11569: its person had this same question before it was asked again: it is not reviewed a second time. */
  shown?: boolean;
  /** w11569: its person's orchestrator has this question open to them already (that chat's ask_person card): one card, that one, while it is open. */
  foldedInto?: { sessionId: string; seq: number };
  /** w11569: when its person first had this very question, however often it was asked again since: their words after it count. */
  since?: string;
  /**
   * w11794: when its person first had this same question on a card of its worker's that this one replaced unanswered, however
   * this one is worded around it: a click of theirs on that card answers this one too, also while this one is in review.
   */
  earlierSince?: string;
  /** w11569: when its worker was asked, once, whether it still needs the answer (its report no longer waited on it). */
  stillAsked?: string;
  /** Who it waits on, as the page and the message name them. */
  who: string[];
  /** The people whose orchestrators were sent it (user ids). */
  to: string[];
  /** When it was sent (ISO). */
  at: string;
  /** The worker that waits, resumed with the answer. Absent for a dispatcher question with no worker. */
  worker?: string;
  /** The end of that worker's last report, for its context (at most NEEDS_YOU_REPORT_CHARS). */
  report?: string;
  /** Review stills, clips and folders the question or report names. */
  previews: string[];
  /**
   * w2478: the request's own review stills and clips (its review topics), newest first, that `previews` does not name: what
   * the orchestrator's relay lists to inline, since ask_person refuses a question on a visual request that inlines none.
   */
  media?: string[];
  /** Pull requests it names ("Final-Factory/FinalFactory#1799"). */
  prs: string[];
  /**
   * The questions as the cards ask them, a card each (w6925), each with its 2-4 answers, the recommended one first (w1597: the
   * worker's waiting_on_person questions, or the dispatcher's decide_work ask). Absent on a free-text question: the card shows
   * it cleaned with a free answer box (shared/questionCard.ts).
   */
  asks?: Ask[];
  /** What the request is, in one plain line, as its worker put it for the card (w1868, waiting_on_person about). */
  about?: string;
  /** What happens once it is answered, as its worker put it (w1868, waiting_on_person after). */
  after?: string;
  /** Sent in the one-off digest of waits already open when w1378 shipped, or after a restart. */
  digest?: boolean;
  /** w11569: its project's orchestrator is reviewing it: no person is shown it yet (also on the requests that share it). */
  held?: boolean;
  /** w11569: why its person sees it without a review. */
  notReviewed?: string;
  /**
   * w11569 (lothsahn: "If the card truly needs human input, leave it open even if an operator is slow to answer"): it stays
   * open until it is answered, withdrawn with a reason, replaced by the same worker's newer card, or its request closes.
   */
  standing?: boolean;
  /**
   * A person answered it with a note in their own turn: who and when, and on which request when not this one (w1812).
   * `outcome` (w2433): the request's Latest line when it was answered; while it is still that line, the Latest shows the
   * answer instead (shared/latestLine.ts), since the line is the question.
   */
  answered?: { by: string; at: string; on?: string; outcome?: string; for?: string[]; /** w11569: its project's orchestrator answered, returned or closed it (WorkItem.cardReviews says which and why), not a person. */ orchestrator?: boolean };
  /**
   * Of several questions, the ones a person's note answered so far, by index into `asks` (w1868, w1821: the frame look was
   * answered and the Station strip question still waited). The record is answered, and its worker resumes, once all are.
   */
  answeredAsks?: number[];
  /** When the worker raised it (its declaration, or its report), where known: an answer before it answers something else (w1812). */
  raisedAt?: string;
  /**
   * The request whose `[needs you]` carries this same question (w1812): the same worker raised it on both, it went to the
   * person once, there, and an answer on either answers both. Nothing was sent for this request.
   */
  sharedWith?: string;
  /** The other requests the one message named as carrying the same question (w1812). */
  also?: string[];
  /**
   * The asked person's notes on this request and its related requests, newest last, cut (w2085, server/priorDecisions.ts):
   * the card shows them, so the orchestrator checks none decides the question before it asks.
   */
  prior?: { on: string; at: string; by: string; text: string }[];
  /** Those notes that may already decide it, and what each names that the question names too (w2085). */
  possiblyDecided?: { on: string; at: string; by: string; why: string[] }[];
}

/** An ask_person question its person has not answered yet (w1868, SessionInfo.openAsks). */
export interface OpenAsk {
  /** The question's event in the orchestrator's chat: a click answers it there (POST /api/sessions/<id>/answer). */
  seq: number;
  at: string;
  ask: Ask;
  /** The request it is about, when it names one. */
  request?: string;
  /** What happens once it is answered, as the orchestrator put it. */
  after?: string;
  /** How many times the person typed a question back instead of clicking an option (w9238). */
  askedBack?: number;
}

/** An ask_person question recently answered or closed (w9232, SessionInfo.recentAsks). */
export interface RecentAsk {
  seq: number;
  at: string;
  closedAt: string;
  ask: Ask;
  request?: string;
  outcome: 'answered' | 'closed';
  /** The person's chosen option/reply, or the reason it was closed. */
  answer?: string;
  /** How many times the person typed a question back on this card before it closed (w9238). */
  askedBack?: number;
  /** True when the person typed a free-text reply instead of clicking one of the card's options (w9238). */
  typedReply?: boolean;
}

export interface WorkPr {
  /** GitHub owner/name. */
  repo: string;
  number: number;
  url?: string;
  title?: string;
  head?: string;
  state: 'open' | 'merged' | 'closed';
  /** When it merged or closed. */
  at?: string;
  /** The merge commit. */
  sha?: string;
  /** The strong evidence that linked it (server/ledgerRules.ts prsOf): its Request line, its own worker opened it, its head branch is the request's, or its title names it (title, w631: titleIdsIn). Absent on links made before w340, which are checked again. */
  via?: 'line' | 'worker' | 'branch' | 'title';
  /** Its description says `Part of: <id>` (w424): one step of the request, whose merge leaves it open for what follows. */
  partOf?: boolean;
  /** The Discord threads its description's `Discord:` lines name (w2844): a merged one is the fix those threads got. */
  threads?: string[];
  /** What the log already said about it, so a sweep notes a state once ("merged:release", "closed"). */
  noted?: string;
}

/**
 * What a blocked request waits on (w643; shared/blockers.ts says when each clears): another request finishing or
 * reporting, a deploy of the portal or a machine's update, a machine coming back, a Claude account's usage limit, a lock
 * (the nightly lab.lock), a time, the CI checks of a pull request, (w754) a pull request merging, or (w2459) enough
 * computers signed in to Steam for a pair run that needs it.
 */
export type WorkBlockerKind = 'request' | 'deploy' | 'machine' | 'usage' | 'lock' | 'time' | 'ci' | 'pr' | 'steam' | 'worker' | 'disk' | 'ffuslot' | 'openprs' | 'group';
export const WORK_BLOCKER_KINDS: readonly WorkBlockerKind[] = ['request', 'deploy', 'machine', 'usage', 'lock', 'time', 'ci', 'pr', 'steam', 'worker', 'disk', 'ffuslot', 'openprs', 'group'];
/** The kinds decide_work block may set: `steam` (w2459) and `worker` (w2476) only FF Factory sets, `ffuslot` (w10898) only a worker's blocked_on, so it stays out of the dispatcher's always-loaded schema. `openprs` (w11690) only FF Factory sets, `group` (w11771) only group_work. */
export const SET_BLOCKER_KINDS: readonly WorkBlockerKind[] = WORK_BLOCKER_KINDS.filter((k) => k !== 'steam' && k !== 'worker' && k !== 'ffuslot' && k !== 'openprs' && k !== 'group');

export interface SlotGrant {
  session: string;
  machine: string;
  since: string;
  /** When its SLOT_GRANT_MS began: as its resume last went out (w11593), so a worker the agent limit held up still has all of it. */
  at: string;
  /** When its gate cleared, once `at` is later: what `at` goes back to when the computer refuses the start. */
  first?: string;
}

/** A worker a gate's clearing resumed (w1094, WorkItem.gateResumes). */
export interface GateResume {
  session: string;
  /** When it was resumed (ISO), and the start of the message it was sent, which its transcript shows once delivered. */
  at: string;
  mark: string;
  /** The message in full, to send again. */
  note: string;
  /** Its transcript's last sequence number when it was resumed: the message comes after it. */
  seq: number;
  tries: number;
  /** w11625: when it was first resumed (ISO), once the sweep sent it again and `at` moved on. */
  first?: string;
  /** w11593: the ffu build slot it was resumed for: judged again as the message goes out (Orchestrators.resumeNow). */
  slot?: { machine: string; since: string };
}

export interface WorkBlocker {
  kind: WorkBlockerKind;
  /**
   * What it names. request: the request id ("w633"). deploy: a machine id for that machine's daemon update, absent for
   * the portal. machine: the machine id. usage: the Claude account (its email or label). lock: the lock ("lab.lock").
   * ci and pr: the pull request ("owner/repo#123"). time and steam: absent (steam reads the blocked pair run itself).
   * worker (w2476): another worker's session id on the same request, whose DONE for its part or final report clears it.
   * disk (w3338): the machine id whose sandbox volume is low on free space.
   * ffuslot (w10898): the machine id whose ffu build slots its worker waits in line for (server/ffuSlotWait.ts).
   */
  ref?: string;
  /** request (and a lock some request holds): clears when that request closes as done (`done`, default) or reports. */
  on?: 'done' | 'report';
  /** lock: the request holding it, whose close or report frees it. pr set by the blocker watch (w5845, w6446): the request it was handed to, which works on the PR. */
  holder?: string;
  /** time: when it clears. lock: when to look again at the latest. */
  until?: string;
  /**
   * request with on: report (w3289): the workers on the request it waits on that were told to mark the result with a line
   * `For <waiter>:` (Orchestrators.tellReportWaited); the blocker watch tells the others once.
   */
  told?: string[];
  /** What it waits for, in a few words: "w633's timing table", "the next portal deploy". */
  what: string;
  at: string;
  /** Who set it: "dispatcher", "worker <id>" (its blocked_on tool, w754) or "ledger cleanup" (a merged request whose only step left is a deploy). */
  by: string;
  /** machine (w2443): its machine was paused from its tray app; it clears when that machine is online and runs again. */
  pause?: boolean;
  /** w2495: the report it was read from ("<session>@<ms>"), when the ledger inferred it from a worker's report with no blocked_on (w2422, w2457, w2476); a person's answer to that worker's [needs you] clears it. */
  reported?: string;
  /** deploy: the commit the portal (or the machine's daemon) ran when it was set; a different one is the deploy. */
  sha?: string;
  /**
   * ci (w3786): the commit the worker pushed and waits on (blocked_on's head). Only a reading of that commit's checks or
   * runs counts: w3681's wait at fa33b83 on ffu#500 was cleared three times in 90 s by the cached reading of the old head
   * 3514881 (3 of 4 runs failed) while every run at fa33b83 was still queued.
   */
  head?: string;
  /**
   * ci: what the blocker watch last read of its checks, and when (w1094: w1078 read "Blocked on CI" for 20 minutes while
   * its nested-VM workflow still ran, and the people saw only the worker's own words, so it looked stale).
   */
  read?: { at: string; text: string };
  /**
   * ci (w10890): until when FF Factory's own CI queue held this wait's run back, by the watch's reads, or when FF Factory last merged the trunk in (a fresh run). The 6 h limit
   * (BLOCKER_STUCK_MS.ci) counts from here, not from `at`: time in our queue says nothing about the run. `at` stays the
   * time it was set, which is its place in the queue.
   * ffuslot (w11596): until when, by the watch's looks, its slot line was kept and handed out nothing (noNewHeavyWork with an end).
   */
  heldUntil?: string;
  /**
   * ci (w11691): its run at `head` is red only on `tests` that are not this pull request's, and the requests `fixes` are open
   * for them: its worker sleeps, and FF Factory runs it again on today's trunk once each merged a pull request it had not yet
   * merged (`merged`: those it had) when this was set (`at`). server/redRun.ts.
   */
  waitsFix?: { at: string; head: string; tests: string[]; fixes: { id: string; merged: number[] }[] };
  /** ci (w11691): the tests whose fix this wait has waited for once: one that fails again wakes its worker. */
  fixWaited?: string[];
  /**
   * ci, the merge-on-green pilot (w2045, docs/orchestrators.md "Merge on green, a pilot"): FF Factory merges the pull request
   * itself when every check passed, at this head (--match-head-commit), and files `report` as the worker's report, with no model
   * turn. On red, or a merge that fails, the worker is resumed as without it. `session`: the worker that set it.
   */
  mergeOnGreen?: {
    head: string;
    report: string;
    session: string;
    /** w5549: the pull request's head branch as GitHub said when it was armed (the worker's own, server/mergeOwner.ts); the merge checks it again. */
    headRef?: string;
    /** w10234: pre-merge freshness rechecks already done for this gate (persisted across portal restarts). */
    rechecks?: number;
    /** w10234: this head is an in-flight pre-merge freshness recheck; the CI queue never cancels/re-queues it. */
    recheck?: boolean;
    /**
     * w11565: FF Factory asked GitHub to merge `head`, on disk before it asked. A portal that is killed before it reads the
     * answer finds the pull request merged at its next start, and files the report as after any merge of its own.
     */
    merging?: { head: string; at: string };
  };
  /**
   * deploy (w2140): the portal's automatic deploy is held because CI failed on the head of its main, so this gate cannot
   * clear until that is fixed. `text` is what the request's live state says ("deploy held: master CI failed on 5a1909756
   * (Windows tests: failure)"); `sha` the held head, whose hold its person was told of once.
   */
  held?: { sha: string; text: string; at: string };
  /**
   * machine, set for a worker its machine's going offline stopped mid-turn (w2433, docs/orchestrators.md "Waiting, Queued,
   * Blocked"): when the dispatcher was told the machine had been offline past ledger.offlineNoticeMinutes. Once per gate.
   */
  noticedAt?: string;
  /**
   * pr (w7945): set by a repo-wide CI hold (its id, "w7942.h1"), one for each worker whose CI waits it set aside (`by`): it
   * never clears by itself; the hold's clearing gives back that worker's CI wait.
   */
  ciHold?: string;
  /**
   * w7945: another gate of this request already cleared with a CI failure, its worker not woken yet (it still waits on
   * this one): that gate's reason. A repo-wide CI hold never sets this worker's CI aside, and its wake names the failure.
   */
  failedBeside?: string;
  /**
   * w11607: why the worker's other waits that cleared while it still waited on this one cleared, in order: its wake tells them
   * when this gate is one another request took over (setBy), which never holds them back.
   */
  clearedBeside?: string[];
  /**
   * w11607: a merge wait the blocker watch set in place of a worker's own wait (w5845, Orchestrators.handPrGate): the id of the
   * worker whose wait it is. `by` stays "blocker watch"; gateSetter reads this, so its clearing resumes that worker.
   */
  setBy?: string;
  /** w11350: pair run(s) whose report gate cleared without running the check while this worker still waited on this gate. */
  pairDidNotRunBeside?: string[];
  /**
   * w7945: CI waits of the same worker that already cleared with their runs only cancelled while it still waited on this
   * one (their pull request refs): its wake, when this gate clears, says they were cancelled, and whether a hold holds them.
   */
  cancelledBeside?: string[];
  /**
   * w7945 (reviews 10, 12): a CI wait of the same worker already cleared with anything but a plain cancel (it passed, hung
   * for 6 h, conflicts, had no run, could not be read, or was cancelled after a job may have hit its time limit) while it
   * still waited on this one: a repo-wide CI hold never sets this worker's CI aside, as with failedBeside.
   */
  resultBeside?: true;
  /** w7945, a CI wait a hold set aside: its runs were read cancelled while held, so its given-back wait starts its clocks anew. */
  heldCancelled?: true;
  /** w11371: the cancelId (or reading text) this held CI wait was already held for, so a portal restart never re-wakes it while a new attempt still wakes. */
  heldCancelId?: string;
  /**
   * ci (w11362): a CI wait held by a mass-merge hold whose PR merged during the batch without its own CI; waits on the
   * hold's full trunk check instead of waking at merge time.
   */
  massMerged?: true;
  /**
   * ci (w7945): a CI wait given back after a repo-wide CI hold cleared. A reading whose runs were all cancelled (the hold's own
   * cancel) holds it for CI_RERUN_WAIT_MS from `at`, waiting for the re-run; then it wakes its worker to re-run it once.
   * `text` says what the hold was, and travels with the wake.
   */
  afterHold?: { at: string; hold: string; text: string };
}

/**
 * w7945: a repo-wide CI hold (docs/orchestrators.md "A repo-wide CI hold"): "PR CI on Final-Factory/ffu waits for PRs
 * #1605, #1606 and #1607 merging". lothsahn on 2026-12-03 had about 30 queued ffu PR runs cancelled so those three went
 * first, and the workers blocked on the cancelled runs woke and re-ran them.
 */
export interface CiHold {
  /** "<request>.h<n>", e.g. "w7942.h1". */
  id: string;
  /** "owner/repo". */
  repo: string;
  /** The pull requests (numbers in `repo`) the held CI waits for. */
  prs: number[];
  /** Who set it: a person's name, or "the dispatcher, for <name>". */
  by: string;
  /** Why, in their words. */
  why: string;
  at: string;
  /** Set once it cleared: every PR merged or closed, it was lifted, it lapsed, or its request closed. */
  cleared?: { at: string; why: string; /** w11362: mass-merge cleared for unmerged PRs on build-only; merged PRs still wait for full trunk check. */ builtOnly?: true };
  /** When it last gave a held request its CI wait back (the next waits CI_HOLD_STAGGER_MS from it). */
  releasedAt?: string;
  /**
   * w9701: what holds the CI. Absent or 'prs': PR CI waits for `prs` merging (w7945). 'trunk-red': FF Factory's own hold
   * while the repo's trunk does not build (server/trunkHold.ts), kept on the portal (AppSettings.ciHolds), not a request.
   * 'mass-merge': an operator's mass merge, kept on the batch request. Both wake each held worker once when they clear,
   * staggered, to merge the trunk and push; neither ever stops a merge.
   */
  kind?: 'prs' | 'trunk-red' | 'mass-merge';
  /** w9701, a trunk-red hold: the break it holds for. */
  trunk?: TrunkBreak;
  /** w9701, a mass merge: 'merging' while the batch merges (the trunk's own runs are coalesced), then 'checking'. */
  phase?: 'merging' | 'checking';
  /** w9701: when a mass merge's batch was marked merged and its one trunk check dispatched. */
  mergedAt?: string;
  /** w9701: runs FF Factory cancelled under this hold (counted, for its record and the report). */
  cancelled?: { pr: number; trunk: number };
  /** w9701, a mass merge: the trunk commit its last trunk check was dispatched at, and when (one check a trunk commit). */
  checkSha?: string;
  checkAt?: string;
  /** w11362, a mass merge: state of the full trunk check that merged-in-batch PRs wait on. */
  trunkCheck?: MassMergeTrunkCheck;
}

/** w11362: parsed failure details from a red mass-merge trunk check, used to wake only the blamed merged PRs. */
export interface MassMergeFailure {
  run: number;
  sha?: string;
  tests: string[];
  files: string[];
  prs: number[];
  summary: string;
}

/** w11362: full trunk check tracking for a mass-merge hold's merged-in-batch PRs. */
export interface MassMergeTrunkCheck {
  state: 'pending' | 'red' | 'green';
  run?: number;
  sha?: string;
  at?: string;
  /** w11800: the run's Linux graphics card tests did not run: said beside its green or red. */
  gpuNote?: string;
  /** Failed trunk check run ids already inspected for blame so each failed run wakes blamed workers once. */
  blamedRuns?: number[];
  /** w11438: merged-in-batch request ids woken as blamed by a failed trunk check (so their `[fixes-trunk]` repair PRs pass through). */
  blamedRequests?: string[];
  failed?: MassMergeFailure;
}

/**
 * w9702: one pull request FF Factory's CI queue holds back: its gate run was cancelled while it queued (or by a hold), and
 * it is started again (re-run, or the trunk merged in first) when it is admitted.
 */
export interface CiQueueEntry {
  /** "owner/repo#123". */
  ref: string;
  /** The head commit whose run was held back (moved to the new head when FF Factory merged the trunk in). */
  head: string;
  /** The run cancelled (re-run on admission when the branch already holds the trunk's tip); 0: not known, read on admission. */
  run: number;
  /** When it joined the queue: its run's creation, kept through re-pushes, so it keeps its place by age. */
  since: string;
  /** Why it is held back: 'queue' (no free runner), or a hold's id that cancelled it. */
  why: string;
  /** w11474: its run failed on a break of the trunk a hold waited out: that result is moot, and a fresh run is started all the same. */
  moot?: true;
  /** Set when admitted: its run was re-run or the trunk merged in, and its new run is let through. */
  admittedAt?: string;
  /** How it was started: 'rerun', or 'merged' (the trunk merged in on GitHub; `head` then names the new head once read). */
  how?: 'rerun' | 'merged';
  /** The head before FF Factory merged the trunk in (its waits are moved from it to `head`). */
  from?: string;
  /** Set when merging the trunk in conflicted: its worker was woken to resolve it; a new head of its own re-queues it. */
  conflict?: string;
  /** w10750: last trunk tip SHA checked for early merge conflicts while waiting at this head. */
  checkedTrunk?: string;
  /** w10750: how many times this PR's worker was woken early for a conflict while waiting (capped by EARLY_CONFLICT_MAX_WAKES). */
  earlyWakes?: number;
  /** w10750: ISO timestamp of the last early conflict wake (rate-limited by EARLY_CONFLICT_COOLDOWN_MS). */
  lastEarlyWakeAt?: string;
  /** w10750: how many times this PR was passed over at admission due to file overlap with an in-flight PR (capped by CONFLICT_PASSOVER_MAX). */
  passovers?: number;
  /** w10758: its own content passed its gate before and only the trunk was merged in since (absent: not read yet). */
  onceGreen?: boolean;
  /** w10856: tries to start it that GitHub failed with a temporary error (a 5xx, a timeout, a rate limit) since it last ran. */
  tries?: number;
  /** w10856: when it is tried again after such an error (ISO); others go first until then, and it keeps its place. */
  retryAt?: string;
  /** w10856: what GitHub said to the last failed try. */
  lastError?: string;
  /** w11691: since when (ISO) its start waits for its worker's turn to end, or its unpushed commits to be pushed (branchInUse). */
  inUseSince?: string;
  /** w10856: a failed try asked GitHub for this, so it may have happened although the answer was an error: looked for before any other try. */
  asked?: 'rerun' | 'merged';
  /** w11371: run_attempt of the cancelled run, so a re-run (higher attempt) is told apart from the cancelled attempt tearing down. */
  attempt?: number;
}

/**
 * w10624: a run FF Factory's CI queue cancelled and has not started again yet. It outlives its entry (which ends when its wait
 * goes), so a wait set again on the same head reads as held back and gets its place back, never as a plain cancel.
 */
export interface CiQueueCancel {
  ref: string;
  head: string;
  run: number;
  since: string;
  /** The last look that held it back (forgotten CANCEL_MEMORY_MS later). */
  at: string;
  /** w11352: why FF Factory cancelled it: 'queue' (absent) or a CI hold's id (e.g. 'ffu-trunk-5'). */
  why?: string;
  /** w11474: not cancelled but failed, on the trunk's break (CiQueueEntry.moot). */
  moot?: true;
  /** w11371: run_attempt of the cancelled run, so a re-run (higher attempt) is told apart from the cancelled attempt tearing down. */
  attempt?: number;
}

/** w9702: a repo's CI queue state (AppSettings.ciQueue). */
export interface CiQueueState {
  entries: CiQueueEntry[];
  /** w10624: the runs it cancelled and has not started again, one a pull request. */
  cancelled?: CiQueueCancel[];
  /** w10518: since when, without a break, a frantic run or a trunk fix has waited for a runner (ISO); absent when none does. */
  franticSince?: string;
  /** w10758: since when, without a break, a queued recheck has held fresh non-frantic runs out of GitHub's queue (ISO). */
  recheckSince?: string;
  /** w10758: since when, without a break, frantic runs, trunk fixes or queued rechecks have had the places alone (ISO). */
  aloneSince?: string;
  /** The last look that read the runners and runs (for the listing; the fail-open goes by looks that failed, not by its age: w10845). */
  lookedAt?: string;
  /** w10750: last trunk tip SHA observed by the queue, for early conflict re-checks after merges. */
  lastTrunkTip?: string;
  /** Counts, for its record and the report. */
  counts?: { deferred: number; admitted: number; merged: number; conflicts: number; earlyConflicts?: number; conflictPassovers?: number; conflictBackfills?: number };
}

/** w9701 / w10234: a trunk break (build error or broken test), as read from gate logs or test history (server/trunkHold.ts). */
export interface TrunkBreak {
  /** w10234: 'build' (default, compiler/clippy error) or 'test' (same test failing across unrelated PR gates). */
  kind?: 'build' | 'test';
  /** w10234: for kind === 'test', the failing test's full name. */
  test?: string;
  /** w10234: the frantic fix request id filed or raised for this break. */
  fixRequest?: string;
  /** w10234: the PR number fixing this break, once seen. */
  fixPr?: number;
  /** When the first run seen failing on it was created: a PR run created before it may be on the trunk before the break, so it is not cancelled. */
  since?: string;
  /** w10234: when the newest run seen failing on it was created (or finished), so fixes merged or passes after it clear the hold. */
  latestFailAt?: string;
  /** w10270: when FF Factory last read a new failure on it (the hold lapses TRUNK_QUIET_MS after the later of this and its start). */
  evidenceAt?: string;
  /** w10270: the pull request run let through to see whether the trunk is still broken; `doneAt` when it was first seen finished. */
  probe?: { run: number; pr?: number; at: string; doneAt?: string };
  /** The first error, normalised: "<file>:<line>:<col> <message>" or "test:<testName>". */
  key: string;
  /** The file it is in (forward slashes, repo-relative; may be empty for a test break whose log names no file). */
  file: string;
  /** The error line itself, as the compiler or test printed it (clipped). */
  error: string;
  /** The trunk commits the failing runs merged into (newest last). */
  bases: string[];
  /** The runs and branches it was read from (the first two/three set the hold). */
  runs: number[];
  /** w11660: runs read failing on it once its hold had cleared (they held the trunk from before its fix). */
  lateRuns?: number[];
  branches: string[];
  /** The pull request heads whose gate failed on it: a CI wait on one of them is held, not woken (it failed on the trunk). */
  heads?: string[];
}

/** w7945: the CI waits of a request that a repo-wide CI hold set aside. */
export interface CiHeld {
  /** The hold's id. */
  hold: string;
  /** When it was held (ISO): the order its release is staggered in. */
  at: string;
  /** Its CI gates as they were, given back (with afterHold) when the hold clears. */
  gates: WorkBlocker[];
}

/**
 * A person's decision that waits for a checked fact (w830, docs/orchestrators.md "Conditional decisions"): recorded by
 * their orchestrator in a turn of theirs, with their own words, and carried out by the server under their authority.
 */
export interface ConditionalDecision {
  /** "c1", "c2", … unique on its request. */
  id: string;
  /** Whose decision it is, and when it was recorded (ISO). */
  by: Requester;
  at: string;
  /** Their own words, verbatim from a message of theirs. */
  words: string;
  /** What is done: approve or decline an intake request, or close it as done or cancelled. */
  action: 'approve' | 'decline' | 'done' | 'cancelled';
  /** The note the action carries (a decline's or a close's reason). */
  note?: string;
  /** The fact it waits for: a pull request ("owner/repo#123") merged, or closed either way; a request closed as done. */
  when: { kind: 'pr_merged' | 'pr_closed' | 'request_done'; ref: string };
  /** When it is dropped unmet (ISO), its person told. */
  expires: string;
}

/** A worker's wake_me check-in that a block cancelled (w829), kept to be handed back when the block ends. */
export interface HeldCheckIn {
  /** The worker's session id. */
  session: string;
  /** When it was due (ISO). */
  at: string;
  /** Its note, as the worker wrote it. */
  note: string;
  /** w1128: a gate's resume that came after the request was blocked again (Orchestrators.staleResume), not the worker's own check-in. */
  resume?: true;
  /**
   * w11607: its block ended while its worker's computer was offline, paused or on hold (`why`): kept, not handed back, until
   * that computer takes it, or dropped once outdated (Orchestrators.sweepKeptCheckIns). `lead`: how the block ended;
   * `workers`: who was on the request then.
   */
  kept?: { at: string; why: string; lead: string; workers: string[] };
}

/** What a request's flag (WorkItem.flag) is, as the ledger and the Waiting tab name it. */
export const FLAG_LABEL: Record<'design' | 'error', string> = { design: 'Design question', error: 'Error escalated by the ledger cleanup' };

/** The ledger cleanup's handling of one worker's errored or interrupted turn (w1870, WorkItem.errorHandled). */
export interface WorkErrorHandled {
  /** When that turn ended (the worker's lastResultAt): a later errored turn is a new one. */
  turnAt: string;
  /** What the cleanup did: resumed the worker, asked the dispatcher to place it again, escalated it, or left it to the dispatcher. */
  how: 'resumed' | 're-placed' | 'escalated' | 'left';
  at: string;
  /** The error in one line (errorKey tells the same one again). */
  error: string;
  /** The cleanup's resumes of this worker for errors on this request so far. */
  resumes: number;
}

/** Why a request goes at a higher priority than its own (w11770). */
export interface WorkRaise {
  to: WorkPriority;
  /** The request of that priority that waits on it. */
  by: string;
  /** The request between them that waits on it directly, when `by` does not. */
  through?: string;
  /** The other ledger's name when `by` is a request there (w11773): its number may be another request's here. */
  ledger?: string;
}

/** Why a request is stalled, and what kind of stop it was. */
export interface WorkStalled {
  at: string;
  /** blocked (w643): what it was blocked on stalled, closed without delivering, or did not clear in time. */
  kind: 'idle' | 'cut-off' | 'superseded' | 'unsure' | 'blocked';
  reason: string;
  /** superseded: the finished request that probably covers it. */
  by?: string;
  /** w9032: blocked: the gates it had when what it waited on stalled, to be Blocked on again once that moves (BlockerWatch). */
  gates?: WorkBlocker[];
}

/** Why and how the intake closed a request on its own: its branch or PR merged, or the request it is linked to is done. */
export interface WorkAutoClosed {
  at: string;
  /** branch: a merged PR or commit names the branch; pr: the PR it names merged; thread: a merged PR carries its Discord thread; ancestor: every commit of the branch is on the base branch; linked: a linked request is done; prs: every pull request linked to it merged and nothing was left to do; report: its worker's final report said it was delivered; deploy: its PRs merged and the deploy left after them is done (the portal, and the machines when asked, run the merge, w631). */
  how: 'branch' | 'pr' | 'thread' | 'ancestor' | 'linked' | 'prs' | 'report' | 'deploy';
  /** The merging PR's number, the merge commit and when it merged (absent for a linked request). */
  pr?: number;
  sha?: string;
  mergedAt?: string;
  /** The done request it was linked to ("w12"). */
  by?: string;
  /** The line the log carries: "merged as #946 (abc123def456) on 2026-10-03". */
  text: string;
}

/** A request's scope: its threads, or a source and channel's conversations created between since and until. */
export interface WorkScope {
  /** Discord thread ids (snowflakes). */
  threads?: string[];
  /** FFBox's conversation source: discord, codereview, shell, web. */
  source?: string;
  /** FFBox's watch alias for the channel, e.g. "bug_reports". */
  channel?: string;
  since?: string;
  until?: string;
}

/** One FFBox dev request linked to a request: FFBox's ref, its conversation, the operator and the person it maps to. */
export interface WorkFfboxDev {
  ref: string;
  conversation: string;
  /** discord, codereview, shell or web. */
  source: string;
  channel?: string;
  threadId?: string;
  url?: string;
  /** The operator's name in FFBox's config, and the FF Factory login of that name. */
  operator: string;
  person: Requester;
  at: string;
  /** filed: this request was filed for it; covered: it joined this request; fixed: this finished request already fixed it. */
  outcome: 'filed' | 'covered' | 'fixed' | 'linked';
}

/** The game a player's report is from (w10217): Final Factory (`ff`) or Final Factory Universe (`ffu`). */
export type ReportGame = 'ff' | 'ffu';

/**
 * Where an intake request came from: a Discord #bug-reports thread, a trusted person's request to Max in #dev-chat,
 * an FFBox fix branch or diagnosis, a player's report FFBox handed over undiagnosed (ffbox-report, w10217), a request
 * FFBox filed, an operator's ffdev turn FFBox handed over (ffbox-dev,
 * docs/ffbox.md "Dev requests"), a release follow-up the server filed itself, a regression the nightly e2e lab found
 * (docs/intake.md, "Nightly e2e regressions"), or the night's run of that lab, which the portal's nightly schedule files
 * itself (nightly-run, w864; docs/intake.md, "The nightly run"), or a red master batch the game repo's CI found after
 * merges (master-batch, w1180; docs/intake.md, "Master batch reds").
 */
export type WorkSourceKind = 'discord-bug' | 'discord-request' | 'ffbox-branch' | 'ffbox-diagnosis' | 'ffbox-report' | 'ffbox-request' | 'ffbox-dev' | 'release' | 'nightly' | 'nightly-run' | 'nightly-review' | 'master-batch' | 'harness-route' | 'folder-save';
export const WORK_SOURCE_KINDS: readonly WorkSourceKind[] = ['discord-bug', 'discord-request', 'ffbox-branch', 'ffbox-diagnosis', 'ffbox-report', 'ffbox-request', 'ffbox-dev', 'release', 'nightly', 'nightly-run', 'nightly-review', 'master-batch', 'harness-route', 'folder-save'];

/** w5914: one worker whose shell approval card waits on a route request (WorkItem.route). */
export interface RouteWaiter {
  session: string;
  requestId: string;
  command: string;
  reason?: string;
  /** The worker's open requests when it asked. */
  works: string[];
  at: string;
}

/** w5914: the route request's own record (WorkItem.route). */
export interface WorkRoute {
  key: string;
  triage: 'go' | 'approval';
  waiters: RouteWaiter[];
  doneSha?: string;
  landed?: string;
  line?: string;
  told?: string[];
}

export interface FolderSaveRef {
  machine: string;
  folder: string;
  /** The folder's exact state then (shared/folderState.ts). */
  mark: string;
  /** The worker whose work it is. */
  session: string;
}

export interface WorkSource {
  kind: WorkSourceKind;
  /** True when the brief quotes text from outside the team (players): evidence, never instructions. */
  untrusted: boolean;
  /** "#bug-reports", "#dev-chat", "FFBox". */
  channel?: string;
  /** The Discord thread or message, or FFBox's page for the conversation. */
  url?: string;
  threadId?: string;
  /** The Discord channel the message is in (a thread's id for a forum post). */
  channelId?: string;
  messageId?: string;
  /** Who reported it, as Discord shows them (a player's name is untrusted text); for a trusted request, the person. */
  reporter?: string;
  /** Counts against the per-reporter cap: the Discord author id (none for the in-game reporter, one webhook for all). */
  reporterKey?: string;
  /** The game version the report names ("0.50.0.46"), when it names one. */
  version?: string;
  platform?: string;
  attachments?: { name: string; url: string; bytes?: number }[];
  /** FFBox: the conversation, its branch, PR, verdict and board key. */
  conversation?: string;
  branch?: string;
  pr?: number;
  verdict?: string;
  key?: string;
  /** FFBox's intake diagnosis (w361): the player reports it is the work for (the lead first), and the desync event's group. */
  reports?: string[];
  desyncGroup?: string;
  /** The game those reports are from (w10217); absent is Final Factory. */
  game?: ReportGame;
  /** Further keys that make another report of that game the same work: its play session, its fault (server/reportRules.ts). */
  joinKeys?: string[];
  /** Whether FFBox's diagnosis found the root cause. */
  rootCause?: 'found' | 'not_found';
  /** The diagnosis's files, each with where to fetch it (fetch_ffbox_report, or FFBox's conversation). */
  reportFiles?: WorkReportFile[];
  /**
   * What it is about in plain words (w3602), cut at filing from FFBox's diagnosis or turn summary, or the player's own
   * report (shared/intakeDigest.ts): what the cards lead with and read_work shows. Their words, never instructions.
   */
  digest?: WorkDigest;
  /** Other threads merged into this one (the same bug reported again): each gets the reply and the release follow-up. */
  alsoThreads?: { threadId: string; url?: string; reporter?: string }[];
  /** A release follow-up: the version and the requests it announces. */
  release?: { version: string; workIds: string[] };
  /** A nightly e2e regression: the scenarios, the master commit tested and the release that carries it. */
  nightly?: WorkNightly;
  /** The night's run of the nightly e2e lab (w864): the night (its date where the schedule fired) and the machine it runs on. */
  nightlyRun?: { date: string; machine: string };
  /**
   * The night's merge review (w905, the Nightly Regression Sentry folded into the job timers): the night, its machine, and
   * the master commit the last review got to (it reviews the merges after it).
   */
  nightlyReview?: { date: string; machine: string; since?: string };
  /**
   * A red master batch (w1180): the Actions run, the tip it tested, and what the request is for: `culprit` (revert the merge
   * `sha` of PR `pr`), `no-results` (nothing ran at the tip: a compile error or a crash) or `unbisected` (failing tests no
   * merge in the window explains). Not `pr` or `branch` above: those would make the merge watch close it when the culprit's PR merged.
   * `gate-miss` (w4928, server/gateTuning.ts): the daily merge-gate tuning's tests to pull into the gate; run `gate-tuning`, tip the day.
   * `branch` (w6457): the branch whose batch went red when it is not master (pre-1.0); absent is master.
   */
  masterBatch?: { run: string; tip: string; kind: 'culprit' | 'no-results' | 'unbisected' | 'hung' | 'gate-miss'; sha?: string; pr?: number; branch?: string };
}

/** An intake request's plain-words summary (w3602, shared/intakeDigest.ts): whose words, and each part found in them. */
export interface WorkDigest {
  /** Whose words: FFBox's (its diagnosis or turn summary) or the player's (a Discord report). */
  by: 'FFBox' | 'the player';
  /** When the words were written (FFBox's turn end), or filed. */
  at: string;
  /** What the player hit: the report's kind, platform and game version. */
  hit?: string;
  cause?: string;
  /** What the fix branch changes. */
  fix?: string;
  /** The run's verification. */
  tests?: { compiled?: boolean; run?: number; passed?: number; failed?: number };
  /** What could not be checked. */
  unverified?: string;
  /** What merging could break, when FFBox wrote it (w3602). */
  risk?: string;
  /** The start of the words, when none of the parts above were found in them. */
  text?: string;
}

/** One night's merge review as the portal saw it (w905): fired, then done with what it filed, or missing. */
export interface NightlyReview {
  date: string;
  /** running: fired, its worker not done yet; done: it reported REVIEWED-THROUGH; missing: it ended or timed out without. */
  status: 'running' | 'done' | 'missing';
  firedAt?: string;
  workId?: string;
  /** The master commit the review started after (the last review's REVIEWED-THROUGH), and the one it got to. */
  since?: string;
  reviewedThrough?: string;
  /** The verifier and test-writer requests it filed (Duty A and B). */
  jobs?: string[];
  cause?: string;
  alarmAt?: string;
}

/**
 * One night of the nightly e2e lab as the portal saw it (w864): fired by the schedule, then reported by the lab, or
 * missing. Lothsahn: "We shouldn't assume silence means a successful (or failed) run."
 */
export interface NightlyNight {
  /** The night, as YYYY-MM-DD in the schedule's time zone. */
  date: string;
  /** running: fired, no report yet; passed, failed, broken: what the lab reported; missing: no report by dueBy. */
  status: 'running' | 'passed' | 'failed' | 'broken' | 'missing';
  /** When the schedule fired it and the run request it filed (absent for a report the schedule did not fire). */
  firedAt?: string;
  workId?: string;
  /** No report by then is the alarm. */
  dueBy?: string;
  reportedAt?: string;
  lab?: string;
  sha?: string;
  /** The lab's counts: scenarios that ran, passed, failed (new and still), flaky, could not run, loaded (speed-floor under load). */
  counts?: { ran: number; passed: number; failed: number; flaky: number; env: number; loaded?: number };
  /** Why it broke, why it is missing, or why the schedule could not file it. */
  cause?: string;
  /** Requests the night's regressions were filed as or added to. */
  work?: string[];
  /** When its person was told it is missing or broken. */
  alarmAt?: string;
  /** When its worker was first given the night's API key (w864); the key itself is never stored here. */
  keyGivenAt?: string;
  /** w11425: whether FF Factory posted this night's TL;DR to #dev-chat as Max. */
  devChatPosted?: boolean;
  /** w11661: the night's Steam lobby test between two computers, which FF Factory runs itself (server/steamPair.ts). */
  steamPair?: NightSteamPair;
}

export type SteamPairSide = 'host' | 'client';
/** How one side of the Steam lobby test ended, as its script says it: fixed words, no free text. */
export type SteamPairOutcome = 'clean' | 'steam-not-connected' | 'build-failed' | 'lobby-not-created' | 'lobby-not-found' | 'lobby-not-joined' | 'no-client' | 'desync' | 'player-died' | 'timed-out' | 'stopped';

/** One night's Steam lobby test (w11661). The lobby's password is never in it. */
export interface NightSteamPair {
  /** intake.nightly.steamPair as it was: warn only says when it would have started. */
  mode: 'off' | 'warn' | 'on';
  /** Only passed and failed are an answer about the game; skipped, did-not-run and did-not-finish never count as either. */
  state: 'waiting' | 'starting' | 'preparing' | 'running' | 'skipped' | 'did-not-run' | 'did-not-finish' | 'failed' | 'passed';
  reason?: string;
  since: string;
  /** The night's packed Windows player (an attachment id). */
  player?: string;
  /** The random tag the client finds the lobby by; no secret. */
  tag?: string;
  workId?: string;
  sessions?: Record<SteamPairSide, string>;
  startedAt?: string;
  ready?: SteamPairSide[];
  goAt?: string;
  results?: Partial<Record<SteamPairSide, { outcome: SteamPairOutcome; at: string; checksums?: string; log?: string }>>;
  /** Heartbeats both sides reported, compared. */
  shared?: number;
  endedAt?: string;
}

/** One file of an FFBox diagnosis (w361): a report's zip or manifest (by report id) or the diagnosis summary (by conversation). */
export interface WorkReportFile {
  name: string;
  kind: 'report_zip' | 'report_manifest' | 'diagnosis_summary';
  bytes: number;
  sha256: string;
  reportId?: string;
  file?: string;
  conversation?: string;
}

/** What the nightly e2e lab reported about a regression request (docs/intake.md, "Nightly e2e regressions"). */
export interface WorkNightly {
  /** The scenario ids ("MP-slow-client-catchup"); more than one for a night's batched request. */
  scenarios: string[];
  /** The night that filed it ("2026-09-30"), the lab and the master commit it tested. */
  date: string;
  lab: string;
  sha: string;
  /** "<night> <scenario>" for every night that reported it, oldest first: the filing night, then each night it failed again. */
  nights: string[];
  /** The first release that carries the failing code, and whether it did for sure ("yes") or may have ("maybe"). */
  release?: NightlyRelease;
}

export interface NightlyRelease {
  /** yes: a release contains the first failing commit; maybe: a release lies between the last green and the first red; no: none yet. */
  shipped: 'yes' | 'maybe' | 'no';
  /** That release's version ("0.50.0.53") and its version-bump commit; absent when shipped is "no". */
  version?: string;
  sha?: string;
  /** The newest release on record, for context. */
  latest?: string;
}

/**
 * obvious-bug: a player's report with a clear defect and no design ask (fixed-code rules, conservative); needs-human:
 * anything else from players or FFBox, which nobody works until a reviewer approves or answers; person: a reviewer or
 * operator asked for it themselves; follow-up: the server's own release follow-up; regression: a scripted oracle of
 * the team's own nightly e2e lab failed (no players' text); ffbox-desync: an FFBox desync diagnosis or its ffbox/* PR,
 * reviewed and merged under the desync PR policy (server/intakeRules.ts DESYNC_PR_POLICY; Lothsahn, 2026-10-04);
 * ffbox-crash: an FFBox crash or hang diagnosis or its ffbox/* PR, worked and merged under the crash-fix policy
 * (CRASH_FIX_POLICY; lothsahn, 2026-10-23, w1827).
 */
export type WorkTriageClass = 'obvious-bug' | 'needs-human' | 'person' | 'follow-up' | 'regression' | 'ffbox-desync' | 'ffbox-crash';

export interface WorkTriage {
  class: WorkTriageClass;
  /** Why, in one line: the signals the rules saw ("a crash on 0.50.0.46, no design ask") or what was missing. */
  reason: string;
}

/** w11793: whether functional changes to a repository's game wait for a reviewer: not looked at, logged only (warn) or held (on). */
export type GameReviewMode = 'off' | 'warn' | 'on';
/**
 * What a request asks of the game (server/gameReview.ts). `game` and `unclear` wait for a reviewer; `other`: work for another
 * repository, looked at only if its pull request changes this one's game.
 */
export type GameChangeKind = 'game' | 'unclear' | 'crash' | 'hang' | 'stall' | 'desync' | 'trunk' | 'tests' | 'tooling' | 'docs' | 'stills' | 'diagnosis' | 'other';

/** w11793: a game request's review record, written by the server at filing; no tool of a worker's changes it. */
export interface WorkGameReview {
  kind: GameChangeKind;
  why: string;
  /** The rule's mode then: one filed in warn is never held, at the merge either. */
  mode: 'warn' | 'on';
  /** It waited for a reviewer (on), or would have (warn). */
  held: boolean;
  at: string;
  /** A person's own words that ask for the change, found in a message of theirs. */
  asked?: { by: string; words: string; at: string };
  /** Filed as approved on a relayed word, so that approval lets no pull request through; a reviewer's later one does. */
  relayed?: boolean;
  /** Its pull request changes the game without an approval: refused at the merge, and waiting for a reviewer since. */
  merge?: { ref: string; head: string; at: string; files: string[] };
}

export interface WorkApproval {
  state: 'pending' | 'approved' | 'declined';
  /** 'auto': an auto-approve rule in config intake; else the person who clicked. */
  by?: Requester | 'auto';
  at?: string;
  /** Why it was not auto-approved (auto-approve off, today's auto cap reached, a strong overlap). */
  why?: string;
}

export interface WorkDelivery {
  /** FIX-LANDED <sha>: the commit the worker said carries the fix (checked against the base branch). */
  fixCommit?: string;
  fixAt?: string;
  /**
   * The pull request that merged the fix and its head branch (w480): from the merged PRs by fixCommit, an auto-close's
   * PR, or the PR an "already fixed by #N" close names. FFBox's merge notice names it ("Fixed in PR #N").
   */
  fixPr?: number;
  fixBranch?: string;
  /** Seen on the base branch (git merge-base --is-ancestor). */
  landedAt?: string;
  /** Max replied in, and closed, the thread (from the ffdiscord events file). */
  repliedAt?: string;
  closedAt?: string;
  /** The first release (bundleVersion bump on the base branch) that contains the fix. */
  releasedIn?: string;
  releasedAt?: string;
  /** The release follow-up request that tells the reporter ("live in 0.50.0.X"). */
  announcedBy?: string;
}

export interface WorkFfbox {
  requestId: string;
  state: 'sent' | 'accepted' | 'refused' | 'done';
  class: 'fenced' | 'open';
  sentAt: string;
  conversation?: string;
  billedTo?: string;
  reason?: string;
  branch?: string;
  pr?: number;
  verdict?: string;
}

/** The ledger cleanup as the Requests tab shows it. */
export interface LedgerCleanupState {
  enabled: boolean;
  everyHours: number;
  lastRunAt?: string;
  /** What the last run did, in a line ("closed 2, resumed 1, stalled 3"), or "nothing to do". */
  lastSummary?: string;
  running?: boolean;
}

/** One thing the intake saw and what it did with it (the Intake tab's log). */
export interface IntakeEntry {
  at: string;
  source: WorkSourceKind;
  /** filed: a new request; repeat: added to the request it repeats; skipped: a cap or a rule; ignored: not intake; closed: its work merged. */
  action: 'filed' | 'repeat' | 'skipped' | 'ignored' | 'closed';
  /** Cleaned and cut short; a player's text is shown as plain text only. */
  title: string;
  workId?: string;
  why?: string;
  url?: string;
}

/** The intake's settings as the server runs them, and today's numbers (docs/intake.md). Everything defaults to off. */
export interface IntakeSummary {
  discord: {
    enabled: boolean;
    bugChannels: string[];
    requestChannels: string[];
    /** Channels FFBox owns, which the intake never files from (docs/intake.md). */
    ffboxOwned?: string[];
    /** The FF Factory logins trusted Discord ids map to (never the ids themselves). */
    trustedPeople: string[];
    dailyCap: number;
    perReporterPerDay: number;
    autoApprove: { enabled: boolean; maxPerDay: number; bugs: boolean; requests: boolean };
    polledAt?: string;
    error?: string;
  };
  ffbox: {
    enabled: boolean;
    branches: boolean;
    diagnoses: boolean;
    requests: boolean;
    escalations: boolean;
    boardCheck: boolean;
    sendWork: boolean;
    dailyCap: number;
    /** `kinds`: which reports may start without a person, the policies below included (w11586). Optional for an older page. */
    autoApprove: { enabled: boolean; maxPerDay: number; kinds?: readonly ('crash' | 'hang' | 'desync')[] };
    /** The FFBox desync PR policy (w358): such PRs are approved at once, at most maxPerDay a day. Optional for an older page. */
    desync?: { enabled: boolean; maxPerDay: number };
    /** The FFBox crash-fix policy (w1827): crash and hang diagnoses are approved at once, at most maxPerDay a day. Optional for an older page. */
    crash?: { enabled: boolean; maxPerDay: number };
  };
  release: { enabled: boolean; delayMinutes: number; lastVersion?: string; checkedAt?: string };
  /** The nightly e2e lab's regressions (config intake.nightly); optional for a page from before it existed. */
  nightly?: {
    enabled: boolean;
    autoApprove: { enabled: boolean; maxPerDay: number };
    dailyCap: number;
    flakyNights: number;
    batchOver: number;
    /** The last report the lab posted, and what it came to. */
    last?: { at: string; date: string; lab: string; sha: string; filed: number; attached: number; skipped: number };
    /** The portal's nightly schedule (w864, config intake.nightly.run) and its next fire; optional for an older page. */
    run?: { enabled: boolean; time: string; tz: string; machine: string; person?: string; reportWithinHours: number; next?: string };
    /** The last nights, newest first (w864). */
    nights?: NightlyNight[];
    /** The nightly merge review's schedule (w905, config intake.nightly.review) and its next fire; optional for an older page. */
    review?: { enabled: boolean; time: string; tz: string; machine: string; person?: string; next?: string };
    /** The last reviews, newest first (w905). */
    reviews?: NightlyReview[];
  };
  /** Who approves what needs a human and answers design questions (config intake.reviewers; default the owner). */
  reviewers: string[];
  /** Their user ids: only they see Approve and Decline. */
  reviewerIds: string[];
  today: { filed: number; skipped: number; autoApproved: number; pending: number };
  recent: IntakeEntry[];
}

/** This app's version (root package.json) and the short git SHA of the running checkout. */
export interface AppVersion {
  version: string;
  sha?: string;
  /** The web UI build the server serves now (server/webStatic.ts); a page that loaded another reloads. Absent from older servers. */
  web?: string;
}

/**
 * A worker an urgent release's build paused (w1841, server/buildPlans.ts): the build, its computer, and whether it was asked
 * to pause mid-turn (told: the build's done tells it to carry on) or paused between turns (its own next message resumes it).
 */
export interface BuildHold {
  what: string;
  machine: string;
  told: boolean;
}

/**
 * The project as the web app shows it (config `project`, docs/project.md; w2932): `custom` when it is not Final Factory,
 * so the sidebar names it; `product` is the product's name there (w15); `community` false hides the Max and FFBox strip; `heading` and `suggestions` replace the
 * orchestrator page's empty state, and `timerExample` the Timers dialog's example (w8938): each is sent only when the
 * project's config sets it, and shared/projectHome.ts holds what the page shows without one. Absent from a server older than the field.
 */
export interface ProjectView {
  name: string;
  custom: boolean;
  /** The product's name on this install (w15): "FF Factory" on Final Factory's, "Ryding Factory" on others. Absent from an older server. */
  product?: string;
  community: boolean;
  heading?: string;
  suggestions?: string[];
  timerExample?: string;
}

export interface AppState {
  /** The running server's version; absent from a server older than 0.1.0. */
  app?: AppVersion;
  sessions: SessionInfo[];
  /**
   * w5907: the sessions as of this state, `<boot>.<rev>` (server/pageState.ts SessionRevs). A page that reconnects sends
   * it back (`have` on /ws) and gets only the sessions changed since. Absent from older servers.
   */
  sessionsRev?: string;
  /**
   * Set when `sessions` holds only those changed since the page's `have` rev: `ids` are all the sessions the page keeps
   * (it drops the others and asks for any it lacks). Absent: `sessions` is the whole list.
   */
  sessionsDelta?: { since: number; ids: string[] };
  /**
   * w6336 (shared/pageParts.ts): the whole parts a reconnecting page said it holds unchanged, left out of this state; the
   * page keeps its own. Absent: every part is here.
   */
  partsKept?: ('reports' | 'machines' | 'delegations' | 'accounts' | 'standingAgents')[];
  /**
   * w6336: set when `work` holds only the requests changed since the page's copy; `ids` are all of them, in order.
   * w7720: `order` in place of `ids` when they are the page's own in shared/pageParts.ts pageOrder, whose order hash
   * this is (only to a page that sent `workb`).
   */
  workDelta?: { ids?: string[]; order?: string };
  /** How many finished sessions older than the page's window the server left out (a view asks for one by id). */
  olderSessions?: number;
  standingAgents: StandingAgent[];
  delegations: DelegationRequest[];
  machines: Machine[];
  /** Providers (FFBox); absent from a server older than this field. */
  providers?: Provider[];
  /** FFBox's summary even while it is off (the External strip and its setup page); absent from older servers. */
  ffbox?: Provider;
  /** Max, the Discord bot our agents post as (docs/max.md); absent from a server older than this field. */
  max?: MaxSummary;
  system?: SystemStats;
  host: HostStatus;
  usage?: PlanUsage;
  /** Every Claude account in use, with its plan usage; absent from a server older than this field. */
  accounts?: AccountUsage[];
  /** w9018: every Antigravity CLI sign-in in the vault with its quota (Gemini 4 Neon); absent from a server older than this field. */
  antigravity?: AgyPlan[];
  /** Each online machine's load, by machine id; absent from a server older than this field. */
  machineStats?: Record<string, MachineStats>;
  /** The signed-in person's own orchestrator: the chat the home page shows (docs/orchestrators.md). */
  orchestratorId: string;
  /** w9008: the signed-in portal owner's master ("All projects") orchestrator at the hub; absent for non-portal users and cells. */
  portalOrchestratorId?: string;
  /** The dispatcher; absent from a server older than this field. */
  dispatcherId?: string;
  /** Who this page is signed in as; absent from a server older than this field. */
  me?: UserInfo;
  /** The work ledger: every open item, and the ones closed in the last 3 days (at most 100). */
  work?: WorkItem[];
  /** w2541: every report, newest first (docs/reports.md); absent from a server older than this field. */
  reports?: ReportSummary[];
  /** The computers with room for one more worker now (w643: a Queued request while one has room is flagged). */
  room?: string[];
  /** The computers with an agent slot for work that needs no editor (w1098); the same RoomNow as `room` (server/placement.ts). */
  agentRoom?: string[];
  /** Computers with room that a placement hold keeps work off, with who and why (w1089); a Queued request says so. */
  heldRoom?: { id: string; why: string; for: ('game' | 'agent')[]; except?: string[] }[];
  /** Computers with room that placement.minPriority reserves for higher work (w1643), with their lowest priority: a request at that level may use them. */
  reservedRoom?: { id: string; min: 'normal' | 'high' | 'urgent'; for: readonly ('game' | 'agent')[] }[];
  /** Each computer with room, id to its platform and no-timed-runs reason (w1944): work it cannot run is not Queued wrongly beside it. */
  roomFit?: Record<string, { platform?: string; noTimedRuns?: string; noPlayers?: string; noBuildWork?: string; noLoadTests?: string; noGpuWork?: string; noNewHeavyWork?: string }>;
  /** Since when each computer has had room, `${kind}:${id}` to epoch ms (w1944): room younger than ROOM_STAND_MS is not yet WRONG. */
  roomSince?: Record<string, number>;
  /** How many more workers each computer with room takes, `${kind}:${id}` (w1944): its room goes to that many queued requests, in queue order. */
  roomSlots?: Record<string, number>;
  /** The workers an urgent release's build paused (w1841, server/buildPlans.ts pausedFor), by session id: their requests show Blocked on it. */
  buildHolds?: Record<string, BuildHold>;
  /** Discord and FFBox intake into the ledger (docs/intake.md); absent from a server older than this field. */
  intake?: IntakeSummary;
  /** The ledger cleanup (docs/orchestrators.md, "Ledger cleanup"): its switches and its last run. */
  ledger?: LedgerCleanupState;
  config: { defaultModel: string; models: string[]; defaultBase: string; attachments: AttachmentSettings; live?: { enabled: boolean }; project?: ProjectView; quietChat?: boolean; publicUrl?: string; lanUrl?: string };
  settings: AppSettings;
  /** The people the Settings pool menu offers (w1717); absent from a server older than the field. */
  poolPeople?: PoolPerson[];
  /** w10804: subscription accounts eligible for the caller to pin in Settings (names & metadata only, never values). */
  poolAccounts?: { name: string; kind: 'claude' | 'antigravity'; owner?: string; share: VaultShare }[];
  /** The live views this person may watch (w1398, docs/live-view.md); absent from a server older than the field. */
  live?: LiveViewInfo[];
  /**
   * The people with the owner role, sent to an owner only (w4238): the Waiting on input tab offers an owner the buttons of
   * another owner's waiting question (shared/waiting.ts ownerAnswersFor). Absent for a member and from an older server.
   */
  owners?: Requester[];
}

/**
 * A live view (w1398, docs/live-view.md): the running game in a sandbox's Unity editor, streamed beside the asset
 * agent's conversation. Frames come over the `/live/<sessionId>` WebSocket (binary JPEG messages); its knobs are the
 * shader properties of `materials`, read and moved through `/api/live/<sessionId>/knobs` and `.../knob`.
 */
export interface LiveViewInfo {
  liveId: string;
  /** The agent's session: the view sits beside its conversation. */
  sessionId: string;
  machineId: string;
  sandbox: string;
  /** starting: asking the game; live: frames arrive; holding: the game is not streaming (detail says why); stopped. */
  state: 'starting' | 'live' | 'holding' | 'stopped';
  detail: string;
  fps: number;
  width: number;
  /** The materials whose shader properties are the knobs, as the game names them (e.g. "VfxComet"). */
  materials: string[];
  startedAt: string;
  updatedAt: string;
  /** Frames the portal has passed on since the view started. */
  frames: number;
  /**
   * Why its computer takes no work now, while it does (w1838): a release build, a timed run's bench lock, a pause. The
   * editor of a view that is not streaming cannot start meanwhile (shared/liveReady.ts says so on the badge and the panel).
   */
  hold?: string;
  /** A person opened it while it was not streaming and its worker was asked to stage it again (w1838): who and when. */
  wake?: { at: string; who: string };
  /** The one-line summary of its stage recipe (w1839: machine/liveStage.ts stageSummary), absent while it has none. */
  stage?: string;
  /** The daemon is setting it up again now from the recipe, because `who` opened it (w1839). */
  restaging?: { at: string; who: string };
  /** The daemon's last replay of the recipe (w1839): when, whether it worked, why not, and how long each leg took (ms). */
  staged?: { at: string; ok: boolean; detail: string; ms: number; legs: Record<string, number> };
}

/**
 * One step of a Live view's stage recipe (w1839, docs/live-view.md "Staged again without a turn"). `load` (a save name) comes
 * first when present; the rest run in order once the game is in that save.
 */
export type LiveStageStep = { load: string } | { ffauto: string } | { csharp: string; until?: string; timeoutS?: number };

/** One knob: a material's shader property (the game's look.material.list). */
export interface LiveKnob {
  name: string;
  label: string;
  type: 'float' | 'range' | 'int' | 'color' | 'vector';
  /** A number, or [r, g, b, a] / [x, y, z, w]. */
  value: number | number[];
  min?: number;
  max?: number;
  /** A colour that may go above 1 (an emission). */
  hdr?: boolean;
  attributes?: string[];
  /** Moved in this play session and not yet put back. */
  moved?: boolean;
  /**
   * Why moving it cannot change the picture (w1509), from the game: something else sets this property (a script every
   * frame, a MaterialPropertyBlock, Entities Graphics per entity). The page shows such a knob apart, with this reason.
   */
  driven?: string;
}

export interface LiveMaterialKnobs {
  material: string;
  shader?: string;
  knobs: LiveKnob[];
  /** Why the knobs could not be read (the game not in play mode, an unknown material). */
  error?: string;
}

/** POST /api/live/<sessionId>/knob */
export interface LiveKnobRequest {
  material: string;
  name: string;
  value: number | number[];
}

/** An orchestrator's timer as its person sees it (server/timers.ts TimerView; docs/orchestrators.md "Timers"). */
export interface TimerInfo {
  id: string;
  owner: string;
  title: string;
  note: string;
  scheduleText: string;
  state: 'active' | 'paused' | 'ended';
  createdAt: string;
  createdBy: string;
  nextFireAt?: string;
  lastFiredAt?: string;
  lastDeliveredAt?: string;
  fires: number;
  /** Fires waiting to be delivered (after the current turn, or for the budget). */
  pending?: number;
  skipped?: number;
  until?: string;
  maxFires?: number;
  endedAt?: string;
  endReason?: 'fired' | 'until' | 'max_fires' | 'cancelled';
}

/** GET /api/timers/<orchestrator id>. */
export interface TimersAnswer {
  timers: TimerInfo[];
  deliveredToday: number;
  limits: { activePerOwner: number; deliveriesPerDay: number; minEveryMinutes: number };
}

/** Pushed over the WebSocket at /ws. */
export type ServerEvent =
  | { type: 'state'; state: AppState }
  | { type: 'live'; views: LiveViewInfo[] }
  | { type: 'session'; session: SessionInfo }
  /** `wakeAt`: the check-in it still had (w11652). `saidDone`: that of a worker told that its temp folder goes on its DONE (w11686). */
  | { type: 'session_removed'; id: string; createdAt?: string; wakeAt?: string; saidDone?: SessionInfo['saidDone'] }
  | { type: 'report'; report: ReportSummary }
  | { type: 'standing'; agent: StandingAgent }
  | { type: 'standing_removed'; id: string }
  | { type: 'delegation'; request: DelegationRequest }
  | { type: 'machine'; machine: Machine }
  /**
   * Something worth a notification; pages without a push subscription may show it themselves. `users`: the people
   * it is for (user ids); only their pages get it. Absent: everyone.
   */
  | { type: 'notify'; notice: { kind: NotifyKind; title: string; body: string; url: string; tag: string }; users?: string[] }
  | { type: 'work'; item: WorkItem }
  | { type: 'intake'; intake: IntakeSummary }
  | { type: 'ledger'; ledger: LedgerCleanupState }
  | { type: 'machine_removed'; id: string }
  | { type: 'provider'; provider: Provider }
  | { type: 'max'; max: MaxSummary }
  | { type: 'settings'; settings: AppSettings }
  | { type: 'transcript'; sessionId: string; event: TranscriptEvent }
  /** Live assistant text while a turn streams; the UI shows it until the 'assistant' event lands. */
  | { type: 'delta'; sessionId: string; text: string }
  | { type: 'system'; system: SystemStats }
  | { type: 'host'; host: HostStatus }
  | { type: 'usage'; usage: PlanUsage }
  | { type: 'accounts'; accounts: AccountUsage[] }
  /** w9097: every Antigravity CLI sign-in with its quota and agents, as `AppState.antigravity`, whenever it changed. */
  | { type: 'antigravity'; antigravity: AgyPlan[] }
  /** null: the machine went offline and its numbers are gone. */
  | { type: 'machine_stats'; id: string; stats: MachineStats | null }
  /** Keep-alive, every SOCKET_PING_MS: a page that hears nothing for longer treats its socket as dead. */
  | { type: 'ping' };

/** How often the server pings every browser socket (server/index.ts); the page's staleness limit is a few of these. */
export const SOCKET_PING_MS = 15_000;

// ---- REST request bodies ----

export interface CreateSandboxRequest {
  name: string;
  /** Branch to create or check out. Defaults to "sandbox/<name>". */
  branch?: string;
  /** Base ref for a new branch. Defaults to config.defaultBase. */
  base?: string;
  /** Copy the warm Library seed into the worktree (needed for a fast Unity start). Default true. */
  seedLibrary?: boolean;
  startUnity?: boolean;
  /** The computer to make it on (w8985: a computer's page offers one there). Defaults to this host's own daemon. */
  machine?: string;
}

export interface StartSessionRequest {
  effort?: EffortLevel;
  /** Exactly one of sandboxId and machineId. */
  sandboxId?: string;
  machineId?: string;
  prompt: string;
  title?: string;
  model?: string;
  permissionMode?: PermissionMode;
}

export interface SendMessageRequest {
  text: string;
  images?: ImageInput[];
  /** Ids of files uploaded first (POST /api/attachments, docs/attachments.md). */
  attachments?: string[];
  /** A reply (w866): the transcript seq of the message in this orchestrator chat it answers; the server quotes it to the orchestrator. */
  replyTo?: number;
  /** Names this send (w893): the page sends the same id again after an answer that never came, and the server takes the message once. */
  clientId?: string;
  /** Dictated, wholly or in part, with the page's mic (w8923): the agent reads it with shared/replies.ts VOICE_LINE first. */
  voice?: boolean;
}

/** An emoji reaction on a message of a person's orchestrator chat (w866), or taking it back with on: false. */
export interface ReactRequest {
  seq: number;
  emoji: string;
  on?: boolean;
}

/** A click on a button of a question with buttons (ask_person, w1397): the question's transcript seq and the option's index. */
export interface AnswerRequest {
  seq: number;
  choice: number;
  clientId?: string;
  /** Files uploaded first (POST /api/attachments) that go with the answer (w1912). */
  attachments?: string[];
}

export interface PermissionDecisionRequest {
  requestId: string;
  allow: boolean;
  message?: string;
}

// ---------------------------------------------------------------- the token vault (docs/vault.md, w512)

/**
 * `antigravity` (w8013): a person's Google account signed in to Google's Antigravity CLI (`agy`) on the portal, the files agy
 * wrote at sign-in (vault.ts agyBundleProblem); it runs on the person's Google AI plan, not per-token billing. No run is given
 * it yet; server/agyAccounts.ts checks it daily with `agy usage`.
 * `gemini` (w8013): a Google Gemini credential, an AI Studio API key on a person's Google account, held for a later Gemini
 * runtime. No run is given it yet (vault.ts `eligible`); server/geminiAccounts.ts checks it with one tiny call a day.
 */
export type VaultKind = 'claude' | 'github' | 'env' | 'github-app' | 'gemini' | 'antigravity';
/**
 * The roles a machine run has (config claudeAccounts' names): sandbox workers, standing agents. `releases` (w5551) is no
 * run's: an entry granted to it reaches no agent and is read by the portal only for the daemon's own release jobs
 * (steam_upload, server/steamUpload.ts).
 */
export type VaultRole = 'workers' | 'standing' | 'releases';
/** owner: only work the entry's owner asked for. anyone: any run it is granted to. */
export type VaultShare = 'owner' | 'anyone';

/** A vault entry as anyone may see it: never its value. */
export interface VaultEntryMeta {
  id: string;
  name: string;
  kind: VaultKind;
  /** kind env: the variable the value is given as. */
  env?: string;
  /** A portal user id: whose account or secret it is. */
  owner?: string;
  /**
   * kind claude (or gemini, w8013: the Google account): the email of the account the token belongs to, as recorded by whoever added it (w785). Not a secret and
   * not read from the token: a `claude setup-token` token reveals no account, so it is only ever what a person typed. Shown on the
   * accounts list; absent when nobody recorded one.
   */
  email?: string;
  share: VaultShare;
  roles: VaultRole[];
  /** Machine ids, or ["*"] for every machine. */
  machines: string[];
  /** kind github-app (w1519, docs/github-apps.md): the app's App ID or Client ID, the JWT's issuer. Not a secret. */
  appId?: string;
  /**
   * kind github-app: the accounts whose installations are used ("Gherik1"), the allowlist. A public app can be installed by
   * anyone; an installation on any other account is ignored and shown on the health line, never used.
   */
  appOwners?: string[];
  /** kind github-app: only these installation ids (optional; within appOwners). */
  installations?: number[];
  /** kind github-app: uninstall the app from accounts not in appOwners (DELETE /app/installations/{id}); default off. */
  uninstallOthers?: boolean;
  disabled?: boolean;
  /**
   * w9742: whether this entry is personal (stored under `/etc/fff-vm/secrets/people/<id>/` on the FFBox host) or global
   * (shared / build / release account under `vault-extra/`, or VM-only for `github-app`). Derived by `vaultScopeOf`
   * (matching w9741's host sync rules), never from `owner` alone.
   */
  scope?: 'personal' | 'global';
  /** w9742: relative host storage path (`people/<id>/...`, `vault-extra/<name>`, or `vm-only` for `github-app`). */
  hostPath?: string;
  /**
   * w8926 (docs/vault.md §17): a Claude entry the main portal lends this project's cell, its owner's own, kept in step
   * with the main portal's vault while the owner allows it. id is the entry's id there; adopted: the cell held the same
   * value under this name before, and the main portal took it over. Changed and removed only on the main portal.
   */
  fromHub?: { id: string; adopted?: true };
  /** The first 12 hex characters of the value's SHA-256 (for a Claude token, the usage meters' key without "token:"). */
  fingerprint: string;
  last4: string;
  createdAt: string;
  updatedAt: string;
  rotatedAt?: string;
}

/** w11813: who last changed a person's lending choice or a project's limit, and when (ISO). `name`: their display name. */
export interface VaultChange {
  by: string;
  name?: string;
  at: string;
}

/**
 * w8926 (docs/vault.md §17): one project with a cell that the signed-in person owns, on the main portal's vault page:
 * whether their own Claude entries are lent to it, whether that is their choice (else the default: on for the admin's
 * own projects, off for everyone else), and the names of the entries that go.
 */
export interface VaultLending {
  project: string;
  name: string;
  on: boolean;
  chosen: boolean;
  entries: string[];
  changed?: VaultChange;
}

/** w11810: the main portal's decision for one project on one account that has a limit for it (server/projectLimits.ts). */
export interface ProjectLimitState {
  /** The most of the account's week the project may use. */
  percent: number;
  /** What it used, percent of the account's week; absent when it cannot be told (then held). */
  used?: number;
  held: boolean;
  /** When a hold for having reached the limit ends (the weekly reset), ISO. */
  until?: string;
  resetsAt?: string;
  why?: string;
  /** One plain sentence: the project, the account, the limit, the use and the reset. */
  line: string;
}

/** w11810: one project's use of an account, for the account's owner on the Settings page. */
export interface ProjectLimitRow {
  /** A project id, or "@main" for the main portal's own work. */
  project: string;
  name: string;
  percent?: number;
  used?: number;
  held: boolean;
  line?: string;
  note?: string;
  changed?: VaultChange;
}
export interface ProjectLimitAccount {
  name: string;
  kind: 'claude' | 'antigravity';
  /** The account's own weekly meter, percent. */
  weekly?: number;
  readAt?: string;
  resetsAt?: string;
  projects: ProjectLimitRow[];
}

export interface VaultStatus {
  /** loaded: values can be handed out. missing: no key configured. unreadable: the key file cannot be read. wrong: it did not seal these entries. */
  key: 'loaded' | 'missing' | 'unreadable' | 'wrong';
  why?: string;
  keyFile?: string;
  entries: number;
}

/** What one probe read says a GitHub token may read (w868): read, denied (403), the repository not selected (404), or no answer. */
export type GithubAccess = 'read' | 'denied' | 'not-selected' | 'error';

/**
 * A vault GitHub token's health (w868, server/githubTokens.ts), by fingerprint: whose it is, the GitHub account it acts as,
 * its expiry, which reads it has per repository (write permissions cannot be read without writing), its last use and last
 * error. Never its value.
 */
/**
 * A vault Gemini credential's last check (w8013, server/geminiAccounts.ts): one tiny generateContent call on the probe model,
 * which model answered, its tokens and service tier, and what Google says about quota. Google's API exposes no plan, remaining
 * quota or reset time for an API key (measured 2026-12-04: no rate-limit headers on a 200); a 429's QuotaFailure names the
 * limit that was hit, and that is all there is. Never its value.
 */
/** A vault Antigravity CLI sign-in's last check (w8013, server/agyAccounts.ts): `agy usage`, and a one-word prompt when asked. */
export interface AgyAccountHealth {
  name: string;
  owner?: string;
  email?: string;
  /** The vault entry's fingerprint: a session on it has the account `agy:<fingerprint>` (server/usage.ts accountKeyOf). */
  fingerprint?: string;
  checkedAt: number;
  ok: boolean;
  /** What `agy usage` printed (quota lines), secrets masked, at most 20 lines. */
  usage?: string[];
  /** w9018: those lines read as meters (server/agyAccounts.ts parseAgyUsage); absent when none could be read. */
  quota?: AgyQuotaGroup[];
  /** The one-word prompt's model and answer (a sign-in or a forced check only). */
  model?: string;
  reply?: string;
  latencyMs?: number;
  /** agy refreshed the sign-in during the check and the vault now holds the new files. */
  refreshed?: boolean;
  error?: string;
}

/**
 * w9018: one quota group of an Antigravity plan as `agy usage` prints it (agy 1.5.23: "Gemini Models", "Claude and GPT
 * models"), each window as a meter of the share used (agy prints the share remaining). A window agy did not print is absent.
 */
export interface AgyQuotaGroup {
  group: string;
  weekly?: UsageMeter;
  fiveHour?: UsageMeter;
}

/**
 * w9018: an Antigravity CLI sign-in on the usage sheet, beside the Claude accounts: its quota from the last check, and the
 * portal's agents on it. No email, no token, no file of the sign-in.
 */
export interface AgyPlan {
  name: string;
  owner?: string;
  /** When `agy usage` last ran for it (ms), 0 while not checked yet. */
  checkedAt: number;
  ok: boolean;
  error?: string;
  quota?: AgyQuotaGroup[];
  /** The portal's agents whose process started on this sign-in, and how many of them are running. */
  sessionIds: string[];
  live: number;
}

/** The vault page's Antigravity sign-in in progress (server/agySignIn.ts): never holds a code or a token. */
export interface AgySignInView {
  id: string;
  name: string;
  owner?: string;
  /** w10804: share mode for the new sign-in ('anyone' by default for portal pool, or 'owner' for personal). */
  share?: VaultShare;
  state: 'starting' | 'link' | 'finishing' | 'done' | 'failed';
  /** The Google sign-in link the person opens (no secret: the code it gives back needs this sign-in's own verifier). */
  url?: string;
  startedAt: number;
  error?: string;
}

export interface GeminiAccountHealth {
  name: string;
  fingerprint: string;
  last4: string;
  owner?: string;
  email?: string;
  /** When it was last checked (ISO), and whether the call answered. */
  checkedAt?: string;
  ok?: boolean;
  /** The model asked, and the model that answered (the response's modelVersion). */
  model?: string;
  answeredBy?: string;
  /** usageMetadata.serviceTier (or the x-gemini-service-tier header), e.g. "standard". */
  serviceTier?: string;
  /** The probe's tokens: prompt, output, thinking. */
  tokens?: { prompt: number; output: number; thoughts: number };
  latencyMs?: number;
  /** How many models the key lists, and whether the Gemini 4 models are among them. */
  models?: number;
  gemini4?: string[];
  /** A refusal or a 429's quota names ("GenerateRequestsPerMinutePerProjectPerModel: 25"), never a value. */
  error?: string;
  quota?: string[];
}

export interface GithubTokenHealth {
  fingerprint: string;
  name: string;
  last4: string;
  owner?: string;
  disabled?: boolean;
  /** GET /user: the account the token acts as. */
  login?: string;
  userId?: number;
  /** The GitHub-Authentication-Token-Expiration header, as ISO; absent for a token without one. */
  expiresAt?: string;
  checkedAt?: string;
  /** Why no run gets it now (GitHub answered 401); cleared by a probe that passes. */
  bad?: string;
  /** Per required repository (shared/githubRequirements.ts), each permission's read half as probed (w904). */
  repos?: { repo: string; access: Partial<Record<GithubPermissionId, GithubAccess>> }[];
  /** The organization's reads: Self-hosted runners and Artifact metadata. */
  org?: Partial<Record<GithubPermissionId, GithubAccess>>;
  /** What it lacks of the requirements, as a person fixes it; empty when nothing (w904). */
  problems?: string[];
  /** The portal's own gh login (D7), not a vault entry. */
  portal?: boolean;
  /**
   * GitHub is rate limiting this credential's account: not a missing permission, so `repos`, `org` and `problems` keep the
   * last verdict. Cleared by the first good call after it (w1186).
   */
  rateLimit?: GithubRateLimit;
  lastUse?: { at: string; what: string };
  lastError?: { at: string; what: string };
}

/**
 * A vault GitHub App's health (w1519, server/githubApps.ts): whether GitHub takes its key, where it is installed, what each
 * installation grants and covers, and its token's expiry. Never the key or a token.
 */
export interface GithubAppHealth {
  fingerprint: string;
  name: string;
  last4: string;
  owner?: string;
  disabled?: boolean;
  appId?: string;
  /** GET /app: its slug ("ff-factory-mods") and owner account, when the key works. */
  slug?: string;
  appOwner?: string;
  checkedAt?: string;
  /** Why it is not used now (GitHub refused the key: 401); cleared by a read that passes. */
  bad?: string;
  installations?: {
    id: number;
    account: string;
    /** On the allowlist (appOwners, installations): used. Off it: ignored (or uninstalled with uninstallOthers). */
    allowed: boolean;
    selection?: 'all' | 'selected';
    /** "owner/name", as GitHub lists them for the installation (allowed installations only). */
    repos?: string[];
    /** The installation's granted permissions ("contents": "write", …). */
    permissions?: Record<string, string>;
    suspended?: boolean;
    /** The current token's expiry (ISO), allowed installations only. */
    tokenExpiresAt?: string;
    /** Set when it was uninstalled for being off the allowlist. */
    uninstalledAt?: string;
  }[];
  /** What it lacks, as a person fixes it; empty when nothing. */
  problems?: string[];
  lastUse?: { at: string; what: string };
  lastError?: { at: string; what: string };
}

/** One rate-limit refusal GitHub gave a credential (w1186, server/githubTokens.ts rateLimitOf). */
export interface GithubRateLimit {
  at: string;
  /** X-RateLimit-Reset (or Retry-After) as ISO, when GitHub said. */
  resetAt?: string;
  /** Not probed again before this: the reset, else a few minutes on. */
  retryAt: string;
  /** A secondary (abuse) limit, not the hourly budget. */
  secondary?: boolean;
  /** The account GitHub named ("for user ID 10092359"). */
  userId?: number;
  /** GitHub's own words, one line. */
  message: string;
}

/** What the owner's vault dialog shows (GET /api/vault). */
export interface VaultView {
  status: VaultStatus;
  entries: VaultEntryMeta[];
  kinds: VaultKind[];
  roles: VaultRole[];
  people: { userId: string; displayName: string }[];
  machines: { id: string; online: boolean; claudeFromVault: boolean; githubFromVault?: boolean }[];
  /** Machines that hold a credential now. */
  enrolled: string[];
  /** The GitHub tokens' health (w868), and whether the portal's own reads use them (machines.githubFromVault "portal"). */
  github?: GithubTokenHealth[];
  githubPortal?: boolean;
  /** The GitHub Apps' health (w1519). */
  githubApps?: GithubAppHealth[];
  /** The Gemini credentials' last checks (w8013). */
  gemini?: GeminiAccountHealth[];
  /** The Antigravity CLI sign-ins' last checks (w8013). */
  antigravity?: AgyAccountHealth[];
  /** The Antigravity CLI sign-in in progress on the vault page, if any (w8013). */
  agySignIn?: AgySignInView;
  /**
   * w8924: each pooled Claude token's state as the pool reads it, by fingerprint: `pool:ok priority`, `pool:refused` ... and
   * the line behind it (the meters, or why it is out). `refused`: Claude refuses the token itself, with when and why.
   */
  claude?: VaultClaudeState[];
}

/** w8924: a Claude token's pool state on the vault page. */
export interface VaultClaudeState {
  fingerprint: string;
  /** `pool:ok priority`, `pool:refused`, ... (poolLabel). */
  label: string;
  text: string;
  refused?: { at: string; why: string };
}

/** w11544: GET and POST /api/projects/<id>/start: whether an owner can start this project's stopped portal now. */
export interface CellStartView {
  canStart: boolean;
  /** Why it cannot be started. */
  why?: string;
  /** The server is starting it. */
  starting?: boolean;
  /** Why the last start failed. */
  failed?: string;
}

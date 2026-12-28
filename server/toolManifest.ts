// Every MCP tool FF Factory gives an agent, in one place (w1163, docs/tool-manifest.md): its group, which kinds of
// agent have it, and for which of them it is loaded in every call. Everything else is deferred: Claude Code lists its
// name and loads its schema with ToolSearch, one tool (`select:<name>`) or a whole group (`group_<group>`, its search
// hint). The server builds each kind's tool list from here (server/belts.ts, Agents.machineSandboxSpec,
// StandingAgents.spec), and server/toolManifest.test.ts fails on a tool missing here or loaded in every call by accident.

/**
 * The kinds of agent, by the tools they are given. dispatcher, personal (a person's own orchestrator) and ops (the
 * orchestration worker) run in the portal; remote is a person's own Claude Code on /mcp (server/mcp.ts); worker is a
 * worker in a machine sandbox (its `machine` server, server/launch.ts CATALOG); standing is a standing agent.
 */
export const AGENT_KINDS = ['dispatcher', 'personal', 'remote', 'ops', 'worker', 'standing'] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

/** The groups, each with what it is for (the brief names them; ToolSearch `group_<name>` loads one). */
export const TOOL_GROUPS = {
  core: 'your own conversation, rules and people',
  ledger: 'the work ledger',
  workers: 'workers: start, message, stop, read',
  sandboxes: 'sandboxes, branches, Unity editors',
  machines: 'computers, their daemons, clean-up, the portal',
  timers: 'check-ins, timers, waits',
  ffbox: 'FFBox, Discord bug threads, players\' reports',
  max: 'Max on Discord',
  spend: 'what work costs',
  admin: 'the portal\'s settings and updates',
  standing: 'standing agents and their delegations',
  review: 'review files and attachments',
  chat: 'a person\'s own orchestrator, from their Claude Code',
} as const;
export type ToolGroup = keyof typeof TOOL_GROUPS;

export interface ToolEntry {
  group: ToolGroup;
  /** The kinds that have it. */
  kinds: readonly AgentKind[];
  /**
   * The kinds that carry it in every call. Only the most used, by measurement (docs/tool-manifest.md "Why these"), and
   * every tool of a kind whose process has no ToolSearch (ops, standing): Claude Code sends all of those in full anyway.
   */
  always?: readonly AgentKind[];
  /** Kept so an old agent gets an answer; listed for no kind. */
  retired?: true;
}

const D = 'dispatcher', P = 'personal', R = 'remote', O = 'ops', W = 'worker', S = 'standing';

export const TOOL_MANIFEST = {
  // core
  read_rules: { group: 'core', kinds: [D, P, R, W], always: [D, P] },
  compact_conversation: { group: 'core', kinds: [D, P] },
  delete_memory: { group: 'core', kinds: [D, P] },
  restore_memory: { group: 'core', kinds: [D, P] },
  ask_person: { group: 'core', kinds: [P], always: [P] },
  other_chat_asks: { group: 'core', kinds: [P] },
  close_question: { group: 'core', kinds: [P] },
  review_card: { group: 'core', kinds: [P] },
  message_person: { group: 'core', kinds: [P], always: [P] },
  // ledger
  list_work: { group: 'ledger', kinds: [D, P, R], always: [D, P] },
  request_work: { group: 'ledger', kinds: [P], always: [P] },
  file_follow_ups: { group: 'ledger', kinds: [P] },
  record_decline: { group: 'ledger', kinds: [P] },
  update_work: { group: 'ledger', kinds: [P], always: [P] },
  decide_work: { group: 'ledger', kinds: [D], always: [D] },
  // w11771: groups of small requests.
  group_work: { group: 'ledger', kinds: [D] },
  conditional_decisions: { group: 'ledger', kinds: [P] },
  grant_bench_turn: { group: 'ledger', kinds: [P] },
  clear_crash_hold: { group: 'ledger', kinds: [P] },
  // w7945: a repo-wide CI hold, set by a person's orchestrator or by the dispatcher for a person it names.
  ci_hold: { group: 'ledger', kinds: [D, P] },
  // w3730: a person stops a worker's bench ticket, as the dashboard's Stop button does.
  stop_bench_ticket: { group: 'machines', kinds: [P] },
  read_work: { group: 'ledger', kinds: [W] },
  spend_export: { group: 'ledger', kinds: [W] },
  // w4531: wall time of the last finished requests (ledger and transcript grants)
  work_timing: { group: 'ledger', kinds: [W] },
  // reports (w2541, docs/reports.md)
  file_report: { group: 'ledger', kinds: [W] },
  list_reports: { group: 'ledger', kinds: [D, P, R, W] },
  read_report: { group: 'ledger', kinds: [D, P, R, W] },
  // w4922: the per-test history (docs/test-history.md), read-only
  test_history: { group: 'ledger', kinds: [D, P, R, W] },
  // workers
  start_agent: { group: 'workers', kinds: [D, R], always: [D] },
  message_agent: { group: 'workers', kinds: [D, P, R], always: [D, P] },
  set_agent_title: { group: 'workers', kinds: [D, R] },
  interrupt_agent: { group: 'workers', kinds: [D, R], always: [D] },
  stop_agent: { group: 'workers', kinds: [D, R], always: [D] },
  // w4497, w4528: every worker has them too, refused only on a request quoting players' text (Agents.transcriptAccessOf).
  agent_transcript: { group: 'workers', kinds: [D, P, R, W], always: [D, P] },
  search_transcripts: { group: 'workers', kinds: [D, P, R, W], always: [D, P] },
  // sandboxes
  list_sandboxes: { group: 'sandboxes', kinds: [D, P, R, O], always: [D, O] },
  create_sandbox: { group: 'sandboxes', kinds: [D, R] },
  delete_sandbox: { group: 'sandboxes', kinds: [D, R] },
  rename_sandbox: { group: 'sandboxes', kinds: [D, R] },
  list_branches: { group: 'sandboxes', kinds: [D, P, R] },
  switch_branch: { group: 'sandboxes', kinds: [D, R, W], always: [D] },
  unity: { group: 'sandboxes', kinds: [D, R, W], always: [D] },
  live_view: { group: 'sandboxes', kinds: [W] },
  build_plan: { group: 'machines', kinds: [D, W] },
  // machines
  list_machines: { group: 'machines', kinds: [D, P, R, O], always: [D, P, O] },
  system_status: { group: 'machines', kinds: [D, P, R, O], always: [D, P, O] },
  // w8737: an owner's orchestrator clears a token-out mark (w1745) after a plan limit reset
  clear_token_mark: { group: 'machines', kinds: [P] },
  add_machine: { group: 'machines', kinds: [D, R] },
  set_machine_label: { group: 'machines', kinds: [D, R] },
  do_not_resume: { group: 'workers', kinds: [D, P] },
  hold_machine: { group: 'machines', kinds: [D] },
  machine_settings: { group: 'machines', kinds: [D, P] },
  ci_runners: { group: 'machines', kinds: [D, P] },
  machine_daemon: { group: 'machines', kinds: [D, R] },
  convert_machine: { group: 'machines', kinds: [D, R] },
  relocate_machines: { group: 'machines', kinds: [D, R] },
  // w5929: a worker on a disk clean-up request runs it on its own machine only (Agents.workerCleanup).
  machine_cleanup: { group: 'machines', kinds: [D, R, W] },
  // w8518: a worker on a Windows install has its own daemon run prompt-rules --remove-gone (Agents.workerRemoveGone).
  firewall_remove_gone: { group: 'machines', kinds: [W] },
  cleanup_log: { group: 'machines', kinds: [D, R] },
  // w8091: read only, the daemon's kept disk breakdown.
  disk_usage: { group: 'machines', kinds: [D, P, R, O], always: [O] },
  remove_machine: { group: 'machines', kinds: [D, R] },
  host_recovery: { group: 'machines', kinds: [D, R] },
  ops_worker: { group: 'machines', kinds: [P] },
  // w11641: its GitHub reads and branch deletes, on the vault token of the job's person.
  ops_github: { group: 'machines', kinds: [O], always: [O] },
  // w11695: a person's orchestrator and the ops worker too, for a project cell's log and accounts.
  portal_logs: { group: 'machines', kinds: [P, O, W], always: [O] },
  timed_run: { group: 'machines', kinds: [W] },
  // w1969: where a timed leg runs, asked before an exclusive bench ticket.
  timed_place: { group: 'machines', kinds: [W] },
  // timers
  wake_me: { group: 'timers', kinds: [D, P, R, O, W], always: [D, P, O] },
  set_timer: { group: 'timers', kinds: [D, P, R, O], always: [O] },
  list_timers: { group: 'timers', kinds: [D, P, R, O], always: [O] },
  update_timer: { group: 'timers', kinds: [D, P, R, O], always: [O] },
  cancel_timer: { group: 'timers', kinds: [D, P, R, O], always: [O] },
  set_heartbeat: { group: 'timers', kinds: [P, R] },
  // w1717: whose Claude pool a person's work runs on (AppSettings.pool), like the Settings menu's.
  account_settings: { group: 'admin', kinds: [P, R] },
  set_pool: { group: 'admin', kinds: [P, R] },
  set_default_model: { group: 'admin', kinds: [P, R] },
  cancel_wake: { group: 'timers', kinds: [W] },
  blocked_on: { group: 'timers', kinds: [W] },
  // w1945: a check on several computers at once, and its legs talking to each other.
  request_pair: { group: 'timers', kinds: [W] },
  message_pair: { group: 'timers', kinds: [W] },
  // w11661: the two workers of the nightly Steam lobby test answer FF Factory, never each other.
  steam_test: { group: 'timers', kinds: [W] },
  // w2969: follow-up requests a worker wrote, handed to its requester's orchestrator to file.
  hand_up_requests: { group: 'ledger', kinds: [W] },
  waiting_on_person: { group: 'timers', kinds: [W] },
  // ffbox
  ffbox_activity: { group: 'ffbox', kinds: [D, P, R] },
  send_to_ffbox: { group: 'ffbox', kinds: [D] },
  reply_to_ffbox: { group: 'ffbox', kinds: [P] },
  fetch_ffbox_report: { group: 'ffbox', kinds: [W] },
  fetch_discord_thread_files: { group: 'ffbox', kinds: [W] },
  fetch_ffbox_history: { group: 'ffbox', kinds: [W] },
  list_ffbox_files: { group: 'ffbox', kinds: [W] },
  fetch_ffbox_symbols: { group: 'ffbox', kinds: [W] },
  file_ffbox_symbols: { group: 'ffbox', kinds: [W] },
  steam_upload: { group: 'ffbox', kinds: [W] },
  // max
  max_activity: { group: 'max', kinds: [D, P, R], always: [P] },
  post_as_max: { group: 'max', kinds: [W, P] },
  // w2670: closing bug threads as Max through FFBox, a person's orchestrator only.
  open_bug_threads: { group: 'max', kinds: [P] },
  close_bug_threads: { group: 'max', kinds: [P] },
  // spend
  spend_report: { group: 'spend', kinds: [D, P, R] },
  // admin
  set_app_config: { group: 'admin', kinds: [D, P, R] },
  set_ffbox_config: { group: 'admin', kinds: [D, P] },
  portal_action: { group: 'admin', kinds: [P] },
  ask_project: { group: 'admin', kinds: [P] },
  route_to_project: { group: 'admin', kinds: [P] },
  message_master: { group: 'admin', kinds: [P] },
  request_app_update: { group: 'admin', kinds: [D, R] },
  republish_public: { group: 'admin', kinds: [D, R] },
  // standing
  list_standing_agents: { group: 'standing', kinds: [D, P, R] },
  create_standing_agent: { group: 'standing', kinds: [D, R] },
  update_standing_agent: { group: 'standing', kinds: [D, R] },
  run_standing_agent_now: { group: 'standing', kinds: [D, R] },
  stop_standing_agent_run: { group: 'standing', kinds: [D, R] },
  pause_standing_agent: { group: 'standing', kinds: [D, R] },
  resume_standing_agent: { group: 'standing', kinds: [D, R] },
  delete_standing_agent: { group: 'standing', kinds: [D, R] },
  list_delegation_requests: { group: 'standing', kinds: [D, P, R] },
  approve_delegation: { group: 'standing', kinds: [D, P, R] },
  reject_delegation: { group: 'standing', kinds: [D, R] },
  request_delegation: { group: 'standing', kinds: [S], always: [S] },
  my_delegations: { group: 'standing', kinds: [S], always: [S] },
  // review
  attach_review_file: { group: 'review', kinds: [D, P, R] },
  publish_review: { group: 'review', kinds: [W] },
  fetch_review: { group: 'review', kinds: [W] },
  publish_attachment: { group: 'review', kinds: [W] },
  fetch_attachment: { group: 'review', kinds: [W] },
  // w3939: a nightly lab fixture by SHA-256, from the computer that holds the lab's or the portal's copy.
  fetch_lab_fixture: { group: 'review', kinds: [W] },
  // chat
  ask_orchestrator: { group: 'chat', kinds: [R] },
  orchestrator_transcript: { group: 'chat', kinds: [R] },
  orchestrator_send: { group: 'chat', kinds: [R] },
  orchestrator_inbox: { group: 'chat', kinds: [R] },
  orchestrator_attach: { group: 'chat', kinds: [R] },
  // retired (w575): sandbox labels are their names
  set_label: { group: 'core', kinds: [], retired: true },
} as const satisfies Record<string, ToolEntry>;

export type ManifestTool = keyof typeof TOOL_MANIFEST;

const entry = (name: string): ToolEntry | undefined => (Object.hasOwn(TOOL_MANIFEST, name) ? (TOOL_MANIFEST as Record<string, ToolEntry>)[name] : undefined);

/** Whether the manifest lists it. */
export const inManifest = (name: string): boolean => entry(name) !== undefined;

/** A kind's tools, in the manifest's order. */
export function toolsOf(kind: AgentKind): ManifestTool[] {
  return (Object.keys(TOOL_MANIFEST) as ManifestTool[]).filter((n) => entry(n)!.kinds.includes(kind));
}

/** Whether a kind's agent has the tool. */
export const hasTool = (kind: AgentKind, name: string): boolean => entry(name)?.kinds.includes(kind) ?? false;

/** Whether a kind carries the tool in every call rather than finding it with ToolSearch. */
export const alwaysLoaded = (kind: AgentKind, name: string): boolean => entry(name)?.always?.includes(kind) ?? false;

/** Its ToolSearch hint: a keyword search for `group_<group>` returns the whole group. */
export const searchHintOf = (name: string): string | undefined => {
  const e = entry(name);
  return e ? `group_${e.group}` : undefined;
};

/** The SDK's per-tool extras for a kind (`tool(name, description, schema, handler, extras)`). */
export function sdkExtras(kind: AgentKind, name: string): { alwaysLoad?: true; searchHint?: string } {
  const hint = searchHintOf(name);
  return { ...(alwaysLoaded(kind, name) ? { alwaysLoad: true as const } : {}), ...(hint ? { searchHint: hint } : {}) };
}

/** The same, as MCP `_meta` (Claude Code reads `anthropic/alwaysLoad` and `anthropic/searchHint`), for /mcp's tools. */
export function mcpMeta(kind: AgentKind, name: string): Record<string, unknown> | undefined {
  const x = sdkExtras(kind, name);
  const meta: Record<string, unknown> = { ...(x.alwaysLoad ? { 'anthropic/alwaysLoad': true } : {}), ...(x.searchHint ? { 'anthropic/searchHint': x.searchHint } : {}) };
  return Object.keys(meta).length ? meta : undefined;
}

/** The groups that hold a deferred tool of this kind, for its brief: `ledger, workers, …`. */
export function deferredGroups(kind: AgentKind): ToolGroup[] {
  const groups = new Set<ToolGroup>();
  for (const n of toolsOf(kind)) if (!alwaysLoaded(kind, n)) groups.add(entry(n)!.group);
  return (Object.keys(TOOL_GROUPS) as ToolGroup[]).filter((g) => groups.has(g));
}

/** One line for a brief: how to load a deferred tool, one or a whole group. */
export function deferredToolsLine(kind: AgentKind, which = 'The portal tools (mcp__sandboxes__*) you use less are'): string {
  return `${which} deferred: their names are listed, and ToolSearch loads them before you call one: \`select:<name>[,<name>]\` for the ones you need, or \`group_<group>\` with max_results 20 for a whole group when you need several of it (${deferredGroups(kind).join(', ')}). ${toolNamesRule(kind)}`;
}

/**
 * How to call a tool by name (w7018). Measured 2026-11-22..29 over every transcript: the commonest failed call of the
 * orchestrators and the dispatcher was a portal tool by its bare name (list_work, request_work, message_agent, decide_work:
 * "No such tool available"), as the briefs, memory and compaction summaries write them for short; the next, a built-in
 * with the server's prefix (mcp__sandboxes__Read, mcp__sandboxes__ToolSearch). Workers called Monitor and TaskStop, which
 * Claude Code defers, without ToolSearch, and lowercase bash.
 */
export function toolNamesRule(kind: AgentKind): string {
  if (kind === 'worker' || kind === 'standing')
    return 'Call a machine tool by its full name (`mcp__machine__read_work`; a bare name fails), and a built-in never prefixed and case-sensitive (`Bash`). Monitor and TaskStop are deferred too: `select:Monitor` first.';
  return 'Call a portal tool by its full name (`mcp__sandboxes__list_work`; a bare `list_work` fails), and a built-in never prefixed (`Read`, not `mcp__sandboxes__Read`).';
}

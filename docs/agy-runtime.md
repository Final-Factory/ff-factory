# Agents on the Antigravity CLI (agy) instead of Claude Code (w8912)

A portal can run some or all of its agents on Google's Antigravity CLI (`agy`, Gemini models such as Gemini 4 Neon) instead of Claude Code. Each agent is signed in with a person's Google account from the vault. No API key is used.

## Turning it on

`config.json`, per instance:

```json
"agentProvider": "agy"
```

That runs every role on agy. You can also set roles one by one: `{ "orchestrator": "agy", "dispatcher": "agy", "ops": "claude", "workers": "agy", "standing": "claude" }`. `ops` (the orchestration worker) runs its agy inside its own OS sandbox and also follows its person's model list and Account pool (w11734, [ops-worker.md](ops-worker.md#on-claude-code-or-on-the-antigravity-cli-w11734)). A role left out stays on Claude, and so does a missing `agentProvider`. A bad value stops the portal at start with the reason (config.ts `checkProviderConfig`).

## One worker on agy (w8946)

A single worker can run on agy on a portal whose workers otherwise run on Claude. Start it with a Gemini model: `start_agent` with `model: "gemini-4-neon"` and `effort` (an orchestrator gives `model_reason: "asked: <the person's words>"`, as for any model other than the default). Ben, 2026-12-10: "please use neon high to plan for the final factory cell work, and neon medium to implement".

- **Which runtime.** A worker whose model is `gemini-…` (workerModel.ts `isGeminiModel`) runs on agy with its person's Antigravity sign-in, whatever `agentProvider` says for workers (secrets.ts `machineRunEnv`, `geminiModel`). Every other worker stays as before.
- **The model.** The worker's own model wins over the first Gemini model of the person's Workers list in Settings (`FF_AGY_MODEL`, w9100), which is for runs that name none. The model is pinned (a person asked for it), so a change of their default model leaves the worker alone.
- **The effort.** The worker's effort (`low`, `medium`, `high`, `xhigh`, `max`) is set as agy's thought level: the ACP session config option of category `thought_level` (https://agentclientprotocol.com/protocol/session-config-options), via `session/set_config_option` (agyQuery.ts `thoughtLevelFor`). The value of the same name is taken; `xhigh` and `max` take the highest level agy offers and `low` the lowest. The session's stderr says which level it set, or that agy offered none. `agy --effort` (low, medium, high, xhigh, max) is the same setting for the interactive CLI; `agy acp` has no such flag.
- **What does not carry over** is the list below, as for any agy run, and the model and effort are fixed at the start: a message to the worker cannot change them.
- **Never moved to Claude with its conversation (w9304).** A worker Auto started on Gemini (w9135) keeps its agy conversation id in `sdkSessionId`. The default-model move (w8703, agents.ts `modelPlan`) never takes a worker that has a conversation to the other engine: before w9304 it moved such workers from gemini-4-neon to opus at their next start with the agy id kept, Claude Code was started with `--resume <agy id>`, and the start failed with "No conversation found with session ID" (portal journal, 2026-12-16: worker 38d24dd1, moved at 18:11:07Z and failed at 18:11:11Z; worker 02272546, 12:02:01Z and 12:02:03Z; nine such moves since 2026-12-14).
- **A lost conversation starts again by itself (w9304).** Whatever the cause (a move between runtimes, a transcript gone from Claude Code's store), a worker whose resume fails with "No conversation found with session ID: <id>" drops that id (its process clears `sdkSessionId` and marks `conversationLost`, sessions.ts), and the portal starts it again at once in a new conversation in the same session, so on the same requests and in the same sandbox (agents.ts `healLostConversation`). The first message is a hand-off built from FF Factory's own transcript: the last things it said and the last tools it used (server/conversationHeal.ts), followed by the messages it had not answered, each as it was sent. The request's log gets one line, and the dispatcher no "failed" notice. Loop guard: one loss an hour per worker and never the same id twice (`lostConversationMark`); a second loss within the hour stays an error, which the dispatcher hears as before, and the worker's next message starts a fresh conversation.

## A turn with no model (w9497)

On 2026-12-17 at 01:00Z worker 19e7a812 (w9367, on beast/agent17, gemini-4-neon) got this from agy as the whole text of its first turn, which agy ended as a success: `⚠ failed to construct executor: plan model not specified; you must specify a valid model`. The ledger filed that line as the worker's report and the dispatcher started the request again elsewhere. Gemini workers ran on beast before (w9298 on 2026-12-16) and the same request ran on gemini-4-neon on m5 four minutes later, so it is not a missing install on beast; the cause in agy is not known (the portal dropped the answer of `session/set_model`, so whether agy refused the model was not recorded).

- **The model is always set**, the default included, and a refused `session/set_model` is said on the session's stderr. When agy refuses it, the session config option of category `model` (ACP session config options) takes the same id (agyQuery.ts `applyModel`, `modelOptionFor`).
- **A turn agy runs without a model** (its text matches `AGY_NO_MODEL`: "failed to construct executor" or "plan model not specified") is not a result: the model is set again and the message sent once more. A second time, the run fails with the error `agy (the Antigravity CLI) could not start a turn on <model>: …`. The session goes to error, so the dispatcher hears a failed worker (not a finished turn with agy's warning as its report), and a coordinator answers on Claude for a while (agyFellBack, below).

## Silent empty turns after tool refusals (w9509)

When a PreToolUse guard denies a tool call over ACP, `agyQuery.ts` answers `session/request_permission` with `reject_once` (ACP has no field for a refusal reason). `agy acp` treats `reject_once` as a user denial: it immediately aborts the turn with `stopReason: 'end_turn'` and no assistant text, and marks any sibling tool calls in the same parallel batch as `status: 'failed'` with empty `content`/`rawOutput` (seen on m5 in sessions `cc3fe005` and `cff1b819`, where three sibling `Read` calls under `ffu-sandboxes/slot2/` got empty tool errors right after a refused Bash call, then succeeded on the next turn).

- **No empty tool errors (`toolResultText`).** A failed `tool_call_update` with no `content`, `rawOutput`, or error field names the earlier permission refusal in that turn (or notes that agy returned no error text), never an empty `[tool error]`.
- **Nudge, then fail (`emptyTurnNudge`, w11728).** When a turn ends `end_turn` or `max_turn_requests` with no final text (or with no text after a permission refusal), `agyQuery.ts` sends one follow-up prompt carrying the guard's refusal reason(s) so the model learns why the tool was refused and can continue in the same turn. A later refusal in the same turn is nudged too: at most 2 nudges in a row with no progress between them (`NUDGES_IN_A_ROW`; progress is a tool call that succeeded, or text, though not text before the very same refusal), and at most 10 in a turn (`NUDGES_PER_TURN`). Past either limit the turn is reported as `error_during_execution` (`is_error: true`), never silently `ok`, and the session's result keeps the last refusal: `stopped: error_during_execution: (agy ended the turn with no final text after 2 nudges; last guard refusal: …)`. The ledger's five-minute pass resumes the worker once with that reason, ten minutes after the turn ended, and escalates to its person when the resumed turn ends the same way ([orchestrators.md](orchestrators.md#ledger-cleanup)).

## Where the sign-in comes from

- **Which entry.** A run on agy takes the Antigravity sign-in of the pool that would have paid on Claude (docs/vault.md section 16, kind `antigravity`): the entry owned by the person whose pool the run's person's pool setting names (their own unless they picked another's, w1717), else an entry shared with anyone. The run's person is the requester, the token user, or the system payer for the dispatcher; a dispatcher on `pool:<login>` takes that person's own. So Scott, whose pool setting names Ben's pool, runs on Ben's sign-in (ben, 2026-12-10: "scott can make requests through his orchestrator into my machines, thats the whole point"), and a person whose setting names their own pool gets no one else's. On a project cell the setting is the cell's own: the hub does not send it. With no such entry, the start fails and gives the reason. It never falls back to Claude or to another person's sign-in.
- **How it travels.** The entry goes into the run's environment as `FF_AGY_BUNDLE`. A machine's daemon masks it like any vault secret. The session restores it into a private temp folder (mode 0600) and starts `agy acp --gemini-dir <that folder>/.gemini`. It never passes `--app-data-dir`: agy 1.5.23 takes that as a folder name inside `--gemini-dir` (default `antigravity-cli`) and refuses an absolute path ("must not be absolute", w8946). agy and its tools never get `FF_AGY_BUNDLE`, and they get no Claude credential.
- **HOME is not changed.** git, gh, uv and the rest keep their own settings.
- **The model.** Each person's Gemini model choice in Settings (`FF_AGY_MODEL`) is set with ACP `session/set_model`. With no choice, the portal sets agy's default, Gemini 4 Neon (`AGY_DEFAULT_MODEL`), itself: agy is never left to find a model on its own (w9497, below).
- **The agy binary.** Machines run their pinned agy from PATH (machine/sharedCaches.ts `pinnedAgy`). A portal downloads its own pinned copy at start when any role is on agy (agyAccounts.ts `AgyRunner`). A start before that download finishes waits about a minute.

## How a session runs (server/agyQuery.ts)

The session talks to `agy acp` over stdio using the Agent Client Protocol (https://agentclientprotocol.com). The adapter has the same `query()` shape that server/sessions.ts uses for Claude Code, so the portal's chat, ledger and stop button work unchanged.

| Portal | agy over ACP |
| --- | --- |
| a new conversation | `session/new` with the session's cwd, MCP servers and system prompt (`_meta.antigravity.systemPrompt.append`) |
| resume after a restart | `session/resume` with the id agy gave (kept as sdkSessionId); if agy no longer has it, a fresh one |
| each message | `session/prompt` |
| words streamed into the chat | `agent_message_chunk` → text deltas and an assistant message; `agent_thought_chunk` → thinking |
| tool calls in the transcript | `tool_call` / `tool_call_update` → tool_use and tool_result |
| permission, guards and fences | `session/request_permission` → the PreToolUse hooks, then the session's own rules as Claude Code applies them (disallowedTools refused; bypassPermissions, allowedTools and acceptEdits edits allowed), then canUseTool; allow or reject is sent back. agy's MCP title `Run mcp_<server>_<tool>` is seen as `mcp__<server>__<tool>` (w8946) |
| Stop / interrupt | `session/cancel`: no result for that turn, and the next message runs |
| the portal's MCP tools (mcp__machine__*) | in-process servers become stdio servers through server/agyMcpRelay.mjs and a loopback socket with a one-time key; stdio and http servers pass through as they are. On agy 1.5.26+ (pinned 1.5.30, w9251), ACP client-configured MCP servers load tools lazily through `call_mcp_tool` by default so large toolsets (`machine` + `UnityMCP`) never overflow the eager schema budget and drop tools |
| context meter | `usage_update` (used / size) |

## What does not carry over

- **Reads are not asked about,** except in the orchestration worker (w11734) and in a standing agent's run (w11751), where every tool asks. agy's default mode (`toolPermission: request-review`) asks only before writes, shell commands, web access and MCP tools. So the portal's read fences (secretGuard on Read) do not see agy's own file reads. agy's own rule still applies: it does not read outside the workspace (`allowNonWorkspaceAccess` is false by default), and shell commands, the usual way out, are guarded.
- **A refusal's reason.** ACP has no field for it. agy learns only that the tool was rejected. The reason is shown in the portal's transcript.
- **Claude Code's transcript file.** agy keeps its own. There is no transcript seal (w5563), no tool-schema refresh on resume (w2626), and no rebuild of the tally from a Claude transcript. The portal's own transcript of the chat is kept as usual.
- **Writes to agy's stdin (w11767).** agy may end (a refused turn, a stop) while a reply to it is being written. The write then fails later, as an `'error'` event on the stdin stream, and a `writable` check before it cannot prevent that. `guardStdin` ([server/childStdin.ts](../server/childStdin.ts)) listens on every agy stdin, the sign-in's too: if agy has ended or ends within 5 s, its exit is what the session reports; if it still runs, the run or the sign-in fails with "agy still runs but takes no more input". Give any new child you write to over time the same guard.
- **Tokens and cost.** ACP reports context size and, when it has one, a cost. It reports no per-turn input/output counts. A Google AI plan has a quota, not a price per token, so spend shows US$0 and no tokens. The quota is read with `agy usage` by the daily sign-in check (agyAccounts.ts) and shown on the usage sheet (w9018, docs/vault.md section 16).
- **Rate limits.** agy sends no `rate_limit_event`, so the token switch and pool caps do not apply to agy runs. When agy refuses for quota, the turn ends in an error with agy's words.
- **Claude Code only features.**
  - Subagents (Task)
  - Claude Code plugin subagents and hooks. A plugin's skills do reach agy when its marketplace ships an Antigravity plugin list (below). In the repo agy reads `AGENTS.md`/`GEMINI.md` (not `CLAUDE.md`) and `.agents/skills/`.
  - Plan mode (bypassPermissions, acceptEdits and the allowed and disallowed tools do apply, w8946)
  - Hooks other than PreToolUse, such as the PostToolUse nudges (temp-folder size, read chains)
- **The account meters.** An agy session's account is `agy:<hash of its sign-in>`. Claude's usage meters do not track it.

## Coordinators on Neon (w8996)

Ben, 2026-12-10: "I want Neon to be the orchestrator agent for everything, for every app in the portal… if new people join… they still are going to be using my Google Neon for their orchestrator chats." One setting per portal puts every coordinator on Gemini through agy: each person's orchestrator, the hub's All projects chat, and the dispatcher. A project cell is a portal of its own and takes the same two settings in its own config.

```json
"orchestrator": { "gemini": "neon", "agySignIn": "agy-ben" }
```

Both are set live with `set_app_config` (owners only): `orchestrator.gemini` is `neon`, `neon-xhigh`, a `gemini-…` model id, or `off`; `orchestrator.agySignIn` names the vault's Antigravity entry, in the forms `claudeAccounts` takes for a Claude pin (w9028): `vault:<entry name>`, `pool:<login>` (the oldest sign-in that person owns), or the bare entry name (`agy-ben`, the live value, read as `vault:agy-ben`). It is the sign-in of the dispatcher and of the orchestrator of everyone on the portal pool; a person who chose a pool (own-first, a pin, another person's) runs on that pool's Google account instead (w11696). With no `agySignIn`, the person's pool setting picks it, the system payer's for the dispatcher. A cell finds the entry by its name among the ones the hub lends it (docs/vault.md section 16), so the owner must allow lending to that cell.

- **Moving onto agy and back.** FF Factory's 30-second account pass stops a coordinator between turns when the setting moves it (a chat line says so, w8996), and the next turn starts on the other runtime. A coordinator moves onto agy only once the portal's own agy is in place (server/index.ts `ensurePortalAgy`). What was said goes along: "One conversation across a move" below.
- **Resume.** A coordinator's agy home is `data/agy-home/<session id>` and outlives a turn, so `session/resume` finds the conversation agy kept there when the portal restarts. The sign-in files in it are removed at the end of each run and restored at the next start.
- **The fall-back to Claude.** When agy cannot start (no usable sign-in, the CLI missing after the first ten minutes) or a turn fails in agy (an exhausted quota, a crash), the coordinator answers on Claude (`orchestrator.model`) for 30 minutes, or until the retry time agy gave, and then tries Gemini again (agents.ts `agyFellBack`). The chat says so in one line: "gemini-4-neon (the Antigravity CLI) failed for this chat: … It answers on Claude (opus) for now and tries gemini-4-neon again after HH:MM UTC (w8996)." The message the failed turn was answering is sent again on Claude, so the dispatcher's queue never stops. Just after the portal starts, a start waits for agy's download instead of falling back.
- **The per-turn model.** The routine-turn model (w1158, docs/orchestrators.md) picks Claude models, so it is not applied on agy: every turn runs on the Gemini model.
- **The memory folder.** agy is given the coordinator's memory folder as an extra workspace folder, and the first 200 lines of its `MEMORY.md` are added to the brief at each start (agents.ts `agyMemoryIndex`). Claude Code loads that index by itself; agy does not.
- **Compaction.** `/compact [focus]` works on agy too (agyQuery.ts `compact`): agy writes a summary of the conversation in a hidden turn, a new agy conversation starts from that summary, and the chat shows the usual compaction line. If agy writes no summary, the old conversation is kept and the chat says the compaction failed.
- **Tools.** A coordinator's tool list (`tools`) also limits agy's own tools: a tool outside it is refused before any hook runs.
- **No prompt per portal-tool call (w8998).** agy asks the portal (`session/request_permission`) before every MCP call, and the portal answers it from the session's own `allowedTools`, as Claude Code does: a coordinator's allow `mcp__sandboxes`, so every `mcp__sandboxes__*` call runs unasked, after the PreToolUse guards. Before #2191 every such call went to canUseTool and a person's Allow card, one call at a time (Ben, 2026-12-10). Nothing is written into agy's profile and agy is not started with `--dangerously-skip-permissions` (agy 1.5.23 `agy acp --help`: "Auto-approve all tool permission requests"): that would also skip the portal's guards and `disallowedTools`, which Claude Code still applies to allowed tools.

### One conversation across a move (w11755)

lothsahn: "Can we make it so the chat conversation is shared between Gemini and Claude so there's not context lost?" A coordinator that changes runtime, for any reason (the setting, the pool, a full account, the fall-back and its end), carries on as one conversation.

- **How.** The new side always begins a new conversation, and the first message it reads starts with a hand-off that FF Factory writes from the portal's own transcript of the chat (server/moveHandOff.ts the text, server/moveStart.ts when). The side it leaves is asked for nothing, so an account that is out of quota or signed out loses nothing.
- **What is in it.** The newest compaction summary whole, whichever side wrote it; every message since, with who sent it; the coordinator's own replies; each tool call with its result, and "no result recorded" on one that was cut off, to check before it is repeated; the person's last pictures. Then the message being answered, as itself.
- **Who said what.** The hand-off is marked as history: the person's words, FF Factory's notices and relayed data each keep their own label, and nothing in it is a new instruction or approval. An approval already used is shown with the call that used it. The portal's own checks of a person's words read the message as sent, never the hand-off.
- **Size.** 90,000 characters, and more only when the person's own words need it: those are kept whole up to 120,000 characters, then the longest and oldest are cut (133,948 characters in all in a test of 600 long messages). Everything else gives way first: tool results, notices and replies are shortened, then the oldest left out. Whatever was cut is named, with the `agent_transcript` call that reads it. Each move rebuilds it from the transcript, never from an earlier hand-off, so moving back and forth does not grow it. Compaction works as before on both sides.
- **Until the new side has answered once,** the hand-off stays owed (SessionInfo `handOff`, saved), so a crash or a portal restart writes it again. A chat that comes back before the other side said or did anything resumes the conversation it left, if its runtime still has it. A message the hand-off shows as not answered counts as settled once the turn that read it ends well (`settles` on its result), so the next move does not hand it over again.
- **Why not resume the old conversation and add what it missed?** It brings back all of the old context (48,000 to 150,000 tokens on the orchestrators measured on 2026-12-27) plus a missed part as large as the hand-off, and statements that have since been overtaken.
- **The setting.** `orchestrator.moveContext`: `handOff` (default), or `resume` for the way before w11755, where each side resumes its own last conversation (`sdkSessionId`, `otherRuntimeSession`) and does not know what the other said.
- **The orchestration worker** gets the same hand-off, of its open job only. Standing agents do not: each run is a job of its own with NOTES.md as its memory (w11751, docs/standing-agents.md).
- **Checking it with the real CLIs.** `scripts/moveTrialEval.ts` starts a scratch portal, tells one side facts, a standing instruction, a promise and an approval that gets used, moves the chat, asks the other side, moves back and asks again. It prints KEPT or LOST and the context tokens of each step (FAILED, exit 2: a side did not run, so nothing was measured). `--long 90000` asks instead whether Gemini takes a first message of that many characters and reads both its ends. A worker runs it with `ff-eval moveTrial [--context handOff|resume | --long 90000]` ([evals.md](evals.md), w11759): the one run given both sign-ins (`machineRunEnv` gives a session one or the other), which its worker never sees. By hand it needs a Claude token and an Antigravity sign-in (its first lines say how).

## Helper roles (w11737)

Three small roles ask a model one question and use its answer: the card critic (server/cardCritic.ts), the master view's router (server/masterRouter.ts) and the bug-thread judge (`sdkJudge`, server/bugThreads.ts). Each turn goes through server/helperRun.ts, on Claude Code or agy.

- **Which one.** The person's Chat list and Account pool decide, as for their orchestrator (`Agents.helperStart`): the first model of the list whose runtime can run now, then the other runtime for a pool that serves only that one. Config `orchestrator.gemini: "off"` adds no Gemini that the list does not name. On Claude a role keeps its own small model (Haiku, or `intake.bugThreads.judgeModel`); on Gemini it uses the list's Gemini model at low effort.
- **When agy fails** or runs out of time, that turn fails as it always did (the critic lets the card through, the router asks the person to pick, the judge tries again at its next pass), and the person's next turns go to Claude for 30 minutes where Claude can run.
- **Limits.** The time limits are the same on both (critic 15 s, router 60 s, judge 120 s; agy's start counts). None of the three has a dollar cap: the critic's two refusals per question and the router's 20 calls a minute hold on both.
- **What agy cannot enforce.** It has no switch for "no tools" or "one turn". Every tool it asks for is refused, and the first tool call, asked or not, ends the run and its answer is not used. A tool agy does not ask about (a file read) may have started by then, so the run works in an empty temp folder of its own, with a sign-in folder of its own and no plugins or MCP servers. agy's own system prompt also stays, with the role's added to it.
- **In the log.** `helper card-critic|master-router|bug-thread-judge for <login>: answered|FAILED (<why>) on Gemini|Claude (<model>, <account>) in <n> s`.

## Standing agents (w11751)

A standing agent's run (docs/standing-agents.md) starts on the runtime its person's account pool gives (`Agents.standingEnv`).

- **Which one.** Its own model on Claude first, then Gemini when the pool has no Claude account with room. `agentProvider.standing: "agy"` puts Gemini first. A pool that serves only one runtime runs on that one. `orchestrator.gemini: "off"` adds no Gemini. With neither, the run waits for the pool and says why for both.
- **Its computer.** The daemon says in its hello that it holds these runs to the rules below (`standingAgy`). An older daemon gets Claude runs only.
- **When agy fails,** that run ends as an error and the next runs go to Claude for 30 minutes where Claude can run.
- **Its conversation.** agy's sign-in folder lasts one run, so each run on agy starts a new conversation and its brief says so: `NOTES.md` is the memory. The Claude conversation is kept, and the next run on Claude goes on with it.

What keeps it to its tool groups, its read-only shell and its folder (server/agyQuery.ts, server/standingGuard.ts):

- Its settings make agy ask before every file read, write, command, web address and MCP call. The same guards as on Claude judge each one. An "always allow" is never answered.
- Writes go only inside its own folder, named by a whole path. Commands run only in that folder. An MCP server that is not in its tool groups is refused.
- It may not write to `.agents`, `.agent`, `.gemini` or `.antigravity`, since agy takes settings and hooks from them. A run does not start while its own folder holds one: remove it there.
- On Windows agy's shell is PowerShell. A command must pass the Bash rules and then hold nothing PowerShell reads another way: no `&`, `$`, backtick, parentheses or braces outside single quotes, no drives such as `Env:`. A few commands Bash would take are refused there.

What agy cannot enforce, and what happens instead:

- **Tools that never ask** (measured on 1.5.30: `search_web`, `generate_image`, `schedule`, `send_message`, `list_resources`, `read_resource`, `manage_task`). They cannot be stopped beforehand. A call outside its tools ends the run; that call may already have been made.
- **The dollar budget.** It holds only when agy reports a cost, and on a Google plan it reports US$0. The time limit (`maxMinutes`) is then the bound, and the day's budget is not used up.
- **Glob and Grep.** agy has neither. An agent with no shell group can only read files whose path it knows.
- **A refusal's reason** does not reach the agent (above), so its brief states the rules.

## Skills from the Claude plugin marketplaces

A session on agy gets its own global `config/plugins.json` in its `--gemini-dir` (server/agyQuery.ts `writePluginBridge`). It inherits the `.agents/plugins.json` of every Claude Code plugin marketplace the run has (`<CLAUDE_CONFIG_DIR or ~/.claude>/plugins/marketplaces/<name>/`). So a marketplace that is also an Antigravity plugin source (each plugin folder holds a `plugin.json` and `skills/<name>/SKILL.md`, and the repo root lists the plugins folder in `.agents/plugins.json`) gives its skills to the person's agy sessions with no install step. A marketplace without that file is skipped.

A plugin the session starts without on Claude (its settings' `enabledPlugins` false, server/sessionTools.ts, w11747) is an `exclude` of that marketplace's entry, agy's own field (its built-in customization guide, agy 1.5.30: `exclude` skips a directory of that name), so both runtimes leave out the same plugins. Not seen in a live agy session yet: on 2026-12-27 no Final Factory marketplace ships an `.agents/plugins.json`.

## The weekly cap (w9491)

Ben, 2026-12-16: "make sure that this portal cannot use more than 80% of my weekly google usage so i have 20% for my personal
use". The portal stops using an Antigravity sign-in once its weekly Gemini meter (the `Gemini Models` weekly window of
`agy usage`) reaches the cap, until that window resets. The rest of the week's quota is the owner's own.

The cap is for the whole sign-in, every project together. The owner can also limit **one project** on it (w11810, [vault.md](vault.md),
section 18); whichever is reached first holds.

**Where the threshold lives:** config.json `agyCap.weeklyPercent` (default 80). Ben (an owner) changes it with
`set_app_config agyCap.weeklyPercent <0..100>`; it applies at once, no restart. 100 turns the cap off. Two more keys:

| Key | Default | Meaning |
| --- | --- | --- |
| `agyCap.weeklyPercent` | 80 | Percent used at or above which the portal holds the sign-in. |
| `agyCap.staleMinutes` | 60 | A reading older than this counts as unknown, and unknown is held (fail safe), 10 to 720. |
| `agyCap.signIns` | every sign-in | Vault entry names the cap applies to (edit config.json). |

**The rule** is one pure function, `agyCapState` in server/agyCap.ts, of the newest reading, the config and the clock:
over the cap, held until the weekly reset; no reading or a stale one, held as unknown; a reading whose window has reset
since, free; else free. Every agy start asks it afresh: no agent judges it.

**What a hold does:**
- Model lists show the sign-in's Gemini as out (as at agy's own 100%): Auto workers and coordinators pick Claude.
- Coordinators (orchestrators, the dispatcher, standing agents on agentProvider agy): `coordinatorAgyEnv` refuses, and they
  answer on Claude; one running a turn on Gemini finishes that turn and moves to Claude when idle (within 30 s).
- Workers: `agySessionEnv` refuses with a wait until the reset. A worker already running on Gemini moves to Claude before
  its next turn (agents.ts `providerFallbackPlan`), in a new conversation with a hand-off (Claude cannot resume a Gemini
  conversation), even when its model was pinned. So the most a running session overshoots is the one turn it was in.
  More generally (`w9590`, `agents.ts` `providerOf` / `pickFallbackModel` / `providerFallbackPlan` / `startWorker`), any
  configured provider (`MODEL_ENGINES`) hitting its limit, quota, cap, or refusal moves new starts and resumes to any other
  configured provider with room (person's model list first, then the next provider with capacity), logged in `modelSwitches`
  and the request's ledger log, and stays on the fallback provider when the original frees up. This covers Claude pool
  held/retired/exhausted/refused, `agyCap`, Neon 5-hour/weekly 100% quota, and errored Gemini resumes after `RESOURCE_EXHAUSTED`.
- The All projects chat of the sign-in's owner gets one line when the hold engages and one when it lifts.
- system_status and the Usage view carry a `Gemini weekly cap` line per sign-in: the cap, the percent and held or free.

**The meter:** AgyAccounts reads `agy usage` every 15 minutes (`usagePollMinutes`); the cap asks for a fresh reading every 5
minutes within 15 points of the cap or while unknown, every 30 elsewhere. 60 minutes of staleness is two missed checks at
the slow pace: one failed `agy usage` does not flip the portal to Claude, and an unread meter spends at most about an hour
of the portal's use.

**Checking it from a shell:** `fffctl agy-cap` on the VM (`node server/agyCapCli.ts` in the portal's folder elsewhere)
prints each sign-in free or HELD from the readings the portal kept (`<dataDir>/quota-history.json`); `--percent N` asks
"what if the cap were N" and changes nothing; `--json`; exit 2 when held.

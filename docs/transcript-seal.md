# Transcripts are read-only to workers (w5563)

Asked by lothsahn (item 34 of the rogue-worker audit, w5451): "transcripts are read-only to workers". A conversation resumes
from Claude Code's own transcript, `<CLAUDE_CONFIG_DIR>/projects/<slug>/<session id>.jsonl` (server/sessions.ts
`launchResumed`). A worker's fence lets it write the whole worker root, and its agents' Claude home `<root>/claude` is in it
(measured on BEAST for the w5451 audit), so a planted or edited transcript would steer the agent that resumes it. Two layers
close that:

1. **The seal, on every OS** (`server/transcriptSeal.ts`). The host that runs a conversation (the agent host on a machine,
   the portal for its own sessions) hashes what the CLI appends as it appends it, and records the length and that sha256 at
   the end of each turn and once the CLI process has exited (`final`). The record lives where no worker can write:
   `<appDir>/transcript-seals/<session id>.json` beside `meters/` in the daemon's folder, or `<data>/transcript-seals` on
   the portal. Before a process resumes the conversation the file must still start with the sealed bytes, and a final seal
   must not have grown. Otherwise the conversation is **not resumed**: the process starts a fresh conversation, its first
   message says why (`SEAL_REFUSED_NOTE`), the ledger's transcript gets an error line naming the file and the reason, and the
   file is kept as it is. Because the hash runs over what the host read as the CLI appended, an edit to the part already
   hashed, even mid-conversation, shows at the next resume.
2. **Per-conversation write access, on macOS** (`server/workerFence.ts` `ownTranscriptRules`). The Seatbelt profile takes
   write back from `<CLAUDE_CONFIG_DIR>/projects` and allows only this process's own conversation in it: `<id>.jsonl` in any
   project folder and its `<id>/` folder (tool results, subagents). A write to another conversation's transcript, a planted
   new one, a delete or a rename is refused with EPERM. AgentSession passes `sessionId` to every new conversation so the
   fence knows its id before the CLI writes; the host makes the cwd's project folder first, outside the fence.
3. **Per-conversation write access, on Linux, behind a switch** (w5702, `machine/transcriptLock.ts`; daemon.json
   `transcriptLock: "on"`, set remotely with `ops_worker` `machine_update` `transcript_lock on|off`; off by default). Landlock
   grants a folder's rights to everything below it and the write lock opens the whole Claude home, so no rule can take
   `projects` back. With the switch on, the daemon moves the project folders from `<root>/claude/projects` into
   `<root>/transcripts` and leaves a link `projects -> ../transcripts`; `transcripts` is a root folder the lock does not
   open. Switching on must not cut off a claude already running (w5718's review of #1231): agent hosts outlive the daemon
   restart the switch causes, each keeps the Landlock rules it started with, and Landlock binds a rule to an inode, so one
   locked on `<root>/claude` alone is refused its own transcript once it lives in `transcripts` (measured). So with the
   switch off, `transcripts` is made ahead and opened whole to every locked worker, and the move goes into that same
   folder (its inode kept) one project folder at a time; and the daemon holds the move back while any running sandbox
   host's `place.json` does not say `transcriptsHeld` (`hostsWithoutTranscripts`: hosts older than w5702), trying again at
   each later sandbox start. Both are in the live test `live w5718` of `server/transcriptLock.test.ts`. The spawner
   (`machine/writeLock.ts` `writeLockSpawner`) then adds `--rw` for this conversation's `<id>.jsonl` (in any project folder)
   and its `<id>/` folder. A new conversation's file cannot be made ahead (below), so the host leaves a dangling link
   `<id>.jsonl -> <id>/.new.jsonl` in the cwd's project folder: Claude Code's "already in use" check is a stat that follows
   the link and finds nothing, the CLI's first write makes the file inside its own folder, and when that claude exits the
   host moves the file over the link (`finishNewTranscripts`). A worker writes the Claude home, so it can remove the link;
   the host repairs it before every locked spawn and keeps what replaced it in `transcripts/.replaced-<time>`, and the seal
   still refuses a resume from a planted copy. Measured on biscuit, 2026-11-25, Claude Code 2.1.299 and a mock API: a new
   conversation, a resume, `/compact` and a resume after it all exited 0 inside the lock (the file grew 115,303 to 240,285
   bytes, one `compact_boundary`); append, truncate, plant, rename, delete, a hard link or move into its own folder, a new
   project folder and `memory/` were all refused (`server/transcriptLock.test.ts`, the live test). The secret scrubbers
   walk the linked folder and `secretGuard` keeps the real folder as the Claude home's (`homeSecrets`). Recovery with
   nobody at the machine: `transcript_lock off` opens `transcripts` to workers again (the link stays, which Claude Code
   follows), and `worker_fence off` lifts the whole lock.

## What Claude Code does with its transcript (measured on m5, 2026-11-25, Claude Code 2.1.x, a mock API)

- It only appends, in place: a 152,106-byte transcript kept its first 152,106 bytes (same sha256) through a resume and a
  `/compact` that took it to 304,320, and kept the same inode through a later `/compact` and resume (304,320 to 455,326).
- A resume from another cwd appends to the file where it is (`projects/<the first cwd's slug>/<id>.jsonl`).
- It makes `projects/<slug>/memory/`. With that folder unmakeable and the project folder read-only (only its own
  `<id>.jsonl` and `<id>/` writable), a resume and a new conversation both ran normally.
- A new conversation's file must not exist first: a pre-made empty `<id>.jsonl` makes the CLI refuse the id ("Session ID ...
  is already in use"). So the Linux and Windows fences cannot be given the new file ahead of time.

FF Factory itself writes into a transcript in one place: the tool-schema refresh before a resume (`server/keptTools.ts`,
w2626), same length, in place. The seal is checked before it and the hash taken again after it, from the hash checkpoint (every 64 MB) at or before
the first byte it rewrote, not from the start (w5931, `rehashFrom`).

## The cases at resume

| Transcript against its seal | What happens |
|---|---|
| No seal (a conversation from before w5563, or untouched for `SEAL_DAYS`, 90) | resumes; hashed from then on |
| As sealed | resumes |
| Longer, seal not final (the host ended before the CLI, say a daemon restart mid-turn) | resumes with the tail; the ledger says how many bytes |
| Longer, seal final (written after the process had ended) | fresh conversation |
| First `size` bytes changed, shorter, or the file gone | fresh conversation |

The final seal waits for the CLI's pid to be gone (up to 30 s after the stream ends; still running then: an ordinary seal).
The pid comes from the SDK's `onProcessSpawned` hook (in its code, not its types; `transcriptSeal.test.ts` fails when an SDK
update drops it) or from a custom spawner's child (the fence, the Linux write lock). A process run by the ops worker's
spawner reports no pid, so its seals are never final: a line appended after it ended resumes as a tail.

## A very large transcript is cut first (w11540)

Claude Code reads the whole file into memory to resume and sends only what follows the last compaction (measured on biscuit,
2026-12-25, Claude Code 2.1.358: 148 MB of memory for a 99 MB file, 2,742 MB for 2,263 MB). So once a file of 128 MB or more
passed its check, `server/transcriptTrim.ts` cuts it to what follows its second-last compaction. The new seal names the whole
file's too (`was`) and is on disk before the cut file takes the name, so a host that ends in between still resumes. The whole
file stays beside it as `<session id>.jsonl.<time>.whole.log` for 30 days. Fewer than two compactions, or any error: it resumes
whole. Checked with the real Claude Code against a local stand-in for the API: 160 MB whole and cut to 40 MB sent the same 67
messages.

## What it does not cover yet

- **Windows, while a conversation runs**: with `workerTranscriptLabels` on (below), another *live* conversation's own file
  and folder are Low, and every worker is the same user at the same level, so a Low worker can write them until that
  claude exits; the seal fails such an edit at its next resume. With the switch off (the default), every transcript in
  `<root>\claude` is open to every Low worker.
- **Linux** while its switch is off (the default until a machine is turned on after the w5702 review): the write lock
  lets a worker write any transcript in `<root>/claude`; the seal fails an edited one at its next resume.
- **A live conversation's own worker** can still edit its own transcript (it must write it). An edit to what was already
  hashed fails the next resume; an edit to the tail between the CLI's write and the turn's seal is sealed as written.
- **Medium and standing agents** run on their own Claude home, `<root>/claude-medium`, read-only to workers on every OS
  (w5543/w5565); the seal covers them as well.

## Windows: transcript labels (w5703)

`daemon.json` `workerTranscriptLabels: true`, with the Low fence on (`workerIntegrity: "low"`), labels
`<CLAUDE_CONFIG_DIR>\projects` Medium (no-write-up), with each project folder and each transcript and conversation folder in
them. A Low worker is then refused when it writes, plants, renames or deletes a transcript there, makes a new folder in a
project folder, or moves `projects` itself aside. Code: `server/transcriptLabels.ts`.

Two things the first CI run on the Windows runner showed (w5703):

- `icacls <folder> /setintegritylevel (OI)(CI)medium` without `/T` labels only that folder. What is already inside keeps
  its own label, and after the root's `labelLow` that is an explicit Low. So the lock labels every entry itself (folders
  walked, below).
- A Low process renamed the Medium `projects` from inside the Low `claude`: it had delete-child on `claude` through the
  account's Full grant. The lock adds a deny entry for delete-child (`/deny <account>:(DC)`, this folder only) on `claude`,
  on `projects` and on each project folder; the agent host adds it to a project folder it makes. Files still delete and
  rename through their own DELETE right, so Claude Code's own writes in `claude` (its settings file's replace) are not
  affected. The deny entries go on before any label: a DACL change on a folder pushes its inheritable entries down again,
  and with the deny on `claude` added last the second CI run found every transcript writable at Low.
- **Limit, measured:** a Low worker owns the Low `claude` folder, so it can take that deny entry off again (icacls
  `/remove:d` at Low succeeded on the runner) and then move `projects` aside and make its own. This takes two deliberate
  steps. A transcript planted that way under a sealed conversation's id still fails its seal at resume, and before each
  resume the agent host checks that `projects` still carries its own Medium label, logging `transcript labels: WARNING:
  ... the transcript lock is undone` when it does not. Closing it outright would mean a Medium `claude`, where Claude Code
  makes its own files.

- **The daemon** (`lowTranscripts` in `machine/daemon.ts`, once per start): if `projects` has no explicit Medium label yet,
  it denies delete-child as above, labels `projects` and each project folder Medium, then each entry in them: a
  conversation running now (its id on a process's command line, `--resume`/`--session-id`, read with `Get-CimInstance
  Win32_Process`: `liveSessionIds`) or written in the last hour is pinned Low; when what runs could not be read, everything
  written in the last 3 days is. Agents outlive the daemon (w605), so a conversation running at that moment keeps
  appending. Everything else is labelled Medium. The pins are kept in `transcript-pins.json` in the daemon's own folder
  (Medium, which no worker can write). At every later start it takes back to Medium each pin that is no longer running and
  was not written in the last hour (kept when what runs could not be read), and gives the delete-child deny to any project
  folder made since without one (a person's or the orchestrator's Medium claude makes them; the agent host gives it to the
  folders it makes, also when the folder already existed without it). Both were the w5774 review's findings: without them
  a pin stayed Low for good, and a Medium-made folder let a Low worker delete what was in it. A Low copy
  of node tries to make a file in `projects` and in a project folder. The expected result is a refusal ("transcript labels:
  self-test at Low"). A write that went through is logged as a `WARNING` and changes nothing else (warn-only).
  One way it goes through: a token with `SeBackupPrivilege`/`SeRestorePrivilege` **enabled** keeps them at Low, and Node
  (libuv) opens every file with `FILE_FLAG_BACKUP_SEMANTICS`, which then passes both the label and the ACL. A GitHub
  Windows runner's account is such a token (measured, w5703: every Low write went through, while `cmd`'s `>>` from the
  same Low process was refused); a worker's filtered user token holds neither, so the Windows test removes both from its
  own process first (`removePrivileges` in `server/transcriptLabels.test.ts`).
- **A folder and everything in it** is labelled by walking it (`labelTreeSync`): the plain level (`medium` or `low`) on
  every file, `(OI)(CI)<level>` on every folder. A single `(OI)(CI)` label reaches only folders: a file keeps its own
  explicit label, so the way back left the transcripts the lock had labelled Medium still Medium, and an older explicit
  Low on a subagent's transcript inside a conversation folder would stay Low under the lock (measured on the Windows CI
  runner and on LothDesktop, w5703).
- **Never `icacls /T`: it follows junctions** (the w5774 review, measured on BEAST). A Low worker can make a junction in
  its own Low conversation folder pointing at any folder; a `/T` relabel run by the Medium host then labelled that folder
  Low, and the Low fence was gone. `labelTreeSync` skips every junction, symlink and other reparse point (by the folder's
  listing, and by comparing `realpathSync.native` with the folder's own place: Node 24.22's `lstat` called a junction a
  plain folder on LothDesktop, measured), counts it and logs it; `setLabelSync` refuses one. One `<dir>\*` call labels a
  folder's entries when none is a link, else each entry alone. No link can be added while it runs: to Medium it labels a
  folder before reading it, to Low after (contents first, the folder last) and leaves a folder already Low as it is, so
  every folder it reads is Medium, where no Low process can make an entry. Windows itself refused the Low stand-in CLI a
  junction to a Medium folder on the CI runner (EPERM, measured: a Low process may point a junction only at a folder it can
  write), but symlinks and other routes remain, so the labels do not lean on it. The Windows test puts a junction there
  anyway (from the Low CLI where Windows lets it, else from the test) to a Medium folder and checks that folder stays Medium and refuses a Low write after the exit relabel and
  after the way back.
- **The daemon's lock and way back never hold its event loop** (w5703, 2026-11-25). The first lock labels every transcript
  on the machine one icacls call at a time (a few hundred calls; on BEAST 217 entries plus their folders). With
  `execFileSync` that held the daemon's loop from 19:10:46 to 19:16:00Z on BEAST: no heartbeats, the portal showed BEAST
  offline and moved w5581 off it. `lockTranscripts` and `unlockTranscripts` now run each icacls through the daemon's
  asynchronous `exec` (`icaclsOf`), awaited one at a time with a loop turn between, so heartbeats keep beating while they
  run; the walk is one generator (`labelTreeSteps`) that the spawner's small synchronous labels share
  (`labelTreeSync`, `setLabelSync`). The test holds each fake icacls 5 ms and checks a 1 ms timer still ticks (it ticked 0
  times in 16 calls on the old code, measured).
- **The agent host** (`lowTranscriptSpawner`, used by `server/launch.ts` when the spec says `transcriptLabels`): before
  claude starts, it makes the conversation's `<id>\` folder and labels it and what is in it Low (walked). On a resume it also labels the
  existing `<id>.jsonl` (found in any project folder) `low`. When the last process of that conversation exits, both go back
  to Medium. A label that fails is logged, and the process still starts.
- **A new conversation's file**: Claude Code refuses `--session-id <id>` when `<id>.jsonl` already exists ("Session ID ...
  is already in use"). It also refuses an empty or stub file for `--resume` ("No conversation found"). So the file cannot be
  made ahead. The spawner passes the SDK's control lines through and holds the first user message until the CLI has
  answered `initialize`, by which point the start-up check is done. It then makes the empty file, labels it Low and passes
  the message on; the CLI appends to that file. If no answer comes in 60 s, it makes the file anyway and logs that.
  Measured on BEAST with Claude Code 2.1.x against a mock API, with the project folder refusing new files and folders,
  these all ran: a new conversation, a planted file (refused), a resume, a real /compact (the first bytes unchanged), and a
  resume after it. `memory\` was not made, and nothing failed because of it.
- **The way back** needs nobody at the machine: set `workerTranscriptLabels` to false (or remove it) and restart the
  daemon. At start, if `projects` still has the explicit Medium label, the daemon removes the deny entries, labels
  everything in it Low (walked) and `projects` itself last, and deletes the pins file ("transcript labels: off; labelled
  ... Low again"). Because `projects` is labelled last, a way back cut off half way is tried again at the next start.
- **Reverting the code** (taking this change out) is done in that order: first turn the switch off and let the daemon
  restart and log "transcript labels: off", and only then deploy the revert. Code without this file never takes the
  Medium labels and deny entries back off, and workers could not write their own transcripts.
- **Limits, accepted:** the pins and the denies are tidied only at a daemon start, so between starts a finished pinned
  conversation stays Low and a folder a Medium claude just made has no deny. A conversation a spawner starts while the
  daemon's lock runs may be labelled Medium under it (it then fails its own writes until it restarts). Hard links are not
  links to `labelTreeSync`: a Low worker cannot make one to a Medium file (that needs write access to it).
- **A host that dies before its claude** leaves that conversation Low until its next process ends.
- **Tests**: `server/transcriptLabels.test.ts`. Its real-label leg runs on the Windows CI runner (`.github/windows-tests.txt`)
  and is skipped where the test process itself runs at Low, since a fenced worker cannot set a Medium label.

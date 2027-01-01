// The portal and its machine daemons are versioned by the protocol, not by the commit (w605): a daemon from another
// commit keeps working as long as its protocol is in range. That holds only if every change to what the two send
// each other is looked at, so this test fails on any change to the messages or the launch spec until someone decides.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { OLDEST_DAEMON_PROTOCOL, OLDEST_PORTAL_PROTOCOL, PROTOCOL_VERSION } from './machineProtocol.ts';

/**
 * The protocol as last decided. When the test fails, decide which it is:
 * - both sides ignore the change safely (a new optional field, a message the other side may drop): record the new
 *   fingerprint below, protocol unchanged;
 * - an older daemon or portal would misread it: bump PROTOCOL_VERSION in machineProtocol.ts, gate the new thing on the
 *   daemon's protocol in the portal (as SANDBOX_PROTOCOL and the others are), and record both here. Raise
 *   OLDEST_DAEMON_PROTOCOL or OLDEST_PORTAL_PROTOCOL only when the other side can no longer be served at all.
 */
// w615 (no bump): the GPU Whisper's `voice` in the hello and its `voice`/`transcribe_result` messages, which an older
// portal's onMessage drops (no default case), and `transcribe`/`voice_warm`, sent only to a daemon that offered it.
// w656 (no bump): `saveWork` in the hello, an optional field an older portal ignores, and `save_work`, sent only to a
// daemon that offered it, answered by `save_result`, which an older portal never asks for and drops.
// Linux workers (no bump): `info.platform` may be 'linux'; it is typed in shared/types.ts, outside this surface. An
// older portal takes a Linux daemon for a Mac (its words say "Mac", and its ssh start/stop would try launchctl); nothing
// on the wire is misread, and a portal from this change on keeps only the platforms it knows.
// w691 (no bump): `reason: 'host_start'` on `failed`, an optional field an older portal ignores; the portal reads the
// words of an older daemon's `failed` the same way. The `waiting_on_person` tool is in the catalog a daemon offers in its
// hello, which filters what the portal gives its workers (a daemon without it is not offered the tool).
// w791 (bump to 9): `clear_batch` as a `unity` action. A protocol-8 daemon would start the sandbox's editor on an action it
// does not know, so the portal sends it only to a daemon of protocol 9 or later (BATCH_CLEAR_PROTOCOL) and refuses otherwise.
// w799 (no bump): `lingering` on a sandbox (MachineSandbox in shared/types.ts, so DaemonSandbox), an optional field an older
// portal ignores (it then may count that sandbox free, as before); an older daemon never sends it.
// w868 (no bump): `githubToken` on `switch` and `save_work`, optional: an older daemon ignores it and pushes on its own
// login, as before; an older portal never sends it, and the daemon then uses its own login.
// w896 (no bump): `workerRoot` on the launch spec's guard, optional: an older daemon ignores it and its guard does not check deletes until
// it is updated (a verified deploy updates the machines, w887); an older portal never sends it, and the guard then checks nothing.
// w936 (no bump): `mainClone` on the launch spec's guard, optional: an older daemon ignores it and its guard keeps refusing every
// command that names the main clone, as before (the worker then reports the refusal); an older portal never sends it.
// w1097 (no bump): `resumable` on `welcome` and a `resumable` message, the sessions whose temp folders survive a stop. An older
// daemon ignores both (its onMessage has no default) and sweeps as before; an older portal never sends them, and the daemon
// then sweeps as before.
// w1163 (no bump): `alwaysLoad` and `searchHint` on the launch spec's MCP tools, optional: an older daemon builds its tools
// from name and description only (no hint, every tool deferred, as before); an older portal never sends them.
// w1196 (no bump): `wakes` on `welcome` and `resumable`, the pending wake_me check-ins (ISO), optional: an older daemon ignores
// it; an older portal never sends it, and the daemon then keeps a stopped worker's leftovers only for the grace after its stop.
// w1379 (no bump): `owners` on `welcome` and `resumable`, each session of the machine with a request not closed and its requests,
// optional: an older daemon ignores it; an older portal never sends it, and the daemon's `ff-leftovers folders` then says it has no
// owners and nothing is deletable.
// w1398 (no bump): `liveView` in the hello (optional: an older portal ignores it), `live`, sent only to a daemon that offered it,
// answered by `live_result`, and `live_state`, which an older portal's onMessage drops (no default case).
// w1463 (no bump): `gh_login`, the machine's gh account and its token's scope names, which an older portal's onMessage drops
// (no default case); an older daemon never sends it, and list_machines, the brief and placement then say "not reported yet".
// w1469 (no bump): `compact` in the hello (optional: an older portal ignores it), `compact`, sent only to a daemon that offered
// it (an older daemon's onMessage has no default and drops it, so its workers are simply not compacted), and `meta` on `signal`,
// optional: an older portal emits the turn end without it, as before; an older daemon never sends it.
// w1480 (no bump): `settings` on the launch spec (the session's Claude Code settings, here a plugin turned off), optional: an
// older daemon ignores it and its workers start with the machine's plugins as before.
// w1509 (no bump): `liveViews` in the hello, the views a daemon runs (optional: an older portal ignores it; from an older
// daemon the portal gets none and asks each of its views to start again, which that daemon answers "already running" for a
// view it still has), and `materials` on a `live` start, optional: an older daemon ignores it and reports none.
// w1519 (no bump): `ghApp` in the hello (optional: an older portal ignores it) and `gh_app_tokens`, GitHub App installation
// tokens, sent only to a daemon that offered it (an older daemon never gets one; its runs keep the person's token everywhere).
// w1532 (no bump): the machine's `pause` in the hello and its `pause` message, which an older portal's onMessage drops (no
// default case); a daemon before it sends neither, and its machine is never paused.
// w1574 (no bump): `activity_config` (the machine's machines.activityPause), which an older daemon's onMessage drops (it keeps
// its pause.json's own setting; the portal then ignores its activity pauses while the setting is off), and `activity_set`
// from the tray, which an older portal drops (the tray's choice stays on that machine).
// w1600 (no bump): `benchLock` on `stats`, the machine's bench lock while a timed run holds it (machine/benchLock.ts). An older
// portal drops it (its stats handler copies `stats` and `unity` only); an older daemon sends none, so nothing waits for its lock.
// w1596 (no bump): `selfUpdate` in the hello (optional: an older portal ignores it and updates the machine over ssh), and
// `self_update` and `daemon_control`, sent only to a daemon that offered it (an older daemon never gets one), answered by
// `self_update_ack`, `self_update_report` and `daemon_control_result`, which an older portal never asks for and drops.
// w1628 (no bump): `benchQueue` on `stats`, the timed legs in the machine's bench queue (machine/benchLock.ts readBenchQueue),
// which an older portal drops (its stats handler copies the fields it knows); and `bench_priorities`, each worker's request
// priority for the queue, which an older daemon's onMessage drops (no default case): its queue then counts every ticket normal.
// w1688 (no bump): `secretEnv` on LaunchSpec, the variables whose values the vault gave the run, which an older daemon
// ignores (it masks by SECRET_ENV names, as before); a newer daemon with an older portal has none and does the same.
// w1746 (no bump): `live` op idleClose with `minutes`, sent only to a daemon whose hello offers `liveIdleClose` (an older
// daemon would take an unknown op for a start), and MachineSandbox `idleClosed`, which an older portal ignores.
// w1832 (no bump): `singleWorker` on `bench_priorities` (an older daemon writes no single_worker: its queue applies the
// turn limits), and `benchWarnings` on `stats`, the holders the queue warned (an older portal drops the field, and the
// holder still sees the warning in its own command output).
// w1835 (no bump): `bench` on `stats`, the bench queue's mode, holders and waiters, which an older portal drops (it copies
// the stats fields it knows); a newer portal with an older daemon gets none and shows no bench line.
// w1861 (no bump): `noTimedRuns` on `bench_priorities` (an older daemon writes no no_timed_runs: its queue takes timed
// tickets as before, and placement still sends timed work elsewhere); an older portal sends none.
// w1874 (no bump): `session` on a `unity` clear_batch, the asking worker's, for the reaper's owner rules. An older daemon
// ignores it and keeps the old rules; a newer daemon asked by an older portal gets none and does the same.
// w1894 (no bump): `personPlay` on `bench_priorities`, the machine's machines.personPlay (an older daemon drops it and looks
// for no person's game), and `personPlay` on `stats`, a person playing there now, which an older portal drops (it copies the
// stats fields it knows) and so holds nothing; a newer portal with an older daemon gets none and holds nothing either.
// w1839 (no bump): `live` ops stage and restage with `stage`, and `stage` on a start, sent only to a daemon whose hello offers
// `liveRestage` (an older daemon would take an unknown op for a start; one given a start with a `stage` ignores it), `stage` on
// the views a hello lists, and the daemon's `live_staged`, which an older portal drops (no default case).
// w1839 part 2 (no bump): `live` op keep with `material` and `name`, sent only to a daemon whose hello offers `liveKeep` (an older
// daemon would take an unknown op for a start), and `liveKeep` in the hello, which an older portal ignores.
// w1946 (no bump): `timedRuns` and `timedActive` in the hello (an older portal ignores them), `timed_run` and `timed_run_upload`,
// sent only to a daemon whose hello offered `timedRuns` (an older daemon never gets one), and the daemon's `timed_run_status`,
// `timed_run_done` and `timed_run_result`, which an older portal never asked for and drops (no default case).
// w1969 (no bump): `timedAsk` on `bench_priorities` (an older daemon drops it: it writes no timed_ask mark, and its own guard,
// which is as old, asks nothing), `timed` on each BenchPriority (an older daemon writes it into priorities.json, where nothing
// reads it), and the `timed_place` worker tool (an older daemon's catalog has no schema for it, so its workers are not offered
// it; nothing there asks for it either). A newer daemon with an older portal gets no mark and asks nothing.
// w1996 (no bump): `bench_hours`, a daemon's exclusive-bench cost per UTC hour (at connect and hourly), which an older portal's
// onMessage drops (no default case); an older daemon never sends it, and portal_logs bench_hours then has no hours for it.
// w2014 (no bump): `readChainNudge` on LaunchSpec, a pilot worker's PostToolUse hook; an older daemon ignores the field (its
// workers then run as the control arm with the pilot's prompt mark), and a newer daemon with an older portal never gets it.
// w2218 (no bump): `timed_run_cancel`, the portal stopping a timed run it no longer waits for; an older daemon drops it (its
// onMessage switch has no default case, machine/daemon.ts), and its run then ends as before; an older portal never sends it.
// w2459 (no bump): `steam_client`, the machine's Steam client, which an older portal's onMessage drops (no default case), and
// `steam` on request_pair, which an older daemon's catalog does not offer its workers; the portal then reads it from the words.
// Its optional `desktop` (locked or not) the same way: an older daemon sends none, which locks no computer out; and `menus` on
// request_pair, read from the words where an older daemon's catalog lacks it.
// w3328 (no bump): LaunchSpec `diskCleanup`, a clean-up request's worker passing the low-disk gate; an older daemon ignores it
// (the worker waits at the gate as before), and an older portal never sends it.
// w3670 (no bump): LaunchSpec guard `daemonReads`, the daemon's folder a worker reads its logs in; an older daemon ignores it (its
// workers stay fenced out of the whole folder, as before), and an older portal never sends it.
// w3673 (no bump): `interrupt` carries an optional `id`, answered by `interrupt_result`; an older daemon ignores the id and
// never answers (interrupt_agent says so after INTERRUPT_ANSWER_MS), and an older portal sends none, so it is never answered.
// w3686 (no bump): the `tempSize` signal (SignalName), a worker's temp folder over its threshold, arg { total, biggest, step }; an older
// portal re-emits it with no listener, and an older daemon or host never sends it (an older daemon under a newer host drops it: it
// forwards only the names it knows).
// w3712 (no bump): `fast` on `transcribe`, a live dictation pass decoded greedily; an older daemon builds its Whisper ask
// field by field and drops it (a full decode, only slower), and an older portal never sends it.
// w3715 (no bump): `bench_revoke`, the portal taking back a bench ticket an idle worker's work holds; an older daemon drops it
// (no default case), so the ticket is held as before until the leftovers or its owner end it; an older portal never sends it.
// w3939 (no bump): `labFixtures` in the hello, `lab_fixture`/`lab_fixture_upload`, sent only to a daemon that offered it, and their
// answers `lab_fixture_result`/`lab_fixture_sent`; an older portal ignores the hello field and drops the answers (no default case),
// and an older daemon is never sent either.
// w17 (no bump): `guard.privacy` in the launch spec, the worker privacy guard; an older daemon ignores the field and its
// workers run without the guard until it is updated.
// w4601 (no bump): `playerCache` on `stats`, the ready players of the daemon's shared player cache; an older portal copies only the
// fields it knows and drops it, and an older daemon never sends it (its pair legs are placed as before, without the cache).
// w4608 (no bump): `seatSessionIds` on `switch`, the agents on an agent seat in that sandbox, whose turns do not hold a switch; an older
// daemon ignores the field and waits on them as before, and an older portal never sends it.
// w4674 (no bump): `ssh` on the hello's layout, whether the worker install set up the portal's ssh (root.json); an older portal
// drops the field, and an older daemon never sends it, so the portal keeps what the record knew.
// w4672 (no bump): `self_update_offer`, the hello's `selfUpdate` sent later by a daemon whose install record was unreadable at
// its hello (its Dev Drive not yet attached); an older portal drops it (no default case), and an older daemon never sends it.
// w4922 (no bump): `test_history`, a local test run's record from a sandbox's Library/FFTestHistory spool, and its answer
// `test_history_ack`; an older portal drops the record (no default case), so the daemon keeps the file and sends it again every 30
// minutes until a newer portal acks it, and an older daemon never sends one, so it is never acked.
// w4922 (no bump): `test_history_started`, a running file's first sight, so the portal tags the run with its sandbox's
// workers then; it has no answer, an older portal drops it (no default case) and tags by the record as before, and an older
// daemon never sends one.
// w5067 (no bump): `save_work.holdPush`, the side branch a release save pushes to while the branch's PR CI runs; an older
// daemon ignores the field and pushes to the branch as before.
// w5068 (no bump): `switch.holdPush`, the same hold for the push of unpushed commits before a switch; an older daemon
// ignores it and pushes to the branch as before.
// w5333 (no bump): `LaunchSpec.writeLock`, the Linux write lock's launcher arguments; set only by a daemon whose
// daemon.json has `writeLock` (off by default), and a launch that lacks it starts claude unlocked as before.
// w5333 (no bump): `LaunchSpec.fence`, the Mac worker write fence. The daemon sets it for its own agent host; the portal
// never sends it, and an older agent host ignores it and runs claude unfenced (the setting is off by default).
// w5546 (no bump): `daemon_control` actions `read-fence-off`/`read-fence-on`, the hello's `readFenceSwitch`, and
// `LaunchSpec.fence.readAllowed`/`readOff`. The portal sends a read-fence action only to a daemon whose hello offers the
// switch (an older one took any action but restart as an unload), `read-fence-warn` among them (lockout review); an older portal ignores the hello field; an older agent
// host ignores the fence's read fields and runs the write fence alone.
// w5555 (no bump): `worker_fence`, the daemon's worker fence state. An older portal's switch has no case for it and drops
// it (the fence then holds workers without the alert); an older daemon never sends it.
// w5546, w5555, w5554 and w5576 merged together.
// w5576 (no bump): `portalPin` in the hello, the portal hosts the daemon follows and what pinning would refuse; an older
// portal ignores it, and an older daemon sends none (list_machines says so).
// w5554 (no bump): signal `workerCap`, a worker's host hit a cap and ended its tools; an older portal re-emits it with no
// listener, as it does `tempSize`, and an older daemon or host never sends it.
// w5546 merged with w5551 too.
// w5554 (no bump): `LinkUpdateFlags.workerCaps` (off, warn or enforce), the worker caps' mode; an older daemon ignores the
// field and keeps its own (it has no caps at all before w5554), and an older portal never sends it. The signal's arg gained
// the optional `warn` and `kernel` flags: an older portal reads neither.
// w5702 (no bump): `LinkUpdateFlags.transcriptLock` (on or off), the Linux transcript lock's switch; an older daemon ignores
// the field and an older portal never sends it. The same fingerprint also covers LaunchSpec.writeLockTranscripts (w5702, optional).
// w5551 (no bump): `steamUpload` in the hello, `steam_upload` and its answer `steam_upload_state`; the portal sends a job only
// to a daemon whose hello offered it, so an older daemon never gets one (the tool says that computer cannot upload yet), and
// an older portal never sends one and drops the hello field.
// w5640 (no bump): `steamInstall` in the hello; `steam_upload` takes action `install` and `account`. The portal sends install
// only to a daemon whose hello offered steamInstall, and an older daemon ignores `account`.
// w5703 (no bump): LaunchSpec `transcriptLabels`, set by the machine's own daemon for its own agent host; an older host
// ignores it (the conversation is then not labelled, as with the switch off).
// w5916 (no bump): `runner_hold` both ways (the portal's hold for the daemon's CI runners, the daemon's report); neither
// onMessage switch has a default, so an older daemon ignores the hold (its runners take jobs as before) and an older portal
// drops the report.
// w5924 (no bump): `lightFolders` in the hello; MachineSandbox `kind: 'light'`; sandbox op delete takes `force`. The portal
// makes and deletes light folders only on a daemon whose hello offered lightFolders, so an older daemon never gets one, and an
// older portal never asks and shows a light folder (if any) as a sandbox.
// w5912 (no bump): `ffuSlots` on `stats`, optional; an older portal drops it and an older daemon never sends it (the machine
// page then shows no ffu slots section).
// w5972 (no bump): `agents` (the daemon's census of the agents it counts against its caps) on `stats`, optional; an older
// portal drops it and an older daemon never sends it (the portal then warns of no count mismatch for that machine).
// w6050 (no bump): `tmpWriteFence` ('warn' | 'on') on the launch spec's guard, optional; an older daemon ignores it (its
// workers then only warn after the run), and an older portal never sends it (launch.ts then reads it as warn).
// w5920 (no bump): `ffuSlotFence` ('warn' | 'on') on the launch spec's guard, optional; an older daemon ignores it (its workers
// then only get w5885's note after the run), and an older portal never sends it (launch.ts then reads it as warn).
// w11665 (no bump): `guardErrors` ('warn' | 'on') on the launch spec's guard, optional; an older daemon ignores it (a call
// whose guard throws goes ahead there), and an older portal never sends it (launch.ts then refuses such a call).
// w6266 (no bump): the 'junctionRm' signal { line } (a Windows worker's junction rm warning); an older portal re-emits it with no
// listener, and an older daemon or host never sends it.
// w6727 (no bump): `steam_start` / `steam_start_result` and `steamStart` in the hello, optional; the portal sends steam_start only
// to a daemon whose hello offered steamStart, so an older daemon never gets one, and an older portal never sends it (so a
// daemon never answers it).
// w6792 (no bump): the 'self_reboot' message { selfReboot } (whether the machine reboots itself when its daemon stays stuck);
// an older portal drops it (onMessage has no default case), and an older daemon never sends it (the panel then shows none).
// w7002 (no bump): the 'machine_config' message { machineConfig } (its machine config report again, once the daemon's
// trust check of the file is done); an older portal drops it (no default case), and an older daemon never sends it (its
// hello's report then stands, with no mode: read as warn).
// w6998 (no bump): `move_rescue` / `move_rescue_result` and `moveRescue` in the hello, optional; the portal sends move_rescue
// only to a daemon whose hello offered moveRescue (canMoveRescue), so an older daemon never gets one (the move then goes on
// with no rescue, journalled at "warn"), and an older portal never sends it. Its optional `branch` (the w7016 review, H1) came
// before any daemon ran it. Its enforce stage (no bump): move_rescue's optional `maxBytes` (an older daemon packs under its own
// caps) and the rpc's optional `rescue` (the move_rescue call a publish serves; an older portal answers it as before, and an
// older daemon never sends it). The hello's optional `moveRescueSave` (the second review, M2): a daemon without it is read at
// "warn", and an older portal ignores it.
// w7038 (no change): the daemon sends w7002's 'machine_config' also when its report changed since the last one sent.
// w7002 enforce (no bump): `machine_config_portal` { values } to the daemon (the portal's values for its machine config
// file's portal section); an older daemon drops it (no default case): the portal still takes the file's values, and a person's
// change stays in its record, shown as not yet in the file. The report's optional `writeError` is dropped by an older portal's sanitizer.
// w7002 review 4 (no bump): machine_config_portal's optional `seq` and the report's optional `portalSeq` (the last one the
// daemon is done with); an older daemon sends none, and the portal then counts a write done once the file shows it.
// w7026: hello's optional bootedAt (an older portal ignores it; an older daemon's hello without it is resent as before).
// w7093 (no bump): the 'baseline' message { baseline } (its machine baseline again, when a helper read the hello went
// without finished, and every hour); an older portal drops it (no default case), and an older daemon never sends it (its
// hello's baseline then stands until the next reconnect, as before).
// w7104 (no bump): the 'signal' message's optional `pos` { host, at } (which host start sent it, and where its line ends in
// out.jsonl), so the portal drops a signal a restarted daemon forwards again; an older portal ignores the field (the signal
// then goes on as before, once or twice), and an older daemon never sends it (the portal then dedupes nothing).
// w6998 merged with w7002's enforce stage, w7026, w7093 and w7104 (no bump): the optional fields and messages above, together.
// w7100 (no bump): cleanup_config's optional `checkoutPin` ("warn" or "enforce", server/checkoutPin.ts); an older daemon keeps
// it with the rest of the config and reads nothing from it (its saves warn, as w7089), and a daemon given none by an older
// portal reads "warn".
// w7650 (no bump): `ffu_runner_adopt` / `ffu_runner_adopt_result` and `runnerAdopt` in the hello, optional; the portal sends
// ffu_runner_adopt only to a daemon whose hello offered runnerAdopt, so an older daemon never gets one, and an older portal
// never sends it (so a daemon never answers it).
// w7722 (no bump): `portal_ssh` (portal to daemon, at connect: its key's public base64, its tailnet addresses, warn) and
// `portal_ssh_audit` (daemon to portal, hourly: one summary line), both new and warn only; an older daemon has no case
// for portal_ssh and drops it, and an older portal has none for portal_ssh_audit and drops it.
// w7957 (no bump): `mode` ("warn" | "enforce") on `portal_ssh` and an optional `mode` on `portal_ssh_audit`; additive.
// w8067 (no bump): `junctionRmFence` ('warn' | 'on') on the launch spec's guard, optional; an older daemon ignores it (its
// workers only warn, as in w6266), and an older portal never sends it (absent: warn).
// w8091 (no bump): `disk_usage_now` (portal to daemon) and `disk_usage_result` (daemon to portal), both new; an older daemon
// has no case for disk_usage_now and drops it (the portal's disk_usage tool times out after 30 s and says the daemon is
// older), and an older portal never sends it.
// w8417 (no bump): `longRuns` on `stats` (daemon to portal): the live agents a night runs under, optional; an older portal
// drops it, and from an older daemon none comes, so the portal holds no move (as before).
// w11689 (no bump): `long_runs` (daemon to portal, new) and `longRunsUnknown` on `stats` (optional): an older portal drops both
// and reads `longRuns` on stats as before; from an older daemon neither comes.
// w8518 (no bump): `remove_gone_now` (portal to daemon) and `remove_gone_result` (daemon to portal), both new; an older daemon
// has no case for remove_gone_now and drops it (the worker's firewall_remove_gone ends at its 22-minute limit saying the
// daemon is older), and an older portal never sends it.
// w8920 (no bump): `eval_cost` (daemon to portal, new): what an ff-eval run spent, for the session's request; an older portal has
// no case for it and drops it (the run is not charged), and an older daemon has no eval/run route, so none comes.
// w8913 S3 (no bump): `childDaemons` on hello (daemon to portal, optional), `project_assign`, `project_unassign` and
// `project_sync` (portal to daemon, new) and `project_rollout` (daemon to portal, new). An older portal drops the hello
// field and never sends project_*, so no child starts and no project_rollout comes; an older daemon says no
// childDaemons, so the portal sends it none of project_*, and assigning a machine to a project there
// is refused as needing an update.
// w8913 S4 (no bump): `projects` on `stats` (daemon to portal, optional, only while children run): an older portal drops it,
// and an older daemon sends none, which the hub reads as no other project there.
// w8913 S5a (no bump): `cellSecrets` on hello (daemon to portal, optional), `cell_secret` (portal to daemon, new) and
// `cell_secret_saved` (daemon to portal, new). An older daemon says no cellSecrets, so the portal sends it no secret and the
// admin is told its daemon needs an update; an older portal drops the hello field and cell_secret_saved, and never sends one.
// w8934 (no bump): LaunchSpec.guard ownerOnlyRepos (portal to daemon, optional). An older daemon ignores it, so its member-driven
// workers are not refused FF Factory pushes until it updates (the automatic update after a deploy); an older portal never sends it.
// w8946 (no bump): `fullProfileChild` on hello (daemon to portal, optional) and `profile` on `project_assign` (portal to daemon,
// optional). An older portal ignores fullProfileChild and never sends profile; an older daemon sends no fullProfileChild, so the
// hub refuses/defers full-profile assignment until the daemon updates.
// w11545 (no bump): `fullProfileShared` on hello (daemon to portal, optional). An older portal ignores it; an older daemon omits it
// and the hub refuses it every full-profile assignment.
// w11880 (no bump): `multiFullProfile` on hello (daemon to portal, optional). An older portal ignores it; an older daemon omits it
// and the hub refuses assigning a second or non-hub full-profile project until the daemon updates.
// w5616 stage 3 (no bump): LaunchSpec.ffuWorker (portal to daemon, optional) and DaemonSettings.ffuSlotLease 'start'. An older
// daemon ignores ffuWorker, so its ffu workers take their slot themselves as before; an older portal never sends it, and a daemon
// only runs 'start' once its own update wrote it (the update's flag parser is the new code's).
// w5616 enforcing slot fence (no bump): LaunchSpec.writeLockSlotClaude (optional), which the daemon sets on its own launches
// (runSpec) and the portal never sends; an older daemon never sets it.
// w9269 (no bump): `process_throttle` (daemon to portal, new): ci_first lower/raise and bench_quiet suspend/resume events for a
// session; an older portal has no case for it and drops it, and an older daemon never sends it (portal_logs process_throttle stays empty).
// w9491 (no bump): `fresh` on `send` (portal to daemon, optional): the weekly Gemini cap moved a worker to Claude, so its
// daemon drops the stored conversation id and starts a new one. An older daemon ignores it and tries the Gemini id, which the
// w9304 lost-conversation heal answers with a hand-off; an older portal never sends it.
// w9530 (no bump): `lightCap?: boolean` on `hello` (daemon to portal, optional): advertises that the daemon enforces the 2x
// total agent cap for light-agent headroom while keeping game sandboxes at the base cap. An older portal ignores it; an older
// daemon omits it and the portal stays at the base cap for that machine.
// w9551 (no bump): `ci_runner_plan` (portal to daemon, new) and `ci_runners` (daemon to portal, new), the ci_runners setting's
// plan and each runner's live state. Neither switch has a case for an unknown type, so an older daemon drops the plan (its
// runners keep running as before, w8413's code defaults included) and an older portal drops the report; an older daemon never
// sends a report, so the portal never plans for it.
// w9596 (no bump): `renameSandbox?: boolean` on `hello` (daemon to portal, optional) and `sandbox` op `rename` (portal to
// daemon, sent only to a daemon offering `renameSandbox`, answered by `sandbox_result`). An older portal ignores `renameSandbox`
// and never sends `rename`; an older daemon omits `renameSandbox` and the portal refuses `rename_sandbox` until it updates.
// w9691 (no bump): `usage_sample` and `usage_history_sync` (daemon to portal, new): 10-minute machine usage samples for
// portal_logs usage_history / system_status history mode. An older portal has no case for them and drops them; an older daemon
// never sends them (usage history stays empty until it updates).
// w9771 (no bump): `workBars?: WorkBars` on `bench_priorities` (portal to daemon, optional): pushes per-machine work bars
// (noBuildWork, noLoadTests, noGpuWork) to priorities.json so the daemon's guard enforces them locally. An older daemon
// ignores workBars; an older portal omits it and the daemon leaves work_bars unset.
// w9813 (no bump): `gh_permit`, `gh_done`, `gh_runs` and `gh_jobs` (daemon to portal, new rpc methods for the GitHub throttle
// and ff-runs). An older portal answers them as unknown and the gh shim runs gh unthrottled (it fails open); an older daemon
// never sends them.
// w10137 (no bump): `claudeSmoke` in the hello (optional: an older portal ignores it), `claude_smoke`, sent only to a
// daemon that offered `claudeSmoke`, answered by `claude_smoke_result`, which an older portal never asks for and drops.
// w10073 (no bump): `ffuQueued?: number[]` on `welcome` and `resumable` (portal to daemon, optional): priority ranks of
// portal-queued FFU requests for machine-side ffu-slot contention. An older daemon ignores it; an older portal omits it.
// w10337 (no bump): `cleanup_room` (portal to daemon): FFU work was just refused there for disk space, run a low-space pass now.
// Nothing answers it. An older daemon's switch has no such case and drops it, so its passes stay on their timer; an older portal never sends it.
// w10659 (no bump): `lightRetire?` in the hello and `retire?` on the `sandbox` delete op (portal to daemon), both optional. An older
// daemon offers no lightRetire, so it is never asked to retire; an older portal ignores the first and never sends the second.
// w10802 (no bump): `childManaged?: boolean` on `hello` (daemon to portal, optional): marks an S3 child daemon managed by its
// parent so a project cell's MachineRollout skips it. An older portal ignores it; an older daemon omits it and the cell falls back.
// w10895 (no bump): `lightLimit?: number` on `welcome` and `resumable` (portal to daemon) and `leavings?` on `sandboxes` (daemon to
// portal), all optional. An older daemon ignores the limit and keeps what deleted light folders left; an older portal never sends
// it, so the daemon judges nothing more left over, and ignores `leavings`.
// w10899 (no bump): `ffu_slot_count` (portal to daemon, new): how many ffu build slots the computer may have, sent at each connect
// and when the setting changes. An older daemon's switch has no such case and drops it: it keeps 4, and the portal reads its
// report under the count. An older portal never sends it: the daemon keeps the count its file holds, or 4.
// w10898 (no bump): `ci_memory` (portal to daemon, new) and `ciMemory?` on `stats` (daemon to portal): the memory marks for builds
// beside a CI job. An older daemon drops the message, keeps its built-in marks and reports none, which the read-back says; an
// older portal never sends it and ignores the report: the daemon keeps the marks its file holds, or its default.
// w10894 (no bump): `agentLimit?: number` on `welcome` (portal to daemon, optional): the machine's one agent limit, every agent one
// slot. An older daemon ignores it and doubles maxSessions for light agents, so it is only laxer than its portal, which holds
// the limit; an older portal omits it and the daemon keeps that portal's total (shared/agentBudget.ts limitOfWelcome).
// w10944 (no bump): `player?` in publish_attachment's rpc args (daemon to portal) and `publishedPlayer?` on fetch_attachment's answer.
// An older daemon sends no `player`, so its players are not marked and go to an Inbox; it is sent a changed name for an unmarked
// player file, so it does not install it. An older portal ignores the first and never sends the second: the file goes to the Inbox.
// w11838 (no bump): `checkPlayer?` in publish_attachment's rpc args (daemon to portal) to reuse an already-published player before
// packing. An older portal answers 400 ("sha256: ...") and the daemon falls through to pack and upload; an older daemon never sends it.
// w10896 (no bump): `over?` and `saved?` on the `sandbox` delete op (portal to daemon), both optional. An older daemon ignores
// both: it deletes or refuses by its check as before, and its refusal carries no mark, so the portal files nothing for it. An older
// portal sends neither.
// w10894 (no bump): `lightCap` left `hello`. A daemon that omits it is one an older portal takes no queue waiter off the count of,
// which is what this daemon counts too; this portal reads it from no daemon, and an older daemon that still leaves its waiters
// uncounted is only laxer than its portal, which holds the limit.
// w10940 (no bump): `reason?: 'scan-timeout'` on `self_update_ack` (daemon to portal, optional). An older portal ignores it and
// treats the refusal as before; an older daemon omits it, and the portal reads its old text (machineLink.ts updateRefused).
// w11634 (no bump): `planWhy?` and `via?: 'main'` on `ci_runners`' report (daemon to portal), both optional, and a project's daemon now
// sends the main daemon's report. An older portal drops the two fields and shows the state; an older daemon sends neither, and a
// project's portal marks the reading it has as old.
// w11175 (no bump): `timedSent?: string[]` on `welcome` (portal to daemon, optional). An older daemon ignores it; an older portal omits it,
// and the daemon then keeps every old timed run (server/smallLeavings.ts).
// w10897 (no bump): optional `looseFor` and `loose` on the light folder delete. An older daemon ignores both and refuses a folder
// with files outside every repository, as before; an older portal sends neither, and this daemon then copies nothing.
// w11267 (no bump): `heavyBar?` on `bench_priorities` (portal to daemon, optional): the portal's workers that take no new build slot
// there. An older daemon ignores it and hands out slots as before; an older portal never sends it, and this daemon then bars nobody.
// w11596 (no bump): `heavyBar.keeps?` (portal to daemon, optional): the slot line is kept, and until when. An older daemon ignores
// it and refuses a take with exit 3, as for a bar with no end; an older portal never sends it, and this daemon then does the same.
// w11174 (no bump): `mayReturn?` on `welcome` and `resumable` (portal to daemon, optional). An older daemon ignores it; an older
// portal omits it, and this daemon then ends no program of a closed worker by nodePass.
// w11336 (no bump): `gh_merge` removed (pair testing retired). An older daemon still sending `gh_merge` gets "not available to
// this session" and fails open so merges proceed as before; an older portal never receives it from a new daemon.
// w11377 (no bump): optional `savedLoose` on `sandbox` delete (portal to daemon) and optional `looseFiles`/`onlyLoose` on
// `sandbox_result` (daemon to portal). An older daemon omits `looseFiles` and ignores `savedLoose` (keeping the folder); an
// older portal ignores `looseFiles`/`onlyLoose` and never sends `savedLoose`.
// w11479 (no bump): `pr_clash` on `rpc` (daemon to portal): ff-pr merge's clash check. An older portal answers "not available to
// this session" and the merge goes ahead unchecked, as before; an older daemon never sends it.
// w11697 (no bump): `pr_clash`'s `ask` also answers `stale` (the stale files check's switch), and it takes the ops `stale` and
// `stale-open`. An older portal's answer has no `stale`, so ff-pr skips that check; an older ff-pr ignores the field.
// w11759 (no bump): `eval_agy` on `rpc` (daemon to portal): the Google sign-in for ff-eval moveTrial. An older portal answers "not
// available to this session" and the run is refused; an older daemon has no moveTrial and never sends it.
// w11194 (no bump): `saidDone?` on `welcome` and `resumable` (portal to daemon, optional). An older daemon ignores it; an older
// portal omits it, and this daemon then checks every closed worker's temp folder for unsaved work, as before.
// w11505 (no bump): `ownTemp`, optional, in the update flags (portal to daemon) and in LaunchSpec (daemon
// to its own agent host). An older daemon ignores the setting and its workers start as before; an older portal never sends it.
// Later (no bump): the LaunchSpec field is gone again (the temp root's label does it, machine/tempRootLock.ts). Only a daemon and its own
// agent hosts used it; a host that still runs keeps what it started with. The update flag is unchanged.
// w11589 (no bump): `sandboxRootLock`, optional, in the update flags (portal to daemon). An older daemon ignores it and its sandboxes
// root stays as it is; an older portal never sends it, and the daemon keeps its own setting (warn when unset).
// w11592 (no bump): `ffuSlotsLock`, optional, in the update flags (portal to daemon): the same for `<root>/ffu-sandboxes`.
// w11545 (no bump): `partKnown?` on `welcome` (portal to daemon, optional): workers whose requests are partly in another portal. An
// older daemon ignores it and judges them as before; an older portal omits it, and this daemon then takes each worker it names as known.
// w11545 (no bump): `project_unassigned` (daemon to portal): the project is off this computer. An older portal ignores it (it forgot
// the computer when it asked); an older daemon never sends it, and the portal then forgets the computer at once, as before.
// w11545 (no bump): `removed?` on `welcome` (portal to daemon, optional). An older daemon ignores it and stops every agent the welcome
// does not name, as before; an older portal omits it, and this daemon then leaves such an agent running.
// w11545 (no bump): `agents_hold` (portal to daemon): a person's hold on new agents, for the other portals' daemons on the computer. An
// older daemon ignores it; an older portal never sends it, and only the portal's own agents are then held, as before.
// w11548 (no bump): `childFenced`, optional, in LaunchSpec: a project's light child daemon sets it for its own agent host, and
// drops one that came from a portal. No portal sends it; an older daemon or host ignores it.
// w11563 (no bump): `split?` on `remove` (portal to daemon, optional): the worker has requests in another portal too, so what it left stays.
// An older daemon ignores it and removes as before; an older portal omits it, and `partKnown` of the welcome still names such a worker.
// w11545 (no bump): `handedOver?` on `sandboxes` (daemon to portal, optional): the project whose child daemon has these folders now. An
// older portal ignores it and keeps its list; an older daemon never sends it, and nothing is then marked for another computer.
// w11555 (no bump): `gitLaunch`, optional, in LaunchSpec (daemon to its own agent host only). A daemon refuses one a cell sends
// (machine/childRuns.ts DAEMON_ONLY); an older agent host ignores it, and a daemon that fences its runs adopts no such host.
// w11579 (no bump): `rootFence`, optional, in LaunchSpec (daemon to its own agent host only). A daemon drops one a portal sends
// (machine/childRuns.ts DAEMON_ONLY); an older agent host ignores it, and a project's daemon then stops that host and starts it anew.
// w11600 (no bump): `by?` on `remove` and on `sandbox` delete, and `lose?`, `githubToken?`, `holdPush?` on that delete (portal to daemon,
// all optional). An older daemon ignores them and deletes as before, with no log line; an older portal omits them: this daemon then says
// "the portal" asked, and saves with the computer's own git login.
// w11617 (no bump): `noPlayers?` in `workBars` of `bench_priorities` (portal to daemon), the no-game-players hold. An older
// daemon ignores the field (its guard then lets a player started by hand through, as before) and an older portal never sends it.
// w11573 (no bump): `projectForce?` on hello (daemon to portal), `force?` on `project_unassign` (portal to daemon, sent only to a
// daemon that offered it) and `project_leaving` (daemon to portal, new: what a disconnect waits for). An older portal ignores the
// first and the last and never sends `force`; an older daemon sends neither, and the page then offers no forced disconnect there.
// w11633 (no bump): `own_github` (portal to daemon), the vault token for the daemon's own git and gh, sent only to a daemon whose
// hello offered `ownGithub`; an older portal ignores the offer and sends none, and the daemon then uses the computer's login and
// says so in its log. `gh_login` (daemon to portal) is gone: this portal drops an older daemon's, an older portal misses it.
// w11640 (no bump): `ffu_slots_clear` (portal to daemon) and its answer `ffu_slots_cleared`: machine_cleanup's ffu_slots. A new message, not
// a field of `cleanup_now`, so that an older daemon ignores it and removes nothing (the call times out and says so) instead of running a
// whole pass; an older portal never sends it.
// w11647 (no bump): `mark` (daemon to portal) and `marked` (portal to daemon), and `marks?` on `welcome`: transcript lines the portal has on
// its disk. An older portal sends no `marks`, and this daemon then sends no `mark` and counts a line as delivered once sent, as before; an
// older daemon ignores `marks` and never sends a `mark`, so it is never answered.
// w11680 (no bump): `computer_files_now` (portal to daemon) and `computer_files_result` (daemon to portal), both new; an older daemon
// has no case for it and drops it (the portal's list then says that computer did not answer, and nothing is removed there), and an
// older portal never sends it.
// w11567 (no bump): `gone` on `project_sync`, optional: the projects the portal says this machine no longer serves. An older
// daemon ignores it and unassigns what the list lacks, as before; an older portal never sends it, and a newer daemon then keeps
// a child the list lacks (its credential is revoked at the portal all the same).
// w11648 (no bump): `steadySlotTrim` on `cleanup_config`, optional. An older daemon ignores it and has no such trim; an older portal
// never sends it, and a newer daemon then takes it as "on", which does something only with steady_ffu.
// w11705 (no bump): `sweep` on `sandbox` delete, optional: the workers of a finished light folder. An older daemon ignores it and deletes
// by its own checks, as before; an older portal never sends it, and a newer daemon then does the same.
// w11735 (no bump): `liveOnly` on LaunchSpec, on the daemon's hello, and `uuid` on `failed`, all optional: a message that may only go to a
// process running there. The portal sends such a spec only to a daemon whose hello says it knows it; for an older daemon the message
// waits at the portal, as before. An older portal ignores the hello's field and never sends such a spec.
// w11751 (no bump): `standingAgy` on the daemon's hello, optional: it holds a standing agent on the Antigravity CLI to its rules. The portal
// starts such a run on Claude only where the hello does not say it; an older portal ignores the field and never starts one on agy.
// w11747 (no bump): `mcpAllow` on the launch spec, optional; an older daemon ignores it (its workers then load every MCP server
// their home names, as before), and an older portal never sends it. Its value 'connectors' came before any deploy of the first.
// w11745 (no bump): `pending?` on `stop` (portal to daemon): a stop on purpose drops the messages still on their way to starting that
// session, answered with `failed`. An older daemon ignores it and starts them, as before (the portal then settles the stray start);
// an older portal never sends it.
// w11762 (no bump): `rebuildableCaches` on `cleanup_config` (portal to daemon) and `hold`/`keptBy` on `cleanup_log`, all optional. An
// older daemon ignores the setting and clears nothing under a staleOutput hold, as before; an older portal never sends it (a new
// daemon then reads `on`) and drops the two fields.
// w11526 (no bump): `placed` on the `sandbox` delete, optional: whether a folder kept only for where its repositories are may go. An older
// daemon ignores it and only says what it would do, as before; an older portal never sends it, and a new daemon then does the same.
const DECIDED = { protocol: 9, fingerprint: '2034730c8475ca27' };

/** The messages (machineProtocol.ts from DaemonSandbox on) and the launch spec (launch.ts LaunchSpec), without comments or spaces. */
function protocolSurface(root = path.join(import.meta.dirname, '..')): string {
  const proto = fs.readFileSync(path.join(root, 'server/machineProtocol.ts'), 'utf8');
  const launch = fs.readFileSync(path.join(root, 'server/launch.ts'), 'utf8');
  const from = proto.indexOf('export type DaemonSandbox');
  const spec = /export interface LaunchSpec \{[\s\S]*?\n\}/.exec(launch)?.[0];
  assert.ok(from >= 0 && spec, 'the protocol types moved: point protocolSurface at them again');
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/\s+/g, '');
  return strip(proto.slice(from)) + '\n' + strip(spec);
}

test('w605: the portal-daemon protocol changed only with a decision (a bump, or a recorded fingerprint)', () => {
  const fingerprint = createHash('sha256').update(protocolSurface()).digest('hex').slice(0, 16);
  assert.equal(
    `${PROTOCOL_VERSION} ${fingerprint}`,
    `${DECIDED.protocol} ${DECIDED.fingerprint}`,
    'What the portal and its daemons send each other changed (server/machineProtocol.ts, LaunchSpec in server/launch.ts). ' +
      'If an older daemon and portal still work with it, record the new fingerprint in machineProtocol.test.ts; if not, bump PROTOCOL_VERSION and gate it (see DECIDED).',
  );
});

test('w605: the protocol range keeps the previous protocol working on both sides', () => {
  assert.ok(OLDEST_DAEMON_PROTOCOL <= PROTOCOL_VERSION - 1, 'the portal still drives a daemon one protocol behind');
  assert.ok(OLDEST_PORTAL_PROTOCOL <= PROTOCOL_VERSION - 1, 'a daemon still serves a portal one protocol behind');
});

test('w605: comments and layout are not the protocol', () => {
  const dir = fs.mkdtempSync(path.join(import.meta.dirname, '..', '.tmp-protocol-'));
  try {
    fs.mkdirSync(path.join(dir, 'server'));
    const real = path.join(import.meta.dirname, '..');
    const proto = fs.readFileSync(path.join(real, 'server/machineProtocol.ts'), 'utf8');
    const launch = fs.readFileSync(path.join(real, 'server/launch.ts'), 'utf8');
    fs.writeFileSync(path.join(dir, 'server/launch.ts'), launch);
    fs.writeFileSync(path.join(dir, 'server/machineProtocol.ts'), proto.replace("| { type: 'status_now' }", "/** reworded */\n  |   { type: 'status_now' }  // and a note"));
    assert.equal(protocolSurface(dir), protocolSurface(real));
    fs.writeFileSync(path.join(dir, 'server/machineProtocol.ts'), proto.replace("| { type: 'status_now' }", "| { type: 'status_now'; now?: boolean }"));
    assert.notEqual(protocolSurface(dir), protocolSurface(real));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

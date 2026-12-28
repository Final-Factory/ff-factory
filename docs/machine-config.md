# The machine config (w6949)

lothsahn, 2026-11-29: "All differences between machines should be recorded in the config files. There shoudln't be
differences outside there--that way the install can take thge config and setup the machine", and "The config file
should be stored on the machine, but outside the V:. It should be located on the main drive where config files should go
for a program based on the OS".

Each worker has one `machine.json`. It holds every value chosen for that machine. The installer and every update are to
read it and bring daemon.json and the machine in line with it. Code: `shared/machineConfig.ts` (schema, path, compare)
and `machine/machineConfig.ts` (the daemon's read). Tests: `machine/machineConfig.test.ts`.

This file is the only place machines may differ (lothsahn, w6996: "We need to have our workers look as similar as
possible"): what is not sizing here is the same code on every worker, on every OS
([worker-install.md](worker-install.md#one-build-for-every-worker-and-every-os-w6996)).

## Stages (lothsahn's lockout rule)

1. **Warn (built).** The daemon reads the file and compares it. Nothing writes the file, and nothing acts on a
   difference. Where nothing has written a file yet, the report says "no config file yet".
2. **Enforce (built, off on every machine; merging it and turning it on each need lothsahn's go).** A per-machine
   switch, daemon.json `machineConfig` (`warn`, the default, or `enforce`), set with `ops_worker machine_update
   machine_config` (installer `--machine-config`, install.ps1 `-MachineConfig`). It is never in the file, so the file
   cannot turn its own enforcement on or off (`SWITCH_DAEMON_KEYS`). With `enforce`, every update:
   1. reads the file and checks it may act on it (below); if not, it is **held**: one WARNING line says why, and
      daemon.json stays as it was, the update going on;
   2. sets daemon.json's chosen keys (`CONFIG_DAEMON_KEYS`) to the file's, and unsets the ones the file leaves out,
      before the update's own flags apply, so a flag in the same update still wins. Each change is printed as
      `key: old -> new`. A value holding a secret-looking key (`voice`) is never taken from the file or written to it,
      and stays in daemon.json only. The update that turns enforce on (its `machine_config enforce` over a daemon.json
      on warn) takes nothing from the file: daemon.json is kept and the file takes it, each value the file differed on
      printed as `key: the file old -> new` (w7003). A file left from an earlier enforce goes stale while warn writes
      nothing to it, and LothDesktop lost a `runnerEnvHeal` flag set under warn when enforce came back on. Edit the file
      once enforce is on; the next update takes it. A reinstall with `--machine-config enforce` still takes the file as
      it is (its job is rebuilding a machine from it);
   3. keeps the daemon.json it replaced as `daemon.json.machine-config-before` beside it (the recovery, below), when it
      took values from the file or turned enforce on over a file it reads (a turn-on not seen through goes back to warn);
   4. after it wrote daemon.json, writes the file from it (`machineConfigAfter`), so a flag lands in the file and the
      next update keeps it. Where there was no file it seeds one from daemon.json as it is, so turning it on changes
      nothing. A file that already holds those bytes is left alone, so its modified time says when a value last changed
      (w7038).

   The portal's section (its record, NO_TIMED_RUNS/NO_PLAYERS, config.json's machines values) is the portal's to take
   and the daemon's to write (w7002, "The portal's values" below), never the update's: an update writes the daemon
   section over the portal section as it reads just before that write, so a value the restarted daemon wrote meanwhile is
   kept, and a file changed since the update's own read is checked again first and not written if it fails. The install test in `machine/machineConfigEnforce.test.ts` rebuilds a machine's daemon.json
   from its file: a bare daemon.json with only what the installer derives converges to the file's every key, and a second
   update changes nothing.

   **A fresh install reads it too** (w7001). `worker.ts install` (install.ps1 `-MachineConfig enforce -WorkerFence on`,
   install.sh `--machine-config enforce --worker-fence on`), and a reinstall, put the settings they write daemon.json
   from through the same step and checks (`installMachineConfig` → `machineConfigBefore`): with enforce, the fence on and
   a file for this machine id that passes the owner check, the new daemon.json takes the file's chosen keys, and once the
   portal sees the daemon the file is written back from it (seeded where there was none). The fence comes only from the
   install's own `--worker-fence` (or the daemon.json a reinstall carries), never from the file, so a fresh install
   without it is held like an update. Warn (the default) writes what the install always wrote and reports the drift. If
   the daemon does not connect within 90 s after taking the file's values, the install puts daemon.json back as it
   would write it without them, with `machineConfig: "warn"`, restarts the daemon and waits again, and leaves the file
   as it was (`installMachineConfigPutBack`); nobody needs to be at the machine. `--machine-config-file <path>` points a
   test install at its own file. The CI test (`machine/machineConfigEnforce.test.ts`, "w7001 (CI test install)", on
   Linux, Windows and macOS) installs into a folder holding only a machine config file and gets the daemon.json an
   update converges to, and a second run changes nothing.

### When the file is held

The update acts on the file only when all of these hold (shared/machineConfig.ts `convergeDaemonConfig`,
machine/machineConfig.ts `machineConfigOwnerProblem`); anything else is held:

- the worker fence is on (`workerFenceOf`): Windows `workerIntegrity: "low"`, macOS `workerFence: "seatbelt"`, Linux
  `writeLock: true`. With it off, a worker could have written the file. The file never moves a fence key, whether it
  leaves the key out or names another value (`FENCE_DAEMON_KEYS`, w6958 review): daemon.json's value is kept and the
  update says so in a line; only a person's `machine_update` flag moves a fence, and the write-back records it;
- the file reads, parses, holds no secret-looking key, and names this machine's id;
- its folder and the file are owned by a trusted account: on Windows this session's user, the task's user (an
  elevated update), Administrators or SYSTEM, and neither carries a Low or Untrusted integrity label (a Low worker's
  files are owned by the task's own user, so the label is what tells; icacls prints it and Get-Acl's Sddl does not,
  measured on BEAST); on macOS and Linux this user or root, with no group or other write bit.

### The recovery: nobody at the machine

If the new daemon does not come back after an enforcing update, the link job's put-back (scripts/worker/linkJob.ts
`putBack`) first puts `daemon.json.machine-config-before` back as daemon.json with `machineConfig: "warn"`, then the
old code, so the old daemon starts on the settings it ran with and the next update only reports. A restore that fails
is said, and the code still goes back. An update seen through drops the kept copy; every update drops a stale one
before it starts. The put-back is the link job's alone: an update by ssh has none, so `machine_update` refuses
`machine_config enforce` unless it goes over the daemon's link (w7007); `warn` goes either way. An update that names no
`machine_config` keeps daemon.json's own, so a machine already on enforce would enforce by ssh too; every ssh update the
portal writes (`machine_update`, and the rollout's fallback and rollback: server/opsWorker.ts `workerUpdateRemote`)
therefore carries `machine_config warn` (w7030). By ssh the machine config is only reported, daemon.json is left on warn,
and enforce is set again over the daemon's link. The other way back is `machine_update machine_config warn`. Tests:
`machine/machineConfigEnforce.test.ts`, `server/w7030SshUpdateWarn.test.ts`.

## Who else may write it (w7076)

The owner check above asks who owns the file. It never asks who else can write it, so a file an administrator owns
but Users can write would pass. machine/machineConfigWriters.ts asks that, for the file and its folder, on every OS:

- **Windows:** Get-Acl's access rules for the folder and the file, read by SID (`windowsWritersScript`, parsed by
  `windowsWritersProblem`), and icacls for the integrity label. Any Allow rule for a SID other than the owner, this
  session's user, the task's user, Administrators or SYSTEM fails it when it grants, on the file, write data, append
  data, delete, change permissions (WRITE_DAC), take ownership (WRITE_OWNER), generic write or generic all. On the
  folder it fails on delete-child, delete, WRITE_DAC, WRITE_OWNER and generic all. Inherit-only rules give the object
  itself nothing and are skipped. OWNER RIGHTS (S-1-3-4) and CREATOR OWNER (S-1-3-0) count as the owner's, so an
  untrusted owner names them. Deny rules are not subtracted, so the check names too much rather than too little. A
  Low or Untrusted label is named as "Low-integrity processes (a fenced worker) can write".
- **Folder rights, deliberately not "the same test":** add-file and add-subfolder on the folder are not counted. They
  make new names and never let anyone open or replace machine.json, and `%ProgramData%`'s Users hold them on every
  Windows machine (measured on BEAST in w7002), so counting them would flag every real file. What lets another account
  replace the file is delete-child on the folder (or delete or write on the file), and those are counted. The write
  itself makes its temp file under a random name with an exclusive create (`'wx'`), so a file planted at a guessed
  name in the folder is never adopted.
- **macOS:** the mode bits and owner (root or this user) of both, and `ls -le` / `ls -lde`. macOS ACLs are not masked by
  the mode, so every allow entry granting write, append, delete, delete_child, add_file, add_subdirectory,
  writesecurity or chown to anyone but this user or root is named.
- **Linux:** the mode bits and owner of both. With a POSIX ACL the group bits are its mask, so a mode without group
  write lets no named entry write. Where getfacl is installed, it names who can (`user 1001 can write the file (its ACL)`).
  Without it, the mode decides.

**Warn (the default, either machineConfig mode):** the daemon runs the check whenever the file reads and its stamp changed
(`machineConfigTrust`; a check that could not run is tried again). Its report carries `writers`, list_machines adds
`others can write the file (w7076, warn only: its values are still taken): ...`, and every update prints
`WARNING: machine config (w7076, warn only): others can write <file>: ...`. Nothing is held for it. A check that could
not run is said as such (`who else can write the file could not be read (w7076, warn only: ...) (<why>)`), never as
others who can write it.

**The installer and an enforcing update close it.** When they write the file (`machineConfigWrite`),
`repairMachineConfigWriters` resets what they named before the task's user is given the file: on Windows
`icacls /reset` on the file or the folder named (back to what its parent passes down, which in `%ProgramData%` is
Administrators, SYSTEM, CREATOR OWNER and Users' read); on macOS and Linux, where this user owns it, group and other
write off and the extended ACL removed (`chmod -N`, `setfacl -b`). A file still open after that is said as a WARNING.
What a parent folder passes down is not removed, so a file in a folder whose parent gives Users write is still named
after the repair (BEAST's `F:\ffw` gives Authenticated Users Modify: a test file there stays flagged, measured). Such a
grant is named `... (inherited from the folder above, which icacls /reset keeps)`, and the repair's WARNING adds that the
inherited grants must be closed on the folder above (LothDesktop's `V:\ffw` passes down Authenticated Users Modify and a
Low label the same way, w7140). No file yet (m5 and biscuit, w7141 and w7142): the daemon and an update check only a file
they read, so nothing is held for writers and the repair does nothing; the check itself, asked about a missing file,
answers `could not be read (...)` (on macOS and Linux `ENOENT ...`, on Windows Get-Acl's `Cannot find path ...`), so a file read and then gone by the check is held under enforce (w7145 P1;
tests "w7076 probes: ..."). On Linux the mode said is the file's real one even where an ACL
makes its group bits the mask (biscuit's 666 file was said as 646 before, w7142).

**Enforce (built, off on every machine until lothsahn says go):** daemon.json `machineConfigWriters` is `warn` (unset)
or `enforce`, set by `ops_worker machine_update machine_config_writers` (the installers' `--machine-config-writers` and
`-MachineConfigWriters`, worker.ts `--machine-config-writers`). Like `machineConfig` it is a switch, never one of the
file's keys (`SWITCH_DAEMON_KEYS`): a file that names it is refused as not a config, and nothing is taken from it. It
acts only when `machineConfig` is enforce, the worker fence is on and the file reads; then:

- **The daemon** (`machineConfigTrust`) passes the writers answer to `convergeDaemonConfig`, which holds the file right
  after the owner check: `others can write the file (w7076): <who>`. The portal then takes nothing from the file and
  never writes its portal section. An answer that could not be read holds too (it fails closed), as
  `who else can write the file could not be read (w7076) (<why>)`, and is tried again like an owner check that could not
  run. The verdict's stamp carries the writers mode, so a verdict made under writers warn is "not checked yet" under
  writers enforce, and the portal's write is refused until the daemon checks again.
- **An update or install** (`machineConfigBefore`, which `installMachineConfig` runs) repairs before it holds: when the
  check names someone, `repairMachineConfigWriters` runs first and the check runs again, and only a file still open
  after its repair is held (daemon.json kept as it was). Its lines say both: the repair's line, then
  `... held for its writers, not acted on: ..., still after its repair`. A check that could not run is not repaired
  (there is nothing to go on) and holds. With the fence off the file is not acted on, so nothing is repaired.
  - **The repair does not vouch for the content (review w7109 P2-1; kept so by lothsahn's call, 2026-11-29: "you can
    trust what was written on disk. We're not that paranoid").** The update that repairs a file takes what it read
    before the repair, so values another account wrote while the file was open are taken by that one update. The fence
    must be on, so that account is another local one, not a worker. From that update on, only the owner, administrators
    and SYSTEM (root) can write the file.
  - **The repair runs before the prerequisites check (review w7109 P3-1).** A run the prerequisites then refuse has
    still tightened the file's permissions: the one change made before "nothing changes until they all pass", and it
    only takes write rights away.
- **The way back** needs nobody at the machine: `machine_update machine_config_writers warn` lifts the hold in that same
  update and writes `machineConfigWriters: "warn"` into daemon.json. Over the daemon link that update takes the file's
  values as in warn. By ssh the portal also sends `machine_config warn` (`sshMachineConfig`), so the hold lifts because
  the machine config itself drops to warn. `enforce` goes only over the daemon link, as `machine_config enforce` does:
  by ssh the portal refuses it and runs nothing.
- **Older code (review w7109 P3-3, P3-4).** A daemon older than this switch runs the link job's flags from its own code
  and ignores `machineConfigWriters`: the update reports done and the machine stays warn (it fails safe). A portal older
  than it says a writers hold as "warn only". Deploy the portal and the machine's daemon before switching it to enforce.

list_machines and the update lines keep "warn only: its values are still taken" in warn. Under writers enforce a hold for
the writers is the machine config line's `the portal takes nothing from the file: others can write the file (w7076): ...`;
writers named while the file is held for something else are said as `others can write the file (w7076, enforce: they
hold the file): ...`. Tests: `machine/machineConfigWriters.test.ts` ("w7076 enforce: ..."),
`server/w7007MachineUpdateSwitches.test.ts` ("w7076: machine_config_writers goes by the daemon link and by ssh ...").

**Probes (measured, 2026-11-29):** on BEAST a file in a fenced worker's temp folder on F: is named for its Low label and
for Authenticated Users' Modify passed down from `F:\ffw`. After `icacls /grant *S-1-1-0:(W)` it also names
`Everyone (S-1-1-0) can write data, append data on the file`, and the repair takes that grant away again. CI's runners
(Linux, Windows, macOS; machineConfigEnforce.test.ts "w7076 (real files)") show a file made as the installer makes it
passing, a copy opened to everyone flagged by name, and the repair passing again.

**The stamp and a writer who puts the times back.** The daemon keeps a verdict for the file's stamp and checks again
when the stamp moves. On Windows whoever can write the file can change it and set its write and change times back with
SetFileInformationByHandle(FileBasicInfo) (measured on BEAST's F:, which is ReFS, by a plain user's process; CI's
Windows runner measures NTFS in the test "a same-size edit with its times put back"). So the stamp also holds a hash
of the file's bytes (`machineConfigStamp`), and a same-size edit with its times put back is checked again.

## The portal's values (w7002)

lothsahn, 2026-11-29, deciding which side wins: "The worker setting files should be the system of record. The portal
should reflect what the worker has, and if there is a discrepancy the portal should fix it by updating its value. If a
user makes a setting change on the portal to be sent to the worker, it should overwrite whatever the worker currently
has." So the file wins when they differ; a person's change on the portal is sent to the machine, and its daemon writes it
into the file (never a worker). Stages, as above:

1. **Warn (built).** The daemon's report carries its `machineConfig` mode and, in enforce, whether it may act on the file
   (`held`, or `trusted`): the same checks an enforcing update makes (the fence, the owner, the id;
   machine/machineConfig.ts `machineConfigTrust`). The owner check runs PowerShell on Windows, so the daemon runs it after
   it starts and sends the report again (`machine_config`). A verdict holds for one stamp: the file's size, times and
   file id, daemon.json's worker fence as written, its machineConfig mode (a warn check looks only at the writers, so
   a daemon.json switched to enforce under the same daemon checks again) and its machineConfigWriters mode (w7076: a
   verdict made under writers warn never held the file for its writers). A file, fence or mode changed since is "not
   checked yet" until checked again, after 5, 10, 20 ... seconds. An owner check that could not run (PowerShell slow, failing or printing too little)
   is not kept, and is run again after 1, 2, 4 ... minutes. Both back-offs stop at 30 minutes, and the daemon keeps at
   most one re-check pending (`machineConfigRecheckDelay`). For an enforcing machine whose daemon trusts the file (`trusted: true`, never any other
   value), list_machines says what the portal would take (`portalConfigPlan`). Each value is compared whole and as the
   portal stores it (`portalStoredValue`):
   - a reason is trimmed, and compared as the machine's effective reason;
   - a blank reason is taken as "", which also clears a built-in one (m5's NO_TIMED_RUNS);
   - a folder is compared as add_machine's machineDir stores it, with "" clearing a Library seed;
   - blank protected paths are dropped, as machine_update drops them;
   - of `cleanup`, only the machine's own part is compared.

   A key whose file value differs and is within the portal's bounds is taken. The bounds (`portalValueProblem`) are the
   ones a person's change meets: add_machine's (`SANDBOX_LIMIT_BOUNDS`, which limitOptions uses too, absolute folders,
   the critical disk level not above the warn level) and set_config's for config.json's machines keys (a test checks them
   against `normalizeSetting`). Where a person's change has no bound, the file's own limits apply: reasons of up to 300
   characters, up to 20 protected paths, and a Library seed size of 0 to 10000 GB. A value out of bounds is kept as the
   portal has it and named. A key the file leaves out is
   never unset: an enforcing update seeds a file with an empty portal section, so the portal's value goes into the file
   instead. A value the portal's sanitizer drops (over 1000 characters) is named `dropped` and neither taken nor
   overwritten. Two keys are only reported. `noSsh` belongs to the machine's install (its root.json). `cleanup.staleOutput`
   is every machine's rule (config `machines.cleanup.staleOutput`), not one machine's. The drift check compares the same
   way. Warn machines' lines are as before. Nothing is taken or written.
2. **Enforce (built; on only where daemon.json says `machineConfig: enforce`, w7003 turns it on one machine at a time).**
   Each time a trusted report comes in (`machine_config`, or a reconnect's hello), and each time a person changes one of
   the machine's values on the portal (add_machine on a root install, set_app_config's machines.personPlay, activityPause
   or cleanup, the machine panel's or tray's activity pause), `MachineManager.syncMachineConfig` makes the two one
   (`portalConfigSync`). The record keeps `machineConfigBase`, the values the file and the portal last agreed on, so a
   difference tells which side moved:
   - only the file changed (or there is no agreement on the key yet): the portal takes the file's value, into its record or
     config.json's machines section (through set_app_config's bounds);
   - the portal changed since the agreement (a person's change, made while the machine was online or not), or both did:
     the portal's value is sent to the daemon (`machine_config_portal`), and null for a value a person cleared;
   - a key the file leaves out gets the portal's value the same way;
   - a root install's `maxSandboxes` is its installer's (it makes the player folders, and `adoptLayout` takes it from the
     pool on every hello), so the file gets the portal's, never the other way.

   The daemon writes the values into the file's portal section and leaves the rest as it is
   (machine/machineConfig.ts `writeMachineConfigPortal`), but only into a file its last trust check trusted, read at that
   check's stamp: a file changed since may be another account's, and the daemon's write would make it the daemon's own.
   Then it checks the file again at once and sends its report, which says why a write was not made (`writeError`). A write
   the daemon did not make is sent again at its next hello, or 10 minutes after the last send while it stays connected;
   one refused because the file changed since its check (an update's own write) is written once more by the daemon as
   soon as its new check trusts the file, within 2 minutes. Each write carries a `seq`, and the daemon's report says the last one it is done with (`portalSeq`). Until the daemon is done with a write, its keys are the portal's: the file may still show an older write of the portal's own, so a person who changes a value and back before the report arrives keeps their last value. Once it is done, a key the file shows as written is the agreement, and one it does not (the write failed) is the file's again, so a later hand edit is taken. An older daemon sends no `portalSeq`: a write is done once its file shows any value the portal sent for the key, or 15 minutes after its last new value (resends of the same values do not count). A value taken into config.json sets only the fields that differ as the machine's own, so the rest still follow a change made for every machine. On Windows `%ProgramData%\FinalFactory` gives Users read and add-file but no
   delete-child (measured on BEAST, 2026-11-29), so a file an elevated update wrote could not be replaced by the daemon:
   the update gives the file to the task's user, with Modify on it (`machineConfigWrite`, as `giveTo` does).
   Values taken into config.json (activityPause, cleanup) are sent to the daemon at once, as set_app_config sends them.
   cleanup's every-machine staleOutput never goes into a file, and a portal value the file cannot hold (out of bounds, or
   over 1000 characters) is reported as drift, not sent. A file value out of bounds with no agreement yet is refused, and
   the portal's value becomes the agreement, so a person's later change overwrites it. The agreement moves only when a
   report shows both sides the same, so a change waits, kept in the record, until the file has it. `adoptLayout` and
   `leaveRoot` run on every hello before the pass, so the install's values are what the file is compared with, and a
   value they changed goes into the file as a portal change. `noSsh` stays the install's: the portal reflects whether the
   machine's install put its ssh key there.

Where every key of the portal's machine record comes from is `MACHINE_RECORD_KEY_HOMES` (shared/machineConfig.ts: config,
daemon, install, identity or state), typed over the record so a new field without a home fails tsc, and its test checks
that every choice in it is a key of the file (`machine/machinePortalConfig.test.ts`): no per-machine choice lies outside
the file.

### Gaps closed (w7080)

The w7002 reviews left seven gaps (w7080, asked by lothsahn). Each is fixed with a test, or accepted here with why.

1. **The update and the daemon writing the file at once.** An enforcing update writes the file's daemon section and the
   daemon writes its portal section, each by reading the file, merging and renaming a temp file over it, so one could
   rename over a write the other made meanwhile. `writeMachineConfigFile` takes `expect`, the text the write was made
   from, and reads the file once more just before the rename: a write made meanwhile is kept, and this one is refused
   (`MachineConfigRaced`). The update merges again from the file as it is, up to three tries, then says the file kept
   changing and leaves it. The daemon's refused write reads as "changed since its check", so its pending write (below)
   makes it again after the check it starts. What is left: the instant between that last read and the rename itself
   (no lock that both Windows and POSIX honour across processes is used); a write lost in it is the portal's, which the
   portal sends again (its 10 minutes), or the update's, which the next update writes again.
   Tests: `machine/machineConfigGaps.test.ts` (w7080 (1)).
2. **The installer's `--owner` account was not trusted.** An install or update run with `--owner` gives the file to that
   account, and the owner check then named it as not trusted. Its SID is trusted now, as the task's user is
   (`machineConfigTrustedSids`, `ownerSids`: a `*S-1-…` or bare SID as given, a name translated on Windows, none for a
   name elsewhere). Tests: w7080 (2) for what is trusted, and w7080 (3), elevated, for a file the `--owner` account owns:
   the owner check holds it alone, passes it with that SID, and an install with that `--owner` is not held.
3. **The owner give was not tested elevated.** The give needs SeRestorePrivilege, which only an elevated administrator
   has. w7080 (3) writes the file elevated, gives it to LOCAL SERVICE (S-1-5-19: it exists on every Windows machine and
   logs nobody in) and checks the owner and the Modify rights. It runs where the session is elevated (`whoami /groups`
   shows a high integrity level, read with Windows' own `%SystemRoot%\System32\whoami.exe`: under Git Bash a bare
   `whoami.exe` is coreutils'), so it runs in the Windows CI job (.github/windows-tests.txt) and is skipped on a worker,
   which is never elevated.
4. **The portal's sent writes lived only in memory.** `MachineManager`'s writes the daemon is not done with (mcSent) are
   kept on the machine's record now (`machineConfigSent`, home `state`), so a portal restarted between its send and the
   daemon's write still knows that the older value the file shows is its own, not the file's change, and keeps a
   person's newer value. Tests: `server/w7080MachineConfigSent.test.ts`.
5. **No daemon-level test of the seq and the pending write.** `machine/w7080DaemonPortalSeq.test.ts` runs a real `Daemon`
   with the file's read, trust check and write replaced (`Daemon.mcIo`, so no host file is touched): the `portalSeq` it is
   done with, a write refused for a changed file made once more after its check, one whose check takes over 2 minutes
   given up with its seq done and its `writeError` reported, and a write with nothing in bounds done at once.
6. **No test that only the differing fields become a machine's own.** The setter moved out of server/index.ts into
   `setMachineAppConfigFields` (server/appConfig.ts), tested in server/appConfig.test.ts: equal values write nothing,
   one field differing writes only it, a later change for every machine still reaches the rest, and cleanup's
   staleOutput is never written.
7. **The sent values keep only the last 20 per key.** Accepted. Values pile up only while the daemon is not done with
   them, a person would have to change one key more than 20 times in that while, they all expire 15 minutes after the
   last new one, and a value the report shows that is no longer in the list is taken as the file's change only once the
   daemon is done: the worst case is the portal taking a value a person set over 20 changes ago, which list_machines then
   shows as taken from the file.

## Where it lives

Every location is on the system drive, outside the ffw root, at each OS's own place for a program's config
(`machineConfigPath`):

| OS | Path | Why there |
|----|------|-----------|
| Windows | `%ProgramData%\FinalFactory\machine.json` | ProgramData is Windows' folder for a program's machine-wide data. It sits beside `player-slots.json` (firewall.ps1). The daemon's own account can create the file there without elevation: on the folder, `BUILTIN\Users` has create-files and `CREATOR OWNER` has full control of what it creates (measured with icacls on BEAST, 2026-11-28, read-only). |
| macOS | `~/Library/Application Support/FinalFactory/machine.json` | Application Support is Apple's place for an app's support files. The daemon is a user LaunchAgent, and `/Library/Application Support` is root-owned, so writing there would take sudo (sourced from Apple's File System Programming Guide, not measured). |
| Linux | `$XDG_CONFIG_HOME/finalfactory/machine.json` (`~/.config` when that variable is unset or not absolute) | The XDG Base Directory spec says so. The daemon is a systemd `--user` unit, and `/etc` takes root. |

Only the installer, the updater and the daemon write the file; workers only read it. Today that holds only where a
worker's fence is on (w6950 review F6): Windows' Low integrity no-write-up rule (`workerIntegrity`, a per-machine
switch), the macOS Seatbelt fence (`workerFence`, off by default: docs/worker-fence.md) and Linux's landlock fence. On
Windows any unfenced process or other local account can create a file in `%ProgramData%\FinalFactory` and own it. In
the warn stage a planted file only changes a report. The enforce stage therefore acts on the file only with the fence
on and a trusted owner ("When the file is held" above), and the agent tool guard protects the file's folder
(server/agents.ts, `machineConfigFolder` of the path the daemon reports): a worker can neither write nor name it, and
reads its drift through list_machines.

**Secrets never go in it.** A key name anywhere in the file that looks like a secret (token, secret, password,
credential, api key, private key, cookie) makes the whole file `refused`. The report names that key and never prints
its value. The machine's credential stays in `<root>\secrets`, and the vault stays the vault.

## What it holds (version 1)

```json
{ "version": 1, "id": "beast",
  "daemon": { "storeLock": "on", "workerFence": true, "hostGuard": { } },
  "portal": { "maxSandboxes": 6, "maxUnity": 3, "noTimedRuns": "...", "personPlay": { "enabled": false, "graceMinutes": 10 } },
  "holds": { "systemSettings": "Ben's hold on BEAST's system settings (w6163)" } }
```

- `daemon`: daemon.json's chosen keys (`CONFIG_DAEMON_KEYS`). These are the feature switches (`FEATURE_KEYS`, which the
  baseline already compares) and the per-machine choices `sandboxIdleStopMinutes`, `sessionSweep`, `cleanup`,
  `hostGuard`, `voice`, `ownRunners`, `memGate` (w11788, docs/unity-lifecycle.md "CI runners and memory") and `compileCache` (w7864: `{ "url": "http://host:port", "gb": 10, "off": true, "cargoEnv": { "CARGO_PROFILE_DEV_DEBUG": "line-tables-only", "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS": "-C link-arg=-Wl,--compress-debug-sections=zlib" } }`, the `cargoEnv` shown being the default: a `cargoEnv` given replaces it whole, so one that leaves a key out misses CI's entries;
  all four optional: the machine's LAN compile cache server, its local disk cap, a switch for no compile cache at all and the CARGO_* the slots export
  with the cache on, which must equal CI's (the default is ffu's `ci.yml` check job's, the same on every platform: `CARGO_PROFILE_DEV_DEBUG` and `CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS`; sccache also hashes CI's `CARGO_TERM_COLOR`, so parity needs ffu #1639, which drops it); see
  `docs/ffu-sandboxes.md` "The compile cache"). A key left out is unset in daemon.json.
  `leftovers: false` here is that machine's choice (no leftover reaper) and is carried as it is. It does not make the
  install a test install: root.json's `testInstall: false`, which an install without `--no-cleanup` writes and its updates
  keep, rules that out (`isTestInstall`, w7042). A root from before the marker goes by daemon.json's `leftovers` alone, and
  its first update writes the marker from that reading. So a root installed with an enforcing machine config before w7042
  (none was: enforce had not been turned on anywhere) would stay a test install. To fix one, set `testInstall: false` in
  root.json and drop `cleanup` and `tray` from the file.
- `portal`: the portal's values for the machine (`PORTAL_CONFIG_KEYS`), each as its effective value
  (`MachineManager.configValuesOf`). They are:
  - the record's sizing and pool extras: maxSandboxes, maxAgentsPerSandbox, maxUnity, agentLimit, the disk
    thresholds, steadyFfu (w11648), the Library seed, unityBelowNormal, playerMaxFps and playerRefusedArgs (w7026), slotRepos, commitCheck and protectedPaths;
  - playOnly and noSsh;
  - the hard-coded sets' answer: `noTimedRuns` (NO_TIMED_RUNS in server/machines.ts) and `noPlayers` (NO_PLAYERS);
  - config.json's machines section: `personPlay` (with PERSON_PLAY_DEFAULTS), `activityPause` and `cleanup`.
- `holds`: a person's holds on the machine, each with its reason. No machine_update may lift one.
  `SYSTEM_SETTINGS_HOLDS` (shared/machineConfig.ts) is the list today, and the `runner_priority enforce` refusal in
  server/opsWorker.ts reads it.

The file does not hold anything the installer derives:
- **daemon.json's derived keys** (`DERIVED_DAEMON_KEYS`): folders, the id's place, the portal URL, the claude path and
  relocation.
- **root.json**: the layout, the slot count and the helpers it put outside the root.
- **devdrive.json**: the Dev Drive the installer made.
- **The slot configs** (player-slots.json).

The installer rewrites all of these from the layout and the config. Two tests keep the key lists whole. One checks that
every DaemonConfig key is in exactly one of the config, derived and secret lists. The other checks that the installer's
own daemon.json (`daemonJson`) has no key outside them.

## What the warn stage shows

- **The daemon's hello** carries `info.machineConfig` (`MachineConfigReport`). It has the file's state (`ok`, `missing`,
  `unreadable` or `refused`), the daemon.json keys that are off the config with both values, any daemon.json keys no
  list knows, and the config's portal section and holds for the portal to compare. The portal keeps it within bounds
  (`sanitizeMachineConfigReport`). The update writes the file after the new daemon is up, so the daemon looks again every minute and sends
  the report (`machine_config`) when it changed since the last one sent (w7038: list_machines had said "no config file yet"
  until the next reconnect).
- **list_machines** shows `machine config (w6949, warn only): ...`. The line names:
  - a missing or bad file;
  - where daemon.json or the portal is off the config;
  - daemon.json keys no config or install writes;
  - the drift between machines of one OS (machines.md, "The machine baseline") that the config does not hold, such as
    tool versions and `install.*` helpers. Those must be the same on every machine of an OS.
- **Every update, tools run and fresh install** prints `WARNING: machine config (w6949, warn only): ... Nothing was
  changed.` (or that daemon.json matches the file, or that none exists yet). It is a report, never a verdict: whatever
  it meets, the run goes on.

## The standard (w7745)

lothsahn asked (w7745): "Is Beast Maine get folder different than the other workers? How do we standardize the workers
if there's a difference?" `shared/machineStandard.ts` holds the answer: one target value for each daemon feature switch
and each portal setting that is not sizing, per OS. This stage only warns and changes nothing.

- **list_machines** shows `standard (w7745, warn only): off the <OS> standard: <key> <value> (standard <value>[, needs a go])`.
- **Every install, update and tools run** prints `WARNING: machine standard (w7745, warn only): ... Nothing was changed.`
  This covers daemon.json only. The portal's settings appear in list_machines.
- **The baseline drift check (machines.md, "The machine baseline")** now compares the value a daemon runs by. An unset
  key counts as its default, so BEAST's unset `readLog` and LothDesktop's explicit `"warn"` are no longer drift.
  - The check skips a switch on an OS it does not act on (`OS_KEYS`) and a switch that follows the machine's role
    (`ROLE_KEYS`).
  - It also skips a helper the daemon has not read yet (`unread`).

### What may differ, and what is drift

| Kind | What | Why it may differ |
|---|---|---|
| Sizing | agents, editors, sandboxes, disk thresholds, a cache trim's kept builds, `memGate` (w11788), `rustBuildJobs` (w5768, docs/worker-caps.md: a cap on parallel rustc and linker jobs, set on biscuit only) | hardware (w6603) |
| Hardware | sandbox drive: Dev Drive V: on LothDesktop and LothLaptop, ReFS F: on BEAST | the disks each computer has (w6603) |
| OS | the fences (`workerFence` seatbelt on macOS, `workerIntegrity` low on Windows, `writeLock` on Linux); every key in `OS_KEYS` | each acts on one OS only |
| Role | `winCiFirst` (acts on LothDesktop only, `WIN_CI_FIRST`); `runnerPriority` (never enforced on BEAST) | the machine's job, not its OS |
| Drift | everything else | none: the standard decides |

How the Windows machines differed on 2026-12-02, from BEAST's list_machines line:

| Key | BEAST | others | Verdict |
|---|---|---|---|
| `editorGitPackages`, `readLog`, `longRuns`, `workerCaps` | unset | `"warn"` on LothDesktop | **not drift**: unset is warn |
| `machineConfig`, `mediumAgentFolders` | `"warn"`, `"on"` | unset on LothLaptop | **not drift**: unset is the default |
| `install.*Rules` | ok | `unread` on LothDesktop | **not drift**: the helper read had not answered yet (helperBaselineLine shows it on LothDesktop's own line) |
| `winCiFirst` | unset | `"enforce"` on LothDesktop | **role** |
| `hostRestage`, `sharedLock` | off the standard | on on LothDesktop | drift: the standard is on |
| `runnerEnvHeal`, `updateLock`, `slotClaudeHome`, `workerIntegrityLockGameData`, `workerIsolation` | on the standard | unset on LothLaptop | drift: LothLaptop is behind |
| `runnerPlace` (`move`), `storeLock` (`on`), `workerTranscriptLabels` (true) | on the standard | unset on LothDesktop and LothLaptop | drift: BEAST is ahead |
| `portal.belowNormal` | on | off on LothDesktop and LothLaptop | was drift: since w10397 the standard is off on every machine |
| `portal.slotRepos` | `all` | unset on LothDesktop and LothLaptop | drift: BEAST's sandboxes are slot repos (w5614), the others' are worktrees of the main clone |
| `portal.librarySeed` | set | unset on LothLaptop | drift; no standard value yet (a seed needs its own folder and room) |
| machine config file | none yet | | every machine: the next update writes it |

### Every machine on 2026-12-02 (the ops worker's read for w7745)

The read covered daemon.json on BEAST, LothDesktop, biscuit (Linux) and m5 (macOS). LothLaptop's column comes from
list_machines, and m3 was unreachable. A dash means not reported. The last column lists the machines whose move to the
standard needs lothsahn's go.

| Key | BEAST | LothDesktop | biscuit | m5 | LothLaptop | Standard | Needs a go on |
|---|---|---|---|---|---|---|---|
| runnerEnvHeal | enforce | enforce | enforce | enforce | unset | enforce | LothLaptop |
| updateLock, workerIsolation (home+path), slotClaudeHome, workerSsh (refuse) | ✓ | ✓ | ✓ | ✓ | unset | as the four | LothLaptop |
| sharedLock | unset | on | on | on | unset | on | BEAST, LothLaptop |
| hostRestage | unset | on | unset | unset | unset | on | BEAST, biscuit, m5, LothLaptop |
| runnerPlace | move | unset | unset | unset | unset | move | all but BEAST |
| storeLock | on | unset | unset | off | unset | on | all but BEAST (each after slot repos) |
| workerIntegrityLockGameData | true | true | – | – | unset | true (Windows) | LothLaptop |
| workerTranscriptLabels | true | unset | – | – | unset | true (Windows) | LothDesktop, LothLaptop |
| belowNormal | on | off | – | – | off | off (every OS, w10397) | as the portal's record: off everywhere |
| machineConfig | warn | warn | unset | unset | unset | enforce | every machine |
| slotRepos (portal) | all | unset | ? | ? | unset | all | none (the brief asked for it) |

The read also found:
- The fences agree within each OS: low integrity on the Windows machines, seatbelt with workerPrefFence and editorFence
  on m5, and writeLock, transcriptLock and editorTmpdir on biscuit.
- workerSsh is `refuse` on all four machines read, so `refuse` is its standard.
- slotFence is warn on biscuit and m5.
- w11505 (lothsahn asked for enforcement on every computer) moved two standards past this read: slotFence is `on` on macOS
  and Linux, and editorTmpdir is `on` wherever it acts (macOS and Linux). ownTemp (every OS) has the standard `warn`; its
  default is `off`.
- w11589: sandboxRootLock (acts on Windows) has the default `warn`, and no standard until its warn period has been read
  (docs/worker-fence.md "The sandboxes root"). w11592: the same for ffuSlotsLock ("The ffu slots' folder").

### The standard value

The rule for each switch:

- The standard is the furthest stage that already runs on some machine of that OS, plus the end state the w7745 brief
  named: slot repos on every machine, and the machine config enforced.
- A switch that no machine turned on stays at its default (`FLAG_DEFAULTS`; `MACHINE_FLAG_DEFAULTS` where one machine's
  default is its own: `m5` keeps `playerCacheMode` and `smallLeavingsMode` at `warn`, w11780).
- Moving a machine to a stronger stage it never ran needs lothsahn's go under his lockout rule. A stronger stage is on,
  enforce, move, refuse, a fence or an isolation. The line marks it `needs a go`, and an update never makes that move
  unless the switch is in the heal list below (lothsahn gave his go for those on 2026-12-02).
- `portal.slotRepos all` needs no go. The brief asked for it. The conversion (machines.md, "Slot repos (w5614)") takes an
  idle sandbox only, keeps its branch, index, stash and uncommitted files, and leaves Library warm.

### The heal (w7745)

lothsahn's answers on 2026-12-02 (via the w7745 question card):

- "Yes, enforce it on every machine, LothDesktop first after its stale file is refreshed." (the machine config)
- "Yes, turn the shared-folders lock on at BEAST and LothLaptop."
- "Yes, turn both on at each machine once its sandboxes are converted." (storeLock, runnerPlace)
- "Yes, bring LothLaptop up to the other Windows machines on all of them."
- "When you bring LothLaptop up to the other machine protections make sure it's done via the installer. We need the
  installer to handle all of this so that we can just install and every machine updates. No manual or ops worker
  changes for standard upgrade paths. The ops worker should only be used to resolve problems"

So every install and update now heals daemon.json to the standard (`HEAL` in `shared/machineStandard.ts`,
`healToStandard`), after the machine config's converge, and the file is then written from the healed values:

| Switch | Healed to | Raised from | Waits for |
|---|---|---|---|
| sharedLock | on | unset, off, warn | |
| storeLock | on | unset, off, warn | no worktrees of the main clone left (slot repos) |
| runnerPlace | move | unset, off, warn | no worktrees of the main clone left (slot repos) |
| updateLock | enforce | unset, warn | |
| runnerEnvHeal | enforce | unset, off, warn | |
| workerIsolation | home+path | unset, off, configs, home, path, configs+path | |
| slotClaudeHome | on | unset, off, warn | |
| workerSsh | refuse | unset, off | |
| workerIntegrityLockGameData (Windows) | true | unset, false | |
| ffuSlotLease (w8630) | on | unset, off (`start`, w5616 stage 3, is left as it is) | |
| ffuTakeAdmissionMode (w10363) | on | unset, off, warn | |
| machineConfig | enforce | anything but enforce (unless `--machine-config` is given) | |

- The heal only raises a value from the list. A value it does not know is left alone and stays on the warning line.
- A switch passed on the command line for that run (`--shared-lock off`, ...) wins, as before, and the heal remembers a
  lowering (w7780 review F1). A flag that sets a healed switch to anything but its standard puts the switch in
  daemon.json's `machineStandardKeep`, which the file carries too, so later plain updates leave it where the flag put it
  and say so (`left below the standard by an earlier flag`). The same switch's flag at its standard value gives it back
  to the heal. `--machine-config warn` keeps the machine config off enforce the same way.
- A machine with no machine config enforced is turned on through the w7003 turn-on path: the file takes daemon.json, and
  its `portal` section is refilled from the portal, so a stale file (LothDesktop's 15/10 GB disk guard) moves nothing.
  The file's old portal section is emptied on disk before the daemon restarts in enforce (`refillTurnOnPortal`), since
  that daemon reports the file to the portal, which takes a key it has no agreement on from the file (w7783 review 1).
  This holds for every turn-on the heal or a flag makes: the w7003 turn-on (the heal's or an update's
  `--machine-config enforce`) and a fresh install's rebuild below, the heal's or its own `--machine-config enforce`
  (w7788 review 1, w7795 review 2). On a Windows elevated run the
  emptied file goes back to the daemon's user at once (`giveMachineConfigFile`, as the final write does), so a turn-on
  that is not seen through never leaves a file its daemon cannot write. A file that cannot be emptied or given back holds
  the turn-on.
- A fresh install (no daemon.json carried) has nothing of its own to keep, so its enforce is the w7001 rebuild, never the
  turn-on: a file this machine already has is taken, with its own choices and remembered lowerings, and is not
  overwritten; a file whose `machineStandard` is `warn`, or that remembers `machineConfig`, keeps the install on warn and
  untouched (w7785 review 1), and the daemon.json it writes carries that way back, so the next plain update keeps it too.
  That way back is read only from a file the rebuild would act on: its owner trusted (checked in warn too), and under
  `machineConfigWriters` enforce no one else able to write it after the repair (the rebuild repairs its writers and checks
  again before it holds, so this read does too, w7841 review 1). An untrusted file's `machineStandard` or keep list could
  switch the heal off for good, so it is not read (w7800 review 1). Under `machineConfigWriters` warn (the default) a file
  others may write is still acted on (w7076: said, not held), so its way back is read too and a recorded warn is kept
  (w7826 review 1). The way back is written (above) only into a file that passes both checks, whatever the mode.
  No file: one is seeded. The rebuild takes the file's daemon section, but its portal section is emptied first as above,
  since a file warn left behind is stale there (w7788 review 1). A fresh install's own `--machine-config enforce` takes
  the file the same way and empties its portal section the same way; not emptied, it is held, takes nothing from the file
  and writes no enforce (w7795 review 2). So does a reinstall's `--machine-config enforce` over a carried daemon.json
  that is off enforce (w7800 review 3); a reinstall already on enforce leaves the file's portal section as it is, since it
  is live there, not stale.
- A run that ends off enforce (warn) writes nothing else to the file, so it records the way back there: daemon.json's
  `machineStandard` and `machineStandardKeep` go into the file's daemon section when they differ, the rest left as it
  is (`records the way back`). A `--machine-config warn` lowering or a `--machine-standard warn` is so read by a later
  fresh install, which stays warn instead of turning enforce on again (w7788 review 2). A held file is not written, and
  neither is one whose owner or writers are not trusted: warn checks neither, so the way back runs both checks first and
  only says a WARNING, since writing it (and giving it to the daemon's user) would make a file another account planted
  look trusted to the next enforce run (w7795 review 1).
- A turn-on the file holds (its owner, its writers, a Low label, the fence off, a file that is not a config) writes no
  enforce: daemon.json keeps its mode and the run says `the turn-on to enforce is held (...)`. The next update, once the
  hold is gone, is the turn-on again, with the same refill (w7780 review F3). Without this, the held update would have
  written enforce, and the next one would have applied the stale file as it stood.
- storeLock and runnerPlace wait while the main clone still has worktrees (a sandbox not yet a slot repo); the run says
  `waiting: storeLock (N worktree(s) of the main clone left)` and the next update after the conversion turns them on.
- A test install (`isTestInstall`, `--no-cleanup`) never heals.
- **hostRestage and transcript labels** (lothsahn, 2026-12-03: "Yes, turn hostRestage on
  everywhere through the installer." and "Yes, turn both on everywhere through the installer."): `hostRestage` is raised
  from unset or warn to on on every OS, and Windows' `workerTranscriptLabels` from unset or false to true, as the other
  switches.
- **Editors at Normal priority** (w10397; lothsahn, 2026-12-26: "run unity at normal priority.  These are build
  machines--if we want to use them we'll pause the worker."; it replaces the below-normal standard of 2026-12-03). It is a
  portal setting (`unityBelowNormal`, list_machines `portal.belowNormal`): the portal sets it off once on every record
  (`migrateUnityPriority`), and the final write of an install or update under enforce (`machineConfigWrite`) puts
  `unityBelowNormal: false` into the file's portal section where it is unset or true, on every OS. A person's `true` on
  `add_machine` after that stands: the portal's value goes back into the file (`portalConfigSync`). The run says
  `raised N portal setting(s) in the file`. An editor an earlier setting left at BelowNormal is raised when the daemon
  next finds it (Windows).
- **Slot repos** (the brief's "slot repos everywhere", no go needed): the same final write puts `slotRepos: "all"` into
  the file's portal section where it is unset, on every OS, and the portal takes it. The daemon then converts each
  worktree sandbox only while it is idle or at a placement, keeping its branch, index, stash, uncommitted files and warm
  Library (machines.md, "Slot repos (w5614)"); storeLock and runnerPlace are raised by a later update once the main clone
  has no worktree left at all (`mainCloneWorktrees`: a person's own worktree of it holds them back too, since the daemon
  never converts one). A person's `new` or `off` (and below-normal `true`) stays: the portal never takes a file value
  that is the heal's and not the agreed one over a value it holds (`portalConfigSync`, w7745 review 11), and writes its
  own into the file instead.
- **Not healed, only reported:** the fences and sizing.
- **The way back:** `machine_standard warn` on the ops worker's `machine_update` (by ssh or over the daemon's link), or
  `-MachineStandard warn` (install.ps1) / `--machine-standard warn` (install.sh, worker.ts) on an install or update. It is
  kept in daemon.json (`machineStandard`) and the file, so later updates only warn. `heal` turns it back on. One healed
  switch is turned off with its own flag, and stays off as above. Every healed switch has one, on every route:
  `shared_lock`, `store_lock`, `runner_place`, `update_lock`, `runner_env_heal`, `worker_isolation`, `slot_claude_home`,
  `worker_ssh`, `host_restage`, `ffu_slot_lease` (w8630), `integrity_lock_game_data` and `transcript_labels` (both Windows) on the ops worker;
  install.ps1, install.sh and worker.ts take the same (docs/ops-worker.md). Editor priority's way back is the
  portal's own: `add_machine` with `unity_below_normal` true, which the portal writes into the file; slot repos' is
  `slot_repos off` (or `new`) the same way, and a slot-repo sandbox goes back to a worktree by deleting and recreating it.
- `ffuCacheShare` (w8814/w9593, `ffu_cache_share`, `--ffu-cache-share`, `-FfuCacheShare`) is not in the heal and has no standard other
  than its default, `off`. With `cargo` (w9593), the ffu slots share one cargo home (`<root>/cache/ffu-shared/cargo`) while keeping
  each slot's target warm on release and the existing sccache store. With `on` (w8814), they also share one sccache store
  (`<root>/cache/ffu-shared/sccache`, capped, no `SCCACHE_BASEDIRS`), and a released slot's target folder is deleted. No install or
  update turns either on by itself.
- The code: `machineStandardBefore` in `scripts/worker/worker.ts` (both the install and the update call it), and
  `HEAL`, `healKeep` and `healToStandard` in `shared/machineStandard.ts`. Its tests: `machine/machineStandardHeal.test.ts`.

## How a person changes it (enforce stage)

Through `ops_worker machine_update`, the same as today's settings: with `machine_config enforce` set, the update takes
the file's keys, applies the flags, writes daemon.json and then the file from it. A hand edit on one machine is the difference the config exists to remove. Holds change only in code, approved by
the person who set them.

`editorFence` and `workerPrefFence` (turning either on needs a go) are moved with `machine_update editor_fence true` / `worker_pref_fence true` (w6340); both are file keys, so under enforce the flag wins over the file's value and the file is written back from daemon.json afterwards.

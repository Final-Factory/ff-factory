# The machine config (w6949)

lothsahn, 2026-11-29: "All differences between machines should be recorded in the config files. There shoudln't be
differences outside there--that way the install can take thge config and setup the machine", and "The config file
should be stored on the machine, but outside the V:. It should be located on the main drive where config files should go
for a program based on the OS".

Each worker has one `machine.json`. It holds every value chosen for that machine. The installer and every update are to
read it and bring daemon.json and the machine in line with it. Code: `shared/machineConfig.ts` (schema, path, compare)
and `machine/machineConfig.ts` (the daemon's read). Tests: `machine/machineConfig.test.ts`.

## Stages (lothsahn's lockout rule)

1. **Warn (built).** The daemon reads the file and compares it. Nothing writes the file, and nothing acts on a
   difference. Where nothing has written a file yet, the report says "no config file yet".
2. **Enforce (not built; needs lothsahn's go).** The installer writes the file from today's values where there is none
   (`seedMachineConfig`), so nothing changes at rollout. After that, every update rewrites daemon.json's chosen keys from
   the file. `ops_worker machine_update` settings write the file through the daemon or the update job, and the portal
   takes its record and the hard-coded sets from the file. It needs three things before it merges: a recovery that needs
   nobody at the machine, tested; an independent review PASS; and lothsahn's own go. CI's install test
   (`.github/workflows/worker-update.yml`) is to rebuild a machine from its config.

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
the warn stage a planted file only changes a report. Before the enforce stage acts on the file it must put the path on
the write guard's deny list, require every worker machine to be fenced, and have the installer check the file's owner
(and refuse a file it did not write).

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
  `hostGuard`, `voice` and `ownRunners`. A key left out is unset in daemon.json.
- `portal`: the portal's values for the machine (`PORTAL_CONFIG_KEYS`), each as its effective value
  (`MachineManager.configValuesOf`). They are:
  - the record's sizing and pool extras: maxSandboxes, maxAgentsPerSandbox, maxUnity, maxSandboxAgents, the disk
    thresholds, the Library seed, unityBelowNormal, slotRepos, commitCheck and protectedPaths;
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
  (`sanitizeMachineConfigReport`).
- **list_machines** shows `machine config (w6949, warn only): ...`. The line names:
  - a missing or bad file;
  - where daemon.json or the portal is off the config;
  - daemon.json keys no config or install writes;
  - the drift between machines of one OS (machines.md, "The machine baseline") that the config does not hold, such as
    tool versions and `install.*` helpers. Those must be the same on every machine of an OS.
- **Every update, tools run and fresh install** prints `WARNING: machine config (w6949, warn only): ... Nothing was
  changed.` (or that daemon.json matches the file, or that none exists yet). It is a report, never a verdict: whatever
  it meets, the run goes on.

## How a person changes it (enforce stage)

Through `ops_worker machine_update`, the same as today's settings: the update writes the file, then daemon.json from
it. A hand edit on one machine is the difference the config exists to remove. Holds change only in code, approved by
the person who set them.

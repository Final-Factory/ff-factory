- **ops_worker refuses a parameter it does not know, and machine_update reaches every OS with machine_config** (w7007).
  `machine_config` sent to a portal that predated PR #1647 was dropped without a word ("with no setting changed"): the
  tool now refuses any unknown key by name before it runs. install.sh `--update` (the ssh route on macOS and Linux)
  refused `--machine-config` as an unknown option; it now takes it, as install.ps1 and the daemon link already did. A test
  (`server/w7007MachineUpdateSwitches.test.ts`) fails when the installer gains a switch the tool lacks, on every OS.
  `machine_config enforce` goes only over the daemon link, whose update job puts daemon.json back if the new daemon does
  not come back; by ssh, which has no put-back, a `machine_update` naming it is refused and nothing runs.

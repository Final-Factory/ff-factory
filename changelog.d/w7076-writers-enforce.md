- **The machine config file's other writers can hold it, behind a switch that stays off** (w7076, enforce stage):
  daemon.json `machineConfigWriters` (`machine_update machine_config_writers`, the installers'
  `--machine-config-writers` / `-MachineConfigWriters`) is warn by default, and stays so on every machine until
  lothsahn says go. On enforce, with `machine_config enforce` and the worker fence on, anyone but the owner,
  Administrators (root) and SYSTEM who can write machine.json holds it as the owner check does: an update or install
  repairs the file's permissions first and holds it only if others can still write it, and the portal takes nothing
  from a held file. `machine_config_writers warn` is the way back, in one update, by the daemon link or ssh; enforce
  goes over the daemon link only. A writers check that could not run is now said as such. docs/machine-config.md
  "Who else may write it".

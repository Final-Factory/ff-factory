- **An update by ssh always runs with machine_config warn** (w7030). machineConfig lasts in daemon.json, and an update
  that names none keeps it, so a machine on enforce went on enforcing through an ssh update (the rollout's fallback, or
  `machine_update` with other settings), where nothing puts daemon.json back if the new daemon does not come back.
  Every ssh update the portal writes (server/opsWorker.ts `workerUpdateRemote`) now carries `-MachineConfig warn` /
  `--machine-config warn`: the machine config is only reported, and enforce is set again over the daemon's link.

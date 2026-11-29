- **An update can take a machine's settings from its machine config** (w6949, enforce stage, off on every machine;
  lothsahn: "that way the install can take the config and setup the machine"). `ops_worker machine_update machine_config
  enforce` (installer `--machine-config`) has every update set daemon.json's chosen keys from `machine.json`, apply its
  own flags over them, and write the file back from daemon.json (seeding it where there is none). It acts only with the
  worker fence on and the file owned by this account, the task's user, an administrator or SYSTEM, with no Low label;
  anything else is held with one WARNING line and daemon.json is left as it was. The file never moves a fence key
  (workerIntegrity, workerFence, writeLock): only a person's machine_update flag does. If the new daemon does not come back,
  the link job puts the daemon.json from before back, with `machineConfig: "warn"`, before the old code. The agent tool
  guard now protects the config's folder. Docs: docs/machine-config.md. Tests: `machine/machineConfigEnforce.test.ts`.

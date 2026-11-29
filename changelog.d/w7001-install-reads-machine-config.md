- **A fresh install takes a machine's settings from its machine config** (w7001, part of w6913; off on every machine until
  turned on per machine). `worker.ts install --machine-config enforce --worker-fence on` (install.ps1 `-MachineConfig`
  `-WorkerFence`, install.sh `--machine-config` `--worker-fence`), and a reinstall whose carried daemon.json has
  enforce and the fence on, write the machine config file's
  chosen keys into the new daemon.json with the same checks an update makes (this machine's id, the owner, the fence
  on); the fence and secrets never come from the file. If the daemon then does not connect, the install puts daemon.json
  back without them, with warn, and restarts it. install.sh gains `--machine-config` for updates too. The owner check's error now gives PowerShell's own reason, and Windows
  PowerShell 5.1 runs it without a PowerShell 7 session's PSModulePath. Docs:
  docs/machine-config.md. Tests: `machine/machineConfigEnforce.test.ts`, now also on a real Mac.

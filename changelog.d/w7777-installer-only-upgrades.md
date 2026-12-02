- **Standard machine upgrades go through the installer and updater only; the ops worker's hand work only fixes problems** (w7777,
  lothsahn: "No manual or ops worker changes for standard upgrade paths.  The ops worker should only be used to resolve
  problems"). The rule extends w6996's "One build for every worker" in worker-install.md, with matching lines in
  ops-worker.md, machines.md, the ops worker's brief (`opsBrief`) and the `ops_worker` tool's description. Test:
  `w7777InstallerOnly.test.ts`.

- **The portal VM's disk can be grown while the portal runs** (w11624, lothsahn). `deploy/vm/host/vm-grow-disk.sh --to <GiB>`
  grows the ZFS volume, the VM, the guest's partition and its file system without a restart. `--check` and `--dry-run` change
  nothing; it refuses to shrink and refuses a size the host's pool has no room for, snapshots included. Snapshots stay, and
  `vm-rollback.sh` still works with those from before. Docs: deploy/vm/RUNBOOK.md, section 7.

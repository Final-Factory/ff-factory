- **A Windows worker can be stopped from making files in the sandboxes root** (w11589, lothsahn). Fenced workers could make,
  rename and plant names directly in `<root>\sandboxes` and `sandboxes\agent-work`, beside each other's folders. daemon.json
  `sandboxRootLock` is `off`, `warn` (the default) or `on`: `warn` changes nothing and reports to the clean-up log what `on` would
  refuse; `on` closes the two folders to workers while what the daemon makes there stays theirs, checks itself at Low and puts
  the old label back if the check fails. Set it with `ops_worker machine_update sandbox_root_lock`. Docs: worker-fence.md,
  "The sandboxes root".

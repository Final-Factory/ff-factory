- **Slot fence warn watch: atomic temps** (w5616, from biscuit's first warn day): an atomic write's temp beside its file
  (`.claude.json.tmp.<pid>.<hex>`, `policy-limits.json.stamp.json.tmp.<hex>`) now logs as that file, so its random
  suffix no longer makes a line of its own or uses up a folder's 20 names an hour (128 of biscuit's 342 lines that day).
  docs/worker-fence.md lists that day's lines by folder and the route each needs before `on`.

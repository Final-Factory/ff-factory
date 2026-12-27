- **A busy ffu build slot now gives up the nested targets it no longer uses** (w10356, lothsahn). daemon.json
  `ffuNestedTargetMode` is `on` by default. Its first low pass in `warn`, on m5 at 17.6 GB free, listed eight idle
  `compat-base`, `deploy-base` and `sim-switch-b` folders, 12.7 GB. Each is now looked at once more after its rename, and gets
  its name back when a script started in between. The way back is `warn` (listed only) or `off`, at the next daemon start; a
  mistyped value only lists. Docs: ffu-sandboxes.md.
  A take of another branch's slot now counts 10 GB of growth instead of 8: m5 measured up to 9.6, and a whole Linux test build is
  9.3 GB after ffu #3166.

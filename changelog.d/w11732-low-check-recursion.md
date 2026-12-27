- **The Low node copy's check no longer calls itself, and an editor that cannot start fenced is held** (w11732, lothsahn).
  Wingman's daemon on BEAST logged `could not be checked (Maximum call stack size exceeded)` and made its copy of node again
  on its minute's check: since w10397 that check asks a thread, the ask carries the fence, and the fence asked for the same
  check. `gitLowNode` now marks its check as running before it starts it, and `childGit` works out the fence outside it. A
  Windows sandbox editor whose launcher cannot be checked, made or run, whose fence failed or is still being set up, or whose
  version has no junction is now held with the reason; it started outside the fence with a warning at most.
  `editorFence: false` still starts editors outside it. Docs: worker-root.md.

- **The CI hook refresh and install write through a pinned folder** (w8299, lothsahn; follow-up of w8254). Each hook file,
  `worker-root` and the runner's `.env` is written from a short-lived child that walks from the worker root to the folder one
  real folder at a time and writes by name there (`pinnedHookWrite` / `pinnedHookDir` in `machine/hookRefresh.ts`, on
  `pinnedOps` in `server/fsLink.ts`). A CI job that swaps a runner's `bench-hook` folder, or the runner's own folder, for a link
  or a junction after the daemon's look no longer gets the daemon's writes wherever the link leads: the write is refused and
  said ("could not be refreshed" or "the install failed"). `pinnedOps` writes take a mode now, so the hooks keep their mode
  and exec bit as before.

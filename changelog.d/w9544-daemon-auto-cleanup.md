- **Daemon clean-up reclaims dead KEEP leftovers automatically and triggers early on fast disk fill** (w9544, w9542):
  added three dead-leftover rules (`deadLeftoversMode`, default `on`, reversible via `daemon.json` `"off"` or `"warn"`) to
  both `planInstallLeftovers` and `ff-leftovers` (`cleanupFolders.ts`): stale ParrelSync clones (`<slot>_clone_<N>`
  untouched 7 days with no running editor), stray sibling cargo targets inside FFU slots (`slot<N>/<name>` with
  `CACHEDIR.TAG`, other than warm `target/`), and old git-ignored `cicd/builds/*` entries inside sandboxes (untouched
  7 days). Also skipped `Builds/cache` and `Builds/bench*` in `staleOutput.ts` (already owned by `installLeftovers`),
  reclaimed leaked synthetic unit-test git fixture repos (`w2255-*`, `w6998-*`, etc.) in closed workers' `tmp/ffa-*`,
  added APFS clone private-vs-shared reporting to `ff-leftovers check` on `cache/slots`, added a fill-rate early trigger
  to `CleanupRunner.due`, and updated `describeShortfall` so the dispatcher does not file futile hand clean-ups when
  remaining space is held by warm in-use caches.

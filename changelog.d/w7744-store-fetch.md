- **Each machine's shared git store fetches GitHub by itself again, and warns when it cannot** (w7744). Since slot repos
  (w5614, 2026-11-25) each sandbox has its own `.git`, so a worker's fetch there no longer moved the store's
  `refs/remotes/origin`: the store was fetched only when a sandbox was made. BEAST's five slots were made once and
  converted in place, so its store `F:\ffw\repo` stayed at origin/master c36171a9cc (2026-11-26) and every slot stored
  GitHub's new objects in its own `.git`. Now the sandbox pool fetches origin into the store every 15 minutes, under the
  main clone's lock and with the daemon's own git (machine/storeFetch.ts), on every OS. A failed fetch logs a warning each
  time and sends a portal event on the first failure, every 6 hours while it keeps failing, and when it works again. In a
  bare store whose HEAD branch is missing (git's "no commits yet") that branch is made at origin's copy and then follows it
  while it only lags; a branch with commits origin lacks is never moved.

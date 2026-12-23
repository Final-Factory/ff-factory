- **The fleet's GitHub calls are paced so a crowd of workers cannot trip GitHub's per-minute limit** (w9813, for lothsahn):
  on 2026-12-18 at 14:38 UTC one worker read ~2,400 runs' jobs with eight threads, and GitHub refused every caller of
  lothsahn's token for eleven minutes, the portal's CI waits and two merges included, with 90% of the hour's budget unused.
  The portal now keeps one throttle per GitHub account (10 gh commands at once, 450 points a minute, code search 8 a
  minute) with priority lanes, merge > portal > worker > bulk, so a merge is never refused for a worker's history read; it
  honours `retry-after` and `x-ratelimit-reset` and backs off from one minute, doubling. Every worker's gh goes through the
  gh shim (`gh/permit`, `gh/done` through the daemon) on Windows, macOS and Linux, waits up to 90 s for its turn and fails
  open when the portal cannot be reached; the portal's own gh calls go through the same throttle. New `ff-runs`: a repo's
  run history and jobs in one cached call. A Bash command that calls GitHub in parallel (thread pools, asyncio,
  `Promise.all`, `xargs -P`, `gh … &` in a loop, in the command or its script) is refused and pointed at ff-runs.
  docs/github-throttle.md. Needs a portal deploy and the worker update.

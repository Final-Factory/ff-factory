- **A change to the game waits for a reviewer** (w11793): a request that would change FF1 is held for a reviewer before a
  worker starts, unless a person's own words ask for it or it is tests, tooling, docs, stills, a diagnosis, or a fix for a
  crash, hang, stall or desync. A pull request that changes the game without that approval is not merged on green, and
  its request then waits on the reviewers. It uses the intake's own approvals and reviewers. Config `gameReview` per
  repository: `off`, `warn` (the default, log lines only) or `on`. FFU and every other repository are unaffected. See
  docs/game-review.md.

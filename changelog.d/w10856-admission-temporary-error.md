- **A temporary GitHub error while the CI queue starts a held PR no longer wakes its worker** (w10856, lothsahn). On
  2026-12-24 at 00:47Z one HTTP 502 from update-branch made the queue let ffu#3258 go. Now a 5xx, timeout or rate limit
  keeps the PR held at its place and it is tried again after 1, 2, 4, 8, then 15 min, while other held PRs are admitted.
  If GitHub did start the run although it answered an error, the queue finds that run and does not start a second one. A
  lasting refusal still ends the hold and tells the worker why. Docs: orchestrators.md.

- **A CI wait holds through a GitHub Actions incident instead of waking its worker every 10 minutes** (w7760, lothsahn).
  When a waited-on PR's head has had no CI run for 10 minutes, the blocker watch now reads githubstatus.com's unresolved
  incidents first (cached a minute, 5 s timeout). With an Actions or Webhooks incident open it keeps the request Blocked,
  logs the incident's name and link once, backs its CI reads off to every 10 minutes, and wakes the worker when a run
  appears or 10 minutes after the incident ends with still none. No incident, or the status page unreachable: as before.
  Needs a portal deploy (docs/orchestrators.md, the `ci:` wait).

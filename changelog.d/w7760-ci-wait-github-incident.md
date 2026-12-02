- **A CI wait holds through a GitHub Actions incident instead of waking its worker every 10 minutes** (w7760, lothsahn).
  When a waited-on PR's head has had no CI run for 10 minutes, the blocker watch now reads githubstatus.com's unresolved
  incidents first (cached a minute, 5 s timeout). With an Actions or Webhooks incident open it keeps the request Blocked,
  logs the incident's name and link once, and backs its CI reads off to every 10 minutes. A run that appears is waited on
  as ever; with still none the worker is woken 10 minutes after the incident ends (6 hours from the push at most). No incident, or the status page unreachable: as before.
  A run at the PR's head that its checks do not list, such as one started by hand (workflow_dispatch) during the
  incident, now counts as that head's CI, running or finished (FF Factory's merge on green leaves such a PR to its worker), instead of "no checks yet" waking the worker to push again.
  Needs a portal deploy (docs/orchestrators.md, the `ci:` wait).

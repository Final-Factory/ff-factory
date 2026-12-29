- **Only an account's owner or the admin sets its Claude weekly cap** (w11815). `set_app_config` of
  `vault.pool.weeklyCapPercent` is refused when it adds, changes or drops the cap of another owner's account, `null` (every
  cap) included, and the refusal names the account and its owner. Before, either owner's orchestrator could change the other's
  cap, which since w11814 holds in every project.

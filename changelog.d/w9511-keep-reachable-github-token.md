- **Keep a reachable GitHub token when another owner takes over a request** (w9511): when an owner answers or acts on
  another person's request (w3606/w1031), Claude/AI billing still switches to the acting owner, but the GitHub token
  switches only if their probed vault GitHub token can reach the request's repository (`GithubTokens.canReachRepo`).
  Otherwise the previous reachable GitHub owner stays (`WorkItem.runsFor.githubUserId`, `githubPersonForWork`,
  `VaultRun.githubOwner`), so workers on repos like `Final-Factory/ffu` are never handed a token that cannot see the repo.

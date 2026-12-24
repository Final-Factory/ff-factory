- **An invited member with no Claude account works from the shared ones with no pool setting** (w10805, ben: "anyone that gets
  invited ... they can use the pool"). The start already picked an account shared with everyone ("any run (portal pool)"), but
  the checks after it compared the account's owner with the member's own pool: their orchestrator was restarted every 30 s and
  before each message, and their idle workers before each turn. Those checks now ask whether the account may serve the person
  (`Vault.claudeServes`). A member's sessions also move off a used-up shared account to another shared one, and resume by the
  shared accounts' room. An account its owner keeps private stays private; the refusal a member sees when no account is
  shared now says how to share one. Docs: vault.md section 4.

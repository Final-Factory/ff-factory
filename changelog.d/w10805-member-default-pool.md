- **An invited member with no Claude account works from the shared ones with no pool setting** (w10805, ben: "anyone that gets
  invited ... they can use the pool"). The start already picked an account shared with everyone ("any run (portal pool)"), but
  the checks after it compared the account's owner with the member's own pool: their orchestrator was restarted every 30 s and
  before each message, and their idle workers before each turn. Those checks now ask whether the account may serve the person
  (`Vault.claudeServes`). A member's sessions also move off a used-up shared account to another shared one, and resume by the
  shared accounts' room. An account lent to a project now serves every member of that project, an "owner's own work only" one
  included, and stops when its owner switches the lending off (a member's running session is then stopped between turns); on the main portal such an account still serves its owner alone
  (`servesPerson`). The refusal a member sees when no account is lent or shared says how to change that. Docs: vault.md
  sections 4 and 17.

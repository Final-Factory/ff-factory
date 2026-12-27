- **FF Factory's own GitHub calls use the vault's tokens on every computer, never the computer's `gh` login** (w11633; lothsahn:
  "We should only use GitHub from the vault"). The portal sends each daemon a vault token for its own git and gh (fetches,
  clones, clean-up's pushed checks, rescue pushes, the bench script, the guard's checks), of the person
  `vault.unattributed.intake` names, else the system payer. The main portal's own git uses the vault as well. On Mac and Linux a
  join now hands the clone a token, as Windows did. Where the vault has none, the new setting `machines.githubVaultOnly`
  decides: off (the default) the computer's login still answers and the log says so, `(log only, w11633)`; on, the call fails
  with a plain message. (docs/vault.md 13.9)
- **A computer's own `gh` login is no longer read, shown or warned about** (w11633): list_machines says which vault token the
  computer uses and whether it works, the "gh login" banner and system_status lines are gone, and placement no longer looks at
  a login's scopes.

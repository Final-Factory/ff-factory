- **A starting daemon waits for its vault token instead of trying the computer's own `gh` login** (w11633): the bench script's
  fetch and Windows' gh self-test for sandbox agents ran before the portal had sent the token, so both used the computer's
  login, and on LothLaptop the self-test failed with it. The self-test now tests only the vault token. A project daemon's
  start line no longer says it uses the computer's logins when it has a vault token. (docs/vault.md 13.9)

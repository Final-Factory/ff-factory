- **Only a vault entry's owner or the admin changes its sharing, and an owner can leave out any project** (w10948): another
  portal owner gets a 403 for changing an entry's owner, share, roles or machines, or switching it back on (before, only a
  Claude entry's owner field was guarded). Settings → Vault now lists every project with a switch for your own Claude and
  Google sign-ins, projects you do not own included. When the hub cannot read its vault it no longer sends a project the
  usage of accounts that project does not get. Lending stays on by default (w10805).

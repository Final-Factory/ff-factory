- **A computer registers only its own ssh host, and a changed host key waits for an owner (w10946).** `POST /machine/ssh`
  checks the host against the tailnet device the request came from and refuses one another record holds. A host key other than
  the pinned one is shown on the computer's page, where an owner confirms or rejects it with their own click (never an agent);
  the old pin stays in force and rollouts go on over the daemon's link meanwhile. Registering the same host and key again
  needs nobody. Docs: worker-install.md, "The portal's ssh".

- **A PC joining a portal whose repo is private finishes its install, and its daemon can fetch** (w58). The installer's
  fetch right after the clone now carries the GitHub token the join brought, as the clone did, and for a private repo the
  token is kept owner-only in `secrets/github-token` with a helper in the clone's config, so the daemon's sandbox fetches
  work on a PC with no GitHub login of its own. Cassidy's PC joining Lens Scout stopped at that fetch ("could not read
  Username"). A public repo such as Final Factory's keeps none. An install that stopped before its daemon was set up is now
  joined afresh instead of failing an update, and a folder holding only the Dev Drive's files takes the new install.

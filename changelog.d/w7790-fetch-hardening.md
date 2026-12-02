- **The daemon's and the portal's fetches take the URL they checked, in a git folder of their own** (w7790, from w7778's
  review of #1876). The store's timed fetch, a new sandbox's fetch, and the portal's base clone fetches (the base refresh,
  `list_branches` and intake) now:
  - check origin and fetch the very URL the check approved, with the refspecs written out, so a URL changed after the
    check is not what is fetched;
  - run that fetch in a git folder of their own (the daemon's app folder, the portal's data folder) that points at the
    repository's objects, so no key a worker could plant in the repository's config takes part: a
    `[remote "<the URL>"] url = <a path>` section, `core.sshCommand`, a `credential.helper` starting with `!`,
    `core.askPass`, `core.gitProxy`, `remote.*.uploadpack`, `protocol.*.allow` and `url.*.insteadOf`;
  - move each tracking ref only if nothing else moved it meanwhile;
  - refuse a branch or remote name that is not plain.
- Every guarded fetch and push (those above, and the switch's and the save's pushes and fetch) runs with
  `GIT_ALLOW_PROTOCOL=https:ssh`, so git refuses a local path, `ext::` or `fd::` whatever a repository's config allows.

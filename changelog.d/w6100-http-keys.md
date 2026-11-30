- **safeGit logs a repository's own git-lfs endpoint** (w6100, from w6091's review of #1367): a checkout's `lfs.url`,
  `lfs.pushurl`, `remote.<name>.lfsurl`/`lfspushurl` or `remote.lfsdefault`/`lfspushdefault`, or an endpoint or access key in
  its `.lfsconfig` (worktree, index or HEAD), could send an LFS transfer and its credentials to a host it names. A user's or
  system's value is put back; a repository's own one is logged on a call that reaches a remote (`safeGit (w6100, warn-only):
  would refuse ...`) and on a call that can smudge, such as checkout (`... would skip the LFS download of git checkout ...`).
  Refusing it, and skipping the smudge, is a later PR. The proxy and TLS keys are refused already (w6998); a new end-to-end
  test shows a planted proxy is never used by the fenced fetch. Needs a portal deploy.

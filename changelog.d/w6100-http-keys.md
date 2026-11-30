- **safeGit logs a repository's own git-lfs endpoint** (w6100, from w6091's review of #1367): a checkout's `lfs.url`,
  `lfs.pushurl` or `remote.<name>.lfsurl`/`lfspushurl` could send an LFS transfer and its credentials to a host it names. A
  user's or system's value is put back; a repository's own one alone is logged on a call that reaches a remote (`safeGit
  (w6100, warn-only): would refuse ...`), and refusing it is a later PR. The proxy and TLS keys are refused already (w6998);
  a new end-to-end test shows a planted proxy is never used by the fenced fetch. Needs a portal deploy.

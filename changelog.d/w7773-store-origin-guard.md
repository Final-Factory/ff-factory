- **The daemon checks where the main clone's origin points before it fetches it** (w7773, from w7748's review of #1861).
  The store's own 15-minute fetch (machine/storeFetch.ts) and a new sandbox's fetch (SandboxPool.provision) now run the
  w6099 remote guard first, as switch_branch and save_work do: origin must be a GitHub repository over https or ssh. A
  planted `remote.origin.url` that points at a repository on the disk would otherwise have run that repository's
  git-upload-pack in the daemon's own, unfenced process. A refused store fetch goes through the fetch warning (a log line,
  and a portal event on the first failure and every 6 hours); a refused provision is the sandbox's error. A repository whose
  own config sets `url.<x>.insteadOf` was already refused by the git fence (w5573), and the warning now repeats git's reason.

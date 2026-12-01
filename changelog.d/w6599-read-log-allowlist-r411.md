- **The worker read log stops flagging the reads lothsahn allowed from LothDesktop's tally** (w6599, report r411; lothsahn:
  "Allow r411's (a) list in w6599's fence, nothing more"). Still warn only: nothing is refused. On Windows the allowlist adds
  Unity's per-user caches, `.terminfo`, the Default and Public profiles, and as folders alone `C:\Users`, every drive's root,
  INetCache, INetCookies and every PATH folder; a program lookup in a PATH folder and a run's own gh-app session folder are
  allowed by the daemon. The daemon's own runtimes, code, logs and gh shim folder are allowed on every OS when the daemon's
  folder is outside the work folder. Everything else, `.ssh`, `.netrc`, `.claude`, the daemon's `hosts`, `secrets` and other
  sessions' gh-app folders included, stays flagged. Needs a daemon update; the elevated helper does not change.

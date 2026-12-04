- **Each Windows worker session now runs its own Git Bash, so its `/tmp` is its own temp folder** (w8269, after warn mode in
  PR #1980 and an independent review). daemon.json `sessionGitBash` absent now means `"on"`, and the standard value is
  `"on"`. The daemon logs `session git (w8269, on): <session> runs its own Git at ...` once per session. If the copy cannot
  be made, the session runs the shared Git and the daemon logs a WARNING. `"warn"` and `"off"` stay as before.

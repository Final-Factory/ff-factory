- **A low clean-up now takes idle FFU runners' job folders in its first step** (w6547, part of w6524). `runnerFirstMode`
  defaults to `on`: with the disk below the soft threshold, the first step removes an idle runner's job folders untouched
  for 15 minutes, and each removal re-checks that the runner is still idle. The warn period (#1506) listed 4 folders 19
  times on LothDesktop on 2026-11-29 between 00:13Z and 02:00Z. The runners' own job logs show each of those runners idle
  at the time, and no runner running a job was ever listed. A machine switches back with no code change: `"runnerFirstMode":
  "warn"` (list only) or `"off"` in daemon.json, said at the daemon's start ("runner job folders in the low first step").

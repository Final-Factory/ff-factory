- **The nightly Steam lobby test, run by FF Factory itself; off** (w11661): after a night's report FF Factory can start
  one worker on LothDesktop and one on BEAST together, tell both to go, compare their checksum files and record passed,
  failed, skipped, did not run or did not finish. The two workers never reach each other, and no worker gets ssh. New
  owner-only setting `intake.nightly.steamPair` (`off` by default, `warn`, `on`), new worker tool `steam_test` for those
  two workers only, and a lobby password that exists only in the portal's memory and their launch environment. It cannot
  run until the game repo has its part.

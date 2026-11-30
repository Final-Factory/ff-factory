- **The Windows tests job runs the listed files in four shards, each on its own runner** (w7156). The list grew from 20
  files on 2026-11-25 to 57 on 2026-11-29, about 20 min of tests that one 4-core runner ran three files at a time: the
  step went from 3.0 min to 7.4-8.4 min of its 9 min watchdog, and a pull request that added a 3.5 min file was ended at
  9 min with no test failing (run 46326410639). `server/machineSandboxesTrim.test.ts` (162 s on Windows CI) is split, its
  slot repo tests now in `server/machineSandboxesSlotRepos.test.ts`, and the listed run fails a file over 180 s, so one
  long file cannot set its shard's time. Each shard took 1.1-3.6 min on its first run, so its watchdog is now 6 min, not 9.
- **`machine/moveRescue.test.ts` is three files** (w7156): at 180 s on Windows CI it failed the listed run's new 180 s cap
  the day it merged (run 46331055107). Its tests are now in `moveRescue`, `moveRescueGuards` and `moveRescueTips` (w7160's split, which this one met at the merge).
- **`server/opsWorker.test.ts`'s fresh-job rig waits for the turn a send started to end** (w7156), not a fixed 300 ms: on
  a loaded Windows runner the w5508 test's next send found the fake turn still running and was refused as busy (run
  46331055107).

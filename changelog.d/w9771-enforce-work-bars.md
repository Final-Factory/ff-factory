- **Hard shell guard for `noGpuWork`, `noLoadTests`, and refused exclusive bench locks** (w9771; after w9761's worker
  8de15579 on LothLaptop stripped `bench_queue.py` out of `timed1.sh` into `legs1.sh` after its exclusive ticket was
  refused and ran four uncapped FFU client runs anyway):
  - The portal now sends active `workBars` (`noBuildWork`, `noLoadTests`, `noGpuWork`) in `bench_priorities` (and pushes
    immediately on `machine_settings` changes); the daemon persists `work_bars` in `priorities.json` and records refused
    exclusive bench-lock attempts per session in `refusals.json` (`machine/benchProxy.ts`, `machine/benchLock.ts`).
  - `sandboxGuard` (`server/workBarsGuard.ts`, `server/guard.ts`, `server/launch.ts`) inspects direct commands and
    invoked scripts (up to 3 levels deep) on every Bash/PowerShell call, refusing game players, FFU clients, and screen
    captures on `noGpuWork` machines; uncapped/frame-rate/timing/load/bench runs on `noLoadTests` machines; and
    unticketed game/FFU/load runs after a refused exclusive bench lock — even when the brief names that machine.
  - `decideTimedPlace` (`server/timedAsk.ts`) never grants `here` or queues on a pinned machine whose `noLoadTests`,
    `noGpuWork`, `noBuildWork`, or `noTimedRuns` bars the run; instead it routes to a permitted timing machine and
    instructs the worker to scale the numbers and label them as estimates.

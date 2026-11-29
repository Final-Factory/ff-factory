- **A nightly worker's long-run mark reaches its daemon at once** (w6966). The daemon's runs/start gate
  (`machine/longRuns.ts`) admits only a session the portal marks exempt "nightly", and that mark went to the daemon only
  with the minute's bench priorities. On LothDesktop on 2026-11-29 the night's worker called runs/start 16 s after it
  started, so it was refused and the night ran tied to its worker again. Now linking a worker to a nightly-run request sends
  that machine its bench priorities right away (`MachineManager.pushBenchPrioritiesTo`, `Orchestrators.onWorkerLinked`).
  The gate itself is unchanged. Docs: worker-fence.md ("Long runs the daemon starts for a worker"). Tests:
  `nightlyMark.test.ts`.

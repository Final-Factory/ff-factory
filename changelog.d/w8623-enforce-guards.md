- **Two delete rules made safe to switch on** (w8623). The ffu slot targets' removals now get the same link and junction
  check right before removal that CI runner targets have, so a junction in a slot target can never lead a removal out of
  the install folder (LothDesktop's V: to C:). And the dead slot cache rule under `"on"` keeps an idle, still-listed light
  folder's cache on machines with `sharedLock` "on", where a worker resumed there would start with empty caches; a gone
  folder's cache is removed as before. Docs: worker-root.md. Tests: w6291RunnerTargetSweep.test.ts, w8594DeadSlotCache.test.ts.

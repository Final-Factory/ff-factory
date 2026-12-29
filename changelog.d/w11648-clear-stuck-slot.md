- **A small computer no longer sits idle beside its own build output** (w11648): on a computer with `steady_ffu`, when the disk is too
  short for a new FFU start and no old output is left to take, the main daemon clears the whole build output of one released slot if
  that makes room for a cold build. Held, just used and busy slots are kept. `machines.cleanup.steadySlotTrim` `off` stops all of
  it; daemon.json `ffuFloorMode` `warn` or `off` stops this part.

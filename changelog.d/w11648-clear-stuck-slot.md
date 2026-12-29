- **A small computer no longer sits idle beside its own build output** (w11648): on a computer with `steady_ffu`, while FFU work waits,
  the disk is too short for a new FFU start and no old output can go by itself, the main daemon clears the whole build output of one
  released slot if that makes room for a build. Held, just used and busy slots are kept, and so is one with a git repo or a saved file in its build output. `machines.cleanup.steadySlotTrim` `off` stops all of
  it; daemon.json `ffuFloorMode` `warn` or `off` stops this part.
